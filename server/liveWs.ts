import http from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { Modality, type LiveServerMessage } from '@google/genai';
import {
  acquireSlotThrottle,
  createClientForSlot,
  formatGeminiError,
  getGeminiKeyPool,
  getGeminiQuotaGroupSlotIndices,
  iterateUntriedGeminiSlots,
  getReadyGeminiKeyPool,
  isQuotaOrAuthError,
  markKeyCooldown,
  setPreferredKeySlot,
  type GeminiKeySlot,
} from './gemini.ts';
import {
  authorizeLiveWsUpgrade,
  buildTrustedLiveSystemInstruction,
  formatTrustedContextForLive,
  loadAndVerifyTrustedLiveContext,
  type TrustedLiveContext,
} from './liveSecurity.ts';
import { fetchTrustedPipelineRunForLive } from './supabase.ts';

/**
 * Gemini Live WebSocket bridge extracted from server.ts bootstrap (behaviour-preserving).
 * Attaches the /live upgrade handler to the HTTP server and returns the
 * WebSocketServer so graceful shutdown can terminate/close clients.
 */
export function attachLiveBridge(server: http.Server): WebSocketServer {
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
  return wss;
}
