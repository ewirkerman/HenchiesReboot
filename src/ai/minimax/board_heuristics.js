import {
  getOwnerId,
  hasEngineFlag,
  isAttackAbility,
  resolveResourceKey
} from '../../engine/index.js';
import {
  getAvatarInfo,
  forEachBoardUnit,
  getUnitReadiness
} from './state_utils.js';
import {
  BAD_PASSIVE_FLAGS,
  GOOD_PASSIVE_FLAGS,
  PERSONAL_BE_ATTACKED_TRIGGERS,
  NON_RESOURCE_ABILITY_COST_KEYS
} from './heuristic_profiles.js';
import {
  isTemporaryEffect,
  isTemporaryAbility,
  isTemporarySummon,
  isBriefSummon,
  hasBadPassiveFlag,
  isPureFlagWrapper,
  hasSelfDestructEffect,
  isSacrificeUnit,
  isSpentEntryAbility,
  isPureSelfAttackStrengthAbility,
  getHarmfulSelfAbilityMagnitude,
  isHarmfulAbility,
  getPermanentUnitStats,
  getAttackTriggerStrengthBonus
} from './ability_heuristics.js';

export {
  hasBadPassiveFlag,
  isPureFlagWrapper,
  hasSelfDestructEffect,
  isSacrificeUnit
};

// ============================================================================
// Component Sub-Evaluators & Power Helpers
// ============================================================================

export function scoreHand(handCosts, currentResByTribe, handWeight) {
  if (handCosts.length === 0) return 0;

  let playableCount = 0;
  let unplayableCount = 0;
  const seenIds = new Set();

  for (const { card, costByTribe } of handCosts) {
    let missing = 0;
    for (const [tribe, required] of Object.entries(costByTribe)) {
      const avail = currentResByTribe[tribe] || 0;
      if (required > avail) missing += (required - avail);
    }

    const isDuplicate = seenIds.has(card.id);
    seenIds.add(card.id);

    if (missing === 0) {
      if (!isDuplicate) playableCount++;
      else unplayableCount += 0.5;
    } else {
      unplayableCount++;
    }
  }

  const weight = handWeight || 1;
  let score = 0;

  // Every card in hand contributes > 0 value with diminishing returns so card draw
  // is always rewarded without overpowering strong board plays.
  if (playableCount > 0) score += weight * 1.0;
  if (playableCount > 1) score += weight * 0.5;
  if (playableCount > 2) score += (playableCount - 2) * weight * 0.35;

  const baseUnplayable = Math.min(3, unplayableCount);
  const extraUnplayable = Math.max(0, unplayableCount - 3);
  score += (baseUnplayable * weight * 0.2) + (extraUnplayable * weight * 0.1);

  return score;
}

export function hasManualActivatedAbility(unit) {
  if (!Array.isArray(unit?.abilities)) return false;
  return unit.abilities.some(
    (ab) =>
      typeof ab === 'object' &&
      !isTemporaryAbility(unit, ab) &&
      ab.abilityId !== 'native_attack' &&
      ab.abilityId !== 'native_play' &&
      !hasBadPassiveFlag(ab) &&
      (ab.trigger === 'MANUAL' || ab.trigger === 'ACTIVATE')
  );
}

export function scoreUnitPassiveFlags(unit, effectiveStrength) {
  if (!unit.abilities) return 0;

  const hasManual = hasManualActivatedAbility(unit);
  const canFight =
    effectiveStrength > 0 ||
    (unit.strength || 0) > 0 ||
    unit.abilities.some((ab) => typeof ab === 'object' && !isTemporaryAbility(unit, ab) && isAttackAbility(ab));

  let flagScore = 0;
  for (const ab of unit.abilities) {
    if (!ab?.passiveFlags || isTemporaryAbility(unit, ab)) continue;

    for (const flag of ab.passiveFlags) {
      if (flag === 'BLOCK_ACT') {
        if (hasManual) flagScore -= 2.5;
      } else if (flag === 'BLOCK_AVATAR_TARGET' || flag === 'BLOCK_TARGET_AVATAR') {
        if (canFight) {
          const timidPenalty = Math.min(1.5, Math.max(0.5, effectiveStrength * 0.4));
          flagScore -= timidPenalty;
        }
      } else if (BAD_PASSIVE_FLAGS.has(flag)) {
        const combatPenalty = canFight
          ? Math.min(1.5, Math.max(0.5, effectiveStrength * 0.5))
          : 0.25;
        flagScore -= combatPenalty;
      } else if (GOOD_PASSIVE_FLAGS.has(flag) || flag.startsWith('IGNORE_')) {
        const combatScale = flag === 'STRIKE_FAST' && !canFight ? 0.25 : 1;
        flagScore += 5 * combatScale;
      }
    }
  }
  return flagScore;
}

export function countNonPlayAbilities(unit, state = null) {
  if (!unit.abilities) return 0;
  let count = 0;
  for (const ab of unit.abilities) {
    if (
      !isTemporaryAbility(unit, ab) &&
      ab.abilityId !== 'native_attack' &&
      ab.abilityId !== 'native_play' &&
      !isSpentEntryAbility(ab) &&
      !isHarmfulAbility(ab, state) &&
      !isPureFlagWrapper(ab)
    ) {
      count++;
    }
  }
  return count;
}

/**
 * Recovers an ability's permanent `paramX` level by stripping any temporary
 * `UPDATE_ABILITY_LEVEL` active effects so 1-turn upgrades aren't farmed right before passing.
 */
export function getPermanentAbilityParamX(unit, ability) {
  const rawX = Number(ability?.paramX);
  if (!Number.isFinite(rawX) || rawX <= 0) return 0;

  let tempDelta = 0;
  const effects = unit?.activeEffects;
  if (Array.isArray(effects) && effects.length > 0) {
    for (let i = 0; i < effects.length; i++) {
      const ef = effects[i];
      if (!ef || ef.type !== 'UPDATE_ABILITY_LEVEL' || !isTemporaryEffect(ef)) continue;
      const matchesAbility =
        (ef.abilityInstanceId && ability.instanceId && ef.abilityInstanceId === ability.instanceId) ||
        (ef.abilityId && ability.abilityId && ef.abilityId === ability.abilityId);
      if (!matchesAbility) continue;
      const delta = Number(ef.delta ?? ef.amount ?? 0);
      if (Number.isFinite(delta)) tempDelta += delta;
    }
  }

  return Math.max(0, rawX - tempDelta);
}

export function isPersonalBeAttackedDeterrent(ability) {
  if (!ability || typeof ability !== 'object') return false;
  if ((ability.triggerScope || 'PERSONAL') !== 'PERSONAL') return false;
  return PERSONAL_BE_ATTACKED_TRIGGERS.has(String(ability.trigger || '').toUpperCase());
}

export function hasNonAvatarUnitsInBackLine(player) {
  const lines = player?.lines;
  if (!lines) return false;
  for (const key of ['back', 'backline']) {
    const units = lines[key];
    if (Array.isArray(units) && units.some((u) => u && u.type !== 'avatar' && !isTemporarySummon(u))) {
      return true;
    }
  }
  return false;
}

export function isBlockingOrProtectingBackLine(lineName, hasOccupiedBackLine) {
  if (!lineName) return true;
  if (lineName === 'bodyguard' || lineName === 'taunt') return true;
  if (
    hasOccupiedBackLine &&
    (lineName === 'front' || lineName === 'mid' || lineName === 'frontline' || lineName === 'midline')
  ) {
    return true;
  }
  return false;
}

/**
 * Scores non-play abilities while discounting self-destruct (`Sacrifice`) abilities,
 * skipping spent personal field-entry triggers and pure self-attack strength modifiers
 * (which are accounted for directly in unit offense), penalizing harmful `SELF`
 * debuff abilities (e.g. `Burning`), discounting unpositioned personal `ON_BE_ATTACKED`
 * deterrents, and rewarding permanent `paramX` scaling.
 */
export function scoreNonPlayAbilities(unit, positionCtx = null, state = null) {
  if (!Array.isArray(unit?.abilities)) return 0;
  let score = 0;
  for (let i = 0; i < unit.abilities.length; i++) {
    const ab = unit.abilities[i];
    if (
      !ab ||
      isTemporaryAbility(unit, ab) ||
      ab.abilityId === 'native_attack' ||
      ab.abilityId === 'native_play' ||
      isSpentEntryAbility(ab) ||
      isPureSelfAttackStrengthAbility(ab) ||
      hasBadPassiveFlag(ab) ||
      isPureFlagWrapper(ab)
    ) {
      continue;
    }

    const harmfulSelfMag = getHarmfulSelfAbilityMagnitude(ab, state);
    if (harmfulSelfMag > 0) {
      const permX = getPermanentAbilityParamX(unit, ab);
      const durationScale = permX > 0 ? Math.min(3.0, Math.sqrt(permX)) : 1.0;
      score -= Math.min(4.5, harmfulSelfMag * 0.9 * durationScale);
      continue;
    }

    const baseVal = hasSelfDestructEffect(ab) ? 0.35 : 2.0;
    const permX = getPermanentAbilityParamX(unit, ab);
    const permXBonus = permX > 0 ? Math.min(2.5, Math.sqrt(permX) * 0.8) : 0;
    const deterrentScale = (
      positionCtx &&
      !positionCtx.isActiveDeterrentLine &&
      isPersonalBeAttackedDeterrent(ab)
    )
      ? 0.25
      : 1.0;
    score += (baseVal + permXBonus) * deterrentScale;
  }
  return score;
}

/**
 * Identifies genuine fragile backline value engines (innate activated abilities
 * or recurring turn/global auras) rather than granted buffs, one-shot sacrifices,
 * harmful self-debuffs, or frontline/death triggers.
 */
export function hasInnateBacklineEngine(unit, state = null) {
  if (!Array.isArray(unit?.abilities)) return false;

  return unit.abilities.some((ab) => {
    if (!ab || typeof ab !== 'object') return false;
    if (isTemporaryAbility(unit, ab)) return false;
    if (ab.abilityId === 'native_attack' || ab.abilityId === 'native_play') return false;
    if (ab.origin && ab.origin !== 'innate') return false;
    if (isHarmfulAbility(ab, state) || isPureFlagWrapper(ab) || hasSelfDestructEffect(ab)) return false;

    const trigger = String(ab.trigger || '').toUpperCase();
    if (trigger === 'MANUAL' || trigger === 'ACTIVATE') {
      return !isAttackAbility(ab);
    }
    if (ab.triggerScope === 'GLOBAL' || trigger.includes('TURN_')) {
      return true;
    }
    return false;
  });
}

export function canUnitAttack(unit) {
  if (!unit) return false;
  if (unit.strength !== null && unit.strength !== undefined) return true;
  return Boolean(
    Array.isArray(unit.abilities) &&
    unit.abilities.some((ab) => ab && typeof ab === 'object' && isAttackAbility(ab))
  );
}

export function hasAttackOrTapAbility(unit, activeStrength = 0) {
  if (!unit) return false;
  if (activeStrength > 0) return true;
  if (!Array.isArray(unit.abilities)) return false;

  return unit.abilities.some((ab) => {
    if (!ab || typeof ab !== 'object' || isTemporaryAbility(unit, ab)) return false;
    if (ab.abilityId === 'native_play') return false;
    if (ab.abilityId === 'native_attack') return activeStrength > 0;
    if (hasBadPassiveFlag(ab) || isPureFlagWrapper(ab) || hasSelfDestructEffect(ab)) return false;

    const trigger = String(ab.trigger || '').toUpperCase();
    if (trigger !== 'MANUAL' && trigger !== 'ACTIVATE') return false;
    const cost = ab.cost;
    if (cost?.freeAction || cost?.requiresNoReadiness) return false;
    return !cost?.readinessCost || cost.readinessCost !== 'NONE';
  });
}

export function getEntityPower(state, player, entity) {
  if (entity) {
    return getPermanentUnitStats(entity).power;
  }
  if (typeof player?.power === 'number' && Number.isFinite(player.power)) {
    return Math.max(0, player.power);
  }
  return 0;
}

export function scoreBoardSide(state, player, ownerId, isOpponent, boardWeight, oppHpWeight, avatarHp, details, collectDetails) {
  let total = 0;
  const mult = (boardWeight || 0) * (isOpponent ? -1 : 1);
  const hasOccupiedBackLine = hasNonAvatarUnitsInBackLine(player);

  forEachBoardUnit(player, (unit, lineName) => {
    if (isTemporarySummon(unit)) return;

    const permStats = getPermanentUnitStats(unit);
    const hasBlockAttack = hasEngineFlag(state, unit, 'BLOCK_ATTACK');
    const hasBlockTargetAvatar =
      hasEngineFlag(state, unit, 'BLOCK_TARGET_AVATAR') ||
      hasEngineFlag(state, unit, 'BLOCK_AVATAR_TARGET');
    const unitCanAttack = !hasBlockAttack && canUnitAttack(unit);
    const attackTriggerStr = unitCanAttack ? getAttackTriggerStrengthBonus(unit, true) : 0;
    const activeStrength = unitCanAttack ? (permStats.strength + attackTriggerStr) : 0;
    const canRetaliate =
      !unitCanAttack &&
      unit.strength !== null &&
      unit.strength !== undefined &&
      !hasEngineFlag(state, unit, 'BLOCK_RETALIATE');
    const retaliationStrength = canRetaliate ? permStats.strength * 0.4 : 0;

    const isSacrificeFodder = isSacrificeUnit(unit);
    const readiness = getUnitReadiness(unit);
    const rawPower = permStats.power;
    const rawOffense = activeStrength + rawPower;
    const concentrationBonus = (!hasBlockTargetAvatar && activeStrength > 1)
      ? Math.min(8, ((activeStrength - 1) * 0.6) + (Math.max(0, activeStrength - 2) * 0.2))
      : 0;
    const offenseVal = rawOffense + concentrationBonus + retaliationStrength;

    const nonPlayAbilScore = scoreNonPlayAbilities(
      unit,
      { isActiveDeterrentLine: isBlockingOrProtectingBackLine(lineName, hasOccupiedBackLine) },
      state
    );
    const abilityBonus = nonPlayAbilScore + scoreUnitPassiveFlags(unit, activeStrength);
    const isPurePassiveFodder = isSacrificeFodder && activeStrength === 0 && nonPlayAbilScore <= 0.5;

    let attachmentBonus = 0;
    if (Array.isArray(unit.attachments) && unit.attachments.length > 0) {
      for (let ai = 0; ai < unit.attachments.length; ai++) {
        const att = unit.attachments[ai];
        if (!att || att.type === 'debuff') continue;
        const attOwner = att.ownerId || ownerId;
        if (attOwner === ownerId) attachmentBonus += 0.5;
      }
    }

    let kpMod = 0;
    if (hasAttackOrTapAbility(unit, activeStrength)) {
      if (readiness > 0) {
        kpMod = 0.5;
      } else if (readiness === 0) {
        kpMod = -1.0;
      } else {
        // Keep total readiness + pThreat drop of R1 -> R-1 strictly below realized
        // face damage (`activeStrength * oppHpWeight`) so slow attackers like Jumbo
        // take safe open-board hits while MIN still punishes unsafe tap-outs.
        const stunTurns = Math.min(3, -readiness);
        const stunOffensePenalty = !isOpponent && activeStrength > 0
          ? activeStrength * Math.min((boardWeight || 0) * 0.05, (oppHpWeight || 0) * 0.15)
          : 0;
        kpMod = -1.0 - (stunTurns * (0.5 + stunOffensePenalty));
      }
    }

    let positionPenalty = 0;
    if (!isOpponent && (lineName === 'bodyguard' || lineName === 'taunt')) {
      const isFragileEngine =
        activeStrength <= 2 &&
        permStats.health <= 3 &&
        hasInnateBacklineEngine(unit, state);
      if (isFragileEngine) {
        if (avatarHp > 10) positionPenalty = -3;
        else if (avatarHp > 6) positionPenalty = -1.5;
      }
    }

    const healthVal = permStats.health;
    const healthMultiplier = isPurePassiveFodder ? 0.65 : 1.25;
    const armorBonus = permStats.armor * (isPurePassiveFodder ? 0.5 : 0.9);
    const isZeroOffenseBody = activeStrength === 0 && rawPower === 0;
    const aliveBonus = isPurePassiveFodder
      ? 0.25
      : (isSacrificeFodder ? 0.5 : (isZeroOffenseBody ? 1.0 : 2.5));
    const minBodyStats = isSacrificeFodder ? 0.5 : 1.25;
    const baseBodyStats = Math.max(
      minBodyStats,
      offenseVal + abilityBonus + (healthVal * healthMultiplier) + armorBonus + attachmentBonus + aliveBonus
    );
    const stats = isOpponent
      ? baseBodyStats
      : baseBodyStats + positionPenalty;

    let finalScore = (stats * mult) + kpMod;
    if (!isOpponent && mult > 0) {
      const minAllyFloor = isSacrificeFodder ? (boardWeight || 1.0) * 0.4 : (boardWeight || 1.0);
      finalScore = Math.max(minAllyFloor, finalScore);
    }

    if (collectDetails) {
      const uKey = unit.instanceId || unit.id;
      details.unitScores[uKey] = finalScore;
      details.unitLabels[uKey] = `${isOpponent ? 'Enemy' : 'Ally'} ${unit.name} (S:${activeStrength}|P:${rawPower}|H:${healthVal}|A:${permStats.armor}|R:${readiness})`;
      details.unitBreakdown[uKey] = {
        Offense: offenseVal * mult,
        Abilities: abilityBonus * mult,
        Health: (healthVal * healthMultiplier) * mult,
        Armor: armorBonus * mult,
        Attachments: attachmentBonus * mult,
        Readiness: kpMod,
        Position: positionPenalty * mult,
        AliveBonus: aliveBonus * mult
      };
    }

    total += finalScore;
  });

  return total;
}

export function getActiveThreat(state, player) {
  let threat = 0;
  forEachBoardUnit(player, (unit) => {
    if (isTemporarySummon(unit)) return;
    if (!hasEngineFlag(state, unit, 'BLOCK_ATTACK') && canUnitAttack(unit)) {
      if (getUnitReadiness(unit) >= 0) {
        const permStats = getPermanentUnitStats(unit);
        const atkBonus = getAttackTriggerStrengthBonus(unit, true);
        const atk = permStats.strength + atkBonus + permStats.power;
        const avatarScale = hasEngineFlag(state, unit, 'BLOCK_TARGET_AVATAR') ? 0.4 : 1.0;
        threat += atk * avatarScale;
      }
    }
  });
  return threat;
}

export function getBodyguardHP(player, endingPlayerId = null) {
  const bodyguards = player?.lines?.bodyguard;
  if (!Array.isArray(bodyguards)) return 0;

  let hp = 0;
  for (const unit of bodyguards) {
    if (unit.type !== 'avatar' && !isBriefSummon(unit, endingPlayerId)) {
      hp += getPermanentUnitStats(unit).health;
    }
  }
  return hp;
}

/**
 * Computes how much unblocked avatar damage `attackerPlayerId`'s surviving board
 * threatens when its units untap (`readiness + 1 >= 1`), accounting for `IGNORE_BATTLELINES`
 * and defender bodyguards unless the defender's Avatar is taunting.
 */
export function computeUnblockedNextTurnDamage(state, attackerPlayerId, defenderPlayerId) {
  const attacker = state?.players?.[attackerPlayerId];
  const defender = state?.players?.[defenderPlayerId];
  if (!attacker || !defender) {
    return { unblockedDamage: 0, defenderHealth: 0 };
  }

  const { avatar: defAvatarLive, isTaunting: defAvatarTaunting } = getAvatarInfo(state, defenderPlayerId);
  const defAvatar = defAvatarLive || (!defender.setupComplete ? defender.unplayedAvatar : null);
  const defenderHealth = defAvatar?.health || 0;

  let directDamage = 0;
  let blockableDamage = 0;

  forEachBoardUnit(attacker, (unit) => {
    if (isBriefSummon(unit, state.activePlayerId)) return;
    if (
      hasEngineFlag(state, unit, 'BLOCK_ATTACK') ||
      hasEngineFlag(state, unit, 'BLOCK_TARGET_AVATAR') ||
      !canUnitAttack(unit)
    ) {
      return;
    }

    const nextTurnReadiness = Math.min(1, getUnitReadiness(unit) + 1);
    if (nextTurnReadiness < 1) return;

    const permStats = getPermanentUnitStats(unit);
    const atkBonus = getAttackTriggerStrengthBonus(unit, true);
    const atk = permStats.strength + atkBonus + permStats.power;
    if (atk <= 0) return;

    if (hasEngineFlag(state, unit, 'IGNORE_BATTLELINES')) {
      directDamage += atk;
    } else {
      blockableDamage += atk;
    }
  });

  const defBodyguardHp = defAvatarTaunting ? 0 : getBodyguardHP(defender, state.activePlayerId);
  const unblockedDamage = directDamage + Math.max(0, blockableDamage - defBodyguardHp);
  return { unblockedDamage, defenderHealth };
}

export function scoreBodyguardDefense(bgHp, avatarHp, incomingThreat, hpWeight) {
  if (bgHp <= 0 || incomingThreat <= 0) return 0;
  const weight = hpWeight || 0;
  if (weight <= 0) return 0;

  // When healthy and facing light chip damage, return 0 and let FULL_FACE MIN
  // decide whether spending readiness/bodyguard is actually worthwhile.
  if (avatarHp > 12 && incomingThreat < 4) return 0;

  let blockMultiplier = 0.15 + Math.min(0.15, Math.max(0, incomingThreat - 3) * 0.03);
  if (avatarHp > 0 && avatarHp <= 12) {
    blockMultiplier = Math.max(blockMultiplier, incomingThreat >= 3 ? 0.5 : 0.35);
  }
  if (avatarHp > 0 && avatarHp <= 6) {
    blockMultiplier = Math.max(
      blockMultiplier,
      incomingThreat >= avatarHp ? 1.8 : 1.0
    );
  }

  // Only reward bodyguard HP up to actual incoming threat (no excess over-blocking credit).
  const usefulHp = Math.min(bgHp, incomingThreat);
  return usefulHp * (weight * blockMultiplier);
}

/**
 * In FAIR mode, assumes up to 2.5 points of unseen threat when the opponent holds
 * cards or can draw next turn so low-HP Avatars respect hidden burn/haste lethal.
 * UNFAIR mode returns 0 because MIN simulates the opponent's actual hand and topdeck.
 */
export function getFairHiddenThreat(state, opponent) {
  if (state?._aiUnfair || !opponent) return 0;
  const expectedTurnStartDraws = Math.min(2, opponent.deck?.length || 0);
  const unseenCards = (opponent.hand?.length || 0) + expectedTurnStartDraws;
  return unseenCards > 0 ? Math.min(2.5, unseenCards) : 0;
}

export function scoreResources(neededByTribe, maxResByTribe) {
  let resScore = 0;

  for (const tribe in maxResByTribe) {
    if (!Object.prototype.hasOwnProperty.call(maxResByTribe, tribe)) continue;
    const avail = maxResByTribe[tribe] || 0;
    const needed = neededByTribe[tribe] || 0;

    if (avail <= needed) {
      resScore += avail * 1.5;
    } else {
      resScore += (needed * 1.5) + ((avail - needed) * 0.3);
    }
  }

  for (const tribe in neededByTribe) {
    if (!Object.prototype.hasOwnProperty.call(neededByTribe, tribe)) continue;
    if (Object.prototype.hasOwnProperty.call(maxResByTribe, tribe)) continue;
    // avail is 0 and needed >= 0, so avail <= needed -> +0
  }

  return resScore;
}

// ============================================================================
// Equator Control, Symmetric Usability & Readiness Handover Valuation
// ============================================================================

export function getAbilityResourceCostByTribe(state, player, entity, ability) {
  const costByTribe = {};
  const cost = ability?.cost;
  if (!cost) return costByTribe;

  const sourceTribe = cost.tribe ?? entity?.tribe;
  const tribeKey = resolveResourceKey(state, player, sourceTribe);

  if (typeof cost === 'number') {
    if (cost > 0) {
      const key = (tribeKey !== 'Carnie' && tribeKey !== 'Generic') ? tribeKey : 'Carnie';
      costByTribe[key] = cost;
    }
    return costByTribe;
  }

  for (const [key, val] of Object.entries(cost)) {
    if (typeof val !== 'number' || val <= 0) continue;

    if (key === 'tribeAmount') {
      const targetKey = (tribeKey !== 'Carnie' && tribeKey !== 'Generic') ? tribeKey : 'Carnie';
      costByTribe[targetKey] = (costByTribe[targetKey] || 0) + val;
    } else if (key === 'carnie' || key === 'tent') {
      costByTribe['Carnie'] = (costByTribe['Carnie'] || 0) + val;
    } else if (!NON_RESOURCE_ABILITY_COST_KEYS.has(key)) {
      const explicitTribeKey = resolveResourceKey(state, player, key);
      costByTribe[explicitTribeKey] = (costByTribe[explicitTribeKey] || 0) + val;
    }
  }
  return costByTribe;
}

export function canPlayerAffordCostByTribe(maxResByTribe, costByTribe) {
  for (const [tribe, required] of Object.entries(costByTribe)) {
    if ((maxResByTribe?.[tribe] || 0) < required) return false;
  }
  return true;
}

export function getAffordableEquatorAbilities(state, item, pid, player, maxResByTribe) {
  if (!item || !pid || !player || !Array.isArray(item.abilities)) {
    return { count: 0, hasReadinessGated: false };
  }

  const itemOwner = item.ownerId || getOwnerId(state, item);
  let count = 0;
  let hasReadinessGated = false;

  for (let i = 0; i < item.abilities.length; i++) {
    const ab = item.abilities[i];
    if (!ab || typeof ab !== 'object') continue;
    if (isTemporaryAbility(item, ab)) continue;
    if (ab.abilityId === 'native_play' || ab.abilityId === 'native_attack') continue;
    if (isHarmfulAbility(ab, state) || isPureFlagWrapper(ab)) continue;

    const trigger = String(ab.trigger || '').toUpperCase();
    if (trigger !== 'MANUAL' && trigger !== 'ACTIVATE') continue;

    if ((ab.ownerOnly || ab.activation?.ownerOnly) && itemOwner && itemOwner !== pid) {
      continue;
    }

    // Ignore host-only triggered abilities while unattached on the Equator.
    if (
      Array.isArray(ab.effects) &&
      ab.effects.length > 0 &&
      ab.effects.every((g) => g?.targetMethod === 'HOST')
    ) {
      continue;
    }

    const costByTribe = getAbilityResourceCostByTribe(state, player, item, ab);
    if (!canPlayerAffordCostByTribe(maxResByTribe, costByTribe)) continue;

    count++;
    const abCost = ab.cost;
    const requiresReadiness = !(
      abCost?.freeAction ||
      abCost?.requiresNoReadiness ||
      abCost?.readinessCost === 'NONE'
    );
    if (requiresReadiness) hasReadinessGated = true;
  }

  return { count, hasReadinessGated };
}

/**
 * Evaluates shared Equator items (`Clown Car`, `Zoltar`, dropped `Acorn of the Ages`, etc.)
 * using `profile.equatorWeight`:
 * - Credits Equator items whose manual/re-equip abilities `playerId` can afford.
 * - Subtracts symmetric opponent access when `opponentId` can also afford them.
 * - Penalizes handing the turn over with a symmetrically usable Equator item left at
 *   `readiness >= 1` (`-1.5 * equatorWeight`), preserving continuity across MIN rollouts
 *   via `state._handedOverReadyEquatorIds`.
 */
export function scoreEquator(
  state,
  playerId,
  opponentId,
  player,
  opponent,
  pMaxResByTribe,
  oMaxResByTribe,
  equatorWeight
) {
  if (!equatorWeight || !Array.isArray(state?.equator) || state.equator.length === 0) {
    return 0;
  }

  let total = 0;
  const handedOverIds = state._handedOverReadyEquatorIds;

  for (let i = 0; i < state.equator.length; i++) {
    const item = state.equator[i];
    if (!item || isTemporarySummon(item)) continue;

    const pUsable = getAffordableEquatorAbilities(state, item, playerId, player, pMaxResByTribe);
    const oUsable = getAffordableEquatorAbilities(state, item, opponentId, opponent, oMaxResByTribe);

    if (pUsable.count > 0) total += equatorWeight;
    if (oUsable.count > 0) total -= equatorWeight;

    if (oUsable.count > 0 && oUsable.hasReadinessGated) {
      const itemId = item.instanceId || item.id;
      const handedOverReady = state.activePlayerId === playerId
        ? getUnitReadiness(item) >= 1
        : Boolean(state.activePlayerId === opponentId && itemId && handedOverIds?.has(itemId));

      if (handedOverReady) {
        total -= 1.5 * equatorWeight;
      }
    }
  }

  return total;
}