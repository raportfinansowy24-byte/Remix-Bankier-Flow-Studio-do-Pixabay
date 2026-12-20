import {
  type NewsFactItem,
  type NewsFactNumericToken,
  type NewsItem,
  type NewsVerificationStatus,
} from '../src/types.ts';
import { normalizeVoiceoverForKaraokeDisplay } from '../src/utils/scriptQa.ts';

export interface ExtractEditorialFactsInput {
  articleTitle: string;
  articleUrl?: string;
  sourceName?: string;
  publicationDate?: string;
  retrievedAt?: string;
  articleFacts?: string[];
  summary?: string;
  contentStatus?: NewsItem['contentStatus'];
  source?: NewsItem['source'];
}

const NUMERIC_WITH_UNIT_REGEX =
  /(\d+(?:[.,\s\u00A0]\d+)*)\s*(%|p\.p\.|pkt|punkt(?:ów|y)?\s*proc\.?|zł|pln|eur|usd|chf|tys\.|mln|mld|lat(?:a)?|mies\.|miesi(?:ąc|ące|ęcy)|r\.)/gi;

const STANDALONE_YEAR_OR_NUMBER_REGEX = /\b((?:19|20)\d{2}|\d+(?:[.,]\d+)?)\b/g;

function normalizeNumericValue(rawNum: string): number | null {
  const cleaned = rawNum.replace(/[\s\u00A0]/g, '').replace(',', '.');
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

export function normalizeClaimUnit(rawUnit: string): string {
  const lower = String(rawUnit || '').trim().toLowerCase();
  if (!lower) return '';
  if (lower === '%' || lower.startsWith('proc')) return '%';
  if (lower.startsWith('p.p') || lower.includes('punkt')) return 'p.p.';
  if (lower === 'zł' || lower === 'pln') return 'zł';
  if (lower === 'eur') return 'EUR';
  if (lower === 'usd') return 'USD';
  if (lower === 'chf') return 'CHF';
  if (lower.startsWith('tys')) return 'tys.';
  if (lower === 'mln') return 'mln';
  if (lower === 'mld') return 'mld';
  if (lower.startsWith('lat') || lower === 'r.') return 'lata';
  if (lower.startsWith('mies')) return 'mies.';
  return lower;
}

export function extractNumericTokensFromText(rawText: string): NewsFactNumericToken[] {
  const normalizedText = normalizeVoiceoverForKaraokeDisplay(rawText);
  const tokens: NewsFactNumericToken[] = [];
  const seen = new Set<string>();

  const maskedForStandalone = normalizedText.replace(
    NUMERIC_WITH_UNIT_REGEX,
    (fullMatch, rawNum: string, rawUnit: string) => {
      const value = normalizeNumericValue(rawNum || '');
      const unit = normalizeClaimUnit(rawUnit || '');
      if (value === null) return fullMatch;
      const key = `${value}|${unit}`;
      if (!seen.has(key)) {
        seen.add(key);
        tokens.push({ value, unit, raw: fullMatch.trim() });
      }
      return ' '.repeat(fullMatch.length);
    },
  );

  for (const match of maskedForStandalone.matchAll(STANDALONE_YEAR_OR_NUMBER_REGEX)) {
    const raw = match[1] || '';
    const value = normalizeNumericValue(raw);
    if (value === null) continue;
    // Skip if already represented at this value with an explicit unit
    const alreadyWithUnit = tokens.some((t) => t.value === value && t.unit !== '');
    if (alreadyWithUnit) continue;
    const isYear = Number.isInteger(value) && value >= 1990 && value <= 2040;
    const unit = isYear ? 'rok' : '';
    const key = `${value}|${unit}`;
    if (!seen.has(key)) {
      seen.add(key);
      tokens.push({ value, unit, raw });
    }
  }

  return tokens;
}

function inferVerificationStatus(input: ExtractEditorialFactsInput): NewsVerificationStatus {
  if (input.source === 'manual') return 'manual_input';
  if (input.contentStatus === 'ai-enriched') return 'ai_enriched_unverified';
  return 'verified_source';
}

function resolveSourceName(input: ExtractEditorialFactsInput): string {
  const explicit = String(input.sourceName || '').trim();
  if (explicit) return explicit;
  const url = String(input.articleUrl || '').trim();
  if (url) {
    try {
      const host = new URL(url).hostname.replace(/^www\./i, '');
      if (host.includes('bankier.pl')) return 'Bankier.pl';
      if (host) return host;
    } catch {
      // ignore invalid URL and fall back
    }
  }
  return input.source === 'bankier-rss' ? 'Bankier.pl' : 'Źródło redakcyjne';
}

function normalizeIsoTimestamp(raw: string | undefined, fallbackIso: string): string {
  const candidate = String(raw || '').trim();
  if (!candidate) return fallbackIso;
  const ms = Date.parse(candidate);
  if (!Number.isFinite(ms)) return fallbackIso;
  return new Date(ms).toISOString();
}

function sanitizeEditorialClaim(raw: string): string {
  return String(raw || '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Extracts strictly editorial NewsFactItem[] without ever reading or mixing offer data.
 */
export function buildStructuredNewsFacts(
  input: ExtractEditorialFactsInput,
): NewsFactItem[] {
  const retrievedAt = normalizeIsoTimestamp(input.retrievedAt, new Date().toISOString());
  const publicationDate = normalizeIsoTimestamp(input.publicationDate, retrievedAt);
  const sourceName = resolveSourceName(input);
  const sourceUrl = String(input.articleUrl || '').trim();
  const verificationStatus = inferVerificationStatus(input);

  const candidates: string[] = [];
  const seenClaims = new Set<string>();

  const pushClaim = (raw: string | undefined) => {
    const cleaned = sanitizeEditorialClaim(raw || '');
    if (!cleaned || cleaned.length < 8) return;
    const dedupKey = cleaned.toLowerCase();
    if (seenClaims.has(dedupKey)) return;
    seenClaims.add(dedupKey);
    candidates.push(cleaned);
  };

  for (const fact of input.articleFacts || []) {
    pushClaim(fact);
  }

  if (input.summary) {
    const sentences = String(input.summary)
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 12);
    const articleFactNumbers = new Set(
      candidates.flatMap((claim) => extractNumericTokensFromText(claim).map((token) => `${token.value}|${token.unit}`)),
    );
    for (const sentence of sentences) {
      const sentenceTokens = extractNumericTokensFromText(sentence);
      const addsUncoveredNumber = sentenceTokens.some(
        (token) => !articleFactNumbers.has(`${token.value}|${token.unit}`),
      );
      if (addsUncoveredNumber) {
        pushClaim(sentence);
        for (const token of sentenceTokens) {
          articleFactNumbers.add(`${token.value}|${token.unit}`);
        }
      }
      if (candidates.length >= Math.max(4, (input.articleFacts || []).length + 4)) break;
    }
  }

  if (candidates.length === 0) {
    pushClaim(input.articleTitle);
  }

  return candidates.map((claim, idx) => ({
    fact_id: `nf-${idx + 1}`,
    claim,
    numeric_tokens: extractNumericTokensFromText(claim),
    source_name: sourceName,
    source_url: sourceUrl,
    publication_date: publicationDate,
    retrieved_at: retrievedAt,
    verification_status: verificationStatus,
  }));
}

const FACT_MATCH_STOP_WORDS = new Set([
  'aby', 'albo', 'ale', 'ani', 'bo', 'by', 'byc', 'czy', 'dla', 'do', 'gdy', 'i', 'ich',
  'ile', 'jak', 'jest', 'juz', 'lub', 'ma', 'moga', 'moze', 'na', 'nad', 'nie', 'oraz',
  'od', 'oraz', 'po', 'pod', 'przed', 'przez', 'przy', 'się', 'sie', 'sa', 'ta', 'tak',
  'te', 'ten', 'to', 'tu', 'w', 'we', 'z', 'za', 'ze', 'ze', 'zmiana', 'zmiany', 'nowy',
  'nowa', 'nowe', 'osoba', 'osoby', 'rok', 'roku', 'lat', 'lata', 'kwota', 'kwoty', 'proc',
  'procent', 'zloty', 'zl', 'pln',
]);

function factMatchTerms(text: string): Set<string> {
  return new Set(
    String(text || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLocaleLowerCase('pl-PL')
      .replace(/[^a-z0-9]+/g, ' ')
      .split(/\s+/)
      .filter((term) => term.length >= 4 && !FACT_MATCH_STOP_WORDS.has(term)),
  );
}

/**
 * Links a scene to matching source facts. Numeric claims require a matching
 * source value; non-numeric claims use conservative keyword overlap before a
 * caller-provided, already-valid fallback ID is retained.
 */
export function selectNewsFactIdsForText(
  text: string,
  facts: NewsFactItem[],
  fallbackFactIds: string[] = [],
): string[] {
  const values = extractNumericTokensFromText(text).map((token) => token.value);
  const validFacts = facts.filter((fact) => Boolean(String(fact.fact_id || '').trim()));
  const matchingIds = validFacts
    .filter((fact) =>
      values.some((value) =>
        (fact.numeric_tokens || []).some((token) => Math.abs(token.value - value) <= 0.021),
      ),
    )
    .map((fact) => fact.fact_id);
  if (matchingIds.length > 0) return Array.from(new Set(matchingIds));

  if (values.length === 0) {
    const sceneTerms = factMatchTerms(text);
    if (sceneTerms.size > 0) {
      const scored = validFacts.map((fact) => {
        const factTerms = factMatchTerms(fact.claim);
        const overlap = [...sceneTerms].filter((term) => factTerms.has(term));
        return { fact, score: overlap.length, overlap };
      });
      const bestScore = Math.max(0, ...scored.map((entry) => entry.score));
      if (bestScore >= 2) {
        return scored.filter((entry) => entry.score === bestScore).map((entry) => entry.fact.fact_id);
      }
      if (bestScore === 1) {
        const best = scored.filter((entry) => entry.score === bestScore);
        const matchedTerm = best[0]?.overlap[0];
        const termFrequency = validFacts.filter((fact) => factMatchTerms(fact.claim).has(matchedTerm || '')).length;
        if (best.length === 1 && termFrequency === 1) return [best[0].fact.fact_id];
      }
    }
  }

  const validIds = new Set(validFacts.map((fact) => fact.fact_id));
  return Array.from(new Set(fallbackFactIds.filter((id) => validIds.has(id))));
}

export function buildStructuredNewsFactsFromNewsItem(
  item: NewsItem,
  retrievedAt?: string,
): NewsFactItem[] {
  return buildStructuredNewsFacts({
    articleTitle: item.title,
    articleUrl: item.link,
    sourceName: item.publisherName || (item.source === 'bankier-rss' ? 'Bankier.pl' : undefined),
    publicationDate: item.publishedAt,
    retrievedAt,
    articleFacts: item.articleFacts,
    summary: item.summary,
    contentStatus: item.contentStatus,
    source: item.source,
  });
}
