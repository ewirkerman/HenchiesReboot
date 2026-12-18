// Minimax AI Engine
import { BaseAIEngine, getActionEntityId, getFreeActionKey } from './base.js';
import { canPlayCard, executeSacrificeDecision } from '../engine/flow.js';
import {
  GameEngine,
  canAffordCost,
  evaluatePayment,
  getEntityAvailableActions,
  getOwnerId,
  hasEngineFlag,
  isNameOrIdOnBoard,
  resolveTargetById
} from '../engine/index.js';
import {
  nowMs,
  getOpponentId,
  isPlayerDead,
  prepareSimState,
  cloneSimBranchState,
  prepareOpponentTurnState,
  hashGameState,
  getSourceBranchSignature,
  getCardCostByTribe,
  getPlayerMaxResByTribe,
  forEachBoardUnit
} from './minimax/state_utils.js';
import {
  AI_PROFILES,
  computePlayerCurveNeeds,
  computeTargetResourcesByTribe,
  computeTotalMissingResources,
  evaluateStateWithProfile,
  evaluateCrackBackScore,
  captureMinRolloutPreSnapshot,
  evaluateMinRolloutScore,
  classifyAvatarTauntOption,
  isDominatedTacticalOption,
  orderActionsForPop
} from './minimax/heuristics.js';
import {
  isBriefSummon,
  isCardPlayAction,
  resolveActionAbilities,
  inspectAbilityPacificationProfile,
  evaluatePacificationTargetImpact
} from './minimax/ability_heuristics.js';
import {
  summarizeOpposingAttackers,
  computeUnblockedNextTurnDamage,
  getFairHiddenThreat
} from './minimax/board_heuristics.js';
import { getProfileHpWeights } from './minimax/heuristic_profiles.js';
import { isBlockerAction } from './minimax/action_ordering.js';
import {
  ACTION_COST_PER_STEP,
  OPPONENT_STEP_TIEBREAKER,
  createSearchNode,
  isMaxLeafVerified,
  getVerifiedMaxSubtree,
  rebaseSubtreeAsRoot,
  isActionSameSignature,
  backpropagate,
  recomputeMaxSubtreeScores,
  pickBestMaxNode,
  findCurrentWinningMaxLeaf,
  selectMinVerificationTarget
} from './minimax/tree.js';
import {
  formatMoveDescription,
  logSearchTelemetry,
  logChosenMove,
  logPassAnalysis
} from './minimax/logger.js';
import { MinimaxWorkerPool } from './minimax/worker_pool.js';
import { normalizeSearchConfig } from './minimax/config.js';
import { MoveSimulator, pickConservativeSampleState } from './minimax/move_simulator.js';

export {
  AI_PROFILES,
  evaluateStateWithProfile,
  getCardCostByTribe,
  getPlayerMaxResByTribe,
  hashGameState
};

export const AI_DIFFICULTIES = {
  UNFAIR: 1,
  HARD: 1,
  MEDIUM: 10,
  EASY: 50
};

// Tiny per-step tie-breaker on deterministic lethal scores (99999 - 0.005 * depth)
// so 2-step direct kills strictly outrank 6-step Blocker/filler kills while still
// satisfying >= 90000 terminal checks and formatting as 99999.0 in telemetry.
const LETHAL_STEP_PENALTY = 0.005;
const SHORTEST_LETHAL_REFINE_MS = 150;

const MANDATORY_TARGETED_PLAY_TRIGGERS = new Set([
  'PLAY',
  'ON_BE_PLAYED',
  'ON_PLAY',
  'ON_PLAYED',
  'MODIFY_PLAY',
  'PLAYED'
]);

/**
 * Updates `rootMove` across an entire reused depth-1 child subtree (including
 * attached `passChild` MIN nodes) so deeper lethal discoveries match the live
 * root child reference and preserve `cachedSubtree` across multi-step kills.
 */
function updateSubtreeRootMove(rootChild, newRootMove) {
  const stack = [rootChild];
  while (stack.length > 0) {
    const curr = stack.pop();
    if (!curr) continue;
    curr.rootMove = newRootMove;
    if (curr.passChild) {
      curr.passChild.rootMove = newRootMove;
    }
    for (let i = 0; i < curr.children.length; i++) {
      stack.push(curr.children[i]);
    }
  }
}

/**
 * Counts how many active attackers on `actorPlayer`'s board are fragile against
 * `retaliationStr` (durability <= `retaliationStr`), optionally requiring `readiness >= 1`.
 */
function countActorFragileAttackers(state, actorPlayer, retaliationStr, readyOnly = false) {
  if (!actorPlayer || retaliationStr <= 0) return 0;
  if (!readyOnly) {
    const summary = summarizeOpposingAttackers(state, actorPlayer);
    if (retaliationStr === 1) return summary.hpLe1;
    if (retaliationStr === 2) return summary.hpLe2;
    if (retaliationStr === 3) return summary.hpLe3;
    return summary.attackerCount;
  }

  let count = 0;
  forEachBoardUnit(actorPlayer, (u) => {
    const readiness = u.readiness !== undefined ? Number(u.readiness) : 1;
    if (readiness < 1) return;
    if ((Number(u.strength) || 0) <= 0) return;
    const dur = Math.max(1, (Number(u.health) || 0) + (Number(u.armor) || 0));
    if (dur <= retaliationStr) count++;
  });
  return count;
}

/**
 * Computes a positive priority boost for non-attack removal and disabling actions
 * (`Vanish`, `Bounce`, `Blink`, `Stomp`, `The Main Event`, `Sideshow`, `Fear`,
 * `Siren's Song`, `Turn to Stone`, `Crack the Whip`, `Shiv`) targeting opposing threats.
 * Uses channel-matched scoring for pacification spells so `Fear` / `Siren's Song` /
 * `Turn to Stone` prioritize 2+ strength threats, manual engines (`Warhead`),
 * equipped hosts, and anti-swarm walls (`1/6` vs `1/1`s) while giving `0` boost
 * to zero-impact targets (`0/1 Bone Guard`) and vanilla `1/1`s.
 */
function computeRemovalOrderingBoost(state, option, actorId, defenderId, rolloutType = null) {
  const act = option?.action;
  if (!state || !act || act.type === 'PASS') return 0;
  if (act.actionType === 'ATTACK' || act.abilityId === 'native_attack') return 0;

  const candidateAbilities = resolveActionAbilities(state, act);
  if (candidateAbilities.length === 0) return 0;

  if (option.targetId) {
    const targetEntity = resolveTargetById(state, option.targetId);
    if (!targetEntity) return 0;
    const targetOwner = targetEntity.ownerId || getOwnerId(state, targetEntity);
    if (!targetOwner || targetOwner === actorId) return 0;

    const targetDurability = Math.max(
      1,
      (Number(targetEntity.health) || 0) + (Number(targetEntity.armor) || 0)
    );

    let bestTier = 0;
    let bestPacifyProfile = null;
    for (let i = 0; i < candidateAbilities.length; i++) {
      const prof = inspectAbilityPacificationProfile(state, candidateAbilities[i]);
      let tier = 0;
      if (prof.hasHardRemoval) {
        tier = 3;
      } else if (prof.maxDamage > 0) {
        tier = prof.maxDamage >= targetDurability ? 3 : 2;
      } else if (prof.setsLine === 'sideline') {
        tier = 1.75;
      } else if (prof.hasPacifyEffect) {
        tier = 1.5;
      }

      if (tier > bestTier) {
        bestTier = tier;
      }
      if ((prof.hasPacifyEffect || prof.setsLine) && !bestPacifyProfile) {
        bestPacifyProfile = prof;
      }
    }
    if (bestTier <= 0) return 0;

    if (targetEntity.type === 'avatar') {
      return (rolloutType === 'FULL_FACE' && bestTier >= 2) ? 60 : 0;
    }

    const defLines = state.players?.[targetOwner]?.lines;
    const isGuard = Boolean(
      defLines?.bodyguard?.includes(targetEntity) ||
      defLines?.taunt?.includes(targetEntity)
    );

    // Channel-matched scoring for pure pacification and positional-pacification spells
    if (bestTier < 2 && bestPacifyProfile) {
      const impact = evaluatePacificationTargetImpact(
        state,
        bestPacifyProfile,
        targetEntity,
        targetOwner
      );
      if (!impact.hasAnyImpact) return 0;

      if (rolloutType === 'FULL_FACE') {
        if (impact.lineImpact === 'UNBLOCKS_ENEMY' && isGuard) {
          return 130 + (Math.min(6, targetDurability) * 10);
        }
        if (impact.retaliationStrStopped > 0 && isGuard) {
          const readyFragile = countActorFragileAttackers(
            state,
            state.players?.[actorId],
            impact.retaliationStrStopped,
            true
          );
          if (readyFragile >= 2 || (readyFragile >= 1 && targetDurability >= 3)) {
            return 70 + (readyFragile * 16);
          }
        }
        return 0;
      }

      const offenseBoost = impact.effectiveStrStopped >= 2
        ? (impact.effectiveStrStopped * 22)
        : (impact.effectiveStrStopped > 0 ? 4 : 0);
      const burstBoost = (impact.powerStopped * 18) + (impact.attackBurstStopped ? 28 : 0);
      const manualBoost = impact.manualCountStopped * 26;
      const gearBoost = impact.friendlyAttachmentCount * 22;
      const sidelineBoost = impact.lineImpact === 'UNBLOCKS_ENEMY'
        ? (isGuard ? 65 : 40)
        : 0;

      let antiSwarmRetalBoost = 0;
      if (impact.retaliationStrStopped > 0 && impact.isBlockingTarget && targetDurability >= 3) {
        const fragileAttackers = countActorFragileAttackers(
          state,
          state.players?.[actorId],
          impact.retaliationStrStopped,
          false
        );
        if (fragileAttackers >= 2) {
          antiSwarmRetalBoost = 24 + Math.min(36, targetDurability * 6);
        }
      }

      // Give vanilla 1/1s (no manuals, bursts, gear, swarm-blocking, or displacement) 0 boost
      // so proactive plays and attacks always explore first.
      if (
        sidelineBoost === 0 &&
        manualBoost === 0 &&
        burstBoost === 0 &&
        gearBoost === 0 &&
        antiSwarmRetalBoost === 0 &&
        impact.effectiveStrStopped <= 1 &&
        targetDurability <= 2
      ) {
        return 0;
      }

      const guardGiftPenalty = impact.lineImpact === 'GIFTS_ENEMY_GUARD' ? 28 : 0;
      const channelScore =
        offenseBoost +
        burstBoost +
        manualBoost +
        gearBoost +
        sidelineBoost +
        antiSwarmRetalBoost -
        guardGiftPenalty;
      if (channelScore <= 0) return 0;

      const durabilityTie = channelScore >= 20 ? Math.min(18, targetDurability * 3) : 0;
      return Math.max(12, 45 + channelScore + durabilityTie);
    }

    // Hard removal & direct damage (`tier >= 2`)
    if (rolloutType === 'FULL_FACE' && !isGuard) return 0;

    const isSideline = Boolean(defLines?.sideline?.includes(targetEntity));
    const tStr = Math.max(0, Number(targetEntity.strength) || 0);
    const tAbil = Array.isArray(targetEntity.abilities)
      ? targetEntity.abilities.filter((a) => a?.abilityId !== 'native_attack' && a?.abilityId !== 'native_play').length
      : 0;
    const targetValue =
      (tStr * 14) +
      (Math.min(6, targetDurability) * 6) +
      (tAbil * 6) +
      (isGuard ? 28 : 0) -
      (isSideline ? 12 : 0);

    return Math.max(10, (bestTier * 65) + targetValue);
  }

  // Untargeted enemy sweepers / random enemy pings (`The Main Event`, `Shiv`)
  if (rolloutType === 'FULL_FACE') return 0;
  let bestUntargetedTier = 0;
  let hitsAll = false;
  for (let i = 0; i < candidateAbilities.length; i++) {
    const prof = inspectAbilityPacificationProfile(state, candidateAbilities[i]);
    const tier = prof.hasHardRemoval ? 3 : (prof.maxDamage >= 2 ? 3 : (prof.maxDamage > 0 ? 2 : 0));
    if (prof.hitsEnemyOrAll && tier > bestUntargetedTier) {
      bestUntargetedTier = tier;
      hitsAll = prof.hitsAllUnits;
    }
  }
  if (bestUntargetedTier < 2 || !defenderId) return 0;

  let enemyUnits = 0;
  let enemyWeight = 0;
  forEachBoardUnit(state.players?.[defenderId], (u) => {
    enemyUnits++;
    enemyWeight += 1 + Math.max(0, Number(u.strength) || 0) + Math.max(0, Number(u.health) || 0);
  });
  if (enemyUnits === 0) return 0;

  if (hitsAll) {
    let allyWeight = 0;
    forEachBoardUnit(state.players?.[actorId], (u) => {
      allyWeight += 1 + Math.max(0, Number(u.strength) || 0) + Math.max(0, Number(u.health) || 0);
    });
    if (enemyWeight <= allyWeight) return 0;
    return 220 + ((enemyWeight - allyWeight) * 8);
  }

  return (bestUntargetedTier * 50) + Math.min(40, enemyUnits * 8);
}

/**
 * Wraps `orderActionsForPop` (ascending stack order where `.pop()` pops last first)
 * so high-value enemy removal and guard-clearing plays/abilities rise ahead of
 * passive artifact/unit setup while preserving baseline ordering among all other moves.
 */
function orderActionsWithRemovalBoost(state, options, actorId, defenderId, rolloutType = null) {
  const ordered = orderActionsForPop(state, options, actorId, defenderId, rolloutType);
  const n = ordered.length;
  if (n <= 1) return ordered;

  let hasAnyRemoval = false;
  const boosts = new Array(n);
  for (let i = 0; i < n; i++) {
    const boost = computeRemovalOrderingBoost(state, ordered[i], actorId, defenderId, rolloutType);
    boosts[i] = boost;
    if (boost > 0) hasAnyRemoval = true;
  }
  if (!hasAnyRemoval) return ordered;

  const spanShift = rolloutType === 'FULL_CONTROL'
    ? (n * 1.25)
    : (rolloutType === 'FULL_FACE' ? (n * 1.1) : (n * 0.85));

  const decorated = ordered.map((opt, idx) => ({
    opt,
    rank: boosts[idx] > 0
      ? (idx + spanShift + (boosts[idx] * 0.06))
      : idx
  }));
  decorated.sort((a, b) => a.rank - b.rank);
  return decorated.map((entry) => entry.opt);
}

/**
 * Progressive Anytime MAX search evaluated with paired greedy MIN rollouts.
 * Orchestrates sacrifice evaluation, intra-turn subtree reuse, per-turn MIN
 * rollout caching, Fair/Unfair RNG handling, and verification-debt-gated
 * MAX <-> MIN search within a strict per-move time budget.
 */
export class MinimaxAI extends BaseAIEngine {
  constructor(playerId, profileKey = 'BALANCED', difficultyKey = 'HARD', options = {}) {
    super(playerId);
    const profile = AI_PROFILES[profileKey] || AI_PROFILES.BALANCED;
    const difficultyValue = AI_DIFFICULTIES[difficultyKey] || AI_DIFFICULTIES.HARD;
    const config = normalizeSearchConfig(
      profile,
      profileKey,
      difficultyKey,
      difficultyValue,
      options
    );
    Object.assign(this, config);

    this.ply1RngSamples = Math.max(1, options.ply1RngSamples ?? Math.min(2, this.rngSamples));
    this.interMoveYieldMs = Math.max(0, options.interMoveYieldMs ?? 30);
    this.ponderSliceMs = Math.max(20, options.ponderSliceMs ?? Math.min(80, this.ponderTimeBudgetMs));
    this.ponderYieldMs = Math.max(50, options.ponderYieldMs ?? 250);
    this.maxPonderSlices = options.maxPonderSlices > 0 ? options.maxPonderSlices : Infinity;
    this.ponderDebounceMs = Math.max(0, options.ponderDebounceMs ?? 250);
    this.searchTimeoutMs = Math.max(
      this.timeBudgetMs + 1500,
      options.searchTimeoutMs ?? (this.timeBudgetMs + 2500)
    );
    this.cachedSubtree = null;
    this.cachedSubtreeSkipReason = null;
    this.minRolloutCache = new Map();
    this.minRolloutCacheTurnKey = null;
    this.maxMinRolloutCacheSize = Math.max(128, options.maxMinRolloutCacheSize ?? 2048);
    this.lastSearchRoot = null;
    this.ponderGeneration = 0;
    this.ponderSourceKey = null;
    this.ponderSourceState = null;
    this.ponderSourceRevision = null;
    this.currentSearchSeed = 0x9E3779B9;
    this.activeRngTracker = null;
    this.isPondering = false;
    this.moveSimulator = new MoveSimulator(this);
    this.workerPool = new MinimaxWorkerPool(import.meta.url, this.workerCount, this.debug);
  }

  resetTurn() {
    super.resetTurn();
    this.cachedSubtree = null;
    this.cachedSubtreeSkipReason = null;
    this.minRolloutCache.clear();
    this.minRolloutCacheTurnKey = null;
  }

  terminateWorkerPool() {
    this.workerPool.terminate();
  }

  getWorkerConfig() {
    return {
      playerId: this.playerId,
      profileKey: this.profileKey,
      difficultyKey: this.difficultyKey,
      usedFreeActions: [...this.usedFreeActions],
      options: {
        unfair: this.unfair,
        debug: this.debug,
        enablePonder: this.enablePonder,
        minRolloutMode: this.minRolloutMode,
        myopicHeuristics: this.myopicHeuristics,
        selectionScoreSlack: this.selectionScoreSlack,
        sacrificeScoreSlack: this.sacrificeScoreSlack,
        timeBudgetMs: this.timeBudgetMs,
        ponderTimeBudgetMs: this.ponderTimeBudgetMs,
        ponderSliceMs: this.ponderSliceMs,
        ponderYieldMs: this.ponderYieldMs,
        maxPonderSlices: this.maxPonderSlices,
        ponderDebounceMs: this.ponderDebounceMs,
        searchTimeoutMs: this.searchTimeoutMs,
        minReserveMs: this.minReserveMs,
        maxSliceMs: this.maxSliceMs,
        minSliceMs: this.minSliceMs,
        baselineMaxDepth: this.baselineMaxDepth,
        maxSearchDepth: this.maxSearchDepth,
        baselineOpponentDepth: this.baselineOpponentDepth,
        maxOpponentPlies: this.maxOpponentPlies,
        baselineMinExpansions: this.baselineMinExpansions,
        minStagnationLimit: this.minStagnationLimit,
        minVerificationChecks: this.minVerificationChecks,
        safetyMaxPlies: this.safetyMaxPlies,
        maxExpansionDecay: this.maxExpansionDecay,
        minExpansionDecay: this.minExpansionDecay,
        rngSamples: this.rngSamples,
        reuseTree: this.reuseTree,
        maxMinRolloutCacheSize: this.maxMinRolloutCacheSize
      }
    };
  }

  discardPonder() {
    this.ponderGeneration++;
    this.ponderSourceKey = null;
    this.ponderSourceState = null;
    this.ponderSourceRevision = null;
    this.minRolloutCache.clear();
    this.minRolloutCacheTurnKey = null;
    this.workerPool.cancelPonder(this.ponderGeneration);
  }

  ponderOpponentTurnEnd(state) {
    if (!this.enablePonder || !this.reuseTree || !state || state.status === 'finished') {
      this.discardPonder();
      return false;
    }
    // Preserve any warm ponder tree once control transitions to this AI's turn.
    if (state.activePlayerId === this.playerId) {
      return false;
    }
    if (state.turnPhase !== 'ACTION_PHASE') {
      this.discardPonder();
      return false;
    }

    const sourceRevision = [
      state.activePlayerId || '',
      state.turnPhase || '',
      state.turnNumber ?? '',
      state.actionIndex ?? '',
      state.history_log?.length ?? ''
    ].join('|');
    if (state === this.ponderSourceState &&
      sourceRevision === this.ponderSourceRevision) return false;

    // Avoid synchronous full-state hashing on the main thread; the persistent
    // worker hashes the state off-thread and skips restarting if unchanged.
    this.ponderSourceKey = sourceRevision;
    this.ponderSourceState = state;
    this.ponderSourceRevision = sourceRevision;
    const generation = ++this.ponderGeneration;
    return this.workerPool.startPonder(
      state,
      this.getWorkerConfig(),
      generation,
      null
    );
  }

  // ==========================================================================
  // Move Simulation, Transposition Tracking & Fair/Unfair CRN Sampling
  // ==========================================================================

  simulateAndEvaluateMove(
    baseState,
    actorPlayerId,
    move,
    opponentId,
    isOpponentMove = false,
    maxSamples = this.rngSamples,
    visitedHashes = null,
    candidateDepth = Infinity,
    phaseLabel = 'SIM',
    sampleOffset = 0
  ) {
    return this.moveSimulator.simulateAndEvaluateMove(
      baseState,
      actorPlayerId,
      move,
      opponentId,
      isOpponentMove,
      maxSamples,
      visitedHashes,
      candidateDepth,
      phaseLabel,
      sampleOffset
    );
  }

  /**
   * Returns true when a simulated move's post-state can safely populate and query
   * `visitedMaxHashes` (all deterministic moves, plus single-sample `UNFAIR` moves
   * where deck order and PRNG trajectories are deterministic).
   */
  isSimTranspositionSafe(sim) {
    if (!sim) return false;
    if (typeof sim.transpositionSafe === 'boolean') return sim.transpositionSafe;
    return !sim.nonDeterministic || (this.unfair && (sim.samples || 1) <= 1);
  }

  /**
   * Returns true only when `sim.lethal` is 100% deterministic under the active
   * difficulty mode (always in `UNFAIR`; requires zero ancestor or current-step
   * RNG/hidden-deck sampling in Fair mode).
   */
  isGuaranteedDeterministicLethal(parentNode, sim) {
    if (!sim?.lethal) return false;
    if (this.unfair) return true;
    return !parentNode?.nonDeterministic && !sim.nonDeterministic;
  }

  /**
   * Captures a canonical signature for a `Blocker` activation in `parentState`
   * so directly consecutive `Blocker` activations from the same source break
   * symmetry lexicographically without restricting interleaved `Scurry` / attack combos.
   */
  computeBlockerParentSig(parentState, opt) {
    if (!parentState || !opt?.targetId || !isBlockerAction(parentState, opt)) {
      return null;
    }
    const actorId = getActionEntityId(opt.action) || '';
    const abilKey =
      opt.action.abilityInstanceId ||
      opt.action.abilityId ||
      opt.action.abilityName ||
      'blocker';
    const targetSig = getSourceBranchSignature(parentState, opt.targetId);
    return `${actorId}|${abilKey}::${targetSig}`;
  }

  /**
   * Computes a step-level play-commitment patience offset (Approach C) when casting
   * a pure pacification spell (or a positional-pacification spell whose line shift
   * does not unblock anything) from hand onto an enemy unit.
   * Keeps `scoreHand` / card draw / sacrifice math untouched while holding `Fear`
   * (even with 2 copies in hand) against vanilla `1/1`s unless facing lethal danger.
   */
  computePlayCommitmentPenalty(baseState, move, opponentId) {
    if (this.myopicHeuristics || !baseState || !move?.action || !move.targetId) return 0;
    const act = move.action;
    if (!isCardPlayAction(act)) return 0;

    const sourceId = getActionEntityId(act);
    const sourceEntity = sourceId ? resolveTargetById(baseState, sourceId) : null;
    if (!sourceEntity || String(sourceEntity.type || '').toLowerCase() !== 'spell') return 0;

    const targetEntity = resolveTargetById(baseState, move.targetId);
    if (!targetEntity || targetEntity.type === 'avatar') return 0;
    const targetOwner = targetEntity.ownerId || getOwnerId(baseState, targetEntity);
    if (!targetOwner || targetOwner === this.playerId) return 0;

    const abilities = resolveActionAbilities(baseState, act);
    if (abilities.length === 0) return 0;

    let appliesCommitment = true;
    for (let i = 0; i < abilities.length; i++) {
      const prof = inspectAbilityPacificationProfile(baseState, abilities[i]);
      if (!prof.isPureOrPositionalPacify) {
        appliesCommitment = false;
        break;
      }
      if (!prof.isPurePacify) {
        const impact = evaluatePacificationTargetImpact(baseState, prof, targetEntity, targetOwner);
        if (impact.lineImpact === 'UNBLOCKS_ENEMY') {
          appliesCommitment = false;
          break;
        }
      }
    }
    if (!appliesCommitment) return 0;

    const boardWeight = this.profile?.boardWeight || 3;
    const { selfHpWeight } = getProfileHpWeights(this.profile || {});
    const baseCommitment = (2.6 * boardWeight) + (1.6 * selfHpWeight);

    // Keep patience strong for 1 and 2 copies in hand; relax only on 3+ copies.
    const actor = baseState.players?.[this.playerId];
    let copiesInHand = 0;
    if (Array.isArray(actor?.hand) && sourceEntity.id) {
      for (let i = 0; i < actor.hand.length; i++) {
        if (actor.hand[i]?.id === sourceEntity.id) copiesInHand++;
      }
    }
    let mult = copiesInHand >= 3 ? 0.40 : (copiesInHand === 2 ? 0.88 : 1.0);

    // Relax patience immediately if facing lethal danger on the opposing turn.
    const opponent = opponentId ? baseState.players?.[opponentId] : null;
    if (opponentId && opponent) {
      const incoming = computeUnblockedNextTurnDamage(baseState, opponentId, this.playerId);
      const pHp = incoming.defenderHealth || 0;
      const effIncoming = incoming.unblockedDamage + getFairHiddenThreat(baseState, opponent);
      if (pHp > 0 && (pHp <= 4 || effIncoming >= pHp - 1)) {
        mult *= 0.20;
      } else if (pHp > 0 && pHp <= 7 && effIncoming >= pHp - 3) {
        mult *= 0.50;
      }

      const oppHandLen = opponent.hand?.length || 0;
      const oppDeckLen = opponent.deck?.length || 0;
      if (oppHandLen === 0 && oppDeckLen === 0) {
        mult *= 0.25;
      } else if (oppHandLen === 0) {
        mult *= 0.65;
      }
    }

    return baseCommitment * mult;
  }

  refineTopNonDeterministicChildren(simState, rootNode, opponentId) {
    const clearCachedSamples = () => {
      for (const c of rootNode.children) {
        c._sampleRecords = null;
      }
    };

    if (this.unfair || this.rngSamples <= this.ply1RngSamples) {
      clearCachedSamples();
      return 0;
    }

    let bestPly1 = -Infinity;
    for (const c of rootNode.children) {
      if (c.staticScore > bestPly1) bestPly1 = c.staticScore;
    }

    // Always refine deck-drawing root options to full `rngSamples` (since 1-ply
    // card draw has small immediate board delta compared to unit plays/kills, and
    // leaving it at 2 samples forces `conservativeIdx = 0` worst-of-2 state),
    // plus the top 3 other non-deterministic contenders within 35 pts of `bestPly1`.
    const deckContenders = rootNode.children.filter(
      (c) => c.nonDeterministic && c.deckChanged && c.sampleCount < this.rngSamples
    );
    const otherContenders = rootNode.children
      .filter(
        (c) =>
          c.nonDeterministic &&
          !c.deckChanged &&
          c.sampleCount < this.rngSamples &&
          c.staticScore >= bestPly1 - 35
      )
      .sort((a, b) => b.staticScore - a.staticScore)
      .slice(0, 3);

    const contenders = [...deckContenders, ...otherContenders];

    let extraSamples = 0;
    for (const child of contenders) {
      const needed = this.rngSamples - child.sampleCount;
      if (needed <= 0) continue;

      const more = this.simulateAndEvaluateMove(
        simState,
        this.playerId,
        child.rootMove,
        opponentId,
        false,
        needed,
        null,
        1,
        'Ply1-Refine',
        child.sampleCount
      );
      if (!more.success) continue;

      const childCommitment = child._commitmentPenalty || 0;
      const prevRaw = child.staticScore + ACTION_COST_PER_STEP + childCommitment;
      const totalCount = child.sampleCount + more.samples;
      const combinedRecords = (Array.isArray(child._sampleRecords) && Array.isArray(more.sampleRecords))
        ? [...child._sampleRecords, ...more.sampleRecords]
        : null;

      let blendedRaw;
      if (combinedRecords && combinedRecords.length > 0 && combinedRecords.every((r) => r.lethal)) {
        blendedRaw = this.unfair ? 99999 : 4500;
      } else {
        blendedRaw = ((prevRaw * child.sampleCount) + (more.rawScore * more.samples)) / totalCount;
      }

      if (combinedRecords && combinedRecords.length > 0) {
        child.state = pickConservativeSampleState(combinedRecords, child.state);
        child.stateHash = hashGameState(child.state);
      }

      child.staticScore = blendedRaw >= 90000
        ? (99999 - LETHAL_STEP_PENALTY)
        : (blendedRaw - ACTION_COST_PER_STEP - childCommitment);
      child.stagnantSteps = child.staticScore > (rootNode.staticScore + 0.05) ? 0 : 1;
      child.sampleCount = totalCount;
      extraSamples += more.samples;
    }

    clearCachedSamples();
    if (extraSamples > 0) recomputeMaxSubtreeScores(rootNode);
    return extraSamples;
  }

  // ==========================================================================
  // Tree Node Expansion, MIN Rollout Caching & Verification-Debt Search
  // ==========================================================================

  deduplicateOptions(state, options, actorId = null) {
    const baseDeduped = super.deduplicateOptions
      ? super.deduplicateOptions(state, options)
      : options;
    if (!Array.isArray(baseDeduped) || baseDeduped.length === 0) {
      return baseDeduped;
    }

    const effectiveActorId = actorId || state?.activePlayerId || this.playerId;
    const effectiveDefenderId = getOpponentId(state, effectiveActorId);
    const entityCache = new Map();
    const resolveEntity = (id) => {
      if (!id) return null;
      let cached = entityCache.get(id);
      if (cached === undefined) {
        cached = resolveTargetById(state, id) || null;
        entityCache.set(id, cached);
      }
      return cached;
    };

    const seen = new Set();
    const sigCache = new Map();
    const getCachedSig = (entityId) => {
      if (!entityId) return 'no-source';
      let sig = sigCache.get(entityId);
      if (sig === undefined) {
        sig = getSourceBranchSignature(state, entityId);
        sigCache.set(entityId, sig);
      }
      return sig;
    };

    // Detect Avatars that currently have an improved Taunt (`Taunt (Dueled)`) legal
    // so strictly dominated Base `Taunt` options on the same Avatar are pruned.
    const avatarsWithImprovedTaunt = new Set();
    for (const opt of baseDeduped) {
      const act = opt?.action;
      if (!act || act.type === 'PASS') continue;
      const tauntInfo = classifyAvatarTauntOption(state, opt, resolveEntity);
      if (tauntInfo.isImproved) {
        const sourceId = getActionEntityId(act);
        if (sourceId) avatarsWithImprovedTaunt.add(sourceId);
      }
    }

    const deduped = [];

    for (const opt of baseDeduped) {
      const act = opt?.action;
      if (!act) continue;

      if (act.type === 'PASS') {
        if (!seen.has('PASS')) {
          seen.add('PASS');
          deduped.push(opt);
        }
        continue;
      }

      const sourceId = getActionEntityId(act);
      if (sourceId && avatarsWithImprovedTaunt.has(sourceId)) {
        const tauntInfo = classifyAvatarTauntOption(state, opt, resolveEntity);
        if (tauntInfo.isTaunt && !tauntInfo.isImproved) {
          continue;
        }
      }

      // Hard-prune Blocker on BRIEF summons that vanish at end of turn before the opponent acts.
      if (opt.targetId && isBlockerAction(state, opt, resolveEntity)) {
        const targetEnt = resolveEntity(opt.targetId);
        if (targetEnt && isBriefSummon(targetEnt, effectiveActorId)) {
          continue;
        }
      }

      if (isDominatedTacticalOption(state, opt, effectiveActorId, effectiveDefenderId, resolveEntity)) {
        continue;
      }

      const sourceSig = getCachedSig(sourceId);
      const targetKey = opt.targetId
        ? (opt.targetId === sourceId ? 'SELF' : getCachedSig(opt.targetId))
        : '';
      const branchKey = [
        act.type || '',
        act.actionType || '',
        act.abilityId || '',
        act.abilityName || '',
        act.isFree ? '1' : '0',
        act.choice ?? '',
        act.mode ?? '',
        act.optionIndex ?? '',
        sourceSig,
        targetKey,
        opt.targetLine || ''
      ].join('|');

      if (seen.has(branchKey)) continue;
      seen.add(branchKey);
      deduped.push(opt);
    }

    return deduped;
  }

  computeNonPassOptions(state, actorId, usedFreeActions, includeHand = true) {
    const legalActions = this.computeAllLegalActions(state, {
      actorId,
      usedFreeActions,
      includeHand
    });
    const expanded = this.getExpandedOptions(legalActions, false);
    return this.deduplicateOptions(state, expanded, actorId);
  }

  /**
   * Builds a collision-free cache key for an opponent-turn handover state,
   * incorporating handover metadata (`_handedOverReadyEquatorIds` and
   * `_handedOverDueledAvatarIds`) that affects `evaluateStateWithProfile`.
   */
  buildMinRolloutCacheKey(oppState, oppStateHash = null) {
    const baseHash = oppStateHash || hashGameState(oppState);
    const eqIds = oppState._handedOverReadyEquatorIds?.size
      ? [...oppState._handedOverReadyEquatorIds].sort().join(',')
      : '';
    const duelIds = oppState._handedOverDueledAvatarIds?.size
      ? [...oppState._handedOverDueledAvatarIds].sort().join(',')
      : '';
    return `${baseHash}#HO(${eqIds}|${duelIds})`;
  }

  /**
   * Reconstructs a depth-adjusted rollout object from a depth-neutral cached entry.
   */
  materializeCachedRollout(entry, passMin, captureDebugEndState) {
    const rawReply = entry.depthNeutralReplyScore;
    const parentCommitment = passMin.parent?._commitmentPenalty || 0;
    const adjustedReply = !Number.isFinite(rawReply)
      ? Infinity
      : (Math.abs(rawReply) >= 80000
        ? rawReply
        : rawReply - (ACTION_COST_PER_STEP * passMin.depth) - parentCommitment);

    const beatsPassStatic = adjustedReply < passMin.staticScore;
    return {
      type: entry.type,
      complete: true,
      score: beatsPassStatic ? adjustedReply : passMin.staticScore,
      steps: beatsPassStatic ? entry.replySteps.slice() : [],
      status: entry.status,
      endState: captureDebugEndState
        ? (beatsPassStatic ? (entry.replyEndState || passMin.state) : passMin.state)
        : null,
      postStateHash: passMin.rolloutStateHash
    };
  }

  ensurePassMinChild(maxNode, opponentId) {
    if (maxNode.passChild) return maxNode.passChild;

    const t0 = nowMs();
    const oppState = prepareOpponentTurnState(maxNode.state, opponentId, { unfair: this.unfair });
    const t1 = nowMs();
    const rolloutStateHash = maxNode.stateHash || hashGameState(maxNode.state);
    const oppStateHash = hashGameState(oppState);
    const oppStateKey = this.buildMinRolloutCacheKey(oppState, oppStateHash);
    const t2 = nowMs();

    if (this.debug && (t2 - t0) >= 100) {
      const lastMoveDesc = maxNode.move
        ? formatMoveDescription(maxNode.parent?.state || maxNode.state, maxNode.move)
        : 'ROOT';
      console.warn(
        `[MinimaxAI] [PERF] Slow ensurePassMinChild (${(t2 - t0).toFixed(1)}ms): ` +
        `prepareOppState=${(t1 - t0).toFixed(1)}ms, hash=${(t2 - t1).toFixed(1)}ms ` +
        `(depth=${maxNode.depth}, lastMove=${lastMoveDesc})`
      );
    }

    let initialMinScore = maxNode.staticScore;
    const parentCommitment = maxNode._commitmentPenalty || 0;
    const selfDeadAtHandover = isPlayerDead(oppState, this.playerId);
    const oppDeadAtHandover = Boolean(opponentId && isPlayerDead(oppState, opponentId));
    if (selfDeadAtHandover) {
      initialMinScore = -99999;
    } else if (oppDeadAtHandover) {
      // Never promote a Fair-mode single-sample (`chosenState`) RNG kill up to 99999.
      initialMinScore = (!this.unfair && maxNode.nonDeterministic)
        ? maxNode.staticScore
        : (99999 - (LETHAL_STEP_PENALTY * maxNode.depth));
    } else {
      let oppEval = evaluateStateWithProfile(oppState, this.playerId, this.profile, false).total;
      if (!Number.isNaN(oppEval)) {
        if (opponentId) {
          oppEval = evaluateCrackBackScore(oppState, oppEval, this.playerId, opponentId);
        }
        initialMinScore = Math.abs(oppEval) >= 80000
          ? oppEval
          : (oppEval - (ACTION_COST_PER_STEP * maxNode.depth) - parentCommitment);
      }
    }

    const minNode = createSearchNode({
      type: 'MIN',
      state: oppState,
      stateHash: oppStateHash,
      staticScore: initialMinScore,
      parent: maxNode,
      rootMove: maxNode.rootMove,
      depth: maxNode.depth,
      oppDepth: 0,
      usedFreeActions: new Set(),
      visitedMinHashes: null
    });

    minNode.rolloutStateHash = rolloutStateHash;
    minNode.oppStateKey = oppStateKey;
    if (selfDeadAtHandover || oppDeadAtHandover) {
      minNode.minRollouts = [
        {
          type: 'FULL_CONTROL',
          complete: true,
          score: initialMinScore,
          steps: [],
          status: 'terminal',
          endState: (this.debug && !this.isPondering) ? oppState : null,
          postStateHash: rolloutStateHash
        },
        {
          type: 'FULL_FACE',
          complete: true,
          score: initialMinScore,
          steps: [],
          status: 'terminal',
          endState: (this.debug && !this.isPondering) ? oppState : null,
          postStateHash: rolloutStateHash
        }
      ];
      minNode.totalMinExpansions = 2;
      minNode.minimaxScore = initialMinScore;
      minNode.exhausted = true;
      minNode.minFrontier = [];
    } else {
      minNode.minFrontier = [minNode];
    }
    maxNode.passChild = minNode;
    backpropagate(maxNode);
    return minNode;
  }

  runSingleMinRollout(passMin, opponentId, rolloutType, stats, deadline, precomputedStep0Options = null) {
    const minRollouts = passMin.minRollouts || [];
    const previousRollout = minRollouts.find((rollout) => rollout.type === rolloutType);
    if (previousRollout?.complete &&
      previousRollout.postStateHash === passMin.rolloutStateHash) {
      return true;
    }
    if (previousRollout?.status === 'action-failed') return false;

    const captureDebugEndState = this.debug && !this.isPondering;
    // Defer cloning passMin.state until step 0 has at least one candidate action.
    let currentState = null;
    let cloneMs = 0;
    // Lazily populated only if a free ability is attempted that could form a cycle.
    let visitedRolloutHashes = null;
    const usedFreeActions = new Set();
    const steps = [];
    let score = passMin.staticScore;
    let bestScore = passMin.staticScore;
    let bestEndState = captureDebugEndState ? passMin.state : null;
    let bestStepCount = 0;
    let worstReplyDepthNeutralScore = Infinity;
    let worstReplyStepCount = 0;
    let worstReplyEndState = null;
    let status = 'step-cap';
    // Run MIN rollouts up to difficulty's opponent ply cap (exhaustive 64 on HARD/UNFAIR).
    const stepCap = Math.max(
      1,
      Math.min(this.safetyMaxPlies, this.maxOpponentPlies || this.safetyMaxPlies)
    );

    for (let step = 0; step < stepCap; step++) {
      if (nowMs() >= deadline) return false;

      const tLegal0 = nowMs();
      const queryTargetState = currentState || passMin.state;
      let options;
      let legalActionsLen = 0;
      let expandedLen = 0;
      let tExpand0 = tLegal0;
      let tDedup0 = tLegal0;

      if (step === 0 && Array.isArray(precomputedStep0Options)) {
        options = precomputedStep0Options;
      } else {
        const legalActions = this.computeAllLegalActions(queryTargetState, {
          actorId: opponentId,
          usedFreeActions,
          includeHand: this.unfair
        });
        legalActionsLen = legalActions.length;
        tExpand0 = nowMs();
        const expanded = this.getExpandedOptions(legalActions, false);
        expandedLen = expanded.length;
        tDedup0 = nowMs();
        options = this.deduplicateOptions(queryTargetState, expanded, opponentId);
      }

      const tOrder0 = nowMs();
      const orderedOptions = this.myopicHeuristics
        ? orderActionsForPop(
          queryTargetState,
          options,
          opponentId,
          this.playerId,
          rolloutType
        )
        : orderActionsWithRemovalBoost(
          queryTargetState,
          options,
          opponentId,
          this.playerId,
          rolloutType
        );
      const tOrderEnd = nowMs();

      if (orderedOptions.length === 0) {
        status = 'no-legal-actions';
        break;
      }

      if (!currentState) {
        const tCloneStart = nowMs();
        currentState = cloneSimBranchState(passMin.state);
        cloneMs = nowMs() - tCloneStart;
      }

      const prepMs = tOrderEnd - tLegal0;
      if (this.debug && (prepMs >= 100 || (step === 0 && cloneMs >= 100))) {
        const parentMoveDesc = passMin.parent?.move
          ? formatMoveDescription(passMin.parent.parent?.state || passMin.parent.state, passMin.parent.move)
          : 'ROOT';
        console.warn(
          `[MinimaxAI] [PERF] Slow MIN ${rolloutType} step ${step + 1} prep (${prepMs.toFixed(1)}ms` +
          `${step === 0 ? `, clone=${cloneMs.toFixed(1)}ms` : ''}): ` +
          `legal=${(tExpand0 - tLegal0).toFixed(1)}ms (${legalActionsLen}), ` +
          `expand=${(tDedup0 - tExpand0).toFixed(1)}ms (${expandedLen}), ` +
          `dedup=${(tOrder0 - tDedup0).toFixed(1)}ms (${options.length}), ` +
          `order=${(tOrderEnd - tOrder0).toFixed(1)}ms ` +
          `(depth=${passMin.depth}, lastMaxMove=${parentMoveDesc})`
        );
      }

      let selectedAction = null;
      let selectedLabel = null;
      let preSnapshot = null;
      let sim = null;
      let skippedCycles = 0;
      const rejectedAttempts = [];

      while (orderedOptions.length > 0 && nowMs() < deadline) {
        selectedAction = orderedOptions.pop();
        selectedLabel = this.debug ? formatMoveDescription(currentState, selectedAction) : null;
        preSnapshot = captureMinRolloutPreSnapshot(currentState, this.playerId, opponentId, rolloutType);

        const act = selectedAction.action;
        // All non-free actions consume readiness, resources, hand cards, or cooldown groups,
        // so they can run in-place without cloning (Fair RNG/deck reseeding happens in-place).
        const useInPlace = !act.isFree;

        const tSim0 = nowMs();
        if (useInPlace) {
          if (captureDebugEndState) {
            const needBestSnap = bestStepCount > 0 && bestStepCount === steps.length && !bestEndState;
            const needReplySnap = worstReplyStepCount > 0 && worstReplyStepCount === steps.length && !worstReplyEndState;
            if (needBestSnap || needReplySnap) {
              const snap = cloneSimBranchState(currentState);
              if (needBestSnap) bestEndState = snap;
              if (needReplySnap) worstReplyEndState = snap;
            }
          }
          sim = this.moveSimulator.simulateMinStepInPlace(
            currentState,
            opponentId,
            selectedAction,
            step + 1,
            `MIN-${rolloutType}`,
            true // skipHash: non-free moves cannot form cycles
          );
        } else {
          if (!visitedRolloutHashes) {
            visitedRolloutHashes = new Set(
              passMin.visitedMinHashes?.size > 0
                ? passMin.visitedMinHashes.keys()
                : [passMin.stateHash || hashGameState(currentState)]
            );
          }
          sim = this.simulateAndEvaluateMove(
            currentState,
            opponentId,
            selectedAction,
            opponentId,
            true,
            1, // single sample in greedy MIN rollout
            null,
            step + 1,
            `MIN-${rolloutType}`
          );
        }
        const simMs = nowMs() - tSim0;
        if (this.debug && simMs >= 100) {
          console.warn(
            `[MinimaxAI] [PERF] Slow MIN ${rolloutType} step ${step + 1} sim (${simMs.toFixed(1)}ms): ` +
            `${selectedLabel} (success=${Boolean(sim?.success)})`
          );
        }
        stats.minRolloutActionsSelected++;

        if (!sim.success) {
          rejectedAttempts.push({
            action: selectedAction,
            reason: sim.reason || sim.error?.message || 'Engine rejected move'
          });
          continue;
        }

        if (!useInPlace) {
          const nextHash = sim.stateHash || hashGameState(sim.state);
          if (this.isSimTranspositionSafe(sim) && visitedRolloutHashes.has(nextHash)) {
            skippedCycles++;
            sim = null;
            continue;
          }
          visitedRolloutHashes.add(nextHash);
        }
        break;
      }

      if (!sim?.success) {
        if (nowMs() >= deadline && (selectedAction === null || orderedOptions.length > 0)) {
          return false;
        }
        if (skippedCycles > 0) {
          status = 'exhausted';
          break;
        }
        status = 'action-failed';
        const attemptDetails = rejectedAttempts
          .slice(-4)
          .map((attempt) =>
            `${attempt.action?.action?.abilityName || attempt.action?.action?.abilityId || attempt.action?.action?.type || 'unknown'} -> ${attempt.action?.targetId || 'no-target'}: ${attempt.reason}`
          );
        console.error(
          `[MinimaxAI] MIN ${rolloutType} rollout could not apply any of ${options.length} ranked actions.` +
          (attemptDetails.length > 0 ? ` ${attemptDetails.join(' | ')}` : ' No candidate was reached.')
        );
        for (const detail of attemptDetails) {
          console.error(`[MinimaxAI] MIN rejected: ${detail}`);
        }
        passMin.minRollouts = [
          ...minRollouts.filter((entry) => entry.type !== rolloutType),
          { type: rolloutType, complete: false, score, steps, status }
        ];
        return false;
      }

      if (sim.nonDeterministic) passMin.nonDeterministic = true;
      if (sim.samples > 1) stats.rngSamplesRun += sim.samples;
      currentState = sim.state;

      const rawScore = evaluateMinRolloutScore(
        currentState,
        preSnapshot,
        sim.rawScore,
        this.playerId,
        opponentId,
        this.profile,
        rolloutType
      );
      const isTerminalScore = Math.abs(rawScore) >= 80000;
      const depthNeutralScore = isTerminalScore
        ? rawScore
        : rawScore + (OPPONENT_STEP_TIEBREAKER * (step + 1));
      const parentCommitment = passMin.parent?._commitmentPenalty || 0;
      score = isTerminalScore
        ? rawScore
        : depthNeutralScore - (ACTION_COST_PER_STEP * passMin.depth) - parentCommitment;

      steps.push({ move: selectedAction, label: selectedLabel });

      if (depthNeutralScore < worstReplyDepthNeutralScore) {
        worstReplyDepthNeutralScore = depthNeutralScore;
        worstReplyStepCount = steps.length;
        worstReplyEndState = null;
      }

      // Track the strongest (lowest-scoring for MAX) prefix reached during the rollout so
      // forced suicidal tail moves cannot erase earlier opponent damage and clamp impact to 0.
      if (score < bestScore) {
        bestScore = score;
        bestStepCount = steps.length;
        bestEndState = null; // Reuses currentState directly if this remains the final best step
      }
      stats.minExpanded++;
      stats.maxOppDepthReached = Math.max(stats.maxOppDepthReached, step + 1);
      if (selectedAction.action.isFree && selectedAction.action.actionKey) {
        usedFreeActions.add(getFreeActionKey(selectedAction.action, selectedAction.targetId));
      }
      if (isPlayerDead(currentState, this.playerId) || isPlayerDead(currentState, opponentId)) {
        status = 'terminal';
        break;
      }
    }

    if (captureDebugEndState) {
      if (bestStepCount > 0 && bestStepCount === steps.length && !bestEndState) {
        bestEndState = currentState;
      }
      if (worstReplyStepCount > 0 && worstReplyStepCount === steps.length && !worstReplyEndState) {
        worstReplyEndState = currentState;
      }
    }

    // Store the best post-reply state reached (opponent can PASS before bad tail moves)
    // along with depth-neutral metadata for `minRolloutCache`.
    const rollout = {
      type: rolloutType,
      complete: true,
      score: bestScore,
      steps: steps.slice(0, bestStepCount),
      status,
      endState: bestEndState,
      postStateHash: passMin.rolloutStateHash,
      _depthNeutralReplyScore: worstReplyDepthNeutralScore,
      _replySteps: steps.slice(0, worstReplyStepCount),
      _replyEndState: worstReplyEndState
    };
    passMin.minRollouts = [...minRollouts.filter((entry) => entry.type !== rolloutType), rollout];
    passMin.totalMinExpansions = passMin.minRollouts.filter((entry) => entry.complete).length;
    stats.minRolloutsCompleted++;
    if (rolloutType === 'FULL_FACE') stats.fullFaceRollouts++;
    else stats.fullControlRollouts++;
    return true;
  }

  runGreedyMinRollouts(passMin, opponentId, stats, deadline) {
    if (!opponentId || !passMin || this.minRolloutMode === 'NONE') return false;

    const captureDebugEndState = this.debug && !this.isPondering;
    const cacheKey = passMin.oppStateKey;
    if (cacheKey) {
      const cached = this.minRolloutCache.get(cacheKey);
      const canReuseCached = Boolean(
        cached &&
        (this.unfair || !cached.nonDeterministic || cached.searchSeed === this.currentSearchSeed) &&
        (!captureDebugEndState || cached.hasDebugEndStates)
      );

      if (canReuseCached) {
        passMin.nonDeterministic = passMin.nonDeterministic || cached.nonDeterministic;
        passMin.minRollouts = cached.entries.map((entry) =>
          this.materializeCachedRollout(entry, passMin, captureDebugEndState)
        );
        passMin.totalMinExpansions = 2;
        passMin.exhausted = true;
        passMin.minFrontier = [];
        passMin.minimaxScore = Math.min(
          passMin.staticScore,
          ...passMin.minRollouts.map((rollout) => rollout.score)
        );
        stats.minCacheHits = (stats.minCacheHits || 0) + 1;
        if (passMin.parent) {
          recomputeMaxSubtreeScores(passMin.parent);
        }
        backpropagate(passMin);
        return true;
      }
    }

    // Cache step-0 opponent options once across both FULL_FACE and FULL_CONTROL rollouts.
    if (passMin._step0OptionsHash !== passMin.rolloutStateHash) {
      const legal0 = this.computeAllLegalActions(passMin.state, {
        actorId: opponentId,
        usedFreeActions: new Set(),
        includeHand: this.unfair
      });
      const expanded0 = this.getExpandedOptions(legal0, false);
      passMin._step0Options = this.deduplicateOptions(passMin.state, expanded0, opponentId);
      passMin._step0OptionsHash = passMin.rolloutStateHash;
    }

    if (!this.runSingleMinRollout(passMin, opponentId, 'FULL_FACE', stats, deadline, passMin._step0Options)) {
      return false;
    }

    // Short-circuit FULL_CONTROL if FULL_FACE already found opponent lethal or difficulty is FACE_ONLY.
    const faceRollout = passMin.minRollouts?.find((r) => r.type === 'FULL_FACE');
    const skipControlForLethal = Boolean(faceRollout?.complete && faceRollout.score <= -80000);
    const skipControlForDifficulty = Boolean(
      faceRollout?.complete && this.minRolloutMode === 'FACE_ONLY'
    );
    if (skipControlForLethal || skipControlForDifficulty) {
      const controlSkip = {
        type: 'FULL_CONTROL',
        complete: true,
        score: faceRollout.score,
        steps: [],
        status: skipControlForLethal ? 'skipped-face-lethal' : 'skipped-difficulty',
        endState: null,
        postStateHash: passMin.rolloutStateHash,
        _depthNeutralReplyScore: faceRollout._depthNeutralReplyScore ?? faceRollout.score,
        _replySteps: [],
        _replyEndState: null
      };
      passMin.minRollouts = [
        ...passMin.minRollouts.filter((entry) => entry.type !== 'FULL_CONTROL'),
        controlSkip
      ];
    } else if (!this.runSingleMinRollout(passMin, opponentId, 'FULL_CONTROL', stats, deadline, passMin._step0Options)) {
      if (faceRollout?.complete) {
        passMin.minimaxScore = Math.min(passMin.staticScore, faceRollout.score);
        backpropagate(passMin);
      }
      return false;
    }

    passMin.minRollouts.sort((a, b) => a.type.localeCompare(b.type));
    passMin.totalMinExpansions = passMin.minRollouts.filter((rollout) => rollout.complete).length;
    const complete = passMin.totalMinExpansions === 2;
    passMin.exhausted = complete;
    passMin.minFrontier = complete ? [] : [passMin];
    if (complete) {
      if (cacheKey) {
        if (this.minRolloutCache.size >= this.maxMinRolloutCacheSize) {
          const oldestKey = this.minRolloutCache.keys().next().value;
          if (oldestKey !== undefined) this.minRolloutCache.delete(oldestKey);
        }
        this.minRolloutCache.set(cacheKey, {
          nonDeterministic: Boolean(passMin.nonDeterministic),
          searchSeed: this.currentSearchSeed,
          hasDebugEndStates: captureDebugEndState,
          entries: passMin.minRollouts.map((r) => ({
            type: r.type,
            status: r.status,
            depthNeutralReplyScore: r._depthNeutralReplyScore ?? Infinity,
            replySteps: Array.isArray(r._replySteps) ? r._replySteps : [],
            replyEndState: captureDebugEndState ? (r._replyEndState || null) : null
          }))
        });
      }

      for (const r of passMin.minRollouts) {
        delete r._depthNeutralReplyScore;
        delete r._replySteps;
        delete r._replyEndState;
      }

      passMin.minimaxScore = Math.min(
        passMin.staticScore,
        ...passMin.minRollouts.map((rollout) => rollout.score)
      );
      if (passMin.parent) {
        recomputeMaxSubtreeScores(passMin.parent);
      }
      backpropagate(passMin);
    }
    return complete;
  }

  getEffectiveMaxSearchDepth() {
    return Math.min(
      this.safetyMaxPlies,
      Math.max(1, this.maxSearchDepth ?? this.safetyMaxPlies)
    );
  }

  expandMaxNode(node, maxFrontier, visitedMaxHashes, opponentId, stats) {
    const maxDepthCap = this.getEffectiveMaxSearchDepth();
    if (node.depth >= maxDepthCap || (opponentId && isPlayerDead(node.state, opponentId))) {
      node.exhausted = true;
      return null;
    }

    if (node.unexploredActions === null) {
      let rawOptions = this.computeNonPassOptions(
        node.state,
        this.playerId,
        node.usedFreeActions,
        true
      );

      // Culprit D (Combo-Safe): Canonicalize only directly adjacent Blocker chains
      // from the same source/ability using pre-move parent signatures.
      // Preserves twin-unit blocking (`candTargetSig === prevTargetSig`) and every
      // interleaved `Attack -> Blocker -> Scurry -> Attack` sequence.
      if (node.lastBlockerParentSig && rawOptions.length > 0) {
        const sepIdx = node.lastBlockerParentSig.indexOf('::');
        const prevPrefix = node.lastBlockerParentSig.slice(0, sepIdx);
        const prevTargetSig = node.lastBlockerParentSig.slice(sepIdx + 2);
        const sigState = node.parent?.state || node.state;

        rawOptions = rawOptions.filter((cand) => {
          if (!cand?.targetId || !isBlockerAction(node.state, cand)) return true;
          const candActorId = getActionEntityId(cand.action) || '';
          const candAbilKey =
            cand.action.abilityInstanceId ||
            cand.action.abilityId ||
            cand.action.abilityName ||
            'blocker';
          if (`${candActorId}|${candAbilKey}` !== prevPrefix) return true;

          const candTargetSig = getSourceBranchSignature(sigState, cand.targetId);
          if (candTargetSig < prevTargetSig) {
            stats.blockerChainPruned = (stats.blockerChainPruned || 0) + 1;
            return false;
          }
          return true;
        });
      }

      node.unexploredActions = this.myopicHeuristics
        ? orderActionsForPop(node.state, rawOptions, this.playerId, opponentId)
        : orderActionsWithRemovalBoost(node.state, rawOptions, this.playerId, opponentId);
    }

    if (node.unexploredActions.length === 0) {
      node.exhausted = true;
      return null;
    }

    const nextMove = node.unexploredActions.pop();
    node.expansions++;
    if (node.unexploredActions.length === 0) node.exhausted = true;

    const childDepth = node.depth + 1;
    const childBlockerSig = this.computeBlockerParentSig(node.state, nextMove);
    const sim = this.simulateAndEvaluateMove(
      node.state,
      this.playerId,
      nextMove,
      opponentId,
      false,
      this.rngSamples,
      visitedMaxHashes,
      childDepth,
      'MAX'
    );
    if (!sim.success) return null;

    if (sim.cacheHit) {
      stats.cacheHits++;
      return null;
    }

    stats.maxExpanded++;
    if (sim.samples > 1) stats.rngSamplesRun += sim.samples;

    if (sim.lethal) {
      const lethalFreeActions = new Set(node.usedFreeActions);
      if (nextMove.action.isFree && nextMove.action.actionKey) {
        lethalFreeActions.add(getFreeActionKey(nextMove.action, nextMove.targetId));
      }

      if (this.isGuaranteedDeterministicLethal(node, sim)) {
        const lethalScore = 99999 - (LETHAL_STEP_PENALTY * childDepth);
        const lethalNode = createSearchNode({
          type: 'MAX',
          state: sim.state,
          stateHash: sim.stateHash,
          staticScore: lethalScore,
          parent: node,
          rootMove: node.rootMove,
          move: nextMove,
          depth: childDepth,
          usedFreeActions: lethalFreeActions,
          nonDeterministic: node.nonDeterministic || sim.nonDeterministic,
          sampleCount: sim.samples
        });
        lethalNode.exhausted = true;
        lethalNode.minimaxScore = lethalScore;
        node.children.push(lethalNode);
        backpropagate(lethalNode);
        return { rootMove: node.rootMove, depth: childDepth, score: lethalScore };
      }

      // Fair-mode stochastic / post-sample lethal: reward proportional to parent board
      // value (or 4500 if all samples of a clean-prefix RNG move killed immediately)
      // without falsely claiming a deterministic 99999 win or aborting search early.
      const rawStochasticLethal = !node.nonDeterministic
        ? 4500
        : Math.min(4000, node.staticScore + 60);
      const adjustedStochasticScore = rawStochasticLethal - (ACTION_COST_PER_STEP * childDepth);
      const stochasticLethalNode = createSearchNode({
        type: 'MAX',
        state: sim.state,
        stateHash: sim.stateHash,
        staticScore: adjustedStochasticScore,
        parent: node,
        rootMove: node.rootMove,
        move: nextMove,
        depth: childDepth,
        usedFreeActions: lethalFreeActions,
        nonDeterministic: true,
        sampleCount: sim.samples
      });
      stochasticLethalNode.exhausted = true;
      node.children.push(stochasticLethalNode);
      this.ensurePassMinChild(stochasticLethalNode, opponentId);
      return null;
    }

    // Culprit C: Record single-sample deterministic UNFAIR moves (including deck draws)
    // alongside standard deterministic moves in `visitedMaxHashes`.
    if (this.isSimTranspositionSafe(sim) && sim.stateHash) {
      visitedMaxHashes.set(sim.stateHash, childDepth);
    }

    const stepCommitment = this.computePlayCommitmentPenalty(node.state, nextMove, opponentId);
    const totalCommitment = (node._commitmentPenalty || 0) + stepCommitment;
    const adjustedScore = sim.rawScore - (ACTION_COST_PER_STEP * childDepth) - totalCommitment;
    const childFreeActions = new Set(node.usedFreeActions);
    if (nextMove.action.isFree && nextMove.action.actionKey) {
      childFreeActions.add(getFreeActionKey(nextMove.action, nextMove.targetId));
    }

    const childNode = createSearchNode({
      type: 'MAX',
      state: sim.state,
      stateHash: sim.stateHash,
      staticScore: adjustedScore,
      parent: node,
      rootMove: node.rootMove,
      move: nextMove,
      depth: childDepth,
      usedFreeActions: childFreeActions,
      nonDeterministic: node.nonDeterministic || sim.nonDeterministic,
      sampleCount: sim.samples
    });
    childNode._commitmentPenalty = totalCommitment;
    childNode.lastBlockerParentSig = childBlockerSig;
    childNode.stagnantSteps = adjustedScore > (node.staticScore + 0.05)
      ? 0
      : ((node.stagnantSteps || 0) + 1);

    node.children.push(childNode);
    if (childDepth < maxDepthCap) {
      maxFrontier.push(childNode);
    }
    if (childDepth > stats.maxDepthReached) stats.maxDepthReached = childDepth;

    backpropagate(childNode);
    return null;
  }

  runBestFirstMinimax(
    rootNode,
    maxFrontier,
    visitedMaxHashes,
    opponentId,
    deadline,
    initialMaxDepth = 1,
    initialOppDepth = 0,
    minOpponentId = opponentId
  ) {
    const stats = {
      maxExpanded: 0,
      minExpanded: 0,
      minRolloutsCompleted: 0,
      fullFaceRollouts: 0,
      fullControlRollouts: 0,
      minRolloutActionsSelected: 0,
      cacheHits: 0,
      minCacheHits: 0,
      blockerChainPruned: 0,
      rngSamplesRun: 0,
      reusedNodes: 0,
      reusedMinChecks: 0,
      reuseStatus: 'COLD',
      pingPongRounds: 0,
      maxDepthReached: initialMaxDepth,
      maxOppDepthReached: initialOppDepth,
      maxMs: 0,
      minMs: 0,
      maxStopReason: maxFrontier.length === 0 ? 'exhausted' : 'time-cap',
      minStopReason: minOpponentId ? 'time-cap' : 'no-opponent',
      isPondering: this.isPondering
    };

    const searchStart = nowMs();
    const totalWindowMs = Math.max(0, deadline - searchStart);
    const maxCutoff = Math.max(searchStart, deadline - this.minReserveMs);
    // Hard MAX freeze window: never spawn new unverified MAX nodes in the closing
    // verification window (~130ms inside mainLoop + 80ms post-loop on a 1500ms budget).
    const freezeTailMs = minOpponentId
      ? Math.min(
        Math.max(40, Math.floor(this.minReserveMs * 0.5)),
        Math.floor(totalWindowMs * 0.35)
      )
      : 0;
    const maxFreezeCutoff = Math.max(searchStart, deadline - freezeTailMs);
    const maxDepthCap = this.getEffectiveMaxSearchDepth();
    let activeMaxDepth = Math.min(maxDepthCap, Math.max(this.baselineMaxDepth, initialMaxDepth));
    let lastRoundLeaderUnverified = false;
    let bestLethal = null;
    let lethalRefineDeadline = deadline;

    // Establish baseline Delta_MIN(root) up front so every unverified Ply-1 child
    // and deeper MAX node inherits a realistic opponent-turn prior immediately.
    if (
      minOpponentId &&
      !isMaxLeafVerified(rootNode, minOpponentId, this.minVerificationChecks) &&
      nowMs() < deadline
    ) {
      const rootMinStart = nowMs();
      const rootMinEnd = Math.min(deadline, rootMinStart + Math.max(40, this.minSliceMs));
      const rootPassMin = this.ensurePassMinChild(rootNode, minOpponentId);
      const rootComplete = this.runGreedyMinRollouts(rootPassMin, minOpponentId, stats, rootMinEnd);
      stats.minMs += nowMs() - rootMinStart;
      if (rootComplete) {
        stats.minStopReason = `verified (${rootPassMin.totalMinExpansions}/2 rollouts)`;
      } else {
        stats.minStopReason = `time-cap (${rootPassMin.totalMinExpansions}/2 rollouts)`;
      }
    }

    while (nowMs() < (bestLethal ? lethalRefineDeadline : deadline)) {
      const now = nowMs();
      const effectiveDeadline = bestLethal ? lethalRefineDeadline : deadline;
      const effectiveDepthCap = bestLethal
        ? Math.max(1, bestLethal.depth - 1)
        : maxDepthCap;
      if (activeMaxDepth > effectiveDepthCap) {
        activeMaxDepth = effectiveDepthCap;
      }

      const currentLeader = findCurrentWinningMaxLeaf(rootNode);
      const leaderMinAlreadyExhausted = Boolean(
        bestLethal ||
        !minOpponentId ||
        isMaxLeafVerified(currentLeader, minOpponentId, this.minVerificationChecks)
      );

      // Verification-debt gating: allow one initial cold-tree burst to build depth > 1,
      // then pause MAX expansion whenever the active #1 leaf is still unverified.
      // Once a deterministic lethal is found at depth > 2, spend a brief MAX-only pass
      // checking strictly shallower depths (`< bestLethal.depth - 1`) for direct kills.
      const allowInitialColdBurst = initialMaxDepth <= 1 && stats.pingPongRounds === 0;
      const canExpandMax =
        maxFrontier.length > 0 &&
        (bestLethal ? now < effectiveDeadline : now < maxFreezeCutoff) &&
        (allowInitialColdBurst || leaderMinAlreadyExhausted);

      if (canExpandMax) {
        stats.pingPongRounds++;
        const activeMaxSliceMs = lastRoundLeaderUnverified
          ? Math.max(25, Math.floor(this.maxSliceMs * 0.4))
          : this.maxSliceMs;
        const sliceEnd = bestLethal
          ? effectiveDeadline
          : (now < maxCutoff
            ? Math.min(maxCutoff, maxFreezeCutoff, now + activeMaxSliceMs)
            : Math.min(maxFreezeCutoff, now + 25));
        const maxStart = nowMs();

        while (nowMs() < sliceEnd && maxFrontier.length > 0) {
          let pick = pickBestMaxNode(maxFrontier, activeMaxDepth, this.maxExpansionDecay);

          if (!pick.node && pick.hasDepthDeferred && activeMaxDepth < effectiveDepthCap) {
            activeMaxDepth = Math.min(effectiveDepthCap, activeMaxDepth + 2);
            pick = pickBestMaxNode(maxFrontier, activeMaxDepth, this.maxExpansionDecay);
          }

          if (!pick.node) {
            stats.maxStopReason = bestLethal ? 'lethal' : 'exhausted';
            break;
          }

          const lethalHit = this.expandMaxNode(
            pick.node,
            maxFrontier,
            visitedMaxHashes,
            opponentId,
            stats
          );
          if (lethalHit) {
            const isShorterLethal =
              !bestLethal ||
              lethalHit.depth < bestLethal.depth ||
              (lethalHit.depth === bestLethal.depth && lethalHit.score > bestLethal.score);

            if (isShorterLethal) {
              if (!bestLethal) {
                lethalRefineDeadline = Math.min(deadline, nowMs() + SHORTEST_LETHAL_REFINE_MS);
              }
              bestLethal = lethalHit;
            }

            // Depth <= 2 cannot be shortened further (Phase 1 already scanned all 1-ply moves).
            if (bestLethal.depth <= 2 || this.isPondering) {
              stats.maxStopReason = 'lethal';
              stats.maxMs += nowMs() - maxStart;
              stats.minStopReason = 'skipped';
              return { lethalMove: bestLethal.rootMove, stats };
            }

            const nextCap = Math.max(1, bestLethal.depth - 1);
            if (activeMaxDepth > nextCap) activeMaxDepth = nextCap;
            if (nowMs() >= lethalRefineDeadline) break;
          }
        }

        stats.maxMs += nowMs() - maxStart;
        if (bestLethal) {
          stats.maxStopReason = 'lethal';
          stats.minStopReason = 'skipped';
          return { lethalMove: bestLethal.rootMove, stats };
        }
        if (maxFrontier.length === 0) {
          stats.maxStopReason = 'exhausted';
        }
      }

      if (bestLethal) {
        stats.maxStopReason = 'lethal';
        stats.minStopReason = 'skipped';
        return { lethalMove: bestLethal.rootMove, stats };
      }

      if (!minOpponentId) {
        if (maxFrontier.length === 0) break;
        continue;
      }

      // --- Multi-Leaf MIN Verification Burst until the active leader is verified ---
      const inReserveWindow = nowMs() >= maxCutoff;
      const maxCompletelyDone = maxFrontier.length === 0;
      const minStart = nowMs();
      const targetMinSliceMs = lastRoundLeaderUnverified
        ? Math.max(this.minSliceMs * 2, 90)
        : this.minSliceMs;
      const minSliceEnd = (inReserveWindow || maxCompletelyDone)
        ? deadline
        : Math.min(deadline, minStart + targetMinSliceMs);

      let leaderVerified = false;
      let rolloutFailed = false;
      let lastPassMin = null;

      while (nowMs() < minSliceEnd) {
        const winningLeaf = findCurrentWinningMaxLeaf(rootNode);
        if (!winningLeaf || isMaxLeafVerified(winningLeaf, minOpponentId, this.minVerificationChecks)) {
          leaderVerified = true;
          lastPassMin = winningLeaf?.passChild || lastPassMin;
          break;
        }

        const verifyTarget = selectMinVerificationTarget(
          winningLeaf,
          minOpponentId,
          this.minVerificationChecks
        );
        const passMin = this.ensurePassMinChild(verifyTarget, minOpponentId);
        lastPassMin = passMin;
        const rolloutsComplete = this.runGreedyMinRollouts(passMin, minOpponentId, stats, minSliceEnd);
        if (!rolloutsComplete) {
          if (passMin.minRollouts?.some((rollout) =>
            rollout.status === 'action-failed' || rollout.status === 'no-successful-actions'
          )) {
            rolloutFailed = true;
          }
          break;
        }

        const nextLeader = findCurrentWinningMaxLeaf(rootNode);
        if (isMaxLeafVerified(nextLeader, minOpponentId, this.minVerificationChecks)) {
          leaderVerified = true;
          lastPassMin = nextLeader?.passChild || passMin;
          break;
        }
      }

      stats.minMs += nowMs() - minStart;
      if (rolloutFailed) {
        stats.minStopReason = `rollout-failed (${lastPassMin?.totalMinExpansions ?? 0}/2 completed)`;
        break;
      }
      if (leaderVerified) {
        lastRoundLeaderUnverified = false;
        stats.minStopReason = `verified (${lastPassMin?.totalMinExpansions ?? 2}/2 rollouts)`;
        if (maxFrontier.length > 0 && nowMs() < maxFreezeCutoff) continue;
        break;
      }

      lastRoundLeaderUnverified = true;
      stats.minStopReason = `time-cap (${lastPassMin?.totalMinExpansions ?? 0}/2 rollouts)`;
      if (nowMs() >= deadline) break;
    }

    return { lethalMove: null, stats };
  }

  // ==========================================================================
  // Public BaseAIEngine Contract Implementation
  // ==========================================================================

  /**
   * Evaluates actual turn-playability of the remaining hand on a post-sacrifice
   * `simState` (where `turnPhase === 'ACTION_PHASE'` and post-harvest resources are active):
   * - Credits genuinely playable cards (including 3:1 Carnie-converted `2–3` cost tribe units
   *   and `FRIENDLY` `FIELD` equipment/buffs sequenced after a playable unit in hand).
   * - Penalizes affordable-but-stalled cards with 0 valid targets or unmet conditions
   *   (e.g. `Reanimate` with no matching units in `discard`, or targetless reactive spells)
   *   so `determineSacrifice` harvests dead conditional cards ahead of live plays.
   * - Breaks equal-ramp ties in favor of keeping unique proactive bodies (`unit`/`artifact`/`equipment`)
   *   and higher-curve plays rather than defaulting to `hand[0]` insertion order.
   */
  evaluateSacrificeHandPlayability(simState) {
    const simPlayer = simState?.players?.[this.playerId];
    const hand = simPlayer?.hand;
    if (!simPlayer || !Array.isArray(hand) || hand.length === 0) return 0;

    let sharedEngine = null;
    const getEngine = () => {
      if (!sharedEngine) sharedEngine = new GameEngine(simState);
      return sharedEngine;
    };

    let hasFriendlyUnitOnBoard = false;
    forEachBoardUnit(simPlayer, () => {
      hasFriendlyUnitOnBoard = true;
    });

    const entries = new Array(hand.length);
    const playableUnitEntries = [];

    for (let i = 0; i < hand.length; i++) {
      const card = hand[i];
      if (!card) {
        entries[i] = null;
        continue;
      }

      const payment = evaluatePayment(simState, simPlayer, card, card.cost, 0, true);
      const affordable = Boolean(payment?.success || canAffordCost(simState, simPlayer, card, card.cost, 0, true)?.success);
      let playableNow = false;

      if (affordable && canPlayCard(simState, this.playerId, card)?.success) {
        const cardId = card.instanceId || card.id;
        const available = getEntityAvailableActions(simState, this.playerId, cardId, {
          entity: card,
          zone: 'hand',
          getEngine
        });
        const hasMandatoryTargetedPlay = Boolean(
          card.abilities?.some(
            (ab) =>
              MANDATORY_TARGETED_PLAY_TRIGGERS.has(ab.trigger) &&
              ab.activation?.method === 'PLAYER_CHOICE'
          )
        );
        playableNow = available.some((act) => {
          if (act.type !== 'PLAY' && !act.isPlayAbility) return false;
          if (act.abilityId === 'native_play' && hasMandatoryTargetedPlay) return false;
          if (act.requiresTarget && (!Array.isArray(act.validTargets) || act.validTargets.length === 0)) {
            return false;
          }
          return true;
        });
      }

      const costByTribe = getCardCostByTribe(simState, simPlayer, card);
      let totalCost = 0;
      for (const req of Object.values(costByTribe)) {
        totalCost += Number(req) || 0;
      }

      const entry = {
        card,
        payment,
        affordable,
        playableNow,
        totalCost
      };
      entries[i] = entry;
      if (playableNow && card.type === 'unit') {
        playableUnitEntries.push(entry);
      }
    }

    // Detect friendly-field equipment/buffs (e.g. `Skull Shovel`) whose only barrier
    // at turn start is an empty ally board when another playable unit in hand can deploy first.
    if (!hasFriendlyUnitOnBoard && playableUnitEntries.length > 0) {
      const availCarnie = simPlayer.resources?.Carnie?.current || 0;

      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || !entry.affordable || entry.playableNow) continue;
        const { card, payment: cPay } = entry;
        if (!cPay?.success) continue;
        if (hasEngineFlag(simState, card, 'UNIQUE_ENTITY') && isNameOrIdOnBoard(simState, this.playerId, card)) {
          continue;
        }

        const mandatoryChoices = Array.isArray(card.abilities)
          ? card.abilities.filter(
            (ab) =>
              MANDATORY_TARGETED_PLAY_TRIGGERS.has(ab.trigger) &&
              ab.activation?.method === 'PLAYER_CHOICE'
          )
          : [];
        if (mandatoryChoices.length === 0) continue;

        const targetsFriendlyFieldUnit = mandatoryChoices.every((ab) => {
          const qt = ab.activation?.quickTargeting;
          if (!qt?.zones?.includes('FIELD')) return false;
          const align = qt.alignment;
          const allowsFriendly = !Array.isArray(align) || align.length === 0 ||
            align.includes('FRIENDLY') || align.includes('ANY');
          const types = qt.entityType;
          const allowsUnit = !Array.isArray(types) || types.length === 0 || types.includes('UNIT');
          return allowsFriendly && allowsUnit;
        });
        if (!targetsFriendlyFieldUnit) continue;

        const canSequenceAfterUnit = playableUnitEntries.some((uEntry) => {
          if (uEntry.card === card || !uEntry.payment?.success) return false;
          const uPay = uEntry.payment;
          if ((uPay.carnieDeduct || 0) + (cPay.carnieDeduct || 0) > availCarnie) return false;
          if (
            uPay.entityTribe &&
            uPay.entityTribe !== 'Carnie' &&
            uPay.entityTribe === cPay.entityTribe
          ) {
            const availTribe = simPlayer.resources?.[uPay.entityTribe]?.current || 0;
            if ((uPay.tribeDeduct || 0) + (cPay.tribeDeduct || 0) > availTribe) return false;
          } else if (cPay.entityTribe && cPay.entityTribe !== 'Carnie') {
            const availTribe = simPlayer.resources?.[cPay.entityTribe]?.current || 0;
            if ((cPay.tribeDeduct || 0) > availTribe) return false;
          }

          return mandatoryChoices.every(
            (ab) =>
              !ab.activation?.logicTree ||
              getEngine().evaluateLogicTree(ab.activation.logicTree, uEntry.card, card, null)
          );
        });

        if (canSequenceAfterUnit) {
          entry.playableNow = true;
        }
      }
    }

    let adjustment = 0;
    const seenPlayableIds = new Set();
    const seenStalledIds = new Set();

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      const { card, affordable, playableNow, totalCost } = entry;
      const cardKey = card.id || card.name || '';

      if (playableNow) {
        if (!seenPlayableIds.has(cardKey)) {
          seenPlayableIds.add(cardKey);
          const isProactivePermanent =
            card.type === 'unit' ||
            card.type === 'artifact' ||
            card.type === 'equipment';
          adjustment += 2.5 +
            (isProactivePermanent ? 1.25 : 0) +
            (Math.min(4, totalCost) * 0.35);
        } else {
          adjustment += 0.4;
        }
      } else if (affordable) {
        if (!seenStalledIds.has(cardKey)) {
          seenStalledIds.add(cardKey);
          adjustment -= 5.0;
        } else {
          adjustment -= 7.0;
        }
      }
    }

    return adjustment;
  }

  determineSacrifice(state) {
    this.cachedSubtree = null;
    this.cachedSubtreeSkipReason = null;
    this.minRolloutCache.clear();
    this.minRolloutCacheTurnKey = null;
    if (this.debug) console.log(`\n[MinimaxAI ${this.playerId}] --- EVALUATING SACRIFICE ---`);
    const player = state.players[this.playerId];
    const hand = Array.isArray(player?.hand) ? player.hand : [];
    const candidates = [{ action: 'SKIP', cardId: null, detail: 'Skipped', card: null }];

    for (const card of hand) {
      if (!card) continue;
      candidates.push({
        action: 'OPTION_A',
        cardId: card.instanceId || card.id,
        detail: card.name,
        card
      });
    }

    const targetResourcesByTribe = computeTargetResourcesByTribe(state, player);
    const currentMaxResByTribe = getPlayerMaxResByTribe(player);
    const totalMissingResources = computeTotalMissingResources(currentMaxResByTribe, targetResourcesByTribe);
    const needsResources = totalMissingResources > 0;

    // Sum all card costs currently in hand by tribe to detect when the player
    // can already cast every card in hand simultaneously without sacrificing.
    const totalHandCostByTribe = {};
    for (const card of hand) {
      if (!card) continue;
      const costByTribe = getCardCostByTribe(state, player, card);
      for (const [tribe, cost] of Object.entries(costByTribe)) {
        totalHandCostByTribe[tribe] = (totalHandCostByTribe[tribe] || 0) + cost;
      }
    }
    const preHandShortfall = computeTotalMissingResources(currentMaxResByTribe, totalHandCostByTribe);
    const canAffordEntireHand = preHandShortfall === 0;
    const lowHandConservationBonus = hand.length <= 3 ? (4 - Math.max(1, hand.length)) * 10 : 0;
    const skipConservationBonus = 20 + lowHandConservationBonus;

    if (this.debug) {
      const allTribes = new Set([
        ...Object.keys(currentMaxResByTribe),
        ...Object.keys(targetResourcesByTribe)
      ]);
      const resourceLines = [...allTribes].map((tribe) => {
        const current = currentMaxResByTribe[tribe] || 0;
        const target = targetResourcesByTribe[tribe] || 0;
        const missing = Math.max(0, target - current);
        return `${tribe}: ${current}/${target}${missing > 0 ? ` (-${missing})` : ''}`;
      });
      console.log(
        `[MinimaxAI] Resource Check: ${resourceLines.join(', ') || 'none'} | ` +
        `Missing Total: ${totalMissingResources} | FullHandAffordable: ${canAffordEntireHand}`
      );
    }

    const baseSim = prepareSimState(state);
    const scoredCandidates = [];

    for (const cand of candidates) {
      const simState = cloneSimBranchState(baseSim);
      if (cand.cardId || simState.turnPhase === 'SACRIFICE_DECISION') {
        executeSacrificeDecision(simState, cand.action, cand.cardId);
      }

      let score = evaluateStateWithProfile(simState, this.playerId, this.profile, false, {
        sacrificeEval: true
      }).total;
      if (Number.isNaN(score)) continue;

      score += this.evaluateSacrificeHandPlayability(simState);

      const simPlayer = simState.players?.[this.playerId];
      const simMaxResByTribe = getPlayerMaxResByTribe(simPlayer);
      const newMissing = computeTotalMissingResources(simMaxResByTribe, targetResourcesByTribe);

      // Apply the post-decision missing-resource penalty uniformly to all candidates
      // so sacrificing an already-capped tribe gets no curve advantage over SKIP.
      score -= 25 * newMissing;

      if (cand.action === 'SKIP') {
        if (!needsResources || (canAffordEntireHand && newMissing === totalMissingResources)) {
          score += skipConservationBonus;
        }
      } else {
        const postHandShortfall = computeTotalMissingResources(simMaxResByTribe, totalHandCostByTribe);
        if (newMissing >= totalMissingResources && postHandShortfall >= preHandShortfall) {
          // Guard against burning a card solely for excess off-tribe resource points.
          score -= 20;
        }
      }

      scoredCandidates.push({ option: cand, score });
    }

    let candidatePool = scoredCandidates;
    if (this.sacrificeScoreSlack > 0 && scoredCandidates.length > 1) {
      let bestSacScore = -Infinity;
      for (const item of scoredCandidates) {
        if (item.score > bestSacScore) bestSacScore = item.score;
      }
      const withinSlack = scoredCandidates.filter(
        (item) => item.score >= bestSacScore - this.sacrificeScoreSlack
      );
      if (withinSlack.length > 0) candidatePool = withinSlack;
    }

    const bestCandidate = this.selectOptionByDifficulty(candidatePool, this.topXPercent);
    return bestCandidate ? bestCandidate.option : candidates[0];
  }

  /**
   * Core search entrypoint returning `{ move, minimaxScore, passBaselineScore, exhausted }`.
   * Used directly by `determineMove` and by Web Workers in `worker_pool.js`.
   */
  searchBestMove(state, legalActions) {
    const startTime = nowMs();
    const budgetMs = this.isPondering ? this.ponderTimeBudgetMs : this.timeBudgetMs;
    const deadline = startTime + budgetMs;
    const maxDepthCap = this.getEffectiveMaxSearchDepth();
    const useMinRollouts = this.minRolloutMode !== 'NONE';
    const postLoopVerifyMs = useMinRollouts
      ? Math.min(80, Math.max(25, Math.floor(budgetMs * 0.06)))
      : 0;
    const mainLoopDeadline = Math.max(startTime, deadline - postLoopVerifyMs);

    // Fresh per-search Common Random Numbers seed (never derived from liveState.rngSeed)
    this.currentSearchSeed = (((Math.random() * 0x7fffffff) | 1) ^ 0x9E3779B9) >>> 0;
    this.activeRngTracker = this.debug
      ? {
        rngSources: new Map(),
        deterministicUndoableFlags: new Map(),
        deterministicFlagCount: 0
      }
      : null;

    if (this.debug) {
      console.log(
        `\n[MinimaxAI ${this.playerId} (${this.difficultyKey}${this.unfair ? '/UNFAIR' : ''})] --- ` +
        `${this.isPondering ? `PONDERING (${this.ponderTimeBudgetMs}ms budget)` : 'SEARCHING FOR NEXT BEST ACTION'} ---`
      );
      console.log(`[MinimaxAI] Engine provided ${legalActions.length} legal actions.`);
    }

    const simState = prepareSimState(state);
    const turnCacheKey = [
      simState.turnNumber ?? '',
      simState.activePlayerId ?? '',
      this.unfair ? 'U' : 'F',
      this.minRolloutMode || 'FULL'
    ].join('|');
    if (this.minRolloutCacheTurnKey !== turnCacheKey) {
      this.minRolloutCache.clear();
      this.minRolloutCacheTurnKey = turnCacheKey;
    }
    const rootHash = hashGameState(simState);

    const opponentId = getOpponentId(simState, this.playerId);
    const minOpponentId = useMinRollouts ? opponentId : null;

    // Precompute full-match curve needs once per search and attach as non-enumerable
    // metadata preserved across branch clones so evaluateStateWithProfile avoids
    // rescanning every deck/hand/discard/board zone on every node.
    const curveNeedsByPlayer = {};
    if (simState.players?.[this.playerId]) {
      curveNeedsByPlayer[this.playerId] = computePlayerCurveNeeds(
        simState,
        simState.players[this.playerId],
        this.playerId
      );
    }
    if (opponentId && simState.players?.[opponentId]) {
      curveNeedsByPlayer[opponentId] = computePlayerCurveNeeds(
        simState,
        simState.players[opponentId],
        opponentId
      );
    }
    Object.defineProperty(simState, '_curveNeedsByPlayer', {
      value: curveNeedsByPlayer,
      enumerable: false,
      configurable: true
    });
    Object.defineProperty(simState, '_aiUnfair', {
      value: Boolean(this.unfair),
      enumerable: false,
      configurable: true
    });
    Object.defineProperty(simState, '_myopicHeuristics', {
      value: Boolean(this.myopicHeuristics),
      enumerable: false,
      configurable: true
    });

    const baselineEval = evaluateStateWithProfile(simState, this.playerId, this.profile, this.debug);
    const currentScore = baselineEval.total;

    const options = this.getExpandedOptions(legalActions, true);
    const dedupedOptions = this.deduplicateOptions(simState, options, this.playerId);

    if (this.debug) console.log(`[MinimaxAI] Expanded to ${dedupedOptions.length} unique tactical options.`);

    // Attempt Subtree Reuse from the previous move in the same turn
    let rootNode = null;
    let visitedMaxHashes = null;
    let maxFrontier = null;
    let reusedNodesCount = 0;
    let reusedMinChecksCount = 0;
    let reuseStatus = 'COLD';
    let initialMaxDepth = 1;
    let initialOppDepth = 0;

    if (!this.reuseTree) {
      reuseStatus = 'OFF';
    } else if (!this.cachedSubtree) {
      reuseStatus = this.cachedSubtreeSkipReason ? `SKIP (${this.cachedSubtreeSkipReason})` : 'COLD';
    } else if (!this.unfair && this.cachedSubtree.nonDeterministic) {
      reuseStatus = 'SKIP (rng/reveal)';
    } else if ((this.cachedSubtree.stateHash || hashGameState(this.cachedSubtree.state)) !== rootHash) {
      reuseStatus = 'MISS (state-changed)';
    } else {
      rootNode = this.cachedSubtree;
      rootNode.state = simState;
      rootNode.staticScore =
        currentScore -
        (ACTION_COST_PER_STEP * rootNode.depth) -
        (rootNode._commitmentPenalty || 0);
      rootNode.usedFreeActions = new Set(this.usedFreeActions);

      const rebased = rebaseSubtreeAsRoot(rootNode, maxDepthCap, this.unfair);
      visitedMaxHashes = rebased.visitedMaxHashes;
      maxFrontier = rebased.maxFrontier;
      reusedNodesCount = rebased.reusedNodes;
      reusedMinChecksCount = rebased.reusedMinChecks;
      initialMaxDepth = rebased.maxDepthReached;
      initialOppDepth = rebased.maxOppDepthReached;
      reuseStatus = `HIT (+${reusedNodesCount} MAX, ${reusedMinChecksCount} MIN)`;
    }

    if (!rootNode) {
      rootNode = createSearchNode({
        type: 'MAX',
        state: simState,
        stateHash: rootHash,
        staticScore: currentScore,
        depth: 0,
        usedFreeActions: new Set(this.usedFreeActions)
      });
      visitedMaxHashes = new Map([[rootHash, 0]]);
      maxFrontier = [];
    }
    this.lastSearchRoot = rootNode;
    this.cachedSubtree = null;
    this.cachedSubtreeSkipReason = null;

    let highestOption = null;
    let highestScore = -999999;
    let highestState = null;
    let ply1RngSamples = 0;
    let ply1CacheHits = 0;

    const entityBestMoves = {};
    for (const opt of dedupedOptions) {
      if (opt.action.type === 'PASS') continue;
      const eId = getActionEntityId(opt.action);
      if (eId && !entityBestMoves[eId]) {
        entityBestMoves[eId] = { attempted: 0, best: null };
      }
    }

    // Phase 1: Full 1-ply scan (reuses existing root children; never blocks depth-1 moves behind depth-2+ transpositions)
    for (const opt of dedupedOptions) {
      if (nowMs() >= deadline) break;
      if (opt.action.type === 'PASS') continue;

      const entityId = getActionEntityId(opt.action);
      const ply1BlockerSig = this.computeBlockerParentSig(simState, opt);
      const existingChild = rootNode.children.find((c) => isActionSameSignature(c.rootMove, opt));

      if (existingChild) {
        updateSubtreeRootMove(existingChild, opt);
        existingChild.move = opt;
        existingChild.lastBlockerParentSig = ply1BlockerSig;
        if (existingChild.staticScore >= 90000 && (this.unfair || !existingChild.nonDeterministic)) {
          if (this.debug) console.log(`[MinimaxAI] LETHAL REUSED (Ply 1). Executing.`);
          return { move: opt, minimaxScore: 99999, passBaselineScore: currentScore, exhausted: true };
        }
        if (entityId && entityBestMoves[entityId]) {
          entityBestMoves[entityId].attempted++;
          if (!entityBestMoves[entityId].best || existingChild.staticScore > entityBestMoves[entityId].best.score) {
            entityBestMoves[entityId].best = {
              option: opt,
              score: existingChild.staticScore,
              state: existingChild.state
            };
          }
        }
        if (existingChild.staticScore > highestScore) {
          highestScore = existingChild.staticScore;
          highestOption = opt;
          highestState = existingChild.state;
        }
        continue;
      }

      const sim = this.simulateAndEvaluateMove(
        simState,
        this.playerId,
        opt,
        opponentId,
        false,
        this.ply1RngSamples,
        visitedMaxHashes,
        1,
        'Ply1'
      );

      if (!sim.success) {
        if (sim.error) {
          console.log(`[MinimaxAI] [ERROR] Engine crashed during simulation:`, sim.error.message);
        }
        continue;
      }

      if (sim.cacheHit) {
        ply1CacheHits++;
        continue;
      }

      if (sim.samples > 1) ply1RngSamples += sim.samples;

      if (entityId && entityBestMoves[entityId]) {
        entityBestMoves[entityId].attempted++;
      }

      if (this.isGuaranteedDeterministicLethal(rootNode, sim)) {
        if (this.debug) console.log(`[MinimaxAI] LETHAL DISCOVERED (Ply 1). Executing.`);
        return { move: opt, minimaxScore: 99999, passBaselineScore: currentScore, exhausted: true };
      }

      const rawPly1Score = sim.lethal ? 4500 : sim.rawScore;
      const ply1Commitment = sim.lethal
        ? 0
        : this.computePlayCommitmentPenalty(simState, opt, opponentId);
      const jitter = Math.random() * 0.01;
      const finalScore = (rawPly1Score - ACTION_COST_PER_STEP - ply1Commitment) + jitter;

      if (entityId && entityBestMoves[entityId]) {
        if (!entityBestMoves[entityId].best || finalScore > entityBestMoves[entityId].best.score) {
          entityBestMoves[entityId].best = { option: opt, score: finalScore, state: sim.state };
        }
      }

      if (finalScore > highestScore) {
        highestScore = finalScore;
        highestOption = opt;
        highestState = sim.state;
      }

      if (this.isSimTranspositionSafe(sim) && sim.stateHash) {
        visitedMaxHashes.set(sim.stateHash, 1);
      }

      const childFreeActions = new Set(this.usedFreeActions);
      if (opt.action.isFree && opt.action.actionKey) {
        childFreeActions.add(getFreeActionKey(opt.action, opt.targetId));
      }

      const childNode = createSearchNode({
        type: 'MAX',
        state: sim.state,
        stateHash: sim.stateHash,
        staticScore: finalScore,
        parent: rootNode,
        rootMove: opt,
        move: opt,
        depth: 1,
        usedFreeActions: childFreeActions,
        nonDeterministic: sim.nonDeterministic,
        sampleCount: sim.samples
      });
      childNode._commitmentPenalty = ply1Commitment;
      childNode.deckChanged = Boolean(sim.deckChanged);
      childNode._sampleRecords = sim.sampleRecords || null;
      childNode.lastBlockerParentSig = ply1BlockerSig;
      childNode.stagnantSteps = finalScore > (currentScore + 0.05) ? 0 : 1;

      rootNode.children.push(childNode);
      if (maxDepthCap > 1) {
        maxFrontier.push(childNode);
      }
    }

    ply1RngSamples += this.refineTopNonDeterministicChildren(simState, rootNode, opponentId);
    recomputeMaxSubtreeScores(rootNode);
    const ply1Ms = nowMs() - startTime;

    // Immediately execute any legal, already-proven multi-step lethal preserved by
    // TreeReuse instead of re-entering Phase 2 and risking a time-cap drop.
    // Prefers shortest remaining deterministic lethal (`child.minimaxScore` carries `-0.005 * depth`).
    let reusedLethalChild = null;
    for (const child of rootNode.children) {
      if (child.minimaxScore >= 90000 && dedupedOptions.includes(child.rootMove)) {
        if (
          !reusedLethalChild ||
          child.minimaxScore > reusedLethalChild.minimaxScore ||
          (child.minimaxScore === reusedLethalChild.minimaxScore &&
            child.staticScore > reusedLethalChild.staticScore)
        ) {
          reusedLethalChild = child;
        }
      }
    }
    if (reusedLethalChild) {
      this.activeRngTracker = null;
      if (this.debug) {
        console.log(
          `[MinimaxAI] MULTI-STEP LETHAL REUSED in ${ply1Ms.toFixed(1)}ms ` +
          `(TreeReuse:${reuseStatus}). Executing.`
        );
      }
      if (this.reuseTree) {
        if (this.unfair || !reusedLethalChild.nonDeterministic) {
          this.cachedSubtree = reusedLethalChild;
        } else {
          this.cachedSubtreeSkipReason = 'rng/reveal';
        }
      }
      return {
        move: reusedLethalChild.rootMove,
        minimaxScore: 99999,
        passBaselineScore: currentScore,
        exhausted: true
      };
    }

    // Phase 2: Progressive Anytime Ping-Pong Minimax
    const { lethalMove, stats } = this.runBestFirstMinimax(
      rootNode,
      maxFrontier,
      visitedMaxHashes,
      opponentId,
      mainLoopDeadline,
      initialMaxDepth,
      initialOppDepth,
      minOpponentId
    );
    stats.reusedNodes = reusedNodesCount;
    stats.reusedMinChecks = reusedMinChecksCount;
    stats.reuseStatus = reuseStatus;
    stats.rngSamplesRun += ply1RngSamples;
    stats.cacheHits += ply1CacheHits;
    if (this.activeRngTracker) {
      stats.rngSources = this.activeRngTracker.rngSources;
      stats.deterministicUndoableFlags = this.activeRngTracker.deterministicUndoableFlags;
      stats.deterministicFlagCount = this.activeRngTracker.deterministicFlagCount;
    }

    if (lethalMove) {
      const lethalElapsed = nowMs() - startTime;
      this.activeRngTracker = null;
      if (this.debug) {
        console.log(
          `[MinimaxAI] MULTI-STEP LETHAL DISCOVERED in ${lethalElapsed.toFixed(1)}ms ` +
          `(Ply1: ${ply1Ms.toFixed(0)}ms | MAX: ${stats.maxMs.toFixed(0)}ms | ` +
          `MAX:+${stats.maxExpanded}, MIN:+${stats.minExpanded}, TreeReuse:${stats.reuseStatus}). Executing.`
        );
      }
      const chosenLethalChild = rootNode.children.find(
        (c) => c.rootMove === lethalMove || isActionSameSignature(c.rootMove, lethalMove)
      );
      if (this.reuseTree && chosenLethalChild) {
        if (this.unfair || !chosenLethalChild.nonDeterministic) {
          this.cachedSubtree = chosenLethalChild;
        } else {
          this.cachedSubtreeSkipReason = 'rng/reveal';
        }
      }
      return { move: lethalMove, minimaxScore: 99999, passBaselineScore: currentScore, exhausted: true };
    }

    // Both rollouts are the verification threshold; the legacy check count no longer gates selection.
    const strictChecks = this.minVerificationChecks;
    let bestStrictChild = null;
    let bestStrictLeaf = null;
    let bestStrictScore = -Infinity;
    let bestAnyChild = null;
    let bestAnyLeaf = null;
    let bestAnyScore = -Infinity;
    let bestRejectedChild = null;

    const scanRootCandidates = () => {
      bestStrictChild = null;
      bestStrictLeaf = null;
      bestStrictScore = -Infinity;
      bestAnyChild = null;
      bestAnyLeaf = null;
      bestAnyScore = -Infinity;
      bestRejectedChild = null;

      for (const child of rootNode.children) {
        if (!bestRejectedChild || child.minimaxScore > bestRejectedChild.minimaxScore) {
          bestRejectedChild = child;
        }

        const strictSub = getVerifiedMaxSubtree(child, minOpponentId, strictChecks);
        if (
          strictSub.leaf &&
          (strictSub.score > bestStrictScore ||
            (strictSub.score === bestStrictScore &&
              (!bestStrictLeaf || strictSub.leaf.staticScore > bestStrictLeaf.staticScore)))
        ) {
          bestStrictScore = strictSub.score;
          bestStrictChild = child;
          bestStrictLeaf = strictSub.leaf;
        }

        if (child.minimaxScore > bestAnyScore) {
          bestAnyScore = child.minimaxScore;
          bestAnyChild = child;
          bestAnyLeaf = findCurrentWinningMaxLeaf(child);
        }
      }
    };

    scanRootCandidates();

    // Keep verifying the current leader until no unverified line can outrank the best verified one.
    if (minOpponentId) {
      const leaderVerifyStart = nowMs();
      while (
        nowMs() < deadline &&
        bestAnyChild &&
        (!bestStrictChild || bestAnyScore > bestStrictScore)
      ) {
        const leaderLeaf = findCurrentWinningMaxLeaf(bestAnyChild);
        if (isMaxLeafVerified(leaderLeaf, minOpponentId, strictChecks)) break;
        const verifyTarget = selectMinVerificationTarget(leaderLeaf, minOpponentId, strictChecks);
        const leaderMin = this.ensurePassMinChild(verifyTarget, minOpponentId);
        const completed = this.runGreedyMinRollouts(leaderMin, minOpponentId, stats, deadline);
        if (!completed) break;
        scanRootCandidates();
      }
      stats.minMs += nowMs() - leaderVerifyStart;
    }

    if (
      minOpponentId &&
      nowMs() < deadline &&
      !isMaxLeafVerified(rootNode, minOpponentId, strictChecks) &&
      (!bestStrictChild ||
        (rootNode.passChild ? rootNode.passChild.minimaxScore : currentScore) >= bestStrictScore)
    ) {
      const passVerifyStart = nowMs();
      const passMin = this.ensurePassMinChild(rootNode, minOpponentId);
      this.runGreedyMinRollouts(passMin, minOpponentId, stats, deadline);
      stats.minMs += nowMs() - passVerifyStart;
    }

    const passVerified = isMaxLeafVerified(rootNode, minOpponentId, strictChecks);
    const passBaselineScore = rootNode.passChild ? rootNode.passChild.minimaxScore : currentScore;

    let bestChild = null;
    let bestChosenLeaf = null;
    let bestMinimaxScore = passBaselineScore;

    if (bestStrictChild && (!passVerified || bestStrictScore > passBaselineScore)) {
      bestChild = bestStrictChild;
      bestChosenLeaf = bestStrictLeaf;
      bestMinimaxScore = bestStrictScore;
    } else if (bestAnyChild && (!passVerified || bestAnyScore > passBaselineScore)) {
      bestChild = bestAnyChild;
      bestChosenLeaf = bestAnyLeaf;
      bestMinimaxScore = bestAnyScore;
    }

    // Difficulty-based suboptimal root move selection (EASY / MEDIUM):
    // Samples among productive root moves that beat `passBaselineScore`, avoid known
    // lethal blunders (> -80000), and sit within `selectionScoreSlack` of the top move.
    if (
      bestChild &&
      !this.isPondering &&
      this.topXPercent > 1 &&
      this.selectionScoreSlack > 0 &&
      bestMinimaxScore < 90000
    ) {
      const scoreFloor = Math.max(
        passVerified ? passBaselineScore : -Infinity,
        bestMinimaxScore - this.selectionScoreSlack
      );
      const useStrictPool = Boolean(bestStrictChild && bestChild === bestStrictChild);
      const eligibleRootPool = [];

      for (const child of rootNode.children) {
        let candScore = child.minimaxScore;
        let candLeaf = findCurrentWinningMaxLeaf(child);
        if (useStrictPool) {
          const strictSub = getVerifiedMaxSubtree(child, minOpponentId, strictChecks);
          if (!strictSub.leaf) continue;
          candScore = strictSub.score;
          candLeaf = strictSub.leaf;
        }
        if (candScore <= -80000) continue;
        if (passVerified && candScore <= passBaselineScore) continue;
        if (candScore < scoreFloor) continue;

        eligibleRootPool.push({
          option: { child, leaf: candLeaf, score: candScore },
          score: candScore
        });
      }

      if (eligibleRootPool.length > 1) {
        const picked = this.selectOptionByDifficulty(eligibleRootPool, this.topXPercent);
        if (picked?.option) {
          bestChild = picked.option.child;
          bestChosenLeaf = picked.option.leaf;
          bestMinimaxScore = picked.option.score;
        }
      }
    }

    // Fight-to-the-end fallback: if PASS is facing forced lethal (<= -90000) and every
    // candidate is tied at lethal, play the highest-static-score defensive line instead
    // of resigning, stopping once no move improves on the current static board.
    if (!bestChild && passBaselineScore <= -90000 && rootNode.children.length > 0) {
      let resistChild = null;
      let resistLeaf = null;
      let resistStatic = currentScore;

      const findBestStaticLeaf = (node) => {
        let bestNode = node;
        const stack = [node];
        while (stack.length > 0) {
          const curr = stack.pop();
          if (curr.staticScore > bestNode.staticScore) bestNode = curr;
          for (const c of curr.children || []) stack.push(c);
        }
        return bestNode;
      };

      for (const child of rootNode.children) {
        const candidateLeaf = findBestStaticLeaf(child);
        if (candidateLeaf.staticScore > resistStatic) {
          resistStatic = candidateLeaf.staticScore;
          resistChild = child;
          resistLeaf = candidateLeaf;
        }
      }

      if (resistChild) {
        bestChild = resistChild;
        bestChosenLeaf = resistLeaf;
        bestMinimaxScore = resistLeaf.passChild
          ? resistLeaf.passChild.minimaxScore
          : resistChild.minimaxScore;
      }
    }

    const elapsedMs = nowMs() - startTime;
    this.activeRngTracker = null;

    const searchExhausted = Boolean(
      stats.maxStopReason === 'exhausted' &&
      (!minOpponentId || (bestChild
        ? isMaxLeafVerified(bestChosenLeaf || bestChild, minOpponentId, strictChecks)
        : passVerified))
    );

    if (this.debug) {
      logSearchTelemetry({
        simState,
        rootNode,
        bestChild,
        bestChosenLeaf,
        playerId: this.playerId,
        profile: this.profile,
        stats,
        ply1Ms,
        elapsedMs,
        currentScore,
        passBaselineScore,
        passVerified,
        minVerificationChecks: strictChecks
      });
    }

    if (bestChild) {
      if (this.reuseTree) {
        if (this.unfair || !bestChild.nonDeterministic) {
          this.cachedSubtree = bestChild;
        } else {
          this.cachedSubtreeSkipReason = 'rng/reveal';
        }
      }

      const bestOption = bestChild.rootMove;
      if (this.debug) {
        const bestEval = evaluateStateWithProfile(bestChild.state, this.playerId, this.profile, true);
        logChosenMove({
          simState,
          bestOption,
          minimaxScore: bestMinimaxScore,
          baselineStaticScore: currentScore,
          passScore: passBaselineScore,
          passVerified,
          immediateScore: bestChild.staticScore,
          bestDetails: bestEval.details,
          baselineDetails: baselineEval.details
        });
      }
      return {
        move: bestOption,
        minimaxScore: bestMinimaxScore,
        passBaselineScore,
        exhausted: searchExhausted
      };
    }

    if (this.debug) {
      const highestDetails = highestState
        ? evaluateStateWithProfile(highestState, this.playerId, this.profile, true).details
        : null;
      logPassAnalysis({
        state,
        simState,
        playerId: this.playerId,
        profile: this.profile,
        bestRejectedChild,
        highestOption,
        highestScore,
        highestDetails,
        currentScore,
        passBaselineScore,
        baselineDetails: baselineEval.details,
        entityBestMoves
      });
    }

    return {
      move: { action: { type: 'PASS' } },
      minimaxScore: passBaselineScore,
      passBaselineScore,
      exhausted: searchExhausted
    };
  }

  yieldToMainThread(delayMs = this.interMoveYieldMs) {
    return new Promise((resolve) => setTimeout(resolve, Math.max(0, delayMs)));
  }

  async determineSacrificeAsync(state) {
    const decision = await this.workerPool.runSacrifice(
      state,
      this.getWorkerConfig(),
      Math.max(2000, this.timeBudgetMs + 1000)
    );
    if (decision) return decision;
    return this.determineSacrifice(state);
  }

  determineMove(state, legalActions) {
    return this.searchBestMove(state, legalActions).move;
  }

  async determineMoveAsync(state, legalActions) {
    // Yield a macrotask before starting search so UI frames and DevTools stay responsive.
    if (this.interMoveYieldMs > 0) {
      await this.yieldToMainThread(this.interMoveYieldMs);
    }

    const sharedConfig = this.getWorkerConfig();

    // Persistent worker handles live state hashing and ponder/tree reuse off-thread.
    let workerMove = await this.workerPool.runPonderedSearch(
      state,
      legalActions,
      sharedConfig,
      this.ponderGeneration,
      this.searchTimeoutMs
    );

    // If the worker crashed or timed out, retry once on a fresh worker before ever touching the main thread.
    if (!workerMove && typeof Worker !== 'undefined') {
      workerMove = await this.workerPool.runPonderedSearch(
        state,
        legalActions,
        sharedConfig,
        ++this.ponderGeneration,
        this.searchTimeoutMs
      );
    }

    if (workerMove) {
      this.ponderSourceKey = null;
      this.ponderSourceState = null;
      this.ponderSourceRevision = null;
      if (this.interMoveYieldMs > 0) {
        await this.yieldToMainThread(this.interMoveYieldMs);
      }
      return workerMove;
    }

    const parallelMove = await this.workerPool.runRootParallelSearch(
      state,
      legalActions,
      sharedConfig
    );
    if (parallelMove) {
      if (this.interMoveYieldMs > 0) {
        await this.yieldToMainThread(this.interMoveYieldMs);
      }
      return parallelMove;
    }

    // Emergency sync fallback (only when Web Workers are unavailable): cap budget so the UI never freezes.
    await this.yieldToMainThread(Math.max(16, this.interMoveYieldMs));
    const savedBudget = this.timeBudgetMs;
    this.timeBudgetMs = Math.min(savedBudget, 150);
    try {
      return this.determineMove(state, legalActions);
    } finally {
      this.timeBudgetMs = savedBudget;
    }
  }
}