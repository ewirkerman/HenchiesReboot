import {
  getOpponentId,
  getAvatarInfo,
  getPlayerMaxResByTribe
} from './state_utils.js';
import {
  getProfileHpWeights,
  scoreSelfHealth,
  scoreOppHealth
} from './heuristic_profiles.js';
import {
  getHandCardCosts,
  getMaxCostsFromHandCosts,
  computePlayerCurveNeeds
} from './resource_heuristics.js';
import {
  scoreHand,
  getEntityPower,
  scoreBoardSide,
  getActiveThreat,
  getReadyThreat,
  getFairHiddenThreat,
  scoreBodyguardDefense,
  scoreAvatarTacticalState,
  scoreResources,
  scoreEquator,
  computeUnblockedNextTurnDamage,
  getBodyguardHP,
  getPotentialBlockerHP
} from './board_heuristics.js';

// ============================================================================
// Primary Board & Crack-Back Evaluators
// ============================================================================

export function evaluateStateWithProfile(state, playerId, profile, collectDetails = true, options = {}) {
  const player = state.players[playerId];
  const opponentId = getOpponentId(state, playerId);
  const opponent = state.players[opponentId];

  if (!player) return { total: -99999, details: {} };
  if (!opponent) return { total: 99999, details: {} };

  const { avatar: pAvatarLive, isTaunting: pAvatarTaunting } = getAvatarInfo(state, playerId);
  const { avatar: oAvatarLive, isTaunting: oAvatarTaunting } = getAvatarInfo(state, opponentId);

  const pAvatar = pAvatarLive || (!player.setupComplete ? player.unplayedAvatar : null);
  const oAvatar = oAvatarLive || (!opponent.setupComplete ? opponent.unplayedAvatar : null);

  const pHealth = pAvatar?.health || 0;
  const oHealth = oAvatar?.health || 0;

  if (pHealth <= 0) return { total: -99999, details: {} };
  if (oHealth <= 0) return { total: 99999, details: {} };

  const details = collectDetails
    ? {
      hpDiff: 0,
      handAdvantage: 0,
      boardAdvantage: 0,
      equatorAdvantage: 0,
      threatAndDefense: 0,
      resourceAdvantage: 0,
      unitScores: {},
      unitLabels: {},
      unitBreakdown: {}
    }
    : {
      hpDiff: 0,
      handAdvantage: 0,
      boardAdvantage: 0,
      equatorAdvantage: 0,
      threatAndDefense: 0,
      resourceAdvantage: 0
    };

  const { oppHpWeight, dangerOppHpWeight, selfHpWeight, dangerSelfHpWeight } = getProfileHpWeights(profile);
  const boardWeight = profile.boardWeight || 0;
  details.hpDiff =
    scoreSelfHealth(pHealth, selfHpWeight, dangerSelfHpWeight) -
    scoreOppHealth(oHealth, oppHpWeight, dangerOppHpWeight);

  const pMaxResByTribe = getPlayerMaxResByTribe(player);
  const oMaxResByTribe = getPlayerMaxResByTribe(opponent);
  const pHandCosts = getHandCardCosts(state, player);
  const oHandCosts = getHandCardCosts(state, opponent);

  details.handAdvantage =
    scoreHand(pHandCosts, pMaxResByTribe, profile.handWeight) -
    scoreHand(oHandCosts, oMaxResByTribe, profile.handWeight);

  // Include avatar/player power symmetrically in board presence so power is
  // valued as a real resource pool instead of being spent carelessly on temp buffs.
  const pAvatarPower = Math.max(0, getEntityPower(state, player, pAvatar));
  const oAvatarPower = Math.max(0, getEntityPower(state, opponent, oAvatar));
  const avatarPowerDiff = (pAvatarPower - oAvatarPower) * (boardWeight * 1.25);

  details.boardAdvantage =
    scoreBoardSide(state, player, playerId, false, boardWeight, oppHpWeight, pHealth, details, collectDetails) +
    scoreBoardSide(state, opponent, opponentId, true, boardWeight, selfHpWeight, oHealth, details, collectDetails) +
    avatarPowerDiff;

  details.equatorAdvantage = scoreEquator(
    state,
    playerId,
    opponentId,
    player,
    opponent,
    pMaxResByTribe,
    oMaxResByTribe,
    profile.equatorWeight || 0
  );

  const pThreat = getActiveThreat(state, player);
  const oThreat = getActiveThreat(state, opponent);
  const pBgHP = getBodyguardHP(player, state.activePlayerId);
  const oBgHP = getBodyguardHP(opponent, state.activePlayerId);
  const myopic = Boolean(state._myopicHeuristics);

  let pCrackBackPressure = 0;
  let pUnstoppableLethalBonus = 0;
  let oEffectiveBgHP = 0;

  if (myopic) {
    // EASY novice blind spots: evaluate only active bodyguards currently on board,
    // without projecting next-turn crack-back traps or potential enemy Blocker reserves.
    oEffectiveBgHP = oAvatarTaunting ? 0 : oBgHP;
  } else {
    // Continuous low-HP crack-back pressure + unstoppable lethal bonus shared identically
    // across MAX 1-ply, oppDepth === 0, MIN rollout steps, and post-turn telemetry.
    const {
      unblockedDamage: pUnblockedNext,
      unstoppableDamage: pUnstoppableNext,
      potentialBlockerHp: oPotentialBlockerHP
    } = computeUnblockedNextTurnDamage(state, playerId, opponentId, { includePotentialBlockers: true });
    const projectedOppHp = oHealth - pUnblockedNext;
    pCrackBackPressure = (pUnblockedNext > 0 && projectedOppHp <= 6)
      ? pUnblockedNext * (oppHpWeight * 0.35)
      : 0;
    pUnstoppableLethalBonus = (oHealth > 0 && pUnstoppableNext >= oHealth)
      ? (60 + Math.min(25, (pUnstoppableNext - oHealth) * 4))
      : 0;

    // Handover-continuous opponent bodyguard HP:
    // - Temporary opponent `Blocker` units expiring when `playerId` passes only block
    //   `playerId`'s remaining ready (`R >= 1`) attackers this turn.
    // - Smoothly credits opponent's `oPotentialBlockerHP` reserve across `PASS` -> `oppState`
    //   and throughout MIN rollouts (which skip `Blocker` actions), eliminating phantom
    //   `+70..+177` handover jumps when expiring bodyguards sweep back to `mid`.
    const oReserveScale = oHealth <= 8 ? 0.85 : (oHealth <= 12 ? 0.65 : 0.35);
    if (!oAvatarTaunting) {
      if (state.activePlayerId === playerId) {
        const oPermBgHP = getBodyguardHP(opponent, playerId, { excludeExpiring: true });
        const oExpiringBgHP = Math.max(0, oBgHP - oPermBgHP);
        const pReadyThreatNow = oExpiringBgHP > 0 ? getReadyThreat(state, player) : 0;
        const oActiveNowBg = oPermBgHP + Math.min(oExpiringBgHP, pReadyThreatNow);
        const oProjectedNextBg = oPermBgHP + (oPotentialBlockerHP * oReserveScale);
        oEffectiveBgHP = Math.max(oActiveNowBg, oProjectedNextBg);
      } else {
        oEffectiveBgHP = oBgHP + (oPotentialBlockerHP * oReserveScale);
      }
    }
  }

  const effectiveSelfDefenseWeight = (pHealth > 0 && pHealth <= 8) ? dangerSelfHpWeight : selfHpWeight;
  const fairHiddenThreat = myopic ? 0 : getFairHiddenThreat(state, opponent);
  const effectiveIncomingThreat = oThreat + fairHiddenThreat;
  const selfBgDefenseScale = (myopic && pHealth > 10) ? 0.25 : 1.0;
  const selfBodyguardScore =
    scoreBodyguardDefense(pAvatarTaunting ? 0 : pBgHP, pHealth, effectiveIncomingThreat, effectiveSelfDefenseWeight) *
    selfBgDefenseScale;
  const tauntExposureMultiplier = pHealth <= 6 ? 0.45 : 0.25;
  const lowHpTauntExposure = (pAvatarTaunting && pHealth > 0 && pHealth <= 12 && effectiveIncomingThreat > 0)
    ? -(Math.min(pHealth, effectiveIncomingThreat) * effectiveSelfDefenseWeight * tauntExposureMultiplier)
    : 0;
  const tauntBodyguardBypassPenalty = (pAvatarTaunting && pBgHP > 0 && effectiveIncomingThreat > 0)
    ? -(Math.min(pBgHP, effectiveIncomingThreat) * effectiveSelfDefenseWeight * 0.75)
    : 0;
  const avatarTacticalScore = scoreAvatarTacticalState(
    state,
    playerId,
    opponentId,
    pAvatar,
    oAvatar,
    selfHpWeight,
    oppHpWeight
  );

  details.threatAndDefense =
    -(oThreat * (effectiveSelfDefenseWeight * 0.5)) +
    (pThreat * (oppHpWeight * 0.2)) +
    pCrackBackPressure +
    pUnstoppableLethalBonus +
    selfBodyguardScore +
    lowHpTauntExposure +
    tauntBodyguardBypassPenalty +
    avatarTacticalScore -
    scoreBodyguardDefense(oEffectiveBgHP, oHealth, pThreat, oppHpWeight);

  const useHandOnlyCurve = Boolean(options.sacrificeEval || state.turnPhase === 'SACRIFICE_DECISION');
  const cachedCurves = !useHandOnlyCurve ? state._curveNeedsByPlayer : null;
  const pNeededByTribe = useHandOnlyCurve
    ? getMaxCostsFromHandCosts(pHandCosts)
    : (cachedCurves?.[playerId] || computePlayerCurveNeeds(state, player, playerId));
  const oNeededByTribe = useHandOnlyCurve
    ? getMaxCostsFromHandCosts(oHandCosts)
    : (cachedCurves?.[opponentId] || computePlayerCurveNeeds(state, opponent, opponentId));

  details.resourceAdvantage =
    (scoreResources(pNeededByTribe, pMaxResByTribe) - scoreResources(oNeededByTribe, oMaxResByTribe)) *
    (profile.resourceWeight || 0);

  let totalScore = 0;
  for (const [key, value] of Object.entries(details)) {
    if (typeof value === 'number') {
      if (Number.isNaN(value)) {
        console.error(`[MinimaxAI] NaN detected in heuristic component: ${key}`);
      } else {
        totalScore += value;
      }
    }
  }

  return { total: totalScore, details };
}

/**
 * Pass-through compatibility wrapper now that `pUnstoppableLethalBonus` is
 * evaluated directly inside `evaluateStateWithProfile` across both MAX and MIN.
 */
export function evaluateCrackBackScore(minState, rawScore, playerId, opponentId) {
  return rawScore;
}

/**
 * Retained as a fast O(1) no-op for caller compatibility now that `FULL_FACE`
 * move ordering is driven statically by `orderActionsForPop` and rollout
 * prefix/outcome scoring uses unified `evaluateStateWithProfile` scores.
 */
export function captureMinRolloutPreSnapshot(state, playerId, opponentId, rolloutType) {
  return null;
}

/**
 * Returns `rawScore` directly so MIN rollouts (`FULL_FACE` and `FULL_CONTROL`)
 * evaluate outcomes in the exact same `evaluateStateWithProfile` currency as MAX,
 * avoiding double-counted synthetic penalties and positive `MIN_DRIFT` overshoots.
 */
export function evaluateMinRolloutScore(
  state,
  previousStateOrSnap,
  rawScore,
  playerId,
  opponentId,
  profile,
  rolloutType
) {
  return rawScore;
}