import type { Express } from 'express';
import {
  GeminiDiagnosticConflictError,
  GeminiDiagnosticValidationError,
  getGeminiDiagnosticsHistory,
  getGeminiDiagnosticsSnapshot,
  runGeminiDiagnosticsProbe,
} from './geminiDiagnostics.ts';
import { getGeminiQuotaStatus } from './gemini.ts';

/**
 * Quota-status routes extracted from server.ts bootstrap (behaviour-preserving).
 */
export function registerQuotaRoutes(app: Express): void {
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
}
