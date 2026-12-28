import assert from 'node:assert/strict';
import { buildAssSubtitlesContent } from '../server/videoAssembly.ts';

// KaraokeGlow must stay BorderStyle 1. An earlier "fix" to BorderStyle 3 (inspired
// by the old repo) was reverted after an FFmpeg/libass render proved that
// BorderStyle 3 paints a filled rectangle behind the glyphs — a solid red block
// over the active word (Codex review, PR #23). The original #916 defect is not
// caused by BorderStyle 1; this test locks the render-verified value in place.
const ass = buildAssSubtitlesContent({
  timings: [
    {
      clipIndex: 0,
      startSec: 0,
      endSec: 2.2,
      speechStartSec: 0.1,
      speechEndSec: 2.1,
      karaokeText: 'LIMIT SKŁADEK ZUS WZROŚNIE',
      headlineText: 'SKŁADKI ZUS 2027',
      sourceLabel: 'Źródło: Bankier.pl / dane ZUS',
    },
  ],
  burnCaptions: true,
});

const glowLine = ass
  .split('\n')
  .find((line) => line.startsWith('Style: KaraokeGlow,'));
assert.ok(glowLine, 'Brak linii stylu KaraokeGlow w ASS');

const fields = glowLine.replace(/^Style: /, '').split(',');
// ASS V4+ Format: ... BorderStyle is field index 15 (0-based after Name).
assert.equal(
  fields[15],
  '1',
  `KaraokeGlow BorderStyle musi być 1 (render-verified), jest: ${fields[15]} (${glowLine})`,
);

const mainLine = ass
  .split('\n')
  .find((line) => line.startsWith('Style: KaraokeMain,'));
assert.ok(mainLine, 'Brak linii stylu KaraokeMain w ASS');
assert.equal(
  mainLine.replace(/^Style: /, '').split(',')[15],
  '1',
  'KaraokeMain BorderStyle zostaje 1 (główna warstwa tekstu bez zmian)',
);

console.log('Karaoke glow BorderStyle regression test passed: KaraokeGlow=1, KaraokeMain=1 (render-verified).');
