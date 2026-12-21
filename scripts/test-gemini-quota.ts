import assert from 'node:assert/strict';
import { extractQuotaDiagnostics, getGeminiKeyPool, isQuotaOrAuthError, shouldFallbackToLiteModel } from '../server/gemini.ts';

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

// Search Grounding quota exhaustion must not trigger a second full model/key sweep.
assert.equal(shouldFallbackToLiteModel(new Error('429 RESOURCE_EXHAUSTED quota exceeded')), false);
assert.equal(shouldFallbackToLiteModel(new Error('503 UNAVAILABLE temporary provider failure')), true);
assert.equal(shouldFallbackToLiteModel(new Error('504 DEADLINE_EXCEEDED')), true);
assert.equal(shouldFallbackToLiteModel(new Error('403 PERMISSION_DENIED')), false);

const names = ['GEMINI_API_KEY', 'GEMINI_API_KEY_2', 'GEMINI_API_KEY_3'];
const previous = new Map(names.map((name) => [name, process.env[name]]));
try {
  process.env.GEMINI_API_KEY = 'test-key-alpha';
  process.env.GEMINI_API_KEY_2 = 'test-key-alpha';
  process.env.GEMINI_API_KEY_3 = 'test-key-beta';
  const pool = getGeminiKeyPool();
  assert.equal(pool.length, 2, 'duplicate values must be removed from the active pool');
  assert.deepEqual(pool.map((slot) => slot.envName), ['GEMINI_API_KEY', 'GEMINI_API_KEY_3']);
} finally {
  for (const [name, value] of previous) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}
console.log('Gemini quota classification and key-pool regression tests passed.');
