import type { Express } from 'express';
import type {
  GeneratedScript,
  NewsItem,
  RssOfferLinkRecord,
  ScriptGenerationRequest,
} from '../src/types.ts';
import {
  enrichNewsItem,
  extractArticleFacts,
  isPlaceholderSummaryText,
} from './bankier.ts';
import { formatGeminiError, isEditorialCommercialV2Enabled, transformNewsToScript } from './gemini.ts';
import { getComparatorContext } from './comparator.ts';
import {
  getUnifiedOfferCatalog,
  resolveOfferSelectionForGeneration,
} from './offerDecision.ts';
import { loadHandyOffersCatalog } from './handyOffers.ts';
import { isValidHttpSourceUrl } from './editorialFacts.ts';
import { extractCanonicalNumericTokens } from '../src/utils/numericClaims.ts';
import {
  assignTopicTagFromEditorialFacts,
  buildOfferLinkRecordFromResolution,
  saveOfferLinkForJob,
} from './rssOfferLinker.ts';
import { persistPipelineRun } from './supabase.ts';
import { recordAffiliateLinkEvent } from './offers.ts';
import { validateStrictJobId } from './operatorAuth.ts';

/**
 * Script-generation route extracted from server.ts bootstrap (behaviour-preserving).
 */
export function registerGenerationRoutes(app: Express): void {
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

      const effectiveOfferMode = body.offerMode ?? 'bridge_and_comment';
      const rawRequestedOfferId = body.offerId ?? body.lockedOfferId;
      const requestedOfferId =
        typeof rawRequestedOfferId === 'string' ? rawRequestedOfferId.trim() : '';
      const requestedSource =
        body.offerSelectionSource === 'manual' ? 'manual' : 'auto_top_match';

      const catalog = await getUnifiedOfferCatalog(false);
      const rawHandyList = Array.isArray(body.handyOffersContext)
        ? body.handyOffersContext
        : loadHandyOffersCatalog().offers;
      const activeHandyOffers = rawHandyList.filter((o) => o && o.enabled !== false);

      const offerSelection = resolveOfferSelectionForGeneration({
        articleTitle: body.articleTitle.trim(),
        articleSummary: effectiveText,
        articleCategory: body.articleCategory,
        offerMode: effectiveOfferMode,
        ctaModeOverride: body.ctaModeOverride,
        requestedOfferId: requestedOfferId || undefined,
        requestedSource,
        catalog,
        handyOffers: activeHandyOffers,
      });

      if (!offerSelection.ok) {
        console.warn('[Offer Selection] Zablokowano generowanie — no_matching_offer:', {
          articleTitle: body.articleTitle.trim(),
          requestedOfferId: requestedOfferId || null,
          reason: offerSelection.message,
        });
        res.status(422).json({
          error:
            offerSelection.message ||
            'Brak aktywnej pasującej oferty dla tego tematu (no_matching_offer).',
          code: 'no_matching_offer',
          offerId: null,
          source: null,
        });
        return;
      }

      console.info('[Offer Selection]', {
        offerId: offerSelection.offerId,
        source: offerSelection.source,
        articleTitle: body.articleTitle.trim(),
      });

      const scopedHandyOffers = offerSelection.offerId
        ? activeHandyOffers.filter((o) => o.id === offerSelection.offerId)
        : [];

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
        offerMode: effectiveOfferMode,
        offerId: offerSelection.offerId ?? undefined,
        lockedOfferId: offerSelection.offerId ?? undefined,
        offerSelectionSource: offerSelection.source ?? undefined,
        lockedCategoryId: body.lockedCategoryId,
        ctaModeOverride: body.ctaModeOverride,
        offerDecisionSnapshot: body.offerDecisionSnapshot,
        newsFacts: body.newsFacts,
        structuredOffer: body.structuredOffer,
        offerRelevance: body.offerRelevance,
        calculation: body.calculation,
        allowConditionalOffer60To79: Boolean(body.allowConditionalOffer60To79),
        ...(scopedHandyOffers.length > 0 ? { handyOffersContext: scopedHandyOffers } : {}),
        selectedAssets: Array.isArray(body.selectedAssets) ? body.selectedAssets : [],
        ...(systemPromptDirective ? { systemPromptDirective } : {}),
      });

      const snapshot = result.offerDecisionSnapshot;
      const bodyJobId = (body as { jobId?: string }).jobId;
      const validScriptJobId = bodyJobId ? validateStrictJobId(bodyJobId) : null;
      let offerLinkRecord: RssOfferLinkRecord | undefined;
      if (snapshot) {
        try {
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
        offerId: result.offerId ?? offerSelection.offerId ?? null,
        source: result.offerSelectionSource ?? offerSelection.source ?? null,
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
}
