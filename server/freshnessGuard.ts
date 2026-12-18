import {
  type CtaDecisionMode,
  type FreshnessCheckResult,
  type OfferFreshnessStatus,
  type StructuredOfferSnapshot,
  type UnifiedOfferRecord,
} from '../src/types.ts';

export interface FreshnessHttpResponse {
  ok: boolean;
  status: number;
  url?: string;
  bodyText?: string;
}

export type FreshnessFetchFn = (
  url: string,
  init: { method: 'HEAD' | 'GET'; signal: AbortSignal },
) => Promise<FreshnessHttpResponse>;

export interface FreshnessGuardOptions {
  nowMs?: number;
  maxRetrievedAgeMs?: number;
  skipRemoteHttpCheck?: boolean;
  cacheTtlMs?: number;
  bypassCache?: boolean;
  fetchFn?: FreshnessFetchFn;
  hasCalculatorFallback?: boolean;
}

const DEFAULT_MAX_RETRIEVED_AGE_MS = 24 * 60 * 60 * 1000;
const DEFAULT_HTTP_CACHE_TTL_MS = 10 * 60 * 1000;

interface CachedHttpCheck {
  checkedAtMs: number;
  status: OfferFreshnessStatus;
  httpStatus?: number;
  reason: string;
}

const urlFreshnessCache = new Map<string, CachedHttpCheck>();

export function clearFreshnessGuardCache(): void {
  urlFreshnessCache.clear();
}

const ENDED_PROMOTION_PATTERNS: ReadonlyArray<RegExp> = [
  /\boferta\s+(?:zakończona|wygasła|nieaktualna|archiwalna)\b/i,
  /\bpromocja\s+(?:zakończona|wygasła|nieaktualna)\b/i,
  /\bkampania\s+zakończona\b/i,
  /\bstrona\s+nie\s+istnieje\b/i,
];

function extractExplicitValidUntil(record: UnifiedOfferRecord): string | null {
  if (record.validUntil && Number.isFinite(Date.parse(record.validUntil))) {
    return new Date(Date.parse(record.validUntil)).toISOString();
  }
  const texts = [record.title, record.keyBenefit, ...(record.highlights || [])].join(' ');
  const dmyMatch = texts.match(/\b(?:do|ważn[ae]\s+do|obowiązuje\s+do)\s+(\d{1,2})[./](\d{1,2})[./](20\d{2})\b/i);
  if (dmyMatch) {
    const day = dmyMatch[1].padStart(2, '0');
    const month = dmyMatch[2].padStart(2, '0');
    const year = dmyMatch[3];
    const iso = `${year}-${month}-${day}T23:59:59.000Z`;
    if (Number.isFinite(Date.parse(iso))) return iso;
  }

  const isoMatch = texts.match(/\b(?:do|ważn[ae]\s+do)\s+(20\d{2}-\d{2}-\d{2})\b/i);
  if (isoMatch) {
    const iso = `${isoMatch[1]}T23:59:59.000Z`;
    if (Number.isFinite(Date.parse(iso))) return iso;
  }

  return null;
}

function classifyHighlights(record: UnifiedOfferRecord): {
  conditions: string[];
  fees: string[];
  exclusions: string[];
  value: number | null;
  unit: string;
} {
  const conditions: string[] = [...(record.conditions || [])];
  const fees: string[] = [...(record.fees || [])];
  const exclusions: string[] = [...(record.exclusions || [])];

  const allSentences = [record.keyBenefit, ...(record.highlights || [])]
    .map((s) => String(s || '').trim())
    .filter(Boolean);

  for (const line of allSentences) {
    const lower = line.toLowerCase();
    if (/opłat|prowizj|koszt|0\s*zł\s+za\s+prowadzenie|darmow/i.test(lower)) {
      fees.push(line);
    } else if (/nowy(?:ch)?\s+klient|tylko\s+dla|limit|maksymaln|nie\s+łączy|wyłącz/i.test(lower)) {
      exclusions.push(line);
    } else {
      conditions.push(line);
    }
  }

  let value: number | null = null;
  let unit = '';

  if (typeof record.rrsoPercent === 'number' && Number.isFinite(record.rrsoPercent)) {
    value = record.rrsoPercent;
    unit = 'RRSO';
  } else if (typeof record.bonusPln === 'number' && Number.isFinite(record.bonusPln)) {
    value = record.bonusPln;
    unit = 'zł';
  } else {
    const joined = `${record.title} ${record.keyBenefit} ${(record.highlights || []).join(' ')}`;
    const pctMatch = joined.match(/(\d+(?:[.,]\d+)?)\s*%/);
    const plnMatch = joined.match(/(\d[\d\s\u00A0]*)\s*zł/i);
    if (pctMatch) {
      const parsed = Number(pctMatch[1].replace(',', '.'));
      if (Number.isFinite(parsed)) {
        value = parsed;
        unit = /\brrso\b/i.test(joined) ? 'RRSO' : '%';
      }
    } else if (plnMatch) {
      const parsed = Number(plnMatch[1].replace(/[\s\u00A0]/g, ''));
      if (Number.isFinite(parsed)) {
        value = parsed;
        unit = 'zł';
      }
    }
  }

  return {
    conditions: Array.from(new Set(conditions)).slice(0, 6),
    fees: Array.from(new Set(fees)).slice(0, 4),
    exclusions: Array.from(new Set(exclusions)).slice(0, 4),
    value,
    unit,
  };
}

function isValidHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function toStructuredOfferSnapshot(
  record: UnifiedOfferRecord,
  nowMs: number = Date.now(),
): StructuredOfferSnapshot {
  const checkedAt = new Date(nowMs).toISOString();
  const provider =
    String(record.providerName || '').trim() ||
    String(record.title.split(/\s+[-–:]\s+/)[0] || '').trim();
  const validUntil = extractExplicitValidUntil(record);
  const extracted = classifyHighlights(record);

  const missing: string[] = [];
  if (!provider) missing.push('provider');
  if (record.matchResolutionStatus === 'unresolved_provider_or_conditions') {
    missing.push('resolved_provider_match');
  }
  if (!isValidHttpUrl(record.canonicalUrl)) {
    missing.push('valid_source_url');
  }
  if (
    extracted.conditions.length === 0 &&
    extracted.fees.length === 0 &&
    extracted.exclusions.length === 0
  ) {
    missing.push('conditions_or_fees_or_exclusions');
  }
  if (extracted.value !== null && !extracted.unit) {
    missing.push('unit');
  }

  const validUntilMs = validUntil ? Date.parse(validUntil) : Number.NaN;
  const isDateExpired = Number.isFinite(validUntilMs) && validUntilMs <= nowMs;
  const isDisabled = record.enabled === false;
  const freshnessStatus: OfferFreshnessStatus =
    isDateExpired || isDisabled ? 'expired' : 'fresh';

  return {
    offer_id: record.id,
    provider,
    provider_id: record.providerId,
    product_type: record.category,
    value: extracted.value,
    unit: extracted.unit,
    conditions: extracted.conditions,
    fees: extracted.fees,
    exclusions: extracted.exclusions,
    source_url: record.canonicalUrl,
    internal_tracking_url: record.internalTrackingUrl,
    retrieved_at: record.updatedAt || checkedAt,
    valid_until: validUntil,
    freshness_status: freshnessStatus,
    freshness_checked_at: checkedAt,
    completeness_ok: missing.length === 0 && record.confirmedMetrics !== false,
    completeness_missing: missing,
    match_resolution_status: record.matchResolutionStatus,
    source_version: record.sourceVersion,
  };
}

export function buildNoOfferFallbackMode(hasCalculatorFallback: boolean = true): CtaDecisionMode {
  return hasCalculatorFallback ? 'category_or_calculator_card' : 'neutral_cta';
}

async function defaultFetchFn(
  url: string,
  init: { method: 'HEAD' | 'GET'; signal: AbortSignal },
): Promise<FreshnessHttpResponse> {
  const response = await fetch(url, {
    method: init.method,
    redirect: 'follow',
    signal: init.signal,
    headers: {
      'user-agent': 'RaportFinansowy24-FreshnessGuard/1.0',
      accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
    },
  });

  let bodyText: string | undefined;
  if (init.method === 'GET') {
    const raw = await response.text();
    bodyText = raw.slice(0, 12_000);
  }

  return {
    ok: response.ok,
    status: response.status,
    url: response.url,
    bodyText,
  };
}

async function probeRemoteSourceUrl(
  url: string,
  fetchFn: FreshnessFetchFn,
): Promise<{ status: OfferFreshnessStatus; httpStatus?: number; reason: string }> {
  const runProbe = async (method: 'HEAD' | 'GET'): Promise<FreshnessHttpResponse> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      return await fetchFn(url, { method, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    let resp = await runProbe('HEAD');
    if (resp.status === 405 || resp.status === 403) {
      resp = await runProbe('GET');
    }

    if (resp.status === 404 || resp.status === 410) {
      return {
        status: 'source_unavailable',
        httpStatus: resp.status,
        reason: `Źródło oferty zwróciło HTTP ${resp.status} (strona nie istnieje lub została usunięta).`,
      };
    }

    if (resp.status >= 500 || resp.status === 429 || resp.status === 403) {
      // One brief retry for transient errors/rate limits
      const retry = await runProbe('GET');
      if (retry.status >= 200 && retry.status < 400) {
        if (retry.bodyText && ENDED_PROMOTION_PATTERNS.some((p) => p.test(retry.bodyText!))) {
          return {
            status: 'expired',
            httpStatus: retry.status,
            reason: 'Strona źródłowa zawiera komunikat o zakończeniu lub wygaśnięciu promocji.',
          };
        }
        return {
          status: 'fresh',
          httpStatus: retry.status,
          reason: `Źródło odpowiedziało HTTP ${retry.status} po ponownej próbie.`,
        };
      }
      return {
        status: 'unverified_network',
        httpStatus: retry.status,
        reason: `Chwilowy problem z weryfikacją źródła (HTTP ${retry.status}).`,
      };
    }

    if (resp.status >= 200 && resp.status < 400) {
      if (resp.bodyText && ENDED_PROMOTION_PATTERNS.some((p) => p.test(resp.bodyText!))) {
        return {
          status: 'expired',
          httpStatus: resp.status,
          reason: 'Strona źródłowa zawiera komunikat o zakończeniu lub wygaśnięciu promocji.',
        };
      }
      return {
        status: 'fresh',
        httpStatus: resp.status,
        reason: `Źródło aktywne (HTTP ${resp.status}).`,
      };
    }

    return {
      status: 'unverified_network',
      httpStatus: resp.status,
      reason: `Niejednoznaczny kod odpowiedzi HTTP ${resp.status}.`,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      status: 'unverified_network',
      reason: `Błąd sieci lub timeout podczas sprawdzania źródła oferty: ${message}`,
    };
  }
}

export async function checkStructuredOfferFreshness(
  snapshot: StructuredOfferSnapshot,
  options: FreshnessGuardOptions = {},
): Promise<FreshnessCheckResult> {
  const nowMs = options.nowMs ?? Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const fallbackMode = buildNoOfferFallbackMode(options.hasCalculatorFallback ?? true);

  if (snapshot.freshness_status === 'expired') {
    return {
      offer_id: snapshot.offer_id,
      status: 'expired',
      checked_at: checkedAt,
      reason: 'Oferta została oznaczona jako wygasła lub wyłączona w katalogu.',
      changed_against_snapshot: false,
      changed_fields: [],
      fresh_snapshot: { ...snapshot, freshness_status: 'expired', freshness_checked_at: checkedAt },
      fallback_cta_mode: fallbackMode,
    };
  }

  if (snapshot.valid_until) {
    const validUntilMs = Date.parse(snapshot.valid_until);
    if (!Number.isFinite(validUntilMs) || validUntilMs <= nowMs) {
      return {
        offer_id: snapshot.offer_id,
        status: 'expired',
        checked_at: checkedAt,
        reason: `Termin ważności oferty upłynął (${snapshot.valid_until}).`,
        changed_against_snapshot: false,
        changed_fields: [],
        fresh_snapshot: {
          ...snapshot,
          freshness_status: 'expired',
          freshness_checked_at: checkedAt,
        },
        fallback_cta_mode: fallbackMode,
      };
    }
  }

  if (!isValidHttpUrl(snapshot.source_url)) {
    return {
      offer_id: snapshot.offer_id,
      status: 'source_unavailable',
      checked_at: checkedAt,
      reason: 'Brak prawidłowego URL źródłowego oferty.',
      changed_against_snapshot: false,
      changed_fields: [],
      fresh_snapshot: {
        ...snapshot,
        freshness_status: 'source_unavailable',
        freshness_checked_at: checkedAt,
      },
      fallback_cta_mode: fallbackMode,
    };
  }

  const maxAgeMs = options.maxRetrievedAgeMs ?? DEFAULT_MAX_RETRIEVED_AGE_MS;
  const retrievedMs = Date.parse(snapshot.retrieved_at);
  const isRetrievedStale = !Number.isFinite(retrievedMs) || nowMs - retrievedMs > maxAgeMs;

  if (options.skipRemoteHttpCheck) {
    const status: OfferFreshnessStatus = isRetrievedStale ? 'unverified_network' : 'fresh';
    const reason = isRetrievedStale
      ? 'Dane oferty przekroczyły maksymalny wiek bez ponownej weryfikacji sieciowej.'
      : 'Dane oferty mieszczą się w oknie świeżości katalogu.';
    return {
      offer_id: snapshot.offer_id,
      status,
      checked_at: checkedAt,
      reason,
      changed_against_snapshot: false,
      changed_fields: [],
      fresh_snapshot: { ...snapshot, freshness_status: status, freshness_checked_at: checkedAt },
      fallback_cta_mode: fallbackMode,
    };
  }

  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_HTTP_CACHE_TTL_MS;
  const cached = !options.bypassCache ? urlFreshnessCache.get(snapshot.source_url) : undefined;
  if (cached && nowMs - cached.checkedAtMs <= cacheTtlMs) {
    return {
      offer_id: snapshot.offer_id,
      status: cached.status,
      checked_at: checkedAt,
      http_status: cached.httpStatus,
      reason: cached.reason,
      changed_against_snapshot: false,
      changed_fields: [],
      fresh_snapshot: {
        ...snapshot,
        freshness_status: cached.status,
        freshness_checked_at: checkedAt,
      },
      fallback_cta_mode: fallbackMode,
    };
  }

  const probe = await probeRemoteSourceUrl(snapshot.source_url, options.fetchFn || defaultFetchFn);
  urlFreshnessCache.set(snapshot.source_url, {
    checkedAtMs: nowMs,
    status: probe.status,
    httpStatus: probe.httpStatus,
    reason: probe.reason,
  });

  // If remote network probe could not confirm and retrieved_at is stale, keep unverified_network
  const finalStatus: OfferFreshnessStatus =
    probe.status === 'fresh' && isRetrievedStale ? 'fresh' : probe.status;

  return {
    offer_id: snapshot.offer_id,
    status: finalStatus,
    checked_at: checkedAt,
    http_status: probe.httpStatus,
    reason: probe.reason,
    changed_against_snapshot: false,
    changed_fields: [],
    fresh_snapshot: {
      ...snapshot,
      freshness_status: finalStatus,
      freshness_checked_at: checkedAt,
    },
    fallback_cta_mode: fallbackMode,
  };
}

function diffOfferSnapshots(
  frozen: StructuredOfferSnapshot,
  latest: StructuredOfferSnapshot,
): string[] {
  const changed: string[] = [];
  if (frozen.provider !== latest.provider) changed.push('provider');
  if (frozen.value !== latest.value || frozen.unit !== latest.unit) changed.push('value_or_unit');
  if (frozen.source_url !== latest.source_url) changed.push('source_url');
  if (frozen.valid_until !== latest.valid_until) changed.push('valid_until');
  if (JSON.stringify(frozen.conditions) !== JSON.stringify(latest.conditions)) {
    changed.push('conditions');
  }
  if (JSON.stringify(frozen.fees) !== JSON.stringify(latest.fees)) {
    changed.push('fees');
  }
  if (JSON.stringify(frozen.exclusions) !== JSON.stringify(latest.exclusions)) {
    changed.push('exclusions');
  }
  return changed;
}

/**
 * Re-validates a frozen offer snapshot before approval / TTS / video assembly (Spec Section 7 & test #20).
 */
export async function revalidateOfferBeforeApproval(
  frozenSnapshot: StructuredOfferSnapshot,
  latestCatalogRecord: UnifiedOfferRecord | null,
  options: FreshnessGuardOptions = {},
): Promise<FreshnessCheckResult> {
  const nowMs = options.nowMs ?? Date.now();
  const checkedAt = new Date(nowMs).toISOString();
  const fallbackMode = buildNoOfferFallbackMode(options.hasCalculatorFallback ?? true);

  if (!latestCatalogRecord) {
    return {
      offer_id: frozenSnapshot.offer_id,
      status: 'source_unavailable',
      checked_at: checkedAt,
      reason: 'Oferta zniknęła z aktualnego katalogu przed akceptacją materiału.',
      changed_against_snapshot: true,
      changed_fields: ['catalog_presence'],
      fresh_snapshot: null,
      fallback_cta_mode: fallbackMode,
    };
  }

  const latestSnapshot = toStructuredOfferSnapshot(latestCatalogRecord, nowMs);
  const changedFields = diffOfferSnapshots(frozenSnapshot, latestSnapshot);
  const freshness = await checkStructuredOfferFreshness(latestSnapshot, {
    ...options,
    nowMs,
  });

  const changedAgainstSnapshot = changedFields.length > 0;
  let reason = freshness.reason;
  if (changedAgainstSnapshot) {
    reason = `Parametry oferty zmieniły się od momentu wygenerowania skryptu (${changedFields.join(', ')}). ${freshness.reason}`;
  }

  return {
    offer_id: frozenSnapshot.offer_id,
    status: freshness.status,
    checked_at: checkedAt,
    http_status: freshness.http_status,
    reason,
    changed_against_snapshot: changedAgainstSnapshot,
    changed_fields: changedFields,
    fresh_snapshot: freshness.fresh_snapshot ?? latestSnapshot,
    fallback_cta_mode: fallbackMode,
  };
}
