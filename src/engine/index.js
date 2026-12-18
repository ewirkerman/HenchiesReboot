import { randomInt, shuffleArray as prandomShuffle } from './prandom.js';
import { ACTION_REGISTRY, ACTION_MANIFEST, EVENT_MANIFEST, findEntityLocation } from './actions/action_index.js';
import * as EngineUtils from './utils.js';
import * as TargetingUtils from './targeting.js';
import { ATTRIBUTE_MANIFEST } from './attributes.js';

// Exclude wrapper functions from TargetingUtils that share a name with GameEngine prototype methods
const { isAbilityUndoable: _discardTargetingUndoable, ...safeTargetingUtils } = TargetingUtils;

// Unified helper bundle combining utils, targeting, and PRNG
export const ALL_ENGINE_UTILS = Object.freeze({
    ...EngineUtils,
    ...safeTargetingUtils,
    randomInt,
    shuffleArray: prandomShuffle,
    findEntityLocation
});

// Hoist core module-scoped identifiers so internal class methods can reference them directly
const {
    log,
    warn,
    getOwnerId,
    LINES,
    evaluatePayment,
    isUndoable,
    acquireTargets,
    resolveTargetById,
    checkReadinessAffordability,
    getReadinessFloor,
    getAttackCost,
    getCatalogAbilityMap,
    getCatalogTribeMap
} = ALL_ENGINE_UTILS;

const DEFAULT_PLAYER_IDS = ['player1', 'player2'];
const PILE_NAMES = ['hand', 'deck', 'discard', 'banish'];
const FIELD_ZONE_UPPER_SET = new Set([
    'FRONT', 'MID', 'BACK', 'SHELTERED', 'SIDELINE', 'TAUNT', 'BODYGUARD', 'AVATAR'
]);
const NATIVE_ATTACK_EFFECTS = Object.freeze([
    Object.freeze({
        targetMethod: 'EVENT_TARGET',
        payloads: Object.freeze([Object.freeze({ type: 'ATTACK' })])
    })
]);

const EVENT_META_CACHE = new Map();
const UPPER_TRIGGER_CACHE = new Map();
const COMPILED_SCRIPT_CACHE = new Map();

const readOnlyProxyCache = new WeakMap();
const readOnlyMutatingArrayMethods = new Set([
    'copyWithin', 'fill', 'pop', 'push', 'reverse', 'shift', 'sort', 'splice', 'unshift'
]);
const readOnlyMutatingEngineMethods = new Set([
    'executeAbility', 'moveEntity', 'acquireTargets', 'processStack', 'queueTriggers',
    'emit', '_checkAndPayCost', '_resolvePayloads', '_evaluateTriggerMatch'
]);

function createReadOnlyProxy(obj) {
    if (typeof obj !== 'object' || obj === null) return obj;
    if (readOnlyProxyCache.has(obj)) return readOnlyProxyCache.get(obj);

    const proxy = new Proxy(obj, {
        get(target, prop) {
            const val = Reflect.get(target, prop, target);

            if (Array.isArray(target) && readOnlyMutatingArrayMethods.has(String(prop))) {
                return () => {
                    console.warn(`[Sandbox] Blocked mutation attempt on array method: ${String(prop)}`);
                    return undefined;
                };
            }

            if (typeof val === 'object' && val !== null) {
                return createReadOnlyProxy(val);
            }

            if (typeof val === 'function') {
                if (readOnlyMutatingEngineMethods.has(String(prop))) {
                    return () => {
                        console.warn(`[Sandbox] Blocked mutation attempt on engine method: ${String(prop)}`);
                        return undefined;
                    };
                }
                return val.bind(target);
            }

            return val;
        },
        set(target, prop) {
            console.warn(`[Sandbox] Blocked mutation attempt on property: ${String(prop)}`);
            return true;
        },
        deleteProperty(target, prop) {
            console.warn(`[Sandbox] Blocked deletion attempt on property: ${String(prop)}`);
            return true;
        }
    });

    readOnlyProxyCache.set(obj, proxy);
    return proxy;
}

/**
 * Computes and caches static manifest & lifecycle flags per `eventType` once,
 * eliminating per-emit `Object.values`/`Object.entries` allocations and linear scans.
 */
function getEventMeta(eventType) {
    let meta = EVENT_META_CACHE.get(eventType);
    if (meta) return meta;

    const str = String(eventType);
    const cleanEvt = str.toUpperCase();
    const isUninterruptibleLifecycleEvent = str === 'GAME_STARTING';
    const hasLifecyclePrefix =
        str.startsWith('WOULD_') ||
        str.startsWith('MODIFY_') ||
        str.startsWith('ON_');
    const isPhaseEvent = str.includes('TURN_') || isUninterruptibleLifecycleEvent;
    const isCombatEnded = str.includes('COMBAT_ENDED');

    let isPassive = false;
    let passiveType = null;
    for (const key in ACTION_MANIFEST) {
        const m = ACTION_MANIFEST[key];
        if (m?.passiveType && (str === m.passiveType || str.endsWith(`_${m.passiveType}`))) {
            isPassive = true;
            passiveType = m.passiveType;
            break;
        }
    }
    if (!isPassive) {
        for (const key in EVENT_MANIFEST) {
            const m = EVENT_MANIFEST[key];
            if (m?.passiveType && (str === m.passiveType || str.endsWith(`_${m.passiveType}`))) {
                isPassive = true;
                passiveType = m.passiveType;
                break;
            }
        }
    }

    let isEventRoot = Boolean(ACTION_MANIFEST[str] || EVENT_MANIFEST[str]);
    if (!isEventRoot) {
        for (const key in ACTION_MANIFEST) {
            if (ACTION_MANIFEST[key]?.passiveType === str) {
                isEventRoot = true;
                break;
            }
        }
    }
    if (!isEventRoot) {
        for (const key in EVENT_MANIFEST) {
            if (EVENT_MANIFEST[key]?.passiveType === str) {
                isEventRoot = true;
                break;
            }
        }
    }

    const strippedName = str.replace(/^(WOULD|MODIFY|ON)_/, '');
    let isZoneMovement = false;
    for (const action in ACTION_MANIFEST) {
        const m = ACTION_MANIFEST[action];
        if (m?.endZone && (action === strippedName || m.passiveType === strippedName)) {
            isZoneMovement = true;
            break;
        }
    }

    meta = {
        cleanEvt,
        isPassive,
        passiveType,
        isUninterruptibleLifecycleEvent,
        canEmitWould: !isUninterruptibleLifecycleEvent && !hasLifecyclePrefix,
        wouldEvent: (!isUninterruptibleLifecycleEvent && !hasLifecyclePrefix) ? `WOULD_${str}` : null,
        isEventRoot,
        modifyEvent: isEventRoot ? `MODIFY_${str}` : null,
        isZoneMovement,
        isPhaseEvent,
        isCombatEnded
    };
    EVENT_META_CACHE.set(eventType, meta);
    return meta;
}

function getUpperTrigger(trigger) {
    let upper = UPPER_TRIGGER_CACHE.get(trigger);
    if (upper === undefined) {
        upper = String(trigger).toUpperCase();
        UPPER_TRIGGER_CACHE.set(trigger, upper);
    }
    return upper;
}

function describeEntity(entity) {
    if (!entity) return 'none';
    return `${entity.name || 'Unknown'}#${entity.instanceId || entity.id || 'no-id'}`;
}

function formatEntityDiag(state, entity) {
    if (!entity) return 'none';
    const name = entity.name || 'Unnamed';
    const cardId = entity.id || entity.cardId || 'no-id';
    const instanceId = entity.instanceId || 'no-instance';
    const type = entity.type || 'unknown';
    const loc = state?.players ? findEntityLocation(state, entity) : null;
    const owner = entity.ownerId || loc?.playerId || (state?.players ? getOwnerId(state, entity) : null) || 'unknown';
    const zone = loc
        ? (loc.host ? `attachment(host=${loc.host.name || loc.host.instanceId || 'unknown'})` : loc.zone)
        : 'unlocated';
    return `'${name}' [cardId=${cardId}, instanceId=${instanceId}, type=${type}, owner=${owner}, zone=${zone}]`;
}

function treeContainsNode(tree, targetNode) {
    if (!tree || !targetNode) return false;
    if (tree === targetNode) return true;
    if (Array.isArray(tree.children)) {
        for (let i = 0; i < tree.children.length; i++) {
            if (treeContainsNode(tree.children[i], targetNode)) return true;
        }
    }
    return false;
}

function resolveLogicTreeAbilityDiag(state, source, node, eventPayload, explicitAbility = null) {
    let resolved = explicitAbility;

    if (!resolved) {
        const abId =
            eventPayload?.sourceAbilityId ||
            eventPayload?.abilityId ||
            eventPayload?.eventContext?.chosenAbilityId ||
            eventPayload?.eventContext?.abilityId;
        if (abId) {
            resolved = EngineUtils.lookupCatalogAbility(state, abId, source);
        }
    }

    if (!resolved && Array.isArray(source?.abilities)) {
        for (let i = 0; i < source.abilities.length; i++) {
            const ab = source.abilities[i];
            if (!ab || typeof ab !== 'object') continue;
            if (treeContainsNode(ab.activation?.logicTree, node)) {
                resolved = ab;
                break;
            }
            if (Array.isArray(ab.effects)) {
                let matchedEffectTree = false;
                for (let gi = 0; gi < ab.effects.length; gi++) {
                    if (treeContainsNode(ab.effects[gi]?.logicTree, node)) {
                        matchedEffectTree = true;
                        break;
                    }
                }
                if (matchedEffectTree) {
                    resolved = ab;
                    break;
                }
            }
        }
    }

    if (resolved && typeof resolved === 'object') {
        return `'${resolved.name || 'Unnamed'}' (abilityId=${resolved.abilityId || 'unknown'})`;
    }
    const fallbackId =
        eventPayload?.sourceAbilityId ||
        eventPayload?.abilityId ||
        eventPayload?.eventContext?.abilityId ||
        'unknown';
    return `'Unknown' (abilityId=${fallbackId})`;
}

export class GameEngine {
    constructor(state) {
        this.state = state || {};
        EngineUtils.restoreAttachmentHostReferences(this.state);
        this.stack = [];
        this.processingDepth = 0;
        this._logDepth = 0;
        this.activeChainAbilities = new Set();

        this.debugConfig = this.state.debugConfig || { enableNearMisses: true };
        this.ACTION_REGISTRY = ACTION_REGISTRY;

        // Share frozen utility bundle directly; prototype holds direct-access methods
        this.utils = ALL_ENGINE_UTILS;
    }

    _isWatched(abilityId, entityId) {
        if (!this.debugConfig || this.debugConfig.suppressAll) return false;
        if (this.debugConfig.watchAbilities?.includes(abilityId)) return true;
        if (this.debugConfig.watchEntities?.includes(entityId)) return true;
        return false;
    }

    _logNearMiss(ability, entity, reason) {
        if (this.state?.isReconstructing) return;
        const aName = ability.name || ability.abilityId || 'Unnamed';
        const eName = entity.name || entity.instanceId || 'Entity';
        log(this.state, `[DEBUG] 🔍 '${aName}' on '${eName}' matched event, but failed: ${reason}`);
    }

    emit(eventType, payload) {
        const silent = Boolean(this.state?.isReconstructing);

        // Reset turn-scoped attack states on turn boundaries
        if (eventType === 'TURN_STARTING' || eventType === 'TURN_STARTED') {
            for (let pi = 0; pi < DEFAULT_PLAYER_IDS.length; pi++) {
                const player = this.state.players?.[DEFAULT_PLAYER_IDS[pi]];
                if (!player?.lines) continue;
                for (let li = 0; li < LINES.length; li++) {
                    const units = player.lines[LINES[li]];
                    if (!units) continue;
                    for (let ui = 0; ui < units.length; ui++) {
                        const u = units[ui];
                        u.attackedThisTurn = false;
                        if (u.attachments) {
                            for (let ai = 0; ai < u.attachments.length; ai++) {
                                u.attachments[ai].attackedThisTurn = false;
                            }
                        }
                    }
                }
            }
        }

        // Track attack occurrence on the source entity and its attachments
        if ((eventType === 'ATTACK' || eventType === 'ON_ATTACK') && payload?.source) {
            payload.source.attackedThisTurn = true;
            const atts = payload.source.attachments;
            if (atts) {
                for (let i = 0; i < atts.length; i++) {
                    atts[i].attackedThisTurn = true;
                }
            }
        }

        const meta = getEventMeta(eventType);

        if (!silent && meta.isPassive) {
            log(this.state, `[EVENT BUS] 🛡️ Routing passive event=${eventType} type=${meta.passiveType} source=${describeEntity(payload?.source)} target=${describeEntity(payload?.target)}`);
        }

        // Fast silent path for payload-driven gameplay events: scan board lines once for
        // GLOBAL/HOST listeners and reuse across WOULD_*, MODIFY_*, and * unless a trigger fires.
        if (silent && payload && !meta.isPhaseEvent && this.debugConfig?.suppressAll) {
            let listeners = undefined;

            const runFastStage = (stageEvent, stageMeta) => {
                const srcId = payload.source?.instanceId || null;
                const tgtId = (payload.target?.instanceId && payload.target.instanceId !== srcId)
                    ? payload.target.instanceId
                    : null;
                if (listeners === undefined) {
                    listeners = this._collectBoardNonPersonalListeners(srcId, tgtId);
                }
                const count = this._queueTriggersWithListeners(stageEvent, stageMeta, payload, srcId, tgtId, listeners);
                if (count > 0) {
                    listeners = undefined; // Board or payload targets may change during stack resolution
                    return this.processStack(count, stageEvent);
                }
                return false;
            };

            if (meta.canEmitWould) {
                const interceptCancelled = runFastStage(meta.wouldEvent, getEventMeta(meta.wouldEvent));
                if (interceptCancelled || payload.cancelled) {
                    payload.cancelled = true;
                    return { cancelled: true };
                }
            }

            if (meta.isEventRoot) {
                const modifyCancelled = runFastStage(meta.modifyEvent, getEventMeta(meta.modifyEvent));
                if (modifyCancelled || payload.cancelled) {
                    payload.cancelled = true;
                    return { cancelled: true };
                }
            }

            const rootCancelled = runFastStage(eventType, meta);
            const isCancelled = !meta.isUninterruptibleLifecycleEvent && (rootCancelled || !!payload.cancelled);
            if (isCancelled) payload.cancelled = true;
            return { cancelled: isCancelled };
        }

        if (meta.canEmitWould) {
            const wouldEvent = meta.wouldEvent;
            const addedTriggers = this.queueTriggers(wouldEvent, payload);

            let interceptCancelled = false;
            if (addedTriggers > 0) {
                if (!silent) {
                    log(this.state, `[EVENT BUS] ⚡ Stack resolved immediately for ${wouldEvent} due to interceptors.`);
                }
                interceptCancelled = this.processStack(addedTriggers, wouldEvent);
            }
            if (interceptCancelled || (payload && payload.cancelled)) {
                if (!silent) log(this.state, `[EVENT BUS] 🛑 Event ${eventType} was CANCELLED.`);
                if (payload) payload.cancelled = true;
                return { cancelled: true };
            }
        }

        if (meta.isEventRoot) {
            const modifyEvent = meta.modifyEvent;
            const modifyTriggers = this.queueTriggers(modifyEvent, payload);
            if (modifyTriggers > 0) {
                if (!silent) {
                    log(this.state, `[EVENT BUS] ⚡ Stack resolved immediately for ${modifyEvent}.`);
                }
                const modifyCancelled = this.processStack(modifyTriggers, modifyEvent);
                if (modifyCancelled || (payload && payload.cancelled)) {
                    if (payload) payload.cancelled = true;
                    return { cancelled: true };
                }
            }
        }

        const addedTriggers = this.queueTriggers(eventType, payload);
        let rootEventCancelled = false;

        if (addedTriggers > 0) {
            if (!silent) {
                log(this.state, `[EVENT BUS] ⚡ Stack resolved immediately for ${eventType}.`);
            }
            rootEventCancelled = this.processStack(addedTriggers, eventType);
        }

        const isCancelled = !meta.isUninterruptibleLifecycleEvent && (rootEventCancelled || !!(payload && payload.cancelled));
        if (isCancelled && payload) payload.cancelled = true;
        if (!silent && isCancelled) log(this.state, `[EVENT BUS] 🛑 Event ${eventType} was CANCELLED.`);

        return { cancelled: isCancelled };
    }

    _hasMatchingBoardListenerScope(ent, allowHost) {
        const abilities = ent?.abilities;
        if (!abilities || abilities.length === 0) return false;
        for (let i = 0; i < abilities.length; i++) {
            const scope = abilities[i]?.triggerScope;
            if (!scope || scope === 'PERSONAL') continue;
            if (scope === 'HOST') {
                if (allowHost) return true;
            } else {
                return true;
            }
        }
        return false;
    }

    _collectBoardNonPersonalListeners(checkedSourceId, checkedTargetId) {
        let listeners = null;

        for (let pi = 0; pi < DEFAULT_PLAYER_IDS.length; pi++) {
            const pId = DEFAULT_PLAYER_IDS[pi];
            const lines = this.state.players[pId]?.lines;
            if (!lines) continue;

            for (let li = 0; li < LINES.length; li++) {
                const units = lines[LINES[li]];
                if (!units || units.length === 0) continue;

                for (let ui = 0; ui < units.length; ui++) {
                    const unit = units[ui];
                    const uid = unit?.instanceId;
                    if (uid && uid !== checkedSourceId && uid !== checkedTargetId) {
                        if (this._hasMatchingBoardListenerScope(unit, false)) {
                            if (!listeners) listeners = [];
                            listeners.push(unit, pId);
                        }
                    }
                    const atts = unit?.attachments;
                    if (atts && atts.length > 0) {
                        const hostIsEventParticipant = Boolean(
                            uid && (uid === checkedSourceId || uid === checkedTargetId)
                        );
                        for (let ai = 0; ai < atts.length; ai++) {
                            const att = atts[ai];
                            const aid = att?.instanceId;
                            if (aid && aid !== checkedSourceId && aid !== checkedTargetId) {
                                if (this._hasMatchingBoardListenerScope(att, hostIsEventParticipant)) {
                                    if (!listeners) listeners = [];
                                    listeners.push(att, pId);
                                }
                            }
                        }
                    }
                }
            }
        }

        const equator = this.state.equator;
        if (equator && equator.length > 0) {
            const activePlayerId = this.state.activePlayerId;
            for (let i = 0; i < equator.length; i++) {
                const item = equator[i];
                const iid = item?.instanceId;
                if (iid && iid !== checkedSourceId && iid !== checkedTargetId) {
                    if (this._hasMatchingBoardListenerScope(item, false)) {
                        if (!listeners) listeners = [];
                        listeners.push(item, item.ownerId || activePlayerId);
                    }
                }
            }
        }

        return listeners;
    }

    _queueTriggersWithListeners(eventType, meta, payload, checkedSourceId, checkedTargetId, listeners) {
        let triggers = null;

        if (checkedSourceId) {
            const src = payload.source;
            triggers = this._evaluateTriggerMatch(
                src,
                src.ownerId || getOwnerId(this.state, src),
                eventType,
                meta,
                payload,
                triggers
            );
        }
        if (checkedTargetId) {
            const tgt = payload.target;
            triggers = this._evaluateTriggerMatch(
                tgt,
                tgt.ownerId || getOwnerId(this.state, tgt),
                eventType,
                meta,
                payload,
                triggers
            );
        }

        if (listeners) {
            for (let i = 0; i < listeners.length; i += 2) {
                triggers = this._evaluateTriggerMatch(
                    listeners[i],
                    listeners[i + 1],
                    eventType,
                    meta,
                    payload,
                    triggers
                );
            }
        }

        if (!triggers || triggers.length === 0) return 0;

        if (triggers.length > 1) {
            const activePlayerId = this.state.activePlayerId;
            triggers.sort((a, b) => {
                if (a.owner === activePlayerId && b.owner !== activePlayerId) return -1;
                if (a.owner !== activePlayerId && b.owner === activePlayerId) return 1;
                return 0;
            });
        }

        for (let i = triggers.length - 1; i >= 0; i--) {
            this.stack.push(triggers[i]);
        }

        return triggers.length;
    }

    queueTriggers(eventType, payload) {
        const meta = getEventMeta(eventType);
        let triggers = null;
        let checkedSourceId = null;
        let checkedTargetId = null;

        if (payload) {
            const src = payload.source;
            if (src && src.instanceId) {
                checkedSourceId = src.instanceId;
                triggers = this._evaluateTriggerMatch(
                    src,
                    src.ownerId || getOwnerId(this.state, src),
                    eventType,
                    meta,
                    payload,
                    triggers
                );
            }
            const tgt = payload.target;
            if (tgt && tgt.instanceId && tgt.instanceId !== checkedSourceId) {
                checkedTargetId = tgt.instanceId;
                triggers = this._evaluateTriggerMatch(
                    tgt,
                    tgt.ownerId || getOwnerId(this.state, tgt),
                    eventType,
                    meta,
                    payload,
                    triggers
                );
            }
        }

        for (let pi = 0; pi < DEFAULT_PLAYER_IDS.length; pi++) {
            const pId = DEFAULT_PLAYER_IDS[pi];
            const player = this.state.players[pId];
            if (!player?.lines) continue;

            for (let li = 0; li < LINES.length; li++) {
                const units = player.lines[LINES[li]];
                if (!units || units.length === 0) continue;

                for (let ui = 0; ui < units.length; ui++) {
                    const unit = units[ui];
                    const uid = unit?.instanceId;
                    if (uid && uid !== checkedSourceId && uid !== checkedTargetId) {
                        triggers = this._evaluateTriggerMatch(unit, pId, eventType, meta, payload, triggers);
                    }
                    const atts = unit?.attachments;
                    if (atts && atts.length > 0) {
                        for (let ai = 0; ai < atts.length; ai++) {
                            const att = atts[ai];
                            const aid = att?.instanceId;
                            if (aid && aid !== checkedSourceId && aid !== checkedTargetId) {
                                triggers = this._evaluateTriggerMatch(att, pId, eventType, meta, payload, triggers);
                            }
                        }
                    }
                }
            }
        }

        const equator = this.state.equator;
        if (equator && equator.length > 0) {
            for (let i = 0; i < equator.length; i++) {
                const item = equator[i];
                const iid = item?.instanceId;
                if (iid && iid !== checkedSourceId && iid !== checkedTargetId) {
                    triggers = this._evaluateTriggerMatch(
                        item,
                        item.ownerId || this.state.activePlayerId,
                        eventType,
                        meta,
                        payload,
                        triggers
                    );
                }
            }
        }

        if (!triggers || triggers.length === 0) return 0;

        if (triggers.length > 1) {
            const activePlayerId = this.state.activePlayerId;
            triggers.sort((a, b) => {
                if (a.owner === activePlayerId && b.owner !== activePlayerId) return -1;
                if (a.owner !== activePlayerId && b.owner === activePlayerId) return 1;
                return 0;
            });
        }

        for (let i = triggers.length - 1; i >= 0; i--) {
            this.stack.push(triggers[i]);
        }

        return triggers.length;
    }

    _triggerMatchesEvent(trigger, cleanEvt, ownerId, payload) {
        if (!trigger) return false;
        if (trigger === cleanEvt) return true;

        const cleanTrig = getUpperTrigger(trigger);
        if (cleanTrig === cleanEvt) return true;

        if ((cleanTrig === 'COMBAT_ENDED' && cleanEvt === 'ON_COMBAT_ENDED') ||
            (cleanTrig === 'ON_COMBAT_ENDED' && cleanEvt === 'COMBAT_ENDED')) {
            return true;
        }

        if (cleanEvt === 'ON_BE_PLAYED' && (
            cleanTrig === 'PLAY_OPTIONAL' ||
            cleanTrig === 'ON_PLAY_OPTIONAL' ||
            cleanTrig === 'ON_BE_PLAYED_OPTIONAL'
        )) {
            return true;
        }

        if (cleanEvt === 'WOULD_BE_PLAYED' && (
            cleanTrig === 'WOULD_PLAY_OPTIONAL' ||
            cleanTrig === 'WOULD_BE_PLAYED_OPTIONAL'
        )) {
            return true;
        }

        if (!payload?.playerId) return false;

        if (cleanTrig.startsWith('OWN_TURN_')) {
            return cleanTrig.slice(4) === cleanEvt && payload.playerId === ownerId;
        }
        if (cleanTrig.startsWith('OPP_TURN_')) {
            return cleanTrig.slice(4) === cleanEvt && payload.playerId !== ownerId;
        }

        return false;
    }

    _evaluateTriggerMatch(ent, ownerId, eventType, meta, payload, triggers) {
        // Backwards-compatibility if called directly by external code with 6-arg legacy signature
        if (meta instanceof Set) {
            const checkedEntities = meta;
            const legacyPayload = payload;
            const legacyTriggers = triggers;
            if (!ent || !ent.instanceId || checkedEntities.has(ent.instanceId)) return legacyTriggers;
            checkedEntities.add(ent.instanceId);
            this._evaluateTriggerMatch(ent, ownerId, eventType, getEventMeta(eventType), legacyPayload, legacyTriggers);
            return legacyTriggers;
        }

        if (!ent || !ent.instanceId) return triggers;

        let abilitiesToCheck = ent.abilities;
        if (payload) {
            if (payload._lkiSourceAbilities && payload.source?.instanceId === ent.instanceId) {
                abilitiesToCheck = payload._lkiSourceAbilities;
            } else if (payload._lkiTargetAbilities && payload.target?.instanceId === ent.instanceId) {
                abilitiesToCheck = payload._lkiTargetAbilities;
            }
        }

        if (!abilitiesToCheck || abilitiesToCheck.length === 0) return triggers;

        const cleanEvt = meta.cleanEvt;
        const isCombatEnded = meta.isCombatEnded;
        const isPhaseEvent = meta.isPhaseEvent;
        const isPassive = meta.isPassive;
        const suppressDebug = Boolean(this.debugConfig?.suppressAll || this.state?.isReconstructing);

        for (let i = 0; i < abilitiesToCheck.length; i++) {
            const ability = abilitiesToCheck[i];
            if (!ability) continue;

            // Fast path: check primary trigger without allocating `[trigger, ...additionalTriggers]`
            let matchedTrigger = null;
            if (this._triggerMatchesEvent(ability.trigger, cleanEvt, ownerId, payload)) {
                matchedTrigger = ability.trigger;
            } else if (ability.additionalTriggers && ability.additionalTriggers.length > 0) {
                for (let ti = 0; ti < ability.additionalTriggers.length; ti++) {
                    const extra = ability.additionalTriggers[ti];
                    if (this._triggerMatchesEvent(extra, cleanEvt, ownerId, payload)) {
                        matchedTrigger = extra;
                        break;
                    }
                }
            }
            if (!matchedTrigger) continue;

            const shouldLog = !suppressDebug && (
                this.debugConfig?.enableNearMisses ||
                this._isWatched(ability.abilityId, ent.instanceId)
            );

            const upperMatchedTrigger = getUpperTrigger(matchedTrigger);
            if (
                (upperMatchedTrigger === 'PLAY_OPTIONAL' ||
                    upperMatchedTrigger === 'ON_PLAY_OPTIONAL' ||
                    upperMatchedTrigger === 'ON_BE_PLAYED_OPTIONAL' ||
                    upperMatchedTrigger === 'WOULD_PLAY_OPTIONAL' ||
                    upperMatchedTrigger === 'WOULD_BE_PLAYED_OPTIONAL') &&
                payload?.eventContext?.chosenAbilityId !== ability.abilityId
            ) {
                if (shouldLog) this._logNearMiss(ability, ent, 'Optional play ability was not selected');
                continue;
            }

            if (this.activeChainAbilities.has(ability.instanceId)) {
                if (shouldLog) this._logNearMiss(ability, ent, 'Active chain loop prevented execution');
                continue;
            }

            let isValid = true;
            let rejectReason = '';
            const scope = ability.triggerScope || 'PERSONAL';

            if (
                scope === 'GLOBAL' &&
                meta.isZoneMovement &&
                payload?.target?.instanceId === ent.instanceId
            ) {
                if (shouldLog) this._logNearMiss(ability, ent, 'Global listener cannot trigger from its own zone-movement event');
                continue;
            }

            const eventEntity = (payload && !isPhaseEvent)
                ? (isPassive ? payload.target : payload.source)
                : null;

            if (eventType === 'ON_BE_PLAYED' && (ent.type === 'spell' || ent.type === 'boon')) {
                let playAbilityCount = 0;
                for (let pi = 0; pi < abilitiesToCheck.length; pi++) {
                    const a = abilitiesToCheck[pi];
                    if (a && (a.trigger === 'ON_BE_PLAYED' || a.additionalTriggers?.includes('ON_BE_PLAYED'))) {
                        playAbilityCount++;
                        if (playAbilityCount > 1) break;
                    }
                }

                if (playAbilityCount > 1 && payload?.eventContext?.chosenAbilityId !== ability.abilityId) {
                    if (shouldLog) this._logNearMiss(ability, ent, `Ability was not the selected option for this spell/boon.`);
                    continue;
                }
            }

            if (payload) {
                if (scope === 'PERSONAL') {
                    if (isPhaseEvent) {
                        const upperMatched = getUpperTrigger(matchedTrigger);
                        if (upperMatched.startsWith('OWN_TURN_')) {
                            if (payload.playerId !== ownerId) { isValid = false; rejectReason = 'Not own turn'; }
                        } else if (upperMatched.startsWith('OPP_TURN_')) {
                            if (payload.playerId === ownerId) { isValid = false; rejectReason = 'Not opponent turn'; }
                        } else if (payload.playerId && payload.playerId !== ownerId) {
                            isValid = false; rejectReason = 'Player ID mismatch for turn event';
                        }
                    } else if (isCombatEnded) {
                        const isSource = payload.source && payload.source.instanceId === ent.instanceId;
                        const isTarget = payload.target && payload.target.instanceId === ent.instanceId;
                        if (!isSource && !isTarget) {
                            isValid = false;
                            rejectReason = `Personal scope mismatch for COMBAT_ENDED (Entity is neither attacker nor defender)`;
                        }
                    } else {
                        if (!eventEntity || eventEntity.instanceId !== ent.instanceId) {
                            isValid = false;
                            if (shouldLog) {
                                rejectReason = `Personal scope mismatch (Event Entity: ${eventEntity?.name || eventEntity?.instanceId || 'None'})`;
                            }
                        }
                    }
                } else if (scope === 'GLOBAL') {
                    if (!isPhaseEvent) {
                        if (!eventEntity) {
                            isValid = false;
                            rejectReason = 'Global scope requires an event entity, none found';
                        } else {
                            const qt = ability.activation?.quickTargeting;
                            const pool = this.findEntitiesInScope(qt, ownerId, true);
                            let inScope = false;
                            for (let si = 0; si < pool.length; si++) {
                                if (pool[si].instanceId === eventEntity.instanceId) {
                                    inScope = true;
                                    break;
                                }
                            }
                            if (!inScope) {
                                isValid = false;
                                if (shouldLog) {
                                    rejectReason = `Event entity '${eventEntity.name}' not in Global QuickTargeting scope`;
                                }
                            }
                        }
                    }
                } else if (scope === 'HOST') {
                    if (!isPhaseEvent) {
                        const loc = findEntityLocation(this, ent);
                        if (!loc || loc.zone !== 'attachment' || !loc.host || !eventEntity || eventEntity.instanceId !== loc.host.instanceId) {
                            isValid = false;
                            if (shouldLog) {
                                rejectReason = `Host scope mismatch (Host: ${loc?.host?.name}, Event Entity: ${eventEntity?.name})`;
                            }
                        }
                    }
                }
            }

            // Orient payload so self is source and opponent is target for COMBAT_ENDED
            let triggerPayload = payload;
            if (isValid && isCombatEnded && payload) {
                const isTarget = payload.target && payload.target.instanceId === ent.instanceId;
                if (isTarget) {
                    triggerPayload = {
                        ...payload,
                        source: payload.target,
                        target: payload.source,
                        _lkiSourceAbilities: payload._lkiTargetAbilities,
                        _lkiTargetAbilities: payload._lkiSourceAbilities
                    };
                }
            }

            if (isValid && ability.activation?.logicTree && ability.activation?.method !== 'PLAYER_CHOICE') {
                let evalEntity = ent;
                if ((scope === 'GLOBAL' || scope === 'HOST') && eventEntity) {
                    evalEntity = eventEntity;
                }

                let evalLKI = null;
                if (triggerPayload) {
                    if (triggerPayload.source?.instanceId === evalEntity.instanceId) evalLKI = triggerPayload._lkiSourceAbilities;
                    if (triggerPayload.target?.instanceId === evalEntity.instanceId) evalLKI = triggerPayload._lkiTargetAbilities;
                }

                if (!this.evaluateLogicTree(ability.activation.logicTree, evalEntity, ent, triggerPayload, evalLKI, ability.paramX, ability)) {
                    isValid = false;
                    rejectReason = 'LogicTree evaluated to false';
                }
            }

            if (!isValid) {
                if (shouldLog) this._logNearMiss(ability, ent, rejectReason);
                continue;
            }

            if (!this.state?.isReconstructing) {
                const sideLabel = isPassive ? `[Passive/Target Side: ${meta.passiveType}]` : `[Active/Source Side]`;
                log(this.state, `    ↳ 🎯 Triggered '${ability.name}' abilityId=${ability.abilityId || 'unknown'} abilityInstanceId=${ability.instanceId || 'none'} on=${describeEntity(ent)} scope=${scope} event=${eventType} eventSource=${describeEntity(payload?.source)} eventTarget=${describeEntity(payload?.target)} eventEntity=${describeEntity(eventEntity)} ${sideLabel}`);
            }

            if (!triggers) triggers = [];
            triggers.push({ owner: ownerId || this.state.activePlayerId, source: ent, ability, payload: triggerPayload });
        }

        return triggers;
    }

    processStack(count, originatingEvent = null) {
        const isLifecycleModifier = typeof originatingEvent === 'string' &&
            (originatingEvent.startsWith('WOULD_') || originatingEvent.startsWith('MODIFY_'));
        const depthDelta = isLifecycleModifier ? 0 : 1;
        this.processingDepth = (this.processingDepth || 0) + depthDelta;
        let rootEventCancelled = false;
        const isUninterruptibleLifecycleEvent = originatingEvent === 'GAME_STARTING';
        const silent = Boolean(this.state?.isReconstructing);

        while (count > 0 && this.stack.length > 0) {
            const frame = this.stack.pop();
            count--;

            if (!isUninterruptibleLifecycleEvent && frame.payload && (frame.payload.cancelled || frame.payload.eventContext?.cancelled)) {
                if (!silent) {
                    log(this.state, `[Engine] Skipping trigger '${frame.ability.name}' because event cancelled.`);
                }
                rootEventCancelled = true;
                continue;
            }

            this.activeChainAbilities.add(frame.ability.instanceId);

            let livePayload = frame.payload;
            if (!livePayload) livePayload = {};

            if (livePayload?.eventContext && rootEventCancelled) {
                livePayload.eventContext.cancelled = true;
                livePayload.cancelled = true;
                this.activeChainAbilities.delete(frame.ability.instanceId);
                continue;
            }

            this.executeAbility(frame.ability, frame.source, livePayload, frame.owner, originatingEvent);
            this.activeChainAbilities.delete(frame.ability.instanceId);

            if (!isUninterruptibleLifecycleEvent && livePayload && (livePayload.cancelled || livePayload.eventContext?.cancelled)) {
                rootEventCancelled = true;
            }
        }

        this.processingDepth -= depthDelta;
        if (this.processingDepth <= 0) {
            this.activeChainAbilities.clear();
            this.processingDepth = 0;
        }

        return rootEventCancelled;
    }

    executeAbility(ability, source, eventPayload, ownerId, originatingEvent = null) {
        const silent = Boolean(this.state?.isReconstructing);
        const isSim = Boolean(this.state?.simulation);

        if (isSim && source?._cowPile) {
            const loc = findEntityLocation(this, source);
            const fresh = EngineUtils.cloneEntityFast(source, null);
            fresh._cowPile = false;
            if (loc && loc.array) loc.array[loc.index] = fresh;
            source = fresh;
        }

        if (ability === 'native_attack' || ability?.abilityId === 'native_attack') {
            if (source) {
                source.attackedThisTurn = true;
                const atts = source.attachments;
                if (atts) {
                    for (let i = 0; i < atts.length; i++) {
                        atts[i].attackedThisTurn = true;
                    }
                }
            }
            ability = {
                abilityId: 'native_attack',
                instanceId: 'native_attack_inst',
                name: 'Attack',
                trigger: 'MANUAL',
                cost: getAttackCost(this.state, source),
                effects: NATIVE_ATTACK_EFFECTS
            };
        }

        if (!silent) {
            log(this.state, `  ▶ [ABILITY] '${ability.name}' abilityId=${ability.abilityId || 'unknown'} abilityInstanceId=${ability.instanceId || 'none'} from=${describeEntity(source)} trigger=${ability.trigger || 'unknown'} eventSource=${describeEntity(eventPayload?.source)} eventTarget=${describeEntity(eventPayload?.target)}`);
        }

        try {
            if (!ability.effects || !Array.isArray(ability.effects)) {
                if (!silent) {
                    warn(this.state, `[Engine] Ability '${ability.name}' has no effects array. Skipping.`);
                }
                return;
            }

            ownerId = ownerId || source.ownerId || getOwnerId(this.state, source) || this.state.activePlayerId;
            if (!eventPayload) eventPayload = {};
            const paymentResult = this._checkAndPayCost(ability, source, ownerId, eventPayload);
            if (!paymentResult) {
                return;
            }

            const prevLogDepth = this._logDepth || 0;
            const logsAbilityFrame = ability.abilityId !== 'native_attack';
            if (logsAbilityFrame) {
                if (!isSim) {
                    const depth = prevLogDepth;
                    const eventTag = originatingEvent || ability.trigger || 'unknown';
                    const isTurnStarting = eventTag === 'TURN_STARTING';
                    const isAutoUpkeep = isTurnStarting || eventTag === 'GAME_STARTING';
                    const isManual = eventTag === 'MANUAL' || ability.trigger === 'MANUAL';
                    const actor = ownerId === 'player1' ? 'PLAYER1' : (ownerId === 'player2' ? 'PLAYER2' : 'SYSTEM');
                    const actorName = this.state.players?.[ownerId]?.name || (ownerId === 'player1' ? 'Player 1' : 'Opponent');
                    const turn = this.state.turnNumber ?? this.state.turn ?? 1;
                    const costLabel = paymentResult.costLabel || '';

                    this.state.history_log.push({
                        text: `✨ ${source.name || 'Entity'} ${isManual ? 'used' : 'triggered'} '${ability.name}'${costLabel ? ` (${costLabel})` : ''}.`,
                        depth,
                        turn,
                        actor,
                        actorName,
                        type: 'ABILITY',
                        sourceCard: {
                            instanceId: source.instanceId,
                            id: source.id,
                            cardId: source.cardId,
                            name: source.name || 'Entity',
                            type: source.type,
                            tribe: source.tribe
                        },
                        abilityId: ability.abilityId,
                        abilityName: ability.name,
                        triggerEvent: eventTag,
                        summary: isManual ? 'used' : 'triggered',
                        badge: costLabel,
                        badgeTone: 'neutral',
                        costPaid: paymentResult.costPaid,
                        isSubEvent: depth > 0 && !isAutoUpkeep,
                        isUpkeep: isAutoUpkeep,
                        _isTurnStartTrigger: isTurnStarting
                    });
                }
                this._logDepth = prevLogDepth + 1;
            }

            try {
                if (ability.trigger === 'MANUAL') {
                    const ActClass = ACTION_REGISTRY['ACT'];
                    if (ActClass) {
                        new ActClass({ source: source, eventContext: { abilityId: ability.abilityId } }).run(this);
                    }
                }

                const lockedTargets = acquireTargets(this.state, ability, source, eventPayload, ownerId);
                this._resolvePayloads(ability, source, eventPayload, ownerId, lockedTargets, originatingEvent);
            } finally {
                this._logDepth = prevLogDepth;
            }

        } catch (error) {
            console.error(
                `[Engine] CRITICAL ERROR executing ability '${ability?.name || 'Unknown'}' (abilityId=${ability?.abilityId || 'unknown'}) on Card ${formatEntityDiag(this.state, source)}:`,
                error
            );
        }
    }

    _formatTribeLabel(tribeKey) {
        if (!tribeKey) return '';
        const tribeMap = this.state.tribeCatalog ? getCatalogTribeMap(this.state.tribeCatalog) : null;
        const lower = String(tribeKey).toLowerCase();
        const match = tribeMap
            ? tribeMap.get(lower)
            : this.state.tribeCatalog?.find(
                tc => tc.id?.toLowerCase() === lower || tc.name?.toLowerCase() === lower
            );
        if (match?.name) return match.name;
        return String(tribeKey)
            .replace(/^tribe_/i, '')
            .split('_')
            .map(w => w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : '')
            .join(' ');
    }

    _checkAndPayCost(ability, source, ownerId, eventPayload) {
        const abilityKey = ability.instanceId;
        const limit = ability.triggerLimit || 'UNLIMITED';
        const isSim = Boolean(this.state?.simulation);

        const previousUses = this.state.abilityUses?.[abilityKey] || 0;

        const suppressDebug = Boolean(this.debugConfig?.suppressAll || this.state?.isReconstructing);
        const shouldLog = !suppressDebug && (
            this.debugConfig?.enableNearMisses ||
            this._isWatched(ability.abilityId, source.instanceId)
        );

        if (limit === 'ONCE_PER_ROUND' && previousUses >= 1) {
            if (shouldLog) this._logNearMiss(ability, source, `Limit reached (${limit})`);
            return false;
        }
        if (limit === 'TWICE_PER_ROUND' && previousUses >= 2) {
            if (shouldLog) this._logNearMiss(ability, source, `Limit reached (${limit})`);
            return false;
        }

        const p = this.state.players[ownerId];
        const cost = ability.cost || {};

        // Short-circuit ACTIVATE_FROM_HAND before scanning all zones via findEntityLocation
        let isHandAct = false;
        if (ability.passiveFlags && ability.passiveFlags.includes('ACTIVATE_FROM_HAND')) {
            const loc = findEntityLocation(this, source);
            isHandAct = Boolean(loc && (loc.zone === 'hand' || loc.zone === 'discard' || loc.zone === 'deck'));
        }

        if (ability.trigger === 'MANUAL' && !checkReadinessAffordability(this.state, source, cost, abilityKey, isHandAct)) {
            if (shouldLog) {
                const currentReadiness = Number.isNaN(Number(source.readiness)) ? 0 : Number(source.readiness);
                this._logNearMiss(ability, source, `Insufficient readiness (${currentReadiness})`);
            }
            return false;
        }

        const isReuseReadinessExempt = Boolean(
            cost.readinessCost &&
            cost.readinessCost !== 'NONE' &&
            cost.reuseIgnoresReadiness &&
            previousUses > 0
        );
        if (!cost.freeAction && !isHandAct && !isReuseReadinessExempt) {
            const readinessDelta = cost.readinessCost === 'EXHAUSTS'
                ? -2
                : (cost.readinessCost === 'UNREADIES' ? -1 : 0);
            if (readinessDelta < 0 && !EngineUtils.hasEngineFlag(this.state, source, 'TIRELESS')) {
                const rawReadiness = Number(source?.readiness);
                const currentReadiness = Number.isNaN(rawReadiness) ? 0 : rawReadiness;
                if (currentReadiness + readinessDelta < getReadinessFloor(this.state, source)) {
                    if (shouldLog) {
                        this._logNearMiss(ability, source, `Insufficient readiness (${currentReadiness})`);
                    }
                    return false;
                }
            }
        }

        const lifetimeUses = source.lifetimeAbilityUses?.[ability.abilityId] || 0;
        const escalateAmount = cost.escalates ? lifetimeUses : 0;

        const payment = evaluatePayment(this.state, p, source, cost, escalateAmount, false);
        if (!payment.success) {
            if (shouldLog) this._logNearMiss(ability, source, `Could not afford trigger cost`);
            if (!isSim && ability.trigger !== 'MANUAL') {
                const depth = this._logDepth || 0;
                const actor = ownerId === 'player1' ? 'PLAYER1' : (ownerId === 'player2' ? 'PLAYER2' : 'SYSTEM');
                const actorName = this.state.players?.[ownerId]?.name || (ownerId === 'player1' ? 'Player 1' : 'Opponent');
                this.state.history_log.push({
                    text: `⚠️ ${source.name} tried to trigger '${ability.name}', but lacked resources.`,
                    depth,
                    turn: this.state.turnNumber ?? this.state.turn ?? 1,
                    actor,
                    actorName,
                    type: 'ABILITY',
                    sourceCard: {
                        instanceId: source.instanceId,
                        id: source.id,
                        cardId: source.cardId,
                        name: source.name || 'Entity',
                        type: source.type,
                        tribe: source.tribe
                    },
                    abilityId: ability.abilityId,
                    abilityName: ability.name,
                    summary: 'lacked resources for',
                    badge: 'Unpaid',
                    badgeTone: 'neutral',
                    isSubEvent: depth > 0
                });
            }
            return false;
        }

        if (!this.state.abilityUses) this.state.abilityUses = {};
        this.state.abilityUses[abilityKey] = previousUses + 1;

        if (cost.escalates) {
            if (!source.lifetimeAbilityUses) source.lifetimeAbilityUses = {};
            source.lifetimeAbilityUses[ability.abilityId] = (source.lifetimeAbilityUses[ability.abilityId] || 0) + 1;
        }

        let readinessPaid = 'NONE';
        if (!cost.freeAction && !isHandAct && !isReuseReadinessExempt) {
            if (cost.readinessCost === 'EXHAUSTS') {
                source.readiness -= 2;
                readinessPaid = 'EXHAUSTS';
            } else if (cost.readinessCost === 'UNREADIES') {
                source.readiness -= 1;
                readinessPaid = 'UNREADIES';
            }

            source.readiness = Math.max(getReadinessFloor(this.state, source), source.readiness);
        }

        // Apply already-evaluated payment directly instead of re-running evaluatePayment via payCost
        if (payment.carnieDeduct > 0 && p.resources['Carnie']) {
            p.resources['Carnie'].current -= payment.carnieDeduct;
        }
        if (payment.tribeDeduct > 0 && p.resources[payment.entityTribe]) {
            p.resources[payment.entityTribe].current -= payment.tribeDeduct;
        }
        if (payment.pCost > 0 && source) {
            source.power -= payment.pCost;
        }

        if (isSim) {
            return { success: true, costLabel: '', costPaid: null };
        }

        const tribeLabel = this._formatTribeLabel(payment.entityTribe);
        const costParts = [];
        if (payment.tribeDeduct > 0) costParts.push(`${payment.tribeDeduct} ${tribeLabel || 'Tribe'}`);
        if (payment.carnieDeduct > 0) costParts.push(`${payment.carnieDeduct} Carnie`);
        if (payment.pCost > 0) costParts.push(`${payment.pCost} Power`);

        return {
            success: true,
            costLabel: costParts.join(' + '),
            costPaid: {
                carnie: payment.carnieDeduct || 0,
                tribe: payment.tribeDeduct || 0,
                tribeKey: payment.entityTribe || null,
                tribeLabel,
                power: payment.pCost || 0,
                readiness: readinessPaid
            }
        };
    }

    isAbilityUndoable(ability, source, ownerId = null, eventPayload = null) {
        const callingPlayerId = ownerId || getOwnerId(this.state, source) || this.state.activePlayerId;
        const getDrawTargetPool = group => {
            const zones = group.quickTargeting?.zones || ['FIELD'];
            const alignments = group.quickTargeting?.alignment || [];
            if (zones.length !== 1 || String(zones[0]).toUpperCase() !== 'DECK' ||
                alignments.length !== 1 || String(alignments[0]).toUpperCase() !== 'FRIENDLY' ||
                !['AUTO_FIRST', 'AUTO_LAST'].includes(group.targetMethod)) return null;

            const candidates = this.findEntitiesInScope(group.quickTargeting, callingPlayerId, false);
            return candidates.filter(candidate =>
                this.evaluateLogicTree(group.logicTree, candidate, source, eventPayload, null, ability.paramX, ability)
            );
        };
        const getRandomTargetCount = (group, parentPayload = null) => {
            if (parentPayload?.type === 'SUMMON') {
                const cardName = (parentPayload.cardId || '').toLowerCase();
                const summonCard = this.state.catalog?.find(card =>
                    card.id === parentPayload.cardId || card.name?.toLowerCase() === cardName
                );
                if (!summonCard) return null;
                const amount = Number(parentPayload.amount || 1);
                return Number.isFinite(amount) ? Math.max(0, Math.ceil(amount)) : null;
            }

            const zones = group.quickTargeting?.zones || ['FIELD'];
            const alignments = group.quickTargeting?.alignment || [];
            const canTargetEnemy = alignments.length === 0 || alignments.includes('ENEMY') || alignments.includes('ANY');
            if (canTargetEnemy && zones.some(zone => ['HAND', 'DECK'].includes(String(zone).toUpperCase()))) return null;

            const playersToCheck = alignments.length === 0 || alignments.includes('ANY')
                ? DEFAULT_PLAYER_IDS
                : [
                    ...(alignments.includes('FRIENDLY') ? [callingPlayerId] : []),
                    ...(alignments.includes('ENEMY') ? [callingPlayerId === 'player1' ? 'player2' : 'player1'] : [])
                ];
            const zoneNames = zones.map(zone => String(zone).toLowerCase());
            if (playersToCheck.some(playerId => {
                const player = this.state.players?.[playerId];
                if (!player) return true;
                if (zoneNames.includes('field') && !player.lines) return true;
                return PILE_NAMES.some(zone => zoneNames.includes(zone) && !Array.isArray(player[zone]));
            })) return null;

            const candidates = this.findEntitiesInScope(group.quickTargeting, callingPlayerId, false);
            try {
                return candidates.filter(candidate =>
                    this.evaluateLogicTree(group.logicTree, candidate, source, eventPayload, null, ability.paramX, ability)
                ).length;
            } catch {
                return null;
            }
        };

        return isUndoable(this.state, ability, { getDrawTargetPool, getRandomTargetCount });
    }

    _resolvePayloads(ability, source, eventPayload, ownerId, lockedTargets) {
        const effects = ability.effects;
        for (let index = 0; index < effects.length; index++) {
            const group = effects[index];
            if (!group || !Array.isArray(group.payloads) || group.payloads.length === 0) continue;

            let targets = lockedTargets[index] || [];

            if (group.targetMethod?.startsWith('AUTO_')) {
                const rawPool = this.findEntitiesInScope(group.quickTargeting, ownerId, false);
                let pool;
                if (group.logicTree) {
                    pool = [];
                    for (let i = 0; i < rawPool.length; i++) {
                        const ent = rawPool[i];
                        if (this.evaluateLogicTree(group.logicTree, ent, source, eventPayload, null, ability.paramX, ability)) {
                            pool.push(ent);
                        }
                    }
                } else {
                    pool = rawPool;
                }

                let targetCount = group.targetCountIsX
                    ? (ability.paramX !== undefined && ability.paramX !== null ? ability.paramX : (eventPayload?.paramX ?? 1))
                    : (group.targetCount !== undefined ? group.targetCount : 1);
                targetCount = Number(targetCount);
                if (isNaN(targetCount) || targetCount < 0) targetCount = 0;

                if (group.targetMethod === 'AUTO_ALL') targets = pool;
                else if (group.targetMethod === 'AUTO_RANDOM') {
                    if (pool.length > 1) {
                        this.state._irreversibleActionOccurred = true;
                        targets = prandomShuffle(this.state, pool.slice()).slice(0, targetCount);
                    } else {
                        targets = pool.slice(0, targetCount);
                    }
                }
                else if (group.targetMethod === 'AUTO_FIRST') targets = pool.slice(0, targetCount);
                else if (group.targetMethod === 'AUTO_LAST') targets = targetCount === 0 ? [] : pool.slice(-targetCount);
            }

            for (let pi = 0; pi < group.payloads.length; pi++) {
                const payload = group.payloads[pi];
                if (payload.type === 'ATTACK' && source) {
                    source.attackedThisTurn = true;
                    const atts = source.attachments;
                    if (atts) {
                        for (let ai = 0; ai < atts.length; ai++) {
                            atts[ai].attackedThisTurn = true;
                        }
                    }
                }

                const ActionClass = ACTION_REGISTRY[payload.type];
                if (ActionClass) {
                    for (let ti = 0; ti < targets.length; ti++) {
                        let currentTarget = targets[ti];

                        if ((payload.type === 'ATTACH' || payload.type === 'ATTACH_TO') && currentTarget.instanceId === source.instanceId) {
                            if (eventPayload?.abilityTargetId) {
                                const altTarget = resolveTargetById(this.state, eventPayload.abilityTargetId);
                                if (altTarget) currentTarget = altTarget;
                            }
                            if (currentTarget.instanceId === source.instanceId) continue;
                        }

                        const actionPayload = { ...payload };

                        if (payload.invertRoles) {
                            actionPayload.source = currentTarget;
                            actionPayload.target = source;
                        } else {
                            actionPayload.source = source;
                            actionPayload.target = currentTarget;
                        }

                        actionPayload.actingPlayerId = ownerId;
                        actionPayload.eventContext = eventPayload;
                        actionPayload.sourceAbilityId = ability.abilityId;
                        actionPayload.sourceAbilityOrigin = ability.origin;
                        actionPayload.targetMethod = group.targetMethod;
                        actionPayload.paramX = ability.paramX;

                        if (payload.type === 'CUSTOM_SCRIPT') {
                            actionPayload.sourceAbilityName = ability.name;
                            Object.defineProperty(actionPayload, '_abilitySource', {
                                value: source,
                                enumerable: false,
                                configurable: true
                            });
                        }

                        const action = new ActionClass(actionPayload);
                        action.run(this);
                    }
                }
            }
        }
    }

    findEntitiesInScope(qt, callingPlayerId, includeAttachments = false) {
        const pool = [];
        const oppId = callingPlayerId === 'player1' ? 'player2' : 'player1';

        const alignments = qt?.alignment;
        const checkFriendly = !alignments || alignments.length === 0 || alignments.includes('FRIENDLY') || alignments.includes('ANY');
        const checkEnemy = !alignments || alignments.length === 0 || alignments.includes('ENEMY') || alignments.includes('ANY');

        const zones = qt?.zones || ['FIELD'];
        const types = qt?.entityType;

        const includeField = zones.includes('FIELD');
        const includeEquator = includeField || zones.includes('EQUATOR');
        const includeHand = zones.includes('HAND');
        const includeDeck = zones.includes('DECK');
        const includeDiscard = zones.includes('DISCARD');
        const includeBanish = zones.includes('BANISH');

        const collectForPlayer = (pId) => {
            const p = this.state.players[pId];
            if (!p) return;

            if (includeField && p.lines) {
                for (let li = 0; li < LINES.length; li++) {
                    const units = p.lines[LINES[li]];
                    if (!units || units.length === 0) continue;
                    for (let ui = 0; ui < units.length; ui++) {
                        const u = units[ui];
                        pool.push(u);
                        if (includeAttachments && u.attachments && u.attachments.length > 0) {
                            for (let ai = 0; ai < u.attachments.length; ai++) {
                                pool.push(u.attachments[ai]);
                            }
                        }
                    }
                }
            }

            if (includeEquator && this.state.equator && this.state.equator.length > 0) {
                for (let ei = 0; ei < this.state.equator.length; ei++) {
                    const item = this.state.equator[ei];
                    if ((item.ownerId || getOwnerId(this.state, item)) === pId) {
                        pool.push(item);
                    }
                }
            }

            if (includeHand && p.hand) {
                for (let i = 0; i < p.hand.length; i++) pool.push(p.hand[i]);
            }
            if (includeDeck && p.deck) {
                for (let i = p.deck.length - 1; i >= 0; i--) pool.push(p.deck[i]);
            }
            if (includeDiscard && p.discard) {
                for (let i = 0; i < p.discard.length; i++) pool.push(p.discard[i]);
            }
            if (includeBanish && p.banish) {
                for (let i = 0; i < p.banish.length; i++) pool.push(p.banish[i]);
            }
        };

        if (checkFriendly) collectForPlayer(callingPlayerId);
        if (checkEnemy) collectForPlayer(oppId);

        if (!types || types.length === 0) return pool;

        const filtered = [];
        for (let i = 0; i < pool.length; i++) {
            const ent = pool[i];
            let entType = 'UNIT';
            if (ent.type === 'avatar') entType = 'AVATAR';
            else if (ent.type === 'equipment') entType = 'EQUIPMENT';
            else if (ent.type === 'artifact') entType = 'ARTIFACT';
            else if (ent.type === 'spell') entType = 'SPELL';
            else if (ent.type === 'boon') entType = 'BOON';
            else if (ent.type === 'buff') entType = 'BUFF';
            else if (ent.type === 'debuff') entType = 'DEBUFF';
            if (types.includes(entType)) filtered.push(ent);
        }
        return filtered;
    }

    evaluateLogicTree(node, entity, source, eventPayload, lkiAbilities = null, paramX = null, ability = null) {
        if (!node) return true;

        // Resolve paramX with fallback chain: passed paramX -> payload paramX -> source entity ability slot
        let resolvedParamX = paramX;
        if (resolvedParamX === null || resolvedParamX === undefined) {
            resolvedParamX = eventPayload?.paramX ?? eventPayload?.eventContext?.paramX ?? null;
        }
        if ((resolvedParamX === null || resolvedParamX === undefined) && source?.abilities) {
            const currentAbId = ability?.abilityId || eventPayload?.sourceAbilityId || eventPayload?.eventContext?.abilityId;
            let matchedAb = null;
            for (let i = 0; i < source.abilities.length; i++) {
                const a = source.abilities[i];
                if (currentAbId ? (a.abilityId === currentAbId || a.id === currentAbId) : (a.paramX !== null && a.paramX !== undefined)) {
                    matchedAb = a;
                    break;
                }
            }
            if (matchedAb && matchedAb.paramX !== undefined && matchedAb.paramX !== null) {
                resolvedParamX = matchedAb.paramX;
            }
        }

        if (node.type === 'group') {
            const children = node.children;
            if (!children || children.length === 0) return true;
            if (node.logicalOperator === 'OR') {
                for (let i = 0; i < children.length; i++) {
                    if (this.evaluateLogicTree(children[i], entity, source, eventPayload, lkiAbilities, resolvedParamX, ability)) {
                        return true;
                    }
                }
                return false;
            } else {
                for (let i = 0; i < children.length; i++) {
                    if (!this.evaluateLogicTree(children[i], entity, source, eventPayload, lkiAbilities, resolvedParamX, ability)) {
                        return false;
                    }
                }
                return true;
            }
        } else if (node.type === 'condition') {
            const context = node.context || 'EVAL_TARGET';
            let targetEnt = entity;
            const checkAttr = node.attribute;

            try {
                const getNumericConditionValue = () => {
                    if (node.valueIsX === true) {
                        if (resolvedParamX === null || resolvedParamX === undefined) return null;
                        const value = Number(resolvedParamX);
                        return Number.isFinite(value) ? value : null;
                    }
                    return Number(node.value);
                };

                if (context === 'EVENT') {
                    if (checkAttr === 'eventAbility') {
                        const searchVal = String(node.value).toLowerCase();
                        const abId = eventPayload?.grantedAbilityId || eventPayload?.sourceAbilityId || eventPayload?.abilityId || eventPayload?.eventContext?.abilityId;

                        let foundMatch = false;
                        if (abId) {
                            const lowerAbId = abId.toLowerCase();
                            if (lowerAbId === searchVal) foundMatch = true;
                            else if (this.state.abilityCatalog) {
                                const catIndex = getCatalogAbilityMap(this.state.abilityCatalog);
                                const catAb = catIndex
                                    ? (catIndex.byId.get(abId) || catIndex.byLowerName.get(lowerAbId))
                                    : this.state.abilityCatalog.find(ca => ca.abilityId === abId || ca.name?.toLowerCase() === lowerAbId);
                                if (catAb && catAb.name?.toLowerCase() === searchVal) foundMatch = true;
                            }
                        }
                        return node.operator === '==' ? foundMatch : !foundMatch;
                    }

                    if (checkAttr === 'isCombat') {
                        const eventVal = (eventPayload?.isCombat || eventPayload?.eventContext?.isCombat) ? 'true' : 'false';
                        const cmp = eventVal === String(node.value).toLowerCase();
                        return node.operator === '==' ? cmp : !cmp;
                    }

                    if (checkAttr === 'amount') {
                        let eventAmount = eventPayload?.amount;
                        if (eventAmount === undefined) eventAmount = eventPayload?.eventContext?.amount || 0;
                        const val = getNumericConditionValue();
                        if (val === null) return false;
                        if (node.operator === '==') return eventAmount === val;
                        if (node.operator === '!=') return eventAmount !== val;
                        if (node.operator === '>=') return eventAmount >= val;
                        if (node.operator === '<=') return eventAmount <= val;
                        if (node.operator === '>') return eventAmount > val;
                        if (node.operator === '<') return eventAmount < val;
                    }

                    return true;
                }

                if (context === 'HOST') {
                    const loc = findEntityLocation(this, entity);
                    if (loc && loc.zone === 'attachment' && loc.host) targetEnt = loc.host;
                    else return node.operator === '!=';
                } else if (context === 'EVENT_SOURCE') {
                    targetEnt = eventPayload?.source;
                    if (!targetEnt) return node.operator === '!=';
                } else if (context === 'EVENT_TARGET') {
                    targetEnt = eventPayload?.target;
                    if (!targetEnt) return node.operator === '!=';
                } else if (context === 'ABILITY_SOURCE') {
                    targetEnt = source;
                }

                if (!targetEnt) {
                    return node.operator === '!=';
                }

                const attrDef = ATTRIBUTE_MANIFEST[checkAttr];
                if (attrDef && attrDef.domain === 'ENTITY' && !attrDef.allowedTypes.includes('ALL')) {
                    const tType = targetEnt.type ? targetEnt.type.toUpperCase() : 'UNIT';
                    if (!attrDef.allowedTypes.includes(tType)) {
                        return node.operator === '!=';
                    }
                }

                if (checkAttr === 'tribe') {
                    const tribeMap = this.state.tribeCatalog ? getCatalogTribeMap(this.state.tribeCatalog) : null;
                    const normalizeTribeKey = (raw) =>
                        String(raw || '')
                            .trim()
                            .toLowerCase()
                            .replace(/^tribe_/, '')
                            .replace(/[\s_]+/g, '');
                    const resolveTribeKey = (val) => {
                        if (!val) return 'generic';
                        const s = String(val).trim().toLowerCase();
                        if (!s) return 'generic';

                        let match = null;
                        if (tribeMap) {
                            const stripped = s.replace(/^tribe_/, '');
                            match = tribeMap.get(s) || tribeMap.get(stripped) || tribeMap.get(`tribe_${stripped}`);
                        } else if (Array.isArray(this.state.tribeCatalog)) {
                            const slug = normalizeTribeKey(s);
                            match = this.state.tribeCatalog.find(
                                tc => normalizeTribeKey(tc?.id) === slug || normalizeTribeKey(tc?.name) === slug
                            );
                        }

                        if (match) {
                            return normalizeTribeKey(match.name || match.id);
                        }
                        return normalizeTribeKey(s);
                    };
                    const tribeVal = resolveTribeKey(targetEnt.tribe);
                    const compareVal = resolveTribeKey(node.value);
                    return node.operator === '==' ? tribeVal === compareVal : tribeVal !== compareVal;
                }

                let entVal;
                if (checkAttr === 'entity') {
                    let isMatch = false;
                    if (node.value === 'SELF') isMatch = (targetEnt.instanceId === source?.instanceId);
                    else if (node.value === 'AVATAR') isMatch = (targetEnt.type === 'avatar');
                    else if (node.value === 'UNIT') isMatch = (targetEnt.type === 'unit');
                    else if (node.value === 'BOON') isMatch = (targetEnt.type === 'boon');
                    else if (node.value === 'EQUIPMENT') isMatch = (targetEnt.type === 'equipment');
                    else if (node.value === 'ARTIFACT') isMatch = (targetEnt.type === 'artifact');
                    else if (node.value === 'SPELL') isMatch = (targetEnt.type === 'spell');

                    return node.operator === '==' ? isMatch : !isMatch;
                }
                else if (checkAttr === 'family') entVal = targetEnt.family || '';
                else if (checkAttr === 'genus') entVal = targetEnt.genus || '';
                else if (checkAttr === 'cost') entVal = typeof targetEnt.cost === 'object' ? (targetEnt.cost.tribeAmount || targetEnt.cost.carnie || targetEnt.cost.tent || 0) : (targetEnt.cost || 0);
                else if (checkAttr === 'power') entVal = targetEnt.power || 0;
                else if (checkAttr === 'health') entVal = targetEnt.health || 0;
                else if (checkAttr === 'maxHealth') entVal = targetEnt.maxHealth || 0;
                else if (checkAttr === 'strength') entVal = targetEnt.strength || 0;
                else if (checkAttr === 'armor') entVal = targetEnt.armor || 0;
                else if (checkAttr === 'readiness') entVal = targetEnt.readiness || 0;
                else if (checkAttr === 'acts') entVal = targetEnt.acts || 0;
                else if (checkAttr === 'maxActs') entVal = targetEnt.maxActs || 0;
                else if (checkAttr === 'line') entVal = targetEnt.line || targetEnt.defaultLine || 'mid';
                else if (checkAttr === 'zone') {
                    const loc = findEntityLocation(this, targetEnt);
                    entVal = loc ? loc.zone.toUpperCase() : 'UNKNOWN';
                    if (FIELD_ZONE_UPPER_SET.has(entVal)) {
                        entVal = 'FIELD';
                    }
                }
                else if (checkAttr === 'alignment') {
                    const entOwner = getOwnerId(this.state, targetEnt);
                    const sourceOwner = getOwnerId(this.state, source) || this.state.activePlayerId;
                    entVal = entOwner === sourceOwner ? 'FRIENDLY' : 'ENEMY';
                }
                else if (checkAttr === 'hasAbility') {
                    const searchVal = String(node.value).toLowerCase();
                    const abs = lkiAbilities || targetEnt.abilities || [];
                    const catIndex = this.state.abilityCatalog ? getCatalogAbilityMap(this.state.abilityCatalog) : null;
                    let hasAb = false;
                    for (let i = 0; i < abs.length; i++) {
                        const a = abs[i];
                        if (typeof a === 'string') {
                            if (a.toLowerCase() === searchVal) { hasAb = true; break; }
                            const catAb = catIndex
                                ? catIndex.byId.get(a)
                                : this.state.abilityCatalog?.find(ca => ca.abilityId === a);
                            if (catAb && catAb.name && catAb.name.toLowerCase() === searchVal) { hasAb = true; break; }
                        } else if (a.abilityId === node.value || (a.name && a.name.toLowerCase() === searchVal)) {
                            hasAb = true;
                            break;
                        }
                    }

                    const hasEffect = !hasAb && targetEnt.activeEffects?.some(e =>
                        e.type === 'GRANT_ABILITY' &&
                        (e.grantedAbilityId === node.value ||
                            (e.grantedAbilityId && e.grantedAbilityId.toLowerCase() === searchVal))
                    );

                    entVal = !!(hasAb || hasEffect);
                    return node.operator === '==' ? entVal : !entVal;
                }
                else if (checkAttr === 'customScript') {
                    let manualTarget = null;
                    const rawScript = String(node.value);
                    try {
                        let fn = COMPILED_SCRIPT_CACHE.get(rawScript);
                        if (!fn) {
                            const cleanScript = rawScript.replace(/\\\[/g, '[').replace(/\\\]/g, ']').replace(/\\_/g, '_');
                            fn = new Function('target', 'source', 'manualTarget', 'state', 'eventPayload', 'engine', 'paramX', '"use strict";\n' + cleanScript);
                            COMPILED_SCRIPT_CACHE.set(rawScript, fn);
                        }

                        const tunneledTargetId = eventPayload?.abilityTargetId || eventPayload?.eventContext?.abilityTargetId;
                        if (tunneledTargetId) {
                            manualTarget = resolveTargetById(this.state, tunneledTargetId);
                        } else if (eventPayload?.target) {
                            manualTarget = eventPayload.target;
                        }

                        // Ensure attachment `.host` back-links are current on state and script references
                        EngineUtils.restoreAttachmentHostReferences(this.state);
                        EngineUtils.syncAttachmentHost(this.state, targetEnt);
                        EngineUtils.syncAttachmentHost(this.state, source);
                        EngineUtils.syncAttachmentHost(this.state, manualTarget);

                        const safeState = createReadOnlyProxy(this.state);
                        const safeTarget = createReadOnlyProxy(targetEnt);
                        const safeSource = createReadOnlyProxy(source);
                        const safeManualTarget = createReadOnlyProxy(manualTarget);
                        const safeEventPayload = createReadOnlyProxy(eventPayload);
                        const safeEngine = createReadOnlyProxy(this);

                        const result = fn(safeTarget, safeSource, safeManualTarget, safeState, safeEventPayload, safeEngine, resolvedParamX);

                        return node.operator === '==' ? !!result : !result;
                    } catch (e) {
                        const abilityDiag = resolveLogicTreeAbilityDiag(this.state, source, node, eventPayload, ability);
                        console.error(
                            `[Engine] Custom script condition error on Card ${formatEntityDiag(this.state, source)} | ` +
                            `Ability ${abilityDiag} | Context=${context} | ` +
                            `Target=${formatEntityDiag(this.state, targetEnt)}` +
                            `${manualTarget ? ` | ManualTarget=${formatEntityDiag(this.state, manualTarget)}` : ''}\n` +
                            `Script: ${rawScript.trim()}`,
                            e
                        );
                        return node.operator === '!=';
                    }
                }
                else if (checkAttr === 'isAttacking') {
                    if (eventPayload && eventPayload.eventContext && eventPayload.eventContext.combatAttackerId) {
                        entVal = eventPayload.eventContext.combatAttackerId === targetEnt.instanceId ? 'true' : 'false';
                    } else {
                        entVal = 'false';
                    }
                }
                else if (checkAttr === 'hasAttackedThisTurn') {
                    entVal = (targetEnt && targetEnt.attackedThisTurn) ? 'true' : 'false';
                }

                if (typeof entVal === 'string') {
                    const cmp = entVal.toLowerCase() === String(node.value).toLowerCase();
                    return node.operator === '==' ? cmp : !cmp;
                } else {
                    const val = getNumericConditionValue();
                    if (val === null) return false;
                    if (node.operator === '==') return entVal === val;
                    if (node.operator === '!=') return entVal !== val;
                    if (node.operator === '>=') return entVal >= val;
                    if (node.operator === '<=') return entVal <= val;
                    if (node.operator === '>') return entVal > val;
                    if (node.operator === '<') return entVal < val;
                }
            } catch (e) {
                const abilityDiag = resolveLogicTreeAbilityDiag(this.state, source, node, eventPayload, ability);
                console.error(
                    `[Engine] LogicTree condition error on Card ${formatEntityDiag(this.state, source)} | ` +
                    `Ability ${abilityDiag} | Context=${context}, Attribute=${checkAttr || 'unknown'}, Operator=${node.operator || 'unknown'} | ` +
                    `Target=${formatEntityDiag(this.state, targetEnt)}:`,
                    e
                );
                return node.operator === '!=';
            }
        }
        return true;
    }
}

// Mount ALL_ENGINE_UTILS onto GameEngine.prototype once at module load instead of
// copying ~30 properties onto `this` on every `new GameEngine(state)` instantiation.
for (const [key, val] of Object.entries(ALL_ENGINE_UTILS)) {
    if (!(key in GameEngine.prototype)) {
        GameEngine.prototype[key] = val;
    }
}

export * from './utils.js';
export * from './state.js';
export * from './targeting.js';
export * from './flow.js';