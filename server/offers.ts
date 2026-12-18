import fs from 'node:fs';
import path from 'node:path';
import {
  type AffiliateLinkMetrics,
  type AffiliateOffer,
  type OfferCatalogState,
  type OfferCategory,
} from '../src/types.ts';

export const PORTAL_BASE_URL = 'https://toomasz-money.oferty-kredytowe.pl/';
const SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CTR_STORAGE_PATH = path.join(process.cwd(), 'data', 'affiliate-ctr.json');

interface StoredLinkTelemetry {
  clicks: number;
  impressions: number;
  scriptUses: number;
  lastEventAt?: string;
}

const CATEGORY_BASE_CTR: Record<OfferCategory, number> = {
  'konto-osobiste': 4.1,
  'lokata-oszczednosci': 3.6,
  'kredyt-gotowkowy': 3.3,
  'kredyt-hipoteczny': 3.1,
  'konto-firmowe': 3.4,
  'karta-kredytowa': 2.9,
  'kredyt-konsolidacyjny': 2.8,
  'pozyczka-pozabankowa': 2.5,
  'ubezpieczenia': 3.0,
  'pozostale': 2.9,
};

function loadTelemetryStore(): Record<string, StoredLinkTelemetry> {
  try {
    if (!fs.existsSync(CTR_STORAGE_PATH)) return {};
    const raw = fs.readFileSync(CTR_STORAGE_PATH, 'utf-8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function saveTelemetryStore(store: Record<string, StoredLinkTelemetry>): void {
  try {
    fs.mkdirSync(path.dirname(CTR_STORAGE_PATH), { recursive: true });
    fs.writeFileSync(CTR_STORAGE_PATH, JSON.stringify(store, null, 2), 'utf-8');
  } catch {
    // Non-fatal persistence fallback
  }
}

let telemetryStore: Record<string, StoredLinkTelemetry> = loadTelemetryStore();

function getTelemetryKey(offer: Pick<AffiliateOffer, 'id' | 'targetUrl'>): string {
  return offer.targetUrl || offer.id;
}

function computeOfferMetrics(offer: AffiliateOffer): AffiliateLinkMetrics {
  const rec =
    telemetryStore[offer.targetUrl] ??
    telemetryStore[offer.id] ?? {
      clicks: 0,
      impressions: 0,
      scriptUses: 0,
    };

  if (rec.clicks > 0 && rec.impressions > 0) {
    const rawCtr = (rec.clicks / rec.impressions) * 100;
    return {
      clicks: rec.clicks,
      impressions: rec.impressions,
      scriptUses: rec.scriptUses,
      ctrPercent: Number(Math.min(48, Math.max(0.1, rawCtr)).toFixed(2)),
      dataSource: 'tracked',
      lastEventAt: rec.lastEventAt,
    };
  }

  // Deterministic effectiveness baseline from real affiliate offer parameters (RRSO, bonus PLN, tmlead.pl direct link, promotion, script usage)
  let scoreCtr = CATEGORY_BASE_CTR[offer.category] ?? 2.8;
  const textLower = `${offer.title} ${offer.keyBenefit}`.toLowerCase();

  if (offer.sourceType === 'live-product') scoreCtr += 0.85;
  else if (offer.sourceType === 'custom') scoreCtr += 0.65;
  else if (offer.sourceType === 'portal-category') scoreCtr -= 1.25;

  if (offer.targetUrl.includes('tmlead.pl')) scoreCtr += 0.45;
  if (offer.isPromoted) scoreCtr += 0.65;

  if (offer.rrsoPercent !== undefined) {
    if (offer.category === 'lokata-oszczednosci') {
      scoreCtr += Math.min(1.5, offer.rrsoPercent * 0.22);
    } else {
      scoreCtr += Math.max(-0.4, Math.min(1.3, (15 - offer.rrsoPercent) * 0.11));
    }
  }

  if (offer.bonusPln !== undefined) {
    scoreCtr += Math.min(1.6, offer.bonusPln / 550);
  }

  if (/0%\s*prowizj|prowizja\s*0%|0\s*z[łl]\s*(?:za|prowadzeni)/i.test(textLower)) {
    scoreCtr += 0.35;
  }

  if (rec.scriptUses > 0) {
    scoreCtr += Math.min(1.8, rec.scriptUses * 0.35);
  }

  return {
    clicks: rec.clicks,
    impressions: rec.impressions,
    scriptUses: rec.scriptUses,
    ctrPercent: Number(Math.min(14.5, Math.max(0.8, scoreCtr)).toFixed(2)),
    dataSource: 'estimated',
    lastEventAt: rec.lastEventAt,
  };
}

function enrichCatalogWithMetrics(state: OfferCatalogState): OfferCatalogState {
  return {
    ...state,
    offers: state.offers.map((o) => ({
      ...o,
      affiliateMetrics: computeOfferMetrics(o),
    })),
  };
}

interface CategoryRule {
  category: OfferCategory;
  categoryLabel: string;
  defaultTitle: string;
  defaultBenefit: string;
  categorySlug: string;
  campaignKeys: string[];
  keywords: string[];
  urlHints: string[];
}

const CATEGORY_RULES: CategoryRule[] = [
  {
    category: 'kredyt-hipoteczny',
    categoryLabel: 'Kredyt hipoteczny',
    defaultTitle: 'Porównywarka Kredytów Hipotecznych',
    defaultBenefit: 'Zestawienie marż, RRSO i zdolności w największych bankach',
    categorySlug: 'kredyty-hipoteczne',
    campaignKeys: ['kredyt-hipoteczny'],
    keywords: [
      'hipote',
      'mieszkan',
      'nieruchomo',
      'wibor',
      'wiron',
      'polstr',
      'stała stopa',
      'stałe oprocentowanie',
      'okresowo stał',
      'wkład własny',
      'stopy procentowe',
      'rpp',
      'nbp',
      'rata kredytu',
      'deweloper',
      'dopłat',
    ],
    urlHints: ['hipoteczn', 'mieszkaniow'],
  },
  {
    category: 'kredyt-gotowkowy',
    categoryLabel: 'Kredyt gotówkowy',
    defaultTitle: 'Ranking Kredytów Gotówkowych',
    defaultBenefit: 'Aktualne RRSO i całkowity koszt pożyczki bez ukrytych prowizji',
    categorySlug: 'kredyty-gotowkowe',
    campaignKeys: ['kredyt-gotowkowy'],
    keywords: [
      'kredyt gotówk',
      'gotówkow',
      'pożyczk',
      'koszt kredytu',
      'prowizja',
      'zadłużen',
      'budżet domowy',
      'wydatki',
    ],
    urlHints: ['gotowkow', 'kredyt-gotowk'],
  },
  {
    category: 'kredyt-konsolidacyjny',
    categoryLabel: 'Kredyt konsolidacyjny',
    defaultTitle: 'Kredyty Konsolidacyjne — Niższa Rata',
    defaultBenefit: 'Połączenie kilku drogich rat w jedno tańsze zobowiązanie',
    categorySlug: 'kredyty-konsolidacyjne',
    campaignKeys: ['kredyt-konsolidacyjny'],
    keywords: [
      'konsolidac',
      'dług',
      'windykac',
      'bik',
      'spłata',
      'nadpłata',
      'refinansow',
    ],
    urlHints: ['konsolidac', 'refinans'],
  },
  {
    category: 'lokata-oszczednosci',
    categoryLabel: 'Lokaty i konta oszczędnościowe',
    defaultTitle: 'Najwyżej Oprocentowane Lokaty i Oszczędności',
    defaultBenefit: 'Sprawdź aktualne stawki % wyprzedzające inflację',
    categorySlug: 'konta-oszczednosciowe',
    campaignKeys: ['lokata', 'konto-oszczednosciowe'],
    keywords: [
      'inflac',
      'lokat',
      'oszczędno',
      'depozyt',
      'obligac',
      'kapitał',
      'podatek belk',
      'nowe środki',
    ],
    urlHints: ['lokat', 'oszczedn'],
  },
  {
    category: 'konto-osobiste',
    categoryLabel: 'Konta osobiste z premią',
    defaultTitle: 'Konta Osobiste — Ranking i Premie',
    defaultBenefit: 'Darmowe prowadzenie ROR i bonusy gotówkowe za aktywność',
    categorySlug: 'konta-osobiste',
    campaignKeys: ['konto-osobiste'],
    keywords: [
      'konto osobist',
      'ror',
      'opłaty bankowe',
      'prowizje bank',
      'premia',
      'blik',
      'przelew',
      'banki',
      'klient',
    ],
    urlHints: ['konta-osobist', 'konto-osobist', 'konta'],
  },
  {
    category: 'konto-firmowe',
    categoryLabel: 'Konta i finansowanie firmowe',
    defaultTitle: 'Konta Firmowe i Kredyty dla JDG / Spółek',
    defaultBenefit: 'Optymalizacja kosztów księgowości, ZUS i finansowania B2B',
    categorySlug: 'konta-dla-firm',
    campaignKeys: ['konto-dla-firm', 'kredyt-dla-firm'],
    keywords: [
      'firm',
      'jdg',
      'przedsiębiorc',
      'zus',
      'pit',
      'cit',
      'vat',
      'ksef',
      'leasing',
      'biznes',
      'spółk',
    ],
    urlHints: ['firm', 'biznes', 'leasing'],
  },
  {
    category: 'karta-kredytowa',
    categoryLabel: 'Karty kredytowe',
    defaultTitle: 'Karty Kredytowe z Okresem Bezodsetkowym',
    defaultBenefit: 'Do 54–60 dni bez odsetek i zwroty moneyback za zakupy',
    categorySlug: 'karty-kredytowe',
    campaignKeys: ['karta-kredytowa'],
    keywords: [
      'karta kredyt',
      'karty płatnicz',
      'cashback',
      'limit kredyt',
      'zakupy',
      'wakacje',
      'walut',
    ],
    urlHints: ['karty', 'karta'],
  },
  {
    category: 'pozyczka-pozabankowa',
    categoryLabel: 'Pożyczki pozabankowe',
    defaultTitle: 'Zweryfikowane Pożyczki Online',
    defaultBenefit: 'Porównanie kosztów pierwszej pożyczki i terminów spłaty',
    categorySlug: 'pozyczki',
    campaignKeys: ['pozyczka-online', 'pozyczka-bankowa-online', 'chwilowka'],
    keywords: ['chwilówk', 'pozabank', 'szybka pożyczka', 'gotówka online'],
    urlHints: ['pozyczk', 'chwilow'],
  },
  {
    category: 'ubezpieczenia',
    categoryLabel: 'Ubezpieczenia OC/AC i majątkowe',
    defaultTitle: 'Porównywarka Ubezpieczeń OC/AC i Polis',
    defaultBenefit: 'Zestawienie składek OC/AC, polis mieszkaniowych, na życie i turystycznych',
    categorySlug: 'ubezpieczenia-ac-oc',
    campaignKeys: ['ubezpieczenie-ac-oc', 'pozostale-ubezpieczenia'],
    keywords: [
      'ubezpiecz',
      'polisa',
      'składk',
      'odszkodow',
      'szkoda',
      'kierowc',
      'samochod',
      'auto',
      'ac ',
      'oc ',
      'ubezpieczenie na życie',
      'turystyczn',
      'mieszkania',
    ],
    urlHints: ['ubezpiecz', 'polisa', 'ac-oc'],
  },
  {
    category: 'pozostale',
    categoryLabel: 'Pozostałe usługi finansowe i BIK',
    defaultTitle: 'Raport BIK, płatności BNPL i oferty dodatkowe',
    defaultBenefit: 'Ochrona w BIK, płatności odroczone, wakacje i usługi dla domu',
    categorySlug: 'pozostale',
    campaignKeys: ['pozostale', 'kredyt-samochodowy', 'lokata-i-inwestycje'],
    keywords: [
      'raport bik',
      'zdolność',
      'wyłudzen',
      'pesel',
      'zastrzeżenie',
      'allegro pay',
      'odroczon',
      'bnpl',
      'abonament',
      'wakacje',
      'podróż',
      'samochod',
    ],
    urlHints: ['bik', 'pozostale', 'allegro', 'vectra', 'wakacje'],
  },
];

let catalogState: OfferCatalogState = {
  portalUrl: PORTAL_BASE_URL,
  offers: buildDefaultPortalOffers(new Date().toISOString()),
  lastSyncedAt: new Date().toISOString(),
  nextSyncAt: new Date(Date.now() + SYNC_INTERVAL_MS).toISOString(),
  syncStatus: 'partial',
  syncMessage: 'Oczekiwanie na synchronizację konkretnych ofert z portalem partnerskim.',
  liveExtractedCount: 0,
};

let syncTimer: ReturnType<typeof setInterval> | null = null;
let initialSyncPromise: Promise<OfferCatalogState> | null = null;

function buildDefaultPortalOffers(timestamp: string): AffiliateOffer[] {
  return CATEGORY_RULES.map((rule) => ({
    id: `portal-${rule.category}`,
    title: rule.defaultTitle,
    category: rule.category,
    categoryLabel: rule.categoryLabel,
    partnerDomain: 'toomasz-money.oferty-kredytowe.pl',
    targetUrl: `${PORTAL_BASE_URL}${rule.categorySlug}`,
    keyBenefit: rule.defaultBenefit,
    newsKeywords: rule.keywords,
    lastSyncedAt: timestamp,
    sourceType: 'portal-category',
    enabled: true,
  }));
}

function classifyTextToRule(
  text: string,
  href: string,
  fallbackRule?: CategoryRule,
): CategoryRule {
  const combined = `${text} ${href}`.toLowerCase();
  if (/kredyt\s+dla\s+firm|konto\s+firmowe|biznes|jdg|b2b/i.test(combined)) {
    return CATEGORY_RULES.find((r) => r.category === 'konto-firmowe')!;
  }
  if (/hipoteczn|mieszkaniow/i.test(combined)) {
    return CATEGORY_RULES.find((r) => r.category === 'kredyt-hipoteczny')!;
  }
  if (/konsolidac|refinans/i.test(combined)) {
    return CATEGORY_RULES.find((r) => r.category === 'kredyt-konsolidacyjny')!;
  }
  if (/karta\s+kredytow/i.test(combined)) {
    return CATEGORY_RULES.find((r) => r.category === 'karta-kredytowa')!;
  }
  if (/konto\s+oszcz[eę]dno[sś]ciow/i.test(combined)) {
    return CATEGORY_RULES.find((r) => r.category === 'lokata-oszczednosci')!;
  }
  if (/konto\s+osobist|konto\s+przekorzystne|konto\s+otwarte|konto\s+[a-ząćęłńóśźż0-9]+|ror\b/i.test(combined)) {
    return CATEGORY_RULES.find((r) => r.category === 'konto-osobiste')!;
  }
  if (/lokat|lokac|oszcz[eę]dno[sś]ciow/i.test(combined)) {
    return CATEGORY_RULES.find((r) => r.category === 'lokata-oszczednosci')!;
  }
  if (/chwil[oó]wk|po[zż]yczk/i.test(combined) && !/kredyt\s+got[oó]wk/i.test(combined)) {
    return CATEGORY_RULES.find((r) => r.category === 'pozyczka-pozabankowa')!;
  }
  if (/ubezpiecz|polisa|\boc\b|\bac\b|szkoda\s+komunikacyj/i.test(combined)) {
    return CATEGORY_RULES.find((r) => r.category === 'ubezpieczenia')!;
  }
  if (/\bbik\b|allegro\s+pay|wakacje\.pl|vectra|abonament/i.test(combined)) {
    return CATEGORY_RULES.find((r) => r.category === 'pozostale')!;
  }
  if (/kredyt\s+got[oó]wk/i.test(combined)) {
    return CATEGORY_RULES.find((r) => r.category === 'kredyt-gotowkowy')!;
  }

  for (const rule of CATEGORY_RULES) {
    if (rule.urlHints.some((hint) => combined.includes(hint))) {
      return rule;
    }
  }
  for (const rule of CATEGORY_RULES) {
    if (rule.keywords.some((kw) => combined.includes(kw))) {
      return rule;
    }
  }
  return (
    fallbackRule ??
    CATEGORY_RULES.find((r) => r.category === 'konto-osobiste') ??
    CATEGORY_RULES[0]
  );
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCharCode(Number(dec)))
    .replace(/\s+/g, ' ')
    .trim();
}

function extractNumericMetrics(
  title: string,
  highlights: string[],
  category: OfferCategory,
): { rrsoPercent?: number; bonusPln?: number } {
  const combined = `${title} ${highlights.join(' ')}`;

  let rrsoPercent: number | undefined;
  const rrsoMatch = combined.match(/RRSO\s*(?:wynosi|od|to|:)?\s*(\d+(?:[.,]\d+)?)\s*%/i);
  if (rrsoMatch) {
    const num = Number(rrsoMatch[1].replace(',', '.'));
    if (Number.isFinite(num) && num >= 0 && num <= 200) {
      rrsoPercent = num;
    }
  } else if (category === 'lokata-oszczednosci') {
    const rateMatch = combined.match(/(?:do\s+|oprocentowanie\s+)?(\d+(?:[.,]\d+)?)\s*%/i);
    if (rateMatch) {
      const num = Number(rateMatch[1].replace(',', '.'));
      if (Number.isFinite(num) && num > 0 && num <= 25) {
        rrsoPercent = num;
      }
    }
  }

  let bonusPln: number | undefined;
  const isCreditCategory =
    category === 'kredyt-hipoteczny' ||
    category === 'kredyt-gotowkowy' ||
    category === 'kredyt-konsolidacyjny' ||
    category === 'pozyczka-pozabankowa';
  const bonusPattern = isCreditCategory
    ? /(?:premi[aęiy]|bonus|cashback|moneyback|nagrod[aęy]|zwrot)\s*(?:do|nawet|aż)?\s*(\d[\d\s]{1,4})\s*z[łl]/gi
    : /(?:premi[aęiy]|zyskaj|bonus|do)\s*(\d[\d\s]{1,5})\s*z[łl]/gi;
  const bonusMatches = [...combined.matchAll(bonusPattern)];
  for (const m of bonusMatches) {
    const rawNum = Number(m[1].replace(/\s+/g, ''));
    if (Number.isFinite(rawNum) && rawNum >= 50 && rawNum <= 10000) {
      bonusPln = bonusPln === undefined ? rawNum : Math.max(bonusPln, rawNum);
    }
  }

  return { rrsoPercent, bonusPln };
}

function extractProductKeywords(
  title: string,
  highlights: string[],
  rule: CategoryRule,
): string[] {
  const words = new Set<string>(rule.keywords);
  const tokens = `${title} ${highlights.join(' ')}`
    .toLowerCase()
    .split(/[^a-ząćęłńóśźż0-9]+/i)
    .filter((t) => t.length >= 4);

  for (const t of tokens.slice(0, 12)) {
    words.add(t);
  }
  return Array.from(words);
}

function extractOfferTermDetailsFromHtml(
  cardHtml: string,
  title: string,
  highlights: string[],
): {
  validUntil?: string;
  conditions?: string[];
  fees?: string[];
  exclusions?: string[];
} {
  const plainCardText = decodeHtmlEntities(cardHtml);
  const fullCorpus = `${title} ${highlights.join(' ')} ${plainCardText}`;

  let validUntil: string | undefined;
  const dmyMatch = fullCorpus.match(
    /\b(?:do|ważn[ae]\s+do|obowiązuje\s+do|termin\s+promocji\s*:?)\s*(\d{1,2})[./](\d{1,2})[./](20\d{2})\b/i,
  );
  if (dmyMatch) {
    const day = dmyMatch[1].padStart(2, '0');
    const month = dmyMatch[2].padStart(2, '0');
    const iso = `${dmyMatch[3]}-${month}-${day}T23:59:59.000Z`;
    if (Number.isFinite(Date.parse(iso))) {
      validUntil = iso;
    }
  } else {
    const isoMatch = fullCorpus.match(/\b(?:do|ważn[ae]\s+do)\s*(20\d{2}-\d{2}-\d{2})\b/i);
    if (isoMatch) {
      const iso = `${isoMatch[1]}T23:59:59.000Z`;
      if (Number.isFinite(Date.parse(iso))) {
        validUntil = iso;
      }
    }
  }

  const conditions: string[] = [];
  const fees: string[] = [];
  const exclusions: string[] = [];

  for (const line of highlights) {
    const lower = line.toLowerCase();
    if (/opłat|prowizj|koszt|0\s*zł\s+za\s+prowadzenie|darmow/i.test(lower)) {
      fees.push(line);
    } else if (/nowy(?:ch)?\s+klient|tylko\s+dla|limit|maksymaln|nie\s+łączy|wyłącz/i.test(lower)) {
      exclusions.push(line);
    } else {
      conditions.push(line);
    }
  }

  return {
    ...(validUntil ? { validUntil } : {}),
    ...(conditions.length > 0 ? { conditions: Array.from(new Set(conditions)).slice(0, 6) } : {}),
    ...(fees.length > 0 ? { fees: Array.from(new Set(fees)).slice(0, 4) } : {}),
    ...(exclusions.length > 0 ? { exclusions: Array.from(new Set(exclusions)).slice(0, 4) } : {}),
  };
}

function parseCampaignCardHtml(
  cardHtml: string,
  ruleFallback: CategoryRule | undefined,
  isPromoted: boolean,
  isNew: boolean,
  nowIso: string,
  seq: number,
): AffiliateOffer | null {
  const hrefMatch =
    cardHtml.match(/data-href=["']([^"']+)["']/i) ||
    cardHtml.match(/<a[^>]+href=["'](https?:\/\/[^"']+)["']/i);
  const rawHref = hrefMatch?.[1]?.trim() ?? '';
  if (!rawHref) return null;

  let targetUrl = '';
  try {
    targetUrl = new URL(rawHref, PORTAL_BASE_URL).toString();
  } catch {
    return null;
  }

  const nameMatch =
    cardHtml.match(/<p[^>]*class=["'][^"']*product__name[^"']*["'][^>]*>([\s\S]*?)<\/p>/i) ||
    cardHtml.match(/<a[^>]+class=["'][^"']*link[^"']*["'][^>]*>([\s\S]*?)<\/a>/i);
  const title = decodeHtmlEntities(nameMatch?.[1] ?? '');
  if (!title || title.length < 3) return null;

  const imgMatch = cardHtml.match(
    /<img[^>]+src=["']([^"']+)["'][^>]*class=["'][^"']*product__image[^"']*["']|<img[^>]+class=["'][^"']*product__image[^"']*["'][^>]*src=["']([^"']+)["']|<img[^>]+src=["'](https?:\/\/wpcdn\.pl\/[^"']+)["']/i,
  );
  const rawLogo = (imgMatch?.[1] || imgMatch?.[2] || imgMatch?.[3] || '').trim();
  let logoUrl: string | undefined;
  if (rawLogo) {
    try {
      logoUrl = new URL(rawLogo, PORTAL_BASE_URL).toString();
    } catch {
      logoUrl = undefined;
    }
  }

  const highlights: string[] = [];
  const liRegex = /<li\b[^>]*>([\s\S]*?)<\/li>/gi;
  let liMatch: RegExpExecArray | null;
  while ((liMatch = liRegex.exec(cardHtml)) !== null) {
    const clean = decodeHtmlEntities(liMatch[1]);
    if (clean && clean.length >= 3) {
      highlights.push(clean);
    }
    if (highlights.length >= 4) break;
  }

  if (highlights.length === 0) {
    const descMatch = cardHtml.match(
      /<div[^>]*class=["'][^"']*product__description[^"']*["'][^>]*>([\s\S]*?)<\/div>/i,
    );
    const pRegex = /<p(?![^>]*product__name)[^>]*>([\s\S]*?)<\/p>/gi;
    let pMatch: RegExpExecArray | null;
    while ((pMatch = pRegex.exec(descMatch?.[1] ?? cardHtml)) !== null) {
      const clean = decodeHtmlEntities(pMatch[1]);
      if (clean && clean.length >= 4 && !/przykład reprezentatywny/i.test(clean)) {
        highlights.push(clean);
      }
      if (highlights.length >= 3) break;
    }
  }

  const rule =
    ruleFallback ??
    classifyTextToRule(title, targetUrl) ??
    classifyTextToRule(`${title} ${highlights.join(' ')}`, targetUrl);
  const { rrsoPercent, bonusPln } = extractNumericMetrics(
    title,
    highlights,
    rule.category,
  );

  const keyBenefit =
    highlights.length > 0
      ? highlights.join(' · ').slice(0, 180)
      : rule.defaultBenefit;
  const termDetails = extractOfferTermDetailsFromHtml(cardHtml, title, highlights);

  const idSlug = targetUrl
    .replace(/^https?:\/\//i, '')
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(-36);

  return {
    id: `product-${rule.category}-${idSlug || seq}`,
    title: title.slice(0, 140),
    category: rule.category,
    categoryLabel: rule.categoryLabel,
    partnerDomain: 'tmlead.pl',
    targetUrl,
    keyBenefit,
    newsKeywords: extractProductKeywords(title, highlights, rule),
    lastSyncedAt: nowIso,
    sourceType: 'live-product',
    enabled: true,
    ...(logoUrl ? { logoUrl } : {}),
    ...(rrsoPercent !== undefined ? { rrsoPercent } : {}),
    ...(bonusPln !== undefined ? { bonusPln } : {}),
    ...(isPromoted ? { isPromoted: true } : {}),
    ...(isNew ? { isNew: true } : {}),
    ...(highlights.length > 0 ? { highlights } : {}),
    ...termDetails,
  };
}

async function fetchCampaignFeed(
  endpointPath: string,
): Promise<string[]> {
  const url = new URL(endpointPath, PORTAL_BASE_URL).toString();
  const res = await fetch(url, {
    headers: {
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'pl-PL,pl;q=0.9,en;q=0.8',
      'Cache-Control': 'no-cache',
      Pragma: 'no-cache',
    },
    cache: 'no-store',
    signal: AbortSignal.timeout(9000),
  });
  if (!res.ok) {
    throw new Error(`Feed ${endpointPath} HTTP ${res.status}`);
  }
  const parsed = (await res.json()) as unknown;
  return Array.isArray(parsed)
    ? parsed.filter((item): item is string => typeof item === 'string')
    : [];
}

export async function syncOffersFromPortal(): Promise<OfferCatalogState> {
  const nowIso = new Date().toISOString();
  const nextIso = new Date(Date.now() + SYNC_INTERVAL_MS).toISOString();

  const customOffers = catalogState.offers.filter((o) => o.sourceType === 'custom');
  const previousEnabledMap = new Map<string, boolean>(
    catalogState.offers.map((o) => [o.id, o.enabled]),
  );
  const previousUrlEnabledMap = new Map<string, boolean>(
    catalogState.offers.map((o) => [o.targetUrl, o.enabled]),
  );
  const previousLiveUrls = new Set<string>(
    catalogState.offers
      .filter((o) => o.sourceType === 'live-product')
      .map((o) => o.targetUrl),
  );

  try {
    const feedTasks: Array<{
      endpoint: string;
      rule?: CategoryRule;
      isPromoted: boolean;
      isNew: boolean;
    }> = [];

    for (const rule of CATEGORY_RULES) {
      for (const key of rule.campaignKeys) {
        feedTasks.push({
          endpoint: `/get-category-campaigns/${key}`,
          rule,
          isPromoted: false,
          isNew: false,
        });
      }
    }

    feedTasks.push(
      { endpoint: '/get-promoted-campaigns', isPromoted: true, isNew: false },
      { endpoint: '/get-new-campaigns', isPromoted: true, isNew: true },
    );

    const feedResults = await Promise.allSettled(
      feedTasks.map(async (task) => ({
        task,
        cards: await fetchCampaignFeed(task.endpoint),
      })),
    );

    const productByKey = new Map<string, AffiliateOffer>();
    let seq = 0;

    const feedErrors: string[] = [];
    for (const settled of feedResults) {
      if (settled.status !== 'fulfilled') {
        feedErrors.push(
          settled.reason instanceof Error ? settled.reason.message : String(settled.reason || 'Feed error'),
        );
        continue;
      }
      const { task, cards } = settled.value;

      for (const cardHtml of cards) {
        const parsed = parseCampaignCardHtml(
          cardHtml,
          task.rule,
          task.isPromoted,
          task.isNew,
          nowIso,
          ++seq,
        );
        if (!parsed) continue;

        const dedupKey = parsed.targetUrl;
        const existing = productByKey.get(dedupKey);
        if (existing) {
          const nextPromoted = Boolean(existing.isPromoted || parsed.isPromoted);
          const nextNew = Boolean(existing.isNew || parsed.isNew);
          if (nextPromoted !== existing.isPromoted || nextNew !== existing.isNew) {
            productByKey.set(dedupKey, {
              ...existing,
              ...(nextPromoted ? { isPromoted: true } : {}),
              ...(nextNew ? { isNew: true } : {}),
            });
          }
          continue;
        }

        const prevEnabled =
          previousEnabledMap.get(parsed.id) ??
          previousUrlEnabledMap.get(parsed.targetUrl);
        if (prevEnabled !== undefined) {
          parsed.enabled = prevEnabled;
        }

        productByKey.set(dedupKey, parsed);
      }
    }

    const liveProducts = Array.from(productByKey.values());
    const categoriesWithProducts = new Set(liveProducts.map((p) => p.category));

    // Only keep category fallback entries for categories that yielded 0 live products (or as secondary backup)
    const categoryFallbacks: AffiliateOffer[] = CATEGORY_RULES.filter(
      (rule) => !categoriesWithProducts.has(rule.category),
    ).map((rule) => {
      const existing = catalogState.offers.find(
        (o) => o.id === `portal-${rule.category}`,
      );
      return {
        id: `portal-${rule.category}`,
        title: rule.defaultTitle,
        category: rule.category,
        categoryLabel: rule.categoryLabel,
        partnerDomain: 'toomasz-money.oferty-kredytowe.pl',
        targetUrl: `${PORTAL_BASE_URL}${rule.categorySlug}`,
        keyBenefit: rule.defaultBenefit,
        newsKeywords: rule.keywords,
        lastSyncedAt: nowIso,
        sourceType: 'portal-category',
        enabled: existing ? existing.enabled : true,
      };
    });

    const liveCount = liveProducts.length;
    const portalNewCount = liveProducts.filter((p) => p.isNew).length;
    const addedSinceLastSync =
      previousLiveUrls.size > 0
        ? liveProducts.filter((p) => !previousLiveUrls.has(p.targetUrl)).length
        : 0;
    const newOffersCount = Math.max(portalNewCount, addedSinceLastSync);
    const allFeedsFailed = feedErrors.length === feedResults.length && liveCount === 0;

    catalogState = {
      portalUrl: PORTAL_BASE_URL,
      offers: [...customOffers, ...liveProducts, ...categoryFallbacks],
      lastSyncedAt: nowIso,
      nextSyncAt: nextIso,
      syncStatus: liveCount > 0 ? 'ok' : allFeedsFailed ? 'error' : 'partial',
      syncMessage:
        liveCount > 0
          ? `Zsynchronizowano na żywo ${liveCount} ofert bankowych (w tym ${portalNewCount} nowości w portalu toomasz-money.oferty-kredytowe.pl).`
          : 'Nie udało się odczytać feedów produktowych — użyto awaryjnego katalogu kategorii.',
      ...(feedErrors.length > 0 ? { syncError: feedErrors.slice(0, 3).join('; ') } : {}),
      liveExtractedCount: liveCount,
      newOffersCount,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Nieznany błąd połączenia';
    const fallbackPortal = buildDefaultPortalOffers(nowIso).map((item) => {
      const prev = catalogState.offers.find((o) => o.id === item.id);
      return prev ? { ...item, enabled: prev.enabled } : item;
    });
    catalogState = {
      portalUrl: PORTAL_BASE_URL,
      offers: [...customOffers, ...fallbackPortal],
      lastSyncedAt: nowIso,
      nextSyncAt: nextIso,
      syncStatus: 'error',
      syncMessage: `Synchronizacja z panelem użyła awaryjnego katalogu kategorii (${msg}).`,
      syncError: msg,
      liveExtractedCount: 0,
      newOffersCount: 0,
    };
  }

  return enrichCatalogWithMetrics(catalogState);
}

export async function ensureInitialOfferSync(): Promise<OfferCatalogState> {
  if (catalogState.liveExtractedCount > 0) {
    return enrichCatalogWithMetrics(catalogState);
  }
  if (!initialSyncPromise) {
    initialSyncPromise = syncOffersFromPortal();
  }
  try {
    return enrichCatalogWithMetrics(await initialSyncPromise);
  } catch {
    return enrichCatalogWithMetrics(catalogState);
  }
}

export function startPeriodicOfferSync(): void {
  initialSyncPromise = syncOffersFromPortal();
  if (syncTimer) clearInterval(syncTimer);
  syncTimer = setInterval(() => {
    void syncOffersFromPortal();
  }, SYNC_INTERVAL_MS);
}

export function getOfferCatalog(): OfferCatalogState {
  return enrichCatalogWithMetrics(catalogState);
}

const CONVERSION_TELEMETRY_PATH = path.join(
  process.cwd(),
  'data',
  'cta-conversion-telemetry.json',
);

export interface CtaConversionTelemetryStore {
  byCtaMode: Record<string, { clicks: number; impressions: number; scriptUses: number }>;
  byCategory: Record<string, { clicks: number; impressions: number; scriptUses: number }>;
  recentEvents: Array<{
    eventType: 'click' | 'impression' | 'script_use';
    ctaMode?: string;
    categoryId?: string;
    calculatorId?: string;
    snapshotId?: string;
    canonicalUrl?: string;
    offerId?: string;
    at: string;
  }>;
}

function loadConversionTelemetry(): CtaConversionTelemetryStore {
  try {
    if (!fs.existsSync(CONVERSION_TELEMETRY_PATH)) {
      return { byCtaMode: {}, byCategory: {}, recentEvents: [] };
    }
    const parsed = JSON.parse(fs.readFileSync(CONVERSION_TELEMETRY_PATH, 'utf-8')) as Partial<CtaConversionTelemetryStore>;
    return {
      byCtaMode: parsed.byCtaMode && typeof parsed.byCtaMode === 'object' ? parsed.byCtaMode : {},
      byCategory: parsed.byCategory && typeof parsed.byCategory === 'object' ? parsed.byCategory : {},
      recentEvents: Array.isArray(parsed.recentEvents) ? parsed.recentEvents.slice(0, 200) : [],
    };
  } catch {
    return { byCtaMode: {}, byCategory: {}, recentEvents: [] };
  }
}

function saveConversionTelemetry(store: CtaConversionTelemetryStore): void {
  try {
    fs.mkdirSync(path.dirname(CONVERSION_TELEMETRY_PATH), { recursive: true });
    fs.writeFileSync(CONVERSION_TELEMETRY_PATH, JSON.stringify(store, null, 2), 'utf-8');
  } catch {
    // Non-fatal
  }
}

let conversionTelemetryStore: CtaConversionTelemetryStore = loadConversionTelemetry();

export function getCtaConversionReport(): CtaConversionTelemetryStore {
  return conversionTelemetryStore;
}

export function recordAffiliateLinkEvent(input: {
  offerId?: string;
  targetUrl?: string;
  canonicalUrl?: string;
  ctaMode?: string;
  categoryId?: string;
  calculatorId?: string;
  snapshotId?: string;
  eventType: 'click' | 'impression' | 'script_use';
}): OfferCatalogState {
  const nowIso = new Date().toISOString();

  if (input.ctaMode || input.categoryId || input.calculatorId || input.snapshotId) {
    const modeKey = input.ctaMode || 'unknown';
    const catKey = input.calculatorId || input.categoryId || 'uncategorized';
    const curMode = conversionTelemetryStore.byCtaMode[modeKey] ?? { clicks: 0, impressions: 0, scriptUses: 0 };
    const curCat = conversionTelemetryStore.byCategory[catKey] ?? { clicks: 0, impressions: 0, scriptUses: 0 };
    if (input.eventType === 'click') {
      curMode.clicks += 1;
      curCat.clicks += 1;
    } else if (input.eventType === 'script_use') {
      curMode.scriptUses += 1;
      curCat.scriptUses += 1;
    } else {
      curMode.impressions += 1;
      curCat.impressions += 1;
    }
    conversionTelemetryStore.byCtaMode[modeKey] = curMode;
    conversionTelemetryStore.byCategory[catKey] = curCat;
    conversionTelemetryStore.recentEvents = [
      {
        eventType: input.eventType,
        ...(input.ctaMode ? { ctaMode: input.ctaMode } : {}),
        ...(input.categoryId ? { categoryId: input.categoryId } : {}),
        ...(input.calculatorId ? { calculatorId: input.calculatorId } : {}),
        ...(input.snapshotId ? { snapshotId: input.snapshotId } : {}),
        ...(input.canonicalUrl ? { canonicalUrl: input.canonicalUrl } : {}),
        ...(input.offerId ? { offerId: input.offerId } : {}),
        at: nowIso,
      },
      ...conversionTelemetryStore.recentEvents,
    ].slice(0, 200);
    saveConversionTelemetry(conversionTelemetryStore);
  }

  const offer = catalogState.offers.find(
    (o) =>
      (input.offerId && o.id === input.offerId) ||
      (input.targetUrl && o.targetUrl === input.targetUrl),
  );
  const key = offer
    ? getTelemetryKey(offer)
    : input.targetUrl || input.canonicalUrl || input.offerId || '';
  if (!key) return enrichCatalogWithMetrics(catalogState);

  const current = telemetryStore[key] ?? {
    clicks: 0,
    impressions: 0,
    scriptUses: 0,
  };

  if (input.eventType === 'click') {
    current.clicks += 1;
    current.impressions = Math.max(current.impressions + 1, current.clicks * 8);
  } else if (input.eventType === 'script_use') {
    current.scriptUses += 1;
    current.impressions += 10;
  } else {
    current.impressions += 1;
  }

  current.lastEventAt = nowIso;
  telemetryStore[key] = current;
  saveTelemetryStore(telemetryStore);

  return enrichCatalogWithMetrics(catalogState);
}

export function addOrUpdateCustomOffer(input: {
  id?: string;
  title: string;
  category: OfferCategory;
  targetUrl: string;
  keyBenefit: string;
  enabled?: boolean;
}): OfferCatalogState {
  const rule =
    CATEGORY_RULES.find((r) => r.category === input.category) ?? CATEGORY_RULES[0];
  const nowIso = new Date().toISOString();

  if (input.id) {
    const existingIdx = catalogState.offers.findIndex((o) => o.id === input.id);
    if (existingIdx >= 0) {
      const updated = [...catalogState.offers];
      updated[existingIdx] = {
        ...updated[existingIdx],
        title: input.title.trim(),
        category: input.category,
        categoryLabel: rule.categoryLabel,
        targetUrl: input.targetUrl.trim() || PORTAL_BASE_URL,
        keyBenefit: input.keyBenefit.trim() || rule.defaultBenefit,
        enabled: input.enabled ?? updated[existingIdx].enabled,
        lastSyncedAt: nowIso,
      };
      catalogState = { ...catalogState, offers: updated };
      return enrichCatalogWithMetrics(catalogState);
    }
  }

  const newOffer: AffiliateOffer = {
    id: `custom-${Date.now()}`,
    title: input.title.trim(),
    category: input.category,
    categoryLabel: rule.categoryLabel,
    partnerDomain: 'toomasz-money.oferty-kredytowe.pl',
    targetUrl: input.targetUrl.trim() || PORTAL_BASE_URL,
    keyBenefit: input.keyBenefit.trim() || rule.defaultBenefit,
    newsKeywords: rule.keywords,
    lastSyncedAt: nowIso,
    sourceType: 'custom',
    enabled: true,
  };

  catalogState = {
    ...catalogState,
    offers: [newOffer, ...catalogState.offers],
  };
  return enrichCatalogWithMetrics(catalogState);
}

export function toggleOfferEnabled(id: string): OfferCatalogState {
  catalogState = {
    ...catalogState,
    offers: catalogState.offers.map((o) =>
      o.id === id ? { ...o, enabled: !o.enabled } : o,
    ),
  };
  return enrichCatalogWithMetrics(catalogState);
}

export function deleteCustomOffer(id: string): OfferCatalogState {
  catalogState = {
    ...catalogState,
    offers: catalogState.offers.filter(
      (o) => !(o.id === id && o.sourceType === 'custom'),
    ),
  };
  return enrichCatalogWithMetrics(catalogState);
}

export function matchOffersToNews(
  newsTitle: string,
  newsSummary: string,
  newsCategory?: string,
): Array<{ offer: AffiliateOffer; score: number }> {
  const titleLower = newsTitle.toLowerCase();
  const summaryLower = newsSummary.toLowerCase();
  const activeOffers = catalogState.offers.filter((o) => o.enabled);

  const hasLiveProducts = activeOffers.some(
    (o) => o.sourceType === 'live-product' || o.sourceType === 'custom',
  );

  const scored = activeOffers.map((offer) => {
    const rule = CATEGORY_RULES.find((r) => r.category === offer.category);
    const ruleKeywords = rule?.keywords ?? offer.newsKeywords;
    let topicScore = 0;

    // 1. Category / topic relevance from news title & summary
    for (const kw of ruleKeywords) {
      const kwLower = kw.toLowerCase();
      if (titleLower.includes(kwLower)) {
        topicScore += 28;
      } else if (summaryLower.includes(kwLower)) {
        topicScore += 16;
      }
    }

    // 2. Direct product title / highlight matching (e.g. bank name, "lokata" vs "konto oszczędnościowe")
    const offerTextLower = `${offer.title} ${offer.keyBenefit}`.toLowerCase();
    for (const kw of offer.newsKeywords) {
      const kwLower = kw.toLowerCase();
      if (titleLower.includes(kwLower) && offerTextLower.includes(kwLower)) {
        topicScore += 10;
      } else if (summaryLower.includes(kwLower) && offerTextLower.includes(kwLower)) {
        topicScore += 5;
      }
    }

    if (
      newsCategory === 'finanse' &&
      (offer.category === 'kredyt-hipoteczny' ||
        offer.category === 'konto-osobiste' ||
        offer.category === 'lokata-oszczednosci' ||
        offer.category === 'kredyt-gotowkowy')
    ) {
      topicScore += 6;
    }
    if (newsCategory === 'firma' && offer.category === 'konto-firmowe') {
      topicScore += 18;
    }
    if (newsCategory === 'waluty' && offer.category === 'karta-kredytowa') {
      topicScore += 8;
    }

    // 3. Product quality scoring within category (RRSO, bonus PLN, 0% commission, promoted)
    let qualityScore = 0;
    if (offer.sourceType === 'live-product') {
      qualityScore += 22;
      if (offer.targetUrl.includes('tmlead.pl')) {
        qualityScore += 8;
      }
    } else if (offer.sourceType === 'custom') {
      qualityScore += 26;
    } else if (hasLiveProducts) {
      // Deprioritize category fallback pages whenever concrete products exist
      qualityScore -= 40;
    }

    if (offer.isPromoted) {
      qualityScore += 4;
    }

    if (
      offer.category === 'kredyt-hipoteczny' ||
      offer.category === 'kredyt-gotowkowy' ||
      offer.category === 'kredyt-konsolidacyjny' ||
      offer.category === 'pozyczka-pozabankowa'
    ) {
      if (offer.rrsoPercent !== undefined) {
        qualityScore += Math.max(0, Math.round(18 - offer.rrsoPercent));
      }
      if (/0%|bez prowizji|prowizja 0/i.test(offerTextLower)) {
        qualityScore += 4;
      }
    } else if (offer.category === 'lokata-oszczednosci') {
      if (offer.rrsoPercent !== undefined) {
        qualityScore += Math.min(18, Math.round(offer.rrsoPercent * 2.2));
      }
    } else {
      if (offer.bonusPln !== undefined) {
        qualityScore += Math.min(18, Math.round(offer.bonusPln / 100));
      }
      if (/0\s*z[łl]/i.test(offerTextLower)) {
        qualityScore += 4;
      }
    }

    const rawScore = topicScore > 0 ? topicScore + qualityScore : Math.max(0, qualityScore - 15);
    return {
      offer,
      rawScore,
      score: Math.min(99, Math.max(0, rawScore)),
    };
  });

  return scored
    .sort((a, b) => b.rawScore - a.rawScore)
    .map(({ offer, score }) => ({ offer, score }));
}
