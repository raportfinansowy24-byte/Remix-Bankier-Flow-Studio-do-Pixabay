import fs from 'node:fs';
import path from 'node:path';
import {
  type CtaDecisionMode,
  type NewsFactItem,
  type OfferCategory,
  type OfferDecisionSnapshot,
  type OfferFreshnessStatus,
  type OfferIntegrationMode,
  type OfferLinkValidationStatus,
  type OfferRelevanceAssessment,
  type RssOfferLinkRecord,
  type RssTopicTag,
  type StructuredCatalogOfferEntry,
  type StructuredOfferSnapshot,
  type UnifiedOfferRecord,
} from '../src/types.ts';
import {
  buildStructuredNewsFacts,
  isValidHttpSourceUrl,
} from './editorialFacts.ts';
import { type FreshnessFetchFn } from './freshnessGuard.ts';
import {
  AFFILIATE_CAPTION_DISCLOSURE_NOTICE,
  CATEGORY_CARD_THRESHOLD,
  CONDITIONAL_PRODUCT_CARD_THRESHOLD,
  getUnifiedOfferCatalog,
  PRODUCT_CARD_THRESHOLD,
  resolveOfferDecisionSnapshot,
  type UnifiedOfferCatalog,
} from './offerDecision.ts';
import { PORTAL_BASE_URL } from './offers.ts';
import {
  getJobDir,
  readPublisherMeta,
  resolveExistingJobDir,
  savePublisherMeta,
} from './videoAssembly.ts';

export const PARTNER_CATALOG_DOMAIN = (() => {
  try {
    return new URL(PORTAL_BASE_URL).hostname;
  } catch {
    return 'toomasz-money.oferty-kredytowe.pl';
  }
})();

export const OFFER_LINK_FILENAME = 'offer-link.json';
const JOB_ID_RE = /^[a-zA-Z0-9_-]{6,64}$/;

interface TopicRule {
  tag: RssTopicTag;
  keywords: string[];
  weight: number;
}

const TOPIC_RULES: TopicRule[] = [
  {
    tag: 'kredyt_hipoteczny',
    weight: 3,
    keywords: [
      'hipote',
      'mieszkan',
      'nieruchom',
      'wibor',
      'wiron',
      'polstr',
      'wkład własny',
      'wklad wlasny',
      'deweloper',
      'stała stopa',
      'stala stopa',
      'zdolność kredytow',
      'zdolnosc kredytow',
    ],
  },
  {
    tag: 'lokata_oszczednosci',
    weight: 3,
    keywords: [
      'lokat',
      'oszczędno',
      'oszczedno',
      'konto oszczędnościowe',
      'konto oszczednosciowe',
      'depozyt',
      'obligac',
      'nowe środki',
      'nowe srodki',
      'oprocentowanie lokat',
      'podatek belki',
    ],
  },
  {
    tag: 'kredyt_konsolidacyjny',
    weight: 3,
    keywords: ['konsolidac', 'połącz rat', 'polacz rat', 'jedna rata', 'zadłużen', 'zadluzen'],
  },
  {
    tag: 'kredyt_gotowkowy',
    weight: 2.5,
    keywords: [
      'kredyt gotówk',
      'kredyt gotowk',
      'pożyczk',
      'pozyczk',
      'rrso',
      'prowizj',
      'rata kredytu',
      'bik',
      'kredyt konsumenck',
    ],
  },
  {
    tag: 'karta_kredytowa',
    weight: 3,
    keywords: ['karta kredytow', 'karty kredytow', 'chargeback', 'okres bezodsetkow', 'limit na karcie'],
  },
  {
    tag: 'konto_firmowe',
    weight: 3,
    keywords: ['konto firmow', 'dla firm', 'jdg', 'jednoosobow', 'przedsiębiorc', 'przedsiebiorc', 'faktoring'],
  },
  {
    tag: 'konto_osobiste',
    weight: 2.5,
    keywords: ['konto osobist', 'ror', 'premia za konto', 'darmowe konto', 'prowadzenie konta', 'karta debetow'],
  },
  {
    tag: 'zus_emerytury',
    weight: 3,
    keywords: ['zus', 'składk', 'skladk', 'emerytur', 'emeryt', 'waloryzacj', 'świadczen', 'swiadczen', 'renta', 'l4'],
  },
  {
    tag: 'podatki_pit',
    weight: 3,
    keywords: ['pit', 'cit', 'vat', 'ksef', 'podatek', 'podatk', 'kwota wolna', 'ulga', 'skarbówk', 'skarbowk', 'urząd skarbowy'],
  },
  {
    tag: 'ubezpieczenia',
    weight: 2.5,
    keywords: ['ubezpiecz', 'polisa', 'oc ', 'ac ', 'składka oc', 'ubezpieczyciel'],
  },
  {
    tag: 'inflacja_budzet',
    weight: 2,
    keywords: [
      'inflac',
      'gus',
      'rpp',
      'nbp',
      'stopy procentow',
      'stopa procentow',
      'wynagrodz',
      'pensj',
      'minimaln',
      'drożyzn',
      'drozyzn',
      'prąd',
      'energia',
      'gaz',
      'rachunk',
    ],
  },
];

function normalizeText(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchesKeyword(haystack: string, rawKeyword: string): boolean {
  const cleanKw = normalizeText(rawKeyword);
  if (!cleanKw) return false;
  if (cleanKw.length <= 4 && /^[a-z0-9]+$/.test(cleanKw)) {
    const escaped = cleanKw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|[^a-z0-9])${escaped}(?:$|[^a-z0-9])`).test(haystack);
  }
  return haystack.includes(cleanKw);
}

/**
 * Assigns a single canonical topic_tag strictly from editorial RSS facts,
 * article title, summary, and category — never inspects commercial offer data.
 */
export function assignTopicTagFromEditorialFacts(params: {
  articleTitle: string;
  articleSummary?: string;
  articleCategory?: string;
  newsFacts?: NewsFactItem[];
}): RssTopicTag {
  const haystack = normalizeText(
    [
      params.articleTitle,
      params.articleCategory || '',
      params.articleSummary || '',
      ...(params.newsFacts ?? []).map((f) => f.claim),
    ].join(' '),
  );

  if (!haystack) return 'inne_finanse';

  let bestTag: RssTopicTag = 'inne_finanse';
  let bestScore = 0;

  for (const rule of TOPIC_RULES) {
    let score = 0;
    for (const kw of rule.keywords) {
      if (matchesKeyword(haystack, kw)) {
        score += rule.weight;
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestTag = rule.tag;
    }
  }

  return bestScore > 0 ? bestTag : 'inne_finanse';
}

function computeOfferFreshnessStatus(record: UnifiedOfferRecord, nowMs = Date.now()): OfferFreshnessStatus {
  const validUntilMs = record.validUntil ? Date.parse(record.validUntil) : Number.NaN;
  if (Number.isFinite(validUntilMs) && validUntilMs < nowMs) return 'expired';
  const expiresMs = record.expiresAt ? Date.parse(record.expiresAt) : Number.NaN;
  if (Number.isFinite(expiresMs) && expiresMs < nowMs) return 'expired';
  if (!record.enabled) return 'source_unavailable';
  return 'fresh';
}

function computeCatalogBaseScore(record: UnifiedOfferRecord, freshness: OfferFreshnessStatus): number {
  let score = 40;
  if (record.source === 'comparator') score += 16;
  else if (record.source === 'offers-feed') score += 14;
  else score += 10;

  if (record.confirmedMetrics) score += 14;
  if (record.matchResolutionStatus === 'matched_exact_url') score += 12;
  if (record.providerName?.trim()) score += 6;
  if (Array.isArray(record.conditions) && record.conditions.length > 0) score += 6;
  if (record.isPromoted) score += 6;
  if (freshness !== 'fresh') score -= 40;
  if (!record.enabled) score -= 50;

  return Math.max(0, Math.min(100, Math.round(score)));
}

/**
 * Projects the unified offer catalog (toomasz-money.oferty-kredytowe.pl / comparator)
 * into a clean structured schema with bank, product, category, URL, updated_at, and score.
 */
export function buildStructuredOfferCatalogItems(
  catalog: UnifiedOfferCatalog,
  nowMs = Date.now(),
): StructuredCatalogOfferEntry[] {
  return (catalog.offers ?? [])
    .map((offer): StructuredCatalogOfferEntry => {
      const freshness = computeOfferFreshnessStatus(offer, nowMs);
      const hasUrl = isValidHttpSourceUrl(offer.canonicalUrl) || isValidHttpSourceUrl(offer.internalTrackingUrl);
      const completenessOk = Boolean(
        offer.id?.trim() &&
          offer.providerName?.trim() &&
          offer.title?.trim() &&
          hasUrl &&
          offer.matchResolutionStatus !== 'unresolved_provider_or_conditions',
      );
      return {
        offer_id: offer.id,
        bank: offer.providerName?.trim() || offer.title.split('-')[0]?.trim() || 'Nieznany bank',
        product: offer.title,
        category: offer.category,
        category_label: offer.categoryLabel,
        url: offer.canonicalUrl || offer.internalTrackingUrl || '',
        ...(offer.internalTrackingUrl ? { internal_tracking_url: offer.internalTrackingUrl } : {}),
        updated_at: offer.updatedAt || catalog.updatedAt,
        freshness_status: freshness,
        base_score: computeCatalogBaseScore(offer, freshness),
        completeness_ok: completenessOk,
        source_type: offer.source,
        ...(offer.matchResolutionStatus ? { match_resolution_status: offer.matchResolutionStatus } : {}),
        partner_domain: PARTNER_CATALOG_DOMAIN,
      };
    })
    .sort((a, b) => b.base_score - a.base_score || a.product.localeCompare(b.product, 'pl-PL'));
}

export function buildOfferLinkRecordFromResolution(params: {
  jobId?: string;
  sourceUrl: string;
  topicTag: RssTopicTag;
  newsFacts: NewsFactItem[];
  snapshot: OfferDecisionSnapshot;
  structuredOffer: StructuredOfferSnapshot | null;
  offerRelevance: OfferRelevanceAssessment;
  catalog: UnifiedOfferCatalog;
  confirmedByUser?: boolean;
  topCandidateOfferId?: string | null;
  topCandidateScore?: number | null;
}): RssOfferLinkRecord {
  const {
    jobId,
    sourceUrl,
    topicTag,
    newsFacts,
    snapshot,
    structuredOffer,
    offerRelevance,
    catalog,
  } = params;
  const linkedAt = new Date().toISOString();
  const confirmedByUser = Boolean(params.confirmedByUser || offerRelevance.confirmedByUser);
  const matchScore = Math.max(0, Math.min(100, Math.round(snapshot.fitScore || offerRelevance.score || 0)));

  const matchedCatalogItem = snapshot.offerId
    ? catalog.offers.find((o) => o.id === snapshot.offerId) ?? null
    : null;

  const isHardBlocked =
    offerRelevance.blockingReasons.length > 0 ||
    offerRelevance.band === 'rejected' ||
    (structuredOffer !== null &&
      (structuredOffer.freshness_status !== 'fresh' || !structuredOffer.completeness_ok));

  let validationStatus: OfferLinkValidationStatus;
  let validationReason: string;
  let requiresHumanConfirmation = false;

  if (!isValidHttpSourceUrl(sourceUrl)) {
    validationStatus = 'blocked_missing_source';
    validationReason = 'STOP: brak poprawnego source_url artykułu RSS.';
  } else if (
    snapshot.ctaMode === 'product_card' &&
    snapshot.offerId &&
    !isHardBlocked &&
    offerRelevance.score >= PRODUCT_CARD_THRESHOLD &&
    offerRelevance.band === 'approved_candidate'
  ) {
    validationStatus = 'approved_auto';
    validationReason = `Pewne i aktualne dopasowanie (${offerRelevance.score}/100 >= ${PRODUCT_CARD_THRESHOLD}) — oferta dopuszczona automatycznie wyłącznie do karty końcowej i metadanych.`;
  } else if (
    snapshot.ctaMode === 'product_card' &&
    snapshot.offerId &&
    !isHardBlocked &&
    offerRelevance.score >= CONDITIONAL_PRODUCT_CARD_THRESHOLD &&
    offerRelevance.score < PRODUCT_CARD_THRESHOLD &&
    confirmedByUser
  ) {
    validationStatus = 'approved_auto';
    validationReason = `Dopasowanie warunkowe (${offerRelevance.score}/100) potwierdzone ręcznie przez użytkownika — oferta dopuszczona wyłącznie do karty końcowej i metadanych.`;
  } else if (
    offerRelevance.score >= CONDITIONAL_PRODUCT_CARD_THRESHOLD &&
    offerRelevance.score < PRODUCT_CARD_THRESHOLD &&
    !isHardBlocked &&
    !confirmedByUser
  ) {
    validationStatus = 'requires_confirmation';
    requiresHumanConfirmation = true;
    validationReason = `Dopasowanie niepewne (${offerRelevance.score}/100, próg auto: ${PRODUCT_CARD_THRESHOLD}) — wymaga ręcznego potwierdzenia albo spada na neutralny kalkulator/porównanie RF24.`;
  } else if (snapshot.ctaMode === 'category_or_calculator_card') {
    validationStatus = 'fallback_rf24_calculator';
    validationReason =
      snapshot.fitReason ||
      `Brak pewnej oferty produktowej (${matchScore}/100) — użyto bezpiecznego kalkulatora lub porównania na raport-finansowy24.pl.`;
  } else {
    validationStatus = 'fallback_neutral';
    validationReason =
      snapshot.fitReason ||
      `Wynik poniżej progu kategorii (${CATEGORY_CARD_THRESHOLD}/100) — brak bloku ofertowego.`;
  }

  const isAffiliateProductActive =
    validationStatus === 'approved_auto' && snapshot.ctaMode === 'product_card';
  const effectiveCtaMode: CtaDecisionMode = isAffiliateProductActive
    ? 'product_card'
    : snapshot.ctaMode === 'neutral_cta'
    ? 'neutral_cta'
    : 'category_or_calculator_card';

  const offerId = isAffiliateProductActive
    ? snapshot.offerId ?? structuredOffer?.offer_id ?? null
    : snapshot.calculatorId || snapshot.categoryId || null;
  const bank = isAffiliateProductActive
    ? structuredOffer?.provider ?? matchedCatalogItem?.providerName ?? null
    : null;
  const product = isAffiliateProductActive
    ? matchedCatalogItem?.title ?? snapshot.displayLabel
    : snapshot.ctaMode === 'category_or_calculator_card'
    ? snapshot.displayLabel
    : null;
  const category: OfferCategory | null = isAffiliateProductActive
    ? structuredOffer?.product_type ?? matchedCatalogItem?.category ?? null
    : matchedCatalogItem?.category ?? null;
  const targetUrl =
    effectiveCtaMode === 'neutral_cta' ? null : snapshot.canonicalUrl || null;
  const offerUpdatedAt = isAffiliateProductActive
    ? structuredOffer?.retrieved_at ?? matchedCatalogItem?.updatedAt ?? snapshot.updatedAt
    : snapshot.updatedAt;

  const affiliateDisclosure = isAffiliateProductActive
    ? snapshot.affiliateDisclosureNotice || AFFILIATE_CAPTION_DISCLOSURE_NOTICE
    : null;
  const pinnedCommentNotice =
    effectiveCtaMode === 'product_card' && targetUrl
      ? `${snapshot.displayLabel}: ${targetUrl} — ${affiliateDisclosure}`
      : effectiveCtaMode === 'category_or_calculator_card' && targetUrl
      ? `${snapshot.displayLabel}: ${targetUrl}`
      : null;

  return {
    ...(jobId && JOB_ID_RE.test(jobId) ? { job_id: jobId } : {}),
    source_url: sourceUrl,
    topic_tag: topicTag,
    offer_id: offerId,
    bank,
    product,
    category,
    url: targetUrl,
    offer_updated_at: offerUpdatedAt || null,
    match_score: matchScore,
    threshold_applied: isAffiliateProductActive
      ? PRODUCT_CARD_THRESHOLD
      : effectiveCtaMode === 'category_or_calculator_card'
      ? CATEGORY_CARD_THRESHOLD
      : 0,
    validation_status: validationStatus,
    validation_reason: validationReason,
    cta_mode: effectiveCtaMode,
    requires_human_confirmation: requiresHumanConfirmation,
    confirmed_by_user: confirmedByUser,
    ...(params.topCandidateOfferId !== undefined
      ? { candidate_offer_id: params.topCandidateOfferId }
      : {}),
    ...(params.topCandidateScore !== undefined
      ? { candidate_match_score: params.topCandidateScore }
      : {}),
    editorial_facts: {
      source_url: sourceUrl,
      topic_tag: topicTag,
      facts: newsFacts,
    },
    commercial_block: {
      mode: effectiveCtaMode,
      offer_id: offerId,
      bank,
      product,
      url: targetUrl,
      placement: 'end_card_and_metadata_only',
      affiliate_disclosure: affiliateDisclosure,
      pinned_comment_notice: pinnedCommentNotice,
      metadata_note: isAffiliateProductActive
        ? `Oferta partnerska (${PARTNER_CATALOG_DOMAIN}) wyłącznie w karcie końcowej, opisie i przypiętym komentarzu — oddzielona od faktów z RSS.`
        : effectiveCtaMode === 'category_or_calculator_card'
        ? 'Neutralny kalkulator / porównanie raport-finansowy24.pl — brak bezpośredniej karty banku.'
        : 'Tryb neutralny — brak bloku komercyjnego.',
    },
    source_version: catalog.sourceVersion,
    linked_at: linkedAt,
  };
}

export function isValidOfferLinkRecord(value: unknown): value is RssOfferLinkRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (typeof v.source_url !== 'string') return false;
  if (typeof v.topic_tag !== 'string') return false;
  if (typeof v.match_score !== 'number' || !Number.isFinite(v.match_score)) return false;
  if (typeof v.validation_status !== 'string') return false;
  if (!v.commercial_block || typeof v.commercial_block !== 'object') return false;
  if (!v.editorial_facts || typeof v.editorial_facts !== 'object') return false;
  return true;
}

export function saveOfferLinkForJob(
  rawJobId: string,
  record: RssOfferLinkRecord,
  createDirIfMissing = true,
): RssOfferLinkRecord | null {
  const cleaned = String(rawJobId || '').trim();
  if (!JOB_ID_RE.test(cleaned)) return null;
  if (!isValidOfferLinkRecord(record)) return null;
  const jobDir = createDirIfMissing
    ? getJobDir(cleaned)
    : resolveExistingJobDir(cleaned);
  if (!jobDir) return null;

  const stamped: RssOfferLinkRecord = { ...record, job_id: cleaned };
  fs.writeFileSync(
    path.join(jobDir, OFFER_LINK_FILENAME),
    JSON.stringify(stamped, null, 2),
    'utf-8',
  );
  savePublisherMeta(
    cleaned,
    {
      source_url: stamped.source_url,
      offer_id: stamped.offer_id,
      match_score: stamped.match_score,
      validation_status: stamped.validation_status,
      topic_tag: stamped.topic_tag,
      affiliate_disclosure: stamped.commercial_block?.affiliate_disclosure ?? null,
      offerLink: stamped,
    },
    createDirIfMissing,
  );
  return stamped;
}

export function readOfferLinkForJob(rawJobId: string): RssOfferLinkRecord | null {
  const cleaned = String(rawJobId || '').trim();
  if (!JOB_ID_RE.test(cleaned)) return null;
  const jobDir = resolveExistingJobDir(cleaned);
  if (!jobDir) return null;

  const linkPath = path.join(jobDir, OFFER_LINK_FILENAME);
  if (fs.existsSync(linkPath)) {
    try {
      return JSON.parse(fs.readFileSync(linkPath, 'utf-8')) as RssOfferLinkRecord;
    } catch {
      // fall back to publisher-meta.json
    }
  }
  const pubMeta = readPublisherMeta(cleaned);
  return (pubMeta?.offerLink as RssOfferLinkRecord | undefined) ?? null;
}

export async function linkRssFactsToOfferCatalog(params: {
  jobId?: string;
  articleTitle: string;
  articleUrl?: string;
  articleSummary?: string;
  articleCategory?: string;
  articleFacts?: string[];
  newsFacts?: NewsFactItem[];
  offerMode?: OfferIntegrationMode;
  ctaModeOverride?: CtaDecisionMode;
  lockedOfferId?: string;
  lockedCategoryId?: string;
  allowConditionalOffer60To79?: boolean;
  forceRefreshCatalog?: boolean;
  skipRemoteFreshnessCheck?: boolean;
  freshnessFetchFn?: FreshnessFetchFn;
  catalog?: UnifiedOfferCatalog;
  persistToJob?: boolean;
}): Promise<{
  linkRecord: RssOfferLinkRecord;
  structuredCatalogCount: number;
  snapshot: OfferDecisionSnapshot | null;
  structuredOffer: StructuredOfferSnapshot | null;
  offerRelevance: OfferRelevanceAssessment | null;
}> {
  const catalog =
    params.catalog ??
    (await getUnifiedOfferCatalog(Boolean(params.forceRefreshCatalog), {
      persistDiskCache: Boolean(params.forceRefreshCatalog),
    }));

  const newsFacts =
    Array.isArray(params.newsFacts) && params.newsFacts.length > 0
      ? params.newsFacts
      : buildStructuredNewsFacts({
          articleTitle: params.articleTitle,
          articleUrl: params.articleUrl,
          articleFacts: params.articleFacts,
          summary: params.articleSummary,
          source: isValidHttpSourceUrl(params.articleUrl) ? 'bankier-rss' : 'manual',
        });

  const resolvedSourceUrl =
    (isValidHttpSourceUrl(params.articleUrl) ? params.articleUrl!.trim() : '') ||
    newsFacts.find((f) => isValidHttpSourceUrl(f.source_url))?.source_url ||
    '';

  const topicTag = assignTopicTagFromEditorialFacts({
    articleTitle: params.articleTitle,
    articleSummary: params.articleSummary,
    articleCategory: params.articleCategory,
    newsFacts,
  });

  if (!isValidHttpSourceUrl(resolvedSourceUrl) || newsFacts.length === 0) {
    const blockedRecord: RssOfferLinkRecord = {
      ...(params.jobId && JOB_ID_RE.test(params.jobId) ? { job_id: params.jobId } : {}),
      source_url: resolvedSourceUrl,
      topic_tag: topicTag,
      offer_id: null,
      bank: null,
      product: null,
      category: null,
      url: null,
      offer_updated_at: null,
      match_score: 0,
      threshold_applied: PRODUCT_CARD_THRESHOLD,
      validation_status: 'blocked_missing_source',
      validation_reason: !isValidHttpSourceUrl(resolvedSourceUrl)
        ? 'STOP: brak poprawnego source_url artykułu RSS. Nie łączę oferty bez zweryfikowanego źródła.'
        : 'STOP: brak faktów wyodrębnionych z artykułu RSS.',
      cta_mode: 'neutral_cta',
      requires_human_confirmation: false,
      confirmed_by_user: false,
      editorial_facts: {
        source_url: resolvedSourceUrl,
        topic_tag: topicTag,
        facts: newsFacts,
      },
      commercial_block: {
        mode: 'neutral_cta',
        offer_id: null,
        bank: null,
        product: null,
        url: null,
        placement: 'end_card_and_metadata_only',
        affiliate_disclosure: null,
        pinned_comment_notice: null,
        metadata_note: 'Blok ofertowy wstrzymany — brak zweryfikowanego źródła RSS.',
      },
      source_version: catalog.sourceVersion,
      linked_at: new Date().toISOString(),
    };
    if (params.jobId && params.persistToJob !== false) {
      saveOfferLinkForJob(params.jobId, blockedRecord, true);
    }
    return {
      linkRecord: blockedRecord,
      structuredCatalogCount: catalog.offers.length,
      snapshot: null,
      structuredOffer: null,
      offerRelevance: null,
    };
  }

  const resolved = await resolveOfferDecisionSnapshot({
    articleTitle: params.articleTitle,
    articleSummary: params.articleSummary || newsFacts.map((f) => f.claim).join(' '),
    articleCategory: params.articleCategory || topicTag,
    offerMode: params.offerMode,
    ctaModeOverride: params.ctaModeOverride,
    lockedOfferId: params.lockedOfferId,
    lockedCategoryId: params.lockedCategoryId,
    allowConditionalOffer60To79: Boolean(params.allowConditionalOffer60To79),
    forceRefreshCatalog: Boolean(params.forceRefreshCatalog),
    skipRemoteFreshnessCheck: params.skipRemoteFreshnessCheck,
    freshnessFetchFn: params.freshnessFetchFn,
    catalog,
  });

  const topProductCandidate =
    resolved.candidates.find((c) => c.ctaMode === 'product_card') ?? null;

  const linkRecord = buildOfferLinkRecordFromResolution({
    jobId: params.jobId,
    sourceUrl: resolvedSourceUrl,
    topicTag,
    newsFacts,
    snapshot: resolved.snapshot,
    structuredOffer: resolved.structuredOffer,
    offerRelevance: resolved.offerRelevance,
    catalog: resolved.catalog,
    confirmedByUser: Boolean(params.allowConditionalOffer60To79),
    topCandidateOfferId: topProductCandidate?.offerId ?? null,
    topCandidateScore: topProductCandidate?.fitScore ?? null,
  });

  if (params.jobId && params.persistToJob !== false) {
    saveOfferLinkForJob(params.jobId, linkRecord, true);
  }

  return {
    linkRecord,
    structuredCatalogCount: resolved.catalog.offers.length,
    snapshot: resolved.snapshot,
    structuredOffer: resolved.structuredOffer,
    offerRelevance: resolved.offerRelevance,
  };
}
