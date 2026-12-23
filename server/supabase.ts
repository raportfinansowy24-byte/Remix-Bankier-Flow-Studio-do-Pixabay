import { createClient, type SupabaseClient } from '@supabase/supabase-js';

export function normalizeSupabaseUrl(value: string): string {
  return value
    .trim()
    .replace(/\/rest\/v1\/?$/i, '')
    .replace(/\/+$/, '');
}

const rawUrl = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').trim();
const url = normalizeSupabaseUrl(rawUrl);
const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || process.env.VITE_SUPABASE_ANON_KEY || '').trim();

export const isSupabaseConfigured = Boolean(url && key);
export const hasTrustedServerSupabaseConfig = Boolean(
  url && (process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || process.env.SUPABASE_KEY?.trim()),
);
export const supabaseProjectRef = url.match(/^https?:\/\/([^.]+)\.supabase\.co/i)?.[1] || null;

let client: SupabaseClient | null = null;

export function getSupabase(): SupabaseClient | null {
  if (!isSupabaseConfigured) return null;
  if (!client) client = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  return client;
}

export async function getSupabaseStatus(): Promise<{
  configured: boolean;
  reachable: boolean;
  projectRef: string | null;
  message: string;
}> {
  const db = getSupabase();
  if (!db) return { configured: false, reachable: false, projectRef: null, message: 'Brak SUPABASE_URL i SUPABASE_KEY.' };
  try {
    const { error } = await db.from('short_pipeline_runs').select('id').limit(1);
    if (error) return { configured: true, reachable: false, projectRef: supabaseProjectRef, message: error.message };
    return { configured: true, reachable: true, projectRef: supabaseProjectRef, message: 'Połączenie z bazą Flow aktywne.' };
  } catch (error) {
    return {
      configured: true,
      reachable: false,
      projectRef: supabaseProjectRef,
      message: error instanceof Error ? error.message : 'Nie udało się połączyć z Supabase.',
    };
  }
}

export async function persistPipelineRun(input: {
  id: string;
  title: string;
  articleUrl?: string;
  niche?: string;
  hookText: string;
  ctaText?: string;
  selectedHookVariant?: string;
  facts: unknown[];
  plan: unknown;
  qualityGate?: unknown;
  architecture?: unknown;
}): Promise<void> {
  const db = getSupabase();
  if (!db) return;
  const { error } = await db.from('short_pipeline_runs').upsert({
    id: input.id,
    plan_id: input.id,
    source: 'bankier-flow-studio',
    status: 'planned',
    title: input.title,
    article_url: input.articleUrl || null,
    niche: input.niche || null,
    hook_text: input.hookText,
    cta_text: input.ctaText || null,
    selected_hook_variant: input.selectedHookVariant || null,
    facts: input.facts,
    plan: input.plan,
    quality_gate: input.qualityGate || {},
    architecture: input.architecture || [],
  }, { onConflict: 'id' });
  if (error) throw new Error(`Supabase short_pipeline_runs: ${error.message}`);
}

export async function persistShortJob(input: {
  id: string;
  title?: string;
  articleTitle?: string;
  articleUrl?: string;
  articleCategory?: string;
  scenes?: unknown;
  shortMetadata?: unknown;
  status: 'queued' | 'processing' | 'completed' | 'failed' | 'cancelled';
  error?: string;
  outputUrl?: string;
  outputFilename?: string;
  durationSeconds?: number;
  fileSizeBytes?: number;
}): Promise<void> {
  const db = getSupabase();
  if (!db) return;
  const { error } = await db.from('short_jobs').upsert({
    id: input.id,
    source: 'bankier-flow-studio',
    status: input.status,
    progress: input.status === 'completed' ? 100 : input.status === 'failed' ? 0 : 10,
    step: input.status,
    error: input.error || null,
    title: input.title || null,
    article_title: input.articleTitle || null,
    article_url: input.articleUrl || null,
    article_category: input.articleCategory || null,
    scenes: input.scenes || [],
    short_metadata: input.shortMetadata || {},
    output_url: input.outputUrl || null,
    output_filename: input.outputFilename || null,
    duration_seconds: input.durationSeconds || null,
    file_size_bytes: input.fileSizeBytes || null,
  }, { onConflict: 'id' });
  if (error) throw new Error(`Supabase short_jobs: ${error.message}`);
}

export async function recordPipelineEvent(input: {
  runId: string;
  jobId?: string;
  eventType: string;
  payload?: unknown;
  sceneIndex?: number;
}): Promise<void> {
  const db = getSupabase();
  if (!db) return;
  const { error } = await db.from('short_pipeline_events').insert({
    run_id: input.runId,
    job_id: input.jobId || null,
    event_type: input.eventType,
    scene_index: input.sceneIndex ?? null,
    payload: input.payload || {},
  });
  if (error) throw new Error(`Supabase short_pipeline_events: ${error.message}`);
}

export interface SupabaseShortJobRow {
  id: string;
  status: string;
  title?: string | null;
  article_title?: string | null;
  article_url?: string | null;
  article_category?: string | null;
  short_metadata?: Record<string, unknown> | null;
  output_url?: string | null;
  output_filename?: string | null;
  duration_seconds?: number | null;
  file_size_bytes?: number | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export async function listCompletedShortsFromSupabase(
  limit = 50,
): Promise<SupabaseShortJobRow[]> {
  const db = getSupabase();
  if (!db) return [];
  try {
    const { data, error } = await db
      .from('short_jobs')
      .select('*')
      .eq('status', 'completed')
      .limit(limit);
    if (error || !Array.isArray(data)) return [];
    return (data as SupabaseShortJobRow[]).sort((a, b) => {
      const aDate = String(a.updated_at || a.created_at || '');
      const bDate = String(b.updated_at || b.created_at || '');
      return bDate.localeCompare(aDate);
    });
  } catch {
    return [];
  }
}

export async function updateShortMetadataInSupabase(
  jobId: string,
  metadataPatch: Record<string, unknown>,
): Promise<void> {
  const db = getSupabase();
  if (!db) return;
  try {
    const { data: existingRow } = await db
      .from('short_jobs')
      .select('id, short_metadata')
      .eq('id', jobId)
      .maybeSingle();

    const prevMeta =
      existingRow &&
      typeof existingRow.short_metadata === 'object' &&
      existingRow.short_metadata !== null
        ? (existingRow.short_metadata as Record<string, unknown>)
        : {};

    const nextMeta = { ...prevMeta, ...metadataPatch };

    if (existingRow) {
      await db
        .from('short_jobs')
        .update({ short_metadata: nextMeta })
        .eq('id', jobId);
    } else {
      await db.from('short_jobs').upsert(
        {
          id: jobId,
          source: 'bankier-flow-studio',
          status: 'completed',
          progress: 100,
          step: 'completed',
          short_metadata: nextMeta,
        },
        { onConflict: 'id' },
      );
    }
  } catch {
    // Non-fatal Supabase metadata sync
  }
}

export interface SupabasePipelineRunRow {
  id: string;
  plan_id?: string | null;
  status?: string | null;
  title?: string | null;
  article_url?: string | null;
  niche?: string | null;
  hook_text?: string | null;
  cta_text?: string | null;
  selected_hook_variant?: string | null;
  facts?: unknown;
  plan?: Record<string, unknown> | null;
  quality_gate?: Record<string, unknown> | null;
  architecture?: unknown;
  created_at?: string | null;
  updated_at?: string | null;
}

export async function fetchTrustedPipelineRunForLive(runId: string): Promise<
  | { ok: true; row: SupabasePipelineRunRow }
  | { ok: false; reason: string; code: 'SUPABASE_UNCONFIGURED' | 'SUPABASE_ERROR' | 'RUN_NOT_FOUND' }
> {
  if (!hasTrustedServerSupabaseConfig) {
    return {
      ok: false,
      code: 'SUPABASE_UNCONFIGURED',
      reason: 'Brak serwerowej konfiguracji Supabase (SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY/SUPABASE_KEY).',
    };
  }
  const db = getSupabase();
  if (!db) {
    return {
      ok: false,
      code: 'SUPABASE_UNCONFIGURED',
      reason: 'Klient Supabase jest niedostępny po stronie serwera.',
    };
  }
  try {
    const { data, error } = await db
      .from('short_pipeline_runs')
      .select('*')
      .eq('id', runId)
      .maybeSingle();
    if (error) {
      return {
        ok: false,
        code: 'SUPABASE_ERROR',
        reason: `Błąd odczytu Supabase short_pipeline_runs: ${error.message}`,
      };
    }
    if (!data) {
      return {
        ok: false,
        code: 'RUN_NOT_FOUND',
        reason: `Nie znaleziono zaufanego rekordu przebiegu "${runId}" w Supabase.`,
      };
    }
    return {
      ok: true,
      row: data as SupabasePipelineRunRow,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'SUPABASE_ERROR',
      reason:
        err instanceof Error
          ? `Błąd połączenia z Supabase: ${err.message}`
          : 'Nieznany błąd odczytu zaufanego kontekstu z Supabase.',
    };
  }
}

export async function fetchShortJobSocialMetaFromSupabase(jobId: string): Promise<
  | { ok: true; found: boolean; socialMeta: unknown }
  | { ok: false; code: 'SUPABASE_UNCONFIGURED' | 'SUPABASE_ERROR' }
> {
  if (!hasTrustedServerSupabaseConfig) {
    return { ok: false, code: 'SUPABASE_UNCONFIGURED' };
  }
  const db = getSupabase();
  if (!db) {
    return { ok: false, code: 'SUPABASE_UNCONFIGURED' };
  }
  try {
    const { data, error } = await db
      .from('short_jobs')
      .select('id, short_metadata')
      .eq('id', jobId)
      .maybeSingle();
    if (error) {
      return { ok: false, code: 'SUPABASE_ERROR' };
    }
    if (!data) {
      return { ok: true, found: false, socialMeta: null };
    }
    const sm =
      data.short_metadata && typeof data.short_metadata === 'object' && !Array.isArray(data.short_metadata)
        ? (data.short_metadata as Record<string, unknown>)
        : null;
    const pubCtx =
      sm?.publisherContext && typeof sm.publisherContext === 'object' && !Array.isArray(sm.publisherContext)
        ? (sm.publisherContext as Record<string, unknown>)
        : null;
    const socialMeta =
      pubCtx && pubCtx.socialMeta !== undefined ? pubCtx.socialMeta : sm?.socialMeta ?? null;
    return { ok: true, found: true, socialMeta };
  } catch {
    return { ok: false, code: 'SUPABASE_ERROR' };
  }
}

export interface SupabaseGeminiDiagnosticRunRow {
  id: string;
  started_at: string;
  finished_at: string | null;
  status: 'running' | 'completed' | 'failed' | 'timed_out';
  triggered_by: string;
  instance_id: string;
  models_checked: string[];
  scopes_checked: Array<'standard' | 'search'>;
  total_keys: number;
  total_projects: number;
  supabase_persisted: boolean;
  summary_json: Record<string, number>;
  error_message: string | null;
}

export interface SupabaseGeminiDiagnosticResultRow {
  id: string;
  run_id: string;
  checked_at: string;
  env_name: string;
  key_fingerprint: string;
  project_id: string | null;
  quota_group_id: string;
  is_project_mapped: boolean;
  model: string;
  scope: 'standard' | 'search';
  availability_status: 'AVAILABLE' | 'LIMITED' | 'BLOCKED' | 'ERROR' | 'UNKNOWN';
  http_status: number | null;
  error_category: string | null;
  quota_kind: string | null;
  quota_metric: string | null;
  quota_id: string | null;
  quota_value: string | null;
  provider_retry_delay_sec: number | null;
  reset_source: 'provider' | 'local_safety_cap' | 'unknown';
  local_cooldown_until: string | null;
  latency_ms: number | null;
  diagnostic_message: string | null;
  raw_error_present: boolean;
}

export interface SupabaseGeminiDiagnosticLockRow {
  lock_key: string;
  run_id: string;
  owner_instance_id: string;
  acquired_at: string;
  expires_at: string;
}

function formatSupabaseErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (err && typeof err === 'object' && 'message' in err) {
    return String((err as { message?: unknown }).message ?? 'Nieznany błąd Supabase');
  }
  return 'Nieznany błąd Supabase';
}

export async function acquireGeminiDiagnosticLockInSupabase(input: {
  lockKey: string;
  runId: string;
  ownerInstanceId: string;
  ttlSeconds: number;
}): Promise<
  | {
      ok: true;
      acquired: boolean;
      lock: SupabaseGeminiDiagnosticLockRow | null;
    }
  | { ok: false; code: 'SUPABASE_UNCONFIGURED' | 'SUPABASE_ERROR'; message: string }
> {
  if (!hasTrustedServerSupabaseConfig) {
    return {
      ok: false,
      code: 'SUPABASE_UNCONFIGURED',
      message: 'Brak serwerowej konfiguracji Supabase dla blokady rozproszonej.',
    };
  }
  const db = getSupabase();
  if (!db) {
    return {
      ok: false,
      code: 'SUPABASE_UNCONFIGURED',
      message: 'Klient Supabase jest niedostępny.',
    };
  }
  try {
    const { data, error } = await db.rpc('acquire_gemini_diagnostic_lock', {
      p_lock_key: input.lockKey,
      p_run_id: input.runId,
      p_owner_instance_id: input.ownerInstanceId,
      p_ttl_seconds: input.ttlSeconds,
    });
    if (error) {
      return {
        ok: false,
        code: 'SUPABASE_ERROR',
        message: `Supabase acquire_gemini_diagnostic_lock: ${error.message}`,
      };
    }
    const row = Array.isArray(data) ? data[0] : data;
    if (!row || typeof row !== 'object') {
      return {
        ok: false,
        code: 'SUPABASE_ERROR',
        message: 'Supabase acquire_gemini_diagnostic_lock zwrócił pustą odpowiedź.',
      };
    }
    const rec = row as Record<string, unknown>;
    return {
      ok: true,
      acquired: Boolean(rec.acquired),
      lock: {
        lock_key: input.lockKey,
        run_id: String(rec.run_id ?? ''),
        owner_instance_id: String(rec.owner_instance_id ?? ''),
        acquired_at: String(rec.acquired_at ?? new Date().toISOString()),
        expires_at: String(rec.expires_at ?? new Date().toISOString()),
      },
    };
  } catch (err) {
    return {
      ok: false,
      code: 'SUPABASE_ERROR',
      message: `Supabase acquire_gemini_diagnostic_lock: ${formatSupabaseErrorMessage(err)}`,
    };
  }
}

export async function releaseGeminiDiagnosticLockInSupabase(input: {
  lockKey: string;
  runId: string;
}): Promise<{ ok: true; released: boolean } | { ok: false; message: string }> {
  const db = getSupabase();
  if (!db || !hasTrustedServerSupabaseConfig) {
    return { ok: true, released: false };
  }
  try {
    const { data, error } = await db.rpc('release_gemini_diagnostic_lock', {
      p_lock_key: input.lockKey,
      p_run_id: input.runId,
    });
    if (error) {
      return { ok: false, message: `Supabase release_gemini_diagnostic_lock: ${error.message}` };
    }
    return { ok: true, released: Boolean(data) };
  } catch (err) {
    return { ok: false, message: `Supabase release_gemini_diagnostic_lock: ${formatSupabaseErrorMessage(err)}` };
  }
}

export async function readActiveGeminiDiagnosticLockFromSupabase(
  lockKey: string,
): Promise<
  | { ok: true; lock: SupabaseGeminiDiagnosticLockRow | null }
  | { ok: false; code: 'SUPABASE_UNCONFIGURED' | 'SUPABASE_ERROR'; message: string }
> {
  if (!hasTrustedServerSupabaseConfig) {
    return {
      ok: false,
      code: 'SUPABASE_UNCONFIGURED',
      message: 'Brak serwerowej konfiguracji Supabase.',
    };
  }
  const db = getSupabase();
  if (!db) {
    return {
      ok: false,
      code: 'SUPABASE_UNCONFIGURED',
      message: 'Klient Supabase jest niedostępny.',
    };
  }
  try {
    const { data, error } = await db
      .from('gemini_diagnostic_locks')
      .select('lock_key, run_id, owner_instance_id, acquired_at, expires_at')
      .eq('lock_key', lockKey)
      .maybeSingle();
    if (error) {
      return {
        ok: false,
        code: 'SUPABASE_ERROR',
        message: `Supabase gemini_diagnostic_locks: ${error.message}`,
      };
    }
    if (!data) return { ok: true, lock: null };
    const row = data as SupabaseGeminiDiagnosticLockRow;
    if (Date.parse(row.expires_at) <= Date.now()) {
      return { ok: true, lock: null };
    }
    return { ok: true, lock: row };
  } catch (err) {
    return {
      ok: false,
      code: 'SUPABASE_ERROR',
      message: `Supabase gemini_diagnostic_locks: ${formatSupabaseErrorMessage(err)}`,
    };
  }
}

export async function persistGeminiDiagnosticRun(
  row: SupabaseGeminiDiagnosticRunRow,
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!hasTrustedServerSupabaseConfig) {
    return { ok: false, message: 'Brak serwerowej konfiguracji Supabase.' };
  }
  const db = getSupabase();
  if (!db) {
    return { ok: false, message: 'Klient Supabase jest niedostępny.' };
  }
  try {
    const { error } = await db
      .from('gemini_diagnostic_runs')
      .upsert(row, { onConflict: 'id' });
    if (error) {
      return { ok: false, message: `Supabase gemini_diagnostic_runs: ${error.message}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, message: `Supabase gemini_diagnostic_runs: ${formatSupabaseErrorMessage(err)}` };
  }
}

export async function persistGeminiDiagnosticResults(
  rows: SupabaseGeminiDiagnosticResultRow[],
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (rows.length === 0) return { ok: true };
  if (!hasTrustedServerSupabaseConfig) {
    return { ok: false, message: 'Brak serwerowej konfiguracji Supabase.' };
  }
  const db = getSupabase();
  if (!db) {
    return { ok: false, message: 'Klient Supabase jest niedostępny.' };
  }
  try {
    const { error } = await db
      .from('gemini_diagnostic_results')
      .upsert(rows, { onConflict: 'id' });
    if (error) {
      return { ok: false, message: `Supabase gemini_diagnostic_results: ${error.message}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, message: `Supabase gemini_diagnostic_results: ${formatSupabaseErrorMessage(err)}` };
  }
}

export async function listGeminiDiagnosticHistoryFromSupabase(options: {
  limit?: number;
  offset?: number;
}): Promise<
  | {
      ok: true;
      runs: SupabaseGeminiDiagnosticRunRow[];
      results: SupabaseGeminiDiagnosticResultRow[];
      hasMore: boolean;
    }
  | { ok: false; code: 'SUPABASE_UNCONFIGURED' | 'SUPABASE_ERROR'; message: string }
> {
  if (!hasTrustedServerSupabaseConfig) {
    return {
      ok: false,
      code: 'SUPABASE_UNCONFIGURED',
      message: 'Brak serwerowej konfiguracji Supabase.',
    };
  }
  const db = getSupabase();
  if (!db) {
    return {
      ok: false,
      code: 'SUPABASE_UNCONFIGURED',
      message: 'Klient Supabase jest niedostępny.',
    };
  }
  const limit = Math.max(1, Math.min(50, Math.floor(options.limit ?? 10)));
  const offset = Math.max(0, Math.floor(options.offset ?? 0));
  try {
    const { data: runRows, error: runsErr } = await db
      .from('gemini_diagnostic_runs')
      .select(
        'id, started_at, finished_at, status, triggered_by, instance_id, models_checked, scopes_checked, total_keys, total_projects, supabase_persisted, summary_json, error_message',
      )
      .order('started_at', { ascending: false })
      .range(offset, offset + limit);

    if (runsErr) {
      return {
        ok: false,
        code: 'SUPABASE_ERROR',
        message: `Supabase gemini_diagnostic_runs: ${runsErr.message}`,
      };
    }
    const allRuns = (Array.isArray(runRows) ? runRows : []) as SupabaseGeminiDiagnosticRunRow[];
    const hasMore = allRuns.length > limit;
    const pageRuns = hasMore ? allRuns.slice(0, limit) : allRuns;
    const runIds = pageRuns.map((r) => r.id);

    let results: SupabaseGeminiDiagnosticResultRow[] = [];
    if (runIds.length > 0) {
      const { data: resRows, error: resErr } = await db
        .from('gemini_diagnostic_results')
        .select(
          'id, run_id, checked_at, env_name, key_fingerprint, project_id, quota_group_id, is_project_mapped, model, scope, availability_status, http_status, error_category, quota_kind, quota_metric, quota_id, quota_value, provider_retry_delay_sec, reset_source, local_cooldown_until, latency_ms, diagnostic_message, raw_error_present',
        )
        .in('run_id', runIds)
        .order('checked_at', { ascending: false });

      if (resErr) {
        return {
          ok: false,
          code: 'SUPABASE_ERROR',
          message: `Supabase gemini_diagnostic_results: ${resErr.message}`,
        };
      }
      results = (Array.isArray(resRows) ? resRows : []) as SupabaseGeminiDiagnosticResultRow[];
    }

    return {
      ok: true,
      runs: pageRuns,
      results,
      hasMore,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'SUPABASE_ERROR',
      message: `Supabase history: ${formatSupabaseErrorMessage(err)}`,
    };
  }
}



