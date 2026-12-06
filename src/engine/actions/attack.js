import { Action, ACTION_REGISTRY } from './core.js';
import { findEntityLocation } from '../utils.js';

export class AttackAction extends Action {
    constructor(payload) {
        super(payload);
        this._combatHitTargets = new Set();
        this._logIndexBeforeRun = 0;
    }

    run(engine) {
        // Wrap the entire action in a combat state so DealDamage defers deaths
        const previousCombatState = engine.state.activeCombatState;
        engine.state.activeCombatState = true;
        this._logIndexBeforeRun = engine.state?.history_log?.length ?? 0;

        const result = super.run(engine);

        engine.state.activeCombatState = previousCombatState;
        return result;
    }

    /**
     * Builds a lightweight card snapshot so the play history drawer can render
     * clickable chips linked to openInspectionModal().
     */
    _buildCardSnapshot(entity) {
        if (!entity) return null;
        return {
            instanceId: entity.instanceId,
            id: entity.id,
            cardId: entity.cardId,
            name: entity.name || 'Unit',
            type: entity.type,
            tribe: entity.tribe
        };
    }

    execute(engine) {
        const attacker = this.payload.source;
        const defender = this.payload.target;

        if (attacker) {
            attacker.attackedThisTurn = true;
            if (attacker.attachments) {
                attacker.attachments.forEach(att => { att.attackedThisTurn = true; });
            }
        }

        const attackerLoc = findEntityLocation(engine, attacker);
        const attackerOwnerId = attackerLoc?.playerId || this.payload.actingPlayerId || engine.state.activePlayerId;
        const turnOwnerId = engine.state.activePlayerId || attackerOwnerId;
        const actor = turnOwnerId === 'player1' ? 'PLAYER1' : (turnOwnerId === 'player2' ? 'PLAYER2' : 'SYSTEM');
        const subjectActor = attackerOwnerId === 'player1' ? 'PLAYER1' : (attackerOwnerId === 'player2' ? 'PLAYER2' : null);
        const actorName = engine.state.players?.[turnOwnerId]?.name || (turnOwnerId === 'player1' ? 'Player 1' : 'Opponent');
        const turn = engine.state.turnNumber ?? engine.state.turn ?? 1;
        const depth = this.getLogDepth(engine);

        const isTimid = engine.utils.hasEngineFlag(engine.state, attacker, 'BLOCK_TARGET_AVATAR');

        if (isTimid && defender.type === 'avatar') {
            this.recordHistoryLog(engine, {
                text: `🙈 ${attacker.name} cannot attack the Avatar!`,
                depth,
                turn,
                actor,
                subjectActor,
                actorName,
                type: 'ATTACK',
                sourceCard: this._buildCardSnapshot(attacker),
                targetCard: this._buildCardSnapshot(defender),
                summary: 'cannot attack',
                badge: 'Blocked',
                badgeTone: 'neutral',
                isSubEvent: depth > 0
            });
            return;
        }

        const attackLogEntry = {
            text: `⚔️ ${attacker.name || 'Unit'} attacks ${defender.name || 'Unit'}!`,
            depth,
            turn,
            actor,
            subjectActor,
            actorName,
            type: 'ATTACK',
            sourceCard: this._buildCardSnapshot(attacker),
            targetCard: this._buildCardSnapshot(defender),
            summary: 'attacked',
            isSubEvent: depth > 0
        };

        // If MODIFY_ATTACK triggers (e.g. 'Aggressive') logged during super.run() before execute(),
        // place the Attack entry ahead of them so they appear nested underneath this attack.
        const insertIdx = Math.min(this._logIndexBeforeRun, engine.state.history_log.length);
        this.recordHistoryLog(engine, attackLogEntry, insertIdx);

        // Suppress default ON_ATTACK/ON_BE_ATTACKED so they align with the first strike phase
        this.payload.preventReaction = true;

        const atkSpeed = this.getSpeed(engine, attacker);
        const defSpeed = this.getSpeed(engine, defender);

        let eventsEmitted = false;

        for (const phase of [1, 0, -1]) {
            if (
                attacker._isDying || !this.checkBoard(engine, attacker) ||
                defender._isDying || !this.checkBoard(engine, defender)
            ) {
                break;
            }

            const currentAtkDmg = attacker.strength !== null && attacker.strength !== undefined
                ? attacker.strength
                : null;

            const defBlockRetaliate = engine.utils.hasEngineFlag(engine.state, defender, 'BLOCK_RETALIATE');
            const currentDefDmg = defBlockRetaliate
                ? null
                : (defender.strength !== null && defender.strength !== undefined ? defender.strength : null);

            const atkStrikes = atkSpeed === phase &&
                currentAtkDmg !== null &&
                currentAtkDmg >= 0 &&
                !attacker._isDying &&
                this.checkBoard(engine, attacker);

            const defStrikes = defSpeed === phase &&
                currentDefDmg !== null &&
                currentDefDmg >= 0 &&
                !defender._isDying &&
                this.checkBoard(engine, defender);

            const strikesHappened = atkStrikes || defStrikes;

            if (strikesHappened && !eventsEmitted) {
                eventsEmitted = true;
                engine.emit('ON_ATTACK', this.payload);
                engine.emit('ON_BE_ATTACKED', this.payload);
            }

            if (atkStrikes) {
                if (phase === 1) engine.utils.hasEngineFlag(engine.state, attacker, 'STRIKE_FAST', true);
                if (phase === -1) engine.utils.hasEngineFlag(engine.state, attacker, 'STRIKE_SLOW', true);
                this.executeStrike(engine, attacker, defender, attacker, defender, currentAtkDmg);
            }
            if (defStrikes) {
                if (phase === 1) engine.utils.hasEngineFlag(engine.state, defender, 'STRIKE_FAST', true);
                if (phase === -1) engine.utils.hasEngineFlag(engine.state, defender, 'STRIKE_SLOW', true);
                this.executeStrike(engine, attacker, defender, defender, attacker, currentDefDmg);
            }

            this.sweepDeferredDeaths(engine, attacker, defender);
        }

        const postCombatPayload = {
            ...this.payload,
            source: attacker,
            target: defender,
            isCombat: true,
            _lkiSourceAbilities: attacker.abilities ? [...attacker.abilities] : [],
            _lkiTargetAbilities: defender.abilities ? [...defender.abilities] : [],
            eventContext: {
                ...(this.payload.eventContext || {}),
                isCombat: true,
                combatAttackerId: attacker.instanceId,
                combatDefenderId: defender.instanceId,
                attackerSurvived: !attacker._isDying && this.checkBoard(engine, attacker),
                defenderSurvived: !defender._isDying && this.checkBoard(engine, defender)
            }
        };

        engine.emit('ON_COMBAT_ENDED', postCombatPayload);
    }

    getSpeed(engine, ent) {
        let speed = 0;
        if (engine.utils.hasEngineFlag(engine.state, ent, 'STRIKE_FAST', false)) {
            speed += 1;
        }
        if (engine.utils.hasEngineFlag(engine.state, ent, 'STRIKE_SLOW', false)) {
            speed -= 1;
        }
        return Math.max(-1, Math.min(1, speed));
    }

    checkBoard(engine, ent) {
        const loc = findEntityLocation(engine, ent);
        const validZones = [
            'front', 'mid', 'back', 'sheltered',
            'sideline', 'taunt', 'bodyguard', 'avatar'
        ];
        return loc && validZones.includes(loc.zone);
    }

    executeStrike(engine, combatAttacker, combatDefender, source, target, amount) {
        const HitAction = ACTION_REGISTRY['HIT'];
        if (!HitAction || amount === null || amount === undefined) return;

        const hitPayload = {
            source: source,
            target: target,
            amount: amount,
            isCombat: true,
            deferDeath: true,
            eventContext: {
                isCombat: true,
                combatAttackerId: combatAttacker.instanceId,
                combatDefenderId: combatDefender.instanceId
            }
        };

        new HitAction(hitPayload).run(engine);
    }

    sweepDeferredDeaths(engine, combatAttacker, combatDefender) {
        const KillAction = ACTION_REGISTRY['KILL'];
        if (!KillAction) return;

        let swept = false;
        do {
            swept = false;
            for (const pId of ['player1', 'player2']) {
                const p = engine.state.players[pId];
                if (!p || !p.lines) continue;

                for (const line of Object.keys(p.lines)) {
                    const arr = p.lines[line];
                    if (!arr) continue;

                    for (let i = arr.length - 1; i >= 0; i--) {
                        const target = arr[i];
                        if (target && target._deathDeferred && !target._isDying) {
                            const killer = target._deferredKillerId === combatDefender?.instanceId
                                ? combatDefender
                                : (target._deferredKillerId === combatAttacker?.instanceId
                                    ? combatAttacker
                                    : (target.instanceId === combatAttacker?.instanceId ? combatDefender : combatAttacker));
                            delete target._deferredKillerId;

                            const killerLKI = killer?.abilities ? [...killer.abilities] : [];
                            const targetLKI = target.abilities ? [...target.abilities] : [];

                            new KillAction({
                                source: killer,
                                target: target,
                                _lkiSourceAbilities: killerLKI,
                                _lkiTargetAbilities: targetLKI,
                                isCombat: true,
                                _fromDamage: true,
                                forceKill: true,
                                eventContext: {
                                    isCombat: true,
                                    combatAttackerId: combatAttacker.instanceId,
                                    combatDefenderId: combatDefender.instanceId
                                }
                            }).run(engine);

                            swept = true;
                        }
                    }
                }
            }
        } while (swept); // Re-run if a deathrattle caused MORE deferred deaths!
    }
}