/**
 * src/engine/targeting.js
 * Logic for determining valid targets and available actions.
 */

import {
    LINES,
    isFieldZone,
    hasEngineFlag,
    getReadinessFloor,
    isUndoable,
    findEntity,
    canAffordCost,
    evaluatePayment,
    getAttackCost,
    isEntityOnBoard,
    isAutoCast,
    getAvatar,
    findEntityLocation,
    queryState,
    checkReadinessAffordability,
    getAbilityCooldownGroup,
    hasUsedCooldownGroup,
    isAttackAbility,
    canReuseAbilityCooldownGroup,
    normalizeEntityCooldownGroups
} from './utils.js';
import { GameEngine } from './index.js';
import { isTransformNoOp } from './actions/transform.js';

const PLAY_TRIGGERS_SET = new Set([
    'PLAY',
    'PLAY_OPTIONAL',
    'ON_BE_PLAYED',
    'WOULD_PLAY',
    'WOULD_BE_PLAYED',
    'MODIFY_PLAY'
]);

const DEFAULT_PLAY_TRIGGERS_SET = new Set([
    'PLAY',
    'ON_PLAY',
    'ON_BE_PLAYED',
    'PLAYED',
    'MODIFY_PLAY',
    'WOULD_PLAY',
    'WOULD_BE_PLAYED'
]);

const VALID_ABILITY_ACTION_TRIGGERS = new Set([
    'MANUAL',
    'PLAY',
    'PLAY_OPTIONAL',
    'ON_PLAY',
    'ON_BE_PLAYED',
    'ON_PLAY_OPTIONAL',
    'MODIFY_PLAY',
    'WOULD_PLAY',
    'WOULD_BE_PLAYED',
    'WOULD_PLAY_OPTIONAL'
]);

const FIELD_LINE_SET = new Set(LINES);
const BATTLELINE_ORDER = ['front', 'mid', 'back', 'sheltered'];
const HAND_LIKE_ZONES = new Set(['hand', 'discard', 'deck']);

function getStat(entity, statKey) {
    const val = Number(entity[statKey]);
    return isNaN(val) ? 0 : val;
}

function extractQuickTargeting(ability) {
    if (ability?.activation?.quickTargeting) {
        return ability.activation.quickTargeting;
    }
    return null;
}

function deduplicateTargets(targets) {
    if (targets.length <= 1) return targets;
    const seen = new Set();
    const out = [];
    for (let i = 0; i < targets.length; i++) {
        const t = targets[i];
        if (!seen.has(t.id)) {
            seen.add(t.id);
            out.push(t);
        }
    }
    return out;
}

function isHidden(state, entity) {
    return hasEngineFlag(state, entity, 'BLOCK_TARGETING');
}

function hasPerception(state, entity) {
    return hasEngineFlag(state, entity, 'IGNORE_BLOCK_TARGETING');
}

function isTimidAgainst(state, attacker, target) {
    return target.type === 'avatar' && hasEngineFlag(state, attacker, 'BLOCK_TARGET_AVATAR');
}

function isFriendly(ownerA, ownerB) {
    return ownerA === ownerB;
}

function matchesAlignment(targetOwnerId, sourceOwnerId, qt) {
    if (!qt.alignment || qt.alignment.length === 0) return true;

    const friendly = isFriendly(targetOwnerId, sourceOwnerId);
    if (friendly && !qt.alignment.includes('FRIENDLY')) return false;
    if (!friendly && !qt.alignment.includes('ENEMY')) return false;
    return true;
}

function matchesEntityType(target, qt) {
    const entType = target.type ? target.type.toUpperCase() : 'UNIT';
    if (qt.entityType && qt.entityType.length > 0 && !qt.entityType.includes(entType)) return false;
    return true;
}

function isPlayTrigger(trigger) {
    return PLAY_TRIGGERS_SET.has(trigger);
}

function isDefaultPlayAbility(ability) {
    const trigger = ability?.trigger || 'MANUAL';
    if (trigger === 'PLAY_OPTIONAL') return false;
    if (trigger === 'MANUAL' && ability?.passiveFlags?.includes('ACTIVATE_FROM_HAND')) return false;
    if (ability?.activation?.method === 'PLAYER_CHOICE') return false;
    return DEFAULT_PLAY_TRIGGERS_SET.has(trigger);
}

/**
 * Determines whether a defending entity actively occupies/blocks its battleline
 * from the attacker's visibility perspective (independent of attacker-side target restrictions like Timid).
 */
function canOccupyBattleline(state, target, usePerception) {
    if (target.type === 'boon') return false;
    if (isHidden(state, target) && !usePerception) return false;
    return true;
}

function checkAttackTargetValidity(state, attacker, target, usePerception) {
    if (!canOccupyBattleline(state, target, usePerception)) return false;
    if (isTimidAgainst(state, attacker, target)) return false;
    return true;
}

function getFieldTargets(state, targetPlayerId, attacker, usePerception, enforceBattlelines = false) {
    const lines = state.players?.[targetPlayerId]?.lines;
    if (!lines) return [];

    if (!enforceBattlelines) {
        const allValidTargets = [];
        for (let li = 0; li < LINES.length; li++) {
            const lineName = LINES[li];
            const arr = lines[lineName];
            if (!arr || arr.length === 0) continue;
            for (let i = 0; i < arr.length; i++) {
                const ent = arr[i];
                if (checkAttackTargetValidity(state, attacker, ent, usePerception)) {
                    allValidTargets.push({ id: ent.instanceId || ent.id, line: lineName, playerId: targetPlayerId });
                }
            }
        }
        return allValidTargets;
    }

    // Fast path when enforcing battlelines: check taunt first, then front->sheltered, bodyguard/avatar, sideline.
    // An active blocker in taunt (or the foremost occupied battleline) locks targeting to that line
    // even if attacker-specific restrictions (such as Timid against a Taunting Avatar) filter out the blocker itself.
    const tauntArr = lines.taunt;
    if (tauntArr && tauntArr.length > 0) {
        let hasActiveTaunter = false;
        const tauntTargets = [];
        for (let i = 0; i < tauntArr.length; i++) {
            const ent = tauntArr[i];
            if (!canOccupyBattleline(state, ent, usePerception)) continue;
            hasActiveTaunter = true;
            if (!isTimidAgainst(state, attacker, ent)) {
                tauntTargets.push({ id: ent.instanceId || ent.id, line: 'taunt', playerId: targetPlayerId });
            }
        }
        if (hasActiveTaunter) return tauntTargets;
    }

    const validTargets = [];
    for (let li = 0; li < BATTLELINE_ORDER.length; li++) {
        const lineName = BATTLELINE_ORDER[li];
        const arr = lines[lineName];
        if (!arr || arr.length === 0) continue;
        let hasActiveBlockerInLine = false;
        for (let i = 0; i < arr.length; i++) {
            const ent = arr[i];
            if (!canOccupyBattleline(state, ent, usePerception)) continue;
            hasActiveBlockerInLine = true;
            if (!isTimidAgainst(state, attacker, ent)) {
                validTargets.push({ id: ent.instanceId || ent.id, line: lineName, playerId: targetPlayerId });
            }
        }
        if (hasActiveBlockerInLine) break;
    }

    let foundBodyguard = false;
    const bgArr = lines.bodyguard;
    if (bgArr && bgArr.length > 0) {
        for (let i = 0; i < bgArr.length; i++) {
            const ent = bgArr[i];
            if (!canOccupyBattleline(state, ent, usePerception)) continue;
            foundBodyguard = true;
            if (!isTimidAgainst(state, attacker, ent)) {
                validTargets.push({ id: ent.instanceId || ent.id, line: 'bodyguard', playerId: targetPlayerId });
            }
        }
    }
    if (!foundBodyguard) {
        const avArr = lines.avatar;
        if (avArr && avArr.length > 0) {
            for (let i = 0; i < avArr.length; i++) {
                const ent = avArr[i];
                if (checkAttackTargetValidity(state, attacker, ent, usePerception)) {
                    validTargets.push({ id: ent.instanceId || ent.id, line: 'avatar', playerId: targetPlayerId });
                }
            }
        }
    }

    const sideArr = lines.sideline;
    if (sideArr && sideArr.length > 0) {
        for (let i = 0; i < sideArr.length; i++) {
            const ent = sideArr[i];
            if (checkAttackTargetValidity(state, attacker, ent, usePerception)) {
                validTargets.push({ id: ent.instanceId || ent.id, line: 'sideline', playerId: targetPlayerId });
            }
        }
    }

    return validTargets;
}

function resolvePerspectiveTargets(state, defenderId, attacker, usePerception, enforceBattlelines = true) {
    return getFieldTargets(state, defenderId, attacker, usePerception, enforceBattlelines);
}

export function getValidAttackTargets(state, attackerOwnerId, attackerEntity = null) {
    const defenderId = attackerOwnerId === 'player1' ? 'player2' : 'player1';
    const enforceBattlelines = !hasEngineFlag(state, attackerEntity, 'IGNORE_BATTLELINES');
    const normalTargets = resolvePerspectiveTargets(state, defenderId, attackerEntity, false, enforceBattlelines);

    if (hasPerception(state, attackerEntity)) {
        const perceptionTargets = resolvePerspectiveTargets(state, defenderId, attackerEntity, true, enforceBattlelines);
        if (perceptionTargets.length === 0) return normalTargets;
        if (normalTargets.length === 0) return perceptionTargets;
        return deduplicateTargets(normalTargets.concat(perceptionTargets));
    }

    return normalTargets;
}

function checkQuickTargetingValidity(state, target, targetOwnerId, source, sourceOwnerId, qt, isPlay, sourceHasPerception) {
    if (!target) return false;
    if (!matchesAlignment(targetOwnerId, sourceOwnerId, qt)) return false;
    if (!matchesEntityType(target, qt)) return false;

    if (!isFriendly(targetOwnerId, sourceOwnerId)) {
        if (!isPlay && !sourceHasPerception && isHidden(state, target)) return false;
    }
    return true;
}

function enforceBattlelinesOnCandidatePairs(state, candidates, playerId, sourceHasPerception) {
    const defenderId = playerId === 'player1' ? 'player2' : 'player1';
    const validPhysicalTargets = resolvePerspectiveTargets(state, defenderId, null, sourceHasPerception, true);
    const validIds = new Set();
    for (let i = 0; i < validPhysicalTargets.length; i++) {
        validIds.add(validPhysicalTargets[i].id);
    }

    const out = [];
    for (let i = 0; i < candidates.length; i++) {
        const cand = candidates[i];
        const t = cand.targetObj;
        if (isFriendly(t.playerId, playerId)) {
            out.push(cand);
            continue;
        }
        if (!FIELD_LINE_SET.has(t.line)) {
            out.push(cand);
            continue;
        }
        if (cand.ent && cand.ent.type === 'boon') {
            out.push(cand);
            continue;
        }
        if (validIds.has(t.id)) {
            out.push(cand);
        }
    }
    return out;
}

function checkSpecificLogicValidityForEntity(engine, state, ability, targetEntity, sourceEntity) {
    if (!targetEntity) return false;

    if (ability.activation?.logicTree) {
        if (!engine.evaluateLogicTree(ability.activation.logicTree, targetEntity, sourceEntity, null, null, ability.paramX, ability)) {
            return false;
        }
    }

    if (!checkCostTargetValidity(state, targetEntity, ability, 'SAME_AS_ACTIVATION')) return false;

    return true;
}

export function getValidAbilityTargets(state, playerId, entityId, abilityId, abilityInstanceId = null, preResolved = null) {
    const entity = preResolved?.entity || findEntity(state, playerId, entityId);
    if (!entity) return [];

    const ability = preResolved?.ability || entity.abilities?.find(a =>
        a.abilityId === abilityId && (!abilityInstanceId || a.instanceId === abilityInstanceId)
    );
    if (!ability || ability.activation?.method !== 'PLAYER_CHOICE') return [];

    const qt = extractQuickTargeting(ability);
    if (!qt) return [];

    const isPlay = isPlayTrigger(ability.trigger);
    const sourceHasPerception = !isPlay && hasPerception(state, entity);
    const sourceRefId = entity.instanceId || entity.id;

    // Map abstract QuickTargeting zones to structural queryState aliases safely
    const qtZones = qt.zones || [];
    const mappedZones = new Array(qtZones.length);
    for (let i = 0; i < qtZones.length; i++) {
        const z = qtZones[i];
        mappedZones[i] = z.toUpperCase() === 'FIELD' ? 'BOARD' : z.toLowerCase();
    }

    const locs = queryState(state, {
        players: ['player1', 'player2'],
        zones: mappedZones,
        findAll: true,
        ignoreAttachments: true,
        target: () => true
    });

    const allowBoons = Boolean(qt.entityType && qt.entityType.includes('BOON'));
    let candidates = [];
    if (locs) {
        for (let i = 0; i < locs.length; i++) {
            const loc = locs[i];
            const ent = loc.array[loc.index];
            const entRefId = ent.instanceId || ent.id;
            if (entRefId === sourceRefId) continue;

            // Skip boons unless explicitly requested in the entityType filter
            if (ent.type === 'boon' && !allowBoons) continue;

            const targetOwnerId = loc.zone === 'equator' ? (ent.ownerId || playerId) : loc.playerId;

            if (checkQuickTargetingValidity(state, ent, targetOwnerId, entity, playerId, qt, isPlay, sourceHasPerception)) {
                candidates.push({
                    targetObj: { id: entRefId, line: loc.zone, playerId: targetOwnerId },
                    ent
                });
            }
        }
    }

    if (qt.includeSelf === true) {
        const selfZone = preResolved?.zone;
        if (selfZone) {
            candidates.push({
                targetObj: {
                    id: sourceRefId,
                    line: selfZone,
                    playerId: entity.ownerId || playerId
                },
                ent: entity
            });
        } else {
            const selfLoc = findEntityLocation(state, entity);
            if (selfLoc) {
                candidates.push({
                    targetObj: {
                        id: sourceRefId,
                        line: selfLoc.zone,
                        playerId: selfLoc.playerId || playerId
                    },
                    ent: entity
                });
            }
        }
    }

    if (candidates.length === 0) return [];

    if (qtZones.includes('FIELD') && !qt.ignoreBattlelines && !isPlay) {
        candidates = enforceBattlelinesOnCandidatePairs(state, candidates, playerId, sourceHasPerception);
        if (candidates.length === 0) return [];
    }

    const needsLogicTree = Boolean(ability.activation?.logicTree);
    const engine = needsLogicTree
        ? (preResolved?.getEngine ? preResolved.getEngine() : (preResolved?.engine || new GameEngine(state)))
        : null;

    const validTargets = [];
    for (let i = 0; i < candidates.length; i++) {
        const cand = candidates[i];
        if (checkSpecificLogicValidityForEntity(engine, state, ability, cand.ent, entity)) {
            validTargets.push(cand.targetObj);
        }
    }

    return deduplicateTargets(validTargets);
}

export function resolveTargetById(state, targetId) {
    if (!targetId) return null;
    const loc = findEntityLocation(state, { _fuzzyId: targetId });
    return loc ? loc.array[loc.index] : null;
}

export function acquireTargets(state, ability, source, eventPayload, ownerId) {
    const effects = ability.effects;
    const result = new Array(effects.length);
    for (let index = 0; index < effects.length; index++) {
        const group = effects[index];
        if (!group) {
            result[index] = [];
            continue;
        }
        let targets = [];
        const method = group.targetMethod;

        if (method === 'SELF') targets = [source];
        else if (method === 'EVENT_SOURCE') {
            if (eventPayload?.source) targets = [eventPayload.source];
            else if (eventPayload?.playerId) {
                const av = getAvatar(state, eventPayload.playerId);
                if (av) targets = [av];
            }
        }
        else if (method === 'EVENT_TARGET') {
            if (eventPayload?.target) targets = [eventPayload.target];
            else if (eventPayload?.playerId) {
                const av = getAvatar(state, eventPayload.playerId);
                if (av) targets = [av];
            }
        }
        else if (method === 'AVATAR') {
            const av = getAvatar(state, ownerId);
            targets = av ? [av] : [];
        }
        else if (method === 'ENEMY_AVATAR') {
            const oppId = ownerId === 'player1' ? 'player2' : 'player1';
            const av = getAvatar(state, oppId);
            targets = av ? [av] : [];
        }
        else if (method === 'HOST') {
            if (source.host) {
                targets = [source.host];
            } else {
                const loc = findEntityLocation(state, source);
                if (loc && loc.zone === 'attachment' && loc.host) {
                    targets = [loc.host];
                }
            }
        }
        else if (method === 'SAME_AS_ACTIVATION') {
            const tunneledTargetId = eventPayload?.abilityTargetId || eventPayload?.eventContext?.abilityTargetId;
            if (tunneledTargetId) {
                const resolvedTarget = resolveTargetById(state, tunneledTargetId);
                targets = [resolvedTarget || eventPayload.target || source];
            } else if (eventPayload) {
                if (eventPayload.target?.instanceId === source.instanceId && eventPayload.source) targets = [eventPayload.source];
                else targets = [eventPayload.target || source];
            } else {
                targets = [source];
            }
        }
        else if (method?.startsWith('AUTO_')) {
            result[index] = [];
            continue;
        }

        if (targets.length === 0 && method === 'SAME_AS_ACTIVATION' && eventPayload?.target) targets = [eventPayload.target];
        result[index] = targets;
    }
    return result;
}

function isEntityInHand(state, playerId, entity) {
    const p = state.players?.[playerId];
    if (!p) return false;
    const refId = entity.instanceId || entity.id;

    const hand = p.hand;
    if (hand) {
        for (let i = 0; i < hand.length; i++) {
            const c = hand[i];
            if (c.instanceId === refId || c.id === refId) return true;
        }
    }
    const discard = p.discard;
    if (discard) {
        for (let i = 0; i < discard.length; i++) {
            const c = discard[i];
            if (c.instanceId === refId || c.id === refId) return true;
        }
    }
    const deck = p.deck;
    if (deck) {
        for (let i = 0; i < deck.length; i++) {
            const c = deck[i];
            if (c.instanceId === refId || c.id === refId) return true;
        }
    }
    return false;
}

function checkActionAffordability(entity, ability, state) {
    if (ability.cost?.freeAction || ability.trigger !== 'MANUAL' || isAttackAbility(ability)) return true;
    if (canReuseAbilityCooldownGroup(state, ability)) return true;
    return !hasUsedCooldownGroup(entity, getAbilityCooldownGroup(ability));
}

function checkAbilityAffordability(state, playerId, entity, ability, abilityKey, knownInHand = null) {
    const limit = ability.triggerLimit || 'UNLIMITED';
    const previousUses = state.abilityUses?.[abilityKey] || 0;
    if (limit === 'ONCE_PER_ROUND' && previousUses >= 1) return false;
    if (limit === 'TWICE_PER_ROUND' && previousUses >= 2) return false;

    const cost = ability.cost || {};
    const player = state.players[playerId];

    const isHandAct = knownInHand !== null ? knownInHand : isEntityInHand(state, playerId, entity);
    const isPlayAct = isPlayTrigger(ability.trigger);

    let abilityPlayer = player;
    let abilityEntity = entity;
    if (isHandAct && isPlayAct) {
        const playPayment = evaluatePayment(state, player, entity, entity.cost, 0, true);
        if (!playPayment.success) return false;

        const clonedRes = {};
        if (player.resources) {
            for (const key in player.resources) {
                if (!Object.prototype.hasOwnProperty.call(player.resources, key)) continue;
                clonedRes[key] = { ...player.resources[key] };
            }
        }
        abilityPlayer = { ...player, resources: clonedRes };
        if (playPayment.carnieDeduct > 0 && abilityPlayer.resources.Carnie) {
            abilityPlayer.resources.Carnie.current -= playPayment.carnieDeduct;
        }
        if (playPayment.tribeDeduct > 0 && abilityPlayer.resources[playPayment.entityTribe]) {
            abilityPlayer.resources[playPayment.entityTribe].current -= playPayment.tribeDeduct;
        }
        abilityEntity = { ...entity, power: (entity.power || 0) - playPayment.pCost };
    }

    if (!checkReadinessAffordability(state, entity, cost, abilityKey, isHandAct)) return false;

    const lifetimeUses = entity.lifetimeAbilityUses?.[ability.abilityId] || 0;
    const escalateAmt = cost.escalates ? lifetimeUses * cost.escalates : 0;

    if (!canAffordCost(state, abilityPlayer, abilityEntity, cost, escalateAmt, false).success) return false;
    if (!checkActionAffordability(entity, ability, state)) return false;

    return true;
}

function checkCostTargetValidity(state, entity, ability, targetMethod) {
    if (!ability.effects) return true;
    for (let gi = 0; gi < ability.effects.length; gi++) {
        const group = ability.effects[gi];
        if (group.targetMethod === targetMethod && group.payloads) {
            for (let pi = 0; pi < group.payloads.length; pi++) {
                const p = group.payloads[pi];
                if (!p.isCost) continue;

                if (p.type === 'TRANSFORM' && isTransformNoOp(entity, p.cardId, state.catalog)) {
                    return false;
                }

                const isHealthOrStrengthCost =
                    (p.stat === 'health' || p.stat === 'strength') &&
                    (p.type === 'SET_STAT' || (p.type === 'MODIFY_STAT' && p.amount < 0));
                if (isHealthOrStrengthCost && getStat(entity, p.stat) <= 0) {
                    return false;
                }

                if (p.type === 'MODIFY_STAT' && p.amount < 0 && p.stat === 'readiness') {
                    if (!hasEngineFlag(state, entity, 'TIRELESS') &&
                        getStat(entity, p.stat) + p.amount < getReadinessFloor(state, entity, true)) return false;
                } else if (p.type === 'SET_STAT' && p.stat === 'readiness') {
                    if (!hasEngineFlag(state, entity, 'TIRELESS')) {
                        const finalAmount = Math.max(getReadinessFloor(state, entity, true), p.amount);
                        if (getStat(entity, p.stat) <= finalAmount) return false;
                    }
                }
            }
        }
    }
    return true;
}

function hasValidEffectTargets(getEngine, state, playerId, entity, ability) {
    if (!ability.effects || ability.effects.length === 0) return true;

    for (let gi = 0; gi < ability.effects.length; gi++) {
        const group = ability.effects[gi];
        if (!group) continue;
        const method = group.targetMethod;

        if (
            method === 'SELF' ||
            method === 'AVATAR' ||
            method === 'ENEMY_AVATAR' ||
            method === 'SAME_AS_ACTIVATION' ||
            method === 'EVENT_SOURCE' ||
            method === 'EVENT_TARGET'
        ) {
            return true;
        }

        if (method?.startsWith('AUTO_')) {
            const engine = getEngine();
            const pool = engine.findEntitiesInScope(group.quickTargeting, playerId, false);
            if (!group.logicTree) {
                if (pool.length > 0) return true;
            } else {
                for (let i = 0; i < pool.length; i++) {
                    if (engine.evaluateLogicTree(group.logicTree, pool[i], entity, null, null, ability.paramX, ability)) {
                        return true;
                    }
                }
            }
        }
    }

    return false;
}

function buildPlayAction(state, playerId, entity, inHand, getEngine) {
    if (!inHand) return null;

    const player = state.players[playerId];
    if (!canAffordCost(state, player, entity, entity.cost, 0, true).success) return null;

    let undoable = true;
    const abilities = entity.abilities;
    if (abilities && abilities.length > 0) {
        for (let i = 0; i < abilities.length; i++) {
            const ability = abilities[i];
            if (!isDefaultPlayAbility(ability)) continue;
            const engine = getEngine();
            const abUndoable = typeof engine.isAbilityUndoable === 'function'
                ? engine.isAbilityUndoable(ability, entity, playerId)
                : isUndoable(state, ability);
            if (!abUndoable) {
                undoable = false;
                break;
            }
        }
    }

    return {
        type: 'PLAY',
        name: 'Play Normally',
        abilityId: 'native_play',
        undoable,
        cost: 0,
        requiresTarget: false,
        validTargets: [],
        isPlayAbility: true
    };
}

function buildAttackAction(state, playerId, entity, onBoard) {
    if (!onBoard) return null;
    if (entity.strength === undefined || entity.strength === null) return null;
    if (getStat(entity, 'readiness') < 1) return null;
    if (hasEngineFlag(state, entity, 'BLOCK_ATTACK')) return null;

    const atkTargets = getValidAttackTargets(state, playerId, entity);
    if (atkTargets.length === 0) return null;

    return {
        type: 'ATTACK',
        name: 'Attack',
        abilityId: 'native_attack',
        undoable: true,
        cost: getAttackCost(state, entity),
        requiresTarget: true,
        validTargets: atkTargets,
        isPlayAbility: false
    };
}

function buildAbilityAction(state, playerId, entity, ability, inHand, zone, getEngine, precomputedTargets = null) {
    // Hide non-selectable ON_BE_PLAYED actions from the manual selection list.
    if (isAutoCast(ability)) return null;

    if (!VALID_ABILITY_ACTION_TRIGGERS.has(ability.trigger)) return null;

    if (ability.trigger === 'MANUAL' && hasEngineFlag(state, entity, 'BLOCK_ACT')) return null;

    if (ability.trigger === 'MANUAL' && inHand && !ability.passiveFlags?.includes('ACTIVATE_FROM_HAND')) {
        return null;
    }

    if (!inHand && ability.trigger !== 'MANUAL') {
        return null;
    }

    const abilityKey = ability.instanceId;
    if (!checkAbilityAffordability(state, playerId, entity, ability, abilityKey, inHand)) return null;

    const requiresTarget = ability.activation?.method === 'PLAYER_CHOICE';
    let validTargets = [];
    if (requiresTarget) {
        validTargets = precomputedTargets !== null
            ? precomputedTargets
            : getValidAbilityTargets(state, playerId, entity.instanceId, ability.abilityId, ability.instanceId, {
                entity,
                ability,
                zone,
                getEngine
            });
        if (validTargets.length === 0) return null;
    } else if (ability.activation?.logicTree) {
        if (!getEngine().evaluateLogicTree(ability.activation.logicTree, entity, entity, null, null, ability.paramX, ability)) {
            return null;
        }
    }

    if (!hasValidEffectTargets(getEngine, state, playerId, entity, ability)) {
        return null;
    }

    const engine = getEngine();
    return {
        type: 'ABILITY',
        name: ability.name,
        abilityId: ability.abilityId,
        abilityInstanceId: ability.instanceId,
        origin: ability.origin,
        undoable: typeof engine.isAbilityUndoable === 'function'
            ? engine.isAbilityUndoable(ability, entity, playerId)
            : isUndoable(state, ability),
        cost: ability.cost,
        requiresTarget,
        validTargets,
        isPlayAbility: isPlayTrigger(ability.trigger)
    };
}

export function isAbilityUndoable(state, ability, source, playerId = null) {
    const engine = new GameEngine(state);
    return typeof engine.isAbilityUndoable === 'function'
        ? engine.isAbilityUndoable(ability, source, playerId)
        : isUndoable(state, ability);
}

export function getEntityAvailableActions(state, playerId, entityId, preResolved = null) {
    let entity;
    let zone;

    if (preResolved?.entity && preResolved?.zone) {
        entity = preResolved.entity;
        zone = preResolved.zone;
        if (entity.acts === undefined) normalizeEntityCooldownGroups(entity);
    } else {
        const loc = findEntityLocation(state, { instanceId: entityId, id: entityId });
        if (!loc || (loc.playerId !== playerId && loc.zone !== 'equator')) return [];
        entity = loc.array[loc.index];
        zone = loc.zone;
        if (entity.acts === undefined) normalizeEntityCooldownGroups(entity);
    }

    if (zone === 'attachment') {
        return [];
    }

    const inHand = HAND_LIKE_ZONES.has(zone);
    const onBoard = isFieldZone(zone);

    let sharedEngine = preResolved?.engine || null;
    const getEngine = preResolved?.getEngine || (() => {
        if (!sharedEngine) sharedEngine = new GameEngine(state);
        return sharedEngine;
    });

    const actions = [];

    const nativePlay = buildPlayAction(state, playerId, entity, inHand, getEngine);
    if (nativePlay) actions.push(nativePlay);

    const nativeAttack = buildAttackAction(state, playerId, entity, onBoard);
    if (nativeAttack) actions.push(nativeAttack);

    let hasSelectablePlayAction = false;
    let hasStalledMandatoryTargeting = false;

    const abilities = entity.abilities;
    if (abilities && abilities.length > 0) {
        let mandatoryTargetsByIndex = null;

        if (inHand) {
            for (let i = 0; i < abilities.length; i++) {
                const ab = abilities[i];
                if (ab.trigger === 'ON_BE_PLAYED' || ab.trigger === 'PLAY') {
                    if (ab.activation?.method === 'PLAYER_CHOICE') {
                        const targets = getValidAbilityTargets(state, playerId, entityId, ab.abilityId, ab.instanceId, {
                            entity,
                            ability: ab,
                            zone,
                            getEngine
                        });
                        if (!mandatoryTargetsByIndex) mandatoryTargetsByIndex = new Map();
                        mandatoryTargetsByIndex.set(i, targets);
                        if (targets.length === 0) {
                            hasStalledMandatoryTargeting = true;
                        }
                    } else if (entity.type === 'spell') {
                        if (ab.activation?.logicTree && !getEngine().evaluateLogicTree(ab.activation.logicTree, entity, entity, null, null, ab.paramX, ab)) {
                            hasStalledMandatoryTargeting = true;
                        } else if (!hasValidEffectTargets(getEngine, state, playerId, entity, ab)) {
                            hasStalledMandatoryTargeting = true;
                        }
                    }
                }
            }
        }

        for (let i = 0; i < abilities.length; i++) {
            const ab = abilities[i];
            const preTargets = mandatoryTargetsByIndex ? (mandatoryTargetsByIndex.get(i) ?? null) : null;
            const abilityAction = buildAbilityAction(state, playerId, entity, ab, inHand, zone, getEngine, preTargets);
            if (abilityAction) {
                actions.push(abilityAction);
                if (ab.trigger === 'ON_BE_PLAYED' && !isAutoCast(ab)) {
                    hasSelectablePlayAction = true;
                }
            }
        }
    }

    if (inHand && hasStalledMandatoryTargeting) {
        return actions.filter(a => !a.isPlayAbility);
    }

    if (hasSelectablePlayAction) {
        return actions.filter(a => a.abilityId !== 'native_play');
    }

    return actions;
}