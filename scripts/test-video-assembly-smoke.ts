import { execFile } from 'node:child_process';
import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const root = process.cwd();
const workDir = path.join(root, 'data', '.video-assembly-smoke');
const inputPath = path.join(workDir, 'input.mp4');
const assPath = path.join(workDir, 'captions.ass');
const outputPath = path.join(workDir, 'output.mp4');
const fontsDir = path.join(root, 'public', 'fonts');
const fontPath = path.join(fontsDir, 'Montserrat-Black.ttf');

const ass = `[Script Info]\nScriptType: v4.00+\nPlayResX: 360\nPlayResY: 640\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Karaoke,Montserrat,28,&H00FFFFFF,&H00FFFFFF,&H00101010,&H00000000,-1,0,0,0,100,100,0,0,1,3,1,5,16,16,80,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\nDialogue: 0,0:00:00.00,0:00:01.80,Karaoke,,0,0,0,,{\\k45}Font {\\k45}smoke {\\k45}test\\N{\\k45}FFmpeg ASS\n`;

async function run(command: string, args: string[]) {
  return execFileAsync(command, args, { maxBuffer: 8 * 1024 * 1024 });
}

async function main() {
  await access(fontPath);
  await rm(workDir, { recursive: true, force: true });
  await mkdir(workDir, { recursive: true });
  await writeFile(assPath, ass, 'utf8');

  await run('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'color=c=0x182230:s=360x640:r=30:d=1.8',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1.8',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', inputPath,
  ]);

  const escapedAss = assPath.replaceAll('\\', '/').replaceAll(':', '\\:');
  const escapedFonts = fontsDir.replaceAll('\\', '/').replaceAll(':', '\\:');
  await run('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error', '-i', inputPath,
    '-vf', `ass='${escapedAss}':fontsdir='${escapedFonts}'`,
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23',
    '-c:a', 'aac', '-movflags', '+faststart', outputPath,
  ]);

  const { stdout } = await run('ffprobe', [
    '-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', outputPath,
  ]);
  const probe = JSON.parse(stdout) as { format?: { duration?: string }; streams?: Array<{ codec_type?: string; width?: number; height?: number }> };
  const streams = probe.streams ?? [];
  const video = streams.find((stream) => stream.codec_type === 'video');
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  const duration = Number(probe.format?.duration ?? 0);
  if (!video || !audio || video.width !== 360 || video.height !== 640 || duration < 1.5) {
    throw new Error(`Nieprawidłowy wynik smoke renderu: ${JSON.stringify({ video, audio, duration })}`);
  }

  await rm(workDir, { recursive: true, force: true });
  console.log('Video assembly FFmpeg/ASS smoke test passed: bundled font, H.264, AAC, 360x640.');
}

main().catch(async (error) => {
  await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
