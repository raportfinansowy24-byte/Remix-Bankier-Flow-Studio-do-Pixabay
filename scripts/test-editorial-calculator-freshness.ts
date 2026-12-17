import assert from 'node:assert/strict';
import { buildStructuredNewsFactsFromNewsItem } from '../server/editorialFacts.ts';
import {
  createDeterministicCalculation,
  reproduceCalculation,
} from '../server/financialCalculator.ts';
import {
  checkStructuredOfferFreshness,
  clearFreshnessGuardCache,
  revalidateOfferBeforeApproval,
  toStructuredOfferSnapshot,
} from '../server/freshnessGuard.ts';
import { type NewsItem, type UnifiedOfferRecord } from '../src/types.ts';

async function main() {
  // 1. Editorial facts isolation
  const newsItem: NewsItem = {
    id: 'bankier-1',
    title: 'RPP utrzymuje stopy na poziomie 5,75%',
    link: 'https://www.bankier.pl/wiadomosc/rpp-stopy-5-75.html',
    summary: 'Rada Polityki Pieniężnej utrzymała główną stopę referencyjną na poziomie 5,75%. Inflacja wyniosła 4,7% rok do roku.',
    category: 'finanse',
    publishedAt: '2026-12-16T09:00:00.000Z',
    source: 'bankier-rss',
    publisherName: 'Bankier.pl',
    contentStatus: 'full',
    articleFacts: [
      'Stopa referencyjna NBP pozostaje na poziomie 5,75%.',
      'Inflacja konsumencka wyniosła 4,7% r/r.',
    ],
  };

  const facts = buildStructuredNewsFactsFromNewsItem(newsItem, '2026-12-16T10:00:00.000Z');
  assert.equal(facts.length, 2);
  assert.equal(facts[0].fact_id, 'nf-1');
  assert.equal(facts[0].source_name, 'Bankier.pl');
  assert.equal(facts[0].source_url, newsItem.link);
  assert.equal(facts[0].verification_status, 'verified_source');
  assert.ok(facts[0].numeric_tokens?.some((t) => t.value === 5.75 && t.unit === '%'));
  assert.ok(facts[1].numeric_tokens?.some((t) => t.value === 4.7 && t.unit === '%'));

  // 2. Deterministic calculations & F.1 missing-input / missing-assumption safety
  const depositCalc = createDeterministicCalculation({
    calculator_key: 'deposit_net_belka',
    input_values: { principalPln: 50_000, annualRatePercent: 6, months: 6 },
    assumptions: ['Podatek Belki 19%', 'Kapitalizacja na koniec okresu'],
    calculated_at: '2026-12-16T10:05:00.000Z',
  });
  assert.ok(depositCalc, 'deposit_net_belka should compute when inputs & assumptions exist');
  assert.equal(depositCalc.result.primary_value, 1215);
  assert.equal(depositCalc.result.unit, 'zł');
  assert.equal(reproduceCalculation(depositCalc).valid, true);

  const mortgageDelta = createDeterministicCalculation({
    calculator_key: 'mortgage_rate_delta',
    input_values: {
      loanAmountPln: 400_000,
      baseAnnualRatePercent: 7.5,
      newAnnualRatePercent: 6.5,
      years: 25,
    },
    assumptions: ['Raty równe annuitetowe'],
  });
  assert.ok(mortgageDelta);
  assert.ok(mortgageDelta.result.primary_value < 0, 'Rate drop should yield negative monthly delta');
  assert.equal(reproduceCalculation(mortgageDelta).valid, true);

  const cashLoan = createDeterministicCalculation({
    calculator_key: 'cash_loan_interest_estimate',
    input_values: { loanAmountPln: 20_000, annualRatePercent: 10.5, months: 36 },
    assumptions: ['Raty równe annuitetowe bez prowizji'],
  });
  assert.ok(cashLoan);
  assert.equal(reproduceCalculation(cashLoan).valid, true);

  const realReturn = createDeterministicCalculation({
    calculator_key: 'real_return_inflation',
    input_values: { nominalRatePercent: 6.5, inflationPercent: 4.7, applyBelkaTax: true },
    assumptions: ['Wzór Fishera', 'Podatek Belki 19%'],
  });
  assert.ok(realReturn);
  assert.equal(reproduceCalculation(realReturn).valid, true);

  const pitCalc = createDeterministicCalculation({
    calculator_key: 'pit_first_threshold_excess',
    input_values: { annualTaxBasePln: 150_000 },
    assumptions: ['Kwota wolna 30 tys. zł, próg 120 tys. zł, skala 12%/32%'],
  });
  assert.ok(pitCalc);
  assert.equal(pitCalc.result.primary_value, 20_400);
  assert.equal(reproduceCalculation(pitCalc).valid, true);

  // Decision F.1: Omit calculation when inputs or assumptions are missing/invalid
  assert.equal(
    createDeterministicCalculation({
      calculator_key: 'deposit_net_belka',
      input_values: { principalPln: 50_000, months: 6 },
      assumptions: ['Podatek Belki 19%'],
    }),
    null,
  );
  assert.equal(
    createDeterministicCalculation({
      calculator_key: 'deposit_net_belka',
      input_values: { principalPln: 50_000, annualRatePercent: 6, months: 6 },
      assumptions: [],
    }),
    null,
  );
  assert.equal(
    createDeterministicCalculation({
      calculator_key: 'unknown_formula_v99',
      input_values: { a: 1 },
      assumptions: ['test'],
    }),
    null,
  );

  // Test #17 math tamper detection
  const tamperedCalc = {
    ...depositCalc,
    result: { ...depositCalc.result, primary_value: 1500 },
  };
  assert.equal(reproduceCalculation(tamperedCalc).valid, false);

  // 3. Freshness Guard: 4 states + #20 change between generation and approval
  const baseOffer: UnifiedOfferRecord = {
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
    matchResolutionStatus: 'matched_provider_product',
    keyBenefit: 'RRSO 11,49%, oferta ważna do 2026-12-31',
    highlights: [
      'Nowi i obecni klienci PKO Banku Polskiego',
      'Minimalna kwota pożyczki 1500 zł, prowizja 0% przy wniosku online',
    ],
    newsKeywords: ['pożyczka', 'kredyt gotówkowy'],
    rrsoPercent: 11.49,
    updatedAt: '2026-12-16T09:30:00.000Z',
    expiresAt: '2026-12-16T09:40:00.000Z',
    sourceVersion: 'cat-20261216-c4f3ceece6b2',
    confirmedMetrics: true,
  };

  const nowMs = Date.parse('2026-12-16T10:00:00.000Z');
  const snapshot = toStructuredOfferSnapshot(baseOffer, nowMs);
  assert.equal(snapshot.provider, 'PKO Bank Polski');
  assert.equal(snapshot.value, 11.49);
  assert.equal(snapshot.unit, 'RRSO');
  assert.equal(snapshot.valid_until, '2026-12-31T23:59:59.000Z');
  assert.equal(snapshot.completeness_ok, true);

  clearFreshnessGuardCache();
  const freshRes = await checkStructuredOfferFreshness(snapshot, {
    nowMs,
    bypassCache: true,
    fetchFn: async () => ({ ok: true, status: 200 }),
  });
  assert.equal(freshRes.status, 'fresh');

  clearFreshnessGuardCache();
  const expiredByDate = await checkStructuredOfferFreshness(
    { ...snapshot, valid_until: '2026-12-01T23:59:59.000Z' },
    { nowMs, bypassCache: true, fetchFn: async () => ({ ok: true, status: 200 }) },
  );
  assert.equal(expiredByDate.status, 'expired');

  clearFreshnessGuardCache();
  const unavailable404 = await checkStructuredOfferFreshness(snapshot, {
    nowMs,
    bypassCache: true,
    fetchFn: async () => ({ ok: false, status: 404 }),
  });
  assert.equal(unavailable404.status, 'source_unavailable');
  assert.equal(unavailable404.fallback_cta_mode, 'category_or_calculator_card');

  clearFreshnessGuardCache();
  const networkError503 = await checkStructuredOfferFreshness(snapshot, {
    nowMs,
    bypassCache: true,
    fetchFn: async () => ({ ok: false, status: 503 }),
  });
  assert.equal(networkError503.status, 'unverified_network');
  assert.equal(networkError503.fallback_cta_mode, 'category_or_calculator_card');

  // Test #20: offer changes or disappears before approval
  const changedOffer: UnifiedOfferRecord = {
    ...baseOffer,
    rrsoPercent: 13.9,
    keyBenefit: 'RRSO 13,90%, oferta ważna do 2026-12-31',
  };
  clearFreshnessGuardCache();
  const recheckChanged = await revalidateOfferBeforeApproval(snapshot, changedOffer, {
    nowMs,
    bypassCache: true,
    fetchFn: async () => ({ ok: true, status: 200 }),
  });
  assert.equal(recheckChanged.changed_against_snapshot, true);
  assert.ok(recheckChanged.changed_fields.includes('value_or_unit'));

  const recheckRemoved = await revalidateOfferBeforeApproval(snapshot, null, { nowMs });
  assert.equal(recheckRemoved.status, 'source_unavailable');
  assert.equal(recheckRemoved.changed_against_snapshot, true);
  assert.ok(recheckRemoved.changed_fields.includes('catalog_presence'));

  // Etap 3.1 interop: unresolved offer becomes completeness_ok: false
  const unresolvedSnapshot = toStructuredOfferSnapshot(
    {
      ...baseOffer,
      id: 'm2m-unresolved',
      matchResolutionStatus: 'unresolved_provider_or_conditions',
      confirmedMetrics: false,
      highlights: [],
      keyBenefit: '',
    },
    nowMs,
  );
  assert.equal(unresolvedSnapshot.completeness_ok, false);

  console.log('ALL EDITORIAL, CALCULATOR & FRESHNESS GUARD TESTS PASSED');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
