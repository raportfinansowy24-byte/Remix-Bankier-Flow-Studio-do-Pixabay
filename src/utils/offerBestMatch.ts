import {
  type AffiliateOffer,
  type NewsItem,
  type OfferCategory,
  type SavedScriptEntry,
} from '../types.ts';

export type CatalogNewsTypeFilter = 'all' | OfferCategory;

export interface NewsTypeOption {
  id: CatalogNewsTypeFilter;
  label: string;
  shortLabel: string;
  conversionFocus: string;
}

export const NEWS_TYPE_OPTIONS: ReadonlyArray<NewsTypeOption> = [
  {
    id: 'all',
    label: 'Wszystkie typy newsów (liderzy kategorii)',
    shortLabel: 'Wszystkie',
    conversionFocus: 'Najlepszy produkt w każdej kategorii (RRSO / premia)',
  },
  {
    id: 'kredyt-hipoteczny',
    label: 'Nieruchomości, RPP i stopy procentowe',
    shortLabel: 'Hipoteka / Stopy',
    conversionFocus: 'Klucz konwersji: najniższe RRSO + 0% prowizji',
  },
  {
    id: 'konto-osobiste',
    label: 'Bankowość osobista, ROR i opłaty',
    shortLabel: 'Konta ROR / Premie',
    conversionFocus: 'Klucz konwersji: najwyższa premia PLN + 0 zł za konto',
  },
  {
    id: 'lokata-oszczednosci',
    label: 'Inflacja, obligacje i oszczędności',
    shortLabel: 'Lokaty / Inflacja',
    conversionFocus: 'Klucz konwersji: najwyższe oprocentowanie %',
  },
  {
    id: 'kredyt-gotowkowy',
    label: 'Kredyty gotówkowe i budżet domowy',
    shortLabel: 'Kredyt gotówkowy',
    conversionFocus: 'Klucz konwersji: najniższe RRSO + szybka decyzja',
  },
  {
    id: 'kredyt-konsolidacyjny',
    label: 'Zadłużenie, BIK i konsolidacja rat',
    shortLabel: 'Konsolidacja',
    conversionFocus: 'Klucz konwersji: najniższe RRSO przy łączeniu rat',
  },
  {
    id: 'konto-firmowe',
    label: 'Firma, JDG, ZUS, VAT i KSeF',
    shortLabel: 'Firma / JDG',
    conversionFocus: 'Klucz konwersji: najwyższa premia firmowa B2B + 0 zł',
  },
  {
    id: 'karta-kredytowa',
    label: 'Karty płatnicze, zakupy i waluty',
    shortLabel: 'Karty / Cashback',
    conversionFocus: 'Klucz konwersji: premia / moneyback + okres bezodsetkowy',
  },
  {
    id: 'pozyczka-pozabankowa',
    label: 'Szybka gotówka i pożyczki online',
    shortLabel: 'Pożyczki online',
    conversionFocus: 'Klucz konwersji: najniższe RRSO / pierwsza pożyczka 0%',
  },
  {
    id: 'ubezpieczenia',
    label: 'Ubezpieczenia OC/AC, mieszkaniowe i na życie',
    shortLabel: 'Ubezpieczenia',
    conversionFocus: 'Klucz konwersji: niska składka OC/AC i ochrona przed szkodą',
  },
  {
    id: 'pozostale',
    label: 'BIK, płatności odroczone i pozostałe usługi',
    shortLabel: 'BIK / Pozostałe',
    conversionFocus: 'Klucz konwersji: ochrona PESEL/BIK, BNPL i oszczędność na rachunkach',
  },
];

export interface CategoryConversionBenchmark {
  category: OfferCategory;
  offerCount: number;
  avgRrsoPercent?: number;
  bestRrsoPercent?: number;
  avgBonusPln?: number;
  bestBonusPln?: number;
}

export interface OfferBestMatchEvaluation {
  offer: AffiliateOffer;
  isBestMatch: boolean;
  conversionScore: number;
  historicalUses: number;
  historicalExports: number;
  effectiveBonusPln?: number;
  reasons: string[];
  metricSummary: string;
}

export function inferNewsTypeFromContext(
  activeNews: NewsItem | null,
  fallbackCategory?: OfferCategory,
): CatalogNewsTypeFilter {
  if (!activeNews) {
    return fallbackCategory ?? 'all';
  }
  const combined = `${activeNews.title} ${activeNews.summary}`.toLowerCase();

  if (/hipote|mieszkan|nieruchomo|wibor|wiron|polstr|stopy procentowe|rpp|nbp|deweloper/i.test(combined)) {
    return 'kredyt-hipoteczny';
  }
  if (/konsolidac|refinans|dług|windykac|\bbik\b/i.test(combined)) {
    return 'kredyt-konsolidacyjny';
  }
  if (/firm|jdg|przedsiębiorc|\bzus\b|\bpit\b|\bcit\b|\bvat\b|ksef|spółk/i.test(combined)) {
    return 'konto-firmowe';
  }
  if (/inflac|lokat|oszczędno|depozyt|obligac|podatek belk|nowe środki/i.test(combined)) {
    return 'lokata-oszczednosci';
  }
  if (/karta kredyt|cashback|moneyback|walut|wakacje/i.test(combined)) {
    return 'karta-kredytowa';
  }
  if (/chwilówk|pozabank|szybka pożyczka/i.test(combined)) {
    return 'pozyczka-pozabankowa';
  }
  if (/ubezpiecz|polisa|\boc\b|\bac\b|składk|odszkodow|kierowc|ufg/i.test(combined)) {
    return 'ubezpieczenia';
  }
  if (/raport bik|zastrzeżeni.*pesel|wyłudzen|allegro pay|bnpl|płatności odroczone|abonament|wakacje/i.test(combined)) {
    return 'pozostale';
  }
  if (/kredyt gotówk|gotówkow|pożyczk|koszt kredytu/i.test(combined)) {
    return 'kredyt-gotowkowy';
  }
  if (/konto osobist|ror\b|blik|opłaty bankowe|premia/i.test(combined)) {
    return 'konto-osobiste';
  }
  if (activeNews.category === 'firma') return 'konto-firmowe';
  if (activeNews.category === 'waluty') return 'karta-kredytowa';

  return fallbackCategory ?? 'all';
}

function buildCategoryBenchmarks(
  offers: AffiliateOffer[],
): Map<OfferCategory, CategoryConversionBenchmark> {
  const byCategory = new Map<OfferCategory, AffiliateOffer[]>();
  for (const offer of offers) {
    if (!offer.enabled || offer.sourceType === 'portal-category') continue;
    const list = byCategory.get(offer.category) ?? [];
    list.push(offer);
    byCategory.set(offer.category, list);
  }

  const benchmarks = new Map<OfferCategory, CategoryConversionBenchmark>();
  for (const [category, list] of byCategory.entries()) {
    const rrsoValues = list
      .map((o) => o.rrsoPercent)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    const isCreditCategory =
      category === 'kredyt-hipoteczny' ||
      category === 'kredyt-gotowkowy' ||
      category === 'kredyt-konsolidacyjny' ||
      category === 'pozyczka-pozabankowa';
    const bonusValues = list
      .filter((o) => {
        if (!isCreditCategory) return true;
        return /premi|bonus|cashback|moneyback|nagrod|zwrot/i.test(
          `${o.title} ${o.keyBenefit}`,
        );
      })
      .map((o) => o.bonusPln)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));

    const avgRrsoPercent =
      rrsoValues.length > 0
        ? Number((rrsoValues.reduce((a, b) => a + b, 0) / rrsoValues.length).toFixed(2))
        : undefined;
    const bestRrsoPercent =
      rrsoValues.length > 0
        ? category === 'lokata-oszczednosci'
          ? Math.max(...rrsoValues)
          : Math.min(...rrsoValues)
        : undefined;

    const avgBonusPln =
      bonusValues.length > 0
        ? Math.round(bonusValues.reduce((a, b) => a + b, 0) / bonusValues.length)
        : undefined;
    const bestBonusPln =
      bonusValues.length > 0 ? Math.max(...bonusValues) : undefined;

    benchmarks.set(category, {
      category,
      offerCount: list.length,
      avgRrsoPercent,
      bestRrsoPercent,
      avgBonusPln,
      bestBonusPln,
    });
  }

  return benchmarks;
}

function buildHistoricalUsageMap(
  scriptHistory: SavedScriptEntry[],
  newsTypeFilter: CatalogNewsTypeFilter,
): Map<string, { uses: number; exports: number }> {
  const map = new Map<string, { uses: number; exports: number }>();

  for (const entry of scriptHistory) {
    const matched = entry.script.matchedOffer;
    if (!matched?.offerId) continue;

    if (newsTypeFilter !== 'all') {
      const inferred = inferNewsTypeFromContext({
        id: entry.id,
        title: entry.articleTitle,
        summary: matched.relevanceReason || '',
        link: entry.articleUrl || '',
        category: 'finanse',
        publishedAt: entry.createdAt,
        source: 'bankier-rss',
      });
      if (inferred !== newsTypeFilter && !matched.categoryLabel.toLowerCase().includes(newsTypeFilter.split('-')[0])) {
        continue;
      }
    }

    const current = map.get(matched.offerId) ?? { uses: 0, exports: 0 };
    current.uses += 1;
    if (entry.driveFolderUrl || entry.notebookId) {
      current.exports += 1;
    }
    map.set(matched.offerId, current);
  }

  return map;
}

function formatPlNumber(num: number): string {
  return Number.isInteger(num) ? String(num) : num.toFixed(2).replace('.', ',').replace(/,00$/, '');
}

export function evaluateOfferCatalogForNewsType(
  offers: AffiliateOffer[],
  newsTypeFilter: CatalogNewsTypeFilter,
  scriptHistory: SavedScriptEntry[] = [],
): {
  evaluations: Map<string, OfferBestMatchEvaluation>;
  bestMatchIds: Set<string>;
  activeBenchmark: CategoryConversionBenchmark | null;
} {
  const benchmarks = buildCategoryBenchmarks(offers);
  const usageMap = buildHistoricalUsageMap(scriptHistory, newsTypeFilter);
  const evaluations = new Map<string, OfferBestMatchEvaluation>();

  for (const offer of offers) {
    const benchmark = benchmarks.get(offer.category);
    const offerTextLower = `${offer.title} ${offer.keyBenefit} ${(offer.highlights ?? []).join(' ')}`.toLowerCase();
    const usage = usageMap.get(offer.id) ?? { uses: 0, exports: 0 };
    const reasons: string[] = [];
    let score = 0;

    if (!offer.enabled) {
      evaluations.set(offer.id, {
        offer,
        isBestMatch: false,
        conversionScore: -100,
        historicalUses: usage.uses,
        historicalExports: usage.exports,
        reasons: ['Oferta wyłączona'],
        metricSummary: 'Wyłączona',
      });
      continue;
    }

    if (offer.sourceType === 'portal-category') {
      score -= 60;
    } else if (offer.sourceType === 'live-product') {
      score += 24;
    } else if (offer.sourceType === 'custom') {
      score += 20;
    }

    if (newsTypeFilter !== 'all') {
      if (offer.category === newsTypeFilter) {
        score += 40;
      } else {
        score -= 35;
      }
    }

    const isDeposit = offer.category === 'lokata-oszczednosci';
    const isCredit =
      offer.category === 'kredyt-hipoteczny' ||
      offer.category === 'kredyt-gotowkowy' ||
      offer.category === 'kredyt-konsolidacyjny' ||
      offer.category === 'pozyczka-pozabankowa';

    const hasExplicitBonusWord = /premi|bonus|cashback|moneyback|nagrod|zwrot/i.test(
      offerTextLower,
    );
    const effectiveBonusPln =
      offer.bonusPln !== undefined && (!isCredit || hasExplicitBonusWord)
        ? offer.bonusPln
        : undefined;

    if (offer.rrsoPercent !== undefined) {
      if (isDeposit) {
        score += Math.min(26, Math.round(offer.rrsoPercent * 3.4));
        if (benchmark?.bestRrsoPercent !== undefined && offer.rrsoPercent >= benchmark.bestRrsoPercent) {
          score += 10;
          reasons.push(`Najwyższe oprocentowanie ${formatPlNumber(offer.rrsoPercent)}%`);
        } else if (benchmark?.avgRrsoPercent !== undefined && offer.rrsoPercent > benchmark.avgRrsoPercent) {
          score += 5;
          reasons.push(`${formatPlNumber(offer.rrsoPercent)}% (powyżej śr. ${formatPlNumber(benchmark.avgRrsoPercent)}%)`);
        } else {
          reasons.push(`Oprocentowanie ${formatPlNumber(offer.rrsoPercent)}%`);
        }
      } else if (isCredit) {
        score += Math.max(0, Math.round(28 - offer.rrsoPercent * 1.1));
        if (benchmark?.bestRrsoPercent !== undefined && offer.rrsoPercent <= benchmark.bestRrsoPercent) {
          score += 12;
          reasons.push(`Najniższe RRSO w kat. (${formatPlNumber(offer.rrsoPercent)}%)`);
        } else if (benchmark?.avgRrsoPercent !== undefined && offer.rrsoPercent < benchmark.avgRrsoPercent) {
          score += 6;
          reasons.push(`RRSO ${formatPlNumber(offer.rrsoPercent)}% (śr. ${formatPlNumber(benchmark.avgRrsoPercent)}%)`);
        } else {
          reasons.push(`RRSO ${formatPlNumber(offer.rrsoPercent)}%`);
        }
      }
    }

    if (effectiveBonusPln !== undefined) {
      score += Math.min(26, Math.round(effectiveBonusPln / 120));
      if (benchmark?.bestBonusPln !== undefined && effectiveBonusPln >= benchmark.bestBonusPln) {
        score += 10;
        reasons.push(`Najwyższa premia ${effectiveBonusPln} zł`);
      } else if (benchmark?.avgBonusPln !== undefined && effectiveBonusPln >= benchmark.avgBonusPln) {
        score += 5;
        reasons.push(`Premia ${effectiveBonusPln} zł (śr. ${benchmark.avgBonusPln} zł)`);
      } else {
        reasons.push(`Premia ${effectiveBonusPln} zł`);
      }
    }

    if (isCredit && /(?:^|[^\d])0%\s*prowizj|prowizja\s*0%|bez\s+prowizj/i.test(offerTextLower)) {
      score += 6;
      reasons.push('0% prowizji');
    } else if (!isCredit && /(?:^|[^\d])0\s*z[łl]\s*(?:za|miesięcznie|prowadzeni|opłat)/i.test(offerTextLower)) {
      score += 4;
      reasons.push('0 zł za prowadzenie');
    }

    if (offer.isPromoted) {
      score += 4;
    }

    if (usage.uses > 0 || usage.exports > 0) {
      score += Math.min(12, usage.uses * 3 + usage.exports * 4);
      reasons.push(`Konwersja w skryptach: ${usage.uses}×`);
    }

    const metricParts: string[] = [];
    if (offer.rrsoPercent !== undefined) {
      metricParts.push(`${isDeposit ? 'Oproc.' : 'RRSO'} ${formatPlNumber(offer.rrsoPercent)}%`);
    }
    if (effectiveBonusPln !== undefined) {
      metricParts.push(`Premia ${effectiveBonusPln} zł`);
    }

    evaluations.set(offer.id, {
      offer,
      isBestMatch: false,
      conversionScore: score,
      historicalUses: usage.uses,
      historicalExports: usage.exports,
      effectiveBonusPln,
      reasons,
      metricSummary: metricParts.join(' · ') || 'Warunki standardowe',
    });
  }

  const bestMatchIds = new Set<string>();

  if (newsTypeFilter === 'all') {
    const categoriesSeen = new Set<OfferCategory>();
    for (const offer of offers) {
      categoriesSeen.add(offer.category);
    }
    for (const cat of categoriesSeen) {
      const candidates = offers
        .filter((o) => o.enabled && o.category === cat && o.sourceType !== 'portal-category')
        .map((o) => evaluations.get(o.id)!)
        .sort((a, b) => b.conversionScore - a.conversionScore);

      if (candidates.length > 0 && candidates[0].conversionScore > 0) {
        candidates[0].isBestMatch = true;
        bestMatchIds.add(candidates[0].offer.id);
      }
    }
  } else {
    const candidates = offers
      .filter(
        (o) =>
          o.enabled &&
          o.category === newsTypeFilter &&
          o.sourceType !== 'portal-category',
      )
      .map((o) => evaluations.get(o.id)!)
      .sort((a, b) => b.conversionScore - a.conversionScore);

    if (candidates.length > 0 && candidates[0].conversionScore > 0) {
      candidates[0].isBestMatch = true;
      bestMatchIds.add(candidates[0].offer.id);
    }
  }

  return {
    evaluations,
    bestMatchIds,
    activeBenchmark:
      newsTypeFilter !== 'all' ? benchmarks.get(newsTypeFilter) ?? null : null,
  };
}
