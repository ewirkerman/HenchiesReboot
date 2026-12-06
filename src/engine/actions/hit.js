import { Action, ACTION_REGISTRY } from './core.js';
import { findEntityLocation } from '../utils.js';

export class HitAction extends Action {
    buildHistoryLogEntry() {
        // HIT is combat strike plumbing that checks Armor and delegates to DEAL_DAMAGE
        return null;
    }

    execute(engine) {
        const DealDamageAction = ACTION_REGISTRY['DEAL_DAMAGE'];
        if (!DealDamageAction) {
            console.warn("[Engine] DEAL_DAMAGE action not found in registry during Hit resolution.");
            return;
        }

        let effectiveAmount = this.payload.eventContext?.amount ?? this.payload.amount;
        const target = this.payload.target;

        if (target && target.armor && target.armor > 0 && effectiveAmount > 0) {
            target.armor -= 1;
            effectiveAmount = Math.max(0, effectiveAmount - 1);

            const loc = findEntityLocation(engine, target);
            const turnOwnerId = engine.state.activePlayerId;
            const actor = turnOwnerId === 'player1' ? 'PLAYER1' : (turnOwnerId === 'player2' ? 'PLAYER2' : 'SYSTEM');
            const actorName = engine.state.players?.[turnOwnerId]?.name || (turnOwnerId === 'player1' ? 'Player 1' : 'Opponent');
            const targetOwnerId = loc?.playerId || target.ownerId || turnOwnerId;
            const subjectActor = targetOwnerId === 'player1' ? 'PLAYER1' : (targetOwnerId === 'player2' ? 'PLAYER2' : null);
            const depth = this.getLogDepth(engine);

            this.recordHistoryLog(engine, {
                text: `🛡️ ${target.name}'s Armor absorbed 1 combat damage! (${target.armor} remaining)`,
                depth,
                turn: engine.state.turnNumber ?? engine.state.turn ?? 1,
                actor,
                subjectActor,
                actorName,
                type: 'STATUS',
                targetCard: {
                    instanceId: target.instanceId,
                    id: target.id,
                    cardId: target.cardId,
                    name: target.name || 'Unit',
                    type: target.type,
                    tribe: target.tribe,
                    ownerId: targetOwnerId
                },
                summary: `armor absorbed (${target.armor} left)`,
                badge: '-1 Armor',
                badgeTone: 'neutral',
                isSubEvent: depth > 0
            });
        }

        if (effectiveAmount !== undefined) {
            this.payload.amount = effectiveAmount;
            if (this.payload.eventContext) this.payload.eventContext.amount = effectiveAmount;
        }

        if (this.payload.cancelled) return;

        const damagePayload = { ...this.payload, amount: this.payload.amount, type: 'DEAL_DAMAGE', isCombat: true };
        new DealDamageAction(damagePayload).run(engine);

        // Bubble the recorded excess damage back up to the HIT payload
        this.payload.excessDamage = damagePayload.excessDamage || 0;
    }
}