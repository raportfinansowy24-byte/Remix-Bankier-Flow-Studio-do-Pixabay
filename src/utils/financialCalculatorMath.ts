import {
  type FinancialCalculation,
  type FinancialCalculatorKey,
} from '../types.ts';

export interface DeterministicCalculationInput {
  calculator_key: FinancialCalculatorKey | string;
  input_values: Record<string, number | string | boolean>;
  assumptions?: string[];
  calculation_id?: string;
  calculated_at?: string;
}

export interface CalculationReproductionVerdict {
  valid: boolean;
  expectedPrimaryValue: number | null;
  discrepancy: number | null;
  expectedCurrency?: FinancialCalculation['currency'];
  expectedUnit?: string;
  reason?: string;
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function requireFiniteNumber(
  inputs: Record<string, number | string | boolean>,
  key: string,
  min: number,
  max: number,
): number | null {
  const raw = inputs[key];
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  if (raw < min || raw > max) return null;
  return raw;
}

function computeAnnuityMonthlyInstallment(
  principal: number,
  annualRatePercent: number,
  months: number,
): number {
  if (months <= 0) return 0;
  const monthlyRate = annualRatePercent / 100 / 12;
  if (monthlyRate === 0) {
    return round2(principal / months);
  }
  const factor = Math.pow(1 + monthlyRate, months);
  const monthly = (principal * (monthlyRate * factor)) / (factor - 1);
  return round2(monthly);
}

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function validateRequiredAssumptions(
  provided: string[] | undefined,
  requiredKeywords: string[],
): string[] | null {
  // Decision F.1: calculations without reliable explicit assumptions must be skipped.
  if (!provided) return null;
  const cleaned = provided.map((item) => String(item || '').trim()).filter(Boolean);
  if (cleaned.length === 0) return null;
  const joined = normalizeText(cleaned.join(' | '));
  for (const kw of requiredKeywords) {
    if (!joined.includes(normalizeText(kw))) {
      return null;
    }
  }
  return cleaned;
}

export function computeDeterministicCalculationMath(
  input: DeterministicCalculationInput,
): FinancialCalculation | null {
  const key = String(input.calculator_key || '').trim();
  const values = input.input_values || {};
  const calculatedAt = input.calculated_at || new Date().toISOString();
  const calculationId = input.calculation_id || `calc-${key || 'unknown'}`;

  if (key === 'deposit_net_belka') {
    const principalPln = requireFiniteNumber(values, 'principalPln', 1, 100_000_000);
    const annualRatePercent = requireFiniteNumber(values, 'annualRatePercent', 0, 50);
    const months = requireFiniteNumber(values, 'months', 1, 120);
    if (principalPln === null || annualRatePercent === null || months === null) {
      return null;
    }
    const assumptions = validateRequiredAssumptions(input.assumptions, [
      'belk',
      '19%',
    ]);
    if (!assumptions) return null;

    const grossInterest = round2(principalPln * (annualRatePercent / 100) * (months / 12));
    const belkaTax = round2(grossInterest * 0.19);
    const netInterest = round2(grossInterest - belkaTax);

    return {
      calculation_id: calculationId,
      calculator_key: 'deposit_net_belka',
      input_values: {
        principalPln,
        annualRatePercent,
        months,
      },
      assumptions,
      calculation_method: 'simple_deposit_belka_19_v1',
      result: {
        primary_value: netInterest,
        unit: 'zł',
        label: 'Szacowany zysk netto z lokaty po podatku Belki',
        breakdown: [
          { label: 'Odsetki brutto', value: grossInterest, unit: 'zł' },
          { label: 'Podatek Belki 19%', value: belkaTax, unit: 'zł' },
          { label: 'Zysk netto', value: netInterest, unit: 'zł' },
        ],
      },
      currency: 'PLN',
      calculated_at: calculatedAt,
    };
  }

  if (key === 'mortgage_rate_delta') {
    const loanAmountPln = requireFiniteNumber(values, 'loanAmountPln', 1000, 20_000_000);
    const baseAnnualRatePercent = requireFiniteNumber(values, 'baseAnnualRatePercent', 0, 40);
    const newAnnualRatePercent = requireFiniteNumber(values, 'newAnnualRatePercent', 0, 40);
    const years = requireFiniteNumber(values, 'years', 1, 40);
    if (
      loanAmountPln === null ||
      baseAnnualRatePercent === null ||
      newAnnualRatePercent === null ||
      years === null
    ) {
      return null;
    }
    const assumptions = validateRequiredAssumptions(input.assumptions, ['annuitet']);
    if (!assumptions) return null;

    const months = Math.round(years * 12);
    const baseMonthly = computeAnnuityMonthlyInstallment(
      loanAmountPln,
      baseAnnualRatePercent,
      months,
    );
    const newMonthly = computeAnnuityMonthlyInstallment(
      loanAmountPln,
      newAnnualRatePercent,
      months,
    );
    const monthlyDelta = round2(newMonthly - baseMonthly);

    return {
      calculation_id: calculationId,
      calculator_key: 'mortgage_rate_delta',
      input_values: {
        loanAmountPln,
        baseAnnualRatePercent,
        newAnnualRatePercent,
        years,
      },
      assumptions,
      calculation_method: 'annuity_monthly_delta_v1',
      result: {
        primary_value: monthlyDelta,
        unit: 'zł',
        label: 'Szacowana zmiana miesięcznej raty kredytu',
        breakdown: [
          { label: 'Rata przed zmianą', value: baseMonthly, unit: 'zł' },
          { label: 'Rata po zmianie', value: newMonthly, unit: 'zł' },
          { label: 'Różnica miesięczna', value: monthlyDelta, unit: 'zł' },
        ],
      },
      currency: 'PLN',
      calculated_at: calculatedAt,
    };
  }

  if (key === 'cash_loan_interest_estimate') {
    const loanAmountPln = requireFiniteNumber(values, 'loanAmountPln', 100, 1_000_000);
    const annualRatePercent = requireFiniteNumber(values, 'annualRatePercent', 0, 60);
    const months = requireFiniteNumber(values, 'months', 1, 180);
    if (loanAmountPln === null || annualRatePercent === null || months === null) {
      return null;
    }
    const assumptions = validateRequiredAssumptions(input.assumptions, ['annuitet']);
    if (!assumptions) return null;

    const monthlyInstallment = computeAnnuityMonthlyInstallment(
      loanAmountPln,
      annualRatePercent,
      Math.round(months),
    );
    const totalRepayment = round2(monthlyInstallment * Math.round(months));
    const totalInterest = round2(totalRepayment - loanAmountPln);

    return {
      calculation_id: calculationId,
      calculator_key: 'cash_loan_interest_estimate',
      input_values: {
        loanAmountPln,
        annualRatePercent,
        months,
      },
      assumptions,
      calculation_method: 'annuity_cash_loan_v1',
      result: {
        primary_value: monthlyInstallment,
        unit: 'zł',
        label: 'Szacowana miesięczna rata równa',
        breakdown: [
          { label: 'Rata miesięczna', value: monthlyInstallment, unit: 'zł' },
          { label: 'Suma spłaty', value: totalRepayment, unit: 'zł' },
          { label: 'Szacowany koszt odsetkowy', value: totalInterest, unit: 'zł' },
        ],
      },
      currency: 'PLN',
      calculated_at: calculatedAt,
    };
  }

  if (key === 'real_return_inflation') {
    const nominalRatePercent = requireFiniteNumber(values, 'nominalRatePercent', -20, 100);
    const inflationPercent = requireFiniteNumber(values, 'inflationPercent', -20, 100);
    if (nominalRatePercent === null || inflationPercent === null) {
      return null;
    }
    const applyBelkaTax = values.applyBelkaTax === true;
    const requiredAssumptions = applyBelkaTax ? ['belk', '19%', 'fisher'] : ['fisher'];
    const assumptions = validateRequiredAssumptions(input.assumptions, requiredAssumptions);
    if (!assumptions) return null;

    const effectiveNominal = applyBelkaTax ? nominalRatePercent * 0.81 : nominalRatePercent;
    const realReturn = round2(
      ((1 + effectiveNominal / 100) / (1 + inflationPercent / 100) - 1) * 100,
    );

    return {
      calculation_id: calculationId,
      calculator_key: 'real_return_inflation',
      input_values: {
        nominalRatePercent,
        inflationPercent,
        applyBelkaTax,
      },
      assumptions,
      calculation_method: applyBelkaTax
        ? 'fisher_real_return_after_belka_v1'
        : 'fisher_real_return_gross_v1',
      result: {
        primary_value: realReturn,
        unit: '%',
        label: applyBelkaTax
          ? 'Realna stopa zwrotu po podatku Belki i inflacji'
          : 'Realna stopa zwrotu po inflacji (brutto)',
        breakdown: [
          { label: 'Oprocentowanie efektywne', value: round2(effectiveNominal), unit: '%' },
          { label: 'Inflacja', value: round2(inflationPercent), unit: '%' },
          { label: 'Realny wynik', value: realReturn, unit: '%' },
        ],
      },
      currency: '%',
      calculated_at: calculatedAt,
    };
  }

  if (key === 'pit_first_threshold_excess') {
    const annualTaxBasePln = requireFiniteNumber(values, 'annualTaxBasePln', 0, 100_000_000);
    if (annualTaxBasePln === null) {
      return null;
    }
    const assumptions = validateRequiredAssumptions(input.assumptions, [
      '120',
      '30',
    ]);
    if (!assumptions) return null;

    const TAX_FREE_ALLOWANCE = 30_000;
    const FIRST_THRESHOLD = 120_000;
    const TAX_REDUCTION = 3_600;

    const baseFirstBracket = Math.min(annualTaxBasePln, FIRST_THRESHOLD);
    const excessAboveThreshold = Math.max(0, round2(annualTaxBasePln - FIRST_THRESHOLD));
    const lowBracketTax = Math.max(0, round2(baseFirstBracket * 0.12 - TAX_REDUCTION));
    const highBracketTax = round2(excessAboveThreshold * 0.32);
    const totalPit =
      annualTaxBasePln <= TAX_FREE_ALLOWANCE
        ? 0
        : round2(lowBracketTax + highBracketTax);

    return {
      calculation_id: calculationId,
      calculator_key: 'pit_first_threshold_excess',
      input_values: {
        annualTaxBasePln,
      },
      assumptions,
      calculation_method: 'pl_pit_scale_12_32_v1',
      result: {
        primary_value: totalPit,
        unit: 'zł',
        label: 'Szacowany roczny PIT według skali 12% / 32%',
        breakdown: [
          { label: 'Nadwyżka ponad próg 120 tys. zł', value: excessAboveThreshold, unit: 'zł' },
          { label: 'Podatek 12% (po kwocie wolnej)', value: lowBracketTax, unit: 'zł' },
          { label: 'Podatek 32% od nadwyżki', value: highBracketTax, unit: 'zł' },
          { label: 'PIT łączny', value: totalPit, unit: 'zł' },
        ],
      },
      currency: 'PLN',
      calculated_at: calculatedAt,
    };
  }

  return null;
}

export function reproduceCalculation(
  calculation: FinancialCalculation,
): CalculationReproductionVerdict {
  if (!calculation || typeof calculation !== 'object') {
    return {
      valid: false,
      expectedPrimaryValue: null,
      discrepancy: null,
      reason: 'Brak obiektu obliczenia.',
    };
  }

  if (!Array.isArray(calculation.assumptions) || calculation.assumptions.length === 0) {
    return {
      valid: false,
      expectedPrimaryValue: null,
      discrepancy: null,
      reason: 'Obliczenie nie posiada jawnych założeń (assumptions).',
    };
  }

  const reproduced = computeDeterministicCalculationMath({
    calculator_key: calculation.calculator_key,
    input_values: calculation.input_values,
    assumptions: calculation.assumptions,
    calculation_id: calculation.calculation_id,
    calculated_at: calculation.calculated_at,
  });

  if (!reproduced) {
    return {
      valid: false,
      expectedPrimaryValue: null,
      discrepancy: null,
      reason: `Nie można odtworzyć obliczenia dla klucza "${calculation.calculator_key}" na podstawie podanych wejść i założeń.`,
    };
  }

  if (calculation.currency !== reproduced.currency) {
    return {
      valid: false,
      expectedPrimaryValue: reproduced.result.primary_value,
      discrepancy: null,
      expectedCurrency: reproduced.currency,
      expectedUnit: reproduced.result.unit,
      reason: `Niezgodna waluta obliczenia: otrzymano "${calculation.currency}", oczekiwano "${reproduced.currency}".`,
    };
  }

  if (calculation.result?.unit !== reproduced.result.unit) {
    return {
      valid: false,
      expectedPrimaryValue: reproduced.result.primary_value,
      discrepancy: null,
      expectedCurrency: reproduced.currency,
      expectedUnit: reproduced.result.unit,
      reason: `Niezgodna jednostka wyniku: otrzymano "${calculation.result?.unit}", oczekiwano "${reproduced.result.unit}".`,
    };
  }

  const discrepancy = round2(
    Math.abs(Number(calculation.result?.primary_value) - reproduced.result.primary_value),
  );
  if (!Number.isFinite(discrepancy) || discrepancy > 0.02) {
    return {
      valid: false,
      expectedPrimaryValue: reproduced.result.primary_value,
      discrepancy: Number.isFinite(discrepancy) ? discrepancy : null,
      expectedCurrency: reproduced.currency,
      expectedUnit: reproduced.result.unit,
      reason: `Wynik obliczenia (${calculation.result?.primary_value}) nie zgadza się z odtworzonym wynikiem (${reproduced.result.primary_value} ${reproduced.result.unit}).`,
    };
  }

  if (calculation.result.breakdown && reproduced.result.breakdown) {
    if (calculation.result.breakdown.length !== reproduced.result.breakdown.length) {
      return {
        valid: false,
        expectedPrimaryValue: reproduced.result.primary_value,
        discrepancy,
        expectedCurrency: reproduced.currency,
        expectedUnit: reproduced.result.unit,
        reason: 'Rozbicie obliczenia (breakdown) ma inną liczbę pozycji niż wzór referencyjny.',
      };
    }
    for (let i = 0; i < reproduced.result.breakdown.length; i += 1) {
      const actualItem = calculation.result.breakdown[i];
      const expectedItem = reproduced.result.breakdown[i];
      if (
        !actualItem ||
        actualItem.unit !== expectedItem.unit ||
        Math.abs(actualItem.value - expectedItem.value) > 0.02
      ) {
        return {
          valid: false,
          expectedPrimaryValue: reproduced.result.primary_value,
          discrepancy,
          expectedCurrency: reproduced.currency,
          expectedUnit: reproduced.result.unit,
          reason: `Pozycja "${expectedItem.label}" w rozbiciu obliczenia nie zgadza się z wynikiem matematycznym (${expectedItem.value} ${expectedItem.unit}).`,
        };
      }
    }
  }

  return {
    valid: true,
    expectedPrimaryValue: reproduced.result.primary_value,
    discrepancy,
    expectedCurrency: reproduced.currency,
    expectedUnit: reproduced.result.unit,
  };
}
