import { jest } from '@jest/globals';
import { MinimaxAI } from '../../src/ai/minimax_ai.js';
import { MinimaxWorkerPool } from '../../src/ai/minimax/worker_pool.js';

function createOpponentState() {
  return {
    status: 'active',
    activePlayerId: 'player1',
    turnNumber: 3,
    actionIndex: 7,
    turnPhase: 'ACTION_PHASE',
    history_log: [{ text: 'opponent action' }],
    players: {
      player1: { resources: {}, hand: [], deck: [], discard: [], banish: [], lines: {} },
      player2: { resources: {}, hand: [], deck: [], discard: [], banish: [], lines: {} }
    },
    equator: []
  };
}

describe('Minimax speculative pondering', () => {
  test('uses the centralized unfair AI defaults', () => {
    const ai = new MinimaxAI('player2');

    try {
      expect(ai.profileKey).toBe('BALANCED');
      expect(ai.difficultyKey).toBe('UNFAIR');
      expect(ai.unfair).toBe(true);
    } finally {
      ai.terminateWorkerPool();
    }
  });

  test('uses a short separate pondering budget without changing move search budget', () => {
    const defaultAI = new MinimaxAI('player2', 'BALANCED', 'HARD', { debug: false });
    const configuredAI = new MinimaxAI('player2', 'BALANCED', 'HARD', {
      debug: false,
      timeBudgetMs: 1800,
      ponderTimeBudgetMs: 90
    });

    expect(defaultAI.timeBudgetMs).toBe(1400);
    expect(defaultAI.ponderTimeBudgetMs).toBe(150);
    expect(configuredAI.timeBudgetMs).toBe(1800);
    expect(configuredAI.ponderTimeBudgetMs).toBe(90);
    expect(configuredAI.getWorkerConfig().options.ponderTimeBudgetMs).toBe(90);
  });

  test('passes debug configuration to workers', () => {
    const ai = new MinimaxAI('player2', 'BALANCED', 'HARD', { debug: true });

    expect(ai.getWorkerConfig().options.debug).toBe(true);
  });

  test('creates workers in non-pondering mode by default', () => {
    const ai = new MinimaxAI('player2', 'BALANCED', 'HARD', { debug: false });

    expect(ai.isPondering).toBe(false);
  });

  test('starts once per opponent state revision and advances its generation', () => {
    const ai = new MinimaxAI('player2', 'BALANCED', 'HARD', { debug: false });
    ai.workerPool.startPonder = jest.fn(() => true);
    ai.workerPool.cancelPonder = jest.fn();
    const state = createOpponentState();

    expect(ai.ponderOpponentTurnEnd(state)).toBe(true);
    expect(ai.ponderGeneration).toBe(1);
    expect(ai.ponderOpponentTurnEnd(state)).toBe(false);
    expect(ai.workerPool.startPonder).toHaveBeenCalledTimes(1);

    state.actionIndex++;
    state.history_log.push({ text: 'another opponent action' });
    expect(ai.ponderOpponentTurnEnd(state)).toBe(true);
    expect(ai.ponderGeneration).toBe(2);
    expect(ai.workerPool.startPonder).toHaveBeenCalledTimes(2);

    ai.discardPonder();
    expect(ai.ponderGeneration).toBe(3);
    expect(ai.workerPool.cancelPonder).toHaveBeenCalledWith(3);
  });

  test('does not ponder outside an opponent action phase', () => {
    const ai = new MinimaxAI('player2', 'BALANCED', 'HARD', { debug: false });
    ai.workerPool.startPonder = jest.fn();
    ai.workerPool.cancelPonder = jest.fn();
    const state = createOpponentState();

    state.turnPhase = 'WAITING';
    expect(ai.ponderOpponentTurnEnd(state)).toBe(false);
    expect(ai.workerPool.startPonder).not.toHaveBeenCalled();

    state.turnPhase = 'ACTION_PHASE';
    state.activePlayerId = ai.playerId;
    expect(ai.ponderOpponentTurnEnd(state)).toBe(false);
    expect(ai.workerPool.startPonder).not.toHaveBeenCalled();
    expect(ai.workerPool.cancelPonder).toHaveBeenCalled();
  });

  test('serializes clean enumerable state and passes non-enumerable catalogs separately', () => {
    const pool = new MinimaxWorkerPool(import.meta.url);
    const state = createOpponentState();
    const catalogs = {
      abilityCatalog: [{ id: 'ability' }],
      catalog: [{ id: 'card' }],
      tribeCatalog: [{ id: 'tribe' }]
    };
    for (const [key, value] of Object.entries(catalogs)) {
      Object.defineProperty(state, key, {
        value,
        enumerable: false,
        configurable: true
      });
    }

    const serialized = pool.serializeWorkerState(state);

    expect(serialized.state.history_log).toEqual([]);
    expect(serialized.state.catalog).toBeUndefined();
    expect(serialized.catalogs).toEqual(catalogs);
    expect(serialized.catalogs.catalog).toBe(catalogs.catalog);
    expect(state.history_log).toHaveLength(1);
  });

  test('publishes live worker ponder progress', () => {
    const pool = new MinimaxWorkerPool(import.meta.url);
    const worker = {
      onmessage: null,
      onerror: null,
      postMessage: jest.fn(),
      terminate: jest.fn()
    };
    const onProgress = jest.fn();
    pool.createPonderWorker = jest.fn(() => worker);
    pool.onPonderProgress = onProgress;
    const generation = 4;
    const config = {
      playerId: 'player2',
      profileKey: 'BALANCED',
      difficultyKey: 'HARD',
      options: { debug: false }
    };

    expect(pool.startPonder(createOpponentState(), config, generation, 'source')).toBe(true);
    worker.onmessage({
      data: {
        type: 'ponder-progress',
        generation,
        baseHash: 'base',
        usable: true,
        expanded: 8,
        known: 21
      }
    });

    expect(pool.ponderStatus).toMatchObject({
      generation,
      baseHash: 'base',
      ready: true,
      expanded: 8,
      known: 21
    });
    expect(onProgress).toHaveBeenCalledWith(pool.ponderStatus);
    pool.cancelPonder();
  });

  test('keeps the search worker across same-turn moves for subtree reuse', async () => {
    const pool = new MinimaxWorkerPool(import.meta.url);
    const worker = {
      onmessage: null,
      onerror: null,
      postMessage(data) {
        this.lastRequest = data;
        queueMicrotask(() => this.onmessage({
          data: {
            type: 'search-result',
            requestId: data.requestId,
            generation: data.generation,
            ok: true,
            move: { action: { type: 'ENTITY_ACTION' } }
          }
        }));
      },
      terminate: jest.fn()
    };
    pool.createPonderWorker = jest.fn(() => worker);
    const state = createOpponentState();
    const config = {
      playerId: 'player2',
      profileKey: 'BALANCED',
      difficultyKey: 'HARD',
      options: { debug: false }
    };

    await pool.runPonderedSearch(state, [], config, 1, 'state-one');
    expect(pool.ponderStatus.searchReady).toBe(true);

    await pool.runPonderedSearch(state, [], config, 1, 'state-two');

    expect(pool.createPonderWorker).toHaveBeenCalledTimes(1);
    expect(worker.terminate).not.toHaveBeenCalled();
  });
});
