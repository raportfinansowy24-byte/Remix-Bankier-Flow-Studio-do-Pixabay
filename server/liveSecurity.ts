import type { IncomingMessage } from 'node:http';
import {
  type ClaimValidationReport,
  type CtaDecisionMode,
  type FinancialCalculation,
  type GeneratedScript,
  type NewsFactItem,
  type OfferDecisionSnapshot,
  type OfferRelevanceAssessment,
  type StockSceneClip,
  type StructuredOfferSnapshot,
} from '../src/types.ts';
import {
  AFFILIATE_CAPTION_DISCLOSURE_NOTICE,
  getUnifiedOfferCatalog,
  type UnifiedOfferCatalog,
} from './offerDecision.ts';
import {
  checkStructuredOfferFreshness,
  type FreshnessGuardOptions,
  revalidateOfferBeforeApproval,
  toStructuredOfferSnapshot,
} from './freshnessGuard.ts';
import {
  fetchTrustedPipelineRunForLive,
  hasTrustedServerSupabaseConfig,
  type SupabasePipelineRunRow,
} from './supabase.ts';
import { reproduceCalculation } from '../src/utils/financialCalculatorMath.ts';
import { validateEditorialCommercialClaims } from '../src/utils/claimValidator.ts';

export interface LiveWsAvailability {
  enabled: false;
  statusCode: 503;
  code: 'LIVE_DISABLED' | 'LIVE_AUTH_NOT_IMPLEMENTED';
  reason: string;
}

export interface TrustedLiveContext {
  runId: string;
  title: string;
  articleUrl?: string;
  schemaVersion: NonNullable<GeneratedScript['schemaVersion']>;
  ctaMode: CtaDecisionMode;
  newsFacts: NewsFactItem[];
  structuredOffer: StructuredOfferSnapshot | null;
  offerRelevance?: OfferRelevanceAssessment;
  offerDecisionSnapshot?: OfferDecisionSnapshot;
  calculation: FinancialCalculation | null;
  claimValidation: ClaimValidationReport;
  clips: StockSceneClip[];
  socialMeta?: GeneratedScript['socialMeta'];
}

export type TrustedLiveContextResult =
  | { ok: true; context: TrustedLiveContext }
  | {
      ok: false;
      code:
        | 'TRUSTED_CONTEXT_UNAVAILABLE'
        | 'TRUSTED_CONTEXT_FORBIDDEN'
        | 'TRUSTED_CONTEXT_INVALID'
        | 'TRUSTED_CONTEXT_STALE_OR_INVALID'
        | 'TRUSTED_CONTEXT_CLAIMS_BLOCKED';
      error: string;
    };

export type FetchTrustedRunFn = typeof fetchTrustedPipelineRunForLive;

export function isLiveWsFlagEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ENABLE_LIVE_WS?.trim().toLowerCase() === 'true';
}

/**
 * `/live` stays strictly disabled fail-closed (HTTP 503) even if `ENABLE_LIVE_WS=true`
 * because the application currently has:
 * 1. no server-verified operator authentication session (Firebase Auth in `src/utils/auth.ts`
 *    only acquires a browser-memory Google Drive token and is never verified by Express),
 * 2. no per-operator ownership/ACL check in Supabase `short_pipeline_runs`,
 * 3. no non-URL browser WebSocket credential transport (`HttpOnly; SameSite` session cookie
 *    or single-use ticket via `Sec-WebSocket-Protocol`; tokens MUST NEVER be placed in URL query strings).
 */
export function getLiveWsAvailability(options?: {
  env?: NodeJS.ProcessEnv;
  supabaseConfigured?: boolean;
  operatorAuthImplemented?: boolean;
}): LiveWsAvailability {
  const env = options?.env ?? process.env;
  const supabaseReady = options?.supabaseConfigured ?? hasTrustedServerSupabaseConfig;
  const operatorAuthImplemented = options?.operatorAuthImplemented ?? false;

  if (!isLiveWsFlagEnabled(env)) {
    return {
      enabled: false,
      statusCode: 503,
      code: 'LIVE_DISABLED',
      reason:
        'Asystent Live WebSocket (/live) jest wyłączony (ENABLE_LIVE_WS != true) do czasu wdrożenia uwierzytelniania operatora i autoryzacji przebiegów w Supabase.',
    };
  }

  if (!operatorAuthImplemented || !supabaseReady) {
    return {
      enabled: false,
      statusCode: 503,
      code: 'LIVE_AUTH_NOT_IMPLEMENTED',
      reason: !supabaseReady
        ? 'Asystent Live WebSocket (/live) pozostaje zablokowany fail-closed: brak serwerowej konfiguracji Supabase dla zaufanego kontekstu.'
        : 'Asystent Live WebSocket (/live) pozostaje zablokowany fail-closed: brak wdrożonego uwierzytelniania operatora (sesja HttpOnly/IdP), kontroli uprawnień do rekordu w Supabase oraz bezpiecznego przekazania biletu poza URL.',
    };
  }

  return {
    enabled: false,
    statusCode: 503,
    code: 'LIVE_AUTH_NOT_IMPLEMENTED',
    reason: 'Asystent Live WebSocket (/live) pozostaje wyłączony fail-closed.',
  };
}

export function authorizeLiveWsUpgrade(
  req: Pick<IncomingMessage, 'url' | 'headers'>,
  options?: {
    env?: NodeJS.ProcessEnv;
    supabaseConfigured?: boolean;
    operatorAuthImplemented?: boolean;
  },
): { ok: false; statusCode: 503; code: LiveWsAvailability['code']; error: string } {
  // Never read or accept auth tokens from URL query parameters (?token=...).
  void req;
  const availability = getLiveWsAvailability(options);
  return {
    ok: false,
    statusCode: 503,
    code: availability.code,
    error: availability.reason,
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function extractTrustedPartsFromRunRow(row: SupabasePipelineRunRow): {
  planRecord: Record<string, unknown> | null;
  qualityGate: Record<string, unknown> | null;
  clips: StockSceneClip[];
  newsFacts: NewsFactItem[];
  structuredOffer: StructuredOfferSnapshot | null;
  offerRelevance?: OfferRelevanceAssessment;
  offerDecisionSnapshot?: OfferDecisionSnapshot;
  calculation: FinancialCalculation | null;
  socialMeta?: GeneratedScript['socialMeta'];
  schemaVersion: NonNullable<GeneratedScript['schemaVersion']>;
  ctaMode: CtaDecisionMode;
  ownerId: string | null;
} {
  const planRecord = asRecord(row.plan);
  const qualityGate = asRecord(row.quality_gate);

  const clipsRaw = Array.isArray(planRecord?.clips)
    ? planRecord.clips
    : Array.isArray(row.architecture)
    ? row.architecture
    : [];
  const clips = clipsRaw.filter(
    (c): c is StockSceneClip =>
      Boolean(c) && typeof c === 'object' && typeof (c as StockSceneClip).voiceoverPl === 'string',
  );

  const newsFactsRaw = planRecord?.newsFacts ?? qualityGate?.newsFacts;
  const newsFacts = Array.isArray(newsFactsRaw) ? (newsFactsRaw as NewsFactItem[]) : [];

  const structuredOfferRaw =
    planRecord?.structuredOffer !== undefined
      ? planRecord.structuredOffer
      : qualityGate?.structuredOffer;
  const structuredOffer =
    structuredOfferRaw && typeof structuredOfferRaw === 'object' && !Array.isArray(structuredOfferRaw)
      ? (structuredOfferRaw as StructuredOfferSnapshot)
      : null;

  const offerRelevance = (asRecord(planRecord?.offerRelevance) ??
    asRecord(qualityGate?.offerRelevance)) as unknown as OfferRelevanceAssessment | undefined;

  const offerDecisionSnapshot = (asRecord(planRecord?.offerDecisionSnapshot) ??
    asRecord(qualityGate?.offerDecisionSnapshot)) as unknown as
    | OfferDecisionSnapshot
    | undefined;

  const calcRaw =
    planRecord?.calculation !== undefined ? planRecord.calculation : qualityGate?.calculation;
  const calculation =
    calcRaw && typeof calcRaw === 'object' && !Array.isArray(calcRaw)
      ? (calcRaw as FinancialCalculation)
      : null;

  const socialMeta = (asRecord(planRecord?.socialMeta) ??
    asRecord(qualityGate?.socialMeta)) as unknown as GeneratedScript['socialMeta'] | undefined;

  const schemaVersionRaw = planRecord?.schemaVersion ?? qualityGate?.schemaVersion;
  const schemaVersion: NonNullable<GeneratedScript['schemaVersion']> =
    schemaVersionRaw === 'v2_editorial_commercial' ? 'v2_editorial_commercial' : 'v1_legacy';

  const ctaMode: CtaDecisionMode =
    offerDecisionSnapshot?.ctaMode ??
    (structuredOffer ? 'product_card' : 'category_or_calculator_card');

  const rawOwner =
    (typeof qualityGate?.ownerId === 'string' && qualityGate.ownerId.trim()) ||
    (typeof planRecord?.ownerId === 'string' && planRecord.ownerId.trim()) ||
    null;

  return {
    planRecord,
    qualityGate,
    clips,
    newsFacts,
    structuredOffer,
    offerRelevance,
    offerDecisionSnapshot,
    calculation,
    socialMeta,
    schemaVersion,
    ctaMode,
    ownerId: rawOwner,
  };
}

export async function loadAndVerifyTrustedLiveContext(params: {
  runId: string;
  authorizedOperatorId?: string;
  fetchRunFn?: FetchTrustedRunFn;
  catalog?: UnifiedOfferCatalog;
  freshnessOptions?: FreshnessGuardOptions;
  nowIso?: string;
}): Promise<TrustedLiveContextResult> {
  const requestedRunId = params.runId.trim();
  if (!requestedRunId) {
    return {
      ok: false,
      code: 'TRUSTED_CONTEXT_INVALID',
      error: 'Wymagany jest niepusty identyfikator przebiegu runId.',
    };
  }

  const fetchRun = params.fetchRunFn ?? fetchTrustedPipelineRunForLive;
  const runLookup = await fetchRun(requestedRunId);
  if (!runLookup.ok) {
    return {
      ok: false,
      code: 'TRUSTED_CONTEXT_UNAVAILABLE',
      error: `${runLookup.reason} Brak zaufanego rekordu po stronie serwera — /live działa fail-closed bez przejścia na dane z przeglądarki.`,
    };
  }

  const row = runLookup.row;
  const parts = extractTrustedPartsFromRunRow(row);

  if (params.authorizedOperatorId) {
    if (!parts.ownerId || parts.ownerId !== params.authorizedOperatorId.trim()) {
      return {
        ok: false,
        code: 'TRUSTED_CONTEXT_FORBIDDEN',
        error: 'Operator nie ma potwierdzonych uprawnień właścicielskich do żądanego przebiegu w Supabase.',
      };
    }
  }

  if (parts.clips.length < 4) {
    return {
      ok: false,
      code: 'TRUSTED_CONTEXT_INVALID',
      error: 'Zapisany rekord przebiegu w Supabase nie zawiera kompletnych scen skryptu (min. 4 sceny).',
    };
  }

  if (parts.schemaVersion !== 'v2_editorial_commercial' || parts.newsFacts.length === 0) {
    return {
      ok: false,
      code: 'TRUSTED_CONTEXT_INVALID',
      error: 'Rekord w Supabase nie zawiera kompletnego snapshotu v2 (newsFacts). Połączenie z /live zablokowane fail-closed.',
    };
  }

  // 1. Server-side re-verification of deterministic calculation
  if (parts.calculation) {
    const repro = reproduceCalculation(parts.calculation);
    if (!repro.valid) {
      return {
        ok: false,
        code: 'TRUSTED_CONTEXT_INVALID',
        error: `Kalkulacja w zaufanym rekordzie nie przeszła powtórnej weryfikacji (${repro.reason || 'niezgodny wynik'}).`,
      };
    }
  }

  // 2. Server-side re-verification of offer freshness & gating
  const isProductCard = parts.ctaMode === 'product_card' || Boolean(parts.structuredOffer);
  if (isProductCard) {
    if (parts.offerDecisionSnapshot?.isStale) {
      return {
        ok: false,
        code: 'TRUSTED_CONTEXT_STALE_OR_INVALID',
        error: 'Karta oferty w zaufanym rekordzie jest oznaczona jako nieaktualna (stale).',
      };
    }
    if (parts.offerRelevance) {
      if (parts.offerRelevance.band === 'rejected' || parts.offerRelevance.score < 60) {
        return {
          ok: false,
          code: 'TRUSTED_CONTEXT_STALE_OR_INVALID',
          error: `Oferta w rekordzie ma odrzucone lub zbyt niskie dopasowanie (${parts.offerRelevance.score}/100).`,
        };
      }
      if (parts.offerRelevance.blockingReasons.length > 0) {
        return {
          ok: false,
          code: 'TRUSTED_CONTEXT_STALE_OR_INVALID',
          error: `Oferta w rekordzie nie przeszła twardych kontroli (${parts.offerRelevance.blockingReasons.join('; ')}).`,
        };
      }
      if (
        (parts.offerRelevance.band === 'requires_confirmation' ||
          parts.offerRelevance.score < 80) &&
        !parts.offerRelevance.confirmedByUser
      ) {
        return {
          ok: false,
          code: 'TRUSTED_CONTEXT_STALE_OR_INVALID',
          error: `Oferta z przedziału 60–79 pkt (${parts.offerRelevance.score}/100) nie ma jawnego zatwierdzenia operatora.`,
        };
      }
    }

    const offerId = parts.structuredOffer?.offer_id || parts.offerDecisionSnapshot?.offerId;
    const catalog = params.catalog ?? (await getUnifiedOfferCatalog(false));
    const latestRecord = offerId ? catalog.offers.find((o) => o.id === offerId) ?? null : null;

    if (parts.structuredOffer) {
      const reval = await revalidateOfferBeforeApproval(
        parts.structuredOffer,
        latestRecord,
        params.freshnessOptions ?? {},
      );
      if (!reval.fresh_snapshot || reval.status !== 'fresh' || reval.changed_against_snapshot) {
        return {
          ok: false,
          code: 'TRUSTED_CONTEXT_STALE_OR_INVALID',
          error: `Oferta partnerska w rekordzie nie przeszła serwerowej rewalidacji świeżości (${reval.status}): ${reval.reason}`,
        };
      }
    } else if (!latestRecord || !latestRecord.enabled) {
      return {
        ok: false,
        code: 'TRUSTED_CONTEXT_STALE_OR_INVALID',
        error: `Oferta "${offerId || 'brak'}" jest niedostępna lub wyłączona w aktualnym katalogu.`,
      };
    } else {
      const latestSnap = toStructuredOfferSnapshot(
        latestRecord,
        params.freshnessOptions?.nowMs ?? Date.now(),
      );
      const check = await checkStructuredOfferFreshness(
        latestSnap,
        params.freshnessOptions ?? {},
      );
      if (check.status !== 'fresh') {
        return {
          ok: false,
          code: 'TRUSTED_CONTEXT_STALE_OR_INVALID',
          error: `Oferta "${offerId}" jest nieświeża (${check.status}): ${check.reason}`,
        };
      }
    }
  }

  // 3. Server-side re-verification of editorial & commercial claims
  const existingHookAnalysis = asRecord(parts.planRecord?.hookAnalysis);
  const resolvedTitle = String(
    parts.planRecord?.scriptTitle || parts.planRecord?.title || row.title || 'Skrypt 9:16',
  );
  const resolvedHookText = String(
    existingHookAnalysis?.hookText || row.hook_text || parts.clips[0]?.voiceoverPl || '',
  );
  const defaultSocialMeta: GeneratedScript['socialMeta'] = {
    tiktok: { caption: '', hashtags: [] },
    youtubeShorts: { title: resolvedTitle, caption: '', hashtags: [] },
    instagramReels: { caption: '', hashtags: [] },
  };
  const draftForClaims: GeneratedScript = {
    ...(parts.planRecord as Partial<GeneratedScript>),
    scriptTitle: resolvedTitle,
    sourceLabel: String(parts.planRecord?.sourceLabel || 'Bankier.pl'),
    totalDurationSec: Number(parts.planRecord?.totalDurationSec || 21),
    hookFormula: (parts.planRecord?.hookFormula as GeneratedScript['hookFormula']) || 'contrarian',
    videoFormat:
      (parts.planRecord?.videoFormat as GeneratedScript['videoFormat']) || 'edukacja_rozrywka',
    hookAnalysis: {
      formulaUsed:
        (existingHookAnalysis?.formulaUsed as GeneratedScript['hookAnalysis']['formulaUsed']) ||
        'contrarian',
      formulaLabel: String(existingHookAnalysis?.formulaLabel || 'Kontrast'),
      formatUsed:
        (existingHookAnalysis?.formatUsed as GeneratedScript['hookAnalysis']['formatUsed']) ||
        'edukacja_rozrywka',
      formatLabel: String(existingHookAnalysis?.formatLabel || 'Edukacja / rozrywka'),
      hookText: resolvedHookText,
      wordCount: Number(
        existingHookAnalysis?.wordCount ||
          resolvedHookText.trim().split(/\s+/).filter(Boolean).length,
      ),
      hasConcreteNumber: Boolean(
        existingHookAnalysis?.hasConcreteNumber ?? /\d/.test(resolvedHookText),
      ),
      triggersUsed: Array.isArray(existingHookAnalysis?.triggersUsed)
        ? (existingHookAnalysis.triggersUsed as string[])
        : [],
      viralComplianceNote: String(existingHookAnalysis?.viralComplianceNote || ''),
    },
    matchedOffer:
      (asRecord(parts.planRecord?.matchedOffer) as unknown as GeneratedScript['matchedOffer']) ??
      null,
    fullVoiceoverPl:
      typeof parts.planRecord?.fullVoiceoverPl === 'string'
        ? parts.planRecord.fullVoiceoverPl
        : parts.clips.map((c) => c.voiceoverPl).join(' '),
    clips: parts.clips,
    socialMeta: parts.socialMeta ?? defaultSocialMeta,
    groundingSources: Array.isArray(parts.planRecord?.groundingSources)
      ? (parts.planRecord.groundingSources as GeneratedScript['groundingSources'])
      : [],
    groundedFactsSummary: String(parts.planRecord?.groundedFactsSummary || ''),
    schemaVersion: parts.schemaVersion,
    newsFacts: parts.newsFacts,
    structuredOffer: parts.structuredOffer,
    offerRelevance: parts.offerRelevance,
    offerDecisionSnapshot: parts.offerDecisionSnapshot,
    calculation: parts.calculation,
  };

  const claimValidation = validateEditorialCommercialClaims(draftForClaims, {
    nowIso: params.nowIso,
    requireAffiliateDisclosure: parts.ctaMode === 'product_card',
  });
  if (!claimValidation.passed) {
    const criticalMsgs = claimValidation.issues
      .filter((i) => i.severity === 'critical')
      .map((i) => `[${i.code}] ${i.message}`)
      .join(' ');
    return {
      ok: false,
      code: 'TRUSTED_CONTEXT_CLAIMS_BLOCKED',
      error: `Zaufany rekord nie przeszedł walidacji roszczeń przed sesją Live: ${criticalMsgs}`,
    };
  }

  return {
    ok: true,
    context: {
      runId: requestedRunId,
      title: String(row.title || draftForClaims.scriptTitle),
      articleUrl: row.article_url || undefined,
      schemaVersion: parts.schemaVersion,
      ctaMode: parts.ctaMode,
      newsFacts: parts.newsFacts,
      structuredOffer: parts.structuredOffer,
      offerRelevance: parts.offerRelevance,
      offerDecisionSnapshot: parts.offerDecisionSnapshot,
      calculation: parts.calculation,
      claimValidation,
      clips: parts.clips,
      socialMeta: parts.socialMeta,
    },
  };
}

export function formatTrustedContextForLive(ctx: TrustedLiveContext): string {
  const blocks: string[] = [];
  blocks.push(
    `TEMAT I PRZEBIEG (${ctx.runId}): ${ctx.title}${ctx.articleUrl ? ` (${ctx.articleUrl})` : ''}`,
  );

  if (ctx.newsFacts.length > 0) {
    const lines = ctx.newsFacts
      .slice(0, 8)
      .map(
        (f) =>
          `- [${f.fact_id}] ${f.claim} (źródło: ${f.source_name}, status: ${f.verification_status})`,
      );
    blocks.push(`ZWERYFIKOWANE FAKTY NEWSOWE (tylko te wolno cytować jako news):\n${lines.join('\n')}`);
  }

  if (ctx.calculation) {
    blocks.push(
      `DETERMINISTYCZNE OBLICZENIE (${ctx.calculation.calculation_method}):\n- ${ctx.calculation.calculator_key}: ${ctx.calculation.result.primary_value} ${ctx.calculation.result.unit}\n- Założenia: ${ctx.calculation.assumptions.join('; ')}`,
    );
  } else {
    blocks.push(
      'DETERMINISTYCZNE OBLICZENIE: Brak zweryfikowanego obliczenia — NIE wykonuj własnych wyliczeń w pamięci.',
    );
  }

  if (ctx.structuredOffer) {
    const o = ctx.structuredOffer;
    const relevanceNote = ctx.offerRelevance
      ? `ocena dopasowania ${ctx.offerRelevance.score}/100 (${ctx.offerRelevance.band})`
      : 'zatwierdzona';
    blocks.push(
      `ZWERYFIKOWANA OFERTA PARTNERSKA (robocze oznaczenie: "${AFFILIATE_CAPTION_DISCLOSURE_NOTICE}"):\n- Bank/Dostawca: ${o.provider} | Wartość: ${o.value} ${o.unit}\n- Status świeżości: ${o.freshness_status}${o.valid_until ? ` (ważne do: ${o.valid_until})` : ''}\n- Dopasowanie: ${relevanceNote}\n- Warunki: ${o.conditions.join('; ') || 'sprawdź regulamin'}\n- Opłaty/wykluczenia: ${[...o.fees, ...o.exclusions].join('; ') || 'zgodnie z tabelą opłat'}`,
    );
  } else {
    const scoreInfo = ctx.offerRelevance
      ? ` (ocena ${ctx.offerRelevance.score}/100, tryb: ${ctx.offerRelevance.band})`
      : '';
    blocks.push(
      `OFERTA PARTNERSKA: Brak zatwierdzonej oferty konkretnego banku${scoreInfo}. Nie proponuj ani nie nazywaj żadnego konkretnego banku jako rekomendacji.`,
    );
  }

  return blocks.join('\n\n');
}

export function buildTrustedLiveSystemInstruction(params: {
  ctx: TrustedLiveContext;
  transcriptLog: Array<{ role: 'Twórca' | 'Asystent'; text: string }>;
  isFailoverContinuation: boolean;
}): string {
  const { ctx, transcriptLog, isFailoverContinuation } = params;
  const trustedBlock = formatTrustedContextForLive(ctx);
  const recentHistory =
    transcriptLog.length > 0
      ? `\n\nDOTYCHCZASOWA ROZMOWA (kontynuuj naturalnie po polsku bez gubienia wątku):\n${transcriptLog
          .slice(-12)
          .map((t) => `${t.role}: ${t.text}`)
          .join('\n')}`
      : '';
  const failoverHint = isFailoverContinuation
    ? '\nUWAGA: Nastąpiło płynne przełączenie klucza sesji — przywitaj się krótko jednym słowem tylko jeśli rozmowa dopiero się zaczęła, w przeciwnym razie kontynuuj temat dokładnie od ostatniej myśli twórcy.'
    : '';

  return (
    'Jesteś Asystentem Kreatywnym Bankier Flow Studio na żywo. ' +
    'Rozmawiasz po polsku z twórcą wideo 9:16 (YouTube Shorts, TikTok, Instagram Reels) o newsach finansowych Bankier.pl oraz opcjonalnej ofercie lub kalkulatorze na portalu raport-finansowy24.pl.\n\n' +
    'BEZWZGLĘDNE ZASADY WIARYGODNOŚCI:\n' +
    '1. Udzielaj krótkich, konkretnych, naturalnych i energetycznych odpowiedzi głosowych po polsku (maks. 2–4 zdania na wypowiedź).\n' +
    '2. ZAKAZ WYMYŚLANIA DANYCH: Nigdy nie zmyślaj stawek, oprocentowania, RRSO, kwot premii, opłat, prowizji, dat ważności ani ofert bankowych spoza zaufanego kontekstu serwerowego poniżej. Jeśli jakiejś liczby lub warunku nie ma w dostarczonym kontekście, powiedz wprost: „Nie mam tej danej w zweryfikowanym kontekście — warto sprawdzić aktualne warunki na raport-finansowy24.pl”.\n' +
    '3. ROZDZIAŁ FAKTÓW OD OFERTY I OBLICZEŃ: Odróżniaj fakty newsowe z Bankier.pl od przykładu rynkowego oferty oraz od wyniku kalkulatora deterministycznego. Nie prezentuj oferty partnerskiej jako faktu redakcyjnego ani gwarancji zysku.\n' +
    '4. ZASADA KOŃCÓWKI: W wariancie z ofertą partnerską zawsze przedstawiaj ją wyłącznie jako „Przykład rynkowy – oferta partnerska” na końcu materiału (robocze oznaczenie do przeglądu prawnego); przy braku oferty kieruj wyłącznie na kalkulator lub kategorię na raport-finansowy24.pl albo na neutralne podsumowanie.' +
    failoverHint +
    `\n\nZAUFANY KONTEKST SERWEROWY STUDIO (zweryfikowany z bazy i katalogu):\n${trustedBlock}` +
    recentHistory
  );
}
