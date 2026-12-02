import fs from 'node:fs';
import path from 'node:path';
import { ThinkingLevel, Type } from '@google/genai';
import JSZip from 'jszip';
import {
  type FailoverNotice,
  type GeneratedScript,
  type MatchedStockVideoClip,
  type StockSceneClip,
} from '../src/types.ts';
import { runWithGeminiFailover } from './gemini.ts';
import {
  cleanupExpiredAssemblyJobs,
  getJobDir,
  probeMediaFile,
  sanitizeJobId,
} from './videoAssembly.ts';

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 12_000;
const DOWNLOAD_TIMEOUT_MS = 45_000;

export interface StockCandidate {
  candidateKey: string;
  provider: 'pixabay' | 'pexels';
  providerVideoId: string;
  pageUrl: string;
  downloadUrl: string;
  previewImageUrl: string;
  width: number;
  height: number;
  durationSec: number;
  fileSizeBytes: number;
  authorName: string;
  tags: string;
  queryUsed: string;
  queryTierScore: number;
}

interface CacheEntry<T> {
  expiresAt: number;
  data: T;
}

const searchCache = new Map<string, CacheEntry<StockCandidate[]>>();

function getCached<T extends StockCandidate[]>(key: string): T | null {
  const entry = searchCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    searchCache.delete(key);
    return null;
  }
  return entry.data as T;
}

function setCached(key: string, data: StockCandidate[]): void {
  if (searchCache.size > 400) {
    const now = Date.now();
    for (const [k, v] of searchCache.entries()) {
      if (now > v.expiresAt) searchCache.delete(k);
    }
  }
  searchCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, data });
}

function getStockApiKeys(): {
  pixabayKey: string;
  pexelsKey: string;
} {
  return {
    pixabayKey: (process.env.PIXABAY_API_KEY || '').trim(),
    pexelsKey: (process.env.PEXELS_API_KEY || '').trim(),
  };
}

export class MissingStockKeysError extends Error {
  missingKeys: Array<'PIXABAY_API_KEY' | 'PEXELS_API_KEY'>;
  constructor(message: string, missingKeys: Array<'PIXABAY_API_KEY' | 'PEXELS_API_KEY'>) {
    super(message);
    this.name = 'MissingStockKeysError';
    this.missingKeys = missingKeys;
  }
}

export class StockQualityValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StockQualityValidationError';
  }
}

export const MIN_STOCK_PORTRAIT_WIDTH = 1080;
export const MIN_STOCK_PORTRAIT_HEIGHT = 1920;

export function isStrictFullHdPortrait(width: number, height: number): boolean {
  return (
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width >= MIN_STOCK_PORTRAIT_WIDTH &&
    height >= MIN_STOCK_PORTRAIT_HEIGHT &&
    height > width
  );
}

async function fetchWithTimeout(
  url: string,
  init?: RequestInit,
  timeoutMs = FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

interface PixabayVideoStream {
  url?: string;
  width?: number;
  height?: number;
  size?: number;
  thumbnail?: string;
}

interface PixabayVideoHit {
  id: number;
  pageURL?: string;
  duration?: number;
  tags?: string;
  user?: string;
  picture_id?: string;
  videos?: {
    large?: PixabayVideoStream;
    medium?: PixabayVideoStream;
    small?: PixabayVideoStream;
    tiny?: PixabayVideoStream;
  };
}

function pickBestPixabayVerticalStream(hit: PixabayVideoHit): {
  url: string;
  width: number;
  height: number;
  size: number;
  thumbnail: string;
} | null {
  const streams = [
    hit.videos?.large,
    hit.videos?.medium,
    hit.videos?.small,
    hit.videos?.tiny,
  ].filter((s): s is PixabayVideoStream => Boolean(s?.url));

  // Strict Full HD (>= 1080x1920) vertical streams only — reject anything below 1080p
  const fullHdVerticalStreams = streams.filter((s) =>
    isStrictFullHdPortrait(Number(s.width) || 0, Number(s.height) || 0),
  );
  if (fullHdVerticalStreams.length === 0) return null;

  // Prefer exact 1080x1920 (avoid unnecessary huge 4K payloads when 1080x1920 exists)
  fullHdVerticalStreams.sort((a, b) => {
    const areaA = Number(a.width) * Number(a.height);
    const areaB = Number(b.width) * Number(b.height);
    return Math.abs(areaA - 1080 * 1920) - Math.abs(areaB - 1080 * 1920);
  });

  const best = fullHdVerticalStreams[0];
  if (!best?.url) return null;

  const fallbackThumb = hit.picture_id
    ? `https://i.vimeocdn.com/video/${hit.picture_id}_640x360.jpg`
    : '';
  const streamThumb =
    hit.videos?.medium?.thumbnail ||
    hit.videos?.small?.thumbnail ||
    best.thumbnail ||
    fallbackThumb;

  return {
    url: best.url,
    width: Number(best.width) || 0,
    height: Number(best.height) || 0,
    size: Number(best.size) || 0,
    thumbnail: streamThumb,
  };
}

async function searchPixabayVideos(
  query: string,
  apiKey: string,
  queryTierScore: number,
): Promise<StockCandidate[]> {
  const cleanQ = query.trim().slice(0, 95);
  if (!cleanQ) return [];

  const cacheKey = `pixabay:v2:1080p:${cleanQ.toLowerCase()}`;
  const cached = getCached(cacheKey);
  if (cached) {
    return cached.map((c) => ({ ...c, queryTierScore, queryUsed: cleanQ }));
  }

  const url = new URL('https://pixabay.com/api/videos/');
  url.searchParams.set('key', apiKey);
  url.searchParams.set('q', cleanQ);
  url.searchParams.set('orientation', 'vertical');
  url.searchParams.set('video_type', 'film');
  url.searchParams.set('safesearch', 'true');
  url.searchParams.set('order', 'popular');
  url.searchParams.set('per_page', '25');

  const res = await fetchWithTimeout(url.toString());
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Pixabay API (${res.status}): ${errText.slice(0, 180)}`);
  }

  const json = (await res.json()) as { hits?: PixabayVideoHit[] };
  const hits = Array.isArray(json.hits) ? json.hits : [];
  const results: StockCandidate[] = [];

  for (const hit of hits) {
    const dur = Number(hit.duration) || 0;
    if (dur < 2 || dur > 60) continue;
    const picked = pickBestPixabayVerticalStream(hit);
    if (!picked) continue;
    // Reject any Pixabay clip below strict Full HD 1080p (1080x1920)
    if (!isStrictFullHdPortrait(picked.width, picked.height)) continue;

    results.push({
      candidateKey: `pixabay:${hit.id}`,
      provider: 'pixabay',
      providerVideoId: String(hit.id),
      pageUrl: hit.pageURL || `https://pixabay.com/videos/id-${hit.id}/`,
      downloadUrl: picked.url,
      previewImageUrl: picked.thumbnail,
      width: picked.width,
      height: picked.height,
      durationSec: dur,
      fileSizeBytes: picked.size,
      authorName: hit.user || 'Pixabay Creator',
      tags: hit.tags || '',
      queryUsed: cleanQ,
      queryTierScore,
    });
  }

  setCached(cacheKey, results);
  return results;
}

interface PexelsVideoFile {
  id?: number;
  quality?: string;
  file_type?: string;
  width?: number;
  height?: number;
  size?: number;
  link?: string;
}

interface PexelsVideoItem {
  id: number;
  url?: string;
  image?: string;
  duration?: number;
  user?: { name?: string };
  video_files?: PexelsVideoFile[];
  video_pictures?: Array<{ picture?: string }>;
}

function pickStrictFullHdPexelsFile(video: PexelsVideoItem): PexelsVideoFile | null {
  const files = Array.isArray(video.video_files) ? video.video_files : [];
  // Strict Full HD portrait MP4 (>= 1080x1920 and height > width)
  const fullHdPortrait = files.filter((f) => {
    const w = Number(f.width) || 0;
    const h = Number(f.height) || 0;
    const isMp4 = !f.file_type || f.file_type.toLowerCase().includes('mp4');
    return Boolean(f.link) && isMp4 && h > w && w >= 1080 && h >= 1920;
  });

  if (fullHdPortrait.length === 0) return null;

  // Prefer exact 1080x1920 (smallest pixel area >= 1080x1920) over 4K
  fullHdPortrait.sort((a, b) => {
    const areaA = (Number(a.width) || 0) * (Number(a.height) || 0);
    const areaB = (Number(b.width) || 0) * (Number(b.height) || 0);
    return Math.abs(areaA - 1080 * 1920) - Math.abs(areaB - 1080 * 1920);
  });

  return fullHdPortrait[0] ?? null;
}

function mapPexelsVideoToCandidate(
  video: PexelsVideoItem,
  queryUsed: string,
  queryTierScore: number,
): StockCandidate | null {
  const dur = Number(video.duration) || 0;
  if (dur < 2 || dur > 60) return null;
  const bestFile = pickStrictFullHdPexelsFile(video);
  if (!bestFile?.link) return null;
  const w = Number(bestFile.width) || 0;
  const h = Number(bestFile.height) || 0;
  if (!isStrictFullHdPortrait(w, h)) return null;

  const previewImg =
    video.image ||
    video.video_pictures?.[0]?.picture ||
    '';
  const tagsFromSlug = (video.url || '')
    .replace(/^https?:\/\/[^/]+\/video\//, '')
    .replace(/-\d+\/?$/, '')
    .replace(/-/g, ', ');

  return {
    candidateKey: `pexels:${video.id}`,
    provider: 'pexels',
    providerVideoId: String(video.id),
    pageUrl: video.url || `https://www.pexels.com/video/${video.id}/`,
    downloadUrl: bestFile.link,
    previewImageUrl: previewImg,
    width: w,
    height: h,
    durationSec: dur,
    fileSizeBytes: Number(bestFile.size) || 0,
    authorName: video.user?.name || 'Pexels Creator',
    tags: tagsFromSlug || queryUsed,
    queryUsed,
    queryTierScore,
  };
}

async function searchPexelsVideos(params: {
  query: string;
  locale: 'en-US' | 'pl-PL';
  apiKey: string;
  queryTierScore: number;
}): Promise<StockCandidate[]> {
  const cleanQ = params.query.trim().slice(0, 95);
  if (!cleanQ) return [];

  const cacheKey = `pexels:search:${params.locale}:${cleanQ.toLowerCase()}`;
  const cached = getCached(cacheKey);
  if (cached) {
    return cached.map((c) => ({
      ...c,
      queryTierScore: params.queryTierScore,
      queryUsed: cleanQ,
    }));
  }

  const url = new URL('https://api.pexels.com/v1/videos/search');
  url.searchParams.set('query', cleanQ);
  url.searchParams.set('orientation', 'portrait');
  url.searchParams.set('size', 'medium');
  url.searchParams.set('locale', params.locale);
  url.searchParams.set('per_page', '30');
  url.searchParams.set('page', '1');

  const res = await fetchWithTimeout(url.toString(), {
    headers: { Authorization: params.apiKey },
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Pexels Search API (${res.status}): ${errText.slice(0, 180)}`);
  }

  const json = (await res.json()) as { videos?: PexelsVideoItem[] };
  const videos = Array.isArray(json.videos) ? json.videos : [];
  const results = videos
    .map((v) => mapPexelsVideoToCandidate(v, cleanQ, params.queryTierScore))
    .filter((c): c is StockCandidate => c !== null);

  setCached(cacheKey, results);
  return results;
}

async function fetchPexelsPopularPortraitFallback(
  apiKey: string,
): Promise<StockCandidate[]> {
  const cacheKey = 'pexels:popular:portrait:1080x1920';
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const url = new URL('https://api.pexels.com/v1/videos/popular');
  url.searchParams.set('min_width', '1080');
  url.searchParams.set('min_height', '1920');
  url.searchParams.set('min_duration', '2');
  url.searchParams.set('max_duration', '30');
  url.searchParams.set('per_page', '40');
  url.searchParams.set('page', '1');

  const res = await fetchWithTimeout(url.toString(), {
    headers: { Authorization: apiKey },
  });
  if (!res.ok) return [];

  const json = (await res.json()) as { videos?: PexelsVideoItem[] };
  const videos = Array.isArray(json.videos) ? json.videos : [];
  const results = videos
    .map((v) => mapPexelsVideoToCandidate(v, 'pexels popular portrait fallback', 1))
    .filter((c): c is StockCandidate => c !== null);

  setCached(cacheKey, results);
  return results;
}

async function refreshPexelsVideoUrlById(
  videoId: string,
  apiKey: string,
): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(
      `https://api.pexels.com/v1/videos/videos/${encodeURIComponent(videoId)}`,
      { headers: { Authorization: apiKey } },
    );
    if (!res.ok) return null;
    const video = (await res.json()) as PexelsVideoItem;
    const file = pickStrictFullHdPexelsFile(video);
    return file?.link || null;
  } catch {
    return null;
  }
}

function scoreCandidateDeterministic(
  candidate: StockCandidate,
  scene: StockSceneClip,
): number {
  let score = candidate.queryTierScore * 30;
  // Strong boost for exact or >= Full HD 1080x1920 portrait resolution
  if (candidate.width >= 1080 && candidate.height >= 1920) {
    score += 40;
    if (candidate.width === 1080 && candidate.height === 1920) {
      score += 8;
    }
  }
  // Prefer Pixabay slightly when quality matches because it is primary
  if (candidate.provider === 'pixabay') score += 5;

  // Duration closeness to scene target duration (avoid ultra-long slow clips, prefer 4-18s)
  const target = Math.max(2.5, scene.targetDurationSec || 3.5);
  if (candidate.durationSec >= target && candidate.durationSec <= 20) {
    score += 18;
  } else if (candidate.durationSec >= target * 0.75) {
    score += 8;
  }

  // Negative exclusions check against tags
  const lowerTags = candidate.tags.toLowerCase();
  for (const neg of scene.negativeExclusions ?? []) {
    const cleanNeg = neg.toLowerCase().trim();
    if (cleanNeg.length >= 3 && lowerTags.includes(cleanNeg)) {
      score -= 45;
    }
  }
  return score;
}

async function gatherSceneCandidates(
  scene: StockSceneClip,
  keys: { pixabayKey: string; pexelsKey: string },
  warnings: string[],
): Promise<StockCandidate[]> {
  const byKey = new Map<string, StockCandidate>();
  const addCandidates = (list: StockCandidate[]) => {
    for (const c of list) {
      const existing = byKey.get(c.candidateKey);
      if (!existing || c.queryTierScore > existing.queryTierScore) {
        byKey.set(c.candidateKey, c);
      }
    }
  };

  const queries = [
    { q: scene.stockSearchQueries?.specific || '', tier: 3 },
    { q: scene.stockSearchQueries?.metaphor || '', tier: 2 },
    { q: scene.stockSearchQueries?.broad || '', tier: 1 },
  ].filter((item) => item.q.trim().length > 0);

  // 1. Primary: Pixabay Videos API (strict vertical)
  if (keys.pixabayKey) {
    for (const item of queries) {
      try {
        const list = await searchPixabayVideos(item.q, keys.pixabayKey, item.tier);
        addCandidates(list);
        const fullHdCount = [...byKey.values()].filter(
          (c) => c.width >= 1080 && c.height >= 1920,
        ).length;
        if (fullHdCount >= 5) break;
      } catch (err) {
        warnings.push(
          `Pixabay („${item.q}”): ${err instanceof Error ? err.message : 'błąd wyszukiwania'}`,
        );
      }
    }
  }

  // 2. Fallback: Pexels Videos API (strictly Full HD size=medium, orientation=portrait, locale=en-US + pl-PL)
  const currentFullHdCount = [...byKey.values()].filter(
    (c) => c.width >= 1080 && c.height >= 1920,
  ).length;
  if (keys.pexelsKey && (!keys.pixabayKey || currentFullHdCount < 4)) {
    for (const item of queries) {
      try {
        const list = await searchPexelsVideos({
          query: item.q,
          locale: 'en-US',
          apiKey: keys.pexelsKey,
          queryTierScore: item.tier,
        });
        addCandidates(list);
        if (byKey.size >= 8 && list.length >= 4) break;
      } catch (err) {
        warnings.push(
          `Pexels („${item.q}”): ${err instanceof Error ? err.message : 'błąd wyszukiwania'}`,
        );
      }
    }

    const polishQ = scene.stockSearchQueries?.polishQuery?.trim();
    if (polishQ && byKey.size < 6) {
      try {
        const plList = await searchPexelsVideos({
          query: polishQ,
          locale: 'pl-PL',
          apiKey: keys.pexelsKey,
          queryTierScore: 2.5,
        });
        addCandidates(plList);
      } catch {
        // Ignore optional PL fallback error
      }
    }
  }

  // 3. Emergency 3rd-tier fallback: Pexels popular vertical Full HD
  if (byKey.size === 0 && keys.pexelsKey) {
    try {
      const popular = await fetchPexelsPopularPortraitFallback(keys.pexelsKey);
      addCandidates(popular);
    } catch {
      // Ignore
    }
  }

  return [...byKey.values()].sort(
    (a, b) => scoreCandidateDeterministic(b, scene) - scoreCandidateDeterministic(a, scene),
  );
}

async function fetchThumbnailBase64(url: string): Promise<string | null> {
  if (!url) return null;
  try {
    const res = await fetchWithTimeout(url, undefined, 5_000);
    if (!res.ok) return null;
    const arrayBuf = await res.arrayBuffer();
    if (arrayBuf.byteLength < 500 || arrayBuf.byteLength > 2_500_000) return null;
    return Buffer.from(arrayBuf).toString('base64');
  } catch {
    return null;
  }
}

async function rerankStockCandidatesWithGemini(params: {
  script: GeneratedScript;
  sceneCandidates: Map<number, StockCandidate[]>;
}): Promise<{
  picks: Map<number, { candidateKey: string; reason: string }>;
  failoverNotice?: FailoverNotice;
}> {
  const topPerScene = new Map<number, StockCandidate[]>();
  const uniqueThumbCandidates = new Map<string, StockCandidate>();

  for (const scene of params.script.clips) {
    const pool = params.sceneCandidates.get(scene.index) ?? [];
    const top = pool.slice(0, 4);
    topPerScene.set(scene.index, top);
    for (const c of top) {
      if (!uniqueThumbCandidates.has(c.candidateKey)) {
        uniqueThumbCandidates.set(c.candidateKey, c);
      }
    }
  }

  const thumbMap = new Map<string, string>();
  const entries = [...uniqueThumbCandidates.values()];
  await Promise.all(
    entries.map(async (c) => {
      const b64 = await fetchThumbnailBase64(c.previewImageUrl);
      if (b64) thumbMap.set(c.candidateKey, b64);
    }),
  );

  // Build multimodal parts
  const parts: Array<
    { text: string } | { inlineData: { mimeType: string; data: string } }
  > = [];

  const sceneSummaryText = params.script.clips
    .map((scene) => {
      const candidates = topPerScene.get(scene.index) ?? [];
      const candText = candidates
        .map(
          (c) =>
            `  * ${c.candidateKey} [${c.provider.toUpperCase()} | ${c.width}x${c.height} | ${c.durationSec.toFixed(1)}s | query="${c.queryUsed}" | tags="${c.tags.slice(0, 90)}"]`,
        )
        .join('\n');
      return `SCENA ${scene.index} (${scene.roleLabel}, czas ${scene.targetDurationSec}s):
- Lektor PL: "${scene.voiceoverPl}"
- Napis na ekranie: "${scene.onScreenText}"
- Kryterium wizualne: ${scene.visualCriteriaPl}
- Wykluczenia (ODRZUCAJ!): ${(scene.negativeExclusions ?? []).join(', ') || 'brak obcych napisów i ekranów'}
- Kandydaci:\n${candText || '  (brak kandydatów)'}`;
    })
    .join('\n\n');

  parts.push({
    text: `Jesteś reżyserem montażu pionowych filmów 9:16 dla polskiego portalu raport-finansowy24.pl.
Masz dobrać NAJLEPSZY 1 klip stockowy dla KAŻDEJ sceny (1..${params.script.clips.length}) na podstawie realnych klatek podglądowych załączonych poniżej oraz wymagań sceny.

Tytuł filmu: "${params.script.scriptTitle}"

ZASADY DOBORU (KRYTYCZNE):
1. ZERO POWTÓRZEŃ: Każda scena MUSI otrzymać INNY "candidateKey"! Nigdy nie przypisuj tego samego klipu do dwóch różnych scen.
2. ZGODNOŚĆ Z KRYTERIAMI I WYKLUCZENIAMI: Odrzucaj miniatury z obcym angielskim tekstem w kadrze, znakami wodnymi, dolarami USD (chyba że temat dotyczy USD) albo ujęcia całkowicie sprzeczne z treścią sceny.
3. RÓŻNORODNOŚĆ WIZUALNA: Dbaj o dynamikę montażu między kolejnymi scenami (zmiana planu: zbliżenie / osoba / ujęcie finansowe / architektura).
4. CZYSTOŚĆ KADRU POD NAPISY: Preferuj ujęcia pionowe bez zbędnego bałaganu w dolnej części kadru.
5. Wybieraj WYŁĄCZNIE z podanych "candidateKey" dla danej sceny. W polu "matchConfidenceReasonPl" podaj 1 krótkie zdanie po polsku wyjaśniające wybór.

${sceneSummaryText}

Poniżej znajdują się miniatury JPEG kandydatów oznaczone ich dokładnym "candidateKey":`,
  });

  for (const c of entries) {
    const b64 = thumbMap.get(c.candidateKey);
    parts.push({
      text: `Kandydat ${c.candidateKey} (${c.provider}, ${c.width}x${c.height}, ${c.durationSec.toFixed(1)}s):`,
    });
    if (b64) {
      parts.push({
        inlineData: {
          mimeType: 'image/jpeg',
          data: b64,
        },
      });
    }
  }

  const rerankSchema = {
    type: Type.OBJECT,
    properties: {
      selections: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            clipIndex: { type: Type.INTEGER },
            candidateKey: { type: Type.STRING },
            matchConfidenceReasonPl: { type: Type.STRING },
          },
          required: ['clipIndex', 'candidateKey', 'matchConfidenceReasonPl'],
        },
      },
    },
    required: ['selections'],
  };

  const res = await runWithGeminiFailover(
    `Reranking wizualny ${params.script.clips.length} scen stockowych (Pixabay/Pexels)`,
    (ai) =>
      ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: parts,
        config: {
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: rerankSchema,
        },
      }),
    { timeoutMs: 25_000 },
  );

  const raw = (res.data.text ?? '').trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const parsed = JSON.parse(raw || '{}') as {
    selections?: Array<{
      clipIndex?: number;
      candidateKey?: string;
      matchConfidenceReasonPl?: string;
    }>;
  };

  const picks = new Map<number, { candidateKey: string; reason: string }>();
  const usedKeys = new Set<string>();

  for (const sel of parsed.selections ?? []) {
    const idx = Number(sel.clipIndex);
    const key = String(sel.candidateKey || '').trim();
    if (!Number.isFinite(idx) || !key || usedKeys.has(key)) continue;
    const pool = params.sceneCandidates.get(idx) ?? [];
    if (!pool.some((c) => c.candidateKey === key)) continue;
    usedKeys.add(key);
    picks.set(idx, {
      candidateKey: key,
      reason:
        String(sel.matchConfidenceReasonPl || '').trim() ||
        'Dopasowane wizualnie przez AI do treści i dynamiki sceny.',
    });
  }

  return {
    picks,
    ...(res.failoverNotice ? { failoverNotice: res.failoverNotice } : {}),
  };
}

async function downloadVideoFile(
  candidate: StockCandidate,
  outPath: string,
  pexelsKey: string,
): Promise<{ width: number; height: number; durationSec: number; fileSizeBytes: number }> {
  let targetUrl = candidate.downloadUrl;

  const tryDownload = async (urlToFetch: string) => {
    const res = await fetchWithTimeout(urlToFetch, undefined, DOWNLOAD_TIMEOUT_MS);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} podczas pobierania klipu ${candidate.candidateKey}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 15_000) {
      throw new Error(`Pobrany plik klipu ${candidate.candidateKey} jest zbyt mały (${buf.length} B).`);
    }
    fs.writeFileSync(outPath, buf);
    const probe = await probeMediaFile(outPath);
    if (probe.durationSec <= 0 || !isStrictFullHdPortrait(probe.width, probe.height)) {
      fs.rmSync(outPath, { force: true });
      throw new StockQualityValidationError(
        `Odrzucono klip ${candidate.candidateKey}: rozdzielczość ${probe.width}×${probe.height} jest poniżej wymaganego standardu Full HD 1080p (min. ${MIN_STOCK_PORTRAIT_WIDTH}×${MIN_STOCK_PORTRAIT_HEIGHT} pionowo).`,
      );
    }
    return {
      width: probe.width,
      height: probe.height,
      durationSec: probe.durationSec,
      fileSizeBytes: buf.length,
    };
  };

  // For Pexels candidates fetched from 24h cache, always refresh link via /v1/videos/videos/:id first if key exists
  if (candidate.provider === 'pexels' && pexelsKey) {
    const freshUrl = await refreshPexelsVideoUrlById(candidate.providerVideoId, pexelsKey);
    if (freshUrl) targetUrl = freshUrl;
  }

  try {
    return await tryDownload(targetUrl);
  } catch (err) {
    if (candidate.provider === 'pexels' && pexelsKey && targetUrl === candidate.downloadUrl) {
      const freshUrl = await refreshPexelsVideoUrlById(candidate.providerVideoId, pexelsKey);
      if (freshUrl && freshUrl !== targetUrl) {
        return await tryDownload(freshUrl);
      }
    }
    throw err;
  }
}

export async function autoMatchAndDownloadStockForScript(params: {
  script: GeneratedScript;
  jobId?: string;
}): Promise<{
  jobId: string;
  clips: MatchedStockVideoClip[];
  warnings: string[];
  bundleDownloadUrl: string;
  failoverNotice?: FailoverNotice;
}> {
  cleanupExpiredAssemblyJobs();
  const keys = getStockApiKeys();

  if (!keys.pixabayKey && !keys.pexelsKey) {
    throw new MissingStockKeysError(
      'Brak kluczy API wideo stockowego. Dodaj PIXABAY_API_KEY (główne źródło) oraz opcjonalnie PEXELS_API_KEY (fallback) w Settings > Secrets.',
      ['PIXABAY_API_KEY', 'PEXELS_API_KEY'],
    );
  }

  const jobId = sanitizeJobId(params.jobId);
  const jobDir = getJobDir(jobId);
  const warnings: string[] = [];

  if (!keys.pixabayKey) {
    warnings.push('Brak PIXABAY_API_KEY w Settings > Secrets — użyto wyłącznie Pexels (1080×1920).');
  } else if (!keys.pexelsKey) {
    warnings.push('Brak PEXELS_API_KEY w Settings > Secrets — fallback Pexels Full HD jest nieaktywny.');
  }

  const scenes = [...params.script.clips].sort((a, b) => a.index - b.index).slice(0, 8);
  const sceneCandidates = new Map<number, StockCandidate[]>();

  await Promise.all(
    scenes.map(async (scene) => {
      const list = await gatherSceneCandidates(scene, keys, warnings);
      sceneCandidates.set(scene.index, list);
    }),
  );

  // Check if we found any strict 1080p vertical candidates at all
  const totalCandidates = [...sceneCandidates.values()].reduce((acc, l) => acc + l.length, 0);
  if (totalCandidates === 0) {
    throw new StockQualityValidationError(
      `Odrzucono kandydatów niespełniających wymogu jakości: nie znaleziono żadnych pionowych klipów w jakości co najmniej 1080p (${MIN_STOCK_PORTRAIT_WIDTH}×${MIN_STOCK_PORTRAIT_HEIGHT}) w Pixabay ani Pexels dla tego scenariusza.`,
    );
  }

  // Rerank across all scenes in one multimodal Gemini 4 pass
  let aiPicks = new Map<number, { candidateKey: string; reason: string }>();
  let failoverNotice: FailoverNotice | undefined;
  try {
    const rerank = await rerankStockCandidatesWithGemini({
      script: { ...params.script, clips: scenes },
      sceneCandidates,
    });
    aiPicks = rerank.picks;
    failoverNotice = rerank.failoverNotice;
  } catch (err) {
    warnings.push(
      `Dobór oparto na punktacji technicznej (${err instanceof Error ? err.message.slice(0, 90) : 'limit rerankera AI'}).`,
    );
  }

  // Resolve unique ordered candidates per scene (avoid duplicates across scenes)
  const usedCandidateKeys = new Set<string>();
  const globalPool = [...sceneCandidates.values()].flat();
  const chosenForScene = new Map<number, { orderedPool: StockCandidate[]; reason: string }>();

  for (const scene of scenes) {
    const scenePool = sceneCandidates.get(scene.index) ?? [];
    const pick = aiPicks.get(scene.index);
    const ranked: StockCandidate[] = [];

    if (pick) {
      const pickedCand = scenePool.find((c) => c.candidateKey === pick.candidateKey);
      if (pickedCand && !usedCandidateKeys.has(pickedCand.candidateKey)) {
        ranked.push(pickedCand);
        usedCandidateKeys.add(pickedCand.candidateKey);
      }
    }

    for (const cand of scenePool) {
      if (!ranked.some((r) => r.candidateKey === cand.candidateKey) && !usedCandidateKeys.has(cand.candidateKey)) {
        ranked.push(cand);
      }
    }

    // Reserve primary top pick if we didn't have an AI pick
    if (ranked.length > 0 && !usedCandidateKeys.has(ranked[0].candidateKey)) {
      usedCandidateKeys.add(ranked[0].candidateKey);
    }

    // Ultimate fallback if scene pool had 0 unique clips
    if (ranked.length === 0) {
      const spare = globalPool.find((c) => !usedCandidateKeys.has(c.candidateKey)) ?? globalPool[0];
      if (spare) {
        ranked.push(spare);
        usedCandidateKeys.add(spare.candidateKey);
      }
    }

    chosenForScene.set(scene.index, {
      orderedPool: ranked,
      reason:
        pick?.reason ||
        `Automatycznie dopasowany klip pionowy (${ranked[0]?.provider === 'pexels' ? 'Pexels Full HD' : 'Pixabay'}) do sceny ${scene.index}.`,
    });
  }

  // Download all scene MP4s in parallel with automatic per-candidate retry on CDN failure
  const stamp = Date.now();
  const downloadedResults = await Promise.all(
    scenes.map(async (scene): Promise<MatchedStockVideoClip> => {
      const plan = chosenForScene.get(scene.index);
      const candidatesToTry = (plan?.orderedPool ?? []).filter((cand) =>
        isStrictFullHdPortrait(cand.width, cand.height),
      );
      if (candidatesToTry.length === 0) {
        throw new StockQualityValidationError(
          `Brak pionowego klipu o rozdzielczości co najmniej 1080p (${MIN_STOCK_PORTRAIT_WIDTH}×${MIN_STOCK_PORTRAIT_HEIGHT}) dla sceny ${scene.index}.`,
        );
      }

      let lastErr: unknown = null;
      for (const cand of candidatesToTry.slice(0, 6)) {
        const localFilename = `stock-scene-${String(scene.index).padStart(2, '0')}-${stamp}.mp4`;
        const outPath = path.join(jobDir, localFilename);
        try {
          const verified = await downloadVideoFile(cand, outPath, keys.pexelsKey);
          if (!isStrictFullHdPortrait(verified.width, verified.height)) {
            fs.rmSync(outPath, { force: true });
            throw new StockQualityValidationError(
              `Odrzucono pobrany klip dla sceny ${scene.index}: rozdzielczość ${verified.width}×${verified.height} jest mniejsza niż 1080p.`,
            );
          }
          return {
            clipIndex: scene.index,
            provider: cand.provider,
            providerVideoId: cand.providerVideoId,
            pageUrl: cand.pageUrl,
            downloadUrl: cand.downloadUrl,
            previewImageUrl: cand.previewImageUrl,
            localFilename,
            localPreviewUrl: `/api/assembly/files/${jobId}/${localFilename}`,
            width: verified.width,
            height: verified.height,
            durationSec: verified.durationSec,
            fileSizeBytes: verified.fileSizeBytes,
            authorName: cand.authorName,
            queryUsed: cand.queryUsed,
            matchConfidenceReason: plan?.reason || 'Dopasowanie automatyczne 9:16',
          };
        } catch (err) {
          lastErr = err;
          fs.rmSync(outPath, { force: true });
        }
      }

      if (lastErr instanceof StockQualityValidationError) {
        throw lastErr;
      }
      throw new Error(
        `Nie udało się pobrać pliku MP4 (>= 1080p) dla sceny ${scene.index}: ${
          lastErr instanceof Error ? lastErr.message : 'błąd sieci'
        }`,
      );
    }),
  );

  for (const clip of downloadedResults) {
    if (!isStrictFullHdPortrait(clip.width, clip.height)) {
      throw new StockQualityValidationError(
        `Walidacja jakości odrzuciła scenę ${clip.clipIndex}: rozdzielczość ${clip.width}×${clip.height} jest poniżej 1080p (${MIN_STOCK_PORTRAIT_WIDTH}×${MIN_STOCK_PORTRAIT_HEIGHT}).`,
      );
    }
  }

  // Persist manifest inside job directory so ZIP export always knows scene order & metadata
  const manifestPath = path.join(jobDir, 'stock-manifest.json');
  fs.writeFileSync(
    manifestPath,
    JSON.stringify(
      {
        jobId,
        script: params.script,
        clips: downloadedResults,
        createdAt: new Date().toISOString(),
      },
      null,
      2,
    ),
    'utf-8',
  );

  return {
    jobId,
    clips: downloadedResults.sort((a, b) => a.clipIndex - b.clipIndex),
    warnings: [...new Set(warnings)],
    bundleDownloadUrl: `/api/stock/download-bundle/${jobId}`,
    ...(failoverNotice ? { failoverNotice } : {}),
  };
}

function sanitizeZipSlug(raw: string): string {
  return raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'scena';
}

export async function createStockBundleZip(jobId: string): Promise<{
  buffer: Buffer;
  filename: string;
}> {
  const safeId = sanitizeJobId(jobId);
  const jobDir = getJobDir(safeId);
  const manifestPath = path.join(jobDir, 'stock-manifest.json');

  if (!fs.existsSync(manifestPath)) {
    throw new Error('Nie znaleziono paczki klipów stockowych dla tej sesji.');
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as {
    script?: GeneratedScript;
    clips?: MatchedStockVideoClip[];
  };

  const zip = new JSZip();
  const clips = [...(manifest.clips ?? [])].sort((a, b) => a.clipIndex - b.clipIndex);

  for (const clip of clips) {
    const filePath = path.join(jobDir, path.basename(clip.localFilename));
    if (!fs.existsSync(filePath)) continue;
    const roleSlug = sanitizeZipSlug(
      manifest.script?.clips.find((c) => c.index === clip.clipIndex)?.role || 'scena',
    );
    const num = String(clip.clipIndex).padStart(2, '0');
    zip.file(`${num}-${roleSlug}-${clip.provider}.mp4`, fs.readFileSync(filePath));
  }

  // Attach latest full One-Take WAV voiceover if generated in same jobDir
  const filesInJob = fs.readdirSync(jobDir);
  const wavs = filesInJob
    .filter((f) => /^tts-full-\d+\.wav$/.test(f))
    .sort()
    .reverse();
  if (wavs[0]) {
    zip.file('lektor-one-take.wav', fs.readFileSync(path.join(jobDir, wavs[0])));
  }

  // Attach complete scenario + SEO + stock attribution txt
  if (manifest.script) {
    const s = manifest.script;
    const lines: string[] = [
      `TYTUŁ: ${s.scriptTitle}`,
      `CZAS DOCELOWY: ${s.totalDurationSec}s | LICZBA SCEN: ${s.clips.length}`,
      `PORTAL DOCELOWY: https://raport-finansowy24.pl`,
      '',
      '=== SCENARIUSZ I KLIPY STOCKOWE (9:16 FULL HD) ===',
    ];
    for (const scene of s.clips) {
      const matched = clips.find((c) => c.clipIndex === scene.index);
      lines.push(
        `\n[Scena ${scene.index} · ${scene.startSec}s–${scene.endSec}s · ${scene.roleLabel}]`,
        `Lektor PL: ${scene.voiceoverPl}`,
        `Napis na ekranie: ${scene.onScreenText}`,
        `Kryterium wizualne: ${scene.visualCriteriaPl}`,
        matched
          ? `Wideo (${matched.provider.toUpperCase()}): ${matched.width}x${matched.height} (${matched.durationSec}s) | Autor: ${matched.authorName} | ${matched.pageUrl}`
          : 'Wideo: brak pliku',
      );
    }

    lines.push(
      '',
      '=== PEŁNY LEKTOR ONE-TAKE ===',
      s.fullVoiceoverPl,
      '',
      '=== METADANE SOCIAL & SEO ===',
      `YouTube Shorts Title: ${s.socialMeta.youtubeShorts.title}`,
      `YouTube Shorts Caption: ${s.socialMeta.youtubeShorts.caption}`,
      `TikTok Caption: ${s.socialMeta.tiktok.caption}`,
      `Reels Caption: ${s.socialMeta.instagramReels.caption}`,
      `Hashtagi YT: ${s.socialMeta.youtubeShorts.hashtags.join(' ')}`,
    );
    if (s.automationPack) {
      lines.push(
        `Słowa kluczowe SEO: ${s.automationPack.seoKeywords.join(', ')}`,
        `Przypięty komentarz: ${s.automationPack.endScreenAndCards.pinnedComment}`,
      );
    }

    zip.file('scenariusz-i-seo.txt', lines.join('\n'));
  }

  const buffer = await zip.generateAsync({
    type: 'nodebuffer',
    compression: 'DEFLATE',
    compressionOptions: { level: 3 },
  });

  const slug = sanitizeZipSlug(manifest.script?.scriptTitle || 'bankier-short');
  return {
    buffer,
    filename: `bankier-stock-916-${slug}.zip`,
  };
}
