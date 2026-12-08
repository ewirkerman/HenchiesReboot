import {
  hashString32,
  isPlayerDead,
  prepareFairSampleState,
  reseedFairStateInPlace,
  snapshotPlayerDecks,
  didDecksChangeFromSnapshot,
  diagnoseMoveNonDeterminism,
  cloneSimBranchState,
  hashGameState
} from './state_utils.js';
import {
  evaluateStateWithProfile,
  evaluateCrackBackScore
} from './heuristics.js';
import { formatMoveDescription } from './logger.js';

export class MoveSimulator {
  constructor(ai) {
    this.ai = ai;
  }

  recordRngDiagnostic(phaseLabel, baseState, move, diag, samplesRun) {
    const ai = this.ai;
    if (!ai.debug || !ai.activeRngTracker) return;
    if (!diag.needsResampling && !diag.flaggedNonUndoableOnly) return;

    const moveDesc = formatMoveDescription(baseState, move);
    const key = `[${phaseLabel}] ${moveDesc} (${diag.reasons.join(', ')})`;

    if (diag.needsResampling && samplesRun > 1) {
      const prev = ai.activeRngTracker.rngSources.get(key) || { hits: 0, samples: 0 };
      prev.hits++;
      prev.samples += samplesRun;
      ai.activeRngTracker.rngSources.set(key, prev);
    } else if (diag.flaggedNonUndoableOnly) {
      ai.activeRngTracker.deterministicFlagCount++;
      const prev = ai.activeRngTracker.deterministicUndoableFlags.get(key) || 0;
      ai.activeRngTracker.deterministicUndoableFlags.set(key, prev + 1);
    }
  }

  /**
   * Executes and evaluates a single greedy MIN rollout step directly on `currentState`
   * without cloning, skipping `hashGameState` when `skipHash` is enabled.
   */
  simulateMinStepInPlace(
    currentState,
    opponentId,
    move,
    candidateDepth = Infinity,
    phaseLabel = 'MIN',
    skipHash = false
  ) {
    const ai = this.ai;
    currentState.history_log = [];
    currentState._irreversibleActionOccurred = false;

    // Handle Fair-mode non-undoable actions in place on the rollout's private state
    // so RNG/deck-touching steps do not force a full branch clone.
    if (!ai.unfair && move?.action?.undoable === false) {
      const actionId = move?.action?.abilityId || move?.action?.cardId || move?.action?.type || '';
      const stepKey = `MIN|${candidateDepth}|${opponentId}|${actionId}|${move?.targetId || ''}|${move?.targetLine || ''}`;
      const baseSeed = ((ai.currentSearchSeed || 0x9E3779B9) ^ hashString32(stepKey)) >>> 0;
      reseedFairStateInPlace(currentState, baseSeed, true);
    }

    const preRngSeed = currentState.rngSeed;
    const preDeckSnap = snapshotPlayerDecks(currentState);

    let res;
    try {
      res = ai.applyMoveToState(currentState, move, opponentId);
    } catch (err) {
      return { success: false, error: err };
    }
    if (!res?.success) {
      return {
        success: false,
        reason: res?.reason || 'Engine rejected move',
        result: res
      };
    }

    const deckChanged = didDecksChangeFromSnapshot(preDeckSnap, currentState);
    const diag = diagnoseMoveNonDeterminism(move, preRngSeed, currentState, res, deckChanged);
    const nonDeterministic = diag.needsResampling;
    this.recordRngDiagnostic(phaseLabel, currentState, move, diag, 1);

    let raw = evaluateStateWithProfile(currentState, ai.playerId, ai.profile, false).total;
    if (Number.isNaN(raw)) return { success: false, reason: 'NaN evaluation' };
    raw = evaluateCrackBackScore(currentState, raw, ai.playerId, opponentId);

    return {
      success: true,
      state: currentState,
      stateHash: skipHash ? null : hashGameState(currentState),
      rawScore: raw,
      nonDeterministic,
      deckChanged,
      samples: 1
    };
  }

  simulateAndEvaluateMove(
    baseState,
    actorPlayerId,
    move,
    opponentId,
    isOpponentMove = false,
    maxSamples = this.ai.rngSamples,
    visitedHashes = null,
    candidateDepth = Infinity,
    phaseLabel = 'SIM'
  ) {
    const ai = this.ai;
    const actionId = move?.action?.abilityId || move?.action?.cardId || move?.action?.type || '';
    const stepKey = `${isOpponentMove ? 'MIN' : 'MAX'}|${candidateDepth}|${actorPlayerId}|${actionId}|${move?.targetId || ''}|${move?.targetLine || ''}`;
    const baseSeed = ((ai.currentSearchSeed || 0x9E3779B9) ^ hashString32(stepKey)) >>> 0;

    const preKnownNonUndoable = move?.action?.undoable === false;
    const targetSamples = Math.max(1, maxSamples);

    const scoreSingleState = (st) => {
      let raw = evaluateStateWithProfile(st, ai.playerId, ai.profile, false).total;
      if (Number.isNaN(raw)) return null;
      if (isOpponentMove && opponentId) {
        raw = evaluateCrackBackScore(st, raw, ai.playerId, opponentId);
      }
      return { score: raw, lethal: false };
    };

    const firstState = (!ai.unfair && preKnownNonUndoable)
      ? prepareFairSampleState(baseState, baseSeed, true)
      : cloneSimBranchState(baseState);

    const preRngSeed = firstState.rngSeed;
    const preDeckSnap = snapshotPlayerDecks(firstState);

    let firstRes;
    let firstReason = null;
    try {
      firstRes = ai.applyMoveToState(firstState, move, actorPlayerId);
    } catch (err) {
      return { success: false, error: err };
    }
    if (!firstRes?.success) {
      firstReason = firstRes?.reason || 'Engine rejected move';
      return {
        success: false,
        reason: firstReason,
        result: firstRes
      };
    }

    const deckChanged = didDecksChangeFromSnapshot(preDeckSnap, firstState);
    const diag = diagnoseMoveNonDeterminism(move, preRngSeed, firstState, firstRes, deckChanged);
    const nonDeterministic = diag.needsResampling;
    const instantLethal = !isOpponentMove &&
      Boolean(opponentId && isPlayerDead(firstState, opponentId));

    if (ai.unfair || !nonDeterministic || targetSamples <= 1) {
      this.recordRngDiagnostic(phaseLabel, baseState, move, diag, 1);

      if (instantLethal) {
        return {
          success: true,
          cacheHit: false,
          state: firstState,
          stateHash: null,
          rawScore: 99999,
          lethal: true,
          nonDeterministic,
          deckChanged,
          samples: 1
        };
      }

      const stateHash = hashGameState(firstState);
      if (!nonDeterministic && visitedHashes) {
        const prevDepth = visitedHashes.get(stateHash);
        if (prevDepth !== undefined && prevDepth <= candidateDepth) {
          return {
            success: true,
            cacheHit: true,
            state: firstState,
            stateHash,
            rawScore: 0,
            lethal: false,
            nonDeterministic: false,
            deckChanged,
            samples: 1
          };
        }
      }

      const evalRes = scoreSingleState(firstState);
      if (!evalRes) return { success: false };
      return {
        success: true,
        cacheHit: false,
        state: firstState,
        stateHash,
        rawScore: evalRes.score,
        lethal: false,
        nonDeterministic,
        deckChanged,
        samples: 1
      };
    }

    let totalScore = 0;
    let validSamples = 0;
    let allLethal = true;
    const sampleRecords = [];
    let lastSampleReason = firstReason;
    let lastSampleError = null;

    if (preKnownNonUndoable) {
      if (instantLethal) {
        sampleRecords.push({ state: firstState, score: 1500 });
        totalScore += 1500;
        validSamples++;
      } else {
        const firstEval = scoreSingleState(firstState);
        if (firstEval) {
          sampleRecords.push({ state: firstState, score: firstEval.score });
          allLethal = false;
          totalScore += firstEval.score;
          validSamples++;
        }
      }
    }

    const needed = targetSamples - validSamples;
    for (let s = 0; s < needed; s++) {
      const sampleSeed = (baseSeed + Math.imul(s + 1, 0x85EBCA6B)) >>> 0;
      const sampleState = prepareFairSampleState(baseState, sampleSeed, deckChanged);

      let res;
      try {
        res = ai.applyMoveToState(sampleState, move, actorPlayerId);
      } catch (err) {
        lastSampleError = err;
        continue;
      }
      if (!res?.success) {
        lastSampleReason = res?.reason || 'Engine rejected sampled move';
        continue;
      }

      if (!isOpponentMove && opponentId && isPlayerDead(sampleState, opponentId)) {
        sampleRecords.push({ state: sampleState, score: 1500 });
        totalScore += 1500;
        validSamples++;
        continue;
      }

      const evalRes = scoreSingleState(sampleState);
      if (!evalRes) continue;

      sampleRecords.push({ state: sampleState, score: evalRes.score });
      allLethal = false;
      totalScore += evalRes.score;
      validSamples++;
    }

    if (validSamples === 0) {
      return {
        success: false,
        reason: lastSampleReason || lastSampleError?.message || 'Engine rejected all RNG samples',
        error: lastSampleError
      };
    }

    const meanScore = totalScore / validSamples;
    let chosenState = firstState;
    let bestMeanDiff = Infinity;
    for (const rec of sampleRecords) {
      const diff = Math.abs(rec.score - meanScore);
      if (diff < bestMeanDiff) {
        bestMeanDiff = diff;
        chosenState = rec.state;
      }
    }

    this.recordRngDiagnostic(phaseLabel, baseState, move, diag, validSamples);

    return {
      success: true,
      cacheHit: false,
      state: chosenState,
      stateHash: hashGameState(chosenState),
      rawScore: allLethal ? 99999 : meanScore,
      lethal: allLethal,
      nonDeterministic: true,
      deckChanged,
      samples: validSamples
    };
  }
}