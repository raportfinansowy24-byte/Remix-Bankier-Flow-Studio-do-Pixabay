import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const bankier = readFileSync(new URL('../server/bankier.ts', import.meta.url), 'utf8');
const gemini = readFileSync(new URL('../server/gemini.ts', import.meta.url), 'utf8');
// /api/generate-script moved out of server.ts into server/generationRoutes.ts (monolith split).
const server = readFileSync(new URL('../server/generationRoutes.ts', import.meta.url), 'utf8');

assert.equal(/googleSearch|google_search/.test(bankier), false, 'Bankier news flow must not invoke Google Search Grounding');
assert.equal(/googleSearch|google_search/.test(gemini), false, 'Script generation must not invoke Google Search Grounding');
assert.match(bankier, /RSS-first: Gemini receives only facts already fetched from publisher feeds/);
assert.match(bankier, /HOLD: brak aktualnych artykułów ze źródeł RSS/);
assert.match(bankier, /HOLD: brak wyników w kanałach RSS/);
assert.match(server, /useSearchGrounding: false/);
assert.match(bankier, /const CACHE_TTL_MS = 10 \* 60 \* 1000/);

console.log('PASS: RSS-first source grounding, Search Grounding disabled, HOLD paths and 10-minute curation cache.');
