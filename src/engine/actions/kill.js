import { Action, ACTION_REGISTRY } from './core.js';
import { findEntityLocation } from '../utils.js';

export class KillAction extends Action {
    buildHistoryLogEntry(engine, entry) {
        const target = this.payload.target;
        if (!target || this.payload._suppressHistoryLog) return null;

        const loc = findEntityLocation(engine, target);
        const targetOwnerId = loc?.playerId || this.payload._preRunTargetOwner || target.ownerId || engine.state.activePlayerId;
        const subjectActor = targetOwnerId === 'player1' ? 'PLAYER1' : (targetOwnerId === 'player2' ? 'PLAYER2' : entry.subjectActor);

        return {
            ...entry,
            text: `💀 ${target.name || 'Unit'} was destroyed.`,
            subjectActor,
            targetCard: entry.targetCard ? { ...entry.targetCard, ownerId: targetOwnerId } : undefined
        };
    }

    // 1. Override the base run() to intercept the lifecycle BEFORE events emit
    run(engine) {
        const target = this.payload.target;
        if (!target || target._isDying) return { cancelled: true };

        // 2. Check for deferral conditions
        const shouldDefer = this.payload.deferDeath || engine.state.activeCombatState;

        // 3. If deferring, tag and abort the entire action lifecycle
        if (shouldDefer && !this.payload.forceKill) {
            target._deathDeferred = true;
            if (this.payload.source?.instanceId) {
                target._deferredKillerId = this.payload.source.instanceId;
            }
            return { cancelled: true }; // Stop! No WOULD_, no ON_ events fire.
        }

        // 4. If we are authorized to kill (either outside combat, or forced by the sweeper)
        target._deathDeferred = false; // Consume the tag
        delete target._deferredKillerId;

        // Let the base class take over to emit WOULD_ events, execute(), and ON_ events
        return super.run(engine);
    }

    execute(engine) {
        const target = this.payload.target;
        if (!target) {
            this.skipHistoryLog();
            return;
        }

        // Guarantee health reflects the dead state (useful for non-damage instant kills)
        target.health = 0;

        if (!target._isDying) {
            target._isDying = true;

            const TrashAction = ACTION_REGISTRY['TRASH'];
            if (TrashAction) {
                new TrashAction({
                    target: target,
                    eventContext: this.payload.eventContext,
                    _suppressHistoryLog: true
                }).run(engine);
            }
        } else {
            this.skipHistoryLog();
        }
    }
}