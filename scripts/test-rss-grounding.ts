import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Google Search has been removed entirely (user decision): no googleSearch
// tool calls, no search diagnostic scope, no useSearchGrounding flag.
// Facts come only from publisher RSS/article fetches.
const bankier = readFileSync(new URL('../server/bankier.ts', import.meta.url), 'utf8');
const gemini = readFileSync(new URL('../server/gemini.ts', import.meta.url), 'utf8');
const diagnostics = readFileSync(new URL('../server/geminiDiagnostics.ts', import.meta.url), 'utf8');
const media = readFileSync(new URL('../server/media.ts', import.meta.url), 'utf8');
const types = readFileSync(new URL('../src/types.ts', import.meta.url), 'utf8');

const forbidden = /googleSearch|google_search|useSearchGrounding|Search Grounding|grounding_access_denied/;
assert.equal(forbidden.test(bankier), false, 'Bankier news flow must not reference Google Search');
assert.equal(forbidden.test(gemini), false, 'Script generation must not reference Google Search');
assert.equal(forbidden.test(diagnostics), false, 'Diagnostics must not reference Google Search');
assert.equal(forbidden.test(media), false, 'Media discovery must not reference Google Search');
assert.equal(forbidden.test(types), false, 'Shared types must not reference Google Search');
assert.match(bankier, /RSS-first: Gemini receives only facts already fetched from publisher feeds/);
assert.match(bankier, /HOLD: brak aktualnych artykułów ze źródeł RSS/);
assert.match(bankier, /HOLD: brak wyników w kanałach RSS/);
assert.match(bankier, /const CACHE_TTL_MS = 10 \* 60 \* 1000/);

console.log('PASS: RSS-first source grounding, Google Search fully removed, HOLD paths and 10-minute curation cache.');
