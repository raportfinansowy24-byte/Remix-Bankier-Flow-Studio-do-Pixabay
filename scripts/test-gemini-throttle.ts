import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { acquireSlotThrottle } from '../server/gemini.ts';

// Concurrent Live API connections must not reserve the same key slot.
// The production per-key gap is 2 seconds; both calls previously calculated
// their wait before either one recorded a dispatch.
const slotIndex = 987_654;
const startedAt = performance.now();
await Promise.all([
  acquireSlotThrottle(slotIndex),
  acquireSlotThrottle(slotIndex),
]);
const elapsedMs = performance.now() - startedAt;

assert.ok(
  elapsedMs >= 1_800,
  `Concurrent requests bypassed the per-key throttle: elapsed ${Math.round(elapsedMs)}ms`,
);

console.log(`Gemini throttle concurrency test passed (serialized in ${Math.round(elapsedMs)}ms).`);
