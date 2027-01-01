import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  type CanonicalHookFormula,
  type CanonicalVideoFormat,
  type ClaimValidationReport,
  type CtaDecisionMode,
  type EditorialSceneRole,
  type FailoverNotice,
  type FinancialCalculation,
  type GeminiKeyQuotaSlotStatus,
  type GeminiModelCooldownInfo,
  type GeminiQuotaStatusResponse,
  type GeneratedScript,
  type GroundingSource,
  type MatchedOfferResult,
  type NewsFactItem,
  type OfferDecisionSnapshot,
  type OfferRelevanceAssessment,
  type OfferSnapshotCandidate,
  type SceneDataOrigin,
  type ScriptGenerationRequest,
  type StructuredOfferSnapshot,
} from '../src/types.ts';
import {
  inferEditorialRoleFromLegacyRole,
  validateEditorialCommercialClaims,
} from '../src/utils/claimValidator.ts';
import {
  evaluateCtaQuality,
  evaluateRetentionQa,
  hasConcreteHookSignal,
  normalizeCanonicalHookFormula,
  normalizeCanonicalVideoFormat,
  removeBareNumericTokens,
  RETENTION_QA_HARD_MAX_CHARS,
  RETENTION_QA_HARD_MAX_WORDS,
  RETENTION_QA_MAX_HOOK_WORDS,
  RETENTION_QA_TARGET_WORDS,
  sanitizeGeneratedScriptClips,
} from '../src/utils/scriptQa.ts';
import {
  getRetentionRepairWordBudget,
  getSemanticRewriteMiddleSceneTarget,
  shouldRunSemanticFinalRepair,
} from './semanticLengthQa.ts';
import { evaluateGeneratorPreRenderQa } from './generatorQa.ts';
import {
  buildStructuredNewsFacts,
  resolveHookNewsAttribution,
  selectNewsFactIdsForText,
  validateEditorialSourceGrounding,
} from './editorialFacts.ts';
import {
  extractCanonicalNumericTokens,
  getCanonicalTokensForFact,
  matchNumericTokenAgainstPool,
} from '../src/utils/numericClaims.ts';
import { reproduceCalculation } from './financialCalculator.ts';
import { selectProofScenePromotionIndices } from './sceneQaNormalization.ts';
import {
  AFFILIATE_CAPTION_DISCLOSURE_NOTICE,
  resolveOfferDecisionSnapshot,
  resolveOfferDecisionSyncFromCatalog,
  validateEndCardReadability,
} from './offerDecision.ts';
import { selectRelevantHandyOffers } from './handyOffers.ts';

export function isEditorialCommercialV2Enabled(): boolean {
  const raw = String(process.env.EDITORIAL_COMMERCIAL_INTELLIGENCE_V2 ?? 'true')
    .trim()
    .toLowerCase();
  return raw !== 'false' && raw !== '0' && raw !== 'off';
}

export interface GeminiKeySlot {
  index: number;
  envName: string;
  label: string;
  keySuffix: string;
  apiKey: string;
  /** Google Cloud project that owns the key; Gemini quotas are project-scoped. */
  quotaProjectId: string | null;
  /** Explicit project group, or an isolated per-key fallback until mapped. */
  quotaGroupId: string;
  quotaProjectConfigured: boolean;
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

export type GeminiCallScope = 'standard';
export type GeminiQuotaKind = 'per_minute' | 'per_token' | 'per_day' | 'limit_zero' | 'auth' | 'quota';

export interface GeminiFailoverOptions {
  scope?: GeminiCallScope;
  model?: string;
  skipIfAllCooling?: boolean;
  bypassCooldown?: boolean;
  apiVersion?: string;
  timeoutMs?: number;
  deadlineAt?: number;
  maxTransientRetries?: number;
}

const QUOTA_COOLDOWN_MS = 60_000;
const LIMIT_ZERO_COOLDOWN_MS = 6 * 60 * 60_000;
// Google quotas are project-scoped, not API-key-scoped. Multiple keys mapped to
// one project share cooldowns and RPM pacing for the same model/scope.
const MAX_QUOTA_COOLDOWN_MS = 24 * 60 * 60_000;
const AUTH_COOLDOWN_MS = 10 * 60_000;
const DEFAULT_CALL_TIMEOUT_MS = 28_000;
const MIN_GLOBAL_GAP_MS = 350;
const MIN_PROJECT_GAP_MS = 2_000;
const RPM_WINDOW_MS = 60_000;
const MAX_RPM_PER_PROJECT = 10;
const FAILOVER_BACKOFF_MS = 350;
const MAX_QUEUE_SIZE = 24;

interface ModelCooldownRecord {
  slotIndex: number;
  quotaGroupId: string;
  model: string;
  scope: GeminiCallScope;
  until: number;
  isAuth: boolean;
  quotaKind: GeminiQuotaKind;
  message: string;
}

const PERMANENT_AUTH_TTL_MS = 60 * 60_000;
const modelCooldowns = new Map<string, ModelCooldownRecord>();
const lastSlotDispatchAt = new Map<string, number>();
const slotDispatchHistory = new Map<string, number[]>();
const permanentlyInvalidAuthByEnv = new Map<string, { until: number; message: string }>();
let lastGlobalDispatchAt = 0;
let roundRobinCursor = 0;
let hasLoggedKeyPoolSummary = false;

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

function getSlotEnvName(slotIndex: number): string {
  const slot = getGeminiKeyPool().find((candidate) => candidate.index === slotIndex);
  return slot?.envName ?? `unmapped-slot:${slotIndex}`;
}

function getQuotaGroupIdForSlot(slotIndex: number): string {
  const slot = getGeminiKeyPool().find((candidate) => candidate.index === slotIndex);
  return slot?.quotaGroupId ?? `unmapped-slot:${slotIndex}`;
}

function getAuthBucketOwner(slotIndex: number): string {
  return `auth-env:${getSlotEnvName(slotIndex)}`;
}

function pruneExpiredAuthBlocks(now = Date.now()): void {
  for (const [envName, entry] of permanentlyInvalidAuthByEnv.entries()) {
    if (entry.until <= now) {
      permanentlyInvalidAuthByEnv.delete(envName);
    }
  }
}

function getActivePermanentAuthBlock(
  envName: string,
  now = Date.now(),
): { until: number; message: string } | undefined {
  const entry = permanentlyInvalidAuthByEnv.get(envName);
  if (!entry) return undefined;
  if (entry.until <= now) {
    permanentlyInvalidAuthByEnv.delete(envName);
    return undefined;
  }
  return entry;
}

function pruneSlotHistory(quotaGroupId: string, now: number): number[] {
  const cutoff = now - RPM_WINDOW_MS;
  const existing = slotDispatchHistory.get(quotaGroupId) ?? [];
  const pruned = existing.filter((ts) => ts > cutoff);
  if (pruned.length !== existing.length) {
    slotDispatchHistory.set(quotaGroupId, pruned);
  }
  return pruned;
}

function getQuotaGroupPacingWaitMs(quotaGroupId: string, now = Date.now()): number {
  const lastSlotAt = lastSlotDispatchAt.get(quotaGroupId) ?? 0;
  const keyGapWait = Math.max(0, lastSlotAt + MIN_PROJECT_GAP_MS - now);
  const history = pruneSlotHistory(quotaGroupId, now);
  const rpmWait =
    history.length >= MAX_RPM_PER_PROJECT
      ? Math.max(0, history[0] + RPM_WINDOW_MS - now)
      : 0;
  return Math.max(keyGapWait, rpmWait);
}

function getSlotPacingWaitMs(slotIndex: number, now = Date.now()): number {
  const globalWait = Math.max(0, lastGlobalDispatchAt + MIN_GLOBAL_GAP_MS - now);
  return Math.max(globalWait, getQuotaGroupPacingWaitMs(getQuotaGroupIdForSlot(slotIndex), now));
}

// Reserve per-project and global dispatch windows separately. One exhausted
// project's RPM window must not block another independent Google project.
let quotaGroupThrottleReservationQueue: Promise<void> = Promise.resolve();
let globalThrottleReservationQueue: Promise<void> = Promise.resolve();

export async function acquireSlotThrottle(
  slotIndex: number,
  extraBackoffMs = 0,
): Promise<void> {
  const quotaGroupId = getQuotaGroupIdForSlot(slotIndex);
  const quotaGroupReservation = quotaGroupThrottleReservationQueue.then(() => {
    const now = Date.now();
    const waitMs = Math.max(
      getQuotaGroupPacingWaitMs(quotaGroupId, now),
      Math.max(0, extraBackoffMs),
    );
    const reservedAt = now + waitMs;
    lastSlotDispatchAt.set(quotaGroupId, reservedAt);
    const history = pruneSlotHistory(quotaGroupId, now);
    history.push(reservedAt);
    slotDispatchHistory.set(quotaGroupId, history);
    return waitMs;
  });
  quotaGroupThrottleReservationQueue = quotaGroupReservation.then(() => undefined, () => undefined);
  const keyWaitMs = await quotaGroupReservation;
  if (keyWaitMs > 0) await sleep(keyWaitMs);

  const globalReservation = globalThrottleReservationQueue.then(() => {
    const now = Date.now();
    const waitMs = Math.max(0, lastGlobalDispatchAt + MIN_GLOBAL_GAP_MS - now);
    lastGlobalDispatchAt = now + waitMs;
    return waitMs;
  });
  globalThrottleReservationQueue = globalReservation.then(() => undefined, () => undefined);
  const globalWaitMs = await globalReservation;
  if (globalWaitMs > 0) await sleep(globalWaitMs);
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
    minKeyGapMs: MIN_PROJECT_GAP_MS,
    maxRpmPerKey: MAX_RPM_PER_PROJECT,
  };
}

function normalizeModelKey(model?: string): string {
  const cleaned = model?.trim();
  return cleaned && cleaned.length > 0 ? cleaned : 'default';
}

function getCooldownBucketKey(
  quotaGroupId: string,
  model?: string,
  scope: GeminiCallScope = 'standard',
): string {
  return `${quotaGroupId}::${scope}::${normalizeModelKey(model)}`;
}

function pruneExpiredCooldowns(now = Date.now()): void {
  for (const [key, record] of modelCooldowns.entries()) {
    if (record.until <= now) {
      modelCooldowns.delete(key);
    }
  }
}

function getSlotCooldownRecord(
  slotIndex: number,
  model?: string,
  scope: GeminiCallScope = 'standard',
  now = Date.now(),
): ModelCooldownRecord | undefined {
  const quotaGroupId = getQuotaGroupIdForSlot(slotIndex);
  const projectBucketKey = getCooldownBucketKey(quotaGroupId, model, scope);
  const keyBucketKey = getCooldownBucketKey(getAuthBucketOwner(slotIndex), model, scope);
  const records = [modelCooldowns.get(keyBucketKey), modelCooldowns.get(projectBucketKey)];
  for (const record of records) {
    if (!record) continue;
    if (record.until <= now) {
      modelCooldowns.delete(
        record.isAuth ? keyBucketKey : projectBucketKey,
      );
      continue;
    }
    return record;
  }
  return undefined;
}

function getActiveSlotCooldownRecords(
  slotIndex: number,
  now = Date.now(),
): ModelCooldownRecord[] {
  pruneExpiredCooldowns(now);
  const quotaGroupId = getQuotaGroupIdForSlot(slotIndex);
  const authOwner = getAuthBucketOwner(slotIndex);
  const records: ModelCooldownRecord[] = [];
  for (const [bucketKey, record] of modelCooldowns.entries()) {
    if (
      record.until > now &&
      (record.isAuth
        ? bucketKey.startsWith(`${authOwner}::`)
        : record.quotaGroupId === quotaGroupId)
    ) {
      records.push(record);
    }
  }
  records.sort((a, b) => a.until - b.until);
  return records;
}

export function getGeminiQuotaStatus(): GeminiQuotaStatusResponse {
  const pool = getGeminiKeyPool();
  const now = Date.now();
  pruneExpiredCooldowns(now);
  pruneExpiredAuthBlocks(now);

  const coolingModelKeys = new Set<string>();
  const keys: GeminiKeyQuotaSlotStatus[] = pool.map((slot) => {
    const history = pruneSlotHistory(slot.quotaGroupId, now);
    const usedInWindow = history.length;
    const oldestTs = history[0];
    const windowResetInSec =
      oldestTs !== undefined
        ? Math.max(1, Math.ceil((oldestTs + RPM_WINDOW_MS - now) / 1000))
        : 0;

    const activeCooldowns = getActiveSlotCooldownRecords(slot.index, now);
    const modelCooldownInfos: GeminiModelCooldownInfo[] = activeCooldowns.map((rec) => {
      coolingModelKeys.add(`${rec.scope}:${rec.model}`);
      return {
        model: rec.model,
        scope: rec.scope,
        quotaKind: rec.quotaKind,
        cooldownRemainingSec: Math.max(1, Math.ceil((rec.until - now) / 1000)),
        ...(rec.message ? { message: rec.message } : {}),
      };
    });

    const standardCooldowns = activeCooldowns.filter((r) => r.scope === 'standard');

    const permAuthBlock = getActivePermanentAuthBlock(slot.envName, now);
    const isPermInvalid = Boolean(permAuthBlock);
    const defaultStd = standardCooldowns.find((r) => r.model === 'default');
    const primaryStd = standardCooldowns.find((r) => r.model === 'gemini-4-hydrogen');
    const liteStd = standardCooldowns.find((r) => r.model === 'gemini-3.1-flash-lite');

    // A slot is only globally blocked for standard text when its key is invalid
    // or both the primary model and Flash Lite fallback (or the 'default' bucket) are cooling.
    const blockingStdRecords = isPermInvalid
      ? []
      : defaultStd
      ? [defaultStd]
      : primaryStd && liteStd
      ? [primaryStd, liteStd]
      : [];

    const cooldownUntil = permAuthBlock
      ? permAuthBlock.until
      : blockingStdRecords.length > 0
      ? Math.min(...blockingStdRecords.map((r) => r.until))
      : 0;
    const cooldownRemainingSec =
      cooldownUntil > now ? Math.max(1, Math.ceil((cooldownUntil - now) / 1000)) : 0;

    const pacingWaitMs = getSlotPacingWaitMs(slot.index, now);

    let status: 'ready' | 'throttled' | 'cooldown' = 'ready';
    if (cooldownRemainingSec > 0) {
      status = 'cooldown';
    } else if (usedInWindow >= MAX_RPM_PER_PROJECT || pacingWaitMs > 0) {
      status = 'throttled';
    }

    const pacingSec = pacingWaitMs > 0 ? Math.max(1, Math.ceil(pacingWaitMs / 1000)) : 0;
    const nextResetSec =
      cooldownRemainingSec > 0
        ? cooldownRemainingSec
        : usedInWindow >= MAX_RPM_PER_PROJECT
        ? windowResetInSec
        : Math.max(windowResetInSec, pacingSec);

    const slotErrMessage = permAuthBlock
      ? permAuthBlock.message || 'Nieprawidłowy klucz API (401/403).'
      : blockingStdRecords[0]?.message;

    return {
      index: slot.index,
      envName: slot.envName,
      label: slot.label,
      keySuffix: slot.keySuffix,
      quotaProjectConfigured: slot.quotaProjectConfigured,
      usedInWindow,
      maxRpm: MAX_RPM_PER_PROJECT,
      status,
      windowResetInSec,
      cooldownRemainingSec,
      nextResetSec,
      ...(slotErrMessage && cooldownRemainingSec > 0
        ? { lastError: slotErrMessage }
        : {}),
      ...(modelCooldownInfos.length > 0 ? { modelCooldowns: modelCooldownInfos } : {}),
    };
  });

  const activeKeysCount = keys.filter((k) => k.status !== 'cooldown').length;
  const anyModelCoolingCount = keys.filter(
    (k) => (k.modelCooldowns?.length ?? 0) > 0 || k.status === 'cooldown',
  ).length;
  const quotaGroups = [...new Set(pool.map((slot) => slot.quotaGroupId))];
  const usedInWindowTotal = quotaGroups.reduce(
    (total, quotaGroupId) => total + pruneSlotHistory(quotaGroupId, now).length,
    0,
  );
  const quotaProjectGroupsCount = quotaGroups.length;
  const unmappedKeysCount = pool.filter((slot) => !slot.quotaProjectConfigured).length;
  const capacityTotal = quotaProjectGroupsCount * MAX_RPM_PER_PROJECT;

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
    quotaProjectGroupsCount,
    unmappedKeysCount,
    coolingModelsCount: coolingModelKeys.size,
    anyModelCoolingCount,
    queuedCount: requestQueue.length,
    isQueueRunning,
    windowSec: Math.round(RPM_WINDOW_MS / 1000),
    nextResetSec,
    keys,
    serverTimeIso: new Date(now).toISOString(),
  };
}

function maskKeySuffix(apiKey: string): string {
  return apiKey.length >= 4 ? apiKey.slice(-4) : '****';
}

function normalizeEnvValue(raw?: string): string {
  return (raw ?? '')
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .trim();
}

function scanGeminiEnvCandidates(): {
  pool: GeminiKeySlot[];
  duplicates: Array<{ duplicateEnvName: string; primaryEnvName: string; keySuffix: string }>;
} {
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

  candidates.sort(
    (a, b) => a.order - b.order || a.envName.localeCompare(b.envName),
  );

  const pool: GeminiKeySlot[] = [];
  const seenKeys = new Map<string, string>();
  const duplicates: Array<{
    duplicateEnvName: string;
    primaryEnvName: string;
    keySuffix: string;
  }> = [];

  for (const c of candidates) {
    const trimmed = normalizeEnvValue(c.raw);
    if (!trimmed) continue;
    const existingEnv = seenKeys.get(trimmed);
    if (existingEnv) {
      duplicates.push({
        duplicateEnvName: c.envName,
        primaryEnvName: existingEnv,
        keySuffix: maskKeySuffix(trimmed),
      });
      continue;
    }
    seenKeys.set(trimmed, c.envName);
    const projectEnvName = c.envName.replace(/^GEMINI_API_KEY/, 'GEMINI_PROJECT_ID');
    const quotaProjectId = normalizeEnvValue(process.env[projectEnvName]) || null;
    pool.push({
      index: pool.length,
      envName: c.envName,
      label: `Klucz #${c.order} (${c.envName})`,
      keySuffix: maskKeySuffix(trimmed),
      apiKey: trimmed,
      quotaProjectId,
      quotaGroupId: quotaProjectId
        ? `project:${quotaProjectId.toLowerCase()}`
        : `unmapped-key:${c.envName}`,
      quotaProjectConfigured: Boolean(quotaProjectId),
    });
  }

  return { pool, duplicates };
}

export function logGeminiKeyPoolStartupSummary(force = false): void {
  if (hasLoggedKeyPoolSummary && !force) return;
  hasLoggedKeyPoolSummary = true;
  const { pool, duplicates } = scanGeminiEnvCandidates();
  if (pool.length === 0) {
    console.warn(
      '[Gemini Pool][UWAGA] Brak skonfigurowanych kluczy GEMINI_API_KEY / GEMINI_API_KEY_<numer> w środowisku serwera.',
    );
    return;
  }
  const slotSummary = pool
    .map((slot) => slot.envName)
    .join(', ');
  const mappedCount = pool.filter((slot) => slot.quotaProjectConfigured).length;
  const uniqueQuotaGroups = new Set(pool.map((slot) => slot.quotaGroupId)).size;
  console.info(
    `[Gemini Pool] Załadowano ${pool.length} unikalnych kluczy API (${uniqueQuotaGroups} grup limitów projektu, ${mappedCount}/${pool.length} kluczy jawnie zmapowanych): ${slotSummary}`,
  );
  if (mappedCount < pool.length) {
    const missingMapping = pool
      .filter((slot) => !slot.quotaProjectConfigured)
      .map((slot) => slot.envName.replace(/^GEMINI_API_KEY/, 'GEMINI_PROJECT_ID'))
      .join(', ');
    console.warn(
      `[Gemini Pool][CONFIG] Brak identyfikatorów projektów Google dla: ${missingMapping}. Do czasu ustawienia GEMINI_PROJECT_ID[_N] limity są traktowane per klucz, więc rotacja między kluczami z tego samego projektu może ponawiać ten sam limit.`,
    );
  }
  if (duplicates.length > 0) {
    console.warn(
      `[Gemini Pool][UWAGA] Wykryto duplikaty wartości kluczy (pominięto w puli): ${duplicates
        .map((d) => `${d.duplicateEnvName}==${d.primaryEnvName}`)
        .join(', ')}`,
    );
  }
}

export function getGeminiKeyPool(): GeminiKeySlot[] {
  return scanGeminiEnvCandidates().pool;
}

/**
 * Return all configured key-slot indices that consume the same Google Cloud
 * project quota as the supplied slot. This is used by callers with their own
 * failover loop (for example Gemini Live) to avoid retrying a second key from
 * a project that has already returned 429.
 */
export function getGeminiQuotaGroupSlotIndices(slotIndex: number): number[] {
  const pool = getGeminiKeyPool();
  const slot = pool.find((candidate) => candidate.index === slotIndex);
  if (!slot) return [slotIndex];
  return pool
    .filter((candidate) => candidate.quotaGroupId === slot.quotaGroupId)
    .map((candidate) => candidate.index);
}

/**
 * Iterate a precomputed slot ordering while consulting the live tried set.
 * Additions to triedSlotIndices during the loop are observed before the next
 * yielded slot, which prevents a stale ordered array from retrying a project
 * that has just returned 429.
 */
export function* iterateUntriedGeminiSlots<T extends { index: number }>(
  orderedSlots: readonly T[],
  triedSlotIndices: ReadonlySet<number>,
): Generator<T, void, undefined> {
  for (const slot of orderedSlots) {
    if (!triedSlotIndices.has(slot.index)) {
      yield slot;
    }
  }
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
      timeout: timeoutMs + 5_000,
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

function toSafeGeminiErrorValue(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === 'string') {
    return value.slice(0, 4_000).replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]');
  }
  if (
    value === null ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  ) {
    return value;
  }
  if (typeof value !== 'object' || depth > 8) return undefined;
  if (seen.has(value as object)) return '[circular error detail]';
  seen.add(value as object);

  if (Array.isArray(value)) {
    return value
      .slice(0, 30)
      .map((item) => toSafeGeminiErrorValue(item, depth + 1, seen));
  }

  const record = value as Record<string, unknown>;
  const fields = [
    'name', 'message', 'status', 'statusCode', 'code',
    'details', 'errorDetails', 'error', 'cause',
    'response', 'body', 'data', 'metadata',
    'violations', 'quotaMetric', 'quotaId', 'quotaValue', 'retryDelay',
    '@type', 'reason', 'domain', 'metadata',
  ];
  const output: Record<string, unknown> = {};
  for (const field of fields) {
    if (field in record) {
      const safeValue = toSafeGeminiErrorValue(record[field], depth + 1, seen);
      if (safeValue !== undefined) output[field] = safeValue;
    }
  }
  return output;
}

function getGeminiErrorDiagnosticText(value: unknown): string {
  if (typeof value === 'string') {
    return value.replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]');
  }
  if (!value || typeof value !== 'object') return String(value ?? '');
  const record = value as Record<string, unknown>;
  const message = value instanceof Error ? value.message : record.message;
  const safePayload = toSafeGeminiErrorValue(value);
  let serialized = '';
  try {
    serialized = JSON.stringify(safePayload);
  } catch {
    serialized = '';
  }
  return [typeof message === 'string' ? message : '', serialized]
    .filter(Boolean)
    .join('\n')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]');
}

function extractHttpStatusCodes(
  value: unknown,
  codes = new Set<number>(),
  depth = 0,
  seen = new WeakSet<object>(),
): Set<number> {
  if (!value || typeof value !== 'object' || depth > 8) return codes;
  if (seen.has(value as object)) return codes;
  seen.add(value as object);
  if (Array.isArray(value)) {
    for (const item of value) extractHttpStatusCodes(item, codes, depth + 1, seen);
    return codes;
  }
  const record = value as Record<string, unknown>;
  for (const field of ['status', 'statusCode', 'code']) {
    const candidate = record[field];
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 400 && candidate <= 599) {
      codes.add(candidate);
    } else if (typeof candidate === 'string' && /^\d{3}$/.test(candidate.trim())) {
      const parsed = Number(candidate.trim());
      if (parsed >= 400 && parsed <= 599) codes.add(parsed);
    }
  }
  for (const field of ['error', 'response', 'data', 'body', 'cause', 'details', 'errorDetails']) {
    if (field in record) extractHttpStatusCodes(record[field], codes, depth + 1, seen);
  }
  return codes;
}

function hasTextHttpStatusCode(raw: string, statusCode: number): boolean {
  const escaped = String(statusCode);
  return new RegExp(
    `(?:\\bHTTP(?:\\/\\d(?:\\.\\d)?)?\\s+|["']?(?:status|statusCode|code)["']?\\s*[:=]\\s*["']?|^\\s*)${escaped}(?=$|[\\s:;,.)\\]}"'])`,
    'im',
  ).test(raw);
}

export function isQuotaOrAuthError(err: unknown): { match: boolean; isQuota: boolean; isAuth: boolean; raw: string } {
  const raw = getGeminiErrorDiagnosticText(err).replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]');
  const statusCodes = extractHttpStatusCodes(err);
  const has429Code = statusCodes.has(429) || hasTextHttpStatusCode(raw, 429);
  const has401Code = statusCodes.has(401) || hasTextHttpStatusCode(raw, 401);
  const has403Code = statusCodes.has(403) || hasTextHttpStatusCode(raw, 403);
  const hasInvalidKeySignal = isInvalidApiKeyError(raw);
  const hasResourceExhausted = /\bRESOURCE_EXHAUSTED\b/.test(raw);
  const hasQuotaWord = /\bquota(?:\s+(?:exceeded|exhausted|value|metric|id)|Value|Metric|Id)\b|\btoo many requests\b|\brate limit\b/i.test(raw);

  const rawIsQuota = has429Code || hasResourceExhausted || hasQuotaWord;
  const rawIsAuth =
    has401Code ||
    has403Code ||
    /\bUNAUTHENTICATED\b/.test(raw) ||
    /\bPERMISSION_DENIED\b/.test(raw) ||
    hasInvalidKeySignal;

  // Resolve mixed signals cleanly: an explicit 429 / RESOURCE_EXHAUSTED without
  // invalid-key indicators is a project-level quota error, not a key auth error.
  const isQuota = rawIsQuota && !hasInvalidKeySignal;
  const isAuth =
    rawIsAuth &&
    !(has429Code || hasResourceExhausted) &&
    !(rawIsQuota && !has401Code && !/\bPERMISSION_DENIED\b/.test(raw) && !hasInvalidKeySignal);
  return { match: isQuota || isAuth, isQuota, isAuth, raw };
}

function isInvalidApiKeyError(raw: string): boolean {
  return (
    raw.includes('API_KEY_INVALID') ||
    raw.includes('UNAUTHENTICATED') ||
    /invalid\s+(google\s+)?api[ _-]?key/i.test(raw) ||
    raw.toLowerCase().includes('api key not valid') ||
    raw.includes('ACCESS_TOKEN_TYPE_UNSUPPORTED')
  );
}

function isTransientServerError(err: unknown): boolean {
  const raw = getGeminiErrorDiagnosticText(err);
  const statusCodes = extractHttpStatusCodes(err);
  return (
    statusCodes.has(500) ||
    statusCodes.has(502) ||
    statusCodes.has(503) ||
    statusCodes.has(504) ||
    hasTextHttpStatusCode(raw, 500) ||
    hasTextHttpStatusCode(raw, 502) ||
    hasTextHttpStatusCode(raw, 503) ||
    hasTextHttpStatusCode(raw, 504) ||
    /\bINTERNAL\b/.test(raw) ||
    /\bBAD_GATEWAY\b/.test(raw) ||
    /\bDEADLINE_EXCEEDED\b/.test(raw) ||
    /\bUNAVAILABLE\b/.test(raw) ||
    raw.includes('Przekroczono czas oczekiwania') ||
    raw.toLowerCase().includes('timed out') ||
    raw.toLowerCase().includes('bad gateway') ||
    raw.toLowerCase().includes('internal server error') ||
    raw.toLowerCase().includes('high demand') ||
    raw.toLowerCase().includes('temporarily unavailable')
  );
}

export function shouldFallbackToLiteModel(err: unknown): boolean {
  // Switching models immediately repeats the grounded request across every key
  // and can consume another independent quota window. Only transient provider
  // availability failures may fall back to Flash Lite.
  const check = isQuotaOrAuthError(err);
  if (check.isQuota || check.isAuth || err instanceof GeminiAllKeysExhaustedError) {
    return false;
  }
  return isTransientServerError(err) || check.raw.includes('504') || check.raw.includes('DEADLINE_EXCEEDED');
}

interface QuotaDiagnostics {
  quotaKind: GeminiQuotaKind;
  quotaMetric?: string;
  quotaId?: string;
  quotaValue?: string;
  retryDelay?: string;
  retryDelayMs: number;
  readableMessage: string;
}

function extractBalancedJsonObjects(text: string): string[] {
  const results: string[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inString) {
      if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        results.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return results;
}

export function extractQuotaDiagnostics(
  raw: unknown,
  isAuthError = false,
): QuotaDiagnostics {
  const sanitized = getGeminiErrorDiagnosticText(raw)
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]')
    .trim();
  let quotaMetric: string | undefined;
  let quotaId: string | undefined;
  let quotaValue: string | undefined;
  let retryDelay: string | undefined;
  let retryDelayMs = 0;
  let readableMessage = sanitized.slice(0, 280);

  const findProviderError = (
    value: unknown,
    depth = 0,
    seen = new WeakSet<object>(),
  ): Record<string, unknown> | undefined => {
    if (!value || typeof value !== 'object' || depth > 8) return undefined;
    if (seen.has(value as object)) return undefined;
    seen.add(value as object);
    if (Array.isArray(value)) {
      for (const item of value) {
        const found = findProviderError(item, depth + 1, seen);
        if (found) return found;
      }
      return undefined;
    }
    const record = value as Record<string, unknown>;
    if (record.error && typeof record.error === 'object') {
      return record.error as Record<string, unknown>;
    }
    for (const field of ['response', 'data', 'body', 'cause', 'details', 'errorDetails']) {
      const found = findProviderError(record[field], depth + 1, seen);
      if (found) return found;
    }
    if (
      typeof record.message === 'string' &&
      record.message.includes('{') &&
      depth < 6
    ) {
      for (const candidateJson of extractBalancedJsonObjects(record.message)) {
        try {
          const parsedNested = JSON.parse(candidateJson) as unknown;
          const nested = findProviderError(parsedNested, depth + 1, seen);
          if (nested) return nested;
        } catch {
          // ignore invalid nested json
        }
      }
    }
    return undefined;
  };

  let errObj = findProviderError(raw);
  if (!errObj) {
    for (const candidateJson of extractBalancedJsonObjects(sanitized)) {
      try {
        const parsed = JSON.parse(candidateJson) as unknown;
        errObj = findProviderError(parsed);
        if (errObj) break;
      } catch {
        // ignore invalid json block and try next candidate
      }
    }
  }

  if (errObj) {
    const parts: string[] = [];
    if (errObj.code || errObj.status) {
      parts.push(`HTTP ${errObj.code ?? ''} ${errObj.status ?? ''}`.trim());
    }
    const details = Array.isArray(errObj.details) ? errObj.details : [];
    for (const d of details) {
      if (!d || typeof d !== 'object') continue;
      const detailRec = d as Record<string, unknown>;
      const violations = Array.isArray(detailRec.violations)
        ? (detailRec.violations as Array<Record<string, unknown>>)
        : [];
      for (const v of violations) {
        const metric = v.quotaMetric ? String(v.quotaMetric).split('/').pop() : '';
        const id = v.quotaId ? String(v.quotaId) : '';
        const val = v.quotaValue !== undefined ? String(v.quotaValue) : '';
        if (!quotaMetric && metric) quotaMetric = metric;
        if (!quotaId && id) quotaId = id;
        if (quotaValue === undefined && val) quotaValue = val;
        const info = [metric, id, val ? `limit=${val}` : ''].filter(Boolean).join(', ');
        if (info) parts.push(`[${info}]`);
      }
      if (typeof detailRec.retryDelay === 'string' && detailRec.retryDelay) {
        retryDelay = detailRec.retryDelay;
        const secMatch = detailRec.retryDelay.match(/(\d+(?:\.\d+)?)s/i);
        if (secMatch) {
          retryDelayMs = Math.max(retryDelayMs, Math.ceil(Number(secMatch[1]) * 1000));
        }
        parts.push(`retry ${detailRec.retryDelay}`);
      }
    }
    const cleanMsg = String(errObj.message || '')
      .replace(/For more information on this error, head to:.*$/s, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (cleanMsg) parts.push(cleanMsg);
    const combined = parts.join(' — ');
    if (combined) readableMessage = combined.slice(0, 280);
  }

  if (retryDelayMs === 0) {
    const retryMatch =
      sanitized.match(/retryDelay["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)s/i) ??
      sanitized.match(/retry in\s+(\d+(?:\.\d+)?)s/i);
    if (retryMatch) {
      retryDelay = `${retryMatch[1]}s`;
      retryDelayMs = Math.ceil(Number(retryMatch[1]) * 1000);
    }
  }

  const combinedText = `${quotaId ?? ''} ${quotaMetric ?? ''} ${sanitized}`;
  let quotaKind: GeminiQuotaKind = 'quota';
  if (isAuthError) {
    quotaKind = 'auth';
  } else if (
    quotaValue === '0' ||
    /\blimit\s*[:=]\s*0\b/i.test(combinedText) ||
    /\bquotaValue["']?\s*[:=]\s*["']?0\b/i.test(sanitized)
  ) {
    quotaKind = 'limit_zero';
  } else if (/PerDay|GenerateRequestsPerDay|RequestsPerDay/i.test(combinedText)) {
    quotaKind = 'per_day';
  } else if (/PerToken|TokensPerMinute|InputTokensPerModel|OutputTokensPerModel|TPM/i.test(combinedText)) {
    quotaKind = 'per_token';
  } else if (/PerMinute|GenerateRequestsPerMinute|RequestsPerMinute|RPM/i.test(combinedText)) {
    quotaKind = 'per_minute';
  }

  return {
    quotaKind,
    quotaMetric,
    quotaId,
    quotaValue,
    retryDelay,
    retryDelayMs,
    readableMessage,
  };
}

export function formatReadableGeminiError(raw: string): string {
  return extractQuotaDiagnostics(raw).readableMessage;
}

function formatQuotaKindLabelPl(kind: GeminiQuotaKind): string {
  switch (kind) {
    case 'limit_zero':
      return 'limit=0 (model niedostępny w tej puli/koncie)';
    case 'per_day':
      return 'wyczerpany limit dzienny (PerDay)';
    case 'per_token':
      return 'limit tokenów (TPM)';
    case 'per_minute':
      return 'chwilowy limit minutowy (PerMinute)';
    case 'auth':
      return 'błąd autoryzacji (401/403)';
    default:
      return 'limit 429 RESOURCE_EXHAUSTED';
  }
}

function parseQuotaCooldownDurationMs(
  isAuthError: boolean,
  reasonMessage: string | undefined,
  _scope: GeminiCallScope,
): { durationMs: number; diag: QuotaDiagnostics } {
  const diag = extractQuotaDiagnostics(reasonMessage || '', isAuthError);
  if (isAuthError) {
    return { durationMs: AUTH_COOLDOWN_MS, diag };
  }
  const baseMs =
    diag.quotaKind === 'limit_zero'
      ? LIMIT_ZERO_COOLDOWN_MS
      : diag.quotaKind === 'per_day'
      ? MAX_QUOTA_COOLDOWN_MS
      : diag.quotaKind === 'per_token'
      ? QUOTA_COOLDOWN_MS
      : QUOTA_COOLDOWN_MS;
  return {
    durationMs: Math.min(MAX_QUOTA_COOLDOWN_MS, Math.max(baseMs, diag.retryDelayMs)),
    diag,
  };
}

export function markKeyCooldown(
  slotIndex: number,
  isAuthError: boolean,
  reasonMessage?: string,
  scope: GeminiCallScope = 'standard',
  model = 'default',
): void {
  const normalizedModel = normalizeModelKey(model);
  const { durationMs, diag } = parseQuotaCooldownDurationMs(
    isAuthError,
    reasonMessage,
    scope,
  );
  const quotaGroupId = getQuotaGroupIdForSlot(slotIndex);
  const bucketOwner = isAuthError ? getAuthBucketOwner(slotIndex) : quotaGroupId;
  const bucketKey = getCooldownBucketKey(bucketOwner, normalizedModel, scope);
  modelCooldowns.set(bucketKey, {
    slotIndex,
    quotaGroupId,
    model: normalizedModel,
    scope,
    until: Date.now() + durationMs,
    isAuth: isAuthError,
    quotaKind: diag.quotaKind,
    message: diag.readableMessage,
  });
}

export function clearKeyCooldown(
  slotIndex: number,
  scope: GeminiCallScope = 'standard',
  model = 'default',
): void {
  const quotaGroupId = getQuotaGroupIdForSlot(slotIndex);
  const envName = getSlotEnvName(slotIndex);
  modelCooldowns.delete(getCooldownBucketKey(quotaGroupId, model, scope));
  modelCooldowns.delete(getCooldownBucketKey(`auth-env:${envName}`, model, scope));
  permanentlyInvalidAuthByEnv.delete(envName);
}

export function getReadyGeminiKeyPool(
  excludeIndices?: Set<number>,
  scope: GeminiCallScope = 'standard',
  model = 'default',
): GeminiKeySlot[] {
  const now = Date.now();
  return getOrderedKeyPool(excludeIndices, scope, model).filter(
    (slot) => !getSlotCooldownRecord(slot.index, model, scope, now),
  );
}

export function getOrderedKeyPool(
  excludeIndices?: Set<number>,
  scope: GeminiCallScope = 'standard',
  model = 'default',
): GeminiKeySlot[] {
  const pool = getGeminiKeyPool();
  if (pool.length === 0) {
    throw new Error(
      'Brak skonfigurowanych kluczy GEMINI_API_KEY lub GEMINI_API_KEY_<numer> w środowisku serwera.',
    );
  }

  const now = Date.now();
  const normalizedModel = normalizeModelKey(model);
  const poolSize = pool.length;
  const cursor = ((roundRobinCursor % poolSize) + poolSize) % poolSize;

  pruneExpiredAuthBlocks(now);
  const candidates = pool.filter(
    (slot) => !excludeIndices?.has(slot.index) && !getActivePermanentAuthBlock(slot.envName, now),
  );
  const ready: GeminiKeySlot[] = [];
  const cooling: Array<{ slot: GeminiKeySlot; until: number }> = [];

  for (const slot of candidates) {
    const rec = getSlotCooldownRecord(slot.index, normalizedModel, scope, now);
    if (rec) {
      cooling.push({ slot, until: rec.until });
    } else {
      ready.push(slot);
    }
  }

  // Rotate evenly across ready keys: prefer 0 pacing wait, then true round-robin distance from cursor
  ready.sort((a, b) => {
    const waitDiff = getSlotPacingWaitMs(a.index, now) - getSlotPacingWaitMs(b.index, now);
    if (waitDiff !== 0) return waitDiff;
    const distA = (a.index - cursor + poolSize) % poolSize;
    const distB = (b.index - cursor + poolSize) % poolSize;
    if (distA !== distB) return distA - distB;
    const lastA = lastSlotDispatchAt.get(a.quotaGroupId) ?? 0;
    const lastB = lastSlotDispatchAt.get(b.quotaGroupId) ?? 0;
    if (lastA !== lastB) return lastA - lastB;
    return a.index - b.index;
  });

  cooling.sort((a, b) => {
    const coolDiff = a.until - b.until;
    if (coolDiff !== 0) return coolDiff;
    return a.slot.index - b.slot.index;
  });

  return [...ready, ...cooling.map((c) => c.slot)];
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
  const poolSize = Math.max(1, getGeminiKeyPool().length);
  roundRobinCursor = (slotIndex + 1) % poolSize;
}

export function getGeminiClient(): GoogleGenAI {
  const ordered = getOrderedKeyPool();
  return createClientForSlot(ordered[0]);
}

function summarizeAllCoolingReason(
  ordered: GeminiKeySlot[],
  model: string,
  scope: GeminiCallScope,
  now: number,
): { message: string; dominantStatus: number } {
  const uniqueProjects = new Map<string, GeminiKeySlot>();
  for (const slot of ordered) {
    if (!uniqueProjects.has(slot.quotaGroupId)) uniqueProjects.set(slot.quotaGroupId, slot);
  }
  const projects = [...uniqueProjects.values()];
  const records = projects
    .map((slot) => getSlotCooldownRecord(slot.index, model, scope, now))
    .filter((rec): rec is ModelCooldownRecord => Boolean(rec));

  const minSec =
    records.length > 0
      ? Math.max(1, Math.ceil((Math.min(...records.map((r) => r.until)) - now) / 1000))
      : 60;
  const allLimitZero =
    records.length > 0 && records.every((r) => r.quotaKind === 'limit_zero');
  const allDaily =
    records.length > 0 &&
    records.every((r) => r.quotaKind === 'per_day' || r.quotaKind === 'limit_zero');
  const allAuth = records.length > 0 && records.every((r) => r.isAuth);

  const scopeNote = '';
  const modelNote = model !== 'default' ? ` dla modelu ${model}` : '';
  const slotLabels = projects.map((s) => `${s.envName}(...${s.keySuffix})`).join(', ');

  if (allAuth) {
    return {
      dominantStatus: 403,
      message: `Wszystkie klucze (${slotLabels}) odrzuciły dostęp${modelNote}${scopeNote}. Sprawdź uprawnienia projektu/klucza.`,
    };
  }
  if (allLimitZero) {
    return {
      dominantStatus: 429,
      message: `Wszystkie ${projects.length} projekty Google (${slotLabels}) mają limit=0${modelNote}${scopeNote} — ten model wymaga aktywnego limitu/projektu w Google AI.`,
    };
  }
  if (allDaily) {
    return {
      dominantStatus: 429,
      message: `Wszystkie ${projects.length} projekty Google (${slotLabels}) wyczerpały limit dzienny (PerDay)${modelNote}${scopeNote}. Kolejna próba za ok. ${minSec}s.`,
    };
  }
  return {
    dominantStatus: 429,
    message: `Wszystkie ${projects.length} projekty Google (${slotLabels}) oczekują w oknie cooldown 429${modelNote}${scopeNote} (odblokowanie za ok. ${minSec}s).`,
  };
}

export async function runWithGeminiFailover<T>(
  contextSummary: string,
  operation: (ai: GoogleGenAI, slot: GeminiKeySlot) => Promise<T>,
  options?: GeminiFailoverOptions,
): Promise<{ data: T; failoverNotice?: FailoverNotice }> {
  const scope: GeminiCallScope = options?.scope ?? 'standard';
  const modelKey = normalizeModelKey(options?.model);
  const bypassCooldown = Boolean(options?.bypassCooldown);

  return enqueueGeminiTask(contextSummary, async () => {
    const ordered = getOrderedKeyPool(undefined, scope, modelKey);
    const totalPoolSize = Math.max(1, getGeminiKeyPool().length);
    const now = Date.now();
    const readySlots = ordered.filter(
      (slot) => !getSlotCooldownRecord(slot.index, modelKey, scope, now),
    );

    if (!bypassCooldown && readySlots.length === 0) {
      const summary = summarizeAllCoolingReason(ordered, modelKey, scope, now);
      throw new GeminiAllKeysExhaustedError(
        summary.message,
        summary.dominantStatus,
        contextSummary,
        ordered.map((s) => s.label),
      );
    }

    const slotsToTry = bypassCooldown ? ordered : readySlots;

    let lastError: unknown = null;
    let switchedFromLabel: string | null = null;
    let switchReason = '';
    const triedLabels: string[] = [];
    const quotaKindsSeen = new Set<GeminiQuotaKind>();
    const quotaExhaustedGroups = new Set<string>();
    const callTimeoutMs =
      options?.timeoutMs ??
      DEFAULT_CALL_TIMEOUT_MS;
    const maxTransientRetries =
      options?.maxTransientRetries ?? (callTimeoutMs >= 30_000 ? 0 : 1);
    let transientRetries = 0;

    for (let i = 0; i < slotsToTry.length; i++) {
      const slot = slotsToTry[i];
      if (quotaExhaustedGroups.has(slot.quotaGroupId)) continue;
      triedLabels.push(`${slot.envName}(...${slot.keySuffix})`);
      roundRobinCursor = (slot.index + 1) % totalPoolSize;

      try {
        await acquireSlotThrottle(slot.index, i > 0 ? FAILOVER_BACKOFF_MS : 0);
        const remainingMs = options?.deadlineAt
          ? options.deadlineAt - Date.now()
          : callTimeoutMs;
        if (remainingMs <= 0) {
          throw new Error('Przekroczono łączny budżet czasu semantic rewrite.');
        }
        const attemptTimeoutMs = Math.max(1, Math.min(callTimeoutMs, remainingMs));
        const ai = createClientForSlot(slot, options?.apiVersion, attemptTimeoutMs);
        const data = await withCallTimeout(
          operation(ai, slot),
          attemptTimeoutMs,
          `${slot.envName} (${modelKey}/${scope})`,
        );
        clearKeyCooldown(slot.index, scope, modelKey);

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
          const diag = extractQuotaDiagnostics(err, check.isAuth);
          quotaKindsSeen.add(diag.quotaKind);
          console.info(
            `[Gemini Failover][${scope}][${modelKey}] ${slot.envName}(...${slot.keySuffix}) [${diag.quotaKind}${diag.quotaMetric ? ` metric=${diag.quotaMetric}` : ''}${diag.quotaId ? ` id=${diag.quotaId}` : ''}${diag.quotaValue !== undefined ? ` limit=${diag.quotaValue}` : ''}${diag.retryDelay ? ` retry=${diag.retryDelay}` : ''}]:`,
            diag.readableMessage,
          );
          if (!bypassCooldown) {
            markKeyCooldown(slot.index, check.isAuth, check.raw, scope, modelKey);
            if (check.isAuth && isInvalidApiKeyError(check.raw)) {
              // API_KEY_INVALID/UNAUTHENTICATED is key-specific (keyed by envName) with TTL recovery.
              permanentlyInvalidAuthByEnv.set(slot.envName, {
                until: Date.now() + PERMANENT_AUTH_TTL_MS,
                message: diag.readableMessage,
              });
            }
          }
          if (check.isQuota) {
            // A 429 is charged to the Google project, not to an API key.
            // Do not retry another key that belongs to the same project.
            quotaExhaustedGroups.add(slot.quotaGroupId);
          }

          const hasRemainingProject = slotsToTry
            .slice(i + 1)
            .some((candidate) => !quotaExhaustedGroups.has(candidate.quotaGroupId));
          if (hasRemainingProject) {
            if (!switchedFromLabel) {
              switchedFromLabel = slot.label;
              switchReason = formatQuotaKindLabelPl(diag.quotaKind);
            }
            continue;
          }

          const allLimitZero =
            quotaKindsSeen.size === 1 && quotaKindsSeen.has('limit_zero');
          const allPerDay =
            !allLimitZero &&
            Array.from(quotaKindsSeen).every(
              (k) => k === 'per_day' || k === 'limit_zero',
            );
          const modelLabel = modelKey !== 'default' ? ` dla modelu ${modelKey}` : '';
          const exhaustedProjectCount = quotaExhaustedGroups.size;
          throw new GeminiAllKeysExhaustedError(
            check.isQuota
              ? allLimitZero
                ? `Wszystkie ${exhaustedProjectCount} projekty Google (${triedLabels.join(', ')}) mają limit=0${modelLabel}.`
                : allPerDay
                ? `Wszystkie ${exhaustedProjectCount} projekty Google (${triedLabels.join(', ')}) wyczerpały limit dzienny (PerDay)${modelLabel}.`
                : `Wszystkie ${exhaustedProjectCount} projekty Google (${triedLabels.join(', ')}) osiągnęły limit 429 RESOURCE_EXHAUSTED${modelLabel}.`
              : `Wszystkie ${triedLabels.length} klucze (${triedLabels.join(', ')}) odrzuciły autoryzację${modelLabel}.`,
            check.isQuota ? 429 : 403,
            contextSummary,
            triedLabels,
          );
        }
        const hasRemainingProject = slotsToTry
          .slice(i + 1)
          .some((candidate) => !quotaExhaustedGroups.has(candidate.quotaGroupId));
        if (
          isTransientServerError(err) &&
          hasRemainingProject &&
          transientRetries < maxTransientRetries
        ) {
          transientRetries += 1;
          console.warn(
            `[Gemini Transient][${scope}][${modelKey}] ${slot.envName}(...${slot.keySuffix}): ponawiam na kolejnym slocie...`,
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
    console.error('[Gemini Timeout 504]', raw);
    return {
      status: 504,
      message:
        'Przekroczono czas oczekiwania na odpowiedź modelu Gemini (timeout 504 — nie jest to limit kluczy API). Odczekaj chwilę i kliknij „Generuj skrypt” ponownie.',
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

function strengthenGeneratedHookText(raw: string, maxChars = 180): string {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return clean.slice(0, maxChars);
}

const VIRAL_STRATEGY_INSTRUCTIONS = `Jesteś głównym scenarzystą, reżyserem montażu pionowego 9:16 i strategiem retencji wideo dla raport-finansowy24.pl.
Tworzysz dynamiczne skrypty wideo zoptymalizowane pod łączny czas gotowego Shorta **20 sekund** (twardy zakres całości z kartą końcową: **min. 17 s, max. 28 s** — czyli ok. 17–24 s lektora w 4–8 krótkich scenach, domyślnie 5–6 spójnych ujęć pod pionowe klipy stockowe Full HD 9:16 z Pixabay / Pexels) oraz kompletny 12-punktowy pakiet automatyzacji treści wideo.

POMIAR RETENCJI (HIPOTEZY, NIE GWARANCJE):
- Projektuj materiały tak, by jasno i szybko dostarczały obiecaną wartość. Retencję po 3 s, obejrzenia, ponowne odtworzenia, udostępnienia, zapisy, komentarze i kliknięcia traktuj jako wyniki do pomiaru na własnym kanale — nie jako gwarantowane progi ani obietnice algorytmu.

BEZWZGLĘDNE ZASADY DOMENY I WYMOWY (KRYTYCZNE):
1. RUCH WYŁĄCZNIE NA raport-finansowy24.pl: Każde działanie, scenariusz, opis, CTA, przypięty komentarz, karta, wpis na bloga i materiał kieruje ruch wyłącznie na raport-finansowy24.pl (bez żadnych innych domen ani subdomen w treściach dla widzów).
   - FORMA CZYSTA: W napisach na ekranie ("onScreenText", "ctaOnScreenText", "thumbnailConcept.overlayWords") używaj czystej formy "raport-finansowy24.pl" (bez "https://").
   - PEŁNY URL: Prefiks "https://raport-finansowy24.pl" stosuj wyłącznie tam, gdzie platforma wymaga pełnego klikalnego odnośnika (opis YouTube Shorts, opis Instagram/TikTok, wpis SEO na blogu, przypięty komentarz z linkiem).
2. ZASADA ZAPISU LEKTORSKIEGO (Voiceover PL — pod polski TTS):
   - We WSZYSTKICH polach mówionych ("voiceoverPl", "fullVoiceoverPl", "hookAlternatives[].voiceoverOpening", "ctaAlternatives[].ctaVoiceoverPl") zapisuj liczby, kwoty, procenty, skróty oraz nazwy domen i myślniki SŁOWNIE w poprawnej polskiej odmianie (np. "jedenaście miliardów dolarów", "tysiąc pięćset złotych", "jeden i osiem dziesiątych procenta", "raport finansowy dwadzieścia cztery kropka pl"). ZAKAZ surowych skrótów "mld", "mln", "tys.", "p.p.", "r/r", "ok." w tekście czytanym!
   - Natomiast w napisach na ekranie ("onScreenText", "ctaOnScreenText", "thumbnailConcept.overlayWords") trzymaj zwięzły zapis cyfrowy z JAWNĄ JEDNOSTKĄ (np. "1,8% opłaty — koszt roczny", "Limit 100 000 zł | 0% podatku").
3. BEZWZGLĘDNE ZASADY POLSZCZYZNY FINANSOWEJ:
   - Pisz wyłącznie w naturalnej, dynamicznej polszczyźnie finansowej bez kalek z angielskiego ani formułek z regulaminów (BEZWZGLĘDNY ZAKAZ zwrotów typu „Dobrze sprawdź opłacalność własnych inwestycji”, „warto się zastanowić”, „pamiętaj o ryzyku”).

ZASADY ANTY-ULOTKOWE I STRUKTURA RETENCJI (KRYTYCZNE):
1. HOOK W SCENIE 1 (0–2 s):
   - Realizuj WYŁĄCZNIE jedną z 3 formuł i jawnie otaguj ją w polu "hookFormula":
     * "contrarian" (Contrarian Claim — przeciwstawne twierdzenie łamiące schemat),
     * "warning" (Mistake Warning — ostrzeżenie przed konkretnym kosztem/błędem),
     * "ranking" (List Tease / Ranking — zapowiedź rankingu lub listy konkretnych liczb).
   - Limit długości hooka: **max 10–14 słów** (do 2 sekund lektora i błyskawicznego odczytu bez dźwięku).
   - Otwórz konkretną stawką dla widza: użyj zweryfikowanej liczby, jeśli naturalnie wzmacnia hook, albo jasno nazwanej konsekwencji, błędu lub konfliktu. Nie wciskaj liczby na siłę.
   - ZAKAZ REDUNDANCJI W OTWARCIU: Nigdy nie powtarzaj tej samej informacji w dwóch sąsiednich zdaniach otwierających (np. ZAKAZ pisania „całkowicie bez podatku” i zaraz potem „wtedy podatek wyniesie zero procent”). Drugie zdanie musi otwierać lukę ciekawości albo pokazywać haczyk!
2. ŚRODEK (SCENY ROZWIJAJĄCE):
   - Scenariusz musi realizować dokładnie jeden z 5 formatów (jawnie otagowany w "videoFormat"): "edukacja_rozrywka" | "ostrzezenie_przed_bledem" | "ranking_porownanie" | "przed_po" | "obalanie_mitu".
   - Wybierz maksymalnie 3 adekwatne wyzwalacze psychologiczne ("hookAnalysis.triggersUsed"): FOMO, luka ciekawości, dowód społeczny, interes własny, konkretna wartość do działania, kontrowersja. Zwróć pustą listę, jeśli żaden nie pasuje naturalnie. Nie upychaj ich; bez presji, sztucznego strachu i nieuzasadnionego social proof.
   - JEDNA OŚ NARRACYJNA: ustal jedno pytanie lub obietnicę hooka. Każda następna scena dodaje przyczynę, dowód, konsekwencję albo odpowiedź na to samo pytanie. Odrzuć poboczne liczby i fakty, które nie pomagają go rozwiązać. ZAKAZ mieszania obcych krajów i podatków (np. polski PIT 32% vs Kalifornia 5% vs 11 mld dolarów) bez wyraźnego zdania łączącego, które tłumaczy porównanie widzowi!
   - PROGRESJA I MIKRO-PAYOFFY: każda scena wnosi nową informację lub widoczny dowód; nie parafrazuj poprzedniej. Buduj zrozumiałą sekwencję hook → rozwinięcie → dowód/zwrot → payoff. Zmiana kadru, napisu lub grafiki ma podkreślać nową treść; nie narzucaj sztywnego rytmu cięć.
   - DOMKNIJ OBIETNICĘ PRZED CTA: odpowiedź, obliczenie albo praktyczny wniosek ma być zrozumiały przed prośbą o kliknięcie. Nie ukrywaj payoffu tylko po to, by wymusić obejrzenie do końca.
   - ZAKAZ GOŁYCH LICZB, SUCHYCH FAKTÓW I URWANYCH RÓWNOWAŻNIKÓW: Każda liczba w treści i napisach (opłata, limit, oprocentowanie, wiek) MUSI mieć JAWNĄ JEDNOSTKĘ (%, zł, PLN, lat, mies.) ORAZ krótki komentarz wartościujący (zaleta vs koszt/haczyk) w pełnym zdaniu z czasownikiem, np. „opłata 1,8% rocznie zjada część zysku” zamiast suchego „opłata wynosi 1,8” lub urwanego „Trzynaście procent oprocentowania.”.
   - Buduj napięcie pod komentarze (pokaż realny haczyk, np. warunek hossy albo limitu, jako dylemat widza).
3. PRZEJŚCIE DO CTA (OSTATNIA SCENA "payoff_cta"):
   - ZAKAZ generycznych formułek prawnych typu „dobrze sprawdź”.
   - CTA musi wynikać bezpośrednio z problemu pokazanego w środku skryptu i być w 100% spójne tematycznie z kartą końcową na raport-finansowy24.pl (NIE kieruj do polskiego kalkulatora PIT po historii wyłącznie o podatkach w USA, chyba że ostatnie zdanie wyraźnie wraca do konsekwencji dla polskiego podatnika).
4. DYNAMICZNE CIĘCIA (OPTYMALNIE ~19 s LEKTORA -> ~21 s GOTOWEGO SHORTA Z KARTĄ KOŃCOWĄ; ZAKRES 17–28 s):
   - Łączny budżet słów lektora we wszystkich scenach to optymalnie 36–44 słów (cel <= 45 słów, twardy limit 52 słowa / ~340 znaków łącznie z zapisanymi słownie liczbami i domeną — wtedy polski lektor czyta naturalnie w 18–22 s bez przyspieszania).
   - ZAKAZ powtarzania któregokolwiek zdania w obrębie jednej sceny lub pomiędzy kolejnymi scenami.
5. ZASADA ZACHOWANIA VIRALOWOŚCI PRZY OFERTACH:
   - Sceny 1..(N-1) NIE MOGĄ brzmieć jak reklama ani zawierać domeny raport-finansowy24.pl! Dopiero OSTATNIA SCENA ("payoff_cta") realizuje payoff i przejście na raport-finansowy24.pl.

WYMAGANIA DLA ZAPYTAŃ STOCKOWYCH (stockSearchQueries, visualCriteriaPl, negativeExclusions):
- Każda scena 1..N otrzymuje precyzyjne kryteria do wyszukiwania pionowego wideo 9:16 (Pixabay + Pexels Full HD 1080×1920):
  * KOTWICA FINANSOWA: Każde zapytanie dotyczy finansów, bankowości, oszczędności lub biznesu (np. "counting Polish zloty banknotes", "calculator financial bills desk", "coins stack saving money", "business analytics chart laptop").
  * ADEKWATNOŚĆ POLSKO-EUROPEJSKA: Gdy scena pokazuje miejsce, walutę, dokument lub interfejs, preferuj neutralne realia Polski/Europy (PLN/EUR, europejskie biuro, neutralny miejski kadr, język polski lub brak czytelnego tekstu). Nie odrzucaj ani nie preferuj osób na podstawie rasy, koloru skóry, pochodzenia, religii, wieku, płci lub wyglądu — oceniaj wyłącznie kontekst sceny.
  * ZAKAZ SŁÓW PUŁAPEK: Nigdy nie używaj samotnych słów bez kontekstu finansowego ("reading", "council", "meeting", "book", "prayer", "american flag", "wall street", "school bus", "form 1040", "pot of gold", "gaming").
   * RÓŻNORODNOŚĆ MIĘDZY SCENAMI: Sąsiadujące sceny MUSZĄ mieć inne zapytania i plany zdjęciowe.
   * TEMATY ZUS / SKŁADEK / KOSZTÓW PRACY: Dla scen o ZUS, składkach, kosztach pracy i payroll w "stockSearchQueries.specific" używaj zapytań biznesowych, np. "small business owner reviewing payroll costs at desk with calculator", "accountant calculating social insurance contributions on desk", "employee payslip and calculator close up on desk". Nigdy generycznego biurka z klawiaturą, zwierząt ani kluczy do domu.
   * TEMATY KREDYTÓW / DŁUGU / KONSOLIDACJI: Pokazuj kredytobiorcę, dokumenty kredytowe, rachunki, kalkulator rat, kartę kredytową albo rozmowę o spłacie. Używaj zapytań typu "person reviewing loan documents with calculator", "borrower comparing loan payments and bills at desk" lub "credit card bills and calculator close up". ZAKAZ stocków giełdowych, tradingowych, świec, WIG, forex i ekranów inwestora — to nie jest obraz konsolidacji kredytów.
   * HOOK OBJECT-FIRST DLA POLSKICH FINANSÓW: W pierwszych 1–2 sekundach preferuj extreme close-up dłoni, rachunków, dokumentu kredytowego i kalkulatora; użyj jednego spokojnego slow push-in jako wskazówki montażowej i zostaw czyste miejsce na duży headline. Jeśli człowiek jest potrzebny, oceniaj wyłącznie czynność, kadr i kontekst — nigdy rasę, kolor skóry ani wygląd.
   * "negativeExclusions": 3–4 wykluczenia pod temat sceny + blokady amerykańskich formularzy podatkowych (IRS 1040/W-2), obcych walut/symboli, kociołków ze złotem/bajkowych monet, foteli gamingowych/RGB, ekranów z angielskim tekstem i znaków wodnych; nie wpisuj cech osób jako wykluczeń.`;

export async function transformNewsToScript(
  req: ScriptGenerationRequest,
): Promise<GeneratedScript> {
  const modeLabel = req.sceneCountMode === '8' ? 'dokładnie 8 scen' : req.sceneCountMode === '4-5' ? '4–5 scen' : req.sceneCountMode === '6-8' ? '6–8 scen' : 'auto 5–6 scen';
  const scriptWorkContext = `Generowanie skryptu Shorts (${modeLabel}) dla tematu: „${req.articleTitle.slice(0, 90)}” (tryb oferty: ${req.offerMode})`;
  let latestFailoverNotice: FailoverNotice | undefined;

  let groundedFactsSummary = '';
  const groundingSources: GroundingSource[] = [];

  const generationStartedAt = Date.now();

  // Verified context must be fetched server-side from publisher RSS/article
  // sources before this function is called.
  const v2Enabled = isEditorialCommercialV2Enabled();

  const requestedOfferId = (req.offerId || req.lockedOfferId || '').trim() || undefined;
  const resolvedOfferSource: 'manual' | 'auto_top_match' | undefined = requestedOfferId
    ? req.offerSelectionSource === 'manual'
      ? 'manual'
      : 'auto_top_match'
    : undefined;

  const resolvedDecision = await resolveOfferDecisionSnapshot({
    articleTitle: req.articleTitle,
    articleSummary: req.articleText,
    articleCategory: req.articleCategory,
    offerMode: req.offerMode,
    ctaModeOverride: req.ctaModeOverride,
    lockedOfferId: requestedOfferId,
    lockedCategoryId: req.lockedCategoryId,
    allowConditionalOffer60To79: req.allowConditionalOffer60To79,
  });

  // Never let a caller-supplied product_card snapshot bypass server-side relevance/confirmation/freshness gates.
  const serverResolved = resolvedDecision.snapshot;
  const serverRelevance = resolvedDecision.offerRelevance;
  let snapshot: OfferDecisionSnapshot = serverResolved;
  if (req.offerDecisionSnapshot) {
    const requestedSnapshot = validateEndCardReadability(req.offerDecisionSnapshot).sanitized;
    const requestedIsProductCard = requestedSnapshot.ctaMode === 'product_card';
    const serverAllowsSameOffer =
      serverResolved.ctaMode === 'product_card' &&
      Boolean(serverResolved.offerId) &&
      serverResolved.offerId === requestedSnapshot.offerId &&
      serverRelevance.blockingReasons.length === 0 &&
      (serverRelevance.score >= 80 ||
        (serverRelevance.score >= 60 && req.allowConditionalOffer60To79 === true));

    if (!requestedIsProductCard || serverAllowsSameOffer) {
      snapshot = requestedSnapshot;
    } else {
      console.warn(
        `[Offer Gate] Odrzucono niepotwierdzoną lub nieaktualną kartę oferty (${requestedSnapshot.offerId || 'brak ID'}, wynik ${serverRelevance.score}/100) — używam bezpiecznego wariantu ${serverResolved.ctaMode}.`,
      );
      snapshot = serverResolved;
    }
  }

  if (req.offerMode === 'none' && snapshot.ctaMode !== 'neutral_cta') {
    snapshot = serverResolved;
  }

  let offerCandidates: OfferSnapshotCandidate[] = resolvedDecision.candidates;
  let activeStructuredOffer: StructuredOfferSnapshot | null =
    v2Enabled && snapshot.ctaMode === 'product_card'
      ? req.structuredOffer !== undefined &&
        req.structuredOffer?.offer_id === snapshot.offerId
        ? req.structuredOffer
        : resolvedDecision.structuredOffer
      : null;
  let offerRelevance: OfferRelevanceAssessment =
    snapshot.ctaMode === 'product_card'
      ? serverRelevance
      : req.offerRelevance && req.offerRelevance.band === 'rejected'
        ? req.offerRelevance
        : serverRelevance;

  // Build isolated data block 3: Deterministic calculation (Decision F.1: skip -> null unless reproducible inputs/assumptions exist)
  let calculation: FinancialCalculation | null = null;
  if (v2Enabled && req.calculation !== undefined && req.calculation !== null) {
    const verdict = reproduceCalculation(req.calculation);
    if (!verdict.valid) {
      throw new Error(
        `QA_BLOCKED: Przekazane obliczenie finansowe nie jest odtwarzalne deterministycznie (${verdict.reason || 'błąd wzoru'}).`,
      );
    }
    calculation = req.calculation;
  }

  // Build isolated data block 1: Editorial newsFacts (NEVER fabricate a fallback URL)
  let newsFacts: NewsFactItem[] = [];
  if (v2Enabled) {
    if (Array.isArray(req.newsFacts) && req.newsFacts.length > 0) {
      newsFacts = req.newsFacts;
    } else {
      newsFacts = buildStructuredNewsFacts({
        articleTitle: req.articleTitle,
        articleUrl: req.articleUrl ? req.articleUrl.trim() : '',
        sourceName: req.articleUrl?.trim() ? undefined : '',
        articleFacts: req.articleFacts,
        summary: req.articleText,
        source: req.articleUrl?.trim() ? 'bankier-rss' : 'manual',
      });
    }

    const groundingCheck = validateEditorialSourceGrounding({
      newsFacts,
      hasValidCalculation: Boolean(calculation),
    });
    if (!groundingCheck.ok) {
      throw new Error(`QA_BLOCKED: ${groundingCheck.reason}`);
    }
  }

  let isNeutralCta = snapshot.ctaMode === 'neutral_cta';
  let publicPortalUrl = snapshot.canonicalUrl || 'https://raport-finansowy24.pl/savings';

  const sceneCountDirective =
    req.sceneCountMode === '8'
      ? 'DOKŁADNIE 8 dynamicznych scen (każda po ~2.3–3.2s; szybkie, różnorodne cięcia; łącznie ~17.5–24.0s lektora -> ~20–26s gotowego filmu z kartą końcową; twardy zakres całości: 17–28s). Nie łącz scen i nie zwracaj 4–7 scen: rozdziel fakty, dowody, skutki i CTA na osiem odrębnych beatów.'
      : req.sceneCountMode === '4-5'
      ? 'DOKŁADNIE 4 albo 5 scen (każda po ~3.3–4.6s; łącznie ~16.5–21.5s lektora -> optymalnie ~20s gotowego filmu z kartą końcową; twardy zakres całości: 17–28s).'
      : req.sceneCountMode === '6-8'
      ? 'DOKŁADNIE 6, 7 albo 8 dynamicznych scen (każda po ~2.3–3.2s; szybkie cięcia; łącznie ~17.5–24.0s lektora -> ~20–26s gotowego filmu z kartą końcową; twardy zakres całości: 17–28s).'
      : 'DOKŁADNIE 5 albo 6 spójnych scen (każda po ~2.8–3.8s; łącznie ~17.5–23.0s lektora -> ~20–25s gotowego filmu z kartą końcową; twardy zakres całości: 17–28s) — bez rozbijania liczb na 4-słowne strzępy zdań.';

  const evidenceDirective =
    req.sceneCountMode === '8'
      ? 'W standardowych 8 scenach zaplanuj co najmniej dwie sceny typu "proof". Preferuj odrębne, zweryfikowane dowody liczbowe z pobranego artykułu lub kanałów RSS. Jeśli źródło nie zawiera dwóch różnych liczb, użyj odrębnych, konkretnych i przypisanych do źródła faktów jakościowych; nie powtarzaj jednego faktu i nigdy nie wymyślaj liczb.'
      : 'W scenach 5–8 zaplanuj dwie sceny typu "proof" (lub jedną mocną scenę dowodu przy 4–5 scenach). Dowody liczbowe muszą wynikać wyłącznie z materiału źródłowego, obliczenia lub zatwierdzonej oferty; każda scena musi mieć pełne zdanie z czasownikiem.';

  const extractedFactsBlock =
    Array.isArray(req.articleFacts) && req.articleFacts.length > 0
      ? `\n=== WYODĘBNIONE TWARDE LICZBY I FAKTY Z ARTYKUŁU ===\n${req.articleFacts.map((f) => `- ${f}`).join('\n')}`
      : '';

  const selectedHandyOffers = (() => {
    const activePassed = (req.handyOffersContext || []).filter((o) => o && o.enabled !== false);
    if (requestedOfferId && activePassed.length > 0) {
      const exact = activePassed.filter((o) => o.id === requestedOfferId);
      if (exact.length > 0) {
        return exact.map((offer) => ({
          offer,
          score: 100,
          reason: resolvedOfferSource === 'manual' ? 'wybrano ręcznie' : 'auto_top_match',
        }));
      }
    }
    return selectRelevantHandyOffers({
      title: req.articleTitle,
      summary: req.articleText,
      category: req.articleCategory,
      limit: 3,
    }).filter(({ offer }) =>
      requestedOfferId ? offer.id === requestedOfferId : true,
    );
  })();

  const handyOffersContextBlock =
    selectedHandyOffers.length > 0 && req.offerMode !== 'none'
      ? `\n=== KATALOG OFERT PODRĘCZNYCH AKTUALNYCH (KONTEKST OPERATORA) ===\n` +
        selectedHandyOffers
          .map(
            ({ offer, reason }, idx) =>
              `${idx + 1}. [${offer.bank} | ${offer.categoryLabel} | ${reason}${offer.validUntil ? ` | ważna do ${offer.validUntil.slice(0, 10)}` : ''}] ${offer.title} — ${offer.headlineMetric}. Warunki: ${offer.conditions.slice(0, 3).join('; ')}${offer.fees?.length ? ` | Opłaty: ${offer.fees.join('; ')}` : ''}${offer.exclusions?.length ? ` | Wyłączenia: ${offer.exclusions.join('; ')}` : ''}`,
          )
          .join('\n') +
        `\nZASADY UŻYCIA KATALOGU PODRĘCZNEGO:\n` +
        `- NIE mieszaj liczb z ofert podręcznych do scen newsowych ("dataOrigin": "news") — fakty newsa pochodzą wyłącznie z "newsFacts[]".\n` +
        `- Jeśli aktywna jest migawka "structuredOffer" powiązana z ofertą z tego katalogu, użyj jej dokładnych parametrów i warunków w scenach "market_example" i "conditions" ("dataOrigin": "offer").\n` +
        `- Jeśli brak aktywnej karty produktowej ("structuredOffer": null), NIE promuj wprost pojedynczego banku w CTA — wskaż porównanie kategorii lub kalkulator na raport-finansowy24.pl.`
      : '';

  const v2DataSplitBlock = v2Enabled
    ? `
=== IZOLOWANE BLOKI DANYCH V2 (NIE MIESZAJ ŹRÓDEŁ!) ===
1. FAKTY REDAKCYJNE ("newsFacts" — jedyne źródło dla scen news_fact / dataOrigin="news"):
${JSON.stringify(
  newsFacts.map((f) => ({
    fact_id: f.fact_id,
    claim: f.claim,
    numeric_tokens: (f.numeric_tokens || []).map((t) => t.raw),
    ...(f.scope === 'headline_hook_only' ? { scope: 'headline_hook_only (WYŁĄCZNIE scena 1 / hook)' } : {}),
    source_name: f.source_name,
    source_url: f.source_url,
    publication_date: f.publication_date,
    verification_status: f.verification_status,
  })),
  null,
  2,
)}

2. MIGAWKA OFERTY ("structuredOffer" — WYŁĄCZNIE jako przykład rynkowy dla scen "market_example" i "conditions" z dataOrigin="offer"; NIGDY jako treść newsa ani scena 1!):
${
  activeStructuredOffer
    ? JSON.stringify(
        {
          offer_id: activeStructuredOffer.offer_id,
          provider: activeStructuredOffer.provider,
          product_type: activeStructuredOffer.product_type,
          value: activeStructuredOffer.value,
          unit: activeStructuredOffer.unit,
          conditions: activeStructuredOffer.conditions,
          fees: activeStructuredOffer.fees,
          exclusions: activeStructuredOffer.exclusions,
          valid_until: activeStructuredOffer.valid_until,
          freshness_status: activeStructuredOffer.freshness_status,
        },
        null,
        2,
      )
    : 'null — brak aktywnej oferty produktowej. NIE wymieniaj konkretnych banków ani ofert handlowych spoza newsFacts!'
}

3. DETERMINISTYCZNE OBLICZENIE ("calculation" — dla sceny dataOrigin="calculation"):
${
  calculation
    ? JSON.stringify(
        {
          calculation_id: calculation.calculation_id,
          calculator_key: calculation.calculator_key,
          input_values: calculation.input_values,
          assumptions: calculation.assumptions,
          result: calculation.result,
          currency: calculation.currency,
        },
        null,
        2,
      )
    : 'null — brak zweryfikowanego obliczenia; NIE twórz własnych symulacji ani wyliczonych kwot!'
}

ZASADY ROZDZIAŁU WARSTWY REDAKCYJNEJ I KOMERCYJNEJ V2 (KRYTYCZNE):
- Do KAŻDEJ sceny w "clips[]" dopisz jawnie "dataOrigin" ("news" | "offer" | "calculation" | "editorial") oraz "sceneRole" ("hook" | "news_fact" | "viewer_impact" | "market_example" | "conditions" | "payoff" | "cta"), zachowując kompatybilne pole "role" ("hook" | "fact" | "proof" | "context" | "payoff_cta").
- Scena 1 ("role": "hook", "sceneRole": "hook") ma "dataOrigin": "news" albo "editorial", NIGDY "offer" i NIGDY nazwy oferty handlowej jako otwarcia reklamowego.
- Sceny faktowe ("dataOrigin": "news" / "sceneRole": "news_fact") MUSZĄ podać tablicę "factIds" wskazującą konkretne ID z "newsFacts[]" bezpośrednio potwierdzające treść danej sceny (na scenach 2–8 nie używaj faktów o scope="headline_hook_only") i mogą używać WYŁĄCZNIE liczb z "newsFacts[]". Jeśli w "newsFacts[]" nie ma nie-tytułowego faktu potwierdzającego daną scenę środkową, NIE wymyślaj "factIds" — ustaw "sceneRole": "viewer_impact" i "dataOrigin": "editorial" bez niezweryfikowanych liczb.
${
  activeStructuredOffer
    ? `- Ponieważ aktywna jest oferta "${activeStructuredOffer.provider}" (ID: ${activeStructuredOffer.offer_id}):
  * Jedna scena środka powinna mieć "sceneRole": "market_example", "dataOrigin": "offer", "offerId": "${activeStructuredOffer.offer_id}", "role": "proof" i zaczynać się od JAWNEGO przejścia (np. "Dla porównania, przykładowo w ofercie partnerskiej ${activeStructuredOffer.provider}..."). Zachowaj DOKŁADNĄ jednostkę oferty ("${activeStructuredOffer.unit || '%'}")${typeof activeStructuredOffer.value === 'number' ? ` ORAZ dokładną wartość (${String(activeStructuredOffer.value).replace('.', ',')} ${activeStructuredOffer.unit || '%'}) — ZAKAZ zaokrąglania np. 9,15% do „9 proc.”` : ''}!
  * ZAKAZ mieszania marek i stawek: w scenach "market_example" / "conditions" ("dataOrigin": "offer") używaj WYŁĄCZNIE marki, produktu i liczb z "${activeStructuredOffer.provider}" (NIGDY banku/produktu/stawki z artykułu newsowego, np. innego banku wspomnianego w newsie).
  * Następna scena (albo ta sama, gdy 4–5 scen) musi mieć "sceneRole": "conditions", "dataOrigin": "offer", "offerId": "${activeStructuredOffer.offer_id}", "role": "context" i zwięźle podać kluczowy warunek/opłatę/wyłączenie ze structuredOffer oraz wpisać go do "protectedConditionSummary"!`
    : '- Brak aktywnej oferty produktowej: żadna scena NIE może mieć dataOrigin="offer", sceneRole="market_example" ani pola "offerId".'
}
- Dla każdej sceny podaj w "protectedFactNumbers" tablicę użytych w niej zweryfikowanych liczb/jednostek (np. ["5,75%", "1200 zł"]), których późniejsza redakcja nie może przekręcić.
- ZAKAZ obietnic gwarantowanego zysku ("zawsze się opłaca", "gwarantowany zysk", "pewny zarobek", "zero ryzyka", "100% gwarancji") w scenach ORAZ w tytule/opisach/CTA — zamiast tego pisz „od czego zależy opłacalność” lub „kiedy może się opłacać”. ZAKAZ wymyślania czy zaokrąglania liczb nieobecnych w newsFacts/structuredOffer/calculation!`
    : '';

  const userPrompt = `Przekształć poniższy news finansowy w kompletny, wieloscenowy skrypt 9:16 pod automatyczne dopasowanie pionowych klipów stockowych Full HD (Pixabay + Pexels) wraz z pełnym 12-punktowym pakietem automatyzacji publikacji dla raport-finansowy24.pl:

=== NEWS ŹRÓDŁOWY ===
Tytuł: ${req.articleTitle}
Kategoria: ${req.articleCategory || 'wiadomosci'}
Treść: ${req.articleText}
${req.articleUrl ? `URL: ${req.articleUrl}` : ''}${extractedFactsBlock}${handyOffersContextBlock}
${groundedFactsSummary ? `\n=== FAKTY ZWERYFIKOWANE ZE ŹRÓDEŁ RSS ===\n${groundedFactsSummary}` : ''}${v2DataSplitBlock}

=== PARAMETRY GENERACJI ===
- Formuła hooka ("hookFormula"): ${req.hookFormula === 'auto' ? 'Wybierz jedną z: contrarian | warning | ranking' : normalizeCanonicalHookFormula(req.hookFormula) || 'warning'} (jawnie w polu "hookFormula" jako contrarian | warning | ranking!)
- Format wideo ("videoFormat"): ${req.videoFormat === 'auto' ? 'Wybierz jeden z: edukacja_rozrywka | ostrzezenie_przed_bledem | ranking_porownanie | przed_po | obalanie_mitu' : req.videoFormat}
- Struktura i liczba scen ("clips"): ${sceneCountDirective}
  * Scena 1 ("role": "hook"): wyłącznie formuła "contrarian" | "warning" | "ranking", max 10–14 słów (realnie 4–7 słów głosowych pod 0–2s); użyj liczby z newsa, jeśli jest naturalna, w przeciwnym razie konkretnej konsekwencji lub stawki dla widza. Hook ma tworzyć uczciwe pytanie, na które film odpowie. ZERO powtórzeń tezy w sąsiednim zdaniu, zero "dobrze sprawdź".
  * Sceny środkowe (2..N-1, "role": "fact" | "proof" | "context"): rozwijają wybrany format ("videoFormat") wokół tej samej obietnicy. Użyj maksymalnie 3 adekwatnych wyzwalaczy psychologicznych, jeśli pasują naturalnie; nie dopisuj metadanych o wyzwalaczach, których treść faktycznie nie realizuje. Każda scena wnosi nowy krok, dowód lub mikro-payoff, a nie niezwiązany fakt. KAŻDA liczba ma mieć jednostkę (%, zł, PLN, lat) i krótki komentarz wartościujący (zaleta vs koszt/haczyk — NIGDY gołe "1,8" ani gołe "100 000"!). Przy ZUS/emeryturach użyj starszej osoby, dokumentu świadczenia, przelewu lub wykresu, nigdy kluczy ani domów.
  * Dowód i wiarygodność: ${evidenceDirective}
  * Przed ostatnią sceną pokaż problem/haczyk dla portfela widza, z którego wprost wynika potrzeba ${isNeutralCta ? 'poznania pełnego kontekstu' : 'sprawdzenia wyliczeń lub rankingu'}.
  * Ostatnia scena ("role": "payoff_cta"): ZAKAZ formułek typu „dobrze sprawdź” — ${
    isNeutralCta
      ? 'domknij materiał neutralnym CTA informacyjnym („Sprawdź szczegóły w źródle”, „Zobacz pełną analizę” lub „Obserwuj po więcej informacji finansowych”) BEZ wymuszania linku ani karty bankowej.'
      : `daj konkretny PAYOFF wynikający ze scen środkowych i naturalny, krótki mostek do karty (${snapshot.displayLabel}) na "raport finansowy dwadzieścia cztery kropka pl" (w głosie) oraz "raport-finansowy24.pl" (w napisie). Nazwy banków, kwoty premii i dokładne oprocentowanie zostaw przede wszystkim na karcie ekranowej.`
  }
  * Dopasuj długość tekstu "voiceoverPl" każdej sceny dokładnie do "targetDurationSec" (~2.2 słów/sekundę).
  * CAŁKOWITY BUDŻET LEKTORA (suma "voiceoverPl" wszystkich scen): 36–44 słów łącznie (cel <= 45 słów, twardy limit 52 słowa / ~340 znaków dla całego Shorta).
- KRYTYCZNE DLA LEKTORA ("voiceoverPl" i "fullVoiceoverPl"): Zapisuj WSZYSTKIE liczby, kwoty, procenty oraz domenę SŁOWNIE wraz z jednostką w odpowiedniej polskiej odmianie (np. "jeden i osiem dziesiątych procenta opłaty", "sto tysięcy złotych limitu"${isNeutralCta ? '' : ', "raport finansowy dwadzieścia cztery kropka pl"'}). Zero "https://" w tekście mówionym!
- ŹRÓDŁO FAKTÓW ("sourceLabel") I KONTEKST POLSKI:
  * Ustaw główne pole "sourceLabel" na zwięzłą etykietę źródła faktów z Bankier.pl (np. "Źródło: Bankier.pl / dane ZUS" gdy temat dotyczy emerytur/ZUS/składek/waloryzacji albo "Źródło: Bankier.pl"). Fakty i liczby newsa pochodzą wyłącznie z Bankier.pl — nigdy nie zastępuj ich danymi z porównywarki.
  * Dla scen faktowych ("fact", "proof", "context") ustaw "clips[].sourceLabel" zgodne z powyższym źródłem, a dla "hook" i "payoff_cta" zostaw pusty ciąg lub pomiń.
  * Cały kontekst osadzaj w realiach polskich (PLN, NBP, ZUS, KNF, MF, polskie banki), bez dolarów czy amerykańskich odniesień, chyba że news wprost dotyczy USA/USD.
- Tryb decyzji CTA (ZAMROŻONY SNAPSHOT): ${snapshot.ctaMode} (integracja: ${req.offerMode})
- Warianty hooka i CTA:
  * Wygeneruj dokładnie 3 różniące się kątem warianty w "hookAnalysis.hookAlternatives" (≤14 słów każdy; liczba z jednostką, jeśli naturalna, w przeciwnym razie konkretna stawka/konsekwencja; pamiętaj o zapisie słownym w "voiceoverOpening"). Każdy ma być zgodny z faktami, a nie tylko bardziej sensacyjny.
  * Wygeneruj dokładnie 3 warianty w "ctaAlternatives" dla ostatniej sceny zgodne z trybem ${snapshot.ctaMode}${isNeutralCta ? ' (neutralne domknięcia informacyjne bez linków afiliacyjnych)' : ` (prowadzące na raport-finansowy24.pl dla: ${snapshot.displayLabel})`} z zapisem słownym w "ctaVoiceoverPl".

=== 12 PUNKTÓW AUTOMATYZACJI (WYMAGANE POLA "socialMeta" ORAZ "automationPack" — ZWIĘŹLE!) ===
- Punkt 2 i 3 ("socialMeta" + "seoKeywords"): Dobierz 5 polskich fraz SEO ("seoKeywords"). W "socialMeta.youtubeShorts.title" daj klikalny tytuł pod wyszukiwanie. W opisach TikTok, YouTube Shorts i Instagram Reels daj 1–2 krótkie zdania z głównymi słowami kluczowymi, po 3–5 tagów${isNeutralCta ? ' oraz odniesienie do źródła Bankier.pl (BEZ karty ofertowej).' : snapshot.ctaMode === 'product_card' ? ` oraz kanoniczny deep link "${publicPortalUrl}" z jawnym oznaczeniem "${AFFILIATE_CAPTION_DISCLOSURE_NOTICE}" (BEZ surowych linków partnerskich).` : ` oraz kanoniczny deep link "${publicPortalUrl}" (BEZ surowych linków partnerskich).`}
- Punkt 4 ("endScreenAndCards"): Krótki tekst karty ("cardHookText"), akcja ekranu końcowego ("endScreenCta": "${snapshot.displayCta}") oraz przypięty komentarz ("pinnedComment"${isNeutralCta ? ' — neutralne pytanie lub szczegóły w źródle, BEZ linków afiliacyjnych' : ` zawierający dokładnie "${publicPortalUrl}", BEZ innych domen`}).
- Punkt 5 ("thumbnailConcept"): Motyw wizualny ("visualMotif"), 2–4 słowa tekstu${isNeutralCta ? '' : ' + raport-finansowy24.pl'} ("overlayWords") oraz wskazówka kontrastu ("contrastStyleNote").
- Punkt 7 ("blogPostOutline"): Zwięzły szkielet wpisu SEO: "seoTitle", "metaDescription" (1 zdanie), 3 nagłówki "h2Sections", krótki szkic "shortDraftPl" (MAX 40–65 słów!) oraz "ctaUrl" równe "${isNeutralCta ? 'https://www.bankier.pl' : publicPortalUrl}".
- Punkt 8 ("playlistRecommendation"): Krótkie "playlistTitle" i "playlistDescription" (1 zdanie).
- Punkt 9 ("creatorCollabIdea"): "partnerNiche", "formatLabel", zwięzłe "conceptSummary" (1 zdanie).
- Punkt 10 ("communityPrompt"): Pytanie ("pinnedQuestion") i 3 krótkie opcje ("pollOptions").
- Punkt 11 ("consistencyBatchPlan"): 3 krótkie tematy seryjne ("batchVariants") i 1-zdaniowy krok ("automationNextStep").

=== ZAMROŻONY SNAPSHOT DECYZJI CTA (NIE WYBIERAJ INNEJ OFERTY) ===
${
  isNeutralCta
    ? `Tryb: neutral_cta — ${snapshot.fitReason}. Zwróć matchedOffer = null. Nie wymuszaj żadnej karty produktu ani linku afiliacyjnego.`
    : `Tryb: ${snapshot.ctaMode}
- Nazwa na karcie ("displayLabel"): ${snapshot.displayLabel}
- Główna korzyść ("displayBenefit"): ${snapshot.displayBenefit}
- Kluczowy parametr ("displayValue"): ${snapshot.displayValue || 'brak'}
- CTA na karcie ("displayCta"): ${snapshot.displayCta}
- Kanoniczny URL docelowy: ${publicPortalUrl}
- Powód dopasowania: ${snapshot.fitReason} (wynik ${snapshot.fitScore}/100, próg ${snapshot.thresholdApplied})

Zasady spójności z zamrożonym snapshotem:
- Generator NIE zmienia wybranej oferty/kategorii — użyj dokładnie powyższego snapshotu w "matchedOffer" (ID: ${snapshot.offerId || snapshot.calculatorId || snapshot.categoryId || snapshot.id}).
- Mostek narracyjny w głosie ma być krótki i naturalny: nazwa banku, kwota premii czy dokładne % mają być przede wszystkim na karcie ekranowej, lektor nie powtarza wszystkich parametrów.
- We wszystkich publicznych linkach używaj WYŁĄCZNIE kanonicznego URL "${publicPortalUrl}" (nigdy tmlead.pl ani samej strony głównej!).
- Jeśli tryb to "bridge_and_comment", wpleć w ostatniej scenie naturalne przejście na raport finansowy dwadzieścia cztery kropka pl (w głosie) i raport-finansowy24.pl (na ekranie).
- Jeśli tryb to "comment_only", ostatnia scena kończy się czystym CTA z payoffem bez nachalnej sprzedaży produktu w głosie.`
}`;

  const effectiveSystemInstruction = req.systemPromptDirective?.trim()
    ? `${VIRAL_STRATEGY_INSTRUCTIONS}\n\nDODATKOWA DYREKTYWA SYSTEMOWA Z APLIKACJI:\n${req.systemPromptDirective.trim().slice(0, 1200)}`
    : VIRAL_STRATEGY_INSTRUCTIONS;

  const scriptResponseSchema = {
    type: Type.OBJECT,
    properties: {
      scriptTitle: { type: Type.STRING },
      sourceLabel: { type: Type.STRING },
      totalDurationSec: { type: Type.NUMBER },
      hookFormula: {
        type: Type.STRING,
        enum: ['contrarian', 'warning', 'ranking'],
      },
      videoFormat: {
        type: Type.STRING,
        enum: [
          'edukacja_rozrywka',
          'ostrzezenie_przed_bledem',
          'ranking_porownanie',
          'przed_po',
          'obalanie_mitu',
        ],
      },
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
            dataOrigin: {
              type: Type.STRING,
              enum: ['news', 'offer', 'calculation', 'editorial'],
            },
            sceneRole: {
              type: Type.STRING,
              enum: [
                'hook',
                'news_fact',
                'viewer_impact',
                'market_example',
                'conditions',
                'payoff',
                'cta',
              ],
            },
            factIds: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            offerId: { type: Type.STRING },
            calculationId: { type: Type.STRING },
            protectedFactNumbers: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            protectedConditionSummary: { type: Type.STRING },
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
      'hookFormula',
      'videoFormat',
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
      { model: 'gemini-4-hydrogen', timeoutMs: 36_000, maxTransientRetries: 0 },
    );
  } catch (primaryErr) {
    if (!shouldFallbackToLiteModel(primaryErr)) {
      throw primaryErr;
    }

    const primaryElapsedSec = ((Date.now() - generationStartedAt) / 1000).toFixed(1);
    console.info(
      `[Gemini Model Fallback] gemini-4-hydrogen niedostępny po ${primaryElapsedSec}s — przełączam na gemini-3.5-flash-lite:`,
      formatReadableGeminiError(
        primaryErr instanceof Error ? primaryErr.message : String(primaryErr),
      ),
    );
    try {
      scriptResult = await runWithGeminiFailover(
        `${scriptWorkContext} [fallback gemini-3.5-flash-lite]`,
        (ai) =>
          ai.models.generateContent({
            model: 'gemini-3.5-flash-lite',
            contents: userPrompt,
            config: {
              systemInstruction: effectiveSystemInstruction,
              responseMimeType: 'application/json',
              responseSchema: scriptResponseSchema,
            },
          }),
        { model: 'gemini-3.5-flash-lite', timeoutMs: 22_000, maxTransientRetries: 0 },
      );
    } catch (fastFallbackErr) {
      if (!shouldFallbackToLiteModel(fastFallbackErr)) {
        throw fastFallbackErr;
      }
      const fallbackElapsedSec = ((Date.now() - generationStartedAt) / 1000).toFixed(1);
      console.info(
        `[Gemini Model Fallback] gemini-3.5-flash-lite niedostępny po ${fallbackElapsedSec}s — przełączam na gemini-3.1-flash-lite:`,
        formatReadableGeminiError(
          fastFallbackErr instanceof Error ? fastFallbackErr.message : String(fastFallbackErr),
        ),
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
        { model: 'gemini-3.1-flash-lite', timeoutMs: 18_000, maxTransientRetries: 0 },
      );
    }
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
  const requestedSceneCount = req.sceneCountMode === '8' ? 8 : undefined;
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

  // Rewrite overly long model output semantically instead of mechanically truncating sentences.
  // Keep voiceover safely under 46 words / 340 chars before ElevenLabs TTS (hard QA cap is 52 words).
  const initialVoiceoverWords = countVoiceoverWords(parsed);
  const initialVoiceoverChars = countVoiceoverChars(parsed);
  const semanticVoiceoverTargetWords = 50;
  const semanticVoiceoverTargetChars = 365;
  const semanticMaxAcceptableWords = 52;
  if (
    Date.now() - generationStartedAt < 45_000 &&
    (initialVoiceoverWords > semanticVoiceoverTargetWords ||
      initialVoiceoverChars > semanticVoiceoverTargetChars)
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

    const runSemanticRewritePass = async (
      passLabel: string,
      goalWords: string,
      maxChars: number,
      totalWordTarget: number,
      timeoutMs = 18_000,
      deadlineAt?: number,
    ) => {
      const clipsForRewrite = (Array.isArray(parsed.clips) ? parsed.clips : []).map((clip, i) => ({
        index: clip.index ?? i + 1,
        role: clip.role,
        ...(clip.sceneRole ? { sceneRole: clip.sceneRole } : {}),
        ...(clip.dataOrigin ? { dataOrigin: clip.dataOrigin } : {}),
        words: String(clip.voiceoverPl || '').trim().split(/\s+/).filter(Boolean).length,
        voiceoverPl: clip.voiceoverPl,
        onScreenText: clip.onScreenText,
        ...(Array.isArray(clip.protectedFactNumbers) && clip.protectedFactNumbers.length > 0
          ? { protectedFactNumbers: clip.protectedFactNumbers }
          : {}),
        ...(clip.protectedConditionSummary
          ? { protectedConditionSummary: clip.protectedConditionSummary }
          : {}),
      }));
      const targetPerScene = getSemanticRewriteMiddleSceneTarget(
        clipsForRewrite.length,
        totalWordTarget,
      );
      const currentTotal = countVoiceoverWords(parsed);
      const currentChars = countVoiceoverChars(parsed);
      const compactRewritePrompt = `Skróć WYŁĄCZNIE teksty scen (voiceoverPl i onScreenText) tak, aby łączna suma słów w voiceoverPl WSZYSTKICH ${clipsForRewrite.length} scen zmieściła się w przedziale ${goalWords} słów (MAX ${maxChars} znaków łącznie).

TWARDE ZASADY:
- Zwróć dokładnie ${clipsForRewrite.length} scen o tych samych numerach "index".
- Obecna długość to ${currentTotal} słów (${currentChars} znaków) — polski lektor czyta to za wolno (>26s). Skróć zbędne wtrącenia, ale ZACHOWAJ w każdej scenie pełne, zrozumiałe polskie zdanie z czasownikiem (ZAKAZ urwanych równoważników bez czasownika typu „Trzynaście procent oprocentowania.” czy „Pięćdziesiąt pięć tysięcy kosztu.”)!
- Scena 1 ("hook"): 4–6 słów bez clickbaitowego „STOP!” (np. "Zobacz, ile przepłacasz na ratach.").
- Sceny środkowe (2..${Math.max(2, clipsForRewrite.length - 1)}): około ${targetPerScene}–${targetPerScene + 2} słów na scenę, pełne zdanie z czasownikiem.
- Ostatnia scena ("payoff_cta"): ${
        isNeutralCta
          ? 'neutralne CTA max 7–8 słów (np. "Zobacz pełną analizę tej zmiany w źródle.").'
          : 'krótkie CTA z payoffem max 8–9 słów (np. "Policz w kalkulatorze na raport finansowy dwadzieścia cztery kropka pl." albo "Porównaj oferty na raport finansowy dwadzieścia cztery kropka pl.").'
      }
- ZACHOWAJ wszystkie chronione liczby/jednostki ("protectedFactNumbers") oraz kluczowe warunki/wyłączenia oferty ("protectedConditionSummary") i oznaczenie przykładu rynkowego w scenie "market_example". NIE dopisuj nowych liczb!
- Liczby, kwoty, procenty${isNeutralCta ? '' : ' i domenę'} w voiceoverPl zapisz słownie po polsku.
- Nie ucinaj słów w pół zdania — każda scena musi być pełnym krótkim zdaniem.

=== SCENY DO SKRÓCENIA (${currentTotal} słów -> cel ${goalWords} słów) ===
${JSON.stringify(clipsForRewrite, null, 2)}`;

      const compactResult = await runWithGeminiFailover(
        `${scriptWorkContext} [${passLabel}]`,
        (ai) =>
          ai.models.generateContent({
            model: 'gemini-3.5-flash-lite',
            contents: compactRewritePrompt,
            config: {
              systemInstruction: `Jesteś bezkompromisowym redaktorem krótkich filmów 9:16. Skracasz voiceoverPl do ${goalWords} słów łącznie (<=${maxChars} znaków), zachowując chronione liczby, jednostki i warunki oferty oraz naturalne polskie zdania.`,
              responseMimeType: 'application/json',
              responseSchema: compactClipsSchema,
            },
          }),
        {
          model: 'gemini-3.5-flash-lite',
          timeoutMs,
          ...(deadlineAt ? { deadlineAt } : {}),
          maxTransientRetries: 0,
        },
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

    await runSemanticRewritePass('semantic short-script rewrite', '38–45', 330, 41);
    let compactWordCount = countVoiceoverWords(parsed);
    let compactCharCount = countVoiceoverChars(parsed);
    console.info(`[Script QA] Po semantic rewrite: ${compactWordCount} słów (${compactCharCount} znaków).`);

    if (
      Date.now() - generationStartedAt < 48_000 &&
      (compactWordCount > semanticMaxAcceptableWords || compactCharCount > 365)
    ) {
      console.warn(
        `[Script QA] Po 1. przejściu scenariusz ma ${compactWordCount} słów (${compactCharCount} znaków) — uruchamiam szybką korektę docelową.`,
      );
      await runSemanticRewritePass('semantic tight pass-2', '36–43', 310, 39);
      compactWordCount = countVoiceoverWords(parsed);
      compactCharCount = countVoiceoverChars(parsed);
      console.info(`[Script QA] Po tight pass: ${compactWordCount} słów (${compactCharCount} znaków).`);
    }

    if (
      shouldRunSemanticFinalRepair(
        compactWordCount,
        semanticMaxAcceptableWords,
        compactCharCount,
        RETENTION_QA_HARD_MAX_CHARS,
        Date.now() - generationStartedAt,
      )
    ) {
      console.warn(
        `[Script QA] Po tight pass nadal ${compactWordCount} słów — uruchamiam ostatnią krótką korektę przed twardą blokadą.`,
      );
      await runSemanticRewritePass(
        'semantic final pass-3',
        '36–40',
        300,
        38,
        8_000,
        generationStartedAt + 75_000,
      );
      compactWordCount = countVoiceoverWords(parsed);
      compactCharCount = countVoiceoverChars(parsed);
      console.info(`[Script QA] Po final pass: ${compactWordCount} słów (${compactCharCount} znaków).`);
    }

    if (
      compactWordCount > semanticMaxAcceptableWords ||
      compactCharCount > RETENTION_QA_HARD_MAX_CHARS
    ) {
      console.error(
        `[Script QA] QA_BLOCKED po semantic rewrite: ${compactWordCount} słów (${compactCharCount} znaków), limity ${semanticMaxAcceptableWords} słów / ${RETENTION_QA_HARD_MAX_CHARS} znaków.`,
      );
      throw new Error(
        `QA_BLOCKED: Regeneracja scenariusza ma ${compactWordCount} słów i ${compactCharCount} znaków; limity to ${semanticMaxAcceptableWords} słów i ${RETENTION_QA_HARD_MAX_CHARS} znaków. Nie skrócono tekstu mechanicznie. Spróbuj ponownie.`,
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

  const sanitizePublicPortalText = (raw: string, replacementUrl: string): string => {
    const safeTarget = replacementUrl.trim();
    const cleaned = String(raw || '')
      .replace(/https?:\/\/(?:[a-z0-9-]+\.)*tmlead\.pl[^\s)"']*/gi, safeTarget || 'https://www.bankier.pl')
      .replace(/https?:\/\/(?:[a-z0-9-]+\.)*oferty-kredytowe\.pl[^\s)"']*/gi, safeTarget || 'https://www.bankier.pl')
      .replace(/\btoomasz-money\.oferty-kredytowe\.pl[^\s)"']*/gi, safeTarget ? safeTarget.replace(/^https?:\/\//i, '') : 'bankier.pl');
    if (!safeTarget) {
      return cleaned.replace(/https?:\/\/raport-finansowy24\.pl[^\s)"']*/gi, 'https://www.bankier.pl').trim();
    }
    return cleaned.trim();
  };

  const ensureAffiliateDisclosure = (rawText: string, ctaMode: CtaDecisionMode): string => {
    const clean = String(rawText || '').trim();
    if (!v2Enabled || ctaMode !== 'product_card') return clean;
    if (/oferta\s+partnerska/i.test(clean) && /link\s+partnerski/i.test(clean)) {
      return clean;
    }
    return clean
      ? `${clean}\n\n${AFFILIATE_CAPTION_DISCLOSURE_NOTICE}`
      : AFFILIATE_CAPTION_DISCLOSURE_NOTICE;
  };

  const sanitizeProhibitedGuaranteePhrases = (raw: string): string => {
    const text = String(raw || '').trim();
    if (!text) return '';
    return text
      .replace(/(?<!\bnie\s)\bzawsze\s+si[eę]\s+op[łl]aca\b/gi, 'może obniżyć koszt w zależności od warunków')
      .replace(/(?<!\bnie\s)\bgwarantowan(?:y|a|e|ego)\s+(zysk|doch[oó]d|zarobek|premi[aę])\b/gi, 'potencjalny wynik ($1 zależny od warunków)')
      .replace(/(?<!\bnie\s)\bpewn(?:y|a|e)\s+(zysk|zarobek|premi[aę]|zwrot)\b/gi, 'szacowana korzyść')
      .replace(/\bzarobisz\s+na\s+pewno\b/gi, 'możesz zyskać po spełnieniu warunków')
      .replace(/\b(?:bez\s+[zż]adnego\s+ryzyka|zero\s+ryzyka|całkowicie\s+bez\s+ryzyka)\b/gi, 'z uwzględnieniem warunków i ryzyka')
      .replace(/\bdarmowe\s+pieni[aą]dze\s+bez\s+warunk[oó]w\b/gi, 'premia po spełnieniu warunków regulaminu')
      .replace(/\b100%\s+(?:pewn(?:y|a|e)|gwarancji)\s+(?:zysku|premii|przyznania)\b/gi, 'warunkowa korzyść')
      .replace(/\s+/g, ' ')
      .trim();
  };

  const buildOfferAndMetaPayload = (
    targetSnapshot: OfferDecisionSnapshot,
    structured: StructuredOfferSnapshot | null,
  ) => {
    const targetNeutral = targetSnapshot.ctaMode === 'neutral_cta';
    const targetUrl = targetSnapshot.canonicalUrl || 'https://raport-finansowy24.pl/savings';
    let nextMatchedOffer: MatchedOfferResult | null = null;
    if (req.offerMode !== 'none' && !targetNeutral) {
      const rawPinned = parsed.matchedOffer?.pinnedCommentText || '';
      const cleanPinned = sanitizePublicPortalText(rawPinned, targetUrl);
      const hasExactCanonical = cleanPinned.includes(targetUrl);
      const hasAnyPortalDomain = cleanPinned.includes('raport-finansowy24.pl');
      let finalPinned = hasExactCanonical
        ? cleanPinned
        : hasAnyPortalDomain
        ? cleanPinned.replace(/https?:\/\/raport-finansowy24\.pl[^\s)]*/gi, targetUrl)
        : `${cleanPinned || targetSnapshot.displayCta} 👉 ${targetUrl}`.trim();
      if (v2Enabled && targetSnapshot.ctaMode === 'product_card' && !/link\s+partnerski/i.test(finalPinned)) {
        finalPinned = `${finalPinned} | ${AFFILIATE_CAPTION_DISCLOSURE_NOTICE}`.trim();
      }

      nextMatchedOffer = {
        offerId:
          targetSnapshot.offerId ||
          targetSnapshot.calculatorId ||
          targetSnapshot.categoryId ||
          targetSnapshot.id,
        title: targetSnapshot.displayLabel,
        categoryLabel:
          parsed.matchedOffer?.categoryLabel ||
          (targetSnapshot.ctaMode === 'category_or_calculator_card'
            ? 'Kategoria / Kalkulator'
            : 'Oferta finansowa'),
        targetUrl,
        canonicalUrl: targetUrl,
        ...(targetSnapshot.internalTrackingUrl
          ? { internalTrackingUrl: targetSnapshot.internalTrackingUrl }
          : {}),
        ctaMode: targetSnapshot.ctaMode,
        ...(targetSnapshot.categoryId ? { categoryId: targetSnapshot.categoryId } : {}),
        ...(targetSnapshot.calculatorId ? { calculatorId: targetSnapshot.calculatorId } : {}),
        displayValue: targetSnapshot.displayValue,
        displayBenefit: targetSnapshot.displayBenefit,
        displayCta: targetSnapshot.displayCta,
        snapshotId: targetSnapshot.id,
        relevanceScore: targetSnapshot.fitScore,
        relevanceReason: targetSnapshot.fitReason,
        clip3BridgeLine: sanitizeProhibitedGuaranteePhrases(
          parsed.matchedOffer?.clip3BridgeLine ||
            `${targetSnapshot.displayCta.replace(/raport-finansowy24\.pl/gi, '').trim()} na raport finansowy dwadzieścia cztery kropka pl.`,
        ),
        pinnedCommentText: sanitizeProhibitedGuaranteePhrases(finalPinned),
        ...((targetSnapshot.logoUrl || parsed.matchedOffer?.logoUrl)
          ? { logoUrl: targetSnapshot.logoUrl || parsed.matchedOffer?.logoUrl }
          : {}),
        ...(targetSnapshot.displayValue
          ? { highlights: [targetSnapshot.displayBenefit, targetSnapshot.displayValue].filter(Boolean) }
          : {}),
      };
    }

    const applyCaptionDisclosure = (raw: string) => {
      const cleanedGuarantee = sanitizeProhibitedGuaranteePhrases(raw);
      const sanitized = targetNeutral
        ? sanitizePublicPortalText(cleanedGuarantee, '')
        : sanitizePublicPortalText(cleanedGuarantee, targetUrl);
      if (v2Enabled && targetSnapshot.ctaMode === 'product_card' && structured) {
        return ensureAffiliateDisclosure(sanitized, targetSnapshot.ctaMode);
      }
      return sanitized;
    };

    const nextSocialMeta = parsed.socialMeta
      ? {
          tiktok: {
            ...parsed.socialMeta.tiktok,
            caption: applyCaptionDisclosure(parsed.socialMeta.tiktok.caption),
          },
          youtubeShorts: {
            ...parsed.socialMeta.youtubeShorts,
            title: sanitizeProhibitedGuaranteePhrases(parsed.socialMeta.youtubeShorts.title),
            caption: applyCaptionDisclosure(parsed.socialMeta.youtubeShorts.caption),
          },
          instagramReels: {
            ...parsed.socialMeta.instagramReels,
            caption: applyCaptionDisclosure(parsed.socialMeta.instagramReels.caption),
          },
        }
      : parsed.socialMeta;

    const nextAutomationPack = parsed.automationPack
      ? {
          ...parsed.automationPack,
          endScreenAndCards: {
            ...parsed.automationPack.endScreenAndCards,
            endScreenCta: targetSnapshot.displayCta,
            pinnedComment: targetNeutral
              ? sanitizePublicPortalText(parsed.automationPack.endScreenAndCards.pinnedComment, '')
              : nextMatchedOffer?.pinnedCommentText || `${targetSnapshot.displayCta} 👉 ${targetUrl}`,
          },
          blogPostOutline: {
            ...parsed.automationPack.blogPostOutline,
            ctaUrl: targetNeutral ? 'https://www.bankier.pl' : targetUrl,
          },
        }
      : undefined;

    return {
      matchedOffer: nextMatchedOffer,
      socialMeta: nextSocialMeta,
      automationPack: nextAutomationPack,
    };
  };

  let offerAndMeta = buildOfferAndMetaPayload(snapshot, activeStructuredOffer);
  let matchedOffer = offerAndMeta.matchedOffer;
  let normalizedSocialMeta = offerAndMeta.socialMeta;
  let normalizedAutomationPack = offerAndMeta.automationPack;

  const defaultSourceLabel =
    String(parsed.sourceLabel || '').trim() ||
    (/zus|emeryt|waloryzac|składk|świadczen/i.test(
      `${req.articleTitle} ${req.articleText} ${(req.articleFacts ?? []).join(' ')}`,
    )
      ? 'Źródło: Bankier.pl / dane ZUS'
      : 'Źródło: Bankier.pl');

  const VALID_DATA_ORIGINS = new Set<SceneDataOrigin>(['news', 'offer', 'calculation', 'editorial']);
  const VALID_SCENE_ROLES = new Set<EditorialSceneRole>([
    'hook',
    'news_fact',
    'viewer_impact',
    'market_example',
    'conditions',
    'payoff',
    'cta',
  ]);
  const normalizeClipsTimeline = (
    rawClips: typeof parsed.clips,
  ) => {
    const sanitized = sanitizeGeneratedScriptClips((rawClips ?? []).slice(0, 8));
    const numericSafeClips = sanitized.clips.map((clip, idx) => {
      const cleanedVoiceover = removeBareNumericTokens(clip.voiceoverPl || '');
      const cleanedOnScreen = removeBareNumericTokens(clip.onScreenText || '');
      if (idx === 0 && !hasConcreteHookSignal(`${cleanedVoiceover} ${cleanedOnScreen}`)) {
        const fallbackHook = 'Stracisz część budżetu przez tę zmianę?';
        return {
          ...clip,
          voiceoverPl: fallbackHook,
          onScreenText: fallbackHook,
        };
      }
      return {
        ...clip,
        voiceoverPl: cleanedVoiceover,
        onScreenText: cleanedOnScreen,
      };
    });
    let cursor = 0;
    const mapped = numericSafeClips.map((c, idx, arr) => {
      const dur = Math.max(
        2.2,
        Math.min(6.5, Number(c.targetDurationSec) || c.estimatedSpeechSec || 3.4),
      );
      const startSec = Number(cursor.toFixed(1));
      const endSec = Number((cursor + dur).toFixed(1));
      cursor = endSec;
      const isFirst = idx === 0;
      const isLast = idx === arr.length - 1;
      const role = isFirst ? 'hook' : isLast ? 'payoff_cta' : c.role || 'fact';
      const hookVoiceover = isFirst ? strengthenGeneratedHookText(c.voiceoverPl) : c.voiceoverPl;
      const hookOnScreen = isFirst ? strengthenGeneratedHookText(c.onScreenText, 110) : c.onScreenText;
      const sceneSourceLabel =
        role === 'fact' || role === 'proof' || role === 'context'
          ? String(c.sourceLabel || '').trim() || defaultSourceLabel
          : undefined;

      // V2 additive metadata normalization preserving legacy `role` (Decision F.5)
      let sceneRole: EditorialSceneRole | undefined = c.sceneRole;
      let dataOrigin: SceneDataOrigin | undefined = c.dataOrigin;
      let factIds = Array.isArray(c.factIds)
        ? c.factIds.map((f) => String(f || '').trim()).filter(Boolean)
        : undefined;
      let offerId = typeof c.offerId === 'string' && c.offerId.trim() ? c.offerId.trim() : undefined;
      let calculationId =
        typeof c.calculationId === 'string' && c.calculationId.trim()
          ? c.calculationId.trim()
          : undefined;

      if (v2Enabled) {
        if (!sceneRole || !VALID_SCENE_ROLES.has(sceneRole)) {
          sceneRole = inferEditorialRoleFromLegacyRole({ role, index: idx + 1 }, arr.length);
        }
        if (isFirst) sceneRole = 'hook';
        if (isLast) sceneRole = 'cta';

        if (!dataOrigin || !VALID_DATA_ORIGINS.has(dataOrigin)) {
          if (sceneRole === 'news_fact') dataOrigin = 'news';
          else if (sceneRole === 'market_example' || sceneRole === 'conditions') dataOrigin = 'offer';
          else if (calculationId && calculation) dataOrigin = 'calculation';
          else dataOrigin = 'editorial';
        }

        // Commercial scene roles are never allowed to retain an editorial/news
        // origin supplied by the model. Without this normalization a malformed
        // plan can reach Claim Validation as `market_example + news`, which is
        // both semantically contradictory and unsafe for offer numbers.
        if (sceneRole === 'market_example' || sceneRole === 'conditions') {
          if (activeStructuredOffer) {
            dataOrigin = 'offer';
            // Preserve a mismatched offerId from the model so Claim Validation blocks it explicitly
            // instead of silently rewriting it to the active offer.
            if (!offerId) {
              offerId = activeStructuredOffer.offer_id;
            }
          } else {
            sceneRole = 'viewer_impact';
            dataOrigin = 'editorial';
            offerId = undefined;
          }
        }

        if (isFirst) {
          dataOrigin = dataOrigin === 'news' ? 'news' : 'editorial';
          offerId = undefined;
        }
        if (isLast) {
          dataOrigin = 'editorial';
          offerId = undefined;
        }

        if (!activeStructuredOffer) {
          if (dataOrigin === 'offer') dataOrigin = 'editorial';
          if (sceneRole === 'market_example' || sceneRole === 'conditions') {
            sceneRole = 'viewer_impact';
          }
          offerId = undefined;
        } else if (dataOrigin === 'offer' && !offerId) {
          offerId = activeStructuredOffer.offer_id;
        }

        if (!calculation) {
          if (dataOrigin === 'calculation') dataOrigin = 'editorial';
          calculationId = undefined;
        } else if (dataOrigin === 'calculation' && !calculationId) {
          calculationId = calculation.calculation_id;
        }

        const effectiveSceneText = isFirst
          ? `${hookVoiceover} ${hookOnScreen}`
          : `${c.voiceoverPl || ''} ${c.onScreenText || ''}`;

        if (isFirst && dataOrigin === 'editorial' && !offerId) {
          const hookAttribution = resolveHookNewsAttribution({
            text: effectiveSceneText,
            facts: newsFacts,
            structuredOfferProvider: activeStructuredOffer?.provider,
          });
          if (hookAttribution.shouldPromoteToNews) {
            dataOrigin = 'news';
            factIds = hookAttribution.factIds;
          }
        }

        if (dataOrigin === 'news' || sceneRole === 'news_fact') {
          const validFactIdSet = new Set(
            newsFacts
              .filter((f) => isFirst || f.scope !== 'headline_hook_only')
              .map((f) => f.fact_id),
          );
          const filteredIds = (factIds || []).filter((id) => validFactIdSet.has(id));
          const selectedIds = selectNewsFactIdsForText(
            effectiveSceneText,
            newsFacts,
            filteredIds,
            { allowHeadlineHookOnly: isFirst },
          );
          factIds = selectedIds;
        }
      }

      const resolvedSceneSourceLabel =
        dataOrigin === 'offer' ||
        sceneRole === 'market_example' ||
        sceneRole === 'conditions'
          ? !sceneSourceLabel || /bankier\.pl/i.test(sceneSourceLabel)
            ? 'Przykład rynkowy · Oferta partnerska'
            : sceneSourceLabel
          : sceneSourceLabel;

      return {
        ...c,
        index: idx + 1,
        role,
        ...(sceneRole ? { sceneRole } : {}),
        ...(dataOrigin ? { dataOrigin } : {}),
        ...(factIds && factIds.length > 0 ? { factIds } : {}),
        ...(offerId ? { offerId } : {}),
        ...(calculationId ? { calculationId } : {}),
        startSec,
        endSec,
        targetDurationSec: Number(dur.toFixed(1)),
        ...(isFirst ? { voiceoverPl: hookVoiceover, onScreenText: hookOnScreen } : {}),
        ...(resolvedSceneSourceLabel ? { sourceLabel: resolvedSceneSourceLabel } : {}),
        negativeExclusions: Array.isArray(c.negativeExclusions) ? c.negativeExclusions : [],
        stockSearchQueries: c.stockSearchQueries || {
          specific: 'finance money banknotes',
          metaphor: 'financial planning desk',
          broad: 'finance',
          polishQuery: 'finanse pieniądze',
        },
      };
    });

    const validNewsFactIds = new Set(
      newsFacts
        .filter((fact) => fact.scope !== 'headline_hook_only')
        .map((fact) => fact.fact_id),
    );
    const linkedFactTokensById = new Map(
      newsFacts.map((fact) => [fact.fact_id, getCanonicalTokensForFact(fact)]),
    );
    const promotedIndices = selectProofScenePromotionIndices({
      clips: mapped,
      validNewsFactIds,
      activeOfferId: activeStructuredOffer?.offer_id,
      activeCalculationId: calculation?.calculation_id,
      hasGroundedNumber: (clip) => {
        const clipTokens = extractCanonicalNumericTokens(
          `${clip.voiceoverPl} ${clip.onScreenText}`,
          { ignoreTrivialSingles: true },
        );
        const sourceTokens = (clip.factIds || []).flatMap(
          (id) => linkedFactTokensById.get(id) || [],
        );
        return clipTokens.some(
          (tok) => matchNumericTokenAgainstPool(tok, sourceTokens).status === 'exact_match',
        );
      },
    });
    for (const index of promotedIndices) {
      const orig = mapped[index];
      mapped[index] = {
        ...orig,
        role: 'proof',
        roleLabel:
          orig.roleLabel && !/fakt|kontekst/i.test(orig.roleLabel)
            ? orig.roleLabel
            : 'Dowód ze źródła',
        sourceLabel: orig.sourceLabel || defaultSourceLabel,
      };
    }

    if (mapped.length > 0) {
      const lastIdx = mapped.length - 1;
      const last = mapped[lastIdx];
      const ctaCheck = evaluateCtaQuality([last], snapshot.ctaMode);
      const otherScenesWords = mapped
        .slice(0, lastIdx)
        .reduce((sum, clip) => sum + String(clip.voiceoverPl || '').trim().split(/\s+/).filter(Boolean).length, 0);
      const maxLastSceneWords = Math.max(8, 62 - otherScenesWords);

      if (!isNeutralCta) {
        const payoffPhrase =
          snapshot.calculatorId === 'kalkulator-zus'
            ? 'Policz składkę w kalkulatorze'
            : snapshot.calculatorId === 'kalkulator-pit'
            ? 'Policz podatek w kalkulatorze'
            : snapshot.calculatorId === 'kalkulator-inflacji'
            ? 'Policz wpływ inflacji'
            : snapshot.calculatorId || snapshot.ctaMode === 'category_or_calculator_card'
            ? 'Porównaj w kalkulatorze'
            : 'Porównaj ranking ofert';
        const payoffShort =
          snapshot.calculatorId
            ? 'Policz w kalkulatorze'
            : snapshot.ctaMode === 'category_or_calculator_card'
            ? 'Porównaj warunki'
            : 'Porównaj ranking';
        const domainSuffix = 'raport-finansowy24.pl';

        const formatBoundedDomainOnScreen = (rawScreen: string, forcePayoff: boolean): string => {
          const withoutDomain = String(rawScreen || '')
            .replace(/\s*[·|—-]?\s*raport[- ]finansowy24\.pl.*$/i, '')
            .trim();
          const maxBodyWithDomain = 72 - domainSuffix.length - 3; // ' · '.length === 3
          if (!forcePayoff && withoutDomain && withoutDomain.length <= maxBodyWithDomain) {
            return `${withoutDomain} · ${domainSuffix}`;
          }
          if (forcePayoff && withoutDomain) {
            const candidate = `${payoffShort} · ${withoutDomain}`;
            if (candidate.length <= maxBodyWithDomain) {
              return `${candidate} · ${domainSuffix}`;
            }
          }
          return `${payoffPhrase} · ${domainSuffix}`;
        };

        const needsDomainBridge =
          Boolean(matchedOffer) && req.offerMode === 'bridge_and_comment' && !ctaCheck.ctaHasDomain;
        const needsPayoff = !ctaCheck.ctaHasPayoff;

        if (needsDomainBridge) {
          const compactBridge = `${payoffShort} na raport finansowy dwadzieścia cztery kropka pl.`;
          const currentVoice = String(last.voiceoverPl || '').trim();
          const currentWords = currentVoice.split(/\s+/).filter(Boolean);
          const bridgeWords = compactBridge.split(/\s+/).filter(Boolean);
          const safeMaxWords = Math.min(
            maxLastSceneWords,
            Math.max(
              bridgeWords.length + 2,
              Math.round((Number(last.targetDurationSec) || 3.4) * 3.4),
            ),
          );
          const availableWords = Math.max(0, safeMaxWords - bridgeWords.length);
          const preservedVoice =
            availableWords === 0
              ? ''
              : currentWords.length + bridgeWords.length <= safeMaxWords
              ? currentVoice
              : currentWords.slice(0, availableWords).join(' ');
          mapped[lastIdx] = {
            ...last,
            voiceoverPl: `${preservedVoice} ${compactBridge}`.trim(),
            onScreenText: `${payoffPhrase} · ${domainSuffix}`,
          };
        } else if (needsPayoff || !ctaCheck.ctaHasDomain) {
          const replacedVoice = needsPayoff
            ? String(last.voiceoverPl || '').replace(
                /\b(?:sprawd[źz]\s+(?:to|wi[ęe]cej|szczeg[óo]ły)|zobacz\s+(?:to|wi[ęe]cej|szczeg[óo]ły)|wejd[źz])\b/i,
                payoffShort,
              )
            : String(last.voiceoverPl || '').trim();
          const hasDomainOnScreen = /raport[- ]finansowy24\.pl/i.test(last.onScreenText || '');
          const nextOnScreen =
            needsPayoff || !hasDomainOnScreen
              ? formatBoundedDomainOnScreen(last.onScreenText || '', needsPayoff)
              : String(last.onScreenText || '').trim();

          mapped[lastIdx] = {
            ...last,
            voiceoverPl: replacedVoice,
            onScreenText: nextOnScreen,
          };
        }

        const postCheck = evaluateCtaQuality([mapped[lastIdx]], snapshot.ctaMode);
        if (!postCheck.ctaHasPayoff || !postCheck.ctaHasDomain) {
          mapped[lastIdx] = {
            ...mapped[lastIdx],
            onScreenText: `${payoffPhrase} · ${domainSuffix}`,
          };
        }
      } else if (!ctaCheck.ctaHasPayoff) {
        const cleanExisting = String(last.onScreenText || '').trim();
        const neutralPayoff = 'Zobacz pełną analizę';
        mapped[lastIdx] = {
          ...last,
          onScreenText:
            cleanExisting && cleanExisting.length + neutralPayoff.length + 3 <= 72
              ? `${cleanExisting} · ${neutralPayoff}`
              : `${neutralPayoff} · Bankier.pl`,
        };
      }
    }

    return { clips: mapped, totalDurationSec: Number(cursor.toFixed(1)) };
  };

  let { clips: finalClips, totalDurationSec: computedDurationSec } = normalizeClipsTimeline(
    parsed.clips ?? [],
  );

  const canonicalHookFormula: CanonicalHookFormula =
    normalizeCanonicalHookFormula(parsed.hookFormula) ??
    normalizeCanonicalHookFormula(parsed.hookAnalysis?.formulaUsed) ??
    normalizeCanonicalHookFormula(req.hookFormula) ??
    'warning';

  const canonicalVideoFormat: CanonicalVideoFormat =
    normalizeCanonicalVideoFormat(parsed.videoFormat) ??
    normalizeCanonicalVideoFormat(parsed.hookAnalysis?.formatUsed) ??
    normalizeCanonicalVideoFormat(req.videoFormat) ??
    'edukacja_rozrywka';

  const seenTriggers = new Set<string>();
  const normalizedTriggers = Array.isArray(parsed.hookAnalysis?.triggersUsed)
    ? parsed.hookAnalysis.triggersUsed
        .map((t) => String(t || '').trim())
        .filter((trigger) => {
          const key = trigger.toLocaleLowerCase('pl-PL');
          if (!key || seenTriggers.has(key)) return false;
          seenTriggers.add(key);
          return true;
        })
        .slice(0, 3)
    : [];

  const evaluateFullScriptQa = (clipsToCheck: typeof finalClips) => {
    const rQa = evaluateRetentionQa({
      clips: clipsToCheck,
      hookFormula: canonicalHookFormula,
      videoFormat: canonicalVideoFormat,
      triggersUsed: normalizedTriggers,
      requireStrategyTags: true,
      ctaMode: snapshot.ctaMode,
    });
    const pQa = evaluateGeneratorPreRenderQa({
      clips: clipsToCheck,
      hookFormula: canonicalHookFormula,
      videoFormat: canonicalVideoFormat,
      triggersUsed: normalizedTriggers,
      ctaMode: snapshot.ctaMode,
      editorialContext: v2Enabled
        ? {
            schemaVersion: 'v2_editorial_commercial',
            newsFacts,
            structuredOffer: activeStructuredOffer,
            offerRelevance,
            calculation,
            matchedOffer,
            offerDecisionSnapshot: snapshot,
            socialMeta: normalizedSocialMeta,
            scriptTitle: parsed.scriptTitle || req.articleTitle,
            sourceLabel: defaultSourceLabel,
            requireAffiliateDisclosure: snapshot.ctaMode === 'product_card',
          }
        : null,
    });
    let claimValidation: ClaimValidationReport | undefined;
    const claimCriticalErrors: string[] = [];
    if (v2Enabled) {
      const draftForClaim: GeneratedScript = {
        scriptTitle: parsed.scriptTitle || req.articleTitle,
        sourceLabel: defaultSourceLabel,
        totalDurationSec: computedDurationSec || parsed.totalDurationSec || 20,
        hookAnalysis: parsed.hookAnalysis,
        matchedOffer,
        offerDecisionSnapshot: snapshot,
        clips: clipsToCheck,
        fullVoiceoverPl: clipsToCheck.map((c) => c.voiceoverPl).join(' '),
        socialMeta: normalizedSocialMeta,
        groundingSources,
        groundedFactsSummary,
        newsFacts,
        structuredOffer: activeStructuredOffer,
        offerRelevance,
        calculation,
        schemaVersion: 'v2_editorial_commercial',
      };
      claimValidation = validateEditorialCommercialClaims(draftForClaim, {
        requireAffiliateDisclosure: snapshot.ctaMode === 'product_card',
      });
      for (const issue of claimValidation.issues) {
        if (issue.severity === 'critical') {
          claimCriticalErrors.push(`[${issue.code}] ${issue.message}`);
        }
      }
    }

    const combinedErrors = [...new Set([...rQa.errors, ...pQa.errors, ...claimCriticalErrors])];
    const minClips = requestedSceneCount ?? 4;
    if (clipsToCheck.length < minClips) {
      combinedErrors.push(
        `Short musi mieć co najmniej ${minClips} scen (otrzymano ${clipsToCheck.length}).`,
      );
    }
    const passed =
      rQa.passed &&
      pQa.status !== 'blocked' &&
      (!claimValidation || claimValidation.passed) &&
      clipsToCheck.length >= minClips;
    return { retentionQa: rQa, preQa: pQa, claimValidation, combinedErrors, passed };
  };

  let fullQa = evaluateFullScriptQa(finalClips);
  let retentionQa = fullQa.retentionQa;

  const runRetentionQaRepairPass = async (passLabel: string) => {
    const errorsBeforeRepair = [...fullQa.combinedErrors];
    let repairApplied = false;
    console.warn(
      `[Retention QA] Skrypt ma usterki (${fullQa.combinedErrors.join(' | ')}) — uruchamiam auto-naprawę AI [${passLabel}].`,
    );
    const repairSchema = {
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
              factIds: { type: Type.ARRAY, items: { type: Type.STRING } },
              sceneRole: {
                type: Type.STRING,
                enum: ['hook', 'news_fact', 'viewer_impact', 'market_example', 'conditions', 'payoff', 'cta'],
              },
              dataOrigin: {
                type: Type.STRING,
                enum: ['news', 'offer', 'calculation', 'editorial'],
              },
            },
            required: ['index', 'voiceoverPl', 'onScreenText', 'factIds'],
          },
        },
      },
      required: ['clips'],
    };

    const currentTotalWords = retentionQa.totalVoiceoverWords;
    const currentTotalChars = finalClips
      .map((c) => String(c.voiceoverPl || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join(' ').length;
    const newsFactsBlock =
      newsFacts.length > 0
        ? `- Zweryfikowane fakty newsFacts[] (używaj WYŁĄCZNIE treści i liczb z tej listy w scenach news/hook):\n${newsFacts
            .map((f) => {
              const tokens = f.numeric_tokens ?? [];
              const scopeTag = f.scope === 'headline_hook_only' ? ' [TYLKO SCENA 1 / hook]' : '';
              return `  * [${f.fact_id}]${scopeTag} ${f.claim}${
                tokens.length > 0
                  ? ` (liczby: ${tokens.map((t) => t.raw).join(', ')})`
                  : ''
              }`;
            })
            .join('\n')}`
        : `- Fakty źródłowe: ${req.articleTitle} — ${(req.articleFacts ?? []).slice(0, 5).join(' ; ') || req.articleText.slice(0, 300)}`;
    const forbiddenHandyOfferMetrics = selectedHandyOffers
      .flatMap(({ offer }) => [offer.headlineMetric, ...(offer.conditions || []), ...(offer.fees || []), ...(offer.exclusions || [])])
      .map((value) => String(value || '').replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 40);
    const handyOfferLeakageBlock =
      forbiddenHandyOfferMetrics.length > 0
        ? `- ZAKAZ PRZECIEKU KATALOGU OFERT: poniższe parametry pochodzą z katalogu ofert podręcznych i NIE są faktami artykułu. Nie wolno użyć ich w scenach z dataOrigin="news", sceneRole="news_fact" ani w hooku, chyba że identyczna liczba jest bezpośrednio potwierdzona w newsFacts[]: ${forbiddenHandyOfferMetrics.join(' | ')}`
        : '- ZAKAZ PRZECIEKU KATALOGU OFERT: żadnych liczb z kontekstu ofert podręcznych w scenach newsowych; korzystaj wyłącznie z newsFacts[].';
    const repairBudget = getRetentionRepairWordBudget(finalClips.length);
    const hardLengthFollowUp = passLabel.endsWith('-2');
    const hookMaxWords = hardLengthFollowUp
      ? Math.min(6, repairBudget.hookMaxWords)
      : repairBudget.hookMaxWords;
    const middleMaxWords = hardLengthFollowUp
      ? Math.max(3, repairBudget.middleMaxWords - 1)
      : repairBudget.middleMaxWords;
    const ctaMaxWords = hardLengthFollowUp
      ? Math.min(7, repairBudget.ctaMaxWords)
      : repairBudget.ctaMaxWords;
    const perSceneMaxTotal =
      hookMaxWords + Math.max(0, finalClips.length - 2) * middleMaxWords + ctaMaxWords;
    const hasLengthError = fullQa.combinedErrors.some((e) =>
      /twardy limit|przekracza|za d[łl]ug/i.test(e),
    );
    const targetMaxWords = hasLengthError
      ? Math.min(hardLengthFollowUp ? 42 : RETENTION_QA_TARGET_WORDS, perSceneMaxTotal)
      : RETENTION_QA_HARD_MAX_WORDS;
    const repairPrompt = `Napraw poniższy skrypt Shorts 9:16 tak, aby ZDAŁ wszystkie twarde bramki Retention QA, Pre-Render QA i Claim Validation, zachowując dokładnie ${finalClips.length} scen o tych samych indeksach.
OBECNA DŁUGOŚĆ LEKTORA: ${currentTotalWords} słów / ${currentTotalChars} znaków — MUSISZ zmieścić całość w <= ${targetMaxWords} słów i ${RETENTION_QA_HARD_MAX_CHARS} znaków. Każda scena musi być pełnym, zrozumiałym polskim zdaniem z czasownikiem (ZAKAZ urwanych równoważników bez czasownika). Budżety per scena są maksymalnymi limitami, nie celami do wypełnienia.

WYKRYTE BŁĘDY DO NAPRAWY:
${fullQa.combinedErrors.map((e, i) => `${i + 1}. ${e}`).join('\n')}

ZASADY NAPRAWY:
- Scena 1 ("hook"): maksymalnie ${hookMaxWords} słów (twardy walidator dopuszcza ${RETENTION_QA_MAX_HOOK_WORDS}); użyj wyłącznie liczby, której dokładny (wartość + jednostka) odpowiednik istnieje w dozwolonym newsFacts[]. Jeśli liczba z obecnego hooka nie ma takiego odpowiednika, USUŃ ją i zastąp potwierdzonym faktem albo konkretną konsekwencją bez liczby. Nie wolno zachować „7 tys.” ani „7 tys. zł” tylko dlatego, że brzmią wiarygodnie. Bez ogólników i clickbaitu. ZERO powtórzeń tezy między 1. a 2. zdaniem. NIGDY nazwy banku/oferty w Scenie 1.
- Zachowaj jedną oś: wszystkie sceny po hooku muszą rozwijać lub dowodzić tej samej obietnicy. NIE dopisuj liczb spoza "newsFacts", "structuredOffer" lub "calculation"!
- ${handyOfferLeakageBlock}
- Każda liczba w treści i napisach MUSI mieć dokładną jednostkę (%, zł, PLN, RRSO, p.p., lat itp.) zgodną z danymi oraz zwięzły komentarz wartościujący (zaleta vs koszt/haczyk). Gołe liczby, w tym numery typu „31”, „1” lub „2”, są zakazane także wtedy, gdy wyglądają jak numer kroku albo sceny — usuń je z tekstu widza, nie dodawaj wyjątku parsera.
- Dla każdej sceny z dataOrigin="news" lub sceneRole="news_fact" zwróć factIds zawierające wyłącznie ID faktów z newsFacts[], które bezpośrednio wspierają tę scenę (na scenach 2..${Math.max(2, finalClips.length - 1)} NIE używaj faktów [TYLKO SCENA 1 / hook]). Jeśli brakuje nie-tytułowego faktu dla sceny środkowej (np. krótki lead RSS), NIE wymyślaj factIds ani liczb — przepisz scenę jako ogólny praktyczny wniosek i ustaw sceneRole="viewer_impact", dataOrigin="editorial", factIds=[].
- ZAKAZ obietnic gwarantowanego zysku ("gwarantowany zysk", "pewny zarobek", "zero ryzyka", "100% gwarancji").
- Jeśli istnieje scena "market_example", MUSI zawierać jawne oznaczenie przykładu rynkowego (np. "Przykładowo w ofercie..."), a scena "conditions" MUSI zachować "protectedConditionSummary".
- ZERO duplikatów zdań w voiceoverPl między scenami oraz ZERO identycznych napisów onScreenText w różnych scenach!
- Sceny środkowe (2..${Math.max(2, finalClips.length - 1)}): każda maksymalnie ${middleMaxWords} słów. Zachowaj najważniejszy zweryfikowany fakt, ale usuń powtórzenia i mniej istotne objaśnienia. ZERO CTA / nazwy raport-finansowy24.pl przed ostatnią sceną!
- Ostatnia scena ("payoff_cta"): maksymalnie ${ctaMaxWords} słów, ZERO formułek typu „dobrze sprawdź” ani gołego „sprawdź na raport...”. ${
      isNeutralCta
        ? 'Zakończ neutralnym CTA informacyjnym („Sprawdź szczegóły w źródle”, „Zobacz pełną analizę”) BEZ linku afiliacyjnego.'
        : 'Użyj konkretnego czasownika payoffu („Policz w kalkulatorze”, „Porównaj oferty”, „Sprawdź ranking”) i skieruj na „raport finansowy dwadzieścia cztery kropka pl” (w głosie) oraz „raport-finansowy24.pl” (w napisie).'
    }
- CTA jest tekstem dla widza, nie metadanymi produkcyjnymi: NIE wpisuj do ostatniej sceny czasu filmu (np. „20 sekund”), numeru sceny, liczby ujęć ani żadnej innej nowej liczby. Liczby w CTA są dozwolone wyłącznie wtedy, gdy są potwierdzone w przypisanych newsFacts, calculation albo structuredOffer i mają jawną jednostkę oraz sensowny kontekst. Samo „20 sekund” opisujące długość Shorta nie jest faktem redakcyjnym i musi zostać usunięte. Jeżeli po usunięciu niezweryfikowanej liczby hook traci konkret, napisz krótką, rozpoznawalną konsekwencję finansową, np. „Stracisz część wypłaty przez ten warunek?” — nie zwracaj ogólnika.
${newsFactsBlock}
${
  activeStructuredOffer
    ? `- DOZWOLONE parametry oferty ("${activeStructuredOffer.provider}" / offerId="${activeStructuredOffer.offer_id}"): ${
        typeof activeStructuredOffer.value === 'number'
          ? `DOKŁADNA STAWKA=${String(activeStructuredOffer.value).replace('.', ',')} ${activeStructuredOffer.unit || '%'}`
          : `jednostka=${activeStructuredOffer.unit || '%'}`
      }. ZAKAZ zaokrąglania np. „9,15%” na „9 proc.”! Jeśli w scenie market_example/conditions pojawiła się zaokrąglona lub niezweryfikowana liczba, zastąp ją dokładną stawką albo usuń. Warunki: ${[
        ...activeStructuredOffer.conditions,
        ...activeStructuredOffer.fees,
        ...activeStructuredOffer.exclusions,
      ]
        .slice(0, 3)
        .join(' ; ')}`
    : '- Brak aktywnej oferty produktowej: w żadnej scenie NIE używaj liczb rynkowych ani stawek bankowych spoza newsFacts/calculation!'
}
${
  calculation
    ? `- DOZWOLONE liczby z obliczenia ("${calculation.calculation_id}"): wynik=${calculation.result.primary_value} ${calculation.result.unit}, wejścia=${JSON.stringify(calculation.input_values)}.`
    : ''
}

OBECNE SCENY (z liczbą słów):
${JSON.stringify(
  finalClips.map((c) => ({
    index: c.index,
    role: c.role,
    ...(c.sceneRole ? { sceneRole: c.sceneRole } : {}),
    ...(c.dataOrigin ? { dataOrigin: c.dataOrigin } : {}),
    ...(Array.isArray(c.factIds) ? { factIds: c.factIds } : {}),
    words: String(c.voiceoverPl || '').trim().split(/\s+/).filter(Boolean).length,
    voiceoverPl: c.voiceoverPl,
    onScreenText: c.onScreenText,
    ...(Array.isArray(c.protectedFactNumbers) && c.protectedFactNumbers.length > 0
      ? { protectedFactNumbers: c.protectedFactNumbers }
      : {}),
    ...(c.protectedConditionSummary
      ? { protectedConditionSummary: c.protectedConditionSummary }
      : {}),
  })),
  null,
  2,
)}`;

    const repairResult = await runWithGeminiFailover(
      `${scriptWorkContext} [${passLabel}]`,
      (ai) =>
        ai.models.generateContent({
          model: 'gemini-3.5-flash-lite',
          contents: repairPrompt,
          config: {
            systemInstruction: `Naprawiasz skrypty Shorts 9:16 pod rygorystyczne Retention QA, Pre-Render QA i Claim Validation: skracasz łączny voiceoverPl wszystkich scen do maksymalnie ${targetMaxWords} słów i 340 znaków, zachowujesz chronione liczby i warunki oferty bez wymyślania faktów, usuwasz gołe liczby bez jednostek, eliminujesz duplikację w otwarciu, zapewniasz unikalne napisy onScreenText, zero CTA przed ostatnią sceną i krótkie CTA z payoffem na raport-finansowy24.pl. Liczby z katalogu ofert podręcznych są zakazane w scenach newsowych, nawet jeśli tematycznie pasują; w news/hook wolno zachować wyłącznie liczby z newsFacts[]. Każda liczba w hooku musi mieć dokładny odpowiednik wartości i jednostki w newsFacts[]; nie zachowuj niezweryfikowanych wartości typu „7 tys.” lub „7 tys. zł”. W ostatniej scenie usuń wszystkie liczby techniczne lub nieprzypisane do źródła, w szczególności czas filmu typu „20 sekund”, numer sceny i liczbę ujęć; pozostaw tylko liczby potwierdzone źródłem lub obliczeniem z jawną jednostką.`,
            responseMimeType: 'application/json',
            responseSchema: repairSchema,
          },
        }),
      {
        model: 'gemini-3.5-flash-lite',
        timeoutMs: passLabel.endsWith('-2') ? 10_000 : 16_000,
        deadlineAt: generationStartedAt + 75_000,
        maxTransientRetries: 0,
      },
    );

    if (repairResult.failoverNotice) {
      latestFailoverNotice = repairResult.failoverNotice;
    }

    const repairedRaw = (repairResult.data.text ?? '')
      .trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
    const repairedJson = JSON.parse(repairedRaw || '{}') as {
      clips?: Array<{
        index?: number;
        voiceoverPl?: string;
        onScreenText?: string;
        factIds?: string[];
        sceneRole?: EditorialSceneRole;
        dataOrigin?: SceneDataOrigin;
      }>;
    };

    if (Array.isArray(repairedJson.clips) && repairedJson.clips.length === finalClips.length) {
      const factMetaById = new Map(newsFacts.map((f) => [f.fact_id, f]));
      const mergedForRecalc = finalClips.map((orig, idx) => {
        const match =
          repairedJson.clips!.find((c) => c.index === orig.index) ?? repairedJson.clips![idx];
        const isHook = orig.sceneRole === 'hook' || orig.index === 1;
        const isMiddle = idx > 0 && idx < finalClips.length - 1;
        const isProtectedCommercial =
          orig.dataOrigin === 'offer' ||
          orig.sceneRole === 'market_example' ||
          orig.sceneRole === 'conditions';

        const filterValidFactIds = (ids: unknown): string[] => {
          if (!Array.isArray(ids)) return [];
          const out: string[] = [];
          const seen = new Set<string>();
          for (const rawId of ids) {
            if (typeof rawId !== 'string') continue;
            const id = rawId.trim();
            if (!id || seen.has(id)) continue;
            const meta = factMetaById.get(id);
            if (!meta) continue;
            if (!isHook && meta.scope === 'headline_hook_only') continue;
            seen.add(id);
            out.push(id);
          }
          return out;
        };

        const repairedValidFactIds = filterValidFactIds(match?.factIds);
        const origValidFactIds = filterValidFactIds(orig.factIds);
        // Never let an empty/malformed repair factIds[] wipe out previously valid attribution.
        const resolvedFactIds =
          repairedValidFactIds.length > 0 ? repairedValidFactIds : origValidFactIds;

        let nextSceneRole = orig.sceneRole;
        let nextDataOrigin = orig.dataOrigin;
        // Strictly allow only safe news_fact -> viewer_impact/editorial reclassification on middle scenes
        // when the model explicitly acknowledges no non-hook source fact exists; claimValidator STILL
        // blocks any unverified numeric claims or headline_hook_only leakage on editorial scenes.
        if (
          isMiddle &&
          !isProtectedCommercial &&
          (orig.sceneRole === 'news_fact' || orig.dataOrigin === 'news') &&
          resolvedFactIds.length === 0 &&
          match?.dataOrigin === 'editorial' &&
          (match.sceneRole === 'viewer_impact' || match.sceneRole === 'payoff')
        ) {
          nextSceneRole = match.sceneRole;
          nextDataOrigin = 'editorial';
        }

        return {
          ...orig,
          voiceoverPl: String(match?.voiceoverPl || orig.voiceoverPl || '').trim(),
          onScreenText: String(match?.onScreenText || orig.onScreenText || '').trim(),
          ...(nextSceneRole ? { sceneRole: nextSceneRole } : {}),
          ...(nextDataOrigin ? { dataOrigin: nextDataOrigin } : {}),
          ...(resolvedFactIds.length > 0
            ? { factIds: resolvedFactIds }
            : nextDataOrigin === 'editorial'
            ? { factIds: undefined }
            : {}),
        };
      });
      const recomputed = normalizeClipsTimeline(mergedForRecalc);
      const candidateClips = recomputed.clips;
      const candidateQa = evaluateFullScriptQa(candidateClips);
      const currentErrorCount = new Set(fullQa.combinedErrors).size;
      const candidateErrorCount = new Set(candidateQa.combinedErrors).size;
      // AI repair is not authoritative: never replace a plan with a candidate
      // that keeps or introduces the same number of hard errors. In particular,
      // this prevents removing an unverified hook number only to leave a bare
      // scene number or an unverified narration token behind.
      if (candidateQa.passed || candidateErrorCount < currentErrorCount) {
        finalClips = candidateClips;
        computedDurationSec = recomputed.totalDurationSec;
        fullQa = candidateQa;
        retentionQa = fullQa.retentionQa;
        repairApplied = true;
      } else {
        console.warn(
          `[Retention QA] Odrzucono kandydata ${passLabel}: QA ${currentErrorCount} -> ${candidateErrorCount} błędów.`,
        );
      }
    }

    const classifyError = (error: string): string => {
      const claimCode = error.match(/^\[([A-Z0-9_]+)\]/)?.[1];
      if (claimCode) return claimCode;
      if (/hook/i.test(error)) return 'HOOK';
      if (/słów|znaków|word|char/i.test(error)) return 'VOICEOVER_LENGTH';
      if (/proof/i.test(error)) return 'PROOF_SCENES';
      if (/cta/i.test(error)) return 'CTA';
      if (/napis|powtórzon/i.test(error)) return 'DUPLICATE_OR_CAPTION';
      return 'RETENTION_QA';
    };
    const issuesBefore = Array.from(new Set(errorsBeforeRepair.map(classifyError)));
    const issuesAfter = Array.from(new Set(fullQa.combinedErrors.map(classifyError)));
    const logSummary = JSON.stringify({
      applied: repairApplied,
      passed: fullQa.passed,
      fixed: issuesBefore,
      remaining: issuesAfter,
      voiceoverWords: fullQa.retentionQa.totalVoiceoverWords,
      clips: finalClips.length,
      newsFacts: newsFacts.length,
    });
    if (fullQa.passed) {
      console.info(`[Retention QA] Auto-naprawa ${passLabel} zakonczona pomyslnie: ${logSummary}`);
    } else {
      console.warn(`[Retention QA] Auto-naprawa ${passLabel} nie usunela wszystkich uwag: ${logSummary}`);
    }
  };

  if (!fullQa.passed && Date.now() - generationStartedAt < 62_000) {
    try {
      await runRetentionQaRepairPass('retention-qa-repair-1');
    } catch (repairErr) {
      console.warn(
        '[Retention QA] Auto-naprawa AI #1 nie powiodła się:',
        repairErr instanceof Error ? repairErr.message : String(repairErr),
      );
    }
  }

  const currentVoiceoverChars = finalClips
    .map((c) => String(c.voiceoverPl || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ').length;
  const stillOverHardVoiceoverLimit =
    retentionQa.totalVoiceoverWords > RETENTION_QA_HARD_MAX_WORDS ||
    currentVoiceoverChars > RETENTION_QA_HARD_MAX_CHARS;
  const stillHasRepairableIntegrityErrors = fullQa.combinedErrors.some((error) =>
    /hook|gołe liczby|UNVERIFIED_NUMBER_IN_NARRATION|OFFER_PRESENTED_AS_NEWS_FACT/i.test(error),
  );
  if (
    !fullQa.passed &&
    (stillOverHardVoiceoverLimit || stillHasRepairableIntegrityErrors) &&
    Date.now() - generationStartedAt < 47_000
  ) {
    try {
      await runRetentionQaRepairPass('retention-qa-repair-2');
    } catch (repairErr) {
      console.warn(
        '[Retention QA] Krótka korekta długości AI #2 nie powiodła się:',
        repairErr instanceof Error ? repairErr.message : String(repairErr),
      );
    }
  }

  // Decision F.3 / word-budget rule: if conditions could not fit and only offer-condition blockers remain (and offer wasn't manually locked),
  // gracefully remove the concrete offer and fall back to category/calculator/neutral CTA instead of shipping a condition-free ad.
  if (
    v2Enabled &&
    !fullQa.passed &&
    activeStructuredOffer &&
    !req.lockedOfferId &&
    fullQa.retentionQa.passed &&
    fullQa.preQa.status !== 'blocked' &&
    fullQa.claimValidation &&
    fullQa.claimValidation.issues
      .filter((i) => i.severity === 'critical')
      .every(
        (i) =>
          i.code === 'VOICEOVER_BUDGET_DROPPED_CONDITION' ||
          i.code === 'MISSING_OFFER_CONDITIONS',
      )
  ) {
    const downgraded = resolveOfferDecisionSyncFromCatalog({
      catalog: resolvedDecision.catalog,
      articleTitle: req.articleTitle,
      articleSummary: req.articleText,
      articleCategory: req.articleCategory,
      offerMode: req.offerMode,
      ctaModeOverride: 'category_or_calculator_card',
      lockedCategoryId: req.lockedCategoryId,
      excludeOfferIds: [activeStructuredOffer.offer_id],
      downgradeReason:
        'Warunki oferty nie zmieściły się w limicie słów lektora (38–48 słów) — wycofano konkretną ofertę na rzecz kategorii/kalkulatora.',
    });
    snapshot = downgraded.snapshot;
    activeStructuredOffer = null;
    isNeutralCta = snapshot.ctaMode === 'neutral_cta';
    publicPortalUrl = snapshot.canonicalUrl || 'https://raport-finansowy24.pl/savings';
    offerRelevance = {
      ...offerRelevance,
      band: 'rejected',
      requiresHumanConfirmation: false,
      blockingReasons: [
        ...offerRelevance.blockingReasons,
        'Warunki oferty nie zmieściły się w limicie słów lektora bez utraty zgodności.',
      ],
    };
    offerAndMeta = buildOfferAndMetaPayload(snapshot, null);
    matchedOffer = offerAndMeta.matchedOffer;
    normalizedSocialMeta = offerAndMeta.socialMeta;
    normalizedAutomationPack = offerAndMeta.automationPack;
    const strippedClips = finalClips.map((c) => ({
      ...c,
      offerId: undefined,
      protectedConditionSummary: undefined,
      dataOrigin: c.dataOrigin === 'offer' ? ('editorial' as SceneDataOrigin) : c.dataOrigin,
      sceneRole:
        c.sceneRole === 'market_example' || c.sceneRole === 'conditions'
          ? ('viewer_impact' as EditorialSceneRole)
          : c.sceneRole,
    }));
    const recomputedDowngraded = normalizeClipsTimeline(strippedClips);
    finalClips = recomputedDowngraded.clips;
    computedDurationSec = recomputedDowngraded.totalDurationSec;
    fullQa = evaluateFullScriptQa(finalClips);
    retentionQa = fullQa.retentionQa;
  }

  // At most one full QA repair plus one short hard-length follow-up; never
  // restart full script generation when the upstream model is degraded.

  if (!fullQa.passed) {
    const blockedSummary = {
      issues: Array.from(
        new Set(
          fullQa.combinedErrors.map((error) => {
            const claimCode = error.match(/^\[([A-Z0-9_]+)\]/)?.[1];
            if (claimCode) return claimCode;
            if (/hook/i.test(error)) return 'HOOK';
            if (/słów|znaków|word|char/i.test(error)) return 'VOICEOVER_LENGTH';
            if (/proof/i.test(error)) return 'PROOF_SCENES';
            if (/cta/i.test(error)) return 'CTA';
            return 'RETENTION_QA';
          }),
        ),
      ),
      voiceoverWords: fullQa.retentionQa.totalVoiceoverWords,
      clips: finalClips.length,
      newsFacts: newsFacts.length,
    };
    console.error(`[Retention QA] QA_BLOCKED po auto-naprawie: ${JSON.stringify(blockedSummary)}`);
    throw new Error(`QA_BLOCKED: ${fullQa.combinedErrors.join(' ')}`);
  }

  const finalFullVoiceover =
    finalClips
      .map((c) => c.voiceoverPl.trim())
      .filter(Boolean)
      .join(' ') || parsed.fullVoiceoverPl;

  const normalizedHookText =
    finalClips[0]?.onScreenText || strengthenGeneratedHookText(parsed.hookAnalysis?.hookText ?? '');
  const hookWords = retentionQa.hookWordCount;

  const formulaUiCompat =
    canonicalHookFormula === 'warning'
      ? 'mistake_warning'
      : canonicalHookFormula === 'ranking'
      ? 'list_tease'
      : 'contrarian';

  return {
    scriptTitle: parsed.scriptTitle,
    sourceLabel: defaultSourceLabel,
    totalDurationSec: computedDurationSec || parsed.totalDurationSec || 18,
    hookFormula: canonicalHookFormula,
    videoFormat: canonicalVideoFormat,
    retentionQa,
    hookAnalysis: {
      ...parsed.hookAnalysis,
      formulaUsed: formulaUiCompat,
      formatUsed: canonicalVideoFormat,
      hookText: sanitizeProhibitedGuaranteePhrases(normalizedHookText),
      wordCount: hookWords,
      hasConcreteNumber: retentionQa.hookHasNumericToken,
      triggersUsed: normalizedTriggers,
    },
    matchedOffer,
    offerId: snapshot.offerId ?? requestedOfferId ?? null,
    ...(snapshot.offerId || requestedOfferId
      ? { offerSelectionSource: resolvedOfferSource ?? 'auto_top_match' }
      : {}),
    offerDecisionSnapshot: snapshot,
    offerCandidates,
    ctaAlternatives: Array.isArray(parsed.ctaAlternatives) ? parsed.ctaAlternatives : [],
    clips: finalClips,
    fullVoiceoverPl: finalFullVoiceover,
    socialMeta: normalizedSocialMeta,
    ...(normalizedAutomationPack ? { automationPack: normalizedAutomationPack } : {}),
    groundingSources,
    groundedFactsSummary,
    groundingStatus: 'not_requested',
    ...(v2Enabled
      ? {
          schemaVersion: 'v2_editorial_commercial' as const,
          newsFacts,
          structuredOffer: activeStructuredOffer,
          offerRelevance,
          calculation,
          ...(fullQa.claimValidation ? { claimValidation: fullQa.claimValidation } : {}),
        }
      : {
          schemaVersion: 'v1_legacy' as const,
        }),
    ...(latestFailoverNotice ? { failoverNotice: latestFailoverNotice } : {}),
  };
}
