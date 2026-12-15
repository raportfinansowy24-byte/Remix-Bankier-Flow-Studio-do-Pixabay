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
  type ScriptGenerationRequest,
} from './src/types.ts';
import {
  enrichNewsItem,
  extractArticleFacts,
  fetchAiCuratedViralNews,
  isPlaceholderSummaryText,
  rankNewsByOfferFit,
  searchBankierNewsWithGemini,
} from './server/bankier.ts';
import {
  acquireSlotThrottle,
  createClientForSlot,
  formatGeminiError,
  getGeminiKeyPool,
  getGeminiQuotaStatus,
  getOrderedKeyPool,
  isQuotaOrAuthError,
  logGeminiKeyPoolStartupSummary,
  markKeyCooldown,
  setPreferredKeySlot,
  transformNewsToScript,
  type GeminiKeySlot,
} from './server/gemini.ts';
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
  getUnifiedOfferCatalog,
  resolveOfferDecisionSnapshot,
} from './server/offerDecision.ts';
import { discoverMediaAssets, proxyMediaAsset } from './server/media.ts';
import { getComparatorContext, getComparatorStatus } from './server/comparator.ts';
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
  renderFinalShortVideo,
  resolveExistingJobDir,
  resolveJobFilePath,
  savePublisherMeta,
  writeRenderJobStatus,
  type PublisherContextMeta,
  type RenderClipSpec,
} from './server/videoAssembly.ts';
import {
  createManusTask,
  getManusTask,
  isManusConfigured,
  sendManusMessage,
} from './server/manus.ts';
import {
  getSupabaseStatus,
  listCompletedShortsFromSupabase,
  persistPipelineRun,
  persistShortJob,
  updateShortMetadataInSupabase,
} from './server/supabase.ts';
import type {
  CanonicalHookFormula,
  CanonicalVideoFormat,
  CtaDecisionMode,
  GeminiTtsVoice,
  GeneratedScript,
  HookFormula,
  OfferDecisionSnapshot,
  OfferIntegrationMode,
  StockSceneRole,
  VideoFormat,
} from './src/types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);

async function bootstrap() {
  const app = express();
  app.use(express.json({ limit: '5mb' }));

  startPeriodicOfferSync();

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'bankier-flow-studio' });
  });

  app.get('/api/supabase/status', async (_req, res) => {
    res.json(await getSupabaseStatus());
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

  app.get('/api/offers', async (_req, res) => {
    const catalog = await ensureInitialOfferSync();
    res.json(catalog);
  });

  app.post('/api/offers/sync', async (_req, res) => {
    try {
      const catalog = await syncOffersFromPortal();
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
      };
      const resolved = await resolveOfferDecisionSnapshot({
        articleTitle: String(body.articleTitle || ''),
        articleSummary: String(body.articleSummary || ''),
        articleCategory: body.articleCategory ? String(body.articleCategory) : undefined,
        offerMode: body.offerMode,
        ctaModeOverride: body.ctaModeOverride,
        lockedOfferId: body.lockedOfferId ? String(body.lockedOfferId) : undefined,
        lockedCategoryId: body.lockedCategoryId ? String(body.lockedCategoryId) : undefined,
        forceRefreshCatalog: Boolean(body.forceRefreshCatalog),
      });
      res.json({
        snapshot: resolved.snapshot,
        candidates: resolved.candidates,
        sourceVersion: resolved.catalog.sourceVersion,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Błąd rozwiązywania snapshotu CTA.';
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/offers/unified-catalog', async (req, res) => {
    const force = req.query.refresh === '1';
    res.json(await getUnifiedOfferCatalog(force));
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
            'Ten artykuł nie udostępnił treści ani liczb automatycznie (ochrona źródła lub limit wyszukiwania). Uzupełnij kluczowe liczby w zakładce „Własny tekst” lub wybierz temat z pobranym leadem.',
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
        useSearchGrounding: body.useSearchGrounding ?? true,
        selectedAssets: Array.isArray(body.selectedAssets) ? body.selectedAssets : [],
        ...(systemPromptDirective ? { systemPromptDirective } : {}),
      });

      const snapshot = result.offerDecisionSnapshot;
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
        clips?: Array<{
          clipIndex: number;
          text: string;
          role?: StockSceneRole;
          onScreenText?: string;
          targetDurationSec?: number;
          sourceLabel?: string;
        }>;
      };

      const validRoles = new Set<StockSceneRole>([
        'hook',
        'fact',
        'proof',
        'context',
        'payoff_cta',
      ]);

      const clips = Array.isArray(body.clips)
        ? body.clips
            .filter(
              (c): c is {
                clipIndex: number;
                text: string;
                role?: StockSceneRole;
                onScreenText?: string;
                targetDurationSec?: number;
                sourceLabel?: string;
              } =>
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
    try {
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

      if (!body.jobId) {
        res.status(400).json({ error: 'Brak identyfikatora sesji montażu (jobId).' });
        return;
      }

      const clips = Array.isArray(body.clips) ? body.clips : [];
      if (clips.length === 0) {
        res.status(400).json({ error: 'Dodaj co najmniej jedną scenę wideo lub grafikę 9:16.' });
        return;
      }

      const existingStatus = readRenderJobStatus(body.jobId);
      if (existingStatus?.status === 'queued' || existingStatus?.status === 'running') {
        res.status(202).json({
          jobId: body.jobId,
          renderStatus: existingStatus.status,
          message: 'Montaż jest już uruchomiony. Aplikacja sprawdza status w tle.',
        });
        return;
      }

      const pubCtx = body.publisherContext;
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
            ...(pubCtx.pinnedComment ? { pinnedComment: String(pubCtx.pinnedComment).slice(0, 1000) } : {}),
            ...(pubCtx.offerUrl ? { offerUrl: String(pubCtx.offerUrl).slice(0, 500) } : {}),
            ...(pubCtx.ctaMode ? { ctaMode: String(pubCtx.ctaMode).slice(0, 64) } : {}),
          },
          true,
        );
      }

      const sharedShortMetadata: Record<string, unknown> = {
        ...(body.offerDecisionSnapshot ? { offerDecisionSnapshot: body.offerDecisionSnapshot } : {}),
        ...(pubCtx ? { publisherContext: pubCtx } : {}),
      };

      writeRenderJobStatus(body.jobId, {
        status: 'queued',
        updatedAt: new Date().toISOString(),
      });
      void persistShortJob({
        id: body.jobId,
        status: 'queued',
        title: pubCtx?.title || pubCtx?.scriptTitle,
        articleTitle: pubCtx?.articleTitle,
        articleUrl: pubCtx?.articleUrl,
        ...(Object.keys(sharedShortMetadata).length > 0 ? { shortMetadata: sharedShortMetadata } : {}),
      })
        .catch((error) => console.warn('[Supabase] Nie zapisano kolejki renderowania:', error));

      void (async () => {
        writeRenderJobStatus(body.jobId!, {
          status: 'running',
          updatedAt: new Date().toISOString(),
        });
        void persistShortJob({
          id: body.jobId!,
          status: 'processing',
          title: pubCtx?.title || pubCtx?.scriptTitle,
          articleTitle: pubCtx?.articleTitle,
          articleUrl: pubCtx?.articleUrl,
          ...(Object.keys(sharedShortMetadata).length > 0 ? { shortMetadata: sharedShortMetadata } : {}),
        })
          .catch((error) => console.warn('[Supabase] Nie zapisano statusu renderowania:', error));
        try {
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
          });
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
          void persistShortJob({
            id: body.jobId!,
            status: 'completed',
            title: pubCtx?.title || pubCtx?.scriptTitle,
            articleTitle: pubCtx?.articleTitle,
            articleUrl: pubCtx?.articleUrl,
            outputUrl: resolvedOutputUrl,
            outputFilename: typeof assembledRecord.filename === 'string' ? assembledRecord.filename : undefined,
            durationSeconds: resolvedDurationSeconds,
            fileSizeBytes: typeof assembledRecord.fileSizeBytes === 'number' ? assembledRecord.fileSizeBytes : undefined,
            ...(Object.keys(sharedShortMetadata).length > 0 ? { shortMetadata: sharedShortMetadata } : {}),
          }).catch((error) => console.warn('[Supabase] Nie zapisano zakończenia renderowania:', error));
          return result;
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Nieznany błąd montażu 9:16.';
          writeRenderJobStatus(body.jobId!, {
            status: 'failed',
            error: msg,
            updatedAt: new Date().toISOString(),
          });
          void persistShortJob({
            id: body.jobId!,
            status: 'failed',
            title: pubCtx?.title || pubCtx?.scriptTitle,
            articleTitle: pubCtx?.articleTitle,
            articleUrl: pubCtx?.articleUrl,
            error: msg,
          })
            .catch((error) => console.warn('[Supabase] Nie zapisano błędu renderowania:', error));
        }
      })();

      res.status(202).json({
        jobId: body.jobId,
        renderStatus: 'queued',
        message: 'Montaż został uruchomiony. Możesz czekać na wynik — nie ma limitu 225 sekund.',
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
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

  app.get('/api/assembly/job/:jobId', async (req, res) => {
    try {
      const status = await inspectAssemblyJob(req.params.jobId);
      res.json(status);
    } catch (err) {
      res.status(500).json({
        error:
          err instanceof Error
            ? err.message
            : 'Nie udało się sprawdzić statusu plików montażu.',
      });
    }
  });

  app.get('/api/assembly/files/:jobId/:filename', (req, res) => {
    const filePath = resolveJobFilePath(req.params.jobId, req.params.filename);
    if (!filePath) {
      res.status(404).json({ error: 'Plik sesji montażu nie został znaleziony lub wygasł.' });
      return;
    }
    if (req.query.download === '1') {
      res.download(filePath, path.basename(filePath));
      return;
    }
    res.sendFile(filePath);
  });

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
        ctaMode: string | null;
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
          pinnedComment:
            typeof pubCtx.pinnedComment === 'string' ? pubCtx.pinnedComment : null,
          offerUrl: typeof pubCtx.offerUrl === 'string' ? pubCtx.offerUrl : null,
          ctaMode: typeof pubCtx.ctaMode === 'string' ? pubCtx.ctaMode : null,
        },
      });
    }

    for (const disk of diskShorts) {
      const prev = byId.get(disk.jobId);
      const m = disk.meta;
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
          pinnedComment: m?.pinnedComment || prev?.metadata.pinnedComment || null,
          offerUrl: m?.offerUrl || prev?.metadata.offerUrl || null,
          ctaMode: m?.ctaMode || prev?.metadata.ctaMode || null,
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
        const message =
          errObj?.type === 'entity.too.large'
            ? 'Przesłane dane przekraczają dopuszczalny rozmiar żądania (5 MB).'
            : errObj?.type === 'entity.parse.failed'
            ? 'Przesłano nieprawidłowy format JSON w żądaniu API.'
            : err instanceof Error && err.message
            ? err.message
            : 'Wewnętrzny błąd serwera API.';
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

  // WebSocket bridge for Gemini 3.8 Live API voice conversations
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://localhost');
      if (reqUrl.pathname === '/live') {
        wss.handleUpgrade(req, socket, head, (ws) => {
          wss.emit('connection', ws, req);
        });
      }
    } catch {
      socket.destroy();
    }
  });

  wss.on('connection', (clientWs: WebSocket) => {
    type LiveSession = Awaited<ReturnType<ReturnType<typeof createClientForSlot>['live']['connect']>>;
    let liveSession: LiveSession | null = null;
    let activeSlot: GeminiKeySlot | null = null;
    let isClosed = false;
    let isReconnecting = false;
    let baseStudioContext = '';
    const triedSlotIndices = new Set<number>();
    const transcriptLog: Array<{ role: 'Twórca' | 'Asystent'; text: string }> = [];

    const sendJson = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === clientWs.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    const buildContextSummary = (): string => {
      const parts: string[] = [];
      if (baseStudioContext.trim()) {
        const firstLines = baseStudioContext
          .trim()
          .split('\n')
          .slice(0, 3)
          .join(' | ');
        parts.push(firstLines);
      }
      if (transcriptLog.length > 0) {
        const recent = transcriptLog
          .slice(-4)
          .map((t) => `${t.role}: ${t.text}`)
          .join(' / ');
        parts.push(`Ostatni wątek rozmowy: ${recent}`);
      }
      return parts.join(' — ') || 'Konsultacja głosowa skryptu 9:16 (Pixabay & Pexels)';
    };

    const buildSystemInstruction = (isFailoverContinuation: boolean): string => {
      const studioSection = baseStudioContext.trim()
        ? `\n\nAKTUALNY KONTEKST W STUDIO:\n${baseStudioContext.trim()}`
        : '';
      const historySection =
        isFailoverContinuation && transcriptLog.length > 0
          ? `\n\nKONTYNUACJA PO PRZEŁĄCZENIU KLUCZA API — DOTYCHCZASOWA ROZMOWA:\n${transcriptLog
              .slice(-12)
              .map((t) => `- ${t.role}: ${t.text}`)
              .join('\n')}\nZacznij od krótkiego potwierdzenia po polsku, nad czym pracowaliśmy i płynnie kontynuuj bez powtarzania wszystkiego od zera.`
          : '';

      return `Jesteś polskim producentem i strategiem viralowych Shortów finansowych dla portalu raport-finansowy24.pl.
Rozmawiasz głosowo na żywo z twórcą, pomagając mu dopracować ~22-sekundowy skrypt 9:16 złożony z 4 do 8 dynamicznych scen na pionowych klipach stockowych Full HD z Pixabay i Pexels.
Zawsze odpowiadaj zwięźle, konkretnie, po polsku. Pilnuj mocnego hooka w 1. scenie, konkretnych liczb z Bankier.pl oraz tego, by oferta partnerska z toomasz-money.oferty-kredytowe.pl pojawiała się naturalnie dopiero w ostatniej scenie CTA na raport-finansowy24.pl (bez zabijania retencji w pierwszych sekundach).${studioSection}${historySection}`;
    };

    const connectWithFailover = async (
      isFailover: boolean,
      switchedFromLabel?: string,
      switchReason?: string,
    ): Promise<void> => {
      const ordered = getOrderedKeyPool(triedSlotIndices, 'standard', 'gemini-3.8-live');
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

      for (const slot of ordered) {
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
              systemInstruction: buildSystemInstruction(isContinuation),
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
            triedSlotIndices.add(slot.index);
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
        triedSlotIndices.add(failedSlot.index);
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
          context?: string;
        };

        if (msg.type === 'start' && !liveSession && !isReconnecting) {
          baseStudioContext = msg.context || '';
          triedSlotIndices.clear();
          await connectWithFailover(false);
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

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Bankier Flow Studio listening on http://0.0.0.0:${PORT}`);
    logGeminiKeyPoolStartupSummary();
  });
}

bootstrap();
