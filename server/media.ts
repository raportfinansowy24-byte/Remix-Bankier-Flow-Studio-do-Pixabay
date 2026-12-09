import sharp from 'sharp';
import { type VisualAsset } from '../src/types.ts';
import {
  formatReadableGeminiError,
  runWithGeminiFailover,
  shouldFallbackToLiteModel,
} from './gemini.ts';

export const STRICT_916_WIDTH = 1080;
export const STRICT_916_HEIGHT = 1920;

const WATERMARK_OR_STOCK_PATTERNS = [
  'shutterstock',
  'istockphoto',
  'gettyimages',
  'alamy',
  'depositphotos',
  '123rf',
  'dreamstime',
  'vecteezy',
  'watermark',
  'stock-photo',
  'znak-wodny',
];

const UI_ICON_PATTERNS = [
  'favicon',
  'sprite',
  'pixel',
  '1x1',
  'spacer',
  'blank.',
  'arrow',
  'chevron',
  'hamburger',
  'cookie',
  'rodo',
  'consent',
  '/icons/',
  '/icon-',
  'img/home.svg',
  'img/logo.svg',
  'doubleclick',
  'google-analytics',
  'facebook.com/tr',
];

function isPublicSafeUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '::1' ||
      host.endsWith('.local') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isCleanMediaCandidate(
  url: string,
  alt: string,
  widthHint?: number,
  heightHint?: number,
): boolean {
  if (!isPublicSafeUrl(url)) return false;
  const lowerUrl = url.toLowerCase();
  const lowerAlt = alt.toLowerCase();

  if (lowerUrl.startsWith('data:') || lowerUrl.endsWith('.ico')) return false;
  if (WATERMARK_OR_STOCK_PATTERNS.some((p) => lowerUrl.includes(p) || lowerAlt.includes(p))) {
    return false;
  }
  if (UI_ICON_PATTERNS.some((p) => lowerUrl.includes(p))) {
    return false;
  }
  if (lowerUrl.endsWith('.svg') && !lowerUrl.includes('banner') && !lowerUrl.includes('promo')) {
    return false;
  }
  if (widthHint && widthHint > 0 && widthHint < 140) return false;
  if (heightHint && heightHint > 0 && heightHint < 100) return false;

  return true;
}

function extractAttr(tag: string, attrName: string): string {
  const regex = new RegExp(`\\b${attrName}\\s*=\\s*["']([^"']+)["']`, 'i');
  return regex.exec(tag)?.[1]?.trim() ?? '';
}

function extractNumAttr(tag: string, attrName: string): number | undefined {
  const val = Number(extractAttr(tag, attrName));
  return Number.isFinite(val) && val > 0 ? val : undefined;
}

function pickBestFromSrcset(srcset: string): string {
  if (!srcset.trim()) return '';
  let bestUrl = '';
  let bestScore = -1;
  for (const part of srcset.split(',')) {
    const tokens = part.trim().split(/\s+/);
    const candidateUrl = tokens[0];
    if (!candidateUrl) continue;
    const descriptor = tokens[1] || '';
    let score = 1;
    if (descriptor.endsWith('w')) {
      score = parseFloat(descriptor) || 1;
    } else if (descriptor.endsWith('x')) {
      score = (parseFloat(descriptor) || 1) * 1000;
    }
    if (score > bestScore) {
      bestScore = score;
      bestUrl = candidateUrl;
    }
  }
  return bestUrl;
}

function buildStrict916ProxyUrl(
  resolvedUrl: string,
  kind: 'logo' | 'banner' | 'photo',
): string {
  return `/api/media/proxy?url=${encodeURIComponent(resolvedUrl)}&format=916&kind=${kind}`;
}

function parseMediaFromHtml(
  html: string,
  baseUrl: string,
  sourceKind: 'offer_page' | 'bankier_article',
  fallbackTitle: string,
): VisualAsset[] {
  const results: VisualAsset[] = [];
  const seen = new Set<string>();
  const kind: 'banner' | 'photo' = sourceKind === 'offer_page' ? 'banner' : 'photo';

  const pushAsset = (
    rawUrl: string,
    title: string,
    w?: number,
    h?: number,
  ) => {
    if (!rawUrl) return;
    let resolved: string;
    try {
      resolved = new URL(rawUrl, baseUrl).toString();
    } catch {
      return;
    }
    if (seen.has(resolved)) return;
    if (!isCleanMediaCandidate(resolved, title, w, h)) return;

    seen.add(resolved);
    const domain = new URL(resolved).hostname.replace(/^www\./, '');
    const assignedClip: 1 | 2 | 3 =
      sourceKind === 'offer_page' ? 3 : results.length === 0 ? 1 : 2;
    results.push({
      id: `media-${sourceKind}-${results.length + 1}`,
      url: resolved,
      previewUrl: buildStrict916ProxyUrl(resolved, kind),
      mediaType: 'image',
      sourceKind,
      title: title || fallbackTitle,
      domain,
      aspectRatio: '9:16',
      widthHint: STRICT_916_WIDTH,
      heightHint: STRICT_916_HEIGHT,
      assignedClip,
      selected: true,
    });
  };

  // 1. Meta tags (og:image, twitter:image)
  const metaRegex = /<meta\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = metaRegex.exec(html)) !== null) {
    const tag = m[0];
    const prop = (extractAttr(tag, 'property') || extractAttr(tag, 'name')).toLowerCase();
    const content = extractAttr(tag, 'content');
    if (!content) continue;
    if (
      prop === 'og:image' ||
      prop === 'twitter:image' ||
      prop === 'twitter:image:src' ||
      prop === 'og:image:secure_url'
    ) {
      pushAsset(content, fallbackTitle);
    }
  }

  // 2. <link rel="image_src">
  const linkRegex = /<link\b[^>]*>/gi;
  while ((m = linkRegex.exec(html)) !== null) {
    const rel = extractAttr(m[0], 'rel').toLowerCase();
    if (rel === 'image_src') {
      const href = extractAttr(m[0], 'href');
      if (href) pushAsset(href, fallbackTitle);
    }
  }

  // 3. <picture><source srcset="...">
  const sourceRegex = /<source\b[^>]*>/gi;
  while ((m = sourceRegex.exec(html)) !== null) {
    const tag = m[0];
    const type = extractAttr(tag, 'type').toLowerCase();
    if (type.startsWith('video/')) continue;
    const srcset = extractAttr(tag, 'srcset') || extractAttr(tag, 'data-srcset');
    const best = pickBestFromSrcset(srcset);
    if (best) {
      pushAsset(best, fallbackTitle);
    }
    if (results.length >= 4) break;
  }

  // 4. Image tags (including lazy & srcset)
  const imgRegex = /<img\b[^>]*>/gi;
  while ((m = imgRegex.exec(html)) !== null) {
    const tag = m[0];
    const srcset = extractAttr(tag, 'data-srcset') || extractAttr(tag, 'srcset');
    const fromSrcset = pickBestFromSrcset(srcset);
    const src =
      fromSrcset ||
      extractAttr(tag, 'data-original') ||
      extractAttr(tag, 'data-src') ||
      extractAttr(tag, 'data-lazy-src') ||
      extractAttr(tag, 'src');
    const alt = extractAttr(tag, 'alt') || fallbackTitle;
    const w = extractNumAttr(tag, 'width');
    const h = extractNumAttr(tag, 'height');
    pushAsset(src, alt, w, h);
    if (results.length >= 4) break;
  }

  return results;
}

function extractClientRedirectUrl(html: string, currentUrl: string): string | null {
  // Meta refresh: <meta http-equiv="refresh" content="0;url=https://...">
  const metaMatch = html.match(
    /<meta[^>]+http-equiv=["']?refresh["']?[^>]+content=["'][^"']*url\s*=\s*([^"'\s>]+)/i,
  );
  if (metaMatch?.[1]) {
    try {
      const resolved = new URL(metaMatch[1].replace(/&amp;/g, '&'), currentUrl).toString();
      if (resolved !== currentUrl && isPublicSafeUrl(resolved)) return resolved;
    } catch {
      // ignore
    }
  }

  // Simple JS location redirect often used by tmlead.pl / affiliate trackers
  const jsMatch =
    html.match(/(?:window|top|self)?\.?location(?:\.href)?\s*=\s*["'](https?:\/\/[^"']+)["']/i) ||
    html.match(/location\.replace\(\s*["'](https?:\/\/[^"']+)["']\s*\)/i);
  if (jsMatch?.[1]) {
    try {
      const resolved = new URL(jsMatch[1].replace(/&amp;/g, '&'), currentUrl).toString();
      if (resolved !== currentUrl && isPublicSafeUrl(resolved)) return resolved;
    } catch {
      // ignore
    }
  }

  return null;
}

function unwrapTrackerDestination(urlStr: string): string {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    if (
      host.includes('dartsearch.net') ||
      host.includes('doubleclick.net') ||
      host.includes('adform.net') ||
      host.includes('awin1.com') ||
      host.includes('tradedoubler.com')
    ) {
      for (const param of ['ds_dest_url', 'ued', 'url', 'dest', 'dest_url', 'redirect']) {
        const val = u.searchParams.get(param);
        if (val && /^https?:\/\//i.test(val) && isPublicSafeUrl(val)) {
          return val;
        }
      }
    }
  } catch {
    // ignore
  }
  return urlStr;
}

async function fetchHtmlWithRedirects(
  rawUrl: string,
  maxHops = 5,
): Promise<{ html: string; finalUrl: string } | null> {
  let currentUrl = unwrapTrackerDestination(rawUrl);
  const visited = new Set<string>();

  for (let hop = 0; hop <= maxHops; hop++) {
    if (!isPublicSafeUrl(currentUrl) || visited.has(currentUrl)) return null;
    visited.add(currentUrl);

    try {
      const res = await fetch(currentUrl, {
        redirect: 'manual',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'pl-PL,pl;q=0.9,en;q=0.8',
        },
        signal: AbortSignal.timeout(8000),
      });

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location');
        if (!location || hop >= maxHops) return null;
        const resolved = unwrapTrackerDestination(new URL(location, currentUrl).toString());
        if (!isPublicSafeUrl(resolved) || visited.has(resolved)) return null;
        currentUrl = resolved;
        continue;
      }

      if (!res.ok) return null;
      const ctype = res.headers.get('content-type') || '';
      if (!ctype.includes('text/html') && !ctype.includes('application/xhtml')) return null;

      const finalUrl = res.url || currentUrl;
      const html = await res.text();

      const nextClientRedirect = extractClientRedirectUrl(html, finalUrl);
      if (nextClientRedirect && hop < maxHops) {
        const unwrapped = unwrapTrackerDestination(nextClientRedirect);
        if (!visited.has(unwrapped)) {
          currentUrl = unwrapped;
          continue;
        }
      }

      return { html, finalUrl };
    } catch {
      return null;
    }
  }

  return null;
}

async function discoverPressVisualsViaGemini(
  articleTitle: string,
  offerTitle?: string,
): Promise<VisualAsset[]> {
  try {
    const prompt = `Znajdź poprzez Google Search oficjalne, publicznie dostępne strony prasowe lub grafiki promocyjne / zdjęcia produktów bankowych (bez znaków wodnych, bez shutterstock/istock/alamy/getty) powiązane z tematem:
"${articleTitle}"${offerTitle ? ` oraz ofertą bankową "${offerTitle}"` : ''}.
Zwróć wyłącznie JSON — tablicę do 3 obiektów z polami:
- "url": bezpośredni URL do obrazu (.jpg, .png, .webp) jeśli znany z oficjalnego źródła (np. NBP, bankier.pl, oficjalna strona banku), w przeciwnym razie pusty string
- "title": krótki opis grafiki po polsku (np. "Baner oferty bankowej", "Wykres stóp NBP")`;

    const pressContext = `Wyszukiwanie grafik prasowych i ofertowych 9:16 dla: „${articleTitle.slice(0, 60)}”`;
    let responseResult;
    try {
      responseResult = await runWithGeminiFailover(
        pressContext,
        (ai) =>
          ai.models.generateContent({
            model: 'gemini-4-hydrogen',
            contents: prompt,
            config: {
              tools: [{ googleSearch: {} }],
            },
          }),
        { model: 'gemini-4-hydrogen', scope: 'search', skipIfAllCooling: true },
      );
    } catch (primaryErr) {
      if (!shouldFallbackToLiteModel(primaryErr)) {
        throw primaryErr;
      }
      console.info(
        '[Media Fallback] gemini-4-hydrogen niedostępny — przełączam na gemini-3.1-flash-lite:',
        formatReadableGeminiError(
          primaryErr instanceof Error ? primaryErr.message : String(primaryErr),
        ),
      );
      responseResult = await runWithGeminiFailover(
        `${pressContext} [fallback gemini-3.1-flash-lite]`,
        (ai) =>
          ai.models.generateContent({
            model: 'gemini-3.1-flash-lite',
            contents: prompt,
            config: {
              tools: [{ googleSearch: {} }],
            },
          }),
        { model: 'gemini-3.1-flash-lite', scope: 'search', skipIfAllCooling: true },
      );
    }
    const { data: response } = responseResult;

    const raw = (response.text ?? '').trim();
    const match = raw.match(/\[[\s\S]*\]/);
    if (!match) return [];
    const parsed = JSON.parse(match[0]) as Array<{ url?: string; title?: string }>;
    const assets: VisualAsset[] = [];

    for (const item of parsed) {
      const url = (item.url || '').trim();
      const title = (item.title || 'Grafika źródłowa').trim();
      if (!url || !isCleanMediaCandidate(url, title)) continue;
      const domain = new URL(url).hostname.replace(/^www\./, '');
      assets.push({
        id: `media-press-${assets.length + 1}`,
        url,
        previewUrl: buildStrict916ProxyUrl(url, 'photo'),
        mediaType: 'image',
        sourceKind: 'press_search',
        title,
        domain,
        aspectRatio: '9:16',
        widthHint: STRICT_916_WIDTH,
        heightHint: STRICT_916_HEIGHT,
        assignedClip: assets.length === 0 ? 2 : 3,
        selected: true,
      });
    }
    return assets;
  } catch {
    return [];
  }
}

export async function discoverMediaAssets(input: {
  articleUrl?: string;
  articleTitle: string;
  offerUrl?: string;
  offerTitle?: string;
  offerLogoUrl?: string;
  useSearchFallback?: boolean;
  forceSearch?: boolean;
}): Promise<{ assets: VisualAsset[]; note: string }> {
  const [articlePage, offerPage] = await Promise.all([
    input.articleUrl ? fetchHtmlWithRedirects(input.articleUrl) : Promise.resolve(null),
    input.offerUrl ? fetchHtmlWithRedirects(input.offerUrl) : Promise.resolve(null),
  ]);

  const articleAssets = articlePage
    ? parseMediaFromHtml(
        articlePage.html,
        articlePage.finalUrl,
        'bankier_article',
        `Grafika z artykułu: ${input.articleTitle.slice(0, 50)}`,
      )
    : [];

  const offerAssets = offerPage
    ? parseMediaFromHtml(
        offerPage.html,
        offerPage.finalUrl,
        'offer_page',
        input.offerTitle || 'Baner z oferty partnerskiej',
      )
    : [];

  const offerLogoAsset: VisualAsset[] = [];
  if (input.offerLogoUrl && isPublicSafeUrl(input.offerLogoUrl)) {
    const logoDomain = new URL(input.offerLogoUrl).hostname.replace(/^www\./, '');
    offerLogoAsset.push({
      id: 'media-offer-logo',
      url: input.offerLogoUrl,
      previewUrl: buildStrict916ProxyUrl(input.offerLogoUrl, 'logo'),
      mediaType: 'image',
      sourceKind: 'offer_page',
      title: input.offerTitle
        ? `Logo oferty: ${input.offerTitle}`
        : 'Logo dopasowanej oferty',
      domain: logoDomain,
      aspectRatio: '9:16',
      widthHint: STRICT_916_WIDTH,
      heightHint: STRICT_916_HEIGHT,
      assignedClip: 3,
      selected: true,
    });
  }

  let combined = [...offerLogoAsset, ...offerAssets, ...articleAssets];

  // Automatically enrich via Gemini search fallback when forced or when scraping yields < 2 images
  const shouldSearchFallback =
    Boolean(input.forceSearch) ||
    (input.useSearchFallback !== false && (offerAssets.length === 0 || combined.length < 2));
  if (shouldSearchFallback) {
    const pressAssets = await discoverPressVisualsViaGemini(
      input.articleTitle,
      input.offerTitle,
    );
    combined = [...combined, ...pressAssets];
  }

  // Deduplicate by URL and keep top 6 strictly 9:16, all automatically selected & assigned
  const uniqueMap = new Map<string, VisualAsset>();
  for (const asset of combined) {
    if (!uniqueMap.has(asset.url)) {
      uniqueMap.set(asset.url, {
        ...asset,
        aspectRatio: '9:16',
        widthHint: STRICT_916_WIDTH,
        heightHint: STRICT_916_HEIGHT,
        selected: true,
        id: `asset-${uniqueMap.size + 1}`,
      });
    }
  }

  const assets = Array.from(uniqueMap.values()).slice(0, 6);
  let note = '';
  if (assets.length > 0) {
    note = `Automatycznie pobrano ${assets.length} grafik wyłącznie w formacie 9:16 (${STRICT_916_WIDTH}×${STRICT_916_HEIGHT}) i przypisano do klipów.`;
  } else {
    note =
      'Strona oferty lub artykułu blokuje automatyczny odczyt — możesz dodać link URL lub wgrać zdjęcie z dysku (automatyczna konwersja 9:16).';
  }

  return { assets, note };
}

function buildLogoStudioBackdropSvg(): Buffer {
  const svg = `<svg width="${STRICT_916_WIDTH}" height="${STRICT_916_HEIGHT}" xmlns="http://www.w3.org/2000/svg">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0.4" y2="1">
      <stop offset="0%" stop-color="#020617"/>
      <stop offset="52%" stop-color="#0f172a"/>
      <stop offset="100%" stop-color="#064e3b"/>
    </linearGradient>
    <radialGradient id="glow" cx="50%" cy="48%" r="48%">
      <stop offset="0%" stop-color="#10b981" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#10b981" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${STRICT_916_WIDTH}" height="${STRICT_916_HEIGHT}" fill="url(#bg)"/>
  <rect width="${STRICT_916_WIDTH}" height="${STRICT_916_HEIGHT}" fill="url(#glow)"/>
  <rect x="90" y="690" width="900" height="540" rx="44" fill="#ffffff"/>
  <rect x="90" y="690" width="900" height="540" rx="44" fill="none" stroke="#e2e8f0" stroke-width="3"/>
</svg>`;
  return Buffer.from(svg);
}

export async function formatImageBufferToStrict916(
  inputBuffer: Buffer,
  contentType: string,
  kind: 'logo' | 'banner' | 'photo' = 'photo',
): Promise<{ buffer: Buffer; contentType: string }> {
  const isSvg = contentType.includes('svg');
  const base = sharp(inputBuffer, { density: isSvg ? 300 : undefined }).rotate();
  const meta = await base.metadata();

  const srcW = meta.width || 0;
  const srcH = meta.height || 0;
  const ratio = srcW > 0 && srcH > 0 ? srcW / srcH : 1;

  const isLogoFrame =
    kind === 'logo' ||
    isSvg ||
    (Boolean(meta.hasAlpha) && srcW > 0 && srcW <= 600 && srcH <= 400);

  if (isLogoFrame) {
    const logoFitted = await sharp(inputBuffer, { density: isSvg ? 300 : undefined })
      .rotate()
      .resize({
        width: 760,
        height: 390,
        fit: 'inside',
        withoutEnlargement: false,
      })
      .png()
      .toBuffer();

    const composited = await sharp(buildLogoStudioBackdropSvg())
      .composite([{ input: logoFitted, gravity: 'center' }])
      .jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
      .toBuffer();

    return { buffer: composited, contentType: 'image/jpeg' };
  }

  // Already vertical near 9:16 -> smart focal cover crop to exact 1080x1920
  if (ratio >= 0.48 && ratio <= 0.68) {
    const vertical = await sharp(inputBuffer)
      .rotate()
      .resize(STRICT_916_WIDTH, STRICT_916_HEIGHT, {
        fit: 'cover',
        position: 'attention',
      })
      .jpeg({ quality: 92 })
      .toBuffer();

    return { buffer: vertical, contentType: 'image/jpeg' };
  }

  // Landscape or square photo/banner -> ambient blurred 9:16 fill + crisp uncropped foreground
  const backdrop = await sharp(inputBuffer)
    .rotate()
    .resize(STRICT_916_WIDTH, STRICT_916_HEIGHT, {
      fit: 'cover',
      position: 'attention',
    })
    .blur(34)
    .modulate({ brightness: 0.45, saturation: 1.05 })
    .toBuffer();

  const foreground = await sharp(inputBuffer)
    .rotate()
    .resize({
      width: 1020,
      height: 1440,
      fit: 'inside',
      withoutEnlargement: false,
    })
    .png()
    .toBuffer();

  const composited = await sharp(backdrop)
    .composite([{ input: foreground, gravity: 'center' }])
    .jpeg({ quality: 92 })
    .toBuffer();

  return { buffer: composited, contentType: 'image/jpeg' };
}

export async function proxyMediaAsset(
  rawUrl: string,
  options?: {
    format916?: boolean;
    kind?: 'logo' | 'banner' | 'photo';
  },
): Promise<{
  buffer: Buffer;
  contentType: string;
  filename: string;
  aspectRatio?: '9:16';
}> {
  if (!isPublicSafeUrl(rawUrl)) {
    throw new Error('Niedozwolony lub nieprawidłowy adres URL pliku.');
  }

  const res = await fetch(rawUrl, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: 'image/*,video/*,*/*;q=0.8',
    },
    signal: AbortSignal.timeout(12000),
  });

  if (!res.ok) {
    throw new Error(`Zdalny serwer zwrócił HTTP ${res.status}`);
  }

  const rawContentType = res.headers.get('content-type') || 'application/octet-stream';
  if (!rawContentType.startsWith('image/') && !rawContentType.startsWith('video/')) {
    throw new Error('Zdalny zasób nie jest poprawnym plikiem obrazu ani wideo.');
  }

  const arrayBuffer = await res.arrayBuffer();
  if (arrayBuffer.byteLength > 15 * 1024 * 1024) {
    throw new Error('Plik przekracza maksymalny limit 15 MB.');
  }

  const urlObj = new URL(rawUrl);
  const baseName = urlObj.pathname.split('/').pop() || 'flow-asset';
  const cleanName = baseName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 60) || 'flow-asset';
  const rawBuffer = Buffer.from(arrayBuffer);

  if (options?.format916) {
    if (!rawContentType.startsWith('image/')) {
      throw new Error('Tylko obrazy mogą zostać sformatowane do pionu 9:16.');
    }
    const formatted = await formatImageBufferToStrict916(
      rawBuffer,
      rawContentType,
      options.kind ?? 'photo',
    );
    const stem = cleanName.replace(/\.[^.]+$/, '') || 'flow-asset';
    return {
      buffer: formatted.buffer,
      contentType: formatted.contentType,
      filename: `${stem}_9x16.jpg`,
      aspectRatio: '9:16',
    };
  }

  return {
    buffer: rawBuffer,
    contentType: rawContentType,
    filename: cleanName,
  };
}
