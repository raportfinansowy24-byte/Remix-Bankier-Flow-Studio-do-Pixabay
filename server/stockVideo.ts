import fs from 'node:fs';
import path from 'node:path';
import { Type } from '@google/genai';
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
  code: 'RESOLUTION_BELOW_1080P' | 'STOCK_FALLBACK_UNRESOLVED';
  constructor(
    message: string,
    code: 'RESOLUTION_BELOW_1080P' | 'STOCK_FALLBACK_UNRESOLVED' = 'RESOLUTION_BELOW_1080P',
  ) {
    super(message);
    this.name = 'StockQualityValidationError';
    this.code = code;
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

const HARD_BLOCKED_VISUAL_TERMS = [
  'quran',
  'koran',
  'mosque',
  'masjid',
  'prayer',
  'praying',
  'church',
  'bible',
  'temple',
  'wedding',
  'bride',
  'pinterest',
  'tiktok ui',
  'instagram app',
  'american flag',
  'dollar',
  'dollars',
  'us dollar',
  'dollar bill',
  'usa flag',
  'us flag',
  'school bus',
  'yellow bus',
  'yellow cab',
  'new york taxi',
  'times square',
  'turkish lira',
  'lira',
  'indian rupee',
  'rupee',
  'casino',
  'roulette',
  'halloween',
  'christmas tree',
  'form 1040',
  '1040 form',
  'irs form',
  'w-2',
  'w2 form',
  'tax return usa',
  'us tax',
  'pot of gold',
  'gold pot',
  'leprechaun',
  'st patrick',
  'saint patrick',
  'treasure chest',
  'pirate coin',
  'chocolate coin',
  'fake money',
  'toy money',
  'monopoly',
  'gaming chair',
  'gaming desk',
  'gaming setup',
  'rgb keyboard',
  'rgb desk',
  'rgb light',
  'esports',
  'streamer',
  'gamer',
  'video game',
  'kitten',
  'puppy',
  'sleeping cat',
  'cat on keyboard',
  'dog on keyboard',
  'past due',
  'overdue',
  'late notice',
  'final notice',
  'credit score',
  'fico',
  'collection notice',
  'unpaid bill',
];

const SAFE_FINANCE_FALLBACK_QUERIES: Record<string, string[]> = {
  hook: [
    'counting Polish zloty banknotes hands',
    'PLN banknotes calculator financial desk',
    'signing financial document close up',
    'Polish coins stack saving money',
  ],
  fact: [
    'business analytics chart laptop',
    'signing mortgage contract pen',
    'bank card payment terminal',
    'financial documents calculator desk',
  ],
  context: [
    'modern office glass building',
    'Polish coins jar saving money',
    'accountant paperwork calculator',
    'Polish city business district',
  ],
  proof: [
    'Polish coins stack glass jar',
    'house keys wooden table',
    'PLN cash counting desk',
    'business graph screen closeup',
  ],
  payoff_cta: [
    'person typing laptop dark office',
    'happy couple house keys',
    'businesswoman tablet modern office',
    'counting money savings jar',
  ],
};

// Consumer-debt scenes must show the borrower's problem or loan paperwork,
// not an abstract market chart or a trading desk.
export const CONSUMER_DEBT_FALLBACK_QUERIES: string[] = [
  'person reviewing loan documents with calculator',
  'borrower comparing loan payments and bills at desk',
  'couple discussing debt consolidation paperwork',
  'credit card bills and calculator close up',
];

// Payroll / social-contribution scenes (ZUS, skladki, koszty pracy) must resolve to
// business visuals (owner, accountant, payslip, documents), never generic office
// stock. These aliases are promoted ahead of role fallbacks for such scenes.
export const SOCIAL_CONTRIBUTION_FALLBACK_QUERIES: string[] = [
  'small business owner reviewing payroll costs at desk with calculator',
  'accountant calculating social insurance contributions on desk',
  'employee payslip and calculator close up on desk',
  'entrepreneur reviewing business expenses and tax documents',
];

export function isSocialContributionContext(context: string): boolean {
  const lower = (context || '').toLowerCase();
  return /\bzus\b|składk|skladk|social insurance|payroll|ubezpiecze[nń] spo|zakład ubezpiecze|koszt[yó]w pracy|koszty pracy|contribution/.test(
    lower,
  );
}

export function isConsumerDebtContext(context: string): boolean {
  const lower = (context || '').toLowerCase();
  return /konsolid|kredyt|kredytów|kredytow|rata|raty|zadłuż|zadluz|dług|dlug|oprocent|rrso|loan|loans|debt|borrowing|interest rate/.test(
    lower,
  );
}

export function isCandidateVisuallyBlocked(
  candidate: StockCandidate,
  scriptTitle = '',
  sceneContext = '',
): boolean {
  const haystack = `${candidate.tags} ${candidate.pageUrl} ${candidate.queryUsed}`.toLowerCase();
  const contextLower = `${scriptTitle} ${sceneContext}`.toLowerCase();
  for (const term of HARD_BLOCKED_VISUAL_TERMS) {
    // Block off-topic settings and symbols, never people based on race, skin colour,
    // ethnicity, religion, age, gender, or appearance.
    if (haystack.includes(term) && !contextLower.includes(term)) {
      return true;
    }
  }

  // Domain guardrails: a technically valid stock can still contradict the spoken fact.
  const mentionsMiningOrRetirement = /górnic|kopalni|emerytur|zus|świadczeni/.test(contextLower);
  const mentionsPolishTax = /\b(pit|cit|vat|podat|skarbówk|urząd skarbowy|ulga|progu|kwota wolna|dochodow)/.test(contextLower);
  const explicitlyUsTopic = /\b(usd|dolar|dollar|ameryk|usa|irs|kaliforni|california)\b/.test(contextLower);
  const mentionsPln = /\b(pln|zł|złotych|złoty|złotówk)/.test(contextLower);
  const explicitlyEuroTopic = /\beuro\b|eur|europ(?:e|ę|ą)/.test(contextLower);
  const isEuroVisual = /\beuro\b|eur|euro banknote|euro cash|european cash/.test(haystack);
  const isHomeInsuranceVisual = /home insurance|house insurance|insurance policy|home policy|ubezpieczen/.test(
    haystack,
  );
  const isMiningMismatch = /beach|holiday|kitchen|cooking|home insurance|house insurance|insurance policy/.test(
    haystack,
  );
  const isRetirementPropertyVisual =
    /house keys|home keys|apartment keys|real estate|property|house|mortgage|home purchase|nieruchom/.test(
      haystack,
    );
  const isDollarVisual = /\bdollar\b|dollars|usd|american money|us currency/.test(haystack);
  const isUsTaxFormVisual = /\b(1040|irs|w-?2|federal tax|individual income tax return)\b/.test(haystack);
  const isEnglishDebtNoticeVisual = /\b(past due|overdue|late notice|final notice|credit score|fico|collection notice)\b/.test(
    haystack,
  );
  const isCheesyNoveltyVisual = /pot of gold|gold pot|leprechaun|saint patrick|st patrick|treasure chest|gaming chair|gaming desk|gaming setup|rgb/.test(haystack);
  const mentionsSocialContribution = isSocialContributionContext(contextLower);
  const mentionsConsumerDebt = isConsumerDebtContext(contextLower);
  const isTradingVisual =
    /trading|trader|stock market|stock exchange|stock chart|\bstocks\b|share price|market chart|candlestick|forex|crypto|cryptocurrency|wig20|nasdaq|dow jones|market index|portfolio|brokerage/.test(
      haystack,
    );
  const explicitlyMarketTopic =
    /gield|giełd|akcj|indeks|wig20|notowan|inwestor|trading|stock market|forex|crypto/.test(
      contextLower,
    );
  const isPetVisual = /\b(cat|kitten|dog|puppy|pet)\b/.test(haystack);

  if (mentionsPln && !explicitlyEuroTopic && isEuroVisual) return true;
  if (mentionsMiningOrRetirement && isHomeInsuranceVisual) return true;
  if (mentionsMiningOrRetirement && isMiningMismatch) return true;
  if (mentionsMiningOrRetirement && isRetirementPropertyVisual) return true;
  if (!explicitlyUsTopic && isDollarVisual) return true;
  if (mentionsPolishTax && !explicitlyUsTopic && isUsTaxFormVisual) return true;
  if (!explicitlyUsTopic && isEnglishDebtNoticeVisual) return true;
  if (mentionsConsumerDebt && !explicitlyMarketTopic && isTradingVisual) return true;
  if (isCheesyNoveltyVisual) return true;
  if (mentionsSocialContribution && isPetVisual) return true;
  return false;
}

function sanitizeStockQueryText(rawQuery: string): string {
  const q = rawQuery.replace(/[^\p{L}\p{N}\s-]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!q) return '';
  const lower = q.toLowerCase();
  // Anchor ambiguous single-word traps to finance context
  if (lower === 'reading' || lower === 'book' || lower === 'council' || lower === 'meeting') {
    return `${q} finance office`;
  }
  if (lower === 'phone screen' || lower === 'smartphone screen') {
    return 'business analytics chart laptop';
  }
  return q.slice(0, 95);
}

const HOOK_VISUAL_CUES = [
  'calculator',
  'calculating',
  'payslip',
  'pay slip',
  'payroll',
  'salary',
  'wage',
  'tax',
  'taxes',
  'tax return',
  'tax form',
  'document',
  'documents',
  'paperwork',
  'invoice',
  'bill',
  'bills',
  'receipt',
  'price',
  'price tag',
  'shopping',
  'grocery',
  'mortgage',
  'loan',
  'bank',
  'banking',
  'money',
  'cash',
  'wallet',
  'chart',
  'stock market',
  'investment',
  'phone banking',
];

const HOOK_ACTION_CUES = [
  'checking',
  'reviewing',
  'calculating',
  'counting',
  'comparing',
  'signing',
  'writing',
  'paying',
  'reading',
  'opening',
  'showing',
];

const HOOK_GENERIC_NOISE_CUES = [
  'city',
  'skyline',
  'cityscape',
  'skyscraper',
  'glass building',
  'modern office',
  'traffic',
  'abstract',
  'blurred',
  'background',
  'lobby',
  'coffee cup',
];

const HOOK_OBJECT_FIRST_CUES = [
  'hands',
  'hand',
  'loan document',
  'loan documents',
  'paperwork',
  'bill',
  'bills',
  'receipt',
  'calculator',
  'credit card',
  'bank statement',
];

const HOOK_FACE_CUES = [
  'portrait',
  'headshot',
  'close up face',
  'businessman meeting',
  'businesswoman meeting',
  'people meeting',
];

function normalizeSearchText(value: string): string {
  return value
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function countMatchingCues(text: string, cues: string[]): number {
  const padded = ` ${normalizeSearchText(text)} `;
  if (padded.length <= 2) return 0;
  return cues.reduce((count, cue) => {
    const cleanCue = normalizeSearchText(cue);
    if (!cleanCue) return count;
    return count + (padded.includes(` ${cleanCue} `) ? 1 : 0);
  }, 0);
}

function scoreHookVisualRelevance(
  candidate: StockCandidate,
  scene: StockSceneClip,
): number {
  if (scene.role !== 'hook') return 0;

  const specificQuery = normalizeSearchText(scene.stockSearchQueries?.specific || '');
  const candidateQuery = normalizeSearchText(candidate.queryUsed);
  const pageSlug = normalizeSearchText(
    (() => {
      try {
        return new URL(candidate.pageUrl).pathname.replace(/[-/_]+/g, ' ');
      } catch {
        return '';
      }
    })(),
  );
  // Score cues on actual video metadata (tags + URL slug), never echoing queryUsed
  // so off-topic search hits don't get boosted just for being returned by a good query.
  const actualMetaText = normalizeSearchText([candidate.tags, pageSlug].join(' '));
  const visualCueCount = countMatchingCues(actualMetaText, HOOK_VISUAL_CUES);
  const actionCueCount = countMatchingCues(actualMetaText, HOOK_ACTION_CUES);
  const genericNoiseCount = countMatchingCues(actualMetaText, HOOK_GENERIC_NOISE_CUES);
  const consumerDebtHook = isConsumerDebtContext(
    `${scene.voiceoverPl} ${scene.onScreenText} ${scene.visualCriteriaPl} ${scene.stockSearchQueries?.specific || ''}`,
  );
  const objectFirstCount = countMatchingCues(actualMetaText, HOOK_OBJECT_FIRST_CUES);
  const faceCueCount = countMatchingCues(actualMetaText, HOOK_FACE_CUES);

  let score = 0;

  // Kandydat z literalnego zapytania sceny ma pierwszeństwo, jeśli jego tagi nie są generycznym szumem.
  if (
    specificQuery &&
    candidateQuery === specificQuery &&
    (visualCueCount > 0 || (genericNoiseCount === 0 && !candidate.tags.trim()))
  ) {
    score += 18;
  }

  // Hook musi mieć konkretny obiekt finansowy, nie tylko ogólne "office" lub "city".
  if (visualCueCount >= 1) score += 12;
  if (visualCueCount >= 2) score += 10;

  // Czynność daje widzowi informację już w pierwszej sekundzie.
  if (actionCueCount >= 1) score += 8;

  // Kara dla generycznych ujęć biura/miasta bez konkretnego obiektu i czynności.
  if (visualCueCount === 0 && actionCueCount === 0) {
    score -= 22;
  } else if (visualCueCount === 0) {
    score -= 8;
  }
  if (genericNoiseCount > 0 && visualCueCount === 0) {
    score -= 18;
  }

  // For consumer-credit hooks, lead with the financial evidence itself rather
  // than an anonymous portrait: hands, bills, paperwork and calculator read
  // faster and leave cleaner space for the verified headline.
  if (consumerDebtHook && objectFirstCount >= 1) score += 14;
  if (consumerDebtHook && objectFirstCount >= 2) score += 6;
  if (consumerDebtHook && objectFirstCount === 0 && faceCueCount > 0) score -= 12;

  // Krótkie ujęcia lepiej nadają się do otwarcia; unikamy powolnych klipów.
  if (candidate.durationSec >= 2.5 && candidate.durationSec <= 12) {
    score += 8;
  } else if (candidate.durationSec > 20) {
    score -= 8;
  }

  return score;
}

export function scoreCandidateDeterministic(
  candidate: StockCandidate,
  scene: StockSceneClip,
): number {
  let score = candidate.queryTierScore * 30;

  // Hook ma być pierwszą, czytelną wizualnie informacją filmu.
  if (scene.role === 'hook') {
    score += 20;
    score += scoreHookVisualRelevance(candidate, scene);
  }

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

  // Hard penalty if blocked terms slipped into tags
  if (
    isCandidateVisuallyBlocked(
      candidate,
      '',
      `${scene.voiceoverPl} ${scene.onScreenText} ${scene.visualCriteriaPl} ${scene.stockSearchQueries?.specific || ''}`,
    )
  ) {
    score -= 1000;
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
  scriptTitle = '',
): Promise<StockCandidate[]> {
  const byKey = new Map<string, StockCandidate>();
  const addCandidates = (list: StockCandidate[]) => {
    for (const c of list) {
      if (
        isCandidateVisuallyBlocked(
          c,
          scriptTitle,
          `${scene.voiceoverPl} ${scene.onScreenText} ${scene.visualCriteriaPl} ${scene.stockSearchQueries?.specific || ''}`,
        )
      )
        continue;
      const existing = byKey.get(c.candidateKey);
      if (!existing || c.queryTierScore > existing.queryTierScore) {
        byKey.set(c.candidateKey, c);
      }
    }
  };

  const queries = [
    { q: sanitizeStockQueryText(scene.stockSearchQueries?.specific || ''), tier: 3 },
    { q: sanitizeStockQueryText(scene.stockSearchQueries?.metaphor || ''), tier: 2 },
    { q: sanitizeStockQueryText(scene.stockSearchQueries?.broad || ''), tier: 1 },
  ].filter((item) => item.q.length > 0);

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

  // 2. Fallback: Pexels Videos API (strictly Full HD portrait; prefer Polish locale for regional relevance)
  const currentFullHdCount = [...byKey.values()].filter(
    (c) => c.width >= 1080 && c.height >= 1920,
  ).length;
  if (keys.pexelsKey && (!keys.pixabayKey || currentFullHdCount < 4)) {
    for (const item of queries) {
      try {
        const list = await searchPexelsVideos({
          query: item.q,
          locale: 'pl-PL',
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

  // 3. Emergency 3rd-tier fallback: safe finance queries on Pexels/Pixabay before generic popular
  if (byKey.size === 0) {
    const sceneContext = `${scriptTitle} ${scene.voiceoverPl} ${scene.onScreenText} ${scene.visualCriteriaPl} ${scene.stockSearchQueries?.specific || ''}`;
    const safeList = isSocialContributionContext(sceneContext)
      ? SOCIAL_CONTRIBUTION_FALLBACK_QUERIES
      : isConsumerDebtContext(sceneContext)
        ? CONSUMER_DEBT_FALLBACK_QUERIES
        : (SAFE_FINANCE_FALLBACK_QUERIES[scene.role] ?? SAFE_FINANCE_FALLBACK_QUERIES.fact);
    for (const safeQ of safeList.slice(0, 2)) {
      if (keys.pexelsKey) {
        try {
          addCandidates(
            await searchPexelsVideos({
              query: safeQ,
              locale: 'en-US',
              apiKey: keys.pexelsKey,
              queryTierScore: 2,
            }),
          );
        } catch {
          // Ignore
        }
      }
      if (keys.pixabayKey && byKey.size < 3) {
        try {
          addCandidates(await searchPixabayVideos(safeQ, keys.pixabayKey, 2));
        } catch {
          // Ignore
        }
      }
    }
  }

  if (byKey.size === 0 && keys.pexelsKey) {
    try {
      const popular = await fetchPexelsPopularPortraitFallback(keys.pexelsKey);
      addCandidates(popular);
    } catch {
      // Ignore
    }
  }

  return [...byKey.values()].sort((a, b) => {
    const scoreDiff =
      scoreCandidateDeterministic(b, scene) - scoreCandidateDeterministic(a, scene);
    if (scoreDiff !== 0) return scoreDiff;
    if (scene.role === 'hook') return a.durationSec - b.durationSec;
    return a.candidateKey.localeCompare(b.candidateKey);
  });
}

async function gatherSafeFinanceFallbackCandidates(params: {
  scene: StockSceneClip;
  keys: { pixabayKey: string; pexelsKey: string };
  excludedKeys: Set<string>;
  scriptTitle: string;
}): Promise<StockCandidate[]> {
  const byKey = new Map<string, StockCandidate>();
  const sceneContext = `${params.scriptTitle} ${params.scene.voiceoverPl} ${params.scene.onScreenText} ${params.scene.visualCriteriaPl} ${params.scene.stockSearchQueries?.specific || ''}`;
  const roleQueries = isSocialContributionContext(sceneContext)
    ? SOCIAL_CONTRIBUTION_FALLBACK_QUERIES
    : isConsumerDebtContext(sceneContext)
      ? CONSUMER_DEBT_FALLBACK_QUERIES
      : (SAFE_FINANCE_FALLBACK_QUERIES[params.scene.role] ??
        SAFE_FINANCE_FALLBACK_QUERIES.fact);
  const fallbackPool =
    params.scene.role === 'hook'
      ? [
          ...roleQueries,
          'calculator bills finance',
          'signing financial document close up',
          'counting money cash wallet',
          'coins savings jar',
        ]
      : [
          ...roleQueries,
          'calculator bills finance',
          'coins savings jar',
          'business laptop analytics',
          'modern office glass building',
        ];
  const uniqueQueries = [...new Set(fallbackPool)];

  const addClean = (list: StockCandidate[]) => {
    for (const c of list) {
      if (params.excludedKeys.has(c.candidateKey)) continue;
      if (
        isCandidateVisuallyBlocked(
          c,
          params.scriptTitle,
          `${params.scene.voiceoverPl} ${params.scene.onScreenText} ${params.scene.visualCriteriaPl} ${params.scene.stockSearchQueries?.specific || ''}`,
        )
      )
        continue;
      if (!isStrictFullHdPortrait(c.width, c.height)) continue;
      const existing = byKey.get(c.candidateKey);
      if (!existing || c.queryTierScore > existing.queryTierScore) {
        byKey.set(c.candidateKey, c);
      }
    }
  };

  for (const q of uniqueQueries) {
    if (params.keys.pexelsKey) {
      try {
        addClean(
          await searchPexelsVideos({
            query: q,
            locale: 'en-US',
            apiKey: params.keys.pexelsKey,
            queryTierScore: 2.8,
          }),
        );
      } catch {
        // Ignore single fallback query failure
      }
    }
    if (params.keys.pixabayKey && byKey.size < 6) {
      try {
        addClean(await searchPixabayVideos(q, params.keys.pixabayKey, 2.6));
      } catch {
        // Ignore single fallback query failure
      }
    }
    if (byKey.size >= 8) break;
  }

  return [...byKey.values()].sort((a, b) => {
    const scoreDiff =
      scoreCandidateDeterministic(b, params.scene) -
      scoreCandidateDeterministic(a, params.scene);
    if (scoreDiff !== 0) return scoreDiff;
    if (params.scene.role === 'hook') return a.durationSec - b.durationSec;
    return a.candidateKey.localeCompare(b.candidateKey);
  });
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

interface RerankScenePick {
  candidateKey: string;
  reason: string;
  relevanceScore: number;
  rejectAllInScene: boolean;
  rejectedReason?: string;
}

async function rerankStockCandidatesWithGemini(params: {
  script: GeneratedScript;
  scenesToEvaluate: StockSceneClip[];
  sceneCandidates: Map<number, StockCandidate[]>;
  reservedKeys?: Set<string>;
}): Promise<{
  picks: Map<number, RerankScenePick>;
  failoverNotice?: FailoverNotice;
}> {
  const topPerScene = new Map<number, StockCandidate[]>();
  const uniqueThumbCandidates = new Map<string, StockCandidate>();

  for (const scene of params.scenesToEvaluate) {
    const pool = (params.sceneCandidates.get(scene.index) ?? []).filter(
      (c) => !params.reservedKeys?.has(c.candidateKey),
    );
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

  const sceneSummaryText = params.scenesToEvaluate
    .map((scene) => {
      const candidates = topPerScene.get(scene.index) ?? [];
      const candText = candidates
        .map(
          (c) =>
            `  * ${c.candidateKey} [${c.provider.toUpperCase()} | ${c.width}x${c.height} | ${c.durationSec.toFixed(1)}s | query="${c.queryUsed}" | tags="${c.tags.slice(0, 90)}"]`,
        )
        .join('\n');
      return `SCENA ${scene.index} (role="${scene.role}" · ${scene.roleLabel}, czas ${scene.targetDurationSec}s):
- Lektor PL: "${scene.voiceoverPl}"
- Napis na ekranie: "${scene.onScreenText}"
- Kryterium wizualne: ${scene.visualCriteriaPl}
- Wykluczenia (ODRZUCAJ!): ${(scene.negativeExclusions ?? []).join(', ') || 'brak obcych napisów, aplikacji, flag USA i scen religijnych'}
- Kandydaci:\n${candText || '  (brak kandydatów)'}`;
    })
    .join('\n\n');

  const reservedNote =
    params.reservedKeys && params.reservedKeys.size > 0
      ? `\nUWAGA: Następujące candidateKey są już użyte w innych scenach i są ZABRONIONE: ${[...params.reservedKeys].join(', ')}.`
      : '';

  parts.push({
    text: `Jesteś bezkompromisowym reżyserem montażu i kontrolerem jakości wizualnej (QA) pionowych filmów 9:16 dla polskiego portalu finansowego raport-finansowy24.pl.
Masz ocenić miniatury kandydatów dla podanych scen (${params.scenesToEvaluate.map((s) => s.index).join(', ')}) i dobrać NAJLEPSZY klip — ALBO ODRZUCIĆ wszystkich kandydatów danej sceny, jeśli żaden nie pasuje!

Tytuł filmu: "${params.script.scriptTitle}"${reservedNote}

ZASADY DOBORU I BEZWZGLĘDNEGO ODRZUCANIA (KRYTYCZNE):
1. ZERO POWTÓRZEŃ: Każda scena MUSI otrzymać INNY "candidateKey"! Nigdy nie przypisuj tego samego klipu do dwóch różnych scen.
2. ZASADA REPREZENTACJI I KREATYWNEGO WYBORU: Nie odrzucaj i nie preferuj kandydatów na podstawie rasy, koloru skóry, pochodzenia, religii, wieku, płci ani wyglądu osób. Oceniaj wyłącznie miejsce, symbole, walutę, język widocznego interfejsu, adekwatność finansową i jakość kadru. Premiuj kandydata, który ma wyraźny focal point, ruch, emocję, kontrast, ciekawy detal albo czytelną metaforę wspierającą scenę. Gdy dostępne są równorzędne ujęcia, preferuj neutralne lub polsko-europejskie realia.
3. TWARDE ODRZUCENIE OFF-TOPIC (ustaw "rejectAllInScene": true oraz "relevanceScore" <= 4, jeśli WSZYSCY kandydaci danej sceny mają którąkolwiek z tych wad):
   - Sceny religijne lub kulturowo niepowiązane z finansami (np. modlitwa, czytanie Koranu/Biblii, meczet, kościół) przy temacie gospodarki/banków/stóp %.
   - Ekrany smartfonów/tabletów z wyraźnym obcym interfejsem aplikacji lub angielskim tekstem niezwiązanym z finansami (np. Pinterest, sklepy, zagraniczne social media).
   - Wyraźne flagi USA, żółte amerykańskie autobusy szkolne, nowojorskie taksówki, reklamy Times Square albo symbole typowo amerykańskie w kadrze lub w tle (chyba że temat dotyczy bezpośrednio USA/USD).
   - Wyraźne egzotyczne lub nieeuropejskie banknoty na pierwszym planie (np. liry tureckie, rupie, banknoty z obcymi portretami/alfabetami inne niż PLN/EUR/USD) w materiale o polskich finansach.
   - Ujęcia całkowicie oderwane od finansów, nieruchomości, pracy biurowej, cen lub oszczędności (np. plaża, gotowanie, ślub, sport, kasyno).
   - ZAWSZE odrzuć obrazowo sprzeczne materiały: euro lub obce waluty, gdy lektor mówi o złotych/PLN; amerykańskie formularze podatkowe (np. IRS Form 1040, W-2), gdy lektor mówi o polskim PIT/podatkach; kiczowate/bajkowe motywy (kociołek ze złotymi monetami, skrzynia skarbów, czekoladowe monety, zabawkowe pieniądze); fotele gamingowe i biurka z RGB niezwiązane z finansami; polisę domu lub formularz ubezpieczenia, gdy lektor mówi o ZUS, emeryturze, świadczeniach albo górnictwie.
   - Jeśli lektor wskazuje konkretną branżę, instytucję, produkt albo zdarzenie, preferuj obraz tej branży/instytucji/produktu. Neutralny wykres lub biurowy kalkulator jest znacznie lepszy niż błędny albo kiczowaty stock.
4. SKALA DOPASOWANIA ("relevanceScore" 1–10):
   - 8–10: Idealne lub bardzo mocne ujęcie finansowe/biznesowe/życiowe spójne z tekstem lektora.
   - 6–7: Akceptowalne, neutralne ujęcie biurowe/miejskie/finansowe bez błędów.
   - 1–5: Nietrafione lub niezgodne z wykluczeniami — system automatycznie odrzuci i dopyta bezpieczne frazy finansowe!
5. CZYSTOŚĆ KADRU POD NAPISY: Preferuj ujęcia pionowe bez zbędnego bałaganu w dolnej części kadru, ale nie odrzucaj dynamicznego lub odważnego kadru tylko dlatego, że nie jest neutralny — jeśli ma silny punkt skupienia i zostawia czytelne miejsce na napisy.
6. SPÓJNOŚĆ JĘZYKOWA I WALUTOWA: Czytaj treść sceny dosłownie. Nie uznawaj euro za odpowiednik złotówek i nie uznawaj dowolnego formularza za dokument emerytalny.
7. DLA SCENY O ROLI "hook": pierwsza sekunda musi pokazywać konkretny obiekt lub czynność związane z tezą. Preferuj zbliżenie na kalkulator, pasek wynagrodzenia, dokument, rachunek, etykietę cenową, wykres albo podpisywane dokumenty. Odrzucaj generyczne biurko, samo miasto, abstrakcyjne banknoty i atmosferyczne ujęcia bez czynności. Liczba z hooka może być nałożona przez aplikację — stock nie musi zawierać tej samej liczby.
8. Wybieraj WYŁĄCZNIE z podanych "candidateKey" dla danej sceny (jeśli "rejectAllInScene": true, możesz wpisać "" lub najbezpieczniejszy z listy, ale koniecznie ustaw "relevanceScore" <= 4 i podaj powód odrzucenia w "rejectedReasonPl").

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
            relevanceScore: { type: Type.INTEGER },
            rejectAllInScene: { type: Type.BOOLEAN },
            rejectedReasonPl: { type: Type.STRING },
            matchConfidenceReasonPl: { type: Type.STRING },
          },
          required: [
            'clipIndex',
            'candidateKey',
            'relevanceScore',
            'rejectAllInScene',
            'matchConfidenceReasonPl',
          ],
        },
      },
    },
    required: ['selections'],
  };

  const rerankContext = `Reranking i weryfikacja wizualna ${params.scenesToEvaluate.length} scen stockowych (Pixabay/Pexels)`;
  const res = await runWithGeminiFailover(
    rerankContext,
    (ai) =>
      ai.models.generateContent({
        model: 'gemini-3.1-flash-lite',
        contents: parts,
        config: {
          responseMimeType: 'application/json',
          responseSchema: rerankSchema,
        },
      }),
    { model: 'gemini-3.1-flash-lite', timeoutMs: 16_000, maxTransientRetries: 1 },
  );

  const raw = (res.data.text ?? '').trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const parsed = JSON.parse(raw || '{}') as {
    selections?: Array<{
      clipIndex?: number;
      candidateKey?: string;
      relevanceScore?: number;
      rejectAllInScene?: boolean;
      rejectedReasonPl?: string;
      matchConfidenceReasonPl?: string;
    }>;
  };

  const picks = new Map<number, RerankScenePick>();
  const usedKeys = new Set<string>(params.reservedKeys ?? []);

  for (const sel of parsed.selections ?? []) {
    const idx = Number(sel.clipIndex);
    if (!Number.isFinite(idx)) continue;
    const relevanceScore = Math.max(1, Math.min(10, Number(sel.relevanceScore) || 5));
    const rejectAllInScene = Boolean(sel.rejectAllInScene) || relevanceScore < 6;
    const key = String(sel.candidateKey || '').trim();
    const pool = topPerScene.get(idx) ?? params.sceneCandidates.get(idx) ?? [];
    const validKey =
      !rejectAllInScene &&
      key &&
      !usedKeys.has(key) &&
      pool.some((c) => c.candidateKey === key)
        ? key
        : '';

    if (validKey) {
      usedKeys.add(validKey);
    }

    picks.set(idx, {
      candidateKey: validKey,
      relevanceScore,
      rejectAllInScene: rejectAllInScene || !validKey,
      rejectedReason: String(sel.rejectedReasonPl || '').trim() || undefined,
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
      const list = await gatherSceneCandidates(scene, keys, warnings, params.script.scriptTitle);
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

  // Pass 1: Rerank & visually verify across all scenes in one multimodal Gemini 4 pass
  let aiPicks = new Map<number, RerankScenePick>();
  let failoverNotice: FailoverNotice | undefined;
  let rerankerSucceeded = false;
  try {
    const rerank = await rerankStockCandidatesWithGemini({
      script: { ...params.script, clips: scenes },
      scenesToEvaluate: scenes,
      sceneCandidates,
    });
    aiPicks = rerank.picks;
    failoverNotice = rerank.failoverNotice;
    rerankerSucceeded = true;
  } catch (err) {
    warnings.push(
      `Dobór oparto na punktacji technicznej (${err instanceof Error ? err.message.slice(0, 90) : 'limit rerankera AI'}).`,
    );
  }

  // Pass 2: Automatically reject off-topic scenes flagged by AI and re-query safe finance phrases
  if (rerankerSucceeded) {
    const rejectedScenes = scenes.filter((scene) => {
      const pick = aiPicks.get(scene.index);
      return !pick || pick.rejectAllInScene || pick.relevanceScore < 6 || !pick.candidateKey;
    });

    if (rejectedScenes.length > 0) {
      const unresolvedRejectedSceneIndices = new Set(rejectedScenes.map((scene) => scene.index));
      const acceptedKeys = new Set<string>();
      for (const scene of scenes) {
        const pick = aiPicks.get(scene.index);
        if (pick && !pick.rejectAllInScene && pick.relevanceScore >= 6 && pick.candidateKey) {
          acceptedKeys.add(pick.candidateKey);
        }
      }

      const rejectedOldTopKeys = new Set<string>(acceptedKeys);
      for (const rejScene of rejectedScenes) {
        for (const oldCand of (sceneCandidates.get(rejScene.index) ?? []).slice(0, 4)) {
          rejectedOldTopKeys.add(oldCand.candidateKey);
        }
      }

      const recoveredScenes: StockSceneClip[] = [];
      await Promise.all(
        rejectedScenes.map(async (rejScene) => {
          const safeList = await gatherSafeFinanceFallbackCandidates({
            scene: rejScene,
            keys,
            excludedKeys: rejectedOldTopKeys,
            scriptTitle: params.script.scriptTitle,
          });
          if (safeList.length > 0) {
            sceneCandidates.set(rejScene.index, safeList);
            recoveredScenes.push(rejScene);
          }
        }),
      );

      if (recoveredScenes.length > 0) {
        try {
          const pass2 = await rerankStockCandidatesWithGemini({
            script: { ...params.script, clips: scenes },
            scenesToEvaluate: recoveredScenes,
            sceneCandidates,
            reservedKeys: acceptedKeys,
          });
          if (pass2.failoverNotice) failoverNotice = pass2.failoverNotice;

          for (const rejScene of recoveredScenes) {
            const p2Pick = pass2.picks.get(rejScene.index);
            if (p2Pick && p2Pick.candidateKey) {
              aiPicks.set(rejScene.index, {
                ...p2Pick,
                reason: `${p2Pick.reason} (po odrzuceniu nietrafionego klipu i ponownym doborze finansowym)`,
              });
              unresolvedRejectedSceneIndices.delete(rejScene.index);
            } else {
              const bestSafe = (sceneCandidates.get(rejScene.index) ?? []).find(
                (c) => !acceptedKeys.has(c.candidateKey),
              );
              if (bestSafe) {
                acceptedKeys.add(bestSafe.candidateKey);
                aiPicks.set(rejScene.index, {
                  candidateKey: bestSafe.candidateKey,
                  relevanceScore: 7,
                  rejectAllInScene: false,
                  reason: `Bezpieczny klip finansowy (${bestSafe.provider === 'pexels' ? 'Pexels' : 'Pixabay'}: „${bestSafe.queryUsed}”) dobrany automatycznie po odrzuceniu nietrafionej sceny.`,
                });
                unresolvedRejectedSceneIndices.delete(rejScene.index);
              }
            }
          }
        } catch {
          // Even if Pass 2 rerank times out, use the clean finance fallback pool
          for (const rejScene of recoveredScenes) {
            const bestSafe = (sceneCandidates.get(rejScene.index) ?? []).find(
              (c) => !acceptedKeys.has(c.candidateKey),
            );
            if (bestSafe) {
              acceptedKeys.add(bestSafe.candidateKey);
              aiPicks.set(rejScene.index, {
                candidateKey: bestSafe.candidateKey,
                relevanceScore: 7,
                rejectAllInScene: false,
                reason: `Bezpieczny klip finansowy („${bestSafe.queryUsed}”) dobrany po odrzuceniu nietrafionej sceny.`,
              });
              unresolvedRejectedSceneIndices.delete(rejScene.index);
            }
          }
        }
      }

      if (unresolvedRejectedSceneIndices.size > 0) {
        throw new StockQualityValidationError(
          `Nie znaleziono poprawnego zamiennika po odrzuceniu ujęć AI dla scen: ${[
            ...unresolvedRejectedSceneIndices,
          ].join(', ')}. Zmień zapytania wizualne lub spróbuj ponownie.`,
          'STOCK_FALLBACK_UNRESOLVED',
        );
      }

      warnings.push(
        `AI odrzuciło nietrafione ujęcia w scenach: ${rejectedScenes.map((s) => s.index).join(', ')} i automatycznie ponownie wyszukało bezpieczne frazy finansowe w Pexels/Pixabay.`,
      );
    }
  }

  // Resolve unique ordered candidates per scene (avoid duplicates across scenes)
  const usedCandidateKeys = new Set<string>();
  const globalPool = [...sceneCandidates.values()].flat();
  const chosenForScene = new Map<number, { orderedPool: StockCandidate[]; reason: string }>();

  for (const scene of scenes) {
    const scenePool = sceneCandidates.get(scene.index) ?? [];
    const pick = aiPicks.get(scene.index);
    const ranked: StockCandidate[] = [];

    if (pick?.candidateKey) {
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

  // Attach latest full One-Take WAV voiceover (including content-cache hits) if generated in same jobDir
  const filesInJob = fs.readdirSync(jobDir);
  const wavs = filesInJob
    .filter((f) => /^tts-full-(?:cached-)?\d+\.wav$/.test(f))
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

    const offerLinkPath = path.join(jobDir, 'offer-link.json');
    const pubMetaPath = path.join(jobDir, 'publisher-meta.json');
    if (fs.existsSync(offerLinkPath)) {
      try {
        zip.file('offer-link.json', fs.readFileSync(offerLinkPath, 'utf-8'));
      } catch {
        // optional metadata file
      }
    }
    if (fs.existsSync(pubMetaPath)) {
      try {
        const pubMeta = JSON.parse(fs.readFileSync(pubMetaPath, 'utf-8')) as {
          offerUrl?: string | null;
          offerUrlGateAction?: string;
          channelCompliance?: {
            autoPublishAllowed?: boolean;
            requiresManualReview?: boolean;
            blockingReasons?: string[];
            channels?: { tiktok?: { autoPublishAllowed?: boolean; reason?: string | null } };
          };
          metrics?: {
            renderDurationMs?: number;
            ttsCharactersCount?: number;
            ttsProvider?: string;
            ttsCacheHit?: boolean;
          };
        };
        zip.file('export-meta.json', JSON.stringify(pubMeta, null, 2));
        lines.push(
          '',
          '=== ZGODNOŚĆ KANAŁÓW I METRYKI ===',
          `Bramka linku M2M: ${pubMeta.offerUrl ?? 'brak'} (${pubMeta.offerUrlGateAction ?? 'n/a'})`,
          `Auto-publikacja globalna: ${pubMeta.channelCompliance?.autoPublishAllowed ? 'tak' : 'nie (wymaga przeglądu)'}`,
          `TikTok auto-publikacja: ${pubMeta.channelCompliance?.channels?.tiktok?.autoPublishAllowed ? 'tak' : `nie (${pubMeta.channelCompliance?.channels?.tiktok?.reason ?? 'wymaga ręcznej akceptacji'})`}`,
          `Czas renderu: ${typeof pubMeta.metrics?.renderDurationMs === 'number' ? `${pubMeta.metrics.renderDurationMs} ms` : 'n/a'}`,
          `Znaki TTS: ${typeof pubMeta.metrics?.ttsCharactersCount === 'number' ? pubMeta.metrics.ttsCharactersCount : 'n/a'} (cacheHit=${Boolean(pubMeta.metrics?.ttsCacheHit)})`,
        );
      } catch {
        // optional metadata file
      }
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
