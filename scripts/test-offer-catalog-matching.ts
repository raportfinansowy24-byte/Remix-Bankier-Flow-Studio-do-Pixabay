import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { ComparatorCatalogDto } from '../server/comparator.ts';
import {
  extractInstitutionIdentity,
  feedOfferMatchesComparator,
  normalizeUnifiedRecords,
  resolveOfferDecisionSyncFromCatalog,
  type UnifiedOfferCatalog,
} from '../server/offerDecision.ts';
import type { AffiliateOffer } from '../src/types.ts';

const nowIso = '2026-12-16T22:00:00.000Z';
const expiresIso = '2026-12-16T22:10:00.000Z';

// 1. Regression test: generic tokens ("pożyczka", "gotówkowa", "internetowa") MUST NOT mix banks
const pkoComp = {
  id: 'm2m-680',
  title: 'PKO Bank Polski - Pożyczka gotówkowa',
  category: 'kredyty-gotowkowe',
  categoryLabel: 'Kredyty gotówkowe',
  keyBenefit: '',
  targetUrl: 'https://tmlead.pl/redirect/388900_680',
  enabled: true,
  highlights: [],
};
const pekaoComp = {
  id: 'm2m-2053',
  title: 'Bank Pekao - Pożyczka gotówkowa Pekao S.A.',
  category: 'kredyty-gotowkowe',
  categoryLabel: 'Kredyty gotówkowe',
  keyBenefit: '',
  targetUrl: 'https://tmlead.pl/redirect/388900_2053',
  enabled: true,
  highlights: [],
};
const aliorComp = {
  id: 'm2m-2139',
  title: 'Alior Bank - Pożyczka Internetowa',
  category: 'kredyty-gotowkowe',
  categoryLabel: 'Kredyty gotówkowe',
  keyBenefit: '',
  targetUrl: 'https://tmlead.pl/redirect/388900_2139',
  enabled: true,
  highlights: [],
};
const veloComp = {
  id: 'm2m-2650',
  title: 'VeloBank - Pożyczka gotówkowa z pierwszą ratą nawet za 3 miesiące',
  category: 'kredyty-gotowkowe',
  categoryLabel: 'Kredyty gotówkowe',
  keyBenefit: '',
  targetUrl: 'https://tmlead.pl/redirect/388900_2650',
  enabled: true,
  highlights: [],
};
const bnpComp = {
  id: 'm2m-2702',
  title: 'BNP Paribas - Pierwsza Pożyczka dla nowych klientów',
  category: 'kredyty-gotowkowe',
  categoryLabel: 'Kredyty gotówkowe',
  keyBenefit: '',
  targetUrl: 'https://tmlead.pl/redirect/388900_2702',
  enabled: true,
  highlights: [],
};

const pkoFeedOnly: AffiliateOffer = {
  id: 'feed-pko-680',
  title: 'PKO Bank Polski - Pożyczka gotówkowa',
  category: 'kredyt-gotowkowy',
  categoryLabel: 'Kredyt gotówkowy',
  partnerDomain: 'tmlead.pl',
  targetUrl: 'https://tmlead.pl/redirect/388900_680',
  logoUrl: 'https://wpcdn.pl/pko-logo.svg',
  keyBenefit: 'Nie musisz posiadać konta w PKO Banku Polskim',
  highlights: ['Nie musisz posiadać konta w PKO Banku Polskim', 'RRSO 10,99%'],
  rrsoPercent: 10.99,
  newsKeywords: ['pko', 'pozyczka', 'gotowkowa'],
  lastSyncedAt: nowIso,
  sourceType: 'live-product',
  enabled: true,
};

assert.equal(feedOfferMatchesComparator(pkoComp, pkoFeedOnly), true, 'PKO comparator powinien pasować do PKO feed');
assert.equal(feedOfferMatchesComparator(pekaoComp, pkoFeedOnly), false, 'Pekao NIE może pasować do PKO feed');
assert.equal(feedOfferMatchesComparator(aliorComp, pkoFeedOnly), false, 'Alior NIE może pasować do PKO feed');
assert.equal(feedOfferMatchesComparator(veloComp, pkoFeedOnly), false, 'VeloBank NIE może pasować do PKO feed');
assert.equal(feedOfferMatchesComparator(bnpComp, pkoFeedOnly), false, 'BNP Paribas NIE może pasować do PKO feed');

// 2. Regression test with comparator + incomplete feed: unmatched banks must NOT inherit PKO link/logo/benefits
// and duplicate PKO comparator record must NOT reuse the already-consumed PKO feed record.
const syntheticComparator: ComparatorCatalogDto = {
  comparatorBaseUrl: 'https://raport-finansowy24.pl',
  fetchedAt: nowIso,
  available: true,
  offers: [
    pkoComp,
    { ...pkoComp, id: 'm2m-3154', targetUrl: 'https://tmlead.pl/redirect/388900_3154' },
    pekaoComp,
    aliorComp,
    veloComp,
    bnpComp,
    {
      id: 'ing-direct',
      title: 'Konto z Lwem Direct – ING Bank Śląski',
      category: 'konta-osobiste',
      categoryLabel: 'Konta osobiste',
      keyBenefit: '',
      // Upstream conflict: Pekao's tracking URL wrongly placed under ING record
      targetUrl: 'https://tmlead.pl/redirect/388900_1134',
      enabled: true,
      highlights: [],
    },
    {
      id: 'unknown-bank-offer',
      title: 'Super Pożyczka Bez Nazwy Instytucji',
      category: 'kredyty-gotowkowe',
      categoryLabel: 'Kredyty gotówkowe',
      keyBenefit: 'Niska rata',
      targetUrl: 'https://tmlead.pl/redirect/388900_999999',
      enabled: true,
      highlights: ['RRSO 9,9%'],
    },
  ],
};

const syntheticFeed: AffiliateOffer[] = [
  pkoFeedOnly,
  {
    id: 'feed-pekao-1134',
    title: 'Pekao S.A. - Konto Przekorzystne',
    category: 'konto-osobiste',
    categoryLabel: 'Konta osobiste',
    partnerDomain: 'tmlead.pl',
    targetUrl: 'https://tmlead.pl/redirect/388900_1134',
    logoUrl: 'https://wpcdn.pl/pekao-logo.svg',
    keyBenefit: 'Premia 300 zł w Banku Pekao',
    highlights: ['0 zł za prowadzenie', 'Premia 300 zł'],
    bonusPln: 300,
    newsKeywords: ['pekao', 'konto'],
    lastSyncedAt: nowIso,
    sourceType: 'live-product',
    enabled: true,
  },
];

const syntheticNormalized = normalizeUnifiedRecords(syntheticComparator, syntheticFeed, nowIso, expiresIso);

const synPko = syntheticNormalized.records.find((r) => r.id === 'm2m-680')!;
assert.equal(synPko.confirmedMetrics, true);
assert.equal(synPko.providerId, 'pko-bp');
assert.equal(synPko.internalTrackingUrl, 'https://tmlead.pl/redirect/388900_680');

const synPkoDup = syntheticNormalized.records.find((r) => r.id === 'm2m-3154')!;
assert.equal(synPkoDup.confirmedMetrics, false, 'Drugi rekord PKO bez własnych warunków nie może przejąć feedu m2m-680');
assert.notEqual(synPkoDup.internalTrackingUrl, synPko.internalTrackingUrl);
assert.equal(synPkoDup.matchResolutionStatus, 'unresolved_provider_or_conditions');

for (const otherId of ['m2m-2053', 'm2m-2139', 'm2m-2650', 'm2m-2702']) {
  const rec = syntheticNormalized.records.find((r) => r.id === otherId)!;
  assert.notEqual(rec.internalTrackingUrl, pkoFeedOnly.targetUrl, `${otherId} nie może dziedziczyć linku PKO BP`);
  assert.notEqual(rec.logoUrl, pkoFeedOnly.logoUrl, `${otherId} nie może dziedziczyć logo PKO BP`);
  assert.ok(!rec.keyBenefit.includes('PKO Banku Polskim'), `${otherId} nie może dziedziczyć opisu PKO BP`);
  assert.equal(rec.confirmedMetrics, false, `${otherId} bez własnego potwierdzenia warunków ma confirmedMetrics=false`);
  assert.equal(rec.matchResolutionStatus, 'unresolved_provider_or_conditions');
}

const synIngConflict = syntheticNormalized.records.find((r) => r.id === 'ing-direct')!;
assert.equal(synIngConflict.confirmedMetrics, false);
assert.equal(synIngConflict.matchResolutionStatus, 'unresolved_provider_or_conditions');
assert.equal(synIngConflict.internalTrackingUrl, undefined, 'Konfliktowy URL innego banku musi być odcięty');

const synUnknownProvider = syntheticNormalized.records.find((r) => r.id === 'unknown-bank-offer')!;
assert.equal(synUnknownProvider.confirmedMetrics, false, 'Brak wiarygodnego dostawcy musi blokować confirmedMetrics');
assert.equal(synUnknownProvider.matchResolutionStatus, 'unresolved_provider_or_conditions');

// Verify unresolved offer NEVER wins product_card even if lockedOfferId is explicitly passed
const decisionForUnresolved = resolveOfferDecisionSyncFromCatalog({
  catalog: {
    comparatorBaseUrl: 'https://raport-finansowy24.pl',
    comparatorAvailable: true,
    offers: syntheticNormalized.records,
    sourceVersion: syntheticNormalized.sourceVersion,
    updatedAt: nowIso,
    expiresAt: expiresIso,
  },
  articleTitle: 'Pożyczka gotówkowa — porównanie kosztów',
  articleSummary: 'Sprawdź RRSO przed podpisaniem umowy pożyczki.',
  lockedOfferId: 'unknown-bank-offer',
  ctaModeOverride: 'product_card',
});
assert.notEqual(
  decisionForUnresolved.snapshot.offerId,
  'unknown-bank-offer',
  'Rekord nierozstrzygnięty nie może zostać przypisany jako product_card',
);

// 3. Direct audit of freshly regenerated data/unified-offer-catalog.json
const catalogPath = path.join(process.cwd(), 'data', 'unified-offer-catalog.json');
assert.ok(fs.existsSync(catalogPath), 'Brak pliku data/unified-offer-catalog.json');
const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf-8')) as UnifiedOfferCatalog;
assert.ok(Array.isArray(catalog.offers) && catalog.offers.length > 0, 'Katalog nie może być pusty');

const requiredFive = [
  { id: 'm2m-680', expectedProvider: 'pko-bp', expectedSuffix: '_680' },
  { id: 'm2m-2053', expectedProvider: 'bank-pekao', expectedSuffix: '_2053' },
  { id: 'm2m-2139', expectedProvider: 'alior-bank', expectedSuffix: '_2139' },
  { id: 'm2m-2650', expectedProvider: 'velobank', expectedSuffix: '_2650' },
  { id: 'm2m-2702', expectedProvider: 'bnp-paribas', expectedSuffix: '_2702' },
] as const;

const seenUrlsForFive = new Set<string>();
const seenLogosForFive = new Set<string>();

for (const check of requiredFive) {
  const rec = catalog.offers.find((o) => o.id === check.id);
  assert.ok(rec, `Brak wymaganego rekordu ${check.id} w zregenerowanym katalogu`);
  assert.equal(rec.providerId, check.expectedProvider, `Błędny providerId dla ${check.id}: ${rec.providerId}`);
  assert.ok(rec.canonicalUrl.startsWith('https://raport-finansowy24.pl/'), `Niepoprawny canonicalUrl dla ${check.id}`);
  assert.ok(
    rec.internalTrackingUrl?.endsWith(check.expectedSuffix),
    `Błędny internalTrackingUrl dla ${check.id}: ${rec.internalTrackingUrl}`,
  );
  assert.ok(rec.logoUrl && rec.logoUrl.startsWith('https://'), `Brak logoUrl dla ${check.id}`);
  assert.ok(rec.keyBenefit && rec.keyBenefit.length > 10, `Brak keyBenefit dla ${check.id}`);
  assert.equal(rec.confirmedMetrics, true, `${check.id} powinien mieć confirmedMetrics=true po czystej regeneracji`);

  if (check.id !== 'm2m-680') {
    assert.ok(
      !rec.keyBenefit.includes('PKO Banku Polskim') &&
        !(rec.highlights || []).some((h) => h.includes('PKO Banku Polskim')),
      `${check.id} nadal zawiera tekst PKO BP`,
    );
  }
  seenUrlsForFive.add(rec.internalTrackingUrl!);
  seenLogosForFive.add(rec.logoUrl!);
}

assert.equal(seenUrlsForFive.size, 5, 'Każdy z 5 banków musi mieć własny unikalny internalTrackingUrl');
assert.equal(seenLogosForFive.size, 5, 'Każdy z 5 banków musi mieć własne unikalne logoUrl');

// Check global catalog invariants across ALL records
const confirmedUrls = new Set<string>();
const providersByTrackingUrl = new Map<string, Set<string>>();

for (const offer of catalog.offers) {
  if (offer.confirmedMetrics) {
    assert.ok(offer.providerId, `Potwierdzony rekord ${offer.id} musi mieć providerId`);
    assert.notEqual(
      offer.matchResolutionStatus,
      'unresolved_provider_or_conditions',
      `Nierozstrzygnięty rekord ${offer.id} nie może mieć confirmedMetrics=true`,
    );
    assert.ok(offer.internalTrackingUrl, `Potwierdzony rekord ${offer.id} musi mieć internalTrackingUrl`);
    assert.ok(
      !confirmedUrls.has(offer.internalTrackingUrl!),
      `Duplikat internalTrackingUrl (${offer.internalTrackingUrl}) wśród potwierdzonych rekordów na ${offer.id}`,
    );
    confirmedUrls.add(offer.internalTrackingUrl!);
  }

  if (offer.internalTrackingUrl && offer.providerId) {
    const set = providersByTrackingUrl.get(offer.internalTrackingUrl) ?? new Set<string>();
    set.add(offer.providerId);
    providersByTrackingUrl.set(offer.internalTrackingUrl, set);
  }

  // Ensure unresolved records cannot have confirmedMetrics=true
  if (!extractInstitutionIdentity(offer.title)) {
    assert.equal(
      offer.confirmedMetrics,
      false,
      `Rekord bez rozpoznanego dostawcy (${offer.id}: ${offer.title}) musi mieć confirmedMetrics=false`,
    );
  }
}

for (const [url, providers] of providersByTrackingUrl.entries()) {
  assert.equal(
    providers.size,
    1,
    `Wykryto konflikt między instytucjami dla trackingUrl ${url}: ${Array.from(providers).join(', ')}`,
  );
}

console.log(
  `PASS: offer-catalog-matching (total=${catalog.offers.length}, confirmed=${confirmedUrls.size}, crossBankConflicts=0)`,
);
