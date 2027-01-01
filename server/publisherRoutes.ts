import type { Express, Request, RequestHandler } from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import type { RssOfferLinkRecord } from '../src/types.ts';
import {
  buildChannelComplianceMeta,
  resolveM2mOfferLink,
  sanitizePinnedCommentUrls,
} from './exportHygiene.ts';
import {
  isValidOfferLinkRecord,
  readOfferLinkForJob,
} from './rssOfferLinker.ts';
import {
  listCompletedShortsFromSupabase,
  updateShortMetadataInSupabase,
} from './supabase.ts';
import { asyncHandler } from './operatorAuth.ts';
import {
  inspectAssemblyJob,
  listDiskShortsForPublisher,
  readPublisherMeta,
  resolveExistingJobDir,
  resolveJobFilePath,
  savePublisherMeta,
  type PublisherContextMeta,
} from './videoAssembly.ts';
import { resolveServerPort } from './serverPort.ts';

/**
 * Publisher API routes extracted from server.ts bootstrap (behaviour-preserving).
 * Port fallback for resolvePublicBaseUrl uses resolveServerPort() when no
 * Host header is present (same resolution as the HTTP listener).
 */
export function registerPublisherRoutes(app: Express): void {
const requirePublisherApiKey: RequestHandler = (req, res, next) => {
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

const resolvePublicBaseUrl = (req: Request): string => {
  const configuredUrl = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (/^https?:\/\//i.test(configuredUrl)) {
    return configuredUrl;
  }
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const proto = forwardedProto === 'https' ? 'https' : req.protocol || 'http';
  const host = req.get('host') || `localhost:${resolveServerPort()}`;
  return `${proto}://${host}`;
};

app.get('/api/publisher/status', asyncHandler(async (_req, res) => {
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
}));

app.get('/api/publisher/shorts', requirePublisherApiKey, asyncHandler(async (req, res) => {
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
}));

app.get(
  '/api/publisher/shorts/:jobId/download',
  requirePublisherApiKey,
  asyncHandler(async (req, res) => {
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
  }),
);

app.post(
  '/api/publisher/shorts/:jobId/ack',
  requirePublisherApiKey,
  asyncHandler(async (req, res) => {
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
  }),
);
}
