import {
  LINES,
  getAvatar,
  getOwnerId,
  resolveResourceKey,
  resolveTargetById,
  cloneGameState
} from '../../engine/index.js';
import { shuffleArray } from '../../engine/prandom.js';
import { getEntitySignature } from '../base.js';

const NON_RESOURCE_COST_KEYS = new Set([
  'power',
  'readinessCost',
  'escalates',
  'freeAction',
  'reuseIgnoresReadiness',
  'requiresNoReadiness',
  'tribe'
]);

export function nowMs() {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export function formatSigned(value) {
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}`;
}

/**
 * Fast 32-bit FNV-1a string hash used to derive deterministic Common Random Numbers (CRN)
 * per action signature so sibling branches face identical Fair RNG rolls.
 */
export function hashString32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

// ============================================================================
// Engine-Backed Board & Player Queries
// ============================================================================

export function getOpponentId(state, playerId) {
  let opponentId = null;
  for (const key in state.players) {
    if (key !== playerId) opponentId = key;
  }
  return opponentId;
}

/**
 * Fast O(board) avatar lookup using the engine's `getAvatar` without `queryState` allocations.
 */
export function getAvatarInfo(state, playerId) {
  if (!playerId) return { avatar: null, isTaunting: false };
  const avatar = getAvatar(state, playerId);
  const tauntLine = state?.players?.[playerId]?.lines?.taunt;
  const isTaunting = Boolean(avatar && Array.isArray(tauntLine) && tauntLine.includes(avatar));
  return { avatar, isTaunting };
}

/**
 * Checks if a player's avatar is dead (either <= 0 HP on board, or destroyed & removed from lines).
 */
export function isPlayerDead(state, playerId) {
  const player = state?.players?.[playerId];
  if (!player) return false;
  const avatar = getAvatar(state, playerId);
  if (!avatar) {
    return !player.unplayedAvatar;
  }
  return (avatar.health || 0) <= 0;
}

/**
 * Iterates all non-avatar units across canonical `LINES` without allocating `Object.entries` tuples.
 */
export function forEachBoardUnit(player, callback) {
  if (!player?.lines) return;
  for (const lineName of LINES) {
    const lineUnits = player.lines[lineName];
    if (!Array.isArray(lineUnits)) continue;
    for (let i = 0; i < lineUnits.length; i++) {
      const unit = lineUnits[i];
      if (!unit || unit.type === 'avatar') continue;
      callback(unit, lineName);
    }
  }
}

export function getUnitReadiness(unit) {
  return unit?.readiness !== undefined ? Number(unit.readiness) : 1;
}

// ============================================================================
// Slim Simulation Cloning, Opponent Turn Prep & Fair RNG Sampling
// ============================================================================

function configureSilentSimulation(simState) {
  simState.simulation = true;
  simState.isReconstructing = true; // Suppresses engine `log()` / `warn()` console spam
  simState.debugConfig = { suppressAll: true }; // Skips trigger near-miss formatting
  simState.history_log = []; // Prevents cloning growing match logs across hundreds of nodes
  simState._irreversibleActionOccurred = false;
  return simState;
}

/**
 * Creates the initial clean simulation root clone from the live game state.
 */
export function prepareSimState(liveState) {
  const savedLog = liveState.history_log;
  let simState;
  try {
    liveState.history_log = [];
    simState = cloneGameState(liveState);
  } finally {
    liveState.history_log = savedLog;
  }
  return configureSilentSimulation(simState);
}

/**
 * Clones an existing simulation node state while keeping `history_log` empty and
 * resetting the per-step `_irreversibleActionOccurred` marker.
 */
export function cloneSimBranchState(simState) {
  simState.history_log = [];
  const next = cloneGameState(simState);
  return configureSilentSimulation(next);
}

/**
 * Prepares a fair-mode sample state with a distinct `rngSeed` and (when decks are involved)
 * engine-shuffled hidden decks so Fair AI cannot exploit live topdeck order or PRNG state.
 */
export function prepareFairSampleState(baseState, sampleSeed, shuffleDecks = true) {
  const sampleState = cloneSimBranchState(baseState);
  sampleState.rngSeed = (((baseState.rngSeed || 0) ^ sampleSeed) >>> 0) || 1;

  if (shuffleDecks && sampleState.players) {
    for (const p of Object.values(sampleState.players)) {
      if (Array.isArray(p?.deck) && p.deck.length > 1) {
        shuffleArray(sampleState, p.deck);
      }
    }
  }
  return sampleState;
}

/**
 * Captures a lightweight pre-execution snapshot of all player decks on the target state
 * so deck-change checks strictly measure what `applyMoveToState` itself changed.
 */
export function snapshotPlayerDecks(state) {
  const snap = {};
  if (!state?.players) return snap;
  for (const pid of Object.keys(state.players)) {
    const deck = state.players[pid]?.deck;
    const len = Array.isArray(deck) ? deck.length : 0;
    snap[pid] = {
      len,
      top: len > 0 ? (deck[0]?.instanceId || deck[0]?.id || null) : null,
      bot: len > 0 ? (deck[len - 1]?.instanceId || deck[len - 1]?.id || null) : null
    };
  }
  return snap;
}

export function didDecksChangeFromSnapshot(deckSnap, nextState) {
  if (!deckSnap || !nextState?.players) return false;
  for (const pid of Object.keys(nextState.players)) {
    const prev = deckSnap[pid] || { len: 0, top: null, bot: null };
    const nextDeck = nextState.players[pid]?.deck;
    const nextLen = Array.isArray(nextDeck) ? nextDeck.length : 0;
    if (prev.len !== nextLen) return true;
    if (nextLen > 0) {
      const nextTop = nextDeck[0]?.instanceId || nextDeck[0]?.id || null;
      const nextBot = nextDeck[nextLen - 1]?.instanceId || nextDeck[nextLen - 1]?.id || null;
      if (prev.top !== nextTop || prev.bot !== nextBot) return true;
    }
  }
  return false;
}

export function didDecksChange(prevState, nextState) {
  return didDecksChangeFromSnapshot(snapshotPlayerDecks(prevState), nextState);
}

/**
 * Classifies *why* a move was flagged non-undoable or random, separating genuine
 * randomness/hidden-deck access (`needsResampling = true`) from deterministic
 * actions marked `undoable: false` by UI rules or deterministic custom scripts.
 */
export function diagnoseMoveNonDeterminism(move, prevRngSeed, nextState, res, deckChanged = false) {
  if (!res) {
    return {
      nonDeterministic: false,
      needsResampling: false,
      flaggedNonUndoableOnly: false,
      reasons: []
    };
  }

  const irreversible = Boolean(nextState?._irreversibleActionOccurred);
  const actionFlag = move?.action?.undoable === false;
  const resFlag = res.undoable === false;
  const seedChanged = (nextState?.rngSeed ?? null) !== (prevRngSeed ?? null);

  const reasons = [];
  if (irreversible) reasons.push('irreversible-rng/reveal');
  if (deckChanged) reasons.push('deck-changed');
  if (actionFlag) reasons.push('action.undoable=false');
  if (resFlag) reasons.push('res.undoable=false');

  const needsResampling = Boolean(
    irreversible ||
    deckChanged ||
    ((actionFlag || resFlag) && seedChanged)
  );

  if ((actionFlag || resFlag) && seedChanged && !irreversible && !deckChanged) {
    reasons.push('rngSeed-used');
  } else if ((actionFlag || resFlag) && !needsResampling) {
    reasons.push('deterministic-no-rng');
  }

  return {
    nonDeterministic: needsResampling,
    needsResampling,
    flaggedNonUndoableOnly: (actionFlag || resFlag) && !needsResampling,
    reasons
  };
}

export function isMoveNonDeterministic(move, nextState, res, deckChanged = false) {
  return diagnoseMoveNonDeterminism(move, nextState?.rngSeed, nextState, res, deckChanged).nonDeterministic;
}

function refreshEntityForTurn(entity) {
  if (!entity) return;
  const readiness = getUnitReadiness(entity);
  if (readiness < 1) {
    entity.readiness = Math.min(1, readiness + 1);
  }
  entity.acts = {};
  entity.attackedThisTurn = false;
  if (Array.isArray(entity.attachments)) {
    for (const att of entity.attachments) {
      att.acts = {};
      att.attackedThisTurn = false;
    }
  }
}

/**
 * Prepares a cloned state for simulating the opponent's turn in MIN:
 * updates `activePlayerId`, clears round `abilityUses`, refreshes opponent readiness,
 * resets opponent `acts` cooldown groups and `attackedThisTurn`, and refills resources.
 */
export function prepareOpponentTurnState(simState, opponentId) {
  const oppState = cloneSimBranchState(simState);
  oppState.turnPhase = 'ACTION_PHASE';
  oppState.activePlayerId = opponentId;
  oppState.abilityUses = {};

  const opponent = oppState.players?.[opponentId];
  if (opponent) {
    const oppAvatar = getAvatar(oppState, opponentId);
    if (oppAvatar) refreshEntityForTurn(oppAvatar);

    forEachBoardUnit(opponent, (unit) => {
      refreshEntityForTurn(unit);
    });

    if (opponent.resources) {
      for (const res of Object.values(opponent.resources)) {
        if (res && typeof res.max === 'number') {
          res.current = res.max;
        }
      }
    }
  }

  if (Array.isArray(oppState.equator)) {
    for (const item of oppState.equator) {
      const owner = item?.ownerId || getOwnerId(oppState, item);
      if (owner === opponentId) {
        refreshEntityForTurn(item);
      }
    }
  }

  return oppState;
}

// ============================================================================
// Canonical State Hashing (Collision-Free Commutative Action Deduplication)
// ============================================================================

export function hashGameState(state) {
  const parts = [`T(${state.activePlayerId || ''}|${state.turnPhase || ''})`];
  const playerIds = Object.keys(state.players || {}).sort();

  for (const pid of playerIds) {
    const p = state.players[pid];
    if (!p) continue;

    const resParts = p.resources
      ? Object.keys(p.resources)
        .sort()
        .map((t) => `${t}=${p.resources[t].current ?? 0}/${p.resources[t].max ?? 0}`)
        .join(',')
      : '';

    const handPart = Array.isArray(p.hand)
      ? p.hand.map((c) => getEntitySignature(state, c)).sort().join(';')
      : '';

    const discardPart = Array.isArray(p.discard)
      ? p.discard.map((c) => c.id).sort().join(',')
      : '';

    const banishPart = Array.isArray(p.banish)
      ? p.banish.map((c) => c.id).sort().join(',')
      : '';

    const deckCount = Array.isArray(p.deck) ? p.deck.length : 0;

    const lineParts = p.lines
      ? LINES.map((line) => {
        const units = Array.isArray(p.lines[line])
          ? p.lines[line].map((u) => getEntitySignature(state, u)).sort().join(';')
          : '';
        return `${line}[${units}]`;
      }).join('|')
      : '';

    parts.push(`P(${pid}|R:${resParts}|DK:${deckCount}|D:${discardPart}|B:${banishPart}|H:${handPart}|L:${lineParts})`);
  }

  const eqPart = Array.isArray(state.equator)
    ? state.equator
      .map((item) => `${item.ownerId || getOwnerId(state, item) || ''}:${getEntitySignature(state, item)}`)
      .sort()
      .join(';')
    : '';

  parts.push(`EQ[${eqPart}]`);
  return parts.join('#');
}

/**
 * Returns a canonical zone/position key for an entity (e.g. `hand:player2`,
 * `line:player2:frontline`, `equator:player2`) so branch deduplication only
 * collapses sources occupying the same board line or zone.
 */
export function getEntityPositionKey(state, entityId) {
  if (!state || !entityId) return 'unknown';

  const players = state.players || {};
  for (const pid of Object.keys(players)) {
    const player = players[pid];
    if (!player) continue;

    if (Array.isArray(player.hand) &&
      player.hand.some((c) => c && (c.instanceId === entityId || c.id === entityId))) {
      return `hand:${pid}`;
    }

    if (player.lines) {
      for (const lineName of LINES) {
        const units = player.lines[lineName];
        if (!Array.isArray(units)) continue;
        for (const unit of units) {
          if (!unit) continue;
          if (unit.instanceId === entityId || unit.id === entityId) {
            return `line:${pid}:${lineName}`;
          }
          if (Array.isArray(unit.attachments) &&
            unit.attachments.some((att) => att && (att.instanceId === entityId || att.id === entityId))) {
            return `attachment:${pid}:${lineName}:${unit.instanceId || unit.id}`;
          }
        }
      }
    }

    for (const pile of ['discard', 'banish', 'deck']) {
      if (Array.isArray(player[pile]) &&
        player[pile].some((c) => c && (c.instanceId === entityId || c.id === entityId))) {
        return `${pile}:${pid}`;
      }
    }
  }

  if (Array.isArray(state.equator)) {
    for (const item of state.equator) {
      if (item && (item.instanceId === entityId || item.id === entityId)) {
        return `equator:${item.ownerId || getOwnerId(state, item) || ''}`;
      }
    }
  }

  return 'other';
}

/**
 * Builds a canonical signature for an action's source entity including its
 * zone/board line position, entity signature, and per-turn usage flags so
 * identical sources on the same line (or duplicate cards in hand) collapse
 * to a single branch during search.
 */
export function getSourceBranchSignature(state, entityId) {
  if (!entityId) return 'no-source';
  const entity = resolveTargetById(state, entityId);
  if (!entity) return `id:${entityId}`;

  const posKey = getEntityPositionKey(state, entityId);
  const entitySig = getEntitySignature(state, entity);
  const actsPart = entity.acts && typeof entity.acts === 'object'
    ? Object.keys(entity.acts)
      .sort()
      .map((k) => `${k}=${entity.acts[k]}`)
      .join(',')
    : '';
  const attackedPart = entity.attackedThisTurn ? '1' : '0';

  return `${posKey}|${entitySig}|A:${actsPart}|ATK:${attackedPart}`;
}

// ============================================================================
// Resource & Cost Extraction
// ============================================================================

export function getCardCostByTribe(state, player, card) {
  const costByTribe = {};
  if (!card || card.cost === undefined) return costByTribe;

  const sourceTribe = card.cost?.tribe ?? card.tribe;
  const tribeKey = resolveResourceKey(state, player, sourceTribe);

  if (typeof card.cost === 'number') {
    const key = (tribeKey !== 'Carnie' && tribeKey !== 'Generic') ? tribeKey : 'Carnie';
    costByTribe[key] = card.cost;
    return costByTribe;
  }

  for (const [key, val] of Object.entries(card.cost)) {
    if (typeof val !== 'number' || val <= 0) continue;

    if (key === 'tribeAmount') {
      const targetKey = (tribeKey !== 'Carnie' && tribeKey !== 'Generic') ? tribeKey : 'Carnie';
      costByTribe[targetKey] = (costByTribe[targetKey] || 0) + val;
    } else if (key === 'carnie' || key === 'tent') {
      costByTribe['Carnie'] = (costByTribe['Carnie'] || 0) + val;
    } else if (!NON_RESOURCE_COST_KEYS.has(key)) {
      const explicitTribeKey = resolveResourceKey(state, player, key);
      costByTribe[explicitTribeKey] = (costByTribe[explicitTribeKey] || 0) + val;
    }
  }
  return costByTribe;
}

export function getPlayerMaxResByTribe(player) {
  const res = {};
  if (player?.resources) {
    for (const [tribe, data] of Object.entries(player.resources)) {
      res[tribe] = data.max || 0;
    }
  }
  return res;
}