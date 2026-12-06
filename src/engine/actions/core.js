import { findEntityLocation, isUndoable, moveEntity } from '../utils.js';

export const ACTION_MANIFEST = {
    'DEAL_DAMAGE': { passiveType: 'BE_DAMAGED', canInvert: true, canBeCost: true, requiresAmount: true, validZones: ['FIELD'], validDurations: ['INSTANT'] },
    'HIT': { passiveType: 'GET_HIT', canInvert: true, canBeCost: true, requiresAmount: true, validZones: ['FIELD'], validDurations: ['INSTANT'] },
    'HEAL': { passiveType: 'BE_HEALED', canInvert: true, canBeCost: false, requiresAmount: true, canOverheal: true, validZones: ['FIELD'], validDurations: ['INSTANT'] },
    'KILL': { passiveType: 'BE_KILLED', canInvert: true, canBeCost: true, validZones: ['FIELD'], validDurations: ['INSTANT'], isLeavesPlay: true },
    'GRANT_ABILITY': { passiveType: 'BE_GRANTED_ABILITY', canInvert: true, canBeCost: false, requiresGrantedAbility: true, canBlockDuplicates: true, validZones: 'ALL', validDurations: ['INSTANT', 'ACTION', 'TEMPORARY', 'PERMANENT', 'WHILE_ATTACHED', 'BRIEF', 'INDEFINITE'] },
    'UPDATE_ABILITY_LEVEL': { canInvert: false, canBeCost: false, requiresAmount: true, requiresAbility: true, validZones: 'ALL', validDurations: ['INSTANT', 'ACTION', 'TEMPORARY', 'PERMANENT', 'WHILE_ATTACHED', 'BRIEF', 'INDEFINITE'] },
    'MODIFY_STAT': { passiveType: 'BE_STAT_MODIFIED', canInvert: true, canBeCost: true, requiresAmount: true, requiresStat: true, canLimitStacks: true, validZones: 'ALL', validDurations: ['INSTANT', 'ACTION', 'TEMPORARY', 'PERMANENT', 'WHILE_ATTACHED', 'BRIEF', 'INDEFINITE'] },
    'SET_STAT': { passiveType: 'BE_STAT_SET', canInvert: true, canBeCost: true, requiresAmount: true, requiresStat: true, validZones: 'ALL', validDurations: ['INSTANT', 'ACTION', 'TEMPORARY', 'PERMANENT', 'WHILE_ATTACHED', 'BRIEF', 'INDEFINITE'] },
    'MODIFY_RESOURCE': { passiveType: 'BE_RESOURCE_MODIFIED', canInvert: true, canBeCost: true, requiresAmount: true, requiresResource: true, validZones: 'ALL', validDurations: ['INSTANT', 'ACTION', 'TEMPORARY', 'PERMANENT', 'WHILE_ATTACHED', 'BRIEF', 'INDEFINITE'] },
    'DRAW_CARD': { passiveType: 'BE_DRAWN', canInvert: true, canBeCost: false, requiresAmount: false, validZones: ['DECK'], endZone: ['HAND'], validDurations: ['INSTANT'] },
    'TOP_DECK': { requiresAmount: true, validZones: 'ALL', canInvert: true, canBeCost: false, validDurations: ['INSTANT'] },
    'SUMMON': { passiveType: 'BE_SUMMONED', canInvert: false, canBeCost: false, requiresAmount: true, requiresCardId: true, requiresZone: true, requiresZoneOwner: true, hasNestedGroup: true, validZones: 'ALL', endZone: ['FIELD'], validDurations: ['INSTANT', 'ACTION', 'TEMPORARY', 'PERMANENT', 'BRIEF', 'INDEFINITE'] },
    'CONDITIONAL': { passiveType: null, canInvert: false, canBeCost: false, hasNestedGroup: true, hasLogicTree: true, validZones: 'ALL', validDurations: ['INSTANT'] },
    'PLAY': { passiveType: 'BE_PLAYED', canInvert: true, canBeCost: false, validZones: ['HAND'], endZone: ['FIELD'], validDurations: ['INSTANT'] },
    'ATTACK': { passiveType: 'BE_ATTACKED', canInvert: true, canBeCost: false, validZones: ['FIELD'], validDurations: ['INSTANT'] },
    'HARVEST': { passiveType: 'BE_HARVESTED', canInvert: true, canBeCost: false, requiresAmount: true, requiresResource: true, validZones: 'ALL', endZone: ['BANISH'], validDurations: ['INSTANT'], isLeavesPlay: true },
    'BLOCK_ACT': { deprecated: true, passiveType: null, canInvert: true, canBeCost: false, validZones: 'ALL', validDurations: ['INSTANT', 'ACTION', 'TEMPORARY', 'PERMANENT', 'WHILE_ATTACHED', 'BRIEF', 'INDEFINITE'] },
    'BLOCK_ATTACK': { deprecated: true, passiveType: null, canInvert: true, canBeCost: false, validZones: 'ALL', validDurations: ['INSTANT', 'ACTION', 'TEMPORARY', 'PERMANENT', 'WHILE_ATTACHED', 'BRIEF', 'INDEFINITE'] },
    'BLOCK_RETALIATE': { deprecated: true, passiveType: null, canInvert: true, canBeCost: false, validZones: 'ALL', validDurations: ['INSTANT', 'ACTION', 'TEMPORARY', 'PERMANENT', 'WHILE_ATTACHED', 'BRIEF', 'INDEFINITE'] },
    'BLOCK_TARGETING': { deprecated: true, passiveType: null, canInvert: true, canBeCost: false, validZones: 'ALL', validDurations: ['INSTANT', 'ACTION', 'TEMPORARY', 'PERMANENT', 'WHILE_ATTACHED', 'BRIEF', 'INDEFINITE'] },
    'CANCEL_EVENT': { passiveType: null, canInvert: false, canBeCost: false, validZones: 'ALL', validDurations: ['INSTANT'] },
    'CLEANSE': { passiveType: 'BE_CLEANSED', canInvert: true, canBeCost: false, validZones: 'ALL', validDurations: ['INSTANT'] },
    'CHANGE_DESTINATION': { passiveType: null, canInvert: false, canBeCost: false, requiresZone: true, validZones: 'ALL', validDurations: ['INSTANT'] },
    'REMOVE_ABILITY': { passiveType: null, canInvert: true, canBeCost: false, requiresGrantedAbility: true, validZones: 'ALL', validDurations: ['INSTANT', 'ACTION', 'TEMPORARY', 'PERMANENT', 'WHILE_ATTACHED', 'BRIEF', 'INDEFINITE'] },
    'CUSTOM_SCRIPT': { passiveType: null, canInvert: true, canBeCost: true, requiresScript: true, validZones: 'ALL', validDurations: ['INSTANT'] },
    'TRANSFORM': { passiveType: 'BE_TRANSFORMED', canInvert: false, canBeCost: true, requiresCardId: true, validZones: 'ALL', validDurations: ['INSTANT', 'ACTION', 'TEMPORARY', 'PERMANENT', 'WHILE_ATTACHED', 'BRIEF', 'INDEFINITE'] },
    'DISCARD': { passiveType: 'BE_DISCARDED', canInvert: true, canBeCost: true, requiresAmount: false, validZones: ['HAND'], endZone: ['DISCARD'], validDurations: ['INSTANT'], isLeavesPlay: true },
    //    'DISCARD_CARD': { passiveType: 'BE_DISCARDED', canInvert: true, canBeCost: true, requiresAmount: false, validZones: ['HAND', 'DECK'], endZone: ['DISCARD'], validDurations: ['INSTANT'], isLeavesPlay: true },
    'MILL': { passiveType: 'BE_DISCARDED', canInvert: true, canBeCost: true, requiresAmount: false, validZones: ['DECK'], endZone: ['DISCARD'], validDurations: ['INSTANT'], isLeavesPlay: true },
    'SHUFFLE': { passiveType: 'BE_SHUFFLED', canInvert: true, canBeCost: true, validZones: 'ALL', validDurations: ['INSTANT'], isLeavesPlay: true },
    'RETURN': { passiveType: 'BE_RETURNED', canInvert: true, canBeCost: true, validZones: ['FIELD'], endZone: ['HAND'], validDurations: ['INSTANT'], isLeavesPlay: true },
    'RECOVER': { passiveType: 'BE_RECOVERED', canInvert: true, canBeCost: false, requiresAmount: false, validZones: ['DISCARD'], endZone: ['HAND'], validDurations: ['INSTANT'] },
    'REVIVE': { passiveType: 'BE_REVIVED', canInvert: true, canBeCost: false, requiresAmount: false, validZones: ['DISCARD'], endZone: ['FIELD'], validDurations: ['INSTANT'] },
    'ATTACH': { passiveType: 'BE_ATTACHED', canInvert: true, canBeCost: true, validZones: ['FIELD', 'EQUATOR'], validDurations: ['WHILE_ATTACHED', 'INSTANT', 'ACTION', 'TEMPORARY', 'PERMANENT', 'BRIEF', 'INDEFINITE'] },
    'REBEL': { passiveType: 'BE_REBELLED', canInvert: true, canBeCost: true, validZones: 'ALL', validDurations: ['INSTANT', 'ACTION', 'TEMPORARY', 'PERMANENT', 'WHILE_ATTACHED', 'BRIEF', 'INDEFINITE'] },
    'UNATTACH': { passiveType: 'BE_UNATTACHED', canInvert: true, canBeCost: true, validZones: ['FIELD'], validDurations: ['INSTANT'], isLeavesPlay: false },
    'UNFIELD': { passiveType: 'BE_UNFIELDED', canInvert: true, canBeCost: true, validZones: ['FIELD'], endZone: ['DISCARD'], validDurations: ['INSTANT'], isLeavesPlay: true },
    'TRASH': { passiveType: 'BE_TRASHED', canInvert: true, canBeCost: true, requiresAmount: false, validZones: ['FIELD', 'HAND'], endZone: ['DISCARD'], validDurations: ['INSTANT'], isLeavesPlay: true },
    'FIELD': { passiveType: 'BE_FIELDED', canInvert: true, canBeCost: false, validZones: ['HAND', 'DISCARD'], endZone: ['FIELD'], validDurations: ['INSTANT'] },
    'BANISH': { passiveType: 'BE_BANISHED', canInvert: true, canBeCost: true, validZones: 'ALL', endZone: ['BANISH'], validDurations: ['INSTANT'], isLeavesPlay: true },
    'DONATE': { passiveType: 'BE_DONATED', canInvert: false, canBeCost: true, validZones: 'ALL', validDurations: ['INSTANT', 'ACTION', 'TEMPORARY', 'PERMANENT', 'WHILE_ATTACHED', 'BRIEF', 'INDEFINITE'] }
};

export const EVENT_MANIFEST = {
    'HIT': { passiveType: 'GET_HIT', phases: ['WOULD', 'MODIFY', 'ON'] }
};

export const ACTION_REGISTRY = {};

export class Action {
    constructor(payload) {
        this.type = payload.type || this.resolveActionType();
        if (!this.type) console.warn(`[Action] Could not determine action type for constructor!`, this);

        const manifest = ACTION_MANIFEST[this.type];
        this.passiveType = manifest ? manifest.passiveType : null;
        this.payload = payload;
        this.payload.type = this.type;
        this._historyLogEntryWritten = false;
        this._skipHistoryLog = Boolean(payload?._suppressHistoryLog);

        // Dynamically resolve 'X' values from context, ability, or source entity
        let px = this.payload.paramX;

        // 1. Highest Priority: X was chosen dynamically during an ability activation
        if (px === undefined && this.payload.eventContext && this.payload.eventContext.paramX !== undefined) {
            px = this.payload.eventContext.paramX;
        }
        // 2. Second Priority: The specific ability firing this action has a persistent X level
        if (px === undefined && this.payload.source && this.payload.sourceAbilityId) {
            const firingAb = this.payload.source.abilities?.find(a => a.abilityId === this.payload.sourceAbilityId || a.instanceId === this.payload.sourceAbilityId);
            if (firingAb && firingAb.paramX !== undefined) px = firingAb.paramX;
        }

        // 3. Lowest Priority: The entity itself is an X-cost entity
        if (px === undefined && this.payload.source && this.payload.source.paramX !== undefined) {
            px = this.payload.source.paramX;
        }

        if (px !== undefined) {
            this.payload.paramX = px; // Preserve for downstream/nested actions
            if (this.payload.amountIsX) this.payload.amount = px;
            if (this.payload.targetCountIsX) this.payload.targetCount = px;
            if (this.payload.grantedAbilityParamXIsX) this.payload.grantedAbilityParamX = px;
        }
    }

    resolveActionType() {
        return Object.keys(ACTION_REGISTRY).find(k => ACTION_REGISTRY[k] === this.constructor);
    }

    /**
     * Only actions that emit their own visible history row advance child log depth.
     * Silent wrappers (HIT, ACT, CONDITIONAL, CUSTOM_SCRIPT, suppressed plumbing, and
     * end-of-turn Cleanse checks) pass the current log depth through unchanged.
     */
    shouldAdvanceLogDepth() {
        if (this._skipHistoryLog || this.payload?._suppressHistoryLog) return false;
        if (['CUSTOM_SCRIPT', 'CONDITIONAL', 'HIT', 'ACT'].includes(this.type)) return false;
        if (this.type === 'CLEANSE' && this.payload?.endingPlayerId) return false;
        return true;
    }

    getLogDepth(engine) {
        if (typeof this._actionLogDepth === 'number') return this._actionLogDepth;
        return Math.max(0, engine?._logDepth || 0);
    }

    run(engine) {
        this._historyLogEntryWritten = false;
        this._skipHistoryLog = Boolean(this.payload?._suppressHistoryLog);
        const previousActorId = engine.currentActionActorId;
        const prevLogDepth = engine._logDepth || 0;
        const actionLogDepth = prevLogDepth;
        this._actionLogDepth = actionLogDepth;
        const actionLogExecutionStart = engine.state.history_log?.length ?? 0;

        if (this.shouldAdvanceLogDepth()) {
            engine._logDepth = prevLogDepth + 1;
        }

        engine.currentActionActorId = this.payload.actingPlayerId || this.payload.source?.ownerId || engine.state.activePlayerId;
        this.incrementDepth(engine);
        this.recordPreRunOwners();
        this.evaluateUndoSafety(engine);
        this.logExecution(engine);

        try {
            // console.log(`[Action] ${this.type} executing...`, this.payload);

            if (this.emitWouldEvents(engine)) return false;

            this.emitModifyEvents(engine);
            this.processLeavesPlay(engine);

            if (this.payload.cancelled) return false;

            this.execute(engine);

            if (!this.payload.preventReaction) {
                this.emitOnEvents(engine);
            }

            this.ensureHistoryLog(engine, actionLogExecutionStart, actionLogDepth);
            return true;
        } finally {
            try {
                this.decrementDepth(engine);
            } finally {
                engine._logDepth = prevLogDepth;
                this._actionLogDepth = undefined;
                engine.currentActionActorId = previousActorId;
            }
        }
    }

    incrementDepth(engine) {
        if (!engine.state._actionDepth) engine.state._actionDepth = 0;
        engine.state._actionDepth++;
    }

    decrementDepth(engine) {
        engine.state._actionDepth--;
        if (engine.state._actionDepth <= 0) {
            engine.state._actionDepth = 0;
            this.sweepActionEffects(engine);
        }
    }

    recordPreRunOwners() {
        if (this.payload.source) this.payload._preRunSourceOwner = this.payload.source.ownerId;
        if (this.payload.target) this.payload._preRunTargetOwner = this.payload.target.ownerId;
    }

    evaluateUndoSafety(engine) {
        const targetLocation = findEntityLocation(engine, this.payload.target);
        const actingPlayerId = this.payload.actingPlayerId || this.payload.source?.ownerId || engine.state.activePlayerId;
        if (targetLocation && ['hand', 'deck'].includes(targetLocation.zone) && targetLocation.playerId !== actingPlayerId) {
            engine.state._irreversibleActionOccurred = true;
        }

        const abilityId = this.payload.sourceAbilityId || this.payload.eventContext?.abilityId;
        if (abilityId) {
            this.checkAbilityUndoSafety(engine, abilityId);
        } else {
            this.checkNativeUndoSafety(engine);
        }
    }

    checkAbilityUndoSafety(engine, abilityId) {
        let catAb = engine.state.abilityCatalog?.find(ca => ca.abilityId === abilityId);
        if (!catAb && this.payload.source?.abilities) {
            catAb = this.payload.source.abilities.find(a => a.abilityId === abilityId);
        }
        const abilityUndoable = catAb && (typeof engine.isAbilityUndoable === 'function'
            ? engine.isAbilityUndoable(catAb, this.payload.source, this.payload.actingPlayerId)
            : isUndoable(engine.state, catAb));
        if (catAb && !abilityUndoable) {
            engine.state._irreversibleActionOccurred = true;
        } else if (!catAb) {
            this.checkNativeUndoSafety(engine);
        }
    }

    checkNativeUndoSafety(engine) {
        if (['SHUFFLE', 'MILL', 'TOP_DECK'].includes(this.type) ||
            (this.type === 'CUSTOM_SCRIPT' && this.payload.undoSafe !== true)) {
            engine.state._irreversibleActionOccurred = true;
        }
        if (this.type === 'DRAW_CARD') {
            const ctxTarget = this.payload.eventContext?.abilityTargetId || this.payload.eventContext?.eventContext?.abilityTargetId;
            if (!ctxTarget) {
                engine.state._irreversibleActionOccurred = true;
            }
        }
    }

    logExecution(engine) {
        if (engine.state.isReconstructing) return;
        const sId = this.payload.source?.instanceId || this.payload.source?.id || 'none';
        const tId = this.payload.target?.instanceId || this.payload.target?.id || 'none';
        const sName = this.payload.source ? `${this.payload.source.name || 'Unknown'} (${sId})` : `System (${sId})`;
        const tName = this.payload.target ? `${this.payload.target.name || 'Unknown'} (${tId})` : `None (${tId})`;
        let extra = '';
        if (['DEAL_DAMAGE', 'HEAL', 'MODIFY_STAT', 'SET_STAT', 'MODIFY_RESOURCE'].includes(this.type)) {
            extra = `(${this.payload.stat ? this.payload.stat + ': ' : ''}${this.payload.amount !== undefined ? this.payload.amount : 0}) `;
        }
        const indent = '  '.repeat(engine.state._actionDepth - 1);
        //console.log(`${indent}⚡ [ACTION] ${this.type} ${extra}| Src: ${sName} -> Tgt: ${tName}`);
    }

    _resolveAffectedAbilityName(engine, target) {
        const grantedObj = this.payload.grantedAbility && typeof this.payload.grantedAbility === 'object'
            ? this.payload.grantedAbility
            : null;
        const abilityRef = grantedObj?.abilityId ||
            this.payload.grantedAbilityId ||
            this.payload.removedAbilityId ||
            this.payload.abilityId ||
            this.payload.eventContext?.grantedAbilityId;

        const catalogMatch = abilityRef
            ? engine.state.abilityCatalog?.find(a =>
                a?.abilityId === abilityRef ||
                a?.name?.toLowerCase() === String(abilityRef).toLowerCase()
            )
            : null;
        const targetMatch = abilityRef
            ? target?.abilities?.find(a =>
                a?.abilityId === abilityRef ||
                a?.instanceId === abilityRef ||
                a?.name?.toLowerCase() === String(abilityRef).toLowerCase()
            )
            : null;

        const baseName = grantedObj?.name ||
            this.payload.grantedAbilityName ||
            this.payload.abilityName ||
            catalogMatch?.name ||
            targetMatch?.name ||
            (typeof abilityRef === 'string'
                ? abilityRef.replace(/^ab_/i, '').replace(/_/g, ' ')
                : '');
        if (!baseName) return '';

        const paramX = this.payload.grantedAbilityParamX ??
            grantedObj?.paramX ??
            (this.type === 'GRANT_ABILITY' ? targetMatch?.paramX : undefined);
        if (paramX !== undefined && paramX !== null && paramX !== '') {
            return `${baseName} (${paramX})`;
        }
        return baseName;
    }

    _resolveResourceLabel(engine, resourceKey) {
        if (!resourceKey) return 'resource';
        const match = engine.state.tribeCatalog?.find(
            tc => tc.id?.toLowerCase() === String(resourceKey).toLowerCase() ||
                tc.name?.toLowerCase() === String(resourceKey).toLowerCase()
        );
        if (match?.name) return match.name;
        return String(resourceKey)
            .replace(/^tribe_/i, '')
            .split('_')
            .map(w => w ? w.charAt(0).toUpperCase() + w.slice(1).toLowerCase() : '')
            .join(' ');
    }

    ensureHistoryLog(engine, executionStartIndex, depth) {
        const history = engine.state.history_log;
        if (!history || ['CUSTOM_SCRIPT', 'CONDITIONAL', 'HIT', 'ACT'].includes(this.type)) return;

        if (this._skipHistoryLog || this._historyLogEntryWritten) return;
        const hasExecutionEntry = history.slice(executionStartIndex).some(entry =>
            entry && typeof entry === 'object' && entry.depth === depth
        );
        if (hasExecutionEntry) return;

        const eventContext = this.payload.eventContext;
        const nestedEventContext = eventContext?.eventContext;
        const source = this.payload.source || eventContext?.source || nestedEventContext?.source;
        const target = this.payload.target || eventContext?.target || nestedEventContext?.target;

        // Always group entries under the active turn player so reactive/retaliation sub-actions
        // never split the turn header; preserve entity ownership in subjectActor for border accents.
        const turnActorId = engine.state.activePlayerId || this.payload.actingPlayerId || engine.currentActionActorId;
        const actor = turnActorId === 'player1' ? 'PLAYER1' : (turnActorId === 'player2' ? 'PLAYER2' : 'SYSTEM');
        const actorName = engine.state.players?.[turnActorId]?.name ||
            (turnActorId === 'player1' ? 'Player 1' : turnActorId === 'player2' ? 'Opponent' : 'System');

        const targetOwnerId = this.payload._preRunTargetOwner || target?.ownerId;
        const sourceOwnerId = this.payload._preRunSourceOwner || source?.ownerId;
        const subjectOwnerId = targetOwnerId || sourceOwnerId || this.payload.actingPlayerId;
        const subjectActor = subjectOwnerId === 'player1'
            ? 'PLAYER1'
            : (subjectOwnerId === 'player2' ? 'PLAYER2' : undefined);

        const actionName = String(this.type || 'ACTION').replace(/_/g, ' ').toLowerCase();
        const sourceAbilityId = this.payload.sourceAbilityId ||
            eventContext?.abilityId || nestedEventContext?.abilityId;
        const sourceAbility = sourceAbilityId
            ? source?.abilities?.find(ability =>
                ability?.abilityId === sourceAbilityId || ability?.instanceId === sourceAbilityId
            ) || engine.state.abilityCatalog?.find(ability => ability?.abilityId === sourceAbilityId)
            : null;
        const cardSnapshot = (entity, ownerId) => entity ? {
            instanceId: entity.instanceId,
            id: entity.id,
            cardId: entity.cardId,
            name: entity.name,
            type: entity.type,
            tribe: entity.tribe,
            ownerId: ownerId || entity.ownerId
        } : undefined;
        const isScalar = value => ['string', 'number', 'boolean'].includes(typeof value);
        const toScalarContext = (context, excludedKeys = []) => Object.fromEntries(
            Object.entries(context || {}).filter(([key, value]) =>
                !key.startsWith('_') && !excludedKeys.includes(key) && isScalar(value)
            )
        );
        const actionContext = toScalarContext(this.payload, [
            'source', 'target', 'eventContext', 'type', 'preventReaction', 'script'
        ]);
        const safeEventContext = {
            ...toScalarContext(nestedEventContext, ['source', 'target', 'eventContext']),
            ...toScalarContext(eventContext, ['source', 'target', 'eventContext'])
        };
        const eventSource = eventContext?.source || nestedEventContext?.source;
        const eventTarget = eventContext?.target || nestedEventContext?.target;
        if (eventSource) safeEventContext.sourceCard = cardSnapshot(eventSource);
        if (eventTarget) safeEventContext.targetCard = cardSnapshot(eventTarget);
        if (Object.keys(safeEventContext).length > 0) actionContext.eventContext = safeEventContext;

        const destination = this.payload.destination || eventContext?.destination;
        const amount = this.payload.amount;
        const statLabels = {
            strength: 'STR',
            health: 'HP',
            maxHealth: 'Max HP',
            armor: 'Armor',
            power: 'Power',
            readiness: 'Readiness',
            cost: 'Cost'
        };
        const statKey = this.payload.stat;
        const shortStat = statKey ? (statLabels[statKey] || statKey) : '';
        const isSameEntity = Boolean(
            !source || !target || (source.instanceId && source.instanceId === target.instanceId)
        );

        let type = this.type;
        let summary = [
            actionName,
            statKey || this.payload.resourceKey,
            destination && `to ${destination}`
        ].filter(Boolean).join(' ');
        let badge = typeof amount === 'number' ? `${amount > 0 ? '+' : ''}${amount}` : '';
        let badgeTone = 'neutral';
        let includeSourceCard = true;
        let resolvedAbilityName = sourceAbility?.name || '';
        let targetPreposition = '';
        let customText = null;

        if (this.type === 'GRANT_ABILITY') {
            const affectedAbility = this._resolveAffectedAbilityName(engine, target);
            resolvedAbilityName = affectedAbility;
            summary = isSameEntity ? 'gained' : 'granted';
            targetPreposition = isSameEntity ? '' : 'to';
            badge = '';
            badgeTone = 'buff';
            customText = isSameEntity
                ? `✨ ${target?.name || 'Unit'} gained '${affectedAbility || 'an ability'}'.`
                : `✨ ${source.name || 'Unit'} granted '${affectedAbility || 'an ability'}' to ${target?.name || 'Unit'}.`;
        } else if (this.type === 'REMOVE_ABILITY') {
            const affectedAbility = this._resolveAffectedAbilityName(engine, target);
            resolvedAbilityName = affectedAbility;
            summary = isSameEntity ? 'lost' : 'removed';
            targetPreposition = isSameEntity ? '' : 'from';
            badge = '';
            badgeTone = 'danger';
            customText = isSameEntity
                ? `🚫 ${target?.name || 'Unit'} lost '${affectedAbility || 'an ability'}'.`
                : `🚫 ${source.name || 'Unit'} removed '${affectedAbility || 'an ability'}' from ${target?.name || 'Unit'}.`;
        } else if (this.type === 'UPDATE_ABILITY_LEVEL') {
            const affectedAbility = this._resolveAffectedAbilityName(engine, target);
            resolvedAbilityName = affectedAbility;
            summary = typeof amount === 'number' && amount < 0 ? 'reduced' : 'upgraded';
            targetPreposition = isSameEntity ? '' : 'on';
            badge = typeof amount === 'number' ? `${amount > 0 ? '+' : ''}${amount}` : '';
            badgeTone = typeof amount === 'number' ? (amount > 0 ? 'buff' : (amount < 0 ? 'danger' : 'neutral')) : 'neutral';
        } else if (this.type === 'HEAL') {
            const overhealAmt = this.payload.overhealAmount ?? this.payload.overheal;
            const isOverheal = Boolean(
                this.payload.isOverheal ||
                this.payload.overhealed ||
                (typeof overhealAmt === 'number' && overhealAmt > 0)
            );
            includeSourceCard = false;
            summary = isOverheal ? 'overhealed' : 'healed';
            if (typeof overhealAmt === 'number' && overhealAmt > 0) {
                badge = typeof amount === 'number' ? `+${amount} HP (+${overhealAmt} Max)` : `+${overhealAmt} Max HP`;
            } else {
                badge = typeof amount === 'number' ? `+${amount} HP` : (isOverheal ? 'Overhealed' : '');
            }
            badgeTone = 'buff';
            customText = `💚 ${target?.name || 'Target'} ${summary}${badge ? ` (${badge})` : ''}.`;
        } else if (this.type === 'MODIFY_STAT' && typeof amount === 'number') {
            includeSourceCard = false;
            summary = amount >= 0 ? `gained ${statKey || 'stat'}` : `lost ${statKey || 'stat'}`;
            badge = `${amount > 0 ? '+' : ''}${amount}${shortStat ? ` ${shortStat}` : ''}`;
            badgeTone = amount > 0 ? 'buff' : (amount < 0 ? 'danger' : 'neutral');
        } else if (this.type === 'SET_STAT') {
            includeSourceCard = false;
            if (statKey === 'line' && amount) {
                summary = `moved to ${amount} line`;
                badge = '';
            } else {
                summary = `${statKey || 'stat'} set to`;
                badge = amount !== undefined ? `${amount}${shortStat ? ` ${shortStat}` : ''}` : '';
            }
        } else if (this.type === 'MODIFY_RESOURCE') {
            const resLabel = this._resolveResourceLabel(engine, this.payload.resourceKey);
            summary = typeof amount === 'number' && amount < 0 ? `lost ${resLabel}` : `gained ${resLabel}`;
            badge = typeof amount === 'number' ? `${amount > 0 ? '+' : ''}${amount} ${resLabel}` : '';
            badgeTone = typeof amount === 'number' ? (amount > 0 ? 'buff' : (amount < 0 ? 'danger' : 'neutral')) : 'neutral';
        } else if (this.type === 'DEAL_DAMAGE') {
            type = 'DAMAGE';
            includeSourceCard = false;
            summary = 'took damage';
            badge = typeof amount === 'number' ? `-${amount} HP` : '';
            badgeTone = typeof amount === 'number' && amount > 0 ? 'danger' : 'neutral';
        } else if (this.type === 'KILL') {
            const isDirectKillEffect = !this.payload._fromDamage && !this.payload.isCombat &&
                source && target && source.instanceId !== target.instanceId;
            includeSourceCard = Boolean(isDirectKillEffect);
            summary = isDirectKillEffect ? 'destroyed' : 'was destroyed';
            badge = 'Destroyed';
            badgeTone = 'danger';
        } else if (this.type === 'TRASH') {
            const isDiscard = String(destination || 'discard').toLowerCase() === 'discard';
            includeSourceCard = false;
            summary = isDiscard ? 'was trashed' : `sent to ${destination}`;
            badge = isDiscard ? 'Trashed' : `To ${destination}`;
            badgeTone = isDiscard ? 'danger' : 'neutral';
        } else if (this.type === 'DISCARD' || this.type === 'MILL') {
            includeSourceCard = false;
            summary = this.type === 'MILL' ? 'was milled' : 'was discarded';
            badge = this.type === 'MILL' ? 'Milled' : 'Discarded';
            badgeTone = 'danger';
        } else if (this.type === 'BANISH') {
            includeSourceCard = false;
            summary = 'was banished';
            badge = 'Banished';
            badgeTone = 'danger';
        } else if (this.type === 'RETURN') {
            includeSourceCard = false;
            summary = 'returned to hand';
            badge = 'To Hand';
        } else if (this.type === 'RECOVER') {
            includeSourceCard = false;
            summary = 'recovered to hand';
            badge = 'To Hand';
            badgeTone = 'buff';
        } else if (this.type === 'REVIVE') {
            includeSourceCard = false;
            summary = 'was revived';
            badge = 'Revived';
            badgeTone = 'buff';
        } else if (this.type === 'SHUFFLE') {
            includeSourceCard = false;
            summary = 'shuffled into deck';
            badge = 'To Deck';
        } else if (this.type === 'TOP_DECK') {
            includeSourceCard = false;
            summary = 'placed on top of deck';
            badge = 'Top Deck';
        } else if (this.type === 'ATTACH') {
            type = 'EQUIP';
            summary = 'attached to';
        } else if (this.type === 'UNATTACH') {
            includeSourceCard = false;
            summary = 'was unattached';
        } else if (this.type === 'TRANSFORM') {
            includeSourceCard = false;
            const formCard = this.payload.cardId
                ? engine.state.catalog?.find(c => c.id === this.payload.cardId || c.name?.toLowerCase() === String(this.payload.cardId).toLowerCase())
                : null;
            summary = 'transformed into';
            badge = formCard?.name || this.payload.cardId || 'New Form';
            badgeTone = 'status';
        } else if (this.type === 'REBEL' || this.type === 'DONATE') {
            includeSourceCard = false;
            summary = this.type === 'REBEL' ? 'rebelled to opponent' : 'was donated';
            badge = 'Control Changed';
            badgeTone = 'status';
        } else if (this.type === 'CANCEL_EVENT') {
            summary = 'cancelled the effect';
            badge = 'Cancelled';
            badgeTone = 'danger';
        } else if (this.type === 'FIELD') {
            includeSourceCard = false;
            summary = 'entered the field';
            badge = 'Fielded';
            badgeTone = 'buff';
        } else if (this.type === 'UNFIELD') {
            includeSourceCard = false;
            summary = destination ? `left field to ${destination}` : 'left the field';
        }

        const entry = {
            text: customText || `⚡ ${summary}${target?.name ? `: ${target.name}` : ''}.`,
            depth,
            turn: engine.state.turnNumber ?? engine.state.turn ?? 1,
            actor,
            actorName,
            type,
            sourceCard: includeSourceCard ? cardSnapshot(source, this.payload._preRunSourceOwner) : null,
            targetCard: cardSnapshot(target, targetOwnerId),
            subjectActor,
            sourceAbilityId,
            abilityName: resolvedAbilityName,
            targetPreposition,
            actionContext,
            summary,
            badge,
            badgeTone,
            isSubEvent: depth > 0
        };

        const finalizedEntry = this.buildHistoryLogEntry(engine, entry);
        if (finalizedEntry === null || finalizedEntry === false || this._skipHistoryLog) {
            this.skipHistoryLog();
            return;
        }

        this.recordHistoryLog(engine, finalizedEntry || entry, executionStartIndex);
    }

    /**
     * Optional child-class hook to customize or suppress the auto-generated history entry.
     * Return a modified entry object, or null/false to skip logging.
     */
    buildHistoryLogEntry(engine, entry) {
        return entry;
    }

    recordHistoryLog(engine, entry, insertionIndex) {
        const history = engine.state.history_log;
        if (!history) return;

        if (typeof insertionIndex === 'number') {
            history.splice(Math.min(Math.max(0, insertionIndex), history.length), 0, entry);
        } else {
            history.push(entry);
        }
        this._historyLogEntryWritten = true;
    }

    skipHistoryLog() {
        this._skipHistoryLog = true;
    }

    emitWouldEvents(engine) {
        if (engine.emit(`WOULD_${this.type}`, this.payload).cancelled) return true;
        if (this.passiveType && engine.emit(`WOULD_${this.passiveType}`, this.payload).cancelled) return true;
        return false;
    }

    emitModifyEvents(engine) {
        engine.emit(`MODIFY_${this.type}`, this.payload);
        if (this.passiveType) engine.emit(`MODIFY_${this.passiveType}`, this.payload);
    }

    emitOnEvents(engine) {
        engine.emit(`ON_${this.type}`, this.payload);
        if (this.passiveType) engine.emit(`ON_${this.passiveType}`, this.payload);
    }

    processLeavesPlay(engine) {
        const manifest = ACTION_MANIFEST[this.type];
        if (!manifest || !manifest.isLeavesPlay || !this.payload.target) return;

        const target = this.payload.target;
        if (this.isDeferringToUnfield(engine, target)) return;

        // Ensure that if the entity leaving play is currently attached to something,
        // we formally unattach it so the host's WHILE_ATTACHED effects are reverted.
        const loc = findEntityLocation(engine, target);
        if (loc && loc.zone === 'attachment' && this.type !== 'UNATTACH') {
            const UnattachClass = ACTION_REGISTRY['UNATTACH'];
            if (UnattachClass) new UnattachClass({ target: target }).run(engine);
        }

        this.unattachChildren(engine, target);
        this.revertTemporaryEffects(engine, target);
        this.resetBaseStats(target);
    }

    isDeferringToUnfield(engine, target) {
        const loc = findEntityLocation(engine, target);
        const isOnField = loc && ['front', 'mid', 'back', 'sheltered', 'sideline', 'taunt', 'bodyguard', 'avatar'].includes(loc.zone);
        return isOnField && this.type !== 'UNFIELD';
    }

    unattachChildren(engine, target) {
        if (!target.attachments || target.attachments.length === 0) return;
        const atts = [...target.attachments];
        const UnattachClass = ACTION_REGISTRY['UNATTACH'];
        if (UnattachClass) {
            for (const att of atts) new UnattachClass({ target: att }).run(engine);
        }
    }

    revertTemporaryEffects(engine, target) {
        if (!target.activeEffects) return;
        const effectsToRevert = [];
        for (let i = target.activeEffects.length - 1; i >= 0; i--) {
            const eff = target.activeEffects[i];
            if (eff.duration !== 'PERMANENT') {
                effectsToRevert.push(eff);
                target.activeEffects.splice(i, 1);
            }
        }
        for (const eff of effectsToRevert) {
            if (eff.type !== 'SUMMON') revertEffect(engine, target, eff, true);
        }
    }

    resetBaseStats(target) {
        target.lifetimeAbilityUses = {};
        if (target.originalOwnerId && target.ownerId !== target.originalOwnerId) target.ownerId = target.originalOwnerId;
        if (target.maxHealth !== undefined && target.maxHealth !== null) target.health = target.maxHealth;
        if (target.originalPower !== undefined && target.originalPower !== null) target.power = target.originalPower;
        if (target.originalStrength !== undefined && target.originalStrength !== null) target.strength = target.originalStrength;
    }

    sweepActionEffects(engine) {
        for (const pId of ['player1', 'player2']) {
            const p = engine.state.players[pId];
            if (p && p.lines) {
                for (const line in p.lines) {
                    if (p.lines[line]) p.lines[line].forEach(ent => this.cleanseEntityEffects(engine, ent));
                }
            }
            if (p) {
                ['hand', 'deck', 'discard', 'banish'].forEach(z => {
                    if (p[z]) p[z].forEach(ent => this.cleanseEntityEffects(engine, ent));
                });
            }
        }
        if (engine.state.equator) engine.state.equator.forEach(ent => this.cleanseEntityEffects(engine, ent));
    }

    cleanseEntityEffects(engine, ent) {
        if (!ent) return;
        if (ent.attachments && ent.attachments.length > 0) {
            [...ent.attachments].forEach(att => this.cleanseEntityEffects(engine, att));
        }
        if (ent.activeEffects) {
            for (let i = ent.activeEffects.length - 1; i >= 0; i--) {
                if (ent.activeEffects[i].duration === 'ACTION') {
                    const eff = ent.activeEffects[i];
                    ent.activeEffects.splice(i, 1);
                    revertEffect(engine, ent, eff);
                }
            }
        }
    }

    execute(engine) {
        console.warn(`Base Action execute called for ${this.type}. Missing subclass implementation.`);
    }

    executeZoneMovement(engine, defaultDestination) {
        const loc = findEntityLocation(engine, this.payload.target);
        if (!loc) return;
        // FIX: Check this.payload.destination first (injected by interceptors) before falling back!
        const dest = this.payload.destination || this.payload.eventContext?.destination || defaultDestination;

        if (['front', 'mid', 'back', 'sheltered', 'sideline', 'taunt', 'bodyguard', 'avatar'].includes(loc.zone)) {
            const UnfieldAction = ACTION_REGISTRY['UNFIELD'];
            if (UnfieldAction) {
                new UnfieldAction({
                    target: this.payload.target,
                    destination: dest,
                    eventContext: this.payload.eventContext,
                    _suppressHistoryLog: true
                }).run(engine);
            }
        } else {
            moveEntity(engine, this.payload.target, this.payload.target.ownerId || loc.playerId, dest);
        }
    }
}

export function registerEffect(engine, target, payload, extraData = {}) {
    const { duration, type, source } = payload;
    if (!duration || duration === 'INSTANT' || duration === 'PERMANENT') return;

    initializeActiveEffects(target);
    const expiresAt = calculateExpiration(engine, duration);
    const safePayload = createSafePayload(payload);

    appendEffect(engine, target, type, duration, expiresAt, source, safePayload, extraData);
}

function initializeActiveEffects(target) {
    if (!target.activeEffects) target.activeEffects = [];
}

function calculateExpiration(engine, duration) {
    if (duration === 'BRIEF') return engine.state.activePlayerId;
    if (duration === 'TEMPORARY') return engine.state.activePlayerId === 'player1' ? 'player2' : 'player1';
    return null;
}

function createSafePayload(payload) {
    const safePayload = { ...payload };
    delete safePayload.source;
    delete safePayload.target;
    delete safePayload.eventContext;
    return safePayload;
}

function appendEffect(engine, target, type, duration, expiresAt, source, safePayload, extraData) {
    target.activeEffects.push({
        id: 'eff_' + engine.state.history_log.length + '_' + target.activeEffects.length,
        type, duration, expiresAt,
        sourceId: source ? source.instanceId : null,
        ...safePayload,
        ...extraData
    });
}

export function revertEffect(engine, target, effect, isLeavingPlay = false) {
    if (effect.type === 'MODIFY_STAT') revertModifyStat(target, effect);
    else if (effect.type === 'MODIFY_RESOURCE') revertModifyResource(engine, target, effect);
    else if (effect.type === 'SET_STAT') revertSetStat(engine, target, effect, isLeavingPlay);
    else if (effect.type === 'UPDATE_ABILITY_LEVEL') revertAbilityLevel(engine, target, effect);
    else if (effect.type === 'GRANT_ABILITY') revertGrantAbility(target, effect);
    else if (effect.type === 'REMOVE_ABILITY') revertRemoveAbility(target, effect, isLeavingPlay);
    else if (effect.type === 'SUMMON') revertSummon(engine, target);
    else if (effect.type === 'ATTACH') revertAttach(engine, target, effect);
    else if (effect.type === 'REBEL' || effect.type === 'DONATE') revertControlChange(engine, target, effect);
    else if (effect.type === 'TRANSFORM') revertTransform(engine, target, effect);
}

function revertAbilityLevel(engine, target, effect) {
    const remainingEffects = (target.activeEffects || []).filter(activeEffect =>
        activeEffect.id !== effect.id &&
        activeEffect.type === 'UPDATE_ABILITY_LEVEL' &&
        activeEffect.abilityId === effect.abilityId &&
        activeEffect.abilityInstanceId === effect.abilityInstanceId
    );
    if (remainingEffects.length > 0) {
        const latestEffect = remainingEffects[remainingEffects.length - 1];
        engine.updateAbilityLevel(engine.state, target, effect.abilityId, latestEffect.newParamX);
        return;
    }

    const abilityIndex = target.abilities?.findIndex(ability =>
        ability && typeof ability === 'object' &&
        ability.abilityId === effect.abilityId &&
        ability.instanceId === effect.abilityInstanceId
    ) ?? -1;
    if (abilityIndex !== -1 && effect.originalAbility) {
        const abilities = target.abilities.slice();
        abilities[abilityIndex] = JSON.parse(JSON.stringify(effect.originalAbility));
        target.abilities = abilities;
    }

    if (effect.originalGrantEffect && target.activeEffects) {
        const grantIndex = target.activeEffects.findIndex(activeEffect =>
            activeEffect.type === 'GRANT_ABILITY' &&
            (activeEffect.grantedAbilityInstanceId === effect.abilityInstanceId ||
                activeEffect.grantedAbilityId === effect.abilityId)
        );
        if (grantIndex !== -1) {
            const activeEffects = target.activeEffects.slice();
            activeEffects[grantIndex] = JSON.parse(JSON.stringify(effect.originalGrantEffect));
            target.activeEffects = activeEffects;
        }
    }
}

function revertModifyStat(target, effect) {
    target[effect.stat] -= effect.delta;
    if (effect.stat === 'maxHealth') {
        if (effect.delta < 0) {
            target.health = (target.health || 0) + Math.abs(effect.delta);
        } else if (target.maxHealth !== undefined && target.maxHealth !== null && target.health > target.maxHealth) {
            target.health = Math.max(0, target.maxHealth);
        }
    }
}

function revertModifyResource(engine, target, effect) {
    const loc = findEntityLocation(engine, target);
    const pId = loc ? loc.playerId : null;
    if (pId) {
        const p = engine.state.players[pId];
        if (p.resources[effect.resourceKey]) {
            p.resources[effect.resourceKey].current -= effect.delta;
        }
    }
}

function revertSetStat(engine, target, effect, isLeavingPlay) {
    if (effect.stat === 'health') {
        // If a delta was recorded, restore it dynamically
        if (effect.delta !== undefined) {
            target.health -= effect.delta; // Subtracting a negative delta restores health
            if (target.maxHealth !== undefined && target.maxHealth !== null) {
                target.health = Math.min(target.health, target.maxHealth);
            }
        } else {
            // Fallback for older engine logs
            target.health = Math.min(target.health, effect.originalValue);
        }
    } else if (effect.stat === 'line') {
        revertLineChange(engine, target, effect, isLeavingPlay);
    } else if (typeof effect.originalValue === 'number' && typeof effect.delta === 'number') {
        revertNumericSetStat(target, effect);
    } else {
        revertGenericSetStat(target, effect);
    }
}

function revertLineChange(engine, target, effect, isLeavingPlay) {
    let remainingEffect = findRemainingSetStatEffect(target, effect);
    const defaultLine = target.defaultLine || 'mid';
    const dest = remainingEffect ? remainingEffect.amount : (effect.originalValue || defaultLine);

    if (target.line !== dest) {
        target.line = dest;
        if (!isLeavingPlay) {
            const loc = findEntityLocation(engine, target);
            if (loc && loc.playerId && loc.zone !== dest && loc.zone !== 'sideline' && loc.zone !== 'attachment') {
                moveEntity(engine, target, loc.playerId, dest);
                engine.state.history_log.push({ text: `🔄 '${target.name}' returned to ${dest} line.`, depth: Math.max(0, engine._logDepth || 0) });
            }
        }
    }
}

function revertNumericSetStat(target, effect) {
    target[effect.stat] -= effect.delta;
    if (effect.stat === 'maxHealth') {
        if (effect.delta < 0) {
            target.health = (target.health || 0) + Math.abs(effect.delta);
        } else if (target.maxHealth !== undefined && target.maxHealth !== null && target.health > target.maxHealth) {
            target.health = Math.max(0, target.maxHealth);
        }
    }
}

function revertGenericSetStat(target, effect) {
    let remainingEffect = findRemainingSetStatEffect(target, effect);
    const oldVal = target[effect.stat];
    target[effect.stat] = remainingEffect ? remainingEffect.amount : effect.originalValue;

    if (effect.stat === 'maxHealth') {
        const revertedDelta = target[effect.stat] - oldVal;
        if (revertedDelta > 0) {
            target.health = (target.health || 0) + revertedDelta;
        } else if (target.maxHealth !== undefined && target.maxHealth !== null && target.health > target.maxHealth) {
            target.health = Math.max(0, target.maxHealth);
        }
    }
}

function findRemainingSetStatEffect(target, effect) {
    if (!target.activeEffects) return null;
    const others = target.activeEffects.filter(e => e.type === 'SET_STAT' && e.stat === effect.stat && e.id !== effect.id);
    return others.length > 0 ? others[others.length - 1] : null;
}

function revertGrantAbility(target, effect) {
    if (target.abilities) {
        const idx = target.abilities.findIndex(a => a.abilityId === effect.grantedAbilityId);
        if (idx > -1) target.abilities.splice(idx, 1);
    }
}

function revertRemoveAbility(target, effect, isLeavingPlay) {
    const restoredEffects = isLeavingPlay
        ? (effect.restoredEffects || []).filter(restoredEffect => restoredEffect.duration === 'PERMANENT')
        : (effect.restoredEffects || []);
    const restoredAbilities = isLeavingPlay
        ? (effect.restoredAbilities || []).filter(ability => !hasExpiringGrant(ability, effect.restoredEffects || []))
        : (effect.restoredAbilities || []);

    if (restoredAbilities.length > 0) {
        if (!target.abilities) target.abilities = [];
        restoredAbilities.forEach(ab => target.abilities.push(ab));
    }
    if (restoredEffects.length > 0) {
        if (!target.activeEffects) target.activeEffects = [];
        restoredEffects.forEach(e => target.activeEffects.push(e));
    }
}

function hasExpiringGrant(ability, restoredEffects) {
    return restoredEffects.some(restoredEffect => {
        if (restoredEffect.type !== 'GRANT_ABILITY' || restoredEffect.duration === 'PERMANENT') return false;
        if (restoredEffect.grantedAbilityInstanceId && ability.instanceId) {
            return restoredEffect.grantedAbilityInstanceId === ability.instanceId;
        }
        return restoredEffect.grantedAbilityId === ability.abilityId;
    });
}

function revertSummon(engine, target) {
    const UnfieldAction = ACTION_REGISTRY['UNFIELD'];
    if (UnfieldAction) new UnfieldAction({ target: target }).run(engine);
}

function revertAttach(engine, target, effect) {
    if (target.attachments) {
        const attIdx = target.attachments.findIndex(a => a.instanceId === effect.sourceId);
        if (attIdx > -1) {
            const att = target.attachments[attIdx];
            const UnattachAction = ACTION_REGISTRY['UNATTACH'];
            if (UnattachAction) new UnattachAction({ target: att }).run(engine);
        }
    }
}

function revertControlChange(engine, target, effect) {
    const loc = findEntityLocation(engine, target);
    if (loc && effect.originalOwnerId && loc.playerId !== effect.originalOwnerId) {
        moveEntity(engine, target, effect.originalOwnerId, loc.zone);
        target.ownerId = effect.originalOwnerId;
        engine.state.history_log.push({ text: `🔄 '${target.name}' returned to its original owner.`, depth: Math.max(0, engine._logDepth || 0) });
    }
}

function revertTransform(engine, target, effect) {
    const TransformActionClass = ACTION_REGISTRY['TRANSFORM'];
    if (TransformActionClass && effect.originalCardId) {
        engine.state.history_log.push({ text: `🔄 '${target.name}' reverted to its original form.`, depth: Math.max(0, engine._logDepth || 0) });
        new TransformActionClass({ target: target, cardId: effect.originalCardId, duration: 'INSTANT' }).run(engine);
    }
}

export function sweepTurnEffects(engine, endingPlayerId) {
    // Nest end-of-turn cleanses & line returns one level underneath "Ended turn"
    const prevLogDepth = engine._logDepth || 0;
    engine._logDepth = prevLogDepth + 1;
    try {
        for (const pId of ['player1', 'player2']) {
            const p = engine.state.players[pId];
            for (const line in p.lines) {
                if (p.lines[line]) {
                    [...p.lines[line]].forEach(u => cleanseRecursive(engine, u, endingPlayerId));
                }
            }
            [...p.hand].forEach(u => cleanseRecursive(engine, u, endingPlayerId));
        }
        if (engine.state.equator) {
            engine.state.equator.forEach(u => cleanseRecursive(engine, u, endingPlayerId));
        }
    } finally {
        engine._logDepth = prevLogDepth;
    }
}

function cleanseRecursive(engine, ent, endingPlayerId) {
    if (!ent) return;

    if (ent.attachments && ent.attachments.length > 0) {
        [...ent.attachments].forEach(att => cleanseRecursive(engine, att, endingPlayerId));
    }

    const CleanseAction = ACTION_REGISTRY['CLEANSE'];
    if (CleanseAction) new CleanseAction({ target: ent, endingPlayerId }).run(engine);
}