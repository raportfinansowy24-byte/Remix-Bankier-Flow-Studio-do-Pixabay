import { Suspense, useEffect, useMemo, useState } from 'react';
import {
  Award,
  Check,
  ExternalLink,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  type NewsItem,
  type OfferCatalogState,
  type OfferCategory,
  type SavedScriptEntry,
} from '../types.ts';
import {
  type CatalogNewsTypeFilter,
  evaluateOfferCatalogForNewsType,
  inferNewsTypeFromContext,
  NEWS_TYPE_OPTIONS,
} from '../utils/offerBestMatch.ts';
import { lazyWithRetry } from '../utils/lazyWithRetry.ts';

const OfferCtrChart = lazyWithRetry(() =>
  import('./OfferCtrChart.tsx').then(({ OfferCtrChart: Chart }) => ({ default: Chart })),
);

interface OfferCatalogModalProps {
  open: boolean;
  onClose: () => void;
  catalog: OfferCatalogState | null;
  activeNews: NewsItem | null;
  scriptHistory: SavedScriptEntry[];
  lockedOfferId: string;
  onSelectOfferForGenerator: (offerId: string) => void;
  syncing: boolean;
  syncError?: string | null;
  onSyncNow: () => void;
  onToggleOffer: (id: string) => void;
  onAddCustomOffer: (payload: {
    title: string;
    category: OfferCategory;
    targetUrl: string;
    keyBenefit: string;
  }) => Promise<void>;
  onDeleteCustomOffer: (id: string) => void;
  onTrackAffiliateEvent?: (
    offerId: string,
    eventType: 'click' | 'impression',
    targetUrl?: string,
  ) => void;
}

const OFFER_CATEGORY_OPTIONS: Array<{ value: OfferCategory; label: string }> = [
  { value: 'kredyt-gotowkowy', label: 'Kredyt gotówkowy' },
  { value: 'kredyt-hipoteczny', label: 'Kredyt hipoteczny' },
  { value: 'kredyt-konsolidacyjny', label: 'Kredyt konsolidacyjny' },
  { value: 'konto-osobiste', label: 'Konta osobiste z premią' },
  { value: 'lokata-oszczednosci', label: 'Lokaty i konta oszczędnościowe' },
  { value: 'konto-firmowe', label: 'Konta i finansowanie firmowe' },
  { value: 'karta-kredytowa', label: 'Karty kredytowe' },
  { value: 'pozyczka-pozabankowa', label: 'Pożyczki pozabankowe' },
  { value: 'ubezpieczenia', label: 'Ubezpieczenia OC/AC i majątkowe' },
  { value: 'pozostale', label: 'Pozostałe usługi finansowe i BIK' },
];

export function OfferCatalogModal({
  open,
  onClose,
  catalog,
  activeNews,
  scriptHistory,
  lockedOfferId,
  onSelectOfferForGenerator,
  syncing,
  syncError,
  onSyncNow,
  onToggleOffer,
  onAddCustomOffer,
  onDeleteCustomOffer,
  onTrackAffiliateEvent,
}: OfferCatalogModalProps) {
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState<OfferCategory>('kredyt-gotowkowy');
  const [targetUrl, setTargetUrl] = useState('https://toomasz-money.oferty-kredytowe.pl/');
  const [keyBenefit, setKeyBenefit] = useState('');
  const [saving, setSaving] = useState(false);
  const [showAddForm, setShowAddForm] = useState(false);

  const [newsTypeFilter, setNewsTypeFilter] = useState<CatalogNewsTypeFilter>(() =>
    inferNewsTypeFromContext(activeNews),
  );
  const [viewFilter, setViewFilter] = useState<'all' | 'best_match' | 'new_only'>('all');
  const [searchQuery, setSearchQuery] = useState('');

  useEffect(() => {
    if (open) {
      setNewsTypeFilter(inferNewsTypeFromContext(activeNews));
    }
  }, [open, activeNews?.id]);

  const allOffers = catalog?.offers ?? [];

  const { evaluations, bestMatchIds, activeBenchmark } = useMemo(
    () =>
      evaluateOfferCatalogForNewsType(
        allOffers,
        newsTypeFilter,
        scriptHistory,
      ),
    [allOffers, newsTypeFilter, scriptHistory],
  );

  const activeNewsTypeOption =
    NEWS_TYPE_OPTIONS.find((opt) => opt.id === newsTypeFilter) ??
    NEWS_TYPE_OPTIONS[0];

  const inferredNewsType = useMemo(
    () => inferNewsTypeFromContext(activeNews),
    [activeNews],
  );

  const newAndPromotedOffers = useMemo(
    () => allOffers.filter((offer) => offer.isNew || offer.isPromoted),
    [allOffers],
  );

  const filteredAndSortedOffers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();

    return allOffers
      .filter((offer) => {
        if (viewFilter === 'new_only') {
          if (!offer.isNew && !offer.isPromoted) return false;
        } else if (newsTypeFilter !== 'all' && offer.category !== newsTypeFilter) {
          return false;
        }
        if (viewFilter === 'best_match' && !bestMatchIds.has(offer.id)) {
          return false;
        }
        if (q) {
          const hay = `${offer.title} ${offer.categoryLabel} ${offer.keyBenefit}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (viewFilter === 'new_only') {
          const newDiff = Number(Boolean(b.isNew)) - Number(Boolean(a.isNew));
          if (newDiff !== 0) return newDiff;
        }
        const evalA = evaluations.get(a.id);
        const evalB = evaluations.get(b.id);
        const bestDiff = Number(evalB?.isBestMatch ?? false) - Number(evalA?.isBestMatch ?? false);
        if (bestDiff !== 0) return bestDiff;
        const scoreDiff = (evalB?.conversionScore ?? 0) - (evalA?.conversionScore ?? 0);
        if (scoreDiff !== 0) return scoreDiff;
        return a.title.localeCompare(b.title, 'pl');
      });
  }, [allOffers, newsTypeFilter, viewFilter, searchQuery, bestMatchIds, evaluations]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    setSaving(true);
    try {
      await onAddCustomOffer({
        title: title.trim(),
        category,
        targetUrl: targetUrl.trim(),
        keyBenefit: keyBenefit.trim(),
      });
      setTitle('');
      setKeyBenefit('');
      setShowAddForm(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Katalog ofert z toomasz-money.oferty-kredytowe.pl"
      className="fixed inset-0 z-50 bg-slate-950/60 dark:bg-slate-950/80 flex items-center justify-center p-4"
    >
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden">
        <div className="px-6 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between gap-4">
          <div className="min-w-0">
            <h2 className="text-base font-display font-bold text-slate-900 dark:text-slate-100">
              Katalog ofert partnerskich (toomasz-money.oferty-kredytowe.pl)
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums truncate">
              {catalog?.syncMessage || 'Cykliczna synchronizacja co 6h'}
              {catalog?.lastSyncedAt && (
                <>
                  <span aria-hidden="true"> · </span>
                  Ostatnia: {new Date(catalog.lastSyncedAt).toLocaleTimeString('pl-PL')}
                </>
              )}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowAddForm((prev) => !prev)}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-700 transition-colors whitespace-nowrap shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              {showAddForm ? 'Ukryj formularz' : 'Dodaj ofertę'}
            </button>
            <button
              type="button"
              onClick={onSyncNow}
              disabled={syncing}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 rounded-lg hover:bg-slate-800 dark:hover:bg-slate-200 disabled:opacity-40 transition-colors whitespace-nowrap shrink-0"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
              {syncing ? 'Synchronizuję...' : 'Synchronizuj teraz'}
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Zamknij katalog ofert"
              className="p-1.5 text-slate-500 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Filter & News-Type Best Match Toolbar */}
        <div className="px-6 py-3 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/60 space-y-2.5">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex-1 min-w-[230px]">
              <label htmlFor="catalog-news-type" className="sr-only">
                Typ newsa do oceny Best Match
              </label>
              <select
                id="catalog-news-type"
                value={newsTypeFilter}
                onChange={(e) =>
                  setNewsTypeFilter(e.target.value as CatalogNewsTypeFilter)
                }
                className="w-full px-3 py-1.5 text-xs font-medium bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-600 dark:focus:border-emerald-500"
              >
                {NEWS_TYPE_OPTIONS.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    Typ newsa: {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="relative flex-1 min-w-[200px] max-w-xs">
              <Search className="w-3.5 h-3.5 text-slate-400 dark:text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Szukaj banku lub oferty..."
                className="w-full pl-8 pr-3 py-1.5 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-600 dark:focus:border-emerald-500"
              />
            </div>

            <div className="flex items-center gap-1 p-0.5 bg-slate-200/70 dark:bg-slate-800 rounded-lg shrink-0">
              <button
                type="button"
                onClick={() => setViewFilter('all')}
                className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  viewFilter === 'all'
                    ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-slate-100 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                Wszystkie ({newsTypeFilter === 'all' ? allOffers.length : allOffers.filter((o) => o.category === newsTypeFilter).length})
              </button>
              <button
                type="button"
                onClick={() => setViewFilter('best_match')}
                className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-1 ${
                  viewFilter === 'best_match'
                    ? 'bg-white dark:bg-slate-900 text-emerald-800 dark:text-emerald-300 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                <Award className="w-3 h-3 text-emerald-700 dark:text-emerald-400" />
                Best Match ({bestMatchIds.size})
              </button>
              <button
                type="button"
                onClick={() => setViewFilter('new_only')}
                className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 ${
                  viewFilter === 'new_only'
                    ? 'bg-white dark:bg-slate-900 text-amber-700 dark:text-amber-300 shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100'
                }`}
              >
                Nowości ({newAndPromotedOffers.length})
              </button>
            </div>

            {newsTypeFilter !== 'all' && viewFilter !== 'new_only' && (
              <button
                type="button"
                onClick={() => setNewsTypeFilter('all')}
                className="text-xs font-medium text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white underline underline-offset-2 whitespace-nowrap shrink-0"
              >
                Pokaż wszystkie ({allOffers.length})
              </button>
            )}

            {activeNews && newsTypeFilter !== inferredNewsType && (
              <button
                type="button"
                onClick={() => setNewsTypeFilter(inferredNewsType)}
                className="text-xs font-medium text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300 whitespace-nowrap shrink-0"
              >
                Dopasuj do aktywnego newsa
              </button>
            )}
          </div>

          {syncError && (
            <div className="px-3 py-2 rounded-lg bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 text-xs text-red-700 dark:text-red-300">
              {syncError}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 dark:text-slate-400 tabular-nums">
            <div className="flex flex-wrap items-center gap-2 min-w-0">
              <span className="font-semibold text-slate-800 dark:text-slate-200">
                {activeNewsTypeOption.conversionFocus}
              </span>
              {activeBenchmark?.avgRrsoPercent !== undefined &&
                activeBenchmark.bestRrsoPercent !== undefined && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono text-[11px] text-slate-700 dark:text-slate-300">
                      {activeBenchmark.category === 'lokata-oszczednosci'
                        ? `Najlepsze oprocentowanie: ${String(activeBenchmark.bestRrsoPercent).replace('.', ',')}% (śr. ${String(activeBenchmark.avgRrsoPercent).replace('.', ',')}%)`
                        : `Najniższe RRSO: ${String(activeBenchmark.bestRrsoPercent).replace('.', ',')}% (śr. ${String(activeBenchmark.avgRrsoPercent).replace('.', ',')}%)`}
                    </span>
                  </>
                )}
              {activeBenchmark?.bestBonusPln !== undefined &&
                activeBenchmark.avgBonusPln !== undefined && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-mono text-[11px] text-slate-700 dark:text-slate-300">
                      Najwyższa premia: {activeBenchmark.bestBonusPln} zł (śr. {activeBenchmark.avgBonusPln} zł)
                    </span>
                  </>
                )}
            </div>
            {activeNews && (
              <span className="text-[11px] text-slate-500 dark:text-slate-400 truncate max-w-md">
                Kontekst: {activeNews.title}
              </span>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {showAddForm && (
            <form
              onSubmit={handleSubmit}
              className="border border-slate-200 dark:border-slate-800 rounded-xl p-4 bg-slate-50 dark:bg-slate-950/60 space-y-3"
            >
              <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                Dodaj konkretną ofertę lub link z panelu partnerskiego
              </h3>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="Nazwa oferty (np. Kredyt Gotówkowy 9,9% RRSO)"
                  className="px-3 py-2 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-600 dark:focus:border-emerald-500"
                />
                <select
                  value={category}
                  onChange={(e) => setCategory(e.target.value as OfferCategory)}
                  className="px-3 py-2 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 focus:outline-none focus:border-emerald-600 dark:focus:border-emerald-500"
                >
                  {OFFER_CATEGORY_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
                <input
                  type="url"
                  value={targetUrl}
                  onChange={(e) => setTargetUrl(e.target.value)}
                  placeholder="https://tmlead.pl/redirect/..."
                  className="px-3 py-2 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-600 dark:focus:border-emerald-500"
                />
                <input
                  type="text"
                  value={keyBenefit}
                  onChange={(e) => setKeyBenefit(e.target.value)}
                  placeholder="Kluczowa korzyść (np. Premia 600 zł lub 0% prowizji)"
                  className="px-3 py-2 text-xs bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:border-emerald-600 dark:focus:border-emerald-500"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowAddForm(false)}
                  className="px-3 py-2 text-xs font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 rounded-lg"
                >
                  Anuluj
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg transition-colors whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  {saving ? 'Zapisywanie...' : 'Dodaj do katalogu dopasowań'}
                </button>
              </div>
            </form>
          )}

          {filteredAndSortedOffers.length === 0 ? (
            <div className="border border-slate-200 dark:border-slate-800 rounded-xl p-8 text-center space-y-2">
              <p className="text-sm font-semibold text-slate-900 dark:text-slate-100">
                Brak ofert pasujących do wybranego filtra
              </p>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Zmień frazę wyszukiwania lub przełącz filtr na wszystkie oferty kategorii.
              </p>
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setViewFilter('all');
                  setNewsTypeFilter('all');
                }}
                className="mt-2 px-3 py-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300"
              >
                Resetuj filtry
              </button>
            </div>
          ) : (
            <>
              <Suspense
                fallback={
                  <div className="border border-slate-200 dark:border-slate-800 rounded-xl p-4 text-xs text-slate-500 dark:text-slate-400">
                    Ładowanie wykresu skuteczności ofert…
                  </div>
                }
              >
                <OfferCtrChart
                  offers={filteredAndSortedOffers}
                  evaluations={evaluations}
                  lockedOfferId={lockedOfferId}
                  onSelectOffer={onSelectOfferForGenerator}
                />
              </Suspense>

              <div className="md:hidden space-y-3">
                {filteredAndSortedOffers.map((offer) => {
                  const evaluation = evaluations.get(offer.id);
                  const isBestMatch = Boolean(evaluation?.isBestMatch);
                  const isLocked = lockedOfferId === offer.id;

                  return (
                    <div
                      key={offer.id}
                      onClick={() => {
                        if (offer.enabled) {
                          onSelectOfferForGenerator(offer.id);
                        }
                      }}
                      className={`border rounded-xl p-3.5 space-y-2.5 transition-colors ${
                        isLocked
                          ? 'border-emerald-600 dark:border-emerald-500 bg-emerald-50/70 dark:bg-emerald-950/40'
                          : isBestMatch
                          ? 'border-emerald-200 dark:border-emerald-800/80 bg-emerald-50/40 dark:bg-emerald-950/25'
                          : 'border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900'
                      } ${offer.enabled ? 'cursor-pointer' : 'opacity-70'}`}
                    >
                      <div className="flex items-start justify-between gap-2.5">
                        <div className="flex items-start gap-2.5 min-w-0">
                          {offer.logoUrl && (
                            <img
                              src={`/api/media/proxy?url=${encodeURIComponent(offer.logoUrl)}`}
                              alt={offer.title}
                              referrerPolicy="no-referrer"
                              className="w-8 h-8 rounded object-contain bg-white dark:bg-slate-100 border border-slate-200 dark:border-slate-700 p-0.5 shrink-0"
                            />
                          )}
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                              <span className="text-slate-500 dark:text-slate-400">
                                {offer.categoryLabel}
                              </span>
                              {isBestMatch && (
                                <span className="inline-flex items-center gap-1 font-bold text-emerald-700 dark:text-emerald-400">
                                  · <Award className="w-3 h-3" /> Best Match
                                </span>
                              )}
                              {offer.isNew && (
                                <span className="font-bold uppercase tracking-wide text-amber-700 dark:text-amber-400">
                                  · Nowość
                                </span>
                              )}
                              {!offer.isNew && offer.isPromoted && (
                                <span className="font-semibold uppercase tracking-wide text-emerald-700 dark:text-emerald-400">
                                  · Promowana
                                </span>
                              )}
                            </div>
                            <div className="text-xs font-semibold text-slate-900 dark:text-slate-100 mt-0.5 leading-snug">
                              {offer.title}
                            </div>
                          </div>
                        </div>

                        <label
                          onClick={(e) => e.stopPropagation()}
                          className="flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400 shrink-0 cursor-pointer select-none"
                          title="Włącz lub wyłącz ofertę w puli automatycznego dopasowania"
                        >
                          <input
                            type="checkbox"
                            checked={offer.enabled}
                            onChange={() => onToggleOffer(offer.id)}
                            aria-label={`Włącz lub wyłącz ofertę ${offer.title}`}
                            className="rounded border-slate-300 dark:border-slate-600 dark:bg-slate-800 text-emerald-600 focus:ring-emerald-600"
                          />
                          <span>Aktywna</span>
                        </label>
                      </div>

                      {(offer.rrsoPercent !== undefined ||
                        evaluation?.effectiveBonusPln !== undefined ||
                        offer.affiliateMetrics) && (
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-mono tabular-nums text-slate-700 dark:text-slate-300">
                          {offer.rrsoPercent !== undefined && (
                            <span>
                              {offer.category === 'lokata-oszczednosci' ? 'Oproc.' : 'RRSO'}:{' '}
                              <strong>{String(offer.rrsoPercent).replace('.', ',')}%</strong>
                            </span>
                          )}
                          {evaluation?.effectiveBonusPln !== undefined && (
                            <span>
                              Premia:{' '}
                              <strong className="text-emerald-700 dark:text-emerald-400">
                                {evaluation.effectiveBonusPln.toLocaleString('pl-PL')} zł
                              </strong>
                            </span>
                          )}
                          {offer.affiliateMetrics && (
                            <span className="text-teal-700 dark:text-teal-400">
                              CTR: {offer.affiliateMetrics.ctrPercent.toFixed(2).replace('.', ',')}%
                            </span>
                          )}
                        </div>
                      )}

                      <p className="text-[11px] text-slate-500 dark:text-slate-400 line-clamp-2 leading-snug">
                        {offer.keyBenefit}
                      </p>

                      <div
                        onClick={(e) => e.stopPropagation()}
                        className="flex items-center justify-between gap-2 pt-1 border-t border-slate-100 dark:border-slate-800"
                      >
                        <div className="flex items-center gap-3">
                          <a
                            href={offer.targetUrl}
                            target="_blank"
                            rel="noreferrer"
                            onClick={() =>
                              onTrackAffiliateEvent?.(offer.id, 'click', offer.targetUrl)
                            }
                            className="text-xs font-medium text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300 inline-flex items-center gap-1"
                          >
                            Link
                            <ExternalLink className="w-3 h-3" />
                          </a>
                          {offer.sourceType === 'custom' && (
                            <button
                              type="button"
                              onClick={() => onDeleteCustomOffer(offer.id)}
                              aria-label={`Usuń ofertę ${offer.title}`}
                              className="text-slate-400 dark:text-slate-500 hover:text-red-600 dark:hover:text-red-400"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>

                        {offer.enabled ? (
                          <button
                            type="button"
                            onClick={() => onSelectOfferForGenerator(offer.id)}
                            className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-1.5 ${
                              isLocked
                                ? 'bg-emerald-700 text-white'
                                : 'bg-emerald-600 text-white hover:bg-emerald-700'
                            }`}
                          >
                            {isLocked ? (
                              <>
                                <Check className="w-3.5 h-3.5" />
                                Wybrana do skryptu
                              </>
                            ) : (
                              'Użyj w skrypcie'
                            )}
                          </button>
                        ) : (
                          <span className="text-[11px] text-slate-400 dark:text-slate-500">
                            Wyłączona w katalogu
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="hidden md:block border border-slate-200 dark:border-slate-800 rounded-xl overflow-x-auto">
                <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="bg-slate-50 dark:bg-slate-950/60 border-b border-slate-200 dark:border-slate-800 text-[11px] font-semibold text-slate-600 dark:text-slate-400">
                    <th className="py-2.5 px-3">Aktywna</th>
                    <th className="py-2.5 px-3">Oferta i wskazanie konwersji</th>
                    <th className="py-2.5 px-3">Kategoria</th>
                    <th className="py-2.5 px-3">Parametry (RRSO / Premia)</th>
                    <th className="py-2.5 px-3 text-right">Akcje</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
                  {filteredAndSortedOffers.map((offer) => {
                    const evaluation = evaluations.get(offer.id);
                    const isBestMatch = Boolean(evaluation?.isBestMatch);
                    const isLocked = lockedOfferId === offer.id;

                    return (
                      <tr
                        key={offer.id}
                        className={
                          isLocked
                            ? 'bg-emerald-50 dark:bg-emerald-950/45 transition-colors'
                            : isBestMatch
                            ? 'bg-emerald-50/60 dark:bg-emerald-950/35 hover:bg-emerald-50 dark:hover:bg-emerald-950/55 transition-colors'
                            : 'hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-colors'
                        }
                      >
                        <td className="py-3 px-3 align-top">
                          <input
                            type="checkbox"
                            checked={offer.enabled}
                            onChange={() => onToggleOffer(offer.id)}
                            aria-label={`Włącz lub wyłącz ofertę ${offer.title}`}
                            className="rounded border-slate-300 dark:border-slate-600 dark:bg-slate-800 text-emerald-600 focus:ring-emerald-600"
                          />
                        </td>
                        <td className="py-3 px-3 align-top">
                          <div className="flex items-start gap-2.5">
                            {offer.logoUrl && (
                              <img
                                src={`/api/media/proxy?url=${encodeURIComponent(offer.logoUrl)}`}
                                alt={offer.title}
                                referrerPolicy="no-referrer"
                                className="w-8 h-8 rounded object-contain bg-white dark:bg-slate-100 border border-slate-200 dark:border-slate-700 p-0.5 shrink-0"
                              />
                            )}
                            <div className="min-w-0">
                              {isBestMatch && (
                                <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-bold text-emerald-800 dark:text-emerald-300 mb-0.5">
                                  <Award className="w-3.5 h-3.5 text-emerald-700 dark:text-emerald-400 shrink-0" />
                                  <span>Best Match</span>
                                  <span aria-hidden="true" className="text-emerald-600 dark:text-emerald-500 font-normal">
                                    ·
                                  </span>
                                  <span className="font-medium text-emerald-700 dark:text-emerald-400">
                                    Optymalna konwersja dla: {offer.categoryLabel}
                                  </span>
                                </div>
                              )}
                              <div className="font-semibold text-slate-900 dark:text-slate-100 flex flex-wrap items-center gap-1.5">
                                {offer.enabled ? (
                                  <button
                                    type="button"
                                    onClick={() => onSelectOfferForGenerator(offer.id)}
                                    className="text-left hover:text-emerald-700 dark:hover:text-emerald-300 transition-colors"
                                  >
                                    {offer.title}
                                  </button>
                                ) : (
                                  <span>{offer.title}</span>
                                )}
                                {offer.isNew && (
                                  <span className="text-[10px] font-bold uppercase tracking-wide text-amber-700 dark:text-amber-400">
                                    · Nowość
                                  </span>
                                )}
                                {!offer.isNew && offer.isPromoted && (
                                  <span className="text-[10px] font-semibold uppercase tracking-wide text-emerald-700 dark:text-emerald-400">
                                    · Promowana
                                  </span>
                                )}
                              </div>
                              {(offer.rrsoPercent !== undefined ||
                                evaluation?.effectiveBonusPln !== undefined) && (
                                <div className="flex flex-wrap items-center gap-2 mt-1 text-[11px] font-mono tabular-nums text-slate-700 dark:text-slate-300">
                                  {offer.rrsoPercent !== undefined && (
                                    <span>
                                      {offer.category === 'lokata-oszczednosci'
                                        ? 'Oprocentowanie'
                                        : 'RRSO'}
                                      :{' '}
                                      <strong
                                        className={
                                          isBestMatch
                                            ? 'text-emerald-800 dark:text-emerald-300'
                                            : 'text-slate-900 dark:text-slate-100'
                                        }
                                      >
                                        {String(offer.rrsoPercent).replace('.', ',')}%
                                      </strong>
                                    </span>
                                  )}
                                  {offer.rrsoPercent !== undefined &&
                                    evaluation?.effectiveBonusPln !== undefined && (
                                      <span aria-hidden="true" className="text-slate-400 dark:text-slate-600">
                                        ·
                                      </span>
                                    )}
                                  {evaluation?.effectiveBonusPln !== undefined && (
                                    <span>
                                      Premia:{' '}
                                      <strong className="text-emerald-700 dark:text-emerald-400">
                                        {evaluation.effectiveBonusPln.toLocaleString('pl-PL')} zł
                                      </strong>
                                    </span>
                                  )}
                                </div>
                              )}
                              <div className="text-slate-500 dark:text-slate-400 mt-0.5 line-clamp-2">
                                {offer.keyBenefit}
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="py-3 px-3 align-top text-slate-700 dark:text-slate-300 whitespace-nowrap">
                          <div>{offer.categoryLabel}</div>
                          <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                            {offer.sourceType === 'live-product'
                              ? 'tmlead.pl'
                              : offer.sourceType === 'custom'
                              ? 'Własna oferta'
                              : 'Kategoria'}
                          </div>
                        </td>
                        <td className="py-3 px-3 align-top font-mono tabular-nums text-[11px]">
                          {evaluation && evaluation.reasons.length > 0 ? (
                            <div className="space-y-0.5">
                              <div
                                className={
                                  isBestMatch
                                    ? 'font-semibold text-emerald-800 dark:text-emerald-300'
                                    : 'text-slate-800 dark:text-slate-200'
                                }
                              >
                                {evaluation.reasons[0]}
                              </div>
                              {evaluation.reasons.slice(1, 3).map((reason) => (
                                <div key={reason} className="text-slate-500 dark:text-slate-400">
                                  {reason}
                                </div>
                              ))}
                            </div>
                          ) : (
                            <span className="text-slate-400 dark:text-slate-500">
                              {evaluation?.metricSummary || 'Warunki standardowe'}
                            </span>
                          )}
                          {offer.affiliateMetrics && (
                            <div className="text-[11px] font-mono tabular-nums text-teal-700 dark:text-teal-400 mt-1">
                              CTR: {offer.affiliateMetrics.ctrPercent.toFixed(2).replace('.', ',')}%
                              {offer.affiliateMetrics.clicks > 0
                                ? ` (${offer.affiliateMetrics.clicks} klik.)`
                                : ''}
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-3 align-top text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-2">
                            {offer.enabled && (
                              <button
                                type="button"
                                onClick={() => onSelectOfferForGenerator(offer.id)}
                                className={`px-2.5 py-1 text-[11px] font-semibold rounded-md transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-1 ${
                                  isLocked
                                    ? 'bg-emerald-700 text-white'
                                    : isBestMatch
                                    ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                                    : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-200 hover:bg-slate-200 dark:hover:bg-slate-700'
                                }`}
                              >
                                {isLocked ? (
                                  <>
                                    <Check className="w-3 h-3" />
                                    Wybrana
                                  </>
                                ) : (
                                  'Użyj w skrypcie'
                                )}
                              </button>
                            )}
                            <a
                              href={offer.targetUrl}
                              target="_blank"
                              rel="noreferrer"
                              onClick={() =>
                                onTrackAffiliateEvent?.(offer.id, 'click', offer.targetUrl)
                              }
                              className="text-emerald-700 dark:text-emerald-400 hover:text-emerald-800 dark:hover:text-emerald-300 inline-flex items-center gap-1"
                            >
                              Link
                              <ExternalLink className="w-3 h-3" />
                            </a>
                            {offer.sourceType === 'custom' && (
                              <button
                                type="button"
                                onClick={() => onDeleteCustomOffer(offer.id)}
                                aria-label={`Usuń ofertę ${offer.title}`}
                                className="text-slate-400 dark:text-slate-500 hover:text-red-600 dark:hover:text-red-400"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
