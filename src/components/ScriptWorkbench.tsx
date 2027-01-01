import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Archive,
  BookOpen,
  Check,
  CheckCircle2,
  Cloud,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileJson,
  FileText,
  FolderOpen,
  History,
  KeyRound,
  Link2,
  Loader2,
  LogOut,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  buildDriveAssetFilename,
  uploadScriptBundleToGoogleDrive,
  type DriveUploadResult,
} from '../utils/drive.ts';
import { downloadFileViaBlob } from '../utils/blobDownload.ts';
import { exportScriptToPdf } from '../utils/pdfExport.ts';
import {
  getCachedDriveToken,
  signInWithGoogleDrive,
  signOutGoogleDrive,
} from '../utils/auth.ts';
import {
  HOOK_FORMULAS,
  SCENE_COUNT_MODES,
  VIDEO_FORMATS,
  type AffiliateOffer,
  type AssembledVideoResult,
  type CaptionRenderMode,
  type CaptionStyle,
  type CtaDecisionMode,
  type GeneratedScript,
  type HandyOfferEntry,
  type HookFormula,
  type NewsItem,
  type OfferDecisionSnapshot,
  type OfferIntegrationMode,
  type OfferSnapshotCandidate,
  type SavedScriptEntry,
  type SceneCountMode,
  type ScriptTtsState,
  type StockMatchState,
  type StockSceneClip,
  type VideoFormat,
  type VisualAsset,
} from '../types.ts';
import { StockProductionStudio } from './StockProductionStudio.tsx';
import { GoogleSignInButton } from './GoogleSignInButton.tsx';
import {
  countSpokenWords,
  estimatePolishSpeechSec,
  findDuplicateVoiceoverSentences,
  getLiveRetentionQaReport,
  getSceneWordLimits,
  RETENTION_QA_HARD_MAX_WORDS,
  RETENTION_QA_MAX_HOOK_WORDS,
  RETENTION_QA_TARGET_WORDS,
} from '../utils/scriptQa.ts';

interface ScriptWorkbenchProps {
  activeNews: NewsItem | null;
  enrichingActiveNews?: boolean;
  onRequestManualInput?: () => void;
  onApplyPastedSourceText?: (rawText: string, customUrl?: string) => Promise<void>;
  offers: AffiliateOffer[];
  handyOffers?: HandyOfferEntry[];
  matchingHandyOffers?: Array<{ offer: HandyOfferEntry; score: number; reason: string }>;
  onOpenHandyCatalog?: () => void;
  previewMatch: { offer: AffiliateOffer; score: number } | null;
  hookFormula: HookFormula;
  onHookFormulaChange: (v: HookFormula) => void;
  videoFormat: VideoFormat;
  onVideoFormatChange: (v: VideoFormat) => void;
  sceneCountMode: SceneCountMode;
  onSceneCountModeChange: (v: SceneCountMode) => void;
  offerMode: OfferIntegrationMode;
  onOfferModeChange: (v: OfferIntegrationMode) => void;
  lockedOfferId: string;
  onLockedOfferIdChange: (v: string) => void;
  captionMode: CaptionRenderMode;
  onCaptionModeChange: (mode: CaptionRenderMode) => void;
  captionStyle: CaptionStyle;
  onCaptionStyleChange: (style: CaptionStyle) => void;
  generating: boolean;
  error: string | null;
  errorContext?: string | null;
  script: GeneratedScript | null;
  activeEntry: SavedScriptEntry | null;
  scriptHistory: SavedScriptEntry[];
  onSelectHistoryEntry: (id: string) => void;
  onDeleteHistoryEntry: (id: string) => void;
  onGenerate: () => void;
  onUpdateClip: (index: number, patch: Partial<StockSceneClip>) => void;
  onSelectCtaAlternative?: (alt: {
    angleLabel: string;
    ctaOnScreenText: string;
    ctaVoiceoverPl: string;
    clip3BridgeLine: string;
  }) => void;
  activeClipIndex: number;
  onSelectClip: (index: number) => void;
  onScriptSavedToDrive: (entryId: string, driveResult: DriveUploadResult) => void;
  driveUserEmail: string | null;
  rememberedGoogleEmail?: string | null;
  onDriveAuthChange: (email: string | null) => void;
  notebookSyncingId: string | null;
  notebookError: { entryId: string; message: string; needsFallback?: boolean } | null;
  notebookWarning: { entryId: string; message: string } | null;
  notebookNeedsAuthId: string | null;
  notebookFallbackSavingId: string | null;
  onSyncNotebookLm: (entry: SavedScriptEntry) => void;
  onSaveNotebookFallbackDoc: (entry: SavedScriptEntry) => void;
  onDismissNotebookError: () => void;
  onDismissNotebookWarning: () => void;
  onTrackAffiliateEvent?: (
    offerId: string,
    eventType: 'click',
    targetUrl?: string,
    meta?: {
      ctaMode?: CtaDecisionMode;
      categoryId?: string;
      calculatorId?: string;
      snapshotId?: string;
      canonicalUrl?: string;
    },
  ) => void;
  onUpdateOfferSnapshot?: (patch: {
    ctaMode?: CtaDecisionMode;
    offerId?: string;
    categoryId?: string;
  }) => void;
  updatingSnapshot?: boolean;
  assembledVideo: AssembledVideoResult | null;
  assembling: boolean;
  assembleError: string | null;
  stockState: StockMatchState;
  ttsState: ScriptTtsState;
  onRetryStockMatch: () => void;
  onRegenerateTts: () => void;
  onAssembleVideo: () => void;
  uploadingMp4ToDrive?: boolean;
  driveMp4Error?: string | null;
  onUploadMp4ToDrive?: () => void;
  onClearDriveMp4Error?: () => void;
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function buildConversionLandingUrl(script: GeneratedScript): string | null {
  const context = script.conversionContext;
  const preferredCanonical =
    script.offerDecisionSnapshot?.canonicalUrl || context?.canonicalUrl;
  const rawBaseOrCanonical =
    preferredCanonical ||
    (context?.comparatorBaseUrl && context?.landingPath
      ? `${context.comparatorBaseUrl.replace(/\/$/, '')}${context.landingPath}`
      : null);
  if (!rawBaseOrCanonical) return null;
  const campaign =
    (context?.articleTitle || script.scriptTitle)
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 42) || 'bankier-news';
  const url = new URL(rawBaseOrCanonical);
  url.searchParams.set('source', 'shorts');
  url.searchParams.set('campaign', campaign);
  url.searchParams.set('variant', 'standard');
  url.searchParams.set('platform', 'shorts');
  return url.toString();
}

function formatEntryDate(iso: string): string {
  try {
    return new Intl.DateTimeFormat('pl-PL', {
      day: '2-digit',
      month: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function ScriptWorkbench({
  activeNews,
  enrichingActiveNews = false,
  onRequestManualInput,
  onApplyPastedSourceText,
  offers,
  handyOffers = [],
  matchingHandyOffers = [],
  onOpenHandyCatalog,
  previewMatch,
  hookFormula,
  onHookFormulaChange,
  videoFormat,
  onVideoFormatChange,
  sceneCountMode,
  onSceneCountModeChange,
  offerMode,
  onOfferModeChange,
  lockedOfferId,
  onLockedOfferIdChange,
  captionMode,
  onCaptionModeChange,
  captionStyle,
  onCaptionStyleChange,
  generating,
  error,
  errorContext,
  script,
  activeEntry,
  scriptHistory,
  onSelectHistoryEntry,
  onDeleteHistoryEntry,
  onGenerate,
  onUpdateClip,
  onSelectCtaAlternative,
  activeClipIndex,
  onSelectClip,
  onScriptSavedToDrive,
  driveUserEmail,
  rememberedGoogleEmail = null,
  onDriveAuthChange,
  notebookSyncingId,
  notebookError,
  notebookWarning,
  notebookNeedsAuthId,
  notebookFallbackSavingId,
  onSyncNotebookLm,
  onSaveNotebookFallbackDoc,
  onDismissNotebookError,
  onDismissNotebookWarning,
  onTrackAffiliateEvent,
  onUpdateOfferSnapshot,
  updatingSnapshot = false,
  assembledVideo,
  assembling,
  assembleError,
  stockState,
  ttsState,
  onRetryStockMatch,
  onRegenerateTts,
  onAssembleVideo,
  uploadingMp4ToDrive = false,
  driveMp4Error = null,
  onUploadMp4ToDrive,
  onClearDriveMp4Error,
}: ScriptWorkbenchProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [socialTab, setSocialTab] = useState<
    'tiktok' | 'youtube' | 'instagram' | 'thumbnail_cards' | 'blog' | 'community' | 'batch'
  >('tiktok');
  const [exportPreviewMode, setExportPreviewMode] = useState<'none' | 'readable' | 'json'>('none');
  const [savingDrive, setSavingDrive] = useState(false);
  const [driveError, setDriveError] = useState<string | null>(null);
  const [driveResultBanner, setDriveResultBanner] = useState<DriveUploadResult | null>(null);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [pdfError, setPdfError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [downloadingZip, setDownloadingZip] = useState(false);
  const [showInlinePasteDrawer, setShowInlinePasteDrawer] = useState(false);
  const [inlinePasteText, setInlinePasteText] = useState('');
  const [inlinePasteUrl, setInlinePasteUrl] = useState('');
  const [applyingInlinePaste, setApplyingInlinePaste] = useState(false);
  const [inlinePasteError, setInlinePasteError] = useState<string | null>(null);

  const handleApplyInlinePaste = async () => {
    if (!onApplyPastedSourceText) return;
    if (inlinePasteText.trim().length < 15) {
      setInlinePasteError('Wklej co najmniej 1–2 zdania lub fragment tabelki ze strony artykułu.');
      return;
    }
    setApplyingInlinePaste(true);
    setInlinePasteError(null);
    try {
      await onApplyPastedSourceText(inlinePasteText.trim(), inlinePasteUrl.trim() || undefined);
      setShowInlinePasteDrawer(false);
      setInlinePasteText('');
    } catch (err) {
      setInlinePasteError(
        err instanceof Error ? err.message : 'Nie udało się odczytać wklejonego tekstu.',
      );
    } finally {
      setApplyingInlinePaste(false);
    }
  };

  const effectiveCtaMode: CtaDecisionMode =
    script?.offerDecisionSnapshot?.ctaMode ??
    script?.matchedOffer?.ctaMode ??
    script?.conversionContext?.ctaMode ??
    (script?.matchedOffer ? 'product_card' : 'neutral_cta');

  const liveRetentionQa = useMemo(() => {
    if (!script) return null;
    return getLiveRetentionQaReport(
      script.retentionQa,
      {
        clips: script.clips,
        hookFormula: script.hookFormula ?? script.hookAnalysis?.formulaUsed,
        videoFormat: script.videoFormat ?? script.hookAnalysis?.formatUsed,
        triggersUsed: script.hookAnalysis?.triggersUsed,
        requireStrategyTags: true,
        ctaMode: effectiveCtaMode,
      },
    );
  }, [script, effectiveCtaMode]);

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 2000);
    } catch {
      // ignore clipboard permissions error
    }
  };

  const activeAttachedAssets: VisualAsset[] = activeEntry?.attachedAssets ?? [];

  const handleDownloadStockBundleZip = async () => {
    if (!stockState.bundleDownloadUrl || !script) return;
    setDownloadingZip(true);
    try {
      const slug =
        script.scriptTitle
          .toLowerCase()
          .replace(/[^a-z0-9]+/gi, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 36) || 'bankier';
      await downloadFileViaBlob(
        stockState.bundleDownloadUrl,
        `bankier-stock-916-${slug}.zip`,
      );
    } catch {
      // Errors are surfaced inside StockProductionStudio if user retries from there
    } finally {
      setDownloadingZip(false);
    }
  };

  const buildCreatorExport = (
    s: GeneratedScript,
    assets: VisualAsset[] = activeAttachedAssets,
  ): string => {
    const clipBlocks = s.clips
      .map(
        (c) =>
          `[SCENA ${c.index} | ${c.startSec}s–${c.endSec}s (~${c.targetDurationSec}s) | ${c.roleLabel}]\n` +
          `Format wideo: Pionowy 9:16 · Full HD 1080×1920 (Pixabay / Pexels)\n` +
          `Kryteria kadru (PL): ${c.visualCriteriaPl}\n` +
          `Zapytania stock (EN): ${c.stockSearchQueries.specific} | ${c.stockSearchQueries.metaphor} | ${c.stockSearchQueries.broad}\n` +
          (c.negativeExclusions.length > 0
            ? `Wykluczenia: ${c.negativeExclusions.join(', ')}\n`
            : '') +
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
      assets.length > 0
        ? `\n\n=== DOKLEJONE ZDJĘCIA I GRAFIKI OFERTY (9:16) ===\n` +
          assets
            .map((a) => {
              const clipInfo =
                a.assignedClip === 'auto' ? 'Auto' : `Scena ${a.assignedClip}`;
              const sourceInfo =
                a.sourceKind === 'offer_page'
                  ? 'Strona oferty'
                  : a.sourceKind === 'local_upload'
                  ? 'Plik z dysku'
                  : a.sourceKind === 'bankier_article'
                  ? 'Bankier.pl'
                  : 'Źródło prasowe';
              const urlInfo = a.url.startsWith('data:') ? '(załączony plik obrazu 9:16)' : a.url;
              return `- [${clipInfo} | 9:16] ${a.title} · ${sourceInfo} · ${urlInfo}`;
            })
            .join('\n')
        : '';

    const socialBlock =
      `\n\n=== OPISY POD PLATFORMY ===\n` +
      `TikTok:\n${s.socialMeta.tiktok.caption}\n${s.socialMeta.tiktok.hashtags.join(' ')}\n\n` +
      `YouTube Shorts:\n${s.socialMeta.youtubeShorts.title}\n${s.socialMeta.youtubeShorts.caption}\n${s.socialMeta.youtubeShorts.hashtags.join(' ')}\n\n` +
      `Instagram Reels:\n${s.socialMeta.instagramReels.caption}\n${s.socialMeta.instagramReels.hashtags.join(' ')}`;

    return (
      `SKRYPT 9:16 (${s.clips.length} scen · ${s.totalDurationSec}s): ${s.scriptTitle}\n` +
      `Czas całkowity: ${s.totalDurationSec}s | Formuła: ${s.hookAnalysis.formulaLabel} | Format: ${s.hookAnalysis.formatLabel}\n` +
      `Pełny lektor (PL):\n${combinedVoiceover}\n\n` +
      `========================================\n\n` +
      `${clipBlocks}${offerBlock}${assetsBlock}${socialBlock}`
    );
  };

  const buildJsonPayload = (s: GeneratedScript, entry?: SavedScriptEntry | null) => {
    const assetsToExport = entry?.attachedAssets ?? activeAttachedAssets;
    return {
      entryId: entry?.id ?? null,
      createdAt: entry?.createdAt ?? new Date().toISOString(),
      exportedAt: new Date().toISOString(),
      googleDrive: entry?.driveFolderUrl
        ? {
            rootFolder: 'srypty',
            folderUrl: entry.driveFolderUrl,
            uploadedFiles: entry.driveUploadedImages ?? [],
          }
        : null,
      sourceArticle: entry
        ? {
            title: entry.articleTitle,
            url: entry.articleUrl || null,
          }
        : activeNews
        ? {
            title: activeNews.title,
            url: activeNews.link,
            category: activeNews.category,
            source: activeNews.source,
          }
        : null,
      attachedOfferVisualAssets: assetsToExport.map((a, idx) => ({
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
      script: {
        ...s,
        fullVoiceoverPl: s.clips.map((c) => c.voiceoverPl).join(' '),
      },
    };
  };

  const downloadJson = (s: GeneratedScript) => {
    const json = JSON.stringify(buildJsonPayload(s, activeEntry), null, 2);
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const slug = s.scriptTitle
      .toLowerCase()
      .replace(/[^a-z0-9]+/gi, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
    const a = document.createElement('a');
    a.href = url;
    a.download = `skrypt-916-${slug || 'bankier-stock'}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const handleDownloadPdf = async (s: GeneratedScript) => {
    setExportingPdf(true);
    setPdfError(null);
    try {
      await exportScriptToPdf({
        script: s,
        attachedAssets: activeAttachedAssets,
        sourceArticle: activeEntry
          ? { title: activeEntry.articleTitle, url: activeEntry.articleUrl }
          : activeNews
          ? { title: activeNews.title, url: activeNews.link }
          : null,
        createdAt: activeEntry?.createdAt,
      });
    } catch (err) {
      setPdfError(
        err instanceof Error
          ? err.message
          : 'Nie udało się wygenerować pliku PDF.',
      );
    } finally {
      setExportingPdf(false);
    }
  };

  const handleConnectGoogleDrive = async (options?: {
    forceAccountChooser?: boolean;
  }) => {
    setDriveError(null);
    try {
      const res = await signInWithGoogleDrive(options);
      onDriveAuthChange(res.user.email ?? 'Połączono');
    } catch (err) {
      setDriveError(
        err instanceof Error
          ? err.message
          : 'Nie udało się połączyć z Dyskiem Google.',
      );
    }
  };

  const handleDisconnectGoogleDrive = async () => {
    await signOutGoogleDrive();
    onDriveAuthChange(null);
  };

  const handleSaveToGoogleDrive = async (entry: SavedScriptEntry) => {
    setSavingDrive(true);
    setDriveError(null);
    setDriveResultBanner(null);

    try {
      let token = getCachedDriveToken();
      if (!token) {
        const authRes = await signInWithGoogleDrive();
        token = authRes.accessToken;
        onDriveAuthChange(authRes.user.email ?? 'Połączono');
      }

      const jsonStr = JSON.stringify(buildJsonPayload(entry.script, entry), null, 2);
      const mdStr = buildCreatorExport(entry.script, entry.attachedAssets);

      const uploadParams = {
        accessToken: token,
        scriptTitle: entry.script.scriptTitle,
        jsonContent: jsonStr,
        readableContent: mdStr,
        attachedAssets: entry.attachedAssets,
      };

      let result: DriveUploadResult;
      try {
        result = await uploadScriptBundleToGoogleDrive(uploadParams);
      } catch (firstErr) {
        const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
        if (msg.includes('401')) {
          const refreshed = await signInWithGoogleDrive();
          onDriveAuthChange(refreshed.user.email ?? 'Połączono');
          result = await uploadScriptBundleToGoogleDrive({
            ...uploadParams,
            accessToken: refreshed.accessToken,
          });
        } else {
          throw firstErr;
        }
      }

      setDriveResultBanner(result);
      onScriptSavedToDrive(entry.id, result);
    } catch (err) {
      setDriveError(
        err instanceof Error
          ? err.message
          : 'Nie udało się zapisać skryptu na Dysku Google.',
      );
    } finally {
      setSavingDrive(false);
    }
  };

  return (
    <section id="generator-panel" className="space-y-5 min-w-0 max-w-full">
      {/* Active News Context + Strategy Controls */}
      <div className="studio-card min-w-0 max-w-full overflow-hidden bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-4 sm:p-6 space-y-5 transition-colors">
        {activeNews ? (
          <div className="space-y-3 pb-4 border-b border-slate-100 dark:border-slate-800/80 min-w-0">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500 dark:text-slate-400 min-w-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0">
                <span className="font-medium text-slate-700 dark:text-slate-300">
                  {activeNews.source === 'manual'
                    ? 'Własny artykuł'
                    : `Wybór AI · ${activeNews.publisherName || 'Bankier.pl'}`}
                </span>
                {typeof activeNews.viralScore === 'number' && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums whitespace-nowrap">
                      Viral {activeNews.viralScore}/100
                    </span>
                  </>
                )}
                {(() => {
                  const lockedPortal = lockedOfferId
                    ? offers.find((o) => o.id === lockedOfferId) ?? null
                    : null;
                  const lockedHandy = lockedOfferId
                    ? handyOffers.find((o) => o.id === lockedOfferId) ?? null
                    : null;
                  const lockedLabel = lockedPortal
                    ? lockedPortal.title
                    : lockedHandy
                    ? `${lockedHandy.bank} · ${lockedHandy.title}`
                    : null;
                  if (lockedLabel && offerMode !== 'none') {
                    return (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-emerald-700 dark:text-emerald-400 font-semibold min-w-0 [overflow-wrap:anywhere]">
                          Oferta: {lockedLabel}
                        </span>
                      </>
                    );
                  }
                  if (previewMatch && offerMode !== 'none') {
                    return (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-emerald-700 dark:text-emerald-400 font-medium min-w-0 [overflow-wrap:anywhere]">
                          Sugestia: {previewMatch.offer.title}
                        </span>
                      </>
                    );
                  }
                  return null;
                })()}
              </div>
              {activeNews.link && (
                <a
                  href={activeNews.link}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300 hover:text-slate-950 dark:hover:text-white font-medium whitespace-nowrap shrink-0"
                >
                  Artykuł źródłowy
                  <ExternalLink className="w-3 h-3" />
                </a>
              )}
            </div>

            <h1 className="text-xl sm:text-2xl font-display font-bold text-slate-950 dark:text-white leading-tight tracking-tight min-w-0 [overflow-wrap:anywhere]">
              {activeNews.title}
            </h1>

            {activeNews.viralReason && (
              <p className="text-xs font-medium text-emerald-700 dark:text-emerald-400 leading-relaxed min-w-0 [overflow-wrap:anywhere]">
                {activeNews.viralReason}
              </p>
            )}

            {enrichingActiveNews ? (
              <div className="flex items-center gap-2 text-xs text-emerald-700 dark:text-emerald-300 py-1.5 min-w-0">
                <Loader2 className="w-3.5 h-3.5 animate-spin shrink-0" />
                <span className="min-w-0 [overflow-wrap:anywhere]">Pobieram lead, treść i twarde liczby ze źródła artykułu...</span>
              </div>
            ) : activeNews.summary ? (
              <div className="space-y-2">
                {activeNews.resolvedFromAlternativeSource && (
                  <p className="text-[11px] font-medium text-sky-800 dark:text-sky-300 bg-sky-50/80 dark:bg-sky-950/35 border border-sky-200/80 dark:border-sky-800/60 rounded-lg px-3 py-1.5">
                    Odzyskano lead i liczby z alternatywnego kanału RSS:{' '}
                    <strong>{activeNews.resolvedFromAlternativeSource.fallbackPublisher}</strong> (
                    {activeNews.resolvedFromAlternativeSource.reason}).
                  </p>
                )}
                <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed min-w-0 [overflow-wrap:anywhere] max-h-36 overflow-y-auto pr-1">
                  {activeNews.summary}
                </p>
              </div>
            ) : (
              <div className="space-y-2.5 text-xs text-amber-900 dark:text-amber-200 bg-amber-50/80 dark:bg-amber-950/35 border border-amber-200/80 dark:border-amber-800/60 rounded-xl px-3.5 py-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    Źródło nie udostępniło automatycznie leadu ani liczb (ochrona strony lub limit wyszukiwania).
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    {onApplyPastedSourceText && (
                      <button
                        type="button"
                        onClick={() => {
                          setShowInlinePasteDrawer((prev) => !prev);
                          setInlinePasteError(null);
                          if (!inlinePasteUrl && activeNews.link) {
                            setInlinePasteUrl(activeNews.link);
                          }
                        }}
                        className="px-2.5 py-1 text-xs font-semibold bg-emerald-700 text-white rounded-md hover:bg-emerald-800 transition-colors whitespace-nowrap"
                      >
                        {showInlinePasteDrawer ? 'Ukryj pole' : 'Wklej fragment ze strony'}
                      </button>
                    )}
                    {onRequestManualInput && (
                      <button
                        type="button"
                        onClick={onRequestManualInput}
                        className="px-2.5 py-1 text-xs font-semibold bg-amber-900 dark:bg-amber-400 text-white dark:text-slate-950 rounded-md hover:opacity-90 transition-opacity whitespace-nowrap"
                      >
                        Uzupełnij liczby ręcznie
                      </button>
                    )}
                  </div>
                </div>

                {showInlinePasteDrawer && onApplyPastedSourceText && (
                  <div className="pt-2.5 border-t border-amber-200/70 dark:border-amber-800/60 space-y-2">
                    <p className="text-[11px] text-amber-900/90 dark:text-amber-200/90">
                      Wklej 2–3 zdania lub tabelkę ze strony banku/artykułu — system automatycznie wyciągnie liczby i odblokuje generowanie:
                    </p>
                    <textarea
                      rows={4}
                      value={inlinePasteText}
                      onChange={(e) => setInlinePasteText(e.target.value)}
                      placeholder="np. Toyota Bank podniósł oprocentowanie Indeksowanego Konta Oszczędnościowego do 5,8% do 100 000 zł..."
                      className="w-full px-3 py-2 text-xs bg-white dark:bg-[#0F1623] border border-amber-300/80 dark:border-amber-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600 resize-y"
                    />
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="url"
                        value={inlinePasteUrl}
                        onChange={(e) => setInlinePasteUrl(e.target.value)}
                        placeholder="Opcjonalny URL źródła (https://...)"
                        className="flex-1 min-w-[200px] px-3 py-1.5 text-xs bg-white dark:bg-[#0F1623] border border-amber-300/80 dark:border-amber-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:border-emerald-600"
                      />
                      <button
                        type="button"
                        onClick={() => void handleApplyInlinePaste()}
                        disabled={applyingInlinePaste}
                        className="px-3 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
                      >
                        {applyingInlinePaste ? 'Wyciągam liczby...' : 'Wyciągnij liczby i odblokuj'}
                      </button>
                    </div>
                    {inlinePasteError && (
                      <p className="text-[11px] font-medium text-red-700 dark:text-red-300">
                        {inlinePasteError}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}

            {activeNews.articleFacts && activeNews.articleFacts.length > 0 && (
              <div className="pt-3 border-t border-slate-100 dark:border-slate-800/80 space-y-2 min-w-0">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                  Kluczowe liczby i fakty ze źródła
                </p>
                <ul className="space-y-2 max-h-56 overflow-y-auto pr-1 min-w-0">
                  {activeNews.articleFacts.slice(0, 5).map((fact, idx) => (
                    <li
                      key={idx}
                      className="flex items-start gap-2.5 rounded-lg bg-slate-50/90 dark:bg-slate-900/50 border border-slate-200/70 dark:border-slate-800/80 px-3 py-2 text-xs text-slate-700 dark:text-slate-200 leading-relaxed tabular-nums min-w-0"
                    >
                      <span className="font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 shrink-0 mt-px">
                        {idx + 1}.
                      </span>
                      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                        {fact}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : (
          <div className="pb-4 border-b border-slate-100 dark:border-slate-800/80 min-w-0">
            <h1 className="text-xl font-display font-bold text-slate-900 dark:text-slate-100 [overflow-wrap:anywhere]">
              Wybierz temat z listy Wybory AI
            </h1>
            <p className="text-sm text-slate-500 dark:text-slate-400 mt-1 [overflow-wrap:anywhere]">
              Lub przełącz na zakładkę „Własny tekst”, aby wkleić dowolną wiadomość gospodarczą.
            </p>
          </div>
        )}

        <div className="bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800/80 rounded-xl p-4 grid grid-cols-1 sm:grid-cols-2 2xl:grid-cols-3 gap-3.5 min-w-0">
          <div className="min-w-0">
            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
              Formuła hooka (0–2s)
            </label>
            <select
              value={hookFormula}
              onChange={(e) => onHookFormulaChange(e.target.value as HookFormula)}
              className="w-full px-3 py-2 text-xs bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-700/80 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-600 dark:focus:border-emerald-500"
            >
              {HOOK_FORMULAS.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
            </select>
          </div>

          <div className="min-w-0">
            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
              Format viralowy wideo
            </label>
            <select
              value={videoFormat}
              onChange={(e) => onVideoFormatChange(e.target.value as VideoFormat)}
              className="w-full min-w-0 px-3 py-2 text-xs bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-700/80 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-600 dark:focus:border-emerald-500"
            >
              {VIDEO_FORMATS.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
            </select>
          </div>

          <div className="min-w-0">
            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
              Liczba scen 9:16 (Pixabay + Pexels)
            </label>
            <select
              value={sceneCountMode}
              onChange={(e) => onSceneCountModeChange(e.target.value as SceneCountMode)}
              className="w-full min-w-0 px-3 py-2 text-xs bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-700/80 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-600 dark:focus:border-emerald-500"
            >
              {SCENE_COUNT_MODES.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label} ({m.hint})
                </option>
              ))}
            </select>
          </div>

          <div className="min-w-0">
            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
              Integracja oferty z oferty-kredytowe.pl
            </label>
            <select
              value={offerMode}
              onChange={(e) => onOfferModeChange(e.target.value as OfferIntegrationMode)}
              className="w-full min-w-0 px-3 py-2 text-xs bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-700/80 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-600 dark:focus:border-emerald-500"
            >
              <option value="bridge_and_comment">
                Scena finałowa mostek + przypięty komentarz (Zalecane)
              </option>
              <option value="comment_only">
                Tylko opis i przypięty komentarz (100% czysty skrypt)
              </option>
              <option value="none">Bez oferty partnerskiej (samo CTA)</option>
            </select>
          </div>

          <div className="min-w-0">
            <label className="block text-[11px] font-medium text-slate-600 dark:text-slate-400 mb-1">
              Wybór oferty docelowej
            </label>
            <select
              value={lockedOfferId}
              onChange={(e) => onLockedOfferIdChange(e.target.value)}
              disabled={offerMode === 'none'}
              className="w-full min-w-0 px-3 py-2 text-xs bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-700/80 rounded-lg text-slate-900 dark:text-slate-100 disabled:opacity-50 focus:outline-none focus:border-emerald-600 dark:focus:border-emerald-500"
            >
              <option value="">Automatyczne dopasowanie do newsa</option>
              {handyOffers.some((o) => o.enabled || o.id === lockedOfferId) && (
                <optgroup label="Katalog podręczny AI (aktualne oferty)">
                  {handyOffers
                    .filter((o) => o.enabled || o.id === lockedOfferId)
                    .map((h) => (
                      <option key={h.id} value={h.id}>
                        {h.bank}: {h.title} · {h.headlineMetric}
                      </option>
                    ))}
                </optgroup>
              )}
              <optgroup label="Portal partnerski (tmlead.pl / RF24)">
                {offers
                  .filter((o) => o.enabled || o.id === lockedOfferId)
                  .map((offer) => {
                    const metricHint =
                      offer.rrsoPercent !== undefined
                        ? ` · ${offer.category === 'lokata-oszczednosci' ? '' : 'RRSO '}${offer.rrsoPercent}%`
                        : offer.bonusPln !== undefined
                        ? ` · Premia ${offer.bonusPln} zł`
                        : '';
                    return (
                      <option key={offer.id} value={offer.id}>
                        {offer.categoryLabel}: {offer.title}
                        {metricHint}
                      </option>
                    );
                  })}
              </optgroup>
            </select>
            {lockedOfferId && offerMode !== 'none' && (() => {
              const selectedPortal = offers.find((o) => o.id === lockedOfferId);
              const selectedHandy = handyOffers.find((o) => o.id === lockedOfferId);
              const selectedName = selectedPortal
                ? selectedPortal.title
                : selectedHandy
                ? `${selectedHandy.bank} · ${selectedHandy.title}`
                : null;
              if (!selectedName) return null;
              return (
                <p className="mt-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400 truncate">
                  Wybrana do skryptu: {selectedName}
                </p>
              );
            })()}
          </div>

          <div className="flex items-end min-w-0">
            <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-snug py-2 min-w-0 [overflow-wrap:anywhere]">
              Źródło faktów: kanały RSS i treść artykułu (tylko RSS i treść artykułu)
            </p>
          </div>
        </div>

        {matchingHandyOffers.length > 0 && offerMode !== 'none' && (
          <div className="flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 rounded-xl bg-emerald-50/70 dark:bg-emerald-950/25 border border-emerald-200/80 dark:border-emerald-900/60 text-xs">
            <div className="min-w-0 flex-1">
              <div className="font-semibold text-emerald-900 dark:text-emerald-200 truncate">
                Katalog podręczny AI: {matchingHandyOffers[0].offer.bank} ·{' '}
                {matchingHandyOffers[0].offer.title} ({matchingHandyOffers[0].offer.headlineMetric})
              </div>
              <div className="text-[11px] text-emerald-800/80 dark:text-emerald-300/80 truncate">
                {matchingHandyOffers[0].reason}
                {matchingHandyOffers[0].offer.validUntil
                  ? ` · Ważna do ${new Date(matchingHandyOffers[0].offer.validUntil).toLocaleDateString('pl-PL')}`
                  : ''}
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => onLockedOfferIdChange(matchingHandyOffers[0].offer.id)}
                className="px-2.5 py-1 text-[11px] font-semibold bg-emerald-600 hover:bg-emerald-700 text-white rounded-md transition-colors whitespace-nowrap"
              >
                {lockedOfferId === matchingHandyOffers[0].offer.id ? 'Wybrana' : 'Użyj w skrypcie'}
              </button>
              {onOpenHandyCatalog && (
                <button
                  type="button"
                  onClick={onOpenHandyCatalog}
                  className="px-2.5 py-1 text-[11px] font-medium text-emerald-800 dark:text-emerald-300 hover:underline whitespace-nowrap"
                >
                  Katalog podręczny
                </button>
              )}
            </div>
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 pt-1 min-w-0">
          <p className="text-xs text-slate-500 dark:text-slate-400 flex-1 min-w-0 [overflow-wrap:anywhere]">
            Zasady strategii: hook ≤14 słów i konkretna stawka · jedna oś historii · payoff przed CTA · bez reklamy w scenach 1–N-1
          </p>
          <button
            type="button"
            onClick={onGenerate}
            disabled={generating || !activeNews}
            className="flex items-center gap-2 px-5 py-2.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-40 rounded-lg shadow-xs transition-colors whitespace-nowrap shrink-0"
          >
            <Sparkles className="w-4 h-4" />
            {generating ? 'Generuję skrypt 9:16...' : 'Generuj skrypt 9:16'}
          </button>
        </div>

        {error && (
          <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/70 rounded-xl text-xs text-red-700 dark:text-red-300 space-y-2">
            <div className="flex items-center gap-2 font-medium">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{error}</span>
            </div>
            {errorContext && (
              <div className="bg-white/80 dark:bg-[#0F1623] border border-red-200 dark:border-red-900/60 rounded-lg p-2.5 text-slate-800 dark:text-slate-200 space-y-2">
                <p className="text-[11px] leading-snug">
                  <strong>Kontekst nad którym pracował model:</strong> {errorContext}
                </p>
                <button
                  type="button"
                  onClick={onGenerate}
                  disabled={generating || !activeNews}
                  className="px-3 py-1.5 text-[11px] font-semibold text-white dark:text-slate-900 bg-slate-900 dark:bg-slate-100 hover:bg-slate-800 dark:hover:bg-slate-200 rounded-md transition-colors"
                >
                  Kontynuuj generowanie z zachowanym kontekstem
                </button>
              </div>
            )}
          </div>
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100 dark:border-slate-800/80 text-xs">
          <div className="flex items-center gap-2 text-slate-500 dark:text-slate-400">
            <BookOpen className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>
              NotebookLM: każdy wygenerowany skrypt (standardowo 8 scen 9:16) tworzy osobny notatnik automatycznie
            </span>
          </div>
          {driveUserEmail ? (
            <span className="text-emerald-700 dark:text-emerald-400 font-medium whitespace-nowrap">
              Google aktywne: {driveUserEmail}
            </span>
          ) : rememberedGoogleEmail ? (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-amber-700 dark:text-amber-400 font-medium whitespace-nowrap">
                Zapamiętane: {rememberedGoogleEmail}
              </span>
              <button
                type="button"
                onClick={() => void handleConnectGoogleDrive()}
                className="text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300 font-semibold whitespace-nowrap"
              >
                Odśwież dostęp
              </button>
              <button
                type="button"
                onClick={() => void handleConnectGoogleDrive({ forceAccountChooser: true })}
                className="text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 font-medium whitespace-nowrap"
              >
                Zmień konto
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => void handleConnectGoogleDrive()}
              className="text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300 font-semibold whitespace-nowrap"
            >
              Połącz konto Google przed generowaniem
            </button>
          )}
        </div>
      </div>

      {/* Non-overwriting Generated Scripts List */}
      {scriptHistory.length > 0 && (
        <div className="bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-5 space-y-3 transition-colors">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <History className="w-4 h-4 text-slate-500 dark:text-slate-400" />
              <h2 className="text-sm font-display font-bold text-slate-900 dark:text-slate-100">
                Wygenerowane skrypty
              </h2>
              <span className="text-xs font-mono text-slate-500 dark:text-slate-400 tabular-nums">
                ({scriptHistory.length})
              </span>
            </div>
            <span className="text-[11px] text-slate-500 dark:text-slate-400">
              Każde generowanie tworzy nową pozycję bez nadpisywania
            </span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 max-h-56 overflow-y-auto pr-0.5">
            {scriptHistory.map((entry, idx) => {
              const isSelected = activeEntry?.id === entry.id;
              const isConfirmingDelete = confirmDeleteId === entry.id;

              return (
                <div
                  key={entry.id}
                  className={`border rounded-xl p-3 flex flex-col justify-between gap-2 transition-colors ${
                    isSelected
                      ? 'border-emerald-600/50 dark:border-emerald-500/50 bg-emerald-500/[0.06] dark:bg-emerald-500/[0.10]'
                      : 'border-slate-200/80 dark:border-slate-800 bg-[#F7F9FC] dark:bg-[#0B101B] hover:border-slate-300 dark:hover:border-slate-700'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectHistoryEntry(entry.id)}
                    className="text-left space-y-1 w-full"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                      <span>
                        #{scriptHistory.length - idx} · {formatEntryDate(entry.createdAt)}
                      </span>
                      <span>
                        {entry.attachedAssets.length} graf.
                        {entry.driveFolderUrl ? ' · Na Dysku' : ''}
                        {entry.notebookUrl ? ' · NotebookLM' : ''}
                      </span>
                    </div>
                    <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 line-clamp-1">
                      {entry.script.scriptTitle}
                    </div>
                  </button>

                  <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-slate-200/70 dark:border-slate-800">
                    {entry.driveFolderUrl || entry.notebookUrl ? (
                      <div className="flex flex-wrap items-center gap-2.5 text-[11px] font-medium">
                        {entry.notebookUrl && (
                          <a
                            href={entry.notebookUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300"
                          >
                            <BookOpen className="w-3 h-3" />
                            NotebookLM
                          </a>
                        )}
                        {entry.driveFolderUrl && (
                          <a
                            href={entry.driveFolderUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-slate-700 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100"
                          >
                            <FolderOpen className="w-3 h-3" />
                            „srypty”
                          </a>
                        )}
                      </div>
                    ) : (
                      <span className="text-[11px] text-slate-400 dark:text-slate-500">
                        {isSelected ? 'Aktywny w edytorze' : 'Kliknij, aby otworzyć'}
                      </span>
                    )}

                    {isConfirmingDelete ? (
                      <div className="flex items-center gap-1.5 text-[11px]">
                        <button
                          type="button"
                          onClick={() => {
                            onDeleteHistoryEntry(entry.id);
                            setConfirmDeleteId(null);
                          }}
                          className="font-semibold text-red-700 dark:text-red-400 hover:underline"
                        >
                          Usuń
                        </button>
                        <span aria-hidden="true" className="text-slate-400 dark:text-slate-600">·</span>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="text-slate-600 dark:text-slate-400 hover:underline"
                        >
                          Anuluj
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(entry.id)}
                        aria-label={`Usuń skrypt ${entry.script.scriptTitle}`}
                        className="text-slate-400 dark:text-slate-500 hover:text-red-600 dark:hover:text-red-400 transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Loading Skeleton */}
      {generating && (
        <div className="space-y-4">
          {[1, 2, 3].map((n) => (
            <div
              key={n}
              className="bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-5 space-y-3 animate-pulse"
            >
              <div className="h-4 bg-slate-200 dark:bg-slate-800 rounded w-1/3" />
              <div className="h-10 bg-slate-100 dark:bg-slate-800/60 rounded w-full" />
              <div className="h-16 bg-slate-100 dark:bg-slate-800/60 rounded w-full" />
            </div>
          ))}
        </div>
      )}

      {/* Generated Result */}
      {!generating && script && (
        <>
          {/* Strategy Summary & Export Bar */}
          <div className="bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-5 sm:p-6 space-y-4 transition-colors">
            {script.failoverNotice && (
              <div className="p-3 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/70 text-xs text-amber-950 dark:text-amber-200 space-y-1">
                <div className="flex items-center gap-1.5 font-semibold">
                  <KeyRound className="w-3.5 h-3.5 text-amber-700 dark:text-amber-400 shrink-0" />
                  <span>
                    Przełączono na {script.failoverNotice.activeKeyLabel} ({script.failoverNotice.reason})
                  </span>
                </div>
                <p className="text-[11px] text-amber-900 dark:text-amber-200/90 leading-snug">
                  <strong>Kontynuowany kontekst:</strong> {script.failoverNotice.contextSummary}
                </p>
              </div>
            )}
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-display font-bold text-slate-900 dark:text-slate-100">
                  {script.scriptTitle}
                </h2>
                <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500 dark:text-slate-400 mt-1 tabular-nums">
                  <span>{script.hookAnalysis.formulaLabel}</span>
                  <span aria-hidden="true">·</span>
                  <span>{script.hookAnalysis.formatLabel}</span>
                  <span aria-hidden="true">·</span>
                  <span>Czas: {script.totalDurationSec}s</span>
                  <span aria-hidden="true">·</span>
                  <span>
                    Wyzwalacze: {script.hookAnalysis.triggersUsed.join(', ')}
                  </span>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                {stockState.status === 'ready' && stockState.bundleDownloadUrl && (
                  <button
                    type="button"
                    onClick={() => void handleDownloadStockBundleZip()}
                    disabled={downloadingZip}
                    className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-700/80 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    {downloadingZip ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Archive className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                    )}
                    Paczka MP4 (.zip)
                  </button>
                )}

                <button
                  type="button"
                  onClick={() =>
                    copyText('full', buildCreatorExport(script, activeAttachedAssets))
                  }
                  title="Pełna notatka produkcyjna (tekst, opisy pod platformy i linki)"
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-700/80 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap"
                >
                  {copiedKey === 'full' ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                      Skopiowano
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      Kopiuj tekst
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() =>
                    copyText(
                      'json',
                      JSON.stringify(buildJsonPayload(script, activeEntry), null, 2),
                    )
                  }
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-700/80 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap"
                >
                  {copiedKey === 'json' ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                      Skopiowano JSON
                    </>
                  ) : (
                    <>
                      <FileJson className="w-3.5 h-3.5" />
                      JSON
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => downloadJson(script)}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-700/80 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-lg transition-colors whitespace-nowrap"
                >
                  <Download className="w-3.5 h-3.5" />
                  .json
                </button>

                <button
                  type="button"
                  onClick={() => void handleDownloadPdf(script)}
                  disabled={exportingPdf}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-300 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-700/80 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap"
                >
                  <FileText className="w-3.5 h-3.5" />
                  {exportingPdf ? 'PDF...' : '.pdf'}
                </button>

                {activeEntry && (
                  <>
                    <button
                      type="button"
                      onClick={() => onSyncNotebookLm(activeEntry)}
                      disabled={notebookSyncingId === activeEntry.id}
                      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-900 dark:text-slate-100 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-40 rounded-lg transition-colors whitespace-nowrap"
                    >
                      {notebookSyncingId === activeEntry.id ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          NotebookLM...
                        </>
                      ) : activeEntry.notebookUrl ? (
                        <>
                          <RefreshCw className="w-3.5 h-3.5" />
                          Nowy NotebookLM
                        </>
                      ) : (
                        <>
                          <BookOpen className="w-3.5 h-3.5" />
                          NotebookLM
                        </>
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleSaveToGoogleDrive(activeEntry)}
                      disabled={savingDrive}
                      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-slate-900 dark:bg-slate-100 dark:text-slate-950 hover:bg-slate-800 dark:hover:bg-white disabled:opacity-40 rounded-lg transition-colors whitespace-nowrap"
                    >
                      <Cloud className="w-3.5 h-3.5" />
                      {savingDrive ? 'Zapisuję...' : 'Zapisz na Dysku'}
                    </button>
                  </>
                )}

                <button
                  type="button"
                  onClick={() =>
                    setExportPreviewMode((m) =>
                      m === 'none' ? 'readable' : 'none',
                    )
                  }
                  className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 border border-slate-200/80 dark:border-slate-700/80 rounded-lg transition-colors whitespace-nowrap"
                >
                  <Eye className="w-3.5 h-3.5" />
                  {exportPreviewMode === 'none' ? 'Podgląd' : 'Ukryj'}
                </button>
              </div>
            </div>

            {/* Google Drive & NotebookLM Account Status Bar */}
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs pt-3 border-t border-slate-100 dark:border-slate-800/80">
              <div className="flex items-center gap-2 text-slate-500 dark:text-slate-400">
                <FolderOpen className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span>
                  Google: autozapis do <strong className="text-slate-900 dark:text-slate-100">NotebookLM</strong> (nowy notatnik / skrypt) i folder <strong className="text-slate-900 dark:text-slate-100">srypty</strong>
                </span>
              </div>
              {driveUserEmail ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-emerald-700 dark:text-emerald-400 font-medium">{driveUserEmail}</span>
                  <button
                    type="button"
                    onClick={() => void handleConnectGoogleDrive({ forceAccountChooser: true })}
                    className="text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 font-medium whitespace-nowrap"
                  >
                    Zmień konto
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDisconnectGoogleDrive()}
                    className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 font-medium whitespace-nowrap"
                  >
                    <LogOut className="w-3 h-3" />
                    Wyloguj
                  </button>
                </div>
              ) : rememberedGoogleEmail ? (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-amber-700 dark:text-amber-400 font-medium">
                    Zapamiętane: {rememberedGoogleEmail}
                  </span>
                  <GoogleSignInButton
                    onClick={() => void handleConnectGoogleDrive()}
                    label="Odśwież dostęp Google"
                  />
                  <button
                    type="button"
                    onClick={() => void handleConnectGoogleDrive({ forceAccountChooser: true })}
                    className="text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 font-medium whitespace-nowrap"
                  >
                    Zmień konto
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDisconnectGoogleDrive()}
                    className="inline-flex items-center gap-1 text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100 font-medium whitespace-nowrap"
                  >
                    <LogOut className="w-3 h-3" />
                    Wyloguj
                  </button>
                </div>
              ) : (
                <GoogleSignInButton
                  onClick={() => void handleConnectGoogleDrive()}
                />
              )}
            </div>

            {activeEntry && notebookSyncingId === activeEntry.id && (
              <div className="p-3 bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-lg text-xs text-slate-800 dark:text-slate-200 flex items-center gap-2">
                <Loader2 className="w-4 h-4 text-emerald-700 dark:text-emerald-400 animate-spin shrink-0" />
                <span>
                  Tworzę nowy notatnik w <strong>NotebookLM</strong> z pakietem produkcyjnym 9:16 ({script.clips.length} scen, lektor, napisy i CTA)...
                </span>
              </div>
            )}

            {activeEntry &&
              notebookNeedsAuthId === activeEntry.id &&
              notebookSyncingId !== activeEntry.id &&
              !activeEntry.notebookUrl && (
                <div className="p-3 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/70 rounded-lg text-xs text-amber-950 dark:text-amber-200 flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-0.5">
                    <div className="font-semibold">
                      Autoryzuj konto Google, aby automatycznie zapisać skrypt w NotebookLM
                    </div>
                    <p className="text-[11px] text-amber-900 dark:text-amber-200/90">
                      Po połączeniu w tej sesji każdy kolejny wygenerowany skrypt trafi do nowego notatnika w NotebookLM od razu automatycznie.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => onSyncNotebookLm(activeEntry)}
                    className="px-3.5 py-2 text-xs font-semibold text-white dark:text-slate-900 bg-slate-900 dark:bg-slate-100 hover:bg-slate-800 dark:hover:bg-slate-200 rounded-lg transition-colors whitespace-nowrap shrink-0"
                  >
                    Połącz Google i wyślij do NotebookLM
                  </button>
                </div>
              )}

            {activeEntry?.notebookUrl && notebookSyncingId !== activeEntry.id && (
              <div className="p-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 rounded-lg text-xs text-emerald-950 dark:text-emerald-100 flex flex-wrap items-center justify-between gap-3">
                <div className="space-y-0.5 min-w-0">
                  <div className="flex items-center gap-1.5 font-semibold text-emerald-900 dark:text-emerald-200">
                    <BookOpen className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">
                      Zapisano w NotebookLM: {activeEntry.notebookTitle || activeEntry.script.scriptTitle}
                    </span>
                  </div>
                  <div className="text-[11px] text-emerald-800 dark:text-emerald-300 tabular-nums">
                    Źródła w notatniku: {activeEntry.notebookSourceCount ?? 1} (scenariusz 9:16 Full HD)
                    {activeEntry.notebookSyncedAt
                      ? ` · ${formatEntryDate(activeEntry.notebookSyncedAt)}`
                      : ''}
                  </div>
                </div>
                <a
                  href={activeEntry.notebookUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  Otwórz notatnik w NotebookLM
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              </div>
            )}

            {activeEntry && notebookWarning?.entryId === activeEntry.id && (
              <div className="p-3 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/70 rounded-lg text-xs text-amber-900 dark:text-amber-200 flex items-center justify-between gap-2">
                <span>{notebookWarning.message}</span>
                <button
                  type="button"
                  onClick={onDismissNotebookWarning}
                  className="font-bold hover:underline shrink-0"
                >
                  ✕
                </button>
              </div>
            )}

            {activeEntry && notebookError?.entryId === activeEntry.id && (
              <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/70 rounded-lg text-xs text-red-800 dark:text-red-300 space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{notebookError.message}</span>
                  </div>
                  <button
                    type="button"
                    onClick={onDismissNotebookError}
                    className="font-bold hover:underline shrink-0"
                  >
                    ✕
                  </button>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => onSyncNotebookLm(activeEntry)}
                    disabled={notebookSyncingId === activeEntry.id}
                    className="px-3 py-1.5 text-[11px] font-semibold text-white dark:text-slate-900 bg-slate-900 dark:bg-slate-100 hover:bg-slate-800 dark:hover:bg-slate-200 rounded-md transition-colors whitespace-nowrap"
                  >
                    Spróbuj ponownie
                  </button>
                  {notebookError.needsFallback && (
                    <button
                      type="button"
                      onClick={() => onSaveNotebookFallbackDoc(activeEntry)}
                      disabled={notebookFallbackSavingId === activeEntry.id}
                      className="px-3 py-1.5 text-[11px] font-semibold text-slate-900 dark:text-slate-100 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-md transition-colors whitespace-nowrap"
                    >
                      {notebookFallbackSavingId === activeEntry.id
                        ? 'Zapisuję Google Doc...'
                        : 'Zapisz jako Google Doc (import do NotebookLM)'}
                    </button>
                  )}
                </div>
              </div>
            )}

            {activeEntry?.notebookFallbackDocUrl && (
              <div className="p-3 bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800 rounded-lg text-xs text-slate-800 dark:text-slate-200 flex flex-wrap items-center justify-between gap-2">
                <span>
                  Zapisano arkusz produkcyjny 9:16 jako Google Doc (gotowy do importu w NotebookLM przez <strong>Dodaj źródło → Dokumenty Google</strong>).
                </span>
                <div className="flex flex-wrap items-center gap-3">
                  <a
                    href={activeEntry.notebookFallbackDocUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-semibold text-emerald-700 dark:text-emerald-400 hover:underline whitespace-nowrap"
                  >
                    Otwórz Google Doc
                    <ExternalLink className="w-3 h-3" />
                  </a>
                  <a
                    href="https://notebooklm.google.com/"
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-semibold text-slate-700 dark:text-slate-300 hover:underline whitespace-nowrap"
                  >
                    Otwórz NotebookLM
                    <ExternalLink className="w-3 h-3" />
                  </a>
                </div>
              </div>
            )}

            {pdfError && (
              <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/70 rounded-lg text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{pdfError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setPdfError(null)}
                  className="font-bold hover:underline"
                >
                  ✕
                </button>
              </div>
            )}

            {driveError && (
              <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/70 rounded-lg text-xs text-red-700 dark:text-red-300 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{driveError}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setDriveError(null)}
                  className="font-bold hover:underline"
                >
                  ✕
                </button>
              </div>
            )}

            {driveResultBanner && (
              <div className="p-3 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/70 rounded-lg text-xs text-emerald-900 dark:text-emerald-200 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold">
                    Zapisano nową pozycję w folderze „srypty” na Dysku Google!
                  </span>
                  <button
                    type="button"
                    onClick={() => setDriveResultBanner(null)}
                    className="text-emerald-900 dark:text-emerald-200 font-bold hover:underline"
                  >
                    ✕
                  </button>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-emerald-800 dark:text-emerald-300">
                  {driveResultBanner.folderWebViewLink && (
                    <a
                      href={driveResultBanner.folderWebViewLink}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 font-semibold underline"
                    >
                      Otwórz podfolder skryptu
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  )}
                  <a
                    href={driveResultBanner.rootFolderWebViewLink}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 underline"
                  >
                    Folder główny „srypty”
                    <ExternalLink className="w-3 h-3" />
                  </a>
                  <span className="tabular-nums">
                    Wysłane grafiki oferty: {driveResultBanner.uploadedImages.length}
                  </span>
                </div>
                {driveResultBanner.skippedAssets.length > 0 && (
                  <p className="text-[11px] text-amber-800 dark:text-amber-300">
                    Pominięto (niedostępne zdalnie): {driveResultBanner.skippedAssets.join(', ')}
                  </p>
                )}
              </div>
            )}

            {exportPreviewMode !== 'none' && (
              <div className="border border-slate-200 dark:border-slate-800 rounded-lg overflow-hidden bg-slate-50 dark:bg-slate-950">
                <div className="px-3 py-2 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2 bg-white dark:bg-slate-900">
                  <div className="flex items-center gap-1 p-0.5 bg-slate-100 dark:bg-slate-800 rounded-md">
                    <button
                      type="button"
                      onClick={() => setExportPreviewMode('readable')}
                      className={`px-2.5 py-1 text-[11px] font-medium rounded transition-colors ${
                        exportPreviewMode === 'readable'
                          ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      Format dla twórcy
                    </button>
                    <button
                      type="button"
                      onClick={() => setExportPreviewMode('json')}
                      className={`px-2.5 py-1 text-[11px] font-medium rounded transition-colors ${
                        exportPreviewMode === 'json'
                          ? 'bg-white dark:bg-slate-950 text-slate-900 dark:text-slate-100 shadow-xs'
                          : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                      }`}
                    >
                      Format JSON
                    </button>
                  </div>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    Synchronizuje się na żywo z Twoimi poprawkami
                  </span>
                </div>
                <pre className="p-3.5 text-xs font-mono text-slate-800 dark:text-slate-200 whitespace-pre-wrap max-h-64 overflow-y-auto leading-relaxed">
                  {exportPreviewMode === 'json'
                    ? JSON.stringify(buildJsonPayload(script, activeEntry), null, 2)
                    : buildCreatorExport(script, activeAttachedAssets)}
                </pre>
              </div>
            )}

            <div className="text-xs text-slate-600 dark:text-slate-300 pt-3 border-t border-slate-100 dark:border-slate-800/80 leading-relaxed">
              <strong className="text-slate-900 dark:text-slate-100">Ocena zgodności ze strategią:</strong>{' '}
              {script.hookAnalysis.viralComplianceNote}
            </div>
          </div>

          {/* Decyzja CTA i Karta 9:16 (Pre-TTS Control Block, Zero LLM / Zero TTS Cost) */}
          {(() => {
            const snap: OfferDecisionSnapshot | undefined = script.offerDecisionSnapshot;
            const candidates: OfferSnapshotCandidate[] = script.offerCandidates ?? [];
            const modeLabels: Array<{ id: CtaDecisionMode; label: string }> = [
              { id: 'product_card', label: 'Karta produktu' },
              { id: 'category_or_calculator_card', label: 'Kategoria / Kalkulator' },
              { id: 'neutral_cta', label: 'Neutralne CTA' },
            ];
            const selectedCandidateId =
              effectiveCtaMode === 'product_card'
                ? snap?.offerId || script.matchedOffer?.offerId || ''
                : effectiveCtaMode === 'category_or_calculator_card'
                ? snap?.calculatorId || snap?.categoryId || script.conversionContext?.calculatorId || ''
                : '';
            const displayLabel =
              snap?.displayLabel ||
              script.matchedOffer?.title ||
              (effectiveCtaMode === 'neutral_cta'
                ? 'Neutralne zakończenie (bez linku partnerskiego)'
                : 'Zestawienie raport-finansowy24.pl');
            const displayValue = snap?.displayValue || script.matchedOffer?.displayValue || '';
            const displayBenefit =
              snap?.displayBenefit ||
              script.matchedOffer?.displayBenefit ||
              (effectiveCtaMode === 'neutral_cta'
                ? 'Widzowie nie są odsyłani do oferty — temat ma charakter czysto informacyjny.'
                : 'Aktualne zestawienie i porównanie parametrów w jednym miejscu.');
            const displayCta =
              snap?.displayCta ||
              script.matchedOffer?.displayCta ||
              (effectiveCtaMode === 'neutral_cta'
                ? 'Obserwuj kanał po codzienne analizy'
                : 'Sprawdź na raport-finansowy24.pl');
            const canonicalUrl =
              snap?.canonicalUrl ||
              script.matchedOffer?.canonicalUrl ||
              script.conversionContext?.canonicalUrl ||
              (effectiveCtaMode === 'neutral_cta'
                ? ''
                : 'https://raport-finansowy24.pl/savings');

            return (
              <div className="bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-5 sm:p-6 space-y-4 transition-colors">
                <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-slate-100 dark:border-slate-800/80">
                  <div className="space-y-0.5">
                    <h3 className="text-sm font-display font-bold text-slate-900 dark:text-slate-100">
                      Decyzja CTA i Karta 9:16
                    </h3>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      Zmiana karty lub trybu aktualizuje podgląd 9:16 i kartę końcową bez regeneracji skryptu ani płatnego lektora.
                    </p>
                  </div>
                  <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 tabular-nums whitespace-nowrap">
                    {snap ? (
                      <>
                        Dopasowanie: <strong className="text-slate-800 dark:text-slate-200">{snap.fitScore}/100</strong>
                        {snap.sourceVersion ? ` · Katalog ${snap.sourceVersion}` : ''}
                      </>
                    ) : (
                      'Tryb zapisany'
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                  <div className="space-y-2">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                      Tryb karty końcowej
                    </div>
                    <div className="flex flex-wrap items-center gap-1 p-1 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800 rounded-xl">
                      {modeLabels.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          disabled={updatingSnapshot || !onUpdateOfferSnapshot}
                          onClick={() => {
                            if (m.id === effectiveCtaMode) return;
                            onUpdateOfferSnapshot?.({ ctaMode: m.id });
                          }}
                          className={`flex-1 px-2.5 py-1.5 text-[11px] font-medium rounded-lg transition-colors whitespace-nowrap disabled:opacity-50 ${
                            effectiveCtaMode === m.id
                              ? 'bg-white dark:bg-[#0F1623] text-emerald-700 dark:text-emerald-400 font-semibold shadow-xs ring-1 ring-slate-200/80 dark:ring-slate-700/80'
                              : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                          }`}
                        >
                          {m.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-y-2">
                    <label
                      htmlFor="cta-candidate-select"
                      className="block text-[11px] font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400"
                    >
                      Wybierz ofertę lub kalkulator z katalogu
                    </label>
                    <div className="flex items-center gap-2">
                      <select
                        id="cta-candidate-select"
                        disabled={updatingSnapshot || !onUpdateOfferSnapshot || candidates.length === 0}
                        value={selectedCandidateId}
                        onChange={(e) => {
                          const picked = candidates.find(
                            (c) => (c.offerId || c.calculatorId || c.categoryId || c.id) === e.target.value,
                          );
                          if (!picked) return;
                          onUpdateOfferSnapshot?.({
                            ctaMode: picked.ctaMode,
                            ...(picked.offerId ? { offerId: picked.offerId } : {}),
                            ...(picked.categoryId || picked.calculatorId
                              ? { categoryId: picked.calculatorId || picked.categoryId }
                              : {}),
                          });
                        }}
                        className="w-full px-3 py-1.5 text-xs bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-700/80 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-600 disabled:opacity-50"
                      >
                        {candidates.length === 0 ? (
                          <option value="">Brak zapisanych kandydatów (użyj przycisków trybu)</option>
                        ) : (
                          candidates.map((cand) => {
                            const val = cand.offerId || cand.calculatorId || cand.categoryId || cand.id;
                            const tag =
                              cand.ctaMode === 'product_card' ? 'Oferta' : 'Kalkulator/Kategoria';
                            return (
                              <option key={`${cand.ctaMode}-${cand.id}`} value={val}>
                                [{tag} · {cand.fitScore}/100] {cand.label}
                              </option>
                            );
                          })
                        )}
                      </select>
                      {updatingSnapshot && (
                        <Loader2 className="w-4 h-4 animate-spin text-emerald-600 shrink-0" />
                      )}
                    </div>
                  </div>
                </div>

                {snap?.fitReason && (
                  <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                    <strong className="text-slate-800 dark:text-slate-200">Uzasadnienie dopasowania:</strong>{' '}
                    {snap.fitReason}
                  </p>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-200/70 dark:divide-slate-800/80 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800/80 rounded-xl">
                  <div className="p-3 space-y-0.5">
                    <div className="text-[10px] uppercase tracking-wider text-slate-400 dark:text-slate-500 font-semibold">
                      Nagłówek karty
                    </div>
                    <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 line-clamp-2">
                      {displayLabel}
                    </div>
                  </div>
                  <div className="p-3 space-y-0.5 tabular-nums">
                    <div className="text-[10px] uppercase tracking-wider text-slate-400 dark:text-slate-500 font-semibold">
                      Kluczowy parametr
                    </div>
                    <div className="text-xs font-mono font-semibold text-emerald-700 dark:text-emerald-400">
                      {displayValue || 'Brak (czysta korzyść)'}
                    </div>
                  </div>
                  <div className="p-3 space-y-0.5">
                    <div className="text-[10px] uppercase tracking-wider text-slate-400 dark:text-slate-500 font-semibold">
                      Główna korzyść
                    </div>
                    <div className="text-xs text-slate-700 dark:text-slate-300 line-clamp-2">
                      {displayBenefit}
                    </div>
                  </div>
                  <div className="p-3 space-y-0.5">
                    <div className="text-[10px] uppercase tracking-wider text-slate-400 dark:text-slate-500 font-semibold">
                      Przycisk CTA
                    </div>
                    <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                      {displayCta}
                    </div>
                  </div>
                </div>

                {effectiveCtaMode !== 'neutral_cta' && (
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Warunki ofert i kampanii mogą się zmienić. Przed przejściem do partnera sprawdź aktualne szczegóły.
                  </p>
                )}

                {canonicalUrl && effectiveCtaMode !== 'neutral_cta' && (
                  <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-slate-800/80 text-xs">
                    <a
                      href={canonicalUrl}
                      target="_blank"
                      rel="noreferrer"
                      onClick={() =>
                        onTrackAffiliateEvent?.(
                          snap?.offerId || snap?.calculatorId || snap?.categoryId || 'snapshot-cta',
                          'click',
                          canonicalUrl,
                          {
                            ctaMode: effectiveCtaMode,
                            categoryId: snap?.categoryId,
                            calculatorId: snap?.calculatorId,
                            snapshotId: snap?.id,
                            canonicalUrl,
                          },
                        )
                      }
                      className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400 hover:underline font-mono truncate max-w-full"
                    >
                      <Link2 className="w-3.5 h-3.5 shrink-0" />
                      <span className="truncate">{canonicalUrl}</span>
                      <ExternalLink className="w-3 h-3 shrink-0" />
                    </a>
                    <button
                      type="button"
                      onClick={() => {
                        copyText('snapshot-canonical-url', canonicalUrl);
                        onTrackAffiliateEvent?.(
                          snap?.offerId || snap?.calculatorId || snap?.categoryId || 'snapshot-cta',
                          'click',
                          canonicalUrl,
                          {
                            ctaMode: effectiveCtaMode,
                            categoryId: snap?.categoryId,
                            calculatorId: snap?.calculatorId,
                            snapshotId: snap?.id,
                            canonicalUrl,
                          },
                        );
                      }}
                      className="px-2.5 py-1 text-xs font-medium bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-700/80 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 rounded-lg transition-colors whitespace-nowrap"
                    >
                      {copiedKey === 'snapshot-canonical-url' ? 'Skopiowano URL' : 'Kopiuj kanoniczny URL'}
                    </button>
                  </div>
                )}
              </div>
            );
          })()}

          {/* Auto Stock Matcher (Pixabay + Pexels) + One-Take TTS + FFmpeg 9:16 Assembly */}
          <StockProductionStudio
            script={script}
            stockState={stockState}
            ttsState={ttsState}
            assembledVideo={assembledVideo}
            assembling={assembling}
            assembleError={assembleError}
            captionMode={captionMode}
            onCaptionModeChange={onCaptionModeChange}
            captionStyle={captionStyle}
            onCaptionStyleChange={onCaptionStyleChange}
            onRetryStockMatch={onRetryStockMatch}
            onRegenerateTts={onRegenerateTts}
            onAssembleVideo={onAssembleVideo}
            activeClipIndex={activeClipIndex}
            onSelectClip={onSelectClip}
            driveUserEmail={driveUserEmail}
            rememberedGoogleEmail={rememberedGoogleEmail}
            uploadingMp4ToDrive={uploadingMp4ToDrive}
            driveMp4Error={driveMp4Error || driveError}
            onConnectGoogleDrive={(options) => void handleConnectGoogleDrive(options)}
            onUploadMp4ToDrive={onUploadMp4ToDrive}
            onClearDriveMp4Error={() => {
              onClearDriveMp4Error?.();
              setDriveError(null);
            }}
          />

          {/* 8 Vertical Stock Scenes + Storyboard Timeline Rail */}
          {(() => {
            const duplicateSentences = findDuplicateVoiceoverSentences(script.clips);
            const lastSceneIndex = script.clips[script.clips.length - 1]?.index ?? script.clips.length;
            const qa = liveRetentionQa;
            return (
              <div className="space-y-4">
                {qa && (
                  <div
                    className={`bg-white dark:bg-[#0F1623] border rounded-2xl p-4 space-y-3 transition-colors ${
                      qa.status === 'blocked'
                        ? 'border-red-300/90 dark:border-red-900/80'
                        : qa.status === 'review'
                        ? 'border-amber-300/90 dark:border-amber-800/80'
                        : 'border-emerald-300/80 dark:border-emerald-800/70'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        {qa.status === 'blocked' ? (
                          <ShieldAlert className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0" />
                        ) : qa.status === 'review' ? (
                          <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                        ) : (
                          <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                        )}
                        <h3 className="text-xs font-display font-bold text-slate-900 dark:text-slate-100">
                          Bramka Retencji 9:16 (QA przed TTS i montażem)
                        </h3>
                        <span
                          className={`text-[11px] font-mono font-semibold uppercase ${
                            qa.status === 'blocked'
                              ? 'text-red-700 dark:text-red-400'
                              : qa.status === 'review'
                              ? 'text-amber-700 dark:text-amber-400'
                              : 'text-emerald-700 dark:text-emerald-400'
                          }`}
                        >
                          {qa.status === 'blocked'
                            ? 'ZABLOKOWANY'
                            : qa.status === 'review'
                            ? 'DO PRZEGLĄDU'
                            : 'ZALICZONY'}
                        </span>
                      </div>
                      <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 tabular-nums">
                        Hook: {qa.hookFormula ?? 'brak'} · Format: {qa.videoFormat ?? 'brak'} · Wyzwalacze: {qa.triggersCount}/3 maks.
                      </div>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-5 divide-y sm:divide-y-0 sm:divide-x divide-slate-200/70 dark:divide-slate-800/80 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800/80 rounded-xl">
                      <div className="px-3 py-2 space-y-0.5 tabular-nums">
                        <div className="text-[10px] uppercase tracking-wider text-slate-400 dark:text-slate-500 font-semibold">
                          Hook (0–2s)
                        </div>
                        <div
                          className={`text-xs font-mono font-semibold ${
                            qa.hookWordCount <= RETENTION_QA_MAX_HOOK_WORDS && qa.hookHasConcreteSignal
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-red-700 dark:text-red-400'
                          }`}
                        >
                          {qa.hookWordCount}/{RETENTION_QA_MAX_HOOK_WORDS} sł. · {qa.hookHasNumericToken ? 'Liczba OK' : qa.hookHasConcreteSignal ? 'Stawka OK' : 'Brak konkretu'}
                        </div>
                      </div>

                      <div className="px-3 py-2 space-y-0.5 tabular-nums">
                        <div className="text-[10px] uppercase tracking-wider text-slate-400 dark:text-slate-500 font-semibold">
                          Budżet słów
                        </div>
                        <div
                          className={`text-xs font-mono font-semibold ${
                            qa.totalVoiceoverWords > RETENTION_QA_HARD_MAX_WORDS
                              ? 'text-red-700 dark:text-red-400'
                              : qa.totalVoiceoverWords > RETENTION_QA_TARGET_WORDS
                              ? 'text-amber-700 dark:text-amber-400'
                              : 'text-emerald-700 dark:text-emerald-400'
                          }`}
                        >
                          {qa.totalVoiceoverWords}/{RETENTION_QA_TARGET_WORDS} sł. (max {RETENTION_QA_HARD_MAX_WORDS})
                        </div>
                      </div>

                      <div className="px-3 py-2 space-y-0.5">
                        <div className="text-[10px] uppercase tracking-wider text-slate-400 dark:text-slate-500 font-semibold">
                          Otwarcie (1–2)
                        </div>
                        <div
                          className={`text-xs font-mono font-semibold ${
                            qa.hasOpeningRedundancy
                              ? 'text-red-700 dark:text-red-400'
                              : 'text-emerald-700 dark:text-emerald-400'
                          }`}
                        >
                          {qa.hasOpeningRedundancy ? 'Powtórzenie' : 'Luka ciekawości OK'}
                        </div>
                      </div>

                      <div className="px-3 py-2 space-y-0.5 tabular-nums">
                        <div className="text-[10px] uppercase tracking-wider text-slate-400 dark:text-slate-500 font-semibold">
                          Jednostki liczb
                        </div>
                        <div
                          className={`text-xs font-mono font-semibold ${
                            qa.bareNumbers.length > 0
                              ? 'text-red-700 dark:text-red-400'
                              : 'text-emerald-700 dark:text-emerald-400'
                          }`}
                        >
                          {qa.bareNumbers.length === 0
                            ? 'Wszystkie OK'
                            : `${qa.bareNumbers.length} bez jednostki`}
                        </div>
                      </div>

                      <div className="px-3 py-2 space-y-0.5">
                        <div className="text-[10px] uppercase tracking-wider text-slate-400 dark:text-slate-500 font-semibold">
                          CTA & Payoff
                        </div>
                        <div
                          className={`text-xs font-mono font-semibold ${
                            qa.ctaHasDomain && qa.ctaHasPayoff && !qa.hasGenericCtaFiller
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-red-700 dark:text-red-400'
                          }`}
                        >
                          {qa.ctaHasDomain && qa.ctaHasPayoff && !qa.hasGenericCtaFiller
                            ? 'Payoff + domena OK'
                            : 'Wymaga poprawy'}
                        </div>
                      </div>
                    </div>

                    {(qa.errors.length > 0 || qa.warnings.length > 0) && (
                      <div className="space-y-1 text-xs leading-snug">
                        {qa.errors.map((errMsg, errIdx) => (
                          <div
                            key={`qa-err-${errIdx}`}
                            className="flex items-start gap-1.5 text-red-700 dark:text-red-300"
                          >
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                            <span>{errMsg}</span>
                          </div>
                        ))}
                        {qa.warnings.map((warnMsg, warnIdx) => (
                          <div
                            key={`qa-warn-${warnIdx}`}
                            className="flex items-start gap-1.5 text-amber-700 dark:text-amber-300"
                          >
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                            <span>{warnMsg}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Pozioma Oś Czasu Scen */}
                <div className="bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-4 space-y-2.5 transition-colors">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-xs font-display font-bold text-slate-900 dark:text-slate-100 tabular-nums">
                      Oś scen 9:16 ({script.clips.length} ujęć · {script.totalDurationSec}s)
                    </h3>
                    <span className="text-[11px] text-slate-500 dark:text-slate-400">
                      Kliknij kadr, aby zsynchronizować monitor i edytor
                    </span>
                  </div>
                  <div className="flex items-stretch gap-2 overflow-x-auto pb-1">
                    {script.clips.map((c) => {
                      const isActiveTimeline = activeClipIndex === c.index;
                      const spokenCount = countSpokenWords(c.voiceoverPl);
                      return (
                        <button
                          key={c.index}
                          type="button"
                          onClick={() => {
                            onSelectClip(c.index);
                            if (typeof window !== 'undefined') {
                              document
                                .getElementById(`scene-card-${c.index}`)
                                ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                            }
                          }}
                          className={`min-w-[148px] max-w-[175px] shrink-0 text-left p-2.5 rounded-xl border transition-colors ${
                            isActiveTimeline
                              ? 'bg-emerald-500/[0.07] dark:bg-emerald-500/[0.12] border-emerald-600/50 dark:border-emerald-500/50 ring-1 ring-emerald-600/20'
                              : 'bg-[#F7F9FC] dark:bg-[#0B101B] border-slate-200/70 dark:border-slate-800 hover:border-slate-300 dark:hover:border-slate-700'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-1 text-[11px] font-mono tabular-nums mb-0.5">
                            <span
                              className={
                                isActiveTimeline
                                  ? 'font-bold text-emerald-700 dark:text-emerald-400'
                                  : 'font-semibold text-slate-800 dark:text-slate-200'
                              }
                            >
                              S{c.index} · {c.startSec}–{c.endSec}s
                            </span>
                            <span className="text-slate-400 dark:text-slate-500">
                              {spokenCount} sł.
                            </span>
                          </div>
                          <div className="text-[11px] font-medium text-slate-700 dark:text-slate-300 truncate">
                            {c.roleLabel}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {duplicateSentences.length > 0 && (
                  <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/70 rounded-xl text-xs text-red-800 dark:text-red-200 flex items-start gap-2">
                    <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                    <div>
                      <strong>Wykryto powtórzone zdanie lektora:</strong>{' '}
                      Scena {duplicateSentences[0].clipIndex} powtarza „{duplicateSentences[0].sentence}”. Popraw tekst przed generowaniem lektora i montażem.
                    </div>
                  </div>
                )}
                {script.clips.map((clip) => {
                  const onScreenWords = countWords(clip.onScreenText);
                  const hookTooLong = clip.index === 1 && onScreenWords > 14;
                  const isFocused = activeClipIndex === clip.index;
                  const sceneTargetSec =
                    clip.targetDurationSec ??
                    (Math.max(2, (clip.endSec || 4) - (clip.startSec || 0)) || 3.8);
                  const limit = getSceneWordLimits(sceneTargetSec);
                  const voiceWords = countSpokenWords(clip.voiceoverPl);
                  const estSpeechSec = estimatePolishSpeechSec(clip.voiceoverPl);
                  const voiceOverBudget = voiceWords > limit.hardWarnWords;
                  const clipDup = duplicateSentences.find((d) => d.clipIndex === clip.index);
                  const matchedStock = stockState.clips.find((m) => m.clipIndex === clip.index);
                  const sceneBareNumbers =
                    qa?.bareNumbers.filter((b) => b.clipIndex === clip.index) ?? [];
                  const sceneHookMissingNumber =
                    clip.index === 1 && qa !== null && !qa.hookHasConcreteSignal;
                  const sceneOpeningRedundancy =
                    clip.index <= 2 && qa !== null && qa.hasOpeningRedundancy;
                  const sceneCtaBlocked =
                    clip.index === lastSceneIndex &&
                    qa !== null &&
                    (!qa.ctaHasDomain || !qa.ctaHasPayoff || qa.hasGenericCtaFiller);

                  return (
                    <article
                      id={`scene-card-${clip.index}`}
                      key={clip.index}
                      onClick={() => onSelectClip(clip.index)}
                      className={`bg-white dark:bg-[#0F1623] border rounded-2xl p-5 space-y-4 transition-colors ${
                        isFocused
                          ? 'border-emerald-600/60 dark:border-emerald-500/60 ring-1 ring-emerald-600/15'
                          : 'border-slate-200/80 dark:border-slate-800/80'
                      }`}
                    >
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100 dark:border-slate-800">
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-2 text-xs font-mono text-slate-500 dark:text-slate-400 tabular-nums">
                        <span className="font-semibold text-slate-900 dark:text-slate-100">
                          Scena {clip.index} ({clip.startSec}s–{clip.endSec}s)
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>{clip.roleLabel}</span>
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-slate-400 font-mono tabular-nums">
                        Stock 9:16 Full HD · docelowo {sceneTargetSec}s
                        {matchedStock
                          ? ` · Dobrało: ${matchedStock.provider === 'pixabay' ? 'Pixabay' : 'Pexels'} (${matchedStock.width}×${matchedStock.height})`
                          : ''}
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        copyText(
                          `scene-${clip.index}`,
                          `[Scena ${clip.index}] ${clip.onScreenText}\nLektor: ${clip.voiceoverPl}\nZapytania: ${clip.stockSearchQueries?.specific || ''}`,
                        );
                      }}
                      className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-800 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 rounded-lg transition-colors whitespace-nowrap shrink-0"
                    >
                      {copiedKey === `scene-${clip.index}` ? (
                        <>
                          <Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                          Skopiowano Scenę {clip.index}
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          Kopiuj Scenę {clip.index}
                        </>
                      )}
                    </button>
                  </div>

                  {clip.index === 1 &&
                    script.hookAnalysis.hookAlternatives &&
                    script.hookAnalysis.hookAlternatives.length > 0 && (
                      <div className="bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800/80 rounded-xl p-3.5 space-y-2">
                        <div className="flex items-center justify-between text-xs font-semibold text-slate-900 dark:text-slate-100">
                          <span>Warianty viralowego hooka (0–2s)</span>
                          <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">Maks 14 słów</span>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                          {script.hookAnalysis.hookAlternatives.map((alt, altIdx) => {
                            const isCurrent = clip.onScreenText === alt.hookText;
                            return (
                              <button
                                key={altIdx}
                                type="button"
                                onClick={() => {
                                  const voiceoverLocked = Boolean(ttsState.result?.fullAudioUrl);
                                  if (voiceoverLocked) {
                                    onUpdateClip(1, {
                                      onScreenText: alt.hookText,
                                    });
                                    return;
                                  }
                                  const parts = clip.voiceoverPl.split('. ');
                                  const rest = parts.length > 1 ? parts.slice(1).join('. ') : clip.voiceoverPl;
                                  const newVoiceover = `${alt.voiceoverOpening} ${rest}`.trim();
                                  onUpdateClip(1, {
                                    onScreenText: alt.hookText,
                                    voiceoverPl: newVoiceover,
                                  });
                                }}
                                className={`text-left p-2.5 rounded-lg border text-xs transition-colors ${
                                  isCurrent
                                    ? 'bg-emerald-600 text-white border-emerald-700 shadow-xs'
                                    : 'bg-white dark:bg-[#0F1623] text-slate-800 dark:text-slate-200 border-slate-200/80 dark:border-slate-800 hover:border-emerald-500/60'
                                }`}
                              >
                                <div
                                  className={`text-[10px] font-semibold uppercase tracking-wider mb-1 ${
                                    isCurrent ? 'text-emerald-100' : 'text-emerald-700 dark:text-emerald-400'
                                  }`}
                                >
                                  {alt.angleLabel} ({alt.wordCount} słów)
                                </div>
                                <div className="line-clamp-2 leading-snug font-medium">
                                  {alt.hookText}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                  {clip.index === lastSceneIndex &&
                    script.ctaAlternatives &&
                    script.ctaAlternatives.length > 0 && (
                      <div className="bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800/80 rounded-xl p-3.5 space-y-2">
                        <div className="flex items-center justify-between text-xs font-semibold text-slate-900 dark:text-slate-100">
                          <span>Warianty CTA na raport-finansowy24.pl (Scena {lastSceneIndex})</span>
                          <span className="font-mono text-[11px] text-emerald-700 dark:text-emerald-400">Konwersja</span>
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                          {script.ctaAlternatives.map((alt, altIdx) => {
                            const isCurrent = clip.onScreenText === alt.ctaOnScreenText;
                            return (
                              <button
                                key={altIdx}
                                type="button"
                                onClick={() => {
                                  if (onSelectCtaAlternative) {
                                    onSelectCtaAlternative(alt);
                                  } else {
                                    onUpdateClip(clip.index, {
                                      onScreenText: alt.ctaOnScreenText,
                                      voiceoverPl: alt.ctaVoiceoverPl,
                                    });
                                  }
                                }}
                                className={`text-left p-2.5 rounded-lg border text-xs transition-colors ${
                                  isCurrent
                                    ? 'bg-emerald-600 text-white border-emerald-700 shadow-xs'
                                    : 'bg-white dark:bg-[#0F1623] text-slate-800 dark:text-slate-200 border-slate-200/80 dark:border-slate-800 hover:border-emerald-500/60'
                                }`}
                              >
                                <div
                                  className={`text-[10px] font-semibold uppercase tracking-wider mb-1 ${
                                    isCurrent ? 'text-emerald-100' : 'text-emerald-700 dark:text-emerald-400'
                                  }`}
                                >
                                  {alt.angleLabel}
                                </div>
                                <div className="line-clamp-2 leading-snug font-medium">
                                  {alt.ctaOnScreenText}
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                          Napisy na ekranie (wypalane na wideo)
                        </label>
                        <span
                          className={`text-[11px] font-mono tabular-nums ${
                            hookTooLong
                              ? 'text-amber-700 dark:text-amber-400 font-semibold'
                              : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          {onScreenWords} słów {clip.index === 1 ? '(max 14)' : ''}
                        </span>
                      </div>
                      <textarea
                        rows={2}
                        value={clip.onScreenText}
                        onChange={(e) =>
                          onUpdateClip(clip.index, { onScreenText: e.target.value })
                        }
                        className="w-full px-3 py-2 text-xs bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-700/80 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-600 dark:focus:border-emerald-500 resize-none"
                      />
                      {hookTooLong && (
                        <p className="text-[11px] text-amber-700 dark:text-amber-400 mt-1">
                          Hook przekracza 14 słów — skróć napis, aby widz zdążył przeczytać w 2 sekundy.
                        </p>
                      )}
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                          Tekst lektora (PL){' '}
                          {ttsState.result?.fullAudioUrl && (
                            <span className="ml-1 text-[10px] font-mono text-emerald-700 dark:text-emerald-400">
                              [Zablokowano 1/1]
                            </span>
                          )}
                        </label>
                        <span
                          className={`text-[11px] font-mono tabular-nums ${
                            clipDup
                              ? 'text-red-700 dark:text-red-400 font-semibold'
                              : voiceOverBudget
                              ? 'text-amber-700 dark:text-amber-400 font-semibold'
                              : 'text-slate-500 dark:text-slate-400'
                          }`}
                        >
                          {voiceWords}/{limit.idealMaxWords} słów · ~{estSpeechSec}s / {limit.maxClipSec}s
                        </span>
                      </div>
                      <textarea
                        rows={2}
                        value={clip.voiceoverPl}
                        readOnly={Boolean(ttsState.result?.fullAudioUrl)}
                        onChange={(e) =>
                          onUpdateClip(clip.index, { voiceoverPl: e.target.value })
                        }
                        title={
                          ttsState.result?.fullAudioUrl
                            ? 'Lektor PL został nagrany (1/1) — tekst mówiony jest zablokowany, aby nie ponosić ponownych kosztów ElevenLabs'
                            : undefined
                        }
                        className={`w-full px-3 py-2 text-xs bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-700/80 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-600 dark:focus:border-emerald-500 resize-none ${
                          ttsState.result?.fullAudioUrl ? 'opacity-75 cursor-not-allowed' : ''
                        }`}
                      />
                      {ttsState.result?.fullAudioUrl && clip.index === 1 && (
                        <p className="text-[11px] text-emerald-700 dark:text-emerald-400 mt-1">
                          Audio lektora nagrane (1/1) — napisy na ekranie i karta CTA nadal są edytowalne bez ponownego TTS.
                        </p>
                      )}
                      {clipDup && (
                        <p className="text-[11px] text-red-700 dark:text-red-400 mt-1">
                          Powtórzone zdanie („{clipDup.sentence}”) — usuń duplikat przed montażem.
                        </p>
                      )}
                      {!clipDup && voiceOverBudget && (
                        <p className="text-[11px] text-amber-700 dark:text-amber-400 mt-1">
                          Przekroczono limit {limit.idealMaxWords} słów dla sceny {limit.maxClipSec}s — skróć zdanie, by uniknąć wydłużenia ujęcia.
                        </p>
                      )}
                      {sceneBareNumbers.length > 0 && (
                        <p className="text-[11px] text-red-700 dark:text-red-400 mt-1">
                          Goła liczba bez jednostki ({sceneBareNumbers.map((b) => `„${b.token}”`).join(', ')}) — dopisz jednostkę (%, zł, PLN, lat) i komentarz wartościujący.
                        </p>
                      )}
                      {sceneHookMissingNumber && (
                        <p className="text-[11px] text-red-700 dark:text-red-400 mt-1">
                          Hook w Scenie 1 musi zawierać liczbę albo sprawdzalną stawkę lub konsekwencję dla widza.
                        </p>
                      )}
                      {sceneOpeningRedundancy && (
                        <p className="text-[11px] text-red-700 dark:text-red-400 mt-1">
                          Zdania otwierające (Scena 1–2) powtarzają tę samą informację — zbuduj lukę ciekawości zamiast dublować fakt.
                        </p>
                      )}
                      {sceneCtaBlocked && qa && (
                        <p className="text-[11px] text-red-700 dark:text-red-400 mt-1">
                          {qa.hasGenericCtaFiller
                            ? 'Usuń ogólnik typu „dobrze sprawdź” — podaj konkretny powód kliknięcia.'
                            : !qa.ctaHasDomain && effectiveCtaMode !== 'neutral_cta'
                            ? 'Dodaj domenę raport-finansowy24.pl w ostatniej scenie.'
                            : effectiveCtaMode === 'neutral_cta'
                            ? 'Dodaj neutralne zamknięcie lub payoff (np. „obserwuj kanał”, „sprawdź źródło”).'
                            : 'Dodaj jasny payoff w CTA (np. „porównaj w kalkulatorze”, „sprawdź ranking”).'}
                        </p>
                      )}
                      {ttsState.status === 'loading' && (
                        <div className="mt-2 flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                          <Loader2 className="w-3 h-3 animate-spin text-emerald-600" />
                          <span>Generuję spójny głos lektora PL...</span>
                        </div>
                      )}
                      {(() => {
                        const seg = ttsState.result?.clips.find(
                          (c) => c.clipIndex === clip.index,
                        );
                        if (!seg) return null;
                        return (
                          <div className="mt-2 flex items-center gap-2 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800 rounded-lg px-2 py-1.5">
                            <audio
                              src={seg.audioUrl}
                              controls
                              className="h-7 flex-1 min-w-0"
                            />
                            <span className="text-[11px] font-mono text-slate-600 dark:text-slate-300 tabular-nums shrink-0">
                              {seg.durationSec}s
                            </span>
                          </div>
                        );
                      })()}
                    </div>
                  </div>

                  <div className="pt-3 border-t border-slate-100 dark:border-slate-800/80 space-y-1.5">
                    <div className="text-[11px] font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
                      Kierunek wizualny 9:16 (Pixabay + Pexels)
                    </div>
                    <p className="text-xs text-slate-800 dark:text-slate-200 leading-relaxed">
                      {clip.visualCriteriaPl || 'Automatyczne dopasowanie do tematu sceny.'}
                    </p>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400 space-y-0.5">
                      <div className="font-mono">
                        <strong className="text-slate-700 dark:text-slate-300">Stock:</strong>{' '}
                        {clip.stockSearchQueries?.specific || '—'}
                        {clip.stockSearchQueries?.metaphor ? ` · ${clip.stockSearchQueries.metaphor}` : ''}
                        {clip.stockSearchQueries?.broad ? ` · ${clip.stockSearchQueries.broad}` : ''}
                        {clip.stockSearchQueries?.polishQuery ? ` · PL: ${clip.stockSearchQueries.polishQuery}` : ''}
                      </div>
                      {clip.negativeExclusions && clip.negativeExclusions.length > 0 && (
                        <div>
                          <strong className="text-slate-700 dark:text-slate-300">Wykluczenia:</strong>{' '}
                          {clip.negativeExclusions.join(', ')}
                        </div>
                      )}
                    </div>
                  </div>
                </article>
              );
            })}
              </div>
            );
          })()}

          {/* Matched Affiliate Offer / Calculator Panel */}
          {script.matchedOffer && effectiveCtaMode !== 'neutral_cta' && (() => {
            const matched = script.matchedOffer;
            const publicUrl = matched.canonicalUrl || matched.targetUrl;
            const trackMeta = {
              ctaMode: matched.ctaMode ?? effectiveCtaMode,
              categoryId: matched.categoryId ?? script.offerDecisionSnapshot?.categoryId,
              calculatorId: matched.calculatorId ?? script.offerDecisionSnapshot?.calculatorId,
              snapshotId: matched.snapshotId ?? script.offerDecisionSnapshot?.id,
              canonicalUrl: publicUrl,
            };
            return (
              <div className="bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-5 sm:p-6 space-y-3 transition-colors">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-3 min-w-0">
                    {matched.logoUrl && (
                      <img
                        src={`/api/media/proxy?url=${encodeURIComponent(
                          matched.logoUrl,
                        )}`}
                        alt={matched.title}
                        referrerPolicy="no-referrer"
                        className="w-10 h-10 rounded-lg object-contain bg-white dark:bg-slate-100 border border-slate-200 dark:border-slate-700 p-1 shrink-0"
                      />
                    )}
                    <div className="min-w-0">
                      <div className="text-xs text-emerald-700 dark:text-emerald-400 font-semibold">
                        {trackMeta.ctaMode === 'category_or_calculator_card'
                          ? 'Dopasowany kalkulator / kategoria na raport-finansowy24.pl'
                          : 'Dopasowana oferta na raport-finansowy24.pl'}
                      </div>
                      <h3 className="text-sm font-display font-bold text-slate-900 dark:text-slate-100 mt-0.5">
                        {matched.title}
                      </h3>
                    </div>
                  </div>
                  <div className="text-xs font-mono text-slate-600 dark:text-slate-400 tabular-nums">
                    {matched.categoryLabel}
                    <span aria-hidden="true"> · </span>
                    Dopasowanie: {matched.relevanceScore}/100
                  </div>
                </div>

                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                  {matched.relevanceReason}
                  {matched.highlights &&
                    matched.highlights.length > 0 && (
                      <>
                        <span aria-hidden="true"> · </span>
                        <span className="text-slate-800 dark:text-slate-200 font-medium">
                          {matched.highlights.slice(0, 3).join(' · ')}
                        </span>
                      </>
                    )}
                </p>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                  <div className="bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800/80 rounded-xl p-3.5 space-y-1">
                    <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                      Mostek w scenie finałowej
                    </div>
                    <p className="text-xs text-slate-800 dark:text-slate-200 leading-relaxed">
                      „{matched.clip3BridgeLine}”
                    </p>
                  </div>

                  <div className="bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800/80 rounded-xl p-3.5 space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                        Przypięty komentarz z linkiem kanonicznym
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          copyText('pinned-comment', matched.pinnedCommentText);
                          onTrackAffiliateEvent?.(
                            matched.offerId,
                            'click',
                            publicUrl,
                            trackMeta,
                          );
                        }}
                        className="text-[11px] font-semibold text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300 inline-flex items-center gap-1"
                      >
                        {copiedKey === 'pinned-comment' ? (
                          <>
                            <Check className="w-3 h-3" />
                            Skopiowano
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" />
                            Kopiuj komentarz
                          </>
                        )}
                      </button>
                    </div>
                    <p className="text-xs text-slate-800 dark:text-slate-200 leading-relaxed">
                      {matched.pinnedCommentText}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-slate-800/80 text-xs">
                  <a
                    href={publicUrl}
                    target="_blank"
                    rel="noreferrer"
                    onClick={() =>
                      onTrackAffiliateEvent?.(
                        matched.offerId,
                        'click',
                        publicUrl,
                        trackMeta,
                      )
                    }
                    className="inline-flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300 font-medium truncate max-w-full"
                  >
                    <Link2 className="w-3.5 h-3.5 shrink-0" />
                    <span className="truncate">{publicUrl}</span>
                    <ExternalLink className="w-3 h-3 shrink-0" />
                  </a>
                  <button
                    type="button"
                    onClick={() => {
                      copyText('offer-url', publicUrl);
                      onTrackAffiliateEvent?.(
                        matched.offerId,
                        'click',
                        publicUrl,
                        trackMeta,
                      );
                    }}
                    className="px-2.5 py-1 text-xs font-medium bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-700/80 hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-800 dark:text-slate-200 rounded-lg transition-colors whitespace-nowrap"
                  >
                    {copiedKey === 'offer-url' ? 'Skopiowano link' : 'Kopiuj link kanoniczny'}
                  </button>
                </div>
              </div>
            );
          })()}

          {script.conversionContext && (
            <div className="bg-emerald-50 dark:bg-emerald-950/20 border border-emerald-200/80 dark:border-emerald-900/60 rounded-2xl p-5 space-y-2">
              <div className="text-xs font-semibold uppercase tracking-wide text-emerald-800 dark:text-emerald-300">
                Ścieżka Short → kalkulator
              </div>
              <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                Dla tego tematu rekomendowana jest ścieżka{' '}
                <strong>{script.conversionContext.landingPath}</strong>. Link zachowuje kampanię, wariant i platformę do późniejszego trackingu.
              </p>
              {buildConversionLandingUrl(script) && (
                <a
                  href={buildConversionLandingUrl(script) ?? undefined}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-800 dark:text-emerald-300 hover:underline break-all"
                >
                  <Link2 className="w-3.5 h-3.5 shrink-0" />
                  {buildConversionLandingUrl(script)}
                  <ExternalLink className="w-3 h-3 shrink-0" />
                </a>
              )}
            </div>
          )}

          {/* 12-Point Publishing & Automation Pack */}
          <div className="bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-5 sm:p-6 space-y-4 transition-colors">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-display font-bold text-slate-900 dark:text-slate-100">
                  Publikacja i automatyzacja (12 punktów)
                </h3>
                {script.automationPack?.seoKeywords &&
                  script.automationPack.seoKeywords.length > 0 && (
                    <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                      Frazy SEO: {script.automationPack.seoKeywords.join(' · ')}
                    </p>
                  )}
              </div>
              <div className="flex flex-wrap items-center gap-1 p-1 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800 rounded-xl">
                {(
                  [
                    { id: 'tiktok', label: 'TikTok' },
                    { id: 'youtube', label: 'YouTube Shorts' },
                    { id: 'instagram', label: 'Instagram Reels' },
                    ...(script.automationPack
                      ? ([
                          { id: 'thumbnail_cards', label: 'Miniatura & Karty' },
                          { id: 'blog', label: 'Blog SEO' },
                          { id: 'community', label: 'Playlista & Społeczność' },
                          { id: 'batch', label: 'Współpraca & Batch' },
                        ] as const)
                      : []),
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setSocialTab(tab.id)}
                    className={`px-2.5 py-1 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
                      socialTab === tab.id
                        ? 'bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 shadow-xs'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
            </div>

            {(() => {
              const pack = script.automationPack;

              if (
                socialTab === 'tiktok' ||
                socialTab === 'youtube' ||
                socialTab === 'instagram' ||
                !pack
              ) {
                const current =
                  socialTab === 'youtube'
                    ? {
                        title: script.socialMeta.youtubeShorts.title,
                        caption: script.socialMeta.youtubeShorts.caption,
                        hashtags: script.socialMeta.youtubeShorts.hashtags,
                      }
                    : socialTab === 'instagram'
                    ? {
                        title: '',
                        caption: script.socialMeta.instagramReels.caption,
                        hashtags: script.socialMeta.instagramReels.hashtags,
                      }
                    : {
                        title: '',
                        caption: script.socialMeta.tiktok.caption,
                        hashtags: script.socialMeta.tiktok.hashtags,
                      };

                const copyPayload = [
                  current.title,
                  current.caption,
                  current.hashtags.join(' '),
                ]
                  .filter(Boolean)
                  .join('\n\n');

                return (
                  <div className="bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800/80 rounded-xl p-3.5 space-y-2">
                    {current.title && (
                      <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                        Tytuł: {current.title}
                      </div>
                    )}
                    <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed whitespace-pre-line">
                      {current.caption}
                    </p>
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200 dark:border-slate-800">
                      <span className="text-xs font-mono text-slate-500 dark:text-slate-400">
                        {current.hashtags.join(' ')}
                      </span>
                      <button
                        type="button"
                        onClick={() => copyText(`social-${socialTab}`, copyPayload)}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300 whitespace-nowrap"
                      >
                        {copiedKey === `social-${socialTab}` ? (
                          <>
                            <Check className="w-3.5 h-3.5" />
                            Skopiowano
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            Kopiuj opis
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                );
              }

              if (socialTab === 'thumbnail_cards') {
                const payload = [
                  `Miniatura (2–4 słowa): ${pack.thumbnailConcept.overlayWords}`,
                  `Motyw: ${pack.thumbnailConcept.visualMotif}`,
                  `Kontrast: ${pack.thumbnailConcept.contrastStyleNote}`,
                  `Karta YouTube: ${pack.endScreenAndCards.cardHookText}`,
                  `Ekran końcowy: ${pack.endScreenAndCards.endScreenCta}`,
                  `Przypięty komentarz: ${pack.endScreenAndCards.pinnedComment}`,
                ].join('\n');

                return (
                  <div className="bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800/80 rounded-xl p-3.5 space-y-2.5 text-xs">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <div className="font-semibold text-slate-900 dark:text-slate-100">
                          Miniatura / Okładka (Pkt 5)
                        </div>
                        <p className="text-slate-800 dark:text-slate-200 font-medium">
                          Tekst na okładce: „{pack.thumbnailConcept.overlayWords}”
                        </p>
                        <p className="text-slate-600 dark:text-slate-300">
                          Motyw: {pack.thumbnailConcept.visualMotif}
                        </p>
                        <p className="text-slate-500 dark:text-slate-400">
                          {pack.thumbnailConcept.contrastStyleNote}
                        </p>
                      </div>
                      <div className="space-y-1">
                        <div className="font-semibold text-slate-900 dark:text-slate-100">
                          Karty, ekran końcowy i komentarz (Pkt 4)
                        </div>
                        <p className="text-slate-700 dark:text-slate-300">
                          <strong>Karta:</strong> {pack.endScreenAndCards.cardHookText}
                        </p>
                        <p className="text-slate-700 dark:text-slate-300">
                          <strong>Ekran końcowy:</strong> {pack.endScreenAndCards.endScreenCta}
                        </p>
                        <p className="text-slate-700 dark:text-slate-300">
                          <strong>Komentarz:</strong> {pack.endScreenAndCards.pinnedComment}
                        </p>
                      </div>
                    </div>
                    <div className="flex justify-end pt-2 border-t border-slate-200 dark:border-slate-800">
                      <button
                        type="button"
                        onClick={() => copyText('pack-thumb', payload)}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400"
                      >
                        {copiedKey === 'pack-thumb' ? (
                          <>
                            <Check className="w-3.5 h-3.5" />
                            Skopiowano
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            Kopiuj sekcję
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                );
              }

              if (socialTab === 'blog') {
                const payload = [
                  `Tytuł SEO: ${pack.blogPostOutline.seoTitle}`,
                  `Meta opis: ${pack.blogPostOutline.metaDescription}`,
                  `Sekcje H2:\n${pack.blogPostOutline.h2Sections.map((h) => `- ${h}`).join('\n')}`,
                  `Szkic wpisu:\n${pack.blogPostOutline.shortDraftPl}`,
                  `Link CTA: ${pack.blogPostOutline.ctaUrl}`,
                ].join('\n\n');

                return (
                  <div className="bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800/80 rounded-xl p-3.5 space-y-2 text-xs">
                    <div className="font-semibold text-slate-900 dark:text-slate-100">
                      {pack.blogPostOutline.seoTitle}
                    </div>
                    <p className="text-slate-600 dark:text-slate-300">
                      {pack.blogPostOutline.metaDescription}
                    </p>
                    <ul className="list-disc pl-4 text-slate-700 dark:text-slate-200 space-y-0.5">
                      {pack.blogPostOutline.h2Sections.map((h2, idx) => (
                        <li key={idx}>{h2}</li>
                      ))}
                    </ul>
                    <p className="text-slate-700 dark:text-slate-300 leading-relaxed whitespace-pre-line">
                      {pack.blogPostOutline.shortDraftPl}
                    </p>
                    <div className="flex items-center justify-between pt-2 border-t border-slate-200 dark:border-slate-800">
                      <span className="font-mono text-emerald-700 dark:text-emerald-400">
                        {pack.blogPostOutline.ctaUrl}
                      </span>
                      <button
                        type="button"
                        onClick={() => copyText('pack-blog', payload)}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400"
                      >
                        {copiedKey === 'pack-blog' ? (
                          <>
                            <Check className="w-3.5 h-3.5" />
                            Skopiowano
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            Kopiuj wpis SEO
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                );
              }

              if (socialTab === 'community') {
                const payload = [
                  `Playlista: ${pack.playlistRecommendation.playlistTitle}`,
                  `Opis playlisty: ${pack.playlistRecommendation.playlistDescription}`,
                  `Pytanie do społeczności: ${pack.communityPrompt.pinnedQuestion}`,
                  `Opcje ankiety: ${pack.communityPrompt.pollOptions.join(' | ')}`,
                ].join('\n');

                return (
                  <div className="bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800/80 rounded-xl p-3.5 space-y-2.5 text-xs">
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <div className="font-semibold text-slate-900 dark:text-slate-100">
                          Playlista (Pkt 8)
                        </div>
                        <p className="font-medium text-slate-800 dark:text-slate-200">
                          {pack.playlistRecommendation.playlistTitle}
                        </p>
                        <p className="text-slate-600 dark:text-slate-300">
                          {pack.playlistRecommendation.playlistDescription}
                        </p>
                      </div>
                      <div className="space-y-1">
                        <div className="font-semibold text-slate-900 dark:text-slate-100">
                          Społeczność i ankieta (Pkt 10)
                        </div>
                        <p className="text-slate-800 dark:text-slate-200 font-medium">
                          {pack.communityPrompt.pinnedQuestion}
                        </p>
                        <ul className="list-disc pl-4 text-slate-600 dark:text-slate-300">
                          {pack.communityPrompt.pollOptions.map((opt, idx) => (
                            <li key={idx}>{opt}</li>
                          ))}
                        </ul>
                      </div>
                    </div>
                    <div className="flex justify-end pt-2 border-t border-slate-200 dark:border-slate-800">
                      <button
                        type="button"
                        onClick={() => copyText('pack-community', payload)}
                        className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400"
                      >
                        {copiedKey === 'pack-community' ? (
                          <>
                            <Check className="w-3.5 h-3.5" />
                            Skopiowano
                          </>
                        ) : (
                          <>
                            <Copy className="w-3.5 h-3.5" />
                            Kopiuj sekcję
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                );
              }

              const batchPayload = [
                `Współpraca (${pack.creatorCollabIdea.formatLabel} · ${pack.creatorCollabIdea.partnerNiche}): ${pack.creatorCollabIdea.conceptSummary}`,
                `Batching (3 warianty):\n${pack.consistencyBatchPlan.batchVariants.map((v) => `- ${v}`).join('\n')}`,
                `Krok automatyzacji: ${pack.consistencyBatchPlan.automationNextStep}`,
              ].join('\n\n');

              return (
                <div className="bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800/80 rounded-xl p-3.5 space-y-2.5 text-xs">
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    <div className="space-y-1">
                      <div className="font-semibold text-slate-900 dark:text-slate-100">
                        Współpraca w niszy (Pkt 9)
                      </div>
                      <p className="text-slate-800 dark:text-slate-200 font-medium">
                        {pack.creatorCollabIdea.formatLabel} · {pack.creatorCollabIdea.partnerNiche}
                      </p>
                      <p className="text-slate-600 dark:text-slate-300">
                        {pack.creatorCollabIdea.conceptSummary}
                      </p>
                    </div>
                    <div className="space-y-1">
                      <div className="font-semibold text-slate-900 dark:text-slate-100">
                        Systematyczność i batching (Pkt 11)
                      </div>
                      <ul className="list-disc pl-4 text-slate-700 dark:text-slate-300 space-y-0.5">
                        {pack.consistencyBatchPlan.batchVariants.map((variant, idx) => (
                          <li key={idx}>{variant}</li>
                        ))}
                      </ul>
                      <p className="text-slate-500 dark:text-slate-400">
                        {pack.consistencyBatchPlan.automationNextStep}
                      </p>
                    </div>
                  </div>
                  <div className="flex justify-end pt-2 border-t border-slate-200 dark:border-slate-800">
                    <button
                      type="button"
                      onClick={() => copyText('pack-batch', batchPayload)}
                      className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700 dark:text-emerald-400"
                    >
                      {copiedKey === 'pack-batch' ? (
                        <>
                          <Check className="w-3.5 h-3.5" />
                          Skopiowano
                        </>
                      ) : (
                        <>
                          <Copy className="w-3.5 h-3.5" />
                          Kopiuj plan
                        </>
                      )}
                    </button>
                  </div>
                </div>
              );
            })()}

            {script.groundingSources.length > 0 && (
              <div className="pt-3 border-t border-slate-200 dark:border-slate-800 space-y-2">
                <div className="text-xs font-semibold text-slate-800 dark:text-slate-200">
                  Źródła weryfikacyjne
                </div>
                <ul className="space-y-1">
                  {script.groundingSources.map((src, idx) => (
                    <li key={`${src.uri}-${idx}`} className="text-xs">
                      <a
                        href={src.uri}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 text-slate-600 dark:text-slate-300 hover:text-emerald-700 dark:hover:text-emerald-400 underline decoration-slate-300 dark:decoration-slate-700"
                      >
                        <span>{src.title}</span>
                        <ExternalLink className="w-3 h-3 shrink-0" />
                      </a>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
