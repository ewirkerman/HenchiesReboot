/**
 * src/engine/utils.js
 * Shared utilities and helpers for the Henchies 2 Game Engine.
 */

import { generateId } from './prandom.js';

export const CARD_CATALOG = []; // Will be hydrated by deckbuilder/firebase

export const GLOBAL_UNDO_POLICY = 'ALLOWED'; // Options: 'ALLOWED', 'FORCED_ON', 'FORCED_OFF'

export const TRAITS = [];
export const LINES = ['taunt', 'bodyguard', 'avatar', 'front', 'mid', 'back', 'sheltered', 'sideline'];
export const FIELD_ZONES = ['front', 'mid', 'back', 'sheltered', 'sideline', 'taunt', 'bodyguard', 'avatar', 'equator'];

const TRACKED_COOLDOWN_TYPES = new Set(['unit', 'avatar', 'equipment', 'artifact']);
const PILES = ['hand', 'deck', 'discard', 'banish'];
const DEFAULT_PLAYERS = ['player1', 'player2'];
const LINES_ZONES_SET = new Set(LINES);
const BOARD_ZONES_SET = new Set([...LINES, 'equator']);
const PILES_ZONES_SET = new Set(PILES);
const ALL_ZONES_SET = new Set([...LINES, ...PILES, 'equator']);

const ABILITY_CATALOG_CACHE = new WeakMap();
const TRIBE_CATALOG_CACHE = new WeakMap();
const IGNORE_FLAG_CACHE = new Map();

export function getCatalogAbilityMap(abilityCatalog) {
    if (!Array.isArray(abilityCatalog)) return null;
    let entry = ABILITY_CATALOG_CACHE.get(abilityCatalog);
    if (!entry) {
        const byId = new Map();
        const byLowerName = new Map();
        for (let i = 0; i < abilityCatalog.length; i++) {
            const ab = abilityCatalog[i];
            if (!ab) continue;
            if (ab.abilityId) byId.set(ab.abilityId, ab);
            if (ab.name) byLowerName.set(ab.name.toLowerCase(), ab);
        }
        entry = { byId, byLowerName };
        ABILITY_CATALOG_CACHE.set(abilityCatalog, entry);
    }
    return entry;
}

export function getCatalogTribeMap(tribeCatalog) {
    if (!Array.isArray(tribeCatalog)) return null;
    let map = TRIBE_CATALOG_CACHE.get(tribeCatalog);
    if (!map) {
        map = new Map();
        for (let i = 0; i < tribeCatalog.length; i++) {
            const tc = tribeCatalog[i];
            if (!tc) continue;
            if (tc.id) map.set(tc.id.toLowerCase(), tc);
            if (tc.name) map.set(tc.name.toLowerCase(), tc);
        }
        TRIBE_CATALOG_CACHE.set(tribeCatalog, map);
    }
    return map;
}

/**
 * Resolves an ability definition by `abilityId`, `instanceId`, or case-insensitive `name`.
 * Checks `target.abilities` first, then uses the O(1) `WeakMap`-cached `state.abilityCatalog`
 * index (or object map), falling back to live/unplayed Avatars in headless simulations.
 */
export function lookupCatalogAbility(state, abilityId, target = null) {
    if (!abilityId) return null;
    const needle = String(abilityId).toLowerCase();

    const findInList = (list) => {
        if (!Array.isArray(list)) return null;
        for (let i = 0; i < list.length; i++) {
            const ab = list[i];
            if (
                ab &&
                (ab.abilityId === abilityId ||
                    ab.instanceId === abilityId ||
                    (ab.name && ab.name.toLowerCase() === needle))
            ) {
                return ab;
            }
        }
        return null;
    };

    const onTarget = findInList(target?.abilities);
    if (onTarget) return onTarget;

    if (state?.abilityCatalog) {
        if (Array.isArray(state.abilityCatalog)) {
            const catIndex = getCatalogAbilityMap(state.abilityCatalog);
            const indexed = catIndex
                ? (catIndex.byId.get(abilityId) || catIndex.byLowerName.get(needle))
                : null;
            if (indexed) return indexed;
        } else if (typeof state.abilityCatalog === 'object' && state.abilityCatalog[abilityId]) {
            return state.abilityCatalog[abilityId];
        }
    }

    if (state?.players) {
        for (const pid of Object.keys(state.players)) {
            const av = getAvatar(state, pid) || state.players[pid]?.unplayedAvatar;
            const found = findInList(av?.abilities);
            if (found) return found;
        }
    }

    return null;
}

/**
 * Resolves a numeric payload magnitude according to the card/ability DSL,
 * honoring `amountIsX` / `ability.paramX` before falling back to `amount`/`value`/`damage`/`delta`.
 */
export function resolvePayloadAmount(payload, ability = null) {
    if (!payload || typeof payload !== 'object') return 0;
    if (payload.amountIsX && ability?.paramX !== undefined && ability?.paramX !== null) {
        const x = Number(ability.paramX);
        return Number.isFinite(x) ? x : 0;
    }
    const raw = Number(payload.amount ?? payload.value ?? payload.damage ?? payload.delta);
    return Number.isFinite(raw) ? raw : 0;
}

/**
 * Fast O(board) lookup returning which battleline (`LINES`) `target` occupies on `player`,
 * or `null` if `target` is not currently on `player.lines`.
 */
export function getEntityBoardLine(player, target) {
    if (!player?.lines || !target) return null;
    const targetId = target.instanceId || target.id;
    for (let li = 0; li < LINES.length; li++) {
        const lineName = LINES[li];
        const units = player.lines[lineName];
        if (!Array.isArray(units)) continue;
        for (let i = 0; i < units.length; i++) {
            const u = units[i];
            if (u === target || (targetId && (u?.instanceId === targetId || u?.id === targetId))) {
                return lineName;
            }
        }
    }
    return null;
}

/**
 * Counts live non-avatar units across the specified battleline keys on `player`.
 */
export function countNonAvatarUnitsInLines(player, lineKeys) {
    if (!player?.lines || !Array.isArray(lineKeys)) return 0;
    let count = 0;
    for (let k = 0; k < lineKeys.length; k++) {
        const units = player.lines[lineKeys[k]];
        if (!Array.isArray(units)) continue;
        for (let i = 0; i < units.length; i++) {
            if (units[i] && units[i].type !== 'avatar') count++;
        }
    }
    return count;
}

export function isFieldZone(zone) {
    if (!zone) return false;
    return FIELD_ZONES.includes(String(zone).toLowerCase());
}

export class Card { }
export class UnitInstance { }
export class Avatar { }

function drawCandidatesAreEquivalent(candidates, state) {
    if (candidates.length < 2) return true;

    const normalize = (value, isRoot = false) => {
        if (Array.isArray(value)) return value.map(item => normalize(item));
        if (!value || typeof value !== 'object') return value;

        return Object.fromEntries(
            Object.keys(value)
                .filter(key => key !== 'instanceId' && !(isRoot && key === 'readiness'))
                .sort()
                .map(key => [key, normalize(value[key])])
        );
    };

    const signature = candidate => JSON.stringify({
        entity: normalize(candidate, true),
        abilityUses: (candidate.abilities || []).map(ability => state?.abilityUses?.[ability.instanceId] || 0)
    });
    const firstCandidate = signature(candidates[0]);
    return candidates.every(candidate => signature(candidate) === firstCandidate);
}

export function isUndoable(state, ability, context = {}) {
    if (state && state.status === 'finished') return false;
    if (!ability) return true;

    const logicTreeIsUndoable = (node) => {
        if (!node) return true;
        if (node.type === 'condition' && node.attribute === 'customScript' && node.undoSafe === false) return false;
        return !Array.isArray(node.children) || node.children.every(logicTreeIsUndoable);
    };

    const randomGroupIsUndoable = (group, parentPayload = null) => {
        if (!group.payloads?.length) return true;
        const candidateCount = context.getRandomTargetCount?.(group, parentPayload);
        return candidateCount === 0 || candidateCount === 1;
    };

    const payloadsAreUndoable = (payloads, group, drawTargetGroup = group) => {
        for (const payload of payloads || []) {
            const nestedGroup = payload.nestedGroup;
            if (['SHUFFLE', 'MILL', 'TOP_DECK'].includes(payload.type)) return false;
            if (payload.type === 'CUSTOM_SCRIPT' && payload.undoSafe !== true) return false;
            if (!logicTreeIsUndoable(payload.logicTree)) return false;

            if (['DISCARD', 'DISCARD_CARD'].includes(payload.type)) {
                let qt = group.quickTargeting;
                if (group.targetMethod === 'SAME_AS_ACTIVATION' && ability.activation) {
                    qt = ability.activation.quickTargeting || qt;
                }

                if (qt) {
                    const aligns = qt.alignment || [];
                    const zones = qt.zones || [];
                    const targetsEnemy = aligns.includes('ENEMY') || aligns.includes('ANY');
                    const targetsHand = zones.includes('HAND') || zones.includes('ANY');

                    if (targetsEnemy && targetsHand) return false;
                }
            }

            if (payload.type === 'DRAW_CARD') {
                let method = payload.targetMethod || 'NONE';
                if (method === 'NONE') method = group.targetMethod || 'NONE';
                if (method === 'SAME_AS_ACTIVATION' && ability.activation) {
                    method = ability.activation.method || 'NONE';
                }
                if (method === 'NONE') method = payload.drawMethod || 'NONE';
                if (method !== 'PLAYER_CHOICE') {
                    const candidates = context.getDrawTargetPool?.(drawTargetGroup);
                    if (!Array.isArray(candidates) || !drawCandidatesAreEquivalent(candidates, state)) return false;
                }
            }

            if (nestedGroup) {
                if (nestedGroup.targetMethod === 'AUTO_RANDOM' && !randomGroupIsUndoable(nestedGroup, payload)) return false;
                if (!logicTreeIsUndoable(nestedGroup.logicTree)) return false;
                const nestedDrawTargetGroup = payload.type === 'CONDITIONAL' ? drawTargetGroup : nestedGroup;
                if (!payloadsAreUndoable(nestedGroup.payloads, nestedGroup, nestedDrawTargetGroup)) return false;
                if (payload.type === 'CONDITIONAL' && Array.isArray(payload.elsePayloads) && !payloadsAreUndoable(payload.elsePayloads, nestedGroup, nestedDrawTargetGroup)) return false;
            } else if (Array.isArray(payload.payloads) && !payloadsAreUndoable(payload.payloads, group, drawTargetGroup)) {
                return false;
            }
        }
        return true;
    };

    for (const group of ability.effects || []) {
        if (group.targetMethod === 'AUTO_RANDOM' && !randomGroupIsUndoable(group)) return false;
        if (!logicTreeIsUndoable(group.logicTree)) return false;
        if (!payloadsAreUndoable(group.payloads, group, group)) return false;
    }
    return logicTreeIsUndoable(ability.activation?.logicTree);
}

export function getResKey(tribeStr) {
    if (!tribeStr) return 'Generic';
    if (tribeStr === 'Carnie') return 'Carnie';
    if (tribeStr === 'Generic') return 'Generic';
    const t = tribeStr.toLowerCase();
    if (t === 'carnie' || t === 'tribe_carnie') return 'Carnie';
    if (t === 'generic' || t === 'tribe_generic') return 'Generic';
    return tribeStr;
}

export function resolveResourceKey(state, player, tribeKey) {
    if (!tribeKey) return 'Generic';
    if (tribeKey === 'Carnie') return 'Carnie';
    if (tribeKey === 'Generic') return 'Generic';

    const resources = player?.resources;
    if (resources && Object.prototype.hasOwnProperty.call(resources, tribeKey)) {
        return tribeKey;
    }

    const t = String(tribeKey).toLowerCase();
    if (t === 'carnie' || t === 'tribe_carnie') return 'Carnie';
    if (t === 'generic' || t === 'tribe_generic') return 'Generic';

    if (resources) {
        if (Object.prototype.hasOwnProperty.call(resources, t)) return t;
        const tkNorm = t.replace(/^(tribe_)/, '').replace(/[\s_]+/g, '');
        for (const key in resources) {
            const kNorm = key.toLowerCase().replace(/^(tribe_)/, '').replace(/[\s_]+/g, '');
            if (kNorm === tkNorm) {
                return key;
            }
        }
    }

    if (state && state.tribeCatalog) {
        const tribeMap = getCatalogTribeMap(state.tribeCatalog);
        const match = tribeMap
            ? tribeMap.get(t)
            : state.tribeCatalog.find(tc => tc.id.toLowerCase() === t || tc.name.toLowerCase() === t);
        if (match) {
            if (match.name === 'Carnie') return 'Carnie';
            if (match.name === 'Generic') return 'Generic';
            return match.id;
        }
    }

    return tribeKey;
}

export function log(state, msg) {
    if (!state?.isReconstructing) console.log(msg);
}

export function warn(state, msg) {
    if (!state?.isReconstructing) console.warn(msg);
}

export function hasEngineFlag(state, entity, flagName, consume = false) {
    const abilities = entity?.abilities;
    if (!abilities || abilities.length === 0) return false;

    const catIndex = state?.abilityCatalog ? getCatalogAbilityMap(state.abilityCatalog) : null;

    for (let index = 0; index < abilities.length; index++) {
        const rawAb = abilities[index];
        const ability = typeof rawAb === 'string'
            ? (catIndex ? catIndex.byId.get(rawAb) : state?.abilityCatalog?.find(ca => ca.abilityId === rawAb))
            : rawAb;
        if (!ability || !ability.passiveFlags || !ability.passiveFlags.includes(flagName)) continue;

        let abilityKey = null;
        let uses = 0;
        const limit = ability.triggerLimit;
        if (limit && limit !== 'UNLIMITED') {
            abilityKey = ability.instanceId || `${entity.instanceId}_${ability.abilityId}_${index}`;
            uses = state.abilityUses?.[abilityKey] || 0;
            if (limit === 'ONCE_PER_ROUND' && uses >= 1) continue;
            if (limit === 'TWICE_PER_ROUND' && uses >= 2) continue;
        }

        // Only check IGNORE_BLOCK_* override once we confirm the entity actually has `flagName`
        if (flagName.startsWith('BLOCK_')) {
            let overrideFlag = IGNORE_FLAG_CACHE.get(flagName);
            if (!overrideFlag) {
                overrideFlag = `IGNORE_${flagName}`;
                IGNORE_FLAG_CACHE.set(flagName, overrideFlag);
            }
            if (hasEngineFlag(state, entity, overrideFlag, false)) return false;
        }

        if (consume && limit && limit !== 'UNLIMITED') {
            if (!state.abilityUses) state.abilityUses = {};
            state.abilityUses[abilityKey] = uses + 1;
        }
        return true;
    }

    return false;
}

export function getReadinessFloor(state, entity) {
    return hasEngineFlag(state, entity, 'TIRELESS') ? 0 : -1;
}

export function getOwnerId(state, entity) {
    if (!entity) return null;

    if (entity.ownerId) return entity.ownerId;
    if (entity.originalOwnerId) return entity.originalOwnerId;
    if (entity.playerId) return entity.playerId;

    const isAvatar = entity.type?.toLowerCase() === 'avatar' || (entity.id && entity.id.includes('avatar'));
    if (isAvatar && entity.id) {
        const parsed = entity.id.replace('_avatar', '').replace('avatar_', '');
        if (['player1', 'player2'].includes(parsed)) return parsed;
    }

    // Consolidated Physical State Search fallback
    if (state && state.players) {
        const loc = findEntityLocation(state, entity);
        if (loc && loc.playerId) return loc.playerId;
    }

    if (entity.instanceId) {
        if (entity.instanceId.includes('player1')) return 'player1';
        if (entity.instanceId.includes('player2')) return 'player2';
    }

    return null;
}

export function getAvatar(state, playerId) {
    const lines = state.players?.[playerId]?.lines;
    if (!lines) return null;

    // Fast path: check canonical avatar & taunt lines first without closure allocations
    const avatarLine = lines.avatar;
    if (avatarLine) {
        for (let i = 0; i < avatarLine.length; i++) {
            if (avatarLine[i]?.type === 'avatar') return avatarLine[i];
        }
    }
    const tauntLine = lines.taunt;
    if (tauntLine) {
        for (let i = 0; i < tauntLine.length; i++) {
            if (tauntLine[i]?.type === 'avatar') return tauntLine[i];
        }
    }

    for (const line in lines) {
        if (line === 'avatar' || line === 'taunt') continue;
        const arr = lines[line];
        if (!arr) continue;
        for (let i = 0; i < arr.length; i++) {
            if (arr[i]?.type === 'avatar') return arr[i];
        }
    }
    return null;
}

export function isAutoCast(ability) {
    return ability.trigger === 'ON_BE_PLAYED' && !ability.isSelectable && !(ability.activation && ability.activation.method == 'PLAYER_CHOICE');
}

export function hydrateAbility(abRef, catalogAbs) {
    const abId = typeof abRef === 'string' ? abRef : abRef.abilityId;
    const catIndex = getCatalogAbilityMap(catalogAbs);
    const match = catIndex
        ? (catIndex.byId.get(abId) || catIndex.byLowerName.get(String(abId).toLowerCase()))
        : catalogAbs.find(a =>
            a.abilityId === abId ||
            (a.name && a.name.toLowerCase() === String(abId).toLowerCase())
        );
    if (!match) return null;

    const cloned = fastCloneValue(match);
    if (typeof abRef === 'object') {
        if (abRef.isSelectable !== undefined) {
            cloned.isSelectable = abRef.isSelectable;
        }
        if (abRef.tribe !== undefined && abRef.tribe !== null) {
            cloned.tribe = abRef.tribe;
            if (cloned.cost && typeof cloned.cost === 'object') {
                cloned.cost.tribe = abRef.tribe;
            }
        }
        if (abRef.cost?.tribe !== undefined && abRef.cost?.tribe !== null) {
            cloned.cost = {
                ...(cloned.cost && typeof cloned.cost === 'object' ? cloned.cost : {}),
                tribe: abRef.cost.tribe
            };
        }
        if (abRef.paramX !== undefined && abRef.paramX !== null) {
            cloned.paramX = abRef.paramX;
            if (cloned.effects) {
                cloned.effects.forEach(g => {
                    if (g.targetCountIsX) {
                        g.targetCount = abRef.paramX;
                        // Flag is now preserved for future re-hydration
                    }
                    if (g.payloads) {
                        g.payloads.forEach(p => {
                            if (p.amountIsX) {
                                p.amount = abRef.paramX;
                            }
                            if (p.grantedAbilityParamXIsX) {
                                p.grantedAbilityParamX = abRef.paramX;
                            }
                            if (p.nestedGroup) {
                                if (p.nestedGroup.targetCountIsX) {
                                    p.nestedGroup.targetCount = abRef.paramX;
                                }
                                if (p.nestedGroup.payloads) {
                                    p.nestedGroup.payloads.forEach(np => {
                                        if (np.amountIsX) {
                                            np.amount = abRef.paramX;
                                        }
                                        if (np.grantedAbilityParamXIsX) {
                                            np.grantedAbilityParamX = abRef.paramX;
                                        }
                                    });
                                }
                            }
                        });
                    }
                });
            }
            cloned.name = `${cloned.name} (${abRef.paramX})`;
        }
        if (abRef.description) cloned.description = abRef.description;
    }
    return cloned;
}

export function instantiateAbility(abRef, catalogAbs, engineState = null) {
    if (typeof abRef === 'object' && abRef.instanceId) {
        return fastCloneValue(abRef);
    }

    const hydrated = hydrateAbility(abRef, catalogAbs);

    if (!hydrated) {
        const fallbackId = typeof abRef === 'string' ? abRef : (abRef.abilityId || 'Unknown');
        const fallback = { abilityId: fallbackId, name: "Unresolved: " + fallbackId, trigger: 'MANUAL' };
        const randStr = engineState ? generateId(engineState, 8) : Math.random().toString(36).substring(2, 11);
        fallback.instanceId = 'ab_inst_' + randStr;
        return fallback;
    }

    // `hydrateAbility` already returns a fresh deep clone; stamp instanceId directly.
    const randStr = engineState ? generateId(engineState, 8) : Math.random().toString(36).substring(2, 11);
    hydrated.instanceId = 'ab_inst_' + randStr;

    return hydrated;
}

export function updateAbilityLevel(state, target, abilityId, newParamX) {
    if (!target) return false;
    let uiNeedsUpdate = false;

    // 1. Update the tracker in activeEffects (if it exists)
    if (target.activeEffects) {
        const effectIdx = target.activeEffects.findIndex(e =>
            e.grantedAbilityId === abilityId ||
            (e.grantedAbility && e.grantedAbility.abilityId === abilityId)
        );

        if (effectIdx !== -1) {
            const newEffect = { ...target.activeEffects[effectIdx] };
            newEffect.grantedAbilityParamX = newParamX;
            newEffect.paramX = newParamX;

            const newEffectsArr = target.activeEffects.slice();
            newEffectsArr[effectIdx] = newEffect;
            target.activeEffects = newEffectsArr;
            uiNeedsUpdate = true;
        }
    }

    // 2. Update the live ability and re-map dynamic payloads
    if (target.abilities) {
        const liveAbIdx = target.abilities.findIndex(a =>
            a.abilityId === abilityId ||
            (a.name && a.name.toLowerCase().startsWith(abilityId.toLowerCase()))
        );

        if (liveAbIdx !== -1) {
            const newAb = fastCloneValue(target.abilities[liveAbIdx]);
            newAb.paramX = newParamX;

            // Format name cleanly for UI and Logging
            if (newAb.name) {
                newAb.name = newAb.name.replace(/\s*\(\d+\)$/, '') + ` (${newParamX})`;
            }

            // Re-hydrate any X-dependent payloads dynamically based on preserved flags
            if (newAb.effects) {
                newAb.effects.forEach(g => {
                    if (g.targetCountIsX) g.targetCount = newParamX;
                    if (g.payloads) {
                        g.payloads.forEach(p => {
                            if (p.amountIsX) p.amount = newParamX;
                            if (p.grantedAbilityParamXIsX) p.grantedAbilityParamX = newParamX;

                            if (p.nestedGroup) {
                                if (p.nestedGroup.targetCountIsX) p.nestedGroup.targetCount = newParamX;
                                if (p.nestedGroup.payloads) {
                                    p.nestedGroup.payloads.forEach(np => {
                                        if (np.amountIsX) np.amount = newParamX;
                                        if (np.grantedAbilityParamXIsX) np.grantedAbilityParamX = newParamX;
                                    });
                                }
                            }
                        });
                    }
                });
            }

            const newAbsArr = target.abilities.slice();
            newAbsArr[liveAbIdx] = newAb;
            target.abilities = newAbsArr;
            uiNeedsUpdate = true;
        }
    }

    return uiNeedsUpdate;
}

export function getAbilityCooldownGroup(ability) {
    for (const group of [ability?.cooldownGroup, ability?.origin]) {
        if (typeof group !== 'string' || !group.trim()) continue;
        const normalized = group.trim();
        if (normalized.toLowerCase() === 'unique') {
            return `$unique:${ability.abilityId || ability.instanceId || 'unknown'}`;
        }
        if (normalized.toLowerCase() === 'unique+') {
            return `$unique-instance:${ability.instanceId || ability.abilityId || 'unknown'}`;
        }
        return normalized;
    }
    return 'innate';
}

export function isAttackAbility(ability) {
    return !!ability?.effects?.some(group =>
        group?.payloads?.some(payload => payload?.type === 'ATTACK')
    );
}

export function normalizeEntityCooldownGroups(entity) {
    if (!entity || typeof entity !== 'object') return;

    if ('maxActs' in entity) delete entity.maxActs;
    if (Array.isArray(entity.activeEffects)) {
        entity.activeEffects = entity.activeEffects.filter(effect => effect?.stat !== 'acts' && effect?.stat !== 'maxActs');
    }
    if (entity.statSources) {
        delete entity.statSources.acts;
        delete entity.statSources.maxActs;
    }
    const existing = entity.acts;
    const tracksCooldowns = existing !== undefined ||
        (Array.isArray(entity.abilities) && entity.abilities.length > 0) ||
        TRACKED_COOLDOWN_TYPES.has(entity.type);
    if (!tracksCooldowns) return;

    const usedGroups = {};
    if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
        for (const group in existing) {
            if (Object.prototype.hasOwnProperty.call(existing, group) && existing[group]) {
                usedGroups[group] = true;
            }
        }
    }
    entity.acts = usedGroups;
}

export function hasUsedCooldownGroup(entity, group) {
    return !!entity?.acts && Object.prototype.hasOwnProperty.call(entity.acts, group) && !!entity.acts[group];
}

export function canReuseAbilityCooldownGroup(state, ability) {
    const cost = ability?.cost;
    return !!(
        cost?.readinessCost &&
        cost.readinessCost !== 'NONE' &&
        cost.reuseIgnoresReadiness &&
        ability.instanceId &&
        (state?.abilityUses?.[ability.instanceId] || 0) > 0
    );
}

export function markCooldownGroupUsed(entity, group) {
    if (!entity || typeof entity !== 'object') return;
    if (!entity.acts || typeof entity.acts !== 'object' || Array.isArray(entity.acts)) {
        normalizeEntityCooldownGroups(entity);
        if (!entity.acts) entity.acts = {};
    }
    entity.acts[group] = true;
}

export function instantiateEntity(cardData, abilityCatalog, engineState = null, ownerId = null) {
    if (!cardData) return null;

    if (typeof cardData === 'object' && cardData.instanceId) {
        const instance = cloneEntityFast(cardData, null);
        normalizeEntityCooldownGroups(instance);
        if (!Array.isArray(instance.attachments)) instance.attachments = [];
        return instance;
    }

    const instance = fastCloneValue(cardData);
    const randStr = engineState ? generateId(engineState, 8) : Math.random().toString(36).substring(2, 11);
    const prefix = instance.isToken ? 'sum_' : (instance.type === 'unit' || instance.type === 'avatar' ? 'ent_' : 'item_');
    instance.instanceId = prefix + randStr;

    if (ownerId) {
        instance.ownerId = ownerId;
        instance.originalOwnerId = ownerId;
    }

    instance.maxHealth = instance.maxHealth || instance.health || 1;
    if (instance.health === undefined || instance.health <= 0) instance.health = instance.maxHealth;
    instance.readiness = 0;
    normalizeEntityCooldownGroups(instance);
    instance.originalPower = instance.power || 0;
    instance.originalStrength = instance.strength !== undefined ? instance.strength : null;
    instance.attackedThisTurn = false;
    if (!Array.isArray(instance.attachments)) instance.attachments = [];

    if (instance.abilities) {
        instance.abilities = instance.abilities.map(ab =>
            ({ ...instantiateAbility(ab, abilityCatalog, engineState), origin: 'innate' })
        ).filter(Boolean);
    }

    return instance;
}

/**
 * Fast recursive structural cloner for plain JSON-compatible values.
 * Avoids JSON.stringify/parse overhead, strips undefined keys to match JSON semantics,
 * and lazily guards against circular references past depth 16 with zero shallow overhead.
 */
function fastCloneInner(val, depth, seen) {
    if (val === null || typeof val !== 'object') return val;
    if (seen) {
        if (seen.has(val)) return seen.get(val);
    } else if (depth > 16) {
        seen = new WeakMap();
    }
    if (Array.isArray(val)) {
        const len = val.length;
        const out = new Array(len);
        if (seen) seen.set(val, out);
        for (let i = 0; i < len; i++) {
            const item = val[i];
            out[i] = (item !== null && typeof item === 'object')
                ? fastCloneInner(item, depth + 1, seen)
                : item;
        }
        return out;
    }
    const out = {};
    if (seen) seen.set(val, out);
    for (const key in val) {
        if (!Object.prototype.hasOwnProperty.call(val, key)) continue;
        const v = val[key];
        if (v === undefined) continue;
        out[key] = (v !== null && typeof v === 'object')
            ? fastCloneInner(v, depth + 1, seen)
            : v;
    }
    return out;
}

export function fastCloneValue(val) {
    return fastCloneInner(val, 0, null);
}

/**
 * Single-pass entity cloner using V8's fast object-spread copy (`{ ...entity }`),
 * sharing immutable ability objects/cost definitions while cloning only mutable fields
 * (`acts`, `abilities` array shell, `attachments`, `activeEffects`, `statSources`).
 */
export function cloneEntityFast(entity, host = null) {
    if (entity === null || typeof entity !== 'object') return entity;

    const out = { ...entity };
    if (out.maxActs !== undefined) delete out.maxActs;

    if (entity.abilities !== undefined && Array.isArray(entity.abilities)) {
        // Ability definitions are copy-on-write (`updateAbilityLevel` deep-clones on edit;
        // runtime uses/cooldowns live on `state.abilityUses` and `entity.acts`).
        out.abilities = entity.abilities.slice();
    }

    if (entity.attachments !== undefined && Array.isArray(entity.attachments)) {
        const len = entity.attachments.length;
        if (len === 0) {
            out.attachments = [];
        } else {
            const clonedAtts = new Array(len);
            for (let i = 0; i < len; i++) {
                clonedAtts[i] = cloneEntityFast(entity.attachments[i], out);
            }
            out.attachments = clonedAtts;
        }
    } else {
        out.attachments = [];
    }

    const acts = entity.acts;
    if (acts !== undefined) {
        if (acts && typeof acts === 'object' && !Array.isArray(acts)) {
            out.acts = { ...acts };
        } else {
            out.acts = {};
        }
    } else if (
        (out.abilities !== undefined && Array.isArray(out.abilities) && out.abilities.length > 0) ||
        TRACKED_COOLDOWN_TYPES.has(out.type)
    ) {
        out.acts = {};
    }

    if (entity.activeEffects !== undefined && Array.isArray(entity.activeEffects)) {
        const effects = entity.activeEffects;
        const len = effects.length;
        if (len === 0) {
            out.activeEffects = [];
        } else {
            const clonedEffects = [];
            for (let i = 0; i < len; i++) {
                const ef = effects[i];
                if (ef?.stat === 'acts' || ef?.stat === 'maxActs') continue;
                clonedEffects.push(fastCloneValue(ef));
            }
            out.activeEffects = clonedEffects;
        }
    }

    if (entity.statSources !== undefined && entity.statSources && typeof entity.statSources === 'object') {
        const clonedSources = fastCloneValue(entity.statSources);
        delete clonedSources.acts;
        delete clonedSources.maxActs;
        out.statSources = clonedSources;
    }

    if (host) {
        setAttachmentHost(out, host);
    }

    return out;
}

function cloneEntityArrayFast(arr) {
    if (!Array.isArray(arr)) return arr;
    const len = arr.length;
    if (len === 0) return [];
    const out = new Array(len);
    for (let i = 0; i < len; i++) {
        out[i] = cloneEntityFast(arr[i], null);
    }
    return out;
}

function clonePlayerFast(player, isSim = false) {
    if (player === null || typeof player !== 'object') return player;
    const out = { ...player };

    if (player.lines && typeof player.lines === 'object') {
        const lines = player.lines;
        const clonedLines = {};
        for (const lineName in lines) {
            if (!Object.prototype.hasOwnProperty.call(lines, lineName)) continue;
            clonedLines[lineName] = cloneEntityArrayFast(lines[lineName]);
        }
        out.lines = clonedLines;
    }

    if (Array.isArray(player.hand)) out.hand = cloneEntityArrayFast(player.hand);
    if (isSim) {
        // Copy-on-write for idle pile cards during search simulations: shallow-copy
        // the array shells so shuffling/splicing is isolated and clone individual
        // pile cards only if an action actually targets or moves them.
        if (Array.isArray(player.deck)) out.deck = player.deck.slice();
        if (Array.isArray(player.discard)) out.discard = player.discard.slice();
        if (Array.isArray(player.banish)) out.banish = player.banish.slice();
    } else {
        if (Array.isArray(player.deck)) out.deck = cloneEntityArrayFast(player.deck);
        if (Array.isArray(player.discard)) out.discard = cloneEntityArrayFast(player.discard);
        if (Array.isArray(player.banish)) out.banish = cloneEntityArrayFast(player.banish);
    }
    if (player.avatar && typeof player.avatar === 'object') out.avatar = cloneEntityFast(player.avatar, null);
    if (player.unplayedAvatar && typeof player.unplayedAvatar === 'object') {
        out.unplayedAvatar = cloneEntityFast(player.unplayedAvatar, null);
    }

    if (player.resources && typeof player.resources === 'object') {
        const res = player.resources;
        const clonedRes = {};
        for (const tribe in res) {
            if (!Object.prototype.hasOwnProperty.call(res, tribe)) continue;
            const r = res[tribe];
            clonedRes[tribe] = (r !== null && typeof r === 'object') ? { ...r } : r;
        }
        out.resources = clonedRes;
    }

    // `startingDeck` is an immutable match-start decklist snapshot; keep by reference.
    return out;
}

export function cloneGameState(state) {
    if (state === null || typeof state !== 'object') return state;
    const clone = { ...state };
    const isSim = Boolean(state.simulation);

    if (state.players && typeof state.players === 'object') {
        const players = state.players;
        const clonedPlayers = {};
        for (const pid in players) {
            if (!Object.prototype.hasOwnProperty.call(players, pid)) continue;
            clonedPlayers[pid] = clonePlayerFast(players[pid], isSim);
        }
        clone.players = clonedPlayers;
    }

    if (Array.isArray(state.equator)) {
        clone.equator = cloneEntityArrayFast(state.equator);
    }

    if (state.abilityUses && typeof state.abilityUses === 'object') {
        clone.abilityUses = { ...state.abilityUses };
    }

    if (Array.isArray(state.history_log)) {
        clone.history_log = state.history_log.length === 0 ? [] : fastCloneValue(state.history_log);
    }

    // `rules` and `debugConfig` are immutable/shared config objects; keep by reference.
    if (state.abilityCatalog) Object.defineProperty(clone, 'abilityCatalog', { value: state.abilityCatalog, enumerable: false, configurable: true });
    if (state.catalog) Object.defineProperty(clone, 'catalog', { value: state.catalog, enumerable: false, configurable: true });
    if (state.tribeCatalog) Object.defineProperty(clone, 'tribeCatalog', { value: state.tribeCatalog, enumerable: false, configurable: true });
    if (state._curveNeedsByPlayer) Object.defineProperty(clone, '_curveNeedsByPlayer', { value: state._curveNeedsByPlayer, enumerable: false, configurable: true });
    if (state._aiUnfair !== undefined) Object.defineProperty(clone, '_aiUnfair', { value: state._aiUnfair, enumerable: false, configurable: true });
    return clone;
}

// -----------------------------------------------------------------------------
// CENTRALIZED RESOURCE & TARGETING UTILS (CONSOLIDATED)
// -----------------------------------------------------------------------------

export function findEntity(state, playerId, entityId) {
    const loc = findEntityLocation(state, { instanceId: entityId, id: entityId });
    if (loc && (loc.playerId === playerId || loc.zone === 'equator')) {
        const entity = loc.array[loc.index];
        normalizeEntityCooldownGroups(entity);
        return entity;
    }
    return null;
}

export function isEntityOnBoard(state, card) {
    return !!queryState(state, { zones: ['BOARD'], target: card });
}

export function isNameOrIdOnBoard(state, playerId, card) {
    if (!card || (!card.id && !card.name)) return false;

    const target = { _matchNameOrId: true, id: card.id, name: card.name };

    // Checks allied lines + explicitly owned equator cards in a single, unified query
    return !!queryState(state, { players: [playerId], zones: ['BOARD'], target, ignoreAttachments: true, ownedBy: playerId });
}

export function getAttackCost(state, entity) {
    return { readinessCost: hasEngineFlag(state, entity, 'ATTACK_EXHAUSTS') ? 'EXHAUSTS' : 'UNREADIES' };
}

/**
 * Checks whether an entity can pay an explicit readiness delta ('UNREADIES' = -1, 'EXHAUSTS' = -2)
 * without dropping below its readiness floor (-1 normally; TIRELESS entities can always pay from >= 0).
 */
export function canPayReadinessDelta(state, entity, cost, abilityKey, isHandAct = false) {
    if (isHandAct || cost?.freeAction) return true;
    const readinessCost = cost?.readinessCost;
    if (!readinessCost || readinessCost === 'NONE') return true;
    if (cost.reuseIgnoresReadiness && (state?.abilityUses?.[abilityKey] || 0) > 0) return true;
    if (hasEngineFlag(state, entity, 'TIRELESS')) return true;

    const delta = readinessCost === 'EXHAUSTS' ? -2 : (readinessCost === 'UNREADIES' ? -1 : 0);
    if (delta === 0) return true;

    const raw = Number(entity?.readiness);
    const currentReadiness = !isNaN(raw) ? raw : 0;
    return currentReadiness + delta >= getReadinessFloor(state, entity);
}

/**
 * Validates readiness requirements for an ability.
 * - `requireReady = true` (default, used for MANUAL actions): requires `readiness >= 1` unless `requiresNoReadiness` is set, AND checks any explicit readiness delta.
 * - `requireReady = false` (used for non-MANUAL triggered abilities): skips the `readiness >= 1` gate so passive triggers fire while unready/exhausted, while still requiring any explicit `readinessCost` delta (e.g. `1 -> 0` or `0 -> -1` for UNREADIES) to be payable.
 */
export function checkReadinessAffordability(state, entity, cost, abilityKey, isHandAct = false, requireReady = true) {
    if (isHandAct) return true;
    if (cost?.readinessCost && cost.readinessCost !== 'NONE' && cost.reuseIgnoresReadiness && (state?.abilityUses?.[abilityKey] || 0) > 0) {
        return true;
    }

    if (requireReady && !cost?.requiresNoReadiness) {
        const readiness = Number(entity?.readiness);
        if ((!isNaN(readiness) ? readiness : 0) < 1) return false;
    }

    return canPayReadinessDelta(state, entity, cost, abilityKey, isHandAct);
}

function normalizeCostObject(costObj, isCardPlay, entityTribe) {
    if (typeof costObj === 'number') {
        if (isCardPlay && entityTribe !== 'Carnie' && entityTribe !== 'Generic') {
            return { tribeAmount: costObj, carnie: 0, power: 0 };
        }
        return { carnie: costObj, tribeAmount: 0, power: 0 };
    }

    if (costObj) {
        const tAmt = costObj.tribeAmount || 0;
        const cAmt = costObj.carnie || costObj.tent || 0;
        const pAmt = costObj.power || 0;
        const escalates = costObj.escalates || false;

        if (isCardPlay) {
            if (entityTribe !== 'Carnie' && entityTribe !== 'Generic') {
                return { tribeAmount: tAmt, carnie: cAmt, power: pAmt, escalates };
            } else {
                return { tribeAmount: 0, carnie: tAmt + cAmt, power: pAmt, escalates };
            }
        } else {
            return { tribeAmount: tAmt, carnie: cAmt, power: pAmt, escalates };
        }
    }

    return { carnie: 0, tribeAmount: 0, power: 0 };
}

export function calculateEscalatedCostValues(costObj, escalateAmt) {
    let cCost = (costObj.carnie || costObj.tent || 0);
    let pCost = (costObj.power || 0);
    let tCost = (costObj.tribeAmount || 0);

    if (costObj.escalates) {
        if (pCost > 0) pCost += escalateAmt;
        else if (tCost > 0) tCost += escalateAmt;
        else cCost += escalateAmt;
    }
    return { cCost, pCost, tCost };
}

/**
 * Core Strategy for evaluating resource deduction math
 */
export function evaluatePayment(state, player, entity, costObj, escalateAmt = 0, isCardPlay = false) {
    if (!player) return { success: false, reason: "Player not found" };

    // Prioritize the tribe stamped on the cost object itself, falling back to the entity
    const sourceTribe = costObj?.tribe ?? entity?.tribe;
    const entityTribe = resolveResourceKey(state, player, sourceTribe);

    const normalizedCost = normalizeCostObject(costObj, isCardPlay, entityTribe);
    const { cCost, pCost, tCost } = calculateEscalatedCostValues(normalizedCost, escalateAmt);

    let finalCarnieDeduction = cCost;
    let finalTribeDeduction = 0;

    if (cCost > 0 && (player.resources['Carnie']?.current || 0) < cCost) {
        return { success: false, reason: `Not enough Carnie (Need ${cCost})` };
    }
    if (pCost > 0 && (entity?.power || 0) < pCost) {
        return { success: false, reason: `Not enough Power (Need ${pCost})` };
    }

    if (tCost > 0) {
        const remainingCarnie = Math.max(0, (player.resources['Carnie']?.current || 0) - cCost);

        if (entityTribe === 'Carnie') {
            if (remainingCarnie < tCost) return { success: false, reason: `Not enough Carnie (Need ${tCost})` };
            finalCarnieDeduction += tCost;
        } else {
            const tribeRes = player.resources[entityTribe] ? player.resources[entityTribe].current : 0;
            if (isCardPlay && tribeRes < 1) return { success: false, reason: `Must use at least 1 Tribe Resource for the card` };

            finalTribeDeduction = Math.min(tribeRes, tCost);
            const costRemaining = tCost - finalTribeDeduction;

            if (costRemaining > 0) {
                if (!isCardPlay) {
                    return { success: false, reason: `Not enough resources (Need ${tCost})` };
                }
                const maxCarnieConversion = Math.floor(remainingCarnie / 3);
                if (maxCarnieConversion < costRemaining) {
                    return { success: false, reason: `Not enough resources (Need ${tCost})` };
                }
                finalCarnieDeduction += (costRemaining * 3);
            }
        }
    }

    return {
        success: true,
        entityTribe,
        pCost,
        carnieDeduct: finalCarnieDeduction,
        tribeDeduct: finalTribeDeduction
    };
}

export function canAffordCost(state, player, entity, costObj, escalateAmt = 0, isCardPlay = false) {
    const result = evaluatePayment(state, player, entity, costObj, escalateAmt, isCardPlay);
    return { success: result.success, reason: result.reason };
}

export function payCost(state, player, entity, costObj, escalateAmt = 0, isCardPlay = false) {
    const result = evaluatePayment(state, player, entity, costObj, escalateAmt, isCardPlay);
    if (!result.success) return;

    if (result.carnieDeduct > 0 && player.resources['Carnie']) {
        player.resources['Carnie'].current -= result.carnieDeduct;
    }
    if (result.tribeDeduct > 0 && player.resources[result.entityTribe]) {
        player.resources[result.entityTribe].current -= result.tribeDeduct;
    }
    if (result.pCost > 0 && entity) {
        entity.power -= result.pCost;
    }
}

export function moveEntity(engine, target, destPlayerId, destZone) {
    destZone = String(destZone || 'discard').toLowerCase();
    const currentLocation = findEntityLocation(engine, target);
    markHiddenInformationReveal(engine, currentLocation, destPlayerId, destZone);

    removeFromCurrentLocation(engine, target, currentLocation);
    resetEntityStateForBoard(target, destZone, currentLocation);
    resetEntityReadinessForPile(target, destZone);
    if (engine.state?.simulation) {
        target._cowPile = (destZone === 'deck' || destZone === 'discard' || destZone === 'banish');
    }
    addToDestination(engine, target, destPlayerId, destZone);
}

export function markHiddenInformationReveal(engine, sourceLocation, destinationPlayerId, destinationZone) {
    if (!sourceLocation || !['hand', 'deck'].includes(sourceLocation.zone)) return;
    const actingPlayerId = engine.currentActionActorId || engine.state.activePlayerId;
    if (sourceLocation.playerId === actingPlayerId) return;
    const isPublicZone = LINES.includes(destinationZone) || ['field', 'board', 'equator', 'discard', 'banish'].includes(destinationZone);
    if (isPublicZone || destinationPlayerId === actingPlayerId) engine.state._irreversibleActionOccurred = true;
}

function removeFromCurrentLocation(engine, target, knownLocation = null) {
    const loc = knownLocation !== null ? knownLocation : findEntityLocation(engine, target);
    if (loc && loc.array) {
        loc.array.splice(loc.index, 1);
        if (loc.zone === 'attachment') {
            setAttachmentHost(target, null);
        }
    }
}
function resetEntityStateForBoard(target, destZone, sourceLocation = null) {
    const wasAlreadyOnField = sourceLocation && (isFieldZone(sourceLocation.zone) || sourceLocation.zone === 'attachment');
    const staysOnField = isFieldZone(destZone) || destZone === 'attachment';
    if (wasAlreadyOnField && staysOnField) return;

    const boardZones = ['hand', 'deck', 'back', 'front', 'mid', 'sheltered', 'sideline', 'taunt', 'bodyguard', 'equator', 'attachment'];
    if (boardZones.includes(destZone)) {
        target._isDying = false;
        if (target.health !== undefined && target.health !== null && target.health <= 0) {
            target.health = target.maxHealth || 1;
        }
    }
}
function resetEntityReadinessForPile(target, destZone) {
    if (['deck', 'banish'].includes(destZone)) {
        target.readiness = 0;
    }
}
function addToDestination(engine, target, destPlayerId, destZone) {
    if (destZone === 'equator') {
        const ownerId = target.ownerId || target.originalOwnerId || destPlayerId;
        if (ownerId) {
            target.ownerId ||= ownerId;
            target.originalOwnerId ||= ownerId;
        }
        if (!engine.state.equator) engine.state.equator = [];
        engine.state.equator.push(target);
        return;
    }

    const p = engine.state.players[destPlayerId];
    if (!p) return;

    if (['hand', 'deck', 'discard', 'banish'].includes(destZone)) {
        p[destZone].push(target);
    } else if (p.lines[destZone]) {
        p.lines[destZone].push(target);
    } else {
        if (!p.lines['back']) p.lines['back'] = [];
        p.lines['back'].push(target);
    }
}

// -----------------------------------------------------------------------------
// GENERAL PURPOSE STATE LOCATOR (LDAP-STYLE)
// -----------------------------------------------------------------------------

/**
 * Powerful centralized search function for querying the game state.
 * @param {Object} state - The game state object.
 * @param {Object} query - The search query configuration.
 * @param {Object|Function} query.target - Entity matching rules (instanceId, id, name) OR a predicate function.
 * @param {Array<string>} [query.players] - Players to search. Defaults to ['player1', 'player2'].
 * @param {Array<string>} [query.zones] - Zones to search (e.g. ['front', 'hand', 'equator']). Aliases: 'ALL', 'BOARD', 'LINES', 'PILES'. Defaults to ['ALL'].
 * @param {boolean} [query.ignoreAttachments] - If true, skips deeply nested attachments. Defaults to false.
 * @param {string} [query.ownedBy] - If provided, filters matches by ownerId or originalOwnerId.
 * @param {boolean} [query.findAll] - If true, returns an array of all matches. Defaults to false (returns first match).
 * @returns {Object|Array<Object>|null} A location object, array of location objects, or null.
 */
export function queryState(state, query) {
    const playersToSearch = query.players || DEFAULT_PLAYERS;
    const zonesToSearch = query.zones || ['ALL'];
    const ignoreAttachments = query.ignoreAttachments || false;
    const findAll = query.findAll || false;
    const ownedBy = query.ownedBy || null;

    // Zero-allocation fast path for standard ID lookups across ALL zones (e.g. resolveTargetById)
    const rawTarget = query.target;
    if (!rawTarget) return findAll ? [] : null;
    if (
        !findAll &&
        !ownedBy &&
        !ignoreAttachments &&
        playersToSearch === DEFAULT_PLAYERS &&
        zonesToSearch.length === 1 &&
        zonesToSearch[0].toUpperCase() === 'ALL' &&
        typeof rawTarget === 'object' &&
        !rawTarget._matchNameOrId &&
        (rawTarget.instanceId || rawTarget._fuzzyId || rawTarget.id)
    ) {
        return findEntityLocation(state, rawTarget);
    }

    const results = findAll ? [] : null;

    // Expand zones (reuse precomputed Sets for single-alias queries to avoid per-call allocations)
    let validZones;
    if (zonesToSearch.length === 1) {
        const upper = zonesToSearch[0].toUpperCase();
        if (upper === 'ALL') validZones = ALL_ZONES_SET;
        else if (upper === 'BOARD') validZones = BOARD_ZONES_SET;
        else if (upper === 'LINES') validZones = LINES_ZONES_SET;
        else if (upper === 'PILES') validZones = PILES_ZONES_SET;
        else validZones = new Set([zonesToSearch[0].toLowerCase()]);
    } else {
        validZones = new Set();
        for (let i = 0; i < zonesToSearch.length; i++) {
            const z = zonesToSearch[i];
            const upper = z.toUpperCase();
            if (upper === 'ALL') {
                validZones = ALL_ZONES_SET;
                break;
            }
            if (upper === 'BOARD') {
                BOARD_ZONES_SET.forEach(x => validZones.add(x));
            } else if (upper === 'LINES') {
                LINES_ZONES_SET.forEach(x => validZones.add(x));
            } else if (upper === 'PILES') {
                PILES_ZONES_SET.forEach(x => validZones.add(x));
            } else {
                validZones.add(z.toLowerCase());
            }
        }
    }

    // Pre-decode target matcher mode once outside the inner loop
    const target = rawTarget;
    const targetIsFn = typeof target === 'function';
    const matchNameOrId = !targetIsFn && Boolean(target._matchNameOrId);
    const fuzzyId = !targetIsFn && !matchNameOrId ? target._fuzzyId : null;
    const strictInstanceId = !targetIsFn && !matchNameOrId && !fuzzyId ? target.instanceId : null;
    const fallbackId = !targetIsFn && !matchNameOrId && !fuzzyId && !strictInstanceId ? target.id : null;
    const matchId = matchNameOrId ? target.id : null;
    const matchName = matchNameOrId ? target.name : null;

    const scanArray = (arr, zoneName, ownerId, host = null) => {
        if (!arr || arr.length === 0) return null;
        for (let i = 0; i < arr.length; i++) {
            const c = arr[i];
            let matched;
            if (targetIsFn) {
                matched = target(c);
            } else if (strictInstanceId) {
                matched = c.instanceId === strictInstanceId;
            } else if (fuzzyId) {
                matched = c.instanceId === fuzzyId || c.id === fuzzyId;
            } else if (matchNameOrId) {
                matched = (matchId && c.id === matchId) || (matchName && c.name === matchName);
            } else {
                matched = c.id === fallbackId;
            }

            if (matched) {
                if (!ownedBy || (c.ownerId || c.originalOwnerId || ownerId) === ownedBy) {
                    const loc = { playerId: ownerId, zone: host ? 'attachment' : zoneName, array: arr, index: i, host };
                    if (!findAll) return loc;
                    results.push(loc);
                }
            }

            // Deep scan attachments
            if (!ignoreAttachments && c.attachments && c.attachments.length > 0) {
                const attHit = scanArray(c.attachments, 'attachment', ownerId, c);
                if (attHit && !findAll) return attHit;
            }
        }
        return null;
    };

    // Search Players
    for (let pi = 0; pi < playersToSearch.length; pi++) {
        const pId = playersToSearch[pi];
        const p = state.players[pId];
        if (!p) continue;

        // Search Lines
        if (p.lines) {
            for (const line in p.lines) {
                if (!Object.prototype.hasOwnProperty.call(p.lines, line)) continue;
                if (validZones.has(line)) {
                    const hit = scanArray(p.lines[line], line, pId);
                    if (hit && !findAll) return hit;
                }
            }
        }

        // Search Piles
        for (let zi = 0; zi < PILES.length; zi++) {
            const pile = PILES[zi];
            if (validZones.has(pile)) {
                const hit = scanArray(p[pile], pile, pId);
                if (hit && !findAll) return hit;
            }
        }
    }

    // Search Equator
    if (validZones.has('equator') && state.equator) {
        const hit = scanArray(state.equator, 'equator', null);
        if (hit && !findAll) return hit;
    }

    return findAll ? results : null;
}

function scanArrayForEntity(arr, zoneName, ownerId, host, strictInstanceId, fuzzyId, fallbackId) {
    if (!arr || arr.length === 0) return null;
    for (let i = 0; i < arr.length; i++) {
        const c = arr[i];
        if (
            strictInstanceId
                ? c.instanceId === strictInstanceId
                : (fuzzyId
                    ? (c.instanceId === fuzzyId || c.id === fuzzyId)
                    : c.id === fallbackId)
        ) {
            return { playerId: ownerId, zone: host ? 'attachment' : zoneName, array: arr, index: i, host };
        }
        if (c.attachments && c.attachments.length > 0) {
            const attHit = scanArrayForEntity(c.attachments, 'attachment', ownerId, c, strictInstanceId, fuzzyId, fallbackId);
            if (attHit) return attHit;
        }
    }
    return null;
}

export function findEntityLocation(engineOrState, target) {
    if (!target || (!target.instanceId && !target.id && !target._fuzzyId)) return null;

    // Normalize signature: Use state object directly if passed, otherwise extract from engine
    const state = engineOrState.state ? engineOrState.state : engineOrState;
    if (!state?.players) return null;

    const fuzzyId = target._fuzzyId || null;
    const strictInstanceId = !fuzzyId ? (target.instanceId || null) : null;
    const fallbackId = !fuzzyId && !strictInstanceId ? target.id : null;

    // 1. Search both players' board lines first (99% of combat/targeting lookups)
    for (let pi = 0; pi < DEFAULT_PLAYERS.length; pi++) {
        const pId = DEFAULT_PLAYERS[pi];
        const lines = state.players[pId]?.lines;
        if (!lines) continue;

        for (let li = 0; li < LINES.length; li++) {
            const lineName = LINES[li];
            const hit = scanArrayForEntity(lines[lineName], lineName, pId, null, strictInstanceId, fuzzyId, fallbackId);
            if (hit) return hit;
        }
        for (const line in lines) {
            if (LINES_ZONES_SET.has(line) || !Object.prototype.hasOwnProperty.call(lines, line)) continue;
            const hit = scanArrayForEntity(lines[line], line, pId, null, strictInstanceId, fuzzyId, fallbackId);
            if (hit) return hit;
        }
    }

    // 2. Search Equator
    if (state.equator && state.equator.length > 0) {
        const eqHit = scanArrayForEntity(state.equator, 'equator', null, null, strictInstanceId, fuzzyId, fallbackId);
        if (eqHit) return eqHit;
    }

    // 3. Search both players' hands, then discard/banish, and finally full decks last
    for (let pi = 0; pi < DEFAULT_PLAYERS.length; pi++) {
        const pId = DEFAULT_PLAYERS[pi];
        const p = state.players[pId];
        if (!p) continue;
        const hit = scanArrayForEntity(p.hand, 'hand', pId, null, strictInstanceId, fuzzyId, fallbackId);
        if (hit) return hit;
    }

    for (let pi = 0; pi < DEFAULT_PLAYERS.length; pi++) {
        const pId = DEFAULT_PLAYERS[pi];
        const p = state.players[pId];
        if (!p) continue;
        const dHit = scanArrayForEntity(p.discard, 'discard', pId, null, strictInstanceId, fuzzyId, fallbackId);
        if (dHit) return dHit;
        const bHit = scanArrayForEntity(p.banish, 'banish', pId, null, strictInstanceId, fuzzyId, fallbackId);
        if (bHit) return bHit;
    }

    for (let pi = 0; pi < DEFAULT_PLAYERS.length; pi++) {
        const pId = DEFAULT_PLAYERS[pi];
        const p = state.players[pId];
        if (!p) continue;
        const dkHit = scanArrayForEntity(p.deck, 'deck', pId, null, strictInstanceId, fuzzyId, fallbackId);
        if (dkHit) return dkHit;
    }

    return null;
}

export function setAttachmentHost(attachment, host) {
    if (!attachment || typeof attachment !== 'object') return;

    if (host) {
        Object.defineProperty(attachment, 'host', {
            value: host,
            configurable: true,
            enumerable: false,
            writable: true
        });
    } else if (attachment.host !== undefined) {
        // Assign undefined instead of `delete` so V8 preserves fast hidden-class properties
        attachment.host = undefined;
    }
}

export function syncAttachmentHost(engineOrState, entity) {
    if (!entity || typeof entity !== 'object') return null;

    const loc = findEntityLocation(engineOrState, entity);
    const host = loc?.zone === 'attachment' ? loc.host : null;
    setAttachmentHost(entity, host);
    return host;
}

function restoreAttachmentHostsInArray(arr, host) {
    if (!arr || arr.length === 0) return;
    for (let i = 0; i < arr.length; i++) {
        const entity = arr[i];
        if (!entity || typeof entity !== 'object') continue;
        if (host) {
            if (entity.host !== host) setAttachmentHost(entity, host);
        } else if (entity.host !== undefined) {
            entity.host = undefined;
        }
        if (entity.attachments && entity.attachments.length > 0) {
            restoreAttachmentHostsInArray(entity.attachments, entity);
        }
    }
}

export function restoreAttachmentHostReferences(state) {
    if (!state?.players) return;
    const isSim = Boolean(state.simulation);

    for (let pi = 0; pi < DEFAULT_PLAYERS.length; pi++) {
        const p = state.players[DEFAULT_PLAYERS[pi]];
        if (!p) continue;

        if (p.lines) {
            for (let li = 0; li < LINES.length; li++) {
                restoreAttachmentHostsInArray(p.lines[LINES[li]], null);
            }
        }

        // In simulation states, cloneGameState and moveEntity already keep pile cards host-free
        if (!isSim) {
            for (let zi = 0; zi < PILES.length; zi++) {
                restoreAttachmentHostsInArray(p[PILES[zi]], null);
            }
        }
    }

    if (state.equator && state.equator.length > 0) {
        restoreAttachmentHostsInArray(state.equator, null);
    }
}

export function createReadOnlyProxy(obj) {
    if (typeof obj !== 'object' || obj === null) return obj;

    return new Proxy(obj, {
        get(target, prop) {
            const val = target[prop];
            // Recursively wrap nested objects on-the-fly as they are accessed
            if (typeof val === 'object' && val !== null) {
                return createReadOnlyProxy(val);
            }
            return typeof val === 'function' ? val.bind(target) : val;
        },
        set(target, prop, value) {
            console.warn(`[Sandbox] Blocked mutation attempt on property: ${String(prop)}`);
            return true; // Return true to fail silently without throwing a fatal error
        },
        deleteProperty(target, prop) {
            console.warn(`[Sandbox] Blocked deletion attempt on property: ${String(prop)}`);
            return true;
        }
    });
}