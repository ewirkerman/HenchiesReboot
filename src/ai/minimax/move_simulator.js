import { resolveTargetById } from '../../engine/index.js';
import { getActionEntityId } from '../base.js';
import {
  hashString32,
  prepareFairSampleState,
  reseedFairStateInPlace,
  snapshotPlayerDecks,
  didDecksChangeFromSnapshot,
  diagnoseMoveNonDeterminism,
  cloneSimBranchState,
  hashGameState,
  getCardCostByTribe,
  isPlayerDead
} from './state_utils.js';
import {
  evaluateStateWithProfile,
  evaluateCrackBackScore
} from './heuristics.js';
import { buildMaxTranspositionKey } from './tree.js';
import { formatMoveDescription } from './logger.js';

/**
 * Builds a depth-invariant Common Random Numbers (CRN) key keyed strictly by
 * causal action identity, per-entity activation count, and the acting player's
 * deck progress (never `candidateDepth`, `targetLine`, or `otherDeckLen`).
 * Prevents the search from inserting filler actions, milling enemies, or switching
 * placement lines before `DRAW_CARD` / RNG effects to fish for a better roll.
 */
function buildCausalCrnStepKey(state, actorPlayerId, move, isOpponentMove) {
  const action = move?.action;
  const actionId = action?.abilityId || action?.cardId || action?.type || '';
  const sourceId = getActionEntityId(action);
  const sourceEntity = (sourceId && state) ? resolveTargetById(state, sourceId) : null;
  const sourceCardKey = sourceEntity?.id || actionId;
  const actCount = (actionId && sourceEntity?.acts?.[actionId]) || 0;
  const targetEntity = (move?.targetId && state) ? resolveTargetById(state, move.targetId) : null;
  const targetKey = targetEntity?.id || move?.targetId || '';
  const actorDeckLen = state?.players?.[actorPlayerId]?.deck?.length ?? 0;

  return [
    isOpponentMove ? 'MIN' : 'MAX',
    actorPlayerId || '',
    sourceCardKey || '',
    actionId,
    targetKey,
    `A:${actCount}`,
    `DK:${actorDeckLen}`
  ].join('|');
}

function getActionSampleSeed(baseSeed, sampleIndex) {
  const mixed = (baseSeed + Math.imul(sampleIndex + 1, 0x85EBCA6B)) >>> 0;
  return mixed || 1;
}

/**
 * Estimates immediately-castable hand card quality using the acting player's
 * current remaining resources this turn so multi-sample draws can rank lucky
 * playable topdeck combos above modest draws when 1-ply `scoreHand` ties.
 */
function computePlayableHandQuality(state, playerId) {
  const player = state?.players?.[playerId];
  const hand = player?.hand;
  if (!player || !Array.isArray(hand) || hand.length === 0) return 0;

  let quality = 0;
  for (let i = 0; i < hand.length; i++) {
    const card = hand[i];
    if (!card) continue;
    const costByTribe = getCardCostByTribe(state, player, card);
    let totalCost = 0;
    let canAffordNow = true;

    for (const [tribe, req] of Object.entries(costByTribe)) {
      totalCost += req;
      const availNow = player.resources?.[tribe]?.current ?? 0;
      if (req > availNow) {
        canAffordNow = false;
      }
    }

    const statsImpact =
      totalCost +
      ((Number(card.strength) || 0) * 0.75) +
      ((Number(card.health) || 0) * 0.4) +
      (Array.isArray(card.abilities) ? card.abilities.length * 0.5 : 0) +
      1;

    quality += canAffordNow ? (statsImpact * 2.0) : (statsImpact * 0.35);
  }

  return quality;
}

/**
 * Selects a conservative lower-tertile (`floor((N - 1) / 3)`) sample state for
 * downstream child expansion, breaking near-ties in 1-ply static score (e.g.
 * identical `scoreHand` buckets) by `playableQuality` so a single lucky topdeck
 * roll cannot over-promise a multi-card combo before the draw resolves.
 */
export function pickConservativeSampleState(sampleRecords, fallbackState = null) {
  if (!Array.isArray(sampleRecords) || sampleRecords.length === 0) {
    return fallbackState;
  }

  const sorted = sampleRecords.slice().sort((a, b) => {
    const scoreDiff = a.score - b.score;
    if (Math.abs(scoreDiff) > 0.75) return scoreDiff;
    const qualDiff = (a.playableQuality || 0) - (b.playableQuality || 0);
    if (Math.abs(qualDiff) > 1e-6) return qualDiff;
    return scoreDiff;
  });

  const conservativeIdx = Math.floor((sorted.length - 1) / 3);
  return sorted[conservativeIdx]?.state || fallbackState;
}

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
   * without cloning, ensuring hidden decks in Fair mode are canonically shuffled
   * without ever peeking at live topdeck order.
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

    if (!ai.unfair) {
      const searchSeed = (ai.currentSearchSeed || 0x9E3779B9) >>> 0;
      const stepKey = buildCausalCrnStepKey(currentState, opponentId, move, true);
      const baseSeed = (searchSeed ^ hashString32(stepKey)) >>> 0;
      const sampleSeed = getActionSampleSeed(baseSeed, 0);
      const needsDeckShuffle =
        !currentState._fairDecksInitialized || Boolean(currentState._fairDeckDirty);

      if (needsDeckShuffle) {
        reseedFairStateInPlace(currentState, sampleSeed, true, {
          searchSeed,
          sampleIndex: 0
        });
        Object.defineProperty(currentState, '_fairDecksInitialized', {
          value: true,
          enumerable: false,
          configurable: true
        });
        Object.defineProperty(currentState, '_fairDeckDirty', {
          value: false,
          enumerable: false,
          configurable: true
        });
      } else {
        currentState.rngSeed = sampleSeed;
      }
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
    if (!ai.unfair && deckChanged) {
      Object.defineProperty(currentState, '_fairDeckDirty', {
        value: true,
        enumerable: false,
        configurable: true
      });
    }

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
      transpositionSafe: Boolean(ai.unfair || !nonDeterministic),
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
    phaseLabel = 'SIM',
    sampleOffset = 0
  ) {
    const ai = this.ai;
    const searchSeed = (ai.currentSearchSeed || 0x9E3779B9) >>> 0;
    const stepKey = buildCausalCrnStepKey(
      baseState,
      actorPlayerId,
      move,
      isOpponentMove
    );
    const baseSeed = (searchSeed ^ hashString32(stepKey)) >>> 0;

    const preKnownNonUndoable = move?.action?.undoable === false;
    const targetSamples = Math.max(1, maxSamples);
    const startSampleIdx = Math.max(0, sampleOffset);

    const scoreSingleState = (st) => {
      let raw = evaluateStateWithProfile(st, ai.playerId, ai.profile, false).total;
      if (Number.isNaN(raw)) return null;
      if (isOpponentMove && opponentId) {
        raw = evaluateCrackBackScore(st, raw, ai.playerId, opponentId);
      }
      return { score: raw, lethal: false };
    };

    const firstSampleSeed = getActionSampleSeed(baseSeed, startSampleIdx);
    const firstState = (!ai.unfair && preKnownNonUndoable)
      ? prepareFairSampleState(baseState, firstSampleSeed, true, {
        searchSeed,
        sampleIndex: startSampleIdx
      })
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

    // Only take the fast single-state return in Fair mode if the move was deterministic
    // OR `firstState` was already Fair-shuffled (`preKnownNonUndoable === true`).
    if (ai.unfair || !nonDeterministic || (targetSamples <= 1 && preKnownNonUndoable)) {
      this.recordRngDiagnostic(phaseLabel, baseState, move, diag, 1);

      if (instantLethal) {
        return {
          success: true,
          cacheHit: false,
          state: firstState,
          stateHash: null,
          transpositionKey: null,
          rawScore: 99999,
          lethal: true,
          nonDeterministic,
          transpositionSafe: false,
          deckChanged,
          samples: 1,
          sampleRecords: null
        };
      }

      const stateHash = hashGameState(firstState);
      // In UNFAIR mode, deck order and PRNG state are deterministic on the known state,
      // so single-sample deck-drawing branches (`Whee`, `Dividends`, `Disenchanted Offering`)
      // can safely deduplicate via `visitedMaxHashes`.
      const canCacheTransposition = Boolean(ai.unfair || !nonDeterministic);
      const transpositionKey = canCacheTransposition
        ? buildMaxTranspositionKey(firstState, stateHash, ai.unfair)
        : null;

      if (canCacheTransposition && visitedHashes) {
        const prevDepth = visitedHashes.get(transpositionKey);
        if (prevDepth !== undefined && prevDepth <= candidateDepth) {
          return {
            success: true,
            cacheHit: true,
            state: firstState,
            stateHash,
            transpositionKey,
            rawScore: 0,
            lethal: false,
            nonDeterministic,
            transpositionSafe: canCacheTransposition,
            deckChanged,
            samples: 1,
            sampleRecords: null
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
        transpositionKey,
        rawScore: evalRes.score,
        lethal: false,
        nonDeterministic,
        transpositionSafe: canCacheTransposition,
        deckChanged,
        samples: 1,
        sampleRecords: null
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
        sampleRecords.push({
          state: firstState,
          score: 1500,
          playableQuality: 0,
          lethal: true
        });
        totalScore += 1500;
        validSamples++;
      } else {
        const firstEval = scoreSingleState(firstState);
        if (firstEval) {
          sampleRecords.push({
            state: firstState,
            score: firstEval.score,
            playableQuality: deckChanged ? computePlayableHandQuality(firstState, actorPlayerId) : 0,
            lethal: false
          });
          allLethal = false;
          totalScore += firstEval.score;
          validSamples++;
        }
      }
    }

    const alreadyUsedFirstIndex = preKnownNonUndoable ? 1 : 0;
    const needed = targetSamples - validSamples;
    for (let s = 0; s < needed; s++) {
      const sampleIdx = startSampleIdx + alreadyUsedFirstIndex + s;
      const sampleSeed = getActionSampleSeed(baseSeed, sampleIdx);
      const sampleState = prepareFairSampleState(baseState, sampleSeed, deckChanged, {
        searchSeed,
        sampleIndex: sampleIdx
      });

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
        sampleRecords.push({
          state: sampleState,
          score: 1500,
          playableQuality: 0,
          lethal: true
        });
        totalScore += 1500;
        validSamples++;
        continue;
      }

      const evalRes = scoreSingleState(sampleState);
      if (!evalRes) continue;

      sampleRecords.push({
        state: sampleState,
        score: evalRes.score,
        playableQuality: deckChanged ? computePlayableHandQuality(sampleState, actorPlayerId) : 0,
        lethal: false
      });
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
    const chosenState = pickConservativeSampleState(sampleRecords, sampleRecords[0]?.state || firstState);

    this.recordRngDiagnostic(phaseLabel, baseState, move, diag, validSamples);

    return {
      success: true,
      cacheHit: false,
      state: chosenState,
      stateHash: hashGameState(chosenState),
      transpositionKey: null,
      rawScore: allLethal ? 99999 : meanScore,
      lethal: allLethal,
      nonDeterministic: true,
      transpositionSafe: false,
      deckChanged,
      samples: validSamples,
      sampleRecords
    };
  }
}