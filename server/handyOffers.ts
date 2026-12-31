import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type AffiliateOffer,
  type HandyOfferEntry,
  type HandyOfferPriority,
  type HandyOffersCatalogState,
  type OfferCategory,
  type UnifiedOfferRecord,
} from '../src/types.ts';
import {
  buildCanonicalUrl,
  CANONICAL_PORTAL_BASE,
  clearUnifiedCatalogCache,
  extractInstitutionIdentity,
} from './offerDecision.ts';

const DEFAULT_HANDY_OFFERS_PATH = path.join(
  process.cwd(),
  'data',
  'handy-offers-catalog.json',
);

const ALLOWED_CATEGORIES: ReadonlySet<OfferCategory> = new Set([
  'kredyt-gotowkowy',
  'kredyt-hipoteczny',
  'kredyt-konsolidacyjny',
  'konto-osobiste',
  'lokata-oszczednosci',
  'konto-firmowe',
  'karta-kredytowa',
  'pozyczka-pozabankowa',
  'ubezpieczenia',
  'pozostale',
]);

const CATEGORY_LABELS: Record<OfferCategory, string> = {
  'kredyt-gotowkowy': 'Kredyt gotówkowy',
  'kredyt-hipoteczny': 'Kredyt hipoteczny',
  'kredyt-konsolidacyjny': 'Kredyt konsolidacyjny',
  'konto-osobiste': 'Konta osobiste z premią',
  'lokata-oszczednosci': 'Lokaty i konta oszczędnościowe',
  'konto-firmowe': 'Konta i finansowanie firmowe',
  'karta-kredytowa': 'Karty kredytowe',
  'pozyczka-pozabankowa': 'Pożyczki pozabankowe',
  ubezpieczenia: 'Ubezpieczenia OC/AC i majątkowe',
  pozostale: 'Pozostałe usługi finansowe i BIK',
};

const CATEGORY_BASE_KEYWORDS: Record<OfferCategory, string[]> = {
  'kredyt-gotowkowy': ['kredyt gotówkowy', 'pożyczka', 'rrso', 'rata'],
  'kredyt-hipoteczny': ['kredyt hipoteczny', 'hipoteka', 'mieszkanie', 'marża', 'wibor'],
  'kredyt-konsolidacyjny': ['konsolidacja', 'refinansowanie', 'połączenie rat'],
  'konto-osobiste': ['konto osobiste', 'ror', 'premia', 'opłaty bankowe'],
  'lokata-oszczednosci': ['lokata', 'konto oszczędnościowe', 'oszczędności', 'nowe środki', 'oprocentowanie'],
  'konto-firmowe': ['konto firmowe', 'jdg', 'firma', 'zus'],
  'karta-kredytowa': ['karta kredytowa', 'cashback', 'okres bezodsetkowy'],
  'pozyczka-pozabankowa': ['pożyczka', 'chwilówka', 'rrso'],
  ubezpieczenia: ['ubezpieczenie', 'polisa', 'oc', 'ac'],
  pozostale: ['bik', 'finanse', 'usługi'],
};

let inMemoryCatalog: { filePath: string; state: HandyOffersCatalogState } | null = null;

export function getHandyOffersPath(): string {
  const override = process.env.HANDY_OFFERS_PATH?.trim();
  return override ? path.resolve(override) : DEFAULT_HANDY_OFFERS_PATH;
}

export function clearHandyOffersCache(): void {
  inMemoryCatalog = null;
}

function normalizePolish(input: string): string {
  return String(input || '')
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function slugifyProvider(bank: string): string {
  return normalizePolish(bank)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
}

function sanitizeHttpUrl(rawUrl?: string): string | undefined {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return undefined;
    }
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function isUsableExternalTargetUrl(rawUrl?: string): boolean {
  const safe = sanitizeHttpUrl(rawUrl);
  if (!safe) return false;
  try {
    const parsed = new URL(safe);
    if (parsed.protocol !== 'https:') return false;
    if (parsed.hostname.includes('raport-finansowy24.pl')) return false;
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') return false;
    return parsed.pathname !== '/' || parsed.search.length > 0;
  } catch {
    return false;
  }
}

function normalizeValidUntilIso(raw?: string): string | undefined {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return undefined;
  const dmy = trimmed.match(/^(\d{1,2})[./-](\d{1,2})[./-](20\d{2})$/);
  if (dmy) {
    const iso = `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}T23:59:59.000Z`;
    return Number.isFinite(Date.parse(iso)) ? iso : undefined;
  }
  if (/^20\d{2}-\d{2}-\d{2}$/.test(trimmed)) {
    const iso = `${trimmed}T23:59:59.000Z`;
    return Number.isFinite(Date.parse(iso)) ? iso : undefined;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : undefined;
}

function sanitizeStringList(items: unknown, maxItems: number, maxLen = 180): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of items) {
    const clean = String(item || '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(clean);
    if (result.length >= maxItems) break;
  }
  return result;
}

function sanitizeOfferCategory(raw: unknown): OfferCategory {
  if (typeof raw === 'string' && ALLOWED_CATEGORIES.has(raw as OfferCategory)) {
    return raw as OfferCategory;
  }
  return 'konto-osobiste';
}

function buildKeywordsFromOffer(params: {
  bank: string;
  title: string;
  category: OfferCategory;
  headlineMetric: string;
  conditions: string[];
  extraKeywords?: string[];
}): string[] {
  const words = new Set<string>(CATEGORY_BASE_KEYWORDS[params.category] || []);
  const inst = extractInstitutionIdentity(`${params.bank} ${params.title}`);
  if (inst) {
    words.add(inst.providerName.toLowerCase());
    words.add(inst.providerId.replace(/-/g, ' '));
  }
  if (params.bank.trim()) {
    words.add(params.bank.trim().toLowerCase());
  }
  for (const kw of params.extraKeywords || []) {
    const clean = kw.trim().toLowerCase();
    if (clean.length >= 3) words.add(clean);
  }
  const textTokens = `${params.title} ${params.headlineMetric} ${params.conditions.join(' ')}`
    .toLowerCase()
    .split(/[^a-ząćęłńóśźż0-9]+/i)
    .filter((t) => t.length >= 4);
  for (const tok of textTokens.slice(0, 14)) {
    words.add(tok);
  }
  return Array.from(words).slice(0, 24);
}

function normalizeStoredEntry(raw: unknown): HandyOfferEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = String(rec.id || '').trim();
  const bank = String(rec.bank || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const title = String(rec.title || '').replace(/\s+/g, ' ').trim().slice(0, 140);
  if (!id || !bank || !title) return null;

  const category = sanitizeOfferCategory(rec.category);
  const inst = extractInstitutionIdentity(`${bank} ${title}`);
  const providerId =
    (typeof rec.providerId === 'string' && rec.providerId.trim()) ||
    inst?.providerId ||
    slugifyProvider(bank);

  const rrsoRaw = typeof rec.rrsoOrRatePercent === 'number' && Number.isFinite(rec.rrsoOrRatePercent)
    ? rec.rrsoOrRatePercent
    : undefined;
  const bonusRaw = typeof rec.bonusPln === 'number' && Number.isFinite(rec.bonusPln)
    ? rec.bonusPln
    : undefined;

  const conditions = sanitizeStringList(rec.conditions, 6);
  const fees = sanitizeStringList(rec.fees, 4);
  const exclusions = sanitizeStringList(rec.exclusions, 4);
  const headlineMetric = String(rec.headlineMetric || '').replace(/\s+/g, ' ').trim().slice(0, 90);
  const validUntil = normalizeValidUntilIso(
    typeof rec.validUntil === 'string' ? rec.validUntil : undefined,
  );
  const targetUrl = sanitizeHttpUrl(
    typeof rec.targetUrl === 'string' ? rec.targetUrl : undefined,
  );
  const verifiedSourceNote = typeof rec.verifiedSourceNote === 'string'
    ? rec.verifiedSourceNote.replace(/\s+/g, ' ').trim().slice(0, 220)
    : undefined;
  const priority: HandyOfferPriority = rec.priority === 'pinned' ? 'pinned' : 'normal';
  const enabled = rec.enabled !== false;
  const nowIso = new Date().toISOString();

  return {
    id,
    bank: inst?.providerName || bank,
    ...(providerId ? { providerId } : {}),
    title,
    category,
    categoryLabel: CATEGORY_LABELS[category],
    headlineMetric:
      headlineMetric ||
      (bonusRaw !== undefined
        ? `Premia do ${Math.round(bonusRaw)} zł`
        : rrsoRaw !== undefined
        ? `${category === 'lokata-oszczednosci' ? '' : 'RRSO '}${String(rrsoRaw).replace('.', ',')}%`
        : CATEGORY_LABELS[category]),
    ...(rrsoRaw !== undefined ? { rrsoOrRatePercent: rrsoRaw } : {}),
    ...(bonusRaw !== undefined ? { bonusPln: bonusRaw } : {}),
    conditions:
      conditions.length > 0
        ? conditions
        : [headlineMetric || 'Szczegóły oferty zweryfikowane przez operatora'],
    ...(fees.length > 0 ? { fees } : {}),
    ...(exclusions.length > 0 ? { exclusions } : {}),
    ...(targetUrl ? { targetUrl } : {}),
    ...(verifiedSourceNote ? { verifiedSourceNote } : {}),
    keywords: buildKeywordsFromOffer({
      bank,
      title,
      category,
      headlineMetric,
      conditions,
      extraKeywords: Array.isArray(rec.keywords) ? (rec.keywords as string[]) : undefined,
    }),
    ...(validUntil ? { validUntil } : {}),
    priority,
    enabled,
    createdAt: typeof rec.createdAt === 'string' && rec.createdAt ? rec.createdAt : nowIso,
    updatedAt: typeof rec.updatedAt === 'string' && rec.updatedAt ? rec.updatedAt : nowIso,
  };
}

export function loadHandyOffersCatalog(): HandyOffersCatalogState {
  const filePath = getHandyOffersPath();
  if (inMemoryCatalog && inMemoryCatalog.filePath === filePath) {
    return inMemoryCatalog.state;
  }

  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<HandyOffersCatalogState>;
      const offers = Array.isArray(parsed?.offers)
        ? parsed.offers.map(normalizeStoredEntry).filter((x): x is HandyOfferEntry => Boolean(x))
        : [];
      const state: HandyOffersCatalogState = {
        offers,
        updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      };
      inMemoryCatalog = { filePath, state };
      return state;
    }
  } catch {
    // Fall back to empty state
  }

  const empty: HandyOffersCatalogState = {
    offers: [],
    updatedAt: new Date().toISOString(),
  };
  inMemoryCatalog = { filePath, state: empty };
  return empty;
}

export function saveHandyOffersCatalog(state: HandyOffersCatalogState): HandyOffersCatalogState {
  const filePath = getHandyOffersPath();
  const nextState: HandyOffersCatalogState = {
    offers: state.offers,
    updatedAt: new Date().toISOString(),
  };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(nextState, null, 2), 'utf-8');
  inMemoryCatalog = { filePath, state: nextState };
  clearUnifiedCatalogCache();
  return nextState;
}

export function isHandyOfferFresh(entry: HandyOfferEntry, nowMs: number = Date.now()): boolean {
  if (!entry.enabled) return false;
  if (!entry.validUntil) return true;
  const untilMs = Date.parse(entry.validUntil);
  if (!Number.isFinite(untilMs)) return true;
  return untilMs > nowMs;
}

function inferCategoryFromText(text: string): OfferCategory {
  const lower = text.toLowerCase();
  if (/kredyt\s+dla\s+firm|konto\s+firmowe|\bjdg\b|\bb2b\b/i.test(lower)) return 'konto-firmowe';
  if (/hipote|mieszkaniow|wkład\s+własny/i.test(lower)) return 'kredyt-hipoteczny';
  if (/konsolidac|refinans/i.test(lower)) return 'kredyt-konsolidacyjny';
  if (/lokat|konto\s+oszczędnościow|nowe\s+środki|oszczędności/i.test(lower)) return 'lokata-oszczednosci';
  if (/karta\s+kredytow|okres\s+bezodsetkow/i.test(lower)) return 'karta-kredytowa';
  if (/ubezpiecz|polisa|\boc\b|\bac\b/i.test(lower)) return 'ubezpieczenia';
  if (/chwilówk|pozabank/i.test(lower)) return 'pozyczka-pozabankowa';
  if (/kredyt\s+gotówkow|pożyczk|\brrso\b/i.test(lower)) return 'kredyt-gotowkowy';
  return 'konto-osobiste';
}

export function parseHandyOfferFromText(
  rawText: string,
  defaults?: {
    bank?: string;
    category?: OfferCategory;
    targetUrl?: string;
    verifiedSourceNote?: string;
  },
): Partial<HandyOfferEntry> {
  const cleanRaw = String(rawText || '').replace(/\r/g, '').trim();
  const lines = cleanRaw
    .split(/\n+|(?<=[.;])\s+/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter((l) => l.length >= 4);

  const singleLine = cleanRaw.replace(/\s+/g, ' ').trim();
  const category = defaults?.category || inferCategoryFromText(singleLine);
  const inst = extractInstitutionIdentity(singleLine) || (defaults?.bank ? extractInstitutionIdentity(defaults.bank) : null);
  const bank = inst?.providerName || defaults?.bank?.trim() || '';

  let rrsoOrRatePercent: number | undefined;
  const rrsoMatch = singleLine.match(/RRSO\s*(?:wynosi|od|to|:)?\s*(\d+(?:[.,]\d+)?)\s*%/i);
  if (rrsoMatch) {
    const num = Number(rrsoMatch[1].replace(',', '.'));
    if (Number.isFinite(num) && num >= 0 && num <= 200) {
      rrsoOrRatePercent = num;
    }
  } else {
    const pctMatch = singleLine.match(/(\d+(?:[.,]\d+)?)\s*%/);
    if (pctMatch) {
      const num = Number(pctMatch[1].replace(',', '.'));
      if (Number.isFinite(num) && num > 0 && num <= 50) {
        rrsoOrRatePercent = num;
      }
    }
  }

  let bonusPln: number | undefined;
  const bonusMatches = [
    ...singleLine.matchAll(/(?:premi[aęiy]|bonus|zyskaj|nagrod[aęy]|zwrot|do)\s*(\d[\d\s\u00A0]{1,5})\s*z[łl]/gi),
  ];
  for (const m of bonusMatches) {
    const num = Number(m[1].replace(/[\s\u00A0]/g, ''));
    if (Number.isFinite(num) && num >= 50 && num <= 15000) {
      bonusPln = bonusPln === undefined ? num : Math.max(bonusPln, num);
    }
  }

  let validUntil: string | undefined;
  const dmyMatch = singleLine.match(
    /\b(?:do|ważn[ae]\s+do|obowiązuje\s+do|promocja\s+trwa\s+do)\s*:?\s*(\d{1,2}[./-]\d{1,2}[./-]20\d{2})\b/i,
  );
  if (dmyMatch) {
    validUntil = normalizeValidUntilIso(dmyMatch[1]);
  } else {
    const isoMatch = singleLine.match(/\b(?:do|ważn[ae]\s+do)\s*:?\s*(20\d{2}-\d{2}-\d{2})\b/i);
    if (isoMatch) {
      validUntil = normalizeValidUntilIso(isoMatch[1]);
    }
  }

  const conditions: string[] = [];
  const fees: string[] = [];
  const exclusions: string[] = [];
  for (const line of lines) {
    const lower = line.toLowerCase();
    if (/opłat|prowizj|koszt|0\s*z[łl]\s+za\s+prowadzenie|darmow/i.test(lower)) {
      fees.push(line.slice(0, 160));
    } else if (/nowy(?:ch)?\s+klient|tylko\s+dla|limit|maksymaln|do\s+kwoty|nie\s+łączy|wyłącz|nowe\s+środki/i.test(lower)) {
      exclusions.push(line.slice(0, 160));
    } else if (/\d|%|\bz[łl]\b|warun|wpływ|transakc|miesi|okres|aktywno/i.test(lower)) {
      conditions.push(line.slice(0, 160));
    }
  }

  if (conditions.length === 0 && lines.length > 0) {
    conditions.push(...lines.slice(0, 2).map((l) => l.slice(0, 160)));
  }

  let headlineMetric = '';
  if (category === 'lokata-oszczednosci' && rrsoOrRatePercent !== undefined) {
    headlineMetric = `${String(rrsoOrRatePercent).replace('.', ',')}% w skali roku`;
  } else if (rrsoOrRatePercent !== undefined && /\brrso\b/i.test(singleLine)) {
    headlineMetric = `RRSO ${String(rrsoOrRatePercent).replace('.', ',')}%`;
  } else if (bonusPln !== undefined) {
    headlineMetric = `Premia do ${Math.round(bonusPln)} zł`;
  } else if (rrsoOrRatePercent !== undefined) {
    headlineMetric = `${String(rrsoOrRatePercent).replace('.', ',')}%`;
  } else if (lines[0]) {
    headlineMetric = lines[0].slice(0, 64);
  }

  const urlMatch = cleanRaw.match(/https?:\/\/[^\s<>"')]+/i);
  const detectedUrl = sanitizeHttpUrl(defaults?.targetUrl || urlMatch?.[0]);

  const firstHeading = lines[0]?.slice(0, 110) || '';
  const title =
    firstHeading && firstHeading.length >= 6 && firstHeading.length <= 100
      ? firstHeading
      : bank
      ? `${bank} — ${CATEGORY_LABELS[category]}`
      : CATEGORY_LABELS[category];

  return {
    bank,
    ...(inst?.providerId ? { providerId: inst.providerId } : bank ? { providerId: slugifyProvider(bank) } : {}),
    title,
    category,
    categoryLabel: CATEGORY_LABELS[category],
    headlineMetric,
    ...(rrsoOrRatePercent !== undefined ? { rrsoOrRatePercent } : {}),
    ...(bonusPln !== undefined ? { bonusPln } : {}),
    conditions: Array.from(new Set(conditions)).slice(0, 5),
    ...(fees.length > 0 ? { fees: Array.from(new Set(fees)).slice(0, 4) } : {}),
    ...(exclusions.length > 0 ? { exclusions: Array.from(new Set(exclusions)).slice(0, 4) } : {}),
    ...(detectedUrl ? { targetUrl: detectedUrl } : {}),
    ...(defaults?.verifiedSourceNote || detectedUrl
      ? { verifiedSourceNote: defaults?.verifiedSourceNote || detectedUrl }
      : {}),
    ...(validUntil ? { validUntil } : {}),
    keywords: buildKeywordsFromOffer({
      bank,
      title,
      category,
      headlineMetric,
      conditions,
    }),
  };
}

export interface UpsertHandyOfferInput {
  id?: string;
  bank: string;
  title: string;
  category: OfferCategory;
  headlineMetric?: string;
  rrsoOrRatePercent?: number;
  bonusPln?: number;
  conditions?: string[];
  fees?: string[];
  exclusions?: string[];
  targetUrl?: string;
  verifiedSourceNote?: string;
  keywords?: string[];
  validUntil?: string;
  priority?: HandyOfferPriority;
  enabled?: boolean;
}

export function upsertHandyOffer(input: UpsertHandyOfferInput): HandyOffersCatalogState {
  const catalog = loadHandyOffersCatalog();
  const nowIso = new Date().toISOString();
  const cleanBank = String(input.bank || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const cleanTitle = String(input.title || '').replace(/\s+/g, ' ').trim().slice(0, 140);
  if (!cleanBank || !cleanTitle) {
    throw new Error('Wymagane pola oferty podręcznej: bank oraz nazwa produktu.');
  }

  const category = sanitizeOfferCategory(input.category);
  const inst = extractInstitutionIdentity(`${cleanBank} ${cleanTitle}`);
  const providerId = inst?.providerId || slugifyProvider(cleanBank);
  const conditions = sanitizeStringList(input.conditions, 6);
  const fees = sanitizeStringList(input.fees, 4);
  const exclusions = sanitizeStringList(input.exclusions, 4);
  const validUntil = normalizeValidUntilIso(input.validUntil);
  const targetUrl = sanitizeHttpUrl(input.targetUrl);
  const rrsoOrRatePercent =
    typeof input.rrsoOrRatePercent === 'number' && Number.isFinite(input.rrsoOrRatePercent)
      ? input.rrsoOrRatePercent
      : undefined;
  const bonusPln =
    typeof input.bonusPln === 'number' && Number.isFinite(input.bonusPln)
      ? input.bonusPln
      : undefined;
  const headlineMetric = String(input.headlineMetric || '').replace(/\s+/g, ' ').trim().slice(0, 90) ||
    (bonusPln !== undefined
      ? `Premia do ${Math.round(bonusPln)} zł`
      : rrsoOrRatePercent !== undefined
      ? `${category === 'lokata-oszczednosci' ? '' : 'RRSO '}${String(rrsoOrRatePercent).replace('.', ',')}%`
      : CATEGORY_LABELS[category]);

  const effectiveConditions =
    conditions.length > 0 ? conditions : [headlineMetric];

  const existingIdx = input.id
    ? catalog.offers.findIndex((o) => o.id === input.id)
    : -1;
  const existing = existingIdx >= 0 ? catalog.offers[existingIdx] : null;

  const requestedId =
    typeof input.id === 'string' && /^[a-z0-9][a-z0-9_-]{2,60}$/i.test(input.id.trim())
      ? input.id.trim()
      : '';

  const entry: HandyOfferEntry = {
    id:
      existing?.id ||
      requestedId ||
      `handy-${slugifyProvider(cleanBank) || 'bank'}-${crypto.randomBytes(3).toString('hex')}`,
    bank: inst?.providerName || cleanBank,
    ...(providerId ? { providerId } : {}),
    title: cleanTitle,
    category,
    categoryLabel: CATEGORY_LABELS[category],
    headlineMetric,
    ...(rrsoOrRatePercent !== undefined ? { rrsoOrRatePercent } : {}),
    ...(bonusPln !== undefined ? { bonusPln } : {}),
    conditions: effectiveConditions,
    ...(fees.length > 0 ? { fees } : {}),
    ...(exclusions.length > 0 ? { exclusions } : {}),
    ...(targetUrl ? { targetUrl } : {}),
    ...(input.verifiedSourceNote?.trim()
      ? { verifiedSourceNote: input.verifiedSourceNote.trim().slice(0, 220) }
      : {}),
    keywords: buildKeywordsFromOffer({
      bank: cleanBank,
      title: cleanTitle,
      category,
      headlineMetric,
      conditions: effectiveConditions,
      extraKeywords: input.keywords,
    }),
    ...(validUntil ? { validUntil } : {}),
    priority: input.priority === 'pinned' ? 'pinned' : existing?.priority ?? 'normal',
    enabled: input.enabled ?? existing?.enabled ?? true,
    createdAt: existing?.createdAt || nowIso,
    updatedAt: nowIso,
  };

  const nextOffers =
    existingIdx >= 0
      ? catalog.offers.map((o, idx) => (idx === existingIdx ? entry : o))
      : [entry, ...catalog.offers];

  return saveHandyOffersCatalog({
    offers: nextOffers,
    updatedAt: nowIso,
  });
}

export function toggleHandyOfferField(
  id: string,
  field: 'enabled' | 'priority',
): HandyOffersCatalogState {
  const catalog = loadHandyOffersCatalog();
  const nowIso = new Date().toISOString();
  const nextOffers = catalog.offers.map((o) => {
    if (o.id !== id) return o;
    if (field === 'priority') {
      return {
        ...o,
        priority: (o.priority === 'pinned' ? 'normal' : 'pinned') as HandyOfferPriority,
        updatedAt: nowIso,
      };
    }
    return {
      ...o,
      enabled: !o.enabled,
      updatedAt: nowIso,
    };
  });
  return saveHandyOffersCatalog({ offers: nextOffers, updatedAt: nowIso });
}

export function deleteHandyOffer(id: string): HandyOffersCatalogState {
  const catalog = loadHandyOffersCatalog();
  return saveHandyOffersCatalog({
    offers: catalog.offers.filter((o) => o.id !== id),
    updatedAt: new Date().toISOString(),
  });
}

export function importPortalOffersToHandy(
  portalOffers: AffiliateOffer[],
  options?: { limit?: number },
): { state: HandyOffersCatalogState; importedCount: number } {
  const maxImport = Math.max(1, Math.min(options?.limit ?? 40, 100));
  const catalog = loadHandyOffersCatalog();
  const existingUrlSet = new Set(
    catalog.offers.map((o) => (o.targetUrl || '').trim().toLowerCase()).filter(Boolean),
  );
  const existingTitleSet = new Set(
    catalog.offers.map((o) => o.title.trim().toLowerCase()),
  );

  type RankedPortalCandidate = {
    offer: AffiliateOffer;
    inst: NonNullable<ReturnType<typeof extractInstitutionIdentity>>;
    qualityScore: number;
  };

  const candidatesByCategory = new Map<OfferCategory, RankedPortalCandidate[]>();

  for (const offer of portalOffers) {
    if (!offer.enabled || offer.sourceType === 'portal-category') continue;
    const normalizedTitle = offer.title.trim().toLowerCase();
    const normalizedUrl = (offer.targetUrl || '').trim().toLowerCase();
    if (existingTitleSet.has(normalizedTitle)) continue;
    if (normalizedUrl && existingUrlSet.has(normalizedUrl)) continue;

    const inst = extractInstitutionIdentity(`${offer.title} ${offer.keyBenefit}`);
    if (!inst) continue;

    let qualityScore = 0;
    if (offer.bonusPln !== undefined && offer.bonusPln > 0) qualityScore += 100;
    if (offer.rrsoPercent !== undefined) qualityScore += 90;
    if (offer.isPromoted) qualityScore += 20;
    if (offer.isNew) qualityScore += 15;
    if ((offer.conditions?.length ?? 0) > 0 || (offer.highlights?.length ?? 0) > 0) {
      qualityScore += 10;
    }

    const list = candidatesByCategory.get(offer.category) ?? [];
    list.push({ offer, inst, qualityScore });
    candidatesByCategory.set(offer.category, list);
  }

  for (const list of candidatesByCategory.values()) {
    list.sort((a, b) => b.qualityScore - a.qualityScore);
  }

  // Round-robin across categories so mortgages at the top of the portal feed don't starve savings/accounts/cash loans.
  const selectedCandidates: RankedPortalCandidate[] = [];
  const categoryQueues = Array.from(candidatesByCategory.values());
  let cursor = 0;
  while (selectedCandidates.length < maxImport) {
    let addedInRound = false;
    for (const queue of categoryQueues) {
      if (cursor < queue.length && selectedCandidates.length < maxImport) {
        selectedCandidates.push(queue[cursor]);
        addedInRound = true;
      }
    }
    if (!addedInRound) break;
    cursor += 1;
  }

  const nowIso = new Date().toISOString();
  const imported: HandyOfferEntry[] = [];
  const seenBatchTitles = new Set<string>();
  const seenBatchUrls = new Set<string>();

  for (const { offer: src, inst } of selectedCandidates) {
    const titleKey = src.title.trim().toLowerCase();
    const urlKey = (src.targetUrl || '').trim().toLowerCase();
    if (seenBatchTitles.has(titleKey) || (urlKey && seenBatchUrls.has(urlKey))) {
      continue;
    }
    seenBatchTitles.add(titleKey);
    if (urlKey) seenBatchUrls.add(urlKey);

    const headlineMetric =
      src.bonusPln !== undefined && src.bonusPln > 0
        ? `Premia do ${Math.round(src.bonusPln)} zł`
        : src.rrsoPercent !== undefined
        ? src.category === 'lokata-oszczednosci'
          ? `${String(src.rrsoPercent).replace('.', ',')}%`
          : `RRSO ${String(src.rrsoPercent).replace('.', ',')}%`
        : src.keyBenefit.slice(0, 70);

    const conditions = sanitizeStringList(
      [...(src.conditions || []), ...(src.highlights || []), src.keyBenefit],
      5,
    );

    imported.push({
      id: `handy-portal-${src.id.replace(/[^a-z0-9-]+/gi, '-').slice(-36)}`,
      bank: inst.providerName,
      providerId: inst.providerId,
      title: src.title.slice(0, 140),
      category: src.category,
      categoryLabel: CATEGORY_LABELS[src.category] || src.categoryLabel,
      headlineMetric,
      ...(src.rrsoPercent !== undefined ? { rrsoOrRatePercent: src.rrsoPercent } : {}),
      ...(src.bonusPln !== undefined ? { bonusPln: src.bonusPln } : {}),
      conditions: conditions.length > 0 ? conditions : [headlineMetric],
      ...(src.fees && src.fees.length > 0 ? { fees: src.fees.slice(0, 4) } : {}),
      ...(src.exclusions && src.exclusions.length > 0 ? { exclusions: src.exclusions.slice(0, 4) } : {}),
      ...(sanitizeHttpUrl(src.targetUrl) ? { targetUrl: sanitizeHttpUrl(src.targetUrl) } : {}),
      verifiedSourceNote: 'Zaimportowano z zweryfikowanego katalogu portalu partnerskiego',
      keywords: buildKeywordsFromOffer({
        bank: inst.providerName,
        title: src.title,
        category: src.category,
        headlineMetric,
        conditions,
        extraKeywords: src.newsKeywords,
      }),
      ...(src.validUntil ? { validUntil: normalizeValidUntilIso(src.validUntil) } : {}),
      priority: 'normal',
      enabled: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
  }

  if (imported.length === 0) {
    return { state: catalog, importedCount: 0 };
  }

  const state = saveHandyOffersCatalog({
    offers: [...imported, ...catalog.offers],
    updatedAt: nowIso,
  });
  return { state, importedCount: imported.length };
}

export function selectRelevantHandyOffers(params: {
  title: string;
  summary?: string;
  category?: string;
  limit?: number;
  nowMs?: number;
}): Array<{ offer: HandyOfferEntry; score: number; reason: string }> {
  const nowMs = params.nowMs ?? Date.now();
  const catalog = loadHandyOffersCatalog();
  const freshOffers = catalog.offers.filter((o) => isHandyOfferFresh(o, nowMs));
  if (freshOffers.length === 0) return [];

  const combined = `${params.title || ''} ${params.summary || ''}`.trim();
  const combinedNorm = normalizePolish(combined);
  const titleNorm = normalizePolish(params.title || '');
  const newsInst = extractInstitutionIdentity(combined);
  const inferredCategory = inferCategoryFromText(combined);

  const scored = freshOffers.map((offer) => {
    let score = 0;
    const reasons: string[] = [];

    const offerBankId = offer.providerId || slugifyProvider(offer.bank);
    const offerInst = extractInstitutionIdentity(`${offer.bank} ${offer.title}`);
    const effectiveOfferProviderId = offerInst?.providerId || offerBankId;

    if (newsInst && effectiveOfferProviderId && newsInst.providerId === effectiveOfferProviderId) {
      score += 50;
      reasons.push(`zgodny bank (${offer.bank})`);
    } else if (offer.bank && combinedNorm.includes(normalizePolish(offer.bank))) {
      score += 45;
      reasons.push(`wzmianka o ${offer.bank}`);
    }

    if (offer.category === inferredCategory) {
      score += 25;
      reasons.push(`kategoria ${offer.categoryLabel}`);
    } else if (params.category === 'firma' && offer.category === 'konto-firmowe') {
      score += 20;
      reasons.push('tematyka firmowa');
    }

    let kwHits = 0;
    for (const kw of offer.keywords) {
      const kwNorm = normalizePolish(kw);
      if (kwNorm.length < 3) continue;
      if (titleNorm.includes(kwNorm)) {
        kwHits += 1;
        score += 8;
      } else if (combinedNorm.includes(kwNorm)) {
        kwHits += 1;
        score += 4;
      }
      if (kwHits >= 4) break;
    }

    if (offer.priority === 'pinned') {
      score += 18;
      reasons.push('oferta przypięta');
    }

    return {
      offer,
      score,
      reason: reasons.length > 0 ? reasons.join(' · ') : 'aktualna oferta podręczna',
    };
  });

  return scored
    // Pinned means preferred ordering, never permission to leak an unrelated
    // product into an editorial/news script.
    .filter((item) => item.score >= 22)
    .sort((a, b) => b.score - a.score)
    .slice(0, params.limit ?? 3);
}

export function toUnifiedOfferRecordsFromHandyOffers(
  nowMs: number = Date.now(),
  sourceVersion = 'handy-v1',
): UnifiedOfferRecord[] {
  const catalog = loadHandyOffersCatalog();
  const nowIso = new Date(nowMs).toISOString();
  const expiresIso = new Date(nowMs + 10 * 60 * 1000).toISOString();
  const records: UnifiedOfferRecord[] = [];

  for (const entry of catalog.offers) {
    if (!isHandyOfferFresh(entry, nowMs)) continue;

    const inst = extractInstitutionIdentity(`${entry.bank} ${entry.title}`);
    const providerId = entry.providerId || inst?.providerId || slugifyProvider(entry.bank);
    const providerName = inst?.providerName || entry.bank.trim();
    if (!providerId || !providerName) continue;

    const hasTracking = isUsableExternalTargetUrl(entry.targetUrl);
    const canonicalUrl = buildCanonicalUrl(CANONICAL_PORTAL_BASE, entry.targetUrl, entry.category);
    const highlights = Array.from(
      new Set([entry.headlineMetric, ...entry.conditions].filter(Boolean)),
    ).slice(0, 5);
    const keyBenefit = entry.headlineMetric || entry.conditions[0] || entry.categoryLabel;
    const isSavings = entry.category === 'lokata-oszczednosci';

    records.push({
      id: entry.id.startsWith('handy-') ? entry.id : `handy-${entry.id}`,
      title: entry.title,
      category: entry.category,
      categoryLabel: entry.categoryLabel,
      source: 'custom',
      enabled: entry.enabled,
      canonicalUrl,
      ...(hasTracking && entry.targetUrl ? { internalTrackingUrl: entry.targetUrl } : {}),
      partnerDomain: 'raport-finansowy24.pl',
      providerId,
      providerName,
      matchResolutionStatus: 'custom_verified',
      keyBenefit: keyBenefit.slice(0, 120),
      highlights,
      newsKeywords: entry.keywords,
      // For deposits/savings we pass "%" via highlights/headlineMetric so freshnessGuard yields unit="%" instead of "RRSO"
      ...(entry.rrsoOrRatePercent !== undefined && !isSavings
        ? { rrsoPercent: entry.rrsoOrRatePercent }
        : {}),
      ...(entry.bonusPln !== undefined ? { bonusPln: entry.bonusPln } : {}),
      ...(entry.priority === 'pinned' ? { isPromoted: true } : {}),
      updatedAt: entry.updatedAt || nowIso,
      expiresAt: expiresIso,
      ...(entry.validUntil ? { validUntil: entry.validUntil } : {}),
      conditions: entry.conditions,
      ...(entry.fees && entry.fees.length > 0 ? { fees: entry.fees } : {}),
      ...(entry.exclusions && entry.exclusions.length > 0 ? { exclusions: entry.exclusions } : {}),
      sourceVersion,
      confirmedMetrics: true,
    });
  }

  return records;
}
