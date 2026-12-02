import { type StockSceneClip, type VideoAssemblyQaReport } from '../types.ts';

export interface SceneWordLimit {
  idealMaxWords: number;
  hardWarnWords: number;
  maxClipSec: number;
}

export function getSceneWordLimits(targetDurationSec?: number): SceneWordLimit {
  const sec = Number.isFinite(targetDurationSec) && (targetDurationSec ?? 0) > 0
    ? Math.max(2, Math.min(8, Number(targetDurationSec)))
    : 3.8;
  const idealMaxWords = Math.max(6, Math.round(sec * 2.55));
  const hardWarnWords = Math.max(idealMaxWords + 3, Math.round(sec * 3.1 + 2));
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
  return Number((words / 2.45).toFixed(1));
}

function normalizeSentenceForDedup(raw: string): string {
  return raw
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

    const limit = getSceneWordLimits(clip.targetDurationSec);
    const words = cleanedVoice.split(/\s+/).filter(Boolean);
    if (words.length > limit.hardWarnWords + 5) {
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
  }>;
}): Pick<VideoAssemblyQaReport, 'status' | 'warnings' | 'errors'> & {
  noDuplicateSentences: boolean;
  wordBudgetOk: boolean;
} {
  const warnings: string[] = [];
  const errors: string[] = [];

  if (params.clips.length === 0) {
    errors.push('Brak scen do złożenia filmu.');
  }

  const duplicates = findDuplicateVoiceoverSentences(params.clips);
  const noDuplicateSentences = duplicates.length === 0;
  if (!noDuplicateSentences) {
    errors.push(
      `Wykryto powtórzone zdanie lektora (Scena ${duplicates[0].clipIndex}: „${duplicates[0].sentence}”). Usuń duplikat przed montażem.`,
    );
  }

  let wordBudgetOk = true;
  for (const clip of params.clips) {
    const voice = String(clip.voiceoverPl || '').trim();
    const onScreen = String(clip.onScreenText || '').trim();
    const limit = getSceneWordLimits(clip.targetDurationSec);
    const words = countSpokenWords(voice);

    if (!voice && !onScreen) {
      errors.push(`Scena ${clip.index} nie ma ani tekstu lektora, ani napisów na ekranie.`);
    }

    if (words > limit.hardWarnWords + 9) {
      wordBudgetOk = false;
      errors.push(
        `Scena ${clip.index} ma ${words} słów (zbyt długie na ujęcie ${limit.maxClipSec}s — skróć do maks. ${limit.idealMaxWords}–${limit.hardWarnWords} słów).`,
      );
    } else if (words > limit.hardWarnWords) {
      wordBudgetOk = false;
      warnings.push(
        `Scena ${clip.index} ma ${words} słów (zalecane ≤${limit.idealMaxWords} słów dla ${limit.maxClipSec}s — klip zostanie dynamicznie dopasowany do tempa lektora).`,
      );
    }
  }

  const status =
    errors.length > 0 ? 'blocked' : warnings.length > 0 ? 'review' : 'pass';

  return {
    status,
    warnings,
    errors,
    noDuplicateSentences,
    wordBudgetOk,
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

function getPolishNumberWordValue(word: string): number | null {
  if (word in POLISH_SPOKEN_ONES) return POLISH_SPOKEN_ONES[word];
  if (word in POLISH_SPOKEN_TEENS) return POLISH_SPOKEN_TEENS[word];
  if (word in POLISH_SPOKEN_TENS) return POLISH_SPOKEN_TENS[word];
  if (word in POLISH_SPOKEN_HUNDREDS) return POLISH_SPOKEN_HUNDREDS[word];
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

  // 2. Parse Polish spoken numbers into crisp Shorts digits + units (keeping small standalone words like "jeden błąd" natural)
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

    const firstVal = getPolishNumberWordValue(first.word);
    const startsWithMultiplier =
      POLISH_THOUSAND_WORDS.has(first.word) || POLISH_MILLION_WORDS.has(first.word);

    if (firstVal === null && !startsWithMultiplier) {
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

      // Handle "przecinek" decimal (e.g. "pięć przecinek dwadzieścia pięć", "pięć przecinek zero pięć")
      if (cur.word === 'przecinek' && !cur.trail && j + 1 < rawTokens.length) {
        let leadingZeros = '';
        let k = j + 1;
        let decVal = 0;
        let decTrail = '';
        let seenNonZero = false;
        while (k < rawTokens.length) {
          const dTok = cleanWord(k);
          const dVal = getPolishNumberWordValue(dTok.word);
          if (dVal === null) break;
          if (dVal === 0 && !seenNonZero) {
            leadingZeros += '0';
          } else {
            seenNonZero = true;
            decVal += dVal;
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

      const v = getPolishNumberWordValue(cur.word);
      if (v !== null) {
        currentGroup += v;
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
    if (!lastTrail && j < rawTokens.length) {
      const nextTok = cleanWord(j);
      if (POLISH_PERCENT_WORDS.has(nextTok.word)) {
        unitSuffix = '%';
        hasRelevantUnit = true;
        lastTrail = nextTok.trail;
        j += 1;
      } else if (POLISH_CURRENCY_WORDS.has(nextTok.word)) {
        unitSuffix = hasMillion ? '\u00A0mln\u00A0zł' : '\u00A0zł';
        hasRelevantUnit = true;
        lastTrail = nextTok.trail;
        j += 1;
      } else if (POLISH_UNIT_AFTER_SMALL_NUMBER.has(nextTok.word)) {
        hasRelevantUnit = true;
      }
    } else if (hasMillion) {
      unitSuffix = '\u00A0mln';
    }

    const shouldConvert =
      hasMultiplier ||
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
