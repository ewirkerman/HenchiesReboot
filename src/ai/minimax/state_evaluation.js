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
  getFairHiddenThreat,
  scoreBodyguardDefense,
  scoreResources,
  scoreEquator,
  computeUnblockedNextTurnDamage,
  getBodyguardHP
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
    scoreBoardSide(state, opponent, opponentId, true, boardWeight, oppHpWeight, oHealth, details, collectDetails) +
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

  // Continuous low-HP crack-back pressure shared identically across MAX, oppDepth 0, and oppDepth >= 1
  const { unblockedDamage: pUnblockedNext } = computeUnblockedNextTurnDamage(state, playerId, opponentId);
  const projectedOppHp = oHealth - pUnblockedNext;
  const pCrackBackPressure = (pUnblockedNext > 0 && projectedOppHp <= 6)
    ? pUnblockedNext * (oppHpWeight * 0.35)
    : 0;

  const effectiveSelfDefenseWeight = (pHealth > 0 && pHealth <= 8) ? dangerSelfHpWeight : selfHpWeight;
  const fairHiddenThreat = getFairHiddenThreat(state, opponent);
  const effectiveIncomingThreat = oThreat + fairHiddenThreat;
  const tauntExposureMultiplier = pHealth <= 6 ? 0.45 : 0.25;
  const lowHpTauntExposure = (pAvatarTaunting && pHealth > 0 && pHealth <= 12 && effectiveIncomingThreat > 0)
    ? -(Math.min(pHealth, effectiveIncomingThreat) * effectiveSelfDefenseWeight * tauntExposureMultiplier)
    : 0;
  const tauntBodyguardBypassPenalty = (pAvatarTaunting && pBgHP > 0 && effectiveIncomingThreat > 0)
    ? -(Math.min(pBgHP, effectiveIncomingThreat) * effectiveSelfDefenseWeight * 0.75)
    : 0;

  details.threatAndDefense =
    -(oThreat * (effectiveSelfDefenseWeight * 0.5)) +
    (pThreat * (oppHpWeight * 0.2)) +
    pCrackBackPressure +
    scoreBodyguardDefense(pAvatarTaunting ? 0 : pBgHP, pHealth, effectiveIncomingThreat, effectiveSelfDefenseWeight) +
    lowHpTauntExposure +
    tauntBodyguardBypassPenalty -
    scoreBodyguardDefense(oAvatarTaunting ? 0 : oBgHP, oHealth, pThreat, oppHpWeight);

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
 * Crack-back lethal check for opponent (MIN) states (both `oppDepth === 0` and `oppDepth >= 1`):
 * Flags opponent lines that leave `opponentId` dead to our untap (`unblockedDamage >= oHealth`),
 * applying a lethal-pressure bonus/floor without ever clamping an already-winning `rawScore` down.
 */
export function evaluateCrackBackScore(minState, rawScore, playerId, opponentId) {
  if (rawScore <= -90000 || rawScore >= 90000) return rawScore;

  const { unblockedDamage, defenderHealth: oHealth } = computeUnblockedNextTurnDamage(
    minState,
    playerId,
    opponentId
  );
  if (oHealth <= 0) return 99999;

  if (unblockedDamage >= oHealth) {
    const overkillBonus = Math.min(100, (unblockedDamage - oHealth) * 4);
    const lethalFloor = 400 + overkillBonus + (rawScore * 0.01);
    const boostedScore = rawScore + 120 + overkillBonus;
    return Math.min(80000, Math.max(boostedScore, lethalFloor));
  }

  return rawScore;
}

/**
 * Captures the scalar defender/pressure metrics needed by `evaluateMinRolloutScore`
 * prior to an in-place MIN step mutation, avoiding full state clones per step.
 */
export function captureMinRolloutPreSnapshot(state, playerId, opponentId, rolloutType) {
  if (rolloutType !== 'FULL_FACE') return null;
  const { avatar, isTaunting } = getAvatarInfo(state, playerId);
  return {
    avatarHealth: avatar?.health || 0,
    wasTaunting: isTaunting,
    bodyguardHp: isTaunting ? 0 : getBodyguardHP(state.players?.[playerId]),
    pressure: computeUnblockedNextTurnDamage(state, opponentId, playerId).unblockedDamage
  };
}

export function evaluateMinRolloutScore(state, previousStateOrSnap, rawScore, playerId, opponentId, profile, rolloutType) {
  if (rolloutType !== 'FULL_FACE' || rawScore <= -90000 || rawScore >= 90000) {
    return rawScore;
  }

  let prevAvatarHp;
  let wasTaunting;
  let prevBodyguardHp;
  let previousPressure;

  if (previousStateOrSnap && typeof previousStateOrSnap.avatarHealth === 'number') {
    prevAvatarHp = previousStateOrSnap.avatarHealth;
    wasTaunting = previousStateOrSnap.wasTaunting;
    prevBodyguardHp = previousStateOrSnap.bodyguardHp;
    previousPressure = previousStateOrSnap.pressure;
  } else {
    const { avatar: previousAvatar, isTaunting: prevTaunt } = getAvatarInfo(previousStateOrSnap, playerId);
    prevAvatarHp = previousAvatar?.health || 0;
    wasTaunting = prevTaunt;
    prevBodyguardHp = prevTaunt ? 0 : getBodyguardHP(previousStateOrSnap?.players?.[playerId]);
    previousPressure = computeUnblockedNextTurnDamage(
      previousStateOrSnap,
      opponentId,
      playerId
    ).unblockedDamage;
  }

  const { avatar: avatar, isTaunting } = getAvatarInfo(state, playerId);
  const avatarDamage = Math.max(0, prevAvatarHp - (avatar?.health || 0));
  const currentBodyguardHp = isTaunting ? 0 : getBodyguardHP(state.players?.[playerId]);
  const bodyguardDamage = Math.max(0, prevBodyguardHp - currentBodyguardHp);
  const currentPressure = computeUnblockedNextTurnDamage(
    state,
    opponentId,
    playerId
  ).unblockedDamage;
  const newPressure = Math.max(0, currentPressure - previousPressure);
  const lethalPressure = avatar?.health > 0 && currentPressure >= avatar.health;
  const { selfHpWeight, dangerSelfHpWeight } = getProfileHpWeights(profile);
  const hpWeight = (avatar?.health > 0 && avatar.health <= 8) ? dangerSelfHpWeight : selfHpWeight;

  return rawScore -
    (avatarDamage * hpWeight * 0.5) -
    (bodyguardDamage * hpWeight * 0.25) -
    (Number(wasTaunting && !isTaunting) * hpWeight * 2) -
    (newPressure * hpWeight * 0.35) -
    (Number(lethalPressure) * hpWeight * 10);
}