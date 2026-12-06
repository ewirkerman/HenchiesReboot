import { Action, ACTION_REGISTRY } from './core.js';
import { findEntityLocation } from '../utils.js';

function consumeTempHealth(target, damageAmount) {
    if (!target.activeEffects) return;

    let unabsorbedDamage = damageAmount;

    // Find all active temporary health buffs
    const tempHealthEffects = target.activeEffects.filter(e =>
        (e.type === 'MODIFY_STAT' || e.type === 'SET_STAT') && e.stat === 'health' && e.delta > 0
    );

    // Damage eats away at the buff's delta
    for (const effect of tempHealthEffects) {
        if (unabsorbedDamage <= 0) break;

        const absorbed = Math.min(effect.delta, unabsorbedDamage);
        effect.delta -= absorbed;
        unabsorbedDamage -= absorbed;
    }
}

export class DealDamageAction extends Action {
    buildHistoryLogEntry(engine, entry) {
        const target = this.payload.target;
        const amount = this.payload.amount;
        if (!target || typeof amount !== 'number' || amount <= 0) return null;

        const loc = findEntityLocation(engine, target);
        const targetOwnerId = loc?.playerId || this.payload._preRunTargetOwner || target.ownerId || engine.state.activePlayerId;
        const subjectActor = targetOwnerId === 'player1' ? 'PLAYER1' : (targetOwnerId === 'player2' ? 'PLAYER2' : entry.subjectActor);

        return {
            ...entry,
            text: `💥 ${target.name || 'Target'} took ${amount} damage.`,
            subjectActor,
            targetCard: entry.targetCard ? { ...entry.targetCard, ownerId: targetOwnerId } : undefined
        };
    }

    execute(engine) {
        const { target, source, isCombat } = this.payload;
        let amount = this.payload.amount;

        if (!target || amount === undefined) {
            this.skipHistoryLog();
            return;
        }

        const currentHealth = target.health || 0;

        // Deduct the damage from the buff deltas before actual health is resolved
        consumeTempHealth(target, amount);

        // Record any excess damage directly onto the payload before clamping
        if (amount > currentHealth && target.type !== 'avatar') {
            this.payload.excessDamage = amount - currentHealth;
        } else {
            this.payload.excessDamage = 0;
        }

        target.health = Math.max(0, currentHealth - amount);

        if (amount <= 0) {
            this.skipHistoryLog();
        }

        if (target.type === 'avatar' && target.health <= 0) {
            const avatarLoc = findEntityLocation(engine, target);
            const loserId = avatarLoc?.playerId || target.ownerId || (engine.state.activePlayerId === 'player1' ? 'player2' : 'player1');
            engine.state.status = 'finished';
            engine.state.winner = loserId === 'player1' ? 'player2' : 'player1';
            engine.state.history_log.push({ text: `☠️ Avatar ${target.name} has fallen! Match finished.`, depth: this.getLogDepth(engine) });
        }

        if (target.health <= 0 && target.type !== 'avatar' && !target._isDying) {
            const atkLKI = source && source.abilities ? [...source.abilities] : [];
            const defLKI = target.abilities ? [...target.abilities] : [];
            const KillAction = ACTION_REGISTRY['KILL'];
            if (KillAction) {
                new KillAction({
                    source,
                    target,
                    _lkiSourceAbilities: atkLKI,
                    _lkiTargetAbilities: defLKI,
                    isCombat,
                    _fromDamage: true,
                    eventContext: this.payload.eventContext || { isCombat }
                }).run(engine);
            }
        }
    }
}