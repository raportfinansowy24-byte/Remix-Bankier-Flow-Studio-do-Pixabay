import { useEffect, useState } from 'react';
import { apiFetch } from '../utils/apiFetch.ts';
import {
  AlertTriangle,
  Archive,
  Check,
  CheckCircle2,
  CloudUpload,
  Copy,
  Download,
  ExternalLink,
  Film,
  FolderOpen,
  KeyRound,
  Loader2,
  Lock,
  RefreshCw,
  Server,
  Volume2,
} from 'lucide-react';
import {
  type AssembledVideoResult,
  type CaptionRenderMode,
  type CaptionStyle,
  type GeneratedScript,
  type ScriptTtsState,
  type StockMatchState,
} from '../types.ts';
import { downloadFileViaBlob } from '../utils/blobDownload.ts';
import { CAPTION_STYLE_OPTIONS } from '../utils/captionStyle.ts';
import { evaluatePreRenderQa, evaluateRetentionQa } from '../utils/scriptQa.ts';
import { GoogleSignInButton } from './GoogleSignInButton.tsx';

interface StockProductionStudioProps {
  script: GeneratedScript;
  stockState: StockMatchState;
  ttsState: ScriptTtsState;
  assembledVideo: AssembledVideoResult | null;
  assembling: boolean;
  assembleError: string | null;
  captionMode: CaptionRenderMode;
  onCaptionModeChange: (mode: CaptionRenderMode) => void;
  captionStyle: CaptionStyle;
  onCaptionStyleChange: (style: CaptionStyle) => void;
  onRetryStockMatch: () => void;
  onRegenerateTts: () => void;
  onAssembleVideo: () => void;
  activeClipIndex: number;
  onSelectClip: (index: number) => void;
  driveUserEmail?: string | null;
  rememberedGoogleEmail?: string | null;
  uploadingMp4ToDrive?: boolean;
  driveMp4Error?: string | null;
  onConnectGoogleDrive?: (options?: { forceAccountChooser?: boolean }) => void;
  onUploadMp4ToDrive?: () => void;
  onClearDriveMp4Error?: () => void;
}

function sanitizeSlug(raw: string): string {
  return (
    raw
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/gi, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 36) || 'bankier-short'
  );
}

function formatFileSizeMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

export function StockProductionStudio({
  script,
  stockState,
  ttsState,
  assembledVideo,
  assembling,
  assembleError,
  captionMode,
  onCaptionModeChange,
  captionStyle,
  onCaptionStyleChange,
  onRetryStockMatch,
  onRegenerateTts,
  onAssembleVideo,
  activeClipIndex,
  onSelectClip,
  driveUserEmail,
  rememberedGoogleEmail = null,
  uploadingMp4ToDrive = false,
  driveMp4Error = null,
  onConnectGoogleDrive,
  onUploadMp4ToDrive,
  onClearDriveMp4Error,
}: StockProductionStudioProps) {
  const [downloadingKey, setDownloadingKey] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [copiedAgentInfo, setCopiedAgentInfo] = useState(false);
  const [publisherStatus, setPublisherStatus] = useState<{
    apiKeyConfigured: boolean;
    readyShortsCount: number;
  } | null>(null);

  useEffect(() => {
    let active = true;
    apiFetch('/api/publisher/status', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active || !data) return;
        setPublisherStatus({
          apiKeyConfigured: Boolean(data.apiKeyConfigured),
          readyShortsCount: Number(data.readyShortsCount ?? 0),
        });
      })
      .catch(() => {
        // Non-fatal status probe
      });
    return () => {
      active = false;
    };
  }, [assembledVideo?.jobId]);

  const currentOrigin =
    typeof window !== 'undefined' ? window.location.origin : '';

  const copyAgentConfigSnippet = async () => {
    const snippet = [
      `Base URL: ${currentOrigin}`,
      `List ready Shorts (GET): ${currentOrigin}/api/publisher/shorts`,
      `Download MP4 (GET): ${currentOrigin}/api/publisher/shorts/{jobId}/download`,
      `Acknowledge published (POST): ${currentOrigin}/api/publisher/shorts/{jobId}/ack`,
      `Auth Header: Authorization: Bearer <PUBLISHER_API_KEY>`,
      `Google Drive Folder: srypty/Gotowe_Shorty_MP4`,
    ].join('\n');
    try {
      await navigator.clipboard.writeText(snippet);
      setCopiedAgentInfo(true);
      window.setTimeout(() => setCopiedAgentInfo(false), 2000);
    } catch {
      // ignore clipboard restrictions
    }
  };

  const slug = sanitizeSlug(script.scriptTitle);
  const qaClipsForCheck = script.clips.map((c) => ({
    index: c.index,
    targetDurationSec: c.targetDurationSec,
    voiceoverPl: c.voiceoverPl,
    onScreenText: c.onScreenText,
    role: c.role,
    sourceLabel:
      c.dataOrigin === 'offer' ||
      c.sceneRole === 'market_example' ||
      c.sceneRole === 'conditions'
        ? !c.sourceLabel || /bankier\.pl/i.test(c.sourceLabel)
          ? 'Przykład rynkowy · Oferta partnerska'
          : c.sourceLabel
        : c.role === 'fact' || c.role === 'proof' || c.role === 'context'
          ? c.sourceLabel || script.sourceLabel || 'Źródło: Bankier.pl'
          : undefined,
  }));
  const resolvedCtaMode =
    script.offerDecisionSnapshot?.ctaMode ??
    script.matchedOffer?.ctaMode ??
    script.conversionContext?.ctaMode;
  const liveRetentionQa = evaluateRetentionQa({
    clips: qaClipsForCheck,
    hookFormula: script.hookFormula ?? script.hookAnalysis?.formulaUsed,
    videoFormat: script.videoFormat ?? script.hookAnalysis?.formatUsed,
    triggersUsed: script.hookAnalysis?.triggersUsed,
    requireStrategyTags: true,
    ctaMode: resolvedCtaMode,
  });
  const livePreQa = evaluatePreRenderQa({
    clips: qaClipsForCheck,
    hookFormula: script.hookFormula ?? script.hookAnalysis?.formulaUsed,
    videoFormat: script.videoFormat ?? script.hookAnalysis?.formatUsed,
    triggersUsed: script.hookAnalysis?.triggersUsed,
    ctaMode: resolvedCtaMode,
  });
  const ttsBlockedByQa =
    !liveRetentionQa.passed || livePreQa.status === 'blocked' || script.clips.length < 4;
  const hasCompleteStockClips =
    stockState.status === 'ready' && stockState.clips.length >= script.clips.length;
  const canGenerateTts =
    !ttsBlockedByQa && hasCompleteStockClips && ttsState.status !== 'loading';
  const canAssemble = !ttsBlockedByQa && hasCompleteStockClips && !assembling;

  const triggerDownload = async (key: string, url: string, filename: string) => {
    setDownloadError(null);
    setDownloadingKey(key);
    try {
      await downloadFileViaBlob(url, filename);
    } catch (err) {
      setDownloadError(
        err instanceof Error ? err.message : 'Nie udało się pobrać pliku.',
      );
    } finally {
      setDownloadingKey((curr) => (curr === key ? null : curr));
    }
  };

  const qaReport = assembledVideo?.qaReport;

  return (
    <div className="bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-5 sm:p-6 space-y-4 transition-colors">
      {/* Header + 4-step pipeline status */}
      <div className="flex flex-wrap items-start justify-between gap-3 pb-3 border-b border-slate-100 dark:border-slate-800/80">
        <div className="space-y-1">
          <h3 className="text-sm font-display font-bold text-slate-900 dark:text-slate-100">
            Studio produkcji 9:16 Full HD (Pixabay + Pexels)
          </h3>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-slate-400 tabular-nums">
            <span
              className={`inline-flex items-center gap-1 font-medium ${
                ttsBlockedByQa
                  ? 'text-red-600 dark:text-red-400'
                  : 'text-emerald-700 dark:text-emerald-400'
              }`}
            >
              {ttsBlockedByQa ? (
                <AlertTriangle className="w-3.5 h-3.5" />
              ) : (
                <CheckCircle2 className="w-3.5 h-3.5" />
              )}
              1. Skrypt + QA ({script.clips.length} scen)
            </span>
            <span aria-hidden="true">·</span>
            <span
              className={`inline-flex items-center gap-1 font-medium ${
                stockState.status === 'ready'
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : stockState.status === 'error'
                  ? 'text-red-600 dark:text-red-400'
                  : 'text-slate-700 dark:text-slate-300'
              }`}
            >
              {stockState.status === 'matching' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : stockState.status === 'ready' ? (
                <CheckCircle2 className="w-3.5 h-3.5" />
              ) : null}
              2. Klipy 9:16 ({stockState.clips.length}/{script.clips.length})
            </span>
            <span aria-hidden="true">·</span>
            <span
              className={`inline-flex items-center gap-1 font-medium ${
                ttsState.status === 'ready' || ttsState.result?.fullAudioUrl
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : ttsState.status === 'error'
                  ? 'text-red-600 dark:text-red-400'
                  : 'text-slate-700 dark:text-slate-300'
              }`}
            >
              {ttsState.status === 'loading' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : ttsState.result?.fullAudioUrl ? (
                <Lock className="w-3.5 h-3.5" />
              ) : ttsState.status === 'ready' ? (
                <CheckCircle2 className="w-3.5 h-3.5" />
              ) : null}
              3. Lektor PL One-Take (1/1)
            </span>
            <span aria-hidden="true">·</span>
            <span
              className={`inline-flex items-center gap-1 font-medium ${
                assembledVideo
                  ? 'text-emerald-700 dark:text-emerald-400'
                  : assembleError
                  ? 'text-red-600 dark:text-red-400'
                  : 'text-slate-700 dark:text-slate-300'
              }`}
            >
              {assembling ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : assembledVideo ? (
                <CheckCircle2 className="w-3.5 h-3.5" />
              ) : null}
              4. Montaż MP4 9:16
            </span>
          </div>
        </div>

        {/* Action buttons */}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {stockState.status === 'ready' && stockState.bundleDownloadUrl && (
            <button
              type="button"
              onClick={() =>
                void triggerDownload(
                  'bundle-zip',
                  stockState.bundleDownloadUrl!,
                  `bankier-stock-916-${slug}.zip`,
                )
              }
              disabled={downloadingKey === 'bundle-zip'}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-900 dark:text-slate-100 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
            >
              {downloadingKey === 'bundle-zip' ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Archive className="w-3.5 h-3.5" />
              )}
              Pobierz paczkę MP4 (.zip)
            </button>
          )}

          {assembledVideo?.videoUrl && (
            <>
              <button
                type="button"
                onClick={() =>
                  void triggerDownload(
                    'final-mp4',
                    assembledVideo.videoUrl,
                    `short-916-${slug}.mp4`,
                  )
                }
                disabled={downloadingKey === 'final-mp4'}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
              >
                {downloadingKey === 'final-mp4' ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Download className="w-3.5 h-3.5" />
                )}
                Pobierz gotowy Short 9:16 (.mp4)
              </button>

              {onUploadMp4ToDrive && (
                <button
                  type="button"
                  onClick={onUploadMp4ToDrive}
                  disabled={uploadingMp4ToDrive}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-slate-900 dark:text-slate-100 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50 rounded-lg transition-colors whitespace-nowrap shrink-0"
                >
                  {uploadingMp4ToDrive ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600" />
                  ) : (
                    <CloudUpload className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                  )}
                  {uploadingMp4ToDrive
                    ? 'Wysyłam MP4 na Dysk...'
                    : assembledVideo.driveWebViewLink
                    ? 'Wyślij ponownie na Dysk'
                    : driveUserEmail
                    ? 'Wyślij MP4 na Dysk Google'
                    : rememberedGoogleEmail
                    ? 'Odśwież Google i wyślij MP4'
                    : 'Połącz Google i wyślij MP4'}
                </button>
              )}
            </>
          )}

          <button
            type="button"
            onClick={onAssembleVideo}
            disabled={!canAssemble}
            className={`inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 disabled:opacity-40 ${
              assembledVideo
                ? 'text-slate-800 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-700'
                : 'text-white bg-emerald-600 hover:bg-emerald-700'
            }`}
          >
            {assembling ? (
              <>
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                Składam wideo 9:16...
              </>
            ) : (
              <>
                <Film className="w-3.5 h-3.5" />
                {assembledVideo ? 'Złóż ponownie (.mp4)' : 'Złóż wideo 9:16 (.mp4)'}
              </>
            )}
          </button>
        </div>
      </div>

      {/* Missing Stock Secrets Banner */}
      {stockState.missingKeys && stockState.missingKeys.length > 0 && (
        <div className="p-3.5 bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/70 rounded-lg text-xs text-amber-950 dark:text-amber-200 space-y-2">
          <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-2">
              <KeyRound className="w-4 h-4 text-amber-700 dark:text-amber-400 shrink-0 mt-0.5" />
              <div className="space-y-1">
                <div className="font-semibold">
                  Wymagane klucze API do pobierania pionowych klipów Full HD
                </div>
                <p className="text-[11px] leading-relaxed text-amber-900 dark:text-amber-200/90">
                  Dodaj <code className="font-mono font-semibold">PIXABAY_API_KEY</code> (oraz opcjonalnie{' '}
                  <code className="font-mono font-semibold">PEXELS_API_KEY</code> jako fallback Full HD) w panelu{' '}
                  <strong>Settings → Secrets</strong>, a następnie kliknij ponowienie poniżej.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onRetryStockMatch}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-slate-900 dark:bg-slate-100 dark:text-slate-900 hover:bg-slate-800 dark:hover:bg-slate-200 rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Ponów dobór stocków
            </button>
          </div>
        </div>
      )}

      {/* Generic Stock Error (when keys are present but search/download failed) */}
      {stockState.status === 'error' &&
        (!stockState.missingKeys || stockState.missingKeys.length === 0) &&
        stockState.error && (
          <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/70 rounded-lg text-xs text-red-800 dark:text-red-300 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{stockState.error}</span>
            </div>
            <button
              type="button"
              onClick={onRetryStockMatch}
              className="inline-flex items-center gap-1 px-3 py-1.5 text-[11px] font-semibold text-white bg-slate-900 dark:bg-slate-100 dark:text-slate-900 rounded-md whitespace-nowrap"
            >
              <RefreshCw className="w-3 h-3" />
              Ponów dobór stocków
            </button>
          </div>
        )}

      {/* Assembly / TTS / Download / Drive MP4 Errors */}
      {(assembleError || ttsState.error || downloadError || driveMp4Error) && (
        <div className="p-3 bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/70 rounded-lg text-xs text-red-800 dark:text-red-300 space-y-1.5">
          {assembleError && (
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{assembleError}</span>
            </div>
          )}
          {ttsState.error && (
            <div className="flex items-center justify-between gap-2">
              <span>Lektor PL: {ttsState.error}</span>
              {!ttsState.result?.fullAudioUrl && (
                <button
                  type="button"
                  onClick={onRegenerateTts}
                  disabled={!canGenerateTts}
                  className="font-semibold underline whitespace-nowrap disabled:opacity-40 disabled:no-underline"
                >
                  Wygeneruj lektora (1×)
                </button>
              )}
            </div>
          )}
          {downloadError && <div>{downloadError}</div>}
          {driveMp4Error && (
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>Dysk Google (MP4): {driveMp4Error}</span>
              </div>
              {onClearDriveMp4Error && (
                <button
                  type="button"
                  onClick={onClearDriveMp4Error}
                  className="font-bold hover:underline shrink-0"
                >
                  ✕
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Drive MP4 Sync Success Banner */}
      {assembledVideo?.driveWebViewLink && (
        <div className="p-3 bg-emerald-50/80 dark:bg-emerald-950/35 border border-emerald-200 dark:border-emerald-800/70 rounded-lg text-xs text-emerald-950 dark:text-emerald-200 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-700 dark:text-emerald-400 shrink-0" />
            <span>
              Gotowy Short (.mp4 + JSON publikacji) zapisany w folderze{' '}
              <strong>srypty/Gotowe_Shorty_MP4</strong> na Dysku Google.
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <a
              href={assembledVideo.driveWebViewLink}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 font-semibold underline"
            >
              Otwórz MP4 na Dysku
              <ExternalLink className="w-3 h-3" />
            </a>
            {assembledVideo.driveFolderUrl && (
              <a
                href={assembledVideo.driveFolderUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 underline"
              >
                Folder Gotowe_Shorty_MP4
                <ExternalLink className="w-3 h-3" />
              </a>
            )}
          </div>
        </div>
      )}

      {/* One-Take Polish Voiceover Bar */}
      <div className="bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800/80 rounded-xl p-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-1 min-w-0">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-700 dark:text-slate-300">
            <Volume2 className="w-4 h-4 text-emerald-700 dark:text-emerald-400 shrink-0" />
            <span className="font-semibold text-slate-900 dark:text-slate-100">
              Lektor PL One-Take
            </span>
            {ttsState.result && (
              <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400 tabular-nums">
                {ttsState.result.voice} · {ttsState.result.totalDurationSec}s
              </span>
            )}
            {ttsState.result?.ttsProvider && (
              <span className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                ·{' '}
                {ttsState.result.ttsProvider === 'elevenlabs'
                  ? 'ElevenLabs'
                  : ttsState.result.ttsProvider === 'gemini-lite'
                  ? 'Gemini Lite'
                  : 'Gemini'}
              </span>
            )}
            {ttsState.result?.fullAudioUrl && (
              <span className="inline-flex items-center gap-1 rounded-md border border-emerald-200 dark:border-emerald-800/80 bg-emerald-50 dark:bg-emerald-950/40 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                <Lock className="w-3 h-3 shrink-0" />
                Zablokowano 1/1 · zapisane audio
              </span>
            )}
          </div>
          {ttsState.result?.rescuedDurationNote && (
            <div className="text-[11px] text-emerald-700 dark:text-emerald-400/90 leading-snug">
              {ttsState.result.rescuedDurationNote}
            </div>
          )}
          {ttsState.result?.ttsFallbackNotice && (
            <div
              className="text-[11px] text-amber-700 dark:text-amber-400/90 leading-snug"
              title={ttsState.result.ttsFallbackNotice}
            >
              Przełączono z ElevenLabs na{' '}
              {ttsState.result.ttsProvider === 'gemini-lite' ? 'Gemini Lite' : 'Gemini'}:{' '}
              {ttsState.result.ttsFallbackNotice}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 flex-1 justify-end min-w-[240px]">
          {ttsState.status === 'loading' && (
            <span className="inline-flex items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400">
              <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600" />
              Generuję spójną ścieżkę lektora (1× po klipach i QA)...
            </span>
          )}
          {ttsState.result?.fullAudioUrl && (
            <audio
              key={ttsState.result.fullAudioUrl}
              src={ttsState.result.fullAudioUrl}
              controls
              className="h-8 max-w-xs w-full"
            />
          )}
          {!ttsState.result?.fullAudioUrl && ttsState.status !== 'loading' && (
            <button
              type="button"
              onClick={onRegenerateTts}
              disabled={!canGenerateTts}
              title={
                ttsBlockedByQa
                  ? 'Popraw błędy QA skryptu przed wygenerowaniem płatnego lektora'
                  : !hasCompleteStockClips
                  ? 'Najpierw muszą być gotowe wszystkie klipy wideo 9:16'
                  : 'Jednorazowe płatne wygenerowanie lektora po pobraniu klipów'
              }
              className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold text-slate-800 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-40 rounded-md transition-colors whitespace-nowrap shrink-0"
            >
              <Volume2 className="w-3 h-3" />
              Wygeneruj lektora (1×)
            </button>
          )}
        </div>
      </div>

      {/* Caption Burn Mode Selector */}
      <div className="bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800/80 rounded-xl p-3 flex flex-wrap items-center justify-between gap-2.5">
        <div className="space-y-0.5">
          <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">
            Tryb napisów w montażu (.mp4)
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">
            {captionMode === 'headline_plus_karaoke'
              ? 'Góra: Twoje „Napisy na ekranie” · Dół: dynamiczne karaoke lektora'
              : captionMode === 'on_screen_only'
              ? 'Dół: wypala wyłącznie Twoje „Napisy na ekranie” w stylu karaoke'
              : 'Dół: wypala wyłącznie dynamiczne karaoke z tekstu lektora'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-200/60 dark:bg-[#0F1623] border border-slate-200/70 dark:border-slate-800 rounded-xl">
          {(
            [
              { id: 'headline_plus_karaoke', label: 'Nagłówek + karaoke' },
              { id: 'on_screen_only', label: 'Tylko własne napisy' },
              { id: 'karaoke_voiceover', label: 'Tylko karaoke' },
            ] as const
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => onCaptionModeChange(opt.id)}
              className={`px-2.5 py-1 text-[11px] font-medium rounded-md transition-colors whitespace-nowrap ${
                captionMode === opt.id
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      <div className="bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800/80 rounded-xl p-3 space-y-2">
        <div>
          <div className="text-xs font-semibold text-slate-900 dark:text-slate-100">Kolor aktywnego słowa karaoke</div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400">Ten sam wybór trafia do podglądu i finalnego MP4.</p>
        </div>
        <div className="grid gap-1.5 sm:grid-cols-3">
          {CAPTION_STYLE_OPTIONS.map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => onCaptionStyleChange(opt.id)}
              className={`rounded-lg border px-2.5 py-2 text-left transition-colors ${
                captionStyle === opt.id
                  ? 'border-red-500 bg-red-50 text-red-700 dark:border-red-400 dark:bg-red-950/30 dark:text-red-200'
                  : 'border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-400 hover:border-red-300'
              }`}
            >
              <div className="text-[11px] font-semibold">{opt.label}</div>
              <div className="mt-0.5 text-[10px] opacity-80">{opt.description}</div>
            </button>
          ))}
        </div>
      </div>

      {/* QA Report Bar */}
      {qaReport && (
        <div
          className={`p-3 rounded-lg border text-xs space-y-1.5 ${
            qaReport.status === 'pass'
              ? 'bg-emerald-50/70 dark:bg-emerald-950/35 border-emerald-200 dark:border-emerald-800/70 text-emerald-950 dark:text-emerald-200'
              : qaReport.status === 'review'
              ? 'bg-amber-50/80 dark:bg-amber-950/35 border-amber-200 dark:border-amber-800/70 text-amber-950 dark:text-amber-200'
              : 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800/70 text-red-900 dark:text-red-200'
          }`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-semibold">
              {qaReport.status === 'pass' ? (
                <Check className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400" />
              ) : (
                <AlertTriangle className="w-3.5 h-3.5" />
              )}
              <span>
                Raport QA montażu 9:16:{' '}
                {qaReport.status === 'pass'
                  ? 'PASS (gotowe do publikacji)'
                  : qaReport.status === 'review'
                  ? 'REVIEW (sprawdź uwagi)'
                  : 'BLOCKED'}
              </span>
            </div>
            {assembledVideo && (
              <span className="font-mono text-[11px] tabular-nums opacity-85">
                {assembledVideo.width}×{assembledVideo.height} · {assembledVideo.durationSec}s ·{' '}
                {formatFileSizeMb(assembledVideo.fileSizeBytes)} · {assembledVideo.clipCount} scen
              </span>
            )}
          </div>
          {qaReport.warnings.length > 0 && (
            <ul className="list-disc pl-4 text-[11px] space-y-0.5">
              {qaReport.warnings.map((w, i) => (
                <li key={i}>{w}</li>
              ))}
            </ul>
          )}
          {qaReport.errors.length > 0 && (
            <ul className="list-disc pl-4 text-[11px] space-y-0.5 font-medium">
              {qaReport.errors.map((e, i) => (
                <li key={i}>{e}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* Publishing Agent Handoff Panel (Google Drive + Bearer API) */}
      <div className="bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800/80 rounded-xl p-3.5 space-y-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Server className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <div>
              <div className="font-semibold text-slate-900 dark:text-slate-100">
                Dostęp dla agenta publikującego (Dysk Google + API)
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Gotowe shorty 9:16 (.mp4) trafiają jednocześnie na Dysk Google i do API serwera.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => void copyAgentConfigSnippet()}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 text-[11px] font-semibold text-slate-800 dark:text-slate-200 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-md transition-colors whitespace-nowrap shrink-0"
          >
            {copiedAgentInfo ? (
              <>
                <Check className="w-3 h-3 text-emerald-600" />
                Skopiowano dla agenta
              </>
            ) : (
              <>
                <Copy className="w-3 h-3" />
                Kopiuj endpointy API
              </>
            )}
          </button>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
          <div className="bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-800 rounded-lg p-2.5 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
                <FolderOpen className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                1. Dysk Google (folder odbiorczy)
              </span>
              {driveUserEmail ? (
                <span className="text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                  Połączono ({driveUserEmail})
                </span>
              ) : rememberedGoogleEmail ? (
                <span className="text-[10px] font-medium text-amber-700 dark:text-amber-400">
                  Zapamiętane ({rememberedGoogleEmail}) · wymaga odświeżenia
                </span>
              ) : (
                <span className="text-[10px] font-medium text-amber-700 dark:text-amber-400">
                  Wymaga logowania Google
                </span>
              )}
            </div>
            <p className="text-[11px] text-slate-600 dark:text-slate-400 leading-relaxed">
              Folder <code className="font-mono font-semibold">srypty/Gotowe_Shorty_MP4</code> otrzymuje gotowe{' '}
              <code className="font-mono">.mp4</code> oraz plik <code className="font-mono">_publikacja.json</code> (tytuł, opis, tagi, komentarz).
            </p>
            {!driveUserEmail && onConnectGoogleDrive && (
              <div className="pt-1 flex flex-wrap items-center gap-2">
                <GoogleSignInButton
                  onClick={() => onConnectGoogleDrive()}
                  label={rememberedGoogleEmail ? 'Odśwież dostęp Google' : 'Połącz konto Google'}
                />
                {rememberedGoogleEmail && (
                  <button
                    type="button"
                    onClick={() => onConnectGoogleDrive({ forceAccountChooser: true })}
                    className="text-[11px] font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-slate-100"
                  >
                    Zmień konto
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-800 rounded-lg p-2.5 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-semibold text-slate-900 dark:text-slate-100">
                <KeyRound className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                2. API dla agenta (Bearer Token)
              </span>
              {publisherStatus && (
                <span
                  className={`text-[10px] font-semibold ${
                    publisherStatus.apiKeyConfigured
                      ? 'text-emerald-700 dark:text-emerald-400'
                      : 'text-amber-700 dark:text-amber-400'
                  }`}
                >
                  {publisherStatus.apiKeyConfigured
                    ? `Aktywne · gotowych MP4: ${publisherStatus.readyShortsCount}`
                    : 'Ustaw PUBLISHER_API_KEY'}
                </span>
              )}
            </div>
            <div className="font-mono text-[10.5px] text-slate-600 dark:text-slate-300 space-y-0.5 break-all">
              <div>GET /api/publisher/shorts</div>
              <div>GET /api/publisher/shorts/:jobId/download</div>
              <div>POST /api/publisher/shorts/:jobId/ack</div>
            </div>
            <p className="text-[10.5px] text-slate-500 dark:text-slate-400">
              Nagłówek: <code className="font-mono">Authorization: Bearer &lt;PUBLISHER_API_KEY&gt;</code>
            </p>
          </div>
        </div>
      </div>

      {/* Warnings from Stock Matching */}
      {stockState.warnings.length > 0 && (
        <div className="p-2.5 bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 rounded-lg text-[11px] text-amber-900 dark:text-amber-200 space-y-0.5">
          {stockState.warnings.map((w, idx) => (
            <div key={idx}>· {w}</div>
          ))}
        </div>
      )}

      {/* Loading Skeleton while Stock Matching runs */}
      {stockState.status === 'matching' && stockState.clips.length === 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {script.clips.map((scene) => (
            <div
              key={scene.index}
              className="border border-slate-200 dark:border-slate-800 rounded-lg p-3 bg-slate-50 dark:bg-slate-950/50 space-y-2 animate-pulse"
            >
              <div className="h-3.5 w-1/2 bg-slate-200 dark:bg-slate-800 rounded" />
              <div className="h-44 w-full bg-slate-200/70 dark:bg-slate-800/70 rounded-md" />
              <div className="h-3 w-3/4 bg-slate-200 dark:bg-slate-800 rounded" />
            </div>
          ))}
        </div>
      )}

      {/* Matched Vertical Full HD Clips Grid (No manual swap controls) */}
      {stockState.clips.length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          {stockState.clips.map((clip) => {
            const sceneMeta = script.clips.find((s) => s.index === clip.clipIndex);
            const isSelected = activeClipIndex === clip.clipIndex;
            const dlKey = `scene-${clip.clipIndex}`;
            const safeFilename = `scena-${String(clip.clipIndex).padStart(2, '0')}-${clip.provider}-${slug}.mp4`;

            return (
              <div
                key={`${clip.clipIndex}-${clip.providerVideoId}`}
                onClick={() => onSelectClip(clip.clipIndex)}
                className={`border rounded-xl p-3 space-y-2.5 cursor-pointer transition-colors ${
                  isSelected
                    ? 'border-emerald-600/50 dark:border-emerald-500/50 bg-emerald-500/[0.06] dark:bg-emerald-500/[0.10]'
                    : 'border-slate-200/70 dark:border-slate-800/80 bg-[#F7F9FC] dark:bg-[#0B101B] hover:border-slate-300 dark:hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="min-w-0">
                    <div className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                      Scena {clip.clipIndex}
                      {sceneMeta ? ` · ${sceneMeta.roleLabel}` : ''}
                    </div>
                    <div className="text-[11px] font-mono text-slate-500 dark:text-slate-400 tabular-nums">
                      {clip.provider === 'pixabay' ? 'Pixabay' : 'Pexels'} · {clip.width}×{clip.height} · {clip.durationSec}s · {formatFileSizeMb(clip.fileSizeBytes)}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void triggerDownload(
                        dlKey,
                        `${clip.localPreviewUrl}?download=1`,
                        safeFilename,
                      );
                    }}
                    disabled={downloadingKey === dlKey}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-slate-900 dark:text-slate-100 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 rounded-md transition-colors whitespace-nowrap shrink-0"
                  >
                    {downloadingKey === dlKey ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <Download className="w-3 h-3" />
                    )}
                    Pobierz .mp4
                  </button>
                </div>

                <div className="mx-auto w-full max-w-[165px] aspect-[9/16] rounded-lg overflow-hidden bg-slate-950 border border-slate-800">
                  <video
                    src={clip.localPreviewUrl}
                    poster={clip.previewImageUrl || undefined}
                    controls
                    muted
                    loop
                    playsInline
                    preload="metadata"
                    className="w-full h-full object-cover"
                  />
                </div>

                <div className="space-y-1 text-[11px] text-slate-600 dark:text-slate-300 leading-snug">
                  <div>
                    <span className="font-semibold text-slate-800 dark:text-slate-200">Dobór AI:</span>{' '}
                    {clip.matchConfidenceReason}
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2 text-slate-500 dark:text-slate-400">
                    <span className="truncate font-mono">
                      Zapytanie: „{clip.queryUsed}”
                    </span>
                    <a
                      href={clip.pageUrl}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(e) => e.stopPropagation()}
                      className="inline-flex items-center gap-1 hover:text-slate-800 dark:hover:text-slate-200 shrink-0"
                    >
                      {clip.authorName}
                      <ExternalLink className="w-2.5 h-2.5" />
                    </a>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
