import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  type AffiliateOffer,
  type CtaDecisionMode,
  type EndCardTimingSpec,
  type OfferCategory,
  type OfferDecisionSnapshot,
  type OfferIntegrationMode,
  type OfferSnapshotCandidate,
  type UnifiedOfferRecord,
} from '../src/types.ts';
import {
  getComparatorCatalog,
  type ComparatorCatalogDto,
  type ComparatorOfferDto,
} from './comparator.ts';
import { ensureInitialOfferSync, getOfferCatalog } from './offers.ts';

export const PRODUCT_CARD_THRESHOLD = 70;
export const CATEGORY_CARD_THRESHOLD = 40;
export const CANONICAL_PORTAL_BASE = 'https://raport-finansowy24.pl';

const UNIFIED_CATALOG_TTL_MS = 10 * 60 * 1000;
const UNIFIED_CATALOG_CACHE_PATH = path.join(
  process.cwd(),
  'data',
  'unified-offer-catalog.json',
);

export interface UnifiedOfferCatalog {
  comparatorBaseUrl: string;
  comparatorAvailable: boolean;
  offers: UnifiedOfferRecord[];
  sourceVersion: string;
  updatedAt: string;
  expiresAt: string;
}

export interface CategoryOrCalculatorSpec {
  id: string;
  kind: 'calculator' | 'category';
  offerCategory: OfferCategory;
  categoryLabel: string;
  landingPath: string;
  displayLabel: string;
  displayBenefit: string;
  displayValue: string;
  displayCta: string;
  preFinalBarLabel: string;
  preFinalBarValue: string;
  keywords: string[];
  priorityBoost: number;
}

export const CATEGORY_OR_CALCULATOR_REGISTRY: CategoryOrCalculatorSpec[] = [
  {
    id: 'kalkulator-zus',
    kind: 'calculator',
    offerCategory: 'konto-firmowe',
    categoryLabel: 'Kalkulator składek ZUS',
    landingPath: '/kalkulator-zus',
    displayLabel: 'Kalkulator ZUS i składek',
    displayBenefit: 'Policz składki, koszty JDG i emeryturę po zmianach',
    displayValue: 'Składki ZUS',
    displayCta: 'Oblicz składkę ZUS — raport-finansowy24.pl',
    preFinalBarLabel: 'Kalkulator składek ZUS',
    preFinalBarValue: 'Sprawdź wyliczenie',
    keywords: [
      'zus',
      'składk',
      'składka zdrowotna',
      'mały zus',
      'wakacje składkowe',
      'emerytur',
      'emeryt',
      'waloryzacj',
      'świadczen',
      'renta',
      'zasiłek',
      'l4',
    ],
    priorityBoost: 14,
  },
  {
    id: 'kalkulator-pit',
    kind: 'calculator',
    offerCategory: 'pozostale',
    categoryLabel: 'Kalkulator PIT i podatków',
    landingPath: '/kalkulator-pit',
    displayLabel: 'Kalkulator PIT i podatków',
    displayBenefit: 'Sprawdź wpływ zmian podatkowych na dochód netto',
    displayValue: 'PIT i ulgi',
    displayCta: 'Sprawdź wpływ zmian PIT — raport-finansowy24.pl',
    preFinalBarLabel: 'Kalkulator PIT i podatków',
    preFinalBarValue: 'Sprawdź swój podatek',
    keywords: [
      'pit',
      'podatek',
      'podatk',
      'kwota wolna',
      'ulga',
      'skala podatkowa',
      'podatek belki',
      'cit',
      'vat',
      'ksef',
      'skarbówk',
      'urząd skarbowy',
      'rozliczeni',
      'danin',
    ],
    priorityBoost: 14,
  },
  {
    id: 'kalkulator-inflacji',
    kind: 'calculator',
    offerCategory: 'lokata-oszczednosci',
    categoryLabel: 'Kalkulator wynagrodzeń i inflacji',
    landingPath: '/kalkulator-inflacji',
    displayLabel: 'Kalkulator wypłaty i inflacji',
    displayBenefit: 'Policz realną wartość pensji i budżetu domowego',
    displayValue: 'Netto vs inflacja',
    displayCta: 'Sprawdź wpływ na wypłatę — raport-finansowy24.pl',
    preFinalBarLabel: 'Kalkulator wypłaty i inflacji',
    preFinalBarValue: 'Policz swój budżet',
    keywords: [
      'inflac',
      'wynagrodz',
      'płac',
      'pensj',
      'minimaln',
      'podwyżk',
      'siła nabywcza',
      'ceny',
      'drożyzn',
      'gus',
      'koszt życia',
      'rachunk',
      'energia',
      'prąd',
      'gaz',
    ],
    priorityBoost: 12,
  },
  {
    id: 'cat-kredyt-hipoteczny',
    kind: 'category',
    offerCategory: 'kredyt-hipoteczny',
    categoryLabel: 'Kredyty hipoteczne',
    landingPath: '/mortgage',
    displayLabel: 'Porównywarka kredytów hipotecznych',
    displayBenefit: 'Zestawienie marż, RRSO i rat przy zmianach stóp',
    displayValue: 'Marże i RRSO',
    displayCta: 'Sprawdź aktualne warunki — link w opisie',
    preFinalBarLabel: 'Porównywarka hipotek',
    preFinalBarValue: 'Aktualne marże i raty',
    keywords: [
      'hipote',
      'mieszkan',
      'nieruchom',
      'wibor',
      'wiron',
      'polstr',
      'stopy procentowe',
      'rpp',
      'nbp',
      'rada polityki pieniężnej',
      'deweloper',
      'wkład własny',
      'dopłat',
    ],
    priorityBoost: 10,
  },
  {
    id: 'cat-lokata-oszczednosci',
    kind: 'category',
    offerCategory: 'lokata-oszczednosci',
    categoryLabel: 'Lokaty i oszczędności',
    landingPath: '/savings',
    displayLabel: 'Ranking lokat i oszczędności',
    displayBenefit: 'Porównaj aktualne stawki % i ochronę przed inflacją',
    displayValue: 'Stawki % banków',
    displayCta: 'Porównaj oferty oszczędnościowe — link w opisie',
    preFinalBarLabel: 'Porównywarka oszczędności',
    preFinalBarValue: 'Aktualne stawki %',
    keywords: [
      'lokat',
      'oszczędno',
      'konto oszczędnościowe',
      'depozyt',
      'obligac',
      'nowe środki',
      'kapitał',
      'oprocentowanie lokat',
    ],
    priorityBoost: 10,
  },
  {
    id: 'cat-kredyt-gotowkowy',
    kind: 'category',
    offerCategory: 'kredyt-gotowkowy',
    categoryLabel: 'Kredyty gotówkowe i konsolidacja',
    landingPath: '/loan',
    displayLabel: 'Ranking kredytów gotówkowych',
    displayBenefit: 'Sprawdź RRSO, prowizje i całkowity koszt raty',
    displayValue: 'Aktualne RRSO',
    displayCta: 'Sprawdź aktualne warunki — link w opisie',
    preFinalBarLabel: 'Porównywarka kredytów',
    preFinalBarValue: 'Sprawdź aktualne RRSO',
    keywords: [
      'kredyt gotówk',
      'pożyczk',
      'rata kredytu',
      'prowizj',
      'rrso',
      'konsolidac',
      'refinans',
      'bik',
      'zadłużen',
    ],
    priorityBoost: 8,
  },
  {
    id: 'cat-konto-osobiste',
    kind: 'category',
    offerCategory: 'konto-osobiste',
    categoryLabel: 'Konta osobiste i firmowe',
    landingPath: '/bank-accounts',
    displayLabel: 'Ranking kont bankowych',
    displayBenefit: 'Opłaty za prowadzenie ROR, BLIK i premie bankowe',
    displayValue: 'Opłaty i premie',
    displayCta: 'Porównaj aktualne konta — link w opisie',
    preFinalBarLabel: 'Porównywarka kont',
    preFinalBarValue: 'Opłaty i bonusy',
    keywords: [
      'konto osobist',
      'konto firmowe',
      'ror',
      'opłaty bankowe',
      'prowizje bank',
      'blik',
      'karta płatnicz',
      'premia bank',
      'bankomat',
      'bankowość',
      'przelew',
    ],
    priorityBoost: 8,
  },
];

let unifiedCatalogCache: UnifiedOfferCatalog | null = null;
let unifiedInFlight: Promise<UnifiedOfferCatalog> | null = null;

function mapComparatorCategoryToOfferCategory(raw: string): OfferCategory {
  const c = raw.toLowerCase();
  if (c.includes('hipotec')) return 'kredyt-hipoteczny';
  if (c.includes('konsolid')) return 'kredyt-konsolidacyjny';
  if (c.includes('chwilow') || c.includes('pozabank')) return 'pozyczka-pozabankowa';
  if (c.includes('gotow') || c.includes('pozycz')) return 'kredyt-gotowkowy';
  if (c.includes('lokat') || c.includes('oszcz')) return 'lokata-oszczednosci';
  if (c.includes('firm') || c.includes('jdg')) return 'konto-firmowe';
  if (c.includes('konto') || c.includes('konta')) return 'konto-osobiste';
  if (c.includes('kart')) return 'karta-kredytowa';
  if (c.includes('ubezp')) return 'ubezpieczenia';
  return 'pozostale';
}

function getCategoryLabel(category: OfferCategory): string {
  switch (category) {
    case 'kredyt-hipoteczny':
      return 'Kredyt hipoteczny';
    case 'kredyt-gotowkowy':
      return 'Kredyt gotówkowy';
    case 'kredyt-konsolidacyjny':
      return 'Kredyt konsolidacyjny';
    case 'lokata-oszczednosci':
      return 'Lokaty i oszczędności';
    case 'konto-osobiste':
      return 'Konta osobiste';
    case 'konto-firmowe':
      return 'Konta firmowe';
    case 'karta-kredytowa':
      return 'Karty kredytowe';
    case 'pozyczka-pozabankowa':
      return 'Pożyczki';
    case 'ubezpieczenia':
      return 'Ubezpieczenia';
    default:
      return 'Porównanie ofert';
  }
}

export function getCanonicalLandingPathForOfferCategory(category: OfferCategory): string {
  switch (category) {
    case 'kredyt-hipoteczny':
      return '/mortgage';
    case 'kredyt-gotowkowy':
    case 'kredyt-konsolidacyjny':
    case 'pozyczka-pozabankowa':
      return '/loan';
    case 'konto-osobiste':
    case 'konto-firmowe':
    case 'karta-kredytowa':
      return '/bank-accounts';
    case 'lokata-oszczednosci':
      return '/savings';
    default:
      return '/savings';
  }
}

export function buildCanonicalUrl(
  baseUrl: string,
  pathOrUrl: string | undefined,
  category: OfferCategory,
): string {
  const cleanBase = (baseUrl || CANONICAL_PORTAL_BASE).replace(/\/$/, '');
  const candidate = (pathOrUrl || '').trim();
  if (candidate) {
    try {
      const parsed = new URL(candidate, cleanBase);
      const isCanonicalDomain = parsed.hostname.includes('raport-finansowy24.pl');
      if (isCanonicalDomain && parsed.pathname && parsed.pathname !== '/') {
        return parsed.toString();
      }
    } catch {
      // Fallback below
    }
  }
  return `${cleanBase}${getCanonicalLandingPathForOfferCategory(category)}`;
}

export interface InstitutionIdentity {
  providerId: string;
  providerName: string;
}

const INSTITUTION_RULES: ReadonlyArray<{
  providerId: string;
  providerName: string;
  patterns: RegExp[];
  aliases: string[];
}> = [
  {
    providerId: 'pko-bp',
    providerName: 'PKO Bank Polski',
    patterns: [/\bpko\s+bank\s+polski\b/, /\bpko\s+bp\b/, /\bpko\s+konto\b/, /\bpko\b/],
    aliases: ['pko bank polski', 'pko bp', 'pko'],
  },
  {
    providerId: 'bank-pekao',
    providerName: 'Bank Pekao S.A.',
    patterns: [/\bbank\s+pekao\b/, /\bpekao\s*s\s*a\b/, /\bpekao\b/, /\bprzekorzystne\b/],
    aliases: ['bank pekao', 'pekao s a', 'pekao'],
  },
  {
    providerId: 'alior-bank',
    providerName: 'Alior Bank',
    patterns: [/\balior\s+bank\b/, /\balior\b/, /\bikonto\s+biznes\b/],
    aliases: ['alior bank', 'alior'],
  },
  {
    providerId: 'velobank',
    providerName: 'VeloBank',
    patterns: [/\bvelobank\b/, /\bvelokonto\b/, /\bvelolokata\b/, /\bvelodom\b/, /\bvelo\s+dom\b/, /\bvelo\b/],
    aliases: ['velobank', 'velokonto', 'velolokata', 'velodom', 'velo'],
  },
  {
    providerId: 'bnp-paribas',
    providerName: 'BNP Paribas',
    patterns: [/\bbnp\s+paribas\b/, /\bbnp\b/, /\bparibas\b/],
    aliases: ['bnp paribas', 'bnp', 'paribas'],
  },
  {
    providerId: 'bank-millennium',
    providerName: 'Bank Millennium',
    patterns: [/\bbank\s+millennium\b/, /\bmillennium\b/],
    aliases: ['bank millennium', 'millennium'],
  },
  {
    providerId: 'mbank',
    providerName: 'mBank',
    patterns: [/\bmbank\b/, /\bmbiznes\b/, /\bekonto\b/],
    aliases: ['mbank', 'mbiznes', 'ekonto'],
  },
  {
    providerId: 'ing-bank',
    providerName: 'ING Bank Śląski',
    patterns: [/\bing\s+bank\b/, /\bing\b/, /\bz\s+lwem\b/],
    aliases: ['ing bank slaski', 'ing bank', 'ing'],
  },
  {
    providerId: 'santander',
    providerName: 'Santander Bank Polska',
    patterns: [/\bsantander\b/],
    aliases: ['santander bank polska', 'santander consumer', 'santander'],
  },
  {
    providerId: 'credit-agricole',
    providerName: 'Credit Agricole',
    patterns: [/\bcredit\s+agricole\b/],
    aliases: ['credit agricole'],
  },
  {
    providerId: 'nest-bank',
    providerName: 'Nest Bank',
    patterns: [/\bnest\s+bank\b/, /\bbiznest\b/, /\bnest\b/],
    aliases: ['nest bank', 'biznest', 'nest'],
  },
  {
    providerId: 'erste-bank',
    providerName: 'Erste Bank Polska',
    patterns: [/\berste\s+bank\b/, /\berste\b/],
    aliases: ['erste bank polska', 'erste bank', 'erste'],
  },
  {
    providerId: 'unicredit',
    providerName: 'UniCredit',
    patterns: [/\bunicredit\b/],
    aliases: ['unicredit'],
  },
  {
    providerId: 'bank-pocztowy',
    providerName: 'Bank Pocztowy',
    patterns: [/\bbank\s+pocztowy\b/, /\bpocztowy\b/],
    aliases: ['bank pocztowy', 'pocztowy'],
  },
  {
    providerId: 'raiffeisen',
    providerName: 'Raiffeisen Digital Bank',
    patterns: [/\braiffeisen\b/],
    aliases: ['raiffeisen digital bank', 'raiffeisen'],
  },
  {
    providerId: 'citi-handlowy',
    providerName: 'Citi Handlowy',
    patterns: [/\bciti\s+handlowy\b/, /\bcitibank\b/, /\bciti\b/],
    aliases: ['citi handlowy', 'citibank', 'citi'],
  },
  {
    providerId: 'toyota-bank',
    providerName: 'Toyota Bank',
    patterns: [/\btoyota\s+bank\b/, /\btoyota\b/],
    aliases: ['toyota bank', 'toyota'],
  },
  {
    providerId: 'inbank',
    providerName: 'Inbank',
    patterns: [/\binbank\b/],
    aliases: ['inbank'],
  },
  {
    providerId: 'revolut',
    providerName: 'Revolut',
    patterns: [/\brevolut\b/],
    aliases: ['revolut'],
  },
  {
    providerId: 'smartney',
    providerName: 'Smartney',
    patterns: [/\bsmartney\b/],
    aliases: ['smartney grupa oney', 'smartney'],
  },
  {
    providerId: 'wonga',
    providerName: 'Wonga',
    patterns: [/\bwonga\b/],
    aliases: ['wonga'],
  },
  {
    providerId: 'provident',
    providerName: 'Provident',
    patterns: [/\bprovident\b/, /\bprovi\s+sm\s*rt\b/, /\bprovi\s+smart\b/],
    aliases: ['provident'],
  },
  {
    providerId: 'vivigo',
    providerName: 'Vivigo',
    patterns: [/\bvivigo\b/, /\bvivus\b/, /\bvivi\s+raty\b/],
    aliases: ['vivigo', 'vivus', 'vivi raty'],
  },
  {
    providerId: 'kuki',
    providerName: 'Kuki',
    patterns: [/\bkuki\b/],
    aliases: ['kuki'],
  },
  {
    providerId: 'finbob',
    providerName: 'Finbob',
    patterns: [/\bfinbob\b/, /\bfinbo\b/],
    aliases: ['finbob', 'finbo'],
  },
  {
    providerId: 'extraportfel',
    providerName: 'Extraportfel',
    patterns: [/\bextraportfel\b/],
    aliases: ['extraportfel'],
  },
  {
    providerId: 'net-credit',
    providerName: 'Net Credit',
    patterns: [/\bnet\s+credit\b/, /\bnetcredit\b/],
    aliases: ['net credit', 'netcredit'],
  },
  {
    providerId: 'avafin',
    providerName: 'AvaFin',
    patterns: [/\bavafin\b/],
    aliases: ['avafin'],
  },
  {
    providerId: 'feniko',
    providerName: 'Feniko',
    patterns: [/\bfeniko\b/],
    aliases: ['feniko'],
  },
  {
    providerId: 'halvo',
    providerName: 'Halvo',
    patterns: [/\bhalvo\b/],
    aliases: ['halvo'],
  },
  {
    providerId: 'wandoo',
    providerName: 'Wandoo',
    patterns: [/\bwandoo\b/],
    aliases: ['wandoo'],
  },
  {
    providerId: 'smart-pozyczka',
    providerName: 'Smart Pożyczka',
    patterns: [/\bsmart\s+pozyczk\w*\b/],
    aliases: ['smart pozyczka'],
  },
  {
    providerId: 'pozyczka-plus',
    providerName: 'Pożyczka Plus',
    patterns: [/\bpozyczka\s+plus\b/],
    aliases: ['pozyczka plus'],
  },
  {
    providerId: 'szybka-gotowka',
    providerName: 'Szybka Gotówka',
    patterns: [/\bszybka\s+gotowka\b/],
    aliases: ['szybka gotowka'],
  },
  {
    providerId: 'axi',
    providerName: 'AXI',
    patterns: [/\baxi\b/],
    aliases: ['axi'],
  },
  {
    providerId: 'bezpieczny',
    providerName: 'Bezpieczny.pl',
    patterns: [/\bbezpieczny\b/],
    aliases: ['bezpieczny pl', 'bezpieczny'],
  },
  {
    providerId: 'latweubezpieczenie',
    providerName: 'Latweubezpieczenie.pl',
    patterns: [/\blatweubezpieczenie\b/],
    aliases: ['latweubezpieczenie pl', 'latweubezpieczenie'],
  },
  {
    providerId: 'bik',
    providerName: 'BIK',
    patterns: [/\bbik\b/],
    aliases: ['bik'],
  },
  {
    providerId: 'allegro-pay',
    providerName: 'Allegro Pay',
    patterns: [/\ballegro\s+pay\b/],
    aliases: ['allegro pay'],
  },
  {
    providerId: 'wakacje-pl',
    providerName: 'Wakacje.pl',
    patterns: [/\bwakacje\s+pl\b/, /\bwakacje\.pl\b/],
    aliases: ['wakacje pl'],
  },
  {
    providerId: 'vectra',
    providerName: 'Vectra',
    patterns: [/\bvectra\b/],
    aliases: ['vectra'],
  },
  {
    providerId: 'rynekpierwotny',
    providerName: 'rynekpierwotny.pl',
    patterns: [/\brynekpierwotny\b/],
    aliases: ['rynekpierwotny pl', 'rynekpierwotny'],
  },
];

const GENERIC_OFFER_STOPWORDS = new Set([
  'bank', 'banku', 'banki', 'bankow', 'bankowy', 'bankowa', 'bankowe',
  'konto', 'konta', 'kontem', 'kredyt', 'kredyty', 'kredytu', 'kredytowy', 'kredytowa', 'kredytowe',
  'pozyczka', 'pozyczki', 'pozyczke', 'gotowkowa', 'gotowkowy', 'gotowkowe',
  'hipoteczny', 'hipoteczna', 'hipoteczne', 'mieszkaniowy', 'mieszkaniowa',
  'konsolidacyjna', 'konsolidacyjny', 'konsolidacyjne', 'refinansowanie',
  'lokata', 'lokaty', 'oszczednosci', 'oszczednosciowe', 'oszczednosciowa',
  'osobiste', 'osobisty', 'firmowe', 'firmowy', 'dla', 'firm', 'nowy', 'nowych', 'nowego',
  'oferta', 'ofercie', 'oferty', 'promocja', 'promocji', 'internetowa', 'internetowy',
  'online', 'karta', 'karty', 'kredytowa', 'kredytowej', 'kredytowych',
  'klient', 'klienta', 'klientow', 'polski', 'polska', 'polskie',
  'grupa', 'oney', 'raty', 'rata', 'nawet', 'oraz', 'bez', 'przy', 'lub',
  'pierwsza', 'pierwszy', 'szybka', 'szybki', 'bonus', 'bonusem', 'premia',
  'skali', 'roku', 'oprocentowanie', 'oprocentowaniem', 'stalym', 'stala',
  'przelew', 'ubezpieczenie', 'uniwersalne',
]);

const INSTITUTION_ALIAS_WORDS = new Set(
  INSTITUTION_RULES.flatMap((rule) =>
    rule.aliases.flatMap((alias) => alias.split(/\s+/).filter(Boolean)),
  ),
);

function normalizeTitleKey(input: string): string {
  return input
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export function extractInstitutionIdentity(title: string): InstitutionIdentity | null {
  const normalized = normalizeTitleKey(title);
  if (!normalized) return null;

  for (const rule of INSTITUTION_RULES) {
    if (rule.patterns.some((pattern) => pattern.test(normalized))) {
      return { providerId: rule.providerId, providerName: rule.providerName };
    }
  }

  // Fallback for explicit fintech/broker brand domains like "akcepto.pl - ..." or "ratka.pl"
  const rawHead = title.split(/\s+[-–]\s+/)[0]?.trim() || '';
  const domainMatch = rawHead.match(/^([a-z0-9-]+)\.(pl|com|eu)$/i);
  if (domainMatch) {
    const slug = domainMatch[1].toLowerCase();
    return {
      providerId: slug,
      providerName: rawHead,
    };
  }

  return null;
}

function stripInstitutionFromTitle(title: string, inst: InstitutionIdentity | null): string {
  let normalized = normalizeTitleKey(title);
  if (!normalized || !inst) return normalized;
  const rule = INSTITUTION_RULES.find((r) => r.providerId === inst.providerId);
  if (rule) {
    for (const alias of [...rule.aliases].sort((a, b) => b.length - a.length)) {
      const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      normalized = normalized.replace(new RegExp(`\\b${escaped}\\b`, 'g'), ' ');
    }
  } else {
    const instKey = normalizeTitleKey(inst.providerName);
    if (instKey) {
      const escaped = instKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      normalized = normalized.replace(new RegExp(`\\b${escaped}\\b`, 'g'), ' ');
    }
  }
  return normalized.replace(/\s+/g, ' ').trim();
}

function tokenizeTitle(input: string): string[] {
  return normalizeTitleKey(input)
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !['bank', 'konto', 'kredyt', 'lokata', 'oferta'].includes(w));
}

function tokenizeDistinctiveProductWords(productKey: string): string[] {
  return productKey
    .split(/\s+/)
    .filter(
      (w) =>
        w.length >= 3 &&
        !GENERIC_OFFER_STOPWORDS.has(w) &&
        !INSTITUTION_ALIAS_WORDS.has(w) &&
        !/^\d+$/.test(w),
    );
}

function normalizeTrackingUrlKey(rawUrl?: string): string | null {
  if (!rawUrl?.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.hostname.includes('raport-finansowy24.pl')) return null;
    return `${parsed.hostname.toLowerCase()}${parsed.pathname.replace(/\/$/, '')}${parsed.search}`;
  } catch {
    return null;
  }
}

function extractNumericCampaignId(value?: string): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  const compMatch = trimmed.match(/^m2m-(\d{2,8})$/i);
  if (compMatch) return compMatch[1];
  const urlMatch = trimmed.match(/redirect\/\d+_(\d{2,8})(?:[/?#]|$)/i);
  if (urlMatch) return urlMatch[1];
  return null;
}

export function scoreFeedMatchCandidate(
  comp: ComparatorOfferDto,
  feed: AffiliateOffer,
): { matched: boolean; score: number; resolution: 'exact_url' | 'provider_product' | 'none' } {
  const compCat = mapComparatorCategoryToOfferCategory(comp.category);
  if (compCat !== feed.category) {
    return { matched: false, score: 0, resolution: 'none' };
  }

  const compInst = extractInstitutionIdentity(comp.title);
  const feedInst = extractInstitutionIdentity(feed.title);
  if (!compInst || !feedInst || compInst.providerId !== feedInst.providerId) {
    return { matched: false, score: 0, resolution: 'none' };
  }

  const compUrlKey = normalizeTrackingUrlKey(comp.targetUrl);
  const feedUrlKey = normalizeTrackingUrlKey(feed.targetUrl);
  if (compUrlKey && feedUrlKey) {
    if (compUrlKey === feedUrlKey) {
      return { matched: true, score: 1000, resolution: 'exact_url' };
    }
    const compCampaignId = extractNumericCampaignId(comp.targetUrl) ?? extractNumericCampaignId(comp.id);
    const feedCampaignId = extractNumericCampaignId(feed.targetUrl);
    if (compCampaignId && feedCampaignId && compCampaignId !== feedCampaignId) {
      // Explicit distinct campaign IDs from the same bank MUST NEVER cross-merge.
      return { matched: false, score: 0, resolution: 'none' };
    }
  } else {
    const compCampaignId = extractNumericCampaignId(comp.id);
    const feedCampaignId = extractNumericCampaignId(feed.targetUrl);
    if (compCampaignId && feedCampaignId) {
      if (compCampaignId === feedCampaignId) {
        return { matched: true, score: 900, resolution: 'exact_url' };
      }
      return { matched: false, score: 0, resolution: 'none' };
    }
  }

  const compProductKey = stripInstitutionFromTitle(comp.title, compInst);
  const feedProductKey = stripInstitutionFromTitle(feed.title, feedInst);
  if (!compProductKey || !feedProductKey) {
    return { matched: false, score: 0, resolution: 'none' };
  }

  if (compProductKey === feedProductKey) {
    return { matched: true, score: 500, resolution: 'provider_product' };
  }

  const compDistinctive = tokenizeDistinctiveProductWords(compProductKey);
  const feedDistinctive = tokenizeDistinctiveProductWords(feedProductKey);
  if (compDistinctive.length === 0 || feedDistinctive.length === 0) {
    // Only generic words exist ("pozyczka gotowkowa"); match only if one phrase clearly wraps the other without introducing another distinct product noun.
    const compContainsFeed = compProductKey.includes(feedProductKey) || feedProductKey.includes(compProductKey);
    if (compContainsFeed && compDistinctive.length === 0 && feedDistinctive.length === 0) {
      return { matched: true, score: 250, resolution: 'provider_product' };
    }
    return { matched: false, score: 0, resolution: 'none' };
  }

  const sharedDistinctive = compDistinctive.filter((t) => feedDistinctive.includes(t));
  if (sharedDistinctive.length === 0) {
    return { matched: false, score: 0, resolution: 'none' };
  }

  const minDistinctiveCount = Math.min(compDistinctive.length, feedDistinctive.length);
  if (sharedDistinctive.length === minDistinctiveCount) {
    return { matched: true, score: 300 + sharedDistinctive.length * 20, resolution: 'provider_product' };
  }

  return { matched: false, score: 0, resolution: 'none' };
}

export function feedOfferMatchesComparator(comp: ComparatorOfferDto, feed: AffiliateOffer): boolean {
  return scoreFeedMatchCandidate(comp, feed).matched;
}

function parseIsoMs(iso?: string): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

function isUsableAffiliateTargetUrl(rawUrl?: string): boolean {
  if (!rawUrl?.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    if (!parsed.hostname || parsed.hostname.includes('raport-finansowy24.pl')) return false;
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') return false;
    return parsed.pathname !== '/' || parsed.search.length > 0;
  } catch {
    return false;
  }
}

function extractPrimaryMetricValue(params: {
  category: OfferCategory;
  rrsoPercent?: number;
  bonusPln?: number;
  highlights?: string[];
  keyBenefit?: string;
}): string {
  if (params.bonusPln !== undefined && params.bonusPln > 0) {
    return `Premia do ${Math.round(params.bonusPln)} zł`;
  }
  if (params.rrsoPercent !== undefined && Number.isFinite(params.rrsoPercent)) {
    if (params.category === 'lokata-oszczednosci') {
      return `Do ${params.rrsoPercent.toFixed(1).replace('.', ',')}% w skali roku`;
    }
    return `RRSO ${params.rrsoPercent.toFixed(2).replace('.', ',')}%`;
  }
  const textPool = [
    ...(params.highlights || []),
    params.keyBenefit || '',
  ].join(' ');
  const bonusMatch = textPool.match(/(\d{2,4})\s*z[łl]/i);
  if (bonusMatch) {
    return `Do ${bonusMatch[1]} zł`;
  }
  const pctMatch = textPool.match(/(\d{1,2}(?:[.,]\d{1,2})?)\s*%/);
  if (pctMatch) {
    return params.category === 'lokata-oszczednosci'
      ? `Do ${pctMatch[1]}%`
      : `RRSO ${pctMatch[1]}%`;
  }
  if (/0\s*z[łl]/i.test(textPool)) return '0 zł za prowadzenie';
  if (/0%|bez prowizji/i.test(textPool)) return '0% prowizji';
  return getCategoryLabel(params.category);
}

export function truncateCardText(value: string, maxLen: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(4, maxLen - 1)).trimEnd()}…`;
}

export function validateEndCardReadability(snapshot: OfferDecisionSnapshot): {
  valid: boolean;
  sanitized: OfferDecisionSnapshot;
  warnings: string[];
} {
  const warnings: string[] = [];
  const label = truncateCardText(snapshot.displayLabel, 46);
  const benefit = truncateCardText(snapshot.displayBenefit, 68);
  const value = truncateCardText(snapshot.displayValue, 26);
  const cta = truncateCardText(snapshot.displayCta, 48);

  if (label !== snapshot.displayLabel.trim()) {
    warnings.push('Nazwa na karcie została skrócona dla zachowania czytelności 9:16.');
  }
  if (benefit !== snapshot.displayBenefit.trim()) {
    warnings.push('Główna korzyść na karcie została skrócona do 1 linii decyzyjnej.');
  }
  if (snapshot.ctaMode !== 'neutral_cta' && !snapshot.canonicalUrl) {
    warnings.push('Brak kanonicznego URL dla karty nie-neutralnej.');
  }

  return {
    valid: label.length > 0 && benefit.length > 0 && cta.length > 0,
    sanitized: {
      ...snapshot,
      displayLabel: label,
      displayBenefit: benefit,
      displayValue: value,
      displayCta: cta,
      preFinalBarLabel: truncateCardText(snapshot.preFinalBarLabel || label, 36),
      preFinalBarValue: truncateCardText(snapshot.preFinalBarValue || value || benefit, 28),
    },
    warnings,
  };
}

function readDiskCatalogCache(): UnifiedOfferCatalog | null {
  try {
    if (!fs.existsSync(UNIFIED_CATALOG_CACHE_PATH)) return null;
    const raw = JSON.parse(fs.readFileSync(UNIFIED_CATALOG_CACHE_PATH, 'utf-8')) as UnifiedOfferCatalog;
    if (!raw || !Array.isArray(raw.offers) || !raw.expiresAt) return null;
    if (Date.parse(raw.expiresAt) <= Date.now()) return null;
    return {
      ...raw,
      offers: raw.offers.map((offer) => ({
        ...offer,
        // Do not let a pre-policy cache or unresolved record turn into product_card.
        confirmedMetrics:
          Boolean(offer.confirmedMetrics) &&
          Boolean(offer.providerId) &&
          offer.matchResolutionStatus !== 'unresolved_provider_or_conditions' &&
          isUsableAffiliateTargetUrl(offer.internalTrackingUrl),
      })),
    };
  } catch {
    return null;
  }
}

function writeDiskCatalogCache(catalog: UnifiedOfferCatalog): void {
  try {
    fs.mkdirSync(path.dirname(UNIFIED_CATALOG_CACHE_PATH), { recursive: true });
    fs.writeFileSync(UNIFIED_CATALOG_CACHE_PATH, JSON.stringify(catalog, null, 2), 'utf-8');
  } catch {
    // Non-fatal disk cache failure
  }
}

export function normalizeUnifiedRecords(
  comparatorCatalog: ComparatorCatalogDto,
  feedOffers: AffiliateOffer[],
  nowIso: string,
  expiresIso: string,
): { records: UnifiedOfferRecord[]; sourceVersion: string } {
  const baseUrl = (comparatorCatalog.comparatorBaseUrl || CANONICAL_PORTAL_BASE).replace(/\/$/, '');
  const records: UnifiedOfferRecord[] = [];
  const usedFeedIds = new Set<string>();

  // Index feed offers by normalized tracking URL to catch upstream cross-bank URL conflicts inside comparatorCatalog.
  const feedProviderByUrl = new Map<string, { feed: AffiliateOffer; provider: InstitutionIdentity | null }>();
  for (const f of feedOffers) {
    const key = normalizeTrackingUrlKey(f.targetUrl);
    if (key && !feedProviderByUrl.has(key)) {
      feedProviderByUrl.set(key, { feed: f, provider: extractInstitutionIdentity(f.title) });
    }
  }

  for (const comp of comparatorCatalog.offers) {
    const category = mapComparatorCategoryToOfferCategory(comp.category);
    const canonicalUrl = buildCanonicalUrl(baseUrl, comp.targetUrl, category);
    const compProvider = extractInstitutionIdentity(comp.title);

    // Check if comparator itself carries an affiliate tracking URL that collides with another institution in the feed.
    const compTrackingKey = normalizeTrackingUrlKey(comp.targetUrl);
    const feedOwnerForCompUrl = compTrackingKey ? feedProviderByUrl.get(compTrackingKey) : undefined;
    const hasCrossBankUrlConflict = Boolean(
      feedOwnerForCompUrl?.provider &&
        (!compProvider || feedOwnerForCompUrl.provider.providerId !== compProvider.providerId),
    );

    // Exclusive, highest-scoring candidate selection; NEVER reuse feed records across comparator rows.
    let matchedFeed: AffiliateOffer | undefined;
    let bestScore = 0;
    let matchResolution: 'exact_url' | 'provider_product' | 'none' = 'none';

    if (compProvider && !hasCrossBankUrlConflict) {
      for (const f of feedOffers) {
        if (!f.enabled || f.sourceType === 'portal-category' || usedFeedIds.has(f.id)) continue;
        const candidate = scoreFeedMatchCandidate(comp, f);
        if (candidate.matched && candidate.score > bestScore) {
          matchedFeed = f;
          bestScore = candidate.score;
          matchResolution = candidate.resolution;
        }
      }
      if (matchedFeed) {
        usedFeedIds.add(matchedFeed.id);
      }
    }

    const compMs = parseIsoMs(comp.updatedAt || comparatorCatalog.fetchedAt);
    const feedMs = matchedFeed ? parseIsoMs(matchedFeed.lastSyncedAt) : 0;
    const feedIsFresher = Boolean(matchedFeed && feedMs > compMs);

    const rrsoPercent =
      comp.rrsoPercent !== undefined && !feedIsFresher
        ? comp.rrsoPercent
        : matchedFeed?.rrsoPercent ?? comp.rrsoPercent;
    const bonusPln =
      comp.bonusPln !== undefined && !feedIsFresher
        ? comp.bonusPln
        : matchedFeed?.bonusPln ?? comp.bonusPln;

    const highlights = Array.from(
      new Set([
        ...(comp.highlights || []),
        ...(matchedFeed?.highlights || []),
      ]),
    ).slice(0, 5);

    const keyBenefit = comp.keyBenefit || matchedFeed?.keyBenefit || '';
    const resolvedTrackingUrl = matchedFeed?.targetUrl
      ? matchedFeed.targetUrl
      : !hasCrossBankUrlConflict && isUsableAffiliateTargetUrl(comp.targetUrl)
      ? comp.targetUrl
      : undefined;

    const hasConfirmedUrl = canonicalUrl.startsWith(baseUrl) && !canonicalUrl.endsWith(`${baseUrl}/`);
    const hasAffiliateTargetUrl = isUsableAffiliateTargetUrl(resolvedTrackingUrl);
    const hasConfirmedDetails =
      Boolean(keyBenefit) &&
      (rrsoPercent !== undefined || bonusPln !== undefined || highlights.length > 0);

    const unresolvedReasons: string[] = [];
    if (!compProvider) unresolvedReasons.push('brak wiarygodnej identyfikacji dostawcy');
    if (hasCrossBankUrlConflict) {
      unresolvedReasons.push(
        `konflikt URL źródłowego z inną instytucją (${feedOwnerForCompUrl?.provider?.providerName || 'nieznana'})`,
      );
    }
    if (!hasConfirmedDetails) unresolvedReasons.push('brak potwierdzonych parametrów lub warunków oferty');
    if (!hasAffiliateTargetUrl) unresolvedReasons.push('brak zweryfikowanego linku docelowego oferty');

    const isResolved = unresolvedReasons.length === 0;
    const matchResolutionStatus = !isResolved
      ? 'unresolved_provider_or_conditions'
      : matchResolution === 'exact_url'
      ? 'matched_exact_url'
      : matchResolution === 'provider_product'
      ? 'matched_provider_product'
      : 'comparator_self';

    records.push({
      id: comp.id,
      title: comp.title,
      category,
      categoryLabel: comp.categoryLabel || getCategoryLabel(category),
      source: 'comparator',
      enabled: comp.enabled,
      canonicalUrl,
      ...(hasAffiliateTargetUrl && resolvedTrackingUrl ? { internalTrackingUrl: resolvedTrackingUrl } : {}),
      ...(matchedFeed?.logoUrl ? { logoUrl: matchedFeed.logoUrl } : {}),
      partnerDomain: 'raport-finansowy24.pl',
      ...(compProvider ? { providerId: compProvider.providerId, providerName: compProvider.providerName } : {}),
      matchResolutionStatus,
      ...(unresolvedReasons.length > 0 ? { unresolvedReason: unresolvedReasons.join('; ') } : {}),
      keyBenefit: keyBenefit || getCategoryLabel(category),
      highlights,
      newsKeywords: Array.from(
        new Set([
          ...tokenizeTitle(comp.title),
          ...(matchedFeed?.newsKeywords || []),
        ]),
      ),
      ...(rrsoPercent !== undefined ? { rrsoPercent } : {}),
      ...(bonusPln !== undefined ? { bonusPln } : {}),
      isPromoted: matchedFeed?.isPromoted,
      updatedAt: comp.updatedAt || comparatorCatalog.fetchedAt || nowIso,
      expiresAt: expiresIso,
      sourceVersion: '',
      confirmedMetrics: Boolean(
        comp.enabled &&
          isResolved &&
          hasConfirmedUrl &&
          hasAffiliateTargetUrl &&
          hasConfirmedDetails,
      ),
    });
  }

  for (const feed of feedOffers) {
    if (usedFeedIds.has(feed.id)) continue;
    if (feed.sourceType === 'portal-category') continue;

    const category = feed.category;
    const canonicalUrl = buildCanonicalUrl(baseUrl, undefined, category);
    const isUserCustom = feed.sourceType === 'custom';
    const feedProvider = extractInstitutionIdentity(feed.title);
    const hasAffiliateTargetUrl = isUsableAffiliateTargetUrl(feed.targetUrl);
    const hasConfirmedDetails =
      Boolean(feed.keyBenefit) &&
      (feed.rrsoPercent !== undefined || feed.bonusPln !== undefined || (feed.highlights?.length ?? 0) > 0);

    const isFeedResolved = Boolean(feedProvider && hasConfirmedDetails && hasAffiliateTargetUrl);
    const unresolvedReasons: string[] = [];
    if (!feedProvider) unresolvedReasons.push('brak wiarygodnej identyfikacji dostawcy w feedzie');
    if (!hasConfirmedDetails) unresolvedReasons.push('brak potwierdzonych parametrów lub warunków oferty');
    if (!hasAffiliateTargetUrl) unresolvedReasons.push('brak zweryfikowanego linku docelowego oferty');

    records.push({
      id: feed.id,
      title: feed.title,
      category,
      categoryLabel: feed.categoryLabel || getCategoryLabel(category),
      source: isUserCustom ? 'custom' : 'offers-feed',
      enabled: feed.enabled,
      canonicalUrl,
      ...(hasAffiliateTargetUrl ? { internalTrackingUrl: feed.targetUrl } : {}),
      ...(feed.logoUrl ? { logoUrl: feed.logoUrl } : {}),
      partnerDomain: feed.partnerDomain || 'toomasz-money.oferty-kredytowe.pl',
      ...(feedProvider ? { providerId: feedProvider.providerId, providerName: feedProvider.providerName } : {}),
      matchResolutionStatus: !isFeedResolved
        ? 'unresolved_provider_or_conditions'
        : isUserCustom
        ? 'custom_verified'
        : 'matched_provider_product',
      ...(unresolvedReasons.length > 0 ? { unresolvedReason: unresolvedReasons.join('; ') } : {}),
      keyBenefit: feed.keyBenefit,
      highlights: feed.highlights || [],
      newsKeywords: feed.newsKeywords || tokenizeTitle(feed.title),
      ...(feed.rrsoPercent !== undefined ? { rrsoPercent: feed.rrsoPercent } : {}),
      ...(feed.bonusPln !== undefined ? { bonusPln: feed.bonusPln } : {}),
      isPromoted: feed.isPromoted,
      updatedAt: feed.lastSyncedAt || nowIso,
      expiresAt: expiresIso,
      sourceVersion: '',
      // Only custom offers with resolved provider/conditions or comparator-confirmed offers satisfy product_card verification
      confirmedMetrics: Boolean(feed.enabled && isUserCustom && isFeedResolved),
    });
  }

  const versionDigest = crypto
    .createHash('sha1')
    .update(
      JSON.stringify(
        records.map((r) => [
          r.id,
          r.source,
          r.enabled,
          r.providerId,
          r.matchResolutionStatus,
          r.canonicalUrl,
          r.internalTrackingUrl,
          r.rrsoPercent,
          r.bonusPln,
          r.updatedAt,
        ]),
      ),
    )
    .digest('hex')
    .slice(0, 12);
  const sourceVersion = `cat-${nowIso.slice(0, 10).replace(/-/g, '')}-${versionDigest}`;

  return {
    sourceVersion,
    records: records.map((r) => ({ ...r, sourceVersion })),
  };
}

export async function getUnifiedOfferCatalog(forceRefresh = false): Promise<UnifiedOfferCatalog> {
  if (!forceRefresh && unifiedCatalogCache && Date.parse(unifiedCatalogCache.expiresAt) > Date.now()) {
    return unifiedCatalogCache;
  }
  if (!forceRefresh) {
    const disk = readDiskCatalogCache();
    if (disk) {
      unifiedCatalogCache = disk;
      return disk;
    }
  }
  if (!forceRefresh && unifiedInFlight) {
    return unifiedInFlight;
  }

  unifiedInFlight = (async () => {
    const [comparatorCatalog, feedCatalog] = await Promise.all([
      getComparatorCatalog(),
      ensureInitialOfferSync().catch(() => getOfferCatalog()),
    ]);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + UNIFIED_CATALOG_TTL_MS).toISOString();
    const { records, sourceVersion } = normalizeUnifiedRecords(
      comparatorCatalog,
      feedCatalog.offers,
      nowIso,
      expiresIso,
    );

    const unified: UnifiedOfferCatalog = {
      comparatorBaseUrl: comparatorCatalog.comparatorBaseUrl || CANONICAL_PORTAL_BASE,
      comparatorAvailable: comparatorCatalog.available,
      offers: records,
      sourceVersion,
      updatedAt: nowIso,
      expiresAt: expiresIso,
    };

    unifiedCatalogCache = unified;
    writeDiskCatalogCache(unified);
    return unified;
  })().finally(() => {
    unifiedInFlight = null;
  });

  return unifiedInFlight;
}

export function getSyncCachedUnifiedCatalog(): UnifiedOfferCatalog | null {
  if (unifiedCatalogCache) return unifiedCatalogCache;
  const disk = readDiskCatalogCache();
  if (disk) {
    unifiedCatalogCache = disk;
    return disk;
  }
  return null;
}

function buildSnapshotId(parts: string[]): string {
  return `snap-${crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 12)}`;
}

function isIndirectMacroOrRegulatoryTopic(title: string, summary: string): {
  isIndirect: boolean;
  preferredCalculatorOrCategoryId?: string;
  reasonHint?: string;
} {
  const combined = `${title} ${summary}`.toLowerCase();
  const titleLower = title.toLowerCase();

  const hasExplicitProductPitch =
    /\b(promocja bank|premia\s+\d+\s*z[łl]|ranking lokat|ranking kont|najlepsza lokata|tani kredyt w\s+[a-ząćęłńóśźż]+)\b/i.test(
      titleLower,
    );
  if (hasExplicitProductPitch) {
    return { isIndirect: false };
  }

  if (/\b(zus|składk[aąęiy]|mały zus|wakacje składkowe|waloryzacj[aąeię]\s+emerytur|emerytur[aąęy]|zasiłek)\b/i.test(combined)) {
    return {
      isIndirect: true,
      preferredCalculatorOrCategoryId: 'kalkulator-zus',
      reasonHint: 'Temat dotyczy ZUS / składek / świadczeń — domyślna karta kalkulatora ZUS.',
    };
  }
  if (/\b(pit|podatek|podatk|kwot[aąey]\s+woln|ulg[aąi]\s+podatkow|ksef|skarbówk|urząd skarbowy|podatek belki)\b/i.test(combined)) {
    return {
      isIndirect: true,
      preferredCalculatorOrCategoryId: 'kalkulator-pit',
      reasonHint: 'Temat dotyczy PIT / podatków — domyślna karta kalkulatora podatkowego.',
    };
  }
  if (/\b(inflacj|wynagrodz|płac[aeyą]|pensj|minimaln[aeyą]\s+krajow|siła nabywcza|gus|koszyk zakup|ceny prądu|rachunki za energię)\b/i.test(combined)) {
    return {
      isIndirect: true,
      preferredCalculatorOrCategoryId: 'kalkulator-inflacji',
      reasonHint: 'Temat dotyczy inflacji lub wynagrodzeń — domyślna karta kalkulatora wpływu na wypłatę.',
    };
  }
  if (/\b(stopy procentowe|rpp|nbp|rada polityki pieniężnej|glapiński|polityka pieniężna|wibor|wiron)\b/i.test(combined)) {
    const mentionsSavings = /lokat|oszczęd|depozyt|obligac/.test(combined);
    return {
      isIndirect: true,
      preferredCalculatorOrCategoryId: mentionsSavings ? 'cat-lokata-oszczednosci' : 'cat-kredyt-hipoteczny',
      reasonHint: 'Temat dotyczy stóp procentowych RPP/NBP — domyślne zestawienie kategorii bez wymuszania pojedynczego produktu.',
    };
  }
  if (/\b(ustaw[aąey]|nowelizacj|przepisy|rozporządzeni|projekt ustawy|rząd przyjął|sejm uchwalił|pkb|bezroboci|deficyt budżetowy)\b/i.test(combined)) {
    return {
      isIndirect: true,
      preferredCalculatorOrCategoryId: /mieszkan|hipote|kredyt/.test(combined)
        ? 'cat-kredyt-hipoteczny'
        : /lokat|oszczęd/.test(combined)
        ? 'cat-lokata-oszczednosci'
        : 'kalkulator-inflacji',
      reasonHint: 'Temat prawny lub makroekonomiczny — domyślnie kieruje do kalkulatora lub kategorii.',
    };
  }
  return { isIndirect: false };
}

function scoreCategoryOrCalculator(
  spec: CategoryOrCalculatorSpec,
  title: string,
  summary: string,
  articleCategory?: string,
): number {
  const titleLower = title.toLowerCase();
  const summaryLower = summary.toLowerCase();
  let score = 0;

  for (const kw of spec.keywords) {
    if (titleLower.includes(kw)) score += 26;
    else if (summaryLower.includes(kw)) score += 14;
  }

  if (articleCategory === 'firma' && spec.id === 'kalkulator-zus') score += 16;
  if (articleCategory === 'finanse' && spec.kind === 'category' && score > 0) score += 6;

  if (score > 0) score += spec.priorityBoost;
  return Math.min(96, Math.max(0, score));
}

function scoreUnifiedOfferForNews(
  offer: UnifiedOfferRecord,
  title: string,
  summary: string,
  articleCategory?: string,
): { score: number; directProductMatch: boolean } {
  const titleLower = title.toLowerCase();
  const summaryLower = summary.toLowerCase();
  const matchingCatSpec = CATEGORY_OR_CALCULATOR_REGISTRY.find(
    (s) => s.offerCategory === offer.category,
  );
  const keywords = matchingCatSpec?.keywords ?? offer.newsKeywords;

  let topicScore = 0;
  for (const kw of keywords) {
    const kwLower = kw.toLowerCase();
    if (titleLower.includes(kwLower)) topicScore += 24;
    else if (summaryLower.includes(kwLower)) topicScore += 13;
  }

  let productAnchorScore = 0;
  for (const kw of offer.newsKeywords) {
    const kwLower = kw.toLowerCase();
    if (titleLower.includes(kwLower)) productAnchorScore += 14;
    else if (summaryLower.includes(kwLower)) productAnchorScore += 6;
  }

  const offerTitleNormalized = normalizeTitleKey(offer.title);
  const newsNormalized = normalizeTitleKey(`${title} ${summary}`);
  const bankNames = ['pko', 'pekao', 'ing', 'santander', 'mbank', 'millennium', 'alior', 'bnp', 'citi', 'velobank', 'velo', 'nest', 'credit agricole', 'toyota bank', 'inbank', 'raiffeisen'];
  let explicitBrandMatch = false;
  for (const bank of bankNames) {
    if (offerTitleNormalized.includes(bank) && newsNormalized.includes(bank)) {
      productAnchorScore += 22;
      explicitBrandMatch = true;
    }
  }

  const directIntentRegex: Record<OfferCategory, RegExp> = {
    'kredyt-hipoteczny': /\b(kredyt\w*\s+hipoteczn|hipotek|marż[ay]\s+kredyt|zdolnoś[cć]\s+kredytow)/i,
    'kredyt-gotowkowy': /\b(kredyt\w*\s+gotówkow|pożyczk|rrso|koszt\s+kredytu)/i,
    'kredyt-konsolidacyjny': /\b(konsolidacj|refinansow|połączenie\s+rat)/i,
    'konto-osobiste': /\b(konto\w*\s+osobist|ror\b|premia\s+za\s+konto|opłat[ay]\s+za\s+konto|opłaty\s+bankowe|prowizj[ae]\s+w\s+bank)/i,
    'lokata-oszczednosci': /\b(lokat[aąey]|konto\s+oszczędnościow|oprocentowanie\s+oszczędności|nowe\s+środki)/i,
    'konto-firmowe': /\b(konto\w*\s+firmow|konto\s+dla\s+(?:jdg|firm))/i,
    'karta-kredytowa': /\b(kart[aąy]\s+kredytow|cashback|okres\s+bezodsetkow)/i,
    'pozyczka-pozabankowa': /\b(pożyczk[aąi]\s+pozabank|chwilówk)/i,
    'ubezpieczenia': /\b(ubezpiecz|polisa\s+oc|składka\s+oc)/i,
    'pozostale': /$a/,
  };

  const directProductMatch =
    explicitBrandMatch ||
    directIntentRegex[offer.category].test(`${title} ${summary}`);

  if (articleCategory === 'firma' && offer.category === 'konto-firmowe') topicScore += 12;

  let qualityBonus = 0;
  if (offer.confirmedMetrics) qualityBonus += 16;
  if (offer.source === 'comparator' || offer.source === 'custom') qualityBonus += 10;
  if (offer.isPromoted) qualityBonus += 3;

  const raw = topicScore > 0 ? topicScore + productAnchorScore + qualityBonus : 0;
  return {
    score: Math.min(98, Math.max(0, raw)),
    directProductMatch,
  };
}

export function buildNeutralCtaSnapshot(params: {
  fitScore: number;
  fitReason: string;
  sourceVersion?: string;
  source?: OfferDecisionSnapshot['source'];
  updatedAt?: string;
  expiresAt?: string;
  isStale?: boolean;
}): OfferDecisionSnapshot {
  const nowIso = new Date().toISOString();
  const displayLabel = 'Informacja finansowa';
  const displayBenefit = 'Sprawdź kontekst i pełne dane źródłowe';
  const displayValue = '';
  const displayCta = 'Sprawdź szczegóły w źródle';
  const { sanitized } = validateEndCardReadability({
    id: buildSnapshotId(['neutral', params.fitReason, params.sourceVersion || 'local']),
    ctaMode: 'neutral_cta',
    fitScore: Math.min(100, Math.max(0, Math.round(params.fitScore))),
    thresholdApplied: CATEGORY_CARD_THRESHOLD,
    fitReason: params.fitReason,
    canonicalUrl: '',
    displayLabel,
    displayBenefit,
    displayValue,
    displayCta,
    preFinalBarLabel: 'Podsumowanie informacji',
    preFinalBarValue: 'Źródło: Bankier.pl',
    sourceVersion: params.sourceVersion || 'neutral-v1',
    source: params.source || 'fallback',
    snapshotCreatedAt: nowIso,
    updatedAt: params.updatedAt || nowIso,
    expiresAt: params.expiresAt || new Date(Date.now() + UNIFIED_CATALOG_TTL_MS).toISOString(),
    isStale: Boolean(params.isStale),
  });
  return sanitized;
}

export function resolveOfferDecisionSyncFromCatalog(params: {
  catalog: UnifiedOfferCatalog | null;
  articleTitle: string;
  articleSummary?: string;
  articleCategory?: string;
  offerMode?: OfferIntegrationMode;
  ctaModeOverride?: CtaDecisionMode;
  lockedOfferId?: string;
  lockedCategoryId?: string;
}): {
  snapshot: OfferDecisionSnapshot;
  candidates: OfferSnapshotCandidate[];
} {
  const title = (params.articleTitle || '').trim();
  const summary = (params.articleSummary || '').trim();
  const nowIso = new Date().toISOString();
  const baseUrl = (params.catalog?.comparatorBaseUrl || CANONICAL_PORTAL_BASE).replace(/\/$/, '');
  const sourceVersion = params.catalog?.sourceVersion || `reg-${nowIso.slice(0, 10)}`;
  const catalogUpdatedAt = params.catalog?.updatedAt || nowIso;
  const catalogExpiresAt =
    params.catalog?.expiresAt || new Date(Date.now() + UNIFIED_CATALOG_TTL_MS).toISOString();
  const catalogIsStale = params.catalog ? Date.parse(params.catalog.expiresAt) <= Date.now() : false;

  // Build candidates deterministically (zero LLM)
  const activeOffers = (params.catalog?.offers || []).filter((o) => o.enabled);
  const scoredOffers = activeOffers
    .map((offer) => {
      const { score, directProductMatch } = scoreUnifiedOfferForNews(
        offer,
        title,
        summary,
        params.articleCategory,
      );
      return { offer, score, directProductMatch };
    })
    .sort((a, b) => b.score - a.score);

  const scoredCategories = CATEGORY_OR_CALCULATOR_REGISTRY.map((spec) => ({
    spec,
    score: scoreCategoryOrCalculator(spec, title, summary, params.articleCategory),
  })).sort((a, b) => b.score - a.score);

  const offerCandidates: OfferSnapshotCandidate[] = [
    ...scoredOffers.slice(0, 6).map(({ offer, score, directProductMatch }) => {
      const val = extractPrimaryMetricValue(offer);
      return {
        ctaMode: 'product_card' as const,
        id: offer.id,
        offerId: offer.id,
        categoryId: offer.category,
        label: truncateCardText(offer.title, 46),
        categoryLabel: offer.categoryLabel,
        canonicalUrl: offer.canonicalUrl,
        ...(offer.internalTrackingUrl ? { internalTrackingUrl: offer.internalTrackingUrl } : {}),
        ...(offer.logoUrl ? { logoUrl: offer.logoUrl } : {}),
        displayBenefit: truncateCardText(offer.keyBenefit, 68),
        displayValue: truncateCardText(val, 26),
        displayCta: 'Sprawdź aktualne warunki — link w opisie',
        fitScore: score,
        fitReason: !offer.confirmedMetrics
          ? 'Parametry z feedu oczekują na potwierdzenie w katalogu porównywarki.'
          : directProductMatch
          ? `Bezpośrednie dopasowanie produktu (${offer.categoryLabel}).`
          : `Dopasowanie pośrednie (${offer.categoryLabel}).`,
        enabled: offer.enabled,
      };
    }),
    ...scoredCategories.map(({ spec, score }) => ({
      ctaMode: 'category_or_calculator_card' as const,
      id: spec.id,
      categoryId: spec.offerCategory,
      calculatorId: spec.kind === 'calculator' ? spec.id : undefined,
      label: spec.displayLabel,
      categoryLabel: spec.categoryLabel,
      canonicalUrl: `${baseUrl}${spec.landingPath}`,
      displayBenefit: spec.displayBenefit,
      displayValue: spec.displayValue,
      displayCta: spec.displayCta,
      fitScore: score,
      fitReason:
        spec.kind === 'calculator'
          ? 'Narzędzie kalkulacyjne dopasowane do tematu podatków, ZUS lub wynagrodzeń.'
          : 'Kategoria porównawcza dopasowana do tematu newsa.',
      enabled: true,
    })),
    {
      ctaMode: 'neutral_cta',
      id: 'neutral-default',
      label: 'Neutralne CTA (bez karty oferty)',
      categoryLabel: 'Informacja rynkowa',
      canonicalUrl: '',
      displayBenefit: 'Sprawdź kontekst i pełne dane źródłowe',
      displayValue: '',
      displayCta: 'Sprawdź szczegóły w źródle',
      fitScore: 0,
      fitReason: 'Brak karty afiliacyjnej — czyste CTA informacyjne.',
      enabled: true,
    },
  ];

  // Explicit disable / neutral override
  if (params.offerMode === 'none' || params.ctaModeOverride === 'neutral_cta') {
    return {
      snapshot: buildNeutralCtaSnapshot({
        fitScore: scoredOffers[0]?.score ?? scoredCategories[0]?.score ?? 0,
        fitReason:
          params.offerMode === 'none'
            ? 'Wyłączono karty ofertowe w ustawieniach skryptu.'
            : 'Wybrano neutralne CTA bez karty afiliacyjnej.',
        sourceVersion,
        source: 'manual',
        updatedAt: catalogUpdatedAt,
        expiresAt: catalogExpiresAt,
        isStale: catalogIsStale,
      }),
      candidates: offerCandidates,
    };
  }

  // Explicit locked offer from Reżyserka or user selection
  if (params.lockedOfferId && params.ctaModeOverride !== 'category_or_calculator_card') {
    const locked = activeOffers.find((o) => o.id === params.lockedOfferId);
    if (locked && locked.confirmedMetrics && Boolean(locked.canonicalUrl) && !catalogIsStale) {
      const valueText = extractPrimaryMetricValue(locked);
      const matchScore =
        scoredOffers.find((s) => s.offer.id === locked.id)?.score ?? PRODUCT_CARD_THRESHOLD;
      const { sanitized } = validateEndCardReadability({
        id: buildSnapshotId(['product', locked.id, sourceVersion, title]),
        ctaMode: 'product_card',
        offerId: locked.id,
        categoryId: locked.category,
        fitScore: matchScore,
        thresholdApplied: PRODUCT_CARD_THRESHOLD,
        fitReason: `Wybrano ręcznie ofertę: ${locked.title}.`,
        canonicalUrl: locked.canonicalUrl,
        ...(locked.internalTrackingUrl ? { internalTrackingUrl: locked.internalTrackingUrl } : {}),
        ...(locked.logoUrl ? { logoUrl: locked.logoUrl } : {}),
        displayLabel: locked.title,
        displayBenefit: locked.keyBenefit,
        displayValue: valueText,
        displayCta: 'Sprawdź aktualne warunki — link w opisie',
        preFinalBarLabel: locked.title,
        preFinalBarValue: valueText,
        sourceVersion,
        source: 'manual',
        snapshotCreatedAt: nowIso,
        updatedAt: locked.updatedAt,
        expiresAt: locked.expiresAt,
        isStale: catalogIsStale,
      });
      return { snapshot: sanitized, candidates: offerCandidates };
    }
  }

  // Explicit locked category / calculator from Reżyserka
  if (params.lockedCategoryId) {
    const lockedSpec =
      CATEGORY_OR_CALCULATOR_REGISTRY.find(
        (s) => s.id === params.lockedCategoryId || s.offerCategory === params.lockedCategoryId,
      ) ?? scoredCategories[0]?.spec;
    if (lockedSpec) {
      const matchedScore =
        scoredCategories.find((s) => s.spec.id === lockedSpec.id)?.score ??
        CATEGORY_CARD_THRESHOLD;
      const { sanitized } = validateEndCardReadability({
        id: buildSnapshotId(['cat', lockedSpec.id, sourceVersion, title]),
        ctaMode: 'category_or_calculator_card',
        categoryId: lockedSpec.offerCategory,
        ...(lockedSpec.kind === 'calculator' ? { calculatorId: lockedSpec.id } : {}),
        fitScore: matchedScore,
        thresholdApplied: CATEGORY_CARD_THRESHOLD,
        fitReason: `Wybrano kategorię / kalkulator: ${lockedSpec.displayLabel}.`,
        canonicalUrl: `${baseUrl}${lockedSpec.landingPath}`,
        displayLabel: lockedSpec.displayLabel,
        displayBenefit: lockedSpec.displayBenefit,
        displayValue: lockedSpec.displayValue,
        displayCta: lockedSpec.displayCta,
        preFinalBarLabel: lockedSpec.preFinalBarLabel,
        preFinalBarValue: lockedSpec.preFinalBarValue,
        sourceVersion,
        source: 'manual',
        snapshotCreatedAt: nowIso,
        updatedAt: catalogUpdatedAt,
        expiresAt: catalogExpiresAt,
        isStale: catalogIsStale,
      });
      return { snapshot: sanitized, candidates: offerCandidates };
    }
  }

  // If user forced category_or_calculator_card mode without locked ID
  if (params.ctaModeOverride === 'category_or_calculator_card') {
    const topCat = scoredCategories[0];
    if (topCat) {
      const { sanitized } = validateEndCardReadability({
        id: buildSnapshotId(['cat', topCat.spec.id, sourceVersion, title]),
        ctaMode: 'category_or_calculator_card',
        categoryId: topCat.spec.offerCategory,
        ...(topCat.spec.kind === 'calculator' ? { calculatorId: topCat.spec.id } : {}),
        fitScore: Math.max(topCat.score, CATEGORY_CARD_THRESHOLD),
        thresholdApplied: CATEGORY_CARD_THRESHOLD,
        fitReason: 'Przełączono ręcznie na kartę kategorii lub kalkulatora.',
        canonicalUrl: `${baseUrl}${topCat.spec.landingPath}`,
        displayLabel: topCat.spec.displayLabel,
        displayBenefit: topCat.spec.displayBenefit,
        displayValue: topCat.spec.displayValue,
        displayCta: topCat.spec.displayCta,
        preFinalBarLabel: topCat.spec.preFinalBarLabel,
        preFinalBarValue: topCat.spec.preFinalBarValue,
        sourceVersion,
        source: 'manual',
        snapshotCreatedAt: nowIso,
        updatedAt: catalogUpdatedAt,
        expiresAt: catalogExpiresAt,
        isStale: catalogIsStale,
      });
      return { snapshot: sanitized, candidates: offerCandidates };
    }
  }

  // Step 1: Indirect macro/ZUS/PIT/tax/inflation/rates check
  const indirectCheck = isIndirectMacroOrRegulatoryTopic(title, summary);
  if (indirectCheck.isIndirect && indirectCheck.preferredCalculatorOrCategoryId && params.ctaModeOverride !== 'product_card') {
    const spec =
      CATEGORY_OR_CALCULATOR_REGISTRY.find((s) => s.id === indirectCheck.preferredCalculatorOrCategoryId) ??
      scoredCategories[0]?.spec;
    if (spec) {
      const computedScore = Math.max(
        scoreCategoryOrCalculator(spec, title, summary, params.articleCategory),
        58,
      );
      const { sanitized } = validateEndCardReadability({
        id: buildSnapshotId(['cat', spec.id, sourceVersion, title]),
        ctaMode: 'category_or_calculator_card',
        categoryId: spec.offerCategory,
        ...(spec.kind === 'calculator' ? { calculatorId: spec.id } : {}),
        fitScore: computedScore,
        thresholdApplied: CATEGORY_CARD_THRESHOLD,
        fitReason: indirectCheck.reasonHint || 'Temat pośredni — rekomendowany kalkulator lub kategoria.',
        canonicalUrl: `${baseUrl}${spec.landingPath}`,
        displayLabel: spec.displayLabel,
        displayBenefit: spec.displayBenefit,
        displayValue: spec.displayValue,
        displayCta: spec.displayCta,
        preFinalBarLabel: spec.preFinalBarLabel,
        preFinalBarValue: spec.preFinalBarValue,
        sourceVersion,
        source: params.catalog?.comparatorAvailable ? 'comparator' : 'registry',
        snapshotCreatedAt: nowIso,
        updatedAt: catalogUpdatedAt,
        expiresAt: catalogExpiresAt,
        isStale: catalogIsStale,
      });
      return { snapshot: sanitized, candidates: offerCandidates };
    }
  }

  // Step 2: Check concrete product_card eligibility (all 5 criteria)
  const bestConfirmedProduct = scoredOffers.find(
    (entry) =>
      entry.offer.enabled &&
      entry.offer.confirmedMetrics &&
      Boolean(entry.offer.canonicalUrl) &&
      (entry.directProductMatch || params.ctaModeOverride === 'product_card') &&
      entry.score >= (params.ctaModeOverride === 'product_card' ? CATEGORY_CARD_THRESHOLD : PRODUCT_CARD_THRESHOLD),
  );

  if (bestConfirmedProduct && !catalogIsStale) {
    const { offer, score } = bestConfirmedProduct;
    const valueText = extractPrimaryMetricValue(offer);
    const { sanitized } = validateEndCardReadability({
      id: buildSnapshotId(['product', offer.id, sourceVersion, title]),
      ctaMode: 'product_card',
      offerId: offer.id,
      categoryId: offer.category,
      fitScore: score,
      thresholdApplied: PRODUCT_CARD_THRESHOLD,
      fitReason: `Bezpośrednie dopasowanie do aktywnej oferty z katalogu (${offer.categoryLabel}).`,
      canonicalUrl: offer.canonicalUrl,
      ...(offer.internalTrackingUrl ? { internalTrackingUrl: offer.internalTrackingUrl } : {}),
      ...(offer.logoUrl ? { logoUrl: offer.logoUrl } : {}),
      displayLabel: offer.title,
      displayBenefit: offer.keyBenefit,
      displayValue: valueText,
      displayCta: 'Sprawdź aktualne warunki — link w opisie',
      preFinalBarLabel: offer.title,
      preFinalBarValue: valueText,
      sourceVersion,
      source: offer.internalTrackingUrl ? 'comparator+feed' : offer.source === 'custom' ? 'manual' : 'comparator',
      snapshotCreatedAt: nowIso,
      updatedAt: offer.updatedAt,
      expiresAt: offer.expiresAt,
      isStale: false,
    });
    return { snapshot: sanitized, candidates: offerCandidates };
  }

  // Step 3: Category / calculator fallback when score >= CATEGORY_CARD_THRESHOLD
  const bestCategory = scoredCategories[0];
  if (bestCategory && bestCategory.score >= CATEGORY_CARD_THRESHOLD) {
    const spec = bestCategory.spec;
    const reason =
      scoredOffers[0]?.score >= PRODUCT_CARD_THRESHOLD && !scoredOffers[0]?.offer.confirmedMetrics
        ? `Brak potwierdzonych parametrów pojedynczej oferty w porównywarce — wybrano kategorię ${spec.categoryLabel}.`
        : `Dopasowanie tematyczne do kategorii ${spec.categoryLabel} (bez narzucania jednego banku).`;
    const { sanitized } = validateEndCardReadability({
      id: buildSnapshotId(['cat', spec.id, sourceVersion, title]),
      ctaMode: 'category_or_calculator_card',
      categoryId: spec.offerCategory,
      ...(spec.kind === 'calculator' ? { calculatorId: spec.id } : {}),
      fitScore: bestCategory.score,
      thresholdApplied: CATEGORY_CARD_THRESHOLD,
      fitReason: reason,
      canonicalUrl: `${baseUrl}${spec.landingPath}`,
      displayLabel: spec.displayLabel,
      displayBenefit: spec.displayBenefit,
      displayValue: spec.displayValue,
      displayCta: spec.displayCta,
      preFinalBarLabel: spec.preFinalBarLabel,
      preFinalBarValue: spec.preFinalBarValue,
      sourceVersion,
      source: params.catalog?.comparatorAvailable ? 'comparator' : 'registry',
      snapshotCreatedAt: nowIso,
      updatedAt: catalogUpdatedAt,
      expiresAt: catalogExpiresAt,
      isStale: catalogIsStale,
    });
    return { snapshot: sanitized, candidates: offerCandidates };
  }

  // Step 4: Weak fit or unconfirmed/unrelated topic -> neutral_cta
  return {
    snapshot: buildNeutralCtaSnapshot({
      fitScore: Math.max(scoredOffers[0]?.score ?? 0, bestCategory?.score ?? 0),
      fitReason: catalogIsStale
        ? 'Dane ofertowe wymagają odświeżenia — zastosowano neutralne CTA.'
        : 'Temat informacyjny bez mocnego powiązania z produktem lub kalkulatorem — zastosowano neutralne CTA.',
      sourceVersion,
      source: 'fallback',
      updatedAt: catalogUpdatedAt,
      expiresAt: catalogExpiresAt,
      isStale: catalogIsStale,
    }),
    candidates: offerCandidates,
  };
}

export async function resolveOfferDecisionSnapshot(params: {
  articleTitle: string;
  articleSummary?: string;
  articleCategory?: string;
  offerMode?: OfferIntegrationMode;
  ctaModeOverride?: CtaDecisionMode;
  lockedOfferId?: string;
  lockedCategoryId?: string;
  forceRefreshCatalog?: boolean;
}): Promise<{
  snapshot: OfferDecisionSnapshot;
  candidates: OfferSnapshotCandidate[];
  catalog: UnifiedOfferCatalog;
}> {
  const catalog = await getUnifiedOfferCatalog(Boolean(params.forceRefreshCatalog));
  const resolved = resolveOfferDecisionSyncFromCatalog({
    catalog,
    articleTitle: params.articleTitle,
    articleSummary: params.articleSummary,
    articleCategory: params.articleCategory,
    offerMode: params.offerMode,
    ctaModeOverride: params.ctaModeOverride,
    lockedOfferId: params.lockedOfferId,
    lockedCategoryId: params.lockedCategoryId,
  });
  return {
    ...resolved,
    catalog,
  };
}

export function computeVariant3Timings(
  estimatedSpokenSec: number,
  ctaMode: CtaDecisionMode = 'category_or_calculator_card',
): EndCardTimingSpec {
  const clampedSpoken = Math.min(25.2, Math.max(13.5, estimatedSpokenSec));

  let bandLabel: EndCardTimingSpec['bandLabel'] = '20-24s';
  let desiredPreFinal = 2.0;
  let desiredEndCard = 3.2;

  if (clampedSpoken + 2.8 <= 19.2) {
    bandLabel = '17-19s';
    desiredPreFinal = 1.75;
    desiredEndCard = 2.75;
  } else if (clampedSpoken + 3.5 <= 24.2) {
    bandLabel = '20-24s';
    desiredPreFinal = 2.0;
    desiredEndCard = 3.4;
  } else {
    bandLabel = '25-28s';
    desiredPreFinal = 2.5;
    desiredEndCard = 4.2;
  }

  if (ctaMode === 'neutral_cta') {
    desiredPreFinal = Math.min(desiredPreFinal, 1.75);
    desiredEndCard = Math.max(2.5, Math.min(desiredEndCard, 3.0));
  }

  // Keep final video strictly within 17.0s .. 27.9s
  const maxAllowedEndCard = Math.max(2.0, Math.min(5.0, 27.6 - clampedSpoken));
  const endCardDurationSec = Number(
    Math.min(desiredEndCard, maxAllowedEndCard).toFixed(2),
  );
  const preFinalBarDurationSec = Number(
    Math.min(desiredPreFinal, Math.max(1.5, clampedSpoken * 0.25)).toFixed(2),
  );
  const targetTotalSec = Number(
    Math.max(17.0, Math.min(28.0, clampedSpoken + endCardDurationSec)).toFixed(2),
  );

  return {
    bandLabel,
    preFinalBarDurationSec,
    endCardDurationSec,
    targetTotalSec,
  };
}
