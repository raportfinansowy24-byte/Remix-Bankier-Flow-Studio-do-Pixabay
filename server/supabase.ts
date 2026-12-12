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
