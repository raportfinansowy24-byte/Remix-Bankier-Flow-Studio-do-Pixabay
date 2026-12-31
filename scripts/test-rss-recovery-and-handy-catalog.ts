import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractArticleFacts,
  findCrossFeedAlternativeForItem,
  parseManualArticleText,
  rankNewsByOfferFit,
  scoreNewsCandidate,
} from '../server/bankier.ts';
import {
  clearHandyOffersCache,
  importPortalOffersToHandy,
  parseHandyOfferFromText,
  selectRelevantHandyOffers,
  toUnifiedOfferRecordsFromHandyOffers,
  upsertHandyOffer,
} from '../server/handyOffers.ts';
import {
  clearUnifiedCatalogCache,
  getUnifiedOfferCatalog,
  PRODUCT_CARD_THRESHOLD,
  resolveOfferDecisionSyncFromCatalog,
} from '../server/offerDecision.ts';
import { buildStructuredNewsFacts } from '../server/editorialFacts.ts';
import { validateEditorialCommercialClaims } from '../src/utils/claimValidator.ts';
import type { AffiliateOffer, GeneratedScript, NewsItem } from '../src/types.ts';

async function run() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf24-handy-test-'));
  const tempCatalogPath = path.join(tempDir, 'handy-offers-catalog.json');
  const prevHandyPath = process.env.HANDY_OFFERS_PATH;
  process.env.HANDY_OFFERS_PATH = tempCatalogPath;
  clearHandyOffersCache();
  clearUnifiedCatalogCache();

  try {
    // 1. Pasted text & table extraction
    const rawPaste = `
      Toyota Bank podniósł stawkę na Indeksowanym Koncie Oszczędnościowym.
      Oprocentowanie | 5,8% w skali roku
      Limit kwoty | do 100 000 zł
      Opłata za przelew | 0 zł raz w miesiącu
      Promocja obowiązuje do 30.06.2027.
    `;
    const extracted = extractArticleFacts(rawPaste, 'Nowa oferta oszczędnościowa w Toyota Banku');
    assert.ok(extracted.length >= 2, 'Expected >=2 extracted facts from multi-line/table paste');
    assert.ok(
      extracted.some((f) => /5[.,]8\s*%/.test(f)),
      'Expected 5,8% rate fact to be extracted',
    );

    const parsedManual = parseManualArticleText({
      title: 'Nowa oferta oszczędnościowa w Toyota Banku',
      rawText: rawPaste,
      url: 'https://www.bankier.pl/wiadomosc/toyota-bank-test.html',
      publisherName: 'Bankier.pl',
    });
    assert.equal(parsedManual.contentStatus, 'full');
    assert.equal(parsedManual.hasVerifiedNumbers, true);
    assert.ok((parsedManual.articleFacts?.length ?? 0) >= 2);

    // 2. Cross-feed fallback: resolve Toyota Bank stub only to Toyota Bank article, never mBank
    const nowIso = new Date().toISOString();
    const toyotaStub: Pick<NewsItem, 'title' | 'summary' | 'link'> = {
      title: 'Nowa oferta oszczędnościowa w Toyota Banku',
      summary: '',
      link: 'https://news.google.com/rss/articles/stub-toyota',
    };
    const poolWithWrongBank: NewsItem[] = [
      {
        id: 'rss-mbank',
        title: 'mBank podnosi oprocentowanie lokaty do 6,5%',
        summary: 'mBank oferuje teraz 6,5% na lokacie terminowej dla nowych środków do 50 000 zł.',
        link: 'https://www.cashless.pl/12345-mbank-lokata',
        category: 'finanse',
        publishedAt: nowIso,
        source: 'finance-rss',
        publisherName: 'Cashless.pl',
        articleFacts: ['mBank oferuje teraz 6,5% na lokacie terminowej do 50 000 zł.'],
      },
    ];
    assert.equal(
      findCrossFeedAlternativeForItem(toyotaStub, poolWithWrongBank),
      null,
      'Must never resolve Toyota Bank stub to mBank article',
    );

    const poolWithToyota: NewsItem[] = [
      ...poolWithWrongBank,
      {
        id: 'rss-toyota',
        title: 'Toyota Bank podwyższa oprocentowanie oferty oszczędnościowej do 5,8%',
        summary:
          'Toyota Bank podniósł oprocentowanie na koncie oszczędnościowym do 5,8% w skali roku do kwoty 100 000 zł.',
        link: 'https://www.money.pl/banki/toyota-bank-oferta-oszczednosciowa.html',
        category: 'finanse',
        publishedAt: nowIso,
        source: 'finance-rss',
        publisherName: 'Money.pl',
        articleFacts: [
          'Toyota Bank podniósł oprocentowanie na koncie oszczędnościowym do 5,8% do 100 000 zł.',
        ],
      },
    ];
    const resolved = findCrossFeedAlternativeForItem(toyotaStub, poolWithToyota);
    assert.ok(resolved, 'Expected cross-feed match for Toyota Bank');
    assert.equal(resolved.id, 'rss-toyota');

    // 3. Score & ranking demotion for title-only items without numbers
    const stubScore = scoreNewsCandidate({
      title: 'Nowa oferta oszczędnościowa w Toyota Banku',
      summary: '',
      facts: [],
      publishedAt: nowIso,
    });
    const fullScore = scoreNewsCandidate({
      title: 'Toyota Bank podwyższa oprocentowanie oferty oszczędnościowej do 5,8%',
      summary: 'Toyota Bank podniósł oprocentowanie do 5,8% w skali roku do 100 000 zł.',
      facts: ['Toyota Bank podniósł oprocentowanie do 5,8% do 100 000 zł.'],
      publishedAt: nowIso,
    });
    assert.ok(
      fullScore.finalNewsScore > stubScore.finalNewsScore,
      `Expected full article score (${fullScore.finalNewsScore}) > stub (${stubScore.finalNewsScore})`,
    );

    const ranked = rankNewsByOfferFit([
      {
        id: 'stub-first',
        title: 'Nowa oferta oszczędnościowa w Toyota Banku',
        summary: '',
        link: 'https://example.com/stub',
        category: 'finanse',
        publishedAt: nowIso,
        source: 'finance-rss',
        contentStatus: 'title-only',
        hasVerifiedNumbers: false,
        finalNewsScore: stubScore.finalNewsScore,
      },
      {
        id: 'verified-second',
        title: 'Toyota Bank podwyższa oprocentowanie oferty oszczędnościowej do 5,8%',
        summary: 'Toyota Bank oferuje 5,8% w skali roku do 100 000 zł na koncie oszczędnościowym.',
        link: 'https://example.com/full',
        category: 'finanse',
        publishedAt: nowIso,
        source: 'bankier-rss',
        articleFacts: ['Toyota Bank oferuje 5,8% do 100 000 zł.'],
        contentStatus: 'full',
        hasVerifiedNumbers: true,
        finalNewsScore: fullScore.finalNewsScore,
      },
    ]);
    assert.equal(ranked[0].id, 'verified-second', 'Verified article must outrank title-only stub');

    // 4. Handy offers parser + persistence + expiry filtering + smart engine integration
    const parsedOffer = parseHandyOfferFromText(
      'Toyota Bank Indeksowane Konto Oszczędnościowe 5,8% w skali roku do 100 000 zł, ważne do 31.12.2028. Warunek: nowe środki i 1 przelew gratis.',
    );
    assert.equal(parsedOffer.bank, 'Toyota Bank');
    assert.equal(parsedOffer.category, 'lokata-oszczednosci');
    assert.equal(parsedOffer.rrsoOrRatePercent, 5.8);
    assert.ok(parsedOffer.validUntil?.startsWith('2028-12-31'));

    upsertHandyOffer({
      id: 'handy-toyota-active',
      bank: parsedOffer.bank || 'Toyota Bank',
      title: 'Indeksowane Konto Oszczędnościowe 5,8%',
      category: 'lokata-oszczednosci',
      headlineMetric: '5,8% w skali roku do 100 000 zł',
      rrsoOrRatePercent: 5.8,
      conditions: ['Nowe środki', 'Kapitalizacja miesięczna'],
      fees: ['0 zł za pierwszy przelew w miesiącu'],
      exclusions: ['Limit kwoty 100 000 zł'],
      validUntil: '2028-12-31',
      priority: 'pinned',
      enabled: true,
    });

    upsertHandyOffer({
      id: 'handy-toyota-expired',
      bank: 'Toyota Bank',
      title: 'Stara lokata archiwalna 7%',
      category: 'lokata-oszczednosci',
      headlineMetric: '7% w skali roku',
      rrsoOrRatePercent: 7,
      conditions: ['Tylko na 3 miesiące'],
      validUntil: '2022-01-01',
      priority: 'pinned',
      enabled: true,
    });

    upsertHandyOffer({
      id: 'handy-unrelated-pinned-loan',
      bank: 'PKO Bank Polski',
      title: 'Pożyczka gotówkowa PKO',
      category: 'kredyt-gotowkowy',
      headlineMetric: 'RRSO 12,14%',
      rrsoOrRatePercent: 12.14,
      conditions: ['Dla nowych klientów'],
      validUntil: '2028-12-31',
      priority: 'pinned',
      enabled: true,
    });

    const matches = selectRelevantHandyOffers({
      title: 'Nowa oferta oszczędnościowa w Toyota Banku',
      summary: 'Toyota Bank podniósł oprocentowanie na koncie oszczędnościowym do 5,8% do 100 000 zł.',
      category: 'finanse',
    });
    assert.ok(matches.length >= 1, 'At least the active matching handy offer must be selected');
    assert.equal(matches[0].offer.id, 'handy-toyota-active');
    assert.equal(
      matches.some((match) => match.offer.id === 'handy-unrelated-pinned-loan'),
      false,
      'Pinned but unrelated offers must not leak into an editorial offer context',
    );

    const unifiedRecords = toUnifiedOfferRecordsFromHandyOffers();
    assert.equal(unifiedRecords.length, 2);
    const savingsRecord = unifiedRecords.find((record) => record.id === 'handy-toyota-active');
    assert.ok(savingsRecord);
    assert.equal(savingsRecord.rrsoPercent, undefined, 'Savings handy offer must not coerce rate into rrsoPercent');

    // Integrate into unified catalog + resolveOfferDecisionSyncFromCatalog
    clearUnifiedCatalogCache();
    const unifiedCatalog = await getUnifiedOfferCatalog(false);
    const handyInUnified = unifiedCatalog.offers.find((o) => o.id === 'handy-toyota-active');
    assert.ok(handyInUnified, 'Active handy offer must merge into getUnifiedOfferCatalog()');
    assert.equal(handyInUnified.confirmedMetrics, true);

    const decision = resolveOfferDecisionSyncFromCatalog({
      catalog: unifiedCatalog,
      articleTitle: 'Nowa oferta oszczędnościowa w Toyota Banku — stawka 5,8%',
      articleSummary:
        'Toyota Bank podniósł oprocentowanie Indeksowanego Konta Oszczędnościowego do 5,8% w skali roku do 100 000 zł.',
      articleCategory: 'finanse',
      lockedOfferId: 'handy-toyota-active',
    });

    assert.equal(decision.snapshot.ctaMode, 'product_card');
    assert.ok(decision.snapshot.fitScore >= PRODUCT_CARD_THRESHOLD);
    assert.ok(decision.structuredOffer, 'Expected structuredOffer snapshot for handy offer');
    assert.equal(decision.structuredOffer?.unit, '%');
    assert.equal(decision.structuredOffer?.freshness_status, 'fresh');
    assert.equal(decision.structuredOffer?.completeness_ok, true);

    const newsFacts = buildStructuredNewsFacts({
      articleTitle: 'Nowa oferta oszczędnościowa w Toyota Banku — stawka 5,8%',
      articleUrl: 'https://www.bankier.pl/wiadomosc/toyota-bank-test.html',
      sourceName: 'Bankier.pl',
      summary:
        'Toyota Bank podniósł oprocentowanie Indeksowanego Konta Oszczędnościowego do 5,8% w skali roku do 100 000 zł.',
      articleFacts: ['Toyota Bank podniósł oprocentowanie do 5,8% do 100 000 zł.'],
      source: 'bankier-rss',
    });

    const scriptForClaimCheck: GeneratedScript = {
      scriptTitle: 'Toyota Bank 5,8% na koncie oszczędnościowym',
      sourceLabel: 'Bankier.pl',
      totalDurationSec: 20,
      schemaVersion: 'v2_editorial_commercial',
      hookAnalysis: {
        formulaUsed: 'list_tease',
        formulaLabel: 'Ranking',
        formatUsed: 'ranking_porownanie',
        formatLabel: 'Porównanie',
        hookText: 'Toyota Bank daje 5,8%!',
        wordCount: 5,
        hasConcreteNumber: true,
        triggersUsed: ['oszczędności'],
        viralComplianceNote: 'OK',
      },
      matchedOffer: {
        offerId: 'handy-toyota-active',
        title: decision.snapshot.displayLabel,
        categoryLabel: 'Lokaty i konta oszczędnościowe',
        targetUrl: decision.snapshot.canonicalUrl,
        canonicalUrl: decision.snapshot.canonicalUrl,
        ctaMode: 'product_card',
        relevanceScore: decision.snapshot.fitScore,
        relevanceReason: decision.snapshot.fitReason,
        clip3BridgeLine: 'Porównaj szczegóły oferty oszczędnościowej.',
        pinnedCommentText: `Sprawdź szczegóły na ${decision.snapshot.canonicalUrl}`,
      },
      offerDecisionSnapshot: decision.snapshot,
      newsFacts,
      structuredOffer: decision.structuredOffer,
      offerRelevance: decision.offerRelevance,
      calculation: null,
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
          factIds: [newsFacts[0].fact_id],
          visualCriteriaPl: 'Klient sprawdza oprocentowanie na telefonie',
          negativeExclusions: [],
          stockSearchQueries: { specific: 'savings', metaphor: 'piggybank', broad: 'finance' },
          onScreenText: '5,8% w Toyota Bank',
          voiceoverPl: 'Toyota Bank podniósł oprocentowanie do pięciu i osiem dziesiątych procent.',
          estimatedSpeechSec: 4,
        },
        {
          index: 2,
          startSec: 5,
          endSec: 12,
          targetDurationSec: 7,
          role: 'fact',
          roleLabel: 'Fakt',
          sceneRole: 'news_fact',
          dataOrigin: 'news',
          factIds: [newsFacts[0].fact_id],
          visualCriteriaPl: 'Wykres oprocentowania',
          negativeExclusions: [],
          stockSearchQueries: { specific: 'chart', metaphor: 'bank', broad: 'money' },
          onScreenText: 'Limit 100 000 zł',
          voiceoverPl: 'Wyższa stawka obowiązuje do stu tysięcy złotych.',
          estimatedSpeechSec: 4,
        },
        {
          index: 3,
          startSec: 12,
          endSec: 20,
          targetDurationSec: 8,
          role: 'payoff_cta',
          roleLabel: 'Oferta i CTA',
          sceneRole: 'cta',
          dataOrigin: 'offer',
          offerId: 'handy-toyota-active',
          visualCriteriaPl: 'Ekran końcowy porównywarki',
          negativeExclusions: [],
          stockSearchQueries: { specific: 'mobile banking', metaphor: 'arrow', broad: 'app' },
          onScreenText: 'raport-finansowy24.pl · nowe środki',
          voiceoverPl: 'Oferta dotyczy nowych środków — szczegóły sprawdzisz na raport-finansowy24.pl.',
          estimatedSpeechSec: 5,
        },
      ],
      fullVoiceoverPl:
        'Toyota Bank podniósł oprocentowanie do pięciu i osiem dziesiątych procent. Wyższa stawka obowiązuje do stu tysięcy złotych. Oferta dotyczy nowych środków — szczegóły sprawdzisz na raport-finansowy24.pl.',
      groundingSources: [
        { title: 'Bankier.pl', uri: 'https://www.bankier.pl/wiadomosc/toyota-bank-test.html' },
      ],
      groundedFactsSummary: '5,8% do 100 000 zł.',
      socialMeta: {
        tiktok: { caption: 'Szczegóły oferty (link afiliacyjny) w bio.', hashtags: ['#oszczedzanie'] },
        youtubeShorts: { title: 'Toyota Bank 5,8%', caption: 'Link partnerski w opisie.', hashtags: ['#oszczedzanie'] },
        instagramReels: { caption: 'Współpraca / link partnerski w opisie.', hashtags: ['#oszczedzanie'] },
      },
    };

    const claimReport = validateEditorialCommercialClaims(scriptForClaimCheck);
    assert.equal(
      claimReport.passed,
      true,
      `Expected handy offer script to pass claim validation, got issues: ${JSON.stringify(claimReport.issues)}`,
    );

    // 5. Portal-to-handy import prioritizes metric-backed offers across multiple categories (>12 items)
    const nowPortalIso = new Date().toISOString();
    const mockPortalOffers: AffiliateOffer[] = [
      ...Array.from({ length: 14 }, (_, idx) => ({
        id: `portal-hipo-${idx}`,
        title: `PKO BP Kredyt Hipoteczny Własny Kąt #${idx + 1}`,
        category: 'kredyt-hipoteczny' as const,
        categoryLabel: 'Kredyt hipoteczny',
        targetUrl: `https://tmlead.pl/redirect/hipo-${idx}`,
        partnerDomain: 'toomasz-money.oferty-kredytowe.pl',
        keyBenefit: 'Finansowanie zakupu nieruchomości',
        sourceType: 'live-product' as const,
        enabled: true,
        lastSyncedAt: nowPortalIso,
        newsKeywords: ['hipoteka'],
      })),
      {
        id: 'portal-velo-save',
        title: 'VeloBank Elastyczne Konto Oszczędnościowe 6,5%',
        category: 'lokata-oszczednosci',
        categoryLabel: 'Lokaty i konta oszczędnościowe',
        targetUrl: 'https://tmlead.pl/redirect/velo-save',
        partnerDomain: 'toomasz-money.oferty-kredytowe.pl',
        keyBenefit: '6,5% do 50 000 zł dla nowych środków',
        rrsoPercent: 6.5,
        sourceType: 'live-product',
        enabled: true,
        isPromoted: true,
        lastSyncedAt: nowPortalIso,
        newsKeywords: ['velobank', 'oszczędności'],
      },
      {
        id: 'portal-millennium-ror',
        title: 'Bank Millennium Konto 360° z premią 600 zł',
        category: 'konto-osobiste',
        categoryLabel: 'Konta osobiste z premią',
        targetUrl: 'https://tmlead.pl/redirect/millennium-360',
        partnerDomain: 'toomasz-money.oferty-kredytowe.pl',
        keyBenefit: 'Premia gotówkowa do 600 zł za aktywność',
        bonusPln: 600,
        sourceType: 'live-product',
        enabled: true,
        isNew: true,
        lastSyncedAt: nowPortalIso,
        newsKeywords: ['millennium', 'konto'],
      },
      {
        id: 'portal-alior-cash',
        title: 'Alior Bank Pożyczka Internetowa RRSO 9,9%',
        category: 'kredyt-gotowkowy',
        categoryLabel: 'Kredyt gotówkowy',
        targetUrl: 'https://tmlead.pl/redirect/alior-cash',
        partnerDomain: 'toomasz-money.oferty-kredytowe.pl',
        keyBenefit: 'RRSO 9,9% bez prowizji online',
        rrsoPercent: 9.9,
        sourceType: 'live-product',
        enabled: true,
        lastSyncedAt: nowPortalIso,
        newsKeywords: ['alior', 'gotówkowy'],
      },
    ];

    const firstImport = importPortalOffersToHandy(mockPortalOffers);
    assert.ok(
      firstImport.importedCount > 12,
      `Expected >12 portal offers imported across categories, got ${firstImport.importedCount}`,
    );
    assert.ok(
      firstImport.state.offers.some((o) => o.bank === 'VeloBank' && o.category === 'lokata-oszczednosci'),
      'Savings offer behind mortgages must be imported via category round-robin',
    );
    assert.ok(
      firstImport.state.offers.some((o) => o.bank === 'Bank Millennium' && o.bonusPln === 600),
      'Personal account bonus offer must be imported',
    );
    assert.ok(
      firstImport.state.offers.some((o) => o.bank === 'Alior Bank' && o.category === 'kredyt-gotowkowy'),
      'Cash loan offer must be imported',
    );

    const secondImport = importPortalOffersToHandy(mockPortalOffers);
    assert.equal(secondImport.importedCount, 0, 'Duplicate portal import must be idempotent');

    console.log('ALL RSS RECOVERY & HANDY OFFER CATALOG TESTS PASSED!');
  } finally {
    if (prevHandyPath === undefined) {
      delete process.env.HANDY_OFFERS_PATH;
    } else {
      process.env.HANDY_OFFERS_PATH = prevHandyPath;
    }
    clearHandyOffersCache();
    clearUnifiedCatalogCache();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
