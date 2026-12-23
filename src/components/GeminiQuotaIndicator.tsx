import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../utils/apiFetch.ts';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ArrowLeft,
  Database,
  ExternalLink,
  Gauge,
  History,
  Layers,
  Lock,
  Moon,
  PictureInPicture2,
  Play,
  RefreshCw,
  Sun,
  X,
} from 'lucide-react';
import {
  type DiagnosticAvailabilityStatus,
  type GeminiDiagnosticScope,
  type GeminiDiagnosticsHistoryResponse,
  type GeminiDiagnosticsSnapshot,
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

type PanelTab = 'summary' | 'projects' | 'history';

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

function formatDateTimePl(iso: string | null | undefined): string {
  if (!iso) return '—';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Date(parsed).toLocaleString('pl-PL', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

function getAvailabilityBadgeClass(status: DiagnosticAvailabilityStatus): string {
  switch (status) {
    case 'AVAILABLE':
      return 'bg-emerald-50 text-emerald-800 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800/70';
    case 'LIMITED':
      return 'bg-amber-50 text-amber-900 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800/70';
    case 'BLOCKED':
      return 'bg-red-50 text-red-800 border-red-200 dark:bg-red-950/60 dark:text-red-300 dark:border-red-900/70';
    case 'ERROR':
      return 'bg-orange-50 text-orange-900 border-orange-200 dark:bg-orange-950/60 dark:text-orange-300 dark:border-orange-800/70';
    default:
      return 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700';
  }
}

function formatErrorCategoryPl(category: string | null | undefined): string {
  switch (category) {
    case 'none':
      return 'OK';
    case 'invalid_request_or_config':
      return '400 błędne żądanie / konfiguracja';
    case 'auth_invalid_key':
      return '401 nieprawidłowy klucz';
    case 'permission_denied':
      return '403 brak uprawnień';
    case 'api_disabled':
      return '403 usługa wyłączona';
    case 'grounding_access_denied':
      return '403 brak Search Grounding';
    case 'model_access_denied':
      return '403 brak dostępu do modelu';
    case 'model_or_endpoint_unavailable':
      return '404 model/endpoint niedostępny';
    case 'limit_zero':
      return '429 limit=0';
    case 'rpd_exhausted':
      return '429 wyczerpane RPD';
    case 'rpm_exhausted':
      return '429 limit RPM';
    case 'tpm_exhausted':
      return '429 limit TPM';
    case 'quota_ambiguous':
      return '429 niepotwierdzona metryka';
    case 'google_transient_error':
      return '500/503 błąd przejściowy Google';
    case 'timeout':
      return 'Przekroczony timeout';
    case 'network_error':
      return 'Błąd sieci';
    case 'unknown_error':
      return 'Nieznany błąd';
    default:
      return category || '—';
  }
}

export function GeminiQuotaIndicator({
  refreshTrigger,
  standaloneWidget = false,
  theme,
  onToggleTheme,
}: GeminiQuotaIndicatorProps) {
  const [status, setStatus] = useState<GeminiQuotaStatusResponse | null>(null);
  const [diagnostics, setDiagnostics] = useState<GeminiDiagnosticsSnapshot | null>(null);
  const [historyData, setHistoryData] = useState<GeminiDiagnosticsHistoryResponse | null>(null);
  const [activeTab, setActiveTab] = useState<PanelTab>('summary');
  const [open, setOpen] = useState(standaloneWidget);
  const [loading, setLoading] = useState(false);
  const [diagLoading, setDiagLoading] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [probeRunning, setProbeRunning] = useState(false);
  const [probeNotice, setProbeNotice] = useState<{
    tone: 'ok' | 'error' | 'warn';
    text: string;
  } | null>(null);
  const [selectedScopes, setSelectedScopes] = useState<GeminiDiagnosticScope[]>([
    'standard',
    'search',
  ]);
  const [selectedModels, setSelectedModels] = useState<string[]>([
    'gemini-4-hydrogen',
  ]);
  const [historyOffset, setHistoryOffset] = useState(0);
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

  const fetchDiagnostics = useCallback(async () => {
    try {
      setDiagLoading(true);
      const res = await apiFetch('/api/quota-status/diagnostics', { cache: 'no-store' });
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (!res.ok || !contentType.includes('application/json')) return;
      const data = (await res.json()) as GeminiDiagnosticsSnapshot;
      setDiagnostics(data);
      if (data.availableModels.length > 0) {
        setSelectedModels((prev) => {
          const valid = prev.filter((m) => data.availableModels.includes(m));
          return valid.length > 0 ? valid : data.defaultModels;
        });
      }
    } catch {
      // Ignore transient network errors
    } finally {
      setDiagLoading(false);
    }
  }, []);

  const fetchHistory = useCallback(async (offset = 0) => {
    try {
      setHistoryLoading(true);
      const res = await apiFetch(
        `/api/quota-status/history?limit=10&offset=${Math.max(0, offset)}`,
        { cache: 'no-store' },
      );
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (!res.ok || !contentType.includes('application/json')) return;
      const data = (await res.json()) as GeminiDiagnosticsHistoryResponse;
      setHistoryData(data);
      setHistoryOffset(offset);
    } catch {
      // Ignore transient network errors
    } finally {
      setHistoryLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchQuotaStatus();
  }, [fetchQuotaStatus, refreshTrigger]);

  useEffect(() => {
    if (!open && !pipWindow && !standaloneWidget) return;
    if (activeTab === 'projects') {
      void fetchDiagnostics();
    } else if (activeTab === 'history') {
      void fetchHistory(historyOffset);
    }
  }, [open, pipWindow, standaloneWidget, activeTab, fetchDiagnostics, fetchHistory, historyOffset]);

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
        width: 460,
        height: 560,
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
      setShowChromebookGuide(true);
    }
  };

  const toggleScope = (scope: GeminiDiagnosticScope) => {
    setSelectedScopes((prev) => {
      if (prev.includes(scope)) {
        return prev.length > 1 ? prev.filter((s) => s !== scope) : prev;
      }
      return [...prev, scope];
    });
  };

  const toggleModel = (model: string) => {
    setSelectedModels((prev) => {
      if (prev.includes(model)) {
        return prev.length > 1 ? prev.filter((m) => m !== model) : prev;
      }
      return [...prev, model];
    });
  };

  const handleRunManualProbe = async () => {
    if (probeRunning || diagnostics?.lock.locked) return;
    setProbeRunning(true);
    setProbeNotice(null);
    try {
      const res = await apiFetch('/api/quota-status/probe', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: JSON.stringify({
          models: selectedModels,
          scopes: selectedScopes,
        }),
      });
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      const payload = contentType.includes('application/json')
        ? ((await res.json()) as {
            error?: string;
            snapshot?: GeminiDiagnosticsSnapshot;
            persistenceError?: string | null;
            run?: { summary?: Record<string, number>; status?: string };
            lock?: GeminiDiagnosticsSnapshot['lock'];
          })
        : {};

      if (res.status === 409) {
        setProbeNotice({
          tone: 'warn',
          text:
            payload.error ||
            'Inny test diagnostyczny już trwa w innej sesji lub instancji.',
        });
        if (payload.lock) {
          setDiagnostics((prev) =>
            prev ? { ...prev, lock: payload.lock! } : prev,
          );
        }
        return;
      }

      if (!res.ok) {
        setProbeNotice({
          tone: 'error',
          text: payload.error || `Błąd diagnostyki (HTTP ${res.status}).`,
        });
        return;
      }

      if (payload.snapshot) {
        setDiagnostics(payload.snapshot);
      } else {
        void fetchDiagnostics();
      }
      void fetchHistory(0);
      const s = payload.run?.summary;
      const summaryText = s
        ? `AVAILABLE: ${s.AVAILABLE ?? 0}, LIMITED: ${s.LIMITED ?? 0}, BLOCKED: ${s.BLOCKED ?? 0}, ERROR: ${s.ERROR ?? 0}, UNKNOWN: ${s.UNKNOWN ?? 0}`
        : 'Zakończono';
      setProbeNotice({
        tone: payload.persistenceError ? 'warn' : 'ok',
        text: payload.persistenceError
          ? `Diagnostyka zakończona (${summaryText}), ale zapis Supabase zgłosił błąd.`
          : `Diagnostyka zakończona — ${summaryText}.`,
      });
    } catch {
      setProbeNotice({
        tone: 'error',
        text: 'Nie udało się połączyć z endpointem diagnostyki.',
      });
    } finally {
      setProbeRunning(false);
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

  const isRefreshSpinning =
    activeTab === 'summary'
      ? loading
      : activeTab === 'projects'
      ? diagLoading
      : historyLoading;

  const handleManualRefresh = () => {
    void fetchQuotaStatus();
    if (activeTab === 'projects') void fetchDiagnostics();
    if (activeTab === 'history') void fetchHistory(historyOffset);
  };

  const renderSummaryTab = (mode: 'popover' | 'pip' | 'standalone') =>
    status ? (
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
                            {mc.scope === 'search' ? 'Search Grounding' : 'Standard'}:{' '}
                            {kindText} ({mc.cooldownRemainingSec}s)
                          </p>
                        );
                      })}
                    </div>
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
    );

  const renderProjectsTab = (mode: 'popover' | 'pip' | 'standalone') => {
    const locked = Boolean(probeRunning || diagnostics?.lock.locked);
    const availableModels = diagnostics?.availableModels ?? ['gemini-4-hydrogen'];
    return (
      <div className="space-y-2.5 text-xs">
        <div className="rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800/70 p-2.5 space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div className="text-[11px] text-slate-600 dark:text-slate-300 flex items-center gap-1.5 min-w-0">
              <Database className="w-3.5 h-3.5 shrink-0 text-slate-500 dark:text-slate-400" />
              <span className="truncate">
                {diagnostics
                  ? diagnostics.supabaseConfigured
                    ? diagnostics.supabaseReachable
                      ? 'Supabase: połączono'
                      : 'Supabase: błąd odczytu (RAM)'
                    : 'Supabase: brak (tryb RAM)'
                  : 'Sprawdzanie warstwy trwałej...'}
              </span>
            </div>
            {diagnostics && (
              <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400 shrink-0">
                {diagnostics.totalKeys} kluczy · {diagnostics.totalProjects} grup
              </span>
            )}
          </div>

          <div className="flex flex-wrap gap-1.5 text-[10px]">
            {availableModels.map((model) => {
              const active = selectedModels.includes(model);
              return (
                <button
                  key={model}
                  type="button"
                  disabled={locked}
                  onClick={() => toggleModel(model)}
                  className={`px-2 py-0.5 rounded border font-mono transition-colors ${
                    active
                      ? 'bg-emerald-600 text-white border-emerald-600'
                      : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                  } disabled:opacity-50`}
                >
                  {model}
                </button>
              );
            })}
            {(['standard', 'search'] as GeminiDiagnosticScope[]).map((scope) => {
              const active = selectedScopes.includes(scope);
              return (
                <button
                  key={scope}
                  type="button"
                  disabled={locked}
                  onClick={() => toggleScope(scope)}
                  className={`px-2 py-0.5 rounded border font-medium transition-colors ${
                    active
                      ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 border-slate-900 dark:border-slate-100'
                      : 'bg-white dark:bg-slate-900 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                  } disabled:opacity-50`}
                >
                  {scope === 'standard' ? 'Standard' : 'Search Grounding'}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            disabled={locked}
            onClick={() => void handleRunManualProbe()}
            className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-[11px] font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-400 dark:disabled:bg-slate-700 rounded-md transition-colors"
          >
            {locked ? (
              <>
                <Lock className="w-3.5 h-3.5" />
                <span>
                  {probeRunning
                    ? 'Trwa diagnostyka...'
                    : 'Test aktywny na innej sesji / instancji'}
                </span>
              </>
            ) : (
              <>
                <Play className="w-3.5 h-3.5" />
                <span>Uruchom diagnostykę</span>
              </>
            )}
          </button>

          <p className="text-[10px] leading-snug text-slate-500 dark:text-slate-400">
            Ręczne uruchomienie: <code className="font-mono">maxOutputTokens=1</code> nadal
            nalicza tokeny wejściowe promptu, a <strong>Search Grounding</strong> może
            mieć osobne limity i rozliczenia wyszukiwania.
          </p>
        </div>

        {probeNotice && (
          <div
            className={`text-[11px] rounded-lg px-2.5 py-1.5 border ${
              probeNotice.tone === 'ok'
                ? 'bg-emerald-50 text-emerald-900 border-emerald-200 dark:bg-emerald-950/50 dark:text-emerald-200 dark:border-emerald-800/70'
                : probeNotice.tone === 'warn'
                ? 'bg-amber-50 text-amber-900 border-amber-200 dark:bg-amber-950/50 dark:text-amber-200 dark:border-amber-800/70'
                : 'bg-red-50 text-red-900 border-red-200 dark:bg-red-950/50 dark:text-red-200 dark:border-red-900/70'
            }`}
          >
            {probeNotice.text}
          </div>
        )}

        {diagnostics?.persistenceError && (
          <div className="text-[10px] rounded-lg px-2.5 py-1.5 border border-amber-200 dark:border-amber-800/70 bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 flex items-start gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span className="break-words">{diagnostics.persistenceError}</span>
          </div>
        )}

        {diagnostics?.supabaseNote && !diagnostics.supabaseReachable && (
          <p className="text-[10px] text-slate-500 dark:text-slate-400">
            {diagnostics.supabaseNote}
          </p>
        )}

        <div
          className={`space-y-2 overflow-y-auto pr-0.5 ${
            mode === 'popover' ? 'max-h-64' : 'max-h-[360px]'
          }`}
        >
          {!diagnostics ? (
            <div className="text-slate-500 dark:text-slate-400 py-2">
              Ładowanie grup projektów...
            </div>
          ) : diagnostics.projects.length === 0 ? (
            <div className="text-slate-500 dark:text-slate-400 py-2">
              Brak skonfigurowanych kluczy Gemini API w środowisku serwera.
            </div>
          ) : (
            diagnostics.projects.map((group) => (
              <div
                key={group.quotaGroupId}
                className="rounded-lg border border-slate-200 dark:border-slate-800 p-2.5 space-y-2 bg-white dark:bg-slate-900"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-mono text-[11px] font-semibold text-slate-900 dark:text-slate-100 truncate">
                      {group.isProjectMapped && group.projectId
                        ? `Projekt: ${group.projectId}`
                        : `Niezmapowany (${group.quotaGroupId})`}
                    </div>
                    <div className="text-[10px] text-slate-500 dark:text-slate-400">
                      {group.sharedKeyCount}{' '}
                      {group.sharedKeyCount === 1 ? 'klucz' : 'klucze/y'} · ost. test:{' '}
                      {formatDateTimePl(group.lastCheckedAt)}
                    </div>
                  </div>
                  <div className="flex flex-col items-end gap-1 shrink-0 text-[10px] font-semibold">
                    <span
                      className={`px-1.5 py-0.5 rounded border ${getAvailabilityBadgeClass(
                        group.standardStatus,
                      )}`}
                    >
                      STD: {group.standardStatus}
                    </span>
                    <span
                      className={`px-1.5 py-0.5 rounded border ${getAvailabilityBadgeClass(
                        group.searchStatus,
                      )}`}
                    >
                      SRCH: {group.searchStatus}
                    </span>
                  </div>
                </div>

                {!group.isProjectMapped && (
                  <p className="text-[10px] text-amber-800 dark:text-amber-300 bg-amber-50 dark:bg-amber-950/40 rounded px-2 py-1">
                    Brak GEMINI_PROJECT_ID — limity mogą być współdzielone z innym kluczem.
                  </p>
                )}

                <div className="space-y-1.5 border-t border-slate-100 dark:border-slate-800 pt-1.5">
                  {group.keys.map((key) => (
                    <div key={key.envName} className="space-y-1">
                      <div className="flex items-center justify-between gap-2 text-[10px]">
                        <span className="font-mono font-medium text-slate-800 dark:text-slate-200 truncate">
                          {key.envName}
                          <span className="ml-1 text-slate-400 dark:text-slate-500">
                            #{key.keyFingerprint.slice(0, 6)}
                          </span>
                        </span>
                        <span className="text-slate-500 dark:text-slate-400 shrink-0 tabular-nums">
                          {key.activeCooldownSec > 0
                            ? `cooldown ${key.activeCooldownSec}s`
                            : 'brak cooldownu'}
                        </span>
                      </div>

                      {key.results.length > 0 && (
                        <div className="space-y-1 pl-2 border-l border-slate-200 dark:border-slate-700">
                          {key.results.map((r) => (
                            <div
                              key={r.id}
                              className="text-[10px] text-slate-600 dark:text-slate-300 space-y-0.5"
                            >
                              <div className="flex items-center justify-between gap-1.5">
                                <span className="font-mono truncate">
                                  {r.model} · {r.scope === 'search' ? 'Search' : 'Std'}
                                </span>
                                <span
                                  className={`px-1 py-0.2 rounded border text-[9px] font-semibold shrink-0 ${getAvailabilityBadgeClass(
                                    r.availabilityStatus,
                                  )}`}
                                >
                                  {r.availabilityStatus}
                                </span>
                              </div>
                              {r.errorCategory !== 'none' && (
                                <div className="text-[9px] text-slate-500 dark:text-slate-400 break-words">
                                  {formatErrorCategoryPl(r.errorCategory)}
                                  {r.providerRetryDelaySec !== null
                                    ? ` · retryDelay API: ${r.providerRetryDelaySec}s`
                                    : r.localCooldownSec
                                    ? ` · bufor lokalny: ${r.localCooldownSec}s`
                                    : ''}
                                  {r.quotaMetric ? ` · ${r.quotaMetric}` : ''}
                                </div>
                              )}
                              {r.unconfirmedLimitNote && (
                                <div className="text-[9px] text-amber-700 dark:text-amber-300 break-words">
                                  {r.unconfirmedLimitNote}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    );
  };

  const renderHistoryTab = (mode: 'popover' | 'pip' | 'standalone') => (
    <div className="space-y-2 text-xs">
      <div className="flex items-center justify-between text-[10px] text-slate-500 dark:text-slate-400">
        <span>
          Źródło:{' '}
          <strong className="text-slate-700 dark:text-slate-200">
            {historyData?.source === 'supabase' ? 'Supabase' : 'Pamięć RAM'}
          </strong>
        </span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={historyOffset === 0 || historyLoading}
            onClick={() => void fetchHistory(Math.max(0, historyOffset - 10))}
            className="px-1.5 py-0.5 border border-slate-200 dark:border-slate-700 rounded disabled:opacity-40"
          >
            Nowsze
          </button>
          <button
            type="button"
            disabled={!historyData?.hasMore || historyLoading}
            onClick={() => void fetchHistory(historyOffset + 10)}
            className="px-1.5 py-0.5 border border-slate-200 dark:border-slate-700 rounded disabled:opacity-40"
          >
            Starsze
          </button>
        </div>
      </div>

      {historyData?.persistenceError && (
        <div className="text-[10px] rounded px-2 py-1 border border-amber-200 dark:border-amber-800/70 bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-200 break-words">
          {historyData.persistenceError}
        </div>
      )}

      <div
        className={`space-y-2 overflow-y-auto pr-0.5 ${
          mode === 'popover' ? 'max-h-72' : 'max-h-[380px]'
        }`}
      >
        {!historyData ? (
          <div className="text-slate-500 dark:text-slate-400 py-2">
            Ładowanie historii diagnostyki...
          </div>
        ) : historyData.runs.length === 0 ? (
          <div className="text-slate-500 dark:text-slate-400 py-2">
            Brak zapisanych przebiegów diagnostyki. Uruchom test ręcznie w zakładce Projekty.
          </div>
        ) : (
          historyData.runs.map((run) => {
            const runResults = historyData.results.filter((r) => r.runId === run.id);
            return (
              <div
                key={run.id}
                className="rounded-lg border border-slate-200 dark:border-slate-800 p-2 space-y-1.5 bg-white dark:bg-slate-900"
              >
                <div className="flex items-start justify-between gap-2 text-[10px]">
                  <div>
                    <div className="font-mono font-semibold text-slate-900 dark:text-slate-100">
                      {formatDateTimePl(run.startedAt)}
                    </div>
                    <div className="text-slate-500 dark:text-slate-400">
                      {run.triggeredBy} · {run.modelsChecked.join(', ')} ·{' '}
                      {run.scopesChecked.join('/')}
                    </div>
                  </div>
                  <span className="font-mono text-[9px] px-1.5 py-0.5 rounded bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 shrink-0">
                    {run.supabasePersisted ? 'DB' : 'RAM'} · {run.status}
                  </span>
                </div>
                <div className="text-[10px] font-mono text-slate-600 dark:text-slate-300 flex flex-wrap gap-x-2 gap-y-0.5">
                  <span className="text-emerald-700 dark:text-emerald-400">
                    OK:{run.summary.AVAILABLE}
                  </span>
                  <span className="text-amber-700 dark:text-amber-400">
                    LIM:{run.summary.LIMITED}
                  </span>
                  <span className="text-red-700 dark:text-red-400">
                    BLK:{run.summary.BLOCKED}
                  </span>
                  <span className="text-orange-700 dark:text-orange-400">
                    ERR:{run.summary.ERROR}
                  </span>
                  <span>UNK:{run.summary.UNKNOWN}</span>
                </div>
                {runResults.length > 0 && (
                  <div className="space-y-1 pt-1 border-t border-slate-100 dark:border-slate-800">
                    {runResults.slice(0, 14).map((r) => (
                      <div
                        key={r.id}
                        className="flex items-center justify-between gap-2 text-[9px] text-slate-600 dark:text-slate-300"
                      >
                        <span className="font-mono truncate">
                          {r.envName} ({r.projectId || 'unmapped'}) · {r.model} ·{' '}
                          {r.scope === 'search' ? 'Search' : 'Std'}
                        </span>
                        <span
                          className={`px-1 rounded border font-semibold shrink-0 ${getAvailabilityBadgeClass(
                            r.availabilityStatus,
                          )}`}
                        >
                          {r.availabilityStatus}
                          {r.httpStatus ? ` ${r.httpStatus}` : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );

  const renderPanelBody = (mode: 'popover' | 'pip' | 'standalone') => (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2 pb-2 border-b border-slate-100 dark:border-slate-800">
        <div className="min-w-0">
          <h3 className="text-xs font-display font-bold text-slate-900 dark:text-slate-100">
            Gemini Quota Status
          </h3>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            Kolejka ({status?.windowSec ?? 60}s) i diagnostyka projektów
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
            onClick={handleManualRefresh}
            aria-label="Odśwież status limitów Gemini"
            className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white rounded-md hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
          >
            <RefreshCw
              className={`w-3.5 h-3.5 ${isRefreshSpinning ? 'animate-spin' : ''}`}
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

      <div className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-[11px] font-medium">
        <button
          type="button"
          onClick={() => setActiveTab('summary')}
          className={`inline-flex items-center justify-center gap-1 py-1 rounded-md transition-colors ${
            activeTab === 'summary'
              ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-sm'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
          }`}
        >
          <Gauge className="w-3 h-3" />
          <span>Podsumowanie</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('projects')}
          className={`inline-flex items-center justify-center gap-1 py-1 rounded-md transition-colors ${
            activeTab === 'projects'
              ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-sm'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
          }`}
        >
          <Layers className="w-3 h-3" />
          <span>Projekty</span>
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('history')}
          className={`inline-flex items-center justify-center gap-1 py-1 rounded-md transition-colors ${
            activeTab === 'history'
              ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-sm'
              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
          }`}
        >
          <History className="w-3 h-3" />
          <span>Historia</span>
        </button>
      </div>

      {activeTab === 'summary' && renderSummaryTab(mode)}
      {activeTab === 'projects' && renderProjectsTab(mode)}
      {activeTab === 'history' && renderHistoryTab(mode)}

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
        <div className="w-full max-w-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg p-4">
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
          className="absolute right-0 mt-2 w-80 sm:w-[440px] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-lg p-4 z-50"
        >
          {renderPanelBody('popover')}
        </div>
      )}

      {pipWindow &&
        createPortal(renderPanelBody('pip'), pipWindow.document.body)}
    </div>
  );
}
