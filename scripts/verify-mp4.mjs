#!/usr/bin/env node
/**
 * Automatyczna weryfikacja wyrenderowanego pliku MP4 9:16 po renderze FFmpeg.
 *
 * Użycie:
 *   node scripts/verify-mp4.mjs <plik.mp4>
 *
 * Kody wyjścia:
 *   0 — PASS
 *   1 — FAIL (lista kodów błędów: invalid_resolution, missing_audio, black_frame, invalid_duration, ...)
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const REQUIRED_WIDTH = 1080;
const REQUIRED_HEIGHT = 1920;
const MIN_DURATION_SEC = 5;
const MAX_DURATION_SEC = 60;
const MIN_FRAME_BYTES = 10 * 1024;
const TMP_ROOT = '/tmp/qa-frames';

function fail(errors) {
  console.log('FAIL');
  const seen = new Set();
  for (const err of errors) {
    const key = `${err.code}:${err.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    console.log(`- ${err.code}: ${err.message}`);
  }
  process.exit(1);
}

function main() {
  const inputArg = process.argv[2];
  if (!inputArg) {
    fail([
      {
        code: 'invalid_args',
        message: 'Użycie: node scripts/verify-mp4.mjs <plik.mp4>',
      },
    ]);
  }

  const mp4Path = path.resolve(inputArg);
  if (!fs.existsSync(mp4Path)) {
    fail([
      {
        code: 'file_not_found',
        message: `Nie znaleziono pliku MP4: ${inputArg}`,
      },
    ]);
  }

  // 1. ffprobe technical inspection
  const probeRes = spawnSync(
    'ffprobe',
    ['-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', mp4Path],
    { encoding: 'utf8', timeout: 20_000 },
  );
  if (probeRes.error || probeRes.status !== 0) {
    fail([
      {
        code: 'probe_failed',
        message: `ffprobe nie mógł odczytać pliku: ${probeRes.error?.message || probeRes.stderr?.trim() || 'exit ' + probeRes.status}`,
      },
    ]);
  }

  let probe;
  try {
    probe = JSON.parse(probeRes.stdout || '{}');
  } catch (err) {
    fail([
      {
        code: 'probe_failed',
        message: `Nieprawidłowy JSON z ffprobe: ${err instanceof Error ? err.message : String(err)}`,
      },
    ]);
  }

  const errors = [];
  const streams = Array.isArray(probe.streams) ? probe.streams : [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');
  const durationSec = Number(probe.format?.duration ?? videoStream?.duration ?? 0);

  if (!videoStream || videoStream.width !== REQUIRED_WIDTH || videoStream.height !== REQUIRED_HEIGHT) {
    const actual = videoStream ? `${videoStream.width}x${videoStream.height}` : 'brak ścieżki wideo';
    errors.push({
      code: 'invalid_resolution',
      message: `Oczekiwano ${REQUIRED_WIDTH}x${REQUIRED_HEIGHT}, otrzymano ${actual}.`,
    });
  }

  if (!audioStream) {
    errors.push({
      code: 'missing_audio',
      message: 'Brak ścieżki audio w wyrenderowanym pliku MP4.',
    });
  }

  if (!Number.isFinite(durationSec) || durationSec <= MIN_DURATION_SEC || durationSec >= MAX_DURATION_SEC) {
    errors.push({
      code: 'invalid_duration',
      message: `Czas trwania ${Number.isFinite(durationSec) ? durationSec.toFixed(2) : 'NaN'}s poza zakresem (${MIN_DURATION_SEC}s < t < ${MAX_DURATION_SEC}s).`,
    });
  }

  // 2. Extract 3 QA frames (1s, 50%, duration - 1s) & run blackdetect
  const runDir = path.join(TMP_ROOT, `run-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(runDir, { recursive: true });
    if (videoStream && Number.isFinite(durationSec) && durationSec > 0) {
      const timestamps = [
        { label: 'start', sec: Math.min(1, Math.max(0, durationSec * 0.1)) },
        { label: 'middle', sec: Math.max(0, durationSec * 0.5) },
        { label: 'end', sec: Math.max(0, durationSec - 1) },
      ];

      for (const frame of timestamps) {
        const framePath = path.join(runDir, `frame-${frame.label}.png`);
        const extractRes = spawnSync(
          'ffmpeg',
          [
            '-y',
            '-hide_banner',
            '-loglevel',
            'error',
            '-ss',
            frame.sec.toFixed(3),
            '-i',
            mp4Path,
            '-frames:v',
            '1',
            framePath,
          ],
          { encoding: 'utf8', timeout: 20_000 },
        );
        if (extractRes.error || extractRes.status !== 0 || !fs.existsSync(framePath)) {
          errors.push({
            code: 'black_frame',
            message: `Nie udało się wyodrębnić klatki (${frame.label} @ ${frame.sec.toFixed(2)}s).`,
          });
          continue;
        }
        const sizeBytes = fs.statSync(framePath).size;
        if (sizeBytes <= MIN_FRAME_BYTES) {
          errors.push({
            code: 'black_frame',
            message: `Klatka ${frame.label} (${frame.sec.toFixed(2)}s) podejrzanie pusta/czarna (${sizeBytes} B <= ${MIN_FRAME_BYTES} B).`,
          });
        }
      }

      const blackRes = spawnSync(
        'ffmpeg',
        [
          '-hide_banner',
          '-i',
          mp4Path,
          '-vf',
          'blackdetect=d=0.4:pix_th=0.10',
          '-an',
          '-f',
          'null',
          '-',
        ],
        { encoding: 'utf8', timeout: 30_000 },
      );
      if (blackRes.stderr && /black_start:/i.test(blackRes.stderr)) {
        errors.push({
          code: 'black_frame',
          message: 'Filtr ffmpeg blackdetect wykrył czarny segment w gotowym MP4.',
        });
      }
    }
  } finally {
    fs.rmSync(runDir, { recursive: true, force: true });
    try {
      if (fs.existsSync(TMP_ROOT) && fs.readdirSync(TMP_ROOT).length === 0) {
        fs.rmdirSync(TMP_ROOT);
      }
    } catch {
      // ignore cleanup race when parallel runs finish together
    }
  }

  if (errors.length > 0) {
    fail(errors);
  }

  console.log('PASS');
  process.exit(0);
}

main();
