const SEMANTIC_FINAL_REPAIR_LAUNCH_CUTOFF_MS = 47_000;

export interface RetentionRepairWordBudget {
  maxTotalWords: number;
  hookMaxWords: number;
  middleMaxWords: number;
  ctaMaxWords: number;
}

/** Allocates a coherent total word budget across the requested scene count. */
export function getRetentionRepairWordBudget(sceneCount: number): RetentionRepairWordBudget {
  const safeSceneCount = Math.max(3, Math.min(8, Math.trunc(sceneCount) || 8));
  const middleSceneCount = Math.max(1, safeSceneCount - 2);
  const hookMaxWords = 7;
  const ctaMaxWords = 8;
  const middleMaxWords = Math.max(
    3,
    Math.min(8, Math.floor((45 - hookMaxWords - ctaMaxWords) / middleSceneCount)),
  );
  return {
    maxTotalWords: Math.min(45, hookMaxWords + middleSceneCount * middleMaxWords + ctaMaxWords),
    hookMaxWords,
    middleMaxWords,
    ctaMaxWords,
  };
}

/**
 * Allocates a total-word target across middle scenes while reserving five words
 * for the hook and eight for the CTA. This keeps the prompt internally consistent.
 */
export function getSemanticRewriteMiddleSceneTarget(
  sceneCount: number,
  totalWordTarget: number,
): number {
  const middleSceneCount = Math.max(1, sceneCount - 2);
  const targetFromTotalBudget = Math.floor((totalWordTarget - 13) / middleSceneCount);
  const averageSceneCeiling = Math.floor(40 / Math.max(1, sceneCount));
  return Math.max(2, Math.min(targetFromTotalBudget, averageSceneCeiling));
}

/** Allows one final short correction only with at least one call timeout left. */
export function shouldRunSemanticFinalRepair(
  currentWordCount: number,
  maxWordCount: number,
  currentCharCount: number,
  maxCharCount: number,
  elapsedMs: number,
): boolean {
  return (
    (currentWordCount > maxWordCount || currentCharCount > maxCharCount) &&
    elapsedMs < SEMANTIC_FINAL_REPAIR_LAUNCH_CUTOFF_MS
  );
}
