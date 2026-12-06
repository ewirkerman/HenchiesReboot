import { Action } from './core.js';
import { findEntityLocation } from '../utils.js';

export class TrashAction extends Action {
    buildHistoryLogEntry(engine, entry) {
        const target = this.payload.target;
        if (!target) return null;

        const loc = findEntityLocation(engine, target);
        const isSpellPlayCleanup = target.type === 'spell' && loc?.zone === 'equator' && !this.payload.sourceAbilityId;
        if (this.payload._suppressHistoryLog || isSpellPlayCleanup) return null;

        const targetOwnerId = loc?.playerId || this.payload._preRunTargetOwner || target.ownerId || engine.state.activePlayerId;
        const subjectActor = targetOwnerId === 'player1' ? 'PLAYER1' : (targetOwnerId === 'player2' ? 'PLAYER2' : entry.subjectActor);
        const dest = this.payload.destination || this.payload.eventContext?.destination || 'discard';
        const isDiscard = String(dest).toLowerCase() === 'discard';
        const summary = isDiscard ? 'trashed' : `sent to ${dest}`;

        return {
            ...entry,
            text: `🗑️ ${target.name || 'Card'} was ${summary}.`,
            subjectActor,
            targetCard: entry.targetCard ? { ...entry.targetCard, ownerId: targetOwnerId } : undefined
        };
    }

    execute(engine) {
        if (!this.payload.target) return;
        this.executeZoneMovement(engine, 'discard');
    }
}