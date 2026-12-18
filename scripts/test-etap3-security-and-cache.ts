import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { WebSocket } from 'ws';
import { createDeterministicCalculation } from '../server/financialCalculator.ts';
import { clearFreshnessGuardCache, toStructuredOfferSnapshot } from '../server/freshnessGuard.ts';
import {
  authorizeLiveWsUpgrade,
  buildTrustedLiveSystemInstruction,
  getLiveWsAvailability,
  loadAndVerifyTrustedLiveContext,
} from '../server/liveSecurity.ts';
import {
  AFFILIATE_CAPTION_DISCLOSURE_NOTICE,
  clearUnifiedCatalogCache,
  getRepoSeedUnifiedCatalogPath,
  getUnifiedCatalogCachePath,
  resolveOfferDecisionSyncFromCatalog,
  writeDiskCatalogCache,
  type UnifiedOfferCatalog,
} from '../server/offerDecision.ts';
import { type SupabasePipelineRunRow } from '../server/supabase.ts';
import { generatePolishTtsForScript, getJobDir } from '../server/videoAssembly.ts';
import { type NewsFactItem, type UnifiedOfferRecord } from '../src/types.ts';

const execFileAsync = promisify(execFile);

function sha256FileIfExists(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

async function createSeedWav(outPath: string, durationSec = 4.5): Promise<void> {
  await execFileAsync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `sine=frequency=440:duration=${durationSec.toFixed(2)}`,
      '-ar',
      '48000',
      '-ac',
      '2',
      outPath,
    ],
    { timeout: 30_000 },
  );
}

function makeLoanOffer(overrides: Partial<UnifiedOfferRecord> = {}): UnifiedOfferRecord {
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
    sourceVersion: 'cat-sec-test',
    newsKeywords: ['pożyczka gotówkowa', 'kredyt gotówkowy', 'rata', 'rrso', 'stopy procentowe', 'pko'],
    rrsoPercent: 11.49,
    updatedAt: '2026-12-16T09:00:00.000Z',
    ...overrides,
  };
}

function makeCatalog(offers: UnifiedOfferRecord[]): UnifiedOfferCatalog {
  return {
    comparatorBaseUrl: 'https://raport-finansowy24.pl',
    comparatorAvailable: true,
    offers,
    sourceVersion: 'cat-sec-test',
    updatedAt: '2026-12-16T09:30:00.000Z',
    expiresAt: '2027-12-31T23:59:59.000Z',
  };
}

function buildValidV2OfferClips(offerId: string) {
  return [
    {
      index: 1,
      clipIndex: 1,
      role: 'hook' as const,
      sceneRole: 'hook' as const,
      dataOrigin: 'editorial' as const,
      targetDurationSec: 2.5,
      voiceoverPl: 'Stopy stoją, ale koszt pożyczki nie spada sam.',
      text: 'Stopy stoją, ale koszt pożyczki nie spada sam.',
      onScreenText: 'STOPY STOJĄ — A RATY?',
    },
    {
      index: 2,
      clipIndex: 2,
      role: 'fact' as const,
      sceneRole: 'news_fact' as const,
      dataOrigin: 'news' as const,
      factIds: ['nf-1'],
      targetDurationSec: 3.5,
      sourceLabel: 'Bankier.pl',
      voiceoverPl: 'Według Bankiera stopa NBP wynosi 5,75%.',
      text: 'Według Bankiera stopa NBP wynosi 5,75%.',
      onScreenText: 'STOPA NBP 5,75%',
    },
    {
      index: 3,
      clipIndex: 3,
      role: 'proof' as const,
      sceneRole: 'market_example' as const,
      dataOrigin: 'offer' as const,
      offerId,
      targetDurationSec: 3.5,
      sourceLabel: 'Katalog ofert',
      voiceoverPl: 'Przykładowo w ofercie PKO Bank Polski RRSO wynosi 11,49%.',
      text: 'Przykładowo w ofercie PKO Bank Polski RRSO wynosi 11,49%.',
      onScreenText: 'PRZYKŁAD RYNKOWY: 11,49% RRSO',
    },
    {
      index: 4,
      clipIndex: 4,
      role: 'context' as const,
      sceneRole: 'conditions' as const,
      dataOrigin: 'offer' as const,
      offerId,
      protectedConditionSummary: 'Wniosek online i minimum 1500 zł',
      targetDurationSec: 3.5,
      sourceLabel: 'Warunki oferty',
      voiceoverPl: 'Warunek to wniosek online i minimum 1500 zł.',
      text: 'Warunek to wniosek online i minimum 1500 zł.',
      onScreenText: 'WNIOSEK ONLINE · OD 1500 ZŁ',
    },
    {
      index: 5,
      clipIndex: 5,
      role: 'payoff_cta' as const,
      sceneRole: 'cta' as const,
      dataOrigin: 'editorial' as const,
      targetDurationSec: 3.5,
      voiceoverPl: 'Porównaj warunki oferty partnerskiej na raport-finansowy24.pl.',
      text: 'Porównaj warunki oferty partnerskiej na raport-finansowy24.pl.',
      onScreenText: 'RAPORT-FINANSOWY24.PL',
    },
  ];
}

function buildNewsFacts(): NewsFactItem[] {
  return [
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
  ];
}

async function testLiveFailClosedDisablement(): Promise<void> {
  // 1. Always fail-closed HTTP 503: both when ENABLE_LIVE_WS is unset/false AND when ENABLE_LIVE_WS=true
  //    (because operator session auth, non-URL WS credential transport, and Supabase run ACL do not exist yet).
  const availDefault = getLiveWsAvailability({ env: {}, supabaseConfigured: true });
  assert.equal(availDefault.enabled, false);
  assert.equal(availDefault.statusCode, 503);
  assert.equal(availDefault.code, 'LIVE_DISABLED');

  const availFlagTrueNoAuth = getLiveWsAvailability({
    env: { ENABLE_LIVE_WS: 'true' },
    supabaseConfigured: true,
  });
  assert.equal(availFlagTrueNoAuth.enabled, false);
  assert.equal(availFlagTrueNoAuth.statusCode, 503);
  assert.equal(availFlagTrueNoAuth.code, 'LIVE_AUTH_NOT_IMPLEMENTED');

  const availNoSupabase = getLiveWsAvailability({
    env: { ENABLE_LIVE_WS: 'true' },
    supabaseConfigured: false,
  });
  assert.equal(availNoSupabase.enabled, false);
  assert.equal(availNoSupabase.statusCode, 503);

  // 2. authorizeLiveWsUpgrade NEVER allows upgrade and NEVER parses ?token= from URL
  const upgradeWithUrlToken = authorizeLiveWsUpgrade(
    { url: '/live?token=should-never-be-in-url', headers: {} },
    { env: { ENABLE_LIVE_WS: 'true' }, supabaseConfigured: true },
  );
  assert.equal(upgradeWithUrlToken.ok, false);
  assert.equal(upgradeWithUrlToken.statusCode, 503);

  // 3. Real loopback HTTP/WS upgrade test confirming /live rejects with 503
  const server = http.createServer((_req, res) => {
    res.statusCode = 404;
    res.end();
  });
  server.on('upgrade', (req, socket) => {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    if (reqUrl.pathname !== '/live') {
      socket.destroy();
      return;
    }
    const auth = authorizeLiveWsUpgrade(req, {
      env: { ENABLE_LIVE_WS: 'true' },
      supabaseConfigured: true,
    });
    socket.write(`HTTP/1.1 ${auth.statusCode} Service Unavailable\r\nConnection: close\r\n\r\n${auth.error}`);
    socket.destroy();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;

  try {
    for (const target of [`ws://127.0.0.1:${port}/live`, `ws://127.0.0.1:${port}/live?token=fake`]) {
      const status = await new Promise<number>((resolve, reject) => {
        const client = new WebSocket(target);
        client.on('unexpected-response', (_req, res) => {
          client.terminate();
          resolve(res.statusCode || 0);
        });
        client.on('open', () => reject(new Error('/live MUST stay fail-closed 503 and never open')));
        client.on('error', () => {});
      });
      assert.equal(status, 503);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function testTrustedLiveContextLoader(): Promise<void> {
  const fixedNowMs = Date.parse('2026-12-16T09:30:00.000Z');
  const offer = makeLoanOffer();
  const catalog = makeCatalog([offer]);
  const decision = resolveOfferDecisionSyncFromCatalog({
    catalog,
    articleTitle: 'Pożyczka gotówkowa PKO i koszt raty przy RRSO 11,49%',
    articleSummary: 'Porównanie kosztów i raty nowej pożyczki gotówkowej bez prowizji.',
    articleCategory: 'kredyty',
  });
  assert.equal(decision.snapshot.ctaMode, 'product_card');
  const frozenOffer = toStructuredOfferSnapshot(offer, fixedNowMs);

  const validCalc = createDeterministicCalculation({
    calculator_key: 'cash_loan_interest_estimate',
    input_values: { loanAmountPln: 20_000, annualRatePercent: 10.5, months: 36 },
    assumptions: ['Raty równe annuitetowe'],
  });
  assert.ok(validCalc);

  const newsFacts = buildNewsFacts();
  const clips = buildValidV2OfferClips(offer.id);
  const socialMeta = {
    tiktok: { caption: AFFILIATE_CAPTION_DISCLOSURE_NOTICE, hashtags: ['finanse'] },
    youtubeShorts: { title: 'Pożyczka PKO', caption: AFFILIATE_CAPTION_DISCLOSURE_NOTICE, hashtags: ['finanse'] },
    instagramReels: { caption: AFFILIATE_CAPTION_DISCLOSURE_NOTICE, hashtags: ['finanse'] },
  };

  const makeRunRow = (overrides: Record<string, unknown> = {}): SupabasePipelineRunRow => ({
    id: 'run_trusted_1',
    title: 'Pożyczka gotówkowa PKO',
    article_url: 'https://www.bankier.pl/wiadomosc/stopy.html',
    hook_text: clips[0].voiceoverPl,
    plan: {
      title: 'Pożyczka gotówkowa PKO',
      schemaVersion: 'v2_editorial_commercial',
      ownerId: 'op_verified_1',
      clips,
      newsFacts,
      structuredOffer: frozenOffer,
      offerRelevance: decision.offerRelevance,
      offerDecisionSnapshot: decision.snapshot,
      calculation: validCalc,
      socialMeta,
      ...overrides,
    },
  });

  // 1. Missing/unavailable Supabase fails closed with zero fallback to browser payload
  const missingSupa = await loadAndVerifyTrustedLiveContext({
    runId: 'run_trusted_1',
    authorizedOperatorId: 'op_verified_1',
    fetchRunFn: async () => ({
      ok: false,
      code: 'SUPABASE_ERROR',
      reason: 'Symulowany błąd połączenia Supabase',
    }),
    catalog,
    freshnessOptions: { skipRemoteHttpCheck: true, nowMs: fixedNowMs },
  });
  assert.equal(missingSupa.ok, false);
  if (!missingSupa.ok) assert.equal(missingSupa.code, 'TRUSTED_CONTEXT_UNAVAILABLE');

  // 2. Empty runId fails closed
  const emptyRun = await loadAndVerifyTrustedLiveContext({
    runId: '   ',
    authorizedOperatorId: 'op_verified_1',
    fetchRunFn: async () => ({ ok: true, row: makeRunRow() }),
    catalog,
    freshnessOptions: { skipRemoteHttpCheck: true, nowMs: fixedNowMs },
  });
  assert.equal(emptyRun.ok, false);
  if (!emptyRun.ok) assert.equal(emptyRun.code, 'TRUSTED_CONTEXT_INVALID');

  // 3. Operator ownership mismatch fails closed (TRUSTED_CONTEXT_FORBIDDEN)
  const forbiddenOperator = await loadAndVerifyTrustedLiveContext({
    runId: 'run_trusted_1',
    authorizedOperatorId: 'op_other_user',
    fetchRunFn: async () => ({ ok: true, row: makeRunRow() }),
    catalog,
    freshnessOptions: { skipRemoteHttpCheck: true, nowMs: fixedNowMs },
  });
  assert.equal(forbiddenOperator.ok, false);
  if (!forbiddenOperator.ok) assert.equal(forbiddenOperator.code, 'TRUSTED_CONTEXT_FORBIDDEN');

  // 4. Tampered calculation inside Supabase record fails closed
  const tamperedCalc = await loadAndVerifyTrustedLiveContext({
    runId: 'run_trusted_1',
    authorizedOperatorId: 'op_verified_1',
    fetchRunFn: async () => ({
      ok: true,
      row: makeRunRow({
        calculation: { ...validCalc, result: { ...validCalc.result, primary_value: 999 } },
      }),
    }),
    catalog,
    freshnessOptions: { skipRemoteHttpCheck: true, nowMs: fixedNowMs },
  });
  assert.equal(tamperedCalc.ok, false);
  if (!tamperedCalc.ok) assert.equal(tamperedCalc.code, 'TRUSTED_CONTEXT_INVALID');

  // 5. Stale / expired / altered offer in live catalog blocks trusted context fail-closed
  const changedCatalog = makeCatalog([makeLoanOffer({ rrsoPercent: 16.5, keyBenefit: 'RRSO 16,5%' })]);
  const staleOfferCtx = await loadAndVerifyTrustedLiveContext({
    runId: 'run_trusted_1',
    authorizedOperatorId: 'op_verified_1',
    fetchRunFn: async () => ({ ok: true, row: makeRunRow() }),
    catalog: changedCatalog,
    freshnessOptions: { skipRemoteHttpCheck: true, nowMs: fixedNowMs },
  });
  assert.equal(staleOfferCtx.ok, false);
  if (!staleOfferCtx.ok) assert.equal(staleOfferCtx.code, 'TRUSTED_CONTEXT_STALE_OR_INVALID');

  // 6. Spoofed / missing affiliate disclosure in claims blocks trusted context fail-closed
  const clipsWithoutDisclosure = clips.map((c) =>
    c.sceneRole === 'cta'
      ? {
          ...c,
          voiceoverPl: 'Sprawdź ranking na raport-finansowy24.pl.',
          text: 'Sprawdź ranking na raport-finansowy24.pl.',
        }
      : c,
  );
  const missingDisclosure = await loadAndVerifyTrustedLiveContext({
    runId: 'run_trusted_1',
    authorizedOperatorId: 'op_verified_1',
    fetchRunFn: async () => ({
      ok: true,
      row: makeRunRow({
        clips: clipsWithoutDisclosure,
        offerDecisionSnapshot: {
          ...decision.snapshot,
          preFinalBarLabel: undefined,
          displayCta: 'Sprawdź ranking',
        },
        socialMeta: {
          tiktok: { caption: 'Zobacz nasz materiał', hashtags: ['finanse'] },
          youtubeShorts: { title: 'Pożyczka', caption: 'Zobacz nasz materiał', hashtags: ['finanse'] },
          instagramReels: { caption: 'Zobacz nasz materiał', hashtags: ['finanse'] },
        },
      }),
    }),
    catalog,
    freshnessOptions: { skipRemoteHttpCheck: true, nowMs: fixedNowMs },
  });
  assert.equal(missingDisclosure.ok, false);
  if (!missingDisclosure.ok) assert.equal(missingDisclosure.code, 'TRUSTED_CONTEXT_CLAIMS_BLOCKED');

  // 7. Valid trusted record owned by authorized operator passes server re-verification
  const validCtx = await loadAndVerifyTrustedLiveContext({
    runId: 'run_trusted_1',
    authorizedOperatorId: 'op_verified_1',
    fetchRunFn: async () => ({ ok: true, row: makeRunRow() }),
    catalog,
    freshnessOptions: { skipRemoteHttpCheck: true, nowMs: fixedNowMs },
    nowIso: '2026-12-16T09:30:00.000Z',
  });
  assert.equal(validCtx.ok, true);
  if (validCtx.ok) {
    const sysInstruction = buildTrustedLiveSystemInstruction({
      ctx: validCtx.context,
      transcriptLog: [],
      isFailoverContinuation: false,
    });
    assert.ok(sysInstruction.includes('run_trusted_1'));
    assert.ok(sysInstruction.includes('PKO Bank Polski'));
    assert.ok(!sysInstruction.includes('studioData'));
  }
}

async function testCachedTtsGateEnforcement(): Promise<void> {
  const fixedNowMs = Date.parse('2026-12-16T09:30:00.000Z');
  const offer = makeLoanOffer();
  const freshCatalog = makeCatalog([offer]);
  const decision = resolveOfferDecisionSyncFromCatalog({
    catalog: freshCatalog,
    articleTitle: 'Pożyczka gotówkowa PKO i koszt raty przy RRSO 11,49%',
    articleSummary: 'Porównanie kosztów i raty nowej pożyczki gotówkowej bez prowizji.',
    articleCategory: 'kredyty',
  });
  const frozenOffer = toStructuredOfferSnapshot(offer, fixedNowMs);
  const clips = buildValidV2OfferClips(offer.id);
  const newsFacts = buildNewsFacts();
  const socialMeta = {
    tiktok: { caption: AFFILIATE_CAPTION_DISCLOSURE_NOTICE, hashtags: ['finanse'] },
    youtubeShorts: { title: 'Pożyczka PKO', caption: AFFILIATE_CAPTION_DISCLOSURE_NOTICE, hashtags: ['finanse'] },
    instagramReels: { caption: AFFILIATE_CAPTION_DISCLOSURE_NOTICE, hashtags: ['finanse'] },
  };

  const cachedJobId = `test_tts_cache_gate_${Date.now()}`;
  const cachedJobDir = getJobDir(cachedJobId);

  // Ensure NO paid TTS keys exist in process.env during this test
  const prevEleven = process.env.ELEVENLABS_API_KEY;
  const prevGemini = process.env.GEMINI_API_KEY;
  delete process.env.ELEVENLABS_API_KEY;
  delete process.env.GEMINI_API_KEY;

  try {
    fs.mkdirSync(cachedJobDir, { recursive: true });
    const fullFilename = 'tts-full-cached.wav';
    await createSeedWav(path.join(cachedJobDir, fullFilename), 17.5);
    const clipEntries = [];
    for (let i = 1; i <= clips.length; i += 1) {
      const clipName = `tts-clip-${i}-cached.wav`;
      await createSeedWav(path.join(cachedJobDir, clipName), 3.5);
      clipEntries.push({
        clipIndex: i,
        filename: clipName,
        audioUrl: `/api/assembly/files/${cachedJobId}/${clipName}`,
        durationSec: 3.5,
        text: clips[i - 1].voiceoverPl,
      });
    }
    fs.writeFileSync(
      path.join(cachedJobDir, 'tts-meta.json'),
      JSON.stringify({
        signature: 'cached_sig_test',
        voice: 'Charon',
        createdAt: '2026-12-16T09:30:00.000Z',
        result: {
          jobId: cachedJobId,
          voice: 'Charon',
          clips: clipEntries,
          fullAudioUrl: `/api/assembly/files/${cachedJobId}/${fullFilename}`,
          totalDurationSec: 17.5,
          isOneTake: true,
          splitMode: 'silence',
          ttsProvider: 'elevenlabs',
        },
      }),
      'utf-8',
    );

    // 1. Fresh offer -> cached TTS returns locked result WITHOUT invoking paid TTS
    const freshCachedReturn = await generatePolishTtsForScript({
      jobId: cachedJobId,
      hookFormula: 'contrarian',
      videoFormat: 'edukacja_rozrywka',
      triggersUsed: ['ciekawosc'],
      ctaMode: 'product_card',
      schemaVersion: 'v2_editorial_commercial',
      newsFacts,
      structuredOffer: frozenOffer,
      offerRelevance: decision.offerRelevance,
      offerDecisionSnapshot: decision.snapshot,
      socialMeta,
      catalog: freshCatalog,
      freshnessOptions: { skipRemoteHttpCheck: true, nowMs: fixedNowMs },
      clips,
    });
    assert.equal(freshCachedReturn.locked, true);
    assert.equal(freshCachedReturn.fullAudioUrl, `/api/assembly/files/${cachedJobId}/${fullFilename}`);

    // 2. Expired offer -> MUST BLOCK before returning cached audio (and without calling paid TTS)
    const expiredCatalog = makeCatalog([makeLoanOffer({ validUntil: '2025-01-01T00:00:00.000Z' })]);
    await assert.rejects(
      () =>
        generatePolishTtsForScript({
          jobId: cachedJobId,
          hookFormula: 'contrarian',
          videoFormat: 'edukacja_rozrywka',
          triggersUsed: ['ciekawosc'],
          ctaMode: 'product_card',
          schemaVersion: 'v2_editorial_commercial',
          newsFacts,
          structuredOffer: frozenOffer,
          offerRelevance: decision.offerRelevance,
          offerDecisionSnapshot: decision.snapshot,
          socialMeta,
          catalog: expiredCatalog,
          freshnessOptions: { skipRemoteHttpCheck: true, nowMs: fixedNowMs },
          clips,
        }),
      /QA_BLOCKED:/,
    );

    // 3. Disabled or removed offer -> MUST BLOCK cached audio
    const disabledCatalog = makeCatalog([makeLoanOffer({ enabled: false })]);
    await assert.rejects(
      () =>
        generatePolishTtsForScript({
          jobId: cachedJobId,
          hookFormula: 'contrarian',
          videoFormat: 'edukacja_rozrywka',
          triggersUsed: ['ciekawosc'],
          ctaMode: 'product_card',
          schemaVersion: 'v2_editorial_commercial',
          newsFacts,
          structuredOffer: frozenOffer,
          offerRelevance: decision.offerRelevance,
          offerDecisionSnapshot: decision.snapshot,
          socialMeta,
          catalog: disabledCatalog,
          freshnessOptions: { skipRemoteHttpCheck: true, nowMs: fixedNowMs },
          clips,
        }),
      /QA_BLOCKED:/,
    );

    // 4. Unconfirmed 60-79 offer -> MUST BLOCK cached audio
    await assert.rejects(
      () =>
        generatePolishTtsForScript({
          jobId: cachedJobId,
          hookFormula: 'contrarian',
          videoFormat: 'edukacja_rozrywka',
          triggersUsed: ['ciekawosc'],
          ctaMode: 'product_card',
          schemaVersion: 'v2_editorial_commercial',
          newsFacts,
          structuredOffer: frozenOffer,
          offerRelevance: {
            ...decision.offerRelevance,
            score: 70,
            band: 'requires_confirmation',
            requiresHumanConfirmation: true,
            confirmedByUser: false,
          },
          offerDecisionSnapshot: decision.snapshot,
          socialMeta,
          catalog: freshCatalog,
          freshnessOptions: { skipRemoteHttpCheck: true, nowMs: fixedNowMs },
          clips,
        }),
      /QA_BLOCKED:/,
    );
  } finally {
    if (prevEleven === undefined) delete process.env.ELEVENLABS_API_KEY;
    else process.env.ELEVENLABS_API_KEY = prevEleven;
    if (prevGemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGemini;
    fs.rmSync(cachedJobDir, { recursive: true, force: true });
  }
}

async function testRuntimeCatalogOutsideRepoIsolation(): Promise<void> {
  const repoSeedPath = getRepoSeedUnifiedCatalogPath();
  const prevEnv = process.env.UNIFIED_CATALOG_CACHE_PATH;
  const catalogSample = makeCatalog([makeLoanOffer()]);

  // 1. Default runtime cache path MUST be outside process.cwd() (in os.tmpdir)
  delete process.env.UNIFIED_CATALOG_CACHE_PATH;
  const defaultRuntimePath = getUnifiedCatalogCachePath();
  assert.notEqual(path.resolve(defaultRuntimePath), path.resolve(repoSeedPath));
  assert.ok(
    path.resolve(defaultRuntimePath).startsWith(path.resolve(os.tmpdir())),
    `Domyślna ścieżka cache (${defaultRuntimePath}) musi znajdować się w os.tmpdir(), poza repozytorium`,
  );

  // 2. Writing when pointed explicitly at tracked repo seed MUST be rejected fail-safe (returns false)
  const beforeRepoSha = sha256FileIfExists(repoSeedPath);
  process.env.UNIFIED_CATALOG_CACHE_PATH = repoSeedPath;
  const writeBlocked = writeDiskCatalogCache(catalogSample);
  assert.equal(writeBlocked, false);
  assert.equal(sha256FileIfExists(repoSeedPath), beforeRepoSha);

  // 3. Writing to temp dir succeeds cleanly without altering tracked repo seed
  const tmpFile = path.join(os.tmpdir(), `rf24-runtime-isolation-${Date.now()}.json`);
  process.env.UNIFIED_CATALOG_CACHE_PATH = tmpFile;
  try {
    const wroteTmp = writeDiskCatalogCache(catalogSample);
    assert.equal(wroteTmp, true);
    assert.ok(fs.existsSync(tmpFile));
    assert.equal(sha256FileIfExists(repoSeedPath), beforeRepoSha);
  } finally {
    fs.rmSync(tmpFile, { force: true });
    if (prevEnv === undefined) delete process.env.UNIFIED_CATALOG_CACHE_PATH;
    else process.env.UNIFIED_CATALOG_CACHE_PATH = prevEnv;
  }
}

async function main() {
  const repoCatalogPath = path.join(process.cwd(), 'data', 'unified-offer-catalog.json');
  const repoCtrPath = path.join(process.cwd(), 'data', 'affiliate-ctr.json');
  const beforeCatalogSha = sha256FileIfExists(repoCatalogPath);
  const beforeCtrSha = sha256FileIfExists(repoCtrPath);

  await testRuntimeCatalogOutsideRepoIsolation();

  const tmpCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf24-sec-cache-'));
  const prevCacheEnv = process.env.UNIFIED_CATALOG_CACHE_PATH;
  process.env.UNIFIED_CATALOG_CACHE_PATH = path.join(tmpCacheDir, 'unified-offer-catalog.json');

  try {
    clearUnifiedCatalogCache();
    clearFreshnessGuardCache();

    await testLiveFailClosedDisablement();
    await testTrustedLiveContextLoader();
    await testCachedTtsGateEnforcement();

    const afterCatalogSha = sha256FileIfExists(repoCatalogPath);
    const afterCtrSha = sha256FileIfExists(repoCtrPath);
    assert.equal(
      afterCatalogSha,
      beforeCatalogSha,
      'Testy bezpieczeństwa i cache nie mogą zmieniać data/unified-offer-catalog.json',
    );
    assert.equal(
      afterCtrSha,
      beforeCtrSha,
      'Testy bezpieczeństwa i cache nie mogą zmieniać data/affiliate-ctr.json',
    );

    console.log('ALL ETAP 3.3 SECURITY, FAIL-CLOSED /live & TTS CACHE GATE TESTS PASSED');
  } finally {
    clearUnifiedCatalogCache();
    if (prevCacheEnv === undefined) delete process.env.UNIFIED_CATALOG_CACHE_PATH;
    else process.env.UNIFIED_CATALOG_CACHE_PATH = prevCacheEnv;
    fs.rmSync(tmpCacheDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
