export const DEFAULT_AI_CONFIG = Object.freeze({
  profileKey: 'BALANCED',
  difficultyKey: 'UNFAIR'
});

/**
 * Per-difficulty search and decision presets:
 * - `EASY`: 1-ply myopic horizon, no opponent MIN rollouts, no pondering,
 *   novice heuristic blind spots, and guardrailed suboptimal move variety.
 * - `MEDIUM`: 3-ply combo horizon, `FULL_FACE`-only opponent race check,
 *   no background pondering, and mild selection imperfection among close top lines.
 * - `HARD`: Full-depth progressive Minimax with paired (`FULL_FACE` + `FULL_CONTROL`)
 *   Fair MIN rollouts, pondering, and strict `#1` move selection.
 * - `UNFAIR`: Full-depth progressive Minimax with hidden-hand/topdeck visibility (`unfair: true`).
 */
export const DIFFICULTY_PRESETS = Object.freeze({
  EASY: Object.freeze({
    unfair: false,
    enablePonder: false,
    reuseTree: false,
    minRolloutMode: 'NONE',
    myopicHeuristics: true,
    selectionScoreSlack: 20,
    sacrificeScoreSlack: 18,
    timeBudgetMs: 200,
    ponderTimeBudgetMs: 60,
    minReserveMs: 0,
    maxSliceMs: 60,
    minSliceMs: 0,
    baselineMaxDepth: 1,
    maxSearchDepth: 1,
    baselineOpponentDepth: 0,
    maxOpponentPlies: 0,
    rngSamples: 1
  }),
  MEDIUM: Object.freeze({
    unfair: false,
    enablePonder: false,
    reuseTree: true,
    minRolloutMode: 'FACE_ONLY',
    myopicHeuristics: false,
    selectionScoreSlack: 8,
    sacrificeScoreSlack: 10,
    timeBudgetMs: 600,
    ponderTimeBudgetMs: 100,
    minReserveMs: 140,
    maxSliceMs: 100,
    minSliceMs: 100,
    baselineMaxDepth: 3,
    maxSearchDepth: 3,
    baselineOpponentDepth: 3,
    maxOpponentPlies: 8,
    rngSamples: 2
  }),
  HARD: Object.freeze({
    unfair: false,
    enablePonder: true,
    reuseTree: true,
    minRolloutMode: 'FULL',
    myopicHeuristics: false,
    selectionScoreSlack: 0,
    sacrificeScoreSlack: 0,
    timeBudgetMs: 1400,
    ponderTimeBudgetMs: 150,
    minReserveMs: 260,
    maxSliceMs: 150,
    minSliceMs: 150,
    baselineMaxDepth: 6,
    maxSearchDepth: 64,
    baselineOpponentDepth: 5,
    maxOpponentPlies: 64,
    rngSamples: 4
  }),
  UNFAIR: Object.freeze({
    unfair: true,
    enablePonder: true,
    reuseTree: true,
    minRolloutMode: 'FULL',
    myopicHeuristics: false,
    selectionScoreSlack: 0,
    sacrificeScoreSlack: 0,
    timeBudgetMs: 1400,
    ponderTimeBudgetMs: 150,
    minReserveMs: 260,
    maxSliceMs: 150,
    minSliceMs: 150,
    baselineMaxDepth: 6,
    maxSearchDepth: 64,
    baselineOpponentDepth: 5,
    maxOpponentPlies: 64,
    rngSamples: 4
  })
});

/**
 * Resolves the normalized search configuration for a `MinimaxAI` instance,
 * layering explicit `options` overrides on top of `DIFFICULTY_PRESETS[difficultyKey]`.
 */
export function normalizeSearchConfig(
  profile,
  profileKey,
  difficultyKey,
  difficultyValue,
  options = {}
) {
  const normalizedKey = String(difficultyKey || DEFAULT_AI_CONFIG.difficultyKey).toUpperCase();
  const preset = DIFFICULTY_PRESETS[normalizedKey] || DIFFICULTY_PRESETS.HARD;
  const unfair = Boolean(options.unfair ?? preset.unfair);

  const safetyMaxPlies = Math.max(1, options.safetyMaxPlies ?? 64);
  const baselineMaxDepth = Math.max(
    1,
    options.baselineMaxDepth ?? options.maxDepth ?? preset.baselineMaxDepth
  );
  const maxSearchDepth = Math.min(
    safetyMaxPlies,
    Math.max(1, options.maxSearchDepth ?? preset.maxSearchDepth)
  );
  const baselineOpponentDepth = Math.max(
    0,
    options.baselineOpponentDepth ?? options.maxOpponentDepth ?? preset.baselineOpponentDepth
  );
  const maxOpponentPlies = Math.min(
    safetyMaxPlies,
    Math.max(0, options.maxOpponentPlies ?? preset.maxOpponentPlies)
  );

  const baselineMinExpansions =
    options.baselineMinExpansions ??
    options.maxMinExpansionsPerLeaf ??
    (unfair ? 48 : 36);

  return {
    profileKey,
    difficultyKey: normalizedKey,
    profile,
    topXPercent: difficultyValue,
    unfair,
    debug: options.debug ?? true,

    enablePonder: Boolean(options.enablePonder ?? preset.enablePonder),
    minRolloutMode: options.minRolloutMode ?? preset.minRolloutMode,
    myopicHeuristics: Boolean(options.myopicHeuristics ?? preset.myopicHeuristics),
    selectionScoreSlack: Math.max(0, options.selectionScoreSlack ?? preset.selectionScoreSlack),
    sacrificeScoreSlack: Math.max(0, options.sacrificeScoreSlack ?? preset.sacrificeScoreSlack),

    timeBudgetMs: options.timeBudgetMs ?? preset.timeBudgetMs,
    ponderTimeBudgetMs: options.ponderTimeBudgetMs ?? preset.ponderTimeBudgetMs,
    minReserveMs: options.minReserveMs ?? preset.minReserveMs,
    maxSliceMs: options.maxSliceMs ?? preset.maxSliceMs,
    minSliceMs: options.minSliceMs ?? preset.minSliceMs,

    baselineMaxDepth: Math.min(baselineMaxDepth, maxSearchDepth),
    maxSearchDepth,
    baselineOpponentDepth,
    maxOpponentPlies,
    baselineMinExpansions,
    minStagnationLimit: options.minStagnationLimit ?? 64,
    minVerificationChecks:
      options.minVerificationChecks ?? Math.min(12, baselineMinExpansions),
    safetyMaxPlies,

    maxExpansionDecay: options.maxExpansionDecay ?? 0.25,
    minExpansionDecay: options.minExpansionDecay ?? 0.25,

    rngSamples: Math.max(1, options.rngSamples ?? preset.rngSamples),
    reuseTree: Boolean(options.reuseTree ?? preset.reuseTree),
    workerCount: Math.max(1, options.workerCount ?? 1)
  };
}