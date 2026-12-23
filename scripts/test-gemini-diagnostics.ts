import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  classifyDiagnosticError,
  GeminiDiagnosticConflictError,
  GeminiDiagnosticValidationError,
  getGeminiDiagnosticsHistory,
  getGeminiDiagnosticsSnapshot,
  hashGeminiKeyFingerprint,
  resetGeminiDiagnosticsMemoryForTests,
  runGeminiDiagnosticsProbe,
  validateProbeRequest,
  type GeminiDiagnosticsPersistenceAdapter,
} from '../server/geminiDiagnostics.ts';
import { logGeminiKeyPoolStartupSummary, type GeminiKeySlot } from '../server/gemini.ts';
import {
  createApiAuthGate,
  createOperatorSessionToken,
  OPERATOR_SESSION_COOKIE_NAME,
  resetOperatorAuthStateForTests,
} from '../server/operatorAuth.ts';
import type {
  SupabaseGeminiDiagnosticLockRow,
  SupabaseGeminiDiagnosticResultRow,
  SupabaseGeminiDiagnosticRunRow,
} from '../server/supabase.ts';

let passed = 0;

async function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  resetGeminiDiagnosticsMemoryForTests();
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

function makeFakePool7(): GeminiKeySlot[] {
  // 7 distinct keys across 5 project groups:
  // - proj-alpha shared by key 1 and key 2
  // - proj-beta shared by key 3 and key 4
  // - proj-gamma key 5
  // - proj-delta key 6
  // - unmapped key 7
  const specs: Array<{ env: string; idx: number; proj: string | null }> = [
    { env: 'GEMINI_API_KEY', idx: 0, proj: 'proj-alpha' },
    { env: 'GEMINI_API_KEY_2', idx: 1, proj: 'proj-alpha' },
    { env: 'GEMINI_API_KEY_3', idx: 2, proj: 'proj-beta' },
    { env: 'GEMINI_API_KEY_4', idx: 3, proj: 'proj-beta' },
    { env: 'GEMINI_API_KEY_5', idx: 4, proj: 'proj-gamma' },
    { env: 'GEMINI_API_KEY_6', idx: 5, proj: 'proj-delta' },
    { env: 'GEMINI_API_KEY_7', idx: 6, proj: null },
  ];
  return specs.map((s) => ({
    index: s.idx,
    envName: s.env,
    label: `Klucz #${s.idx + 1} (${s.env})`,
    keySuffix: `00${s.idx + 1}X`,
    apiKey: `AIzaSyFakeTestSecretKeyValue0000000000${s.idx + 1}`,
    quotaProjectId: s.proj,
    quotaGroupId: s.proj ? `project:${s.proj}` : `unmapped-key:${s.env}`,
    quotaProjectConfigured: Boolean(s.proj),
  }));
}

function createMockSupabaseAdapter(options: {
  configured?: boolean;
  failSaveRun?: boolean;
  failSaveResults?: boolean;
} = {}): {
  adapter: GeminiDiagnosticsPersistenceAdapter;
  runs: SupabaseGeminiDiagnosticRunRow[];
  results: SupabaseGeminiDiagnosticResultRow[];
  lockRef: { current: SupabaseGeminiDiagnosticLockRow | null };
  acquireCalls: number;
  releaseCalls: number;
} {
  const runs: SupabaseGeminiDiagnosticRunRow[] = [];
  const results: SupabaseGeminiDiagnosticResultRow[] = [];
  const lockRef: { current: SupabaseGeminiDiagnosticLockRow | null } = { current: null };
  const state = { acquireCalls: 0, releaseCalls: 0 };
  const configured = options.configured ?? true;

  const adapter: GeminiDiagnosticsPersistenceAdapter = {
    isConfigured: () => configured,
    acquireLock: async ({ lockKey, runId, ownerInstanceId, ttlSeconds }) => {
      state.acquireCalls += 1;
      if (!configured) {
        return { ok: false, code: 'SUPABASE_UNCONFIGURED', message: 'unconfigured' };
      }
      const now = Date.now();
      if (lockRef.current && Date.parse(lockRef.current.expires_at) > now) {
        return { ok: true, acquired: false, lock: lockRef.current };
      }
      lockRef.current = {
        lock_key: lockKey,
        run_id: runId,
        owner_instance_id: ownerInstanceId,
        acquired_at: new Date(now).toISOString(),
        expires_at: new Date(now + ttlSeconds * 1000).toISOString(),
      };
      return { ok: true, acquired: true, lock: lockRef.current };
    },
    releaseLock: async ({ runId }) => {
      state.releaseCalls += 1;
      if (lockRef.current && lockRef.current.run_id === runId) {
        lockRef.current = null;
        return { ok: true, released: true };
      }
      return { ok: true, released: false };
    },
    readActiveLock: async () => {
      if (!configured) {
        return { ok: false, code: 'SUPABASE_UNCONFIGURED', message: 'unconfigured' };
      }
      if (lockRef.current && Date.parse(lockRef.current.expires_at) <= Date.now()) {
        lockRef.current = null;
      }
      return { ok: true, lock: lockRef.current };
    },
    saveRun: async (row) => {
      if (options.failSaveRun) return { ok: false, message: 'mock db saveRun failure' };
      const idx = runs.findIndex((r) => r.id === row.id);
      if (idx >= 0) runs[idx] = row;
      else runs.unshift(row);
      return { ok: true };
    },
    saveResults: async (rows) => {
      if (options.failSaveResults) return { ok: false, message: 'mock db saveResults failure' };
      for (const row of rows) {
        const idx = results.findIndex((r) => r.id === row.id);
        if (idx >= 0) results[idx] = row;
        else results.unshift(row);
      }
      return { ok: true };
    },
    listHistory: async ({ limit = 10, offset = 0 }) => {
      if (!configured) {
        return { ok: false, code: 'SUPABASE_UNCONFIGURED', message: 'unconfigured' };
      }
      const sorted = [...runs].sort((a, b) => b.started_at.localeCompare(a.started_at));
      const slice = sorted.slice(offset, offset + limit);
      const ids = new Set(slice.map((r) => r.id));
      return {
        ok: true,
        runs: slice,
        results: results.filter((r) => ids.has(r.run_id)),
        hasMore: offset + limit < sorted.length,
      };
    },
  };

  return {
    adapter,
    runs,
    results,
    lockRef,
    get acquireCalls() {
      return state.acquireCalls;
    },
    get releaseCalls() {
      return state.releaseCalls;
    },
  };
}

async function runAll(): Promise<void> {
  // 1. 7 keys recognized, grouped by Project ID, no skipped keys
  await test('groups 7 keys by Project ID and keeps unmapped isolated with zero skipped keys', async () => {
    const pool = makeFakePool7();
    const mockDb = createMockSupabaseAdapter();
    const outcome = await runGeminiDiagnosticsProbe(
      { models: ['gemini-4-hydrogen'], scopes: ['standard', 'search'], triggeredBy: 'test-op' },
      {
        getKeyPool: () => pool,
        persistence: mockDb.adapter,
        executeProbe: async () => ({ httpStatus: 200, latencyMs: 12 }),
      },
    );

    assert.equal(outcome.run.totalKeys, 7);
    assert.equal(outcome.run.totalProjects, 5);
    assert.equal(outcome.results.length, 14); // 7 keys x 1 model x 2 scopes
    assert.equal(outcome.run.summary.AVAILABLE, 14);

    const snapshot = await getGeminiDiagnosticsSnapshot({
      getKeyPool: () => pool,
      persistence: mockDb.adapter,
    });
    assert.equal(snapshot.totalKeys, 7);
    assert.equal(snapshot.totalProjects, 5);
    assert.equal(snapshot.unmappedKeysCount, 1);
    const alpha = snapshot.projects.find((p) => p.projectId === 'proj-alpha');
    assert.ok(alpha);
    assert.equal(alpha.sharedKeyCount, 2);
    assert.equal(alpha.keys.length, 2);
    assert.equal(alpha.standardStatus, 'AVAILABLE');
    assert.equal(alpha.searchStatus, 'AVAILABLE');
    const unmapped = snapshot.projects.find((p) => !p.isProjectMapped);
    assert.ok(unmapped);
    assert.equal(unmapped.keys[0].envName, 'GEMINI_API_KEY_7');
  });

  // 2. Standard vs Search Grounding independence & model error isolation
  await test('isolates Standard vs Search Grounding and model 404 errors', async () => {
    const pool = makeFakePool7().slice(0, 1);
    const mockDb = createMockSupabaseAdapter();
    const outcome = await runGeminiDiagnosticsProbe(
      {
        models: ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'],
        scopes: ['standard', 'search'],
      },
      {
        getKeyPool: () => pool,
        persistence: mockDb.adapter,
        executeProbe: async ({ model, scope }) => {
          if (model === 'gemini-3.1-flash-lite') {
            throw Object.assign(new Error('HTTP 404 NOT_FOUND model not found'), { status: 404 });
          }
          if (scope === 'search') {
            throw Object.assign(
              new Error('HTTP 403 PERMISSION_DENIED Google Search grounding denied'),
              { status: 403 },
            );
          }
          return { httpStatus: 200, latencyMs: 10 };
        },
      },
    );

    const stdMain = outcome.results.find(
      (r) => r.model === 'gemini-4-hydrogen' && r.scope === 'standard',
    );
    const searchMain = outcome.results.find(
      (r) => r.model === 'gemini-4-hydrogen' && r.scope === 'search',
    );
    const stdLite = outcome.results.find(
      (r) => r.model === 'gemini-3.1-flash-lite' && r.scope === 'standard',
    );
    assert.equal(stdMain?.availabilityStatus, 'AVAILABLE');
    assert.equal(searchMain?.availabilityStatus, 'BLOCKED');
    assert.equal(searchMain?.errorCategory, 'grounding_access_denied');
    assert.equal(stdLite?.availabilityStatus, 'BLOCKED');
    assert.equal(stdLite?.errorCategory, 'model_or_endpoint_unavailable');
  });

  // 3. Complete Google error classification & honest retryDelay handling
  await test('classifies 400, 401, 403, 404, 429 (limit=0/RPD/RPM/TPM/ambiguous), 500, 503, timeout', () => {
    const c400 = classifyDiagnosticError(
      Object.assign(new Error('INVALID_ARGUMENT bad payload'), { status: 400 }),
      'standard',
    );
    assert.equal(c400.availabilityStatus, 'ERROR');
    assert.equal(c400.errorCategory, 'invalid_request_or_config');

    const c401 = classifyDiagnosticError(
      Object.assign(new Error('UNAUTHENTICATED API_KEY_INVALID'), { status: 401 }),
      'standard',
    );
    assert.equal(c401.availabilityStatus, 'BLOCKED');
    assert.equal(c401.errorCategory, 'auth_invalid_key');

    const c403Disabled = classifyDiagnosticError(
      Object.assign(
        new Error('SERVICE_DISABLED Generative Language API has not been used in project'),
        { status: 403 },
      ),
      'standard',
    );
    assert.equal(c403Disabled.availabilityStatus, 'BLOCKED');
    assert.equal(c403Disabled.errorCategory, 'api_disabled');

    const c403Grounding = classifyDiagnosticError(
      Object.assign(new Error('PERMISSION_DENIED Google Search grounding not enabled'), {
        status: 403,
      }),
      'search',
    );
    assert.equal(c403Grounding.availabilityStatus, 'BLOCKED');
    assert.equal(c403Grounding.errorCategory, 'grounding_access_denied');

    const c403Model = classifyDiagnosticError(
      Object.assign(new Error('PERMISSION_DENIED access to model denied'), { status: 403 }),
      'standard',
    );
    assert.equal(c403Model.availabilityStatus, 'BLOCKED');
    assert.equal(c403Model.errorCategory, 'model_access_denied');

    const c404 = classifyDiagnosticError(
      Object.assign(new Error('NOT_FOUND'), { status: 404 }),
      'standard',
    );
    assert.equal(c404.availabilityStatus, 'BLOCKED');
    assert.equal(c404.errorCategory, 'model_or_endpoint_unavailable');

    const c429Zero = classifyDiagnosticError(
      new Error(
        JSON.stringify({
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: 'Quota exceeded',
            details: [
              {
                violations: [
                  {
                    quotaMetric: 'generativelanguage.googleapis.com/generate_content_requests',
                    quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
                    quotaValue: '0',
                  },
                ],
              },
            ],
          },
        }),
      ),
      'search',
    );
    assert.equal(c429Zero.availabilityStatus, 'BLOCKED');
    assert.equal(c429Zero.errorCategory, 'limit_zero');
    assert.equal(c429Zero.providerRetryDelaySec, null);
    assert.equal(c429Zero.resetSource, 'unknown'); // NO fake 6h reset!

    const c429Rpd = classifyDiagnosticError(
      new Error(
        JSON.stringify({
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: 'Quota exceeded',
            details: [
              {
                violations: [
                  { quotaId: 'GenerateRequestsPerDayPerProjectPerModel', quotaValue: '20' },
                ],
              },
            ],
          },
        }),
      ),
      'standard',
    );
    assert.equal(c429Rpd.availabilityStatus, 'BLOCKED');
    assert.equal(c429Rpd.errorCategory, 'rpd_exhausted');
    assert.equal(c429Rpd.providerRetryDelaySec, null);
    assert.equal(c429Rpd.resetSource, 'local_safety_cap'); // NOT 'provider' 24h!
    assert.equal(c429Rpd.localCooldownSec, 60);

    const c429Rpm = classifyDiagnosticError(
      new Error(
        JSON.stringify({
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: 'Quota exceeded',
            details: [
              {
                violations: [
                  { quotaId: 'GenerateRequestsPerMinutePerProjectPerModel', quotaValue: '15' },
                ],
              },
              { retryDelay: '37.2s' },
            ],
          },
        }),
      ),
      'standard',
    );
    assert.equal(c429Rpm.availabilityStatus, 'LIMITED');
    assert.equal(c429Rpm.errorCategory, 'rpm_exhausted');
    assert.equal(c429Rpm.providerRetryDelaySec, 38);
    assert.equal(c429Rpm.resetSource, 'provider');

    const c429Tpm = classifyDiagnosticError(
      new Error(
        JSON.stringify({
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: 'TokensPerMinute limit exceeded',
            details: [{ violations: [{ quotaId: 'InputTokensPerModelPerMinute-FreeTier' }] }],
          },
        }),
      ),
      'standard',
    );
    assert.equal(c429Tpm.availabilityStatus, 'LIMITED');
    assert.equal(c429Tpm.errorCategory, 'tpm_exhausted');

    const c429Ambiguous = classifyDiagnosticError(
      new Error('{"error":{"code":429,"message":"You exceeded your current quota."}}'),
      'search',
    );
    assert.equal(c429Ambiguous.availabilityStatus, 'UNKNOWN');
    assert.equal(c429Ambiguous.errorCategory, 'quota_ambiguous');
    assert.ok(c429Ambiguous.unconfirmedLimitNote?.includes('niepotwierdzony'));

    const c500 = classifyDiagnosticError(
      Object.assign(new Error('INTERNAL error'), { status: 500 }),
      'standard',
    );
    assert.equal(c500.availabilityStatus, 'LIMITED');
    assert.equal(c500.errorCategory, 'google_transient_error');

    const c503 = classifyDiagnosticError(
      Object.assign(new Error('UNAVAILABLE service overloaded'), { status: 503 }),
      'standard',
    );
    assert.equal(c503.availabilityStatus, 'LIMITED');
    assert.equal(c503.errorCategory, 'google_transient_error');

    const cTimeout = classifyDiagnosticError(
      new Error('Przekroczono czas oczekiwania na test diagnostyczny (10s)'),
      'standard',
    );
    assert.equal(cTimeout.availabilityStatus, 'ERROR');
    assert.equal(cTimeout.errorCategory, 'timeout');
  });

  // 4. Concurrent in-process lock returns 409 & safely releases in finally
  await test('blocks concurrent in-process probe requests and releases lock after failure', async () => {
    const pool = makeFakePool7().slice(0, 1);
    const mockDb = createMockSupabaseAdapter();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = runGeminiDiagnosticsProbe(
      { scopes: ['standard'] },
      {
        getKeyPool: () => pool,
        persistence: mockDb.adapter,
        executeProbe: async () => {
          await firstGate;
          throw Object.assign(new Error('BOOM 500'), { status: 500 });
        },
      },
    );

    await assert.rejects(
      () =>
        runGeminiDiagnosticsProbe(
          { scopes: ['standard'] },
          {
            getKeyPool: () => pool,
            persistence: mockDb.adapter,
            executeProbe: async () => ({ httpStatus: 200, latencyMs: 5 }),
          },
        ),
      (err: unknown) => err instanceof GeminiDiagnosticConflictError && err.statusCode === 409,
    );

    releaseFirst();
    const out1 = await p1;
    assert.equal(out1.run.summary.LIMITED, 1);
    assert.equal(mockDb.lockRef.current, null);

    // Subsequent call succeeds because lock was released in finally
    const out2 = await runGeminiDiagnosticsProbe(
      { scopes: ['standard'] },
      {
        getKeyPool: () => pool,
        persistence: mockDb.adapter,
        executeProbe: async () => ({ httpStatus: 200, latencyMs: 5 }),
      },
    );
    assert.equal(out2.run.summary.AVAILABLE, 1);
  });

  // 5. Distributed multi-instance lock via Supabase blocks second instance
  await test('blocks concurrent probe held by another server instance via Supabase lease lock', async () => {
    const pool = makeFakePool7().slice(0, 1);
    const mockDb = createMockSupabaseAdapter();
    mockDb.lockRef.current = {
      lock_key: 'gemini_probe_global',
      run_id: 'other-instance-run',
      owner_instance_id: 'railway-replica-2',
      acquired_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    };

    await assert.rejects(
      () =>
        runGeminiDiagnosticsProbe(
          { scopes: ['standard'] },
          {
            getKeyPool: () => pool,
            persistence: mockDb.adapter,
            instanceId: 'railway-replica-1',
            executeProbe: async () => ({ httpStatus: 200, latencyMs: 5 }),
          },
        ),
      (err: unknown) =>
        err instanceof GeminiDiagnosticConflictError &&
        err.statusCode === 409 &&
        err.lock.ownerInstanceId === 'railway-replica-2',
    );
    // Must not release the other instance's lock
    assert.equal(mockDb.lockRef.current?.run_id, 'other-instance-run');
  });

  // 6. Supabase persistence survives RAM reset (restart simulation)
  await test('persists history to Supabase and reloads it after RAM reset', async () => {
    const pool = makeFakePool7().slice(0, 2);
    const mockDb = createMockSupabaseAdapter();
    const out = await runGeminiDiagnosticsProbe(
      { models: ['gemini-4-hydrogen'], scopes: ['standard', 'search'] },
      {
        getKeyPool: () => pool,
        persistence: mockDb.adapter,
        executeProbe: async () => ({ httpStatus: 200, latencyMs: 7 }),
      },
    );
    assert.equal(out.run.supabasePersisted, true);
    assert.equal(mockDb.runs.length, 1);
    assert.equal(mockDb.results.length, 4);

    // Simulate process restart by wiping RAM
    resetGeminiDiagnosticsMemoryForTests();

    const hist = await getGeminiDiagnosticsHistory(
      { limit: 10, offset: 0 },
      { persistence: mockDb.adapter },
    );
    assert.equal(hist.source, 'supabase');
    assert.equal(hist.runs.length, 1);
    assert.equal(hist.results.length, 4);

    const snap = await getGeminiDiagnosticsSnapshot({
      getKeyPool: () => pool,
      persistence: mockDb.adapter,
    });
    assert.equal(snap.latestRun?.id, out.run.id);
    assert.equal(snap.projects[0].standardStatus, 'AVAILABLE');
  });

  // 7. DB write failure does NOT retry Google API
  await test('records persistenceError on Supabase write failure without retrying Google calls', async () => {
    const pool = makeFakePool7().slice(0, 1);
    const mockDb = createMockSupabaseAdapter({ failSaveResults: true });
    let googleCalls = 0;

    const out = await runGeminiDiagnosticsProbe(
      { models: ['gemini-4-hydrogen'], scopes: ['standard'] },
      {
        getKeyPool: () => pool,
        persistence: mockDb.adapter,
        executeProbe: async () => {
          googleCalls += 1;
          return { httpStatus: 200, latencyMs: 3 };
        },
      },
    );

    assert.equal(googleCalls, 1);
    assert.equal(out.run.supabasePersisted, false);
    assert.ok(out.persistenceError?.includes('saveResults'));
  });

  // 8. Graceful fallback when Supabase is unconfigured
  await test('operates in RAM single_instance mode when Supabase is unconfigured', async () => {
    const pool = makeFakePool7().slice(0, 1);
    const mockDb = createMockSupabaseAdapter({ configured: false });
    const out = await runGeminiDiagnosticsProbe(
      { scopes: ['standard'] },
      {
        getKeyPool: () => pool,
        persistence: mockDb.adapter,
        executeProbe: async () => ({ httpStatus: 200, latencyMs: 4 }),
      },
    );
    assert.equal(out.lockMode, 'single_instance');
    assert.equal(out.run.supabasePersisted, false);

    const snap = await getGeminiDiagnosticsSnapshot({
      getKeyPool: () => pool,
      persistence: mockDb.adapter,
    });
    assert.equal(snap.supabaseConfigured, false);
    assert.ok(snap.supabaseNote?.includes('brak konfiguracji Supabase'));
    const hist = await getGeminiDiagnosticsHistory({}, { persistence: mockDb.adapter });
    assert.equal(hist.source, 'memory');
    assert.equal(hist.runs.length, 1);
  });

  // 9. Zero raw API keys in responses or DB rows + secret redaction + request validation
  await test('never leaks raw API keys or AIza patterns into outputs or Supabase rows', async () => {
    const pool = makeFakePool7().slice(0, 1);
    const rawKey = pool[0].apiKey;
    const mockDb = createMockSupabaseAdapter();
    const out = await runGeminiDiagnosticsProbe(
      { scopes: ['standard'] },
      {
        getKeyPool: () => pool,
        persistence: mockDb.adapter,
        executeProbe: async () => {
          throw new Error(`HTTP 400 Invalid key ${rawKey} echoed by provider`);
        },
      },
    );
    const serialized = JSON.stringify({ out, runs: mockDb.runs, results: mockDb.results });
    assert.equal(serialized.includes(rawKey), false);
    assert.equal(/AIza[0-9A-Za-z_-]{10,}/.test(serialized), false);
    assert.equal(out.results[0].keyFingerprint, hashGeminiKeyFingerprint(rawKey));
    assert.throws(
      () => validateProbeRequest({ models: ['unlisted-model'] }),
      GeminiDiagnosticValidationError,
    );
    assert.throws(
      () => validateProbeRequest({ scopes: ['invalid-scope'] }),
      GeminiDiagnosticValidationError,
    );
  });

  // 10. Startup summary performs zero network/Google calls
  await test('startup summary triggers zero outbound fetch calls', async () => {
    const originalFetch = globalThis.fetch;
    let fetchCount = 0;
    globalThis.fetch = (async () => {
      fetchCount += 1;
      throw new Error('Unexpected outbound fetch during startup');
    }) as typeof fetch;
    try {
      logGeminiKeyPoolStartupSummary(true);
      assert.equal(fetchCount, 0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  // 11. Auth (401) & CSRF (403) enforcement via real createApiAuthGate
  await test('enforces 401 without session and 403 on cross-origin POST via createApiAuthGate', async () => {
    const prevPwd = process.env.OPERATOR_PASSWORD;
    process.env.OPERATOR_PASSWORD = 'test-strong-operator-password-123';
    resetOperatorAuthStateForTests();
    try {
      const app = express();
      app.use(express.json());
      app.use('/api', createApiAuthGate({ secureCookies: false }));
      app.get('/api/quota-status/diagnostics', (_req, res) => {
        res.json({ ok: true });
      });
      app.post('/api/quota-status/probe', (_req, res) => {
        res.json({ ok: true });
      });

      const server = http.createServer(app);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address() as { port: number };
      const base = `http://127.0.0.1:${addr.port}`;

      try {
        const unauthRes = await fetch(`${base}/api/quota-status/diagnostics`);
        assert.equal(unauthRes.status, 401);

        const created = createOperatorSessionToken('operator');
        assert.ok(created?.token);
        const csrfRes = await fetch(`${base}/api/quota-status/probe`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: 'https://evil.example',
            Cookie: `${OPERATOR_SESSION_COOKIE_NAME}=${created.token}`,
          },
          body: '{}',
        });
        assert.equal(csrfRes.status, 403);

        const okRes = await fetch(`${base}/api/quota-status/diagnostics`, {
          headers: {
            Cookie: `${OPERATOR_SESSION_COOKIE_NAME}=${created.token}`,
          },
        });
        assert.equal(okRes.status, 200);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      if (prevPwd === undefined) delete process.env.OPERATOR_PASSWORD;
      else process.env.OPERATOR_PASSWORD = prevPwd;
    }
  });

  console.log(`\nALL ${passed}/${passed} GEMINI DIAGNOSTICS TESTS PASSED`);
}

void runAll();
