import { jest } from '@jest/globals';
import { MinimaxAI } from '../../src/ai/minimax_ai.js';
import {
  createSearchNode,
  isMaxLeafVerified,
  rebaseSubtreeAsRoot,
  backpropagate,
  aggregateMinRolloutScore,
  orderActionsForPop
} from '../../src/ai/minimax/tree.js';
import { evaluateMinRolloutScore } from '../../src/ai/minimax/heuristics.js';
import {
  evaluateCrackBackScore
} from '../../src/ai/minimax/heuristics.js';
import { formatExpectedMinReply } from '../../src/ai/minimax/logger.js';
import { extractPrincipalVariation } from '../../src/ai/minimax/tree.js';
import { hashGameState } from '../../src/ai/minimax/state_utils.js';

describe('paired MIN rollout tree evaluation', () => {
  test('does not classify an unattempted rollout action as failed when its deadline expires', () => {
    const ai = new MinimaxAI('player1', 'BALANCED', 'HARD', { debug: false });
    const deadline = performance.now() + 50;
    ai.computeNonPassOptions = () => {
      while (performance.now() <= deadline) {}
      return [{ action: { type: 'ENTITY_ACTION' } }];
    };
    const passMin = {
      state: {
        history_log: [],
        players: {
          player1: { lines: {} },
          player2: { lines: {} }
        },
        equator: []
      },
      staticScore: 0,
      minRollouts: null
    };
    const error = jest.spyOn(console, 'error').mockImplementation(() => {});

    try {
      expect(ai.runSingleMinRollout(
        passMin,
        'player2',
        'FULL_CONTROL',
        { minRolloutActionsSelected: 0 },
        deadline
      )).toBe(false);
      expect(passMin.minRollouts).toBeNull();
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
      ai.terminateWorkerPool();
    }
  });

  test('MIN aggregation never raises a post-MAX branch above its static baseline', () => {
    const rollouts = [
      { complete: true, score: 20, steps: [] },
      { complete: true, score: 5, steps: [] }
    ];

    expect(aggregateMinRolloutScore(10, rollouts)).toBe(5);

    rollouts[1].score = 14;
    expect(aggregateMinRolloutScore(10, rollouts)).toBe(10);
  });

  test('positive and negative rollout impact remain explicitly signed', () => {
    const maxNode = createSearchNode({
      type: 'MAX',
      state: {},
      stateHash: 'post-max-a',
      staticScore: 10,
      depth: 1
    });
    const minNode = createSearchNode({
      type: 'MIN',
      state: {},
      stateHash: 'post-max-a',
      staticScore: 10,
      parent: maxNode,
      depth: 1
    });
    minNode.rolloutStateHash = 'post-max-a';
    maxNode.passChild = minNode;

    minNode.minimaxScore = 17;
    minNode.minRollouts = [
      { type: 'FULL_FACE', complete: true, score: 17, steps: [{ state: {}, move: { action: { type: 'PASS' } } }], postStateHash: 'post-max-a' },
      { type: 'FULL_CONTROL', complete: true, score: 17, steps: [{ state: {}, move: { action: { type: 'PASS' } } }], postStateHash: 'post-max-a' }
    ];
    expect(formatExpectedMinReply(maxNode)).toContain('impact: +7.00');

    minNode.minimaxScore = 7;
    minNode.minRollouts[0].score = 7;
    minNode.minRollouts[1].score = 7;
    expect(formatExpectedMinReply(maxNode)).toContain('impact: -3.00');
  });

  test('zero-step rollout text ignores stale named sequences', () => {
    const maxNode = createSearchNode({
      type: 'MAX',
      state: {},
      stateHash: 'post-max-zero',
      staticScore: 12,
      depth: 1
    });
    const minNode = createSearchNode({
      type: 'MIN',
      state: {},
      stateHash: 'post-max-zero',
      staticScore: 12,
      parent: maxNode,
      depth: 1
    });
    minNode.rolloutStateHash = 'post-max-zero';
    maxNode.passChild = minNode;
    minNode.minRollouts = [
      { type: 'FULL_FACE', complete: true, score: 12, steps: [], status: 'no-legal-actions', postStateHash: 'post-max-zero' },
      { type: 'FULL_CONTROL', complete: true, score: 12, steps: [], status: 'no-legal-actions', postStateHash: 'post-max-zero' }
    ];
    minNode.minimaxScore = 12;

    expect(formatExpectedMinReply(maxNode)).toContain('(opponent has no legal actions)');
  });

  test('Blocker priority rises for low avatar HP and lethal incoming damage', () => {
    const makeState = (avatarHp, incomingStrength) => ({
      players: {
        player1: {
          lines: {
            avatar: [{ id: 'p1-avatar', type: 'avatar', health: avatarHp, ownerId: 'player1' }],
            mid: [{ id: 'p1-blocker-target', type: 'unit', health: 1, strength: 1, ownerId: 'player1' }]
          }
        },
        player2: {
          lines: {
            avatar: [{ id: 'p2-avatar', type: 'avatar', health: 20, ownerId: 'player2' }],
            front: [{
              id: 'p2-attacker',
              type: 'unit',
              health: 5,
              strength: incomingStrength,
              readiness: 1,
              ownerId: 'player2'
            }]
          }
        }
      }
    });

    const blockerOption = {
      action: {
        type: 'ENTITY_ACTION',
        actionType: 'ABILITY',
        abilityId: 'blocker',
        abilityName: 'Blocker',
        entityId: 'p1-blocker-target'
      },
      targetId: 'p1-blocker-target',
      targetLine: 'bodyguard'
    };
    const attackOption = {
      action: {
        type: 'ENTITY_ACTION',
        actionType: 'ATTACK',
        abilityId: 'native_attack',
        entityId: 'p1-blocker-target'
      },
      targetId: 'p2-attacker',
      targetLine: 'front'
    };

    const safeState = makeState(20, 1);
    const lethalState = makeState(2, 8);
    const safeOrder = orderActionsForPop(safeState, [blockerOption, attackOption], 'player1', 'player2');
    const lethalOrder = orderActionsForPop(lethalState, [blockerOption, attackOption], 'player1', 'player2');

    expect(safeOrder.at(-1)).toBe(attackOption);
    expect(lethalOrder.at(-1)).toBe(blockerOption);
  });

  test('Full rollouts exclude Blocker actions', () => {
    const state = {
      players: {
        player1: {
          lines: {
            avatar: [{ id: 'p1-avatar', type: 'avatar', health: 10, ownerId: 'player1' }]
          }
        },
        player2: {
          lines: {
            avatar: [{ id: 'p2-avatar', type: 'avatar', health: 10, ownerId: 'player2' }]
          }
        }
      }
    };
    const blockerOption = {
      action: {
        type: 'ENTITY_ACTION',
        actionType: 'ABILITY',
        abilityId: 'blocker',
        abilityName: 'Blocker',
        entityId: 'p2-blocker'
      },
      targetId: 'p2-blocker'
    };
    const attackOption = {
      action: {
        type: 'ENTITY_ACTION',
        actionType: 'ATTACK',
        abilityId: 'native_attack',
        entityId: 'p2-attacker'
      },
      targetId: 'p1-avatar'
    };

    expect(orderActionsForPop(state, [blockerOption, attackOption], 'player2', 'player1', 'FULL_FACE'))
      .toEqual([attackOption]);
    expect(orderActionsForPop(state, [blockerOption, attackOption], 'player2', 'player1', 'FULL_CONTROL'))
      .toEqual([attackOption]);
  });

  test('crack-back score is bounded and no longer uses the 85000 tier', () => {
    const state = {
      players: {
        max: {
          lines: {},
          avatar: null
        },
        opponent: {
          lines: {
            avatar: [{ type: 'avatar', health: 6 }]
          },
          avatar: null
        }
      }
    };
    state.players.max.lines.avatar = [{ type: 'avatar', health: 6 }];
    state.players.opponent.lines.avatar = [{ type: 'avatar', health: 20 }];
    state.players.opponent.lines.front = [
      { type: 'unit', strength: 8, health: 4, readiness: 1 }
    ];

    const score = evaluateCrackBackScore(state, 100, 'opponent', 'max');
    expect(score).toBeGreaterThan(100);
    expect(score).toBeLessThanOrEqual(500);
  });

  test('mismatched rollout provenance is invalidated during subtree rebase', () => {
    const root = createSearchNode({
      type: 'MAX',
      state: { players: { player1: { lines: {} }, player2: { lines: {} } } },
      stateHash: 'before-rebase',
      staticScore: 10,
      depth: 2
    });
    const minNode = createSearchNode({
      type: 'MIN',
      state: root.state,
      stateHash: 'before-rebase',
      staticScore: 10,
      parent: root,
      depth: 2
    });
    minNode.rolloutStateHash = 'old-post-max-state';
    minNode.minRollouts = [
      { type: 'FULL_FACE', complete: true, score: 3, steps: [{ state: {}, move: {} }], postStateHash: 'old-post-max-state' },
      { type: 'FULL_CONTROL', complete: true, score: 4, steps: [{ state: {}, move: {} }], postStateHash: 'old-post-max-state' }
    ];
    minNode.totalMinExpansions = 2;
    root.passChild = minNode;

    rebaseSubtreeAsRoot(root);

    expect(minNode.minRollouts).toBeNull();
    expect(minNode.totalMinExpansions).toBe(0);
  });

  test('no-action rollouts use no stale reply text and neutral impact', () => {
    const maxNode = createSearchNode({
      type: 'MAX',
      state: {},
      staticScore: 84901.12,
      depth: 1
    });
    const minNode = createSearchNode({
      type: 'MIN',
      state: {},
      staticScore: 84901.12,
      parent: maxNode,
      depth: 1
    });
    maxNode.passChild = minNode;
    minNode.minimaxScore = 84901.12;
    minNode.minRollouts = [
      { type: 'FULL_FACE', complete: true, score: 84901.12, steps: [], status: 'no-legal-actions' },
      { type: 'FULL_CONTROL', complete: true, score: 84901.12, steps: [], status: 'no-legal-actions' }
    ];

    const pv = extractPrincipalVariation(maxNode);
    expect(pv.minSteps).toEqual([]);

    const text = formatExpectedMinReply(maxNode);
    expect(text).toContain('opponent has no legal actions');
    expect(text).not.toContain('Ringling');
    expect(text).toContain('impact: 0.00');
  });

  test('rollout-specific MVV-LVA orders one Full Face or Full Control choice', () => {
    const state = {
      players: {
        player1: {
          lines: {
            avatar: [{ id: 'max-avatar', type: 'avatar', health: 20, ownerId: 'player1' }],
            bodyguard: [{ id: 'max-guard', type: 'unit', health: 1, strength: 0, ownerId: 'player1' }],
            front: [{ id: 'max-unit', type: 'unit', health: 5, strength: 3, ownerId: 'player1' }]
          }
        },
        player2: {
          lines: {
            avatar: [{ id: 'opp-avatar', type: 'avatar', health: 20, ownerId: 'player2' }],
            front: [{
              id: 'opp-attacker',
              type: 'unit',
              health: 4,
              strength: 3,
              readiness: 1,
              ownerId: 'player2'
            }]
          }
        }
      }
    };
    const attack = (targetId, targetLine) => ({
      action: {
        type: 'ENTITY_ACTION',
        actionType: 'ATTACK',
        abilityId: 'native_attack',
        entityId: 'opp-attacker'
      },
      targetId,
      targetLine
    });
    const options = [
      attack('max-avatar', 'avatar'),
      attack('max-guard', 'bodyguard'),
      attack('max-unit', 'front')
    ];

    expect(orderActionsForPop(state, options, 'player2', 'player1', 'FULL_FACE').at(-1))
      .toBe(options[0]);
    expect(orderActionsForPop(state, options, 'player2', 'player1', 'FULL_CONTROL').at(-1))
      .toBe(options[1]);
  });

  test('Full Face scoring prioritizes avatar, bodyguard, and taunt damage', () => {
    const avatarBefore = { type: 'avatar', health: 20 };
    const previousState = {
      players: {
        max: {
          lines: {
            avatar: [avatarBefore],
            bodyguard: [{ type: 'unit', health: 4 }],
            taunt: [avatarBefore]
          }
        },
        opponent: {
          lines: {
            avatar: [{ type: 'avatar', health: 20 }],
            frontline: [{ type: 'unit', strength: 1, health: 2, readiness: 1 }]
          }
        }
      }
    };
    const state = {
      players: {
        max: {
          lines: {
            avatar: [{ type: 'avatar', health: 18 }],
            bodyguard: [],
            taunt: []
          }
        },
        opponent: {
          lines: {
            avatar: [{ type: 'avatar', health: 20 }],
            frontline: [{ type: 'unit', strength: 1, health: 2, readiness: 1 }]
          }
        }
      }
    };
    const profile = { hpWeight: 25 };

    expect(evaluateMinRolloutScore(
      state,
      previousState,
      100,
      'max',
      'opponent',
      profile,
      'FULL_FACE'
    )).toBeLessThan(100);
    expect(evaluateMinRolloutScore(
      state,
      previousState,
      100,
      'max',
      'opponent',
      profile,
      'FULL_CONTROL'
    )).toBe(100);
  });

  test('requires both rollouts and uses their worse completed score', () => {
    const maxNode = createSearchNode({ type: 'MAX', state: null, staticScore: 10 });
    const minNode = createSearchNode({
      type: 'MIN',
      state: null,
      staticScore: 10,
      parent: maxNode,
      depth: 1
    });
    maxNode.passChild = minNode;
    minNode.minRollouts = [
      { type: 'FULL_FACE', complete: true, score: 8, steps: [] },
      { type: 'FULL_CONTROL', complete: false, score: 6, steps: [] }
    ];

    expect(isMaxLeafVerified(maxNode, 'opponent', 1)).toBe(false);

    minNode.minRollouts[1].complete = true;
    backpropagate(minNode);

    expect(isMaxLeafVerified(maxNode, 'opponent', 100)).toBe(true);
    expect(minNode.minimaxScore).toBe(6);
    expect(maxNode.minimaxScore).toBe(6);
  });

  test('rebases completed rollout scores with the MAX step-cost offset', () => {
    const root = createSearchNode({
      type: 'MAX',
      state: { players: { player1: { lines: {} }, player2: { lines: {} } } },
      stateHash: 'valid-post-max-state',
      staticScore: 5,
      depth: 2
    });
    const minNode = createSearchNode({
      type: 'MIN',
      state: root.state,
      stateHash: 'valid-post-max-state',
      staticScore: 5,
      parent: root,
      depth: 2
    });
    minNode.rolloutStateHash = 'valid-post-max-state';
    minNode.minRollouts = [
      { type: 'FULL_FACE', complete: true, score: 3, steps: [], postStateHash: 'valid-post-max-state' },
      { type: 'FULL_CONTROL', complete: true, score: 4, steps: [], postStateHash: 'valid-post-max-state' }
    ];
    minNode.totalMinExpansions = 2;
    minNode.exhausted = true;
    root.passChild = minNode;

    rebaseSubtreeAsRoot(root);

    expect(minNode.minRollouts.map((rollout) => rollout.score)).toEqual([3.2, 4.2]);
    expect(minNode.minimaxScore).toBeCloseTo(3.2);
    expect(isMaxLeafVerified(root, 'opponent')).toBe(true);
  });
});
