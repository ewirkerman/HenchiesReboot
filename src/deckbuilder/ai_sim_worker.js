/**
 * src/deckbuilder/ai_sim_worker.js
 * Dedicated browser Web Worker for Deckbuilder AI-vs-AI deck benchmarking.
 *
 * Runs deterministic headless matches between two HARD MinimaxAI instances,
 * emits per-turn progress heartbeats for smooth progress/ETA estimation, and
 * returns a version-pinned `matchRecord` (`queueType: "self_play"`) per game.
 */

import { instantiateEntity, GameEngine } from '../engine/index.js';
import { initGame, joinGame } from '../engine/state.js';
import { startTurn, endTurn, executeSacrificeDecision } from '../engine/flow.js';
import { captureInitialDecksSnapshot, buildMatchRecord } from '../match_records.js';
import { MinimaxAI } from '../ai/minimax_ai.js';
import { getFreeActionKey } from '../ai/base.js';
import { nowMs, isPlayerDead } from '../ai/minimax/state_utils.js';

let workerCatalogs = null;

/**
 * Hydrates raw catalog card objects for a given player slot while preserving `version`.
 */
function hydrateDeckForSlot(rawCards, abilityCatalog, slot) {
  return (rawCards || []).map((card) => {
    const inst = instantiateEntity(card, abilityCatalog, null, slot);
    if (card.version !== undefined && inst.version === undefined) {
      inst.version = card.version;
    }
    delete inst.instanceId;
    return inst;
  });
}

/**
 * Runs a single deterministic HARD vs HARD match on this worker thread.
 */
function runBenchmarkMatch(job) {
  if (!workerCatalogs) {
    throw new Error('Worker catalogs have not been initialized.');
  }

  const {
    runId,
    gameIndex,
    seed,
    maxTurns = 25,
    maxActionsPerTurn = 30,
    timeBudgetMs = 500,
    alphaGoesFirst,
    alphaDeckName,
    betaDeckName,
    alphaProfile,
    betaProfile,
    alphaCards,
    betaCards
  } = job;

  const { cardCatalog, abilityCatalog, tribeCatalog } = workerCatalogs;
  const matchGameId = `${runId}_g${gameIndex + 1}`;
  const gameSeed = ((seed >>> 0) + ((gameIndex + 1) * 7919)) >>> 0;

  // Assign seats: player1 always goes 1st in Henchies 2; player2 goes 2nd (+ Target Dummy)
  const p1IsAlpha = Boolean(alphaGoesFirst);
  const p1RawCards = p1IsAlpha ? alphaCards : betaCards;
  const p2RawCards = p1IsAlpha ? betaCards : alphaCards;
  const p1DeckName = p1IsAlpha ? alphaDeckName : betaDeckName;
  const p2DeckName = p1IsAlpha ? betaDeckName : alphaDeckName;
  const resolvedAlphaProf = String(alphaProfile || 'BALANCED').toUpperCase();
  const resolvedBetaProf = String(betaProfile || 'BALANCED').toUpperCase();
  const p1Profile = p1IsAlpha ? resolvedAlphaProf : resolvedBetaProf;
  const p2Profile = p1IsAlpha ? resolvedBetaProf : resolvedAlphaProf;

  const p1Hydrated = hydrateDeckForSlot(p1RawCards, abilityCatalog, 'player1');
  const p2Hydrated = hydrateDeckForSlot(p2RawCards, abilityCatalog, 'player2');

  const p1DisplayName = `${p1DeckName} [AI ${p1Profile}]`;
  const p2DisplayName = `${p2DeckName} [AI ${p2Profile}]`;

  const state = initGame(
    matchGameId,
    p1DisplayName,
    p1Hydrated,
    abilityCatalog,
    cardCatalog,
    tribeCatalog
  );
  state.rngSeed = gameSeed;
  joinGame(state, p2DisplayName, p2Hydrated);

  state.players.player1.isAI = true;
  state.players.player1.aiProfile = p1Profile;
  state.players.player1.aiDifficulty = 'HARD';
  state.players.player1.aiBudgetMs = timeBudgetMs;
  state.players.player1.deckId = p1DeckName;

  state.players.player2.isAI = true;
  state.players.player2.aiProfile = p2Profile;
  state.players.player2.aiDifficulty = 'HARD';
  state.players.player2.aiBudgetMs = timeBudgetMs;
  state.players.player2.deckId = p2DeckName;

  // Snapshot original 41-card decks before Turn 1 setup mutates zones
  const initialDecks = captureInitialDecksSnapshot(state, cardCatalog, abilityCatalog);
  const startedAt = Date.now();
  const wallStart = nowMs();

  state.debugConfig = { suppressAll: true };
  state.isReconstructing = true;

  const ais = {
    player1: new MinimaxAI('player1', p1Profile, 'HARD', {
      debug: false,
      enablePonder: false,
      timeBudgetMs,
      workerCount: 1,
      reuseTree: true
    }),
    player2: new MinimaxAI('player2', p2Profile, 'HARD', {
      debug: false,
      enablePonder: false,
      timeBudgetMs,
      workerCount: 1,
      reuseTree: true
    })
  };

  // Release any sub-worker pool immediately; synchronous search runs directly on this worker
  ais.player1.terminateWorkerPool?.();
  ais.player2.terminateWorkerPool?.();

  // Silence flow.js console.trace spam during fast headless execution
  const origTrace = console.trace;
  const origInfo = console.info;
  console.trace = () => { };
  console.info = () => { };

  let lastReportedTurn = 0;

  try {
    startTurn(state, new GameEngine(state));

    while (
      state.status !== 'finished' &&
      !isPlayerDead(state, 'player1') &&
      !isPlayerDead(state, 'player2') &&
      state.turnNumber <= maxTurns
    ) {
      if (state.turnNumber !== lastReportedTurn) {
        lastReportedTurn = state.turnNumber;
        self.postMessage({
          type: 'turn_progress',
          gameIndex,
          turnNumber: state.turnNumber,
          maxTurns,
          elapsedMs: nowMs() - wallStart
        });
      }

      const pId = state.activePlayerId;
      const ai = ais[pId];
      ai.resetTurn();

      if (state.turnPhase === 'SACRIFICE_DECISION') {
        const sac = ai.determineSacrifice(state);
        executeSacrificeDecision(state, sac.action, sac.cardId);
      }

      let actionIdx = 0;
      while (
        state.turnPhase === 'ACTION_PHASE' &&
        state.status !== 'finished' &&
        !isPlayerDead(state, 'player1') &&
        !isPlayerDead(state, 'player2') &&
        actionIdx < maxActionsPerTurn
      ) {
        const legalActions = ai.computeAllLegalActions(state);
        if (legalActions.length === 0) break;

        const result = ai.searchBestMove(state, legalActions);
        const move = result?.move;
        if (!move || move.action?.type === 'PASS') {
          break;
        }

        actionIdx++;
        const applyRes = ai.applyMoveToState(state, move, pId);
        if (!applyRes?.success) {
          break;
        }

        if (move.action.isFree && move.action.actionKey) {
          ai.usedFreeActions.add(getFreeActionKey(move.action, move.targetId));
        }

        if (state.history_log.length > 20) {
          state.history_log.length = 0;
        }
      }

      if (
        state.status === 'finished' ||
        isPlayerDead(state, 'player1') ||
        isPlayerDead(state, 'player2')
      ) {
        break;
      }

      endTurn(state);
    }
  } finally {
    console.trace = origTrace;
    console.info = origInfo;
    ais.player1.terminateWorkerPool?.();
    ais.player2.terminateWorkerPool?.();
  }

  const endedAt = Date.now();
  const durationMs = Math.max(1, Math.round(nowMs() - wallStart));
  const p1Dead = isPlayerDead(state, 'player1');
  const p2Dead = isPlayerDead(state, 'player2');

  let winnerSlot = null;
  if (p1Dead && !p2Dead) winnerSlot = 'player2';
  else if (p2Dead && !p1Dead) winnerSlot = 'player1';

  const endReason = winnerSlot
    ? 'avatar_defeated'
    : (p1Dead && p2Dead ? 'draw' : 'turn_cap');

  const alphaSlot = p1IsAlpha ? 'player1' : 'player2';
  const betaSlot = p1IsAlpha ? 'player2' : 'player1';

  let outcomeForAlpha = 'draw';
  if (winnerSlot === alphaSlot) outcomeForAlpha = 'win';
  else if (winnerSlot === betaSlot) outcomeForAlpha = 'loss';

  const matchRecord = buildMatchRecord({
    gameId: matchGameId,
    roomData: {
      queueType: 'self_play',
      isOpen: false,
      startedAt,
      endedAt,
      firstPlayerSlot: 'player1',
      initialDecks,
      players: {
        player1Name: p1DisplayName,
        player2Name: p2DisplayName
      }
    },
    finalState: state,
    completionMeta: {
      endedAt,
      winnerSlot,
      endReason
    },
    catalogCards: cardCatalog,
    catalogAbilities: abilityCatalog
  });

  return {
    gameId: matchGameId,
    gameIndex,
    alphaGoesFirst: p1IsAlpha,
    betaDeckName,
    betaProfile: resolvedBetaProf,
    winnerSlot,
    outcomeForAlpha,
    endReason,
    turns: state.turnNumber,
    durationMs,
    matchRecord
  };
}

self.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'init') {
    workerCatalogs = {
      cardCatalog: msg.cardCatalog || [],
      abilityCatalog: msg.abilityCatalog || [],
      tribeCatalog: msg.tribeCatalog || []
    };
    self.postMessage({ type: 'ready' });
    return;
  }

  if (msg.type === 'run_game') {
    try {
      const result = runBenchmarkMatch(msg.job);
      self.postMessage({ type: 'game_complete', ok: true, result });
    } catch (err) {
      self.postMessage({
        type: 'game_complete',
        ok: false,
        gameIndex: msg.job?.gameIndex ?? -1,
        error: err?.stack || err?.message || String(err)
      });
    }
  }
});