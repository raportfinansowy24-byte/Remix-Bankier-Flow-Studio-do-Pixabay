import { ThinkingLevel } from '@google/genai';
import { XMLParser } from 'fast-xml-parser';
import {
  type BankierCategory,
  type FailoverNotice,
  type NewsItem,
} from '../src/types.ts';
import {
  formatReadableGeminiError,
  runWithGeminiFailover,
  shouldFallbackToLiteModel,
} from './gemini.ts';
import {
  extractInstitutionIdentity,
  getSyncCachedUnifiedCatalog,
  getUnifiedOfferCatalog,
  resolveOfferDecisionSyncFromCatalog,
} from './offerDecision.ts';

async function runBankierGeminiWithLiteFallback(
  contextSummary: string,
  contents: string,
  options: { scope: 'standard'; useSearchTool?: boolean },
) {
  // RSS curation uses Flash Lite first (fast ~1-2s, avoids 504 deadlines).
  if (!options.useSearchTool) {
    try {
      return await runWithGeminiFailover(
        contextSummary,
        (ai) =>
          ai.models.generateContent({
            model: 'gemini-3.1-flash-lite',
            contents,
          }),
        {
          model: 'gemini-3.1-flash-lite',
          scope: options.scope,
          skipIfAllCooling: true,
          timeoutMs: 20_000,
          maxTransientRetries: 0,
        },
      );
    } catch (liteErr) {
      if (!shouldFallbackToLiteModel(liteErr)) {
        throw liteErr;
      }
      console.info(
        `[Bankier Fallback] gemini-3.1-flash-lite (${options.scope}) niedostępny — przełączam na gemini-4-hydrogen:`,
        formatReadableGeminiError(
          liteErr instanceof Error ? liteErr.message : String(liteErr),
        ),
      );
      return await runWithGeminiFailover(
        `${contextSummary} [fallback gemini-4-hydrogen]`,
        (ai) =>
          ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents,
            config: {
              thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
            },
          }),
        {
          model: 'gemini-4-hydrogen',
          scope: options.scope,
          skipIfAllCooling: true,
          timeoutMs: 28_000,
          maxTransientRetries: 0,
        },
      );
    }
  }

  try {
    return await runWithGeminiFailover(
      contextSummary,
      (ai) =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents,
          config: {
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          },
        }),
      {
        model: 'gemini-4-hydrogen',
        scope: options.scope,
        skipIfAllCooling: true,
        timeoutMs: 24_000,
        maxTransientRetries: 0,
      },
    );
  } catch (primaryErr) {
    if (!shouldFallbackToLiteModel(primaryErr)) {
      throw primaryErr;
    }
    console.info(
      `[Bankier Fallback] gemini-4-hydrogen (${options.scope}) niedostępny — przełączam na gemini-3.1-flash-lite:`,
      formatReadableGeminiError(
        primaryErr instanceof Error ? primaryErr.message : String(primaryErr),
      ),
    );
    return await runWithGeminiFailover(
      `${contextSummary} [fallback gemini-3.1-flash-lite]`,
      (ai) =>
        ai.models.generateContent({
          model: 'gemini-3.1-flash-lite',
          contents,
          config: { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } },
        }),
      {
        model: 'gemini-3.1-flash-lite',
        scope: options.scope,
        skipIfAllCooling: true,
        timeoutMs: 24_000,
        maxTransientRetries: 0,
      },
    );
  }
}

const CACHE_TTL_MS = 10 * 60 * 1000;
const RSS_CACHE_TTL_MS = 5 * 60 * 1000;
const ENRICH_CACHE_TTL_MS = 60 * 60 * 1000;
const BLOCKED_HOST_CACHE_TTL_MS = 15 * 60 * 1000;
const VERIFIED_POOL_CACHE_TTL_MS = 15 * 60 * 1000;

let aiCuratedCache: { items: NewsItem[]; fetchedAt: number } | null = null;
let rssFallbackCache: { items: NewsItem[]; fetchedAt: number } | null = null;
let recentVerifiedRssPool: { items: NewsItem[]; fetchedAt: number } | null = null;
const enrichedArticleCache = new Map<string, { item: NewsItem; fetchedAt: number }>();
const blockedScrapeHostCache = new Map<string, { blockedAt: number; reason: string }>();

export interface NewsFetchResult {
  mode: 'ai-viral-curated' | 'cache-fallback' | 'rss-fallback';
  items: NewsItem[];
  failoverNotice?: FailoverNotice;
  fallbackNotice?: string;
}

interface FeedSourceConfig {
  url: string;
  sourceType: 'bankier-rss' | 'finance-rss';
  publisherName: string;
  isGoogleNewsWrapper?: boolean;
}

const NEWS_FEED_SOURCES: FeedSourceConfig[] = [
  {
    url: 'https://subiektywnieofinansach.pl/feed/',
    sourceType: 'finance-rss',
    publisherName: 'Subiektywnie o Finansach',
  },
  {
    url: 'https://businessinsider.com.pl/.feed',
    sourceType: 'finance-rss',
    publisherName: 'Business Insider',
  },
  {
    url: 'https://www.money.pl/rss/rss.xml',
    sourceType: 'finance-rss',
    publisherName: 'Money.pl',
  },
  {
    url: 'https://www.cashless.pl/rss.xml',
    sourceType: 'finance-rss',
    publisherName: 'Cashless.pl',
  },
  {
    url: 'https://www.pb.pl/rss/najnowsze.xml',
    sourceType: 'finance-rss',
    publisherName: 'Puls Biznesu',
  },
  {
    url: 'https://news.google.com/rss/search?q=site:bankier.pl+(kredyt+OR+nbp+OR+stopy+OR+lokata+OR+bank+OR+podatek+OR+ubezpieczenie+OR+finanse)+when:3d&hl=pl&gl=PL&ceid=PL:pl',
    sourceType: 'bankier-rss',
    publisherName: 'Bankier.pl',
    isGoogleNewsWrapper: true,
  },
  {
    url: 'https://news.google.com/rss/search?q=site:bankier.pl+(konto+OR+karta+OR+oszczednosci+OR+zus+OR+hipoteka+OR+inflacja+OR+uokik+OR+oc+OR+bik)+when:5d&hl=pl&gl=PL&ceid=PL:pl',
    sourceType: 'bankier-rss',
    publisherName: 'Bankier.pl',
    isGoogleNewsWrapper: true,
  },
];

let lastServedTitles = new Set<string>();

function resolveShortReadinessStatus(
  ctaMode?: NewsItem['offerFit'] extends infer T ? (T extends { ctaMode?: infer M } ? M : never) : never,
): NonNullable<NewsItem['shortReadinessStatus']> {
  if (ctaMode === 'product_card') return 'ready_offer';
  if (ctaMode === 'category_or_calculator_card') return 'ready_calculator';
  return 'neutral';
}

function annotateOfferFit(
  items: NewsItem[],
  catalogOverride?: Awaited<ReturnType<typeof getUnifiedOfferCatalog>> | null,
): NewsItem[] {
  const catalog = catalogOverride !== undefined ? catalogOverride : getSyncCachedUnifiedCatalog();
  return items.map((item) => {
    const { snapshot } = resolveOfferDecisionSyncFromCatalog({
      catalog,
      articleTitle: item.title,
      articleSummary: item.summary,
      articleCategory: item.category,
    });
    const score = Math.min(100, Math.max(0, Math.round(snapshot.fitScore)));
    const status =
      snapshot.ctaMode === 'product_card'
        ? 'strong'
        : snapshot.ctaMode === 'category_or_calculator_card'
        ? 'possible'
        : 'informational';

    const offerFit: NonNullable<NewsItem['offerFit']> = {
      score,
      status,
      ctaMode: snapshot.ctaMode,
      ...(snapshot.categoryId
        ? {
            offerCategory: snapshot.categoryId as NonNullable<
              NewsItem['offerFit']
            >['offerCategory'],
          }
        : {}),
      offerTitle: snapshot.displayLabel,
      ...(snapshot.categoryId ? { categoryId: snapshot.categoryId } : {}),
      ...(snapshot.calculatorId ? { calculatorId: snapshot.calculatorId } : {}),
      ...(snapshot.canonicalUrl ? { canonicalUrl: snapshot.canonicalUrl } : {}),
      displayLabel: snapshot.displayLabel,
      sourceVersion: snapshot.sourceVersion,
      reason: snapshot.fitReason,
    };

    const updatedItem: NewsItem = {
      ...item,
      offerFit,
      shortReadinessStatus: resolveShortReadinessStatus(snapshot.ctaMode),
    };

    if (item.source !== 'manual') {
      const scored = scoreNewsCandidate({
        title: updatedItem.title,
        summary: updatedItem.summary,
        facts: updatedItem.articleFacts,
        publishedAt: updatedItem.publishedAt,
        offerFit,
      });
      updatedItem.hasVerifiedNumbers = scored.hasVerifiedNumbers;
      updatedItem.topicRelevanceScore = scored.topicRelevanceScore;
      updatedItem.contentDensityScore = scored.contentDensityScore;
      updatedItem.finalNewsScore = scored.finalNewsScore;
    }

    return updatedItem;
  });
}

function rankByFinalNewsScore(items: NewsItem[]): NewsItem[] {
  return [...items].sort((a, b) => {
    const scoreDiff = (b.finalNewsScore ?? 0) - (a.finalNewsScore ?? 0);
    if (scoreDiff !== 0) return scoreDiff;
    const viralDiff = (b.viralScore ?? 0) - (a.viralScore ?? 0);
    if (viralDiff !== 0) return viralDiff;
    const aTime = new Date(a.publishedAt).getTime() || 0;
    const bTime = new Date(b.publishedAt).getTime() || 0;
    return bTime - aTime;
  });
}

export function rankNewsByOfferFit(items: NewsItem[]): NewsItem[] {
  return rankByFinalNewsScore(annotateOfferFit(items));
}

export async function warmAndRankNewsByOfferFit(items: NewsItem[]): Promise<NewsItem[]> {
  let catalog: Awaited<ReturnType<typeof getUnifiedOfferCatalog>> | null = null;
  try {
    catalog = await getUnifiedOfferCatalog(false);
  } catch {
    catalog = getSyncCachedUnifiedCatalog();
  }
  return rankByFinalNewsScore(annotateOfferFit(items, catalog));
}

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  trimValues: true,
});

export function isPlaceholderSummaryText(text?: string | null): boolean {
  const normalized = (text || '').trim().toLowerCase();
  if (!normalized) return true;
  if (normalized.length < 24) return true;
  if (normalized.includes('kliknij artykuł źródłowy, aby podejrzeć pełne wyliczenia')) return true;
  if (normalized.includes('uzupełnij liczby w zakładce własny tekst')) return true;
  if (/^aktualny artykuł z serwisu\b/.test(normalized)) return true;
  return false;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|li|tr|h[1-6]|div|section)>/gi, '\n')
    .replace(/<(?:td|th)\b[^>]*>/gi, ' ')
    .replace(/<\/(?:td|th)>/gi, ' · ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function cleanPublisherTitle(rawTitle: string): string {
  return decodeHtmlEntities(rawTitle)
    .replace(/\s+/g, ' ')
    .replace(/\s*[-–|]\s*(Bankier\.pl|Money\.pl|Business Insider|Subiektywnie o Finansach|Cashless\.pl|Puls Biznesu|PB\.pl)\s*$/i, '')
    .trim();
}

function isGoogleNewsUrl(url?: string | null): boolean {
  return Boolean(url && /^https?:\/\/(?:news\.)?google\.com\//i.test(url.trim()));
}

function extractUrlHost(url?: string | null): string {
  if (!url) return '';
  try {
    return new URL(url.trim()).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

function unwrapPublisherUrl(rawUrl: string, rawDescriptionHtml = ''): string {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return '';
  if (isGoogleNewsUrl(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      for (const param of ['url', 'u', 'q']) {
        const candidate = parsed.searchParams.get(param);
        if (candidate && /^https?:\/\//i.test(candidate) && !isGoogleNewsUrl(candidate)) {
          return candidate.trim();
        }
      }
    } catch {
      // ignore
    }
    const hrefMatches = [...String(rawDescriptionHtml || '').matchAll(/href=["'](https?:\/\/[^"']+)["']/gi)];
    for (const m of hrefMatches) {
      const candidate = m[1]?.trim();
      if (candidate && !isGoogleNewsUrl(candidate) && !/google\./i.test(extractUrlHost(candidate))) {
        return candidate;
      }
    }
  }
  return trimmed;
}

export function clearBlockedHostCache(): void {
  blockedScrapeHostCache.clear();
}

export interface NewsGateEvaluation {
  accepted: boolean;
  rejectionReason?: string;
  matchedAnchors: string[];
  hasControlledException: boolean;
  hasVerifiedNumbers: boolean;
  topicRelevanceScore: number;
  contentDensityScore: number;
  freshnessBonus: number;
  calculatorOrCategoryFitBonus: number;
  finalNewsScore: number;
}

const HARD_CORPORATE_ESPI_PATTERNS: RegExp[] = [
  /\b(?:rejestracj[aeię]|zmian[ay])\s+(?:przez\s+sąd\s+)?zmiany?\s+statutu/i,
  /\bstatutu?\s+emitenta\b/i,
  /\bodmowi[ea]\s+takiej\s+rejestracji\b/i,
  /\bwykaz\s+akcjonariuszy\b/i,
  /\b(?:nabycie|zbycie)\s+(?:znacznego\s+pakietu\s+)?akcji\b/i,
  /\bw\s+trybie\s+art\.?\s*69\b/i,
  /\btransakcj[ae]\s+osób\s+pełniących\s+obowiązki\s+zarządcze\b/i,
  /\b(?:zwołanie|porządek\s+obrad|przerwa\s+w\s+obradach|projekty\s+uchwał)\s+(?:na\s+)?(?:nadzwyczajnego\s+)?walnego\s+zgromadzenia\b/i,
  /\b(?:rezygnacj[ai]|powołani[eu]|odwołani[eu])\s+członka\s+(?:rady\s+nadzorczej|zarządu)\b/i,
  /\bzmiany\s+w\s+składzie\s+(?:rady\s+nadzorczej|zarządu)\b/i,
  /\b(?:terminy\s+przekazywania\s+raportów|korekta\s+raportu|skonsolidowany\s+raport\s+(?:kwartalny|roczny|półroczny))\b/i,
  /\b(?:wybór\s+firmy\s+audytorskiej|biegły(?:m)?\s+rewident(?:em|a)?)\b/i,
  /\b(?:emisja|przydział|dopuszczenie|wycofanie)\s+akcji\s+serii\b/i,
  /\bwniosek\s+o\s+zawieszenie\s+obrotu\b/i,
  /\bkomunikat\s+(?:espi|ebi)\b/i,
  /\braport\s+bieżący\s+nr\b/i,
  /\b(?:elektrycznych\s+zespołów\s+trakcyjnych|wybór\s+oferty\s+najkorzystniejszej|zawarcie\s+istotnej\s+umowy\s+dostaw|umow[ęay]\s+na\s+dostawę\s+taboru)\b/i,
  /\bzmienił[ao]?\s+statut\b/i,
  /\bskład\s+rady\s+nadzorczej\b/i,
];

const CONSUMER_TAX_LAW_ACCOUNT_ANCHOR_RE =
  /(?:\bpodatek\s+belki\b|\bpodatek\s+od\s+(?:zysków\s+kapitałowych|kryptowalut|giełdy|inwestycji)\b|\brozliczeni[eu]\s+(?:kryptowalut|inwestycji|pit)\b|\bpit-?38\b|\bpit\b|\bzasady\s+rozliczenia\s+inwestycji\b|\bike\b|\bikze\b|\boipe\b|\bppk\b|\bkonto\s+(?:maklerskie|bankowe|osobiste|oszczędnościowe)\b|\bpłatnoś[ćc]\w*\s+klient\w*|\bpraw[aą]?\s+konsument\w*|\buokik\b|\bzmian[ay]\s+praw[ao]\s+dla\s+(?:konsument|inwestor|oszczędzaj))/i;

const MARKET_PRICE_HEADLINE_RE =
  /(?:\b(?:bitcoin|btc|ethereum|eth|altcoin\w*|solana|dogecoin|kryptowalut\w*)\s+(?:spadł|spada|rośnie|wzrósł|drożeje|tanieje|osiągnął|przebił|runął)|\b(?:kurs|cena|notowania)\s+(?:bitcoina|bitcoin|ethereum|kryptowalut|akcji|wig\d*)\b|\b(?:wig|wig20|mwig40|swig80|gpw|s&p\s*500|nasdaq|dax|indeks\w*)\s+(?:zakończył|wzrósł|spadł|na\s+plusie|na\s+minusie|sesj[ęa])|\bakcj[aei]\s+(?:spółk\w*|[a-ząćęłńóśźż0-9]+\s+)?(?:rosną|spadają|drożeją|tanieją|po\s+publikacji\s+wyników)|\betf\s+wypłacił\s+dywidend|\bdzień\s+dywidendy|\bdywidend[aeyę]\s+(?:spółk|akcjonariusz))/i;

const PURE_STOCK_OR_CRYPTO_SIGNAL_RE =
  /(?:\bbitcoin\w*\b|\bcoin\b|\bethereum\b|\bkryptowalut\w*\b|\baltcoin\w*\b|\bblockchain\w*\b|\bwig(?:20|30)?\b|\bmwig40\b|\bswig80\b|\bgpw\b|\bs&p\s*500\b|\bnasdaq\b|\bdax\b|\bakcj[aei]\s+spółk\w*|\bkurs\s+akcji\b|\bnotowani[ae]\s+(?:akcji|giełdow)|\bsesj[aę]\s+(?:na\s+)?giełd|\betf\w*\b|\bdywidend\w*\b|\brekomendacj[ae]\s+(?:kupuj|sprzedaj)\b|\bwynik(?:i|ów)\s+(?:kwartaln|finansow\w*\s+spółk))/i;

function normalizeGateTexts(title: string, summary = '', facts: string[] = []) {
  const cleanTitle = decodeHtmlEntities(title || '');
  const cleanSummary = isPlaceholderSummaryText(summary) ? '' : decodeHtmlEntities(summary || '');
  const cleanFacts = facts.map((f) => decodeHtmlEntities(f)).filter(Boolean);
  const titleLower = cleanTitle.toLowerCase();
  const summaryLower = cleanSummary.toLowerCase();
  const combined = `${cleanTitle} ${cleanSummary} ${cleanFacts.join(' ')}`.trim();
  const combinedLower = combined.toLowerCase();
  return { cleanTitle, cleanSummary, cleanFacts, titleLower, summaryLower, combined, combinedLower };
}

function isCorporateBankAnnouncementWithoutCustomerImpact(
  titleLower: string,
  combinedLower: string,
): boolean {
  const mentionsBankOrg =
    /\b(?:bank\w*|pko|pekao|santander|mbank|ing|millennium|alior|bnp|velobank|citi)\b/i.test(
      titleLower,
    );
  if (!mentionsBankOrg) return false;

  const isCorporateGovernanceOrEarnings =
    /\b(?:zysk\s+netto|wyniki\s+(?:kwartalne|finansowe)|prezes\s+(?:banku|zarządu)|rada\s+nadzorcza|zmiany\s+w\s+zarządzie|nowy\s+członek\s+zarządu|akcjonariusz|dywidend|emisja\s+obligacji\s+własnych|przenosi\s+centralę|sponsoring|raport\s+esg)\b/i.test(
      combinedLower,
    );

  const hasDirectCustomerImpact =
    /\b(?:klient\w*|konsument\w*|kont(?:o|a|ach)|lokat\w*|kredyt\w*|rat(?:a|y|ę)|opłat(?:a|y|ę)|prowizj\w*|blik|kart(?:a|y|ę)\s+(?:płatnicz|kredytow|debetow)|oprocentowan\w*|rrso|zwrot|uokik)\b/i.test(
      combinedLower,
    );

  return isCorporateGovernanceOrEarnings && !hasDirectCustomerImpact;
}

function checkControlledStockOrCryptoException(
  titleLower: string,
  combinedLower: string,
): { isStockOrCrypto: boolean; allowedByException: boolean } {
  const isStockOrCrypto = PURE_STOCK_OR_CRYPTO_SIGNAL_RE.test(combinedLower);
  if (!isStockOrCrypto) {
    return { isStockOrCrypto: false, allowedByException: true };
  }

  // Jeśli sam nagłówek jest komunikatem rynkowym/notowaniem/dywidendą, samo słowo "podatek" w tle nie robi z tego wyjątku.
  if (MARKET_PRICE_HEADLINE_RE.test(titleLower)) {
    const titleHasDirectTaxOrLawRule =
      /(?:\bpodatek\s+belki\b|\bpit-?38\b|\brozliczeni[eu]\s+(?:podatk|kryptowalut|inwestycji)\b|\bzmian[ay]\s+w\s+podatk|\bkonto\s+maklersk|\bpraw[aą]?\s+konsument)/i.test(
        titleLower,
      );
    return {
      isStockOrCrypto: true,
      allowedByException: titleHasDirectTaxOrLawRule,
    };
  }

  const hasConsumerException = CONSUMER_TAX_LAW_ACCOUNT_ANCHOR_RE.test(combinedLower);
  const titleIsPureCompanyResults =
    /\b(?:spółk[aie]|wynik(?:i|ów)|dywidend|sesj[aę]|wig|etf|bitcoin|kryptowalut)\b/i.test(
      titleLower,
    ) && !CONSUMER_TAX_LAW_ACCOUNT_ANCHOR_RE.test(titleLower);

  return {
    isStockOrCrypto: true,
    allowedByException: hasConsumerException && !titleIsPureCompanyResults,
  };
}

function extractQualifiedFinancialAnchors(combinedLower: string): {
  anchors: string[];
  hasStrongDirectAnchor: boolean;
  hasWeakContextualAnchor: boolean;
} {
  const anchors: string[] = [];
  let hasStrongDirectAnchor = false;
  let hasWeakContextualAnchor = false;

  // 1. Bankowość i płatności
  if (
    /\b(?:kont(?:o|a|em|u|ach|om|ami)?\s+(?:bankow|osobist|firmow|oszczędnościow|mieszkaniow|maklersk)\w*|ror\b|rachunk(?:u|i|ów|iem|om)?\s+(?:bankow|osobist|firmow|oszczędnościow)\w*|(?:opłat\w*|prowizj\w*|oprocentowan\w*)\s+(?:za\s+|prowadzenia\s+|na\s+)?kont(?:o|a|em|ach)\b)\b/i.test(
      combinedLower,
    )
  ) {
    anchors.push('konto_bankowe');
    hasStrongDirectAnchor = true;
  }
  if (
    /\b(?:kart(?:a|y|ę|ą|ach|om)?\s+(?:kredytow|debetow|płatnicz|bankow|wielowalutow)\w*)\b/i.test(
      combinedLower,
    )
  ) {
    anchors.push('karta_bankowa');
    hasStrongDirectAnchor = true;
  }
  if (
    /\b(?:blik\w*|przelew(?:y|ów|em|ie|om)?|płatności\s+odroczon\w*|bnpl|płatnoś[ćc]\w*\s+(?:bankow|kartą|blikiem|mobiln|bezgotówkow)\w*)\b/i.test(
      combinedLower,
    )
  ) {
    anchors.push('platnosci_blik');
    hasStrongDirectAnchor = true;
  }
  if (
    /\b(?:bank(?:u|i|ów|iem|om|owi|ach)?|bankowoś[ćc]\w*)(?![a-ząćęłńóśźż0-9])/i.test(combinedLower) &&
    /\b(?:klient\w*|konsument\w*|kont\w*|lokat\w*|kredyt\w*|rat\w*|opłat\w*|prowizj\w*|oprocentowan\w*|kart\w*|przelew\w*|blik|rrso|aplikacj\w*\s+mobiln|oszustw\w*)\b/i.test(
      combinedLower,
    )
  ) {
    anchors.push('bank_dla_klienta');
    hasStrongDirectAnchor = true;
  }
  if (
    /\b(?:opłat(?:a|y|ę|ą|ach|om)?|prowizj(?:a|e|i|ę|ą|ach|om)?)\b/i.test(combinedLower) &&
    /\b(?:bank\w*|kont\w*|kart(?:a|y|ą)\s+(?:bankow|płatnicz|kredytow|debetow)|przelew\w*|kredyt\w*|pożycz\w*|lokat\w*|blik|bankomat\w*|klient\w*|konsument\w*|usług\w*\s+finansow)\b/i.test(
      combinedLower,
    )
  ) {
    anchors.push('oplaty_bankowe');
    hasStrongDirectAnchor = true;
  }

  // 2. Kredyty i finansowanie
  if (
    /\b(?:kredyt\w*|hipotek\w*|pożyczk\w*|chwilówk\w*|firm[aeyę]\s+pożyczkow\w*|konsolidacj\w*|refinansow\w*|rrso|wibor\w*|wiron\w*|polstr)\b/i.test(
      combinedLower,
    )
  ) {
    anchors.push('kredyt_finansowanie');
    hasStrongDirectAnchor = true;
  }
  if (
    /\b(?:rata|raty|ratę|ratą|racie|ratami)\b/i.test(combinedLower) &&
    /\b(?:kredyt\w*|pożycz\w*|hipote\w*|leasing\w*|stóp|stop\w*|wibor\w*|nbp|rpp|bank\w*|miesięczn\w*|wysokoś\w*|spłat\w*|oprocentowan\w*)\b/i.test(
      combinedLower,
    )
  ) {
    anchors.push('rata_kredytu');
    hasStrongDirectAnchor = true;
  }
  if (
    /\b(?:bik|leasing\w*)\b/i.test(combinedLower) &&
    /\b(?:kredyt\w*|pożycz\w*|rata|raty|scoring|raport|historia|oprocentowan\w*|koszt\w*|opłat\w*|umow\w*|klient\w*)\b/i.test(
      combinedLower,
    )
  ) {
    anchors.push('bik_leasing');
    hasStrongDirectAnchor = true;
  }

  // 3. Oszczędzanie i inwestowanie konsumenckie
  if (
    /\b(?:lokat(?:a|y|ę|ą|ach|om|ami)?|depozyt(?:y|u|ów|em|ach)?|oszczędzan\w*|oszczędnoś[ćc]\w*|oprocentowan\w*|odsetk(?:i|ów|om|ami)?|kapitalizacj\w*)(?![a-ząćęłńóśźż0-9])/i.test(
      combinedLower,
    )
  ) {
    anchors.push('lokata_oszczednosci');
    hasStrongDirectAnchor = true;
  }
  if (
    /\b(?:obligacj\w*\s+(?:skarbow|oszczędnościow|detaliczn|rodzinn|emerytaln)\w*|ike\b|ikze\b|oipe\b|ppk\b)\b/i.test(
      combinedLower,
    )
  ) {
    anchors.push('oszczedzanie_dlugoterminowe');
    hasStrongDirectAnchor = true;
  }
  if (
    /\b(?:nbp|rpp|rada\s+polityki\s+pieniężnej|stopy\s+procentow\w*|stop[ay]\s+procentow\w*|inflacj\w*)\b/i.test(
      combinedLower,
    ) &&
    /\b(?:kredyt\w*|rat(?:a|y|ę|ami)?|lokat\w*|oszczęd\w*|oprocentowan\w*|budżet\w*|portfel\w*\s+(?:domow|polak|rodzin)|koszt\w*\s+(?:życia|kredytu|rat)|wynagrodz\w*|pensj\w*|emeryt\w*|depozyt\w*|obligacj\w*|hipote\w*|bank\w*)\b/i.test(
      combinedLower,
    )
  ) {
    anchors.push('stopy_inflacja_budzet');
    hasStrongDirectAnchor = true;
  }

  // 4. Ubezpieczenia
  if (
    /\b(?:ubezpiecz\w*|polis(?:a|y|ę|ą|ach|om)?|odszkodowan\w*)\b/i.test(combinedLower) ||
    (/\b(?:oc|ac|nnw)\b/i.test(combinedLower) &&
      /\b(?:ubezpiecz\w*|polis\w*|składk\w*|ufg|odszkodowan\w*|komunikacyjn\w*)\b/i.test(
        combinedLower,
      ))
  ) {
    anchors.push('ubezpieczenia');
    hasStrongDirectAnchor = true;
  }

  // 5. Podatki, ZUS i prawo konsumenckie
  if (
    /\b(?:podatek\w*|podatk\w*|pit(?:-\d+)?|cit\b|vat\b|ksef\b|podatek\s+belki|skarbówk\w*|urząd\s+skarbowy|kwot[aey]\s+woln[aey]|ulg[aąi]\s+podatkow)\b/i.test(
      combinedLower,
    )
  ) {
    anchors.push('podatki');
    hasStrongDirectAnchor = true;
  }
  if (/\b(?:zus|składk\w*\s+(?:zus|zdrowotn|emerytaln|społeczn|przedsiębiorc))\b/i.test(combinedLower)) {
    anchors.push('zus_skladki');
    hasStrongDirectAnchor = true;
  }
  if (
    /(?<![a-ząćęłńóśźż0-9])(?:emerytur\w*|świadczen\w*|rent(?:a|y|ę|ą)?)(?![a-ząćęłńóśźż0-9])/i.test(combinedLower) &&
    (/\b(?:waloryzacj\w*|zus|składk\w*|podwyżk\w*|dodatk\w*|trzynast\w*|czternast\w*|zmian[ay]\s+praw|ustaw\w*|kwot[aey])\b/i.test(
      combinedLower,
    ) ||
      /\d+(?:[.,]\d+)?\s*(?:%|zł|pln|proc)/i.test(combinedLower))
  ) {
    anchors.push('emerytury_swiadczenia');
    hasStrongDirectAnchor = true;
  }
  if (
    /\b(?:uokik|praw[aą]?\s+konsument\w*|reklamacj\w*|zwrot\s+(?:pieniędzy|środków|prowizji|opłat)|sankcj[aei]\s+kredytu|oszustw\w*|wyłudzen\w*)\b/i.test(
      combinedLower,
    ) &&
    /\b(?:bank\w*|płatnoś\w*|blik|przelew\w*|pożycz\w*|kredyt\w*|polis\w*|ubezpiecz\w*|lokat\w*|kont\w*|kart\w*|opłat\w*|prowizj\w*|kar[aey]|konsument\w*)\b/i.test(
      combinedLower,
    )
  ) {
    anchors.push('prawo_konsumenckie');
    hasStrongDirectAnchor = true;
  }

  // 6. Waluty wyłącznie z kursem/kosztem wymiany lub portfelem użytkownika
  if (
    /\b(?:kurs\s+(?:euro|dolara|franka|złotego|walut)|kantor\w*|spread\w*|przewalutowan\w*|koszt\s+wymiany\s+walut|kredyt\w*\s+(?:walutow|frankow)|rata\s+w\s+(?:euro|chf|frankach))\b/i.test(
      combinedLower,
    )
  ) {
    anchors.push('waluty_kurs_koszt');
    hasWeakContextualAnchor = true;
  }

  // 7. Słabe tematy konsumenckie (mieszkania, ceny prądu/gazu/paliw, budżet domowy) WYŁĄCZNIE z kotwicą budżetowo-produktowo-podatkową
  const weakConsumerSignal =
    /\b(?:ceny\s+(?:mieszkań|prądu|energii|gazu|paliw|żywności)|nieruchomoś\w*|mieszkan\w*|rachunk(?:i|ów)\s+za\s+(?:prąd|energię|gaz|ciepło)|budżet\w*\s+domow\w*|portfel\w*\s+(?:finansow|domow|budżetow|inwestycyj|polaków))\b/i.test(
      combinedLower,
    );
  const weakWalletSupport =
    /\b(?:kredyt\w*|rat(?:a|y|ę|ami)?|hipote\w*|dopłat\w*|podatek\w*|pit|vat|ulga|bon\s+energetyczny|tarcza|limit\w*|opłat\w*\s+(?:za|stał)|koszt\w*\s+(?:gospodarstwa|utrzymania|finansow)|oszczędnoś\w*|oprocentowan\w*)\b/i.test(
      combinedLower,
    );
  if (weakConsumerSignal && weakWalletSupport) {
    anchors.push('budzet_domowy_konsumencki');
    hasWeakContextualAnchor = true;
  }

  return { anchors, hasStrongDirectAnchor, hasWeakContextualAnchor };
}

const MACRO_B2B_NOISE_RE =
  /\b(?:wp[łl]yw[yów]+\s+bud[żz]etow|dochody\s+bud[żz]etu|deficyt\s+bud[żz]etow|d[łl]ug\s+publiczn|emisj[aei]\s+obligacji\s+pa[ńn]stw|przetarg\w*|zam[oó]wieni[ae]\s+publiczn|kontrakt\s+na\s+dostaw|przychody\s+sp[oó][łl]k|przejęcie\s+sp[oó][łl]k|fuzj[aei]\s+sp[oó][łl]ek|wycena\s+gie[łl]dow|wskaźnik\s+pmi|produkcj[aei]\s+przemys[łl]ow)\b/i;

const CLICKBAIT_WITHOUT_NUMBER_RE =
  /(?:^\s*(?:szok|pilne|alarm|hit|uwaga\s*!)|polacy\s+w[śs]ciekli|nie\s+uwierzysz|zaskakuj[ąa]ca\s+decyzja|wielka\s+zmiana\s+od\s+jutra|totalny\s+zwrot|dramatyczn[ae]\s+wie[śs]ci|koniec\s+z\s+tym)/i;

const CONSUMER_DIRECT_PRODUCT_RE =
  /\b(?:kont(?:o|a|em|ach)\s+(?:bankow|osobist|oszcz[ęe]dno[śs]ciow|maklersk)|ror\b|lokat\w*|kredyt\w*|hipote\w*|rat(?:a|y|ę)|rrso|kart(?:a|y|ę)\s+(?:kredytow|debetow|p[łl]atnicz)|blik\w*|uokik|ubezpiecz\w*|polis\w*|oc\b|ac\b|bik\b|podatek\s+belki|pit\b|emerytur\w*|sk[łl]adk\w*\s+zus)\b/i;

export function isMacroB2BOrClickbaitNoise(title: string, summary = ''): boolean {
  const { cleanTitle, combined, combinedLower } = normalizeGateTexts(title, summary);
  if (!cleanTitle) return true;

  const hasNumber = FACT_NUMBER_WITH_UNIT_RE.test(combined);
  FACT_NUMBER_WITH_UNIT_RE.lastIndex = 0;

  if (MACRO_B2B_NOISE_RE.test(combinedLower) && !CONSUMER_DIRECT_PRODUCT_RE.test(cleanTitle.toLowerCase())) {
    return true;
  }

  if (
    /\b(?:mld\s+z[łl]|miliard[óo]w\s+z[łl])\b/i.test(combinedLower) &&
    !CONSUMER_DIRECT_PRODUCT_RE.test(cleanTitle.toLowerCase())
  ) {
    return true;
  }

  if (CLICKBAIT_WITHOUT_NUMBER_RE.test(cleanTitle) && !hasNumber) {
    return true;
  }

  return false;
}

export function isCorporateFilingOrIrrelevantNoise(
  title: string,
  summary = '',
): boolean {
  const { titleLower, combinedLower } = normalizeGateTexts(title, summary);
  if (!titleLower) return true;

  if (HARD_CORPORATE_ESPI_PATTERNS.some((rx) => rx.test(combinedLower))) {
    return true;
  }

  // Format komunikatów giełdowych "Nazwa Spółki SA: ..." lub "Nazwa Spółki S.A.: ..."
  if (/^[A-Z0-9ĄĆĘŁŃÓŚŹŻ.\-&\s]{2,55}\s+(?:S\.?A\.?|SP\.?\s*Z\s*O\.?O\.?)\s*:/i.test(title.trim())) {
    return true;
  }

  if (isCorporateBankAnnouncementWithoutCustomerImpact(titleLower, combinedLower)) {
    return true;
  }

  if (isMacroB2BOrClickbaitNoise(title, summary)) {
    return true;
  }

  const stockCryptoCheck = checkControlledStockOrCryptoException(titleLower, combinedLower);
  if (stockCryptoCheck.isStockOrCrypto && !stockCryptoCheck.allowedByException) {
    return true;
  }

  // Czysta polityka / sport / rozrywka / sensacje kryminalne i obyczajowe bez przełożenia na finanse domowe, podatki, ZUS lub produkty
  const nonWalletNoise =
    /\b(partia\s+polityczna|kampania\s+wyborcza|sondaż\s+partyjny|sejmik|mecze?\s+piłki|liga\s+mistrzów|eurowizja|celebryt|festiwal\s+filmowy|policja\s+przeprowadziła\s+akcj|akcja\s+(?:policji|strażaków|ratunkowa|społeczna)|pod\s+śmietnikiem|znalezion\w*\s+gotówk|wypadek\s+drogowy|pożar\s+hali)\b/i.test(
      combinedLower,
    );

  if (nonWalletNoise) {
    const anchors = extractQualifiedFinancialAnchors(combinedLower);
    if (!anchors.hasStrongDirectAnchor) {
      return true;
    }
  }

  return false;
}

export function hasCatalogOrWalletRelevance(title: string, summary = ''): boolean {
  const { combinedLower } = normalizeGateTexts(title, summary);
  if (!combinedLower) return false;
  const { hasStrongDirectAnchor, hasWeakContextualAnchor } =
    extractQualifiedFinancialAnchors(combinedLower);
  return hasStrongDirectAnchor || hasWeakContextualAnchor;
}

const FACT_NUMBER_WITH_UNIT_RE =
  /\d+(?:[.,]\d+)?\s*(?:%|proc\.?|p\.p\.?|zł|pln|tys\.?|mln|mld|euro|eur|usd|lat|lata|mies\.?)/gi;
const FACT_DATE_RE =
  /\b(?:od\s+\d{1,2}\s+(?:stycznia|lutego|marca|kwietnia|maja|czerwca|lipca|sierpnia|września|października|listopada|grudnia)|od\s+202\d\s*r\.?|w\s+202\d\s*r\.?|202\d\s*r\.?)\b/gi;

function normalizeFactToken(token: string): string {
  return token
    .toLowerCase()
    .replace(/proc\.?/g, '%')
    .replace(/pln/g, 'zł')
    .replace(/\s+/g, '')
    .replace(/,/g, '.');
}

function extractFactTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  for (const match of text.matchAll(FACT_NUMBER_WITH_UNIT_RE)) {
    tokens.add(normalizeFactToken(match[0]));
  }
  for (const match of text.matchAll(FACT_DATE_RE)) {
    tokens.add(normalizeFactToken(match[0]));
  }
  return tokens;
}

function aiTitleAddsUnsupportedFacts(generatedTitle: string, evidenceText: string): boolean {
  const titleTokens = extractFactTokens(generatedTitle);
  if (titleTokens.size === 0) return false;
  const evidenceTokens = extractFactTokens(evidenceText);
  return Array.from(titleTokens).some((token) => !evidenceTokens.has(token));
}

export function validateAiTitleAgainstSource(params: {
  generatedTitle: string;
  sourceTitle?: string;
  evidenceText: string;
}): string | null {
  const generatedTitle = params.generatedTitle.trim();
  const sourceTitle = params.sourceTitle?.trim() || '';
  if (!generatedTitle) return sourceTitle || null;
  if (!aiTitleAddsUnsupportedFacts(generatedTitle, params.evidenceText)) {
    return generatedTitle;
  }
  if (sourceTitle && !aiTitleAddsUnsupportedFacts(sourceTitle, params.evidenceText)) {
    return sourceTitle;
  }
  return null;
}

function estimateNumberSignals(combined: string, facts: string[]) {
  const combinedTokens = extractFactTokens(combined);
  const factTokens = new Set<string>();
  for (const fact of facts) {
    for (const token of extractFactTokens(fact)) factTokens.add(token);
  }
  const hasAnyNumberWithUnit = combinedTokens.size > 0 || factTokens.size > 0;
  const hasMultipleNumbersOrDate =
    combinedTokens.size >= 2 || factTokens.size >= 2 || (() => {
      const result = FACT_DATE_RE.test(combined);
      FACT_DATE_RE.lastIndex = 0;
      return result;
    })();
  return {
    hasAnyNumberWithUnit,
    hasMultipleNumbersOrDate,
    uniqueNumbersCount: combinedTokens.size,
  };
}

export function scoreNewsCandidate(params: {
  title: string;
  summary?: string;
  facts?: string[];
  publishedAt?: string;
  offerFit?: NewsItem['offerFit'];
}): NewsGateEvaluation {
  const { cleanTitle, cleanSummary, cleanFacts, titleLower, combined, combinedLower } =
    normalizeGateTexts(params.title, params.summary, params.facts);

  if (isCorporateFilingOrIrrelevantNoise(cleanTitle, cleanSummary)) {
    return {
      accepted: false,
      rejectionReason: 'Odrzucono jako komunikat ESPI/EBI, giełda/krypto lub szum pozafinansowy.',
      matchedAnchors: [],
      hasControlledException: false,
      hasVerifiedNumbers: false,
      topicRelevanceScore: 1,
      contentDensityScore: -3,
      freshnessBonus: 0,
      calculatorOrCategoryFitBonus: 0,
      finalNewsScore: 0,
    };
  }

  const anchorResult = extractQualifiedFinancialAnchors(combinedLower);
  if (!anchorResult.hasStrongDirectAnchor && !anchorResult.hasWeakContextualAnchor) {
    return {
      accepted: false,
      rejectionReason: 'Brak jednoznacznej kotwicy finansowej, podatkowej, ZUS lub konsumenckiej.',
      matchedAnchors: [],
      hasControlledException: false,
      hasVerifiedNumbers: false,
      topicRelevanceScore: 2,
      contentDensityScore: -2,
      freshnessBonus: 0,
      calculatorOrCategoryFitBonus: 0,
      finalNewsScore: 0,
    };
  }

  const stockCryptoCheck = checkControlledStockOrCryptoException(titleLower, combinedLower);
  const numberSignals = estimateNumberSignals(combined, cleanFacts);
  const hasRealLead = Boolean(cleanSummary && cleanSummary.length >= 36);
  const hasClearWalletImpact =
    /\b(?:budżet\w*|rat(?:a|y|ę)|podatek\w*|składk\w*|oszczędnoś\w*|koszt\w*|opłat\w*|prowizj\w*|kar[aey]|zwrot\w*|zysk\w*|strac\w*|oprocentowan\w*|dochod\w*|emerytur\w*)\b/i.test(
      combinedLower,
    );

  // topicRelevanceScore (0..10)
  let topicRelevanceScore = anchorResult.hasStrongDirectAnchor ? 6 : 4;
  if (
    anchorResult.anchors.some((a) =>
      [
        'konto_bankowe',
        'karta_bankowa',
        'kredyt_finansowanie',
        'rata_kredytu',
        'lokata_oszczednosci',
        'ubezpieczenia',
        'podatki',
        'zus_skladki',
        'prawo_konsumenckie',
      ].includes(a),
    )
  ) {
    topicRelevanceScore += 2;
  }
  if (hasClearWalletImpact) topicRelevanceScore += 1;
  if (numberSignals.hasAnyNumberWithUnit) topicRelevanceScore += 1;
  topicRelevanceScore = Math.min(10, Math.max(3, topicRelevanceScore));

  // contentDensityScore (zgodne z wagami w specyfikacji + silniejsze odfiltrowanie pustych nagłówków)
  let contentDensityScore = 0;
  if (hasRealLead) {
    contentDensityScore += 3;
  } else {
    contentDensityScore -= 2;
  }

  if (numberSignals.hasAnyNumberWithUnit) {
    contentDensityScore += 3;
  } else if (
    /\b(?:kredyt|rat|lokat|oprocentow|podatek|pit|zus|składk|opłat|prowizj|ubezpiecz|oc\b|stopy|kar[aey])\b/i.test(
      combinedLower,
    )
  ) {
    contentDensityScore -= 2;
  }

  if (!hasRealLead && !numberSignals.hasAnyNumberWithUnit) {
    contentDensityScore -= 3;
  }

  if (numberSignals.hasMultipleNumbersOrDate) {
    contentDensityScore += 2;
    if (cleanFacts.length >= 2) {
      contentDensityScore += 1;
    }
  }

  if (hasClearWalletImpact) {
    contentDensityScore += 2;
  }

  const resolvedOfferFit =
    params.offerFit ??
    (() => {
      const catalog = getSyncCachedUnifiedCatalog();
      const { snapshot } = resolveOfferDecisionSyncFromCatalog({
        catalog,
        articleTitle: cleanTitle,
        articleSummary: cleanSummary,
      });
      return {
        score: snapshot.fitScore,
        status:
          snapshot.ctaMode === 'product_card'
            ? ('strong' as const)
            : snapshot.ctaMode === 'category_or_calculator_card'
            ? ('possible' as const)
            : ('informational' as const),
        ctaMode: snapshot.ctaMode,
        calculatorId: snapshot.calculatorId,
        categoryId: snapshot.categoryId,
        reason: snapshot.fitReason,
      };
    })();

  const hasCalcOrCategoryFit =
    resolvedOfferFit.ctaMode === 'category_or_calculator_card' ||
    resolvedOfferFit.ctaMode === 'product_card' ||
    Boolean(resolvedOfferFit.calculatorId) ||
    Boolean(resolvedOfferFit.categoryId);

  if (hasCalcOrCategoryFit) {
    contentDensityScore += 1;
  }

  const hasPromotionalFluff =
    /\b(?:sprawdź\s+naszą\s+ofertę|promocja\s+dla\s+każdego|najlepsza\s+okazja|kliknij\s+tutaj|dowiedz\s+się\s+więcej)\b/i.test(
      combinedLower,
    ) && !numberSignals.hasAnyNumberWithUnit;
  if (hasPromotionalFluff) {
    contentDensityScore -= 3;
  }

  // freshnessBonus (0..6)
  const publishedMs = params.publishedAt ? new Date(params.publishedAt).getTime() : NaN;
  let freshnessBonus = 0;
  if (Number.isFinite(publishedMs)) {
    const ageHours = Math.max(0, (Date.now() - publishedMs) / 3_600_000);
    if (ageHours < 12) freshnessBonus = 6;
    else if (ageHours < 36) freshnessBonus = 4;
    else if (ageHours < 72) freshnessBonus = 2;
  }

  // calculatorOrCategoryFitBonus (0..24 — ~25-30% łącznego wyniku „Short-Ready + RF24 Fit”)
  let calculatorOrCategoryFitBonus = 0;
  if (resolvedOfferFit.ctaMode === 'product_card') {
    calculatorOrCategoryFitBonus = 24;
  } else if (resolvedOfferFit.ctaMode === 'category_or_calculator_card') {
    calculatorOrCategoryFitBonus = resolvedOfferFit.calculatorId ? 20 : 14;
  }

  const finalNewsScore =
    topicRelevanceScore * 6 +
    contentDensityScore * 4 +
    freshnessBonus +
    calculatorOrCategoryFitBonus;

  return {
    accepted: true,
    matchedAnchors: anchorResult.anchors,
    hasControlledException: stockCryptoCheck.isStockOrCrypto && stockCryptoCheck.allowedByException,
    hasVerifiedNumbers: numberSignals.hasAnyNumberWithUnit,
    topicRelevanceScore,
    contentDensityScore,
    freshnessBonus,
    calculatorOrCategoryFitBonus,
    finalNewsScore,
  };
}

export function evaluateNewsGate(
  title: string,
  summary = '',
  facts: string[] = [],
  publishedAt?: string,
): NewsGateEvaluation {
  return scoreNewsCandidate({ title, summary, facts, publishedAt });
}

export function revalidateAiNewsCandidate(params: {
  id: string;
  title: string;
  sourceTitle?: string;
  summary?: string;
  facts?: unknown;
  link?: string;
  publisherName?: string;
  publishedAt?: string;
  viralScore?: unknown;
  viralReason?: unknown;
  source?: NewsItem['source'];
  defaultViralScore?: number;
  minViralScore?: number;
  fallbackViralReason?: string;
}): NewsItem | null {
  const generatedTitle = String(params.title || '').trim();
  if (!generatedTitle) return null;

  const rawSummary = String(params.summary || '').trim();
  const summary = isPlaceholderSummaryText(rawSummary) ? '' : rawSummary;

  const rawFacts = Array.isArray(params.facts)
    ? params.facts
        .filter((f): f is string => typeof f === 'string' && f.trim().length >= 8)
        .map((f) => f.trim())
        .slice(0, 4)
    : summary
    ? extractArticleFacts(summary, generatedTitle)
    : [];

  const title = validateAiTitleAgainstSource({
    generatedTitle,
    sourceTitle: params.sourceTitle,
    evidenceText: [params.sourceTitle || '', summary, ...rawFacts].filter(Boolean).join(' '),
  });
  if (!title) return null;

  const publishedAt =
    typeof params.publishedAt === 'string' && params.publishedAt.trim()
      ? params.publishedAt.trim()
      : new Date().toISOString();

  const gate = evaluateNewsGate(title, summary, rawFacts, publishedAt);
  if (!gate.accepted) {
    return null;
  }

  const scoreRaw = Number(params.viralScore);
  const minScore = params.minViralScore ?? 65;
  const viralScore = Number.isFinite(scoreRaw)
    ? Math.min(99, Math.max(minScore, Math.round(scoreRaw)))
    : params.defaultViralScore;

  const viralReason =
    typeof params.viralReason === 'string' && params.viralReason.trim()
      ? params.viralReason.trim()
      : params.fallbackViralReason;

  return {
    id: params.id,
    title,
    summary,
    link: String(params.link || 'https://www.bankier.pl').trim(),
    category: inferCategory(`${title} ${summary}`),
    publishedAt,
    source: params.source ?? 'google-search',
    publisherName:
      typeof params.publisherName === 'string' && params.publisherName.trim()
        ? params.publisherName.trim()
        : 'Bankier.pl',
    ...(rawFacts.length > 0 ? { articleFacts: rawFacts } : {}),
    contentStatus: summary ? 'ai-enriched' : 'title-only',
    hasVerifiedNumbers: gate.hasVerifiedNumbers,
    topicRelevanceScore: gate.topicRelevanceScore,
    contentDensityScore: gate.contentDensityScore,
    finalNewsScore: gate.finalNewsScore,
    ...(viralScore !== undefined ? { viralScore } : {}),
    ...(viralReason ? { viralReason } : {}),
  };
}

function inferCategory(text: string): BankierCategory {
  const lower = text.toLowerCase();
  if (/(kurs\s+(?:dolar|euro|franka|walut)|kantor|spread|przewalutowan|pln)/i.test(lower)) {
    return 'waluty';
  }
  if (/(firm|jdg|zus|vat|b2b|przedsiębiorc|podatek cit|leasing|ksef)/i.test(lower)) {
    return 'firma';
  }
  if (/(kredyt|rat|hipote|lokat|konto|oszczędno|karta\s+(?:kredytow|debetow|płatnicz|bankow)|stopy|oprocentow|ubezpiecz|polisa|\boc\b|\bac\b|\bbik\b|pożycz|obligac|inflac|nbp|rpp|rrso|uokik|podatek|pit|emeryt)/i.test(lower)) {
    return 'finanse';
  }
  if (/(wig|giełd|akcj|dywidend|kurs akcji|etf|gpw)/i.test(lower)) {
    return 'gielda';
  }
  return 'wiadomosci';
}

export function extractArticleFacts(text: string, title = ''): string[] {
  const clean = decodeHtmlEntities(text);
  if (!clean || isPlaceholderSummaryText(clean)) return [];

  const rawLines = clean
    .split(/\n+|\s*•\s*/)
    .map((line) => line.replace(/\s*\|\s*/g, ': ').replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const sentences: string[] = [];
  for (const line of rawLines) {
    const parts = line
      .split(/(?<=[.!?])\s+(?=[A-ZĄĆĘŁŃÓŚŹŻ0-9„"])/)
      .map((s) => s.trim())
      .filter((s) => {
        if (s.length > 260) return false;
        if (s.length >= 18) return true;
        return s.length >= 10 && SHORT_METRIC_RE.test(s);
      });
    sentences.push(...parts);
  }

  const numberRx =
    /\d+([.,]\d+)?\s*(%|proc\.?|p\.p\.|zł|pln|tys\.?|mln|mld|euro|eur|usd|lat|lata|mies\.?|dni|pkt)|\b(?:RRSO|WIBOR|WIRON|POLSTR|NBP|RPP|UOKiK|BIK|OC|AC|ZUS|PIT|VAT|KSeF)\b/i;

  const prioritized: string[] = [];
  const seen = new Set<string>();

  for (const s of sentences) {
    if (s.toLowerCase() === title.trim().toLowerCase()) continue;
    if (numberRx.test(s)) {
      const key = s.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        prioritized.push(s);
      }
    }
    if (prioritized.length >= 5) break;
  }

  return prioritized;
}

function scoreRssViralPotential(
  title: string,
  summary: string,
  facts: string[],
): {
  score: number;
  reason: string;
} {
  // NIGDY nie oceniaj tekstu zastępczego UI!
  const realSummary = isPlaceholderSummaryText(summary) ? '' : summary;
  const combined = `${title} ${realSummary} ${facts.join(' ')}`.toLowerCase();
  let score = realSummary ? 74 : 68;
  const reasons: string[] = [];

  if (/\d+([.,]\d+)?\s*(%|proc|zł|pln|tys|mln|mld|pkt)/i.test(combined) || facts.length > 0) {
    score += 11;
    reasons.push('konkretne liczby');
  } else if (/\d+/.test(title)) {
    score += 5;
  }

  if (
    /(kredyt|rat|hipote|konsolidac|lokat|oszczęd|oprocent|rrso|bank|konto|karta\s+(?:kredytow|debetow|płatnicz|bankow)|ubezpiecz|polisa|pożycz|leasing)/i.test(
      combined,
    )
  ) {
    score += 8;
    reasons.push('zgodność z ofertami portalu');
  }

  if (
    /(nbp|rpp|stopy|podwyżk|obniżk|inflac|podatek|pit|zus|emeryt|limit|kara|uokik|błąd|uwaga|strac|drożej|taniej|premia|zwrot|wyłudzen)/i.test(
      combined,
    )
  ) {
    score += 6;
    reasons.push('silny wpływ na portfel');
  }

  if (!realSummary) {
    score -= 4;
  }

  const bounded = Math.min(96, Math.max(62, score));
  const reason =
    reasons.length > 0
      ? `Selekcja tematów finansowych: ${reasons.join(' i ')}`
      : realSummary
      ? 'Aktualny temat finansowy i portfelowy'
      : 'Nagłówek tematyczny (lead i liczby zostaną pobrane po wyborze)';

  return { score: bounded, reason };
}

function isAntiBotOrJunkText(text: string): boolean {
  const lower = text.toLowerCase();
  return (
    lower.includes('just a moment') ||
    lower.includes('attention required') ||
    lower.includes('cloudflare') ||
    lower.includes('prosimy, odblokuj wyświetlanie reklam') ||
    lower.includes('wykryliśmy blokowanie reklam') ||
    lower.includes('włącz javascript') ||
    lower.includes('cookie') && lower.includes('akceptuj') && lower.length < 220
  );
}

const SHORT_METRIC_RE =
  /\d+(?:[.,]\d+)?\s*(?:%|proc\.?|p\.p\.|zł|pln|tys\.?|mln|mld|mies\.?|lat|lata|dni)\b/i;

function isNavOrBoilerplateParagraph(p: string): boolean {
  const singleLine = p.replace(/\s+/g, ' ').trim();
  if (singleLine.length < 22) return true;
  if (singleLine.length < 55 && !SHORT_METRIC_RE.test(singleLine)) return true;
  if (isAntiBotOrJunkText(singleLine)) return true;
  if (/^(giełda|najnowsze|zobacz też|czytaj również|reklama|materiał partnera|udostępnij|newsletter|subskrybuj|polityka prywatności|regulamin)/i.test(singleLine)) {
    return true;
  }
  // Wykryj zbitki menu nawigacji (dużo krótkich fraz z wielkiej litery bez kropek i bez liczb)
  const sentencesCount = (singleLine.match(/[.!?]/g) ?? []).length;
  if (sentencesCount === 0 && singleLine.length > 140 && !SHORT_METRIC_RE.test(singleLine)) return true;
  return false;
}

function extractCandidatesFromHtml(html: string): {
  candidates: string[];
  paragraphs: string[];
  metaDesc: string;
} {
  const candidates: string[] = [];

  // 1. JSON-LD (articleBody / description)
  const ldScripts = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
  for (const match of ldScripts) {
    try {
      const parsed = JSON.parse(match[1]) as Record<string, unknown>;
      const nodes = Array.isArray(parsed?.['@graph'])
        ? (parsed['@graph'] as Array<Record<string, unknown>>)
        : [parsed];
      for (const node of nodes) {
        if (typeof node?.description === 'string' && node.description.trim().length > 40) {
          candidates.push(decodeHtmlEntities(node.description));
        }
        if (typeof node?.articleBody === 'string' && node.articleBody.trim().length > 80) {
          candidates.push(decodeHtmlEntities(node.articleBody).slice(0, 2000));
        }
      }
    } catch {
      // ignore invalid JSON-LD
    }
  }

  // 2. Meta og:description / description
  const metaDescMatch =
    html.match(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:description["']/i) ||
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i);
  const metaDesc = metaDescMatch?.[1] ? decodeHtmlEntities(metaDescMatch[1]).replace(/\s+/g, ' ').trim() : '';
  if (metaDesc && metaDesc.length >= 40 && !isAntiBotOrJunkText(metaDesc)) {
    candidates.unshift(metaDesc);
  }

  // 3. Czyste akapity, listy <li> oraz tabele stawek <tr> z <article> lub całego HTML
  const cleanBodyHtml = html
    .replace(/<(script|style|noscript|nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
  const articleMatch = cleanBodyHtml.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
  const bodyScope = articleMatch ? articleMatch[1] : cleanBodyHtml;

  const paragraphs = [...bodyScope.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
    .map((m) => decodeHtmlEntities(m[1]).replace(/\s+/g, ' ').trim())
    .filter((p) => !isNavOrBoilerplateParagraph(p))
    .slice(0, 12);

  if (paragraphs.length > 0) {
    candidates.push(paragraphs.join('\n'));
  }

  const listItems = [...bodyScope.matchAll(/<li\b[^>]*>([\s\S]*?)<\/li>/gi)]
    .map((m) => decodeHtmlEntities(m[1]).replace(/\s+/g, ' ').trim())
    .filter((li) => li.length >= 18 && li.length <= 240 && SHORT_METRIC_RE.test(li) && !isAntiBotOrJunkText(li))
    .slice(0, 10);

  if (listItems.length > 0) {
    candidates.push(listItems.join('\n'));
  }

  const tableRows = [...bodyScope.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
    .map((m) => {
      const cells = [...m[1].matchAll(/<(?:th|td)\b[^>]*>([\s\S]*?)<\/(?:th|td)>/gi)]
        .map((c) => decodeHtmlEntities(c[1]).replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      return cells.join(': ');
    })
    .filter((row) => row.length >= 16 && row.length <= 220 && SHORT_METRIC_RE.test(row) && !isAntiBotOrJunkText(row))
    .slice(0, 10);

  if (tableRows.length > 0) {
    candidates.push(tableRows.join('\n'));
  }

  return { candidates, paragraphs, metaDesc };
}

function extractAmpHtmlUrl(html: string, baseUrl: string): string | null {
  const ampMatch =
    html.match(/<link[^>]+rel=["']amphtml["'][^>]+href=["']([^"']+)["']/i) ||
    html.match(/<link[^>]+href=["']([^"']+)["'][^>]+rel=["']amphtml["']/i);
  const raw = ampMatch?.[1]?.trim();
  if (!raw) return null;
  try {
    const resolved = new URL(raw, baseUrl).toString();
    return /^https?:\/\//i.test(resolved) && resolved !== baseUrl ? resolved : null;
  } catch {
    return null;
  }
}

export async function scrapeArticleLeadAndFacts(url: string): Promise<{
  summary?: string;
  facts: string[];
}> {
  if (!url || !/^https?:\/\//i.test(url)) {
    return { facts: [] };
  }
  const cleanUrl = unwrapPublisherUrl(url);
  // Google News /articles lub /rss/articles zwracają 429 z tego kontenera — nie marnujmy czasu
  if (isGoogleNewsUrl(cleanUrl)) {
    return { facts: [] };
  }

  const host = extractUrlHost(cleanUrl);
  if (host) {
    const blocked = blockedScrapeHostCache.get(host);
    if (blocked && Date.now() - blocked.blockedAt < BLOCKED_HOST_CACHE_TTL_MS) {
      return { facts: [] };
    }
  }

  try {
    const headers = {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'pl-PL,pl;q=0.9,en;q=0.8',
    };

    const res = await fetch(cleanUrl, {
      headers,
      redirect: 'follow',
      signal: AbortSignal.timeout(5500),
    });

    if (!res.ok) {
      if ((res.status === 403 || res.status === 429) && host) {
        blockedScrapeHostCache.set(host, {
          blockedAt: Date.now(),
          reason: `HTTP ${res.status}`,
        });
      }
      return { facts: [] };
    }

    const html = await res.text();
    if (!html || isAntiBotOrJunkText(html.slice(0, 1500))) {
      if (host && html && isAntiBotOrJunkText(html.slice(0, 1500))) {
        blockedScrapeHostCache.set(host, {
          blockedAt: Date.now(),
          reason: 'anti-bot / Cloudflare challenge',
        });
      }
      return { facts: [] };
    }

    const primaryExtracted = extractCandidatesFromHtml(html);
    const allCandidates = [...primaryExtracted.candidates];
    const allParagraphs = [...primaryExtracted.paragraphs];
    let bestMetaDesc = primaryExtracted.metaDesc;

    const initialFacts = extractArticleFacts(allCandidates.join('\n'));
    if (initialFacts.length < 2) {
      const ampUrl = extractAmpHtmlUrl(html, cleanUrl);
      if (ampUrl) {
        try {
          const ampRes = await fetch(ampUrl, {
            headers,
            redirect: 'follow',
            signal: AbortSignal.timeout(4000),
          });
          if (ampRes.ok) {
            const ampHtml = await ampRes.text();
            if (ampHtml && !isAntiBotOrJunkText(ampHtml.slice(0, 1500))) {
              const ampExtracted = extractCandidatesFromHtml(ampHtml);
              allCandidates.push(...ampExtracted.candidates);
              if (allParagraphs.length === 0) allParagraphs.push(...ampExtracted.paragraphs);
              if (!bestMetaDesc && ampExtracted.metaDesc) bestMetaDesc = ampExtracted.metaDesc;
            }
          }
        } catch {
          // Non-fatal AMP fallback failure
        }
      }
    }

    const combinedText = allCandidates
      .filter((c) => c && !isAntiBotOrJunkText(c) && !isPlaceholderSummaryText(c))
      .join('\n')
      .trim();

    if (!combinedText) {
      return { facts: [] };
    }

    const facts = extractArticleFacts(combinedText);
    const leadSummary = (bestMetaDesc && bestMetaDesc.length >= 50 ? bestMetaDesc : allParagraphs[0] || combinedText)
      .replace(/\s+/g, ' ')
      .slice(0, 380)
      .trim();

    return {
      summary: leadSummary || undefined,
      facts,
    };
  } catch {
    return { facts: [] };
  }
}

function getEnrichCacheKey(item: Pick<NewsItem, 'title' | 'link'>): string {
  return `${(item.link || '').trim().toLowerCase()}::${item.title.trim().toLowerCase()}`;
}

function extractXmlTextField(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const rec = value as Record<string, unknown>;
    if (typeof rec['#text'] === 'string') return rec['#text'];
  }
  return '';
}

function extractRssEntryRawContent(entry: Record<string, unknown>): {
  rawHtml: string;
  publisherFromSource?: string;
} {
  const candidates = [
    extractXmlTextField(entry['content:encoded']),
    extractXmlTextField(entry.content),
    extractXmlTextField(entry['media:description']),
    extractXmlTextField(entry['dc:description']),
    extractXmlTextField(entry.description),
  ]
    .map((s) => s.trim())
    .filter(Boolean);

  // Wybierz najbogatszą treść HTML/tekst (często content:encoded ma cały artykuł, podczas gdy description ma 1 zdanie)
  const richest = candidates.sort((a, b) => decodeHtmlEntities(b).length - decodeHtmlEntities(a).length)[0] || '';
  const sourceField = entry.source;
  const publisherFromSource =
    typeof sourceField === 'string'
      ? sourceField.trim()
      : sourceField && typeof sourceField === 'object' && typeof (sourceField as Record<string, unknown>)['#text'] === 'string'
      ? String((sourceField as Record<string, unknown>)['#text']).trim()
      : undefined;

  return { rawHtml: richest, publisherFromSource };
}

async function fetchRssXml(feed: FeedSourceConfig): Promise<NewsItem[]> {
  const res = await fetch(feed.url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; BankierFlowStudio/1.0)',
      Accept: 'application/rss+xml, application/xml, text/xml;q=0.9',
      'Cache-Control': 'no-cache',
    },
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  });

  if (!res.ok) {
    throw new Error(`RSS HTTP ${res.status}`);
  }

  const xml = await res.text();
  if (!xml.includes('<rss') && !xml.includes('<feed') && !xml.includes('<item')) {
    throw new Error('Odpowiedź nie jest kanałem RSS.');
  }

  const parsed = xmlParser.parse(xml) as {
    rss?: { channel?: { item?: unknown } };
  };

  const rawItems = parsed?.rss?.channel?.item;
  const list = Array.isArray(rawItems) ? rawItems : rawItems ? [rawItems] : [];

  const results: NewsItem[] = [];
  const seenTitles = new Set<string>();

  for (let i = 0; i < list.length; i++) {
    const entry = list[i] as Record<string, unknown>;
    const title = cleanPublisherTitle(extractXmlTextField(entry.title));
    if (!title || seenTitles.has(title.toLowerCase())) continue;
    seenTitles.add(title.toLowerCase());

    const { rawHtml, publisherFromSource } = extractRssEntryRawContent(entry);
    const link = unwrapPublisherUrl(extractXmlTextField(entry.link) || 'https://www.bankier.pl', rawHtml);
    const rawPub = extractXmlTextField(entry.pubDate);
    const parsedDate = rawPub ? new Date(rawPub) : new Date();
    const publishedAt = Number.isNaN(parsedDate.getTime())
      ? new Date().toISOString()
      : parsedDate.toISOString();

    const rawDescDecoded = decodeHtmlEntities(rawHtml);
    const escapedTitle = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const cleanedDesc = rawDescDecoded
      .replace(new RegExp(escapedTitle, 'gi'), '')
      .replace(/\b(?:Bankier\.pl|Money\.pl|Business Insider|Subiektywnie o Finansach|Cashless\.pl|Puls Biznesu)\b/gi, '')
      .trim();

    const singleLineSummary = cleanedDesc.replace(/\s+/g, ' ').trim();
    const hasRealSummary =
      singleLineSummary.length >= 36 &&
      !isPlaceholderSummaryText(singleLineSummary) &&
      !isAntiBotOrJunkText(singleLineSummary);

    const summary = hasRealSummary ? singleLineSummary.slice(0, 380) : '';
    const articleFacts = hasRealSummary ? extractArticleFacts(cleanedDesc, title) : [];
    const contentStatus: NewsItem['contentStatus'] = summary
      ? 'full'
      : 'title-only';

    const gate = evaluateNewsGate(title, summary, articleFacts, publishedAt);
    if (!gate.accepted) {
      continue;
    }

    const { score, reason } = scoreRssViralPotential(title, summary, articleFacts);

    results.push({
      id: `rss-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 5)}`,
      title,
      summary,
      link,
      category: inferCategory(`${title} ${summary}`),
      publishedAt,
      source: feed.sourceType,
      publisherName: publisherFromSource || feed.publisherName,
      ...(articleFacts.length > 0 ? { articleFacts } : {}),
      contentStatus,
      hasVerifiedNumbers: gate.hasVerifiedNumbers,
      topicRelevanceScore: gate.topicRelevanceScore,
      contentDensityScore: gate.contentDensityScore,
      finalNewsScore: gate.finalNewsScore,
      viralScore: score,
      viralReason: reason,
    });
  }

  return results;
}

async function preEnrichTopDirectItems(items: NewsItem[]): Promise<NewsItem[]> {
  // Dla źródeł z bezpośrednim URL (nie google news) spróbuj od razu dociągnąć lead + twarde liczby
  const directCandidates = items
    .filter(
      (item) =>
        item.link &&
        !/^https?:\/\/news\.google\.com\//i.test(item.link) &&
        (!item.articleFacts || item.articleFacts.length === 0 || !item.summary),
    )
    .slice(0, 6);

  if (directCandidates.length === 0) return items;

  const scrapedMap = new Map<string, { summary?: string; facts: string[] }>();
  await Promise.allSettled(
    directCandidates.map(async (item) => {
      const scraped = await scrapeArticleLeadAndFacts(item.link);
      if (scraped.summary || scraped.facts.length > 0) {
        scrapedMap.set(item.id, scraped);
      }
    }),
  );

  return items.map((item) => {
    const scraped = scrapedMap.get(item.id);
    if (!scraped) return item;

    const nextSummary =
      scraped.summary && scraped.summary.length > item.summary.length
        ? scraped.summary
        : item.summary;
    const nextFacts =
      scraped.facts.length > (item.articleFacts?.length ?? 0)
        ? scraped.facts
        : item.articleFacts ?? [];

    const { score, reason } = scoreRssViralPotential(
      item.title,
      nextSummary,
      nextFacts,
    );
    const gate = evaluateNewsGate(item.title, nextSummary, nextFacts, item.publishedAt);

    return {
      ...item,
      summary: nextSummary,
      ...(nextFacts.length > 0 ? { articleFacts: nextFacts } : {}),
      contentStatus: nextSummary ? 'full' : item.contentStatus,
      hasVerifiedNumbers: gate.hasVerifiedNumbers,
      topicRelevanceScore: gate.topicRelevanceScore,
      contentDensityScore: gate.contentDensityScore,
      finalNewsScore: gate.finalNewsScore,
      viralScore: score,
      viralReason: reason,
    };
  });
}

async function fetchFinanceAndBankierFromRssFallback(
  query?: string,
  options?: { bypassCache?: boolean; rotateUnseen?: boolean },
): Promise<NewsItem[]> {
  const bypassCache = Boolean(options?.bypassCache);
  const rotateUnseen = Boolean(options?.rotateUnseen);

  if (
    !query &&
    !bypassCache &&
    !rotateUnseen &&
    rssFallbackCache &&
    Date.now() - rssFallbackCache.fetchedAt < RSS_CACHE_TTL_MS
  ) {
    return rssFallbackCache.items;
  }

  const feedsToFetch: FeedSourceConfig[] = query
    ? [
        {
          url: `https://news.google.com/rss/search?q=site:bankier.pl+${encodeURIComponent(query)}&hl=pl&gl=PL&ceid=PL:pl`,
          sourceType: 'bankier-rss',
          publisherName: 'Bankier.pl',
          isGoogleNewsWrapper: true,
        },
        ...NEWS_FEED_SOURCES,
      ]
    : NEWS_FEED_SOURCES;

  const merged: NewsItem[] = [];
  const seen = new Set<string>();

  const settledBatches = await Promise.allSettled(
    feedsToFetch.map((feed) => fetchRssXml(feed)),
  );
  const feedBuckets = settledBatches
    .filter((r): r is PromiseFulfilledResult<NewsItem[]> => r.status === 'fulfilled')
    .map((r) => r.value.slice(0, 12));

  // Zbalansowane łączenie round-robin między źródłami, żeby żaden pojedynczy kanał nie zdominował puli
  let round = 0;
  while (merged.length < 48) {
    let pushedInRound = false;
    for (const bucket of feedBuckets) {
      if (round >= bucket.length) continue;
      const item = bucket[round];
      const key = item.title.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        merged.push(item);
        pushedInRound = true;
        if (merged.length >= 48) break;
      }
    }
    if (!pushedInRound) break;
    round += 1;
  }

  let finalItems = merged;
  if (query) {
    if (merged.length === 0) return [];
    const qNorm = normalizeStem(query);
    const qLower = query.toLowerCase();
    const directMatches = merged.filter((item) => {
      const hayLower = `${item.title} ${item.summary}`.toLowerCase();
      if (hayLower.includes(qLower)) return true;
      if (qNorm.length >= 4) {
        const stems = extractTopicStems(`${item.title} ${item.summary}`);
        return stems.has(qNorm);
      }
      return false;
    });
    // Brak trafień = uczciwa pusta lista zamiast całego nieprzefiltrowanego merged
    if (directMatches.length === 0) {
      return [];
    }
    finalItems = directMatches;
  }

  // Rozgrzej katalog ofert PRZED wstępną oceną i sortowaniem (brak pustego null po cold starcie)
  const preScored = await warmAndRankNewsByOfferFit(
    finalItems.filter((item) => evaluateNewsGate(item.title, item.summary, item.articleFacts, item.publishedAt).accepted),
  );

  // Deduplikacja tematyczna po rdzeniach słów PRZED pre-enrich i AI (1 najlepsza wersja na wydarzenie)
  const dedupedBeforeEnrich = dedupeNewsByTopicStems(preScored);

  // Wstępne wzbogacenie bezpośrednich artykułów po wstępnym rankingu (zamiast losowych 6 z round-robin)
  const preEnrichedAll = await preEnrichTopDirectItems(dedupedBeforeEnrich);

  // Ponowna pełna ocena na rozgrzanym katalogu + twarde odcięcie title-only bez liczb i szumu B2B/clickbait
  const rankedAll = await warmAndRankNewsByOfferFit(
    preEnrichedAll.filter((item) =>
      evaluateNewsGate(item.title, item.summary, item.articleFacts, item.publishedAt).accepted,
    ),
  );

  // Zasil pulę wiarygodnych, otwartych artykułów do Cross-Feed Fallback (Warstwa 2)
  const verifiedPoolCandidates = rankedAll.filter(
    (item) =>
      item.contentStatus !== 'title-only' &&
      Boolean(item.summary?.trim()) &&
      (item.articleFacts?.length ?? 0) > 0 &&
      !isGoogleNewsUrl(item.link),
  );
  if (verifiedPoolCandidates.length > 0) {
    recentVerifiedRssPool = {
      items: verifiedPoolCandidates,
      fetchedAt: Date.now(),
    };
  }

  // Twarde odrzucenie title-only bez liczb oraz szumu B2B/clickbait (bez fallbacku, lepiej mniej niż szum)
  finalItems = dedupeNewsByTopicStems(rankedAll).filter((item) => passesPreAiHardFilter(item));

  if (rotateUnseen && finalItems.length > 6 && lastServedTitles.size > 0) {
    const unseen = finalItems.filter(
      (item) => !lastServedTitles.has(item.title.trim().toLowerCase()),
    );
    if (unseen.length >= 4) {
      finalItems = [
        ...unseen,
        ...finalItems.filter((item) => lastServedTitles.has(item.title.trim().toLowerCase())),
      ];
    }
  }

  const top = finalItems.slice(0, 12);

  if (!query && top.length > 0) {
    rssFallbackCache = { items: top, fetchedAt: Date.now() };
  }

  return top;
}

async function curateFreshRssWithStandardGemini(
  candidates: NewsItem[],
  preferNewTitles: boolean,
): Promise<{ items: NewsItem[]; failoverNotice?: FailoverNotice } | null> {
  const rankedClean = await warmAndRankNewsByOfferFit(
    candidates.filter((c) => passesPreAiHardFilter(c)),
  );
  const cleanPool = dedupeNewsByTopicStems(rankedClean);
  if (cleanPool.length === 0) return null;

  // Preferuj w pierwszej kolejności artykuły z pełnym leadem i twardymi liczbami (Warstwa 3)
  const verifiedRich = cleanPool.filter(
    (c) => c.contentStatus !== 'title-only' && Boolean(c.summary?.trim()) && c.hasVerifiedNumbers,
  );
  const basePool = verifiedRich.length >= 4 ? verifiedRich : cleanPool;

  const unseenCandidates = preferNewTitles
    ? basePool.filter((c) => !lastServedTitles.has(c.title.trim().toLowerCase()))
    : basePool;
  const pool = (unseenCandidates.length >= 4 ? unseenCandidates : basePool).slice(0, 18);

  const todayIso = new Date().toISOString().slice(0, 10);
  const candidateLines = pool
    .map((item, idx) => {
      const leadInfo = item.summary ? `lead: "${item.summary.slice(0, 220)}"` : 'brak leadu w RSS';
      const factsInfo =
        item.articleFacts && item.articleFacts.length > 0
          ? ` | liczby: ${item.articleFacts.slice(0, 2).join('; ')}`
          : '';
      return `${idx}. [${item.publisherName || 'Finanse'} | wynik merytoryczny: ${item.finalNewsScore ?? 0} | ${item.publishedAt.slice(0, 16)}] "${item.title}" | ${leadInfo}${factsInfo}`;
    })
    .join('\n');

  const prompt = `Dzisiejsza data: ${todayIso}.
Poniżej znajduje się wstępnie przefiltrowana i oceniona pula artykułów dotyczących finansów domowych, bankowości, podatków, ZUS i prawa konsumenckiego.
Wybierz 6 NAJLEPSZYCH tematów pod krótkie wideo edukacyjno-poradnikowe:
- preferuj artykuły z pełnym leadem i twardymi liczbami (kwoty w PLN, procenty, stawki, progi, terminy),
- wybieraj tematy z jasnym skutkiem dla pieniędzy użytkownika (kredyt, rata, konto, karta bankowa, lokata, oszczędności, ubezpieczenie OC/AC, podatek PIT/Belki, ZUS, decyzje UOKiK),
- jeśli brak mocnego dopasowania do pojedynczego produktu, preferuj temat pasujący do kalkulatora lub kategorii porównawczej.

SUROWE ZASADY:
- NIE WYBIERAJ tematów spoza powyższej listy i odrzucaj czystą giełdę, kryptowaluty, dywidendy oraz komunikaty ESPI/EBI spółek.
- Jeśli kandydat ma "brak leadu w RSS", NIE WYMYŚLAJ liczb ani fikcyjnych dopisków — opisz krótko wyłącznie fakty z tytułu i ustaw "hasVerifiedNumbers": false.

Lista kandydatów:
${candidateLines}

Zwróć wyłącznie poprawny JSON — tablicę 6 obiektów:
- "index": liczba całkowita (indeks z listy)
- "title": chwytliwy, naturalny tytuł po polsku (oparty na wybranym artykule)
- "summary": zwięzłe podsumowanie (1–2 zdania wyłącznie z realnego leadu/tytułu, ZERO komunikatów o kliknięciu w artykuł)
- "hasVerifiedNumbers": boolean (true tylko jeśli tytuł lub lead zawiera realne liczby/procenty/kwoty)
- "viralScore": liczba całkowita 74-97
- "viralReason": krótkie uzasadnienie (max 14 słów), dlaczego zatrzyma widza w 0-2s`;

  try {
    const { data: response, failoverNotice } = await runBankierGeminiWithLiteFallback(
      `Selekcja 6 tematów finansowych z RSS (${todayIso})`,
      prompt,
      { scope: 'standard', useSearchTool: false },
    );

    const rawText = (response.text ?? '').trim();
    const jsonMatch = rawText.match(/\[[\s\S]*\]/);
    if (!jsonMatch) return null;
    const parsed = JSON.parse(jsonMatch[0]) as Array<Record<string, unknown>>;
    if (!Array.isArray(parsed) || parsed.length === 0) return null;

    const curated: NewsItem[] = [];
    const usedIndexes = new Set<number>();
    for (let i = 0; i < parsed.length && curated.length < 6; i++) {
      const row = parsed[i];
      const idxNum = Number(row.index);
      if (!Number.isInteger(idxNum) || idxNum < 0 || idxNum >= pool.length || usedIndexes.has(idxNum)) {
        continue;
      }
      const src = pool[idxNum];
      usedIndexes.add(idxNum);

      const hasRealSourceSummary = Boolean(src.summary && !isPlaceholderSummaryText(src.summary));
      const chosenSummary = hasRealSourceSummary ? src.summary : '';
      const candidateTitle = validateAiTitleAgainstSource({
        generatedTitle: String(row.title || ''),
        sourceTitle: src.title,
        evidenceText: [src.title, chosenSummary, ...(src.articleFacts ?? [])]
          .filter(Boolean)
          .join(' '),
      });
      if (!candidateTitle) continue;

      const combinedFacts =
        src.articleFacts && src.articleFacts.length > 0
          ? src.articleFacts
          : hasRealSourceSummary
          ? extractArticleFacts(chosenSummary, candidateTitle)
          : [];

      const revalidated = evaluateNewsGate(
        candidateTitle,
        chosenSummary,
        combinedFacts,
        src.publishedAt,
      );
      if (!revalidated.accepted) {
        continue;
      }

      const scoreRaw = Number(row.viralScore);
      const viralScore = Number.isFinite(scoreRaw)
        ? Math.min(98, Math.max(68, Math.round(scoreRaw)))
        : src.viralScore ?? 84;

      curated.push({
        id: `ai-rss-${Date.now()}-${curated.length}`,
        title: candidateTitle,
        summary: chosenSummary,
        link: src.link,
        category: inferCategory(`${candidateTitle} ${chosenSummary}`),
        publishedAt: src.publishedAt,
        source: src.source,
        publisherName: src.publisherName,
        ...(combinedFacts.length > 0 ? { articleFacts: combinedFacts } : {}),
        contentStatus: hasRealSourceSummary ? 'full' : 'title-only',
        hasVerifiedNumbers: revalidated.hasVerifiedNumbers,
        topicRelevanceScore: revalidated.topicRelevanceScore,
        contentDensityScore: revalidated.contentDensityScore,
        finalNewsScore: revalidated.finalNewsScore,
        viralScore,
        viralReason: String(row.viralReason || src.viralReason || '').trim(),
      });
    }

    if (curated.length === 0) return null;
    return { items: await warmAndRankNewsByOfferFit(dedupeNewsByTopicStems(curated)), failoverNotice };
  } catch {
    return null;
  }
}

const TOPIC_MATCH_STOPWORDS = new Set([
  'bank', 'banku', 'banki', 'bankow', 'nowa', 'nowy', 'nowe', 'oferta', 'oferty',
  'produkt', 'produkcie', 'osoba', 'osoby', 'osob', 'polska', 'polski', 'polakow',
  'przez', 'dla', 'oraz', 'ktory', 'ktora', 'ktore', 'wiec', 'bedzie', 'moze',
  'zmiany', 'zmiana', 'krotka', 'informacja', 'finansowy', 'finanse', 'alternatyw',
  'szukajacych', 'klient', 'klienta', 'klientow', 'roku', 'miesiac', 'zlotych',
]);

function normalizeStem(word: string): string {
  const clean = word
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
  if (clean.length <= 4) return clean;
  return clean.slice(0, Math.max(5, Math.min(clean.length, 7)));
}

function extractTopicStems(text: string): Set<string> {
  const normalized = text
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  const tokens = normalized.split(/[^a-z0-9]+/).filter((t) => t.length >= 4);
  const stems = new Set<string>();
  for (const tok of tokens) {
    if (TOPIC_MATCH_STOPWORDS.has(tok)) continue;
    stems.add(normalizeStem(tok));
  }
  return stems;
}

export function passesPreAiHardFilter(item: Pick<NewsItem, 'title' | 'summary' | 'articleFacts' | 'publishedAt' | 'contentStatus' | 'hasVerifiedNumbers'>): boolean {
  const gate = evaluateNewsGate(item.title, item.summary, item.articleFacts, item.publishedAt);
  if (!gate.accepted) return false;
  if (isMacroB2BOrClickbaitNoise(item.title, item.summary)) return false;
  const isTitleOnly =
    item.contentStatus === 'title-only' ||
    !item.summary?.trim() ||
    isPlaceholderSummaryText(item.summary);
  const hasNumbers = Boolean(item.hasVerifiedNumbers) || gate.hasVerifiedNumbers;
  // Twarda zasada: artykuły title-only bez zweryfikowanych liczb zawsze odpadają (brak fallbacku).
  if (isTitleOnly && !hasNumbers) return false;
  return true;
}

function itemQualityRank(item: NewsItem): number {
  let rank = (item.finalNewsScore ?? 0) * 10;
  if (item.contentStatus !== 'title-only' && item.summary?.trim()) rank += 500;
  if (item.hasVerifiedNumbers) rank += 300;
  if ((item.articleFacts?.length ?? 0) > 0) rank += Math.min(200, (item.articleFacts?.length ?? 0) * 50);
  if (item.link && !isGoogleNewsUrl(item.link)) rank += 120;
  return rank;
}

export function dedupeNewsByTopicStems(items: NewsItem[]): NewsItem[] {
  const ordered = [...items].sort((a, b) => itemQualityRank(b) - itemQualityRank(a));
  const kept: Array<{
    item: NewsItem;
    stems: Set<string>;
    institutionId: string | null;
  }> = [];

  for (const candidate of ordered) {
    const candStems = extractTopicStems(candidate.title);
    const candInst = extractInstitutionIdentity(candidate.title)?.providerId ?? null;
    const isDuplicate = kept.some((existing) => {
      if (existing.item.title.trim().toLowerCase() === candidate.title.trim().toLowerCase()) {
        return true;
      }
      if (candStems.size === 0 || existing.stems.size === 0) return false;
      let shared = 0;
      for (const s of candStems) {
        if (existing.stems.has(s)) shared += 1;
      }
      const minSize = Math.min(candStems.size, existing.stems.size);
      const overlap = shared / Math.max(1, minSize);
      if (candInst && existing.institutionId === candInst && shared >= 2 && overlap >= 0.4) {
        return true;
      }
      return shared >= 3 && overlap >= 0.5;
    });
    if (!isDuplicate) {
      kept.push({ item: candidate, stems: candStems, institutionId: candInst });
    }
  }

  return kept.map((k) => k.item);
}

export function findCrossFeedAlternativeForItem(
  rawItem: Pick<NewsItem, 'title' | 'summary' | 'link'>,
  pool: NewsItem[],
): NewsItem | null {
  const sourceText = `${rawItem.title} ${isPlaceholderSummaryText(rawItem.summary) ? '' : rawItem.summary}`.trim();
  const sourceInstitution = extractInstitutionIdentity(rawItem.title);
  const sourceStems = extractTopicStems(sourceText);
  if (sourceStems.size === 0 && !sourceInstitution) return null;

  let bestCandidate: NewsItem | null = null;
  let bestScore = 0;

  for (const candidate of pool) {
    if (!candidate.summary || isPlaceholderSummaryText(candidate.summary)) continue;
    if (!candidate.articleFacts || candidate.articleFacts.length === 0) continue;
    if (isGoogleNewsUrl(candidate.link)) continue;
    if (candidate.link && rawItem.link && candidate.link === rawItem.link) continue;

    const candText = `${candidate.title} ${candidate.summary} ${(candidate.articleFacts || []).join(' ')}`;
    const candInstitution = extractInstitutionIdentity(`${candidate.title} ${candidate.summary}`);
    if (sourceInstitution) {
      if (!candInstitution || candInstitution.providerId !== sourceInstitution.providerId) {
        continue;
      }
    }

    const candStems = extractTopicStems(candText);
    const shared = [...sourceStems].filter((s) => candStems.has(s));
    const minRequired = sourceInstitution ? 1 : 2;
    if (shared.length < minRequired) continue;

    const coverage = sourceStems.size > 0 ? shared.length / sourceStems.size : 0;
    if (!sourceInstitution && coverage < 0.34) continue;

    const score =
      shared.length * 20 +
      (sourceInstitution ? 35 : 0) +
      Math.round(coverage * 40) +
      Math.min(10, (candidate.articleFacts?.length ?? 0) * 3);

    if (score > bestScore) {
      bestScore = score;
      bestCandidate = candidate;
    }
  }

  return bestScore >= 45 ? bestCandidate : null;
}

export function parseManualArticleText(params: {
  title: string;
  rawText: string;
  url?: string;
  publisherName?: string;
}): NewsItem {
  const title = params.title.trim() || 'Własny artykuł finansowy';
  const cleanRaw = decodeHtmlEntities(params.rawText || '');
  const singleLineSummary = cleanRaw.replace(/\s+/g, ' ').trim().slice(0, 420);
  const articleFacts = extractArticleFacts(cleanRaw, title);
  const publishedAt = new Date().toISOString();
  const gate = evaluateNewsGate(title, singleLineSummary, articleFacts, publishedAt);
  const { score, reason } = scoreRssViralPotential(title, singleLineSummary, articleFacts);

  return rankNewsByOfferFit([
    {
      id: `manual-${Date.now()}`,
      title,
      summary: singleLineSummary,
      link: (params.url || '').trim(),
      category: inferCategory(`${title} ${singleLineSummary}`),
      publishedAt,
      source: 'manual',
      ...(params.publisherName ? { publisherName: params.publisherName } : {}),
      ...(articleFacts.length > 0 ? { articleFacts } : {}),
      contentStatus: singleLineSummary ? 'full' : 'title-only',
      hasVerifiedNumbers: gate.hasVerifiedNumbers,
      topicRelevanceScore: gate.topicRelevanceScore,
      contentDensityScore: gate.contentDensityScore,
      finalNewsScore: gate.finalNewsScore,
      viralScore: score,
      viralReason: reason,
    },
  ])[0];
}

export async function enrichNewsItem(
  rawItem: NewsItem,
): Promise<{ item: NewsItem; enriched: boolean; failoverNotice?: FailoverNotice }> {
  const cacheKey = getEnrichCacheKey(rawItem);
  const cached = enrichedArticleCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < ENRICH_CACHE_TTL_MS) {
    return { item: cached.item, enriched: true };
  }

  const hasEnoughFacts =
    !isPlaceholderSummaryText(rawItem.summary) &&
    (rawItem.articleFacts?.length ?? 0) >= 2 &&
    rawItem.contentStatus !== 'title-only';
  if (hasEnoughFacts) {
    return { item: rawItem, enriched: false };
  }

  // Krok 1: Spróbuj bezpośredniego odczytu strony artykułu (HTML meta/JSON-LD/akapity/listy/tabele/AMP)
  const scraped = await scrapeArticleLeadAndFacts(rawItem.link);
  const cleanOriginalSummary = isPlaceholderSummaryText(rawItem.summary) ? '' : rawItem.summary;

  if (scraped.summary && scraped.facts.length > 0) {
    const { score, reason } = scoreRssViralPotential(
      rawItem.title,
      scraped.summary,
      scraped.facts,
    );
    const gate = evaluateNewsGate(
      rawItem.title,
      scraped.summary,
      scraped.facts,
      rawItem.publishedAt,
    );
    const updated: NewsItem = {
      ...rawItem,
      summary: scraped.summary,
      articleFacts: scraped.facts,
      contentStatus: 'full',
      hasVerifiedNumbers: gate.hasVerifiedNumbers,
      topicRelevanceScore: gate.topicRelevanceScore,
      contentDensityScore: gate.contentDensityScore,
      finalNewsScore: gate.finalNewsScore,
      viralScore: score,
      viralReason: reason,
    };
    enrichedArticleCache.set(cacheKey, { item: updated, fetchedAt: Date.now() });
    return { item: updated, enriched: true };
  }

  // Krok 2 (Warstwa 2 — Cross-Feed Fallback): jeśli pierwotny link jest zablokowany (Google News / 403 / paywall),
  // spróbuj dopasować otwarty, zweryfikowany artykuł RSS o tym samym temacie i instytucji.
  const currentSummary = scraped.summary || cleanOriginalSummary;
  const currentFacts = scraped.facts.length > 0
    ? scraped.facts
    : rawItem.articleFacts ?? extractArticleFacts(currentSummary, rawItem.title);

  if (!currentSummary || currentFacts.length === 0) {
    let pool = recentVerifiedRssPool && Date.now() - recentVerifiedRssPool.fetchedAt < VERIFIED_POOL_CACHE_TTL_MS
      ? recentVerifiedRssPool.items
      : [];
    if (pool.length === 0) {
      await fetchFinanceAndBankierFromRssFallback().catch(() => []);
      pool = recentVerifiedRssPool?.items ?? [];
    }
    const crossFeedMatch = findCrossFeedAlternativeForItem(rawItem, pool);
    if (crossFeedMatch) {
      const altUpdated: NewsItem = {
        ...rawItem,
        summary: crossFeedMatch.summary,
        link: crossFeedMatch.link,
        publisherName: crossFeedMatch.publisherName || rawItem.publisherName,
        publishedAt: crossFeedMatch.publishedAt || rawItem.publishedAt,
        articleFacts: crossFeedMatch.articleFacts,
        contentStatus: 'full',
        hasVerifiedNumbers: crossFeedMatch.hasVerifiedNumbers,
        topicRelevanceScore: crossFeedMatch.topicRelevanceScore,
        contentDensityScore: crossFeedMatch.contentDensityScore,
        finalNewsScore: crossFeedMatch.finalNewsScore,
        viralScore: crossFeedMatch.viralScore ?? rawItem.viralScore,
        viralReason: crossFeedMatch.viralReason ?? rawItem.viralReason,
        resolvedFromAlternativeSource: {
          originalTitle: rawItem.title,
          ...(rawItem.link ? { originalLink: rawItem.link } : {}),
          fallbackPublisher: crossFeedMatch.publisherName || 'Otwarty kanał RSS',
          reason: `Pierwotne źródło nie udostępniło treści — pobrano zweryfikowane fakty z ${crossFeedMatch.publisherName || 'równoległego kanału RSS'}.`,
        },
      };
      enrichedArticleCache.set(cacheKey, { item: altUpdated, fetchedAt: Date.now() });
      return { item: altUpdated, enriched: true };
    }
  }

  // Fail closed: nie zastępuj niedostępnego artykułu odpowiedzią modelu bez źródła.
  const fallbackSummary = currentSummary;
  const fallbackFacts = currentFacts;
  const fallbackGate = evaluateNewsGate(
    rawItem.title,
    fallbackSummary,
    fallbackFacts,
    rawItem.publishedAt,
  );
  const sourceBackedItem: NewsItem = {
    ...rawItem,
    summary: fallbackSummary,
    ...(fallbackFacts.length > 0 ? { articleFacts: fallbackFacts } : {}),
    contentStatus: fallbackSummary ? (scraped.summary ? 'full' : rawItem.contentStatus) : 'title-only',
    hasVerifiedNumbers: fallbackGate.hasVerifiedNumbers,
    topicRelevanceScore: fallbackGate.topicRelevanceScore,
    contentDensityScore: fallbackGate.contentDensityScore,
    finalNewsScore: fallbackGate.finalNewsScore,
  };
  if (fallbackSummary.length < 36 || !fallbackGate.accepted) {
    return { item: sourceBackedItem, enriched: false };
  }
  enrichedArticleCache.set(cacheKey, { item: sourceBackedItem, fetchedAt: Date.now() });
  return { item: sourceBackedItem, enriched: false };

}

export async function fetchAiCuratedViralNews(
  forceRefresh = false,
): Promise<NewsFetchResult> {
  if (
    !forceRefresh &&
    aiCuratedCache &&
    Date.now() - aiCuratedCache.fetchedAt < CACHE_TTL_MS
  ) {
    lastServedTitles = new Set(
      aiCuratedCache.items.map((i) => i.title.trim().toLowerCase()),
    );
    return { mode: 'ai-viral-curated', items: aiCuratedCache.items };
  }

  // RSS-first: Gemini receives only facts already fetched from publisher feeds.
  const rssItems = await fetchFinanceAndBankierFromRssFallback(undefined, {
    bypassCache: forceRefresh,
    rotateUnseen: forceRefresh,
  }).catch((err) => {
    console.warn('[News RSS] Fetch failed:', err instanceof Error ? err.message : String(err));
    return [] as NewsItem[];
  });
  if (rssItems.length === 0) {
    return {
      mode: 'rss-fallback',
      items: [],
      fallbackNotice: 'HOLD: brak aktualnych artykułów ze źródeł RSS; nie uruchomiono selekcji AI bez źródeł.',
    };
  }
  const rssCurated = await curateFreshRssWithStandardGemini(rssItems, forceRefresh);
  const rssSelected = rssCurated?.items?.length
    ? rssCurated.items
    : await warmAndRankNewsByOfferFit(
        dedupeNewsByTopicStems(rssItems.filter((item) => passesPreAiHardFilter(item))).slice(0, 6),
      );
  aiCuratedCache = { items: rssSelected, fetchedAt: Date.now() };
  lastServedTitles = new Set(rssSelected.map((item) => item.title.trim().toLowerCase()));
  return {
    mode: rssCurated?.items?.length ? 'ai-viral-curated' : 'rss-fallback',
    items: rssSelected,
    ...(rssCurated?.failoverNotice ? { failoverNotice: rssCurated.failoverNotice } : {}),
    fallbackNotice: rssCurated?.items?.length
      ? 'Tematy wybrane przez Gemini wyłącznie z pobranych i zwalidowanych artykułów RSS.'
      : 'Użyto zwalidowanej listy RSS; selekcja AI niedostępna. Bez wyszukiwania bez źródeł.',
  };

}

export async function searchBankierNewsWithGemini(
  query: string,
): Promise<NewsFetchResult> {
  const rssResults = await fetchFinanceAndBankierFromRssFallback(query).catch((err) => {
    console.warn('[News RSS Search] Fetch failed:', err instanceof Error ? err.message : String(err));
    return [] as NewsItem[];
  });
  if (rssResults.length === 0) {
    return {
      mode: 'rss-fallback',
      items: [],
      fallbackNotice: 'HOLD: brak wyników w kanałach RSS dla podanej frazy.',
    };
  }
  const curated = await curateFreshRssWithStandardGemini(rssResults, false);
  const finalResults = curated?.items?.length
    ? curated.items
    : await warmAndRankNewsByOfferFit(
        dedupeNewsByTopicStems(rssResults.filter((item) => passesPreAiHardFilter(item))),
      );
  return {
    mode: curated?.items?.length ? 'ai-viral-curated' : 'rss-fallback',
    items: finalResults,
    ...(curated?.failoverNotice ? { failoverNotice: curated.failoverNotice } : {}),
    fallbackNotice: curated?.items?.length
      ? 'Wyniki wybrane z pobranych i zwalidowanych artykułów RSS.'
      : 'Użyto zwalidowanych wyników RSS bez generowania faktów przez AI.',
  };

}
