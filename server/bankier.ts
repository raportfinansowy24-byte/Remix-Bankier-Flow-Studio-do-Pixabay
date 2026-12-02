import { ThinkingLevel } from '@google/genai';
import { XMLParser } from 'fast-xml-parser';
import {
  type BankierCategory,
  type FailoverNotice,
  type NewsItem,
} from '../src/types.ts';
import { isQuotaOrAuthError, runWithGeminiFailover } from './gemini.ts';

const CACHE_TTL_MS = 30 * 60 * 1000;
const RSS_CACHE_TTL_MS = 5 * 60 * 1000;

let aiCuratedCache: { items: NewsItem[]; fetchedAt: number } | null = null;
let rssFallbackCache: { items: NewsItem[]; fetchedAt: number } | null = null;

export interface NewsFetchResult {
  mode: 'ai-viral-curated' | 'cache-fallback' | 'rss-fallback';
  items: NewsItem[];
  failoverNotice?: FailoverNotice;
  fallbackNotice?: string;
}

const GOOGLE_NEWS_BANKIER_FINANCE_RSS =
  'https://news.google.com/rss/search?q=site:bankier.pl+(kredyt+OR+nbp+OR+stopy+OR+lokata+OR+bank+OR+podatek+OR+zloto+OR+finanse)&hl=pl&gl=PL&ceid=PL:pl';

const GOOGLE_NEWS_BANKIER_ALL_RSS =
  'https://news.google.com/rss/search?q=site:bankier.pl&hl=pl&gl=PL&ceid=PL:pl';

const xmlParser = new XMLParser({
  ignoreAttributes: false,
  trimValues: true,
});

function decodeHtmlEntities(input: string): string {
  return input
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

function cleanBankierTitle(rawTitle: string): string {
  return decodeHtmlEntities(rawTitle)
    .replace(/\s*[-–|]\s*Bankier\.pl\s*$/i, '')
    .trim();
}

function inferCategory(text: string): BankierCategory {
  const lower = text.toLowerCase();
  if (/(wig|giełd|akcj|orlen|pko|spółk|dywidend|kurs akcji)/i.test(lower)) {
    return 'gielda';
  }
  if (/(dolar|euro|frank|chf|usd|eur|walut|nbp|kurs złotego|pln)/i.test(lower)) {
    return 'waluty';
  }
  if (/(firm|jdg|zus|vat|b2b|przedsiębiorc|biznes|podatek cit)/i.test(lower)) {
    return 'firma';
  }
  if (/(kredyt|rata|hipote|lokat|konto|oszczędno|karta|gotówk|stopy|oprocentow)/i.test(lower)) {
    return 'finanse';
  }
  return 'wiadomosci';
}

function scoreRssViralPotential(title: string, summary: string): {
  score: number;
  reason: string;
} {
  const combined = `${title} ${summary}`.toLowerCase();
  let score = 74;
  const reasons: string[] = [];

  if (/\d+([.,]\d+)?\s*(%|proc|zł|tys|mln|mld|pkt)/i.test(combined)) {
    score += 10;
    reasons.push('konkretne liczby');
  } else if (/\d+/.test(combined)) {
    score += 5;
  }

  if (/(kredyt|rata|hipote|konsolidac|lokat|oszczęd|oprocent|rrso|bank)/i.test(combined)) {
    score += 8;
    reasons.push('wysoka zgodność z ofertami');
  }

  if (/(nbp|stopy|podwyżk|obniżk|inflac|podatek|zus|emeryt|limit|kara|błąd|uwaga|strac)/i.test(combined)) {
    score += 6;
    reasons.push('silny wpływ na portfel');
  }

  const bounded = Math.min(96, Math.max(70, score));
  const reason =
    reasons.length > 0
      ? `Kanał RSS Bankier.pl: ${reasons.join(' i ')}`
      : 'Aktualny temat finansowy z kanału RSS Bankier.pl';

  return { score: bounded, reason };
}

async function fetchRssXml(url: string): Promise<NewsItem[]> {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; BankierFlowStudio/1.0)',
      Accept: 'application/rss+xml, application/xml, text/xml;q=0.9',
    },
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
    const title = cleanBankierTitle(String(entry.title || ''));
    if (!title || seenTitles.has(title.toLowerCase())) continue;
    seenTitles.add(title.toLowerCase());

    const link = String(entry.link || 'https://www.bankier.pl').trim();
    const rawPub = String(entry.pubDate || '');
    const parsedDate = rawPub ? new Date(rawPub) : new Date();
    const publishedAt = Number.isNaN(parsedDate.getTime())
      ? new Date().toISOString()
      : parsedDate.toISOString();

    const rawDesc = decodeHtmlEntities(String(entry.description || ''));
    const cleanedDesc = rawDesc
      .replace(new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '')
      .replace(/\bBankier\.pl\b/gi, '')
      .trim();

    const summary =
      cleanedDesc.length >= 28
        ? cleanedDesc.slice(0, 320)
        : `Aktualny artykuł z serwisu Bankier.pl: „${title}”. Kliknij artykuł źródłowy, aby podejrzeć pełne wyliczenia lub uzupełnij liczby w zakładce Własny tekst.`;

    const { score, reason } = scoreRssViralPotential(title, summary);

    results.push({
      id: `rss-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 5)}`,
      title,
      summary,
      link,
      category: inferCategory(`${title} ${summary}`),
      publishedAt,
      source: 'bankier-rss',
      viralScore: score,
      viralReason: reason,
    });
  }

  return results;
}

async function fetchBankierFromRssFallback(query?: string): Promise<NewsItem[]> {
  if (!query && rssFallbackCache && Date.now() - rssFallbackCache.fetchedAt < RSS_CACHE_TTL_MS) {
    return rssFallbackCache.items;
  }

  const urls = query
    ? [
        `https://news.google.com/rss/search?q=site:bankier.pl+${encodeURIComponent(query)}&hl=pl&gl=PL&ceid=PL:pl`,
        GOOGLE_NEWS_BANKIER_FINANCE_RSS,
      ]
    : [GOOGLE_NEWS_BANKIER_FINANCE_RSS, GOOGLE_NEWS_BANKIER_ALL_RSS];

  const merged: NewsItem[] = [];
  const seen = new Set<string>();

  for (const url of urls) {
    try {
      const batch = await fetchRssXml(url);
      for (const item of batch) {
        const key = item.title.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(item);
      }
      if (merged.length >= 10) break;
    } catch {
      // Try next feed URL
    }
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

  finalItems.sort((a, b) => (b.viralScore ?? 0) - (a.viralScore ?? 0));
  const top = finalItems.slice(0, 8);

  if (!query && top.length > 0) {
    rssFallbackCache = { items: top, fetchedAt: Date.now() };
  }

  return top;
}

export async function fetchAiCuratedViralNews(
  forceRefresh = false,
): Promise<NewsFetchResult> {
  if (
    !forceRefresh &&
    aiCuratedCache &&
    Date.now() - aiCuratedCache.fetchedAt < CACHE_TTL_MS
  ) {
    return { mode: 'ai-viral-curated', items: aiCuratedCache.items };
  }

  const todayIso = new Date().toISOString().slice(0, 10);

  const prompt = `Dzisiejsza data: ${todayIso}.
Przeszukaj najnowsze i najważniejsze wiadomości finansowe z serwisu bankier.pl (site:bankier.pl) z ostatnich 24–48 godzin, które mają NAJWYŻSZY POTENCJAŁ VIRALOWY pod krótkie formy wideo (YouTube Shorts, TikTok, Instagram Reels) zgodnie ze Strategią Viral Shorts 2026:
- zawierają konkretne liczby, kwoty w PLN, stopy procentowe (NBP, WIBOR, POLSTR), podatki, limity lub zmiany dla portfeli Polaków,
- mają silny wyzwalacz psychologiczny (ostrzeżenie przed błędem, FOMO, luka ciekawości, obalanie mitu bankowego),
- pozwalają naturalnie dopasować produkt finansowy (kredyt hipoteczny/gotówkowy/konsolidacyjny, lokata, konto osobiste/firmowe, karta) w Klipie 3.

Wybierz 6 najlepszych artykułów z Bankier.pl i posortuj je malejąco według potencjału viralowego.
Zwróć wyłącznie poprawny JSON — tablicę 6 obiektów z polami:
- "title": chwytliwy, naturalny tytuł wiadomości po polsku
- "summary": zwięzłe podsumowanie (2–3 zdania) zawierające twarde liczby, kwoty lub procenty z artykułu
- "link": bezpośredni adres URL artykułu w serwisie bankier.pl
- "publishedAt": przybliżona data publikacji w formacie ISO (np. ${todayIso}T10:00:00Z)
- "viralScore": liczba całkowita od 80 do 98 określająca potencjał viralowy
- "viralReason": krótkie, naturalne uzasadnienie po polsku (max 14 słów), dlaczego ten temat zatrzyma widza w pierwszej sekundzie`;

  try {
    const { data: response, failoverNotice } = await runWithGeminiFailover(
      `Automatyczna selekcja 6 najbardziej viralowych wiadomości z Bankier.pl (${todayIso})`,
      (ai) =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: prompt,
          config: {
            tools: [{ googleSearch: {} }],
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          },
        }),
      { scope: 'search', skipIfAllCooling: !forceRefresh },
    );

    const rawText = (response.text ?? '').trim();
    const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
    const jsonMatch = rawText.match(/\[[\s\S]*\]/);

    let items: NewsItem[] = [];

    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]) as Array<Record<string, unknown>>;
        if (Array.isArray(parsed) && parsed.length > 0) {
          items = parsed.slice(0, 6).map((item, idx) => {
            const scoreRaw = Number(item.viralScore);
            const viralScore = Number.isFinite(scoreRaw)
              ? Math.min(99, Math.max(70, Math.round(scoreRaw)))
              : 90 - idx;

            return {
              id: `ai-viral-${idx}-${Date.now()}`,
              title: String(item.title || 'Wiadomość Bankier.pl').trim(),
              summary: String(item.summary || item.title || '').trim(),
              link: String(
                item.link || chunks[idx]?.web?.uri || 'https://www.bankier.pl',
              ).trim(),
              category: 'finanse',
              publishedAt:
                typeof item.publishedAt === 'string' && item.publishedAt.trim()
                  ? item.publishedAt.trim()
                  : new Date().toISOString(),
              source: 'google-search',
              viralScore,
              viralReason: String(
                item.viralReason ||
                  'Konkretne liczby i wysoki potencjał zatrzymania widza (0–2s)',
              ).trim(),
            };
          });
        }
      } catch {
        // Fall back to grounding chunks below if model JSON was malformed
      }
    }

    if (items.length === 0) {
      items = chunks
        .filter((c) => c.web?.uri)
        .slice(0, 6)
        .map((c, idx) => ({
          id: `ai-viral-chunk-${idx}-${Date.now()}`,
          title: c.web?.title || 'Wiadomość gospodarcza Bankier.pl',
          summary:
            rawText.slice(0, 320) ||
            'Wyselekcjonowany przez AI temat rynkowy o wysokim potencjale viralowym z serwisu bankier.pl.',
          link: c.web?.uri || 'https://www.bankier.pl',
          category: 'finanse',
          publishedAt: new Date().toISOString(),
          source: 'google-search',
          viralScore: 90 - idx,
          viralReason: 'Twarde dane rynkowe i wysoki współczynnik ciekawości',
        }));
    }

    if (items.length > 0) {
      items.sort((a, b) => (b.viralScore ?? 0) - (a.viralScore ?? 0));
      aiCuratedCache = { items, fetchedAt: Date.now() };
      return { mode: 'ai-viral-curated', items, failoverNotice };
    }
  } catch (err) {
    // Graceful fallback below: stale AI cache -> live Bankier RSS feed
    const errCheck = isQuotaOrAuthError(err);
    const isLimitOrKeyErr =
      errCheck.match ||
      (err instanceof Error && err.name === 'GeminiAllKeysExhaustedError');

    if (aiCuratedCache && aiCuratedCache.items.length > 0) {
      return {
        mode: 'cache-fallback',
        items: aiCuratedCache.items,
        fallbackNotice: isLimitOrKeyErr
          ? 'Tryb cache (limity Gemini 429 wyczerpane — pokazano ostatnie wybory AI, aby oszczędzać pulę na skrypty).'
          : 'Tryb cache (chwilowy problem z odświeżeniem AI — pokazano ostatnią zapisaną listę).',
      };
    }

    const rssItems = await fetchBankierFromRssFallback().catch(() => []);
    if (rssItems.length > 0) {
      return {
        mode: 'rss-fallback',
        items: rssItems,
        fallbackNotice: isLimitOrKeyErr
          ? 'Tryb RSS Bankier.pl (limit Google Search Grounding 429 — klucze Gemini są gotowe do generowania skryptów).'
          : 'Tryb RSS Bankier.pl (automatyczne źródło zapasowe).',
      };
    }

    throw err;
  }

  // If AI returned 0 items without throwing, still try RSS fallback before failing
  const rssItems = await fetchBankierFromRssFallback().catch(() => []);
  if (rssItems.length > 0) {
    return {
      mode: 'rss-fallback',
      items: rssItems,
      fallbackNotice: 'Tryb RSS Bankier.pl (automatyczne źródło zapasowe).',
    };
  }

  throw new Error(
    'Nie udało się pobrać artykułów z Bankier.pl ani przez AI, ani przez kanał RSS.',
  );
}

export async function searchBankierNewsWithGemini(
  query: string,
): Promise<NewsFetchResult> {
  const todayIso = new Date().toISOString().slice(0, 10);

  const prompt = `Dzisiejsza data: ${todayIso}.
Wyszukaj najnowsze i najważniejsze wiadomości finansowe z serwisu bankier.pl (site:bankier.pl) dotyczące tematu: "${query}" i oceń ich potencjał pod Viral Shorts.
Zwróć wyłącznie poprawny JSON — tablicę 6 obiektów z polami:
- "title": dokładny, chwytliwy tytuł artykułu po polsku
- "summary": zwięzłe podsumowanie (2-3 zdania) zawierające konkretne liczby, procenty lub kwoty PLN z artykułu
- "link": adres URL artykułu (preferuj bankier.pl)
- "publishedAt": przybliżona data publikacji w formacie ISO (np. ${todayIso}T12:00:00Z)
- "viralScore": liczba całkowita od 75 do 98 określająca potencjał viralowy pod Shorts
- "viralReason": krótkie uzasadnienie po polsku (max 14 słów) pod kątem hooka 0–2s`;

  try {
    const { data: response, failoverNotice } = await runWithGeminiFailover(
      `Wyszukiwanie tematów Bankier.pl dla frazy: „${query}”`,
      (ai) =>
        ai.models.generateContent({
          model: 'gemini-4-hydrogen',
          contents: prompt,
          config: {
            tools: [{ googleSearch: {} }],
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          },
        }),
      { scope: 'search', skipIfAllCooling: true },
    );

    const rawText = (response.text ?? '').trim();
    const chunks = response.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];

    const jsonMatch = rawText.match(/\[[\s\S]*\]/);
    if (jsonMatch) {
      try {
        const parsed = JSON.parse(jsonMatch[0]) as Array<Record<string, unknown>>;
        if (Array.isArray(parsed) && parsed.length > 0) {
          const items: NewsItem[] = parsed.slice(0, 8).map((item, idx) => {
            const scoreRaw = Number(item.viralScore);
            const viralScore = Number.isFinite(scoreRaw)
              ? Math.min(99, Math.max(65, Math.round(scoreRaw)))
              : undefined;
            return {
              id: `search-${Date.now()}-${idx}`,
              title: String(item.title || 'Wiadomość Bankier.pl').trim(),
              summary: String(item.summary || item.title || '').trim(),
              link: String(
                item.link || chunks[idx]?.web?.uri || 'https://www.bankier.pl',
              ).trim(),
              category: 'finanse',
              publishedAt:
                typeof item.publishedAt === 'string' && item.publishedAt.trim()
                  ? item.publishedAt.trim()
                  : new Date().toISOString(),
              source: 'google-search',
              ...(viralScore !== undefined ? { viralScore } : {}),
              ...(typeof item.viralReason === 'string' && item.viralReason.trim()
                ? { viralReason: item.viralReason.trim() }
                : {}),
            };
          });
          return { mode: 'ai-viral-curated', items, failoverNotice };
        }
      } catch {
        // Fallback below using grounding chunks + summary
      }
    }

    const items: NewsItem[] = chunks
      .filter((c) => c.web?.uri)
      .slice(0, 6)
      .map((c, idx) => ({
        id: `chunk-${Date.now()}-${idx}`,
        title: c.web?.title || `Temat Bankier.pl: ${query}`,
        summary: rawText.slice(0, 340),
        link: c.web?.uri || 'https://www.bankier.pl',
        category: 'finanse',
        publishedAt: new Date().toISOString(),
        source: 'google-search',
      }));

    if (items.length > 0) {
      return { mode: 'ai-viral-curated', items, failoverNotice };
    }
  } catch (err) {
    const rssResults = await fetchBankierFromRssFallback(query).catch(() => []);
    if (rssResults.length > 0) {
      return {
        mode: 'rss-fallback',
        items: rssResults,
        fallbackNotice: `Wyszukano w kanale RSS Bankier.pl dla „${query}” (limit Google Search Grounding oszczędzany).`,
      };
    }
    throw err;
  }

  const rssResults = await fetchBankierFromRssFallback(query).catch(() => []);
  return {
    mode: 'rss-fallback',
    items: rssResults,
    ...(rssResults.length > 0
      ? { fallbackNotice: `Wyniki z kanału RSS Bankier.pl dla „${query}”.` }
      : {}),
  };
}
