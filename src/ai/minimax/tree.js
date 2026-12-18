import { getActionEntityId } from '../base.js';
import { hashGameState } from './state_utils.js';
export { orderActionsForPop, orderMinActionsForPop } from './heuristics.js';

export const ACTION_COST_PER_STEP = 0.1;
export const OPPONENT_STEP_TIEBREAKER = 0.002;

// Step 3 prior propagation & parent-anchor shock verification parameters
export const ANCESTOR_MIN_PRIOR_WEIGHT = 0.85; // Kept for backwards-compatible imports
export const ANCESTOR_MIN_PRIOR_SLACK = 8.0;
export const SHOCK_DROP_THRESHOLD = 20.0;

// Culprit A: Bounded frontier normalization & capped depth tie-breaker
export const MAX_FRONTIER_EFFECTIVE_SPAN_FLOOR = 15.0;
export const MAX_FRONTIER_EFFECTIVE_SPAN_CAP = 120.0;
export const MAX_FRONTIER_DEPTH_PENALTY = 0.025;
export const MAX_FRONTIER_DEPTH_CAP = 6;
// Progressive penalty for 2+ consecutive non-improving MAX steps (leaves improving
// moves and 1-step setup/sacrifice plays at 0 penalty while curbing flat 2^k subsets).
export const MAX_FRONTIER_STAGNANT_PENALTY = 0.22;

function getNodeCommitmentPenalty(node) {
  const val = Number(node?._commitmentPenalty);
  return Number.isFinite(val) ? Math.max(0, val) : 0;
}

/**
 * Builds the canonical transposition table key used across `visitedMaxHashes`
 * in `MoveSimulator`, `MinimaxAI`, and `rebaseSubtreeAsRoot`.
 */
export function buildMaxTranspositionKey(state, stateHash = null, _unfair = false) {
  return stateHash || (state ? hashGameState(state) : null);
}

/**
 * Creates a MAX or MIN search tree node with unified rollout and frontier fields.
 */
export function createSearchNode({
  type,
  state,
  stateHash = null,
  staticScore = 0,
  parent = null,
  rootMove = null,
  move = null,
  depth = 0,
  oppDepth = 0,
  usedFreeActions = null,
  visitedMinHashes = null,
  nonDeterministic = false,
  sampleCount = 1
}) {
  return {
    type,
    state,
    stateHash,
    staticScore,
    minimaxScore: staticScore,
    _commitmentPenalty: 0,
    parent,
    children: [],
    passChild: null,
    rootMove,
    move,
    depth,
    oppDepth,
    usedFreeActions: usedFreeActions || new Set(),
    unexploredActions: null,
    expansions: 0,
    exhausted: false,
    nonDeterministic: Boolean(nonDeterministic),
    sampleCount: sampleCount || 1,
    deckChanged: false,
    lastBlockerParentSig: null,
    stagnantSteps: 0,
    visitedMinHashes,
    minFrontier: [],
    totalMinExpansions: 0,
    maxOppDepthReached: 0,
    minRollouts: null,
    rolloutStateHash: null,
    oppStateKey: null
  };
}

/**
 * Returns true when a `passChild` MIN node has completed both `FULL_FACE` and
 * `FULL_CONTROL` rollouts against the parent MAX node's current `rolloutStateHash`.
 */
export function isPassMinComplete(passMin) {
  if (!passMin || !Array.isArray(passMin.minRollouts) || passMin.minRollouts.length < 2) {
    return false;
  }
  const expectedHash = passMin.rolloutStateHash;
  let completeCount = 0;
  for (let i = 0; i < passMin.minRollouts.length; i++) {
    const rollout = passMin.minRollouts[i];
    if (!rollout || !rollout.complete || rollout.status === 'stale-state') {
      return false;
    }
    if (expectedHash && rollout.postStateHash && rollout.postStateHash !== expectedHash) {
      return false;
    }
    completeCount++;
  }
  return completeCount >= 2;
}

/**
 * Aggregates a MIN node's static handover score with any completed, non-stale
 * greedy MIN rollouts (`Math.min(staticScore, ...completedRolloutScores)`).
 */
export function aggregateMinRolloutScore(staticScore, minRollouts) {
  let worst = staticScore;
  if (!Array.isArray(minRollouts)) return worst;
  for (let i = 0; i < minRollouts.length; i++) {
    const rollout = minRollouts[i];
    if (!rollout || !rollout.complete || rollout.status === 'stale-state') continue;
    if (typeof rollout.score === 'number' && rollout.score < worst) {
      worst = rollout.score;
    }
  }
  return worst;
}

/**
 * Returns true when a MAX node needs no further MIN verification (no opponent,
 * terminal +/-99999 static/handover outcome, or both MIN rollouts completed).
 */
export function isMaxLeafVerified(maxNode, opponentId, minRequiredChecks = 1) {
  if (!maxNode) return false;
  if (!opponentId) return true;
  if (Math.abs(maxNode.staticScore) >= 90000) return true;
  const passMin = maxNode.passChild;
  if (!passMin) return false;
  if (Math.abs(passMin.staticScore) >= 90000) return true;
  if (isPassMinComplete(passMin)) return true;
  if (
    !Array.isArray(passMin.minRollouts) &&
    passMin.exhausted &&
    passMin.minFrontier?.length === 0 &&
    (passMin.totalMinExpansions >= minRequiredChecks || passMin.totalMinExpansions === 0)
  ) {
    return true;
  }
  return false;
}

/**
 * Returns the unclamped opponent-impact prior from a verified MAX node to apply
 * to its unverified descendants, or `null` if the node has not yet completed both
 * MIN rollouts. Preserves bounded positive handover deltas (e.g. expiring enemy
 * temporary buffs or ally end-of-turn triggers) so verified parents do not mask
 * unverified children.
 */
export function getNodeVerifiedMinPrior(maxNode) {
  const passMin = maxNode?.passChild;
  if (!isPassMinComplete(passMin)) return null;
  if (Math.abs(maxNode.staticScore) >= 80000) return 0;
  if (passMin.minimaxScore >= 80000) return 0;
  if (passMin.minimaxScore <= -80000) {
    // Terminal lethal on pass: apply a moderate non-cliff prior so unverified
    // sibling/child lines that might break lethal still surface for verification.
    return -45;
  }
  const rawDelta = passMin.minimaxScore - maxNode.staticScore;
  if (rawDelta >= 0) {
    return Math.min(120, rawDelta);
  }
  return Math.min(0, rawDelta + ANCESTOR_MIN_PRIOR_SLACK);
}

/**
 * Walks up the search tree to find the nearest MIN-verified MAX ancestor's
 * opponent-impact prior (`0` if no ancestor is verified yet).
 */
export function getNearestVerifiedAncestorPrior(maxNode) {
  let curr = maxNode?.parent || null;
  while (curr) {
    if (curr.type === 'MAX') {
      const prior = getNodeVerifiedMinPrior(curr);
      if (prior !== null) return prior;
    }
    curr = curr.parent;
  }
  return 0;
}

/**
 * Evaluates a MAX node's score if MAX stops acting at `maxNode` and passes:
 * - Returns the exact verified post-MIN score when `maxNode.passChild` is complete.
 * - Otherwise applies `inheritedPrior` (`Delta_MIN + slack` from the nearest verified
 *   ancestor) bounded by any partially completed rollout on `maxNode.passChild`,
 *   preventing unverified suffix nodes from masking verified parents in `backpropagate`.
 */
export function getMaxNodeStopScore(maxNode, inheritedPrior = undefined) {
  if (!maxNode) return -Infinity;
  if (maxNode.staticScore >= 90000) return maxNode.staticScore;
  const passMin = maxNode.passChild;
  if (passMin && passMin.staticScore >= 90000) return passMin.staticScore;
  if (isPassMinComplete(passMin)) {
    return passMin.minimaxScore;
  }
  const prior = inheritedPrior !== undefined
    ? inheritedPrior
    : getNearestVerifiedAncestorPrior(maxNode);
  const priorScore = Math.abs(maxNode.staticScore) >= 80000
    ? maxNode.staticScore
    : (maxNode.staticScore + prior);
  return passMin ? Math.min(passMin.minimaxScore, priorScore) : priorScore;
}

/**
 * Bottom-up refreshes `minimaxScore` across `rootMaxNode` and its unverified
 * descendants whenever `rootMaxNode` completes MIN verification or refines Ply-1
 * static scores. Short-circuits at already-verified descendant subtrees because
 * they already define their own `Delta_MIN` prior for their children.
 */
export function recomputeMaxSubtreeScores(rootMaxNode, inheritedPrior = undefined) {
  if (!rootMaxNode || rootMaxNode.type !== 'MAX') return -Infinity;
  const startPrior = inheritedPrior !== undefined
    ? inheritedPrior
    : getNearestVerifiedAncestorPrior(rootMaxNode);

  const visit = (node, activePrior, isEntry) => {
    if (!isEntry && isPassMinComplete(node.passChild)) {
      return node.minimaxScore;
    }

    const ownPrior = getNodeVerifiedMinPrior(node);
    const nextPrior = ownPrior !== null ? ownPrior : activePrior;
    let best = getMaxNodeStopScore(node, activePrior);

    for (let i = 0; i < node.children.length; i++) {
      const childScore = visit(node.children[i], nextPrior, false);
      if (childScore > best) best = childScore;
    }

    node.minimaxScore = best;
    return best;
  };

  return visit(rootMaxNode, startPrior, true);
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
  rolloutStateHash = null,
  commitmentShift = 0
) {
  minNode.depth = newDepth;
  minNode.rootMove = rootMove;

  // Shift `minNode.staticScore` by the rebased MAX step-cost and commitment offsets
  // without overwriting `oppDepth === 0`'s evaluated post-handover `oppState` score
  // (or terminal +/-99999 handover outcomes) with `parentStaticScore`.
  const totalScoreShift = (ACTION_COST_PER_STEP * depthShift) + (Number(commitmentShift) || 0);
  if (totalScoreShift !== 0 && Math.abs(minNode.staticScore) < 80000) {
    minNode.staticScore += totalScoreShift;
  }

  const rolloutIdentityMismatch = Array.isArray(minNode.minRollouts) &&
    (
      !minNode.rolloutStateHash ||
      (rolloutStateHash && minNode.rolloutStateHash !== rolloutStateHash)
    );
  if (rolloutIdentityMismatch) {
    minNode.minRollouts = null;
    minNode.totalMinExpansions = 0;
    minNode.minimaxScore = minNode.staticScore;
    minNode.exhausted = false;
    minNode.minFrontier = [minNode];
  }
  if (rolloutStateHash) minNode.rolloutStateHash = rolloutStateHash;

  if (totalScoreShift !== 0 && Array.isArray(minNode.minRollouts)) {
    for (const rollout of minNode.minRollouts) {
      if (rollout.complete && Math.abs(rollout.score) < 80000) {
        rollout.score += totalScoreShift;
      }
      if (rollout.complete && rollout.postStateHash &&
        rollout.postStateHash !== rolloutStateHash) {
        rollout.complete = false;
        rollout.status = 'stale-state';
      }
    }
  }

  if (Array.isArray(minNode.minRollouts) && minNode.minRollouts.length > 0) {
    minNode.minimaxScore = aggregateMinRolloutScore(minNode.staticScore, minNode.minRollouts);
    if (isPassMinComplete(minNode)) {
      return minNode.minimaxScore;
    }
  }

  let worst = Array.isArray(minNode.minRollouts) && minNode.minRollouts.length > 0
    ? minNode.minimaxScore
    : minNode.staticScore;
  for (const child of minNode.children) {
    const childScore = recomputeMinSubtree(
      child,
      newDepth,
      parentStaticScore,
      rootMove,
      depthShift,
      null,
      commitmentShift
    );
    if (childScore < worst) worst = childScore;
  }

  minNode.minimaxScore = worst;
  return worst;
}

/**
 * Rebases a cached child subtree as the new depth-0 root for the next action in the same turn,
 * shifting step-cost and commitment offsets cleanly, propagating verified ancestor priors to
 * unverified nodes, and rebuilding `visitedMaxHashes` (`Map<hash, minDepth>`) and `maxFrontier`.
 *
 * When `allowSingleSampleTranspositions` is true (e.g. `UNFAIR` mode where deck order and
 * PRNG trajectories are single-sample deterministic), single-sample nodes still populate
 * `visitedMaxHashes` even after deck draws (`Whee`, `Dividends`, `Disenchanted Offering`).
 */
export function rebaseSubtreeAsRoot(
  newRoot,
  safetyMaxPlies = 64,
  allowSingleSampleTranspositions = false
) {
  const depthShift = newRoot.depth;
  const rootCommitmentShift = getNodeCommitmentPenalty(newRoot);
  newRoot.parent = null;
  newRoot.rootMove = null;
  newRoot.move = null;
  newRoot.lastBlockerParentSig = null;
  newRoot.stagnantSteps = 0;

  const visitedMaxHashes = new Map();
  const maxFrontier = [];
  let reusedNodes = 0;
  let reusedMinChecks = 0;
  let maxDepthReached = 1;
  let maxOppDepthReached = 0;

  const rebaseMaxRec = (node, topLevelRootMove, inheritedPrior) => {
    node.depth = Math.max(0, node.depth - depthShift);
    node.rootMove = topLevelRootMove;

    const prevCommitment = getNodeCommitmentPenalty(node);
    const nextCommitment = Math.max(0, prevCommitment - rootCommitmentShift);
    node._commitmentPenalty = nextCommitment;
    const scoreShift = (ACTION_COST_PER_STEP * depthShift) + (prevCommitment - nextCommitment);

    if (scoreShift !== 0 && Math.abs(node.staticScore) < 80000) {
      node.staticScore += scoreShift;
    }

    if (node.depth === 0 || !node.parent) {
      node.stagnantSteps = 0;
    } else {
      node.stagnantSteps = node.staticScore > (node.parent.staticScore + 0.05)
        ? 0
        : ((node.parent.stagnantSteps || 0) + 1);
    }

    const hash = node.stateHash || (node.state ? hashGameState(node.state) : null);
    node.stateHash = hash;
    const canTrackTransposition =
      !node.nonDeterministic ||
      (allowSingleSampleTranspositions && (node.sampleCount || 1) <= 1);
    if (hash && canTrackTransposition) {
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

    if (
      node.passChild &&
      node.passChild.rolloutStateHash &&
      hash &&
      node.passChild.rolloutStateHash !== hash
    ) {
      // Parent MAX board state changed; discard stale passChild so oppState is regenerated cleanly.
      node.passChild = null;
    }

    if (node.passChild) {
      recomputeMinSubtree(
        node.passChild,
        node.depth,
        node.staticScore,
        topLevelRootMove,
        depthShift,
        hash,
        rootCommitmentShift
      );
      rebuildMinFrontier(node.passChild);
      reusedMinChecks += node.passChild.totalMinExpansions || 0;
      if (node.passChild.maxOppDepthReached > maxOppDepthReached) {
        maxOppDepthReached = node.passChild.maxOppDepthReached;
      }
    }

    const ownPrior = getNodeVerifiedMinPrior(node);
    const nextPrior = ownPrior !== null ? ownPrior : inheritedPrior;
    let best = getMaxNodeStopScore(node, inheritedPrior);

    for (const child of node.children) {
      const nextRootMove = node.depth === 0 ? child.move : topLevelRootMove;
      const childScore = rebaseMaxRec(child, nextRootMove, nextPrior);
      if (childScore > best) best = childScore;
    }

    node.minimaxScore = best;
    return best;
  };

  rebaseMaxRec(newRoot, null, 0);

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
      let best = getMaxNodeStopScore(curr);
      for (const child of curr.children) {
        if (child.minimaxScore > best) best = child.minimaxScore;
      }
      curr.minimaxScore = best;
    } else {
      if (Array.isArray(curr.minRollouts) && curr.minRollouts.length > 0) {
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

/**
 * Selects the highest-priority expandable MAX node from `maxFrontier`.
 *
 * - Anchors score normalization to `maxScore` using a bounded effective span
 *   (`[15, 120]`) so extreme negative blunder leaves (e.g. `-350` self-sacrifices)
 *   never flatten score discrimination among real top contenders.
 * - Uses a capped depth tie-breaker (`0.025 * min(depth, 6)`, max `0.15`) since
 *   `ACTION_COST_PER_STEP` is already priced into `staticScore`/`minimaxScore`,
 *   preventing MAX from abandoning deep PV continuations (`d5–d10`) to lawnmower
 *   bottom-ranked moves on shallow `d1–d3` nodes.
 */
export function pickBestMaxNode(maxFrontier, activeMaxDepth, expansionDecay = 0.25) {
  let minScore = Infinity;
  let maxScore = -Infinity;
  let minStatic = Infinity;
  let maxStatic = -Infinity;
  let nonTerminalCount = 0;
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
    if (node.staticScore < minStatic) minStatic = node.staticScore;
    if (node.staticScore > maxStatic) maxStatic = node.staticScore;
    // Exclude terminal +/-99999 outliers from span calculation.
    if (node.minimaxScore > -80000 && node.minimaxScore < 80000) {
      nonTerminalCount++;
      if (node.minimaxScore < minScore) minScore = node.minimaxScore;
      if (node.minimaxScore > maxScore) maxScore = node.minimaxScore;
    }
  }

  const useStaticFallback = nonTerminalCount === 0;
  const rawSpan = useStaticFallback ? (maxStatic - minStatic) : (maxScore - minScore);
  const effectiveSpan = Math.max(
    MAX_FRONTIER_EFFECTIVE_SPAN_FLOOR,
    Math.min(Number.isFinite(rawSpan) && rawSpan > 0 ? rawSpan : MAX_FRONTIER_EFFECTIVE_SPAN_FLOOR, MAX_FRONTIER_EFFECTIVE_SPAN_CAP)
  );
  const halfSat = 1 / Math.max(0.05, expansionDecay);
  let bestNode = null;
  let bestPriority = -Infinity;

  for (let i = 0; i < maxFrontier.length; i++) {
    const node = maxFrontier[i];
    if (node.depth >= activeMaxDepth) continue;

    let norm;
    if (useStaticFallback) {
      const deficit = (maxStatic - node.staticScore) / effectiveSpan;
      norm = Math.max(-1.5, Math.min(1.25, 1 - deficit));
    } else if (node.minimaxScore <= -80000) {
      norm = -1.5;
    } else {
      const deficit = (maxScore - node.minimaxScore) / effectiveSpan;
      norm = Math.max(-1.25, Math.min(1.25, 1 - deficit));
    }

    const expPenalty = node.expansions / (node.expansions + halfSat);
    const depthPenalty = Math.min(node.depth, MAX_FRONTIER_DEPTH_CAP) * MAX_FRONTIER_DEPTH_PENALTY;
    const stagnantSteps = node.stagnantSteps || 0;
    const stagnantPenalty = stagnantSteps > 1
      ? Math.min(1.5, (stagnantSteps - 1) * MAX_FRONTIER_STAGNANT_PENALTY)
      : 0;
    const priority = norm - expPenalty - depthPenalty - stagnantPenalty;

    if (priority > bestPriority) {
      bestPriority = priority;
      bestNode = node;
    }
  }

  return { node: bestNode, hasDepthDeferred };
}

/**
 * Walks down from a MAX node to the specific MAX leaf currently responsible
 * for its `minimaxScore` (accounting for verified pass scores and ancestor priors).
 */
export function findCurrentWinningMaxLeaf(startMaxNode) {
  let curr = startMaxNode;
  while (curr && curr.children.length > 0) {
    const passScore = getMaxNodeStopScore(curr);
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

/**
 * Picks the next MAX node to MIN-verify when `winningLeaf` is unverified.
 * If an unverified ancestor along `winningLeaf`'s path already has a verified
 * child that suffered a large unexpected drop (`< inheritedPrior - SHOCK_DROP_THRESHOLD`),
 * verifies the shallowest such ancestor directly so self-destructive subtrees
 * quench in O(depth) rollouts without risking heuristic false-pruning.
 */
export function selectMinVerificationTarget(winningLeaf, opponentId, minRequiredChecks = 1) {
  if (!winningLeaf) return null;

  let target = winningLeaf;
  let curr = winningLeaf.parent;

  while (curr && curr.type === 'MAX' && curr.depth > 0) {
    if (isMaxLeafVerified(curr, opponentId, minRequiredChecks)) {
      break;
    }
    const inheritedPrior = getNearestVerifiedAncestorPrior(curr);
    const hasShockedVerifiedChild = curr.children.some((child) => {
      const childPrior = getNodeVerifiedMinPrior(child);
      return childPrior !== null && childPrior < (inheritedPrior - SHOCK_DROP_THRESHOLD);
    });
    if (hasShockedVerifiedChild) {
      target = curr;
    }
    curr = curr.parent;
  }

  return target;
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
      const passScore = getMaxNodeStopScore(currMax);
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