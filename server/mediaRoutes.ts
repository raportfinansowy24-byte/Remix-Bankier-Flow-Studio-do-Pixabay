import type { Express } from 'express';
import { discoverMediaAssets, proxyMediaAsset } from './media.ts';

/**
 * Media routes extracted from server.ts bootstrap (behaviour-preserving).
 */
export function registerMediaRoutes(app: Express): void {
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
}
