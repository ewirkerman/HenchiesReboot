import {
  getOwnerId,
  hasEngineFlag,
  resolveTargetById
} from '../../engine/index.js';
import { getActionEntityId } from '../base.js';
import {
  getAvatarInfo,
  forEachBoardUnit,
  getCardCostByTribe,
  getUnitReadiness
} from './state_utils.js';
import { COMBAT_TRIGGER_REGEX } from './heuristic_profiles.js';
import {
  isBriefSummon,
  isCardPlayAction,
  scoreActionPriority,
  scoreAbilityEffects,
  getAttackTriggerStrengthBonus
} from './ability_heuristics.js';
import {
  computeUnblockedNextTurnDamage,
  getFairHiddenThreat,
  canUnitAttack,
  isSacrificeUnit,
  scoreNonPlayAbilities
} from './board_heuristics.js';

// ============================================================================
// Static MVV-LVA & Priority Move Ordering (Zero-Clone Heuristic for MAX & MIN)
// ============================================================================

export function hasCombatTrigger(entity) {
  if (!Array.isArray(entity?.abilities)) return false;
  return entity.abilities.some(
    (ab) =>
      typeof ab === 'object' &&
      ab.abilityId !== 'native_attack' &&
      ab.abilityId !== 'native_play' &&
      typeof ab.trigger === 'string' &&
      COMBAT_TRIGGER_REGEX.test(ab.trigger)
  );
}

export function getCombatSpeed(state, entity) {
  let speed = 0;
  if (hasEngineFlag(state, entity, 'STRIKE_FAST')) speed += 1;
  if (hasEngineFlag(state, entity, 'STRIKE_SLOW')) speed -= 1;
  return Math.max(-1, Math.min(1, speed));
}

export function estimateUnitStaticValue(unit, state = null) {
  if (!unit) return 0;
  const atkBonus = canUnitAttack(unit) ? getAttackTriggerStrengthBonus(unit, false) : 0;
  const str = (unit.strength || 0) + atkBonus + (unit.power || 0);
  const hp = (unit.health || 0) + ((unit.armor || 0) * 0.6);
  const abilScore = scoreNonPlayAbilities(unit, null, state) * 1.25;
  const basePresence = isSacrificeUnit(unit) ? 1.0 : 3.0;
  return (str * 2.0) + (hp * 1.2) + abilScore + basePresence;
}

export function computeBoardLethalContext(state, actorId, defenderId) {
  const { avatar: defAvatarLive, isTaunting: defTaunting } = getAvatarInfo(state, defenderId);
  const defPlayer = state?.players?.[defenderId];
  const defAvatar = defAvatarLive || (!defPlayer?.setupComplete ? defPlayer?.unplayedAvatar : null);
  const defAvatarId = defAvatar ? (defAvatar.instanceId || defAvatar.id) : null;
  const defAvatarHp = defAvatar?.health || 0;
  const { avatar: actorAvatarLive } = getAvatarInfo(state, actorId);
  const actorPlayer = state?.players?.[actorId];
  const actorAvatar = actorAvatarLive || (!actorPlayer?.setupComplete ? actorPlayer?.unplayedAvatar : null);
  const actorAvatarHp = actorAvatar?.health || 0;
  const incomingAvatarDamage =
    computeUnblockedNextTurnDamage(state, defenderId, actorId).unblockedDamage +
    getFairHiddenThreat(state, defPlayer);

  let defBodyguardHp = 0;
  const defender = state?.players?.[defenderId];
  if (!defTaunting && Array.isArray(defender?.lines?.bodyguard)) {
    for (const u of defender.lines.bodyguard) {
      if (u && u.type !== 'avatar') defBodyguardHp += (u.health || 0);
    }
  }

  let actorReadyDamage = 0;
  let actorReadyAvatarDamage = 0;
  let actorReadyTimidDamage = 0;
  const actor = state?.players?.[actorId];
  if (actor) {
    forEachBoardUnit(actor, (unit) => {
      if (hasEngineFlag(state, unit, 'BLOCK_ATTACK') || !canUnitAttack(unit)) return;
      if (getUnitReadiness(unit) < 1) return;
      const str = (unit.strength || 0) + getAttackTriggerStrengthBonus(unit, false);
      if (str <= 0) return;
      actorReadyDamage += str;
      if (hasEngineFlag(state, unit, 'BLOCK_TARGET_AVATAR') || hasEngineFlag(state, unit, 'BLOCK_AVATAR_TARGET')) {
        actorReadyTimidDamage += str;
      } else {
        actorReadyAvatarDamage += str;
      }
    });
  }

  // Check whether total playable hand cost exceeds current available resources
  // so burst resource generators (e.g. Fission) are prioritized when they unlock plays.
  let actorNeedsExtraResources = false;
  if (actor?.hand?.length > 0 && actor.resources) {
    const handTotals = {};
    for (let i = 0; i < actor.hand.length; i++) {
      const cardCosts = getCardCostByTribe(state, actor, actor.hand[i]);
      for (const tribe in cardCosts) {
        handTotals[tribe] = (handTotals[tribe] || 0) + cardCosts[tribe];
      }
    }
    for (const tribe in handTotals) {
      const curr = actor.resources[tribe]?.current || 0;
      if (handTotals[tribe] > curr) {
        actorNeedsExtraResources = true;
        break;
      }
    }
  }

  const remainingBodyguardHp = Math.max(0, defBodyguardHp - actorReadyTimidDamage);
  const lethalInSight = defAvatarHp > 0 && actorReadyAvatarDamage >= (defAvatarHp + remainingBodyguardHp);
  return {
    defAvatarId,
    defAvatarHp,
    defTaunting,
    lethalInSight,
    actorReadyDamage,
    actorAvatarHp,
    incomingAvatarDamage,
    actorNeedsExtraResources
  };
}

export function isBlockerAction(state, opt, resolveEntity = null) {
  const act = opt?.action;
  if (!act || act.type !== 'ENTITY_ACTION') return false;

  const label = `${act.abilityName || ''} ${act.abilityId || ''}`.toLowerCase();
  if (/(^|[^a-z])blocker([^a-z]|$)/.test(label)) return true;

  const entityId = getActionEntityId(act);
  const entity = resolveEntity ? resolveEntity(entityId) : resolveTargetById(state, entityId);
  return Boolean(entity?.abilities?.some((ability) => {
    if (act.abilityInstanceId &&
      ability.instanceId &&
      ability.instanceId !== act.abilityInstanceId) {
      return false;
    }
    if (act.abilityId &&
      String(ability.abilityId || '').toLowerCase() !== String(act.abilityId).toLowerCase()) {
      return false;
    }
    return String(ability.name || '').toLowerCase() === 'blocker' ||
      String(ability.abilityId || '').toLowerCase() === 'blocker';
  }));
}

export function scoreBlockerPriority(state, opt, ctx, rolloutType, resolveEntity = null) {
  const avatarHp = Math.max(0, ctx.actorAvatarHp || 0);
  const incomingDamage = Math.max(0, ctx.incomingAvatarDamage || 0);
  const target = opt?.targetId
    ? (resolveEntity ? resolveEntity(opt.targetId) : resolveTargetById(state, opt.targetId))
    : null;
  if (target && isBriefSummon(target, state?.activePlayerId)) {
    return -2000;
  }
  const targetHp = target?.health || 0;
  const targetStrength = (target?.strength || 0) + (target?.power || 0);
  const targetReadiness = getUnitReadiness(target);
  const readinessPenalty = targetReadiness >= 1
    ? 250 + (targetStrength * 180) + (targetHp * 40)
    : 0;

  if (!rolloutType && ctx.lethalInSight) {
    return -800 - readinessPenalty;
  }

  let score = -500;
  if (avatarHp > 0 && avatarHp <= 12) score += 500;
  if (avatarHp > 0 && avatarHp <= 6) score += 1200;
  if (incomingDamage >= 3) score += 250 + Math.min(1500, incomingDamage * 150);
  if (incomingDamage >= avatarHp && avatarHp > 0) score += 3500;
  if (avatarHp > 0 && avatarHp <= 6 && targetHp > 0 && targetHp <= 2) score += 150;
  score -= readinessPenalty;
  if (rolloutType === 'FULL_FACE' && (
    (avatarHp > 0 && avatarHp <= 12) ||
    incomingDamage >= 3
  )) {
    score += 350;
  }
  if (rolloutType === 'FULL_CONTROL') score = Math.min(score, 800);
  if (!rolloutType && avatarHp > 6 && incomingDamage < avatarHp) {
    score = Math.min(score, 320);
  }
  return score;
}

export function scoreActionStatic(state, opt, ctx, rolloutType = null, actorId = null, defenderId = null) {
  const act = opt?.action;
  if (!act) return -1000;

  const resolveEntity = ctx?.resolveEntity || ((id) => (id ? resolveTargetById(state, id) : null));

  if (isBlockerAction(state, opt, resolveEntity)) {
    return scoreBlockerPriority(state, opt, ctx, rolloutType, resolveEntity);
  }

  const target = opt.targetId ? resolveEntity(opt.targetId) : null;
  const targetOwner = target ? (target.ownerId || getOwnerId(state, target)) : null;
  const targetIsAvatar = target?.type === 'avatar' ||
    (ctx.defAvatarId && opt.targetId === ctx.defAvatarId);
  const targetIsProtector = opt.targetLine === 'taunt' ||
    (opt.targetLine === 'bodyguard' && !ctx.defTaunting);
  const isFaceRollout = rolloutType === 'FULL_FACE';
  const isControlRollout = rolloutType === 'FULL_CONTROL';

  const isAttack = act.actionType === 'ATTACK' || act.abilityId === 'native_attack';
  if (!isAttack) {
    const actionPriority = scoreActionPriority(state, opt, actorId, defenderId, resolveEntity);
    const effectEval = scoreAbilityEffects(state, opt, actorId, defenderId, rolloutType, resolveEntity);

    if (rolloutType) {
      if (target) {
        const source = resolveEntity(getActionEntityId(act));
        const sourceValue = estimateUnitStaticValue(source, state);
        if (targetOwner === defenderId) {
          if (targetIsAvatar) {
            return (isFaceRollout ? 1050 : 20) + effectEval.score;
          }
          const targetValue = estimateUnitStaticValue(target, state);
          const protectorBonus = targetIsProtector ? (isFaceRollout ? 450 : 100) : 0;
          return (isFaceRollout ? 200 : 350) +
            (targetValue * (isFaceRollout ? 5 : 10)) -
            (sourceValue * 1.5) +
            protectorBonus +
            effectEval.score;
        }
        if (targetOwner === actorId) {
          return (isControlRollout ? 90 : 40) +
            estimateUnitStaticValue(target, state) +
            (actionPriority * 3) +
            effectEval.score;
        }
        return 40 + (actionPriority * 2) + effectEval.score;
      }

      // Untargeted non-attack abilities during MIN rollouts:
      // score by effect heuristics so damaging moves run ahead of non-damaging utility/toggles
      // and don't hijack the rollout ahead of attacks.
      return (isControlRollout ? 80 : 50) + (actionPriority * 2) + effectEval.score;
    }

    // In MAX expansion, keep card draws, card plays, and high-impact abilities ahead of
    // non-lethal attacks, while demoting low-impact utility abilities (e.g. Taunt/Sculpt)
    // below profitable attacks so they don't crowd out combat in the search tree.
    const isCardPlay = isCardPlayAction(act);
    const isUsefulResourceBurst =
      effectEval.hasFriendlyResourceGain && Boolean(ctx.actorNeedsExtraResources);
    const isHighImpactAbility =
      effectEval.hasFriendlyDraw ||
      effectEval.hasEnemyDamage ||
      isUsefulResourceBurst ||
      effectEval.score > 60;

    if (ctx.lethalInSight && !effectEval.hasEnemyDamage) {
      const baseLethalUtility = isCardPlay ? 420 : (isHighImpactAbility ? 320 : 120);
      return baseLethalUtility + (actionPriority * 5) + (effectEval.score * 0.5);
    }

    if (isCardPlay || effectEval.hasFriendlyDraw || effectEval.hasEnemyDamage || isUsefulResourceBurst) {
      return 1500 +
        (actionPriority * 20) +
        (effectEval.score * 0.5) +
        (act.type === 'PLAY_CARD' && opt.targetId ? 25 : 0);
    }

    if (isHighImpactAbility) {
      return 1150 + (actionPriority * 15) + (effectEval.score * 0.5);
    }

    return 180 + (actionPriority * 4) + (effectEval.score * 0.5);
  }

  const attacker = resolveEntity(getActionEntityId(act));
  const defender = opt.targetId ? resolveEntity(opt.targetId) : null;
  if (!attacker || !defender) return 50;

  const atkBase = attacker.strength !== null && attacker.strength !== undefined ? attacker.strength : 0;
  const atkRaw = atkBase + getAttackTriggerStrengthBonus(attacker, false);
  const defBlockRetaliate = hasEngineFlag(state, defender, 'BLOCK_RETALIATE');
  const defRaw = (!defBlockRetaliate && defender.strength !== null && defender.strength !== undefined)
    ? defender.strength
    : 0;

  const atkDmg = Math.max(0, atkRaw - (defender.armor || 0));
  const defDmg = Math.max(0, defRaw - (attacker.armor || 0));
  const atkHp = attacker.health || 0;
  const defHp = defender.health || 0;
  const atkSpeed = getCombatSpeed(state, attacker);
  const defSpeed = getCombatSpeed(state, defender);
  const atkHasTrigger = hasCombatTrigger(attacker);
  const defHasTrigger = hasCombatTrigger(defender);
  const atkVal = estimateUnitStaticValue(attacker, state);

  const isAvatarTarget = defender.type === 'avatar' || (ctx.defAvatarId && opt.targetId === ctx.defAvatarId);
  if (isAvatarTarget) {
    if (defHp > 0 && atkDmg >= defHp) {
      return 10000 + atkDmg; // Instant lethal
    }
    if (atkDmg <= 0 && !atkHasTrigger) {
      return -250; // Zero-damage no-trigger poke
    }
    if (isControlRollout) {
      return 5 + atkDmg + (atkHasTrigger ? 1 : 0);
    }
    let score = 220 + (atkDmg * 15) + (ctx.lethalInSight ? 2200 : 0) + (atkHasTrigger ? 60 : 0);
    if (isFaceRollout) score += 1300;
    if (atkHp > 0 && defDmg >= atkHp && defSpeed >= atkSpeed) {
      score -= atkVal * 8;
    }
    return score;
  }

  let defDies = atkDmg >= defHp;
  let atkDies = !defBlockRetaliate && defDmg >= atkHp;
  if (atkSpeed > defSpeed && defDies) atkDies = false;
  else if (defSpeed > atkSpeed && atkDies) defDies = false;

  if (atkDmg <= 0 && !atkHasTrigger && !defDies) {
    return -250 - (atkDies ? atkVal * 10 : 0);
  }

  const defVal = estimateUnitStaticValue(defender, state);
  const isProtector = opt.targetLine === 'taunt' ||
    (opt.targetLine === 'bodyguard' && !ctx.defTaunting);
  const protectorBonus = isProtector
    ? (isFaceRollout ? 700 : (ctx.lethalInSight ? 1800 : 50))
    : 0;
  const canFinishThisTurn = atkDmg > 0 && (ctx.actorReadyDamage || 0) >= defHp;
  const isWounded = (defender.maxHealth || 0) > 0 && defHp < defender.maxHealth;

  let score;
  if (defDies && !atkDies) {
    // Free kill: prioritize highest-value victim with lowest-value attacker (MVV-LVA)
    score = 500 + (defVal * 12) - (atkVal * 1.5) + protectorBonus;
  } else if (defDies && atkDies) {
    // Trade: trade-ups rank high, even trades medium, trade-downs lower
    score = 260 + ((defVal - atkVal) * 12) + protectorBonus;
  } else if (!defDies && !atkDies) {
    // Safe chip damage: prefer focus-firing targets killable this turn or already wounded
    score = 70 + (atkDmg * 8) +
      (canFinishThisTurn ? 50 : 0) +
      (isWounded ? 70 : 0) +
      (isProtector ? (ctx.lethalInSight ? 1600 : 45) : 0);
  } else if (canFinishThisTurn) {
    // Multi-hit investment: evaluate amortized trade efficiency across hits needed to kill
    const hitsNeeded = Math.max(2, Math.ceil(defHp / atkDmg));
    const amortizedTrade = (defVal / hitsNeeded) - atkVal;
    score = (isWounded ? 140 : 40) +
      (amortizedTrade * 10) +
      (isProtector ? (ctx.lethalInSight ? 1400 : 120) : 0);
  } else {
    // Suicidal non-lethal chip with insufficient board damage to finish
    score = -120 - (atkVal * 10) + (atkDmg * 5) + (isProtector && ctx.lethalInSight ? 1400 : 0);
  }

  if (atkHasTrigger) score += 55;
  if (defHasTrigger) score -= 25;
  return score;
}

export function getOptionDeterministicTieKey(opt) {
  const act = opt?.action || {};
  return [
    act.type || '',
    act.actionType || '',
    act.abilityId || '',
    act.abilityName || '',
    getActionEntityId(act) || '',
    opt?.targetId || '',
    opt?.targetLine || ''
  ].join('|');
}

/**
 * Statically scores and sorts candidate actions ascending so `Array.pop()` expands
 * lethals, card draws, damaging abilities, card plays, ready-targeted manual abilities,
 * free kills, and trade-ups first. Uses deterministic tie-breaking so sibling MAX branches
 * face consistent opponent rollout ordering.
 */
export function orderActionsForPop(state, options, actorId, defenderId, rolloutType = null) {
  if (!Array.isArray(options)) return options;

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

  if (rolloutType === 'FULL_FACE' || rolloutType === 'FULL_CONTROL') {
    options = options.filter((opt) => !isBlockerAction(state, opt, resolveEntity));
  }
  if (options.length <= 1) return options;
  const ctx = computeBoardLethalContext(state, actorId, defenderId);
  ctx.resolveEntity = resolveEntity;
  const scored = options.map((opt) => ({
    opt,
    score: scoreActionStatic(state, opt, ctx, rolloutType, actorId, defenderId),
    tieKey: getOptionDeterministicTieKey(opt)
  }));
  scored.sort((a, b) => (a.score - b.score) || a.tieKey.localeCompare(b.tieKey));
  return scored.map((s) => s.opt);
}

/**
 * Backwards-compatible alias for MIN ordering.
 */
export function orderMinActionsForPop(state, options, actorId, defenderId) {
  return orderActionsForPop(state, options, actorId, defenderId);
}