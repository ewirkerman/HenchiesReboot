export function escapeHtml(value) {
    return String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

export class CardCatalogResolver {
    constructor({ getWindow = () => window, cardLookupMap = new Map() } = {}) {
        this.getWindow = getWindow;
        this.cardLookupMap = cardLookupMap;
    }

    getGlobalList(...properties) {
        const browserWindow = this.getWindow();
        if (!browserWindow) return [];

        const states = [
            browserWindow.ClientState,
            browserWindow.StudioState,
            browserWindow.CardState,
            browserWindow.ClientState?.matchState,
            browserWindow.ClientState?.gameState,
            browserWindow.ClientState?.state,
            browserWindow.matchState,
            browserWindow.gameState
        ];

        for (const state of states) {
            if (!state) continue;
            for (const property of properties) {
                if (Array.isArray(state[property]) && state[property].length > 0) {
                    return state[property];
                }
            }
        }
        return [];
    }

    resolve(key) {
        const stored = this.cardLookupMap.get(String(key)) || null;
        const lookupIds = new Set(
            [stored?.id, stored?.cardId, key]
                .filter(Boolean)
                .map(value => String(value))
        );
        const lookupName = (stored?.name || key || '').trim().toLowerCase();

        const matchCard = list => {
            if (!Array.isArray(list) || list.length === 0) return null;
            return list.find(card =>
                card && (
                    (card.id && lookupIds.has(String(card.id))) ||
                    (card.cardId && lookupIds.has(String(card.cardId)))
                )
            ) || list.find(card =>
                card?.name?.trim().toLowerCase() === lookupName
            ) || null;
        };

        const catalogCards = this.getGlobalList('allCards', 'cards', 'catalog');
        const catalogMatch = matchCard(catalogCards);
        if (catalogMatch) return catalogMatch;

        const browserWindow = this.getWindow();
        if (browserWindow?.__GAME_CARD_CACHE) {
            const cachedCards = Array.from(browserWindow.__GAME_CARD_CACHE.values());
            const cacheMatch = matchCard(cachedCards);
            if (cacheMatch) return cacheMatch;
        }

        return stored;
    }

    inspect(key, customInspectHandler) {
        const card = this.resolve(key);
        if (!card) return;

        const allAbilities = this.getGlobalList(
            'allAbilitiesRegistry',
            'allAbilities',
            'abilities',
            'abilityCatalog'
        );

        if (typeof customInspectHandler === 'function') {
            customInspectHandler(card, allAbilities);
            return;
        }

        const browserWindow = this.getWindow();
        if (typeof browserWindow?.inspectCard === 'function') {
            const json = encodeURIComponent(JSON.stringify(card)).replace(/'/g, '%27');
            browserWindow.inspectCard(json);
        } else if (typeof browserWindow?.openInspectionModal === 'function') {
            browserWindow.openInspectionModal(card, allAbilities);
        } else {
            console.warn('[ActionLog] inspectCard / openInspectionModal not found on window.', card);
        }
    }
}

export class ReplayPreviewBuilder {
    constructor({ getWindow = () => window, getReplayStates = () => [] } = {}) {
        this.getWindow = getWindow;
        this.getReplayStates = getReplayStates;
    }

    findEntityInState(state, instanceId, nameFallback = null, preferredOwnerId = null) {
        if (!state) return null;

        const scanAll = predicate => {
            const matches = [];
            for (const item of state.equator || []) {
                if (predicate(item)) {
                    matches.push({ entity: item, ownerId: item.ownerId || state.activePlayerId, zone: 'equator', isField: false });
                }
                for (const attachment of item.attachments || []) {
                    if (predicate(attachment)) {
                        matches.push({ entity: attachment, ownerId: attachment.ownerId || item.ownerId, zone: 'attachment', host: item, isField: false });
                    }
                }
            }

            for (const [ownerId, player] of Object.entries(state.players || {})) {
                for (const [zone, cards] of Object.entries(player.lines || {})) {
                    for (const item of cards || []) {
                        if (predicate(item)) {
                            matches.push({ entity: item, ownerId: item.ownerId || ownerId, zone, isField: true });
                        }
                        for (const attachment of item.attachments || []) {
                            if (predicate(attachment)) {
                                matches.push({ entity: attachment, ownerId: attachment.ownerId || item.ownerId || ownerId, zone: 'attachment', host: item, isField: true });
                            }
                        }
                    }
                }
                for (const zone of ['hand', 'discard', 'banish', 'deck']) {
                    for (const item of player[zone] || []) {
                        if (predicate(item)) {
                            matches.push({ entity: item, ownerId: item.ownerId || ownerId, zone, isField: false });
                        }
                    }
                }
            }
            return matches;
        };

        let matches = [];
        if (instanceId) {
            matches = scanAll(item => item.instanceId === instanceId);
        }
        if (matches.length === 0 && nameFallback) {
            const name = String(nameFallback).trim().toLowerCase();
            matches = scanAll(item => String(item.name || '').trim().toLowerCase() === name);
        }
        if (matches.length === 0) return null;
        if (preferredOwnerId) {
            const preferred = matches.find(match => match.ownerId === preferredOwnerId);
            if (preferred) return preferred;
        }
        return matches.find(match => match.isField) || matches[0];
    }

    resolveStepEntityId(ref, displayState, preState, postState, knownIds = [], preferredOwnerId = null) {
        if (!ref) return null;
        const instanceId = typeof ref === 'object' ? ref.instanceId : null;
        const name = typeof ref === 'object' ? ref.name : ref;

        if (instanceId) {
            const post = this.findEntityInState(postState, instanceId, null, preferredOwnerId);
            if (post) return post.entity.instanceId || instanceId;
            const display = this.findEntityInState(displayState, instanceId, null, preferredOwnerId);
            if (display) return display.entity.instanceId || instanceId;
            const pre = this.findEntityInState(preState, instanceId, null, preferredOwnerId);
            if (pre) return pre.entity.instanceId || instanceId;
            if (knownIds.includes(instanceId)) return instanceId;
            return null;
        }

        if (name) {
            let match = this.findEntityInState(displayState, null, name, preferredOwnerId);
            if (!match) match = this.findEntityInState(postState, null, name, preferredOwnerId);
            if (!match) match = this.findEntityInState(preState, null, name, preferredOwnerId);
            return match?.entity?.instanceId || null;
        }
        return null;
    }

    collectFieldEntities(state) {
        const result = new Map();
        if (!state?.players) return result;
        for (const [ownerId, player] of Object.entries(state.players)) {
            for (const [zone, cards] of Object.entries(player.lines || {})) {
                for (const card of cards || []) {
                    if (card?.instanceId) {
                        result.set(card.instanceId, { entity: card, ownerId: card.ownerId || ownerId, zone, isField: true });
                    }
                }
            }
        }
        for (const card of state.equator || []) {
            if (card?.instanceId) {
                result.set(card.instanceId, { entity: card, ownerId: card.ownerId || state.activePlayerId, zone: 'equator', isField: true });
            }
        }
        return result;
    }

    build(rootEvent, events) {
        const states = this.getReplayStates();
        const step = rootEvent.replayStep;
        const browserWindow = this.getWindow();
        const resolveState = index => (
            typeof browserWindow?.resolveTimelineState === 'function'
                ? browserWindow.resolveTimelineState(states, index)
                : states?.[index]
        );
        const preState = resolveState(step - 1);
        const postState = resolveState(step);
        if (!preState || !postState) return null;

        const displayState = JSON.parse(JSON.stringify(preState));
        const liveState = browserWindow?.ClientState?.gameState;
        if (liveState?.abilityCatalog) Object.defineProperty(displayState, 'abilityCatalog', { value: liveState.abilityCatalog, enumerable: false, configurable: true });
        if (liveState?.catalog) Object.defineProperty(displayState, 'catalog', { value: liveState.catalog, enumerable: false, configurable: true });
        if (liveState?.tribeCatalog) Object.defineProperty(displayState, 'tribeCatalog', { value: liveState.tribeCatalog, enumerable: false, configurable: true });

        const stepEvents = events.filter(event => event.replayStep === step);
        const ownerId = rootEvent.actor === 'PLAYER1' ? 'player1' : (rootEvent.actor === 'PLAYER2' ? 'player2' : preState.activePlayerId);
        const spotlight = new Map();
        const spotlightZones = new Set();
        const arrows = [];
        const deltas = new Map();

        const addDelta = (id, text, tone = 'neutral') => {
            if (!id || !text) return;
            if (!deltas.has(id)) deltas.set(id, []);
            const list = deltas.get(id);
            if (!list.some(delta => delta.text === text)) list.push({ text, tone });
        };

        let sourceId = rootEvent.sourceCard?.instanceId || null;
        let sourceName = rootEvent.sourceCard?.name || null;
        let sourcePre = this.findEntityInState(displayState, sourceId, sourceId ? null : sourceName, ownerId);
        let sourcePost = this.findEntityInState(postState, sourceId || sourcePre?.entity?.instanceId, (sourceId || sourcePre?.entity?.instanceId) ? null : sourceName, ownerId);
        if (!sourceId) sourceId = sourcePre?.entity?.instanceId || sourcePost?.entity?.instanceId || null;

        if (rootEvent.type === 'PLAY_CARD' && (sourcePre || sourcePost)) {
            const cardObject = JSON.parse(JSON.stringify(sourcePost?.entity || sourcePre?.entity));
            const cardOwner = sourcePost?.ownerId || sourcePre?.ownerId || ownerId;
            sourceId = cardObject.instanceId || sourceId;
            const hand = displayState.players?.[cardOwner]?.hand;
            if (Array.isArray(hand)) {
                const index = hand.findIndex(card => card.instanceId === sourceId);
                if (index !== -1) hand.splice(index, 1);
            }
            if (cardObject.type === 'spell' || (sourcePost && !sourcePost.isField && sourcePost.zone !== 'equator')) {
                displayState.equator ||= [];
                if (!displayState.equator.some(card => card.instanceId === sourceId)) displayState.equator.push(cardObject);
                const destination = sourcePost?.zone || 'discard';
                if (['discard', 'banish', 'hand'].includes(destination)) {
                    arrows.push({ fromType: 'card', fromId: sourceId, toType: 'zone', toOwner: cardOwner, toZone: destination, color: 'cyan', dashed: true, label: destination === 'hand' ? 'Returned to Hand' : (destination === 'banish' ? 'Banished' : 'To Discard') });
                    spotlightZones.add(`${cardOwner}:${destination}`);
                }
            } else if (sourcePost?.isField || sourcePost?.zone === 'equator') {
                if (sourcePost.zone === 'equator') {
                    displayState.equator ||= [];
                    if (!displayState.equator.some(card => card.instanceId === sourceId)) displayState.equator.push(cardObject);
                } else if (displayState.players?.[cardOwner]?.lines?.[sourcePost.zone]) {
                    const line = displayState.players[cardOwner].lines[sourcePost.zone];
                    if (!line.some(card => card.instanceId === sourceId)) line.push(cardObject);
                }
                addDelta(sourceId, 'Played', 'buff');
            }
        } else if (rootEvent.type === 'HARVEST' && (sourcePre || sourcePost)) {
            const cardObject = JSON.parse(JSON.stringify(sourcePre?.entity || sourcePost?.entity));
            const cardOwner = sourcePre?.ownerId || sourcePost?.ownerId || ownerId;
            sourceId = cardObject.instanceId || sourceId;
            const hand = displayState.players?.[cardOwner]?.hand;
            if (Array.isArray(hand)) {
                const index = hand.findIndex(card => card.instanceId === sourceId);
                if (index !== -1) hand.splice(index, 1);
            }
            displayState.equator ||= [];
            if (!displayState.equator.some(card => card.instanceId === sourceId)) displayState.equator.push(cardObject);
            if (rootEvent.badge) addDelta(sourceId, rootEvent.badge, 'buff');
            arrows.push({ fromType: 'card', fromId: sourceId, toType: 'zone', toOwner: cardOwner, toZone: 'discard', color: 'amber', dashed: true, label: 'Harvested' });
            spotlightZones.add(`${cardOwner}:discard`);
        }

        if (sourceId) spotlight.set(sourceId, 'source');

        const knownStepIds = [
            sourceId,
            rootEvent.targetCard?.instanceId,
            ...stepEvents.map(event => event.sourceCard?.instanceId),
            ...stepEvents.map(event => event.targetCard?.instanceId)
        ].filter(Boolean);

        const effectTargets = new Set();
        const trashedIds = new Set();
        for (const stepEvent of stepEvents) {
            const preferredOwner = stepEvent.subjectActor === 'PLAYER1' ? 'player1' : (stepEvent.subjectActor === 'PLAYER2' ? 'player2' : null);
            const targetId = this.resolveStepEntityId(stepEvent.targetCard, displayState, preState, postState, knownStepIds, preferredOwner);
            if (targetId) {
                if (!knownStepIds.includes(targetId)) knownStepIds.push(targetId);
                if (targetId !== sourceId) {
                    effectTargets.add(targetId);
                    if (!spotlight.has(targetId)) spotlight.set(targetId, 'target');
                }
                if (stepEvent.type === 'TRASH') {
                    trashedIds.add(targetId);
                } else if (stepEvent.badge && ['DAMAGE', 'STATUS', 'ABILITY', 'MODIFY_STAT', 'SET_STAT'].includes(stepEvent.type)) {
                    addDelta(targetId, stepEvent.badge, stepEvent.badgeTone || 'neutral');
                }
            }
        }

        const effectColor = rootEvent.type === 'ATTACK' ? 'rose' : (['PLAY_CARD', 'ABILITY'].includes(rootEvent.type) ? 'fuchsia' : 'amber');
        if (sourceId) {
            for (const targetId of effectTargets) {
                arrows.push({ fromType: 'card', fromId: sourceId, toType: 'card', toId: targetId, color: effectColor, dashed: false });
            }
        }

        const preField = this.collectFieldEntities(preState);
        const postField = this.collectFieldEntities(postState);
        for (const [entityId, info] of preField.entries()) {
            if (postField.has(entityId)) continue;
            const afterLocation = this.findEntityInState(postState, entityId);
            const destination = afterLocation?.zone || 'discard';
            const destinationOwner = afterLocation?.ownerId || info.ownerId;
            if (destination === 'discard' || destination === 'banish') {
                const label = trashedIds.has(entityId) ? '🗑️ Trashed' : (destination === 'banish' ? 'Banished' : '💀 Destroyed');
                spotlight.set(entityId, 'danger');
                addDelta(entityId, label, 'danger');
                arrows.push({ fromType: 'card', fromId: entityId, toType: 'zone', toOwner: destinationOwner, toZone: destination, color: 'rose', dashed: true, label: destination === 'banish' ? 'To Banish' : 'To Discard' });
                spotlightZones.add(`${destinationOwner}:${destination}`);
            } else if (destination === 'hand') {
                if (!spotlight.has(entityId)) spotlight.set(entityId, 'target');
                addDelta(entityId, '↩ To Hand', 'zone');
                arrows.push({ fromType: 'card', fromId: entityId, toType: 'zone', toOwner: destinationOwner, toZone: 'hand', color: 'cyan', dashed: true, label: '↩ To Hand' });
            }
        }

        const labelParts = [
            rootEvent.sourceCard?.name,
            rootEvent.summary,
            rootEvent.abilityName,
            rootEvent.targetCard?.name
        ].filter(Boolean);

        return {
            eventId: rootEvent.id,
            replayStep: step,
            turn: rootEvent.turn,
            actorName: rootEvent.actorName,
            label: labelParts.join(' '),
            displayState,
            spotlight,
            spotlightZones,
            arrows,
            deltas
        };
    }
}
