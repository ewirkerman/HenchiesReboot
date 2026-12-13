import { canPlayCard } from '../../engine/flow.js';
import {
  LINES,
  getOwnerId,
  hasEngineFlag,
  resolveTargetById
} from '../../engine/index.js';
import { getActionEntityId, isEntityInHand } from '../base.js';
import { formatSigned, getUnitReadiness, hashGameState } from './state_utils.js';
import { countNonPlayAbilities, evaluateStateWithProfile } from './heuristics.js';
import {
  findCurrentWinningMaxLeaf,
  summarizeMaxSubtree,
  extractPrincipalVariation
} from './tree.js';

const DETAIL_DISPLAY_NAMES = {
  hpDiff: 'Avatar Health',
  handAdvantage: 'Hand Advantage',
  boardAdvantage: 'Board Presence',
  equatorAdvantage: 'Equator Control',
  threatAndDefense: 'Threat/Bodyguard',
  resourceAdvantage: 'Resources'
};

const NON_SCALAR_DETAIL_KEYS = new Set([
  'unitScores',
  'unitLabels',
  'unitBreakdown'
]);

const UNIT_STAT_KEYS = [
  'Offense',
  'Retaliation',
  'Abilities',
  'Health',
  'Armor',
  'Readiness',
  'Position',
  'AliveBonus'
];

/**
 * Formats a human-readable summary of a candidate move option against `simState`.
 */
export function formatMoveDescription(simState, option, resolvedEntity = null) {
  const { action, targetId, targetLine } = option;
  let actionName = action.abilityName || action.name || action.abilityId || action.type;
  const entity = resolvedEntity || (simState ? resolveTargetById(simState, getActionEntityId(action)) : null);

  if (entity) {
    if (action.type === 'PLAY_CARD' || action.actionType === 'PLAY') {
      actionName = `Play ${entity.name}`;
      const matchedAbility = entity.abilities?.find(
        (ab) => ab.abilityId === action.abilityId && ab.name && action.abilityId !== 'native_play'
      );
      if (matchedAbility) {
        actionName += ` (${matchedAbility.name})`;
      }
    } else if (action.actionType === 'ATTACK' || action.abilityId === 'native_attack') {
      actionName = `Attack with ${entity.name}`;
    } else if (action.abilityId) {
      const matchedAbility = entity.abilities?.find((ab) => ab.abilityId === action.abilityId);
      const abName = matchedAbility?.name || action.abilityId;
      actionName = `${entity.name} uses ${abName}`;
    }
  }

  if (targetId) {
    const targetEntity = simState ? resolveTargetById(simState, targetId) : null;
    actionName += targetEntity ? ` on -> [${targetEntity.name}]` : ` on -> [Target ID: ${targetId}]`;
  } else if (targetLine) {
    actionName += ` (Placed in ${targetLine} line)`;
  }

  return actionName;
}

function formatStepSequence(steps, emptyFallback = 'PASS', fallbackState = null) {
  if (!steps || steps.length === 0) return emptyFallback;
  return steps
    .map((step) => step.label || formatMoveDescription(step.state || fallbackState, step.move))
    .join(' -> ');
}

/**
 * Formats the opponent's paired greedy MIN rollouts (`FULL_FACE` and `FULL_CONTROL`)
 * and worst-case score impact at the end of a MAX line.
 */
export function formatExpectedMinReply(endMaxNode) {
  const leafPass = endMaxNode?.passChild;
  if (!leafPass) return '(not MIN-tested)';

  const rollouts = leafPass.minRollouts;
  if (Array.isArray(rollouts) && rollouts.length > 0) {
    const completeRollouts = rollouts.filter((rollout) => rollout.complete);
    if (completeRollouts.length !== 2) {
      return `(MIN rollouts incomplete: ${completeRollouts.length}/2 completed)`;
    }

    const faceRollout = rollouts.find((rollout) => rollout.type === 'FULL_FACE');
    const controlRollout = rollouts.find((rollout) => rollout.type === 'FULL_CONTROL');
    const impact = leafPass.minimaxScore - endMaxNode.staticScore;
    const expectedPostStateHash = leafPass.rolloutStateHash ||
      endMaxNode.stateHash ||
      (endMaxNode.state ? hashGameState(endMaxNode.state) : null);
    const faceHasSteps = Array.isArray(faceRollout?.steps) &&
      faceRollout.steps.length > 0 &&
      (!faceRollout.postStateHash ||
        faceRollout.postStateHash === expectedPostStateHash);
    const controlHasSteps = Array.isArray(controlRollout?.steps) &&
      controlRollout.steps.length > 0 &&
      (!controlRollout.postStateHash ||
        controlRollout.postStateHash === expectedPostStateHash);

    if (!faceHasSteps && !controlHasSteps) {
      return 'Full Face: (PASS / no profitable reply); ' +
        'Full Control: (PASS / no profitable reply); ' +
        `(impact: ${formatSigned(impact)}; no MIN reply)`;
    }

    const faceLine = faceHasSteps
      ? formatStepSequence(faceRollout.steps, 'PASS', leafPass.state)
      : '(PASS / no profitable reply)';
    const controlLine = controlRollout?.status === 'skipped-face-lethal'
      ? '(skipped: face lethal)'
      : (controlHasSteps
        ? formatStepSequence(controlRollout.steps, 'PASS', leafPass.state)
        : '(PASS / no profitable reply)');
    const nonEmptyRollouts = [faceRollout, controlRollout].filter((rollout) =>
      rollout &&
      Array.isArray(rollout.steps) &&
      rollout.steps.length > 0 &&
      (!rollout.postStateHash ||
        rollout.postStateHash === expectedPostStateHash)
    );
    const worstRollout = nonEmptyRollouts
      .slice()
      .sort((a, b) => a.score - b.score)[0];
    const worstLine = worstRollout?.steps?.length
      ? formatStepSequence(worstRollout.steps, 'PASS', leafPass.state)
      : '(PASS / no profitable reply)';
    const signedImpact = formatSigned(impact);

    return `Full Face: ${faceLine}; Full Control: ${controlLine}; ` +
      `worst: ${worstRollout.type === 'FULL_FACE' ? 'Full Face' : 'Full Control'} ` +
      `${worstLine} (impact: ${signedImpact})`;
  }

  return leafPass.minFrontier?.length === 0 && leafPass.totalMinExpansions === 0
    ? '(opponent has no legal board actions)'
    : '(MIN rollouts incomplete)';
}

function formatLeafMinStatus(maxNode, totalSubtreeMinChecks, minVerificationChecks = 1) {
  const leaf = maxNode.depth === 0 ? maxNode : findCurrentWinningMaxLeaf(maxNode);
  const passMin = leaf.passChild;
  if (!passMin) {
    return totalSubtreeMinChecks > 0 ? `${totalSubtreeMinChecks} [leaf-unverified]` : 'unverified';
  }
  if (Array.isArray(passMin.minRollouts)) {
    const completeCount = passMin.minRollouts.filter((rollout) => rollout.complete).length;
    const statusByType = (type) => {
      const rollout = passMin.minRollouts.find((entry) => entry.type === type);
      if (!rollout) return 'pending';
      return rollout.complete ? rollout.status : `incomplete:${rollout.status}`;
    };
    return `${completeCount}/2 rollouts [Face:${statusByType('FULL_FACE')}, Control:${statusByType('FULL_CONTROL')}]`;
  }
  const minFullyExhausted = passMin.minFrontier.length === 0;
  if (minFullyExhausted && passMin.totalMinExpansions === 0) {
    return totalSubtreeMinChecks > 0 ? `${totalSubtreeMinChecks} [leaf-opp-empty]` : '0 [opp-empty]';
  }
  if (minFullyExhausted) {
    return `${totalSubtreeMinChecks} [exhausted]`;
  }
  if (passMin.totalMinExpansions < minVerificationChecks) {
    return `${totalSubtreeMinChecks} [leader:${passMin.totalMinExpansions}<${minVerificationChecks}]`;
  }
  return `${totalSubtreeMinChecks}`;
}

function logScalarDeltas(nextDetails, baseDetails, prefix) {
  const safeNext = nextDetails || {};
  const safeBase = baseDetails || {};
  let hasDeltas = false;
  for (const key in safeNext) {
    if (NON_SCALAR_DETAIL_KEYS.has(key)) continue;
    const diff = (Number(safeNext[key]) || 0) - (Number(safeBase[key]) || 0);
    if (Math.abs(diff) > 0.01) {
      hasDeltas = true;
      const name = DETAIL_DISPLAY_NAMES[key] || key;
      console.log(`[MinimaxAI] ${prefix}${name}: ${formatSigned(diff)}`);
    }
  }
  return hasDeltas;
}

function logUnitBreakdown(nextDetails, baseDetails, headerLine, itemPrefix) {
  const nextUnits = nextDetails?.unitScores || {};
  const baseUnits = baseDetails?.unitScores || {};
  const nextLabels = nextDetails?.unitLabels || {};
  const baseLabels = baseDetails?.unitLabels || {};
  const nextBreakdowns = nextDetails?.unitBreakdown || {};
  const baseBreakdowns = baseDetails?.unitBreakdown || {};
  const allUnitKeys = new Set([
    ...Object.keys(nextUnits),
    ...Object.keys(baseUnits)
  ]);

  let hasUnitDiff = false;
  for (const uKey of allUnitKeys) {
    const unitDiff = (Number(nextUnits[uKey]) || 0) - (Number(baseUnits[uKey]) || 0);
    if (Math.abs(unitDiff) <= 0.01) continue;

    if (!hasUnitDiff) {
      console.log(`[MinimaxAI] ${headerLine}`);
      hasUnitDiff = true;
    }

    const nLabel = String(nextLabels[uKey] || '');
    const bLabel = String(baseLabels[uKey] || '');
    let displayLabel = nLabel;

    if (nLabel && bLabel && nLabel !== bLabel) {
      const match = nLabel.match(/\((.*)\)/);
      const newStats = match?.[1] || '';
      displayLabel = `${bLabel} => (${newStats})`;
    } else if (!nLabel) {
      displayLabel = `${bLabel} [DIED/REMOVED]`;
    } else if (!bLabel) {
      displayLabel = `${nLabel} [PLAYED/CREATED]`;
    }

    const nBreak = nextBreakdowns[uKey];
    const bBreak = baseBreakdowns[uKey];
    const breakdownParts = [];

    if (nBreak || bBreak) {
      const safeN = nBreak || {};
      const safeB = bBreak || {};
      for (const stat of UNIT_STAT_KEYS) {
        const statDiff = (Number(safeN[stat]) || 0) - (Number(safeB[stat]) || 0);
        if (Math.abs(statDiff) > 0.01) {
          breakdownParts.push(`${stat}: ${formatSigned(statDiff)}`);
        }
      }
    }

    const explanationStr = breakdownParts.length > 0 ? ` (${breakdownParts.join(', ')})` : '';
    console.log(`[MinimaxAI] ${itemPrefix}${displayLabel}: ${formatSigned(unitDiff)}${explanationStr}`);
  }

  return hasUnitDiff;
}

/**
 * Resolves the state representing the end outcome of a MAX line:
 * uses the worst completed MIN rollout's `endState` only when both rollouts
 * are complete (matching `isMaxLeafVerified`), breaking score ties in favor
 * of rollouts that captured a concrete `endState` (e.g. `FULL_FACE` when
 * `FULL_CONTROL` was `skipped-face-lethal`).
 */
function getLineOutcome(maxNode) {
  const rollouts = maxNode?.passChild?.minRollouts;
  if (
    Array.isArray(rollouts) &&
    rollouts.length === 2 &&
    rollouts.every((r) => r.complete && r.status !== 'stale-state')
  ) {
    const worst = rollouts
      .slice()
      .sort(
        (a, b) =>
          (a.score - b.score) ||
          (Number(Boolean(b.endState)) - Number(Boolean(a.endState)))
      )[0];
    if (worst?.endState) {
      return { state: worst.endState, label: 'post-MIN', verified: true };
    }
  }
  return { state: maxNode.state, label: 'MAX-only', verified: false };
}

/**
 * Logs the top N untaken MAX lines in the search tree and compares each
 * against the taken line with itemized heuristic and board-unit deltas.
 * Prioritizes fully MIN-verified lines and keeps comparisons apples-to-apples
 * (post-MIN vs post-MIN, or MAX-only vs MAX-only).
 */
function logUntakenMaxLinesComparison({
  rootNode,
  takenLeaf,
  playerId,
  profile,
  topN = 5
}) {
  if (!rootNode || !takenLeaf || !playerId || !profile) return;

  const takenOutcome = getLineOutcome(takenLeaf);
  const takenScore = takenOutcome.verified
    ? takenLeaf.passChild.minimaxScore
    : takenLeaf.staticScore;
  const takenPostDetails = takenOutcome.verified
    ? evaluateStateWithProfile(takenOutcome.state, playerId, profile, true).details
    : null;
  const takenMaxDetails = evaluateStateWithProfile(
    takenLeaf.state,
    playerId,
    profile,
    true
  ).details;

  const allNodes = [];
  const stack = [rootNode];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node !== takenLeaf) {
      const outcome = getLineOutcome(node);
      const leafMinimax = outcome.verified
        ? node.passChild.minimaxScore
        : node.staticScore;
      allNodes.push({ node, outcome, leafMinimax });
    }
    for (const child of node.children || []) {
      stack.push(child);
    }
  }

  allNodes.sort(
    (a, b) =>
      (Number(b.outcome.verified) - Number(a.outcome.verified)) ||
      (b.leafMinimax - a.leafMinimax) ||
      (b.node.staticScore - a.node.staticScore)
  );

  const topUntaken = allNodes.slice(0, topN);
  if (topUntaken.length === 0) return;

  const takenPv = extractPrincipalVariation(rootNode, takenLeaf);
  const takenLineStr = formatStepSequence(takenPv.maxSteps);
  console.log(
    `[MinimaxAI] Top ${topUntaken.length} Untaken MAX Lines vs Taken ` +
    `(${takenLineStr} | Minimax: ${takenScore.toFixed(2)}, ${takenOutcome.label}):`
  );

  topUntaken.forEach(({ node, outcome, leafMinimax }, idx) => {
    const pv = extractPrincipalVariation(rootNode, node);
    const lineStr = formatStepSequence(pv.maxSteps);
    const comparePostMin = outcome.verified && takenOutcome.verified;
    const baseScore = comparePostMin ? takenScore : takenLeaf.staticScore;
    const baseDetails = comparePostMin ? takenPostDetails : takenMaxDetails;
    const scoreDiff = leafMinimax - baseScore;
    const compareLabel = comparePostMin ? 'post-MIN' : 'MAX-only vs Taken MAX';

    console.log(
      `[MinimaxAI]   ${idx + 1}. ${lineStr} | MAX: ${node.staticScore.toFixed(2)} | ` +
      `Minimax: ${leafMinimax.toFixed(2)} (${formatSigned(scoreDiff)} vs Taken, ${compareLabel})`
    );

    if (outcome.verified && pv.minSteps.length > 0) {
      console.log(`[MinimaxAI]      Worst MIN Reply: ${formatStepSequence(pv.minSteps, 'PASS', node.passChild?.state)}`);
    }

    const untakenDetails = evaluateStateWithProfile(
      outcome.state,
      playerId,
      profile,
      true
    ).details;

    const hasDeltas = logScalarDeltas(untakenDetails, baseDetails, '      * ');
    const hasUnitDiff = logUnitBreakdown(
      untakenDetails,
      baseDetails,
      '      * BOARD UNIT BREAKDOWN (Untaken - Taken):',
      '        - '
    );
    if (!hasDeltas && !hasUnitDiff) {
      console.log(
        `[MinimaxAI]      * (Identical board evaluation to taken line; difference is step/rollout penalty)`
      );
    }
  });
}

/**
 * Logs search timing, MAX/MIN expansion counts, MAX & MIN cache hits,
 * RNG diagnostics, top root candidates, and principal variation details.
 */
export function logSearchTelemetry({
  simState,
  rootNode,
  bestChild,
  bestChosenLeaf = null,
  playerId = null,
  profile = null,
  stats,
  ply1Ms,
  elapsedMs,
  currentScore,
  passBaselineScore,
  passVerified,
  minVerificationChecks = 1
}) {
  try {
    console.log(
      `[MinimaxAI] Timing${stats.isPondering ? ' [PONDER, BUDGETED]' : ''}: ${elapsedMs.toFixed(1)}ms total ` +
      `(Ply1: ${ply1Ms.toFixed(0)}ms | MAX: ${stats.maxMs.toFixed(0)}ms [${stats.maxStopReason}] | ` +
      `MIN: ${stats.minMs.toFixed(0)}ms [${stats.minStopReason}] | Rounds: ${stats.pingPongRounds})`
    );
    console.log(
      `[MinimaxAI] Nodes: MAX +${stats.maxExpanded} (depth ${stats.maxDepthReached}) | ` +
      `MIN +${stats.minExpanded} (oppDepth ${stats.maxOppDepthReached}) | ` +
      `Cache hits: ${stats.cacheHits} (MIN: ${stats.minCacheHits || 0}) | TreeReuse: ${stats.reuseStatus}` +
      (stats.blockerChainPruned > 0 ? ` | BlockerOrderPruned: ${stats.blockerChainPruned}` : '') +
      (stats.rngSamplesRun > 0 ? ` | RNG samples: ${stats.rngSamplesRun}` : '') +
      (stats.deterministicFlagCount > 0 ? ` | UndoFlags (no-rng): ${stats.deterministicFlagCount}` : '')
    );
    console.log(
      `[MinimaxAI] MIN Rollouts: ${stats.minRolloutsCompleted} completed ` +
      `(Full Face: ${stats.fullFaceRollouts}, Full Control: ${stats.fullControlRollouts}; ` +
      `${stats.minRolloutActionsSelected} greedy actions simulated)`
    );

    if (stats.rngSources?.size > 0) {
      const topRng = [...stats.rngSources.entries()]
        .sort((a, b) => b[1].samples - a[1].samples)
        .slice(0, 4)
        .map(([k, v]) => `${k} x${v.hits} (${v.samples} samples)`)
        .join(' ; ');
      console.log(`[MinimaxAI] RNG Sources: ${topRng}`);
    }

    if (stats.deterministicUndoableFlags?.size > 0) {
      const topFlags = [...stats.deterministicUndoableFlags.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([k, count]) => `${k} x${count}`)
        .join(' ; ');
      console.log(`[MinimaxAI] Non-Undoable (deterministic, 0 extra samples): ${topFlags}`);
    }

    const bestWinningScore = bestChild ? bestChild.minimaxScore : passBaselineScore;

    const candidates = rootNode.children.map((child) => {
      const sub = summarizeMaxSubtree(child);
      return {
        label: formatMoveDescription(simState, child.rootMove),
        ply1: child.staticScore,
        bestMax: sub.bestStaticMax,
        minimax: child.minimaxScore,
        maxNodes: sub.maxDescendants,
        minStatus: formatLeafMinStatus(child, sub.minChecks, minVerificationChecks)
      };
    });

    const passChecks = rootNode.passChild ? rootNode.passChild.totalMinExpansions : 0;
    const passTag = passVerified
      ? ''
      : (passBaselineScore <= bestWinningScore ? ' [pruned]' : ' [unverified]');

    candidates.push({
      label: `PASS (Baseline)${passTag}`,
      ply1: currentScore,
      bestMax: currentScore,
      minimax: passBaselineScore,
      maxNodes: 0,
      minStatus: formatLeafMinStatus(rootNode, passChecks, minVerificationChecks)
    });

    candidates.sort((a, b) => b.minimax - a.minimax);
    const topCandidates = candidates.slice(0, 5);

    console.log(`[MinimaxAI] Top Root Candidates:`);
    topCandidates.forEach((c, idx) => {
      console.log(
        `[MinimaxAI]   ${idx + 1}. ${c.label} | ` +
        `1-Ply: ${c.ply1.toFixed(1)} | MAX: ${c.bestMax.toFixed(1)} | ` +
        `Minimax: ${c.minimax.toFixed(1)} | (MAX: +${c.maxNodes}, MIN: ${c.minStatus})`
      );
    });

    const pvStart = bestChild || rootNode;
    const pv = extractPrincipalVariation(pvStart, bestChild ? bestChosenLeaf : rootNode);
    const plannedMax = bestChild ? formatStepSequence(pv.maxSteps) : 'PASS';
    const takenLeaf = bestChild ? pv.endMaxNode : rootNode;
    const expectedMin = formatExpectedMinReply(takenLeaf);

    console.log(`[MinimaxAI] Planned MAX Line: ${plannedMax}`);
    console.log(`[MinimaxAI] Expected MIN Reply: ${expectedMin}`);

    // Only log the untaken line comparison on the final action ending the AI's turn (PASS).
    if (!bestChild) {
      logUntakenMaxLinesComparison({
        rootNode,
        takenLeaf,
        playerId,
        profile,
        topN: 5
      });
    }
  } catch (err) {
    console.log(`[MinimaxAI] [ERROR] Formatting Search Telemetry: ${err.message}`);
  }
}

/**
 * Logs the chosen root move along with its immediate 1-ply heuristic breakdown.
 */
export function logChosenMove({
  simState,
  bestOption,
  minimaxScore,
  baselineStaticScore,
  passScore,
  passVerified,
  immediateScore,
  bestDetails,
  baselineDetails
}) {
  try {
    const actionName = formatMoveDescription(simState, bestOption);
    const passLabel = passVerified
      ? Number(passScore).toFixed(2)
      : (passScore <= minimaxScore
        ? `<=${Number(passScore).toFixed(2)} [pruned]`
        : `${Number(passScore).toFixed(2)} [unverified]`);
    console.log(
      `\n[MinimaxAI] Chosen Move Minimax Score: ${Number(minimaxScore).toFixed(2)} ` +
      `(1-Ply: ${Number(immediateScore).toFixed(2)} vs Base: ${Number(baselineStaticScore).toFixed(2)} | Pass Minimax: ${passLabel})`
    );
    console.log(`[MinimaxAI] Executing: ${actionName}`);
    console.log(`[MinimaxAI] Immediate 1-Ply Itemized Score Deltas (Next - Baseline):`);

    const hasDeltas = logScalarDeltas(bestDetails, baselineDetails, '     * ');
    const hasUnitDiff = logUnitBreakdown(
      bestDetails,
      baselineDetails,
      '     * BOARD UNIT BREAKDOWN (Weighted Deltas):',
      '       - '
    );

    if (!hasDeltas && !hasUnitDiff) {
      console.log(`[MinimaxAI]    -> (No top-level score differences found)`);
    }
  } catch (e) {
    console.log(`[MinimaxAI] [ERROR] Formatting Chosen Move Log: ${e.message}`);
  }
}

function diagnoseEntityZeroActions(state, playerId, entity, entityId) {
  if (isEntityInHand(state, playerId, entityId)) {
    try {
      const playCheck = canPlayCard(state, playerId, entity);
      if (!playCheck?.success) {
        const reason = playCheck?.reason || playCheck?.message || playCheck?.error || 'insufficient resources or unmet play condition';
        return `SKIPPED (In Hand): Not currently playable (${reason}).`;
      }
      return `SKIPPED (In Hand): Card requires a valid target, and 0 legal targets exist.`;
    } catch {
      return `SKIPPED (In Hand): Not currently playable (cost or play condition unmet).`;
    }
  }

  const readiness = getUnitReadiness(entity);
  if (readiness <= 0) {
    return `SKIPPED (On Board): Exhausted / not ready (readiness: ${readiness}).`;
  }
  if (hasEngineFlag(state, entity, 'BLOCK_ACT')) {
    return `SKIPPED (On Board): Blocked by BLOCK_ACT passive flag.`;
  }
  if (hasEngineFlag(state, entity, 'BLOCK_ATTACK') && countNonPlayAbilities(entity) === 0) {
    return `SKIPPED (On Board): Blocked from attacking by BLOCK_ATTACK passive flag.`;
  }
  return `SKIPPED (On Board): Ready (R:${readiness}), but 0 legal actions/targets available (cooldown, cost, or no valid targets).`;
}

function collectOwnedEntities(state, playerId) {
  const entities = [];
  const player = state.players[playerId];

  if (player?.hand) {
    for (const card of player.hand) {
      if (card) entities.push(card);
    }
  }

  if (player?.lines) {
    for (const line of LINES) {
      const lineUnits = player.lines[line];
      if (!Array.isArray(lineUnits)) continue;
      for (const unit of lineUnits) {
        if (unit) entities.push(unit);
      }
    }
  }

  if (state.equator) {
    for (const item of state.equator) {
      if (item && (item.ownerId || getOwnerId(state, item)) === playerId) {
        entities.push(item);
      }
    }
  }

  return entities;
}

/**
 * Audits all owned entities when the AI decides to PASS, explaining why each
 * entity either had no legal actions or produced lower scores than passing.
 */
export function logPassAnalysis({
  state,
  simState,
  playerId,
  profile,
  bestRejectedChild,
  highestOption,
  highestScore,
  highestDetails,
  currentScore,
  passBaselineScore,
  baselineDetails,
  entityBestMoves
}) {
  console.log(`\n[MinimaxAI] === DECIDED TO PASS ===`);
  if (bestRejectedChild) {
    const pv = extractPrincipalVariation(bestRejectedChild);
    console.log(
      `[MinimaxAI] Best rejected Minimax line: ${formatStepSequence(pv.maxSteps)} ` +
      `(Minimax: ${bestRejectedChild.minimaxScore.toFixed(2)} vs Pass Minimax: ${passBaselineScore.toFixed(2)})`
    );
    if (pv.minSteps.length > 0) {
      console.log(`[MinimaxAI] Punishing MIN Reply: ${formatStepSequence(pv.minSteps, 'PASS', pv.endMaxNode?.passChild?.state)}`);
    }
  }
  if (highestOption && highestDetails) {
    const actName = formatMoveDescription(simState, highestOption);

    console.log(`[MinimaxAI] Best rejected 1-ply move: ${actName}`);
    console.log(`[MinimaxAI] Rejected 1-Ply Score: ${Number(highestScore).toFixed(2)} (Baseline: ${Number(currentScore).toFixed(2)})`);
    console.log(`[MinimaxAI] Itemized Score Deltas (Next - Baseline):`);

    const hasDeltas = logScalarDeltas(highestDetails, baselineDetails, '   -> ');
    if (!hasDeltas) {
      console.log(`[MinimaxAI]    -> (No top-level score differences found)`);
    }
  } else {
    console.log(`[MinimaxAI] No actions attempted.`);
  }

  console.log(`\n[MinimaxAI] --- DETAILED ENTITY BREAKDOWN (Why the AI Passed) ---`);
  try {
    const allMyEntities = collectOwnedEntities(state, playerId);
    console.log(`[MinimaxAI] Auditing ${allMyEntities.length} entities...`);

    for (const entity of allMyEntities) {
      if (!entity || entity.type === 'avatar') continue;

      const eId = entity.instanceId || entity.id;
      const data = entityBestMoves[eId];

      console.log(`\n[MinimaxAI] -> Entity: [${entity.name || 'Unknown'}]`);

      if (!data) {
        console.log(`[MinimaxAI]      * ${diagnoseEntityZeroActions(state, playerId, entity, eId)}`);
        continue;
      }

      if (data.attempted === 0) {
        console.log(`[MinimaxAI]      * FAILED: All simulated actions were rejected by the engine (success: false). Mechanically illegal.`);
        continue;
      }

      if (data.best) {
        const bestDetails = evaluateStateWithProfile(data.best.state, playerId, profile, true).details;
        const actName = formatMoveDescription(simState, data.best.option, entity);
        const diff = Number(data.best.score) - Number(currentScore);
        console.log(`[MinimaxAI]      Best Simulated Move: ${actName}`);
        console.log(`[MinimaxAI]      Resulting Score: ${Number(data.best.score).toFixed(2)} (Delta vs Baseline: ${formatSigned(diff)})`);

        logScalarDeltas(bestDetails, baselineDetails, '       * ');
        logUnitBreakdown(
          bestDetails,
          baselineDetails,
          '       * BOARD UNIT BREAKDOWN:',
          '         - '
        );
      }
    }
  } catch (err) {
    console.log(`[MinimaxAI] [ERROR] Crash in entity breakdown: ${err.message}`);
  }
  console.log(`[MinimaxAI] ===========================================================\n`);
}