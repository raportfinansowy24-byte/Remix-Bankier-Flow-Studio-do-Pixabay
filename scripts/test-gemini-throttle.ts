import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { acquireSlotThrottle, getGeminiKeyPool } from '../server/gemini.ts';

// Concurrent calls using one key must share the same reservation window.
const slotIndex = 987_654;
const startedAt = performance.now();
await Promise.all([
  acquireSlotThrottle(slotIndex),
  acquireSlotThrottle(slotIndex),
]);
const elapsedMs = performance.now() - startedAt;
assert.ok(
  elapsedMs >= 1_800,
  `Concurrent requests bypassed the same-key throttle: elapsed ${Math.round(elapsedMs)}ms`,
);

// Different API keys mapped to one Google Cloud project must also share the
// project-level RPM/pacing reservation.
const geminiEnvPattern = /^(?:GEMINI_API_KEY|GEMINI_PROJECT_ID)(?:_\d+)?$/;
assert.equal(geminiEnvPattern.test('GEMINI_API_KEY_7'), true);
assert.equal(geminiEnvPattern.test('GEMINI_PROJECT_ID_12'), true);
const names = new Set([
  ...Object.keys(process.env).filter((name) => geminiEnvPattern.test(name)),
  'GEMINI_API_KEY',
  'GEMINI_API_KEY_2',
  'GEMINI_API_KEY_3',
  'GEMINI_PROJECT_ID',
  'GEMINI_PROJECT_ID_2',
  'GEMINI_PROJECT_ID_3',
]);
const previous = new Map([...names].map((name) => [name, process.env[name]]));
try {
  for (const name of Object.keys(process.env)) {
    if (/^GEMINI_API_KEY(?:_\d+)?$/.test(name) || /^GEMINI_PROJECT_ID(?:_\d+)?$/.test(name)) {
      delete process.env[name];
    }
  }
  process.env.GEMINI_API_KEY = 'throttle-test-key-a';
  process.env.GEMINI_API_KEY_2 = 'throttle-test-key-b';
  process.env.GEMINI_PROJECT_ID = 'shared-project';
  process.env.GEMINI_PROJECT_ID_2 = 'shared-project';

  const pool = getGeminiKeyPool();
  assert.equal(pool.length, 2);
  assert.equal(pool[0].quotaGroupId, pool[1].quotaGroupId);

  const projectStartedAt = performance.now();
  await Promise.all([
    acquireSlotThrottle(0),
    acquireSlotThrottle(1),
  ]);
  const projectElapsedMs = performance.now() - projectStartedAt;
  assert.ok(
    projectElapsedMs >= 1_800,
    `Different API keys bypassed the shared Google-project throttle: elapsed ${Math.round(projectElapsedMs)}ms`,
  );
} finally {
  for (const name of Object.keys(process.env)) {
    if (/^GEMINI_API_KEY(?:_\d+)?$/.test(name) || /^GEMINI_PROJECT_ID(?:_\d+)?$/.test(name)) {
      delete process.env[name];
    }
  }
  for (const [name, value] of previous) {
    if (value !== undefined) process.env[name] = value;
  }
}

console.log('Gemini project-aware throttle concurrency test passed.');
