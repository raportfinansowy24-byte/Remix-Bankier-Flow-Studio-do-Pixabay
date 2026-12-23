import crypto from 'node:crypto';
import type {
  DiagnosticAvailabilityStatus,
  GeminiDiagnosticErrorCategory,
  GeminiDiagnosticKeySummary,
  GeminiDiagnosticLockState,
  GeminiDiagnosticProjectGroup,
  GeminiDiagnosticResetSource,
  GeminiDiagnosticResult,
  GeminiDiagnosticRunRecord,
  GeminiDiagnosticRunSummaryCounts,
  GeminiDiagnosticScope,
  GeminiDiagnosticsHistoryResponse,
  GeminiDiagnosticsSnapshot,
} from '../src/types.ts';
import {
  createClientForSlot,
  extractQuotaDiagnostics,
  getGeminiKeyPool,
  type GeminiKeySlot,
} from './gemini.ts';
import {
  acquireGeminiDiagnosticLockInSupabase,
  hasTrustedServerSupabaseConfig,
  listGeminiDiagnosticHistoryFromSupabase,
  persistGeminiDiagnosticResults,
  persistGeminiDiagnosticRun,
  readActiveGeminiDiagnosticLockFromSupabase,
  releaseGeminiDiagnosticLockInSupabase,
  type SupabaseGeminiDiagnosticLockRow,
  type SupabaseGeminiDiagnosticResultRow,
  type SupabaseGeminiDiagnosticRunRow,
} from './supabase.ts';

export const GEMINI_DIAGNOSTIC_LOCK_KEY = 'gemini_probe_global';
export const ALLOWED_DIAGNOSTIC_MODELS = [
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
] as const;
export const DEFAULT_DIAGNOSTIC_MODELS: string[] = ['gemini-4-hydrogen'];
export const ALLOWED_DIAGNOSTIC_SCOPES: GeminiDiagnosticScope[] = [
  'standard',
  'search',
];
export const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
export const DEFAULT_RUN_TIMEOUT_MS = 90_000;
export const DEFAULT_LOCK_TTL_SECONDS = 120;
const LOCAL_SAFETY_CAP_SECONDS_LIMIT = 60;
const MAX_RAM_RUNS = 25;

export const DIAGNOSTIC_COST_NOTICE =
  'Uwaga kosztowa: maxOutputTokens=1 NIE oznacza kosztu 1 tokena za całe żądanie. Każda próba nalicza tokeny wejściowe promptu, a tryb Google Search Grounding może podlegać osobnym limitom i rozliczeniom wyszukiwania. Testy uruchamiaj wyłącznie ręcznie.';

export class GeminiDiagnosticConflictError extends Error {
  statusCode = 409;
  lock: GeminiDiagnosticLockState;

  constructor(message: string, lock: GeminiDiagnosticLockState) {
    super(message);
    this.name = 'GeminiDiagnosticConflictError';
    this.lock = lock;
  }
}

export class GeminiDiagnosticValidationError extends Error {
  statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'GeminiDiagnosticValidationError';
  }
}

export interface ProbeCallResult {
  httpStatus: number;
  latencyMs: number;
}

export interface GeminiDiagnosticsPersistenceAdapter {
  isConfigured: () => boolean;
  acquireLock: (input: {
    lockKey: string;
    runId: string;
    ownerInstanceId: string;
    ttlSeconds: number;
  }) => Promise<
    | { ok: true; acquired: boolean; lock: SupabaseGeminiDiagnosticLockRow | null }
    | { ok: false; code: 'SUPABASE_UNCONFIGURED' | 'SUPABASE_ERROR'; message: string }
  >;
  releaseLock: (input: {
    lockKey: string;
    runId: string;
  }) => Promise<{ ok: true; released: boolean } | { ok: false; message: string }>;
  readActiveLock: (
    lockKey: string,
  ) => Promise<
    | { ok: true; lock: SupabaseGeminiDiagnosticLockRow | null }
    | { ok: false; code: 'SUPABASE_UNCONFIGURED' | 'SUPABASE_ERROR'; message: string }
  >;
  saveRun: (
    row: SupabaseGeminiDiagnosticRunRow,
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  saveResults: (
    rows: SupabaseGeminiDiagnosticResultRow[],
  ) => Promise<{ ok: true } | { ok: false; message: string }>;
  listHistory: (options: { limit?: number; offset?: number }) => Promise<
    | {
        ok: true;
        runs: SupabaseGeminiDiagnosticRunRow[];
        results: SupabaseGeminiDiagnosticResultRow[];
        hasMore: boolean;
      }
    | { ok: false; code: 'SUPABASE_UNCONFIGURED' | 'SUPABASE_ERROR'; message: string }
  >;
}

export interface GeminiDiagnosticsDeps {
  getKeyPool?: () => GeminiKeySlot[];
  executeProbe?: (input: {
    slot: GeminiKeySlot;
    model: string;
    scope: GeminiDiagnosticScope;
    timeoutMs: number;
  }) => Promise<ProbeCallResult>;
  persistence?: GeminiDiagnosticsPersistenceAdapter;
  nowMs?: () => number;
  instanceId?: string;
  probeTimeoutMs?: number;
  runTimeoutMs?: number;
  lockTtlSeconds?: number;
}

interface DiagnosticsMemoryState {
  runs: GeminiDiagnosticRunRecord[];
  resultsByRunId: Map<string, GeminiDiagnosticResult[]>;
  latestResultByKey: Map<string, GeminiDiagnosticResult>;
  lastPersistenceError: string | null;
  activeInProcessLock: {
    runId: string;
    ownerInstanceId: string;
    acquiredAt: string;
    expiresAt: string;
  } | null;
}

const defaultPersistence: GeminiDiagnosticsPersistenceAdapter = {
  isConfigured: () => hasTrustedServerSupabaseConfig,
  acquireLock: acquireGeminiDiagnosticLockInSupabase,
  releaseLock: releaseGeminiDiagnosticLockInSupabase,
  readActiveLock: readActiveGeminiDiagnosticLockFromSupabase,
  saveRun: persistGeminiDiagnosticRun,
  saveResults: persistGeminiDiagnosticResults,
  listHistory: listGeminiDiagnosticHistoryFromSupabase,
};

const defaultInstanceId =
  (process.env.RAILWAY_REPLICA_ID || process.env.HOSTNAME || '').trim().slice(0, 64) ||
  `proc-${crypto.randomBytes(4).toString('hex')}`;

function createEmptyMemoryState(): DiagnosticsMemoryState {
  return {
    runs: [],
    resultsByRunId: new Map(),
    latestResultByKey: new Map(),
    lastPersistenceError: null,
    activeInProcessLock: null,
  };
}

let memoryState: DiagnosticsMemoryState = createEmptyMemoryState();

export function resetGeminiDiagnosticsMemoryForTests(): void {
  memoryState = createEmptyMemoryState();
}

export function hashGeminiKeyFingerprint(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 10);
}

export function redactGeminiSecrets(text: string, knownSecrets: string[] = []): string {
  let out = String(text ?? '').replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED]');
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

function safeTruncate(text: string | null | undefined, maxLen = 280): string | null {
  if (!text) return null;
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function makeEmptySummaryCounts(): GeminiDiagnosticRunSummaryCounts {
  return {
    AVAILABLE: 0,
    LIMITED: 0,
    BLOCKED: 0,
    ERROR: 0,
    UNKNOWN: 0,
  };
}

function resultBucketKey(
  quotaGroupId: string,
  envName: string,
  model: string,
  scope: GeminiDiagnosticScope,
): string {
  return `${quotaGroupId}::${envName}::${model}::${scope}`;
}

function extractHttpStatusFromError(err: unknown): number | null {
  if (!err || typeof err !== 'object') {
    const str = String(err ?? '');
    const m = str.match(/\bHTTP(?:\/\d(?:\.\d)?)?\s+([45]\d{2})\b/i) ??
      str.match(/["']?(?:status|statusCode|code)["']?\s*[:=]\s*["']?([45]\d{2})\b/i);
    return m ? Number(m[1]) : null;
  }
  const seen = new WeakSet<object>();
  const walk = (val: unknown, depth: number): number | null => {
    if (!val || typeof val !== 'object' || depth > 8 || seen.has(val as object)) return null;
    seen.add(val as object);
    const rec = val as Record<string, unknown>;
    for (const field of ['status', 'statusCode', 'code']) {
      const cand = rec[field];
      if (typeof cand === 'number' && Number.isInteger(cand) && cand >= 400 && cand <= 599) {
        return cand;
      }
      if (typeof cand === 'string' && /^[45]\d{2}$/.test(cand.trim())) {
        return Number(cand.trim());
      }
    }
    for (const field of ['error', 'response', 'data', 'body', 'cause']) {
      const found = walk(rec[field], depth + 1);
      if (found !== null) return found;
    }
    if (typeof rec.message === 'string') {
      const m =
        rec.message.match(/["']code["']\s*:\s*([45]\d{2})\b/) ??
        rec.message.match(/\bHTTP\s+([45]\d{2})\b/i);
      if (m) return Number(m[1]);
    }
    return null;
  };
  return walk(err, 0);
}

function serializeErrorText(err: unknown, knownSecrets: string[]): string {
  if (typeof err === 'string') return redactGeminiSecrets(err, knownSecrets);
  if (err instanceof Error) {
    const extra: string[] = [err.message];
    const rec = err as unknown as Record<string, unknown>;
    if (rec.status !== undefined) extra.push(`status=${String(rec.status)}`);
    if (rec.code !== undefined) extra.push(`code=${String(rec.code)}`);
    if (rec.details !== undefined) {
      try {
        extra.push(JSON.stringify(rec.details));
      } catch {
        // ignore
      }
    }
    if (rec.error !== undefined) {
      try {
        extra.push(JSON.stringify(rec.error));
      } catch {
        // ignore
      }
    }
    return redactGeminiSecrets(extra.join(' | '), knownSecrets);
  }
  try {
    return redactGeminiSecrets(JSON.stringify(err), knownSecrets);
  } catch {
    return redactGeminiSecrets(String(err ?? ''), knownSecrets);
  }
}

export interface ClassifiedProbeError {
  availabilityStatus: DiagnosticAvailabilityStatus;
  httpStatus: number | null;
  errorCategory: GeminiDiagnosticErrorCategory;
  quotaKind: GeminiDiagnosticResult['quotaKind'];
  quotaMetric: string | null;
  quotaId: string | null;
  quotaValue: string | null;
  providerRetryDelaySec: number | null;
  resetSource: GeminiDiagnosticResetSource;
  localCooldownSec: number | null;
  diagnosticMessage: string | null;
  unconfirmedLimitNote: string | null;
}

export function classifyDiagnosticError(
  err: unknown,
  scope: GeminiDiagnosticScope,
  knownSecrets: string[] = [],
): ClassifiedProbeError {
  const raw = serializeErrorText(err, knownSecrets);
  const lower = raw.toLowerCase();
  const httpStatus = extractHttpStatusFromError(err);

  // Timeout check (before HTTP fallback)
  if (
    /przekroczono czas oczekiwania|timed out|timeout|aborted|deadline_exceeded/i.test(raw) &&
    httpStatus !== 500 &&
    httpStatus !== 503
  ) {
    return {
      availabilityStatus: 'ERROR',
      httpStatus: httpStatus ?? null,
      errorCategory: 'timeout',
      quotaKind: null,
      quotaMetric: null,
      quotaId: null,
      quotaValue: null,
      providerRetryDelaySec: null,
      resetSource: 'unknown',
      localCooldownSec: null,
      diagnosticMessage: safeTruncate(redactGeminiSecrets(raw || 'Przekroczono limit czasu testu.', knownSecrets)),
      unconfirmedLimitNote: null,
    };
  }

  // Network errors
  if (
    httpStatus === null &&
    /\b(econnrefused|econnreset|enotfound|etimedout|fetch failed|network error|socket hang up)\b/i.test(raw)
  ) {
    return {
      availabilityStatus: 'ERROR',
      httpStatus: null,
      errorCategory: 'network_error',
      quotaKind: null,
      quotaMetric: null,
      quotaId: null,
      quotaValue: null,
      providerRetryDelaySec: null,
      resetSource: 'unknown',
      localCooldownSec: null,
      diagnosticMessage: safeTruncate(redactGeminiSecrets(raw, knownSecrets)),
      unconfirmedLimitNote: null,
    };
  }

  const isAuthHint =
    httpStatus === 401 ||
    httpStatus === 403 ||
    /\b(UNAUTHENTICATED|PERMISSION_DENIED|API_KEY_INVALID|SERVICE_DISABLED)\b/.test(raw);
  const diag = extractQuotaDiagnostics(err, isAuthHint);
  const safeDiagMsg = safeTruncate(redactGeminiSecrets(diag.readableMessage || raw, knownSecrets));
  const providerRetryDelaySec =
    diag.retryDelayMs > 0 ? Math.max(1, Math.ceil(diag.retryDelayMs / 1000)) : null;

  // HTTP 400
  if (httpStatus === 400 || /\bINVALID_ARGUMENT\b/.test(raw)) {
    return {
      availabilityStatus: 'ERROR',
      httpStatus: httpStatus ?? 400,
      errorCategory: 'invalid_request_or_config',
      quotaKind: null,
      quotaMetric: diag.quotaMetric ?? null,
      quotaId: diag.quotaId ?? null,
      quotaValue: diag.quotaValue ?? null,
      providerRetryDelaySec,
      resetSource: providerRetryDelaySec !== null ? 'provider' : 'unknown',
      localCooldownSec: null,
      diagnosticMessage: safeDiagMsg,
      unconfirmedLimitNote: null,
    };
  }

  // HTTP 401
  if (
    httpStatus === 401 ||
    /\b(API_KEY_INVALID|UNAUTHENTICATED)\b/.test(raw) ||
    lower.includes('api key not valid') ||
    lower.includes('invalid api key')
  ) {
    return {
      availabilityStatus: 'BLOCKED',
      httpStatus: httpStatus ?? 401,
      errorCategory: 'auth_invalid_key',
      quotaKind: 'auth',
      quotaMetric: null,
      quotaId: null,
      quotaValue: null,
      providerRetryDelaySec: null,
      resetSource: 'unknown',
      localCooldownSec: null,
      diagnosticMessage: safeDiagMsg,
      unconfirmedLimitNote: null,
    };
  }

  // HTTP 403
  if (httpStatus === 403 || /\b(PERMISSION_DENIED|SERVICE_DISABLED)\b/.test(raw)) {
    let errorCategory: GeminiDiagnosticErrorCategory = 'permission_denied';
    if (
      /\bSERVICE_DISABLED\b/.test(raw) ||
      lower.includes('has not been used in project') ||
      lower.includes('api is disabled') ||
      lower.includes('is disabled')
    ) {
      errorCategory = 'api_disabled';
    } else if (
      scope === 'search' &&
      (lower.includes('grounding') ||
        lower.includes('google search') ||
        lower.includes('googlesearch') ||
        lower.includes('search tool') ||
        lower.includes('web search'))
    ) {
      errorCategory = 'grounding_access_denied';
    } else if (
      lower.includes('model') &&
      (lower.includes('permission') ||
        lower.includes('denied') ||
        lower.includes('access') ||
        lower.includes('not available') ||
        lower.includes('not enabled'))
    ) {
      errorCategory = 'model_access_denied';
    }

    return {
      availabilityStatus: 'BLOCKED',
      httpStatus: httpStatus ?? 403,
      errorCategory,
      quotaKind: 'auth',
      quotaMetric: diag.quotaMetric ?? null,
      quotaId: diag.quotaId ?? null,
      quotaValue: diag.quotaValue ?? null,
      providerRetryDelaySec: null,
      resetSource: 'unknown',
      localCooldownSec: null,
      diagnosticMessage: safeDiagMsg,
      unconfirmedLimitNote: null,
    };
  }

  // HTTP 404
  if (httpStatus === 404 || /\bNOT_FOUND\b/.test(raw)) {
    return {
      availabilityStatus: 'BLOCKED',
      httpStatus: httpStatus ?? 404,
      errorCategory: 'model_or_endpoint_unavailable',
      quotaKind: null,
      quotaMetric: null,
      quotaId: null,
      quotaValue: null,
      providerRetryDelaySec: null,
      resetSource: 'unknown',
      localCooldownSec: null,
      diagnosticMessage: safeDiagMsg,
      unconfirmedLimitNote: null,
    };
  }

  // HTTP 429
  if (
    httpStatus === 429 ||
    /\bRESOURCE_EXHAUSTED\b/.test(raw) ||
    /exceeded your current quota|too many requests|rate limit/i.test(raw)
  ) {
    const resetSource: GeminiDiagnosticResetSource =
      providerRetryDelaySec !== null ? 'provider' : 'local_safety_cap';
    const localCooldownSec =
      providerRetryDelaySec !== null
        ? providerRetryDelaySec
        : LOCAL_SAFETY_CAP_SECONDS_LIMIT;

    if (diag.quotaKind === 'limit_zero' || diag.quotaValue === '0') {
      return {
        availabilityStatus: 'BLOCKED',
        httpStatus: httpStatus ?? 429,
        errorCategory: 'limit_zero',
        quotaKind: 'limit_zero',
        quotaMetric: diag.quotaMetric ?? null,
        quotaId: diag.quotaId ?? null,
        quotaValue: diag.quotaValue ?? '0',
        providerRetryDelaySec,
        resetSource: providerRetryDelaySec !== null ? 'provider' : 'unknown',
        localCooldownSec: providerRetryDelaySec,
        diagnosticMessage: safeDiagMsg,
        unconfirmedLimitNote: null,
      };
    }

    if (diag.quotaKind === 'per_day') {
      return {
        availabilityStatus: 'BLOCKED',
        httpStatus: httpStatus ?? 429,
        errorCategory: 'rpd_exhausted',
        quotaKind: 'per_day',
        quotaMetric: diag.quotaMetric ?? null,
        quotaId: diag.quotaId ?? null,
        quotaValue: diag.quotaValue ?? null,
        providerRetryDelaySec,
        resetSource,
        localCooldownSec,
        diagnosticMessage: safeDiagMsg,
        unconfirmedLimitNote:
          providerRetryDelaySec === null
            ? 'Google nie zwrócił dokładnego czasu resetu RPD — nie zakładamy sztywnego 24h.'
            : null,
      };
    }

    if (diag.quotaKind === 'per_minute') {
      return {
        availabilityStatus: 'LIMITED',
        httpStatus: httpStatus ?? 429,
        errorCategory: 'rpm_exhausted',
        quotaKind: 'per_minute',
        quotaMetric: diag.quotaMetric ?? null,
        quotaId: diag.quotaId ?? null,
        quotaValue: diag.quotaValue ?? null,
        providerRetryDelaySec,
        resetSource,
        localCooldownSec,
        diagnosticMessage: safeDiagMsg,
        unconfirmedLimitNote: null,
      };
    }

    if (diag.quotaKind === 'per_token') {
      return {
        availabilityStatus: 'LIMITED',
        httpStatus: httpStatus ?? 429,
        errorCategory: 'tpm_exhausted',
        quotaKind: 'per_token',
        quotaMetric: diag.quotaMetric ?? null,
        quotaId: diag.quotaId ?? null,
        quotaValue: diag.quotaValue ?? null,
        providerRetryDelaySec,
        resetSource,
        localCooldownSec,
        diagnosticMessage: safeDiagMsg,
        unconfirmedLimitNote: null,
      };
    }

    // Ambiguous 429 without metric detail -> UNKNOWN with explicit note
    return {
      availabilityStatus: 'UNKNOWN',
      httpStatus: httpStatus ?? 429,
      errorCategory: 'quota_ambiguous',
      quotaKind: 'quota',
      quotaMetric: diag.quotaMetric ?? null,
      quotaId: diag.quotaId ?? null,
      quotaValue: diag.quotaValue ?? null,
      providerRetryDelaySec,
      resetSource: providerRetryDelaySec !== null ? 'provider' : 'local_safety_cap',
      localCooldownSec,
      diagnosticMessage: safeDiagMsg,
      unconfirmedLimitNote:
        'Limit niepotwierdzony szczegółową metryką Google (brak quotaMetric/quotaValue/PerDay/PerMinute w odpowiedzi) — nie traktuj jako pewnego limit=0 ani stałego czasu resetu.',
    };
  }

  // HTTP 500 / 502 / 503 / 504
  if (
    httpStatus === 500 ||
    httpStatus === 502 ||
    httpStatus === 503 ||
    httpStatus === 504 ||
    /\b(INTERNAL|UNAVAILABLE|BAD_GATEWAY)\b/.test(raw)
  ) {
    return {
      availabilityStatus: 'LIMITED',
      httpStatus: httpStatus ?? 503,
      errorCategory: 'google_transient_error',
      quotaKind: null,
      quotaMetric: null,
      quotaId: null,
      quotaValue: null,
      providerRetryDelaySec,
      resetSource: providerRetryDelaySec !== null ? 'provider' : 'local_safety_cap',
      localCooldownSec: providerRetryDelaySec ?? LOCAL_SAFETY_CAP_SECONDS_LIMIT,
      diagnosticMessage: safeDiagMsg,
      unconfirmedLimitNote: null,
    };
  }

  return {
    availabilityStatus: 'ERROR',
    httpStatus,
    errorCategory: 'unknown_error',
    quotaKind: null,
    quotaMetric: null,
    quotaId: null,
    quotaValue: null,
    providerRetryDelaySec: null,
    resetSource: 'unknown',
    localCooldownSec: null,
    diagnosticMessage: safeDiagMsg || 'Nieznany błąd diagnostyki.',
    unconfirmedLimitNote: null,
  };
}

function toRunRecord(row: SupabaseGeminiDiagnosticRunRow): GeminiDiagnosticRunRecord {
  const s = row.summary_json && typeof row.summary_json === 'object' ? row.summary_json : {};
  return {
    id: row.id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    status: row.status,
    triggeredBy: row.triggered_by,
    instanceId: row.instance_id,
    modelsChecked: Array.isArray(row.models_checked) ? row.models_checked : [],
    scopesChecked: Array.isArray(row.scopes_checked) ? row.scopes_checked : [],
    totalKeys: Number(row.total_keys ?? 0),
    totalProjects: Number(row.total_projects ?? 0),
    supabasePersisted: Boolean(row.supabase_persisted),
    summary: {
      AVAILABLE: Number(s.AVAILABLE ?? 0),
      LIMITED: Number(s.LIMITED ?? 0),
      BLOCKED: Number(s.BLOCKED ?? 0),
      ERROR: Number(s.ERROR ?? 0),
      UNKNOWN: Number(s.UNKNOWN ?? 0),
    },
    errorMessage: row.error_message,
  };
}

function toRunRow(run: GeminiDiagnosticRunRecord): SupabaseGeminiDiagnosticRunRow {
  return {
    id: run.id,
    started_at: run.startedAt,
    finished_at: run.finishedAt,
    status: run.status,
    triggered_by: run.triggeredBy,
    instance_id: run.instanceId,
    models_checked: run.modelsChecked,
    scopes_checked: run.scopesChecked,
    total_keys: run.totalKeys,
    total_projects: run.totalProjects,
    supabase_persisted: run.supabasePersisted,
    summary_json: {
      AVAILABLE: run.summary.AVAILABLE,
      LIMITED: run.summary.LIMITED,
      BLOCKED: run.summary.BLOCKED,
      ERROR: run.summary.ERROR,
      UNKNOWN: run.summary.UNKNOWN,
    },
    error_message: run.errorMessage,
  };
}

function toResultRecord(
  row: SupabaseGeminiDiagnosticResultRow,
  nowMs: number,
): GeminiDiagnosticResult {
  const localCooldownSec =
    row.local_cooldown_until && Date.parse(row.local_cooldown_until) > nowMs
      ? Math.max(1, Math.ceil((Date.parse(row.local_cooldown_until) - nowMs) / 1000))
      : 0;
  return {
    id: row.id,
    runId: row.run_id,
    checkedAt: row.checked_at,
    envName: row.env_name,
    keyFingerprint: row.key_fingerprint,
    projectId: row.project_id,
    quotaGroupId: row.quota_group_id,
    isProjectMapped: Boolean(row.is_project_mapped),
    model: row.model,
    scope: row.scope,
    availabilityStatus: row.availability_status,
    httpStatus: row.http_status,
    errorCategory: (row.error_category || 'none') as GeminiDiagnosticErrorCategory,
    quotaKind: (row.quota_kind || null) as GeminiDiagnosticResult['quotaKind'],
    quotaMetric: row.quota_metric,
    quotaId: row.quota_id,
    quotaValue: row.quota_value,
    providerRetryDelaySec: row.provider_retry_delay_sec,
    resetSource: row.reset_source,
    localCooldownUntil: row.local_cooldown_until,
    localCooldownSec: row.local_cooldown_until ? localCooldownSec : null,
    latencyMs: row.latency_ms,
    diagnosticMessage: row.diagnostic_message,
    rawErrorPresent: Boolean(row.raw_error_present),
    unconfirmedLimitNote:
      row.error_category === 'quota_ambiguous'
        ? 'Limit niepotwierdzony szczegółową metryką Google — nie traktuj jako pewnego limit=0 ani stałego czasu resetu.'
        : null,
  };
}

function toResultRow(res: GeminiDiagnosticResult): SupabaseGeminiDiagnosticResultRow {
  return {
    id: res.id,
    run_id: res.runId,
    checked_at: res.checkedAt,
    env_name: res.envName,
    key_fingerprint: res.keyFingerprint.slice(0, 16),
    project_id: res.projectId,
    quota_group_id: res.quotaGroupId,
    is_project_mapped: res.isProjectMapped,
    model: res.model,
    scope: res.scope,
    availability_status: res.availabilityStatus,
    http_status: res.httpStatus,
    error_category: res.errorCategory,
    quota_kind: res.quotaKind,
    quota_metric: res.quotaMetric,
    quota_id: res.quotaId,
    quota_value: res.quotaValue,
    provider_retry_delay_sec: res.providerRetryDelaySec,
    reset_source: res.resetSource,
    local_cooldown_until: res.localCooldownUntil,
    latency_ms: res.latencyMs,
    diagnostic_message: res.diagnosticMessage,
    raw_error_present: res.rawErrorPresent,
  };
}

function storeRunInMemory(
  run: GeminiDiagnosticRunRecord,
  results: GeminiDiagnosticResult[],
): void {
  memoryState.runs = [run, ...memoryState.runs.filter((r) => r.id !== run.id)].slice(
    0,
    MAX_RAM_RUNS,
  );
  memoryState.resultsByRunId.set(run.id, results);
  while (memoryState.resultsByRunId.size > MAX_RAM_RUNS) {
    const oldestId = memoryState.runs[memoryState.runs.length - 1]?.id;
    const keys = [...memoryState.resultsByRunId.keys()];
    const toDelete = keys.find((k) => !memoryState.runs.some((r) => r.id === k)) ?? oldestId;
    if (!toDelete || !memoryState.resultsByRunId.delete(toDelete)) break;
  }
  for (const res of results) {
    const bucket = resultBucketKey(res.quotaGroupId, res.envName, res.model, res.scope);
    const prev = memoryState.latestResultByKey.get(bucket);
    if (!prev || res.checkedAt >= prev.checkedAt) {
      memoryState.latestResultByKey.set(bucket, res);
    }
  }
}

export function validateProbeRequest(raw: unknown): {
  models: string[];
  scopes: GeminiDiagnosticScope[];
} {
  const body =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};

  let models: string[] = [...DEFAULT_DIAGNOSTIC_MODELS];
  if (body.models !== undefined) {
    if (!Array.isArray(body.models) || body.models.length === 0) {
      throw new GeminiDiagnosticValidationError(
        'Pole models musi być niepustą tablicą dozwolonych modeli.',
      );
    }
    const allowedSet = new Set<string>(ALLOWED_DIAGNOSTIC_MODELS);
    const unique: string[] = [];
    for (const item of body.models) {
      if (typeof item !== 'string' || !allowedSet.has(item.trim())) {
        throw new GeminiDiagnosticValidationError(
          `Niedozwolony model diagnostyczny. Dozwolone: ${ALLOWED_DIAGNOSTIC_MODELS.join(', ')}.`,
        );
      }
      const trimmed = item.trim();
      if (!unique.includes(trimmed)) unique.push(trimmed);
    }
    models = unique;
  }

  let scopes: GeminiDiagnosticScope[] = ['standard', 'search'];
  if (body.scopes !== undefined) {
    if (!Array.isArray(body.scopes) || body.scopes.length === 0) {
      throw new GeminiDiagnosticValidationError(
        'Pole scopes musi być niepustą tablicą: standard, search.',
      );
    }
    const allowedScopes = new Set<string>(ALLOWED_DIAGNOSTIC_SCOPES);
    const unique: GeminiDiagnosticScope[] = [];
    for (const item of body.scopes) {
      if (typeof item !== 'string' || !allowedScopes.has(item.trim())) {
        throw new GeminiDiagnosticValidationError(
          'Niedozwolony tryb diagnostyczny. Dozwolone: standard, search.',
        );
      }
      const trimmed = item.trim() as GeminiDiagnosticScope;
      if (!unique.includes(trimmed)) unique.push(trimmed);
    }
    scopes = unique;
  }

  return { models, scopes };
}

function aggregateStatus(statuses: DiagnosticAvailabilityStatus[]): DiagnosticAvailabilityStatus {
  if (statuses.length === 0) return 'UNKNOWN';
  if (statuses.every((s) => s === 'UNKNOWN')) return 'UNKNOWN';
  const known = statuses.filter((s) => s !== 'UNKNOWN');
  if (known.some((s) => s === 'AVAILABLE')) {
    return known.every((s) => s === 'AVAILABLE') ? 'AVAILABLE' : 'LIMITED';
  }
  if (known.some((s) => s === 'LIMITED')) return 'LIMITED';
  if (known.some((s) => s === 'BLOCKED')) return 'BLOCKED';
  if (known.some((s) => s === 'ERROR')) return 'ERROR';
  return 'UNKNOWN';
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `Przekroczono czas oczekiwania na test diagnostyczny (${Math.round(timeoutMs / 1000)}s): ${label}`,
        ),
      );
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

async function defaultExecuteProbe(input: {
  slot: GeminiKeySlot;
  model: string;
  scope: GeminiDiagnosticScope;
  timeoutMs: number;
}): Promise<ProbeCallResult> {
  const startedAt = Date.now();
  const ai = createClientForSlot(input.slot, undefined, input.timeoutMs);
  await withTimeout(
    ai.models.generateContent({
      model: input.model,
      contents: 'OK',
      config: {
        maxOutputTokens: 1,
        ...(input.scope === 'search' ? { tools: [{ googleSearch: {} }] } : {}),
      },
    }),
    input.timeoutMs,
    `${input.model}/${input.scope}`,
  );
  return {
    httpStatus: 200,
    latencyMs: Math.max(0, Date.now() - startedAt),
  };
}

async function getCurrentLockState(
  persistence: GeminiDiagnosticsPersistenceAdapter,
  nowMs: number,
): Promise<{ lock: GeminiDiagnosticLockState; persistenceError: string | null }> {
  const inProc = memoryState.activeInProcessLock;
  const configured = persistence.isConfigured();
  if (inProc && Date.parse(inProc.expiresAt) > nowMs) {
    return {
      lock: {
        locked: true,
        mode: configured ? 'distributed' : 'single_instance',
        runId: inProc.runId,
        ownerInstanceId: inProc.ownerInstanceId,
        acquiredAt: inProc.acquiredAt,
        expiresAt: inProc.expiresAt,
      },
      persistenceError: null,
    };
  }
  if (inProc && Date.parse(inProc.expiresAt) <= nowMs) {
    memoryState.activeInProcessLock = null;
  }

  if (!configured) {
    return {
      lock: {
        locked: false,
        mode: 'single_instance',
        runId: null,
        ownerInstanceId: null,
        acquiredAt: null,
        expiresAt: null,
      },
      persistenceError: null,
    };
  }

  const remote = await persistence.readActiveLock(GEMINI_DIAGNOSTIC_LOCK_KEY);
  if (!remote.ok) {
    return {
      lock: {
        locked: false,
        mode: 'single_instance',
        runId: null,
        ownerInstanceId: null,
        acquiredAt: null,
        expiresAt: null,
      },
      persistenceError: remote.code === 'SUPABASE_ERROR' ? remote.message : null,
    };
  }
  if (remote.lock && Date.parse(remote.lock.expires_at) > nowMs) {
    return {
      lock: {
        locked: true,
        mode: 'distributed',
        runId: remote.lock.run_id,
        ownerInstanceId: remote.lock.owner_instance_id,
        acquiredAt: remote.lock.acquired_at,
        expiresAt: remote.lock.expires_at,
      },
      persistenceError: null,
    };
  }
  return {
    lock: {
      locked: false,
      mode: 'distributed',
      runId: null,
      ownerInstanceId: null,
      acquiredAt: null,
      expiresAt: null,
    },
    persistenceError: null,
  };
}

export async function runGeminiDiagnosticsProbe(
  options: {
    models?: string[];
    scopes?: GeminiDiagnosticScope[];
    triggeredBy?: string;
  } = {},
  deps: GeminiDiagnosticsDeps = {},
): Promise<{
  run: GeminiDiagnosticRunRecord;
  results: GeminiDiagnosticResult[];
  persistenceError: string | null;
  lockMode: 'distributed' | 'single_instance';
}> {
  const validated = validateProbeRequest({
    ...(options.models ? { models: options.models } : {}),
    ...(options.scopes ? { scopes: options.scopes } : {}),
  });
  const getKeyPool = deps.getKeyPool ?? getGeminiKeyPool;
  const executeProbe = deps.executeProbe ?? defaultExecuteProbe;
  const persistence = deps.persistence ?? defaultPersistence;
  const nowFn = deps.nowMs ?? (() => Date.now());
  const instanceId = deps.instanceId ?? defaultInstanceId;
  const probeTimeoutMs = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const runTimeoutMs = deps.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
  const lockTtlSeconds = deps.lockTtlSeconds ?? DEFAULT_LOCK_TTL_SECONDS;

  const startMs = nowFn();
  const startedAt = new Date(startMs).toISOString();
  const runId = `diag-${startMs}-${crypto.randomBytes(4).toString('hex')}`;
  const lockExpiresAt = new Date(startMs + lockTtlSeconds * 1000).toISOString();
  const supabaseConfigured = persistence.isConfigured();

  // 1. In-process single-flight guard (checked synchronously before any await)
  if (
    memoryState.activeInProcessLock &&
    Date.parse(memoryState.activeInProcessLock.expiresAt) > startMs
  ) {
    throw new GeminiDiagnosticConflictError(
      'Inny test diagnostyczny Gemini już trwa. Poczekaj na jego zakończenie.',
      {
        locked: true,
        mode: supabaseConfigured ? 'distributed' : 'single_instance',
        runId: memoryState.activeInProcessLock.runId,
        ownerInstanceId: memoryState.activeInProcessLock.ownerInstanceId,
        acquiredAt: memoryState.activeInProcessLock.acquiredAt,
        expiresAt: memoryState.activeInProcessLock.expiresAt,
      },
    );
  }

  // Reserve local slot immediately so two concurrent calls in the same tick cannot slip past.
  memoryState.activeInProcessLock = {
    runId,
    ownerInstanceId: instanceId,
    acquiredAt: startedAt,
    expiresAt: lockExpiresAt,
  };

  let lockMode: 'distributed' | 'single_instance' = supabaseConfigured
    ? 'distributed'
    : 'single_instance';
  let acquiredRemoteLock = false;
  let persistenceError: string | null = null;

  try {
    // 2. Distributed lease lock via Supabase (multi-instance safe)
    if (supabaseConfigured) {
      const lockRes = await persistence.acquireLock({
        lockKey: GEMINI_DIAGNOSTIC_LOCK_KEY,
        runId,
        ownerInstanceId: instanceId,
        ttlSeconds: lockTtlSeconds,
      });
      if (lockRes.ok) {
        if (!lockRes.acquired) {
          throw new GeminiDiagnosticConflictError(
            'Inny test diagnostyczny Gemini już trwa na innej sesji lub instancji.',
            {
              locked: true,
              mode: 'distributed',
              runId: lockRes.lock?.run_id ?? null,
              ownerInstanceId: lockRes.lock?.owner_instance_id ?? null,
              acquiredAt: lockRes.lock?.acquired_at ?? null,
              expiresAt: lockRes.lock?.expires_at ?? null,
            },
          );
        }
        acquiredRemoteLock = true;
      } else {
        lockMode = 'single_instance';
        if (lockRes.code === 'SUPABASE_ERROR') {
          persistenceError = lockRes.message;
          console.warn(`[Gemini Diagnostics] Blokada rozproszona niedostępna, przełączam na single_instance: ${lockRes.message}`);
        }
      }
    }

    const pool = getKeyPool();
    const knownSecrets = pool.map((s) => s.apiKey);
    const totalProjects = new Set(pool.map((s) => s.quotaGroupId)).size;
    const summary = makeEmptySummaryCounts();

    const runRecord: GeminiDiagnosticRunRecord = {
      id: runId,
      startedAt,
      finishedAt: null,
      status: 'running',
      triggeredBy: (options.triggeredBy || 'operator').slice(0, 64),
      instanceId,
      modelsChecked: validated.models,
      scopesChecked: validated.scopes,
      totalKeys: pool.length,
      totalProjects,
      supabasePersisted: false,
      summary,
      errorMessage: null,
    };

    const results: GeminiDiagnosticResult[] = [];
    const deadlineMs = startMs + runTimeoutMs;
    let timedOut = false;

    for (const slot of pool) {
      const keyFingerprint = hashGeminiKeyFingerprint(slot.apiKey);
      for (const model of validated.models) {
        for (const scope of validated.scopes) {
          const checkStartMs = nowFn();
          if (checkStartMs >= deadlineMs) {
            timedOut = true;
            const timeoutRes: GeminiDiagnosticResult = {
              id: `${runId}-${slot.index}-${model}-${scope}`,
              runId,
              checkedAt: new Date(checkStartMs).toISOString(),
              envName: slot.envName,
              keyFingerprint,
              projectId: slot.quotaProjectId,
              quotaGroupId: slot.quotaGroupId,
              isProjectMapped: slot.quotaProjectConfigured,
              model,
              scope,
              availabilityStatus: 'UNKNOWN',
              httpStatus: null,
              errorCategory: 'timeout',
              quotaKind: null,
              quotaMetric: null,
              quotaId: null,
              quotaValue: null,
              providerRetryDelaySec: null,
              resetSource: 'unknown',
              localCooldownUntil: null,
              localCooldownSec: null,
              latencyMs: null,
              diagnosticMessage: 'Pominięto — przekroczono łączny limit czasu przebiegu diagnostycznego.',
              rawErrorPresent: false,
              unconfirmedLimitNote: null,
            };
            results.push(timeoutRes);
            summary.UNKNOWN += 1;
            continue;
          }

          // Strict single attempt (0 automatic retries)
          try {
            const probeRes = await withTimeout(
              executeProbe({ slot, model, scope, timeoutMs: probeTimeoutMs }),
              probeTimeoutMs,
              `${slot.envName}/${model}/${scope}`,
            );
            const checkedAt = new Date(nowFn()).toISOString();
            const result: GeminiDiagnosticResult = {
              id: `${runId}-${slot.index}-${model}-${scope}`,
              runId,
              checkedAt,
              envName: slot.envName,
              keyFingerprint,
              projectId: slot.quotaProjectId,
              quotaGroupId: slot.quotaGroupId,
              isProjectMapped: slot.quotaProjectConfigured,
              model,
              scope,
              availabilityStatus: 'AVAILABLE',
              httpStatus: probeRes.httpStatus,
              errorCategory: 'none',
              quotaKind: null,
              quotaMetric: null,
              quotaId: null,
              quotaValue: null,
              providerRetryDelaySec: null,
              resetSource: 'unknown',
              localCooldownUntil: null,
              localCooldownSec: null,
              latencyMs: probeRes.latencyMs,
              diagnosticMessage: 'OK',
              rawErrorPresent: false,
              unconfirmedLimitNote: null,
            };
            results.push(result);
            summary.AVAILABLE += 1;
          } catch (err) {
            const endMs = nowFn();
            const classified = classifyDiagnosticError(err, scope, knownSecrets);
            const localCooldownUntil =
              classified.localCooldownSec && classified.localCooldownSec > 0
                ? new Date(endMs + classified.localCooldownSec * 1000).toISOString()
                : null;
            const result: GeminiDiagnosticResult = {
              id: `${runId}-${slot.index}-${model}-${scope}`,
              runId,
              checkedAt: new Date(endMs).toISOString(),
              envName: slot.envName,
              keyFingerprint,
              projectId: slot.quotaProjectId,
              quotaGroupId: slot.quotaGroupId,
              isProjectMapped: slot.quotaProjectConfigured,
              model,
              scope,
              availabilityStatus: classified.availabilityStatus,
              httpStatus: classified.httpStatus,
              errorCategory: classified.errorCategory,
              quotaKind: classified.quotaKind,
              quotaMetric: classified.quotaMetric,
              quotaId: classified.quotaId,
              quotaValue: classified.quotaValue,
              providerRetryDelaySec: classified.providerRetryDelaySec,
              resetSource: classified.resetSource,
              localCooldownUntil,
              localCooldownSec: classified.localCooldownSec,
              latencyMs: Math.max(0, endMs - checkStartMs),
              diagnosticMessage: classified.diagnosticMessage,
              rawErrorPresent: true,
              unconfirmedLimitNote: classified.unconfirmedLimitNote,
            };
            results.push(result);
            summary[classified.availabilityStatus] += 1;
          }
        }
      }
    }

    runRecord.finishedAt = new Date(nowFn()).toISOString();
    runRecord.status = timedOut ? 'timed_out' : 'completed';
    runRecord.summary = summary;
    if (timedOut) {
      runRecord.errorMessage = 'Część testów została pominięta po przekroczeniu budżetu czasu przebiegu.';
    }

    // 3. Persist to Supabase (failure MUST NOT retry any Google API calls!)
    if (supabaseConfigured) {
      const saveRunRes = await persistence.saveRun(toRunRow({ ...runRecord, supabasePersisted: true }));
      if (!saveRunRes.ok) {
        persistenceError = persistenceError
          ? `${persistenceError}; ${saveRunRes.message}`
          : saveRunRes.message;
        runRecord.supabasePersisted = false;
        console.warn(`[Gemini Diagnostics] Nie udało się zapisać przebiegu w Supabase (nie ponawiam testów Google): ${saveRunRes.message}`);
      } else {
        const saveResOut = await persistence.saveResults(results.map(toResultRow));
        if (!saveResOut.ok) {
          persistenceError = persistenceError
            ? `${persistenceError}; ${saveResOut.message}`
            : saveResOut.message;
          runRecord.supabasePersisted = false;
          console.warn(`[Gemini Diagnostics] Nie udało się zapisać wyników w Supabase (nie ponawiam testów Google): ${saveResOut.message}`);
        } else {
          runRecord.supabasePersisted = true;
        }
      }
    }

    memoryState.lastPersistenceError = persistenceError;
    storeRunInMemory(runRecord, results);

    return {
      run: runRecord,
      results,
      persistenceError,
      lockMode,
    };
  } finally {
    // 4. Always release locks (even on error, conflict from remote, or timeout).
    if (acquiredRemoteLock) {
      try {
        await persistence.releaseLock({
          lockKey: GEMINI_DIAGNOSTIC_LOCK_KEY,
          runId,
        });
      } catch (releaseErr) {
        console.warn(
          `[Gemini Diagnostics] Błąd zwalniania blokady Supabase: ${
            releaseErr instanceof Error ? releaseErr.message : String(releaseErr)
          }`,
        );
      }
    }
    if (memoryState.activeInProcessLock?.runId === runId) {
      memoryState.activeInProcessLock = null;
    }
  }
}

export async function getGeminiDiagnosticsSnapshot(
  deps: GeminiDiagnosticsDeps = {},
): Promise<GeminiDiagnosticsSnapshot> {
  const getKeyPool = deps.getKeyPool ?? getGeminiKeyPool;
  const persistence = deps.persistence ?? defaultPersistence;
  const nowMs = (deps.nowMs ?? (() => Date.now()))();
  const supabaseConfigured = persistence.isConfigured();
  const pool = getKeyPool();

  let persistenceError: string | null = memoryState.lastPersistenceError;
  let supabaseReachable = false;
  let supabaseNote: string | null = supabaseConfigured
    ? null
    : 'Historia trwała niedostępna — brak konfiguracji Supabase (wyniki przechowywane tylko w pamięci RAM).';

  const { lock, persistenceError: lockErr } = await getCurrentLockState(persistence, nowMs);
  if (lockErr) {
    persistenceError = persistenceError ? `${persistenceError}; ${lockErr}` : lockErr;
  }

  // Merge latest durable results from Supabase when RAM is empty (e.g. after restart)
  let latestRun: GeminiDiagnosticRunRecord | null = memoryState.runs[0] ?? null;
  const mergedLatestByKey = new Map<string, GeminiDiagnosticResult>(
    memoryState.latestResultByKey,
  );

  if (supabaseConfigured) {
    const remote = await persistence.listHistory({ limit: 5, offset: 0 });
    if (remote.ok) {
      supabaseReachable = true;
      supabaseNote = 'Trwała historia Supabase aktywna.';
      const remoteRuns = remote.runs.map(toRunRecord);
      if (remoteRuns.length > 0 && (!latestRun || remoteRuns[0].startedAt >= latestRun.startedAt)) {
        latestRun = remoteRuns[0];
      }
      for (const row of remote.results) {
        const rec = toResultRecord(row, nowMs);
        const bucket = resultBucketKey(rec.quotaGroupId, rec.envName, rec.model, rec.scope);
        const existing = mergedLatestByKey.get(bucket);
        if (!existing || rec.checkedAt > existing.checkedAt) {
          mergedLatestByKey.set(bucket, rec);
        }
      }
    } else if (remote.code === 'SUPABASE_ERROR') {
      supabaseReachable = false;
      supabaseNote = 'Nie udało się odczytać historii Supabase — wyświetlany stan z pamięci RAM.';
      persistenceError = persistenceError ? `${persistenceError}; ${remote.message}` : remote.message;
    }
  }

  // Build project groups from the live configured key pool (no skipped keys).
  const groupMap = new Map<string, GeminiDiagnosticProjectGroup>();
  for (const slot of pool) {
    const keyFingerprint = hashGeminiKeyFingerprint(slot.apiKey);
    const keyResults: GeminiDiagnosticResult[] = [];
    for (const res of mergedLatestByKey.values()) {
      if (res.quotaGroupId === slot.quotaGroupId && res.envName === slot.envName) {
        // Recompute remaining local cooldown dynamically
        const localCooldownSec =
          res.localCooldownUntil && Date.parse(res.localCooldownUntil) > nowMs
            ? Math.max(1, Math.ceil((Date.parse(res.localCooldownUntil) - nowMs) / 1000))
            : res.localCooldownUntil
            ? 0
            : null;
        keyResults.push({ ...res, localCooldownSec });
      }
    }
    keyResults.sort((a, b) => a.model.localeCompare(b.model) || a.scope.localeCompare(b.scope));

    const stdStatuses = keyResults
      .filter((r) => r.scope === 'standard')
      .map((r) => r.availabilityStatus);
    const searchStatuses = keyResults
      .filter((r) => r.scope === 'search')
      .map((r) => r.availabilityStatus);
    const activeCooldownSec = keyResults.reduce(
      (max, r) => Math.max(max, r.localCooldownSec ?? 0),
      0,
    );
    const lastCheckedAt = keyResults.reduce<string | null>(
      (latest, r) => (!latest || r.checkedAt > latest ? r.checkedAt : latest),
      null,
    );

    const keySummary: GeminiDiagnosticKeySummary = {
      envName: slot.envName,
      label: slot.label,
      keyFingerprint,
      projectId: slot.quotaProjectId,
      quotaGroupId: slot.quotaGroupId,
      isProjectMapped: slot.quotaProjectConfigured,
      standardStatus: aggregateStatus(stdStatuses),
      searchStatus: aggregateStatus(searchStatuses),
      lastCheckedAt,
      activeCooldownSec,
      results: keyResults,
    };

    const existingGroup = groupMap.get(slot.quotaGroupId);
    if (!existingGroup) {
      groupMap.set(slot.quotaGroupId, {
        quotaGroupId: slot.quotaGroupId,
        projectId: slot.quotaProjectId,
        isProjectMapped: slot.quotaProjectConfigured,
        sharedKeyCount: 1,
        standardStatus: keySummary.standardStatus,
        searchStatus: keySummary.searchStatus,
        keys: [keySummary],
        models: [],
        lastCheckedAt,
      });
    } else {
      existingGroup.keys.push(keySummary);
      existingGroup.sharedKeyCount = existingGroup.keys.length;
      if (lastCheckedAt && (!existingGroup.lastCheckedAt || lastCheckedAt > existingGroup.lastCheckedAt)) {
        existingGroup.lastCheckedAt = lastCheckedAt;
      }
    }
  }

  const projects: GeminiDiagnosticProjectGroup[] = [...groupMap.values()].map((group) => {
    const allGroupResults = group.keys.flatMap((k) => k.results);
    const modelNames = new Set<string>(ALLOWED_DIAGNOSTIC_MODELS);
    for (const r of allGroupResults) modelNames.add(r.model);
    const models = [...modelNames].map((model) => ({
      model,
      standardStatus: aggregateStatus(
        allGroupResults
          .filter((r) => r.model === model && r.scope === 'standard')
          .map((r) => r.availabilityStatus),
      ),
      searchStatus: aggregateStatus(
        allGroupResults
          .filter((r) => r.model === model && r.scope === 'search')
          .map((r) => r.availabilityStatus),
      ),
    }));
    return {
      ...group,
      standardStatus: aggregateStatus(group.keys.map((k) => k.standardStatus)),
      searchStatus: aggregateStatus(group.keys.map((k) => k.searchStatus)),
      models,
    };
  });

  return {
    serverTimeIso: new Date(nowMs).toISOString(),
    supabaseConfigured,
    supabaseReachable,
    supabaseNote,
    persistenceError,
    lock,
    availableModels: [...ALLOWED_DIAGNOSTIC_MODELS],
    defaultModels: [...DEFAULT_DIAGNOSTIC_MODELS],
    totalKeys: pool.length,
    totalProjects: projects.length,
    unmappedKeysCount: pool.filter((s) => !s.quotaProjectConfigured).length,
    latestRun,
    projects,
    costNotice: DIAGNOSTIC_COST_NOTICE,
  };
}

export async function getGeminiDiagnosticsHistory(
  options: { limit?: number; offset?: number } = {},
  deps: GeminiDiagnosticsDeps = {},
): Promise<GeminiDiagnosticsHistoryResponse> {
  const persistence = deps.persistence ?? defaultPersistence;
  const nowMs = (deps.nowMs ?? (() => Date.now()))();
  const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 10)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  const supabaseConfigured = persistence.isConfigured();

  if (supabaseConfigured) {
    const remote = await persistence.listHistory({ limit, offset });
    if (remote.ok) {
      return {
        supabaseConfigured: true,
        source: 'supabase',
        runs: remote.runs.map(toRunRecord),
        results: remote.results.map((r) => toResultRecord(r, nowMs)),
        persistenceError: null,
        limit,
        offset,
        hasMore: remote.hasMore,
      };
    }
    const memSlice = memoryState.runs.slice(offset, offset + limit);
    const memResults = memSlice.flatMap((r) => memoryState.resultsByRunId.get(r.id) ?? []);
    return {
      supabaseConfigured: true,
      source: 'memory',
      runs: memSlice,
      results: memResults,
      persistenceError: remote.message,
      limit,
      offset,
      hasMore: offset + limit < memoryState.runs.length,
    };
  }

  const memSlice = memoryState.runs.slice(offset, offset + limit);
  const memResults = memSlice.flatMap((r) => memoryState.resultsByRunId.get(r.id) ?? []);
  return {
    supabaseConfigured: false,
    source: 'memory',
    runs: memSlice,
    results: memResults,
    persistenceError: null,
    limit,
    offset,
    hasMore: offset + limit < memoryState.runs.length,
  };
}

export function formatDiagnosticProbeReport(
  run: GeminiDiagnosticRunRecord,
  results: GeminiDiagnosticResult[],
): string {
  const lines: string[] = [
    `Gemini Diagnostic Probe (${run.id})`,
    `Status: ${run.status} | keys=${run.totalKeys} | projects=${run.totalProjects} | models=${run.modelsChecked.join(', ')} | scopes=${run.scopesChecked.join(', ')}`,
    `Summary: AVAILABLE=${run.summary.AVAILABLE} LIMITED=${run.summary.LIMITED} BLOCKED=${run.summary.BLOCKED} ERROR=${run.summary.ERROR} UNKNOWN=${run.summary.UNKNOWN}`,
    DIAGNOSTIC_COST_NOTICE,
    '',
  ];
  for (const r of results) {
    const projectLabel = r.projectId ? `project=${r.projectId}` : 'project=unmapped';
    const retryPart =
      r.providerRetryDelaySec !== null
        ? ` | providerRetryDelay=${r.providerRetryDelaySec}s`
        : r.localCooldownSec
        ? ` | localSafetyCap=${r.localCooldownSec}s`
        : '';
    const metricPart = r.quotaMetric ? ` | metric=${r.quotaMetric}` : '';
    const httpPart = r.httpStatus !== null ? `HTTP ${r.httpStatus}` : 'no-http';
    lines.push(
      `- ${r.envName} (sha256=${r.keyFingerprint}, ${projectLabel}) [${r.model}][${r.scope}]: ${r.availabilityStatus} (${httpPart}, ${r.errorCategory}${metricPart}${retryPart})`,
    );
    if (r.unconfirmedLimitNote) {
      lines.push(`  Note: ${r.unconfirmedLimitNote}`);
    }
  }
  return lines.join('\n');
}
