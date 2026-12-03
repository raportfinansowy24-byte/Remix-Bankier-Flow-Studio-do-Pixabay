import { useState } from 'react';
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
}: NewsSidebarProps) {
  const [mode, setMode] = useState<'ai' | 'manual'>('ai');
  const [searchQuery, setSearchQuery] = useState('');
  const [manualTitle, setManualTitle] = useState('');
  const [manualText, setManualText] = useState('');
  const [manualUrl, setManualUrl] = useState('');

  const filteredItems = searchQuery.trim()
    ? items.filter(
        (i) =>
          i.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
          i.summary.toLowerCase().includes(searchQuery.toLowerCase()) ||
          (i.viralReason && i.viralReason.toLowerCase().includes(searchQuery.toLowerCase())),
      )
    : items;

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
      className="flex flex-col bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden lg:h-[calc(100vh-7.5rem)] transition-colors"
    >
      <div className="p-4 border-b border-slate-200 dark:border-slate-800 space-y-3">
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 min-w-0">
              <Sparkles className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
              <h2 className="text-sm font-semibold text-slate-900 dark:text-slate-100 truncate">
                Wybory AI · Bankier.pl
              </h2>
            </div>
            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              aria-label="Odśwież wybory AI z Bankier.pl"
              title="Odśwież wybory AI"
              className="p-1.5 text-slate-600 dark:text-slate-300 border border-slate-200 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white disabled:opacity-40 transition-colors shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>

          <div className="flex items-center gap-1 p-0.5 bg-slate-100 dark:bg-slate-800 rounded-lg">
            <button
              type="button"
              onClick={() => setMode('ai')}
              className={`flex-1 px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                mode === 'ai'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
              }`}
            >
              Wybory AI
            </button>
            <button
              type="button"
              onClick={() => setMode('manual')}
              className={`flex-1 px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap ${
                mode === 'manual'
                  ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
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
                  className="w-full pl-8 pr-2.5 py-1.5 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-600"
                />
              </div>
              <button
                type="submit"
                disabled={searching || !searchQuery.trim()}
                title="Wyszukaj przez Google Search Grounding"
                className="px-2.5 py-1.5 text-xs font-medium bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 rounded-lg hover:bg-slate-800 dark:hover:bg-white disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
              >
                {searching ? 'Szukam...' : 'Szukaj'}
              </button>
            </form>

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
                Top tematy dobrane automatycznie pod Viral Shorts Strategy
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
              className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-600"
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
              className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-600"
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
              placeholder="Wklej akapity z artykułu Bankier.pl, stawki procentowe, kwoty w PLN..."
              className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-600 resize-y"
            />
          </div>
          <button
            type="submit"
            className="w-full flex items-center justify-center gap-2 py-2 px-4 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg transition-colors whitespace-nowrap"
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
                Brak wiadomości pasujących do filtra.
              </p>
              {searchQuery.trim() ? (
                <button
                  type="button"
                  onClick={() => onSearchBankier(searchQuery.trim())}
                  className="px-3 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/60 rounded-lg hover:bg-emerald-100 dark:hover:bg-emerald-950 transition-colors"
                >
                  Szukaj „{searchQuery.trim()}” w Bankier.pl
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onRefresh}
                  className="px-3 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/60 rounded-lg hover:bg-emerald-100 dark:hover:bg-emerald-950 transition-colors"
                >
                  Odśwież wybory AI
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
                      const genPanel = document.getElementById('generator-panel');
                      if (genPanel) {
                        genPanel.scrollIntoView({ behavior: 'smooth', block: 'start' });
                      }
                    }
                  }}
                  className={`w-full text-left p-3.5 transition-colors block focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-600 ${
                    isSelected
                      ? 'bg-emerald-50/80 dark:bg-emerald-950/40 border-l-4 border-emerald-600 dark:border-emerald-500'
                      : 'hover:bg-slate-50 dark:hover:bg-slate-800/60'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400 mb-1 tabular-nums">
                    {typeof item.viralScore === 'number' ? (
                      <span className="truncate flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400">
                        <Sparkles className="w-3 h-3 shrink-0" />
                        Viral Score: {item.viralScore}/100
                        <span aria-hidden="true"> · </span>
                        {formatPublishedAt(item.publishedAt)}
                      </span>
                    ) : (
                      <span className="truncate">
                        Bankier.pl · {formatPublishedAt(item.publishedAt)}
                      </span>
                    )}
                    {item.link && (
                      <a
                        href={item.link}
                        target="_blank"
                        rel="noreferrer"
                        onClick={(e) => e.stopPropagation()}
                        aria-label="Otwórz źródło na Bankier.pl"
                        className="text-slate-400 dark:text-slate-500 hover:text-slate-700 dark:hover:text-slate-200 shrink-0"
                      >
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                  </div>
                  <h3
                    className={`text-xs font-semibold leading-snug line-clamp-2 ${
                      isSelected
                        ? 'text-emerald-950 dark:text-emerald-100'
                        : 'text-slate-900 dark:text-slate-100'
                    }`}
                  >
                    {item.title}
                  </h3>
                  {item.viralReason && (
                    <p className="text-[11px] text-emerald-800 dark:text-emerald-300 bg-emerald-50/70 dark:bg-emerald-950/60 rounded px-1.5 py-0.5 mt-1 font-medium line-clamp-2 leading-snug">
                      Wybór AI: {item.viralReason}
                    </p>
                  )}
                  <p className="text-xs text-slate-500 dark:text-slate-400 line-clamp-2 mt-1 leading-relaxed">
                    {item.summary}
                  </p>
                </button>
              );
            })
          )}
        </div>
      )}
    </aside>
  );
}
