import { jest } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('self-play deck name selection', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('prefers exact deck name over partial matches', async () => {
    const { selectDeckByName } = await import('../tools/self_play.mjs');
    const decks = [
      { deckName: 'Pirate Rush Elite', deckData: [] },
      { deckName: 'Rush', deckData: [] },
      { deckName: 'Rush Control', deckData: [] }
    ];

    expect(selectDeckByName(decks, 'rush')).toBe(decks[1]);
  });

  test('uses a partial match when no exact match exists', async () => {
    const { selectDeckByName } = await import('../tools/self_play.mjs');
    const decks = [
      { deckName: 'Pirate Rush Elite', deckData: [] },
      { deckName: 'Rush Control', deckData: [] }
    ];

    expect(selectDeckByName(decks, 'pirate rush')).toBe(decks[0]);
  });

  test('falls back to a 41-card deck or the most recent deck', async () => {
    const { selectDeckByName } = await import('../tools/self_play.mjs');
    const mostRecent = { deckName: 'Most Recent', deckData: Array(30) };
    const fullDeck = { deckName: 'Full Deck', deckData: Array(41) };

    expect(selectDeckByName([mostRecent, fullDeck], null)).toBe(fullDeck);
    expect(selectDeckByName([mostRecent], '   ')).toBe(mostRecent);
  });

  test('treats nested deck as a Firestore deck name when a player is configured', async () => {
    const { loadConfigFile } = await import('../tools/self_play.mjs');
    const configDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'self-play-config-'));
    const configPath = path.join(configDirectory, 'config.json');
    try {
      fs.writeFileSync(configPath, JSON.stringify({
        p1: { player: 'Alice', deck: 'Carnie' },
        p2: { player: 'Bob', deck: 'Earth and Fire Test' }
      }));

      const config = loadConfigFile(configPath);

      expect(config).toMatchObject({
        p1Player: 'Alice',
        p1DeckName: 'Carnie',
        p2Player: 'Bob',
        p2DeckName: 'Earth and Fire Test'
      });
      expect(config.p1Deck).toBeUndefined();
      expect(config.p2Deck).toBeUndefined();
    } finally {
      fs.rmSync(configDirectory, { recursive: true, force: true });
    }
  });

  test('looks up the account UID using a case-insensitive username claim', async () => {
    const { fetchUserIdentityFromFirestore } = await import('../tools/self_play.mjs');
    const fetchMock = jest.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        fields: {
          uid: { stringValue: 'account-uid' },
          username: { stringValue: 'Alice' }
        }
      })
    });

    await expect(fetchUserIdentityFromFirestore(' ALICE ', 'token')).resolves.toEqual({
      uid: 'account-uid',
      username: 'Alice'
    });
    expect(fetchMock.mock.calls[0][0]).toContain('/usernameClaims/alice');
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer token');
  });

  test('queries UID-owned decks and includes only compatible legacy username decks', async () => {
    const { fetchUserDecksFromFirestore } = await import('../tools/self_play.mjs');
    const makeDeckRow = (name, deckName, ownerUid) => ({
      document: {
        name: `projects/test/databases/(default)/documents/custom_decks/${name}`,
        fields: {
          deckName: { stringValue: deckName },
          deckData: { arrayValue: { values: [] } },
          ...(ownerUid ? { ownerUid: { stringValue: ownerUid } } : {})
        }
      }
    });
    const fetchMock = jest.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [makeDeckRow('owned', 'Owned', 'account-uid')]
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [
          makeDeckRow('owned', 'Owned', 'account-uid'),
          makeDeckRow('legacy', 'Legacy', null),
          makeDeckRow('other', 'Other account', 'different-uid')
        ]
      });

    const decks = await fetchUserDecksFromFirestore('Alice', 'account-uid', 'token');
    const queryBodies = fetchMock.mock.calls.map(([, options]) => JSON.parse(options.body));

    expect(queryBodies.map((body) => (
      body.structuredQuery.where.fieldFilter.field.fieldPath
    ))).toEqual(['ownerUid', 'username']);
    expect(queryBodies[0].structuredQuery.where.fieldFilter.value.stringValue).toBe('account-uid');
    expect(decks.map((deck) => deck.deckName)).toEqual(['Owned', 'Legacy']);
  });
});
