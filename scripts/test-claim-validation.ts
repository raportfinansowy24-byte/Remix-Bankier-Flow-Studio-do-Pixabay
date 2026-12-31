import assert from 'node:assert/strict';
import { createDeterministicCalculation } from '../server/financialCalculator.ts';
import { evaluateGeneratorPreRenderQa } from '../server/generatorQa.ts';
import {
  type GeneratedScript,
  type NewsFactItem,
  type StockSceneClip,
  type StructuredOfferSnapshot,
} from '../src/types.ts';
import {
  buildStructuredNewsFacts,
  extractNumericTokensFromText,
  resolveHookNewsAttribution,
  selectNewsFactIdsForText,
} from '../server/editorialFacts.ts';
import {
  extractCanonicalNumericTokens,
  getCanonicalTokensForFact,
  matchNumericTokenAgainstPool,
} from '../src/utils/numericClaims.ts';
import { selectProofScenePromotionIndices } from '../server/sceneQaNormalization.ts';
import {
  inferEditorialRoleFromLegacyRole,
  mapEditorialRoleToLegacyRole,
  validateEditorialCommercialClaims,
} from '../src/utils/claimValidator.ts';
import {
  evaluatePreRenderQa,
  evaluateRetentionQa,
} from '../src/utils/scriptQa.ts';

function makeBaseNewsFacts(): NewsFactItem[] {
  return [
    {
      fact_id: 'nf-1',
      claim: 'RPP utrzymała stopę referencyjną NBP na poziomie 5,75%.',
      numeric_tokens: [{ value: 5.75, unit: '%', raw: '5,75%' }],
      source_name: 'Bankier.pl',
      source_url: 'https://www.bankier.pl/wiadomosc/rpp-5-75.html',
      publication_date: '2026-12-16T09:00:00.000Z',
      retrieved_at: '2026-12-16T09:10:00.000Z',
      verification_status: 'verified_source',
    },
  ];
}

function makeFreshOffer(): StructuredOfferSnapshot {
  return {
    offer_id: 'm2m-680',
    provider: 'PKO Bank Polski',
    provider_id: 'pko-bp',
    product_type: 'kredyt-gotowkowy',
    value: 11.49,
    unit: 'RRSO',
    conditions: ['Minimalna kwota pożyczki 1500 zł', 'Wniosek online bez prowizji'],
    fees: ['0% prowizji przy wniosku online'],
    exclusions: ['Oferta dla nowych wnioskujących po ocenie zdolności'],
    source_url: 'https://raport-finansowy24.pl/pozyczki/pko-bp',
    internal_tracking_url: 'https://tmlead.pl/redirect/388900_680',
    retrieved_at: '2026-12-16T09:30:00.000Z',
    valid_until: '2026-12-31T23:59:59.000Z',
    freshness_status: 'fresh',
    freshness_checked_at: '2026-12-16T09:30:00.000Z',
    completeness_ok: true,
    match_resolution_status: 'matched_provider_product',
  };
}

function makeClip(overrides: Partial<StockSceneClip> & Pick<StockSceneClip, 'index' | 'role' | 'voiceoverPl' | 'onScreenText'>): StockSceneClip {
  return {
    startSec: (overrides.index - 1) * 3,
    endSec: overrides.index * 3,
    targetDurationSec: 3,
    roleLabel: overrides.role,
    visualCriteriaPl: 'Osoba sprawdzająca finanse na telefonie',
    negativeExclusions: [],
    stockSearchQueries: { specific: 'finance phone', metaphor: 'money', broad: 'office' },
    estimatedSpeechSec: 2.5,
    ...overrides,
  };
}

function makeValidV2ScriptWithOffer(): GeneratedScript {
  const calc = createDeterministicCalculation({
    calculator_key: 'cash_loan_interest_estimate',
    input_values: { loanAmountPln: 20_000, annualRatePercent: 10.5, months: 36 },
    assumptions: ['Raty równe annuitetowe'],
    calculated_at: '2026-12-16T09:35:00.000Z',
  });
  assert.ok(calc);
  const offer = makeFreshOffer();

  return {
    schemaVersion: 'v2_editorial_commercial',
    scriptTitle: 'Stopy 5,75% a rata pożyczki',
    sourceLabel: 'Bankier.pl',
    totalDurationSec: 21,
    newsFacts: makeBaseNewsFacts(),
    structuredOffer: offer,
    calculation: calc,
    offerRelevance: {
      score: 88,
      band: 'approved_candidate',
      dimensions: {
        thematicFit: 26,
        viewerProblemFit: 22,
        freshnessAndCompleteness: 18,
        conditionsNarrability: 13,
        ctaAlignment: 9,
      },
      blockingReasons: [],
      requiresHumanConfirmation: false,
    },
    offerDecisionSnapshot: {
      id: 'snap-1',
      ctaMode: 'product_card',
      offerId: offer.offer_id,
      fitScore: 88,
      thresholdApplied: 80,
      fitReason: 'Wysoka zgodność tematyczna',
      canonicalUrl: offer.source_url,
      internalTrackingUrl: offer.internal_tracking_url,
      displayLabel: 'PKO Bank Polski',
      displayBenefit: 'Wniosek online bez prowizji',
      displayValue: '11,49% RRSO',
      displayCta: 'Przykład rynkowy · oferta partnerska',
      preFinalBarLabel: 'PRZYKŁAD RYNKOWY · OFERTA PARTNERSKA',
      sourceVersion: 'cat-20261216-c4f3ceece6b2',
      source: 'comparator+feed',
      snapshotCreatedAt: '2026-12-16T09:35:00.000Z',
      updatedAt: offer.retrieved_at,
      expiresAt: offer.valid_until || '2026-12-31T23:59:59.000Z',
      isStale: false,
    },
    hookAnalysis: {
      formulaUsed: 'contrarian',
      formulaLabel: 'Contrarian Claim',
      formatUsed: 'edukacja_rozrywka',
      formatLabel: 'Edukacja',
      hookText: 'Stopy stoją, ale koszt raty zależy od marży.',
      wordCount: 8,
      hasConcreteNumber: false,
      triggersUsed: ['ciekawosc'],
      viralComplianceNote: 'OK',
    },
    matchedOffer: {
      offerId: offer.offer_id,
      title: 'PKO Bank Polski - Pożyczka gotówkowa',
      categoryLabel: 'Kredyty gotówkowe',
      targetUrl: offer.source_url,
      canonicalUrl: offer.source_url,
      ctaMode: 'product_card',
      relevanceScore: 88,
      relevanceReason: 'Tematyczna zgodność',
      clip3BridgeLine: 'Przykładowo w ofercie PKO Banku Polskiego RRSO wynosi 11,49%.',
      pinnedCommentText: 'Przykład rynkowy (link partnerski): sprawdź warunki na raport-finansowy24.pl.',
    },
    clips: [
      makeClip({
        index: 1,
        role: 'hook',
        sceneRole: 'hook',
        dataOrigin: 'editorial',
        voiceoverPl: 'Stopy stoją, ale koszt pożyczki nie spada sam.',
        onScreenText: 'STOPY STOJĄ — A RATY?',
      }),
      makeClip({
        index: 2,
        role: 'fact',
        sceneRole: 'news_fact',
        dataOrigin: 'news',
        factIds: ['nf-1'],
        voiceoverPl: 'Według Bankiera stopa NBP wynosi 5,75%.',
        onScreenText: 'STOPA NBP: 5,75% (BANKIER.PL)',
      }),
      makeClip({
        index: 3,
        role: 'context',
        sceneRole: 'viewer_impact',
        dataOrigin: 'editorial',
        voiceoverPl: 'Dla kredytobiorcy liczy się całkowity koszt raty.',
        onScreenText: 'LICZY SIĘ KOSZT CAŁKOWITY',
      }),
      makeClip({
        index: 4,
        role: 'proof',
        sceneRole: 'market_example',
        dataOrigin: 'offer',
        offerId: offer.offer_id,
        voiceoverPl: 'Przykładowo w ofercie PKO Bank Polski RRSO wynosi 11,49%.',
        onScreenText: 'PRZYKŁAD RYNKOWY: 11,49% RRSO',
      }),
      makeClip({
        index: 5,
        role: 'context',
        sceneRole: 'conditions',
        dataOrigin: 'offer',
        offerId: offer.offer_id,
        protectedConditionSummary: 'Minimalna kwota 1500 zł i wniosek online bez prowizji',
        voiceoverPl: 'Warunek to minimum 1500 zł i wniosek online.',
        onScreenText: 'WARUNEK: MIN. 1500 ZŁ · WNIOSEK ONLINE',
      }),
      makeClip({
        index: 6,
        role: 'proof',
        sceneRole: 'payoff',
        dataOrigin: 'calculation',
        calculationId: calc.calculation_id,
        voiceoverPl: `Przy 20000 zł na 36 miesięcy rata to ${calc.result.primary_value} zł.`,
        onScreenText: `RATA: ${calc.result.primary_value} ZŁ`,
      }),
      makeClip({
        index: 7,
        role: 'payoff_cta',
        sceneRole: 'cta',
        dataOrigin: 'editorial',
        voiceoverPl: 'Porównaj warunki i regulamin na raport-finansowy24.pl.',
        onScreenText: 'RAPORT-FINANSOWY24.PL',
      }),
    ],
    fullVoiceoverPl: '',
    socialMeta: {
      tiktok: { caption: 'Materiał zawiera link partnerski. #finanse', hashtags: ['finanse'] },
      youtubeShorts: { title: 'Stopy 5,75%', caption: 'Przykład rynkowy · oferta partnerska', hashtags: ['finanse'] },
      instagramReels: { caption: 'Materiał zawiera link partnerski', hashtags: ['finanse'] },
    },
    groundingSources: [{ title: 'Bankier', uri: 'https://www.bankier.pl/wiadomosc/rpp-5-75.html' }],
    groundedFactsSummary: 'Stopa NBP 5,75%',
  };
}

function main() {
  // F.5 role mappings
  assert.equal(mapEditorialRoleToLegacyRole('market_example'), 'proof');
  assert.equal(mapEditorialRoleToLegacyRole('conditions'), 'context');
  assert.equal(mapEditorialRoleToLegacyRole('news_fact'), 'fact');
  assert.equal(
    inferEditorialRoleFromLegacyRole(
      { index: 4, role: 'proof', dataOrigin: 'offer' },
      6,
    ),
    'market_example',
  );

  // Spec #12: Valid v2 script with fresh offer, conditions, calculation & affiliate disclosure
  const validScript = makeValidV2ScriptWithOffer();
  const report12 = validateEditorialCommercialClaims(validScript, {
    requireAffiliateDisclosure: true,
  });
  assert.equal(report12.passed, true, `Expected #12 to pass, got issues: ${JSON.stringify(report12.issues)}`);
  assert.equal(report12.criticalCount, 0);

  // Spec #13 & #19: Pure informational script without commercial offer passes cleanly
  const editorialOnly: GeneratedScript = {
    ...makeValidV2ScriptWithOffer(),
    matchedOffer: null,
    structuredOffer: null,
    offerRelevance: undefined,
    offerDecisionSnapshot: {
      id: 'snap-neutral',
      ctaMode: 'neutral_cta',
      fitScore: 20,
      thresholdApplied: 80,
      fitReason: 'Brak pasującej oferty',
      canonicalUrl: 'https://raport-finansowy24.pl',
      displayLabel: 'Podsumowanie',
      displayBenefit: 'Dane Bankier.pl',
      displayValue: '5,75%',
      displayCta: 'Obserwuj po więcej danych',
      sourceVersion: 'v2',
      source: 'fallback',
      snapshotCreatedAt: '2026-12-16T09:35:00.000Z',
      updatedAt: '2026-12-16T09:35:00.000Z',
      expiresAt: '2026-12-16T09:45:00.000Z',
      isStale: false,
    },
    clips: [
      makeClip({
        index: 1,
        role: 'hook',
        sceneRole: 'hook',
        dataOrigin: 'editorial',
        voiceoverPl: 'Dlaczego stopy procentowe zatrzymano?',
        onScreenText: 'CO DALEJ ZE STOPAMI?',
      }),
      makeClip({
        index: 2,
        role: 'fact',
        sceneRole: 'news_fact',
        dataOrigin: 'news',
        factIds: ['nf-1'],
        voiceoverPl: 'Według Bankiera stopa NBP to 5,75%.',
        onScreenText: 'STOPA NBP: 5,75%',
      }),
      makeClip({
        index: 3,
        role: 'context',
        sceneRole: 'viewer_impact',
        dataOrigin: 'editorial',
        voiceoverPl: 'To stabilizuje raty w krótkim terminie.',
        onScreenText: 'KRÓTKOTERMINOWA STABILIZACJA',
      }),
      makeClip({
        index: 4,
        role: 'payoff_cta',
        sceneRole: 'cta',
        dataOrigin: 'editorial',
        voiceoverPl: 'Obserwuj kanał po kolejne analizy.',
        onScreenText: 'RAPORTFINANSOWY24',
      }),
    ],
  };
  const report19 = validateEditorialCommercialClaims(editorialOnly);
  assert.equal(report19.passed, true);

  // Spec #16: Offer provider/value injected inside news_fact scene
  const mixedSource = makeValidV2ScriptWithOffer();
  mixedSource.clips[1] = makeClip({
    index: 2,
    role: 'fact',
    sceneRole: 'news_fact',
    dataOrigin: 'news',
    factIds: ['nf-1'],
    voiceoverPl: 'Według Bankiera PKO Bank Polski daje 11,49% i stopa wynosi 5,75%.',
    onScreenText: 'BANKIER: PKO 11,49%',
  });
  const report16 = validateEditorialCommercialClaims(mixedSource);
  assert.equal(report16.passed, false);
  assert.ok(report16.issues.some((i) => i.code === 'OFFER_PRESENTED_AS_NEWS_FACT'));

  // Rule 1: News fact without source attribution
  const unattributed = makeValidV2ScriptWithOffer();
  unattributed.clips[1] = makeClip({
    index: 2,
    role: 'fact',
    sceneRole: 'news_fact',
    dataOrigin: 'news',
    factIds: [],
    voiceoverPl: 'Stopa NBP wynosi 5,75%.',
    onScreenText: '5,75%',
  });
  const reportRule1 = validateEditorialCommercialClaims(unattributed);
  assert.equal(reportRule1.passed, false);
  assert.ok(reportRule1.issues.some((i) => i.code === 'UNATTRIBUTED_NEWS_FACT'));

  // Spec #15: Incomplete offer conditions OR dropped condition under rewrite budget
  const droppedCondition = makeValidV2ScriptWithOffer();
  droppedCondition.clips[4] = makeClip({
    index: 5,
    role: 'context',
    sceneRole: 'conditions',
    dataOrigin: 'offer',
    offerId: 'm2m-680',
    protectedConditionSummary: 'Minimalna kwota 1500 zł i wniosek online bez prowizji',
    voiceoverPl: 'Szybka decyzja kredytowa przez telefon.',
    onScreenText: 'SZYBKA DECYZJA',
  });
  const report15 = validateEditorialCommercialClaims(droppedCondition);
  assert.equal(report15.passed, false);
  assert.ok(report15.issues.some((i) => i.code === 'VOICEOVER_BUDGET_DROPPED_CONDITION'));

  // Rule 4: Invalid unit (RRSO disguised as nominal %)
  const wrongUnit = makeValidV2ScriptWithOffer();
  wrongUnit.clips[3] = makeClip({
    index: 4,
    role: 'proof',
    sceneRole: 'market_example',
    dataOrigin: 'offer',
    offerId: 'm2m-680',
    voiceoverPl: 'Przykładowo w ofercie PKO Bank Polski oprocentowanie to 11,49%.',
    onScreenText: 'PRZYKŁAD RYNKOWY: 11,49%',
  });
  const reportUnit = validateEditorialCommercialClaims(wrongUnit);
  assert.equal(reportUnit.passed, false);
  assert.ok(reportUnit.issues.some((i) => i.code === 'INVALID_OR_MISSING_UNIT'));

  // Spec #17: Tampered calculation result fails ClaimValidation
  const badCalc = makeValidV2ScriptWithOffer();
  badCalc.calculation = {
    ...badCalc.calculation!,
    result: { ...badCalc.calculation!.result, primary_value: 299 },
  };
  const report17 = validateEditorialCommercialClaims(badCalc);
  assert.equal(report17.passed, false);
  assert.ok(report17.issues.some((i) => i.code === 'INVALID_OR_UNREPRODUCIBLE_CALCULATION'));

  // Rule 7: Guaranteed profit language forbidden
  const guaranteedProfit = makeValidV2ScriptWithOffer();
  guaranteedProfit.clips[2] = makeClip({
    index: 3,
    role: 'context',
    sceneRole: 'viewer_impact',
    dataOrigin: 'editorial',
    voiceoverPl: 'To gwarantowany zysk bez żadnego ryzyka.',
    onScreenText: 'GWARANTOWANY ZYSK',
  });
  const reportRule7 = validateEditorialCommercialClaims(guaranteedProfit);
  assert.equal(reportRule7.passed, false);
  assert.ok(reportRule7.issues.some((i) => i.code === 'GUARANTEED_PROFIT_CLAIM'));

  // Spec #18: Unsupported CTA promise on neutral_cta
  const badCta = {
    ...editorialOnly,
    clips: [
      ...editorialOnly.clips.slice(0, 3),
      makeClip({
        index: 4,
        role: 'payoff_cta',
        sceneRole: 'cta',
        dataOrigin: 'editorial',
        voiceoverPl: 'Odbierz 600 zł premii z linku partnerskiego.',
        onScreenText: 'ODBIERZ 600 ZŁ',
      }),
    ],
  };
  const report18 = validateEditorialCommercialClaims(badCta);
  assert.equal(report18.passed, false);
  assert.ok(report18.issues.some((i) => i.code === 'CTA_UNSUPPORTED_PROMISE'));

  // Spec #14 / F.3: Unconfirmed 60-79 offer or non-fresh offer blocks gate
  const unconfirmed65 = makeValidV2ScriptWithOffer();
  unconfirmed65.offerRelevance = {
    ...unconfirmed65.offerRelevance!,
    score: 68,
    band: 'requires_confirmation',
    requiresHumanConfirmation: true,
    confirmedByUser: false,
  };
  const reportF3 = validateEditorialCommercialClaims(unconfirmed65);
  assert.equal(reportF3.passed, false);
  assert.ok(reportF3.issues.some((i) => i.code === 'OFFER_NOT_FRESH_AT_GATE'));

  // Decision F.4: v1_legacy script compatibility vs stale offer guard
  const legacyClean: GeneratedScript = {
    scriptTitle: 'Starszy materiał',
    sourceLabel: 'Bankier.pl',
    totalDurationSec: 20,
    hookAnalysis: makeValidV2ScriptWithOffer().hookAnalysis,
    matchedOffer: null,
    clips: [
      makeClip({
        index: 1,
        role: 'hook',
        voiceoverPl: 'Krótki starszy hook.',
        onScreenText: 'STARSZY HOOK',
      }),
      makeClip({
        index: 2,
        role: 'payoff_cta',
        voiceoverPl: 'Sprawdź szczegóły na portalu.',
        onScreenText: 'SZCZEGÓŁY',
      }),
    ],
    fullVoiceoverPl: 'Krótki starszy hook. Sprawdź szczegóły na portalu.',
    socialMeta: makeValidV2ScriptWithOffer().socialMeta,
    groundingSources: [],
    groundedFactsSummary: '',
  };
  const legacyCleanReport = validateEditorialCommercialClaims(legacyClean);
  assert.equal(legacyCleanReport.passed, true);
  assert.equal(legacyCleanReport.legacyCompatibilityMode, true);
  assert.equal(legacyCleanReport.warningCount, 1);

  const legacyWithStaleOffer: GeneratedScript = {
    ...legacyClean,
    offerDecisionSnapshot: {
      ...makeValidV2ScriptWithOffer().offerDecisionSnapshot!,
      ctaMode: 'product_card',
      isStale: true,
    },
  };
  const legacyStaleReport = validateEditorialCommercialClaims(legacyWithStaleOffer);
  assert.equal(legacyStaleReport.passed, false);
  assert.ok(legacyStaleReport.issues.some((i) => i.code === 'OFFER_NOT_FRESH_AT_GATE'));

  // Decision F.6: Missing affiliate disclosure caught
  const missingDisclosure = makeValidV2ScriptWithOffer();
  missingDisclosure.matchedOffer!.pinnedCommentText = 'Sprawdź szczegóły oferty.';
  missingDisclosure.offerDecisionSnapshot!.preFinalBarLabel = 'OFERTA BANKU';
  missingDisclosure.offerDecisionSnapshot!.displayCta = 'Zobacz ofertę';
  missingDisclosure.socialMeta = {
    tiktok: { caption: '#finanse', hashtags: ['finanse'] },
    youtubeShorts: { title: 'Stopy', caption: 'Opis filmu', hashtags: ['finanse'] },
    instagramReels: { caption: 'Opis filmu', hashtags: ['finanse'] },
  };
  const strictDisclosureReport = validateEditorialCommercialClaims(missingDisclosure, {
    requireAffiliateDisclosure: true,
  });
  assert.equal(strictDisclosureReport.passed, false);
  assert.ok(strictDisclosureReport.issues.some((i) => i.code === 'MISSING_AFFILIATE_DISCLOSURE'));

  // Regression 1: "40 000 zł" in both voiceoverPl and onScreenText produces exactly 1 UNVERIFIED_NUMBER_IN_NARRATION issue (no duplicate, no phantom "40")
  const duplicateNumberScript: GeneratedScript = {
    ...editorialOnly,
    clips: [
      makeClip({
        index: 1,
        role: 'hook',
        sceneRole: 'hook',
        dataOrigin: 'news',
        factIds: ['nf-1'],
        voiceoverPl: 'Limit ulgi sięga 40 000 zł rocznie.',
        onScreenText: 'LIMIT 40 000 ZŁ',
      }),
      ...editorialOnly.clips.slice(1),
    ],
  };
  const duplicateNumberReport = validateEditorialCommercialClaims(duplicateNumberScript);
  assert.equal(duplicateNumberReport.passed, false);
  const unverifiedNumbers = duplicateNumberReport.issues.filter(
    (i) => i.code === 'UNVERIFIED_NUMBER_IN_NARRATION',
  );
  assert.equal(
    unverifiedNumbers.length,
    1,
    `Expected exactly 1 UNVERIFIED_NUMBER_IN_NARRATION issue, got: ${JSON.stringify(unverifiedNumbers)}`,
  );
  assert.ok(unverifiedNumbers[0].message.includes('40 000 zł'));

  // Regression 2: extractNumericTokensFromText masks unit-number spans so "40 000 zł" never splits into 40 or 0
  const extractedTokens = extractNumericTokensFromText('Kwota 40 000 zł dla osób 60 lat i 77 lat');
  const extractedValues = extractedTokens.map((t) => t.value);
  assert.deepEqual(extractedValues, [40000, 60, 77]);
  assert.equal(extractedValues.includes(40), false);
  assert.equal(extractedValues.includes(0), false);

  // Regression 5: numeric claims present in the source summary are retained even when articleFacts exist.
  const summaryFacts = buildStructuredNewsFacts({
    articleTitle: 'Zmiany w świadczeniu',
    articleUrl: 'https://www.bankier.pl/wiadomosc/zmiany.html',
    sourceName: 'Bankier.pl',
    articleFacts: ['Rząd opisał plan zmian w świadczeniu.'],
    summary: 'Nowe zasady mają wejść w 2037 r. i obejmą osoby do 77 lat.',
    source: 'bankier-rss',
  });
  assert.ok(summaryFacts.some((fact) => fact.claim.includes('2037')));
  assert.ok(summaryFacts.some((fact) => fact.claim.includes('77 lat')));
  const summarySceneIds = selectNewsFactIdsForText(
    'Zmiana ma wejść w 2037 r.; obejmie osoby do 77 lat.',
    summaryFacts,
  );
  assert.ok(summarySceneIds.includes('nf-2'), `Expected summary fact ID, got ${summarySceneIds}`);
  const summaryScript: GeneratedScript = {
    ...editorialOnly,
    newsFacts: summaryFacts,
    clips: [
      editorialOnly.clips[0],
      makeClip({
        index: 2,
        role: 'fact',
        sceneRole: 'news_fact',
        dataOrigin: 'news',
        factIds: summarySceneIds,
        voiceoverPl: 'Zmiana wejdzie w 2037 r. dla osób do 77 lat.',
        onScreenText: 'ZMIANY: 2037 R. · DO 77 LAT',
      }),
      ...editorialOnly.clips.slice(2),
    ],
  };
  const summaryScriptReport = validateEditorialCommercialClaims(summaryScript);
  assert.equal(
    summaryScriptReport.passed,
    true,
    `Summary numbers with their matching source fact should pass: ${JSON.stringify(summaryScriptReport.issues)}`,
  );

  // The numeric scene links only the source fact(s) containing its number, not an unrelated first fact.
  const unrelatedFacts = [
    ...summaryFacts,
    {
      ...summaryFacts[1],
      fact_id: 'nf-extra',
      claim: 'Inny próg wynosi 40 000 zł.',
      numeric_tokens: extractNumericTokensFromText('Inny próg wynosi 40 000 zł.'),
    },
  ];
  assert.deepEqual(
    selectNewsFactIdsForText('Próg wynosi 40 000 zł.', unrelatedFacts, ['nf-1']),
    ['nf-extra'],
  );

  // Qualitative paraphrases can be linked by distinctive source terms, but an unrelated
  // or invalid fallback must never silently become the first source attribution.
  const qualitativeFacts: NewsFactItem[] = [
    {
      ...summaryFacts[0],
      fact_id: 'nf-quality',
      claim: 'Waloryzacja świadczeń obejmie seniorów.',
      numeric_tokens: [],
    },
    {
      ...summaryFacts[0],
      fact_id: 'nf-other',
      claim: 'Urząd opublikował projekt zmian podatkowych.',
      numeric_tokens: [],
    },
  ];
  assert.deepEqual(
    selectNewsFactIdsForText('Waloryzacja obejmie seniorów.', qualitativeFacts, ['nf-other']),
    ['nf-quality'],
    'A distinctive qualitative match should override unrelated fallback IDs',
  );
  assert.deepEqual(
    selectNewsFactIdsForText('Krótki komentarz redakcyjny.', qualitativeFacts),
    [],
    'No matching source must remain unattributed rather than receive an arbitrary first fact',
  );
  assert.deepEqual(
    selectNewsFactIdsForText('Krótki komentarz redakcyjny.', qualitativeFacts, ['missing-id']),
    [],
    'Invalid fallback IDs must be discarded',
  );

  // A source-linked qualitative fact may satisfy a proof slot when the source has too few numbers.
  const proofCandidates = [
    { role: 'hook', dataOrigin: 'editorial' },
    { role: 'proof', dataOrigin: 'news', factIds: ['nf-1'] },
    { role: 'fact', dataOrigin: 'news', factIds: ['nf-2'] },
    { role: 'fact', dataOrigin: 'editorial' },
    { role: 'context', dataOrigin: 'news', factIds: ['missing-fact'] },
    { role: 'payoff_cta', dataOrigin: 'editorial' },
  ];
  assert.deepEqual(
    selectProofScenePromotionIndices({
      clips: proofCandidates,
      validNewsFactIds: new Set(['nf-1', 'nf-2']),
      hasGroundedNumber: () => false,
    }),
    [2],
    'The selector should promote a linked qualitative source fact, not an unsupported editorial scene',
  );
  assert.deepEqual(
    selectProofScenePromotionIndices({
      clips: [{ role: 'fact', dataOrigin: 'news', factIds: ['missing-fact'] }],
      validNewsFactIds: new Set(['nf-1', 'nf-2']),
      hasGroundedNumber: () => false,
    }),
    [],
    'A scene with an invalid factId must not be promoted to proof',
  );

  // Regression 3: evaluatePreRenderQa with full v2 payload has 0 UNATTRIBUTED_NEWS_FACT and 0 UNVERIFIED_NUMBER_IN_NARRATION
  const v2Facts: NewsFactItem[] = [
    {
      fact_id: 'nf-1',
      claim: 'Kwota 40 000 zł dotyczy osób w wieku 60 lat i 77 lat.',
      numeric_tokens: extractedTokens,
      source_name: 'Bankier.pl',
      source_url: 'https://www.bankier.pl/wiadomosc/przyklad.html',
      publication_date: '2026-12-16T09:00:00.000Z',
      retrieved_at: '2026-12-16T09:10:00.000Z',
      verification_status: 'verified_source',
    },
  ];
  const v2PreRenderClips = [
    makeClip({
      index: 1,
      role: 'hook',
      sceneRole: 'hook',
      dataOrigin: 'news',
      factIds: ['nf-1'],
      voiceoverPl: 'Do 40 000 zł wsparcia?',
      onScreenText: 'DO 40 000 ZŁ',
    }),
    makeClip({
      index: 2,
      role: 'fact',
      sceneRole: 'news_fact',
      dataOrigin: 'news',
      factIds: ['nf-1'],
      voiceoverPl: 'Według Bankiera limit obejmuje osoby 60 lat.',
      onScreenText: 'WIEK 60 LAT (BANKIER.PL)',
    }),
    makeClip({
      index: 3,
      role: 'fact',
      sceneRole: 'news_fact',
      dataOrigin: 'news',
      factIds: ['nf-1'],
      voiceoverPl: 'Według źródła górny próg to 77 lat.',
      onScreenText: 'PRÓG 77 LAT',
    }),
    makeClip({
      index: 4,
      role: 'payoff_cta',
      sceneRole: 'cta',
      dataOrigin: 'editorial',
      voiceoverPl: 'Sprawdź zasady i obserwuj kanał.',
      onScreenText: 'SPRAWDŹ ZASADY',
    }),
  ];
  const v2PreRenderReport = evaluatePreRenderQa({
    clips: v2PreRenderClips,
    schemaVersion: 'v2_editorial_commercial',
    newsFacts: v2Facts,
    sourceLabel: 'Bankier.pl',
  });
  const v2ClaimIssues = v2PreRenderReport.claimValidation?.issues ?? [];
  assert.equal(
    v2ClaimIssues.filter((i) => i.code === 'UNATTRIBUTED_NEWS_FACT').length,
    0,
    `Unexpected UNATTRIBUTED_NEWS_FACT: ${JSON.stringify(v2ClaimIssues)}`,
  );
  assert.equal(
    v2ClaimIssues.filter((i) => i.code === 'UNVERIFIED_NUMBER_IN_NARRATION').length,
    0,
    `Unexpected UNVERIFIED_NUMBER_IN_NARRATION: ${JSON.stringify(v2ClaimIssues)}`,
  );

  // Regression: the generation gate must pass its news facts and source metadata
  // into Pre-Render QA; otherwise valid claims from these exact same scenes fail.
  const generatorPreRenderReport = evaluateGeneratorPreRenderQa({
    clips: v2PreRenderClips,
    ctaMode: 'neutral_cta',
    editorialContext: {
      schemaVersion: 'v2_editorial_commercial',
      newsFacts: v2Facts,
      structuredOffer: null,
      calculation: null,
      matchedOffer: null,
      offerDecisionSnapshot: editorialOnly.offerDecisionSnapshot!,
      socialMeta: editorialOnly.socialMeta,
      scriptTitle: 'Limit i progi wieku',
      sourceLabel: 'Bankier.pl',
      requireAffiliateDisclosure: false,
    },
  });
  const generatorClaimIssues = generatorPreRenderReport.claimValidation?.issues ?? [];
  assert.equal(
    generatorClaimIssues.filter((i) => i.code === 'UNATTRIBUTED_NEWS_FACT').length,
    0,
    `Generator QA lost source attribution: ${JSON.stringify(generatorClaimIssues)}`,
  );
  assert.equal(
    generatorClaimIssues.filter((i) => i.code === 'UNVERIFIED_NUMBER_IN_NARRATION').length,
    0,
    `Generator QA lost verified numbers: ${JSON.stringify(generatorClaimIssues)}`,
  );

  const generatorQaWithoutEvidence = evaluateGeneratorPreRenderQa({
    clips: v2PreRenderClips,
    ctaMode: 'neutral_cta',
    editorialContext: null,
  });
  assert.ok(
    generatorQaWithoutEvidence.claimValidation?.issues.some(
      (i) => i.code === 'UNATTRIBUTED_NEWS_FACT',
    ),
    'Missing editorial evidence must still block source attribution rather than silently pass',
  );

  // Regression 4: >52-word error deduplicates identically between evaluateRetentionQa and evaluatePreRenderQa
  const oversizedClips = [
    makeClip({
      index: 1,
      role: 'hook',
      voiceoverPl: 'Stopa 5% zmienia koszt każdej pożyczki gotówkowej już teraz.',
      onScreenText: 'STOPA 5%',
    }),
    makeClip({
      index: 2,
      role: 'fact',
      voiceoverPl: 'Klienci banków powinni dokładnie sprawdzać wszystkie zapisy umowy oraz prowizje dodatkowe zanim podpiszą nowy dokument kredytowy w oddziale albo aplikacji mobilnej.',
      onScreenText: 'SPRAWDŹ UMOWĘ',
    }),
    makeClip({
      index: 3,
      role: 'context',
      voiceoverPl: 'Porównanie kilku propozycji rynkowych pozwala uniknąć wysokich kosztów całkowitych i spokojnie zaplanować miesięczny budżet domowy na najbliższe lata bez zbędnego stresu.',
      onScreenText: 'PORÓWNAJ KOSZTY',
    }),
    makeClip({
      index: 4,
      role: 'payoff_cta',
      voiceoverPl: 'Zapisz ten film i obserwuj nasz kanał po kolejne praktyczne zestawienia finansowe przygotowane prostym językiem.',
      onScreenText: 'OBSERWUJ KANAŁ',
    }),
  ];
  const retentionReport = evaluateRetentionQa({ clips: oversizedClips });
  const preRenderReport = evaluatePreRenderQa({ clips: oversizedClips });
  const dedupedErrors = Array.from(new Set([...retentionReport.errors, ...preRenderReport.errors]));
  const wordLimitErrors = dedupedErrors.filter((e) => e.includes('52 słów'));
  assert.equal(
    wordLimitErrors.length,
    1,
    `Expected exactly 1 deduplicated 52-word error, got: ${JSON.stringify(wordLimitErrors)}`,
  );

  // Regression 6: Canonical scale + currency normalization (tys./mln/mld + Polish word forms)
  const okiTitleTok = extractCanonicalNumericTokens('Nowe konto OKI: Inwestuj do 100 tys. zł bez podatku Belki');
  const okiDigitsTok = extractCanonicalNumericTokens('Do 100 000 zł bez podatku.');
  const okiWordsTok = extractCanonicalNumericTokens('Inwestuj do stu tysięcy złotych bez podatku.');
  assert.deepEqual(
    okiTitleTok.map((t) => [t.value, t.unit]),
    [[100000, 'zł']],
  );
  assert.deepEqual(
    okiDigitsTok.map((t) => [t.value, t.unit]),
    [[100000, 'zł']],
  );
  assert.deepEqual(
    okiWordsTok.map((t) => [t.value, t.unit]),
    [[100000, 'zł']],
  );
  assert.equal(matchNumericTokenAgainstPool(okiDigitsTok[0], okiTitleTok).status, 'exact_match');
  assert.equal(matchNumericTokenAgainstPool(okiWordsTok[0], okiTitleTok).status, 'exact_match');

  const mlnTok = extractCanonicalNumericTokens('Program na 2,5 mln zł');
  const mlnFullTok = extractCanonicalNumericTokens('Kwota 2 500 000 zł');
  assert.equal(mlnTok[0].value, 2_500_000);
  assert.equal(mlnTok[0].unit, 'zł');
  assert.equal(matchNumericTokenAgainstPool(mlnFullTok[0], mlnTok).status, 'exact_match');

  const mldEuroTok = extractCanonicalNumericTokens('Wartość 1,2 mld euro');
  const mldEurFullTok = extractCanonicalNumericTokens('Wynosi 1 200 000 000 EUR');
  assert.equal(mldEuroTok[0].value, 1_200_000_000);
  assert.equal(mldEuroTok[0].unit, 'EUR');
  assert.equal(matchNumericTokenAgainstPool(mldEurFullTok[0], mldEuroTok).status, 'exact_match');

  const fiftyThousandWordsTok = extractCanonicalNumericTokens('Limit 50 tysięcy złotych');
  assert.deepEqual(
    fiftyThousandWordsTok.map((t) => [t.value, t.unit]),
    [[50000, 'zł']],
  );

  // Legacy stored token `{ value: 100, unit: 'tys.' }` still resolves to canonical 100000|zł from claim text
  const legacyOkiFact: NewsFactItem = {
    fact_id: 'nf-legacy-oki',
    claim: 'Nowe konto OKI: Inwestuj do 100 tys. zł bez podatku Belki',
    numeric_tokens: [{ value: 100, unit: 'tys.', raw: '100 tys.' }],
    source_name: 'Bankier.pl',
    source_url: 'https://www.bankier.pl/wiadomosc/oki.html',
    publication_date: '2026-12-22T09:00:00.000Z',
    retrieved_at: '2026-12-22T09:10:00.000Z',
    verification_status: 'verified_source',
  };
  const canonicalLegacyTokens = getCanonicalTokensForFact(legacyOkiFact);
  assert.deepEqual(
    canonicalLegacyTokens.map((t) => [t.value, t.unit]),
    [[100000, 'zł']],
  );
  assert.equal(
    matchNumericTokenAgainstPool(extractCanonicalNumericTokens('100 000 EUR')[0], canonicalLegacyTokens).status,
    'unit_mismatch',
  );

  // Regression 7: Year vs duration distinction ("2037 r." is 'rok', "77 lat" is 'lata')
  const yearDurTokens = extractCanonicalNumericTokens('Zmiany od 2037 r. dla osób do 77 lat.');
  assert.deepEqual(
    yearDurTokens.map((t) => [t.value, t.unit]),
    [
      [2037, 'rok'],
      [77, 'lata'],
    ],
  );

  // Regression 8: OKI headline-only number creates `headline_hook_only` fact scoped ONLY to Scene 1 (hook)
  const okiFacts = buildStructuredNewsFacts({
    articleTitle: 'Nowe konto OKI: Inwestuj do 100 tys. zł bez podatku Belki',
    articleUrl: 'https://www.bankier.pl/wiadomosc/nowe-konto-oki.html',
    sourceName: 'Bankier.pl',
    articleFacts: ['Ministerstwo przedstawiło projekt nowego konta bez podatku Belki.'],
    summary: 'Rozwiązanie ma zachęcić Polaków do długoterminowego oszczędzania.',
    source: 'bankier-rss',
  });
  const titleHookFact = okiFacts.find((f) => f.scope === 'headline_hook_only');
  assert.ok(titleHookFact, 'Expected headline_hook_only fact for 100 tys. zł from title');
  assert.equal(titleHookFact.fact_id, 'nf-title-hook');
  assert.deepEqual(
    selectNewsFactIdsForText('100 000 zł bez podatku', okiFacts, [], { allowHeadlineHookOnly: false }),
    [],
    'Middle scenes must not link headline_hook_only facts',
  );
  assert.deepEqual(
    selectNewsFactIdsForText('100 000 zł bez podatku', okiFacts, [], { allowHeadlineHookOnly: true }),
    ['nf-title-hook'],
  );

  // Title-only article (no articleFacts/summary) stays unscoped so full script remains valid
  const titleOnlyFacts = buildStructuredNewsFacts({
    articleTitle: 'Nowe konto OKI: Inwestuj do 100 tys. zł bez podatku Belki',
    articleUrl: 'https://www.bankier.pl/wiadomosc/oki-title-only.html',
    source: 'bankier-rss',
  });
  assert.equal(titleOnlyFacts.length, 1);
  assert.equal(titleOnlyFacts[0].scope, undefined);

  // Regression 9: resolveHookNewsAttribution auto-promotes numeric editorial hook to news
  const promotedHook = resolveHookNewsAttribution({
    text: 'Nowe konto: inwestuj do 100 000 zł bez podatku!',
    facts: okiFacts,
    structuredOfferProvider: 'PKO Bank Polski',
  });
  assert.equal(promotedHook.shouldPromoteToNews, true);
  assert.deepEqual(promotedHook.factIds, ['nf-title-hook']);

  const wordPromotedHook = resolveHookNewsAttribution({
    text: 'Nawet sto tysięcy złotych bez podatku Belki?',
    facts: okiFacts,
  });
  assert.equal(wordPromotedHook.shouldPromoteToNews, true);
  assert.deepEqual(wordPromotedHook.factIds, ['nf-title-hook']);

  const editorialHookNoNum = resolveHookNewsAttribution({
    text: 'Czy nowe konto naprawdę zmienia zasady gry?',
    facts: okiFacts,
  });
  assert.equal(editorialHookNoNum.shouldPromoteToNews, false);

  const offerProviderHook = resolveHookNewsAttribution({
    text: 'PKO Bank Polski daje 100 000 zł bez podatku?',
    facts: okiFacts,
    structuredOfferProvider: 'PKO Bank Polski',
  });
  assert.equal(offerProviderHook.shouldPromoteToNews, false);

  // Regression 10: Claim Validation accepts 100 000 zł in Scene 1 (hook), blocks in Scene 2, blocks wrong value & wrong unit
  const okiValidScript: GeneratedScript = {
    ...editorialOnly,
    newsFacts: okiFacts,
    clips: [
      makeClip({
        index: 1,
        role: 'hook',
        sceneRole: 'hook',
        dataOrigin: 'news',
        factIds: ['nf-title-hook'],
        voiceoverPl: 'Nowe konto pozwala inwestować do stu tysięcy złotych bez podatku.',
        onScreenText: 'DO 100 000 ZŁ BEZ PODATKU',
      }),
      makeClip({
        index: 2,
        role: 'fact',
        sceneRole: 'news_fact',
        dataOrigin: 'news',
        factIds: ['nf-1'],
        voiceoverPl: 'Ministerstwo opisało projekt konta bez podatku Belki.',
        onScreenText: 'PROJEKT BEZ PODATKU BELKI',
      }),
      makeClip({
        index: 3,
        role: 'context',
        sceneRole: 'viewer_impact',
        dataOrigin: 'editorial',
        voiceoverPl: 'To może wspierać długoterminowe oszczędzanie.',
        onScreenText: 'DŁUGOTERMINOWE OSZCZĘDZANIE',
      }),
      makeClip({
        index: 4,
        role: 'payoff_cta',
        sceneRole: 'cta',
        dataOrigin: 'editorial',
        voiceoverPl: 'Obserwuj kanał po kolejne analizy.',
        onScreenText: 'OBSERWUJ KANAŁ',
      }),
    ],
  };
  const okiValidReport = validateEditorialCommercialClaims(okiValidScript);
  assert.equal(
    okiValidReport.passed,
    true,
    `Expected OKI Scene 1 hook to pass, got: ${JSON.stringify(okiValidReport.issues)}`,
  );

  // Scene 2 citing headline_hook_only MUST fail
  const okiMidSceneScript: GeneratedScript = {
    ...okiValidScript,
    clips: [
      okiValidScript.clips[0],
      makeClip({
        index: 2,
        role: 'fact',
        sceneRole: 'news_fact',
        dataOrigin: 'news',
        factIds: ['nf-title-hook'],
        voiceoverPl: 'Limit sięga 100 000 zł bez podatku.',
        onScreenText: 'LIMIT 100 000 ZŁ',
      }),
      ...okiValidScript.clips.slice(2),
    ],
  };
  const okiMidSceneReport = validateEditorialCommercialClaims(okiMidSceneScript);
  assert.equal(okiMidSceneReport.passed, false);
  assert.ok(okiMidSceneReport.issues.some((i) => i.code === 'UNATTRIBUTED_NEWS_FACT'));
  assert.ok(okiMidSceneReport.issues.some((i) => i.code === 'UNVERIFIED_NUMBER_IN_NARRATION'));

  // Wrong number (150 000 zł vs 100 tys. zł) MUST fail UNVERIFIED_NUMBER_IN_NARRATION
  const okiWrongNumScript: GeneratedScript = {
    ...okiValidScript,
    clips: [
      makeClip({
        index: 1,
        role: 'hook',
        sceneRole: 'hook',
        dataOrigin: 'news',
        factIds: ['nf-title-hook'],
        voiceoverPl: 'Nowe konto pozwala inwestować do 150 000 zł bez podatku.',
        onScreenText: 'DO 150 000 ZŁ',
      }),
      ...okiValidScript.clips.slice(1),
    ],
  };
  const okiWrongNumReport = validateEditorialCommercialClaims(okiWrongNumScript);
  assert.equal(okiWrongNumReport.passed, false);
  assert.ok(okiWrongNumReport.issues.some((i) => i.code === 'UNVERIFIED_NUMBER_IN_NARRATION'));

  // Wrong currency (100 000 EUR vs 100 tys. zł) MUST fail INVALID_OR_MISSING_UNIT
  const okiWrongCurrencyScript: GeneratedScript = {
    ...okiValidScript,
    clips: [
      makeClip({
        index: 1,
        role: 'hook',
        sceneRole: 'hook',
        dataOrigin: 'news',
        factIds: ['nf-title-hook'],
        voiceoverPl: 'Nowe konto pozwala inwestować do 100 000 EUR bez podatku.',
        onScreenText: 'DO 100 000 EUR',
      }),
      ...okiValidScript.clips.slice(1),
    ],
  };
  const okiWrongCurrencyReport = validateEditorialCommercialClaims(okiWrongCurrencyScript);
  assert.equal(okiWrongCurrencyReport.passed, false);
  assert.ok(
    okiWrongCurrencyReport.issues.some((i) => i.code === 'INVALID_OR_MISSING_UNIT'),
    `Expected INVALID_OR_MISSING_UNIT for EUR vs zł, got: ${JSON.stringify(okiWrongCurrencyReport.issues)}`,
  );

  // Wrong unit (1,5% vs 1,5 p.p.) MUST fail INVALID_OR_MISSING_UNIT
  const ppFact: NewsFactItem = {
    fact_id: 'nf-pp',
    claim: 'Różnica wzrosła o 1,5 p.p. rok do roku.',
    numeric_tokens: extractNumericTokensFromText('Różnica wzrosła o 1,5 p.p. rok do roku.'),
    source_name: 'Bankier.pl',
    source_url: 'https://www.bankier.pl/wiadomosc/pp.html',
    publication_date: '2026-12-22T09:00:00.000Z',
    retrieved_at: '2026-12-22T09:10:00.000Z',
    verification_status: 'verified_source',
  };
  const ppMismatchScript: GeneratedScript = {
    ...editorialOnly,
    newsFacts: [ppFact],
    clips: [
      editorialOnly.clips[0],
      makeClip({
        index: 2,
        role: 'fact',
        sceneRole: 'news_fact',
        dataOrigin: 'news',
        factIds: ['nf-pp'],
        voiceoverPl: 'Różnica wzrosła o 1,5% rok do roku.',
        onScreenText: 'WZROST O 1,5%',
      }),
      ...editorialOnly.clips.slice(2),
    ],
  };
  const ppMismatchReport = validateEditorialCommercialClaims(ppMismatchScript);
  assert.equal(ppMismatchReport.passed, false);
  assert.ok(
    ppMismatchReport.issues.some((i) => i.code === 'INVALID_OR_MISSING_UNIT'),
    `Expected INVALID_OR_MISSING_UNIT for % vs p.p., got: ${JSON.stringify(ppMismatchReport.issues)}`,
  );

  // Spoken Polish fractional decimal check: "dziewięć i piętnaście setnych procenta" -> 9,15% (must NOT round or fail)
  const offer915 = makeValidV2ScriptWithOffer();
  offer915.structuredOffer = {
    ...offer915.structuredOffer!,
    value: 9.15,
    unit: 'RRSO',
    conditions: ['RRSO 9,15% dla wniosku online', 'Brak prowizji przy konsolidacji'],
  };
  offer915.clips[3] = makeClip({
    index: 4,
    role: 'proof',
    sceneRole: 'market_example',
    dataOrigin: 'offer',
    offerId: 'm2m-680',
    voiceoverPl: 'Przykładowo w ofercie RRSO wynosi dziewięć i piętnaście setnych procenta.',
    onScreenText: 'PRZYKŁAD RYNKOWY: RRSO 9,15%',
  });
  offer915.clips[4] = makeClip({
    index: 5,
    role: 'context',
    sceneRole: 'conditions',
    dataOrigin: 'offer',
    offerId: 'm2m-680',
    voiceoverPl: 'Warunek to brak prowizji dla wniosku online.',
    onScreenText: 'WARUNEK: WNIOSEK ONLINE',
  });
  const offer915Report = validateEditorialCommercialClaims(offer915);
  assert.equal(
    offer915Report.passed,
    true,
    `Expected exact spoken decimal 9,15% RRSO to pass, got: ${JSON.stringify(offer915Report.issues)}`,
  );

  // Affirmative "zawsze się opłaca" in metadata MUST still fail GUARANTEED_PROFIT_CLAIM
  const affirmativeMeta = makeValidV2ScriptWithOffer();
  affirmativeMeta.socialMeta = {
    ...affirmativeMeta.socialMeta!,
    youtubeShorts: {
      title: 'Konsolidacja kredytów zawsze się opłaca!',
      caption: affirmativeMeta.socialMeta!.youtubeShorts.caption,
      hashtags: ['#kredyt'],
    },
  };
  const affirmativeMetaReport = validateEditorialCommercialClaims(affirmativeMeta);
  assert.equal(affirmativeMetaReport.passed, false);
  assert.ok(affirmativeMetaReport.issues.some((i) => i.code === 'GUARANTEED_PROFIT_CLAIM'));

  // Skeptical question "Czy konsolidacja kredytów zawsze się opłaca?" must NOT false-positive
  const skepticalQuestionMeta = makeValidV2ScriptWithOffer();
  skepticalQuestionMeta.socialMeta = {
    ...skepticalQuestionMeta.socialMeta!,
    youtubeShorts: {
      title: 'Czy konsolidacja kredytów zawsze się opłaca?',
      caption: skepticalQuestionMeta.socialMeta!.youtubeShorts.caption,
      hashtags: ['#kredyt'],
    },
  };
  const skepticalQuestionReport = validateEditorialCommercialClaims(skepticalQuestionMeta);
  assert.equal(
    skepticalQuestionReport.issues.some((i) => i.code === 'GUARANTEED_PROFIT_CLAIM'),
    false,
    'Skeptical question must not trigger false-positive GUARANTEED_PROFIT_CLAIM',
  );

  console.log('ALL CLAIM VALIDATION TESTS PASSED');
}

main();
