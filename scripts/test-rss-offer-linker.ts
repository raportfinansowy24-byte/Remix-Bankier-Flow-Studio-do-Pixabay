import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  assignTopicTagFromEditorialFacts,
  buildOfferLinkRecordFromResolution,
  buildStructuredOfferCatalogItems,
  isValidOfferLinkRecord,
  linkRssFactsToOfferCatalog,
  OFFER_LINK_FILENAME,
  PARTNER_CATALOG_DOMAIN,
  readOfferLinkForJob,
  saveOfferLinkForJob,
} from '../server/rssOfferLinker.ts';
import {
  CONDITIONAL_PRODUCT_CARD_THRESHOLD,
  PRODUCT_CARD_THRESHOLD,
  type UnifiedOfferCatalog,
} from '../server/offerDecision.ts';
import { getJobDir, readPublisherMeta } from '../server/videoAssembly.ts';
import type {
  OfferDecisionSnapshot,
  OfferRelevanceAssessment,
  StructuredOfferSnapshot,
  UnifiedOfferRecord,
} from '../src/types.ts';
import path from 'node:path';

async function main() {
  const catalogPath = path.join(process.cwd(), 'data', 'unified-offer-catalog.json');
  const realCatalog = JSON.parse(fs.readFileSync(catalogPath, 'utf-8')) as UnifiedOfferCatalog;

  // 1. Structured catalog projection checks
  const structuredItems = buildStructuredOfferCatalogItems(realCatalog);
  assert.ok(structuredItems.length >= 100, `Expected >=100 structured catalog offers, got ${structuredItems.length}`);
  assert.equal(PARTNER_CATALOG_DOMAIN, 'toomasz-money.oferty-kredytowe.pl');
  const firstOffer = structuredItems[0];
  assert.ok(firstOffer.offer_id.length > 0, 'offer_id must be non-empty');
  assert.ok(firstOffer.bank.length > 0, 'bank must be non-empty');
  assert.ok(firstOffer.product.length > 0, 'product must be non-empty');
  assert.ok(firstOffer.category.length > 0, 'category must be non-empty');
  assert.ok(firstOffer.updated_at.length > 0, 'updated_at must be non-empty');
  assert.ok(firstOffer.base_score >= 0 && firstOffer.base_score <= 100, 'base_score must be 0..100');
  assert.equal(firstOffer.partner_domain, 'toomasz-money.oferty-kredytowe.pl');

  // 2. Topic tag classification strictly from editorial RSS facts
  assert.equal(
    assignTopicTagFromEditorialFacts({
      articleTitle: 'Nowe składki ZUS od 2026 roku — przedsiębiorcy zapłacą więcej',
      articleSummary: 'Wzrost podstawy składek społecznych i emerytalnych.',
    }),
    'zus_emerytury',
  );
  assert.equal(
    assignTopicTagFromEditorialFacts({
      articleTitle: 'Zmiany w PIT i kwocie wolnej od podatku',
      articleSummary: 'Ministerstwo Finansów publikuje projekt zmian podatkowych.',
    }),
    'podatki_pit',
  );
  assert.equal(
    assignTopicTagFromEditorialFacts({
      articleTitle: 'Kredyt hipoteczny: spadek oprocentowania i wkład własny',
      articleSummary: 'Nowe warunki na rynku nieruchomości i stała stopa procentowa.',
    }),
    'kredyt_hipoteczny',
  );
  assert.equal(
    assignTopicTagFromEditorialFacts({
      articleTitle: 'Najlepsze lokaty bankowe na nowe środki w grudniu',
      articleSummary: 'Oprocentowanie depozytów i kont oszczędnościowych rośnie.',
    }),
    'lokata_oszczednosci',
  );
  assert.equal(
    assignTopicTagFromEditorialFacts({
      articleTitle: 'Kredyt gotówkowy: jak zmieniło się RRSO i prowizja',
      articleSummary: 'Pożyczka konsumencka w świetle danych BIK.',
    }),
    'kredyt_gotowkowy',
  );
  assert.equal(
    assignTopicTagFromEditorialFacts({
      articleTitle: 'Ogólna informacja o pogodzie w Europie',
      articleSummary: 'Brak powiązań z produktami bankowymi.',
    }),
    'inne_finanse',
  );

  // 3. Missing source_url -> blocked_missing_source (no fake URL, neutral)
  const blockedResult = await linkRssFactsToOfferCatalog({
    articleTitle: 'Zmiany w kredytach gotówkowych 2026',
    articleSummary: 'RRSO wzrosło o 0,5 p.p.',
    catalog: realCatalog,
    skipRemoteFreshnessCheck: true,
    persistToJob: false,
  });
  assert.equal(blockedResult.linkRecord.validation_status, 'blocked_missing_source');
  assert.equal(blockedResult.linkRecord.cta_mode, 'neutral_cta');
  assert.equal(blockedResult.linkRecord.offer_id, null);
  assert.equal(blockedResult.linkRecord.url, null);
  assert.equal(blockedResult.linkRecord.commercial_block.affiliate_disclosure, null);

  // 4. Strong fresh match (>= 80) -> approved_auto + separated facts vs commercial block
  const sampleOffer: UnifiedOfferRecord =
    realCatalog.offers.find((o) => o.enabled && o.providerName && o.canonicalUrl) ?? realCatalog.offers[0];
  const nowIso = new Date().toISOString();
  const strongSnapshot: OfferDecisionSnapshot = {
    id: sampleOffer.id,
    offerId: sampleOffer.id,
    ctaMode: 'product_card',
    displayLabel: sampleOffer.title,
    displayBenefit: 'Aktualne warunki oferty',
    displayValue: '5,2%',
    displayCta: 'Sprawdź ofertę',
    canonicalUrl: sampleOffer.canonicalUrl || 'https://toomasz-money.oferty-kredytowe.pl/test',
    fitScore: PRODUCT_CARD_THRESHOLD + 6,
    thresholdApplied: PRODUCT_CARD_THRESHOLD,
    fitReason: 'Silne i aktualne dopasowanie tematyczne.',
    source: 'offers-feed',
    snapshotCreatedAt: nowIso,
    updatedAt: sampleOffer.updatedAt,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    isStale: false,
    sourceVersion: realCatalog.sourceVersion,
    affiliateDisclosureNotice: 'Link partnerski (afiliacja).',
  };
  const strongStructured: StructuredOfferSnapshot = {
    offer_id: sampleOffer.id,
    provider: sampleOffer.providerName || 'Bank Testowy',
    product_type: sampleOffer.category,
    value: 5.2,
    unit: '%',
    conditions: ['Nowe środki'],
    fees: [],
    exclusions: [],
    source_url: strongSnapshot.canonicalUrl,
    retrieved_at: sampleOffer.updatedAt,
    valid_until: null,
    freshness_status: 'fresh',
    freshness_checked_at: nowIso,
    completeness_ok: true,
    source_version: realCatalog.sourceVersion,
  };
  const strongRelevance: OfferRelevanceAssessment = {
    score: PRODUCT_CARD_THRESHOLD + 6,
    band: 'approved_candidate',
    dimensions: {
      thematicFit: 28,
      viewerProblemFit: 22,
      freshnessAndCompleteness: 18,
      conditionsNarrability: 10,
      ctaAlignment: 8,
    },
    blockingReasons: [],
    requiresHumanConfirmation: false,
  };
  const approvedRecord = buildOfferLinkRecordFromResolution({
    sourceUrl: 'https://www.bankier.pl/wiadomosc/test-rss-approved-123456.html',
    topicTag: 'lokata_oszczednosci',
    newsFacts: [
      {
        fact_id: 'fact_1',
        claim: 'Średnie oprocentowanie lokat wynosi 5,2% w skali roku.',
        source_name: 'Bankier.pl',
        source_url: 'https://www.bankier.pl/wiadomosc/test-rss-approved-123456.html',
        publication_date: nowIso,
        retrieved_at: nowIso,
        verification_status: 'verified_source',
      },
    ],
    snapshot: strongSnapshot,
    structuredOffer: strongStructured,
    offerRelevance: strongRelevance,
    catalog: realCatalog,
  });
  assert.equal(approvedRecord.validation_status, 'approved_auto');
  assert.equal(approvedRecord.cta_mode, 'product_card');
  assert.equal(approvedRecord.offer_id, sampleOffer.id);
  assert.equal(approvedRecord.requires_human_confirmation, false);
  assert.equal(approvedRecord.commercial_block.placement, 'end_card_and_metadata_only');
  assert.ok(approvedRecord.commercial_block.affiliate_disclosure?.length, 'Affiliate disclosure must be explicit');
  assert.ok(approvedRecord.commercial_block.pinned_comment_notice?.includes('Link partnerski'), 'Pinned comment must carry disclosure');
  assert.equal(approvedRecord.editorial_facts.facts.length, 1);
  assert.equal(isValidOfferLinkRecord(approvedRecord), true);

  // 5. Uncertain match (60..79) without confirmation -> requires_confirmation, downgraded off product_card
  const uncertainScore = CONDITIONAL_PRODUCT_CARD_THRESHOLD + 8;
  const uncertainRecord = buildOfferLinkRecordFromResolution({
    sourceUrl: 'https://www.bankier.pl/wiadomosc/test-rss-uncertain-123456.html',
    topicTag: 'kredyt_gotowkowy',
    newsFacts: [
      {
        fact_id: 'fact_1',
        claim: 'Banki podnoszą marże przy pożyczkach krótkoterminowych.',
        source_name: 'Bankier.pl',
        source_url: 'https://www.bankier.pl/wiadomosc/test-rss-uncertain-123456.html',
        publication_date: nowIso,
        retrieved_at: nowIso,
        verification_status: 'verified_source',
      },
    ],
    snapshot: {
      ...strongSnapshot,
      fitScore: uncertainScore,
      ctaMode: 'category_or_calculator_card',
      calculatorId: 'kalkulator-kredytowy',
      displayLabel: 'Porównanie kredytów na RF24',
      canonicalUrl: 'https://raport-finansowy24.pl/kalkulator-kredytu-gotowkowego',
    },
    structuredOffer: strongStructured,
    offerRelevance: {
      ...strongRelevance,
      score: uncertainScore,
      band: 'requires_confirmation',
      requiresHumanConfirmation: true,
    },
    catalog: realCatalog,
    confirmedByUser: false,
  });
  assert.equal(uncertainRecord.validation_status, 'requires_confirmation');
  assert.equal(uncertainRecord.requires_human_confirmation, true);
  assert.equal(uncertainRecord.cta_mode, 'category_or_calculator_card');
  assert.equal(uncertainRecord.commercial_block.affiliate_disclosure, null);

  // 6. ZUS / PIT editorial news -> fallback_rf24_calculator on raport-finansowy24.pl
  const zusResult = await linkRssFactsToOfferCatalog({
    articleTitle: 'Nowe składki ZUS w 2026 roku — ile zapłacą przedsiębiorcy?',
    articleUrl: 'https://www.bankier.pl/wiadomosc/zus-skladki-2026-test.html',
    articleSummary: 'Składki społeczne ZUS wzrosną w 2026 roku o 8,6% według projektu budżetu.',
    catalog: realCatalog,
    skipRemoteFreshnessCheck: true,
    persistToJob: false,
  });
  assert.equal(zusResult.linkRecord.topic_tag, 'zus_emerytury');
  assert.ok(
    zusResult.linkRecord.validation_status === 'fallback_rf24_calculator' ||
      zusResult.linkRecord.validation_status === 'fallback_neutral',
    `Unexpected ZUS validation_status: ${zusResult.linkRecord.validation_status}`,
  );
  if (zusResult.linkRecord.url) {
    assert.ok(
      zusResult.linkRecord.url.includes('raport-finansowy24.pl'),
      `Expected RF24 URL for ZUS fallback, got ${zusResult.linkRecord.url}`,
    );
  }

  // 7. Job persistence round-trip: offer-link.json + publisher-meta.json
  const tempJobId = `test_offer_link_${Date.now()}`;
  const tempJobDir = getJobDir(tempJobId);
  try {
    const saved = saveOfferLinkForJob(tempJobId, approvedRecord, true);
    assert.ok(saved, 'saveOfferLinkForJob should return stamped record');
    assert.equal(saved.job_id, tempJobId);

    const linkFilePath = path.join(tempJobDir, OFFER_LINK_FILENAME);
    assert.ok(fs.existsSync(linkFilePath), 'offer-link.json should exist on disk');

    const loaded = readOfferLinkForJob(tempJobId);
    assert.ok(loaded, 'readOfferLinkForJob should recover saved record');
    assert.equal(loaded.source_url, approvedRecord.source_url);
    assert.equal(loaded.offer_id, approvedRecord.offer_id);
    assert.equal(loaded.match_score, approvedRecord.match_score);
    assert.equal(loaded.validation_status, approvedRecord.validation_status);

    const pubMeta = readPublisherMeta(tempJobId);
    assert.ok(pubMeta, 'publisher-meta.json should exist');
    assert.equal(pubMeta.source_url, approvedRecord.source_url);
    assert.equal(pubMeta.offer_id, approvedRecord.offer_id);
    assert.equal(pubMeta.match_score, approvedRecord.match_score);
    assert.equal(pubMeta.validation_status, approvedRecord.validation_status);

    // Malformed payload should be safely rejected without throwing
    const rejected = saveOfferLinkForJob(
      tempJobId,
      { source_url: 'https://example.com' } as never,
      false,
    );
    assert.equal(rejected, null, 'Malformed offerLink must be rejected safely');
  } finally {
    fs.rmSync(tempJobDir, { recursive: true, force: true });
  }

  console.log('OK: test-rss-offer-linker passed all assertions');
}

main().catch((err) => {
  console.error('FAIL: test-rss-offer-linker', err);
  process.exit(1);
});
