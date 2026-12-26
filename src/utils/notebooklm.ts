import { type GeneratedScript, type SavedScriptEntry, type VisualAsset } from '../types.ts';
import { apiFetch } from './apiFetch.ts';

export interface NotebookLmExportResult {
  notebookId: string;
  notebookTitle: string;
  notebookUrl: string;
  syncedAt: string;
  sourceCount: number;
  articleSourceAdded: boolean;
  warning?: string;
}

export class NotebookLmApiError extends Error {
  status: number;
  code?: string;
  needsFallback?: boolean;

  constructor(
    message: string,
    status: number,
    code?: string,
    needsFallback?: boolean,
  ) {
    super(message);
    this.name = 'NotebookLmApiError';
    this.status = status;
    this.code = code;
    this.needsFallback = needsFallback;
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function buildNotebookTitle(
  scriptTitle: string,
  createdAtIso?: string,
): string {
  const d = createdAtIso ? new Date(createdAtIso) : new Date();
  const validDate = Number.isNaN(d.getTime()) ? new Date() : d;
  const stamp = `${validDate.getFullYear()}-${pad2(validDate.getMonth() + 1)}-${pad2(validDate.getDate())} ${pad2(validDate.getHours())}:${pad2(validDate.getMinutes())}`;
  const cleanTitle = scriptTitle.replace(/\s+/g, ' ').trim().slice(0, 72) || 'Skrypt Short';
  return `[Bankier Stock] ${cleanTitle} (${stamp})`;
}

export function formatScriptForGoogleFlowNotebook(params: {
  script: GeneratedScript;
  attachedAssets?: VisualAsset[];
  sourceArticle?: { title: string; url?: string } | null;
  createdAt?: string;
}): string {
  const { script, attachedAssets = [], sourceArticle, createdAt } = params;
  const combinedVoiceover =
    script.clips.map((c) => c.voiceoverPl).join(' ').trim() || script.fullVoiceoverPl;
  const totalWords = combinedVoiceover.split(/\s+/).filter(Boolean).length;
  const estimatedTotalSpeech = script.clips.reduce(
    (sum, c) => sum + (c.estimatedSpeechSec || 0),
    0,
  );
  const createdLabel = createdAt
    ? new Date(createdAt).toLocaleString('pl-PL')
    : new Date().toLocaleString('pl-PL');

  const lines: string[] = [];

  lines.push(`# ${script.scriptTitle}`);
  lines.push('');
  lines.push(`> Materiał produkcyjny wygenerowany w **Bankier Stock Studio 9:16** i sformatowany pod pionowe wideo Full HD **1080×1920** z banków **Pixabay & Pexels** (standardowo 8 scen, lektor PL One-Take, napisy karaoke i CTA na raport-finansowy24.pl).`);
  lines.push('');
  lines.push('## 1. Parametry produkcji Shorta 9:16 Full HD');
  lines.push(`- **Docelowy czas trwania:** ${script.totalDurationSec} s (${script.clips.length} scen, szacowany czas lektora: ~${estimatedTotalSpeech.toFixed(1)} s, ${totalWords} słów)`);
  lines.push('- **Ustawienia wideo:** 1080×1920 (natywny pion 9:16 Full HD) · Pixabay + Pexels · Montaż FFmpeg + Lektor One-Take');
  lines.push(`- **Formuła hooka (0–2s):** ${script.hookAnalysis.formulaLabel}`);
  lines.push(`- **Format wideo:** ${script.hookAnalysis.formatLabel}`);
  lines.push(`- **Wyzwalacze psychologiczne:** ${script.hookAnalysis.triggersUsed.join(', ') || 'ciekawość, konkretna liczba'}`);
  lines.push(`- **Data utworzenia:** ${createdLabel}`);
  if (sourceArticle?.title) {
    lines.push(
      `- **Temat źródłowy:** ${sourceArticle.title}${sourceArticle.url ? ` (${sourceArticle.url})` : ''}`,
    );
  }
  lines.push(`- **Uwaga strategiczna:** ${script.hookAnalysis.viralComplianceNote}`);
  lines.push('');

  lines.push('## 2. Pełny tekst lektora (PL) — gotowy do nagrania / TTS');
  lines.push('');
  lines.push(combinedVoiceover);
  lines.push('');

  lines.push('## 3. Scenopis scena po scenie (klipy stockowe Pixabay & Pexels 9:16)');
  lines.push('');

  for (const clip of script.clips) {
    const dur =
      clip.targetDurationSec ?? (Math.max(2, (clip.endSec || 4) - (clip.startSec || 0)) || 3.8);
    lines.push(`### Scena ${clip.index} (${clip.startSec}s–${clip.endSec}s) · ${clip.roleLabel}`);
    lines.push(`- **Parametry ujęcia:** 1080×1920 (9:16 Full HD) · czas docelowy ${dur}s`);
    lines.push(`- **Kryteria wizualne (PL):** ${clip.visualCriteriaPl || '—'}`);
    if (clip.negativeExclusions && clip.negativeExclusions.length > 0) {
      lines.push(`- **Wykluczenia wizualne:** ${clip.negativeExclusions.join(', ')}`);
    }
    if (clip.stockSearchQueries) {
      lines.push(
        `- **Zapytania Pixabay / Pexels:** ${clip.stockSearchQueries.specific} | ${clip.stockSearchQueries.metaphor} | ${clip.stockSearchQueries.broad}${clip.stockSearchQueries.polishQuery ? ` | PL: ${clip.stockSearchQueries.polishQuery}` : ''}`,
      );
    }
    lines.push(`- **Napisy na ekranie (czytane bez dźwięku):** ${clip.onScreenText}`);
    lines.push(`- **Lektor (PL) (~${clip.estimatedSpeechSec}s):** ${clip.voiceoverPl}`);
    lines.push('');
  }

  lines.push('## 4. Końcowe CTA (raport-finansowy24.pl) i monetyzacja');
  const finalClip = script.clips[script.clips.length - 1];
  if (finalClip) {
    lines.push(`- **Główne CTA na ekranie (scena finałowa):** ${finalClip.onScreenText}`);
    lines.push(`- **Główne CTA lektora:** ${finalClip.voiceoverPl}`);
  }
  lines.push('- **Zasada retencji:** Brak reklamy i oferty w początkowych scenach — CTA i mostek do raport-finansowy24.pl wyłącznie w scenie finałowej.');
  if (script.matchedOffer) {
    lines.push(`- **Dopasowana oferta partnerska:** ${script.matchedOffer.title} (${script.matchedOffer.categoryLabel}, dopasowanie ${script.matchedOffer.relevanceScore}/100)`);
    lines.push(`- **Mostek CTA w scenie finałowej:** ${script.matchedOffer.clip3BridgeLine}`);
    lines.push(`- **Link partnerski:** ${script.matchedOffer.targetUrl}`);
    lines.push(`- **Przypięty komentarz pod Shortem:** ${script.matchedOffer.pinnedCommentText}`);
  }
  lines.push('');

  if (script.hookAnalysis.hookAlternatives && script.hookAnalysis.hookAlternatives.length > 0) {
    lines.push('### Warianty A/B hooka otwierającego (0–2s)');
    for (const alt of script.hookAnalysis.hookAlternatives) {
      lines.push(`- **${alt.angleLabel}** (${alt.wordCount} słów): Napis: „${alt.hookText}” | Lektor: „${alt.voiceoverOpening}”`);
    }
    lines.push('');
  }

  if (script.ctaAlternatives && script.ctaAlternatives.length > 0) {
    lines.push('### Warianty A/B końcowego CTA');
    for (const alt of script.ctaAlternatives) {
      lines.push(`- **${alt.angleLabel}**: Napis: „${alt.ctaOnScreenText}” | Lektor: „${alt.ctaVoiceoverPl}” | Mostek: ${alt.clip3BridgeLine}`);
    }
    lines.push('');
  }

  if (attachedAssets.length > 0) {
    lines.push('## 5. Załączone grafiki i zdjęcia do scen 9:16');
    for (const asset of attachedAssets) {
      const clipLabel =
        asset.assignedClip === 'auto' ? 'Auto' : `Scena ${asset.assignedClip}`;
      const refUrl = asset.url.startsWith('data:')
        ? '(lokalny plik obrazu dodany w studio)'
        : asset.url;
      lines.push(`- **[${clipLabel}]** ${asset.title} (${asset.domain}) — ${refUrl}`);
    }
    lines.push('');
  }

  lines.push('## 6. Opisy i hashtagi pod publikację (TikTok / YouTube Shorts / Reels)');
  lines.push(`- **TikTok:** ${script.socialMeta.tiktok.caption} ${script.socialMeta.tiktok.hashtags.join(' ')}`);
  lines.push(`- **YouTube Shorts — tytuł:** ${script.socialMeta.youtubeShorts.title}`);
  lines.push(`- **YouTube Shorts — opis:** ${script.socialMeta.youtubeShorts.caption} ${script.socialMeta.youtubeShorts.hashtags.join(' ')}`);
  lines.push(`- **Instagram Reels:** ${script.socialMeta.instagramReels.caption} ${script.socialMeta.instagramReels.hashtags.join(' ')}`);
  lines.push('');

  if (script.groundedFactsSummary || script.groundingSources.length > 0) {
    lines.push('## 7. Zweryfikowane fakty i źródła');
    if (script.groundedFactsSummary) {
      lines.push(script.groundedFactsSummary);
    }
    for (const src of script.groundingSources) {
      lines.push(`- [${src.title}](${src.uri})`);
    }
    lines.push('');
  }

  if (script.automationPack) {
    const p = script.automationPack;
    lines.push('## 8. Pakiet 12 punktów automatyzacji (raport-finansowy24.pl)');
    if (p.seoKeywords?.length) {
      lines.push(`- **Frazy SEO:** ${p.seoKeywords.join(', ')}`);
    }
    lines.push(`- **Miniatura (2–4 słowa):** ${p.thumbnailConcept.overlayWords} · ${p.thumbnailConcept.visualMotif}`);
    lines.push(`- **Karta / Ekran końcowy / Komentarz:** ${p.endScreenAndCards.cardHookText} | ${p.endScreenAndCards.endScreenCta} | ${p.endScreenAndCards.pinnedComment}`);
    lines.push(`- **Blog SEO (${p.blogPostOutline.ctaUrl}):** **${p.blogPostOutline.seoTitle}** — ${p.blogPostOutline.metaDescription}`);
    lines.push(`- **Playlista:** ${p.playlistRecommendation.playlistTitle} — ${p.playlistRecommendation.playlistDescription}`);
    lines.push(`- **Współpraca:** ${p.creatorCollabIdea.formatLabel} (${p.creatorCollabIdea.partnerNiche}): ${p.creatorCollabIdea.conceptSummary}`);
    lines.push(`- **Społeczność:** ${p.communityPrompt.pinnedQuestion} [${p.communityPrompt.pollOptions.join(' / ')}]`);
    lines.push(`- **Batching (3 warianty):** ${p.consistencyBatchPlan.batchVariants.join(' | ')}`);
    lines.push(`- **Następny krok:** ${p.consistencyBatchPlan.automationNextStep}`);
    lines.push('');
  }

  lines.push('## 9. Źródło i zastrzeżenie informacyjne');
  if (sourceArticle?.title) {
    lines.push(
      `- **Źródło artykułu:** ${sourceArticle.title}${sourceArticle.url ? ` (${sourceArticle.url})` : ''}`,
    );
  }
  if (script.sourceLabel) {
    lines.push(`- **Oznaczenie źródła w materiale:** ${script.sourceLabel}`);
  }
  lines.push(
    '- **Zastrzeżenie:** Materiał ma charakter informacyjno-edukacyjny i nie stanowi indywidualnej porady inwestycyjnej ani finansowej.',
  );
  if (script.matchedOffer || script.offerDecisionSnapshot?.canonicalUrl) {
    lines.push(
      '- **Ujawnienie handlowe:** Zakończenie lub przypięty komentarz mogą zawierać link partnerski do raport-finansowy24.pl.',
    );
  }
  lines.push('');

  return lines.join('\n');
}

export async function exportScriptToNotebookLm(params: {
  accessToken: string;
  entry: SavedScriptEntry;
  sourceArticle?: { title: string; url?: string } | null;
}): Promise<NotebookLmExportResult> {
  const { accessToken, entry, sourceArticle } = params;
  const effectiveArticle = sourceArticle ?? {
    title: entry.articleTitle,
    url: entry.articleUrl,
  };

  const notebookTitle = buildNotebookTitle(entry.script.scriptTitle, entry.createdAt);
  const flowMarkdownContent = formatScriptForGoogleFlowNotebook({
    script: entry.script,
    attachedAssets: entry.attachedAssets,
    sourceArticle: effectiveArticle,
    createdAt: entry.createdAt,
  });

  const res = await apiFetch('/api/notebooklm/export', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      accessToken,
      notebookTitle,
      sourceTitle: `Short 9:16 (${entry.script.clips.length} scen): ${entry.script.scriptTitle}`,
      flowMarkdownContent,
      articleUrl: effectiveArticle?.url,
      articleTitle: effectiveArticle?.title,
    }),
  });

  const rawText = await res.text().catch(() => '');
  let data: {
    error?: string;
    code?: string;
    needsFallback?: boolean;
    notebookId?: string;
    notebookTitle?: string;
    notebookUrl?: string;
    syncedAt?: string;
    sourceCount?: number;
    articleSourceAdded?: boolean;
    warning?: string;
  } = {};

  if (rawText) {
    try {
      data = JSON.parse(rawText) as typeof data;
    } catch {
      data = {};
    }
  }

  if (!res.ok) {
    const looksLikeHtmlProxy = /^\s*</.test(rawText);
    const defaultMsg = looksLikeHtmlProxy
      ? `Warstwa proxy odrzuciła żądanie NotebookLM (HTTP ${res.status}). Odśwież stronę lub użyj zapisu Google Doc.`
      : `Nie udało się utworzyć notatnika w NotebookLM (HTTP ${res.status}).`;
    const fallbackAllowed =
      data.needsFallback ??
      (res.status === 403 || res.status === 404 || res.status >= 500 || looksLikeHtmlProxy);
    throw new NotebookLmApiError(
      data.error || defaultMsg,
      res.status,
      data.code || (looksLikeHtmlProxy ? 'PROXY_FORBIDDEN' : undefined),
      Boolean(fallbackAllowed),
    );
  }

  return {
    notebookId: data.notebookId || '',
    notebookTitle: data.notebookTitle || notebookTitle,
    notebookUrl: data.notebookUrl || 'https://notebooklm.google.com/',
    syncedAt: data.syncedAt || new Date().toISOString(),
    sourceCount: data.sourceCount ?? 1,
    articleSourceAdded: Boolean(data.articleSourceAdded),
    warning: data.warning,
  };
}
