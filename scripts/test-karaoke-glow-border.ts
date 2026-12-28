import assert from 'node:assert/strict';
import { buildAssSubtitlesContent } from '../server/videoAssembly.ts';

// Regression: short #916 had the karaoke highlight cutting through caption text.
// The glow layer must use BorderStyle 3 (outline+box halo) like SceneHeadline,
// not BorderStyle 1, so it never draws a solid block over the glyphs.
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
  '3',
  `KaraokeGlow BorderStyle musi być 3, jest: ${fields[15]} (${glowLine})`,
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

console.log('Karaoke glow BorderStyle regression test passed: KaraokeGlow=3, KaraokeMain=1.');
