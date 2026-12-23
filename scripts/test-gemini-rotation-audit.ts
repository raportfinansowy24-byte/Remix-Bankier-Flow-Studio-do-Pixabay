import assert from 'node:assert/strict';
import {
  clearKeyCooldown,
  extractQuotaDiagnostics,
  getGeminiKeyPool,
  getGeminiQuotaStatus,
  getGeminiThrottleStatus,
  getOrderedKeyPool,
  isQuotaOrAuthError,
  markKeyCooldown,
  runWithGeminiFailover,
  shouldFallbackToLiteModel,
} from '../server/gemini.ts';

const SEVEN_PROJECTS = [
  { keyEnv: 'GEMINI_API_KEY', projEnv: 'GEMINI_PROJECT_ID', projectId: 'gen-lang-client-0292832792' },
  { keyEnv: 'GEMINI_API_KEY_2', projEnv: 'GEMINI_PROJECT_ID_2', projectId: 'gen-lang-client-0677836815' },
  { keyEnv: 'GEMINI_API_KEY_3', projEnv: 'GEMINI_PROJECT_ID_3', projectId: 'gen-lang-client-0170293803' },
  { keyEnv: 'GEMINI_API_KEY_4', projEnv: 'GEMINI_PROJECT_ID_4', projectId: 'gen-lang-client-0940774795' },
  { keyEnv: 'GEMINI_API_KEY_5', projEnv: 'GEMINI_PROJECT_ID_5', projectId: 'gen-lang-client-0374158510' },
  { keyEnv: 'GEMINI_API_KEY_6', projEnv: 'GEMINI_PROJECT_ID_6', projectId: 'gen-lang-client-0791029925' },
  { keyEnv: 'GEMINI_API_KEY_7', projEnv: 'GEMINI_PROJECT_ID_7', projectId: 'gen-lang-client-0198430754' },
];

const ENV_PATTERN = /^(?:GEMINI_API_KEY|GEMINI_PROJECT_ID)(?:_\d+)?$/;
const backupEnv = new Map<string, string | undefined>();
for (const name of Object.keys(process.env)) {
  if (ENV_PATTERN.test(name)) backupEnv.set(name, process.env[name]);
}
for (const entry of SEVEN_PROJECTS) {
  if (!backupEnv.has(entry.keyEnv)) backupEnv.set(entry.keyEnv, process.env[entry.keyEnv]);
  if (!backupEnv.has(entry.projEnv)) backupEnv.set(entry.projEnv, process.env[entry.projEnv]);
}

function clearGeminiEnv(): void {
  for (const name of Object.keys(process.env)) {
    if (ENV_PATTERN.test(name)) delete process.env[name];
  }
}

function setupSevenProjects(): void {
  clearGeminiEnv();
  SEVEN_PROJECTS.forEach((entry, idx) => {
    process.env[entry.keyEnv] = `mock-secret-key-${idx + 1}-value`;
    process.env[entry.projEnv] = entry.projectId;
  });
}

function resetAllCooldowns(scope: 'standard' | 'search', model: string): void {
  for (let i = 0; i < 7; i++) {
    clearKeyCooldown(i, scope, model);
  }
}

async function runRegressionTests(): Promise<void> {
  const model = 'gemini-4-hydrogen';
  const passed: string[] = [];

  try {
    setupSevenProjects();

    // 1. 7 keys mapped to 7 distinct GCP projects
    const pool = getGeminiKeyPool();
    assert.equal(pool.length, 7);
    assert.equal(new Set(pool.map((s) => s.quotaGroupId)).size, 7);
    assert.equal(pool.every((s) => s.quotaProjectConfigured), true);
    for (let i = 0; i < 7; i++) {
      assert.equal(pool[i].envName, SEVEN_PROJECTS[i].keyEnv);
      assert.equal(pool[i].quotaProjectId, SEVEN_PROJECTS[i].projectId);
      assert.equal(pool[i].quotaGroupId, `project:${SEVEN_PROJECTS[i].projectId.toLowerCase()}`);
    }
    passed.push('Mapping 7 keys -> 7 distinct GCP projects');

    // 2. Failover on 429 RESOURCE_EXHAUSTED
    resetAllCooldowns('standard', model);
    const seenFailover: string[] = [];
    const failoverRes = await runWithGeminiFailover(
      'audit-429-failover',
      async (_ai, slot) => {
        seenFailover.push(slot.envName);
        if (seenFailover.length === 1) {
          throw new Error(
            JSON.stringify({
              error: {
                code: 429,
                status: 'RESOURCE_EXHAUSTED',
                message: 'Quota exceeded',
                details: [
                  {
                    retryDelay: '30s',
                    violations: [{ quotaMetric: 'GenerateRequestsPerMinutePerProject', quotaValue: '10' }],
                  },
                ],
              },
            }),
          );
        }
        return 'ok-after-failover';
      },
      { model, scope: 'standard', timeoutMs: 2_000, maxTransientRetries: 0 },
    );
    assert.equal(failoverRes.data, 'ok-after-failover');
    assert.equal(seenFailover.length, 2);
    assert.notEqual(seenFailover[0], seenFailover[1]);
    assert.ok(failoverRes.failoverNotice);
    const firstFailedIndex = pool.findIndex((s) => s.envName === seenFailover[0]);
    const orderedAfter429 = getOrderedKeyPool(undefined, 'standard', model);
    assert.equal(orderedAfter429[orderedAfter429.length - 1].envName, seenFailover[0]);
    passed.push('429 failover & cooling placement');

    // 3. Skip cooling key on next request
    const nextCalls: string[] = [];
    await runWithGeminiFailover(
      'audit-skip-cooling',
      async (_ai, slot) => {
        nextCalls.push(slot.envName);
        return 'ok';
      },
      { model, scope: 'standard', timeoutMs: 2_000, maxTransientRetries: 0 },
    );
    assert.equal(nextCalls.length, 1);
    assert.notEqual(nextCalls[0], seenFailover[0]);
    passed.push('Skip cooling key on next request');

    // 4. Recovery after cooldown expiry/clear + mocked clock advance
    clearKeyCooldown(firstFailedIndex, 'standard', model);
    assert.equal(
      (getGeminiQuotaStatus().keys.find((k) => k.index === firstFailedIndex)?.modelCooldowns ?? []).some(
        (c) => c.model === model,
      ),
      false,
    );

    const realDateNow = Date.now;
    let fakeNow = realDateNow();
    Date.now = () => fakeNow;
    try {
      markKeyCooldown(2, false, '429 RESOURCE_EXHAUSTED per_minute', 'standard', model);
      assert.equal(getOrderedKeyPool(undefined, 'standard', model).slice(-1)[0].index, 2);
      fakeNow += 61_000;
      const cooldownAfterExpiry = getGeminiQuotaStatus().keys
        .find((k) => k.index === 2)
        ?.modelCooldowns?.some((c) => c.model === model);
      assert.equal(Boolean(cooldownAfterExpiry), false);
    } finally {
      Date.now = realDateNow;
    }
    passed.push('Recovery after cooldown expiry (clear + 60s clock advance)');

    // 5. Bounded retry on all-7 429 exhaustion + short-circuit when all cooling
    resetAllCooldowns('standard', model);
    const exhaustedAttempts: string[] = [];
    await assert.rejects(
      runWithGeminiFailover(
        'audit-all-7-exhausted',
        async (_ai, slot) => {
          exhaustedAttempts.push(slot.envName);
          throw new Error('HTTP 429 RESOURCE_EXHAUSTED quota exceeded');
        },
        { model, scope: 'standard', timeoutMs: 2_000, maxTransientRetries: 0 },
      ),
      (err: unknown) => err instanceof Error && err.name === 'GeminiAllKeysExhaustedError',
    );
    assert.equal(exhaustedAttempts.length, 7);
    assert.equal(new Set(exhaustedAttempts).size, 7);

    let calledWhileAllCooling = 0;
    await assert.rejects(
      runWithGeminiFailover(
        'audit-short-circuit-all-cooling',
        async () => {
          calledWhileAllCooling += 1;
          return 'should-not-run';
        },
        { model, scope: 'standard', timeoutMs: 2_000, maxTransientRetries: 0 },
      ),
      (err: unknown) => err instanceof Error && err.name === 'GeminiAllKeysExhaustedError',
    );
    assert.equal(calledWhileAllCooling, 0);
    passed.push('Bounded retry on all-7 429 & 0-call short-circuit');

    // 6. getGeminiQuotaStatus() now exposes single-model cooldown summary fields
    const statusAllHydrogenCooling = getGeminiQuotaStatus();
    assert.equal(statusAllHydrogenCooling.totalKeysCount, 7);
    assert.equal(statusAllHydrogenCooling.quotaProjectGroupsCount, 7);
    assert.equal(statusAllHydrogenCooling.unmappedKeysCount, 0);
    assert.equal(statusAllHydrogenCooling.capacityTotal, 70);
    assert.equal(statusAllHydrogenCooling.coolingModelsCount, 1);
    assert.equal(statusAllHydrogenCooling.anyModelCoolingCount, 7);
    passed.push('getGeminiQuotaStatus() reports coolingModelsCount & anyModelCoolingCount');

    // 7. TTS fallback guard: 429 must NOT trigger Lite model fallback
    assert.equal(shouldFallbackToLiteModel(new Error('HTTP 429 RESOURCE_EXHAUSTED quota exceeded')), false);
    assert.equal(shouldFallbackToLiteModel(new Error('HTTP 403 API_KEY_INVALID')), false);
    passed.push('TTS/model fallback blocked on 429/auth errors');

    // 8. Concurrent requests serialization via FIFO queue
    resetAllCooldowns('standard', model);
    let inFlight = 0;
    let maxInFlight = 0;
    await Promise.all(
      [1, 2, 3].map((n) =>
        runWithGeminiFailover(
          `audit-concurrent-${n}`,
          async () => {
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            await new Promise((r) => setTimeout(r, 25));
            inFlight -= 1;
            return n;
          },
          { model, scope: 'standard', timeoutMs: 2_000, maxTransientRetries: 0 },
        ),
      ),
    );
    assert.equal(maxInFlight, 1);
    assert.equal(getGeminiThrottleStatus().queuedCount, 0);
    passed.push('Concurrent request FIFO serialization');

    // 9. Strict HTTP status detection — no substring false positives!
    const fp1 = isQuotaOrAuthError(new Error('HTTP 400 INVALID_ARGUMENT request_id=abc1429xyz'));
    assert.equal(fp1.match, false);
    assert.equal(fp1.isQuota, false);
    assert.equal(fp1.isAuth, false);

    const fp2 = isQuotaOrAuthError(new Error('HTTP 400 INVALID_ARGUMENT line 429 failed near token 4031'));
    assert.equal(fp2.match, false);

    const mixed429And403 = isQuotaOrAuthError(
      Object.assign(new Error('HTTP 403 RESOURCE_EXHAUSTED quota exceeded'), { status: 429 }),
    );
    assert.equal(mixed429And403.isQuota, true);
    assert.equal(mixed429And403.isAuth, false);

    const structured429 = isQuotaOrAuthError(Object.assign(new Error('Provider failed'), { status: 429 }));
    assert.equal(structured429.isQuota, true);
    assert.equal(structured429.isAuth, false);

    const real403 = isQuotaOrAuthError(new Error('HTTP 403 PERMISSION_DENIED'));
    assert.equal(real403.isAuth, true);
    assert.equal(real403.isQuota, false);
    passed.push('Strict HTTP/RPC error classification (no substring false positives, clean 429/403 resolution)');

    // 10. Non-retryable 400 / 404 fail fast (1 attempt)
    for (const statusText of ['HTTP 400 INVALID_ARGUMENT request_id=abc1429xyz', 'HTTP 404 NOT_FOUND model missing']) {
      let attempts = 0;
      await assert.rejects(
        runWithGeminiFailover(
          `audit-failfast-${statusText.slice(0, 8)}`,
          async () => {
            attempts += 1;
            throw new Error(statusText);
          },
          { model, scope: 'standard', timeoutMs: 2_000, maxTransientRetries: 1 },
        ),
      );
      assert.equal(attempts, 1);
    }
    passed.push('Fail-fast on 400 (even with 1429 in ID) & 404');

    // 11. Transient 500 / 502 / 503 failover within maxTransientRetries
    for (const err of [
      new Error('HTTP 500 INTERNAL server error'),
      new Error('HTTP 502 Bad Gateway'),
      Object.assign(new Error('Temporary gateway issue'), { status: 502 }),
      new Error('HTTP 503 UNAVAILABLE temporary failure'),
    ]) {
      assert.equal(shouldFallbackToLiteModel(err), true);
    }

    resetAllCooldowns('standard', model);
    let attempts500 = 0;
    const res500 = await runWithGeminiFailover(
      'audit-transient-500',
      async () => {
        attempts500 += 1;
        if (attempts500 === 1) throw new Error('HTTP 500 INTERNAL server error');
        return 'recovered-500';
      },
      { model, scope: 'standard', timeoutMs: 2_000, maxTransientRetries: 1 },
    );
    assert.equal(res500.data, 'recovered-500');
    assert.equal(attempts500, 2);

    let attempts502 = 0;
    await assert.rejects(
      runWithGeminiFailover(
        'audit-transient-502-bounded',
        async () => {
          attempts502 += 1;
          throw new Error('HTTP 502 Bad Gateway');
        },
        { model, scope: 'standard', timeoutMs: 2_000, maxTransientRetries: 1 },
      ),
    );
    assert.equal(attempts502, 2);
    passed.push('HTTP 500/502/503 transient retry & bounded maxTransientRetries');

    // 12. Quoted GEMINI_PROJECT_ID normalization symmetry
    clearGeminiEnv();
    process.env.GEMINI_API_KEY = 'mock-quoted-1';
    process.env.GEMINI_API_KEY_2 = 'mock-quoted-2';
    process.env.GEMINI_PROJECT_ID = '"same-proj"';
    process.env.GEMINI_PROJECT_ID_2 = 'same-proj';
    const quotedPool = getGeminiKeyPool();
    assert.equal(quotedPool[0].quotaGroupId, quotedPool[1].quotaGroupId);
    passed.push('GEMINI_PROJECT_ID surrounding quote normalization');

    // 13. Auth block keyed by envName survives key removal/re-indexing + TTL expiry
    clearGeminiEnv();
    process.env.GEMINI_API_KEY = 'mock-key-a';
    process.env.GEMINI_API_KEY_2 = 'mock-key-b';
    process.env.GEMINI_PROJECT_ID = 'proj-a';
    process.env.GEMINI_PROJECT_ID_2 = 'proj-b';
    resetAllCooldowns('standard', model);

    markKeyCooldown(1, true, 'HTTP 403 PERMISSION_DENIED', 'standard', model);
    // Remove first key so GEMINI_API_KEY_2 shifts from index 1 -> index 0
    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_PROJECT_ID;
    const shiftedStatus = getGeminiQuotaStatus();
    assert.equal(shiftedStatus.keys.length, 1);
    assert.equal(shiftedStatus.keys[0].envName, 'GEMINI_API_KEY_2');
    assert.ok(
      (shiftedStatus.keys[0].modelCooldowns ?? []).some((c) => c.quotaKind === 'auth'),
      'Auth cooldown must follow envName GEMINI_API_KEY_2 after GEMINI_API_KEY removal',
    );

    const realNow2 = Date.now;
    let fakeNow2 = realNow2();
    Date.now = () => fakeNow2;
    try {
      clearKeyCooldown(0, 'standard', model);
      await assert.rejects(
        runWithGeminiFailover(
          'audit-invalid-auth-ttl',
          async () => {
            throw new Error('HTTP 403 API_KEY_INVALID');
          },
          { model, scope: 'standard', timeoutMs: 2_000, maxTransientRetries: 0 },
        ),
      );
      assert.equal(getGeminiQuotaStatus().keys[0].status, 'cooldown');
      fakeNow2 += 61 * 60_000; // past 1h PERMANENT_AUTH_TTL_MS and 10m AUTH_COOLDOWN_MS
      assert.equal(getGeminiQuotaStatus().keys[0].status, 'ready');
    } finally {
      Date.now = realNow2;
    }
    passed.push('Auth cooldown & invalid-key block follow envName with 1h TTL recovery');

    // 14. Daily quota classification check
    assert.equal(
      extractQuotaDiagnostics('429 RESOURCE_EXHAUSTED GenerateRequestsPerDayPerProject').quotaKind,
      'per_day',
    );
    passed.push('Daily quota classification');

    // 15. Nested/concatenated JSON parsing for real @google/genai ApiError shapes
    const rawGoogle429Json = JSON.stringify({
      error: {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        message:
          'You exceeded your current quota, please check your plan and billing details. For more information on this error, head to: https://aistudio.google.com/docs/rate-limits.',
        details: [
          {
            '@type': 'type.googleapis.com/google.rpc.QuotaFailure',
            violations: [
              {
                quotaMetric:
                  'generativelanguage.googleapis.com/generate_content_free_tier_requests',
                quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier',
                quotaValue: '0',
              },
            ],
          },
          {
            '@type': 'type.googleapis.com/google.rpc.RetryInfo',
            retryDelay: '58s',
          },
        ],
      },
    });
    const sdkLikeError = new Error(rawGoogle429Json);
    const diagFromErr = extractQuotaDiagnostics(sdkLikeError);
    assert.equal(diagFromErr.quotaKind, 'limit_zero');
    assert.equal(diagFromErr.quotaMetric, 'generate_content_free_tier_requests');
    assert.equal(diagFromErr.quotaId, 'GenerateRequestsPerDayPerProjectPerModel-FreeTier');
    assert.equal(diagFromErr.quotaValue, '0');
    assert.equal(diagFromErr.retryDelay, '58s');
    assert.equal(diagFromErr.retryDelayMs, 58_000);
    assert.ok(diagFromErr.readableMessage.startsWith('HTTP 429 RESOURCE_EXHAUSTED'));
    assert.ok(!diagFromErr.readableMessage.startsWith('{'));

    // Also verify concatenated JSON string form (message + "\n" + serialized)
    const concatenated = `${rawGoogle429Json}\n${JSON.stringify({ name: 'ApiError', message: rawGoogle429Json })}`;
    const diagFromString = extractQuotaDiagnostics(concatenated);
    assert.equal(diagFromString.quotaKind, 'limit_zero');
    assert.equal(diagFromString.quotaValue, '0');
    assert.equal(diagFromString.retryDelayMs, 58_000);
    assert.ok(diagFromString.readableMessage.startsWith('HTTP 429 RESOURCE_EXHAUSTED'));
    passed.push('Nested/concatenated Google ApiError JSON diagnostics parsing');

    console.log('=== GEMINI ROTATION REGRESSION TESTS PASSED ===');
    for (const label of passed) {
      console.log(`[PASS] ${label}`);
    }
    console.log(`Total: ${passed.length}/${passed.length} passed.`);
  } finally {
    setupSevenProjects();
    resetAllCooldowns('standard', model);
    resetAllCooldowns('search', model);
    clearGeminiEnv();
    for (const [name, value] of backupEnv) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

await runRegressionTests();
