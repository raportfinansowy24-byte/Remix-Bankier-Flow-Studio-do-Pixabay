import { useEffect, useRef, useState } from 'react';
import { Mic, MicOff, PhoneOff, Send, X } from 'lucide-react';
import { type FailoverNotice, type GeneratedScript, type NewsItem } from '../types.ts';

interface LiveVoiceDrawerProps {
  open: boolean;
  onClose: () => void;
  activeNews: NewsItem | null;
  script: GeneratedScript | null;
}

interface TranscriptEntry {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
}

function floatTo16BitBase64(float32: Float32Array): string {
  const buffer = new ArrayBuffer(float32.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < float32.length; i++) {
    const s = Math.max(-1, Math.min(1, float32[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  let binary = '';
  const bytes = new Uint8Array(buffer);
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64Pcm16ToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const samples = new Float32Array(bytes.byteLength / 2);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = view.getInt16(i * 2, true) / 0x8000;
  }
  return samples;
}

export function LiveVoiceDrawer({
  open,
  onClose,
  activeNews,
  script,
}: LiveVoiceDrawerProps) {
  const [status, setStatus] = useState<'idle' | 'connecting' | 'active' | 'error'>('idle');
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [errorContext, setErrorContext] = useState<string | null>(null);
  const [activeKeyLabel, setActiveKeyLabel] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [textInput, setTextInput] = useState('');
  const [transcripts, setTranscripts] = useState<TranscriptEntry[]>([]);

  const wsRef = useRef<WebSocket | null>(null);
  const mutedRef = useRef(false);
  const inputCtxRef = useRef<AudioContext | null>(null);
  const outputCtxRef = useRef<AudioContext | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const nextStartTimeRef = useRef<number>(0);
  const activeSourcesRef = useRef<AudioBufferSourceNode[]>([]);

  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);

  const stopSession = () => {
    try {
      processorRef.current?.disconnect();
    } catch {
      // ignore
    }
    processorRef.current = null;

    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }

    try {
      inputCtxRef.current?.close();
      outputCtxRef.current?.close();
    } catch {
      // ignore
    }
    inputCtxRef.current = null;
    outputCtxRef.current = null;

    activeSourcesRef.current.forEach((s) => {
      try {
        s.stop();
      } catch {
        // ignore
      }
    });
    activeSourcesRef.current = [];
    nextStartTimeRef.current = 0;

    if (wsRef.current) {
      wsRef.current.close();
      wsRef.current = null;
    }
    setStatus('idle');
  };

  useEffect(() => {
    return () => {
      stopSession();
    };
  }, []);

  const schedulePlayback = (base64Audio: string) => {
    const outCtx = outputCtxRef.current;
    if (!outCtx) return;

    const floatData = base64Pcm16ToFloat32(base64Audio);
    const audioBuffer = outCtx.createBuffer(1, floatData.length, 24000);
    audioBuffer.getChannelData(0).set(floatData);

    const source = outCtx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(outCtx.destination);

    const now = outCtx.currentTime;
    if (nextStartTimeRef.current < now) {
      nextStartTimeRef.current = now;
    }
    source.start(nextStartTimeRef.current);
    nextStartTimeRef.current += audioBuffer.duration;
    activeSourcesRef.current.push(source);
    source.onended = () => {
      activeSourcesRef.current = activeSourcesRef.current.filter((s) => s !== source);
    };
  };

  const clearAudioQueue = () => {
    activeSourcesRef.current.forEach((s) => {
      try {
        s.stop();
      } catch {
        // ignore
      }
    });
    activeSourcesRef.current = [];
    if (outputCtxRef.current) {
      nextStartTimeRef.current = outputCtxRef.current.currentTime;
    }
  };

  const startSession = async () => {
    stopSession();
    setStatus('connecting');
    setErrorMsg(null);
    setErrorContext(null);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      streamRef.current = stream;

      const inputCtx = new AudioContext({ sampleRate: 16000 });
      const outputCtx = new AudioContext({ sampleRate: 24000 });
      inputCtxRef.current = inputCtx;
      outputCtxRef.current = outputCtx;
      nextStartTimeRef.current = outputCtx.currentTime;

      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${protocol}//${window.location.host}/live`);
      wsRef.current = ws;

      ws.onopen = () => {
        const contextParts: string[] = [];
        if (activeNews) {
          contextParts.push(`Wybrany news: ${activeNews.title}\nOpis: ${activeNews.summary}`);
        }
        if (script) {
          contextParts.push(
            `Aktualny skrypt (${script.clips.length} scen 9:16):\nHook: ${script.hookAnalysis.hookText}\nLektor: ${script.fullVoiceoverPl}`,
          );
          if (script.matchedOffer) {
            contextParts.push(
              `Dopasowana oferta: ${script.matchedOffer.title} (${script.matchedOffer.targetUrl})`,
            );
          }
        }
        const recentHistory = transcripts
          .filter((t) => t.role === 'user' || t.role === 'assistant')
          .slice(-8)
          .map((t) => `${t.role === 'user' ? 'Twórca' : 'Asystent'}: ${t.text}`);
        if (recentHistory.length > 0) {
          contextParts.push(`Kontynuacja poprzedniej rozmowy:\n${recentHistory.join('\n')}`);
        }
        ws.send(
          JSON.stringify({
            type: 'start',
            context: contextParts.join('\n\n'),
          }),
        );
      };

      ws.onmessage = (event) => {
        const msg = JSON.parse(event.data) as {
          type: string;
          audio?: string;
          text?: string;
          error?: string;
          contextSummary?: string;
          activeKeyLabel?: string;
          notice?: FailoverNotice;
        };

        if (msg.type === 'ready') {
          setStatus('active');
          setErrorMsg(null);
          setErrorContext(null);
          if (msg.activeKeyLabel) {
            setActiveKeyLabel(msg.activeKeyLabel);
          }

          if (!processorRef.current) {
            setTranscripts((prev) => [
              ...prev,
              {
                id: `sys-${Date.now()}`,
                role: 'system',
                text: `Połączono z Gemini Live${msg.activeKeyLabel ? ` (${msg.activeKeyLabel})` : ''}. Powiedz np.: „Zaproponuj mocniejszy hook z liczbą” albo „Jak wpleść ofertę w scenie finałowej?”.`,
              },
            ]);

            const source = inputCtx.createMediaStreamSource(stream);
            const processor = inputCtx.createScriptProcessor(4096, 1, 1);
            processorRef.current = processor;
            source.connect(processor);
            processor.connect(inputCtx.destination);

            processor.onaudioprocess = (e) => {
              if (mutedRef.current || ws.readyState !== WebSocket.OPEN) return;
              const b64 = floatTo16BitBase64(e.inputBuffer.getChannelData(0));
              ws.send(JSON.stringify({ type: 'audio', audio: b64 }));
            };
          }
        } else if (msg.type === 'failover' && msg.notice) {
          setStatus('active');
          setActiveKeyLabel(msg.notice.activeKeyLabel);
          setTranscripts((prev) => [
            ...prev,
            {
              id: `failover-${Date.now()}`,
              role: 'system',
              text: `Przełączono klucz na ${msg.notice!.activeKeyLabel} (${msg.notice!.reason}). Kontynuowany kontekst: ${msg.notice!.contextSummary}`,
            },
          ]);
        } else if (msg.type === 'audio' && msg.audio) {
          schedulePlayback(msg.audio);
        } else if (msg.type === 'interrupted') {
          clearAudioQueue();
        } else if (msg.type === 'inputTranscript' && msg.text) {
          setTranscripts((prev) => [
            ...prev,
            { id: `u-${Date.now()}-${Math.random()}`, role: 'user', text: msg.text! },
          ]);
        } else if (msg.type === 'outputTranscript' && msg.text) {
          setTranscripts((prev) => [
            ...prev,
            { id: `a-${Date.now()}-${Math.random()}`, role: 'assistant', text: msg.text! },
          ]);
        } else if (msg.type === 'error') {
          setErrorMsg(msg.error || 'Błąd połączenia Live API.');
          setErrorContext(msg.contextSummary || null);
          setStatus('error');
        }
      };

      ws.onerror = () => {
        setErrorMsg('Nie udało się nawiązać połączenia WebSocket z /live.');
        setStatus('error');
      };

      ws.onclose = () => {
        setStatus((curr) => (curr === 'error' ? 'error' : 'idle'));
      };
    } catch (err) {
      setErrorMsg(
        err instanceof Error
          ? err.message
          : 'Brak dostępu do mikrofonu lub błąd uruchomienia sesji Live.',
      );
      setStatus('error');
    }
  };

  const handleSendText = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = textInput.trim();
    if (!trimmed || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
    wsRef.current.send(JSON.stringify({ type: 'text', text: trimmed }));
    setTranscripts((prev) => [
      ...prev,
      { id: `u-${Date.now()}`, role: 'user', text: trimmed },
    ]);
    setTextInput('');
  };

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Asystent głosowy Gemini Live"
      className="fixed inset-y-0 right-0 z-50 w-full max-w-md bg-white dark:bg-slate-900 border-l border-slate-200 dark:border-slate-800 shadow-2xl flex flex-col transition-colors"
    >
      <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between">
        <div>
          <h2 className="text-sm font-bold text-slate-900 dark:text-slate-100">
            Asystent Głosowy (Gemini 3.8 Live)
          </h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
            Konsultuj hooki i dopracuj skrypt 9:16 na żywo
            {activeKeyLabel ? ` · ${activeKeyLabel}` : ''}
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            stopSession();
            onClose();
          }}
          aria-label="Zamknij panel głosowy"
          className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      <div className="p-4 border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/60 flex items-center gap-2">
        {status === 'idle' || status === 'error' ? (
          <button
            type="button"
            onClick={startSession}
            className="flex-1 flex items-center justify-center gap-2 py-2.5 px-4 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg transition-colors whitespace-nowrap"
          >
            <Mic className="w-4 h-4" />
            {errorContext
              ? 'Kontynuuj rozmowę z zachowanym kontekstem'
              : 'Rozpocznij rozmowę głosową'}
          </button>
        ) : (
          <>
            <button
              type="button"
              onClick={() => setMuted((m) => !m)}
              className={`flex-1 flex items-center justify-center gap-2 py-2 px-3 text-xs font-semibold rounded-lg border transition-colors whitespace-nowrap ${
                muted
                  ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border-amber-200 dark:border-amber-800'
                  : 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              {muted ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              {muted ? 'Mikrofon wyciszony' : 'Wycisz mikrofon'}
            </button>
            <button
              type="button"
              onClick={stopSession}
              className="flex items-center justify-center gap-1.5 py-2 px-3 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-lg transition-colors whitespace-nowrap"
            >
              <PhoneOff className="w-4 h-4" />
              Zakończ
            </button>
          </>
        )}
      </div>

      {errorMsg && (
        <div className="px-4 py-2.5 bg-red-50 dark:bg-red-950/50 border-b border-red-200 dark:border-red-900/70 text-xs text-red-700 dark:text-red-300 space-y-1.5">
          <p className="font-medium">{errorMsg}</p>
          {errorContext && (
            <p className="text-[11px] text-slate-700 dark:text-slate-200 bg-white dark:bg-slate-900 border border-red-200 dark:border-red-900/60 rounded p-2">
              <strong>Zachowany kontekst pracy:</strong> {errorContext}
            </p>
          )}
        </div>
      )}

      <div className="flex-1 overflow-y-auto p-4 space-y-3">
        {transcripts.length === 0 ? (
          <div className="text-center py-10 space-y-2">
            <p className="text-xs font-medium text-slate-700 dark:text-slate-300">
              Gotowy do rozmowy w czasie rzeczywistym
            </p>
            <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed max-w-xs mx-auto">
              Po uruchomieniu mikrofonu producent AI otrzyma treść wybranego newsa z Bankier.pl oraz aktualny skrypt 9:16.
            </p>
          </div>
        ) : (
          transcripts.map((entry) => (
            <div
              key={entry.id}
              className={`text-xs leading-relaxed p-3 rounded-lg ${
                entry.role === 'user'
                  ? 'bg-slate-900 dark:bg-emerald-700 text-white ml-6'
                  : entry.role === 'assistant'
                  ? 'bg-emerald-50 dark:bg-emerald-950/50 text-slate-900 dark:text-slate-100 border border-emerald-200 dark:border-emerald-800/70 mr-6'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 text-center'
              }`}
            >
              {entry.text}
            </div>
          ))
        )}
      </div>

      <form
        onSubmit={handleSendText}
        className="p-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/60 flex items-center gap-2"
      >
        <input
          type="text"
          value={textInput}
          onChange={(e) => setTextInput(e.target.value)}
          disabled={status !== 'active'}
          placeholder={
            status === 'active'
              ? 'Napisz wiadomość w trakcie rozmowy...'
              : 'Najpierw uruchom sesję głosową'
          }
          className="flex-1 px-3 py-2 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 disabled:opacity-50 focus:outline-none focus:border-emerald-600"
        />
        <button
          type="submit"
          disabled={status !== 'active' || !textInput.trim()}
          aria-label="Wyślij wiadomość do Live API"
          className="p-2 bg-slate-900 dark:bg-emerald-600 text-white rounded-lg hover:bg-slate-800 dark:hover:bg-emerald-700 disabled:opacity-40 transition-colors"
        >
          <Send className="w-3.5 h-3.5" />
        </button>
      </form>
    </div>
  );
}
