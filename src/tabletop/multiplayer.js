import { ClientState } from './client_state.js';
import { updateUI } from './renderer.js';
import {
    createGameRoom,
    subscribeToGameRoom,
    pushActionToLog,
    findOpenQueueRoom,
    sendDirectInvite,
    updateInviteStatus,
    markCompletedGameViewed,
    recordCompletedMatch
} from '../firebase.js';
import { initGame, joinGame, cloneGameState, executeSacrificeDecision, playCard, executeEntityAction, endTurn, instantiateEntity, GameEngine, startTurn } from '../engine/index.js';
import { generateAbilityDescription } from '../language_description.js';
import { showToast } from '../ui.js';
import { checkTurnStateForNotification } from '../profile.js';
import { getMatchPlayerSlot } from './match_identity.js';

const markedViewedGames = new Set();
let activeRoomUnsubscribe = null;
let lastReconstructedSnapshotKey = null;

function cleanupActiveRoomSubscription() {
    if (typeof activeRoomUnsubscribe === 'function') {
        try { activeRoomUnsubscribe(); } catch (e) { }
    }
    activeRoomUnsubscribe = null;
    lastReconstructedSnapshotKey = null;
}

const TIMELINE_STORAGE_PREFIX = 'henchies_timeline_';
const TIMELINE_IDB_NAME = 'henchies_timeline_db';
const TIMELINE_IDB_STORE = 'timelines';
const TIMELINE_KEYFRAME_INTERVAL = 40;
const NO_CHANGE = Symbol('NO_CHANGE');
const idbHydrationState = new Map(); // roomCode -> 'pending' | 'hydrated' | 'empty'
const idbHydrationPromises = new Map(); // roomCode -> Promise<Array>

function summarizeTimeline(timeline) {
    if (!Array.isArray(timeline) || timeline.length === 0) return 'empty (0 frames)';
    const first = timeline[0];
    const last = timeline[timeline.length - 1];
    const deltaCount = timeline.filter(f => f?.__isDelta).length;
    return `${timeline.length} frames (${deltaCount} deltas) | actionIndex=${first?.actionIndex ?? '?'}..${last?.actionIndex ?? '?'} | historyLogLength=${first?.historyLogLength ?? (first?.history_log?.length ?? '?')}..${last?.historyLogLength ?? (last?.history_log?.length ?? '?')}`;
}

function isPlainObject(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function deepClone(v) {
    if (v === null || typeof v !== 'object') return v;
    return JSON.parse(JSON.stringify(v));
}

function computeStateDelta(prev, next) {
    if (Object.is(prev, next)) return NO_CHANGE;
    if (next === undefined) return { __d_del: 1 };
    if (next === null || typeof next !== 'object') return next;

    if (Array.isArray(next)) {
        if (!Array.isArray(prev)) return { __d_set: deepClone(next) };
        const ops = {};
        let changedCount = 0;
        for (let i = 0; i < next.length; i++) {
            if (i >= prev.length) {
                ops[i] = { __d_set: deepClone(next[i]) };
                changedCount++;
            } else {
                const sub = computeStateDelta(prev[i], next[i]);
                if (sub !== NO_CHANGE) {
                    ops[i] = sub;
                    changedCount++;
                }
            }
        }
        if (changedCount === 0 && prev.length === next.length) return NO_CHANGE;
        if (next.length > 0 && changedCount > Math.max(2, Math.floor(next.length * 0.6))) {
            return { __d_set: deepClone(next) };
        }
        const out = { __d_arr: 1, len: next.length };
        if (changedCount > 0) out.ops = ops;
        return out;
    }

    if (!isPlainObject(prev)) return { __d_set: deepClone(next) };

    const patch = {};
    let hasChanges = false;
    const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
    for (const k of keys) {
        if (!(k in next) || next[k] === undefined) {
            if (k in prev && prev[k] !== undefined) {
                patch[k] = { __d_del: 1 };
                hasChanges = true;
            }
            continue;
        }
        if (!(k in prev) || prev[k] === undefined) {
            patch[k] = (next[k] !== null && typeof next[k] === 'object')
                ? { __d_set: deepClone(next[k]) }
                : next[k];
            hasChanges = true;
            continue;
        }
        const sub = computeStateDelta(prev[k], next[k]);
        if (sub !== NO_CHANGE) {
            patch[k] = sub;
            hasChanges = true;
        }
    }
    return hasChanges ? patch : NO_CHANGE;
}

function applyStateDelta(base, delta) {
    if (delta === undefined || delta === NO_CHANGE) return base;
    if (delta === null || typeof delta !== 'object') return delta;
    if (delta.__d_del) return undefined;
    if ('__d_set' in delta) return deepClone(delta.__d_set);

    if (delta.__d_arr) {
        const arr = Array.isArray(base) ? base.slice(0, delta.len) : new Array(delta.len);
        arr.length = delta.len;
        if (delta.ops) {
            for (const [idxStr, subDelta] of Object.entries(delta.ops)) {
                arr[Number(idxStr)] = applyStateDelta(arr[Number(idxStr)], subDelta);
            }
        }
        return arr;
    }

    const obj = isPlainObject(base) ? { ...base } : {};
    for (const [k, subDelta] of Object.entries(delta)) {
        if (subDelta && typeof subDelta === 'object' && subDelta.__d_del) {
            delete obj[k];
        } else {
            obj[k] = applyStateDelta(obj[k], subDelta);
        }
    }
    return obj;
}

function encodeDeltaFrame(prevFullState, nextFullState) {
    const rawDelta = computeStateDelta(prevFullState, nextFullState);
    return {
        __isDelta: true,
        actionIndex: nextFullState.actionIndex || 0,
        historyLogLength: typeof nextFullState.historyLogLength === 'number'
            ? nextFullState.historyLogLength
            : (Array.isArray(nextFullState.history_log) ? nextFullState.history_log.length : 0),
        delta: rawDelta === NO_CHANGE ? {} : rawDelta
    };
}

export function resolveTimelineState(timeline, targetIndex) {
    if (!Array.isArray(timeline) || targetIndex < 0 || targetIndex >= timeline.length) return null;
    const targetFrame = timeline[targetIndex];
    if (!targetFrame) return null;
    if (!targetFrame.__isDelta) return deepClone(targetFrame);

    let keyframeIdx = targetIndex;
    while (keyframeIdx > 0 && timeline[keyframeIdx]?.__isDelta) {
        keyframeIdx--;
    }
    const baseFrame = timeline[keyframeIdx];
    if (!baseFrame || baseFrame.__isDelta) return null;

    let state = deepClone(baseFrame);
    for (let i = keyframeIdx + 1; i <= targetIndex; i++) {
        const frame = timeline[i];
        if (!frame) continue;
        state = frame.__isDelta
            ? applyStateDelta(state, frame.delta)
            : deepClone(frame);
    }
    return state;
}
if (typeof window !== 'undefined') window.resolveTimelineState = resolveTimelineState;

function cleanupLegacyLocalStorageTimelines() {
    try {
        const keysToRemove = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k && k.startsWith(TIMELINE_STORAGE_PREFIX)) keysToRemove.push(k);
        }
        keysToRemove.forEach(k => localStorage.removeItem(k));
    } catch (e) { }
}
cleanupLegacyLocalStorageTimelines();

function openTimelineIDB() {
    return new Promise((resolve, reject) => {
        if (typeof indexedDB === 'undefined') return reject(new Error('IndexedDB unavailable'));
        const req = indexedDB.open(TIMELINE_IDB_NAME, 1);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(TIMELINE_IDB_STORE)) {
                db.createObjectStore(TIMELINE_IDB_STORE);
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function loadTimelineFromIDB(roomCode) {
    if (!roomCode) return [];
    try {
        const db = await openTimelineIDB();
        return await new Promise((resolve) => {
            const tx = db.transaction(TIMELINE_IDB_STORE, 'readonly');
            const req = tx.objectStore(TIMELINE_IDB_STORE).get(roomCode);
            req.onsuccess = () => {
                const res = Array.isArray(req.result) ? req.result : [];
                console.info(`[HISTORY-DEBUG] IDB load (${roomCode}): ${summarizeTimeline(res)}`);
                resolve(res);
            };
            req.onerror = () => {
                console.warn(`[HISTORY-DEBUG] IDB load error (${roomCode}):`, req.error);
                resolve([]);
            };
        });
    } catch (e) {
        console.warn(`[HISTORY-DEBUG] IDB open/load failed (${roomCode}):`, e);
        return [];
    }
}

async function saveTimelineToIDB(roomCode, timeline) {
    if (!roomCode || !Array.isArray(timeline) || timeline.length === 0) return;

    const pendingHydration = idbHydrationPromises.get(roomCode);
    let timelineToSave = timeline;
    if (pendingHydration) {
        const existing = await pendingHydration;
        if (Array.isArray(existing) && existing.length > 0) {
            const firstNewIdx = timeline[0]?.actionIndex ?? Infinity;
            const earlier = existing.filter(s => (s?.actionIndex ?? 0) < firstNewIdx);
            if (earlier.length > 0) {
                timelineToSave = [...earlier, ...timeline];
                if (ClientState.roomCode === roomCode) {
                    ClientState.historyTimeline = timelineToSave;
                }
            }
        }
    }

    console.info(`[HISTORY-DEBUG] IDB save (${roomCode}) [hydration=${idbHydrationState.get(roomCode) || 'none'}]: ${summarizeTimeline(timelineToSave)}`);
    try {
        const db = await openTimelineIDB();
        await new Promise((resolve) => {
            const tx = db.transaction(TIMELINE_IDB_STORE, 'readwrite');
            tx.objectStore(TIMELINE_IDB_STORE).put(timelineToSave, roomCode);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => {
                console.warn(`[HISTORY-DEBUG] IDB save transaction error (${roomCode}):`, tx.error);
                resolve(false);
            };
        });
    } catch (e) {
        console.warn(`[HISTORY-DEBUG] IDB save failed (${roomCode}):`, e);
    }
}

export async function clearPersistedTimeline(roomCode) {
    if (!roomCode) return;
    idbHydrationState.delete(roomCode);
    idbHydrationPromises.delete(roomCode);
    try { localStorage.removeItem(TIMELINE_STORAGE_PREFIX + roomCode); } catch (e) { }
    try {
        const db = await openTimelineIDB();
        const tx = db.transaction(TIMELINE_IDB_STORE, 'readwrite');
        tx.objectStore(TIMELINE_IDB_STORE).delete(roomCode);
    } catch (e) { }
}
if (typeof window !== 'undefined') window.clearPersistedTimeline = clearPersistedTimeline;

function compactTimelineSnapshot(state, isInitialFrame = false) {
    const snap = cloneGameState(state);
    snap.historyLogLength = typeof snap.historyLogLength === 'number'
        ? snap.historyLogLength
        : (Array.isArray(snap.history_log) ? snap.history_log.length : 0);

    if (!isInitialFrame) {
        snap.history_log = [];
        if (snap.players) {
            for (const pId of ['player1', 'player2']) {
                const p = snap.players[pId];
                if (!p) continue;
                delete p.startingDeck;
                if (Array.isArray(p.deck)) {
                    p.deck = p.deck.map(c => c ? ({
                        instanceId: c.instanceId,
                        id: c.id,
                        cardId: c.cardId,
                        name: c.name,
                        type: c.type,
                        tribe: c.tribe
                    }) : c);
                }
            }
        }
    }
    return snap;
}

function loadPersistedTimeline() {
    return [];
}

function savePersistedTimeline(roomCode, timeline) {
    if (!roomCode || !Array.isArray(timeline) || timeline.length === 0) return;
    saveTimelineToIDB(roomCode, timeline);
}

function hydrateTimelineFromIDB(roomCode) {
    if (!roomCode) return Promise.resolve([]);
    if (idbHydrationPromises.has(roomCode)) {
        return idbHydrationPromises.get(roomCode);
    }

    idbHydrationState.set(roomCode, 'pending');
    console.info(`[HISTORY-DEBUG] Starting async IDB hydration for ${roomCode}...`);

    const promise = loadTimelineFromIDB(roomCode).then((idbTimeline) => {
        idbHydrationState.set(roomCode, idbTimeline.length > 0 ? 'hydrated' : 'empty');
        if (!Array.isArray(idbTimeline) || idbTimeline.length === 0) {
            console.info(`[HISTORY-DEBUG] IDB hydration finished (${roomCode}): no prior frames stored.`);
            return [];
        }
        if (ClientState.roomCode && ClientState.roomCode !== roomCode) return idbTimeline;

        const current = Array.isArray(ClientState.historyTimeline) ? ClientState.historyTimeline : [];
        const currentFirstIdx = current[0]?.actionIndex ?? Infinity;
        const idbFirstIdx = idbTimeline[0]?.actionIndex ?? Infinity;

        console.info(`[HISTORY-DEBUG] IDB hydration merging (${roomCode}):`, {
            idbSummary: summarizeTimeline(idbTimeline),
            inMemorySummary: summarizeTimeline(current),
            idbFirstIdx,
            currentFirstIdx
        });

        if (current.length === 0 || idbFirstIdx < currentFirstIdx || idbTimeline.length > current.length) {
            const earlier = idbTimeline.filter(s => (s?.actionIndex ?? 0) < currentFirstIdx);
            ClientState.historyTimeline = current.length > 0 ? [...earlier, ...current] : idbTimeline;
            ClientState.historyTimelineRoomCode = roomCode;
            console.info(`[HISTORY-DEBUG] IDB hydration updated ClientState.historyTimeline: ${summarizeTimeline(ClientState.historyTimeline)}`);
            if (ClientState.gameState) updateUI();
        }
        return idbTimeline;
    }).finally(() => {
        idbHydrationPromises.delete(roomCode);
    });

    idbHydrationPromises.set(roomCode, promise);
    return promise;
}

function mergeHistoryTimeline(replayStates, data = null) {
    if (!Array.isArray(replayStates) || replayStates.length === 0) return;

    const hashRoom = typeof window !== 'undefined' ? window.location.hash.replace(/^#/, '').trim() : '';
    const currentRoom = ClientState.roomCode || data?.gameId || hashRoom || null;
    const beforeSummary = summarizeTimeline(ClientState.historyTimeline);

    if (
        ClientState.historyTimelineRoomCode !== currentRoom ||
        !Array.isArray(ClientState.historyTimeline) ||
        ClientState.historyTimeline.length === 0
    ) {
        ClientState.historyTimelineRoomCode = currentRoom;
        ClientState.historyTimeline = loadPersistedTimeline(currentRoom);
        if (idbHydrationState.get(currentRoom) !== 'pending') {
            hydrateTimelineFromIDB(currentRoom);
        }
    }

    const firstActionIndex = replayStates[0]?.actionIndex || 0;
    const hasNoActions = !Array.isArray(data?.action_log) || data.action_log.length === 0;
    const isFreshRestart = firstActionIndex === 0 && replayStates.length === 1 && hasNoActions;

    console.groupCollapsed(
        `[HISTORY-DEBUG] mergeHistoryTimeline (${currentRoom || 'no-room'}) | replay=${summarizeTimeline(replayStates)} | hydration=${idbHydrationState.get(currentRoom) || 'none'}`
    );
    console.log('Before merge ClientState.historyTimeline:', beforeSummary);
    console.log('Flags:', { firstActionIndex, hasNoActions, isFreshRestart, actionLogLen: data?.action_log?.length ?? 0 });

    if (isFreshRestart || ClientState.historyTimeline.length === 0) {
        const nextTimeline = [];
        let prevFull = null;
        replayStates.forEach((s, idx) => {
            const compacted = compactTimelineSnapshot(s, idx === 0);
            if (idx === 0 || idx % TIMELINE_KEYFRAME_INTERVAL === 0) {
                nextTimeline.push(compacted);
            } else {
                nextTimeline.push(encodeDeltaFrame(prevFull, compacted));
            }
            prevFull = compacted;
        });
        ClientState.historyTimeline = nextTimeline;
    } else {
        const preserved = ClientState.historyTimeline.filter(s => (s?.actionIndex || 0) < firstActionIndex);
        let prevFull = preserved.length > 0
            ? resolveTimelineState(preserved, preserved.length - 1)
            : null;

        const appended = [];
        replayStates.forEach((s, idx) => {
            const absoluteIdx = preserved.length + idx;
            const isInitial = preserved.length === 0 && idx === 0;
            const compacted = compactTimelineSnapshot(s, isInitial);
            if (!prevFull || isInitial || absoluteIdx % TIMELINE_KEYFRAME_INTERVAL === 0) {
                appended.push(compacted);
            } else {
                appended.push(encodeDeltaFrame(prevFull, compacted));
            }
            prevFull = compacted;
        });

        ClientState.historyTimeline = [...preserved, ...appended];
    }

    console.log('After merge ClientState.historyTimeline:', summarizeTimeline(ClientState.historyTimeline));
    console.groupEnd();

    savePersistedTimeline(currentRoom, ClientState.historyTimeline);
}

/**
 * Hydrates and validates a 41-card deck from ClientState.loadedUserDecks.
 * Reusable for both the local player's deck and a custom AI opponent deck.
 */
function hydrateAndValidateDeck(deckOption, deckLabel = 'Deck') {
    const loadedData = ClientState.loadedUserDecks[deckOption]?.deckData;

    if (!loadedData || loadedData.length !== 41) {
        showToast(`${deckLabel} is invalid or corrupted!`, 'error');
        return null;
    }

    try {
        const combinedCatalog = ClientState.allCardsRegistry;
        const rawAbs = ClientState.allAbilitiesRegistry;

        const hydratedDeck = [];
        let missingCards = 0;

        for (const savedCard of loadedData) {
            const cardId = savedCard.id || savedCard;
            const fresh = combinedCatalog.find(c => c.id === cardId);

            if (!fresh) {
                missingCards++;
                continue;
            }

            const clone = instantiateEntity(fresh, rawAbs, null, null);
            if (fresh.version !== undefined && clone.version === undefined) {
                clone.version = fresh.version;
            }
            if (clone.abilities) {
                clone.abilities.forEach(hyd => {
                    if (hyd) {
                        try { hyd.displayDescription = generateAbilityDescription(hyd, rawAbs, combinedCatalog, ClientState.customTribesList); } catch (e) { }
                    }
                });
            }
            hydratedDeck.push(clone);
        }

        if (missingCards > 0) {
            showToast(`Error: ${deckLabel} is missing ${missingCards} cards that were deleted from the studio. Please edit the deck.`, 'error');
            return null;
        }

        const avatars = hydratedDeck.filter(c => c.type === 'avatar');
        const standardCards = hydratedDeck.filter(c => c.type !== 'avatar');

        if (avatars.length !== 1 || standardCards.length !== 40) {
            showToast(`Invalid ${deckLabel}! Must contain exactly 1 Avatar and 40 cards.`, 'error');
            return null;
        }

        const counts = {};
        standardCards.forEach(c => counts[c.id] = (counts[c.id] || 0) + 1);
        const overFour = Object.values(counts).filter(cnt => cnt > 4);
        const exactlyFour = Object.values(counts).filter(cnt => cnt === 4);

        if (overFour.length > 0 || exactlyFour.length > 1) {
            showToast(`Invalid ${deckLabel}! Violates copy limits.`, 'error');
            return null;
        }

        return hydratedDeck;
    } catch (e) {
        console.warn(`[LAUNCH] Failed to hydrate ${deckLabel}:`, e);
        showToast(`Unable to load ${deckLabel}. Please try again.`, 'error');
        return null;
    }
}

export async function validateAndGetDeck() {
    const username = window.HenchiesPlayerProfile?.username?.trim() || '';
    if (!username) {
        showToast('No signed-in username is available. Please sign in again.', 'error');
        return null;
    }

    const deckOption = document.getElementById('setup-deck-select')?.value || '';
    if (!deckOption) {
        showToast('You must construct and select a valid 41-card deck to play!', 'error');
        return null;
    }

    const hydratedDeck = hydrateAndValidateDeck(deckOption, 'Selected deck');
    if (!hydratedDeck) return null;

    ClientState.activeBattleDeck = hydratedDeck;
    return username;
}

export async function handleQueueMatch(btn) {
    const username = await validateAndGetDeck();
    if (!username) return;

    btn.innerHTML = '⏳ Finding Match...';
    btn.disabled = true;

    const gameId = await findOpenQueueRoom(username);
    ClientState.roomCode = gameId;
    history.pushState(null, null, '#' + gameId);

    connectToMatch(gameId, username);
}

export async function handleAIMatch(btn) {
    const username = await validateAndGetDeck();
    if (!username) return;

    const localDeckOption = document.getElementById('setup-deck-select')?.value || '';
    if (localDeckOption) {
        localStorage.setItem('henchies_last_deck', localDeckOption);
    }

    // Resolve optional custom AI deck (defaults to mirroring the player's deck)
    const aiDeckOption = document.getElementById('setup-ai-deck-select')?.value || '';
    let aiBattleDeck = ClientState.activeBattleDeck;
    if (aiDeckOption) {
        const hydratedAIDeck = hydrateAndValidateDeck(aiDeckOption, `AI deck "${aiDeckOption}"`);
        if (!hydratedAIDeck) return;
        aiBattleDeck = hydratedAIDeck;
    }
    localStorage.setItem('henchies_last_ai_deck', aiDeckOption);

    // Resolve and validate selected AI difficulty and profile
    const validDifficulties = ['EASY', 'MEDIUM', 'HARD', 'UNFAIR'];
    const validProfiles = ['AGGRO', 'CONTROL', 'BALANCED'];

    const rawDifficulty = (
        document.getElementById('setup-ai-difficulty')?.value ||
        localStorage.getItem('henchies_ai_difficulty') ||
        'HARD'
    ).toUpperCase();
    const rawProfile = (
        document.getElementById('setup-ai-profile')?.value ||
        localStorage.getItem('henchies_ai_profile') ||
        'BALANCED'
    ).toUpperCase();

    const difficultyKey = validDifficulties.includes(rawDifficulty) ? rawDifficulty : 'HARD';
    const profileKey = validProfiles.includes(rawProfile) ? rawProfile : 'BALANCED';

    localStorage.setItem('henchies_ai_difficulty', difficultyKey);
    localStorage.setItem('henchies_ai_profile', profileKey);

    const formatLabel = (key) => key.charAt(0) + key.slice(1).toLowerCase();
    const aiDisplayName = `AI (${formatLabel(difficultyKey)} • ${formatLabel(profileKey)})`;

    const originalBtnLabel = btn ? btn.innerHTML : '🤖 Play vs AI';
    if (btn) {
        btn.innerHTML = '⏳ Loading...';
        btn.disabled = true;
    }

    try {
        cleanupActiveRoomSubscription();

        // Use ROOM_AI_ prefix so AI matches persist to Firestore and resume across navigation/devices,
        // while keeping TEST_* strictly reserved for Creator Studio / Deckbuilder sandboxes.
        const gameId = 'ROOM_AI_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
        ClientState.roomCode = gameId;
        ClientState.historyTimeline = [];
        ClientState.historyTimelineRoomCode = gameId;
        ClientState.historyPreview = null;

        ClientState.localPlayerRole = 'player1';
        ClientState.gameState = initGame(gameId, username, ClientState.activeBattleDeck, ClientState.allAbilitiesRegistry, ClientState.allCardsRegistry, ClientState.customTribesList);
        ClientState.gameState.queueType = 'ai';
        ClientState.gameState.players.player1.startingDeck = [...ClientState.activeBattleDeck];
        if (localDeckOption) ClientState.gameState.players.player1.deckId = localDeckOption;

        ClientState.gameState = joinGame(ClientState.gameState, aiDisplayName, aiBattleDeck);
        ClientState.gameState.queueType = 'ai';
        ClientState.gameState.players.player2.startingDeck = [...aiBattleDeck];
        ClientState.gameState.players.player2.isAI = true;
        ClientState.gameState.players.player2.aiDifficulty = difficultyKey;
        ClientState.gameState.players.player2.aiProfile = profileKey;
        if (aiDeckOption || localDeckOption) {
            ClientState.gameState.players.player2.deckId = aiDeckOption || localDeckOption;
        }

        const allowUndoChk = document.getElementById('setup-allow-undo');
        if (allowUndoChk) ClientState.gameState.rules.allowUndo = allowUndoChk.checked;

        const engine = new GameEngine(ClientState.gameState);
        startTurn(ClientState.gameState, engine);

        const createTimeout = new Promise((_, rej) => setTimeout(() => rej(new Error('Database write timeout')), 5000));
        await Promise.race([createGameRoom(gameId, ClientState.gameState), createTimeout]);

        history.pushState(null, null, '#' + gameId);

        activeRoomUnsubscribe = await subscribeToGameRoom(gameId, (data) => {
            if (data && data.turn_start_state) {
                reconstructStateFromLog(data);
            }
        });

        enterTabletop();
    } catch (err) {
        console.error('[AI-MATCH] Failed to create cloud AI room:', err);
        showToast('Failed to start AI match: ' + (err.message || 'Connection error'), 'error');
        if (btn) {
            btn.innerHTML = originalBtnLabel;
            btn.disabled = false;
        }
    }
}

export async function handleSendChallenge(btn) {
    const username = await validateAndGetDeck();
    if (!username) return;

    const toUser = document.getElementById('challenge-username').value.trim();
    if (!toUser) {
        showToast("Enter a friend's username to challenge them.", "error");
        return;
    }

    btn.innerHTML = '⏳...';
    btn.disabled = true;

    const gameId = 'ROOM_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5);
    const success = await sendDirectInvite(username, toUser, gameId);

    if (success) {
        ClientState.roomCode = gameId;
        history.pushState(null, null, '#' + gameId);
        connectToMatch(gameId, username);
        showToast("Challenge sent! Waiting for them to accept.", "success");
    } else {
        showToast("Failed to send challenge.", "error");
        btn.innerHTML = 'Send ⚔️';
        btn.disabled = false;
    }
}

export async function handleAcceptInvite(inviteId, gameId) {
    const username = await validateAndGetDeck();
    if (!username) return;

    await updateInviteStatus(inviteId, 'accepted');

    ClientState.roomCode = gameId;
    history.pushState(null, null, '#' + gameId);
    connectToMatch(gameId, username);
}

export async function handleResumeMatch(gameId) {
    if (typeof gameId !== 'string' || !gameId.trim() || ['undefined', 'null'].includes(gameId.trim().toLowerCase())) {
        showToast('Cannot open this match because its room ID is invalid. Refresh the lobby and try again.', 'error');
        return;
    }

    // Resuming an existing PvP or AI match does not require re-validating a deck in the lobby dropdown,
    // because both players' decks are already persisted inside the match's turn_start_state.
    const username = window.HenchiesPlayerProfile?.username?.trim() || '';
    if (!username) {
        showToast('No signed-in username is available. Please sign in again.', 'error');
        return;
    }

    ClientState.roomCode = gameId;
    history.pushState(null, null, '#' + gameId);
    connectToMatch(gameId, username);
}

export async function connectToMatch(gameId, username) {
    cleanupActiveRoomSubscription();
    ClientState.roomCode = gameId;
    ClientState.historyTimeline = loadPersistedTimeline(gameId);
    ClientState.historyTimelineRoomCode = gameId;
    ClientState.historyPreview = null;
    await hydrateTimelineFromIDB(gameId);
    const deckSelect = document.getElementById('setup-deck-select');
    const selectedDeckName = deckSelect?.value || '';
    if (selectedDeckName) {
        localStorage.setItem('henchies_last_deck', selectedDeckName);
    }

    let isJoining = true;

    const connectionTimeout = setTimeout(() => {
        if (isJoining) {
            isJoining = false;
            showToast('Connection timed out. Firebase may be unavailable or blocked.', 'error');
            const qBtn = document.getElementById('queue-match-btn');
            if (qBtn) { qBtn.innerHTML = '🎲 Queue for Random Match'; qBtn.disabled = false; }
        }
    }, 8000);

    try {
        activeRoomUnsubscribe = await subscribeToGameRoom(gameId, async (data) => {
            try {
                if (isJoining) {
                    clearTimeout(connectionTimeout);
                    isJoining = false;

                    if (!data || !data.turn_start_state) {
                        if (!ClientState.activeBattleDeck) {
                            await validateAndGetDeck();
                        }
                        if (!ClientState.activeBattleDeck) {
                            showToast("Cannot initialize match: No deck selected. Returning to lobby.", "error");
                            document.getElementById('match-setup-screen')?.classList.remove('hidden');
                            history.pushState(null, null, ' ');
                            isJoining = true;
                            return;
                        }
                        ClientState.localPlayerRole = 'player1';
                        ClientState.gameState = initGame(gameId, username, ClientState.activeBattleDeck, ClientState.allAbilitiesRegistry, ClientState.allCardsRegistry, ClientState.customTribesList);
                        ClientState.gameState.players.player1.startingDeck = [...ClientState.activeBattleDeck];
                        if (selectedDeckName) ClientState.gameState.players.player1.deckId = selectedDeckName;

                        const allowUndoChk = document.getElementById('setup-allow-undo');
                        if (allowUndoChk) ClientState.gameState.rules.allowUndo = allowUndoChk.checked;

                        const engine = new GameEngine(ClientState.gameState);
                        startTurn(ClientState.gameState, engine);

                        const createTimeout = new Promise((_, rej) => setTimeout(() => rej(new Error("Database write timeout")), 5000));
                        await Promise.race([createGameRoom(gameId, ClientState.gameState), createTimeout]);

                        enterTabletop();
                    } else {
                        const parsedState = JSON.parse(data.turn_start_state);
                        const localUid = window.HenchiesPlayerProfile?.uid || '';
                        const localPlayerId = getMatchPlayerSlot(data, localUid, username);
                        if (localPlayerId === 'player1') {
                            ClientState.localPlayerRole = 'player1';
                            reconstructStateFromLog(data);
                            enterTabletop();
                        } else if (localPlayerId === 'player2') {
                            ClientState.localPlayerRole = 'player2';
                            reconstructStateFromLog(data);
                            enterTabletop();
                        } else if (parsedState.players.player2.isDummy) {
                            if (!ClientState.activeBattleDeck) {
                                await validateAndGetDeck();
                            }
                            if (!ClientState.activeBattleDeck) {
                                showToast("Cannot join match: No deck selected. Returning to lobby.", "error");
                                document.getElementById('match-setup-screen')?.classList.remove('hidden');
                                history.pushState(null, null, ' ');
                                isJoining = true;
                                return;
                            }
                            ClientState.localPlayerRole = 'player2';
                            reconstructStateFromLog(data);
                            ClientState.gameState = joinGame(ClientState.gameState, username, ClientState.activeBattleDeck);
                            ClientState.gameState.players.player2.startingDeck = [...ClientState.activeBattleDeck];
                            if (selectedDeckName) ClientState.gameState.players.player2.deckId = selectedDeckName;
                            Object.defineProperty(ClientState.gameState, 'abilityCatalog', { value: ClientState.allAbilitiesRegistry, enumerable: false, configurable: true });
                            Object.defineProperty(ClientState.gameState, 'catalog', { value: ClientState.allCardsRegistry, enumerable: false, configurable: true });
                            Object.defineProperty(ClientState.gameState, 'tribeCatalog', { value: ClientState.customTribesList, enumerable: false, configurable: true });

                            if (ClientState.gameState.activePlayerId === 'player2' && !ClientState.gameState.players.player2.setupComplete) {
                                const engine = new GameEngine(ClientState.gameState);
                                startTurn(ClientState.gameState, engine);
                            }

                            ClientState.gameState.actionIndex = (ClientState.gameState.actionIndex || 0) + 1;
                            const actionPayload = { type: 'PLAYER_JOINED', actionIndex: ClientState.gameState.actionIndex, playerName: username };

                            const joinTimeout = new Promise((_, rej) => setTimeout(() => rej(new Error("Database write timeout")), 5000));
                            await Promise.race([pushActionToLog(gameId, actionPayload, JSON.stringify(ClientState.gameState), ClientState.gameState.history_log), joinTimeout]);

                            enterTabletop();
                        } else {
                            showToast("Room is already full!", "error");
                            const qBtn = document.getElementById('queue-match-btn');
                            if (qBtn) { qBtn.innerHTML = '🎲 Queue for Random Match'; qBtn.disabled = false; }
                        }
                    }
                } else {
                    if (data && data.turn_start_state) {
                        console.warn(`[DIAGNOSTIC-SYNC] Incoming Data Sync from Firebase. Action Log size: ${data.action_log ? data.action_log.length : 'none'}`);
                        reconstructStateFromLog(data);
                    }
                }
            } catch (innerErr) {
                console.error("Full match join error:", innerErr);
                showToast("Error joining match: " + (innerErr.message || "Unknown error"), "error");
                isJoining = true;
                const qBtn = document.getElementById('queue-match-btn');
                if (qBtn) { qBtn.innerHTML = '🎲 Queue for Random Match'; qBtn.disabled = false; }
            }
        });
    } catch (outerErr) {
        clearTimeout(connectionTimeout);
        showToast("Failed to connect to game servers: " + outerErr.message, "error");
        const qBtn = document.getElementById('queue-match-btn');
        if (qBtn) { qBtn.innerHTML = '🎲 Queue for Random Match'; qBtn.disabled = false; }
    }
}

export function enterTabletop() {
    document.getElementById('header-room-badge').innerText = `Lobby: ${ClientState.roomCode}`;

    document.getElementById('match-setup-screen')?.classList.add('hidden');
    const anchor = document.getElementById('lobby-anchor');
    if (anchor) anchor.style.display = 'none';

    document.getElementById('match-tabletop-screen').classList.remove('hidden');
    showToast(`Entered match tabletop as ${ClientState.localPlayerRole.toUpperCase()}!`, 'success');
    updateUI();
}

function buildSnapshotReconstructionKey(roomCode, data) {
    const rawTurnStart = typeof data.turn_start_state === 'string'
        ? `${data.turn_start_state.length}:${data.turn_start_state.slice(0, 64)}:${data.turn_start_state.slice(-64)}`
        : JSON.stringify(data.turn_start_state || '');
    const actionSig = Array.isArray(data.action_log)
        ? data.action_log.map(a => `${a?.type || ''}:${a?.actionIndex ?? ''}:${a?.targetIndex ?? ''}`).join('|')
        : '';
    return `${roomCode}::${data.status || 'active'}::${data.winner || ''}::${rawTurnStart}::${actionSig}`;
}

export function reconstructStateFromLog(data) {
    if (!data.turn_start_state) return;

    try {
        const roomCode = ClientState.roomCode || data?.gameId || '';
        const snapshotKey = buildSnapshotReconstructionKey(roomCode, data);

        // Skip duplicate Firestore server-ack snapshot echoes when we have already reconstructed
        // the exact same turn_start_state + action_log sequence (prevents mid-AI-search clobbering).
        if (
            snapshotKey === lastReconstructedSnapshotKey &&
            ClientState.gameState &&
            Array.isArray(ClientState.historyTimeline) &&
            ClientState.historyTimeline.length > 0
        ) {
            return;
        }
        lastReconstructedSnapshotKey = snapshotKey;

        const baseState = typeof data.turn_start_state === 'string'
            ? JSON.parse(data.turn_start_state)
            : cloneGameState(data.turn_start_state);

        console.info('[HISTORY-DEBUG] reconstructStateFromLog input:', {
            roomCode,
            baseTurn: baseState.turnNumber,
            baseActionIndex: baseState.actionIndex || 0,
            baseHistoryLogLen: Array.isArray(baseState.history_log) ? baseState.history_log.length : null,
            payloadHistoryLogLen: Array.isArray(data.history_log) ? data.history_log.length : null,
            actionLogLen: Array.isArray(data.action_log) ? data.action_log.length : 0
        });

        Object.defineProperty(baseState, 'abilityCatalog', { value: ClientState.allAbilitiesRegistry, enumerable: false, configurable: true });
        Object.defineProperty(baseState, 'catalog', { value: ClientState.allCardsRegistry, enumerable: false, configurable: true });
        Object.defineProperty(baseState, 'tribeCatalog', { value: ClientState.customTribesList, enumerable: false, configurable: true });

        ClientState.localReplayStates = [cloneGameState(baseState)];
        const liveState = cloneGameState(baseState);
        liveState.isReconstructing = true;

        ClientState.lastSafeUndoIndex = 0;
        let lastRealActionIndex = 0;

        if (data.action_log && data.action_log.length > 0) {
            const validActions = [];
            for (const action of data.action_log) {
                if (action.type === 'UNDO') {
                    const idx = validActions.findIndex(a => a.actionIndex === action.targetIndex);
                    if (idx !== -1) validActions.splice(idx, 1);
                    validActions.push(action);
                } else {
                    validActions.push(action);
                }
            }

            for (const action of validActions) {
                if (action.actionIndex && action.actionIndex <= (liveState.actionIndex || 0)) {
                    continue;
                }

                if (action.type === 'UNDO') {
                    console.log(`[REPLAY] Processed UNDO marker. Fast-forwarding clock to ${action.actionIndex}`);
                    liveState.actionIndex = action.actionIndex;
                    continue;
                }

                if (action.type === 'SACRIFICE_DECISION') {
                    const replayPlayer = liveState.players[liveState.activePlayerId];
                    const handCountBefore = replayPlayer?.hand?.length ?? null;
                    const resourceTotalsBefore = Object.fromEntries(
                        Object.entries(replayPlayer?.resources || {}).map(([key, value]) => [key, value.current])
                    );
                    console.info('[HARVEST_TRACE] Replaying sacrifice action', {
                        option: action.option,
                        cardId: action.cardId ?? null,
                        handCountBefore,
                        turnPhase: liveState.turnPhase
                    });
                    executeSacrificeDecision(liveState, action.option, action.cardId);
                    console.info('[HARVEST_TRACE] Replayed sacrifice result', {
                        option: action.option,
                        cardId: action.cardId ?? null,
                        handCountAfter: replayPlayer?.hand?.length ?? null,
                        resourceTotalsBefore,
                        resourceTotalsAfter: Object.fromEntries(
                            Object.entries(replayPlayer?.resources || {}).map(([key, value]) => [key, value.current])
                        ),
                        turnPhase: liveState.turnPhase
                    });
                } else if (action.type === 'PLAY_CARD') {
                    playCard(liveState, action.playerId, action.cardId, action.targetLine, action.chosenAbilityId, action.abilityTargetId);
                } else if (action.type === 'ENTITY_ACTION') {
                    executeEntityAction(liveState, action.playerId, action.entityId, action.actionType, action.abilityId, action.targetId, action.targetLine, action.abilityInstanceId);
                } else if (action.type === 'END_TURN') {
                    endTurn(liveState);
                } else if (action.type === 'FORFEIT') {
                    liveState.status = 'finished';
                    let forfeitingPlayerId = action.playerId;
                    if (!forfeitingPlayerId) {
                        if (liveState.players.player1.name === action.playerName) forfeitingPlayerId = 'player1';
                        else if (liveState.players.player2.name === action.playerName) forfeitingPlayerId = 'player2';
                    }
                    if (forfeitingPlayerId) {
                        liveState.winner = forfeitingPlayerId === 'player1' ? 'player2' : 'player1';
                        liveState.history_log.push({ text: `🏳️ ${action.playerName} forfeited the match.`, depth: 0 });
                    }
                }
                liveState.actionIndex = action.actionIndex;
                if (action.type !== 'UNDO') lastRealActionIndex = action.actionIndex;

                if (action.isUnsafe || action.type === 'END_TURN' || action.type === 'PLAYER_JOINED') {
                    ClientState.lastSafeUndoIndex = action.actionIndex;
                }

                ClientState.localReplayStates.push(cloneGameState(liveState));
            }
        }

        mergeHistoryTimeline(ClientState.localReplayStates, data);

        liveState.lastRealActionIndex = lastRealActionIndex;
        liveState.isReconstructing = false;
        ClientState.gameState = liveState;

        Object.defineProperty(ClientState.gameState, 'abilityCatalog', { value: ClientState.allAbilitiesRegistry, enumerable: false, configurable: true });
        Object.defineProperty(ClientState.gameState, 'catalog', { value: ClientState.allCardsRegistry, enumerable: false, configurable: true });
        Object.defineProperty(ClientState.gameState, 'tribeCatalog', { value: ClientState.customTribesList, enumerable: false, configurable: true });
        ClientState.replayStepIndex = Math.max(0, ClientState.localReplayStates.length - 1);
        updateUI();

        const localUsername = window.HenchiesPlayerProfile?.username?.trim() || '';
        const localUid = window.HenchiesPlayerProfile?.uid || '';
        const isAiMatch = Boolean(liveState.players?.player1?.isAI || liveState.players?.player2?.isAI);
        if (!isAiMatch) {
            checkTurnStateForNotification(ClientState.gameState, localUsername);
        }

        // 1. Cloud rooms (PvP and ROOM_AI_*): mark viewed in `games` and persist `match_records/{gameId}`
        if (liveState.status === 'finished' && ClientState.roomCode && (localUid || localUsername) && !ClientState.roomCode.startsWith('TEST_')) {
            const localPlayerId = getMatchPlayerSlot(data, localUid, localUsername);
            const isParticipant = Boolean(localPlayerId);

            if (isParticipant) {
                const alreadyMarkedFinished = data.status === 'finished' && (!liveState.winner || data.winner === liveState.winner);
                const alreadyViewedByMe =
                    (Array.isArray(data.viewedCompletedByUids) && data.viewedCompletedByUids.includes(localUid)) ||
                    (Array.isArray(data.viewedCompletedBy) && data.viewedCompletedBy.includes(localUsername));
                const dedupeKey = `${ClientState.roomCode}::${localUid || localUsername}`;

                if ((!alreadyMarkedFinished || !alreadyViewedByMe) && !markedViewedGames.has(dedupeKey)) {
                    markedViewedGames.add(dedupeKey);
                    markCompletedGameViewed(ClientState.roomCode, localUsername, {
                        winner: liveState.winner || null
                    }).then((ok) => {
                        if (!ok) markedViewedGames.delete(dedupeKey);
                    });
                }
            }
        } else if (
            // 2. Legacy local Player-vs-AI (`TEST_AI_`) matches: upload `match_records/{gameId}`
            // while excluding all Studio/Deckbuilder sandbox `TEST_` rooms (`PassAI` / non-`TEST_AI_`)
            liveState.status === 'finished' &&
            ClientState.roomCode?.startsWith('TEST_AI_') &&
            !liveState.players?.player2?.isPassOnlyAI
        ) {
            const aiDedupeKey = `${ClientState.roomCode}::ai_record`;
            if (!data.matchRecordSavedAt && !markedViewedGames.has(aiDedupeKey)) {
                markedViewedGames.add(aiDedupeKey);
                recordCompletedMatch(ClientState.roomCode, {
                    roomData: data,
                    finalState: liveState,
                    completionMeta: {
                        winner: liveState.winner || null
                    }
                }).then((saved) => {
                    if (!saved) markedViewedGames.delete(aiDedupeKey);
                });
            }
        }

    } catch (err) {
        console.error("Error reconstructing game state from log:", err);
        showToast("Error loading game state. Data may be out of sync.", "error");
    }
}