import assert from 'node:assert/strict';
import {
  evaluateRetentionQa,
  RETENTION_QA_MAX_HOOK_SEC,
  RETENTION_QA_MAX_BODY_SCENE_SEC,
} from '../src/utils/scriptQa.ts';

const base = {
  hookFormula: 'warning',
  videoFormat: 'ostrzezenie_przed_bledem',
  triggersUsed: ['interes własny', 'luka ciekawości', 'konkretna wartość'],
  ctaMode: 'category_or_calculator_card' as const,
};

const good = evaluateRetentionQa({
  ...base,
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2.1, voiceoverPl: 'Sześćdziesiąt tysięcy złotych?', onScreenText: '60 000 zł — haczyk?' },
    { index: 2, role: 'fact', targetDurationSec: 3.2, voiceoverPl: 'To dopiero propozycja, nie obowiązujące prawo.', onScreenText: 'To jeszcze nie jest prawo' },
    { index: 3, role: 'proof', targetDurationSec: 3.4, voiceoverPl: 'Sprawdź, co oznacza to dla Twojej wypłaty.', onScreenText: 'Wpływ na wypłatę' },
    { index: 4, role: 'payoff_cta', targetDurationSec: 3.2, voiceoverPl: 'Policz swój wynik w kalkulatorze PIT na raport-finansowy24.pl.', onScreenText: 'Kalkulator PIT — raport-finansowy24.pl' },
  ],
});
assert.equal(good.passed, true, `Dobry skrypt nie powinien być zablokowany: ${good.errors.join('; ')}`);

const slowHook = evaluateRetentionQa({
  ...base,
  clips: [
    { index: 1, role: 'hook', targetDurationSec: RETENTION_QA_MAX_HOOK_SEC + 0.1, voiceoverPl: 'Sześćdziesiąt tysięcy złotych?', onScreenText: '60 000 zł' },
    { index: 2, role: 'fact', targetDurationSec: 3, voiceoverPl: 'To propozycja.', onScreenText: 'Propozycja' },
    { index: 3, role: 'payoff_cta', targetDurationSec: 3, voiceoverPl: 'Policz wynik w kalkulatorze PIT na raport-finansowy24.pl.', onScreenText: 'Kalkulator PIT raport-finansowy24.pl' },
  ],
});
assert.equal(slowHook.passed, false);
assert.ok(slowHook.errors.some((error) => error.includes('Hook w Scenie 1 trwa')));

const slowBody = evaluateRetentionQa({
  ...base,
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2, voiceoverPl: 'Sześćdziesiąt tysięcy złotych?', onScreenText: '60 000 zł' },
    { index: 2, role: 'fact', targetDurationSec: RETENTION_QA_MAX_BODY_SCENE_SEC + 0.1, voiceoverPl: 'To propozycja, nie obowiązujące prawo.', onScreenText: 'Propozycja' },
    { index: 3, role: 'payoff_cta', targetDurationSec: 3, voiceoverPl: 'Policz wynik w kalkulatorze PIT na raport-finansowy24.pl.', onScreenText: 'Kalkulator PIT raport-finansowy24.pl' },
  ],
});
assert.equal(slowBody.passed, false);
assert.ok(slowBody.errors.some((error) => error.includes('zbyt długą scenę')));

console.log('retention QA tests: 3/3 passed');
