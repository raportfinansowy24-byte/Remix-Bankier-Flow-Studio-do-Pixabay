import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Download,
  Eye,
  Film,
  LayoutGrid,
  Loader2,
  RefreshCw,
  Smartphone,
  Volume2,
  VolumeX,
} from 'lucide-react';
import {
  type AssembledVideoResult,
  type CaptionRenderMode,
  type CaptionStyle,
  type CtaDecisionMode,
  type GeneratedScript,
  type MatchedStockVideoClip,
  type ScriptTtsState,
  type StockMatchState,
} from '../types.ts';
import { downloadFileViaBlob } from '../utils/blobDownload.ts';
import { DEFAULT_CAPTION_STYLE, getCaptionColors } from '../utils/captionStyle.ts';
import { getLiveRetentionQaReport } from '../utils/scriptQa.ts';

interface MobileFlowPreviewProps {
  script: GeneratedScript | null;
  scriptEntryId?: string | null;
  activeClipIndex: number;
  onSelectClip: (index: number) => void;
  captionMode?: CaptionRenderMode;
  captionStyle?: CaptionStyle;
  matchedOfferTitle?: string | null;
  assembledVideo?: AssembledVideoResult | null;
  assembling?: boolean;
  assembleError?: string | null;
  ttsStatus?: ScriptTtsState['status'];
  stockStatus?: StockMatchState['status'];
  onAssembleVideo?: () => void;
  matchedStockClips?: MatchedStockVideoClip[];
}

function buildPreviewKaraokeChunks(rawText: string): string[][][] {
  const words = rawText
    .replace(/\s+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean)
    .map((w) => w.replace(/[,.;:]+$/, '') || w)
    .map((w) => w.toLocaleUpperCase('pl-PL'));

  if (words.length === 0) return [];

  const groups: string[][] = [];
  let cur: string[] = [];
  let curLen = 0;

  for (const w of words) {
    const nextLen = curLen + (cur.length > 0 ? 1 : 0) + w.length;
    if (cur.length > 0 && (cur.length >= 4 || (nextLen > 24 && cur.length >= 2))) {
      groups.push(cur);
      cur = [];
      curLen = 0;
    }
    cur.push(w);
    curLen += (cur.length > 1 ? 1 : 0) + w.length;
  }
  if (cur.length > 0) groups.push(cur);

  return groups.map((g) => {
    if (g.length <= 2 && g.join(' ').length <= 15) return [g];
    const mid = Math.ceil(g.length / 2);
    return [g.slice(0, mid), g.slice(mid)];
  });
}

export function MobileFlowPreview({
  script,
  scriptEntryId = null,
  activeClipIndex,
  onSelectClip,
  captionMode = 'karaoke_voiceover',
  captionStyle = DEFAULT_CAPTION_STYLE,
  matchedOfferTitle,
  assembledVideo = null,
  assembling = false,
  assembleError = null,
  ttsStatus = 'idle',
  stockStatus = 'idle',
  onAssembleVideo,
  matchedStockClips = [],
}: MobileFlowPreviewProps) {
  const captionColors = getCaptionColors(captionStyle);
  const [showFlowRef, setShowFlowRef] = useState(false);
  const [showSafeZones, setShowSafeZones] = useState(false);
  const [previewMode, setPreviewMode] = useState<'simulator' | 'video'>(() =>
    assembledVideo?.videoUrl ? 'video' : 'simulator',
  );
  const [activeFlatWordIdx, setActiveFlatWordIdx] = useState(0);
  const [downloadingMp4, setDownloadingMp4] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);
  const [videoLoadError, setVideoLoadError] = useState(false);
  const [previewEndCard, setPreviewEndCard] = useState(false);
  const lastAutoSwitchedUrlRef = useRef<string | null>(null);

  const ctaSnapshot = script?.offerDecisionSnapshot;
  const effectiveCtaMode: CtaDecisionMode =
    ctaSnapshot?.ctaMode ??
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

  useEffect(() => {
    setPreviewEndCard(false);
  }, [scriptEntryId, script?.scriptTitle]);

  useEffect(() => {
    setVideoLoadError(false);
    setDownloadError(null);
    if (assembledVideo?.videoUrl) {
      if (lastAutoSwitchedUrlRef.current !== assembledVideo.videoUrl) {
        lastAutoSwitchedUrlRef.current = assembledVideo.videoUrl;
        setPreviewMode('video');
      }
    } else {
      lastAutoSwitchedUrlRef.current = null;
      setPreviewMode('simulator');
    }
  }, [assembledVideo?.videoUrl, scriptEntryId]);

  const activeClip =
    script?.clips.find((c) => c.index === activeClipIndex) ?? script?.clips[0];
  const activeStockClip = activeClip
    ? matchedStockClips.find((m) => m.clipIndex === activeClip.index)
    : undefined;
  const lastClipIndex =
    script && script.clips.length > 0
      ? script.clips[script.clips.length - 1].index
      : 3;

  const previewSourceText =
    captionMode === 'on_screen_only'
      ? activeClip?.onScreenText?.trim() || activeClip?.voiceoverPl?.trim() || ''
      : activeClip?.voiceoverPl?.trim() || activeClip?.onScreenText?.trim() || '';

  const karaokeChunks = useMemo(
    () => buildPreviewKaraokeChunks(previewSourceText),
    [previewSourceText],
  );

  const totalPreviewWords = useMemo(
    () => karaokeChunks.reduce((acc, ch) => acc + ch.flat().length, 0),
    [karaokeChunks],
  );

  useEffect(() => {
    setActiveFlatWordIdx(0);
    if (totalPreviewWords <= 1 || previewMode !== 'simulator') return;
    const timer = window.setInterval(() => {
      setActiveFlatWordIdx((prev) => (prev + 1) % totalPreviewWords);
    }, 380);
    return () => window.clearInterval(timer);
  }, [totalPreviewWords, previewSourceText, previewMode]);

  const currentChunkView = useMemo(() => {
    if (karaokeChunks.length === 0) return null;
    let offset = 0;
    for (const chunk of karaokeChunks) {
      const count = chunk.flat().length;
      if (activeFlatWordIdx < offset + count) {
        return {
          lines: chunk,
          localActiveIdx: activeFlatWordIdx - offset,
        };
      }
      offset += count;
    }
    return {
      lines: karaokeChunks[0],
      localActiveIdx: 0,
    };
  }, [karaokeChunks, activeFlatWordIdx]);

  const isPreparingMedia =
    !assembledVideo &&
    (assembling || stockStatus === 'matching' || ttsStatus === 'loading');

  return (
    <aside
      id="preview-9-16"
      className="bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-800/80 rounded-2xl p-4 space-y-4 transition-colors"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <Smartphone className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
          <h2 className="text-sm font-display font-semibold text-slate-900 dark:text-slate-100 truncate">
            {assembledVideo && previewMode === 'video'
              ? 'Podgląd 9:16 (gotowy Short)'
              : 'Monitor 9:16'}
          </h2>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowSafeZones((v) => !v)}
            title="Pokaż bezpieczne strefy TikTok / Shorts / Reels (9:16)"
            className={`text-xs font-medium flex items-center gap-1 whitespace-nowrap shrink-0 transition-colors ${
              showSafeZones
                ? 'text-emerald-700 dark:text-emerald-400 font-semibold'
                : 'text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
            }`}
          >
            <LayoutGrid className="w-3.5 h-3.5" />
            Strefy 9:16
          </button>
          <button
            type="button"
            onClick={() => setShowFlowRef((v) => !v)}
            className="text-xs font-medium text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 flex items-center gap-1 whitespace-nowrap shrink-0"
          >
            <Eye className="w-3.5 h-3.5" />
            {showFlowRef ? 'Ukryj' : 'Parametry'}
          </button>
        </div>
      </div>

      {showFlowRef && (
        <div className="border border-slate-200/80 dark:border-slate-800 rounded-xl p-3 bg-[#F7F9FC] dark:bg-[#0B101B] text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
          Specyfikacja 9:16: <strong className="text-slate-900 dark:text-slate-100">1080×1920 Full HD · Pixabay & Pexels · standardowo 8 scen</strong>
          {matchedOfferTitle ? ` · ${matchedOfferTitle}` : ''}
        </div>
      )}

      {script && activeClip ? (
        <div className="space-y-3">
          {assembledVideo && (
            <div className="flex items-center gap-1 p-1 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800/70 rounded-lg">
              <button
                type="button"
                onClick={() => setPreviewMode('video')}
                className={`flex-1 py-1 px-2 text-xs font-semibold rounded-md transition-colors inline-flex items-center justify-center gap-1 whitespace-nowrap ${
                  previewMode === 'video'
                    ? 'bg-emerald-600 text-white'
                    : 'text-emerald-800 dark:text-emerald-300 hover:bg-emerald-100/70 dark:hover:bg-emerald-900/40'
                }`}
              >
                <Film className="w-3.5 h-3.5" />
                Gotowy .mp4
              </button>
              <button
                type="button"
                onClick={() => setPreviewMode('simulator')}
                className={`flex-1 py-1 px-2 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                  previewMode === 'simulator'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                Symulator napisów
              </button>
            </div>
          )}

          {assembledVideo && previewMode === 'video' ? (
            <div className="space-y-2.5">
              {videoLoadError ? (
                <div className="mx-auto w-full max-w-[276px] aspect-[9/16] rounded-[24px] bg-[#F7F9FC] dark:bg-[#0B101B] border border-dashed border-slate-300 dark:border-slate-700 p-4 flex flex-col items-center justify-center text-center space-y-3">
                  <AlertTriangle className="w-6 h-6 text-amber-600 dark:text-amber-400" />
                  <p className="text-xs text-slate-700 dark:text-slate-300 leading-relaxed">
                    Plik wideo wygasł lub jest chwilowo niedostępny na serwerze.
                  </p>
                  {onAssembleVideo && (
                    <button
                      type="button"
                      onClick={onAssembleVideo}
                      disabled={assembling}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 rounded-lg transition-colors"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      Złóż ponownie (.mp4)
                    </button>
                  )}
                </div>
              ) : (
                <div className="mx-auto w-full max-w-[276px] aspect-[9/16] rounded-[24px] bg-[#090D16] overflow-hidden ring-1 ring-slate-900/15 dark:ring-white/10 shadow-sm relative">
                  <video
                    key={assembledVideo.videoUrl}
                    src={assembledVideo.videoUrl}
                    controls
                    playsInline
                    preload="metadata"
                    onError={() => setVideoLoadError(true)}
                    className="w-full h-full object-cover"
                  />
                  {showSafeZones && (
                    <div className="pointer-events-none absolute inset-0 z-20">
                      <div className="absolute top-0 inset-x-0 h-[8%] bg-amber-500/20 border-b border-dashed border-amber-300/80 flex items-end justify-center pb-0.5 text-[9px] font-mono text-amber-100">
                        Pasek górny UI
                      </div>
                      <div className="absolute top-[18%] bottom-[25%] right-0 w-[14.5%] bg-rose-500/20 border-l border-dashed border-rose-300/80 flex items-center justify-center">
                        <span className="-rotate-90 text-[9px] font-mono text-rose-100 whitespace-nowrap">
                          Ikony UI
                        </span>
                      </div>
                      <div className="absolute bottom-0 inset-x-0 h-[25%] bg-rose-500/20 border-t border-dashed border-rose-300/80 flex items-start justify-center pt-1 text-[9px] font-mono text-rose-100">
                        Opis / Pasek dolny
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="flex items-center justify-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-400 tabular-nums">
                <Volume2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                <span>
                  {assembledVideo.width}×{assembledVideo.height}
                  <span aria-hidden="true"> · </span>
                  {assembledVideo.durationSec}s
                  <span aria-hidden="true"> · </span>
                  {assembledVideo.hasVoiceover ? 'Z lektorem PL' : 'Bez audio'}
                  <span aria-hidden="true"> · </span>
                  {assembledVideo.clipCount} scen
                </span>
              </div>

              <button
                type="button"
                onClick={() => {
                  const slug =
                    script.scriptTitle
                      .toLowerCase()
                      .replace(/[^a-z0-9]+/gi, '-')
                      .replace(/^-+|-+$/g, '')
                      .slice(0, 32) || 'bankier';
                  setDownloadError(null);
                  setDownloadingMp4(true);
                  void downloadFileViaBlob(
                    assembledVideo.videoUrl,
                    `short-916-${slug}.mp4`,
                  )
                    .catch((err) => {
                      setDownloadError(
                        err instanceof Error
                          ? err.message
                          : 'Nie udało się pobrać pliku .mp4.',
                      );
                    })
                    .finally(() => setDownloadingMp4(false));
                }}
                disabled={downloadingMp4}
                className="w-full inline-flex items-center justify-center gap-1.5 py-2 px-3 text-xs font-semibold text-white bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 rounded-lg transition-colors"
              >
                {downloadingMp4 ? (
                  <>
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    Pobieranie .mp4...
                  </>
                ) : (
                  <>
                    <Download className="w-3.5 h-3.5" />
                    Pobierz .mp4 ({assembledVideo.durationSec}s)
                  </>
                )}
              </button>
              {downloadError && (
                <p className="text-[11px] text-red-600 dark:text-red-400 leading-snug">
                  {downloadError}
                </p>
              )}
            </div>
          ) : (
            <>
              {isPreparingMedia && (
                <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-xs text-slate-700 dark:text-slate-300">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span>
                    {assembling
                      ? 'Składam gotowy Short 9:16 z lektorem i napisami...'
                      : 'Generuję lektora PL i pobieram sceny 9:16...'}
                  </span>
                </div>
              )}

              {!assembledVideo && assembleError && (
                <div className="p-2.5 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900/70 text-xs text-red-800 dark:text-red-300 space-y-2">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span className="leading-snug">{assembleError}</span>
                  </div>
                  {onAssembleVideo && (
                    <button
                      type="button"
                      onClick={onAssembleVideo}
                      disabled={assembling}
                      className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-semibold text-white bg-slate-900 dark:bg-slate-100 dark:text-slate-900 rounded-md hover:opacity-90 disabled:opacity-50"
                    >
                      <RefreshCw className="w-3 h-3" />
                      Ponów montaż .mp4
                    </button>
                  )}
                </div>
              )}

              {!assembledVideo &&
                !isPreparingMedia &&
                !assembleError &&
                matchedStockClips.length > 0 &&
                onAssembleVideo && (
                  <button
                    type="button"
                    onClick={onAssembleVideo}
                    className="w-full inline-flex items-center justify-center gap-1.5 py-2 px-3 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg transition-colors"
                  >
                    <Film className="w-3.5 h-3.5" />
                    Złóż gotowy Short 9:16 z lektorem (.mp4)
                  </button>
                )}

              <div className="flex items-center gap-1 p-1 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800 rounded-xl overflow-x-auto">
                {script.clips.map((clip) => (
                  <button
                    key={clip.index}
                    type="button"
                    onClick={() => {
                      setPreviewEndCard(false);
                      onSelectClip(clip.index);
                    }}
                    className={`py-1.5 px-2.5 text-[11px] font-medium rounded-lg transition-colors tabular-nums whitespace-nowrap shrink-0 ${
                      !previewEndCard && activeClipIndex === clip.index
                        ? 'bg-white dark:bg-[#0F1623] text-emerald-700 dark:text-emerald-400 font-semibold shadow-xs ring-1 ring-slate-200/80 dark:ring-slate-700/80'
                        : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                    }`}
                  >
                    S{clip.index} · {clip.startSec}–{clip.endSec}s
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setPreviewEndCard(true)}
                  className={`py-1.5 px-2.5 text-[11px] font-medium rounded-lg transition-colors tabular-nums whitespace-nowrap shrink-0 ${
                    previewEndCard
                      ? 'bg-white dark:bg-[#0F1623] text-emerald-700 dark:text-emerald-400 font-semibold shadow-xs ring-1 ring-slate-200/80 dark:ring-slate-700/80'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  Karta końcowa
                </button>
              </div>

              <div className="mx-auto w-full max-w-[276px] aspect-[9/16] rounded-[24px] bg-gradient-to-b from-[#090D16] via-[#0F1623] to-[#090D16] text-white p-4 flex flex-col justify-between relative overflow-hidden ring-1 ring-slate-900/15 dark:ring-white/10 shadow-sm">
                {!previewEndCard && activeStockClip?.localPreviewUrl && (
                  <>
                    <video
                      key={activeStockClip.localPreviewUrl}
                      src={activeStockClip.localPreviewUrl}
                      autoPlay
                      loop
                      muted
                      playsInline
                      className="absolute inset-0 w-full h-full object-cover z-0"
                    />
                    <div className="absolute inset-0 bg-gradient-to-b from-slate-950/60 via-slate-950/30 to-slate-950/80 z-0" />
                  </>
                )}

                {previewEndCard ? (
                  (() => {
                    const cardMode = effectiveCtaMode;
                    const cardLabel =
                      ctaSnapshot?.displayLabel ||
                      script.matchedOffer?.title ||
                      (cardMode === 'neutral_cta'
                        ? 'Codzienne analizy finansowe'
                        : 'Zestawienie raport-finansowy24.pl');
                    const cardValue =
                      ctaSnapshot?.displayValue ||
                      script.matchedOffer?.displayValue ||
                      '';
                    const cardBenefit =
                      ctaSnapshot?.displayBenefit ||
                      script.matchedOffer?.displayBenefit ||
                      (cardMode === 'neutral_cta'
                        ? 'Rzetelne podsumowanie faktów i liczb z polskiego rynku.'
                        : 'Aktualne warunki i szybkie porównanie w jednym miejscu.');
                    const cardCta =
                      ctaSnapshot?.displayCta ||
                      script.matchedOffer?.displayCta ||
                      (cardMode === 'neutral_cta'
                        ? 'Obserwuj kanał po więcej analiz'
                        : 'Sprawdź na raport-finansowy24.pl');
                    const canonicalRaw =
                      ctaSnapshot?.canonicalUrl ||
                      script.matchedOffer?.canonicalUrl ||
                      script.conversionContext?.canonicalUrl ||
                      '';
                    let canonicalPathDisplay = 'raport-finansowy24.pl';
                    if (canonicalRaw) {
                      try {
                        const parsed = new URL(canonicalRaw);
                        canonicalPathDisplay = `${parsed.hostname}${parsed.pathname !== '/' ? parsed.pathname : ''}`;
                      } catch {
                        canonicalPathDisplay = canonicalRaw;
                      }
                    }
                    const badgeText =
                      cardMode === 'product_card'
                        ? 'OFERTA PARTNERSKA'
                        : cardMode === 'category_or_calculator_card'
                        ? 'KALKULATOR · KATEGORIA'
                        : 'PODSUMOWANIE TEMATU';
                    const accentBorder =
                      cardMode === 'category_or_calculator_card'
                        ? 'border-sky-400/70'
                        : cardMode === 'product_card'
                        ? 'border-emerald-400/70'
                        : 'border-slate-500/70';
                    const ctaBg =
                      cardMode === 'category_or_calculator_card'
                        ? 'bg-sky-600'
                        : cardMode === 'product_card'
                        ? 'bg-emerald-600'
                        : 'bg-slate-700';

                    return (
                      <div className="relative z-10 flex-1 flex flex-col justify-between py-2 pr-7 pl-1">
                        <div className="flex items-center justify-between text-[10px] font-mono text-slate-300 tabular-nums">
                          <span>9:16 · Karta końcowa</span>
                          <span>2.5–5.0s</span>
                        </div>

                        <div
                          className={`my-auto rounded-xl bg-slate-900/95 border ${accentBorder} p-3.5 space-y-2.5 shadow-md`}
                        >
                          <div className="inline-block rounded-md border border-white/15 bg-white/5 px-2 py-0.5 text-[9px] font-mono font-semibold tracking-wider text-slate-200">
                            {badgeText}
                          </div>

                          <div className="text-sm font-display font-bold leading-snug text-white">
                            {cardLabel}
                          </div>

                          {cardValue && (
                            <div
                              className={`text-sm font-mono font-bold tabular-nums ${
                                cardMode === 'category_or_calculator_card'
                                  ? 'text-sky-300'
                                  : 'text-emerald-300'
                              }`}
                            >
                              {cardValue}
                            </div>
                          )}

                          <p className="text-[11px] leading-snug text-slate-200">
                            {cardBenefit}
                          </p>

                          <div
                            className={`rounded-lg ${ctaBg} px-3 py-2 flex items-center justify-between gap-2 text-[11px] font-bold text-white`}
                          >
                            <span className="truncate">{cardCta}</span>
                            <ArrowRight className="w-3.5 h-3.5 shrink-0" />
                          </div>

                          <div className="text-[10px] font-mono text-slate-300 truncate">
                            {cardMode === 'neutral_cta'
                              ? script.sourceLabel || 'Źródło: Bankier.pl'
                              : canonicalPathDisplay}
                          </div>
                        </div>

                        <div className="text-[10px] font-mono text-slate-400 pb-4">
                          Wariant 3 · Safe zone OK
                        </div>
                      </div>
                    );
                  })()
                ) : (
                  <>
                    <div className="relative z-10 flex items-center justify-between text-[11px] text-slate-200 font-mono tabular-nums pr-5">
                      <span>
                        9:16 · 1080p ·{' '}
                        {activeClip.targetDurationSec ??
                          (Math.max(2, (activeClip.endSec || 4) - (activeClip.startSec || 0)) || 3.8)}
                        s
                      </span>
                      <span className="flex items-center gap-1 text-slate-200">
                        <VolumeX className="w-3 h-3" />
                        {activeClip.index === 1 ? 'Start 0.0s' : 'Karaoke'}
                      </span>
                    </div>

                    {(captionMode === 'headline_plus_karaoke' ||
                      (activeClip.index === 1 && captionMode !== 'on_screen_only')) &&
                      activeClip.onScreenText?.trim() && (
                        <div className="relative z-10 mt-3 pr-7 pl-1 text-center space-y-0.5">
                          {activeClip.index === 1 && (
                            <div className="text-[9px] font-mono uppercase tracking-wider text-emerald-300">
                              t = 0.0s · Baner bez dźwięku
                            </div>
                          )}
                          <div
                            className="inline-block text-sm leading-tight uppercase font-extrabold tracking-tight drop-shadow-[0_2px_4px_rgba(0,0,0,0.95)]"
                            style={{ color: captionColors.headlineHex }}
                          >
                            {activeClip.onScreenText}
                          </div>
                        </div>
                      )}

                    <div className="relative z-10 mt-auto mb-5 pr-7 space-y-2.5 text-center pl-1">
                      <div className="text-[10px] font-mono text-emerald-400">
                        {activeClip.roleLabel}
                      </div>
                      {activeClip.index === lastClipIndex &&
                        effectiveCtaMode !== 'neutral_cta' && (
                          <div className="mx-auto w-full rounded-md bg-slate-950/90 border border-emerald-400/70 px-2.5 py-1.5 text-left shadow-sm">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[10px] font-bold tracking-wide text-white truncate">
                                {ctaSnapshot?.preFinalBarLabel ||
                                  ctaSnapshot?.displayLabel ||
                                  'SPRAWDŹ RAPORT-FINANSOWY24.PL'}
                              </span>
                              <ArrowRight className="w-3 h-3 text-emerald-400 shrink-0" />
                            </div>
                            {(ctaSnapshot?.preFinalBarValue || ctaSnapshot?.displayValue) && (
                              <div className="text-[10px] font-mono font-semibold text-emerald-300 truncate tabular-nums">
                                {ctaSnapshot?.preFinalBarValue || ctaSnapshot?.displayValue}
                              </div>
                            )}
                          </div>
                        )}
                      {currentChunkView && (
                        <div
                          className={`space-y-0.5 text-xl leading-tight ${
                            captionColors.hasRedGlow ? 'caption-montserrat-glow' : 'caption-neutral-stroke'
                          }`}
                        >
                          {(() => {
                            let cursor = 0;
                            return currentChunkView.lines.map((line, lIdx) => (
                              <div key={lIdx} className="leading-none">
                                {line.map((word, wIdx) => {
                                  const isAct = cursor++ === currentChunkView.localActiveIdx;
                                  return (
                                    <span key={wIdx}>
                                      {wIdx > 0 ? ' ' : ''}
                                      <span
                                        className={isAct ? '' : 'text-white'}
                                        style={isAct ? { color: captionColors.activeHex } : undefined}
                                      >
                                        {word}
                                      </span>
                                    </span>
                                  );
                                })}
                              </div>
                            ));
                          })()}
                        </div>
                      )}
                    </div>

                    <div className="relative z-10 space-y-2 border-t border-slate-700/80 pt-2.5 pr-6">
                      <p className="text-[11px] text-slate-300 leading-snug line-clamp-2">
                        {activeClip.voiceoverPl}
                      </p>
                      <div className="h-1 bg-slate-800 rounded-full overflow-hidden">
                        <div
                          className="h-full bg-emerald-500 transition-all duration-200"
                          style={{
                            width: `${Math.min(100, Math.round((activeClip.endSec / script.totalDurationSec) * 100))}%`,
                          }}
                        />
                      </div>
                    </div>
                  </>
                )}

                {showSafeZones && (
                  <div className="pointer-events-none absolute inset-0 z-20">
                    <div className="absolute top-0 inset-x-0 h-[8%] bg-amber-500/20 border-b border-dashed border-amber-300/80 flex items-end justify-center pb-0.5 text-[9px] font-mono text-amber-100">
                      Pasek górny UI
                    </div>
                    <div className="absolute top-[18%] bottom-[25%] right-0 w-[14.5%] bg-rose-500/20 border-l border-dashed border-rose-300/80 flex items-center justify-center">
                      <span className="-rotate-90 text-[9px] font-mono text-rose-100 whitespace-nowrap">
                        Ikony UI
                      </span>
                    </div>
                    <div className="absolute bottom-0 inset-x-0 h-[25%] bg-rose-500/20 border-t border-dashed border-rose-300/80 flex items-start justify-center pt-1 text-[9px] font-mono text-rose-100">
                      Opis / Pasek dolny
                    </div>
                  </div>
                )}
              </div>

              <div className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed tabular-nums space-y-1">
                <div>
                  Czas: <strong className="text-slate-900 dark:text-slate-100">{script.totalDurationSec}s</strong>
                  <span aria-hidden="true"> · </span>
                  Hook: <strong className="text-slate-900 dark:text-slate-100">{liveRetentionQa?.hookWordCount ?? script.hookAnalysis.wordCount} słów</strong>
                  <span aria-hidden="true"> · </span>
                  {(liveRetentionQa?.hookHasNumericToken ?? script.hookAnalysis.hasConcreteNumber)
                    ? 'Zawiera liczbę'
                    : liveRetentionQa?.hookHasConcreteSignal
                      ? 'Konkretna stawka OK'
                      : 'Dodaj konkretną stawkę'}
                </div>
                {liveRetentionQa && (
                  <div className="flex items-center gap-1.5 text-[11px] font-mono">
                    {liveRetentionQa.passed ? (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    ) : (
                      <AlertTriangle className="w-3.5 h-3.5 text-red-600 dark:text-red-400 shrink-0" />
                    )}
                    <span
                      className={
                        liveRetentionQa.passed
                          ? 'text-emerald-700 dark:text-emerald-400'
                          : 'text-red-700 dark:text-red-400'
                      }
                    >
                      QA Retencji: {liveRetentionQa.passed ? 'OK' : `${liveRetentionQa.errors.length} błędy`}
                    </span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {liveRetentionQa.hookFormula ?? 'brak'} / {liveRetentionQa.videoFormat ?? 'brak'}
                    </span>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      ) : (
        <div className="mx-auto w-full max-w-[276px] aspect-[9/16] rounded-[24px] bg-[#F7F9FC] dark:bg-[#0B101B] border border-dashed border-slate-300/80 dark:border-slate-700/80 p-5 flex flex-col items-center justify-center text-center space-y-2.5">
          <VolumeX className="w-6 h-6 text-slate-400 dark:text-slate-500" />
          <p className="text-xs font-display font-semibold text-slate-700 dark:text-slate-300">
            Symulator ekranu 9:16
          </p>
          <p className="text-xs leading-relaxed text-slate-500 dark:text-slate-400">
            Po wygenerowaniu skryptu zobaczysz tu napisy karaoke, lektora i gotowy plik .mp4 po montażu.
          </p>
        </div>
      )}
    </aside>
  );
}
