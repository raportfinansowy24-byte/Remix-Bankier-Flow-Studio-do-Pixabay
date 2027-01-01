import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  dedupeNewsByTopicStems,
  isMacroB2BOrClickbaitNoise,
  passesPreAiHardFilter,
  warmAndRankNewsByOfferFit,
} from '../server/bankier.ts';
import { validateEditorialCommercialClaims } from '../src/utils/claimValidator.ts';
import type { GeneratedScript, NewsItem, StructuredOfferSnapshot } from '../src/types.ts';

function runGate(plan: unknown): { status: number; output: string } {
  const tmpFile = path.join(
    os.tmpdir(),
    `gate-hardlock-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
  );
  fs.writeFileSync(tmpFile, JSON.stringify(plan, null, 2), 'utf8');
  try {
    const out = execFileSync(process.execPath, ['scripts/gate-short.mjs', tmpFile], {
      encoding: 'utf8',
    });
    return { status: 0, output: String(out || '') };
  } catch (err) {
    const e = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
    return {
      status: e.status ?? 1,
      output: `${String(e.stdout || '')}${String(e.stderr || '')}`,
    };
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
}

function makeOkiMillenniumScript(overrides: Partial<GeneratedScript> = {}): GeneratedScript {
  const nowIso = new Date().toISOString();
  const validUntil = new Date(Date.now() + 86_400_000 * 30).toISOString();
  const structuredOffer: StructuredOfferSnapshot = {
    offer_id: 'offer-raiffeisen-lokata',
    provider: 'Raiffeisen Digital Bank',
    provider_id: 'raiffeisen',
    product_type: 'lokata-oszczednosci',
    value: 6.1,
    unit: '%',
    conditions: ['Dla nowych środków do 100 000 zł na 3 miesiące'],
    fees: ['0 zł za założenie i prowadzenie lokaty'],
    exclusions: ['Oferta nie obejmuje środków przeniesionych z innego konta w tym banku'],
    source_url: 'https://raport-finansowy24.pl/lokaty/raiffeisen',
    retrieved_at: nowIso,
    valid_until: validUntil,
    freshness_status: 'fresh',
    freshness_checked_at: nowIso,
    completeness_ok: true,
    match_resolution_status: 'matched_provider_product',
  };

  return {
    scriptTitle: 'OKI w Millennium a porównanie lokat',
    sourceLabel: 'Bankier.pl',
    totalDurationSec: 20,
    hookFormula: 'contrarian',
    videoFormat: 'przed_po',
    hookAnalysis: {
      formulaUsed: 'contrarian',
      formulaLabel: 'Kontrarianizm',
      formatUsed: 'przed_po',
      formatLabel: 'Przed / Po',
      hookText: 'OKI w Banku Millennium przyciąga limitem 100 000 zł.',
      wordCount: 9,
      hasConcreteNumber: true,
      triggersUsed: ['ciekawosc'],
      viralComplianceNote: 'OK',
    },
    matchedOffer: {
      offerId: 'offer-raiffeisen-lokata',
      title: 'Lokata Raiffeisen 6,1%',
      categoryLabel: 'Lokaty i oszczędności',
      targetUrl: 'https://raport-finansowy24.pl/lokaty/raiffeisen',
      canonicalUrl: 'https://raport-finansowy24.pl/lokaty/raiffeisen',
      ctaMode: 'product_card',
      relevanceScore: 86,
      relevanceReason: 'Dopasowanie kategorii oszczędności.',
      clip3BridgeLine: 'Sprawdź też ofertę partnerską Raiffeisen na raport-finansowy24.pl.',
      pinnedCommentText: 'Link partnerski do porównania lokat: https://raport-finansowy24.pl/lokaty/raiffeisen',
    },
    offerId: 'offer-raiffeisen-lokata',
    offerDecisionSnapshot: {
      id: 'snap-raiffeisen',
      ctaMode: 'product_card',
      offerId: 'offer-raiffeisen-lokata',
      categoryId: 'lokata-oszczednosci',
      canonicalUrl: 'https://raport-finansowy24.pl/lokaty/raiffeisen',
      displayLabel: 'Raiffeisen Lokata 6,1%',
      displayBenefit: '6,1% na 3 miesiące',
      displayValue: '6,1%',
      displayCta: 'Porównaj Raiffeisen na raport-finansowy24.pl',
      fitScore: 86,
      thresholdApplied: 80,
      fitReason: 'Dopasowanie kategorii oszczędności.',
      sourceVersion: 'test-v1',
      source: 'offers-feed',
      snapshotCreatedAt: nowIso,
      updatedAt: nowIso,
      expiresAt: validUntil,
      isStale: false,
    },
    newsFacts: [
      {
        fact_id: 'fact-oki-1',
        claim: 'Bank Millennium rozwija ofertę OKI z limitem 100 000 zł bez podatku Belki.',
        source_name: 'Bankier.pl',
        source_url: 'https://www.bankier.pl/wiadomosc/oki-millennium-100-tys.html',
        publication_date: nowIso,
        retrieved_at: nowIso,
        verification_status: 'verified_source',
        numeric_tokens: [{ value: 100000, unit: 'zł', raw: '100 000 zł' }],
      },
    ],
    structuredOffer,
    offerRelevance: {
      score: 86,
      band: 'approved_candidate',
      dimensions: {
        thematicFit: 25,
        viewerProblemFit: 20,
        freshnessAndCompleteness: 18,
        conditionsNarrability: 13,
        ctaAlignment: 10,
      },
      blockingReasons: [],
      requiresHumanConfirmation: false,
    },
    schemaVersion: 'v2_editorial_commercial',
    clips: [
      {
        index: 1,
        role: 'hook',
        roleLabel: 'Hook',
        sceneRole: 'hook',
        dataOrigin: 'news',
        factIds: ['fact-oki-1'],
        startSec: 0,
        endSec: 5,
        targetDurationSec: 5,
        visualCriteriaPl: 'Aplikacja bankowa na telefonie',
        negativeExclusions: [],
        voiceoverPl: 'Bank Millennium rozwija konto OKI z limitem 100 000 zł.',
        onScreenText: 'Limit OKI 100 000 zł',
        estimatedSpeechSec: 4.5,
        stockSearchQueries: {
          specific: 'mobile banking app phone',
          metaphor: 'financial freedom growth',
          broad: 'smartphone finance',
        },
      },
      {
        index: 2,
        role: 'proof',
        roleLabel: 'Przykład rynkowy',
        sceneRole: 'market_example',
        dataOrigin: 'offer',
        offerId: 'offer-raiffeisen-lokata',
        startSec: 5,
        endSec: 10,
        targetDurationSec: 5,
        visualCriteriaPl: 'Oszczędności i lokata bankowa',
        negativeExclusions: [],
        voiceoverPl:
          'Dla porównania, przykładowo w ofercie partnerskiej Raiffeisen lokata daje 6,1% w skali roku.',
        onScreenText: 'Przykład: Raiffeisen 6,1%',
        estimatedSpeechSec: 4.8,
        stockSearchQueries: {
          specific: 'savings bank deposit jar',
          metaphor: 'interest rate chart',
          broad: 'personal savings',
        },
      },
      {
        index: 3,
        role: 'context',
        roleLabel: 'Warunki',
        sceneRole: 'conditions',
        dataOrigin: 'offer',
        offerId: 'offer-raiffeisen-lokata',
        protectedConditionSummary: 'Dla nowych środków do 100 000 zł na 3 miesiące',
        startSec: 10,
        endSec: 15,
        targetDurationSec: 5,
        visualCriteriaPl: 'Kalendarz i warunki umowy',
        negativeExclusions: [],
        voiceoverPl:
          'Warunek to nowe środki do 100 000 zł na 3 miesiące i 0 zł za założenie lokaty.',
        onScreenText: 'Nowe środki · 3 mies.',
        estimatedSpeechSec: 4.6,
        stockSearchQueries: {
          specific: 'calendar contract review',
          metaphor: 'reading fine print',
          broad: 'signing bank document',
        },
      },
      {
        index: 4,
        role: 'payoff_cta',
        roleLabel: 'CTA',
        sceneRole: 'cta',
        dataOrigin: 'editorial',
        startSec: 15,
        endSec: 20,
        targetDurationSec: 5,
        visualCriteriaPl: 'Strona raport-finansowy24.pl na telefonie',
        negativeExclusions: [],
        voiceoverPl:
          'Sprawdź szczegóły oferty partnerskiej Raiffeisen na raport finansowy dwadzieścia cztery kropka pl.',
        onScreenText: 'raport-finansowy24.pl',
        estimatedSpeechSec: 4.7,
        stockSearchQueries: {
          specific: 'smartphone finance website',
          metaphor: 'online comparison tool',
          broad: 'person checking phone',
        },
      },
    ],
    fullVoiceoverPl: '',
    socialMeta: {
      tiktok: { caption: 'OKI w Millennium i przykład Raiffeisen (link partnerski)', hashtags: [] },
      youtubeShorts: { title: 'OKI i lokaty', caption: 'Link partnerski w opisie.', hashtags: [] },
      instagramReels: { caption: 'Link partnerski do porównania lokat.', hashtags: [] },
    },
    groundingSources: [],
    groundedFactsSummary: '',
    ...overrides,
  };
}

async function run() {
  const nowIso = new Date().toISOString();

  // 1. News hard filter: title-only without numbers & B2B/clickbait noise ALWAYS rejected
  assert.equal(
    passesPreAiHardFilter({
      title: 'Bank wprowadza nową opłatę za prowadzenie konta',
      summary: '',
      contentStatus: 'title-only',
      hasVerifiedNumbers: false,
      publishedAt: nowIso,
    }),
    false,
    'title-only without numbers must be hard-cut before AI',
  );
  assert.equal(
    isMacroB2BOrClickbaitNoise(
      'Dochody budżetu z VAT wzrosły o 12 mld zł',
      'Ministerstwo podało wpływy budżetowe za kwartał.',
    ),
    true,
    'Macro B2B budget news in mld zł must be rejected',
  );
  assert.equal(
    isMacroB2BOrClickbaitNoise('Szok! Wielka zmiana od jutra w bankach', 'Sprawdź co się zmienia.'),
    true,
    'Clickbait headline without concrete number must be rejected',
  );
  assert.equal(
    passesPreAiHardFilter({
      title: 'Lokata daje 6% w skali roku',
      summary: 'Bank podniósł oprocentowanie lokaty do 6% dla kwot do 50 000 zł na 3 miesiące.',
      articleFacts: ['Oprocentowanie lokaty wynosi 6% dla kwot do 50 000 zł.'],
      contentStatus: 'full',
      hasVerifiedNumbers: true,
      publishedAt: nowIso,
    }),
    true,
    'Concrete consumer finance news with lead and numbers must pass',
  );

  // 2. Topic-stem deduplication keeps the richest article per event
  const deduped = dedupeNewsByTopicStems([
    {
      id: 'dup-stub',
      title: 'RPP utrzymuje stopy procentowe na poziomie 5,75%',
      summary: '',
      link: 'https://news.google.com/rss/articles/xyz',
      category: 'finanse',
      publishedAt: nowIso,
      source: 'bankier-rss',
      contentStatus: 'title-only',
      hasVerifiedNumbers: true,
      finalNewsScore: 40,
    },
    {
      id: 'dup-rich',
      title: 'RPP utrzymuje stopy procentowe bez zmian na poziomie 5,75%',
      summary: 'Rada Polityki Pieniężnej zostawiła stopę referencyjną na poziomie 5,75%, co stabilizuje raty kredytów.',
      link: 'https://www.money.pl/rpp-stopy-575.html',
      category: 'finanse',
      publishedAt: nowIso,
      source: 'finance-rss',
      contentStatus: 'full',
      hasVerifiedNumbers: true,
      articleFacts: ['Stopa referencyjna wynosi 5,75%.'],
      finalNewsScore: 70,
    },
  ] as NewsItem[]);
  assert.equal(deduped.length, 1, 'Duplicate topic from different portals must collapse to 1');
  assert.equal(deduped[0].id, 'dup-rich', 'Must keep the richest non-Google-News article');

  // 3. Cold-start catalog warmup attaches unified shortReadinessStatus
  const warmed = await warmAndRankNewsByOfferFit([
    {
      id: 'warm-1',
      title: 'Lokata daje 6,5% na nowe środki',
      summary: 'Bank oferuje 6,5% na lokacie kwartalnej do 50 000 zł dla nowych klientów.',
      link: 'https://www.money.pl/lokata-65.html',
      category: 'finanse',
      publishedAt: nowIso,
      source: 'finance-rss',
      contentStatus: 'full',
      hasVerifiedNumbers: true,
    },
  ]);
  assert.ok(
    ['ready_offer', 'ready_calculator', 'neutral'].includes(warmed[0].shortReadinessStatus || ''),
    'warmAndRankNewsByOfferFit must set unified shortReadinessStatus',
  );

  // 4. Claim Validator contract: OKI/Millennium news + Raiffeisen offer
  const validSeparated = validateEditorialCommercialClaims(makeOkiMillenniumScript(), {
    requireAffiliateDisclosure: true,
  });
  assert.equal(
    validSeparated.passed,
    true,
    `Expected separated OKI/Millennium + Raiffeisen script to PASS, got: ${JSON.stringify(validSeparated.issues)}`,
  );

  // 4b. Mixing Millennium/OKI inside Raiffeisen market_example -> CRITICAL block
  const mixedBrandScript = makeOkiMillenniumScript();
  mixedBrandScript.clips[1].voiceoverPl =
    'Dla porównania, przykładowo w ofercie partnerskiej Raiffeisen konto OKI w Banku Millennium daje 6,1%.';
  const mixedBrandReport = validateEditorialCommercialClaims(mixedBrandScript);
  assert.equal(mixedBrandReport.passed, false);
  assert.ok(
    mixedBrandReport.issues.some((i) => i.code === 'CROSS_BANK_IDENTITY_MISMATCH'),
    'Expected CROSS_BANK_IDENTITY_MISMATCH when OKI/Millennium is mixed into Raiffeisen offer scene',
  );

  // 4c. Missing explicit transition in market_example when news bank != offer bank -> CRITICAL block
  const noTransitionScript = makeOkiMillenniumScript();
  noTransitionScript.clips[1].voiceoverPl = 'W ofercie Raiffeisen lokata daje 6,1% w skali roku.';
  const noTransitionReport = validateEditorialCommercialClaims(noTransitionScript);
  assert.equal(noTransitionReport.passed, false);
  assert.ok(
    noTransitionReport.issues.some((i) => i.code === 'OFFER_PRESENTED_AS_NEWS_FACT'),
    'Expected OFFER_PRESENTED_AS_NEWS_FACT when market_example lacks explicit transition across different banks',
  );

  // 4d. Mismatched offerId between scene and structuredOffer -> CRITICAL block
  const badOfferIdScript = makeOkiMillenniumScript();
  badOfferIdScript.clips[1].offerId = 'offer-millennium-oki';
  const badOfferIdReport = validateEditorialCommercialClaims(badOfferIdScript);
  assert.equal(badOfferIdReport.passed, false);
  assert.ok(
    badOfferIdReport.issues.some((i) => i.code === 'CROSS_BANK_IDENTITY_MISMATCH'),
    'Expected CROSS_BANK_IDENTITY_MISMATCH on mismatched clip.offerId',
  );

  // 5. Hard-lock gate-short.mjs regression: OKI/Millennium + Raiffeisen
  const basePlan = {
    hook: 'Bank Millennium rozwija konto OKI z limitem 100 000 zł.',
    cta: 'Sprawdź ofertę Raiffeisen na raport-finansowy24.pl',
    offerId: 'offer-raiffeisen-lokata',
    activeOffer: { id: 'offer-raiffeisen-lokata', provider: 'Raiffeisen Digital Bank', title: 'Lokata Raiffeisen 6,1%' },
    facts: ['Bank Millennium rozwija ofertę OKI z limitem 100 000 zł bez podatku Belki.'],
    scenes: [
      {
        index: 1,
        role: 'hook',
        sceneRole: 'hook',
        dataOrigin: 'news',
        duration: 5,
        voiceoverPl: 'Bank Millennium rozwija konto OKI z limitem 100 000 zł.',
        onScreenText: 'Limit OKI 100 000 zł',
        stockSearchQueries: { specific: 'mobile banking app phone' },
      },
      {
        index: 2,
        role: 'proof',
        sceneRole: 'market_example',
        dataOrigin: 'offer',
        offerId: 'offer-raiffeisen-lokata',
        duration: 5,
        voiceoverPl: 'Dla porównania, przykładowo w ofercie partnerskiej Raiffeisen lokata daje 6,1%.',
        onScreenText: 'Raiffeisen 6,1%',
        stockSearchQueries: { specific: 'savings bank deposit jar' },
      },
      {
        index: 3,
        role: 'context',
        sceneRole: 'conditions',
        dataOrigin: 'offer',
        offerId: 'offer-raiffeisen-lokata',
        duration: 5,
        voiceoverPl: 'Warunek to nowe środki na 3 miesiące i 0 zł opłaty za założenie.',
        onScreenText: 'Nowe środki · 3 mies.',
        stockSearchQueries: { specific: 'calendar contract review' },
      },
      {
        index: 4,
        role: 'payoff_cta',
        sceneRole: 'cta',
        dataOrigin: 'editorial',
        duration: 5,
        voiceoverPl: 'Sprawdź ofertę Raiffeisen na raport finansowy dwadzieścia cztery kropka pl.',
        onScreenText: 'raport-finansowy24.pl',
        stockSearchQueries: { specific: 'smartphone finance website' },
      },
    ],
  };

  const gatePass = runGate(basePlan);
  assert.equal(gatePass.status, 0, `Expected gate-short PASS for separated OKI/Millennium + Raiffeisen, got: ${gatePass.output}`);

  const gateMixedBrand = runGate({
    ...basePlan,
    scenes: basePlan.scenes.map((s, idx) =>
      idx === 1
        ? {
            ...s,
            voiceoverPl: 'W ofercie Raiffeisen lokata jak konto OKI w Banku Millennium daje 6,1%.',
            onScreenText: 'OKI Millennium 6,1%',
          }
        : s,
    ),
  });
  assert.equal(gateMixedBrand.status, 1, 'Expected FAIL on mixing OKI/Millennium in Raiffeisen market_example');
  assert.match(gateMixedBrand.output, /offer_mismatch/);

  const gateNewsLeak = runGate({
    ...basePlan,
    scenes: basePlan.scenes.map((s, idx) =>
      idx === 0
        ? {
            ...s,
            sceneRole: 'news_fact',
            dataOrigin: 'news',
            voiceoverPl: 'Raiffeisen i Bank Millennium rozwijają OKI z limitem 100 000 zł.',
            onScreenText: 'Raiffeisen OKI 100 000 zł',
          }
        : s,
    ),
  });
  assert.equal(gateNewsLeak.status, 1, 'Expected FAIL when Raiffeisen brand leaks into news_fact scene');
  assert.match(gateNewsLeak.output, /offer_mismatch/);

  const gateMultiAmount = runGate({
    ...basePlan,
    scenes: basePlan.scenes.map((s, idx) =>
      idx === 2 ? { ...s, onScreenText: '500 zł albo 1000 zł' } : s,
    ),
  });
  assert.equal(gateMultiAmount.status, 1, 'Expected FAIL on multi_amount_on_screen');
  assert.match(gateMultiAmount.output, /multi_amount_on_screen/);

  const gateMirror = runGate({
    ...basePlan,
    scenes: basePlan.scenes.map((s, idx) =>
      idx === 0 ? { ...s, onScreenText: s.voiceoverPl } : s,
    ),
  });
  assert.equal(gateMirror.status, 1, 'Expected FAIL on caption_mirrors_vo');
  assert.match(gateMirror.output, /caption_mirrors_vo/);

  console.log('ALL NEWS/OFFER HARD-LOCK & OKI/MILLENNIUM vs RAIFFEISEN REGRESSION TESTS PASSED!');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
