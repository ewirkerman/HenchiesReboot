import { Action, revertEffect } from './core.js';
import { findEntityLocation } from '../utils.js';

export class CleanseAction extends Action {
    execute(engine) {
        const { target, endingPlayerId } = this.payload;
        const effects = target?.activeEffects;
        if (!effects || effects.length === 0) {
            this.skipHistoryLog();
            return;
        }

        const isSim = Boolean(engine.state?.simulation);
        const historyStart = isSim ? 0 : (engine.state.history_log?.length ?? 0);
        let cleansedCount = 0;

        for (let i = effects.length - 1; i >= 0; i--) {
            const eff = effects[i];
            if (!eff) continue;
            const shouldRemove = endingPlayerId
                ? eff.expiresAt === endingPlayerId
                : (eff.duration === 'TEMPORARY' || eff.duration === 'BRIEF');

            if (shouldRemove) {
                effects.splice(i, 1);
                revertEffect(engine, target, eff);
                cleansedCount++;
            }
        }

        // Do not emit a history entry if nothing was actually cleansed or during simulations
        if (cleansedCount === 0 || isSim) {
            this.skipHistoryLog();
            return;
        }

        const revertAlreadyLogged = (engine.state.history_log?.length ?? 0) > historyStart;

        // During end-of-turn sweeps, if revertEffect already logged a specific change
        // (e.g., returning to its default line), skip the redundant wrapper entry.
        if (endingPlayerId && revertAlreadyLogged) {
            this.skipHistoryLog();
            return;
        }

        const depth = this.getLogDepth(engine);
        const actingId = endingPlayerId || this.payload.actingPlayerId || this.payload.source?.ownerId || engine.state.activePlayerId;
        const actor = actingId === 'player1' ? 'PLAYER1' : (actingId === 'player2' ? 'PLAYER2' : 'SYSTEM');
        const actorName = engine.state.players?.[actingId]?.name || (actingId === 'player1' ? 'Player 1' : 'Opponent');

        // Only fall back to findEntityLocation if target lacks an ownerId
        let targetOwnerId = target.ownerId || this.payload._preRunTargetOwner;
        if (!targetOwnerId) {
            const loc = findEntityLocation(engine, target);
            targetOwnerId = loc?.playerId || actingId;
        }

        const subjectActor = targetOwnerId === 'player1' ? 'PLAYER1' : (targetOwnerId === 'player2' ? 'PLAYER2' : null);
        const turn = engine.state.turnNumber ?? engine.state.turn ?? 1;
        const isEndOfTurn = Boolean(endingPlayerId);
        const summary = isEndOfTurn
            ? (cleansedCount === 1 ? 'temporary effect expired' : `${cleansedCount} temporary effects expired`)
            : 'was cleansed of temporary effects';

        this.recordHistoryLog(engine, {
            text: `✨ '${target.name || 'Target'}' ${summary}.`,
            depth,
            turn,
            actor,
            subjectActor,
            actorName,
            type: 'CLEANSE',
            targetCard: {
                instanceId: target.instanceId,
                id: target.id,
                cardId: target.cardId,
                name: target.name || 'Target',
                type: target.type,
                tribe: target.tribe,
                ownerId: targetOwnerId
            },
            summary,
            badge: isEndOfTurn ? '' : 'Cleansed',
            badgeTone: 'neutral',
            isSubEvent: depth > 0,
            isUpkeep: isEndOfTurn
        });
    }
}