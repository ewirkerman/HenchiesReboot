// Minimax AI Engine
import { BaseAIEngine, getActionEntityId, getFreeActionKey } from './base.js';
import { executeSacrificeDecision } from '../engine/flow.js';
import { resolveTargetById } from '../engine/index.js';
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
  getPlayerMaxResByTribe
} from './minimax/state_utils.js';
import {
  AI_PROFILES,
  computePlayerCurveNeeds,
  computeTargetResourcesByTribe,
  computeTotalMissingResources,
  evaluateStateWithProfile,
  captureMinRolloutPreSnapshot,
  evaluateMinRolloutScore,
  isDominatedTacticalOption,
  orderActionsForPop
} from './minimax/heuristics.js';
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
  findCurrentWinningMaxLeaf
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

/**
 * Progressive Anytime MAX search evaluated with paired greedy MIN rollouts.
 * Orchestrates sacrifice evaluation, intra-turn subtree reuse, Fair/Unfair RNG
 * handling, and ping-pong MAX <-> MIN search within a strict per-move time budget.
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
        baselineOpponentDepth: this.baselineOpponentDepth,
        baselineMinExpansions: this.baselineMinExpansions,
        minStagnationLimit: this.minStagnationLimit,
        minVerificationChecks: this.minVerificationChecks,
        safetyMaxPlies: this.safetyMaxPlies,
        maxExpansionDecay: this.maxExpansionDecay,
        minExpansionDecay: this.minExpansionDecay,
        rngSamples: this.rngSamples,
        reuseTree: this.reuseTree
      }
    };
  }

  discardPonder() {
    this.ponderGeneration++;
    this.ponderSourceKey = null;
    this.ponderSourceState = null;
    this.ponderSourceRevision = null;
    this.workerPool.cancelPonder(this.ponderGeneration);
  }

  ponderOpponentTurnEnd(state) {
    if (!this.reuseTree || !state || state.status === 'finished') {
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
  // Move Simulation, Early Transposition Pruning & Fair/Unfair CRN Sampling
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
    // leaving it at 2 samples forces `conservativeIdx = 0` worst-of-2 state!),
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

      const prevRaw = child.staticScore + ACTION_COST_PER_STEP;
      const totalCount = child.sampleCount + more.samples;
      const combinedRecords = (Array.isArray(child._sampleRecords) && Array.isArray(more.sampleRecords))
        ? [...child._sampleRecords, ...more.sampleRecords]
        : null;

      let blendedRaw;
      if (combinedRecords && combinedRecords.length > 0 && combinedRecords.every((r) => r.lethal)) {
        blendedRaw = 99999;
      } else {
        blendedRaw = ((prevRaw * child.sampleCount) + (more.rawScore * more.samples)) / totalCount;
      }

      if (combinedRecords && combinedRecords.length > 0) {
        child.state = pickConservativeSampleState(combinedRecords, child.state);
        child.stateHash = hashGameState(child.state);
      }

      child.staticScore = blendedRaw >= 90000 ? 99999 : (blendedRaw - ACTION_COST_PER_STEP);
      child.sampleCount = totalCount;
      extraSamples += more.samples;
    }

    clearCachedSamples();
    if (extraSamples > 0) recomputeMaxSubtreeScores(rootNode);
    return extraSamples;
  }

  // ==========================================================================
  // Tree Node Expansion & Progressive Ping-Pong Search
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

      if (isDominatedTacticalOption(state, opt, effectiveActorId, effectiveDefenderId, resolveEntity)) {
        continue;
      }

      const sourceId = getActionEntityId(act);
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

  ensurePassMinChild(maxNode, opponentId) {
    if (maxNode.passChild) return maxNode.passChild;

    const t0 = nowMs();
    const oppState = prepareOpponentTurnState(maxNode.state, opponentId, { unfair: this.unfair });
    const t1 = nowMs();
    // Reuse maxNode.stateHash when already computed; defer oppState hashing lazily
    // until a free action actually requires cycle detection inside runSingleMinRollout.
    const rolloutStateHash = maxNode.stateHash || hashGameState(maxNode.state);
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
    if (isPlayerDead(oppState, this.playerId)) {
      initialMinScore = -99999;
    } else if (opponentId && isPlayerDead(oppState, opponentId)) {
      initialMinScore = 99999;
    }

    const minNode = createSearchNode({
      type: 'MIN',
      state: oppState,
      staticScore: initialMinScore,
      parent: maxNode,
      rootMove: maxNode.rootMove,
      depth: maxNode.depth,
      oppDepth: 0,
      usedFreeActions: new Set(),
      visitedMinHashes: null
    });

    minNode.rolloutStateHash = rolloutStateHash;
    minNode.minFrontier = [minNode];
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
    let status = 'step-cap';
    // Run MIN rollouts exhaustively until the opponent has no productive actions left (PASS).
    const stepCap = Math.max(1, this.safetyMaxPlies);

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
      const orderedOptions = orderActionsForPop(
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
          if (captureDebugEndState && bestStepCount > 0 && bestStepCount === steps.length && !bestEndState) {
            bestEndState = cloneSimBranchState(currentState);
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
                : [hashGameState(currentState)]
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
          if (!sim.nonDeterministic && visitedRolloutHashes.has(nextHash)) {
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
      score = Math.abs(rawScore) >= 80000
        ? rawScore
        : rawScore -
        (ACTION_COST_PER_STEP * passMin.depth) +
        (OPPONENT_STEP_TIEBREAKER * (step + 1));

      steps.push({ move: selectedAction, label: selectedLabel });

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

    if (captureDebugEndState && bestStepCount > 0 && bestStepCount === steps.length && !bestEndState) {
      bestEndState = currentState;
    }

    // Store the best post-reply state reached (opponent can PASS before bad tail moves)
    // so telemetry and minimax scoring reflect the opponent's strongest stopping point.
    const rollout = {
      type: rolloutType,
      complete: true,
      score: bestScore,
      steps: steps.slice(0, bestStepCount),
      status,
      endState: bestEndState,
      postStateHash: passMin.rolloutStateHash
    };
    passMin.minRollouts = [...minRollouts.filter((entry) => entry.type !== rolloutType), rollout];
    passMin.totalMinExpansions = passMin.minRollouts.filter((entry) => entry.complete).length;
    stats.minRolloutsCompleted++;
    if (rolloutType === 'FULL_FACE') stats.fullFaceRollouts++;
    else stats.fullControlRollouts++;
    return true;
  }

  runGreedyMinRollouts(passMin, opponentId, stats, deadline) {
    if (!opponentId || !passMin) return false;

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

    // Short-circuit FULL_CONTROL if FULL_FACE already found opponent lethal.
    const faceRollout = passMin.minRollouts?.find((r) => r.type === 'FULL_FACE');
    if (faceRollout?.complete && faceRollout.score <= -80000) {
      const controlSkip = {
        type: 'FULL_CONTROL',
        complete: true,
        score: faceRollout.score,
        steps: [],
        status: 'skipped-face-lethal',
        endState: null,
        postStateHash: passMin.rolloutStateHash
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

  expandMaxNode(node, maxFrontier, visitedMaxHashes, opponentId, stats) {
    if (node.depth >= this.safetyMaxPlies) {
      node.exhausted = true;
      return null;
    }

    if (node.unexploredActions === null) {
      const rawOptions = this.computeNonPassOptions(
        node.state,
        this.playerId,
        node.usedFreeActions,
        true
      );
      node.unexploredActions = orderActionsForPop(node.state, rawOptions, this.playerId, opponentId);
    }

    if (node.unexploredActions.length === 0) {
      node.exhausted = true;
      return null;
    }

    const nextMove = node.unexploredActions.pop();
    node.expansions++;
    if (node.unexploredActions.length === 0) node.exhausted = true;

    const childDepth = node.depth + 1;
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
      const lethalNode = createSearchNode({
        type: 'MAX',
        state: sim.state,
        stateHash: sim.stateHash,
        staticScore: 99999,
        parent: node,
        rootMove: node.rootMove,
        move: nextMove,
        depth: childDepth,
        usedFreeActions: lethalFreeActions,
        nonDeterministic: node.nonDeterministic || sim.nonDeterministic,
        sampleCount: sim.samples
      });
      lethalNode.exhausted = true;
      lethalNode.minimaxScore = 99999;
      node.children.push(lethalNode);
      backpropagate(lethalNode);
      return node.rootMove;
    }

    if (!sim.nonDeterministic && sim.stateHash) {
      visitedMaxHashes.set(sim.stateHash, childDepth);
    }

    const adjustedScore = sim.rawScore - (ACTION_COST_PER_STEP * childDepth);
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

    node.children.push(childNode);
    if (childDepth < this.safetyMaxPlies) {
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
    initialOppDepth = 0
  ) {
    const stats = {
      maxExpanded: 0,
      minExpanded: 0,
      minRolloutsCompleted: 0,
      fullFaceRollouts: 0,
      fullControlRollouts: 0,
      minRolloutActionsSelected: 0,
      cacheHits: 0,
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
      minStopReason: opponentId ? 'time-cap' : 'no-opponent',
      isPondering: this.isPondering
    };

    const maxCutoff = Math.max(nowMs(), deadline - this.minReserveMs);
    let activeMaxDepth = Math.max(this.baselineMaxDepth, initialMaxDepth);

    // Establish baseline Delta_MIN(root) up front so every unverified Ply-1 child
    // and deeper MAX node inherits a realistic opponent-turn prior immediately.
    if (
      opponentId &&
      !isMaxLeafVerified(rootNode, opponentId, this.minVerificationChecks) &&
      nowMs() < deadline
    ) {
      const rootMinStart = nowMs();
      const rootMinEnd = Math.min(deadline, rootMinStart + Math.max(40, this.minSliceMs));
      const rootPassMin = this.ensurePassMinChild(rootNode, opponentId);
      const rootComplete = this.runGreedyMinRollouts(rootPassMin, opponentId, stats, rootMinEnd);
      stats.minMs += nowMs() - rootMinStart;
      if (rootComplete) {
        stats.minStopReason = `verified (${rootPassMin.totalMinExpansions}/2 rollouts)`;
      } else {
        stats.minStopReason = `time-cap (${rootPassMin.totalMinExpansions}/2 rollouts)`;
      }
    }

    while (nowMs() < deadline) {
      const now = nowMs();
      const currentLeader = findCurrentWinningMaxLeaf(rootNode);
      const leaderMinAlreadyExhausted = Boolean(
        !opponentId ||
        isMaxLeafVerified(currentLeader, opponentId, this.minVerificationChecks)
      );

      // Reserve-time MAX bursts are safe once both opponent rollouts verified the current leader.
      const canExpandMax = maxFrontier.length > 0 && (now < maxCutoff || leaderMinAlreadyExhausted);

      if (canExpandMax) {
        stats.pingPongRounds++;
        const sliceEnd = now < maxCutoff
          ? Math.min(maxCutoff, now + this.maxSliceMs)
          : Math.min(deadline, now + 25);
        const maxStart = nowMs();

        while (nowMs() < sliceEnd && maxFrontier.length > 0) {
          let pick = pickBestMaxNode(maxFrontier, activeMaxDepth, this.maxExpansionDecay);

          if (!pick.node && pick.hasDepthDeferred && activeMaxDepth < this.safetyMaxPlies) {
            activeMaxDepth = Math.min(this.safetyMaxPlies, activeMaxDepth + 2);
            pick = pickBestMaxNode(maxFrontier, activeMaxDepth, this.maxExpansionDecay);
          }

          if (!pick.node) {
            stats.maxStopReason = 'exhausted';
            break;
          }

          const lethalMove = this.expandMaxNode(
            pick.node,
            maxFrontier,
            visitedMaxHashes,
            opponentId,
            stats
          );
          if (lethalMove) {
            stats.maxStopReason = 'lethal';
            stats.maxMs += nowMs() - maxStart;
            stats.minStopReason = 'skipped';
            return { lethalMove, stats };
          }
        }

        stats.maxMs += nowMs() - maxStart;
        if (maxFrontier.length === 0) {
          stats.maxStopReason = 'exhausted';
        }
      }

      if (!opponentId) {
        if (maxFrontier.length === 0) break;
        continue;
      }

      // --- Multi-Leaf MIN Verification Burst until the active leader is verified ---
      const inReserveWindow = nowMs() >= maxCutoff;
      const maxCompletelyDone = maxFrontier.length === 0;
      const minStart = nowMs();
      const minSliceEnd = (inReserveWindow || maxCompletelyDone)
        ? deadline
        : Math.min(deadline, minStart + this.minSliceMs);

      let leaderVerified = false;
      let rolloutFailed = false;
      let lastPassMin = null;

      while (nowMs() < minSliceEnd) {
        const winningLeaf = findCurrentWinningMaxLeaf(rootNode);
        if (!winningLeaf || isMaxLeafVerified(winningLeaf, opponentId, this.minVerificationChecks)) {
          leaderVerified = true;
          lastPassMin = winningLeaf?.passChild || lastPassMin;
          break;
        }

        const passMin = this.ensurePassMinChild(winningLeaf, opponentId);
        lastPassMin = passMin;
        const rolloutsComplete = this.runGreedyMinRollouts(passMin, opponentId, stats, minSliceEnd);
        if (!rolloutsComplete) {
          if (passMin.minRollouts?.some((rollout) =>
            rollout.status === 'action-failed' || rollout.status === 'no-successful-actions'
          )) {
            rolloutFailed = true;
          }
          break;
        }

        const nextLeader = findCurrentWinningMaxLeaf(rootNode);
        if (isMaxLeafVerified(nextLeader, opponentId, this.minVerificationChecks)) {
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
        stats.minStopReason = `verified (${lastPassMin?.totalMinExpansions ?? 2}/2 rollouts)`;
        if (maxFrontier.length > 0 && nowMs() < deadline) continue;
        break;
      }

      stats.minStopReason = `time-cap (${lastPassMin?.totalMinExpansions ?? 0}/2 rollouts)`;
      if (nowMs() >= deadline) break;
    }

    return { lethalMove: null, stats };
  }

  // ==========================================================================
  // Public BaseAIEngine Contract Implementation
  // ==========================================================================

  determineSacrifice(state) {
    this.cachedSubtree = null;
    this.cachedSubtreeSkipReason = null;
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

    const bestCandidate = this.selectOptionByDifficulty(scoredCandidates, this.topXPercent);
    return bestCandidate ? bestCandidate.option : candidates[0];
  }

  /**
   * Core search entrypoint returning `{ move, minimaxScore, passBaselineScore }`.
   * Used directly by `determineMove` and by Web Workers in `worker_pool.js`.
   */
  searchBestMove(state, legalActions) {
    const startTime = nowMs();
    const deadline = this.isPondering
      ? startTime + this.ponderTimeBudgetMs
      : startTime + this.timeBudgetMs;
    const mainLoopDeadline = Math.max(startTime, deadline - 25);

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
        `\n[MinimaxAI ${this.playerId}${this.unfair ? ' (UNFAIR)' : ''}] --- ` +
        `${this.isPondering ? `PONDERING (${this.ponderTimeBudgetMs}ms budget)` : 'SEARCHING FOR NEXT BEST ACTION'} ---`
      );
      console.log(`[MinimaxAI] Engine provided ${legalActions.length} legal actions.`);
    }

    const simState = prepareSimState(state);
    const rootHash = hashGameState(simState);

    const opponentId = getOpponentId(simState, this.playerId);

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
      rootNode.staticScore = currentScore - (ACTION_COST_PER_STEP * rootNode.depth);
      rootNode.usedFreeActions = new Set(this.usedFreeActions);

      const rebased = rebaseSubtreeAsRoot(rootNode, this.safetyMaxPlies);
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
      const existingChild = rootNode.children.find((c) => isActionSameSignature(c.rootMove, opt));

      if (existingChild) {
        existingChild.rootMove = opt;
        existingChild.move = opt;
        if (existingChild.staticScore >= 90000) {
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

      if (sim.lethal) {
        if (this.debug) console.log(`[MinimaxAI] LETHAL DISCOVERED (Ply 1). Executing.`);
        return { move: opt, minimaxScore: 99999, passBaselineScore: currentScore, exhausted: true };
      }

      const jitter = Math.random() * 0.01;
      const finalScore = (sim.rawScore - ACTION_COST_PER_STEP) + jitter;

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

      if (!sim.nonDeterministic && sim.stateHash) {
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
      childNode.deckChanged = Boolean(sim.deckChanged);
      childNode._sampleRecords = sim.sampleRecords || null;

      rootNode.children.push(childNode);
      maxFrontier.push(childNode);
    }

    ply1RngSamples += this.refineTopNonDeterministicChildren(simState, rootNode, opponentId);
    recomputeMaxSubtreeScores(rootNode);
    const ply1Ms = nowMs() - startTime;

    // Immediately execute any legal, already-proven multi-step lethal preserved by
    // TreeReuse instead of re-entering Phase 2 and risking a time-cap drop.
    let reusedLethalChild = null;
    for (const child of rootNode.children) {
      if (child.minimaxScore >= 90000 && dedupedOptions.includes(child.rootMove)) {
        if (!reusedLethalChild || child.staticScore > reusedLethalChild.staticScore) {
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
      initialOppDepth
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
      const chosenLethalChild = rootNode.children.find((c) => c.rootMove === lethalMove);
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

        const strictSub = getVerifiedMaxSubtree(child, opponentId, strictChecks);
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
    if (opponentId) {
      const leaderVerifyStart = nowMs();
      while (
        nowMs() < deadline &&
        bestAnyChild &&
        (!bestStrictChild || bestAnyScore > bestStrictScore)
      ) {
        const leaderLeaf = findCurrentWinningMaxLeaf(bestAnyChild);
        if (isMaxLeafVerified(leaderLeaf, opponentId, strictChecks)) break;
        const leaderMin = this.ensurePassMinChild(leaderLeaf, opponentId);
        const completed = this.runGreedyMinRollouts(leaderMin, opponentId, stats, deadline);
        if (!completed) break;
        scanRootCandidates();
      }
      stats.minMs += nowMs() - leaderVerifyStart;
    }

    if (
      opponentId &&
      nowMs() < deadline &&
      !isMaxLeafVerified(rootNode, opponentId, strictChecks) &&
      (!bestStrictChild ||
        (rootNode.passChild ? rootNode.passChild.minimaxScore : currentScore) >= bestStrictScore)
    ) {
      const passVerifyStart = nowMs();
      const passMin = this.ensurePassMinChild(rootNode, opponentId);
      this.runGreedyMinRollouts(passMin, opponentId, stats, deadline);
      stats.minMs += nowMs() - passVerifyStart;
    }

    const passVerified = isMaxLeafVerified(rootNode, opponentId, strictChecks);
    const passBaselineScore = rootNode.passChild ? rootNode.passChild.minimaxScore : currentScore;

    let bestChild = null;
    let bestChosenLeaf = null;
    let bestMinimaxScore = passBaselineScore;

    if (bestStrictChild) {
      if (!passVerified || bestStrictScore > passBaselineScore) {
        bestChild = bestStrictChild;
        bestChosenLeaf = bestStrictLeaf;
        bestMinimaxScore = bestStrictScore;
      }
    } else if (bestAnyChild) {
      if (!passVerified || bestAnyScore > passBaselineScore) {
        bestChild = bestAnyChild;
        bestChosenLeaf = bestAnyLeaf;
        bestMinimaxScore = bestAnyScore;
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
      (!opponentId || (bestChild
        ? isMaxLeafVerified(bestChosenLeaf || bestChild, opponentId, strictChecks)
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