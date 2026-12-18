import { jest } from '@jest/globals';
import * as actualUtils from '../../src/engine/utils.js';

jest.unstable_mockModule('../../src/engine/utils.js', () => ({
    ...actualUtils,
    log: jest.fn(),
    warn: jest.fn(),
    hasEngineFlag: jest.fn((state, ent, flag) => {
        if (ent?.flags?.includes(flag)) return true;
        return actualUtils.hasEngineFlag(state, ent, flag);
    }),
    getOwnerId: jest.fn((state, ent) => ent.ownerId),
    getAvatar: jest.fn((state, playerId) => state.players[playerId]?.lines.avatar?.find(unit => unit.type === 'avatar') || null),
    resolveResourceKey: jest.fn((state, p, t) => t || 'Carnie'),
    isAutoCast: jest.fn((ab) => !!ab.autoCast)
}));

jest.unstable_mockModule('../../src/engine/index.js', () => ({
    GameEngine: jest.fn().mockImplementation(() => ({
        evaluateLogicTree: jest.fn(() => true),
        findEntitiesInScope: jest.fn(() => [])
    }))
}));

describe('targeting.js core logic', () => {
    let mockState;
    let getValidAttackTargets;
    let getEntityAvailableActions;
    let acquireTargets;
    let getValidAbilityTargets;
    let hasEngineFlagMock;

    beforeAll(async () => {
        const targetingModule = await import('../../src/engine/targeting.js');
        getValidAttackTargets = targetingModule.getValidAttackTargets;
        getEntityAvailableActions = targetingModule.getEntityAvailableActions;
        getValidAbilityTargets = targetingModule.getValidAbilityTargets;
        acquireTargets = targetingModule.acquireTargets;

        const utilsModule = await import('../../src/engine/utils.js');
        hasEngineFlagMock = utilsModule.hasEngineFlag;
    });

    beforeEach(() => {
        jest.clearAllMocks();
        hasEngineFlagMock.mockImplementation((state, ent, flag) => {
            if (ent?.flags?.includes(flag)) return true;
            return actualUtils.hasEngineFlag(state, ent, flag);
        });
        mockState = {
            players: {
                player1: {
                    lines: { front: [], taunt: [], mid: [], bodyguard: [], avatar: [], sheltered: [], sideline: [], back: [] },
                    hand: [], discard: [], deck: [], banish: [],
                    resources: { 'Carnie': { current: 2, max: 2 } }
                },
                player2: {
                    lines: { front: [], taunt: [], mid: [], bodyguard: [], avatar: [], sheltered: [], sideline: [], back: [] },
                    hand: [], discard: [], deck: [], banish: [],
                    resources: { 'Carnie': { current: 2, max: 2 } }
                }
            },
            equator: []
        };
    });

    describe('Stealth and Perception', () => {
        it('should block targeting if the target is hidden (BLOCK_TARGETING)', () => {
            const attacker = { id: 'a1', ownerId: 'player1', type: 'unit' };
            const target = { id: 't1', instanceId: 't1', line: 'front' };
            mockState.players.player2.lines.front.push(target);

            hasEngineFlagMock.mockImplementation((state, ent, flag) => {
                if (ent?.id === 't1' && flag === 'BLOCK_TARGETING') return true;
                return false;
            });

            const targets = getValidAttackTargets(mockState, 'player1', attacker);
            expect(targets).toHaveLength(0);
        });

        it('should allow targeting a hidden unit if attacker has perception (IGNORE_BLOCK_TARGETING)', () => {
            const attacker = { id: 'a1', ownerId: 'player1', type: 'unit' };
            const target = { id: 't1', instanceId: 't1', line: 'front' };
            mockState.players.player2.lines.front.push(target);

            hasEngineFlagMock.mockImplementation((state, ent, flag) => {
                if (ent?.id === 't1' && flag === 'BLOCK_TARGETING') return true;
                if (ent?.id === 'a1' && flag === 'IGNORE_BLOCK_TARGETING') return true;
                return false;
            });

            const targets = getValidAttackTargets(mockState, 'player1', attacker);
            expect(targets).toHaveLength(1);
            expect(targets[0].id).toBe('t1');
        });
    });

    describe('Battleline Enforcement', () => {
        it('should target Bodyguard or Avatar if Front/Mid/Back/Sheltered are empty', () => {
            const attacker = { id: 'a1', ownerId: 'player1', type: 'unit', strength: 1, readiness: 1 };

            const oppAvatar = { id: 'opp_avatar', instanceId: 'opp_avatar', type: 'avatar' };
            mockState.players.player2.lines.avatar = [oppAvatar];

            let targets = getValidAttackTargets(mockState, 'player1', attacker);
            expect(targets).toHaveLength(1);
            expect(targets[0].id).toBe('opp_avatar');

            const oppBodyguard = { id: 'opp_bodyguard', instanceId: 'opp_bodyguard', type: 'unit' };
            mockState.players.player2.lines.bodyguard = [oppBodyguard];

            targets = getValidAttackTargets(mockState, 'player1', attacker);
            expect(targets).toHaveLength(1);
            expect(targets[0].id).toBe('opp_bodyguard');
        });

        it('should allow targeting Sideline concurrently with main lines, unprotected unless Taunt is present', () => {
            const attacker = { id: 'a1', ownerId: 'player1', type: 'unit', strength: 2 };

            const midUnit = { id: 'mid1', instanceId: 'mid1', line: 'mid' };
            const sideUnit = { id: 'side1', instanceId: 'side1', line: 'sideline' };

            mockState.players.player2.lines.mid.push(midUnit);
            mockState.players.player2.lines.sideline.push(sideUnit);

            const targets = getValidAttackTargets(mockState, 'player1', attacker);

            expect(targets).toHaveLength(2);
            expect(targets.some(t => t.id === 'mid1')).toBe(true);
            expect(targets.some(t => t.id === 'side1')).toBe(true);
        });

        it('should protect Sideline if Taunt is present', () => {
            const attacker = { id: 'a1', ownerId: 'player1', type: 'unit', strength: 2 };

            const tauntUnit = { id: 'taunt1', instanceId: 'taunt1', line: 'taunt' };
            const sideUnit = { id: 'side1', instanceId: 'side1', line: 'sideline' };

            mockState.players.player2.lines.taunt.push(tauntUnit);
            mockState.players.player2.lines.sideline.push(sideUnit);

            const targets = getValidAttackTargets(mockState, 'player1', attacker);

            // Taunt strictly shields ALL lines, including the sideline
            expect(targets).toHaveLength(1);
            expect(targets.some(t => t.id === 'taunt1')).toBe(true);
            expect(targets.some(t => t.id === 'side1')).toBe(false);
        });

        it('should ignore battlelines for normal attacks when the attacker has IGNORE_BATTLELINES', () => {
            const attacker = { id: 'a1', ownerId: 'player1', type: 'unit', strength: 2 };
            const frontUnit = { id: 'front1', instanceId: 'front1' };
            const backUnit = { id: 'back1', instanceId: 'back1' };
            const hiddenBackUnit = { id: 'hidden1', instanceId: 'hidden1' };
            const tauntUnit = { id: 'taunt1', instanceId: 'taunt1' };

            mockState.players.player2.lines.front.push(frontUnit);
            mockState.players.player2.lines.back.push(backUnit, hiddenBackUnit);
            mockState.players.player2.lines.taunt.push(tauntUnit);

            hasEngineFlagMock.mockImplementation((state, entity, flag) => {
                if (entity?.id === 'a1' && flag === 'IGNORE_BATTLELINES') return true;
                if (entity?.id === 'hidden1' && flag === 'BLOCK_TARGETING') return true;
                return false;
            });

            const targets = getValidAttackTargets(mockState, 'player1', attacker);

            expect(targets).toHaveLength(3);
            expect(targets.map(target => target.id)).toEqual(expect.arrayContaining(['taunt1', 'front1', 'back1']));
            expect(targets.some(target => target.id === 'hidden1')).toBe(false);
        });

        it('should block attacks against avatars if the attacker is timid (BLOCK_TARGET_AVATAR)', () => {
            const timidAttacker = { id: 'a1', ownerId: 'player1', type: 'unit', strength: 1, readiness: 1 };
            const oppAvatar = { id: 'opp_avatar', instanceId: 'opp_avatar', type: 'avatar' };

            mockState.players.player2.lines.avatar = [oppAvatar];

            hasEngineFlagMock.mockImplementation((state, ent, flag) => {
                if (ent?.id === 'a1' && flag === 'BLOCK_TARGET_AVATAR') return true;
                return false;
            });

            const targets = getValidAttackTargets(mockState, 'player1', timidAttacker);
            expect(targets).toHaveLength(0);
        });

        it('should prevent a timid unit from bypassing a lone visible Taunting Avatar to hit other lines', () => {
            const timidAttacker = {
                id: 'timid_1',
                instanceId: 'timid_1',
                ownerId: 'player1',
                type: 'unit',
                strength: 2,
                readiness: 1,
                flags: ['BLOCK_TARGET_AVATAR']
            };
            mockState.players.player1.lines.front.push(timidAttacker);

            const tauntingAvatar = { id: 'opp_avatar', instanceId: 'opp_avatar', type: 'avatar' };
            const frontUnit = { id: 'front_u', instanceId: 'front_u', type: 'unit' };
            const bodyguardUnit = { id: 'bg_u', instanceId: 'bg_u', type: 'unit' };
            const sidelineUnit = { id: 'side_u', instanceId: 'side_u', type: 'unit' };

            mockState.players.player2.lines.taunt.push(tauntingAvatar);
            mockState.players.player2.lines.front.push(frontUnit);
            mockState.players.player2.lines.bodyguard.push(bodyguardUnit);
            mockState.players.player2.lines.sideline.push(sidelineUnit);

            const targets = getValidAttackTargets(mockState, 'player1', timidAttacker);
            expect(targets).toHaveLength(0);

            // Also verify native_attack is unavailable when completely locked out by a Taunting Avatar
            const actions = getEntityAvailableActions(mockState, 'player1', 'timid_1');
            expect(actions.some(a => a.type === 'ATTACK')).toBe(false);
        });

        it('should allow a timid unit to target a non-avatar Taunting unit sharing the taunt line with a Taunting Avatar', () => {
            const timidAttacker = {
                id: 'timid_1',
                instanceId: 'timid_1',
                ownerId: 'player1',
                type: 'unit',
                strength: 2,
                readiness: 1,
                flags: ['BLOCK_TARGET_AVATAR']
            };
            const tauntingAvatar = { id: 'opp_avatar', instanceId: 'opp_avatar', type: 'avatar' };
            const tauntingUnit = { id: 'taunt_u', instanceId: 'taunt_u', type: 'unit' };
            const frontUnit = { id: 'front_u', instanceId: 'front_u', type: 'unit' };
            const sidelineUnit = { id: 'side_u', instanceId: 'side_u', type: 'unit' };

            mockState.players.player2.lines.taunt.push(tauntingAvatar, tauntingUnit);
            mockState.players.player2.lines.front.push(frontUnit);
            mockState.players.player2.lines.sideline.push(sidelineUnit);

            const targets = getValidAttackTargets(mockState, 'player1', timidAttacker);
            expect(targets).toEqual([{ id: 'taunt_u', line: 'taunt', playerId: 'player2' }]);
        });

        it('should not enforce Taunt from a Hidden Taunting Avatar against a timid unit (with or without Perception)', () => {
            const timidAttacker = {
                id: 'timid_1',
                instanceId: 'timid_1',
                ownerId: 'player1',
                type: 'unit',
                strength: 2,
                readiness: 1,
                flags: ['BLOCK_TARGET_AVATAR']
            };
            const hiddenTauntingAvatar = {
                id: 'opp_avatar',
                instanceId: 'opp_avatar',
                type: 'avatar',
                flags: ['BLOCK_TARGETING']
            };
            const frontUnit = { id: 'front_u', instanceId: 'front_u', type: 'unit' };
            const sidelineUnit = { id: 'side_u', instanceId: 'side_u', type: 'unit' };

            mockState.players.player2.lines.taunt.push(hiddenTauntingAvatar);
            mockState.players.player2.lines.front.push(frontUnit);
            mockState.players.player2.lines.sideline.push(sidelineUnit);

            // Without Perception: hidden taunter does not block battlelines
            let targets = getValidAttackTargets(mockState, 'player1', timidAttacker);
            expect(targets.map(t => t.id)).toEqual(['front_u', 'side_u']);

            // With Perception: normal perspective still bypasses hidden taunter, while Avatar remains untargetable due to Timid
            timidAttacker.flags.push('IGNORE_BLOCK_TARGETING');
            targets = getValidAttackTargets(mockState, 'player1', timidAttacker);
            expect(targets.map(t => t.id)).toEqual(['front_u', 'side_u']);
        });

        it('should allow a timid unit with IGNORE_BATTLELINES to bypass a Taunting Avatar while still excluding the Avatar', () => {
            const timidSniper = {
                id: 'timid_sniper',
                instanceId: 'timid_sniper',
                ownerId: 'player1',
                type: 'unit',
                strength: 2,
                readiness: 1,
                flags: ['BLOCK_TARGET_AVATAR', 'IGNORE_BATTLELINES']
            };
            const tauntingAvatar = { id: 'opp_avatar', instanceId: 'opp_avatar', type: 'avatar' };
            const frontUnit = { id: 'front_u', instanceId: 'front_u', type: 'unit' };
            const backUnit = { id: 'back_u', instanceId: 'back_u', type: 'unit' };

            mockState.players.player2.lines.taunt.push(tauntingAvatar);
            mockState.players.player2.lines.front.push(frontUnit);
            mockState.players.player2.lines.back.push(backUnit);

            const targets = getValidAttackTargets(mockState, 'player1', timidSniper);
            expect(targets.map(t => t.id)).toEqual(expect.arrayContaining(['front_u', 'back_u']));
            expect(targets.some(t => t.id === 'opp_avatar')).toBe(false);
        });

        it('should allow an Avatar occupying a frontline or bodyguard slot to block deeper lines against a timid attacker', () => {
            const timidAttacker = {
                id: 'timid_1',
                instanceId: 'timid_1',
                ownerId: 'player1',
                type: 'unit',
                strength: 2,
                readiness: 1,
                flags: ['BLOCK_TARGET_AVATAR']
            };
            const frontAvatar = { id: 'front_av', instanceId: 'front_av', type: 'avatar' };
            const midUnit = { id: 'mid_u', instanceId: 'mid_u', type: 'unit' };
            const bodyguardAvatar = { id: 'bg_av', instanceId: 'bg_av', type: 'avatar' };
            const backAvatarSlotUnit = { id: 'av_slot_u', instanceId: 'av_slot_u', type: 'unit' };
            const sidelineUnit = { id: 'side_u', instanceId: 'side_u', type: 'unit' };

            mockState.players.player2.lines.front.push(frontAvatar);
            mockState.players.player2.lines.mid.push(midUnit);
            mockState.players.player2.lines.bodyguard.push(bodyguardAvatar);
            mockState.players.player2.lines.avatar.push(backAvatarSlotUnit);
            mockState.players.player2.lines.sideline.push(sidelineUnit);

            const targets = getValidAttackTargets(mockState, 'player1', timidAttacker);

            // Front Avatar shields Mid; Bodyguard Avatar shields the Avatar line; neither Avatar is targetable; Sideline remains exposed
            expect(targets).toEqual([{ id: 'side_u', line: 'sideline', playerId: 'player2' }]);
        });

        it('should strictly enforce battlelines for spells if ignoreBattlelines is false', () => {
            const playSpell = {
                id: 'spell_1', instanceId: 'spell_1', type: 'spell', ownerId: 'player1',
                abilities: [{
                    abilityId: 'ab_1', trigger: 'MANUAL',
                    activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'], ignoreBattlelines: false, alignment: ['ENEMY'], entityType: ['UNIT'] } }
                }]
            };
            mockState.players.player1.lines.mid.push(playSpell);

            mockState.players.player2.lines.mid.push({ id: 'mid1', instanceId: 'mid1', type: 'unit', ownerId: 'player2' });
            mockState.players.player2.lines.taunt.push({ id: 'taunt1', instanceId: 'taunt1', type: 'unit', ownerId: 'player2' });

            const targets = getValidAbilityTargets(mockState, 'player1', 'spell_1', 'ab_1');

            expect(targets).toHaveLength(1);
            expect(targets[0].id).toBe('taunt1');
        });
    });

    describe('Equator and Attachments Targeting', () => {
        it('should find targets on the Equator but NEVER target attached cards', () => {
            const playSpell = {
                id: 'spell_1', instanceId: 'spell_1', type: 'spell', ownerId: 'player1',
                abilities: [{
                    abilityId: 'ab_1', trigger: 'MANUAL',
                    activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'], ignoreBattlelines: true, entityType: ['EQUIPMENT'] } }
                }]
            };
            mockState.players.player1.lines.mid.push(playSpell);

            const equatorItem = { id: 'eq_item', instanceId: 'eq_item', type: 'equipment', ownerId: 'player2' };
            mockState.equator.push(equatorItem);

            const attachedItem = { id: 'att_item', instanceId: 'att_item', type: 'equipment', ownerId: 'player2' };
            const unit = { id: 'u1', instanceId: 'u1', type: 'unit', ownerId: 'player2', attachments: [attachedItem] };
            mockState.players.player2.lines.mid.push(unit);

            const targets = getValidAbilityTargets(mockState, 'player1', 'spell_1', 'ab_1');

            expect(targets).toHaveLength(1);
            expect(targets.some(t => t.id === 'eq_item')).toBe(true);
            expect(targets.some(t => t.id === 'att_item')).toBe(false);
        });
    });

    describe('Boon Targeting', () => {
        it('should allow targeting a boon ONLY if the ability explicitly includes BOON in entityType', () => {
            const boonTarget = { id: 'b1', instanceId: 'b1', type: 'boon', line: 'mid', ownerId: 'player2' };
            const unitTarget = { id: 'u1', instanceId: 'u1', type: 'unit', line: 'mid', ownerId: 'player2' };

            mockState.players.player2.lines.mid.push(boonTarget, unitTarget);

            const spellExplicit = {
                id: 'spell_boon', instanceId: 'spell_boon', type: 'spell', ownerId: 'player1',
                abilities: [{
                    abilityId: 'ab_boon', trigger: 'MANUAL',
                    activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'], entityType: ['BOON'] } }
                }]
            };

            const spellGeneric = {
                id: 'spell_gen', instanceId: 'spell_gen', type: 'spell', ownerId: 'player1',
                abilities: [{
                    abilityId: 'ab_gen', trigger: 'MANUAL',
                    activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'] } } // No entityType specified
                }]
            };

            mockState.players.player1.lines.mid.push(spellExplicit, spellGeneric);

            const explicitTargets = getValidAbilityTargets(mockState, 'player1', 'spell_boon', 'ab_boon');
            expect(explicitTargets).toHaveLength(1);
            expect(explicitTargets[0].id).toBe('b1');

            const genericTargets = getValidAbilityTargets(mockState, 'player1', 'spell_gen', 'ab_gen');
            // genericTargets should include 'u1', but skip 'b1' because BOON wasn't explicitly requested
            expect(genericTargets.some(t => t.id === 'b1')).toBe(false);
            expect(genericTargets.some(t => t.id === 'u1')).toBe(true);
        });
    });

    describe('Manual self-targeting', () => {
        it('excludes the ability source from the target pool by default', () => {
            const source = {
                id: 'source', instanceId: 'source', type: 'unit', ownerId: 'player1',
                abilities: [{
                    abilityId: 'ab_manual', trigger: 'MANUAL',
                    activation: {
                        method: 'PLAYER_CHOICE',
                        quickTargeting: { zones: ['FIELD'], alignment: ['FRIENDLY'], entityType: ['UNIT'] }
                    }
                }]
            };
            const ally = { id: 'ally', instanceId: 'ally', type: 'unit', ownerId: 'player1' };
            mockState.players.player1.lines.mid.push(source, ally);

            const targets = getValidAbilityTargets(mockState, 'player1', 'source', 'ab_manual');

            expect(targets.map(target => target.id)).toEqual(['ally']);
        });

        it('adds the ability source to the target pool when Include Self is enabled', () => {
            const source = {
                id: 'source', instanceId: 'source', type: 'unit', ownerId: 'player1',
                abilities: [{
                    abilityId: 'ab_manual', trigger: 'MANUAL',
                    activation: {
                        method: 'PLAYER_CHOICE',
                        quickTargeting: {
                            zones: ['FIELD'],
                            alignment: ['ENEMY'],
                            entityType: ['UNIT'],
                            includeSelf: true
                        }
                    }
                }]
            };
            const enemy = { id: 'enemy', instanceId: 'enemy', type: 'unit', ownerId: 'player2' };
            mockState.players.player1.lines.mid.push(source);
            mockState.players.player2.lines.mid.push(enemy);

            const targets = getValidAbilityTargets(mockState, 'player1', 'source', 'ab_manual');

            expect(targets.map(target => target.id)).toEqual(['enemy', 'source']);
        });
    });

    describe('Advanced Resource Affordability', () => {
        it('should correctly separate Tribe base cost and Carnie ability cost for PLAY_OPTIONAL in hand', () => {
            const arrrmsman = {
                id: 'arrrmsman', instanceId: 'arrrmsman', type: 'unit', ownerId: 'player1',
                tribe: 'Pirate', cost: 2, // Base cost: 2 Tribe (Pirate)
                abilities: [{
                    abilityId: 'ab_draw', trigger: 'PLAY_OPTIONAL',
                    cost: { carnie: 2 } // Ability cost: 2 pure Carnie
                }]
            };
            mockState.players.player1.hand.push(arrrmsman);

            // Exactly enough to pay 2 Pirate and 2 Carnie
            mockState.players.player1.resources['Pirate'] = { current: 2, max: 2 };
            mockState.players.player1.resources['Carnie'] = { current: 2, max: 2 };

            let actions = getEntityAvailableActions(mockState, 'player1', 'arrrmsman');
            expect(actions.some(a => a.abilityId === 'ab_draw')).toBe(true);

            // Fail condition: 0 Pirate, 4 Carnie.
            // Because card plays strictly require >= 1 true tribe resource, this should fail affordability.
            mockState.players.player1.resources['Pirate'].current = 0;
            mockState.players.player1.resources['Carnie'].current = 4;

            actions = getEntityAvailableActions(mockState, 'player1', 'arrrmsman');
            expect(actions.some(a => a.abilityId === 'ab_draw')).toBe(false);
        });

        it('should require ability resources after paying the separate card-play cost', () => {
            const card = {
                id: 'tribe-cost-card', instanceId: 'tribe-cost-card', type: 'unit', ownerId: 'player1',
                tribe: 'Pirate', cost: { tribeAmount: 1 },
                abilities: [{
                    abilityId: 'ab_tribe_cost', trigger: 'PLAY_OPTIONAL',
                    cost: { tribeAmount: 1 }
                }]
            };
            mockState.players.player1.hand.push(card);
            mockState.players.player1.resources.Pirate = { current: 1, max: 1 };
            mockState.players.player1.resources.Carnie.current = 3;

            const actions = getEntityAvailableActions(mockState, 'player1', card.id);
            expect(actions.some(action => action.abilityId === 'ab_tribe_cost')).toBe(false);
        });

        it('should return ability action if player can afford Carnie cost', () => {
            const unit = {
                id: 'u1', instanceId: 'u1', type: 'unit', readiness: 1, acts: 1, ownerId: 'player1',
                abilities: [{ abilityId: 'ab_1', name: 'Costly Strike', trigger: 'MANUAL', cost: { carnie: 2 } }]
            };
            mockState.players.player1.lines.mid.push(unit);
            mockState.players.player1.resources['Carnie'].current = 2;

            const actions = getEntityAvailableActions(mockState, 'player1', 'u1');
            expect(actions).toEqual(expect.arrayContaining([expect.objectContaining({ abilityId: 'ab_1' })]));
        });

        it('should filter out ability action if player lacks required Carnie resources', () => {
            const unit = {
                id: 'u1', instanceId: 'u1', type: 'unit', readiness: 1, acts: 1, ownerId: 'player1',
                abilities: [{ abilityId: 'ab_1', name: 'Costly Strike', trigger: 'MANUAL', cost: { carnie: 3 } }]
            };
            mockState.players.player1.lines.mid.push(unit);

            const actions = getEntityAvailableActions(mockState, 'player1', 'u1');
            expect(actions).not.toEqual(expect.arrayContaining([expect.objectContaining({ abilityId: 'ab_1' })]));
        });

        it('should not allow an ability to substitute Carnie for a Tribe Resource', () => {
            const unit = {
                id: 'u1', instanceId: 'u1', type: 'unit', readiness: 1, acts: 1, ownerId: 'player1', tribe: 'Pirate',
                abilities: [{ abilityId: 'ab_tribe', trigger: 'MANUAL', cost: { tribeAmount: 1 } }]
            };
            mockState.players.player1.lines.mid.push(unit);
            mockState.players.player1.resources['Pirate'] = { current: 0, max: 0 };
            mockState.players.player1.resources['Carnie'].current = 3;

            const actions = getEntityAvailableActions(mockState, 'player1', 'u1');
            expect(actions.some(a => a.abilityId === 'ab_tribe')).toBe(false);
        });

        it('should calculate escalating costs correctly', () => {
            const unit = {
                id: 'u1', instanceId: 'u1', type: 'unit', readiness: 1, acts: 1, ownerId: 'player1',
                lifetimeAbilityUses: { 'ab_esc': 1 },
                abilities: [{ abilityId: 'ab_esc', trigger: 'MANUAL', cost: { carnie: 1, escalates: 1 } }]
            };
            mockState.players.player1.lines.mid.push(unit);

            mockState.players.player1.resources['Carnie'].current = 1;
            let actions = getEntityAvailableActions(mockState, 'player1', 'u1');
            expect(actions.some(a => a.abilityId === 'ab_esc')).toBe(false);

            mockState.players.player1.resources['Carnie'].current = 2;
            actions = getEntityAvailableActions(mockState, 'player1', 'u1');
            expect(actions.some(a => a.abilityId === 'ab_esc')).toBe(true);
        });

        it('should block abilities that would reduce readiness below -1', () => {
            const heavyEquip = {
                id: 'heavy_eq', instanceId: 'heavy_eq', type: 'equipment', ownerId: 'player1',
                abilities: [{
                    abilityId: 'ab_equip', trigger: 'ON_BE_PLAYED',
                    activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'], entityType: ['UNIT'] } },
                    effects: [{ targetMethod: 'SAME_AS_ACTIVATION', payloads: [{ isCost: true, type: 'MODIFY_STAT', stat: 'readiness', amount: -1 }] }]
                }]
            };
            mockState.players.player1.hand.push(heavyEquip);

            const validTarget = { id: 't_valid', instanceId: 't_valid', type: 'unit', line: 'mid', ownerId: 'player1', readiness: 0 };
            const invalidTarget = { id: 't_invalid', instanceId: 't_invalid', type: 'unit', line: 'mid', ownerId: 'player1', readiness: -1 };

            mockState.players.player1.lines.mid.push(validTarget, invalidTarget);

            const targets = getValidAbilityTargets(mockState, 'player1', 'heavy_eq', 'ab_equip');

            expect(targets).toHaveLength(1);
            expect(targets[0].id).toBe('t_valid');
        });

        it('should allow abilities to ignore readiness if reuseIgnoresReadiness is true and ability was used this turn', () => {
            const unit = {
                id: 'u1', instanceId: 'u1', type: 'unit', readiness: 0, acts: 1, ownerId: 'player1',
                abilities: [
                    { abilityId: 'ab_reuse', instanceId: 'ab_inst_reuse', trigger: 'MANUAL', cost: { readinessCost: 'UNREADIES', reuseIgnoresReadiness: true } },
                    { abilityId: 'ab_other', instanceId: 'ab_inst_other', trigger: 'MANUAL' }
                ]
            };
            mockState.players.player1.lines.mid.push(unit);

            let actions = getEntityAvailableActions(mockState, 'player1', 'u1');
            expect(actions.some(a => a.abilityId === 'ab_reuse')).toBe(false);

            mockState.abilityUses = { ab_inst_reuse: 1 };
            unit.acts = { innate: true };
            actions = getEntityAvailableActions(mockState, 'player1', 'u1');
            expect(actions.some(a => a.abilityId === 'ab_reuse')).toBe(true);
            expect(actions.some(a => a.abilityId === 'ab_other')).toBe(false);
        });
    });

    describe('Attack Blocks & Edge Cases', () => {
        it('should filter out native_attack if strength is missing or undefined', () => {
            const item = { id: 'item1', instanceId: 'item1', type: 'equipment', readiness: 1, ownerId: 'player1' };
            mockState.players.player1.lines.mid.push(item);

            const actions = getEntityAvailableActions(mockState, 'player1', 'item1');
            expect(actions.some(a => a.type === 'ATTACK')).toBe(false);
        });

        it('should ALLOW native_attack if strength is exactly 0', () => {
            const pacifist = { id: 'paci', instanceId: 'paci', type: 'unit', readiness: 1, acts: 1, strength: 0, ownerId: 'player1' };
            mockState.players.player1.lines.mid.push(pacifist);

            mockState.players.player2.lines.mid.push({ id: 'target', instanceId: 'target', line: 'mid' });

            const actions = getEntityAvailableActions(mockState, 'player1', 'paci');
            expect(actions.some(a => a.type === 'ATTACK')).toBe(true);
        });

        it('should filter out native_attack if unit has BLOCK_ATTACK flag', () => {
            const unit = { id: 'u1', instanceId: 'u1', type: 'unit', readiness: 1, strength: 2, ownerId: 'player1' };
            mockState.players.player1.lines.front.push(unit);
            mockState.players.player2.lines.front.push({ id: 'target', instanceId: 'target', line: 'front' });

            hasEngineFlagMock.mockImplementation((state, ent, flag) => {
                if (flag === 'BLOCK_ATTACK') return true;
                return false;
            });

            const actions = getEntityAvailableActions(mockState, 'player1', 'u1');
            expect(actions.some(a => a.type === 'ATTACK')).toBe(false);
        });
    });

    describe('BLOCK_ACT Flag Restrictions', () => {
        it('should block MANUAL abilities from being available if the entity has the BLOCK_ACT flag', () => {
            const unit = {
                id: 'u_block', instanceId: 'u_block', type: 'unit', readiness: 1, acts: 1, ownerId: 'player1',
                abilities: [{ abilityId: 'ab_manual', trigger: 'MANUAL', cost: { carnie: 0 } }]
            };
            mockState.players.player1.lines.mid.push(unit);

            hasEngineFlagMock.mockImplementation((state, ent, flag) => {
                if (ent?.id === 'u_block' && flag === 'BLOCK_ACT') return true;
                return false;
            });

            const actions = getEntityAvailableActions(mockState, 'player1', 'u_block');
            expect(actions.some(a => a.abilityId === 'ab_manual')).toBe(false);
        });

        it('should NOT block non-MANUAL abilities (e.g., PLAY triggers) even if the BLOCK_ACT flag is present', () => {
            const card = {
                id: 'c_block', instanceId: 'c_block', type: 'unit', ownerId: 'player1', cost: 0,
                abilities: [
                    { abilityId: 'ab_manual_hand', trigger: 'MANUAL', passiveFlags: ['ACTIVATE_FROM_HAND'], cost: { carnie: 0 } },
                    { abilityId: 'ab_play', trigger: 'PLAY', cost: { carnie: 0 } }
                ]
            };
            mockState.players.player1.hand.push(card);

            hasEngineFlagMock.mockImplementation((state, ent, flag) => {
                if (ent?.id === 'c_block' && flag === 'BLOCK_ACT') return true;
                return false;
            });

            const actions = getEntityAvailableActions(mockState, 'player1', 'c_block');

            // The ON_PLAY or PLAY ability should still be fully available.
            expect(actions.some(a => a.abilityId === 'ab_play')).toBe(true);

            // The MANUAL ability activated from hand should be explicitly restricted.
            expect(actions.some(a => a.abilityId === 'ab_manual_hand')).toBe(false);
        });
    });

    describe('Hand Activation Filtering', () => {
        it('should hide MANUAL abilities in hand UNLESS they have ACTIVATE_FROM_HAND flag', () => {
            const unit = {
                id: 'u1', instanceId: 'u1', type: 'unit', ownerId: 'player1', cost: 0,
                abilities: [
                    { abilityId: 'ab_normal', trigger: 'MANUAL' },
                    { abilityId: 'ab_hand', trigger: 'MANUAL', passiveFlags: ['ACTIVATE_FROM_HAND'] }
                ]
            };
            mockState.players.player1.hand.push(unit);

            const actions = getEntityAvailableActions(mockState, 'player1', 'u1');

            expect(actions.some(a => a.abilityId === 'ab_normal')).toBe(false);
            expect(actions.some(a => a.abilityId === 'ab_hand')).toBe(true);
        });

        it('should completely omit the ability action if targets are required but 0 are valid', () => {
            const unit = {
                id: 'u1', instanceId: 'u1', type: 'unit', readiness: 1, acts: 1, ownerId: 'player1',
                abilities: [{
                    abilityId: 'ab_target', trigger: 'MANUAL',
                    activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'], alignment: ['ENEMY'] } }
                }]
            };
            mockState.players.player1.lines.mid.push(unit);

            const actions = getEntityAvailableActions(mockState, 'player1', 'u1');
            expect(actions.some(a => a.abilityId === 'ab_target')).toBe(false);
        });
    });

    describe('Play Triggers Zone Availability', () => {
        it('should make ON_PLAY abilities available when the entity is in the hand', () => {
            const card = {
                id: 'hand_card', instanceId: 'hand_card', type: 'unit', ownerId: 'player1', cost: 0,
                abilities: [{ abilityId: 'ab_on_play', trigger: 'ON_PLAY', cost: { carnie: 0 } }]
            };
            mockState.players.player1.hand.push(card);

            const actions = getEntityAvailableActions(mockState, 'player1', 'hand_card');
            expect(actions.some(a => a.abilityId === 'ab_on_play')).toBe(true);
        });

        it('should completely hide ON_PLAY abilities when the entity is on the board', () => {
            const unit = {
                id: 'board_unit', instanceId: 'board_unit', type: 'unit', ownerId: 'player1', readiness: 1, acts: 1,
                abilities: [{ abilityId: 'ab_on_play', trigger: 'ON_PLAY', cost: { carnie: 0 } }]
            };
            mockState.players.player1.lines.mid.push(unit);

            const actions = getEntityAvailableActions(mockState, 'player1', 'board_unit');

            // This should be false, as Play triggers are only relevant when cast from the hand
            expect(actions.some(a => a.abilityId === 'ab_on_play')).toBe(false);
        });
    });

    describe('Mandatory Plays', () => {
        it('should remove native_play if a mandatory PLAY trigger ability exists', () => {
            const card = {
                id: 'c1', instanceId: 'c1', type: 'unit', ownerId: 'player1', cost: 0,
                abilities: [{ abilityId: 'custom_play', name: 'Enter the Fray', trigger: 'ON_BE_PLAYED', cost: { carnie: 0 } }]
            };
            mockState.players.player1.hand.push(card);

            const actions = getEntityAvailableActions(mockState, 'player1', 'c1');

            expect(actions.some(a => a.abilityId === 'custom_play')).toBe(true);
            expect(actions.some(a => a.abilityId === 'native_play')).toBe(false);
        });

        it('should completely suppress native_play if a mandatory targeted ON_BE_PLAYED ability has no valid targets', () => {
            const strictTargetingCard = {
                id: 'c_strict', instanceId: 'c_strict', type: 'spell', ownerId: 'player1', cost: 0,
                abilities: [{
                    abilityId: 'strict_play', name: 'Targeted Destroy', trigger: 'ON_BE_PLAYED', cost: { carnie: 0 },
                    activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'], alignment: ['ENEMY'] } }
                }]
            };
            mockState.players.player1.hand.push(strictTargetingCard);

            // Ensure enemy field is empty
            mockState.players.player2.lines.mid = [];

            const actions = getEntityAvailableActions(mockState, 'player1', 'c_strict');

            // The ability itself shouldn't be available because there are no targets
            expect(actions.some(a => a.abilityId === 'strict_play')).toBe(false);

            // CRITICAL BUG FIX TEST: native_play should NOT be available as a fallback!
            expect(actions.some(a => a.abilityId === 'native_play')).toBe(false);

            // Thus, actions array should be completely empty (card is unplayable)
            expect(actions).toHaveLength(0);
        });

        it('should completely suppress native_play if a mandatory AUTO_ALL ON_BE_PLAYED ability has no valid targets', async () => {
            // Mock the engine so findEntitiesInScope returns an empty array (simulating no Gnomes on the board)
            const engineModule = await import('../../src/engine/index.js');
            engineModule.GameEngine.mockImplementationOnce(() => ({
                evaluateLogicTree: jest.fn(() => true),
                findEntitiesInScope: jest.fn(() => []) // Simulates finding 0 valid targets for the AUTO_ALL effect
            }));

            const autoTargetingCard = {
                id: 'c_auto_strict', instanceId: 'c_auto_strict', type: 'spell', ownerId: 'player1', cost: 0,
                abilities: [{
                    abilityId: 'strict_auto_play', name: 'Check Their Sleeves', trigger: 'ON_BE_PLAYED', cost: { carnie: 0 },
                    activation: { method: 'NONE' },
                    effects: [{
                        targetMethod: 'AUTO_ALL',
                        quickTargeting: { zones: ['FIELD'], entityType: ['UNIT'] },
                        logicTree: { type: 'group' }
                    }]
                }]
            };
            mockState.players.player1.hand.push(autoTargetingCard);

            const actions = getEntityAvailableActions(mockState, 'player1', 'c_auto_strict');

            // Neither the ability nor native_play should be available, freezing the card in hand
            expect(actions.some(a => a.abilityId === 'strict_auto_play')).toBe(false);
            expect(actions.some(a => a.abilityId === 'native_play')).toBe(false);
            expect(actions).toHaveLength(0);
        });
    });

    describe('100% Coverage Edge Cases', () => {
        it('should natively allow PLAY and PLAY_OPTIONAL abilities to target hidden (BLOCK_TARGETING) units', () => {
            const hiddenEnemy = { id: 'stealth_unit', instanceId: 'stealth_unit', type: 'unit', line: 'mid', ownerId: 'player2' };
            mockState.players.player2.lines.mid.push(hiddenEnemy);

            const playSpell = {
                id: 'spell_strike', instanceId: 'spell_strike', type: 'spell', ownerId: 'player1',
                abilities: [{
                    abilityId: 'ab_play_strike', trigger: 'ON_BE_PLAYED',
                    activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'], alignment: ['ENEMY'], entityType: ['UNIT'], ignoreBattlelines: true } }
                }]
            };
            mockState.players.player1.hand.push(playSpell);

            hasEngineFlagMock.mockImplementation((state, ent, flag) => {
                if (ent?.id === 'stealth_unit' && flag === 'BLOCK_TARGETING') return true;
                return false;
            });

            const targets = getValidAbilityTargets(mockState, 'player1', 'spell_strike', 'ab_play_strike');
            expect(targets).toHaveLength(1);
            expect(targets[0].id).toBe('stealth_unit');
        });
    });

    describe('Branch Coverage Corner Cases', () => {
        it('should strictly enforce FRIENDLY and ENEMY alignments', () => {
            const spell = {
                id: 's_align', instanceId: 's_align', type: 'spell', ownerId: 'player1',
                abilities: [
                    { abilityId: 'ab_f', trigger: 'ON_BE_PLAYED', activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'], alignment: ['FRIENDLY'] } } },
                    { abilityId: 'ab_e', trigger: 'ON_BE_PLAYED', activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'], alignment: ['ENEMY'] } } }
                ]
            };
            mockState.players.player1.hand.push(spell);
            mockState.players.player1.lines.mid.push({ id: 'friend', instanceId: 'friend', type: 'unit', ownerId: 'player1' });
            mockState.players.player2.lines.mid.push({ id: 'enemy', instanceId: 'enemy', type: 'unit', ownerId: 'player2' });

            const targetsF = getValidAbilityTargets(mockState, 'player1', 's_align', 'ab_f');
            expect(targetsF.some(t => t.id === 'enemy')).toBe(false);

            const targetsE = getValidAbilityTargets(mockState, 'player1', 's_align', 'ab_e');
            expect(targetsE.some(t => t.id === 'friend')).toBe(false);
        });

        it('should properly escalate power and tribeAmount costs', () => {
            const escalatingUnit = {
                id: 'esc_unit', instanceId: 'esc_unit', type: 'unit', ownerId: 'player1', power: 1, readiness: 1, acts: 1,
                lifetimeAbilityUses: { 'ab_power': 1, 'ab_tribe': 1 },
                abilities: [
                    { abilityId: 'ab_power', trigger: 'MANUAL', cost: { power: 1, escalates: 1 } },
                    { abilityId: 'ab_tribe', trigger: 'MANUAL', cost: { tribeAmount: 1, escalates: 1 } }
                ]
            };
            mockState.players.player1.lines.mid.push(escalatingUnit);

            const actions = getEntityAvailableActions(mockState, 'player1', 'esc_unit');
            expect(actions.some(a => a.abilityId === 'ab_power')).toBe(false);
            expect(actions.some(a => a.abilityId === 'ab_tribe')).toBe(false);
        });
    });

    describe('Missing Exhaustive Edge Cases', () => {
        it('should hide native_attack if the unit has 0 readiness', () => {
            const exhaustedUnit = { id: 'ex_u', instanceId: 'ex_u', type: 'unit', ownerId: 'player1', strength: 2, readiness: 0 };
            mockState.players.player1.lines.mid.push(exhaustedUnit);
            mockState.players.player2.lines.mid.push({ id: 'target', instanceId: 'target', line: 'mid' });

            const actions = getEntityAvailableActions(mockState, 'player1', 'ex_u');
            expect(actions.some(a => a.type === 'ATTACK')).toBe(false);
        });

        it('should find valid ability targets sitting inside piles (Discard/Deck/Hand)', () => {
            const spell = {
                id: 'revive_spell', instanceId: 'revive_spell', type: 'spell', ownerId: 'player1',
                abilities: [{
                    abilityId: 'ab_revive', trigger: 'ON_BE_PLAYED',
                    activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['DISCARD', 'DECK'], alignment: ['FRIENDLY'] } }
                }]
            };
            mockState.players.player1.hand.push(spell);

            const discardUnit = { id: 'd_unit', instanceId: 'd_unit', ownerId: 'player1' };
            const deckUnit = { id: 'deck_unit', instanceId: 'deck_unit', ownerId: 'player1' };

            mockState.players.player1.discard.push(discardUnit);
            mockState.players.player1.deck.push(deckUnit);

            const targets = getValidAbilityTargets(mockState, 'player1', 'revive_spell', 'ab_revive');
            expect(targets).toHaveLength(2);
            expect(targets.some(t => t.id === 'd_unit')).toBe(true);
            expect(targets.some(t => t.id === 'deck_unit')).toBe(true);
        });

        it('should exempt Boons from physical battleline blocking', () => {
            const spell = {
                id: 'boon_spell', instanceId: 'boon_spell', type: 'spell', ownerId: 'player1',
                abilities: [{
                    abilityId: 'ab_boon_target', trigger: 'MANUAL',
                    activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'], alignment: ['ENEMY'], entityType: ['UNIT', 'BOON'], ignoreBattlelines: false } }
                }]
            };
            mockState.players.player1.hand.push(spell);

            // Taunt is blocking the backline
            mockState.players.player2.lines.taunt.push({ id: 'taunt_u', instanceId: 'taunt_u', type: 'unit', ownerId: 'player2' });

            // Unit in backline should be blocked, but Boon in backline should be targetable!
            mockState.players.player2.lines.back.push({ id: 'back_u', instanceId: 'back_u', type: 'unit', ownerId: 'player2' });
            mockState.players.player2.lines.back.push({ id: 'back_boon', instanceId: 'back_boon', type: 'boon', ownerId: 'player2' });

            const targets = getValidAbilityTargets(mockState, 'player1', 'boon_spell', 'ab_boon_target');

            expect(targets.some(t => t.id === 'taunt_u')).toBe(true); // Taunt is valid
            expect(targets.some(t => t.id === 'back_boon')).toBe(true); // Boon bypasses battlelines
            expect(targets.some(t => t.id === 'back_u')).toBe(false); // Normal unit is blocked
        });

        it('should reject targets if checkSpecificLogicValidity fails via Logic Tree', async () => {
            // Un-mock evaluateLogicTree to return false specifically for this test
            const engineModule = await import('../../src/engine/index.js');
            engineModule.GameEngine.mockImplementationOnce(() => ({
                evaluateLogicTree: jest.fn(() => false) // FAILS the logic tree check
            }));

            const conditionalSpell = {
                id: 'cond_spell', instanceId: 'cond_spell', type: 'spell', ownerId: 'player1',
                abilities: [{
                    abilityId: 'ab_cond', trigger: 'ON_BE_PLAYED',
                    activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'] }, logicTree: { type: 'group' } }
                }]
            };
            mockState.players.player1.hand.push(conditionalSpell);
            mockState.players.player2.lines.mid.push({ id: 'target_u', instanceId: 'target_u', ownerId: 'player2' });

            const targets = getValidAbilityTargets(mockState, 'player1', 'cond_spell', 'ab_cond');
            expect(targets).toHaveLength(0); // Should be completely empty because Logic Tree rejected it
        });
    });

    describe('New Features & Branch Coverage', () => {
        describe('Buff and Debuff Card Types (CARD_TYPES enum)', () => {
            it('should correctly filter targets when BUFF and DEBUFF are specified in entityType', () => {
                const buffTarget = { id: 'buff_1', instanceId: 'buff_1', type: 'buff', line: 'mid', ownerId: 'player2' };
                const debuffTarget = { id: 'debuff_1', instanceId: 'debuff_1', type: 'debuff', line: 'mid', ownerId: 'player2' };
                const unitTarget = { id: 'unit_1', instanceId: 'unit_1', type: 'unit', line: 'mid', ownerId: 'player2' };

                mockState.players.player2.lines.mid.push(buffTarget, debuffTarget, unitTarget);

                const spell = {
                    id: 'spell_types', instanceId: 'spell_types', type: 'spell', ownerId: 'player1',
                    abilities: [{
                        abilityId: 'ab_types', trigger: 'MANUAL',
                        activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'], entityType: ['BUFF', 'DEBUFF'] } }
                    }]
                };
                mockState.players.player1.lines.mid.push(spell);

                const targets = getValidAbilityTargets(mockState, 'player1', 'spell_types', 'ab_types');

                expect(targets).toHaveLength(2);
                expect(targets.some(t => t.id === 'buff_1')).toBe(true);
                expect(targets.some(t => t.id === 'debuff_1')).toBe(true);
                expect(targets.some(t => t.id === 'unit_1')).toBe(false);
            });
        });

        describe('AutoCasting and Selectable Play Actions', () => {
            it('should retain native_play if all ON_BE_PLAYED abilities are auto-cast', async () => {
                // Assuming utils.isAutoCast returns true for abilities with autoCast: true
                const utilsModule = await import('../../src/engine/utils.js');
                if (!jest.isMockFunction(utilsModule.isAutoCast)) {
                    utilsModule.isAutoCast = jest.fn((ab) => !!ab.autoCast);
                } else {
                    utilsModule.isAutoCast.mockImplementation((ab) => !!ab.autoCast);
                }

                const autoCard = {
                    id: 'auto_c1', instanceId: 'auto_c1', type: 'unit', ownerId: 'player1', cost: 0,
                    abilities: [{ abilityId: 'auto_ab', trigger: 'ON_BE_PLAYED', autoCast: true, cost: 0 }]
                };
                mockState.players.player1.hand.push(autoCard);

                const actions = getEntityAvailableActions(mockState, 'player1', 'auto_c1');

                // native_play should remain because there are no selectable ON_BE_PLAYED replacements
                expect(actions.some(a => a.abilityId === 'native_play')).toBe(true);
            });

            it('should remove native_play if at least one ON_BE_PLAYED ability is selectable (not auto-cast)', async () => {
                const utilsModule = await import('../../src/engine/utils.js');
                if (jest.isMockFunction(utilsModule.isAutoCast)) {
                    utilsModule.isAutoCast.mockImplementation((ab) => !!ab.autoCast);
                }

                const selectableCard = {
                    id: 'sel_c1', instanceId: 'sel_c1', type: 'unit', ownerId: 'player1', cost: 0,
                    abilities: [
                        { abilityId: 'auto_ab', trigger: 'ON_BE_PLAYED', autoCast: true, cost: 0 },
                        { abilityId: 'sel_ab', trigger: 'ON_BE_PLAYED', autoCast: false, cost: 0, activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'] } } }
                    ]
                };
                mockState.players.player1.hand.push(selectableCard);
                mockState.players.player2.lines.mid.push({ id: 't1', instanceId: 't1', ownerId: 'player2' }); // Provide valid target

                const actions = getEntityAvailableActions(mockState, 'player1', 'sel_c1');

                expect(actions.some(a => a.abilityId === 'sel_ab')).toBe(true);
                expect(actions.some(a => a.abilityId === 'native_play')).toBe(false);
            });
        });

        describe('Readiness Floors & Stat Costs', () => {
            it('should reject a same-type target when TRANSFORM is a cost', () => {
                const transformSpell = {
                    id: 'transform_cost_spell',
                    instanceId: 'transform_cost_spell',
                    type: 'spell',
                    ownerId: 'player1',
                    abilities: [{
                        abilityId: 'ab_transform_cost',
                        trigger: 'ON_BE_PLAYED',
                        activation: {
                            method: 'PLAYER_CHOICE',
                            quickTargeting: { zones: ['FIELD'], entityType: ['UNIT'] }
                        },
                        effects: [{
                            targetMethod: 'SAME_AS_ACTIVATION',
                            payloads: [{ type: 'TRANSFORM', cardId: 'target_card', isCost: true }]
                        }]
                    }]
                };
                const alreadyTargetType = {
                    id: 'target_card',
                    instanceId: 'already_target_type',
                    type: 'unit',
                    line: 'mid',
                    ownerId: 'player1'
                };
                const otherType = {
                    id: 'other_card',
                    instanceId: 'other_type',
                    type: 'unit',
                    line: 'mid',
                    ownerId: 'player1'
                };
                mockState.catalog = [{ id: 'target_card', name: 'Target Unit', type: 'unit' }];
                mockState.players.player1.hand.push(transformSpell);
                mockState.players.player1.lines.mid.push(alreadyTargetType, otherType);

                const targets = getValidAbilityTargets(mockState, 'player1', transformSpell.id, 'ab_transform_cost');

                expect(targets.map(target => target.id)).toEqual([otherType.instanceId]);
            });

            it('should allow tireless units at 0 to pay readiness costs but reject ordinary units at -1', () => {
                const readinessCostSpell = {
                    id: 'readiness_cost_spell', instanceId: 'readiness_cost_spell', type: 'spell', ownerId: 'player1',
                    abilities: [{
                        abilityId: 'ab_readiness_cost', trigger: 'ON_BE_PLAYED',
                        activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'], entityType: ['UNIT'] } },
                        effects: [{
                            targetMethod: 'SAME_AS_ACTIVATION',
                            payloads: [{ isCost: true, type: 'SET_STAT', stat: 'readiness', amount: -1 }]
                        }]
                    }]
                };
                mockState.players.player1.hand.push(readinessCostSpell);

                const tirelessExhausted = {
                    id: 't_tireless_exhausted', instanceId: 't_tireless_exhausted', type: 'unit', line: 'mid', ownerId: 'player1', readiness: 0,
                    abilities: [{ abilityId: 'ab_tireless_exhausted', passiveFlags: ['TIRELESS'] }]
                };
                const ordinaryExhausted = {
                    id: 't_ordinary_exhausted', instanceId: 't_ordinary_exhausted', type: 'unit', line: 'mid', ownerId: 'player1', readiness: 0
                };
                const ordinaryUnready = {
                    id: 't_ordinary_unready', instanceId: 't_ordinary_unready', type: 'unit', line: 'mid', ownerId: 'player1', readiness: -1
                };
                mockState.players.player1.lines.mid.push(tirelessExhausted, ordinaryExhausted, ordinaryUnready);

                const targets = getValidAbilityTargets(mockState, 'player1', 'readiness_cost_spell', 'ab_readiness_cost');

                expect(targets.map(target => target.id)).toEqual([
                    't_tireless_exhausted',
                    't_ordinary_exhausted'
                ]);
            });

            it('should block abilities that would SET readiness to a cost amount where current readiness is already <= amount', () => {
                const setStatSpell = {
                    id: 'set_spell', instanceId: 'set_spell', type: 'spell', ownerId: 'player1',
                    abilities: [{
                        abilityId: 'ab_set', trigger: 'ON_BE_PLAYED',
                        activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'], entityType: ['UNIT'] } },
                        effects: [{ targetMethod: 'SAME_AS_ACTIVATION', payloads: [{ isCost: true, type: 'SET_STAT', stat: 'readiness', amount: 0 }] }]
                    }]
                };
                mockState.players.player1.hand.push(setStatSpell);

                // Valid target has readiness 1 (can be reduced to 0). Invalid has readiness 0 (already <= 0).
                const validTarget = { id: 't_readiness_1', instanceId: 't_readiness_1', type: 'unit', line: 'mid', ownerId: 'player1', readiness: 1 };
                const invalidTarget = { id: 't_readiness_0', instanceId: 't_readiness_0', type: 'unit', line: 'mid', ownerId: 'player1', readiness: 0 };

                mockState.players.player1.lines.mid.push(validTarget, invalidTarget);

                const targets = getValidAbilityTargets(mockState, 'player1', 'set_spell', 'ab_set');

                expect(targets).toHaveLength(1);
                expect(targets[0].id).toBe('t_readiness_1');
            });

            it.each([
                ['health', 'MODIFY_STAT', -1],
                ['strength', 'MODIFY_STAT', -1],
                ['health', 'SET_STAT', 0],
                ['strength', 'SET_STAT', 0]
            ])('should reject targets already at 0 %s for %s costs', (stat, type, amount) => {
                const statCostSpell = {
                    id: `cost_${stat}_${type.toLowerCase()}`,
                    instanceId: `cost_${stat}_${type.toLowerCase()}`,
                    type: 'spell',
                    ownerId: 'player1',
                    abilities: [{
                        abilityId: 'ab_stat_cost',
                        trigger: 'ON_BE_PLAYED',
                        activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'], entityType: ['UNIT'] } },
                        effects: [{
                            targetMethod: 'SAME_AS_ACTIVATION',
                            payloads: [{ isCost: true, type, stat, amount }]
                        }]
                    }]
                };
                mockState.players.player1.hand.push(statCostSpell);

                const validTarget = {
                    id: `t_${stat}_positive`,
                    instanceId: `t_${stat}_positive`,
                    type: 'unit',
                    line: 'mid',
                    ownerId: 'player1',
                    [stat]: 2
                };
                const invalidTarget = {
                    id: `t_${stat}_zero`,
                    instanceId: `t_${stat}_zero`,
                    type: 'unit',
                    line: 'mid',
                    ownerId: 'player1',
                    [stat]: 0
                };
                mockState.players.player1.lines.mid.push(validTarget, invalidTarget);

                const targets = getValidAbilityTargets(mockState, 'player1', statCostSpell.id, 'ab_stat_cost');

                expect(targets.map(target => target.id)).toEqual([validTarget.id]);
            });
        });

        describe('Event Blocking & Missing Valid Targets', () => {
            it('should allow free actions even when their cooldown group has been used', () => {
                const freeActionUnit = {
                    id: 'u_free', instanceId: 'u_free', type: 'unit', readiness: 1, acts: { innate: true }, ownerId: 'player1',
                    abilities: [{ abilityId: 'ab_free', trigger: 'MANUAL', cost: { freeAction: true } }]
                };
                mockState.players.player1.lines.mid.push(freeActionUnit);

                const actions = getEntityAvailableActions(mockState, 'player1', 'u_free');
                expect(actions.some(a => a.abilityId === 'ab_free')).toBe(true);
            });

            it('allows one action from each independent cooldown group', () => {
                const unit = {
                    id: 'u_groups', instanceId: 'u_groups', type: 'unit', readiness: 1, acts: { innate: true }, ownerId: 'player1',
                    abilities: [
                        { abilityId: 'ab_innate', trigger: 'MANUAL' },
                        { abilityId: 'ab_bonus', trigger: 'MANUAL', origin: 'bonus' },
                        { abilityId: 'ab_custom', trigger: 'MANUAL', origin: 'bonus', cooldownGroup: 'ultimate' },
                        { abilityId: 'ab_attack', trigger: 'MANUAL', origin: 'innate', effects: [{ targetMethod: 'SELF', payloads: [{ type: 'ATTACK' }] }] }
                    ]
                };
                mockState.players.player1.lines.mid.push(unit);

                let actions = getEntityAvailableActions(mockState, 'player1', 'u_groups');
                expect(actions.some(action => action.abilityId === 'ab_innate')).toBe(false);
                expect(actions.some(action => action.abilityId === 'ab_bonus')).toBe(true);
                expect(actions.some(action => action.abilityId === 'ab_custom')).toBe(true);
                expect(actions.some(action => action.abilityId === 'ab_attack')).toBe(true);

                unit.acts.bonus = true;
                actions = getEntityAvailableActions(mockState, 'player1', 'u_groups');
                expect(actions.some(action => action.abilityId === 'ab_bonus')).toBe(false);
                expect(actions.some(action => action.abilityId === 'ab_custom')).toBe(true);
            });

            it('shares Unique by abilityId and keeps Unique+ instance-specific', () => {
                const uniqueOne = { abilityId: 'ab_shared', instanceId: 'ab_shared_1', trigger: 'MANUAL', cooldownGroup: 'Unique' };
                const uniqueTwo = { abilityId: 'ab_shared', instanceId: 'ab_shared_2', trigger: 'MANUAL', cooldownGroup: 'Unique' };
                const uniquePlusOne = { abilityId: 'ab_first', instanceId: 'ab_first_instance', trigger: 'MANUAL', cooldownGroup: 'Unique+' };
                const uniquePlusTwo = { abilityId: 'ab_second', instanceId: 'ab_second_instance', trigger: 'MANUAL', cooldownGroup: 'Unique+' };
                const unit = {
                    id: 'u_unique',
                    instanceId: 'u_unique',
                    type: 'unit',
                    readiness: 1,
                    ownerId: 'player1',
                    abilities: [uniqueOne, uniqueTwo, uniquePlusOne, uniquePlusTwo]
                };
                unit.acts = { [actualUtils.getAbilityCooldownGroup(uniqueOne)]: true };
                mockState.players.player1.lines.mid.push(unit);

                let actions = getEntityAvailableActions(mockState, 'player1', 'u_unique');
                expect(actions.some(action => action.abilityId === 'ab_shared')).toBe(false);
                expect(actions.some(action => action.abilityId === 'ab_first')).toBe(true);
                expect(actions.some(action => action.abilityId === 'ab_second')).toBe(true);

                unit.acts[actualUtils.getAbilityCooldownGroup(uniquePlusOne)] = true;
                actions = getEntityAvailableActions(mockState, 'player1', 'u_unique');
                expect(actions.some(action => action.abilityId === 'ab_first')).toBe(false);
                expect(actions.some(action => action.abilityId === 'ab_second')).toBe(true);
            });

            it('should block manual ability events completely if it requires targets but no valid targets exist', () => {
                const targetingUnit = {
                    id: 'u_target', instanceId: 'u_target', type: 'unit', readiness: 1, acts: 1, ownerId: 'player1',
                    abilities: [{
                        abilityId: 'ab_requires_target', trigger: 'MANUAL',
                        activation: { method: 'PLAYER_CHOICE', quickTargeting: { zones: ['FIELD'], alignment: ['ENEMY'] } }
                    }]
                };
                mockState.players.player1.lines.mid.push(targetingUnit);

                // Player 2 field is empty, so no valid enemy targets exist
                mockState.players.player2.lines.mid = [];

                const actions = getEntityAvailableActions(mockState, 'player1', 'u_target');
                expect(actions.some(a => a.abilityId === 'ab_requires_target')).toBe(false);
            });

            it('should block manual ability events completely if it requires targets but no valid AUTO targets exist', () => {
                const targetingUnit = {
                    id: 'u_target', instanceId: 'u_target', type: 'unit', readiness: 1, acts: 1, ownerId: 'player1',
                    abilities: [{
                        abilityId: 'ab_requires_target', trigger: 'MANUAL',
                        activation: { method: 'NONE' },
                        effects: [
                            {
                                "payloads": [
                                    {
                                        "isCost": true,
                                        "duration": "INSTANT",
                                        "type": "DISCARD"
                                    }
                                ],
                                "targetMethod": "AUTO_FIRST",
                                "quickTargeting": {
                                    "alignment": [
                                        "FRIENDLY"
                                    ],
                                    "zones": [
                                        "DECK"
                                    ],
                                    "entityType": [
                                        "UNIT"
                                    ],
                                    "ignoreBattlelines": false
                                },
                                "targetCount": 1
                            }
                        ]
                    }]
                };
                mockState.players.player1.lines.mid.push(targetingUnit);

                // Player 1 deck is empty, so no valid friendly auto targets exist
                mockState.players.player1.deck = [];

                const actions = getEntityAvailableActions(mockState, 'player1', 'u_target');
                expect(actions.some(a => a.abilityId === 'ab_requires_target')).toBe(false);
            });

            it('should block manual abilities with activation method NONE if the activation logic tree fails', async () => {
                // We need to mock evaluateLogicTree to return false when evaluating the activation logic tree
                const engineModule = await import('../../src/engine/index.js');
                engineModule.GameEngine.mockImplementationOnce(() => ({
                    evaluateLogicTree: jest.fn((tree) => {
                        // Return false specifically for the activation condition check
                        if (tree && tree.isActivationCondition) return false;
                        return true;
                    }),
                    findEntitiesInScope: jest.fn(() => [{ id: 'auto_target' }]) // ensure target is found so it doesn't fail on target checks
                }));

                const condUnit = {
                    id: 'u_cond', instanceId: 'u_cond', type: 'unit', readiness: 1, acts: 1, ownerId: 'player1',
                    abilities: [{
                        abilityId: 'ab_requires_cond', trigger: 'MANUAL',
                        activation: {
                            method: 'NONE',
                            logicTree: { type: 'group', isActivationCondition: true } // Marker for the mock
                        },
                        effects: [{
                            targetMethod: 'AUTO_FIRST',
                            quickTargeting: { zones: ['FIELD'], alignment: ['ENEMY'] }
                        }]
                    }]
                };

                mockState.players.player1.lines.mid.push(condUnit);
                mockState.players.player2.lines.mid.push({ id: 'enemy', instanceId: 'enemy', ownerId: 'player2' }); // valid target

                const actions = getEntityAvailableActions(mockState, 'player1', 'u_cond');
                // The action should not be available because the activation logic tree evaluated to false
                expect(actions.some(a => a.abilityId === 'ab_requires_cond')).toBe(false);
            });
        });
    });

    describe('targeting.js core logic: Battleline Enforcement (getBattlelineTargets)', () => {
        let mockState;
        let attacker;

        beforeEach(() => {
            attacker = { id: 'attacker_1', instanceId: 'a1', type: 'unit' };
            mockState = {
                players: {
                    player1: { id: 'player1', lines: { front: [attacker] } },
                    player2: {
                        id: 'player2',
                        lines: {
                            taunt: [], sideline: [], front: [], mid: [], back: [], sheltered: [], bodyguard: [],
                            avatar: [{ id: 'p2_avatar', instanceId: 'av2', type: 'avatar' }]
                        }
                    }
                },
                equator: []
            };
        });

        it('should target the avatar if no other defenders exist', () => {
            const targets = getValidAttackTargets(mockState, 'player1', attacker);
            expect(targets).toHaveLength(1);
            expect(targets[0].id).toBe('av2');
        });

        it('should allow Taunt to strictly shield ALL lines, including the Sideline', () => {
            mockState.players.player2.lines.taunt.push({ id: 'taunt_unit', instanceId: 't1' });
            mockState.players.player2.lines.front.push({ id: 'front_unit', instanceId: 'f1' });
            mockState.players.player2.lines.sideline.push({ id: 'side_unit', instanceId: 's1' });

            const targets = getValidAttackTargets(mockState, 'player1', attacker);

            // Taunt is a hard shield. ONLY the taunt unit should be targetable.
            expect(targets).toHaveLength(1);
            expect(targets.some(t => t.id === 't1')).toBe(true);

            // Both front and sideline MUST be shielded
            expect(targets.some(t => t.id === 's1')).toBe(false);
            expect(targets.some(t => t.id === 'f1')).toBe(false);
        });

        it('should target Front line and shield Mid/Back/Sheltered', () => {
            mockState.players.player2.lines.front.push({ id: 'front_unit', instanceId: 'f1' });
            mockState.players.player2.lines.mid.push({ id: 'mid_unit', instanceId: 'm1' });
            mockState.players.player2.lines.back.push({ id: 'back_unit', instanceId: 'b1' });

            const targets = getValidAttackTargets(mockState, 'player1', attacker);

            // Front and Sideline are both valid if Sideline exists, let's test without Sideline first
            expect(targets).toHaveLength(2); // Front unit + Avatar
            expect(targets.some(t => t.id === 'f1')).toBe(true);
            expect(targets.some(t => t.id === 'av2')).toBe(true);
            expect(targets.some(t => t.id === 'm1')).toBe(false); // Shielded
        });

        it('should use Bodyguard to shield the Avatar', () => {
            mockState.players.player2.lines.back.push({ id: 'back_unit', instanceId: 'b1' });
            mockState.players.player2.lines.bodyguard.push({ id: 'guard_unit', instanceId: 'g1' });

            const targets = getValidAttackTargets(mockState, 'player1', attacker);

            // Breaks on 'back'. Then checks bodyguard. Bodyguard shields avatar.
            expect(targets).toHaveLength(2);
            expect(targets.some(t => t.id === 'b1')).toBe(true);
            expect(targets.some(t => t.id === 'g1')).toBe(true);
            expect(targets.some(t => t.id === 'av2')).toBe(false); // Avatar is successfully shielded!
        });

        it('should always allow Sideline units to be targeted alongside the active frontline', () => {
            mockState.players.player2.lines.mid.push({ id: 'mid_unit', instanceId: 'm1' });
            mockState.players.player2.lines.sideline.push({ id: 'side_unit', instanceId: 's1' });

            const targets = getValidAttackTargets(mockState, 'player1', attacker);

            // Mid is the active line. Sideline is always appended. Avatar is also appended.
            expect(targets).toHaveLength(3);
            expect(targets.some(t => t.id === 'm1')).toBe(true);
            expect(targets.some(t => t.id === 's1')).toBe(true);
            expect(targets.some(t => t.id === 'av2')).toBe(true);
        });

        it('should allow Perception (IGNORE_BLOCK_TARGETING) to target hidden units without bypassing physical battlelines like Taunt', () => {
            // Setup 1: Stealth in front, Normal in mid
            mockState.players.player2.lines.front.push({ id: 'hidden_front', instanceId: 'h1' });
            mockState.players.player2.lines.mid.push({ id: 'normal_mid', instanceId: 'm1' });

            // Give attacker Perception
            attacker.abilities = [{ passiveFlags: ['IGNORE_BLOCK_TARGETING'] }];

            // We need to properly mock hasEngineFlag for this specific test
            hasEngineFlagMock.mockImplementation((state, ent, flag) => {
                if (ent?.id === 'hidden_front' && flag === 'BLOCK_TARGETING') return true;
                if (ent?.id === 'attacker_1' && flag === 'IGNORE_BLOCK_TARGETING') return true;
                return false;
            });

            let targets = getValidAttackTargets(mockState, 'player1', attacker);

            // Without perception: 'hidden_front' is invisible, so 'normal_mid' is exposed.
            // With perception: 'hidden_front' is visible, shielding 'normal_mid'.
            // Merging them means the attacker can validly strike BOTH!
            expect(targets).toHaveLength(3); // +1 for the Avatar
            expect(targets.some(t => t.id === 'h1')).toBe(true);
            expect(targets.some(t => t.id === 'm1')).toBe(true);
            expect(targets.some(t => t.id === 'av2')).toBe(true);

            // Setup 2: Add a Taunt
            mockState.players.player2.lines.taunt.push({ id: 'taunt_unit', instanceId: 't1' });
            targets = getValidAttackTargets(mockState, 'player1', attacker);

            // Taunt is a physical barrier. Perception only counters stealth, so Taunt blocks everything!
            expect(targets).toHaveLength(1);
            expect(targets[0].id).toBe('t1');
        });
    });
});