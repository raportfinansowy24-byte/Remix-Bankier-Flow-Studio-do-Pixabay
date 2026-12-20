import assert from 'node:assert/strict';
import { createRenderDrainTracker } from '../server/renderDrain.ts';

const tracker = createRenderDrainTracker();

assert.equal(tracker.isShuttingDown, false);
assert.equal(tracker.activeCount, 0);
assert.deepEqual(tracker.listActiveJobIds(), []);

assert.equal(tracker.begin('render-123'), true);
assert.equal(tracker.activeCount, 1);
assert.deepEqual(tracker.listActiveJobIds(), ['render-123']);

// The same job cannot be registered twice while it is running.
assert.equal(tracker.begin('render-123'), false);
assert.equal(tracker.activeCount, 1);

// Shutdown captures active work and rejects any newly queued render.
assert.deepEqual(tracker.beginShutdown(), ['render-123']);
assert.equal(tracker.isShuttingDown, true);
assert.equal(tracker.begin('render-456'), false);
assert.equal(tracker.activeCount, 1);

// Completion remains allowed while draining and returns the tracker to idle.
tracker.complete('render-123');
assert.equal(tracker.activeCount, 0);
assert.deepEqual(tracker.listActiveJobIds(), []);
assert.deepEqual(tracker.beginShutdown(), []);

console.log('ALL render-drain tests passed.');
