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


