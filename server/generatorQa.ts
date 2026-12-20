import type {
  CtaDecisionMode,
  FinancialCalculation,
  GeneratedScript,
  MatchedOfferResult,
  NewsFactItem,
  OfferDecisionSnapshot,
  OfferRelevanceAssessment,
  StructuredOfferSnapshot,
} from '../src/types.ts';
import { evaluatePreRenderQa } from '../src/utils/scriptQa.ts';

type PreRenderQaInput = Parameters<typeof evaluatePreRenderQa>[0];
type GeneratorPreRenderQaBase = Pick<
  PreRenderQaInput,
  'clips' | 'hookFormula' | 'videoFormat' | 'triggersUsed' | 'ctaMode'
>;

export interface GeneratorEditorialQaContext {
  schemaVersion: 'v2_editorial_commercial';
  newsFacts: NewsFactItem[];
  structuredOffer: StructuredOfferSnapshot | null;
  offerRelevance?: OfferRelevanceAssessment;
  calculation: FinancialCalculation | null;
  matchedOffer: MatchedOfferResult | null;
  offerDecisionSnapshot: OfferDecisionSnapshot;
  socialMeta: GeneratedScript['socialMeta'];
  scriptTitle: string;
  sourceLabel: string;
  requireAffiliateDisclosure: boolean;
}

/**
 * Runs the same pre-render gate used by script generation, carrying the complete
 * editorial/commercial evidence context into Claim Validation. The explicit
 * nullable context makes legacy behavior intentional instead of accidental.
 */
export function evaluateGeneratorPreRenderQa(
  params: GeneratorPreRenderQaBase & {
    ctaMode: CtaDecisionMode;
    editorialContext: GeneratorEditorialQaContext | null;
  },
) {
  const { editorialContext, ...base } = params;
  return evaluatePreRenderQa({
    ...base,
    ...(editorialContext
      ? {
          schemaVersion: editorialContext.schemaVersion,
          newsFacts: editorialContext.newsFacts,
          structuredOffer: editorialContext.structuredOffer,
          offerRelevance: editorialContext.offerRelevance,
          calculation: editorialContext.calculation,
          matchedOffer: editorialContext.matchedOffer,
          offerDecisionSnapshot: editorialContext.offerDecisionSnapshot,
          socialMeta: editorialContext.socialMeta,
          scriptTitle: editorialContext.scriptTitle,
          sourceLabel: editorialContext.sourceLabel,
          requireAffiliateDisclosure: editorialContext.requireAffiliateDisclosure,
        }
      : {}),
  });
}
