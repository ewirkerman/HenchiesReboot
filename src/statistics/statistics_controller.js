/**
 * src/statistics/statistics_controller.js
 * Controller & Data Aggregation layer for `statistics.html`.
 * Orchestrates catalog hydration, Firestore match_records queries, in-memory
 * report computation, version snapshot diffing, CSV exports, and DOM event delegation.
 */

import { CARD_CATALOG } from '../engine/index.js';
import { openInspectionModal, showToast, loadUI } from '../ui.js';
import {
    fetchCustomCards,
    fetchCustomAbilities,
    fetchCustomTribes,
    fetchCardVersions,
    fetchMatchRecords
} from '../firebase.js';
import { generateAbilityDescription } from '../language_description.js';
import { hydrateAbility } from '../engine/utils.js';
import { listenForForegroundNotifications } from '../profile.js';
import '../../components/main_nav.js';
import { StatisticsView } from './statistics_view.js';

export const AnalyticsState = {
    activeTab: 'cards',
    isDemoMode: false,
    rawRecords: [],
    cardsById: new Map(),
    abilitiesById: new Map(),
    allAbilitiesRegistry: [],
    tribesList: [],
    cardVersionsCache: new Map(),
    computed: null
};

export function parseVersionedKey(vKey) {
    const str = String(vKey || '');
    const atIdx = str.lastIndexOf('@v');
    if (atIdx === -1) return { id: str, version: 1 };
    return {
        id: str.slice(0, atIdx),
        version: Number(str.slice(atIdx + 2)) || 1
    };
}

function resolveTribeDisplay(tribeIdOrName) {
    if (!tribeIdOrName) return 'Generic';
    const found = AnalyticsState.tribesList.find(
        t => t.id === tribeIdOrName || (t.name && t.name.toLowerCase() === String(tribeIdOrName).toLowerCase())
    );
    return found ? found.name : tribeIdOrName;
}

function resolveCardNameAndVersion(versionedKey) {
    if (!versionedKey) return { id: '', name: 'Avatar', version: 1 };
    const parsed = parseVersionedKey(versionedKey);
    const card = AnalyticsState.cardsById.get(parsed.id);
    return {
        id: parsed.id,
        name: card?.name || parsed.id,
        version: parsed.version
    };
}

/**
 * Resolves Focus Input text into a server-pushdown filter for `fetchMatchRecords`.
 */
function parseFocusFilter(rawText) {
    const raw = (rawText || '').trim();
    if (!raw) return {};

    const bracketMatch = raw.match(/\[([^\]]+)\]/);
    const token = bracketMatch ? bracketMatch[1].trim() : raw;

    if (token.startsWith('ability_')) {
        return { abilityVersionKey: token.includes('@v') ? token : `${token}@v1` };
    }
    if (token.includes('#')) {
        return { cardCopyKey: token };
    }
    if (token.includes('@v')) {
        return { cardVersionKey: token };
    }

    for (const card of AnalyticsState.cardsById.values()) {
        if ((card.name || '').toLowerCase() === token.toLowerCase() || card.id === token) {
            return { cardVersionKey: `${card.id}@v${Number(card.version) || 1}` };
        }
    }
    return {};
}

/**
 * Generates deterministic in-memory sample match records from the loaded catalog
 * so all report views can be tested even before live matches accumulate.
 */
function generateSampleRecordsFromCatalog() {
    const allCards = Array.from(AnalyticsState.cardsById.values());
    const avatars = allCards.filter(c => String(c.type || '').toLowerCase() === 'avatar');
    const standard = allCards.filter(c => String(c.type || '').toLowerCase() !== 'avatar' && !c.hideFromDeckBuilder);

    const fallbackAvatars = avatars.length >= 2 ? avatars : [
        { id: 'card_demo_avatar_1', name: 'Ringmaster Ignis', type: 'avatar', tribe: 'Carnie', version: 2, abilities: [] },
        { id: 'card_demo_avatar_2', name: 'Unit-09 Prime', type: 'avatar', tribe: 'Robot', version: 1, abilities: [] }
    ];
    fallbackAvatars.forEach(a => { if (!AnalyticsState.cardsById.has(a.id)) AnalyticsState.cardsById.set(a.id, a); });

    const pool = standard.length >= 16 ? standard.slice(0, 28) : [
        { id: 'card_demo_101', name: 'Flame Juggler', type: 'unit', tribe: 'Carnie', cost: 2, version: 2, abilities: [] },
        { id: 'card_demo_102', name: 'Acrobat Scout', type: 'unit', tribe: 'Carnie', cost: 1, version: 1, abilities: [] },
        { id: 'card_demo_103', name: 'Iron Golem', type: 'unit', tribe: 'Robot', cost: 4, version: 2, abilities: [] },
        { id: 'card_demo_104', name: 'Spark Wrench', type: 'equipment', tribe: 'Robot', cost: 2, version: 1, abilities: [] },
        { id: 'card_demo_105', name: 'Rigged Cannon', type: 'artifact', tribe: 'Carnie', cost: 3, version: 1, abilities: [] },
        { id: 'card_demo_106', name: 'Overclock Surge', type: 'spell', tribe: 'Robot', cost: 3, version: 2, abilities: [] }
    ];
    pool.forEach(c => { if (!AnalyticsState.cardsById.has(c.id)) AnalyticsState.cardsById.set(c.id, c); });

    let seed = 421337;
    const rand = () => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed / 4294967296;
    };

    const buildSampleDeck = (av, useHistoricalVer) => {
        const avVer = useHistoricalVer && (Number(av.version) || 1) > 1 ? 1 : (Number(av.version) || 1);
        const avKey = `${av.id}@v${avVer}`;
        const deck = { [avKey]: 1 };
        const abilityKeys = new Set();
        let remaining = 40;
        let usedFourCopy = false;

        const shuffled = [...pool].sort(() => rand() - 0.5);
        for (const card of shuffled) {
            if (remaining <= 0) break;
            const maxAllowed = (!usedFourCopy && rand() > 0.78) ? 4 : 3;
            const copies = Math.min(remaining, Math.max(1, Math.floor(rand() * maxAllowed) + 1));
            if (copies === 4) usedFourCopy = true;

            const latestV = Number(card.version) || 1;
            const ver = (useHistoricalVer && latestV > 1 && rand() > 0.4) ? (latestV - 1) : latestV;
            deck[`${card.id}@v${ver}`] = copies;
            remaining -= copies;

            (card.abilities || []).forEach(ab => {
                const abId = ab.abilityId || ab.id || ab;
                const abVer = Number(ab.version || ab.abilityVersion) || 1;
                if (abId) abilityKeys.add(`${abId}@v${abVer}`);
            });
        }
        return { avKey, tribe: av.tribe || 'Carnie', deck, abilityKeys: Array.from(abilityKeys) };
    };

    const sampleRecords = [];
    const now = Date.now();
    const demoDiffs = ['EASY', 'MEDIUM', 'HARD', 'UNFAIR'];
    const demoProfiles = ['BALANCED', 'AGGRO', 'CONTROL'];

    for (let i = 0; i < 160; i++) {
        const av1 = fallbackAvatars[Math.floor(rand() * fallbackAvatars.length)];
        const av2 = fallbackAvatars[Math.floor(rand() * fallbackAvatars.length)];
        const olderPatch = i > 90;

        const d1 = buildSampleDeck(av1, olderPatch);
        const d2 = buildSampleDeck(av2, olderPatch);

        const p1Bias = Object.entries(d1.deck).reduce((acc, [k, cnt]) => acc + (k.endsWith('@v2') ? 0.015 * cnt : 0), 0.51);
        const p2Bias = Object.entries(d2.deck).reduce((acc, [k, cnt]) => acc + (k.endsWith('@v2') ? 0.015 * cnt : 0), 0.49);
        const p1Won = rand() < (0.5 + (p1Bias - p2Bias));

        const p1Keys = new Set(Object.keys(d1.deck));
        const p2Keys = new Set(Object.keys(d2.deck));
        const cardVersionKeys = Array.from(new Set([...p1Keys, ...p2Keys])).sort();
        const nonMirrorCardVersionKeys = cardVersionKeys.filter(k => p1Keys.has(k) !== p2Keys.has(k));

        const cardCopyKeys = [];
        const nonMirrorCardCopyKeys = [];
        for (const d of [d1, d2]) {
            for (const [k, cnt] of Object.entries(d.deck)) {
                const ck = `${k}#${cnt}`;
                if (!cardCopyKeys.includes(ck)) cardCopyKeys.push(ck);
                if (nonMirrorCardVersionKeys.includes(k) && !nonMirrorCardCopyKeys.includes(ck)) {
                    nonMirrorCardCopyKeys.push(ck);
                }
            }
        }

        const totalTurns = 5 + Math.floor(rand() * 11);
        const endedAt = now - i * 3600 * 1000 * 4;
        const durationMs = totalTurns * (55000 + Math.floor(rand() * 35000));
        const endReason = rand() > 0.84 ? 'forfeit' : 'avatar_defeated';

        const isSelfPlaySample = i >= 120 && i < 140;
        const isVsAiSample = i >= 140;
        const isAI = isSelfPlaySample || isVsAiSample;
        const queueType = isSelfPlaySample
            ? 'self_play'
            : (isVsAiSample ? 'ai' : (rand() > 0.25 ? 'open_queue' : 'direct_invite'));

        const p1Diff = isSelfPlaySample ? demoDiffs[i % demoDiffs.length] : undefined;
        const p1Prof = isSelfPlaySample ? demoProfiles[i % demoProfiles.length] : undefined;
        const p2Diff = isAI ? demoDiffs[(i + 2) % demoDiffs.length] : undefined;
        const p2Prof = isAI ? demoProfiles[(i + 1) % demoProfiles.length] : undefined;

        sampleRecords.push({
            gameId: isVsAiSample ? `TEST_AI_DEMO_${1000 + i}` : `DEMO_ROOM_${1000 + i}`,
            schemaVersion: 1,
            engineVersion: '1.0.0',
            queueType,
            isAI,
            ...(isAI ? {
                aiDifficulties: Array.from(new Set([p1Diff, p2Diff].filter(Boolean))),
                aiProfiles: Array.from(new Set([p1Prof, p2Prof].filter(Boolean)))
            } : {}),
            startedAt: endedAt - durationMs,
            endedAt,
            durationMs,
            totalTurns,
            firstPlayerSlot: 'player1',
            winnerSlot: p1Won ? 'player1' : 'player2',
            endReason,
            isValidForBalance: !isAI,
            avatarMatchupKey: [d1.avKey, d2.avKey].sort().join('__vs__'),
            isAvatarMirror: d1.avKey === d2.avKey,
            cardVersionKeys,
            nonMirrorCardVersionKeys,
            cardCopyKeys,
            nonMirrorCardCopyKeys,
            abilityVersionKeys: Array.from(new Set([...d1.abilityKeys, ...d2.abilityKeys])),
            players: {
                player1: {
                    uid: isSelfPlaySample ? null : `demo_u_${(i % 12) + 1}`,
                    username: isSelfPlaySample ? `AI_P1(${p1Prof})` : `Player_${(i % 12) + 1}`,
                    wentFirst: true,
                    won: p1Won,
                    ...(isSelfPlaySample ? { isAI: true, aiDifficulty: p1Diff, aiProfile: p1Prof, aiBudgetMs: 500 } : {}),
                    primaryTribe: d1.tribe,
                    avatarKey: d1.avKey,
                    deck: d1.deck
                },
                player2: {
                    uid: isAI ? null : `demo_u_${((i + 5) % 12) + 1}`,
                    username: isSelfPlaySample ? `AI_P2(${p2Prof})` : (isVsAiSample ? `AI (${p2Diff} • ${p2Prof})` : `Player_${((i + 5) % 12) + 1}`),
                    wentFirst: false,
                    won: !p1Won,
                    ...(isAI ? { isAI: true, aiDifficulty: p2Diff, aiProfile: p2Prof, ...(isSelfPlaySample ? { aiBudgetMs: 500 } : {}) } : {}),
                    primaryTribe: d2.tribe,
                    avatarKey: d2.avKey,
                    deck: d2.deck
                }
            }
        });
    }

    return sampleRecords;
}

/**
 * Pure aggregation engine transforming raw `match_records` into structured report maps.
 */
export function computeReports(records, { excludeMirrors = true, rollupVersions = false } = {}) {
    let firstPlayerWins = 0;
    let decidedMatches = 0;
    let totalTurnsSum = 0;
    let durationSum = 0;
    let durationCount = 0;
    const turnSamples = [];
    const endReasons = {};
    let minDate = Infinity;
    let maxDate = 0;

    const cardStatsMap = new Map();
    const cardByVersionOnlyMap = new Map();
    const abilityStatsMap = new Map();
    const avatarStatsMap = new Map();
    const matchupMatrixMap = new Map();
    const pairStatsMap = new Map();

    const ensureCardEntry = (map, key, cardId, version) => {
        if (!map.has(key)) {
            const catCard = AnalyticsState.cardsById.get(cardId);
            map.set(key, {
                key,
                cardId,
                version,
                versionsSeen: new Set([version]),
                name: catCard?.name || cardId,
                type: String(catCard?.type || 'unit').toLowerCase(),
                tribe: catCard?.tribe || 'Generic',
                cost: typeof catCard?.cost === 'object' ? (catCard.cost.tribeAmount || catCard.cost.carnie || 0) : (catCard?.cost ?? 0),
                inclusions: 0,
                totalCopiesIncluded: 0,
                mirrorMatches: 0,
                wins: 0,
                games: 0,
                firstWins: 0,
                firstGames: 0,
                secondWins: 0,
                secondGames: 0,
                byCopies: {
                    1: { wins: 0, games: 0, inclusions: 0 },
                    2: { wins: 0, games: 0, inclusions: 0 },
                    3: { wins: 0, games: 0, inclusions: 0 },
                    4: { wins: 0, games: 0, inclusions: 0 }
                }
            });
        } else {
            map.get(key).versionsSeen.add(version);
        }
        return map.get(key);
    };

    let totalDecks = 0;

    for (const rec of records) {
        const p1 = rec.players?.player1;
        const p2 = rec.players?.player2;
        if (!p1 || !p2) continue;

        totalDecks += 2;
        const turns = Number(rec.totalTurns) || 1;
        totalTurnsSum += turns;
        turnSamples.push(turns);

        if (rec.durationMs && rec.durationMs > 0) {
            durationSum += rec.durationMs;
            durationCount++;
        }
        if (rec.endedAt) {
            if (rec.endedAt < minDate) minDate = rec.endedAt;
            if (rec.endedAt > maxDate) maxDate = rec.endedAt;
        }

        const reason = rec.endReason || 'completed';
        endReasons[reason] = (endReasons[reason] || 0) + 1;

        const hasDecision = rec.winnerSlot === 'player1' || rec.winnerSlot === 'player2';
        if (hasDecision) {
            decidedMatches++;
            const firstSlot = rec.firstPlayerSlot || 'player1';
            if (rec.winnerSlot === firstSlot) firstPlayerWins++;
        }

        const buildDeckView = (deckObj, useRollup) => {
            const out = {};
            for (const [cvKey, cnt] of Object.entries(deckObj || {})) {
                if (!cnt || cnt <= 0) continue;
                const parsed = parseVersionedKey(cvKey);
                const targetKey = useRollup ? parsed.id : cvKey;
                out[targetKey] = {
                    copies: (out[targetKey]?.copies || 0) + cnt,
                    cardId: parsed.id,
                    version: parsed.version
                };
            }
            return out;
        };

        const d1Main = buildDeckView(p1.deck, rollupVersions);
        const d2Main = buildDeckView(p2.deck, rollupVersions);
        const d1Ver = buildDeckView(p1.deck, false);
        const d2Ver = buildDeckView(p2.deck, false);

        const processDeckPair = (targetMap, deckA, deckB) => {
            const keysA = new Set(Object.keys(deckA));
            const keysB = new Set(Object.keys(deckB));

            for (const k of keysA) {
                if (keysB.has(k)) {
                    const entry = ensureCardEntry(targetMap, k, deckA[k].cardId, deckA[k].version);
                    entry.mirrorMatches++;
                }
            }

            for (const [slotPlayer, deckView, oppDeckView] of [[p1, deckA, deckB], [p2, deckB, deckA]]) {
                for (const [k, info] of Object.entries(deckView)) {
                    const entry = ensureCardEntry(targetMap, k, info.cardId, info.version);
                    const copyBucket = Math.min(4, Math.max(1, info.copies));
                    entry.inclusions++;
                    entry.totalCopiesIncluded += info.copies;
                    entry.byCopies[copyBucket].inclusions++;

                    const isMirror = Boolean(oppDeckView[k]);
                    if (hasDecision && (!excludeMirrors || !isMirror)) {
                        entry.games++;
                        if (slotPlayer.won) entry.wins++;

                        entry.byCopies[copyBucket].games++;
                        if (slotPlayer.won) entry.byCopies[copyBucket].wins++;

                        if (slotPlayer.wentFirst) {
                            entry.firstGames++;
                            if (slotPlayer.won) entry.firstWins++;
                        } else {
                            entry.secondGames++;
                            if (slotPlayer.won) entry.secondWins++;
                        }
                    }
                }
            }
        };

        processDeckPair(cardStatsMap, d1Main, d2Main);
        processDeckPair(cardByVersionOnlyMap, d1Ver, d2Ver);

        // Ability Version Aggregation
        const collectDeckAbilities = (deckObj) => {
            const abMap = new Map();
            for (const [cvKey, copies] of Object.entries(deckObj || {})) {
                if (!copies || copies <= 0) continue;
                const { id: cardId } = parseVersionedKey(cvKey);
                const catCard = AnalyticsState.cardsById.get(cardId);
                (catCard?.abilities || []).forEach(ab => {
                    const abId = typeof ab === 'string' ? ab : (ab?.abilityId || ab?.id);
                    if (!abId) return;
                    const liveAb = AnalyticsState.abilitiesById.get(abId);
                    const abVer = Number(ab?.version || ab?.abilityVersion || liveAb?.version) || 1;
                    const abKey = rollupVersions ? abId : `${abId}@v${abVer}`;
                    abMap.set(abKey, {
                        abilityId: abId,
                        version: abVer,
                        cardCopies: (abMap.get(abKey)?.cardCopies || 0) + copies
                    });
                });
            }
            return abMap;
        };

        const p1Abs = collectDeckAbilities(p1.deck);
        const p2Abs = collectDeckAbilities(p2.deck);

        for (const [slotPlayer, myAbs, oppAbs] of [[p1, p1Abs, p2Abs], [p2, p2Abs, p1Abs]]) {
            for (const [abKey, info] of myAbs.entries()) {
                if (!abilityStatsMap.has(abKey)) {
                    const liveAb = AnalyticsState.abilitiesById.get(info.abilityId);
                    abilityStatsMap.set(abKey, {
                        key: abKey,
                        abilityId: info.abilityId,
                        version: info.version,
                        name: liveAb?.name || info.abilityId,
                        trigger: liveAb?.trigger || 'MANUAL',
                        inclusions: 0,
                        totalCarrierCopies: 0,
                        wins: 0,
                        games: 0
                    });
                }
                const abEntry = abilityStatsMap.get(abKey);
                abEntry.inclusions++;
                abEntry.totalCarrierCopies += info.cardCopies;

                const isAbMirror = oppAbs.has(abKey);
                if (hasDecision && (!excludeMirrors || !isAbMirror)) {
                    abEntry.games++;
                    if (slotPlayer.won) abEntry.wins++;
                }
            }
        }

        // Commander Avatar Leaderboard & 2D Matchup Matrix
        const rawAv1 = p1.avatarKey || Object.keys(p1.deck || {}).find(k => AnalyticsState.cardsById.get(parseVersionedKey(k).id)?.type === 'avatar');
        const rawAv2 = p2.avatarKey || Object.keys(p2.deck || {}).find(k => AnalyticsState.cardsById.get(parseVersionedKey(k).id)?.type === 'avatar');

        const avKey1 = rawAv1 ? (rollupVersions ? parseVersionedKey(rawAv1).id : rawAv1) : null;
        const avKey2 = rawAv2 ? (rollupVersions ? parseVersionedKey(rawAv2).id : rawAv2) : null;

        const ensureAvatar = (avKey, rawKey) => {
            if (!avKey) return null;
            if (!avatarStatsMap.has(avKey)) {
                const parsed = parseVersionedKey(rawKey);
                const cat = AnalyticsState.cardsById.get(parsed.id);
                avatarStatsMap.set(avKey, {
                    key: avKey,
                    cardId: parsed.id,
                    version: parsed.version,
                    name: cat?.name || parsed.id,
                    tribe: cat?.tribe || 'Generic',
                    picks: 0,
                    mirrors: 0,
                    wins: 0,
                    games: 0,
                    firstWins: 0,
                    firstGames: 0,
                    secondWins: 0,
                    secondGames: 0,
                    turnsSum: 0
                });
            }
            return avatarStatsMap.get(avKey);
        };

        const avStat1 = ensureAvatar(avKey1, rawAv1);
        const avStat2 = ensureAvatar(avKey2, rawAv2);

        if (avStat1) {
            avStat1.picks++;
            avStat1.turnsSum += turns;
        }
        if (avStat2) {
            avStat2.picks++;
            avStat2.turnsSum += turns;
        }

        if (avKey1 && avKey2) {
            const isAvMirror = avKey1 === avKey2;
            if (isAvMirror && avStat1) avStat1.mirrors++;

            if (hasDecision) {
                const cell12 = `${avKey1}||${avKey2}`;
                const cell21 = `${avKey2}||${avKey1}`;
                if (!matchupMatrixMap.has(cell12)) matchupMatrixMap.set(cell12, { wins: 0, games: 0 });
                if (!matchupMatrixMap.has(cell21)) matchupMatrixMap.set(cell21, { wins: 0, games: 0 });

                matchupMatrixMap.get(cell12).games++;
                if (p1.won) matchupMatrixMap.get(cell12).wins++;

                if (!isAvMirror) {
                    matchupMatrixMap.get(cell21).games++;
                    if (p2.won) matchupMatrixMap.get(cell21).wins++;
                }

                if (!excludeMirrors || !isAvMirror) {
                    if (avStat1) {
                        avStat1.games++;
                        if (p1.won) avStat1.wins++;
                        if (p1.wentFirst) { avStat1.firstGames++; if (p1.won) avStat1.firstWins++; }
                        else { avStat1.secondGames++; if (p1.won) avStat1.secondWins++; }
                    }
                    if (avStat2) {
                        avStat2.games++;
                        if (p2.won) avStat2.wins++;
                        if (p2.wentFirst) { avStat2.firstGames++; if (p2.won) avStat2.firstWins++; }
                        else { avStat2.secondGames++; if (p2.won) avStat2.secondWins++; }
                    }
                }
            }
        }

        // Card Synergy Co-occurrence Pairs (Non-Avatar cards in same deck)
        if (hasDecision) {
            for (const [slotPlayer, deckView] of [[p1, d1Main], [p2, d2Main]]) {
                const stdKeys = Object.keys(deckView)
                    .filter(k => String(AnalyticsState.cardsById.get(deckView[k].cardId)?.type || '').toLowerCase() !== 'avatar')
                    .sort();

                for (let i = 0; i < stdKeys.length; i++) {
                    for (let j = i + 1; j < stdKeys.length; j++) {
                        const pairKey = `${stdKeys[i]}__+__${stdKeys[j]}`;
                        if (!pairStatsMap.has(pairKey)) {
                            pairStatsMap.set(pairKey, {
                                keyA: stdKeys[i],
                                keyB: stdKeys[j],
                                wins: 0,
                                games: 0
                            });
                        }
                        const ps = pairStatsMap.get(pairKey);
                        ps.games++;
                        if (slotPlayer.won) ps.wins++;
                    }
                }
            }
        }
    }

    turnSamples.sort((a, b) => a - b);
    const medianTurns = turnSamples.length > 0
        ? turnSamples[Math.floor(turnSamples.length / 2)]
        : 0;

    return {
        totalMatches: records.length,
        totalDecks,
        decidedMatches,
        firstPlayerWins,
        avgTurns: records.length > 0 ? (totalTurnsSum / records.length) : 0,
        medianTurns,
        avgDurationMs: durationCount > 0 ? (durationSum / durationCount) : 0,
        endReasons,
        minDate: minDate < Infinity ? minDate : null,
        maxDate: maxDate > 0 ? maxDate : null,
        cardStatsMap,
        cardByVersionOnlyMap,
        abilityStatsMap,
        avatarStatsMap,
        matchupMatrixMap,
        pairStatsMap
    };
}

function buildMultiVersionCardGroups(comp, searchQuery) {
    const groupedByCard = new Map();

    for (const entry of comp.cardByVersionOnlyMap.values()) {
        if (!groupedByCard.has(entry.cardId)) groupedByCard.set(entry.cardId, []);
        groupedByCard.get(entry.cardId).push(entry);
    }

    for (const catCard of AnalyticsState.cardsById.values()) {
        const v = Number(catCard.version) || 1;
        if (v > 1 && !groupedByCard.has(catCard.id)) {
            groupedByCard.set(catCard.id, [{
                key: `${catCard.id}@v${v}`,
                cardId: catCard.id,
                version: v,
                name: catCard.name,
                tribe: catCard.tribe || 'Generic',
                type: catCard.type || 'unit',
                inclusions: 0,
                totalCopiesIncluded: 0,
                wins: 0,
                games: 0
            }]);
        }
    }

    const multiVersionCards = [];
    for (const [cardId, versions] of groupedByCard.entries()) {
        const catCard = AnalyticsState.cardsById.get(cardId);
        const latestCatalogVer = Number(catCard?.version) || 1;
        if (versions.length < 2 && latestCatalogVer < 2) continue;

        versions.sort((a, b) => b.version - a.version);
        const name = versions[0]?.name || catCard?.name || cardId;
        if (searchQuery && !`${name} ${cardId}`.toLowerCase().includes(searchQuery)) continue;

        multiVersionCards.push({ cardId, name, tribe: versions[0]?.tribe || catCard?.tribe, latestCatalogVer, versions });
    }

    return multiVersionCards;
}

function buildTopSynergyRows(comp, minPairedGames) {
    const synergyRows = [];
    for (const pair of comp.pairStatsMap.values()) {
        if (pair.games < minPairedGames) continue;
        const cA = comp.cardStatsMap.get(pair.keyA);
        const cB = comp.cardStatsMap.get(pair.keyB);
        if (!cA || !cB || cA.games === 0 || cB.games === 0) continue;

        const pairWr = pair.wins / pair.games;
        const expectedWr = ((cA.wins / cA.games) + (cB.wins / cB.games)) / 2;
        const lift = pairWr - expectedWr;

        synergyRows.push({
            cA,
            cB,
            games: pair.games,
            wins: pair.wins,
            pairWr,
            expectedWr,
            lift
        });
    }

    synergyRows.sort((a, b) => (b.lift - a.lift) || (b.games - a.games));
    return synergyRows.slice(0, 25);
}

export const StatisticsController = {
    async init() {
        try { await loadUI(); } catch (e) { }

        try {
            listenForForegroundNotifications((title, body) => {
                showToast(`Turn Update: ${body}`, 'info');
            });
        } catch (e) { }

        await this.hydrateCatalogData();
        this.bindEvents();
        await this.runTelemetryQuery();
    },

    async hydrateCatalogData() {
        try {
            const [tribes, customCards, rawAbs] = await Promise.all([
                fetchCustomTribes(),
                fetchCustomCards(),
                fetchCustomAbilities()
            ]);

            AnalyticsState.tribesList = tribes || [];
            StatisticsView.populateTribeFilter(AnalyticsState.tribesList);

            const customIds = new Set((customCards || []).map(c => c.id));
            const combinedCards = [
                ...CARD_CATALOG.filter(c => !customIds.has(c.id)),
                ...(customCards || [])
            ];

            AnalyticsState.allAbilitiesRegistry = (rawAbs || []).map(ab => {
                let desc = '';
                try { desc = generateAbilityDescription(ab, rawAbs, combinedCards, AnalyticsState.tribesList); } catch (e) { }
                const hydrated = { ...ab, version: Number(ab.version) || 1, displayDescription: desc };
                AnalyticsState.abilitiesById.set(ab.abilityId, hydrated);
                return hydrated;
            });

            combinedCards.forEach(c => {
                const clone = JSON.parse(JSON.stringify(c));
                clone.version = Number(clone.version) || 1;
                if (Array.isArray(clone.abilities)) {
                    clone.abilities = clone.abilities.map(ab => {
                        const hyd = hydrateAbility(ab, rawAbs || []);
                        if (hyd) {
                            hyd.version = Number(hyd.version || ab.abilityVersion) || 1;
                            try { hyd.displayDescription = generateAbilityDescription(hyd, rawAbs || [], combinedCards, AnalyticsState.tribesList); } catch (e) { }
                            return hyd;
                        }
                        return ab;
                    }).filter(Boolean);
                }
                AnalyticsState.cardsById.set(clone.id, clone);
            });

            StatisticsView.populateFocusDatalist(
                Array.from(AnalyticsState.cardsById.values()),
                Array.from(AnalyticsState.abilitiesById.values())
            );
        } catch (e) {
            console.error('Catalog hydration warning on statistics page:', e);
        }
    },

    bindEvents() {
        document.getElementById('btn-run-query')?.addEventListener('click', () => this.runTelemetryQuery());
        document.getElementById('btn-toggle-demo')?.addEventListener('click', () => this.toggleDemoMode());
        document.getElementById('btn-export-csv')?.addEventListener('click', () => this.exportCurrentCardReportCSV());
        document.getElementById('btn-clear-focus')?.addEventListener('click', () => {
            StatisticsView.clearFocusInput();
            this.runTelemetryQuery();
        });
        document.getElementById('btn-close-diff-modal')?.addEventListener('click', () => StatisticsView.closeDiffModal());

        document.getElementById('query-queue')?.addEventListener('change', (e) => {
            StatisticsView.syncAiFilterVisibility(e.target.value);
            this.runTelemetryQuery();
        });

        ['query-timeframe', 'query-ai-difficulty', 'query-ai-profile', 'query-limit', 'chk-balance-valid'].forEach(id => {
            document.getElementById(id)?.addEventListener('change', () => this.runTelemetryQuery());
        });

        ['query-min-games', 'chk-exclude-mirrors', 'chk-rollup-versions', 'table-tribe-filter', 'table-type-filter', 'report-sort'].forEach(id => {
            document.getElementById(id)?.addEventListener('change', () => this.refreshActiveView());
        });

        document.getElementById('table-search')?.addEventListener('input', () => this.refreshActiveView());

        document.querySelectorAll('.report-tab-btn').forEach(btn => {
            btn.addEventListener('click', () => {
                AnalyticsState.activeTab = btn.dataset.tab || 'cards';
                StatisticsView.setActiveTabUI(AnalyticsState.activeTab);
                this.refreshActiveView();
            });
        });

        // Event delegation for dynamically rendered report interactions
        document.getElementById('report-viewport')?.addEventListener('click', (e) => {
            const demoBtn = e.target.closest('[data-action="enable-demo"]');
            if (demoBtn) {
                this.toggleDemoMode(true);
                return;
            }

            const inspectBtn = e.target.closest('[data-inspect-card]');
            if (inspectBtn) {
                const cardId = inspectBtn.dataset.inspectCard;
                const version = Number(inspectBtn.dataset.inspectVersion) || 1;
                this.inspectReportCard(cardId, version);
                return;
            }

            const diffBtn = e.target.closest('[data-diff-card]');
            if (diffBtn) {
                const cardId = diffBtn.dataset.diffCard;
                const verA = Number(diffBtn.dataset.diffVa) || 1;
                const verB = Number(diffBtn.dataset.diffVb) || 1;
                this.openCardVersionDiff(cardId, verA, verB);
            }
        });
    },

    async runTelemetryQuery() {
        const uiFilters = StatisticsView.readFilterInputs();
        StatisticsView.syncAiFilterVisibility(uiFilters.queueMode);
        StatisticsView.setQueryLoading(true);

        try {
            const isAiCapableMode = ['WITH_AI', 'self_play', 'ai'].includes(uiFilters.queueMode);

            if (AnalyticsState.isDemoMode) {
                const allDemo = generateSampleRecordsFromCatalog();
                AnalyticsState.rawRecords = allDemo.filter(rec => {
                    if (!isAiCapableMode && rec.isAI) return false;
                    if (uiFilters.queueMode !== 'ALL' && uiFilters.queueMode !== 'WITH_AI' && rec.queueType !== uiFilters.queueMode) return false;
                    if (isAiCapableMode && uiFilters.aiDifficulty !== 'ALL' && !rec.aiDifficulties?.includes(uiFilters.aiDifficulty)) return false;
                    if (isAiCapableMode && uiFilters.aiProfile !== 'ALL' && !rec.aiProfiles?.includes(uiFilters.aiProfile)) return false;
                    return true;
                });
                this.refreshActiveView();
                return;
            }

            const now = Date.now();
            const tfMs = {
                '24H': 86400e3,
                '7D': 7 * 86400e3,
                '30D': 30 * 86400e3,
                '90D': 90 * 86400e3
            }[uiFilters.timeframe] || null;

            const queryFilters = {
                ...parseFocusFilter(uiFilters.focusText),
                onlyValidForBalance: uiFilters.onlyValidForBalance && !isAiCapableMode,
                excludeMirrors: uiFilters.excludeMirrors,
                includeAI: isAiCapableMode,
                aiDifficulty: (isAiCapableMode && uiFilters.aiDifficulty !== 'ALL') ? uiFilters.aiDifficulty : null,
                aiProfile: (isAiCapableMode && uiFilters.aiProfile !== 'ALL') ? uiFilters.aiProfile : null,
                queueType: (uiFilters.queueMode === 'ALL' || uiFilters.queueMode === 'WITH_AI') ? null : uiFilters.queueMode,
                sinceTimestamp: tfMs ? (now - tfMs) : null,
                maxResults: uiFilters.maxResults
            };

            let fetched = await fetchMatchRecords(queryFilters);
            if (isAiCapableMode && uiFilters.onlyValidForBalance) {
                fetched = fetched.filter(rec =>
                    Boolean(rec.winnerSlot) &&
                    (Number(rec.totalTurns) || 0) >= 2 &&
                    rec.endReason !== 'async_timeout'
                );
            }
            AnalyticsState.rawRecords = fetched;
            this.refreshActiveView();
        } catch (err) {
            console.error('Failed to run statistics report:', err);
            showToast('Failed to query match records.', 'error');
        } finally {
            StatisticsView.setQueryLoading(false);
        }
    },

    refreshActiveView() {
        const filters = StatisticsView.readFilterInputs();

        if (!AnalyticsState.rawRecords || AnalyticsState.rawRecords.length === 0) {
            const emptyComp = computeReports([], filters);
            AnalyticsState.computed = emptyComp;
            StatisticsView.updateKPIStrip(emptyComp);
            StatisticsView.renderEmptyState();
            return;
        }

        const comp = computeReports(AnalyticsState.rawRecords, {
            excludeMirrors: filters.excludeMirrors,
            rollupVersions: filters.rollupVersions
        });
        AnalyticsState.computed = comp;
        StatisticsView.updateKPIStrip(comp);

        switch (AnalyticsState.activeTab) {
            case 'versions': {
                const groups = buildMultiVersionCardGroups(comp, filters.searchQuery);
                StatisticsView.renderVersionsTab(groups, resolveTribeDisplay);
                break;
            }
            case 'abilities':
                StatisticsView.renderAbilitiesTab(comp, filters);
                break;
            case 'avatars':
                StatisticsView.renderAvatarsTab(comp, filters, resolveTribeDisplay);
                break;
            case 'synergy': {
                const minPairedGames = Math.max(2, filters.minGames);
                const topSynergies = buildTopSynergyRows(comp, minPairedGames);
                const recentMatches = AnalyticsState.rawRecords.slice(0, 25);
                StatisticsView.renderSynergyAndLedgerTab(topSynergies, recentMatches, minPairedGames, resolveCardNameAndVersion);
                break;
            }
            case 'cards':
            default:
                StatisticsView.renderCardsTab(comp, filters, resolveTribeDisplay);
                break;
        }
    },

    toggleDemoMode(forceState) {
        AnalyticsState.isDemoMode = typeof forceState === 'boolean' ? forceState : !AnalyticsState.isDemoMode;
        StatisticsView.setDemoModeUI(AnalyticsState.isDemoMode);
        this.runTelemetryQuery();
    },

    async inspectReportCard(cardId, version) {
        let targetCard = AnalyticsState.cardsById.get(cardId);
        let abilityPool = AnalyticsState.allAbilitiesRegistry;

        if (targetCard && version && Number(targetCard.version || 1) !== Number(version)) {
            let versions = AnalyticsState.cardVersionsCache.get(cardId);
            if (!versions) {
                versions = await fetchCardVersions(cardId);
                AnalyticsState.cardVersionsCache.set(cardId, versions || []);
            }
            const snap = (versions || []).find(v => Number(v.version) === Number(version));
            if (snap) {
                targetCard = JSON.parse(JSON.stringify(snap));
                if (Array.isArray(snap.abilitySnapshots) && snap.abilitySnapshots.length > 0) {
                    abilityPool = [...snap.abilitySnapshots, ...AnalyticsState.allAbilitiesRegistry];
                }
                targetCard.abilities = (targetCard.abilities || []).map(a => hydrateAbility(a, abilityPool)).filter(Boolean);
            }
        }

        if (targetCard) {
            openInspectionModal(targetCard, abilityPool);
        } else {
            showToast(`Card '${cardId}' is not in the active catalog.`, 'warning');
        }
    },

    async openCardVersionDiff(cardId, verA, verB) {
        const catCard = AnalyticsState.cardsById.get(cardId);
        StatisticsView.openDiffModalLoading(`${catCard?.name || cardId}: v${verA} → v${verB}`);

        let versions = AnalyticsState.cardVersionsCache.get(cardId);
        if (!versions) {
            versions = await fetchCardVersions(cardId);
            AnalyticsState.cardVersionsCache.set(cardId, versions || []);
        }

        const snapA = (versions || []).find(v => Number(v.version) === Number(verA));
        const snapB = (versions || []).find(v => Number(v.version) === Number(verB)) ||
            (Number(catCard?.version) === Number(verB) ? catCard : null);

        if (!snapA || !snapB) {
            StatisticsView.renderDiffModalContent({ changes: [], verA, verB, missingSnapshots: true });
            return;
        }

        const fields = [
            ['Cost', 'cost'],
            ['Type', 'type'],
            ['Tribe', 'tribe'],
            ['Genus', 'genus'],
            ['Family', 'family'],
            ['Strength', 'strength'],
            ['Health', 'maxHealth'],
            ['Power', 'power'],
            ['Default Line', 'defaultLine']
        ];

        const changes = [];
        for (const [label, key] of fields) {
            const valA = snapA[key] ?? '—';
            const valB = snapB[key] ?? '—';
            if (String(valA) !== String(valB)) {
                changes.push({ label, before: String(valA), after: String(valB) });
            }
        }

        const fmtAbs = (snap) => (snap.abilities || []).map(a => {
            const id = a.abilityId || a.id || a;
            const abName = AnalyticsState.abilitiesById.get(id)?.name || a.name || id;
            const v = a.abilityVersion || a.version || 1;
            const x = a.paramX !== null && a.paramX !== undefined ? ` (X=${a.paramX})` : '';
            return `${abName} [v${v}]${x}`;
        }).join(', ') || 'None';

        const absA = fmtAbs(snapA);
        const absB = fmtAbs(snapB);
        if (absA !== absB) {
            changes.push({ label: 'Assigned Abilities', before: absA, after: absB });
        }

        StatisticsView.renderDiffModalContent({ changes, verA, verB, missingSnapshots: false });
    },

    exportCurrentCardReportCSV() {
        const comp = AnalyticsState.computed;
        if (!comp || comp.cardStatsMap.size === 0) {
            showToast('No report data to export.', 'warning');
            return;
        }

        const headers = [
            'CardKey', 'CardId', 'Name', 'Version', 'Tribe', 'Type', 'Cost',
            'DeckInclusions', 'MetaSharePct', 'AvgCopies',
            'Wins', 'Games', 'WinRatePct',
            'WR_1x', 'Games_1x', 'WR_2x', 'Games_2x', 'WR_3x', 'Games_3x', 'WR_4x', 'Games_4x'
        ];

        const lines = [headers.join(',')];
        for (const r of comp.cardStatsMap.values()) {
            const wr = r.games > 0 ? ((r.wins / r.games) * 100).toFixed(2) : '';
            const share = comp.totalDecks > 0 ? ((r.inclusions / comp.totalDecks) * 100).toFixed(2) : '0';
            const avgC = r.inclusions > 0 ? (r.totalCopiesIncluded / r.inclusions).toFixed(2) : '0';
            const cPct = n => r.byCopies[n].games > 0 ? ((r.byCopies[n].wins / r.byCopies[n].games) * 100).toFixed(2) : '';

            const row = [
                r.key, r.cardId, `"${String(r.name).replace(/"/g, '""')}"`, r.version,
                `"${String(resolveTribeDisplay(r.tribe)).replace(/"/g, '""')}"`, r.type, r.cost,
                r.inclusions, share, avgC,
                r.wins, r.games, wr,
                cPct(1), r.byCopies[1].games,
                cPct(2), r.byCopies[2].games,
                cPct(3), r.byCopies[3].games,
                cPct(4), r.byCopies[4].games
            ];
            lines.push(row.join(','));
        }

        const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `henchies_balance_report_${new Date().toISOString().slice(0, 10)}.csv`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        showToast('CSV report downloaded!', 'success');
    }
};

document.addEventListener('DOMContentLoaded', () => StatisticsController.init());