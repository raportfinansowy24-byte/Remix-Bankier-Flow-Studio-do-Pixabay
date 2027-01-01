#!/usr/bin/env node
/**
 * Bramka jakości dla planu Shorta 9:16 (raport-finansowy24.pl).
 *
 * Użycie:
 *   node scripts/gate-short.mjs <sciezka-do-scen.json>
 *
 * Kody wyjścia:
 *   0 — PASS (wszystkie reguły spełnione; ewentualne ostrzeżenia z validate_plan.py)
 *   1 — FAIL (lista kodów błędów)
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_HOOK_WORDS = 14;
const DOMAIN_RE = /raport-finansowy24\.pl|raport\s+finansowy\s+dwadzieścia\s+cztery\s+kropka\s+pl/i;
const CLICKBAIT_STOP_RE = /^\s*["'„»(]*stop(?:\s*[!:.,—–-]|\s+)/iu;
const VALIDATE_PLAN_PATH = path.resolve(
  '.claude/skills/viral-shorts-director/scripts/validate_plan.py',
);

function countWords(text) {
  return String(text || '')
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

function getTtsText(scene) {
  if (!scene || typeof scene !== 'object') return '';
  return String(
    scene.voiceoverPl ??
      scene.voiceover_text ??
      scene.ttsText ??
      scene.narration ??
      '',
  ).trim();
}

function getHookText(plan, firstScene) {
  const topHook =
    plan && !Array.isArray(plan) && typeof plan.hook === 'string'
      ? plan.hook.trim()
      : '';
  if (topHook) return topHook;
  return (
    getTtsText(firstScene) ||
    String(firstScene?.onScreenText || '').trim()
  );
}

function getVisualDescription(scene) {
  if (!scene || typeof scene !== 'object') return '';
  if (scene.visualMode === 'data_visual') {
    const svg = String(scene.visualSvg || '').trim();
    if (svg.startsWith('<svg')) return svg;
  }
  const q = scene.stockSearchQueries;
  if (typeof q === 'string' && q.trim()) return q.trim();
  if (q && typeof q === 'object') {
    for (const key of ['specific', 'metaphor', 'broad', 'polishQuery']) {
      if (typeof q[key] === 'string' && q[key].trim()) return q[key].trim();
    }
  }
  for (const field of ['visualQuery', 'pixabayQuery', 'visualCriteriaPl', 'visualPrompt']) {
    if (typeof scene[field] === 'string' && scene[field].trim()) {
      return scene[field].trim();
    }
  }
  return '';
}

function findCtaDomainPresence(plan, scenes) {
  const candidates = [];
  if (plan && !Array.isArray(plan)) {
    for (const key of ['cta', 'ctaText', 'ctaOnScreenText', 'ctaUrl', 'canonicalUrl']) {
      if (typeof plan[key] === 'string' && plan[key].trim()) {
        candidates.push(plan[key].trim());
      }
    }
    if (plan.offerDecisionSnapshot?.canonicalUrl) {
      candidates.push(String(plan.offerDecisionSnapshot.canonicalUrl));
    }
    if (plan.endCard?.ctaDomainText) {
      candidates.push(String(plan.endCard.ctaDomainText));
    }
    if (plan.conversionContext?.canonicalUrl) {
      candidates.push(String(plan.conversionContext.canonicalUrl));
    }
  }
  const lastScene = scenes[scenes.length - 1];
  if (lastScene) {
    for (const text of [
      getTtsText(lastScene),
      String(lastScene.onScreenText || ''),
      String(lastScene.ctaText || ''),
    ]) {
      if (text.trim()) candidates.push(text.trim());
    }
  }
  const nonEmpty = candidates.some((s) => s.length > 0);
  if (
    plan &&
    !Array.isArray(plan) &&
    plan.ctaMode === 'neutral_cta' &&
    nonEmpty
  ) {
    return true;
  }
  const hasDomain = candidates.some((s) => DOMAIN_RE.test(s));
  return nonEmpty && hasDomain;
}

function runOptionalPythonValidator(inputPath, plan, scenes, hookText) {
  if (!fs.existsSync(VALIDATE_PLAN_PATH)) {
    return { skipped: true, reason: 'validate_plan.py not found' };
  }
  const pyCheck = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (pyCheck.error || pyCheck.status !== 0) {
    return { skipped: true, reason: 'python3 unavailable' };
  }

  let targetPath = inputPath;
  let tempPath = null;
  const needsNormalization =
    Array.isArray(plan) ||
    !Array.isArray(plan.scenes) ||
    typeof plan.hook !== 'string';

  if (needsNormalization) {
    const normalized = {
      hook: hookText,
      scenes: scenes.map((s, idx) => ({
        ...s,
        index: Number.isInteger(s?.index) ? s.index : idx + 1,
        duration: Number(s?.duration ?? s?.targetDurationSec ?? 0),
        voiceoverPl: getTtsText(s),
      })),
      facts: !Array.isArray(plan) && Array.isArray(plan.facts) ? plan.facts : [],
    };
    tempPath = path.join(os.tmpdir(), `gate-short-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(tempPath, JSON.stringify(normalized, null, 2), 'utf8');
    targetPath = tempPath;
  }

  try {
    const res = spawnSync('python3', [VALIDATE_PLAN_PATH, targetPath], {
      encoding: 'utf8',
    });
    const stdout = (res.stdout || '').trim();
    const stderr = (res.stderr || '').trim();
    let parsed = null;
    if (stdout) {
      try {
        parsed = JSON.parse(stdout);
      } catch {
        parsed = null;
      }
    }
    if (res.error) {
      return {
        skipped: false,
        ok: false,
        error: `validate_plan.py execution error: ${res.error.message}`,
      };
    }
    // validate_plan.py exit codes: 0=PASS, 1=WARN, 2=FAIL (blockers)
    if (res.status === 2) {
      return {
        skipped: false,
        ok: false,
        status: 'FAIL',
        blockers: parsed?.blockers ?? [stderr || stdout || 'validate_plan.py failed'],
        warnings: parsed?.warnings ?? [],
      };
    }
    return {
      skipped: false,
      ok: true,
      status: res.status === 1 ? 'WARN' : 'PASS',
      warnings: parsed?.warnings ?? [],
    };
  } finally {
    if (tempPath && fs.existsSync(tempPath)) {
      fs.rmSync(tempPath, { force: true });
    }
  }
}

function fail(errors) {
  console.log('FAIL');
  for (const err of errors) {
    console.log(`- ${err.code}: ${err.message}`);
  }
  process.exit(1);
}

function main() {
  const inputArg = process.argv[2];
  if (!inputArg) {
    fail([
      {
        code: 'invalid_args',
        message: 'Użycie: node scripts/gate-short.mjs <sciezka-do-scen.json>',
      },
    ]);
  }

  const inputPath = path.resolve(inputArg);
  if (!fs.existsSync(inputPath)) {
    fail([
      {
        code: 'file_not_found',
        message: `Nie znaleziono pliku: ${inputArg}`,
      },
    ]);
  }

  let plan;
  try {
    plan = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  } catch (err) {
    fail([
      {
        code: 'invalid_json',
        message: `Nieprawidłowy JSON: ${err instanceof Error ? err.message : String(err)}`,
      },
    ]);
  }

  const scenes = Array.isArray(plan)
    ? plan
    : Array.isArray(plan?.scenes)
    ? plan.scenes
    : Array.isArray(plan?.clips)
    ? plan.clips
    : [];

  if (scenes.length === 0) {
    fail([
      {
        code: 'empty_scenes',
        message: 'Plik nie zawiera żadnych scen (oczekiwane scenes, clips lub tablica).',
      },
    ]);
  }

  const errors = [];

  // 1. Hook check (scene 1)
  const hookText = getHookText(plan, scenes[0]);
  const hookWords = countWords(hookText);
  if (!hookText) {
    errors.push({
      code: 'missing_hook',
      message: 'Pierwsza scena nie ma tekstu hooka.',
    });
  } else {
    if (hookWords > MAX_HOOK_WORDS) {
      errors.push({
        code: 'hook_too_long',
        message: `Hook ma ${hookWords} słów (limit: ${MAX_HOOK_WORDS}).`,
      });
    }
    if (CLICKBAIT_STOP_RE.test(hookText)) {
      errors.push({
        code: 'clickbait_stop_hook',
        message: 'Hook nie może zaczynać się od clickbaitowego „STOP!”.',
      });
    }
  }

  // 2. CTA check (must reference raport-finansowy24.pl)
  if (!findCtaDomainPresence(plan, scenes)) {
    errors.push({
      code: 'missing_cta',
      message: 'Brak niepustego CTA z odniesieniem do raport-finansowy24.pl.',
    });
  }

  // 3. Per-scene checks: visual/Pixabay query, TTS text & single currency amount on screen
  const extractCurrencyAmounts = (rawText) => {
    const text = String(rawText || '');
    const re =
      /(?:[$€£]\s*\d+(?:[\s\u00A0]\d{3})*(?:[.,]\d+)?|(?<![\d.,])\d+(?:[\s\u00A0]\d{3})*(?:[.,]\d+)?\s*(?:tys\.?|mln|mld)?\s*(?:zł(?:oty|ote|otych)?|pln|eur|usd|gbp|chf|€|\$|£))/giu;
    const found = new Set();
    let match;
    while ((match = re.exec(text)) !== null) {
      const normalized = match[0]
        .toLowerCase()
        .replace(/[\s\u00A0]+/g, '')
        .replace(/\./g, '')
        .replace(/,/g, '.')
        .replace(/zł(?:oty|ote|otych)/g, 'zł')
        .replace(/pln/g, 'zł');
      if (normalized) found.add(normalized);
    }
    return [...found];
  };

  const normalizeMirrorText = (rawText) =>
    String(rawText || '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();

  scenes.forEach((scene, idx) => {
    const num = Number.isInteger(scene?.index) ? scene.index : idx + 1;
    if (!getVisualDescription(scene)) {
      errors.push({
        code: 'missing_visual_query',
        message: `Scena ${num}: brak opisu kadru / zapytania pod Pixabay.`,
      });
    }
    if (!getTtsText(scene)) {
      errors.push({
        code: 'missing_tts_text',
        message: `Scena ${num}: brak tekstu pod TTS.`,
      });
    }
    const screenText = String(scene?.caption ?? scene?.onScreenText ?? '').trim();
    const amounts = extractCurrencyAmounts(screenText);
    if (amounts.length > 1) {
      errors.push({
        code: 'multi_amount_on_screen',
        message: `Scena ${num}: na ekranie wykryto ${amounts.length} różne kwoty (${amounts.join(', ')}). Maksymalnie 1 kwota na kadr.`,
      });
    }
  });

  // 3b. Scene 1 caption must not merely mirror voiceover (mute-first rule)
  const firstScreenText = String(scenes[0]?.caption ?? scenes[0]?.onScreenText ?? '').trim();
  const firstVoiceText = getTtsText(scenes[0]);
  if (firstScreenText && firstVoiceText) {
    const normCaption = normalizeMirrorText(firstScreenText);
    const normVo = normalizeMirrorText(firstVoiceText);
    if (normCaption && normCaption === normVo) {
      errors.push({
        code: 'caption_mirrors_vo',
        message: 'Scena 1: napis na ekranie jest identyczny z tekstem lektora (skróć go pod odbiór bez dźwięku).',
      });
    }
  }

  // 3c. Offer & EndCard consistency check (offer_mismatch)
  const BANK_BRAND_PATTERNS = [
    { key: 'oki', re: /\boki\b|\bosobiste\s+konto\s+inwestycyjne\b/i },
    { key: 'bnp_paribas', re: /\bbnp\s+paribas\b|\bbnp\b/i },
    { key: 'toyota_bank', re: /\btoyota\s+bank\b|\btoyota\b/i },
    { key: 'pko_bp', re: /\bpko\s+(?:bp|bank\s+polski)\b|\bpko\b/i },
    { key: 'pekao', re: /\bbank\s+pekao\b|\bpekao\b/i },
    { key: 'mbank', re: /\bmbank\b/i },
    { key: 'ing', re: /\bing\s+bank\b|\bing\b/i },
    { key: 'santander', re: /\bsantander\b/i },
    { key: 'alior', re: /\balior(?:\s+bank)?\b/i },
    { key: 'millennium', re: /\b(?:bank\s+)?millennium\b/i },
    { key: 'velobank', re: /\bvelo\s*bank\b/i },
    { key: 'credit_agricole', re: /\bcredit\s+agricole\b/i },
    { key: 'citi', re: /\bciti\s+handlowy\b|\bcitibank\b/i },
    { key: 'nest_bank', re: /\bnest\s+bank\b/i },
    { key: 'raiffeisen', re: /\braiffeisen\b/i },
  ];

  const extractBrands = (rawText) => {
    const normalized = String(rawText || '')
      .toLowerCase()
      .replace(/ł/g, 'l')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');
    const found = new Set();
    for (const entry of BANK_BRAND_PATTERNS) {
      if (entry.re.test(normalized)) {
        found.add(entry.key);
      }
    }
    return [...found];
  };

  const isOfferScene = (scene) =>
    scene?.dataOrigin === 'offer' ||
    scene?.sceneRole === 'market_example' ||
    scene?.sceneRole === 'conditions';

  if (plan && !Array.isArray(plan)) {
    const declaredOfferIds = new Set();
    const addOfferId = (val) => {
      if (typeof val === 'string' && val.trim()) declaredOfferIds.add(val.trim());
    };
    addOfferId(plan.offerId);
    addOfferId(plan.activeOffer?.id);
    addOfferId(plan.offerDecisionSnapshot?.offerId);
    addOfferId(plan.structuredOffer?.offer_id);
    for (const scene of scenes) {
      if (isOfferScene(scene)) {
        addOfferId(scene?.offerId);
      }
    }

    if (declaredOfferIds.size > 1) {
      errors.push({
        code: 'offer_mismatch',
        message: `Niespójne identyfikatory oferty w planie/scenach/CTA (${[...declaredOfferIds].join(' vs ')}).`,
      });
    } else {
      const primaryAuthoritative = [
        plan.activeOffer?.provider,
        plan.activeOffer?.title,
        plan.structuredOffer?.provider,
      ]
        .filter((v) => typeof v === 'string' && v.trim().length > 0)
        .join(' ');
      const authoritativeSourceText =
        primaryAuthoritative ||
        (plan.offerDecisionSnapshot?.ctaMode === 'product_card'
          ? String(plan.offerDecisionSnapshot?.displayLabel || '')
          : '');
      const activeBrands = new Set(extractBrands(authoritativeSourceText));

      if (activeBrands.size > 0) {
        const lastScene = scenes[scenes.length - 1];
        const ctaCheckSegments = [
          plan.cta,
          plan.ctaText,
          plan.ctaOnScreenText,
          plan.endCard?.label,
          plan.endCard?.headline,
          plan.offerDecisionSnapshot?.displayLabel,
          plan.offerDecisionSnapshot?.displayCta,
          lastScene?.onScreenText,
          lastScene?.ctaText,
          getTtsText(lastScene),
        ];
        for (const scene of scenes) {
          if (isOfferScene(scene)) {
            ctaCheckSegments.push(scene?.onScreenText, getTtsText(scene));
          }
        }
        const mismatchedBrands = new Set();
        for (const seg of ctaCheckSegments) {
          for (const brand of extractBrands(seg)) {
            if (!activeBrands.has(brand)) mismatchedBrands.add(brand);
          }
        }
        if (mismatchedBrands.size > 0) {
          errors.push({
            code: 'offer_mismatch',
            message: `Marka w CTA/karcie końcowej lub scenie oferty (${[...mismatchedBrands].join(', ')}) nie zgadza się z aktywną ofertą (${[...activeBrands].join(', ')}).`,
          });
        }

        // Reverse check: active offer brand must not leak into news_fact/news scenes
        // unless that brand is actually present in the verified article facts.
        const factsText = Array.isArray(plan.facts)
          ? plan.facts
              .map((f) => (typeof f === 'string' ? f : String(f?.claim || '')))
              .join(' ')
          : '';
        const factBrands = new Set(extractBrands(factsText));
        for (const scene of scenes) {
          if (scene?.dataOrigin === 'news' || scene?.sceneRole === 'news_fact') {
            const sceneBrands = extractBrands(`${scene?.onScreenText || ''} ${getTtsText(scene)}`);
            const leaked = sceneBrands.filter((b) => activeBrands.has(b) && !factBrands.has(b));
            if (leaked.length > 0) {
              errors.push({
                code: 'offer_mismatch',
                message: `Scena newsowa zawiera markę aktywnej oferty (${leaked.join(', ')}) nieobecną w faktach artykułu.`,
              });
            }
          }
        }
      }
    }
  }

  if (errors.length > 0) {
    fail(errors);
  }

  // 4. Optional Python validator (validate_plan.py)
  const pyResult = runOptionalPythonValidator(inputPath, plan, scenes, hookText);
  if (!pyResult.skipped && !pyResult.ok) {
    if (Array.isArray(pyResult.blockers)) {
      fail(
        pyResult.blockers.map((msg) => ({
          code: 'validate_plan_failed',
          message: String(msg),
        })),
      );
    }
    fail([
      {
        code: 'validate_plan_error',
        message: pyResult.error || 'Błąd uruchomienia validate_plan.py.',
      },
    ]);
  }

  console.log('PASS');
  if (!pyResult.skipped && pyResult.warnings?.length) {
    for (const warning of pyResult.warnings) {
      console.log(`WARN: ${warning}`);
    }
  }
  process.exit(0);
}

main();
