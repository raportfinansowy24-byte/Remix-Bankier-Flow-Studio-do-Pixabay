import {
  type CanonicalHookFormula,
  type CanonicalVideoFormat,
  type ClaimValidationReport,
  type CtaDecisionMode,
  type EditorialSceneRole,
  type FinancialCalculation,
  type GeneratedScript,
  type MatchedOfferResult,
  type NewsFactItem,
  type OfferDecisionSnapshot,
  type OfferRelevanceAssessment,
  type RetentionQaBareNumber,
  type RetentionQaReport,
  type SceneDataOrigin,
  type StockSceneClip,
  type StructuredOfferSnapshot,
  type VideoAssemblyQaReport,
} from '../types.ts';
import { validateEditorialCommercialClaims } from './claimValidator.ts';

export const RETENTION_QA_MAX_HOOK_WORDS = 14;
export const RETENTION_QA_TARGET_WORDS = 45;
export const RETENTION_QA_HARD_MAX_WORDS = 52;
export const RETENTION_QA_HARD_MAX_CHARS = 395;

export interface SceneWordLimit {
  idealMaxWords: number;
  hardWarnWords: number;
  maxClipSec: number;
}

export function getSceneWordLimits(targetDurationSec?: number): SceneWordLimit {
  const sec = Number.isFinite(targetDurationSec) && (targetDurationSec ?? 0) > 0
    ? Math.max(2, Math.min(8, Number(targetDurationSec)))
    : 3.8;
  const idealMaxWords = Math.max(8, Math.round(sec * 3.0));
  const hardWarnWords = Math.max(idealMaxWords + 5, Math.round(sec * 3.8 + 4));
  return {
    idealMaxWords,
    hardWarnWords,
    maxClipSec: Number(sec.toFixed(1)),
  };
}

export function countSpokenWords(text: string): number {
  return String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

export function estimatePolishSpeechSec(text: string): number {
  const words = countSpokenWords(text);
  if (words === 0) return 0;
  return Number((words / 2.3).toFixed(1));
}

function normalizeSentenceForDedup(raw: string): string {
  return raw
    .toLocaleLowerCase('pl-PL')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const VALID_VIDEO_FORMATS: ReadonlySet<CanonicalVideoFormat> = new Set([
  'edukacja_rozrywka',
  'ostrzezenie_przed_bledem',
  'ranking_porownanie',
  'przed_po',
  'obalanie_mitu',
]);

export function normalizeCanonicalHookFormula(raw?: string | null): CanonicalHookFormula | null {
  const val = String(raw || '').trim().toLowerCase();
  if (val === 'contrarian') return 'contrarian';
  if (val === 'warning' || val === 'mistake_warning') return 'warning';
  if (val === 'ranking' || val === 'list_tease') return 'ranking';
  return null;
}

export function normalizeCanonicalVideoFormat(raw?: string | null): CanonicalVideoFormat | null {
  const val = String(raw || '').trim().toLowerCase();
  if (VALID_VIDEO_FORMATS.has(val as CanonicalVideoFormat)) {
    return val as CanonicalVideoFormat;
  }
  const normalized = val
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (normalized === 'edukacja_rozrywka' || normalized === 'edukacja_i_rozrywka') {
    return 'edukacja_rozrywka';
  }
  if (normalized === 'ostrzezenie_przed_bledem') {
    return 'ostrzezenie_przed_bledem';
  }
  if (normalized === 'ranking_porownanie' || normalized === 'ranking_i_porownanie') {
    return 'ranking_porownanie';
  }
  if (normalized === 'przed_po' || normalized === 'przed_po_transformacja') {
    return 'przed_po';
  }
  if (normalized === 'obalanie_mitu') {
    return 'obalanie_mitu';
  }
  return null;
}

export function hasConcreteNumericToken(raw: string): boolean {
  const normalizedDisplay = normalizeVoiceoverForKaraokeDisplay(String(raw || ''));
  const combined = `${raw || ''} ${normalizedDisplay}`;
  if (/\d/.test(combined)) return true;
  return /(?<![\p{L}\p{N}])(zero|jeden|jedna|jedno|dwa|dwie|trzy|cztery|pięć|piec|sześć|szesc|siedem|osiem|dziewięć|dziewiec|dziesięć|dziesiec|jedenaście|dwanaście|piętnaście|dwadzieścia|trzydzieści|czterdzieści|pięćdziesiąt|sto|dwieście|pięćset|tysiąc|tysiące|tysięcy|milion|miliony|milionów|miliard|procent|procenta)(?![\p{L}\p{N}])/iu.test(
    combined,
  );
}

const POLISH_OPENING_STOPWORDS = new Set([
  'oraz', 'albo', 'lub', 'ale', 'wiec', 'więc', 'wtedy', 'teraz', 'dzis', 'dziś',
  'tyle', 'taki', 'taka', 'takie', 'tego', 'ktory', 'która', 'ktore', 'który',
  'ktora', 'które', 'jest', 'sa', 'są', 'bedzie', 'będzie', 'moze', 'może',
  'mozesz', 'możesz', 'masz', 'mam', 'mamy', 'tylko', 'przez', 'przy', 'przed',
  'poza', 'ponad', 'jako', 'juz', 'już', 'jeszcze', 'nawet', 'calkowicie',
  'całkowicie', 'zobacz', 'uwaga', 'stop', 'sprawdz', 'sprawdź', 'twoj', 'twój',
  'twoje', 'twoja', 'swoich', 'swoje', 'wlasnych', 'własnych', 'caly', 'cały',
]);

function extractConceptRoots(sentence: string): Set<string> {
  const display = normalizeVoiceoverForKaraokeDisplay(sentence);
  const words = normalizeSentenceForDedup(display)
    .split(' ')
    .filter((w) => w.length >= 4 && !POLISH_OPENING_STOPWORDS.has(w));
  const roots = new Set<string>();
  for (const w of words) {
    if (/^\d+$/.test(w)) {
      roots.add(w);
    } else {
      roots.add(w.slice(0, Math.min(w.length, 5)));
    }
  }
  return roots;
}

function isZeroTaxConcept(sentence: string): boolean {
  const s = `${sentence} ${normalizeVoiceoverForKaraokeDisplay(sentence)}`.toLocaleLowerCase('pl-PL');
  return (
    /\bbez\s+podatku\b|\bzero\s+podatku\b|\bbrak\s+podatku\b|\bzwolnion\w*\s+z\s+podatku\b|\bpodat(?:ek|ku)\b.{0,20}\b0\s*(?:%|proc)/.test(
      s,
    )
  );
}

export function detectOpeningRedundancy(
  clips: Array<{ index: number; voiceoverPl?: string; onScreenText?: string }>,
): boolean {
  const ordered = [...clips].sort((a, b) => a.index - b.index);
  const openingText = ordered
    .slice(0, 2)
    .map((c) => String(c.voiceoverPl || '').trim())
    .filter(Boolean)
    .join(' ');
  const sentences = splitIntoSentences(openingText);
  if (sentences.length < 2) return false;

  for (let i = 0; i < Math.min(sentences.length - 1, 3); i++) {
    const a = sentences[i];
    const b = sentences[i + 1];
    if (normalizeSentenceForDedup(a) === normalizeSentenceForDedup(b)) {
      return true;
    }
    if (isZeroTaxConcept(a) && isZeroTaxConcept(b)) {
      return true;
    }
    const rootsA = extractConceptRoots(a);
    const rootsB = extractConceptRoots(b);
    if (rootsA.size >= 2 && rootsB.size >= 2) {
      let shared = 0;
      for (const r of rootsA) {
        if (rootsB.has(r)) shared += 1;
      }
      const minSize = Math.min(rootsA.size, rootsB.size);
      if (shared >= 2 && shared / minSize >= 0.65) {
        return true;
      }
    }
  }
  return false;
}

const VALID_UNIT_AFTER_RE =
  /^\s*(?:[-–]\s*\d+(?:[.,]\d+)?\s*)?(?:(?:pełn(?:e|ych|ego|ym)|kolejn(?:e|ych|ego|ym)|robocz(?:e|ych|ego|ym)|kalendarzow(?:e|ych|ego|ym)|najbliższ(?:e|ych|ego|ym)|cał(?:e|ych|ego|ym)|kolejnego)\s+)?(?:%|proc\.?|procent(?:a|ów|y|ach)?|pp(?![\p{L}\p{N}])|pkt\.?|punkt(?:y|ów|a)?|p\.?p\.?(?![\p{L}\p{N}])|złot(?:y|ych|e|ego|ym|ymi)?|zlot(?:y|ych|e|ego|ym|ymi)?|zł(?![\p{L}\p{N}])|zl(?![\p{L}\p{N}])|pln(?![\p{L}\p{N}])|grosz(?:y|e|a)?|gr(?![\p{L}\p{N}])|eur(?![\p{L}\p{N}])|euro(?![\p{L}\p{N}])|usd(?![\p{L}\p{N}])|dolar(?:ów|y|a)?|chf(?![\p{L}\p{N}])|gbp(?![\p{L}\p{N}])|tys\.?|tyś\.?|tysiąc(?:e|y|a|u|em|ach)?|mln(?![\p{L}\p{N}])|milion(?:y|ów|a|ach)?|mld(?![\p{L}\p{N}])|miliard(?:y|ów|a)?|lat(?:a|ach)?|rok(?:u|iem)?|r\.|mies(?:\.|iąc|iące|ięcy|iącach|iąca|iącem)?|msc(?![\p{L}\p{N}])|dni(?:a|ach|em)?(?![\p{L}\p{N}])|dzień(?![\p{L}\p{N}])|dob(?:a|y|ę|ą|ach)?(?![\p{L}\p{N}])|dób(?![\p{L}\p{N}])|tyg(?:odn(?:ia|ie|i|iach|iem)?|\.)?|godz\.?|godzin(?:a|y|ę|ą|ach)?(?![\p{L}\p{N}])|min(?:\.|ut(?:a|y|ę|ą|ach)?)(?![\p{L}\p{N}])|sek(?:und(?:a|y|ę|ą|ach)?)?(?![\p{L}\p{N}])|s(?![\p{L}\p{N}])|sesj(?:a|i|e|ę|ą|ach)(?![\p{L}\p{N}])|przelew(?:y|ów|u|em|ie|ach)?(?![\p{L}\p{N}])|osób|osoby|osoba|krok(?:i|ów|u|iem)?|błęd(?:y|ów)?|zasad(?:y)?|bank(?:i|ów)?|ofert(?:y)?|lokat(?:y)?|naruszen(?:ie|ia|iu|iem|iach)?|przypad(?:ek|ki|ków|kach)?|klien(?:t|ci|tów|tach)?|razy(?![\p{L}\p{N}])|krotnie(?![\p{L}\p{N}])|x(?![\p{L}\p{N}])|szt\.?|kg(?![\p{L}\p{N}])|g(?![\p{L}\p{N}])|m2(?![\p{L}\p{N}])|m²)/iu;

const VALID_PREFIX_BEFORE_RE =
  /(?:#|nr\.?\s*|top\s*|scena\s*|punkt\s*|kroku?\s*|w\s+roku\s*|od\s+roku\s*|do\s+roku\s*|w\s+|od\s+|do\s+)$/i;

function maskSafeNonMetricTokens(raw: string): string {
  return String(raw || '')
    .replace(/https?:\/\/\S+/gi, (m) => ' '.repeat(m.length))
    .replace(/\braport[- ]finansowy24\.pl(?:\/[^\s.,;!?)]*)?/gi, (m) => ' '.repeat(m.length))
    .replace(/\bbankier\.pl(?:\/[^\s.,;!?)]*)?/gi, (m) => ' '.repeat(m.length))
    .replace(/\b[a-z0-9-]*24\.(?:pl|com|eu)(?:\/[^\s.,;!?)]*)?/gi, (m) => ' '.repeat(m.length))
    .replace(/\b\d{1,2}\.\d{1,2}(?:\.\d{2,4})?\b/g, (m) => ' '.repeat(m.length))
    .replace(/\b(?:199\d|20[0-3]\d)\b/g, (m) => ' '.repeat(m.length));
}

export function findBareNumbersWithoutUnits(
  clips: Array<{ index: number; voiceoverPl?: string; onScreenText?: string }>,
): RetentionQaBareNumber[] {
  const bare: RetentionQaBareNumber[] = [];
  const seenKeys = new Set<string>();
  const numRe = /(?<![\p{L}\p{N}._-])(\d+(?:[\s\u00A0]\d{3})*(?:[.,]\d+)?)(?![\p{L}\p{N}_-])/gu;

  for (const clip of [...clips].sort((a, b) => a.index - b.index)) {
    const candidates = [
      String(clip.onScreenText || ''),
      normalizeVoiceoverForKaraokeDisplay(String(clip.voiceoverPl || '')),
    ];

    for (const source of candidates) {
      if (!source.trim()) continue;
      const masked = maskSafeNonMetricTokens(source);
      numRe.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = numRe.exec(masked)) !== null) {
        const token = match[1].replace(/\u00A0/g, ' ').trim();
        const startIdx = match.index;
        const endIdx = startIdx + match[0].length;
        const before = masked.slice(Math.max(0, startIdx - 18), startIdx);
        const after = masked.slice(endIdx, Math.min(masked.length, endIdx + 28));

        if (VALID_UNIT_AFTER_RE.test(after)) continue;
        // Allow compact integer ordinals/counts preceded by top/nr/#/scena/w/od/do when integer <= 31
        if (!/[.,]/.test(token) && Number(token.replace(/\s+/g, '')) <= 31 && VALID_PREFIX_BEFORE_RE.test(before)) {
          continue;
        }
        // Allow currency before number like "PLN 1000" or "USD 500"
        if (/(?:pln|zł|eur|usd|chf)\s*$/i.test(before)) continue;

        const key = `${clip.index}:${token}`;
        if (!seenKeys.has(key)) {
          seenKeys.add(key);
          bare.push({
            clipIndex: clip.index,
            token,
            context: source.trim().slice(0, 120),
          });
        }
      }
    }
  }

  return bare;
}

/**
 * Removes numeric tokens which have no unit. This is intentionally narrower
 * than numeric claim validation: verified values such as `6%` or `31 dni` are
 * preserved, while technical/model-invented tokens such as `31`, `1` or `2`
 * are removed before a plan can reach TTS or render.
 */
export function removeBareNumericTokens(raw: string): string {
  const source = String(raw || '');
  if (!source.trim()) return source;
  const masked = maskSafeNonMetricTokens(source);
  const matches: Array<{ start: number; end: number }> = [];
  const numRe = /(?<![\p{L}\p{N}._-])(\d+(?:[\s\u00A0]\d{3})*(?:[.,]\d+)?)(?![\p{L}\p{N}_-])/gu;
  let match: RegExpExecArray | null;
  while ((match = numRe.exec(masked)) !== null) {
    const start = match.index;
    const end = start + match[0].length;
    const before = masked.slice(Math.max(0, start - 18), start);
    const after = masked.slice(end, Math.min(masked.length, end + 28));
    if (VALID_UNIT_AFTER_RE.test(after)) continue;
    if (/(?:pln|zł|eur|usd|chf)\s*$/i.test(before)) continue;
    matches.push({ start, end });
  }
  let result = source;
  for (const item of matches.reverse()) {
    result = `${result.slice(0, item.start)}${result.slice(item.end)}`;
  }
  return result.replace(/\s{2,}/g, ' ').replace(/\s+([,.!?;:])/g, '$1').trim();
}

const GENERIC_CTA_FILLER_RE =
  /(?<![\p{L}\p{N}])(?:dobrze\s+sprawd[źz]|warto\s+si[ęe]\s+zastanowi[ćc]|pami[ęe]taj\s+o\s+ryzyku|ka[żz]da\s+inwestycja\s+wi[ąa][żz]e\s+si[ęe]|przed\s+podj[ęe]ciem\s+decyzji\s+sprawd[źz])(?![\p{L}\p{N}])/iu;

const CTA_PAYOFF_SIGNAL_RE =
  /kalkul|porówn|ranking|zestawieni|policz|wylicz|oblicz|przelicz|symulacj|sprawd[źz],?\s+(?:ile|co\s+(?:zyskasz|stracisz|zapłacisz|zrobisz|zostaje|wyjdzie|wybrać)|jak\s+(?:policzyć|obliczyć|uniknąć|wybrać|porównać)|warunk|opłat|rat|zysk|ofert|lokat|kont|kredyt|koszt|prowiz|oprocent|stawk|skład|podat|limit|próg|wynik|szczegół[yw]\s+(?:ofert|rankingu|kalkulatora|warunków)|aktualn[eyaą]\s+(?:ofert|stawk|tabel|warunk)|w\s+kalkulator|w\s+ranking|list|tabel|swoją|swój|swoje|swoich)|zobacz,?\s+(?:ile|co\s+(?:zyskasz|stracisz|zostaje)|ranking|zestawieni|kalkulator|porówn|warunk|ofert|lokat|stawk|szczegół[yw]\s+(?:ofert|rankingu|kalkulatora))|oszczęd|stracisz|zyskasz|zapłacisz|dopłacisz|zostanie|bez\s+ukrytych|tabela|aktualne\s+warunki|pełne\s+zestawienie/i;

const NEUTRAL_CTA_PAYOFF_RE =
  /szczegół|źródł|obserwuj|analiz|komentarz|podsumow|zobacz|sprawd[źz]\s+(?:pełny|cały|szczegóły|w\s+źródle)|bankier\.pl/i;

export function evaluateCtaQuality(
  clips: Array<{ index: number; voiceoverPl?: string; onScreenText?: string; role?: string }>,
  ctaMode?: CtaDecisionMode,
): {
  hasGenericCtaFiller: boolean;
  ctaHasDomain: boolean;
  ctaHasPayoff: boolean;
} {
  const ordered = [...clips].sort((a, b) => a.index - b.index);
  const fullText = ordered.map((c) => `${c.voiceoverPl || ''} ${c.onScreenText || ''}`).join(' ');
  const hasGenericCtaFiller = GENERIC_CTA_FILLER_RE.test(fullText);

  const lastClip = ordered[ordered.length - 1];
  if (!lastClip) {
    return { hasGenericCtaFiller, ctaHasDomain: false, ctaHasPayoff: false };
  }
  const lastVoiceNormalized = normalizeVoiceoverForKaraokeDisplay(lastClip.voiceoverPl || '');
  const lastCombined = `${lastClip.voiceoverPl || ''} ${lastVoiceNormalized} ${lastClip.onScreenText || ''}`;

  if (ctaMode === 'neutral_cta') {
    const ctaHasPayoff =
      CTA_PAYOFF_SIGNAL_RE.test(lastCombined) ||
      NEUTRAL_CTA_PAYOFF_RE.test(lastCombined);
    return {
      hasGenericCtaFiller,
      ctaHasDomain: true,
      ctaHasPayoff,
    };
  }

  const ctaHasDomain =
    /raport[- ]finansowy24\.pl|raport\s+finansowy\s+dwadzie[sś]cia\s+cztery/i.test(lastCombined);
  const ctaHasPayoff = CTA_PAYOFF_SIGNAL_RE.test(lastCombined);

  return {
    hasGenericCtaFiller,
    ctaHasDomain,
    ctaHasPayoff,
  };
}

export function evaluateRetentionQa(params: {
  clips: Array<{
    index: number;
    targetDurationSec?: number;
    onScreenText?: string;
    voiceoverPl?: string;
    role?: string;
    sourceLabel?: string;
  }>;
  hookFormula?: string | null;
  videoFormat?: string | null;
  triggersUsed?: string[] | null;
  requireStrategyTags?: boolean;
  ctaMode?: CtaDecisionMode;
}): RetentionQaReport {
  const ordered = [...params.clips].sort((a, b) => a.index - b.index);
  const errors: string[] = [];
  const warnings: string[] = [];

  const firstClip = ordered[0];
  const onScreenHookWords = countSpokenWords(firstClip?.onScreenText || '');
  const normalizedVoHookWords = countSpokenWords(
    normalizeVoiceoverForKaraokeDisplay(firstClip?.voiceoverPl || ''),
  );
  const hookWordCount = Math.max(onScreenHookWords, normalizedVoHookWords);
  const hookHasNumericToken = firstClip
    ? hasConcreteNumericToken(`${firstClip.voiceoverPl || ''} ${firstClip.onScreenText || ''}`)
    : false;
  const hookHasConcreteSignal = firstClip
    ? hasConcreteHookSignal(`${firstClip.voiceoverPl || ''} ${firstClip.onScreenText || ''}`)
    : false;

  if (!firstClip) {
    errors.push('Brak sceny 1 (hooka) w skrypcie.');
  } else {
    if (hookWordCount > RETENTION_QA_MAX_HOOK_WORDS) {
      errors.push(
        `Hook w Scenie 1 ma ${hookWordCount} słów (twardy limit to ${RETENTION_QA_MAX_HOOK_WORDS} słów dla 0–2s).`,
      );
    }
    if (!hookHasConcreteSignal) {
      errors.push(
        'Hook w Scenie 1 musi zawierać konkretną liczbę albo sprawdzalną stawkę lub konsekwencję dla widza.',
      );
    }
    // No greeting / channel intro in the hook: the first words must carry the
    // stake, not "Dzień dobry", "Witam na kanale" or a logo/intro mention.
    // Matched at the start of the hook text so mid-sentence uses stay legal.
    const hookOpening = `${firstClip.voiceoverPl || ''} ${firstClip.onScreenText || ''}`.trim();
    if (
      /^\W*(?:dzień\s+dobry|dobry\s+wieczór|dobry\s+wieczor|wit(?:am|ajcie|aj)\b|cześć|hejka|hej\b|halo\b|witamy\s+na|zapraszam\s+na|to\s+jest\s+kanał|kanał\s+\S+\s+(?:prezentuje|przedstawia)|logo|intro)/i.test(
        hookOpening,
      )
    ) {
      errors.push(
        'Hook w Scenie 1 zaczyna się powitaniem lub intro kanału. Pierwsze słowa muszą nieść stawkę dla widza, nie przywitanie.',
      );
    }
  }

  const hookFormula = normalizeCanonicalHookFormula(params.hookFormula);
  const videoFormat = normalizeCanonicalVideoFormat(params.videoFormat);
  const triggersCount = Array.isArray(params.triggersUsed)
    ? params.triggersUsed.map((t) => String(t || '').trim()).filter(Boolean).length
    : 0;

  if (params.requireStrategyTags !== false) {
    if (!hookFormula) {
      errors.push('Brak poprawnego tagu hookFormula (contrarian | warning | ranking).');
    }
    if (!videoFormat) {
      errors.push('Brak poprawnego tagu videoFormat (jeden z 5 dozwolonych formatów).');
    }
  }

  const totalVoiceoverWords = ordered.reduce(
    (sum, clip) => sum + countSpokenWords(clip.voiceoverPl || ''),
    0,
  );
  const totalVoiceoverChars = ordered
    .map((clip) => (clip.voiceoverPl || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ').length;
  if (totalVoiceoverWords > RETENTION_QA_HARD_MAX_WORDS) {
    errors.push(
      `Łączna liczba słów lektora (${totalVoiceoverWords}) przekracza twardy limit ${RETENTION_QA_HARD_MAX_WORDS} słów przed TTS dla Shorta 17–28s.`,
    );
  } else if (totalVoiceoverWords > RETENTION_QA_TARGET_WORDS) {
    warnings.push(
      `Łączna liczba słów lektora (${totalVoiceoverWords}) przekracza zalecany cel ${RETENTION_QA_TARGET_WORDS} słów (optymalnie 36–44 słów).`,
    );
  }
  if (totalVoiceoverChars > RETENTION_QA_HARD_MAX_CHARS) {
    errors.push(
      `Łączna długość tekstu lektora (${totalVoiceoverChars} znaków) przekracza bezpieczny limit ${RETENTION_QA_HARD_MAX_CHARS} znaków przed TTS.`,
    );
  }

  const hasOpeningRedundancy = detectOpeningRedundancy(ordered);
  if (hasOpeningRedundancy) {
    errors.push(
      'Dwa sąsiednie zdania otwierające powtarzają tę samą informację zamiast budować lukę ciekawości.',
    );
  }

  const bareNumbers = findBareNumbersWithoutUnits(ordered);
  if (bareNumbers.length > 0) {
    const sample = bareNumbers
      .slice(0, 2)
      .map((b) => `„${b.token}” w Scenie ${b.clipIndex}`)
      .join(', ');
    errors.push(
      `Wykryto gołe liczby bez jednostki (np. ${sample}). Każda liczba musi mieć jednostkę (%, zł, PLN, lat itp.) i kontekst wartościujący.`,
    );
  }

  // Number diet (raport-finansowy24.pl v3): fewer digits, more logic.
  // The video carries at most one hero amount (+ deadline); exact limits and
  // variants live on the site. Three or more distinct on-screen amounts block
  // the render; two amounts warn. Maximums (do/nawet/maks.) stay qualified.
  const onScreenAmountTokens = new Set<string>();
  for (const clip of ordered) {
    const masked = maskSafeNonMetricTokens(String(clip.onScreenText || ''));
    for (const m of masked.matchAll(/\d{3,}/g)) onScreenAmountTokens.add(m[0]);
  }
  if (onScreenAmountTokens.size > 2) {
    errors.push(
      `Dieta liczb: wykryto ${onScreenAmountTokens.size} różne kwoty na ekranie (${[...onScreenAmountTokens].join(', ')}). Zostaw jedną hero-kwotę w wideo, resztę przenieś na raport-finansowy24.pl.`,
    );
  } else if (onScreenAmountTokens.size === 2) {
    warnings.push(
      `Dieta liczb: dwie różne kwoty na ekranie (${[...onScreenAmountTokens].join(', ')}). Rozważ jedną hero-kwotę; szczegóły na stronie.`,
    );
  }
  const hookText = `${firstClip?.voiceoverPl || ''} ${firstClip?.onScreenText || ''}`;
  const hookAmount = hookText.match(/\d{3,}/)?.[0];
  if (hookAmount && !/\b(do|nawet|maks\.?|około|ok\.)\b/i.test(hookText) && !/%|limit/i.test(hookText)) {
    warnings.push(
      `Hook podaje kwotę ${hookAmount} bez kwalifikatora maksimum (do/nawet/maks.). Jeśli to sufit, dodaj „do”, albo widz potraktuje ją jako kwotę dla każdego.`,
    );
  }

  const ctaCheck = evaluateCtaQuality(ordered, params.ctaMode);
  if (ctaCheck.hasGenericCtaFiller) {
    errors.push(
      'Wykryto zakazany ogólnik regulaminowy typu „dobrze sprawdź”. Zastąp go konkretnym powodem kliknięcia.',
    );
  }
  if (!ctaCheck.ctaHasDomain && params.ctaMode !== 'neutral_cta') {
    errors.push('Ostatnia scena CTA musi kierować widza na domenę raport-finansowy24.pl.');
  }
  if (!ctaCheck.ctaHasPayoff) {
    errors.push(
      params.ctaMode === 'neutral_cta'
        ? 'Ostatnia scena nie ma wyraźnego domknięcia informacyjnego (np. szczegóły w źródle, pełna analiza).'
        : 'Ostatnia scena CTA nie komunikuje jasnego payoffu (powodu kliknięcia: kalkulator, porównanie, ranking lub wyliczenie).',
    );
  }

  const status: RetentionQaReport['status'] =
    errors.length > 0 ? 'blocked' : warnings.length > 0 ? 'review' : 'pass';

  return {
    passed: errors.length === 0,
    status,
    ...(params.ctaMode ? { ctaMode: params.ctaMode } : {}),
    hookWordCount,
    hookHasNumericToken,
    hookHasConcreteSignal,
    hookFormula,
    videoFormat,
    triggersCount,
    totalVoiceoverWords,
    wordBudgetLimit: RETENTION_QA_TARGET_WORDS,
    hardWordBlockLimit: RETENTION_QA_HARD_MAX_WORDS,
    hasOpeningRedundancy,
    bareNumbers,
    hasGenericCtaFiller: ctaCheck.hasGenericCtaFiller,
    ctaHasDomain: ctaCheck.ctaHasDomain,
    ctaHasPayoff: ctaCheck.ctaHasPayoff,
    errors,
    warnings,
  };
}

export function getLiveRetentionQaReport(
  stored: Partial<RetentionQaReport> | null | undefined,
  params: Parameters<typeof evaluateRetentionQa>[0],
): RetentionQaReport {
  if (stored && typeof stored.hookHasConcreteSignal === 'boolean') {
    return stored as RetentionQaReport;
  }
  return evaluateRetentionQa(params);
}

export function hasConcreteHookSignal(raw: string): boolean {
  if (hasConcreteNumericToken(raw)) return true;
  const tokens = String(raw || '').toLocaleLowerCase('pl-PL').match(/\p{L}+/gu) || [];
  const consequenceStems = [
    'strac', 'strat', 'utrac', 'utrat', 'znik', 'zyska', 'zje', 'pochłon', 'pochlon', 'uderz',
    'obciąż', 'obciaz', 'podwyż', 'spad', 'rośn', 'rosn', 'malej', 'obniż',
    'zwiększ', 'zwieksz', 'zmniejsz', 'wzroś', 'wzros', 'zapłac', 'zaplac',
  ];
  const penaltyForms = new Set(['kara', 'karę', 'kary', 'kar', 'karą', 'karze', 'karach', 'karami']);
  const financialStakeStems = [
    'budżet', 'budzet', 'zysk', 'rata', 'opłat', 'oplat', 'portfel', 'wypłat',
    'wyplat', 'oszczęd', 'oszczed', 'dochód', 'dochod', 'kwot', 'odset',
    'pieniądz', 'pieniadz', 'kapitał', 'kapital', 'saldo', 'podatek', 'podatkow',
    'ulg', 'odlicz', 'kredyt', 'lokat', 'konto', 'cena', 'koszt', 'inflac',
  ];
  const hasConsequence = tokens.some((token) =>
    penaltyForms.has(token) || consequenceStems.some((stem) => token.startsWith(stem)),
  );
  const hasFinancialStake = tokens.some((token) =>
    financialStakeStems.some((stem) => token.startsWith(stem)),
  );
  return hasConsequence && hasFinancialStake;
}

function normalizeCaptionText(raw: string): string {
  return String(raw || '')
    .toLocaleLowerCase('pl-PL')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function splitIntoSentences(text: string): string[] {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?…])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

export function findDuplicateVoiceoverSentences(
  clips: Array<{ index: number; voiceoverPl?: string }>,
): Array<{ clipIndex: number; sentence: string }> {
  const seen = new Set<string>();
  const duplicates: Array<{ clipIndex: number; sentence: string }> = [];

  for (const clip of [...clips].sort((a, b) => a.index - b.index)) {
    const sentences = splitIntoSentences(clip.voiceoverPl || '');
    for (const s of sentences) {
      const norm = normalizeSentenceForDedup(s);
      if (norm.split(' ').length < 3) continue;
      if (seen.has(norm)) {
        duplicates.push({ clipIndex: clip.index, sentence: s });
      } else {
        seen.add(norm);
      }
    }
  }

  return duplicates;
}

export function sanitizeGeneratedScriptClips(clips: StockSceneClip[]): {
  clips: StockSceneClip[];
  removedDuplicatesCount: number;
  trimmedWordAlerts: string[];
} {
  const seenSentences = new Set<string>();
  let removedDuplicatesCount = 0;
  const trimmedWordAlerts: string[] = [];

  const sorted = [...clips].sort((a, b) => a.index - b.index).slice(0, 8);
  const sanitized = sorted.map((clip, idx) => {
    const rawSentences = splitIntoSentences(clip.voiceoverPl || '');
    const keptSentences: string[] = [];

    for (const s of rawSentences) {
      const norm = normalizeSentenceForDedup(s);
      if (norm.split(' ').length >= 3 && seenSentences.has(norm)) {
        removedDuplicatesCount += 1;
        continue;
      }
      if (norm.length > 0) {
        seenSentences.add(norm);
      }
      keptSentences.push(s);
    }

    let cleanedVoice = keptSentences.join(' ').trim();
    if (!cleanedVoice && rawSentences.length > 0) {
      cleanedVoice = rawSentences[0];
    }

    const isCtaScene =
      idx === sorted.length - 1 || String(clip.role || '').toLowerCase() === 'payoff_cta';
    const limit = getSceneWordLimits(clip.targetDurationSec);
    const words = cleanedVoice.split(/\s+/).filter(Boolean);
    // Never mechanically clip the CTA scene — preserving raport-finansowy24.pl & payoff
    if (!isCtaScene && words.length > limit.hardWarnWords + 5) {
      trimmedWordAlerts.push(
        `Scena ${idx + 1} miała ${words.length} słów (skrócono nadmiar ponad limit ${limit.hardWarnWords + 5}).`,
      );
      cleanedVoice = words.slice(0, limit.hardWarnWords + 5).join(' ');
      if (!/[.!?…]$/.test(cleanedVoice)) {
        cleanedVoice = `${cleanedVoice}.`;
      }
    }

    const estimatedSec = estimatePolishSpeechSec(cleanedVoice) || clip.estimatedSpeechSec || clip.targetDurationSec || 3.2;
    return {
      ...clip,
      index: idx + 1,
      voiceoverPl: cleanedVoice,
      estimatedSpeechSec: estimatedSec,
    };
  });

  return {
    clips: sanitized,
    removedDuplicatesCount,
    trimmedWordAlerts,
  };
}

export function evaluatePreRenderQa(params: {
  clips: Array<{
    index: number;
    targetDurationSec?: number;
    onScreenText?: string;
    voiceoverPl?: string;
    role?: string;
    sourceLabel?: string;
    dataOrigin?: SceneDataOrigin;
    sceneRole?: EditorialSceneRole;
    factIds?: string[];
    offerId?: string;
    calculationId?: string;
    protectedFactNumbers?: string[];
    protectedConditionSummary?: string;
  }>;
  hookFormula?: string | null;
  videoFormat?: string | null;
  triggersUsed?: string[] | null;
  ctaMode?: CtaDecisionMode;
  schemaVersion?: GeneratedScript['schemaVersion'];
  newsFacts?: NewsFactItem[];
  structuredOffer?: StructuredOfferSnapshot | null;
  offerRelevance?: OfferRelevanceAssessment;
  calculation?: FinancialCalculation | null;
  matchedOffer?: MatchedOfferResult | null;
  offerDecisionSnapshot?: OfferDecisionSnapshot;
  socialMeta?: GeneratedScript['socialMeta'];
  scriptTitle?: string;
  sourceLabel?: string;
  requireAffiliateDisclosure?: boolean;
}): Pick<VideoAssemblyQaReport, 'status' | 'warnings' | 'errors'> & {
  noDuplicateSentences: boolean;
  wordBudgetOk: boolean;
  retentionQa: RetentionQaReport;
  claimValidation?: ClaimValidationReport;
} {
  const warnings: string[] = [];
  const errors: string[] = [];

  if (params.clips.length === 0) {
    errors.push('Brak scen do złożenia filmu.');
  }

  const requireTags =
    params.hookFormula !== undefined ||
    params.videoFormat !== undefined ||
    params.triggersUsed !== undefined;

  const retentionQa = evaluateRetentionQa({
    clips: params.clips,
    hookFormula: params.hookFormula,
    videoFormat: params.videoFormat,
    triggersUsed: params.triggersUsed,
    requireStrategyTags: requireTags,
    ctaMode: params.ctaMode,
  });

  // Retention QA is the single owner of hook / bare-number / CTA / redundancy
  // rules. Pre-render only forwards its verdicts (deduplicated) instead of
  // re-checking the same rules with its own messages.
  for (const message of retentionQa.errors) {
    if (!errors.includes(message)) errors.push(message);
  }
  for (const message of retentionQa.warnings) {
    if (!warnings.includes(message)) warnings.push(message);
  }

  const duplicates = findDuplicateVoiceoverSentences(params.clips);
  const noDuplicateSentences = duplicates.length === 0;
  if (!noDuplicateSentences) {
    errors.push(
      `Wykryto powtórzone zdanie lektora (Scena ${duplicates[0].clipIndex}: „${duplicates[0].sentence}”). Usuń duplikat przed montażem.`,
    );
  }

  let wordBudgetOk = retentionQa.totalVoiceoverWords <= RETENTION_QA_HARD_MAX_WORDS;
  if (retentionQa.totalVoiceoverWords > RETENTION_QA_HARD_MAX_WORDS) {
    errors.push(
      `Łączna liczba słów lektora (${retentionQa.totalVoiceoverWords}) przekracza twardy limit ${RETENTION_QA_HARD_MAX_WORDS} słów przed TTS dla Shorta 17–28s.`,
    );
  } else if (retentionQa.totalVoiceoverWords > RETENTION_QA_TARGET_WORDS) {
    warnings.push(
      `Łączna liczba słów lektora (${retentionQa.totalVoiceoverWords}) przekracza zalecane ${RETENTION_QA_TARGET_WORDS} słów.`,
    );
  }

  const factualClips = params.clips.filter((clip) =>
    ['fact', 'proof', 'context'].includes(String(clip.role || '').toLowerCase()),
  );
  const proofClips = params.clips.filter((clip) => String(clip.role || '').toLowerCase() === 'proof');
  if (factualClips.some((clip) => !String(clip.sourceLabel || '').trim())) {
    errors.push('Co najmniej jedna scena faktowa nie ma etykiety źródła Bankier.pl.');
  }
  if (params.clips.length >= 6 && proofClips.length < 2) {
    errors.push(`Short ma ${params.clips.length} scen, ale tylko ${proofClips.length} sceny typu „proof”. Wymagane są co najmniej 2.`);
  }
  const seenOnScreen = new Map<string, number>();
  params.clips.forEach((clip) => {
    const normalized = normalizeCaptionText(clip.onScreenText || '');
    if (!normalized) return;
    const previous = seenOnScreen.get(normalized);
    if (previous !== undefined) {
      errors.push(`Scena ${clip.index} powtarza napisy ze Sceny ${previous}. Każda scena musi wnosić nowy komunikat.`);
    } else {
      seenOnScreen.set(normalized, clip.index);
    }
  });
  const ctaPattern = /raport[- ]finansowy24|raport\s+finansowy\s+dwadzieścia\s+cztery|link\s+w\s+bio|sprawdź\s+ofert/i;
  params.clips.slice(0, -1).forEach((clip) => {
    if (ctaPattern.test(`${clip.voiceoverPl || ''} ${clip.onScreenText || ''}`)) {
      errors.push(`Scena ${clip.index} zawiera CTA przed ostatnią sceną. Najpierw musi pojawić się wartość merytoryczna.`);
    }
  });
  params.clips.forEach((clip) => {
    const voice = normalizeCaptionText(clip.voiceoverPl || '');
    const caption = normalizeCaptionText(clip.onScreenText || '');
    if (voice && caption && voice === caption) {
      warnings.push(`Napisy Sceny ${clip.index} są kopią lektora. Lepiej użyć krótkiego komunikatu wzmacniającego sens sceny.`);
    }
  });
  for (const clip of params.clips) {
    const voice = String(clip.voiceoverPl || '').trim();
    const onScreen = String(clip.onScreenText || '').trim();
    const limit = getSceneWordLimits(clip.targetDurationSec);
    const rawWords = countSpokenWords(voice);
    const displayWords = countSpokenWords(normalizeVoiceoverForKaraokeDisplay(voice));
    const effectiveWords = Math.min(rawWords, Math.max(displayWords + 2, Math.round(rawWords * 0.8)));

    if (!voice && !onScreen) {
      errors.push(`Scena ${clip.index} nie ma ani tekstu lektora, ani napisów na ekranie.`);
    }

    if (effectiveWords > limit.hardWarnWords + 10) {
      wordBudgetOk = false;
      errors.push(
        `Scena ${clip.index} ma ${rawWords} słów (zbyt długie na ujęcie ${limit.maxClipSec}s — skróć tekst lektora).`,
      );
    } else if (effectiveWords > limit.hardWarnWords + 2) {
      wordBudgetOk = false;
      warnings.push(
        `Scena ${clip.index} ma ${rawWords} słów (zalecane ≤${limit.idealMaxWords} słów dla ${limit.maxClipSec}s — tempo klipu i lektora zostanie automatycznie dopasowane).`,
      );
    }
  }

  let claimValidation: ClaimValidationReport | undefined;
  const hasEditorialCommercialContext = Boolean(
    params.schemaVersion ||
      (params.newsFacts && params.newsFacts.length > 0) ||
      params.structuredOffer !== undefined ||
      params.offerRelevance ||
      params.calculation !== undefined ||
      params.matchedOffer ||
      params.offerDecisionSnapshot ||
      params.clips.some(
        (c) =>
          Boolean(c.sceneRole) ||
          Boolean(c.dataOrigin) ||
          (Array.isArray(c.factIds) && c.factIds.length > 0) ||
          Boolean(c.offerId) ||
          Boolean(c.calculationId) ||
          Boolean(c.protectedConditionSummary),
      ),
  );

  if (hasEditorialCommercialContext) {
    const resolvedCtaMode: CtaDecisionMode =
      params.offerDecisionSnapshot?.ctaMode ??
      params.ctaMode ??
      (params.structuredOffer ? 'product_card' : 'category_or_calculator_card');
    const draftClips: StockSceneClip[] = params.clips.map((c) => ({
      index: c.index,
      startSec: 0,
      endSec: c.targetDurationSec || 3,
      targetDurationSec: c.targetDurationSec || 3,
      role:
        c.role === 'hook' ||
        c.role === 'fact' ||
        c.role === 'proof' ||
        c.role === 'context' ||
        c.role === 'payoff_cta'
          ? c.role
          : 'context',
      roleLabel: c.role || 'context',
      dataOrigin: c.dataOrigin,
      sceneRole: c.sceneRole,
      factIds: c.factIds,
      offerId: c.offerId,
      calculationId: c.calculationId,
      protectedFactNumbers: c.protectedFactNumbers,
      protectedConditionSummary: c.protectedConditionSummary,
      visualCriteriaPl: '',
      negativeExclusions: [],
      stockSearchQueries: { specific: '', metaphor: '', broad: '' },
      onScreenText: String(c.onScreenText || ''),
      voiceoverPl: String(c.voiceoverPl || ''),
      estimatedSpeechSec: c.targetDurationSec || 3,
      sourceLabel: c.sourceLabel,
    }));

    const syntheticSnapshot: OfferDecisionSnapshot | undefined =
      params.offerDecisionSnapshot ??
      (params.ctaMode
        ? {
            id: 'pre-render-qa-snapshot',
            ctaMode: resolvedCtaMode,
            ...(params.structuredOffer?.offer_id ? { offerId: params.structuredOffer.offer_id } : {}),
            fitScore: params.offerRelevance?.score ?? 0,
            thresholdApplied: 80,
            fitReason: 'Pre-render QA check',
            canonicalUrl: params.structuredOffer?.source_url || 'https://raport-finansowy24.pl',
            displayLabel: params.structuredOffer?.provider || 'RaportFinansowy24',
            displayBenefit: '',
            displayValue: '',
            displayCta: '',
            sourceVersion: 'pre-render',
            source: 'fallback',
            snapshotCreatedAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            isStale: false,
          }
        : undefined);

    const draftScript: GeneratedScript = {
      scriptTitle: params.scriptTitle || 'Short 9:16',
      sourceLabel: params.sourceLabel || 'Bankier.pl',
      totalDurationSec: Math.max(
        18,
        params.clips.reduce((acc, c) => acc + (c.targetDurationSec || 3), 0),
      ),
      hookAnalysis: {
        formulaUsed: params.hookFormula === 'ranking' ? 'list_tease' : params.hookFormula === 'warning' ? 'mistake_warning' : 'contrarian',
        formulaLabel: '',
        formatUsed: normalizeCanonicalVideoFormat(params.videoFormat) || 'edukacja_rozrywka',
        formatLabel: '',
        hookText: params.clips[0]?.onScreenText || '',
        wordCount: countSpokenWords(params.clips[0]?.voiceoverPl || ''),
        hasConcreteNumber: retentionQa.hookHasNumericToken,
        triggersUsed: Array.isArray(params.triggersUsed) ? params.triggersUsed : [],
        viralComplianceNote: '',
      },
      matchedOffer: params.matchedOffer ?? null,
      ...(syntheticSnapshot ? { offerDecisionSnapshot: syntheticSnapshot } : {}),
      clips: draftClips,
      fullVoiceoverPl: draftClips.map((c) => c.voiceoverPl).join(' '),
      socialMeta: params.socialMeta ?? {
        tiktok: { caption: '', hashtags: [] },
        youtubeShorts: { title: '', caption: '', hashtags: [] },
        instagramReels: { caption: '', hashtags: [] },
      },
      groundingSources: [],
      groundedFactsSummary: '',
      ...(params.schemaVersion ? { schemaVersion: params.schemaVersion } : {}),
      ...(params.newsFacts ? { newsFacts: params.newsFacts } : {}),
      ...(params.structuredOffer !== undefined ? { structuredOffer: params.structuredOffer } : {}),
      ...(params.offerRelevance ? { offerRelevance: params.offerRelevance } : {}),
      ...(params.calculation !== undefined ? { calculation: params.calculation } : {}),
    };

    claimValidation = validateEditorialCommercialClaims(draftScript, {
      requireAffiliateDisclosure:
        params.requireAffiliateDisclosure ??
        (resolvedCtaMode === 'product_card' && params.socialMeta !== undefined),
    });

    for (const issue of claimValidation.issues) {
      const formatted = `[${issue.code}] ${issue.message}`;
      if (issue.severity === 'critical') {
        if (!errors.includes(formatted)) errors.push(formatted);
      } else if (!warnings.includes(formatted)) {
        warnings.push(formatted);
      }
    }
  }

  // Final dedupe guard: claim validation and retention can legitimately
  // surface the same message; the gate must report each problem once.
  const uniqueErrors = [...new Set(errors)];
  const uniqueWarnings = [...new Set(warnings)].filter((w) => !uniqueErrors.includes(w));

  // Mandatory human step: automated QA cannot confirm semantic fit of stock
  // visuals, caption polish or audio/caption sync in the final MP4. The report
  // must always carry this warning so a rendered file is never published on
  // metadata alone — a human has to play it and check hook, visuals, captions
  // and CTA against the storyboard (sync stays an impression until compared).
  const manualReviewWarning =
    'Wymagane ręczne obejrzenie gotowego MP4 przed publikacją: sprawdź zgodność stocków z narracją, napisy i synchronizację audio/napisów oraz CTA. Metadane nie potwierdzają dopasowania semantycznego.';
  if (!uniqueWarnings.includes(manualReviewWarning) && !uniqueErrors.includes(manualReviewWarning)) {
    uniqueWarnings.push(manualReviewWarning);
  }

  const status =
    uniqueErrors.length > 0 ? 'blocked' : uniqueWarnings.length > 0 ? 'review' : 'pass';

  return {
    status,
    warnings: uniqueWarnings,
    errors: uniqueErrors,
    noDuplicateSentences,
    wordBudgetOk,
    retentionQa,
    ...(claimValidation ? { claimValidation } : {}),
  };
}

const POLISH_SPOKEN_ONES: Record<string, number> = {
  zero: 0,
  zera: 0,
  jeden: 1,
  jedna: 1,
  jedno: 1,
  jednego: 1,
  jednej: 1,
  jednym: 1,
  dwa: 2,
  dwie: 2,
  dwóch: 2,
  dwoch: 2,
  dwóm: 2,
  dwoma: 2,
  trzy: 3,
  trzech: 3,
  trzem: 3,
  trzema: 3,
  cztery: 4,
  czterech: 4,
  czterem: 4,
  czterema: 4,
  pięć: 5,
  piec: 5,
  pięciu: 5,
  pięcioma: 5,
  sześć: 6,
  szesc: 6,
  sześciu: 6,
  sześcioma: 6,
  siedem: 7,
  siedmiu: 7,
  siedmioma: 7,
  osiem: 8,
  ośmiu: 8,
  osmiu: 8,
  ośmioma: 8,
  dziewięć: 9,
  dziewiec: 9,
  dziewięciu: 9,
  dziewięcioma: 9,
};

const POLISH_SPOKEN_TEENS: Record<string, number> = {
  dziesięć: 10,
  dziesiec: 10,
  dziesięciu: 10,
  jedenaście: 11,
  jedenascie: 11,
  jedenastu: 11,
  dwanaście: 12,
  dwanascie: 12,
  dwunastu: 12,
  trzynaście: 13,
  trzynascie: 13,
  trzynastu: 13,
  czternaście: 14,
  czternascie: 14,
  czternastu: 14,
  piętnaście: 15,
  pietnascie: 15,
  piętnastu: 15,
  szesnaście: 16,
  szesnascie: 16,
  szesnastu: 16,
  siedemnaście: 17,
  siedemnascie: 17,
  siedemnastu: 17,
  osiemnaście: 18,
  osiemnascie: 18,
  osiemnastu: 18,
  dziewiętnaście: 19,
  dziewietnascie: 19,
  dziewiętnastu: 19,
};

const POLISH_SPOKEN_TENS: Record<string, number> = {
  dwadzieścia: 20,
  dwadziescia: 20,
  dwudziestu: 20,
  trzydzieści: 30,
  trzydziesci: 30,
  trzydziestu: 30,
  czterdzieści: 40,
  czterdziesci: 40,
  czterdziestu: 40,
  pięćdziesiąt: 50,
  piecdziesiat: 50,
  pięćdziesięciu: 50,
  sześćdziesiąt: 60,
  szescdziesiat: 60,
  sześćdziesięciu: 60,
  siedemdziesiąt: 70,
  siedemdziesiat: 70,
  siedemdziesięciu: 70,
  osiemdziesiąt: 80,
  osiemdziesiat: 80,
  osiemdziesięciu: 80,
  dziewięćdziesiąt: 90,
  dziewiecdziesiat: 90,
  dziewięćdziesięciu: 90,
};

const POLISH_SPOKEN_HUNDREDS: Record<string, number> = {
  sto: 100,
  stu: 100,
  dwieście: 200,
  dwiescie: 200,
  dwustu: 200,
  trzysta: 300,
  trzystu: 300,
  czterysta: 400,
  czterystu: 400,
  pięćset: 500,
  piecset: 500,
  pięciuset: 500,
  sześćset: 600,
  szescset: 600,
  sześciuset: 600,
  siedemset: 700,
  siedemsetu: 700,
  siedmiuset: 700,
  osiemset: 800,
  osiemsetu: 800,
  ośmiuset: 800,
  dziewięćset: 900,
  dziewiecset: 900,
  dziewięciuset: 900,
};

const POLISH_THOUSAND_WORDS = new Set([
  'tysiąc',
  'tysiac',
  'tysiąca',
  'tysiaca',
  'tysiące',
  'tysiace',
  'tysięcy',
  'tysiecy',
  'tysiącach',
  'tysiącami',
  'tysiącowi',
]);

const POLISH_MILLION_WORDS = new Set([
  'milion',
  'miliona',
  'miliony',
  'milionów',
  'milionow',
  'milionach',
  'milionami',
]);

const POLISH_CURRENCY_WORDS = new Set([
  'zł',
  'zl',
  'złoty',
  'zloty',
  'złotego',
  'zlotego',
  'złote',
  'zlote',
  'złotych',
  'zlotych',
  'złotymi',
  'pln',
]);

const POLISH_PERCENT_WORDS = new Set([
  'procent',
  'procenta',
  'procentów',
  'procentow',
  'procentach',
  'procentami',
  'proc',
]);

const POLISH_UNIT_AFTER_SMALL_NUMBER = new Set([
  ...POLISH_CURRENCY_WORDS,
  ...POLISH_PERCENT_WORDS,
  'lat',
  'lata',
  'rok',
  'roku',
  'miesięcy',
  'miesiecy',
  'miesiące',
  'miesiace',
  'miesiąc',
  'dni',
  'dzień',
  'banków',
  'bankow',
  'banki',
  'ofert',
  'oferty',
]);

const POLISH_SPOKEN_ORDINAL_ONES: Record<string, number> = {
  pierwszy: 1,
  pierwsza: 1,
  pierwsze: 1,
  pierwszego: 1,
  pierwszej: 1,
  pierwszemu: 1,
  pierwszym: 1,
  pierwszą: 1,
  drugi: 2,
  druga: 2,
  drugie: 2,
  drugiego: 2,
  drugiej: 2,
  drugiemu: 2,
  drugim: 2,
  drugą: 2,
  trzeci: 3,
  trzecia: 3,
  trzecie: 3,
  trzeciego: 3,
  trzeciej: 3,
  trzeciemu: 3,
  trzecim: 3,
  trzecią: 3,
  czwarty: 4,
  czwarta: 4,
  czwarte: 4,
  czwartego: 4,
  czwartej: 4,
  czwartemu: 4,
  czwartym: 4,
  czwartą: 4,
  piąty: 5,
  piaty: 5,
  piąta: 5,
  piata: 5,
  piąte: 5,
  piate: 5,
  piątego: 5,
  piatego: 5,
  piątej: 5,
  piatej: 5,
  piątemu: 5,
  piatemu: 5,
  piątym: 5,
  piatym: 5,
  piątą: 5,
  piatą: 5,
  szósty: 6,
  szosty: 6,
  szósta: 6,
  szosta: 6,
  szóste: 6,
  szoste: 6,
  szóstego: 6,
  szostego: 6,
  szóstej: 6,
  szostej: 6,
  szóstemu: 6,
  szostemu: 6,
  szóstym: 6,
  szostym: 6,
  szóstą: 6,
  szostą: 6,
  siódmy: 7,
  siodmy: 7,
  siódma: 7,
  siodma: 7,
  siódme: 7,
  siodme: 7,
  siódmego: 7,
  siodmego: 7,
  siódmej: 7,
  siodmej: 7,
  siódmemu: 7,
  siodmemu: 7,
  siódmym: 7,
  siodmym: 7,
  siódmą: 7,
  siodmą: 7,
  ósmy: 8,
  osmy: 8,
  ósma: 8,
  osma: 8,
  ósme: 8,
  osme: 8,
  ósmego: 8,
  osmego: 8,
  ósmej: 8,
  osmej: 8,
  ósmemu: 8,
  osmemu: 8,
  ósmym: 8,
  osmym: 8,
  ósmą: 8,
  osmą: 8,
  dziewiąty: 9,
  dziewiaty: 9,
  dziewiąta: 9,
  dziewiata: 9,
  dziewiąte: 9,
  dziewiate: 9,
  dziewiątego: 9,
  dziewiatego: 9,
  dziewiątej: 9,
  dziewiatej: 9,
  dziewiątemu: 9,
  dziewiatemu: 9,
  dziewiątym: 9,
  dziewiatym: 9,
  dziewiątą: 9,
  dziewiatą: 9,
};

const POLISH_SPOKEN_ORDINAL_TEENS: Record<string, number> = {
  dziesiąty: 10,
  dziesiaty: 10,
  dziesiąta: 10,
  dziesiąte: 10,
  dziesiątego: 10,
  dziesiatego: 10,
  dziesiątej: 10,
  dziesiątym: 10,
  dziesiatym: 10,
  dziesiątą: 10,
  jedenasty: 11,
  jedenasta: 11,
  jedenaste: 11,
  jedenastego: 11,
  jedenastej: 11,
  jedenastym: 11,
  jedenastą: 11,
  dwunasty: 12,
  dwunasta: 12,
  dwunaste: 12,
  dwunastego: 12,
  dwunastej: 12,
  dwunastym: 12,
  dwunastą: 12,
  trzynasty: 13,
  trzynasta: 13,
  trzynaste: 13,
  trzynastego: 13,
  trzynastej: 13,
  trzynastym: 13,
  trzynastą: 13,
  czternasty: 14,
  czternasta: 14,
  czternaste: 14,
  czternastego: 14,
  czternastej: 14,
  czternastym: 14,
  czternastą: 14,
  piętnasty: 15,
  pietnasty: 15,
  piętnasta: 15,
  piętnaste: 15,
  piętnastego: 15,
  pietnastego: 15,
  piętnastej: 15,
  piętnastym: 15,
  pietnastym: 15,
  piętnastą: 15,
  szesnasty: 16,
  szesnasta: 16,
  szesnaste: 16,
  szesnastego: 16,
  szesnastej: 16,
  szesnastym: 16,
  szesnastą: 16,
  siedemnasty: 17,
  siedemnasta: 17,
  siedemnaste: 17,
  siedemnastego: 17,
  siedemnastej: 17,
  siedemnastym: 17,
  siedemnastą: 17,
  osiemnasty: 18,
  osiemnasta: 18,
  osiemnaste: 18,
  osiemnastego: 18,
  osiemnastej: 18,
  osiemnastym: 18,
  osiemnastą: 18,
  dziewiętnasty: 19,
  dziewietnasty: 19,
  dziewiętnasta: 19,
  dziewiętnaste: 19,
  dziewiętnastego: 19,
  dziewietnastego: 19,
  dziewiętnastej: 19,
  dziewiętnastym: 19,
  dziewietnastym: 19,
  dziewiętnastą: 19,
};

const POLISH_SPOKEN_ORDINAL_TENS: Record<string, number> = {
  dwudziesty: 20,
  dwudziesta: 20,
  dwudzieste: 20,
  dwudziestego: 20,
  dwudziestej: 20,
  dwudziestemu: 20,
  dwudziestym: 20,
  dwudziestą: 20,
  trzydziesty: 30,
  trzydziesta: 30,
  trzydzieste: 30,
  trzydziestego: 30,
  trzydziestej: 30,
  trzydziestemu: 30,
  trzydziestym: 30,
  trzydziestą: 30,
  czterdziesty: 40,
  czterdziesta: 40,
  czterdzieste: 40,
  czterdziestego: 40,
  czterdziestej: 40,
  czterdziestemu: 40,
  czterdziestym: 40,
  czterdziestą: 40,
  pięćdziesiąty: 50,
  piecdziesiaty: 50,
  pięćdziesiąta: 50,
  pięćdziesiąte: 50,
  pięćdziesiątego: 50,
  piecdziesiatego: 50,
  pięćdziesiątej: 50,
  pięćdziesiątym: 50,
  piecdziesiatym: 50,
  pięćdziesiątą: 50,
  sześćdziesiąty: 60,
  szescdziesiaty: 60,
  sześćdziesiąta: 60,
  sześćdziesiąte: 60,
  sześćdziesiątego: 60,
  szescdziesiatego: 60,
  sześćdziesiątej: 60,
  sześćdziesiątym: 60,
  szescdziesiatym: 60,
  sześćdziesiątą: 60,
  siedemdziesiąty: 70,
  siedemdziesiata: 70,
  siedemdziesiąta: 70,
  siedemdziesiąte: 70,
  siedemdziesiątego: 70,
  siedemdziesiatego: 70,
  siedemdziesiątej: 70,
  siedemdziesiątym: 70,
  siedemdziesiatym: 70,
  siedemdziesiątą: 70,
  osiemdziesiąty: 80,
  osiemdziesiata: 80,
  osiemdziesiąta: 80,
  osiemdziesiąte: 80,
  osiemdziesiątego: 80,
  osiemdziesiatego: 80,
  osiemdziesiątej: 80,
  osiemdziesiątym: 80,
  osiemdziesiatym: 80,
  osiemdziesiątą: 80,
  dziewięćdziesiąty: 90,
  dziewiecdziesiaty: 90,
  dziewięćdziesiąta: 90,
  dziewięćdziesiąte: 90,
  dziewięćdziesiątego: 90,
  dziewiecdziesiatego: 90,
  dziewięćdziesiątej: 90,
  dziewięćdziesiątym: 90,
  dziewiecdziesiatym: 90,
  dziewięćdziesiątą: 90,
};

const POLISH_TWO_THOUSAND_ORDINAL_WORDS = new Set([
  'dwutysięczny',
  'dwutysieczny',
  'dwutysięcznego',
  'dwutysiecznego',
  'dwutysięcznej',
  'dwutysiecznej',
  'dwutysięcznemu',
  'dwutysięcznym',
  'dwutysiecznym',
  'dwutysięczną',
  'dwutysięcznych',
]);

function getPolishNumberWordValue(
  word: string,
): { value: number; isOrdinal: boolean } | null {
  if (word in POLISH_SPOKEN_ONES) {
    return { value: POLISH_SPOKEN_ONES[word], isOrdinal: false };
  }
  if (word in POLISH_SPOKEN_TEENS) {
    return { value: POLISH_SPOKEN_TEENS[word], isOrdinal: false };
  }
  if (word in POLISH_SPOKEN_TENS) {
    return { value: POLISH_SPOKEN_TENS[word], isOrdinal: false };
  }
  if (word in POLISH_SPOKEN_HUNDREDS) {
    return { value: POLISH_SPOKEN_HUNDREDS[word], isOrdinal: false };
  }
  if (word in POLISH_SPOKEN_ORDINAL_ONES) {
    return { value: POLISH_SPOKEN_ORDINAL_ONES[word], isOrdinal: true };
  }
  if (word in POLISH_SPOKEN_ORDINAL_TEENS) {
    return { value: POLISH_SPOKEN_ORDINAL_TEENS[word], isOrdinal: true };
  }
  if (word in POLISH_SPOKEN_ORDINAL_TENS) {
    return { value: POLISH_SPOKEN_ORDINAL_TENS[word], isOrdinal: true };
  }
  return null;
}

function formatCompactDisplayNumber(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  const rounded = Math.round(value * 100) / 100;
  const intPart = Math.trunc(rounded);
  const fracPart = Math.round((rounded - intPart) * 100);
  const intStr =
    Math.abs(intPart) >= 10000
      ? String(intPart).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00A0')
      : String(intPart);
  if (fracPart === 0) return intStr;
  const fracStr = String(fracPart).padStart(2, '0').replace(/0+$/, '');
  return `${intStr},${fracStr}`;
}

export function normalizeVoiceoverForKaraokeDisplay(rawText: string): string {
  let text = String(rawText || '').replace(/[ \t\r\n]+/g, ' ').trim();
  if (!text) return '';

  // 1. Replace spoken domain names with crisp URL notation
  text = text
    .replace(
      /\braport[\s-]+finansowy[\s-]+(?:dwadzie[sś]cia[\s-]+cztery|24)[\s-]+kropka[\s-]+pl\b/gi,
      'raport-finansowy24.pl',
    )
    .replace(
      /\braport[\s-]+finansowy[\s-]+(?:24|dwadzie[sś]cia[\s-]+cztery)\s*\.\s*pl\b/gi,
      'raport-finansowy24.pl',
    )
    .replace(/\b([a-z0-9-]+)\s+kropka\s+(pl|com|eu|org|net)\b/gi, '$1.$2');

  // 2. Parse Polish spoken numbers & ordinal years into crisp Shorts digits + units (keeping small standalone words/ordinals like "jeden błąd", "w pierwszym kroku" natural)
  const rawTokens = text.split(' ').filter(Boolean);
  const out: string[] = [];

  let i = 0;
  while (i < rawTokens.length) {
    const cleanWord = (idx: number): { word: string; trail: string } => {
      const tok = rawTokens[idx] ?? '';
      const m = tok.match(/^([^\p{L}\p{N}]*)([\p{L}\p{N}-]+?)([.,!?;:…]*)$/u);
      if (!m) return { word: tok.toLocaleLowerCase('pl-PL'), trail: '' };
      return {
        word: m[2].toLocaleLowerCase('pl-PL'),
        trail: m[3] || '',
      };
    };

    const first = cleanWord(i);

    // Handle "pół procenta" -> "0,5%"
    if (
      (first.word === 'pół' || first.word === 'pol') &&
      !first.trail &&
      i + 1 < rawTokens.length
    ) {
      const next = cleanWord(i + 1);
      if (POLISH_PERCENT_WORDS.has(next.word)) {
        out.push(`0,5%${next.trail}`);
        i += 2;
        continue;
      }
      if (POLISH_THOUSAND_WORDS.has(next.word)) {
        let consumed = 2;
        let finalTrail = next.trail;
        let suffix = '';
        if (!finalTrail && i + 2 < rawTokens.length) {
          const u = cleanWord(i + 2);
          if (POLISH_CURRENCY_WORDS.has(u.word)) {
            suffix = '\u00A0zł';
            finalTrail = u.trail;
            consumed = 3;
          }
        }
        out.push(`500${suffix}${finalTrail}`);
        i += consumed;
        continue;
      }
    }

    // Handle digit + multiplier word like "50 tysięcy" / "5 milionów" so multiplier isn't parsed standalone as "1000"
    if (/^\d+(?:[.,]\d+)?$/.test(first.word) && !first.trail && i + 1 < rawTokens.length) {
      const next = cleanWord(i + 1);
      if (POLISH_THOUSAND_WORDS.has(next.word)) {
        out.push(`${rawTokens[i]}\u00A0tys.${next.trail}`);
        i += 2;
        continue;
      }
      if (POLISH_MILLION_WORDS.has(next.word)) {
        out.push(`${rawTokens[i]}\u00A0mln${next.trail}`);
        i += 2;
        continue;
      }
    }

    const firstVal = getPolishNumberWordValue(first.word);
    // Only treat singular "tysiąc"/"milion" (or 2000 ordinals) as standalone multiplier starts;
    // plural "tysiące"/"tysięcy"/"miliony"/"milionów" without preceding numeral are qualitative nouns ("tracisz tysiące!").
    const isSingularStandaloneMultiplier =
      first.word === 'tysiąc' ||
      first.word === 'tysiac' ||
      first.word === 'tysiąca' ||
      first.word === 'tysiaca' ||
      first.word === 'milion' ||
      first.word === 'miliona' ||
      POLISH_TWO_THOUSAND_ORDINAL_WORDS.has(first.word);

    if (firstVal === null && !isSingularStandaloneMultiplier) {
      out.push(rawTokens[i]);
      i += 1;
      continue;
    }

    let j = i;
    let total = 0;
    let currentGroup = 0;
    let wordCount = 0;
    let hasMultiplier = false;
    let hasHalf = false;
    let hasMillion = false;
    let hasOrdinalWord = false;
    let lastTrail = '';
    let parseStoppedOnTrail = false;

    while (j < rawTokens.length && !parseStoppedOnTrail) {
      const cur = cleanWord(j);

      // Handle "i pół" (e.g., "pięć i pół", "dwa i pół tysiąca")
      if (
        cur.word === 'i' &&
        !cur.trail &&
        j + 1 < rawTokens.length &&
        (cleanWord(j + 1).word === 'pół' || cleanWord(j + 1).word === 'pol')
      ) {
        const halfTok = cleanWord(j + 1);
        hasHalf = true;
        currentGroup += 0.5;
        wordCount += 2;
        lastTrail = halfTok.trail;
        j += 2;
        if (lastTrail) parseStoppedOnTrail = true;
        continue;
      }

      // Handle "i <n> dziesiątych / setnych" (e.g., "jeden i osiem dziesiątych procenta" -> "1,8%", "dziewięć i piętnaście setnych" -> "9,15")
      if (cur.word === 'i' && !cur.trail && (currentGroup > 0 || wordCount > 0) && j + 2 < rawTokens.length) {
        let k = j + 1;
        let fracVal = 0;
        let fracWords = 0;
        let fracStopped = false;
        while (k < rawTokens.length && k <= j + 4 && !fracStopped) {
          const fTok = cleanWord(k);
          const fParsed = getPolishNumberWordValue(fTok.word);
          if (!fParsed || fParsed.isOrdinal) break;
          fracVal += fParsed.value;
          fracWords += 1;
          if (fTok.trail) fracStopped = true;
          k += 1;
        }
        if (fracWords > 0 && !fracStopped && k < rawTokens.length) {
          const denomTok = cleanWord(k);
          const isTenths = /^(?:dziesi[aą]t(?:ych|ej|a|e)|dziesiat(?:ych|ej|a|e))$/i.test(denomTok.word);
          const isHundredths = /^setn(?:ych|ej|a|e)$/i.test(denomTok.word);
          const divisor = isTenths ? 10 : isHundredths ? 100 : 0;
          if (divisor > 0 && fracVal >= 0 && fracVal < divisor) {
            hasHalf = true;
            currentGroup += fracVal / divisor;
            wordCount += k - j + 1;
            lastTrail = denomTok.trail;
            j = k + 1;
            if (lastTrail) parseStoppedOnTrail = true;
            continue;
          }
        }
      }

      // Handle "przecinek" decimal (e.g. "pięć przecinek dwadzieścia pięć", "pięć przecinek zero pięć")
      if (cur.word === 'przecinek' && !cur.trail && j + 1 < rawTokens.length) {
        let leadingZeros = '';
        let k = j + 1;
        let decVal = 0;
        let decTrail = '';
        let seenNonZero = false;
        while (k < rawTokens.length) {
          const dTok = cleanWord(k);
          const dParsed = getPolishNumberWordValue(dTok.word);
          if (dParsed === null) break;
          if (dParsed.value === 0 && !seenNonZero) {
            leadingZeros += '0';
          } else {
            seenNonZero = true;
            decVal += dParsed.value;
          }
          decTrail = dTok.trail;
          k += 1;
          if (decTrail) break;
        }
        if (k > j + 1) {
          const decDigits = `${leadingZeros}${seenNonZero ? String(decVal) : ''}`;
          const fraction = Number(`0.${decDigits || '0'}`);
          currentGroup += Number.isFinite(fraction) ? fraction : 0;
          wordCount += k - j;
          lastTrail = decTrail;
          j = k;
          if (lastTrail) parseStoppedOnTrail = true;
          continue;
        }
      }

      if (POLISH_TWO_THOUSAND_ORDINAL_WORDS.has(cur.word)) {
        total += currentGroup > 0 ? currentGroup * 2000 : 2000;
        currentGroup = 0;
        hasMultiplier = true;
        hasOrdinalWord = true;
        wordCount += 1;
        lastTrail = cur.trail;
        j += 1;
        if (lastTrail) parseStoppedOnTrail = true;
        continue;
      }

      if (POLISH_THOUSAND_WORDS.has(cur.word)) {
        const factor = currentGroup > 0 ? currentGroup : 1;
        total += factor * 1000;
        currentGroup = 0;
        hasMultiplier = true;
        wordCount += 1;
        lastTrail = cur.trail;
        j += 1;
        if (lastTrail) parseStoppedOnTrail = true;
        continue;
      }

      if (POLISH_MILLION_WORDS.has(cur.word)) {
        const factor = currentGroup > 0 ? currentGroup : 1;
        total += factor;
        currentGroup = 0;
        hasMillion = true;
        hasMultiplier = true;
        wordCount += 1;
        lastTrail = cur.trail;
        j += 1;
        if (lastTrail) parseStoppedOnTrail = true;
        continue;
      }

      const parsed = getPolishNumberWordValue(cur.word);
      if (parsed !== null) {
        currentGroup += parsed.value;
        if (parsed.isOrdinal) hasOrdinalWord = true;
        wordCount += 1;
        lastTrail = cur.trail;
        j += 1;
        if (lastTrail) parseStoppedOnTrail = true;
        continue;
      }

      break;
    }

    total += currentGroup;

    // Check trailing unit if no punctuation interrupted the number phrase
    let unitSuffix = '';
    let hasRelevantUnit = false;
    let hasCurrencyOrPercentUnit = false;
    if (!lastTrail && j < rawTokens.length) {
      const nextTok = cleanWord(j);
      if (POLISH_PERCENT_WORDS.has(nextTok.word)) {
        unitSuffix = '%';
        hasRelevantUnit = true;
        hasCurrencyOrPercentUnit = true;
        lastTrail = nextTok.trail;
        j += 1;
      } else if (POLISH_CURRENCY_WORDS.has(nextTok.word)) {
        unitSuffix = hasMillion ? '\u00A0mln\u00A0zł' : '\u00A0zł';
        hasRelevantUnit = true;
        hasCurrencyOrPercentUnit = true;
        lastTrail = nextTok.trail;
        j += 1;
      } else if (POLISH_UNIT_AFTER_SMALL_NUMBER.has(nextTok.word)) {
        hasRelevantUnit = true;
      }
    } else if (hasMillion) {
      unitSuffix = '\u00A0mln';
    }

    // Keep small standalone Polish ordinals natural ("w pierwszym kroku", "drugiego dnia", "w trzecim banku"),
    // while converting ordinal years & compound ordinals ("2026 roku", "2025", "dwudziestego szóstego").
    const shouldConvert = hasOrdinalWord
      ? total >= 100 || (total >= 20 && wordCount >= 2) || hasCurrencyOrPercentUnit
      : hasMultiplier ||
        hasHalf ||
        hasRelevantUnit ||
        wordCount >= 2 ||
        total >= 10;

    if (!shouldConvert || wordCount === 0) {
      out.push(rawTokens[i]);
      i += 1;
      continue;
    }

    out.push(`${formatCompactDisplayNumber(total)}${unitSuffix}${lastTrail}`);
    i = j;
  }

  return out.join(' ');
}
