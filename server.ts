import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import {
  logGeminiKeyPoolStartupSummary,
} from './server/gemini.ts';
import {
  startPeriodicOfferSync,
} from './server/offers.ts';
import { registerMediaRoutes } from './server/mediaRoutes.ts';
import { registerIntegrationRoutes } from './server/integrationRoutes.ts';
import { registerStockRoutes } from './server/stockRoutes.ts';
import { registerGenerationRoutes } from './server/generationRoutes.ts';
import { registerTtsRoutes } from './server/ttsRoutes.ts';
import { registerNotebookRoutes } from './server/notebookRoutes.ts';
import { registerPublisherRoutes } from './server/publisherRoutes.ts';
import { registerAssemblyRoutes } from './server/assemblyRoutes.ts';
import { registerQuotaRoutes } from './server/quotaRoutes.ts';
import { registerComparatorRoutes } from './server/comparatorRoutes.ts';
import { registerNewsRoutes } from './server/newsRoutes.ts';
import { registerOffersRoutes } from './server/offersRoutes.ts';
import {
  reconcileOrphanedRenderStatuses,
  startPeriodicAssemblyCleanup,
  writeRenderJobStatus,
} from './server/videoAssembly.ts';
import { createRenderDrainTracker } from './server/renderDrain.ts';
import { attachLiveBridge } from './server/liveWs.ts';
import {
  persistShortJob,
} from './server/supabase.ts';
import {
  createApiAuthGate,
  createOperatorAuthRouter,
} from './server/operatorAuth.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
function resolveServerPort(): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--port' && args[i + 1]) {
      const parsed = Number(args[i + 1]);
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        return parsed;
      }
    } else if (arg.startsWith('--port=')) {
      const parsed = Number(arg.slice('--port='.length));
      if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
        return parsed;
      }
    }
  }

  const envPort = process.env.PORT?.trim();
  const nginxPort = process.env.NGINX_PORT?.trim();
  if (envPort && (!nginxPort || envPort !== nginxPort)) {
    const parsed = Number(envPort);
    if (Number.isInteger(parsed) && parsed > 0 && parsed <= 65535) {
      return parsed;
    }
  }

  const defaultPort = Number(process.env.DEFAULT_APP_PORT || 3000);
  return Number.isInteger(defaultPort) && defaultPort > 0 && defaultPort <= 65535
    ? defaultPort
    : 3000;
}

const PORT = resolveServerPort();

async function bootstrap() {
  const renderDrainTracker = createRenderDrainTracker();
  let finishShutdownIfIdle = () => {};
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '5mb' }));

  const orphanedStats = reconcileOrphanedRenderStatuses();
  if (orphanedStats.reconciledJobs > 0) {
    console.info(
      `[Render Recovery] Odblokowano osierocone zadania po restarcie: ${orphanedStats.jobIds.join(', ')} (usunięto plików pośrednich: ${orphanedStats.removedIntermediates}).`,
    );
  }
  startPeriodicOfferSync();
  startPeriodicAssemblyCleanup();

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'bankier-flow-studio' });
  });

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'bankier-flow-studio' });
  });

  app.use('/api', (_req, res, next) => {
    if (!renderDrainTracker.isShuttingDown) {
      next();
      return;
    }
    res.setHeader('Connection', 'close');
    res.setHeader('Retry-After', '60');
    res.status(503).json({
      error: 'Serwer przygotowuje się do wdrożenia. Spróbuj ponownie za chwilę.',
    });
  });
  app.use('/api/auth', createOperatorAuthRouter());
  app.use('/api', createApiAuthGate());

  registerIntegrationRoutes(app);
  registerQuotaRoutes(app);

  registerComparatorRoutes(app);

  registerNewsRoutes(app);

  registerOffersRoutes(app);

  registerMediaRoutes(app);
  registerGenerationRoutes(app);

  registerTtsRoutes(app);

  registerStockRoutes(app);
  registerAssemblyRoutes(app, {
    renderDrainTracker,
    onRenderSettled: () => finishShutdownIfIdle(),
  });

  registerPublisherRoutes(app);

  registerNotebookRoutes(app);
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
        const rawMessage = err instanceof Error ? err.message : '';
        const leaksPath = /(?:^|[\s:'"])(?:\/[a-zA-Z0-9._-]+){2,}|[A-Za-z]:\\/.test(rawMessage);
        const message =
          errObj?.type === 'entity.too.large'
            ? 'Przesłane dane przekraczają dopuszczalny rozmiar żądania (5 MB).'
            : errObj?.type === 'entity.parse.failed'
            ? 'Przesłano nieprawidłowy format JSON w żądaniu API.'
            : status >= 500 || leaksPath
            ? 'Wewnętrzny błąd serwera API.'
            : rawMessage || 'Nie udało się obsłużyć żądania API.';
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

  const wss = attachLiveBridge(server);

  const configuredShutdownGraceMs = Number(process.env.RENDER_SHUTDOWN_GRACE_MS);
  const shutdownGraceMs = Number.isFinite(configuredShutdownGraceMs) && configuredShutdownGraceMs >= 1_000
    ? Math.min(Math.trunc(configuredShutdownGraceMs), 270_000)
    : process.env.NODE_ENV === 'production'
    ? 240_000
    : 30_000;
  let shutdownStarted = false;
  let serverClosed = false;
  let shutdownExitStarted = false;
  let shutdownTimer: ReturnType<typeof setTimeout> | null = null;

  const maybeFinishShutdown = (): void => {
    if (
      !shutdownStarted ||
      !serverClosed ||
      renderDrainTracker.activeCount > 0 ||
      shutdownExitStarted
    ) {
      return;
    }
    shutdownExitStarted = true;
    if (shutdownTimer) clearTimeout(shutdownTimer);
    console.info('[Shutdown] Serwer HTTP jest zamknięty, a wszystkie rendery zakończone.');
    process.exit(0);
  };
  finishShutdownIfIdle = maybeFinishShutdown;

  const forceFinishShutdown = async (): Promise<void> => {
    if (shutdownExitStarted) return;
    // Prevent a just-finished render from exiting the process while forced
    // failure statuses are still being persisted below.
    shutdownExitStarted = true;
    const interruptedJobIds = renderDrainTracker.listActiveJobIds();
    const interruptedAt = new Date().toISOString();
    const errorMessage =
      'Render przerwany: przekroczono czas wygaszania procesu podczas wdrożenia.';

    for (const jobId of interruptedJobIds) {
      try {
        writeRenderJobStatus(jobId, {
          status: 'failed',
          error: errorMessage,
          updatedAt: interruptedAt,
        });
      } catch (statusError) {
        console.error(`[Shutdown] Nie zapisano statusu przerwanego renderu ${jobId}:`, statusError);
      }
    }

    await Promise.race([
      Promise.allSettled(
        interruptedJobIds.map(async (id) => await persistShortJob({
          id,
          status: 'failed',
          error: errorMessage,
        })),
      ),
      new Promise<void>((resolve) => setTimeout(resolve, 10_000)),
    ]);

    for (const client of wss.clients) client.terminate();
    server.closeAllConnections?.();
    console.error(
      `[Shutdown] Wymuszone zamknięcie po ${shutdownGraceMs} ms; oznaczono jako failed: ${interruptedJobIds.length} renderów.`,
    );
    process.exit(0);
  };

  const beginGracefulShutdown = (signal: 'SIGTERM' | 'SIGINT'): void => {
    if (shutdownStarted) return;
    shutdownStarted = true;
    const activeJobIds = renderDrainTracker.beginShutdown();
    console.warn(
      `[Shutdown] Otrzymano ${signal}. Odrzucam nowe rendery; aktywne zadania: ${activeJobIds.length}. Limit wygaszania: ${shutdownGraceMs} ms.`,
    );

    for (const client of wss.clients) client.close(1001, 'Serwer jest restartowany po wdrożeniu.');
    wss.close();
    server.close(() => {
      serverClosed = true;
      maybeFinishShutdown();
    });
    server.closeIdleConnections?.();
    shutdownTimer = setTimeout(() => {
      void forceFinishShutdown();
    }, shutdownGraceMs);
    maybeFinishShutdown();
  };

  process.once('SIGTERM', () => beginGracefulShutdown('SIGTERM'));
  process.once('SIGINT', () => beginGracefulShutdown('SIGINT'));

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Bankier Flow Studio listening on http://0.0.0.0:${PORT}`);
    logGeminiKeyPoolStartupSummary();
  });
}

bootstrap();
