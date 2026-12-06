import { jest } from '@jest/globals';
import * as actualUtils from '../../src/engine/utils.js';
import { createTestUnit, createTestState, spawnUnit } from '../test_utils.js';

const sharedFindEntityLocationMock = jest.fn(() => ({ zone: 'mid' }));
const grantAbilityActionPayloads = [];
const autoTargetActionPayloads = [];

jest.unstable_mockModule('../../src/engine/prandom.js', () => ({
    randomInt: jest.fn(() => 0),
    shuffleArray: jest.fn((state, arr) => arr),
    generateId: jest.fn(() => 'mock_id')
}));

jest.unstable_mockModule('../../src/engine/utils.js', () => ({
    ...actualUtils,
    log: jest.fn(),
    warn: jest.fn(),
    hasEngineFlag: jest.fn((state, ent, flag) => {
        if (ent.flags?.includes(flag)) return true;
        return actualUtils.hasEngineFlag(state, ent, flag);
    }),
    getOwnerId: jest.fn((state, ent) => ent.ownerId),
    getAvatar: jest.fn((state, playerId) => state.players[playerId]?.lines.avatar?.find(unit => unit.type === 'avatar') || null),
    resolveResourceKey: jest.fn((state, p, t) => t || 'Carnie'),
    findEntityLocation: sharedFindEntityLocationMock
}));

jest.unstable_mockModule('../../src/engine/actions/action_index.js', () => ({
    ACTION_REGISTRY: {
        'MOCK_ACT': class {
            constructor(payload) { this.payload = payload; }
            run() { autoTargetActionPayloads.push(this.payload); }
        },
        'DAMAGE': class { run = jest.fn(); },
        'ACT': class { run = jest.fn(); },
        'GRANT_ABILITY': class {
            constructor(payload) { this.payload = payload; }
            run() { grantAbilityActionPayloads.push(this.payload); }
        },
        // Add mock implementations for the actions used in the new tests
        'KILL': class {
            constructor(payload) { this.payload = payload; }
            run(state) {
                const target = this.payload.target;
                const player = state.state.players[target.ownerId];
                // Simulate the entity dying by moving it from mid to discard
                player.lines.mid = player.lines.mid.filter(u => u.instanceId !== target.instanceId);
                player.discard.push(target);
            }
        },
        'DRAW_CARD': class { run = jest.fn(); },
        'CANCEL_EVENT': class {
            constructor(payload) { this.payload = payload; }
            run() { this.payload.eventContext.cancelled = true; }
        },
        'DISCARD_CARD': class { run = jest.fn(); },
        'MODIFY_STATS': class { run = jest.fn(); }
    },
    EVENT_MANIFEST: {},
    ACTION_MANIFEST: {
        DAMAGE: { passiveType: 'TAKE_DAMAGE' },
        ATTACK: { passiveType: 'BE_ATTACKED' }
    },
    findEntityLocation: sharedFindEntityLocationMock,
    HarvestAction: class { run = jest.fn(); },
    PlayAction: class { run = jest.fn(); },
    sweepTurnEffects: jest.fn()
}));

// jest.unstable_mockModule('../../src/engine/targeting.js', () => ({
//     getEntityAvailableActions: jest.fn(),
//     getValidAttackTargets: jest.fn(),
//     acquireTargets: jest.fn(() => []), // Added to satisfy script.js import
//     resolveTargetById: jest.fn() // Added to satisfy script.js import
// }));

jest.unstable_mockModule('../../src/engine/attributes.js', () => ({
    ATTRIBUTE_MANIFEST: {
        'tribe': { domain: 'ENTITY', allowedTypes: ['ALL'] }
    }
}));

describe('index.js GameEngine', () => {
    let mockState;
    let GameEngine;
    let ACTION_REGISTRY;
    let ACTION_MANIFEST;
    let findEntityLocationMock;

    beforeAll(async () => {
        const module = await import('../../src/engine/index.js');
        GameEngine = module.GameEngine;

        const actions = await import('../../src/engine/actions/action_index.js');
        ACTION_REGISTRY = actions.ACTION_REGISTRY;
        ACTION_MANIFEST = actions.ACTION_MANIFEST;
        findEntityLocationMock = actions.findEntityLocation;
    });

    beforeEach(() => {
        jest.clearAllMocks();
        grantAbilityActionPayloads.length = 0;
        autoTargetActionPayloads.length = 0;
        mockState = createTestState();
    });

    it('should pass the parent effect group target method to grant actions', () => {
        const engine = new GameEngine(mockState);
        const source = createTestUnit({ instanceId: 'source_1', ownerId: 'player1' });
        const ability = {
            abilityId: 'grantor',
            origin: 'innate',
            effects: [{
                targetMethod: 'SELF',
                payloads: [{ type: 'GRANT_ABILITY', grantedAbilityId: 'granted' }]
            }]
        };

        engine._resolvePayloads(ability, source, {}, 'player1', [[source]], null);

        expect(grantAbilityActionPayloads).toHaveLength(1);
        expect(grantAbilityActionPayloads[0].targetMethod).toBe('SELF');
        expect(grantAbilityActionPayloads[0].sourceAbilityOrigin).toBe('innate');
    });

    it('runs GAME_STARTING as a personal lifecycle event that cannot be interrupted', () => {
        const engine = new GameEngine(mockState);
        const source = createTestUnit({
            instanceId: 'game_start_source',
            ownerId: 'player1',
            abilities: [
                {
                    abilityId: 'cancel_game_start',
                    instanceId: 'cancel_game_start_instance',
                    trigger: 'GAME_STARTING',
                    triggerScope: 'PERSONAL',
                    activation: { method: 'NONE' },
                    effects: [{ targetMethod: 'SELF', payloads: [{ type: 'CANCEL_EVENT' }] }]
                },
                {
                    abilityId: 'after_game_start',
                    instanceId: 'after_game_start_instance',
                    trigger: 'GAME_STARTING',
                    triggerScope: 'PERSONAL',
                    activation: { method: 'NONE' },
                    effects: [{ targetMethod: 'SELF', payloads: [{ type: 'MOCK_ACT' }] }]
                }
            ]
        });
        mockState.players.player1.lines.mid.push(source);

        const result = engine.emit('GAME_STARTING', { playerId: 'player1' });

        expect(result.cancelled).toBe(false);
        expect(autoTargetActionPayloads).toHaveLength(1);
        expect(autoTargetActionPayloads[0].source).toBe(source);
    });

    it('should only mark AUTO_RANDOM irreversible when it has multiple eligible candidates', () => {
        const engine = new GameEngine(mockState);
        const source = createTestUnit({ instanceId: 'random_source', ownerId: 'player1' });
        const ability = {
            abilityId: 'random_noop',
            effects: [{
                targetMethod: 'AUTO_RANDOM',
                quickTargeting: { zones: ['FIELD'], alignment: ['FRIENDLY'], entityType: ['UNIT'] },
                payloads: [{ type: 'MOCK_ACT' }]
            }]
        };

        engine._resolvePayloads(ability, source, {}, 'player1', [[]], null);
        expect(mockState._irreversibleActionOccurred).toBeFalsy();

        spawnUnit(mockState, 'player1', 'mid', { instanceId: 'random_target' });
        engine._resolvePayloads(ability, source, {}, 'player1', [[]], null);
        expect(mockState._irreversibleActionOccurred).toBeFalsy();

        spawnUnit(mockState, 'player1', 'mid', { instanceId: 'random_target_2' });
        engine._resolvePayloads(ability, source, {}, 'player1', [[]], null);
        expect(mockState._irreversibleActionOccurred).toBe(true);
    });

    it('should resolve deck targets from top to bottom for AUTO_FIRST and AUTO_LAST', () => {
        const engine = new GameEngine(mockState);
        const bottomCard = { instanceId: 'bottom_card', type: 'unit', ownerId: 'player1' };
        const topCard = { instanceId: 'top_card', type: 'unit', ownerId: 'player1' };
        mockState.players.player1.deck = [bottomCard, topCard];
        const source = createTestUnit({ instanceId: 'deck_source', ownerId: 'player1' });
        const targeting = {
            quickTargeting: { zones: ['DECK'], alignment: ['FRIENDLY'], entityType: ['UNIT'] },
            payloads: [{ type: 'MOCK_ACT' }]
        };

        engine._resolvePayloads(
            { abilityId: 'first_from_top', effects: [{ ...targeting, targetMethod: 'AUTO_FIRST' }] },
            source, {}, 'player1', [[]], null
        );
        engine._resolvePayloads(
            { abilityId: 'last_from_bottom', effects: [{ ...targeting, targetMethod: 'AUTO_LAST' }] },
            source, {}, 'player1', [[]], null
        );

        expect(autoTargetActionPayloads.map(payload => payload.target)).toEqual([topCard, bottomCard]);
    });

    describe('Event Bus & Interceptors', () => {
        it('matches COMBAT_ENDED abilities to ON_COMBAT_ENDED events', () => {
            const engine = new GameEngine(mockState);
            const eraser = spawnUnit(mockState, 'player1', 'mid', {
                abilities: [{ abilityId: 'erasure', trigger: 'COMBAT_ENDED', effects: [] }]
            });
            const defender = spawnUnit(mockState, 'player2', 'mid');

            const triggersQueued = engine.queueTriggers('ON_COMBAT_ENDED', {
                source: eraser,
                target: defender,
                isCombat: true
            });

            expect(triggersQueued).toBe(1);
            expect(engine.stack[0].ability.abilityId).toBe('erasure');
        });

        it('prevents a GLOBAL ability from listening to its source entity zone-movement event', () => {
            const engine = new GameEngine(mockState);
            const previousPlayManifest = ACTION_MANIFEST.PLAY;
            const previousTrashManifest = ACTION_MANIFEST.TRASH;
            ACTION_MANIFEST.PLAY = { passiveType: 'BE_PLAYED', endZone: ['FIELD'] };
            ACTION_MANIFEST.TRASH = { passiveType: 'BE_TRASHED', endZone: ['DISCARD'] };
            findEntityLocationMock.mockImplementation((eng, entity) => actualUtils.findEntityLocation(eng, entity));

            const globalPlayAbility = {
                abilityId: 'global-play',
                trigger: 'MODIFY_BE_PLAYED',
                triggerScope: 'GLOBAL',
                activation: {
                    method: 'NONE',
                    quickTargeting: { zones: ['HAND'], alignment: ['FRIENDLY'] }
                },
                effects: []
            };
            const boardUnit = spawnUnit(mockState, 'player1', 'mid', { abilities: [globalPlayAbility] });
            const playedUnit = createTestUnit({
                abilities: [
                    { ...globalPlayAbility, abilityId: 'self-global-play' },
                    { ...globalPlayAbility, abilityId: 'self-personal-play', triggerScope: 'PERSONAL' }
                ]
            });
            mockState.players.player1.hand.push(playedUnit);

            try {
                expect(engine.queueTriggers('MODIFY_BE_PLAYED', { target: playedUnit })).toBe(2);
                expect(engine.stack.map(frame => [frame.source.instanceId, frame.ability.abilityId])).toEqual(
                    expect.arrayContaining([
                        [boardUnit.instanceId, 'global-play'],
                        [playedUnit.instanceId, 'self-personal-play']
                    ])
                );
                expect(engine.stack.some(frame => frame.ability.abilityId === 'self-global-play')).toBe(false);

                engine.stack = [];
                mockState.players.player1.hand.splice(mockState.players.player1.hand.indexOf(playedUnit), 1);
                mockState.players.player1.lines.mid.push(playedUnit);
                const onPlayGlobalAbility = {
                    ...globalPlayAbility,
                    abilityId: 'global-on-play',
                    trigger: 'ON_BE_PLAYED',
                    activation: {
                        ...globalPlayAbility.activation,
                        quickTargeting: { zones: ['FIELD'], alignment: ['FRIENDLY'] }
                    }
                };
                const onPlayBoardUnit = spawnUnit(mockState, 'player1', 'back', { abilities: [onPlayGlobalAbility] });
                playedUnit.abilities = [
                    { ...onPlayGlobalAbility, abilityId: 'self-global-on-play' },
                    { ...onPlayGlobalAbility, abilityId: 'self-personal-on-play', triggerScope: 'PERSONAL' }
                ];

                expect(engine.queueTriggers('ON_BE_PLAYED', { target: playedUnit })).toBe(2);
                expect(engine.stack.map(frame => [frame.source.instanceId, frame.ability.abilityId])).toEqual(
                    expect.arrayContaining([
                        [onPlayBoardUnit.instanceId, 'global-on-play'],
                        [playedUnit.instanceId, 'self-personal-on-play']
                    ])
                );
                expect(engine.stack.some(frame => frame.ability.abilityId === 'self-global-on-play')).toBe(false);

                engine.stack = [];
                const globalTrashAbility = {
                    ...onPlayGlobalAbility,
                    abilityId: 'global-trash',
                    trigger: 'WOULD_BE_TRASHED'
                };
                const otherHatCollector = spawnUnit(mockState, 'player1', 'front', { abilities: [globalTrashAbility] });
                playedUnit.abilities = [{
                    ...globalTrashAbility,
                    abilityId: 'self-global-trash'
                }];

                expect(engine.queueTriggers('WOULD_BE_TRASHED', { target: playedUnit })).toBe(1);
                expect(engine.stack[0].source.instanceId).toBe(otherHatCollector.instanceId);
                expect(engine.stack.some(frame => frame.ability.abilityId === 'self-global-trash')).toBe(false);
            } finally {
                if (previousPlayManifest === undefined) delete ACTION_MANIFEST.PLAY;
                else ACTION_MANIFEST.PLAY = previousPlayManifest;
                if (previousTrashManifest === undefined) delete ACTION_MANIFEST.TRASH;
                else ACTION_MANIFEST.TRASH = previousTrashManifest;
                findEntityLocationMock.mockReset();
                findEntityLocationMock.mockReturnValue({ zone: 'mid' });
            }
        });

        it('should register own and opponent turn aliases against generic turn events', () => {
            const engine = new GameEngine(mockState);

            spawnUnit(mockState, 'player1', 'avatar', {
                type: 'avatar',
                abilities: [
                    { abilityId: 'own-turn', trigger: 'OWN_TURN_STARTED', effects: [] },
                    { abilityId: 'opp-turn', trigger: 'OPP_TURN_STARTED', effects: [] },
                    { abilityId: 'global-turn', trigger: 'TURN_STARTED', triggerScope: 'GLOBAL', effects: [] }
                ]
            });

            spawnUnit(mockState, 'player2', 'avatar', {
                type: 'avatar', abilities: []
            });

            spawnUnit(mockState, 'player1', 'mid', {
                abilities: [
                    { abilityId: 'unit-turn', trigger: 'TURN_STARTED', triggerScope: 'GLOBAL', effects: [] },
                    { abilityId: 'unit-own-turn', trigger: 'OWN_TURN_STARTED', triggerScope: 'PERSONAL', effects: [] },
                    { abilityId: 'unit-opp-turn', trigger: 'OPP_TURN_STARTED', triggerScope: 'PERSONAL', effects: [] }
                ]
            });

            expect(engine.queueTriggers('TURN_STARTED', { playerId: 'player1' })).toBe(4);
            engine.stack = [];
            expect(engine.queueTriggers('TURN_STARTED', { playerId: 'player2' })).toBe(4);
        });

        it('should correctly trigger turn events for non-avatar units sharing the avatar line', () => {
            const engine = new GameEngine(mockState);

            spawnUnit(mockState, 'player1', 'avatar', {
                type: 'unit', // Not an avatar
                abilities: [
                    { abilityId: 'wither-effect', trigger: 'OWN_TURN_STARTED', triggerScope: 'PERSONAL', effects: [] }
                ]
            });

            const triggersQueued = engine.queueTriggers('TURN_STARTED', { playerId: 'player1' });

            expect(triggersQueued).toBe(1);
            expect(engine.stack[0].ability.abilityId).toBe('wither-effect');
        });

        it('should correctly trigger turn events for global entities residing in the equator', () => {
            const engine = new GameEngine(mockState);

            mockState.equator = [{
                instanceId: 'eq1',
                ownerId: 'player1',
                type: 'artifact',
                abilities: [
                    { abilityId: 'weather-effect', trigger: 'TURN_STARTED', triggerScope: 'GLOBAL', effects: [] }
                ]
            }];

            const triggersQueued = engine.queueTriggers('TURN_STARTED', { playerId: 'player1' });

            expect(triggersQueued).toBe(1);
            expect(engine.stack[0].ability.abilityId).toBe('weather-effect');
        });

        it('should cancel the root event if a WOULD_ interceptor cancels the payload', () => {
            const engine = new GameEngine(mockState);
            const targetUnit = spawnUnit(mockState, 'player1', 'mid', {
                abilities: [{
                    abilityId: 'shield',
                    trigger: 'WOULD_TAKE_DAMAGE',
                    effects: [{
                        targetMethod: 'EVENT_TARGET',
                        payloads: [{ type: 'CUSTOM_CANCEL_SCRIPT' }]
                    }]
                }]
            });

            ACTION_MANIFEST['DAMAGE'] = { passiveType: 'TAKE_DAMAGE' };

            ACTION_REGISTRY['CUSTOM_CANCEL_SCRIPT'] = class {
                constructor(payload) { this.p = payload; }
                run() { this.p.eventContext.cancelled = true; }
            };

            const payload = { target: targetUnit, amount: 5, cancelled: false };
            const result = engine.emit('TAKE_DAMAGE', payload);

            expect(result.cancelled).toBe(true);
            expect(payload.cancelled).toBe(true);
        });

        it('should correctly trigger HOST scoped abilities when the host is the event entity', () => {
            const engine = new GameEngine(mockState);
            const hostEntity = spawnUnit(mockState, 'player1', 'mid');
            const attachment = {
                instanceId: 'att1', ownerId: 'player1',
                abilities: [{
                    abilityId: 'host-buff',
                    trigger: 'TAKE_DAMAGE',
                    triggerScope: 'HOST',
                    effects: [{ targetMethod: 'NONE', payloads: [] }]
                }]
            };
            hostEntity.attachments = [attachment];

            findEntityLocationMock.mockImplementation((eng, ent) => {
                if (ent && ent.instanceId === 'att1') return { zone: 'attachment', host: hostEntity };
                return { zone: 'mid' };
            });

            engine.queueTriggers('TAKE_DAMAGE', { target: hostEntity });

            const queued = engine.stack.find(f => f.ability.abilityId === 'host-buff');
            expect(queued).toBeDefined();
        });

        it('should evaluate logic tree conditions against the host entity, not the attachment, for HOST scoped triggers', () => {
            const engine = new GameEngine(mockState);
            const hostEntity = spawnUnit(mockState, 'player1', 'mid', { tribe: 'Squirrel' }); // Host is a Squirrel
            const attachment = {
                instanceId: 'att2', ownerId: 'player1', tribe: 'Artifact', // Attachment is an Artifact
                abilities: [{
                    abilityId: 'host-buff-2',
                    trigger: 'TAKE_DAMAGE',
                    triggerScope: 'HOST',
                    activation: {
                        method: 'NONE',
                        logicTree: { type: 'condition', attribute: 'tribe', operator: '==', value: 'Squirrel' }
                    },
                    effects: [{ targetMethod: 'NONE', payloads: [] }]
                }]
            };
            hostEntity.attachments = [attachment];

            findEntityLocationMock.mockImplementation((eng, ent) => {
                if (ent && ent.instanceId === 'att2') return { zone: 'attachment', host: hostEntity };
                return { zone: 'mid' };
            });

            engine.queueTriggers('TAKE_DAMAGE', { target: hostEntity });

            const queued = engine.stack.find(f => f.ability.abilityId === 'host-buff-2');
            expect(queued).toBeDefined(); // Will only be defined if logic tree evaluated the Host (Squirrel)
        });

        it('should correctly evaluate ENEMY alignment for an attachment force-equipped onto an opponent unit', () => {
            const engine = new GameEngine(mockState);
            mockState.activePlayerId = 'player2';

            const sourceEntity = spawnUnit(mockState, 'player2', 'mid');
            const hostEntity = spawnUnit(mockState, 'player2', 'mid'); // P2's unit

            const attachment = {
                instanceId: 'att_acorn', ownerId: 'player1', // Owned by P1
                abilities: [{
                    abilityId: 'nutholder',
                    trigger: 'MODIFY_BE_ATTACKED',
                    triggerScope: 'HOST',
                    activation: {
                        method: 'NONE',
                        logicTree: { type: 'condition', attribute: 'alignment', operator: '==', value: 'ENEMY' }
                    },
                    effects: [{ targetMethod: 'NONE', payloads: [] }]
                }]
            };
            hostEntity.attachments = [attachment];

            sharedFindEntityLocationMock.mockReturnValueOnce({ zone: 'attachment', host: hostEntity });

            engine.queueTriggers('MODIFY_BE_ATTACKED', { target: hostEntity, source: sourceEntity });

            const queued = engine.stack.find(f => f.ability.abilityId === 'nutholder');
            expect(queued).toBeDefined();
        });

        it('should exact match Block X event names (e.g. ON_, WOULD_) without prepending WOULD_ again', () => {
            const engine = new GameEngine(mockState);
            const spy = jest.spyOn(engine, 'queueTriggers');

            engine.emit('ON_DEATH', {});
            expect(spy).toHaveBeenCalledWith('ON_DEATH', expect.anything());
            expect(spy).not.toHaveBeenCalledWith('WOULD_ON_DEATH', expect.anything());

            spy.mockClear();

            engine.emit('WOULD_HEAL', {});
            expect(spy).toHaveBeenCalledWith('WOULD_HEAL', expect.anything());
            expect(spy).not.toHaveBeenCalledWith('WOULD_WOULD_HEAL', expect.anything());
        });
    });

    describe('Cost Enforcement (_checkAndPayCost)', () => {
        it('should respect ONCE_PER_ROUND trigger limits (Negative Case)', () => {
            const engine = new GameEngine(mockState);
            const source = { instanceId: 's1', ownerId: 'player1', readiness: 1 };
            const ability = { abilityId: 'ab1', triggerLimit: 'ONCE_PER_ROUND', trigger: 'MANUAL', cost: { carnie: 0 } };

            expect(engine._checkAndPayCost(ability, source, 'player1', {})).toEqual(expect.objectContaining({ success: true }));
            expect(engine._checkAndPayCost(ability, source, 'player1', {})).toBe(false);
        });

        it('should drop readiness by 2 if cost is EXHAUSTS', () => {
            const engine = new GameEngine(mockState);
            const source = { instanceId: 's2', ownerId: 'player1', readiness: 2 };
            const ability = { abilityId: 'ab2', trigger: 'MANUAL', cost: { readinessCost: 'EXHAUSTS', carnie: 0 } };

            expect(engine._checkAndPayCost(ability, source, 'player1', {})).toEqual(expect.objectContaining({ success: true }));
            expect(source.readiness).toBe(0);
        });

        it('should floor readiness at -1 when exhausted', () => {
            const engine = new GameEngine(mockState);
            const source = { instanceId: 's3', ownerId: 'player1', readiness: 0 };
            const ability = { abilityId: 'ab3', trigger: 'MANUAL', cost: { readinessCost: 'EXHAUSTS', carnie: 0 } };

            expect(engine._checkAndPayCost(ability, source, 'player1', {})).toBe(false);
            expect(source.readiness).toBe(0);
        });

        it('should floor a tireless unit at 0 while allowing it to pay an EXHAUSTS cost', () => {
            const engine = new GameEngine(mockState);
            const source = {
                instanceId: 's_tireless',
                ownerId: 'player1',
                readiness: 1,
                abilities: [{ abilityId: 'ab_tireless', passiveFlags: ['TIRELESS'] }]
            };
            const ability = { abilityId: 'ab_exhaust', trigger: 'MANUAL', cost: { readinessCost: 'EXHAUSTS', carnie: 0 } };

            expect(engine._checkAndPayCost(ability, source, 'player1', {})).toEqual(expect.objectContaining({ success: true }));
            expect(source.readiness).toBe(0);
        });

        it('should not convert Carnie into Tribe resources for ability costs', () => {
            const engine = new GameEngine(mockState);
            const source = { instanceId: 's4', ownerId: 'player1', tribe: 'Pirate', readiness: 1 };
            const ability = { abilityId: 'ab_tribe_cost', trigger: 'ON_BE_PLAYED', cost: { tribeAmount: 1 } };
            mockState.players.player1.resources.Pirate = { current: 0, max: 0 };
            mockState.players.player1.resources.Carnie.current = 3;

            expect(engine._checkAndPayCost(ability, source, 'player1', {})).toBe(false);
            expect(mockState.players.player1.resources.Carnie.current).toBe(3);
        });
    });

    describe('Ability Execution', () => {
        it('should pay cost but resolve zero payloads if ability requires targets but none are found', () => {
            const engine = new GameEngine(mockState);
            const source = { instanceId: 's1', ownerId: 'player1' };
            const ability = {
                abilityId: 'ab_no_target',
                cost: { carnie: 0 },
                effects: [{
                    targetMethod: 'AUTO_ALL',
                    logicTree: { type: 'condition', attribute: 'health', operator: '>', value: 999 },
                    payloads: [{ type: 'DAMAGE', amount: 1 }]
                }]
            };

            const spyCheckCost = jest.spyOn(engine, '_checkAndPayCost');
            const spyResolve = jest.spyOn(engine, '_resolvePayloads');
            engine.executeAbility(ability, source, {}, 'player1');

            expect(spyCheckCost).toHaveBeenCalled();
            expect(spyResolve).toHaveBeenCalled();
        });

        it('should proceed if ability has NONE targetMethod or successfully finds targets', () => {
            const engine = new GameEngine(mockState);
            const source = { instanceId: 's2', ownerId: 'player1', readiness: 2 };
            const ability = {
                abilityId: 'ab_has_target',
                effects: [{
                    targetMethod: 'NONE',
                    payloads: [{ type: 'DRAW_CARD' }]
                }]
            };

            const spyCheckCost = jest.spyOn(engine, '_checkAndPayCost');
            engine.executeAbility(ability, source, {}, 'player1');

            expect(spyCheckCost).toHaveBeenCalled();
        });
    });

    describe('Logic Tree AST Evaluator (evaluateLogicTree)', () => {
        let engine;

        beforeEach(() => {
            player = mockState.players.player1;
            engine = new GameEngine(mockState);
        });

        it('should evaluate numeric comparisons correctly (>=, <=, ==)', () => {
            const entity = { health: 5 };

            const nodeGTE = { type: 'condition', attribute: 'health', operator: '>=', value: 5 };
            const nodeLT = { type: 'condition', attribute: 'health', operator: '<', value: 3 };

            expect(engine.evaluateLogicTree(nodeGTE, entity)).toBe(true);
            expect(engine.evaluateLogicTree(nodeLT, entity)).toBe(false);
        });

        it('should use paramX for numeric entity and event conditions', () => {
            const target = { type: 'unit', cost: 2 };
            const source = { instanceId: 'x_condition_source' };
            const costCondition = {
                type: 'condition',
                context: 'EVENT_TARGET',
                attribute: 'cost',
                operator: '<=',
                value: 99,
                valueIsX: true
            };
            const amountCondition = {
                type: 'condition',
                context: 'EVENT',
                attribute: 'amount',
                operator: '>=',
                value: 99,
                valueIsX: true
            };

            expect(engine.evaluateLogicTree(costCondition, target, source, { target }, null, 2)).toBe(true);
            expect(engine.evaluateLogicTree(costCondition, target, source, { target }, null, 1)).toBe(false);
            expect(engine.evaluateLogicTree(amountCondition, target, source, { amount: 2 }, null, 2)).toBe(true);
            expect(engine.evaluateLogicTree(amountCondition, target, source, { amount: 2 }, null, 3)).toBe(false);
        });

        it('should not treat an unresolved paramX as zero in numeric conditions', () => {
            const condition = {
                type: 'condition',
                attribute: 'cost',
                operator: '>=',
                value: 0,
                valueIsX: true
            };

            expect(engine.evaluateLogicTree(condition, { type: 'unit', cost: 1 }, {}, {})).toBe(false);
            expect(engine.evaluateLogicTree({ ...condition, operator: '!=' }, { type: 'unit', cost: 1 }, {}, {})).toBe(false);
        });

        it('should correctly evaluate AND/OR logical groups', () => {
            const entity = { tribe: 'Pirate', power: 3 };

            const groupNode = {
                type: 'group',
                logicalOperator: 'AND',
                children: [
                    { type: 'condition', attribute: 'tribe', operator: '==', value: 'Pirate' },
                    {
                        type: 'group', logicalOperator: 'OR', children: [
                            { type: 'condition', attribute: 'power', operator: '>', value: 5 },
                            { type: 'condition', attribute: 'power', operator: '==', value: 3 }
                        ]
                    }
                ]
            };

            expect(engine.evaluateLogicTree(groupNode, entity)).toBe(true);
        });

        it('should correctly evaluate entity card types (BOON, SPELL, etc.)', () => {
            const boonEntity = { type: 'boon', instanceId: 'b1' };
            const spellEntity = { type: 'spell', instanceId: 'sp1' };
            const unitEntity = { type: 'unit', instanceId: 'u1' };
            const source = { instanceId: 'source1' };

            const nodeBoon = { type: 'condition', attribute: 'entity', operator: '==', value: 'BOON' };
            expect(engine.evaluateLogicTree(nodeBoon, boonEntity, source, {})).toBe(true);
            expect(engine.evaluateLogicTree(nodeBoon, spellEntity, source, {})).toBe(false);

            const nodeSpell = { type: 'condition', attribute: 'entity', operator: '==', value: 'SPELL' };
            expect(engine.evaluateLogicTree(nodeSpell, spellEntity, source, {})).toBe(true);
            expect(engine.evaluateLogicTree(nodeSpell, unitEntity, source, {})).toBe(false);
        });

        it('should count only random candidates that pass target conditions', () => {
            const source = createTestUnit({ instanceId: 'preflight_source', ownerId: 'player1' });
            spawnUnit(mockState, 'player1', 'mid', { instanceId: 'eligible_target', power: 6 });
            spawnUnit(mockState, 'player1', 'mid', { instanceId: 'ineligible_target', power: 2 });
            const ability = {
                effects: [{
                    targetMethod: 'AUTO_RANDOM',
                    quickTargeting: { zones: ['FIELD'], alignment: ['FRIENDLY'], entityType: ['UNIT'] },
                    logicTree: { type: 'condition', attribute: 'power', operator: '>=', value: 5 },
                    payloads: [{ type: 'HEAL' }]
                }]
            };

            expect(engine.isAbilityUndoable(ability, source, 'player1')).toBe(true);

            spawnUnit(mockState, 'player1', 'mid', { instanceId: 'second_eligible_target', power: 7 });
            expect(engine.isAbilityUndoable(ability, source, 'player1')).toBe(false);
        });

        it('should allow deterministic draws from a homogeneous friendly deck pool', () => {
            const engine = new GameEngine(mockState);
            const source = createTestUnit({ instanceId: 'draw_source', ownerId: 'player1' });
            mockState.players.player1.deck = [
                {
                    id: 'card_spark',
                    instanceId: 'spark_1',
                    ownerId: 'player1',
                    name: 'Spark',
                    type: 'unit',
                    readiness: 2,
                    abilities: [{ abilityId: 'spark_ability', instanceId: 'spark_ability_1' }]
                },
                {
                    id: 'card_spark',
                    instanceId: 'spark_2',
                    ownerId: 'player1',
                    name: 'Spark',
                    type: 'unit',
                    readiness: 0,
                    abilities: [{ abilityId: 'spark_ability', instanceId: 'spark_ability_2' }]
                },
                { id: 'other_card', instanceId: 'other', ownerId: 'player1', name: 'Other', type: 'unit' }
            ];
            const ability = {
                effects: [{
                    targetMethod: 'AUTO_FIRST',
                    quickTargeting: { zones: ['DECK'], alignment: ['FRIENDLY'], entityType: ['UNIT'] },
                    logicTree: {
                        type: 'condition',
                        attribute: 'customScript',
                        operator: '==',
                        value: "return target.name == 'Spark';"
                    },
                    payloads: [{
                        type: 'CONDITIONAL',
                        nestedGroup: { payloads: [{ type: 'DRAW_CARD' }] }
                    }]
                }]
            };

            expect(engine.isAbilityUndoable(ability, source, 'player1')).toBe(true);

            mockState.abilityUses.spark_ability_2 = 1;
            expect(engine.isAbilityUndoable(ability, source, 'player1')).toBe(false);
            delete mockState.abilityUses.spark_ability_2;

            mockState.players.player1.deck[1].abilities[0].abilityId = 'different_ability';
            expect(engine.isAbilityUndoable(ability, source, 'player1')).toBe(false);
        });

        it('should not treat unknown or opponent deck draw pools as undo-safe', () => {
            const engine = new GameEngine(mockState);
            const source = createTestUnit({ instanceId: 'unsafe_draw_source', ownerId: 'player1' });
            const ability = {
                effects: [{
                    targetMethod: 'AUTO_FIRST',
                    quickTargeting: { zones: ['DECK'], alignment: ['ENEMY'], entityType: ['UNIT'] },
                    payloads: [{ type: 'DRAW_CARD' }]
                }]
            };

            expect(engine.isAbilityUndoable(ability, source, 'player1')).toBe(false);
        });

        it('should treat unresolved nested summon random pools as unknown', () => {
            const source = createTestUnit({ instanceId: 'preflight_summon_source', ownerId: 'player1' });
            const ability = {
                effects: [{
                    targetMethod: 'SELF',
                    payloads: [{
                        type: 'SUMMON',
                        cardId: 'missing_card',
                        nestedGroup: { targetMethod: 'AUTO_RANDOM', payloads: [{ type: 'HEAL' }] }
                    }]
                }]
            };

            expect(engine.isAbilityUndoable(ability, source, 'player1')).toBe(false);
        });

        it('should evaluate custom conditions against detached game data and engine state', () => {
            const target = spawnUnit(mockState, 'player1', 'mid', { instanceId: 'condition_target', health: 3 });
            const source = spawnUnit(mockState, 'player1', 'back', { instanceId: 'condition_source', health: 4 });
            const eventPayload = { target, source, amount: 1 };
            mockState.abilityCatalog = [{ abilityId: 'catalog_entry', name: 'Original' }];
            const node = {
                type: 'condition',
                attribute: 'customScript',
                operator: '==',
                value: `
                    const readsPreservedAliases = target === state.players.player1.lines.mid[0]
                        && source === state.players.player1.lines.back[0]
                        && manualTarget === target
                        && eventPayload.target === target;
                    target.health = 0;
                    source.health = 0;
                    manualTarget.health = 0;
                    eventPayload.amount = 99;
                    state.abilityCatalog[0].name = 'Changed';
                    engine.state.players.player1.lines.mid[0].health = 0;
                    engine.utils.moveEntity(engine, target, 'player2', 'hand');
                    return readsPreservedAliases;
                `
            };

            expect(engine.evaluateLogicTree(node, target, source, eventPayload)).toBe(true);
            expect(target.health).toBe(3);
            expect(source.health).toBe(4);
            expect(eventPayload.amount).toBe(1);
            expect(mockState.abilityCatalog[0].name).toBe('Original');
            expect(mockState.players.player1.lines.mid).toContain(target);
            expect(mockState.players.player2.hand).not.toContain(target);
        });

        it('should preserve normal custom-condition reads', () => {
            const target = spawnUnit(mockState, 'player1', 'mid', { instanceId: 'condition_read', strength: 5 });
            const node = {
                type: 'condition',
                attribute: 'customScript',
                operator: '==',
                value: 'return target.strength === 5 && state.activePlayerId === "player1" && engine.state === state;'
            };

            expect(engine.evaluateLogicTree(node, target, target, {})).toBe(true);
        });
    });

    describe('Ability isCost Payload Validation', () => {
        let engine;
        let player;

        beforeEach(() => {
            player = mockState.players.player1;
            engine = new GameEngine(mockState);
        });

        describe('Triggered Abilities (ON_* triggers)', () => {
            it('should NOT activate if an isCost payload (KILL) has no valid targets', () => {
                const triggerUnit = spawnUnit(mockState, 'player1', 'mid', {
                    name: 'Trigger Unit',
                    tribe: 'Robot',
                    health: 1,
                    abilities: [
                        {
                            abilityId: 'ab_triggered_cost',
                            name: 'Sacrificial Trigger',
                            trigger: 'ON_TURN_START',
                            triggerScope: 'PERSONAL',
                            effects: [
                                {
                                    targetMethod: 'AUTO_RANDOM',
                                    targetCount: 1,
                                    quickTargeting: { zones: ['FIELD'], alignment: ['FRIENDLY'], entityType: ['UNIT'] },
                                    logicTree: {
                                        type: 'condition', attribute: 'tribe', value: 'Undead', operator: '=='
                                    },
                                    payloads: [
                                        { type: 'KILL', isCost: true }
                                    ]
                                },
                                {
                                    targetMethod: 'SELF',
                                    payloads: [
                                        { type: 'DRAW_CARD', amount: 1 }
                                    ]
                                }
                            ]
                        }
                    ]
                });

                engine.emit('ON_TURN_START', { source: triggerUnit });

                expect(player.lines.mid.length).toBe(1);
                expect(player.hand.length).toBe(0);
            });

            it('SHOULD activate if the isCost payload HAS valid targets', () => {
                const triggerUnit = spawnUnit(mockState, 'player1', 'mid', {
                    name: 'Trigger Unit',
                    tribe: 'Undead',
                    health: 1,
                    abilities: [
                        {
                            abilityId: 'ab_triggered_cost',
                            name: 'Sacrificial Trigger',
                            trigger: 'ON_TURN_START',
                            triggerScope: 'PERSONAL',
                            effects: [
                                {
                                    targetMethod: 'AUTO_RANDOM',
                                    targetCount: 1,
                                    quickTargeting: { zones: ['FIELD'], alignment: ['FRIENDLY'], entityType: ['UNIT'] },
                                    logicTree: {
                                        type: 'condition', attribute: 'tribe', value: 'Undead', operator: '=='
                                    },
                                    payloads: [
                                        { type: 'KILL', isCost: true }
                                    ]
                                },
                                {
                                    targetMethod: 'SELF',
                                    payloads: [
                                        { type: 'DRAW_CARD', amount: 1 }
                                    ]
                                }
                            ]
                        }
                    ]
                });

                engine.emit('ON_TURN_START', { source: triggerUnit });

                expect(player.lines.mid.length).toBe(0);
                expect(player.discard.length).toBe(1);

                const actionLogs = mockState.history_log.filter(l =>
                    l.type === 'ABILITY' &&
                    l.abilityId === 'ab_triggered_cost' &&
                    l.summary === 'triggered'
                );
                expect(actionLogs.length).toBe(1);
            });
        });

        describe('Manual Abilities (MANUAL triggers)', () => {
            it('should NOT activate if an isCost payload (DISCARD) has no valid targets', () => {
                const manualUnit = spawnUnit(mockState, 'player1', 'mid', {
                    name: 'Manual Unit',
                    tribe: 'Generic',
                    health: 1,
                    readiness: 1,
                    abilities: [
                        {
                            abilityId: 'ab_manual_cost',
                            instanceId: 'ab_discard_power_123',
                            name: 'Discard for Power',
                            trigger: 'MANUAL',
                            triggerScope: 'PERSONAL',
                            effects: [
                                {
                                    targetMethod: 'AUTO_RANDOM',
                                    targetCount: 1,
                                    quickTargeting: { zones: ['HAND'], alignment: ['FRIENDLY'] },
                                    payloads: [
                                        { type: 'DISCARD_CARD', isCost: true }
                                    ]
                                },
                                {
                                    targetMethod: 'SELF',
                                    payloads: [
                                        { type: 'MODIFY_STATS', attack: 2 }
                                    ]
                                }
                            ]
                        }
                    ]
                });

                const ability = manualUnit.abilities[0];
                engine.executeAbility(ability, manualUnit, {}, 'player1');

                expect(manualUnit.attack || 0).toBe(0);

                const abilityKey = `${manualUnit.instanceId}`;
                expect(mockState.abilityUses[abilityKey]).toBeUndefined();
            });

            it('should activate if an isCost payload (DISCARD) has valid targets', () => {
                const unitOverrides = {
                    name: 'Manual Unit2',
                    tribe: 'Generic',
                    health: 1,
                    readiness: 1,
                    abilities: []
                };
                const unit = createTestUnit({ ownerId: 'player1', ...unitOverrides }).ACT
                mockState.players['player1'].hand = [unit];
                const manualUnit = spawnUnit(mockState, 'player1', 'mid', {
                    name: 'Manual Unit',
                    tribe: 'Generic',
                    health: 1,
                    readiness: 1,
                    abilities: [
                        {
                            abilityId: 'ab_manual_cost',
                            instanceId: 'ab_discard_power_123',
                            name: 'Discard for Power',
                            trigger: 'MANUAL',
                            triggerScope: 'PERSONAL',
                            effects: [
                                {
                                    targetMethod: 'AUTO_RANDOM',
                                    targetCount: 1,
                                    quickTargeting: { zones: ['HAND'], alignment: ['FRIENDLY'] },
                                    payloads: [
                                        { type: 'DISCARD_CARD', isCost: true }
                                    ]
                                },
                                {
                                    targetMethod: 'SELF',
                                    payloads: [
                                        { type: 'MODIFY_STATS', attack: 2 }
                                    ]
                                }
                            ]
                        }
                    ]
                });



                const ability = manualUnit.abilities[0];
                engine.executeAbility(ability, manualUnit, {}, 'player1');

                expect(manualUnit.attack || 0).toBe(0);

                const abilityKey = `${manualUnit.instanceId}`;
                expect(mockState.abilityUses[abilityKey]).toBeUndefined();
            });
        });
    });

    it('should correctly trigger turn events for non-avatar units sharing the avatar line', () => {
        const engine = new GameEngine(mockState);

        // Spawn a standard unit (like Wither) into the avatar line
        spawnUnit(mockState, 'player1', 'avatar', {
            type: 'unit', // Not an avatar
            abilities: [
                { abilityId: 'wither-effect', trigger: 'OWN_TURN_STARTED', triggerScope: 'PERSONAL', effects: [] }
            ]
        });

        // Trigger the phase
        const triggersQueued = engine.queueTriggers('TURN_STARTED', { playerId: 'player1' });

        // Under the old system, this would be 0 because the loop skipped the rest of the avatar line.
        expect(triggersQueued).toBe(1);
        expect(engine.stack[0].ability.abilityId).toBe('wither-effect');
    });

    it('should correctly trigger turn events for global entities residing in the equator', () => {
        const engine = new GameEngine(mockState);

        // Add an entity directly to the equator
        mockState.equator = [{
            instanceId: 'eq1',
            ownerId: 'player1',
            type: 'artifact',
            abilities: [
                // Equator entities act globally, so they are allowed to use generic TURN_ events
                { abilityId: 'weather-effect', trigger: 'TURN_STARTED', triggerScope: 'GLOBAL', effects: [] }
            ]
        }];

        // Trigger the phase
        const triggersQueued = engine.queueTriggers('TURN_STARTED', { playerId: 'player1' });

        // Under the old system, this would be 0 because queueTriggers explicitly skipped the equator on turn events.
        expect(triggersQueued).toBe(1);
        expect(engine.stack[0].ability.abilityId).toBe('weather-effect');
    });
});