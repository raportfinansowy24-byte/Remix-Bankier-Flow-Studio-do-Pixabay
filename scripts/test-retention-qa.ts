import assert from 'node:assert/strict';
import { evaluateRetentionQa, findBareNumbersWithoutUnits, getLiveRetentionQaReport, removeBareNumericTokens, RETENTION_QA_MAX_HOOK_WORDS, RETENTION_QA_HARD_MAX_WORDS } from '../src/utils/scriptQa.ts';
import type { RetentionQaReport } from '../src/types.ts';
import {
  getRetentionRepairWordBudget,
  getSemanticRewriteMiddleSceneTarget,
  shouldRunSemanticFinalRepair,
} from '../server/semanticLengthQa.ts';

assert.equal(getSemanticRewriteMiddleSceneTarget(8, 41), 4);
assert.equal(getSemanticRewriteMiddleSceneTarget(7, 41), 5);
assert.equal(getSemanticRewriteMiddleSceneTarget(4, 41), 10);
assert.deepEqual(getRetentionRepairWordBudget(8), {
  maxTotalWords: 45,
  hookMaxWords: 7,
  middleMaxWords: 5,
  ctaMaxWords: 8,
});
assert.deepEqual(getRetentionRepairWordBudget(4), {
  maxTotalWords: 31,
  hookMaxWords: 7,
  middleMaxWords: 8,
  ctaMaxWords: 8,
});
assert.equal(shouldRunSemanticFinalRepair(56, 52, 380, 395, 34_452), true);
assert.equal(shouldRunSemanticFinalRepair(52, 52, 380, 395, 34_452), false);
assert.equal(shouldRunSemanticFinalRepair(45, 52, 396, 395, 34_452), true);
assert.equal(shouldRunSemanticFinalRepair(45, 52, 395, 395, 34_452), false);
assert.equal(shouldRunSemanticFinalRepair(56, 52, 400, 395, 46_999), true);
assert.equal(shouldRunSemanticFinalRepair(56, 52, 400, 395, 47_000), false);
assert.equal(shouldRunSemanticFinalRepair(56, 52, 400, 395, 55_000), false);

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

const legacyStoredReport: Partial<RetentionQaReport> = { ...good };
delete legacyStoredReport.hookHasConcreteSignal;
const recomputedLegacyReport = getLiveRetentionQaReport(legacyStoredReport, {
  ...base,
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2.1, voiceoverPl: 'Sześćdziesiąt tysięcy złotych?', onScreenText: '60 000 zł — haczyk?' },
    { index: 2, role: 'fact', targetDurationSec: 3.2, voiceoverPl: 'To dopiero propozycja, nie obowiązujące prawo.', onScreenText: 'To jeszcze nie jest prawo' },
    { index: 3, role: 'proof', targetDurationSec: 3.4, voiceoverPl: 'Sprawdź, co oznacza to dla Twojej wypłaty.', onScreenText: 'Wpływ na wypłatę' },
    { index: 4, role: 'payoff_cta', targetDurationSec: 3.2, voiceoverPl: 'Policz swój wynik w kalkulatorze PIT na raport-finansowy24.pl.', onScreenText: 'Kalkulator PIT — raport-finansowy24.pl' },
  ],
});
assert.equal(recomputedLegacyReport.passed, true, 'Historyczny raport bez nowego pola powinien zostać przeliczony');
assert.equal(recomputedLegacyReport.hookHasConcreteSignal, true, 'Hook historycznego skryptu powinien otrzymać aktualny sygnał');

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

const inflectedConcreteHook = evaluateRetentionQa({
  ...base,
  triggersUsed: ['interes własny'],
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2, voiceoverPl: 'Podwyżka uderzy w budżet?', onScreenText: 'Podwyżka uderzy w budżet?' },
    { index: 2, role: 'fact', targetDurationSec: 3, voiceoverPl: 'Zmiana podnosi miesięczny koszt.', onScreenText: 'Wyższy koszt miesięczny' },
    { index: 3, role: 'payoff_cta', targetDurationSec: 3, voiceoverPl: 'Policz zmianę w kalkulatorze PIT na raport-finansowy24.pl.', onScreenText: 'Kalkulator PIT — raport-finansowy24.pl' },
  ],
});
assert.equal(
  inflectedConcreteHook.passed,
  true,
  `Odmieniony, konkretny hook powinien przejść QA: ${inflectedConcreteHook.errors.join('; ')}`,
);

const consequenceAndStakeHook = evaluateRetentionQa({
  ...base,
  triggersUsed: ['interes własny'],
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2, voiceoverPl: 'Warunek obniży Twój zysk?', onScreenText: 'Warunek obniży Twój zysk?' },
    { index: 2, role: 'fact', targetDurationSec: 3, voiceoverPl: 'Promocyjna stawka dotyczy tylko części środków.', onScreenText: 'Stawka tylko dla części środków' },
    { index: 3, role: 'payoff_cta', targetDurationSec: 3, voiceoverPl: 'Porównaj lokaty na raport-finansowy24.pl.', onScreenText: 'Porównaj lokaty — raport-finansowy24.pl' },
  ],
});
assert.equal(
  consequenceAndStakeHook.passed,
  true,
  `Hook ze skutkiem i finansową stawką powinien przejść QA: ${consequenceAndStakeHook.errors.join('; ')}`,
);

const penaltyHook = evaluateRetentionQa({
  ...base,
  triggersUsed: ['interes własny'],
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2, voiceoverPl: 'Kara za wcześniejsze zerwanie lokaty?', onScreenText: 'Kara za zerwanie lokaty?' },
    { index: 2, role: 'fact', targetDurationSec: 3, voiceoverPl: 'Wypłata przed terminem może zmienić naliczone odsetki.', onScreenText: 'Zmiana naliczonych odsetek' },
    { index: 3, role: 'payoff_cta', targetDurationSec: 3, voiceoverPl: 'Porównaj lokaty na raport-finansowy24.pl.', onScreenText: 'Porównaj lokaty — raport-finansowy24.pl' },
  ],
});
assert.equal(penaltyHook.passed, true, `Hook opisujący karę powinien przejść QA: ${penaltyHook.errors.join('; ')}`);

const nounFormLossHook = evaluateRetentionQa({
  ...base,
  triggersUsed: ['interes własny'],
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2, voiceoverPl: 'Utrata odsetek z lokaty?', onScreenText: 'Utrata odsetek z lokaty?' },
    { index: 2, role: 'fact', targetDurationSec: 3, voiceoverPl: 'Wcześniejsza wypłata może zmienić wynik.', onScreenText: 'Inny wynik przy wcześniejszej wypłacie' },
    { index: 3, role: 'payoff_cta', targetDurationSec: 3, voiceoverPl: 'Porównaj lokaty na raport-finansowy24.pl.', onScreenText: 'Porównaj lokaty — raport-finansowy24.pl' },
  ],
});
assert.equal(
  nounFormLossHook.passed,
  true,
  `Rzeczownikowa forma utraty powinna przejść QA: ${nounFormLossHook.errors.join('; ')}`,
);

const taxReliefHook = evaluateRetentionQa({
  ...base,
  triggersUsed: ['interes własny'],
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2, voiceoverPl: 'Stracisz ulgę podatkową?', onScreenText: 'Stracisz ulgę podatkową?' },
    { index: 2, role: 'fact', targetDurationSec: 3, voiceoverPl: 'Nie każdy wydatek spełnia warunki odliczenia.', onScreenText: 'Liczą się warunki odliczenia' },
    { index: 3, role: 'payoff_cta', targetDurationSec: 3, voiceoverPl: 'Sprawdź zasady i policz wynik na raport-finansowy24.pl.', onScreenText: 'Sprawdź zasady i wynik — raport-finansowy24.pl' },
  ],
});
assert.equal(
  taxReliefHook.passed,
  true,
  `Hook o uldze podatkowej powinien przejść QA: ${taxReliefHook.errors.join('; ')}`,
);

const noForcedTriggers = evaluateRetentionQa({
  ...base,
  triggersUsed: [],
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2, voiceoverPl: 'Sześć procent na lokacie — jaki haczyk?', onScreenText: '6% na lokacie — haczyk?' },
    { index: 2, role: 'fact', targetDurationSec: 3, voiceoverPl: 'Promocja ma dodatkowe warunki.', onScreenText: 'Liczą się warunki' },
    { index: 3, role: 'payoff_cta', targetDurationSec: 3, voiceoverPl: 'Policz swój wynik w kalkulatorze na raport-finansowy24.pl.', onScreenText: 'Kalkulator — raport-finansowy24.pl' },
  ],
});
assert.equal(
  noForcedTriggers.passed,
  true,
  `Skrypt nie powinien wymuszać triggerów, gdy żaden nie pasuje: ${noForcedTriggers.errors.join('; ')}`,
);
assert.equal(noForcedTriggers.triggersCount, 0);

const conditionOnlyHook = evaluateRetentionQa({
  ...base,
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2, voiceoverPl: 'Warunki lokaty?', onScreenText: 'Warunki lokaty?' },
    { index: 2, role: 'fact', targetDurationSec: 3, voiceoverPl: 'Promocja ma dodatkowe ograniczenia.', onScreenText: 'Dodatkowe ograniczenia' },
    { index: 3, role: 'payoff_cta', targetDurationSec: 3, voiceoverPl: 'Porównaj aktualne lokaty na raport-finansowy24.pl.', onScreenText: 'Ranking lokat — raport-finansowy24.pl' },
  ],
});
assert.equal(conditionOnlyHook.passed, false, 'Samo ogólne „warunki lokaty” nie stanowi konkretnej stawki');
assert.ok(conditionOnlyHook.errors.some((error) => error.includes('sprawdzalną stawkę')));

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

// Polish inflected time/transfer units ("4 dni / Sylwester") must pass, bare numbers must still fail
const timeUnitCheckOk = findBareNumbersWithoutUnits([
  { index: 1, voiceoverPl: 'Przelew utknie na 4 pełne dni.', onScreenText: '4 dni bez przelewu' },
  { index: 2, voiceoverPl: 'Po 4 dobach lub 2 sesjach pieniądze dojdą.', onScreenText: '4 godziny opóźnienia' },
]);
assert.equal(timeUnitCheckOk.length, 0, `Oczekiwano 0 gołych liczb dla jednostek czasu, otrzymano: ${JSON.stringify(timeUnitCheckOk)}`);

const bareNumberStillBlocked = findBareNumbersWithoutUnits([
  { index: 5, voiceoverPl: 'Uważaj na 4 w Sylwestra.', onScreenText: 'Blokada 4' },
]);
assert.ok(
  bareNumberStillBlocked.some((b) => b.clipIndex === 5 && b.token === '4'),
  'Prawdziwa goła liczba „4” bez jednostki nadal musi być blokowana',
);

const reportedBareNumbersStillBlocked = findBareNumbersWithoutUnits([
  { index: 2, voiceoverPl: 'W kolejnym kroku zostaje 31.', onScreenText: '31' },
  { index: 4, voiceoverPl: 'To tylko 1 przykład.', onScreenText: '1' },
  { index: 2, voiceoverPl: 'W tekście pojawia się 2 bez źródła.', onScreenText: '2' },
]);
assert.deepEqual(
  new Set(reportedBareNumbersStillBlocked.map((item) => item.token)),
  new Set(['31', '1', '2']),
  'Gołe cyfry zgłaszane przez QA (31, 1, 2) muszą pozostać zablokowane',
);

const genericHookAfterNumberRemoval = evaluateRetentionQa({
  ...base,
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2, voiceoverPl: 'Sprawdź tę zmianę.', onScreenText: 'Ważna zmiana' },
    { index: 2, role: 'fact', targetDurationSec: 3, voiceoverPl: 'To informacja bez konkretu.', onScreenText: 'Informacja' },
    { index: 3, role: 'payoff_cta', targetDurationSec: 3, voiceoverPl: 'Zobacz pełną analizę na raport-finansowy24.pl.', onScreenText: 'Analiza — raport-finansowy24.pl' },
  ],
});
assert.equal(genericHookAfterNumberRemoval.passed, false, 'Usunięcie niezweryfikowanej liczby nie może zamienić hooka w ogólnik');
assert.ok(genericHookAfterNumberRemoval.errors.some((error) => error.includes('sprawdzalną stawkę')));

assert.equal(removeBareNumericTokens('31 oraz 1 — ale 2,5% i 31 dni zostają.'), 'oraz — ale 2,5% i 31 dni zostają.');

// Number diet regression (short 916): three ceilings on screen must block;
// one qualified hero amount must pass the diet rule.
const numberDietBlocked = evaluateRetentionQa({
  ...base,
  triggersUsed: ['interes własny'],
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2, voiceoverPl: 'Stracisz do 3600 zł podatku?', onScreenText: 'DO 3600 ZŁ ZWROTU?' },
    { index: 2, role: 'fact', targetDurationSec: 3, voiceoverPl: 'Limit pracownika to 11304 zł.', onScreenText: 'LIMIT 11304 ZŁ' },
    { index: 3, role: 'fact', targetDurationSec: 3, voiceoverPl: 'Limit firmy to 16956 zł.', onScreenText: 'FIRMA 16956 ZŁ' },
    { index: 4, role: 'payoff_cta', targetDurationSec: 3, voiceoverPl: 'Policz limit na raport-finansowy24.pl.', onScreenText: 'Kalkulator — raport-finansowy24.pl' },
  ],
});
assert.equal(numberDietBlocked.passed, false, 'Trzy różne kwoty na ekranie muszą zablokować render (dieta liczb)');
assert.ok(numberDietBlocked.errors.some((e) => e.includes('Dieta liczb')), `Brak błędu diety liczb: ${numberDietBlocked.errors.join('; ')}`);

const numberDietHero = evaluateRetentionQa({
  ...base,
  triggersUsed: ['interes własny'],
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2, voiceoverPl: 'Stracisz ulgę podatkową?', onScreenText: 'DO 3600 ZŁ ZWROTU?' },
    { index: 2, role: 'fact', targetDurationSec: 3, voiceoverPl: 'Wpłatę na IKZE odliczysz od dochodu w PIT.', onScreenText: 'IKZE ODLICZYSZ W PIT' },
    { index: 3, role: 'payoff_cta', targetDurationSec: 3, voiceoverPl: 'Sprawdź swój limit na raport-finansowy24.pl.', onScreenText: 'Sprawdź limit — raport-finansowy24.pl' },
  ],
});
assert.ok(!numberDietHero.errors.some((e) => e.includes('Dieta liczb')), `Jedna hero-kwota nie może blokować diety liczb: ${numberDietHero.errors.join('; ')}`);

// Cleanup regression: pre-render must forward retention verdicts once.
// (evaluateRetentionQa is the single owner of hook/CTA/bare-number rules.)
const { evaluatePreRenderQa } = await import('../src/utils/scriptQa.ts');
const dedupeReport = evaluatePreRenderQa({
  clips: [
    { index: 1, role: 'hook', targetDurationSec: 2, voiceoverPl: 'Zobacz, co musisz wiedzieć.', onScreenText: 'Ważna informacja' },
    { index: 2, role: 'fact', targetDurationSec: 3, voiceoverPl: 'To ważny szczegół.', onScreenText: 'Szczegół' },
    { index: 3, role: 'payoff_cta', targetDurationSec: 3, voiceoverPl: 'Policz wynik w kalkulatorze PIT na raport-finansowy24.pl.', onScreenText: 'Kalkulator PIT — raport-finansowy24.pl' },
  ],
  hookFormula: 'warning',
  videoFormat: 'ostrzezenie_przed_bledem',
  triggersUsed: ['interes własny'],
});
assert.equal(new Set(dedupeReport.errors).size, dedupeReport.errors.length, `Błędy pre-render zawierają duplikaty: ${dedupeReport.errors.join(' | ')}`);
assert.equal(new Set(dedupeReport.warnings).size, dedupeReport.warnings.length, 'Ostrzeżenia pre-render zawierają duplikaty');

console.log('retention QA tests: 20/20 passed');
