import crypto from 'node:crypto';
import { type FinancialCalculation } from '../src/types.ts';
import {
  computeDeterministicCalculationMath,
  type DeterministicCalculationInput,
  reproduceCalculation,
} from '../src/utils/financialCalculatorMath.ts';

export {
  computeDeterministicCalculationMath,
  reproduceCalculation,
  type CalculationReproductionVerdict,
  type DeterministicCalculationInput,
} from '../src/utils/financialCalculatorMath.ts';

export function createDeterministicCalculation(
  input: DeterministicCalculationInput,
): FinancialCalculation | null {
  const preCheck = computeDeterministicCalculationMath(input);
  if (!preCheck) return null;

  const canonicalHash = crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        key: preCheck.calculator_key,
        inputs: preCheck.input_values,
        assumptions: preCheck.assumptions,
      }),
    )
    .digest('hex')
    .slice(0, 12);

  return {
    ...preCheck,
    calculation_id: input.calculation_id || `calc-${preCheck.calculator_key}-${canonicalHash}`,
    calculated_at: input.calculated_at || new Date().toISOString(),
  };
}
