import {
  LINES,
  getAvatar,
  getOwnerId,
  hasEngineFlag,
  isAttackAbility,
  resolveTargetById
} from '../../engine/index.js';
import { getActionEntityId } from '../base.js';
import {
  getUnitReadiness,
  isAvatarTauntAbility,
  grantsAbilityToEnemyAvatar,
  isImprovedAvatarTauntAbility
} from './state_utils.js';
import {
  BAD_PASSIVE_FLAGS,
  PLAY_ONLY_TRIGGERS,
  ENTRY_ONLY_PERSONAL_TRIGGERS,
  ATTACK_SELF_BUFF_TRIGGERS,
  DEFAULT_PLAY_TRIGGERS,
  SELF_DESTRUCT_PAYLOADS,
  NON_RESOURCE_ABILITY_COST_KEYS,
  DAMAGE_ACTION_TYPES,
  HARD_BAD_ACTION_TYPES,
  SOFT_BAD_ACTION_TYPES,
  GOOD_ACTION_TYPES
} from './heuristic_profiles.js';

// ============================================================================
// Temporary Effect Filtering (Zero Static Value Without Discounting Base Stats)
// ============================================================================

export const TEMPORARY_DURATION_STRINGS = new Set(['BRIEF', 'TEMPORARY', 'ACTION']);

export function isTemporaryEffect(ef) {
  if (!ef || typeof ef !== 'object') return false;
  if (typeof ef.duration === 'string' && TEMPORARY_DURATION_STRINGS.has(ef.duration.toUpperCase())) {
    return true;
  }
  if (
    ef.temporary === true ||
    ef.isTemporary === true ||
    ef.untilEndOfTurn === true ||
    ef.endOfTurn === true ||
    ef.expiresAtEndOfTurn === true
  ) {
    return true;
  }
  if (typeof ef.expiresAt === 'string' && /end_of_turn|eot|turn_end/i.test(ef.expiresAt)) {
    return true;
  }
  if (typeof ef.durationType === 'string' && /end_of_turn|eot|temp|turn/i.test(ef.durationType)) {
    return true;
  }
  const turns = ef.turnsRemaining ?? ef.duration;
  return typeof turns === 'number' && Number.isFinite(turns) && turns >= 0 && turns <= 1;
}

export function isTemporaryAbility(unit, ability) {
  if (!ability || typeof ability !== 'object') return false;
  if (isTemporaryEffect(ability)) return true;

  const lists = [unit?.activeEffects, unit?.statusEffects, unit?.modifiers];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const ef of list) {
      if (!isTemporaryEffect(ef)) continue;
      if (
        (ability.instanceId && ef.grantedAbilityInstanceId === ability.instanceId) ||
        (ability.abilityId &&
          (ef.grantedAbilityId === ability.abilityId ||
            ef.grantedAbility?.abilityId === ability.abilityId)) ||
        (ability.sourceEffectId && ef.id === ability.sourceEffectId)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function isTemporarySummon(unit) {
  const effects = unit?.activeEffects;
  if (!Array.isArray(effects) || effects.length === 0) return false;
  for (let i = 0; i < effects.length; i++) {
    const ef = effects[i];
    if (ef && ef.type === 'SUMMON' && isTemporaryEffect(ef)) return true;
  }
  return false;
}

export function isBriefSummon(unit, activePlayerId = null) {
  const effects = unit?.activeEffects;
  if (!Array.isArray(effects) || effects.length === 0) return false;
  for (let i = 0; i < effects.length; i++) {
    const ef = effects[i];
    if (!ef || ef.type !== 'SUMMON') continue;
    if (typeof ef.duration === 'string' && ef.duration.toUpperCase() === 'BRIEF') return true;
    if (activePlayerId && ef.expiresAt === activePlayerId && isTemporaryEffect(ef)) return true;
  }
  return false;
}

export function getTemporaryStatDeltas(unit) {
  const deltas = { strength: 0, power: 0, health: 0, armor: 0 };
  if (!unit || typeof unit !== 'object') return deltas;

  if (typeof unit.tempStrength === 'number' && Number.isFinite(unit.tempStrength)) {
    deltas.strength += unit.tempStrength;
  }
  if (typeof unit.tempPower === 'number' && Number.isFinite(unit.tempPower)) {
    deltas.power += unit.tempPower;
  }
  if (typeof unit.tempHealth === 'number' && Number.isFinite(unit.tempHealth)) {
    deltas.health += unit.tempHealth;
  }
  if (typeof unit.tempArmor === 'number' && Number.isFinite(unit.tempArmor)) {
    deltas.armor += unit.tempArmor;
  }

  const seen = new Set();
  const addStatDelta = (statKey, amount) => {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount === 0) return;
    const key = String(statKey || '').toLowerCase();
    if (key === 'strength' || key === 'attack' || key === 'str') deltas.strength += amount;
    else if (key === 'power' || key === 'pwr') deltas.power += amount;
    else if (key === 'health' || key === 'hp' || key === 'maxhealth') deltas.health += amount;
    else if (key === 'armor') deltas.armor += amount;
  };

  const lists = [unit.activeEffects, unit.statusEffects, unit.modifiers];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const ef of list) {
      if (!ef || typeof ef !== 'object' || seen.has(ef)) continue;
      seen.add(ef);
      if (!isTemporaryEffect(ef) || ef.applied === false) continue;

      if (typeof ef.stat === 'string') {
        const statDelta =
          ef.delta !== undefined
            ? ef.delta
            : (ef.type === 'SET_STAT' &&
              typeof ef.originalValue === 'number' &&
              typeof ef.amount === 'number'
              ? ef.amount - ef.originalValue
              : (ef.amount ?? ef.value));
        addStatDelta(ef.stat, statDelta);
      }
      for (const modMap of [ef.statMods, ef.mods, ef.deltas]) {
        if (modMap && typeof modMap === 'object') {
          for (const [k, v] of Object.entries(modMap)) {
            addStatDelta(k, v);
          }
        }
      }
      addStatDelta('strength', ef.strengthDelta);
      addStatDelta('power', ef.powerDelta);
      addStatDelta('health', ef.healthDelta);
      addStatDelta('armor', ef.armorDelta);
    }
  }

  return deltas;
}

/**
 * Safely recovers a unit's permanent stats by stripping only known temporary
 * stat deltas while preserving permanent base stats and never making a live
 * unit appear dead or negative.
 */
export function getPermanentUnitStats(unit) {
  const rawStrength = Number(unit?.strength) || 0;
  const rawPower = Math.max(0, Number(unit?.power) || 0);
  const rawHealth = Number(unit?.health) || 0;
  const rawArmor = Math.max(0, Number(unit?.armor) || 0);

  // Fast path: skip temporary-effect Set/array allocations when unit has no temp modifiers
  if (
    !unit ||
    (!unit.tempStrength &&
      !unit.tempPower &&
      !unit.tempHealth &&
      !unit.tempArmor &&
      !unit.activeEffects?.length &&
      !unit.statusEffects?.length &&
      !unit.modifiers?.length)
  ) {
    return {
      strength: Math.max(0, rawStrength),
      power: rawPower,
      health: rawHealth > 0 ? Math.max(1, rawHealth) : 0,
      armor: rawArmor
    };
  }

  const temp = getTemporaryStatDeltas(unit);

  let strength = rawStrength - temp.strength;
  if (temp.strength < 0 && typeof unit?.baseStrength === 'number') {
    strength = Math.min(unit.baseStrength, strength);
  }
  strength = Math.max(0, strength);

  let power = rawPower - temp.power;
  if (temp.power < 0 && typeof unit?.basePower === 'number') {
    power = Math.min(unit.basePower, power);
  }
  power = Math.max(0, power);

  let health = rawHealth - temp.health;
  if (temp.health < 0 && typeof unit?.baseHealth === 'number') {
    health = Math.min(unit.baseHealth, health);
  }
  health = rawHealth > 0 ? Math.max(1, health) : Math.max(0, health);

  let armor = rawArmor - temp.armor;
  if (temp.armor < 0 && typeof unit?.baseArmor === 'number') {
    armor = Math.min(unit.baseArmor, armor);
  }
  armor = Math.max(0, armor);

  return { strength, power, health, armor };
}

// ============================================================================
// Shared Ability & Unit Flag Predicates (Acyclic Base Helpers)
// ============================================================================

export function hasBadPassiveFlag(ability) {
  return (
    Array.isArray(ability?.passiveFlags) &&
    ability.passiveFlags.some((flag) => BAD_PASSIVE_FLAGS.has(flag))
  );
}

export function isPureFlagWrapper(ability) {
  return (
    Array.isArray(ability?.passiveFlags) &&
    ability.passiveFlags.length > 0 &&
    (!Array.isArray(ability.effects) || ability.effects.length === 0)
  );
}

export function hasSelfDestructEffect(ability) {
  if (!ability) return false;
  if (String(ability.name || '').toLowerCase() === 'sacrifice') return true;
  if (!Array.isArray(ability.effects)) return false;

  return ability.effects.some(
    (group) =>
      group?.targetMethod === 'SELF' &&
      Array.isArray(group.payloads) &&
      group.payloads.some((p) => SELF_DESTRUCT_PAYLOADS.has(p?.type))
  );
}

/**
 * Identifies disposable Sacrifice / self-destruct fodder (e.g., Pet Rock, Spark)
 * that generally does not require card draw to replace.
 */
export function isSacrificeUnit(unit) {
  if (!Array.isArray(unit?.abilities)) return false;
  for (let i = 0; i < unit.abilities.length; i++) {
    const ab = unit.abilities[i];
    if (ab && typeof ab === 'object' && !isTemporaryAbility(unit, ab) && hasSelfDestructEffect(ab)) {
      return true;
    }
  }
  return false;
}

// ============================================================================
// Action Ordering Priority (Card Plays & Manual Abilities Before Attacks)
// ============================================================================

export function resolveActionAbility(state, action, resolveEntity = null) {
  if (!action || typeof action !== 'object') return null;
  if (action.ability && typeof action.ability === 'object') return action.ability;

  const sourceId = action.sourceId || action.entityId || action.unitId || action.cardId || getActionEntityId(action);
  if (sourceId) {
    const source = resolveEntity ? resolveEntity(sourceId) : resolveTargetById(state, sourceId);
    if (Array.isArray(source?.abilities)) {
      const found = source.abilities.find(
        (ab) =>
          ab &&
          typeof ab === 'object' &&
          ((action.abilityInstanceId && ab.instanceId === action.abilityInstanceId) ||
            (action.abilityId && ab.abilityId === action.abilityId) ||
            (action.abilityName && ab.name === action.abilityName))
      );
      if (found) return found;
    }
  }

  if (action.abilityId && state?.abilityCatalog) {
    if (Array.isArray(state.abilityCatalog)) {
      return state.abilityCatalog.find((ab) => ab?.abilityId === action.abilityId) || null;
    }
    return state.abilityCatalog[action.abilityId] || null;
  }
  return null;
}

/**
 * Resolves all abilities that will execute for an action: the explicitly invoked
 * ability, or (for `native_play` card plays) any auto-cast default-play abilities
 * on the played card.
 */
export function resolveActionAbilities(state, action, resolveEntity = null) {
  const direct = resolveActionAbility(state, action, resolveEntity);
  if (direct) return [direct];

  if (!isCardPlayAction(action)) return [];
  const sourceId = action.sourceId || action.entityId || action.unitId || action.cardId || getActionEntityId(action);
  const source = sourceId
    ? (resolveEntity ? resolveEntity(sourceId) : resolveTargetById(state, sourceId))
    : null;
  if (!Array.isArray(source?.abilities)) return [];

  return source.abilities.filter(
    (ab) =>
      ab &&
      typeof ab === 'object' &&
      DEFAULT_PLAY_TRIGGERS.has(ab.trigger) &&
      ab.activation?.method !== 'PLAYER_CHOICE'
  );
}

export function resolvePayloadAmount(payload, ability) {
  if (!payload || typeof payload !== 'object') return 0;
  if (payload.amountIsX && ability?.paramX !== undefined && ability?.paramX !== null) {
    const x = Number(ability.paramX);
    return Number.isFinite(x) ? x : 0;
  }
  const raw = Number(payload.amount);
  return Number.isFinite(raw) ? raw : 0;
}

export function lookupCatalogAbility(state, abilityId, target = null) {
  if (!abilityId) return null;
  const needle = String(abilityId).toLowerCase();

  const findInList = (list) => {
    if (!Array.isArray(list)) return null;
    return list.find(
      (ab) =>
        ab &&
        (ab.abilityId === abilityId ||
          ab.instanceId === abilityId ||
          ab.name?.toLowerCase() === needle)
    ) || null;
  };

  const onTarget = findInList(target?.abilities);
  if (onTarget) return onTarget;

  if (state?.abilityCatalog) {
    if (Array.isArray(state.abilityCatalog)) {
      const found = findInList(state.abilityCatalog);
      if (found) return found;
    } else if (state.abilityCatalog[abilityId]) {
      return state.abilityCatalog[abilityId];
    }
  }

  // Fallback scan across live Avatars so `Taunt` / `Taunt (Dueled)` always resolve
  // even in headless worker simulations without `state.abilityCatalog`.
  if (state?.players) {
    for (const pid of Object.keys(state.players)) {
      const av = getAvatar(state, pid) || state.players[pid]?.unplayedAvatar;
      const found = findInList(av?.abilities);
      if (found) return found;
    }
  }

  return null;
}

/**
 * Estimates the intrinsic value of a granted or removed ability on an entity,
 * accounting for harmful `SELF` debuffs, `readinessCost` (`EXHAUSTS` vs `UNREADIES` vs `NONE`),
 * and downsides like Base `Taunt` gifting `Taunt (Dueled)` to `ENEMY_AVATAR`.
 */
export function estimateAbilityIntrinsicValue(ability, state = null, depth = 0) {
  if (!ability || typeof ability !== 'object') return 2.0;
  if (isHarmfulAbility(ability, state, depth)) {
    return -Math.max(2.0, getHarmfulSelfAbilityMagnitude(ability, state, depth));
  }

  let val = 2.0;
  const trigger = String(ability.trigger || '').toUpperCase();
  if (trigger === 'MANUAL' || trigger === 'ACTIVATE') {
    const cost = ability.cost;
    if (cost?.freeAction || cost?.requiresNoReadiness || cost?.readinessCost === 'NONE') {
      val += 0.5;
    } else if (cost?.readinessCost === 'EXHAUSTS') {
      val -= 0.75;
    }
  }

  if (grantsAbilityToEnemyAvatar(ability)) {
    val -= 0.75;
  } else if (isImprovedAvatarTauntAbility(ability)) {
    val += 0.25;
  }

  return Math.max(0.5, val);
}

/**
 * Classifies an option as an Avatar Taunt action (`{ isTaunt, isImproved }`) so
 * `deduplicateOptions` can prune Base `Taunt` whenever `Taunt (Dueled)` is also legal.
 */
export function classifyAvatarTauntOption(state, option, resolveEntity = null) {
  const act = option?.action;
  if (!act || act.type === 'PASS' || isCardPlayAction(act)) {
    return { isTaunt: false, isImproved: false };
  }
  const sourceId = getActionEntityId(act);
  const source = sourceId
    ? (resolveEntity ? resolveEntity(sourceId) : resolveTargetById(state, sourceId))
    : null;
  if (!source || source.type !== 'avatar') {
    return { isTaunt: false, isImproved: false };
  }
  const ability = resolveActionAbility(state, act, resolveEntity);
  if (!ability || !isAvatarTauntAbility(ability)) {
    return { isTaunt: false, isImproved: false };
  }
  return {
    isTaunt: true,
    isImproved: isImprovedAvatarTauntAbility(ability)
  };
}

export function isSpentEntryAbility(ability) {
  if (!ability) return false;
  if (PLAY_ONLY_TRIGGERS.has(ability.trigger)) return true;
  return ability.triggerScope !== 'GLOBAL' && ENTRY_ONLY_PERSONAL_TRIGGERS.has(ability.trigger);
}

/**
 * Extracts unconditional personal `SELF` `+strength` gained when attacking
 * (e.g. `MODIFY_ATTACK` self-buffs) without hardcoding specific ability IDs.
 */
export function getSelfAttackStrengthDelta(ability) {
  if (!ability || typeof ability !== 'object') return 0;
  if ((ability.triggerScope || 'PERSONAL') !== 'PERSONAL') return 0;
  if (!ATTACK_SELF_BUFF_TRIGGERS.has(ability.trigger)) return 0;
  if (ability.activation?.logicTree) return 0;
  if (!Array.isArray(ability.effects) || ability.effects.length === 0) return 0;

  let total = 0;
  for (let gi = 0; gi < ability.effects.length; gi++) {
    const group = ability.effects[gi];
    if (!group || group.targetMethod !== 'SELF' || group.logicTree) continue;
    const payloads = group.payloads;
    if (!Array.isArray(payloads)) continue;
    for (let pi = 0; pi < payloads.length; pi++) {
      const p = payloads[pi];
      if (p && p.type === 'MODIFY_STAT' && p.stat === 'strength' && !p.isCost) {
        const amt = resolvePayloadAmount(p, ability);
        if (amt > 0) total += amt;
      }
    }
  }
  return total;
}

export function isPureSelfAttackStrengthAbility(ability) {
  if (getSelfAttackStrengthDelta(ability) <= 0) return false;
  return ability.effects.every(
    (group) =>
      group?.targetMethod === 'SELF' &&
      !group.logicTree &&
      Array.isArray(group.payloads) &&
      group.payloads.every((p) => p?.type === 'MODIFY_STAT' && p?.stat === 'strength')
  );
}

export function getAttackTriggerStrengthBonus(unit, permanentOnly = false) {
  const abilities = unit?.abilities;
  if (!Array.isArray(abilities) || abilities.length === 0) return 0;
  let bonus = 0;
  for (let i = 0; i < abilities.length; i++) {
    const ab = abilities[i];
    if (!ab || (permanentOnly && isTemporaryAbility(unit, ab))) continue;
    bonus += getSelfAttackStrengthDelta(ab);
  }
  return bonus;
}

export function abilityIncreasesReadiness(state, action, resolveEntity = null) {
  const ability = resolveActionAbility(state, action, resolveEntity);
  const checkPayloads = (payloads) => {
    if (!Array.isArray(payloads)) return false;
    for (const payload of payloads) {
      if (!payload || typeof payload !== 'object') continue;
      if (payload.stat === 'readiness') {
        const amount = resolvePayloadAmount(payload, ability);
        if (payload.type === 'MODIFY_STAT' && amount > 0) return true;
        if (payload.type === 'SET_STAT' && amount >= 1) return true;
      }
      if (payload.nestedGroup?.payloads && checkPayloads(payload.nestedGroup.payloads)) return true;
      if (Array.isArray(payload.elsePayloads) && checkPayloads(payload.elsePayloads)) return true;
    }
    return false;
  };

  if (ability && Array.isArray(ability.effects)) {
    for (const group of ability.effects) {
      if (checkPayloads(group?.payloads)) return true;
    }
  }
  return false;
}

export function abilityDrawsCard(state, option, actorId = null, defenderId = null, resolveEntity = null) {
  const act = option?.action;
  if (!act || act.type === 'PASS') return false;

  const abilities = resolveActionAbilities(state, act, resolveEntity);
  if (abilities.length === 0) return false;

  const target = option?.targetId
    ? (resolveEntity ? resolveEntity(option.targetId) : resolveTargetById(state, option.targetId))
    : null;
  const targetOwner = target ? (target.ownerId || getOwnerId(state, target)) : null;

  const hasFriendlyDrawPayload = (payloads, polarity) => {
    if (!Array.isArray(payloads)) return false;
    for (const payload of payloads) {
      if (!payload || typeof payload !== 'object') continue;
      if (payload.type === 'CONDITIONAL') {
        if (hasFriendlyDrawPayload(payload.nestedGroup?.payloads, polarity)) return true;
        if (hasFriendlyDrawPayload(payload.elsePayloads, polarity)) return true;
        continue;
      }
      const effPolarity = payload.invertRoles ? 'ALLY' : polarity;
      if (payload.type === 'DRAW_CARD' && !payload.isCost && effPolarity !== 'ENEMY') {
        return true;
      }
      if (payload.type === 'SUMMON' && payload.nestedGroup?.payloads) {
        const summonPolarity = String(payload.zoneOwner || '').toUpperCase() === 'ENEMY' ? 'ENEMY' : 'ALLY';
        if (hasFriendlyDrawPayload(payload.nestedGroup.payloads, summonPolarity)) return true;
      }
    }
    return false;
  };

  for (const ability of abilities) {
    if (!Array.isArray(ability?.effects)) continue;
    for (const group of ability.effects) {
      if (!Array.isArray(group?.payloads) || group.payloads.length === 0) continue;
      const { polarity } = inferGroupTargetPolarity(
        group,
        ability,
        target,
        targetOwner,
        actorId,
        defenderId
      );
      if (hasFriendlyDrawPayload(group.payloads, polarity)) return true;
    }
  }
  return false;
}

export function isCardPlayAction(action) {
  if (!action) return false;
  const type = String(action.type || '').toUpperCase();
  const actionType = String(action.actionType || '').toUpperCase();
  return (
    type === 'PLAY_CARD' ||
    type === 'PLAY' ||
    actionType === 'PLAY' ||
    action.abilityId === 'native_play'
  );
}

export function isAttackAction(state, action, resolveEntity = null) {
  if (!action) return false;
  const type = String(action.type || '').toUpperCase();
  const actionType = String(action.actionType || '').toUpperCase();
  if (
    type === 'ATTACK' ||
    actionType === 'ATTACK' ||
    action.abilityId === 'native_attack' ||
    /^attack$/i.test(String(action.abilityName || ''))
  ) {
    return true;
  }
  const ability = resolveActionAbility(state, action, resolveEntity);
  return Boolean(ability && isAttackAbility(ability));
}

/**
 * Infers target polarity ('ENEMY' | 'ALLY' | 'BOTH' | 'UNKNOWN') for an effect group
 * using the exact `targetMethod` and `quickTargeting.alignment` contracts in `targeting.js`
 * and `index.js`.
 */
export function inferGroupTargetPolarity(group, ability, target, targetOwner, actorId, defenderId) {
  const method = group?.targetMethod;

  if (method === 'SELF' || method === 'AVATAR' || method === 'HOST') {
    return { polarity: 'ALLY', isSelf: method === 'SELF' };
  }
  if (method === 'ENEMY_AVATAR') {
    return { polarity: 'ENEMY', isSelf: false };
  }

  if (method === 'SAME_AS_ACTIVATION' || method === 'EVENT_TARGET' || method === 'EVENT_SOURCE') {
    if (target && targetOwner) {
      if (defenderId && targetOwner === defenderId) return { polarity: 'ENEMY', isSelf: false };
      if (actorId && targetOwner === actorId) return { polarity: 'ALLY', isSelf: false };
    }
    const actAlign = ability?.activation?.quickTargeting?.alignment;
    if (Array.isArray(actAlign) && actAlign.length > 0) {
      const hasEnemy = actAlign.includes('ENEMY') || actAlign.includes('ANY');
      const hasFriendly = actAlign.includes('FRIENDLY') || actAlign.includes('ANY');
      if (hasEnemy && hasFriendly) return { polarity: 'BOTH', isSelf: false };
      if (hasEnemy) return { polarity: 'ENEMY', isSelf: false };
      if (hasFriendly) return { polarity: 'ALLY', isSelf: false };
    }
    // Untargeted SAME_AS_ACTIVATION falls back to source in acquireTargets
    return { polarity: 'ALLY', isSelf: true };
  }

  if (typeof method === 'string' && method.startsWith('AUTO_')) {
    const alignments = group?.quickTargeting?.alignment;
    // Per GameEngine.findEntitiesInScope, empty alignment defaults to ['FRIENDLY', 'ENEMY']
    if (!Array.isArray(alignments) || alignments.length === 0) {
      return { polarity: 'BOTH', isSelf: false };
    }
    const hasEnemy = alignments.includes('ENEMY') || alignments.includes('ANY');
    const hasFriendly = alignments.includes('FRIENDLY') || alignments.includes('ANY');
    if (hasEnemy && hasFriendly) return { polarity: 'BOTH', isSelf: false };
    if (hasEnemy) return { polarity: 'ENEMY', isSelf: false };
    if (hasFriendly) return { polarity: 'ALLY', isSelf: false };
  }

  if (target && targetOwner) {
    if (defenderId && targetOwner === defenderId) return { polarity: 'ENEMY', isSelf: false };
    if (actorId && targetOwner === actorId) return { polarity: 'ALLY', isSelf: false };
  }

  return { polarity: 'UNKNOWN', isSelf: false };
}

/**
 * Inspects a non-optional/triggered ability's `SELF` payloads using the shared
 * `classifyPayload` polarity lists (`DAMAGE_ACTION_TYPES`, `HARD_BAD_ACTION_TYPES`,
 * `SOFT_BAD_ACTION_TYPES`, `GOOD_ACTION_TYPES`) to measure net self-harm (e.g. `Burning`).
 * Optional `MANUAL`/`ACTIVATE`/`PLAYER_CHOICE` abilities return `0`.
 */
export function getHarmfulSelfAbilityMagnitude(ability, state = null, depth = 0) {
  if (!ability || typeof ability !== 'object' || depth > 2) return 0;
  if (ability.abilityId === 'native_attack' || ability.abilityId === 'native_play') return 0;

  const trigger = String(ability.trigger || '').toUpperCase();
  if (
    trigger === 'MANUAL' ||
    trigger === 'ACTIVATE' ||
    ability.activation?.method === 'PLAYER_CHOICE'
  ) {
    return 0;
  }

  if (!Array.isArray(ability.effects) || ability.effects.length === 0) return 0;

  let harmfulSelfMag = 0;
  let beneficialMag = 0;

  const inspectPayloads = (payloads, isSelfGroup) => {
    if (!Array.isArray(payloads)) return;
    for (let i = 0; i < payloads.length; i++) {
      const payload = payloads[i];
      if (!payload || typeof payload !== 'object') continue;

      if (payload.type === 'CONDITIONAL') {
        if (payload.nestedGroup?.payloads) inspectPayloads(payload.nestedGroup.payloads, isSelfGroup);
        if (Array.isArray(payload.elsePayloads)) inspectPayloads(payload.elsePayloads, isSelfGroup);
        continue;
      }

      if (payload.isCost) continue;
      const targetsSelf = isSelfGroup || Boolean(payload.invertRoles);
      const cls = classifyPayload(state, payload, ability, null, null, null, depth + 1);
      if (!cls) continue;

      if (targetsSelf) {
        if (cls.kind === 'DAMAGE') harmfulSelfMag += cls.mag;
        else if (cls.kind === 'BAD_HARD') harmfulSelfMag += cls.mag * 2;
        else if (cls.kind === 'BAD_SOFT') harmfulSelfMag += cls.mag;
        else if (cls.kind === 'GOOD') beneficialMag += cls.mag;
      } else if (
        cls.kind === 'DAMAGE' ||
        cls.kind === 'BAD_HARD' ||
        cls.kind === 'BAD_SOFT' ||
        cls.kind === 'GOOD'
      ) {
        beneficialMag += cls.mag;
      }
    }
  };

  for (let gi = 0; gi < ability.effects.length; gi++) {
    const group = ability.effects[gi];
    if (!group || !Array.isArray(group.payloads)) continue;
    const isSelfGroup = group.targetMethod === 'SELF';
    inspectPayloads(group.payloads, isSelfGroup);
  }

  return harmfulSelfMag > beneficialMag ? (harmfulSelfMag - beneficialMag) : 0;
}

export function isHarmfulAbility(ability, state = null, depth = 0) {
  if (!ability || typeof ability !== 'object') return false;
  return hasBadPassiveFlag(ability) || getHarmfulSelfAbilityMagnitude(ability, state, depth) > 0;
}

/**
 * Evaluates what `CLEANSE` actually removes from `target` (`TEMPORARY` and `BRIEF`
 * `activeEffects`, including temporary summons and `Blocker`/`Taunt` line assignments)
 * from the target's perspective:
 * - `BAD_HARD` / `BAD_SOFT`: removing positive buffs, temporary `Blocker`/`Taunt`, or dismissing a summon harms `target`.
 * - `GOOD`: removing debuffs, temporary `sideline`, or harmful granted abilities helps `target`.
 */
export function classifyCleanseTarget(state, target, depth = 0) {
  if (!target) {
    return {
      kind: 'GOOD',
      mag: 1,
      benefitRemoved: 0,
      debuffRemoved: 0,
      isDismissal: false,
      matchingCount: 0
    };
  }

  const effects = target.activeEffects;
  if (!Array.isArray(effects) || effects.length === 0) {
    return {
      kind: 'NOOP',
      mag: 1,
      benefitRemoved: 0,
      debuffRemoved: 0,
      isDismissal: false,
      matchingCount: 0
    };
  }

  let matchingCount = 0;
  let benefitRemoved = 0;
  let debuffRemoved = 0;

  for (let i = 0; i < effects.length; i++) {
    const ef = effects[i];
    if (!ef || (ef.duration !== 'TEMPORARY' && ef.duration !== 'BRIEF')) continue;
    matchingCount++;

    if (ef.type === 'SUMMON') {
      return {
        kind: 'BAD_HARD',
        mag: 3,
        benefitRemoved: 3,
        debuffRemoved: 0,
        isDismissal: true,
        matchingCount
      };
    }

    if (ef.type === 'REBEL' || ef.type === 'DONATE') {
      if (ef.originalOwnerId && target.ownerId && ef.originalOwnerId !== target.ownerId) {
        return {
          kind: 'BAD_HARD',
          mag: 3,
          benefitRemoved: 3,
          debuffRemoved: 0,
          isDismissal: true,
          matchingCount
        };
      }
      continue;
    }

    if (ef.type === 'MODIFY_STAT' || ef.type === 'UPDATE_ABILITY_LEVEL') {
      const delta = Number(ef.delta ?? ef.amount ?? 0);
      if (delta > 0) benefitRemoved += delta;
      else if (delta < 0) debuffRemoved += Math.abs(delta);
    } else if (ef.type === 'SET_STAT') {
      if (ef.stat === 'line') {
        const lineTarget = String(ef.amount || '').toLowerCase();
        // Temporary bodyguard/taunt protects the unit's side, so cleansing it always
        // removes a benefit from `target` (high priority on enemies, harmful on allies).
        if (lineTarget === 'bodyguard' || lineTarget === 'taunt') {
          benefitRemoved += 2.5;
        } else if (lineTarget === 'sideline') {
          debuffRemoved += 2.0;
        }
      } else if (typeof ef.amount === 'number' && typeof ef.originalValue === 'number') {
        if (ef.amount > ef.originalValue) benefitRemoved += (ef.amount - ef.originalValue);
        else if (ef.amount < ef.originalValue) debuffRemoved += (ef.originalValue - ef.amount);
      }
    } else if (ef.type === 'GRANT_ABILITY') {
      const grantedAb =
        ef.grantedAbility ||
        lookupCatalogAbility(state, ef.grantedAbilityId || ef.grantedAbilityInstanceId, target);
      if (grantedAb) {
        const val = estimateAbilityIntrinsicValue(grantedAb, state, depth + 1);
        if (val < 0) debuffRemoved += Math.abs(val);
        else benefitRemoved += val;
      } else {
        benefitRemoved += 2;
      }
    } else if (ef.type === 'REMOVE_ABILITY') {
      const removedAb =
        ef.removedAbility ||
        lookupCatalogAbility(state, ef.grantedAbilityId || ef.removedAbilityId || ef.abilityId, target);
      if (removedAb) {
        const val = estimateAbilityIntrinsicValue(removedAb, state, depth + 1);
        if (val < 0) benefitRemoved += Math.abs(val);
        else debuffRemoved += val;
      } else {
        debuffRemoved += 2;
      }
    } else if (ef.type === 'TRANSFORM') {
      benefitRemoved += 1.5;
    }
  }

  if (matchingCount === 0) {
    return {
      kind: 'NOOP',
      mag: 1,
      benefitRemoved: 0,
      debuffRemoved: 0,
      isDismissal: false,
      matchingCount: 0
    };
  }

  const netHarmToTarget = benefitRemoved - debuffRemoved;
  if (netHarmToTarget > 0) {
    return {
      kind: 'BAD_SOFT',
      mag: Math.max(1, netHarmToTarget),
      benefitRemoved,
      debuffRemoved,
      isDismissal: false,
      matchingCount
    };
  }
  if (netHarmToTarget < 0) {
    return {
      kind: 'GOOD',
      mag: Math.max(1, -netHarmToTarget),
      benefitRemoved,
      debuffRemoved,
      isDismissal: false,
      matchingCount
    };
  }
  return {
    kind: 'NOOP',
    mag: 1,
    benefitRemoved,
    debuffRemoved,
    isDismissal: false,
    matchingCount
  };
}

export function getEntityBoardLine(player, target) {
  if (!player?.lines || !target) return null;
  const targetId = target.instanceId || target.id;
  for (let li = 0; li < LINES.length; li++) {
    const lineName = LINES[li];
    const units = player.lines[lineName];
    if (!Array.isArray(units)) continue;
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      if (u === target || (targetId && (u?.instanceId === targetId || u?.id === targetId))) {
        return lineName;
      }
    }
  }
  return null;
}

export function countNonAvatarUnitsInLines(player, lineKeys) {
  if (!player?.lines) return 0;
  let count = 0;
  for (let k = 0; k < lineKeys.length; k++) {
    const units = player.lines[lineKeys[k]];
    if (!Array.isArray(units)) continue;
    for (let i = 0; i < units.length; i++) {
      if (units[i] && units[i].type !== 'avatar') count++;
    }
  }
  return count;
}

/**
 * Classifies an enemy `SET_STAT(line = 'sideline')` move (e.g. `Sideshow`):
 * - Productive (`BAD_SOFT`) when pulling a **protector** (`taunt`/`bodyguard`, sole `front` unit
 *   shielding `mid`/`back`, or sole `mid` unit with `front` empty shielding `back`) OR pulling a
 *   **protectee** (`mid` while `front` is occupied, or `back` while `front` or `mid` is occupied).
 * - Vacuous (`NOOP`) when the target is already exposed and moving it unblocks nothing.
 */
export function classifyEnemySidelineTarget(state, target, targetOwner) {
  if (!state || !target || !targetOwner) return null;
  const defender = state.players?.[targetOwner];
  if (!defender?.lines) return null;

  const rawLine = getEntityBoardLine(defender, target);
  if (!rawLine) return null;
  const line = String(rawLine).toLowerCase();

  if (line === 'sideline') {
    return { kind: 'NOOP', mag: 1 };
  }
  if (line === 'taunt' || line === 'bodyguard') {
    return { kind: 'BAD_SOFT', mag: 3 };
  }

  const frontCount = countNonAvatarUnitsInLines(defender, ['front', 'frontline']);
  const midCount = countNonAvatarUnitsInLines(defender, ['mid', 'midline']);
  const backCount = countNonAvatarUnitsInLines(defender, ['back', 'backline']);

  if (line === 'front' || line === 'frontline') {
    // Sole front blocker shielding mid or back -> pulling out the protector.
    if (frontCount === 1 && (midCount > 0 || backCount > 0)) {
      return { kind: 'BAD_SOFT', mag: 2.5 };
    }
    return { kind: 'NOOP', mag: 1 };
  }

  if (line === 'mid' || line === 'midline') {
    // Shielded behind front -> pulling out the protectee.
    if (frontCount > 0) {
      return { kind: 'BAD_SOFT', mag: 2.5 };
    }
    // Front is empty and target is the sole mid protector shielding back.
    if (midCount === 1 && backCount > 0) {
      return { kind: 'BAD_SOFT', mag: 2.5 };
    }
    return { kind: 'NOOP', mag: 1 };
  }

  if (line === 'back' || line === 'backline') {
    // Shielded behind front or mid -> pulling out the protectee.
    if (frontCount > 0 || midCount > 0) {
      return { kind: 'BAD_SOFT', mag: 2.5 };
    }
    return { kind: 'NOOP', mag: 1 };
  }

  return null;
}

/**
 * Classifies an individual `ACTION_MANIFEST` payload into DAMAGE, BAD_HARD, BAD_SOFT,
 * GOOD, or NOOP along with a numeric magnitude.
 */
export function classifyPayload(
  state,
  payload,
  ability,
  target,
  targetOwner = null,
  polarity = null,
  depth = 0
) {
  if (!payload || typeof payload !== 'object' || !payload.type) return null;

  const type = payload.type;
  if (type === 'CLEANSE') {
    return classifyCleanseTarget(state, target, depth);
  }
  const amount = resolvePayloadAmount(payload, ability);
  const mag = amount !== 0 ? Math.abs(amount) : 1;

  if (DAMAGE_ACTION_TYPES.has(type)) {
    return { kind: 'DAMAGE', mag };
  }

  if (HARD_BAD_ACTION_TYPES.has(type)) {
    return { kind: 'BAD_HARD', mag };
  }

  if (SOFT_BAD_ACTION_TYPES.has(type)) {
    return { kind: 'BAD_SOFT', mag };
  }

  if (GOOD_ACTION_TYPES.has(type)) {
    return { kind: 'GOOD', mag };
  }

  if (type === 'MODIFY_STAT' || type === 'MODIFY_RESOURCE' || type === 'UPDATE_ABILITY_LEVEL') {
    if (amount > 0) return { kind: 'GOOD', mag };
    if (amount < 0) return { kind: 'BAD_SOFT', mag };
    return null;
  }

  if (type === 'SET_STAT') {
    if (payload.stat === 'line') {
      if (
        String(payload.amount || '').toLowerCase() === 'sideline' &&
        polarity === 'ENEMY' &&
        target
      ) {
        const owner = targetOwner || target.ownerId || getOwnerId(state, target);
        return classifyEnemySidelineTarget(state, target, owner);
      }
      return null;
    }
    if (target && payload.stat && typeof target[payload.stat] === 'number') {
      const curr = target[payload.stat];
      if (amount < curr) return { kind: 'BAD_SOFT', mag: Math.max(1, curr - amount) };
      if (amount > curr) return { kind: 'GOOD', mag: Math.max(1, amount - curr) };
      return null;
    }
    return amount <= 0 ? { kind: 'BAD_SOFT', mag: 1 } : { kind: 'GOOD', mag };
  }

  if (type === 'GRANT_ABILITY') {
    const grantedAb = lookupCatalogAbility(state, payload.grantedAbilityId, target);
    if (grantedAb) {
      const val = estimateAbilityIntrinsicValue(grantedAb, state, depth + 1);
      if (val < 0) {
        return { kind: 'BAD_SOFT', mag: Math.abs(val) };
      }
      return { kind: 'GOOD', mag: Math.max(1, val * 0.6) };
    }
    return { kind: 'GOOD', mag: 1 };
  }

  if (type === 'REMOVE_ABILITY' && payload.grantedAbilityId) {
    const removedAb = lookupCatalogAbility(state, payload.grantedAbilityId, target);
    if (removedAb) {
      const val = estimateAbilityIntrinsicValue(removedAb, state, depth + 1);
      if (val < 0) {
        return { kind: 'GOOD', mag: Math.abs(val) };
      }
      return { kind: 'BAD_SOFT', mag: Math.max(0.5, val * 0.6) };
    }
  }

  if (type === 'CUSTOM_SCRIPT' && typeof payload.script === 'string') {
    if (payload.script.includes('UPDATE_ABILITY_LEVEL')) {
      const xVal = Number(ability?.paramX);
      if (Number.isFinite(xVal) && xVal < 0) {
        return { kind: 'BAD_SOFT', mag: Math.abs(xVal) };
      }
      return { kind: 'GOOD', mag: (Number.isFinite(xVal) && xVal > 0) ? xVal : 1 };
    }
  }

  return null;
}

/**
 * Returns `true` for strictly dominated pure `CLEANSE` or pure enemy `Sideline`
 * options that should be hard-pruned before search expansion:
 * - Pure `CLEANSE` on a friendly target with `(debuffRemoved - benefitRemoved) <= 0` (e.g. cleansing own `Taunt (Dueled)`/buffs/summon).
 * - Pure `CLEANSE` on an enemy target with `!isDismissal && (benefitRemoved - debuffRemoved) < 1.0`.
 * - Pure enemy `SET_STAT(line = 'sideline')` when neither pulling a protector nor pulling a protectee.
 * Never prunes cards with bodies (units/artifacts) or spells that carry additional payloads.
 */
export function isDominatedTacticalOption(state, option, actorId = null, defenderId = null, resolveEntity = null) {
  const act = option?.action;
  if (!act || act.type === 'PASS' || !option?.targetId) return false;

  const sourceId = getActionEntityId(act);
  const source = sourceId
    ? (resolveEntity ? resolveEntity(sourceId) : resolveTargetById(state, sourceId))
    : null;

  // Never prune playing a card that puts a permanent body on board (unit/artifact/equipment/avatar).
  if (isCardPlayAction(act)) {
    const cardType = String(source?.type || '').toLowerCase();
    const putsBodyOnBoard =
      cardType === 'unit' ||
      cardType === 'artifact' ||
      cardType === 'avatar' ||
      cardType === 'equipment';
    if (putsBodyOnBoard) return false;
  }

  const abilities = resolveActionAbilities(state, act, resolveEntity);
  if (abilities.length === 0) return false;

  const target = resolveEntity ? resolveEntity(option.targetId) : resolveTargetById(state, option.targetId);
  if (!target) return false;
  const targetOwner = target.ownerId || getOwnerId(state, target);
  if (!targetOwner) return false;

  const isAllyTarget = Boolean(actorId && targetOwner === actorId);
  const isEnemyTarget = Boolean(defenderId && targetOwner === defenderId);
  if (!isAllyTarget && !isEnemyTarget) return false;

  let trackedCount = 0;
  let allDominated = true;

  for (let ai = 0; ai < abilities.length; ai++) {
    const ability = abilities[ai];
    if (!Array.isArray(ability?.effects) || ability.effects.length === 0) return false;

    for (let gi = 0; gi < ability.effects.length; gi++) {
      const group = ability.effects[gi];
      if (!Array.isArray(group?.payloads) || group.payloads.length === 0) return false;

      const { polarity, isSelf } = inferGroupTargetPolarity(
        group,
        ability,
        target,
        targetOwner,
        actorId,
        defenderId
      );

      for (let pi = 0; pi < group.payloads.length; pi++) {
        const payload = group.payloads[pi];
        if (!payload || typeof payload !== 'object') continue;
        if (payload.isCost) continue;
        if (isSelf || payload.invertRoles) return false;

        if (payload.type === 'CLEANSE') {
          trackedCount++;
          const info = classifyCleanseTarget(state, target);
          const dominated = isAllyTarget
            ? (info.debuffRemoved - info.benefitRemoved) <= 0
            : (!info.isDismissal && (info.benefitRemoved - info.debuffRemoved) < 1.0);
          if (!dominated) allDominated = false;
        } else if (
          payload.type === 'SET_STAT' &&
          payload.stat === 'line' &&
          String(payload.amount || '').toLowerCase() === 'sideline' &&
          polarity === 'ENEMY' &&
          isEnemyTarget
        ) {
          trackedCount++;
          const info = classifyEnemySidelineTarget(state, target, targetOwner);
          if (!info || info.kind !== 'NOOP') allDominated = false;
        } else {
          // Any other payload (damage, draw, summon, conditional, custom script, etc.)
          // disqualifies pure tactical pruning so combo spells are always preserved.
          return false;
        }
      }
    }
  }

  return trackedCount > 0 && allDominated;
}

/**
 * Scores a non-attack ability by inspecting its `ability.effects` groups, `ACTION_MANIFEST`
 * payloads (including `CONDITIONAL`/`SUMMON` `nestedGroup` and `elsePayloads`), and target polarity:
 * - Damaging moves on enemies receive the highest tier so they are used ahead of non-damaging moves.
 * - Bad effects (DEAL_DAMAGE, HIT, KILL, TRASH, BANISH, DISCARD, negative MODIFY_STAT, etc.) on enemies score high.
 * - Good effects (HEAL, positive MODIFY_STAT, RECOVER, REVIVE, SUMMON, DRAW_CARD, etc.) on allies score high.
 */
export function scoreAbilityEffects(state, opt, actorId, defenderId, rolloutType = null, resolveEntity = null) {
  const act = opt?.action;
  const abilities = resolveActionAbilities(state, act, resolveEntity);
  const target = opt?.targetId
    ? (resolveEntity ? resolveEntity(opt.targetId) : resolveTargetById(state, opt.targetId))
    : null;
  const targetOwner = target ? (target.ownerId || getOwnerId(state, target)) : null;
  const targetIsEnemyAvatar = Boolean(
    target && target.type === 'avatar' && defenderId && targetOwner === defenderId
  );

  let score = 0;
  let hasEnemyDamage = false;
  let hasFriendlyDraw = false;
  let hasFriendlyResourceGain = false;
  let classifiedCount = 0;

  const evalPayloads = (ability, payloads, groupPolarity, groupIsSelf, isFriendlySacrificeAbility) => {
    if (!Array.isArray(payloads)) return;

    for (const payload of payloads) {
      if (!payload || typeof payload !== 'object') continue;

      if (payload.type === 'CONDITIONAL') {
        if (payload.nestedGroup?.payloads) {
          evalPayloads(ability, payload.nestedGroup.payloads, groupPolarity, groupIsSelf, isFriendlySacrificeAbility);
        }
        if (Array.isArray(payload.elsePayloads)) {
          evalPayloads(ability, payload.elsePayloads, groupPolarity, groupIsSelf, isFriendlySacrificeAbility);
        }
        continue;
      }

      // Per GameEngine._resolvePayloads, `invertRoles` redirects the effect's target to `source` (ALLY/SELF)
      const polarity = payload.invertRoles ? 'ALLY' : groupPolarity;
      const isSelf = payload.invertRoles ? true : groupIsSelf;

      const cls = classifyPayload(
        state,
        payload,
        ability,
        isSelf ? null : target,
        isSelf ? null : targetOwner,
        polarity
      );
      if (cls) {
        classifiedCount++;

        // Cost payloads (e.g. `isCost: true` self-trash or readiness cost) are minor costs, not mis-targeted sabotage
        if (payload.isCost && polarity === 'ALLY') {
          if (!isSelf && target && isTemporarySummon(target)) {
            score += 90;
          } else if (!isSelf && target && isSacrificeUnit(target)) {
            score += 40;
          } else {
            score -= 20;
          }
        } else if (cls.kind === 'DAMAGE') {
          if (polarity === 'ENEMY') {
            hasEnemyDamage = true;
            score += 320 + (cls.mag * 35);
            if (rolloutType === 'FULL_FACE' && (targetIsEnemyAvatar || !target)) {
              score += 120;
            }
          } else if (polarity === 'ALLY') {
            score -= isSelf ? (55 + (cls.mag * 10)) : (220 + (cls.mag * 25));
          } else {
            hasEnemyDamage = true;
            score += 140 + (cls.mag * 15);
          }
        } else if (cls.kind === 'BAD_HARD') {
          if (polarity === 'ENEMY') {
            score += 240 + (cls.mag * 20);
          } else if (polarity === 'ALLY') {
            if (!isSelf && isFriendlySacrificeAbility && target) {
              if (isTemporarySummon(target)) score += 140;
              else if (isSacrificeUnit(target)) score += 85;
              else score -= 45;
            } else {
              score -= isSelf ? 50 : 240;
            }
          } else {
            score += 50;
          }
        } else if (cls.kind === 'BAD_SOFT') {
          if (polarity === 'ENEMY') {
            score += 140 + (cls.mag * 18);
          } else if (polarity === 'ALLY') {
            score -= isSelf ? 35 : (140 + (cls.mag * 12));
          } else {
            score += 30;
          }
        } else if (cls.kind === 'NOOP') {
          score -= 180;
        } else if (cls.kind === 'GOOD') {
          // SUMMON respects `zoneOwner` if specified
          const effectivePolarity = (payload.type === 'SUMMON' && payload.zoneOwner)
            ? (String(payload.zoneOwner).toUpperCase() === 'ENEMY' ? 'ENEMY' : 'ALLY')
            : polarity;

          if (effectivePolarity === 'ALLY') {
            score += 120 + (cls.mag * 18);
            if (payload.type === 'DRAW_CARD') {
              hasFriendlyDraw = true;
              score += 60;
            } else if (payload.type === 'MODIFY_RESOURCE' || payload.type === 'HARVEST') {
              hasFriendlyResourceGain = true;
            }
          } else if (effectivePolarity === 'ENEMY') {
            score -= 160 + (cls.mag * 15);
          } else {
            score += 45 + (cls.mag * 8);
            if (payload.type === 'DRAW_CARD') {
              hasFriendlyDraw = true;
              score += 40;
            }
          }
        }
      }

      // Recurse into SUMMON's nestedGroup (applies to the newly summoned unit)
      if (payload.type === 'SUMMON' && payload.nestedGroup?.payloads) {
        const summonPolarity = String(payload.zoneOwner || '').toUpperCase() === 'ENEMY' ? 'ENEMY' : 'ALLY';
        evalPayloads(ability, payload.nestedGroup.payloads, summonPolarity, false, isFriendlySacrificeAbility);
      }
    }
  };

  for (const ability of abilities) {
    if (!Array.isArray(ability?.effects) || ability.effects.length === 0) continue;
    if (!isAttackAbility(ability) && ability.cost?.readinessCost === 'EXHAUSTS') {
      score -= 35;
    }
    const actAlign = ability?.activation?.quickTargeting?.alignment;
    const isFriendlySacrificeAbility = Boolean(
      ability?.activation?.method === 'PLAYER_CHOICE' &&
      Array.isArray(actAlign) &&
      actAlign.length > 0 &&
      actAlign.includes('FRIENDLY') &&
      !actAlign.includes('ENEMY') &&
      !actAlign.includes('ANY')
    );
    for (const group of ability.effects) {
      if (!Array.isArray(group?.payloads) || group.payloads.length === 0) continue;
      const { polarity, isSelf } = inferGroupTargetPolarity(
        group,
        ability,
        target,
        targetOwner,
        actorId,
        defenderId
      );
      evalPayloads(ability, group.payloads, polarity, isSelf, isFriendlySacrificeAbility);
    }
  }

  // Every legal ability has an effect (e.g., CUSTOM_SCRIPT, TRANSFORM, SET_STAT line);
  // keep a modest positive baseline when no structured payload matched.
  if (classifiedCount === 0) {
    score += 25;
  }

  // Guarantee damage-dealing moves on enemies are prioritized over non-damaging moves
  if (hasEnemyDamage) {
    score += 300;
  }

  return { score, hasEnemyDamage, hasFriendlyDraw, hasFriendlyResourceGain };
}

/**
 * Returns a search-ordering priority score for a legal action option (higher = explore earlier).
 * - Prioritizes friendly `DRAW_CARD` actions first so new options are revealed before committing plays.
 * - Prioritizes card plays and manual abilities ahead of attacks so synergies/buffs sequence first.
 * - For manual abilities that do NOT increase readiness, prefers targets with `readiness >= 1`.
 */
export function scoreActionPriority(state, option, actorId = null, opponentId = null, resolveEntity = null) {
  const act = option?.action;
  if (!act || act.type === 'PASS') return -100;

  if (abilityDrawsCard(state, option, actorId, opponentId, resolveEntity)) {
    return 45;
  }

  if (isCardPlayAction(act)) {
    return 30;
  }

  if (isAttackAction(state, act, resolveEntity)) {
    return 10;
  }

  // Non-play, non-attack manual ability
  let score = 25;
  const target = option?.targetId
    ? (resolveEntity ? resolveEntity(option.targetId) : resolveTargetById(state, option.targetId))
    : null;
  if (target && target.type !== 'avatar') {
    const targetReadiness = getUnitReadiness(target);
    const increasesReadiness = abilityIncreasesReadiness(state, act, resolveEntity);
    const targetOwner = target.ownerId || getOwnerId(state, target);
    const isFriendlyTarget = !actorId || targetOwner === actorId;

    if (!increasesReadiness) {
      if (targetReadiness >= 1) {
        score += isFriendlyTarget ? 12 : 6;
      } else {
        score -= isFriendlyTarget ? 10 : 4;
      }
    } else {
      if (targetReadiness < 1) {
        score += isFriendlyTarget ? 12 : 4;
      } else {
        score -= isFriendlyTarget ? 10 : 4;
      }
    }
  } else if (opponentId && target && (target.ownerId || getOwnerId(state, target)) === opponentId) {
    score += 2;
  }

  return score;
}