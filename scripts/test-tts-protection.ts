import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  generatePolishTtsForScript,
  getJobDir,
  probeMediaFile,
  rescuePaidAudioDuration,
} from '../server/videoAssembly.ts';
import {
  evaluateRetentionQa,
  RETENTION_QA_HARD_MAX_CHARS,
  RETENTION_QA_HARD_MAX_WORDS,
} from '../src/utils/scriptQa.ts';

const execFileAsync = promisify(execFile);

async function createPauseHeavyWav(outPath: string): Promise<void> {
  // 21s of audible tone + 6s of pauses = ~27.0s total (simulating 26.9s ElevenLabs read with pauses)
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=7',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo:d=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=520:duration=7',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo:d=2',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=600:duration=7',
      '-f',
      'lavfi',
      '-i',
      'anullsrc=r=48000:cl=stereo:d=1.9',
      '-filter_complex',
      '[0:a][1:a][2:a][3:a][4:a][5:a]concat=n=6:v=0:a=1,aresample=48000[aout]',
      '-map',
      '[aout]',
      outPath,
    ],
    { timeout: 30_000 },
  );
}

async function createContinuousLongWav(outPath: string, durationSec = 26.9): Promise<void> {
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${durationSec.toFixed(2)}`,
      '-ar',
      '48000',
      '-ac',
      '2',
      outPath,
    ],
    { timeout: 30_000 },
  );
}

function buildValid4Clips(wordScale: 'compact' | 'too_many_words' | 'too_many_chars') {
  if (wordScale === 'compact') {
    return [
      {
        index: 1,
        role: 'hook' as const,
        onScreenText: 'Lokata 6% tylko do piątku',
        voiceoverPl: 'Tracisz nawet 420 zł rocznie na koncie bez odsetek!',
      },
      {
        index: 2,
        role: 'fact' as const,
        onScreenText: 'Nowa stawka 6% w skali roku',
        voiceoverPl: 'Bank podniósł stawkę lokaty do 6% dla kwoty 20 tys. zł.',
        sourceLabel: 'Źródło: Bankier.pl',
      },
      {
        index: 3,
        role: 'proof' as const,
        onScreenText: 'Zysk netto po podatku Belki',
        voiceoverPl: 'Po podatku 19% zostaje Ci pewne 972 zł czystego zysku.',
      },
      {
        index: 4,
        role: 'payoff_cta' as const,
        onScreenText: 'Policz zysk w kalkulatorze',
        voiceoverPl: 'Sprawdź ranking lokat w kalkulatorze na raport-finansowy24.pl.',
      },
    ];
  }

  if (wordScale === 'too_many_words') {
    return [
      {
        index: 1,
        role: 'hook' as const,
        onScreenText: 'Lokata 6% tylko teraz',
        voiceoverPl:
          'Tracisz nawet 420 zł rocznie trzymając swoje oszczędności na zwykłym nieoprocentowanym rachunku osobistym!',
      },
      {
        index: 2,
        role: 'fact' as const,
        onScreenText: 'Nowa stawka 6%',
        voiceoverPl:
          'Jeden z największych banków podniósł oprocentowanie nowej lokaty terminowej do dokładnie 6% w skali roku dla wpłat powyżej 20 tys. zł.',
        sourceLabel: 'Źródło: Bankier.pl',
      },
      {
        index: 3,
        role: 'proof' as const,
        onScreenText: 'Zysk 972 zł netto',
        voiceoverPl:
          'Po odliczeniu podatku Belki 19% otrzymujesz realny zysk i większą ochronę przed inflacją w domowym budżecie każdego miesiąca.',
      },
      {
        index: 4,
        role: 'payoff_cta' as const,
        onScreenText: 'Policz na raport-finansowy24.pl',
        voiceoverPl: 'Porównaj najnowsze lokaty w naszym kalkulatorze na raport-finansowy24.pl.',
      },
    ];
  }

  // <= 52 words, but > 395 chars (long Polish financial terms)
  return [
    {
      index: 1,
      role: 'hook' as const,
      onScreenText: 'Podwyżka 6% na lokacie',
      voiceoverPl: 'Stracisz 420 zł przez nieoprocentowane oszczędności!',
    },
    {
      index: 2,
      role: 'fact' as const,
      onScreenText: 'Zmiana zasad 6% rocznie',
      voiceoverPl:
        'Kredytobiorcy mieszkaniowi oraz przedsiębiorcy jednoosobowi analizują sześcioprocentowe oprocentowanie bezwarunkowo gwarantowane przez instytucje.',
      sourceLabel: 'Źródło: Bankier.pl',
    },
    {
      index: 3,
      role: 'proof' as const,
      onScreenText: 'Różnica 972 zł rocznie',
      voiceoverPl:
        'Dziewiętnastoprocentowe opodatkowanie kapitałowe pozostawia dziewięćset siedemdziesiąt dwa złote wynagrodzenia oszczędnościowego.',
    },
    {
      index: 4,
      role: 'payoff_cta' as const,
      onScreenText: 'Kalkulator na raport-finansowy24.pl',
      voiceoverPl:
        'Zweryfikuj indywidualną kalkulację oprocentowania w ogólnodostępnym porównaniu na raport-finansowy24.pl.',
    },
  ];
}

async function run() {
  // 1. Pre-TTS QA budget checks
  const compactQa = evaluateRetentionQa({
    clips: buildValid4Clips('compact'),
    hookFormula: 'warning',
    videoFormat: 'ostrzezenie_przed_bledem',
    triggersUsed: ['strata', 'ciekawosc', 'kontrola'],
    ctaMode: 'category_or_calculator_card',
  });
  assert.equal(
    compactQa.passed,
    true,
    `Compact script should pass QA before TTS, errors: ${compactQa.errors.join(' | ')}`,
  );
  assert.ok(compactQa.totalVoiceoverWords <= RETENTION_QA_HARD_MAX_WORDS);

  const tooLongWordsQa = evaluateRetentionQa({
    clips: buildValid4Clips('too_many_words'),
    hookFormula: 'warning',
    videoFormat: 'ostrzezenie_przed_bledem',
    triggersUsed: ['strata', 'ciekawosc', 'kontrola'],
    ctaMode: 'category_or_calculator_card',
  });
  assert.equal(tooLongWordsQa.passed, false, 'Script >52 words must be blocked before TTS');
  assert.ok(
    tooLongWordsQa.errors.some((e) => e.includes(String(RETENTION_QA_HARD_MAX_WORDS))),
    'Expected hard max words error',
  );

  const tooLongCharsQa = evaluateRetentionQa({
    clips: buildValid4Clips('too_many_chars'),
    hookFormula: 'warning',
    videoFormat: 'ostrzezenie_przed_bledem',
    triggersUsed: ['strata', 'ciekawosc', 'kontrola'],
    ctaMode: 'category_or_calculator_card',
  });
  assert.equal(tooLongCharsQa.passed, false, 'Script >395 chars must be blocked before TTS');
  assert.ok(
    tooLongCharsQa.errors.some((e) => e.includes(String(RETENTION_QA_HARD_MAX_CHARS))),
    'Expected hard max chars error',
  );

  // 2. Zero-waste audio rescue checks (26.9s -> <=25.6s)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bankier-tts-rescue-'));
  const lockJobId = `test_lock_${Date.now()}`;
  const stockGateJobId = `test_stockgate_${Date.now()}`;
  const lockJobDir = getJobDir(lockJobId);
  const stockGateJobDir = getJobDir(stockGateJobId);

  try {
    const pauseWav = path.join(tmpDir, 'pause-269.wav');
    await createPauseHeavyWav(pauseWav);
    const beforePauseProbe = await probeMediaFile(pauseWav);
    assert.ok(beforePauseProbe.durationSec > 26.0, 'Seeded pause WAV should exceed 26s');
    const rescuedPause = await rescuePaidAudioDuration(pauseWav, 25.6);
    assert.ok(
      rescuedPause.durationSec <= 25.6,
      `Pause-heavy 26.9s audio must be rescued <=25.6s, got ${rescuedPause.durationSec}s`,
    );
    assert.equal(
      rescuedPause.speedAdjusted,
      false,
      'Pause removal alone should fit <=25.6s without altering speech speed',
    );
    assert.ok(rescuedPause.rescuedDurationNote, 'Expected explanatory rescue note');

    const continuousWav = path.join(tmpDir, 'continuous-269.wav');
    await createContinuousLongWav(continuousWav, 26.9);
    const rescuedTempo = await rescuePaidAudioDuration(continuousWav, 25.6);
    assert.ok(
      rescuedTempo.durationSec <= 25.6,
      `Continuous 26.9s audio must be rescued <=25.6s via gentle atempo, got ${rescuedTempo.durationSec}s`,
    );
    assert.equal(rescuedTempo.speedAdjusted, true);
    assert.ok(
      rescuedTempo.speedFactor > 1.0 && rescuedTempo.speedFactor <= 1.22,
      `Tempo factor should stay gentle (<=1.22x), got ${rescuedTempo.speedFactor}`,
    );

    // 3. Hard server-side 1/1 lock check (returns existing disk audio even with forceRegenerate=true and edited text)
    const fullFilename = 'tts-full-seeded.wav';
    const fullSeedPath = path.join(lockJobDir, fullFilename);
    await createContinuousLongWav(fullSeedPath, 19.5);
    const clipEntries = [];
    for (let i = 1; i <= 4; i++) {
      const clipName = `tts-clip-${i}-seeded.wav`;
      await createContinuousLongWav(path.join(lockJobDir, clipName), 4.8);
      clipEntries.push({
        clipIndex: i,
        filename: clipName,
        audioUrl: `/api/assembly/files/${lockJobId}/${clipName}`,
        durationSec: 4.8,
        text: `Original line ${i}.`,
      });
    }
    fs.writeFileSync(
      path.join(lockJobDir, 'tts-meta.json'),
      JSON.stringify({
        signature: 'seeded_signature_that_wont_match_edited_text',
        voice: 'Charon',
        createdAt: new Date().toISOString(),
        result: {
          jobId: lockJobId,
          voice: 'Charon',
          clips: clipEntries,
          fullAudioUrl: `/api/assembly/files/${lockJobId}/${fullFilename}`,
          totalDurationSec: 19.5,
          isOneTake: true,
          splitMode: 'silence',
          ttsProvider: 'elevenlabs',
        },
      }),
      'utf-8',
    );

    const lockedReturn = await generatePolishTtsForScript({
      jobId: lockJobId,
      forceRegenerate: true,
      requireStockReady: true,
      videoFormat: 'ostrzezenie_przed_bledem',
      hookFormula: 'warning',
      triggersUsed: ['strata', 'ciekawosc', 'kontrola'],
      ctaMode: 'category_or_calculator_card',
      clips: buildValid4Clips('compact').map((c) => ({
        clipIndex: c.index,
        text: c.voiceoverPl,
        role: c.role,
        onScreenText: c.onScreenText,
      })),
    });
    assert.equal(lockedReturn.fullAudioUrl, `/api/assembly/files/${lockJobId}/${fullFilename}`);
    assert.equal(lockedReturn.locked, true);
    assert.equal(lockedReturn.ttsProvider, 'elevenlabs');

    // 4. Pre-TTS stock gate blocks paid TTS if 9:16 clips are missing on disk
    await assert.rejects(
      () =>
        generatePolishTtsForScript({
          jobId: stockGateJobId,
          requireStockReady: true,
          videoFormat: 'ostrzezenie_przed_bledem',
          hookFormula: 'warning',
          triggersUsed: ['strata', 'ciekawosc', 'kontrola'],
          ctaMode: 'category_or_calculator_card',
          clips: buildValid4Clips('compact').map((c) => ({
            clipIndex: c.index,
            text: c.voiceoverPl,
            role: c.role,
            onScreenText: c.onScreenText,
          })),
        }),
      /QA_BLOCKED:.*klipy wideo 9:16/i,
    );

    console.log('ALL TTS PROTECTION & ZERO-WASTE AUDIO RESCUE TESTS PASSED!');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(lockJobDir, { recursive: true, force: true });
    fs.rmSync(stockGateJobDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
