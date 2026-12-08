import { canPlayCard, playCard, executeEntityAction, executeSacrificeDecision } from '../engine/flow.js';
import {
    GameEngine,
    LINES,
    getOwnerId,
    findEntityLocation,
    resolveTargetById,
    getEntityAvailableActions
} from '../engine/index.js';

const MANDATORY_TARGETED_PLAY_TRIGGERS = new Set([
    'PLAY',
    'ON_BE_PLAYED',
    'ON_PLAY',
    'ON_PLAYED'
]);

const PLAY_ABILITY_TRIGGERS = new Set([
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

function hasAbilityPayloadOrLimitCost(entity, abilityId, abilityInstanceId = null) {
    if (!Array.isArray(entity?.abilities)) return false;
    const ability = entity.abilities.find(
        (ab) =>
            typeof ab === 'object' &&
            ab.abilityId === abilityId &&
            (!abilityInstanceId || ab.instanceId === abilityInstanceId)
    );
    if (!ability) return false;

    if (ability.triggerLimit === 'ONCE_PER_ROUND' || ability.triggerLimit === 'TWICE_PER_ROUND') {
        return true;
    }

    return Boolean(
        Array.isArray(ability.effects) &&
        ability.effects.some(
            (group) =>
                Array.isArray(group?.payloads) &&
                group.payloads.some((payload) => Boolean(payload?.isCost))
        )
    );
}

/**
 * Determines if an action has zero engine-enforced resource, readiness, or payload cost.
 * Note: `cost.freeAction === true` only means the source skips its per-turn Act/readiness cost;
 * the ability may still spend Carnie/Tribe/Power or target-level `isCost` payloads (like `Blocker`).
 */
export function isCostFree(cost, entity = null, abilityId = null, abilityInstanceId = null) {
    if (hasAbilityPayloadOrLimitCost(entity, abilityId, abilityInstanceId)) {
        return false;
    }
    if (!cost) return true;

    const noReadiness =
        Boolean(cost.freeAction) || !cost.readinessCost || cost.readinessCost === 'NONE';
    const noCarnie = !(cost.carnie > 0) && !(cost.tent > 0);
    const noTribe = !(cost.tribeAmount > 0);
    const noPower = !(cost.power > 0);

    return noReadiness && noCarnie && noTribe && noPower;
}

/**
 * Builds a target-scoped tracker key so using a 0-cost targeted ability (like `Blocker`)
 * on one unit never blocks using that same ability on other valid targets in the same turn.
 */
export function getFreeActionKey(action, targetId = null) {
    if (!action?.actionKey) return null;
    return `${action.actionKey}::${targetId || ''}`;
}

/**
 * Extracts the acting card or entity ID from an AI action descriptor.
 */
export function getActionEntityId(action) {
    return action?.entityId || action?.cardId || null;
}

/**
 * Checks whether an entity ID is currently in the specified player's hand.
 */
export function isEntityInHand(state, playerId, entityId) {
    const hand = state?.players?.[playerId]?.hand;
    if (!Array.isArray(hand) || !entityId) return false;
    for (let i = 0; i < hand.length; i++) {
        const card = hand[i];
        if (card && (card.instanceId === entityId || card.id === entityId)) {
            return true;
        }
    }
    return false;
}

function formatAbSignature(ab, abilityUses) {
    if (typeof ab === 'string') return ab;
    let flags = '';
    const pf = ab.passiveFlags;
    if (Array.isArray(pf) && pf.length > 0) {
        flags = pf.length === 1 ? pf[0] : pf.slice().sort().join('&');
    }
    const roundUses = (abilityUses && ab.instanceId) ? (abilityUses[ab.instanceId] || 0) : 0;
    return `${ab.abilityId || ''}:${ab.paramX ?? ''}:${flags}:${roundUses}`;
}

/**
 * Builds an instanceId-independent canonical signature of an entity's full mechanical state
 * (stats, readiness, cooldowns, abilities, passive flags, round uses, activeEffects, attachments).
 * Used for both duplicate-action pruning and canonical game-state hashing.
 */
export function getEntitySignature(state, entity) {
    if (!entity) return '';

    const readiness = entity.readiness !== undefined ? Number(entity.readiness) : 1;

    let usedActs = '';
    const acts = entity.acts;
    if (acts) {
        let firstAct = null;
        let activeList = null;
        for (const k in acts) {
            if (!acts[k]) continue;
            if (firstAct === null) {
                firstAct = k;
            } else {
                if (!activeList) activeList = [firstAct];
                activeList.push(k);
            }
        }
        if (activeList) {
            activeList.sort();
            usedActs = activeList.join(',');
        } else if (firstAct !== null) {
            usedActs = firstAct;
        }
    }

    let lifetimeUses = '';
    const lt = entity.lifetimeAbilityUses;
    if (lt) {
        let firstLt = null;
        let ltList = null;
        for (const k in lt) {
            const entry = `${k}=${lt[k]}`;
            if (firstLt === null) {
                firstLt = entry;
            } else {
                if (!ltList) ltList = [firstLt];
                ltList.push(entry);
            }
        }
        if (ltList) {
            ltList.sort();
            lifetimeUses = ltList.join(',');
        } else if (firstLt !== null) {
            lifetimeUses = firstLt;
        }
    }

    const abilityUses = state?.abilityUses;
    let abilSig = '';
    const abilities = entity.abilities;
    if (Array.isArray(abilities) && abilities.length > 0) {
        if (abilities.length === 1) {
            abilSig = formatAbSignature(abilities[0], abilityUses);
        } else {
            const parts = new Array(abilities.length);
            for (let i = 0; i < abilities.length; i++) parts[i] = formatAbSignature(abilities[i], abilityUses);
            parts.sort();
            abilSig = parts.join('~');
        }
    }

    let effectSig = '';
    const effects = entity.activeEffects;
    if (Array.isArray(effects) && effects.length > 0) {
        if (effects.length === 1) {
            const ef = effects[0];
            effectSig = `${ef.type || ''}:${ef.stat || ''}:${ef.amount ?? ''}:${ef.grantedAbilityId || ''}:${ef.grantedAbilityParamX ?? ''}:${ef.duration ?? ef.turnsRemaining ?? ''}`;
        } else {
            const parts = new Array(effects.length);
            for (let i = 0; i < effects.length; i++) {
                const ef = effects[i];
                parts[i] = `${ef.type || ''}:${ef.stat || ''}:${ef.amount ?? ''}:${ef.grantedAbilityId || ''}:${ef.grantedAbilityParamX ?? ''}:${ef.duration ?? ef.turnsRemaining ?? ''}`;
            }
            parts.sort();
            effectSig = parts.join('~');
        }
    }

    let attSig = '';
    const atts = entity.attachments;
    if (Array.isArray(atts) && atts.length > 0) {
        if (atts.length === 1) {
            attSig = getEntitySignature(state, atts[0]);
        } else {
            const parts = new Array(atts.length);
            for (let i = 0; i < atts.length; i++) parts[i] = getEntitySignature(state, atts[i]);
            parts.sort();
            attSig = parts.join('^');
        }
    }

    return `${entity.id}:${entity.health || 0}/${entity.maxHealth || 0}:${entity.strength || 0}:${entity.power || 0}:${entity.armor || 0}:${readiness}:${entity.attackedThisTurn ? 1 : 0}:${usedActs}:${lifetimeUses}:${abilSig}:${effectSig}:[${attSig}]`;
}

function mapTargets(validTargets) {
    if (!Array.isArray(validTargets) || validTargets.length === 0) return [];
    const out = new Array(validTargets.length);
    for (let i = 0; i < validTargets.length; i++) {
        const t = validTargets[i];
        out[i] = { id: t.id, line: t.line };
    }
    return out;
}

function hasPlayTriggeredAbility(entity, abilityId) {
    if (!entity?.abilities || !abilityId) return false;
    return entity.abilities.some(
        (ab) => ab.abilityId === abilityId && PLAY_ABILITY_TRIGGERS.has(ab.trigger)
    );
}

/**
 * Base AI Interface / Contract.
 * Provides shared legal-action discovery, target expansion, deduplication,
 * and move execution for both live turns and lookahead simulations.
 */
export class BaseAIEngine {
    constructor(playerId) {
        this.playerId = playerId;
        this.usedFreeActions = new Set();
    }

    /**
     * Call this at the start of the AI's turn to reset its action trackers.
     */
    resetTurn() {
        this.usedFreeActions.clear();
    }

    /**
     * ABSTRACT: Subclasses must implement this to decide what to do during the sacrifice phase.
     */
    determineSacrifice(state) {
        throw new Error('AIEngine subclass must implement determineSacrifice(state)');
    }

    /**
     * ABSTRACT: Subclasses must implement this to select one action from the legal pool.
     */
    determineMove(state, legalActions) {
        throw new Error('AIEngine subclass must implement determineMove(state, legalActions)');
    }

    /**
     * Optional async override for multi-threaded / non-blocking AI subclasses.
     */
    async determineMoveAsync(state, legalActions) {
        return this.determineMove(state, legalActions);
    }

    /**
     * Resolves any entity across board, piles, or equator by instanceId or card id.
     */
    findEntity(state, entityId) {
        return resolveTargetById(state, entityId);
    }

    /**
     * Selects a scored candidate from the top `topXPercent`% of options.
     */
    selectOptionByDifficulty(scoredList, topXPercent = 1) {
        if (!scoredList || scoredList.length === 0) return null;
        scoredList.sort((a, b) => b.score - a.score);
        const poolSize = Math.max(1, Math.ceil(scoredList.length * (topXPercent / 100)));
        const pool = scoredList.slice(0, poolSize);
        return pool[Math.floor(Math.random() * pool.length)];
    }

    /**
     * Scans the gamestate and returns a flat array of every legal action `actorId`
     * can take, reusing the engine's `getEntityAvailableActions` target & undoable metadata.
     */
    computeAllLegalActions(state, options = {}) {
        const {
            actorId = this.playerId,
            usedFreeActions = this.usedFreeActions,
            includeHand = true
        } = options;

        const actions = [];
        const player = state?.players?.[actorId];
        if (!player || state.turnPhase !== 'ACTION_PHASE') return actions;

        // Share at most one lazy GameEngine instance across all entities in this scan
        let sharedEngine = null;
        const getEngine = () => {
            if (!sharedEngine) sharedEngine = new GameEngine(state);
            return sharedEngine;
        };

        const hasUsedFreeForEntity = (entityId) => {
            if (!usedFreeActions || usedFreeActions.size === 0 || !entityId) return false;
            const prefix = `${entityId}_`;
            for (const key of usedFreeActions) {
                if (typeof key === 'string' && key.startsWith(prefix)) return true;
            }
            return false;
        };

        const pushNonPlayAction = (entity, act) => {
            const entityId = entity.instanceId || entity.id;
            const isFree = isCostFree(act.cost, entity, act.abilityId, act.abilityInstanceId);
            const actionKey = `${entityId}_${act.abilityInstanceId || act.abilityId}`;

            if (
                !act.requiresTarget &&
                isFree &&
                (usedFreeActions?.has(actionKey) || usedFreeActions?.has(`${actionKey}::`))
            ) {
                return;
            }

            let targets = mapTargets(act.validTargets);
            if (isFree && act.requiresTarget && usedFreeActions?.size > 0) {
                targets = targets.filter(
                    (t) =>
                        !usedFreeActions.has(actionKey) &&
                        !usedFreeActions.has(`${actionKey}::${t.id}`)
                );
            }
            if (act.requiresTarget && targets.length === 0) return;

            actions.push({
                type: 'ENTITY_ACTION',
                actionType: act.type,
                entityId,
                entityName: entity.name,
                abilityId: act.abilityId,
                abilityName: act.name || null,
                abilityInstanceId: act.abilityInstanceId,
                targets,
                isFree,
                actionKey,
                undoable: act.undoable !== false
            });
        };

        if (includeHand && Array.isArray(player.hand)) {
            const seenHandSigs = player.hand.length > 1 ? new Set() : null;
            for (let i = 0; i < player.hand.length; i++) {
                const card = player.hand[i];
                if (!card) continue;
                const cardId = card.instanceId || card.id;
                if (seenHandSigs && !hasUsedFreeForEntity(cardId)) {
                    const sig = getEntitySignature(state, card);
                    if (seenHandSigs.has(sig)) continue;
                    seenHandSigs.add(sig);
                }
                const available = getEntityAvailableActions(state, actorId, cardId, {
                    entity: card,
                    zone: 'hand',
                    getEngine
                });
                if (available.length === 0) continue;

                let playAllowed = null;
                const checkCanPlay = () => {
                    if (playAllowed === null) {
                        playAllowed = Boolean(canPlayCard(state, actorId, card)?.success);
                    }
                    return playAllowed;
                };

                const hasMandatoryTargetedPlay = Boolean(
                    card.abilities?.some(
                        (ab) =>
                            MANDATORY_TARGETED_PLAY_TRIGGERS.has(ab.trigger) &&
                            ab.activation?.method === 'PLAYER_CHOICE'
                    )
                );

                for (let ai = 0; ai < available.length; ai++) {
                    const act = available[ai];
                    if (act.type === 'PLAY' || act.isPlayAbility) {
                        if (!checkCanPlay()) continue;
                        if (act.abilityId === 'native_play' && hasMandatoryTargetedPlay) continue;

                        const targets = mapTargets(act.validTargets);
                        if (act.requiresTarget && targets.length === 0) continue;

                        actions.push({
                            type: 'PLAY_CARD',
                            cardId,
                            cardName: card.name,
                            abilityId: act.abilityId === 'native_play' ? null : act.abilityId,
                            targets,
                            undoable: act.undoable !== false
                        });
                    } else {
                        pushNonPlayAction(card, act);
                    }
                }
            }
        }

        if (player.lines) {
            for (let li = 0; li < LINES.length; li++) {
                const line = LINES[li];
                const units = player.lines[line];
                if (!Array.isArray(units) || units.length === 0) continue;
                const seenLineSigs = units.length > 1 ? new Set() : null;
                for (let ui = 0; ui < units.length; ui++) {
                    const unit = units[ui];
                    const entityId = unit.instanceId || unit.id;
                    if (seenLineSigs && !hasUsedFreeForEntity(entityId)) {
                        const sig = getEntitySignature(state, unit);
                        if (seenLineSigs.has(sig)) continue;
                        seenLineSigs.add(sig);
                    }
                    const available = getEntityAvailableActions(state, actorId, entityId, {
                        entity: unit,
                        zone: line,
                        getEngine
                    });
                    for (let ai = 0; ai < available.length; ai++) {
                        const act = available[ai];
                        if (act.type === 'PLAY' || act.isPlayAbility) continue;
                        pushNonPlayAction(unit, act);
                    }
                }
            }
        }

        if (Array.isArray(state.equator) && state.equator.length > 0) {
            const seenEqSigs = state.equator.length > 1 ? new Set() : null;
            for (let ei = 0; ei < state.equator.length; ei++) {
                const item = state.equator[ei];
                if (!item) continue;
                const itemOwner = item.ownerId || getOwnerId(state, item);
                if (itemOwner !== actorId && item.type !== 'artifact') continue;

                const entityId = item.instanceId || item.id;
                if (seenEqSigs && !hasUsedFreeForEntity(entityId)) {
                    const sig = `${itemOwner || ''}|${getEntitySignature(state, item)}`;
                    if (seenEqSigs.has(sig)) continue;
                    seenEqSigs.add(sig);
                }
                const available = getEntityAvailableActions(state, actorId, entityId, {
                    entity: item,
                    zone: 'equator',
                    getEngine
                });
                for (let ai = 0; ai < available.length; ai++) {
                    const act = available[ai];
                    if (act.type === 'PLAY' || act.isPlayAbility) continue;
                    pushNonPlayAction(item, act);
                }
            }
        }

        return actions;
    }

    /**
     * Expands target arrays on legal actions into flat `{ action, targetId, targetLine }` options.
     */
    getExpandedOptions(legalActions, includePass = true) {
        const options = includePass
            ? [{ action: { type: 'PASS' }, targetId: null, targetLine: null }]
            : [];

        for (let i = 0; i < legalActions.length; i++) {
            const action = legalActions[i];
            if (action.targets?.length > 0) {
                for (let ti = 0; ti < action.targets.length; ti++) {
                    const target = action.targets[ti];
                    options.push({ action, targetId: target.id, targetLine: target.line });
                }
            } else {
                options.push({ action, targetId: null, targetLine: null });
            }
        }
        return options;
    }

    /**
     * Deduplicates functionally identical options across both sources and targets
     * (e.g., identical copies in hand or identical twin units on the same unordered line)
     * without collapsing copies that differ in line, owner, buffs, readiness, abilities, or attachments.
     */
    deduplicateOptions(state, options) {
        if (!Array.isArray(options) || options.length <= 1) return options;

        const unique = [];
        const signatures = new Set();
        const infoCache = new Map();

        const getCachedInfo = (id) => {
            if (!id) return null;
            let info = infoCache.get(id);
            if (info !== undefined) return info;
            const loc = findEntityLocation(state, { _fuzzyId: id });
            if (!loc) {
                infoCache.set(id, null);
                return null;
            }
            const entity = loc.array[loc.index];
            info = {
                zone: loc.zone || '',
                owner: entity.ownerId || loc.playerId || getOwnerId(state, entity) || '',
                sig: getEntitySignature(state, entity)
            };
            infoCache.set(id, info);
            return info;
        };

        for (let i = 0; i < options.length; i++) {
            const opt = options[i];
            if (opt.action.type === 'PASS') {
                unique.push(opt);
                continue;
            }

            const srcInfo = getCachedInfo(getActionEntityId(opt.action));
            let sig = srcInfo ? `Src[${srcInfo.zone}|${srcInfo.sig}]_` : '';

            let tgtSig = `${opt.targetId || ''}|${opt.targetLine || ''}`;
            if (opt.targetId) {
                const tgtInfo = getCachedInfo(opt.targetId);
                if (tgtInfo) {
                    tgtSig = `${tgtInfo.owner}|${tgtInfo.zone}|${tgtInfo.sig}|${opt.targetLine || ''}`;
                }
            }

            if (opt.action.type === 'PLAY_CARD') {
                sig += `Act[PLAY_CARD|${opt.action.abilityId || ''}]_Tgt[${tgtSig}]`;
            } else {
                sig += `Act[${opt.action.type}|${opt.action.actionType}|${opt.action.abilityId}]_Tgt[${tgtSig}]`;
            }

            if (!signatures.has(sig)) {
                signatures.add(sig);
                unique.push(opt);
            }
        }
        return unique;
    }

    /**
     * Executes a single expanded move against `targetState` (used by both live execution and simulation).
     */
    applyMoveToState(targetState, move, actorId = this.playerId) {
        if (!move?.action) return { success: false };
        const { action, targetId, targetLine } = move;

        if (action.type === 'PASS') return { success: true };

        if (action.type === 'PLAY_CARD') {
            return playCard(targetState, actorId, action.cardId, 'back', action.abilityId, targetId);
        }

        if (action.type === 'ENTITY_ACTION') {
            const entityId = getActionEntityId(action);
            if (isEntityInHand(targetState, actorId, entityId)) {
                const entity = this.findEntity(targetState, entityId);
                if (action.abilityId === 'native_play' || action.actionType === 'PLAY') {
                    return playCard(targetState, actorId, entityId, 'back', null, targetId);
                }
                if (hasPlayTriggeredAbility(entity, action.abilityId)) {
                    return playCard(targetState, actorId, entityId, 'back', action.abilityId, targetId);
                }
            }

            return executeEntityAction(
                targetState,
                actorId,
                entityId,
                action.actionType,
                action.abilityId,
                targetId,
                targetLine,
                action.abilityInstanceId
            );
        }

        return { success: false };
    }

    _commitSelectedMove(state, move) {
        if (!move || !move.action || move.action.type === 'PASS') {
            return { executed: false, type: 'PASS', detail: null };
        }

        const { action } = move;
        const res = this.applyMoveToState(state, move, this.playerId);

        if (action.type === 'PLAY_CARD') {
            return { executed: Boolean(res?.success), type: 'PLAY_CARD', detail: action.cardName, result: res };
        }

        if (action.type === 'ENTITY_ACTION') {
            if (res?.success && action.isFree && action.actionKey) {
                this.usedFreeActions.add(getFreeActionKey(action, move.targetId));
            }
            return { executed: Boolean(res?.success), type: action.actionType, detail: action.entityName, result: res };
        }

        return { executed: false, type: 'ERROR', detail: 'Unknown action configuration' };
    }

    _executeSacrificePhase(state) {
        const decision = this.determineSacrifice(state);
        console.info('[HARVEST_TRACE] Applying AI sacrifice locally', {
            playerId: this.playerId,
            option: decision.action,
            cardId: decision.cardId,
            detail: decision.detail
        });
        executeSacrificeDecision(state, decision.action, decision.cardId);
        return {
            executed: true,
            type: decision.action === 'SKIP' ? 'SACRIFICE_SKIP' : 'SACRIFICE',
            action: { action: decision.action, cardId: decision.cardId },
            detail: decision.detail
        };
    }

    /**
     * Main synchronous execution pipeline.
     */
    executeNextMove(state) {
        if (state.turnPhase === 'SACRIFICE_DECISION') {
            return this._executeSacrificePhase(state);
        }

        const legalActions = this.computeAllLegalActions(state);
        if (legalActions.length === 0) {
            return { executed: false, type: 'NO_MOVES', detail: null };
        }

        const move = this.determineMove(state, legalActions);
        return this._commitSelectedMove(state, move);
    }

    /**
     * Async execution pipeline for non-blocking / multi-threaded Web Worker search.
     */
    async executeNextMoveAsync(state) {
        if (state.turnPhase === 'SACRIFICE_DECISION') {
            return this._executeSacrificePhase(state);
        }

        const legalActions = this.computeAllLegalActions(state);
        if (legalActions.length === 0) {
            return { executed: false, type: 'NO_MOVES', detail: null };
        }

        const move = await this.determineMoveAsync(state, legalActions);
        return this._commitSelectedMove(state, move);
    }
}