import {
  type NewsFactItem,
  type NewsFactNumericToken,
  type NewsItem,
  type NewsVerificationStatus,
} from '../src/types.ts';
import {
  extractCanonicalNumericTokens,
  getCanonicalTokensForFact,
  matchNumericTokenAgainstPool,
  normalizeClaimUnit,
  tokenKey,
} from '../src/utils/numericClaims.ts';

export { normalizeClaimUnit };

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

export interface SelectNewsFactIdsOptions {
  allowHeadlineHookOnly?: boolean;
}

export interface HookNewsAttributionResult {
  shouldPromoteToNews: boolean;
  factIds: string[];
}

export function extractNumericTokensFromText(rawText: string): NewsFactNumericToken[] {
  return extractCanonicalNumericTokens(rawText).map(({ value, unit, raw }) => ({
    value,
    unit,
    raw,
  }));
}

function normalizePolishForMatch(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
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
 * Numbers appearing ONLY in the article title (when summary/articleFacts already exist)
 * are stored as a dedicated `headline_hook_only` fact so only Scene 1 (`hook`) can cite them.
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
    const articleFactKeys = new Set(
      candidates.flatMap((claim) => extractCanonicalNumericTokens(claim).map((token) => tokenKey(token))),
    );
    for (const sentence of sentences) {
      const sentenceTokens = extractCanonicalNumericTokens(sentence);
      const addsUncoveredNumber = sentenceTokens.some(
        (token) => !articleFactKeys.has(tokenKey(token)),
      );
      if (addsUncoveredNumber) {
        pushClaim(sentence);
        for (const token of sentenceTokens) {
          articleFactKeys.add(tokenKey(token));
        }
      }
      if (candidates.length >= Math.max(4, (input.articleFacts || []).length + 4)) break;
    }
  }

  const titleOnly = candidates.length === 0;
  if (titleOnly) {
    pushClaim(input.articleTitle);
  }

  const facts: NewsFactItem[] = candidates.map((claim, idx) => ({
    fact_id: `nf-${idx + 1}`,
    claim,
    numeric_tokens: extractNumericTokensFromText(claim),
    source_name: sourceName,
    source_url: sourceUrl,
    publication_date: publicationDate,
    retrieved_at: retrievedAt,
    verification_status: verificationStatus,
  }));

  if (!titleOnly) {
    const cleanedTitle = sanitizeEditorialClaim(input.articleTitle || '');
    if (cleanedTitle.length >= 8 && !seenClaims.has(cleanedTitle.toLowerCase())) {
      const titleTokens = extractCanonicalNumericTokens(cleanedTitle);
      const coveredTokens = facts.flatMap((fact) => getCanonicalTokensForFact(fact));
      const addsUncoveredHeadlineNumber = titleTokens.some(
        (token) => matchNumericTokenAgainstPool(token, coveredTokens).status !== 'exact_match',
      );
      if (addsUncoveredHeadlineNumber) {
        facts.push({
          fact_id: 'nf-title-hook',
          claim: cleanedTitle,
          numeric_tokens: titleTokens.map(({ value, unit, raw }) => ({ value, unit, raw })),
          source_name: sourceName,
          source_url: sourceUrl,
          publication_date: publicationDate,
          retrieved_at: retrievedAt,
          verification_status: verificationStatus,
          scope: 'headline_hook_only',
        });
      }
    }
  }

  return facts;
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
 * Links a scene to matching source facts using canonical (value, unit) pairs.
 * Facts marked `headline_hook_only` are excluded unless `allowHeadlineHookOnly` is true.
 */
export function selectNewsFactIdsForText(
  text: string,
  facts: NewsFactItem[],
  fallbackFactIds: string[] = [],
  options: SelectNewsFactIdsOptions = {},
): string[] {
  const sceneTokens = extractCanonicalNumericTokens(text, { ignoreTrivialSingles: true });
  const allowHookOnly = Boolean(options.allowHeadlineHookOnly);
  const validFacts = facts.filter(
    (fact) =>
      Boolean(String(fact.fact_id || '').trim()) &&
      (allowHookOnly || fact.scope !== 'headline_hook_only'),
  );

  if (sceneTokens.length > 0) {
    const exactMatchingIds = validFacts
      .filter((fact) => {
        const factTokens = getCanonicalTokensForFact(fact);
        return sceneTokens.some(
          (sceneTok) => matchNumericTokenAgainstPool(sceneTok, factTokens).status === 'exact_match',
        );
      })
      .map((fact) => fact.fact_id);
    if (exactMatchingIds.length > 0) return Array.from(new Set(exactMatchingIds));
  }

  if (sceneTokens.length === 0) {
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

/**
 * Checks whether an opening Scene 1 (`hook`) tagged as `editorial` cites verified
 * canonical numeric tokens from `newsFacts` (including `headline_hook_only` facts).
 * If so, returns the matching `factIds` so the hook can be promoted to `dataOrigin: 'news'`.
 */
export function resolveHookNewsAttribution(params: {
  text: string;
  facts: NewsFactItem[];
  structuredOfferProvider?: string | null;
}): HookNewsAttributionResult {
  const { text, facts, structuredOfferProvider } = params;
  const hookTokens = extractCanonicalNumericTokens(text, { ignoreTrivialSingles: true });
  if (hookTokens.length === 0 || facts.length === 0) {
    return { shouldPromoteToNews: false, factIds: [] };
  }

  const providerNorm = normalizePolishForMatch(structuredOfferProvider || '');
  if (providerNorm.length >= 3) {
    const textNorm = normalizePolishForMatch(text);
    const factsTextNorm = normalizePolishForMatch(facts.map((f) => f.claim).join(' '));
    if (textNorm.includes(providerNorm) && !factsTextNorm.includes(providerNorm)) {
      return { shouldPromoteToNews: false, factIds: [] };
    }
  }

  const matchedIds = selectNewsFactIdsForText(text, facts, [], {
    allowHeadlineHookOnly: true,
  });
  if (matchedIds.length === 0) {
    return { shouldPromoteToNews: false, factIds: [] };
  }

  return { shouldPromoteToNews: true, factIds: matchedIds };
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

export function isValidHttpSourceUrl(raw?: string | null): boolean {
  const value = String(raw || '').trim();
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export interface EditorialSourceGroundingResult {
  ok: boolean;
  code?: 'MISSING_SOURCE' | 'INVALID_FACT_SOURCE' | 'MISSING_NUMERIC_DATA';
  reason?: string;
  numericTokenCount: number;
  verifiedFactCount: number;
}

/**
 * Enforces RSS-first grounding before calling Gemini script generation:
 * - Requires at least one verified fact with source_name, valid http(s) source_url, and timestamp.
 * - Requires at least one concrete numeric token in the source facts (unless a reproducible calculation is provided).
 * Stops production with a clear Polish reason instead of letting the LLM invent facts or numbers.
 */
export function validateEditorialSourceGrounding(params: {
  newsFacts: NewsFactItem[];
  hasValidCalculation?: boolean;
}): EditorialSourceGroundingResult {
  const facts = Array.isArray(params.newsFacts) ? params.newsFacts : [];
  if (facts.length === 0) {
    return {
      ok: false,
      code: 'MISSING_SOURCE',
      reason:
        'STOP: brak zweryfikowanych faktów ze źródła RSS/artykułu. Nie uruchamiam generowania scenariusza bez źródła.',
      numericTokenCount: 0,
      verifiedFactCount: 0,
    };
  }

  let numericTokenCount = 0;
  for (const fact of facts) {
    const hasClaim = typeof fact.claim === 'string' && fact.claim.trim().length >= 8;
    const hasSourceName = typeof fact.source_name === 'string' && fact.source_name.trim().length > 0;
    const hasValidUrl = isValidHttpSourceUrl(fact.source_url);
    const hasDate =
      Number.isFinite(Date.parse(fact.publication_date)) ||
      Number.isFinite(Date.parse(fact.retrieved_at));

    if (!hasClaim || !hasSourceName || !hasValidUrl || !hasDate) {
      return {
        ok: false,
        code: 'INVALID_FACT_SOURCE',
        reason: `STOP: fakt źródłowy „${fact.fact_id || 'bez ID'}” nie posiada kompletnych metadanych źródła (treść, nazwa wydawcy, poprawny adres URL http/https oraz data).`,
        numericTokenCount: 0,
        verifiedFactCount: 0,
      };
    }

    numericTokenCount += getCanonicalTokensForFact(fact).length;
  }

  if (numericTokenCount === 0 && !params.hasValidCalculation) {
    return {
      ok: false,
      code: 'MISSING_NUMERIC_DATA',
      reason:
        'STOP: w źródłowym artykule brakuje konkretnych danych liczbowych. Nie pozwalam modelowi wymyślać liczb — wybierz temat z danymi liczbowymi lub uzupełnij potwierdzone źródło.',
      numericTokenCount: 0,
      verifiedFactCount: facts.length,
    };
  }

  return {
    ok: true,
    numericTokenCount,
    verifiedFactCount: facts.length,
  };
}

