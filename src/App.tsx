import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Bot, Clapperboard, FileDown, LogOut, Mic, Moon, Newspaper, Smartphone, Sparkles, Sun, Tag } from 'lucide-react';
import {
  type AffiliateOffer,
  type AssembledVideoResult,
  type CaptionRenderMode,
  type CaptionStyle,
  type CtaDecisionMode,
  type FailoverNotice,
  type GeneratedScript,
  type GeneratedTtsResult,
  type HandyOfferEntry,
  type HandyOffersCatalogState,
  type HookFormula,
  type MatchedOfferResult,
  type MatchedStockVideoClip,
  type NewsItem,
  type OfferCatalogState,
  type OfferCategory,
  type OfferDecisionSnapshot,
  type OfferIntegrationMode,
  type OfferSelectionSource,
  type OfferSnapshotCandidate,
  type SavedScriptEntry,
  type SceneCountMode,
  type ScriptTtsState,
  type StockMatchState,
  type StockSceneClip,
  type VideoFormat,
} from './types.ts';
import { NewsSidebar } from './components/NewsSidebar.tsx';
import { MobileFlowPreview } from './components/MobileFlowPreview.tsx';
import { GeminiQuotaIndicator } from './components/GeminiQuotaIndicator.tsx';
import { OperatorLoginScreen } from './components/OperatorLoginScreen.tsx';
import { PWAInstallButton } from './components/PWAInstallButton.tsx';
import {
  apiFetch,
  getOperatorSessionToken,
  onOperatorSessionExpired,
  setOperatorSessionToken,
} from './utils/apiFetch.ts';
import { DEFAULT_CAPTION_STYLE } from './utils/captionStyle.ts';
import { importWithRetry, lazyWithRetry } from './utils/lazyWithRetry.ts';
import {
  evaluatePreRenderQa,
  evaluateRetentionQa,
  hasConcreteNumericToken,
} from './utils/scriptQa.ts';

const OfferCatalogModal = lazyWithRetry(() =>
  import('./components/OfferCatalogModal.tsx').then(({ OfferCatalogModal: Modal }) => ({
    default: Modal,
  })),
);
const LiveVoiceDrawer = lazyWithRetry(() =>
  import('./components/LiveVoiceDrawer.tsx').then(({ LiveVoiceDrawer: Drawer }) => ({
    default: Drawer,
  })),
);
const ManusAssistantDrawer = lazyWithRetry(() =>
  import('./components/ManusAssistantDrawer.tsx').then(({ ManusAssistantDrawer: Drawer }) => ({
    default: Drawer,
  })),
);
const ScriptWorkbench = lazyWithRetry(() =>
  import('./components/ScriptWorkbench.tsx').then(({ ScriptWorkbench: Workbench }) => ({
    default: Workbench,
  })),
);
const loadAuthModule = () => importWithRetry(() => import('./utils/auth.ts'));
import {
  buildDriveAssetFilename,
  DriveApiError,
  saveGoogleDocForNotebookLmFallback,
  uploadAssembledShortToGoogleDrive,
  uploadScriptBundleToGoogleDrive,
  type DriveMp4UploadResult,
  type DriveUploadResult,
} from './utils/drive.ts';
import {
  exportScriptToNotebookLm,
  formatScriptForGoogleFlowNotebook,
  NotebookLmApiError,
} from './utils/notebooklm.ts';

const SCRIPT_HISTORY_STORAGE_KEY = 'bankier_flow_script_history_v1';
const THEME_STORAGE_KEY = 'bankier_flow_theme_v1';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function parseJsonResponse(res: Response): Promise<any> {
  const raw = await res.text();
  const trimmed = raw.trim();
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const looksLikeHtml =
    contentType.includes('text/html') ||
    /^<(?:!doctype|html|head|body)\b/i.test(trimmed);

  try {
    return trimmed ? JSON.parse(trimmed) : {};
  } catch {
    if (looksLikeHtml) {
      throw new Error(
        res.ok
          ? `Serwer zwrócił stronę HTML zamiast danych JSON (HTTP ${res.status}). Odśwież stronę lub odczekaj kilka sekund i spróbuj ponownie.`
          : `Błąd serwera lub proxy (HTTP ${res.status} — zwrócono HTML zamiast JSON). Odśwież stronę lub spróbuj ponownie.`,
      );
    }
    throw new Error(
      res.ok
        ? `Serwer zwrócił nieprawidłową odpowiedź JSON (HTTP ${res.status}). Spróbuj ponownie.`
        : `Błąd serwera HTTP ${res.status}. Odczekaj chwilę i spróbuj ponownie.`,
    );
  }
}

async function fetchWithTransientRetry(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const res = await apiFetch(input, init);
  const method = (init?.method || 'GET').toUpperCase();
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const shouldRetry =
    method === 'GET' &&
    (res.status === 502 ||
      res.status === 503 ||
      res.status === 504 ||
      (res.ok && contentType.includes('text/html')));

  if (!shouldRetry) return res;
  await new Promise((resolve) => setTimeout(resolve, 700));
  return apiFetch(input, init);
}

function loadInitialTheme(): 'light' | 'dark' {
  try {
    if (document.documentElement.classList.contains('dark')) return 'dark';
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    // ignore
  }
  return 'light';
}

function loadInitialScriptHistory(): SavedScriptEntry[] {
  try {
    const raw = localStorage.getItem(SCRIPT_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SavedScriptEntry[]) : [];
  } catch {
    return [];
  }
}

function useSyncedTheme() {
  const [theme, setTheme] = useState<'light' | 'dark'>(() => loadInitialTheme());

  useEffect(() => {
    const isDark = theme === 'dark';
    document.documentElement.classList.toggle('dark', isDark);
    try {
      localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // ignore
    }
  }, [theme]);

  const toggleTheme = () => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  };

  return { theme, toggleTheme };
}

function QuotaWidgetShell() {
  const { theme, toggleTheme } = useSyncedTheme();
  return (
    <GeminiQuotaIndicator
      refreshTrigger={0}
      standaloneWidget
      theme={theme}
      onToggleTheme={toggleTheme}
    />
  );
}

export default function App() {
  const { theme, toggleTheme } = useSyncedTheme();
  const isQuotaWidgetMode =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('widget') === 'quota';

  const [authState, setAuthState] = useState<{
    status: 'checking' | 'unauthenticated' | 'authenticated';
    configured: boolean;
    username: string | null;
    serverError: string | null;
    sessionExpired: boolean;
  }>({
    status: 'checking',
    configured: true,
    username: null,
    serverError: null,
    sessionExpired: false,
  });

  const handleSessionExpired = useCallback(() => {
    setOperatorSessionToken(null);
    setAuthState((prev) =>
      prev.status === 'authenticated'
        ? {
            status: 'unauthenticated',
            configured: true,
            username: null,
            serverError: null,
            sessionExpired: true,
          }
        : prev,
    );
  }, []);

  useEffect(() => {
    let cancelled = false;
    const checkSession = async () => {
      try {
        const res = await fetch('/api/auth/session', {
          method: 'GET',
          credentials: 'same-origin',
          cache: 'no-store',
        });
        const data = (await res.json().catch(() => ({}))) as {
          configured?: boolean;
          authenticated?: boolean;
          username?: string;
          error?: string;
        };
        if (cancelled) return;
        if (res.status === 503 || data.configured === false) {
          setAuthState({
            status: 'unauthenticated',
            configured: false,
            username: null,
            serverError: data.error || null,
            sessionExpired: false,
          });
          return;
        }
        if (res.ok && data.authenticated) {
          setAuthState({
            status: 'authenticated',
            configured: true,
            username: data.username || 'operator',
            serverError: null,
            sessionExpired: false,
          });
          return;
        }
        setAuthState({
          status: 'unauthenticated',
          configured: true,
          username: null,
          serverError: null,
          sessionExpired: false,
        });
      } catch {
        if (cancelled) return;
        setAuthState({
          status: 'unauthenticated',
          configured: false,
          username: null,
          serverError: 'Nie udało się sprawdzić statusu sesji logowania.',
          sessionExpired: false,
        });
      }
    };
    void checkSession();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (authState.status !== 'authenticated') return;
    return onOperatorSessionExpired(handleSessionExpired);
  }, [authState.status, handleSessionExpired]);

  const handleLogout = useCallback(async () => {
    const token = getOperatorSessionToken();
    try {
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      });
    } catch {
      // Proceed to clear local UI state even if network request fails
    }
    setOperatorSessionToken(null);
    setAuthState({
      status: 'unauthenticated',
      configured: true,
      username: null,
      serverError: null,
      sessionExpired: false,
    });
  }, []);

  if (authState.status === 'checking') {
    return (
      <div className="min-h-screen bg-[#F7F9FC] dark:bg-[#0B101B] text-slate-600 dark:text-slate-300 flex items-center justify-center px-4">
        <div className="text-sm font-medium">Sprawdzanie sesji operatora...</div>
      </div>
    );
  }

  if (authState.status !== 'authenticated') {
    return (
      <OperatorLoginScreen
        configured={authState.configured}
        serverError={authState.serverError}
        sessionExpired={authState.sessionExpired}
        theme={theme}
        onToggleTheme={toggleTheme}
        onAuthenticated={(username) =>
          setAuthState({
            status: 'authenticated',
            configured: true,
            username,
            serverError: null,
            sessionExpired: false,
          })
        }
      />
    );
  }

  if (isQuotaWidgetMode) {
    return <QuotaWidgetShell />;
  }

  return (
    <StudioApp
      operatorUsername={authState.username || 'operator'}
      onLogout={() => {
        void handleLogout();
      }}
    />
  );
}

function StudioApp({
  operatorUsername,
  onLogout,
}: {
  operatorUsername: string;
  onLogout: () => void;
}) {
  const [newsItems, setNewsItems] = useState<NewsItem[]>([]);
  const [newsLoading, setNewsLoading] = useState(true);
  const [newsError, setNewsError] = useState<string | null>(null);
  const [newsErrorContext, setNewsErrorContext] = useState<string | null>(null);
  const [newsFailover, setNewsFailover] = useState<FailoverNotice | null>(null);
  const [newsFallbackNotice, setNewsFallbackNotice] = useState<string | null>(null);
  const [searchingNews, setSearchingNews] = useState(false);
  const [isSearchResults, setIsSearchResults] = useState(false);
  const [activeNews, setActiveNews] = useState<NewsItem | null>(null);
  const [enrichingNewsId, setEnrichingNewsId] = useState<string | null>(null);
  const [manualSeedRequest, setManualSeedRequest] = useState<{
    title: string;
    url: string;
    seq: number;
  } | null>(null);

  const [catalog, setCatalog] = useState<OfferCatalogState | null>(null);
  const [handyOffers, setHandyOffers] = useState<HandyOfferEntry[]>([]);
  const [matchingHandyOffers, setMatchingHandyOffers] = useState<
    Array<{ offer: HandyOfferEntry; score: number; reason: string }>
  >([]);
  const [syncingOffers, setSyncingOffers] = useState(false);
  const [offerSyncError, setOfferSyncError] = useState<string | null>(null);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalogInitialTab, setCatalogInitialTab] = useState<'portal' | 'handy'>('portal');
  const [importingPortalToHandy, setImportingPortalToHandy] = useState(false);
  const [portalToHandyStatus, setPortalToHandyStatus] = useState<string | null>(null);
  const [previewMatch, setPreviewMatch] = useState<{
    offer: AffiliateOffer;
    score: number;
  } | null>(null);

  const [hookFormula, setHookFormula] = useState<HookFormula>('auto');
  const [videoFormat, setVideoFormat] = useState<VideoFormat>('auto');
  const [sceneCountMode, setSceneCountMode] = useState<SceneCountMode>('auto');
  const [offerMode, setOfferMode] = useState<OfferIntegrationMode>('bridge_and_comment');
  const [lockedOfferId, setLockedOfferId] = useState('');
  const [offerSelectionSource, setOfferSelectionSource] =
    useState<OfferSelectionSource>('auto_top_match');
  const manualOfferNewsIdRef = useRef<string | null>(null);
  const [captionMode, setCaptionMode] = useState<CaptionRenderMode>('karaoke_voiceover');
  const [captionStyle, setCaptionStyle] = useState<CaptionStyle>(DEFAULT_CAPTION_STYLE);

  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState<string | null>(null);
  const [genErrorContext, setGenErrorContext] = useState<string | null>(null);
  const [scriptHistory, setScriptHistory] = useState<SavedScriptEntry[]>(() =>
    loadInitialScriptHistory(),
  );
  const [activeScriptId, setActiveScriptId] = useState<string | null>(() => {
    const initial = loadInitialScriptHistory();
    return initial[0]?.id ?? null;
  });
  const [activeClipIndex, setActiveClipIndex] = useState<number>(1);

  const [driveUserEmail, setDriveUserEmail] = useState<string | null>(null);
  const [rememberedGoogleEmail, setRememberedGoogleEmail] = useState<string | null>(null);

  const [notebookSyncingId, setNotebookSyncingId] = useState<string | null>(null);
  const [notebookError, setNotebookError] = useState<{
    entryId: string;
    message: string;
    needsFallback?: boolean;
  } | null>(null);
  const [notebookWarning, setNotebookWarning] = useState<{
    entryId: string;
    message: string;
  } | null>(null);
  const [notebookNeedsAuthId, setNotebookNeedsAuthId] = useState<string | null>(null);
  const [notebookFallbackSavingId, setNotebookFallbackSavingId] = useState<string | null>(
    null,
  );

  const [liveAvailable, setLiveAvailable] = useState(false);
  const [liveOpen, setLiveOpen] = useState(false);
  const [manusOpen, setManusOpen] = useState(false);
  const [mobileTab, setMobileTab] = useState<'news' | 'studio' | 'preview'>('studio');
  const [quotaRefreshTrigger, setQuotaRefreshTrigger] = useState(0);
  const [assembledVideosByEntry, setAssembledVideosByEntry] = useState<
    Record<string, AssembledVideoResult>
  >({});
  const [assemblingByEntry, setAssemblingByEntry] = useState<
    Record<string, { loading: boolean; error?: string }>
  >({});
  const [ttsStateByEntry, setTtsStateByEntry] = useState<
    Record<string, ScriptTtsState>
  >({});
  const [stockStateByEntry, setStockStateByEntry] = useState<
    Record<string, StockMatchState>
  >({});
  const [uploadingMp4ToDriveByEntry, setUploadingMp4ToDriveByEntry] = useState<
    Record<string, boolean>
  >({});
  const [driveMp4ErrorByEntry, setDriveMp4ErrorByEntry] = useState<
    Record<string, string | null>
  >({});
  const ttsInFlightRef = useRef<Record<string, Promise<GeneratedTtsResult | null>>>({});
  const stockInFlightRef = useRef<Record<string, Promise<MatchedStockVideoClip[] | null>>>({});
  const { theme, toggleTheme } = useSyncedTheme();

  const getJobIdForEntry = (entryId: string): string => {
    const cleanId = entryId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 28);
    return `stock_${cleanId || Date.now().toString(36)}`;
  };

  const activeEntry =
    scriptHistory.find((entry) => entry.id === activeScriptId) ?? null;
  const script = activeEntry?.script ?? null;
  const activeAssembledVideo = activeEntry
    ? assembledVideosByEntry[activeEntry.id] ?? activeEntry.assembledVideo ?? null
    : null;
  const activeAssembleStatus = activeEntry
    ? assemblingByEntry[activeEntry.id] ?? { loading: false }
    : { loading: false };
  const activeTtsState: ScriptTtsState = activeEntry
    ? ttsStateByEntry[activeEntry.id] ??
      (activeEntry.ttsResult
        ? { status: 'ready', result: activeEntry.ttsResult, isStale: false }
        : { status: 'idle' })
    : { status: 'idle' };
  const activeStockState: StockMatchState = activeEntry
    ? stockStateByEntry[activeEntry.id] ??
      (activeEntry.matchedStockClips && activeEntry.matchedStockClips.length > 0
        ? {
            status: 'ready',
            jobId: activeEntry.stockJobId ?? getJobIdForEntry(activeEntry.id),
            clips: activeEntry.matchedStockClips,
            warnings: [],
            bundleDownloadUrl: activeEntry.stockBundleDownloadUrl,
          }
        : { status: 'idle', clips: [], warnings: [] })
    : { status: 'idle', clips: [], warnings: [] };

  useEffect(() => {
    try {
      localStorage.setItem(
        SCRIPT_HISTORY_STORAGE_KEY,
        JSON.stringify(scriptHistory.slice(0, 30)),
      );
    } catch {
      // Ignore storage quota overflow if large local images were attached
    }
  }, [scriptHistory]);

  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | null = null;

    void (async () => {
      try {
        const { initGoogleAuth } = await loadAuthModule();
        if (cancelled) return;
        unsubscribe = initGoogleAuth(
          (user) => {
            if (cancelled) return;
            const email = user.email ?? null;
            setDriveUserEmail(email);
            setRememberedGoogleEmail(email);
          },
          (user) => {
            if (cancelled) return;
            setDriveUserEmail(null);
            setRememberedGoogleEmail(user?.email ?? null);
          },
        );
      } catch {
        // Ignore auth init failures when offline or blocked in restricted iframes.
      }
    })();

    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, []);

  useEffect(() => {
    if (!activeEntry) return;
    const entryId = activeEntry.id;
    const jobId = activeEntry.stockJobId ?? getJobIdForEntry(entryId);
    let cancelled = false;

    void (async () => {
      try {
        const res = await fetchWithTransientRetry(`/api/assembly/job/${encodeURIComponent(jobId)}`);
        if (cancelled) return;
        if (res.status === 404) {
          setAssembledVideosByEntry((prev) => {
            if (!(entryId in prev)) return prev;
            const next = { ...prev };
            delete next[entryId];
            return next;
          });
          setTtsStateByEntry((prev) => {
            if (!(entryId in prev)) return prev;
            const next = { ...prev };
            delete next[entryId];
            return next;
          });
          setStockStateByEntry((prev) => {
            if (!(entryId in prev)) return prev;
            const next = { ...prev };
            delete next[entryId];
            return next;
          });
          setScriptHistory((prev) =>
            prev.map((item) =>
              item.id === entryId
                ? {
                    ...item,
                    stockJobId: undefined,
                    matchedStockClips: undefined,
                    stockBundleDownloadUrl: undefined,
                    assembledVideo: undefined,
                    ttsResult: undefined,
                  }
                : item,
            ),
          );
          return;
        }
        if (!res.ok) return;
        const data = (await parseJsonResponse(res)) as {
          exists?: boolean;
          hasStockScenes?: boolean;
          assembledVideo?: AssembledVideoResult | null;
          ttsFullAudioUrl?: string | null;
          ttsDurationSec?: number;
          ttsResult?: GeneratedTtsResult | null;
          renderStatus?: { status?: 'queued' | 'running' | 'completed' | 'failed'; error?: string } | null;
        };
        if (cancelled) return;

        if (!data.exists || !data.hasStockScenes) {
          setStockStateByEntry((prev) => {
            if (!(entryId in prev) || prev[entryId]?.status === 'matching') return prev;
            const next = { ...prev };
            delete next[entryId];
            return next;
          });
          if (activeEntry.matchedStockClips?.length || activeEntry.stockBundleDownloadUrl) {
            setScriptHistory((prev) =>
              prev.map((item) =>
                item.id === entryId && (item.matchedStockClips?.length || item.stockBundleDownloadUrl)
                  ? { ...item, matchedStockClips: undefined, stockBundleDownloadUrl: undefined }
                  : item,
              ),
            );
          }
        }

        if (data.assembledVideo) {
          const recoveredVideo = data.assembledVideo;
          setAssembledVideosByEntry((prev) => {
            if (prev[entryId]?.videoUrl === recoveredVideo.videoUrl) return prev;
            return { ...prev, [entryId]: recoveredVideo };
          });
          setScriptHistory((prev) =>
            prev.map((item) =>
              item.id === entryId && item.assembledVideo?.videoUrl !== recoveredVideo.videoUrl
                ? { ...item, stockJobId: jobId, assembledVideo: recoveredVideo }
                : item,
            ),
          );
        } else if (activeEntry.assembledVideo) {
          // Server files expired (TTL) — clear stale URL so user gets clean re-assemble action
          setAssembledVideosByEntry((prev) => {
            if (!(entryId in prev)) return prev;
            const next = { ...prev };
            delete next[entryId];
            return next;
          });
          setScriptHistory((prev) =>
            prev.map((item) =>
              item.id === entryId && item.assembledVideo
                ? { ...item, assembledVideo: undefined }
                : item,
            ),
          );
        }

        const recoveredTts: GeneratedTtsResult | null =
          data.ttsResult && data.ttsResult.fullAudioUrl
            ? data.ttsResult
            : data.ttsFullAudioUrl
            ? {
                jobId,
                voice: 'Charon',
                clips: [],
                fullAudioUrl: data.ttsFullAudioUrl,
                totalDurationSec:
                  data.ttsDurationSec || activeEntry.script.totalDurationSec || 20,
                isOneTake: true,
              }
            : null;

        const needsTtsHydration =
          Boolean(recoveredTts) &&
          (!activeEntry.ttsResult ||
            (activeEntry.ttsResult.clips.length === 0 && (recoveredTts?.clips.length || 0) > 0));

        if (recoveredTts && needsTtsHydration) {
          setTtsStateByEntry((prev) => {
            const current = prev[entryId]?.result;
            if (
              current?.fullAudioUrl === recoveredTts.fullAudioUrl &&
              (current.clips.length > 0 || recoveredTts.clips.length === 0)
            ) {
              return prev;
            }
            return {
              ...prev,
              [entryId]: { status: 'ready', result: recoveredTts, isStale: false },
            };
          });
          setScriptHistory((prev) =>
            prev.map((item) => {
              if (item.id !== entryId) return item;
              if (
                item.ttsResult?.fullAudioUrl === recoveredTts.fullAudioUrl &&
                (item.ttsResult.clips.length > 0 || recoveredTts.clips.length === 0)
              ) {
                return item;
              }
              return { ...item, stockJobId: jobId, ttsResult: recoveredTts };
            }),
          );
        }

        // Resume the original automatic pipeline after a page reload or interrupted
        // session: TTS may already be safely cached/locked while MP4 assembly never
        // started. Never launch a duplicate render or regenerate paid audio here.
        const resumableTts =
          recoveredTts ??
          activeEntry.ttsResult ??
          ttsStateByEntry[entryId]?.result ??
          null;
        const renderAlreadyHandled =
          Boolean(data.assembledVideo) ||
          data.renderStatus?.status === 'queued' ||
          data.renderStatus?.status === 'running' ||
          data.renderStatus?.status === 'completed' ||
          data.renderStatus?.status === 'failed';

        if (
          resumableTts?.fullAudioUrl &&
          !renderAlreadyHandled &&
          !assemblingByEntry[entryId]?.loading
        ) {
          void (async () => {
            try {
              let stockClips =
                stockStateByEntry[entryId]?.clips ??
                activeEntry.matchedStockClips ??
                [];
              // A complete local history entry does not prove that the server-side
              // job still has the corresponding stock files. If the job API reports
              // no stock scenes, force a fresh match instead of reusing stale URLs.
              if (
                data.hasStockScenes === false ||
                stockClips.length < activeEntry.script.clips.length
              ) {
                stockClips =
                  (await matchStockForEntry(entryId, activeEntry.script)) ?? [];
              }
              if (stockClips.length < activeEntry.script.clips.length) {
                setAssemblingByEntry((prev) => ({
                  ...prev,
                  [entryId]: {
                    loading: false,
                    error: 'Automatyczny montaż wznowiony, ale nie udało się odzyskać kompletu klipów 9:16.',
                  },
                }));
                return;
              }
              await assembleShortVideoForEntry(
                entryId,
                activeEntry.script,
                resumableTts,
                stockClips,
              );
            } catch (resumeErr) {
              setAssemblingByEntry((prev) => ({
                ...prev,
                [entryId]: {
                  loading: false,
                  error:
                    resumeErr instanceof Error
                      ? resumeErr.message
                      : 'Nie udało się wznowić automatycznego montażu MP4.',
                },
              }));
            }
          })();
        }
      } catch {
        // Non-fatal job recovery check
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeEntry?.id]);

  const loadNews = async (forceRefresh = false) => {
    setNewsLoading(true);
    setNewsError(null);
    setNewsErrorContext(null);
    try {
      const res = await fetchWithTransientRetry(
        `/api/news${forceRefresh ? `?refresh=1&t=${Date.now()}` : ''}`,
        { cache: 'no-store' },
      );
      const data = await parseJsonResponse(res);
      if (!res.ok) {
        setNewsErrorContext(
          data.contextSummary ||
            'Pobieranie i selekcja viralowych newsów z Bankier.pl pod Viral Shorts Strategy.',
        );
        throw new Error(data.error || 'Błąd pobierania wyborów AI.');
      }
      const items: NewsItem[] = data.items ?? [];
      setNewsItems(items);
      setNewsFailover(data.failoverNotice ?? null);
      setNewsFallbackNotice(data.fallbackNotice ?? null);
      setIsSearchResults(false);
      if (items.length > 0 && (!activeNews || forceRefresh || isSearchResults)) {
        handleSelectNews(items[0]);
      }
    } catch (err) {
      setNewsError(
        err instanceof Error ? err.message : 'Nie udało się pobrać wyborów AI z Bankier.pl.',
      );
    } finally {
      setNewsLoading(false);
      setQuotaRefreshTrigger((c) => c + 1);
    }
  };

  const loadOffers = async () => {
    try {
      const res = await fetchWithTransientRetry('/api/offers', { cache: 'no-store' });
      if (res.ok) {
        const data: OfferCatalogState = await parseJsonResponse(res);
        setCatalog(data);
      }
    } catch {
      // ignore initial catalog load error
    }
  };

  const loadHandyOffers = async () => {
    try {
      const res = await fetchWithTransientRetry('/api/handy-offers', { cache: 'no-store' });
      if (res.ok) {
        const data: HandyOffersCatalogState = await parseJsonResponse(res);
        setHandyOffers(Array.isArray(data?.offers) ? data.offers : []);
      }
    } catch {
      // ignore initial handy catalog load error
    }
  };

  useEffect(() => {
    void loadNews();
  }, []);

  useEffect(() => {
    void loadOffers();
    void loadHandyOffers();
  }, []);

  useEffect(() => {
    let active = true;
    apiFetch('/api/live/status')
      .then((res) => (res.ok ? res.json() : { enabled: false }))
      .then((data: { enabled?: unknown }) => {
        if (active) setLiveAvailable(data.enabled === true);
      })
      .catch(() => {
        if (active) setLiveAvailable(false);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!activeNews) {
      setPreviewMatch(null);
      return;
    }
    const controller = new AbortController();
    apiFetch('/api/offers/match-preview', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: activeNews.title,
        summary: activeNews.summary,
        category: activeNews.category,
      }),
      signal: controller.signal,
    })
      .then((r) => r.json())
      .then((data) => {
        const top = data.matches?.[0];
        setPreviewMatch(top && top.score > 0 ? top : null);
      })
      .catch(() => {
        // ignore abort
      });

    return () => controller.abort();
  }, [activeNews, catalog]);

  useEffect(() => {
    if (!activeNews) {
      setMatchingHandyOffers([]);
      return;
    }
    const controller = new AbortController();
    apiFetch('/api/handy-offers/match', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: activeNews.title,
        summary: activeNews.summary,
        category: activeNews.category,
        limit: 3,
      }),
      signal: controller.signal,
    })
      .then((r) => r.json())
      .then((data) => {
        setMatchingHandyOffers(Array.isArray(data?.matches) ? data.matches : []);
      })
      .catch(() => {
        // ignore abort
      });

    return () => controller.abort();
  }, [activeNews, handyOffers]);

  useEffect(() => {
    if (!activeNews) {
      setLockedOfferId('');
      setOfferSelectionSource('auto_top_match');
      manualOfferNewsIdRef.current = null;
      return;
    }
    if (manualOfferNewsIdRef.current === activeNews.id) {
      return;
    }
    const activeHandyTop = matchingHandyOffers.find((m) => m.offer?.enabled !== false);
    if (activeHandyTop) {
      setLockedOfferId(activeHandyTop.offer.id);
      setOfferSelectionSource('auto_top_match');
      return;
    }
    if (previewMatch?.offer && previewMatch.offer.enabled !== false && previewMatch.score > 0) {
      setLockedOfferId(previewMatch.offer.id);
      setOfferSelectionSource('auto_top_match');
      return;
    }
    setLockedOfferId('');
    setOfferSelectionSource('auto_top_match');
  }, [activeNews, matchingHandyOffers, previewMatch]);

  const handleSearchBankier = async (query: string) => {
    setSearchingNews(true);
    setNewsError(null);
    setNewsErrorContext(null);
    try {
      const res = await apiFetch('/api/news/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query }),
      });
      const data = await parseJsonResponse(res);
      if (!res.ok) {
        setNewsErrorContext(
          data.contextSummary ||
            `Wyszukiwanie tematów Bankier.pl dla zapytania: „${query}”.`,
        );
        throw new Error(data.error || 'Błąd wyszukiwania.');
      }
      const items: NewsItem[] = data.items ?? [];
      setNewsItems(items);
      setNewsFailover(data.failoverNotice ?? null);
      setNewsFallbackNotice(data.fallbackNotice ?? null);
      setIsSearchResults(true);
      if (items.length > 0) {
        handleSelectNews(items[0]);
      }
    } catch (err) {
      setNewsError(
        err instanceof Error ? err.message : 'Nie udało się wyszukać tematów.',
      );
    } finally {
      setSearchingNews(false);
      setQuotaRefreshTrigger((c) => c + 1);
    }
  };

  const triggerAutoEnrichNews = async (item: NewsItem) => {
    if (item.source === 'manual') return;
    const needsEnrich =
      item.contentStatus === 'title-only' ||
      !item.summary?.trim() ||
      !(item.articleFacts && item.articleFacts.length > 0);
    if (!needsEnrich) return;

    setEnrichingNewsId(item.id);
    try {
      const res = await apiFetch('/api/news/enrich', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ item }),
      });
      if (!res.ok) return;
      const data = (await res.json()) as { item?: NewsItem; enriched?: boolean };
      const updated = data?.item;
      if (!updated) return;

      setNewsItems((prev) =>
        prev.map((n) => (n.id === item.id ? { ...updated, id: item.id } : n)),
      );
      setActiveNews((curr) =>
        curr && curr.id === item.id ? { ...updated, id: item.id } : curr,
      );
    } catch {
      // Non-fatal auto-enrichment failure — backend gate and manual tab remain available
    } finally {
      setEnrichingNewsId((curr) => (curr === item.id ? null : curr));
    }
  };

  const handleSelectNews = (item: NewsItem) => {
    manualOfferNewsIdRef.current = null;
    setLockedOfferId('');
    setOfferSelectionSource('auto_top_match');
    setActiveNews(item);
    setGenError(null);
    setGenErrorContext(null);
    setMobileTab('studio');
    const matchingEntry = scriptHistory.find(
      (entry) =>
        (item.link && entry.articleUrl && entry.articleUrl === item.link) ||
        entry.articleTitle.trim().toLowerCase() === item.title.trim().toLowerCase(),
    );
    setActiveScriptId(matchingEntry ? matchingEntry.id : null);
    setActiveClipIndex(1);
    void triggerAutoEnrichNews(item);
  };

  const handleUseManualArticle = (title: string, text: string, url: string) => {
    const manual: NewsItem = {
      id: `manual-${Date.now()}`,
      title,
      summary: text,
      link: url,
      category: 'custom',
      publishedAt: new Date().toISOString(),
      source: 'manual',
    };
    handleSelectNews(manual);
  };

  const handleSyncOffersNow = async () => {
    setSyncingOffers(true);
    setOfferSyncError(null);
    try {
      const res = await apiFetch('/api/offers/sync', {
        method: 'POST',
        cache: 'no-store',
      });
      const data = await parseJsonResponse(res);
      if (!res.ok) {
        throw new Error(data?.error || `Błąd synchronizacji ofert (HTTP ${res.status}).`);
      }
      setCatalog(data as OfferCatalogState);
    } catch (err) {
      setOfferSyncError(
        err instanceof Error ? err.message : 'Nie udało się zsynchronizować ofert z portalem.',
      );
    } finally {
      setSyncingOffers(false);
    }
  };

  const handleToggleOffer = async (id: string) => {
    const res = await apiFetch(`/api/offers/${encodeURIComponent(id)}/toggle`, {
      method: 'PATCH',
    });
    if (res.ok) {
      setCatalog(await parseJsonResponse(res));
    }
  };

  const handleSelectOfferForGenerator = (offerId: string) => {
    if (!offerId) {
      manualOfferNewsIdRef.current = null;
      const topHandy = matchingHandyOffers.find((m) => m.offer?.enabled !== false);
      const topPortal =
        previewMatch?.offer && previewMatch.offer.enabled !== false && previewMatch.score > 0
          ? previewMatch.offer.id
          : '';
      setLockedOfferId(topHandy?.offer.id || topPortal || '');
      setOfferSelectionSource('auto_top_match');
      return;
    }

    manualOfferNewsIdRef.current = activeNews?.id ?? null;
    setLockedOfferId(offerId);
    setOfferSelectionSource('manual');
    setOfferMode((prev) => (prev === 'none' ? 'bridge_and_comment' : prev));
    if (activeEntry) {
      void handleUpdateOfferSnapshot({ ctaMode: 'product_card', offerId });
    }
  };

  const handleAddCustomOffer = async (payload: {
    title: string;
    category: OfferCategory;
    targetUrl: string;
    keyBenefit: string;
  }) => {
    const res = await apiFetch('/api/offers/custom', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      setCatalog(await parseJsonResponse(res));
    }
  };

  const handleDeleteCustomOffer = async (id: string) => {
    const res = await apiFetch(`/api/offers/custom/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (res.ok) {
      setCatalog(await parseJsonResponse(res));
    }
  };

  const handleApplyPastedSourceText = async (rawText: string, customUrl?: string) => {
    if (!activeNews) return;
    const targetId = activeNews.id;
    const res = await apiFetch('/api/news/parse-pasted', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: activeNews.title,
        rawText,
        url: customUrl || activeNews.link,
        publisherName: activeNews.publisherName,
      }),
    });
    const data = (await parseJsonResponse(res)) as {
      item?: NewsItem;
      handyMatches?: Array<{ offer: HandyOfferEntry; score: number; reason: string }>;
      error?: string;
    };
    if (!res.ok || !data?.item) {
      throw new Error(data?.error || 'Nie udało się wyciągnąć liczb z wklejonego tekstu.');
    }

    const parsed = data.item;
    const patchNews = (prevItem: NewsItem): NewsItem => ({
      ...prevItem,
      summary: parsed.summary,
      articleFacts: parsed.articleFacts,
      contentStatus: parsed.contentStatus ?? 'full',
      hasVerifiedNumbers: parsed.hasVerifiedNumbers ?? true,
      ...(customUrl?.trim() ? { link: customUrl.trim() } : {}),
      ...(parsed.publisherName ? { publisherName: parsed.publisherName } : {}),
    });

    setNewsItems((prev) => prev.map((n) => (n.id === targetId ? patchNews(n) : n)));
    setActiveNews((curr) => (curr && curr.id === targetId ? patchNews(curr) : curr));
    if (Array.isArray(data.handyMatches)) {
      setMatchingHandyOffers(data.handyMatches);
    }
    setGenError(null);
  };

  const handleUpsertHandyOffer = async (payload: Record<string, unknown>) => {
    const res = await apiFetch('/api/handy-offers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await parseJsonResponse(res);
    if (!res.ok) {
      throw new Error(data?.error || 'Nie udało się zapisać oferty podręcznej.');
    }
    setHandyOffers(Array.isArray(data?.offers) ? data.offers : []);
  };

  const handleParseHandyOfferText = async (payload: { rawText: string; bank?: string }) => {
    const res = await apiFetch('/api/handy-offers/parse-text', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await parseJsonResponse(res);
    if (!res.ok) {
      throw new Error(data?.error || 'Nie udało się odczytać parametrów z tekstu.');
    }
    return (data?.parsed ?? null) as Partial<HandyOfferEntry> | null;
  };

  const handleImportPortalToHandy = async (): Promise<number> => {
    setImportingPortalToHandy(true);
    setPortalToHandyStatus(null);
    try {
      const res = await apiFetch('/api/handy-offers/import-portal', { method: 'POST' });
      const data = await parseJsonResponse(res);
      if (!res.ok) {
        const message = data?.error || 'Nie udało się zaimportować ofert z portalu.';
        setPortalToHandyStatus(message);
        throw new Error(message);
      }
      setHandyOffers(Array.isArray(data?.offers) ? data.offers : []);
      const count = Number(data?.importedCount || 0);
      setPortalToHandyStatus(
        count > 0
          ? `Zaimportowano ${count} zweryfikowanych ofert do katalogu podręcznego AI.`
          : 'Wszystkie pasujące oferty portalu są już w katalogu podręcznym.',
      );
      return count;
    } finally {
      setImportingPortalToHandy(false);
    }
  };

  const handleToggleHandyOffer = async (id: string, field: 'enabled' | 'priority') => {
    const res = await apiFetch(`/api/handy-offers/${encodeURIComponent(id)}/toggle`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ field }),
    });
    if (res.ok) {
      const data = await parseJsonResponse(res);
      setHandyOffers(Array.isArray(data?.offers) ? data.offers : []);
    }
  };

  const handleDeleteHandyOffer = async (id: string) => {
    const res = await apiFetch(`/api/handy-offers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (res.ok) {
      const data = await parseJsonResponse(res);
      setHandyOffers(Array.isArray(data?.offers) ? data.offers : []);
      if (lockedOfferId === id) {
        manualOfferNewsIdRef.current = null;
        setLockedOfferId('');
        setOfferSelectionSource('auto_top_match');
      }
    }
  };

  const handleTrackAffiliateEvent = async (
    offerId: string,
    eventType: 'click' | 'impression' | 'script_use' = 'click',
    targetUrl?: string,
    meta?: {
      ctaMode?: CtaDecisionMode;
      categoryId?: string;
      calculatorId?: string;
      snapshotId?: string;
      canonicalUrl?: string;
    },
  ) => {
    try {
      const res = await apiFetch(`/api/offers/${encodeURIComponent(offerId)}/track`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          eventType,
          targetUrl,
          canonicalUrl: meta?.canonicalUrl || targetUrl,
          ctaMode: meta?.ctaMode,
          categoryId: meta?.categoryId,
          calculatorId: meta?.calculatorId,
          snapshotId: meta?.snapshotId,
        }),
      });
      if (res.ok) {
        setCatalog(await res.json());
      }
    } catch {
      // ignore non-fatal telemetry failure
    }
  };

  const autoSaveEntryToDrive = async (
    entry: SavedScriptEntry,
    accessToken: string,
  ): Promise<void> => {
    try {
      const s = entry.script;
      const clipBlocks = s.clips
        .map(
          (c) =>
            `[SCENA ${c.index} | ${c.startSec}s–${c.endSec}s | ${c.roleLabel}]\n` +
            `Format: Stock 9:16 Full HD (1080×1920) · ${c.targetDurationSec ?? Math.max(2, (c.endSec || 4) - (c.startSec || 0))}s\n` +
            `Kryteria wizualne: ${c.visualCriteriaPl || ''}\n` +
            `Zapytania stock (EN/PL): ${c.stockSearchQueries?.specific || ''}${c.stockSearchQueries?.metaphor ? ` | ${c.stockSearchQueries.metaphor}` : ''}${c.stockSearchQueries?.polishQuery ? ` | PL: ${c.stockSearchQueries.polishQuery}` : ''}\n` +
            `Napisy na ekranie (bez dźwięku): ${c.onScreenText}\n` +
            `Lektor (PL): ${c.voiceoverPl}`,
        )
        .join('\n\n----------------------------------------\n\n');
      const combinedVoiceover = s.clips.map((c) => c.voiceoverPl).join(' ');
      const offerBlock = s.matchedOffer
        ? `\n\n=== DOPASOWANA OFERTA AFILIACYJNA ===\n` +
          `Oferta: ${s.matchedOffer.title} (${s.matchedOffer.categoryLabel})\n` +
          `Mostek w scenie finałowej: ${s.matchedOffer.clip3BridgeLine}\n` +
          `Link partnerski: ${s.matchedOffer.targetUrl}\n` +
          `Przypięty komentarz:\n${s.matchedOffer.pinnedCommentText}`
        : '';
      const assetsBlock =
        entry.attachedAssets.length > 0
          ? `\n\n=== DOKLEJONE ZDJĘCIA I GRAFIKI OFERTY (9:16) ===\n` +
            entry.attachedAssets
              .map((a, idx) => {
                const clipInfo =
                  a.assignedClip === 'auto' ? 'Auto' : `Scena ${a.assignedClip}`;
                const driveName = buildDriveAssetFilename(a, idx);
                const urlInfo = a.url.startsWith('data:')
                  ? '(załączony plik obrazu 9:16)'
                  : a.url;
                return `- [${clipInfo} | 9:16] ${a.title} · Plik: ${driveName} · ${urlInfo}`;
              })
              .join('\n')
          : '';
      const readableContent =
        `SKRYPT 9:16 (${s.clips.length} SCEN): ${s.scriptTitle}\n` +
        `Czas całkowity: ${s.totalDurationSec}s | Formuła: ${s.hookAnalysis.formulaLabel} | Format: ${s.hookAnalysis.formatLabel}\n` +
        `Pełny lektor (PL):\n${combinedVoiceover}\n\n========================================\n\n${clipBlocks}${offerBlock}${assetsBlock}`;

      const jsonContent = JSON.stringify(
        {
          entryId: entry.id,
          createdAt: entry.createdAt,
          exportedAt: new Date().toISOString(),
          sourceArticle: { title: entry.articleTitle, url: entry.articleUrl || null },
          attachedOfferVisualAssets: entry.attachedAssets.map((a, idx) => ({
            title: a.title,
            mediaType: a.mediaType,
            aspectRatio: '9:16',
            dimensions: '1080x1920',
            sourceKind: a.sourceKind,
            domain: a.domain,
            driveFileName: buildDriveAssetFilename(a, idx),
            url: a.url.startsWith('data:')
              ? `local-file://${encodeURIComponent(a.title)}`
              : a.url,
            assignedClip: a.assignedClip,
          })),
          script: s,
        },
        null,
        2,
      );

      const result = await uploadScriptBundleToGoogleDrive({
        accessToken,
        scriptTitle: entry.script.scriptTitle,
        jsonContent,
        readableContent,
        attachedAssets: entry.attachedAssets,
      });
      handleScriptSavedToDrive(entry.id, result);
    } catch {
      // Non-fatal background backup — manual Drive button remains available
    }
  };

  const validateScriptForPaidTts = (targetScript: GeneratedScript) => {
    const orderedScenes = [...targetScript.clips].sort((a, b) => a.index - b.index);
    const normalizedClips = orderedScenes.map((c) => {
      const isOfferScene =
        c.dataOrigin === 'offer' ||
        c.sceneRole === 'market_example' ||
        c.sceneRole === 'conditions';
      const rawSrc = (c.sourceLabel || '').trim();
      const resolvedSourceLabel = isOfferScene
        ? !rawSrc || /bankier\.pl/i.test(rawSrc)
          ? 'Przykład rynkowy · Oferta partnerska'
          : rawSrc
        : c.role === 'fact' || c.role === 'proof' || c.role === 'context'
          ? rawSrc || targetScript.sourceLabel || 'Źródło: Bankier.pl'
          : undefined;
      return {
        index: c.index,
        targetDurationSec: c.targetDurationSec,
        voiceoverPl: c.voiceoverPl,
        onScreenText: c.onScreenText,
        role: c.role,
        sourceLabel: resolvedSourceLabel,
        ...(c.dataOrigin ? { dataOrigin: c.dataOrigin } : {}),
        ...(c.sceneRole ? { sceneRole: c.sceneRole } : {}),
        ...(Array.isArray(c.factIds) && c.factIds.length > 0 ? { factIds: c.factIds } : {}),
        ...(c.offerId ? { offerId: c.offerId } : {}),
        ...(c.calculationId ? { calculationId: c.calculationId } : {}),
        ...(Array.isArray(c.protectedFactNumbers) && c.protectedFactNumbers.length > 0
          ? { protectedFactNumbers: c.protectedFactNumbers }
          : {}),
        ...(c.protectedConditionSummary
          ? { protectedConditionSummary: c.protectedConditionSummary }
          : {}),
      };
    });

    const resolvedCtaMode =
      targetScript.offerDecisionSnapshot?.ctaMode ??
      targetScript.matchedOffer?.ctaMode ??
      targetScript.conversionContext?.ctaMode;

    const retentionQa = evaluateRetentionQa({
      clips: normalizedClips,
      hookFormula: targetScript.hookFormula ?? targetScript.hookAnalysis?.formulaUsed,
      videoFormat: targetScript.videoFormat ?? targetScript.hookAnalysis?.formatUsed,
      triggersUsed: targetScript.hookAnalysis?.triggersUsed,
      requireStrategyTags: true,
      ctaMode: resolvedCtaMode,
    });
    const preQa = evaluatePreRenderQa({
      clips: normalizedClips,
      hookFormula: targetScript.hookFormula ?? targetScript.hookAnalysis?.formulaUsed,
      videoFormat: targetScript.videoFormat ?? targetScript.hookAnalysis?.formatUsed,
      triggersUsed: targetScript.hookAnalysis?.triggersUsed,
      ctaMode: resolvedCtaMode,
      offerDecisionSnapshot: targetScript.offerDecisionSnapshot,
      schemaVersion: targetScript.schemaVersion,
      newsFacts: targetScript.newsFacts,
      structuredOffer: targetScript.structuredOffer,
      offerRelevance: targetScript.offerRelevance,
      calculation: targetScript.calculation,
      matchedOffer: targetScript.matchedOffer,
      scriptTitle: targetScript.scriptTitle,
      sourceLabel: targetScript.sourceLabel,
      socialMeta: targetScript.socialMeta,
    });

    const errors = [...new Set([...retentionQa.errors, ...preQa.errors])];
    if (normalizedClips.length < 4) {
      errors.push(`Short musi mieć co najmniej 4 sceny (obecnie ${normalizedClips.length}).`);
    }
    return {
      ok: retentionQa.passed && preQa.status !== 'blocked' && normalizedClips.length >= 4,
      errors,
      normalizedClips,
    };
  };

  const generateTtsForEntry = async (
    entryId: string,
    targetScript: GeneratedScript,
    explicitJobId?: string,
    options?: { forceRegenerate?: boolean; stockClipsCount?: number },
  ): Promise<GeneratedTtsResult | null> => {
    const existingPromise = ttsInFlightRef.current[entryId];
    if (existingPromise) {
      return existingPromise;
    }

    const currentState = ttsStateByEntry[entryId];
    const historyEntry = scriptHistory.find((item) => item.id === entryId);
    const cachedClientTts = currentState?.result ?? historyEntry?.ttsResult ?? null;
    // Hard 1-TTS-per-Short lock: once audio exists, NEVER call ElevenLabs/TTS again for this entry.
    if (cachedClientTts?.fullAudioUrl && cachedClientTts.clips.length > 0) {
      return { ...cachedClientTts, locked: true };
    }

    const qaGate = validateScriptForPaidTts(targetScript);
    if (!qaGate.ok) {
      setTtsStateByEntry((prev) => ({
        ...prev,
        [entryId]: {
          ...(prev[entryId] ?? {}),
          status: prev[entryId]?.result?.fullAudioUrl ? 'ready' : 'error',
          error: `Pominięto płatne generowanie lektora (ElevenLabs) — skrypt nie przeszedł QA: ${qaGate.errors.join(' ')}`,
        },
      }));
      return null;
    }

    const knownStockCount =
      options?.stockClipsCount ??
      stockStateByEntry[entryId]?.clips.length ??
      historyEntry?.matchedStockClips?.length ??
      0;
    if (knownStockCount < targetScript.clips.length) {
      setTtsStateByEntry((prev) => ({
        ...prev,
        [entryId]: {
          ...(prev[entryId] ?? {}),
          status: prev[entryId]?.result?.fullAudioUrl ? 'ready' : 'error',
          error:
            'Pominięto płatne generowanie lektora (ElevenLabs) — najpierw dopasuj i pobierz wszystkie klipy wideo 9:16.',
        },
      }));
      return null;
    }

    const jobId =
      explicitJobId ||
      stockStateByEntry[entryId]?.jobId ||
      historyEntry?.stockJobId ||
      cachedClientTts?.jobId ||
      getJobIdForEntry(entryId);

    setTtsStateByEntry((prev) => ({
      ...prev,
      [entryId]: {
        ...(prev[entryId] ?? {}),
        status: 'loading',
        error: undefined,
      },
    }));

    const task = (async (): Promise<GeneratedTtsResult | null> => {
      try {
        const resolvedCtaMode =
          targetScript.offerDecisionSnapshot?.ctaMode ??
          targetScript.matchedOffer?.ctaMode ??
          targetScript.conversionContext?.ctaMode;
        const res = await apiFetch('/api/tts/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jobId,
            voice: 'Charon',
            videoFormat: targetScript.videoFormat ?? targetScript.hookAnalysis?.formatUsed,
            hookFormula: targetScript.hookFormula ?? targetScript.hookAnalysis?.formulaUsed,
            triggersUsed: targetScript.hookAnalysis?.triggersUsed,
            ctaMode: resolvedCtaMode,
            schemaVersion: targetScript.schemaVersion,
            newsFacts: targetScript.newsFacts,
            structuredOffer: targetScript.structuredOffer,
            offerRelevance: targetScript.offerRelevance,
            calculation: targetScript.calculation,
            matchedOffer: targetScript.matchedOffer,
            offerDecisionSnapshot: targetScript.offerDecisionSnapshot,
            socialMeta: targetScript.socialMeta,
            forceRegenerate: false,
            clips: qaGate.normalizedClips.map((c) => ({
              clipIndex: c.index,
              text: c.voiceoverPl,
              role: c.role,
              onScreenText: c.onScreenText,
              targetDurationSec: c.targetDurationSec,
              sourceLabel: c.sourceLabel,
              ...(c.dataOrigin ? { dataOrigin: c.dataOrigin } : {}),
              ...(c.sceneRole ? { sceneRole: c.sceneRole } : {}),
              ...(c.factIds ? { factIds: c.factIds } : {}),
              ...(c.offerId ? { offerId: c.offerId } : {}),
              ...(c.calculationId ? { calculationId: c.calculationId } : {}),
              ...(c.protectedFactNumbers ? { protectedFactNumbers: c.protectedFactNumbers } : {}),
              ...(c.protectedConditionSummary
                ? { protectedConditionSummary: c.protectedConditionSummary }
                : {}),
            })),
          }),
        });
        const data = await parseJsonResponse(res);
        if (!res.ok) {
          throw new Error(
            data.error || 'Nie udało się automatycznie wygenerować lektora PL.',
          );
        }

        const parsed = data as GeneratedTtsResult;
        setTtsStateByEntry((prev) => ({
          ...prev,
          [entryId]: {
            status: 'ready',
            result: parsed,
            isStale: false,
          },
        }));
        setScriptHistory((prev) =>
          prev.map((item) =>
            item.id === entryId
              ? { ...item, stockJobId: parsed.jobId || jobId, ttsResult: parsed }
              : item,
          ),
        );
        return parsed;
      } catch (err) {
        setTtsStateByEntry((prev) => ({
          ...prev,
          [entryId]: {
            ...(prev[entryId] ?? {}),
            status: prev[entryId]?.result?.fullAudioUrl ? 'ready' : 'error',
            error:
              err instanceof Error
                ? err.message
                : 'Nie udało się wygenerować lektora PL.',
          },
        }));
        return null;
      } finally {
        delete ttsInFlightRef.current[entryId];
        setQuotaRefreshTrigger((c) => c + 1);
      }
    })();

    ttsInFlightRef.current[entryId] = task;
    return task;
  };

  const matchStockForEntry = async (
    entryId: string,
    targetScript: GeneratedScript,
  ): Promise<MatchedStockVideoClip[] | null> => {
    const existing = stockInFlightRef.current[entryId];
    if (existing) return existing;

    const jobId = getJobIdForEntry(entryId);

    setStockStateByEntry((prev) => ({
      ...prev,
      [entryId]: {
        status: 'matching',
        jobId,
        clips: [],
        warnings: [],
      },
    }));

    const task = (async (): Promise<MatchedStockVideoClip[] | null> => {
      try {
        const res = await apiFetch('/api/stock/auto-match-and-download', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jobId,
            script: targetScript,
          }),
        });
        const data = await parseJsonResponse(res);
        if (!res.ok) {
          const missingKeys = Array.isArray(data.missingKeys)
            ? (data.missingKeys as Array<'PIXABAY_API_KEY' | 'PEXELS_API_KEY'>)
            : undefined;
          setStockStateByEntry((prev) => ({
            ...prev,
            [entryId]: {
              status: 'error',
              jobId,
              clips: [],
              warnings: [],
              missingKeys,
              error:
                data.error ||
                'Nie udało się automatycznie dopasować i pobrać pionowych klipów 9:16.',
            },
          }));
          return null;
        }

        const matchedClips: MatchedStockVideoClip[] = Array.isArray(data.clips)
          ? data.clips
          : [];
        const warnings: string[] = Array.isArray(data.warnings) ? data.warnings : [];
        const resolvedJobId: string = data.jobId || jobId;
        const bundleUrl: string | undefined = data.bundleDownloadUrl;

        setStockStateByEntry((prev) => ({
          ...prev,
          [entryId]: {
            status: 'ready',
            jobId: resolvedJobId,
            clips: matchedClips,
            warnings,
            bundleDownloadUrl: bundleUrl,
          },
        }));

        setScriptHistory((prev) =>
          prev.map((item) =>
            item.id === entryId
              ? {
                  ...item,
                  stockJobId: resolvedJobId,
                  matchedStockClips: matchedClips,
                  stockBundleDownloadUrl: bundleUrl,
                }
              : item,
          ),
        );

        return matchedClips;
      } catch (err) {
        setStockStateByEntry((prev) => ({
          ...prev,
          [entryId]: {
            status: 'error',
            jobId,
            clips: [],
            warnings: [],
            error:
              err instanceof Error
                ? err.message
                : 'Nie udało się pobrać pionowych klipów stockowych.',
          },
        }));
        return null;
      } finally {
        delete stockInFlightRef.current[entryId];
        setQuotaRefreshTrigger((c) => c + 1);
      }
    })();

    stockInFlightRef.current[entryId] = task;
    return task;
  };

  const syncDriveLinkToServer = async (
    jobId: string,
    driveResult: DriveMp4UploadResult,
  ): Promise<void> => {
    try {
      await apiFetch(`/api/assembly/job/${encodeURIComponent(jobId)}/drive-link`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          driveFileId: driveResult.videoFileId,
          driveWebViewLink: driveResult.videoWebViewLink,
          driveFolderUrl: driveResult.shortsFolderWebViewLink,
          driveMetadataFileId: driveResult.metadataFileId,
          driveSyncedAt: driveResult.syncedAt,
        }),
      });
    } catch {
      // Non-fatal Drive metadata sync
    }
  };

  const uploadShortVideoToDriveForEntry = async (
    entryId: string,
    assembledVideo: AssembledVideoResult,
    targetScript: GeneratedScript,
    articleTitle?: string,
    articleUrl?: string,
    interactiveAuth = false,
  ): Promise<DriveMp4UploadResult | null> => {
    setDriveMp4ErrorByEntry((prev) => ({ ...prev, [entryId]: null }));
    setUploadingMp4ToDriveByEntry((prev) => ({ ...prev, [entryId]: true }));

    try {
      const { getCachedDriveToken, signInWithGoogleDrive, clearCachedDriveToken } =
        await loadAuthModule();
      let token = getCachedDriveToken();
      if (!token) {
        if (!interactiveAuth) {
          return null;
        }
        const authRes = await signInWithGoogleDrive();
        token = authRes.accessToken;
        setDriveUserEmail(authRes.user.email ?? 'Połączono');
      }

      let result: DriveMp4UploadResult;
      try {
        result = await uploadAssembledShortToGoogleDrive({
          accessToken: token,
          assembledVideo,
          script: targetScript,
          articleTitle,
          articleUrl,
        });
      } catch (firstErr) {
        const is401 =
          (firstErr instanceof DriveApiError && firstErr.status === 401) ||
          (firstErr instanceof Error && firstErr.message.includes('401'));
        if (is401) {
          clearCachedDriveToken();
          if (!interactiveAuth) {
            throw new Error(
              'Sesja Google wygasła podczas automatycznej wysyłki MP4. Kliknij „Połącz Google i wyślij MP4”.',
            );
          }
          const refreshed = await signInWithGoogleDrive();
          setDriveUserEmail(refreshed.user.email ?? 'Połączono');
          result = await uploadAssembledShortToGoogleDrive({
            accessToken: refreshed.accessToken,
            assembledVideo,
            script: targetScript,
            articleTitle,
            articleUrl,
          });
        } else {
          throw firstErr;
        }
      }

      const drivePatch = {
        driveFileId: result.videoFileId,
        driveWebViewLink: result.videoWebViewLink,
        driveFolderUrl: result.shortsFolderWebViewLink,
        driveMetadataFileId: result.metadataFileId,
        driveSyncedAt: result.syncedAt,
      };

      setAssembledVideosByEntry((prev) => {
        const current = prev[entryId] ?? assembledVideo;
        return {
          ...prev,
          [entryId]: { ...current, ...drivePatch },
        };
      });
      setScriptHistory((prev) =>
        prev.map((item) =>
          item.id === entryId
            ? {
                ...item,
                assembledVideo: item.assembledVideo
                  ? { ...item.assembledVideo, ...drivePatch }
                  : { ...assembledVideo, ...drivePatch },
              }
            : item,
        ),
      );
      void syncDriveLinkToServer(assembledVideo.jobId, result);
      return result;
    } catch (err) {
      setDriveMp4ErrorByEntry((prev) => ({
        ...prev,
        [entryId]:
          err instanceof Error
            ? err.message
            : 'Nie udało się wysłać pliku MP4 na Dysk Google.',
      }));
      return null;
    } finally {
      setUploadingMp4ToDriveByEntry((prev) => ({ ...prev, [entryId]: false }));
    }
  };

  const assembleShortVideoForEntry = async (
    entryId: string,
    targetScript: GeneratedScript,
    ttsResult: GeneratedTtsResult | null,
    stockClips: MatchedStockVideoClip[],
  ): Promise<AssembledVideoResult | null> => {
    if (stockClips.length === 0) return null;

    const historyMeta = scriptHistory.find((item) => item.id === entryId);
    const jobId =
      ttsResult?.jobId ||
      stockStateByEntry[entryId]?.jobId ||
      historyMeta?.stockJobId ||
      getJobIdForEntry(entryId);
    setAssemblingByEntry((prev) => ({
      ...prev,
      [entryId]: { loading: true },
    }));

    try {
      const orderedScenes = [...targetScript.clips].sort((a, b) => a.index - b.index);
      const renderClips = orderedScenes.map((clip) => {
        const matched =
          stockClips.find((s) => s.clipIndex === clip.index) ??
          stockClips[(clip.index - 1) % stockClips.length];
        const ttsSeg = ttsResult?.clips.find((t) => t.clipIndex === clip.index);
        const fallbackDur =
          clip.targetDurationSec ??
          (Math.max(2, (clip.endSec || 4) - (clip.startSec || 0)) || 3.8);

        return {
          index: clip.index,
          role: clip.role,
          sourceType: 'uploaded_video' as const,
          clipFilename: matched.localFilename,
          targetDurationSec: fallbackDur,
          onScreenText: clip.onScreenText,
          voiceoverPl: clip.voiceoverPl,
          sourceLabel:
            clip.dataOrigin === 'offer' ||
            clip.sceneRole === 'market_example' ||
            clip.sceneRole === 'conditions'
              ? !clip.sourceLabel || /bankier\.pl/i.test(clip.sourceLabel)
                ? 'Przykład rynkowy · Oferta partnerska'
                : clip.sourceLabel
              : clip.role === 'fact' || clip.role === 'proof' || clip.role === 'context'
                ? clip.sourceLabel || targetScript.sourceLabel || 'Źródło: Bankier.pl'
                : undefined,
          ...(clip.dataOrigin ? { dataOrigin: clip.dataOrigin } : {}),
          ...(clip.sceneRole ? { sceneRole: clip.sceneRole } : {}),
          ...(Array.isArray(clip.factIds) && clip.factIds.length > 0 ? { factIds: clip.factIds } : {}),
          ...(clip.offerId ? { offerId: clip.offerId } : {}),
          ...(clip.calculationId ? { calculationId: clip.calculationId } : {}),
          ...(Array.isArray(clip.protectedFactNumbers) && clip.protectedFactNumbers.length > 0
            ? { protectedFactNumbers: clip.protectedFactNumbers }
            : {}),
          ...(clip.protectedConditionSummary
            ? { protectedConditionSummary: clip.protectedConditionSummary }
            : {}),
          ...(clip.stockSearchQueries ? { stockSearchQueries: clip.stockSearchQueries } : {}),
          ...(clip.visualCriteriaPl ? { visualCriteriaPl: clip.visualCriteriaPl } : {}),
          ttsFilename: ttsSeg?.filename,
          keepOriginalAudio: false,
        };
      });

      const resolvedCtaMode =
        targetScript.offerDecisionSnapshot?.ctaMode ??
        targetScript.matchedOffer?.ctaMode ??
        targetScript.conversionContext?.ctaMode;
      const offerUrl =
        targetScript.offerDecisionSnapshot?.canonicalUrl ||
        targetScript.matchedOffer?.canonicalUrl ||
        targetScript.matchedOffer?.targetUrl ||
        targetScript.conversionContext?.canonicalUrl;
      const pinnedComment =
        targetScript.automationPack?.endScreenAndCards?.pinnedComment ||
        targetScript.matchedOffer?.pinnedCommentText;

      const res = await apiFetch('/api/assembly/render', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobId,
          clips: renderClips,
          burnCaptions: true,
          captionMode,
          captionStyle,
          showCtaBannerOnClip3: resolvedCtaMode !== 'neutral_cta',
          ctaDomainText: 'raport-finansowy24.pl',
          hookFormula: targetScript.hookFormula ?? targetScript.hookAnalysis?.formulaUsed,
          videoFormat: targetScript.videoFormat ?? targetScript.hookAnalysis?.formatUsed,
          triggersUsed: targetScript.hookAnalysis?.triggersUsed,
          ctaMode: resolvedCtaMode,
          offerDecisionSnapshot: targetScript.offerDecisionSnapshot,
          schemaVersion: targetScript.schemaVersion,
          newsFacts: targetScript.newsFacts,
          structuredOffer: targetScript.structuredOffer,
          offerRelevance: targetScript.offerRelevance,
          calculation: targetScript.calculation,
          matchedOffer: targetScript.matchedOffer,
          socialMeta: targetScript.socialMeta,
          publisherContext: {
            title: targetScript.socialMeta?.youtubeShorts?.title || targetScript.scriptTitle,
            scriptTitle: targetScript.scriptTitle,
            articleTitle: historyMeta?.articleTitle || targetScript.scriptTitle,
            articleUrl: historyMeta?.articleUrl,
            fullVoiceoverPl: targetScript.fullVoiceoverPl,
            socialMeta: targetScript.socialMeta,
            pinnedComment,
            offerUrl,
            ctaMode: resolvedCtaMode,
            ...(targetScript.offerLink ? { offerLink: targetScript.offerLink } : {}),
          },
        }),
      });
      const data = await parseJsonResponse(res);
      if (!res.ok) {
        throw new Error(data.error || 'Nie udało się zmontować wideo 9:16.');
      }

      let assembled: AssembledVideoResult | null =
        data?.assembledVideo ?? (data?.videoUrl ? (data as AssembledVideoResult) : null);
      if (res.status === 202 || data?.renderStatus) {
        for (let attempt = 0; attempt < 240; attempt += 1) {
          await new Promise((resolve) => window.setTimeout(resolve, 5000));
          const statusRes = await fetchWithTransientRetry(
            `/api/assembly/job/${encodeURIComponent(jobId)}`,
          );
          const statusData = await parseJsonResponse(statusRes);
          if (!statusRes.ok) {
            throw new Error(statusData.error || 'Nie udało się sprawdzić statusu montażu.');
          }
          if (statusData.renderStatus?.status === 'failed') {
            const renderError = String(statusData.renderStatus.error || 'Nie udało się zmontować wideo 9:16.');
            throw new Error(renderError.replace(/^QA_BLOCKED:\s*/, ''));
          }
          if (statusData.assembledVideo) {
            assembled = statusData.assembledVideo as AssembledVideoResult;
            break;
          }
        }
        if (!assembled) {
          throw new Error('Montaż trwa dłużej niż oczekiwano. Wynik pozostanie dostępny po odświeżeniu sesji.');
        }
      }
      if (!assembled) throw new Error('Serwer nie zwrócił gotowego pliku MP4.');
      setAssembledVideosByEntry((prev) => ({
        ...prev,
        [entryId]: assembled,
      }));
      setScriptHistory((prev) =>
        prev.map((item) =>
          item.id === entryId
            ? { ...item, stockJobId: assembled.jobId || jobId, assembledVideo: assembled }
            : item,
        ),
      );
      setAssemblingByEntry((prev) => ({
        ...prev,
        [entryId]: { loading: false },
      }));

      // Automatically back up finished 9:16 MP4 + publishing metadata to Google Drive if authenticated
      const { getCachedDriveToken } = await loadAuthModule();
      if (getCachedDriveToken() && !assembled.driveFileId) {
        void uploadShortVideoToDriveForEntry(
          entryId,
          assembled,
          targetScript,
          historyMeta?.articleTitle,
          historyMeta?.articleUrl,
          false,
        );
      }

      return assembled;
    } catch (err) {
      setAssemblingByEntry((prev) => ({
        ...prev,
        [entryId]: {
          loading: false,
          error:
            err instanceof Error
              ? err.message
              : 'Nie udało się złożyć finalnego pliku MP4 9:16.',
        },
      }));
      return null;
    }
  };

  const handleAssembleActiveEntry = async () => {
    if (!activeEntry) return;
    const qaGate = validateScriptForPaidTts(activeEntry.script);
    if (!qaGate.ok) {
      const msg = `Montaż i lektor zablokowane przez QA: ${qaGate.errors.join(' ')}`;
      setAssemblingByEntry((prev) => ({
        ...prev,
        [activeEntry.id]: { loading: false, error: msg },
      }));
      setTtsStateByEntry((prev) => ({
        ...prev,
        [activeEntry.id]: {
          ...(prev[activeEntry.id] ?? {}),
          status: prev[activeEntry.id]?.result?.fullAudioUrl ? 'ready' : 'error',
          error: msg,
        },
      }));
      return;
    }

    // 1. Always verify / fetch all 1080p vertical stock clips FIRST before paying for ElevenLabs TTS
    let stockClips =
      activeStockState.status === 'ready' &&
      activeStockState.clips.length >= activeEntry.script.clips.length
        ? activeStockState.clips
        : (await matchStockForEntry(activeEntry.id, activeEntry.script)) ?? [];

    if (stockClips.length < activeEntry.script.clips.length) {
      setTtsStateByEntry((prev) => ({
        ...prev,
        [activeEntry.id]: {
          ...(prev[activeEntry.id] ?? {}),
          status: prev[activeEntry.id]?.result?.fullAudioUrl ? 'ready' : 'error',
          error:
            'Pominięto płatne generowanie lektora (ElevenLabs), ponieważ nie udało się pobrać kompletu klipów 9:16.',
        },
      }));
      return;
    }

    const jobId =
      activeStockState.jobId ||
      activeEntry.stockJobId ||
      activeTtsState.result?.jobId ||
      getJobIdForEntry(activeEntry.id);

    let ttsRes: GeneratedTtsResult | null =
      activeTtsState.result?.fullAudioUrl && activeTtsState.result.clips.length > 0
        ? activeTtsState.result
        : null;

    if (!ttsRes) {
      ttsRes = await generateTtsForEntry(
        activeEntry.id,
        activeEntry.script,
        jobId,
        { forceRegenerate: false, stockClipsCount: stockClips.length },
      );
    }

    if (!ttsRes?.fullAudioUrl) {
      return;
    }

    await assembleShortVideoForEntry(
      activeEntry.id,
      activeEntry.script,
      ttsRes,
      stockClips,
    );
  };

  const handleGenerateScript = async () => {
    if (!activeNews) return;
    setGenerating(true);
    setGenError(null);
    setGenErrorContext(null);

    const ensureOneTakeAudio = async (
      entryId: string,
      targetScript: GeneratedScript,
      ttsResult: GeneratedTtsResult | null,
      stockClipsCount: number,
    ): Promise<GeneratedTtsResult | null> => {
      if (!ttsResult) return null;

      if (ttsResult.fullAudioUrl && ttsResult.isOneTake) {
        setTtsStateByEntry((prev) => ({
          ...prev,
          [entryId]: {
            status: 'ready',
            result: ttsResult,
            isStale: false,
          },
        }));
        return ttsResult;
      }

      const fullVoiceoverText =
        targetScript.clips
          .map((c) => c.voiceoverPl.trim())
          .filter(Boolean)
          .join(' ') || targetScript.fullVoiceoverPl;
      if (!fullVoiceoverText.trim()) return ttsResult;

      return generateTtsForEntry(entryId, targetScript, ttsResult.jobId, {
        stockClipsCount,
      });
    };

    try {
      const effectiveOfferId =
        offerMode === 'none'
          ? ''
          : lockedOfferId ||
            matchingHandyOffers.find((m) => m.offer?.enabled !== false)?.offer.id ||
            (previewMatch?.offer &&
            previewMatch.offer.enabled !== false &&
            previewMatch.score > 0
              ? previewMatch.offer.id
              : '');
      const effectiveOfferSource: OfferSelectionSource =
        manualOfferNewsIdRef.current === activeNews.id && lockedOfferId
          ? offerSelectionSource
          : 'auto_top_match';

      if (offerMode !== 'none' && !effectiveOfferId) {
        setGenErrorContext(
          `Brak aktywnej pasującej oferty (no_matching_offer) dla artykułu: „${activeNews.title}”.`,
        );
        throw new Error(
          'Brak aktywnej pasującej oferty w katalogu dla tego tematu (no_matching_offer). Nie podmieniam na obcy bank — wybierz ofertę ręcznie, dodaj ją w katalogu podręcznym albo ustaw „Bez oferty partnerskiej”.',
        );
      }

      const activeHandyList = handyOffers.filter((o) => o.enabled !== false);
      const res = await apiFetch('/api/generate-script', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          articleTitle: activeNews.title,
          articleText: activeNews.summary,
          articleUrl: activeNews.link,
          articleCategory: activeNews.category,
          ...(activeNews.articleFacts && activeNews.articleFacts.length > 0
            ? { articleFacts: activeNews.articleFacts }
            : {}),
          hookFormula,
          videoFormat,
          sceneCountMode,
          offerMode,
          ...(offerMode !== 'none'
            ? {
                offerId: effectiveOfferId,
                lockedOfferId: effectiveOfferId,
                offerSelectionSource: effectiveOfferSource,
              }
            : {}),
          ...(activeHandyList.length > 0
            ? { handyOffersContext: activeHandyList }
            : {}),
          selectedAssets: [],
          systemPromptDirective:
            'WYMÓG KRYTYCZNY CIĄGŁOŚCI I UNIKALNOŚCI SCEN (STANDARD: DOKŁADNIE 8 SCEN STOCKOWYCH 9:16): ' +
            'Każda scena musi przedstawiać unikalną akcję wizualną, wyraźnie inny temat/kadr pod pionowe wideo Full HD (1080×1920) oraz nową informację logicznie wynikającą z poprzedniej sceny. ' +
            'BEZWZGLĘDNY ZAKAZ powtórzeń między scenami: nie duplikuj opisów wizualnych visualCriteriaPl, zapytań stockSearchQueries ani zdań w voiceoverPl oraz napisach onScreenText. ' +
            'Scena 1: hak i otwarcie problemu; sceny środkowe: konkretne liczby, fakty i kontekst portfelowy; ostatnia scena: finałowy wniosek i przejście pod CTA raport-finansowy24.pl.',
        }),
      });
      const data = await parseJsonResponse(res);
      if (!res.ok) {
        setGenErrorContext(
          data.contextSummary ||
            `Generowanie skryptu 9:16 (formuła ${hookFormula}, format ${videoFormat}, sceny ${sceneCountMode}) dla artykułu: „${activeNews.title}”.`,
        );
        throw new Error(data.error || 'Błąd generowania skryptu.');
      }
      const generated = data as GeneratedScript;

      const newEntry: SavedScriptEntry = {
        id: `script-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        createdAt: new Date().toISOString(),
        articleTitle: activeNews.title,
        articleUrl: activeNews.link || undefined,
        script: generated,
        attachedAssets: [],
      };
      setScriptHistory((prev) => [newEntry, ...prev]);
      setActiveScriptId(newEntry.id);
      setActiveClipIndex(1);

      const sharedJobId = getJobIdForEntry(newEntry.id);
      void (async () => {
        const qaGate = validateScriptForPaidTts(newEntry.script);
        if (!qaGate.ok) {
          const qaMsg = `Pominięto płatne generowanie lektora (ElevenLabs) — skrypt nie przeszedł QA: ${qaGate.errors.join(' ')}`;
          setTtsStateByEntry((prev) => ({
            ...prev,
            [newEntry.id]: { status: 'error', error: qaMsg },
          }));
          setAssemblingByEntry((prev) => ({
            ...prev,
            [newEntry.id]: { loading: false, error: qaMsg },
          }));
          return;
        }

        // Strict sequence: match & download ALL 1080p vertical stock clips FIRST; NEVER call ElevenLabs if stock fails.
        const stockClips = await matchStockForEntry(newEntry.id, newEntry.script);
        if (!stockClips || stockClips.length < newEntry.script.clips.length) {
          setTtsStateByEntry((prev) => ({
            ...prev,
            [newEntry.id]: {
              ...(prev[newEntry.id] ?? {}),
              status: prev[newEntry.id]?.result?.fullAudioUrl ? 'ready' : 'error',
              error:
                'Pominięto płatne generowanie lektora (ElevenLabs), ponieważ dobór klipów wideo 9:16 nie powiódł się.',
            },
          }));
          return;
        }

        const initialTts = await generateTtsForEntry(
          newEntry.id,
          newEntry.script,
          sharedJobId,
          { stockClipsCount: stockClips.length },
        );
        const oneTakeResult = await ensureOneTakeAudio(
          newEntry.id,
          newEntry.script,
          initialTts,
          stockClips.length,
        );
        if (!oneTakeResult?.fullAudioUrl) {
          return;
        }

        await assembleShortVideoForEntry(
          newEntry.id,
          newEntry.script,
          oneTakeResult,
          stockClips,
        );
      })();

      if (generated.matchedOffer) {
        void loadOffers();
      }

      const { getCachedDriveToken } = await loadAuthModule();
      const cachedToken = getCachedDriveToken();
      if (cachedToken) {
        void syncEntryToNotebookLm(newEntry, cachedToken);
        void autoSaveEntryToDrive(newEntry, cachedToken);
      } else {
        setNotebookNeedsAuthId(newEntry.id);
        setNotebookError(null);
        setNotebookWarning(null);
      }
    } catch (err) {
      setGenError(
        err instanceof Error
          ? err.message
          : 'Nie udało się wygenerować skryptu przez Gemini API.',
      );
    } finally {
      setGenerating(false);
      setQuotaRefreshTrigger((c) => c + 1);
    }
  };

  const syncEntryToNotebookLm = async (
    entry: SavedScriptEntry,
    explicitToken?: string,
  ): Promise<boolean> => {
    const token =
      explicitToken ?? (await loadAuthModule()).getCachedDriveToken();
    if (!token) {
      setNotebookNeedsAuthId(entry.id);
      return false;
    }

    setNotebookNeedsAuthId((curr) => (curr === entry.id ? null : curr));
    setNotebookError((curr) => (curr?.entryId === entry.id ? null : curr));
    setNotebookWarning((curr) => (curr?.entryId === entry.id ? null : curr));
    setNotebookSyncingId(entry.id);

    try {
      const result = await exportScriptToNotebookLm({
        accessToken: token,
        entry,
        sourceArticle: {
          title: entry.articleTitle,
          url: entry.articleUrl,
        },
      });

      setScriptHistory((prev) =>
        prev.map((item) =>
          item.id === entry.id
            ? {
                ...item,
                notebookId: result.notebookId,
                notebookUrl: result.notebookUrl,
                notebookTitle: result.notebookTitle,
                notebookSyncedAt: result.syncedAt,
                notebookSourceCount: result.sourceCount,
              }
            : item,
        ),
      );

      if (result.warning) {
        setNotebookWarning({ entryId: entry.id, message: result.warning });
      }
      return true;
    } catch (err) {
      if (err instanceof NotebookLmApiError && err.status === 401) {
        setNotebookNeedsAuthId(entry.id);
      }

      if (err instanceof NotebookLmApiError && err.needsFallback && token) {
        try {
          const markdownContent = formatScriptForGoogleFlowNotebook({
            script: entry.script,
            attachedAssets: entry.attachedAssets,
            sourceArticle: {
              title: entry.articleTitle,
              url: entry.articleUrl,
            },
            createdAt: entry.createdAt,
          });
          const docResult = await saveGoogleDocForNotebookLmFallback({
            accessToken: token,
            scriptTitle: entry.script.scriptTitle,
            markdownContent,
          });
          setScriptHistory((prev) =>
            prev.map((item) =>
              item.id === entry.id
                ? { ...item, notebookFallbackDocUrl: docResult.webViewLink }
                : item,
            ),
          );
          setNotebookWarning({
            entryId: entry.id,
            message: `Zapisano gotowy arkusz jako Google Doc na Dysku (przyciski poniżej). Bezpośrednie API NotebookLM odmówiło dostępu: ${err.message}`,
          });
          return true;
        } catch {
          // Keep original NotebookLM error below if Google Doc fallback also fails
        }
      }

      setNotebookError({
        entryId: entry.id,
        message:
          err instanceof Error
            ? err.message
            : 'Nie udało się automatycznie zapisać skryptu w NotebookLM.',
        needsFallback:
          err instanceof NotebookLmApiError ? err.needsFallback : true,
      });
      return false;
    } finally {
      setNotebookSyncingId((curr) => (curr === entry.id ? null : curr));
    }
  };

  const handleSendEntryToNotebookLm = async (entry: SavedScriptEntry) => {
    setNotebookError(null);
    setNotebookWarning(null);
    let activeToken: string | null = null;
    try {
      const { getCachedDriveToken, signInWithGoogleDrive } =
        await loadAuthModule();
      let token = getCachedDriveToken();
      if (!token) {
        const authRes = await signInWithGoogleDrive();
        token = authRes.accessToken;
        setDriveUserEmail(authRes.user.email ?? 'Połączono');
      }
      activeToken = token;

      setNotebookNeedsAuthId(null);
      setNotebookSyncingId(entry.id);

      let result;
      try {
        result = await exportScriptToNotebookLm({
          accessToken: token,
          entry,
          sourceArticle: {
            title: entry.articleTitle,
            url: entry.articleUrl,
          },
        });
      } catch (firstErr) {
        if (firstErr instanceof NotebookLmApiError && firstErr.status === 401) {
          const refreshed = await signInWithGoogleDrive();
          setDriveUserEmail(refreshed.user.email ?? 'Połączono');
          activeToken = refreshed.accessToken;
          result = await exportScriptToNotebookLm({
            accessToken: refreshed.accessToken,
            entry,
            sourceArticle: {
              title: entry.articleTitle,
              url: entry.articleUrl,
            },
          });
        } else {
          throw firstErr;
        }
      }

      setScriptHistory((prev) =>
        prev.map((item) =>
          item.id === entry.id
            ? {
                ...item,
                notebookId: result.notebookId,
                notebookUrl: result.notebookUrl,
                notebookTitle: result.notebookTitle,
                notebookSyncedAt: result.syncedAt,
                notebookSourceCount: result.sourceCount,
              }
            : item,
        ),
      );
      if (result.warning) {
        setNotebookWarning({ entryId: entry.id, message: result.warning });
      }
    } catch (err) {
      if (err instanceof NotebookLmApiError && err.needsFallback && activeToken) {
        try {
          const markdownContent = formatScriptForGoogleFlowNotebook({
            script: entry.script,
            attachedAssets: entry.attachedAssets,
            sourceArticle: {
              title: entry.articleTitle,
              url: entry.articleUrl,
            },
            createdAt: entry.createdAt,
          });
          const docResult = await saveGoogleDocForNotebookLmFallback({
            accessToken: activeToken,
            scriptTitle: entry.script.scriptTitle,
            markdownContent,
          });
          setScriptHistory((prev) =>
            prev.map((item) =>
              item.id === entry.id
                ? { ...item, notebookFallbackDocUrl: docResult.webViewLink }
                : item,
            ),
          );
          setNotebookWarning({
            entryId: entry.id,
            message: `Zapisano gotowy arkusz jako Google Doc na Dysku (przyciski poniżej). Bezpośrednie API NotebookLM odmówiło dostępu: ${err.message}`,
          });
          return;
        } catch {
          // Fall through to showing error with fallback button
        }
      }

      setNotebookError({
        entryId: entry.id,
        message:
          err instanceof Error
            ? err.message
            : 'Nie udało się wysłać skryptu do NotebookLM.',
        needsFallback:
          err instanceof NotebookLmApiError ? err.needsFallback : true,
      });
    } finally {
      setNotebookSyncingId((curr) => (curr === entry.id ? null : curr));
    }
  };

  const handleSaveNotebookFallbackDoc = async (entry: SavedScriptEntry) => {
    setNotebookFallbackSavingId(entry.id);
    try {
      const { getCachedDriveToken, signInWithGoogleDrive } =
        await loadAuthModule();
      let token = getCachedDriveToken();
      if (!token) {
        const authRes = await signInWithGoogleDrive();
        token = authRes.accessToken;
        setDriveUserEmail(authRes.user.email ?? 'Połączono');
      }

      const markdownContent = formatScriptForGoogleFlowNotebook({
        script: entry.script,
        attachedAssets: entry.attachedAssets,
        sourceArticle: {
          title: entry.articleTitle,
          url: entry.articleUrl,
        },
        createdAt: entry.createdAt,
      });

      let docResult: { fileId: string; webViewLink: string };
      try {
        docResult = await saveGoogleDocForNotebookLmFallback({
          accessToken: token,
          scriptTitle: entry.script.scriptTitle,
          markdownContent,
        });
      } catch (firstErr) {
        const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
        if (msg.includes('401')) {
          const refreshed = await signInWithGoogleDrive();
          setDriveUserEmail(refreshed.user.email ?? 'Połączono');
          docResult = await saveGoogleDocForNotebookLmFallback({
            accessToken: refreshed.accessToken,
            scriptTitle: entry.script.scriptTitle,
            markdownContent,
          });
        } else {
          throw firstErr;
        }
      }

      setScriptHistory((prev) =>
        prev.map((item) =>
          item.id === entry.id
            ? { ...item, notebookFallbackDocUrl: docResult.webViewLink }
            : item,
        ),
      );
      setNotebookError((curr) => (curr?.entryId === entry.id ? null : curr));
      setNotebookNeedsAuthId((curr) => (curr === entry.id ? null : curr));
    } catch (err) {
      setNotebookError({
        entryId: entry.id,
        message:
          err instanceof Error
            ? err.message
            : 'Nie udało się zapisać dokumentu Google Doc dla NotebookLM.',
        needsFallback: true,
      });
    } finally {
      setNotebookFallbackSavingId((curr) => (curr === entry.id ? null : curr));
    }
  };

  const handleDriveAuthChange = async (email: string | null) => {
    setDriveUserEmail(email);
    setRememberedGoogleEmail(email);
    if (email && notebookNeedsAuthId) {
      const pending = scriptHistory.find((item) => item.id === notebookNeedsAuthId);
      const { getCachedDriveToken } = await loadAuthModule();
      const token = getCachedDriveToken();
      if (pending && token && !pending.notebookUrl) {
        void syncEntryToNotebookLm(pending, token);
      }
    }
  };

  const handleUpdateClip = (index: number, patch: Partial<StockSceneClip>) => {
    if (!activeScriptId) return;
    const hasLockedTts = Boolean(
      ttsStateByEntry[activeScriptId]?.result?.fullAudioUrl ||
        scriptHistory.find((item) => item.id === activeScriptId)?.ttsResult?.fullAudioUrl,
    );
    const sanitizedPatch: Partial<StockSceneClip> = hasLockedTts
      ? (({ voiceoverPl: _ignoredVoiceover, ...rest }) => rest)(patch)
      : patch;
    if (Object.keys(sanitizedPatch).length === 0) return;

    setScriptHistory((prev) =>
      prev.map((entry) => {
        if (entry.id !== activeScriptId) return entry;
        const updatedClips = entry.script.clips.map((c) =>
          c.index === index ? { ...c, ...sanitizedPatch } : c,
        );
        const firstClip = updatedClips.find((c) => c.index === 1) ?? updatedClips[0];
        const updatedHookText =
          index === 1 && sanitizedPatch.onScreenText !== undefined
            ? sanitizedPatch.onScreenText
            : entry.script.hookAnalysis.hookText;
        const resolvedCtaMode =
          entry.script.offerDecisionSnapshot?.ctaMode ??
          entry.script.matchedOffer?.ctaMode ??
          entry.script.conversionContext?.ctaMode;
        const nextRetentionQa = evaluateRetentionQa({
          clips: updatedClips,
          hookFormula: entry.script.hookFormula ?? entry.script.hookAnalysis.formulaUsed,
          videoFormat: entry.script.videoFormat ?? entry.script.hookAnalysis.formatUsed,
          triggersUsed: entry.script.hookAnalysis.triggersUsed,
          requireStrategyTags: true,
          ctaMode: resolvedCtaMode,
        });

        return {
          ...entry,
          script: {
            ...entry.script,
            retentionQa: nextRetentionQa,
            hookAnalysis:
              index === 1
                ? {
                    ...entry.script.hookAnalysis,
                    hookText: updatedHookText,
                    wordCount: nextRetentionQa.hookWordCount,
                    hasConcreteNumber: hasConcreteNumericToken(
                      `${firstClip?.voiceoverPl || ''} ${firstClip?.onScreenText || ''}`,
                    ),
                  }
                : entry.script.hookAnalysis,
            clips: updatedClips,
            fullVoiceoverPl: updatedClips.map((c) => c.voiceoverPl).join(' '),
          },
        };
      }),
    );
  };

  const [updatingSnapshot, setUpdatingSnapshot] = useState(false);

  const handleUpdateOfferSnapshot = async (patch: {
    ctaMode?: CtaDecisionMode;
    offerId?: string;
    categoryId?: string;
  }) => {
    if (!activeEntry) return;
    const entryId = activeEntry.id;
    setUpdatingSnapshot(true);
    try {
      const res = await apiFetch('/api/offers/snapshot-resolve', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          articleTitle: activeEntry.articleTitle || activeEntry.script.scriptTitle,
          articleSummary:
            activeEntry.script.groundedFactsSummary || activeNews?.summary || '',
          articleCategory: activeNews?.category,
          offerMode,
          ctaModeOverride: patch.ctaMode,
          lockedOfferId: patch.offerId,
          lockedCategoryId: patch.categoryId,
        }),
      });
      const data = await parseJsonResponse(res);
      if (!res.ok || !data?.snapshot) {
        throw new Error(data?.error || 'Nie udało się zaktualizować decyzji CTA.');
      }
      const nextSnapshot = data.snapshot as OfferDecisionSnapshot;
      const nextCandidates = (data.candidates || []) as OfferSnapshotCandidate[];
      const nextCanonicalUrl =
        nextSnapshot.canonicalUrl || 'https://raport-finansowy24.pl/savings';
      let nextLandingPath = '/savings';
      try {
        nextLandingPath = new URL(nextCanonicalUrl).pathname || '/savings';
      } catch {
        nextLandingPath = '/savings';
      }

      setScriptHistory((prev) =>
        prev.map((entry) => {
          if (entry.id !== entryId) return entry;
          const prevScript = entry.script;
          const nextMatchedOffer: MatchedOfferResult | null =
            nextSnapshot.ctaMode === 'neutral_cta'
              ? null
              : {
                  offerId:
                    nextSnapshot.offerId ||
                    nextSnapshot.calculatorId ||
                    nextSnapshot.categoryId ||
                    nextSnapshot.id,
                  title: nextSnapshot.displayLabel,
                  categoryLabel:
                    nextSnapshot.ctaMode === 'category_or_calculator_card'
                      ? 'Kalkulator i kategoria'
                      : 'Oferta partnerska',
                  targetUrl: nextCanonicalUrl,
                  canonicalUrl: nextCanonicalUrl,
                  internalTrackingUrl: nextSnapshot.internalTrackingUrl,
                  logoUrl: nextSnapshot.logoUrl,
                  ctaMode: nextSnapshot.ctaMode,
                  categoryId: nextSnapshot.categoryId,
                  calculatorId: nextSnapshot.calculatorId,
                  displayValue: nextSnapshot.displayValue,
                  displayBenefit: nextSnapshot.displayBenefit,
                  displayCta: nextSnapshot.displayCta,
                  snapshotId: nextSnapshot.id,
                  relevanceScore: nextSnapshot.fitScore,
                  relevanceReason: nextSnapshot.fitReason,
                  clip3BridgeLine: nextSnapshot.displayBenefit,
                  pinnedCommentText:
                    nextSnapshot.ctaMode === 'category_or_calculator_card'
                      ? `Policz i porównaj w narzędziu: ${nextSnapshot.displayLabel} 👉 ${nextCanonicalUrl}`
                      : `Sprawdź szczegóły oferty (${nextSnapshot.displayLabel}) 👉 ${nextCanonicalUrl}`,
                  ...((nextSnapshot.logoUrl || prevScript.matchedOffer?.logoUrl) &&
                  nextSnapshot.ctaMode === 'product_card'
                    ? { logoUrl: nextSnapshot.logoUrl || prevScript.matchedOffer?.logoUrl }
                    : {}),
                  ...(nextSnapshot.displayValue
                    ? {
                        highlights: [
                          nextSnapshot.displayValue,
                          nextSnapshot.displayBenefit,
                        ],
                      }
                    : {}),
                };

          const nextRetentionQa = evaluateRetentionQa({
            clips: prevScript.clips,
            hookFormula:
              prevScript.hookFormula ?? prevScript.hookAnalysis?.formulaUsed,
            videoFormat:
              prevScript.videoFormat ?? prevScript.hookAnalysis?.formatUsed,
            triggersUsed: prevScript.hookAnalysis?.triggersUsed,
            requireStrategyTags: true,
            ctaMode: nextSnapshot.ctaMode,
          });

          const nextAutomationPack = prevScript.automationPack
            ? {
                ...prevScript.automationPack,
                endScreenAndCards: {
                  ...prevScript.automationPack.endScreenAndCards,
                  endScreenCta:
                    nextSnapshot.ctaMode === 'neutral_cta'
                      ? 'Obserwuj kanał po codzienne analizy finansowe.'
                      : `${nextSnapshot.displayCta} — ${nextCanonicalUrl}`,
                  pinnedComment:
                    nextSnapshot.ctaMode === 'neutral_cta'
                      ? 'Napisz w komentarzu, jaki temat finansowy rozebrać w kolejnym odcinku.'
                      : nextMatchedOffer?.pinnedCommentText || nextCanonicalUrl,
                },
                blogPostOutline: {
                  ...prevScript.automationPack.blogPostOutline,
                  ctaUrl: nextCanonicalUrl,
                },
              }
            : undefined;

          return {
            ...entry,
            script: {
              ...prevScript,
              retentionQa: nextRetentionQa,
              offerDecisionSnapshot: nextSnapshot,
              offerCandidates:
                nextCandidates.length > 0
                  ? nextCandidates
                  : prevScript.offerCandidates,
              matchedOffer: nextMatchedOffer,
              ...(nextAutomationPack ? { automationPack: nextAutomationPack } : {}),
              conversionContext: {
                comparatorBaseUrl: 'https://raport-finansowy24.pl',
                landingPath: nextLandingPath,
                sourceTag: prevScript.conversionContext?.sourceTag || 'shorts',
                recommendedCategory:
                  nextSnapshot.categoryId ||
                  prevScript.conversionContext?.recommendedCategory ||
                  'savings',
                articleTitle:
                  prevScript.conversionContext?.articleTitle ||
                  entry.articleTitle ||
                  prevScript.scriptTitle,
                ctaMode: nextSnapshot.ctaMode,
                canonicalUrl: nextCanonicalUrl,
                categoryId: nextSnapshot.categoryId,
                calculatorId: nextSnapshot.calculatorId,
                snapshotId: nextSnapshot.id,
              },
            },
          };
        }),
      );

      if (nextSnapshot.ctaMode === 'neutral_cta') {
        setLockedOfferId('');
      } else if (nextSnapshot.offerId) {
        setLockedOfferId(nextSnapshot.offerId);
      }
    } catch (err) {
      setGenError(
        err instanceof Error ? err.message : 'Nie udało się zaktualizować karty CTA.',
      );
    } finally {
      setUpdatingSnapshot(false);
    }
  };

  const handleSelectCtaAlternative = (alt: {
    angleLabel: string;
    ctaOnScreenText: string;
    ctaVoiceoverPl: string;
    clip3BridgeLine: string;
  }) => {
    if (!activeScriptId) return;
    const hasLockedTts = Boolean(
      ttsStateByEntry[activeScriptId]?.result?.fullAudioUrl ||
        scriptHistory.find((item) => item.id === activeScriptId)?.ttsResult?.fullAudioUrl,
    );
    setScriptHistory((prev) =>
      prev.map((entry) => {
        if (entry.id !== activeScriptId) return entry;
        const lastIdx = entry.script.clips.length - 1;
        const updatedClips = entry.script.clips.map((c, idx) =>
          idx === lastIdx
            ? {
                ...c,
                onScreenText: alt.ctaOnScreenText,
                ...(hasLockedTts ? {} : { voiceoverPl: alt.ctaVoiceoverPl }),
              }
            : c,
        );
        const resolvedCtaMode =
          entry.script.offerDecisionSnapshot?.ctaMode ??
          entry.script.matchedOffer?.ctaMode ??
          entry.script.conversionContext?.ctaMode;
        const nextRetentionQa = evaluateRetentionQa({
          clips: updatedClips,
          hookFormula: entry.script.hookFormula ?? entry.script.hookAnalysis.formulaUsed,
          videoFormat: entry.script.videoFormat ?? entry.script.hookAnalysis.formatUsed,
          triggersUsed: entry.script.hookAnalysis.triggersUsed,
          requireStrategyTags: true,
          ctaMode: resolvedCtaMode,
        });
        return {
          ...entry,
          script: {
            ...entry.script,
            retentionQa: nextRetentionQa,
            clips: updatedClips,
            fullVoiceoverPl: updatedClips.map((c) => c.voiceoverPl).join(' '),
            matchedOffer: entry.script.matchedOffer
              ? {
                  ...entry.script.matchedOffer,
                  clip3BridgeLine: alt.clip3BridgeLine,
                }
              : null,
          },
        };
      }),
    );
  };

  const handleDeleteHistoryEntry = (id: string) => {
    setScriptHistory((prev) => {
      const remaining = prev.filter((e) => e.id !== id);
      if (activeScriptId === id) {
        setActiveScriptId(remaining[0]?.id ?? null);
      }
      return remaining;
    });
    setStockStateByEntry((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    setAssemblingByEntry((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  const handleScriptSavedToDrive = (
    entryId: string,
    driveResult: DriveUploadResult,
  ) => {
    setScriptHistory((prev) =>
      prev.map((entry) =>
        entry.id === entryId
          ? {
              ...entry,
              driveFolderId: driveResult.folderId,
              driveFolderUrl: driveResult.folderWebViewLink,
              driveRootFolderUrl: driveResult.rootFolderWebViewLink,
              driveScriptUrl: driveResult.scriptWebViewLink,
              driveUploadedImages: driveResult.uploadedImages,
            }
          : entry,
      ),
    );
  };

  return (
    <div className="studio-shell min-h-screen text-slate-900 dark:text-slate-100 flex flex-col transition-colors">
      {/* 3-Zone Top Bar Contract */}
      <header className="studio-topbar bg-white/90 dark:bg-[#0F1623]/90 backdrop-blur-md border-b border-slate-200/80 dark:border-slate-800/80 sticky top-0 z-30 transition-colors">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-8">
          <a
            href="#generator-panel"
            onClick={() => setMobileTab('studio')}
            className="text-[15px] font-display font-bold tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap shrink-0 flex items-center gap-2"
          >
            <span className="w-2 h-2 rounded-xs bg-emerald-600 dark:bg-emerald-500 shrink-0" aria-hidden="true" />
            <span>Bankier Stock Studio</span>
          </a>

          <nav className="hidden lg:flex items-center gap-7 text-xs font-medium text-slate-600 dark:text-slate-300">
            <a
              href="#news-panel"
              className="hover:text-slate-950 dark:hover:text-white transition-colors whitespace-nowrap shrink-0 py-1"
            >
              Tematy AI
            </a>
            <a
              href="#generator-panel"
              className="hover:text-slate-950 dark:hover:text-white transition-colors whitespace-nowrap shrink-0 py-1"
            >
              Reżyserka 9:16
            </a>
            <a
              href="#preview-9-16"
              className="hover:text-slate-950 dark:hover:text-white transition-colors whitespace-nowrap shrink-0 py-1"
            >
              Podgląd 9:16
            </a>
            {liveAvailable && (
              <button
                type="button"
                onClick={() => setLiveOpen(true)}
                className="inline-flex items-center gap-1.5 hover:text-slate-950 dark:hover:text-white transition-colors whitespace-nowrap shrink-0 py-1"
              >
                <Mic className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                Asystent Live
              </button>
            )}
            <button
              type="button"
              onClick={() => setManusOpen(true)}
              className="inline-flex items-center gap-1.5 rounded-md bg-emerald-50 px-2 py-1 text-emerald-700 transition-colors hover:bg-emerald-100 dark:bg-emerald-950/40 dark:text-emerald-300 dark:hover:bg-emerald-900/50"
            >
              <Bot className="h-3.5 w-3.5 shrink-0" />
              Asystent Manus
            </button>
          </nav>

          <div className="flex items-center gap-2 sm:gap-2.5 shrink-0">
            <button
              type="button"
              onClick={() => setManusOpen(true)}
              aria-label="Otwórz Asystenta Manus"
              title="Asystent Manus"
              className="lg:hidden h-9 w-9 min-[430px]:w-auto min-[430px]:px-2.5 inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200/80 dark:border-emerald-800/70 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 rounded-lg transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600"
            >
              <Bot className="w-4 h-4 shrink-0" />
              <span className="hidden min-[430px]:inline">Manus</span>
            </button>
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={theme === 'dark' ? 'Przełącz na tryb jasny' : 'Przełącz na tryb ciemny'}
              title={theme === 'dark' ? 'Tryb jasny' : 'Tryb ciemny'}
              className="w-9 h-9 inline-flex items-center justify-center text-slate-600 dark:text-slate-300 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-700/80 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white rounded-lg transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600"
            >
              {theme === 'dark' ? (
                <Sun className="w-4 h-4 text-amber-400" />
              ) : (
                <Moon className="w-4 h-4" />
              )}
            </button>
            <button
              type="button"
              onClick={() => {
                setCatalogInitialTab('portal');
                setCatalogOpen(true);
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white dark:text-slate-950 bg-slate-900 dark:bg-slate-100 hover:bg-slate-800 dark:hover:bg-white rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              <Tag className="w-3.5 h-3.5 shrink-0" />
              Katalog Ofert
            </button>
            <button
              type="button"
              onClick={onLogout}
              aria-label={`Wyloguj operatora (${operatorUsername})`}
              title={`Wyloguj (${operatorUsername})`}
              className="h-9 w-9 sm:w-auto sm:px-3 inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-700/80 hover:bg-rose-50 hover:text-rose-700 hover:border-rose-200 dark:hover:bg-rose-950/40 dark:hover:text-rose-300 dark:hover:border-rose-900/70 rounded-lg transition-colors whitespace-nowrap shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600"
            >
              <LogOut className="w-3.5 h-3.5 shrink-0" />
              <span className="hidden sm:inline">Wyloguj</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main 3-Column Studio Workspace */}
      <main className="studio-main flex-1 max-w-[1440px] w-full mx-auto px-3.5 sm:px-6 pt-5 sm:pt-7 pb-24 lg:pb-8">
        <div className="studio-grid grid grid-cols-1 lg:grid-cols-[276px_minmax(0,1fr)_276px] xl:grid-cols-[308px_minmax(0,1fr)_308px] gap-4 xl:gap-6 items-start">
          <div className={mobileTab === 'news' ? 'block' : 'hidden lg:block'}>
            <NewsSidebar
              items={newsItems}
              loading={newsLoading}
              error={newsError}
              errorContext={newsErrorContext}
              failoverNotice={newsFailover}
              fallbackNotice={newsFallbackNotice}
              selectedId={activeNews?.id ?? null}
              onSelectItem={handleSelectNews}
              onRefresh={() => void loadNews(true)}
              onSearchBankier={handleSearchBankier}
              searching={searchingNews}
              isSearchResults={isSearchResults}
              onResetToAiChoices={() => void loadNews(false)}
              onUseManualArticle={handleUseManualArticle}
              requestedManualSeed={manualSeedRequest}
            />
          </div>

          <div className={mobileTab === 'studio' ? 'block min-w-0' : 'hidden lg:block min-w-0'}>
            <Suspense
              fallback={
                <div className="rounded-xl border border-slate-200 dark:border-slate-800 p-6 text-sm text-slate-500 dark:text-slate-400">
                  Ładowanie studia skryptu…
                </div>
              }
            >
              <ScriptWorkbench
              activeNews={activeNews}
              enrichingActiveNews={Boolean(activeNews && enrichingNewsId === activeNews.id)}
              onRequestManualInput={() => {
                if (!activeNews) return;
                setManualSeedRequest({
                  title: activeNews.title,
                  url: activeNews.link || '',
                  seq: Date.now(),
                });
                setMobileTab('news');
                if (typeof window !== 'undefined') {
                  window.setTimeout(() => {
                    document.getElementById('news-panel')?.scrollIntoView({
                      behavior: 'smooth',
                      block: 'start',
                    });
                  }, 60);
                }
              }}
              onApplyPastedSourceText={handleApplyPastedSourceText}
            offers={catalog?.offers ?? []}
            handyOffers={handyOffers}
            matchingHandyOffers={matchingHandyOffers}
            onOpenHandyCatalog={() => {
              setCatalogInitialTab('handy');
              setCatalogOpen(true);
            }}
            previewMatch={previewMatch}
            hookFormula={hookFormula}
            onHookFormulaChange={setHookFormula}
            videoFormat={videoFormat}
            onVideoFormatChange={setVideoFormat}
            sceneCountMode={sceneCountMode}
            onSceneCountModeChange={setSceneCountMode}
            offerMode={offerMode}
            onOfferModeChange={setOfferMode}
            lockedOfferId={lockedOfferId}
            onLockedOfferIdChange={handleSelectOfferForGenerator}
            captionMode={captionMode}
            onCaptionModeChange={setCaptionMode}
            captionStyle={captionStyle}
            onCaptionStyleChange={setCaptionStyle}
            generating={generating}
            error={genError}
            errorContext={genErrorContext}
            script={script}
            activeEntry={activeEntry}
            scriptHistory={scriptHistory}
            onSelectHistoryEntry={(id) => {
              setActiveScriptId(id);
              setActiveClipIndex(1);
              const selectedEntry = scriptHistory.find((e) => e.id === id);
              if (selectedEntry) {
                const matchedItem = newsItems.find(
                  (n) =>
                    (selectedEntry.articleUrl && n.link && selectedEntry.articleUrl === n.link) ||
                    n.title.trim().toLowerCase() ===
                      selectedEntry.articleTitle.trim().toLowerCase(),
                );
                if (matchedItem) setActiveNews(matchedItem);
              }
            }}
            onDeleteHistoryEntry={handleDeleteHistoryEntry}
            onGenerate={handleGenerateScript}
            onUpdateClip={handleUpdateClip}
            onSelectCtaAlternative={handleSelectCtaAlternative}
            activeClipIndex={activeClipIndex}
            onSelectClip={setActiveClipIndex}
            onScriptSavedToDrive={handleScriptSavedToDrive}
            driveUserEmail={driveUserEmail}
            rememberedGoogleEmail={rememberedGoogleEmail}
            onDriveAuthChange={handleDriveAuthChange}
            notebookSyncingId={notebookSyncingId}
            notebookError={notebookError}
            notebookWarning={notebookWarning}
            notebookNeedsAuthId={notebookNeedsAuthId}
            notebookFallbackSavingId={notebookFallbackSavingId}
            onSyncNotebookLm={(entry) => void handleSendEntryToNotebookLm(entry)}
            onSaveNotebookFallbackDoc={(entry) => void handleSaveNotebookFallbackDoc(entry)}
            onDismissNotebookError={() => setNotebookError(null)}
            onDismissNotebookWarning={() => setNotebookWarning(null)}
            onTrackAffiliateEvent={(offerId, eventType, targetUrl, meta) =>
              void handleTrackAffiliateEvent(offerId, eventType, targetUrl, meta)
            }
            onUpdateOfferSnapshot={(patch) => {
              void handleUpdateOfferSnapshot(patch);
            }}
            updatingSnapshot={updatingSnapshot}
            assembledVideo={activeAssembledVideo}
            assembling={activeAssembleStatus.loading}
            assembleError={activeAssembleStatus.error ?? null}
            stockState={activeStockState}
            ttsState={activeTtsState}
            onRetryStockMatch={() => {
              if (!activeEntry) return;
              void matchStockForEntry(activeEntry.id, activeEntry.script);
            }}
            onRegenerateTts={() => {
              if (!activeEntry || activeTtsState.result?.fullAudioUrl) return;
              void generateTtsForEntry(
                activeEntry.id,
                activeEntry.script,
                activeStockState.jobId ||
                  activeEntry.stockJobId ||
                  activeTtsState.result?.jobId ||
                  getJobIdForEntry(activeEntry.id),
                {
                  forceRegenerate: false,
                  stockClipsCount: activeStockState.clips.length,
                },
              );
            }}
            onAssembleVideo={() => {
              void handleAssembleActiveEntry();
            }}
            uploadingMp4ToDrive={
              activeEntry ? Boolean(uploadingMp4ToDriveByEntry[activeEntry.id]) : false
            }
            driveMp4Error={
              activeEntry ? driveMp4ErrorByEntry[activeEntry.id] ?? null : null
            }
            onUploadMp4ToDrive={() => {
              if (!activeEntry || !activeAssembledVideo) return;
              void uploadShortVideoToDriveForEntry(
                activeEntry.id,
                activeAssembledVideo,
                activeEntry.script,
                activeEntry.articleTitle,
                activeEntry.articleUrl,
                true,
              );
            }}
            onClearDriveMp4Error={() => {
              if (!activeEntry) return;
              setDriveMp4ErrorByEntry((prev) => ({ ...prev, [activeEntry.id]: null }));
            }}
              />
            </Suspense>
          </div>

          <div
            className={`${
              mobileTab === 'preview' ? 'block' : 'hidden lg:block'
            } space-y-4 lg:sticky lg:top-[4.5rem]`}
          >
            <MobileFlowPreview
              script={script}
              scriptEntryId={activeEntry?.id ?? null}
              activeClipIndex={activeClipIndex}
              onSelectClip={setActiveClipIndex}
              captionMode={captionMode}
              captionStyle={captionStyle}
              matchedOfferTitle={
                script?.offerDecisionSnapshot?.displayLabel ??
                script?.matchedOffer?.title ??
                (lockedOfferId
                  ? catalog?.offers.find((o) => o.id === lockedOfferId)?.title ??
                    handyOffers.find((o) => o.id === lockedOfferId)?.title
                  : null) ??
                previewMatch?.offer?.title ??
                null
              }
              assembledVideo={activeAssembledVideo}
              assembling={activeAssembleStatus.loading}
              assembleError={activeAssembleStatus.error ?? null}
              ttsStatus={activeTtsState.status}
              stockStatus={activeStockState.status}
              onAssembleVideo={() => {
                void handleAssembleActiveEntry();
              }}
              matchedStockClips={activeStockState.clips}
            />

            <div className="bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-4 divide-y divide-slate-100 dark:divide-slate-800/80 transition-colors">
              <div className="pb-3.5 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                    Panel ofert partnerskich
                  </h3>
                  <button
                    type="button"
                    onClick={() => {
                      setCatalogInitialTab('portal');
                      setCatalogOpen(true);
                    }}
                    className="text-xs font-semibold text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300 whitespace-nowrap"
                  >
                    Zarządzaj
                  </button>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed tabular-nums">
                  toomasz-money.oferty-kredytowe.pl
                  <span aria-hidden="true"> · </span>
                  Aktywnych: {catalog?.offers.filter((o) => o.enabled).length ?? 0}
                  <span aria-hidden="true"> · </span>
                  Podręczne AI: {handyOffers.filter((o) => o.enabled).length}
                </p>
                {lockedOfferId && (() => {
                  const lockedPortal = catalog?.offers.find((o) => o.id === lockedOfferId);
                  const lockedHandy = handyOffers.find((o) => o.id === lockedOfferId);
                  const lockedName = lockedPortal
                    ? lockedPortal.title
                    : lockedHandy
                    ? `${lockedHandy.bank} · ${lockedHandy.title}`
                    : null;
                  if (!lockedName) return null;
                  return (
                    <p className="text-[11px] font-medium text-emerald-700 dark:text-emerald-400 truncate">
                      Wybrana: {lockedName}
                    </p>
                  );
                })()}
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      void handleImportPortalToHandy().catch(() => {});
                    }}
                    disabled={importingPortalToHandy}
                    className="flex-1 min-w-[140px] py-1.5 px-2.5 inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
                  >
                    <FileDown className="w-3.5 h-3.5 shrink-0" />
                    {importingPortalToHandy ? 'Importuję...' : 'Importuj z portalu'}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCatalogInitialTab('handy');
                      setCatalogOpen(true);
                    }}
                    className="py-1.5 px-2.5 inline-flex items-center justify-center gap-1.5 text-xs font-medium text-slate-800 dark:text-slate-200 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800/80 rounded-lg transition-colors whitespace-nowrap"
                  >
                    <Sparkles className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    Podręczne AI
                  </button>
                </div>
                {portalToHandyStatus && (
                  <p className="text-[11px] text-emerald-700 dark:text-emerald-400 leading-snug">
                    {portalToHandyStatus}
                  </p>
                )}
                {liveAvailable && (
                  <button
                    type="button"
                    onClick={() => setLiveOpen(true)}
                    className="w-full py-2 px-3 inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-800 hover:bg-slate-100 dark:hover:bg-slate-800/80 rounded-lg transition-colors"
                  >
                    <Mic className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    Otwórz Asystenta Głosowego Live
                  </button>
                )}
              </div>

              <div className="pt-3.5 space-y-2.5">
                <div className="text-[11px] font-medium uppercase tracking-wider text-slate-400 dark:text-slate-500">
                  Narzędzia studia
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <GeminiQuotaIndicator refreshTrigger={quotaRefreshTrigger} />
                  <PWAInstallButton />
                </div>
              </div>
            </div>
          </div>
        </div>
      </main>

      {/* Mobile Thumb-Zone Studio Bar */}
      <nav
        aria-label="Nawigacja mobilna studia"
        className="lg:hidden fixed bottom-0 inset-x-0 z-40 bg-white/95 dark:bg-[#0F1623]/95 backdrop-blur-md border-t border-slate-200/80 dark:border-slate-800/80 pb-safe"
      >
        <div className="grid grid-cols-4 gap-1 px-2 py-1.5 max-w-md mx-auto">
          <button
            type="button"
            onClick={() => setMobileTab('news')}
            className={`min-h-[44px] flex flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium whitespace-nowrap transition-colors ${
              mobileTab === 'news'
                ? 'text-emerald-700 dark:text-emerald-400 bg-emerald-500/[0.08] dark:bg-emerald-500/[0.12] font-semibold'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            <Newspaper className="w-4 h-4 shrink-0" />
            <span>Tematy</span>
          </button>
          <button
            type="button"
            onClick={() => setMobileTab('studio')}
            className={`min-h-[44px] flex flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium whitespace-nowrap transition-colors ${
              mobileTab === 'studio'
                ? 'text-emerald-700 dark:text-emerald-400 bg-emerald-500/[0.08] dark:bg-emerald-500/[0.12] font-semibold'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            <Clapperboard className="w-4 h-4 shrink-0" />
            <span>Reżyserka</span>
          </button>
          <button
            type="button"
            onClick={() => setMobileTab('preview')}
            className={`min-h-[44px] flex flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium whitespace-nowrap transition-colors ${
              mobileTab === 'preview'
                ? 'text-emerald-700 dark:text-emerald-400 bg-emerald-500/[0.08] dark:bg-emerald-500/[0.12] font-semibold'
                : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            <Smartphone className="w-4 h-4 shrink-0" />
            <span>Wideo 9:16</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setCatalogInitialTab('portal');
              setCatalogOpen(true);
            }}
            className="min-h-[44px] flex flex-col items-center justify-center gap-0.5 rounded-lg text-[11px] font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 whitespace-nowrap transition-colors"
          >
            <Tag className="w-4 h-4 shrink-0" />
            <span>Oferty</span>
          </button>
        </div>
      </nav>

      <Suspense fallback={null}>
        <OfferCatalogModal
          open={catalogOpen}
          onClose={() => setCatalogOpen(false)}
          catalog={catalog}
          activeNews={activeNews}
          scriptHistory={scriptHistory}
          lockedOfferId={lockedOfferId}
          onSelectOfferForGenerator={(offerId) => {
            handleSelectOfferForGenerator(offerId);
            setCatalogOpen(false);
          }}
          syncing={syncingOffers}
          syncError={offerSyncError}
          onSyncNow={handleSyncOffersNow}
          onToggleOffer={handleToggleOffer}
          onAddCustomOffer={handleAddCustomOffer}
          onDeleteCustomOffer={handleDeleteCustomOffer}
          onTrackAffiliateEvent={(offerId, eventType, targetUrl) =>
            void handleTrackAffiliateEvent(offerId, eventType, targetUrl)
          }
          handyOffers={handyOffers}
          onUpsertHandyOffer={handleUpsertHandyOffer}
          onParseHandyOfferText={handleParseHandyOfferText}
          onImportPortalToHandy={handleImportPortalToHandy}
          onToggleHandyOffer={handleToggleHandyOffer}
          onDeleteHandyOffer={handleDeleteHandyOffer}
          initialTab={catalogInitialTab}
        />
      </Suspense>

      {liveAvailable && liveOpen && (
        <Suspense fallback={null}>
          <LiveVoiceDrawer
            open={liveOpen}
            onClose={() => setLiveOpen(false)}
            activeNews={activeNews}
            script={script}
          />
        </Suspense>
      )}

      <Suspense fallback={null}>
        <ManusAssistantDrawer open={manusOpen} onClose={() => setManusOpen(false)} />
      </Suspense>
    </div>
  );
}
