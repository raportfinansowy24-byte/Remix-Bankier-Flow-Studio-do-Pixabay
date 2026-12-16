import assert from 'node:assert/strict';
import { evaluateRetentionQa, RETENTION_QA_MAX_HOOK_WORDS, RETENTION_QA_HARD_MAX_WORDS } from '../src/utils/scriptQa.ts';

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

const concreteNonNumericHook = evaluateRetentionQa({
  ...base,
  triggersUsed: ['interes własny'],
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2.1, voiceoverPl: 'Stracisz zysk przez ten ukryty warunek?', onScreenText: 'Stracisz zysk przez ukryty warunek?' },
    { index: 2, role: 'fact', targetDurationSec: 3.2, voiceoverPl: 'Promocyjna stawka nie obejmuje całej kwoty.', onScreenText: 'Stawka nie obejmuje całości' },
    { index: 3, role: 'proof', targetDurationSec: 3.4, voiceoverPl: 'Warunek zmienia realny wynik.', onScreenText: 'Warunek zmienia wynik' },
    { index: 4, role: 'payoff_cta', targetDurationSec: 3.2, voiceoverPl: 'Policz swój wynik w kalkulatorze PIT na raport-finansowy24.pl.', onScreenText: 'Kalkulator PIT — raport-finansowy24.pl' },
  ],
});
assert.equal(
  concreteNonNumericHook.passed,
  true,
  `Konkretny hook bez liczby i jeden trafny wyzwalacz powinny przejść: ${concreteNonNumericHook.errors.join('; ')}`,
);
assert.equal(concreteNonNumericHook.hookHasNumericToken, false);
assert.equal(concreteNonNumericHook.hookHasConcreteSignal, true);

const genericHook = evaluateRetentionQa({
  ...base,
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2, voiceoverPl: 'Zobacz, co musisz wiedzieć.', onScreenText: 'Ważna informacja' },
    { index: 2, role: 'fact', targetDurationSec: 3, voiceoverPl: 'To ważny szczegół.', onScreenText: 'Szczegół' },
    { index: 3, role: 'payoff_cta', targetDurationSec: 3, voiceoverPl: 'Policz wynik w kalkulatorze PIT na raport-finansowy24.pl.', onScreenText: 'Kalkulator PIT — raport-finansowy24.pl' },
  ],
});
assert.equal(genericHook.passed, false, 'Ogólnikowy hook nie powinien przejść QA');
assert.ok(genericHook.errors.some((error) => error.includes('sprawdzalną stawkę')));

const slowHook = evaluateRetentionQa({
  ...base,
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2, voiceoverPl: 'Sześćdziesiąt tysięcy złotych to kwota, która może znacząco zmienić Twoje miesięczne finanse osobiste i wpłynąć na długoterminowe bezpieczeństwo całego domowego budżetu?', onScreenText: '60 000 zł' },
    { index: 2, role: 'fact', targetDurationSec: 3, voiceoverPl: 'To propozycja.', onScreenText: 'Propozycja' },
    { index: 3, role: 'payoff_cta', targetDurationSec: 3, voiceoverPl: 'Policz wynik w kalkulatorze PIT na raport-finansowy24.pl.', onScreenText: 'Kalkulator PIT raport-finansowy24.pl' },
  ],
});
assert.equal(slowHook.passed, false);
assert.ok(slowHook.errors.some((error) => error.includes(`twardy limit to ${RETENTION_QA_MAX_HOOK_WORDS} słów`)));

const excessiveScript = evaluateRetentionQa({
  ...base,
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2, voiceoverPl: 'Sześćdziesiąt tysięcy złotych?', onScreenText: '60 000 zł' },
    { index: 2, role: 'fact', targetDurationSec: 3, voiceoverPl: Array(30).fill('To propozycja finansowa wymagająca dokładnej analizy').join(' '), onScreenText: 'Propozycja' },
    { index: 3, role: 'payoff_cta', targetDurationSec: 3, voiceoverPl: 'Policz wynik w kalkulatorze PIT na raport-finansowy24.pl.', onScreenText: 'Kalkulator PIT raport-finansowy24.pl' },
  ],
});
assert.equal(excessiveScript.passed, false);
assert.ok(excessiveScript.errors.some((error) => error.includes(`twardy limit ${RETENTION_QA_HARD_MAX_WORDS} słów`)));

console.log('retention QA tests: 5/5 passed');
