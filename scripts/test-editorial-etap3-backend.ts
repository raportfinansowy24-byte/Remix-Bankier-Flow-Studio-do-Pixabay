import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDeterministicCalculation } from '../server/financialCalculator.ts';
import { clearFreshnessGuardCache, toStructuredOfferSnapshot } from '../server/freshnessGuard.ts';
import { isEditorialCommercialV2Enabled } from '../server/gemini.ts';
import {
  AFFILIATE_CAPTION_DISCLOSURE_NOTICE,
  AFFILIATE_ENDCARD_DISCLOSURE_LABEL,
  assessOfferRelevance,
  clearUnifiedCatalogCache,
  resolveOfferDecisionSnapshot,
  resolveOfferDecisionSyncFromCatalog,
  type UnifiedOfferCatalog,
} from '../server/offerDecision.ts';
import { verifyOfferFreshnessForPreRenderGate } from '../server/videoAssembly.ts';
import { type UnifiedOfferRecord } from '../src/types.ts';
import { evaluatePreRenderQa } from '../src/utils/scriptQa.ts';

function sha256FileIfExists(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeFreshLoanOffer(overrides: Partial<UnifiedOfferRecord> = {}): UnifiedOfferRecord {
  return {
    id: 'm2m-680',
    title: 'PKO Bank Polski - Pożyczka gotówkowa',
    category: 'kredyt-gotowkowy',
    categoryLabel: 'Kredyty gotówkowe',
    source: 'comparator',
    enabled: true,
    canonicalUrl: 'https://raport-finansowy24.pl/pozyczki/pko-bp',
    internalTrackingUrl: 'https://tmlead.pl/redirect/388900_680',
    partnerDomain: 'raport-finansowy24.pl',
    providerId: 'pko-bp',
    providerName: 'PKO Bank Polski',
    confirmedMetrics: true,
    matchResolutionStatus: 'matched_provider_product',
    keyBenefit: 'RRSO 11,49%, 0% prowizji przy wniosku online, kwota od 1500 zł',
    highlights: [
      'RRSO 11,49% dla nowych i obecnych klientów PKO Banku Polskiego',
      'Warunek: wniosek online, kwota od 1500 zł do 300 000 zł',
      'Prowizja 0% wyłącznie w ofercie internetowej',
    ],
    conditions: ['Wniosek online w kanałach zdalnych', 'Minimalna kwota pożyczki 1500 zł'],
    fees: ['0% prowizji online'],
    exclusions: ['Nie dotyczy konsolidacji zobowiązań w PKO BP'],
    validUntil: '2027-12-31T23:59:59.000Z',
    expiresAt: '2027-12-31T23:59:59.000Z',
    sourceVersion: 'cat-test-etap33',
    newsKeywords: ['pożyczka gotówkowa', 'kredyt gotówkowy', 'rata', 'rrso', 'stopy procentowe', 'pko'],
    rrsoPercent: 11.49,
    updatedAt: '2026-12-16T09:00:00.000Z',
    ...overrides,
  };
}

function makeCatalog(offers: UnifiedOfferRecord[], overrides: Partial<UnifiedOfferCatalog> = {}): UnifiedOfferCatalog {
  return {
    comparatorBaseUrl: 'https://raport-finansowy24.pl',
    comparatorAvailable: true,
    offers,
    sourceVersion: 'cat-test-etap33',
    updatedAt: '2026-12-16T09:30:00.000Z',
    expiresAt: '2027-12-31T23:59:59.000Z',
    ...overrides,
  };
}

async function main() {
  const repoCatalogPath = path.join(process.cwd(), 'data', 'unified-offer-catalog.json');
  const repoCtrPath = path.join(process.cwd(), 'data', 'affiliate-ctr.json');
  const beforeCatalogSha = sha256FileIfExists(repoCatalogPath);
  const beforeCtrSha = sha256FileIfExists(repoCtrPath);
  const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf24-etap3-catalog-'));
  const prevCachePathEnv = process.env.UNIFIED_CATALOG_CACHE_PATH;
  process.env.UNIFIED_CATALOG_CACHE_PATH = path.join(tmpCacheDir, 'unified-offer-catalog.json');

  try {
    clearUnifiedCatalogCache();
    clearFreshnessGuardCache();

  // 1. Feature flag toggle test
  const prevFlag = process.env.EDITORIAL_COMMERCIAL_INTELLIGENCE_V2;
  delete process.env.EDITORIAL_COMMERCIAL_INTELLIGENCE_V2;
  assert.equal(isEditorialCommercialV2Enabled(), true);
  process.env.EDITORIAL_COMMERCIAL_INTELLIGENCE_V2 = 'false';
  assert.equal(isEditorialCommercialV2Enabled(), false);
  process.env.EDITORIAL_COMMERCIAL_INTELLIGENCE_V2 = '0';
  assert.equal(isEditorialCommercialV2Enabled(), false);
  process.env.EDITORIAL_COMMERCIAL_INTELLIGENCE_V2 = 'true';
  assert.equal(isEditorialCommercialV2Enabled(), true);
  if (prevFlag === undefined) delete process.env.EDITORIAL_COMMERCIAL_INTELLIGENCE_V2;
  else process.env.EDITORIAL_COMMERCIAL_INTELLIGENCE_V2 = prevFlag;

  // 2. assessOfferRelevance bands: 80-100 approved vs 60-79 conditional vs 0-59 rejected
  const strongOffer = makeFreshLoanOffer();
  const strongEval = assessOfferRelevance({
    offer: strongOffer,
    articleTitle: 'Pożyczka gotówkowa PKO i koszt raty przy RRSO 11,49%',
    articleSummary: 'Sprawdź jak stopy procentowe wpływają na kredyt gotówkowy i raty pożyczki.',
    articleCategory: 'kredyty',
    freshnessStatus: 'fresh',
  });
  assert.equal(strongEval.assessment.band, 'approved_candidate');
  assert.ok(strongEval.assessment.score >= 80, `Expected >=80, got ${strongEval.assessment.score}`);
  assert.equal(strongEval.assessment.requiresHumanConfirmation, false);
  assert.equal(strongEval.assessment.blockingReasons.length, 0);

  // 2b. Indirect macro/regulatory fit falling into 60-79 band (requires operator confirmation)
  const macroTitle = 'RPP o stopach procentowych i kosztach nowej pożyczki';
  const macroSummary = 'Decyzja NBP wpływa na oprocentowanie w bankach i raty nowych umów.';
  const midUnconfirmed = assessOfferRelevance({
    offer: strongOffer,
    articleTitle: macroTitle,
    articleSummary: macroSummary,
    articleCategory: 'finanse',
    freshnessStatus: 'fresh',
    confirmedByUser: false,
  });
  assert.equal(midUnconfirmed.assessment.band, 'requires_confirmation');
  assert.ok(
    midUnconfirmed.assessment.score >= 60 && midUnconfirmed.assessment.score <= 79,
    `Expected 60-79 score, got ${midUnconfirmed.assessment.score}`,
  );
  assert.equal(midUnconfirmed.assessment.requiresHumanConfirmation, true);

  // F.3: Confirmation CANNOT bypass hard gates (expired, unresolved bank, missing conditions)
  const confirmedButExpired = assessOfferRelevance({
    offer: strongOffer,
    articleTitle: macroTitle,
    articleSummary: macroSummary,
    freshnessStatus: 'expired',
    confirmedByUser: true,
  });
  assert.equal(confirmedButExpired.assessment.band, 'rejected');
  assert.ok(confirmedButExpired.assessment.blockingReasons.length > 0);

  const confirmedButUnresolved = assessOfferRelevance({
    offer: makeFreshLoanOffer({ matchResolutionStatus: 'unresolved_provider_or_conditions' }),
    articleTitle: 'Pożyczka gotówkowa PKO i koszt raty',
    articleSummary: 'Kredyt gotówkowy.',
    freshnessStatus: 'fresh',
    confirmedByUser: true,
  });
  assert.equal(confirmedButUnresolved.assessment.band, 'rejected');
  assert.ok(confirmedButUnresolved.assessment.blockingReasons.length > 0);

  const confirmedButUnconfirmedMetrics = assessOfferRelevance({
    offer: makeFreshLoanOffer({ confirmedMetrics: false }),
    articleTitle: 'Pożyczka gotówkowa PKO i koszt raty',
    articleSummary: 'Kredyt gotówkowy.',
    freshnessStatus: 'fresh',
    confirmedByUser: true,
  });
  assert.equal(confirmedButUnconfirmedMetrics.assessment.band, 'rejected');
  assert.ok(confirmedButUnconfirmedMetrics.assessment.blockingReasons.length > 0);

  // 3. resolveOfferDecisionSyncFromCatalog gating for 60-79 and F.6 disclosure metadata
  const strongCatalogDecision = resolveOfferDecisionSyncFromCatalog({
    catalog: makeCatalog([strongOffer]),
    articleTitle: 'Pożyczka gotówkowa PKO i koszt raty przy RRSO 11,49%',
    articleSummary: 'Porównanie kosztów i raty nowej pożyczki gotówkowej bez prowizji.',
    articleCategory: 'kredyty',
  });
  assert.equal(strongCatalogDecision.snapshot.ctaMode, 'product_card');
  assert.equal(
    strongCatalogDecision.snapshot.affiliateDisclosureLabel,
    AFFILIATE_ENDCARD_DISCLOSURE_LABEL,
  );
  assert.equal(
    strongCatalogDecision.snapshot.affiliateDisclosureNotice,
    AFFILIATE_CAPTION_DISCLOSURE_NOTICE,
  );
  assert.ok(strongCatalogDecision.structuredOffer);

  // Default (allowConditionalOffer60To79=false) excludes 60-79 offer from product_card
  const conditionalCatalog = makeCatalog([strongOffer]);
  const midDefaultExcluded = resolveOfferDecisionSyncFromCatalog({
    catalog: conditionalCatalog,
    articleTitle: macroTitle,
    articleSummary: macroSummary,
    articleCategory: 'finanse',
    allowConditionalOffer60To79: false,
  });
  assert.notEqual(
    midDefaultExcluded.snapshot.ctaMode,
    'product_card',
    '60-79 offer must be excluded by default when allowConditionalOffer60To79 is false',
  );
  assert.equal(midDefaultExcluded.structuredOffer, null);
  assert.equal(midDefaultExcluded.offerRelevance.band, 'requires_confirmation');

  // With explicit operator confirmation (allowConditionalOffer60To79=true), 60-79 offer unlocks if all hard gates pass
  const midConfirmedAllowed = resolveOfferDecisionSyncFromCatalog({
    catalog: conditionalCatalog,
    articleTitle: macroTitle,
    articleSummary: macroSummary,
    articleCategory: 'finanse',
    allowConditionalOffer60To79: true,
  });
  assert.equal(midConfirmedAllowed.snapshot.ctaMode, 'product_card');
  assert.equal(midConfirmedAllowed.offerRelevance.confirmedByUser, true);
  assert.ok(midConfirmedAllowed.structuredOffer);

    // 4. Async resolveOfferDecisionSnapshot downgrades product_card if Freshness Guard reports 404/expired
    const freshnessDowngrade = await resolveOfferDecisionSnapshot({
      catalog: makeCatalog([strongOffer]),
      articleTitle: 'Pożyczka gotówkowa PKO i koszt raty przy RRSO 11,49%',
      articleSummary: 'Stopy procentowe a kredyt gotówkowy.',
      articleCategory: 'kredyty',
      freshnessFetchFn: async () => ({
        ok: false,
        status: 404,
        text: async () => 'Not found',
      }),
    });
    assert.notEqual(
      freshnessDowngrade.snapshot.ctaMode,
      'product_card',
      'HTTP 404 on offer URL must downgrade product_card to category/calculator/neutral fallback',
    );

  // 5. evaluatePreRenderQa + verifyOfferFreshnessForPreRenderGate coupling
  const calc = createDeterministicCalculation({
    calculator_key: 'cash_loan_interest_estimate',
    input_values: { loanAmountPln: 20_000, annualRatePercent: 10.5, months: 36 },
    assumptions: ['Raty równe annuitetowe'],
  });
  assert.ok(calc);

  const validPreRenderQa = evaluatePreRenderQa({
    clips: [
      {
        index: 1,
        role: 'hook',
        sceneRole: 'hook',
        dataOrigin: 'editorial',
        targetDurationSec: 2.5,
        voiceoverPl: 'Stopy stoją, ale koszt pożyczki nie spada sam.',
        onScreenText: 'STOPY STOJĄ — A RATY?',
      },
      {
        index: 2,
        role: 'fact',
        sceneRole: 'news_fact',
        dataOrigin: 'news',
        factIds: ['nf-1'],
        targetDurationSec: 3.5,
        sourceLabel: 'Bankier.pl',
        voiceoverPl: 'Według Bankiera stopa NBP wynosi 5,75%.',
        onScreenText: 'STOPA NBP 5,75%',
      },
      {
        index: 3,
        role: 'proof',
        sceneRole: 'market_example',
        dataOrigin: 'offer',
        offerId: strongOffer.id,
        targetDurationSec: 3.5,
        sourceLabel: 'Katalog ofert',
        voiceoverPl: 'Przykładowo w ofercie PKO Bank Polski RRSO wynosi 11,49%.',
        onScreenText: 'PRZYKŁAD RYNKOWY: 11,49% RRSO',
      },
      {
        index: 4,
        role: 'context',
        sceneRole: 'conditions',
        dataOrigin: 'offer',
        offerId: strongOffer.id,
        protectedConditionSummary: 'Wniosek online i kwota od 1500 zł',
        targetDurationSec: 3.5,
        sourceLabel: 'Warunki oferty',
        voiceoverPl: 'Warunek to wniosek online i minimum 1500 zł.',
        onScreenText: 'WNIOSEK ONLINE · OD 1500 ZŁ',
      },
      {
        index: 5,
        role: 'payoff_cta',
        sceneRole: 'cta',
        dataOrigin: 'editorial',
        targetDurationSec: 3.5,
        voiceoverPl: 'Porównaj warunki oferty partnerskiej na raport-finansowy24.pl.',
        onScreenText: 'RAPORT-FINANSOWY24.PL',
      },
    ],
    hookFormula: 'contrarian',
    videoFormat: 'edukacja_rozrywka',
    triggersUsed: ['ciekawosc'],
    ctaMode: 'product_card',
    schemaVersion: 'v2_editorial_commercial',
    newsFacts: [
      {
        fact_id: 'nf-1',
        claim: 'Stopa NBP wynosi 5,75%.',
        numeric_tokens: [{ value: 5.75, unit: '%', raw: '5,75%' }],
        source_name: 'Bankier.pl',
        source_url: 'https://www.bankier.pl/wiadomosc/stopy.html',
        publication_date: '2026-12-16T08:00:00.000Z',
        retrieved_at: '2026-12-16T09:00:00.000Z',
        verification_status: 'verified_source',
      },
    ],
    structuredOffer: strongCatalogDecision.structuredOffer,
    offerRelevance: strongCatalogDecision.offerRelevance,
    offerDecisionSnapshot: strongCatalogDecision.snapshot,
    socialMeta: {
      tiktok: { caption: AFFILIATE_CAPTION_DISCLOSURE_NOTICE, hashtags: ['finanse'] },
      youtubeShorts: { title: 'Pożyczka', caption: AFFILIATE_CAPTION_DISCLOSURE_NOTICE, hashtags: ['finanse'] },
      instagramReels: { caption: AFFILIATE_CAPTION_DISCLOSURE_NOTICE, hashtags: ['finanse'] },
    },
  });
  // Every pre-render report carries the mandatory manual-MP4-review warning,
  // so a clean script lands on 'review' (not 'pass') with zero errors.
  assert.equal(validPreRenderQa.errors.length, 0, `Expected no errors: ${validPreRenderQa.errors.join(' | ')}`);
  assert.equal(validPreRenderQa.status, 'review');
  assert.ok(
    validPreRenderQa.warnings.some((w) => w.includes('ręczne obejrzenie gotowego MP4')),
    'Expected mandatory manual MP4 review warning',
  );
  assert.ok(validPreRenderQa.claimValidation?.passed);

  // Tampered calculation blocks evaluatePreRenderQa
  const tamperedPreRenderQa = evaluatePreRenderQa({
    clips: [
      {
        index: 1,
        role: 'hook',
        sceneRole: 'hook',
        dataOrigin: 'editorial',
        targetDurationSec: 2.5,
        voiceoverPl: 'Rata wyniesie 999 zł miesięcznie?',
        onScreenText: 'RATA 999 ZŁ?',
      },
      {
        index: 2,
        role: 'fact',
        sceneRole: 'news_fact',
        dataOrigin: 'news',
        factIds: ['nf-1'],
        targetDurationSec: 3.5,
        sourceLabel: 'Bankier.pl',
        voiceoverPl: 'Według Bankiera stopa NBP wynosi 5,75%.',
        onScreenText: 'STOPA NBP 5,75%',
      },
      {
        index: 3,
        role: 'proof',
        sceneRole: 'payoff',
        dataOrigin: 'calculation',
        calculationId: calc.calculation_id,
        targetDurationSec: 3.5,
        sourceLabel: 'Kalkulacja',
        voiceoverPl: 'Przy 20000 zł na 36 miesięcy rata to 999 zł.',
        onScreenText: 'RATA: 999 ZŁ',
      },
      {
        index: 4,
        role: 'payoff_cta',
        sceneRole: 'cta',
        dataOrigin: 'editorial',
        targetDurationSec: 3.5,
        voiceoverPl: 'Policz własną ratę w kalkulatorze na raport-finansowy24.pl.',
        onScreenText: 'RAPORT-FINANSOWY24.PL',
      },
    ],
    hookFormula: 'contrarian',
    videoFormat: 'edukacja_rozrywka',
    triggersUsed: ['ciekawosc'],
    ctaMode: 'category_or_calculator_card',
    schemaVersion: 'v2_editorial_commercial',
    newsFacts: [
      {
        fact_id: 'nf-1',
        claim: 'Stopa NBP wynosi 5,75%.',
        numeric_tokens: [{ value: 5.75, unit: '%', raw: '5,75%' }],
        source_name: 'Bankier.pl',
        source_url: 'https://www.bankier.pl/wiadomosc/stopy.html',
        publication_date: '2026-12-16T08:00:00.000Z',
        retrieved_at: '2026-12-16T09:00:00.000Z',
        verification_status: 'verified_source',
      },
    ],
    calculation: {
      ...calc,
      result: { ...calc.result, primary_value: 999 },
    },
  });
  assert.equal(tamperedPreRenderQa.status, 'blocked');
  assert.ok(
    tamperedPreRenderQa.errors.some((e) => e.includes('INVALID_OR_UNREPRODUCIBLE_CALCULATION')),
  );

  // Decision F.4: v1_legacy passes with warning when no stale product_card, blocks on stale product_card
  const legacyWarnQa = evaluatePreRenderQa({
    clips: [
      { index: 1, role: 'hook', targetDurationSec: 2.5, voiceoverPl: '60000 zł bez podatku?', onScreenText: '60 000 ZŁ?' },
      { index: 2, role: 'fact', targetDurationSec: 3.5, sourceLabel: 'Bankier.pl', voiceoverPl: 'To projekt ustawy bez podpisu.', onScreenText: 'PROJEKT USTAWY' },
      { index: 3, role: 'proof', targetDurationSec: 3.5, sourceLabel: 'Bankier.pl', voiceoverPl: 'Sprawdź wpływ na wypłatę.', onScreenText: 'WPŁYW NA WYPŁATĘ' },
      { index: 4, role: 'payoff_cta', targetDurationSec: 3.5, voiceoverPl: 'Policz w kalkulatorze na raport-finansowy24.pl.', onScreenText: 'RAPORT-FINANSOWY24.PL' },
    ],
    hookFormula: 'warning',
    videoFormat: 'ostrzezenie_przed_bledem',
    triggersUsed: ['ciekawosc'],
    ctaMode: 'category_or_calculator_card',
    schemaVersion: 'v1_legacy',
  });
  assert.notEqual(legacyWarnQa.status, 'blocked');
  assert.equal(legacyWarnQa.claimValidation?.legacyCompatibilityMode, true);
  assert.ok(legacyWarnQa.warnings.some((w) => w.includes('v1_legacy')));

  const legacyStaleBlockedQa = evaluatePreRenderQa({
    clips: [
      { index: 1, role: 'hook', targetDurationSec: 2.5, voiceoverPl: '60000 zł bez podatku?', onScreenText: '60 000 ZŁ?' },
      { index: 2, role: 'fact', targetDurationSec: 3.5, sourceLabel: 'Bankier.pl', voiceoverPl: 'To projekt ustawy bez podpisu.', onScreenText: 'PROJEKT USTAWY' },
      { index: 3, role: 'proof', targetDurationSec: 3.5, sourceLabel: 'Bankier.pl', voiceoverPl: 'Sprawdź wpływ na wypłatę.', onScreenText: 'WPŁYW NA WYPŁATĘ' },
      { index: 4, role: 'payoff_cta', targetDurationSec: 3.5, voiceoverPl: 'Sprawdź ofertę na raport-finansowy24.pl.', onScreenText: 'RAPORT-FINANSOWY24.PL' },
    ],
    hookFormula: 'warning',
    videoFormat: 'ostrzezenie_przed_bledem',
    triggersUsed: ['ciekawosc'],
    schemaVersion: 'v1_legacy',
    offerDecisionSnapshot: {
      ...strongCatalogDecision.snapshot,
      ctaMode: 'product_card',
      isStale: true,
    },
  });
  assert.equal(legacyStaleBlockedQa.status, 'blocked');
  assert.ok(legacyStaleBlockedQa.errors.some((e) => e.includes('OFFER_NOT_FRESH_AT_GATE')));

  // verifyOfferFreshnessForPreRenderGate blocks vanished/changed offers before TTS/render
  const fixedNowMs = Date.parse('2026-12-16T09:30:00.000Z');
  const frozenStructured = toStructuredOfferSnapshot(strongOffer, fixedNowMs);
  const changedOffer = makeFreshLoanOffer({ rrsoPercent: 15.99, keyBenefit: 'RRSO 15,99%' });
  await assert.rejects(
    verifyOfferFreshnessForPreRenderGate({
      snapshot: strongCatalogDecision.snapshot,
      structuredOffer: frozenStructured,
      catalog: makeCatalog([changedOffer]),
      freshnessOptions: { skipRemoteHttpCheck: true, nowMs: fixedNowMs },
    }),
    /QA_BLOCKED:/,
  );

  await assert.rejects(
    verifyOfferFreshnessForPreRenderGate({
      snapshot: strongCatalogDecision.snapshot,
      structuredOffer: frozenStructured,
      catalog: makeCatalog([]),
      freshnessOptions: { skipRemoteHttpCheck: true, nowMs: fixedNowMs },
    }),
    /QA_BLOCKED:/,
  );

  const okPreRenderGate = await verifyOfferFreshnessForPreRenderGate({
    snapshot: strongCatalogDecision.snapshot,
    structuredOffer: frozenStructured,
    offerRelevance: strongCatalogDecision.offerRelevance,
    catalog: makeCatalog([strongOffer]),
    freshnessOptions: { skipRemoteHttpCheck: true, nowMs: fixedNowMs },
  });
  assert.equal(okPreRenderGate.ok, true);

    const afterCatalogSha = sha256FileIfExists(repoCatalogPath);
    const afterCtrSha = sha256FileIfExists(repoCtrPath);
    assert.equal(
      afterCatalogSha,
      beforeCatalogSha,
      'Testy nie mogą modyfikować pliku data/unified-offer-catalog.json w repozytorium',
    );
    assert.equal(
      afterCtrSha,
      beforeCtrSha,
      'Testy nie mogą modyfikować pliku data/affiliate-ctr.json w repozytorium',
    );

    console.log('ALL ETAP 3.3 EDITORIAL + COMMERCIAL BACKEND TESTS PASSED');
  } finally {
    clearUnifiedCatalogCache();
    if (prevCachePathEnv === undefined) delete process.env.UNIFIED_CATALOG_CACHE_PATH;
    else process.env.UNIFIED_CATALOG_CACHE_PATH = prevCachePathEnv;
    fs.rmSync(tmpCacheDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
