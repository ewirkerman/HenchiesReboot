export const DEFAULT_AI_CONFIG = Object.freeze({
  profileKey: 'BALANCED',
  difficultyKey: 'UNFAIR'
});

export function normalizeSearchConfig(profile, profileKey, difficultyKey, difficultyValue, options = {}) {
  const unfair = Boolean(options.unfair ?? (difficultyKey === 'UNFAIR'));
  const baselineMinExpansions = options.baselineMinExpansions ??
    options.maxMinExpansionsPerLeaf ??
    (unfair ? 48 : 36);

  return {
    profileKey,
    difficultyKey,
    profile,
    topXPercent: difficultyValue,
    unfair,
    debug: options.debug ?? true,

    timeBudgetMs: options.timeBudgetMs ?? 1400,
    ponderTimeBudgetMs: options.ponderTimeBudgetMs ?? 150,
    minReserveMs: options.minReserveMs ?? 260,
    maxSliceMs: options.maxSliceMs ?? 150,
    minSliceMs: options.minSliceMs ?? 150,

    baselineMaxDepth: options.baselineMaxDepth ?? options.maxDepth ?? 6,
    baselineOpponentDepth: options.baselineOpponentDepth ?? options.maxOpponentDepth ?? 5,
    baselineMinExpansions,
    minStagnationLimit: options.minStagnationLimit ?? 64,
    minVerificationChecks: options.minVerificationChecks ??
      Math.min(12, baselineMinExpansions),
    safetyMaxPlies: options.safetyMaxPlies ?? 64,

    maxExpansionDecay: options.maxExpansionDecay ?? 0.25,
    minExpansionDecay: options.minExpansionDecay ?? 0.25,

    rngSamples: Math.max(1, options.rngSamples ?? 4),
    reuseTree: options.reuseTree ?? true,
    workerCount: Math.max(1, options.workerCount ?? 1)
  };
}
