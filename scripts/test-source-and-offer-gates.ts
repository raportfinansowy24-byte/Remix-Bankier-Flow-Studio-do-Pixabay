import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildStructuredNewsFacts,
  isValidHttpSourceUrl,
  validateEditorialSourceGrounding,
} from '../server/editorialFacts.ts';
import {
  CATEGORY_CARD_THRESHOLD,
  CONDITIONAL_PRODUCT_CARD_THRESHOLD,
  PRODUCT_CARD_THRESHOLD,
  resolveOfferDecisionSyncFromCatalog,
  type UnifiedOfferCatalog,
} from '../server/offerDecision.ts';
import { verifyOfferFreshnessForPreRenderGate } from '../server/videoAssembly.ts';
import { validateEditorialCommercialClaims } from '../src/utils/claimValidator.ts';
import type { GeneratedScript, OfferRelevanceAssessment, StructuredOfferSnapshot } from '../src/types.ts';

function makeBaseOffer(): StructuredOfferSnapshot {
  const now = new Date().toISOString();
  return {
    offer_id: 'offer-test-loan',
    provider: 'PKO BP',
    provider_id: 'pko-bp',
    product_type: 'kredyt-gotowkowy',
    value: 11.49,
    unit: '%',
    conditions: ['Dla nowych klientów'],
    fees: ['Prowizja 0%'],
    exclusions: ['Wymagana zdolność kredytowa'],
    source_url: 'https://raport-finansowy24.pl/pozyczki/pko',
    retrieved_at: now,
    valid_until: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    freshness_status: 'fresh',
    freshness_checked_at: now,
    completeness_ok: true,
    match_resolution_status: 'matched_exact_url',
  };
}

function makeScriptWithRelevance(offerRelevance: OfferRelevanceAssessment): GeneratedScript {
  const now = new Date().toISOString();
  return {
    scriptTitle: 'Test pożyczki',
    sourceLabel: 'Bankier.pl',
    totalDurationSec: 20,
    schemaVersion: 'v2_editorial_commercial',
    hookAnalysis: {
      formulaUsed: 'mistake_warning',
      formulaLabel: 'Ostrzeżenie',
      formatUsed: 'ostrzezenie_przed_bledem',
      formatLabel: 'Ostrzeżenie',
      hookText: 'RRSO 11,49%',
      wordCount: 5,
      hasConcreteNumber: true,
      triggersUsed: ['strata'],
      viralComplianceNote: 'Test zgodny z zasadami.',
    },
    offerDecisionSnapshot: {
      id: 'snap-1',
      ctaMode: 'product_card',
      offerId: 'offer-test-loan',
      fitScore: offerRelevance.score,
      thresholdApplied: PRODUCT_CARD_THRESHOLD,
      fitReason: 'Test',
      canonicalUrl: 'https://raport-finansowy24.pl/pozyczki/pko',
      displayLabel: 'Pożyczka PKO',
      displayBenefit: 'Sprawdź warunki',
      displayValue: 'RRSO 11,49%',
      displayCta: 'Sprawdź',
      sourceVersion: 'v1',
      source: 'comparator',
      snapshotCreatedAt: now,
      updatedAt: now,
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      isStale: false,
    },
    newsFacts: [
      {
        fact_id: 'nf-1',
        claim: 'Średnie RRSO wzrosło do 11,49% w bankach.',
        numeric_tokens: [{ value: 11.49, unit: '%', raw: '11,49%' }],
        source_name: 'Bankier.pl',
        source_url: 'https://www.bankier.pl/wiadomosc/test.html',
        publication_date: now,
        retrieved_at: now,
        verification_status: 'verified_source',
      },
    ],
    structuredOffer: makeBaseOffer(),
    offerRelevance,
    calculation: null,
    matchedOffer: null,
    ctaAlternatives: [],
    clips: [
      {
        index: 1,
        startSec: 0,
        endSec: 5,
        targetDurationSec: 5,
        role: 'hook',
        roleLabel: 'Hook',
        sceneRole: 'hook',
        dataOrigin: 'news',
        factIds: ['nf-1'],
        visualCriteriaPl: 'Bankier sprawdza oprocentowanie',
        negativeExclusions: [],
        stockSearchQueries: { specific: 'finance', metaphor: 'money', broad: 'bank' },
        onScreenText: 'RRSO 11,49%',
        voiceoverPl: 'Średnie RRSO wynosi teraz 11,49%.',
        estimatedSpeechSec: 4,
      },
    ],
    fullVoiceoverPl: 'Średnie RRSO wynosi teraz 11,49%.',
    groundingSources: [],
    groundedFactsSummary: '',
    socialMeta: {
      tiktok: { caption: 'Opis', hashtags: ['#finanse'] },
      youtubeShorts: { title: 'Test', caption: 'Opis', hashtags: ['#finanse'] },
      instagramReels: { caption: 'Opis', hashtags: ['#finanse'] },
    },
  };
}

async function run() {
  // 1. Thresholds MUST NOT be lowered
  assert.equal(PRODUCT_CARD_THRESHOLD, 80);
  assert.equal(CONDITIONAL_PRODUCT_CARD_THRESHOLD, 60);
  assert.equal(CATEGORY_CARD_THRESHOLD, 40);

  // 2. URL validation & RSS-first grounding checks
  assert.equal(isValidHttpSourceUrl('https://www.bankier.pl/wiadomosc/abc.html'), true);
  assert.equal(isValidHttpSourceUrl('javascript:alert(1)'), false);
  assert.equal(isValidHttpSourceUrl(''), false);

  assert.equal(validateEditorialSourceGrounding({ newsFacts: [] }).code, 'MISSING_SOURCE');

  const missingUrlFacts = buildStructuredNewsFacts({
    articleTitle: 'RPP zostawiła stopy na poziomie 5,75%',
    articleUrl: '',
    sourceName: '',
    summary: 'Rada Polityki Pieniężnej utrzymała stopę referencyjną na poziomie 5,75%.',
    source: 'manual',
  });
  assert.equal(
    validateEditorialSourceGrounding({ newsFacts: missingUrlFacts }).code,
    'INVALID_FACT_SOURCE',
  );

  const noNumbersFacts = buildStructuredNewsFacts({
    articleTitle: 'Komentarz o sytuacji na rynku bankowym',
    articleUrl: 'https://www.bankier.pl/wiadomosc/komentarz.html',
    sourceName: 'Bankier.pl',
    summary: 'Eksperci omawiają ostrożne nastroje klientów wobec zmian w sektorze bankowym.',
    source: 'bankier-rss',
  });
  assert.equal(
    validateEditorialSourceGrounding({ newsFacts: noNumbersFacts }).code,
    'MISSING_NUMERIC_DATA',
  );
  assert.equal(
    validateEditorialSourceGrounding({ newsFacts: noNumbersFacts, hasValidCalculation: true }).ok,
    true,
  );

  const validFacts = buildStructuredNewsFacts({
    articleTitle: 'Stopy procentowe bez zmian na poziomie 5,75%',
    articleUrl: 'https://www.bankier.pl/wiadomosc/stopy.html',
    sourceName: 'Bankier.pl',
    summary: 'RPP utrzymała główną stopę referencyjną na poziomie 5,75%.',
    source: 'bankier-rss',
  });
  const okCheck = validateEditorialSourceGrounding({ newsFacts: validFacts });
  assert.equal(okCheck.ok, true);
  assert.ok(okCheck.numericTokenCount >= 1);

  // 3. Static audit: gemini.ts must NOT fabricate fallback Bankier URL and must enforce RSS-first grounding
  const geminiSource = readFileSync(new URL('../server/gemini.ts', import.meta.url), 'utf8');
  assert.equal(
    /articleUrl:\s*req\.articleUrl\s*\|\|\s*'https:\/\/www\.bankier\.pl'/.test(geminiSource),
    false,
    'gemini.ts must never fabricate a fallback source URL',
  );
  assert.match(geminiSource, /validateEditorialSourceGrounding\(/);
  assert.match(geminiSource, /groundingStatus:\s*'not_requested'/);

  // 4. Tampered/low-score/blocked/unconfirmed offers MUST be blocked by both claimValidator & pre-render gate
  const baseDims = {
    thematicFit: 15,
    viewerProblemFit: 10,
    freshnessAndCompleteness: 20,
    conditionsNarrability: 10,
    ctaAlignment: 5,
  };
  const blockedOfferCases: Array<{ label: string; rel: OfferRelevanceAssessment }> = [
    {
      label: 'score < 60 even if tampered band=approved_candidate & confirmedByUser=true',
      rel: {
        score: 55,
        band: 'approved_candidate',
        dimensions: baseDims,
        blockingReasons: [],
        requiresHumanConfirmation: false,
        confirmedByUser: true,
      },
    },
    {
      label: 'blockingReasons non-empty even if score=90 & confirmedByUser=true',
      rel: {
        score: 90,
        band: 'approved_candidate',
        dimensions: baseDims,
        blockingReasons: ['Brak potwierdzonej tożsamości dostawcy'],
        requiresHumanConfirmation: false,
        confirmedByUser: true,
      },
    },
    {
      label: 'score 60-79 without confirmation even if tampered band=approved_candidate',
      rel: {
        score: 72,
        band: 'approved_candidate',
        dimensions: baseDims,
        blockingReasons: [],
        requiresHumanConfirmation: false,
        confirmedByUser: false,
      },
    },
    {
      label: 'band=rejected',
      rel: {
        score: 40,
        band: 'rejected',
        dimensions: baseDims,
        blockingReasons: ['Słabe dopasowanie'],
        requiresHumanConfirmation: false,
        confirmedByUser: false,
      },
    },
  ];

  for (const tc of blockedOfferCases) {
    const script = makeScriptWithRelevance(tc.rel);
    const report = validateEditorialCommercialClaims(script);
    assert.equal(report.passed, false, `claimValidator must block: ${tc.label}`);
    assert.ok(
      report.issues.some((i) => i.code === 'OFFER_NOT_FRESH_AT_GATE' && i.severity === 'critical'),
      `Expected OFFER_NOT_FRESH_AT_GATE for: ${tc.label}`,
    );

    await assert.rejects(
      () =>
        verifyOfferFreshnessForPreRenderGate({
          snapshot: script.offerDecisionSnapshot,
          structuredOffer: script.structuredOffer,
          offerRelevance: tc.rel,
        }),
      /QA_BLOCKED:/,
      `verifyOfferFreshnessForPreRenderGate must block: ${tc.label}`,
    );
  }

  // 5. Locked uncertain offer (60-79) without confirmation falls back to RF24 calculator with explicit reason
  const nowIso = new Date().toISOString();
  const catalog: UnifiedOfferCatalog = {
    comparatorBaseUrl: 'https://raport-finansowy24.pl',
    comparatorAvailable: true,
    sourceVersion: 'test-v1',
    updatedAt: nowIso,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    offers: [
      {
        id: 'offer-mid-pko',
        title: 'Pożyczka gotówkowa PKO',
        providerName: 'PKO BP',
        providerId: 'pko-bp',
        category: 'kredyt-gotowkowy',
        categoryLabel: 'Kredyty gotówkowe',
        canonicalUrl: 'https://raport-finansowy24.pl/pozyczki/pko',
        internalTrackingUrl: 'https://raport-finansowy24.pl/go/pko',
        partnerDomain: 'raport-finansowy24.pl',
        keyBenefit: 'RRSO 11,49% bez prowizji',
        highlights: ['RRSO 11,49%', 'Prowizja 0%'],
        rrsoPercent: 11.49,
        conditions: ['Dla nowych klientów'],
        fees: ['0% prowizji'],
        exclusions: ['Wymagana zdolność kredytowa'],
        newsKeywords: ['pożycz', 'kredyt', 'raty'],
        enabled: true,
        confirmedMetrics: true,
        matchResolutionStatus: 'matched_exact_url',
        sourceVersion: 'test-v1',
        updatedAt: nowIso,
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        source: 'comparator',
      },
    ],
  };

  const lockedUnconfirmedFallback = resolveOfferDecisionSyncFromCatalog({
    catalog,
    articleTitle: 'RPP o stopach procentowych i kosztach nowej pożyczki',
    articleSummary: 'Decyzja NBP wpływa na oprocentowanie w bankach i raty nowych umów.',
    articleCategory: 'finanse',
    lockedOfferId: 'offer-mid-pko',
    allowConditionalOffer60To79: false,
  });
  assert.notEqual(lockedUnconfirmedFallback.snapshot.ctaMode, 'product_card');
  assert.equal(lockedUnconfirmedFallback.snapshot.ctaMode, 'category_or_calculator_card');
  assert.equal(lockedUnconfirmedFallback.structuredOffer, null);
  assert.match(lockedUnconfirmedFallback.snapshot.canonicalUrl, /^https:\/\/raport-finansowy24\.pl\//);
  assert.match(lockedUnconfirmedFallback.snapshot.fitReason, /wymaga ręcznej akceptacji.*RF24/i);

  // 6. A locked product must still be rejected when the article is about tax,
  // even if the offer itself is fresh and otherwise fully confirmed.
  const taxTopicWithLoan = resolveOfferDecisionSyncFromCatalog({
    catalog,
    articleTitle: 'Nowy podatek dla bogatych — co czeka klasę średnią?',
    articleSummary: 'Projekt zmian podatkowych zmienia zasady rozliczeń i progi dla podatników.',
    articleCategory: 'finanse',
    lockedOfferId: 'offer-mid-pko',
    ctaModeOverride: 'product_card',
  });
  assert.notEqual(taxTopicWithLoan.snapshot.ctaMode, 'product_card');
  assert.equal(taxTopicWithLoan.structuredOffer, null);
  assert.match(taxTopicWithLoan.snapshot.fitReason, /nie pasuje bezpośrednio do tematu/i);

  console.log('ALL SOURCE GROUNDING & OFFER QUALITY GATE TESTS PASSED!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
