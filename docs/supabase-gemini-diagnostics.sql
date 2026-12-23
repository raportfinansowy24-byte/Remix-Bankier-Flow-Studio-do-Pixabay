-- Migracja Supabase: trwała diagnostyka limitów Gemini i rozproszona blokada testów
-- Uruchom ręcznie w Supabase SQL Editor przed włączeniem trwałej historii na produkcji.
-- Bezpieczeństwo: zero kolumn na wartości kluczy API, RLS ograniczony wyłącznie do service_role.

create table if not exists public.gemini_diagnostic_runs (
  id text primary key,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  status text not null check (status in ('running', 'completed', 'failed', 'timed_out')),
  triggered_by text not null default 'operator',
  instance_id text not null default 'unknown',
  models_checked jsonb not null default '[]'::jsonb,
  scopes_checked jsonb not null default '[]'::jsonb,
  total_keys integer not null default 0,
  total_projects integer not null default 0,
  supabase_persisted boolean not null default true,
  summary_json jsonb not null default '{}'::jsonb,
  error_message text
);

create index if not exists idx_gemini_diag_runs_started_at
  on public.gemini_diagnostic_runs (started_at desc);

create table if not exists public.gemini_diagnostic_results (
  id text primary key,
  run_id text not null references public.gemini_diagnostic_runs(id) on delete cascade,
  checked_at timestamptz not null default now(),
  env_name text not null,
  key_fingerprint text not null check (char_length(key_fingerprint) <= 16),
  project_id text,
  quota_group_id text not null,
  is_project_mapped boolean not null default false,
  model text not null,
  scope text not null check (scope in ('standard', 'search')),
  availability_status text not null check (availability_status in ('AVAILABLE', 'LIMITED', 'BLOCKED', 'ERROR', 'UNKNOWN')),
  http_status integer,
  error_category text,
  quota_kind text,
  quota_metric text,
  quota_id text,
  quota_value text,
  provider_retry_delay_sec integer,
  reset_source text not null default 'unknown' check (reset_source in ('provider', 'local_safety_cap', 'unknown')),
  local_cooldown_until timestamptz,
  latency_ms integer,
  diagnostic_message text,
  raw_error_present boolean not null default false
);

create index if not exists idx_gemini_diag_results_run_id
  on public.gemini_diagnostic_results (run_id);

create index if not exists idx_gemini_diag_results_checked_at
  on public.gemini_diagnostic_results (checked_at desc);

create index if not exists idx_gemini_diag_results_group_model_scope
  on public.gemini_diagnostic_results (quota_group_id, model, scope, checked_at desc);

create table if not exists public.gemini_diagnostic_locks (
  lock_key text primary key,
  run_id text not null,
  owner_instance_id text not null,
  acquired_at timestamptz not null default now(),
  expires_at timestamptz not null
);

-- RLS: tylko serwerowy service_role może czytać/zapisywać diagnostykę.
alter table public.gemini_diagnostic_runs enable row level security;
alter table public.gemini_diagnostic_results enable row level security;
alter table public.gemini_diagnostic_locks enable row level security;

revoke all on table public.gemini_diagnostic_runs from anon, authenticated;
revoke all on table public.gemini_diagnostic_results from anon, authenticated;
revoke all on table public.gemini_diagnostic_locks from anon, authenticated;

drop policy if exists gemini_diag_runs_service_role_all on public.gemini_diagnostic_runs;
create policy gemini_diag_runs_service_role_all
  on public.gemini_diagnostic_runs
  for all
  to service_role
  using (true)
  with check (true);

drop policy if exists gemini_diag_results_service_role_all on public.gemini_diagnostic_results;
create policy gemini_diag_results_service_role_all
  on public.gemini_diagnostic_results
  for all
  to service_role
  using (true)
  with check (true);

drop policy if exists gemini_diag_locks_service_role_all on public.gemini_diagnostic_locks;
create policy gemini_diag_locks_service_role_all
  on public.gemini_diagnostic_locks
  for all
  to service_role
  using (true)
  with check (true);

-- Atomowe przejęcie rozproszonej blokady pojedynczego testu diagnostycznego.
-- Zwraca dokładnie jeden wiersz: acquired = true gdy bieżący proces przejął blokadę.
create or replace function public.acquire_gemini_diagnostic_lock(
  p_lock_key text,
  p_run_id text,
  p_owner_instance_id text,
  p_ttl_seconds integer default 120
)
returns table (
  acquired boolean,
  run_id text,
  owner_instance_id text,
  acquired_at timestamptz,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = public
as $$
declare
  v_now timestamptz := now();
  v_expires timestamptz := v_now + make_interval(secs => greatest(10, least(p_ttl_seconds, 600)));
  v_row public.gemini_diagnostic_locks%rowtype;
begin
  insert into public.gemini_diagnostic_locks (lock_key, run_id, owner_instance_id, acquired_at, expires_at)
  values (p_lock_key, p_run_id, p_owner_instance_id, v_now, v_expires)
  on conflict (lock_key) do update
    set run_id = excluded.run_id,
        owner_instance_id = excluded.owner_instance_id,
        acquired_at = excluded.acquired_at,
        expires_at = excluded.expires_at
    where public.gemini_diagnostic_locks.expires_at <= v_now
  returning * into v_row;

  if found then
    return query select true, v_row.run_id, v_row.owner_instance_id, v_row.acquired_at, v_row.expires_at;
    return;
  end if;

  select * into v_row
  from public.gemini_diagnostic_locks
  where lock_key = p_lock_key;

  return query select false, v_row.run_id, v_row.owner_instance_id, v_row.acquired_at, v_row.expires_at;
end;
$$;

create or replace function public.release_gemini_diagnostic_lock(
  p_lock_key text,
  p_run_id text
)
returns boolean
language plpgsql
security definer
set search_path = public
as $$
declare
  v_deleted integer;
begin
  delete from public.gemini_diagnostic_locks
  where lock_key = p_lock_key
    and run_id = p_run_id;
  get diagnostics v_deleted = row_count;
  return v_deleted > 0;
end;
$$;

revoke all on function public.acquire_gemini_diagnostic_lock(text, text, text, integer) from public, anon, authenticated;
revoke all on function public.release_gemini_diagnostic_lock(text, text) from public, anon, authenticated;
grant execute on function public.acquire_gemini_diagnostic_lock(text, text, text, integer) to service_role;
grant execute on function public.release_gemini_diagnostic_lock(text, text) to service_role;

-- Procedura rollback (uruchamiaj wyłącznie gdy chcesz całkowicie usunąć schemat diagnostyki):
-- drop function if exists public.release_gemini_diagnostic_lock(text, text);
-- drop function if exists public.acquire_gemini_diagnostic_lock(text, text, text, integer);
-- drop table if exists public.gemini_diagnostic_results;
-- drop table if exists public.gemini_diagnostic_runs;
-- drop table if exists public.gemini_diagnostic_locks;
