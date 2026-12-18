import assert from 'node:assert/strict';
import {
  evaluateNewsGate,
  hasCatalogOrWalletRelevance,
  isCorporateFilingOrIrrelevantNoise,
  rankNewsByOfferFit,
  revalidateAiNewsCandidate,
} from '../server/bankier.ts';
import {
  resolveOfferDecisionSyncFromCatalog,
  type UnifiedOfferCatalog,
} from '../server/offerDecision.ts';
import type { NewsItem } from '../src/types.ts';

interface CaseSpec {
  title: string;
  summary?: string;
  facts?: string[];
  expectedAccepted: boolean;
  label: string;
}

const PDF_PASS_CASES: CaseSpec[] = [
  {
    title: 'Bank podnosi oprocentowanie lokat do 6%',
    expectedAccepted: true,
    label: 'Lokata 6%',
  },
  {
    title: 'ZUS podał nową wysokość składki dla przedsiębiorców',
    expectedAccepted: true,
    label: 'Składka ZUS',
  },
  {
    title: 'UOKiK nałożył 2 mln zł kary na firmę pożyczkową',
    expectedAccepted: true,
    label: 'Kara UOKiK pożyczka',
  },
  {
    title: 'Zmiany w PIT obejmą osoby zarabiające powyżej 120 tys. zł',
    expectedAccepted: true,
    label: 'Zmiany w PIT 120 tys. zł',
  },
  {
    title: 'RPP obniżyła stopy, zmienią się raty kredytów',
    expectedAccepted: true,
    label: 'RPP i raty kredytów',
  },
  {
    title: 'Bank wprowadza nową opłatę za prowadzenie konta',
    expectedAccepted: true,
    label: 'Opłata za konto bankowe',
  },
  {
    title: 'Ubezpieczyciele podnoszą składki OC o 18%',
    expectedAccepted: true,
    label: 'Składki OC 18%',
  },
  {
    title: 'Podatek Belki obejmie nowe zasady rozliczenia inwestycji',
    expectedAccepted: true,
    label: 'Podatek Belki',
  },
];

const PDF_REJECT_CASES: CaseSpec[] = [
  {
    title: 'Bitcoin spadł o 8%',
    expectedAccepted: false,
    label: 'Krypto kurs BTC',
  },
  {
    title: 'Akcje spółki rosną po publikacji wyników',
    expectedAccepted: false,
    label: 'Akcje spółki i wyniki',
  },
  {
    title: 'WIG20 zakończył sesję na plusie',
    expectedAccepted: false,
    label: 'Notowania WIG20',
  },
  {
    title: 'ETF wypłacił dywidendę',
    expectedAccepted: false,
    label: 'ETF dywidenda',
  },
  {
    title: 'Spółka zmieniła statut i skład rady nadzorczej',
    expectedAccepted: false,
    label: 'ESPI statut / rada nadzorcza',
  },
  {
    title: 'Policja przeprowadziła akcję w centrum miasta',
    expectedAccepted: false,
    label: 'Wieloznaczne: akcja policji',
  },
  {
    title: 'Firma podpisała umowę na dostawę taboru',
    expectedAccepted: false,
    label: 'Wieloznaczne: firma i umowa taborowa',
  },
  {
    title: 'Ceny mieszkań wzrosły',
    expectedAccepted: false,
    label: 'Wieloznaczne: ceny mieszkań bez budżetu/raty',
  },
  {
    title: 'Karta miejska będzie droższa',
    expectedAccepted: false,
    label: 'Wieloznaczne: karta miejska bez płatności bankowej',
  },
  {
    title: 'Podróżni kupują waluty',
    expectedAccepted: false,
    label: 'Waluty bez kursu i kosztu wymiany',
  },
];

const CONTROLLED_EDGE_CASES: CaseSpec[] = [
  {
    title: 'Podatek od kryptowalut i PIT-38: nowe zasady rozliczenia zysków',
    summary: 'Inwestorzy zapłacą 19% podatku od przychodów z kryptowalut i muszą złożyć PIT-38 do 30 kwietnia.',
    expectedAccepted: true,
    label: 'Kontrolowany wyjątek: podatek kryptowalut PIT-38',
  },
  {
    title: 'Bitcoin spadł o 8% mimo dyskusji o podatku',
    summary: 'Kurs kryptowaluty spadł o 8% w ciągu doby na giełdach spot.',
    expectedAccepted: false,
    label: 'Brak wyjątku: czyste notowanie z doczepionym słowem podatek',
  },
  {
    title: 'PKO BP pokazał wyniki kwartalne i zysk netto 2,4 mld zł',
    summary: 'Zarząd spółki podtrzymał prognozę dywidendy dla akcjonariuszy.',
    expectedAccepted: false,
    label: 'Komunikat korporacyjny banku bez wpływu na klienta',
  },
  {
    title: 'Ceny mieszkań wzrosły, ale rata kredytu hipotecznego spadnie o 240 zł',
    summary: 'Obniżka oprocentowania kredytu hipotecznego zmniejsza miesięczną ratę dla rodzin.',
    expectedAccepted: true,
    label: 'Mieszkania + konkretna rata kredytu',
  },
  {
    title: 'Karta miejska będzie droższa, bank zwraca 5% przy płatności kartą płatniczą',
    expectedAccepted: true,
    label: 'Kontekst bankowej karty płatniczej',
  },
  {
    title: 'Podróżni kupują waluty: wysoki spread w kantorach kosztuje klientów 4%',
    expectedAccepted: true,
    label: 'Waluty + koszt wymiany / spread',
  },
];

const passedTitles: string[] = [];
const rejectedTitles: string[] = [];

console.log('1. Testowanie przykładów PASS z PDF (8/8)...');
for (const tc of PDF_PASS_CASES) {
  const gate = evaluateNewsGate(tc.title, tc.summary ?? '', tc.facts ?? []);
  assert.equal(
    gate.accepted,
    tc.expectedAccepted,
    `Oczekiwano PASS dla "${tc.title}", otrzymano REJECT (${gate.rejectionReason})`,
  );
  assert.ok(
    gate.topicRelevanceScore >= 5,
    `topicRelevanceScore dla "${tc.title}" powinien wynosić >= 5, otrzymano ${gate.topicRelevanceScore}`,
  );
  assert.equal(isCorporateFilingOrIrrelevantNoise(tc.title, tc.summary ?? ''), false);
  assert.equal(hasCatalogOrWalletRelevance(tc.title, tc.summary ?? ''), true);
  passedTitles.push(`${tc.title} [relevance=${gate.topicRelevanceScore}, final=${gate.finalNewsScore}]`);
}

console.log('2. Testowanie przykładów REJECT z PDF (10/10)...');
for (const tc of PDF_REJECT_CASES) {
  const gate = evaluateNewsGate(tc.title, tc.summary ?? '', tc.facts ?? []);
  assert.equal(
    gate.accepted,
    tc.expectedAccepted,
    `Oczekiwano REJECT dla "${tc.title}", otrzymano PASS (anchors=${gate.matchedAnchors.join(',')})`,
  );
  rejectedTitles.push(`${tc.title} [${gate.rejectionReason}]`);
}

console.log('3. Testowanie kontrolowanych wyjątków i pułapek wieloznacznych...');
for (const tc of CONTROLLED_EDGE_CASES) {
  const gate = evaluateNewsGate(tc.title, tc.summary ?? '', tc.facts ?? []);
  assert.equal(
    gate.accepted,
    tc.expectedAccepted,
    `Nieoczekiwany wynik bramki dla "${tc.title}": ${gate.accepted} (${gate.rejectionReason ?? 'ok'})`,
  );
  if (gate.accepted) {
    passedTitles.push(`${tc.title} [exception=${gate.hasControlledException}, final=${gate.finalNewsScore}]`);
  } else {
    rejectedTitles.push(`${tc.title} [${gate.rejectionReason}]`);
  }
}

console.log('4. Testowanie wykrywania liczb z jednostkami (%, tys. zł, mln zł)...');
assert.equal(evaluateNewsGate('Bank podnosi oprocentowanie lokat do 6%').hasVerifiedNumbers, true);
assert.equal(evaluateNewsGate('Ubezpieczyciele podnoszą składki OC o 18%').hasVerifiedNumbers, true);
assert.equal(
  evaluateNewsGate('Zmiany w PIT obejmą osoby zarabiające powyżej 120 tys. zł').hasVerifiedNumbers,
  true,
);
assert.equal(
  evaluateNewsGate('Bank wprowadza nową opłatę za prowadzenie konta').hasVerifiedNumbers,
  false,
);

console.log('5. Testowanie spójności 3 ścieżek (RSS, selekcja AI post-validation, wyszukiwanie ręczne)...');
const nowIso = new Date().toISOString();
const consistencyTitle = 'Bank podnosi oprocentowanie lokat do 6%';
const consistencySummary =
  'Nowa lokata dla oszczędzających daje 6% w skali roku przy wpłacie do 50 tys. zł i kapitalizacji po 6 miesiącach.';

const rssGate = evaluateNewsGate(consistencyTitle, consistencySummary, [], nowIso);
const aiValidated = revalidateAiNewsCandidate({
  id: 'ai-test-1',
  title: consistencyTitle,
  summary: consistencySummary,
  publishedAt: nowIso,
  viralScore: 88,
});
const searchValidated = revalidateAiNewsCandidate({
  id: 'search-test-1',
  title: consistencyTitle,
  summary: consistencySummary,
  publishedAt: nowIso,
  viralScore: 88,
});

assert.ok(rssGate.accepted && aiValidated && searchValidated);
assert.equal(aiValidated.topicRelevanceScore, rssGate.topicRelevanceScore);
assert.equal(aiValidated.contentDensityScore, rssGate.contentDensityScore);
assert.equal(aiValidated.finalNewsScore, rssGate.finalNewsScore);
assert.equal(searchValidated.finalNewsScore, rssGate.finalNewsScore);

// AI nie może przepchnąć giełdy/krypto nawet z viralScore: 99
const aiBlockedCrypto = revalidateAiNewsCandidate({
  id: 'ai-blocked-btc',
  title: 'Bitcoin spadł o 8%',
  summary: 'Gwałtowny ruch kursu Bitcoina o 8% w 24 godziny.',
  publishedAt: nowIso,
  viralScore: 99,
});
assert.equal(aiBlockedCrypto, null, 'AI nie może obejść twardej bramki przez wysoki viralScore');

const aiBlockedStock = revalidateAiNewsCandidate({
  id: 'ai-blocked-stock',
  title: 'Akcje spółki rosną po publikacji wyników',
  summary: 'Kurs akcji poszedł w górę o 12% po raporcie kwartalnym.',
  publishedAt: nowIso,
  viralScore: 97,
});
assert.equal(aiBlockedStock, null, 'AI nie może przepchnąć notowań akcji');

console.log('6. Testowanie artykułu z pełnym leadem vs title-only oraz priorytetu finalNewsScore nad viralScore...');
const titleOnlyItem = revalidateAiNewsCandidate({
  id: 'title-only-item',
  title: 'Bank wprowadza nową opłatę za prowadzenie konta',
  summary: '',
  publishedAt: nowIso,
  viralScore: 98,
});
const fullLeadItem = revalidateAiNewsCandidate({
  id: 'full-lead-item',
  title: 'Bank wprowadza nową opłatę za prowadzenie konta',
  summary:
    'Od 1 maja opłata za konto osobiste wzrośnie z 0 zł do 15 zł miesięcznie, jeśli klient nie wykona płatności kartą na 500 zł.',
  facts: [
    'Opłata za konto wzrośnie do 15 zł miesięcznie od 1 maja.',
    'Zwolnienie wymaga płatności kartą na minimum 500 zł.',
  ],
  publishedAt: nowIso,
  viralScore: 76,
});

assert.ok(titleOnlyItem && fullLeadItem);
assert.equal(titleOnlyItem.contentStatus, 'title-only');
assert.equal(titleOnlyItem.hasVerifiedNumbers, false);
assert.equal(fullLeadItem.contentStatus, 'ai-enriched');
assert.equal(fullLeadItem.hasVerifiedNumbers, true);
assert.ok(
  (fullLeadItem.contentDensityScore ?? 0) > (titleOnlyItem.contentDensityScore ?? 0),
  'Artykuł z pełnym leadem i liczbami musi mieć wyższy contentDensityScore niż title-only',
);
assert.ok(
  (fullLeadItem.finalNewsScore ?? 0) > (titleOnlyItem.finalNewsScore ?? 0),
  'Artykuł z pełnym leadem i liczbami musi mieć wyższy finalNewsScore niż title-only',
);

const ranked: NewsItem[] = rankNewsByOfferFit([titleOnlyItem, fullLeadItem]);
assert.equal(
  ranked[0].id,
  'full-lead-item',
  'Ranking musi stawiać artykuł z pełnym leadem i liczbami wyżej niż title-only mimo niższego viralScore',
);

console.log('7. Testowanie zgodności z decyzją ofertową (product_card, category/calculator, neutral_cta, brak logoUrl)...');
const syntheticCatalog: UnifiedOfferCatalog = {
  comparatorBaseUrl: 'https://raport-finansowy24.pl',
  comparatorAvailable: true,
  sourceVersion: 'test-v1',
  updatedAt: nowIso,
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  offers: [
    {
      id: 'konto-pko-test',
      title: 'Konto Osobiste PKO z premią 500 zł bez logo',
      category: 'konto-osobiste',
      categoryLabel: 'Konta osobiste',
      source: 'comparator',
      enabled: true,
      canonicalUrl: 'https://raport-finansowy24.pl/konta-osobiste/pko-test',
      internalTrackingUrl: 'https://toomasz-money.oferty-kredytowe.pl/konto-test',
      partnerDomain: 'raport-finansowy24.pl',
      providerId: 'pko-bp',
      providerName: 'PKO Bank Polski',
      matchResolutionStatus: 'matched_provider_product',
      keyBenefit: 'Premia 500 zł za aktywne konto osobiste ROR',
      highlights: ['0 zł za prowadzenie konta', 'Premia 500 zł dla nowych klientów'],
      newsKeywords: ['konto', 'konto osobiste', 'ror', 'opłata za konto', 'pko', 'bank'],
      bonusPln: 500,
      isPromoted: true,
      updatedAt: nowIso,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      sourceVersion: 'test-v1',
      confirmedMetrics: true,
    },
  ],
};

const productDecision = resolveOfferDecisionSyncFromCatalog({
  catalog: syntheticCatalog,
  articleTitle: 'PKO wprowadza nową opłatę za konto osobiste ROR i karty',
  articleSummary:
    'Nowa tabela opłat i prowizji dotyczy prowadzenia konta osobistego w banku PKO oraz przelewów.',
});
assert.equal(productDecision.snapshot.ctaMode, 'product_card');
assert.equal(productDecision.snapshot.logoUrl, undefined);

const taxCalcDecision = resolveOfferDecisionSyncFromCatalog({
  catalog: syntheticCatalog,
  articleTitle: 'Zmiany w PIT obejmą osoby zarabiające powyżej 120 tys. zł',
  articleSummary: 'Nowy próg podatku PIT zmieni rozliczenie wynagrodzeń od nowego roku.',
});
assert.equal(taxCalcDecision.snapshot.ctaMode, 'category_or_calculator_card');
assert.equal(taxCalcDecision.snapshot.calculatorId, 'kalkulator-pit');

const neutralDecision = resolveOfferDecisionSyncFromCatalog({
  catalog: syntheticCatalog,
  articleTitle: 'Zmiany w PIT obejmą osoby zarabiające powyżej 120 tys. zł',
  offerMode: 'none',
});
assert.equal(neutralDecision.snapshot.ctaMode, 'neutral_cta');

console.log('8. Testowanie hasVerifiedNumbers i walidacji tytułów AI...');
const factWithoutNumber = evaluateNewsGate(
  'Bank wprowadza nową opłatę za prowadzenie konta',
  'Klienci otrzymają nową tabelę opłat od przyszłego miesiąca.',
  ['Zmiana dotyczy klientów korzystających z kont osobistych.'],
  nowIso,
);
assert.equal(factWithoutNumber.hasVerifiedNumbers, false);

const factWithNumber = evaluateNewsGate(
  'Bank podnosi oprocentowanie lokat do 6%',
  'Nowa lokata będzie oprocentowana na poziomie 6% w skali roku.',
  ['Oprocentowanie lokaty wynosi 6% w skali roku.'],
  nowIso,
);
assert.equal(factWithNumber.hasVerifiedNumbers, true);

const titleFallback = revalidateAiNewsCandidate({
  id: 'title-fallback-test',
  title: 'Bank podnosi opłatę do 999 zł miesięcznie',
  sourceTitle: 'Bank podnosi opłatę za konto osobiste',
  summary: 'Bank poinformował o zmianie tabeli opłat za konto osobiste.',
  facts: ['Zmiana zacznie obowiązywać od maja.'],
  publishedAt: nowIso,
  viralScore: 90,
});
assert.ok(titleFallback);
assert.equal(titleFallback.title, 'Bank podnosi opłatę za konto osobiste');

const titleWithSupportedNumber = revalidateAiNewsCandidate({
  id: 'title-supported-number-test',
  title: 'Lokata daje 6% w skali roku',
  sourceTitle: 'Bank podnosi oprocentowanie lokat do 6%',
  summary: 'Nowa lokata będzie oprocentowana na poziomie 6% w skali roku.',
  facts: ['Oprocentowanie lokaty wynosi 6% w skali roku.'],
  publishedAt: nowIso,
  viralScore: 90,
});
assert.ok(titleWithSupportedNumber);
assert.equal(titleWithSupportedNumber.title, 'Lokata daje 6% w skali roku');

const titleWithoutFallback = revalidateAiNewsCandidate({
  id: 'title-without-fallback-test',
  title: 'Bank podnosi opłatę do 999 zł miesięcznie',
  summary: 'Bank poinformował o zmianie tabeli opłat za konto osobiste.',
  facts: ['Zmiana dotyczy klientów korzystających z kont osobistych.'],
  publishedAt: nowIso,
  viralScore: 90,
});
assert.equal(titleWithoutFallback, null);

console.log('\n=== WYNIK TESTÓW REGRESYJNYCH SITA NEWSÓW ===');
console.log(`PASS: ${passedTitles.length} przypadków | REJECT: ${rejectedTitles.length} przypadków | Spójność ścieżek & CTA: OK`);
console.log('Przepuszczone przykłady:');
for (const line of passedTitles) {
  console.log(`  + ${line}`);
}
console.log('Odrzucone przykłady:');
for (const line of rejectedTitles) {
  console.log(`  - ${line}`);
}
