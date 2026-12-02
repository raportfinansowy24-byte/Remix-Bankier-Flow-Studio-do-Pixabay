import { useEffect, useRef, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import {
  type AffiliateOffer,
  type AssembledVideoResult,
  type FailoverNotice,
  type GeneratedScript,
  type GeneratedTtsResult,
  type HookFormula,
  type MatchedStockVideoClip,
  type NewsItem,
  type OfferCatalogState,
  type OfferCategory,
  type OfferIntegrationMode,
  type SavedScriptEntry,
  type SceneCountMode,
  type ScriptTtsState,
  type StockMatchState,
  type StockSceneClip,
  type VideoFormat,
} from './types.ts';
import { NewsSidebar } from './components/NewsSidebar.tsx';
import { ScriptWorkbench } from './components/ScriptWorkbench.tsx';
import { MobileFlowPreview } from './components/MobileFlowPreview.tsx';
import { OfferCatalogModal } from './components/OfferCatalogModal.tsx';
import { LiveVoiceDrawer } from './components/LiveVoiceDrawer.tsx';
import { GeminiQuotaIndicator } from './components/GeminiQuotaIndicator.tsx';
import { PWAInstallButton } from './components/PWAInstallButton.tsx';
import {
  getCachedDriveToken,
  initGoogleAuth,
  signInWithGoogleDrive,
} from './utils/auth.ts';
import {
  buildDriveAssetFilename,
  saveGoogleDocForNotebookLmFallback,
  uploadScriptBundleToGoogleDrive,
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
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(
      res.ok
        ? 'Serwer zwrócił nieprawidłową odpowiedź.'
        : `Błąd serwera HTTP ${res.status}. Odczekaj chwilę i spróbuj ponownie.`,
    );
  }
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
  const isQuotaWidgetMode =
    typeof window !== 'undefined' &&
    new URLSearchParams(window.location.search).get('widget') === 'quota';

  if (isQuotaWidgetMode) {
    return <QuotaWidgetShell />;
  }

  return <StudioApp />;
}

function StudioApp() {
  const [newsItems, setNewsItems] = useState<NewsItem[]>([]);
  const [newsLoading, setNewsLoading] = useState(true);
  const [newsError, setNewsError] = useState<string | null>(null);
  const [newsErrorContext, setNewsErrorContext] = useState<string | null>(null);
  const [newsFailover, setNewsFailover] = useState<FailoverNotice | null>(null);
  const [newsFallbackNotice, setNewsFallbackNotice] = useState<string | null>(null);
  const [searchingNews, setSearchingNews] = useState(false);
  const [isSearchResults, setIsSearchResults] = useState(false);
  const [activeNews, setActiveNews] = useState<NewsItem | null>(null);

  const [catalog, setCatalog] = useState<OfferCatalogState | null>(null);
  const [syncingOffers, setSyncingOffers] = useState(false);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [previewMatch, setPreviewMatch] = useState<{
    offer: AffiliateOffer;
    score: number;
  } | null>(null);

  const [hookFormula, setHookFormula] = useState<HookFormula>('auto');
  const [videoFormat, setVideoFormat] = useState<VideoFormat>('auto');
  const [sceneCountMode, setSceneCountMode] = useState<SceneCountMode>('auto');
  const [offerMode, setOfferMode] = useState<OfferIntegrationMode>('bridge_and_comment');
  const [lockedOfferId, setLockedOfferId] = useState('');
  const [useSearchGrounding, setUseSearchGrounding] = useState(true);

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

  const [liveOpen, setLiveOpen] = useState(false);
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
    if (!activeEntry) return;
    const entryId = activeEntry.id;
    const jobId = activeEntry.stockJobId ?? getJobIdForEntry(entryId);
    let cancelled = false;

    void (async () => {
      try {
        const res = await fetch(`/api/assembly/job/${encodeURIComponent(jobId)}`);
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as {
          exists?: boolean;
          assembledVideo?: AssembledVideoResult | null;
          ttsFullAudioUrl?: string | null;
          ttsDurationSec?: number;
        };
        if (cancelled) return;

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

        if (data.ttsFullAudioUrl && !activeEntry.ttsResult) {
          const recoveredTts: GeneratedTtsResult = {
            jobId,
            voice: 'Charon',
            clips: [],
            fullAudioUrl: data.ttsFullAudioUrl,
            totalDurationSec:
              data.ttsDurationSec || activeEntry.script.totalDurationSec || 20,
            isOneTake: true,
          };
          setTtsStateByEntry((prev) => {
            if (prev[entryId]?.result?.fullAudioUrl === recoveredTts.fullAudioUrl) {
              return prev;
            }
            return {
              ...prev,
              [entryId]: { status: 'ready', result: recoveredTts, isStale: false },
            };
          });
          setScriptHistory((prev) =>
            prev.map((item) =>
              item.id === entryId && !item.ttsResult
                ? { ...item, ttsResult: recoveredTts }
                : item,
            ),
          );
        }
      } catch {
        // Non-fatal job recovery check
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [activeEntry?.id]);

  useEffect(() => {
    const unsubscribe = initGoogleAuth(
      (user) => setDriveUserEmail(user.email ?? 'Połączono'),
      (user) => setDriveUserEmail(user ? user.email ?? null : null),
    );
    return () => unsubscribe();
  }, []);

  const loadNews = async (forceRefresh = false) => {
    setNewsLoading(true);
    setNewsError(null);
    setNewsErrorContext(null);
    try {
      const res = await fetch(
        `/api/news${forceRefresh ? '?refresh=1' : ''}`,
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
        setActiveNews(items[0]);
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
      const res = await fetch('/api/offers');
      if (res.ok) {
        const data: OfferCatalogState = await res.json();
        setCatalog(data);
      }
    } catch {
      // ignore initial catalog load error
    }
  };

  useEffect(() => {
    void loadNews();
  }, []);

  useEffect(() => {
    void loadOffers();
  }, []);

  useEffect(() => {
    if (!activeNews) {
      setPreviewMatch(null);
      return;
    }
    const controller = new AbortController();
    fetch('/api/offers/match-preview', {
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

  const handleSearchBankier = async (query: string) => {
    setSearchingNews(true);
    setNewsError(null);
    setNewsErrorContext(null);
    try {
      const res = await fetch('/api/news/search', {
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
        setActiveNews(items[0]);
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
    setActiveNews(manual);
  };

  const handleSyncOffersNow = async () => {
    setSyncingOffers(true);
    try {
      const res = await fetch('/api/offers/sync', { method: 'POST' });
      if (res.ok) {
        const data: OfferCatalogState = await res.json();
        setCatalog(data);
      }
    } finally {
      setSyncingOffers(false);
    }
  };

  const handleToggleOffer = async (id: string) => {
    const res = await fetch(`/api/offers/${encodeURIComponent(id)}/toggle`, {
      method: 'PATCH',
    });
    if (res.ok) {
      setCatalog(await res.json());
    }
  };

  const handleAddCustomOffer = async (payload: {
    title: string;
    category: OfferCategory;
    targetUrl: string;
    keyBenefit: string;
  }) => {
    const res = await fetch('/api/offers/custom', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      setCatalog(await res.json());
    }
  };

  const handleDeleteCustomOffer = async (id: string) => {
    const res = await fetch(`/api/offers/custom/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    if (res.ok) {
      setCatalog(await res.json());
    }
  };

  const handleTrackAffiliateEvent = async (
    offerId: string,
    eventType: 'click' | 'impression' | 'script_use' = 'click',
    targetUrl?: string,
  ) => {
    try {
      const res = await fetch(`/api/offers/${encodeURIComponent(offerId)}/track`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ eventType, targetUrl }),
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

  const generateTtsForEntry = async (
    entryId: string,
    targetScript: GeneratedScript,
    explicitJobId?: string,
  ): Promise<GeneratedTtsResult | null> => {
    const existingPromise = ttsInFlightRef.current[entryId];
    if (existingPromise) {
      return existingPromise;
    }

    const jobId = explicitJobId || getJobIdForEntry(entryId);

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
        const res = await fetch('/api/tts/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jobId,
            voice: 'Charon',
            videoFormat: targetScript.hookAnalysis?.formatUsed,
            hookFormula: targetScript.hookAnalysis?.formulaUsed,
            clips: targetScript.clips.map((c) => ({
              clipIndex: c.index,
              text: c.voiceoverPl,
              role: c.role,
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
            status: 'error',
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
        const res = await fetch('/api/stock/auto-match-and-download', {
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

  const assembleShortVideoForEntry = async (
    entryId: string,
    targetScript: GeneratedScript,
    ttsResult: GeneratedTtsResult | null,
    stockClips: MatchedStockVideoClip[],
  ): Promise<AssembledVideoResult | null> => {
    if (stockClips.length === 0) return null;

    const jobId = getJobIdForEntry(entryId);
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
          sourceType: 'uploaded_video' as const,
          clipFilename: matched.localFilename,
          targetDurationSec: fallbackDur,
          onScreenText: clip.onScreenText,
          voiceoverPl: clip.voiceoverPl,
          ttsFilename: ttsSeg?.filename,
          keepOriginalAudio: false,
        };
      });

      const res = await fetch('/api/assembly/render', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobId,
          clips: renderClips,
          burnCaptions: true,
          showCtaBannerOnClip3: true,
          ctaDomainText: 'raport-finansowy24.pl',
        }),
      });
      const data = await parseJsonResponse(res);
      if (!res.ok) {
        throw new Error(data.error || 'Nie udało się zmontować wideo 9:16.');
      }

      const assembled = data as AssembledVideoResult;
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

  const handleGenerateScript = async () => {
    if (!activeNews) return;
    setGenerating(true);
    setGenError(null);
    setGenErrorContext(null);

    const ensureOneTakeAudio = async (
      entryId: string,
      targetScript: GeneratedScript,
      ttsResult: GeneratedTtsResult | null,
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

      return generateTtsForEntry(entryId, targetScript, ttsResult.jobId);
    };

    try {
      const res = await fetch('/api/generate-script', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          articleTitle: activeNews.title,
          articleText: activeNews.summary,
          articleUrl: activeNews.link,
          articleCategory: activeNews.category,
          hookFormula,
          videoFormat,
          sceneCountMode,
          offerMode,
          lockedOfferId: lockedOfferId || undefined,
          useSearchGrounding,
          selectedAssets: [],
          systemPromptDirective:
            'WYMÓG KRYTYCZNY CIĄGŁOŚCI I UNIKALNOŚCI SCEN (4–8 SCEN STOCKOWYCH 9:16): ' +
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
      void Promise.all([
        generateTtsForEntry(newEntry.id, newEntry.script, sharedJobId).then((ttsResult) =>
          ensureOneTakeAudio(newEntry.id, newEntry.script, ttsResult),
        ),
        matchStockForEntry(newEntry.id, newEntry.script),
      ]).then(([oneTakeResult, stockClips]) => {
        if (stockClips && stockClips.length > 0) {
          void assembleShortVideoForEntry(
            newEntry.id,
            newEntry.script,
            oneTakeResult,
            stockClips,
          );
        }
      });

      if (generated.matchedOffer) {
        void loadOffers();
      }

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
    const token = explicitToken ?? getCachedDriveToken();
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

  const handleDriveAuthChange = (email: string | null) => {
    setDriveUserEmail(email);
    if (email && notebookNeedsAuthId) {
      const pending = scriptHistory.find((item) => item.id === notebookNeedsAuthId);
      const token = getCachedDriveToken();
      if (pending && token && !pending.notebookUrl) {
        void syncEntryToNotebookLm(pending, token);
      }
    }
  };

  const handleUpdateClip = (index: number, patch: Partial<StockSceneClip>) => {
    if (!activeScriptId) return;
    setScriptHistory((prev) =>
      prev.map((entry) => {
        if (entry.id !== activeScriptId) return entry;
        const updatedClips = entry.script.clips.map((c) =>
          c.index === index ? { ...c, ...patch } : c,
        );
        const updatedHookText =
          index === 1 && patch.onScreenText !== undefined
            ? patch.onScreenText
            : entry.script.hookAnalysis.hookText;
        const updatedWordCount = updatedHookText
          .trim()
          .split(/\s+/)
          .filter(Boolean).length;

        return {
          ...entry,
          script: {
            ...entry.script,
            hookAnalysis:
              index === 1 && patch.onScreenText !== undefined
                ? {
                    ...entry.script.hookAnalysis,
                    hookText: updatedHookText,
                    wordCount: updatedWordCount,
                  }
                : entry.script.hookAnalysis,
            clips: updatedClips,
            fullVoiceoverPl: updatedClips.map((c) => c.voiceoverPl).join(' '),
          },
        };
      }),
    );
    if (patch.voiceoverPl !== undefined) {
      setTtsStateByEntry((prev) => {
        const curr = prev[activeScriptId];
        if (!curr?.result) return prev;
        return { ...prev, [activeScriptId]: { ...curr, isStale: true } };
      });
    }
  };

  const handleSelectCtaAlternative = (alt: {
    angleLabel: string;
    ctaOnScreenText: string;
    ctaVoiceoverPl: string;
    clip3BridgeLine: string;
  }) => {
    if (!activeScriptId) return;
    setScriptHistory((prev) =>
      prev.map((entry) => {
        if (entry.id !== activeScriptId) return entry;
        const lastIdx = entry.script.clips.length - 1;
        const updatedClips = entry.script.clips.map((c, idx) =>
          idx === lastIdx
            ? {
                ...c,
                onScreenText: alt.ctaOnScreenText,
                voiceoverPl: alt.ctaVoiceoverPl,
              }
            : c,
        );
        return {
          ...entry,
          script: {
            ...entry.script,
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
    setTtsStateByEntry((prev) => {
      const curr = prev[activeScriptId];
      if (!curr?.result) return prev;
      return { ...prev, [activeScriptId]: { ...curr, isStale: true } };
    });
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
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 flex flex-col transition-colors">
      {/* 3-Zone Top Bar Contract */}
      <header className="bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 sticky top-0 z-30 transition-colors">
        <div className="max-w-[1440px] mx-auto px-4 sm:px-6 h-14 flex items-center justify-between gap-8">
          <a
            href="#generator-panel"
            className="text-base font-display font-bold tracking-tight text-slate-900 dark:text-slate-100 whitespace-nowrap shrink-0"
          >
            Bankier Stock Studio
          </a>

          <nav className="hidden md:flex items-center gap-6 text-xs font-medium text-slate-600 dark:text-slate-300">
            <a
              href="#news-panel"
              className="hover:text-slate-900 dark:hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Newsy
            </a>
            <a
              href="#generator-panel"
              className="hover:text-slate-900 dark:hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Generator 9:16
            </a>
            <button
              type="button"
              onClick={() => setCatalogOpen(true)}
              className="hover:text-slate-900 dark:hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Katalog Ofert
            </button>
            <button
              type="button"
              onClick={() => setLiveOpen(true)}
              className="hover:text-slate-900 dark:hover:text-white transition-colors whitespace-nowrap shrink-0"
            >
              Asystent Live
            </button>
          </nav>

          <div className="flex items-center gap-2.5 shrink-0">
            <GeminiQuotaIndicator refreshTrigger={quotaRefreshTrigger} />
            <PWAInstallButton />
            <button
              type="button"
              onClick={toggleTheme}
              aria-label={theme === 'dark' ? 'Przełącz na tryb jasny' : 'Przełącz na tryb ciemny'}
              title={theme === 'dark' ? 'Tryb jasny' : 'Tryb ciemny'}
              className="p-2 text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 hover:text-slate-900 dark:hover:text-white rounded-lg transition-colors shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600"
            >
              {theme === 'dark' ? (
                <Sun className="w-3.5 h-3.5 text-amber-400" />
              ) : (
                <Moon className="w-3.5 h-3.5" />
              )}
            </button>
            <button
              type="button"
              onClick={handleGenerateScript}
              disabled={generating || !activeNews}
              className="px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              {generating ? 'Generuję...' : 'Generuj skrypt'}
            </button>
          </div>
        </div>
      </header>

      {/* Main 3-Column Studio Workspace */}
      <main className="flex-1 max-w-[1440px] w-full mx-auto px-4 sm:px-6 py-5">
        {/* Mobile Quick Controls */}
        <div className="flex md:hidden items-center gap-2 mb-4 overflow-x-auto pb-1">
          <button
            type="button"
            onClick={() => setCatalogOpen(true)}
            className="px-3 py-1.5 text-xs font-medium bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200 rounded-lg whitespace-nowrap shrink-0"
          >
            Katalog Ofert
          </button>
          <button
            type="button"
            onClick={() => setLiveOpen(true)}
            className="px-3 py-1.5 text-xs font-medium bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200 rounded-lg whitespace-nowrap shrink-0"
          >
            Asystent Live
          </button>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-[310px_minmax(0,1fr)_310px] gap-5 items-start">
          <NewsSidebar
            items={newsItems}
            loading={newsLoading}
            error={newsError}
            errorContext={newsErrorContext}
            failoverNotice={newsFailover}
            fallbackNotice={newsFallbackNotice}
            selectedId={activeNews?.id ?? null}
            onSelectItem={setActiveNews}
            onRefresh={() => void loadNews(true)}
            onSearchBankier={handleSearchBankier}
            searching={searchingNews}
            isSearchResults={isSearchResults}
            onResetToAiChoices={() => void loadNews(false)}
            onUseManualArticle={handleUseManualArticle}
          />

          <ScriptWorkbench
            activeNews={activeNews}
            offers={catalog?.offers ?? []}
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
            onLockedOfferIdChange={setLockedOfferId}
            useSearchGrounding={useSearchGrounding}
            onUseSearchGroundingChange={setUseSearchGrounding}
            generating={generating}
            error={genError}
            errorContext={genErrorContext}
            script={script}
            activeEntry={activeEntry}
            scriptHistory={scriptHistory}
            onSelectHistoryEntry={(id) => {
              setActiveScriptId(id);
              setActiveClipIndex(1);
            }}
            onDeleteHistoryEntry={handleDeleteHistoryEntry}
            onGenerate={handleGenerateScript}
            onUpdateClip={handleUpdateClip}
            onSelectCtaAlternative={handleSelectCtaAlternative}
            activeClipIndex={activeClipIndex}
            onSelectClip={setActiveClipIndex}
            onScriptSavedToDrive={handleScriptSavedToDrive}
            driveUserEmail={driveUserEmail}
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
            onTrackAffiliateEvent={(offerId, eventType, targetUrl) =>
              void handleTrackAffiliateEvent(offerId, eventType, targetUrl)
            }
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
              if (!activeEntry) return;
              void generateTtsForEntry(
                activeEntry.id,
                activeEntry.script,
                activeTtsState.result?.jobId || getJobIdForEntry(activeEntry.id),
              );
            }}
            onAssembleVideo={() => {
              if (!activeEntry) return;
              void (async () => {
                let ttsRes =
                  activeTtsState.status === 'ready' && !activeTtsState.isStale
                    ? activeTtsState.result ?? null
                    : null;
                if (!ttsRes) {
                  ttsRes = await generateTtsForEntry(
                    activeEntry.id,
                    activeEntry.script,
                    activeTtsState.result?.jobId || getJobIdForEntry(activeEntry.id),
                  );
                }
                const stockClips =
                  activeStockState.clips.length > 0
                    ? activeStockState.clips
                    : (await matchStockForEntry(activeEntry.id, activeEntry.script)) ?? [];
                if (stockClips.length > 0) {
                  await assembleShortVideoForEntry(
                    activeEntry.id,
                    activeEntry.script,
                    ttsRes,
                    stockClips,
                  );
                }
              })();
            }}
          />

          <div className="space-y-4 lg:sticky lg:top-19">
            <MobileFlowPreview
              script={script}
              scriptEntryId={activeEntry?.id ?? null}
              activeClipIndex={activeClipIndex}
              onSelectClip={setActiveClipIndex}
              matchedOfferTitle={
                script?.matchedOffer?.title ??
                (lockedOfferId
                  ? catalog?.offers.find((o) => o.id === lockedOfferId)?.title
                  : previewMatch?.offer?.title) ??
                null
              }
              assembledVideo={activeAssembledVideo}
              assembling={activeAssembleStatus.loading}
              assembleError={activeAssembleStatus.error ?? null}
              ttsStatus={activeTtsState.status}
              stockStatus={activeStockState.status}
              onAssembleVideo={() => {
                if (!activeEntry) return;
                void (async () => {
                  let ttsRes =
                    activeTtsState.status === 'ready' && !activeTtsState.isStale
                      ? activeTtsState.result ?? null
                      : null;
                  if (!ttsRes) {
                    ttsRes = await generateTtsForEntry(
                      activeEntry.id,
                      activeEntry.script,
                      activeTtsState.result?.jobId || getJobIdForEntry(activeEntry.id),
                    );
                  }
                  const stockClips =
                    activeStockState.clips.length > 0
                      ? activeStockState.clips
                      : (await matchStockForEntry(activeEntry.id, activeEntry.script)) ?? [];
                  if (stockClips.length > 0) {
                    await assembleShortVideoForEntry(
                      activeEntry.id,
                      activeEntry.script,
                      ttsRes,
                      stockClips,
                    );
                  }
                })();
              }}
              matchedStockClips={activeStockState.clips}
            />

            <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl p-4 space-y-2 transition-colors">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                  Panel ofert partnerskich
                </h3>
                <button
                  type="button"
                  onClick={() => setCatalogOpen(true)}
                  className="text-xs font-medium text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300 whitespace-nowrap"
                >
                  Zarządzaj
                </button>
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed tabular-nums">
                Połączono z toomasz-money.oferty-kredytowe.pl
                <span aria-hidden="true"> · </span>
                Aktywnych ofert: {catalog?.offers.filter((o) => o.enabled).length ?? 0}
              </p>
              <button
                type="button"
                onClick={() => setLiveOpen(true)}
                className="w-full py-2 px-3 text-xs font-semibold text-slate-900 dark:text-slate-100 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg transition-colors"
              >
                Otwórz Asystenta Głosowego Live
              </button>
            </div>
          </div>
        </div>
      </main>

      <OfferCatalogModal
        open={catalogOpen}
        onClose={() => setCatalogOpen(false)}
        catalog={catalog}
        activeNews={activeNews}
        scriptHistory={scriptHistory}
        lockedOfferId={lockedOfferId}
        onSelectOfferForGenerator={(offerId) => {
          setLockedOfferId(offerId);
          setOfferMode((prev) => (prev === 'none' ? 'bridge_and_comment' : prev));
          setCatalogOpen(false);
        }}
        syncing={syncingOffers}
        onSyncNow={handleSyncOffersNow}
        onToggleOffer={handleToggleOffer}
        onAddCustomOffer={handleAddCustomOffer}
        onDeleteCustomOffer={handleDeleteCustomOffer}
        onTrackAffiliateEvent={(offerId, eventType, targetUrl) =>
          void handleTrackAffiliateEvent(offerId, eventType, targetUrl)
        }
      />

      <LiveVoiceDrawer
        open={liveOpen}
        onClose={() => setLiveOpen(false)}
        activeNews={activeNews}
        script={script}
      />
    </div>
  );
}
