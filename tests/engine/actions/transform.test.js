import { jest } from '@jest/globals';
import { GameEngine } from '../../../src/engine/index.js';
import { TransformAction } from '../../../src/engine/actions/transform.js';

describe('TransformAction', () => {
    it('does not emit lifecycle events when the target already has the target card type', () => {
        const card = { id: 'target_card', name: 'Target Unit', type: 'unit', maxHealth: 4 };
        const target = {
            id: card.id,
            instanceId: 'target_instance',
            name: card.name,
            type: 'unit',
            health: 2,
            ownerId: 'player1'
        };
        const engine = new GameEngine({
            activePlayerId: 'player1',
            history_log: [],
            catalog: [card],
            players: {
                player1: { lines: { mid: [target] } },
                player2: { lines: { mid: [] } }
            },
            equator: []
        });
        const emitSpy = jest.spyOn(engine, 'emit');

        const result = new TransformAction({ target, cardId: card.id }).run(engine);

        expect(result).toBe(false);
        expect(emitSpy).not.toHaveBeenCalled();
        expect(target.health).toBe(2);
        expect(engine.state.history_log).toEqual([]);
    });

    it("transforms and rebels an equator artifact onto the activating player's side", () => {
        const transformedCard = {
            id: 'gun_pod_unit',
            name: 'Gun Pod',
            type: 'unit',
            defaultLine: 'mid',
            maxHealth: 3
        };
        const artifact = {
            id: 'gun_pod_artifact',
            instanceId: 'gun_pod_artifact_instance',
            name: 'Gun Pod',
            type: 'artifact',
            ownerId: 'player2',
            originalOwnerId: 'player2',
            readiness: 1,
            abilities: []
        };
        const engine = new GameEngine({
            activePlayerId: 'player1',
            history_log: [],
            catalog: [transformedCard],
            abilityCatalog: [],
            players: {
                player1: { lines: { mid: [], front: [], back: [] }, resources: {} },
                player2: { lines: { mid: [], front: [], back: [] }, resources: {} }
            },
            equator: [artifact]
        });
        const ability = {
            abilityId: 'activate_gun_pod',
            name: 'Activate',
            trigger: 'MANUAL',
            cost: { freeAction: true },
            effects: [{
                targetMethod: 'SELF',
                payloads: [
                    { type: 'TRANSFORM', cardId: transformedCard.id, duration: 'INDEFINITE' },
                    { type: 'REBEL', duration: 'INDEFINITE' }
                ]
            }]
        };

        engine.executeAbility(ability, artifact, {}, 'player1');

        expect(artifact.type).toBe('unit');
        expect(artifact.ownerId).toBe('player1');
        expect(engine.state.players.player1.lines.mid).toContain(artifact);
        expect(engine.state.players.player2.lines.mid).not.toContain(artifact);
        expect(engine.state.equator).not.toContain(artifact);
    });
});
