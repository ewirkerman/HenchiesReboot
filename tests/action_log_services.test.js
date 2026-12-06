import {
    escapeHtml,
    CardCatalogResolver,
    ReplayPreviewBuilder
} from '../components/action_log_services.js';

describe('Action log services', () => {
    test('escapes user-visible event text', () => {
        expect(escapeHtml('<b>&"test"</b>')).toBe('&lt;b&gt;&amp;&quot;test&quot;&lt;/b&gt;');
    });

    test('resolves catalog cards before falling back to the card cache', () => {
        const map = new Map([['card_1', { id: 'card_1', name: 'Stored Card' }]]);
        const browserWindow = {
            __GAME_CARD_CACHE: new Map([['card_1', { id: 'card_1', name: 'Cached Card' }]]),
            ClientState: { allCards: [{ id: 'card_1', name: 'Catalog Card' }] }
        };
        const resolver = new CardCatalogResolver({
            getWindow: () => browserWindow,
            cardLookupMap: map
        });

        expect(resolver.resolve('card_1')).toEqual({ id: 'card_1', name: 'Catalog Card' });
    });

    test('locates field entities by instance id and collects the field snapshot', () => {
        const state = {
            activePlayerId: 'player1',
            players: {
                player1: {
                    lines: { front: [{ instanceId: 'p1_unit', name: 'Scout', ownerId: 'player1' }] },
                    hand: [], discard: [], banish: [], deck: []
                },
                player2: {
                    lines: { back: [] },
                    hand: [], discard: [], banish: [], deck: []
                }
            },
            equator: []
        };
        const builder = new ReplayPreviewBuilder({
            getWindow: () => ({ ClientState: {} }),
            getReplayStates: () => []
        });

        expect(builder.findEntityInState(state, 'p1_unit')?.zone).toBe('front');
        expect(builder.collectFieldEntities(state).get('p1_unit')?.ownerId).toBe('player1');
    });
});
