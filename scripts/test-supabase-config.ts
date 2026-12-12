import { normalizeSupabaseUrl } from '../server/supabase.ts';

const cases: Array<[string, string]> = [
  ['https://example.supabase.co', 'https://example.supabase.co'],
  [' https://example.supabase.co/ ', 'https://example.supabase.co'],
  ['https://example.supabase.co/rest/v1/', 'https://example.supabase.co'],
  ['https://example.supabase.co/rest/v1', 'https://example.supabase.co'],
];

for (const [input, expected] of cases) {
  const actual = normalizeSupabaseUrl(input);
  if (actual !== expected) {
    throw new Error(`Nieprawidłowa normalizacja: ${JSON.stringify({ input, actual, expected })}`);
  }
}

console.log(`Supabase URL normalization test passed (${cases.length}/${cases.length}).`);
