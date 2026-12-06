import { getActionEntityId } from '../base.js';
import { hashGameState } from './state_utils.js';
export { orderActionsForPop, orderMinActionsForPop } from './heuristics.js';

export const ACTION_COST_PER_STEP = 0.1;
export const OPPONENT_STEP_TIEBREAKER = 0.002;

export function createSearchNode({
  type,
  state,
  stateHash = null,
  staticScore,
  parent = null,
  rootMove = null,
  move = null,
  depth = 0,
  oppDepth = 0,
  usedFreeActions = new Set(),
  visitedMinHashes = null,
  nonDeterministic = false,
  sampleCount = 1
}) {
  return {
    type, // 'MAX' (our turn) | 'MIN' (opponent reply)
    state,
    stateHash,
    staticScore,
    minimaxScore: staticScore,
    parent,
    rootMove,
    move,
    depth,
    oppDepth,
    usedFreeActions,
    visitedMinHashes, // Map<stateHash, minOppDepth>
    nonDeterministic,
    sampleCount,
    children: [],
    passChild: null,
    minRollouts: null,
    unexploredActions: null,
    minFrontier: null,
    totalMinExpansions: 0,
    expansionsSinceLastDrop: 0,
    maxOppDepthReached: 0,
    expansions: 0,
    exhausted: false
  };
}

/**
 * A MAX leaf is verified only after both independent opponent rollouts complete.
 * The legacy check-count argument remains accepted but no longer changes this threshold.
 */
export function isMaxLeafVerified(leafNode, opponentId, minRequiredChecks = 1) {
  if (!opponentId) return true;
  const passMin = leafNode?.passChild;
  if (!passMin) return false;
  return Array.isArray(passMin.minRollouts) &&
    passMin.minRollouts.length === 2 &&
    passMin.minRollouts.every((rollout) => rollout.complete);
}

export function aggregateMinRolloutScore(parentStaticScore, rollouts) {
  const completed = Array.isArray(rollouts)
    ? rollouts.filter((rollout) => rollout.complete)
    : [];
  if (completed.length === 0) return parentStaticScore;

  const worstRolloutScore = Math.min(...completed.map((rollout) => rollout.score));
  return Math.min(parentStaticScore, worstRolloutScore);
}

/**
 * Computes the highest verified score and corresponding MAX node inside `node`'s subtree
 * so an unverified late MAX tip never disqualifies a root move that already has verified lines.
 */
export function getVerifiedMaxSubtree(node, opponentId, minRequiredChecks = 1) {
  let bestScore = -Infinity;
  let bestLeaf = null;

  if (isMaxLeafVerified(node, opponentId, minRequiredChecks)) {
    bestScore = node.passChild ? node.passChild.minimaxScore : node.staticScore;
    bestLeaf = node;
  }

  for (const child of node.children) {
    const sub = getVerifiedMaxSubtree(child, opponentId, minRequiredChecks);
    if (sub.leaf && sub.score > bestScore) {
      bestScore = sub.score;
      bestLeaf = sub.leaf;
    }
  }

  return { score: bestScore, leaf: bestLeaf };
}

export function rebuildMinFrontier(rootMinNode) {
  const frontier = [];
  let maxOppDepth = 0;
  const stack = [rootMinNode];

  while (stack.length > 0) {
    const curr = stack.pop();
    if (curr.oppDepth > maxOppDepth) maxOppDepth = curr.oppDepth;
    if (!curr.exhausted && (curr.unexploredActions === null || curr.unexploredActions.length > 0)) {
      frontier.push(curr);
    }
    for (const child of curr.children) {
      stack.push(child);
    }
  }

  rootMinNode.minFrontier = frontier;
  rootMinNode.maxOppDepthReached = maxOppDepth;
}

export function recomputeMinSubtree(
  minNode,
  newDepth,
  parentStaticScore,
  rootMove,
  depthShift = 0,
  rolloutStateHash = null
) {
  minNode.depth = newDepth;
  minNode.rootMove = rootMove;

  const rolloutIdentityMismatch = Array.isArray(minNode.minRollouts) &&
    (
      !minNode.rolloutStateHash ||
      (rolloutStateHash && minNode.rolloutStateHash !== rolloutStateHash)
    );
  if (rolloutIdentityMismatch) {
    minNode.minRollouts = null;
    minNode.totalMinExpansions = 0;
    minNode.minimaxScore = parentStaticScore;
    minNode.exhausted = false;
    minNode.minFrontier = [minNode];
  }
  if (rolloutStateHash) minNode.rolloutStateHash = rolloutStateHash;

  if (minNode.oppDepth === 0) {
    minNode.staticScore = parentStaticScore;
  } else if (depthShift !== 0 && Math.abs(minNode.staticScore) < 80000) {
    minNode.staticScore += ACTION_COST_PER_STEP * depthShift;
  }

  if (depthShift !== 0 && Array.isArray(minNode.minRollouts)) {
    for (const rollout of minNode.minRollouts) {
      if (rollout.complete && Math.abs(rollout.score) < 80000) {
        rollout.score += ACTION_COST_PER_STEP * depthShift;
      }
      if (rollout.complete && rollout.postStateHash &&
        rollout.postStateHash !== rolloutStateHash) {
        rollout.complete = false;
        rollout.status = 'stale-state';
      }
    }
  }

  if (Array.isArray(minNode.minRollouts) && minNode.minRollouts.length === 2 &&
    minNode.minRollouts.every((rollout) => rollout.complete)) {
    minNode.minimaxScore = aggregateMinRolloutScore(parentStaticScore, minNode.minRollouts);
    return minNode.minimaxScore;
  }

  let worst = minNode.staticScore;
  for (const child of minNode.children) {
    const childScore = recomputeMinSubtree(child, newDepth, parentStaticScore, rootMove, depthShift);
    if (childScore < worst) worst = childScore;
  }

  minNode.minimaxScore = worst;
  return worst;
}

/**
 * Rebases a cached child subtree as the new depth-0 root for the next action in the same turn,
 * shifting step-cost offsets cleanly and rebuilding `visitedMaxHashes` (`Map<hash, minDepth>`)
 * and `maxFrontier`.
 */
export function rebaseSubtreeAsRoot(newRoot, safetyMaxPlies = 64) {
  const depthShift = newRoot.depth;
  newRoot.parent = null;
  newRoot.rootMove = null;
  newRoot.move = null;

  const visitedMaxHashes = new Map();
  const maxFrontier = [];
  let reusedNodes = 0;
  let reusedMinChecks = 0;
  let maxDepthReached = 1;
  let maxOppDepthReached = 0;

  const rebaseMaxRec = (node, topLevelRootMove) => {
    node.depth = Math.max(0, node.depth - depthShift);
    node.rootMove = topLevelRootMove;

    if (depthShift !== 0 && Math.abs(node.staticScore) < 80000) {
      node.staticScore += ACTION_COST_PER_STEP * depthShift;
    }

    const hash = node.stateHash || (node.state ? hashGameState(node.state) : null);
    node.stateHash = hash;
    if (hash && !node.nonDeterministic) {
      const prevDepth = visitedMaxHashes.get(hash);
      if (prevDepth === undefined || node.depth < prevDepth) {
        visitedMaxHashes.set(hash, node.depth);
      }
    }

    if (node.depth > 0) {
      reusedNodes++;
      if (node.depth > maxDepthReached) maxDepthReached = node.depth;
      if (
        node.depth < safetyMaxPlies &&
        !node.exhausted &&
        (node.unexploredActions === null || node.unexploredActions.length > 0)
      ) {
        maxFrontier.push(node);
      }
    }

    let best = node.staticScore;
    if (node.passChild) {
      const passScore = recomputeMinSubtree(
        node.passChild,
        node.depth,
        node.staticScore,
        topLevelRootMove,
        depthShift,
        hash
      );
      rebuildMinFrontier(node.passChild);
      reusedMinChecks += node.passChild.totalMinExpansions || 0;
      if (node.passChild.maxOppDepthReached > maxOppDepthReached) {
        maxOppDepthReached = node.passChild.maxOppDepthReached;
      }
      best = passScore;
    }

    for (const child of node.children) {
      const nextRootMove = node.depth === 0 ? child.move : topLevelRootMove;
      const childScore = rebaseMaxRec(child, nextRootMove);
      if (childScore > best) best = childScore;
    }

    node.minimaxScore = best;
    return best;
  };

  rebaseMaxRec(newRoot, null);

  return {
    visitedMaxHashes,
    maxFrontier,
    reusedNodes,
    reusedMinChecks,
    maxDepthReached,
    maxOppDepthReached
  };
}

export function isActionSameSignature(moveA, moveB) {
  if (!moveA?.action || !moveB?.action) return false;
  if (moveA.action.type !== moveB.action.type) return false;
  if (getActionEntityId(moveA.action) !== getActionEntityId(moveB.action)) return false;
  if ((moveA.action.abilityId || null) !== (moveB.action.abilityId || null)) return false;
  if ((moveA.targetId || null) !== (moveB.targetId || null)) return false;
  if ((moveA.targetLine || null) !== (moveB.targetLine || null)) return false;
  return true;
}

export function backpropagate(startNode) {
  let curr = startNode;
  while (curr) {
    if (curr.type === 'MAX') {
      let best = curr.passChild ? curr.passChild.minimaxScore : curr.staticScore;
      for (const child of curr.children) {
        if (child.minimaxScore > best) best = child.minimaxScore;
      }
      curr.minimaxScore = best;
    } else {
      if (Array.isArray(curr.minRollouts) && curr.minRollouts.length === 2 &&
        curr.minRollouts.every((rollout) => rollout.complete)) {
        curr.minimaxScore = aggregateMinRolloutScore(curr.staticScore, curr.minRollouts);
      } else {
        let worst = curr.staticScore;
        for (const child of curr.children) {
          if (child.minimaxScore < worst) worst = child.minimaxScore;
        }
        curr.minimaxScore = worst;
      }
    }
    curr = curr.parent;
  }
}

export function popRandomItem(arr) {
  const idx = Math.floor(Math.random() * arr.length);
  const item = arr[idx];
  arr[idx] = arr[arr.length - 1];
  arr.pop();
  return item;
}

function compactSwapRemove(arr, idx) {
  arr[idx] = arr[arr.length - 1];
  arr.pop();
}

export function pickBestMaxNode(maxFrontier, activeMaxDepth, expansionDecay = 0.25) {
  let minScore = Infinity;
  let maxScore = -Infinity;
  let hasDepthDeferred = false;

  for (let i = maxFrontier.length - 1; i >= 0; i--) {
    const node = maxFrontier[i];
    if (node.exhausted || (node.unexploredActions !== null && node.unexploredActions.length === 0)) {
      node.exhausted = true;
      compactSwapRemove(maxFrontier, i);
      continue;
    }
    if (node.depth >= activeMaxDepth) {
      hasDepthDeferred = true;
      continue;
    }
    if (node.minimaxScore < minScore) minScore = node.minimaxScore;
    if (node.minimaxScore > maxScore) maxScore = node.minimaxScore;
  }

  const span = Math.max(1, maxScore - minScore);
  const halfSat = 1 / Math.max(0.05, expansionDecay);
  let bestNode = null;
  let bestPriority = -Infinity;

  for (let i = 0; i < maxFrontier.length; i++) {
    const node = maxFrontier[i];
    if (node.depth >= activeMaxDepth) continue;
    const norm = (node.minimaxScore - minScore) / span;
    const expPenalty = node.expansions / (node.expansions + halfSat);
    const priority = norm - expPenalty - (node.depth * 0.08);
    if (priority > bestPriority) {
      bestPriority = priority;
      bestNode = node;
    }
  }

  return { node: bestNode, hasDepthDeferred };
}

/**
 * Walks down from a MAX node to the specific MAX leaf currently responsible
 * for its `minimaxScore`.
 */
export function findCurrentWinningMaxLeaf(startMaxNode) {
  let curr = startMaxNode;
  while (curr && curr.children.length > 0) {
    const passScore = curr.passChild ? curr.passChild.minimaxScore : curr.staticScore;
    let bestChild = null;
    let bestChildScore = -Infinity;

    for (const child of curr.children) {
      if (child.minimaxScore > bestChildScore) {
        bestChildScore = child.minimaxScore;
        bestChild = child;
      }
    }

    if (!bestChild || passScore >= bestChildScore) {
      return curr;
    }
    curr = bestChild;
  }
  return curr;
}

export function summarizeMaxSubtree(rootChildNode) {
  let bestStaticMax = rootChildNode.staticScore;
  let maxDescendants = 0;
  let minChecks = 0;

  const visit = (n) => {
    if (n !== rootChildNode) maxDescendants++;
    if (n.staticScore > bestStaticMax) bestStaticMax = n.staticScore;
    if (n.passChild) minChecks += n.passChild.totalMinExpansions;
    for (const c of n.children) visit(c);
  };

  visit(rootChildNode);
  return { bestStaticMax, maxDescendants, minChecks };
}

export function extractPrincipalVariation(startMaxNode, targetLeaf = null) {
  const maxSteps = [];
  let currMax = startMaxNode;

  if (targetLeaf && targetLeaf.depth >= startMaxNode.depth) {
    const chain = [];
    let walk = targetLeaf;
    while (walk && walk !== startMaxNode) {
      chain.push(walk);
      walk = walk.parent;
    }
    if (walk === startMaxNode) {
      if (startMaxNode.depth > 0 && startMaxNode.move) {
        maxSteps.push({
          state: startMaxNode.parent?.state || startMaxNode.state,
          move: startMaxNode.move
        });
      }
      for (let i = chain.length - 1; i >= 0; i--) {
        const stepNode = chain[i];
        if (stepNode.move) {
          maxSteps.push({
            state: stepNode.parent?.state || stepNode.state,
            move: stepNode.move
          });
        }
      }
      currMax = targetLeaf;
    }
  }

  if (maxSteps.length === 0 && currMax === startMaxNode) {
    if (startMaxNode.depth > 0 && startMaxNode.move) {
      maxSteps.push({
        state: startMaxNode.parent?.state || startMaxNode.state,
        move: startMaxNode.move
      });
    }

    while (currMax.children.length > 0) {
      const passScore = currMax.passChild ? currMax.passChild.minimaxScore : currMax.staticScore;
      let bestChild = null;
      let bestChildScore = -Infinity;

      for (const child of currMax.children) {
        if (child.minimaxScore > bestChildScore) {
          bestChildScore = child.minimaxScore;
          bestChild = child;
        }
      }

      if (!bestChild || passScore >= bestChildScore) break;
      maxSteps.push({ state: currMax.state, move: bestChild.move });
      currMax = bestChild;
    }
  }

  const minSteps = [];
  const rollouts = currMax.passChild?.minRollouts;
  if (Array.isArray(rollouts) && rollouts.length > 0) {
    const worstRollout = rollouts
      .filter((rollout) =>
        rollout.complete &&
        Array.isArray(rollout.steps) &&
        rollout.steps.length > 0 &&
        rollout.status !== 'stale-state'
      )
      .sort((a, b) => a.score - b.score)[0];
    if (worstRollout) minSteps.push(...worstRollout.steps);
  } else {
    let currMin = currMax.passChild;
    while (currMin && currMin.children.length > 0) {
      let worstChild = null;
      let worstScore = currMin.staticScore;

      for (const child of currMin.children) {
        if (child.minimaxScore < worstScore) {
          worstScore = child.minimaxScore;
          worstChild = child;
        }
      }

      if (!worstChild) break;
      minSteps.push({ state: currMin.state, move: worstChild.move });
      currMin = worstChild;
    }
  }

  return {
    maxSteps,
    minSteps,
    endMaxNode: currMax
  };
}