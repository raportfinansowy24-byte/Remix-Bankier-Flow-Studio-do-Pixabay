import { type NewsFactItem, type NewsFactNumericToken } from '../types.ts';
import { normalizeVoiceoverForKaraokeDisplay } from './scriptQa.ts';

export interface CanonicalNumericToken extends NewsFactNumericToken {
  hasExplicitUnit: boolean;
}

export interface ExtractNumericTokensOptions {
  /** When true, skips bare trivial integers (-1, 0, 1) and structural labels like "krok 2" or "nr 1". */
  ignoreTrivialSingles?: boolean;
}

export type NumericTokenMatchStatus = 'exact_match' | 'unit_mismatch' | 'not_found';

export interface NumericTokenMatchResult {
  status: NumericTokenMatchStatus;
  expectedUnits: string[];
}

export const NUMERIC_VALUE_TOLERANCE = 0.021;

const SCALE_UNIT_PATTERN =
  'tys\\.?|tyś\\.?|tysi[ąa]c(?:e|y|a)?|mln\\.?|milion(?:y|ów|ow|a)?|mld\\.?|miliard(?:y|ów|ow|a)?';

const BASE_UNIT_PATTERN =
  '%|p\\.?p\\.?|pkt\\.?|punkt(?:y|ów|ow|a)?(?:\\s*proc\\.?)?|proc\\.?|procent(?:a|y|ów|ow|ach)?|złot(?:y|ych|e|ego|ym|ymi)|zlot(?:y|ych|e|ego|ym|ymi)|zł|zl|pln|euro|eur|dolar(?:y|ów|ow|a)?|usd|frank(?:i|ów|ow|a)?|chf|funt(?:y|ów|ow|a)?|gbp|lat(?:a|ach)?|rok(?:u|iem)?|r\\.|mies\\.|miesi(?:ąc|ące|ęcy|ąca|ac|ace|ecy|aca)|msc|dni|dzie[ńn]|dnia';

// Matches:
// 1. signed/unsigned number with proper space-grouped thousands ("100 000", "2,5", "1 200 500,50", "-0,5")
// 2. optional Polish scale word ("tys.", "tysięcy", "mln", "milionów", "mld", "miliarda")
// 3. optional currency or metric unit ("zł", "PLN", "złotych", "EUR", "euro", "%", "p.p.", "lat", "mies.", "r.")
// Requires at least either a scale word or a base unit.
const NUMBER_CORE =
  '((?:(?<=^|[\\s(\\[„"\'—–,;:])-)?\\d+(?:[\\s\\u00A0]\\d{3})*(?:[.,]\\d+)?)';

const COMPOUND_NUMERIC_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])${NUMBER_CORE}(?:\\s*(${SCALE_UNIT_PATTERN})(?![\\p{L}\\p{N}]))?(?:\\s*(${BASE_UNIT_PATTERN})(?![\\p{L}\\p{N}]))?(?=$|[^\\p{L}\\p{N}])`,
  'giu',
);

const STANDALONE_NUM_RE = new RegExp(
  `(?<![\\p{L}\\p{N}])${NUMBER_CORE}(?=$|[^\\p{L}\\p{N}])`,
  'gu',
);

function roundNumericValue(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export function parsePolishNumberString(rawNum: string): number | null {
  const cleaned = String(rawNum || '').replace(/[\s\u00A0]/g, '').replace(',', '.');
  if (!cleaned) return null;
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

export function resolveScaleMultiplier(rawScale?: string | null): number {
  const lower = String(rawScale || '').trim().toLowerCase();
  if (!lower) return 1;
  if (lower.startsWith('tys') || lower.startsWith('tyś')) return 1_000;
  if (lower.startsWith('mln') || lower.startsWith('milion')) return 1_000_000;
  if (lower.startsWith('mld') || lower.startsWith('miliard')) return 1_000_000_000;
  return 1;
}

export function normalizeClaimUnit(rawUnit: string, value?: number): string {
  const lower = String(rawUnit || '').trim().toLowerCase();
  if (!lower) return '';
  if (lower === '%' || lower.startsWith('proc')) return '%';
  if (lower.startsWith('p.p') || lower === 'pp' || lower.startsWith('pkt') || lower.includes('punkt')) {
    return 'p.p.';
  }
  if (lower === 'zł' || lower === 'zl' || lower === 'pln' || lower.startsWith('złot') || lower.startsWith('zlot')) {
    return 'zł';
  }
  if (lower === 'eur' || lower === 'euro') return 'EUR';
  if (lower === 'usd' || lower.startsWith('dolar')) return 'USD';
  if (lower === 'chf' || lower.startsWith('frank')) return 'CHF';
  if (lower === 'gbp' || lower.startsWith('funt')) return 'GBP';
  if (lower === 'rrso') return '%';
  if (lower === 'r.' || lower.startsWith('rok')) {
    if (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= 1900 &&
      value <= 2100
    ) {
      return 'rok';
    }
    return 'lata';
  }
  if (lower.startsWith('lat')) return 'lata';
  if (lower.startsWith('mies') || lower === 'msc') return 'mies.';
  if (lower === 'dni' || lower.startsWith('dzie') || lower === 'dnia') return 'dni';
  if (lower.startsWith('tys') || lower.startsWith('tyś')) return 'tys.';
  if (lower.startsWith('mln') || lower.startsWith('milion')) return 'mln';
  if (lower.startsWith('mld') || lower.startsWith('miliard')) return 'mld';
  return lower;
}

function isLegacyScaleUnit(unit: string): boolean {
  const lower = String(unit || '').trim().toLowerCase();
  return (
    lower.startsWith('tys') ||
    lower.startsWith('tyś') ||
    lower.startsWith('mln') ||
    lower.startsWith('milion') ||
    lower.startsWith('mld') ||
    lower.startsWith('miliard')
  );
}

/**
 * Converts a raw or previously stored NewsFactNumericToken to canonical (value, unit).
 * E.g. { value: 100, unit: 'tys.', raw: '100 tys.' } -> { value: 100000, unit: '', hasExplicitUnit: false }.
 */
export function normalizeStoredNumericToken(token: NewsFactNumericToken): CanonicalNumericToken | null {
  if (!token || typeof token.value !== 'number' || !Number.isFinite(token.value)) return null;
  if (isLegacyScaleUnit(token.unit)) {
    const scale = resolveScaleMultiplier(token.unit);
    return {
      value: roundNumericValue(token.value * scale),
      unit: '',
      raw: token.raw,
      hasExplicitUnit: false,
    };
  }
  const unit = normalizeClaimUnit(token.unit, token.value);
  return {
    value: roundNumericValue(token.value),
    unit,
    raw: token.raw,
    hasExplicitUnit: Boolean(unit),
  };
}

/**
 * Extracts canonical numeric tokens from Polish financial text.
 * Compound scale+currency phrases like "100 tys. zł", "100 000 zł",
 * "sto tysięcy złotych", "2,5 mln zł", "1,2 mld euro" all resolve to unified
 * canonical pairs: (100000, "zł"), (2500000, "zł"), (1200000000, "EUR").
 */
export function extractCanonicalNumericTokens(
  rawText: string,
  options: ExtractNumericTokensOptions = {},
): CanonicalNumericToken[] {
  const normalized = normalizeVoiceoverForKaraokeDisplay(rawText);
  if (!normalized) return [];

  const tokens: CanonicalNumericToken[] = [];
  const matchedValuesWithUnits = new Set<number>();
  const matchedScaledValues = new Set<number>();
  const seenKeys = new Set<string>();

  const maskedForStandalone = normalized.replace(
    COMPOUND_NUMERIC_RE,
    (fullMatch, rawNum: string, rawScale?: string, rawUnit?: string) => {
      if (!rawScale && !rawUnit) return fullMatch;
      const baseVal = parsePolishNumberString(rawNum || '');
      if (baseVal === null) return fullMatch;

      const scale = resolveScaleMultiplier(rawScale);
      const canonicalValue = roundNumericValue(baseVal * scale);
      const unit = rawUnit ? normalizeClaimUnit(rawUnit, canonicalValue) : '';
      const hasExplicitUnit = Boolean(unit);

      if (hasExplicitUnit) matchedValuesWithUnits.add(canonicalValue);
      if (scale > 1) matchedScaledValues.add(canonicalValue);

      const key = `${canonicalValue}|${unit}`;
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        tokens.push({
          value: canonicalValue,
          unit,
          raw: fullMatch.replace(/\u00A0/g, ' ').trim(),
          hasExplicitUnit,
        });
      }
      return ' '.repeat(fullMatch.length);
    },
  );

  for (const m of maskedForStandalone.matchAll(STANDALONE_NUM_RE)) {
    const raw = (m[1] || '').replace(/\u00A0/g, ' ').trim();
    const val = parsePolishNumberString(raw);
    if (val === null) continue;
    const canonicalValue = roundNumericValue(val);
    if (matchedValuesWithUnits.has(canonicalValue) || matchedScaledValues.has(canonicalValue)) {
      continue;
    }

    const hasDecimal = /[.,]/.test(raw);
    const isLikelyYear =
      Number.isInteger(canonicalValue) && canonicalValue >= 1990 && canonicalValue <= 2040;

    if (options.ignoreTrivialSingles) {
      if (!hasDecimal && !isLikelyYear && Math.abs(canonicalValue) <= 1) continue;
      const matchIndex = m.index ?? 0;
      const prefix = maskedForStandalone
        .slice(Math.max(0, matchIndex - 14), matchIndex)
        .toLowerCase();
      if (/(?:krok|punkt|nr|numer|etap|scena)\s*$/i.test(prefix)) continue;
    }

    const unit = isLikelyYear ? 'rok' : '';
    const key = `${canonicalValue}|${unit}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    tokens.push({
      value: canonicalValue,
      unit,
      raw,
      hasExplicitUnit: false,
    });
  }

  return tokens;
}

/**
 * Returns canonical tokens for a NewsFactItem, preferring compound extraction from
 * `fact.claim` so legacy stored tokens (e.g. `{ value: 100, unit: 'tys.' }`) never
 * override or loosen unit checking for the full claim text (e.g. `100 tys. zł`).
 */
export function getCanonicalTokensForFact(fact: NewsFactItem): CanonicalNumericToken[] {
  const fromClaim = extractCanonicalNumericTokens(fact.claim);
  const result: CanonicalNumericToken[] = [...fromClaim];
  const seenKeys = new Set(fromClaim.map((t) => `${t.value}|${t.unit}`));
  const valuesWithExplicitUnit = new Set(
    fromClaim.filter((t) => t.hasExplicitUnit).map((t) => t.value),
  );

  for (const stored of fact.numeric_tokens || []) {
    const normalized = normalizeStoredNumericToken(stored);
    if (!normalized) continue;
    if (!normalized.hasExplicitUnit && valuesWithExplicitUnit.has(normalized.value)) {
      continue;
    }
    const key = `${normalized.value}|${normalized.unit}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (normalized.hasExplicitUnit) {
      valuesWithExplicitUnit.add(normalized.value);
    }
    result.push(normalized);
  }

  return result;
}

export function tokensValueMatch(a: number, b: number, tolerance = NUMERIC_VALUE_TOLERANCE): boolean {
  return Math.abs(a - b) <= tolerance;
}

/**
 * Matches a candidate token against an allowed pool by canonical (value, unit).
 * Reports `unit_mismatch` when the numeric value exists in the pool but all
 * matching entries carry a different explicit unit (e.g. `zł` vs `EUR`, `p.p.` vs `%`).
 */
export function matchNumericTokenAgainstPool(
  candidate: CanonicalNumericToken,
  pool: CanonicalNumericToken[],
  tolerance = NUMERIC_VALUE_TOLERANCE,
): NumericTokenMatchResult {
  const valueMatches = pool.filter((entry) => tokensValueMatch(entry.value, candidate.value, tolerance));
  if (valueMatches.length === 0) {
    return { status: 'not_found', expectedUnits: [] };
  }

  if (!candidate.unit) {
    return { status: 'exact_match', expectedUnits: [] };
  }

  const compatible = valueMatches.some(
    (entry) => !entry.unit || entry.unit === candidate.unit,
  );
  if (compatible) {
    return { status: 'exact_match', expectedUnits: [] };
  }

  const expectedUnits = Array.from(
    new Set(valueMatches.map((entry) => entry.unit).filter(Boolean)),
  );
  return { status: 'unit_mismatch', expectedUnits };
}

export function tokenKey(token: Pick<NewsFactNumericToken, 'value' | 'unit'>): string {
  return `${roundNumericValue(token.value)}|${token.unit || ''}`;
}
