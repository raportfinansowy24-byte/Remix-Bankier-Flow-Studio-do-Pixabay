import assert from 'node:assert/strict';
import {
  clearKeyCooldown,
  extractQuotaDiagnostics,
  getGeminiKeyPool,
  getGeminiQuotaGroupSlotIndices,
  iterateUntriedGeminiSlots,
  getGeminiQuotaStatus,
  getOrderedKeyPool,
  getReadyGeminiKeyPool,
  isQuotaOrAuthError,
  markKeyCooldown,
  runWithGeminiFailover,
  shouldFallbackToLiteModel,
} from '../server/gemini.ts';

const rpm = extractQuotaDiagnostics(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ violations: [{ quotaMetric: 'generativelanguage.googleapis.com/GenerateRequestsPerMinutePerProject', quotaValue: '10' }], retryDelay: '17s' }] } }));
assert.equal(rpm.quotaKind, 'per_minute');
assert.equal(rpm.retryDelayMs, 17_000);

const tpm = extractQuotaDiagnostics(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ violations: [{ quotaMetric: 'generativelanguage.googleapis.com/GenerateContentInputTokensPerModelPerMinute', quotaValue: '100000' }] }] } }));
assert.equal(tpm.quotaKind, 'per_token');

const daily = extractQuotaDiagnostics(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', details: [{ violations: [{ quotaId: 'GenerateRequestsPerDayPerProject' }] }] } }));
assert.equal(daily.quotaKind, 'per_day');

const zero = extractQuotaDiagnostics('429 RESOURCE_EXHAUSTED quotaValue: 0');
assert.equal(zero.quotaKind, 'limit_zero');
assert.equal(isQuotaOrAuthError(new Error('HTTP 400: API key not valid. Please pass a valid API key.')).isAuth, true);
assert.equal(isQuotaOrAuthError(new Error('HTTP 400: Invalid API key')).isAuth, true);

// SDK errors may keep the useful Google quota response outside Error.message.
// The diagnostic serializer must inspect nested response/error/details fields.
const nestedQuotaError = Object.assign(new Error('Provider request failed'), {
  status: 429,
  response: {
    data: {
      error: {
        code: 429,
        status: 'RESOURCE_EXHAUSTED',
        message: 'Quota exhausted',
        details: [{
          violations: [{
            quotaMetric: 'generativelanguage.googleapis.com/GenerateRequestsPerDayPerProject',
            quotaValue: '0',
            quotaId: 'GenerateRequestsPerDayPerProject',
          }],
          retryDelay: '3600s',
        }],
      },
    },
  },
});
assert.equal(isQuotaOrAuthError(nestedQuotaError).isQuota, true);
const nestedDiagnostic = extractQuotaDiagnostics(nestedQuotaError);
assert.equal(nestedDiagnostic.quotaKind, 'limit_zero');
assert.equal(nestedDiagnostic.quotaMetric, 'GenerateRequestsPerDayPerProject');
assert.equal(nestedDiagnostic.retryDelayMs, 3_600_000);

// Search Grounding quota exhaustion must not trigger a second full model/key sweep.
assert.equal(shouldFallbackToLiteModel(new Error('429 RESOURCE_EXHAUSTED quota exceeded')), false);
assert.equal(shouldFallbackToLiteModel(new Error('503 UNAVAILABLE temporary provider failure')), true);
assert.equal(shouldFallbackToLiteModel(new Error('504 DEADLINE_EXCEEDED')), true);
assert.equal(shouldFallbackToLiteModel(new Error('403 PERMISSION_DENIED')), false);

const keyNames = [
  'GEMINI_API_KEY',
  'GEMINI_API_KEY_2',
  'GEMINI_API_KEY_3',
  'GEMINI_API_KEY_4',
  'GEMINI_API_KEY_5',
  'GEMINI_API_KEY_6',
];
const projectNames = [
  'GEMINI_PROJECT_ID',
  'GEMINI_PROJECT_ID_2',
  'GEMINI_PROJECT_ID_3',
  'GEMINI_PROJECT_ID_4',
  'GEMINI_PROJECT_ID_5',
  'GEMINI_PROJECT_ID_6',
];
const geminiEnvPattern = /^(?:GEMINI_API_KEY|GEMINI_PROJECT_ID)(?:_\d+)?$/;
assert.equal(geminiEnvPattern.test('GEMINI_API_KEY_7'), true);
assert.equal(geminiEnvPattern.test('GEMINI_PROJECT_ID_12'), true);
const names = new Set([
  ...Object.keys(process.env).filter((name) => geminiEnvPattern.test(name)),
  ...keyNames,
  ...projectNames,
]);
const previous = new Map([...names].map((name) => [name, process.env[name]]));

try {
  for (const name of Object.keys(process.env)) {
    if (geminiEnvPattern.test(name)) delete process.env[name];
  }

  // Five distinct API keys, but the first two are attached to the same
  // Google Cloud project and must therefore share quota/cooldown state.
  process.env.GEMINI_API_KEY = 'test-key-alpha';
  process.env.GEMINI_API_KEY_2 = 'test-key-bravo';
  process.env.GEMINI_API_KEY_3 = 'test-key-charlie';
  process.env.GEMINI_API_KEY_4 = 'test-key-delta';
  process.env.GEMINI_API_KEY_5 = 'test-key-epsilon';
  process.env.GEMINI_API_KEY_6 = 'test-key-alpha'; // duplicate key must be removed

  process.env.GEMINI_PROJECT_ID = 'project-alpha';
  process.env.GEMINI_PROJECT_ID_2 = 'project-alpha';
  process.env.GEMINI_PROJECT_ID_3 = 'project-bravo';
  process.env.GEMINI_PROJECT_ID_4 = 'project-charlie';
  process.env.GEMINI_PROJECT_ID_5 = 'project-delta';
  process.env.GEMINI_PROJECT_ID_6 = 'project-alpha';

  const pool = getGeminiKeyPool();
  assert.equal(pool.length, 5, 'duplicate values must be removed from the active pool');
  assert.deepEqual(pool.map((slot) => slot.envName), keyNames.slice(0, 5));
  assert.equal(pool[0].quotaGroupId, pool[1].quotaGroupId, 'keys mapped to the same Google project share one quota group');
  assert.notEqual(pool[0].quotaGroupId, pool[2].quotaGroupId, 'different Google projects must remain independent');
  assert.equal(pool.every((slot) => slot.quotaProjectConfigured), true);

  // The separate Gemini Live failover path uses this same helper to skip all
  // API keys in the project that returned a quota error.
  assert.deepEqual(getGeminiQuotaGroupSlotIndices(0), [0, 1]);
  assert.deepEqual(getGeminiQuotaGroupSlotIndices(2), [2]);
  assert.deepEqual(getGeminiQuotaGroupSlotIndices(4), [4]);

  // Live iterates a precomputed order. The generator must consult the tried
  // set again after each yield, so newly skipped project slots are not retried.
  const quotaSkipped = new Set<number>();
  const liveQuotaIterator = iterateUntriedGeminiSlots(pool, quotaSkipped);
  const firstLiveSlot = liveQuotaIterator.next().value;
  assert.equal(firstLiveSlot?.index, 0);
  for (const index of getGeminiQuotaGroupSlotIndices(firstLiveSlot!.index)) {
    quotaSkipped.add(index);
  }
  assert.deepEqual(
    [...liveQuotaIterator].map((slot) => slot.index),
    [2, 3, 4],
    'a 429 must dynamically skip remaining keys from the same project in a precomputed Live order',
  );

  // An auth failure only skips its own key; another key from the same project
  // is still yielded and can recover.
  const authSkipped = new Set<number>();
  const liveAuthIterator = iterateUntriedGeminiSlots(pool, authSkipped);
  const firstAuthSlot = liveAuthIterator.next().value;
  assert.equal(firstAuthSlot?.index, 0);
  authSkipped.add(firstAuthSlot!.index);
  assert.deepEqual(
    [...liveAuthIterator].map((slot) => slot.index),
    [1, 2, 3, 4],
    'a key-specific auth failure must not skip healthy project siblings in Live',
  );

  markKeyCooldown(0, false, '429 RESOURCE_EXHAUSTED quota exceeded', 'search', 'gemini-4-hydrogen');
  const searchOrder = getOrderedKeyPool(undefined, 'search', 'gemini-4-hydrogen');
  assert.equal(searchOrder.length, 5);
  assert.deepEqual(
    searchOrder.slice(0, 3).map((slot) => slot.index),
    [2, 3, 4],
    'only projects other than the exhausted project should remain ready',
  );
  assert.deepEqual(
    searchOrder.slice(3).map((slot) => slot.index).sort(),
    [0, 1],
    'all API keys belonging to the exhausted project must share its cooldown',
  );

  clearKeyCooldown(0, 'search', 'gemini-4-hydrogen');

  // Live must not retry projects that are still cooling from a previous
  // session. It may use only another project whose model/scope is ready.
  markKeyCooldown(0, false, '429 RESOURCE_EXHAUSTED quota exceeded', 'standard', 'gemini-3.8-live');
  const readyLiveSlots = getReadyGeminiKeyPool(undefined, 'standard', 'gemini-3.8-live');
  assert.deepEqual(
    readyLiveSlots.map((slot) => slot.index).sort(),
    [2, 3, 4],
    'Live ready-only selection must exclude all keys from a cooling project',
  );
  clearKeyCooldown(0, 'standard', 'gemini-3.8-live');

  // A 429 from one key must not cause another attempt with a second key from
  // the same project. Failover should move across the remaining project groups.
  const attemptedKeys: string[] = [];
  await assert.rejects(
    runWithGeminiFailover(
      'project-aware failover regression',
      async (_ai, slot) => {
        attemptedKeys.push(slot.envName);
        throw new Error('HTTP 429 RESOURCE_EXHAUSTED quota exceeded');
      },
      {
        model: 'gemini-4-hydrogen',
        scope: 'search',
        timeoutMs: 1_000,
        maxTransientRetries: 0,
      },
    ),
    (error: unknown) =>
      error instanceof Error && error.name === 'GeminiAllKeysExhaustedError',
  );
  assert.deepEqual(
    attemptedKeys,
    ['GEMINI_API_KEY', 'GEMINI_API_KEY_3', 'GEMINI_API_KEY_4', 'GEMINI_API_KEY_5'],
    'failover must try one key per Google project after quota exhaustion',
  );

  // Authentication failures are key-specific: a second key from the same
  // project must still be allowed after the first key is invalidated.
  for (let index = 0; index < 5; index++) {
    clearKeyCooldown(index, 'search', 'gemini-4-hydrogen');
  }
  const authAttempts: string[] = [];
  const recovered = await runWithGeminiFailover(
    'same-project key authentication recovery regression',
    async (_ai, slot) => {
      authAttempts.push(slot.envName);
      if (slot.envName === 'GEMINI_API_KEY') {
        throw new Error('HTTP 403 API_KEY_INVALID');
      }
      return 'recovered';
    },
    {
      model: 'gemini-4-hydrogen',
      scope: 'search',
      timeoutMs: 1_000,
      maxTransientRetries: 0,
    },
  );
  assert.equal(recovered.data, 'recovered');
  assert.deepEqual(
    authAttempts,
    ['GEMINI_API_KEY', 'GEMINI_API_KEY_2'],
    'a key-level auth failure must not block other keys in the same project',
  );
  const quotaStatus = getGeminiQuotaStatus();
  const invalidKeyStatus = quotaStatus.keys.find((key) => key.envName === 'GEMINI_API_KEY');
  const sameProjectHealthyKeyStatus = quotaStatus.keys.find((key) => key.envName === 'GEMINI_API_KEY_2');
  assert.ok(invalidKeyStatus?.modelCooldowns?.some((cooldown) => cooldown.quotaKind === 'auth'));
  assert.ok(
    !sameProjectHealthyKeyStatus?.modelCooldowns?.some((cooldown) => cooldown.quotaKind === 'auth'),
    'the healthy key in the same project must not display the first key auth failure',
  );
} finally {
  for (const [name, value] of previous) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}
console.log('Gemini project quota classification and failover regression tests passed.');
