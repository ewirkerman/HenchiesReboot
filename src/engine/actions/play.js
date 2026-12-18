import { Action, ACTION_REGISTRY } from './core.js';
import {
    cloneEntityFast,
    findEntityLocation,
    hasEngineFlag,
    isFieldZone,
    markHiddenInformationReveal,
    moveEntity,
    normalizeEntityCooldownGroups
} from '../utils.js';
import { FieldAction } from './field.js';
import { SetStatAction } from './set_stat.js';

export class PlayAction extends Action {
    execute(engine) {
        const loc = findEntityLocation(engine, this.payload.target);
        const ownerId = loc ? loc.playerId : (this.payload.target?.ownerId || engine.state.activePlayerId);

        const instance = cloneEntityFast(this.payload.target, null);
        instance._cowPile = false;
        instance.maxHealth = instance.maxHealth || instance.health || 1;
        if (instance.health === undefined || instance.health <= 0) instance.health = instance.maxHealth;
        instance.readiness = (instance.type === 'artifact' || instance.type === 'boon') ? 1 : 0;
        if (hasEngineFlag(engine.state, instance, 'PLAY_EXHAUSTS')) instance.readiness = -1;
        instance.armor = 0;
        normalizeEntityCooldownGroups(instance);

        // Spells go to the equator temporarily so they exist in a valid zone before being Trashed
        let destZone = (instance.type === 'artifact' || instance.type === 'equipment' || instance.type === 'spell')
            ? 'equator'
            : (instance.type === 'boon' ? 'avatar' : (this.payload.targetLine || 'back'));

        if (instance.type === 'unit') {
            instance.defaultLine = instance.defaultLine || 'mid';
            if (instance.defaultLine !== 'mid') {
                destZone = instance.defaultLine;
            }
        }

        if (loc && loc.array) {
            loc.array[loc.index] = instance;
        }
        this.payload.target = instance;

        if (!engine.state?.simulation) {
            // Emit a clean, structured history entry (no raw [instanceId=...] in player-facing text)
            const depth = this.getLogDepth(engine);
            const actor = ownerId === 'player1' ? 'PLAYER1' : (ownerId === 'player2' ? 'PLAYER2' : 'SYSTEM');
            const actorName = engine.state.players?.[ownerId]?.name || (ownerId === 'player1' ? 'Player 1' : 'Opponent');
            const turn = engine.state.turnNumber ?? engine.state.turn ?? 1;
            const zoneSummary = instance.type === 'unit' ? `played to ${destZone} line` : 'played';
            const costBadge = typeof instance.cost === 'number' ? `${instance.cost} Cost` : '';

            engine.state.history_log.push({
                text: `🃏 ${actorName} ${zoneSummary} ${instance.name}.`,
                depth,
                turn,
                actor,
                actorName,
                type: 'PLAY_CARD',
                sourceCard: {
                    instanceId: instance.instanceId,
                    id: instance.id,
                    cardId: instance.cardId,
                    name: instance.name,
                    type: instance.type,
                    tribe: instance.tribe
                },
                summary: zoneSummary,
                badge: costBadge,
                badgeTone: 'neutral',
                isSubEvent: depth > 0
            });
        }

        if (instance.type !== 'spell' && isFieldZone(destZone)) {
            const FieldActionClass = ACTION_REGISTRY['FIELD'] || FieldAction;
            const fielded = new FieldActionClass({
                source: this.payload.source,
                target: instance,
                destination: destZone,
                eventContext: this.payload.eventContext,
                actingPlayerId: ownerId,
                _ownerId: ownerId,
                _allowUnlocated: !loc,
                _suppressHistoryLog: true,
                _onPlaced: (eng, placed, finalZone) => {
                    if (placed.type === 'unit') {
                        placed.line = placed.defaultLine || 'mid';
                        if (finalZone !== placed.line) {
                            const tempEffect = new SetStatAction({
                                source: placed,
                                target: placed,
                                stat: 'line',
                                amount: finalZone,
                                duration: 'TEMPORARY'
                            });
                            tempEffect.execute(eng);
                        } else {
                            placed.line = finalZone;
                        }
                    }
                }
            }).run(engine);

            // If WOULD_FIELD / WOULD_BE_FIELDED cancelled entering the field, move the spent card
            // out of hand/deck into discard rather than leaving it unspent in hand/deck.
            if (!fielded) {
                const postLoc = findEntityLocation(engine, instance);
                if (postLoc && (postLoc.zone === 'hand' || postLoc.zone === 'deck')) {
                    moveEntity(engine, instance, ownerId, 'discard');
                }
            }
        } else if (instance.type === 'spell') {
            markHiddenInformationReveal(engine, loc, ownerId, destZone);
            if (loc && loc.array) loc.array.splice(loc.index, 1);
            moveEntity(engine, instance, ownerId, destZone);

            // Trigger the TRASH sequence for spells to properly move them to the discard pile
            const TrashAction = ACTION_REGISTRY['TRASH'];
            if (TrashAction) {
                new TrashAction({
                    source: this.payload.source,
                    target: instance,
                    eventContext: this.payload.eventContext,
                    actingPlayerId: ownerId
                }).run(engine);
            }
        }
    }
}