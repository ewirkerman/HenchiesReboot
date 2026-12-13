import { LINES, getOwnerId } from '../../engine/index.js';
import { getCardCostByTribe } from './state_utils.js';

// ============================================================================
// Sacrifice Curve & Full-Match Resource Curve Helpers
// ============================================================================

export function getHandCardCosts(state, player) {
  if (!player?.hand?.length) return [];
  return player.hand.map((card) => ({
    card,
    costByTribe: getCardCostByTribe(state, player, card)
  }));
}

export function getMaxCostsFromHandCosts(handCosts) {
  const maxCostByTribe = {};
  for (const { costByTribe } of handCosts) {
    for (const [tribe, cost] of Object.entries(costByTribe)) {
      maxCostByTribe[tribe] = Math.max(maxCostByTribe[tribe] || 0, cost);
    }
  }
  return maxCostByTribe;
}

/**
 * Computes a player's full-match resource curve ceiling across all zones
 * (hand, deck, discard, banish, board lines, attachments, and owned equator items)
 * so playing or resolving cards during ACTION_PHASE never triggers a phantom resource drop.
 */
export function computePlayerCurveNeeds(state, player, playerId) {
  const maxCostByTribe = {};
  if (!player) return maxCostByTribe;

  const recordCard = (entity) => {
    if (!entity || entity.type === 'avatar' || entity.isToken) return;
    const costByTribe = getCardCostByTribe(state, player, entity);
    for (const [tribe, cost] of Object.entries(costByTribe)) {
      if (cost > (maxCostByTribe[tribe] || 0)) {
        maxCostByTribe[tribe] = cost;
      }
    }
    if (Array.isArray(entity.attachments)) {
      for (const att of entity.attachments) {
        recordCard(att);
      }
    }
  };

  for (const pile of ['hand', 'deck', 'discard', 'banish']) {
    if (Array.isArray(player[pile])) {
      for (const card of player[pile]) {
        recordCard(card);
      }
    }
  }

  if (player.lines) {
    for (const line of LINES) {
      const units = player.lines[line];
      if (!Array.isArray(units)) continue;
      for (const unit of units) {
        recordCard(unit);
      }
    }
  }

  if (Array.isArray(state.equator)) {
    for (const item of state.equator) {
      if (item && (item.ownerId || getOwnerId(state, item)) === playerId) {
        recordCard(item);
      }
    }
  }

  return maxCostByTribe;
}

export function computeTargetResourcesByTribe(state, player) {
  const pool = [
    ...(player?.deck || []),
    ...(player?.hand || [])
  ];

  const costsPerTribe = {};
  for (const card of pool) {
    const costByTribe = getCardCostByTribe(state, player, card);
    for (const [tribe, cost] of Object.entries(costByTribe)) {
      if (!costsPerTribe[tribe]) costsPerTribe[tribe] = [];
      costsPerTribe[tribe].push(cost);
    }
  }

  const targetResourcesByTribe = {};
  for (const [tribe, costs] of Object.entries(costsPerTribe)) {
    costs.sort((a, b) => a - b);
    const highest = costs[costs.length - 1];
    const midIdx = Math.floor(costs.length / 2);
    const median = costs.length % 2 !== 0
      ? costs[midIdx]
      : (costs[midIdx - 1] + costs[midIdx]) / 2;
    targetResourcesByTribe[tribe] = Math.max(highest, Math.ceil(2 * median));
  }
  return targetResourcesByTribe;
}

export function computeTotalMissingResources(currentMaxResByTribe, targetResourcesByTribe) {
  let missing = 0;
  for (const [tribe, target] of Object.entries(targetResourcesByTribe)) {
    const avail = currentMaxResByTribe[tribe] || 0;
    if (avail < target) missing += (target - avail);
  }
  return missing;
}
