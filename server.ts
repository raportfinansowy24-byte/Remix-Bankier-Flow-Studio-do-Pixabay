import 'dotenv/config';
import express from 'express';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
} from './server/videoAssembly.ts';
import { createRenderDrainTracker } from './server/renderDrain.ts';
import { attachLiveBridge } from './server/liveWs.ts';
import { installGracefulShutdown } from './server/shutdown.ts';
import { resolveServerPort } from './server/serverPort.ts';
import { registerStaticServing } from './server/staticServing.ts';
import {
  createApiAuthGate,
  createApiErrorHandler,
  createOperatorAuthRouter,
} from './server/operatorAuth.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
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

  app.get(['/health', '/api/health'], (_req, res) => {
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

  app.use(createApiErrorHandler());

  const server = http.createServer(app);

  await registerStaticServing(app, server, __dirname);

  const wss = attachLiveBridge(server);

  finishShutdownIfIdle = installGracefulShutdown({
    server,
    wss,
    renderDrainTracker,
  });

  server.on('error', (err) => {
    console.error('[Server] Błąd serwera HTTP:', err);
    process.exit(1);
  });

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`Bankier Flow Studio listening on http://0.0.0.0:${PORT}`);
    logGeminiKeyPoolStartupSummary();
  });
}

bootstrap().catch((err) => {
  console.error('[Bootstrap] Nie udało się uruchomić serwera:', err);
  process.exit(1);
});
