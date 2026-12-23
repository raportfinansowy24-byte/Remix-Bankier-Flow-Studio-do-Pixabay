import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanupExpiredAssemblyJobs } from '../server/videoAssembly.ts';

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

  assert.equal(
    sha256File(path.join(REPO_ROOT, 'data', 'unified-offer-catalog.json')),
    EXPECTED_CATALOG_SHA,
  );
  assert.equal(
    sha256File(path.join(REPO_ROOT, 'data', 'affiliate-ctr.json')),
    EXPECTED_CTR_SHA,
  );

  // 7. Failed render intermediates (including dynamic-beat-*) are removed immediately (0m age)
  const failedDir = path.join(ASSEMBLY_ROOT, `cleanup_failed_${suffix}`);
  fs.mkdirSync(failedDir, { recursive: true });
  try {
    fs.writeFileSync(
      path.join(failedDir, 'render-status.json'),
      JSON.stringify({ status: 'failed', updatedAt: new Date(nowMs).toISOString() }),
    );
    const failedBeat = path.join(failedDir, 'dynamic-beat-7-999-00.mp4');
    fs.writeFileSync(failedBeat, 'partial-beat');
    cleanupExpiredAssemblyJobs({ nowMs });
    assert.equal(fs.existsSync(failedBeat), false, 'failed render dynamic-beat must be removed immediately');
  } finally {
    fs.rmSync(failedDir, { recursive: true, force: true });
  }

  // 8. Disk-budget eviction strips stock-scene-* from oldest completed jobs and evicts oldest folders while keeping protectedJobId
  const budgetOld = path.join(ASSEMBLY_ROOT, `cleanup_budget_old_${suffix}`);
  const budgetProtected = path.join(ASSEMBLY_ROOT, `cleanup_budget_prot_${suffix}`);
  fs.mkdirSync(budgetOld, { recursive: true });
  fs.mkdirSync(budgetProtected, { recursive: true });
  try {
    fs.writeFileSync(path.join(budgetOld, 'short-916-1.mp4'), 'f'.repeat(2048));
    fs.writeFileSync(path.join(budgetOld, 'tts-meta.json'), '{}');
    fs.writeFileSync(path.join(budgetOld, 'tts-full-1.wav'), 'a'.repeat(1024));
    const oldStock = path.join(budgetOld, 'stock-scene-01-1.mp4');
    fs.writeFileSync(oldStock, 's'.repeat(6144));
    setMtime(budgetOld, nowMs - 2 * HOUR);

    const protStock = path.join(budgetProtected, 'stock-scene-01-2.mp4');
    fs.writeFileSync(protStock, 'p'.repeat(4096));

    cleanupExpiredAssemblyJobs({
      nowMs,
      protectedJobId: path.basename(budgetProtected),
      maxTotalBytes: 4096,
      minFreeBytes: 0,
    });

    assert.equal(fs.existsSync(protStock), true, 'protectedJobId files must never be evicted');
    assert.equal(fs.existsSync(budgetOld), false, 'oldest completed job should be evicted when still over strict budget');
  } finally {
    fs.rmSync(budgetOld, { recursive: true, force: true });
    fs.rmSync(budgetProtected, { recursive: true, force: true });
  }

  // 9. Stage 3 strips stock-scene-* while keeping short-916-* and paid TTS when that suffices to meet budget
  const stage3Dir = path.join(ASSEMBLY_ROOT, `cleanup_stage3_${suffix}`);
  fs.mkdirSync(stage3Dir, { recursive: true });
  try {
    const s3Final = path.join(stage3Dir, 'short-916-1.mp4');
    const s3Tts = path.join(stage3Dir, 'tts-full-1.wav');
    const s3Stock = path.join(stage3Dir, 'stock-scene-01-1.mp4');
    fs.writeFileSync(stage3Dir + '/tts-meta.json', '{}');
    fs.writeFileSync(s3Final, 'f'.repeat(1024));
    fs.writeFileSync(s3Tts, 'a'.repeat(1024));
    fs.writeFileSync(s3Stock, 's'.repeat(8192));
    setMtime(stage3Dir, nowMs - 1 * HOUR);

    cleanupExpiredAssemblyJobs({
      nowMs,
      maxTotalBytes: 4096,
      minFreeBytes: 0,
    });

    assert.equal(fs.existsSync(s3Stock), false, 'raw stock-scene should be stripped from completed job under disk pressure');
    assert.equal(fs.existsSync(s3Final), true, 'rendered final MP4 should be kept when stripping stock frees enough space');
    assert.equal(fs.existsSync(s3Tts), true, 'paid TTS audio should be kept when stripping stock frees enough space');
  } finally {
    fs.rmSync(stage3Dir, { recursive: true, force: true });
  }

  console.log(
    `ALL assembly-cleanup tests passed (removedJobs=${stats.removedJobs}, removedIntermediates=${stats.removedIntermediates}, removedCacheFiles=${stats.removedCacheFiles}, freedBytes=${stats.freedBytes}).`,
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
