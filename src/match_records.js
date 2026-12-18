/**
 * src/match_records.js
 * Builds compact, version-pinned Match Record documents (~1.2 KB)
 * when a 2-player async match completes, tracking each player's original
 * 41-card deck (1 Commander Avatar + 40 standard cards).
 */

import { removeUndefinedFields } from './firestore_utils.js';

export const MATCH_RECORD_SCHEMA_VERSION = 1;

const BATTLELINES = ['avatar', 'bodyguard', 'sheltered', 'back', 'mid', 'front', 'sideline', 'taunt'];

/**
 * Returns true if a match is a Creator Studio / Deckbuilder sandbox test match.
 * Sandbox matches (TEST_* other than TEST_AI_*, PassAI dummy rooms, or explicit isSandbox flags)
 * must never be persisted to `match_records`.
 */
export function isSandboxMatch(gameId, state = null, roomData = null) {
    const id = String(gameId || roomData?.gameId || '').toUpperCase();
    if (id.startsWith('TEST_') && !id.startsWith('TEST_AI_')) {
        return true;
    }
    if (state?.isSandbox || roomData?.isSandbox) {
        return true;
    }
    if (
        state?.players?.player1?.isPassOnlyAI ||
        state?.players?.player2?.isPassOnlyAI ||
        roomData?.initialDecks?.player1?.isPassOnlyAI ||
        roomData?.initialDecks?.player2?.isPassOnlyAI
    ) {
        return true;
    }
    return false;
}

/**
 * Formats a canonical card-version key (e.g. "card_101@v3").
 */
export function formatCardVersionKey(cardId, version = 1) {
    return `${cardId}@v${Number(version) || 1}`;
}

/**
 * Formats a canonical card-version + deck copy count key (e.g. "card_101@v3#2").
 */
export function formatCardCopyKey(cardVersionKey, copies) {
    return `${cardVersionKey}#${Number(copies) || 0}`;
}

/**
 * Formats a canonical ability-version key (e.g. "ability_12@v4").
 */
export function formatAbilityVersionKey(abilityId, version = 1) {
    return `${abilityId}@v${Number(version) || 1}`;
}

/**
 * Safely parses a JSON-serialized game state or returns the object directly.
 */
export function parseGameState(rawState) {
    if (!rawState) return null;
    if (typeof rawState === 'object') return rawState;
    if (typeof rawState === 'string') {
        try {
            return JSON.parse(rawState);
        } catch (e) {
            console.warn('[MATCH-RECORDS] Failed to parse turn_start_state JSON:', e);
            return null;
        }
    }
    return null;
}

/**
 * Builds fast lookup Maps from cached catalog arrays.
 */
function buildCatalogMaps(catalogCards = [], catalogAbilities = []) {
    const cardsMap = new Map();
    const abilitiesMap = new Map();

    (catalogCards || []).forEach(c => {
        if (c && c.id) cardsMap.set(c.id, c);
    });
    (catalogAbilities || []).forEach(a => {
        const abId = a?.abilityId || a?.id;
        if (abId) abilitiesMap.set(abId, a);
    });

    return { cardsMap, abilitiesMap };
}

/**
 * Extracts the canonical catalog card ID from a runtime card instance.
 */
function resolveCardId(entity) {
    if (!entity) return null;
    if (typeof entity === 'string') return entity;
    return (
        entity.cardId ||
        entity.templateId ||
        entity.baseCardId ||
        entity.catalogId ||
        entity.id ||
        null
    );
}

/**
 * Resolves the integer version of a card instance, falling back to the catalog cache or v1.
 */
function resolveCardVersion(entity, cardId, cardsMap) {
    const explicit = Number(entity?.version ?? entity?.cardVersion);
    if (!isNaN(explicit) && explicit >= 1) return explicit;

    const catalogCard = cardId ? cardsMap.get(cardId) : null;
    const catVer = Number(catalogCard?.version);
    return (!isNaN(catVer) && catVer >= 1) ? catVer : 1;
}

/**
 * Extracts versioned ability keys ("ability_id@vN") attached to a card instance or its catalog entry.
 */
function extractCardAbilityVersionKeys(entity, cardId, cardsMap, abilitiesMap) {
    const keys = new Set();
    const rawAbilities = Array.isArray(entity?.abilities) && entity.abilities.length > 0
        ? entity.abilities
        : (cardsMap.get(cardId)?.abilities || []);

    rawAbilities.forEach(ab => {
        const abId = typeof ab === 'string' ? ab : (ab?.abilityId || ab?.id);
        if (!abId) return;
        const explicitVer = Number(ab?.version ?? ab?.abilityVersion);
        const fallbackVer = Number(abilitiesMap.get(abId)?.version) || 1;
        const ver = (!isNaN(explicitVer) && explicitVer >= 1) ? explicitVer : fallbackVer;
        keys.add(formatAbilityVersionKey(abId, ver));
    });

    return Array.from(keys);
}

/**
 * Locates a player's Commander Avatar from unplayed setup state, player.lines.avatar,
 * player.avatar, or graveyard/banish zones.
 */
function findPlayerAvatar(state, slot) {
    const player = state?.players?.[slot];
    if (!player) return null;

    if (Array.isArray(player.lines?.avatar) && player.lines.avatar.length > 0) {
        return player.lines.avatar[0];
    }
    if (player.unplayedAvatar && typeof player.unplayedAvatar === 'object') {
        return player.unplayedAvatar;
    }
    if (player.avatar && typeof player.avatar === 'object') {
        return player.avatar;
    }

    for (const line of BATTLELINES) {
        const found = (player.lines?.[line] || []).find(c => String(c?.type || '').toLowerCase() === 'avatar');
        if (found) return found;
    }
    for (const pile of [player.discard, player.banish, player.deck, player.hand]) {
        const found = (pile || []).find(c => String(c?.type || '').toLowerCase() === 'avatar');
        if (found) return found;
    }

    return null;
}

/**
 * Filters out non-deck runtime spawns such as Player 2's starting Target Dummy (`p2_dum_...`)
 * or summoned tokens when reconstructing a deck after Turn 1 setup has already executed.
 */
function isSpawnedNonDeckEntity(entity, slot) {
    if (!entity || typeof entity !== 'object') return true;
    if (entity.isToken || entity.isSummoned) return true;

    const instId = String(entity.instanceId || '');
    if (instId.startsWith('p2_dum_')) return true;

    const cardId = resolveCardId(entity);
    if (slot === 'player2' && cardId === 'target_dummy' && !instId.startsWith('player2_c_')) {
        return true;
    }

    return false;
}

/**
 * Collects the 41 original deck card entities (1 Avatar + 40 standard cards) for a player slot.
 * Prefers untouched `originalDeck` or `unplayedDeck` + `unplayedAvatar`, and falls back to
 * deduplicated owned cards across `lines`, `deck`, `hand`, `discard`, `banish`, and `equator`.
 */
function collectOriginalDeckEntities(state, slot) {
    const player = state?.players?.[slot];
    if (!player || player.isDummy) return [];

    const avatarEntity = findPlayerAvatar(state, slot);

    // 1. Explicit originalDeck array if maintained by setup/engine
    if (Array.isArray(player.originalDeck) && player.originalDeck.length > 0) {
        const hasAvatarInList = player.originalDeck.some(c => String(c?.type || '').toLowerCase() === 'avatar');
        return (!hasAvatarInList && avatarEntity)
            ? [avatarEntity, ...player.originalDeck]
            : [...player.originalDeck];
    }

    // 2. Pre-setup unplayedDeck + unplayedAvatar (before flow.js startTurn mutates them)
    if (Array.isArray(player.unplayedDeck) && player.unplayedDeck.length > 0) {
        const av = player.unplayedAvatar || avatarEntity;
        const hasAvatarInList = player.unplayedDeck.some(c => String(c?.type || '').toLowerCase() === 'avatar');
        return (!hasAvatarInList && av)
            ? [av, ...player.unplayedDeck]
            : [...player.unplayedDeck];
    }

    // 3. Post-setup Turn 1 reconstruction across live zones (deduplicated by instanceId & object ref)
    const entities = [];
    const seenRefs = new Set();
    const seenInstanceIds = new Set();

    const addEntity = (entity) => {
        if (!entity || typeof entity !== 'object') return;
        if (seenRefs.has(entity)) return;
        if (entity.instanceId && seenInstanceIds.has(entity.instanceId)) return;

        const origOwner = entity.originalOwnerId || entity.ownerId || slot;
        if (origOwner !== slot) return;

        const isAvatar = String(entity.type || '').toLowerCase() === 'avatar';
        if (!isAvatar && isSpawnedNonDeckEntity(entity, slot)) return;

        seenRefs.add(entity);
        if (entity.instanceId) seenInstanceIds.add(entity.instanceId);
        entities.push(entity);
    };

    if (avatarEntity) addEntity(avatarEntity);

    for (const line of BATTLELINES) {
        (player.lines?.[line] || []).forEach(entity => {
            addEntity(entity);
            (entity?.attachments || []).forEach(addEntity);
        });
    }

    for (const pile of [player.deck, player.hand, player.discard, player.banish]) {
        (pile || []).forEach(addEntity);
    }

    (state?.equator || []).forEach(addEntity);

    return entities;
}

/**
 * Captures each player's original 41-card deck (with the Avatar stored directly inside `deck`
 * at copy count 1) along with pinned card & ability versions.
 */
export function captureInitialDecksSnapshot(rawState, catalogCards = [], catalogAbilities = []) {
    const state = parseGameState(rawState);
    if (!state || !state.players) return {};

    const { cardsMap, abilitiesMap } = buildCatalogMaps(catalogCards, catalogAbilities);
    const snapshot = {};

    for (const slot of ['player1', 'player2']) {
        const player = state.players[slot];
        if (!player || player.isDummy) continue;

        const originalEntities = collectOriginalDeckEntities(state, slot);
        if (originalEntities.length === 0) continue;

        const deckCounts = {};
        const abilityKeys = new Set();
        const tribeCounts = {};
        let avatarKey = null;
        let avatarTribe = null;

        originalEntities.forEach(entity => {
            const cardId = resolveCardId(entity);
            if (!cardId) return;

            const ver = resolveCardVersion(entity, cardId, cardsMap);
            const cvKey = formatCardVersionKey(cardId, ver);
            const copyIncrement = Number(entity?.count ?? entity?.copies) || 1;
            deckCounts[cvKey] = (deckCounts[cvKey] || 0) + copyIncrement;

            extractCardAbilityVersionKeys(entity, cardId, cardsMap, abilitiesMap)
                .forEach(k => abilityKeys.add(k));

            const catalogCard = cardsMap.get(cardId);
            const entityType = String(entity?.type || catalogCard?.type || '').toLowerCase();
            const tribe = entity?.tribe || catalogCard?.tribe;

            if (entityType === 'avatar') {
                avatarKey = cvKey;
                if (tribe && tribe !== 'Generic') avatarTribe = tribe;
            } else if (tribe && tribe !== 'Generic') {
                tribeCounts[tribe] = (tribeCounts[tribe] || 0) + copyIncrement;
            }
        });

        const dominantTribe = player.primaryTribe ||
            avatarTribe ||
            Object.entries(tribeCounts).sort((a, b) => b[1] - a[1])[0]?.[0] ||
            null;

        const aiDifficulty = player.aiDifficulty ? String(player.aiDifficulty).toUpperCase() : undefined;
        const aiProfile = player.aiProfile ? String(player.aiProfile).toUpperCase() : undefined;
        const aiBudgetMs = Number(player.aiBudgetMs) > 0 ? Number(player.aiBudgetMs) : undefined;

        snapshot[slot] = removeUndefinedFields({
            username: player.name || null,
            isAI: player.isAI ? true : undefined,
            isPassOnlyAI: player.isPassOnlyAI ? true : undefined,
            aiDifficulty: player.isAI ? aiDifficulty : undefined,
            aiProfile: player.isAI ? aiProfile : undefined,
            aiBudgetMs: player.isAI ? aiBudgetMs : undefined,
            deckId: player.deckId || player.deckName || undefined,
            primaryTribe: dominantTribe || undefined,
            mmrBefore: typeof player.mmr === 'number' ? player.mmr : (typeof player.rating === 'number' ? player.rating : undefined),
            avatarKey: avatarKey || undefined,
            deck: deckCounts,
            abilityKeys: Array.from(abilityKeys)
        });
    }

    return snapshot;
}

/**
 * Resolves which slot ('player1' or 'player2') an identifier (slot, username, or UID) maps to.
 */
function resolvePlayerSlot(identifier, slotMeta) {
    if (!identifier) return null;
    if (identifier === 'player1' || identifier === 'player2') return identifier;

    for (const slot of ['player1', 'player2']) {
        if (slotMeta[slot].uid && identifier === slotMeta[slot].uid) return slot;
        if (slotMeta[slot].username && identifier === slotMeta[slot].username) return slot;
    }
    return null;
}

/**
 * Determines winnerSlot and endReason from explicit completion metadata, forfeit actions,
 * or Avatar defeat on `player.lines.avatar`.
 */
function resolveMatchOutcome(roomData, finalState, actionEvents, completionMeta, slotMeta) {
    let endReason = completionMeta?.endReason || roomData?.endReason || finalState?.endReason || null;
    let winnerSlot = resolvePlayerSlot(
        completionMeta?.winnerSlot ||
        completionMeta?.winner ||
        roomData?.winnerSlot ||
        roomData?.winner ||
        finalState?.winnerSlot ||
        finalState?.winner ||
        finalState?.winnerId,
        slotMeta
    );

    const forfeitEvent = [...actionEvents].reverse().find(e => e && typeof e === 'object' && e.type === 'FORFEIT');
    if (forfeitEvent || endReason === 'forfeit') {
        if (!endReason) endReason = 'forfeit';
        if (!winnerSlot) {
            const forfeiterSlot = resolvePlayerSlot(
                completionMeta?.forfeitingSlot ||
                completionMeta?.forfeitingUid ||
                completionMeta?.forfeitingName ||
                forfeitEvent?.playerId ||
                forfeitEvent?.playerUid ||
                forfeitEvent?.playerName,
                slotMeta
            );
            if (forfeiterSlot === 'player1') winnerSlot = 'player2';
            else if (forfeiterSlot === 'player2') winnerSlot = 'player1';
        }
    }

    if (!winnerSlot && finalState?.players) {
        const isAvatarDefeated = (slot) => {
            const p = finalState.players[slot];
            if (!p) return false;
            const liveLineAvatar = p.lines?.avatar?.[0];
            if (liveLineAvatar) {
                return typeof liveLineAvatar.health === 'number' && liveLineAvatar.health <= 0;
            }
            const av = findPlayerAvatar(finalState, slot);
            if (av && typeof av.health === 'number' && av.health <= 0) return true;
            return Boolean(p.setupComplete && Array.isArray(p.lines?.avatar) && p.lines.avatar.length === 0);
        };

        const p1Dead = isAvatarDefeated('player1');
        const p2Dead = isAvatarDefeated('player2');

        if (p1Dead && !p2Dead) {
            winnerSlot = 'player2';
            if (!endReason) endReason = 'avatar_defeated';
        } else if (p2Dead && !p1Dead) {
            winnerSlot = 'player1';
            if (!endReason) endReason = 'avatar_defeated';
        } else if (p1Dead && p2Dead) {
            if (!endReason) endReason = 'draw';
        }
    }

    if (!endReason) {
        endReason = winnerSlot ? 'avatar_defeated' : 'completed';
    }

    return { winnerSlot, endReason };
}

/**
 * Builds the lean (~1.2 KB) `match_records/{gameId}` document containing match outcome metadata
 * and each player's original 41-card deck (with Avatar included in `deck`).
 * Returns `null` if a second opponent never joined (`isDummy` / `isOpen`).
 */
export function buildMatchRecord({
    gameId,
    roomData = {},
    finalState = null,
    actionLog = null,
    completionMeta = {},
    catalogCards = [],
    catalogAbilities = []
}) {
    const parsedState = parseGameState(finalState) || parseGameState(roomData?.turn_start_state) || {};

    if (isSandboxMatch(gameId, parsedState, roomData)) {
        return null;
    }

    if (parsedState?.players?.player2?.isDummy) {
        return null;
    }

    const slotMeta = {
        player1: {
            uid: roomData?.playerUids?.player1 || parsedState?.players?.player1?.uid || null,
            username: roomData?.players?.player1Name || parsedState?.players?.player1?.name || roomData?.participants?.[0] || null
        },
        player2: {
            uid: roomData?.playerUids?.player2 || parsedState?.players?.player2?.uid || null,
            username: roomData?.players?.player2Name || parsedState?.players?.player2?.name || roomData?.participants?.[1] || null
        }
    };

    const isAI = Boolean(
        parsedState?.players?.player1?.isAI ||
        parsedState?.players?.player2?.isAI ||
        roomData?.initialDecks?.player1?.isAI ||
        roomData?.initialDecks?.player2?.isAI ||
        roomData?.queueType === 'ai' ||
        roomData?.queueType === 'self_play'
    );

    const hasPlayer1 = Boolean(slotMeta.player1.uid || slotMeta.player1.username);
    const hasPlayer2 = Boolean(
        isAI ||
        ((slotMeta.player2.uid || (slotMeta.player2.username && slotMeta.player2.username !== 'Waiting...')) &&
            roomData?.isOpen !== true)
    );
    if (!hasPlayer1 || !hasPlayer2) {
        return null;
    }

    const rawActions = Array.isArray(actionLog)
        ? actionLog
        : (Array.isArray(roomData?.action_log) ? roomData.action_log : []);

    const startedAt = Number(roomData?.startedAt || parsedState?.startedAt || roomData?.createdAt || roomData?.updatedAt || Date.now());
    const endedAt = Number(completionMeta?.endedAt || roomData?.endedAt || Date.now());
    const durationMs = Math.max(0, endedAt - startedAt);
    const totalTurns = Math.max(1, Number(parsedState?.turnNumber ?? roomData?.turnNumber ?? 1) || 1);
    const firstPlayerSlot = resolvePlayerSlot(roomData?.firstPlayerSlot || parsedState?.firstPlayerId, slotMeta) || 'player1';

    const { winnerSlot, endReason } = resolveMatchOutcome(roomData, parsedState, rawActions, completionMeta, slotMeta);
    const loserSlot = winnerSlot === 'player1' ? 'player2' : (winnerSlot === 'player2' ? 'player1' : null);

    const winnerUid = winnerSlot ? (slotMeta[winnerSlot].uid || null) : null;
    const loserUid = loserSlot ? (slotMeta[loserSlot].uid || null) : null;
    const isValidForBalance = Boolean(winnerSlot) && !isAI && totalTurns >= 2 && endReason !== 'async_timeout';

    // Prefer the pre-match original deck snapshot captured at room creation / join
    const fallbackDecks = (!roomData?.initialDecks?.player1 || !roomData?.initialDecks?.player2)
        ? captureInitialDecksSnapshot(parsedState, catalogCards, catalogAbilities)
        : {};

    const initialDecks = {
        player1: roomData?.initialDecks?.player1 || fallbackDecks.player1 || { deck: {}, abilityKeys: [] },
        player2: roomData?.initialDecks?.player2 || fallbackDecks.player2 || { deck: {}, abilityKeys: [] }
    };

    const allAbilityVersionKeys = new Set([
        ...(initialDecks.player1.abilityKeys || []),
        ...(initialDecks.player2.abilityKeys || [])
    ]);

    const playersOutput = {};
    for (const slot of ['player1', 'player2']) {
        const snap = initialDecks[slot] || {};
        // Support both `snap.deck` and any legacy `snap.cards` key
        const deckMap = snap.deck || snap.cards || {};
        const avatarKey = snap.avatarKey || snap.avatar?.key || null;

        // Ensure the Avatar is always present inside `deck` at copy count 1
        if (avatarKey && !deckMap[avatarKey]) {
            deckMap[avatarKey] = 1;
        }

        const slotIsAI = Boolean(parsedState?.players?.[slot]?.isAI || snap.isAI);
        const rawDifficulty = parsedState?.players?.[slot]?.aiDifficulty || snap.aiDifficulty;
        const rawProfile = parsedState?.players?.[slot]?.aiProfile || snap.aiProfile;
        const rawBudget = Number(parsedState?.players?.[slot]?.aiBudgetMs ?? snap.aiBudgetMs);

        playersOutput[slot] = removeUndefinedFields({
            uid: slotMeta[slot].uid || null,
            username: slotMeta[slot].username || snap.username || null,
            wentFirst: firstPlayerSlot === slot,
            won: winnerSlot === slot,
            isAI: slotIsAI ? true : undefined,
            aiDifficulty: (slotIsAI && rawDifficulty) ? String(rawDifficulty).toUpperCase() : undefined,
            aiProfile: (slotIsAI && rawProfile) ? String(rawProfile).toUpperCase() : undefined,
            aiBudgetMs: (slotIsAI && Number.isFinite(rawBudget) && rawBudget > 0) ? rawBudget : undefined,
            mmrBefore: snap.mmrBefore,
            deckId: snap.deckId || undefined,
            primaryTribe: snap.primaryTribe || undefined,
            avatarKey: avatarKey || undefined,
            deck: deckMap
        });
    }

    // Build flat query arrays from the two players' original decks (including Avatars)
    const p1DeckKeys = new Set(Object.keys(playersOutput.player1.deck));
    const p2DeckKeys = new Set(Object.keys(playersOutput.player2.deck));

    const cardVersionKeys = Array.from(new Set([...p1DeckKeys, ...p2DeckKeys])).sort();
    const nonMirrorCardVersionKeys = cardVersionKeys.filter(
        k => p1DeckKeys.has(k) !== p2DeckKeys.has(k)
    );

    const cardCopyKeysSet = new Set();
    const nonMirrorCardCopyKeysSet = new Set();

    for (const slot of ['player1', 'player2']) {
        for (const [cvKey, copies] of Object.entries(playersOutput[slot].deck)) {
            if (!copies || copies <= 0) continue;
            const copyKey = formatCardCopyKey(cvKey, copies);
            cardCopyKeysSet.add(copyKey);
            if (nonMirrorCardVersionKeys.includes(cvKey)) {
                nonMirrorCardCopyKeysSet.add(copyKey);
            }
        }
    }

    const av1 = playersOutput.player1.avatarKey;
    const av2 = playersOutput.player2.avatarKey;
    const avatarMatchupKey = (av1 && av2) ? [av1, av2].sort().join('__vs__') : (av1 || av2 || null);
    const isAvatarMirror = Boolean(av1 && av2 && av1 === av2);

    const participantUids = Array.from(
        new Set([
            ...(Array.isArray(roomData?.participantUids) ? roomData.participantUids : []),
            slotMeta.player1.uid,
            slotMeta.player2.uid
        ].filter(Boolean))
    );

    const resolvedQueueType = roomData?.queueType === 'self_play'
        ? 'self_play'
        : (isAI ? 'ai' : (roomData?.queueType || 'open_queue'));

    const aiDifficulties = isAI
        ? Array.from(new Set(
            ['player1', 'player2']
                .map(s => playersOutput[s]?.aiDifficulty)
                .filter(Boolean)
        )).sort()
        : undefined;

    const aiProfiles = isAI
        ? Array.from(new Set(
            ['player1', 'player2']
                .map(s => playersOutput[s]?.aiProfile)
                .filter(Boolean)
        )).sort()
        : undefined;

    return removeUndefinedFields({
        gameId,
        schemaVersion: MATCH_RECORD_SCHEMA_VERSION,
        engineVersion: String(completionMeta?.engineVersion || parsedState?.engineVersion || roomData?.engineVersion || '1.0.0'),

        queueType: resolvedQueueType,
        isAI,
        aiDifficulties: aiDifficulties?.length ? aiDifficulties : undefined,
        aiProfiles: aiProfiles?.length ? aiProfiles : undefined,
        startedAt,
        endedAt,
        durationMs,
        totalTurns,

        firstPlayerSlot,
        winnerSlot: winnerSlot || null,
        winnerUid,
        loserUid,
        endReason,
        isValidForBalance,

        participantUids,
        avatarMatchupKey,
        isAvatarMirror,

        cardVersionKeys,
        nonMirrorCardVersionKeys,
        cardCopyKeys: Array.from(cardCopyKeysSet).sort(),
        nonMirrorCardCopyKeys: Array.from(nonMirrorCardCopyKeysSet).sort(),
        abilityVersionKeys: Array.from(allAbilityVersionKeys).sort(),

        players: playersOutput
    });
}