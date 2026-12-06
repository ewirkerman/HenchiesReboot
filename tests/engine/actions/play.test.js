import { GameEngine } from '../../../src/engine/index.js';
import { PlayAction } from '../../../src/engine/actions/play.js';
import { createTestState } from '../../test_utils.js';

describe('PlayAction', () => {
    it('sets PLAY_EXHAUSTS cards to exhausted readiness when played', () => {
        const state = createTestState();
        const card = {
            id: 'dormant_unit',
            instanceId: 'dormant_unit',
            ownerId: 'player1',
            name: 'Dormant Unit',
            type: 'unit',
            health: 2,
            abilities: [{ abilityId: 'dormant', passiveFlags: ['PLAY_EXHAUSTS'] }]
        };
        state.players.player1.hand.push(card);

        new PlayAction({ target: card }).run(new GameEngine(state));

        expect(state.players.player1.lines.back[0].readiness).toBe(-1);
    });
});
