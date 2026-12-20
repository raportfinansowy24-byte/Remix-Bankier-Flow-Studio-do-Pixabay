import { Bot, Loader2, Send, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { apiFetch } from '../utils/apiFetch.ts';

type ChatMessage = { id: string; role: 'user' | 'assistant' | 'error'; content: string };

type Props = { open: boolean; onClose: () => void };

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) throw new Error(String(data.error || `Błąd serwera HTTP ${response.status}.`));
  return data;
}

export function ManusAssistantDrawer({ open, onClose }: Props) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [taskId, setTaskId] = useState<string | null>(null);
  const [taskUrl, setTaskUrl] = useState<string | null>(null);
  const [prompt, setPrompt] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pollRef = useRef<number | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => () => {
    if (pollRef.current) window.clearInterval(pollRef.current);
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, busy]);

  const refreshTask = async (id: string) => {
    const data = await readJson(await apiFetch(`/api/manus/task/${encodeURIComponent(id)}`));
    if (Array.isArray(data.messages)) setMessages(data.messages as ChatMessage[]);
    if (typeof data.taskUrl === 'string') setTaskUrl(data.taskUrl);
    const status = String(data.status || 'running');
    if (status !== 'running') {
      setBusy(false);
      if (pollRef.current) {
        window.clearInterval(pollRef.current);
        pollRef.current = null;
      }
    }
  };

  const startPolling = (id: string) => {
    if (pollRef.current) window.clearInterval(pollRef.current);
    void refreshTask(id).catch((err) => setError(err instanceof Error ? err.message : 'Nie udało się pobrać odpowiedzi.'));
    pollRef.current = window.setInterval(() => {
      void refreshTask(id).catch((err) => {
        setBusy(false);
        setError(err instanceof Error ? err.message : 'Nie udało się pobrać odpowiedzi.');
      });
    }, 1800);
  };

  const submit = async () => {
    const content = prompt.trim();
    if (!content || busy) return;
    setPrompt('');
    setError(null);
    setBusy(true);
    try {
      if (!taskId) {
        const data = await readJson(await apiFetch('/api/manus/task', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: content }),
        }));
        const id = String(data.taskId || '');
        if (!id) throw new Error('Nie otrzymałem identyfikatora rozmowy Manus.');
        setTaskId(id);
        if (typeof data.taskUrl === 'string') setTaskUrl(data.taskUrl);
        setMessages([{ id: `local-${Date.now()}`, role: 'user', content }]);
        startPolling(id);
      } else {
        setMessages((current) => [...current, { id: `local-${Date.now()}`, role: 'user', content }]);
        await readJson(await apiFetch(`/api/manus/task/${encodeURIComponent(taskId)}/message`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ prompt: content }),
        }));
        startPolling(taskId);
      }
    } catch (err) {
      setBusy(false);
      setError(err instanceof Error ? err.message : 'Nie udało się wysłać wiadomości.');
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-slate-950/30" onMouseDown={(event) => {
      if (event.target === event.currentTarget) onClose();
    }}>
      <aside className="flex h-full w-full max-w-[430px] flex-col border-l border-slate-200 bg-white shadow-2xl dark:border-slate-700 dark:bg-[#0F1623]">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4 dark:border-slate-700">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300"><Bot className="h-5 w-5" /></span>
            <div><h2 className="text-sm font-bold text-slate-900 dark:text-white">Asystent Manus</h2><p className="text-[11px] text-slate-500 dark:text-slate-400">Osobny agent do zadań i konektorów</p></div>
          </div>
          <button type="button" onClick={onClose} className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800" aria-label="Zamknij"><X className="h-5 w-5" /></button>
        </div>

        <div className="flex-1 space-y-3 overflow-y-auto p-4">
          {messages.length === 0 && <div className="rounded-xl border border-dashed border-slate-300 p-4 text-sm leading-6 text-slate-600 dark:border-slate-700 dark:text-slate-300">Napisz na przykład: „Przeanalizuj moje ostatnie posty na Instagramie” albo „Zaproponuj hook do tego tematu”.</div>}
          {messages.map((message) => <div key={message.id} className={`max-w-[92%] whitespace-pre-wrap rounded-2xl px-3.5 py-2.5 text-sm leading-6 ${message.role === 'user' ? 'ml-auto bg-slate-900 text-white dark:bg-emerald-500 dark:text-slate-950' : message.role === 'error' ? 'bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300' : 'bg-slate-100 text-slate-800 dark:bg-slate-800 dark:text-slate-100'}`}>{message.content}</div>)}
          {busy && <div className="flex items-center gap-2 text-xs text-slate-500"><Loader2 className="h-4 w-4 animate-spin" /> Manus pracuje…</div>}
          {error && <div className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/40 dark:text-red-300">{error}</div>}
          <div ref={bottomRef} />
        </div>

        <div className="border-t border-slate-200 p-4 dark:border-slate-700">
          {taskUrl && <a href={taskUrl} target="_blank" rel="noreferrer" className="mb-2 block text-[11px] text-emerald-700 hover:underline dark:text-emerald-300">Otwórz tę rozmowę w Manus</a>}
          <div className="flex items-end gap-2">
            <textarea value={prompt} onChange={(event) => setPrompt(event.target.value)} onKeyDown={(event) => { if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); void submit(); } }} placeholder="Napisz polecenie…" rows={2} className="min-h-[58px] flex-1 resize-none rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm outline-none focus:border-emerald-500 dark:border-slate-600 dark:bg-slate-900 dark:text-white" />
            <button type="button" onClick={() => void submit()} disabled={busy || !prompt.trim()} className="flex h-10 w-10 items-center justify-center rounded-xl bg-emerald-600 text-white transition hover:bg-emerald-700 disabled:cursor-not-allowed disabled:opacity-40" aria-label="Wyślij"><Send className="h-4 w-4" /></button>
          </div>
          <p className="mt-2 text-[10px] text-slate-400">Enter wysyła · Shift+Enter robi nową linię</p>
        </div>
      </aside>
    </div>
  );
}
