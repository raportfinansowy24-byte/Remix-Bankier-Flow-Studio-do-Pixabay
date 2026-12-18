import { type jsPDF as JsPdfInstance } from 'jspdf';
import { type GeneratedScript, type VisualAsset } from '../types.ts';
import { buildDriveAssetFilename } from './drive.ts';
import { importWithRetry } from './lazyWithRetry.ts';

interface LoadedRobotoFonts {
  regular: string;
  bold: string;
  italic: string;
}

interface LoadedImageAsset {
  dataUrl: string;
  width: number;
  height: number;
}

let cachedRobotoFontsPromise: Promise<LoadedRobotoFonts> | null = null;

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

async function fetchFontBase64(path: string): Promise<string> {
  const res = await fetch(path);
  if (!res.ok) {
    throw new Error(`Nie udało się wczytać fontu PDF (${path}, HTTP ${res.status}).`);
  }
  const buf = await res.arrayBuffer();
  return arrayBufferToBase64(buf);
}

async function loadRobotoFonts(): Promise<LoadedRobotoFonts> {
  if (!cachedRobotoFontsPromise) {
    cachedRobotoFontsPromise = Promise.all([
      fetchFontBase64('/fonts/Roboto-Regular.ttf'),
      fetchFontBase64('/fonts/Roboto-Medium.ttf'),
      fetchFontBase64('/fonts/Roboto-Italic.ttf'),
    ])
      .then(([regular, bold, italic]) => ({ regular, bold, italic }))
      .catch((err) => {
        cachedRobotoFontsPromise = null;
        throw err;
      });
  }
  return cachedRobotoFontsPromise;
}

function registerRobotoFonts(doc: JsPdfInstance, fonts: LoadedRobotoFonts): void {
  doc.addFileToVFS('Roboto-Regular.ttf', fonts.regular);
  doc.addFont('Roboto-Regular.ttf', 'Roboto', 'normal');

  doc.addFileToVFS('Roboto-Medium.ttf', fonts.bold);
  doc.addFont('Roboto-Medium.ttf', 'Roboto', 'bold');

  doc.addFileToVFS('Roboto-Italic.ttf', fonts.italic);
  doc.addFont('Roboto-Italic.ttf', 'Roboto', 'italic');

  doc.setFont('Roboto', 'normal');
}

function countWords(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

function formatDateTimePl(iso?: string): string {
  try {
    return new Intl.DateTimeFormat('pl-PL', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(iso ? new Date(iso) : new Date());
  } catch {
    return new Date().toLocaleDateString('pl-PL');
  }
}

function sanitizePdfSlug(raw: string): string {
  return (
    raw
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/gi, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 44) || 'bankier-flow'
  );
}

async function loadImageForPdf(src: string): Promise<LoadedImageAsset | null> {
  if (!src || typeof document === 'undefined') return null;

  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.referrerPolicy = 'no-referrer';

    const timer = window.setTimeout(() => {
      resolve(null);
    }, 5000);

    img.onload = () => {
      window.clearTimeout(timer);
      try {
        const maxSide = 360;
        const naturalW = img.naturalWidth || 180;
        const naturalH = img.naturalHeight || 180;
        const scale = Math.min(1, maxSide / Math.max(naturalW, naturalH));
        const targetW = Math.max(1, Math.round(naturalW * scale));
        const targetH = Math.max(1, Math.round(naturalH * scale));

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.drawImage(img, 0, 0, targetW, targetH);
        resolve({
          dataUrl: canvas.toDataURL('image/jpeg', 0.86),
          width: targetW,
          height: targetH,
        });
      } catch {
        resolve(null);
      }
    };

    img.onerror = () => {
      window.clearTimeout(timer);
      resolve(null);
    };

    img.src = src;
  });
}

export async function buildScriptPdfBlob(params: {
  script: GeneratedScript;
  attachedAssets?: VisualAsset[];
  sourceArticle?: { title: string; url?: string | null } | null;
  createdAt?: string;
}): Promise<Blob> {
  const { script, attachedAssets = [], sourceArticle, createdAt } = params;

  const [{ jsPDF }, fonts, resolvedImages] = await Promise.all([
    importWithRetry(() => import('jspdf')),
    loadRobotoFonts(),
    Promise.all(
      attachedAssets.map(async (asset) => {
        if (asset.mediaType !== 'image') return null;
        return loadImageForPdf(asset.previewUrl || asset.url);
      }),
    ),
  ]);

  const doc = new jsPDF({
    orientation: 'portrait',
    unit: 'pt',
    format: 'a4',
    compress: true,
  });

  registerRobotoFonts(doc, fonts);

  const pageW = doc.internal.pageSize.getWidth();
  const pageH = doc.internal.pageSize.getHeight();
  const marginX = 36;
  const topMargin = 42;
  const bottomMargin = 42;
  const contentW = pageW - marginX * 2;
  const maxY = pageH - bottomMargin;
  const generatedStamp = formatDateTimePl(createdAt);

  doc.setProperties({
    title: `${script.scriptTitle} — Plan produkcji 9:16`,
    subject: 'Plan produkcji Shorta 9:16 (tekst + sceny Pixabay & Pexels Full HD)',
    author: 'Bankier Stock Studio',
    creator: 'Bankier Stock Studio (jsPDF)',
  });

  let y = topMargin;

  const drawRunningHeader = () => {
    doc.setFont('Roboto', 'normal');
    doc.setFontSize(8);
    doc.setTextColor('#64748B');
    const shortTitle =
      script.scriptTitle.length > 68
        ? `${script.scriptTitle.slice(0, 65)}...`
        : script.scriptTitle;
    doc.text(`Bankier Stock Studio · ${shortTitle}`, marginX, 24);
    doc.setTextColor('#047857');
    doc.text('Plan produkcji 9:16', pageW - marginX, 24, { align: 'right' });
    doc.setDrawColor('#E2E8F0');
    doc.setLineWidth(0.6);
    doc.line(marginX, 30, pageW - marginX, 30);
  };

  const nextPage = () => {
    doc.addPage();
    drawRunningHeader();
    y = topMargin;
  };

  const ensureSpace = (neededPt: number) => {
    if (y + neededPt > maxY && y > topMargin + 8) {
      nextPage();
    }
  };

  const splitLines = (
    text: string,
    maxWidth: number,
    fontSize: number,
    style: 'normal' | 'bold' | 'italic' = 'normal',
  ): string[] => {
    doc.setFont('Roboto', style);
    doc.setFontSize(fontSize);
    const clean = (text || '').trim();
    if (!clean) return [];
    return doc.splitTextToSize(clean, maxWidth) as string[];
  };

  const drawWrappedText = (
    lines: string[],
    x: number,
    startY: number,
    lineHeight: number,
    fontSize: number,
    color: string,
    style: 'normal' | 'bold' | 'italic' = 'normal',
  ): number => {
    if (lines.length === 0) return startY;
    doc.setFont('Roboto', style);
    doc.setFontSize(fontSize);
    doc.setTextColor(color);
    let currY = startY;
    for (const line of lines) {
      doc.text(line, x, currY);
      currY += lineHeight;
    }
    return currY;
  };

  const drawSectionHeading = (title: string) => {
    ensureSpace(26);
    doc.setFont('Roboto', 'bold');
    doc.setFontSize(9.5);
    doc.setTextColor('#0F172A');
    doc.text(title, marginX, y);
    y += 7;
  };

  // 1. Header & Title
  doc.setFont('Roboto', 'bold');
  doc.setFontSize(8.5);
  doc.setTextColor('#047857');
  doc.text('ARKUSZ PRODUKCJI WIDEO 9:16 · PIXABAY & PEXELS FULL HD', marginX, y);
  y += 16;

  const titleLines = splitLines(script.scriptTitle, contentW, 16.5, 'bold');
  y = drawWrappedText(titleLines, marginX, y, 20.5, 16.5, '#0F172A', 'bold');
  y += 2;

  if (sourceArticle?.title) {
    const articleLines = splitLines(
      `Artykuł źródłowy: ${sourceArticle.title}`,
      contentW,
      9,
      'normal',
    );
    y = drawWrappedText(articleLines, marginX, y, 12.5, 9, '#334155', 'normal');
    if (sourceArticle.url) {
      const linkLines = splitLines(sourceArticle.url, contentW, 8.2, 'normal');
      doc.setFont('Roboto', 'normal');
      doc.setFontSize(8.2);
      doc.setTextColor('#047857');
      if (linkLines[0]) {
        doc.textWithLink(linkLines[0], marginX, y, { url: sourceArticle.url });
        y += 12;
      }
    } else {
      y += 2;
    }
  }

  y += 4;

  // 2. Strategy Metadata 4-Column Grid
  const metaCols = [
    { label: 'CZAS CAŁKOWITY', value: `${script.totalDurationSec}s (${script.clips.length} scen)` },
    { label: 'FORMUŁA HOOKA', value: script.hookAnalysis.formulaLabel },
    { label: 'FORMAT WIDEO', value: script.hookAnalysis.formatLabel },
    { label: 'WYZWALACZE', value: script.hookAnalysis.triggersUsed.join(', ') || 'Brak' },
  ];
  const colW = contentW / 4;
  const metaWrapped = metaCols.map((col) =>
    splitLines(col.value, colW - 14, 8.6, 'bold'),
  );
  const maxMetaLines = Math.max(1, ...metaWrapped.map((l) => l.length));
  const metaBoxH = 22 + maxMetaLines * 11.5;

  ensureSpace(metaBoxH + 10);
  doc.setFillColor('#F8FAFC');
  doc.setDrawColor('#E2E8F0');
  doc.setLineWidth(0.75);
  doc.rect(marginX, y, contentW, metaBoxH, 'FD');

  metaCols.forEach((col, idx) => {
    const cx = marginX + idx * colW;
    if (idx > 0) {
      doc.line(cx, y, cx, y + metaBoxH);
    }
    doc.setFont('Roboto', 'bold');
    doc.setFontSize(7.2);
    doc.setTextColor('#64748B');
    doc.text(col.label, cx + 7, y + 12);
    drawWrappedText(metaWrapped[idx], cx + 7, y + 24, 11.5, 8.6, '#0F172A', 'bold');
  });
  y += metaBoxH + 8;

  // 3. Strategy Compliance Note
  const complianceText =
    `Ocena zgodności ze strategią: ${script.hookAnalysis.viralComplianceNote} ` +
    `[Hook: ${script.hookAnalysis.wordCount} słów · liczba (opcjonalna): ${
      script.hookAnalysis.hasConcreteNumber ? 'Tak' : 'Nie'
    }]`;
  const complianceLines = splitLines(complianceText, contentW - 18, 8.6, 'normal');
  const complianceH = 14 + complianceLines.length * 11.5;

  ensureSpace(complianceH + 12);
  doc.setFillColor('#ECFDF5');
  doc.setDrawColor('#A7F3D0');
  doc.rect(marginX, y, contentW, complianceH, 'FD');
  drawWrappedText(complianceLines, marginX + 9, y + 14, 11.5, 8.6, '#065F46', 'normal');
  y += complianceH + 14;

  // 4. Full Voiceover (Teleprompter)
  const combinedVoiceover = script.clips.map((c) => c.voiceoverPl).join(' ').trim();
  const totalVoiceWords = countWords(combinedVoiceover);
  drawSectionHeading(
    `PEŁNY TEKST LEKTORA (PL) · ${totalVoiceWords} SŁÓW · ~${script.totalDurationSec}s`,
  );

  const fullVoiceLines = splitLines(combinedVoiceover, contentW - 22, 10.2, 'normal');
  const fullVoiceH = 16 + Math.max(1, fullVoiceLines.length) * 14.5;
  ensureSpace(fullVoiceH + 14);
  doc.setFillColor('#F8FAFC');
  doc.setDrawColor('#CBD5E1');
  doc.rect(marginX, y, contentW, fullVoiceH, 'FD');
  doc.setFillColor('#059669');
  doc.rect(marginX, y, 3.2, fullVoiceH, 'F');
  drawWrappedText(fullVoiceLines, marginX + 12, y + 16, 14.5, 10.2, '#0F172A', 'normal');
  y += fullVoiceH + 16;

  // 5. Scene-by-scene Production Plan
  drawSectionHeading('PLAN PRODUKCJI SCENA PO SCENIE (TEKST + KRYTERIA STOCKOWE 9:16)');

  const textColLeftW = Math.floor(contentW * 0.46);
  const textColRightW = contentW - textColLeftW;
  const lastSceneIndex = script.clips[script.clips.length - 1]?.index ?? script.clips.length;

  for (const clip of script.clips) {
    const onScreenWords = countWords(clip.onScreenText);
    const voiceWords = countWords(clip.voiceoverPl);
    const sceneTargetSec =
      clip.targetDurationSec ?? (Math.max(2, (clip.endSec || 4) - (clip.startSec || 0)) || 3.8);

    const onScreenLines = splitLines(clip.onScreenText, textColLeftW - 18, 9.8, 'bold');
    const voiceLines = splitLines(clip.voiceoverPl, textColRightW - 18, 9.4, 'normal');
    const visualLines = splitLines(
      clip.visualCriteriaPl || 'Automatyczne dopasowanie do tematu sceny.',
      contentW - 22,
      9.1,
      'normal',
    );
    const queryParts = [
      clip.stockSearchQueries?.specific,
      clip.stockSearchQueries?.metaphor,
      clip.stockSearchQueries?.broad,
      clip.stockSearchQueries?.polishQuery ? `PL: ${clip.stockSearchQueries.polishQuery}` : '',
    ].filter(Boolean);
    const cueText = `Zapytania Pixabay/Pexels: ${queryParts.join(' · ') || '—'}${
      clip.negativeExclusions && clip.negativeExclusions.length > 0
        ? ` | Wykluczenia: ${clip.negativeExclusions.join(', ')}`
        : ''
    }`;
    const cueLines = splitLines(cueText, contentW - 22, 8.4, 'normal');

    const altLinesList: string[][] = [];
    if (
      clip.index === 1 &&
      script.hookAnalysis.hookAlternatives &&
      script.hookAnalysis.hookAlternatives.length > 0
    ) {
      for (const alt of script.hookAnalysis.hookAlternatives) {
        altLinesList.push(
          splitLines(
            `• ${alt.angleLabel} (${alt.wordCount} słów): ${alt.hookText} | Lektor: „${alt.voiceoverOpening}”`,
            contentW - 20,
            8.2,
            'normal',
          ),
        );
      }
    } else if (
      clip.index === lastSceneIndex &&
      script.ctaAlternatives &&
      script.ctaAlternatives.length > 0
    ) {
      for (const alt of script.ctaAlternatives) {
        altLinesList.push(
          splitLines(
            `• ${alt.angleLabel}: ${alt.ctaOnScreenText} | Lektor: „${alt.ctaVoiceoverPl}”`,
            contentW - 20,
            8.2,
            'normal',
          ),
        );
      }
    }

    const headerH = 24;
    const textRowH =
      26 +
      Math.max(
        Math.max(1, onScreenLines.length) * 13.5,
        Math.max(1, voiceLines.length) * 13,
      );
    const visualRowH =
      26 + Math.max(1, visualLines.length) * 12.5 + 8 + Math.max(1, cueLines.length) * 11.5;

    const altTotalLines = altLinesList.reduce((acc, arr) => acc + arr.length, 0);
    const altRowH =
      altLinesList.length > 0 ? 22 + altTotalLines * 11.2 + (altLinesList.length - 1) * 2 : 0;

    const totalClipH = headerH + textRowH + visualRowH + altRowH;

    // Keep entire clip card together whenever it fits a single page
    if (totalClipH <= maxY - topMargin) {
      ensureSpace(totalClipH + 10);
    } else {
      ensureSpace(headerH + textRowH + 20);
    }

    const cardStartY = y;

    // Dark Header Bar
    doc.setFillColor('#0F172A');
    doc.rect(marginX, y, contentW, headerH, 'F');
    doc.setFont('Roboto', 'bold');
    doc.setFontSize(9.8);
    doc.setTextColor('#FFFFFF');
    doc.text(
      `SCENA ${clip.index} (${clip.startSec}s–${clip.endSec}s) · ${clip.roleLabel}`,
      marginX + 9,
      y + 15.5,
    );
    doc.setFont('Roboto', 'normal');
    doc.setFontSize(8.2);
    doc.setTextColor('#CBD5E1');
    doc.text(
      `1080×1920 Full HD · ${sceneTargetSec}s`,
      pageW - marginX - 9,
      y + 15.5,
      { align: 'right' },
    );
    y += headerH;

    // Text Row: On-Screen + Voiceover
    doc.setFillColor('#FFFFFF');
    doc.setDrawColor('#CBD5E1');
    doc.setLineWidth(0.75);
    doc.rect(marginX, y, contentW, textRowH, 'FD');
    doc.line(marginX + textColLeftW, y, marginX + textColLeftW, y + textRowH);

    doc.setFont('Roboto', 'bold');
    doc.setFontSize(7.4);
    doc.setTextColor('#64748B');
    doc.text(
      `NAPISY NA EKRANIE (BEZ DŹWIĘKU) · ${onScreenWords} SŁÓW`,
      marginX + 9,
      y + 13,
    );
    drawWrappedText(onScreenLines, marginX + 9, y + 26, 13.5, 9.8, '#0F172A', 'bold');

    doc.setFont('Roboto', 'bold');
    doc.setFontSize(7.4);
    doc.setTextColor('#64748B');
    doc.text(
      `TEKST LEKTORA (PL) · ${voiceWords} SŁÓW · ~${clip.estimatedSpeechSec}s`,
      marginX + textColLeftW + 9,
      y + 13,
    );
    drawWrappedText(
      voiceLines,
      marginX + textColLeftW + 9,
      y + 26,
      13,
      9.4,
      '#1E293B',
      'normal',
    );
    y += textRowH;

    // If an extraordinarily long clip overflowed before visual prompt, move cleanly
    if (y + visualRowH > maxY && cardStartY === topMargin) {
      nextPage();
    }

    // Visual Prompt Row
    doc.setFillColor('#F8FAFC');
    doc.setDrawColor('#CBD5E1');
    doc.rect(marginX, y, contentW, visualRowH, 'FD');
    doc.setFillColor('#059669');
    doc.rect(marginX, y, 3.2, visualRowH, 'F');

    doc.setFont('Roboto', 'bold');
    doc.setFontSize(7.6);
    doc.setTextColor('#047857');
    doc.text(
      'KRYTERIA WIZUALNE I ZAPYTANIA STOCKOWE 9:16 (PIXABAY / PEXELS)',
      marginX + 11,
      y + 13,
    );
    const afterVisualY = drawWrappedText(
      visualLines,
      marginX + 11,
      y + 26,
      12.5,
      9.1,
      '#0F172A',
      'normal',
    );
    doc.setDrawColor('#E2E8F0');
    doc.line(marginX + 11, afterVisualY - 4, pageW - marginX - 10, afterVisualY - 4);
    drawWrappedText(
      cueLines,
      marginX + 11,
      afterVisualY + 7,
      11.5,
      8.4,
      '#334155',
      'normal',
    );
    y += visualRowH;

    // Alternatives Row (if present)
    if (altRowH > 0) {
      doc.setFillColor('#ECFDF5');
      doc.setDrawColor('#A7F3D0');
      doc.rect(marginX, y, contentW, altRowH, 'FD');
      doc.setFont('Roboto', 'bold');
      doc.setFontSize(7.4);
      doc.setTextColor('#065F46');
      doc.text(
        clip.index === 1
          ? 'ALTERNATYWNE WARIANTY HOOKA (0–2s)'
          : `ALTERNATYWNE WARIANTY CTA (SCENA ${lastSceneIndex})`,
        marginX + 10,
        y + 12,
      );
      let altY = y + 23;
      for (const altItemLines of altLinesList) {
        altY = drawWrappedText(altItemLines, marginX + 10, altY, 11.2, 8.2, '#1E293B', 'normal');
        altY += 2;
      }
      y += altRowH;
    }

    y += 12;
  }

  // 6. Attached Visual Assets (with embedded thumbnails)
  if (attachedAssets.length > 0) {
    drawSectionHeading(`DOKLEJONE ZDJĘCIA I ZASOBY WIZUALNE 9:16 (${attachedAssets.length})`);

    for (let idx = 0; idx < attachedAssets.length; idx++) {
      const asset = attachedAssets[idx];
      const loadedImg = resolvedImages[idx];
      const clipLabel =
        asset.assignedClip === 'auto' ? 'Auto w klipach' : `Klip ${asset.assignedClip}`;
      const sourceLabel =
        asset.sourceKind === 'offer_page'
          ? 'Strona oferty'
          : asset.sourceKind === 'local_upload'
          ? 'Plik z dysku'
          : asset.sourceKind === 'bankier_article'
          ? 'Bankier.pl'
          : 'Źródło prasowe';
      const driveName = buildDriveAssetFilename(asset, idx);

      const thumbBoxW = 64;
      const detailsW = contentW - thumbBoxW - 14;
      const assetTitleLines = splitLines(`[${clipLabel} | 9:16] ${asset.title}`, detailsW, 9.2, 'bold');
      const assetMetaLines = splitLines(
        `Źródło: ${sourceLabel} (${asset.domain}) · Plik: ${driveName}`,
        detailsW,
        8.2,
        'normal',
      );
      const urlText = asset.url.startsWith('data:')
        ? 'Lokalny plik obrazu 9:16 dołączony z dysku twórcy'
        : asset.url;
      const assetUrlLines = splitLines(urlText, detailsW, 7.8, 'normal');

      const textH =
        16 +
        assetTitleLines.length * 12 +
        assetMetaLines.length * 11 +
        Math.min(2, assetUrlLines.length) * 10.5;
      const rowH = Math.max(96, textH);

      ensureSpace(rowH + 6);
      doc.setFillColor('#FFFFFF');
      doc.setDrawColor('#E2E8F0');
      doc.setLineWidth(0.75);
      doc.rect(marginX, y, contentW, rowH, 'FD');
      doc.line(marginX + thumbBoxW, y, marginX + thumbBoxW, y + rowH);

      if (loadedImg) {
        const maxDrawW = thumbBoxW - 12;
        const maxDrawH = rowH - 12;
        const fitScale = Math.min(maxDrawW / loadedImg.width, maxDrawH / loadedImg.height);
        const drawW = loadedImg.width * fitScale;
        const drawH = loadedImg.height * fitScale;
        const imgX = marginX + (thumbBoxW - drawW) / 2;
        const imgY = y + (rowH - drawH) / 2;
        doc.addImage(loadedImg.dataUrl, 'JPEG', imgX, imgY, drawW, drawH);
      } else {
        doc.setFont('Roboto', 'bold');
        doc.setFontSize(8);
        doc.setTextColor('#64748B');
        doc.text(
          asset.mediaType === 'video' ? 'WIDEO' : 'GRAFIKA',
          marginX + thumbBoxW / 2,
          y + rowH / 2 + 3,
          { align: 'center' },
        );
      }

      let tx = marginX + thumbBoxW + 8;
      let ty = y + 14;
      ty = drawWrappedText(assetTitleLines, tx, ty, 12, 9.2, '#0F172A', 'bold');
      ty = drawWrappedText(assetMetaLines, tx, ty + 1, 11, 8.2, '#475569', 'normal');
      if (!asset.url.startsWith('data:') && assetUrlLines[0]) {
        doc.setFont('Roboto', 'normal');
        doc.setFontSize(7.8);
        doc.setTextColor('#047857');
        doc.textWithLink(assetUrlLines[0], tx, ty + 1, { url: asset.url });
      } else {
        drawWrappedText(
          assetUrlLines.slice(0, 1),
          tx,
          ty + 1,
          10.5,
          7.8,
          '#64748B',
          'italic',
        );
      }

      y += rowH + 6;
    }

    y += 8;
  }

  // 7. Matched Affiliate Offer
  if (script.matchedOffer) {
    drawSectionHeading('DOPASOWANA OFERTA AFILIACYJNA (OFERTY-KREDYTOWE.PL)');

    const offerHeadLines = splitLines(
      `${script.matchedOffer.title} · ${script.matchedOffer.categoryLabel} (Dopasowanie: ${script.matchedOffer.relevanceScore}/100)`,
      contentW - 18,
      9.8,
      'bold',
    );
    const reasonLines = splitLines(script.matchedOffer.relevanceReason, contentW - 18, 8.8, 'normal');
    const bridgeLines = splitLines(
      `Mostek w scenie finałowej: „${script.matchedOffer.clip3BridgeLine}”`,
      contentW - 18,
      8.8,
      'normal',
    );
    const commentLines = splitLines(
      `Przypięty komentarz: ${script.matchedOffer.pinnedCommentText}`,
      contentW - 18,
      8.8,
      'normal',
    );
    const urlLines = splitLines(
      `Link partnerski: ${script.matchedOffer.targetUrl}`,
      contentW - 18,
      8.4,
      'normal',
    );

    const offerH =
      22 +
      offerHeadLines.length * 13 +
      reasonLines.length * 12 +
      bridgeLines.length * 12 +
      commentLines.length * 12 +
      urlLines.length * 11.5;

    ensureSpace(offerH + 14);
    doc.setFillColor('#F8FAFC');
    doc.setDrawColor('#CBD5E1');
    doc.rect(marginX, y, contentW, offerH, 'FD');

    let oy = y + 15;
    oy = drawWrappedText(offerHeadLines, marginX + 9, oy, 13, 9.8, '#0F172A', 'bold');
    oy = drawWrappedText(reasonLines, marginX + 9, oy + 2, 12, 8.8, '#334155', 'normal');
    oy = drawWrappedText(bridgeLines, marginX + 9, oy + 2, 12, 8.8, '#0F172A', 'normal');
    oy = drawWrappedText(commentLines, marginX + 9, oy + 2, 12, 8.8, '#1E293B', 'normal');

    doc.setFont('Roboto', 'normal');
    doc.setFontSize(8.4);
    doc.setTextColor('#047857');
    if (urlLines[0]) {
      doc.textWithLink(urlLines[0], marginX + 9, oy + 2, {
        url: script.matchedOffer.targetUrl,
      });
    }
    y += offerH + 14;
  }

  // 8. Social Media Captions & Hashtags
  drawSectionHeading('OPISY I HASHTAGI POD PLATFORMY (9:16)');

  const socialRows = [
    {
      platform: 'TikTok',
      title: '',
      caption: script.socialMeta.tiktok.caption,
      tags: script.socialMeta.tiktok.hashtags.join(' '),
    },
    {
      platform: 'YouTube Shorts',
      title: `Tytuł: ${script.socialMeta.youtubeShorts.title}`,
      caption: script.socialMeta.youtubeShorts.caption,
      tags: script.socialMeta.youtubeShorts.hashtags.join(' '),
    },
    {
      platform: 'Instagram Reels',
      title: '',
      caption: script.socialMeta.instagramReels.caption,
      tags: script.socialMeta.instagramReels.hashtags.join(' '),
    },
  ];

  const platformColW = 115;
  const captionColW = contentW - platformColW;

  for (const row of socialRows) {
    const titleLinesRow = row.title ? splitLines(row.title, captionColW - 16, 8.8, 'bold') : [];
    const capLines = splitLines(row.caption, captionColW - 16, 8.6, 'normal');
    const tagLines = splitLines(row.tags, captionColW - 16, 8.1, 'normal');

    const rowH =
      16 +
      (titleLinesRow.length > 0 ? titleLinesRow.length * 12 + 2 : 0) +
      capLines.length * 11.8 +
      (tagLines.length > 0 ? tagLines.length * 11 + 3 : 0);

    ensureSpace(rowH + 4);
    doc.setFillColor('#F8FAFC');
    doc.setDrawColor('#CBD5E1');
    doc.rect(marginX, y, platformColW, rowH, 'FD');

    doc.setFillColor('#FFFFFF');
    doc.rect(marginX + platformColW, y, captionColW, rowH, 'FD');

    doc.setFont('Roboto', 'bold');
    doc.setFontSize(9);
    doc.setTextColor('#0F172A');
    doc.text(row.platform, marginX + 8, y + 16);

    let cy = y + 14;
    if (titleLinesRow.length > 0) {
      cy = drawWrappedText(
        titleLinesRow,
        marginX + platformColW + 8,
        cy,
        12,
        8.8,
        '#0F172A',
        'bold',
      );
      cy += 2;
    }
    cy = drawWrappedText(
      capLines,
      marginX + platformColW + 8,
      cy,
      11.8,
      8.6,
      '#1E293B',
      'normal',
    );
    if (tagLines.length > 0) {
      drawWrappedText(
        tagLines,
        marginX + platformColW + 8,
        cy + 2,
        11,
        8.1,
        '#047857',
        'normal',
      );
    }

    y += rowH;
  }

  y += 14;

  // 9. Grounded Facts & Sources
  if (script.groundedFactsSummary || script.groundingSources.length > 0) {
    drawSectionHeading('WERYFIKACJA FAKTÓW I ŹRÓDŁA GOOGLE SEARCH');

    if (script.groundedFactsSummary) {
      const factLines = splitLines(script.groundedFactsSummary, contentW, 8.5, 'normal');
      ensureSpace(factLines.length * 11.5 + 8);
      y = drawWrappedText(factLines, marginX, y + 4, 11.5, 8.5, '#334155', 'normal');
      y += 4;
    }

    for (const src of script.groundingSources) {
      const srcLines = splitLines(`• ${src.title} — ${src.uri}`, contentW, 8.2, 'normal');
      ensureSpace(srcLines.length * 11.5 + 4);
      doc.setFont('Roboto', 'normal');
      doc.setFontSize(8.2);
      doc.setTextColor('#047857');
      if (srcLines[0]) {
        doc.textWithLink(srcLines[0], marginX, y + 4, { url: src.uri });
        y += 11.5;
        if (srcLines.length > 1) {
          y = drawWrappedText(srcLines.slice(1), marginX + 8, y + 2, 11.5, 8.2, '#047857', 'normal');
        }
      }
    }
  }

  // 10. 12-Point Automation Summary
  if (script.automationPack) {
    const pack = script.automationPack;
    drawSectionHeading('PAKIET AUTOMATYZACJI (MINIATURA, BLOG SEO, PLAYLISTA, SPOŁECZNOŚĆ)');
    const packRows = [
      `Frazy SEO: ${pack.seoKeywords.join(', ')}`,
      `Miniatura: ${pack.thumbnailConcept.overlayWords} (${pack.thumbnailConcept.visualMotif})`,
      `Karta i ekran końcowy: ${pack.endScreenAndCards.cardHookText} · ${pack.endScreenAndCards.endScreenCta}`,
      `Wpis SEO na bloga: ${pack.blogPostOutline.seoTitle} (${pack.blogPostOutline.ctaUrl})`,
      `Playlista: ${pack.playlistRecommendation.playlistTitle}`,
      `Pytanie do społeczności: ${pack.communityPrompt.pinnedQuestion} [${pack.communityPrompt.pollOptions.join(' / ')}]`,
      `Batching: ${pack.consistencyBatchPlan.batchVariants.join(' · ')}`,
    ];
    for (const rowText of packRows) {
      const rLines = splitLines(`• ${rowText}`, contentW, 8.4, 'normal');
      ensureSpace(rLines.length * 11.5 + 4);
      y = drawWrappedText(rLines, marginX, y + 3, 11.5, 8.4, '#334155', 'normal');
      y += 2;
    }
  }

  // Stamp page footers across all pages
  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    doc.setDrawColor('#E2E8F0');
    doc.setLineWidth(0.6);
    doc.line(marginX, pageH - 30, pageW - marginX, pageH - 30);

    doc.setFont('Roboto', 'normal');
    doc.setFontSize(8);
    doc.setTextColor('#64748B');
    doc.text(`Wygenerowano: ${generatedStamp} · Bankier Stock Studio`, marginX, pageH - 18);
    doc.text(`Strona ${p} z ${totalPages}`, pageW - marginX, pageH - 18, { align: 'right' });
  }

  return doc.output('blob');
}

export async function exportScriptToPdf(params: {
  script: GeneratedScript;
  attachedAssets?: VisualAsset[];
  sourceArticle?: { title: string; url?: string | null } | null;
  createdAt?: string;
}): Promise<string> {
  const blob = await buildScriptPdfBlob(params);
  const slug = sanitizePdfSlug(params.script.scriptTitle);
  const filename = `skrypt-916-${slug}.pdf`;

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);

  return filename;
}
