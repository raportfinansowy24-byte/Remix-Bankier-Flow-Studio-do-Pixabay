import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const assetsDir = path.resolve('dist/assets');
const maxBytes = 500 * 1024;

const files = (await readdir(assetsDir))
  .filter((file) => file.endsWith('.js'))
  .sort();

if (files.length === 0) {
  console.error(`No JavaScript assets found in ${assetsDir}`);
  process.exit(1);
}

const results = await Promise.all(
  files.map(async (file) => {
    const bytes = (await stat(path.join(assetsDir, file))).size;
    return {
      file,
      bytes,
      kib: bytes / 1024,
      exceeds: bytes > maxBytes,
    };
  }),
);

results.sort((a, b) => b.bytes - a.bytes);

console.log('Bundle size report');
console.log('==================');
for (const result of results) {
  const status = result.exceeds ? 'FAIL' : ' OK ';
  console.log(`${status} ${result.kib.toFixed(1).padStart(8)} KiB  ${result.file}`);
}

const oversized = results.filter((result) => result.exceeds);
const largest = results[0];

if (process.env.GITHUB_STEP_SUMMARY) {
  const summary = [
    '## Bundle size',
    '',
    `Limit: **${(maxBytes / 1024).toFixed(0)} KiB per JavaScript chunk**`,
    '',
    '| Status | Size | File |',
    '|:--:|--:|---|',
    ...results.map(
      (result) =>
        `| ${result.exceeds ? 'FAIL' : 'OK'} | ${result.kib.toFixed(1)} KiB | \`${result.file}\` |`,
    ),
    '',
    oversized.length === 0
      ? `Result: **passed**. Largest chunk: ${largest.kib.toFixed(1)} KiB.`
      : `Result: **failed**. ${oversized.length} chunk(s) exceed the limit.`,
    '',
  ].join('\n');

  await import('node:fs/promises').then(({ appendFile }) =>
    appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`),
  );
}

if (oversized.length > 0) {
  console.error(`\nBundle size check failed: ${oversized.length} chunk(s) exceed 500 KiB.`);
  process.exit(1);
}

console.log(`\nBundle size check passed. Largest chunk: ${largest.kib.toFixed(1)} KiB.`);
