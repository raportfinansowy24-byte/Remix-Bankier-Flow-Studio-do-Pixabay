import { useEffect, useState } from 'react';
import { RefreshCw, Search, ExternalLink, FileText, Sparkles, ArrowLeft, KeyRound } from 'lucide-react';
import { type FailoverNotice, type NewsItem } from '../types.ts';

interface NewsSidebarProps {
  items: NewsItem[];
  loading: boolean;
  error: string | null;
  errorContext?: string | null;
  failoverNotice?: FailoverNotice | null;
  fallbackNotice?: string | null;
  selectedId: string | null;
  onSelectItem: (item: NewsItem) => void;
  onRefresh: () => void;
  onSearchBankier: (query: string) => void;
  searching: boolean;
  isSearchResults: boolean;
  onResetToAiChoices: () => void;
  onUseManualArticle: (title: string, text: string, url: string) => void;
  requestedManualSeed?: { title: string; url: string; seq: number } | null;
}

function formatPublishedAt(raw: string): string {
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return 'Dzisiaj';
  return date.toLocaleString('pl-PL', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function NewsSidebar({
  items,
  loading,
  error,
  errorContext,
  failoverNotice,
  fallbackNotice,
  selectedId,
  onSelectItem,
  onRefresh,
  onSearchBankier,
  searching,
  isSearchResults,
  onResetToAiChoices,
  onUseManualArticle,
  requestedManualSeed,
}: NewsSidebarProps) {
  const [mode, setMode] = useState<'ai' | 'manual'>('ai');
  const [readinessFilter, setReadinessFilter] = useState<'actionable' | 'all' | 'neutral'>('actionable');
  const [searchQuery, setSearchQuery] = useState('');
  const [manualTitle, setManualTitle] = useState('');
  const [manualText, setManualText] = useState('');
  const [manualUrl, setManualUrl] = useState('');

  useEffect(() => {
    if (!requestedManualSeed) return;
    setMode('manual');
    setManualTitle(requestedManualSeed.title);
    setManualUrl(requestedManualSeed.url);
  }, [requestedManualSeed?.seq]);

  const getReadinessStatus = (
    item: NewsItem,
  ): NonNullable<NewsItem['shortReadinessStatus']> => {
    if (item.shortReadinessStatus) return item.shortReadinessStatus;
    const ctaMode = item.offerFit?.ctaMode;
    if (ctaMode === 'product_card' || item.offerFit?.status === 'strong') return 'ready_offer';
    if (ctaMode === 'category_or_calculator_card' || item.offerFit?.status === 'possible') {
      return 'ready_calculator';
    }
    return 'neutral';
  };

  const actionableCount = items.filter((i) => getReadinessStatus(i) !== 'neutral').length;
  const neutralCount = items.length - actionableCount;

  const statusFilteredItems = items.filter((item) => {
    const status = getReadinessStatus(item);
    if (readinessFilter === 'actionable') return status !== 'neutral';
    if (readinessFilter === 'neutral') return status === 'neutral';
    return true;
  });

  const filteredItems = searchQuery.trim()
    ? statusFilteredItems.filter(
        (i) =>
          i.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
          i.summary.toLowerCase().includes(searchQuery.toLowerCase()) ||
          (i.viralReason && i.viralReason.toLowerCase().includes(searchQuery.toLowerCase())),
      )
    : statusFilteredItems;

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (searchQuery.trim()) {
      onSearchBankier(searchQuery.trim());
    }
  };

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!manualTitle.trim() || !manualText.trim()) return;
    onUseManualArticle(manualTitle.trim(), manualText.trim(), manualUrl.trim());
  };

  return (
    <aside
      id="news-panel"
      className="studio-card flex flex-col bg-white dark:bg-[#0F1623] border border-slate-200/80 dark:border-slate-800/80 rounded-2xl overflow-hidden lg:h-[calc(100vh-6.75rem)] transition-colors"
    >
      <div className="p-4 border-b border-slate-100 dark:border-slate-800/80 space-y-3">
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <Sparkles className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <h2 className="text-sm font-display font-semibold text-slate-900 dark:text-slate-100 truncate">
                Wybory AI · Finanse
              </h2>
            </div>
            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              aria-label="Odśwież wybory AI"
              title="Odśwież wybory AI"
              className="w-8 h-8 inline-flex items-center justify-center text-slate-600 dark:text-slate-300 border border-slate-200/80 dark:border-slate-700/80 bg-[#F7F9FC] dark:bg-[#0B101B] rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white disabled:opacity-40 transition-colors shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <div className="flex items-center gap-1 p-1 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800 rounded-xl">
            <button
              type="button"
              onClick={() => setMode('ai')}
              className={`flex-1 px-2.5 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
                mode === 'ai'
                  ? 'bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              Wybory AI
            </button>
            <button
              type="button"
              onClick={() => setMode('manual')}
              className={`flex-1 px-2.5 py-1.5 text-xs font-medium rounded-lg transition-colors whitespace-nowrap ${
                mode === 'manual'
                  ? 'bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              Własny tekst
            </button>
          </div>
        </div>

        {mode === 'ai' && (
          <div className="space-y-2">
            <form onSubmit={handleSearchSubmit} className="flex gap-1.5">
              <div className="relative flex-1 min-w-0">
                <Search className="w-3.5 h-3.5 text-slate-400 dark:text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filtruj lub szukaj tematu..."
                  className="w-full pl-8 pr-2.5 py-1.5 text-xs bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-700/80 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-600"
                />
              </div>
              <button
                type="submit"
                disabled={searching || !searchQuery.trim()}
                title="Szukaj w kanałach RSS"
                className="px-3 py-1.5 text-xs font-semibold bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-950 rounded-lg hover:bg-slate-800 dark:hover:bg-white disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
              >
                {searching ? 'Szukam...' : 'Szukaj'}
              </button>
            </form>

            <div className="flex items-center gap-1 p-1 bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/70 dark:border-slate-800 rounded-lg">
              {(
                [
                  { id: 'actionable', label: `Oferta i Kalk. (${actionableCount})` },
                  { id: 'all', label: `Wszystkie (${items.length})` },
                  { id: 'neutral', label: `Neutralne (${neutralCount})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setReadinessFilter(tab.id)}
                  className={`flex-1 px-2 py-1 text-[10px] font-semibold rounded-md transition-colors whitespace-nowrap ${
                    readinessFilter === tab.id
                      ? 'bg-white dark:bg-[#0F1623] text-slate-900 dark:text-slate-100 shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {isSearchResults ? (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  onResetToAiChoices();
                }}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300"
              >
                <ArrowLeft className="w-3 h-3" />
                Wróć do automatycznych wyborów AI
              </button>
            ) : (
              <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
                Kolejność według spójnego wyniku gotowości pod shorta i dopasowania do RF24
              </p>
            )}

            {failoverNotice && (
              <div className="p-2 rounded-lg bg-amber-50 dark:bg-amber-950/50 border border-amber-200 dark:border-amber-800/70 text-[11px] text-amber-950 dark:text-amber-200 space-y-0.5">
                <div className="flex items-center gap-1 font-semibold">
                  <KeyRound className="w-3 h-3 shrink-0 text-amber-700 dark:text-amber-400" />
                  <span>Przełączono na {failoverNotice.activeKeyLabel}</span>
                </div>
                <p className="text-amber-900/90 dark:text-amber-200/90 leading-snug">
                  Kontynuowano: {failoverNotice.contextSummary}
                </p>
              </div>
            )}

            {fallbackNotice && (
              <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 text-[11px] text-slate-700 dark:text-slate-300 leading-snug flex items-start justify-between gap-2">
                <span>{fallbackNotice}</span>
                <button
                  type="button"
                  onClick={onRefresh}
                  disabled={loading}
                  className="text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300 font-semibold whitespace-nowrap shrink-0 disabled:opacity-40"
                >
                  Odśwież AI
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {mode === 'manual' ? (
        <form onSubmit={handleManualSubmit} className="p-4 space-y-3 overflow-y-auto">
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Tytuł lub temat newsa
            </label>
            <input
              type="text"
              required
              value={manualTitle}
              onChange={(e) => setManualTitle(e.target.value)}
              placeholder="np. NBP utrzymuje stopy procentowe na poziomie 5,75%"
              className="w-full px-3 py-2 text-xs bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-700/80 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-600"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Link do artykułu (opcjonalnie)
            </label>
            <input
              type="url"
              value={manualUrl}
              onChange={(e) => setManualUrl(e.target.value)}
              placeholder="https://www.bankier.pl/wiadomosc/..."
              className="w-full px-3 py-2 text-xs bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-700/80 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-600"
            />
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 dark:text-slate-300 mb-1">
              Treść newsa lub kluczowe dane liczbowe
            </label>
            <textarea
              required
              rows={8}
              value={manualText}
              onChange={(e) => setManualText(e.target.value)}
              placeholder="Wklej akapity z artykułu, stawki procentowe, kwoty w PLN..."
              className="w-full px-3 py-2 text-xs bg-[#F7F9FC] dark:bg-[#0B101B] border border-slate-200/80 dark:border-slate-700/80 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-600 resize-y"
            />
          </div>
          <button
            type="submit"
            className="w-full flex items-center justify-center gap-2 py-2.5 px-4 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg transition-colors whitespace-nowrap"
          >
            <FileText className="w-3.5 h-3.5" />
            Załaduj artykuł do studia
          </button>
        </form>
      ) : (
        <div className="flex-1 overflow-y-auto divide-y divide-slate-100 dark:divide-slate-800">
          {loading && items.length === 0 ? (
            <div className="p-4 space-y-3">
              {Array.from({ length: 5 }).map((_, i) => (
                <div key={i} className="space-y-2 py-2 animate-pulse">
                  <div className="h-3 bg-slate-200 dark:bg-slate-800 rounded w-1/3" />
                  <div className="h-4 bg-slate-200 dark:bg-slate-800 rounded w-full" />
                  <div className="h-3 bg-slate-100 dark:bg-slate-800/60 rounded w-5/6" />
                </div>
              ))}
            </div>
          ) : error ? (
            <div className="p-4 space-y-2.5">
              <p className="text-xs font-medium text-red-700 dark:text-red-400">{error}</p>
              {errorContext && (
                <p className="text-[11px] text-slate-700 dark:text-slate-300 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg p-2 leading-snug">
                  <strong>Zachowany kontekst pracy:</strong> {errorContext}
                </p>
              )}
              <button
                type="button"
                onClick={onRefresh}
                className="px-3 py-1.5 text-xs font-medium bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 rounded-lg hover:bg-slate-800 dark:hover:bg-white transition-colors"
              >
                {errorContext ? 'Kontynuuj z zachowanym kontekstem' : 'Spróbuj ponownie'}
              </button>
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="p-6 text-center space-y-2">
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {items.length > 0 && readinessFilter === 'actionable' && !searchQuery.trim()
                  ? 'Brak newsów gotowych pod ofertę lub kalkulator. Zmień filtr na „Wszystkie” albo odśwież RSS.'
                  : 'Brak wiadomości pasujących do filtra.'}
              </p>
              {items.length > 0 && readinessFilter === 'actionable' && !searchQuery.trim() ? (
                <button
                  type="button"
                  onClick={() => setReadinessFilter('all')}
                  className="px-3 py-1.5 text-xs font-medium text-slate-700 dark:text-slate-200 bg-slate-100 dark:bg-slate-800 rounded-lg hover:bg-slate-200 dark:hover:bg-slate-700 transition-colors"
                >
                  Pokaż wszystkie ({items.length})
                </button>
              ) : searchQuery.trim() ? (
                <button
                  type="button"
                  onClick={() => onSearchBankier(searchQuery.trim())}
                  className="px-3 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/60 rounded-lg hover:bg-emerald-100 dark:hover:bg-emerald-950 transition-colors"
                >
                  Szukaj „{searchQuery.trim()}” w RSS
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onRefresh}
                  className="px-3 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/60 rounded-lg hover:bg-emerald-100 dark:hover:bg-emerald-950 transition-colors"
                >
                  Odśwież newsy
                </button>
              )}
            </div>
          ) : (
            filteredItems.map((item) => {
              const isSelected = item.id === selectedId;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    onSelectItem(item);
                    if (typeof window !== 'undefined') {
                      if (window.innerWidth >= 1024) {
                        document
                          .getElementById('generator-panel')
                          ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                      } else {
                        window.scrollTo({ top: 0, behavior: 'smooth' });
                      }
                    }
                  }}
                  className={`w-full text-left px-4 py-3.5 transition-colors block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 ${
                    isSelected
                      ? 'bg-emerald-500/[0.06] dark:bg-emerald-500/[0.10] ring-1 ring-inset ring-emerald-600/35 dark:ring-emerald-500/40'
                      : 'hover:bg-[#F7F9FC] dark:hover:bg-[#0B101B]/70'
                  }`}
                >
                  {(() => {
                    const readiness = getReadinessStatus(item);
                    const statusLabel =
                      readiness === 'ready_offer'
                        ? 'Gotowy pod ofertę'
                        : readiness === 'ready_calculator'
                        ? 'Kalkulator'
                        : 'Neutralny';
                    const statusTone =
                      readiness === 'ready_offer'
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : readiness === 'ready_calculator'
                        ? 'text-sky-700 dark:text-sky-400'
                        : 'text-slate-500 dark:text-slate-400';
                    const unifiedScore =
                      typeof item.finalNewsScore === 'number'
                        ? Math.round(item.finalNewsScore)
                        : typeof item.offerFit?.score === 'number'
                        ? Math.round(item.offerFit.score)
                        : null;
                    return (
                      <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400 mb-1.5 tabular-nums">
                        <span className={`truncate flex items-center gap-1 font-semibold ${statusTone}`}>
                          <span>{statusLabel}</span>
                          {unifiedScore !== null && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>{unifiedScore} pkt</span>
                            </>
                          )}
                          <span aria-hidden="true">·</span>
                          <span className="text-slate-500 dark:text-slate-400 font-normal">
                            {item.publisherName || 'Bankier.pl'} · {formatPublishedAt(item.publishedAt)}
                          </span>
                        </span>
                        {item.link && (
                          <a
                            href={item.link}
                            target="_blank"
                            rel="noreferrer"
                            onClick={(e) => e.stopPropagation()}
                            aria-label="Otwórz artykuł źródłowy"
                            className="text-slate-400 dark:text-slate-500 hover:text-slate-700 dark:hover:text-slate-200 shrink-0 p-0.5"
                          >
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                      </div>
                    );
                  })()}
                  <h3
                    className={`text-[13px] font-semibold leading-snug line-clamp-2 ${
                      isSelected
                        ? 'text-slate-950 dark:text-white'
                        : 'text-slate-900 dark:text-slate-100'
                    }`}
                  >
                    {item.title}
                  </h3>
                  {item.viralReason && (
                    <p className="text-[11px] text-slate-600 dark:text-slate-300 mt-1.5 font-medium line-clamp-2 leading-snug">
                      {item.viralReason}
                    </p>
                  )}
                  {item.offerFit && (() => {
                    const labelText = item.offerFit.displayLabel || item.offerFit.offerTitle;
                    let canonicalPath = '';
                    if (item.offerFit.canonicalUrl) {
                      try {
                        const parsed = new URL(item.offerFit.canonicalUrl);
                        if (parsed.pathname && parsed.pathname !== '/') {
                          canonicalPath = parsed.pathname;
                        }
                      } catch {
                        // ignore invalid URL
                      }
                    }
                    if (!labelText && !canonicalPath) return null;
                    const readiness = getReadinessStatus(item);
                    const toneClass =
                      readiness === 'ready_offer'
                        ? 'text-emerald-700 dark:text-emerald-400'
                        : readiness === 'ready_calculator'
                        ? 'text-sky-700 dark:text-sky-400'
                        : 'text-slate-500 dark:text-slate-400';
                    return (
                      <p
                        className={`text-[11px] mt-1 font-medium line-clamp-1 leading-snug ${toneClass}`}
                      >
                        {labelText || ''}
                        {labelText && canonicalPath ? ' · ' : ''}
                        {canonicalPath}
                      </p>
                    );
                  })()}
                  {item.resolvedFromAlternativeSource && (
                    <p className="text-[11px] text-sky-700 dark:text-sky-400 mt-1 font-medium line-clamp-1">
                      Źródło zastępcze: {item.resolvedFromAlternativeSource.fallbackPublisher}
                    </p>
                  )}
                  <p className="text-xs text-slate-500 dark:text-slate-400 line-clamp-2 mt-1 leading-relaxed">
                    {item.summary
                      ? item.summary
                      : item.contentStatus === 'title-only'
                      ? 'Tylko nagłówek — po kliknięciu wkleisz 2–3 zdania lub liczby'
                      : 'Kliknij temat, aby automatycznie pobrać lead i liczby z artykułu.'}
                  </p>
                  {item.articleFacts && item.articleFacts.length > 0 && (
                    <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400 mt-1.5 line-clamp-1 tabular-nums">
                      <span className="text-emerald-700 dark:text-emerald-400 font-semibold">
                        {item.articleFacts.length}{' '}
                        {item.articleFacts.length === 1
                          ? 'liczba ze źródła'
                          : item.articleFacts.length < 5
                          ? 'liczby ze źródła'
                          : 'liczb ze źródła'}
                      </span>
                      {' · '}
                      {item.articleFacts[0]}
                    </p>
                  )}
                </button>
              );
            })
          )}
        </div>
      )}
    </aside>
  );
}
