import { getMatchOpponentName, getMatchPlayerSlot } from '../src/tabletop/match_identity.js';

describe('match identity', () => {
    test('resolves a renamed player by stable uid and returns their opponent', () => {
        const match = {
            playerUids: { player1: 'uid-1', player2: 'uid-2' },
            players: { player1Name: 'OldName', player2Name: 'Opponent' },
            participants: ['OldName', 'Opponent']
        };

        expect(getMatchPlayerSlot(match, 'uid-1', 'NewName')).toBe('player1');
        expect(getMatchOpponentName(match, 'uid-1', 'NewName')).toBe('Opponent');
    });

    test('falls back to the current username for legacy matches', () => {
        const match = {
            players: { player1Name: 'Player', player2Name: 'Opponent' },
            participants: ['Player', 'Opponent']
        };

        expect(getMatchPlayerSlot(match, '', 'Player')).toBe('player1');
        expect(getMatchOpponentName(match, '', 'Player')).toBe('Opponent');
    });

    test('keeps waiting rooms labeled while their opponent is a dummy player', () => {
        const match = {
            playerUids: { player1: 'uid-1' },
            players: { player1Name: 'Player', player2Name: 'Player 2' },
            turn_start_state: JSON.stringify({
                players: {
                    player1: { name: 'Player' },
                    player2: { name: 'Player 2', isDummy: true }
                }
            })
        };

        expect(getMatchOpponentName(match, 'uid-1', 'Player')).toBe('Waiting...');
    });
});
