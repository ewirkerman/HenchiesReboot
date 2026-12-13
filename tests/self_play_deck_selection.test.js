describe('self-play deck name selection', () => {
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
});
