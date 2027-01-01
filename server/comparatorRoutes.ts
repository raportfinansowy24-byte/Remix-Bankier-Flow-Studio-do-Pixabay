import type { Express } from 'express';
import { getComparatorContext, getComparatorStatus } from './comparator.ts';

/**
 * Comparator routes extracted from server.ts bootstrap (behaviour-preserving).
 */
export function registerComparatorRoutes(app: Express): void {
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
}
