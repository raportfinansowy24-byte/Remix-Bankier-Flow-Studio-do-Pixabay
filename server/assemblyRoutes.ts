import type { Express } from 'express';
import type {
  CanonicalHookFormula,
  CanonicalVideoFormat,
  FinancialCalculation,
  GeneratedScript,
  HookFormula,
  MatchedOfferResult,
  NewsFactItem,
  OfferDecisionSnapshot,
  OfferRelevanceAssessment,
  StructuredOfferSnapshot,
  VideoFormat,
} from '../src/types.ts';
import {
  buildChannelComplianceMeta,
  resolveM2mOfferLink,
  sanitizePinnedCommentUrls,
} from './exportHygiene.ts';
import {
  asyncHandler,
  createAssemblyFileHandler,
  createAssemblyJobHandler,
  createAssemblySocialMetaHandler,
  requireAssemblyExportKey,
  requireAssemblyExportOrOperator,
  validateStrictJobId,
} from './operatorAuth.ts';
import type { RenderDrainTracker } from './renderDrain.ts';
import {
  isValidOfferLinkRecord,
  readOfferLinkForJob,
  saveOfferLinkForJob,
} from './rssOfferLinker.ts';
import {
  fetchShortJobSocialMetaFromSupabase,
  persistShortJob,
  updateShortMetadataInSupabase,
} from './supabase.ts';
import {
  inspectAssemblyJob,
  readPublisherMeta,
  readRenderJobStatus,
  reconcileOrphanedRenderStatuses,
  renderFinalShortVideo,
  resolveExistingJobDir,
  resolveJobExportFilePath,
  savePublisherMeta,
  writeRenderJobStatus,
  type PublisherContextMeta,
  type RenderClipSpec,
} from './videoAssembly.ts';

export interface AssemblyRoutesDeps {
  renderDrainTracker: RenderDrainTracker;
  /** Late-bound shutdown hook (assigned during server shutdown wiring). */
  onRenderSettled: () => void;
}

/**
 * Assembly/render routes extracted from server.ts bootstrap (behaviour-preserving).
 * The render drain tracker and the shutdown-settled hook stay owned by server.ts
 * bootstrap and are passed in as dependencies.
 */
export function registerAssemblyRoutes(app: Express, deps: AssemblyRoutesDeps): void {
  const { renderDrainTracker } = deps;
  const finishShutdownIfIdle = deps.onRenderSettled;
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

app.post('/api/assembly/job/:jobId/drive-link', asyncHandler(async (req, res) => {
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
}));
}
