import type { Express } from 'express';
import { getSupabaseStatus } from './supabase.ts';
import { getLiveWsAvailability } from './liveSecurity.ts';
import { asyncHandler } from './operatorAuth.ts';
import {
  createManusTask,
  getManusTask,
  isManusConfigured,
  sendManusMessage,
} from './manus.ts';

/**
 * Integration-status routes extracted from server.ts bootstrap (behaviour-preserving).
 */
export function registerIntegrationRoutes(app: Express): void {
  app.get('/api/supabase/status', asyncHandler(async (_req, res) => {
    res.json(await getSupabaseStatus());
  }));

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
}
