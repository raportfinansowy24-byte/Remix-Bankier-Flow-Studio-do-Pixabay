import type { Express } from 'express';
import {
  enrichNewsItem,
  fetchAiCuratedViralNews,
  parseManualArticleText,
  searchBankierNewsWithGemini,
  warmAndRankNewsByOfferFit,
} from './bankier.ts';
import { formatGeminiError } from './gemini.ts';
import { isValidHttpSourceUrl } from './editorialFacts.ts';
import { selectRelevantHandyOffers } from './handyOffers.ts';
import type { NewsItem } from '../src/types.ts';

/**
 * News routes extracted from server.ts bootstrap (behaviour-preserving).
 */
export function registerNewsRoutes(app: Express): void {
  app.get('/api/news', async (req, res) => {
    try {
      const forceRefresh = req.query.refresh === '1';
      const result = await fetchAiCuratedViralNews(forceRefresh);
      const rankedItems = await warmAndRankNewsByOfferFit(result.items);
      res.json({
        mode: result.mode,
        items: rankedItems,
        ...(result.failoverNotice ? { failoverNotice: result.failoverNotice } : {}),
        ...(result.fallbackNotice ? { fallbackNotice: result.fallbackNotice } : {}),
      });
    } catch (err) {
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({
        error: formatted.message,
        ...(formatted.contextSummary ? { contextSummary: formatted.contextSummary } : {}),
        ...(formatted.exhaustedKeys ? { exhaustedKeys: formatted.exhaustedKeys } : {}),
      });
    }
  });

  app.post('/api/news/search', async (req, res) => {
    try {
      const query = String(req.body?.query || '').trim();
      if (!query) {
        res.status(400).json({ error: 'Podaj frazę do wyszukania w Bankier.pl.' });
        return;
      }
      const result = await searchBankierNewsWithGemini(query);
      const rankedItems = await warmAndRankNewsByOfferFit(result.items);
      res.json({
        query,
        mode: result.mode,
        items: rankedItems,
        ...(result.failoverNotice ? { failoverNotice: result.failoverNotice } : {}),
        ...(result.fallbackNotice ? { fallbackNotice: result.fallbackNotice } : {}),
      });
    } catch (err) {
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({
        error: formatted.message,
        ...(formatted.contextSummary ? { contextSummary: formatted.contextSummary } : {}),
        ...(formatted.exhaustedKeys ? { exhaustedKeys: formatted.exhaustedKeys } : {}),
      });
    }
  });

  app.post('/api/news/enrich', async (req, res) => {
    try {
      const candidate = (req.body?.item ?? req.body ?? {}) as Partial<NewsItem>;
      if (!candidate.title?.trim()) {
        res.status(400).json({ error: 'Wymagany jest tytuł artykułu do pobrania faktów.' });
        return;
      }

      const rawItem: NewsItem = {
        id: String(candidate.id || `enrich-${Date.now()}`),
        title: candidate.title.trim(),
        link: String(candidate.link || '').trim(),
        summary: String(candidate.summary || '').trim(),
        category: (candidate.category as NewsItem['category']) || 'finanse',
        publishedAt: String(candidate.publishedAt || new Date().toISOString()),
        source: (candidate.source as NewsItem['source']) || 'bankier-rss',
        ...(candidate.publisherName ? { publisherName: String(candidate.publisherName) } : {}),
        ...(Array.isArray(candidate.articleFacts) ? { articleFacts: candidate.articleFacts } : {}),
        ...(candidate.contentStatus ? { contentStatus: candidate.contentStatus } : {}),
        ...(typeof candidate.viralScore === 'number' ? { viralScore: candidate.viralScore } : {}),
        ...(candidate.viralReason ? { viralReason: candidate.viralReason } : {}),
      };

      const enrichedResult = await enrichNewsItem(rawItem);
      const [rankedEnriched] = await warmAndRankNewsByOfferFit([enrichedResult.item]);
      res.json({
        ...enrichedResult,
        item: rankedEnriched,
      });
    } catch (err) {
      const message =
        err instanceof Error
          ? err.message
          : 'Nie udało się automatycznie pobrać treści i liczb ze strony artykułu.';
      res.status(502).json({ error: message });
    }
  });

  app.post('/api/news/parse-pasted', (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        title?: unknown;
        rawText?: unknown;
        url?: unknown;
        publisherName?: unknown;
      };
      const rawText = typeof body.rawText === 'string' ? body.rawText.trim() : '';
      if (!rawText || rawText.length < 15) {
        res.status(400).json({ error: 'Wklej co najmniej 1–2 zdania lub tabelkę z liczbami ze strony źródłowej.' });
        return;
      }
      const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
      if (rawUrl && !isValidHttpSourceUrl(rawUrl)) {
        res.status(400).json({ error: 'Podany adres URL źródła musi zaczynać się od http:// lub https://.' });
        return;
      }

      const title =
        typeof body.title === 'string' && body.title.trim()
          ? body.title.trim()
          : 'Wklejony artykuł źródłowy';
      const publisherName =
        typeof body.publisherName === 'string' && body.publisherName.trim()
          ? body.publisherName.trim().slice(0, 80)
          : undefined;

      const parsedItem = parseManualArticleText({
        title,
        rawText: rawText.slice(0, 12000),
        url: rawUrl || undefined,
        publisherName,
      });
      const handyMatches = selectRelevantHandyOffers({
        title: parsedItem.title,
        summary: parsedItem.summary,
        category: parsedItem.category,
        limit: 3,
      });

      res.json({
        item: parsedItem,
        handyMatches,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Nie udało się przeanalizować wklejonego tekstu.';
      res.status(400).json({ error: message });
    }
  });
}
