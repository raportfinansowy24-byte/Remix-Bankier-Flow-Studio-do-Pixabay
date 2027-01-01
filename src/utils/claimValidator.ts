import {
  type ClaimValidationIssue,
  type ClaimValidationReport,
  type CtaDecisionMode,
  type EditorialSceneRole,
  type FinancialCalculation,
  type GeneratedScript,
  type NewsFactItem,
  type SceneDataOrigin,
  type StockSceneClip,
  type StockSceneRole,
  type StructuredOfferSnapshot,
} from '../types.ts';
import { reproduceCalculation } from './financialCalculatorMath.ts';
import {
  type CanonicalNumericToken,
  extractCanonicalNumericTokens,
  getCanonicalTokensForFact,
  matchNumericTokenAgainstPool,
  normalizeClaimUnit,
} from './numericClaims.ts';

export interface ClaimValidationOptions {
  nowIso?: string;
  requireAffiliateDisclosure?: boolean;
}

const EDITORIAL_TO_LEGACY_ROLE_MAP: Record<EditorialSceneRole, StockSceneRole> = {
  hook: 'hook',
  news_fact: 'fact',
  viewer_impact: 'context',
  market_example: 'proof',
  conditions: 'context',
  payoff: 'proof',
  cta: 'payoff_cta',
};

export function mapEditorialRoleToLegacyRole(sceneRole: EditorialSceneRole): StockSceneRole {
  return EDITORIAL_TO_LEGACY_ROLE_MAP[sceneRole] || 'context';
}

export function inferEditorialRoleFromLegacyRole(
  clip: Pick<StockSceneClip, 'role' | 'sceneRole' | 'dataOrigin' | 'index'>,
  totalClips: number,
): EditorialSceneRole {
  if (clip.sceneRole) return clip.sceneRole;
  if (clip.role === 'hook' || clip.index === 1) return 'hook';
  if (clip.role === 'fact') return 'news_fact';
  if (clip.role === 'payoff_cta' || clip.index === totalClips) return 'cta';
  if (clip.role === 'proof') {
    if (clip.dataOrigin === 'offer') return 'market_example';
    return 'payoff';
  }
  if (clip.dataOrigin === 'offer') return 'conditions';
  return 'viewer_impact';
}

function normalizePolish(text: string): string {
  return String(text || '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractNumericTokensFromNarration(rawText: string): CanonicalNumericToken[] {
  return extractCanonicalNumericTokens(rawText, { ignoreTrivialSingles: true });
}

function dedupeTokens(tokens: CanonicalNumericToken[]): CanonicalNumericToken[] {
  const result: CanonicalNumericToken[] = [];
  const seen = new Set<string>();
  for (const tok of tokens) {
    const key = `${tok.value}|${tok.unit}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(tok);
  }
  return result;
}

function collectAllowedTokensFromFacts(facts: NewsFactItem[]): CanonicalNumericToken[] {
  const collected: CanonicalNumericToken[] = [];
  for (const fact of facts) {
    collected.push(...getCanonicalTokensForFact(fact));
  }
  return dedupeTokens(collected);
}

function collectAllowedTokensFromOffer(
  offer: StructuredOfferSnapshot | null | undefined,
): CanonicalNumericToken[] {
  if (!offer) return [];
  const collected: CanonicalNumericToken[] = [];
  if (typeof offer.value === 'number' && Number.isFinite(offer.value)) {
    const unit = normalizeClaimUnit(offer.unit || '', offer.value);
    collected.push({
      value: offer.value,
      unit,
      raw: `${offer.value}${offer.unit ? ` ${offer.unit}` : ''}`,
      hasExplicitUnit: Boolean(unit),
    });
  }
  const combinedTexts = [...offer.conditions, ...offer.fees, ...offer.exclusions];
  for (const text of combinedTexts) {
    collected.push(...extractCanonicalNumericTokens(text));
  }
  return dedupeTokens(collected);
}

function inferCalcInputUnit(key: string): string {
  const lower = String(key || '').toLowerCase();
  if (lower.endsWith('pln') || lower.includes('amountpln') || lower.includes('depositpln') || lower.includes('loanpln')) {
    return 'zł';
  }
  if (lower.includes('percent') || lower.includes('rate')) return '%';
  if (lower === 'months' || lower.endsWith('months')) return 'mies.';
  if (lower === 'years' || lower.endsWith('years')) return 'lata';
  if (lower === 'days' || lower.endsWith('days')) return 'dni';
  return '';
}

function collectAllowedTokensFromCalculation(
  calc: FinancialCalculation | null | undefined,
): CanonicalNumericToken[] {
  if (!calc) return [];
  const collected: CanonicalNumericToken[] = [];
  for (const [key, raw] of Object.entries(calc.input_values || {})) {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      const unit = inferCalcInputUnit(key);
      collected.push({
        value: raw,
        unit,
        raw: unit ? `${raw} ${unit}` : String(raw),
        hasExplicitUnit: Boolean(unit),
      });
    }
  }
  if (typeof calc.result?.primary_value === 'number' && Number.isFinite(calc.result.primary_value)) {
    const primaryUnit = normalizeClaimUnit(calc.result.unit || '', calc.result.primary_value);
    const vals = new Set([
      calc.result.primary_value,
      Math.abs(calc.result.primary_value),
      Math.round(calc.result.primary_value),
      Math.round(Math.abs(calc.result.primary_value)),
    ]);
    for (const v of vals) {
      collected.push({
        value: v,
        unit: primaryUnit,
        raw: `${v}${primaryUnit ? ` ${primaryUnit}` : ''}`,
        hasExplicitUnit: Boolean(primaryUnit),
      });
    }
  }
  for (const item of calc.result?.breakdown || []) {
    if (typeof item.value === 'number' && Number.isFinite(item.value)) {
      const itemUnit = normalizeClaimUnit(item.unit || '', item.value);
      const vals = new Set([
        item.value,
        Math.abs(item.value),
        Math.round(item.value),
        Math.round(Math.abs(item.value)),
      ]);
      for (const v of vals) {
        collected.push({
          value: v,
          unit: itemUnit,
          raw: `${v}${itemUnit ? ` ${itemUnit}` : ''}`,
          hasExplicitUnit: Boolean(itemUnit),
        });
      }
    }
  }
  for (const assumption of calc.assumptions || []) {
    collected.push(...extractCanonicalNumericTokens(assumption));
  }
  return dedupeTokens(collected);
}

function isValidHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function isLegacyV1Script(script: GeneratedScript): boolean {
  if (script.schemaVersion === 'v1_legacy') return true;
  if (script.schemaVersion === 'v2_editorial_commercial') return false;
  const hasAnyV2Fields =
    (Array.isArray(script.newsFacts) && script.newsFacts.length > 0) ||
    Boolean(script.structuredOffer) ||
    Boolean(script.calculation) ||
    script.clips.some((c) => Boolean(c.sceneRole) || Boolean(c.dataOrigin));
  return !hasAnyV2Fields;
}

const GUARANTEED_PROFIT_PATTERNS: ReadonlyArray<RegExp> = [
  /\bgwarantowan(?:y|a|e|ego)\s+(?:zysk|doch[oó]d|zarobek|stop[aęy]\s+zwrotu|premi[aę])\b/i,
  /\bpewn(?:y|a|e)\s+(?:zysk|zarobek|premi[aę]|zwrot)\b/i,
  /\bzarobisz\s+na\s+pewno\b/i,
  /\b(?:bez\s+[zż]adnego\s+ryzyka|zero\s+ryzyka|całkowicie\s+bez\s+ryzyka)\b/i,
  /\bzawsze\s+si[eę]\s+op[łl]aca\b/i,
  /\bdarmowe\s+pieni[aą]dze\s+bez\s+warunk[oó]w\b/i,
  /\b100%\s+(?:pewn(?:y|a|e)|gwarancji)\s+(?:zysku|premii|przyznania)\b/i,
];

function findGuaranteedProfitViolation(rawText: string): string | null {
  const text = String(rawText || '');
  if (!text.trim()) return null;
  for (const basePattern of GUARANTEED_PROFIT_PATTERNS) {
    const flags = basePattern.flags.includes('g') ? basePattern.flags : `${basePattern.flags}g`;
    const re = new RegExp(basePattern.source, flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const idx = m.index;
      const before = text.slice(Math.max(0, idx - 80), idx);
      const after = text.slice(idx + m[0].length, idx + m[0].length + 35);
      // Explicit negation ("nie zawsze się opłaca", "nie gwarantowany zysk") is not a promise
      if (/\bnie\s+$/i.test(before)) continue;
      // Skeptical editorial question ("Czy konsolidacja kredytów zawsze się opłaca?") asks critically rather than guaranteeing profit
      if (
        /\bzawsze\s+si[eę]\s+op[łl]aca\b/i.test(m[0]) &&
        /\bczy\b[^.!?\n]{0,75}$/i.test(before) &&
        /^[^.!?\n]{0,30}\?/i.test(after)
      ) {
        continue;
      }
      return m[0];
    }
  }
  return null;
}

const FINANCIAL_BRAND_PATTERNS: ReadonlyArray<{ key: string; re: RegExp }> = [
  { key: 'oki', re: /\boki\b|\bosobiste\s+konto\s+inwestycyjne\b/i },
  { key: 'raiffeisen', re: /\braiffeisen\b/i },
  { key: 'millennium', re: /\b(?:bank\s+)?millennium\b/i },
  { key: 'bnp_paribas', re: /\bbnp\s+paribas\b|\bbnp\b/i },
  { key: 'toyota_bank', re: /\btoyota\s+bank\b|\btoyota\b/i },
  { key: 'pko_bp', re: /\bpko\s+(?:bp|bank\s+polski)\b|\bpko\b/i },
  { key: 'pekao', re: /\bbank\s+pekao\b|\bpekao\b/i },
  { key: 'mbank', re: /\bmbank\b/i },
  { key: 'ing', re: /\bing\s+bank\b|\bing\b/i },
  { key: 'santander', re: /\bsantander\b/i },
  { key: 'alior', re: /\balior(?:\s+bank)?\b/i },
  { key: 'velobank', re: /\bvelo\s*bank\b/i },
  { key: 'credit_agricole', re: /\bcredit\s+agricole\b/i },
  { key: 'citi', re: /\bciti\s+handlowy\b|\bcitibank\b/i },
  { key: 'nest_bank', re: /\bnest\s+bank\b/i },
];

export function detectFinancialBrands(rawText: string): string[] {
  const norm = normalizePolish(rawText);
  if (!norm) return [];
  const found: string[] = [];
  for (const entry of FINANCIAL_BRAND_PATTERNS) {
    if (entry.re.test(norm)) {
      found.push(entry.key);
    }
  }
  return found;
}

const MARKET_EXAMPLE_FRAMING_PATTERNS: ReadonlyArray<RegExp> = [
  /\bprzyk[łl]ad(?:owo|em)?\b/i,
  /\bw\s+ofercie\b/i,
  /\bofert[ay]\s+rynkow/i,
  /\bna\s+rynku\b/i,
  /\bdanych\s+z\s+dnia\b/i,
  /\bwarunk(?:i|ach)\s+ofert/i,
  /\bwsp[oó][łl]prac[ay]\s+partnersk/i,
];

const EXPLICIT_TRANSITION_PATTERNS: ReadonlyArray<RegExp> = [
  /\bdla\s+por[oó]wnania\b/i,
  /\bprzyk[łl]adowo\s+w\s+ofercie\b/i,
  /\bjako\s+przyk[łl]ad\s+rynkowy\b/i,
  /\binn[ae]\s+rozwi[ąa]zanie\b/i,
  /\bniezale[żz]nie\s+od\s+tego\b/i,
  /\bw\s+ofercie\s+partnerskiej\b/i,
];

const CONDITION_KEYWORDS = [
  'warunek',
  'warunk',
  'nowe srodki',
  'nowych klient',
  'nowy klient',
  'wplyw',
  'transakcj',
  'karta',
  'zgoda',
  'limit',
  'maksymaln',
  'oplat',
  'prowizj',
  'minimaln',
  'do ',
  'okres',
  'regulamin',
  'wymag',
  'tylko',
  'rrso',
  'miesiac',
  'dni',
  'wyklucz',
];

function extractSignificantTerms(text: string): string[] {
  return normalizePolish(text)
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 4 && !['jest', 'oraz', 'tego', 'bank', 'banku', 'konto', 'kredyt', 'oferta'].includes(word));
}

function hasOfferConditionCoverage(
  clips: StockSceneClip[],
  offer: StructuredOfferSnapshot,
): { covered: boolean; droppedProtected: boolean } {
  const offerTerms = new Set<string>();
  for (const item of [...offer.conditions, ...offer.fees, ...offer.exclusions]) {
    for (const term of extractSignificantTerms(item)) {
      offerTerms.add(term);
    }
  }

  const conditionClips = clips.filter((c) => c.sceneRole === 'conditions');
  const candidateClips =
    conditionClips.length > 0
      ? conditionClips
      : clips.filter((c) => c.sceneRole === 'market_example' || c.dataOrigin === 'offer');

  if (candidateClips.length === 0) {
    return { covered: false, droppedProtected: false };
  }

  for (const clip of candidateClips) {
    const combined = `${clip.voiceoverPl || ''} ${clip.onScreenText || ''}`;
    const normCombined = normalizePolish(combined);

    if (clip.protectedConditionSummary) {
      const protectedTerms = extractSignificantTerms(clip.protectedConditionSummary);
      const matchedProtected = protectedTerms.filter((t) => normCombined.includes(t));
      if (protectedTerms.length > 0 && matchedProtected.length === 0) {
        return { covered: false, droppedProtected: true };
      }
    }

    const matchedOfferTerm = Array.from(offerTerms).some((term) => normCombined.includes(term));
    const hasConditionKeyword = CONDITION_KEYWORDS.some((kw) => normCombined.includes(kw));
    if (matchedOfferTerm || (conditionClips.length > 0 && hasConditionKeyword)) {
      return { covered: true, droppedProtected: false };
    }
  }

  return { covered: false, droppedProtected: false };
}

function resolveEffectiveCtaMode(script: GeneratedScript): CtaDecisionMode {
  if (script.offerDecisionSnapshot?.ctaMode) {
    return script.offerDecisionSnapshot.ctaMode;
  }
  if (script.matchedOffer?.ctaMode) {
    return script.matchedOffer.ctaMode;
  }
  if (script.conversionContext?.ctaMode) {
    return script.conversionContext.ctaMode;
  }
  if (script.structuredOffer || script.matchedOffer) {
    return 'product_card';
  }
  return 'neutral_cta';
}

export function validateEditorialCommercialClaims(
  script: GeneratedScript,
  options: ClaimValidationOptions = {},
): ClaimValidationReport {
  const checkedAt = options.nowIso || new Date().toISOString();
  const issues: ClaimValidationIssue[] = [];

  const pushIssue = (issue: ClaimValidationIssue) => {
    issues.push(issue);
  };

  const legacyMode = isLegacyV1Script(script);
  const ctaMode = resolveEffectiveCtaMode(script);
  const structuredOffer = script.structuredOffer ?? null;
  const hasActiveProductOffer =
    ctaMode === 'product_card' ||
    Boolean(structuredOffer) ||
    script.clips.some((c) => c.sceneRole === 'market_example');

  // Decision F.4: Legacy scripts stay readable/renderable with warning, except active product offers must be fresh.
  if (legacyMode) {
    pushIssue({
      code: 'UNATTRIBUTED_NEWS_FACT',
      severity: 'warning',
      message:
        'Skrypt starszej wersji (v1_legacy) — brak pełnych metadanych Claim Validation v2 (newsFacts, dataOrigin, sceneRole).',
    });

    if (
      ctaMode === 'product_card' &&
      (script.offerDecisionSnapshot?.isStale ||
        (structuredOffer && structuredOffer.freshness_status !== 'fresh'))
    ) {
      pushIssue({
        code: 'OFFER_NOT_FRESH_AT_GATE',
        severity: 'critical',
        message:
          'Starszy skrypt zawiera nieaktualną lub wygasłą kartę konkretnej oferty — odśwież ofertę lub przełącz wariant na materiał bez oferty.',
      });
    }

    const criticalCount = issues.filter((i) => i.severity === 'critical').length;
    const warningCount = issues.filter((i) => i.severity === 'warning').length;
    return {
      passed: criticalCount === 0,
      criticalCount,
      warningCount,
      issues,
      checkedAt,
      legacyCompatibilityMode: true,
    };
  }

  const newsFacts = script.newsFacts || [];
  const articleNewsFacts = newsFacts.filter((f) => f.scope !== 'headline_hook_only');
  const factById = new Map<string, NewsFactItem>(newsFacts.map((f) => [f.fact_id, f]));
  const allNewsTokens = collectAllowedTokensFromFacts(newsFacts);
  const articleNewsTokens = collectAllowedTokensFromFacts(articleNewsFacts);
  const allOfferTokens = collectAllowedTokensFromOffer(structuredOffer);
  const allCalcTokens = collectAllowedTokensFromCalculation(script.calculation);

  // Freshness & relevance checks when an offer is active
  if (hasActiveProductOffer) {
    if (!structuredOffer) {
      pushIssue({
        code: 'MISSING_OFFER_CONDITIONS',
        severity: 'critical',
        message:
          'Materiał używa karty lub sceny oferty, ale nie posiada ustrukturyzowanego obiektu structuredOffer.',
      });
    } else {
      if (structuredOffer.match_resolution_status === 'unresolved_provider_or_conditions') {
        pushIssue({
          code: 'CROSS_BANK_IDENTITY_MISMATCH',
          severity: 'critical',
          message: `Oferta "${structuredOffer.offer_id}" ma nierozstrzygniętą tożsamość banku lub warunków.`,
        });
      }
      if (structuredOffer.freshness_status !== 'fresh') {
        pushIssue({
          code: 'OFFER_NOT_FRESH_AT_GATE',
          severity: 'critical',
          message: `Oferta "${structuredOffer.provider}" ma status świeżości "${structuredOffer.freshness_status}" i nie może zostać użyta.`,
        });
      }
      if (!structuredOffer.completeness_ok) {
        pushIssue({
          code: 'MISSING_OFFER_CONDITIONS',
          severity: 'critical',
          message: `Oferta "${structuredOffer.provider}" ma niekompletne warunki/opłaty/wyłączenia (${(structuredOffer.completeness_missing || []).join(', ') || 'brak danych'}).`,
        });
      }
    }

    if (script.offerRelevance) {
      if (script.offerRelevance.band === 'rejected' || script.offerRelevance.score < 60) {
        pushIssue({
          code: 'OFFER_NOT_FRESH_AT_GATE',
          severity: 'critical',
          message: `Oferta ma odrzucone lub zbyt słabe dopasowanie (${script.offerRelevance.score}/100, próg warunkowy: 60 pkt, próg automatyczny: 80 pkt) i nie może trafić do scenariusza.`,
        });
      } else if (script.offerRelevance.blockingReasons.length > 0) {
        pushIssue({
          code: 'OFFER_NOT_FRESH_AT_GATE',
          severity: 'critical',
          message: `Oferta nie przeszła twardych kontroli (${script.offerRelevance.blockingReasons.join('; ')}) i nie może trafić do scenariusza.`,
        });
      } else if (
        (script.offerRelevance.band === 'requires_confirmation' ||
          script.offerRelevance.score < 80) &&
        !script.offerRelevance.confirmedByUser
      ) {
        pushIssue({
          code: 'OFFER_NOT_FRESH_AT_GATE',
          severity: 'critical',
          message: `Oferta z przedziału 60–79 pkt (${script.offerRelevance.score} pkt) wymaga jawnego zatwierdzenia operatora przed akceptacją.`,
        });
      }
    }

    if (
      structuredOffer &&
      script.offerDecisionSnapshot?.offerId &&
      script.offerDecisionSnapshot.offerId !== structuredOffer.offer_id
    ) {
      pushIssue({
        code: 'CROSS_BANK_IDENTITY_MISMATCH',
        severity: 'critical',
        message: `Niespójne offerId między structuredOffer ("${structuredOffer.offer_id}") a offerDecisionSnapshot ("${script.offerDecisionSnapshot.offerId}").`,
      });
    }

    if (script.offerDecisionSnapshot?.isStale) {
      pushIssue({
        code: 'OFFER_NOT_FRESH_AT_GATE',
        severity: 'critical',
        message: 'Zamrożony snapshot oferty w skrypcie jest przestarzały (isStale = true).',
      });
    }
  }

  // Rule 6: Reproducibility of FinancialCalculation
  const hasCalcScene = script.clips.some((c) => c.dataOrigin === 'calculation');
  if (script.calculation || hasCalcScene) {
    if (!script.calculation) {
      pushIssue({
        code: 'INVALID_OR_UNREPRODUCIBLE_CALCULATION',
        severity: 'critical',
        message: 'Scena odwołuje się do obliczenia (dataOrigin: calculation), ale script.calculation ma wartość null.',
      });
    } else {
      const verdict = reproduceCalculation(script.calculation);
      if (!verdict.valid) {
        pushIssue({
          code: 'INVALID_OR_UNREPRODUCIBLE_CALCULATION',
          severity: 'critical',
          message: verdict.reason || 'Wyliczenie finansowe nie jest odtwarzalne matematycznie.',
        });
      }
    }
  }

  // Per-clip validation (Rules 1, 2, 3, 4, 7)
  for (const clip of script.clips) {
    const role = inferEditorialRoleFromLegacyRole(clip, script.clips.length);
    const origin: SceneDataOrigin =
      clip.dataOrigin ||
      (role === 'news_fact'
        ? 'news'
        : role === 'market_example' || role === 'conditions'
          ? 'offer'
          : role === 'payoff' && script.calculation
            ? 'calculation'
            : 'editorial');

    const combinedClipText = `${clip.voiceoverPl || ''} ${clip.onScreenText || ''}`.trim();
    const normClipText = normalizePolish(combinedClipText);

    // Rule 1: Every editorial fact must have a verified source URL & date
    if (origin === 'news' || role === 'news_fact') {
      const linkedFactsRaw = (clip.factIds || [])
        .map((id) => factById.get(id))
        .filter((f): f is NewsFactItem => Boolean(f));
      const linkedFacts =
        role === 'hook'
          ? linkedFactsRaw
          : linkedFactsRaw.filter((f) => f.scope !== 'headline_hook_only');

      if (!clip.factIds || clip.factIds.length === 0 || linkedFacts.length === 0) {
        const usedHookOnlyOutOfScope =
          role !== 'hook' && linkedFactsRaw.some((f) => f.scope === 'headline_hook_only');
        pushIssue({
          code: 'UNATTRIBUTED_NEWS_FACT',
          severity: 'critical',
          clipIndex: clip.index,
          message: usedHookOnlyOutOfScope
            ? `Scena ${clip.index} (${role}) odwołuje się do faktu wyłącznie z tytułu artykułu (headline_hook_only), który wolno używać tylko w scenie 1 (hook).`
            : `Scena ${clip.index} (${role}) przedstawia fakt z newsa bez powiązanego factIds w newsFacts[].`,
        });
      } else {
        for (const fact of linkedFacts) {
          const hasDate =
            Number.isFinite(Date.parse(fact.publication_date)) ||
            Number.isFinite(Date.parse(fact.retrieved_at));
          if (!fact.source_name.trim() || !isValidHttpUrl(fact.source_url) || !hasDate) {
            pushIssue({
              code: 'UNATTRIBUTED_NEWS_FACT',
              severity: 'critical',
              clipIndex: clip.index,
              message: `Fakt "${fact.fact_id}" w scenie ${clip.index} nie posiada kompletnego źródła (source_name, source_url, data).`,
            });
          }
        }
      }
    }

    // Rule 3: Offer cannot be presented as a news fact (and hook must stay news/editorial, never an ad)
    if (origin === 'news' || role === 'news_fact' || role === 'hook') {
      if (clip.offerId) {
        pushIssue({
          code: 'OFFER_PRESENTED_AS_NEWS_FACT',
          severity: 'critical',
          clipIndex: clip.index,
          message: `Scena ${clip.index} (${role} / ${origin}) ma przypisane offerId "${clip.offerId}" — oferta nie może występować jako fakt z newsa ani otwarcie reklamowe.`,
        });
      }

      if (structuredOffer) {
        const providerNorm = normalizePolish(structuredOffer.provider);
        const factsTextNorm = normalizePolish(newsFacts.map((f) => f.claim).join(' '));
        const providerInFacts = providerNorm.length >= 3 && factsTextNorm.includes(providerNorm);

        if (providerNorm.length >= 3 && !providerInFacts && normClipText.includes(providerNorm)) {
          pushIssue({
            code: 'OFFER_PRESENTED_AS_NEWS_FACT',
            severity: 'critical',
            clipIndex: clip.index,
            message: `Scena ${clip.index} (${role}) wymienia nazwę dostawcy oferty "${structuredOffer.provider}" jako treść newsa/otwarcia.`,
            evidence: clip.voiceoverPl,
          });
        }

        if (
          typeof structuredOffer.value === 'number' &&
          origin === 'news'
        ) {
          const offerUnit = normalizeClaimUnit(structuredOffer.unit || '', structuredOffer.value);
          const offerToken: CanonicalNumericToken = {
            value: structuredOffer.value,
            unit: offerUnit,
            raw: `${structuredOffer.value} ${structuredOffer.unit}`,
            hasExplicitUnit: Boolean(offerUnit),
          };
          const scopeNewsPool = role === 'hook' ? allNewsTokens : articleNewsTokens;
          if (matchNumericTokenAgainstPool(offerToken, scopeNewsPool).status !== 'exact_match') {
            const tokensInClip = extractNumericTokensFromNarration(combinedClipText);
            if (tokensInClip.some((t) => Math.abs(t.value - structuredOffer.value!) <= 0.021)) {
              pushIssue({
                code: 'OFFER_PRESENTED_AS_NEWS_FACT',
                severity: 'critical',
                clipIndex: clip.index,
                message: `Scena ${clip.index} (${role}) przypisuje wartość liczbową oferty (${structuredOffer.value} ${structuredOffer.unit}) do faktu redakcyjnego.`,
                evidence: clip.voiceoverPl,
              });
            }
          }
        }
      }
    }

    if (role === 'market_example' || (origin === 'offer' && structuredOffer)) {
      if (role === 'market_example' && origin !== 'offer') {
        pushIssue({
          code: 'OFFER_PRESENTED_AS_NEWS_FACT',
          severity: 'critical',
          clipIndex: clip.index,
          message: `Scena ${clip.index} o roli "market_example" musi mieć dataOrigin: "offer" (obecnie: "${origin}").`,
        });
      }
      if (
        structuredOffer &&
        clip.offerId &&
        clip.offerId !== structuredOffer.offer_id
      ) {
        pushIssue({
          code: 'CROSS_BANK_IDENTITY_MISMATCH',
          severity: 'critical',
          clipIndex: clip.index,
          message: `Scena ${clip.index} (${role}) odwołuje się do offerId "${clip.offerId}", podczas gdy aktywna oferta to "${structuredOffer.offer_id}".`,
        });
      }
      if (role === 'market_example') {
        const hasFraming = MARKET_EXAMPLE_FRAMING_PATTERNS.some((p) => p.test(combinedClipText));
        if (!hasFraming) {
          pushIssue({
            code: 'OFFER_PRESENTED_AS_NEWS_FACT',
            severity: 'critical',
            clipIndex: clip.index,
            message: `Scena ${clip.index} (market_example) musi być wyraźnie oznaczona jako przykład rynkowy / oferta partnerska (np. "Przykładowo w ofercie...").`,
            evidence: clip.voiceoverPl,
          });
        }
      }
      if (structuredOffer) {
        const activeOfferBrands = new Set(
          detectFinancialBrands(
            `${structuredOffer.provider} ${script.offerDecisionSnapshot?.displayLabel || ''}`,
          ),
        );
        const newsBrands = new Set(
          detectFinancialBrands(newsFacts.map((f) => f.claim).join(' ')),
        );
        const clipBrands = detectFinancialBrands(combinedClipText);
        if (activeOfferBrands.size > 0) {
          const foreignBrands = clipBrands.filter((b) => !activeOfferBrands.has(b));
          if (foreignBrands.length > 0) {
            pushIssue({
              code: 'CROSS_BANK_IDENTITY_MISMATCH',
              severity: 'critical',
              clipIndex: clip.index,
              message: `Scena ${clip.index} (${role} / offer) miesza obcą markę/produkt (${foreignBrands.join(', ')}) z aktywną ofertą (${[...activeOfferBrands].join(', ')}).`,
              evidence: combinedClipText,
            });
          }
          // When the news article references a different bank/product than the active offer,
          // require an explicit editorial-to-offer transition in market_example.
          const newsHasDifferentBrand = [...newsBrands].some((b) => !activeOfferBrands.has(b));
          if (
            role === 'market_example' &&
            newsHasDifferentBrand &&
            !EXPLICIT_TRANSITION_PATTERNS.some((p) => p.test(combinedClipText))
          ) {
            pushIssue({
              code: 'OFFER_PRESENTED_AS_NEWS_FACT',
              severity: 'critical',
              clipIndex: clip.index,
              message: `Scena ${clip.index} (market_example) dotyczy innej marki (${[...activeOfferBrands].join(', ')}) niż news (${[...newsBrands].join(', ')}) — wymagane jawne przejście (np. "Dla porównania, przykładowo w ofercie partnerskiej...").`,
              evidence: combinedClipText,
            });
          }
        }
      }
    }

    // Rule 2 & Rule 4: Canonical (value, unit) verification & unit accuracy
    const clipTokens = extractNumericTokensFromNarration(combinedClipText);
    let allowedTokensForClip: CanonicalNumericToken[] = [];
    if (origin === 'news') {
      const linkedFacts = (clip.factIds || [])
        .map((id) => factById.get(id))
        .filter((f): f is NewsFactItem => Boolean(f))
        .filter((f) => role === 'hook' || f.scope !== 'headline_hook_only');
      const fallbackFacts = role === 'hook' ? newsFacts : articleNewsFacts;
      allowedTokensForClip = collectAllowedTokensFromFacts(
        linkedFacts.length > 0 ? linkedFacts : fallbackFacts,
      );
    } else if (origin === 'offer') {
      allowedTokensForClip = allOfferTokens;
    } else if (origin === 'calculation') {
      allowedTokensForClip = allCalcTokens;
    } else {
      // 'editorial' framing scenes can reference verified facts or calculations, never invent new numbers.
      // Title-only (`headline_hook_only`) facts are permitted solely in Scene 1 (`hook`).
      const scopedNewsTokens = role === 'hook' ? allNewsTokens : articleNewsTokens;
      allowedTokensForClip = [...scopedNewsTokens, ...allCalcTokens];
    }

    for (const token of clipTokens) {
      const matchResult = matchNumericTokenAgainstPool(token, allowedTokensForClip);
      if (matchResult.status === 'not_found') {
        pushIssue({
          code: 'UNVERIFIED_NUMBER_IN_NARRATION',
          severity: 'critical',
          clipIndex: clip.index,
          message: `Niezweryfikowana liczba "${token.raw}" w scenie ${clip.index} (${role} / ${origin}) — brak potwierdzenia w przypisanym źródle danych.`,
          evidence: combinedClipText,
        });
      } else if (matchResult.status === 'unit_mismatch') {
        pushIssue({
          code: 'INVALID_OR_MISSING_UNIT',
          severity: 'critical',
          clipIndex: clip.index,
          message: `Niezgodna jednostka lub waluta dla "${token.raw}" w scenie ${clip.index} (${role} / ${origin}) — w przypisanym źródle występuje "${matchResult.expectedUnits.join(' / ')}", a nie "${token.unit}".`,
          evidence: combinedClipText,
        });
      }
    }

    // Unit consistency checks (Rule 4)
    if (origin === 'offer' && structuredOffer && typeof structuredOffer.value === 'number') {
      for (const token of clipTokens) {
        if (Math.abs(token.value - structuredOffer.value) <= 0.021) {
          if (structuredOffer.unit === 'RRSO') {
            const hasRrsoContext = /\brrso\b/i.test(combinedClipText);
            if (!hasRrsoContext && token.unit === '%') {
              pushIssue({
                code: 'INVALID_OR_MISSING_UNIT',
                severity: 'critical',
                clipIndex: clip.index,
                message: `Scena ${clip.index} podaje "${token.raw}" bez oznaczenia "RRSO", choć wartość oferty dotyczy RRSO.`,
                evidence: combinedClipText,
              });
            }
          } else if (structuredOffer.unit === 'p.p.' && token.unit === '%') {
            pushIssue({
              code: 'INVALID_OR_MISSING_UNIT',
              severity: 'critical',
              clipIndex: clip.index,
              message: `Scena ${clip.index} zamieniła jednostkę "p.p." na "%" dla wartości "${token.raw}".`,
              evidence: combinedClipText,
            });
          } else if (structuredOffer.unit === 'zł' && token.unit === '%') {
            pushIssue({
              code: 'INVALID_OR_MISSING_UNIT',
              severity: 'critical',
              clipIndex: clip.index,
              message: `Scena ${clip.index} podała "%" zamiast "zł" przy wartości "${token.raw}".`,
              evidence: combinedClipText,
            });
          } else if (!token.hasExplicitUnit) {
            pushIssue({
              code: 'INVALID_OR_MISSING_UNIT',
              severity: 'critical',
              clipIndex: clip.index,
              message: `Wartość "${token.raw}" w scenie ${clip.index} nie posiada wymaganej jednostki ("${structuredOffer.unit}").`,
              evidence: combinedClipText,
            });
          }
        }
      }
    }

    if (origin === 'calculation' && script.calculation) {
      const calcPrimary = script.calculation.result.primary_value;
      const expectedUnit = script.calculation.result.unit;
      for (const token of clipTokens) {
        if (Math.abs(token.value - calcPrimary) <= 0.021) {
          if (!token.hasExplicitUnit || (expectedUnit && token.unit !== expectedUnit)) {
            pushIssue({
              code: 'INVALID_OR_MISSING_UNIT',
              severity: 'critical',
              clipIndex: clip.index,
              message: `Wynik wyliczenia (${calcPrimary}) w scenie ${clip.index} ma błędną lub brakującą jednostkę (jest "${token.unit || 'brak'}", oczekiwano "${expectedUnit}").`,
              evidence: combinedClipText,
            });
          }
        }
      }
    }

    // Rule 7: Guaranteed profit claims in scene
    const sceneProfitHit = findGuaranteedProfitViolation(combinedClipText);
    if (sceneProfitHit) {
      pushIssue({
        code: 'GUARANTEED_PROFIT_CLAIM',
        severity: 'critical',
        clipIndex: clip.index,
        message: `Scena ${clip.index} zawiera niedozwoloną obietnicę gwarantowanego zysku lub braku ryzyka ("${sceneProfitHit}").`,
        evidence: combinedClipText,
      });
    }
  }

  // Rule 5: Offer conditions must be present & preserved under voiceover word budget
  if (hasActiveProductOffer && structuredOffer && structuredOffer.completeness_ok) {
    const coverage = hasOfferConditionCoverage(script.clips, structuredOffer);
    if (coverage.droppedProtected) {
      pushIssue({
        code: 'VOICEOVER_BUDGET_DROPPED_CONDITION',
        severity: 'critical',
        message:
          'Podczas skracania voiceoveru usunięto chroniony warunek/ograniczenie oferty — usuń ofertę z materiału lub przywróć warunek.',
      });
    } else if (!coverage.covered) {
      pushIssue({
        code: 'MISSING_OFFER_CONDITIONS',
        severity: 'critical',
        message:
          'Skrypt z ofertą nie przedstawia w scenie "conditions" żadnego istotnego warunku, opłaty lub wyłączenia ze structuredOffer.',
      });
    }
  }

  // Rule 7 (global): hook / socialMeta / matchedOffer copy
  const globalCopyToCheck = [
    script.hookAnalysis?.hookText || '',
    script.matchedOffer?.clip3BridgeLine || '',
    script.matchedOffer?.pinnedCommentText || '',
    script.socialMeta?.youtubeShorts?.title || '',
    script.socialMeta?.youtubeShorts?.caption || '',
    script.socialMeta?.tiktok?.caption || '',
    script.socialMeta?.instagramReels?.caption || '',
  ].join(' | ');

  const globalProfitHit = findGuaranteedProfitViolation(globalCopyToCheck);
  if (globalProfitHit) {
    pushIssue({
      code: 'GUARANTEED_PROFIT_CLAIM',
      severity: 'critical',
      message: `Metadane/CTA zawierają niedozwoloną obietnicę gwarantowanego zysku ("${globalProfitHit}").`,
      evidence: globalProfitHit,
    });
  }

  // Rule 8: CTA cannot promise unsupported outcome
  const ctaClips = script.clips.filter(
    (c, idx) =>
      inferEditorialRoleFromLegacyRole(c, script.clips.length) === 'cta' ||
      idx === script.clips.length - 1,
  );
  const ctaText = [
    ...ctaClips.map((c) => `${c.voiceoverPl || ''} ${c.onScreenText || ''}`),
    script.offerDecisionSnapshot?.displayCta || '',
    script.offerDecisionSnapshot?.displayBenefit || '',
    script.matchedOffer?.pinnedCommentText || '',
  ].join(' ');

  if (ctaMode === 'neutral_cta') {
    if (
      /\b(?:odbierz\s+\d+|link\s+(?:afiliacyjn|partnersk)|wniosek\s+o\s+kredyt|promocj[aę]\s+banku|zł\s+premii)\b/i.test(
        ctaText,
      )
    ) {
      pushIssue({
        code: 'CTA_UNSUPPORTED_PROMISE',
        severity: 'critical',
        message:
          'W trybie neutral_cta CTA obiecuje premię, ofertę bankową lub link partnerski bez aktywnej oferty.',
        evidence: ctaText.trim(),
      });
    }
  } else if (ctaMode === 'category_or_calculator_card') {
    if (/\b(?:odbierz\s+\d+|gwarantowan[ae]\s+\d+|pewn[ae]\s+przyznanie)\b/i.test(ctaText)) {
      pushIssue({
        code: 'CTA_UNSUPPORTED_PROMISE',
        severity: 'critical',
        message:
          'Karta kalkulatora/kategorii nie może obiecywać konkretnej premii ani gwarantowanego przyznania produktu.',
        evidence: ctaText.trim(),
      });
    }
  } else if (ctaMode === 'product_card' && structuredOffer) {
    if (
      /\b(?:pewna\s+akceptacja|gwarantowana\s+premia|bez\s+weryfikacji|na\s+pewno\s+dostaniesz)\b/i.test(
        ctaText,
      )
    ) {
      pushIssue({
        code: 'CTA_UNSUPPORTED_PROMISE',
        severity: 'critical',
        message: 'CTA dla oferty produktowej obiecuje gwarantowany rezultat niepotwierdzony warunkami oferty.',
        evidence: ctaText.trim(),
      });
    }

    const ctaTokens = extractNumericTokensFromNarration(ctaText);
    const allowedCtaPool = [...allOfferTokens, ...allCalcTokens, ...articleNewsTokens];
    for (const tok of ctaTokens) {
      const matchResult = matchNumericTokenAgainstPool(tok, allowedCtaPool);
      if (matchResult.status === 'not_found') {
        pushIssue({
          code: 'CTA_UNSUPPORTED_PROMISE',
          severity: 'critical',
          message: `CTA wymienia niepotwierdzoną wartość liczbową "${tok.raw}" nieobecną w danych oferty/obliczenia.`,
          evidence: tok.raw,
        });
      } else if (matchResult.status === 'unit_mismatch') {
        pushIssue({
          code: 'INVALID_OR_MISSING_UNIT',
          severity: 'critical',
          message: `CTA używa niezgodnej jednostki lub waluty dla "${tok.raw}" (oczekiwano "${matchResult.expectedUnits.join(' / ')}", otrzymano "${tok.unit}").`,
          evidence: tok.raw,
        });
      }
    }
  }

  // Decision F.6: Explicit affiliate disclosure check for active product_card
  if (ctaMode === 'product_card') {
    const disclosureCorpus = [
      script.matchedOffer?.pinnedCommentText || '',
      script.socialMeta?.youtubeShorts?.caption || '',
      script.socialMeta?.tiktok?.caption || '',
      script.socialMeta?.instagramReels?.caption || '',
      script.offerDecisionSnapshot?.preFinalBarLabel || '',
      script.offerDecisionSnapshot?.displayCta || '',
      ...script.clips
        .filter((c) => c.sceneRole === 'market_example' || c.sceneRole === 'cta')
        .map((c) => `${c.voiceoverPl} ${c.onScreenText}`),
    ].join(' ');

    const hasDisclosure =
      /\b(?:ofert[ay]\s+partnersk|link(?:iem|i)?\s+partnersk|afiliac|wsp[oó][łl]prac[ay]\s+(?:partnersk|komercyjn|reklam))/i.test(
        disclosureCorpus,
      );

    if (!hasDisclosure) {
      pushIssue({
        code: 'MISSING_AFFILIATE_DISCLOSURE',
        severity: options.requireAffiliateDisclosure ? 'critical' : 'warning',
        message:
          'Brak jawnego oznaczenia afiliacyjnego/komercyjnego (np. "Przykład rynkowy · oferta partnerska" / "Materiał zawiera link partnerski") dla aktywnej karty produktu.',
      });
    }
  }

  const criticalCount = issues.filter((i) => i.severity === 'critical').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;

  return {
    passed: criticalCount === 0,
    criticalCount,
    warningCount,
    issues,
    checkedAt,
    legacyCompatibilityMode: false,
  };
}
