import { ThinkingLevel } from '@google/genai';
import { XMLParser } from 'fast-xml-parser';
import {
  type BankierCategory,
  type FailoverNotice,
  type NewsItem,
} from '../src/types.ts';
import {
  formatReadableGeminiError,
  isQuotaOrAuthError,
  runWithGeminiFailover,
  shouldFallbackToLiteModel,
} from './gemini.ts';
import {
  getSyncCachedUnifiedCatalog,
  resolveOfferDecisionSyncFromCatalog,
} from './offerDecision.ts';

async function runBankierGeminiWithLiteFallback(
  contextSummary: string,
  contents: string,
  options: { scope: 'standard' | 'search'; useSearchTool?: boolean },
) {
  // For RSS curation without Google Search, Flash Lite is fast (~1-2s) and avoids 504 deadlines.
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
            tools: [{ googleSearch: {} }],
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
          config: { tools: [{ googleSearch: {} }] },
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

const CACHE_TTL_MS = 30 * 60 * 1000;
const RSS_CACHE_TTL_MS = 5 * 60 * 1000;
const ENRICH_CACHE_TTL_MS = 60 * 60 * 1000;

let aiCuratedCache: { items: NewsItem[]; fetchedAt: number } | null = null;
let rssFallbackCache: { items: NewsItem[]; fetchedAt: number } | null = null;
const enrichedArticleCache = new Map<string, { item: NewsItem; fetchedAt: number }>();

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

function annotateOfferFit(items: NewsItem[]): NewsItem[] {
  const catalog = getSyncCachedUnifiedCatalog();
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

    return {
      ...item,
      offerFit: {
        score,
        status,
        ctaMode: snapshot.ctaMode,
        ...(snapshot.categoryId
          ? { offerCategory: snapshot.categoryId as NewsItem['offerFit'] extends infer T ? T extends { offerCategory?: infer C } ? C : never : never }
          : {}),
        offerTitle: snapshot.displayLabel,
        ...(snapshot.categoryId ? { categoryId: snapshot.categoryId } : {}),
        ...(snapshot.calculatorId ? { calculatorId: snapshot.calculatorId } : {}),
        ...(snapshot.canonicalUrl ? { canonicalUrl: snapshot.canonicalUrl } : {}),
        displayLabel: snapshot.displayLabel,
        sourceVersion: snapshot.sourceVersion,
        reason: snapshot.fitReason,
      },
    };
  });
}

function softlyRankByOfferFit(items: NewsItem[]): NewsItem[] {
  return [...items].sort((a, b) => {
    const aBonus = Math.min(10, Math.round((a.offerFit?.score ?? 0) / 10));
    const bBonus = Math.min(10, Math.round((b.offerFit?.score ?? 0) / 10));
    return (b.viralScore ?? 0) + bBonus - ((a.viralScore ?? 0) + aBonus);
  });
}

export function rankNewsByOfferFit(items: NewsItem[]): NewsItem[] {
  return softlyRankByOfferFit(annotateOfferFit(items));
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
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanPublisherTitle(rawTitle: string): string {
  return decodeHtmlEntities(rawTitle)
    .replace(/\s*[-–|]\s*(Bankier\.pl|Money\.pl|Business Insider|Subiektywnie o Finansach|Cashless\.pl|Puls Biznesu|PB\.pl)\s*$/i, '')
    .trim();
}

export function isCorporateFilingOrIrrelevantNoise(
  title: string,
  summary = '',
): boolean {
  const combined = `${title} ${summary}`.toLowerCase();

  // Twarda blokada komunikatów korporacyjnych ESPI/EBI, KRS, WZA, akcjonariatu i przetargów giełdowych
  const corporateEsbiPatterns: RegExp[] = [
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
    /\b(?:elektrycznych\s+zespołów\s+trakcyjnych|wybór\s+oferty\s+najkorzystniejszej|zawarcie\s+istotnej\s+umowy\s+dostaw)\b/i,
  ];

  if (corporateEsbiPatterns.some((rx) => rx.test(combined))) {
    return true;
  }

  // Format komunikatów giełdowych "Nazwa Spółki SA: ..." lub "Nazwa Spółki S.A.: ..."
  if (/^[A-Z0-9ĄĆĘŁŃÓŚŹŻ.\-&\s]{2,55}\s+(?:S\.?A\.?|SP\.?\s*Z\s*O\.?O\.?)\s*:/i.test(title.trim())) {
    return true;
  }

  // Czysta polityka / sport / rozrywka bez przełożenia na finanse domowe, podatki, ZUS lub oferty
  const nonWalletNoise =
    /\b(partia\s+polityczna|kampania\s+wyborcza|sondaż\s+partyjny|sejmik|mecze?\s+piłki|liga\s+mistrzów|eurowizja|celebryt|festiwal\s+filmowy)\b/i.test(
      combined,
    );
  const hasFinancialAnchor =
    /(kredyt|rata|hipote|pożycz|lokat|konto|karta|ubezpiecz|polisa|oc\b|ac\b|podatek|zus|pit|cit|vat|inflac|nbp|stopy|oprocentow|rrso|bank|pieniądz|budżet|rachunek|emeryt|bik|leasing|oszczęd|portfel|złot|ceny|opłat|prowizj)/i.test(
      combined,
    );

  if (nonWalletNoise && !hasFinancialAnchor) {
    return true;
  }

  return false;
}

export function hasCatalogOrWalletRelevance(title: string, summary = ''): boolean {
  const combined = `${title} ${summary}`.toLowerCase();

  // Sito musi mieć konkretny temat finansowy. Ogólne słowa typu „ceny”, „firma”,
  // „opłaty”, „paliwo” lub „podróż” nie wystarczają, bo przepuszczały dużo newsów
  // bez zastosowania dla kredytu, konta, pożyczki, oszczędzania lub kalkulatora.
  const coreFinancialTopic =
    /(?:\bkont\w*\b|\bror\b|\bbank\w*\b|\bkart\w*\b|\bblik\b|\bprzelew\w*\b|\bkredyt\w*\b|\brat\w*\b|\bhipotek\w*\b|\bpożycz\w*\b|\bchwilówk\w*\b|\bkonsolidac\w*\b|\brefinans\w*\b|\brrso\b|\bbik\b|\bdepozyt\w*\b|\blok\w*\b|\boszczęd\w*\b|\boprocent\w*\b|\bobligac\w*\b|\bike\b|\bikze\b|\boipe\b|\bppk\b|\bubezpiecz\w*\b|\bpolis\w*\b|\boc\b|\bac\b|\bnnw\b|\bskładk\w*\b|\bodszkodow\w*\b|\bufg\b|\bzus\b|\bpit\b|\bcit\b|\bvat\b|\bksef\b|\bpodatek\w*\b|\binflac\w*\b|\bnbp\b|\brpp\b|\bstop\w*\s+procent\w*\b|\bwibor\b|\bwiron\b|\bpolstr\b|\bwalut\w*\b|\beuro\b|\bdolar\w*\b|\bfrank\w*\b|\bchf\b|\bkrypto\w*\b|\bbitcoin\b|\bgiełd\w*\b|\bakcj\w*\b|\betf\b|\bdywidend\w*\b)/i.test(
      combined,
    );

  if (coreFinancialTopic) return true;

  // Słabsze sygnały są akceptowane wyłącznie razem z kotwicą finansową.
  const weakConsumerTopic =
    /(?:\bceny\b|\bdrożyzn\w*\b|\bopłat\w*\b|\brachunk\w*\b|\bprąd\b|\bgaz\b|\bpaliw\w*\b|\babonament\w*\b|\bmieszkan\w*\b|\bnieruchomo\w*\b|\bdeweloper\w*\b|\bfirm\w*\b|\bjdg\b|\bprzedsiębiorc\w*\b|\bemeryt\w*\b|\brent\w*\b|\bwynagrodzen\w*\b|\bpensj\w*\b|\bportfel\w*\b|\boszust\w*\b|\bwyłudzen\w*\b|\bkradzież\w*\b|\buokik\b)/i.test(
      combined,
    );
  const supportingFinancialAnchor =
    /(?:\bbank\w*\b|\bkonto\w*\b|\bkredyt\w*\b|\bpożycz\w*\b|\brat\w*\b|\bkart\w*\b|\bprzelew\w*\b|\boprocent\w*\b|\bskładk\w*\b|\bzus\b|\bpit\b|\bvat\b|\bpodatek\w*\b|\bubezpiecz\w*\b|\binflac\w*\b|\bnbp\b|\bstop\w*\b|\bwalut\w*\b)/i.test(
      combined,
    );

  return weakConsumerTopic && supportingFinancialAnchor;
}

function inferCategory(text: string): BankierCategory {
  const lower = text.toLowerCase();
  if (/(dolar|euro|frank|chf|usd|eur|walut|kurs złotego|pln)/i.test(lower)) {
    return 'waluty';
  }
  if (/(firm|jdg|zus|vat|b2b|przedsiębiorc|biznes|podatek cit|leasing|ksef)/i.test(lower)) {
    return 'firma';
  }
  if (/(kredyt|rata|hipote|lokat|konto|oszczędno|karta|gotówk|stopy|oprocentow|ubezpiecz|polisa|\boc\b|\bac\b|\bbik\b|pożycz|obligac|inflac|nbp|rpp|rrso|uokik)/i.test(lower)) {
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

  const sentences = clean
    .split(/(?<=[.!?])\s+(?=[A-ZĄĆĘŁŃÓŚŹŻ0-9„"])/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 22 && s.length <= 260);

  const numberRx =
    /\d+([.,]\d+)?\s*(%|proc\.?|p\.p\.|zł|pln|tys\.?|mln|mld|euro|eur|usd|lat|lata|mies|dni|pkt)|\b(?:RRSO|WIBOR|WIRON|POLSTR|NBP|RPP|UOKiK|BIK|OC|AC|ZUS|PIT|VAT|KSeF)\b/i;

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
    /(kredyt|rata|hipote|konsolidac|lokat|oszczęd|oprocent|rrso|bank|konto|karta|ubezpiecz|polisa|\boc\b|\bac\b|\bbik\b|pożycz|leasing)/i.test(
      combined,
    )
  ) {
    score += 8;
    reasons.push('zgodność z ofertami portalu');
  }

  if (
    /(nbp|rpp|stopy|podwyżk|obniżk|inflac|podatek|zus|emeryt|limit|kara|uokik|błąd|uwaga|strac|drożej|taniej|premia|zwrot|wyłudzen)/i.test(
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

function isNavOrBoilerplateParagraph(p: string): boolean {
  if (p.length < 55) return true;
  if (isAntiBotOrJunkText(p)) return true;
  if (/^(giełda|najnowsze|zobacz też|czytaj również|reklama|materiał partnera|udostępnij|newsletter|subskrybuj)/i.test(p)) {
    return true;
  }
  // Wykryj zbitki menu nawigacji (dużo krótkich fraz z wielkiej litery bez kropek)
  const sentencesCount = (p.match(/[.!?]/g) ?? []).length;
  if (sentencesCount === 0 && p.length > 140) return true;
  return false;
}

export async function scrapeArticleLeadAndFacts(url: string): Promise<{
  summary?: string;
  facts: string[];
}> {
  if (!url || !/^https?:\/\//i.test(url)) {
    return { facts: [] };
  }
  // Google News /articles lub /rss/articles zwracają 429 z tego kontenera — nie marnujmy czasu
  if (/^https?:\/\/news\.google\.com\//i.test(url)) {
    return { facts: [] };
  }

  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'pl-PL,pl;q=0.9,en;q=0.8',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(5500),
    });

    if (!res.ok) {
      return { facts: [] };
    }

    const html = await res.text();
    if (!html || isAntiBotOrJunkText(html.slice(0, 1500))) {
      return { facts: [] };
    }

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
            candidates.push(decodeHtmlEntities(node.articleBody).slice(0, 1600));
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
    const metaDesc = metaDescMatch?.[1] ? decodeHtmlEntities(metaDescMatch[1]) : '';
    if (metaDesc && metaDesc.length >= 40 && !isAntiBotOrJunkText(metaDesc)) {
      candidates.unshift(metaDesc);
    }

    // 3. Czyste akapity z <article> lub całego HTML po wycięciu script/style/nav/footer
    const cleanBodyHtml = html
      .replace(/<(script|style|noscript|nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');
    const articleMatch = cleanBodyHtml.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i);
    const bodyScope = articleMatch ? articleMatch[1] : cleanBodyHtml;
    const paragraphs = [...bodyScope.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)]
      .map((m) => decodeHtmlEntities(m[1]))
      .filter((p) => !isNavOrBoilerplateParagraph(p))
      .slice(0, 10);

    if (paragraphs.length > 0) {
      candidates.push(paragraphs.join(' '));
    }

    const combinedText = candidates
      .filter((c) => c && !isAntiBotOrJunkText(c) && !isPlaceholderSummaryText(c))
      .join(' ')
      .trim();

    if (!combinedText) {
      return { facts: [] };
    }

    const facts = extractArticleFacts(combinedText);
    const leadSummary = (metaDesc && metaDesc.length >= 50 ? metaDesc : paragraphs[0] || combinedText)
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
    const title = cleanPublisherTitle(String(entry.title || ''));
    if (!title || seenTitles.has(title.toLowerCase())) continue;
    seenTitles.add(title.toLowerCase());

    const link = String(entry.link || 'https://www.bankier.pl').trim();
    const rawPub = String(entry.pubDate || '');
    const parsedDate = rawPub ? new Date(rawPub) : new Date();
    const publishedAt = Number.isNaN(parsedDate.getTime())
      ? new Date().toISOString()
      : parsedDate.toISOString();

    const rawDesc = decodeHtmlEntities(String(entry.description || ''));
    const escapedTitle = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const cleanedDesc = rawDesc
      .replace(new RegExp(escapedTitle, 'gi'), '')
      .replace(/\b(?:Bankier\.pl|Money\.pl|Business Insider|Subiektywnie o Finansach|Cashless\.pl|Puls Biznesu)\b/gi, '')
      .trim();

    if (isCorporateFilingOrIrrelevantNoise(title, cleanedDesc)) {
      continue;
    }
    if (!hasCatalogOrWalletRelevance(title, cleanedDesc)) {
      continue;
    }

    const hasRealSummary =
      cleanedDesc.length >= 36 && !isPlaceholderSummaryText(cleanedDesc) && !isAntiBotOrJunkText(cleanedDesc);

    const summary = hasRealSummary ? cleanedDesc.slice(0, 360) : '';
    const articleFacts = summary ? extractArticleFacts(summary, title) : [];
    const contentStatus: NewsItem['contentStatus'] = summary
      ? 'full'
      : 'title-only';

    const { score, reason } = scoreRssViralPotential(title, summary, articleFacts);

    results.push({
      id: `rss-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 5)}`,
      title,
      summary,
      link,
      category: inferCategory(`${title} ${summary}`),
      publishedAt,
      source: feed.sourceType,
      publisherName: feed.publisherName,
      ...(articleFacts.length > 0 ? { articleFacts } : {}),
      contentStatus,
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

    return {
      ...item,
      summary: nextSummary,
      ...(nextFacts.length > 0 ? { articleFacts: nextFacts } : {}),
      contentStatus: nextSummary ? 'full' : item.contentStatus,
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
  if (query && merged.length > 0) {
    const qLower = query.toLowerCase();
    const directMatches = merged.filter(
      (item) =>
        item.title.toLowerCase().includes(qLower) ||
        item.summary.toLowerCase().includes(qLower),
    );
    if (directMatches.length > 0) {
      finalItems = directMatches;
    }
  }

  // Wstępne wzbogacenie bezpośrednich artykułów zanim posortujemy listę końcową
  const preEnrichedAll = await preEnrichTopDirectItems(finalItems);

  // Sort by freshness + verified lead/numbers + viralScore
  preEnrichedAll.sort((a, b) => {
    const aTime = new Date(a.publishedAt).getTime() || 0;
    const bTime = new Date(b.publishedAt).getTime() || 0;
    const aFreshBonus = Date.now() - aTime < 36 * 3600 * 1000 ? 6 : 0;
    const bFreshBonus = Date.now() - bTime < 36 * 3600 * 1000 ? 6 : 0;
    const aContentBonus = (a.articleFacts?.length ?? 0) > 0 ? 14 : a.summary ? 8 : -8;
    const bContentBonus = (b.articleFacts?.length ?? 0) > 0 ? 14 : b.summary ? 8 : -8;
    const diff =
      (b.viralScore ?? 0) +
      bFreshBonus +
      bContentBonus -
      ((a.viralScore ?? 0) + aFreshBonus + aContentBonus);
    if (diff !== 0) return diff;
    return bTime - aTime;
  });

  finalItems = preEnrichedAll;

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

  const top = finalItems.slice(0, 20);

  if (!query && top.length > 0) {
    rssFallbackCache = { items: top, fetchedAt: Date.now() };
  }

  return top;
}

async function curateFreshRssWithStandardGemini(
  candidates: NewsItem[],
  preferNewTitles: boolean,
): Promise<{ items: NewsItem[]; failoverNotice?: FailoverNotice } | null> {
  const cleanPool = candidates.filter(
    (c) =>
      !isCorporateFilingOrIrrelevantNoise(c.title, c.summary) &&
      hasCatalogOrWalletRelevance(c.title, c.summary),
  );
  if (cleanPool.length === 0) return null;

  const unseenCandidates = preferNewTitles
    ? cleanPool.filter((c) => !lastServedTitles.has(c.title.trim().toLowerCase()))
    : cleanPool;
  const pool = (unseenCandidates.length >= 6 ? unseenCandidates : cleanPool).slice(0, 18);

  const todayIso = new Date().toISOString().slice(0, 10);
  const candidateLines = pool
    .map((item, idx) => {
      const leadInfo = item.summary ? `lead: "${item.summary.slice(0, 220)}"` : 'brak leadu w RSS';
      const factsInfo =
        item.articleFacts && item.articleFacts.length > 0
          ? ` | liczby: ${item.articleFacts.slice(0, 2).join('; ')}`
          : '';
      return `${idx}. [${item.publisherName || 'Finanse'} | ${item.publishedAt.slice(0, 16)}] "${item.title}" | ${leadInfo}${factsInfo}`;
    })
    .join('\n');

  const prompt = `Dzisiejsza data: ${todayIso}.
Poniżej znajduje się lista świeżych artykułów finansowych i konsumenckich z polskich mediów (Bankier.pl, Money.pl, Business Insider, Subiektywnie o Finansach).
Wybierz 6 NAJLEPSZYCH tematów pod Viral Shorts (YouTube Shorts / Reels / TikTok) pasujących do całego katalogu ofert:
- bankowość, konta osobiste i firmowe, karty, kredyty (hipoteczne, gotówkowe, konsolidacyjne, samochodowe), pożyczki,
- lokaty, oszczędności, obligacje, NBP/RPP, inflacja,
- UBEZPIECZENIA (OC/AC, mieszkaniowe, zdrowotne, na życie, podróżne),
- BIK, płatności odroczone BNPL, podatki, ZUS, leasing, opłaty i portfel Polaków.

SUROWE ZASADY:
- BEZWZGLĘDNIE ODRZUCAJ komunikaty giełdowo-korporacyjne ESPI/EBI (zmiany statutu spółki, rezygnacje z rady nadzorczej, wykazy akcjonariuszy, WZA, rejestracje sądowe, przetargi taborowe) oraz czystą politykę niezwiązaną z portfelem.
- Preferuj kandydatów posiadających już konkretny lead i twarde liczby.
- Jeśli kandydat nie ma leadu w RSS ("brak leadu w RSS"), NIE WYMYŚLAJ liczb ani zdań zachęcających do kliknięcia w link — zwróć krótki opis oparty wyłącznie na faktach z tytułu i ustaw "hasVerifiedNumbers": false.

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
      const src =
        Number.isInteger(idxNum) && idxNum >= 0 && idxNum < pool.length && !usedIndexes.has(idxNum)
          ? pool[idxNum]
          : pool.find((_, pIdx) => !usedIndexes.has(pIdx));
      if (!src) continue;
      const srcIdx = pool.indexOf(src);
      usedIndexes.add(srcIdx);

      const candidateTitle = String(row.title || src.title).trim();
      const rawAiSummary = String(row.summary || '').trim();
      const chosenSummary =
        src.summary && !isPlaceholderSummaryText(src.summary)
          ? src.summary
          : !isPlaceholderSummaryText(rawAiSummary)
          ? rawAiSummary
          : '';

      if (isCorporateFilingOrIrrelevantNoise(candidateTitle, chosenSummary)) {
        continue;
      }

      const combinedFacts =
        src.articleFacts && src.articleFacts.length > 0
          ? src.articleFacts
          : extractArticleFacts(chosenSummary, candidateTitle);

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
        contentStatus: chosenSummary ? 'full' : 'title-only',
        viralScore,
        viralReason: String(row.viralReason || src.viralReason || '').trim(),
      });
    }

    if (curated.length === 0) return null;
    curated.sort((a, b) => (b.viralScore ?? 0) - (a.viralScore ?? 0));
    return { items: curated, failoverNotice };
  } catch {
    return null;
  }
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

  // Krok 1: Spróbuj bezpośredniego odczytu strony artykułu (HTML meta/JSON-LD/akapity)
  const scraped = await scrapeArticleLeadAndFacts(rawItem.link);
  const cleanOriginalSummary = isPlaceholderSummaryText(rawItem.summary) ? '' : rawItem.summary;

  if (scraped.summary && scraped.facts.length > 0) {
    const { score, reason } = scoreRssViralPotential(
      rawItem.title,
      scraped.summary,
      scraped.facts,
    );
    const updated: NewsItem = {
      ...rawItem,
      summary: scraped.summary,
      articleFacts: scraped.facts,
      contentStatus: 'full',
      viralScore: score,
      viralReason: reason,
    };
    enrichedArticleCache.set(cacheKey, { item: updated, fetchedAt: Date.now() });
    return { item: updated, enriched: true };
  }

  // Krok 2: Jeśli strona docelowa zablokowała scraping (np. Cloudflare 403 Bankier.pl / Google News 429),
  // użyj wyszukiwania Gemini Search Grounding na żądanie dla konkretnego tytułu
  const publisherHint = rawItem.publisherName || 'Bankier.pl';
  const enrichPrompt = `Znajdź prawdziwy lead, kluczowe wyliczenia i twarde liczby z polskiego artykułu finansowego:
Tytuł: "${rawItem.title}"
Wydawca / domena: ${publisherHint}
${rawItem.link && !rawItem.link.includes('news.google.com') ? `URL: ${rawItem.link}` : ''}

Zwróć wyłącznie poprawny JSON:
{
  "summary": "Zwięzły, konkretny opis 2–3 zdania oparty na faktach z artykułu i liczbach (bez ogólników o klikaniu w link)",
  "facts": ["Konkretny fakt z liczbą/procentem/kwotą PLN", "Drugi konkretny fakt liczbowy", "Trzeci konkret (opcjonalnie)"]
}
Jeśli nie możesz potwierdzić dokładnych liczb dla tego artykułu, opisz wyłącznie zweryfikowany kontekst bez zmyślania cyfr i zwróć krótką tablicę facts.`;

  try {
    const { data: response, failoverNotice } = await runBankierGeminiWithLiteFallback(
      `Pobieranie leadu i liczb z artykułu: „${rawItem.title.slice(0, 70)}”`,
      enrichPrompt,
      { scope: 'search', useSearchTool: true },
    );

    const rawText = (response.text ?? '').trim();
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]) as {
        summary?: unknown;
        facts?: unknown;
      };
      const aiSummary =
        typeof parsed.summary === 'string' && !isPlaceholderSummaryText(parsed.summary)
          ? parsed.summary.trim().slice(0, 420)
          : '';
      const rawFacts = Array.isArray(parsed.facts)
        ? parsed.facts
            .filter((f): f is string => typeof f === 'string' && f.trim().length >= 10)
            .map((f) => f.trim())
            .slice(0, 5)
        : [];

      const finalSummary = aiSummary || scraped.summary || cleanOriginalSummary;
      const finalFacts =
        rawFacts.length > 0
          ? rawFacts
          : scraped.facts.length > 0
          ? scraped.facts
          : extractArticleFacts(finalSummary, rawItem.title);

      if (finalSummary || finalFacts.length > 0) {
        const { score, reason } = scoreRssViralPotential(
          rawItem.title,
          finalSummary,
          finalFacts,
        );
        const updated: NewsItem = {
          ...rawItem,
          summary: finalSummary,
          ...(finalFacts.length > 0 ? { articleFacts: finalFacts } : {}),
          contentStatus: aiSummary ? 'ai-enriched' : scraped.summary ? 'full' : rawItem.contentStatus,
          viralScore: score,
          viralReason: reason,
        };
        enrichedArticleCache.set(cacheKey, { item: updated, fetchedAt: Date.now() });
        return { item: updated, enriched: true, failoverNotice };
      }
    }
  } catch {
    // Fail-open na cooldown 429 lub błąd sieci — wykorzystaj przynajmniej dane ze scrapera, jeśli były
  }

  if (scraped.summary || scraped.facts.length > 0) {
    const nextSummary = scraped.summary || cleanOriginalSummary;
    const nextFacts = scraped.facts.length > 0 ? scraped.facts : rawItem.articleFacts ?? [];
    const { score, reason } = scoreRssViralPotential(
      rawItem.title,
      nextSummary,
      nextFacts,
    );
    const updated: NewsItem = {
      ...rawItem,
      summary: nextSummary,
      ...(nextFacts.length > 0 ? { articleFacts: nextFacts } : {}),
      contentStatus: scraped.summary ? 'full' : rawItem.contentStatus,
      viralScore: score,
      viralReason: reason,
    };
    enrichedArticleCache.set(cacheKey, { item: updated, fetchedAt: Date.now() });
    return { item: updated, enriched: true };
  }

  return {
    item: {
      ...rawItem,
      summary: cleanOriginalSummary,
      contentStatus: cleanOriginalSummary ? rawItem.contentStatus : 'title-only',
    },
    enriched: false,
  };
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

  const todayIso = new Date().toISOString().slice(0, 10);
  const avoidTitlesNote =
    forceRefresh && lastServedTitles.size > 0
      ? `\nW miarę możliwości wskaż inne, świeże artykuły niż poprzednio wyświetlane (${Array.from(
          lastServedTitles,
        )
          .slice(0, 4)
          .join('; ')}).`
      : '';

  const prompt = `Dzisiejsza data: ${todayIso}.
Przeszukaj najnowsze i najważniejsze wiadomości finansowe i konsumenckie z polskich portali finansowych (priorytetowo bankier.pl, także money.pl, businessinsider.com.pl, subiektywnieofinansach.pl) z ostatnich 24–48 godzin, które mają NAJWYŻSZY POTENCJAŁ VIRALOWY pod krótkie formy wideo (YouTube Shorts, TikTok, Instagram Reels):
 - zawierają konkretne liczby, kwoty w PLN, stopy procentowe (NBP, WIBOR, POLSTR), podatki, limity, składki ubezpieczeniowe lub zmiany dla portfeli Polaków,
 - mają silny wyzwalacz psychologiczny (ostrzeżenie przed błędem, FOMO, luka ciekawości, obalanie mitu),
 - pasują do całego spektrum ofert partnerskich: kredyty (hipoteczny, gotówkowy, konsolidacyjny, samochodowy), pożyczki, lokaty i oszczędności, konta osobiste i firmowe, karty kredytowe, UBEZPIECZENIA (OC/AC, mieszkaniowe, na życie), raport BIK lub płatności BNPL.
- Wymagaj co najmniej jednej konkretnej kotwicy: konto/bank/karta/płatność, kredyt/rata/pożyczka, lokata/oszczędzanie/oprocentowanie, ubezpieczenie, BIK/BNPL, podatek/ZUS/PIT/VAT, NBP/RPP/inflacja/stopy, waluty albo osobiste inwestowanie.
- Odrzucaj ogólne wiadomości o gospodarce, firmach, cenach, paliwach, nieruchomościach, emeryturach lub oszustwach, jeśli nie mają bezpośredniego związku z konkretnym produktem finansowym, podatkiem, świadczeniem albo kosztem gospodarstwa domowego.
 - BEZWZGLĘDNIE POMIJAJ komunikaty giełdowe spółek ESPI/EBI (np. zmiany statutu emitenta, rejestracje KRS, rady nadzorcze, WZA, wykazy akcjonariuszy).${avoidTitlesNote}

Wybierz 6 najlepszych artykułów i posortuj je malejąco według potencjału viralowego.
Zwróć wyłącznie poprawny JSON — tablicę 6 obiektów z polami:
- "title": chwytliwy, naturalny tytuł wiadomości po polsku
- "summary": zwięzłe podsumowanie (2–3 zdania) zawierające twarde liczby, kwoty lub procenty z artykułu
- "facts": tablica 2–3 krótkich zdań z twardymi liczbami z artykułu
- "link": bezpośredni adres URL artykułu
- "publisherName": nazwa wydawcy (np. "Bankier.pl", "Money.pl", "Business Insider", "Subiektywnie o Finansach")
- "publishedAt": przybliżona data publikacji w formacie ISO (np. ${todayIso}T10:00:00Z)
- "viralScore": liczba całkowita od 80 do 98 określająca potencjał viralowy
- "viralReason": krótkie, naturalne uzasadnienie po polsku (max 14 słów), dlaczego ten temat zatrzyma widza w pierwszej sekundzie`;

  try {
    const { data: response, failoverNotice } = await runBankierGeminiWithLiteFallback(
      `Automatyczna selekcja 6 najbardziej viralowych wiadomości finansowych (${todayIso})`,
      prompt,
      { scope: 'search', useSearchTool: true },
    );

    const rawText = (response.text ?? '').trim();
    const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
    const jsonMatch = rawText.match(/\[[\s\S]*\]/);

    let items: NewsItem[] = [];

    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]) as Array<Record<string, unknown>>;
        if (Array.isArray(parsed) && parsed.length > 0) {
          for (let idx = 0; idx < parsed.length && items.length < 6; idx++) {
            const item = parsed[idx];
            const title = String(item.title || 'Wiadomość finansowa').trim();
            const summary = String(item.summary || '').trim();
            if (
              isCorporateFilingOrIrrelevantNoise(title, summary) ||
              !hasCatalogOrWalletRelevance(title, summary)
            ) {
              continue;
            }
            const scoreRaw = Number(item.viralScore);
            const viralScore = Number.isFinite(scoreRaw)
              ? Math.min(99, Math.max(70, Math.round(scoreRaw)))
              : 90 - idx;

            const rawFacts = Array.isArray(item.facts)
              ? item.facts
                  .filter((f): f is string => typeof f === 'string' && f.trim().length >= 8)
                  .map((f) => f.trim())
                  .slice(0, 4)
              : extractArticleFacts(summary, title);

            items.push({
              id: `ai-viral-${idx}-${Date.now()}`,
              title,
              summary: isPlaceholderSummaryText(summary) ? '' : summary,
              link: String(
                item.link || chunks[idx]?.web?.uri || 'https://www.bankier.pl',
              ).trim(),
              category: inferCategory(`${title} ${summary}`),
              publishedAt:
                typeof item.publishedAt === 'string' && item.publishedAt.trim()
                  ? item.publishedAt.trim()
                  : new Date().toISOString(),
              source: 'google-search',
              publisherName:
                typeof item.publisherName === 'string' && item.publisherName.trim()
                  ? item.publisherName.trim()
                  : 'Bankier.pl',
              ...(rawFacts.length > 0 ? { articleFacts: rawFacts } : {}),
              contentStatus: summary && !isPlaceholderSummaryText(summary) ? 'ai-enriched' : 'title-only',
              viralScore,
              viralReason: String(
                item.viralReason ||
                  'Konkretne liczby i wysoki potencjał zatrzymania widza (0–2s)',
              ).trim(),
            });
          }
        }
      } catch {
        // Fall back below if JSON was malformed
      }
    }

    if (items.length > 0) {
      items.sort((a, b) => (b.viralScore ?? 0) - (a.viralScore ?? 0));
      aiCuratedCache = { items, fetchedAt: Date.now() };
      lastServedTitles = new Set(items.map((i) => i.title.trim().toLowerCase()));
      return { mode: 'ai-viral-curated', items, failoverNotice };
    }
  } catch (err) {
    const errCheck = isQuotaOrAuthError(err);
    const isLimitOrKeyErr =
      errCheck.match ||
      (err instanceof Error && err.name === 'GeminiAllKeysExhaustedError');

    const rssItems = await fetchFinanceAndBankierFromRssFallback(undefined, {
      bypassCache: forceRefresh,
      rotateUnseen: forceRefresh,
    }).catch(() => []);

    if (rssItems.length > 0) {
      const curatedFromRss = await curateFreshRssWithStandardGemini(
        rssItems,
        forceRefresh,
      );
      if (curatedFromRss && curatedFromRss.items.length > 0) {
        aiCuratedCache = { items: curatedFromRss.items, fetchedAt: Date.now() };
        lastServedTitles = new Set(
          curatedFromRss.items.map((i) => i.title.trim().toLowerCase()),
        );
        return {
          mode: 'ai-viral-curated',
          items: curatedFromRss.items,
          failoverNotice: curatedFromRss.failoverNotice,
          fallbackNotice: isLimitOrKeyErr
            ? 'Odświeżono tematy z polskich kanałów RSS (Bankier, Money, Business Insider, Subiektywnie o Finansach) z automatyczną ekstrakcją leadów i liczb.'
            : undefined,
        };
      }

      const rotatedTop = rssItems.slice(0, 8);
      lastServedTitles = new Set(rotatedTop.map((i) => i.title.trim().toLowerCase()));
      return {
        mode: 'rss-fallback',
        items: rotatedTop,
        fallbackNotice: isLimitOrKeyErr
          ? 'Tryb RSS (Google Search Grounding 429 w cooldown) — pobrano przefiltrowane artykuły finansowe z leadem i liczbami.'
          : 'Tryb RSS (automatyczne źródło z filtracją ESPI/EBI i ekstrakcją leadu).',
      };
    }

    if (!forceRefresh && aiCuratedCache && aiCuratedCache.items.length > 0) {
      return {
        mode: 'cache-fallback',
        items: aiCuratedCache.items,
        fallbackNotice: isLimitOrKeyErr
          ? 'Tryb cache (limity Gemini 429 wyczerpane — pokazano ostatnie wybory AI, aby oszczędzać pulę na skrypty).'
          : 'Tryb cache (chwilowy problem z odświeżeniem AI — pokazano ostatnią zapisaną listę).',
      };
    }

    throw err;
  }

  const rssItems = await fetchFinanceAndBankierFromRssFallback(undefined, {
    bypassCache: forceRefresh,
    rotateUnseen: forceRefresh,
  }).catch(() => []);
  if (rssItems.length > 0) {
    const top = rssItems.slice(0, 8);
    lastServedTitles = new Set(top.map((i) => i.title.trim().toLowerCase()));
    return {
      mode: 'rss-fallback',
      items: top,
      fallbackNotice: 'Tryb RSS (przefiltrowane źródła finansowe i ubezpieczeniowe).',
    };
  }

  throw new Error(
    'Nie udało się pobrać artykułów finansowych ani przez AI, ani przez kanały RSS.',
  );
}

export async function searchBankierNewsWithGemini(
  query: string,
): Promise<NewsFetchResult> {
  const todayIso = new Date().toISOString().slice(0, 10);

  const prompt = `Dzisiejsza data: ${todayIso}.
Wyszukaj najnowsze i najważniejsze wiadomości finansowe, bankowe, kredytowe, ubezpieczeniowe lub podatkowe z polskich portali (priorytetowo bankier.pl, także money.pl, subiektywnieofinansach.pl) dotyczące tematu: "${query}" i oceń ich potencjał pod Viral Shorts.
POMIJAJ suche komunikaty korporacyjne ESPI/EBI spółek giełdowych (zmiany statutu, rady nadzorcze, WZA).

Zwróć wyłącznie poprawny JSON — tablicę 6 obiektów z polami:
- "title": dokładny, chwytliwy tytuł artykułu po polsku
- "summary": zwięzłe podsumowanie (2-3 zdania) zawierające konkretne liczby, procenty lub kwoty PLN z artykułu
- "facts": tablica 2-3 konkretnych faktów liczbowych z artykułu
- "link": adres URL artykułu
- "publisherName": nazwa wydawcy (np. "Bankier.pl")
- "publishedAt": przybliżona data publikacji w formacie ISO (np. ${todayIso}T12:00:00Z)
- "viralScore": liczba całkowita od 75 do 98 określająca potencjał viralowy pod Shorts
- "viralReason": krótkie uzasadnienie po polsku (max 14 słów) pod kątem hooka 0–2s`;

  try {
    const { data: response, failoverNotice } = await runBankierGeminiWithLiteFallback(
      `Wyszukiwanie tematów finansowych dla frazy: „${query}”`,
      prompt,
      { scope: 'search', useSearchTool: true },
    );

    const rawText = (response.text ?? '').trim();
    const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];

    const jsonMatch = rawText.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]) as Array<Record<string, unknown>>;
        if (Array.isArray(parsed) && parsed.length > 0) {
          const items: NewsItem[] = [];
          for (let idx = 0; idx < parsed.length && items.length < 8; idx++) {
            const item = parsed[idx];
            const title = String(item.title || 'Wiadomość finansowa').trim();
            const summary = String(item.summary || '').trim();
            if (
              isCorporateFilingOrIrrelevantNoise(title, summary) ||
              !hasCatalogOrWalletRelevance(title, summary)
            ) continue;

            const scoreRaw = Number(item.viralScore);
            const viralScore = Number.isFinite(scoreRaw)
              ? Math.min(99, Math.max(65, Math.round(scoreRaw)))
              : undefined;
            const rawFacts = Array.isArray(item.facts)
              ? item.facts
                  .filter((f): f is string => typeof f === 'string' && f.trim().length >= 8)
                  .map((f) => f.trim())
                  .slice(0, 4)
              : extractArticleFacts(summary, title);

            items.push({
              id: `search-${Date.now()}-${idx}`,
              title,
              summary: isPlaceholderSummaryText(summary) ? '' : summary,
              link: String(
                item.link || chunks[idx]?.web?.uri || 'https://www.bankier.pl',
              ).trim(),
              category: inferCategory(`${title} ${summary}`),
              publishedAt:
                typeof item.publishedAt === 'string' && item.publishedAt.trim()
                  ? item.publishedAt.trim()
                  : new Date().toISOString(),
              source: 'google-search',
              publisherName:
                typeof item.publisherName === 'string' && item.publisherName.trim()
                  ? item.publisherName.trim()
                  : 'Bankier.pl',
              ...(rawFacts.length > 0 ? { articleFacts: rawFacts } : {}),
              contentStatus: summary && !isPlaceholderSummaryText(summary) ? 'ai-enriched' : 'title-only',
              ...(viralScore !== undefined ? { viralScore } : {}),
              ...(typeof item.viralReason === 'string' && item.viralReason.trim()
                ? { viralReason: item.viralReason.trim() }
                : {}),
            });
          }
          if (items.length > 0) {
            return { mode: 'ai-viral-curated', items, failoverNotice };
          }
        }
      } catch {
        // Fallback below
      }
    }
  } catch (err) {
    const rssResults = await fetchFinanceAndBankierFromRssFallback(query).catch(() => []);
    if (rssResults.length > 0) {
      return {
        mode: 'rss-fallback',
        items: rssResults,
        fallbackNotice: `Wyszukano w kanałach RSS dla „${query}” (limit Google Search Grounding oszczędzany).`,
      };
    }
    throw err;
  }

  const rssResults = await fetchFinanceAndBankierFromRssFallback(query).catch(() => []);
  return {
    mode: 'rss-fallback',
    items: rssResults,
    ...(rssResults.length > 0
      ? { fallbackNotice: `Wyniki z kanałów RSS dla „${query}”.` }
      : {}),
  };
}
