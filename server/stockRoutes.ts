import type { Express } from 'express';
import type { GeneratedScript } from '../src/types.ts';
import {
  autoMatchAndDownloadStockForScript,
  createStockBundleZip,
  isStrictFullHdPortrait,
  MIN_STOCK_PORTRAIT_HEIGHT,
  MIN_STOCK_PORTRAIT_WIDTH,
  MissingStockKeysError,
  StockQualityValidationError,
} from './stockVideo.ts';

/**
 * Stock routes extracted from server.ts bootstrap (behaviour-preserving).
 */
export function registerStockRoutes(app: Express): void {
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
}
