import type { Express } from 'express';
import type {
  CanonicalHookFormula,
  CanonicalVideoFormat,
  CtaDecisionMode,
  EditorialSceneRole,
  FinancialCalculation,
  GeminiTtsVoice,
  GeneratedScript,
  HookFormula,
  MatchedOfferResult,
  NewsFactItem,
  OfferDecisionSnapshot,
  OfferRelevanceAssessment,
  SceneDataOrigin,
  StockSceneRole,
  StructuredOfferSnapshot,
  VideoFormat,
} from '../src/types.ts';
import { formatGeminiError } from './gemini.ts';
import { generatePolishTtsForScript } from './videoAssembly.ts';

/**
 * TTS route extracted from server.ts bootstrap (behaviour-preserving).
 */
export function registerTtsRoutes(app: Express): void {
  app.post('/api/tts/generate', async (req, res) => {
    try {
      const body = (req.body ?? {}) as {
        jobId?: string;
        voice?: GeminiTtsVoice;
        videoFormat?: VideoFormat | CanonicalVideoFormat;
        hookFormula?: HookFormula | CanonicalHookFormula;
        triggersUsed?: string[];
        ctaMode?: CtaDecisionMode;
        forceRegenerate?: boolean;
        schemaVersion?: GeneratedScript['schemaVersion'];
        newsFacts?: NewsFactItem[];
        structuredOffer?: StructuredOfferSnapshot | null;
        offerRelevance?: OfferRelevanceAssessment;
        calculation?: FinancialCalculation | null;
        matchedOffer?: MatchedOfferResult | null;
        offerDecisionSnapshot?: OfferDecisionSnapshot;
        socialMeta?: GeneratedScript['socialMeta'];
        clips?: Array<{
          clipIndex: number;
          text: string;
          role?: StockSceneRole;
          onScreenText?: string;
          targetDurationSec?: number;
          sourceLabel?: string;
          dataOrigin?: SceneDataOrigin;
          sceneRole?: EditorialSceneRole;
          factIds?: string[];
          offerId?: string;
          calculationId?: string;
          protectedFactNumbers?: string[];
          protectedConditionSummary?: string;
        }>;
      };

      const validRoles = new Set<StockSceneRole>([
        'hook',
        'fact',
        'proof',
        'context',
        'payoff_cta',
      ]);
      const validDataOrigins = new Set<SceneDataOrigin>([
        'news',
        'offer',
        'calculation',
        'editorial',
      ]);
      const validEditorialRoles = new Set<EditorialSceneRole>([
        'hook',
        'news_fact',
        'viewer_impact',
        'market_example',
        'conditions',
        'payoff',
        'cta',
      ]);

      const clips = Array.isArray(body.clips)
        ? body.clips
            .filter(
              (c): c is NonNullable<typeof body.clips>[number] =>
                Number.isInteger(c?.clipIndex) &&
                c.clipIndex >= 1 &&
                c.clipIndex <= 8 &&
                typeof c?.text === 'string',
            )
            .map((c) => ({
              clipIndex: c.clipIndex,
              text: c.text,
              ...(c.role && validRoles.has(c.role) ? { role: c.role } : {}),
              ...(typeof c.onScreenText === 'string' && c.onScreenText.trim()
                ? { onScreenText: c.onScreenText.trim() }
                : {}),
              ...(typeof c.targetDurationSec === 'number' && Number.isFinite(c.targetDurationSec)
                ? { targetDurationSec: c.targetDurationSec }
                : {}),
              ...(typeof c.sourceLabel === 'string' && c.sourceLabel.trim()
                ? { sourceLabel: c.sourceLabel.trim() }
                : {}),
              ...(c.dataOrigin && validDataOrigins.has(c.dataOrigin) ? { dataOrigin: c.dataOrigin } : {}),
              ...(c.sceneRole && validEditorialRoles.has(c.sceneRole) ? { sceneRole: c.sceneRole } : {}),
              ...(Array.isArray(c.factIds)
                ? { factIds: c.factIds.filter((f): f is string => typeof f === 'string') }
                : {}),
              ...(typeof c.offerId === 'string' && c.offerId.trim() ? { offerId: c.offerId.trim() } : {}),
              ...(typeof c.calculationId === 'string' && c.calculationId.trim()
                ? { calculationId: c.calculationId.trim() }
                : {}),
              ...(Array.isArray(c.protectedFactNumbers)
                ? { protectedFactNumbers: c.protectedFactNumbers.filter((n): n is string => typeof n === 'string') }
                : {}),
              ...(typeof c.protectedConditionSummary === 'string' && c.protectedConditionSummary.trim()
                ? { protectedConditionSummary: c.protectedConditionSummary.trim() }
                : {}),
            }))
        : [];

      if (clips.length === 0) {
        res.status(400).json({ error: 'Przekaż co najmniej jeden tekst sceny dla lektora PL.' });
        return;
      }

      const result = await generatePolishTtsForScript({
        jobId: body.jobId,
        voice: body.voice ?? 'Charon',
        videoFormat: body.videoFormat,
        hookFormula: body.hookFormula,
        triggersUsed: Array.isArray(body.triggersUsed)
          ? body.triggersUsed.filter((t): t is string => typeof t === 'string')
          : undefined,
        ctaMode: body.ctaMode,
        forceRegenerate: Boolean(body.forceRegenerate),
        requireStockReady: true,
        schemaVersion: body.schemaVersion,
        newsFacts: Array.isArray(body.newsFacts) ? body.newsFacts : undefined,
        structuredOffer: body.structuredOffer,
        offerRelevance: body.offerRelevance,
        calculation: body.calculation,
        matchedOffer: body.matchedOffer,
        offerDecisionSnapshot: body.offerDecisionSnapshot,
        socialMeta: body.socialMeta,
        clips,
      });
      res.json(result);
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : '';
      if (rawMsg.startsWith('QA_BLOCKED:')) {
        res.status(422).json({
          error: rawMsg.replace(/^QA_BLOCKED:\s*/, ''),
          qaStatus: 'blocked',
        });
        return;
      }
      const formatted = formatGeminiError(err);
      res.status(formatted.status).json({
        error: formatted.message,
        ...(formatted.contextSummary ? { contextSummary: formatted.contextSummary } : {}),
        ...(formatted.exhaustedKeys ? { exhaustedKeys: formatted.exhaustedKeys } : {}),
      });
    }
  });
}
