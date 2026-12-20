const SEMANTIC_FINAL_REPAIR_LAUNCH_CUTOFF_MS = 47_000;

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
  elapsedMs: number,
): boolean {
  return currentWordCount > maxWordCount && elapsedMs < SEMANTIC_FINAL_REPAIR_LAUNCH_CUTOFF_MS;
}
