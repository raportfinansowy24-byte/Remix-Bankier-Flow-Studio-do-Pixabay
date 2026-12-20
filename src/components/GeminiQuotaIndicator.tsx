import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../utils/apiFetch.ts';
import { createPortal } from 'react-dom';
import {
  ArrowLeft,
  ExternalLink,
  Gauge,
  Moon,
  PictureInPicture2,
  RefreshCw,
  Sun,
  X,
} from 'lucide-react';
import {
  type GeminiKeyQuotaSlotStatus,
  type GeminiQuotaStatusResponse,
} from '../types.ts';
import { PWAInstallButton } from './PWAInstallButton.tsx';

interface GeminiQuotaIndicatorProps {
  refreshTrigger: number;
  standaloneWidget?: boolean;
  theme?: 'light' | 'dark';
  onToggleTheme?: () => void;
}

interface DocumentPictureInPictureApi {
  requestWindow: (options?: {
    width?: number;
    height?: number;
    disallowReturnToOpener?: boolean;
  }) => Promise<Window>;
  window?: Window | null;
}

function getDocPip(): DocumentPictureInPictureApi | null {
  if (typeof window === 'undefined') return null;
  const api = (
    window as unknown as {
      documentPictureInPicture?: DocumentPictureInPictureApi;
    }
  ).documentPictureInPicture;
  return api && typeof api.requestWindow === 'function' ? api : null;
}

function syncStylesToExternalWindow(targetWin: Window) {
  const targetDoc = targetWin.document;
  targetDoc.head.innerHTML = '';

  const titleEl = targetDoc.createElement('title');
  titleEl.textContent = 'Gemini Quota Status — Bankier Flow Studio';
  targetDoc.head.appendChild(titleEl);

  for (const sheet of Array.from(document.styleSheets)) {
    try {
      if (sheet.href) {
        const link = targetDoc.createElement('link');
        link.rel = 'stylesheet';
        link.href = sheet.href;
        targetDoc.head.appendChild(link);
      } else if (sheet.cssRules) {
        const style = targetDoc.createElement('style');
        style.textContent = Array.from(sheet.cssRules)
          .map((rule) => rule.cssText)
          .join('\n');
        targetDoc.head.appendChild(style);
      }
    } catch {
      if (sheet.href) {
        const link = targetDoc.createElement('link');
        link.rel = 'stylesheet';
        link.href = sheet.href;
        targetDoc.head.appendChild(link);
      }
    }
  }

  targetDoc.documentElement.classList.toggle(
    'dark',
    document.documentElement.classList.contains('dark'),
  );
  targetDoc.body.className =
    'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 antialiased m-0 p-3';
}

export function GeminiQuotaIndicator({
  refreshTrigger,
  standaloneWidget = false,
  theme,
  onToggleTheme,
}: GeminiQuotaIndicatorProps) {
  const [status, setStatus] = useState<GeminiQuotaStatusResponse | null>(null);
  const [open, setOpen] = useState(standaloneWidget);
  const [loading, setLoading] = useState(false);
  const [pipWindow, setPipWindow] = useState<Window | null>(null);
  const [showChromebookGuide, setShowChromebookGuide] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const fetchQuotaStatus = useCallback(async () => {
    try {
      setLoading(true);
      const res = await apiFetch('/api/quota-status', { cache: 'no-store' });
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (!res.ok || !contentType.includes('application/json')) return;
      const data = (await res.json()) as GeminiQuotaStatusResponse;
      setStatus(data);
    } catch {
      // Ignore transient network errors during background poll
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchQuotaStatus();
  }, [fetchQuotaStatus, refreshTrigger]);

  useEffect(() => {
    const intervalMs = open || pipWindow || standaloneWidget ? 4000 : 10000;
    const id = window.setInterval(() => {
      void fetchQuotaStatus();
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [open, pipWindow, standaloneWidget, fetchQuotaStatus]);

  // Smooth 1-second local countdown for rate-limit window / cooldown timers
  useEffect(() => {
    const tick = window.setInterval(() => {
      setStatus((prev) => {
        if (!prev) return prev;
        const hasTimer =
          prev.nextResetSec > 0 ||
          prev.keys.some(
            (k) =>
              k.nextResetSec > 0 ||
              (k.searchCooldownRemainingSec ?? 0) > 0 ||
              Boolean(k.modelCooldowns?.some((m) => m.cooldownRemainingSec > 0)),
          );
        if (!hasTimer) return prev;

        const nextKeys: GeminiKeyQuotaSlotStatus[] = prev.keys.map((k) => {
          const nextWin = Math.max(0, k.windowResetInSec - 1);
          const nextCool = Math.max(0, k.cooldownRemainingSec - 1);
          const nextSec = Math.max(0, k.nextResetSec - 1);
          const nextSearchCool = Math.max(
            0,
            (k.searchCooldownRemainingSec ?? 0) - 1,
          );
          const nextModelCooldowns = k.modelCooldowns
            ?.map((m) => ({
              ...m,
              cooldownRemainingSec: Math.max(0, m.cooldownRemainingSec - 1),
            }))
            .filter((m) => m.cooldownRemainingSec > 0);
          const nextStatus: GeminiKeyQuotaSlotStatus['status'] =
            nextCool > 0
              ? 'cooldown'
              : nextSec > 0 && k.usedInWindow >= k.maxRpm
              ? 'throttled'
              : k.status === 'cooldown' && nextCool === 0
              ? 'ready'
              : k.status;
          return {
            ...k,
            windowResetInSec: nextWin,
            cooldownRemainingSec: nextCool,
            nextResetSec: nextSec,
            status: nextStatus,
            ...(k.searchCooldownRemainingSec !== undefined
              ? {
                  searchCooldownRemainingSec: nextSearchCool,
                  searchStatus: nextSearchCool > 0 ? 'cooldown' : 'ready',
                }
              : {}),
            ...(nextModelCooldowns && nextModelCooldowns.length > 0
              ? { modelCooldowns: nextModelCooldowns }
              : { modelCooldowns: undefined }),
          };
        });

        const nextGlobalReset = Math.max(0, prev.nextResetSec - 1);
        return {
          ...prev,
          nextResetSec: nextGlobalReset,
          keys: nextKeys,
        };
      });
    }, 1000);

    return () => window.clearInterval(tick);
  }, []);

  useEffect(() => {
    if (!open || standaloneWidget) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, standaloneWidget]);

  // Keep dark mode class synced into Document Picture-in-Picture window
  useEffect(() => {
    if (!pipWindow) return;
    const syncTheme = () => {
      pipWindow.document.documentElement.classList.toggle(
        'dark',
        document.documentElement.classList.contains('dark'),
      );
    };
    syncTheme();
    const observer = new MutationObserver(syncTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
    return () => observer.disconnect();
  }, [pipWindow]);

  const handleOpenDesktopPip = async () => {
    if (pipWindow && !pipWindow.closed) {
      pipWindow.close();
      setPipWindow(null);
      return;
    }

    const docPip = getDocPip();
    if (!docPip) {
      setShowChromebookGuide(true);
      return;
    }

    try {
      const win = await docPip.requestWindow({
        width: 400,
        height: 490,
      });
      syncStylesToExternalWindow(win);
      win.addEventListener('pagehide', () => {
        setPipWindow(null);
      });
      setPipWindow(win);
      setShowChromebookGuide(false);
      if (!standaloneWidget) {
        setOpen(false);
      }
    } catch {
      // Inside a preview iframe, browsers block Document Picture-in-Picture; show Chromebook standalone window guide
      setShowChromebookGuide(true);
    }
  };

  const totalKeys = status?.totalKeysCount ?? 0;
  const activeKeys = status?.activeKeysCount ?? 0;
  const usedTotal = status?.usedInWindowTotal ?? 0;
  const capTotal = status?.capacityTotal ?? 0;
  const queued = status?.queuedCount ?? 0;
  const nextReset = status?.nextResetSec ?? 0;

  const allCooling = totalKeys > 0 && activeKeys === 0;
  const nearLimit =
    queued > 0 || (capTotal > 0 && usedTotal / capTotal >= 0.8);

  const buttonToneClass = allCooling
    ? 'bg-red-50 dark:bg-red-950/60 border-red-200 dark:border-red-900/70 text-red-900 dark:text-red-200 hover:bg-red-100/80 dark:hover:bg-red-950/80'
    : nearLimit
    ? 'bg-amber-50 dark:bg-amber-950/60 border-amber-200 dark:border-amber-800/70 text-amber-950 dark:text-amber-200 hover:bg-amber-100/80 dark:hover:bg-amber-950/80'
    : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 hover:text-slate-900 dark:hover:text-white';

  const summaryLabel = !status
    ? 'Gemini Quota Status'
    : allCooling
    ? `Limit 429 · 0/${totalKeys} kluczy${nextReset > 0 ? ` · ${nextReset}s` : ''}`
    : queued > 0
    ? `Kolejka: ${queued} · ${usedTotal}/${capTotal} RPM`
    : `${usedTotal}/${capTotal} RPM${nextReset > 0 ? ` · reset ${nextReset}s` : ` · ${activeKeys}/${totalKeys} kluczy`}`;

  const renderPanelBody = (mode: 'popover' | 'pip' | 'standalone') => (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-slate-100 dark:border-slate-800">
        <div className="min-w-0">
          <h3 className="text-xs font-display font-bold text-slate-900 dark:text-slate-100">
            Gemini Quota Status
          </h3>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Kolejka zapytań i okno limitu ({status?.windowSec ?? 60}s)
          </p>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {mode === 'standalone' && onToggleTheme && (
            <button
              type="button"
              onClick={onToggleTheme}
              aria-label={
                theme === 'dark'
                  ? 'Przełącz na tryb jasny'
                  : 'Przełącz na tryb ciemny'
              }
              className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            >
              {theme === 'dark' ? (
                <Sun className="w-3.5 h-3.5 text-amber-400" />
              ) : (
                <Moon className="w-3.5 h-3.5" />
              )}
            </button>
          )}
          {mode !== 'pip' && (
            <button
              type="button"
              onClick={() => void handleOpenDesktopPip()}
              title="Wyjmij to okno na pulpit Chromebooka (zawsze na wierzchu)"
              aria-label="Wyjmij okno na pulpit Chromebooka"
              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800/70 hover:bg-emerald-100 dark:hover:bg-emerald-950 rounded-md transition-colors whitespace-nowrap"
            >
              <PictureInPicture2 className="w-3.5 h-3.5" />
              <span>Na pulpit</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => void fetchQuotaStatus()}
            aria-label="Odśwież status limitów Gemini"
            className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`}
            />
          </button>
          {mode === 'popover' && (
            <button
              type="button"
              onClick={() => setOpen(false)}
              aria-label="Zamknij panel statusu"
              className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
          {mode === 'pip' && (
            <button
              type="button"
              onClick={() => {
                pipWindow?.close();
                setPipWindow(null);
              }}
              aria-label="Zamknij okno pływające"
              className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {status ? (
        <>
          <div className="grid grid-cols-3 gap-2 pb-2.5 border-b border-slate-100 dark:border-slate-800 text-xs tabular-nums">
            <div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                Aktywne klucze
              </div>
              <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                {status.activeKeysCount}/{status.totalKeysCount}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                Użycie (60s)
              </div>
              <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                {status.usedInWindowTotal}/{status.capacityTotal} RPM
              </div>
            </div>
            <div>
              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                Reset okna
              </div>
              <div className="font-mono font-semibold text-slate-900 dark:text-slate-100 mt-0.5">
                {status.nextResetSec > 0 ? `${status.nextResetSec}s` : 'Gotowe'}
              </div>
            </div>
          </div>

          {status.queuedCount > 0 && (
            <div className="text-[11px] font-medium text-amber-900 dark:text-amber-200 bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/70 rounded-lg px-2.5 py-1.5 tabular-nums">
              Kolejka aktywna: {status.queuedCount} oczekujących zapytań
            </div>
          )}

          <div
            className={`space-y-2.5 overflow-y-auto pr-0.5 ${
              mode === 'popover' ? 'max-h-60' : 'max-h-[340px]'
            }`}
          >
            {status.keys.length === 0 ? (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Brak skonfigurowanych kluczy Gemini API w środowisku serwera.
              </p>
            ) : (
              status.keys.map((key) => {
                const pct = Math.min(
                  100,
                  Math.round(
                    (key.usedInWindow / Math.max(1, key.maxRpm)) * 100,
                  ),
                );
                const isAuthFailure =
                  key.status === 'cooldown' &&
                  Boolean(
                    key.lastError &&
                      (key.lastError.includes('403') ||
                        key.lastError.includes('PERMISSION_DENIED') ||
                        key.lastError.includes('API_KEY_INVALID')),
                  );
                const stateLabel =
                  key.status === 'cooldown'
                    ? isAuthFailure
                      ? 'Błąd 403'
                      : 'Limit 429'
                    : key.status === 'throttled'
                    ? 'Pacing'
                    : 'Gotowy';
                const stateTextClass =
                  key.status === 'cooldown'
                    ? 'text-red-700 dark:text-red-400'
                    : key.status === 'throttled'
                    ? 'text-amber-700 dark:text-amber-400'
                    : 'text-emerald-700 dark:text-emerald-400';
                const barColorClass =
                  key.status === 'cooldown'
                    ? 'bg-red-500'
                    : key.status === 'throttled'
                    ? 'bg-amber-500'
                    : 'bg-emerald-600';

                return (
                  <div
                    key={key.envName}
                    className="space-y-1 text-xs tabular-nums"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-mono font-medium text-slate-900 dark:text-slate-100 truncate">
                        {key.envName}
                        {key.keySuffix && (
                          <span className="ml-1.5 text-[10px] font-normal text-slate-400 dark:text-slate-500">
                            …{key.keySuffix}
                          </span>
                        )}
                      </span>
                      <div className="flex items-center gap-1.5 text-[11px] shrink-0">
                        <span className={`font-semibold ${stateTextClass}`}>
                          {stateLabel}
                        </span>
                        <span
                          aria-hidden="true"
                          className="text-slate-300 dark:text-slate-700"
                        >
                          ·
                        </span>
                        <span className="font-mono text-slate-600 dark:text-slate-300">
                          {key.usedInWindow}/{key.maxRpm}
                        </span>
                        <span
                          aria-hidden="true"
                          className="text-slate-300 dark:text-slate-700"
                        >
                          ·
                        </span>
                        <span className="font-mono text-slate-500 dark:text-slate-400">
                          {key.nextResetSec > 0 ? `${key.nextResetSec}s` : '0s'}
                        </span>
                      </div>
                    </div>
                    <div className="h-1.5 w-full bg-slate-100 dark:bg-slate-800 rounded-sm overflow-hidden">
                      <div
                        className={`h-full transition-all duration-200 ${barColorClass}`}
                        style={{
                          width: `${key.status === 'cooldown' ? 100 : pct}%`,
                        }}
                      />
                    </div>
                    {key.lastError && (
                      <p className="text-[10px] text-red-700/90 dark:text-red-400 leading-snug break-words">
                        {key.lastError}
                      </p>
                    )}
                    {key.modelCooldowns && key.modelCooldowns.length > 0 && (
                      <div className="space-y-0.5">
                        {key.modelCooldowns.map((mc) => {
                          const kindText =
                            mc.quotaKind === 'limit_zero'
                              ? 'limit=0'
                              : mc.quotaKind === 'per_day'
                              ? 'limit dzienny'
                              : mc.quotaKind === 'per_minute'
                              ? 'limit min.'
                              : mc.quotaKind === 'auth'
                              ? 'błąd 403'
                              : 'limit 429';
                          return (
                            <p
                              key={`${mc.scope}-${mc.model}`}
                              className="text-[10px] text-amber-800/90 dark:text-amber-300 leading-snug break-words"
                            >
                              <span className="font-mono font-medium">
                                {mc.model}
                              </span>
                              {mc.scope === 'search' ? ' (Search)' : ''}: {kindText}{' '}
                              ({mc.cooldownRemainingSec}s)
                            </p>
                          );
                        })}
                      </div>
                    )}
                    {!key.lastError &&
                      (!key.modelCooldowns || key.modelCooldowns.length === 0) &&
                      key.searchStatus === 'cooldown' && (
                        <p className="text-[10px] text-amber-800/90 dark:text-amber-300 leading-snug break-words">
                          Search Grounding: limit 429 (
                          {key.searchCooldownRemainingSec ?? 0}s) · Generowanie
                          skryptów: gotowe
                          {key.searchLastError ? ` — ${key.searchLastError}` : ''}
                        </p>
                      )}
                  </div>
                );
              })
            )}
          </div>
        </>
      ) : (
        <div className="text-xs text-slate-500 dark:text-slate-400 py-2">
          Ładowanie stanu limitów Gemini API...
        </div>
      )}

      {mode !== 'pip' && (showChromebookGuide || mode === 'standalone') && (
        <div className="pt-2.5 border-t border-slate-100 dark:border-slate-800 space-y-2 text-[11px] text-slate-600 dark:text-slate-300">
          <div className="flex flex-wrap items-center justify-between gap-2">
            {mode === 'popover' ? (
              <a
                href="/?widget=quota"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-2.5 py-1.5 font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-md transition-colors whitespace-nowrap"
              >
                <ExternalLink className="w-3 h-3" />
                Otwórz osobne okno w ChromeOS
              </a>
            ) : (
              <a
                href="/"
                className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white font-medium"
              >
                <ArrowLeft className="w-3 h-3" />
                Pełne studio
              </a>
            )}
            <PWAInstallButton compact />
          </div>
          <p className="text-[10px] text-slate-500 dark:text-slate-400 leading-relaxed">
            Na Chromebooku: otwórz osobne okno i kliknij{' '}
            <strong className="text-slate-700 dark:text-slate-200">
              Na pulpit
            </strong>{' '}
            (zawsze na wierzchu) lub w Chrome{' '}
            <strong className="text-slate-700 dark:text-slate-200">
              ⋮ → Prześlij, zapisz i udostępnij → Utwórz skrót… → „Otwórz jako okno”
            </strong>
            .
          </p>
        </div>
      )}
    </div>
  );

  if (standaloneWidget) {
    return (
      <div className="min-h-screen bg-slate-50 dark:bg-slate-950 flex items-center justify-center p-4 transition-colors">
        <div className="w-full max-w-md bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg p-4">
          {renderPanelBody('standalone')}
        </div>
        {pipWindow &&
          createPortal(renderPanelBody('pip'), pipWindow.document.body)}
      </div>
    );
  }

  return (
    <div ref={containerRef} className="relative shrink-0">
      <button
        type="button"
        onClick={() => {
          const nextOpen = !open;
          setOpen(nextOpen);
          if (nextOpen) void fetchQuotaStatus();
        }}
        aria-expanded={open}
        aria-label="Gemini Quota Status — podgląd użycia kluczy API i resetu limitów"
        className={`flex items-center gap-2 px-3 py-1.5 text-xs font-medium border rounded-lg transition-colors whitespace-nowrap shrink-0 tabular-nums focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 ${buttonToneClass}`}
      >
        <Gauge className="w-3.5 h-3.5 shrink-0" />
        <span className="hidden sm:inline font-semibold">
          Gemini Quota Status
        </span>
        <span
          className="hidden sm:inline text-slate-400 dark:text-slate-500"
          aria-hidden="true"
        >
          ·
        </span>
        <span>{summaryLabel}</span>
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Szczegóły Gemini Quota Status"
          className="absolute right-0 mt-2 w-80 sm:w-96 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg p-4 z-50"
        >
          {renderPanelBody('popover')}
        </div>
      )}

      {pipWindow &&
        createPortal(renderPanelBody('pip'), pipWindow.document.body)}
    </div>
  );
}
