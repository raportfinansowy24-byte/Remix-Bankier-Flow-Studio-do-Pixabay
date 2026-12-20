export interface ProofSceneCandidate {
  role?: string;
  dataOrigin?: string;
  factIds?: string[];
  offerId?: string;
  calculationId?: string;
}

export interface ProofPromotionOptions<T extends ProofSceneCandidate> {
  clips: T[];
  validNewsFactIds: ReadonlySet<string>;
  activeOfferId?: string;
  activeCalculationId?: string;
  hasGroundedNumber?: (clip: T) => boolean;
  requiredProofCount?: number;
}

/**
 * Returns zero-based middle-scene indexes that can safely be promoted to
 * `proof`. Source-backed qualitative facts are allowed when an article has too
 * few verified numbers; unsupported editorial scenes are never promoted.
 */
export function selectProofScenePromotionIndices<T extends ProofSceneCandidate>(
  options: ProofPromotionOptions<T>,
): number[] {
  const { clips, validNewsFactIds } = options;
  const requiredProofCount = Math.max(0, options.requiredProofCount ?? 2);
  if (clips.length < 6 || requiredProofCount === 0) return [];

  const middle = clips
    .map((clip, index) => ({ clip, index }))
    .filter(({ index }) => index > 0 && index < clips.length - 1);
  const existingProofCount = middle.filter(
    ({ clip }) => String(clip.role || '').toLowerCase() === 'proof',
  ).length;
  const needed = Math.max(0, requiredProofCount - existingProofCount);
  if (needed === 0) return [];

  const candidates = middle
    .filter(({ clip }) => {
      if (String(clip.role || '').toLowerCase() === 'proof') return false;
      if (clip.dataOrigin === 'news') {
        return (clip.factIds || []).some((id) => validNewsFactIds.has(id));
      }
      if (clip.dataOrigin === 'offer') {
        return Boolean(options.activeOfferId && clip.offerId === options.activeOfferId);
      }
      if (clip.dataOrigin === 'calculation') {
        return Boolean(
          options.activeCalculationId && clip.calculationId === options.activeCalculationId,
        );
      }
      return false;
    })
    .sort((a, b) => {
      const score = (clip: T) =>
        (options.hasGroundedNumber?.(clip) ? 100 : 0) +
        (clip.dataOrigin === 'news' ? 10 : 0) +
        (String(clip.role || '').toLowerCase() === 'fact' ? 3 : 0);
      return score(b.clip) - score(a.clip) || a.index - b.index;
    });

  return candidates.slice(0, needed).map(({ index }) => index);
}
