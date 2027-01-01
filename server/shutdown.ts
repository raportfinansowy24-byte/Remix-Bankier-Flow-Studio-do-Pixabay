import type http from 'node:http';
import type { WebSocketServer } from 'ws';
import type { RenderDrainTracker } from './renderDrain.ts';
import { persistShortJob } from './supabase.ts';
import { writeRenderJobStatus } from './videoAssembly.ts';

export interface GracefulShutdownDeps {
  server: http.Server;
  wss: WebSocketServer;
  renderDrainTracker: RenderDrainTracker;
}

/**
 * Graceful shutdown wiring extracted from server.ts bootstrap (behaviour-preserving).
 * Registers SIGTERM/SIGINT handlers and returns `finishIfIdle`, which the caller
 * must assign to the late-bound variable read by assembly routes
 * (onRenderSettled: () => finishShutdownIfIdle()).
 */
export function installGracefulShutdown(deps: GracefulShutdownDeps): () => void {
  const { server, wss, renderDrainTracker } = deps;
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
  return maybeFinishShutdown;
}
