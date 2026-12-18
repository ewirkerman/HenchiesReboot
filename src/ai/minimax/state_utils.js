// Minimax State Utilities
import {
  GameEngine,
  LINES,
  getAvatar,
  getOwnerId,
  resolveResourceKey,
  resolveTargetById,
  cloneEntityFast,
  cloneGameState
} from '../../engine/index.js';
import { CARD_CATALOG, instantiateEntity } from '../../engine/utils.js';
import { sweepTurnEffects } from '../../engine/actions/core.js';
import { executeSacrificeDecision } from '../../engine/flow.js';
import { generateId, shuffleArray } from '../../engine/prandom.js';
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

const SILENT_DEBUG_CONFIG = Object.freeze({ suppressAll: true });

const HOOK_TURN_ENDING = 1 << 0;
const HOOK_EXPIRING = 1 << 1;
const HOOK_TURN_ENDED = 1 << 2;
const HOOK_TURN_STARTING = 1 << 3;
const HOOK_TURN_STARTED = 1 << 4;
const HOOK_ALL =
  HOOK_TURN_ENDING |
  HOOK_EXPIRING |
  HOOK_TURN_ENDED |
  HOOK_TURN_STARTING |
  HOOK_TURN_STARTED;

const TRIGGER_HOOK_BIT_CACHE = new Map();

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

/**
 * Structural check for manual Avatar Taunt abilities (`SELF` `SET_STAT` `line = 'taunt'`).
 */
export function isAvatarTauntAbility(ability) {
  if (!ability || typeof ability !== 'object') return false;
  const trigger = String(ability.trigger || '').toUpperCase();
  if (trigger !== 'MANUAL' && trigger !== 'ACTIVATE') return false;
  if (!Array.isArray(ability.effects)) return false;

  return ability.effects.some(
    (group) =>
      group?.targetMethod === 'SELF' &&
      Array.isArray(group.payloads) &&
      group.payloads.some(
        (p) =>
          p?.type === 'SET_STAT' &&
          p?.stat === 'line' &&
          String(p?.amount || '').toLowerCase() === 'taunt'
      )
  );
}

/**
 * Checks whether an ability grants an ability to the opposing Avatar (e.g. Base `Taunt`
 * granting `Taunt (Dueled)` to `ENEMY_AVATAR`).
 */
export function grantsAbilityToEnemyAvatar(ability) {
  if (!Array.isArray(ability?.effects)) return false;
  return ability.effects.some(
    (group) =>
      (group?.targetMethod === 'ENEMY_AVATAR' || group?.targetMethod === 'ENEMY') &&
      Array.isArray(group.payloads) &&
      group.payloads.some((p) => p?.type === 'GRANT_ABILITY')
  );
}

/**
 * Identifies strictly improved Avatar Taunt variants like `Taunt (Dueled)`:
 * reduced cooldown (`readinessCost !== 'EXHAUSTS'`) and no `Dueled` grant to `ENEMY_AVATAR`.
 */
export function isImprovedAvatarTauntAbility(ability) {
  return (
    isAvatarTauntAbility(ability) &&
    ability?.cost?.readinessCost !== 'EXHAUSTS' &&
    !grantsAbilityToEnemyAvatar(ability)
  );
}

export function avatarHasImprovedTaunt(avatar) {
  return Boolean(
    Array.isArray(avatar?.abilities) &&
    avatar.abilities.some((ab) => isImprovedAvatarTauntAbility(ab))
  );
}

// ============================================================================
// Slim Simulation Cloning, Opponent Turn Prep & Fair RNG Sampling
// ============================================================================

function configureSilentSimulation(simState) {
  simState.simulation = true;
  simState.isReconstructing = true; // Suppresses engine `log()` / `warn()` console spam
  simState.debugConfig = SILENT_DEBUG_CONFIG; // Skips trigger near-miss formatting
  simState.history_log = []; // Prevents cloning growing match logs across hundreds of nodes
  simState._irreversibleActionOccurred = false;
  return simState;
}

/**
 * Isolates pre-setup fields (`unplayedDeck`, `unplayedAvatar`, and cached `avatar`
 * pointers) that `cloneGameState` may copy by reference, preventing Turn-1 MIN
 * lookahead from mutating or draining `liveState` or sibling search branches.
 */
function isolateUnplayedPlayerFields(sourceState, targetState) {
  if (!targetState?.players) return targetState;
  const fromLiveState = !sourceState?.simulation;

  for (const pid of Object.keys(targetState.players)) {
    const targetPlayer = targetState.players[pid];
    if (!targetPlayer) continue;
    const sourcePlayer = sourceState?.players?.[pid];

    if (targetPlayer.unplayedAvatar && typeof targetPlayer.unplayedAvatar === 'object') {
      if (fromLiveState || !sourcePlayer || targetPlayer.unplayedAvatar === sourcePlayer.unplayedAvatar) {
        targetPlayer.unplayedAvatar = cloneEntityFast(targetPlayer.unplayedAvatar, null);
      }
    }

    if (Array.isArray(targetPlayer.unplayedDeck)) {
      if (fromLiveState || !sourcePlayer || targetPlayer.unplayedDeck === sourcePlayer.unplayedDeck) {
        const rawDeck = targetPlayer.unplayedDeck;
        const clonedDeck = new Array(rawDeck.length);
        for (let i = 0; i < rawDeck.length; i++) {
          const card = rawDeck[i];
          if (fromLiveState && card && typeof card === 'object') {
            const clonedCard = cloneEntityFast(card, null);
            clonedCard._cowPile = true;
            clonedDeck[i] = clonedCard;
          } else {
            clonedDeck[i] = card;
          }
        }
        targetPlayer.unplayedDeck = clonedDeck;
      }
    }

    if (targetPlayer.avatar && typeof targetPlayer.avatar === 'object') {
      const boardAvatar = getAvatar(targetState, pid);
      if (boardAvatar) {
        targetPlayer.avatar = boardAvatar;
      } else if (targetPlayer.unplayedAvatar) {
        targetPlayer.avatar = targetPlayer.unplayedAvatar;
      } else if (fromLiveState || !sourcePlayer || targetPlayer.avatar === sourcePlayer.avatar) {
        targetPlayer.avatar = cloneEntityFast(targetPlayer.avatar, null);
      }
    }
  }

  return targetState;
}

/**
 * Clones a live game state into a silent simulation root and marks idle pile
 * cards (`deck`, `discard`, `banish`, `unplayedDeck`) as copy-on-write so downstream
 * branch clones only shallow-copy those pile arrays until a card is actually touched.
 */
export function prepareSimState(state) {
  const simState = cloneGameState(state);
  configureSilentSimulation(simState);
  isolateUnplayedPlayerFields(state, simState);
  if (simState.players) {
    for (const pid in simState.players) {
      const p = simState.players[pid];
      if (!p) continue;
      for (const pile of ['deck', 'discard', 'banish']) {
        const arr = p[pile];
        if (!Array.isArray(arr)) continue;
        for (let i = 0; i < arr.length; i++) {
          if (arr[i] && typeof arr[i] === 'object') {
            arr[i]._cowPile = true;
          }
        }
      }
    }
  }
  return simState;
}

/**
 * Preserves non-enumerable search metadata (`_curveNeedsByPlayer`, `_aiUnfair`,
 * `_myopicHeuristics`, and turn-handover sets) across cloned simulation branches
 * so downstream MAX/MIN nodes retain cached curve targets and difficulty flags.
 */
function copySimMetadata(sourceState, targetState) {
  if (!sourceState || !targetState) return targetState;
  if (sourceState._curveNeedsByPlayer !== undefined) {
    Object.defineProperty(targetState, '_curveNeedsByPlayer', {
      value: sourceState._curveNeedsByPlayer,
      enumerable: false,
      configurable: true
    });
  }
  if (sourceState._aiUnfair !== undefined) {
    Object.defineProperty(targetState, '_aiUnfair', {
      value: sourceState._aiUnfair,
      enumerable: false,
      configurable: true
    });
  }
  if (sourceState._myopicHeuristics !== undefined) {
    Object.defineProperty(targetState, '_myopicHeuristics', {
      value: sourceState._myopicHeuristics,
      enumerable: false,
      configurable: true
    });
  }
  if (sourceState._handedOverReadyEquatorIds !== undefined) {
    Object.defineProperty(targetState, '_handedOverReadyEquatorIds', {
      value: sourceState._handedOverReadyEquatorIds,
      enumerable: false,
      configurable: true
    });
  }
  if (sourceState._handedOverDueledAvatarIds !== undefined) {
    Object.defineProperty(targetState, '_handedOverDueledAvatarIds', {
      value: sourceState._handedOverDueledAvatarIds,
      enumerable: false,
      configurable: true
    });
  }
  return targetState;
}

/**
 * Clones an already-prepared simulation branch state while keeping simulation
 * flags, silent logging, isolated pre-setup decks/avatars, and search metadata intact.
 */
export function cloneSimBranchState(simState) {
  const branch = cloneGameState(simState);
  isolateUnplayedPlayerFields(simState, branch);
  copySimMetadata(simState, branch);
  return configureSilentSimulation(branch);
}

/**
 * Computes an order-invariant 32-bit multiset hash of a deck so Fair-mode
 * CRN deck shuffles depend only on which cards remain in that player's deck,
 * never on prior deck permutation, action depth, target line, or opponent deck size.
 */
function computeDeckMultisetHash(deck) {
  let sumHash = (deck.length * 0x9E3779B1) >>> 0;
  let xorHash = deck.length >>> 0;
  for (let i = 0; i < deck.length; i++) {
    const card = deck[i];
    const key = String(card?.instanceId || card?.id || '');
    const h = hashString32(key);
    sumHash = (sumHash + Math.imul(h, 0x85EBCA6B)) >>> 0;
    xorHash = (xorHash ^ Math.imul(h, 0xC2B2AE35)) >>> 0;
  }
  return (sumHash ^ Math.imul(xorHash, 0x27D4EB2F)) >>> 0;
}

function deriveFairDeckSeed(searchSeed, playerId, sampleIndex, multisetHash) {
  const key = `${playerId}|S:${sampleIndex}|M:${multisetHash}`;
  const mixed = ((searchSeed >>> 0) ^ hashString32(key) ^ Math.imul(sampleIndex + 1, 0x9E3779B1)) >>> 0;
  return mixed || 1;
}

/**
 * Reseeds a Fair-mode simulation state in place and optionally shuffles hidden
 * decks using an order-invariant per-player multiset seed so filler moves or
 * depth shifts cannot fish for different topdeck orders.
 */
export function reseedFairStateInPlace(state, sampleSeed, shuffleDecks = true, deckSeedContext = null) {
  if (!state) return state;
  if (shuffleDecks && state.players) {
    for (const pid in state.players) {
      const rawDeck = state.players[pid]?.deck;
      if (!Array.isArray(rawDeck) || rawDeck.length <= 1) continue;

      // Slice before sorting/shuffling so shared copy-on-write deck arrays are never mutated.
      const deck = rawDeck.slice();
      if (deckSeedContext) {
        deck.sort((a, b) => {
          const ka = String(a?.instanceId || a?.id || '');
          const kb = String(b?.instanceId || b?.id || '');
          return ka < kb ? -1 : (ka > kb ? 1 : 0);
        });
        const multisetHash = computeDeckMultisetHash(deck);
        state.rngSeed = deriveFairDeckSeed(
          deckSeedContext.searchSeed || 0x9E3779B9,
          pid,
          deckSeedContext.sampleIndex || 0,
          multisetHash
        );
      } else {
        state.rngSeed = (Number(sampleSeed) || 1) >>> 0;
      }
      shuffleArray(state, deck);
      state.players[pid].deck = deck;
    }
  }
  state.rngSeed = (Number(sampleSeed) || 1) >>> 0;
  return state;
}

/**
 * Prepares a fair-mode sample state with a distinct `rngSeed` and (when decks are involved)
 * canonically seeded engine-shuffled hidden decks so Fair AI cannot exploit live topdeck
 * order, PRNG state, or depth-based seed fishing.
 */
export function prepareFairSampleState(baseState, sampleSeed, shuffleDecks = true, deckSeedContext = null) {
  const sampleState = cloneSimBranchState(baseState);
  return reseedFairStateInPlace(sampleState, sampleSeed, shuffleDecks, deckSeedContext);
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

/**
 * Refreshes readiness and per-turn usage counters on board units, attachments,
 * and equator items matching `resetPlayerReadiness` in `flow.js` (including
 * refreshing `artifact` readiness on both players' turns).
 */
function refreshPlayerEntitiesForTurn(state, playerId) {
  if (!state?.players) return;

  const incrementReadinessAndResetActs = (entity) => {
    if (!entity) return;
    let readiness = Number(entity.readiness);
    if (Number.isNaN(readiness)) readiness = 0;
    if (readiness < 1) {
      entity.readiness = readiness + 1;
    }
    entity.acts = {};
    entity.attackedThisTurn = false;
  };

  for (const ownerKey of Object.keys(state.players)) {
    const p = state.players[ownerKey];
    if (!p?.lines) continue;

    for (let li = 0; li < LINES.length; li++) {
      const lineUnits = p.lines[LINES[li]];
      if (!Array.isArray(lineUnits)) continue;
      for (let ui = 0; ui < lineUnits.length; ui++) {
        const entity = lineUnits[ui];
        if (!entity) continue;
        const entityOwner = entity.ownerId || ownerKey;
        if (entityOwner === playerId) {
          incrementReadinessAndResetActs(entity);
        }
        if (Array.isArray(entity.attachments)) {
          for (let ai = 0; ai < entity.attachments.length; ai++) {
            const att = entity.attachments[ai];
            if (!att) continue;
            const attOwner = att.ownerId || entityOwner;
            if (attOwner === playerId) {
              incrementReadinessAndResetActs(att);
            }
          }
        }
      }
    }
  }

  if (Array.isArray(state.equator)) {
    for (let i = 0; i < state.equator.length; i++) {
      const item = state.equator[i];
      if (!item) continue;
      const itemOwner = item.ownerId || getOwnerId(state, item);
      if (itemOwner === playerId || item.type === 'artifact') {
        incrementReadinessAndResetActs(item);
      }
    }
  }
}

function computeFallbackCurveNeeds(state, player) {
  const curve = {};
  for (const pile of ['hand', 'deck']) {
    const cards = player?.[pile];
    if (!Array.isArray(cards)) continue;
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      if (!card || card.type === 'avatar' || card.isToken) continue;
      const costs = getCardCostByTribe(state, player, card);
      for (const [tribe, cost] of Object.entries(costs)) {
        if (cost > (curve[tribe] || 0)) curve[tribe] = cost;
      }
    }
  }
  return curve;
}

/**
 * Fast O(|H|) in-place opponent sacrifice heuristic for UNFAIR MIN lookahead.
 * Simulates the opponent harvesting an expendable duplicate or off-curve card
 * when doing so unlocks a +1/+2 resource breakpoint in hand or advances missing curve needs.
 */
function simulateFastOpponentSacrifice(oppState, opponentId) {
  const opponent = oppState.players?.[opponentId];
  const hand = opponent?.hand;
  if (!opponent || !Array.isArray(hand) || hand.length < 2) {
    oppState.turnPhase = 'ACTION_PHASE';
    return;
  }

  const maxRes = getPlayerMaxResByTribe(opponent);
  const totalMaxRes = Object.values(maxRes).reduce((sum, v) => sum + (v || 0), 0);
  const cachedCurve = oppState._curveNeedsByPlayer?.[opponentId] ||
    computeFallbackCurveNeeds(oppState, opponent);

  const handEntries = [];
  const totalHandCost = {};
  const idCounts = new Map();

  for (let i = 0; i < hand.length; i++) {
    const card = hand[i];
    if (!card) continue;
    const costByTribe = getCardCostByTribe(oppState, opponent, card);
    const rawTribe = resolveResourceKey(oppState, opponent, card.tribe);
    const harvestTribe = (rawTribe !== 'Carnie' && rawTribe !== 'Generic') ? rawTribe : 'Carnie';

    let missingForCard = 0;
    const missingTribes = [];
    let totalCardCost = 0;
    for (const [tribe, req] of Object.entries(costByTribe)) {
      totalCardCost += req;
      totalHandCost[tribe] = (totalHandCost[tribe] || 0) + req;
      const avail = maxRes[tribe] || 0;
      if (req > avail) {
        missingForCard += (req - avail);
        missingTribes.push(tribe);
      }
    }

    idCounts.set(card.id, (idCounts.get(card.id) || 0) + 1);
    handEntries.push({
      card,
      costByTribe,
      harvestTribe,
      missingForCard,
      missingTribes,
      totalCardCost
    });
  }

  let canAffordEntireHand = true;
  const wantedTribes = new Set();

  for (const [tribe, sumCost] of Object.entries(totalHandCost)) {
    if ((maxRes[tribe] || 0) < sumCost) {
      canAffordEntireHand = false;
      wantedTribes.add(tribe);
    }
  }

  for (const [tribe, curveMax] of Object.entries(cachedCurve)) {
    if ((maxRes[tribe] || 0) < curveMax) {
      wantedTribes.add(tribe);
    }
  }

  // Respect late-game / low-hand card conservation just like determineSacrifice
  if (wantedTribes.size === 0 || (canAffordEntireHand && (hand.length <= 3 || totalMaxRes >= 8))) {
    oppState.turnPhase = 'ACTION_PHASE';
    return;
  }

  // Count how many gated cards in hand urgently need each tribe (within 1-2 resources)
  // so a single-copy gated card never counts itself as the reason to sacrifice itself.
  const urgentTribeCounts = new Map();
  for (let i = 0; i < handEntries.length; i++) {
    const entry = handEntries[i];
    if (entry.missingForCard > 0 && entry.missingForCard <= 2) {
      for (const tribe of entry.missingTribes) {
        urgentTribeCounts.set(tribe, (urgentTribeCounts.get(tribe) || 0) + 1);
      }
    }
  }

  const helpsOtherUrgentCard = (entry, tribe) => {
    const totalCount = urgentTribeCounts.get(tribe) || 0;
    if (totalCount <= 0) return false;
    const selfCount = (entry.missingForCard > 0 &&
      entry.missingForCard <= 2 &&
      entry.missingTribes.includes(tribe))
      ? 1
      : 0;
    return (totalCount - selfCount) > 0;
  };

  let bestCard = null;
  let bestSacPriority = -Infinity;

  for (let i = 0; i < handEntries.length; i++) {
    const entry = handEntries[i];
    const { card, harvestTribe, missingForCard, totalCardCost } = entry;
    // Non-Carnie cards grant +1 of their tribe and +1 Carnie; Carnie cards grant +2 Carnie
    const urgentPrimary = helpsOtherUrgentCard(entry, harvestTribe);
    const urgentCarnie = helpsOtherUrgentCard(entry, 'Carnie');
    const helpsUrgent = urgentPrimary || urgentCarnie;
    const helpsWanted = wantedTribes.has(harvestTribe) || wantedTribes.has('Carnie');
    if (!helpsWanted && !helpsUrgent) continue;

    let priority = 0;
    if (helpsUrgent) {
      priority += urgentPrimary ? 60 : 35;
    } else if (wantedTribes.has(harvestTribe)) {
      priority += 30;
    } else {
      priority += 10;
    }

    // Prefer sacrificing duplicates, currently unplayable expensive cards, or low-impact cards
    const copies = idCounts.get(card.id) || 1;
    if (copies > 1) priority += 25;
    if (missingForCard >= 2) priority += 20;
    else if (missingForCard === 1 && copies === 1) priority -= 18; // Keep the single card we are trying to unlock
    priority -= Math.min(8, totalCardCost);

    if (priority > bestSacPriority) {
      bestSacPriority = priority;
      bestCard = card;
    }
  }

  if (bestCard && bestSacPriority > 0) {
    oppState.turnPhase = 'SACRIFICE_DECISION';
    executeSacrificeDecision(oppState, 'OPTION_A', bestCard.instanceId || bestCard.id);
    oppState.history_log = [];
  }
  oppState.turnPhase = 'ACTION_PHASE';
}

/**
 * Mirrors `startTurn`'s first-turn `!player.setupComplete` sequence in `flow.js`:
 * deploys `unplayedAvatar`, initializes & shuffles `unplayedDeck` (in UNFAIR mode,
 * preserving bit-for-bit PRNG sequence with `flow.js`), grants `+1` Avatar tribe
 * resource, summons `player2`'s `Target Dummy` in `mid`, and populates `player.avatar`.
 */
function applyOpponentFirstTurnSetup(oppState, opponentId, opponent, unfair) {
  let hasUnplayedDeck = false;
  opponent.setupComplete = true;

  if (opponent.unplayedAvatar) {
    const deployedAvatar = cloneEntityFast(opponent.unplayedAvatar, null);
    if (!opponent.lines) opponent.lines = {};
    if (!Array.isArray(opponent.lines.avatar)) opponent.lines.avatar = [];
    opponent.lines.avatar.push(deployedAvatar);
    delete opponent.unplayedAvatar;
  }

  if (unfair && Array.isArray(opponent.unplayedDeck)) {
    hasUnplayedDeck = true;
    const rawUnplayed = opponent.unplayedDeck;
    delete opponent.unplayedDeck;

    // Clone every card before assigning instanceIds and shuffling so sibling MAX
    // nodes keep pristine template cards and advance `oppState.rngSeed` identically.
    const clonedDeck = new Array(rawUnplayed.length);
    for (let i = 0; i < rawUnplayed.length; i++) {
      const rawCard = rawUnplayed[i];
      const c = (rawCard && typeof rawCard === 'object')
        ? cloneEntityFast(rawCard, null)
        : rawCard;
      if (c && typeof c === 'object') {
        c._cowPile = true;
        if (!c.instanceId) {
          c.instanceId = `${opponentId}_c_${generateId(oppState, 6)}_${i}`;
          c.ownerId = opponentId;
          c.originalOwnerId = opponentId;
        }
      }
      clonedDeck[i] = c;
    }
    opponent.deck = clonedDeck;

    shuffleArray(oppState, opponent.deck);
  }

  const avatar = getAvatar(oppState, opponentId);
  if (avatar) {
    avatar.isDeployed = true;
    const tTribe = resolveResourceKey(oppState, opponent, avatar.tribe);
    if (!opponent.resources) opponent.resources = {};
    if (tTribe !== 'Carnie' && tTribe !== 'Generic') {
      if (!opponent.resources[tTribe]) opponent.resources[tTribe] = { current: 0, max: 0 };
      opponent.resources[tTribe].max += 1;
    } else if (tTribe === 'Carnie') {
      if (!opponent.resources['Carnie']) opponent.resources['Carnie'] = { current: 0, max: 0 };
      opponent.resources['Carnie'].max += 1;
    }
  }

  if (opponentId === 'player2') {
    const catalogDummy =
      oppState.catalog?.find((c) => c.id === 'target_dummy' || c.name === 'Target Dummy') ||
      CARD_CATALOG.find((c) => c.id === 'target_dummy' || c.name === 'Target Dummy');
    const dummy = catalogDummy
      ? instantiateEntity(catalogDummy, oppState.abilityCatalog || [], null, opponentId)
      : {
        id: 'target_dummy',
        name: 'Target Dummy',
        type: 'unit',
        tribe: 'Robot',
        health: 1,
        maxHealth: 1,
        strength: 1,
        readiness: 0,
        abilities: []
      };
    dummy.instanceId = 'p2_dum_' + generateId(oppState, 6);
    dummy.ownerId = opponentId;
    dummy.originalOwnerId = opponentId;
    dummy.readiness = 0;
    dummy.defaultLine = 'mid';
    dummy.line = 'mid';
    if (dummy.health === undefined) dummy.health = dummy.maxHealth || 1;

    if (!opponent.lines) opponent.lines = {};
    if (!Array.isArray(opponent.lines.mid)) opponent.lines.mid = [];
    opponent.lines.mid.push(dummy);
  }

  if (oppState.players) {
    for (const pid of Object.keys(oppState.players)) {
      const pScan = oppState.players[pid];
      if (pScan && !pScan.avatar) {
        const av = getAvatar(oppState, pid);
        if (av) pScan.avatar = av;
      }
    }
  }

  return hasUnplayedDeck;
}

function getTriggerHookBit(trigger) {
  if (typeof trigger !== 'string' || trigger.length === 0) return 0;
  let bit = TRIGGER_HOOK_BIT_CACHE.get(trigger);
  if (bit !== undefined) return bit;

  const upper = trigger.toUpperCase();
  bit = 0;
  if (upper.includes('TURN_ENDING')) bit |= HOOK_TURN_ENDING;
  if (upper.includes('TURN_ENDED')) bit |= HOOK_TURN_ENDED;
  if (upper.includes('TURN_STARTING')) bit |= HOOK_TURN_STARTING;
  if (upper.includes('TURN_STARTED')) bit |= HOOK_TURN_STARTED;

  TRIGGER_HOOK_BIT_CACHE.set(trigger, bit);
  return bit;
}

function collectEntityHookBits(ent, endingPlayerId, wantedMask, found, checkTriggers) {
  if (!ent) return found;

  if (checkTriggers && (wantedMask & ~HOOK_EXPIRING)) {
    const abilities = ent.abilities;
    if (Array.isArray(abilities) && abilities.length > 0) {
      for (let i = 0; i < abilities.length; i++) {
        const ab = abilities[i];
        if (!ab) continue;
        if (ab.trigger) found |= getTriggerHookBit(ab.trigger);
        const extras = ab.additionalTriggers;
        if (Array.isArray(extras) && extras.length > 0) {
          for (let ti = 0; ti < extras.length; ti++) {
            found |= getTriggerHookBit(extras[ti]);
          }
        }
        if ((found & wantedMask) === wantedMask) return found;
      }
    }
  }

  if ((wantedMask & HOOK_EXPIRING) && !(found & HOOK_EXPIRING) && endingPlayerId) {
    const effects = ent.activeEffects;
    if (Array.isArray(effects) && effects.length > 0) {
      for (let i = 0; i < effects.length; i++) {
        if (effects[i]?.expiresAt === endingPlayerId) {
          found |= HOOK_EXPIRING;
          if ((found & wantedMask) === wantedMask) return found;
          break;
        }
      }
    }
  }

  const atts = ent.attachments;
  if (Array.isArray(atts) && atts.length > 0) {
    for (let i = 0; i < atts.length; i++) {
      found = collectEntityHookBits(atts[i], endingPlayerId, wantedMask, found, checkTriggers);
      if ((found & wantedMask) === wantedMask) return found;
    }
  }

  return found;
}

function scanTurnTransitionHooks(state, endingPlayerId, wantedMask) {
  if (!wantedMask || !state?.players) return 0;
  let found = 0;

  for (const pid in state.players) {
    const p = state.players[pid];
    if (!p) continue;

    if (p.lines) {
      for (let li = 0; li < LINES.length; li++) {
        const arr = p.lines[LINES[li]];
        if (!Array.isArray(arr) || arr.length === 0) continue;
        for (let i = 0; i < arr.length; i++) {
          found = collectEntityHookBits(arr[i], endingPlayerId, wantedMask, found, true);
          if ((found & wantedMask) === wantedMask) return found & wantedMask;
        }
      }
    }

    if ((wantedMask & HOOK_EXPIRING) && !(found & HOOK_EXPIRING) && Array.isArray(p.hand) && p.hand.length > 0) {
      for (let i = 0; i < p.hand.length; i++) {
        found = collectEntityHookBits(p.hand[i], endingPlayerId, HOOK_EXPIRING, found, false);
        if ((found & wantedMask) === wantedMask) return found & wantedMask;
        if (found & HOOK_EXPIRING) break;
      }
    }
  }

  if (Array.isArray(state.equator) && state.equator.length > 0) {
    for (let i = 0; i < state.equator.length; i++) {
      found = collectEntityHookBits(state.equator[i], endingPlayerId, wantedMask, found, true);
      if ((found & wantedMask) === wantedMask) return found & wantedMask;
    }
  }

  return found & wantedMask;
}

/**
 * Prepares a cloned state for simulating the opponent's turn in MIN, matching `flow.js`:
 * runs `TURN_ENDING`, `sweepTurnEffects`, and `TURN_ENDED` for the ending player,
 * mirrors Turn-1 `!opponent.setupComplete` setup (Avatar deploy, `+1` tribe resource,
 * `player2` `Target Dummy`, `GAME_STARTING`, and UNFAIR `unplayedDeck` + opening hand),
 * emits `TURN_STARTING`, refreshes readiness (including shared Equator artifacts),
 * draws 2 cards from `opponent.deck.pop()` and simulates opponent sacrifice in UNFAIR mode,
 * refreshes resources, emits `TURN_STARTED`, and transitions into `ACTION_PHASE`.
 */
export function prepareOpponentTurnState(simState, opponentId, options = {}) {
  const { unfair = false } = options;
  const oppState = cloneSimBranchState(simState);
  const endingPlayerId = simState.activePlayerId || (opponentId === 'player1' ? 'player2' : 'player1');

  // Snapshot Equator items left at readiness >= 1 when endingPlayerId passes the turn
  // so MIN rollouts maintain exact baseline score continuity with maxNode.staticScore.
  const handedOverReadyEquatorIds = new Set();
  if (Array.isArray(simState.equator)) {
    for (let i = 0; i < simState.equator.length; i++) {
      const item = simState.equator[i];
      if (item && getUnitReadiness(item) >= 1) {
        const itemId = item.instanceId || item.id;
        if (itemId) handedOverReadyEquatorIds.add(itemId);
      }
    }
  }
  Object.defineProperty(oppState, '_handedOverReadyEquatorIds', {
    value: handedOverReadyEquatorIds,
    enumerable: false,
    configurable: true
  });

  // Snapshot opposing Avatars holding `Taunt (Dueled)` at turn handover so
  // MIN rollouts preserve exact baseline score continuity with maxNode.staticScore.
  const handedOverDueledAvatarIds = new Set();
  if (opponentId) {
    const oppAvatar = getAvatar(simState, opponentId);
    if (oppAvatar && avatarHasImprovedTaunt(oppAvatar)) {
      const oppAvatarId = oppAvatar.instanceId || oppAvatar.id;
      if (oppAvatarId) handedOverDueledAvatarIds.add(oppAvatarId);
    }
  }
  Object.defineProperty(oppState, '_handedOverDueledAvatarIds', {
    value: handedOverDueledAvatarIds,
    enumerable: false,
    configurable: true
  });

  let engine = null;
  const getEngine = () => {
    if (!engine) engine = new GameEngine(oppState);
    return engine;
  };

  let hooks = scanTurnTransitionHooks(oppState, endingPlayerId, HOOK_ALL);
  const ensureHooks = (remainingMask) => {
    if (hooks === null) {
      hooks = scanTurnTransitionHooks(oppState, endingPlayerId, remainingMask);
    }
    return hooks;
  };

  if (ensureHooks(HOOK_ALL) & HOOK_TURN_ENDING) {
    getEngine().emit('TURN_ENDING', { playerId: endingPlayerId });
    hooks = null;
  }

  if (ensureHooks(HOOK_EXPIRING | HOOK_TURN_ENDED | HOOK_TURN_STARTING | HOOK_TURN_STARTED) & HOOK_EXPIRING) {
    sweepTurnEffects(getEngine(), endingPlayerId);
    hooks = null;
  }

  if (ensureHooks(HOOK_TURN_ENDED | HOOK_TURN_STARTING | HOOK_TURN_STARTED) & HOOK_TURN_ENDED) {
    getEngine().emit('TURN_ENDED', { playerId: endingPlayerId });
    hooks = null;
  }

  oppState.activePlayerId = opponentId;
  if (opponentId === 'player1' && typeof oppState.turnNumber === 'number') {
    oppState.turnNumber += 1;
  }
  oppState.turnPhase = 'SACRIFICE_DECISION';
  oppState.abilityUses = {};

  const opponent = oppState.players?.[opponentId];
  const isFirstTurn = Boolean(opponent && !opponent.setupComplete);
  let hasUnplayedDeck = false;

  const popCardToOpponentHand = () => {
    if (!opponent || !Array.isArray(opponent.deck) || !Array.isArray(opponent.hand)) return false;
    if (opponent.deck.length === 0) return false;
    let drawn = opponent.deck.pop();
    if (drawn && drawn._cowPile) {
      drawn = cloneEntityFast(drawn, null);
      drawn._cowPile = false;
    }
    if (drawn) {
      drawn.readiness = 0;
      opponent.hand.push(drawn);
      return true;
    }
    return false;
  };

  if (isFirstTurn) {
    hasUnplayedDeck = applyOpponentFirstTurnSetup(oppState, opponentId, opponent, unfair);

    // Refresh opponent's cached curve needs now that `unplayedDeck` has moved to `deck`.
    if (hasUnplayedDeck && oppState._curveNeedsByPlayer) {
      const existingCurve = oppState._curveNeedsByPlayer[opponentId];
      if (!existingCurve || Object.keys(existingCurve).length === 0) {
        Object.defineProperty(oppState, '_curveNeedsByPlayer', {
          value: {
            ...oppState._curveNeedsByPlayer,
            [opponentId]: computeFallbackCurveNeeds(oppState, opponent)
          },
          enumerable: false,
          configurable: true
        });
      }
    }

    getEngine().emit('GAME_STARTING', { playerId: opponentId });
    hooks = null;

    if (unfair && hasUnplayedDeck && Array.isArray(opponent.hand)) {
      const openingHandSize = opponentId === 'player1' ? 4 : 5;
      while (opponent.hand.length < openingHandSize && popCardToOpponentHand()) {
        // Opening hand cards drawn in exact `flow.js` order
      }
    }
  }

  if (ensureHooks(HOOK_TURN_STARTING | HOOK_TURN_STARTED) & HOOK_TURN_STARTING) {
    getEngine().emit('TURN_STARTING', { playerId: opponentId });
    hooks = null;
  }

  refreshPlayerEntitiesForTurn(oppState, opponentId);

  if (opponent) {
    // Match `flow.js` startTurn: draw 2 cards from `deck.pop()` in UNFAIR lookahead
    if (unfair) {
      for (let i = 0; i < 2; i++) {
        if (!popCardToOpponentHand()) break;
      }
    }

    if (opponent.resources) {
      for (const res of Object.values(opponent.resources)) {
        if (res && typeof res.max === 'number') {
          res.current = res.max;
        }
      }
    }
  }

  if (ensureHooks(HOOK_TURN_STARTED) & HOOK_TURN_STARTED) {
    getEngine().emit('TURN_STARTED', { playerId: opponentId });
  }

  if (unfair) {
    simulateFastOpponentSacrifice(oppState, opponentId);
  } else {
    oppState.turnPhase = 'ACTION_PHASE';
  }

  oppState.history_log = [];
  return oppState;
}

// ============================================================================
// Canonical State Hashing (Collision-Free Commutative Action Deduplication)
// ============================================================================

/**
 * Builds a canonical hash signature for a card in `discard` or `banish`.
 * Uses bare `card.id` for spells, and full `getEntitySignature` for revivable/recoverable
 * entities (preserving inherited readiness, spent same-turn cooldowns, and permanent stats)
 * while normalizing negative overkill HP to `0` so overkill amounts do not split transpositions.
 */
function getPileCardHashSignature(state, card) {
  if (!card) return '';
  if (card.type === 'spell') return card.id || '';
  const sig = getEntitySignature(state, card);
  if (typeof card.health === 'number' && card.health < 0) {
    const prefix = `${card.id}:${card.health}/`;
    if (sig.startsWith(prefix)) {
      return `${card.id}:0/${sig.slice(prefix.length)}`;
    }
  }
  return sig;
}

export function hashGameState(state) {
  const players = state.players || {};
  const hasCanonicalPlayers = players.player1 !== undefined && players.player2 !== undefined &&
    Object.keys(players).length === 2;
  const playerIds = hasCanonicalPlayers ? ['player1', 'player2'] : Object.keys(players).sort();

  let hash = `T(${state.activePlayerId || ''}|${state.turnPhase || ''})`;

  for (let pi = 0; pi < playerIds.length; pi++) {
    const pid = playerIds[pi];
    const p = players[pid];
    if (!p) continue;

    let resParts = '';
    if (p.resources) {
      const rKeys = Object.keys(p.resources);
      if (rKeys.length > 1) rKeys.sort();
      for (let ri = 0; ri < rKeys.length; ri++) {
        const t = rKeys[ri];
        const r = p.resources[t];
        if (ri > 0) resParts += ',';
        resParts += `${t}=${r.current ?? 0}/${r.max ?? 0}`;
      }
    }

    let handPart = '';
    if (Array.isArray(p.hand) && p.hand.length > 0) {
      if (p.hand.length === 1) {
        handPart = getEntitySignature(state, p.hand[0]);
      } else {
        const sigs = new Array(p.hand.length);
        for (let i = 0; i < p.hand.length; i++) sigs[i] = getEntitySignature(state, p.hand[i]);
        sigs.sort();
        handPart = sigs.join(';');
      }
    }

    let discardPart = '';
    if (Array.isArray(p.discard) && p.discard.length > 0) {
      if (p.discard.length === 1) {
        discardPart = getPileCardHashSignature(state, p.discard[0]);
      } else {
        const sigs = new Array(p.discard.length);
        for (let i = 0; i < p.discard.length; i++) {
          sigs[i] = getPileCardHashSignature(state, p.discard[i]);
        }
        sigs.sort();
        discardPart = sigs.join(';');
      }
    }

    let banishPart = '';
    if (Array.isArray(p.banish) && p.banish.length > 0) {
      if (p.banish.length === 1) {
        banishPart = getPileCardHashSignature(state, p.banish[0]);
      } else {
        const sigs = new Array(p.banish.length);
        for (let i = 0; i < p.banish.length; i++) {
          sigs[i] = getPileCardHashSignature(state, p.banish[i]);
        }
        sigs.sort();
        banishPart = sigs.join(';');
      }
    }

    const deckCount = Array.isArray(p.deck) ? p.deck.length : 0;

    let lineParts = '';
    if (p.lines) {
      for (let li = 0; li < LINES.length; li++) {
        const line = LINES[li];
        const arr = p.lines[line];
        if (li > 0) lineParts += '|';
        if (!Array.isArray(arr) || arr.length === 0) {
          lineParts += `${line}[]`;
        } else if (arr.length === 1) {
          lineParts += `${line}[${getEntitySignature(state, arr[0])}]`;
        } else {
          const sigs = new Array(arr.length);
          for (let ui = 0; ui < arr.length; ui++) sigs[ui] = getEntitySignature(state, arr[ui]);
          sigs.sort();
          lineParts += `${line}[${sigs.join(';')}]`;
        }
      }
    }

    hash += `#P(${pid}|R:${resParts}|DK:${deckCount}|D:${discardPart}|B:${banishPart}|H:${handPart}|L:${lineParts})`;
  }

  let eqPart = '';
  if (Array.isArray(state.equator) && state.equator.length > 0) {
    if (state.equator.length === 1) {
      const item = state.equator[0];
      eqPart = `${item.ownerId || getOwnerId(state, item) || ''}:${getEntitySignature(state, item)}`;
    } else {
      const sigs = new Array(state.equator.length);
      for (let i = 0; i < state.equator.length; i++) {
        const item = state.equator[i];
        sigs[i] = `${item.ownerId || getOwnerId(state, item) || ''}:${getEntitySignature(state, item)}`;
      }
      sigs.sort();
      eqPart = sigs.join(';');
    }
  }

  return `${hash}#EQ[${eqPart}]`;
}

function locateEntityWithPositionKey(state, entityId) {
  if (!state || !entityId) return null;
  const players = state.players || {};
  const playerIds = players.player1 !== undefined && players.player2 !== undefined
    ? ['player1', 'player2']
    : Object.keys(players);

  // 1. Check board lines & attachments for all players first
  for (let pi = 0; pi < playerIds.length; pi++) {
    const pid = playerIds[pi];
    const lines = players[pid]?.lines;
    if (!lines) continue;
    for (let li = 0; li < LINES.length; li++) {
      const lineName = LINES[li];
      const units = lines[lineName];
      if (!Array.isArray(units)) continue;
      for (let ui = 0; ui < units.length; ui++) {
        const unit = units[ui];
        if (!unit) continue;
        if (unit.instanceId === entityId || unit.id === entityId) {
          return { entity: unit, posKey: `line:${pid}:${lineName}` };
        }
        if (Array.isArray(unit.attachments)) {
          for (let ai = 0; ai < unit.attachments.length; ai++) {
            const att = unit.attachments[ai];
            if (att && (att.instanceId === entityId || att.id === entityId)) {
              return { entity: att, posKey: `attachment:${pid}:${lineName}:${unit.instanceId || unit.id}` };
            }
          }
        }
      }
    }
  }

  // 2. Check hands
  for (let pi = 0; pi < playerIds.length; pi++) {
    const pid = playerIds[pi];
    const hand = players[pid]?.hand;
    if (!Array.isArray(hand)) continue;
    for (let i = 0; i < hand.length; i++) {
      const c = hand[i];
      if (c && (c.instanceId === entityId || c.id === entityId)) {
        return { entity: c, posKey: `hand:${pid}` };
      }
    }
  }

  // 3. Check equator
  if (Array.isArray(state.equator)) {
    for (let i = 0; i < state.equator.length; i++) {
      const item = state.equator[i];
      if (item && (item.instanceId === entityId || item.id === entityId)) {
        return { entity: item, posKey: `equator:${item.ownerId || getOwnerId(state, item) || ''}` };
      }
    }
  }

  // 4. Check discard, banish, and deck last
  const piles = ['discard', 'banish', 'deck'];
  for (let zi = 0; zi < piles.length; zi++) {
    const pile = piles[zi];
    for (let pi = 0; pi < playerIds.length; pi++) {
      const pid = playerIds[pi];
      const arr = players[pid]?.[pile];
      if (!Array.isArray(arr)) continue;
      for (let i = 0; i < arr.length; i++) {
        const c = arr[i];
        if (c && (c.instanceId === entityId || c.id === entityId)) {
          return { entity: c, posKey: `${pile}:${pid}` };
        }
      }
    }
  }

  return null;
}

/**
 * Returns a canonical zone/position key for an entity (e.g. `hand:player2`,
 * `line:player2:frontline`, `equator:player2`) so branch deduplication only
 * collapses sources occupying the same board line or zone.
 */
export function getEntityPositionKey(state, entityId) {
  if (!state || !entityId) return 'unknown';
  const hit = locateEntityWithPositionKey(state, entityId);
  return hit ? hit.posKey : 'other';
}

/**
 * Builds a canonical signature for an action's source entity including its
 * zone/board line position, entity signature, and per-turn usage flags so
 * identical sources on the same line (or duplicate cards in hand) collapse
 * to a single branch during search.
 */
export function getSourceBranchSignature(state, entityId) {
  if (!entityId) return 'no-source';
  const hit = locateEntityWithPositionKey(state, entityId);
  const entity = hit ? hit.entity : resolveTargetById(state, entityId);
  if (!entity) return `id:${entityId}`;

  const posKey = hit ? hit.posKey : 'other';
  const entitySig = getEntitySignature(state, entity);
  let actsPart = '';
  if (entity.acts && typeof entity.acts === 'object') {
    const keys = Object.keys(entity.acts);
    if (keys.length === 1) {
      actsPart = `${keys[0]}=${entity.acts[keys[0]]}`;
    } else if (keys.length > 1) {
      keys.sort();
      actsPart = keys.map((k) => `${k}=${entity.acts[k]}`).join(',');
    }
  }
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