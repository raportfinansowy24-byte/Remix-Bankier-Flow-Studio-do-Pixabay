import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  cleanupExpiredAssemblyJobs,
  reconcileOrphanedRenderStatuses,
} from '../server/videoAssembly.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const ASSEMBLY_ROOT = path.join(REPO_ROOT, 'data', 'video-assembly');
const CACHE_DIR = path.join(ASSEMBLY_ROOT, 'offer-media-cache');

const EXPECTED_CATALOG_SHA = 'ba0ae3bbeac20b0b9efdaf4090aa1b52d8704776a3640eaf435953d7cebfa352';
const EXPECTED_CTR_SHA = 'bdfdc490543ad0586d4f5e61d56a7d273c77c7cefeed7a877edaa9ca85448d27';

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function setMtime(targetPath: string, ms: number): void {
  const sec = ms / 1000;
  fs.utimesSync(targetPath, sec, sec);
}

const nowMs = Date.now();
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const suffix = crypto.randomBytes(5).toString('hex');

const hadAssemblyRoot = fs.existsSync(ASSEMBLY_ROOT);
const hadCacheDir = fs.existsSync(CACHE_DIR);

const dirs = {
  expiredNoTts: path.join(ASSEMBLY_ROOT, `cleanup_exp_notts_${suffix}`),
  freshPaidTts: path.join(ASSEMBLY_ROOT, `cleanup_fresh_tts_${suffix}`),
  expiredPaidTts: path.join(ASSEMBLY_ROOT, `cleanup_exp_tts_${suffix}`),
  activeRunning: path.join(ASSEMBLY_ROOT, `cleanup_active_${suffix}`),
  stuckRunning: path.join(ASSEMBLY_ROOT, `cleanup_stuck_${suffix}`),
  orphanRunning: path.join(ASSEMBLY_ROOT, `cleanup_orphan_${suffix}`),
  activeInMemory: path.join(ASSEMBLY_ROOT, `cleanup_inmem_${suffix}`),
};

const cacheFresh = path.join(CACHE_DIR, `fresh_${suffix}.jpg`);
const cacheOld = path.join(CACHE_DIR, `old_${suffix}.jpg`);
const cacheStaleTmp = path.join(CACHE_DIR, `stale_${suffix}.jpg.tmp-1234`);

try {
  for (const dir of Object.values(dirs)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.mkdirSync(CACHE_DIR, { recursive: true });

  // 1. Expired non-TTS job (>6h) -> removed completely
  fs.writeFileSync(path.join(dirs.expiredNoTts, 'stock-scene-1.mp4'), 'old-stock');
  setMtime(dirs.expiredNoTts, nowMs - 7 * HOUR);

  // 2. Paid TTS job (10h old, <24h) -> kept, stale intermediate removed
  fs.writeFileSync(path.join(dirs.freshPaidTts, 'tts-meta.json'), '{}');
  fs.writeFileSync(path.join(dirs.freshPaidTts, 'tts-full-1.wav'), 'paid-audio');
  const paidStaleTemp = path.join(dirs.freshPaidTts, 'norm-clip-1.mp4');
  fs.writeFileSync(paidStaleTemp, 'x'.repeat(2048));
  setMtime(paidStaleTemp, nowMs - 45 * 60 * 1000);
  setMtime(dirs.freshPaidTts, nowMs - 10 * HOUR);

  // 3. Expired paid TTS job (>24h) -> removed completely
  fs.writeFileSync(path.join(dirs.expiredPaidTts, 'tts-lock.json'), '{}');
  fs.writeFileSync(path.join(dirs.expiredPaidTts, 'short-916-old.mp4'), 'old-final');
  setMtime(dirs.expiredPaidTts, nowMs - 26 * HOUR);

  // 4. Active running render (<2h) -> kept including its intermediate files
  const activeStatusPath = path.join(dirs.activeRunning, 'render-status.json');
  fs.writeFileSync(
    activeStatusPath,
    JSON.stringify({ status: 'running', updatedAt: new Date(nowMs - 20 * 60 * 1000).toISOString() }),
  );
  const activeNorm = path.join(dirs.activeRunning, 'norm-clip-2.mp4');
  fs.writeFileSync(activeNorm, 'active-temp');
  setMtime(activeNorm, nowMs - 45 * 60 * 1000);
  setMtime(activeStatusPath, nowMs - 20 * 60 * 1000);

  // 5. Stuck running render (>2h inactive) -> stale intermediates removed, final MP4/audio kept
  const stuckStatusPath = path.join(dirs.stuckRunning, 'render-status.json');
  fs.writeFileSync(
    stuckStatusPath,
    JSON.stringify({ status: 'running', updatedAt: new Date(nowMs - 3 * HOUR).toISOString() }),
  );
  const stuckIntermediates = [
    'merge-r0-0.mp4',
    'norm-clip-1.mp4',
    'dynamic-beat-7-123-00.mp4',
    'captions-123.ass',
    'fallback-img-1-123.png',
    'tts-raw-123.wav',
    'tts-full-rescue-sil-123.wav',
  ];
  for (const name of stuckIntermediates) {
    const f = path.join(dirs.stuckRunning, name);
    fs.writeFileSync(f, 'stale-temp');
    setMtime(f, nowMs - 45 * 60 * 1000);
  }
  const stuckFinal = path.join(dirs.stuckRunning, 'short-916-keep.mp4');
  const stuckAudio = path.join(dirs.stuckRunning, 'tts-full-keep.wav');
  fs.writeFileSync(stuckFinal, 'keep-final');
  fs.writeFileSync(stuckAudio, 'keep-audio');
  setMtime(stuckStatusPath, nowMs - 3 * HOUR);

  // 6. offer-media-cache: keep fresh, remove >14d and stale .tmp-*
  fs.writeFileSync(cacheFresh, 'fresh-logo');
  fs.writeFileSync(cacheOld, 'old-logo');
  fs.writeFileSync(cacheStaleTmp, 'tmp-logo');
  setMtime(cacheFresh, nowMs - 2 * DAY);
  setMtime(cacheOld, nowMs - 16 * DAY);
  setMtime(cacheStaleTmp, nowMs - 45 * 60 * 1000);

  const stats = cleanupExpiredAssemblyJobs({ nowMs });

  assert.equal(fs.existsSync(dirs.expiredNoTts), false, 'expired non-TTS job should be removed');
  assert.equal(fs.existsSync(dirs.expiredPaidTts), false, 'expired paid TTS job should be removed');
  assert.equal(fs.existsSync(dirs.freshPaidTts), true, 'fresh paid TTS job (<24h) must be kept');
  assert.equal(fs.existsSync(paidStaleTemp), false, 'stale intermediate inside paid TTS job should be removed');
  assert.equal(fs.existsSync(dirs.activeRunning), true, 'active running job must be kept');
  assert.equal(fs.existsSync(activeNorm), true, 'active running intermediate must not be deleted');

  for (const name of stuckIntermediates) {
    assert.equal(
      fs.existsSync(path.join(dirs.stuckRunning, name)),
      false,
      `stuck intermediate ${name} should be removed`,
    );
  }
  assert.equal(fs.existsSync(stuckFinal), true, 'final MP4 in stuck job must be preserved');
  assert.equal(fs.existsSync(stuckAudio), true, 'TTS audio in stuck job must be preserved');

  assert.equal(fs.existsSync(cacheFresh), true, 'fresh cache file must be kept');
  assert.equal(fs.existsSync(cacheOld), false, 'expired cache file (>14d) should be removed');
  assert.equal(fs.existsSync(cacheStaleTmp), false, 'stale cache temp file should be removed');

  assert(stats.removedJobs >= 2, 'should report removed jobs');
  assert(stats.removedIntermediates >= 7, 'should report removed intermediates');
  assert(stats.removedCacheFiles >= 2, 'should report removed cache files');
  assert(stats.freedBytes > 0, 'should report freed bytes');

  // 7. Orphaned running render (recent updatedAt, NOT in activeJobIds) -> reconciled to failed,
  //    broken intermediates removed, paid TTS + stock + final MP4 preserved.
  const orphanJobId = path.basename(dirs.orphanRunning);
  const activeInMemJobId = path.basename(dirs.activeInMemory);
  const orphanStatusPath = path.join(dirs.orphanRunning, 'render-status.json');
  fs.writeFileSync(
    orphanStatusPath,
    JSON.stringify({ status: 'running', updatedAt: new Date(nowMs - 60_000).toISOString() }),
  );
  const orphanMerge = path.join(dirs.orphanRunning, 'merge-r1-10-123.mp4');
  const orphanNorm = path.join(dirs.orphanRunning, 'norm-clip-7-123.mp4');
  const orphanTts = path.join(dirs.orphanRunning, 'tts-full-123.wav');
  const orphanTtsMeta = path.join(dirs.orphanRunning, 'tts-meta.json');
  const orphanStock = path.join(dirs.orphanRunning, 'stock-scene-1.mp4');
  const orphanFinal = path.join(dirs.orphanRunning, 'short-916-existing.mp4');
  fs.writeFileSync(orphanMerge, 'x'.repeat(48));
  fs.writeFileSync(orphanNorm, 'broken-norm');
  fs.writeFileSync(orphanTts, 'paid-tts-wav');
  fs.writeFileSync(orphanTtsMeta, '{}');
  fs.writeFileSync(orphanStock, 'stock-clip');
  fs.writeFileSync(orphanFinal, 'existing-final');

  const inMemStatusPath = path.join(dirs.activeInMemory, 'render-status.json');
  fs.writeFileSync(
    inMemStatusPath,
    JSON.stringify({ status: 'running', updatedAt: new Date(nowMs - 60_000).toISOString() }),
  );
  const inMemNorm = path.join(dirs.activeInMemory, 'norm-clip-2-123.mp4');
  fs.writeFileSync(inMemNorm, 'live-norm');

  const reconcileStats = reconcileOrphanedRenderStatuses({
    activeJobIds: new Set([activeInMemJobId]),
    onlyJobId: orphanJobId,
    nowMs,
  });

  const reconciledStatus = JSON.parse(fs.readFileSync(orphanStatusPath, 'utf8'));
  assert.equal(reconciledStatus.status, 'failed', 'orphaned running render should become failed');
  assert.match(String(reconciledStatus.error || ''), /zapisanego audio/i, 'error message should reassure saved audio');
  assert.equal(fs.existsSync(orphanMerge), false, 'broken merge intermediate should be removed');
  assert.equal(fs.existsSync(orphanNorm), false, 'broken norm intermediate should be removed');
  assert.equal(fs.existsSync(orphanTts), true, 'paid TTS wav must be preserved');
  assert.equal(fs.existsSync(orphanTtsMeta), true, 'tts-meta.json must be preserved');
  assert.equal(fs.existsSync(orphanStock), true, 'stock clip must be preserved');
  assert.equal(fs.existsSync(orphanFinal), true, 'existing final MP4 must be preserved');
  assert.equal(reconcileStats.reconciledJobs, 1, 'should report 1 reconciled job');
  assert.deepEqual(reconcileStats.jobIds, [orphanJobId], 'should report exact reconciled job ID');
  assert.equal(reconcileStats.removedIntermediates, 2, 'should report 2 removed broken intermediates');

  const activeReconcileStats = reconcileOrphanedRenderStatuses({
    activeJobIds: new Set([activeInMemJobId]),
    onlyJobId: activeInMemJobId,
    nowMs,
  });
  const inMemStatusAfter = JSON.parse(fs.readFileSync(inMemStatusPath, 'utf8'));
  assert.equal(inMemStatusAfter.status, 'running', 'active in-memory job must not be marked failed');
  assert.equal(fs.existsSync(inMemNorm), true, 'active in-memory intermediate must be kept');
  assert.equal(activeReconcileStats.reconciledJobs, 0, 'active job must not be counted as reconciled');

  assert.equal(
    sha256File(path.join(REPO_ROOT, 'data', 'unified-offer-catalog.json')),
    EXPECTED_CATALOG_SHA,
  );
  assert.equal(
    sha256File(path.join(REPO_ROOT, 'data', 'affiliate-ctr.json')),
    EXPECTED_CTR_SHA,
  );

  console.log(
    `ALL assembly-cleanup tests passed (removedJobs=${stats.removedJobs}, removedIntermediates=${stats.removedIntermediates}, removedCacheFiles=${stats.removedCacheFiles}, freedBytes=${stats.freedBytes}, reconciledOrphans=${reconcileStats.reconciledJobs}).`,
  );
} finally {
  for (const dir of Object.values(dirs)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  for (const f of [cacheFresh, cacheOld, cacheStaleTmp]) {
    fs.rmSync(f, { force: true });
  }
  if (!hadCacheDir && fs.existsSync(CACHE_DIR) && fs.readdirSync(CACHE_DIR).length === 0) {
    fs.rmdirSync(CACHE_DIR);
  }
  if (!hadAssemblyRoot && fs.existsSync(ASSEMBLY_ROOT) && fs.readdirSync(ASSEMBLY_ROOT).length === 0) {
    fs.rmdirSync(ASSEMBLY_ROOT);
  }
}
