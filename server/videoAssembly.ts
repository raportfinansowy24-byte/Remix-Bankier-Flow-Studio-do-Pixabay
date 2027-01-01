import crypto from 'node:crypto';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import sharp from 'sharp';
import {
  type AssembledVideoResult,
  type CanonicalHookFormula,
  type CanonicalVideoFormat,
  type CaptionRenderMode,
  type CaptionStyle,
  type CtaDecisionMode,
  type EditorialSceneRole,
  type FailoverNotice,
  type FinancialCalculation,
  type GeneratedScript,
  type GeneratedTtsClipAudio,
  type GeminiTtsVoice,
  type GeneratedTtsResult,
  type HookFormula,
  type MatchedOfferResult,
  type NewsFactItem,
  type OfferDecisionSnapshot,
  type OfferRelevanceAssessment,
  type SceneDataOrigin,
  type StockSceneRole,
  type StructuredOfferSnapshot,
  type VideoAssemblyQaReport,
  type VideoFormat,
} from '../src/types.ts';
import {
  evaluatePreRenderQa,
  evaluateRetentionQa,
  normalizeVoiceoverForKaraokeDisplay,
  RETENTION_QA_HARD_MAX_CHARS,
  RETENTION_QA_HARD_MAX_WORDS,
} from '../src/utils/scriptQa.ts';
import { getCaptionColors } from '../src/utils/captionStyle.ts';
import { formatReadableGeminiError, runWithGeminiFailover, shouldFallbackToLiteModel } from './gemini.ts';
import {
  checkStructuredOfferFreshness,
  revalidateOfferBeforeApproval,
  toStructuredOfferSnapshot,
  type FreshnessGuardOptions,
} from './freshnessGuard.ts';
import { proxyMediaAsset } from './media.ts';
import {
  AFFILIATE_ENDCARD_DISCLOSURE_LABEL,
  computeVariant3Timings,
  getUnifiedOfferCatalog,
  validateEndCardReadability,
  type UnifiedOfferCatalog,
} from './offerDecision.ts';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSEMBLY_DATA_DIR = path.join(__dirname, '..', 'data', 'video-assembly');
const FONTS_DIR = path.join(__dirname, '..', 'public', 'fonts');
const JOB_TTL_MS = 6 * 60 * 60 * 1000;
const PAID_TTS_JOB_TTL_MS = 24 * 60 * 60 * 1000;
const STALE_INTERMEDIATE_TTL_MS = 30 * 60 * 1000;
const STUCK_RENDER_STATUS_MS = 2 * 60 * 60 * 1000;
const ASSEMBLY_CLEANUP_INTERVAL_MS = 60 * 60 * 1000;
const OFFER_MEDIA_CACHE_DIR = path.join(ASSEMBLY_DATA_DIR, 'offer-media-cache');
const OFFER_MEDIA_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const TTS_CONTENT_CACHE_DIR = path.join(ASSEMBLY_DATA_DIR, 'tts-audio-cache');
const TTS_CONTENT_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
const MIN_VALID_TTS_AUDIO_BYTES = 1_000;

export interface AssemblyCleanupStats {
  removedJobs: number;
  removedIntermediates: number;
  removedCacheFiles: number;
  freedBytes: number;
}

function isIntermediateAssemblyFile(filename: string): boolean {
  return (
    /^(?:merge-r\d+-|norm-|dynamic-beat-|transition-sfx-|captions-|vignette-|cta-|fallback-img-|tts-raw-)/.test(
      filename,
    ) || /-rescue-(?:sil|tempo)-\d+\.wav$/.test(filename)
  );
}

function isDiskFullError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '');
  const code =
    err && typeof err === 'object' && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : '';
  return (
    code === 'ENOSPC' ||
    /no space left on device|\benospc\b|error code:\s*-28|return code -28/i.test(message)
  );
}

function formatRenderStorageError(err: unknown): unknown {
  if (!isDiskFullError(err)) return err;
  return new Error(
    'Brak wolnego miejsca na dysku serwera (ENOSPC) podczas montażu FFmpeg. Pliki tymczasowe tej próby zostały usunięte — spróbuj ponownie po zwolnieniu miejsca w /app/data/video-assembly lub zwiększeniu dysku/wolumenu na Railway.',
  );
}

function measurePathBytes(targetPath: string): number {
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) return 0;
    if (st.isFile()) return st.size;
    if (!st.isDirectory()) return 0;
    let total = 0;
    for (const child of fs.readdirSync(targetPath, { withFileTypes: true })) {
      total += measurePathBytes(path.join(targetPath, child.name));
    }
    return total;
  } catch {
    return 0;
  }
}

async function resolveOfferLogoToCache(params: {
  offerId: string;
  sourceVersion: string;
  logoUrl: string;
}): Promise<string> {
  const key = crypto
    .createHash('sha256')
    .update(`${params.offerId}|${params.sourceVersion}|${params.logoUrl}`)
    .digest('hex');
  const cachedPath = path.join(OFFER_MEDIA_CACHE_DIR, `${key}.jpg`);
  try {
    const cachedStat = fs.statSync(cachedPath);
    if (cachedStat.isFile() && cachedStat.size > 0) return cachedPath;
  } catch {
    // Cache miss; fetch the official offer image below.
  }

  const proxied = await proxyMediaAsset(params.logoUrl, {
    format916: true,
    kind: 'logo',
  });
  fs.mkdirSync(OFFER_MEDIA_CACHE_DIR, { recursive: true });
  const tempPath = `${cachedPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tempPath, proxied.buffer);
    fs.renameSync(tempPath, cachedPath);
  } finally {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {
      // Non-fatal cache cleanup.
    }
  }
  return cachedPath;
}

function cleanupOfferMediaCache(now: number): { removedFiles: number; freedBytes: number } {
  let removedFiles = 0;
  let freedBytes = 0;
  try {
    if (!fs.existsSync(OFFER_MEDIA_CACHE_DIR)) return { removedFiles, freedBytes };
    const entries = fs.readdirSync(OFFER_MEDIA_CACHE_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      const filePath = path.join(OFFER_MEDIA_CACHE_DIR, entry.name);
      try {
        const st = fs.statSync(filePath);
        const isStaleTemp = /\.tmp-/.test(entry.name) && now - st.mtimeMs > STALE_INTERMEDIATE_TTL_MS;
        const isExpiredCache = now - st.mtimeMs > OFFER_MEDIA_CACHE_TTL_MS;
        if (isStaleTemp || isExpiredCache) {
          freedBytes += st.size;
          fs.rmSync(filePath, { force: true });
          removedFiles += 1;
        }
      } catch {
        // Non-fatal cache cleanup.
      }
    }
  } catch {
    // Non-fatal cache cleanup.
  }
  return { removedFiles, freedBytes };
}

function cleanupTtsAudioCache(now: number): { removedFiles: number; freedBytes: number } {
  let removedFiles = 0;
  let freedBytes = 0;
  try {
    if (!fs.existsSync(TTS_CONTENT_CACHE_DIR)) return { removedFiles, freedBytes };
    const entries = fs.readdirSync(TTS_CONTENT_CACHE_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const entryDir = path.join(TTS_CONTENT_CACHE_DIR, entry.name);
      try {
        const st = fs.statSync(entryDir);
        if (now - st.mtimeMs > TTS_CONTENT_CACHE_TTL_MS) {
          freedBytes += measurePathBytes(entryDir);
          fs.rmSync(entryDir, { recursive: true, force: true });
          removedFiles += 1;
        }
      } catch {
        // Non-fatal cache cleanup.
      }
    }
  } catch {
    // Non-fatal cache cleanup.
  }
  return { removedFiles, freedBytes };
}

function ensureAssemblyRoot(): void {
  fs.mkdirSync(ASSEMBLY_DATA_DIR, { recursive: true });
}

export function sanitizeJobId(raw?: string): string {
  const cleaned = String(raw || '').trim();
  if (/^[a-zA-Z0-9_-]{6,64}$/.test(cleaned)) {
    return cleaned;
  }
  return `job_${crypto.randomBytes(6).toString('hex')}`;
}

export function sanitizeSafeFilename(raw: string): string {
  const base = path.basename(String(raw || 'file')).replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!base || base === '.' || base === '..') {
    return `asset_${Date.now()}`;
  }
  return base;
}

export function getJobDir(jobId: string): string {
  ensureAssemblyRoot();
  const safeId = sanitizeJobId(jobId);
  const dir = path.join(ASSEMBLY_DATA_DIR, safeId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const EXPORT_ARTIFACT_EXTENSIONS = new Set([
  '.mp4',
  '.wav',
  '.mp3',
  '.m4a',
  '.ass',
  '.srt',
  '.vtt',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.zip',
]);

export function resolveJobFilePath(jobId: string, filename: string): string | null {
  if (!/^[a-zA-Z0-9_-]{6,64}$/.test(jobId)) return null;
  if (typeof filename !== 'string' || !filename) return null;
  if (
    filename.includes('/') ||
    filename.includes('\\') ||
    filename.includes('..') ||
    filename.includes('\0') ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,180}$/.test(filename)
  ) {
    return null;
  }

  const rootResolved = path.resolve(ASSEMBLY_DATA_DIR);
  const jobDirCandidate = path.resolve(rootResolved, jobId);
  if (!jobDirCandidate.startsWith(rootResolved + path.sep)) return null;
  if (!fs.existsSync(jobDirCandidate)) return null;

  let realRoot: string;
  let realJobDir: string;
  try {
    realRoot = fs.realpathSync(rootResolved);
    const jobLstat = fs.lstatSync(jobDirCandidate);
    if (jobLstat.isSymbolicLink() || !jobLstat.isDirectory()) return null;
    realJobDir = fs.realpathSync(jobDirCandidate);
    if (path.dirname(realJobDir) !== realRoot) return null;
  } catch {
    return null;
  }

  const fileCandidate = path.resolve(realJobDir, filename);
  if (path.dirname(fileCandidate) !== realJobDir || !fileCandidate.startsWith(realJobDir + path.sep)) {
    return null;
  }
  if (!fs.existsSync(fileCandidate)) return null;

  try {
    const fileLstat = fs.lstatSync(fileCandidate);
    if (fileLstat.isSymbolicLink() || !fileLstat.isFile()) return null;
    const realFilePath = fs.realpathSync(fileCandidate);
    if (
      path.dirname(realFilePath) !== realJobDir ||
      !realFilePath.startsWith(realJobDir + path.sep)
    ) {
      return null;
    }
    return realFilePath;
  } catch {
    return null;
  }
}

export function resolveJobExportFilePath(jobId: string, filename: string): string | null {
  if (typeof filename !== 'string') return null;
  const ext = path.extname(filename).toLowerCase();
  if (!EXPORT_ARTIFACT_EXTENSIONS.has(ext)) return null;
  return resolveJobFilePath(jobId, filename);
}

let periodicCleanupTimer: ReturnType<typeof setInterval> | null = null;

function isActiveRenderJob(fullPath: string, now: number, maxStuckStatusMs: number): boolean {
  const statusPath = path.join(fullPath, 'render-status.json');
  try {
    const statusStat = fs.statSync(statusPath);
    const status = JSON.parse(fs.readFileSync(statusPath, 'utf-8')) as {
      status?: string;
      updatedAt?: string;
    };
    if (status.status !== 'running' && status.status !== 'queued') {
      return false;
    }
    const parsedUpdatedAt =
      typeof status.updatedAt === 'string' ? Date.parse(status.updatedAt) : Number.NaN;
    const lastActivityMs = Number.isFinite(parsedUpdatedAt)
      ? Math.max(parsedUpdatedAt, statusStat.mtimeMs)
      : statusStat.mtimeMs;
    return now - lastActivityMs <= maxStuckStatusMs;
  } catch {
    // Missing or malformed status is handled as an inactive job.
    return false;
  }
}

export function cleanupExpiredAssemblyJobs(options?: {
  nowMs?: number;
  maxStuckStatusMs?: number;
}): AssemblyCleanupStats {
  const stats: AssemblyCleanupStats = {
    removedJobs: 0,
    removedIntermediates: 0,
    removedCacheFiles: 0,
    freedBytes: 0,
  };
  try {
    ensureAssemblyRoot();
    const now = options?.nowMs ?? Date.now();
    const maxStuckStatusMs = options?.maxStuckStatusMs ?? STUCK_RENDER_STATUS_MS;

    const cacheStats = cleanupOfferMediaCache(now);
    stats.removedCacheFiles += cacheStats.removedFiles;
    stats.freedBytes += cacheStats.freedBytes;

    const ttsCacheStats = cleanupTtsAudioCache(now);
    stats.removedCacheFiles += ttsCacheStats.removedFiles;
    stats.freedBytes += ttsCacheStats.freedBytes;

    for (const entry of fs.readdirSync(ASSEMBLY_DATA_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name === path.basename(OFFER_MEDIA_CACHE_DIR)) continue;
      if (entry.name === path.basename(TTS_CONTENT_CACHE_DIR)) continue;

      const fullPath = path.join(ASSEMBLY_DATA_DIR, entry.name);
      const stat = fs.statSync(fullPath);
      const hasPaidTts =
        fs.existsSync(path.join(fullPath, TTS_META_FILENAME)) ||
        fs.existsSync(path.join(fullPath, TTS_LOCK_FILENAME));
      const ttlMs = hasPaidTts ? PAID_TTS_JOB_TTL_MS : JOB_TTL_MS;
      const renderInProgress = isActiveRenderJob(fullPath, now, maxStuckStatusMs);

      if (!renderInProgress && now - stat.mtimeMs > ttlMs) {
        stats.freedBytes += measurePathBytes(fullPath);
        fs.rmSync(fullPath, { recursive: true, force: true });
        stats.removedJobs += 1;
        continue;
      }

      // Skip active renders, but allow cleaning stale intermediates after
      // stuck running/queued jobs have been inactive past maxStuckStatusMs.
      if (renderInProgress) continue;

      for (const file of fs.readdirSync(fullPath, { withFileTypes: true })) {
        if (!file.isFile() || file.isSymbolicLink() || !isIntermediateAssemblyFile(file.name)) {
          continue;
        }
        const filePath = path.join(fullPath, file.name);
        try {
          const fileStat = fs.statSync(filePath);
          if (now - fileStat.mtimeMs > STALE_INTERMEDIATE_TTL_MS) {
            stats.freedBytes += fileStat.size;
            fs.rmSync(filePath, { force: true });
            stats.removedIntermediates += 1;
          }
        } catch {
          // Non-fatal cleanup; the render can continue.
        }
      }
    }
  } catch {
    // Non-fatal cleanup
  }
  return stats;
}

function logCleanupSummary(stats: AssemblyCleanupStats, reason: string): void {
  const totalRemoved = stats.removedJobs + stats.removedIntermediates + stats.removedCacheFiles;
  if (totalRemoved === 0) return;
  const freedMb = (stats.freedBytes / (1024 * 1024)).toFixed(1);
  console.info(
    `[Cleanup ${reason}] Usunięto: sesje=${stats.removedJobs}, pliki_tymczasowe=${stats.removedIntermediates}, cache=${stats.removedCacheFiles} (zwolniono ~${freedMb} MB).`,
  );
}

export function startPeriodicAssemblyCleanup(intervalMs = ASSEMBLY_CLEANUP_INTERVAL_MS): void {
  if (periodicCleanupTimer) return;
  logCleanupSummary(cleanupExpiredAssemblyJobs(), 'start');
  periodicCleanupTimer = setInterval(() => {
    logCleanupSummary(cleanupExpiredAssemblyJobs(), 'cykliczny');
  }, intervalMs);
  if (typeof periodicCleanupTimer.unref === 'function') {
    periodicCleanupTimer.unref();
  }
}

function pickPolishCountForm(rawNum: string, one: string, few: string, many: string, decimal: string): string {
  const normalized = rawNum.replace(/\s+/g, '').replace(',', '.');
  if (normalized.includes('.') && !/\.0+$/.test(normalized)) return decimal;
  const n = Math.abs(Math.trunc(Number(normalized)));
  if (!Number.isFinite(n)) return many;
  if (n === 1) return one;
  const lastTwo = n % 100;
  const lastOne = n % 10;
  if (lastTwo >= 12 && lastTwo <= 14) return many;
  if (lastOne >= 2 && lastOne <= 4) return few;
  return many;
}

const PHONETIC_PRIMARY_DOMAIN = 'raport finansowy dwadzieścia cztery kropka pl';

const TTS_FORBIDDEN_META_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\bignore\s+(?:all\s+)?previous\s+instructions?\b/i, reason: 'wykryto wtrącenie typu prompt-injection' },
  { pattern: /\bsystem\s+prompt\b/i, reason: 'wykryto wzmiankę systemową w tekście lektora' },
  { pattern: /\bas\s+an\s+ai\b/i, reason: 'wykryto halucynację modelu AI w tekście lektora' },
  { pattern: /\bjako\s+model\s+j[eę]zykowy\b/i, reason: 'wykryto halucynację modelu AI w tekście lektora' },
  { pattern: /\blorem\s+ipsum\b/i, reason: 'wykryto tekst zastępczy lorem ipsum' },
  { pattern: /\b(?:tu\s+wpisz|wstaw\s+tekst|placeholder)\b/i, reason: 'wykryto nieuzupełniony placeholder w tekście lektora' },
];

const TTS_GENITIVE_PREFIX_RE =
  /(?:^|[\s,(])(?:od|do|z|ze|dla|bez|poniżej|powyżej|około|ponad|wartośc\w*|kwot\w*|limit\w*|prog\w*|maksymalnie|minimalnie|blisko|prawie|mniej\s+niż|więcej\s+niż|rzędu|wynosi\s+od)\s*$/i;

/**
 * Expands Polish abbreviations, currency symbols, percentages, and domain dots
 * strictly for TTS narration so ElevenLabs/Gemini never read "mld", "p.p.", or
 * "raport-finansowy24.pl" awkwardly.
 * Display captions continue to use the original concise text.
 */
export function expandPolishAbbreviationsForTts(rawText: string): string {
  let text = String(rawText || '');
  if (!text.trim()) return '';

  // Remove URL scheme & www. prefix, strip URL paths/query strings while preserving trailing sentence punctuation.
  text = text.replace(
    /(?:https?:\/\/)?(?:www\.)?raport[\s_-]*finansowy[\s_-]*(?:24|dwadzieścia\s+cztery)(?:\.|\s+kropka\s+)pl(?:\/[^\s.,;!?)\]]*(?:[.,][^\s.,;!?)\]]+)*)?/giu,
    PHONETIC_PRIMARY_DOMAIN,
  );
  text = text.replace(
    /(?:https?:\/\/)?(?:www\.)?bankier\.pl(?:\/[^\s.,;!?)\]]*(?:[.,][^\s.,;!?)\]]+)*)?/giu,
    'bankier kropka pl',
  );
  text = text.replace(
    /(?:https?:\/\/)?(?:www\.)?([a-z0-9-]+)\.(pl|com|eu)(?:\/[^\s.,;!?)\]]*(?:[.,][^\s.,;!?)\]]+)*)?/giu,
    (_m, name: string, tld: string) => {
      const spokenName = name.replace(/-/g, ' ').replace(/(\D)24\b/g, '$1 dwadzieścia cztery');
      return `${spokenName} kropka ${tld.toLowerCase()}`;
    },
  );
  // Collapse accidental repeated phonetic domain back-to-back (prevents tail stutter/hallucination)
  text = text.replace(
    new RegExp(`(${PHONETIC_PRIMARY_DOMAIN})(?:\\s*[,.;:!?-]?\\s*\\1)+`, 'giu'),
    '$1',
  );

  // Ratios & shorthand editorial abbreviations
  text = text
    .replace(/\br\/r\b/gi, 'rok do roku')
    .replace(/\bm\/m\b/gi, 'miesiąc do miesiąca')
    .replace(/\bkw\/kw\b/gi, 'kwartał do kwartału')
    .replace(
      /(\d+(?:[.,]\d+)?)\s*p\.p\.(?=\s|$|[,;!?])/gi,
      (_m, num: string) =>
        `${num} ${pickPolishCountForm(num, 'punkt procentowy', 'punkty procentowe', 'punktów procentowych', 'punktu procentowego')}`,
    )
    .replace(/\bp\.p\.(?=\s|$|[,;!?])/gi, 'punktów procentowych')
    .replace(/\bnp\.(?=\s)/gi, 'na przykład')
    .replace(/\bok\.(?=\s|\d)/gi, 'około')
    .replace(/\btzn\.(?=\s)/gi, 'to znaczy')
    .replace(/\btj\.(?=\s)/gi, 'to jest')
    .replace(/\bvs\.?(?=\s)/gi, 'kontra')
    .replace(/\b(\d{4})\s*r\.(?=\s|$|[,;!?])/gi, '$1 roku');

  // Numeric magnitudes with Polish inflection (supports space-grouped thousands like "20 000 zł")
  const numPattern = '(\\d{1,3}(?:\\s\\d{3})+|\\d+(?:[.,]\\d+)?)';
  text = text
    .replace(new RegExp(`${numPattern}\\s*mld\\.?(?=$|[\\s.,;!?%)\\]])`, 'gi'), (_m, num: string) =>
      `${num} ${pickPolishCountForm(num, 'miliard', 'miliardy', 'miliardów', 'miliarda')}`,
    )
    .replace(new RegExp(`${numPattern}\\s*mln\\.?(?=$|[\\s.,;!?%)\\]])`, 'gi'), (_m, num: string) =>
      `${num} ${pickPolishCountForm(num, 'milion', 'miliony', 'milionów', 'miliona')}`,
    )
    .replace(new RegExp(`${numPattern}\\s*tys\\.?(?=$|[\\s.,;!?%)\\]])`, 'gi'), (_m, num: string) =>
      `${num} ${pickPolishCountForm(num, 'tysiąc', 'tysiące', 'tysięcy', 'tysiąca')}`,
    );

  // Currencies & percent symbol
  text = text
    .replace(new RegExp(`${numPattern}\\s*(?:zł|pln)(?=$|[\\s.,;!?)\\]])`, 'gi'), (_m, num: string) =>
      `${num} ${pickPolishCountForm(num, 'złoty', 'złote', 'złotych', 'złotego')}`,
    )
    .replace(new RegExp(`${numPattern}\\s*€`, 'g'), '$1 euro')
    .replace(new RegExp(`€\\s*${numPattern}`, 'g'), '$1 euro')
    .replace(new RegExp(`${numPattern}\\s*\\$`, 'g'), (_m, num: string) =>
      `${num} ${pickPolishCountForm(num, 'dolar', 'dolary', 'dolarów', 'dolara')}`,
    )
    .replace(new RegExp(`\\$\\s*${numPattern}`, 'g'), (_m, num: string) =>
      `${num} ${pickPolishCountForm(num, 'dolar', 'dolary', 'dolarów', 'dolara')}`,
    )
    .replace(new RegExp(`${numPattern}\\s*£`, 'g'), (_m, num: string) =>
      `${num} ${pickPolishCountForm(num, 'funt', 'funty', 'funtów', 'funta')}`,
    )
    .replace(/(?<![\p{L}\p{N}])zł(?![\p{L}\p{N}])/giu, 'złotych')
    .replace(/\bPLN\b/g, 'złotych')
    .replace(/\bUSD\b/g, 'dolarów')
    .replace(/\bEUR\b/g, 'euro')
    .replace(/(\d+(?:[.,]\d+)?)\s*%/g, '$1 procent');

  return text.replace(/[ \t]+/g, ' ').trim();
}

const PL_UNITS = ['', 'jeden', 'dwa', 'trzy', 'cztery', 'pięć', 'sześć', 'siedem', 'osiem', 'dziewięć'];
const PL_TEENS = [
  'dziesięć',
  'jedenaście',
  'dwanaście',
  'trzynaście',
  'czternaście',
  'piętnaście',
  'szesnaście',
  'siedemnaście',
  'osiemnaście',
  'dziewiętnaście',
];
const PL_TENS = [
  '',
  'dziesięć',
  'dwadzieścia',
  'trzydzieści',
  'czterdzieści',
  'pięćdziesiąt',
  'sześćdziesiąt',
  'siedemdziesiąt',
  'osiemdziesiąt',
  'dziewięćdziesiąt',
];
const PL_HUNDREDS = [
  '',
  'sto',
  'dwieście',
  'trzysta',
  'czterysta',
  'pięćset',
  'sześćset',
  'siedemset',
  'osiemset',
  'dziewięćset',
];

function polishUnder1000ToWords(n: number): string {
  const clean = Math.trunc(n);
  if (clean <= 0) return '';
  const parts: string[] = [];
  const h = Math.floor(clean / 100);
  const rem = clean % 100;
  if (h > 0 && PL_HUNDREDS[h]) parts.push(PL_HUNDREDS[h]);
  if (rem >= 10 && rem <= 19) {
    parts.push(PL_TEENS[rem - 10]);
  } else {
    const t = Math.floor(rem / 10);
    const u = rem % 10;
    if (t > 0 && PL_TENS[t]) parts.push(PL_TENS[t]);
    if (u > 0 && PL_UNITS[u]) parts.push(PL_UNITS[u]);
  }
  return parts.join(' ');
}

function choosePolishGroupNoun(n: number, one: string, few: string, many: string): string {
  const lastTwo = n % 100;
  const lastOne = n % 10;
  if (n === 1) return one;
  if (lastTwo >= 12 && lastTwo <= 14) return many;
  if (lastOne >= 2 && lastOne <= 4) return few;
  return many;
}

export function polishIntegerToWords(rawValue: number, feminineUnit = false): string {
  if (!Number.isFinite(rawValue)) return String(rawValue);
  const neg = rawValue < 0;
  let n = Math.trunc(Math.abs(rawValue));
  if (n === 0) return 'zero';
  if (n > 999_999_999_999) return String(rawValue);

  const scales: Array<[number, string, string, string]> = [
    [1_000_000_000, 'miliard', 'miliardy', 'miliardów'],
    [1_000_000, 'milion', 'miliony', 'milionów'],
    [1_000, 'tysiąc', 'tysiące', 'tysięcy'],
  ];

  const parts: string[] = [];
  if (neg) parts.push('minus');

  for (const [divisor, one, few, many] of scales) {
    const group = Math.floor(n / divisor);
    if (group > 0) {
      if (group === 1) {
        parts.push(one);
      } else {
        parts.push(polishUnder1000ToWords(group));
        parts.push(choosePolishGroupNoun(group, one, few, many));
      }
      n %= divisor;
    }
  }

  if (n > 0) {
    if (feminineUnit && n === 1) {
      parts.push('jedna');
    } else if (feminineUnit && n === 2) {
      parts.push('dwie');
    } else if (feminineUnit && n > 20 && n % 10 === 2 && n % 100 !== 12) {
      parts.push(polishUnder1000ToWords(n - 2), 'dwie');
    } else {
      parts.push(polishUnder1000ToWords(n));
    }
  }

  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

function polishDecimalToWords(intRaw: string, fracRaw: string): string {
  const intNum = Number(intRaw.replace(/\s+/g, ''));
  const intWords = polishIntegerToWords(intNum, false);
  const trimmedFrac = fracRaw.slice(0, 2);
  const fracNum = Number(trimmedFrac);
  if (!Number.isFinite(fracNum) || fracNum === 0) return intWords;

  if (trimmedFrac.length === 1) {
    const denom = choosePolishGroupNoun(fracNum, 'dziesiąta', 'dziesiąte', 'dziesiątych');
    const fracWords = polishIntegerToWords(fracNum, true);
    return `${intWords} i ${fracWords} ${denom}`;
  }

  const denom = choosePolishGroupNoun(fracNum, 'setna', 'setne', 'setnych');
  const fracWords = polishIntegerToWords(fracNum, true);
  return `${intWords} i ${fracWords} ${denom}`;
}

/**
 * Converts remaining ASCII numbers, decimals, years, and Polish financial acronyms
 * into unambiguous Polish spoken words strictly for the TTS voice synthesizer.
 * Preserves the pre-synthesis validator contract on `sanitizeAndValidateTextForTts`.
 */
export function preparePolishNumbersAndAcronymsForTts(rawText: string): string {
  let text = String(rawText || '').trim();
  if (!text) return '';

  // 1. Expand Polish financial acronyms that multilingual voices often read with English letter names
  text = text
    .replace(/\bRRSO\b/g, 'er er es o')
    .replace(/\bNBP\b/g, 'en be pe')
    .replace(/\bKNF\b/g, 'ka en ef')
    .replace(/\bRPP\b/g, 'er pe pe')
    .replace(/\bBGK\b/g, 'be gie ka')
    .replace(/\bPKO\b/g, 'pe ka o');

  // 2. Years like "w 2026 roku" -> "w roku dwa tysiące dwadzieścia sześć" (natural & case-safe)
  text = text.replace(
    /\b(w|od|do|na|za|po|z)\s+(19\d{2}|20\d{2})\s+roku\b/giu,
    (_m, prep: string, yearStr: string) =>
      `${prep.toLowerCase()} roku ${polishIntegerToWords(Number(yearStr), false)}`,
  );
  text = text.replace(
    /\b(19\d{2}|20\d{2})\s+roku\b/giu,
    (_m, yearStr: string) => `roku ${polishIntegerToWords(Number(yearStr), false)}`,
  );

  // 3. Decimal percentages -> "osiem i siedem setnych procenta" (genitive "procenta" after fractions!)
  text = text.replace(
    /(\d{1,3}(?:\s\d{3})*|\d+)[.,](\d{1,2})\s+procent(?:a|ów|y)?\b/giu,
    (_m, intPart: string, fracPart: string) => {
      const spoken = polishDecimalToWords(intPart, fracPart);
      return Number(fracPart) === 0 ? `${spoken} procent` : `${spoken} procenta`;
    },
  );

  // 4. Other decimals -> "jeden i pięć dziesiątych"
  text = text.replace(
    /(\d{1,3}(?:\s\d{3})*|\d+)[.,](\d{1,2})\b/g,
    (_m, intPart: string, fracPart: string) => polishDecimalToWords(intPart, fracPart),
  );

  // 5. Integers with optional feminine unit agreement
  const feminineUnitRe =
    /^(?:osoby|osób|oferty|ofert|lokaty|lokat|raty|rat|szanse|sekundy|sekund|minuty|minut|godziny|godzin|doby|dób|kategorie)\b/i;
  text = text.replace(
    /\b(\d{1,3}(?:\s\d{3})+|\d+)\b(\s+[\p{L}]+)?/gu,
    (_m, numStr: string, following?: string) => {
      const n = Number(numStr.replace(/\s+/g, ''));
      if (!Number.isFinite(n)) return _m;
      const nextWord = (following || '').trim();
      const fem = Boolean(nextWord && feminineUnitRe.test(nextWord));
      return `${polishIntegerToWords(n, fem)}${following ?? ''}`;
    },
  );

  return text.replace(/[ \t]+/g, ' ').trim();
}

export interface TtsSanitizeResult {
  text: string;
  warnings: string[];
  blockedReasons: string[];
}

/**
 * Hard pre-TTS text filter run right before sending copy to ElevenLabs or Gemini TTS.
 * Strips stage directions, markdown, emojis, URL paths, and weird symbols; expands
 * Polish domains/abbreviations/numbers phonetically; blocks prompt-injection fragments,
 * malformed Polish number/currency inflections, and unpronounceable artifacts.
 */
export function sanitizeAndValidateTextForTts(rawText: string): TtsSanitizeResult {
  const warnings: string[] = [];
  const blockedReasons: string[] = [];
  let text = String(rawText || '').replace(/\r\n?/g, '\n');

  if (!text.trim()) {
    return { text: '', warnings, blockedReasons: ['Tekst lektora jest pusty.'] };
  }

  // Check prompt-injection / hallucination meta markers BEFORE stripping
  for (const rule of TTS_FORBIDDEN_META_PATTERNS) {
    if (rule.pattern.test(text)) {
      blockedReasons.push(`Niedozwolone wtrącenie w tekście lektora: ${rule.reason}.`);
    }
  }

  // Strip zero-width, BOM, control chars (keep \n and \t temporarily)
  const beforeCtrl = text;
  text = text.replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '');
  if (text !== beforeCtrl) warnings.push('Usunięto niewidoczne znaki sterujące.');

  // Strip HTML tags
  const beforeHtml = text;
  text = text.replace(/<[^>]+>/g, ' ');
  if (text !== beforeHtml) warnings.push('Usunięto znaczniki HTML.');

  // Strip editorial speaker/scene prefixes (e.g. "Lektor:", "Scena 1:", "CTA:", "HOOK:")
  const beforeLabels = text;
  text = text.replace(
    /(?:^|\n)\s*(?:lektor|narrator|voiceover|scena\s*\d+|clip\s*\d+|hook|cta|uwaga|opis)\s*:\s*/giu,
    '\n',
  );
  if (text !== beforeLabels) warnings.push('Usunięto nagłówki techniczne sceny/lektora.');

  // Strip bracketed stage directions (e.g. "[pauza]", "[śmiech]", "[SFX]")
  const beforeBrackets = text;
  text = text.replace(/\[[^\]\n]{1,80}\]/g, ' ');
  if (text !== beforeBrackets) warnings.push('Usunięto wtrącenia w nawiasach kwadratowych.');

  // Strip parenthetical audio/acting cues (e.g. "(śmiech)", "(pauza)", "(pause)", "(muzyka)")
  const beforeParenCues = text;
  text = text.replace(
    /\(\s*(?:śmiech|pauza|pause|westchnienie|cicho|szept(?:em)?|energią|muzyka|sfx|dźwięk|cisza|uśmiech|szybciej|wolniej|dramatycznie|entuzjastycznie|oddech|kaszel|applause|laughs?|sighs?|whispers?|music|beat)\s*\)/giu,
    ' ',
  );
  if (text !== beforeParenCues) warnings.push('Usunięto wskazówki aktorskie w nawiasach.');

  // Strip emojis / pictographs / variation selectors
  const beforeEmoji = text;
  text = text.replace(/[\p{Extended_Pictographic}\uFE0E\uFE0F]/gu, '');
  if (text !== beforeEmoji) warnings.push('Usunięto emoji z tekstu lektora.');

  // Strip markdown emphasis / heading markers
  text = text
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/(?:^|\n)\s*#+\s*/g, '\n')
    .replace(/(?:^|\n)\s*>\s*/g, '\n')
    .replace(/(?:^|\n)\s*[-*•▪▸►→]\s+/g, '\n');

  // Normalize domain phonetics, abbreviations, currencies, percentages
  text = expandPolishAbbreviationsForTts(text);

  // Replace stray weird/technical symbols with spaces
  const beforeSymbols = text;
  text = text.replace(/[@#~^|\\/*=_<>«»„”“‟`•→←↑↓▸►▪§†‡¤]/g, ' ');
  text = text.replace(/[–—]+/g, ', ');
  if (text !== beforeSymbols) warnings.push('Usunięto dziwne znaki specjalne przed TTS.');

  // Collapse repeated punctuation & whitespace; avoid trailing junk that triggers ElevenLabs hallucinations
  text = text
    .replace(/\n+/g, ' ')
    .replace(/\s*,\s*(?:,\s*)+/g, ', ')
    .replace(/\.{2,}/g, '.')
    .replace(/!{2,}/g, '!')
    .replace(/\?{2,}/g, '?')
    .replace(/([,.!?])[,;:\s]*([,.!?])+/g, '$1')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/([;:!?])(?=[\p{L}\p{N}])/gu, '$1 ')
    .replace(/([,.])(?=\p{L})/gu, '$1 ')
    .replace(/(?<!\d)([,.])(?=\d)/gu, '$1 ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();

  // Deduplicate accidental repeated adjacent words (e.g. "się się", "pl pl")
  text = text.replace(/(?<![\p{L}\p{N}])([\p{L}\p{N}]+)(?:\s+\1(?![\p{L}\p{N}]))+/giu, '$1');
  // Deduplicate repeated phonetic domain separated by punctuation
  text = text.replace(
    new RegExp(`(${PHONETIC_PRIMARY_DOMAIN})(?:\\s*[,.;:!?-]?\\s*\\1)+`, 'giu'),
    '$1',
  );

  // Strip orphan leading/trailing dashes/colons/commas
  text = text.replace(/^[,;:\-.\s]+/, '').replace(/[,;:\-\s]+$/, '').trim();
  if (text && !/[.!?]$/.test(text)) {
    text = `${text}.`;
  }

  // --- HARD VALIDATION GATES ---
  const letterCount = (text.match(/\p{L}/gu) || []).length;
  if (!text || letterCount < 3) {
    blockedReasons.push('Tekst lektora po oczyszczeniu jest pusty lub zbyt krótki.');
  }

  if (/[\uFFFD[\]{}<>]/.test(text)) {
    blockedReasons.push('Wykryto uszkodzone lub techniczne znaki w tekście lektora.');
  }

  if (/https?:|www\.|:\/\/|raport-finansowy24\.pl|\.(?:pl|com|eu)\b/i.test(text)) {
    blockedReasons.push('Domena lub adres URL nie zostały przekształcone fonetycznie przed TTS.');
  }

  // Reject non-Polish/non-Latin scripts (Cyrillic, Greek, Arabic, CJK, Hebrew)
  if (/[\u0400-\u04FF\u0370-\u03FF\u0590-\u06FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/.test(text)) {
    blockedReasons.push('Wykryto znaki spoza alfabetu łacińskiego/polskiego w tekście lektora.');
  }

  // Reject unexpanded numeric abbreviations or raw percent symbols
  if (/(?<![\p{L}\p{N}])(?:zł|pln|usd|eur|mld|mln|tys\.|p\.p\.)(?![\p{L}\p{N}])/iu.test(text)) {
    blockedReasons.push('Wykryto nierozwinięty skrót waluty lub jednostki przed TTS.');
  }
  if (/%/.test(text)) {
    blockedReasons.push('Wykryto nierozwinięty znak procentu przed TTS.');
  }
  if (/\d\.\.\d|\d,,\d/.test(text)) {
    blockedReasons.push('Wykryto uszkodzony format liczby w tekście lektora.');
  }

  // Reject Polish number/amount inflection errors (Unicode boundaries so Polish diacritics never split words)
  const inflectionChecks: Array<{ re: RegExp; checkGenitive?: boolean; label: string }> = [
    { re: /(?<![\p{L}\p{N}])1\s+złotych(?![\p{L}\p{N}])/giu, label: 'błąd odmiany „1 złotych”' },
    { re: /(?<![\p{L}\p{N}])(?:[2-9]|\d{2,})\s+złoty(?![\p{L}\p{N}])/giu, label: 'błąd odmiany „złoty” przy liczbie > 1' },
    { re: /(?<![\p{L}\p{N}])[234]\s+złotych(?![\p{L}\p{N}])/giu, checkGenitive: true, label: 'błąd odmiany „2–4 złotych” poza dopełniaczem' },
    { re: /(?<![\p{L}\p{N}])(?:[5-9]|\d{2,})\s+złote(?![\p{L}\p{N}])/giu, label: 'błąd odmiany „złote” przy nieprawidłowej liczbie' },
    { re: /(?<![\p{L}\p{N}])\d+[.,]\d+\s+(?:milionów|miliardów|tysięcy)(?![\p{L}\p{N}])/giu, label: 'błąd odmiany ułamka przy milionach/miliardach/tysiącach' },
    { re: /(?<![\p{L}\p{N}])(?:[2-9]|\d{2,})\s+(?:miliard|milion|tysiąc)(?![\p{L}\p{N}])/giu, label: 'błąd odmiany liczby pojedynczej miliard/milion/tysiąc' },
  ];
  for (const check of inflectionChecks) {
    let match: RegExpExecArray | null;
    while ((match = check.re.exec(text)) !== null) {
      if (check.label.includes('złote')) {
        const numMatch = match[0].match(/^\d+/);
        const n = numMatch ? Number(numMatch[0]) : 0;
        const lastTwo = n % 100;
        const lastOne = n % 10;
        // Numbers like 22, 23, 24, 32, 972 legitimately take "złote"
        if (n >= 22 && lastOne >= 2 && lastOne <= 4 && !(lastTwo >= 12 && lastTwo <= 14)) {
          continue;
        }
      }
      if (check.checkGenitive) {
        const prefix = text.slice(Math.max(0, match.index - 24), match.index);
        if (TTS_GENITIVE_PREFIX_RE.test(prefix)) {
          continue;
        }
      }
      blockedReasons.push(`Wykryto ${check.label} (${match[0]}).`);
    }
  }

  // Reject keyboard-mash / hallucinated repeated vowel/consonant runs (e.g. "aaaaaa", "żżżżż")
  if (/([\p{L}])\1{4,}/iu.test(text)) {
    blockedReasons.push('Wykryto podejrzany ciąg powtórzonych znaków w tekście lektora.');
  }

  return {
    text,
    warnings: [...new Set(warnings)],
    blockedReasons: [...new Set(blockedReasons)],
  };
}

async function generateElevenLabsAudio(params: {
  text: string;
  voiceId: string;
}): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45_000);
  try {
    const response = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(params.voiceId)}`,
      {
        method: 'POST',
        headers: {
          Accept: 'audio/mpeg',
          'Content-Type': 'application/json',
          'xi-api-key': process.env.ELEVENLABS_API_KEY!.trim(),
        },
        body: JSON.stringify({
          text: params.text,
          model_id: process.env.ELEVENLABS_MODEL_ID?.trim() || 'eleven_multilingual_v2',
          output_format: 'mp3_44100_128',
          voice_settings: {
            stability: 0.42,
            similarity_boost: 0.78,
            style: 0.18,
            use_speaker_boost: true,
          },
        }),
        signal: controller.signal,
      },
    );
    if (!response.ok) {
      const detail = (await response.text().catch(() => '')).replace(/\s+/g, ' ').trim();
      throw new Error(
        `ElevenLabs API HTTP ${response.status}${detail ? `: ${detail.slice(0, 180)}` : ''}`,
      );
    }
    const audio = Buffer.from(await response.arrayBuffer());
    if (audio.length < 1_000) {
      throw new Error('ElevenLabs API zwróciło pusty lub niepełny plik audio.');
    }
    return audio;
  } finally {
    clearTimeout(timer);
  }
}

export interface ProbeResult {
  durationSec: number;
  videoDurationSec: number;
  audioDurationSec: number;
  width: number;
  height: number;
  hasAudio: boolean;
}

export async function probeMediaFile(filePath: string): Promise<ProbeResult> {
  const { stdout } = await execFileAsync('ffprobe', [
    '-v',
    'quiet',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    filePath,
  ]);
  const parsed = JSON.parse(stdout) as {
    format?: { duration?: string };
    streams?: Array<{
      codec_type?: string;
      width?: number;
      height?: number;
      duration?: string;
    }>;
  };
  const streams = parsed.streams ?? [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');
  const videoDurRaw = Number(videoStream?.duration) || 0;
  const audioDurRaw = Number(audioStream?.duration) || 0;
  const durationRaw =
    Number(parsed.format?.duration) ||
    videoDurRaw ||
    audioDurRaw ||
    0;

  return {
    durationSec: Number.isFinite(durationRaw) && durationRaw > 0 ? Number(durationRaw.toFixed(2)) : 0,
    videoDurationSec:
      Number.isFinite(videoDurRaw) && videoDurRaw > 0
        ? Number(videoDurRaw.toFixed(2))
        : Number.isFinite(durationRaw) && durationRaw > 0
        ? Number(durationRaw.toFixed(2))
        : 0,
    audioDurationSec:
      Number.isFinite(audioDurRaw) && audioDurRaw > 0
        ? Number(audioDurRaw.toFixed(2))
        : Number.isFinite(durationRaw) && durationRaw > 0
        ? Number(durationRaw.toFixed(2))
        : 0,
    width: Number(videoStream?.width) || 0,
    height: Number(videoStream?.height) || 0,
    hasAudio: Boolean(audioStream),
  };
}



const VOICE_STYLE_HINTS: Record<GeminiTtsVoice, string> = {
  Charon:
    'Warm, trustworthy, authoritative Polish financial expert and engaging Shorts storyteller. Crisp Polish articulation with natural conversational warmth—never robotic or flat.',
  Kore:
    'Bright, warm, credible Polish financial creator voice. Clear diction, approachable authority, and expressive emphasis on key numbers.',
  Puck:
    'Lively, engaging Polish short-form finance host with grounded authority, crisp numbers, and natural warmth.',
  Fenrir:
    'Focused, protective Polish financial analyst with serious urgency on warnings and reassuring warmth on solutions.',
  Zephyr:
    'Warm, calm, persuasive Polish financial advisor explaining numbers clearly with subtle emotional engagement.',
};

const FORMAT_TONE_DIRECTIONS: Record<Exclude<VideoFormat, 'auto'>, string> = {
  ostrzezenie_przed_bledem:
    'Tone leans protective and alert without shouting: create genuine curiosity and concern about the costly mistake, explain the numbers steadily, and finish warmly with relief.',
  obalanie_mitu:
    'Tone leans intriguing and myth-busting: raise natural eyebrows in the hook, pivot into confident evidence-backed clarity, and close reassuringly.',
  ranking_porownanie:
    'Tone leans crisp, comparative, and engaging: spark curiosity fast, clearly distinguish differences in amounts and percentages, and conclude motivatingly.',
  przed_po:
    'Tone leans narrative with clear emotional contrast: start relatable and slightly tense, brighten naturally as the better financial outcome emerges, and finish encouragingly.',
  edukacja_rozrywka:
    'Tone leans smart, approachable, and engaging: spark instant interest, make financial mechanics feel clear and human, and close with friendly encouragement.',
};

const HOOK_FORMULA_DIRECTIONS: Record<Exclude<HookFormula, 'auto'>, string> = {
  contrarian: 'Open with confident, intriguing contrast that challenges common assumptions.',
  mistake_warning: 'Open with helpful, protective urgency so the viewer feels warned in time.',
  list_tease: 'Open with brisk, enticing curiosity teasing concrete takeaways ahead.',
};

function inferSceneRole(
  explicitRole: StockSceneRole | undefined,
  positionIndex: number,
  totalScenes: number,
): StockSceneRole {
  if (explicitRole) return explicitRole;
  if (positionIndex === 0) return 'hook';
  if (totalScenes > 1 && positionIndex === totalScenes - 1) return 'payoff_cta';
  return 'fact';
}

function buildSceneEmotionStyle(params: {
  voice: GeminiTtsVoice;
  role: StockSceneRole;
  videoFormat?: VideoFormat;
  hookFormula?: HookFormula;
}): string {
  const basePersona = VOICE_STYLE_HINTS[params.voice];
  const resolvedFormat: Exclude<VideoFormat, 'auto'> =
    params.videoFormat && params.videoFormat !== 'auto'
      ? params.videoFormat
      : 'edukacja_rozrywka';
  const formatHint = FORMAT_TONE_DIRECTIONS[resolvedFormat];
  const formulaHint =
    params.hookFormula && params.hookFormula !== 'auto'
      ? HOOK_FORMULA_DIRECTIONS[params.hookFormula]
      : '';

  let roleArc = '';
  switch (params.role) {
    case 'hook':
      roleArc = `${formulaHint} Scene 1 HOOK: slightly higher energy, intriguing rising inflection, and crisp vocal punch on the opening surprise or number to capture attention in 1 second—stay grounded and warm, never theatrical or screaming.`;
      break;
    case 'proof':
      roleArc =
        'PROOF scene: grounded, reassuring expert authority with warm conviction, highlighting real savings, rates, or wallet impact clearly.';
      break;
    case 'context':
      roleArc =
        'CONTEXT scene: conversational, insightful Polish expert pacing with natural emphasis on why this matters for everyday household budgets.';
      break;
    case 'payoff_cta':
      roleArc =
        'PAYOFF & CTA scene: warm, reassuring, inviting resolution—sound genuinely helpful and motivating while clearly pronouncing the portal name at the end.';
      break;
    case 'fact':
    default:
      roleArc =
        'FACT scene: warm, credible Polish financial expert clarity—lean vocally into percentages, amounts, and dates with natural conversational melody (never monotone).';
      break;
  }

  return `${basePersona} ${formatHint} ${roleArc} Brisk, tight YouTube Shorts pacing with crisp transitions—keep flow lively and continuous without long pauses.`;
}

function ensureSentenceEnd(text: string): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (/[.!?…]$/.test(clean)) return clean;
  return `${clean}.`;
}

function estimateSpeechWeight(text: string): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const charFactor = text.replace(/\s+/g, '').length / 6;
  const pauseWeight = (text.match(/[.!?…,;]/g) ?? []).length * 1.4;
  return Math.max(1, words * 0.65 + charFactor * 0.35 + pauseWeight);
}

interface SilenceGap {
  start: number;
  end: number;
  mid: number;
  duration: number;
}

async function detectAudioSilenceGaps(
  wavPath: string,
  noiseDb: string,
  minDurSec: number,
): Promise<SilenceGap[]> {
  const { stderr } = await execFileAsync('ffmpeg', [
    '-hide_banner',
    '-i',
    wavPath,
    '-af',
    `silencedetect=noise=${noiseDb}:d=${minDurSec}`,
    '-f',
    'null',
    '-',
  ]);

  const gaps: SilenceGap[] = [];
  let pendingStart: number | null = null;

  for (const line of stderr.split('\n')) {
    const startMatch = line.match(/silence_start:\s*([0-9.]+)/);
    if (startMatch) {
      pendingStart = Number(startMatch[1]);
      continue;
    }
    const endMatch = line.match(/silence_end:\s*([0-9.]+)/);
    if (endMatch && pendingStart !== null) {
      const end = Number(endMatch[1]);
      const dur = Math.max(0, end - pendingStart);
      gaps.push({
        start: pendingStart,
        end,
        mid: Number(((pendingStart + end) / 2).toFixed(3)),
        duration: dur,
      });
      pendingStart = null;
    }
  }

  return gaps;
}

async function getAudioMaxVolumeDb(filePath: string): Promise<number> {
  try {
    const { stderr } = await execFileAsync(
      'ffmpeg',
      ['-hide_banner', '-i', filePath, '-af', 'volumedetect', '-f', 'null', '-'],
      { timeout: 30_000 },
    );
    const match = stderr.match(/max_volume:\s*(-?[0-9.]+)\s*dB/i);
    return match ? Number(match[1]) : -100;
  } catch {
    return -100;
  }
}

const TTS_META_FILENAME = 'tts-meta.json';
const TTS_LOCK_FILENAME = 'tts-lock.json';
const ttsGenerationInFlight = new Map<string, Promise<GeneratedTtsResult>>();

interface StoredTtsMeta {
  signature: string;
  voice: GeminiTtsVoice;
  createdAt: string;
  result: GeneratedTtsResult;
}

export interface RescuedAudioResult {
  durationSec: number;
  speedAdjusted: boolean;
  speedFactor: number;
  rescuedDurationNote?: string;
}

/**
 * Zero-waste protection for already-generated (paid) TTS audio:
 * never discard audio for minor duration overage above 25.6 s.
 * Stage 1 removes internal/trailing pauses; Stage 2 applies gentle atempo (<= 1.22x).
 */
export async function rescuePaidAudioDuration(
  fullPath: string,
  targetMaxSec = 25.6,
): Promise<RescuedAudioResult> {
  const initialProbe = await probeMediaFile(fullPath);
  const initialDur = initialProbe.durationSec;
  if (initialDur <= 0 || initialDur <= targetMaxSec) {
    return {
      durationSec: initialDur,
      speedAdjusted: false,
      speedFactor: 1,
    };
  }

  const dir = path.dirname(fullPath);
  const base = path.basename(fullPath, path.extname(fullPath));
  const compactedPath = path.join(dir, `${base}-rescue-sil-${Date.now()}.wav`);
  let workingDur = initialDur;

  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        fullPath,
        '-af',
        'silenceremove=start_periods=1:start_duration=0.03:start_threshold=-34dB:stop_periods=-1:stop_duration=0.10:stop_threshold=-31dB,loudnorm=I=-16:TP=-1.5:LRA=9,aresample=48000',
        '-ar',
        '48000',
        '-ac',
        '2',
        compactedPath,
      ],
      { timeout: 45_000 },
    );
    const compactedProbe = await probeMediaFile(compactedPath);
    if (compactedProbe.durationSec > 0.5 && compactedProbe.durationSec < workingDur) {
      fs.renameSync(compactedPath, fullPath);
      workingDur = compactedProbe.durationSec;
    }
  } catch (err) {
    console.warn(
      '[TTS Rescue] Pominięto etap redukcji pauz FFmpeg:',
      err instanceof Error ? err.message.slice(0, 180) : String(err).slice(0, 180),
    );
  } finally {
    try {
      fs.rmSync(compactedPath, { force: true });
    } catch {
      // Ignore cleanup error
    }
  }

  if (workingDur <= targetMaxSec) {
    const note = `Skondensowano pauzy płatnego nagrania (${initialDur.toFixed(1)}s → ${workingDur.toFixed(1)}s), aby zmieścić się w limicie bez ponownego wywołania ElevenLabs.`;
    console.info(`[TTS Rescue] ${note}`);
    return {
      durationSec: workingDur,
      speedAdjusted: false,
      speedFactor: 1,
      rescuedDurationNote: note,
    };
  }

  const desiredTargetSec = Math.max(18, targetMaxSec - 0.3);
  const rawTempo = workingDur / desiredTargetSec;
  const speedFactor = Number(Math.min(1.22, Math.max(1.01, rawTempo)).toFixed(3));
  const tempoPath = path.join(dir, `${base}-rescue-tempo-${Date.now()}.wav`);

  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-i',
        fullPath,
        '-af',
        `atempo=${speedFactor.toFixed(4)},loudnorm=I=-16:TP=-1.5:LRA=9,aresample=48000`,
        '-ar',
        '48000',
        '-ac',
        '2',
        tempoPath,
      ],
      { timeout: 45_000 },
    );
    const tempoProbe = await probeMediaFile(tempoPath);
    if (tempoProbe.durationSec > 0.5) {
      fs.renameSync(tempoPath, fullPath);
      workingDur = tempoProbe.durationSec;
    }
  } catch (err) {
    console.warn(
      '[TTS Rescue] Pominięto etap atempo FFmpeg:',
      err instanceof Error ? err.message.slice(0, 180) : String(err).slice(0, 180),
    );
  } finally {
    try {
      fs.rmSync(tempoPath, { force: true });
    } catch {
      // Ignore cleanup error
    }
  }

  const note = `Uratowano płatne audio bez ponownego TTS (${initialDur.toFixed(1)}s → ${workingDur.toFixed(1)}s, tempo ${speedFactor.toFixed(2)}x).`;
  console.info(`[TTS Rescue] ${note}`);
  return {
    durationSec: workingDur,
    speedAdjusted: true,
    speedFactor,
    rescuedDurationNote: note,
  };
}

interface NormalizedTtsClipInput {
  clipIndex: number;
  text: string;
  role?: StockSceneRole;
  onScreenText?: string;
  targetDurationSec?: number;
  sourceLabel?: string;
  dataOrigin?: SceneDataOrigin;
  sceneRole?: EditorialSceneRole;
  factIds?: string[];
  offerId?: string;
  calculationId?: string;
  protectedFactNumbers?: string[];
  protectedConditionSummary?: string;
}

function normalizeTtsClipsInput(
  clips: Array<{
    clipIndex: number;
    text: string;
    role?: StockSceneRole;
    onScreenText?: string;
    targetDurationSec?: number;
    sourceLabel?: string;
    dataOrigin?: SceneDataOrigin;
    sceneRole?: EditorialSceneRole;
    factIds?: string[];
    offerId?: string;
    calculationId?: string;
    protectedFactNumbers?: string[];
    protectedConditionSummary?: string;
  }>,
): NormalizedTtsClipInput[] {
  return [...clips]
    .sort((a, b) => a.clipIndex - b.clipIndex)
    .map((c) => ({
      clipIndex: c.clipIndex,
      role: c.role,
      onScreenText: typeof c.onScreenText === 'string' ? c.onScreenText.trim() : undefined,
      targetDurationSec:
        typeof c.targetDurationSec === 'number' && Number.isFinite(c.targetDurationSec)
          ? c.targetDurationSec
          : undefined,
      sourceLabel: typeof c.sourceLabel === 'string' && c.sourceLabel.trim() ? c.sourceLabel.trim() : undefined,
      ...(c.dataOrigin ? { dataOrigin: c.dataOrigin } : {}),
      ...(c.sceneRole ? { sceneRole: c.sceneRole } : {}),
      ...(Array.isArray(c.factIds) ? { factIds: c.factIds } : {}),
      ...(c.offerId ? { offerId: c.offerId } : {}),
      ...(c.calculationId ? { calculationId: c.calculationId } : {}),
      ...(Array.isArray(c.protectedFactNumbers) ? { protectedFactNumbers: c.protectedFactNumbers } : {}),
      ...(c.protectedConditionSummary ? { protectedConditionSummary: c.protectedConditionSummary } : {}),
      text: ensureSentenceEnd(String(c.text || '')),
    }))
    .filter((c) => c.text.length > 0);
}

function computeTtsSignature(
  voice: GeminiTtsVoice,
  clips: Array<{ clipIndex: number; text: string }>,
): string {
  const payload = JSON.stringify({
    voice,
    clips: clips.map((c) => ({
      clipIndex: c.clipIndex,
      text: c.text.replace(/\s+/g, ' ').trim(),
    })),
  });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24);
}

function isNonEmptyJobFile(jobDir: string, filename?: string | null, minBytes = 1): boolean {
  if (!filename) return false;
  const full = path.join(jobDir, path.basename(filename));
  try {
    return fs.existsSync(full) && fs.statSync(full).size >= minBytes;
  } catch {
    return false;
  }
}

export function computeTtsContentCacheKey(params: {
  voice: GeminiTtsVoice;
  elevenLabsVoiceId?: string;
  sanitizedSceneTexts: string[];
}): string {
  const payload = JSON.stringify({
    v: 1,
    voice: params.voice,
    elevenLabsVoiceId: (params.elevenLabsVoiceId || '').trim(),
    scenes: params.sanitizedSceneTexts.map((t) => t.replace(/\s+/g, ' ').trim()),
  });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 32);
}

interface StoredContentCachedTtsMeta {
  cacheKey: string;
  voice: GeminiTtsVoice;
  createdAt: string;
  totalDurationSec: number;
  splitMode: GeneratedTtsResult['splitMode'];
  ttsProvider?: GeneratedTtsResult['ttsProvider'];
  fullFilename: string;
  clips: Array<{ clipIndex: number; filename: string; durationSec: number; text: string }>;
}

function readValidContentCachedTtsResult(params: {
  cacheKey: string;
  jobId: string;
  jobDir: string;
  voice: GeminiTtsVoice;
  nonEmptyClips: NormalizedTtsClipInput[];
}): GeneratedTtsResult | null {
  try {
    const entryDir = path.join(TTS_CONTENT_CACHE_DIR, params.cacheKey);
    const metaPath = path.join(entryDir, 'meta.json');
    if (!fs.existsSync(metaPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as StoredContentCachedTtsMeta;
    if (!parsed?.fullFilename || !Array.isArray(parsed.clips)) return null;
    if (parsed.clips.length !== params.nonEmptyClips.length) return null;
    if (!isNonEmptyJobFile(entryDir, parsed.fullFilename, MIN_VALID_TTS_AUDIO_BYTES)) return null;
    if (!Number.isFinite(parsed.totalDurationSec) || parsed.totalDurationSec <= 0) return null;

    for (const clip of parsed.clips) {
      if (!isNonEmptyJobFile(entryDir, clip.filename, MIN_VALID_TTS_AUDIO_BYTES)) return null;
    }

    const stamp = Date.now();
    const targetFullName = `tts-full-cached-${stamp}.wav`;
    fs.copyFileSync(
      path.join(entryDir, path.basename(parsed.fullFilename)),
      path.join(params.jobDir, targetFullName),
    );
    const copiedClips: GeneratedTtsClipAudio[] = parsed.clips.map((c, idx) => {
      const targetClipName = `tts-clip-${params.nonEmptyClips[idx].clipIndex}-cached-${stamp}.wav`;
      fs.copyFileSync(
        path.join(entryDir, path.basename(c.filename)),
        path.join(params.jobDir, targetClipName),
      );
      return {
        clipIndex: params.nonEmptyClips[idx].clipIndex,
        filename: targetClipName,
        audioUrl: `/api/assembly/files/${params.jobId}/${targetClipName}`,
        durationSec: c.durationSec,
        text: params.nonEmptyClips[idx].text,
      };
    });

    // Refresh cache mtime so frequently reused audio stays warm
    try {
      const now = new Date();
      fs.utimesSync(entryDir, now, now);
    } catch {
      // Non-fatal
    }

    return {
      jobId: params.jobId,
      voice: params.voice,
      clips: copiedClips,
      fullAudioUrl: `/api/assembly/files/${params.jobId}/${targetFullName}`,
      totalDurationSec: parsed.totalDurationSec,
      isOneTake: true,
      splitMode: parsed.splitMode,
      locked: true,
      ...(parsed.ttsProvider ? { ttsProvider: parsed.ttsProvider } : {}),
    };
  } catch {
    return null;
  }
}

function writeContentCachedTtsResult(params: {
  cacheKey: string;
  jobDir: string;
  result: GeneratedTtsResult;
}): void {
  try {
    const fullFilename = path.basename(params.result.fullAudioUrl.split('?')[0]);
    if (!isNonEmptyJobFile(params.jobDir, fullFilename, MIN_VALID_TTS_AUDIO_BYTES)) return;
    if (!params.result.clips.length) return;
    if (!Number.isFinite(params.result.totalDurationSec) || params.result.totalDurationSec <= 0) return;
    for (const clip of params.result.clips) {
      if (!isNonEmptyJobFile(params.jobDir, clip.filename, MIN_VALID_TTS_AUDIO_BYTES)) return;
    }

    fs.mkdirSync(TTS_CONTENT_CACHE_DIR, { recursive: true });
    const entryDir = path.join(TTS_CONTENT_CACHE_DIR, params.cacheKey);
    const tmpDir = path.join(TTS_CONTENT_CACHE_DIR, `${params.cacheKey}.tmp-${Date.now()}`);
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.copyFileSync(path.join(params.jobDir, fullFilename), path.join(tmpDir, 'full.wav'));
    const clipMetas = params.result.clips.map((c) => {
      const cachedClipName = `clip-${c.clipIndex}.wav`;
      fs.copyFileSync(path.join(params.jobDir, path.basename(c.filename)), path.join(tmpDir, cachedClipName));
      return {
        clipIndex: c.clipIndex,
        filename: cachedClipName,
        durationSec: c.durationSec,
        text: c.text,
      };
    });
    const meta: StoredContentCachedTtsMeta = {
      cacheKey: params.cacheKey,
      voice: params.result.voice,
      createdAt: new Date().toISOString(),
      totalDurationSec: params.result.totalDurationSec,
      splitMode: params.result.splitMode,
      ...(params.result.ttsProvider ? { ttsProvider: params.result.ttsProvider } : {}),
      fullFilename: 'full.wav',
      clips: clipMetas,
    };
    fs.writeFileSync(path.join(tmpDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf-8');
    if (fs.existsSync(entryDir)) {
      fs.rmSync(entryDir, { recursive: true, force: true });
    }
    fs.renameSync(tmpDir, entryDir);
  } catch {
    // Non-fatal cache write error
  }
}

function readValidCachedTtsResult(
  jobDir: string,
  expectedSignature?: string,
): GeneratedTtsResult | null {
  const metaPath = path.join(jobDir, TTS_META_FILENAME);
  if (!fs.existsSync(metaPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as StoredTtsMeta;
    if (!parsed?.result?.fullAudioUrl) return null;
    if (expectedSignature && parsed.signature !== expectedSignature) {
      return null;
    }
    if (!Number.isFinite(parsed.result.totalDurationSec) || parsed.result.totalDurationSec <= 0) {
      return null;
    }
    const fullFilename = path.basename(parsed.result.fullAudioUrl.split('?')[0]);
    if (!isNonEmptyJobFile(jobDir, fullFilename, MIN_VALID_TTS_AUDIO_BYTES)) {
      return null;
    }
    const clips = Array.isArray(parsed.result.clips) ? parsed.result.clips : [];
    if (clips.length === 0) return null;
    for (const clip of clips) {
      if (!isNonEmptyJobFile(jobDir, clip.filename, MIN_VALID_TTS_AUDIO_BYTES)) {
        return null;
      }
    }
    return parsed.result;
  } catch {
    return null;
  }
}

async function recoverValidTtsResultFromJobDir(params: {
  jobId: string;
  jobDir: string;
  voice?: GeminiTtsVoice;
  expectedClips?: Array<{ clipIndex: number; text: string }>;
}): Promise<GeneratedTtsResult | null> {
  const { jobId, jobDir, voice = 'Charon', expectedClips } = params;
  if (!fs.existsSync(jobDir)) return null;
  try {
    const entries = fs.readdirSync(jobDir);
    const fullCandidates = entries
      .filter((name) => /^tts-full-(?:cached-)?(\d+)\.wav$/i.test(name))
      .map((name) => {
        const full = path.join(jobDir, name);
        try {
          const st = fs.statSync(full);
          const m = name.match(/^tts-full-(cached-)?(\d+)\.wav$/i);
          return {
            name,
            full,
            isCached: Boolean(m?.[1]),
            stampSuffix: m?.[2] || '',
            mtimeMs: st.mtimeMs,
            size: st.size,
          };
        } catch {
          return null;
        }
      })
      .filter((item): item is NonNullable<typeof item> => item !== null && item.size >= MIN_VALID_TTS_AUDIO_BYTES)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    for (const fullItem of fullCandidates) {
      const clipFiles = entries
        .map((name) => {
          const m = name.match(/^tts-clip-(\d+)-(cached-)?(\d+)\.wav$/i);
          if (!m) return null;
          if (fullItem.stampSuffix && m[3] !== fullItem.stampSuffix) return null;
          if (Boolean(m[2]) !== fullItem.isCached) return null;
          if (!isNonEmptyJobFile(jobDir, name, MIN_VALID_TTS_AUDIO_BYTES)) return null;
          return {
            clipIndex: Number(m[1]),
            filename: name,
            full: path.join(jobDir, name),
          };
        })
        .filter((c): c is NonNullable<typeof c> => c !== null)
        .sort((a, b) => a.clipIndex - b.clipIndex);

      if (clipFiles.length === 0) continue;

      if (expectedClips && expectedClips.length > 0) {
        const clipByIdx = new Map(clipFiles.map((c) => [c.clipIndex, c]));
        if (clipFiles.length !== expectedClips.length) continue;
        if (!expectedClips.every((ec) => clipByIdx.has(ec.clipIndex))) continue;
      }

      const fullProbe = await probeMediaFile(fullItem.full);
      const totalDurationSec = fullProbe.audioDurationSec || fullProbe.durationSec || 0;
      if (!Number.isFinite(totalDurationSec) || totalDurationSec <= 0) continue;

      const recoveredClips: GeneratedTtsClipAudio[] = [];
      let allClipsValid = true;
      for (const c of clipFiles) {
        let dur = 0;
        try {
          const cProbe = await probeMediaFile(c.full);
          dur = cProbe.audioDurationSec || cProbe.durationSec || 0;
        } catch {
          dur = 0;
        }
        if (!Number.isFinite(dur) || dur <= 0) {
          allClipsValid = false;
          break;
        }
        const matchedText = expectedClips?.find((ec) => ec.clipIndex === c.clipIndex)?.text || '';
        recoveredClips.push({
          clipIndex: c.clipIndex,
          filename: c.filename,
          audioUrl: `/api/assembly/files/${jobId}/${c.filename}`,
          durationSec: dur,
          text: matchedText,
        });
      }
      if (!allClipsValid) continue;

      return {
        jobId,
        voice,
        clips: recoveredClips,
        fullAudioUrl: `/api/assembly/files/${jobId}/${fullItem.name}`,
        totalDurationSec,
        isOneTake: true,
        locked: true,
      };
    }
  } catch {
    return null;
  }
  return null;
}

function writeCachedTtsResult(
  jobDir: string,
  signature: string,
  voice: GeminiTtsVoice,
  result: GeneratedTtsResult,
): void {
  try {
    const lockedResult: GeneratedTtsResult = { ...result, locked: true };
    const meta: StoredTtsMeta = {
      signature,
      voice,
      createdAt: new Date().toISOString(),
      result: lockedResult,
    };
    fs.writeFileSync(
      path.join(jobDir, TTS_META_FILENAME),
      JSON.stringify(meta, null, 2),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(jobDir, TTS_LOCK_FILENAME),
      JSON.stringify(
        {
          locked: true,
          jobId: lockedResult.jobId,
          ttsProvider: lockedResult.ttsProvider || 'unknown',
          voice,
          totalDurationSec: lockedResult.totalDurationSec,
          lockedAt: meta.createdAt,
        },
        null,
        2,
      ),
      'utf-8',
    );
  } catch {
    // Non-fatal metadata write error
  }
}

function resolveFallbackTtsClipFilename(jobId: string, clipIndex: number): string | null {
  const jobDir = path.join(ASSEMBLY_DATA_DIR, jobId);
  if (!fs.existsSync(jobDir)) return null;
  const cached = readValidCachedTtsResult(jobDir);
  const cachedMatch = cached?.clips.find((c) => c.clipIndex === clipIndex);
  if (cachedMatch && isNonEmptyJobFile(jobDir, cachedMatch.filename)) {
    return cachedMatch.filename;
  }
  const prefix = `tts-clip-${clipIndex}-`;
  const candidates = fs
    .readdirSync(jobDir)
    .filter((name) => name.startsWith(prefix) && name.endsWith('.wav'))
    .map((name) => {
      const full = path.join(jobDir, name);
      try {
        const st = fs.statSync(full);
        return { name, mtimeMs: st.mtimeMs, size: st.size };
      } catch {
        return { name, mtimeMs: 0, size: 0 };
      }
    })
    .filter((item) => item.size > 0)
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  return candidates[0]?.name || null;
}

export async function verifyOfferFreshnessForPreRenderGate(params: {
  snapshot?: OfferDecisionSnapshot;
  structuredOffer?: StructuredOfferSnapshot | null;
  offerRelevance?: OfferRelevanceAssessment;
  catalog?: UnifiedOfferCatalog;
  freshnessOptions?: FreshnessGuardOptions;
}): Promise<{ ok: true }> {
  const isProductCardActive =
    params.snapshot?.ctaMode === 'product_card' || Boolean(params.structuredOffer);

  if (!isProductCardActive) {
    return { ok: true };
  }

  if (params.snapshot?.isStale) {
    throw new Error(
      'QA_BLOCKED: Aktywna karta oferty jest oznaczona jako nieaktualna (stale). Odśwież ofertę lub przełącz CTA na wariant bez oferty.',
    );
  }

  if (params.offerRelevance) {
    if (params.offerRelevance.band === 'rejected' || params.offerRelevance.score < 60) {
      throw new Error(
        `QA_BLOCKED: Oferta ma zbyt niską ocenę dopasowania (${params.offerRelevance.score}/100; próg warunkowy: 60 pkt) do publikacji jako karta produktu.`,
      );
    }
    if (params.offerRelevance.blockingReasons.length > 0) {
      throw new Error(
        `QA_BLOCKED: Oferta nie przeszła twardych kontroli jakości (${params.offerRelevance.blockingReasons.join('; ')}).`,
      );
    }
    if (
      (params.offerRelevance.band === 'requires_confirmation' ||
        params.offerRelevance.score < 80) &&
      !params.offerRelevance.confirmedByUser
    ) {
      throw new Error(
        `QA_BLOCKED: Oferta z przedziału 60–79 pkt (${params.offerRelevance.score}/100) wymaga ręcznego zatwierdzenia operatora przed TTS/renderem.`,
      );
    }
  }

  const targetOfferId = params.structuredOffer?.offer_id || params.snapshot?.offerId;
  if (!targetOfferId) {
    if (params.structuredOffer) {
      const check = await checkStructuredOfferFreshness(
        params.structuredOffer,
        params.freshnessOptions ?? {},
      );
      if (check.status !== 'fresh') {
        throw new Error(
          `QA_BLOCKED: Oferta nie przeszła kontroli świeżości przed TTS/renderem (${check.status}): ${check.reason}`,
        );
      }
    }
    return { ok: true };
  }

  const catalog = params.catalog ?? (await getUnifiedOfferCatalog(false));
  const latestRecord = catalog.offers.find((o) => o.id === targetOfferId) ?? null;

  if (params.structuredOffer) {
    const reval = await revalidateOfferBeforeApproval(
      params.structuredOffer,
      latestRecord,
      params.freshnessOptions ?? {},
    );
    if (!reval.fresh_snapshot || reval.status !== 'fresh' || reval.changed_against_snapshot) {
      throw new Error(
        `QA_BLOCKED: Oferta ${targetOfferId} nie przeszła ponownej weryfikacji przed TTS/renderem (${reval.status}): ${reval.reason} Zastosuj wariant bez tej oferty lub odśwież katalog.`,
      );
    }
    return { ok: true };
  }

  if (!latestRecord || !latestRecord.enabled) {
    throw new Error(
      `QA_BLOCKED: Starszy skrypt zawiera aktywną kartę oferty (${targetOfferId}), której nie znaleziono lub jest wyłączona w katalogu. Zaproponuj wariant bez tej oferty.`,
    );
  }

  const latestSnapshot = toStructuredOfferSnapshot(
    latestRecord,
    params.freshnessOptions?.nowMs ?? Date.now(),
  );
  const freshness = await checkStructuredOfferFreshness(
    latestSnapshot,
    params.freshnessOptions ?? {},
  );
  if (freshness.status !== 'fresh') {
    throw new Error(
      `QA_BLOCKED: Oferta w starszym skrypcie (${targetOfferId}) jest nieaktualna (${freshness.status}): ${freshness.reason} Wybierz wariant bez oferty.`,
    );
  }

  return { ok: true };
}

export async function generatePolishTtsForScript(params: {
  jobId?: string;
  voice?: GeminiTtsVoice;
  videoFormat?: VideoFormat | CanonicalVideoFormat;
  hookFormula?: HookFormula | CanonicalHookFormula;
  triggersUsed?: string[];
  ctaMode?: CtaDecisionMode;
  forceRegenerate?: boolean;
  requireStockReady?: boolean;
  schemaVersion?: GeneratedScript['schemaVersion'];
  newsFacts?: NewsFactItem[];
  structuredOffer?: StructuredOfferSnapshot | null;
  offerRelevance?: OfferRelevanceAssessment;
  calculation?: FinancialCalculation | null;
  matchedOffer?: MatchedOfferResult | null;
  offerDecisionSnapshot?: OfferDecisionSnapshot;
  socialMeta?: GeneratedScript['socialMeta'];
  catalog?: UnifiedOfferCatalog;
  freshnessOptions?: FreshnessGuardOptions;
  clips: Array<{
    clipIndex: number;
    text: string;
    role?: StockSceneRole;
    onScreenText?: string;
    targetDurationSec?: number;
    sourceLabel?: string;
    dataOrigin?: SceneDataOrigin;
    sceneRole?: EditorialSceneRole;
    factIds?: string[];
    offerId?: string;
    calculationId?: string;
    protectedFactNumbers?: string[];
    protectedConditionSummary?: string;
  }>;
}): Promise<GeneratedTtsResult> {
  cleanupExpiredAssemblyJobs();
  const jobId = sanitizeJobId(params.jobId);
  const jobDir = getJobDir(jobId);
  const voice: GeminiTtsVoice =
    params.voice &&
    ['Charon', 'Kore', 'Puck', 'Fenrir', 'Zephyr'].includes(params.voice)
      ? params.voice
      : 'Charon';

  const nonEmptyClips = normalizeTtsClipsInput(params.clips);

  if (nonEmptyClips.length === 0) {
    throw new Error('Brak tekstu lektora do wygenerowania mowy.');
  }

  const resolvedHookFormula: HookFormula | undefined =
    params.hookFormula === 'warning'
      ? 'mistake_warning'
      : params.hookFormula === 'ranking'
      ? 'list_tease'
      : params.hookFormula;

  const sceneArcEntries = await enforcePreTtsEditorialAndFreshnessGates({
    voice,
    videoFormat: params.videoFormat,
    hookFormula: params.hookFormula,
    resolvedHookFormula,
    triggersUsed: params.triggersUsed,
    ctaMode: params.ctaMode,
    schemaVersion: params.schemaVersion,
    newsFacts: params.newsFacts,
    structuredOffer: params.structuredOffer,
    offerRelevance: params.offerRelevance,
    calculation: params.calculation,
    matchedOffer: params.matchedOffer,
    offerDecisionSnapshot: params.offerDecisionSnapshot,
    socialMeta: params.socialMeta,
    catalog: params.catalog,
    freshnessOptions: params.freshnessOptions,
    nonEmptyClips,
  });

  const signature = computeTtsSignature(voice, nonEmptyClips);

  // HARD 1-TTS-PER-SHORT LOCK: only AFTER editorial/claim/freshness gates pass,
  // reuse valid disk audio for this jobId without calling paid TTS again.
  const lockedCached =
    readValidCachedTtsResult(jobDir) ??
    (await recoverValidTtsResultFromJobDir({
      jobId,
      jobDir,
      voice,
      expectedClips: nonEmptyClips,
    }));
  if (lockedCached) {
    const lockedCharsCount = nonEmptyClips.reduce((sum, c) => sum + c.text.length, 0);
    const enrichedLocked: GeneratedTtsResult = {
      ...lockedCached,
      locked: true,
      ttsCacheHit: true,
      ttsCharactersCount: lockedCached.ttsCharactersCount ?? lockedCharsCount,
    };
    if (!readValidCachedTtsResult(jobDir)) {
      writeCachedTtsResult(jobDir, signature, voice, enrichedLocked);
    }
    savePublisherMeta(
      jobId,
      {
        metrics: {
          ...(readPublisherMeta(jobId)?.metrics ?? {}),
          ttsCharactersCount: enrichedLocked.ttsCharactersCount,
          ttsProvider: enrichedLocked.ttsProvider,
          ttsCacheHit: true,
          ttsDurationSec: enrichedLocked.totalDurationSec,
          recordedAt: new Date().toISOString(),
        },
      },
      false,
    );
    console.info(
      `[TTS Lock 1/1] Zwracam zapisane audio z dysku bez wywołania płatnego TTS (jobId=${jobId}, clips=${enrichedLocked.clips.length}, duration=${enrichedLocked.totalDurationSec}s).`,
    );
    return enrichedLocked;
  }

  const existingPromise = ttsGenerationInFlight.get(jobId);
  if (existingPromise) {
    return existingPromise;
  }

  const runPromise = runGeneratePolishTtsForScriptInternal({
    jobId,
    jobDir,
    voice,
    signature,
    videoFormat: params.videoFormat,
    requireStockReady: params.requireStockReady,
    nonEmptyClips,
    sceneArcEntries,
  }).finally(() => {
    ttsGenerationInFlight.delete(jobId);
  });
  ttsGenerationInFlight.set(jobId, runPromise);
  return runPromise;
}

function hasVerifiedStockClipsForTts(
  jobDir: string,
  clips: NormalizedTtsClipInput[],
): boolean {
  if (!fs.existsSync(jobDir)) return false;
  let filesInJob: string[] = [];
  try {
    filesInJob = fs.readdirSync(jobDir);
  } catch {
    return false;
  }

  const everySceneHasFileOnDisk = clips.every((clip) => {
    const padded = String(clip.clipIndex).padStart(2, '0');
    const re = new RegExp(`^stock-scene-(?:${padded}|${clip.clipIndex})-[^/]+\\.mp4$`, 'i');
    const match = filesInJob.find((name) => re.test(name));
    return Boolean(match && isNonEmptyJobFile(jobDir, match));
  });
  if (everySceneHasFileOnDisk) return true;

  const manifestPath = path.join(jobDir, 'stock-manifest.json');
  if (!fs.existsSync(manifestPath)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as {
      clips?: Array<{ clipIndex?: number; localFilename?: string }>;
    };
    const manifestClips = Array.isArray(parsed.clips) ? parsed.clips : [];
    return clips.every((clip) => {
      const entry = manifestClips.find((m) => m.clipIndex === clip.clipIndex);
      return Boolean(entry?.localFilename && isNonEmptyJobFile(jobDir, entry.localFilename));
    });
  } catch {
    return false;
  }
}

async function enforcePreTtsEditorialAndFreshnessGates(params: {
  voice: GeminiTtsVoice;
  videoFormat?: VideoFormat | CanonicalVideoFormat;
  hookFormula?: HookFormula | CanonicalHookFormula;
  resolvedHookFormula?: HookFormula;
  triggersUsed?: string[];
  ctaMode?: CtaDecisionMode;
  schemaVersion?: GeneratedScript['schemaVersion'];
  newsFacts?: NewsFactItem[];
  structuredOffer?: StructuredOfferSnapshot | null;
  offerRelevance?: OfferRelevanceAssessment;
  calculation?: FinancialCalculation | null;
  matchedOffer?: MatchedOfferResult | null;
  offerDecisionSnapshot?: OfferDecisionSnapshot;
  socialMeta?: GeneratedScript['socialMeta'];
  catalog?: UnifiedOfferCatalog;
  freshnessOptions?: FreshnessGuardOptions;
  nonEmptyClips: NormalizedTtsClipInput[];
}) {
  const { voice, nonEmptyClips, resolvedHookFormula } = params;

  if (nonEmptyClips.length < 4) {
    throw new Error(
      `QA_BLOCKED: Płatny lektor PL jest generowany wyłącznie dla kompletnego Shorta (min. 4 sceny; przekazano ${nonEmptyClips.length}).`,
    );
  }

  // Single-pass One-Take prompt with per-scene emotional arc (hook -> warm expert facts -> inviting CTA)
  const sceneArcEntries = nonEmptyClips.map((c, idx) => {
    const resolvedRole = inferSceneRole(c.role, idx, nonEmptyClips.length);
    const style = buildSceneEmotionStyle({
      voice,
      role: resolvedRole,
      videoFormat: params.videoFormat,
      hookFormula: resolvedHookFormula,
    });
    const textWithBreak = idx < nonEmptyClips.length - 1 ? `${c.text}\n` : c.text;
    const isOfferScene =
      c.dataOrigin === 'offer' ||
      c.sceneRole === 'market_example' ||
      c.sceneRole === 'conditions';
    const rawSourceLabel = (c.sourceLabel || '').trim();
    const resolvedSourceLabel = isOfferScene
      ? !rawSourceLabel || /bankier\.pl/i.test(rawSourceLabel)
        ? 'Przykład rynkowy · Oferta partnerska'
        : rawSourceLabel
      : rawSourceLabel ||
        (resolvedRole === 'fact' || resolvedRole === 'proof' || resolvedRole === 'context'
          ? 'Źródło: Bankier.pl'
          : undefined);
    return {
      ...c,
      resolvedRole,
      resolvedSourceLabel,
      style,
      textWithBreak,
    };
  });

  const hasExplicitTags = Boolean(
    (params.hookFormula && params.hookFormula !== 'auto') ||
      (params.videoFormat && params.videoFormat !== 'auto') ||
      (Array.isArray(params.triggersUsed) && params.triggersUsed.length > 0),
  );
  const qaClipsInput = sceneArcEntries.map((c) => ({
    index: c.clipIndex,
    targetDurationSec: c.targetDurationSec,
    voiceoverPl: c.text,
    onScreenText: c.onScreenText,
    role: c.resolvedRole,
    sourceLabel: c.resolvedSourceLabel,
    ...(c.dataOrigin ? { dataOrigin: c.dataOrigin } : {}),
    ...(c.sceneRole ? { sceneRole: c.sceneRole } : {}),
    ...(c.factIds ? { factIds: c.factIds } : {}),
    ...(c.offerId ? { offerId: c.offerId } : {}),
    ...(c.calculationId ? { calculationId: c.calculationId } : {}),
    ...(c.protectedFactNumbers ? { protectedFactNumbers: c.protectedFactNumbers } : {}),
    ...(c.protectedConditionSummary ? { protectedConditionSummary: c.protectedConditionSummary } : {}),
  }));

  const preTtsQa = evaluateRetentionQa({
    clips: qaClipsInput,
    hookFormula: params.hookFormula,
    videoFormat: params.videoFormat,
    triggersUsed: params.triggersUsed,
    requireStrategyTags: hasExplicitTags,
    ctaMode: params.ctaMode,
  });
  const preRenderQa = evaluatePreRenderQa({
    clips: qaClipsInput,
    hookFormula: params.hookFormula,
    videoFormat: params.videoFormat,
    triggersUsed: params.triggersUsed,
    ctaMode: params.ctaMode,
    schemaVersion: params.schemaVersion,
    newsFacts: params.newsFacts,
    structuredOffer: params.structuredOffer,
    offerRelevance: params.offerRelevance,
    calculation: params.calculation,
    matchedOffer: params.matchedOffer,
    offerDecisionSnapshot: params.offerDecisionSnapshot,
    socialMeta: params.socialMeta,
  });

  if (!preTtsQa.passed || preRenderQa.status === 'blocked') {
    const combinedErrors = [...new Set([...preTtsQa.errors, ...preRenderQa.errors])];
    throw new Error(`QA_BLOCKED: ${combinedErrors.join(' ')}`);
  }

  await verifyOfferFreshnessForPreRenderGate({
    snapshot: params.offerDecisionSnapshot,
    structuredOffer: params.structuredOffer,
    offerRelevance: params.offerRelevance,
    catalog: params.catalog,
    freshnessOptions: params.freshnessOptions,
  });

  const combinedScriptText = nonEmptyClips.map((c) => c.text).join('\n');
  const collapsedSpeechText = combinedScriptText.replace(/\s+/g, ' ').trim();
  const voiceoverWordCount = collapsedSpeechText.split(' ').filter(Boolean).length;
  const voiceoverCharCount = collapsedSpeechText.length;
  const maxVoiceoverWords = RETENTION_QA_HARD_MAX_WORDS;
  if (voiceoverWordCount > maxVoiceoverWords) {
    throw new Error(
      `QA_BLOCKED: Tekst lektora ma ${voiceoverWordCount} słów, a limit przed TTS wynosi ${maxVoiceoverWords} słów. Skróć scenariusz zanim wywołamy płatnego lektora.`,
    );
  }
  if (voiceoverCharCount > RETENTION_QA_HARD_MAX_CHARS) {
    throw new Error(
      `QA_BLOCKED: Tekst lektora ma ${voiceoverCharCount} znaków (limit przed TTS: ${RETENTION_QA_HARD_MAX_CHARS} znaków). Skróć scenariusz zanim wywołamy płatnego lektora.`,
    );
  }

  return sceneArcEntries;
}

async function runGeneratePolishTtsForScriptInternal(params: {
  jobId: string;
  jobDir: string;
  voice: GeminiTtsVoice;
  signature: string;
  videoFormat?: VideoFormat | CanonicalVideoFormat;
  requireStockReady?: boolean;
  nonEmptyClips: NormalizedTtsClipInput[];
  sceneArcEntries: Awaited<ReturnType<typeof enforcePreTtsEditorialAndFreshnessGates>>;
}): Promise<GeneratedTtsResult> {
  const { jobId, jobDir, voice, signature, nonEmptyClips, sceneArcEntries } = params;
  if (params.requireStockReady !== false && !hasVerifiedStockClipsForTts(jobDir, nonEmptyClips)) {
    throw new Error(
      'QA_BLOCKED: Pominięto płatne generowanie lektora (ElevenLabs), ponieważ nie wszystkie klipy wideo 9:16 dla tego Shorta zostały pobrane i zweryfikowane.',
    );
  }
  const combinedArcStyle = `${VOICE_STYLE_HINTS[voice]} ${
    FORMAT_TONE_DIRECTIONS[
      params.videoFormat && params.videoFormat !== 'auto'
        ? params.videoFormat
        : 'edukacja_rozrywka'
    ]
  } Deliver a brisk, energetic YouTube Shorts read under 22 seconds total with a natural Polish emotional arc: intriguing energetic hook first, crisp credible financial-expert clarity on figures in the middle, and reassuring CTA warmth at the end. Keep flow lively without long pauses between lines.`;

  let result: { data: Buffer; failoverNotice?: FailoverNotice } | undefined;
  let ttsProvider: GeneratedTtsResult['ttsProvider'] = undefined;
  let ttsFallbackNotice: string | undefined;

  const elevenLabsApiKey = process.env.ELEVENLABS_API_KEY?.trim();
  // Antoni is a stable multilingual premade voice; override with ELEVENLABS_VOICE_ID when desired.
  const elevenLabsVoiceId =
    process.env.ELEVENLABS_VOICE_ID?.trim() || 'ErXwobaYiN019PkySvjV';

  // HARD PRE-TTS SANITIZER & VALIDATOR: run on every scene and combined script before any paid TTS call.
  const sanitizedSceneTexts: string[] = [];
  const allTtsBlockReasons: string[] = [];
  const allTtsWarnings: string[] = [];
  for (const entry of sceneArcEntries) {
    const sanitized = sanitizeAndValidateTextForTts(entry.text);
    if (sanitized.warnings.length > 0) allTtsWarnings.push(...sanitized.warnings);
    if (sanitized.blockedReasons.length > 0) {
      allTtsBlockReasons.push(
        ...sanitized.blockedReasons.map((r) => `Scena ${entry.clipIndex}: ${r}`),
      );
    }
    sanitizedSceneTexts.push(sanitized.text);
  }
  const combinedSanitized = sanitizeAndValidateTextForTts(sanitizedSceneTexts.join(' '));
  if (combinedSanitized.warnings.length > 0) allTtsWarnings.push(...combinedSanitized.warnings);
  if (combinedSanitized.blockedReasons.length > 0) {
    allTtsBlockReasons.push(...combinedSanitized.blockedReasons);
  }
  if (allTtsBlockReasons.length > 0) {
    throw new Error(`QA_BLOCKED: Filtr TTS zablokował nagranie: ${[...new Set(allTtsBlockReasons)].join(' ')}`);
  }
  if (allTtsWarnings.length > 0) {
    console.info(`[TTS Filter] Oczyszczono tekst przed TTS: ${[...new Set(allTtsWarnings)].join(' ')}`);
  }
  const ttsCombinedScriptText = combinedSanitized.text;
  const speechSceneTexts = sanitizedSceneTexts.map((t) =>
    preparePolishNumbersAndAcronymsForTts(t),
  );
  const ttsSpeechCombinedText = preparePolishNumbersAndAcronymsForTts(ttsCombinedScriptText);

  // Content-addressed audio cache: reuse identical valid audio across jobs without paying for TTS again.
  const contentCacheKey = computeTtsContentCacheKey({
    voice,
    elevenLabsVoiceId: elevenLabsApiKey ? elevenLabsVoiceId : '',
    sanitizedSceneTexts: speechSceneTexts,
  });
  const contentCached = readValidContentCachedTtsResult({
    cacheKey: contentCacheKey,
    jobId,
    jobDir,
    voice,
    nonEmptyClips,
  });
  if (contentCached) {
    const enrichedCached: GeneratedTtsResult = {
      ...contentCached,
      ttsCacheHit: true,
      ttsCharactersCount: contentCached.ttsCharactersCount ?? ttsSpeechCombinedText.length,
    };
    writeCachedTtsResult(jobDir, signature, voice, enrichedCached);
    savePublisherMeta(
      jobId,
      {
        metrics: {
          ...(readPublisherMeta(jobId)?.metrics ?? {}),
          ttsCharactersCount: enrichedCached.ttsCharactersCount,
          ttsProvider: enrichedCached.ttsProvider,
          ttsCacheHit: true,
          ttsDurationSec: enrichedCached.totalDurationSec,
          recordedAt: new Date().toISOString(),
        },
      },
      false,
    );
    console.info(
      `[TTS Cache] Ponownie użyto zapisanego audio z dysku (cacheKey=${contentCacheKey.slice(0, 10)}, duration=${enrichedCached.totalDurationSec}s).`,
    );
    return enrichedCached;
  }

  if (elevenLabsApiKey) {
    try {
      const elevenLabsAudio = await generateElevenLabsAudio({
        text: ttsSpeechCombinedText,
        voiceId: elevenLabsVoiceId,
      });
      result = { data: elevenLabsAudio };
      ttsProvider = 'elevenlabs';
      console.info(
        `[TTS] Dostawca ElevenLabs przyjęty (voiceId=${elevenLabsVoiceId}, model=${process.env.ELEVENLABS_MODEL_ID?.trim() || 'eleven_multilingual_v2'}).`,
      );
    } catch (elevenLabsErr) {
      ttsFallbackNotice =
        elevenLabsErr instanceof Error ? elevenLabsErr.message.slice(0, 240) : String(elevenLabsErr).slice(0, 240);
      console.warn(
        '[ElevenLabs TTS] Błąd dostawcy — przełączam na Gemini TTS:',
        ttsFallbackNotice,
      );
    }
  } else {
    ttsFallbackNotice = 'ELEVENLABS_API_KEY nie jest dostępny w runtime.';
    console.warn('[ElevenLabs TTS] Brak ELEVENLABS_API_KEY — używam Gemini TTS.');
  }

  if (!result) try {
    result = await runWithGeminiFailover(
      `Generowanie emocjonalnego lektora PL One-Take (Gemini Flash TTS ${voice})`,
      async (ai) => {
        const ttsParts =
          sceneArcEntries.length >= 3
            ? [
                {
                  text: `${speechSceneTexts[0]} `,
                  speechMetadata: { style: sceneArcEntries[0].style },
                },
                {
                  text: `${speechSceneTexts.slice(1, -1).join(' ')} `,
                  speechMetadata: {
                    style: `${VOICE_STYLE_HINTS[voice]} Fast-paced YouTube Shorts middle read: keep momentum brisk, continuous, and crisp across all sentences with zero long pauses.`,
                  },
                },
                {
                  text: speechSceneTexts[speechSceneTexts.length - 1],
                  speechMetadata: {
                    style: sceneArcEntries[sceneArcEntries.length - 1].style,
                  },
                },
              ]
            : sceneArcEntries.map((entry, idx) => ({
                text: `${speechSceneTexts[idx]}${idx < sceneArcEntries.length - 1 ? ' ' : ''}`,
                speechMetadata: {
                  style: entry.style,
                },
              }));

        const response = await ai.models.generateContent({
          model: 'gemini-3.8-flash-tts',
          contents: [
            {
              role: 'user',
              parts: ttsParts as unknown as Array<{ text: string }>,
            },
          ],
          config: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: voice },
              },
            },
          },
        });

        const base64Audio =
          response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
        if (!base64Audio) {
          throw new Error('Gemini Flash TTS nie zwrócił ścieżki dźwiękowej.');
        }
        return Buffer.from(base64Audio, 'base64');
      },
      { model: 'gemini-3.8-flash-tts', apiVersion: 'v1beta', timeoutMs: 35_000 },
    );
    ttsProvider = 'gemini';
  } catch (flashTtsErr) {
    const isEmptyAudioFallback =
      flashTtsErr instanceof Error &&
      flashTtsErr.message.includes('nie zwrócił ścieżki dźwiękowej');
    if (!isEmptyAudioFallback && !shouldFallbackToLiteModel(flashTtsErr)) {
      throw flashTtsErr;
    }
    const flashErrSummary = formatReadableGeminiError(
      flashTtsErr instanceof Error ? flashTtsErr.message : String(flashTtsErr),
    );
    console.info(
      '[Gemini TTS] Przełączenie awaryjne z gemini-3.8-flash-tts na gemini-3.8-flash-lite-tts:',
      flashErrSummary,
    );
    ttsFallbackNotice = ttsFallbackNotice
      ? `${ttsFallbackNotice} Flash TTS: ${flashErrSummary.slice(0, 140)}`
      : `Przełączono na gemini-3.8-flash-lite-tts (${flashErrSummary.slice(0, 140)})`;
    result = await runWithGeminiFailover(
      `Generowanie lektora PL One-Take (Gemini Flash Lite TTS ${voice})`,
      async (ai) => {
        const interaction = await ai.interactions.create({
          model: 'gemini-3.8-flash-lite-tts',
          input: [
            {
              type: 'text',
              text: ttsCombinedScriptText,
              annotations: [
                {
                  type: 'speech_metadata',
                  style: combinedArcStyle,
                },
              ],
            },
          ],
          response_format: { type: 'audio' },
          generation_config: {
            speech_config: [
              {
                language: 'pl-PL',
                voice,
              },
            ],
          },
        });

        const audioOut = interaction.output_audio;
        if (!audioOut?.data) {
          throw new Error('Gemini TTS nie zwrócił ścieżki dźwiękowej.');
        }
        return Buffer.from(audioOut.data, 'base64');
      },
      { model: 'gemini-3.8-flash-lite-tts', apiVersion: 'v1beta', timeoutMs: 30_000 },
    );
    ttsProvider = 'gemini-lite';
  }

  if (!result || result.data.length < MIN_VALID_TTS_AUDIO_BYTES) {
    throw new Error('Wygenerowany plik audio TTS jest pusty lub uszkodzony.');
  }

  const latestFailoverNotice: FailoverNotice | undefined = result.failoverNotice;
  const stamp = Date.now();
  const rawPath = path.join(jobDir, `tts-raw-${stamp}.wav`);
  const fullFilename = `tts-full-${stamp}.wav`;
  const fullPath = path.join(jobDir, fullFilename);
  fs.writeFileSync(rawPath, result.data);

  // Normalize loudness and compact bloated inter-scene pauses (>0.16s) without changing natural voice speed
  try {
    await execFileAsync('ffmpeg', [
      '-y',
      '-i',
      rawPath,
      '-af',
      'silenceremove=start_periods=1:start_duration=0.04:start_threshold=-36dB:stop_periods=-1:stop_duration=0.16:stop_threshold=-34dB,loudnorm=I=-16:TP=-1.5:LRA=9,aresample=48000',
      '-ar',
      '48000',
      '-ac',
      '2',
      fullPath,
    ]);
  } catch {
    fs.copyFileSync(rawPath, fullPath);
  } finally {
    fs.rmSync(rawPath, { force: true });
  }

  const rescue = await rescuePaidAudioDuration(fullPath, 25.6);
  const totalDur = rescue.durationSec > 0 ? rescue.durationSec : 18;
  console.info(
    `[TTS] Gotowe: provider=${ttsProvider || 'unknown'}, duration=${totalDur.toFixed(2)}s${rescue.speedAdjusted ? ` (atempo ${rescue.speedFactor}x)` : ''}${ttsFallbackNotice ? ', fallbackFrom=elevenlabs' : ''}.`,
  );
  const generatedClips: GeneratedTtsClipAudio[] = [];

  if (nonEmptyClips.length === 1) {
    const clipFilename = `tts-clip-${nonEmptyClips[0].clipIndex}-${stamp}.wav`;
    fs.copyFileSync(fullPath, path.join(jobDir, clipFilename));
    generatedClips.push({
      clipIndex: nonEmptyClips[0].clipIndex,
      filename: clipFilename,
      audioUrl: `/api/assembly/files/${jobId}/${clipFilename}`,
      durationSec: totalDur,
      text: nonEmptyClips[0].text,
    });

    const singleResult: GeneratedTtsResult = {
      jobId,
      voice,
      clips: generatedClips,
      fullAudioUrl: `/api/assembly/files/${jobId}/${fullFilename}`,
      totalDurationSec: totalDur,
      isOneTake: true,
      splitMode: 'single',
      locked: true,
      ...(rescue.speedAdjusted
        ? { speedAdjusted: true, speedFactor: rescue.speedFactor }
        : {}),
      ...(rescue.rescuedDurationNote
        ? { rescuedDurationNote: rescue.rescuedDurationNote }
        : {}),
      ...(ttsProvider ? { ttsProvider } : {}),
      ...(ttsFallbackNotice ? { ttsFallbackNotice } : {}),
      ...(latestFailoverNotice ? { failoverNotice: latestFailoverNotice } : {}),
    };
    writeCachedTtsResult(jobDir, signature, voice, singleResult);
    writeContentCachedTtsResult({ cacheKey: contentCacheKey, jobDir, result: singleResult });
    return singleResult;
  }

  // Detect natural silence gaps in the One-Take recording to slice cleanly between scenes
  let gaps = await detectAudioSilenceGaps(fullPath, '-32dB', 0.14);
  if (gaps.length < nonEmptyClips.length - 1) {
    gaps = await detectAudioSilenceGaps(fullPath, '-26dB', 0.08);
  }
  const interiorGaps = gaps.filter(
    (g) => g.mid > 0.5 && g.mid < Math.max(1, totalDur - 0.5),
  );

  const weights = nonEmptyClips.map((c) => estimateSpeechWeight(c.text));
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);

  const splitPoints: number[] = [0];
  let cumulativeWeight = 0;
  let allMatchedSilence = true;

  for (let i = 0; i < nonEmptyClips.length - 1; i++) {
    cumulativeWeight += weights[i];
    const targetTime = (cumulativeWeight / totalWeight) * totalDur;
    const minAllowed = splitPoints[splitPoints.length - 1] + 0.7;
    const maxAllowed = totalDur - 0.7 * (nonEmptyClips.length - 1 - i);

    const candidateGaps = interiorGaps.filter(
      (g) =>
        g.mid >= minAllowed &&
        g.mid <= maxAllowed &&
        Math.abs(g.mid - targetTime) <= 2.4,
    );

    if (candidateGaps.length > 0) {
      candidateGaps.sort((a, b) => {
        const scoreA = Math.abs(a.mid - targetTime) - Math.min(0.45, a.duration) * 0.6;
        const scoreB = Math.abs(b.mid - targetTime) - Math.min(0.45, b.duration) * 0.6;
        return scoreA - scoreB;
      });
      splitPoints.push(Number(candidateGaps[0].mid.toFixed(3)));
    } else {
      allMatchedSilence = false;
      const clamped = Math.min(maxAllowed, Math.max(minAllowed, targetTime));
      splitPoints.push(Number(clamped.toFixed(3)));
    }
  }
  splitPoints.push(totalDur);

  for (let i = 0; i < nonEmptyClips.length; i++) {
    const clip = nonEmptyClips[i];
    const startSec = splitPoints[i];
    const endSec = splitPoints[i + 1];
    const segDur = Math.max(0.4, endSec - startSec);
    const clipFilename = `tts-clip-${clip.clipIndex}-${stamp}.wav`;
    const clipOutPath = path.join(jobDir, clipFilename);

    const fadeOutStart = Math.max(0.05, segDur - 0.015);
    await execFileAsync('ffmpeg', [
      '-y',
      '-i',
      fullPath,
      '-af',
      `atrim=start=${startSec.toFixed(3)}:end=${endSec.toFixed(3)},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.015,afade=t=out:st=${fadeOutStart.toFixed(3)}:d=0.015`,
      clipOutPath,
    ]);

    const segMaxDb = await getAudioMaxVolumeDb(clipOutPath);
    if (!Number.isFinite(segMaxDb) || segMaxDb <= -42) {
      // Never discard an already-paid recording if a scene slice fell inside a short breath gap:
      // widen the slice slightly so the scene receives audible speech context.
      const wideStart = Math.max(0, startSec - 0.25);
      const wideEnd = Math.min(totalDur, endSec + 0.25);
      const wideDur = Math.max(0.4, wideEnd - wideStart);
      const wideFadeOutStart = Math.max(0.05, wideDur - 0.015);
      await execFileAsync('ffmpeg', [
        '-y',
        '-i',
        fullPath,
        '-af',
        `atrim=start=${wideStart.toFixed(3)}:end=${wideEnd.toFixed(3)},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.015,afade=t=out:st=${wideFadeOutStart.toFixed(3)}:d=0.015`,
        clipOutPath,
      ]);
      const wideDb = await getAudioMaxVolumeDb(clipOutPath);
      if (!Number.isFinite(wideDb) || wideDb <= -42) {
        throw new Error(
          `QA_BLOCKED: Wycięty segment audio lektora dla Sceny ${clip.clipIndex} (${startSec.toFixed(2)}s–${endSec.toFixed(2)}s) jest wyciszony (${wideDb} dB).`,
        );
      }
    }

    const segProbe = await probeMediaFile(clipOutPath);
    generatedClips.push({
      clipIndex: clip.clipIndex,
      filename: clipFilename,
      audioUrl: `/api/assembly/files/${jobId}/${clipFilename}`,
      durationSec: segProbe.durationSec || Number(segDur.toFixed(2)),
      text: clip.text,
    });
  }

  const finalResult: GeneratedTtsResult = {
    jobId,
    voice,
    clips: generatedClips,
    fullAudioUrl: `/api/assembly/files/${jobId}/${fullFilename}`,
    totalDurationSec: totalDur,
    isOneTake: true,
    splitMode: allMatchedSilence ? 'silence' : 'proportional',
    locked: true,
    ...(rescue.speedAdjusted
      ? { speedAdjusted: true, speedFactor: rescue.speedFactor }
      : {}),
    ...(rescue.rescuedDurationNote
      ? { rescuedDurationNote: rescue.rescuedDurationNote }
      : {}),
    ...(ttsProvider ? { ttsProvider } : {}),
    ...(ttsFallbackNotice ? { ttsFallbackNotice } : {}),
    ...(latestFailoverNotice ? { failoverNotice: latestFailoverNotice } : {}),
    ttsCharactersCount: ttsCombinedScriptText.length,
    ttsCacheHit: false,
  };
  writeCachedTtsResult(jobDir, signature, voice, finalResult);
  savePublisherMeta(
    jobId,
    {
      metrics: {
        ...(readPublisherMeta(jobId)?.metrics ?? {}),
        ttsCharactersCount: ttsCombinedScriptText.length,
        ttsProvider: ttsProvider ?? undefined,
        ttsCacheHit: false,
        ttsDurationSec: totalDur,
        recordedAt: new Date().toISOString(),
      },
    },
    false,
  );
  writeContentCachedTtsResult({ cacheKey: contentCacheKey, jobDir, result: finalResult });
  return finalResult;
}

interface KaraokeWordToken {
  display: string;
  weight: number;
  sentenceEnd: boolean;
  clausePause: boolean;
}

interface KaraokeChunk {
  lines: KaraokeWordToken[][];
  words: KaraokeWordToken[];
  endsWithSentence: boolean;
}

function toAssCs(sec: number): number {
  if (!Number.isFinite(sec)) return 0;
  return Math.max(0, Math.round(sec * 100));
}

function formatAssCs(totalCs: number): string {
  const safeCs = Math.max(0, Math.round(totalCs));
  const hours = Math.floor(safeCs / 360000);
  const mins = Math.floor((safeCs % 360000) / 6000);
  const secs = Math.floor((safeCs % 6000) / 100);
  const cs = safeCs % 100;
  return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(
    2,
    '0',
  )}.${String(cs).padStart(2, '0')}`;
}

interface TimedAssEvent {
  layer: number;
  startCs: number;
  endCs: number;
  style: string;
  text: string;
}

/**
 * Enforces strictly non-overlapping centisecond intervals within a single overlay family
 * and drops degenerate events where endCs <= startCs.
 */
function enforceNonOverlappingAssLane(
  items: TimedAssEvent[],
  hardCapCs: number | null,
): TimedAssEvent[] {
  if (items.length === 0) return [];
  const sorted = [...items].sort((a, b) => a.startCs - b.startCs || a.endCs - b.endCs);
  const cleaned: TimedAssEvent[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const cur = { ...sorted[i] };
    if (hardCapCs !== null) {
      cur.endCs = Math.min(cur.endCs, hardCapCs);
    }
    const next = sorted[i + 1];
    if (next && cur.endCs > next.startCs) {
      cur.endCs = next.startCs;
    }
    if (cur.endCs > cur.startCs) {
      cleaned.push(cur);
    }
  }
  return cleaned;
}

function createTransitionSfxTrack(params: {
  jobDir: string;
  stamp: number;
  durationSec: number;
  transitionTimes: number[];
  tempFilesToClean: string[];
}): string | null {
  const sampleRate = 48_000;
  const channels = 2;
  const frameCount = Math.max(1, Math.ceil(params.durationSec * sampleRate));
  const samples = Buffer.alloc(frameCount * channels * 2);

  for (const transitionTime of params.transitionTimes) {
    const start = Math.max(0, Math.floor(transitionTime * sampleRate));
    const length = Math.min(Math.floor(0.13 * sampleRate), frameCount - start);
    for (let i = 0; i < length; i++) {
      const t = i / sampleRate;
      const envelope = Math.exp(-24 * t);
      const whoosh = Math.sin(2 * Math.PI * (520 + 900 * t) * t) * 0.045;
      const click = Math.sin(2 * Math.PI * 1450 * t) * Math.exp(-70 * t) * 0.035;
      const value = Math.max(-1, Math.min(1, (whoosh + click) * envelope));
      for (let channel = 0; channel < channels; channel++) {
        const offset = ((start + i) * channels + channel) * 2;
        samples.writeInt16LE(Math.round(value * 32767), offset);
      }
    }
  }

  if (params.transitionTimes.length === 0) return null;

  const dataSize = samples.length;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);

  const outputPath = path.join(params.jobDir, `transition-sfx-${params.stamp}.wav`);
  fs.writeFileSync(outputPath, Buffer.concat([header, samples]));
  params.tempFilesToClean.push(outputPath);
  return outputPath;
}

function escapeAssText(text: string): string {
  return text.replace(/\{/g, '(').replace(/\}/g, ')');
}

function tokenizeForKaraoke(rawText: string): KaraokeWordToken[] {
  const displayNormalized = normalizeVoiceoverForKaraokeDisplay(rawText);
  const clean = escapeAssText(
    displayNormalized.replace(/[ \t\r\n]+/g, ' ').trim(),
  );
  if (!clean) return [];
  const rawTokens = clean.split(' ').filter(Boolean);

  return rawTokens
    .map((tok) => {
      const hasMajorPause = /[.!?…;]$/.test(tok);
      const hasMinorPause = /[,:]$/.test(tok);
      // Strip trailing commas/periods for clean Shorts typography while keeping ! ? % and domain dots intact
      const stripped = tok.replace(/[,.;:]+$/, '') || tok;
      // Convert glued non-breaking spaces back to clean spaces for Anton font rendering
      const upperDisplay = stripped.replace(/\u00A0/g, ' ').toLocaleUpperCase('pl-PL');
      const letterCount = upperDisplay.replace(/[^\p{L}\p{N}]/gu, '').length;
      const pauseBonus = hasMajorPause ? 2.1 : hasMinorPause ? 1.0 : 0;
      const weight = Math.max(1.8, letterCount * 0.45 + 1.1) + pauseBonus;
      return {
        display: upperDisplay,
        weight,
        sentenceEnd: hasMajorPause,
        clausePause: hasMinorPause,
      };
    })
    .filter((t) => t.display.length > 0);
}

function balanceChunkIntoLines(words: KaraokeWordToken[]): KaraokeWordToken[][] {
  if (words.length <= 1) return [words];
  const fullLen = words.map((w) => w.display).join(' ').length;
  const hasLongToken = words.some((w) => w.display.length >= 14);
  if (words.length === 2 && fullLen <= 16 && !hasLongToken) {
    return [words];
  }

  let bestSplitIdx = 1;
  let bestScore = Number.POSITIVE_INFINITY;
  for (let i = 1; i < words.length; i++) {
    const leftLen = words
      .slice(0, i)
      .map((w) => w.display)
      .join(' ').length;
    const rightLen = words
      .slice(i)
      .map((w) => w.display)
      .join(' ').length;
    // Slight preference for slightly shorter or balanced top line like "TU NIE / MA TAKICH ROZMIARÓW"
    const penalty = Math.max(leftLen, rightLen) * 1.1 + Math.abs(leftLen - rightLen) * 0.4;
    if (penalty < bestScore) {
      bestScore = penalty;
      bestSplitIdx = i;
    }
  }

  return [words.slice(0, bestSplitIdx), words.slice(bestSplitIdx)];
}

function groupTokensIntoKaraokeChunks(tokens: KaraokeWordToken[]): KaraokeChunk[] {
  const chunks: KaraokeChunk[] = [];
  let current: KaraokeWordToken[] = [];
  let currentChars = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const nextChars = currentChars + (current.length > 0 ? 1 : 0) + tok.display.length;

    const shouldFlushBefore =
      current.length > 0 &&
      (current.length >= 5 || (nextChars > 32 && current.length >= 2));

    if (shouldFlushBefore) {
      chunks.push({
        lines: balanceChunkIntoLines(current),
        words: current,
        endsWithSentence: current[current.length - 1]?.sentenceEnd ?? false,
      });
      current = [];
      currentChars = 0;
    }

    current.push(tok);
    currentChars += (current.length > 1 ? 1 : 0) + tok.display.length;

    const shouldFlushAfter =
      tok.sentenceEnd ||
      current.length >= 5 ||
      (tok.clausePause && current.length >= 2) ||
      (currentChars >= 28 && current.length >= 3);

    if (shouldFlushAfter) {
      chunks.push({
        lines: balanceChunkIntoLines(current),
        words: current,
        endsWithSentence: tok.sentenceEnd,
      });
      current = [];
      currentChars = 0;
    }
  }

  if (current.length > 0) {
    // Only merge a trailing 1-word orphan if the previous chunk did NOT already end a sentence
    if (current.length === 1 && chunks.length > 0 && !chunks[chunks.length - 1].endsWithSentence) {
      const prev = chunks[chunks.length - 1];
      const prevLen = prev.words.map((w) => w.display).join(' ').length;
      if (prev.words.length <= 4 && prevLen + 1 + current[0].display.length <= 34) {
        const merged = [...prev.words, ...current];
        chunks[chunks.length - 1] = {
          lines: balanceChunkIntoLines(merged),
          words: merged,
          endsWithSentence: current[current.length - 1]?.sentenceEnd ?? false,
        };
        current = [];
      }
    }
    if (current.length > 0) {
      chunks.push({
        lines: balanceChunkIntoLines(current),
        words: current,
        endsWithSentence: current[current.length - 1]?.sentenceEnd ?? false,
      });
    }
  }

  return chunks;
}

function wrapAssHeadlineText(rawText: string, maxCharsPerLine = 25): string {
  const clean = escapeAssText(
    rawText.replace(/[ \t\r\n]+/g, ' ').trim(),
  ).toLocaleUpperCase('pl-PL');
  if (!clean) return '';
  const words = clean.split(' ').filter(Boolean);
  const lines: string[] = [];
  let current = '';
  for (const w of words) {
    const candidate = current ? `${current} ${w}` : w;
    if (candidate.length > maxCharsPerLine && current) {
      lines.push(current);
      current = w;
    } else {
      current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, 3).join('\\N');
}

export interface EndCardWindow {
  startSec: number;
  endSec: number;
  ctaDomainText: string;
}

/**
 * Computes the EndCard overlay window during pairwise xfade binary-tree merging.
 * Only the first merge that attaches a standalone EndCard clip (`right.isCta && !right.endCardWindow`)
 * initializes the window; every ancestor merge must shift an existing `right.endCardWindow` by `offset`
 * so the EndCard never corrupts the middle of the video or hides karaoke captions early.
 */
export function computeMergedEndCardWindow(params: {
  leftEndCardWindow?: EndCardWindow;
  rightIsCta: boolean;
  rightEndCardWindow?: EndCardWindow;
  rightDurationSec: number;
  mergedDur: number;
  offset: number;
  safeTrans: number;
  ctaDomainText: string;
}): { isInitialCtaMerge: boolean; endCardWindow?: EndCardWindow } {
  const isInitialCtaMerge = params.rightIsCta && !params.rightEndCardWindow;
  if (isInitialCtaMerge) {
    return {
      isInitialCtaMerge: true,
      endCardWindow: {
        startSec: params.offset + params.safeTrans * 0.4,
        endSec: Math.max(params.offset + params.rightDurationSec, params.mergedDur),
        ctaDomainText: params.ctaDomainText,
      },
    };
  }
  if (params.rightEndCardWindow) {
    return {
      isInitialCtaMerge: false,
      endCardWindow: {
        ...params.rightEndCardWindow,
        startSec: params.offset + params.rightEndCardWindow.startSec,
        endSec: params.offset + params.rightEndCardWindow.endSec,
      },
    };
  }
  return {
    isInitialCtaMerge: false,
    ...(params.leftEndCardWindow ? { endCardWindow: params.leftEndCardWindow } : {}),
  };
}

export function buildAssSubtitlesContent(params: {
  timings: Array<{
    clipIndex: number;
    startSec: number;
    endSec: number;
    speechStartSec: number;
    speechEndSec: number;
    karaokeText: string;
    headlineText?: string;
    sourceLabel?: string;
    isCtaScene?: boolean;
  }>;
  burnCaptions: boolean;
  captionStyle?: CaptionStyle;
  snapshot?: OfferDecisionSnapshot;
  preFinalBarDurationSec?: number;
  endCard?: {
    startSec: number;
    endSec: number;
    ctaDomainText: string;
  };
}): string {
  const captionColors = getCaptionColors(params.captionStyle);
  const safeSnapshot = params.snapshot
    ? validateEndCardReadability(params.snapshot).sanitized
    : undefined;
  const ctaMode: CtaDecisionMode = safeSnapshot?.ctaMode ?? 'category_or_calculator_card';

  const hasEndCard = Boolean(params.endCard && params.endCard.ctaDomainText);
  const endCardStartCs = hasEndCard ? toAssCs(params.endCard!.startSec) : null;
  const endCardEndCs = hasEndCard ? toAssCs(params.endCard!.endSec) : null;
  // Leave a strict 40ms gap between the last body overlay frame and EndCard start.
  const bodyHardCapCs = endCardStartCs !== null ? Math.max(0, endCardStartCs - 4) : null;

  const sortedTimings = [...params.timings].sort(
    (a, b) => a.startSec - b.startSec || a.speechStartSec - b.speechStartSec || a.clipIndex - b.clipIndex,
  );

  // Separate lanes so each overlay family guarantees zero same-frame collisions.
  const headlineEvents: TimedAssEvent[] = [];
  const sourceEvents: TimedAssEvent[] = [];
  const karaokeGlowEvents: TimedAssEvent[] = [];
  const karaokeMainEvents: TimedAssEvent[] = [];
  const ctaBarShapeEvents: TimedAssEvent[] = [];
  const ctaBarTextEvents: TimedAssEvent[] = [];
  const ctaArrowEvents: TimedAssEvent[] = [];
  const endCardEvents: TimedAssEvent[] = [];

  // Aggregate ONE headline/source span per clipIndex so multi-beat scenes never emit duplicate layers.
  interface ClipOverlaySpan {
    clipIndex: number;
    startCs: number;
    endCs: number;
    headlineText?: string;
    sourceLabel?: string;
  }
  const clipOverlayByIndex = new Map<number, ClipOverlaySpan>();
  let latestCtaSpan: { startCs: number; endCs: number } | null = null;

  for (const item of sortedTimings) {
    const rawStartCs = toAssCs(item.startSec);
    const rawEndCs = toAssCs(item.endSec);
    const cappedEndCs = bodyHardCapCs !== null ? Math.min(rawEndCs, bodyHardCapCs) : rawEndCs;
    if (cappedEndCs <= rawStartCs) continue;

    const existing = clipOverlayByIndex.get(item.clipIndex);
    if (!existing) {
      clipOverlayByIndex.set(item.clipIndex, {
        clipIndex: item.clipIndex,
        startCs: item.clipIndex === 1 ? 0 : rawStartCs,
        endCs: cappedEndCs,
        headlineText: item.headlineText,
        sourceLabel: item.sourceLabel,
      });
    } else {
      existing.startCs = Math.min(existing.startCs, item.clipIndex === 1 ? 0 : rawStartCs);
      existing.endCs = Math.max(existing.endCs, cappedEndCs);
      if (!existing.headlineText && item.headlineText) existing.headlineText = item.headlineText;
      if (!existing.sourceLabel && item.sourceLabel) existing.sourceLabel = item.sourceLabel;
    }

    if (item.isCtaScene) {
      if (latestCtaSpan && rawStartCs <= latestCtaSpan.endCs + 30) {
        latestCtaSpan = {
          startCs: Math.min(latestCtaSpan.startCs, rawStartCs),
          endCs: Math.max(latestCtaSpan.endCs, cappedEndCs),
        };
      } else {
        latestCtaSpan = { startCs: rawStartCs, endCs: cappedEndCs };
      }
    }
  }

  if (params.burnCaptions) {
    const orderedClipSpans = [...clipOverlayByIndex.values()].sort((a, b) => a.startCs - b.startCs);
    for (const span of orderedClipSpans) {
      if (span.headlineText && span.endCs > span.startCs) {
        const wrappedHeadline = wrapAssHeadlineText(span.headlineText, 22);
        if (wrappedHeadline) {
          const lineCount = wrappedHeadline.split('\\N').length;
          const fontSize = lineCount >= 3 ? 46 : wrappedHeadline.length > 30 ? 50 : 56;
          const fadeTag = span.clipIndex === 1 ? '\\fad(0,70)' : '\\fad(70,70)';
          headlineEvents.push({
            layer: 2,
            startCs: span.startCs,
            endCs: span.endCs,
            style: 'SceneHeadline',
            text: `{\\an5\\pos(498,218)\\fs${fontSize}${fadeTag}}${wrappedHeadline}`,
          });
        }
      }

      if (span.sourceLabel && span.endCs > span.startCs) {
        const sourceText = escapeAssText(span.sourceLabel.toLocaleUpperCase('pl-PL'));
        const sFade = span.clipIndex === 1 ? '\\fad(0,80)' : '\\fad(80,80)';
        sourceEvents.push({
          layer: 2,
          startCs: span.startCs,
          endCs: span.endCs,
          style: 'SourceLabel',
          text: `{\\an5\\pos(498,134)${sFade}}${sourceText}`,
        });
      }
    }

    // Clamp every beat's karaoke speech window to never exceed next beat's start or bodyHardCapCs.
    for (let i = 0; i < sortedTimings.length; i++) {
      const item = sortedTimings[i];
      const nextItem = sortedTimings[i + 1];
      const rawCapCs = bodyHardCapCs !== null ? Math.min(toAssCs(item.endSec), bodyHardCapCs) : toAssCs(item.endSec);
      const nextSpeechStartCs = nextItem ? toAssCs(nextItem.speechStartSec) : null;
      const beatCapCs = nextSpeechStartCs !== null ? Math.min(rawCapCs, nextSpeechStartCs) : rawCapCs;
      const speechStartCs = toAssCs(item.speechStartSec);
      if (speechStartCs >= beatCapCs) continue;

      const tokens = tokenizeForKaraoke(item.karaokeText);
      const chunks = groupTokensIntoKaraokeChunks(tokens);
      const totalWeight = tokens.reduce((sum, t) => sum + t.weight, 0);
      const speechEndCs = Math.min(beatCapCs, Math.max(speechStartCs + 1, toAssCs(item.speechEndSec)));
      const windowCs = Math.max(1, speechEndCs - speechStartCs);

      if (chunks.length > 0 && totalWeight > 0) {
        let cumulativeWeight = 0;
        let prevEndCs = speechStartCs;

        for (const chunk of chunks) {
          const wordSlots: Array<{ startCs: number; endCs: number }> = [];
          for (const w of chunk.words) {
            cumulativeWeight += w.weight;
            const targetEndCs = Math.min(
              beatCapCs,
              speechStartCs + Math.round((cumulativeWeight / totalWeight) * windowCs),
            );
            const wStartCs = prevEndCs;
            const wEndCs = Math.min(beatCapCs, Math.max(wStartCs, targetEndCs));
            wordSlots.push({ startCs: wStartCs, endCs: wEndCs });
            prevEndCs = wEndCs;
          }

          const maxLineLen = chunk.lines.reduce(
            (max, line) => Math.max(max, line.map((w) => w.display).join(' ').length),
            0,
          );
          // Scale down long tokens (e.g. RAPORT-FINANSOWY24.PL) so karaoke never force-wraps into 3 lines or collides with CtaBar.
          const karaokeFsTag =
            maxLineLen > 21 ? '\\fs68' : maxLineLen > 17 ? '\\fs78' : '';

          for (let activeIdx = 0; activeIdx < chunk.words.length; activeIdx++) {
            const slot = wordSlots[activeIdx];
            if (slot.endCs <= slot.startCs) continue;

            if (captionColors.hasRedGlow) {
              let wordCounterGlow = 0;
              const glowLineStr = chunk.lines
                .map((line) =>
                  line
                    .map((w) => {
                      const isAct = wordCounterGlow++ === activeIdx;
                      return isAct
                        ? `{\\1c${captionColors.glowAss}\\3c${captionColors.glowAss}\\1a&H14&\\3a&H24&\\bord16\\blur16\\shad0}${w.display}`
                        : `{\\1c${captionColors.inactiveGlowPrimaryAss}\\3c${captionColors.inactiveGlowBorderAss}\\1a&HA8&\\3a&H96&\\bord8\\blur11\\shad0}${w.display}`;
                    })
                    .join(' '),
                )
                .join('\\N');

              karaokeGlowEvents.push({
                layer: 0,
                startCs: slot.startCs,
                endCs: slot.endCs,
                style: 'KaraokeGlow',
                text: `${karaokeFsTag ? `{${karaokeFsTag}}` : ''}${glowLineStr}`,
              });
            }

            let wordCounterMain = 0;
            const mainLineStr = chunk.lines
              .map((line) =>
                line
                  .map((w) => {
                    const isAct = wordCounterMain++ === activeIdx;
                    if (captionColors.hasRedGlow) {
                      return isAct
                        ? `{\\1c${captionColors.activeAss}\\3c${captionColors.activeAss}\\bord0.8\\blur0.6\\shad0}${w.display}`
                        : `{\\1c&H00FFFFFF&\\3c&H00000000&\\3a&H78&\\bord2.4\\blur0.8\\shad1.5}${w.display}`;
                    }
                    return isAct
                      ? `{\\1c${captionColors.activeAss}\\3c${captionColors.outlineAss}\\bord5\\shad2}${w.display}`
                      : `{\\1c&H00FFFFFF&\\3c${captionColors.outlineAss}\\bord4.5\\shad2}${w.display}`;
                  })
                  .join(' '),
              )
              .join('\\N');

            karaokeMainEvents.push({
              layer: 1,
              startCs: slot.startCs,
              endCs: slot.endCs,
              style: 'KaraokeMain',
              text: `${karaokeFsTag ? `{${karaokeFsTag}}` : ''}${mainLineStr}`,
            });
          }
        }
      }
    }

    // Variant 3: At most ONE pre-final editorial banner bar ("Belka przedfinałowa") strictly before EndCard,
    // suppressed when caller sets preFinalBarDurationSec=0 (to avoid colliding over actors & karaoke right before EndCard).
    if (ctaMode !== 'neutral_cta' && latestCtaSpan && (params.preFinalBarDurationSec ?? 2.0) > 0) {
      const preFinalCs = Math.round(
        Math.max(1.5, Math.min(3.0, params.preFinalBarDurationSec ?? 2.0)) * 100,
      );
      const spanDurCs = Math.max(0, latestCtaSpan.endCs - latestCtaSpan.startCs);
      if (spanDurCs >= 40) {
        const barStartCs = Math.max(latestCtaSpan.startCs, latestCtaSpan.endCs - Math.min(preFinalCs, spanDurCs));
        const barEndCs = bodyHardCapCs !== null ? Math.min(latestCtaSpan.endCs, bodyHardCapCs) : latestCtaSpan.endCs;
        if (barEndCs > barStartCs) {
          const barY = 880;
          const barPath = 'm -390 -40 l 390 -40 l 390 40 l -390 40';
          const arrowPath = 'm -10 -10 l 14 0 l -10 10 l -4 -4 l 5 -6 l -5 -6 z';
          const barLabel = escapeAssText(
            (safeSnapshot?.preFinalBarLabel || safeSnapshot?.displayLabel || 'PORÓWNAJ WARUNKI').toLocaleUpperCase('pl-PL'),
          );
          const barValue = escapeAssText(
            (safeSnapshot?.preFinalBarValue || safeSnapshot?.displayValue || 'RAPORT-FINANSOWY24.PL').toLocaleUpperCase('pl-PL'),
          );
          const barLine = barValue && barValue !== barLabel
            ? `${barLabel}  ·  ${barValue}`
            : barLabel;
          const barFs = barLine.length > 48 ? 20 : barLine.length > 38 ? 24 : 28;

          ctaBarShapeEvents.push({
            layer: 2,
            startCs: barStartCs,
            endCs: barEndCs,
            style: 'CtaBarShape',
            text: `{\\an5\\pos(494,${barY})\\1c&H001B160C&\\3c&H0081D310&\\bord2.5\\1a&H12&\\fad(100,70)\\p1}${barPath}{\\p0}`,
          });
          ctaBarTextEvents.push({
            layer: 3,
            startCs: barStartCs,
            endCs: barEndCs,
            style: 'CtaBarText',
            text: `{\\an5\\pos(466,${barY})\\fs${barFs}\\fad(100,70)}${barLine}`,
          });
          ctaArrowEvents.push({
            layer: 4,
            startCs: barStartCs,
            endCs: barEndCs,
            style: 'CtaArrowShape',
            text: `{\\an5\\pos(842,${barY})\\1c&H0026D4FF&\\3c&H00051410&\\bord0\\fad(100,70)\\t(100,380,\\fscx118\\fscy118)\\t(380,680,\\fscx98\\fscy98)\\p1}${arrowPath}{\\p0}`,
          });
        }
      }
    }
  }

  if (hasEndCard && endCardStartCs !== null && endCardEndCs !== null && endCardEndCs > endCardStartCs) {
    const kickerLabel =
      ctaMode === 'product_card'
        ? AFFILIATE_ENDCARD_DISCLOSURE_LABEL
        : ctaMode === 'category_or_calculator_card'
        ? safeSnapshot?.calculatorId
          ? 'KALKULATOR FINANSOWY'
          : 'PORÓWNANIE KATEGORII'
        : 'PODSUMOWANIE INFORMACJI';

    const titleWrapped = wrapAssHeadlineText(
      safeSnapshot?.displayLabel || params.endCard!.ctaDomainText,
      20,
    );
    const titleLines = titleWrapped.split('\\N').length;
    const titleFs = titleLines >= 3 ? 38 : titleWrapped.length > 26 ? 46 : 54;

    const valueText =
      ctaMode === 'neutral_cta'
        ? ''
        : escapeAssText((safeSnapshot?.displayValue || '').toLocaleUpperCase('pl-PL'));
    const rawBenefitText = safeSnapshot?.displayBenefit || 'Sprawdź aktualne zestawienie w porównywarce';
    const normalizeEndCardCmp = (s: string) =>
      s.toLocaleLowerCase('pl-PL').replace(/[^\p{L}\p{N},.%]+/gu, ' ').replace(/\s+/g, ' ').trim();
    const isDuplicateBenefit =
      Boolean(valueText) &&
      (normalizeEndCardCmp(rawBenefitText) === normalizeEndCardCmp(valueText) ||
        normalizeEndCardCmp(rawBenefitText).replace(/^rrso\s+/, '') ===
          normalizeEndCardCmp(valueText).replace(/^rrso\s+/, ''));
    const benefitWrapped = isDuplicateBenefit
      ? ''
      : wrapAssHeadlineText(rawBenefitText, 32);
    const ctaBtnText = escapeAssText(
      (safeSnapshot?.displayCta || 'SPRAWDŹ AKTUALNE WARUNKI — LINK W OPISIE').toLocaleUpperCase('pl-PL'),
    );
    const ctaBtnFs = ctaBtnText.length > 42 ? 26 : ctaBtnText.length > 32 ? 30 : 35;

    const cleanCanonicalDisplay =
      ctaMode === 'neutral_cta'
        ? 'ŹRÓDŁO: BANKIER.PL'
        : (safeSnapshot?.canonicalUrl || params.endCard!.ctaDomainText)
            .replace(/^https?:\/\//i, '')
            .toLocaleUpperCase('pl-PL');
    const conditionsNotice =
      ctaMode === 'neutral_cta'
        ? cleanCanonicalDisplay
        : ctaMode === 'product_card'
        ? `${cleanCanonicalDisplay}\\NMateriał zawiera link partnerski · Warunki mogą się zmienić`
        : `${cleanCanonicalDisplay}\\NWarunki mogą się zmienić — sprawdź szczegóły`;
    const urlFs = ctaMode === 'neutral_cta'
      ? cleanCanonicalDisplay.length > 30
        ? 28
        : 32
      : 25;

    const endCardCenterX = 514;
    endCardEvents.push(
      {
        layer: 2,
        startCs: endCardStartCs,
        endCs: endCardEndCs,
        style: 'EndCardKicker',
        text: `{\\an5\\pos(${endCardCenterX},608)\\fad(120,80)}${kickerLabel}`,
      },
      {
        layer: 2,
        startCs: endCardStartCs,
        endCs: endCardEndCs,
        style: 'EndCardDomain',
        text: `{\\an5\\pos(${endCardCenterX},712)\\fs${titleFs}\\fad(120,80)}${titleWrapped}`,
      },
    );
    if (valueText) {
      endCardEvents.push({
        layer: 2,
        startCs: endCardStartCs,
        endCs: endCardEndCs,
        style: 'EndCardMetric',
        text: `{\\an5\\pos(${endCardCenterX},824)\\fad(130,80)}${valueText}`,
      });
    }
    if (benefitWrapped) {
      endCardEvents.push({
        layer: 2,
        startCs: endCardStartCs,
        endCs: endCardEndCs,
        style: 'EndCardBenefit',
        text: `{\\an5\\pos(${endCardCenterX},${valueText ? 920 : 860})\\fad(140,80)}${benefitWrapped}`,
      });
    }
    endCardEvents.push(
      {
        layer: 2,
        startCs: endCardStartCs,
        endCs: endCardEndCs,
        style: 'EndCardCtaBtn',
        text: `{\\an5\\pos(${ctaMode === 'neutral_cta' ? endCardCenterX : 492},1046)\\fs${ctaBtnFs}\\fad(140,80)}${ctaBtnText}`,
      },
      {
        layer: 2,
        startCs: endCardStartCs,
        endCs: endCardEndCs,
        style: 'EndCardSub',
        text: `{\\an5\\pos(${endCardCenterX},1174)\\fs${urlFs}\\fad(150,80)}${escapeAssText(conditionsNotice)}`,
      },
    );
  }

  const allNormalizedEvents: TimedAssEvent[] = [
    ...enforceNonOverlappingAssLane(headlineEvents, bodyHardCapCs),
    ...enforceNonOverlappingAssLane(sourceEvents, bodyHardCapCs),
    ...enforceNonOverlappingAssLane(karaokeGlowEvents, bodyHardCapCs),
    ...enforceNonOverlappingAssLane(karaokeMainEvents, bodyHardCapCs),
    ...enforceNonOverlappingAssLane(ctaBarShapeEvents, bodyHardCapCs),
    ...enforceNonOverlappingAssLane(ctaBarTextEvents, bodyHardCapCs),
    ...enforceNonOverlappingAssLane(ctaArrowEvents, bodyHardCapCs),
    ...endCardEvents,
  ];
  const events = allNormalizedEvents.map(
    (ev) => `Dialogue: ${ev.layer},${formatAssCs(ev.startCs)},${formatAssCs(ev.endCs)},${ev.style},,0,0,0,,${ev.text}`,
  );

  return `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 1
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: SceneHeadline,Montserrat Black,52,${captionColors.headlineAss},${captionColors.headlineAss},&H3A18110B&,&H3A18110B&,0,0,0,0,100,100,0.4,0,3,16,0,5,72,156,0,1
Style: SourceLabel,Roboto Medium,30,&H00E8F5EE&,&H00E8F5EE&,&H58161009&,&H58161009&,0,0,0,0,100,100,0.6,0,3,10,0,5,72,156,0,1
; KaraokeGlow MUST stay BorderStyle 1: libass draws BorderStyle 3 as a filled
; rectangle behind the glyphs, which renders as a solid block over the caption
; (verified by FFmpeg ASS render — Codex review on PR #23). Do not "fix" to 3.
Style: KaraokeGlow,Anton,94,&H001414FF&,&H001414FF&,&H000000FF&,&H00000000&,0,0,0,0,100,100,1.4,0,1,12,0,2,72,164,560,1
Style: KaraokeMain,Anton,94,&H00FFFFFF&,&H00FFFFFF&,&H00000000&,&H88000000&,0,0,0,0,100,100,1.4,0,1,2.2,1.5,2,72,164,560,1
Style: CtaBarShape,Montserrat Black,28,&H001B160C&,&H001B160C&,&H0081D310&,&H00000000&,0,0,0,0,100,100,0,0,1,2.5,0,5,64,156,0,1
Style: CtaBarText,Montserrat Black,28,&H00FFFFFF&,&H00FFFFFF&,&H00051410&,&H00000000&,0,0,0,0,100,100,0.4,0,1,0,1,5,72,164,0,1
Style: CtaArrowShape,Montserrat Black,30,&H0026D4FF&,&H0026D4FF&,&H00051410&,&H00000000&,0,0,0,0,100,100,0,0,1,0,0,5,72,164,0,1
Style: EndCardKicker,Roboto Medium,24,&H00B7E76E&,&H00B7E76E&,&H00000000&,&H00000000&,0,0,0,0,100,100,2.2,0,1,0,0,5,96,184,0,1
Style: EndCardDomain,Montserrat Black,54,&H00FFFFFF&,&H00FFFFFF&,&H00000000&,&H66000000&,0,0,0,0,100,100,0.5,0,1,0,2,5,96,184,0,1
Style: EndCardMetric,Montserrat Black,46,&H0026D4FF&,&H0026D4FF&,&H00000000&,&H00000000&,0,0,0,0,100,100,0.6,0,1,0,0,5,96,184,0,1
Style: EndCardBenefit,Roboto Medium,30,&H00E1D5CB&,&H00E1D5CB&,&H00000000&,&H00000000&,0,0,0,0,100,100,0.3,0,1,0,0,5,104,192,0,1
Style: EndCardCtaBtn,Montserrat Black,28,&H00FFFFFF&,&H00FFFFFF&,&H00000000&,&H44000000&,0,0,0,0,100,100,0.5,0,1,0,1,5,112,216,0,1
Style: EndCardSub,Roboto,23,&H00B8A394&,&H00B8A394&,&H00000000&,&H00000000&,0,0,0,0,100,100,0.4,0,1,0,0,5,96,184,0,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
${events.join('\n')}`;
}

async function resolveImageFallbackToFile(
  jobDir: string,
  clipIndex: number,
  imageUrl: string,
): Promise<string> {
  const outPath = path.join(jobDir, `fallback-img-${clipIndex}-${Date.now()}.png`);

  if (imageUrl.startsWith('data:image/')) {
    const match = imageUrl.match(/^data:image\/[a-zA-Z0-9+.-]+;base64,(.+)$/);
    if (!match) {
      throw new Error(`Nieprawidłowy format obrazu dla Klipu ${clipIndex}.`);
    }
    fs.writeFileSync(outPath, Buffer.from(match[1], 'base64'));
    return outPath;
  }

  let targetUrl = imageUrl;
  let kind: 'logo' | 'banner' | 'photo' = 'photo';

  if (imageUrl.startsWith('/api/media/proxy')) {
    const u = new URL(imageUrl, 'http://localhost');
    targetUrl = u.searchParams.get('url') || '';
    const rawKind = u.searchParams.get('kind') || '';
    if (rawKind === 'logo' || rawKind === 'banner') {
      kind = rawKind;
    }
  }

  if (!targetUrl) {
    throw new Error(`Brak poprawnego URL grafiki dla Klipu ${clipIndex}.`);
  }

  const proxied = await proxyMediaAsset(targetUrl, {
    format916: true,
    kind,
  });
  fs.writeFileSync(outPath, proxied.buffer);
  return outPath;
}

async function generateLowerThirdVignettePng(
  outPath: string,
  includeTopScrim = false,
): Promise<void> {
  const width = 1080;
  const height = 1920;
  const raw = Buffer.alloc(width * height * 4);
  const fadeStartY = Math.floor(height * 0.50);
  const topFadeEndY = Math.floor(height * 0.28);

  if (includeTopScrim) {
    for (let y = 0; y < topFadeEndY; y++) {
      const progress = 1 - y / topFadeEndY;
      const alpha = Math.min(255, Math.round(Math.pow(progress, 1.35) * 0.55 * 255));
      const rowStart = y * width * 4;
      for (let x = 0; x < width; x++) {
        const idx = rowStart + x * 4;
        raw[idx] = 6;
        raw[idx + 1] = 10;
        raw[idx + 2] = 16;
        raw[idx + 3] = alpha;
      }
    }
  }

  for (let y = fadeStartY; y < height; y++) {
    const progress = (y - fadeStartY) / (height - fadeStartY);
    const alpha = Math.min(255, Math.round(Math.pow(progress, 1.25) * 0.80 * 255));
    const rowStart = y * width * 4;
    for (let x = 0; x < width; x++) {
      const idx = rowStart + x * 4;
      raw[idx] = 6;
      raw[idx + 1] = 10;
      raw[idx + 2] = 16;
      raw[idx + 3] = alpha;
    }
  }

  await sharp(raw, {
    raw: { width, height, channels: 4 },
  })
    .png()
    .toFile(outPath);
}

export async function generateBrandCtaEndCardPng(
  outPath: string,
  ctaMode: CtaDecisionMode = 'category_or_calculator_card',
  hasMetricValue = true,
  offerImagePath?: string,
): Promise<void> {
  const isNeutral = ctaMode === 'neutral_cta';
  const strokeMain = isNeutral ? '#64748b' : ctaMode === 'product_card' ? '#34d399' : '#10b981';
  const cardBg = isNeutral ? '#0f172a' : '#0b161b';
  const badgeBg = isNeutral ? '#1e293b' : '#0e2d25';
  const btnFill = isNeutral ? '#1e293b' : 'url(#ctaBtn)';
  const btnStroke = isNeutral ? '#94a3b8' : '#6ee7b7';
  const metricSlot = hasMetricValue && !isNeutral
    ? `<rect x="214" y="788" width="600" height="74" rx="18" fill="#132a24" stroke="${strokeMain}" stroke-opacity="0.45" stroke-width="2"/>`
    : '';
  const chevronSvg = isNeutral
    ? ''
    : `<path d="M844 1034 L858 1046 L844 1058" fill="none" stroke="#ffffff" stroke-width="5.5" stroke-linecap="round" stroke-linejoin="round"/>`;

  const svg = `<svg width="1080" height="1920" viewBox="0 0 1080 1920" xmlns="http://www.w3.org/2000/svg">
    <defs>
      <linearGradient id="bg" x1="0" y1="0" x2="0.4" y2="1">
        <stop offset="0%" stop-color="#070d14"/>
        <stop offset="50%" stop-color="${isNeutral ? '#111827' : '#071c18'}"/>
        <stop offset="100%" stop-color="#060b10"/>
      </linearGradient>
      <radialGradient id="glow" cx="48%" cy="46%" r="52%">
        <stop offset="0%" stop-color="${strokeMain}" stop-opacity="${isNeutral ? '0.16' : '0.26'}"/>
        <stop offset="100%" stop-color="${strokeMain}" stop-opacity="0"/>
      </radialGradient>
      <linearGradient id="ctaBtn" x1="0" y1="0" x2="1" y2="0.6">
        <stop offset="0%" stop-color="#059669"/>
        <stop offset="100%" stop-color="#10b981"/>
      </linearGradient>
    </defs>
    <rect width="1080" height="1920" fill="url(#bg)"/>
    <rect width="1080" height="1920" fill="url(#glow)"/>
    <rect x="90" y="540" width="848" height="720" rx="36" fill="${cardBg}" fill-opacity="0.96" stroke="${strokeMain}" stroke-opacity="0.58" stroke-width="2.5"/>
    <rect x="284" y="582" width="460" height="52" rx="26" fill="${badgeBg}" stroke="${strokeMain}" stroke-opacity="0.5" stroke-width="1.5"/>
    ${metricSlot}
    <rect x="130" y="994" width="768" height="104" rx="22" fill="${btnFill}" stroke="${btnStroke}" stroke-opacity="0.7" stroke-width="2"/>
    ${chevronSvg}
  </svg>`;

  let card = sharp(Buffer.from(svg)).png();
  if (ctaMode === 'product_card' && offerImagePath) {
    try {
      const logo = await sharp(offerImagePath)
        .resize({ width: 120, height: 120, fit: 'contain', background: { r: 255, g: 255, b: 255, alpha: 1 } })
        .png()
        .toBuffer();
      card = card.composite([{ input: logo, left: 784, top: 572 }]);
    } catch {
      // A missing or incompatible logo must not block a text-only end card.
    }
  }
  await card.png().toFile(outPath);
}

async function createCtaEndCardSegment(params: {
  jobDir: string;
  stamp: number;
  durationSec: number;
  ctaMode?: CtaDecisionMode;
  hasMetricValue?: boolean;
  offerImagePath?: string;
  tempFilesToClean: string[];
}): Promise<string> {
  const bgPath = path.join(params.jobDir, `cta-bg-${params.stamp}.png`);
  const endCardVideoPath = path.join(params.jobDir, `cta-endcard-${params.stamp}.mp4`);
  params.tempFilesToClean.push(bgPath, endCardVideoPath);

  await generateBrandCtaEndCardPng(
    bgPath,
    params.ctaMode ?? 'category_or_calculator_card',
    params.hasMetricValue ?? true,
    params.offerImagePath,
  );
  const totalFrames = Math.max(30, Math.round(params.durationSec * 30));

  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-framerate',
      '30',
      '-loop',
      '1',
      '-t',
      params.durationSec.toFixed(3),
      '-i',
      bgPath,
      '-f',
      'lavfi',
      '-t',
      params.durationSec.toFixed(3),
      '-i',
      'anullsrc=r=48000:cl=stereo',
      '-filter_complex',
      `[0:v]scale=1120:1992,zoompan=z='1+0.035*min(1,on/${totalFrames})':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1080x1920:fps=30,setsar=1[vout];[1:a]aresample=48000,aformat=channel_layouts=stereo[aout]`,
      '-map',
      '[vout]',
      '-map',
      '[aout]',
      '-t',
      params.durationSec.toFixed(3),
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '19',
      '-threads',
      '1',
      '-filter_threads',
      '1',
      '-filter_complex_threads',
      '1',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      endCardVideoPath,
    ],
    { timeout: 60_000 },
  );

  return endCardVideoPath;
}

export const MIN_SHORT_DURATION_SEC = 17;
export const OPTIMAL_SHORT_DURATION_SEC = 20;
export const MAX_SHORT_DURATION_SEC = 28;

async function verifyRenderedVideoPostQa(params: {
  finalPath: string;
  finalProbe: ProbeResult;
  fileSizeBytes: number;
  usedVoiceover: boolean;
  allowSilentVideo?: boolean;
  bodyEndSec?: number;
  preQa: ReturnType<typeof evaluatePreRenderQa>;
}): Promise<VideoAssemblyQaReport> {
  const warnings = [...params.preQa.warnings];
  const errors = [...params.preQa.errors];

  const resolutionOk =
    params.finalProbe.width === 1080 && params.finalProbe.height === 1920;
  if (!resolutionOk) {
    errors.push(
      `Nieprawidłowa rozdzielczość wyjściowa (${params.finalProbe.width}×${params.finalProbe.height}, wymagane 1080×1920).`,
    );
  }

  const durationOk =
    params.finalProbe.durationSec >= MIN_SHORT_DURATION_SEC &&
    params.finalProbe.durationSec <= MAX_SHORT_DURATION_SEC &&
    params.fileSizeBytes > 10_000;
  if (!durationOk) {
    errors.push(
      `Czas trwania finalnego MP4 (${params.finalProbe.durationSec}s) wykracza poza wymagany zakres ${MIN_SHORT_DURATION_SEC}–${MAX_SHORT_DURATION_SEC} s (optymalnie ${OPTIMAL_SHORT_DURATION_SEC} s).`,
    );
  }

  const audioPresent = params.finalProbe.hasAudio;
  if (!audioPresent) {
    errors.push('Brak ścieżki audio w wyrenderowanym pliku MP4.');
  }

  const streamDeltaSec = Math.abs(
    params.finalProbe.videoDurationSec - params.finalProbe.audioDurationSec,
  );
  const audioVideoSynced = !audioPresent || streamDeltaSec <= 0.35;
  if (!audioVideoSynced) {
    warnings.push(
      `Różnica czasu między wideo (${params.finalProbe.videoDurationSec}s) a audio (${params.finalProbe.audioDurationSec}s).`,
    );
  }

  let audioLevelOk = Boolean(params.allowSilentVideo);
  if (audioPresent && !params.allowSilentVideo) {
    try {
      const { stderr } = await execFileAsync(
        'ffmpeg',
        ['-hide_banner', '-i', params.finalPath, '-af', 'volumedetect', '-f', 'null', '-'],
        { timeout: 45_000 },
      );
      const maxVolMatch = stderr.match(/max_volume:\s*(-?[0-9.]+)\s*dB/i);
      const maxVolDb = maxVolMatch ? Number(maxVolMatch[1]) : -100;
      audioLevelOk = Number.isFinite(maxVolDb) && maxVolDb > -45;
      if (!audioLevelOk) {
        errors.push(
          `Ścieżka audio wyrenderowanego MP4 jest wyciszona lub pusta (max_volume ${maxVolDb} dB).`,
        );
      } else {
        // Also ensure no scene in the spoken body (before EndCard) suffers multi-second silence
        const bodyLimit = params.bodyEndSec ?? params.finalProbe.videoDurationSec;
        const silenceGaps = await detectAudioSilenceGaps(params.finalPath, '-42dB', 2.0);
        const bodySilentGap = silenceGaps.find((gap) => {
          const clippedEnd = Math.min(gap.end, bodyLimit);
          return gap.start < bodyLimit - 0.4 && clippedEnd - gap.start >= 2.0;
        });
        if (bodySilentGap) {
          const clippedDur =
            Math.min(bodySilentGap.end, bodyLimit) - bodySilentGap.start;
          audioLevelOk = false;
          errors.push(
            `Wykryto długą przerwę ciszy w ścieżce lektora (${clippedDur.toFixed(1)}s od ${bodySilentGap.start.toFixed(1)}s). Montaż zablokowany, aby nie opublikować wyciszonej sceny.`,
          );
        }
      }
    } catch {
      audioLevelOk = false;
      errors.push('Nie udało się zweryfikować głośności ścieżki audio w MP4.');
    }
  }

  let noBlackFrames = true;
  let noFreezeFrames = true;
  try {
    const { stderr } = await execFileAsync(
      'ffmpeg',
      [
        '-hide_banner',
        '-i',
        params.finalPath,
        '-vf',
        'blackdetect=d=0.6:pix_th=0.08,freezedetect=n=-45dB:d=1.6',
        '-f',
        'null',
        '-',
      ],
      { timeout: 45_000 },
    );
    const blackMatches = stderr.match(/black_duration:\s*([0-9.]+)/g) ?? [];
    if (blackMatches.length > 0) {
      noBlackFrames = false;
      errors.push(
        `Wykryto puste/czarne klatki w wyrenderowanym pliku (${blackMatches[0]}).`,
      );
    }

    const bodyLimit = params.bodyEndSec ?? params.finalProbe.videoDurationSec;
    const freezeStarts = [...stderr.matchAll(/freeze_start:\s*([0-9.]+)/g)].map((m) =>
      Number(m[1]),
    );
    const freezeDurs = [...stderr.matchAll(/freeze_duration:\s*([0-9.]+)/g)].map((m) =>
      Number(m[1]),
    );
    for (let idx = 0; idx < freezeDurs.length; idx++) {
      const fStart = freezeStarts[idx] ?? 0;
      const fDur = freezeDurs[idx] ?? 0;
      if (fStart < bodyLimit - 0.15 && fDur >= 1.6) {
        noFreezeFrames = false;
        warnings.push(
          `Wykryto zatrzymanie ruchu obrazu (${fDur.toFixed(1)}s od ${fStart.toFixed(1)}s).`,
        );
        break;
      }
    }
  } catch {
    warnings.push('Nie udało się przeprowadzić pełnej detekcji czarnych klatek lub zastoju ruchu.');
  }

  const status =
    errors.length > 0 ? 'blocked' : warnings.length > 0 ? 'review' : 'pass';

  return {
    status,
    warnings,
    errors,
    checks: {
      resolutionOk,
      durationOk,
      audioPresent,
      audioLevelOk,
      noBlackFrames,
      noDuplicateSentences: params.preQa.noDuplicateSentences,
      wordBudgetOk: params.preQa.wordBudgetOk,
      audioVideoSynced,
      noFreezeFrames,
    },
    checkedAt: new Date().toISOString(),
  };
}

export interface RenderClipSpec {
  index: number;
  role?: StockSceneRole;
  dataOrigin?: SceneDataOrigin;
  sceneRole?: EditorialSceneRole;
  factIds?: string[];
  offerId?: string;
  calculationId?: string;
  protectedFactNumbers?: string[];
  protectedConditionSummary?: string;
  sourceType: 'uploaded_video' | 'image_fallback';
  clipFilename?: string;
  imageUrl?: string;
  targetDurationSec?: number;
  fallbackDurationSec?: number;
  sourceStartOffsetSec?: number;
  onScreenText: string;
  voiceoverPl?: string;
  sourceLabel?: string;
  stockSearchQueries?: {
    specific?: string;
    metaphor?: string;
    broad?: string;
    polishQuery?: string;
  };
  visualCriteriaPl?: string;
  ttsFilename?: string;
  keepOriginalAudio: boolean;
}

export function runPreRenderShortGate(params: {
  jobDir: string;
  clips: RenderClipSpec[];
  clipDurationsSec: number[];
  hasEndCard: boolean;
  ctaMode: CtaDecisionMode;
  ctaDomainText: string;
  offerDecisionSnapshot?: OfferDecisionSnapshot;
  structuredOffer?: StructuredOfferSnapshot | null;
  newsFacts?: NewsFactItem[];
}): { planPath: string; output: string } {
  const gateScriptPath = path.resolve(process.cwd(), 'scripts', 'gate-short.mjs');
  const planPath = path.join(params.jobDir, 'gate-short-plan.json');
  const ordered = params.clips;
  const totalBodySec = params.clipDurationsSec.reduce((sum, d) => sum + Math.max(0, d), 0);
  const endCardReserveSec = params.hasEndCard
    ? Math.max(0, Math.min(2.2, MAX_SHORT_DURATION_SEC - 0.25 - totalBodySec))
    : 0;

  const firstClip = ordered[0];
  const lastClip = ordered[ordered.length - 1];
  const activeOfferId =
    params.offerDecisionSnapshot?.offerId ?? params.structuredOffer?.offer_id ?? null;
  const activeOfferSummary =
    activeOfferId || params.structuredOffer
      ? {
          id: activeOfferId,
          provider: params.structuredOffer?.provider ?? undefined,
          title:
            params.offerDecisionSnapshot?.displayLabel ??
            params.structuredOffer?.provider ??
            undefined,
        }
      : null;
  const planPayload = {
    hook: (firstClip?.voiceoverPl || firstClip?.onScreenText || '').trim(),
    ctaMode: params.ctaMode,
    cta:
      params.ctaMode === 'neutral_cta'
        ? lastClip?.sourceLabel || params.ctaDomainText || 'Źródło: Bankier.pl'
        : params.offerDecisionSnapshot?.canonicalUrl ||
          params.ctaDomainText ||
          'raport-finansowy24.pl',
    ...(activeOfferId ? { offerId: activeOfferId } : {}),
    ...(activeOfferSummary ? { activeOffer: activeOfferSummary } : {}),
    ...(params.offerDecisionSnapshot ? { offerDecisionSnapshot: params.offerDecisionSnapshot } : {}),
    ...(params.structuredOffer ? { structuredOffer: params.structuredOffer } : {}),
    facts: Array.isArray(params.newsFacts) ? params.newsFacts : [],
    scenes: ordered.map((clip, idx) => {
      const baseDur = Math.max(0, Number(params.clipDurationsSec[idx] ?? clip.targetDurationSec ?? 0));
      const isLast = idx === ordered.length - 1;
      const effectiveDur = Number((baseDur + (isLast ? endCardReserveSec : 0)).toFixed(2));
      return {
        index: clip.index,
        role: clip.role || (idx === 0 ? 'hook' : isLast ? 'payoff_cta' : 'fact'),
        duration: effectiveDur,
        voiceoverPl: (clip.voiceoverPl || '').trim(),
        onScreenText: (clip.onScreenText || '').trim(),
        ...(clip.sceneRole ? { sceneRole: clip.sceneRole } : {}),
        ...(clip.dataOrigin ? { dataOrigin: clip.dataOrigin } : {}),
        ...(clip.offerId ? { offerId: clip.offerId } : {}),
        ...(clip.stockSearchQueries ? { stockSearchQueries: clip.stockSearchQueries } : {}),
        ...(clip.visualCriteriaPl ? { visualCriteriaPl: clip.visualCriteriaPl } : {}),
      };
    }),
  };

  fs.mkdirSync(params.jobDir, { recursive: true });
  fs.writeFileSync(planPath, JSON.stringify(planPayload, null, 2), 'utf-8');

  if (!fs.existsSync(gateScriptPath)) {
    throw new Error('QA_BLOCKED: Brak skryptu bramki scripts/gate-short.mjs przed renderowaniem FFmpeg.');
  }

  try {
    const stdout = execFileSync(process.execPath, [gateScriptPath, planPath], {
      encoding: 'utf-8',
      timeout: 15_000,
    });
    return { planPath, output: String(stdout || '').trim() };
  } catch (err) {
    const execErr = err as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    const stdout = execErr.stdout ? String(execErr.stdout).trim() : '';
    const stderr = execErr.stderr ? String(execErr.stderr).trim() : '';
    const details = [stdout, stderr].filter(Boolean).join(' | ') || execErr.message || 'FAIL';
    throw new Error(`QA_BLOCKED: Bramka gate-short.mjs zablokowała render FFmpeg: ${details}`);
  }
}

export function runPostRenderVerifyMp4(params: {
  finalPath: string;
  jobDir: string;
}): { output: string } {
  const verifyScriptPath = path.resolve(process.cwd(), 'scripts', 'verify-mp4.mjs');
  if (!fs.existsSync(verifyScriptPath)) {
    throw new Error('QA_BLOCKED: Brak skryptu bramki scripts/verify-mp4.mjs po renderowaniu FFmpeg.');
  }

  try {
    const stdout = execFileSync(process.execPath, [verifyScriptPath, params.finalPath], {
      encoding: 'utf-8',
      timeout: 45_000,
    });
    return { output: String(stdout || '').trim() };
  } catch (err) {
    const execErr = err as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
    const stdout = execErr.stdout ? String(execErr.stdout).trim() : '';
    const stderr = execErr.stderr ? String(execErr.stderr).trim() : '';
    const details = [stdout, stderr].filter(Boolean).join(' | ') || execErr.message || 'FAIL';

    const quarantineDir = path.join(params.jobDir, 'quarantine');
    let quarantineLocation = quarantineDir;
    try {
      if (fs.existsSync(params.finalPath)) {
        fs.mkdirSync(quarantineDir, { recursive: true });
        quarantineLocation = path.join(quarantineDir, path.basename(params.finalPath));
        fs.renameSync(params.finalPath, quarantineLocation);
      }
    } catch {
      try {
        if (fs.existsSync(params.finalPath)) {
          fs.copyFileSync(params.finalPath, quarantineLocation);
          fs.unlinkSync(params.finalPath);
        }
      } catch {
        // leave error thrown below to block export
      }
    }
    throw new Error(
      `QA_BLOCKED: Bramka verify-mp4.mjs odrzuciła plik MP4 (przeniesiono do kwarantanny: ${quarantineLocation}): ${details}`,
    );
  }
}

export function splitTextForVisualBeats(rawText: string, beatCount: number): string[] {
  // Normalize domain & spoken numbers FIRST so multi-word domains ("raport finansowy dwadzieścia cztery kropka pl")
  // and glued numeric units ("30\u00A0tys.\u00A0zł") are never torn apart across visual beats.
  const normalizedDisplay = normalizeVoiceoverForKaraokeDisplay(rawText)
    .replace(/[ \t\r\n]+/g, ' ')
    .trim();
  if (!normalizedDisplay) return [];
  const words = normalizedDisplay.split(/ +/).filter(Boolean);
  if (beatCount <= 1 || words.length <= 1) return [normalizedDisplay];
  const result: string[] = [];
  let cursor = 0;
  for (let beat = 0; beat < beatCount; beat++) {
    const remainingWords = words.length - cursor;
    const remainingBeats = beatCount - beat;
    if (remainingWords <= 0) break;
    let take = Math.max(1, Math.ceil(remainingWords / remainingBeats));
    // Avoid stranding short Polish prepositions/conjunctions at the end of a beat
    if (
      remainingBeats > 1 &&
      take >= 2 &&
      cursor + take < words.length &&
      /^(?:na|w|we|z|ze|do|od|po|pod|nad|dla|za|o|u|i|a|lub)$/i.test(words[cursor + take - 1])
    ) {
      take -= 1;
    }
    result.push(words.slice(cursor, cursor + take).join(' '));
    cursor += take;
  }
  return result.filter(Boolean);
}

async function splitNormalizedSegmentIntoBeats(params: {
  inputPath: string;
  jobDir: string;
  clipIndex: number;
  stamp: number;
  durationSec: number;
  editingProfile?: 'dynamic_finance_short' | 'standard';
  isOpeningWindow?: boolean;
  tempFilesToClean?: string[];
}): Promise<string[]> {
  const {
    inputPath,
    jobDir,
    clipIndex,
    stamp,
    durationSec,
    editingProfile,
    isOpeningWindow,
    tempFilesToClean,
  } = params;
  const isDynamic = (editingProfile ?? 'dynamic_finance_short') === 'dynamic_finance_short';
  const minSplitDur = isDynamic && isOpeningWindow ? 1.85 : 2.5;
  if (durationSec <= minSplitDur) return [inputPath];

  const beatCount =
    isDynamic && isOpeningWindow
      ? durationSec >= 3.4
        ? 3
        : 2
      : Math.max(2, Math.round(durationSec / 2.2));
  const beatDuration = durationSec / beatCount;
  const beatFiles: string[] = [];

  for (let beatIdx = 0; beatIdx < beatCount; beatIdx++) {
    const startSec = beatIdx * beatDuration;
    const endSec = beatIdx === beatCount - 1 ? durationSec : (beatIdx + 1) * beatDuration;
    if (endSec - startSec < 0.45) continue;

    const beatOut = path.join(
      jobDir,
      `dynamic-beat-${clipIndex}-${stamp}-${String(beatIdx).padStart(2, '0')}.mp4`,
    );
    // Register before invoking ffmpeg so partial files are always cleaned on error/ENOSPC.
    tempFilesToClean?.push(beatOut);
    // Odd micro-beats get a crisp 1.12x punch zoom-crop so opening cuts genuinely shift framing
    const punchFilter =
      beatIdx % 2 === 1
        ? `trim=start=${startSec.toFixed(3)}:end=${endSec.toFixed(3)},setpts=PTS-STARTPTS,crop=iw/1.12:ih/1.12:(iw-iw/1.12)/2:(ih-ih/1.12)*0.46,scale=1080:1920:flags=lanczos,setsar=1`
        : `trim=start=${startSec.toFixed(3)}:end=${endSec.toFixed(3)},setpts=PTS-STARTPTS,setsar=1`;

    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        inputPath,
        '-filter_complex',
        `[0:v]${punchFilter}[vout];[0:a]atrim=start=${startSec.toFixed(3)}:end=${endSec.toFixed(3)},asetpts=PTS-STARTPTS[aout]`,
        '-map',
        '[vout]',
        '-map',
        '[aout]',
        '-c:v',
        'libx264',
        '-preset',
        'superfast',
        '-crf',
        '23',
        '-threads',
        '1',
        '-filter_threads',
        '1',
        '-filter_complex_threads',
        '1',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        beatOut,
      ],
      { timeout: 120_000 },
    );
    beatFiles.push(beatOut);
  }

  if (beatFiles.length > 1) return beatFiles;
  for (const created of beatFiles) {
    try {
      fs.rmSync(created, { force: true });
    } catch {
      // Final cleanup remains the fallback.
    }
  }
  return [inputPath];
}

export async function renderFinalShortVideo(params: {
  jobId: string;
  clips: RenderClipSpec[];
  burnCaptions: boolean;
  captionMode?: CaptionRenderMode;
  captionStyle?: CaptionStyle;
  showCtaBannerOnClip3: boolean;
  ctaDomainText?: string;
  strictQa?: boolean;
  requireVoiceover?: boolean;
  allowSilentVideo?: boolean;
  editingProfile?: 'dynamic_finance_short' | 'standard';
  hookFormula?: HookFormula | CanonicalHookFormula;
  videoFormat?: VideoFormat | CanonicalVideoFormat;
  triggersUsed?: string[];
  offerDecisionSnapshot?: OfferDecisionSnapshot;
  schemaVersion?: GeneratedScript['schemaVersion'];
  newsFacts?: NewsFactItem[];
  structuredOffer?: StructuredOfferSnapshot | null;
  offerRelevance?: OfferRelevanceAssessment;
  calculation?: FinancialCalculation | null;
  matchedOffer?: MatchedOfferResult | null;
  socialMeta?: GeneratedScript['socialMeta'];
}): Promise<AssembledVideoResult> {
  cleanupExpiredAssemblyJobs();
  const jobId = sanitizeJobId(params.jobId);
  const jobDir = getJobDir(jobId);
  const editingProfile = params.editingProfile ?? 'dynamic_finance_short';
  const snapshot = params.offerDecisionSnapshot
    ? validateEndCardReadability(params.offerDecisionSnapshot).sanitized
    : undefined;
  const ctaMode: CtaDecisionMode = snapshot?.ctaMode ?? 'category_or_calculator_card';

  const orderedClips = [...params.clips].sort((a, b) => a.index - b.index);
  if (orderedClips.length === 0) {
    throw new Error('Brak scen wideo lub grafik 9:16 do zmontowania filmu.');
  }

  const captionMode: CaptionRenderMode =
    params.captionMode &&
    ['headline_plus_karaoke', 'karaoke_voiceover', 'on_screen_only'].includes(
      params.captionMode,
    )
      ? params.captionMode
      : 'karaoke_voiceover';

  const normalizedClipsWithAudio: RenderClipSpec[] = orderedClips.map((clip) => {
    const resolvedExplicit = clip.ttsFilename
      ? resolveJobFilePath(jobId, clip.ttsFilename)
      : null;
    if (resolvedExplicit) {
      return clip;
    }
    const fallbackFilename = resolveFallbackTtsClipFilename(jobId, clip.index);
    return fallbackFilename ? { ...clip, ttsFilename: fallbackFilename } : clip;
  });

  const hasAnyResolvableAudioInput = normalizedClipsWithAudio.some((clip) => {
    if (clip.keepOriginalAudio) return true;
    if (!clip.ttsFilename) return false;
    return Boolean(resolveJobFilePath(jobId, clip.ttsFilename));
  });

  if (params.requireVoiceover !== false && !params.allowSilentVideo && !hasAnyResolvableAudioInput) {
    throw new Error(
      'QA_BLOCKED: Brak ścieżki audio lektora PL (TTS). Montaż został zablokowany, aby nie utworzyć niemego pliku MP4.',
    );
  }

  orderedClips.splice(0, orderedClips.length, ...normalizedClipsWithAudio);

  const preQa = evaluatePreRenderQa({
    clips: orderedClips,
    hookFormula: params.hookFormula,
    videoFormat: params.videoFormat,
    triggersUsed: params.triggersUsed,
    ctaMode,
    schemaVersion: params.schemaVersion,
    newsFacts: params.newsFacts,
    structuredOffer: params.structuredOffer,
    offerRelevance: params.offerRelevance,
    calculation: params.calculation,
    matchedOffer: params.matchedOffer,
    offerDecisionSnapshot: snapshot,
    socialMeta: params.socialMeta,
  });
  if (preQa.status === 'blocked' || (params.strictQa && preQa.status !== 'pass')) {
    const reasons = [...preQa.errors, ...preQa.warnings].join(' ');
    throw new Error(`QA_BLOCKED: ${reasons || 'Skrypt nie przeszedł kontroli jakości przed montażem.'}`);
  }

  await verifyOfferFreshnessForPreRenderGate({
    snapshot,
    structuredOffer: params.structuredOffer,
    offerRelevance: params.offerRelevance,
  });

  const ctaDomainText = (
    (snapshot?.ctaMode === 'neutral_cta' ? 'Źródło: Bankier.pl' : snapshot?.canonicalUrl || params.ctaDomainText) ||
    'raport-finansowy24.pl'
  )
    .replace(/^https?:\/\//i, '')
    .trim();
  const hasEndCard = Boolean(params.showCtaBannerOnClip3 && ctaDomainText);

  const stamp = Date.now();
  const tempFilesToClean: string[] = [];
  const normalizedSegments: Array<{
    filePath: string;
    durationSec: number;
    clipIndex: number;
    speechOffsetStart: number;
    speechOffsetEnd: number;
    karaokeText: string;
    headlineText?: string;
    sourceLabel?: string;
    isCtaScene?: boolean;
  }> = [];

  let usedVoiceover = false;

  // Pre-inspect TTS durations & trim dead silence padding so long scripts can fit strictly inside 17–28s
  interface ClipAudioPrep {
    ttsPath: string | null;
    rawTtsDur: number;
    trimStartSec: number;
    trimEndSec: number;
    trimmedTtsDur: number;
    preRollMs: number;
    tailPadSec: number;
    baseSegDur: number;
  }

  const clipPreps: ClipAudioPrep[] = [];
  for (let idx = 0; idx < orderedClips.length; idx++) {
    const clip = orderedClips[idx];
    const ttsPath = clip.ttsFilename
      ? resolveJobFilePath(jobId, clip.ttsFilename)
      : null;
    const rawTtsDur = ttsPath ? (await probeMediaFile(ttsPath)).durationSec : 0;

    let trimStartSec = 0;
    let trimEndSec = rawTtsDur;
    if (ttsPath) {
      if (!params.allowSilentVideo) {
        const clipVolDb = await getAudioMaxVolumeDb(ttsPath);
        if (!Number.isFinite(clipVolDb) || clipVolDb <= -42) {
          throw new Error(
            `QA_BLOCKED: Ścieżka lektora dla Sceny ${clip.index} (${clip.ttsFilename}) jest wyciszona (${clipVolDb} dB). Odśwież lektora i spróbuj ponownie.`,
          );
        }
      }
      usedVoiceover = true;

      if (rawTtsDur > 0.65) {
        try {
          const gaps = await detectAudioSilenceGaps(ttsPath, '-38dB', 0.08);
          const leading = gaps.find((g) => g.start <= 0.08 && g.end < rawTtsDur * 0.35);
          const trailing = [...gaps]
            .reverse()
            .find((g) => g.end >= rawTtsDur - 0.1 && g.start > rawTtsDur * 0.45);
          const candStart = leading ? Math.max(0, leading.end - 0.04) : 0;
          const candEnd = trailing
            ? Math.min(rawTtsDur, trailing.start + 0.06)
            : rawTtsDur;
          if (candEnd - candStart >= 0.45) {
            trimStartSec = candStart;
            trimEndSec = candEnd;
          }
        } catch {
          // Keep untrimmed bounds on detection error
        }
      }
    }

    const trimmedTtsDur = Math.max(0, trimEndSec - trimStartSec);
    const preRollMs = idx > 0 && ttsPath ? 90 : 0;
    const preRollSec = preRollMs / 1000;
    const tailPadSec = ttsPath ? 0.16 : 0;
    const fallbackDur = clip.targetDurationSec ?? clip.fallbackDurationSec ?? 3.5;

    const baseSegDur =
      clip.sourceType === 'uploaded_video'
        ? ttsPath && trimmedTtsDur > 0
          ? Math.max(1.8, preRollSec + trimmedTtsDur + tailPadSec)
          : Math.max(2.0, fallbackDur)
        : Math.max(
            fallbackDur,
            ttsPath && trimmedTtsDur > 0 ? preRollSec + trimmedTtsDur + tailPadSec : 0,
          );

    clipPreps.push({
      ttsPath,
      rawTtsDur,
      trimStartSec,
      trimEndSec,
      trimmedTtsDur,
      preRollMs,
      tailPadSec,
      baseSegDur,
    });
  }

  const calcJoinedBodyDur = (preps: ClipAudioPrep[]): number => {
    let dur = preps[0]?.baseSegDur ?? 0;
    for (let i = 1; i < preps.length; i++) {
      const safeTrans = Math.min(
        0.12,
        Math.max(0.06, Math.min(dur, preps[i].baseSegDur) * 0.22),
      );
      dur = Math.max(0.1, dur - safeTrans) + preps[i].baseSegDur;
    }
    return dur;
  };

  let rawBodyDur = calcJoinedBodyDur(clipPreps);

  const minEndCardReserve = hasEndCard ? 1.35 : 0;
  const maxBodyCap = MAX_SHORT_DURATION_SEC - 0.25 - minEndCardReserve;
  let audioTempo = 1.0;

  if (rawBodyDur > maxBodyCap && usedVoiceover) {
    // Step 1: Compress inter-scene pre-roll / tail silence pads before touching audio speed
    for (let idx = 0; idx < clipPreps.length; idx++) {
      const prep = clipPreps[idx];
      if (!prep.ttsPath) continue;
      prep.preRollMs = 0;
      prep.tailPadSec = 0.02;
      const preRollSec = 0;
      prep.baseSegDur =
        prep.trimmedTtsDur > 0
          ? Math.max(1.35, preRollSec + prep.trimmedTtsDur + prep.tailPadSec)
          : prep.baseSegDur;
    }
    rawBodyDur = calcJoinedBodyDur(clipPreps);
  }

  if (rawBodyDur > maxBodyCap && usedVoiceover) {
    const totalSpokenRaw = clipPreps.reduce((sum, p) => sum + p.trimmedTtsDur, 0);
    const fixedOverhead = Math.max(0, rawBodyDur - totalSpokenRaw);
    const availableSpokenBudget = Math.max(6.0, maxBodyCap - fixedOverhead);
    const neededTempo = totalSpokenRaw > availableSpokenBudget ? totalSpokenRaw / availableSpokenBudget : 1.0;
    const maxSafeRescueTempo = 1.22;

    if (neededTempo > 1.0) {
      audioTempo = Math.min(maxSafeRescueTempo, neededTempo);
      console.info(
        `[Video QA] Ochrona płatnego audio przy montażu: tempo ${audioTempo.toFixed(3)}x (${rawBodyDur.toFixed(2)}s -> <=${maxBodyCap.toFixed(2)}s).`,
      );
    }
  }

  // Hard pre-FFmpeg gate (throws QA_BLOCKED instead of process.exit(1) so the Express server stays alive).
  runPreRenderShortGate({
    jobDir,
    clips: orderedClips,
    clipDurationsSec: clipPreps.map((prep) =>
      audioTempo > 1.01
        ? Math.max(1.35, prep.preRollMs / 1000 + prep.trimmedTtsDur / audioTempo + prep.tailPadSec)
        : prep.baseSegDur,
    ),
    hasEndCard,
    ctaMode,
    ctaDomainText,
    offerDecisionSnapshot: snapshot,
    structuredOffer: params.structuredOffer,
    newsFacts: params.newsFacts,
  });

  try {
    for (let idx = 0; idx < orderedClips.length; idx++) {
      const clip = orderedClips[idx];
      const prep = clipPreps[idx];
      const { ttsPath, rawTtsDur, trimStartSec, trimEndSec, trimmedTtsDur, preRollMs, tailPadSec } = prep;
      const preRollSec = preRollMs / 1000;
      const effectiveTtsDur = audioTempo > 1.01 ? trimmedTtsDur / audioTempo : trimmedTtsDur;
      const normOutPath = path.join(jobDir, `norm-clip-${clip.index}-${stamp}.mp4`);
      tempFilesToClean.push(normOutPath);

      const needsTrim =
        ttsPath !== null && (trimStartSec > 0.02 || trimEndSec < rawTtsDur - 0.02);
      const atrimAudioPart = needsTrim
        ? `atrim=start=${trimStartSec.toFixed(3)}:end=${trimEndSec.toFixed(3)},asetpts=PTS-STARTPTS,`
        : '';
      const tempoAudioPart =
        audioTempo > 1.01 ? `atempo=${audioTempo.toFixed(4)},asetpts=PTS-STARTPTS,` : '';
      const delayChain = preRollMs > 0 ? `adelay=${preRollMs}|${preRollMs},` : '';

      if (clip.sourceType === 'uploaded_video') {
        if (!clip.clipFilename) {
          throw new Error(`Brak pliku wideo dla Sceny ${clip.index}.`);
        }
        const videoPath = resolveJobFilePath(jobId, clip.clipFilename);
        if (!videoPath) {
          throw new Error(`Nie znaleziono pliku wideo dla Sceny ${clip.index}.`);
        }

        const vProbe = await probeMediaFile(videoPath);
        const baseDur = vProbe.durationSec > 0 ? vProbe.durationSec : 5;
        const neededVoiceDur =
          effectiveTtsDur > 0
            ? Math.max(1.6, preRollSec + effectiveTtsDur + tailPadSec)
            : Math.max(2.0, clip.targetDurationSec ?? clip.fallbackDurationSec ?? 3.5);
        const targetDur = neededVoiceDur;

        const args: string[] = ['-y'];
        const filters: string[] = [];
        const punchScale = clip.index % 2 === 0 ? 1.06 : 1.035;
        const punchWidth = Math.round(1080 * punchScale);
        const punchHeight = Math.round(1920 * punchScale);
        const videoFilterSteps: string[] = [
          `scale=${punchWidth}:${punchHeight}:force_original_aspect_ratio=increase,crop=1080:1920:x='(in_w-out_w)/2+18*sin(2*PI*t/${targetDur.toFixed(3)})':y='(in_h-out_h)/2+12*cos(2*PI*t/${targetDur.toFixed(3)})',fps=30,setsar=1`,
        ];

        if (baseDur >= targetDur) {
          const headroom = baseDur - targetDur;
          const startOffset =
            typeof clip.sourceStartOffsetSec === 'number' && clip.sourceStartOffsetSec >= 0
              ? Math.min(headroom, clip.sourceStartOffsetSec)
              : headroom > 1.2
              ? Math.min(0.65, headroom * 0.3)
              : 0;
          if (startOffset > 0.05) {
            args.push('-ss', startOffset.toFixed(3));
          }
          args.push('-i', videoPath);
        } else {
          const slowFactor = Math.min(1.2, targetDur / baseDur);
          if (targetDur <= baseDur * 1.2 + 0.05) {
            args.push('-i', videoPath);
            if (slowFactor > 1.01) {
              videoFilterSteps.push(`setpts=${slowFactor.toFixed(4)}*PTS,fps=30`);
            }
          } else {
            args.push('-stream_loop', '-1', '-i', videoPath);
          }
        }

        filters.push(`[0:v]${videoFilterSteps.join(',')}[vout]`);

        if (ttsPath) {
          args.push('-i', ttsPath);
          if (clip.keepOriginalAudio && vProbe.hasAudio) {
            filters.push(
              `[0:a]aresample=48000,aformat=channel_layouts=stereo,volume=0.15,apad=whole_dur=${targetDur.toFixed(
                3,
              )}[bga]`,
            );
            filters.push(
              `[1:a]${atrimAudioPart}${tempoAudioPart}${delayChain}aresample=48000,aformat=channel_layouts=stereo,volume=1.0,apad=whole_dur=${targetDur.toFixed(
                3,
              )}[voa]`,
            );
            filters.push('[bga][voa]amix=inputs=2:duration=first:normalize=0[aout]');
          } else {
            filters.push(
              `[1:a]${atrimAudioPart}${tempoAudioPart}${delayChain}aresample=48000,aformat=channel_layouts=stereo,volume=1.0,apad=whole_dur=${targetDur.toFixed(
                3,
              )}[aout]`,
            );
          }
        } else if (clip.keepOriginalAudio && vProbe.hasAudio) {
          filters.push(
            `[0:a]aresample=48000,aformat=channel_layouts=stereo,apad=whole_dur=${targetDur.toFixed(
              3,
            )}[aout]`,
          );
        } else {
          args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
          filters.push('[1:a]anull[aout]');
        }

        args.push(
          '-filter_complex',
          filters.join(';'),
          '-map',
          '[vout]',
          '-map',
          '[aout]',
          '-t',
          targetDur.toFixed(3),
          '-c:v',
          'libx264',
          '-preset',
          'superfast',
          '-crf',
          '22',
          '-threads',
          '1',
          '-filter_threads',
          '1',
          '-filter_complex_threads',
          '1',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          normOutPath,
        );

        await execFileAsync('ffmpeg', args, { timeout: 120_000 });
      } else {
        if (!clip.imageUrl) {
          throw new Error(`Wybierz grafikę 9:16 dla Sceny ${clip.index}.`);
        }
        const imagePath = await resolveImageFallbackToFile(
          jobDir,
          clip.index,
          clip.imageUrl,
        );
        tempFilesToClean.push(imagePath);
        const defaultDur = clip.targetDurationSec ?? clip.fallbackDurationSec ?? 3.5;
        const targetDur =
          effectiveTtsDur > 0
            ? audioTempo > 1.01
              ? Math.max(1.6, preRollSec + effectiveTtsDur + tailPadSec)
              : Math.max(defaultDur, preRollSec + effectiveTtsDur + tailPadSec)
            : defaultDur;
        const totalFrames = Math.max(30, Math.round(targetDur * 30));

        const args: string[] = [
          '-y',
          '-framerate',
          '30',
          '-loop',
          '1',
          '-t',
          targetDur.toFixed(3),
          '-i',
          imagePath,
        ];
        const filters: string[] = [
          `[0:v]scale=1200:2134:force_original_aspect_ratio=increase,crop=1080:1920,zoompan=z='1+0.075*min(1,on/${totalFrames})':d=1:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1080x1920:fps=30,setsar=1[vout]`,
        ];

        if (ttsPath) {
          args.push('-i', ttsPath);
          filters.push(
            `[1:a]${atrimAudioPart}${tempoAudioPart}${delayChain}aresample=48000,aformat=channel_layouts=stereo,volume=1.0,apad=whole_dur=${targetDur.toFixed(
              3,
            )}[aout]`,
          );
        } else {
          args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
          filters.push('[1:a]anull[aout]');
        }

        args.push(
          '-filter_complex',
          filters.join(';'),
          '-map',
          '[vout]',
          '-map',
          '[aout]',
          '-t',
          targetDur.toFixed(3),
          '-c:v',
          'libx264',
          '-preset',
          'superfast',
          '-crf',
          '22',
          '-threads',
          '1',
          '-filter_threads',
          '1',
          '-filter_complex_threads',
          '1',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '192k',
          normOutPath,
        );

        await execFileAsync('ffmpeg', args, { timeout: 120_000 });
      }

      const normProbe = await probeMediaFile(normOutPath);
      const segDur =
        normProbe.videoDurationSec > 0
          ? normProbe.videoDurationSec
          : normProbe.durationSec > 0
          ? normProbe.durationSec
          : 6;

      const resolvedKaraokeText =
        captionMode === 'on_screen_only'
          ? (clip.onScreenText || clip.voiceoverPl || '').trim()
          : (clip.voiceoverPl || clip.onScreenText || '').trim();
      // Muted-start retention: Scene 1 ALWAYS shows high-contrast opening hook headline from t=0.0s (unless on_screen_only already renders onScreenText)
      const isHookScene = idx === 0 || clip.index === 1;
      const isLastCtaScene = idx === orderedClips.length - 1;
      const resolvedHeadlineText =
        captionMode === 'headline_plus_karaoke'
          ? (clip.onScreenText || '').trim()
          : '';

      const beatPaths =
        editingProfile === 'dynamic_finance_short'
          ? await splitNormalizedSegmentIntoBeats({
              inputPath: normOutPath,
              jobDir,
              clipIndex: clip.index,
              stamp,
              durationSec: segDur,
              editingProfile,
              isOpeningWindow: isHookScene,
              tempFilesToClean,
            })
          : [normOutPath];
      if (!beatPaths.includes(normOutPath)) {
        try {
          fs.rmSync(normOutPath, { force: true });
        } catch {
          // Final cleanup remains the fallback if immediate removal fails.
        }
      }
      const beatTexts = splitTextForVisualBeats(resolvedKaraokeText, beatPaths.length);

      for (let beatIdx = 0; beatIdx < beatPaths.length; beatIdx++) {
        const beatProbe = await probeMediaFile(beatPaths[beatIdx]);
        const beatDur = beatProbe.videoDurationSec > 0 ? beatProbe.videoDurationSec : segDur / beatPaths.length;
        normalizedSegments.push({
          filePath: beatPaths[beatIdx],
          durationSec: beatDur,
          clipIndex: clip.index,
          speechOffsetStart: Math.min(0.04, beatDur * 0.02),
          speechOffsetEnd: Math.max(0.25, beatDur - 0.06),
          karaokeText: beatTexts[beatIdx] || resolvedKaraokeText,
          headlineText: beatIdx === 0 ? resolvedHeadlineText || undefined : undefined,
          sourceLabel: beatIdx === 0 ? clip.sourceLabel || undefined : undefined,
          isCtaScene: isLastCtaScene && Boolean(params.showCtaBannerOnClip3),
        });
      }
    }

    // Compute spoken body total duration to keep EndCard adaptive near 20s optimal and strictly within 17–28s
    let estimatedBodyDur = normalizedSegments[0]?.durationSec ?? 0;
    for (let i = 1; i < normalizedSegments.length; i++) {
      const safeTrans = Math.min(
        0.12,
        Math.max(0.06, Math.min(estimatedBodyDur, normalizedSegments[i].durationSec) * 0.22),
      );
      estimatedBodyDur = Math.max(0.1, estimatedBodyDur - safeTrans) + normalizedSegments[i].durationSec;
    }

    const variant3Timing = computeVariant3Timings(estimatedBodyDur, ctaMode);
    let endCardDurationSec = variant3Timing.endCardDurationSec;
    if (hasEndCard) {
      const approxWithPlan = estimatedBodyDur - 0.18 + endCardDurationSec;
      if (approxWithPlan < MIN_SHORT_DURATION_SEC) {
        endCardDurationSec = Number(
          Math.min(5.0, Math.max(endCardDurationSec, MIN_SHORT_DURATION_SEC + 0.25 - (estimatedBodyDur - 0.18))).toFixed(2),
        );
      } else if (approxWithPlan > MAX_SHORT_DURATION_SEC - 0.15) {
        endCardDurationSec = Number(
          Math.max(1.25, MAX_SHORT_DURATION_SEC - 0.25 - (estimatedBodyDur - 0.18)).toFixed(2),
        );
      }
    }
    let endCardActualDur = endCardDurationSec;
    let endCardFilePath: string | null = null;
    if (hasEndCard) {
      let offerImagePath: string | undefined;
      if (ctaMode === 'product_card' && snapshot?.offerId && snapshot.logoUrl) {
        try {
          offerImagePath = await resolveOfferLogoToCache({
            offerId: snapshot.offerId,
            sourceVersion: snapshot.sourceVersion,
            logoUrl: snapshot.logoUrl,
          });
        } catch (err) {
          console.warn(
            '[CTA] Nie udało się pobrać grafiki oferty — używam karty tekstowej:',
            err instanceof Error ? err.message : String(err),
          );
        }
      }
      endCardFilePath = await createCtaEndCardSegment({
        jobDir,
        stamp,
        durationSec: endCardDurationSec,
        ctaMode,
        hasMetricValue: Boolean(snapshot?.displayValue),
        offerImagePath,
        tempFilesToClean,
      });
      const endCardProbe = await probeMediaFile(endCardFilePath);
      if (endCardProbe.videoDurationSec > 0) {
        endCardActualDur = endCardProbe.videoDurationSec;
      }
    }

    interface SegmentTiming {
      clipIndex: number;
      startSec: number;
      endSec: number;
      speechStartSec: number;
      speechEndSec: number;
      karaokeText: string;
      headlineText?: string;
      sourceLabel?: string;
      isCtaScene?: boolean;
    }

    interface TreeNode {
      filePath: string;
      durationSec: number;
      isCta: boolean;
      timings: SegmentTiming[];
      endCardWindow?: { startSec: number; endSec: number; ctaDomainText: string };
    }

    let nodes: TreeNode[] = normalizedSegments.map((seg) => ({
      filePath: seg.filePath,
      durationSec: seg.durationSec,
      isCta: false,
      timings: [
        {
          clipIndex: seg.clipIndex,
          startSec: 0,
          endSec: seg.durationSec,
          speechStartSec: seg.speechOffsetStart,
          speechEndSec: seg.speechOffsetEnd,
          karaokeText: seg.karaokeText,
          headlineText: seg.headlineText,
          sourceLabel: seg.sourceLabel,
          isCtaScene: seg.isCtaScene,
        },
      ],
    }));

    if (endCardFilePath) {
      nodes.push({
        filePath: endCardFilePath,
        durationSec: endCardActualDur,
        isCta: true,
        timings: [],
      });
    }

    // Memory-safe pairwise xfade tree (opens max 2 video decoders per FFmpeg call -> ~195 MB RSS vs >1 GB)
    let mergeRound = 0;
    let transitionCounter = 0;
    while (nodes.length > 1) {
      mergeRound += 1;
      const nextNodes: TreeNode[] = [];
      for (let idx = 0; idx < nodes.length; idx += 2) {
        if (idx + 1 >= nodes.length) {
          nextNodes.push(nodes[idx]);
          continue;
        }
        const left = nodes[idx];
        const right = nodes[idx + 1];
        transitionCounter += 1;
        const isCtaMerge = right.isCta && !right.endCardWindow;
        const rawTransDur = isCtaMerge
          ? 0.14
          : editingProfile === 'dynamic_finance_short'
          ? 0.07
          : 0.09;
        const safeTrans = Math.min(
          rawTransDur,
          Math.max(0.05, Math.min(left.durationSec, right.durationSec) * 0.2),
        );
        const offset = Math.max(0.1, left.durationSec - safeTrans);
        const transType = isCtaMerge
          ? 'fade'
          : editingProfile === 'dynamic_finance_short'
          ? transitionCounter % 3 === 1
            ? 'smoothleft'
            : transitionCounter % 3 === 2
            ? 'smoothright'
            : 'fade'
          : 'fade';

        const mergedPath = path.join(
          jobDir,
          `merge-r${mergeRound}-${idx}-${stamp}.mp4`,
        );
        tempFilesToClean.push(mergedPath);

        const pairFilter = [
          `[0:v][1:v]xfade=transition=${transType}:duration=${safeTrans.toFixed(3)}:offset=${offset.toFixed(3)}[vout]`,
          `[0:a][1:a]acrossfade=d=${safeTrans.toFixed(3)}:c1=tri:c2=tri[aout]`,
        ].join(';');

        await execFileAsync(
          'ffmpeg',
          [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-i',
            left.filePath,
            '-i',
            right.filePath,
            '-filter_complex',
            pairFilter,
            '-map',
            '[vout]',
            '-map',
            '[aout]',
            '-c:v',
            'libx264',
            '-preset',
            'superfast',
            '-crf',
            '20',
            '-threads',
            '1',
            '-filter_threads',
            '1',
            '-filter_complex_threads',
            '1',
            '-pix_fmt',
            'yuv420p',
            '-c:a',
            'aac',
            '-b:a',
            '192k',
            mergedPath,
          ],
          { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
        );

        const mergedProbe = await probeMediaFile(mergedPath);
        const mergedDur =
          mergedProbe.videoDurationSec > 0
            ? mergedProbe.videoDurationSec
            : mergedProbe.durationSec > 0
            ? mergedProbe.durationSec
            : offset + right.durationSec;

        // The pair has been validated and will never be read again. Delete only
        // files owned by this render; source stock/TTS files are not in this list.
        for (const consumedPath of [left.filePath, right.filePath]) {
          if (consumedPath === mergedPath || !tempFilesToClean.includes(consumedPath)) continue;
          try {
            fs.rmSync(consumedPath, { force: true });
          } catch {
            // Final cleanup below remains the fallback if immediate cleanup fails.
          }
        }

        const shiftedRightTimings = right.timings.map((t) => ({
          ...t,
          startSec: offset + t.startSec,
          endSec: offset + t.endSec,
          speechStartSec: offset + t.speechStartSec,
          speechEndSec: offset + t.speechEndSec,
        }));

        const { endCardWindow: nextEndCardWindow } = computeMergedEndCardWindow({
          leftEndCardWindow: left.endCardWindow,
          rightIsCta: right.isCta,
          rightEndCardWindow: right.endCardWindow,
          rightDurationSec: right.durationSec,
          mergedDur,
          offset,
          safeTrans,
          ctaDomainText,
        });

        nextNodes.push({
          filePath: mergedPath,
          durationSec: mergedDur,
          isCta: left.isCta || right.isCta,
          timings: [...left.timings, ...shiftedRightTimings],
          ...(nextEndCardWindow ? { endCardWindow: nextEndCardWindow } : {}),
        });
      }
      nodes = nextNodes;
    }

    const masterNode = nodes[0];
    const segmentTimings = masterNode.timings;
    const endCardWindow = masterNode.endCardWindow;
    const masterProbe = await probeMediaFile(masterNode.filePath);
    const accumDur =
      masterProbe.videoDurationSec > 0 && masterProbe.audioDurationSec > 0
        ? Math.min(masterProbe.videoDurationSec, masterProbe.audioDurationSec)
        : masterNode.durationSec;

    const finalFilename = `short-916-${stamp}.mp4`;
    const finalPath = path.join(jobDir, finalFilename);
    const transitionSfxPath = createTransitionSfxTrack({
      jobDir,
      stamp,
      durationSec: accumDur,
      transitionTimes: segmentTimings
        .slice(1)
        .map((timing) => timing.startSec)
        .filter((time) => time > 0.08 && time < accumDur - 0.2)
        .concat(endCardWindow ? [endCardWindow.startSec] : []),
      tempFilesToClean,
    });

    // Single-input final composite pass for vignette + ASS subtitles (~165 MB peak RSS)
    const compositeArgs: string[] = [
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      masterNode.filePath,
    ];
    const compositeFilters: string[] = [];
    let compVLabel = '[0:v]';
    let nextInputIndex = 1;

    if (params.burnCaptions) {
      const vignettePath = path.join(jobDir, `vignette-${stamp}.png`);
      tempFilesToClean.push(vignettePath);
      await generateLowerThirdVignettePng(
        vignettePath,
        true,
      );
      compositeArgs.push('-i', vignettePath);
      const vignetteInputIndex = nextInputIndex++;
      const overlayEnable = endCardWindow
        ? `:enable='lt(t,${endCardWindow.startSec.toFixed(3)})'`
        : '';
      compositeFilters.push(
        `${compVLabel}[${vignetteInputIndex}:v]overlay=0:0${overlayEnable}[vvig]`,
      );
      compVLabel = '[vvig]';
    }

    if (params.burnCaptions || endCardWindow) {
      const assPath = path.join(jobDir, `captions-${stamp}.ass`);
      tempFilesToClean.push(assPath);
      const assContent = buildAssSubtitlesContent({
        timings: segmentTimings,
        burnCaptions: params.burnCaptions,
        captionStyle: params.captionStyle,
        snapshot,
        preFinalBarDurationSec: endCardWindow ? 0 : variant3Timing.preFinalBarDurationSec,
        endCard: endCardWindow,
      });
      fs.writeFileSync(assPath, assContent, 'utf-8');
      const safeAssPath = assPath.replace(/\\/g, '/').replace(/:/g, '\\:');
      const safeFontsDir = FONTS_DIR.replace(/\\/g, '/').replace(/:/g, '\\:');
      compositeFilters.push(
        `${compVLabel}ass='${safeAssPath}':fontsdir='${safeFontsDir}'[vsub]`,
      );
      compVLabel = '[vsub]';
    }

    let compALabel = '0:a';
    if (transitionSfxPath) {
      compositeArgs.push('-i', transitionSfxPath);
      const sfxInputIndex = nextInputIndex++;
      compositeFilters.push(
        `[0:a][${sfxInputIndex}:a]amix=inputs=2:duration=first:dropout_transition=0:normalize=0,alimiter=limit=0.95[aout]`,
      );
      compALabel = '[aout]';
    }

    if (compositeFilters.length > 0) {
      compositeArgs.push(
        '-filter_complex',
        compositeFilters.join(';'),
        '-map',
        compVLabel,
        '-map',
        compALabel,
        '-t',
        accumDur.toFixed(3),
        '-c:v',
        'libx264',
        '-preset',
        'superfast',
        '-crf',
        '21',
        '-threads',
        '1',
        '-filter_threads',
        '1',
        '-filter_complex_threads',
        '1',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-movflags',
        '+faststart',
        finalPath,
      );
      await execFileAsync('ffmpeg', compositeArgs, {
        timeout: 180_000,
        maxBuffer: 16 * 1024 * 1024,
      });
    } else {
      fs.copyFileSync(masterNode.filePath, finalPath);
    }

    // Hard-Lock step 3: verify final MP4 (quarantine & block export on FAIL instead of killing Express server).
    runPostRenderVerifyMp4({ finalPath, jobDir });

    const finalProbe = await probeMediaFile(finalPath);
    const stat = fs.statSync(finalPath);
    const qaReport = await verifyRenderedVideoPostQa({
      finalPath,
      finalProbe,
      fileSizeBytes: stat.size,
      usedVoiceover,
      allowSilentVideo: params.allowSilentVideo,
      bodyEndSec: endCardWindow ? endCardWindow.startSec : accumDur,
      preQa,
    });

    if (qaReport.status === 'blocked' || (params.strictQa && qaReport.status !== 'pass')) {
      fs.rmSync(finalPath, { force: true });
      const reasons = [...qaReport.errors, ...qaReport.warnings].join(' ');
      throw new Error(
        `QA_BLOCKED: Render zablokowany (${qaReport.status}): ${reasons}`,
      );
    }

    const assembledResult: AssembledVideoResult = {
      jobId,
      filename: finalFilename,
      videoUrl: `/api/assembly/files/${jobId}/${finalFilename}`,
      durationSec: finalProbe.durationSec || Number(accumDur.toFixed(2)),
      fileSizeBytes: stat.size,
      width: finalProbe.width || 1080,
      height: finalProbe.height || 1920,
      clipCount: normalizedSegments.length,
      hasVoiceover: usedVoiceover,
      hasCaptions: params.burnCaptions,
      renderedAt: new Date().toISOString(),
      qaReport,
    };

    try {
      fs.writeFileSync(
        path.join(jobDir, 'render-meta.json'),
        JSON.stringify(assembledResult, null, 2),
        'utf-8',
      );
    } catch {
      // Non-fatal metadata write failure
    }

    return assembledResult;
  } catch (err) {
    throw formatRenderStorageError(err);
  } finally {
    for (const tmp of tempFilesToClean) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // Ignore cleanup failure
      }
    }
  }
}

export type RenderJobStatus = {
  status: 'queued' | 'running' | 'completed' | 'failed';
  error?: string;
  updatedAt: string;
};

function renderStatusPath(rawJobId: string): string {
  return path.join(getJobDir(rawJobId), 'render-status.json');
}

export function writeRenderJobStatus(rawJobId: string, status: RenderJobStatus): void {
  const jobDir = getJobDir(rawJobId);
  fs.mkdirSync(jobDir, { recursive: true });
  fs.writeFileSync(renderStatusPath(rawJobId), JSON.stringify(status, null, 2), 'utf-8');
}

export function readRenderJobStatus(rawJobId: string): RenderJobStatus | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(renderStatusPath(rawJobId), 'utf-8')) as RenderJobStatus;
    if (!parsed || !['queued', 'running', 'completed', 'failed'].includes(parsed.status)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export interface OrphanedRenderReconcileStats {
  reconciledJobs: number;
  removedIntermediates: number;
  freedBytes: number;
  jobIds: string[];
}

export function reconcileOrphanedRenderStatuses(options?: {
  activeJobIds?: ReadonlySet<string>;
  onlyJobId?: string;
  nowMs?: number;
  reason?: string;
}): OrphanedRenderReconcileStats {
  const stats: OrphanedRenderReconcileStats = {
    reconciledJobs: 0,
    removedIntermediates: 0,
    freedBytes: 0,
    jobIds: [],
  };
  try {
    ensureAssemblyRoot();
    const activeJobIds = options?.activeJobIds ?? new Set<string>();
    const onlyJobId = options?.onlyJobId ? sanitizeJobId(options.onlyJobId) : null;
    const nowIso = new Date(options?.nowMs ?? Date.now()).toISOString();
    const reason =
      options?.reason ||
      'Poprzedni montaż został przerwany po restarcie serwera — kliknij ponownie, aby złożyć wideo z zapisanego audio.';

    const entries = onlyJobId
      ? [
          {
            name: onlyJobId,
            isDirectory: () => {
              const p = path.join(ASSEMBLY_DATA_DIR, onlyJobId);
              return fs.existsSync(p) && fs.statSync(p).isDirectory();
            },
            isSymbolicLink: () => {
              const p = path.join(ASSEMBLY_DATA_DIR, onlyJobId);
              return fs.existsSync(p) && fs.lstatSync(p).isSymbolicLink();
            },
          },
        ]
      : fs.readdirSync(ASSEMBLY_DATA_DIR, { withFileTypes: true });

    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name === path.basename(OFFER_MEDIA_CACHE_DIR)) continue;
      if (activeJobIds.has(entry.name)) continue;

      const jobDir = path.join(ASSEMBLY_DATA_DIR, entry.name);
      const statusFile = path.join(jobDir, 'render-status.json');
      if (!fs.existsSync(statusFile)) continue;

      let parsed: RenderJobStatus | null = null;
      try {
        parsed = JSON.parse(fs.readFileSync(statusFile, 'utf-8')) as RenderJobStatus;
      } catch {
        parsed = null;
      }
      if (!parsed || (parsed.status !== 'queued' && parsed.status !== 'running')) {
        continue;
      }

      // Only remove temporary FFmpeg intermediates — strictly preserve paid TTS and stock clips.
      for (const file of fs.readdirSync(jobDir, { withFileTypes: true })) {
        if (!file.isFile() || file.isSymbolicLink() || !isIntermediateAssemblyFile(file.name)) {
          continue;
        }
        const filePath = path.join(jobDir, file.name);
        try {
          const st = fs.statSync(filePath);
          stats.freedBytes += st.size;
          fs.rmSync(filePath, { force: true });
          stats.removedIntermediates += 1;
        } catch {
          // Non-fatal cleanup
        }
      }

      const nextStatus: RenderJobStatus = {
        status: 'failed',
        error: reason,
        updatedAt: nowIso,
      };
      fs.writeFileSync(statusFile, JSON.stringify(nextStatus, null, 2), 'utf-8');
      stats.reconciledJobs += 1;
      stats.jobIds.push(entry.name);
    }
  } catch {
    // Non-fatal reconciliation
  }
  return stats;
}

export async function inspectAssemblyJob(rawJobId: string): Promise<{
  jobId: string;
  exists: boolean;
  assembledVideo: AssembledVideoResult | null;
  ttsFullAudioUrl: string | null;
  ttsDurationSec: number;
  ttsResult: GeneratedTtsResult | null;
  hasStockScenes: boolean;
  renderStatus: RenderJobStatus | null;
}> {
  const jobId = sanitizeJobId(rawJobId);
  const jobDir = path.join(ASSEMBLY_DATA_DIR, jobId);

  if (!fs.existsSync(jobDir)) {
    return {
      jobId,
      exists: false,
      assembledVideo: null,
      ttsFullAudioUrl: null,
      ttsDurationSec: 0,
      ttsResult: null,
      hasStockScenes: false,
      renderStatus: null,
    };
  }

  const entries = fs.readdirSync(jobDir);
  const hasStockScenes = entries.some((name) => /^stock-scene-\d+.*\.mp4$/i.test(name));
  const renderStatus = readRenderJobStatus(jobId);

  let assembledVideo: AssembledVideoResult | null = null;
  const metaPath = path.join(jobDir, 'render-meta.json');
  if (fs.existsSync(metaPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as AssembledVideoResult;
      if (parsed?.filename && fs.existsSync(path.join(jobDir, path.basename(parsed.filename)))) {
        assembledVideo = parsed;
      }
    } catch {
      assembledVideo = null;
    }
  }

  if (!assembledVideo) {
    const mp4Candidates = entries
      .filter((name) => /^short-916-.*\.mp4$/i.test(name))
      .map((name) => {
        const full = path.join(jobDir, name);
        const st = fs.statSync(full);
        return { name, full, mtimeMs: st.mtimeMs, size: st.size };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);

    const latestMp4 = mp4Candidates[0];
    if (latestMp4 && latestMp4.size > 0) {
      try {
        const probe = await probeMediaFile(latestMp4.full);
        const sceneCount = entries.filter((name) => /^stock-scene-\d+.*\.mp4$/i.test(name)).length;
        assembledVideo = {
          jobId,
          filename: latestMp4.name,
          videoUrl: `/api/assembly/files/${jobId}/${latestMp4.name}`,
          durationSec: probe.durationSec || 0,
          fileSizeBytes: latestMp4.size,
          width: probe.width || 1080,
          height: probe.height || 1920,
          clipCount: sceneCount || 4,
          hasVoiceover: probe.hasAudio,
          hasCaptions: true,
          renderedAt: new Date(latestMp4.mtimeMs).toISOString(),
        };
      } catch {
        assembledVideo = null;
      }
    }
  }

  if (assembledVideo) {
    const pubMeta = readPublisherMeta(jobId);
    if (pubMeta?.driveWebViewLink) {
      assembledVideo = {
        ...assembledVideo,
        driveFileId: pubMeta.driveFileId,
        driveWebViewLink: pubMeta.driveWebViewLink,
        driveFolderUrl: pubMeta.driveFolderUrl,
        driveMetadataFileId: pubMeta.driveMetadataFileId,
        driveSyncedAt: pubMeta.driveSyncedAt,
      };
    }
    if (pubMeta?.offerLink && !assembledVideo.offerLink) {
      assembledVideo = {
        ...assembledVideo,
        offerLink: pubMeta.offerLink as AssembledVideoResult['offerLink'],
      };
    }
    if (pubMeta?.channelCompliance && !assembledVideo.channelCompliance) {
      assembledVideo = {
        ...assembledVideo,
        channelCompliance: pubMeta.channelCompliance as AssembledVideoResult['channelCompliance'],
      };
    }
    if (pubMeta?.metrics && !assembledVideo.metrics) {
      assembledVideo = {
        ...assembledVideo,
        metrics: pubMeta.metrics as AssembledVideoResult['metrics'],
      };
    }
  }

  let ttsResult: GeneratedTtsResult | null = readValidCachedTtsResult(jobDir);
  let ttsFullAudioUrl: string | null = ttsResult?.fullAudioUrl || null;
  let ttsDurationSec = ttsResult?.totalDurationSec || 0;

  if (!ttsResult) {
    ttsResult = await recoverValidTtsResultFromJobDir({ jobId, jobDir });
    if (ttsResult) {
      ttsFullAudioUrl = ttsResult.fullAudioUrl;
      ttsDurationSec = ttsResult.totalDurationSec;
    }
  }

  return {
    jobId,
    exists: true,
    assembledVideo,
    ttsFullAudioUrl,
    ttsDurationSec,
    ttsResult,
    hasStockScenes,
    renderStatus,
  };
}

const PUBLISHER_META_FILENAME = 'publisher-meta.json';

export interface PublisherPublishAck {
  publishedAt: string;
  platform?: string;
  publishedUrl?: string;
  notes?: string;
}

export interface PublisherContextMeta {
  title?: string;
  scriptTitle?: string;
  articleTitle?: string;
  articleUrl?: string;
  fullVoiceoverPl?: string;
  socialMeta?: unknown;
  pinnedComment?: string;
  offerUrl?: string | null;
  offerUrlRaw?: string | null;
  offerUrlGateAction?: string;
  offerUrlGateReason?: string | null;
  ctaMode?: string;
  source_url?: string | null;
  offer_id?: string | null;
  match_score?: number;
  validation_status?: string;
  topic_tag?: string;
  affiliate_disclosure?: string | null;
  offerLink?: unknown;
  channelCompliance?: unknown;
  metrics?: {
    renderDurationMs?: number;
    ttsCharactersCount?: number;
    ttsProvider?: string;
    ttsCacheHit?: boolean;
    ttsDurationSec?: number;
    videoDurationSec?: number;
    fileSizeBytes?: number;
    recordedAt: string;
  };
  driveFileId?: string;
  driveWebViewLink?: string;
  driveFolderUrl?: string;
  driveMetadataFileId?: string;
  driveSyncedAt?: string;
  published?: PublisherPublishAck;
  updatedAt?: string;
}

export interface DiskPublisherShort {
  jobId: string;
  filename: string;
  downloadPath: string;
  durationSec: number;
  fileSizeBytes: number;
  width: number;
  height: number;
  renderedAt: string;
  meta: PublisherContextMeta | null;
}

export function resolveExistingJobDir(rawJobId: string): string | null {
  const cleaned = String(rawJobId || '').trim();
  if (!/^[a-zA-Z0-9_-]{6,64}$/.test(cleaned)) return null;
  const rootResolved = path.resolve(ASSEMBLY_DATA_DIR);
  const full = path.resolve(ASSEMBLY_DATA_DIR, cleaned);
  if (!full.startsWith(rootResolved + path.sep)) return null;
  if (!fs.existsSync(full)) return null;
  return full;
}

export function readPublisherMeta(rawJobId: string): PublisherContextMeta | null {
  const jobDir = resolveExistingJobDir(rawJobId);
  if (!jobDir) return null;
  const metaPath = path.join(jobDir, PUBLISHER_META_FILENAME);
  if (!fs.existsSync(metaPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath, 'utf-8')) as PublisherContextMeta;
  } catch {
    return null;
  }
}

export function savePublisherMeta(
  rawJobId: string,
  patch: Partial<PublisherContextMeta>,
  createDirIfMissing = false,
): PublisherContextMeta | null {
  const cleaned = String(rawJobId || '').trim();
  if (!/^[a-zA-Z0-9_-]{6,64}$/.test(cleaned)) return null;
  const jobDir = createDirIfMissing
    ? getJobDir(cleaned)
    : resolveExistingJobDir(cleaned);
  if (!jobDir) return null;

  const existing = readPublisherMeta(cleaned) ?? {};
  const merged: PublisherContextMeta = {
    ...existing,
    ...patch,
    updatedAt: new Date().toISOString(),
  };
  fs.writeFileSync(
    path.join(jobDir, PUBLISHER_META_FILENAME),
    JSON.stringify(merged, null, 2),
    'utf-8',
  );
  return merged;
}

export function listDiskShortsForPublisher(): DiskPublisherShort[] {
  ensureAssemblyRoot();
  const items: DiskPublisherShort[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(ASSEMBLY_DATA_DIR, { withFileTypes: true });
  } catch {
    return items;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === path.basename(OFFER_MEDIA_CACHE_DIR)) continue;
    if (entry.name === path.basename(TTS_CONTENT_CACHE_DIR)) continue;
    if (!/^[a-zA-Z0-9_-]{6,64}$/.test(entry.name)) continue;

    const jobId = entry.name;
    const jobDir = resolveExistingJobDir(jobId);
    if (!jobDir) continue;

    let assembledMeta: Partial<AssembledVideoResult> | null = null;
    const renderMetaPath = path.join(jobDir, 'render-meta.json');
    if (fs.existsSync(renderMetaPath)) {
      try {
        assembledMeta = JSON.parse(
          fs.readFileSync(renderMetaPath, 'utf-8'),
        ) as Partial<AssembledVideoResult>;
      } catch {
        assembledMeta = null;
      }
    }

    let filename = assembledMeta?.filename
      ? path.basename(assembledMeta.filename)
      : '';
    if (!filename || !fs.existsSync(path.join(jobDir, filename))) {
      try {
        const files = fs
          .readdirSync(jobDir)
          .filter((name) => /^short-916-.*\.mp4$/i.test(name))
          .map((name) => {
            const st = fs.statSync(path.join(jobDir, name));
            return { name, mtimeMs: st.mtimeMs, size: st.size };
          })
          .filter((f) => f.size > 0)
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        filename = files[0]?.name || '';
      } catch {
        filename = '';
      }
    }

    if (!filename) continue;
    const mp4Path = resolveJobFilePath(jobId, filename);
    if (!mp4Path) continue;
    const st = fs.statSync(mp4Path);
    if (st.size <= 0) continue;

    items.push({
      jobId,
      filename,
      downloadPath: `/api/publisher/shorts/${encodeURIComponent(jobId)}/download`,
      durationSec: Number(assembledMeta?.durationSec || 0),
      fileSizeBytes: Number(assembledMeta?.fileSizeBytes || st.size),
      width: Number(assembledMeta?.width || 1080),
      height: Number(assembledMeta?.height || 1920),
      renderedAt: assembledMeta?.renderedAt || new Date(st.mtimeMs).toISOString(),
      meta: readPublisherMeta(jobId),
    });
  }

  return items.sort((a, b) => b.renderedAt.localeCompare(a.renderedAt));
}
