import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { WebSocketServer, type WebSocket } from 'ws';
import { Modality, type LiveServerMessage } from '@google/genai';
import {
  type NewsItem,
  type OfferCategory,
  type RssOfferLinkRecord,
  type ScriptGenerationRequest,
} from './src/types.ts';
import {
  enrichNewsItem,
  extractArticleFacts,
  fetchAiCuratedViralNews,
  isPlaceholderSummaryText,
  parseManualArticleText,
  rankNewsByOfferFit,
  searchBankierNewsWithGemini,
} from './server/bankier.ts';
import {
  acquireSlotThrottle,
  createClientForSlot,
  formatGeminiError,
  getGeminiKeyPool,
  getGeminiQuotaGroupSlotIndices,
  iterateUntriedGeminiSlots,
  getGeminiQuotaStatus,
  getReadyGeminiKeyPool,
  isEditorialCommercialV2Enabled,
  isQuotaOrAuthError,
  logGeminiKeyPoolStartupSummary,
  markKeyCooldown,
  setPreferredKeySlot,
  transformNewsToScript,
  type GeminiKeySlot,
} from './server/gemini.ts';
import {
  GeminiDiagnosticConflictError,
  GeminiDiagnosticValidationError,
  getGeminiDiagnosticsHistory,
  getGeminiDiagnosticsSnapshot,
  runGeminiDiagnosticsProbe,
} from './server/geminiDiagnostics.ts';
import {
  addOrUpdateCustomOffer,
  deleteCustomOffer,
  ensureInitialOfferSync,
  getCtaConversionReport,
  getOfferCatalog,
  recordAffiliateLinkEvent,
  startPeriodicOfferSync,
  syncOffersFromPortal,
  toggleOfferEnabled,
} from './server/offers.ts';
import {
  clearUnifiedCatalogCache,
  getUnifiedOfferCatalog,
  resolveOfferDecisionSnapshot,
} from './server/offerDecision.ts';
import {
  deleteHandyOffer,
  importPortalOffersToHandy,
  loadHandyOffersCatalog,
  parseHandyOfferFromText,
  selectRelevantHandyOffers,
  toggleHandyOfferField,
  upsertHandyOffer,
} from './server/handyOffers.ts';
import {
  checkStructuredOfferFreshness,
  revalidateOfferBeforeApproval,
  toStructuredOfferSnapshot,
} from './server/freshnessGuard.ts';
import { discoverMediaAssets, proxyMediaAsset } from './server/media.ts';
import { getComparatorContext, getComparatorStatus } from './server/comparator.ts';
import { isValidHttpSourceUrl } from './server/editorialFacts.ts';
import {
  assignTopicTagFromEditorialFacts,
  buildOfferLinkRecordFromResolution,
  buildStructuredOfferCatalogItems,
  isValidOfferLinkRecord,
  linkRssFactsToOfferCatalog,
  PARTNER_CATALOG_DOMAIN,
  readOfferLinkForJob,
  saveOfferLinkForJob,
} from './server/rssOfferLinker.ts';
import {
  buildChannelComplianceMeta,
  resolveM2mOfferLink,
  sanitizePinnedCommentUrls,
} from './server/exportHygiene.ts';
import { extractCanonicalNumericTokens } from './src/utils/numericClaims.ts';
import {
  autoMatchAndDownloadStockForScript,
  createStockBundleZip,
  isStrictFullHdPortrait,
  MIN_STOCK_PORTRAIT_HEIGHT,
  MIN_STOCK_PORTRAIT_WIDTH,
  MissingStockKeysError,
  StockQualityValidationError,
} from './server/stockVideo.ts';
import {
  generatePolishTtsForScript,
  inspectAssemblyJob,
  listDiskShortsForPublisher,
  readPublisherMeta,
  readRenderJobStatus,
  reconcileOrphanedRenderStatuses,
  renderFinalShortVideo,
  resolveExistingJobDir,
  resolveJobExportFilePath,
  resolveJobFilePath,
  savePublisherMeta,
  startPeriodicAssemblyCleanup,
  writeRenderJobStatus,
  type PublisherContextMeta,
  type RenderClipSpec,
} from './server/videoAssembly.ts';
import { createRenderDrainTracker } from './server/renderDrain.ts';
import {
  createManusTask,
  getManusTask,
  isManusConfigured,
  sendManusMessage,
} from './server/manus.ts';
import {
  fetchShortJobSocialMetaFromSupabase,
  fetchTrustedPipelineRunForLive,
  getSupabaseStatus,
  listCompletedShortsFromSupabase,
  persistPipelineRun,
  persistShortJob,
  updateShortMetadataInSupabase,
} from './server/supabase.ts';
import {
  authorizeLiveWsUpgrade,
  buildTrustedLiveSystemInstruction,
  formatTrustedContextForLive,
  getLiveWsAvailability,
  loadAndVerifyTrustedLiveContext,
  type TrustedLiveContext,
} from './server/liveSecurity.ts';
import {
  createApiAuthGate,
  createAssemblyFileHandler,
  createAssemblyJobHandler,
  createAssemblySocialMetaHandler,
  createOperatorAuthRouter,
  requireAssemblyExportKey,
  requireAssemblyExportOrOperator,
  validateStrictJobId,
} from './server/operatorAuth.ts';
import type {
  CanonicalHookFormula,
  CanonicalVideoFormat,
  CtaDecisionMode,
  EditorialSceneRole,
  FinancialCalculation,
  GeminiTtsVoice,
  GeneratedScript,
  HookFormula,
  MatchedOfferResult,
  NewsFactItem,
  OfferDecisionSnapshot,
  OfferIntegrationMode,
  OfferRelevanceAssessment,
  SceneDataOrigin,
  StockSceneRole,
  StructuredOfferSnapshot,
  VideoFormat,
} from './src/types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function resolveServerPort(): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--port' && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        return parsed;
      }
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        return parsed;
      }
    }
  }

  const envPort = process.env.PORT?.trim();
  const nginxPort = process.env.NGINX_PORT?.trim();
  if (envPort && (!nginxPort || envPort !== nginxPort)) {
    const parsed = Number(envPort);
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
      return parsed;
    }
  }

  const defaultPort = Number(process.env.DEFAULT_APP_PORT || 3000);
  return Number.isInteger(defaultPort) && defaultPort > 0 && defaultPort <= 65535
    ? defaultPort
    : 3000;
}

const PORT = resolveServerPort();

async function bootstrap() {
  const renderDrainTracker = createRenderDrainTracker();
  let finishShutdownIfIdle = () => {};
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '5mb' }));

  const orphanedStats = reconcileOrphanedRenderStatuses();
  if (orphanedStats.reconciledJobs > 0) {
    console.info(
      `[Render Recovery] Odblokowano osierocone zadania po restarcie: ${orphanedStats.jobIds.join(', ')} (usunięto plików pośrednich: ${orphanedStats.removedIntermediates}).`,
    );
  }
  startPeriodicOfferSync();
  startPeriodicAssemblyCleanup();

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'bankier-flow-studio' });
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'bankier-flow-studio' });
  });

  app.use('/api', (_req, res, next) => {
    if (!renderDrainTracker.isShuttingDown) {
      next();
      return;
    }
    res.setHeader('Connection', 'close');
    res.setHeader('Retry-After', '60');
    res.status(503).json({
      error: 'Serwer przygotowuje się do wdrożenia. Spróbuj ponownie za chwilę.',
    });
  });
  app.use('/api/auth', createOperatorAuthRouter());
  app.use('/api', createApiAuthGate());

  app.get('/api/supabase/status', async (_req, res) => {
    res.json(await getSupabaseStatus());
  });

  app.get('/api/live/status', (_req, res) => {
    const availability = getLiveWsAvailability();
    res.json({
      enabled: availability.enabled,
      ...(availability.reason ? { reason: availability.reason } : {}),
    });
  });

  app.post('/api/live/token', (_req, res) => {
    const availability = getLiveWsAvailability();
    res.status(availability.statusCode).json({
      code: availability.code,
      error: availability.reason,
    });
  });

  app.get('/api/manus/status', (_req, res) => {
    res.json({ configured: isManusConfigured() });
  });

  app.post('/api/manus/task', async (req, res) => {
    try {
      const prompt = String(req.body?.prompt || '').trim();
      if (!prompt) {
        res.status(400).json({ error: 'Wpisz polecenie dla Asystenta Manus.' });
        return;
      }
      if (prompt.length > 5000) {
        res.status(400).json({ error: 'Polecenie jest za długie. Skróć je do 5000 znaków.' });
        return;
      }
      const result = await createManusTask(
        `Jesteś Asystentem Manus w aplikacji Bankier Stock Studio. Odpowiadaj po polsku, konkretnie i zwięźle. Pomagaj w tworzeniu finansowych Shortsów, analizie tematów, pracy z ofertami oraz w zadaniach z podłączonych konektorów. Nie publikuj ani nie wykonuj nieodwracalnych działań bez wyraźnego potwierdzenia użytkownika.\n\nPolecenie użytkownika:\n${prompt}`,
      );
      res.json(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Nie udało się połączyć z Asystentem Manus.';
      res.status(502).json({ error: message });
    }
  });

  app.get('/api/manus/task/:taskId', async (req, res) => {
    try {
      res.json(await getManusTask(req.params.taskId));
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Nie udało się pobrać odpowiedzi Asystenta Manus.';
      res.status(502).json({ error: message });
    }
  });

  app.post('/api/manus/task/:taskId/message', async (req, res) => {
    try {
      const content = String(req.body?.prompt || '').trim();
      if (!content) {
        res.status(400).json({ error: 'Wpisz wiadomość dla Asystenta Manus.' });
        return;
      }
      if (content.length > 5000) {
        res.status(400).json({ error: 'Wiadomość jest za długa. Skróć ją do 5000 znaków.' });
        return;
      }
      await sendManusMessage(req.params.taskId, content);
      res.json({ ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Nie udało się wysłać wiadomości do Asystenta Manus.';
      res.status(502).json({ error: message });
    }
  });

  app.get('/api/quota-status', (_req, res) => {
    const status = getGeminiQuotaStatus();
    // Browser widget receives anonymized health only; never expose environment
    // variable names, key suffixes, or provider error messages.
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ...status,
      keys: status.keys.map((key, index) => ({
        ...key,
        envName: `Klucz Gemini ${index + 1}`,
        label: `Klucz Gemini ${index + 1}`,
        keySuffix: undefined,
        lastError: undefined,
        searchLastError: undefined,
        modelCooldowns: key.modelCooldowns?.map(({ scope, quotaKind, cooldownRemainingSec }) => ({
          model: 'model', scope, quotaKind, cooldownRemainingSec,
        })),
      })),
    });
  });

  app.get('/api/quota-status/diagnostics', async (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const snapshot = await getGeminiDiagnosticsSnapshot();
      res.json(snapshot);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Nie udało się pobrać diagnostyki limitów Gemini.';
      res.status(500).json({ error: message });
    }
  });

  app.get('/api/quota-status/history', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const rawLimit = Number(req.query.limit ?? 10);
    const rawOffset = Number(req.query.offset ?? 0);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(50, Math.floor(rawLimit)))
      : 10;
    const offset = Number.isFinite(rawOffset)
      ? Math.max(0, Math.floor(rawOffset))
      : 0;
    try {
      const history = await getGeminiDiagnosticsHistory({ limit, offset });
      res.json(history);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Nie udało się pobrać historii diagnostyki Gemini.';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/quota-status/probe', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as { models?: string[]; scopes?: Array<'standard' | 'search'> })
          : {};
      const operatorSession = res.locals.operatorSession as
        | { username?: string }
        | undefined;
      const triggeredBy = operatorSession?.username || 'operator';
      const outcome = await runGeminiDiagnosticsProbe({
        models: body.models,
        scopes: body.scopes,
        triggeredBy,
      });
      const snapshot = await getGeminiDiagnosticsSnapshot();
      res.json({
        ok: true,
        run: outcome.run,
        results: outcome.results,
        persistenceError: outcome.persistenceError,
        lockMode: outcome.lockMode,
        snapshot,
      });
    } catch (err) {
      if (err instanceof GeminiDiagnosticValidationError) {
        res.status(400).json({ error: err.message });
        return;
      }
      if (err instanceof GeminiDiagnosticConflictError) {
        res.status(409).json({
          error: err.message,
          lock: err.lock,
        });
        return;
      }
      const message =
        err instanceof Error
          ? err.message
          : 'Nie udało się uruchomić diagnostyki limitów Gemini.';
      res.status(500).json({ error: message });
    }
  });

  app.get('/api/comparator/status', async (_req, res) => {
    res.json(await getComparatorStatus());
  });

  app.get('/api/comparator/context', async (req, res) => {
    const title = String(req.query.title || '').trim();
    if (!title) {
      res.status(400).json({ error: 'Brak parametru title.' });
      return;
    }
    res.json(await getComparatorContext(
      title,
      String(req.query.summary || '').trim(),
      String(req.query.category || '').trim(),
    ));
  });

  app.get('/api/news', async (req, res) => {
    try {
      const forceRefresh = req.query.refresh === '1';
      const result = await fetchAiCuratedViralNews(forceRefresh);
      res.json({
        mode: result.mode,
        items: rankNewsByOfferFit(result.items),
        ...(result.failoverNotice ? { failoverNotice: result.failoverNotice } : {}),
        ...(result.fallbackNotice ? { fallbackNotice: result.fallbackNotice } : {}),
      });
    } catch (err) {
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({
        error: formatted.message,
        ...(formatted.contextSummary ? { contextSummary: formatted.contextSummary } : {}),
        ...(formatted.exhaustedKeys ? { exhaustedKeys: formatted.exhaustedKeys } : {}),
      });
    }
  });

  app.post('/api/news/search', async (req, res) => {
    try {
      const query = String(req.body?.query || '').trim();
      if (!query) {
        res.status(400).json({ error: 'Podaj frazę do wyszukania w Bankier.pl.' });
        return;
      }
      const result = await searchBankierNewsWithGemini(query);
      res.json({
        query,
        mode: result.mode,
        items: rankNewsByOfferFit(result.items),
        ...(result.failoverNotice ? { failoverNotice: result.failoverNotice } : {}),
        ...(result.fallbackNotice ? { fallbackNotice: result.fallbackNotice } : {}),
      });
    } catch (err) {
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({
        error: formatted.message,
        ...(formatted.contextSummary ? { contextSummary: formatted.contextSummary } : {}),
        ...(formatted.exhaustedKeys ? { exhaustedKeys: formatted.exhaustedKeys } : {}),
      });
    }
  });

  app.post('/api/news/enrich', async (req, res) => {
    try {
      const candidate = (req.body?.item ?? req.body ?? {}) as Partial<NewsItem>;
      if (!candidate.title?.trim()) {
        res.status(400).json({ error: 'Wymagany jest tytuł artykułu do pobrania faktów.' });
        return;
      }

      const rawItem: NewsItem = {
        id: String(candidate.id || `enrich-${Date.now()}`),
        title: candidate.title.trim(),
        link: String(candidate.link || '').trim(),
        summary: String(candidate.summary || '').trim(),
        category: (candidate.category as NewsItem['category']) || 'finanse',
        publishedAt: String(candidate.publishedAt || new Date().toISOString()),
        source: (candidate.source as NewsItem['source']) || 'bankier-rss',
        ...(candidate.publisherName ? { publisherName: String(candidate.publisherName) } : {}),
        ...(Array.isArray(candidate.articleFacts) ? { articleFacts: candidate.articleFacts } : {}),
        ...(candidate.contentStatus ? { contentStatus: candidate.contentStatus } : {}),
        ...(typeof candidate.viralScore === 'number' ? { viralScore: candidate.viralScore } : {}),
        ...(candidate.viralReason ? { viralReason: candidate.viralReason } : {}),
      };

      const enrichedResult = await enrichNewsItem(rawItem);
      res.json({
        ...enrichedResult,
        item: rankNewsByOfferFit([enrichedResult.item])[0],
      });
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Nie udało się automatycznie pobrać treści i liczb ze strony artykułu.';
      res.status(502).json({ error: message });
    }
  });

  app.post('/api/news/parse-pasted', (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        title?: unknown;
        rawText?: unknown;
        url?: unknown;
        publisherName?: unknown;
      };
      const rawText = typeof body.rawText === 'string' ? body.rawText.trim() : '';
      if (!rawText || rawText.length < 15) {
        res.status(400).json({ error: 'Wklej co najmniej 1–2 zdania lub tabelkę z liczbami ze strony źródłowej.' });
        return;
      }
      const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
      if (rawUrl && !isValidHttpSourceUrl(rawUrl)) {
        res.status(400).json({ error: 'Podany adres URL źródła musi zaczynać się od http:// lub https://.' });
        return;
      }

      const title =
        typeof body.title === 'string' && body.title.trim()
          ? body.title.trim()
          : 'Wklejony artykuł źródłowy';
      const publisherName =
        typeof body.publisherName === 'string' && body.publisherName.trim()
          ? body.publisherName.trim().slice(0, 80)
          : undefined;

      const parsedItem = parseManualArticleText({
        title,
        rawText: rawText.slice(0, 12000),
        url: rawUrl || undefined,
        publisherName,
      });
      const handyMatches = selectRelevantHandyOffers({
        title: parsedItem.title,
        summary: parsedItem.summary,
        category: parsedItem.category,
        limit: 3,
      });

      res.json({
        item: parsedItem,
        handyMatches,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Nie udało się przeanalizować wklejonego tekstu.';
      res.status(400).json({ error: message });
    }
  });

  app.get('/api/handy-offers', (_req, res) => {
    res.json(loadHandyOffersCatalog());
  });

  app.post('/api/handy-offers/parse-text', (req, res) => {
    const body = (req.body ?? {}) as {
      rawText?: unknown;
      bank?: unknown;
      category?: unknown;
      targetUrl?: unknown;
      verifiedSourceNote?: unknown;
    };
    const rawText = typeof body.rawText === 'string' ? body.rawText.trim() : '';
    if (!rawText || rawText.length < 8) {
      res.status(400).json({ error: 'Wklej opis lub parametry oferty bankowej do automatycznego odczytu.' });
      return;
    }
    const parsed = parseHandyOfferFromText(rawText.slice(0, 8000), {
      bank: typeof body.bank === 'string' ? body.bank : undefined,
      category: typeof body.category === 'string' ? (body.category as OfferCategory) : undefined,
      targetUrl: typeof body.targetUrl === 'string' ? body.targetUrl : undefined,
      verifiedSourceNote: typeof body.verifiedSourceNote === 'string' ? body.verifiedSourceNote : undefined,
    });
    res.json({ parsed });
  });

  app.post('/api/handy-offers/import-portal', async (_req, res) => {
    try {
      const portal = await ensureInitialOfferSync().catch(() => getOfferCatalog());
      const result = importPortalOffersToHandy(portal.offers);
      clearUnifiedCatalogCache();
      res.json({
        ...result.state,
        importedCount: result.importedCount,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Nie udało się zaimportować ofert z katalogu portalu.';
      res.status(500).json({ error: message });
    }
  });

  app.post('/api/handy-offers/match', (req, res) => {
    const body = (req.body ?? {}) as {
      title?: unknown;
      summary?: unknown;
      category?: unknown;
      limit?: unknown;
    };
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) {
      res.json({ matches: [] });
      return;
    }
    const limitNum = typeof body.limit === 'number' && Number.isFinite(body.limit)
      ? Math.min(8, Math.max(1, Math.round(body.limit)))
      : 3;
    const matches = selectRelevantHandyOffers({
      title,
      summary: typeof body.summary === 'string' ? body.summary : '',
      category: typeof body.category === 'string' ? body.category : undefined,
      limit: limitNum,
    });
    res.json({ matches });
  });

  app.post('/api/handy-offers', (req, res) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const bank = typeof body.bank === 'string' ? body.bank.trim() : '';
      const title = typeof body.title === 'string' ? body.title.trim() : '';
      const category = (typeof body.category === 'string' ? body.category : 'konto-osobiste') as OfferCategory;
      if (!bank || !title) {
        res.status(400).json({ error: 'Wymagane pola oferty podręcznej: bank oraz nazwa oferty.' });
        return;
      }

      const rawTargetUrl = typeof body.targetUrl === 'string' ? body.targetUrl.trim() : '';
      if (rawTargetUrl && !isValidHttpSourceUrl(rawTargetUrl)) {
        res.status(400).json({ error: 'Link docelowy oferty musi zaczynać się od http:// lub https://.' });
        return;
      }

      const rrsoNum =
        typeof body.rrsoOrRatePercent === 'number' && Number.isFinite(body.rrsoOrRatePercent)
          ? body.rrsoOrRatePercent
          : typeof body.rrsoOrRatePercent === 'string' && body.rrsoOrRatePercent.trim()
          ? Number(body.rrsoOrRatePercent.replace(',', '.'))
          : undefined;
      const bonusNum =
        typeof body.bonusPln === 'number' && Number.isFinite(body.bonusPln)
          ? body.bonusPln
          : typeof body.bonusPln === 'string' && body.bonusPln.trim()
          ? Number(body.bonusPln.replace(/\s+/g, '').replace(',', '.'))
          : undefined;

      const splitLines = (val: unknown): string[] | undefined => {
        if (Array.isArray(val)) return val.map((x) => String(x));
        if (typeof val === 'string' && val.trim()) {
          return val.split(/\n|;/).map((s) => s.trim()).filter(Boolean);
        }
        return undefined;
      };

      const state = upsertHandyOffer({
        ...(typeof body.id === 'string' && body.id.trim() ? { id: body.id.trim() } : {}),
        bank,
        title,
        category,
        ...(typeof body.headlineMetric === 'string' ? { headlineMetric: body.headlineMetric } : {}),
        ...(rrsoNum !== undefined && Number.isFinite(rrsoNum) ? { rrsoOrRatePercent: rrsoNum } : {}),
        ...(bonusNum !== undefined && Number.isFinite(bonusNum) ? { bonusPln: bonusNum } : {}),
        ...(splitLines(body.conditions) ? { conditions: splitLines(body.conditions) } : {}),
        ...(splitLines(body.fees) ? { fees: splitLines(body.fees) } : {}),
        ...(splitLines(body.exclusions) ? { exclusions: splitLines(body.exclusions) } : {}),
        ...(rawTargetUrl ? { targetUrl: rawTargetUrl } : {}),
        ...(typeof body.verifiedSourceNote === 'string' ? { verifiedSourceNote: body.verifiedSourceNote } : {}),
        ...(Array.isArray(body.keywords) ? { keywords: body.keywords.map((k) => String(k)) } : {}),
        ...(typeof body.validUntil === 'string' ? { validUntil: body.validUntil } : {}),
        ...(body.priority === 'pinned' || body.priority === 'normal' ? { priority: body.priority } : {}),
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
      });
      clearUnifiedCatalogCache();
      res.json(state);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Nie udało się zapisać oferty podręcznej.';
      res.status(400).json({ error: message });
    }
  });

  app.patch('/api/handy-offers/:id/toggle', (req, res) => {
    const field = req.body?.field === 'priority' ? 'priority' : 'enabled';
    const state = toggleHandyOfferField(req.params.id, field);
    clearUnifiedCatalogCache();
    res.json(state);
  });

  app.delete('/api/handy-offers/:id', (req, res) => {
    const state = deleteHandyOffer(req.params.id);
    clearUnifiedCatalogCache();
    res.json(state);
  });

  app.get('/api/offers', async (_req, res) => {
    const catalog = await ensureInitialOfferSync();
    res.json(catalog);
  });

  app.post('/api/offers/sync', async (_req, res) => {
    try {
      const catalog = await syncOffersFromPortal();
      await getUnifiedOfferCatalog(true, { persistDiskCache: true }).catch(() => {});
      res.json(catalog);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Błąd synchronizacji ofert z panelem.';
      res.status(502).json({ error: message });
    }
  });

  app.post('/api/offers/match-preview', async (req, res) => {
    const title = String(req.body?.title || '');
    const summary = String(req.body?.summary || '');
    const category = req.body?.category ? String(req.body.category) : undefined;
    const resolved = await resolveOfferDecisionSnapshot({
      articleTitle: title,
      articleSummary: summary,
      articleCategory: category,
    });
    res.json({
      snapshot: resolved.snapshot,
      candidates: resolved.candidates,
      sourceVersion: resolved.catalog.sourceVersion,
      matches: resolved.candidates
        .filter((c) => c.ctaMode === 'product_card')
        .slice(0, 3)
        .map((c) => ({
          offer: {
            id: c.id,
            title: c.label,
            categoryLabel: c.categoryLabel,
            targetUrl: c.canonicalUrl,
            keyBenefit: c.displayBenefit,
          },
          score: c.fitScore,
        })),
    });
  });

  app.post('/api/offers/freshness-check', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        offerId?: unknown;
        structuredOffer?: unknown;
        forceRefreshCatalog?: unknown;
        skipRemoteHttpCheck?: unknown;
      };
      const offerId = typeof body.offerId === 'string' ? body.offerId.trim() : '';
      const hasStructured =
        Boolean(body.structuredOffer) &&
        typeof body.structuredOffer === 'object' &&
        !Array.isArray(body.structuredOffer);

      if (!offerId && !hasStructured) {
        res.status(400).json({ error: 'Przekaż offerId lub obiekt structuredOffer do weryfikacji świeżości.' });
        return;
      }

      const catalog = await getUnifiedOfferCatalog(Boolean(body.forceRefreshCatalog));
      const skipRemoteHttpCheck = Boolean(body.skipRemoteHttpCheck);

      if (hasStructured) {
        const snap = body.structuredOffer as StructuredOfferSnapshot;
        if (typeof snap.offer_id !== 'string' || !snap.offer_id.trim()) {
          res.status(400).json({ error: 'Obiekt structuredOffer wymaga pola offer_id.' });
          return;
        }
        const latestRecord =
          catalog.offers.find((o) => o.id === snap.offer_id.trim()) ?? null;
        const result = await revalidateOfferBeforeApproval(snap, latestRecord, {
          skipRemoteHttpCheck,
        });
        res.json(result);
        return;
      }

      const record = catalog.offers.find((o) => o.id === offerId) ?? null;
      if (!record) {
        res.status(404).json({
          error: `Nie znaleziono oferty "${offerId}" w aktualnym katalogu.`,
        });
        return;
      }
      const snapshot = toStructuredOfferSnapshot(record);
      const result = await checkStructuredOfferFreshness(snapshot, {
        skipRemoteHttpCheck,
      });
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Błąd weryfikacji świeżości oferty.';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/offers/snapshot-resolve', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        articleTitle?: string;
        articleSummary?: string;
        articleCategory?: string;
        offerMode?: OfferIntegrationMode;
        ctaModeOverride?: CtaDecisionMode;
        lockedOfferId?: string;
        lockedCategoryId?: string;
        forceRefreshCatalog?: boolean;
        allowConditionalOffer60To79?: unknown;
      };
      if (
        body.allowConditionalOffer60To79 !== undefined &&
        typeof body.allowConditionalOffer60To79 !== 'boolean'
      ) {
        res.status(400).json({ error: 'Pole allowConditionalOffer60To79 musi być typu boolean.' });
        return;
      }
      const resolved = await resolveOfferDecisionSnapshot({
        articleTitle: String(body.articleTitle || ''),
        articleSummary: String(body.articleSummary || ''),
        articleCategory: body.articleCategory ? String(body.articleCategory) : undefined,
        offerMode: body.offerMode,
        ctaModeOverride: body.ctaModeOverride,
        lockedOfferId: body.lockedOfferId ? String(body.lockedOfferId) : undefined,
        lockedCategoryId: body.lockedCategoryId ? String(body.lockedCategoryId) : undefined,
        forceRefreshCatalog: Boolean(body.forceRefreshCatalog),
        allowConditionalOffer60To79: Boolean(body.allowConditionalOffer60To79),
      });
      res.json({
        snapshot: resolved.snapshot,
        candidates: resolved.candidates,
        structuredOffer: resolved.structuredOffer,
        offerRelevance: resolved.offerRelevance,
        sourceVersion: resolved.catalog.sourceVersion,
        featureFlagV2: isEditorialCommercialV2Enabled(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Błąd rozwiązywania snapshotu CTA.';
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/offers/unified-catalog', async (req, res) => {
    const force = req.query.refresh === '1';
    res.json(await getUnifiedOfferCatalog(force, { persistDiskCache: force }));
  });

  app.get('/api/offers/structured-catalog', async (req, res) => {
    try {
      const force = req.query.refresh === '1';
      const categoryFilter = typeof req.query.category === 'string' ? req.query.category.trim() : '';
      const catalog = await getUnifiedOfferCatalog(force, { persistDiskCache: force });
      let items = buildStructuredOfferCatalogItems(catalog);
      if (categoryFilter) {
        items = items.filter((item) => item.category === categoryFilter);
      }
      res.json({
        partnerDomain: PARTNER_CATALOG_DOMAIN,
        sourceVersion: catalog.sourceVersion,
        updatedAt: catalog.updatedAt,
        totalCount: items.length,
        items,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Błąd ładowania ustrukturyzowanego katalogu ofert.';
      res.status(500).json({ error: msg });
    }
  });

  app.post('/api/offers/link-rss', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        jobId?: string;
        articleTitle?: string;
        articleUrl?: string;
        articleSummary?: string;
        articleCategory?: string;
        articleFacts?: string[];
        newsFacts?: NewsFactItem[];
        offerMode?: OfferIntegrationMode;
        ctaModeOverride?: CtaDecisionMode;
        lockedOfferId?: string;
        lockedCategoryId?: string;
        allowConditionalOffer60To79?: unknown;
        forceRefreshCatalog?: boolean;
        skipRemoteFreshnessCheck?: boolean;
      };
      if (typeof body.articleTitle !== 'string' || !body.articleTitle.trim()) {
        res.status(400).json({ error: 'Podaj tytuł artykułu RSS (articleTitle).' });
        return;
      }
      if (
        body.allowConditionalOffer60To79 !== undefined &&
        typeof body.allowConditionalOffer60To79 !== 'boolean'
      ) {
        res.status(400).json({ error: 'Pole allowConditionalOffer60To79 musi być typu boolean.' });
        return;
      }
      const validJobId = body.jobId ? validateStrictJobId(body.jobId) : null;
      if (body.jobId && !validJobId) {
        res.status(400).json({ error: 'Nieprawidłowy identyfikator sesji (jobId).' });
        return;
      }
      const linked = await linkRssFactsToOfferCatalog({
        ...(validJobId ? { jobId: validJobId } : {}),
        articleTitle: body.articleTitle.trim(),
        articleUrl: typeof body.articleUrl === 'string' ? body.articleUrl.trim() : undefined,
        articleSummary: typeof body.articleSummary === 'string' ? body.articleSummary : undefined,
        articleCategory: typeof body.articleCategory === 'string' ? body.articleCategory : undefined,
        articleFacts: Array.isArray(body.articleFacts) ? body.articleFacts : undefined,
        newsFacts: Array.isArray(body.newsFacts) ? body.newsFacts : undefined,
        offerMode: body.offerMode,
        ctaModeOverride: body.ctaModeOverride,
        lockedOfferId: typeof body.lockedOfferId === 'string' ? body.lockedOfferId : undefined,
        lockedCategoryId: typeof body.lockedCategoryId === 'string' ? body.lockedCategoryId : undefined,
        allowConditionalOffer60To79: Boolean(body.allowConditionalOffer60To79),
        forceRefreshCatalog: Boolean(body.forceRefreshCatalog),
        skipRemoteFreshnessCheck: Boolean(body.skipRemoteFreshnessCheck),
        persistToJob: Boolean(validJobId),
      });
      res.status(linked.linkRecord.validation_status === 'blocked_missing_source' ? 422 : 200).json({
        offerLink: linked.linkRecord,
        structuredCatalogCount: linked.structuredCatalogCount,
        snapshot: linked.snapshot,
        structuredOffer: linked.structuredOffer,
        offerRelevance: linked.offerRelevance,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Błąd łączenia faktów RSS z katalogiem ofert.';
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/offers/conversion-report', (_req, res) => {
    res.json(getCtaConversionReport());
  });

  app.post('/api/offers/custom', (req, res) => {
    const { id, title, category, targetUrl, keyBenefit, enabled } = req.body ?? {};
    if (!title || !category) {
      res.status(400).json({ error: 'Wymagane pola: nazwa oferty i kategoria.' });
      return;
    }
    const catalog = addOrUpdateCustomOffer({
      id,
      title: String(title),
      category: category as OfferCategory,
      targetUrl: String(targetUrl || ''),
      keyBenefit: String(keyBenefit || ''),
      enabled: typeof enabled === 'boolean' ? enabled : true,
    });
    res.json(catalog);
  });

  app.patch('/api/offers/:id/toggle', (req, res) => {
    const catalog = toggleOfferEnabled(req.params.id);
    res.json(catalog);
  });

  app.post('/api/offers/:id/track', (req, res) => {
    const rawType = String(req.body?.eventType || 'click');
    const eventType: 'click' | 'impression' | 'script_use' =
      rawType === 'impression' || rawType === 'script_use' ? rawType : 'click';
    const targetUrl = req.body?.targetUrl ? String(req.body.targetUrl) : undefined;
    const canonicalUrl = req.body?.canonicalUrl ? String(req.body.canonicalUrl) : undefined;
    const ctaMode = req.body?.ctaMode ? String(req.body.ctaMode) : undefined;
    const categoryId = req.body?.categoryId ? String(req.body.categoryId) : undefined;
    const calculatorId = req.body?.calculatorId ? String(req.body.calculatorId) : undefined;
    const snapshotId = req.body?.snapshotId ? String(req.body.snapshotId) : undefined;
    const catalog = recordAffiliateLinkEvent({
      offerId: req.params.id,
      targetUrl,
      canonicalUrl,
      ctaMode,
      categoryId,
      calculatorId,
      snapshotId,
      eventType,
    });
    res.json(catalog);
  });

  app.delete('/api/offers/custom/:id', (req, res) => {
    const catalog = deleteCustomOffer(req.params.id);
    res.json(catalog);
  });

  app.post('/api/media/discover', async (req, res) => {
    try {
      const {
        articleUrl,
        articleTitle,
        offerUrl,
        offerTitle,
        offerLogoUrl,
        useSearchFallback,
        forceSearch,
      } = req.body ?? {};
      const result = await discoverMediaAssets({
        articleUrl: articleUrl ? String(articleUrl) : undefined,
        articleTitle: String(articleTitle || 'Artykuł finansowy'),
        offerUrl: offerUrl ? String(offerUrl) : undefined,
        offerTitle: offerTitle ? String(offerTitle) : undefined,
        offerLogoUrl: offerLogoUrl ? String(offerLogoUrl) : undefined,
        useSearchFallback: Boolean(useSearchFallback),
        forceSearch: Boolean(forceSearch),
      });
      res.json(result);
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Nie udało się pobrać grafik ze stron źródłowych.';
      res.status(502).json({ error: message });
    }
  });

  app.get('/api/media/proxy', async (req, res) => {
    try {
      const targetUrl = String(req.query.url || '');
      if (!targetUrl) {
        res.status(400).json({ error: 'Brak parametru url.' });
        return;
      }
      const format916 = req.query.format === '916';
      const rawKind = String(req.query.kind || '');
      const kind: 'logo' | 'banner' | 'photo' =
        rawKind === 'logo' || rawKind === 'banner' ? rawKind : 'photo';

      const { buffer, contentType, filename, aspectRatio } = await proxyMediaAsset(
        targetUrl,
        { format916, kind },
      );
      res.setHeader('Content-Type', contentType);
      res.setHeader('Cache-Control', 'public, max-age=1800');
      if (aspectRatio === '9:16') {
        res.setHeader('X-Aspect-Ratio', '9:16');
        res.setHeader('X-Dimensions', '1080x1920');
      }
      if (req.query.download === '1') {
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      }
      res.send(buffer);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Błąd pobierania zasobu multimedialnego.';
      res.status(400).json({ error: message });
    }
  });

  app.post('/api/generate-script', async (req, res) => {
    try {
      const body = req.body as Partial<ScriptGenerationRequest>;
      if (!body.articleTitle?.trim()) {
        res.status(400).json({
          error: 'Wybierz temat z listy lub wpisz tytuł i treść artykułu.',
        });
        return;
      }

      let effectiveText = (body.articleText || '').trim();
      let effectiveFacts = Array.isArray(body.articleFacts)
        ? body.articleFacts.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
        : [];

      const needsEnrichment =
        !effectiveText ||
        isPlaceholderSummaryText(effectiveText) ||
        effectiveFacts.length === 0;

      if (needsEnrichment) {
        const cleanSeedText = isPlaceholderSummaryText(effectiveText) ? '' : effectiveText;
        const enrichedResult = await enrichNewsItem({
          id: `gen-${Date.now()}`,
          title: body.articleTitle.trim(),
          link: body.articleUrl?.trim() || '',
          summary: cleanSeedText,
          category: (body.articleCategory as NewsItem['category']) || 'finanse',
          publishedAt: new Date().toISOString(),
          source: 'bankier-rss',
          ...(effectiveFacts.length > 0 ? { articleFacts: effectiveFacts } : {}),
        });
        effectiveText = enrichedResult.item.summary || cleanSeedText;
        if (enrichedResult.item.articleFacts && enrichedResult.item.articleFacts.length > 0) {
          effectiveFacts = enrichedResult.item.articleFacts;
        }
      }

      if (effectiveFacts.length === 0 && effectiveText) {
        effectiveFacts = extractArticleFacts(effectiveText, body.articleTitle.trim());
      }

      if (!effectiveText || isPlaceholderSummaryText(effectiveText)) {
        res.status(422).json({
          error:
            'Ten artykuł nie udostępnił treści ani liczb automatycznie (ochrona źródła lub brak pełnego leada w RSS). Uzupełnij kluczowe liczby w zakładce „Własny tekst” lub wybierz temat z pobranym leadem.',
        });
        return;
      }

      if (
        body.allowConditionalOffer60To79 !== undefined &&
        typeof body.allowConditionalOffer60To79 !== 'boolean'
      ) {
        res.status(400).json({ error: 'Pole allowConditionalOffer60To79 musi być typu boolean.' });
        return;
      }
      if (body.newsFacts !== undefined && !Array.isArray(body.newsFacts)) {
        res.status(400).json({ error: 'Pole newsFacts musi być tablicą zweryfikowanych faktów.' });
        return;
      }

      const providedFacts = Array.isArray(body.newsFacts) ? body.newsFacts : [];
      const hasValidSourceUrl =
        isValidHttpSourceUrl(body.articleUrl) ||
        providedFacts.some((f) => f && isValidHttpSourceUrl(f.source_url));
      if (!hasValidSourceUrl) {
        res.status(422).json({
          error:
            'STOP: brak zweryfikowanego adresu URL źródła RSS/artykułu. Nie uruchamiam generowania scenariusza bez źródła — wybierz temat z kanału RSS lub podaj link źródłowy.',
        });
        return;
      }

      const sourceNumericPoolText = [
        body.articleTitle.trim(),
        effectiveText,
        ...effectiveFacts,
        ...providedFacts.map((f) => (f && typeof f.claim === 'string' ? f.claim : '')),
      ]
        .filter(Boolean)
        .join(' ');
      const sourceNumericCount = extractCanonicalNumericTokens(sourceNumericPoolText).length;
      if (sourceNumericCount === 0 && !body.calculation) {
        res.status(422).json({
          error:
            'STOP: w źródłowym artykule brakuje konkretnych danych liczbowych. Nie pozwalam modelowi wymyślać liczb — wybierz temat z danymi liczbowymi lub uzupełnij potwierdzone dane.',
        });
        return;
      }

      const comparatorContext = await getComparatorContext(
        body.articleTitle.trim(),
        effectiveText,
        body.articleCategory,
      );
      const userDirective = typeof body.systemPromptDirective === 'string'
        ? body.systemPromptDirective.trim().slice(0, 1200)
        : '';
      const systemPromptDirective = [userDirective, comparatorContext.systemPromptDirective]
        .filter(Boolean)
        .join('\n\n');

      const result = await transformNewsToScript({
        articleTitle: body.articleTitle.trim(),
        articleText: effectiveText,
        articleUrl: body.articleUrl?.trim(),
        articleCategory: body.articleCategory,
        ...(effectiveFacts.length > 0 ? { articleFacts: effectiveFacts } : {}),
        hookFormula: body.hookFormula ?? 'auto',
        videoFormat: body.videoFormat ?? 'auto',
        sceneCountMode: body.sceneCountMode ?? 'auto',
        offerMode: body.offerMode ?? 'bridge_and_comment',
        lockedOfferId: body.lockedOfferId,
        lockedCategoryId: body.lockedCategoryId,
        ctaModeOverride: body.ctaModeOverride,
        offerDecisionSnapshot: body.offerDecisionSnapshot,
        newsFacts: body.newsFacts,
        structuredOffer: body.structuredOffer,
        offerRelevance: body.offerRelevance,
        calculation: body.calculation,
        allowConditionalOffer60To79: Boolean(body.allowConditionalOffer60To79),
        ...(Array.isArray(body.handyOffersContext) ? { handyOffersContext: body.handyOffersContext } : {}),
        useSearchGrounding: false, // Source grounding is handled by RSS/article fetch; never call Google Search.
        selectedAssets: Array.isArray(body.selectedAssets) ? body.selectedAssets : [],
        ...(systemPromptDirective ? { systemPromptDirective } : {}),
      });

      const snapshot = result.offerDecisionSnapshot;
      const bodyJobId = (body as { jobId?: string }).jobId;
      const validScriptJobId = bodyJobId ? validateStrictJobId(bodyJobId) : null;
      let offerLinkRecord: RssOfferLinkRecord | undefined;
      if (snapshot) {
        try {
          const catalog = await getUnifiedOfferCatalog(false);
          const resolvedSourceUrl =
            (isValidHttpSourceUrl(body.articleUrl) ? body.articleUrl!.trim() : '') ||
            (result.newsFacts ?? []).find((f) => isValidHttpSourceUrl(f.source_url))?.source_url ||
            '';
          const topicTag = assignTopicTagFromEditorialFacts({
            articleTitle: body.articleTitle.trim(),
            articleSummary: effectiveText,
            articleCategory: body.articleCategory,
            newsFacts: result.newsFacts,
          });
          offerLinkRecord = buildOfferLinkRecordFromResolution({
            ...(validScriptJobId ? { jobId: validScriptJobId } : {}),
            sourceUrl: resolvedSourceUrl,
            topicTag,
            newsFacts: result.newsFacts ?? [],
            snapshot,
            structuredOffer: result.structuredOffer ?? null,
            offerRelevance: result.offerRelevance ?? {
              score: snapshot.fitScore,
              band: snapshot.ctaMode === 'product_card' ? 'approved_candidate' : 'rejected',
              dimensions: {
                thematicFit: 0,
                viewerProblemFit: 0,
                freshnessAndCompleteness: 0,
                conditionsNarrability: 0,
                ctaAlignment: 0,
              },
              blockingReasons: [],
              requiresHumanConfirmation: false,
            },
            catalog,
            confirmedByUser: Boolean(body.allowConditionalOffer60To79),
          });
          if (validScriptJobId) {
            saveOfferLinkForJob(validScriptJobId, offerLinkRecord, true);
          }
        } catch {
          offerLinkRecord = undefined;
        }
      }

      const pipelineRunId = `run_flow_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const resultRecord = result as GeneratedScript & Record<string, unknown>;
      void persistPipelineRun({
        id: pipelineRunId,
        title: body.articleTitle.trim(),
        articleUrl: body.articleUrl?.trim(),
        niche: body.articleCategory,
        hookText: typeof resultRecord.hook === 'string'
          ? resultRecord.hook
          : typeof resultRecord.hookText === 'string'
          ? resultRecord.hookText
          : result.clips?.[0]?.voiceoverPl || body.articleTitle.trim(),
        ctaText: typeof resultRecord.ctaText === 'string' ? resultRecord.ctaText : snapshot?.displayCta,
        selectedHookVariant: typeof resultRecord.hookFormula === 'string' ? resultRecord.hookFormula : undefined,
        facts: effectiveFacts,
        plan: result,
        qualityGate: {
          source: 'bankier.pl',
          comparator: Boolean(comparatorContext),
          offerDecisionSnapshot: snapshot ?? null,
          schemaVersion: result.schemaVersion ?? 'v1_legacy',
          offerRelevance: result.offerRelevance ?? null,
          claimValidation: result.claimValidation ?? null,
          newsFacts: result.newsFacts ?? [],
          structuredOffer: result.structuredOffer ?? null,
          calculation: result.calculation ?? null,
          socialMeta: result.socialMeta ?? null,
          ...(offerLinkRecord
            ? {
                source_url: offerLinkRecord.source_url,
                offer_id: offerLinkRecord.offer_id,
                match_score: offerLinkRecord.match_score,
                validation_status: offerLinkRecord.validation_status,
                topic_tag: offerLinkRecord.topic_tag,
                offerLink: offerLinkRecord,
              }
            : {}),
        },
        architecture: result.clips || [],
      }).catch((error) => console.warn('[Supabase] Nie zapisano przebiegu Flow:', error));

      if (snapshot && snapshot.ctaMode !== 'neutral_cta') {
        recordAffiliateLinkEvent({
          offerId: snapshot.offerId || snapshot.calculatorId || snapshot.categoryId || snapshot.id,
          targetUrl: snapshot.internalTrackingUrl || snapshot.canonicalUrl,
          canonicalUrl: snapshot.canonicalUrl,
          ctaMode: snapshot.ctaMode,
          categoryId: snapshot.categoryId,
          calculatorId: snapshot.calculatorId,
          snapshotId: snapshot.id,
          eventType: 'script_use',
        });
      }

      const derivedLandingPath = snapshot?.canonicalUrl
        ? (() => {
            try {
              return new URL(snapshot.canonicalUrl).pathname || comparatorContext.landingPath;
            } catch {
              return comparatorContext.landingPath;
            }
          })()
        : comparatorContext.landingPath;

      res.json({
        ...result,
        ...(offerLinkRecord ? { offerLink: offerLinkRecord } : {}),
        pipelineRunId,
        featureFlagV2: isEditorialCommercialV2Enabled(),
        conversionContext: {
          comparatorBaseUrl: comparatorContext.comparatorBaseUrl,
          landingPath: derivedLandingPath,
          sourceTag: comparatorContext.sourceTag,
          recommendedCategory: snapshot?.categoryId || comparatorContext.recommendedCategory,
          articleTitle: comparatorContext.articleTitle,
          ...(snapshot ? {
            ctaMode: snapshot.ctaMode,
            canonicalUrl: snapshot.canonicalUrl,
            categoryId: snapshot.categoryId,
            calculatorId: snapshot.calculatorId,
            snapshotId: snapshot.id,
          } : {}),
        },
      });
    } catch (err) {
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({
        error: formatted.message,
        ...(formatted.contextSummary ? { contextSummary: formatted.contextSummary } : {}),
        ...(formatted.exhaustedKeys ? { exhaustedKeys: formatted.exhaustedKeys } : {}),
      });
    }
  });

  app.post('/api/tts/generate', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        jobId?: string;
        voice?: GeminiTtsVoice;
        videoFormat?: VideoFormat | CanonicalVideoFormat;
        hookFormula?: HookFormula | CanonicalHookFormula;
        triggersUsed?: string[];
        ctaMode?: CtaDecisionMode;
        forceRegenerate?: boolean;
        schemaVersion?: GeneratedScript['schemaVersion'];
        newsFacts?: NewsFactItem[];
        structuredOffer?: StructuredOfferSnapshot | null;
        offerRelevance?: OfferRelevanceAssessment;
        calculation?: FinancialCalculation | null;
        matchedOffer?: MatchedOfferResult | null;
        offerDecisionSnapshot?: OfferDecisionSnapshot;
        socialMeta?: GeneratedScript['socialMeta'];
        clips?: Array<{
          clipIndex: number;
          text: string;
          role?: StockSceneRole;
          onScreenText?: string;
          targetDurationSec?: number;
          sourceLabel?: string;
          dataOrigin?: SceneDataOrigin;
          sceneRole?: EditorialSceneRole;
          factIds?: string[];
          offerId?: string;
          calculationId?: string;
          protectedFactNumbers?: string[];
          protectedConditionSummary?: string;
        }>;
      };

      const validRoles = new Set<StockSceneRole>([
        'hook',
        'fact',
        'proof',
        'context',
        'payoff_cta',
      ]);
      const validDataOrigins = new Set<SceneDataOrigin>([
        'news',
        'offer',
        'calculation',
        'editorial',
      ]);
      const validEditorialRoles = new Set<EditorialSceneRole>([
        'hook',
        'news_fact',
        'viewer_impact',
        'market_example',
        'conditions',
        'payoff',
        'cta',
      ]);

      const clips = Array.isArray(body.clips)
        ? body.clips
            .filter(
              (c): c is NonNullable<typeof body.clips>[number] =>
                Number.isInteger(c?.clipIndex) &&
                c.clipIndex >= 1 &&
                c.clipIndex <= 8 &&
                typeof c?.text === 'string',
            )
            .map((c) => ({
              clipIndex: c.clipIndex,
              text: c.text,
              ...(c.role && validRoles.has(c.role) ? { role: c.role } : {}),
              ...(typeof c.onScreenText === 'string' && c.onScreenText.trim()
                ? { onScreenText: c.onScreenText.trim() }
                : {}),
              ...(typeof c.targetDurationSec === 'number' && Number.isFinite(c.targetDurationSec)
                ? { targetDurationSec: c.targetDurationSec }
                : {}),
              ...(typeof c.sourceLabel === 'string' && c.sourceLabel.trim()
                ? { sourceLabel: c.sourceLabel.trim() }
                : {}),
              ...(c.dataOrigin && validDataOrigins.has(c.dataOrigin) ? { dataOrigin: c.dataOrigin } : {}),
              ...(c.sceneRole && validEditorialRoles.has(c.sceneRole) ? { sceneRole: c.sceneRole } : {}),
              ...(Array.isArray(c.factIds)
                ? { factIds: c.factIds.filter((f): f is string => typeof f === 'string') }
                : {}),
              ...(typeof c.offerId === 'string' && c.offerId.trim() ? { offerId: c.offerId.trim() } : {}),
              ...(typeof c.calculationId === 'string' && c.calculationId.trim()
                ? { calculationId: c.calculationId.trim() }
                : {}),
              ...(Array.isArray(c.protectedFactNumbers)
                ? { protectedFactNumbers: c.protectedFactNumbers.filter((n): n is string => typeof n === 'string') }
                : {}),
              ...(typeof c.protectedConditionSummary === 'string' && c.protectedConditionSummary.trim()
                ? { protectedConditionSummary: c.protectedConditionSummary.trim() }
                : {}),
            }))
        : [];

      if (clips.length === 0) {
        res.status(400).json({ error: 'Przekaż co najmniej jeden tekst sceny dla lektora PL.' });
        return;
      }

      const result = await generatePolishTtsForScript({
        jobId: body.jobId,
        voice: body.voice ?? 'Charon',
        videoFormat: body.videoFormat,
        hookFormula: body.hookFormula,
        triggersUsed: Array.isArray(body.triggersUsed)
          ? body.triggersUsed.filter((t): t is string => typeof t === 'string')
          : undefined,
        ctaMode: body.ctaMode,
        forceRegenerate: Boolean(body.forceRegenerate),
        requireStockReady: true,
        schemaVersion: body.schemaVersion,
        newsFacts: Array.isArray(body.newsFacts) ? body.newsFacts : undefined,
        structuredOffer: body.structuredOffer,
        offerRelevance: body.offerRelevance,
        calculation: body.calculation,
        matchedOffer: body.matchedOffer,
        offerDecisionSnapshot: body.offerDecisionSnapshot,
        socialMeta: body.socialMeta,
        clips,
      });
      res.json(result);
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : '';
      if (rawMsg.startsWith('QA_BLOCKED:')) {
        res.status(422).json({
          error: rawMsg.replace(/^QA_BLOCKED:\s*/, ''),
          qaStatus: 'blocked',
        });
        return;
      }
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({
        error: formatted.message,
        ...(formatted.contextSummary ? { contextSummary: formatted.contextSummary } : {}),
        ...(formatted.exhaustedKeys ? { exhaustedKeys: formatted.exhaustedKeys } : {}),
      });
    }
  });

  app.post('/api/stock/auto-match-and-download', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        jobId?: string;
        script?: GeneratedScript;
        clips?: Array<{ clipIndex?: number; index?: number; width?: number; height?: number }>;
      };
      if (!body.script || !Array.isArray(body.script.clips) || body.script.clips.length === 0) {
        res.status(400).json({ error: 'Przekaż wygenerowany skrypt scen (4–8 scen) do dopasowania stocków.' });
        return;
      }

      if (Array.isArray(body.clips)) {
        for (const item of body.clips) {
          const w = Number(item?.width);
          const h = Number(item?.height);
          if (
            (Number.isFinite(w) || Number.isFinite(h)) &&
            !isStrictFullHdPortrait(w || 0, h || 0)
          ) {
            res.status(422).json({
              error: `Odrzucono klip (${w || 0}×${h || 0}): wymagana rozdzielczość pionowa co najmniej 1080p (${MIN_STOCK_PORTRAIT_WIDTH}×${MIN_STOCK_PORTRAIT_HEIGHT}).`,
              code: 'RESOLUTION_BELOW_1080P',
            });
            return;
          }
        }
      }

      const result = await autoMatchAndDownloadStockForScript({
        jobId: body.jobId,
        script: body.script,
      });
      res.json(result);
    } catch (err) {
      if (err instanceof MissingStockKeysError) {
        res.status(422).json({
          error: err.message,
          missingKeys: err.missingKeys,
        });
        return;
      }
      if (err instanceof StockQualityValidationError) {
        res.status(422).json({
          error: err.message,
          code: err.code,
        });
        return;
      }
      const message =
        err instanceof Error
          ? err.message
          : 'Nie udało się automatycznie dopasować i pobrać klipów 9:16 z Pixabay/Pexels.';
      res.status(502).json({ error: message });
    }
  });

  app.get('/api/stock/download-bundle/:jobId', async (req, res) => {
    try {
      const zip = await createStockBundleZip(req.params.jobId);
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', `attachment; filename="${zip.filename}"`);
      res.send(zip.buffer);
    } catch (err) {
      res.status(404).json({
        error:
          err instanceof Error
            ? err.message
            : 'Paczka klipów stockowych nie została znaleziona.',
      });
    }
  });

  app.post('/api/assembly/render', async (req, res) => {
    let registeredRenderJobId: string | null = null;
    try {
      if (renderDrainTracker.isShuttingDown) {
        res.setHeader('Connection', 'close');
        res.setHeader('Retry-After', '60');
        res.status(503).json({
          error: 'Serwer przygotowuje się do wdrożenia. Spróbuj ponownie za chwilę.',
        });
        return;
      }
      const body = (req.body ?? {}) as {
        jobId?: string;
        clips?: RenderClipSpec[];
        burnCaptions?: boolean;
        captionMode?: 'headline_plus_karaoke' | 'karaoke_voiceover' | 'on_screen_only';
        captionStyle?: 'red_karaoke' | 'white_red' | 'neutral';
        showCtaBannerOnClip3?: boolean;
        ctaDomainText?: string;
        strictQa?: boolean;
        requireVoiceover?: boolean;
        allowSilentVideo?: boolean;
        editingProfile?: 'dynamic_finance_short' | 'standard';
        hookFormula?: HookFormula | CanonicalHookFormula;
        videoFormat?: VideoFormat | CanonicalVideoFormat;
        triggersUsed?: string[];
        offerDecisionSnapshot?: OfferDecisionSnapshot;
        schemaVersion?: GeneratedScript['schemaVersion'];
        newsFacts?: NewsFactItem[];
        structuredOffer?: StructuredOfferSnapshot | null;
        offerRelevance?: OfferRelevanceAssessment;
        calculation?: FinancialCalculation | null;
        matchedOffer?: MatchedOfferResult | null;
        socialMeta?: GeneratedScript['socialMeta'];
        publisherContext?: {
          title?: string;
          scriptTitle?: string;
          articleTitle?: string;
          articleUrl?: string;
          fullVoiceoverPl?: string;
          socialMeta?: unknown;
          pinnedComment?: string;
          offerUrl?: string;
          ctaMode?: string;
        };
      };

      const validJobId = validateStrictJobId(body.jobId);
      if (!validJobId) {
        res.status(400).json({ error: 'Brak lub nieprawidłowy identyfikator sesji montażu (jobId).' });
        return;
      }
      body.jobId = validJobId;

      const clips = Array.isArray(body.clips) ? body.clips : [];
      if (clips.length === 0) {
        res.status(400).json({ error: 'Dodaj co najmniej jedną scenę wideo lub grafikę 9:16.' });
        return;
      }

      const existingStatus = readRenderJobStatus(body.jobId);
      if (existingStatus?.status === 'queued' || existingStatus?.status === 'running') {
        if (renderDrainTracker.has(body.jobId)) {
          res.status(202).json({
            jobId: body.jobId,
            renderStatus: existingStatus.status,
            message: 'Montaż jest już uruchomiony. Aplikacja sprawdza status w tle.',
          });
          return;
        }
        reconcileOrphanedRenderStatuses({
          activeJobIds: new Set(renderDrainTracker.listActiveJobIds()),
          onlyJobId: body.jobId,
          reason: 'Poprzednia próba montażu została przerwana i odblokowana automatycznie.',
        });
      }

      if (!renderDrainTracker.begin(body.jobId)) {
        if (renderDrainTracker.isShuttingDown) {
          res.setHeader('Connection', 'close');
          res.setHeader('Retry-After', '60');
          res.status(503).json({
            error: 'Serwer przygotowuje się do wdrożenia. Spróbuj ponownie za chwilę.',
          });
        } else {
          res.status(202).json({
            jobId: body.jobId,
            renderStatus: 'running',
            message: 'Montaż tego zadania jest już uruchomiony. Aplikacja sprawdza status w tle.',
          });
        }
        return;
      }
      registeredRenderJobId = body.jobId;

      const pubCtx = body.publisherContext as
        | (typeof body.publisherContext & {
            offerLink?: unknown;
          })
        | undefined;
      const incomingOfferLink =
        pubCtx?.offerLink && isValidOfferLinkRecord(pubCtx.offerLink)
          ? pubCtx.offerLink
          : null;
      if (incomingOfferLink) {
        saveOfferLinkForJob(body.jobId, incomingOfferLink, true);
      }
      const persistedOfferLink = incomingOfferLink ?? readOfferLinkForJob(body.jobId);
      const validPersistedOfferLink =
        persistedOfferLink && isValidOfferLinkRecord(persistedOfferLink)
          ? persistedOfferLink
          : null;
      const m2mLinkGate = resolveM2mOfferLink({
        rawOfferUrl: pubCtx?.offerUrl,
        ctaMode: pubCtx?.ctaMode,
        offerLink: validPersistedOfferLink,
      });
      const sanitizedPinnedComment = sanitizePinnedCommentUrls({
        pinnedComment: pubCtx?.pinnedComment,
        allowPartnerHost: m2mLinkGate.gateAction === 'allowed_partner_approved',
      });
      const channelCompliance = buildChannelComplianceMeta({
        offerUrl: m2mLinkGate.offerUrl,
        ctaMode: pubCtx?.ctaMode,
        offerLink: validPersistedOfferLink,
        affiliateDisclosure: validPersistedOfferLink?.commercial_block?.affiliate_disclosure ?? null,
      });
      if (pubCtx) {
        savePublisherMeta(
          body.jobId,
          {
            ...(pubCtx.title ? { title: String(pubCtx.title).slice(0, 240) } : {}),
            ...(pubCtx.scriptTitle ? { scriptTitle: String(pubCtx.scriptTitle).slice(0, 240) } : {}),
            ...(pubCtx.articleTitle ? { articleTitle: String(pubCtx.articleTitle).slice(0, 240) } : {}),
            ...(pubCtx.articleUrl ? { articleUrl: String(pubCtx.articleUrl).slice(0, 500) } : {}),
            ...(pubCtx.fullVoiceoverPl ? { fullVoiceoverPl: String(pubCtx.fullVoiceoverPl).slice(0, 4000) } : {}),
            ...(pubCtx.socialMeta ? { socialMeta: pubCtx.socialMeta } : {}),
            ...(sanitizedPinnedComment ? { pinnedComment: sanitizedPinnedComment } : {}),
            offerUrl: m2mLinkGate.offerUrl,
            offerUrlRaw: m2mLinkGate.rawOfferUrl,
            offerUrlGateAction: m2mLinkGate.gateAction,
            offerUrlGateReason: m2mLinkGate.gateReason,
            ...(pubCtx.ctaMode ? { ctaMode: String(pubCtx.ctaMode).slice(0, 64) } : {}),
            channelCompliance,
            ...(validPersistedOfferLink
              ? {
                  source_url: validPersistedOfferLink.source_url,
                  offer_id: validPersistedOfferLink.offer_id,
                  match_score: validPersistedOfferLink.match_score,
                  validation_status: validPersistedOfferLink.validation_status,
                  topic_tag: validPersistedOfferLink.topic_tag,
                  affiliate_disclosure:
                    validPersistedOfferLink.commercial_block?.affiliate_disclosure ?? null,
                  offerLink: validPersistedOfferLink,
                }
              : {
                  source_url: pubCtx.articleUrl || null,
                  offer_id:
                    body.offerDecisionSnapshot?.offerId ??
                    body.offerDecisionSnapshot?.calculatorId ??
                    body.offerDecisionSnapshot?.categoryId ??
                    null,
                  match_score: body.offerDecisionSnapshot?.fitScore ?? 0,
                }),
          },
          true,
        );
      }

      const sharedShortMetadata: Record<string, unknown> = {
        ...(body.offerDecisionSnapshot ? { offerDecisionSnapshot: body.offerDecisionSnapshot } : {}),
        ...(body.schemaVersion ? { schemaVersion: body.schemaVersion } : {}),
        ...(body.structuredOffer !== undefined ? { structuredOffer: body.structuredOffer } : {}),
        ...(body.offerRelevance ? { offerRelevance: body.offerRelevance } : {}),
        ...(validPersistedOfferLink ? { offerLink: validPersistedOfferLink } : {}),
        offerUrlGate: m2mLinkGate,
        channelCompliance,
        ...(pubCtx
          ? {
              publisherContext: {
                ...pubCtx,
                offerUrl: m2mLinkGate.offerUrl,
                ...(sanitizedPinnedComment ? { pinnedComment: sanitizedPinnedComment } : {}),
              },
            }
          : {}),
      };

      writeRenderJobStatus(body.jobId, {
        status: 'queued',
        updatedAt: new Date().toISOString(),
      });
      const queuedPersistence = persistShortJob({
        id: body.jobId,
        status: 'queued',
        title: pubCtx?.title || pubCtx?.scriptTitle,
        articleTitle: pubCtx?.articleTitle,
        articleUrl: pubCtx?.articleUrl,
        ...(Object.keys(sharedShortMetadata).length > 0 ? { shortMetadata: sharedShortMetadata } : {}),
      }).catch((error) => {
        console.warn('[Supabase] Nie zapisano kolejki renderowania:', error);
      });

      void (async () => {
        try {
          // Keep the durable status transitions ordered: a delayed queued or
          // processing write must never overwrite a later completed/failed state.
          await queuedPersistence;
          writeRenderJobStatus(body.jobId!, {
            status: 'running',
            updatedAt: new Date().toISOString(),
          });
          await persistShortJob({
            id: body.jobId!,
            status: 'processing',
            title: pubCtx?.title || pubCtx?.scriptTitle,
            articleTitle: pubCtx?.articleTitle,
            articleUrl: pubCtx?.articleUrl,
            ...(Object.keys(sharedShortMetadata).length > 0 ? { shortMetadata: sharedShortMetadata } : {}),
          }).catch((error) => console.warn('[Supabase] Nie zapisano statusu renderowania:', error));
          const renderStartedAt = Date.now();
          const result = await renderFinalShortVideo({
            jobId: body.jobId!,
            clips,
            burnCaptions: body.burnCaptions ?? true,
            captionMode: body.captionMode,
            captionStyle: body.captionStyle,
            showCtaBannerOnClip3: body.showCtaBannerOnClip3 ?? true,
            ctaDomainText: body.ctaDomainText,
            strictQa: Boolean(body.strictQa),
            requireVoiceover: body.requireVoiceover,
            allowSilentVideo: Boolean(body.allowSilentVideo),
            editingProfile: body.editingProfile ?? 'dynamic_finance_short',
            hookFormula: body.hookFormula,
            videoFormat: body.videoFormat,
            triggersUsed: Array.isArray(body.triggersUsed)
              ? body.triggersUsed.filter((t): t is string => typeof t === 'string')
              : undefined,
            offerDecisionSnapshot: body.offerDecisionSnapshot,
            schemaVersion: body.schemaVersion,
            newsFacts: Array.isArray(body.newsFacts) ? body.newsFacts : undefined,
            structuredOffer: body.structuredOffer,
            offerRelevance: body.offerRelevance,
            calculation: body.calculation,
            matchedOffer: body.matchedOffer,
            socialMeta: (body.socialMeta ?? (pubCtx?.socialMeta as GeneratedScript['socialMeta'] | undefined)),
          });
          const renderDurationMs = Math.max(0, Date.now() - renderStartedAt);
          writeRenderJobStatus(body.jobId!, {
            status: 'completed',
            updatedAt: new Date().toISOString(),
          });
          const assembledRecord = result as typeof result & Record<string, unknown>;
          const resolvedOutputUrl =
            typeof assembledRecord.videoUrl === 'string'
              ? assembledRecord.videoUrl
              : typeof assembledRecord.outputUrl === 'string'
              ? assembledRecord.outputUrl
              : undefined;
          const resolvedDurationSeconds =
            typeof assembledRecord.durationSec === 'number'
              ? assembledRecord.durationSec
              : typeof assembledRecord.durationSeconds === 'number'
              ? assembledRecord.durationSeconds
              : undefined;
          const resolvedFileSizeBytes =
            typeof assembledRecord.fileSizeBytes === 'number'
              ? assembledRecord.fileSizeBytes
              : undefined;
          const existingMetrics = readPublisherMeta(body.jobId!)?.metrics ?? {};
          const jobMetrics = {
            ...existingMetrics,
            renderDurationMs,
            ...(resolvedDurationSeconds !== undefined ? { videoDurationSec: resolvedDurationSeconds } : {}),
            ...(resolvedFileSizeBytes !== undefined ? { fileSizeBytes: resolvedFileSizeBytes } : {}),
            recordedAt: new Date().toISOString(),
          };
          savePublisherMeta(body.jobId!, { metrics: jobMetrics }, false);
          const completedShortMetadata: Record<string, unknown> = {
            ...sharedShortMetadata,
            metrics: jobMetrics,
          };
          await persistShortJob({
            id: body.jobId!,
            status: 'completed',
            title: pubCtx?.title || pubCtx?.scriptTitle,
            articleTitle: pubCtx?.articleTitle,
            articleUrl: pubCtx?.articleUrl,
            outputUrl: resolvedOutputUrl,
            outputFilename: typeof assembledRecord.filename === 'string' ? assembledRecord.filename : undefined,
            durationSeconds: resolvedDurationSeconds,
            fileSizeBytes: resolvedFileSizeBytes,
            ...(Object.keys(completedShortMetadata).length > 0
              ? { shortMetadata: completedShortMetadata }
              : {}),
          }).catch((error) => console.warn('[Supabase] Nie zapisano zakończenia renderowania:', error));
          return result;
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Nieznany błąd montażu 9:16.';
          try {
            writeRenderJobStatus(body.jobId!, {
              status: 'failed',
              error: msg,
              updatedAt: new Date().toISOString(),
            });
          } catch (statusError) {
            console.error('[Render drain] Nie zapisano lokalnego statusu błędu renderowania:', statusError);
          }
          await persistShortJob({
            id: body.jobId!,
            status: 'failed',
            title: pubCtx?.title || pubCtx?.scriptTitle,
            articleTitle: pubCtx?.articleTitle,
            articleUrl: pubCtx?.articleUrl,
            error: msg,
          })
            .catch((error) => console.warn('[Supabase] Nie zapisano błędu renderowania:', error));
        } finally {
          renderDrainTracker.complete(body.jobId!);
          if (registeredRenderJobId === body.jobId) {
            registeredRenderJobId = null;
          }
          finishShutdownIfIdle();
        }
      })().catch((error) => {
        console.error('[Render drain] Nieobsłużony błąd zadania renderowania:', error);
      });
      // From this point the background task owns tracker release; the request
      // handler must not release it if the client disconnects while rendering.
      registeredRenderJobId = null;

      res.status(202).json({
        jobId: body.jobId,
        renderStatus: 'queued',
        message: 'Montaż został uruchomiony. Możesz czekać na wynik — nie ma limitu 225 sekund.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Nieznany błąd przygotowania montażu.';
      if (registeredRenderJobId) {
        const failedJobId = registeredRenderJobId;
        registeredRenderJobId = null;
        renderDrainTracker.complete(failedJobId);
        try {
          writeRenderJobStatus(failedJobId, {
            status: 'failed',
            error: msg,
            updatedAt: new Date().toISOString(),
          });
        } catch (statusError) {
          console.error('[Render drain] Nie zapisano statusu błędu przygotowania renderu:', statusError);
        }
        void persistShortJob({ id: failedJobId, status: 'failed', error: msg })
          .catch((persistError) => console.warn('[Supabase] Nie zapisano błędu przygotowania renderu:', persistError));
        finishShutdownIfIdle();
      }
      const isQaBlocked = msg.startsWith('QA_BLOCKED:');
      const cleanMessage = isQaBlocked
        ? msg.replace(/^QA_BLOCKED:\s*/, '')
        : msg
        ? `Błąd montażu 9:16: ${msg}`
        : 'Nie udało się wyrenderować finalnego pliku wideo 9:16.';
      res.status(isQaBlocked ? 422 : 500).json({
        error: cleanMessage,
        ...(isQaBlocked ? { qaStatus: 'blocked' } : {}),
      });
    }
  });

  app.get(
    '/api/assembly/job/:jobId/social-meta',
    requireAssemblyExportKey(),
    createAssemblySocialMetaHandler({
      readDiskSocialMeta: (jobId) => {
        const exists = Boolean(resolveExistingJobDir(jobId));
        if (!exists) {
          return { exists: false, rawSocialMeta: null };
        }
        const meta = readPublisherMeta(jobId);
        return { exists: true, rawSocialMeta: meta?.socialMeta ?? null };
      },
      readSupabaseSocialMeta: fetchShortJobSocialMetaFromSupabase,
    }),
  );

  app.get(
    '/api/assembly/job/:jobId',
    requireAssemblyExportOrOperator(),
    createAssemblyJobHandler({ inspectAssemblyJob }),
  );

  app.get(
    '/api/assembly/job/:jobId/offer-link',
    requireAssemblyExportOrOperator(),
    (req, res) => {
      const validJobId = validateStrictJobId(req.params.jobId);
      if (!validJobId) {
        res.status(400).json({ error: 'Nieprawidłowy identyfikator sesji montażu (jobId).' });
        return;
      }
      const offerLink = readOfferLinkForJob(validJobId);
      if (!offerLink) {
        res.status(404).json({ error: 'Brak zapisanego powiązania RSS z ofertą dla tego jobId.' });
        return;
      }
      res.json({ jobId: validJobId, offerLink });
    },
  );

  app.get(
    '/api/assembly/files/:jobId/:filename',
    requireAssemblyExportOrOperator(),
    createAssemblyFileHandler({ resolveJobExportFilePath }),
  );

  app.post('/api/assembly/job/:jobId/drive-link', async (req, res) => {
    const jobId = String(req.params.jobId || '').trim();
    if (!/^[a-zA-Z0-9_-]{6,64}$/.test(jobId)) {
      res.status(400).json({ error: 'Nieprawidłowy identyfikator sesji montażu (jobId).' });
      return;
    }
    const body = (req.body ?? {}) as {
      driveFileId?: unknown;
      driveWebViewLink?: unknown;
      driveFolderUrl?: unknown;
      driveMetadataFileId?: unknown;
      driveSyncedAt?: unknown;
    };

    const driveFileId =
      typeof body.driveFileId === 'string' && /^[a-zA-Z0-9_-]{8,128}$/.test(body.driveFileId)
        ? body.driveFileId
        : undefined;
    const isAllowedGoogleUrl = (value: unknown): value is string =>
      typeof value === 'string' &&
      value.length <= 500 &&
      /^https:\/\/(?:drive|docs)\.google\.com\//i.test(value);

    const driveWebViewLink = isAllowedGoogleUrl(body.driveWebViewLink)
      ? body.driveWebViewLink
      : undefined;
    const driveFolderUrl = isAllowedGoogleUrl(body.driveFolderUrl)
      ? body.driveFolderUrl
      : undefined;
    const driveMetadataFileId =
      typeof body.driveMetadataFileId === 'string' &&
      /^[a-zA-Z0-9_-]{8,128}$/.test(body.driveMetadataFileId)
        ? body.driveMetadataFileId
        : undefined;
    const driveSyncedAt =
      typeof body.driveSyncedAt === 'string' && body.driveSyncedAt.length <= 64
        ? body.driveSyncedAt
        : new Date().toISOString();

    if (!driveFileId || !driveWebViewLink) {
      res.status(400).json({ error: 'Wymagane prawidłowe pola driveFileId i driveWebViewLink.' });
      return;
    }

    const patch: Partial<PublisherContextMeta> = {
      driveFileId,
      driveWebViewLink,
      ...(driveFolderUrl ? { driveFolderUrl } : {}),
      ...(driveMetadataFileId ? { driveMetadataFileId } : {}),
      driveSyncedAt,
    };

    if (resolveExistingJobDir(jobId)) {
      savePublisherMeta(jobId, patch, false);
    }
    await updateShortMetadataInSupabase(jobId, { drive: patch });
    res.json({ ok: true, jobId });
  });

  const requirePublisherApiKey: express.RequestHandler = (req, res, next) => {
    const configuredKey = (process.env.PUBLISHER_API_KEY || '').trim();
    if (!configuredKey) {
      res.status(503).json({
        error:
          'Brak konfiguracji PUBLISHER_API_KEY po stronie serwera. Ustaw zmienną PUBLISHER_API_KEY (AI Studio Secrets / Railway Variables).',
      });
      return;
    }
    const authHeader = String(req.headers.authorization || '');
    const match = authHeader.match(/^\s*Bearer\s+(.+)\s*$/i);
    const provided = match?.[1]?.trim() || '';
    if (!provided) {
      res.status(401).json({
        error: 'Wymagany nagłówek Authorization: Bearer <PUBLISHER_API_KEY>.',
      });
      return;
    }
    const expectedHash = crypto.createHash('sha256').update(configuredKey).digest();
    const providedHash = crypto.createHash('sha256').update(provided).digest();
    if (!crypto.timingSafeEqual(expectedHash, providedHash)) {
      res.status(401).json({
        error: 'Nieprawidłowy klucz Bearer PUBLISHER_API_KEY.',
      });
      return;
    }
    next();
  };

  const resolvePublicBaseUrl = (req: express.Request): string => {
    const configuredUrl = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
    if (/^https?:\/\//i.test(configuredUrl)) {
      return configuredUrl;
    }
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const proto = forwardedProto === 'https' ? 'https' : req.protocol || 'http';
    const host = req.get('host') || `localhost:${PORT}`;
    return `${proto}://${host}`;
  };

  app.get('/api/publisher/status', async (_req, res) => {
    const diskShorts = listDiskShortsForPublisher();
    const supaShorts = await listCompletedShortsFromSupabase(50);
    const mergedIds = new Set<string>([
      ...diskShorts.map((s) => s.jobId),
      ...supaShorts.map((s) => s.id),
    ]);
    res.json({
      ok: true,
      apiKeyConfigured: Boolean((process.env.PUBLISHER_API_KEY || '').trim()),
      activeDiskShortsCount: diskShorts.length,
      readyShortsCount: mergedIds.size,
      endpoints: {
        list: '/api/publisher/shorts',
        download: '/api/publisher/shorts/:jobId/download',
        ack: '/api/publisher/shorts/:jobId/ack',
      },
    });
  });

  app.get('/api/publisher/shorts', requirePublisherApiKey, async (req, res) => {
    const includePublished =
      req.query.includePublished === '1' || req.query.includePublished === 'true';
    const baseUrl = resolvePublicBaseUrl(req);
    const diskShorts = listDiskShortsForPublisher();
    const supaShorts = await listCompletedShortsFromSupabase(100);

    type CombinedShort = {
      jobId: string;
      title: string | null;
      articleTitle: string | null;
      articleUrl: string | null;
      filename: string | null;
      availableOnDisk: boolean;
      downloadUrl: string | null;
      driveFileId: string | null;
      driveUrl: string | null;
      driveFolderUrl: string | null;
      durationSec: number | null;
      fileSizeBytes: number | null;
      width: number;
      height: number;
      renderedAt: string | null;
      published: {
        publishedAt: string;
        platform?: string;
        publishedUrl?: string;
        notes?: string;
      } | null;
      metadata: {
        fullVoiceoverPl: string | null;
        socialMeta: unknown;
        pinnedComment: string | null;
        offerUrl: string | null;
        offerUrlGateAction: string;
        ctaMode: string | null;
        offerLink: RssOfferLinkRecord | null;
        channelCompliance: ReturnType<typeof buildChannelComplianceMeta>;
        metrics: PublisherContextMeta['metrics'] | null;
      };
    };

    const byId = new Map<string, CombinedShort>();

    for (const row of supaShorts) {
      const sm =
        row.short_metadata && typeof row.short_metadata === 'object'
          ? (row.short_metadata as Record<string, unknown>)
          : {};
      const pubCtx =
        sm.publisherContext && typeof sm.publisherContext === 'object'
          ? (sm.publisherContext as Record<string, unknown>)
          : {};
      const driveMeta =
        sm.drive && typeof sm.drive === 'object'
          ? (sm.drive as Record<string, unknown>)
          : {};
      const pubAck =
        sm.published && typeof sm.published === 'object'
          ? (sm.published as {
              publishedAt?: unknown;
              platform?: unknown;
              publishedUrl?: unknown;
              notes?: unknown;
            })
          : null;
      const rowOfferLink = isValidOfferLinkRecord(sm.offerLink) ? sm.offerLink : null;
      const rowCtaMode = typeof pubCtx.ctaMode === 'string' ? pubCtx.ctaMode : null;
      const rowGate = resolveM2mOfferLink({
        rawOfferUrl: pubCtx.offerUrl,
        ctaMode: rowCtaMode,
        offerLink: rowOfferLink,
      });
      const rowCompliance = buildChannelComplianceMeta({
        offerUrl: rowGate.offerUrl,
        ctaMode: rowCtaMode,
        offerLink: rowOfferLink,
      });
      const rowMetrics =
        sm.metrics && typeof sm.metrics === 'object'
          ? (sm.metrics as PublisherContextMeta['metrics'])
          : null;

      byId.set(row.id, {
        jobId: row.id,
        title:
          (typeof row.title === 'string' && row.title) ||
          (typeof pubCtx.title === 'string' && pubCtx.title) ||
          (typeof pubCtx.scriptTitle === 'string' && pubCtx.scriptTitle) ||
          null,
        articleTitle:
          (typeof row.article_title === 'string' && row.article_title) ||
          (typeof pubCtx.articleTitle === 'string' && pubCtx.articleTitle) ||
          null,
        articleUrl:
          (typeof row.article_url === 'string' && row.article_url) ||
          (typeof pubCtx.articleUrl === 'string' && pubCtx.articleUrl) ||
          null,
        filename: typeof row.output_filename === 'string' ? row.output_filename : null,
        availableOnDisk: false,
        downloadUrl: null,
        driveFileId: typeof driveMeta.driveFileId === 'string' ? driveMeta.driveFileId : null,
        driveUrl:
          typeof driveMeta.driveWebViewLink === 'string'
            ? driveMeta.driveWebViewLink
            : null,
        driveFolderUrl:
          typeof driveMeta.driveFolderUrl === 'string' ? driveMeta.driveFolderUrl : null,
        durationSec:
          typeof row.duration_seconds === 'number' ? row.duration_seconds : null,
        fileSizeBytes:
          typeof row.file_size_bytes === 'number' ? row.file_size_bytes : null,
        width: 1080,
        height: 1920,
        renderedAt: row.updated_at || row.created_at || null,
        published:
          pubAck && typeof pubAck.publishedAt === 'string'
            ? {
                publishedAt: pubAck.publishedAt,
                ...(typeof pubAck.platform === 'string' ? { platform: pubAck.platform } : {}),
                ...(typeof pubAck.publishedUrl === 'string'
                  ? { publishedUrl: pubAck.publishedUrl }
                  : {}),
                ...(typeof pubAck.notes === 'string' ? { notes: pubAck.notes } : {}),
              }
            : null,
        metadata: {
          fullVoiceoverPl:
            typeof pubCtx.fullVoiceoverPl === 'string' ? pubCtx.fullVoiceoverPl : null,
          socialMeta: pubCtx.socialMeta ?? null,
          pinnedComment: sanitizePinnedCommentUrls({
            pinnedComment: pubCtx.pinnedComment,
            allowPartnerHost: rowGate.gateAction === 'allowed_partner_approved',
          }),
          offerUrl: rowGate.offerUrl,
          offerUrlGateAction: rowGate.gateAction,
          ctaMode: rowCtaMode,
          offerLink: rowOfferLink,
          channelCompliance: rowCompliance,
          metrics: rowMetrics,
        },
      });
    }

    for (const disk of diskShorts) {
      const prev = byId.get(disk.jobId);
      const m = disk.meta;
      const diskOfferLink =
        (isValidOfferLinkRecord(m?.offerLink) ? m!.offerLink : null) ??
        readOfferLinkForJob(disk.jobId) ??
        prev?.metadata.offerLink ??
        null;
      const diskCtaMode = m?.ctaMode || prev?.metadata.ctaMode || null;
      const diskGate = resolveM2mOfferLink({
        rawOfferUrl: m?.offerUrl ?? prev?.metadata.offerUrl,
        ctaMode: diskCtaMode,
        offerLink: diskOfferLink,
      });
      const diskCompliance = buildChannelComplianceMeta({
        offerUrl: diskGate.offerUrl,
        ctaMode: diskCtaMode,
        offerLink: diskOfferLink,
        affiliateDisclosure: m?.affiliate_disclosure ?? null,
      });
      byId.set(disk.jobId, {
        jobId: disk.jobId,
        title: m?.title || m?.scriptTitle || prev?.title || null,
        articleTitle: m?.articleTitle || prev?.articleTitle || null,
        articleUrl: m?.articleUrl || prev?.articleUrl || null,
        filename: disk.filename,
        availableOnDisk: true,
        downloadUrl: `${baseUrl}${disk.downloadPath}`,
        driveFileId: m?.driveFileId || prev?.driveFileId || null,
        driveUrl: m?.driveWebViewLink || prev?.driveUrl || null,
        driveFolderUrl: m?.driveFolderUrl || prev?.driveFolderUrl || null,
        durationSec: disk.durationSec || prev?.durationSec || null,
        fileSizeBytes: disk.fileSizeBytes || prev?.fileSizeBytes || null,
        width: disk.width || 1080,
        height: disk.height || 1920,
        renderedAt: disk.renderedAt || prev?.renderedAt || null,
        published: m?.published || prev?.published || null,
        metadata: {
          fullVoiceoverPl:
            m?.fullVoiceoverPl || prev?.metadata.fullVoiceoverPl || null,
          socialMeta: m?.socialMeta ?? prev?.metadata.socialMeta ?? null,
          pinnedComment: sanitizePinnedCommentUrls({
            pinnedComment: m?.pinnedComment || prev?.metadata.pinnedComment,
            allowPartnerHost: diskGate.gateAction === 'allowed_partner_approved',
          }),
          offerUrl: diskGate.offerUrl,
          offerUrlGateAction: diskGate.gateAction,
          ctaMode: diskCtaMode,
          offerLink: diskOfferLink,
          channelCompliance: diskCompliance,
          metrics: m?.metrics ?? prev?.metadata.metrics ?? null,
        },
      });
    }

    const allShorts = Array.from(byId.values()).sort((a, b) =>
      String(b.renderedAt || '').localeCompare(String(a.renderedAt || '')),
    );
    const filtered = includePublished
      ? allShorts
      : allShorts.filter((item) => !item.published?.publishedAt);

    res.json({
      ok: true,
      count: filtered.length,
      includePublished,
      shorts: filtered,
    });
  });

  app.get(
    '/api/publisher/shorts/:jobId/download',
    requirePublisherApiKey,
    async (req, res) => {
      const jobId = String(req.params.jobId || '').trim();
      if (!/^[a-zA-Z0-9_-]{6,64}$/.test(jobId)) {
        res.status(400).json({ error: 'Nieprawidłowy identyfikator sesji (jobId).' });
        return;
      }

      const inspection = await inspectAssemblyJob(jobId);
      const filename = inspection.assembledVideo?.filename;
      const filePath = filename ? resolveJobFilePath(jobId, filename) : null;

      if (!filePath || !filename) {
        const pubMeta = readPublisherMeta(jobId);
        res.status(404).json({
          error:
            'Plik MP4 dla tego jobId nie jest dostępny na dysku serwera (mógł wygasnąć).',
          ...(pubMeta?.driveWebViewLink ? { driveUrl: pubMeta.driveWebViewLink } : {}),
        });
        return;
      }

      res.download(filePath, path.basename(filename));
    },
  );

  app.post(
    '/api/publisher/shorts/:jobId/ack',
    requirePublisherApiKey,
    async (req, res) => {
      const jobId = String(req.params.jobId || '').trim();
      if (!/^[a-zA-Z0-9_-]{6,64}$/.test(jobId)) {
        res.status(400).json({ error: 'Nieprawidłowy identyfikator sesji (jobId).' });
        return;
      }
      const body = (req.body ?? {}) as {
        platform?: unknown;
        publishedUrl?: unknown;
        notes?: unknown;
      };

      const platform =
        typeof body.platform === 'string' && body.platform.trim()
          ? body.platform.trim().slice(0, 64)
          : undefined;
      const publishedUrl =
        typeof body.publishedUrl === 'string' &&
        body.publishedUrl.trim().length <= 500 &&
        /^https?:\/\//i.test(body.publishedUrl.trim())
          ? body.publishedUrl.trim()
          : undefined;
      const notes =
        typeof body.notes === 'string' && body.notes.trim()
          ? body.notes.trim().slice(0, 500)
          : undefined;

      const published = {
        publishedAt: new Date().toISOString(),
        ...(platform ? { platform } : {}),
        ...(publishedUrl ? { publishedUrl } : {}),
        ...(notes ? { notes } : {}),
      };

      if (resolveExistingJobDir(jobId)) {
        savePublisherMeta(jobId, { published }, false);
      }
      await updateShortMetadataInSupabase(jobId, { published });
      res.json({ ok: true, jobId, published });
    },
  );

  app.post('/api/notebooklm/export', async (req, res) => {
    const body = (req.body ?? {}) as {
      accessToken?: string;
      notebookTitle?: string;
      sourceTitle?: string;
      flowMarkdownContent?: string;
      articleUrl?: string;
      articleTitle?: string;
    };

    const bodyToken = String(body.accessToken || '').trim();
    const customTokenHeader = String(req.headers['x-google-access-token'] || '').trim();
    const authHeader = String(req.headers.authorization || '');
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    const accessToken = bodyToken || customTokenHeader || match?.[1]?.trim() || '';

    if (!accessToken) {
      res.status(401).json({
        error: 'Brak tokenu OAuth Google. Połącz konto Google, aby wysłać skrypt.',
        code: 'TOKEN_MISSING',
      });
      return;
    }

    const notebookTitle = String(body.notebookTitle || '').trim();
    const sourceTitle = String(body.sourceTitle || 'Scenariusz 9:16 (Pixabay & Pexels)').trim();
    const flowMarkdownContent = String(body.flowMarkdownContent || '').trim();
    const articleUrl = String(body.articleUrl || '').trim();
    const articleTitle = String(body.articleTitle || 'Artykuł źródłowy Bankier.pl').trim();

    if (!notebookTitle || !flowMarkdownContent) {
      res.status(400).json({
        error: 'Wymagane pola: notebookTitle oraz flowMarkdownContent.',
      });
      return;
    }

    let projectId = '';
    try {
      const cfgRaw = fs.readFileSync(
        path.join(__dirname, 'firebase-applet-config.json'),
        'utf-8',
      );
      const cfg = JSON.parse(cfgRaw) as { projectId?: string };
      projectId = String(cfg.projectId || '').trim();
    } catch {
      projectId = '';
    }

    const baseHeaders: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    };
    let activeGoogleHeaders: Record<string, string> = projectId
      ? { ...baseHeaders, 'x-goog-user-project': projectId }
      : { ...baseHeaders };

    const parseGoogleErrorDetails = async (resp: Response): Promise<string> => {
      const raw = await resp.text().catch(() => '');
      try {
        const parsed = JSON.parse(raw) as { error?: { message?: string } };
        return parsed.error?.message || raw;
      } catch {
        return raw;
      }
    };

    try {
      // 1. Always create a new dedicated notebook for each generated script
      let createRes = await fetch('https://notebook.googleapis.com/v1/notebooks', {
        method: 'POST',
        headers: activeGoogleHeaders,
        body: JSON.stringify({ display_name: notebookTitle }),
      });

      // If x-goog-user-project triggers 403 (e.g. API disabled on applet Firebase project), retry without header
      if (createRes.status === 403 && projectId) {
        const retryRes = await fetch('https://notebook.googleapis.com/v1/notebooks', {
          method: 'POST',
          headers: baseHeaders,
          body: JSON.stringify({ display_name: notebookTitle }),
        });
        if (retryRes.ok || retryRes.status !== 403) {
          createRes = retryRes;
          activeGoogleHeaders = baseHeaders;
        }
      }

      if (!createRes.ok) {
        const detail = await parseGoogleErrorDetails(createRes);
        if (createRes.status === 401) {
          res.status(401).json({
            error: 'Sesja Google wygasła (401). Połącz ponownie konto Google, aby zapisać notatnik.',
            code: 'TOKEN_EXPIRED',
          });
          return;
        }
        if (createRes.status === 403) {
          res.status(403).json({
            error: `Brak dostępu lub wyłączone API notebook.googleapis.com w projekcie GCP (${projectId || 'brak ID'}). Możesz zapisać skrypt jako Google Doc do importu w NotebookLM. Szczegóły: ${detail}`,
            code: 'API_FORBIDDEN',
            needsFallback: true,
          });
          return;
        }
        if (createRes.status === 404) {
          res.status(404).json({
            error: `NotebookLM API zwróciło 404 (otwórz raz notebooklm.google.com na tym koncie lub sprawdź aktywację Gemini Notebook API). W międzyczasie możesz użyć zapisu Google Doc. Szczegóły: ${detail}`,
            code: 'NOTEBOOKLM_NOT_FOUND',
            needsFallback: true,
          });
          return;
        }
        res.status(502).json({
          error: `Błąd tworzenia notatnika w NotebookLM (${createRes.status}): ${detail}`,
          code: 'NOTEBOOK_CREATE_FAILED',
          needsFallback: true,
        });
        return;
      }

      const created = (await createRes.json()) as {
        name?: string;
        notebookId?: string;
        display_name?: string;
        displayName?: string;
      };
      const notebookName =
        created.name || (created.notebookId ? `notebooks/${created.notebookId}` : '');
      const notebookId =
        created.notebookId || notebookName.replace(/^notebooks\//, '');

      if (!notebookName || !notebookId) {
        res.status(502).json({
          error: 'NotebookLM API nie zwróciło identyfikatora nowego notatnika.',
          needsFallback: true,
        });
        return;
      }

      // 2. Add the structured 9:16 Stock Short production source
      const textSourceRes = await fetch(
        `https://notebook.googleapis.com/v1/${notebookName}/sources`,
        {
          method: 'POST',
          headers: activeGoogleHeaders,
          body: JSON.stringify({
            display_name: sourceTitle,
            text_content: {
              content: flowMarkdownContent,
            },
          }),
        },
      );

      if (!textSourceRes.ok) {
        const detail = await parseGoogleErrorDetails(textSourceRes);
        res.status(textSourceRes.status === 401 ? 401 : 502).json({
          error: `Utworzono notatnik, ale nie udało się dodać źródła skryptu (${textSourceRes.status}): ${detail}`,
          code: textSourceRes.status === 401 ? 'TOKEN_EXPIRED' : 'SOURCE_ADD_FAILED',
          needsFallback: textSourceRes.status !== 401,
        });
        return;
      }

      let sourceCount = 1;
      let articleSourceAdded = false;
      let warning: string | undefined;

      // 3. Optionally add the Bankier.pl article URL as a second web source (non-fatal)
      if (/^https?:\/\//i.test(articleUrl)) {
        try {
          const webSourceRes = await fetch(
            `https://notebook.googleapis.com/v1/${notebookName}/sources`,
            {
              method: 'POST',
              headers: activeGoogleHeaders,
              body: JSON.stringify({
                display_name: articleTitle.slice(0, 120),
                web_content: {
                  url: articleUrl,
                },
              }),
            },
          );
          if (webSourceRes.ok) {
            sourceCount += 1;
            articleSourceAdded = true;
          } else {
            warning = 'Notatnik i skrypt zapisano poprawnie, ale nie udało się dołączyć linku artykułu jako drugiego źródła web.';
          }
        } catch {
          warning = 'Notatnik i skrypt zapisano poprawnie, ale nie udało się dołączyć linku artykułu jako drugiego źródła web.';
        }
      }

      res.json({
        notebookId,
        notebookTitle: created.display_name || created.displayName || notebookTitle,
        notebookUrl: `https://notebooklm.google.com/notebook/${notebookId}`,
        syncedAt: new Date().toISOString(),
        sourceCount,
        articleSourceAdded,
        ...(warning ? { warning } : {}),
      });
    } catch (err) {
      res.status(502).json({
        error:
          err instanceof Error
            ? `Błąd połączenia z NotebookLM API: ${err.message}`
            : 'Błąd połączenia z NotebookLM API.',
        needsFallback: true,
      });
    }
  });

  app.all('/api/*', (req, res) => {
    res.status(404).json({
      error: `Nieznany punkt końcowy API: ${req.method} ${req.path}`,
    });
  });

  app.use(
    (
      err: unknown,
      req: express.Request,
      res: express.Response,
      next: express.NextFunction,
    ) => {
      if (res.headersSent) {
        next(err);
        return;
      }
      if (req.path.startsWith('/api/') || req.path === '/api') {
        const errObj = err as { status?: unknown; statusCode?: unknown; type?: unknown };
        const status =
          typeof errObj?.status === 'number'
            ? errObj.status
            : typeof errObj?.statusCode === 'number'
            ? errObj.statusCode
            : 500;
        const rawMessage = err instanceof Error ? err.message : '';
        const leaksPath = /(?:^|[\s:'"])(?:\/[a-zA-Z0-9._-]+){2,}|[A-Za-z]:\\/.test(rawMessage);
        const message =
          errObj?.type === 'entity.too.large'
            ? 'Przesłane dane przekraczają dopuszczalny rozmiar żądania (5 MB).'
            : errObj?.type === 'entity.parse.failed'
            ? 'Przesłano nieprawidłowy format JSON w żądaniu API.'
            : status >= 500 || leaksPath
            ? 'Wewnętrzny błąd serwera API.'
            : rawMessage || 'Nie udało się obsłużyć żądania API.';
        res.status(status).json({ error: message });
        return;
      }
      next(err);
    },
  );

  const server = http.createServer(app);

  if (process.env.NODE_ENV !== 'production') {
    app.get(['/dev-sw.js', '/sw.js'], (_req, res) => {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
      res.send(
        `self.addEventListener('install', () => self.skipWaiting());\n` +
          `self.addEventListener('activate', (event) => {\n` +
          `  event.waitUntil(self.registration.unregister().then(() => self.clients.matchAll()).then((clients) => {\n` +
          `    clients.forEach((client) => client.navigate(client.url));\n` +
          `  }).catch(() => {}));\n` +
          `});\n`,
      );
    });

    app.get(/^\/workbox-[a-zA-Z0-9_-]+\.js$/, (req, res, next) => {
      const filename = path.basename(req.path);
      const candidate = path.join(__dirname, 'dev-dist', filename);
      if (fs.existsSync(candidate)) {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
        res.sendFile(candidate);
        return;
      }
      next();
    });

    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        allowedHosts: true,
        ws: {
          server,
          path: '/__vite_hmr',
        },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  // WebSocket bridge for Gemini 3.8 Live API voice conversations (strictly fail-closed HTTP 503 until real operator auth & non-URL WS transport exist)
  const wss = new WebSocketServer({ noServer: true });
  const liveSessionOperators = new WeakMap<http.IncomingMessage, { operatorId: string; runId: string }>();

  server.on('upgrade', (req, socket, _head) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://localhost');
      if (reqUrl.pathname === '/live') {
        const auth = authorizeLiveWsUpgrade(req);
        // Currently always fails closed (HTTP 503) because operator login + non-URL ticket/cookie + Supabase ACL are not yet implemented.
        socket.write(
          `HTTP/1.1 ${auth.statusCode} Service Unavailable\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${auth.error}`,
        );
        socket.destroy();
      }
    } catch {
      socket.destroy();
    }
  });

  wss.on('connection', (clientWs: WebSocket, req: http.IncomingMessage) => {
    type LiveSession = Awaited<ReturnType<ReturnType<typeof createClientForSlot>['live']['connect']>>;
    const verifiedSession = liveSessionOperators.get(req);
    if (!verifiedSession) {
      clientWs.close(1008, 'Asystent Live WebSocket (/live) jest zablokowany fail-closed (brak uwierzytelnionej sesji operatora).');
      return;
    }

    let liveSession: LiveSession | null = null;
    let activeSlot: GeminiKeySlot | null = null;
    let isClosed = false;
    let isReconnecting = false;
    let trustedLiveContext: TrustedLiveContext | null = null;
    const triedSlotIndices = new Set<number>();
    const transcriptLog: Array<{ role: 'Twórca' | 'Asystent'; text: string }> = [];

    const sendJson = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === clientWs.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    const buildContextSummary = (): string => {
      const parts: string[] = [];
      if (trustedLiveContext) {
        parts.push(`${trustedLiveContext.runId}: ${trustedLiveContext.title}`);
      }
      if (transcriptLog.length > 0) {
        const recent = transcriptLog
          .slice(-4)
          .map((t) => `${t.role}: ${t.text}`)
          .join(' / ');
        parts.push(`Ostatni wątek rozmowy: ${recent}`);
      }
      return parts.join(' — ') || 'Konsultacja głosowa skryptu 9:16 (zweryfikowany kontekst serwerowy)';
    };

    const connectWithFailover = async (
      isFailover: boolean,
      switchedFromLabel?: string,
      switchReason?: string,
    ): Promise<void> => {
      if (!trustedLiveContext) {
        sendJson({
          type: 'error',
          code: 'TRUSTED_CONTEXT_UNAVAILABLE',
          error: 'Brak zweryfikowanego kontekstu serwerowego przed połączeniem z Gemini Live.',
        });
        return;
      }

      const ordered = getReadyGeminiKeyPool(triedSlotIndices, 'standard', 'gemini-3.8-live');
      if (ordered.length === 0) {
        const configuredNames = getGeminiKeyPool()
          .map((k) => k.envName)
          .join(', ');
        sendJson({
          type: 'error',
          error: `Wszystkie klucze Gemini API (${configuredNames || 'GEMINI_API_KEY'}) osiągnęły limit zapytań w sesji Live API.`,
          contextSummary: buildContextSummary(),
        });
        return;
      }

      let lastErr: unknown = null;
      let prevFailedLabel = switchedFromLabel;
      let prevReason = switchReason;

      for (const slot of iterateUntriedGeminiSlots(ordered, triedSlotIndices)) {
        if (isClosed) return;
        const ai = createClientForSlot(slot);

        try {
          const isContinuation = isFailover || Boolean(prevFailedLabel);
          await acquireSlotThrottle(slot.index, isContinuation ? 350 : 0);
          if (isClosed) return;
          const session = await ai.live.connect({
            model: 'gemini-3.8-live',
            config: {
              responseModalities: [Modality.AUDIO],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: 'Zephyr' },
                },
              },
              inputAudioTranscription: {},
              outputAudioTranscription: {},
              systemInstruction: buildTrustedLiveSystemInstruction({
                ctx: trustedLiveContext,
                transcriptLog,
                isFailoverContinuation: isContinuation,
              }),
            },
            callbacks: {
              onmessage: (message: LiveServerMessage) => {
                if (isClosed || liveSession !== session) return;
                const content = message.serverContent;
                if (content?.inputTranscription?.text) {
                  const text = content.inputTranscription.text;
                  transcriptLog.push({ role: 'Twórca', text });
                  sendJson({ type: 'inputTranscript', text });
                }
                if (content?.outputTranscription?.text) {
                  const text = content.outputTranscription.text;
                  transcriptLog.push({ role: 'Asystent', text });
                  sendJson({ type: 'outputTranscript', text });
                }
                for (const part of content?.modelTurn?.parts ?? []) {
                  if (part.inlineData?.data) {
                    sendJson({ type: 'audio', audio: part.inlineData.data });
                  }
                }
                if (content?.interrupted) {
                  sendJson({ type: 'interrupted' });
                }
              },
              onerror: (e) => {
                if (isClosed || liveSession !== session) return;
                const check = isQuotaOrAuthError(e);
                if (check.match && activeSlot && !isReconnecting) {
                  void handleRuntimeFailover(
                    activeSlot,
                    check.isAuth,
                    check.isQuota
                      ? 'Przekroczono limit zapytań (429 RESOURCE_EXHAUSTED)'
                      : 'Błąd autoryzacji klucza (403)',
                  );
                  return;
                }
                sendJson({
                  type: 'error',
                  error: e instanceof Error ? e.message : 'Błąd połączenia Gemini Live API.',
                  contextSummary: buildContextSummary(),
                });
              },
              onclose: (ev) => {
                if (isClosed || liveSession !== session || isReconnecting) return;
                const reasonText =
                  ev && typeof ev === 'object' && 'reason' in ev
                    ? String((ev as { reason?: unknown }).reason || '')
                    : '';
                const check = isQuotaOrAuthError(reasonText);
                if (check.match && activeSlot) {
                  void handleRuntimeFailover(
                    activeSlot,
                    check.isAuth,
                    check.isQuota
                      ? 'Limit zapytań w trakcie sesji Live (429)'
                      : 'Błąd autoryzacji sesji Live',
                  );
                  return;
                }
                sendJson({ type: 'closed' });
              },
            },
          });

          liveSession = session;
          activeSlot = slot;
          setPreferredKeySlot(slot.index);

          sendJson({ type: 'ready', activeKeyLabel: slot.label });
          if (isContinuation && prevFailedLabel) {
            sendJson({
              type: 'failover',
              notice: {
                switchedFromLabel: prevFailedLabel,
                activeKeyLabel: slot.label,
                reason: prevReason || 'Przełączenie po błędzie limitu',
                contextSummary: buildContextSummary(),
                switchedAt: new Date().toISOString(),
              },
            });
          }
          return;
        } catch (err) {
          lastErr = err;
          const check = isQuotaOrAuthError(err);
          if (check.match) {
            markKeyCooldown(slot.index, check.isAuth, check.raw, 'standard', 'gemini-3.8-live');
            const skippedSlotIndices = check.isQuota && !check.isAuth
              ? getGeminiQuotaGroupSlotIndices(slot.index)
              : [slot.index];
            for (const skippedSlotIndex of skippedSlotIndices) {
              triedSlotIndices.add(skippedSlotIndex);
            }
            if (!prevFailedLabel) {
              prevFailedLabel = slot.label;
              prevReason = check.isQuota
                ? 'Przekroczono limit zapytań (429 RESOURCE_EXHAUSTED)'
                : 'Błąd autoryzacji klucza (403)';
            }
            continue;
          }
          throw err;
        }
      }

      const formatted = formatGeminiError(lastErr);
      sendJson({
        type: 'error',
        error: formatted.message,
        contextSummary: buildContextSummary(),
      });
    };

    const handleRuntimeFailover = async (
      failedSlot: GeminiKeySlot,
      isAuth: boolean,
      reason: string,
    ) => {
      if (isClosed || isReconnecting) return;
      isReconnecting = true;
      try {
        markKeyCooldown(failedSlot.index, isAuth, reason, 'standard', 'gemini-3.8-live');
        const skippedSlotIndices = isAuth
          ? [failedSlot.index]
          : getGeminiQuotaGroupSlotIndices(failedSlot.index);
        for (const skippedSlotIndex of skippedSlotIndices) {
          triedSlotIndices.add(skippedSlotIndex);
        }
        try {
          liveSession?.close();
        } catch {
          // ignore close error on broken socket
        }
        liveSession = null;
        await connectWithFailover(true, failedSlot.label, reason);
      } finally {
        isReconnecting = false;
      }
    };

    clientWs.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as {
          type?: string;
          audio?: string;
          text?: string;
          runId?: string;
          studioData?: unknown;
        };

        if (msg.studioData !== undefined) {
          sendJson({
            type: 'error',
            code: 'UNTRUSTED_CLIENT_CONTEXT_REJECTED',
            error: 'Niezweryfikowane dane studioData z przeglądarki są odrzucane. Kontekst pochodzi wyłącznie z zaufanego rekordu serwerowego.',
          });
          return;
        }

        if (msg.type === 'start' && !liveSession && !isReconnecting) {
          const requestedRunId =
            typeof msg.runId === 'string' && msg.runId.trim()
              ? msg.runId.trim()
              : verifiedSession.runId;
          const verified = await loadAndVerifyTrustedLiveContext({
            runId: requestedRunId,
            authorizedOperatorId: verifiedSession.operatorId,
            fetchRunFn: fetchTrustedPipelineRunForLive,
          });
          if (!verified.ok) {
            sendJson({
              type: 'error',
              code: verified.code,
              error: verified.error,
            });
            clientWs.close(1008, verified.error);
            return;
          }
          trustedLiveContext = verified.context;
          triedSlotIndices.clear();
          await connectWithFailover(false);
          return;
        }

        if (msg.type === 'contextUpdate') {
          const requestedRunId =
            typeof msg.runId === 'string' && msg.runId.trim()
              ? msg.runId.trim()
              : verifiedSession.runId;
          const verified = await loadAndVerifyTrustedLiveContext({
            runId: requestedRunId,
            authorizedOperatorId: verifiedSession.operatorId,
            fetchRunFn: fetchTrustedPipelineRunForLive,
          });
          if (!verified.ok) {
            sendJson({
              type: 'error',
              code: verified.code,
              error: verified.error,
            });
            return;
          }
          trustedLiveContext = verified.context;
          const refreshedSummary = formatTrustedContextForLive(trustedLiveContext);
          if (liveSession && !isReconnecting && refreshedSummary) {
            liveSession.sendRealtimeInput({
              text: `[AKTUALIZACJA ZWERYFIKOWANEGO KONTEKSTU SERWEROWEGO — stosuj wyłącznie poniższe dane]\n${refreshedSummary}`,
            });
          }
          sendJson({ type: 'contextAck' });
          return;
        }

        if (msg.type === 'audio' && msg.audio && liveSession && !isReconnecting) {
          liveSession.sendRealtimeInput({
            audio: { data: msg.audio, mimeType: 'audio/pcm;rate=16000' },
          });
          return;
        }

        if (msg.type === 'text' && msg.text && liveSession && !isReconnecting) {
          transcriptLog.push({ role: 'Twórca', text: msg.text });
          liveSession.sendRealtimeInput({ text: msg.text });
        }
      } catch (err) {
        const formatted = formatGeminiError(err);
        sendJson({
          type: 'error',
          error: formatted.message,
          contextSummary: buildContextSummary(),
        });
      }
    });

    clientWs.on('close', () => {
      isClosed = true;
      try {
        liveSession?.close();
      } catch {
        // Ignore close cleanup errors
      }
      liveSession = null;
    });
  });

  const configuredShutdownGraceMs = Number(process.env.RENDER_SHUTDOWN_GRACE_MS);
  const shutdownGraceMs = Number.isFinite(configuredShutdownGraceMs) && configuredShutdownGraceMs >= 1_000
    ? Math.min(Math.trunc(configuredShutdownGraceMs), 270_000)
    : process.env.NODE_ENV === 'production'
    ? 240_000
    : 30_000;
  let shutdownStarted = false;
  let serverClosed = false;
  let shutdownExitStarted = false;
  let shutdownTimer: ReturnType<typeof setTimeout> | null = null;

  const maybeFinishShutdown = (): void => {
    if (
      !shutdownStarted ||
      !serverClosed ||
      renderDrainTracker.activeCount > 0 ||
      shutdownExitStarted
    ) {
      return;
    }
    shutdownExitStarted = true;
    if (shutdownTimer) clearTimeout(shutdownTimer);
    console.info('[Shutdown] Serwer HTTP jest zamknięty, a wszystkie rendery zakończone.');
    process.exit(0);
  };
  finishShutdownIfIdle = maybeFinishShutdown;

  const forceFinishShutdown = async (): Promise<void> => {
    if (shutdownExitStarted) return;
    // Prevent a just-finished render from exiting the process while forced
    // failure statuses are still being persisted below.
    shutdownExitStarted = true;
    const interruptedJobIds = renderDrainTracker.listActiveJobIds();
    const interruptedAt = new Date().toISOString();
    const errorMessage =
      'Render przerwany: przekroczono czas wygaszania procesu podczas wdrożenia.';

    for (const jobId of interruptedJobIds) {
      try {
        writeRenderJobStatus(jobId, {
          status: 'failed',
          error: errorMessage,
          updatedAt: interruptedAt,
        });
      } catch (statusError) {
        console.error(`[Shutdown] Nie zapisano statusu przerwanego renderu ${jobId}:`, statusError);
      }
    }

    await Promise.race([
      Promise.allSettled(
        interruptedJobIds.map(async (id) => await persistShortJob({
          id,
          status: 'failed',
          error: errorMessage,
        })),
      ),
      new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
    ]);

    for (const client of wss.clients) client.terminate();
    server.closeAllConnections?.();
    console.error(
      `[Shutdown] Wymuszone zamknięcie po ${shutdownGraceMs} ms; oznaczono jako failed: ${interruptedJobIds.length} renderów.`,
    );
    process.exit(0);
  };

  const beginGracefulShutdown = (signal: 'SIGTERM' | 'SIGINT'): void => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    const activeJobIds = renderDrainTracker.beginShutdown();
    console.warn(
      `[Shutdown] Otrzymano ${signal}. Odrzucam nowe rendery; aktywne zadania: ${activeJobIds.length}. Limit wygaszania: ${shutdownGraceMs} ms.`,
    );

    for (const client of wss.clients) client.close(1001, 'Serwer jest restartowany po wdrożeniu.');
    wss.close();
    server.close(() => {
      serverClosed = true;
      maybeFinishShutdown();
    });
    server.closeIdleConnections?.();
    shutdownTimer = setTimeout(() => {
      void forceFinishShutdown();
    }, shutdownGraceMs);
    maybeFinishShutdown();
  };

  process.once('SIGTERM', () => beginGracefulShutdown('SIGTERM'));
  process.once('SIGINT', () => beginGracefulShutdown('SIGINT'));

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Bankier Flow Studio listening on http://0.0.0.0:${PORT}`);
    logGeminiKeyPoolStartupSummary();
  });
}

bootstrap();
