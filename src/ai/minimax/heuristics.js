import {
  LINES,
  getOwnerId,
  hasEngineFlag,
  isAttackAbility,
  resolveTargetById
} from '../../engine/index.js';
import { getActionEntityId } from '../base.js';
import {
  getOpponentId,
  getAvatarInfo,
  forEachBoardUnit,
  getUnitReadiness,
  getCardCostByTribe,
  getPlayerMaxResByTribe
} from './state_utils.js';

export const AI_PROFILES = {
  AGGRO: { hpWeight: 25, boardWeight: 3, handWeight: 1, equatorWeight: 2, resourceWeight: 3 },
  CONTROL: { hpWeight: 5, boardWeight: 15, handWeight: 8, equatorWeight: 6, resourceWeight: 10 },
  BALANCED: { hpWeight: 10, boardWeight: 6, handWeight: 4, equatorWeight: 4, resourceWeight: 6 }
};

const BAD_PASSIVE_FLAGS = new Set([
  'BLOCK_ACT',
  'BLOCK_RETALIATE',
  'STRIKE_SLOW',
  'BLOCK_AVATAR_TARGET',
  'BLOCK_TARGET_AVATAR'
]);

const GOOD_PASSIVE_FLAGS = new Set([
  'BLOCK_TARGETING',
  'STRIKE_FAST'
]);

const PLAY_ONLY_TRIGGERS = new Set([
  'PLAY',
  'PLAY_OPTIONAL',
  'ON_PLAY',
  'ON_PLAYED',
  'ON_BE_PLAYED',
  'ON_PLAY_OPTIONAL',
  'MODIFY_PLAY',
  'WOULD_PLAY',
  'WOULD_BE_PLAYED',
  'WOULD_PLAY_OPTIONAL'
]);

const DEFAULT_PLAY_TRIGGERS = new Set([
  'PLAY',
  'ON_PLAY',
  'ON_BE_PLAYED',
  'PLAYED',
  'MODIFY_PLAY',
  'WOULD_PLAY',
  'WOULD_BE_PLAYED'
]);

const SELF_DESTRUCT_PAYLOADS = new Set([
  'SACRIFICE',
  'DESTROY',
  'KILL',
  'BANISH'
]);

const COMBAT_TRIGGER_REGEX = /(WOULD|MODIFY|ON)_(ATTACK|BE_ATTACKED|HIT|BE_HIT)/i;

// Exact ACTION_MANIFEST payload sets (from src/engine/actions/core.js & action_index.js)
const DAMAGE_ACTION_TYPES = new Set([
  'DEAL_DAMAGE',
  'HIT',
  'ATTACK'
]);

const HARD_BAD_ACTION_TYPES = new Set([
  'KILL',
  'TRASH',
  'BANISH',
  'DISCARD',
  'DISCARD_CARD',
  'MILL',
  'UNFIELD',
  'RETURN',
  'UNATTACH',
  'REBEL'
]);

const SOFT_BAD_ACTION_TYPES = new Set([
  'BLOCK_ACT',
  'BLOCK_ATTACK',
  'BLOCK_RETALIATE',
  'REMOVE_ABILITY',
  'CANCEL_EVENT',
  'SHUFFLE',
  'DONATE'
]);

const GOOD_ACTION_TYPES = new Set([
  'HEAL',
  'RECOVER',
  'REVIVE',
  'FIELD',
  'PLAY',
  'SUMMON',
  'DRAW_CARD',
  'HARVEST',
  'CLEANSE',
  'ATTACH',
  'BLOCK_TARGETING'
]);

// ============================================================================
// Sacrifice Curve & Full-Match Resource Curve Helpers
// ============================================================================

function getHandCardCosts(state, player) {
  if (!player?.hand?.length) return [];
  return player.hand.map((card) => ({
    card,
    costByTribe: getCardCostByTribe(state, player, card)
  }));
}

function getMaxCostsFromHandCosts(handCosts) {
  const maxCostByTribe = {};
  for (const { costByTribe } of handCosts) {
    for (const [tribe, cost] of Object.entries(costByTribe)) {
      maxCostByTribe[tribe] = Math.max(maxCostByTribe[tribe] || 0, cost);
    }
  }
  return maxCostByTribe;
}

/**
 * Computes a player's full-match resource curve ceiling across all zones
 * (hand, deck, discard, banish, board lines, attachments, and owned equator items)
 * so playing or resolving cards during ACTION_PHASE never triggers a phantom resource drop.
 */
export function computePlayerCurveNeeds(state, player, playerId) {
  const maxCostByTribe = {};
  if (!player) return maxCostByTribe;

  const recordCard = (entity) => {
    if (!entity || entity.type === 'avatar' || entity.isToken) return;
    const costByTribe = getCardCostByTribe(state, player, entity);
    for (const [tribe, cost] of Object.entries(costByTribe)) {
      if (cost > (maxCostByTribe[tribe] || 0)) {
        maxCostByTribe[tribe] = cost;
      }
    }
    if (Array.isArray(entity.attachments)) {
      for (const att of entity.attachments) {
        recordCard(att);
      }
    }
  };

  for (const pile of ['hand', 'deck', 'discard', 'banish']) {
    if (Array.isArray(player[pile])) {
      for (const card of player[pile]) {
        recordCard(card);
      }
    }
  }

  if (player.lines) {
    for (const line of LINES) {
      const units = player.lines[line];
      if (!Array.isArray(units)) continue;
      for (const unit of units) {
        recordCard(unit);
      }
    }
  }

  if (Array.isArray(state.equator)) {
    for (const item of state.equator) {
      if (item && (item.ownerId || getOwnerId(state, item)) === playerId) {
        recordCard(item);
      }
    }
  }

  return maxCostByTribe;
}

export function computeTargetResourcesByTribe(state, player) {
  const pool = [
    ...(player?.deck || []),
    ...(player?.hand || [])
  ];

  const costsPerTribe = {};
  for (const card of pool) {
    const costByTribe = getCardCostByTribe(state, player, card);
    for (const [tribe, cost] of Object.entries(costByTribe)) {
      if (!costsPerTribe[tribe]) costsPerTribe[tribe] = [];
      costsPerTribe[tribe].push(cost);
    }
  }

  const targetResourcesByTribe = {};
  for (const [tribe, costs] of Object.entries(costsPerTribe)) {
    costs.sort((a, b) => a - b);
    const highest = costs[costs.length - 1];
    const midIdx = Math.floor(costs.length / 2);
    const median = costs.length % 2 !== 0
      ? costs[midIdx]
      : (costs[midIdx - 1] + costs[midIdx]) / 2;
    targetResourcesByTribe[tribe] = Math.max(highest, Math.ceil(2 * median));
  }
  return targetResourcesByTribe;
}

export function computeTotalMissingResources(currentMaxResByTribe, targetResourcesByTribe) {
  let missing = 0;
  for (const [tribe, target] of Object.entries(targetResourcesByTribe)) {
    const avail = currentMaxResByTribe[tribe] || 0;
    if (avail < target) missing += (target - avail);
  }
  return missing;
}

// ============================================================================
// Temporary Effect Filtering (Zero Static Value Without Discounting Base Stats)
// ============================================================================

export function isTemporaryEffect(ef) {
  if (!ef || typeof ef !== 'object') return false;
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

function getTemporaryStatDeltas(unit) {
  const deltas = { strength: 0, power: 0, health: 0 };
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

  const seen = new Set();
  const addStatDelta = (statKey, amount) => {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount === 0) return;
    const key = String(statKey || '').toLowerCase();
    if (key === 'strength' || key === 'attack' || key === 'str') deltas.strength += amount;
    else if (key === 'power' || key === 'pwr') deltas.power += amount;
    else if (key === 'health' || key === 'hp' || key === 'maxhealth') deltas.health += amount;
  };

  const lists = [unit.activeEffects, unit.statusEffects, unit.modifiers];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const ef of list) {
      if (!ef || typeof ef !== 'object' || seen.has(ef)) continue;
      seen.add(ef);
      if (!isTemporaryEffect(ef) || ef.applied === false) continue;

      if (typeof ef.stat === 'string') {
        addStatDelta(ef.stat, ef.amount ?? ef.value ?? ef.delta);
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
    }
  }

  return deltas;
}

/**
 * Safely recovers a unit's permanent stats by stripping only known temporary
 * stat deltas while preserving permanent base stats and never making a live
 * unit appear dead or negative.
 */
function getPermanentUnitStats(unit) {
  const rawStrength = Number(unit?.strength) || 0;
  const rawPower = Math.max(0, Number(unit?.power) || 0);
  const rawHealth = Number(unit?.health) || 0;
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

  return { strength, power, health };
}

// ============================================================================
// Action Ordering Priority (Card Plays & Manual Abilities Before Attacks)
// ============================================================================

function resolveActionAbility(state, action) {
  if (!action || typeof action !== 'object') return null;
  if (action.ability && typeof action.ability === 'object') return action.ability;

  const sourceId = action.sourceId || action.entityId || action.unitId || action.cardId || getActionEntityId(action);
  if (sourceId) {
    const source = resolveTargetById(state, sourceId);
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
function resolveActionAbilities(state, action) {
  const direct = resolveActionAbility(state, action);
  if (direct) return [direct];

  if (!isCardPlayAction(action)) return [];
  const sourceId = action.sourceId || action.entityId || action.unitId || action.cardId || getActionEntityId(action);
  const source = sourceId ? resolveTargetById(state, sourceId) : null;
  if (!Array.isArray(source?.abilities)) return [];

  return source.abilities.filter(
    (ab) =>
      ab &&
      typeof ab === 'object' &&
      DEFAULT_PLAY_TRIGGERS.has(ab.trigger) &&
      ab.activation?.method !== 'PLAYER_CHOICE'
  );
}

function resolvePayloadAmount(payload, ability) {
  if (!payload || typeof payload !== 'object') return 0;
  if (payload.amountIsX && ability?.paramX !== undefined && ability?.paramX !== null) {
    const x = Number(ability.paramX);
    return Number.isFinite(x) ? x : 0;
  }
  const raw = Number(payload.amount);
  return Number.isFinite(raw) ? raw : 0;
}

function lookupCatalogAbility(state, abilityId) {
  if (!abilityId || !state?.abilityCatalog) return null;
  if (Array.isArray(state.abilityCatalog)) {
    return state.abilityCatalog.find(
      (ab) => ab && (ab.abilityId === abilityId || ab.name?.toLowerCase() === String(abilityId).toLowerCase())
    ) || null;
  }
  return state.abilityCatalog[abilityId] || null;
}

export function abilityIncreasesReadiness(state, action) {
  const ability = resolveActionAbility(state, action);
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

export function abilityDrawsCard(state, option, actorId = null, defenderId = null) {
  const act = option?.action;
  if (!act || act.type === 'PASS') return false;

  const abilities = resolveActionAbilities(state, act);
  if (abilities.length === 0) return false;

  const target = option?.targetId ? resolveTargetById(state, option.targetId) : null;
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

function isCardPlayAction(action) {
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

function isAttackAction(state, action) {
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
  const ability = resolveActionAbility(state, action);
  return Boolean(ability && isAttackAbility(ability));
}

/**
 * Infers target polarity ('ENEMY' | 'ALLY' | 'BOTH' | 'UNKNOWN') for an effect group
 * using the exact `targetMethod` and `quickTargeting.alignment` contracts in `targeting.js`
 * and `index.js`.
 */
function inferGroupTargetPolarity(group, ability, target, targetOwner, actorId, defenderId) {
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
 * Classifies an individual `ACTION_MANIFEST` payload into DAMAGE, BAD_HARD, BAD_SOFT,
 * or GOOD along with a numeric magnitude.
 */
function classifyPayload(state, payload, ability, target) {
  if (!payload || typeof payload !== 'object' || !payload.type) return null;

  const type = payload.type;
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
    if (payload.stat === 'line') return null;
    if (target && payload.stat && typeof target[payload.stat] === 'number') {
      const curr = target[payload.stat];
      if (amount < curr) return { kind: 'BAD_SOFT', mag: Math.max(1, curr - amount) };
      if (amount > curr) return { kind: 'GOOD', mag: Math.max(1, amount - curr) };
      return null;
    }
    return amount <= 0 ? { kind: 'BAD_SOFT', mag: 1 } : { kind: 'GOOD', mag };
  }

  if (type === 'GRANT_ABILITY') {
    const grantedAb = lookupCatalogAbility(state, payload.grantedAbilityId);
    if (grantedAb && hasBadPassiveFlag(grantedAb)) {
      return { kind: 'BAD_SOFT', mag: 2 };
    }
    return { kind: 'GOOD', mag: 1 };
  }

  return null;
}

/**
 * Scores a non-attack ability by inspecting its `ability.effects` groups, `ACTION_MANIFEST`
 * payloads (including `CONDITIONAL`/`SUMMON` `nestedGroup` and `elsePayloads`), and target polarity:
 * - Damaging moves on enemies receive the highest tier so they are used ahead of non-damaging moves.
 * - Bad effects (DEAL_DAMAGE, HIT, KILL, TRASH, BANISH, DISCARD, negative MODIFY_STAT, etc.) on enemies score high.
 * - Good effects (HEAL, positive MODIFY_STAT, RECOVER, REVIVE, SUMMON, DRAW_CARD, etc.) on allies score high.
 * - Cost payloads (`payload.isCost`) and `payload.invertRoles` are respected accurately.
 */
function scoreAbilityEffects(state, opt, actorId, defenderId, rolloutType = null) {
  const act = opt?.action;
  const abilities = resolveActionAbilities(state, act);
  const target = opt?.targetId ? resolveTargetById(state, opt.targetId) : null;
  const targetOwner = target ? (target.ownerId || getOwnerId(state, target)) : null;
  const targetIsEnemyAvatar = Boolean(
    target && target.type === 'avatar' && defenderId && targetOwner === defenderId
  );

  let score = 0;
  let hasEnemyDamage = false;
  let hasFriendlyDraw = false;
  let classifiedCount = 0;

  const evalPayloads = (ability, payloads, groupPolarity, groupIsSelf) => {
    if (!Array.isArray(payloads)) return;

    for (const payload of payloads) {
      if (!payload || typeof payload !== 'object') continue;

      if (payload.type === 'CONDITIONAL') {
        if (payload.nestedGroup?.payloads) {
          evalPayloads(ability, payload.nestedGroup.payloads, groupPolarity, groupIsSelf);
        }
        if (Array.isArray(payload.elsePayloads)) {
          evalPayloads(ability, payload.elsePayloads, groupPolarity, groupIsSelf);
        }
        continue;
      }

      // Per GameEngine._resolvePayloads, `invertRoles` redirects the effect's target to `source` (ALLY/SELF)
      const polarity = payload.invertRoles ? 'ALLY' : groupPolarity;
      const isSelf = payload.invertRoles ? true : groupIsSelf;

      const cls = classifyPayload(state, payload, ability, isSelf ? null : target);
      if (cls) {
        classifiedCount++;

        // Cost payloads (e.g. `isCost: true` self-trash or readiness cost) are minor costs, not mis-targeted sabotage
        if (payload.isCost && polarity === 'ALLY') {
          score -= 20;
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
            score -= isSelf ? 50 : 240;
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
        evalPayloads(ability, payload.nestedGroup.payloads, summonPolarity, false);
      }
    }
  };

  for (const ability of abilities) {
    if (!Array.isArray(ability?.effects) || ability.effects.length === 0) continue;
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
      evalPayloads(ability, group.payloads, polarity, isSelf);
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

  return { score, hasEnemyDamage, hasFriendlyDraw };
}

/**
 * Returns a search-ordering priority score for a legal action option (higher = explore earlier).
 * - Prioritizes friendly `DRAW_CARD` actions first so new options are revealed before committing plays.
 * - Prioritizes card plays and manual abilities ahead of attacks so synergies/buffs sequence first.
 * - For manual abilities that do NOT increase readiness, prefers targets with `readiness >= 1`.
 * - For manual abilities that DO increase readiness, prefers exhausted/stunned targets (`readiness < 1`).
 */
export function scoreActionPriority(state, option, actorId = null, opponentId = null) {
  const act = option?.action;
  if (!act || act.type === 'PASS') return -100;

  if (abilityDrawsCard(state, option, actorId, opponentId)) {
    return 45;
  }

  if (isCardPlayAction(act)) {
    return 30;
  }

  if (isAttackAction(state, act)) {
    return 10;
  }

  // Non-play, non-attack manual ability
  let score = 25;
  const target = option?.targetId ? resolveTargetById(state, option.targetId) : null;
  if (target && target.type !== 'avatar') {
    const targetReadiness = getUnitReadiness(target);
    const increasesReadiness = abilityIncreasesReadiness(state, act);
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

// ============================================================================
// Component Sub-Evaluators & Power Helpers
// ============================================================================

function scoreHand(handCosts, currentResByTribe, handWeight) {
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

function hasBadPassiveFlag(ability) {
  return (
    Array.isArray(ability?.passiveFlags) &&
    ability.passiveFlags.some((flag) => BAD_PASSIVE_FLAGS.has(flag))
  );
}

function isPureFlagWrapper(ability) {
  return (
    Array.isArray(ability?.passiveFlags) &&
    ability.passiveFlags.length > 0 &&
    (!Array.isArray(ability.effects) || ability.effects.length === 0)
  );
}

function hasManualActivatedAbility(unit) {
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

function scoreUnitPassiveFlags(unit, effectiveStrength) {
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

export function countNonPlayAbilities(unit) {
  if (!unit.abilities) return 0;
  let count = 0;
  for (const ab of unit.abilities) {
    if (
      !isTemporaryAbility(unit, ab) &&
      ab.abilityId !== 'native_attack' &&
      ab.abilityId !== 'native_play' &&
      !PLAY_ONLY_TRIGGERS.has(ab.trigger) &&
      !hasBadPassiveFlag(ab) &&
      !isPureFlagWrapper(ab)
    ) {
      count++;
    }
  }
  return count;
}

function hasSelfDestructEffect(ability) {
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
 * Identifies genuine fragile backline value engines (innate activated abilities
 * or recurring turn/global auras) rather than granted buffs, one-shot sacrifices,
 * or frontline/death triggers.
 */
function hasInnateBacklineEngine(unit) {
  if (!Array.isArray(unit?.abilities)) return false;

  return unit.abilities.some((ab) => {
    if (!ab || typeof ab !== 'object') return false;
    if (isTemporaryAbility(unit, ab)) return false;
    if (ab.abilityId === 'native_attack' || ab.abilityId === 'native_play') return false;
    if (ab.origin && ab.origin !== 'innate') return false;
    if (hasBadPassiveFlag(ab) || isPureFlagWrapper(ab) || hasSelfDestructEffect(ab)) return false;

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

function hasAttackOrTapAbility(unit, effectiveStrength) {
  if (effectiveStrength > 0) return true;
  if (!unit.abilities) return false;
  return unit.abilities.some(
    (ab) =>
      !isTemporaryAbility(unit, ab) &&
      (ab.abilityId === 'native_attack' ||
        (!hasBadPassiveFlag(ab) &&
          ((ab.activation && ab.activation.method !== 'NONE' && ab.activation.method !== 'PASSIVE') ||
            ab.trigger === 'ACTIVATE' ||
            ab.trigger === 'MANUAL')))
  );
}

function canUnitAttack(unit) {
  if (unit.strength !== undefined && unit.strength !== null) return true;
  if (!unit.abilities) return false;
  return unit.abilities.some(
    (ab) => !isTemporaryAbility(unit, ab) && (ab.abilityId === 'native_attack' || isAttackAbility(ab))
  );
}

function getEntityPower(state, player, entity) {
  const permPower = getPermanentUnitStats(entity).power;
  const playerPower = entity?.type === 'avatar' ? (Number(player?.power) || 0) : 0;
  const statePower = entity?.type === 'avatar' && state?.powerByPlayer?.[entity.ownerId]
    ? (Number(state.powerByPlayer[entity.ownerId]) || 0)
    : 0;
  return Math.max(0, permPower + playerPower + statePower);
}

function scoreBoardSide(state, player, isOpponent, boardWeight, avatarHp, details, collectDetails) {
  let total = 0;
  const mult = (boardWeight || 0) * (isOpponent ? -1 : 1);

  forEachBoardUnit(player, (unit, lineName) => {
    const permStats = getPermanentUnitStats(unit);
    const effectiveStrength = hasEngineFlag(state, unit, 'BLOCK_ATTACK') ? 0 : permStats.strength;
    const numAbils = countNonPlayAbilities(unit);
    const readiness = getUnitReadiness(unit);
    const rawPower = permStats.power;
    const rawOffense = effectiveStrength + rawPower;
    const abilityBonus = (numAbils * 2) + scoreUnitPassiveFlags(unit, effectiveStrength);

    let kpMod = 0;
    if (hasAttackOrTapAbility(unit, effectiveStrength)) {
      if (readiness > 0) {
        kpMod = 0.5;
      } else if (readiness === 0) {
        kpMod = -1.0;
      } else {
        const stunTurns = Math.min(3, -readiness);
        const stunOffensePenalty = !isOpponent && effectiveStrength > 0
          ? effectiveStrength * ((boardWeight || 0) * 0.25)
          : 0;
        kpMod = -1.0 - (stunTurns * (1.0 + stunOffensePenalty));
      }
    }

    let positionPenalty = 0;
    if (!isOpponent && (lineName === 'bodyguard' || lineName === 'taunt')) {
      const isFragileEngine =
        effectiveStrength <= 2 &&
        permStats.health <= 3 &&
        hasInnateBacklineEngine(unit);
      if (isFragileEngine) {
        if (avatarHp > 10) positionPenalty = -3;
        else if (avatarHp > 6) positionPenalty = -1.5;
      }
    }

    const healthVal = permStats.health;
    const healthMultiplier = 1.25;
    const aliveBonus = 2.5;
    const baseBodyStats = Math.max(
      1.25,
      rawOffense + abilityBonus + (healthVal * healthMultiplier) + aliveBonus
    );
    const stats = isOpponent
      ? baseBodyStats
      : baseBodyStats + positionPenalty;

    let finalScore = (stats * mult) + kpMod;
    if (!isOpponent && mult > 0) {
      finalScore = Math.max(boardWeight || 1.0, finalScore);
    }

    if (collectDetails) {
      const uKey = unit.instanceId || unit.id;
      details.unitScores[uKey] = finalScore;
      details.unitLabels[uKey] = `${isOpponent ? 'Enemy' : 'Ally'} ${unit.name} (S:${effectiveStrength}|P:${rawPower}|H:${healthVal}|R:${readiness})`;
      details.unitBreakdown[uKey] = {
        Offense: rawOffense * mult,
        Abilities: abilityBonus * mult,
        Health: (healthVal * healthMultiplier) * mult,
        Readiness: kpMod,
        Position: positionPenalty * mult,
        AliveBonus: aliveBonus * mult
      };
    }

    total += finalScore;
  });

  return total;
}

function getActiveThreat(state, player) {
  let threat = 0;
  forEachBoardUnit(player, (unit) => {
    if (!hasEngineFlag(state, unit, 'BLOCK_ATTACK') && canUnitAttack(unit)) {
      if (getUnitReadiness(unit) >= 0) {
        const permStats = getPermanentUnitStats(unit);
        const atk = permStats.strength + permStats.power;
        const avatarScale = hasEngineFlag(state, unit, 'BLOCK_TARGET_AVATAR') ? 0.4 : 1.0;
        threat += atk * avatarScale;
      }
    }
  });
  return threat;
}

function getBodyguardHP(player) {
  const bodyguards = player?.lines?.bodyguard;
  if (!Array.isArray(bodyguards)) return 0;

  let hp = 0;
  for (const unit of bodyguards) {
    if (unit.type !== 'avatar') hp += getPermanentUnitStats(unit).health;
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
    const atk = permStats.strength + permStats.power;
    if (atk <= 0) return;

    if (hasEngineFlag(state, unit, 'IGNORE_BATTLELINES')) {
      directDamage += atk;
    } else {
      blockableDamage += atk;
    }
  });

  const defBodyguardHp = defAvatarTaunting ? 0 : getBodyguardHP(defender);
  const unblockedDamage = directDamage + Math.max(0, blockableDamage - defBodyguardHp);
  return { unblockedDamage, defenderHealth };
}

function scoreBodyguardDefense(bgHp, avatarHp, incomingThreat, hpWeight) {
  if (bgHp <= 0) return 0;
  const weight = hpWeight || 0;

  // Against 0 incoming board threat, only grant a small capped cushion so the AI
  // does not stall by endlessly moving attackers into bodyguard.
  if (incomingThreat <= 0) {
    const speculativeMult = (avatarHp > 0 && avatarHp <= 6) ? 0.15 : 0.05;
    return Math.min(bgHp, 2) * (weight * speculativeMult);
  }

  let blockMultiplier = 0.15 + Math.min(0.25, incomingThreat * 0.03);
  if (avatarHp > 0 && avatarHp <= 12) {
    blockMultiplier = Math.max(blockMultiplier, incomingThreat >= 2 ? 0.55 : 0.35);
  }
  if (avatarHp > 0 && avatarHp <= 6) {
    blockMultiplier = Math.max(
      blockMultiplier,
      incomingThreat >= avatarHp ? 1.8 : 1.1
    );
  }

  // Reward bodyguard HP up to incomingThreat + 1 at full value, with minimal
  // diminishing credit for excess HP beyond what is needed to absorb the threat.
  const usefulHp = Math.min(bgHp, incomingThreat + 1);
  const excessHp = Math.min(2, Math.max(0, bgHp - usefulHp));
  return (usefulHp * (weight * blockMultiplier)) + (excessHp * (weight * 0.05));
}

function scoreEquatorControl(state, playerId, opponentId, equatorWeight) {
  if (!state.equator) return 0;
  let equatorDiff = 0;
  for (const item of state.equator) {
    const owner = item.ownerId || getOwnerId(state, item);
    if (owner === playerId) equatorDiff += 1;
    else if (owner === opponentId) equatorDiff -= 1;
  }
  return equatorDiff * (equatorWeight || 0);
}

function scoreResources(neededByTribe, maxResByTribe) {
  let resScore = 0;
  const allTribes = new Set([
    ...Object.keys(maxResByTribe),
    ...Object.keys(neededByTribe)
  ]);

  for (const tribe of allTribes) {
    const avail = maxResByTribe[tribe] || 0;
    const needed = neededByTribe[tribe] || 0;

    if (avail <= needed) {
      resScore += avail * 1.5;
    } else {
      resScore += (needed * 1.5) + ((avail - needed) * 0.3);
    }
  }
  return resScore;
}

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
      threatAndDefense: 0,
      equatorControl: 0,
      resourceAdvantage: 0,
      unitScores: {},
      unitLabels: {},
      unitBreakdown: {}
    }
    : {
      hpDiff: 0,
      handAdvantage: 0,
      boardAdvantage: 0,
      threatAndDefense: 0,
      equatorControl: 0,
      resourceAdvantage: 0
    };

  const hpWeight = profile.hpWeight || 0;
  const boardWeight = profile.boardWeight || 0;
  details.hpDiff = (pHealth - oHealth) * hpWeight;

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
    scoreBoardSide(state, player, false, boardWeight, pHealth, details, collectDetails) +
    scoreBoardSide(state, opponent, true, boardWeight, oHealth, details, collectDetails) +
    avatarPowerDiff;

  const pThreat = getActiveThreat(state, player);
  const oThreat = getActiveThreat(state, opponent);
  const pBgHP = getBodyguardHP(player);
  const oBgHP = getBodyguardHP(opponent);

  // Continuous low-HP crack-back pressure shared identically across MAX, oppDepth 0, and oppDepth >= 1
  const { unblockedDamage: pUnblockedNext } = computeUnblockedNextTurnDamage(state, playerId, opponentId);
  const projectedOppHp = oHealth - pUnblockedNext;
  const pCrackBackPressure = (pUnblockedNext > 0 && projectedOppHp <= 6)
    ? pUnblockedNext * (hpWeight * 0.35)
    : 0;

  details.threatAndDefense =
    -(oThreat * (hpWeight * 0.5)) +
    (pThreat * (hpWeight * 0.2)) +
    pCrackBackPressure +
    scoreBodyguardDefense(pAvatarTaunting ? 0 : pBgHP, pHealth, oThreat, hpWeight) -
    scoreBodyguardDefense(oAvatarTaunting ? 0 : oBgHP, oHealth, pThreat, hpWeight);

  details.equatorControl = scoreEquatorControl(state, playerId, opponentId, profile.equatorWeight);

  const useHandOnlyCurve = Boolean(options.sacrificeEval || state.turnPhase === 'SACRIFICE_DECISION');
  const pNeededByTribe = useHandOnlyCurve
    ? getMaxCostsFromHandCosts(pHandCosts)
    : computePlayerCurveNeeds(state, player, playerId);
  const oNeededByTribe = useHandOnlyCurve
    ? getMaxCostsFromHandCosts(oHandCosts)
    : computePlayerCurveNeeds(state, opponent, opponentId);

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

export function evaluateMinRolloutScore(state, previousState, rawScore, playerId, opponentId, profile, rolloutType) {
  if (rolloutType !== 'FULL_FACE' || rawScore <= -90000 || rawScore >= 90000) {
    return rawScore;
  }

  const { avatar: previousAvatar, isTaunting: wasTaunting } = getAvatarInfo(previousState, playerId);
  const { avatar: avatar, isTaunting } = getAvatarInfo(state, playerId);
  const avatarDamage = Math.max(0, (previousAvatar?.health || 0) - (avatar?.health || 0));
  const bodyguardDamage = Math.max(
    0,
    getBodyguardHP(previousState.players?.[playerId]) - getBodyguardHP(state.players?.[playerId])
  );
  const previousPressure = computeUnblockedNextTurnDamage(
    previousState,
    opponentId,
    playerId
  ).unblockedDamage;
  const currentPressure = computeUnblockedNextTurnDamage(
    state,
    opponentId,
    playerId
  ).unblockedDamage;
  const newPressure = Math.max(0, currentPressure - previousPressure);
  const lethalPressure = avatar?.health > 0 && currentPressure >= avatar.health;
  const hpWeight = profile.hpWeight || 0;

  return rawScore -
    (avatarDamage * hpWeight * 0.5) -
    (bodyguardDamage * hpWeight * 0.25) -
    (Number(wasTaunting && !isTaunting) * hpWeight * 2) -
    (newPressure * hpWeight * 0.35) -
    (Number(lethalPressure) * hpWeight * 10);
}

// ============================================================================
// Static MVV-LVA & Priority Move Ordering (Zero-Clone Heuristic for MAX & MIN)
// ============================================================================

function hasCombatTrigger(entity) {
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

function getCombatSpeed(state, entity) {
  let speed = 0;
  if (hasEngineFlag(state, entity, 'STRIKE_FAST')) speed += 1;
  if (hasEngineFlag(state, entity, 'STRIKE_SLOW')) speed -= 1;
  return Math.max(-1, Math.min(1, speed));
}

function estimateUnitStaticValue(unit) {
  if (!unit) return 0;
  const str = (unit.strength || 0) + (unit.power || 0);
  const hp = unit.health || 0;
  const abils = countNonPlayAbilities(unit);
  return (str * 2.0) + (hp * 1.2) + (abils * 2.5) + 3.0;
}

function computeBoardLethalContext(state, actorId, defenderId) {
  const { avatar: defAvatarLive, isTaunting: defTaunting } = getAvatarInfo(state, defenderId);
  const defPlayer = state?.players?.[defenderId];
  const defAvatar = defAvatarLive || (!defPlayer?.setupComplete ? defPlayer?.unplayedAvatar : null);
  const defAvatarId = defAvatar ? (defAvatar.instanceId || defAvatar.id) : null;
  const defAvatarHp = defAvatar?.health || 0;
  const { avatar: actorAvatarLive } = getAvatarInfo(state, actorId);
  const actorPlayer = state?.players?.[actorId];
  const actorAvatar = actorAvatarLive || (!actorPlayer?.setupComplete ? actorPlayer?.unplayedAvatar : null);
  const actorAvatarHp = actorAvatar?.health || 0;
  const incomingAvatarDamage = computeUnblockedNextTurnDamage(
    state,
    defenderId,
    actorId
  ).unblockedDamage;

  let defBodyguardHp = 0;
  const defender = state?.players?.[defenderId];
  if (!defTaunting && Array.isArray(defender?.lines?.bodyguard)) {
    for (const u of defender.lines.bodyguard) {
      if (u && u.type !== 'avatar') defBodyguardHp += (u.health || 0);
    }
  }

  let actorReadyDamage = 0;
  const actor = state?.players?.[actorId];
  if (actor) {
    forEachBoardUnit(actor, (unit) => {
      if (hasEngineFlag(state, unit, 'BLOCK_ATTACK')) return;
      if (getUnitReadiness(unit) < 1) return;
      const str = unit.strength || 0;
      if (str > 0) actorReadyDamage += str;
    });
  }

  const lethalInSight = defAvatarHp > 0 && actorReadyDamage >= (defAvatarHp + defBodyguardHp);
  return {
    defAvatarId,
    defAvatarHp,
    lethalInSight,
    actorAvatarHp,
    incomingAvatarDamage
  };
}

function isBlockerAction(state, opt) {
  const act = opt?.action;
  if (!act || act.type !== 'ENTITY_ACTION') return false;

  const label = `${act.abilityName || ''} ${act.abilityId || ''}`.toLowerCase();
  if (/(^|[^a-z])blocker([^a-z]|$)/.test(label)) return true;

  const entity = resolveTargetById(state, getActionEntityId(act));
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

function scoreBlockerPriority(state, opt, ctx, rolloutType) {
  const avatarHp = Math.max(0, ctx.actorAvatarHp || 0);
  const incomingDamage = Math.max(0, ctx.incomingAvatarDamage || 0);
  const target = opt?.targetId ? resolveTargetById(state, opt.targetId) : null;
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

  if (isBlockerAction(state, opt)) {
    return scoreBlockerPriority(state, opt, ctx, rolloutType);
  }

  const target = opt.targetId ? resolveTargetById(state, opt.targetId) : null;
  const targetOwner = target ? (target.ownerId || getOwnerId(state, target)) : null;
  const targetIsAvatar = target?.type === 'avatar' ||
    (ctx.defAvatarId && opt.targetId === ctx.defAvatarId);
  const targetIsProtector = opt.targetLine === 'bodyguard' || opt.targetLine === 'taunt';
  const isFaceRollout = rolloutType === 'FULL_FACE';
  const isControlRollout = rolloutType === 'FULL_CONTROL';

  const isAttack = act.actionType === 'ATTACK' || act.abilityId === 'native_attack';
  if (!isAttack) {
    const actionPriority = scoreActionPriority(state, opt, actorId, defenderId);
    const effectEval = scoreAbilityEffects(state, opt, actorId, defenderId, rolloutType);

    if (rolloutType) {
      if (target) {
        const source = resolveTargetById(state, getActionEntityId(act));
        const sourceValue = estimateUnitStaticValue(source);
        if (targetOwner === defenderId) {
          if (targetIsAvatar) {
            return (isFaceRollout ? 1050 : 20) + effectEval.score;
          }
          const targetValue = estimateUnitStaticValue(target);
          const protectorBonus = targetIsProtector ? (isFaceRollout ? 450 : 100) : 0;
          return (isFaceRollout ? 200 : 350) +
            (targetValue * (isFaceRollout ? 5 : 10)) -
            (sourceValue * 1.5) +
            protectorBonus +
            effectEval.score;
        }
        if (targetOwner === actorId) {
          return (isControlRollout ? 90 : 40) +
            estimateUnitStaticValue(target) +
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
    const isHighImpactAbility =
      effectEval.hasFriendlyDraw ||
      effectEval.hasEnemyDamage ||
      effectEval.score > 60;

    if (ctx.lethalInSight && !effectEval.hasEnemyDamage) {
      const baseLethalUtility = isCardPlay ? 420 : (isHighImpactAbility ? 320 : 120);
      return baseLethalUtility + (actionPriority * 5) + (effectEval.score * 0.5);
    }

    if (isCardPlay || effectEval.hasFriendlyDraw || effectEval.hasEnemyDamage) {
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

  const attacker = resolveTargetById(state, getActionEntityId(act));
  const defender = opt.targetId ? resolveTargetById(state, opt.targetId) : null;
  if (!attacker || !defender) return 50;

  const atkRaw = attacker.strength !== null && attacker.strength !== undefined ? attacker.strength : 0;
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
  const atkVal = estimateUnitStaticValue(attacker);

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

  let defDies = defHp > 0 && atkDmg >= defHp;
  let atkDies = atkHp > 0 && defDmg >= atkHp;
  if (atkSpeed > defSpeed && defDies) atkDies = false;
  else if (defSpeed > atkSpeed && atkDies) defDies = false;

  if (atkDmg <= 0 && !atkHasTrigger) {
    return -250 - (atkDies ? atkVal * 10 : 0);
  }

  const defVal = estimateUnitStaticValue(defender);
  const isProtector = opt.targetLine === 'bodyguard' || opt.targetLine === 'taunt';
  const protectorBonus = isProtector
    ? (isFaceRollout ? 700 : (ctx.lethalInSight ? 1800 : 50))
    : 0;

  let score;
  if (defDies && !atkDies) {
    // Free kill: prioritize highest-value victim with lowest-value attacker (MVV-LVA)
    score = 500 + (defVal * 12) - (atkVal * 1.5) + protectorBonus;
  } else if (defDies && atkDies) {
    // Trade: trade-ups rank high, even trades medium, trade-downs lower
    score = 260 + ((defVal - atkVal) * 12) + protectorBonus;
  } else if (!defDies && !atkDies) {
    // Safe chip damage
    score = 70 + (atkDmg * 8) + (isProtector ? (ctx.lethalInSight ? 1600 : 45) : 0);
  } else {
    // Suicidal non-lethal chip
    score = -120 - (atkVal * 10) + (atkDmg * 5) + (isProtector && ctx.lethalInSight ? 1400 : 0);
  }

  if (atkHasTrigger) score += 55;
  if (defHasTrigger) score -= 25;
  return score;
}

function getOptionDeterministicTieKey(opt) {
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

  if (rolloutType === 'FULL_FACE' || rolloutType === 'FULL_CONTROL') {
    options = options.filter((opt) => !isBlockerAction(state, opt));
  }
  if (options.length <= 1) return options;
  const ctx = computeBoardLethalContext(state, actorId, defenderId);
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