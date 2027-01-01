import type { Express } from 'express';
import type {
  CtaDecisionMode,
  NewsFactItem,
  OfferCategory,
  OfferIntegrationMode,
  StructuredOfferSnapshot,
} from '../src/types.ts';
import {
  addOrUpdateCustomOffer,
  deleteCustomOffer,
  ensureInitialOfferSync,
  getCtaConversionReport,
  getOfferCatalog,
  recordAffiliateLinkEvent,
  syncOffersFromPortal,
  toggleOfferEnabled,
} from './offers.ts';
import {
  clearUnifiedCatalogCache,
  getUnifiedOfferCatalog,
  resolveOfferDecisionSnapshot,
} from './offerDecision.ts';
import {
  deleteHandyOffer,
  importPortalOffersToHandy,
  loadHandyOffersCatalog,
  parseHandyOfferFromText,
  selectRelevantHandyOffers,
  toggleHandyOfferField,
  upsertHandyOffer,
} from './handyOffers.ts';
import {
  checkStructuredOfferFreshness,
  revalidateOfferBeforeApproval,
  toStructuredOfferSnapshot,
} from './freshnessGuard.ts';
import { isValidHttpSourceUrl } from './editorialFacts.ts';
import {
  buildStructuredOfferCatalogItems,
  linkRssFactsToOfferCatalog,
  PARTNER_CATALOG_DOMAIN,
} from './rssOfferLinker.ts';
import { isEditorialCommercialV2Enabled } from './gemini.ts';
import { asyncHandler, validateStrictJobId } from './operatorAuth.ts';

/**
 * Offer routes extracted from server.ts bootstrap (behaviour-preserving).
 * Registration order is unchanged: handy-offers first, then offers.
 */
export function registerOffersRoutes(app: Express): void {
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

  app.get('/api/offers', asyncHandler(async (_req, res) => {
    const catalog = await ensureInitialOfferSync();
    res.json(catalog);
  }));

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

  app.post('/api/offers/match-preview', asyncHandler(async (req, res) => {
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
  }));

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

  app.get('/api/offers/unified-catalog', asyncHandler(async (req, res) => {
    const force = req.query.refresh === '1';
    res.json(await getUnifiedOfferCatalog(force, { persistDiskCache: force }));
  }));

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

}
