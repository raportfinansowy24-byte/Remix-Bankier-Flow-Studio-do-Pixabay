import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { WebSocketServer, type WebSocket } from 'ws';
import { Modality, type LiveServerMessage } from '@google/genai';
import {
  type NewsItem,
  type OfferCategory,
  type RssOfferLinkRecord,
  type ScriptGenerationRequest,
} from './src/types.ts';
import {
  enrichNewsItem,
} from './server/bankier.ts';
import {
  acquireSlotThrottle,
  createClientForSlot,
  formatGeminiError,
  getGeminiKeyPool,
  getGeminiQuotaGroupSlotIndices,
  iterateUntriedGeminiSlots,
  getReadyGeminiKeyPool,
  isEditorialCommercialV2Enabled,
  isQuotaOrAuthError,
  logGeminiKeyPoolStartupSummary,
  markKeyCooldown,
  setPreferredKeySlot,
  type GeminiKeySlot,
} from './server/gemini.ts';
import {
  recordAffiliateLinkEvent,
  startPeriodicOfferSync,
} from './server/offers.ts';
import { getUnifiedOfferCatalog } from './server/offerDecision.ts';
import { selectRelevantHandyOffers } from './server/handyOffers.ts';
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
import { isValidHttpSourceUrl } from './server/editorialFacts.ts';
import {
  isValidOfferLinkRecord,
  readOfferLinkForJob,
  saveOfferLinkForJob,
} from './server/rssOfferLinker.ts';
import {
  buildChannelComplianceMeta,
  resolveM2mOfferLink,
  sanitizePinnedCommentUrls,
} from './server/exportHygiene.ts';
import { extractCanonicalNumericTokens } from './src/utils/numericClaims.ts';
import {
} from './server/stockVideo.ts';
import {
  listDiskShortsForPublisher,
  readRenderJobStatus,
  reconcileOrphanedRenderStatuses,
  resolveExistingJobDir,
  resolveJobExportFilePath,
  resolveJobFilePath,
  startPeriodicAssemblyCleanup,
  writeRenderJobStatus,
  type PublisherContextMeta,
  type RenderClipSpec,
} from './server/videoAssembly.ts';
import { createRenderDrainTracker } from './server/renderDrain.ts';
import {
  fetchTrustedPipelineRunForLive,
  listCompletedShortsFromSupabase,
  persistShortJob,
  updateShortMetadataInSupabase,
} from './server/supabase.ts';
import {
  authorizeLiveWsUpgrade,
  buildTrustedLiveSystemInstruction,
  formatTrustedContextForLive,
  loadAndVerifyTrustedLiveContext,
  type TrustedLiveContext,
} from './server/liveSecurity.ts';
import {
  createApiAuthGate,
  createAssemblyFileHandler,
  createAssemblySocialMetaHandler,
  createOperatorAuthRouter,
  requireAssemblyExportKey,
  requireAssemblyExportOrOperator,
} from './server/operatorAuth.ts';
import type {
  CanonicalHookFormula,
  CanonicalVideoFormat,
  CtaDecisionMode,
  EditorialSceneRole,
  FinancialCalculation,
  GeminiTtsVoice,
  GeneratedScript,
  HookFormula,
  MatchedOfferResult,
  NewsFactItem,
  OfferDecisionSnapshot,
  OfferRelevanceAssessment,
  SceneDataOrigin,
  StockSceneRole,
  StructuredOfferSnapshot,
  VideoFormat,
} from './src/types.ts';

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

  // WebSocket bridge for Gemini 3.8 Live API voice conversations (strictly fail-closed HTTP 503 until real operator auth & non-URL WS transport exist)
  const wss = new WebSocketServer({ noServer: true });
  const liveSessionOperators = new WeakMap<http.IncomingMessage, { operatorId: string; runId: string }>();

  server.on('upgrade', (req, socket, _head) => {
    try {
      const reqUrl = new URL(req.url || '/', 'http://localhost');
      if (reqUrl.pathname === '/live') {
        const auth = authorizeLiveWsUpgrade(req);
        // Currently always fails closed (HTTP 503) because operator login + non-URL ticket/cookie + Supabase ACL are not yet implemented.
        socket.write(
          `HTTP/1.1 ${auth.statusCode} Service Unavailable\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n${auth.error}`,
        );
        socket.destroy();
      }
    } catch {
      socket.destroy();
    }
  });

  wss.on('connection', (clientWs: WebSocket, req: http.IncomingMessage) => {
    type LiveSession = Awaited<ReturnType<ReturnType<typeof createClientForSlot>['live']['connect']>>;
    const verifiedSession = liveSessionOperators.get(req);
    if (!verifiedSession) {
      clientWs.close(1008, 'Asystent Live WebSocket (/live) jest zablokowany fail-closed (brak uwierzytelnionej sesji operatora).');
      return;
    }

    let liveSession: LiveSession | null = null;
    let activeSlot: GeminiKeySlot | null = null;
    let isClosed = false;
    let isReconnecting = false;
    let trustedLiveContext: TrustedLiveContext | null = null;
    const triedSlotIndices = new Set<number>();
    const transcriptLog: Array<{ role: 'Twórca' | 'Asystent'; text: string }> = [];

    const sendJson = (payload: Record<string, unknown>) => {
      if (clientWs.readyState === clientWs.OPEN) {
        clientWs.send(JSON.stringify(payload));
      }
    };

    const buildContextSummary = (): string => {
      const parts: string[] = [];
      if (trustedLiveContext) {
        parts.push(`${trustedLiveContext.runId}: ${trustedLiveContext.title}`);
      }
      if (transcriptLog.length > 0) {
        const recent = transcriptLog
          .slice(-4)
          .map((t) => `${t.role}: ${t.text}`)
          .join(' / ');
        parts.push(`Ostatni wątek rozmowy: ${recent}`);
      }
      return parts.join(' — ') || 'Konsultacja głosowa skryptu 9:16 (zweryfikowany kontekst serwerowy)';
    };

    const connectWithFailover = async (
      isFailover: boolean,
      switchedFromLabel?: string,
      switchReason?: string,
    ): Promise<void> => {
      if (!trustedLiveContext) {
        sendJson({
          type: 'error',
          code: 'TRUSTED_CONTEXT_UNAVAILABLE',
          error: 'Brak zweryfikowanego kontekstu serwerowego przed połączeniem z Gemini Live.',
        });
        return;
      }

      const ordered = getReadyGeminiKeyPool(triedSlotIndices, 'standard', 'gemini-3.8-live');
      if (ordered.length === 0) {
        const configuredNames = getGeminiKeyPool()
          .map((k) => k.envName)
          .join(', ');
        sendJson({
          type: 'error',
          error: `Wszystkie klucze Gemini API (${configuredNames || 'GEMINI_API_KEY'}) osiągnęły limit zapytań w sesji Live API.`,
          contextSummary: buildContextSummary(),
        });
        return;
      }

      let lastErr: unknown = null;
      let prevFailedLabel = switchedFromLabel;
      let prevReason = switchReason;

      for (const slot of iterateUntriedGeminiSlots(ordered, triedSlotIndices)) {
        if (isClosed) return;
        const ai = createClientForSlot(slot);

        try {
          const isContinuation = isFailover || Boolean(prevFailedLabel);
          await acquireSlotThrottle(slot.index, isContinuation ? 350 : 0);
          if (isClosed) return;
          const session = await ai.live.connect({
            model: 'gemini-3.8-live',
            config: {
              responseModalities: [Modality.AUDIO],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: 'Zephyr' },
                },
              },
              inputAudioTranscription: {},
              outputAudioTranscription: {},
              systemInstruction: buildTrustedLiveSystemInstruction({
                ctx: trustedLiveContext,
                transcriptLog,
                isFailoverContinuation: isContinuation,
              }),
            },
            callbacks: {
              onmessage: (message: LiveServerMessage) => {
                if (isClosed || liveSession !== session) return;
                const content = message.serverContent;
                if (content?.inputTranscription?.text) {
                  const text = content.inputTranscription.text;
                  transcriptLog.push({ role: 'Twórca', text });
                  sendJson({ type: 'inputTranscript', text });
                }
                if (content?.outputTranscription?.text) {
                  const text = content.outputTranscription.text;
                  transcriptLog.push({ role: 'Asystent', text });
                  sendJson({ type: 'outputTranscript', text });
                }
                for (const part of content?.modelTurn?.parts ?? []) {
                  if (part.inlineData?.data) {
                    sendJson({ type: 'audio', audio: part.inlineData.data });
                  }
                }
                if (content?.interrupted) {
                  sendJson({ type: 'interrupted' });
                }
              },
              onerror: (e) => {
                if (isClosed || liveSession !== session) return;
                const check = isQuotaOrAuthError(e);
                if (check.match && activeSlot && !isReconnecting) {
                  void handleRuntimeFailover(
                    activeSlot,
                    check.isAuth,
                    check.isQuota
                      ? 'Przekroczono limit zapytań (429 RESOURCE_EXHAUSTED)'
                      : 'Błąd autoryzacji klucza (403)',
                  );
                  return;
                }
                sendJson({
                  type: 'error',
                  error: e instanceof Error ? e.message : 'Błąd połączenia Gemini Live API.',
                  contextSummary: buildContextSummary(),
                });
              },
              onclose: (ev) => {
                if (isClosed || liveSession !== session || isReconnecting) return;
                const reasonText =
                  ev && typeof ev === 'object' && 'reason' in ev
                    ? String((ev as { reason?: unknown }).reason || '')
                    : '';
                const check = isQuotaOrAuthError(reasonText);
                if (check.match && activeSlot) {
                  void handleRuntimeFailover(
                    activeSlot,
                    check.isAuth,
                    check.isQuota
                      ? 'Limit zapytań w trakcie sesji Live (429)'
                      : 'Błąd autoryzacji sesji Live',
                  );
                  return;
                }
                sendJson({ type: 'closed' });
              },
            },
          });

          liveSession = session;
          activeSlot = slot;
          setPreferredKeySlot(slot.index);

          sendJson({ type: 'ready', activeKeyLabel: slot.label });
          if (isContinuation && prevFailedLabel) {
            sendJson({
              type: 'failover',
              notice: {
                switchedFromLabel: prevFailedLabel,
                activeKeyLabel: slot.label,
                reason: prevReason || 'Przełączenie po błędzie limitu',
                contextSummary: buildContextSummary(),
                switchedAt: new Date().toISOString(),
              },
            });
          }
          return;
        } catch (err) {
          lastErr = err;
          const check = isQuotaOrAuthError(err);
          if (check.match) {
            markKeyCooldown(slot.index, check.isAuth, check.raw, 'standard', 'gemini-3.8-live');
            const skippedSlotIndices = check.isQuota && !check.isAuth
              ? getGeminiQuotaGroupSlotIndices(slot.index)
              : [slot.index];
            for (const skippedSlotIndex of skippedSlotIndices) {
              triedSlotIndices.add(skippedSlotIndex);
            }
            if (!prevFailedLabel) {
              prevFailedLabel = slot.label;
              prevReason = check.isQuota
                ? 'Przekroczono limit zapytań (429 RESOURCE_EXHAUSTED)'
                : 'Błąd autoryzacji klucza (403)';
            }
            continue;
          }
          throw err;
        }
      }

      const formatted = formatGeminiError(lastErr);
      sendJson({
        type: 'error',
        error: formatted.message,
        contextSummary: buildContextSummary(),
      });
    };

    const handleRuntimeFailover = async (
      failedSlot: GeminiKeySlot,
      isAuth: boolean,
      reason: string,
    ) => {
      if (isClosed || isReconnecting) return;
      isReconnecting = true;
      try {
        markKeyCooldown(failedSlot.index, isAuth, reason, 'standard', 'gemini-3.8-live');
        const skippedSlotIndices = isAuth
          ? [failedSlot.index]
          : getGeminiQuotaGroupSlotIndices(failedSlot.index);
        for (const skippedSlotIndex of skippedSlotIndices) {
          triedSlotIndices.add(skippedSlotIndex);
        }
        try {
          liveSession?.close();
        } catch {
          // ignore close error on broken socket
        }
        liveSession = null;
        await connectWithFailover(true, failedSlot.label, reason);
      } finally {
        isReconnecting = false;
      }
    };

    clientWs.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as {
          type?: string;
          audio?: string;
          text?: string;
          runId?: string;
          studioData?: unknown;
        };

        if (msg.studioData !== undefined) {
          sendJson({
            type: 'error',
            code: 'UNTRUSTED_CLIENT_CONTEXT_REJECTED',
            error: 'Niezweryfikowane dane studioData z przeglądarki są odrzucane. Kontekst pochodzi wyłącznie z zaufanego rekordu serwerowego.',
          });
          return;
        }

        if (msg.type === 'start' && !liveSession && !isReconnecting) {
          const requestedRunId =
            typeof msg.runId === 'string' && msg.runId.trim()
              ? msg.runId.trim()
              : verifiedSession.runId;
          const verified = await loadAndVerifyTrustedLiveContext({
            runId: requestedRunId,
            authorizedOperatorId: verifiedSession.operatorId,
            fetchRunFn: fetchTrustedPipelineRunForLive,
          });
          if (!verified.ok) {
            sendJson({
              type: 'error',
              code: verified.code,
              error: verified.error,
            });
            clientWs.close(1008, verified.error);
            return;
          }
          trustedLiveContext = verified.context;
          triedSlotIndices.clear();
          await connectWithFailover(false);
          return;
        }

        if (msg.type === 'contextUpdate') {
          const requestedRunId =
            typeof msg.runId === 'string' && msg.runId.trim()
              ? msg.runId.trim()
              : verifiedSession.runId;
          const verified = await loadAndVerifyTrustedLiveContext({
            runId: requestedRunId,
            authorizedOperatorId: verifiedSession.operatorId,
            fetchRunFn: fetchTrustedPipelineRunForLive,
          });
          if (!verified.ok) {
            sendJson({
              type: 'error',
              code: verified.code,
              error: verified.error,
            });
            return;
          }
          trustedLiveContext = verified.context;
          const refreshedSummary = formatTrustedContextForLive(trustedLiveContext);
          if (liveSession && !isReconnecting && refreshedSummary) {
            liveSession.sendRealtimeInput({
              text: `[AKTUALIZACJA ZWERYFIKOWANEGO KONTEKSTU SERWEROWEGO — stosuj wyłącznie poniższe dane]\n${refreshedSummary}`,
            });
          }
          sendJson({ type: 'contextAck' });
          return;
        }

        if (msg.type === 'audio' && msg.audio && liveSession && !isReconnecting) {
          liveSession.sendRealtimeInput({
            audio: { data: msg.audio, mimeType: 'audio/pcm;rate=16000' },
          });
          return;
        }

        if (msg.type === 'text' && msg.text && liveSession && !isReconnecting) {
          transcriptLog.push({ role: 'Twórca', text: msg.text });
          liveSession.sendRealtimeInput({ text: msg.text });
        }
      } catch (err) {
        const formatted = formatGeminiError(err);
        sendJson({
          type: 'error',
          error: formatted.message,
          contextSummary: buildContextSummary(),
        });
      }
    });

    clientWs.on('close', () => {
      isClosed = true;
      try {
        liveSession?.close();
      } catch {
        // Ignore close cleanup errors
      }
      liveSession = null;
    });
  });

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
