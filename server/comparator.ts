const DEFAULT_COMPARATOR_BASE_URL = 'https://raport-finansowy24.pl';
const CATALOG_CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 6_000;

export interface ComparatorOfferDto {
  id: string;
  title: string;
  category: string;
  categoryLabel: string;
  keyBenefit: string;
  targetUrl?: string;
  enabled: boolean;
  highlights: string[];
  rrsoPercent?: number;
  bonusPln?: number;
  validUntil?: string;
  conditions?: string[];
  fees?: string[];
  exclusions?: string[];
  updatedAt?: string;
}

export interface ComparatorCatalogDto {
  comparatorBaseUrl: string;
  offers: ComparatorOfferDto[];
  fetchedAt: string;
  available: boolean;
  error?: string;
}

export interface ComparatorContextDto {
  comparatorBaseUrl: string;
  landingPath: string;
  sourceTag: 'raport-finansowy24-comparator';
  recommendedCategory: string;
  articleTitle: string;
  offers: ComparatorOfferDto[];
  systemPromptDirective: string;
}

interface CacheEntry {
  catalog: ComparatorCatalogDto;
  expiresAt: number;
}

let catalogCache: CacheEntry | null = null;

function baseUrl(): string {
  const configured = String(process.env.COMPARATOR_APP_URL || '').trim();
  try {
    const url = new URL(configured || DEFAULT_COMPARATOR_BASE_URL);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('invalid protocol');
    return url.toString().replace(/\/$/, '');
  } catch {
    return DEFAULT_COMPARATOR_BASE_URL;
  }
}

function text(value: unknown, max = 240): string {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : '';
}

function safeUrl(value: unknown, fallback: string): string | undefined {
  const candidate = text(value, 500);
  if (!candidate) return undefined;
  try {
    const parsed = new URL(candidate, fallback);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

function normalizeCategory(value: unknown): string {
  const raw = text(value, 80).toLowerCase().replace(/_/g, '-');
  if (raw.includes('hipotec')) return 'kredyty-hipoteczne';
  if (raw.includes('konsolid')) return 'kredyty-konsolidacyjne';
  if (raw.includes('gotow') || raw.includes('pozycz')) return 'kredyty-gotowkowe';
  if (raw.includes('lokat') || raw.includes('oszcz')) return 'lokaty';
  if (raw.includes('firm') || raw.includes('jdg')) return 'konta-firmowe';
  if (raw.includes('konto') || raw.includes('bank')) return 'konta';
  if (raw.includes('zus')) return 'kalkulator-zus';
  if (raw.includes('pit') || raw.includes('podat')) return 'kalkulator-pit';
  if (raw.includes('inflac') || raw.includes('wynagrodz') || raw.includes('plac')) return 'kalkulator-inflacji';
  return raw || 'pozostale';
}

function inferCategoryFromText(value: string): string {
  const raw = value.toLowerCase();
  if (/zus|składk|emerytur|emerytal/.test(raw)) return 'kalkulator-zus';
  if (/\bpit\b|podatk|kwot[ay] woln|skala podatk/.test(raw)) return 'kalkulator-pit';
  if (/inflac|wynagrodz|płac[ay]|pensj/.test(raw)) return 'kalkulator-inflacji';
  if (/hipote|mieszkan|nieruchom|wibor|wiron|wkład własny|deweloper/.test(raw)) {
    return 'kredyty-hipoteczne';
  }
  if (/konsolidac|refinans|kilka rat|zadłużen|dług/.test(raw)) {
    return 'kredyty-konsolidacyjne';
  }
  if (/kredyt|pożyczk|rata|prowizj|rrso|stopy procentowe|rpp|nbp/.test(raw)) {
    return 'kredyty-gotowkowe';
  }
  if (/lokat|oszczęd|depozyt|kapitał/.test(raw)) return 'lokaty';
  if (/firm|jdg|b2b/.test(raw)) return 'konta-firmowe';
  if (/konto|bankom|blik|premia bank|opłaty bank/.test(raw)) return 'konta';
  return 'pozostale';
}

function landingPath(category: string): string {
  if (category === 'kredyty-hipoteczne') return '/mortgage';
  if (category === 'kredyty-gotowkowe' || category === 'kredyty-konsolidacyjne') return '/loan';
  if (category === 'konta' || category === 'konta-firmowe') return '/bank-accounts';
  if (category === 'lokaty') return '/savings';
  if (category === 'kalkulator-zus') return '/kalkulator-zus';
  if (category === 'kalkulator-pit') return '/kalkulator-pit';
  if (category === 'kalkulator-inflacji') return '/kalkulator-inflacji';
  return '/savings';
}

function optionalFiniteNumber(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const parsed = Number(val.replace(',', '.').replace(/[^0-9.-]/g, ''));
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function stringArrayField(val: unknown, maxItems = 6): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  const cleaned = val
    .filter((v): v is string => typeof v === 'string')
    .map((v) => text(v, 200))
    .filter(Boolean)
    .slice(0, maxItems);
  return cleaned.length > 0 ? cleaned : undefined;
}

function mapOffer(raw: unknown, index: number, comparatorBaseUrl: string): ComparatorOfferDto | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const title = text(item.title ?? item.name ?? item.label, 160);
  if (!title) return null;
  const category = normalizeCategory(item.category ?? item.categorySlug ?? item.type);
  const highlights = Array.isArray(item.highlights)
    ? item.highlights.filter((v): v is string => typeof v === 'string').map((v) => text(v, 180)).filter(Boolean).slice(0, 5)
    : [];
  const rrsoPercent = optionalFiniteNumber(item.rrsoPercent ?? item.rrso ?? item.interestRate);
  const bonusPln = optionalFiniteNumber(item.bonusPln ?? item.bonus ?? item.premia);
  const updatedAt = text(item.updatedAt ?? item.updated_at ?? item.lastSyncedAt, 64) || undefined;
  const rawValidUntil = text(item.validUntil ?? item.valid_until ?? item.expiresAt ?? item.expires_at, 64);
  const validUntil =
    rawValidUntil && Number.isFinite(Date.parse(rawValidUntil))
      ? new Date(Date.parse(rawValidUntil)).toISOString()
      : undefined;
  const conditions = stringArrayField(item.conditions);
  const fees = stringArrayField(item.fees, 4);
  const exclusions = stringArrayField(item.exclusions, 4);
  return {
    id: text(item.id ?? item.slug, 100) || `offer-${index + 1}`,
    title,
    category,
    categoryLabel: text(item.categoryLabel ?? item.category_name ?? category, 100),
    keyBenefit: text(item.keyBenefit ?? item.benefit ?? item.description, 220),
    ...(safeUrl(item.targetUrl ?? item.url ?? item.href, comparatorBaseUrl) ? { targetUrl: safeUrl(item.targetUrl ?? item.url ?? item.href, comparatorBaseUrl) } : {}),
    enabled: item.enabled !== false && item.active !== false,
    highlights,
    ...(rrsoPercent !== undefined ? { rrsoPercent } : {}),
    ...(bonusPln !== undefined ? { bonusPln } : {}),
    ...(validUntil ? { validUntil } : {}),
    ...(conditions ? { conditions } : {}),
    ...(fees ? { fees } : {}),
    ...(exclusions ? { exclusions } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function fallbackCatalog(errorMessage?: string): ComparatorCatalogDto {
  return {
    comparatorBaseUrl: baseUrl(),
    offers: [],
    fetchedAt: new Date().toISOString(),
    available: false,
    ...(errorMessage ? { error: errorMessage } : {}),
  };
}

export async function getComparatorCatalog(): Promise<ComparatorCatalogDto> {
  if (catalogCache && catalogCache.expiresAt > Date.now()) return catalogCache.catalog;
  const comparatorBaseUrl = baseUrl();
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    const apiKey = String(process.env.COMPARATOR_CATALOG_API_KEY || '').trim();
    if (apiKey) headers['x-catalog-key'] = apiKey;
    const timeoutMs = Math.max(1000, Number(process.env.COMPARATOR_TIMEOUT_MS || DEFAULT_TIMEOUT_MS));
    const response = await fetch(`${comparatorBaseUrl}/api/offers/catalog?limit=250`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const contentType = response.headers.get('content-type') || '';
    if (!contentType.toLowerCase().includes('application/json')) {
      throw new Error(`Unexpected catalog content type: ${contentType || 'unknown'}`);
    }
    const payload = (await response.json()) as unknown;
    let rows: unknown[] = [];
    if (Array.isArray(payload)) {
      rows = payload;
    } else if (payload && typeof payload === 'object') {
      const record = payload as Record<string, unknown>;
      if (Array.isArray(record.offers)) rows = record.offers;
      else if (Array.isArray(record.data)) rows = record.data;
    }
    const offers = rows.map((item, index) => mapOffer(item, index, comparatorBaseUrl)).filter((item): item is ComparatorOfferDto => Boolean(item));
    const catalog: ComparatorCatalogDto = { comparatorBaseUrl, offers, fetchedAt: new Date().toISOString(), available: true };
    catalogCache = { catalog, expiresAt: Date.now() + CATALOG_CACHE_TTL_MS };
    return catalog;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err || 'Comparator fetch failed');
    if (catalogCache?.catalog) {
      return {
        ...catalogCache.catalog,
        error: `Użyto buforowanego katalogu po błędzie sieciowym: ${errMsg}`,
      };
    }
    return fallbackCatalog(errMsg);
  }
}

export async function getComparatorStatus(): Promise<{ configured: boolean; comparatorBaseUrl: string; available: boolean; offerCount: number; cached: boolean; fetchedAt?: string; error?: string }> {
  const catalog = await getComparatorCatalog();
  return {
    configured: Boolean(String(process.env.COMPARATOR_APP_URL || '').trim()),
    comparatorBaseUrl: catalog.comparatorBaseUrl,
    available: catalog.available,
    offerCount: catalog.offers.length,
    cached: Boolean(catalogCache && catalogCache.expiresAt > Date.now()),
    ...(catalog.fetchedAt ? { fetchedAt: catalog.fetchedAt } : {}),
    ...(catalog.error ? { error: catalog.error } : {}),
  };
}

export async function getComparatorContext(title: string, summary: string, category?: string): Promise<ComparatorContextDto> {
  const catalog = await getComparatorCatalog();
  const combined = `${title} ${summary} ${category || ''}`.toLowerCase();
  const ranked = catalog.offers
    .filter((offer) => offer.enabled)
    .map((offer) => ({ offer, score: (combined.includes(offer.category.replace(/-/g, ' ')) ? 20 : 0) + (combined.includes(offer.title.toLowerCase()) ? 12 : 0) }))
    .sort((a, b) => b.score - a.score);
  const requestedCategory = category ? normalizeCategory(category) : '';
  const recommendedCategory =
    requestedCategory && requestedCategory !== 'finanse' && requestedCategory !== 'wiadomosci'
      ? requestedCategory
      : ranked[0]?.offer.category || inferCategoryFromText(combined);
  const selected = ranked.filter(({ offer }) => offer.category === recommendedCategory).slice(0, 3).map(({ offer }) => offer);
  const offerSummary = selected.map((offer) => `${offer.title} (${offer.categoryLabel})`).join('; ');
  const directive = `Źródło faktów: artykuł z Bankier.pl i przekazane fakty. Katalog raport-finansowy24.pl jest wyłącznie źródłem aktualnych kategorii, ofert i CTA${offerSummary ? `; pasujące kategorie/oferty: ${offerSummary}` : ''}. Nie używaj żadnych zewnętrznych liczb ani parametrów katalogu, jeśli nie ma ich w artykule. CTA kieruj na raport-finansowy24.pl${landingPath(recommendedCategory)}.`;
  return {
    comparatorBaseUrl: catalog.comparatorBaseUrl,
    landingPath: landingPath(recommendedCategory),
    sourceTag: 'raport-finansowy24-comparator',
    recommendedCategory,
    articleTitle: text(title, 180),
    offers: selected,
    systemPromptDirective: directive.slice(0, 1200),
  };
}
