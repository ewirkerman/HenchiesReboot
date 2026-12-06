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
    hasEngineFlag,
    getOwnerId,
    getAvatar,
    resolveResourceKey,
    LINES,
    evaluatePayment,
    canAffordCost,
    payCost,
    getAttackCost,
    moveEntity,
    isUndoable,
    acquireTargets,
    resolveTargetById,
    checkReadinessAffordability,
    getReadinessFloor,
    updateAbilityLevel
} = ALL_ENGINE_UTILS;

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
        set(target, prop, value) {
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

function isZoneMovementEvent(eventType) {
    const eventName = String(eventType).replace(/^(WOULD|MODIFY|ON)_/, '');
    return Object.entries(ACTION_MANIFEST).some(([action, manifest]) =>
        manifest.endZone && (action === eventName || manifest.passiveType === eventName)
    );
}

function describeEntity(entity) {
    if (!entity) return 'none';
    return `${entity.name || 'Unknown'}#${entity.instanceId || entity.id || 'no-id'}`;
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

        // 1. Mount full utility suite under engine.utils (e.g., engine.utils.isEntityOnBoard)
        this.utils = { ...ALL_ENGINE_UTILS };

        // 2. Also mount utilities directly onto engine for direct access (e.g., engine.isEntityOnBoard, engine.moveEntity)
        Object.assign(this, ALL_ENGINE_UTILS);
    }

    _isWatched(abilityId, entityId) {
        if (!this.debugConfig) return false;
        if (this.debugConfig.watchAbilities?.includes(abilityId)) return true;
        if (this.debugConfig.watchEntities?.includes(entityId)) return true;
        return false;
    }

    _logNearMiss(ability, entity, reason) {
        const aName = ability.name || ability.abilityId || 'Unnamed';
        const eName = entity.name || entity.instanceId || 'Entity';
        log(this.state, `[DEBUG] 🔍 '${aName}' on '${eName}' matched event, but failed: ${reason}`);
    }

    emit(eventType, payload) {
        // Reset turn-scoped attack states on turn boundaries
        if (eventType === 'TURN_STARTING' || eventType === 'TURN_STARTED') {
            for (const pId of ['player1', 'player2']) {
                const player = this.state.players?.[pId];
                if (player?.lines) {
                    for (const line of LINES) {
                        player.lines[line]?.forEach(u => {
                            u.attackedThisTurn = false;
                            if (u.attachments) {
                                u.attachments.forEach(att => { att.attackedThisTurn = false; });
                            }
                        });
                    }
                }
            }
        }

        // Track attack occurrence on the source entity and its attachments
        if ((eventType === 'ATTACK' || eventType === 'ON_ATTACK') && payload?.source) {
            payload.source.attackedThisTurn = true;
            if (payload.source.attachments) {
                payload.source.attachments.forEach(att => { att.attackedThisTurn = true; });
            }
        }

        let isPassiveLog = false;
        let matchedPassiveType = null;
        for (const manifest of [...Object.values(ACTION_MANIFEST), ...Object.values(EVENT_MANIFEST)]) {
            if (manifest.passiveType && (eventType === manifest.passiveType || eventType.endsWith(`_${manifest.passiveType}`))) {
                isPassiveLog = true;
                matchedPassiveType = manifest.passiveType;
                break;
            }
        }

        if (isPassiveLog) {
            log(this.state, `[EVENT BUS] 🛡️ Routing passive event=${eventType} type=${matchedPassiveType} source=${describeEntity(payload?.source)} target=${describeEntity(payload?.target)}`);
        }

        const isUninterruptibleLifecycleEvent = eventType === 'GAME_STARTING';
        if (!isUninterruptibleLifecycleEvent && !eventType.startsWith('WOULD_') && !eventType.startsWith('MODIFY_') && !eventType.startsWith('ON_')) {
            const wouldEvent = `WOULD_${eventType}`;
            const addedTriggers = this.queueTriggers(wouldEvent, payload);

            let interceptCancelled = false;
            if (addedTriggers > 0) {
                log(this.state, `[EVENT BUS] ⚡ Stack resolved immediately for ${wouldEvent} due to interceptors.`);
                interceptCancelled = this.processStack(addedTriggers, wouldEvent);
            }
            if (interceptCancelled || (payload && payload.cancelled)) {
                log(this.state, `[EVENT BUS] 🛑 Event ${eventType} was CANCELLED.`);
                if (payload) payload.cancelled = true;
                return { cancelled: true };
            }
        }

        const isEventRoot = [...Object.entries(ACTION_MANIFEST), ...Object.entries(EVENT_MANIFEST)].some(([eventName, manifest]) => (
            eventName === eventType || manifest.passiveType === eventType
        ));
        if (isEventRoot) {
            const modifyEvent = `MODIFY_${eventType}`;
            const modifyTriggers = this.queueTriggers(modifyEvent, payload);
            if (modifyTriggers > 0) {
                log(this.state, `[EVENT BUS] ⚡ Stack resolved immediately for ${modifyEvent}.`);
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
            log(this.state, `[EVENT BUS] ⚡ Stack resolved immediately for ${eventType}.`);
            rootEventCancelled = this.processStack(addedTriggers, eventType);
        }

        const isCancelled = !isUninterruptibleLifecycleEvent && (rootEventCancelled || !!(payload && payload.cancelled));
        if (isCancelled && payload) payload.cancelled = true;
        if (isCancelled) log(this.state, `[EVENT BUS] 🛑 Event ${eventType} was CANCELLED.`);

        return { cancelled: isCancelled };
    }

    queueTriggers(eventType, payload) {
        const triggers = [];
        const checkedEntities = new Set();

        if (payload) {
            if (payload.source) this._evaluateTriggerMatch(payload.source, payload.source.ownerId || getOwnerId(this.state, payload.source), eventType, payload, checkedEntities, triggers);
            if (payload.target) this._evaluateTriggerMatch(payload.target, payload.target.ownerId || getOwnerId(this.state, payload.target), eventType, payload, checkedEntities, triggers);
        }

        for (const pId of ['player1', 'player2']) {
            const player = this.state.players[pId];
            for (const line of LINES) {
                if (!player.lines[line]) continue;
                for (const unit of player.lines[line]) {
                    this._evaluateTriggerMatch(unit, pId, eventType, payload, checkedEntities, triggers);
                    if (unit.attachments) {
                        unit.attachments.forEach(att => this._evaluateTriggerMatch(att, pId, eventType, payload, checkedEntities, triggers));
                    }
                }
            }
        }

        if (this.state.equator) {
            for (const item of this.state.equator) {
                this._evaluateTriggerMatch(item, item.ownerId || this.state.activePlayerId, eventType, payload, checkedEntities, triggers);
            }
        }

        if (triggers.length === 0) return 0;

        triggers.sort((a, b) => {
            if (a.owner === this.state.activePlayerId && b.owner !== this.state.activePlayerId) return -1;
            if (a.owner !== this.state.activePlayerId && b.owner === this.state.activePlayerId) return 1;
            return 0;
        });

        let addedCount = 0;
        triggers.reverse().forEach(t => {
            this.stack.push(t);
            addedCount++;
        });

        return addedCount;
    }

    _triggerMatchesEvent(trigger, eventType, ownerId, payload) {
        if (!trigger || !eventType) return false;

        const cleanTrig = String(trigger).toUpperCase();
        const cleanEvt = String(eventType).toUpperCase();

        if (cleanTrig === cleanEvt) return true;

        if ((cleanTrig === 'COMBAT_ENDED' && cleanEvt === 'ON_COMBAT_ENDED') ||
            (cleanTrig === 'ON_COMBAT_ENDED' && cleanEvt === 'COMBAT_ENDED')) {
            return true;
        }

        if (!payload?.playerId) return false;

        if (cleanTrig.startsWith('OWN_TURN_')) {
            return cleanTrig.replace('OWN_', '') === cleanEvt && payload.playerId === ownerId;
        }
        if (cleanTrig.startsWith('OPP_TURN_')) {
            return cleanTrig.replace('OPP_', '') === cleanEvt && payload.playerId !== ownerId;
        }

        return false;
    }

    _evaluateTriggerMatch(ent, ownerId, eventType, payload, checkedEntities, triggers) {
        if (!ent || !ent.instanceId || checkedEntities.has(ent.instanceId)) return;
        checkedEntities.add(ent.instanceId);

        let abilitiesToCheck = ent.abilities || [];
        if (payload) {
            if (payload.source && payload.source.instanceId === ent.instanceId && payload._lkiSourceAbilities) {
                abilitiesToCheck = payload._lkiSourceAbilities;
            }
            if (payload.target && payload.target.instanceId === ent.instanceId && payload._lkiTargetAbilities) {
                abilitiesToCheck = payload._lkiTargetAbilities;
            }
        }

        if (!abilitiesToCheck || abilitiesToCheck.length === 0) return;

        const isCombatEnded = eventType.includes('COMBAT_ENDED');

        for (const ability of abilitiesToCheck) {
            const allTriggers = [ability.trigger, ...(ability.additionalTriggers || [])];

            const matchedTrigger = allTriggers.find(trigger => this._triggerMatchesEvent(trigger, eventType, ownerId, payload));
            if (!matchedTrigger) continue;

            const isWatched = this._isWatched(ability.abilityId, ent.instanceId);
            const shouldLog = (this.debugConfig?.enableNearMisses || isWatched) && !this.debugConfig?.suppressAll;

            if (this.activeChainAbilities.has(ability.instanceId)) {
                if (shouldLog) this._logNearMiss(ability, ent, 'Active chain loop prevented execution');
                continue;
            }

            let isValid = true;
            let rejectReason = '';
            const scope = ability.triggerScope || 'PERSONAL';

            if (
                scope === 'GLOBAL' &&
                isZoneMovementEvent(eventType) &&
                payload?.target?.instanceId === ent.instanceId
            ) {
                if (shouldLog) this._logNearMiss(ability, ent, 'Global listener cannot trigger from its own zone-movement event');
                continue;
            }

            let isPassive = false;
            let isPhaseEvent = eventType.includes('TURN_') || eventType === 'GAME_STARTING';
            let foundPassiveType = null;

            for (const manifest of [
                ...Object.values(ACTION_MANIFEST),
                ...Object.values(EVENT_MANIFEST)
            ]) {
                if (manifest.passiveType && (eventType === manifest.passiveType || eventType.endsWith(`_${manifest.passiveType}`))) {
                    isPassive = true;
                    foundPassiveType = manifest.passiveType;
                    break;
                }
            }

            let eventEntity = null;
            if (payload && !isPhaseEvent) {
                eventEntity = isPassive ? payload.target : payload.source;
            }

            if (eventType === 'ON_BE_PLAYED' && (ent.type === 'spell' || ent.type === 'boon')) {
                const playAbilities = abilitiesToCheck.filter(a =>
                    a.trigger === 'ON_BE_PLAYED' || a.additionalTriggers?.includes('ON_BE_PLAYED')
                );

                if (playAbilities.length > 1 && payload?.eventContext?.chosenAbilityId !== ability.abilityId) {
                    if (shouldLog) this._logNearMiss(ability, ent, `Ability was not the selected option for this spell/boon.`);
                    continue;
                }
            }

            if (payload) {
                if (scope === 'PERSONAL') {
                    if (isPhaseEvent) {
                        if (matchedTrigger?.startsWith('OWN_TURN_')) {
                            if (payload.playerId !== ownerId) { isValid = false; rejectReason = 'Not own turn'; }
                        } else if (matchedTrigger?.startsWith('OPP_TURN_')) {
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
                            rejectReason = `Personal scope mismatch (Event Entity: ${eventEntity?.name || eventEntity?.instanceId || 'None'})`;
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
                            if (!pool.some(p => p.instanceId === eventEntity?.instanceId)) {
                                isValid = false;
                                rejectReason = `Event entity '${eventEntity.name}' not in Global QuickTargeting scope`;
                            }
                        }
                    }
                } else if (scope === 'HOST') {
                    if (!isPhaseEvent) {
                        const loc = findEntityLocation(this, ent);
                        if (!loc || loc.zone !== 'attachment' || !loc.host || !eventEntity || eventEntity.instanceId !== loc.host.instanceId) {
                            isValid = false;
                            rejectReason = `Host scope mismatch (Host: ${loc?.host?.name}, Event Entity: ${eventEntity?.name})`;
                        }
                    }
                }
            }

            // Orient payload so self is source and opponent is target for COMBAT_ENDED
            let triggerPayload = payload;
            if (isCombatEnded && payload) {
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

                // Explicitly pass ability.paramX to evaluateLogicTree
                if (!this.evaluateLogicTree(ability.activation.logicTree, evalEntity, ent, triggerPayload, evalLKI, ability.paramX)) {
                    isValid = false;
                    rejectReason = 'LogicTree evaluated to false';
                }
            }

            if (!isValid) {
                if (shouldLog) this._logNearMiss(ability, ent, rejectReason);
                continue;
            }

            const eId = ent.instanceId || ent.id || 'none';
            const sideLabel = isPassive ? `[Passive/Target Side: ${foundPassiveType}]` : `[Active/Source Side]`;
            log(this.state, `    ↳ 🎯 Triggered '${ability.name}' abilityId=${ability.abilityId || 'unknown'} abilityInstanceId=${ability.instanceId || 'none'} on=${describeEntity(ent)} scope=${scope} event=${eventType} eventSource=${describeEntity(payload?.source)} eventTarget=${describeEntity(payload?.target)} eventEntity=${describeEntity(eventEntity)} ${sideLabel}`);

            triggers.push({ owner: ownerId || this.state.activePlayerId, source: ent, ability, payload: triggerPayload });
        }
    }

    processStack(count, originatingEvent = null) {
        const isLifecycleModifier = typeof originatingEvent === 'string' &&
            (originatingEvent.startsWith('WOULD_') || originatingEvent.startsWith('MODIFY_'));
        const depthDelta = isLifecycleModifier ? 0 : 1;
        this.processingDepth = (this.processingDepth || 0) + depthDelta;
        let rootEventCancelled = false;
        const isUninterruptibleLifecycleEvent = originatingEvent === 'GAME_STARTING';

        while (count > 0 && this.stack.length > 0) {
            const frame = this.stack.pop();
            count--;

            if (!isUninterruptibleLifecycleEvent && frame.payload && (frame.payload.cancelled || frame.payload.eventContext?.cancelled)) {
                log(this.state, `[Engine] Skipping trigger '${frame.ability.name}' because event cancelled.`);
                rootEventCancelled = true;
                continue;
            }

            this.activeChainAbilities.add(frame.ability.instanceId);

            let livePayload = frame.payload;
            if (!livePayload) livePayload = {};

            if (livePayload?.eventContext && rootEventCancelled) {
                livePayload.eventContext.cancelled = true;
                livePayload.cancelled = true;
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
        if (ability === 'native_attack' || ability?.abilityId === 'native_attack') {
            if (source) {
                source.attackedThisTurn = true;
                if (source.attachments) {
                    source.attachments.forEach(att => { att.attackedThisTurn = true; });
                }
            }
            ability = {
                abilityId: 'native_attack',
                instanceId: 'native_attack_inst',
                name: 'Attack',
                trigger: 'MANUAL',
                cost: getAttackCost(this.state, source),
                effects: [{ targetMethod: 'EVENT_TARGET', payloads: [{ type: 'ATTACK' }] }]
            };
        }

        log(this.state, `  ▶ [ABILITY] '${ability.name}' abilityId=${ability.abilityId || 'unknown'} abilityInstanceId=${ability.instanceId || 'none'} from=${describeEntity(source)} trigger=${ability.trigger || 'unknown'} eventSource=${describeEntity(eventPayload?.source)} eventTarget=${describeEntity(eventPayload?.target)}`);
        try {
            if (!ability.effects || !Array.isArray(ability.effects)) {
                warn(this.state, `[Engine] Ability '${ability.name}' has no effects array. Skipping.`);
                return;
            }

            ownerId = ownerId || source.ownerId || getOwnerId(this.state, source) || this.state.activePlayerId;
            if (!eventPayload) eventPayload = {};
            const paymentResult = this._checkAndPayCost(ability, source, ownerId, eventPayload);
            if (!paymentResult) {
                return;
            }

            // Log structured activation metadata only after trigger limits, readiness, and resource costs pass
            const prevLogDepth = this._logDepth || 0;
            const logsAbilityFrame = ability.abilityId !== 'native_attack';
            if (logsAbilityFrame) {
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
            console.error(`[Engine] CRITICAL ERROR executing ability '${ability?.name}':`, error);
        }
    }

    _formatTribeLabel(tribeKey) {
        if (!tribeKey) return '';
        const match = this.state.tribeCatalog?.find(
            tc => tc.id?.toLowerCase() === String(tribeKey).toLowerCase() || tc.name?.toLowerCase() === String(tribeKey).toLowerCase()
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

        const previousUses = this.state.abilityUses?.[abilityKey] || 0;

        const isWatched = this._isWatched(ability.abilityId, source.instanceId);
        const shouldLog = (this.debugConfig?.enableNearMisses || isWatched) && !this.debugConfig?.suppressAll;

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

        let currentReadiness = Number(source.readiness);
        if (isNaN(currentReadiness)) currentReadiness = 0;

        const loc = findEntityLocation(this, source);
        const isHandAct = ability.passiveFlags?.includes('ACTIVATE_FROM_HAND') && loc && ['hand', 'discard', 'deck'].includes(loc.zone);

        if (ability.trigger === 'MANUAL' && !checkReadinessAffordability(this.state, source, cost, abilityKey, isHandAct)) {
            if (shouldLog) this._logNearMiss(ability, source, `Insufficient readiness (${currentReadiness})`);
            return false;
        }

        const lifetimeUses = source.lifetimeAbilityUses?.[ability.abilityId] || 0;
        const escalateAmount = cost.escalates ? lifetimeUses : 0;

        const payment = evaluatePayment(this.state, p, source, cost, escalateAmount, false);
        if (!payment.success) {
            if (shouldLog) this._logNearMiss(ability, source, `Could not afford trigger cost`);
            if (ability.trigger !== 'MANUAL') {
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

        const isReuseReadinessExempt = cost.readinessCost && cost.readinessCost !== 'NONE' && cost.reuseIgnoresReadiness && previousUses > 0;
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

        payCost(this.state, p, source, cost, escalateAmount, false);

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
                this.evaluateLogicTree(group.logicTree, candidate, source, eventPayload, null, ability.paramX)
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
                ? ['player1', 'player2']
                : [
                    ...(alignments.includes('FRIENDLY') ? [callingPlayerId] : []),
                    ...(alignments.includes('ENEMY') ? [callingPlayerId === 'player1' ? 'player2' : 'player1'] : [])
                ];
            const zoneNames = zones.map(zone => String(zone).toLowerCase());
            if (playersToCheck.some(playerId => {
                const player = this.state.players?.[playerId];
                if (!player) return true;
                if (zoneNames.includes('field') && !player.lines) return true;
                return ['hand', 'deck', 'discard', 'banish'].some(zone => zoneNames.includes(zone) && !Array.isArray(player[zone]));
            })) return null;

            const candidates = this.findEntitiesInScope(group.quickTargeting, callingPlayerId, false);
            try {
                return candidates.filter(candidate =>
                    this.evaluateLogicTree(group.logicTree, candidate, source, eventPayload, null, ability.paramX)
                ).length;
            } catch (error) {
                return null;
            }
        };

        return isUndoable(this.state, ability, { getDrawTargetPool, getRandomTargetCount });
    }

    _resolvePayloads(ability, source, eventPayload, ownerId, lockedTargets, originatingEvent) {
        ability.effects.forEach((group, index) => {
            if (!group || !Array.isArray(group.payloads) || group.payloads.length === 0) return;

            let targets = lockedTargets[index] || [];

            if (group.targetMethod?.startsWith('AUTO_')) {
                let pool = this.findEntitiesInScope(group.quickTargeting, ownerId, false);
                pool = pool.filter(ent => this.evaluateLogicTree(group.logicTree, ent, source, eventPayload, null, ability.paramX));

                let targetCount = group.targetCountIsX
                    ? (ability.paramX !== undefined && ability.paramX !== null ? ability.paramX : (eventPayload?.paramX ?? 1))
                    : (group.targetCount !== undefined ? group.targetCount : 1);
                targetCount = Number(targetCount);
                if (isNaN(targetCount) || targetCount < 0) targetCount = 0;

                if (group.targetMethod === 'AUTO_ALL') targets = pool;
                else if (group.targetMethod === 'AUTO_RANDOM') {
                    if (pool.length > 1) {
                        this.state._irreversibleActionOccurred = true;
                        targets = prandomShuffle(this.state, [...pool]).slice(0, targetCount);
                    } else {
                        targets = pool.slice(0, targetCount);
                    }
                }
                else if (group.targetMethod === 'AUTO_FIRST') targets = pool.slice(0, targetCount);
                else if (group.targetMethod === 'AUTO_LAST') targets = targetCount === 0 ? [] : pool.slice(-targetCount);
            }

            for (const payload of group.payloads) {
                if (payload.type === 'ATTACK' && source) {
                    source.attackedThisTurn = true;
                    if (source.attachments) {
                        source.attachments.forEach(att => { att.attackedThisTurn = true; });
                    }
                }

                const ActionClass = ACTION_REGISTRY[payload.type];
                if (ActionClass) {
                    for (const target of targets) {
                        let currentTarget = target;

                        if (['ATTACH', 'ATTACH_TO'].includes(payload.type) && currentTarget.instanceId === source.instanceId) {
                            if (eventPayload?.abilityTargetId) {
                                const altTarget = resolveTargetById(this.state, eventPayload.abilityTargetId);
                                if (altTarget) currentTarget = altTarget;
                            }
                            if (currentTarget.instanceId === source.instanceId) continue;
                        }

                        const actionPayload = { ...payload };

                        if (payload.invertRoles) {
                            actionPayload.source = currentTarget; actionPayload.target = source;
                        } else {
                            actionPayload.source = source; actionPayload.target = currentTarget;
                        }

                        actionPayload.actingPlayerId = ownerId;
                        actionPayload.eventContext = eventPayload;
                        actionPayload.sourceAbilityId = ability.abilityId;
                        actionPayload.sourceAbilityOrigin = ability.origin;
                        actionPayload.targetMethod = group.targetMethod;
                        actionPayload.paramX = ability.paramX;

                        const action = new ActionClass(actionPayload);
                        action.run(this);
                    }
                }
            }
        });
    }

    findEntitiesInScope(qt, callingPlayerId, includeAttachments = false) {
        const pool = [];
        const oppId = callingPlayerId === 'player1' ? 'player2' : 'player1';

        let alignments = qt?.alignment || [];
        if (alignments.length === 0) alignments = ['FRIENDLY', 'ENEMY'];

        const zones = qt?.zones || ['FIELD'];
        const types = qt?.entityType || [];

        const playersToCheck = [];
        if (alignments.includes('FRIENDLY')) playersToCheck.push(callingPlayerId);
        if (alignments.includes('ENEMY')) playersToCheck.push(oppId);

        playersToCheck.forEach(pId => {
            const p = this.state.players[pId];
            if (zones.includes('FIELD')) {
                for (const line of LINES) {
                    if (p.lines[line]) {
                        pool.push(...p.lines[line]);
                        if (includeAttachments) {
                            p.lines[line].forEach(u => { if (u.attachments) pool.push(...u.attachments); });
                        }
                    }
                }
            }
            if (zones.includes('FIELD') || zones.includes('EQUATOR')) {
                if (this.state.equator) {
                    this.state.equator.forEach(item => {
                        const itemOwner = getOwnerId(this.state, item);
                        if (itemOwner === pId) {
                            pool.push(item);
                        }
                    });
                }
            }
            ['hand', 'deck', 'discard', 'banish'].forEach(z => {
                if (zones.includes(z.toUpperCase())) {
                    pool.push(...(z === 'deck' ? [...p[z]].reverse() : p[z]));
                }
            });
        });

        return pool.filter(ent => {
            if (!types || types.length === 0) return true;
            let entType = 'UNIT';
            if (ent.type === 'avatar') entType = 'AVATAR';
            else if (ent.type === 'equipment') entType = 'EQUIPMENT';
            else if (ent.type === 'artifact') entType = 'ARTIFACT';
            else if (ent.type === 'spell') entType = 'SPELL';
            else if (ent.type === 'boon') entType = 'BOON';
            else if (ent.type === 'buff') entType = 'BUFF';
            else if (ent.type === 'debuff') entType = 'DEBUFF';
            return types.includes(entType);
        });
    }

    evaluateLogicTree(node, entity, source, eventPayload, lkiAbilities = null, paramX = null) {
        if (!node) return true;

        // Resolve paramX with fallback chain: passed paramX -> source entity ability slot -> payload paramX
        let resolvedParamX = paramX;
        if (resolvedParamX === null || resolvedParamX === undefined) {
            resolvedParamX = eventPayload?.paramX ?? eventPayload?.eventContext?.paramX ?? null;
        }
        if ((resolvedParamX === null || resolvedParamX === undefined) && source?.abilities) {
            const currentAbId = eventPayload?.sourceAbilityId || eventPayload?.eventContext?.abilityId;
            const matchedAb = currentAbId
                ? source.abilities.find(a => a.abilityId === currentAbId || a.id === currentAbId)
                : source.abilities.find(a => a.paramX !== null && a.paramX !== undefined);
            if (matchedAb && matchedAb.paramX !== undefined && matchedAb.paramX !== null) {
                resolvedParamX = matchedAb.paramX;
            }
        }

        if (node.type === 'group') {
            if (!node.children || node.children.length === 0) return true;
            if (node.logicalOperator === 'OR') {
                return node.children.some(child => this.evaluateLogicTree(child, entity, source, eventPayload, lkiAbilities, resolvedParamX));
            } else {
                return node.children.every(child => this.evaluateLogicTree(child, entity, source, eventPayload, lkiAbilities, resolvedParamX));
            }
        } else if (node.type === 'condition') {
            const context = node.context || 'EVAL_TARGET';
            let targetEnt = entity;
            let checkAttr = node.attribute;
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
                    let abId = eventPayload?.grantedAbilityId || eventPayload?.sourceAbilityId || eventPayload?.abilityId || eventPayload?.eventContext?.abilityId;

                    let foundMatch = false;
                    if (abId) {
                        if (abId.toLowerCase() === searchVal) foundMatch = true;
                        else {
                            const catAb = this.state.abilityCatalog?.find(ca => ca.abilityId === abId || ca.name?.toLowerCase() === abId.toLowerCase());
                            if (catAb && catAb.name?.toLowerCase() === searchVal) foundMatch = true;
                        }
                    }
                    return node.operator === '==' ? foundMatch : !foundMatch;
                }

                if (checkAttr === 'isCombat') {
                    let eventVal = (eventPayload?.isCombat || eventPayload?.eventContext?.isCombat) ? 'true' : 'false';
                    const cmp = eventVal.toLowerCase() === String(node.value).toLowerCase();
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

            const attrDef = ATTRIBUTE_MANIFEST[checkAttr];
            if (attrDef && attrDef.domain === 'ENTITY' && !attrDef.allowedTypes.includes('ALL')) {
                const tType = targetEnt.type ? targetEnt.type.toUpperCase() : 'UNIT';
                if (!attrDef.allowedTypes.includes(tType)) {
                    return node.operator === '!=';
                }
            }

            if (checkAttr === 'tribe') {
                const resolveTribeId = (val) => {
                    if (!val) return 'Generic';
                    const s = String(val).toLowerCase();
                    if (this.state.tribeCatalog) {
                        const match = this.state.tribeCatalog.find(tc => tc.id.toLowerCase() === s || tc.name.toLowerCase() === s);
                        if (match) return match.id;
                    }
                    if (s.startsWith('tribe_')) return s;
                    return `tribe_${s}`;
                };
                let tribeVal = resolveTribeId(targetEnt.tribe);
                const compareVal = resolveTribeId(node.value);
                return node.operator === '==' ? tribeVal === compareVal : tribeVal !== compareVal;
            }

            let entVal;
            if (checkAttr === 'entity') {
                let isMatch = false;
                if (node.value === 'SELF') isMatch = (targetEnt.instanceId === source.instanceId);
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
                if (['FRONT', 'MID', 'BACK', 'SHELTERED', 'SIDELINE', 'TAUNT', 'BODYGUARD', 'AVATAR'].includes(entVal)) {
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
                const hasAb = abs.some(a => {
                    if (typeof a === 'string') {
                        if (a.toLowerCase() === searchVal) return true;
                        const catAb = this.state.abilityCatalog?.find(ca => ca.abilityId === a);
                        return catAb && catAb.name && catAb.name.toLowerCase() === searchVal;
                    }
                    return a.abilityId === node.value || (a.name && a.name.toLowerCase() === searchVal);
                });

                const hasEffect = targetEnt.activeEffects?.some(e =>
                    e.type === 'GRANT_ABILITY' &&
                    (e.grantedAbilityId === node.value ||
                        (e.grantedAbilityId && e.grantedAbilityId.toLowerCase() === searchVal))
                );

                entVal = !!(hasAb || hasEffect);
                return node.operator === '==' ? entVal : !entVal;
            }
            else if (checkAttr === 'customScript') {
                try {
                    const cleanScript = String(node.value).replace(/\\\[/g, '[').replace(/\\\]/g, ']').replace(/\\_/g, '_');

                    let manualTarget = null;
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

                    // Create read-only proxies on the fly to protect data without structuredClone penalty
                    const safeState = createReadOnlyProxy(this.state);
                    const safeTarget = createReadOnlyProxy(targetEnt);
                    const safeSource = createReadOnlyProxy(source);
                    const safeManualTarget = createReadOnlyProxy(manualTarget);
                    const safeEventPayload = createReadOnlyProxy(eventPayload);
                    const safeEngine = createReadOnlyProxy(this);

                    const fn = new Function('target', 'source', 'manualTarget', 'state', 'eventPayload', 'engine', 'paramX', '"use strict";\n' + cleanScript);

                    const result = fn(safeTarget, safeSource, safeManualTarget, safeState, safeEventPayload, safeEngine, resolvedParamX);

                    return node.operator === '==' ? !!result : !result;
                } catch (e) {
                    console.error(`[Engine] Custom script condition error:`, e);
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
        }
        return true;
    }
}

export * from './utils.js';
export * from './state.js';
export * from './targeting.js';
export * from './flow.js';