import {
  getOwnerId,
  hasEngineFlag,
  isAttackAbility,
  resolveResourceKey
} from '../../engine/index.js';
import {
  getAvatarInfo,
  forEachBoardUnit,
  getUnitReadiness,
  avatarHasImprovedTaunt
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
  getSelfDestructPayoffTier,
  isSacrificeUnit,
  isSpentEntryAbility,
  isPureSelfAttackStrengthAbility,
  isAttackGatedAbility,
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

const REACTIVE_EXPOSED_TRIGGER_REGEX =
  /^(?:(?:ON|WOULD|MODIFY)_)?(BE_ATTACKED|BE_HIT|BE_KILLED|BE_TRASHED|BE_UNFIELDED)$/;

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
  const hasPositiveOffense = effectiveStrength > 0;
  const canFight =
    hasPositiveOffense ||
    (unit.strength || 0) > 0 ||
    unit.abilities.some((ab) => typeof ab === 'object' && !isTemporaryAbility(unit, ab) && isAttackAbility(ab));

  let flagScore = 0;
  for (const ab of unit.abilities) {
    if (!ab?.passiveFlags || isTemporaryAbility(unit, ab)) continue;

    for (const flag of ab.passiveFlags) {
      if (flag === 'BLOCK_ACT') {
        if (hasManual) flagScore -= 2.5;
      } else if (flag === 'BLOCK_AVATAR_TARGET' || flag === 'BLOCK_TARGET_AVATAR') {
        if (hasPositiveOffense) {
          const timidPenalty = Math.min(1.5, Math.max(0.5, effectiveStrength * 0.4));
          flagScore -= timidPenalty;
        }
      } else if (BAD_PASSIVE_FLAGS.has(flag)) {
        if (hasPositiveOffense) {
          const combatPenalty = Math.min(1.5, Math.max(0.5, effectiveStrength * 0.5));
          flagScore -= combatPenalty;
        }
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

/**
 * Identifies personal reactive/death triggers (`BE_ATTACKED`, `BE_HIT`, `BE_KILLED`,
 * `BE_TRASHED`, `BE_UNFIELDED`) that matter most when a unit is in an exposed position.
 */
export function isReactiveExposedTrigger(ability) {
  if (!ability || typeof ability !== 'object') return false;
  if ((ability.triggerScope || 'PERSONAL') !== 'PERSONAL') return false;
  const trigger = String(ability.trigger || '').toUpperCase();
  return PERSONAL_BE_ATTACKED_TRIGGERS.has(trigger) || REACTIVE_EXPOSED_TRIGGER_REGEX.test(trigger);
}

/**
 * Summarizes which main battlelines (`front`, `mid`, `back`, `protected`) contain
 * at least one non-avatar, non-temporary-summon unit.
 */
export function getOccupiedBattlelines(player) {
  const lines = player?.lines;
  if (!lines) {
    return { hasFront: false, hasMid: false, hasBack: false, hasProtected: false };
  }

  const hasLiveUnit = (keys) => {
    for (let k = 0; k < keys.length; k++) {
      const units = lines[keys[k]];
      if (
        Array.isArray(units) &&
        units.some((u) => u && u.type !== 'avatar' && !isTemporarySummon(u))
      ) {
        return true;
      }
    }
    return false;
  };

  return {
    hasFront: hasLiveUnit(['front', 'frontline']),
    hasMid: hasLiveUnit(['mid', 'midline']),
    hasBack: hasLiveUnit(['back', 'backline']),
    hasProtected: hasLiveUnit(['protected'])
  };
}

export function hasNonAvatarUnitsInBackLine(player) {
  return getOccupiedBattlelines(player).hasBack;
}

/**
 * Determines whether an exposed unit in `lineName` actually gates attacks against
 * units or the Avatar behind it (`taunt`/`bodyguard` sit at the top of the same
 * battleline hierarchy; `sideline` never blocks).
 */
export function isBlockingOrProtectingLine(lineName, occupiedLines) {
  if (!lineName) return true;
  const line = String(lineName).toLowerCase();
  if (line === 'bodyguard' || line === 'taunt') return true;
  if (line === 'sideline' || line === 'protected') return false;

  const hasFront = Boolean(occupiedLines?.hasFront);
  const hasMid = Boolean(occupiedLines?.hasMid);
  const hasBack = Boolean(occupiedLines?.hasBack);
  const hasProtected = Boolean(occupiedLines?.hasProtected);

  if (line === 'front' || line === 'frontline') {
    return hasMid || hasBack || hasProtected;
  }
  if (line === 'mid' || line === 'midline') {
    return !hasFront && (hasBack || hasProtected);
  }
  if (line === 'back' || line === 'backline') {
    return !hasFront && !hasMid && hasProtected;
  }
  return false;
}

export function isBlockingOrProtectingBackLine(lineName, occupiedOrHasBack) {
  if (occupiedOrHasBack && typeof occupiedOrHasBack === 'object') {
    return isBlockingOrProtectingLine(lineName, occupiedOrHasBack);
  }
  return isBlockingOrProtectingLine(lineName, {
    hasFront: false,
    hasMid: false,
    hasBack: Boolean(occupiedOrHasBack),
    hasProtected: false
  });
}

/**
 * Returns `true` when `lineName` is protected behind an occupied forward battleline
 * (`mid` behind `front`, `back` behind `front`/`mid`, or `protected` behind any
 * occupied forward line). When `front` is occupied, `mid` and `back` are equally protected.
 */
export function isUnitProtectedByBattleline(lineName, occupiedLines) {
  if (!lineName || !occupiedLines) return false;
  const line = String(lineName).toLowerCase();
  if (line === 'mid' || line === 'midline') {
    return Boolean(occupiedLines.hasFront);
  }
  if (line === 'back' || line === 'backline') {
    return Boolean(occupiedLines.hasFront || occupiedLines.hasMid);
  }
  if (line === 'protected') {
    return Boolean(occupiedLines.hasFront || occupiedLines.hasMid || occupiedLines.hasBack);
  }
  return false;
}

/**
 * Decomposes a unit's permanent non-play abilities into independent capability buckets:
 * - `manualScore`: activated `MANUAL`/`ACTIVATE` abilities (gated by `!BLOCK_ACT`, boosted when protected).
 * - `attackGatedPassiveScore`: `ON_ATTACK` / `MODIFY_ATTACK` / `WOULD_ATTACK` bursts (gated by `!BLOCK_ATTACK`).
 * - `proactivePassiveScore`: non-combat/aura triggered passives (boosted when protected).
 * - `reactivePassiveScore`: personal `BE_ATTACKED`/`BE_HIT`/`BE_KILLED`/`BE_TRASHED`/`BE_UNFIELDED` triggers (valued most when exposed).
 * - `harmfulPassiveScore`: self-harm debuffs like `Burning` (always penalized).
 * - `hasTapManual`: whether the unit has a readiness-gated manual ability.
 */
export function analyzeUnitAbilities(unit, state = null) {
  const result = {
    manualScore: 0,
    attackGatedPassiveScore: 0,
    proactivePassiveScore: 0,
    reactivePassiveScore: 0,
    harmfulPassiveScore: 0,
    hasTapManual: false
  };
  if (!unit) return result;

  const seenAbilityIds = new Set();
  const scoreSingleAbility = (ab, hostEntity) => {
    if (
      !ab ||
      typeof ab !== 'object' ||
      isTemporaryAbility(hostEntity, ab) ||
      ab.abilityId === 'native_attack' ||
      ab.abilityId === 'native_play' ||
      isSpentEntryAbility(ab) ||
      isPureSelfAttackStrengthAbility(ab) ||
      hasBadPassiveFlag(ab) ||
      isPureFlagWrapper(ab)
    ) {
      return;
    }

    if (ab.abilityId) seenAbilityIds.add(ab.abilityId);

    const harmfulSelfMag = getHarmfulSelfAbilityMagnitude(ab, state);
    if (harmfulSelfMag > 0) {
      const permX = getPermanentAbilityParamX(hostEntity, ab);
      const durationScale = permX > 0 ? Math.min(3.0, Math.sqrt(permX)) : 1.0;
      result.harmfulPassiveScore -= Math.min(4.5, harmfulSelfMag * 0.9 * durationScale);
      return;
    }

    const isSelfDestruct = hasSelfDestructEffect(ab);
    let baseVal = 2.0;
    let isFodderSelfDestruct = false;
    if (isSelfDestruct) {
      const payoffTier = getSelfDestructPayoffTier(ab);
      if (payoffTier === 'HARD_REMOVAL') {
        baseVal = 2.5;
      } else if (payoffTier === 'ACTIVE_PAYOFF') {
        baseVal = 1.4;
      } else {
        baseVal = 0.35;
        isFodderSelfDestruct = true;
      }
    }

    const permX = getPermanentAbilityParamX(hostEntity, ab);
    const permXBonus = permX > 0 ? Math.min(2.5, Math.sqrt(permX) * 0.8) : 0;
    const val = baseVal + permXBonus;
    const trigger = String(ab.trigger || '').toUpperCase();

    if (trigger === 'MANUAL' || trigger === 'ACTIVATE') {
      result.manualScore += val;
      if (!isFodderSelfDestruct) {
        const cost = ab.cost;
        const isFreeOrNoReadiness = Boolean(
          cost?.freeAction ||
          cost?.requiresNoReadiness ||
          cost?.readinessCost === 'NONE'
        );
        if (!isFreeOrNoReadiness) {
          result.hasTapManual = true;
        }
      }
    } else if (isAttackGatedAbility(ab)) {
      result.attackGatedPassiveScore += val;
    } else if (isReactiveExposedTrigger(ab)) {
      result.reactivePassiveScore += val;
    } else {
      result.proactivePassiveScore += val;
    }
  };

  if (Array.isArray(unit.abilities)) {
    for (let i = 0; i < unit.abilities.length; i++) {
      scoreSingleAbility(unit.abilities[i], unit);
    }
  }

  // Also include `HOST`-scoped abilities living directly on attached equipment
  // (e.g. `Acorn of the Ages`'s `Nutholder`) without double-counting granted abilities.
  if (Array.isArray(unit.attachments)) {
    for (let ai = 0; ai < unit.attachments.length; ai++) {
      const att = unit.attachments[ai];
      if (!Array.isArray(att?.abilities)) continue;
      for (let i = 0; i < att.abilities.length; i++) {
        const ab = att.abilities[i];
        if (!ab || typeof ab !== 'object') continue;
        if (String(ab.triggerScope || '').toUpperCase() !== 'HOST') continue;
        if (ab.abilityId && seenAbilityIds.has(ab.abilityId)) continue;
        scoreSingleAbility(ab, att);
      }
    }
  }

  return result;
}

/**
 * Scores non-play abilities using the decoupled ability breakdown (preserving
 * compatibility with static MVV-LVA callers in `action_ordering.js`).
 */
export function scoreNonPlayAbilities(unit, positionCtx = null, state = null) {
  const analysis = analyzeUnitAbilities(unit, state);
  const canAct = !state || !hasEngineFlag(state, unit, 'BLOCK_ACT');
  const canAttack = !state || (!hasEngineFlag(state, unit, 'BLOCK_ATTACK') && canUnitAttack(unit));
  const manualVal = canAct ? analysis.manualScore : 0;
  const attackGatedVal = canAttack ? analysis.attackGatedPassiveScore : 0;
  const reactiveScale = (positionCtx && !positionCtx.isActiveDeterrentLine) ? 0.35 : 1.0;
  return manualVal +
    attackGatedVal +
    analysis.proactivePassiveScore +
    (analysis.reactivePassiveScore * reactiveScale) +
    analysis.harmfulPassiveScore;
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
    if (hasBadPassiveFlag(ab) || isPureFlagWrapper(ab)) return false;
    if (hasSelfDestructEffect(ab) && getSelfDestructPayoffTier(ab) === 'PURE_FODDER') return false;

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

/**
 * Single-pass O(board) summary of a player's active attackers (`attackerCount`,
 * `totalStrength`, and durability buckets `hpLe1`/`hpLe2`/`hpLe3`) so `scoreBoardSide`
 * can price high-HP blocker retaliation against `1/1` swarms vs. single large attackers.
 */
export function summarizeOpposingAttackers(state, opposingPlayer) {
  const summary = {
    attackerCount: 0,
    totalStrength: 0,
    hpLe1: 0,
    hpLe2: 0,
    hpLe3: 0
  };
  if (!opposingPlayer) return summary;

  forEachBoardUnit(opposingPlayer, (unit) => {
    if (isTemporarySummon(unit)) return;
    if (hasEngineFlag(state, unit, 'BLOCK_ATTACK') || !canUnitAttack(unit)) return;

    const perm = getPermanentUnitStats(unit);
    const atkStr = perm.strength + getAttackTriggerStrengthBonus(unit, true);
    const hasAttackOutput =
      atkStr > 0 ||
      perm.power > 0 ||
      (Array.isArray(unit.abilities) && unit.abilities.some((ab) => isAttackGatedAbility(ab)));
    if (!hasAttackOutput) return;

    summary.attackerCount++;
    summary.totalStrength += Math.max(1, atkStr);
    const durability = perm.health + perm.armor;
    if (durability <= 1) summary.hpLe1++;
    if (durability <= 2) summary.hpLe2++;
    if (durability <= 3) summary.hpLe3++;
  });

  return summary;
}

function countFragileAttackersForRetaliation(opposingAttackers, retaliationStr) {
  if (!opposingAttackers || opposingAttackers.attackerCount === 0 || retaliationStr <= 0) {
    return 0;
  }
  if (retaliationStr === 1) return opposingAttackers.hpLe1;
  if (retaliationStr === 2) return opposingAttackers.hpLe2;
  if (retaliationStr === 3) return opposingAttackers.hpLe3;
  return opposingAttackers.attackerCount;
}

/**
 * Evaluates all permanent non-avatar units on `player`'s side of the board.
 * `targetHpWeight` is the HP weight of the opposing Avatar threatened by `player`'s units
 * (`oppHpWeight` when `isOpponent === false`, `selfHpWeight` when `isOpponent === true`).
 */
export function scoreBoardSide(
  state,
  player,
  ownerId,
  isOpponent,
  boardWeight,
  targetHpWeight,
  avatarHp,
  details,
  collectDetails,
  opposingAttackers = null
) {
  let total = 0;
  const sign = isOpponent ? -1 : 1;
  const mult = (boardWeight || 0) * sign;
  const occupiedLines = getOccupiedBattlelines(player);

  forEachBoardUnit(player, (unit, lineName) => {
    if (isTemporarySummon(unit)) return;

    const permStats = getPermanentUnitStats(unit);
    const line = String(lineName || '').toLowerCase();
    const isSideline = line === 'sideline';
    const isProtected = !isSideline && isUnitProtectedByBattleline(line, occupiedLines);
    const isExposed = !isProtected;
    const isBlocking = isBlockingOrProtectingLine(line, occupiedLines);

    // 1. Independent capability flags
    const hasBlockAttack = hasEngineFlag(state, unit, 'BLOCK_ATTACK');
    const hasBlockAct = hasEngineFlag(state, unit, 'BLOCK_ACT');
    const hasBlockRetaliate = hasEngineFlag(state, unit, 'BLOCK_RETALIATE');
    const hasBlockTargetAvatar =
      hasEngineFlag(state, unit, 'BLOCK_TARGET_AVATAR') ||
      hasEngineFlag(state, unit, 'BLOCK_AVATAR_TARGET');

    const canAttack = !hasBlockAttack && canUnitAttack(unit);
    const canAct = !hasBlockAct;
    const canRetaliate =
      !hasBlockRetaliate &&
      unit.strength !== null &&
      unit.strength !== undefined &&
      permStats.strength > 0;

    // 2. Attacking, Acting, Power, Retaliating & Passives
    const attackTriggerStr = canAttack ? getAttackTriggerStrengthBonus(unit, true) : 0;
    const activeStrength = canAttack ? (permStats.strength + attackTriggerStr) : 0;
    const concentrationBonus = (canAttack && !hasBlockTargetAvatar && activeStrength > 1)
      ? Math.min(9, ((activeStrength - 1) * 0.85) + (Math.max(0, activeStrength - 2) * 0.25))
      : 0;
    const attackScore = activeStrength + concentrationBonus;
    const powerScore = (canAttack || canAct) ? permStats.power : 0;
    const offenseVal = attackScore + powerScore;

    let retaliationScore = 0;
    if (canRetaliate) {
      const durabilityPool = Math.max(1, permStats.health + permStats.armor);
      const isDirectGuard = line === 'bodyguard' || line === 'taunt';
      let durabilityHits = Math.min(3, durabilityPool);

      // Matchup-aware anti-swarm retaliation: a 1/6 blocker facing fragile 1/1 attackers
      // threatens fatal retaliation across up to 6 swings, whereas vs. a 4/4 it only pokes 1-2x.
      if (opposingAttackers && opposingAttackers.attackerCount > 0 && (isDirectGuard || isBlocking)) {
        const avgOppAtk = opposingAttackers.totalStrength / opposingAttackers.attackerCount;
        const swingsToClear = Math.min(6, Math.ceil(durabilityPool / Math.max(1, avgOppAtk)));
        const fragileCount = countFragileAttackersForRetaliation(opposingAttackers, permStats.strength);
        const fragileRatio = fragileCount / opposingAttackers.attackerCount;
        if (fragileCount > 0 && swingsToClear > 1) {
          durabilityHits = Math.max(
            durabilityHits,
            1.5 + Math.min(4.0, (swingsToClear - 1) * (0.30 + (0.50 * fragileRatio)))
          );
        } else {
          durabilityHits = Math.min(durabilityHits, Math.max(1, swingsToClear));
        }
      }

      if (!canAttack) {
        if (!isExposed) {
          retaliationScore = permStats.strength * 0.10;
        } else if (isSideline) {
          retaliationScore = permStats.strength * 0.15;
        } else if (isDirectGuard) {
          retaliationScore = permStats.strength * (0.45 + (0.22 * durabilityHits));
        } else {
          retaliationScore = permStats.strength * (0.35 + (0.16 * durabilityHits));
        }
      } else if (isExposed && !isSideline) {
        if (isDirectGuard) {
          retaliationScore = permStats.strength * (0.20 + (0.24 * durabilityHits));
        } else if (isBlocking) {
          retaliationScore = permStats.strength * (0.10 + (0.16 * durabilityHits));
        } else {
          retaliationScore = permStats.strength * (0.08 + (0.06 * durabilityHits));
        }
      }
    }

    const abilAnalysis = analyzeUnitAbilities(unit, state);
    const actingScore = canAct ? abilAnalysis.manualScore : 0;
    const attackGatedPassiveScore = canAttack ? abilAnalysis.attackGatedPassiveScore : 0;
    const proactivePassiveScore = abilAnalysis.proactivePassiveScore;
    const reactivePassiveScale = (isExposed && !isSideline)
      ? (isBlocking ? 1.15 : 1.0)
      : 0.35;
    const reactivePassiveScore = abilAnalysis.reactivePassiveScore * reactivePassiveScale;
    const harmfulPassiveScore = abilAnalysis.harmfulPassiveScore;
    const passiveFlagScore = scoreUnitPassiveFlags(unit, activeStrength);

    // 3. Attachments: separate friendly gear (stranded if host is pacified) from enemy curse gear
    let friendlyAttachmentCount = 0;
    let hasEnemyAttachment = false;
    if (Array.isArray(unit.attachments) && unit.attachments.length > 0) {
      for (let ai = 0; ai < unit.attachments.length; ai++) {
        const att = unit.attachments[ai];
        if (!att) continue;
        if ((att.ownerId || ownerId) === ownerId) {
          friendlyAttachmentCount++;
        } else {
          hasEnemyAttachment = true;
        }
      }
    }

    const isHostBrickedForGear =
      friendlyAttachmentCount > 0 &&
      hasBlockAttack &&
      (hasBlockAct || abilAnalysis.manualScore === 0) &&
      attackGatedPassiveScore === 0 &&
      proactivePassiveScore === 0;
    const strandedAttachmentPenalty = isHostBrickedForGear
      ? -(0.75 * friendlyAttachmentCount)
      : 0;

    const abilitiesVal =
      actingScore +
      attackGatedPassiveScore +
      proactivePassiveScore +
      reactivePassiveScore +
      harmfulPassiveScore +
      passiveFlagScore +
      strandedAttachmentPenalty;

    // 4. Protected boost for attacking, acting, power, and proactive/attack-gated passives
    const protectedValue =
      attackScore +
      actingScore +
      attackGatedPassiveScore +
      powerScore +
      Math.max(0, proactivePassiveScore);
    const protectedBonus = isProtected
      ? Math.min(2.0, protectedValue * 0.15)
      : 0;

    // 5. Emergent role check & smoothed aliveBonus (no oversized 1->0 cliff on vanilla 1/1s)
    const hasActiveCapability =
      attackScore > 0 ||
      actingScore > 0 ||
      attackGatedPassiveScore > 0 ||
      powerScore > 0 ||
      proactivePassiveScore > 0;
    const hasRole =
      hasActiveCapability ||
      reactivePassiveScore > 0 ||
      retaliationScore > 0 ||
      isBlocking ||
      hasEnemyAttachment;

    const isSacrificeFodder = isSacrificeUnit(unit);
    const isPurePassiveFodder =
      isSacrificeFodder &&
      activeStrength === 0 &&
      (actingScore + attackGatedPassiveScore + proactivePassiveScore + reactivePassiveScore) <= 0.5;

    const healthVal = permStats.health;
    let healthScore = 0;
    let armorScore = 0;
    let aliveBonus = 0;
    let minBodyStats = 0;

    if (hasRole) {
      const exposedDurabilityScale = (isExposed && !isSideline) ? 1.15 : 1.0;
      const healthMultiplier = (isPurePassiveFodder ? 0.65 : 1.25) * exposedDurabilityScale;
      const armorMultiplier = (isPurePassiveFodder ? 0.5 : 0.9) * exposedDurabilityScale;
      healthScore = healthVal * healthMultiplier;
      armorScore = permStats.armor * armorMultiplier;

      aliveBonus = isPurePassiveFodder
        ? 0.25
        : (isSacrificeFodder ? 0.5 : (hasActiveCapability ? 2.2 : 1.65));
      minBodyStats = isSacrificeFodder ? 0.5 : 1.25;
    } else if (isPurePassiveFodder) {
      healthScore = healthVal * 0.40;
      armorScore = permStats.armor * 0.30;
      aliveBonus = 0.15;
      minBodyStats = 0.35;
    } else {
      // Non-sacrifice units pacified to 0 offense/manuals retain their 1x body durability
      // and pacified alive presence (can still use Blocker, hold buffs, or be sacrificed),
      // avoiding an exaggerated body-kill bonus on vanilla 1/1s.
      healthScore = healthVal * 1.25;
      armorScore = permStats.armor * 0.90;
      aliveBonus = isSacrificeFodder ? 0.5 : 1.55;
      minBodyStats = isSacrificeFodder ? 0.5 : 1.25;
    }

    // 6. Readiness gated strictly on attacking or acting, signed symmetrically per side:
    //    - Ready ally (+0.5) / ready enemy (-0.5)
    //    - Tapped ally (-1.0) / tapped enemy (+1.0)
    //    - Stunned ally (< -1.0) / stunned enemy (> +1.0)
    const readiness = getUnitReadiness(unit);
    let rawKpMod = 0;
    if ((canAttack && (activeStrength > 0 || attackGatedPassiveScore > 0)) || (canAct && abilAnalysis.hasTapManual)) {
      if (readiness > 0) {
        rawKpMod = 0.5;
      } else if (readiness === 0) {
        rawKpMod = -1.0;
      } else {
        const stunTurns = Math.min(3, -readiness);
        const hpWeight = Math.max(0, targetHpWeight || 0);
        const rawOffensePenalty = activeStrength > 0
          ? activeStrength * Math.min((boardWeight || 0) * 0.05, hpWeight * 0.15)
          : 0;
        let perTurnStunCost = 0.5 + rawOffensePenalty;
        if (activeStrength > 0 && hpWeight > 0) {
          const maxSafeStunCost = Math.max(0.25, (activeStrength * hpWeight * 0.35) - 1.5);
          perTurnStunCost = Math.min(perTurnStunCost, maxSafeStunCost);
        }
        rawKpMod = -1.0 - (stunTurns * perTurnStunCost);
      }
    }
    const kpMod = rawKpMod * sign;

    let positionPenalty = 0;
    if (!isOpponent && (line === 'bodyguard' || line === 'taunt')) {
      const isIdlePacifiedBody = hasBlockAttack && !abilAnalysis.hasTapManual;
      const isFragileEngine =
        !isIdlePacifiedBody &&
        activeStrength <= 2 &&
        permStats.health <= 3 &&
        hasInnateBacklineEngine(unit, state);
      if (isFragileEngine) {
        if (avatarHp > 10) positionPenalty = -3;
        else if (avatarHp > 6) positionPenalty = -1.5;
      }
    }

    const rawBodyStats =
      offenseVal +
      retaliationScore +
      abilitiesVal +
      healthScore +
      armorScore +
      aliveBonus;
    const baseBodyStats = Math.max(minBodyStats, rawBodyStats);
    const positionMod = positionPenalty + protectedBonus;
    const stats = baseBodyStats + positionMod;

    let finalScore = (stats * mult) + kpMod;
    if (!isOpponent && mult > 0 && hasRole) {
      const minAllyFloor = isSacrificeFodder ? (boardWeight || 1.0) * 0.4 : (boardWeight || 1.0);
      finalScore = Math.max(minAllyFloor, finalScore);
    } else if (isOpponent && mult < 0 && hasRole) {
      const minEnemyFloor = isSacrificeFodder ? (boardWeight || 1.0) * 0.4 : (boardWeight || 1.0);
      finalScore = Math.min(-minEnemyFloor, finalScore);
    } else if (abilAnalysis.harmfulPassiveScore === 0) {
      // Never let a live unit without self-harm debuffs evaluate worse than dead for its owner.
      if (!isOpponent && mult > 0) finalScore = Math.max(0.25 * (boardWeight || 1.0), finalScore);
      else if (isOpponent && mult < 0) finalScore = Math.min(-0.25 * (boardWeight || 1.0), finalScore);
    }

    if (collectDetails) {
      const uKey = unit.instanceId || unit.id;
      details.unitScores[uKey] = finalScore;
      details.unitLabels[uKey] = `${isOpponent ? 'Enemy' : 'Ally'} ${unit.name} (S:${activeStrength}|P:${powerScore}|H:${healthVal}|A:${permStats.armor}|R:${readiness})`;
      details.unitBreakdown[uKey] = {
        Offense: offenseVal * mult,
        Retaliation: retaliationScore * mult,
        Abilities: abilitiesVal * mult,
        Health: healthScore * mult,
        Armor: armorScore * mult,
        Readiness: kpMod,
        Position: positionMod * mult,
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

/**
 * Handover-continuous attack threat that `ownerId` can swing on `ownerId`'s
 * current/upcoming turn:
 * - Before `ownerId`'s turn starts (`state.activePlayerId !== ownerId`): units receive
 *   `+1` readiness at turn start, so `readiness >= 0` will be ready to attack while
 *   stunned `readiness <= -1` units wake at `R0` and cannot attack.
 * - During `ownerId`'s turn (`state.activePlayerId === ownerId`, e.g. `oppState` and
 *   MIN rollouts): `+1` refresh has already run, so `readiness >= 1 || unit.attackedThisTurn`
 *   matches the exact same pre-handover attacker set without dropping mid-rollout after swings.
 */
export function getIncomingTurnThreat(state, player, ownerId) {
  let threat = 0;
  const isOwnersTurn = Boolean(ownerId && state?.activePlayerId === ownerId);
  forEachBoardUnit(player, (unit) => {
    if (isTemporarySummon(unit)) return;
    if (!hasEngineFlag(state, unit, 'BLOCK_ATTACK') && canUnitAttack(unit)) {
      const readiness = getUnitReadiness(unit);
      const canSwingThisCycle = isOwnersTurn
        ? (readiness >= 1 || Boolean(unit.attackedThisTurn))
        : (readiness >= 0);
      if (canSwingThisCycle) {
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

/**
 * Sums currently ready (`readiness >= 1`) attack threat on `player`'s board so
 * temporary enemy `Blocker` bodyguards expiring at end of turn only block attacks
 * that can still be declared before passing.
 */
export function getReadyThreat(state, player) {
  let threat = 0;
  forEachBoardUnit(player, (unit) => {
    if (isTemporarySummon(unit)) return;
    if (!hasEngineFlag(state, unit, 'BLOCK_ATTACK') && canUnitAttack(unit)) {
      if (getUnitReadiness(unit) >= 1) {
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

/**
 * Returns true when `unit` is only in `bodyguard` via a temporary `activeEffects`
 * `line = 'bodyguard'` modifier expiring when `endingPlayerId` ends their turn
 * (as opposed to innate bodyguards like `Knuckles` or `Timber Wolf`).
 */
export function hasExpiringBodyguardEffect(unit, endingPlayerId) {
  if (!unit || !endingPlayerId) return false;
  if (String(unit.defaultLine || '').toLowerCase() === 'bodyguard') return false;
  if (!Array.isArray(unit.activeEffects) || unit.activeEffects.length === 0) return false;

  return unit.activeEffects.some(
    (ef) =>
      ef &&
      ef.stat === 'line' &&
      String(ef.amount || '').toLowerCase() === 'bodyguard' &&
      ef.expiresAt === endingPlayerId
  );
}

export function getBodyguardHP(player, endingPlayerId = null, options = {}) {
  const bodyguards = player?.lines?.bodyguard;
  if (!Array.isArray(bodyguards)) return 0;
  const excludeExpiring = Boolean(options?.excludeExpiring && endingPlayerId);

  let hp = 0;
  for (const unit of bodyguards) {
    if (unit.type !== 'avatar' && !isBriefSummon(unit, endingPlayerId)) {
      if (excludeExpiring && hasExpiringBodyguardEffect(unit, endingPlayerId)) {
        continue;
      }
      hp += getPermanentUnitStats(unit).health;
    }
  }
  return hp;
}

const POTENTIAL_BLOCKER_LINES = [
  'front',
  'frontline',
  'mid',
  'midline',
  'back',
  'backline'
];

/**
 * Checks whether an Avatar has a manual `Blocker` ability (`SET_STAT` `line = 'bodyguard'`
 * or ability name/ID `'blocker'`).
 */
function avatarHasBlockerAbility(avatar) {
  if (!Array.isArray(avatar?.abilities)) return false;
  for (let i = 0; i < avatar.abilities.length; i++) {
    const ab = avatar.abilities[i];
    if (!ab || typeof ab !== 'object') continue;
    const idOrName = `${ab.abilityId || ''} ${ab.name || ''}`.toLowerCase();
    if (/(^|[^a-z])blocker([^a-z]|$)/.test(idOrName)) return true;

    const trigger = String(ab.trigger || '').toUpperCase();
    if (trigger !== 'MANUAL' && trigger !== 'ACTIVATE') continue;
    if (
      Array.isArray(ab.effects) &&
      ab.effects.some(
        (group) =>
          Array.isArray(group?.payloads) &&
          group.payloads.some(
            (p) =>
              p?.type === 'SET_STAT' &&
              p?.stat === 'line' &&
              String(p?.amount || '').toLowerCase() === 'bodyguard'
          )
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Sums permanent HP of non-avatar, non-brief units in `front`/`mid`/`back` that
 * will have `readiness >= 0` on `playerId`'s turn and can move into `bodyguard`
 * via `Blocker`. Accounts for `playerId`'s start-of-turn `+1` readiness refresh
 * and expiring Avatar Taunts when evaluated during the opposing player's turn.
 */
export function getPotentialBlockerHP(state, player, playerId, endingPlayerId = null) {
  if (!state || !player?.lines || !playerId) return 0;

  const isDefendersTurn = state.activePlayerId === playerId;
  const { avatar: defAvatarLive, isTaunting: defAvatarTaunting } = getAvatarInfo(state, playerId);
  const defAvatar = defAvatarLive || (!player.setupComplete ? player.unplayedAvatar : null);

  if (defAvatarTaunting) {
    const tauntExpiresOnPass =
      !isDefendersTurn &&
      Boolean(state.activePlayerId) &&
      Array.isArray(defAvatar?.activeEffects) &&
      defAvatar.activeEffects.some(
        (ef) =>
          ef &&
          ef.stat === 'line' &&
          String(ef.amount || '').toLowerCase() === 'taunt' &&
          ef.expiresAt === state.activePlayerId
      );
    if (!tauntExpiresOnPass) return 0;
  }

  if (!defAvatar || hasEngineFlag(state, defAvatar, 'BLOCK_ACT') || !avatarHasBlockerAbility(defAvatar)) {
    return 0;
  }

  let hp = 0;
  for (let li = 0; li < POTENTIAL_BLOCKER_LINES.length; li++) {
    const units = player.lines[POTENTIAL_BLOCKER_LINES[li]];
    if (!Array.isArray(units) || units.length === 0) continue;
    for (let i = 0; i < units.length; i++) {
      const unit = units[i];
      if (!unit || unit.type === 'avatar') continue;
      if (isBriefSummon(unit, endingPlayerId)) continue;
      const readinessOnDefTurn = isDefendersTurn
        ? getUnitReadiness(unit)
        : (getUnitReadiness(unit) + 1);
      if (readinessOnDefTurn < 0) continue;
      hp += getPermanentUnitStats(unit).health;
    }
  }

  // Include units currently in `bodyguard` via an expiring `Blocker` effect that
  // will sweep back to `front`/`mid`/`back` and untap to `R >= 0` on `playerId`'s turn.
  if (!isDefendersTurn && state.activePlayerId && Array.isArray(player.lines.bodyguard)) {
    const bgUnits = player.lines.bodyguard;
    for (let i = 0; i < bgUnits.length; i++) {
      const unit = bgUnits[i];
      if (!unit || unit.type === 'avatar') continue;
      if (isBriefSummon(unit, endingPlayerId)) continue;
      if (!hasExpiringBodyguardEffect(unit, state.activePlayerId)) continue;
      if ((getUnitReadiness(unit) + 1) < 0) continue;
      hp += getPermanentUnitStats(unit).health;
    }
  }

  return hp;
}

/**
 * Computes how much unblocked avatar damage `attackerPlayerId`'s surviving board
 * threatens when its units untap (`readiness + 1 >= 1`), accounting for `IGNORE_BATTLELINES`
 * and defender bodyguards unless the defender's Avatar remains taunting on their turn.
 * Excludes defender `Blocker` placements that expire at the end of `attackerPlayerId`'s
 * current turn so `unblockedDamage` and `unstoppableDamage` stay continuous across `PASS`.
 */
export function computeUnblockedNextTurnDamage(state, attackerPlayerId, defenderPlayerId, options = {}) {
  const attacker = state?.players?.[attackerPlayerId];
  const defender = state?.players?.[defenderPlayerId];
  if (!attacker || !defender) {
    return { unblockedDamage: 0, unstoppableDamage: 0, potentialBlockerHp: 0, defenderHealth: 0 };
  }

  const isDefendersTurn = state.activePlayerId === defenderPlayerId;
  const { avatar: defAvatarLive, isTaunting: rawDefTaunting } = getAvatarInfo(state, defenderPlayerId);
  const defAvatar = defAvatarLive || (!defender.setupComplete ? defender.unplayedAvatar : null);
  const tauntExpiresOnPass =
    rawDefTaunting &&
    !isDefendersTurn &&
    Boolean(state.activePlayerId) &&
    Array.isArray(defAvatar?.activeEffects) &&
    defAvatar.activeEffects.some(
      (ef) =>
        ef &&
        ef.stat === 'line' &&
        String(ef.amount || '').toLowerCase() === 'taunt' &&
        ef.expiresAt === state.activePlayerId
    );
  const defAvatarTaunting = rawDefTaunting && !tauntExpiresOnPass;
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

  const excludeExpiringDefBg = state.activePlayerId === attackerPlayerId;
  const defBodyguardHp = defAvatarTaunting
    ? 0
    : getBodyguardHP(defender, state.activePlayerId, { excludeExpiring: excludeExpiringDefBg });
  const unblockedDamage = directDamage + Math.max(0, blockableDamage - defBodyguardHp);
  const potentialBlockerHp = (options.includePotentialBlockers && !defAvatarTaunting)
    ? getPotentialBlockerHP(state, defender, defenderPlayerId, state.activePlayerId)
    : 0;
  const unstoppableDamage = directDamage + Math.max(0, blockableDamage - (defBodyguardHp + potentialBlockerHp));

  return { unblockedDamage, unstoppableDamage, potentialBlockerHp, defenderHealth };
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

function avatarHasReadinessManualAbility(avatar) {
  if (!Array.isArray(avatar?.abilities)) return false;
  for (let i = 0; i < avatar.abilities.length; i++) {
    const ab = avatar.abilities[i];
    if (!ab || typeof ab !== 'object') continue;
    const trigger = String(ab.trigger || '').toUpperCase();
    if (trigger !== 'MANUAL' && trigger !== 'ACTIVATE') continue;
    const cost = ab.cost;
    if (cost?.freeAction || cost?.requiresNoReadiness || cost?.readinessCost === 'NONE') {
      continue;
    }
    return true;
  }
  return false;
}

function scoreSingleAvatarReadiness(avatar, hpWeight) {
  if (!avatar || !avatarHasReadinessManualAbility(avatar)) return 0;
  const readiness = getUnitReadiness(avatar);
  if (readiness >= 1) return 0;
  if (readiness === 0) return -0.75;
  // Multi-turn cooldown (`EXHAUSTS`, e.g. Base `Taunt` dropping readiness to -1)
  // leaves the Avatar unable to taunt or use readiness abilities on its next turn.
  const stunTurns = Math.min(3, -readiness);
  const cappedWeight = Math.min(12, Math.max(0, hpWeight || 0));
  return -0.75 - (stunTurns * (1.75 + (cappedWeight * 0.25)));
}

/**
 * Symmetrically evaluates Avatar tactical readiness (`EXHAUSTS` multi-turn cooldown vs
 * `UNREADIES` 1-turn tap) and `Taunt (Dueled)` handover across turns:
 * - Penalizes exhausting your Avatar to `R-1` via Base `Taunt` (`~4.5–5.0` pts) vs
 *   `Taunt (Dueled)` (`R0`, `-0.75` pts).
 * - Penalizes gifting `Taunt (Dueled)` to the opposing Avatar (`-1.50` pts), maintaining
 *   exact `0.00` horizon continuity across `prepareOpponentTurnState` via `_handedOverDueledAvatarIds`.
 */
export function scoreAvatarTacticalState(
  state,
  playerId,
  opponentId,
  pAvatar,
  oAvatar,
  selfHpWeight,
  oppHpWeight
) {
  const pReadinessScore = scoreSingleAvatarReadiness(pAvatar, selfHpWeight);
  const oReadinessScore = scoreSingleAvatarReadiness(oAvatar, oppHpWeight);

  let dueledScore = 0;
  const handedOverDueled = state?._handedOverDueledAvatarIds;

  if (oAvatar && opponentId) {
    const oAvatarId = oAvatar.instanceId || oAvatar.id;
    const oppHoldsCarryoverDueled = state?.activePlayerId === playerId
      ? avatarHasImprovedTaunt(oAvatar)
      : Boolean(
        state?.activePlayerId === opponentId &&
        oAvatarId &&
        handedOverDueled?.has(oAvatarId) &&
        avatarHasImprovedTaunt(oAvatar)
      );
    if (oppHoldsCarryoverDueled) {
      dueledScore -= 1.5;
    }
  }

  // Symmetrically credit `playerId` if `opponentId` newly gifts `Taunt (Dueled)`
  // to `pAvatar` by firing Base `Taunt` during a MIN rollout.
  if (
    pAvatar &&
    opponentId &&
    state?.activePlayerId === opponentId &&
    avatarHasImprovedTaunt(pAvatar)
  ) {
    dueledScore += 1.5;
  }

  return (pReadinessScore - oReadinessScore) + dueledScore;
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