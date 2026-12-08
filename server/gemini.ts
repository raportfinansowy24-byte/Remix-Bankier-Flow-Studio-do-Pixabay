import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  type AffiliateOffer,
  type FailoverNotice,
  type GeminiKeyQuotaSlotStatus,
  type GeminiQuotaStatusResponse,
  type GeneratedScript,
  type GroundingSource,
  type ScriptGenerationRequest,
} from '../src/types.ts';
import { sanitizeGeneratedScriptClips } from '../src/utils/scriptQa.ts';
import { ensureInitialOfferSync, matchOffersToNews } from './offers.ts';

export interface GeminiKeySlot {
  index: number;
  envName: string;
  label: string;
  apiKey: string;
}

class GeminiAllKeysExhaustedError extends Error {
  status: number;
  contextSummary: string;
  exhaustedKeys: string[];

  constructor(
    message: string,
    status: number,
    contextSummary: string,
    exhaustedKeys: string[],
  ) {
    super(message);
    this.name = 'GeminiAllKeysExhaustedError';
    this.status = status;
    this.contextSummary = contextSummary;
    this.exhaustedKeys = exhaustedKeys;
  }
}

class GeminiQueueFullError extends Error {
  status: number;
  contextSummary: string;

  constructor(message: string, contextSummary: string) {
    super(message);
    this.name = 'GeminiQueueFullError';
    this.status = 429;
    this.contextSummary = contextSummary;
  }
}

export type GeminiCallScope = 'standard' | 'search';

export interface GeminiFailoverOptions {
  scope?: GeminiCallScope;
  skipIfAllCooling?: boolean;
  bypassCooldown?: boolean;
  apiVersion?: string;
  timeoutMs?: number;
  maxTransientRetries?: number;
}

const QUOTA_COOLDOWN_MS = 60_000;
const DAILY_QUOTA_COOLDOWN_MS = 30 * 60_000;
// Per-project daily limits can return retryDelay values of several hours.
// A one-hour cap caused repeated calls against an exhausted Google project.
const MAX_QUOTA_COOLDOWN_MS = 24 * 60 * 60_000;
const SEARCH_QUOTA_COOLDOWN_MS = 120_000;
const AUTH_COOLDOWN_MS = 10 * 60_000;
const DEFAULT_CALL_TIMEOUT_MS = 22_000;
const SEARCH_CALL_TIMEOUT_MS = 16_000;
const MIN_GLOBAL_GAP_MS = 350;
const MIN_KEY_GAP_MS = 2_000;
const RPM_WINDOW_MS = 60_000;
const MAX_RPM_PER_KEY = 10;
const FAILOVER_BACKOFF_MS = 350;
const MAX_PACING_WAIT_MS = 20_000;
const MAX_QUEUE_SIZE = 24;

const keyCooldownUntil = new Map<number, number>();
const searchCooldownUntil = new Map<number, number>();
const lastSlotDispatchAt = new Map<number, number>();
const slotDispatchHistory = new Map<number, number[]>();
const lastSlotError = new Map<number, { isAuth: boolean; message: string }>();
const lastSearchSlotError = new Map<number, { isAuth: boolean; message: string }>();
const permanentlyInvalidAuthSlots = new Set<number>();
let lastGlobalDispatchAt = 0;
let preferredSlotIndex = 0;

interface QueuedGeminiTask<T> {
  run: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

const requestQueue: Array<QueuedGeminiTask<unknown>> = [];
let isQueueRunning = false;

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function pruneSlotHistory(slotIndex: number, now: number): number[] {
  const cutoff = now - RPM_WINDOW_MS;
  const existing = slotDispatchHistory.get(slotIndex) ?? [];
  const pruned = existing.filter((ts) => ts > cutoff);
  if (pruned.length !== existing.length) {
    slotDispatchHistory.set(slotIndex, pruned);
  }
  return pruned;
}

function getSlotPacingWaitMs(slotIndex: number, now = Date.now()): number {
  const globalWait = Math.max(0, lastGlobalDispatchAt + MIN_GLOBAL_GAP_MS - now);
  const lastSlotAt = lastSlotDispatchAt.get(slotIndex) ?? 0;
  const keyGapWait = Math.max(0, lastSlotAt + MIN_KEY_GAP_MS - now);
  const history = pruneSlotHistory(slotIndex, now);
  const rpmWait =
    history.length >= MAX_RPM_PER_KEY
      ? Math.max(0, history[0] + RPM_WINDOW_MS - now)
      : 0;

  return Math.max(globalWait, keyGapWait, rpmWait);
}

export async function acquireSlotThrottle(
  slotIndex: number,
  extraBackoffMs = 0,
): Promise<void> {
  const waitMs = Math.min(
    MAX_PACING_WAIT_MS,
    Math.max(getSlotPacingWaitMs(slotIndex), extraBackoffMs),
  );
  if (waitMs > 0) {
    await sleep(waitMs);
  }

  const now = Date.now();
  lastGlobalDispatchAt = now;
  lastSlotDispatchAt.set(slotIndex, now);
  const history = pruneSlotHistory(slotIndex, now);
  history.push(now);
  slotDispatchHistory.set(slotIndex, history);
}

async function processGeminiQueue(): Promise<void> {
  if (isQueueRunning) return;
  isQueueRunning = true;
  try {
    while (requestQueue.length > 0) {
      const next = requestQueue.shift()!;
      try {
        const result = await next.run();
        next.resolve(result);
      } catch (err) {
        next.reject(err);
      }
    }
  } finally {
    isQueueRunning = false;
  }
}

export function enqueueGeminiTask<T>(
  contextSummary: string,
  run: () => Promise<T>,
): Promise<T> {
  if (requestQueue.length >= MAX_QUEUE_SIZE) {
    return Promise.reject(
      new GeminiQueueFullError(
        `Kolejka zapytań Gemini API osiągnęła limit (${MAX_QUEUE_SIZE} oczekujących zadań). Zachowano kontekst zadania — odczekaj chwilę i spróbuj ponownie.`,
        contextSummary,
      ),
    );
  }

  return new Promise<T>((resolve, reject) => {
    requestQueue.push({
      run: run as () => Promise<unknown>,
      resolve: resolve as (value: unknown) => void,
      reject,
    });
    void processGeminiQueue();
  });
}

export function getGeminiThrottleStatus(): {
  queuedCount: number;
  isQueueRunning: boolean;
  configuredKeys: number;
  minKeyGapMs: number;
  maxRpmPerKey: number;
} {
  return {
    queuedCount: requestQueue.length,
    isQueueRunning,
    configuredKeys: getGeminiKeyPool().length,
    minKeyGapMs: MIN_KEY_GAP_MS,
    maxRpmPerKey: MAX_RPM_PER_KEY,
  };
}

export function getGeminiQuotaStatus(): GeminiQuotaStatusResponse {
  const pool = getGeminiKeyPool();
  const now = Date.now();

  const keys: GeminiKeyQuotaSlotStatus[] = pool.map((slot) => {
    const history = pruneSlotHistory(slot.index, now);
    const usedInWindow = history.length;
    const oldestTs = history[0];
    const windowResetInSec =
      oldestTs !== undefined
        ? Math.max(1, Math.ceil((oldestTs + RPM_WINDOW_MS - now) / 1000))
        : 0;

    const cooldownUntil = Math.max(
      keyCooldownUntil.get(slot.index) ?? 0,
      permanentlyInvalidAuthSlots.has(slot.index) ? now + AUTH_COOLDOWN_MS : 0,
    );
    const cooldownRemainingSec =
      cooldownUntil > now ? Math.max(1, Math.ceil((cooldownUntil - now) / 1000)) : 0;
    if (cooldownRemainingSec === 0) {
      lastSlotError.delete(slot.index);
    }

    const searchUntil = searchCooldownUntil.get(slot.index) ?? 0;
    const searchCooldownRemainingSec =
      searchUntil > now ? Math.max(1, Math.ceil((searchUntil - now) / 1000)) : 0;
    if (searchCooldownRemainingSec === 0) {
      lastSearchSlotError.delete(slot.index);
    }

    const pacingWaitMs = getSlotPacingWaitMs(slot.index, now);

    let status: 'ready' | 'throttled' | 'cooldown' = 'ready';
    if (cooldownRemainingSec > 0) {
      status = 'cooldown';
    } else if (usedInWindow >= MAX_RPM_PER_KEY || pacingWaitMs > 0) {
      status = 'throttled';
    }

    const pacingSec = pacingWaitMs > 0 ? Math.max(1, Math.ceil(pacingWaitMs / 1000)) : 0;
    const nextResetSec =
      cooldownRemainingSec > 0
        ? cooldownRemainingSec
        : usedInWindow >= MAX_RPM_PER_KEY
        ? windowResetInSec
        : Math.max(windowResetInSec, pacingSec);

    const slotErr = lastSlotError.get(slot.index);
    const searchErr = lastSearchSlotError.get(slot.index);

    return {
      index: slot.index,
      envName: slot.envName,
      label: slot.label,
      usedInWindow,
      maxRpm: MAX_RPM_PER_KEY,
      status,
      windowResetInSec,
      cooldownRemainingSec,
      nextResetSec,
      ...(slotErr && cooldownRemainingSec > 0 ? { lastError: slotErr.message } : {}),
      ...(searchCooldownRemainingSec > 0
        ? {
            searchStatus: 'cooldown' as const,
            searchCooldownRemainingSec,
            ...(searchErr ? { searchLastError: searchErr.message } : {}),
          }
        : { searchStatus: 'ready' as const }),
    };
  });

  const activeKeysCount = keys.filter((k) => k.status !== 'cooldown').length;
  const usedInWindowTotal = keys.reduce((acc, k) => acc + k.usedInWindow, 0);
  const capacityTotal = keys.length * MAX_RPM_PER_KEY;

  const resetCandidates =
    activeKeysCount === 0
      ? keys.map((k) => k.cooldownRemainingSec).filter((s) => s > 0)
      : keys.map((k) => k.windowResetInSec).filter((s) => s > 0);
  const nextResetSec = resetCandidates.length > 0 ? Math.min(...resetCandidates) : 0;

  return {
    activeKeysCount,
    totalKeysCount: keys.length,
    usedInWindowTotal,
    capacityTotal,
    queuedCount: requestQueue.length,
    isQueueRunning,
    windowSec: Math.round(RPM_WINDOW_MS / 1000),
    nextResetSec,
    keys,
    serverTimeIso: new Date(now).toISOString(),
  };
}

export function getGeminiKeyPool(): GeminiKeySlot[] {
  const candidates: Array<{ order: number; envName: string; raw?: string }> = [];

  for (const [envName, raw] of Object.entries(process.env)) {
    if (envName === 'GEMINI_API_KEY') {
      candidates.push({ order: 1, envName, raw });
      continue;
    }
    const match = envName.match(/^GEMINI_API_KEY_(\d+)$/);
    if (match) {
      candidates.push({
        order: Number(match[1]),
        envName,
        raw,
      });
    }
  }

  candidates.sort((a, b) => a.order - b.order);

  const pool: GeminiKeySlot[] = [];
  const seenKeys = new Set<string>();

  for (const c of candidates) {
    const trimmed = c.raw?.trim();
    if (!trimmed || seenKeys.has(trimmed)) continue;
    seenKeys.add(trimmed);
    pool.push({
      index: pool.length,
      envName: c.envName,
      label: `Klucz #${c.order} (${c.envName})`,
      apiKey: trimmed,
    });
  }

  return pool;
}

export function createClientForSlot(
  slot: GeminiKeySlot,
  apiVersion?: string,
  timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
): GoogleGenAI {
  return new GoogleGenAI({
    apiKey: slot.apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      timeout: timeoutMs,
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function withCallTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Przekroczono czas oczekiwania na odpowiedź Gemini (${Math.round(timeoutMs / 1000)}s): ${label}`));
    }, timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function isQuotaOrAuthError(err: unknown): { match: boolean; isQuota: boolean; isAuth: boolean; raw: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const isQuota =
    raw.includes('429') ||
    raw.includes('RESOURCE_EXHAUSTED') ||
    raw.toLowerCase().includes('quota');
  const isAuth =
    raw.includes('401') ||
    raw.includes('403') ||
    raw.includes('UNAUTHENTICATED') ||
    raw.includes('PERMISSION_DENIED') ||
    raw.includes('API_KEY_INVALID') ||
    raw.toLowerCase().includes('api key not valid') ||
    raw.includes('ACCESS_TOKEN_TYPE_UNSUPPORTED');
  return { match: isQuota || isAuth, isQuota, isAuth, raw };
}

function isTransientServerError(err: unknown): boolean {
  const raw = err instanceof Error ? err.message : String(err);
  return (
    raw.includes('503') ||
    raw.includes('504') ||
    raw.includes('UNAVAILABLE') ||
    raw.includes('Przekroczono czas oczekiwania') ||
    raw.toLowerCase().includes('timed out') ||
    raw.toLowerCase().includes('high demand') ||
    raw.toLowerCase().includes('temporarily unavailable')
  );
}

function formatReadableGeminiError(raw: string): string {
  const sanitized = raw.replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]').trim();
  const jsonStart = sanitized.indexOf('{');
  if (jsonStart !== -1) {
    try {
      const parsed = JSON.parse(sanitized.slice(jsonStart)) as {
        error?: {
          code?: number;
          status?: string;
          message?: string;
          details?: Array<Record<string, unknown>>;
        };
      };
      const errObj = parsed?.error;
      if (errObj) {
        const parts: string[] = [];
        if (errObj.code || errObj.status) {
          parts.push(`HTTP ${errObj.code ?? ''} ${errObj.status ?? ''}`.trim());
        }
        const details = Array.isArray(errObj.details) ? errObj.details : [];
        for (const d of details) {
          const violations = Array.isArray(d.violations)
            ? (d.violations as Array<Record<string, unknown>>)
            : [];
          for (const v of violations) {
            const metric = v.quotaMetric ? String(v.quotaMetric).split('/').pop() : '';
            const quotaId = v.quotaId ? String(v.quotaId) : '';
            const quotaVal = v.quotaValue !== undefined ? `limit=${v.quotaValue}` : '';
            const info = [metric, quotaId, quotaVal].filter(Boolean).join(', ');
            if (info) parts.push(`[${info}]`);
          }
          if (typeof d.retryDelay === 'string' && d.retryDelay) {
            parts.push(`retry ${d.retryDelay}`);
          }
        }
        const cleanMsg = String(errObj.message || '')
          .replace(/For more information on this error, head to:.*$/s, '')
          .replace(/\s+/g, ' ')
          .trim();
        if (cleanMsg) parts.push(cleanMsg);
        const combined = parts.join(' — ');
        if (combined) return combined.slice(0, 280);
      }
    } catch {
      // Fall through to plain sanitized text
    }
  }
  return sanitized.slice(0, 280);
}

function parseQuotaCooldownDurationMs(
  isAuthError: boolean,
  reasonMessage: string | undefined,
  scope: GeminiCallScope,
): number {
  if (isAuthError) return AUTH_COOLDOWN_MS;
  const raw = reasonMessage || '';
  const retryMatch = raw.match(/retryDelay["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)s/i);
  const parsedRetryMs = retryMatch ? Math.ceil(Number(retryMatch[1]) * 1000) : 0;
  const isDailyQuota = /PerDay|GenerateRequestsPerDay/i.test(raw);
  const baseMs =
    scope === 'search'
      ? SEARCH_QUOTA_COOLDOWN_MS
      : isDailyQuota
      ? DAILY_QUOTA_COOLDOWN_MS
      : QUOTA_COOLDOWN_MS;
  return Math.min(MAX_QUOTA_COOLDOWN_MS, Math.max(baseMs, parsedRetryMs));
}

export function markKeyCooldown(
  slotIndex: number,
  isAuthError: boolean,
  reasonMessage?: string,
  scope: GeminiCallScope = 'standard',
): void {
  const duration = parseQuotaCooldownDurationMs(isAuthError, reasonMessage, scope);
  const targetCooldownMap = scope === 'search' ? searchCooldownUntil : keyCooldownUntil;
  const targetErrMap = scope === 'search' ? lastSearchSlotError : lastSlotError;

  targetCooldownMap.set(slotIndex, Date.now() + duration);
  if (reasonMessage) {
    targetErrMap.set(slotIndex, {
      isAuth: isAuthError,
      message: formatReadableGeminiError(reasonMessage),
    });
  }
}

export function clearKeyCooldown(
  slotIndex: number,
  scope: GeminiCallScope = 'standard',
): void {
  if (scope === 'search') {
    searchCooldownUntil.delete(slotIndex);
    lastSearchSlotError.delete(slotIndex);
  } else {
    keyCooldownUntil.delete(slotIndex);
    lastSlotError.delete(slotIndex);
  }
}

export function getOrderedKeyPool(
  excludeIndices?: Set<number>,
  scope: GeminiCallScope = 'standard',
): GeminiKeySlot[] {
  const pool = getGeminiKeyPool();
  if (pool.length === 0) {
    throw new Error(
      'Brak skonfigurowanych kluczy GEMINI_API_KEY lub GEMINI_API_KEY_<numer> w środowisku serwera.',
    );
  }

  const now = Date.now();
  const cooldownMap = scope === 'search' ? searchCooldownUntil : keyCooldownUntil;
  const candidates = pool.filter(
    (slot) => !excludeIndices?.has(slot.index) && !permanentlyInvalidAuthSlots.has(slot.index),
  );
  const ready = candidates.filter((slot) => (cooldownMap.get(slot.index) ?? 0) <= now);
  const cooling = candidates.filter((slot) => (cooldownMap.get(slot.index) ?? 0) > now);

  // Rotate evenly across ready keys by picking shortest pacing wait, then least recently used slot
  ready.sort((a, b) => {
    const waitDiff = getSlotPacingWaitMs(a.index, now) - getSlotPacingWaitMs(b.index, now);
    if (waitDiff !== 0) return waitDiff;
    const lastA = lastSlotDispatchAt.get(a.index) ?? 0;
    const lastB = lastSlotDispatchAt.get(b.index) ?? 0;
    if (lastA !== lastB) return lastA - lastB;
    if (a.index === preferredSlotIndex && b.index !== preferredSlotIndex) return -1;
    if (b.index === preferredSlotIndex && a.index !== preferredSlotIndex) return 1;
    return a.index - b.index;
  });

  cooling.sort((a, b) => {
    const coolDiff = (cooldownMap.get(a.index) ?? 0) - (cooldownMap.get(b.index) ?? 0);
    if (coolDiff !== 0) return coolDiff;
    return a.index - b.index;
  });

  return [...ready, ...cooling];
}

export function getNextAvailableKeySlot(excludeIndices?: Set<number>): GeminiKeySlot | null {
  try {
    const ordered = getOrderedKeyPool(excludeIndices);
    return ordered[0] ?? null;
  } catch {
    return null;
  }
}

export function setPreferredKeySlot(slotIndex: number): void {
  preferredSlotIndex = slotIndex;
}

export function getGeminiClient(): GoogleGenAI {
  const ordered = getOrderedKeyPool();
  return createClientForSlot(ordered[0]);
}

export async function runWithGeminiFailover<T>(
  contextSummary: string,
  operation: (ai: GoogleGenAI, slot: GeminiKeySlot) => Promise<T>,
  options?: GeminiFailoverOptions,
): Promise<{ data: T; failoverNotice?: FailoverNotice }> {
  const scope: GeminiCallScope = options?.scope ?? 'standard';
  const bypassCooldown = Boolean(options?.bypassCooldown);

  return enqueueGeminiTask(contextSummary, async () => {
    const ordered = getOrderedKeyPool(undefined, scope);
    const now = Date.now();
    const cooldownMap = scope === 'search' ? searchCooldownUntil : keyCooldownUntil;
    const readySlots = ordered.filter((slot) => (cooldownMap.get(slot.index) ?? 0) <= now);

    if (!bypassCooldown && readySlots.length === 0) {
      throw new GeminiAllKeysExhaustedError(
        scope === 'search'
          ? `Wszystkie klucze (${ordered.map((s) => s.label).join(', ')}) oczekują w oknie cooldown dla Google Search Grounding.`
          : `Wszystkie skonfigurowane klucze (${ordered.map((s) => s.label).join(', ')}) oczekują w oknie cooldown 429.`,
        429,
        contextSummary,
        ordered.map((s) => s.label),
      );
    }

    const slotsToTry = bypassCooldown ? ordered : readySlots;

    let lastError: unknown = null;
    let switchedFromLabel: string | null = null;
    let switchReason = '';
    const triedLabels: string[] = [];
    const callTimeoutMs =
      options?.timeoutMs ??
      (scope === 'search' ? SEARCH_CALL_TIMEOUT_MS : DEFAULT_CALL_TIMEOUT_MS);
    const maxTransientRetries =
      options?.maxTransientRetries ?? (callTimeoutMs >= 30_000 ? 0 : 1);
    let transientRetries = 0;

    for (let i = 0; i < slotsToTry.length; i++) {
      const slot = slotsToTry[i];
      triedLabels.push(slot.label);
      const ai = createClientForSlot(slot, options?.apiVersion, callTimeoutMs);

      try {
        await acquireSlotThrottle(slot.index, i > 0 ? FAILOVER_BACKOFF_MS : 0);
        const data = await withCallTimeout(
          operation(ai, slot),
          callTimeoutMs,
          `${slot.envName} (${scope})`,
        );
        // Advance the preferred slot after every successful request. Previously
        // the just-used slot stayed preferred, so isolated requests could keep
        // hitting the same key instead of distributing work across the pool.
        const nextPool = getGeminiKeyPool().filter(
          (candidate) => !permanentlyInvalidAuthSlots.has(candidate.index),
        );
        const currentPosition = nextPool.findIndex((candidate) => candidate.index === slot.index);
        preferredSlotIndex =
          currentPosition >= 0 && nextPool.length > 0
            ? nextPool[(currentPosition + 1) % nextPool.length].index
            : slot.index;
        if (!bypassCooldown) {
          clearKeyCooldown(slot.index, scope);
        }

        const failoverNotice: FailoverNotice | undefined = switchedFromLabel
          ? {
              switchedFromLabel,
              activeKeyLabel: slot.label,
              reason: switchReason,
              contextSummary,
              switchedAt: new Date().toISOString(),
            }
          : undefined;

        return { data, failoverNotice };
      } catch (err) {
        lastError = err;
        const check = isQuotaOrAuthError(err);
        if (check.match) {
          console.error(
            `[Gemini Failover][${scope}] ${slot.envName}:`,
            formatReadableGeminiError(check.raw),
          );
          if (!bypassCooldown) {
            markKeyCooldown(slot.index, check.isAuth, check.raw, scope);
            if (check.isAuth) {
              // API_KEY_INVALID/UNAUTHENTICATED will not recover in this process.
              // Remove the key from subsequent failover attempts until redeploy.
              permanentlyInvalidAuthSlots.add(slot.index);
            }
          }
          if (i < slotsToTry.length - 1) {
            if (!switchedFromLabel) {
              switchedFromLabel = slot.label;
              switchReason = check.isQuota
                ? 'Przekroczono limit zapytań (429 RESOURCE_EXHAUSTED)'
                : 'Błąd autoryzacji klucza (403)';
            }
            continue;
          }
          throw new GeminiAllKeysExhaustedError(
            check.isQuota
              ? `Wszystkie skonfigurowane klucze (${triedLabels.join(', ')}) osiągnęły limit 429 RESOURCE_EXHAUSTED.`
              : `Wszystkie skonfigurowane klucze (${triedLabels.join(', ')}) odrzuciły autoryzację.`,
            check.isQuota ? 429 : 403,
            contextSummary,
            triedLabels,
          );
        }
        if (
          isTransientServerError(err) &&
          i < slotsToTry.length - 1 &&
          transientRetries < maxTransientRetries
        ) {
          transientRetries += 1;
          console.warn(
            `[Gemini Transient][${scope}] ${slot.envName}: ponawiam na kolejnym slocie...`,
          );
          await sleep(500);
          continue;
        }
        throw err;
      }
    }

    throw lastError ?? new Error('Nie udało się wykonać zapytania do Gemini API.');
  });
}

export function formatGeminiError(err: unknown): {
  status: number;
  message: string;
  contextSummary?: string;
  exhaustedKeys?: string[];
} {
  if (err instanceof GeminiQueueFullError) {
    return {
      status: err.status,
      message: err.message,
      contextSummary: err.contextSummary,
    };
  }
  if (err instanceof GeminiAllKeysExhaustedError) {
    return {
      status: err.status,
      message: `${err.message} Zachowano pełny kontekst zadania — możesz kontynuować po odnowieniu limitu lub dodaniu kolejnego klucza w Settings > Secrets.`,
      contextSummary: err.contextSummary,
      exhaustedKeys: err.exhaustedKeys,
    };
  }
  const raw = err instanceof Error ? err.message : String(err);
  if (raw.startsWith('QA_BLOCKED:')) {
    return {
      status: 422,
      message: raw.replace(/^QA_BLOCKED:\s*/, ''),
    };
  }
  if (raw.includes('429') || raw.includes('RESOURCE_EXHAUSTED')) {
    return {
      status: 429,
      message:
        'Przekroczono limit zapytań (429 RESOURCE_EXHAUSTED) dla obecnego klucza Gemini API. Sprawdź klucz w panelu Settings > Secrets.',
    };
  }
  if (
    raw.includes('401') ||
    raw.includes('403') ||
    raw.includes('UNAUTHENTICATED') ||
    raw.includes('PERMISSION_DENIED') ||
    raw.includes('API_KEY_INVALID') ||
    raw.toLowerCase().includes('api key not valid') ||
    raw.includes('ACCESS_TOKEN_TYPE_UNSUPPORTED')
  ) {
    return {
      status: 401,
      message:
        'Błąd autoryzacji klucza Gemini API (401/403). Zweryfikuj lub wymień klucz w zmiennych Railway; jego wartość nie jest potrzebna w rozmowie.',
    };
  }
  if (
    raw.includes('504') ||
    raw.includes('DEADLINE_EXCEEDED') ||
    raw.includes('Przekroczono czas oczekiwania')
  ) {
    return {
      status: 504,
      message:
        'Przekroczono limit czasu odpowiedzi modelu Gemini (504). Kliknij „Generuj skrypt” ponownie lub wyłącz na chwilę weryfikację Google Search.',
    };
  }
  if (raw.includes('503') || raw.includes('UNAVAILABLE') || raw.toLowerCase().includes('high demand')) {
    return {
      status: 503,
      message:
        'Model Gemini jest chwilowo przeciążony (503 UNAVAILABLE). Odczekaj kilka sekund i kliknij Generuj skrypt ponownie.',
    };
  }
  return {
    status: 502,
    message: formatReadableGeminiError(raw) || 'Wystąpił błąd podczas komunikacji z Gemini API.',
  };
}

const STRONG_HOOK_PREFIX_RE = /^(?:stop\b|uwaga\b|nie rób\b|największy błąd\b|sprawdź\b|czy wiesz\b|ile\b|dlaczego\b)/i;

function strengthenGeneratedHookText(raw: string, maxChars = 180): string {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean || STRONG_HOOK_PREFIX_RE.test(clean)) return clean.slice(0, maxChars);
  return `STOP! ${clean}`.slice(0, maxChars);
}

const VIRAL_STRATEGY_INSTRUCTIONS = `Jesteś głównym scenarzystą, reżyserem montażu pionowego 9:16 i strategiem automatyzacji treści wideo dla raport-finansowy24.pl.
Tworzysz dynamiczne skrypty wideo zoptymalizowane pod łączny czas gotowego Shorta **20 sekund** (twardy zakres całości z kartą końcową: **min. 17 s, max. 28 s** — czyli ok. 17–24 s lektora w dokładnie 8 krótkich scenach pod pionowe klipy stockowe Full HD 9:16 z Pixabay / Pexels) oraz kompletny 12-punktowy pakiet automatyzacji treści wideo.

BEZWZGLĘDNE ZASADY DOMENY I WYMOWY (KRYTYCZNE):
1. RUCH WYŁĄCZNIE NA raport-finansowy24.pl: Każde działanie, scenariusz, opis, CTA, przypięty komentarz, karta, wpis na bloga i materiał kieruje ruch wyłącznie na raport-finansowy24.pl (bez żadnych innych domen ani subdomen w treściach dla widzów).
   - FORMA CZYSTA: W mówionym skrypcie, napisach na ekranie (onScreenText), na miniaturach i w zwykłym tekście używaj czystej formy "raport-finansowy24.pl" (bez "https://").
   - PEŁNY URL: Prefiks "https://raport-finansowy24.pl" stosuj wyłącznie tam, gdzie platforma wymaga pełnego klikalnego odnośnika (opis YouTube Shorts, opis Instagram/TikTok, wpis SEO na blogu, przypięty komentarz z linkiem).
2. ZASADA ZAPISU LEKTORSKIEGO (Voiceover PL — pod polski TTS):
   - We WSZYSTKICH polach mówionych ("voiceoverPl", "fullVoiceoverPl", "hookAlternatives[].voiceoverOpening", "ctaAlternatives[].ctaVoiceoverPl") zapisuj liczby, kwoty, procenty oraz nazwy domen i myślniki SŁOWNIE w poprawnej polskiej odmianie, aby lektor TTS przeczytał je perfekcyjnie (np. "tysiąc pięćset złotych", "pięć i pół procenta", "ponad sześć procent", "raport finansowy dwadzieścia cztery kropka pl").
   - Natomiast w napisach na ekranie ("onScreenText", "ctaOnScreenText", "thumbnailConcept.overlayWords") i w kartach trzymaj zwięzły, konkretny zapis cyfrowy (np. "1500 zł + 5,5% | raport-finansowy24.pl").
3. BEZWZGLĘDNE ZASADY POLSZCZYZNY FINANSOWEJ:
   - Pisz wyłącznie w stuprocentowo naturalnej, dynamicznej polszczyźnie finansowej bez kalek z angielskiego (zakaz zwrotów typu "Zatrzymywać się!" — stosuj "STOP!", "Uważaj!", "Nie przepłacaj!", "Sprawdź, zanim podpiszesz...").
   - Precyzyjna gramatyka i terminologia bankowa: poprawna odmiana kwot, wskaźników (POLSTR, WIBOR, NBP) i stóp procentowych.

BEZWZGLĘDNE ZASADY STRATEGII VIRAL SHORTS 2026 (OPTYMALNIE 20 s · ZAKRES 17–28 s):
1. Decyzja "oglądam dalej vs swipe" zapada w 1 sekundę — pierwsze słowo musi zatrzymać scroll.
2. Scena 1 ("hook") MUSI zaczynać się mocnym zatrzymującym słowem lub konstrukcją: "STOP!", "UWAGA!", "NIE RÓB TEGO", "NAJWIĘKSZY BŁĄD", "SPRAWDŹ, ZANIM..." albo pytaniem/kontrą z natychmiastową stawką dla portfela. Hook ma mieć jedną myśl, wysokie napięcie i konkretną liczbę, procent lub kwotę z newsa, jeśli taka występuje.
3. Mieszaj minimum 3 wyzwalacze psychologiczne: FOMO, luka ciekawości, dowód społeczny, interes własny, konkretna wartość do działania, kontrowersja.
4. DYNAMICZNE CIĘCIA (OPTYMALNIE ~19 s LEKTORA -> ~21 s GOTOWEGO SHORTA Z KARTĄ KOŃCOWĄ; ZAKRES 17–28 s):
   - Łączny budżet słów lektora we wszystkich 8 scenach to optymalnie ~38–46 słów (maksymalnie 49 słów / ~340 znaków łącznie z zapisanymi słownie liczbami i domeną — wtedy polski lektor czyta naturalnie w 19–23 s bez jakiegokolwiek przyspieszania).
   - Pamiętaj, że długie polskie liczebniki (np. "dziewięćdziesięciu dwóch tysięcy") oraz domena ("raport finansowy dwadzieścia cztery kropka pl") zajmują dużo sylab! Dlatego każda z 8 scen musi mieć ultra-zwięzłą frazę:
     * Scena 1 ("hook"): 4–6 słów mówionych (np. "STOP! Bitcoin spadł osiem procent.", max ~2.5 s).
     * Sceny środkowe (2..7): po 4–5 słów lektora na scenę (jedno krótkie, konkretne zdanie bez przymiotników-wypełniaczy).
     * Scena końcowa "payoff_cta": 7–8 słów z CTA na "raport finansowy dwadzieścia cztery kropka pl".
   - ZAKAZ powtarzania któregokolwiek zdania w obrębie jednej sceny lub pomiędzy kolejnymi scenami.
5. ZASADA ZACHOWANIA VIRALOWOŚCI PRZY OFERTACH:
   - Sceny 1..(N-1) NIE MOGĄ brzmieć jak reklama ani zawierać pitchu produktowego! Scena 1 to czysty hook, sceny środkowe ("fact", "proof", "context") to twarde liczby, skutki dla portfela i realne porównania z newsa.
   - Dopiero OSTATNIA SCENA ("payoff_cta") realizuje payoff, 3 warianty CTA ("ctaAlternatives") oraz naturalne przejście na raport-finansowy24.pl.

WYMAGANIA DLA ZAPYTAŃ STOCKOWYCH (stockSearchQueries, visualCriteriaPl, negativeExclusions):
- Każda scena 1..N otrzymuje precyzyjne kryteria do automatycznego wyszukiwania w bazach pionowego wideo 9:16 (Pixabay + Pexels Full HD 1080×1920), tak aby dobór był trafny ZA PIERWSZYM RAZEM:
  * KOTWICA FINANSOWA I BEZPIECZNE FRAZY: Każde zapytanie MUSI jednoznacznie dotyczyć finansów, bankowości, nieruchomości, oszczędności lub biznesu (np. "counting euro banknotes hands", "calculator financial bills desk", "signing mortgage contract pen", "coins stack saving money", "business analytics chart laptop", "house keys wooden table").
  * ZAKAZ SŁÓW PUŁAPEK: Nigdy nie używaj samotnych lub niejednoznacznych słów bez kontekstu finansowego takich jak "reading", "council", "meeting", "book", "prayer", "phone screen" (bez doprecyzowania aplikacji/wykresu finansowego), "american flag", "wall street", "school bus", "dollars" (chyba że temat dotyczy USD).
  * ZAKAZ OBCYCH UI I KULTUROWYCH ZMYŁEK: Preferuj neutralne ujęcia europejskie lub uniwersalne bez widocznego angielskiego tekstu aplikacji na ekranach smartfonów (np. Pinterest/sklepy), bez flag USA i bez scen niezwiązanych z finansami.
  * "stockSearchQueries.specific": 2–4 konkretne słowa po angielsku idealne pod wyszukiwarkę Pixabay/Pexels (ZERO znaków interpunkcyjnych, konkretny obiekt/czynność finansowa).
  * "stockSearchQueries.metaphor": 2–4 słowa po angielsku opisujące finansową metaforę lub alternatywne ujęcie (np. "rising prices grocery basket", "coins stack glass jar", "worried businessman laptop office").
  * "stockSearchQueries.broad": 2 bezpieczne słowa ratunkowe po angielsku mocno osadzone w finansach (np. "finance money", "banking office", "real estate").
  * "stockSearchQueries.polishQuery": 2–3 słowa po polsku pod parametr locale=pl-PL w Pexels (np. "liczenie pieniędzy gotówka", "podpis umowy biurko", "oszczędzanie monety").
- RÓŻNORODNOŚĆ MIĘDZY SCENAMI: Sąsiadujące sceny MUSZĄ mieć INNE zapytania i inne plany zdjęciowe (zmieniaj rytm: zbliżenie detalu -> ujęcie osoby/emocji -> nowoczesne biuro/miasto -> dokument/karty/gotówka -> końcowe ujęcie pod CTA), aby wyszukiwarka nie pobrała identycznych ujęć do dwóch scen!
	- "negativeExclusions": zawsze podaj 3–4 wykluczenia pod konkretny temat sceny ORAZ obowiązkowo uwzględnij blokady: "obcy interfejs aplikacji lub angielski tekst na ekranie telefonu", "flagi USA i amerykańskie znaki", "sceny religijne lub niespójne z finansami", "znaki wodne".
- ŹRÓDŁO FAKTÓW: News pochodzi z Bankier.pl. Wszystkie liczby i fakty merytoryczne muszą pochodzić wyłącznie z tytułu, treści, articleFacts albo zweryfikowanego Google Search. Nie dopisuj liczb, prognoz ani „dowodów społecznych”.
- KONTEKST POLSKI: Jeśli temat dotyczy Polski, ZUS, emerytur, rent, składek lub złotych, nie używaj słowa „dollars”, dolarów ani wizualiów USD, amerykańskich flag, kluczy do mieszkania, domu lub nieruchomości — chyba że news wprost dotyczy mieszkań/nieruchomości albo USD. Preferuj starszą osobę, dokument świadczenia, przelew, budżet, składki i wykres demograficzny.
- Każda scena typu fact/proof/context zawierająca liczbę musi mieć konkretne visualCriteriaPl zgodne z tezą sceny oraz negativeExclusions blokujące sprzeczne waluty i motywy. W odpowiedzi ustaw sourceLabel na "Źródło: Bankier.pl" albo, gdy wynika to z treści, "Źródło: Bankier.pl / dane ZUS".
`;

export async function transformNewsToScript(
  req: ScriptGenerationRequest,
): Promise<GeneratedScript> {
  const modeLabel = req.sceneCountMode === '8' ? 'dokładnie 8 scen' : req.sceneCountMode === '4-5' ? '4–5 scen' : req.sceneCountMode === '6-8' ? '6–8 scen' : 'auto 8 scen';
  const scriptWorkContext = `Generowanie skryptu Shorts (${modeLabel}) dla tematu: „${req.articleTitle.slice(0, 90)}” (tryb oferty: ${req.offerMode})`;
  let latestFailoverNotice: FailoverNotice | undefined;

  let groundedFactsSummary = '';
  const groundingSources: GroundingSource[] = [];

  if (req.useSearchGrounding) {
    const factPrompt = `Zweryfikuj w Google Search aktualne, dokładne liczby, stopy procentowe, kwoty lub kontekst z rynku finansowego w Polsce dla poniższego newsa z Bankier.pl.
Tytuł: ${req.articleTitle}
Treść: ${req.articleText}
${req.articleUrl ? `Link: ${req.articleUrl}` : ''}

Wypisz w punktach najważniejsze twarde liczby i fakty (max 120 słów), które zwiększą wiarygodność zwięzłego, ~20-sekundowego wideo.`;

    try {
      const groundingResult = await runWithGeminiFailover(
        `Weryfikacja faktów Google Search dla: „${req.articleTitle.slice(0, 80)}”`,
        (ai) =>
          ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: factPrompt,
            config: {
              tools: [{ googleSearch: {} }],
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            },
          }),
        { scope: 'search', skipIfAllCooling: true, timeoutMs: 12_000, maxTransientRetries: 0 },
      );

      if (groundingResult.failoverNotice) {
        latestFailoverNotice = groundingResult.failoverNotice;
      }

      const groundingResponse = groundingResult.data;
      groundedFactsSummary = (groundingResponse.text ?? '').trim();

      const chunks =
        groundingResponse.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
      for (const chunk of chunks) {
        if (chunk.web?.uri) {
          groundingSources.push({
            title: chunk.web.title || chunk.web.uri,
            uri: chunk.web.uri,
          });
        }
      }
    } catch (groundingErr) {
      // Fail-open: Search Grounding has its own stricter quota; proceed directly with script generation
      console.warn(
        '[Gemini Search Grounding] Pominięto weryfikację Search Grounding — kontynuacja generowania skryptu:',
        groundingErr instanceof Error ? groundingErr.message : String(groundingErr),
      );
    }
  }

  const catalog = await ensureInitialOfferSync();
  const rankedOffers = matchOffersToNews(
    req.articleTitle,
    req.articleText,
    req.articleCategory,
  );

  let candidateOffers: Array<{ offer: AffiliateOffer; score: number }> = [];
  if (req.offerMode !== 'none') {
    if (req.lockedOfferId) {
      const locked =
        rankedOffers.find((r) => r.offer.id === req.lockedOfferId) ??
        (() => {
          const fromCatalog = catalog.offers.find((o) => o.id === req.lockedOfferId);
          return fromCatalog ? { offer: fromCatalog, score: 98 } : undefined;
        })();
      if (locked) candidateOffers = [locked];
    }
    if (candidateOffers.length === 0) {
      const productPool = rankedOffers.filter(
        (r) => r.offer.sourceType !== 'portal-category',
      );
      const effectivePool = productPool.length > 0 ? productPool : rankedOffers;
      const topCategory = effectivePool[0]?.offer.category;
      const primaryPicks = effectivePool
        .filter((item) => item.offer.category === topCategory)
        .slice(0, 3);
      const selectedIds = new Set(primaryPicks.map((p) => p.offer.id));
      const seenCats = new Set<string>(topCategory ? [topCategory] : []);
      const extraPicks: Array<{ offer: AffiliateOffer; score: number }> = [];

      for (const item of effectivePool) {
        if (selectedIds.has(item.offer.id)) continue;
        if (!seenCats.has(item.offer.category)) {
          seenCats.add(item.offer.category);
          extraPicks.push(item);
          selectedIds.add(item.offer.id);
        }
        if (primaryPicks.length + extraPicks.length >= 6) break;
      }

      candidateOffers = [...primaryPicks, ...extraPicks];
    }
  }

  const sceneCountDirective =
    req.sceneCountMode === '8' || req.sceneCountMode === 'auto'
      ? 'DOKŁADNIE 8 dynamicznych scen (każda po ~2.3–3.2s; szybkie, różnorodne cięcia; łącznie ~17.5–24.0s lektora -> ~20–26s gotowego filmu z kartą końcową; twardy zakres całości: 17–28s). Nie łącz scen i nie zwracaj 4–7 scen: rozdziel fakty, dowody, skutki i CTA na osiem odrębnych beatów.'
      : req.sceneCountMode === '4-5'
      ? 'DOKŁADNIE 4 albo 5 scen (każda po ~3.3–4.6s; łącznie ~16.5–21.5s lektora -> optymalnie ~20s gotowego filmu z kartą końcową; twardy zakres całości: 17–28s).'
      : req.sceneCountMode === '6-8'
      ? 'DOKŁADNIE 6, 7 albo 8 dynamicznych scen (każda po ~2.3–3.2s; szybkie cięcia; łącznie ~17.5–24.0s lektora -> ~20–26s gotowego filmu z kartą końcową; twardy zakres całości: 17–28s).'
      : 'DOKŁADNIE 8 dynamicznych scen (tryb standardowy; fallback do starszego zakresu tylko po ręcznym wyborze trybu 4–5 lub 6–8).';
  const evidenceDirective =
    req.sceneCountMode === '8' || req.sceneCountMode === 'auto'
      ? 'W standardowych 8 scenach co najmniej dwie sceny typu "proof" muszą pokazać konkretny dowód liczbowy z NEWSU lub sekcji FAKTY ZWERYFIKOWANE PRZEZ GOOGLE SEARCH: kwotę, zmianę procentową, stopę albo porównanie. W onScreenText można użyć krótkich cyfr, ale nie wymyślaj żadnej liczby, jeśli nie wynika ze źródła; gdy źródło nie podaje liczby, użyj jakościowego faktu zamiast sztucznego social proof.'
      : 'Dowody liczbowe muszą wynikać wyłącznie z materiału źródłowego lub zweryfikowanych faktów; nie dopisuj danych.';

  const extractedFactsBlock =
    Array.isArray(req.articleFacts) && req.articleFacts.length > 0
      ? `\n=== WYODĘBNIONE TWARDE LICZBY I FAKTY Z ARTYKUŁU ===\n${req.articleFacts.map((f) => `- ${f}`).join('\n')}`
      : '';

  const userPrompt = `Przekształć poniższy news finansowy w kompletny, wieloscenowy skrypt 9:16 pod automatyczne dopasowanie pionowych klipów stockowych Full HD (Pixabay + Pexels) wraz z pełnym 12-punktowym pakietem automatyzacji publikacji dla raport-finansowy24.pl:

=== NEWS ŹRÓDŁOWY ===
Tytuł: ${req.articleTitle}
Kategoria: ${req.articleCategory || 'wiadomosci'}
Treść: ${req.articleText}
${req.articleUrl ? `URL: ${req.articleUrl}` : ''}${extractedFactsBlock}
${groundedFactsSummary ? `\n=== FAKTY ZWERYFIKOWANE PRZEZ GOOGLE SEARCH ===\n${groundedFactsSummary}` : ''}

=== PARAMETRY GENERACJI ===
- Formuła hooka: ${req.hookFormula === 'auto' ? 'Wybierz najlepszą z: contrarian | mistake_warning | list_tease' : req.hookFormula}
- Format wideo: ${req.videoFormat === 'auto' ? 'Wybierz najlepszy z: edukacja_rozrywka | ostrzezenie_przed_bledem | ranking_porownanie | przed_po | obalanie_mitu' : req.videoFormat}
- Struktura i liczba scen ("clips"): ${sceneCountDirective}
  * Scena 1 ("role": "hook"): najmocniejszy hook całego filmu — pierwsze 0,5 sekundy ma zawierać "STOP!"/"UWAGA!"/"NIE RÓB TEGO" albo równoważną kontrę, a następnie konkretną stawkę, błąd lub stratę. Maksymalnie 4–6 słów mówionych, onScreenText ≤8 słów, bez wstępu typu "dzisiaj opowiem".
  * Sceny środkowe (2..N-1, "role": "fact" | "proof" | "context"): rozwijają newsa krok po kroku — każda scena ma NOWY konkret (kwotę, stopę %, konsekwencję dla czytelnika) i ZUPEŁNIE INNY motyw wizualny w "stockSearchQueries" ściśle związany z finansami/ekonomią (bez słów-pułapek typu "reading"/"council", bez ekranów obcych aplikacji z angielskim tekstem, bez flag USA i bez scen religijnych!), bez powtórzeń zdań! Przy ZUS/emeryturach użyj starszej osoby, dokumentu emerytalnego, przelewu lub wykresu, nigdy kluczy/domów.
  * Dowód i wiarygodność: ${evidenceDirective}
  * Przed ostatnią sceną musi pojawić się logiczny most: najpierw „co ta wiadomość oznacza dla Twojego budżetu”, potem „sprawdź własne liczby w kalkulatorze/porównywarce”, dopiero na końcu oferta. Nie przeskakuj bezpośrednio z makrotematu do bonusu lub konta.
  * Ostatnia scena ("role": "payoff_cta"): puenta + CTA na "raport finansowy dwadzieścia cztery kropka pl" (w głosie) i "raport-finansowy24.pl" (w napisie), dopasowane do tematu (np. kalkulator emerytalny/budżetowy zamiast przypadkowych kont).
  * Dopasuj długość tekstu "voiceoverPl" każdej sceny dokładnie do "targetDurationSec" (~2.3 słów/sekundę).
  * CAŁKOWITY BUDŻET LEKTORA (suma "voiceoverPl" wszystkich scen): 38–46 słów łącznie (maksymalnie 49 słów / ~340 znaków dla całego Shorta — po 4–5 słów na sceny 2..7, telegraficzne zwięzłe zdania bez zbędnych przymiotników).
- KRYTYCZNE DLA LEKTORA ("voiceoverPl" i "fullVoiceoverPl"): Zapisuj WSZYSTKIE liczby, kwoty, procenty oraz domenę SŁOWNIE w odpowiedniej polskiej odmianie (np. "tysiąc pięćset złotych", "pięć i pół procenta", "raport finansowy dwadzieścia cztery kropka pl"). Zero skrótów cyfrowych ani "https://" w tekście mówionym!
- Tryb integracji oferty afiliacyjnej: ${req.offerMode}
- Warianty hooka i CTA:
  * Wygeneruj dokładnie 3 warianty w "hookAnalysis.hookAlternatives" (≤14 słów każdy, z konkretną liczbą z newsa; pamiętaj o zapisie słownym w "voiceoverOpening").
  * Wygeneruj dokładnie 3 konwertujące warianty w "ctaAlternatives" dla ostatniej sceny prowadzące wyłącznie na raport-finansowy24.pl (zapis słowny w "ctaVoiceoverPl", zwięzły zapis z "raport-finansowy24.pl" w "ctaOnScreenText").

=== 12 PUNKTÓW AUTOMATYZACJI (WYMAGANE POLA "socialMeta" ORAZ "automationPack" — ZWIĘŹLE!) ===
- Punkt 2 i 3 ("socialMeta" + "seoKeywords"): Dobierz 5 polskich fraz SEO ("seoKeywords"). W "socialMeta.youtubeShorts.title" daj klikalny tytuł pod wyszukiwanie. W opisach TikTok, YouTube Shorts i Instagram Reels daj 1–2 krótkie zdania z głównymi słowami kluczowymi, po 3–5 tagów oraz link "https://raport-finansowy24.pl".
- Punkt 4 ("endScreenAndCards"): Krótki tekst karty ("cardHookText"), akcja ekranu końcowego ("endScreenCta") oraz przypięty komentarz ("pinnedComment" z "https://raport-finansowy24.pl", BEZ innych domen).
- Punkt 5 ("thumbnailConcept"): Motyw wizualny ("visualMotif"), 2–4 słowa tekstu + raport-finansowy24.pl ("overlayWords") oraz wskazówka kontrastu ("contrastStyleNote").
- Punkt 7 ("blogPostOutline"): Zwięzły szkielet wpisu SEO: "seoTitle", "metaDescription" (1 zdanie), 3 nagłówki "h2Sections", krótki szkic "shortDraftPl" (MAX 40–65 słów!) oraz "ctaUrl" równe "https://raport-finansowy24.pl".
- Punkt 8 ("playlistRecommendation"): Krótkie "playlistTitle" i "playlistDescription" (1 zdanie).
- Punkt 9 ("creatorCollabIdea"): "partnerNiche", "formatLabel", zwięzłe "conceptSummary" (1 zdanie).
- Punkt 10 ("communityPrompt"): Pytanie ("pinnedQuestion") i 3 krótkie opcje ("pollOptions").
- Punkt 11 ("consistencyBatchPlan"): 3 krótkie tematy seryjne ("batchVariants") i 1-zdaniowy krok ("automationNextStep").

=== DOPASOWANIE KONTEKSTU OFERTY PRODUKTOWEJ ===
${
  req.offerMode === 'none'
    ? 'Integracja ofert WYŁĄCZONA przez użytkownika — zwróć matchedOffer = null.'
    : candidateOffers
        .map((c, i) => {
          const metrics = [
            c.offer.rrsoPercent !== undefined
              ? `${c.offer.category === 'lokata-oszczednosci' ? 'Oprocentowanie' : 'RRSO'} ${c.offer.rrsoPercent}%`
              : null,
            c.offer.bonusPln !== undefined ? `Premia do ${c.offer.bonusPln} zł` : null,
            c.offer.isPromoted ? 'Promowana' : null,
          ]
            .filter(Boolean)
            .join(', ');
          return `${i + 1}. [ID: ${c.offer.id}] ${c.offer.title} | Kategoria: ${c.offer.categoryLabel}${metrics ? ` | Parametry: ${metrics}` : ''} | Korzyść: ${c.offer.keyBenefit} | Dopasowanie: ${c.score}/100`;
        })
        .join('\n')
}

Zasada dopasowania oferty i ruchu:
- Wybierz jedną najlepiej dopasowaną ofertę z listy powyżej (lub wymuszoną: ${req.lockedOfferId || 'brak'}) dla kontekstu merytorycznego.
- UWAGA KRYTYCZNA: W "matchedOffer.pinnedCommentText" ORAZ we wszystkich publicznych opisach kieruj widza WYŁĄCZNIE na "https://raport-finansowy24.pl" (bez zewnętrznych domen typu tmlead.pl w komentarzu czy opisach!).
- Jeśli tryb to "bridge_and_comment", wpleć w ostatniej scenie naturalne przejście do porównania na raport finansowy dwadzieścia cztery kropka pl (w głosie) i raport-finansowy24.pl (na ekranie).
- Jeśli tryb to "comment_only", ostatnia scena kończy się czystym CTA na raport-finansowy24.pl bez wzmianki o produkcie w głosie.`;

  const effectiveSystemInstruction = req.systemPromptDirective?.trim()
    ? `${VIRAL_STRATEGY_INSTRUCTIONS}\n\nDODATKOWA DYREKTYWA SYSTEMOWA Z APLIKACJI:\n${req.systemPromptDirective.trim().slice(0, 1200)}`
    : VIRAL_STRATEGY_INSTRUCTIONS;

  const scriptResponseSchema = {
    type: Type.OBJECT,
    properties: {
      scriptTitle: { type: Type.STRING },
      sourceLabel: { type: Type.STRING },
      totalDurationSec: { type: Type.NUMBER },
      hookAnalysis: {
        type: Type.OBJECT,
        properties: {
          formulaUsed: { type: Type.STRING },
          formulaLabel: { type: Type.STRING },
          formatUsed: { type: Type.STRING },
          formatLabel: { type: Type.STRING },
          hookText: { type: Type.STRING },
          wordCount: { type: Type.INTEGER },
          hasConcreteNumber: { type: Type.BOOLEAN },
          triggersUsed: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          viralComplianceNote: { type: Type.STRING },
          hookAlternatives: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                angleLabel: { type: Type.STRING },
                hookText: { type: Type.STRING },
                voiceoverOpening: { type: Type.STRING },
                wordCount: { type: Type.INTEGER },
              },
              required: ['angleLabel', 'hookText', 'voiceoverOpening', 'wordCount'],
            },
          },
        },
        required: [
          'formulaUsed',
          'formulaLabel',
          'formatUsed',
          'formatLabel',
          'hookText',
          'wordCount',
          'hasConcreteNumber',
          'triggersUsed',
          'viralComplianceNote',
          'hookAlternatives',
        ],
      },
      hasMatchedOffer: { type: Type.BOOLEAN },
      ctaAlternatives: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            angleLabel: { type: Type.STRING },
            ctaOnScreenText: { type: Type.STRING },
            ctaVoiceoverPl: { type: Type.STRING },
            clip3BridgeLine: { type: Type.STRING },
          },
          required: ['angleLabel', 'ctaOnScreenText', 'ctaVoiceoverPl', 'clip3BridgeLine'],
        },
      },
      matchedOffer: {
        type: Type.OBJECT,
        properties: {
          offerId: { type: Type.STRING },
          title: { type: Type.STRING },
          categoryLabel: { type: Type.STRING },
          targetUrl: { type: Type.STRING },
          relevanceScore: { type: Type.INTEGER },
          relevanceReason: { type: Type.STRING },
          clip3BridgeLine: { type: Type.STRING },
          pinnedCommentText: { type: Type.STRING },
        },
        required: [
          'offerId',
          'title',
          'categoryLabel',
          'targetUrl',
          'relevanceScore',
          'relevanceReason',
          'clip3BridgeLine',
          'pinnedCommentText',
        ],
      },
      clips: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            index: { type: Type.INTEGER },
            startSec: { type: Type.NUMBER },
            endSec: { type: Type.NUMBER },
            targetDurationSec: { type: Type.NUMBER },
            role: { type: Type.STRING },
            roleLabel: { type: Type.STRING },
            visualCriteriaPl: { type: Type.STRING },
            negativeExclusions: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            stockSearchQueries: {
              type: Type.OBJECT,
              properties: {
                specific: { type: Type.STRING },
                metaphor: { type: Type.STRING },
                broad: { type: Type.STRING },
                polishQuery: { type: Type.STRING },
              },
              required: ['specific', 'metaphor', 'broad', 'polishQuery'],
            },
            onScreenText: { type: Type.STRING },
            voiceoverPl: { type: Type.STRING },
            estimatedSpeechSec: { type: Type.NUMBER },
            sourceLabel: { type: Type.STRING },
          },
          required: [
            'index',
            'startSec',
            'endSec',
            'targetDurationSec',
            'role',
            'roleLabel',
            'visualCriteriaPl',
            'negativeExclusions',
            'stockSearchQueries',
            'onScreenText',
            'voiceoverPl',
            'estimatedSpeechSec',
            'sourceLabel',
          ],
        },
      },
      fullVoiceoverPl: { type: Type.STRING },
      socialMeta: {
        type: Type.OBJECT,
        properties: {
          tiktok: {
            type: Type.OBJECT,
            properties: {
              caption: { type: Type.STRING },
              hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
            },
            required: ['caption', 'hashtags'],
          },
          youtubeShorts: {
            type: Type.OBJECT,
            properties: {
              title: { type: Type.STRING },
              caption: { type: Type.STRING },
              hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
            },
            required: ['title', 'caption', 'hashtags'],
          },
          instagramReels: {
            type: Type.OBJECT,
            properties: {
              caption: { type: Type.STRING },
              hashtags: { type: Type.ARRAY, items: { type: Type.STRING } },
            },
            required: ['caption', 'hashtags'],
          },
        },
        required: ['tiktok', 'youtubeShorts', 'instagramReels'],
      },
      automationPack: {
        type: Type.OBJECT,
        properties: {
          seoKeywords: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
          endScreenAndCards: {
            type: Type.OBJECT,
            properties: {
              cardHookText: { type: Type.STRING },
              endScreenCta: { type: Type.STRING },
              pinnedComment: { type: Type.STRING },
            },
            required: ['cardHookText', 'endScreenCta', 'pinnedComment'],
          },
          thumbnailConcept: {
            type: Type.OBJECT,
            properties: {
              visualMotif: { type: Type.STRING },
              overlayWords: { type: Type.STRING },
              contrastStyleNote: { type: Type.STRING },
            },
            required: ['visualMotif', 'overlayWords', 'contrastStyleNote'],
          },
          blogPostOutline: {
            type: Type.OBJECT,
            properties: {
              seoTitle: { type: Type.STRING },
              metaDescription: { type: Type.STRING },
              h2Sections: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              shortDraftPl: { type: Type.STRING },
              ctaUrl: { type: Type.STRING },
            },
            required: [
              'seoTitle',
              'metaDescription',
              'h2Sections',
              'shortDraftPl',
              'ctaUrl',
            ],
          },
          playlistRecommendation: {
            type: Type.OBJECT,
            properties: {
              playlistTitle: { type: Type.STRING },
              playlistDescription: { type: Type.STRING },
            },
            required: ['playlistTitle', 'playlistDescription'],
          },
          creatorCollabIdea: {
            type: Type.OBJECT,
            properties: {
              partnerNiche: { type: Type.STRING },
              formatLabel: { type: Type.STRING },
              conceptSummary: { type: Type.STRING },
            },
            required: ['partnerNiche', 'formatLabel', 'conceptSummary'],
          },
          communityPrompt: {
            type: Type.OBJECT,
            properties: {
              pinnedQuestion: { type: Type.STRING },
              pollOptions: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
            },
            required: ['pinnedQuestion', 'pollOptions'],
          },
          consistencyBatchPlan: {
            type: Type.OBJECT,
            properties: {
              batchVariants: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
              },
              automationNextStep: { type: Type.STRING },
            },
            required: ['batchVariants', 'automationNextStep'],
          },
        },
        required: [
          'seoKeywords',
          'endScreenAndCards',
          'thumbnailConcept',
          'blogPostOutline',
          'playlistRecommendation',
          'creatorCollabIdea',
          'communityPrompt',
          'consistencyBatchPlan',
        ],
      },
    },
    required: [
      'scriptTitle',
      'sourceLabel',
      'totalDurationSec',
      'hookAnalysis',
      'hasMatchedOffer',
      'ctaAlternatives',
      'clips',
      'fullVoiceoverPl',
      'socialMeta',
      'automationPack',
    ],
  };

  let scriptResult;
  try {
    scriptResult = await runWithGeminiFailover(
      scriptWorkContext,
      (ai) =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: userPrompt,
          config: {
            systemInstruction: effectiveSystemInstruction,
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            responseMimeType: 'application/json',
            responseSchema: scriptResponseSchema,
          },
        }),
      // A 503 is a provider-side transient error, not proof that the current
      // API key is exhausted. Still try the next key once before using the
      // lighter-model fallback.
      { timeoutMs: 22_000, maxTransientRetries: 1 },
    );
  } catch (primaryErr) {
    const check = isQuotaOrAuthError(primaryErr);
    const shouldFallbackToLite =
      primaryErr instanceof GeminiAllKeysExhaustedError ||
      isTransientServerError(primaryErr) ||
      check.isQuota ||
      check.raw.includes('504') ||
      check.raw.includes('DEADLINE_EXCEEDED');
    if (!shouldFallbackToLite) {
      throw primaryErr;
    }

    console.warn(
      '[Gemini Model Fallback] gemini-4-hydrogen przeciążony/wyczerpany — przełączam na gemini-3.1-flash-lite:',
      primaryErr instanceof Error ? primaryErr.message : String(primaryErr),
    );
    scriptResult = await runWithGeminiFailover(
      `${scriptWorkContext} [fallback gemini-3.1-flash-lite]`,
      (ai) =>
        ai.models.generateContent({
          model: 'gemini-3.1-flash-lite',
          contents: userPrompt,
          config: {
            systemInstruction: effectiveSystemInstruction,
            responseMimeType: 'application/json',
            responseSchema: scriptResponseSchema,
          },
        }),
      { bypassCooldown: true, timeoutMs: 25_000, maxTransientRetries: 1 },
    );
  }

  if (scriptResult.failoverNotice) {
    latestFailoverNotice = scriptResult.failoverNotice;
  }

  const response = scriptResult.data;
  const rawText = (response.text ?? '').trim();
  const strippedJson = rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const requestedSceneCount = req.sceneCountMode === '8' || req.sceneCountMode === 'auto' ? 8 : undefined;
  let parsed: GeneratedScript & { hasMatchedOffer?: boolean };
  try {
    parsed = JSON.parse(strippedJson || '{}') as GeneratedScript & {
      hasMatchedOffer?: boolean;
    };
  } catch {
    throw new Error('Model Gemini zwrócił niekompletną odpowiedź JSON. Kliknij „Generuj skrypt” ponownie.');
  }

  const countVoiceoverWords = (script: GeneratedScript): number =>
    (Array.isArray(script.clips) ? script.clips : [])
      .map((clip) => String(clip.voiceoverPl || '').trim())
      .join(' ')
      .split(/\s+/)
      .filter(Boolean).length;

  const countVoiceoverChars = (script: GeneratedScript): number =>
    (Array.isArray(script.clips) ? script.clips : [])
      .map((clip) => String(clip.voiceoverPl || '').trim())
      .join(' ')
      .length;

  // Rewrite long model output semantically instead of mechanically truncating sentences.
  const initialVoiceoverWords = countVoiceoverWords(parsed);
  const initialVoiceoverChars = countVoiceoverChars(parsed);
  const semanticVoiceoverTargetWords = 49;
  const semanticVoiceoverTargetChars = 355;
  const semanticMaxAcceptableWords = 52;
  if (
    initialVoiceoverWords > semanticVoiceoverTargetWords ||
    initialVoiceoverChars > semanticVoiceoverTargetChars
  ) {
    console.warn(
      `[Script QA] Scenariusz ma ${initialVoiceoverWords} słów (${initialVoiceoverChars} znaków) — uruchamiam semantyczną regenerację do ≤${semanticVoiceoverTargetWords} słów / ≤${semanticVoiceoverTargetChars} znaków.`,
    );

    const compactClipsSchema = {
      type: Type.OBJECT,
      properties: {
        clips: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              index: { type: Type.INTEGER },
              voiceoverPl: { type: Type.STRING },
              onScreenText: { type: Type.STRING },
            },
            required: ['index', 'voiceoverPl', 'onScreenText'],
          },
        },
      },
      required: ['clips'],
    };

    const runSemanticRewritePass = async (passLabel: string, goalWords: string, maxChars: number) => {
      const clipsForRewrite = (Array.isArray(parsed.clips) ? parsed.clips : []).map((clip, i) => ({
        index: clip.index ?? i + 1,
        role: clip.role,
        words: String(clip.voiceoverPl || '').trim().split(/\s+/).filter(Boolean).length,
        voiceoverPl: clip.voiceoverPl,
        onScreenText: clip.onScreenText,
      }));
      const targetPerScene = Math.max(4, Math.floor(40 / Math.max(1, clipsForRewrite.length)));
      const currentTotal = countVoiceoverWords(parsed);
      const currentChars = countVoiceoverChars(parsed);
      const compactRewritePrompt = `Skróć WYŁĄCZNIE teksty scen (voiceoverPl i onScreenText) tak, aby łączna suma słów w voiceoverPl WSZYSTKICH ${clipsForRewrite.length} scen zmieściła się w przedziale ${goalWords} słów (MAX ${maxChars} znaków łącznie).

TWARDE ZASADY:
- Zwróć dokładnie ${clipsForRewrite.length} scen o tych samych numerach "index".
- Obecna długość to ${currentTotal} słów (${currentChars} znaków) — polski lektor czyta to za wolno (>26s). Usuń zbędne przymiotniki i dopiski, zostawiając telegraficzne, mocne zdania!
- Scena 1 ("hook"): 4–5 słów (np. "STOP! Bitcoin runął osiem procent.").
- Sceny środkowe (2..${Math.max(2, clipsForRewrite.length - 1)}): dokładnie po ${targetPerScene}–${targetPerScene + 1} krótkie słowa na scenę.
- Ostatnia scena ("payoff_cta"): krótkie CTA max 7–8 słów (np. "Sprawdź na raport finansowy dwadzieścia cztery kropka pl.").
- Liczby, kwoty, procenty i domenę w voiceoverPl zapisz słownie po polsku.
- Nie ucinaj słów w pół zdania — każda scena musi być pełnym krótkim zdaniem.

=== SCENY DO SKRÓCENIA (${currentTotal} słów -> cel ${goalWords} słów) ===
${JSON.stringify(clipsForRewrite, null, 2)}`;

      const compactResult = await runWithGeminiFailover(
        `${scriptWorkContext} [${passLabel}]`,
        (ai) =>
          ai.models.generateContent({
            model: 'gemini-3.1-flash-lite',
            contents: compactRewritePrompt,
            config: {
              systemInstruction:
                'Jesteś bezkompromisowym redaktorem krótkich filmów 9:16. Skracasz voiceoverPl do 38–45 słów łącznie (<=330 znaków) dla całego filmu, po 4–5 słów na scenę, zachowując liczby i naturalne polskie zdania.',
              responseMimeType: 'application/json',
              responseSchema: compactClipsSchema,
            },
          }),
        { bypassCooldown: true, timeoutMs: 18_000, maxTransientRetries: 0 },
      );

      if (compactResult.failoverNotice) {
        latestFailoverNotice = compactResult.failoverNotice;
      }
      const compactRawText = (compactResult.data.text ?? '')
        .trim()
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/i, '')
        .trim();
      let rewrittenPayload: {
        clips?: Array<{ index?: number; voiceoverPl?: string; onScreenText?: string }>;
      };
      try {
        rewrittenPayload = JSON.parse(compactRawText || '{}') as {
          clips?: Array<{ index?: number; voiceoverPl?: string; onScreenText?: string }>;
        };
      } catch {
        throw new Error('Regeneracja krótszego scenariusza zwróciła niekompletny JSON. Spróbuj ponownie.');
      }

      if (
        !Array.isArray(rewrittenPayload.clips) ||
        rewrittenPayload.clips.length < (requestedSceneCount ?? Math.min(3, parsed.clips.length))
      ) {
        throw new Error('Regeneracja krótszego scenariusza nie zachowała wymaganej liczby scen. Spróbuj ponownie.');
      }

      parsed = {
        ...parsed,
        clips: parsed.clips.map((orig, idx) => {
          const match =
            rewrittenPayload.clips!.find((c) => c.index === (orig.index ?? idx + 1)) ??
            rewrittenPayload.clips![idx];
          const nextVo = String(match?.voiceoverPl || orig.voiceoverPl || '').trim();
          const nextOnScreen = String(match?.onScreenText || orig.onScreenText || '').trim();
          return {
            ...orig,
            voiceoverPl: nextVo,
            onScreenText: nextOnScreen,
          };
        }),
      };
    };

    await runSemanticRewritePass('semantic short-script rewrite', '38–45', 340);
    let compactWordCount = countVoiceoverWords(parsed);
    let compactCharCount = countVoiceoverChars(parsed);

    if (compactWordCount > semanticMaxAcceptableWords || compactCharCount > 380) {
      console.warn(
        `[Script QA] Po 1. przejściu scenariusz ma ${compactWordCount} słów (${compactCharCount} znaków) — uruchamiam szybką korektę docelową.`,
      );
      await runSemanticRewritePass('semantic tight pass-2', '35–42', 315);
      compactWordCount = countVoiceoverWords(parsed);
      compactCharCount = countVoiceoverChars(parsed);
    }

    if (compactWordCount > semanticMaxAcceptableWords) {
      throw new Error(
        `QA_BLOCKED: Regeneracja scenariusza nadal ma ${compactWordCount} słów zamiast maksymalnie ${semanticMaxAcceptableWords}. Nie skrócono tekstu mechanicznie. Spróbuj ponownie.`,
      );
    }
    console.info(`[Script QA] Regeneracja zakończona: ${compactWordCount} słów (${compactCharCount} znaków) lektora.`);
  }
  if (!parsed || !Array.isArray(parsed.clips) || parsed.clips.length < (requestedSceneCount ?? 3)) {
    throw new Error(
      requestedSceneCount
        ? 'Model Gemini nie wygenerował dokładnie wymaganych 8 scen. Spróbuj ponownie.'
        : 'Model Gemini nie wygenerował wymaganych scen skryptu (4–8 scen). Spróbuj ponownie.',
    );
  }

  const lockedCanonical =
    req.offerMode !== 'none' && req.lockedOfferId
      ? candidateOffers.find((c) => c.offer.id === req.lockedOfferId)?.offer ??
        catalog.offers.find((o) => o.id === req.lockedOfferId)
      : undefined;

  let matchedOffer =
    req.offerMode === 'none'
      ? null
      : parsed.matchedOffer ??
        (lockedCanonical
          ? {
              offerId: lockedCanonical.id,
              title: lockedCanonical.title,
              categoryLabel: lockedCanonical.categoryLabel,
              targetUrl: lockedCanonical.targetUrl,
              relevanceScore: 98,
              relevanceReason: `Ręcznie wybrana oferta docelowa: ${lockedCanonical.title}`,
              clip3BridgeLine:
                'Pełne zestawienie i aktualne warunki sprawdzisz na raport finansowy dwadzieścia cztery kropka pl.',
              pinnedCommentText:
                'Sprawdź aktualne warunki oferty w naszym zestawieniu 👉 https://raport-finansowy24.pl',
            }
          : null);

  if (matchedOffer && (lockedCanonical || candidateOffers.length > 0)) {
    const canonical =
      lockedCanonical ??
      candidateOffers.find((c) => c.offer.id === matchedOffer!.offerId)?.offer ??
      rankedOffers.find((c) => c.offer.id === matchedOffer!.offerId)?.offer ??
      candidateOffers[0]?.offer;

    if (canonical) {
      const cleanPinned = String(matchedOffer.pinnedCommentText || '')
        .replace(/https?:\/\/(?:tmlead\.pl|toomasz-money\.oferty-kredytowe\.pl)[^\s]*/gi, 'https://raport-finansowy24.pl')
        .trim();
      const pinnedHasMainDomain = cleanPinned.includes('raport-finansowy24.pl');
      matchedOffer = {
        ...matchedOffer,
        offerId: canonical.id,
        title: canonical.title,
        categoryLabel: canonical.categoryLabel,
        targetUrl: canonical.targetUrl,
        ...(canonical.logoUrl ? { logoUrl: canonical.logoUrl } : {}),
        ...(canonical.highlights ? { highlights: canonical.highlights } : {}),
        pinnedCommentText: pinnedHasMainDomain
          ? cleanPinned
          : `${cleanPinned} 👉 https://raport-finansowy24.pl`.trim(),
      };
    }
  }

  const normalizedAutomationPack = parsed.automationPack
    ? {
        ...parsed.automationPack,
        blogPostOutline: {
          ...parsed.automationPack.blogPostOutline,
          ctaUrl: 'https://raport-finansowy24.pl',
        },
      }
    : undefined;

  const sanitized = sanitizeGeneratedScriptClips((parsed.clips ?? []).slice(0, 8));
  const sourceLabel = /\b(zus|zakład ubezpieczeń społecznych|emerytur|rent|świadczeni|składek)\b/i.test(
    `${req.articleTitle} ${req.articleText}`,
  )
    ? 'Źródło: Bankier.pl / dane ZUS'
    : 'Źródło: Bankier.pl';
  let timeCursor = 0;
  const finalClips = sanitized.clips.map((c, idx, arr) => {
    const dur = Math.max(
      2.2,
      Math.min(6.5, Number(c.targetDurationSec) || c.estimatedSpeechSec || 3.4),
    );
    const startSec = Number(timeCursor.toFixed(1));
    const endSec = Number((timeCursor + dur).toFixed(1));
    timeCursor = endSec;
    const isFirst = idx === 0;
    const isLast = idx === arr.length - 1;
    const role = isFirst ? 'hook' : isLast ? 'payoff_cta' : c.role || 'fact';
    const hookVoiceover = isFirst ? strengthenGeneratedHookText(c.voiceoverPl) : c.voiceoverPl;
    const hookOnScreen = isFirst ? strengthenGeneratedHookText(c.onScreenText, 72) : c.onScreenText;
    const isFactualScene = role === 'fact' || role === 'proof' || role === 'context';
    return {
      ...c,
      index: idx + 1,
      role,
      startSec,
      endSec,
      targetDurationSec: Number(dur.toFixed(1)),
      ...(isFirst ? { voiceoverPl: hookVoiceover, onScreenText: hookOnScreen } : {}),
      negativeExclusions: Array.isArray(c.negativeExclusions) ? c.negativeExclusions : [],
      stockSearchQueries: c.stockSearchQueries || {
        specific: 'finance money banknotes',
        metaphor: 'financial planning desk',
        broad: 'finance',
        polishQuery: 'finanse pieniądze',
      },
      ...(isFactualScene ? { sourceLabel } : {}),
    };
  });

  const finalFullVoiceover =
    finalClips
      .map((c) => c.voiceoverPl.trim())
      .filter(Boolean)
      .join(' ') || parsed.fullVoiceoverPl;

  const normalizedHookText = strengthenGeneratedHookText(parsed.hookAnalysis?.hookText ?? '');
  const hookWords = normalizedHookText
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;

  return {
    scriptTitle: parsed.scriptTitle,
    sourceLabel,
    totalDurationSec: Number(timeCursor.toFixed(1)) || parsed.totalDurationSec || 18,
    hookAnalysis: {
      ...parsed.hookAnalysis,
      hookText: normalizedHookText,
      wordCount: hookWords || parsed.hookAnalysis.wordCount,
    },
    matchedOffer,
    ctaAlternatives: Array.isArray(parsed.ctaAlternatives) ? parsed.ctaAlternatives : [],
    clips: finalClips,
    fullVoiceoverPl: finalFullVoiceover,
    socialMeta: parsed.socialMeta,
    ...(normalizedAutomationPack ? { automationPack: normalizedAutomationPack } : {}),
    groundingSources,
    groundedFactsSummary,
    ...(latestFailoverNotice ? { failoverNotice: latestFailoverNotice } : {}),
  };
}
