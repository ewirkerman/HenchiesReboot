/**
 * Henchies 2 Firebase Persistence & Multiplayer Sync Module
 * Includes Firestore real-time snapshot sync + LocalStorage fallback for seamless local/offline testing.
 * Updated to include Anonymous Authentication to pass Firestore security rules,
 * immutable version snapshots for Cards and Abilities, and end-of-game Match Records.
 */

import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js';
import {
    getFirestore, doc, setDoc, getDoc, onSnapshot, updateDoc, arrayUnion, collection, getDocs, addDoc, deleteDoc, query, where, runTransaction, writeBatch, limit, startAfter
} from 'https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js';
import { getStorage, ref, uploadBytes, getDownloadURL } from 'https://www.gstatic.com/firebasejs/10.8.0/firebase-storage.js';
import {
    getAuth, onAuthStateChanged, GoogleAuthProvider, signInWithCredential,
    createUserWithEmailAndPassword, signInWithEmailAndPassword, sendEmailVerification,
    sendPasswordResetEmail, signOut, setPersistence, browserLocalPersistence, browserSessionPersistence
} from 'https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js';
// NEW: Imported getToken and onMessage for profile.js notification refactor
import { getMessaging, getToken, onMessage } from 'https://www.gstatic.com/firebasejs/10.8.0/firebase-messaging.js';
import { normalizeGameRoom, removeUndefinedFields } from './firestore_utils.js';
import { captureInitialDecksSnapshot, buildMatchRecord, parseGameState, isSandboxMatch } from './match_records.js';

// Default Firebase Configuration
const firebaseConfig = {
    apiKey: "AIzaSyACHtGdXLq9TNZZchfrx46pUQcGb6ndtAI",
    authDomain: "henchies-reboot.firebaseapp.com",
    projectId: "henchies-reboot",
    storageBucket: "henchies-reboot.firebasestorage.app",
    messagingSenderId: "641284877771",
    appId: "1:641284877771:web:0497d79a089e6ca2831a4e"
};

let app, db, storage, auth, messaging;
let isFirebaseOnline = false;
let authReady = false;

// Aggressive RAM Cache to prevent Firestore read spikes
const memoryCache = {
    cards: null,
    abilities: null,
    tribes: null,
    decks: {}
};

let authResolved = false;
let authWaiters = [];
const resolveAuth = () => {
    console.log("[DIAGNOSTIC] resolveAuth called. isFirebaseOnline:", isFirebaseOnline, "authReady:", authReady);
    authResolved = true;
    authWaiters.forEach(resolve => resolve(isFirebaseOnline && authReady));
    authWaiters = [];
};

try {
    app = initializeApp(firebaseConfig);
    db = getFirestore(app);
    storage = getStorage(app);
    auth = getAuth(app);
    console.log("[DIAGNOSTIC] Firebase initializeApp called successfully.");

    try {
        messaging = getMessaging(app);
    } catch (e) {
        console.warn("Firebase Messaging not supported in this environment.", e);
    }

    // Preserve restored provider sessions; only create an anonymous user when needed.
    onAuthStateChanged(auth, (user) => {
        console.log("[DIAGNOSTIC] onAuthStateChanged fired. User:", user ? user.uid : "null");
        if (user) {
            authReady = true;
            isFirebaseOnline = true;
            console.log("🔥 Firebase initialized and User Authenticated. UID:", user.uid);
            resolveAuth();
        } else {
            authReady = false;
            resolveAuth();
        }
    });

} catch (e) {
    console.warn("⚠️ Firebase credentials offline/unconfigured. Falling back to LocalStorage sync.", e);
    isFirebaseOnline = false;
    resolveAuth();
}

const isReadyForDB = () => {
    console.log("[DIAGNOSTIC] isReadyForDB check started. authResolved:", authResolved);
    return new Promise((resolve) => {
        if (authResolved) {
            console.log("[DIAGNOSTIC] isReadyForDB returning immediate result:", (isFirebaseOnline && authReady));
            resolve(isFirebaseOnline && authReady);
        } else {
            console.log("[DIAGNOSTIC] isReadyForDB waiting for auth resolution...");
            authWaiters.push(resolve);
            // Safety timeout: if auth takes more than 3 seconds, assume offline and unlock the app
            setTimeout(() => {
                if (!authResolved) {
                    console.warn("[FIREBASE] Auth initialization timed out after 3 seconds. Forcing offline mode.");
                    isFirebaseOnline = false;
                    resolveAuth();
                }
            }, 3000);
        }
    });
};

// ---------------------------------------------------------------------------
// GAME ROOM & MULTIPLAYER SYNC API
// ---------------------------------------------------------------------------

// Tracks gameIds already recorded in this client session to avoid redundant transactions
const recordedMatchSessionSet = new Set();

/**
 * Inspects a game state or action payload to detect whether the match has reached completion.
 */
function detectMatchCompletion(actionPayload, parsedState) {
    if (actionPayload?.type === 'FORFEIT') {
        const forfeitingSlot = actionPayload.playerId;
        const winner = forfeitingSlot === 'player1'
            ? 'player2'
            : (forfeitingSlot === 'player2' ? 'player1' : null);
        return { isFinished: true, endReason: 'forfeit', winner };
    }
    if (
        parsedState?.status === 'finished' ||
        parsedState?.gameOver === true ||
        Boolean(parsedState?.winner || parsedState?.winnerId || parsedState?.winnerSlot) ||
        actionPayload?.status === 'finished' ||
        actionPayload?.gameOver === true
    ) {
        return {
            isFinished: true,
            endReason: parsedState?.endReason || actionPayload?.endReason || null,
            winner: parsedState?.winner || parsedState?.winnerId || actionPayload?.winner || null
        };
    }
    return { isFinished: false };
}

export async function createGameRoom(gameId, state) {
    const currentUid = auth?.currentUser?.uid;
    const now = Date.now();
    const isAiMatch = Boolean(state.players?.player1?.isAI || state.players?.player2?.isAI);
    const initialDecks = captureInitialDecksSnapshot(
        state,
        memoryCache.cards || [],
        memoryCache.abilities || []
    );

    const payload = removeUndefinedFields({
        gameId,
        status: state.status,
        isOpen: isAiMatch ? false : true,
        isAI: isAiMatch,
        queueType: state.queueType || (isAiMatch ? 'ai' : 'open_queue'),
        engineVersion: state.engineVersion || '1.0.0',
        firstPlayerSlot: state.firstPlayerId || state.activePlayerId || 'player1',
        startedAt: state.startedAt || now,
        initialDecks,
        participants: [state.players.player1.name],
        participantUids: currentUid ? [currentUid] : [],
        playerUids: currentUid ? { player1: currentUid } : {},
        viewedCompletedBy: [],
        viewedCompletedByUids: [],
        turnNumber: state.turnNumber,
        activePlayerId: state.activePlayerId,
        turnPhase: state.turnPhase,
        players: {
            player1Name: state.players.player1.name,
            player2Name: state.players.player2.name
        },
        turn_start_state: state.turn_start_state || JSON.stringify(state),
        action_log: state.action_log || [],
        history_log: state.history_log || [],
        updatedAt: now
    });

    // Bypass Firebase completely for Sandbox test rooms
    if (gameId.startsWith('TEST_')) {
        try {
            // Clean up old test data to prevent QuotaExceededError
            const keysToRemove = [];
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (key && key.startsWith('henchies_game_TEST_')) {
                    keysToRemove.push(key);
                }
            }
            keysToRemove.forEach(k => localStorage.removeItem(k));

            localStorage.setItem(`henchies_game_${gameId}`, JSON.stringify(payload));
            window.dispatchEvent(new CustomEvent('henchies_local_game_update', { detail: payload }));
        } catch (e) {
            console.error("Failed to save sandbox match to LocalStorage. It may be full or blocked.", e);
            throw e;
        }
        return;
    }

    if (!(await isReadyForDB())) {
        throw new Error("Cannot create match room: Firebase is unavailable.");
    }

    try {
        await setDoc(doc(db, "games", gameId), payload);
        console.log("Game room created in Firestore");
    } catch (e) {
        console.error("Firestore createGameRoom failed:", e);
        throw e;
    }
}

export async function pushActionToLog(gameId, actionPayload, updatedTurnStartState, currentHistoryLog) {
    console.log(`[DIAGNOSTIC] pushActionToLog triggered for room ${gameId}. Action type:`, actionPayload?.type);
    const currentUid = auth?.currentUser?.uid;
    const parsedState = parseGameState(updatedTurnStartState);
    const completionCheck = detectMatchCompletion(actionPayload, parsedState);

    if (gameId.startsWith('TEST_')) {
        const existing = localStorage.getItem(`henchies_game_${gameId}`);
        if (existing) {
            const data = JSON.parse(existing);

            // Fix: Reset the log array at the start of a new turn or state checkpoint to prevent infinite scaling
            if (actionPayload.type === 'END_TURN' || actionPayload.type === 'PLAYER_JOINED' || Boolean(updatedTurnStartState)) {
                data.action_log = [actionPayload];
            } else {
                if (!data.action_log) data.action_log = [];
                data.action_log.push(actionPayload);
            }

            if (currentHistoryLog) data.history_log = currentHistoryLog;
            if (updatedTurnStartState) data.turn_start_state = updatedTurnStartState;
            if (parsedState?.turnNumber) data.turnNumber = parsedState.turnNumber;
            if (parsedState?.activePlayerId) data.activePlayerId = parsedState.activePlayerId;
            if (parsedState?.turnPhase) data.turnPhase = parsedState.turnPhase;

            if (actionPayload.type === 'PLAYER_JOINED') {
                data.isOpen = false;
                if (!data.participants) data.participants = [];
                if (!data.participants.includes(actionPayload.playerName)) data.participants.push(actionPayload.playerName);
                if (currentUid) {
                    if (!Array.isArray(data.participantUids)) data.participantUids = [];
                    if (!data.participantUids.includes(currentUid)) data.participantUids.push(currentUid);
                    if (!data.playerUids) data.playerUids = {};
                    data.playerUids.player2 = currentUid;
                }
                if (parsedState) {
                    const joinedSnap = captureInitialDecksSnapshot(parsedState, memoryCache.cards || [], memoryCache.abilities || []);
                    data.initialDecks = { ...(data.initialDecks || {}), ...joinedSnap };
                }
            }
            if (completionCheck.isFinished) {
                data.status = 'finished';
                data.endedAt = Date.now();
                if (completionCheck.winner) data.winner = completionCheck.winner;
            }
            if (actionPayload.type === 'FORFEIT') {
                if (actionPayload.playerName) {
                    if (!Array.isArray(data.viewedCompletedBy)) data.viewedCompletedBy = [];
                    if (!data.viewedCompletedBy.includes(actionPayload.playerName)) {
                        data.viewedCompletedBy.push(actionPayload.playerName);
                    }
                }
                if (currentUid) {
                    if (!Array.isArray(data.viewedCompletedByUids)) data.viewedCompletedByUids = [];
                    if (!data.viewedCompletedByUids.includes(currentUid)) {
                        data.viewedCompletedByUids.push(currentUid);
                    }
                }
            }
            data.updatedAt = Date.now();
            localStorage.setItem(`henchies_game_${gameId}`, JSON.stringify(data));
            window.dispatchEvent(new CustomEvent('henchies_local_game_update', { detail: data }));

            // Persist legacy local Player-vs-AI (TEST_AI_) completion to Firestore while keeping TEST_ sandboxes excluded
            if (
                gameId.startsWith('TEST_AI_') &&
                !isSandboxMatch(gameId, parsedState, data) &&
                completionCheck.isFinished &&
                parsedState
            ) {
                recordCompletedMatch(gameId, {
                    roomData: data,
                    finalState: parsedState,
                    actionLog: [actionPayload],
                    completionMeta: {
                        endedAt: data.endedAt || Date.now(),
                        winner: completionCheck.winner || undefined,
                        endReason: completionCheck.endReason || undefined
                    }
                }).catch(err => console.warn('[MATCH-RECORDS] Non-fatal error saving AI match record:', err));
            }
        }
        return;
    }

    const isOnline = await isReadyForDB();
    console.log(`[DIAGNOSTIC] pushActionToLog isOnline check result:`, isOnline);

    if (!isOnline) {
        console.error("FATAL DESYNC: Firebase disconnected or Auth dropped. Cannot save move.");
        window.dispatchEvent(new CustomEvent('henchies_toast', {
            detail: { msg: "FATAL: Lost connection to server. Match desynced. Please refresh page.", type: "error" }
        }));
        return;
    }

    try {
        const now = Date.now();
        const firestoreActionPayload = removeUndefinedFields(actionPayload);
        const updateData = {
            updatedAt: now
        };
        if (currentUid) updateData.participantUids = arrayUnion(currentUid);
        if (parsedState?.turnNumber) updateData.turnNumber = parsedState.turnNumber;
        if (parsedState?.activePlayerId) updateData.activePlayerId = parsedState.activePlayerId;
        if (parsedState?.turnPhase) updateData.turnPhase = parsedState.turnPhase;

        // Fix: Reset the log array at the start of a new turn or state checkpoint in Firebase
        if (firestoreActionPayload.type === 'END_TURN' || firestoreActionPayload.type === 'PLAYER_JOINED' || Boolean(updatedTurnStartState)) {
            updateData.action_log = [firestoreActionPayload];
        } else {
            updateData.action_log = arrayUnion(firestoreActionPayload);
        }

        if (currentHistoryLog) updateData.history_log = removeUndefinedFields(currentHistoryLog);
        if (updatedTurnStartState) updateData.turn_start_state = updatedTurnStartState;
        if (firestoreActionPayload.type === 'PLAYER_JOINED') {
            updateData.isOpen = false;
            if (currentUid) {
                updateData.participantUids = arrayUnion(currentUid);
                updateData.playerUids = { player2: currentUid };
            }
            if (firestoreActionPayload.playerName !== undefined) {
                updateData.participants = arrayUnion(firestoreActionPayload.playerName);
                updateData.players = { player2Name: firestoreActionPayload.playerName };
            }
            if (parsedState) {
                const joinedSnap = captureInitialDecksSnapshot(
                    parsedState,
                    memoryCache.cards || [],
                    memoryCache.abilities || []
                );
                if (joinedSnap.player2) {
                    updateData.initialDecks = { player2: joinedSnap.player2 };
                }
            }
        }

        if (completionCheck.isFinished) {
            updateData.status = 'finished';
            updateData.endedAt = now;
            if (completionCheck.winner) updateData.winner = completionCheck.winner;
            if (completionCheck.endReason) updateData.endReason = completionCheck.endReason;
        }

        if (firestoreActionPayload.type === 'FORFEIT') {
            // The player who forfeited already knows the match ended; keep it visible for their opponent
            if (firestoreActionPayload.playerName) {
                updateData.viewedCompletedBy = arrayUnion(firestoreActionPayload.playerName);
            }
            if (currentUid) updateData.viewedCompletedByUids = arrayUnion(currentUid);
        }

        console.log(`[DIAGNOSTIC] Executing Firestore setDoc for game ${gameId}...`, updateData);

        // Wrap setDoc in a timeout. Firebase SDK promises never reject if offline; they hang indefinitely.
        const writePromise = setDoc(doc(db, "games", gameId), updateData, { merge: true });
        const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error("DIAGNOSTIC TIMEOUT: Firestore write hung for 5 seconds. Websocket is likely blocked or offline.")), 5000));

        await Promise.race([writePromise, timeoutPromise]);

        console.log(`[DIAGNOSTIC] Successfully wrote action to Firestore!`);

        // Automatically persist immutable match_records/{gameId} when the game concludes
        if (completionCheck.isFinished) {
            recordCompletedMatch(gameId, {
                finalState: parsedState,
                actionLog: [firestoreActionPayload],
                completionMeta: {
                    endedAt: now,
                    winner: completionCheck.winner || undefined,
                    endReason: completionCheck.endReason || undefined,
                    ...(firestoreActionPayload.type === 'FORFEIT'
                        ? {
                            forfeitingUid: currentUid || undefined,
                            forfeitingName: firestoreActionPayload.playerName || undefined,
                            forfeitingSlot: firestoreActionPayload.playerId || undefined
                        }
                        : {})
                }
            }).catch(err => console.warn('[MATCH-RECORDS] Non-fatal error saving match record on action:', err));
        }
    } catch (e) {
        console.error("[DIAGNOSTIC] pushActionToLog failed or timed out:", e);
        window.dispatchEvent(new CustomEvent('henchies_toast', {
            detail: { msg: "NETWORK ERROR: " + (e.message || "Failed to save move.") + " Please refresh.", type: "error" }
        }));
    }
}

export async function markCompletedGameViewed(gameId, username, completionMeta = {}) {
    if (!gameId || !username || gameId.startsWith('TEST_')) return false;

    if (!(await isReadyForDB())) return false;

    try {
        const currentUid = auth?.currentUser?.uid;
        const updateData = {
            status: 'finished',
            viewedCompletedBy: arrayUnion(username)
        };
        if (currentUid) updateData.viewedCompletedByUids = arrayUnion(currentUid);
        if (completionMeta.winner) {
            updateData.winner = completionMeta.winner;
        }
        if (completionMeta.endReason) {
            updateData.endReason = completionMeta.endReason;
        }
        await setDoc(doc(db, "games", gameId), updateData, { merge: true });

        // Ensure immutable match_records/{gameId} exists even if match completion was detected client-side
        await recordCompletedMatch(gameId, { completionMeta });
        return true;
    } catch (e) {
        console.error("[FIREBASE] Failed to mark completed game as viewed:", e);
        return false;
    }
}

/**
 * Builds and persists an immutable `match_records/{gameId}` analytics document.
 * Strictly blocks Studio sandbox matches (`TEST_*` other than `TEST_AI_*` and `PassAI` games).
 * Safe and idempotent across multiple async clients via Firestore transactions.
 */
export async function recordCompletedMatch(gameId, options = {}) {
    if (!gameId) return null;

    const {
        roomData = null,
        finalState = null,
        actionLog = null,
        completionMeta = {}
    } = options;

    // Never record Studio / Deckbuilder sandbox test matches
    if (isSandboxMatch(gameId, finalState, roomData)) {
        return null;
    }

    if (recordedMatchSessionSet.has(gameId)) {
        return null;
    }

    // Ensure card & ability caches are hydrated so fallback version numbers resolve cleanly
    const [catalogCards, catalogAbilities] = await Promise.all([
        memoryCache.cards ? Promise.resolve(memoryCache.cards) : fetchCustomCards(),
        memoryCache.abilities ? Promise.resolve(memoryCache.abilities) : fetchCustomAbilities()
    ]);

    const isLocalAiRoom = gameId.startsWith('TEST_AI_');

    if (await isReadyForDB()) {
        try {
            const matchRecordRef = doc(db, "match_records", gameId);

            let resolvedRoomData = roomData;
            if (isLocalAiRoom) {
                if (!resolvedRoomData) {
                    resolvedRoomData = JSON.parse(localStorage.getItem(`henchies_game_${gameId}`) || 'null');
                }
                if (!resolvedRoomData) return null;
            } else {
                const gameRef = doc(db, "games", gameId);
                if (!resolvedRoomData) {
                    const roomSnap = await getDoc(gameRef);
                    if (!roomSnap.exists()) return null;
                    resolvedRoomData = roomSnap.data();
                }
            }

            if (isSandboxMatch(gameId, finalState, resolvedRoomData)) {
                return null;
            }

            if (resolvedRoomData.matchRecordSavedAt) {
                recordedMatchSessionSet.add(gameId);
                return null;
            }

            const record = buildMatchRecord({
                gameId,
                roomData: resolvedRoomData,
                finalState,
                actionLog,
                completionMeta,
                catalogCards,
                catalogAbilities
            });

            // Skip unjoined lobbies or sandbox matches
            if (!record) return null;

            await runTransaction(db, async (transaction) => {
                const existingRecordSnap = await transaction.get(matchRecordRef);
                if (existingRecordSnap.exists()) return;

                transaction.set(matchRecordRef, record);
                if (!isLocalAiRoom) {
                    transaction.set(doc(db, "games", gameId), { matchRecordSavedAt: record.endedAt }, { merge: true });
                }
            });

            if (isLocalAiRoom) {
                try {
                    const stored = JSON.parse(localStorage.getItem(`henchies_game_${gameId}`) || 'null');
                    if (stored) {
                        stored.matchRecordSavedAt = record.endedAt;
                        localStorage.setItem(`henchies_game_${gameId}`, JSON.stringify(stored));
                    }
                } catch (err) { }
            }

            recordedMatchSessionSet.add(gameId);
            console.log(`📊 [MATCH-RECORDS] Saved immutable match record for ${gameId}`);
            return record;
        } catch (e) {
            console.warn(`[MATCH-RECORDS] Failed to persist match record for ${gameId} to Firestore:`, e);
            return null;
        }
    }

    // LocalStorage fallback when offline (still strictly excluding sandbox games)
    try {
        const localRoom = roomData || JSON.parse(localStorage.getItem(`henchies_game_${gameId}`) || 'null');
        if (!localRoom || isSandboxMatch(gameId, finalState, localRoom)) return null;

        const record = buildMatchRecord({
            gameId,
            roomData: localRoom,
            finalState,
            actionLog,
            completionMeta,
            catalogCards,
            catalogAbilities
        });
        if (!record) return null;

        const existingRecords = JSON.parse(localStorage.getItem('henchies_match_records') || '[]');
        if (!existingRecords.some(r => r.gameId === gameId)) {
            existingRecords.push(record);
            localStorage.setItem('henchies_match_records', JSON.stringify(existingRecords));
        }
        recordedMatchSessionSet.add(gameId);
        return record;
    } catch (e) {
        console.warn('[MATCH-RECORDS] LocalStorage match record fallback failed:', e);
        return null;
    }
}

/**
 * Directly persists a pre-built `match_records/{gameId}` document (such as
 * matches completed by the Deckbuilder AI Benchmark worker pool) to Firestore
 * and the local fallback cache.
 */
export async function saveMatchRecordDirect(record) {
    if (!record || !record.gameId) return false;
    if (isSandboxMatch(record.gameId, null, record)) return false;
    if (recordedMatchSessionSet.has(record.gameId)) return true;

    const cleanRecord = removeUndefinedFields(JSON.parse(JSON.stringify(record)));

    if (await isReadyForDB()) {
        try {
            await setDoc(doc(db, "match_records", cleanRecord.gameId), cleanRecord);
            recordedMatchSessionSet.add(cleanRecord.gameId);
            return true;
        } catch (e) {
            console.warn(`[MATCH-RECORDS] Direct Firestore write failed for ${cleanRecord.gameId}, falling back to LocalStorage:`, e);
        }
    }

    try {
        const existingRecords = JSON.parse(localStorage.getItem('henchies_match_records') || '[]');
        if (!existingRecords.some(r => r.gameId === cleanRecord.gameId)) {
            existingRecords.push(cleanRecord);
            localStorage.setItem('henchies_match_records', JSON.stringify(existingRecords));
        }
        recordedMatchSessionSet.add(cleanRecord.gameId);
        return true;
    } catch (e) {
        console.warn('[MATCH-RECORDS] LocalStorage direct match record fallback failed:', e);
        return false;
    }
}

/**
 * Queries `match_records` using indexed flat keys (e.g. non-mirror card version win rates,
 * win rate per copy count, ability version impact, avatar matchups, or AI profile/difficulty).
 * Uses a single primary Firestore index constraint and applies secondary filters in memory
 * so composite indexes are never required for ad-hoc report combinations.
 */
export async function fetchMatchRecords(filters = {}) {
    const {
        cardVersionKey = null,
        cardCopyKey = null,
        abilityVersionKey = null,
        avatarMatchupKey = null,
        participantUid = null,
        queueType = null,
        includeAI = false,
        aiDifficulty = null,
        aiProfile = null,
        sinceTimestamp = null,
        untilTimestamp = null,
        excludeMirrors = true,
        onlyValidForBalance = true,
        maxResults = 1000
    } = filters;

    const matchesSecondaryFilters = (rec) => {
        if (!rec || isSandboxMatch(rec.gameId, null, rec)) return false;
        if (onlyValidForBalance && !rec.isValidForBalance) return false;
        if (!includeAI && rec.isAI) return false;
        if (queueType && queueType !== 'ALL' && rec.queueType !== queueType) return false;
        if (aiDifficulty && aiDifficulty !== 'ALL') {
            const targetDiff = String(aiDifficulty).toUpperCase();
            const hasDiff = rec.aiDifficulties?.includes(targetDiff) ||
                rec.players?.player1?.aiDifficulty === targetDiff ||
                rec.players?.player2?.aiDifficulty === targetDiff;
            if (!hasDiff) return false;
        }
        if (aiProfile && aiProfile !== 'ALL') {
            const targetProf = String(aiProfile).toUpperCase();
            const hasProf = rec.aiProfiles?.includes(targetProf) ||
                rec.players?.player1?.aiProfile === targetProf ||
                rec.players?.player2?.aiProfile === targetProf;
            if (!hasProf) return false;
        }
        if (sinceTimestamp && (rec.endedAt || 0) < sinceTimestamp) return false;
        if (untilTimestamp && (rec.endedAt || 0) > untilTimestamp) return false;
        if (avatarMatchupKey && rec.avatarMatchupKey !== avatarMatchupKey) return false;
        if (cardCopyKey) {
            const arr = excludeMirrors ? rec.nonMirrorCardCopyKeys : rec.cardCopyKeys;
            if (!arr?.includes(cardCopyKey)) return false;
        }
        if (cardVersionKey) {
            const arr = excludeMirrors ? rec.nonMirrorCardVersionKeys : rec.cardVersionKeys;
            if (!arr?.includes(cardVersionKey)) return false;
        }
        if (abilityVersionKey && !rec.abilityVersionKeys?.includes(abilityVersionKey)) return false;
        if (participantUid && !rec.participantUids?.includes(participantUid)) return false;
        return true;
    };

    if (await isReadyForDB()) {
        try {
            const constraints = [];

            // Select the single most selective indexed clause so Firestore uses built-in single-field indexes
            if (cardCopyKey) {
                const field = excludeMirrors ? 'nonMirrorCardCopyKeys' : 'cardCopyKeys';
                constraints.push(where(field, 'array-contains', cardCopyKey));
            } else if (cardVersionKey) {
                const field = excludeMirrors ? 'nonMirrorCardVersionKeys' : 'cardVersionKeys';
                constraints.push(where(field, 'array-contains', cardVersionKey));
            } else if (abilityVersionKey) {
                constraints.push(where('abilityVersionKeys', 'array-contains', abilityVersionKey));
            } else if (avatarMatchupKey) {
                constraints.push(where('avatarMatchupKey', '==', avatarMatchupKey));
            } else if (participantUid) {
                constraints.push(where('participantUids', 'array-contains', participantUid));
            } else if (onlyValidForBalance) {
                constraints.push(where('isValidForBalance', '==', true));
            } else if (queueType && queueType !== 'ALL') {
                constraints.push(where('queueType', '==', queueType));
            }

            if (maxResults > 0) {
                // Over-fetch slightly when secondary in-memory filters are active
                const fetchCap = (sinceTimestamp || untilTimestamp || (queueType && queueType !== 'ALL'))
                    ? Math.min(maxResults * 3, 5000)
                    : maxResults;
                constraints.push(limit(fetchCap));
            }

            const snap = await getDocs(query(collection(db, 'match_records'), ...constraints));
            const records = [];
            snap.forEach(docSnap => {
                const data = docSnap.data();
                if (matchesSecondaryFilters(data)) {
                    records.push(data);
                }
            });

            return records
                .sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0))
                .slice(0, maxResults > 0 ? maxResults : undefined);
        } catch (e) {
            console.error('[MATCH-RECORDS] Firestore query failed:', e);
        }
    }

    // Offline LocalStorage fallback
    const localRecords = JSON.parse(localStorage.getItem('henchies_match_records') || '[]');
    return localRecords
        .filter(matchesSecondaryFilters)
        .sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0))
        .slice(0, maxResults > 0 ? maxResults : undefined);
}

export async function subscribeToGameRoom(gameId, callback) {
    if (gameId.startsWith('TEST_')) {
        const initial = localStorage.getItem(`henchies_game_${gameId}`);
        if (initial) callback(JSON.parse(initial));

        const localHandler = (e) => {
            if (e.detail && e.detail.gameId === gameId) {
                callback(e.detail);
            }
        };
        window.addEventListener('henchies_local_game_update', localHandler);
        return () => window.removeEventListener('henchies_local_game_update', localHandler);
    }

    if (await isReadyForDB()) {
        return onSnapshot(doc(db, "games", gameId), (docSnap) => {
            if (docSnap.exists()) {
                callback(docSnap.data());
            } else {
                callback(null);
            }
        }, (err) => {
            console.error("Firestore subscription error:", err);
        });
    }

    return () => { };
}

// ---------------------------------------------------------------------------
// DELTA SYNC ENGINE (REAL-TIME CACHING)
// ---------------------------------------------------------------------------

const syncListeners = { cards: null, abilities: null, tribes: null };

function syncCollection(collectionName, cacheKey, type, idKey) {
    return new Promise(async (resolve) => {
        const localData = JSON.parse(localStorage.getItem(cacheKey) || '[]');
        memoryCache[type] = localData.filter(i => !i.isDeleted);

        let maxUpdated = 0;
        memoryCache[type].forEach(item => {
            if (item.updatedAt && item.updatedAt > maxUpdated) maxUpdated = item.updatedAt;
        });

        if (await isReadyForDB()) {
            if (syncListeners[type]) {
                resolve(memoryCache[type]);
                return;
            }

            // Delta Query: Only fetch documents modified after our newest local document
            const q = maxUpdated > 0
                ? query(collection(db, collectionName), where("updatedAt", ">", maxUpdated))
                : collection(db, collectionName);

            let isFirstSnapshot = true;

            syncListeners[type] = onSnapshot(q, (snapshot) => {
                let changed = false;

                if (!snapshot.empty) {
                    snapshot.docChanges().forEach(change => {
                        const data = change.doc.data();
                        if (data.isDeleted) {
                            memoryCache[type] = memoryCache[type].filter(item => item[idKey] !== data[idKey]);
                        } else {
                            const idx = memoryCache[type].findIndex(item => item[idKey] === data[idKey]);
                            if (idx !== -1) memoryCache[type][idx] = data;
                            else memoryCache[type].push(data);
                        }
                        changed = true;
                    });
                }

                if (changed || isFirstSnapshot) {
                    localStorage.setItem(cacheKey, JSON.stringify(memoryCache[type]));
                    if (!isFirstSnapshot) {
                        window.dispatchEvent(new CustomEvent('catalog_delta_sync', { detail: { type } }));
                    }
                }

                if (isFirstSnapshot) {
                    isFirstSnapshot = false;
                    resolve(memoryCache[type]); // Resolve ONLY after cloud delta is merged!
                }
            }, (error) => {
                console.error(`Delta Sync Error (${type}):`, error);
                if (isFirstSnapshot) {
                    isFirstSnapshot = false;
                    resolve(memoryCache[type]);
                }
            });
        } else {
            resolve(memoryCache[type]); // Offline fallback
        }
    });
}

// ---------------------------------------------------------------------------
// IMMUTABLE VERSION SNAPSHOT HELPERS
// ---------------------------------------------------------------------------

function collectTransitiveAbilitySnapshots(cardAbilities, abilitySource) {
    const registry = Array.isArray(abilitySource) && abilitySource.length > 0
        ? abilitySource
        : (memoryCache.abilities || []);

    const snapshotsById = new Map();
    const queue = [];

    (cardAbilities || []).forEach(ab => {
        const abId = ab?.abilityId || ab?.id || (typeof ab === 'string' ? ab : null);
        if (!abId) return;
        // Prefer full ability definition from registry or hydrated ability object
        const fullDef = (ab && ab.effects !== undefined && ab.trigger !== undefined)
            ? ab
            : registry.find(r => r.abilityId === abId);

        if (fullDef && !snapshotsById.has(abId)) {
            const cleanDef = JSON.parse(JSON.stringify(fullDef));
            delete cleanDef.displayDescription;
            cleanDef.version = Number(cleanDef.version) || 1;
            snapshotsById.set(abId, cleanDef);
        }
        queue.push(abId);
    });

    // Also include referenced/granted sub-abilities so historical glossary & dependent panels work accurately
    while (queue.length > 0) {
        const currentId = queue.shift();
        const ab = snapshotsById.get(currentId) || registry.find(r => r.abilityId === currentId);
        if (!ab) continue;

        if (!snapshotsById.has(currentId)) {
            const cleanDef = JSON.parse(JSON.stringify(ab));
            delete cleanDef.displayDescription;
            cleanDef.version = Number(cleanDef.version) || 1;
            snapshotsById.set(currentId, cleanDef);
        }

        const enqueueIfNew = (depId) => {
            if (depId && !snapshotsById.has(depId)) queue.push(depId);
        };

        const text = `${ab.description || ''}`;
        const mentionRegex = /@\[(.*?)\]/g;
        let match;
        while ((match = mentionRegex.exec(text)) !== null) {
            enqueueIfNew(match[1]);
        }

        (ab.effects || []).forEach(g => {
            (g.payloads || []).forEach(p => {
                if (p.type === 'UPDATE_ABILITY_LEVEL') enqueueIfNew(p.abilityId);
                if (p.type === 'GRANT_ABILITY' || p.type === 'REMOVE_ABILITY') enqueueIfNew(p.grantedAbilityId);
                (p.nestedGroup?.payloads || []).forEach(np => {
                    if (np.type === 'UPDATE_ABILITY_LEVEL') enqueueIfNew(np.abilityId);
                    if (np.type === 'GRANT_ABILITY' || np.type === 'REMOVE_ABILITY') enqueueIfNew(np.grantedAbilityId);
                });
            });
        });
    }

    return Array.from(snapshotsById.values());
}

function normalizeCardForStorage(cardData, abilitySource, timestampOverride = null) {
    const rawClone = JSON.parse(JSON.stringify(cardData));
    const registry = Array.isArray(abilitySource) && abilitySource.length > 0
        ? abilitySource
        : (memoryCache.abilities || []);

    const version = Number(rawClone.version) || 1;
    const abilitySnapshots = Array.isArray(rawClone.abilitySnapshots) && rawClone.abilitySnapshots.length > 0
        ? rawClone.abilitySnapshots
        : collectTransitiveAbilitySnapshots(rawClone.abilities, registry);

    const normalizedAbilities = (rawClone.abilities || []).map(ab => {
        const abilityId = ab.abilityId || ab.id || ab;
        const matchedAb = registry.find(r => r.abilityId === abilityId);
        const abilityVersion = Number(ab.version || ab.abilityVersion || matchedAb?.version) || 1;
        return {
            abilityId,
            abilityVersion,
            paramX: ab.paramX !== undefined ? ab.paramX : null,
            isSelectable: !!ab.isSelectable
        };
    });

    const liveDoc = removeUndefinedFields({
        ...rawClone,
        version,
        abilities: normalizedAbilities,
        updatedAt: timestampOverride || Date.now()
    });
    delete liveDoc.abilitySnapshots;

    const snapshotDoc = removeUndefinedFields({
        ...liveDoc,
        abilitySnapshots,
        snapshotSavedAt: liveDoc.updatedAt
    });

    return { liveDoc, snapshotDoc };
}

function saveLocalVersionSnapshot(storagePrefix, itemId, versionDoc) {
    try {
        const key = `${storagePrefix}_${itemId}`;
        const existing = JSON.parse(localStorage.getItem(key) || '[]');
        const idx = existing.findIndex(v => Number(v.version) === Number(versionDoc.version));
        if (idx !== -1) existing[idx] = versionDoc;
        else existing.push(versionDoc);
        existing.sort((a, b) => (Number(b.version) || 1) - (Number(a.version) || 1));
        localStorage.setItem(key, JSON.stringify(existing));
    } catch (e) {
        console.warn("LocalStorage version snapshot cache skipped:", e);
    }
}

function ensureLocalVersionSnapshotIfMissing(storagePrefix, itemId, versionDoc) {
    try {
        const key = `${storagePrefix}_${itemId}`;
        const existing = JSON.parse(localStorage.getItem(key) || '[]');
        const hasVer = existing.some(v => Number(v.version) === Number(versionDoc.version));
        if (!hasVer) {
            existing.push(versionDoc);
            existing.sort((a, b) => (Number(b.version) || 1) - (Number(a.version) || 1));
            localStorage.setItem(key, JSON.stringify(existing));
        }
    } catch (e) {
        console.warn("LocalStorage previous version backfill skipped:", e);
    }
}

// ---------------------------------------------------------------------------
// CATALOG OPERATIONS
// ---------------------------------------------------------------------------

export async function saveCardToCatalog(cardData, options = {}) {
    const { previousSnapshot = null, abilityRegistry = null } = options;
    const { liveDoc: dbPayload, snapshotDoc } = normalizeCardForStorage(cardData, abilityRegistry);

    let prevSnapshotDoc = null;
    if (previousSnapshot && (Number(previousSnapshot.version) || 1) < dbPayload.version) {
        const normalizedPrev = normalizeCardForStorage(
            { ...previousSnapshot, version: Number(previousSnapshot.version) || 1 },
            abilityRegistry,
            previousSnapshot.updatedAt || (dbPayload.updatedAt - 1)
        );
        prevSnapshotDoc = normalizedPrev.snapshotDoc;
    }

    let cloudSaved = false;
    if (await isReadyForDB()) {
        try {
            // Backfill previous version snapshot (e.g. legacy v1 card getting its first bump to v2) without overwriting if already stored
            if (prevSnapshotDoc) {
                const prevRef = doc(db, "cards", dbPayload.id, "versions", String(prevSnapshotDoc.version));
                const prevSnap = await getDoc(prevRef);
                if (!prevSnap.exists()) {
                    await setDoc(prevRef, prevSnapshotDoc);
                }
            }

            await Promise.all([
                setDoc(doc(db, "cards", dbPayload.id), dbPayload),
                setDoc(doc(db, "cards", dbPayload.id, "versions", String(dbPayload.version)), snapshotDoc)
            ]);
            cloudSaved = true;
            console.log(`Card ${dbPayload.id} (v${dbPayload.version}) saved to Firestore with snapshot`);
        } catch (e) {
            console.warn("Firestore card save failed, saving to LocalStorage", e);
        }
    }

    // Update RAM cache
    if (memoryCache.cards) {
        const idx = memoryCache.cards.findIndex(c => c.id === dbPayload.id);
        if (idx !== -1) memoryCache.cards[idx] = dbPayload;
        else memoryCache.cards.push(dbPayload);
    }

    // Update LocalStorage fallback & local version history
    const existing = JSON.parse(localStorage.getItem('henchies_custom_cards') || '[]');
    const idx = existing.findIndex(c => c.id === dbPayload.id);
    if (idx !== -1) existing[idx] = dbPayload;
    else existing.push(dbPayload);
    localStorage.setItem('henchies_custom_cards', JSON.stringify(existing));

    if (prevSnapshotDoc) {
        ensureLocalVersionSnapshotIfMissing('henchies_card_versions', dbPayload.id, prevSnapshotDoc);
    }
    saveLocalVersionSnapshot('henchies_card_versions', dbPayload.id, snapshotDoc);

    return cloudSaved || !isFirebaseOnline;
}

export async function fetchCardVersions(cardId) {
    if (!cardId) return [];
    const localVersions = JSON.parse(localStorage.getItem(`henchies_card_versions_${cardId}`) || '[]');

    if (await isReadyForDB()) {
        try {
            const snap = await getDocs(collection(db, "cards", cardId, "versions"));
            const versionsByNum = new Map();
            localVersions.forEach(v => versionsByNum.set(Number(v.version) || 1, v));
            snap.forEach(docSnap => {
                const data = docSnap.data();
                const ver = Number(data.version || docSnap.id) || 1;
                versionsByNum.set(ver, { ...data, version: ver });
            });
            const merged = Array.from(versionsByNum.values())
                .sort((a, b) => (Number(b.version) || 1) - (Number(a.version) || 1));
            try {
                localStorage.setItem(`henchies_card_versions_${cardId}`, JSON.stringify(merged));
            } catch (e) { }
            return merged;
        } catch (e) {
            console.warn(`Failed to fetch cloud versions for card ${cardId}, using local cache`, e);
        }
    }

    return localVersions.sort((a, b) => (Number(b.version) || 1) - (Number(a.version) || 1));
}

export function fetchCustomCards() {
    return syncCollection('cards', 'henchies_custom_cards', 'cards', 'id');
}

export async function deleteCardFromCatalog(cardId) {
    if (await isReadyForDB()) {
        try {
            await updateDoc(doc(db, "cards", cardId), { isDeleted: true, updatedAt: Date.now() });
            console.log(`Card ${cardId} soft-deleted from Firestore`);
        } catch (e) {
            console.warn("Firestore soft-delete failed, falling back to LocalStorage", e);
        }
    }

    if (memoryCache.cards) {
        memoryCache.cards = memoryCache.cards.filter(c => c.id !== cardId);
    }

    const existing = JSON.parse(localStorage.getItem('henchies_custom_cards') || '[]');
    const filtered = existing.filter(c => c.id !== cardId);
    localStorage.setItem('henchies_custom_cards', JSON.stringify(filtered));
}


export async function saveAbilityToCatalog(abilityData, options = {}) {
    const { previousSnapshot = null } = options;
    const dbPayload = JSON.parse(JSON.stringify(abilityData));
    delete dbPayload.displayDescription;
    dbPayload.version = Number(dbPayload.version) || 1;
    dbPayload.updatedAt = Date.now(); // Force fresh timestamp for delta sync

    const snapshotDoc = removeUndefinedFields({
        ...dbPayload,
        snapshotSavedAt: dbPayload.updatedAt
    });

    let prevSnapshotDoc = null;
    if (previousSnapshot && (Number(previousSnapshot.version) || 1) < dbPayload.version) {
        const cleanPrev = JSON.parse(JSON.stringify(previousSnapshot));
        delete cleanPrev.displayDescription;
        cleanPrev.version = Number(cleanPrev.version) || 1;
        prevSnapshotDoc = removeUndefinedFields({
            ...cleanPrev,
            snapshotSavedAt: cleanPrev.updatedAt || (dbPayload.updatedAt - 1)
        });
    }

    if (await isReadyForDB()) {
        try {
            if (prevSnapshotDoc) {
                const prevRef = doc(db, "abilities", dbPayload.abilityId, "versions", String(prevSnapshotDoc.version));
                const prevSnap = await getDoc(prevRef);
                if (!prevSnap.exists()) {
                    await setDoc(prevRef, prevSnapshotDoc);
                }
            }

            await Promise.all([
                setDoc(doc(db, "abilities", dbPayload.abilityId), removeUndefinedFields(dbPayload)),
                setDoc(doc(db, "abilities", dbPayload.abilityId, "versions", String(dbPayload.version)), snapshotDoc)
            ]);
            console.log(`Ability ${dbPayload.abilityId} (v${dbPayload.version}) saved to Firestore with snapshot`);
        } catch (e) {
            console.warn("Firestore ability save failed, saving to LocalStorage", e);
        }
    }

    if (memoryCache.abilities) {
        const idx = memoryCache.abilities.findIndex(a => a.abilityId === dbPayload.abilityId);
        if (idx !== -1) memoryCache.abilities[idx] = dbPayload;
        else memoryCache.abilities.push(dbPayload);
    }

    const existing = JSON.parse(localStorage.getItem('henchies_custom_abilities') || '[]');
    const idx = existing.findIndex(a => a.abilityId === dbPayload.abilityId);
    if (idx !== -1) existing[idx] = dbPayload;
    else existing.push(dbPayload);
    localStorage.setItem('henchies_custom_abilities', JSON.stringify(existing));

    if (prevSnapshotDoc) {
        ensureLocalVersionSnapshotIfMissing('henchies_ability_versions', dbPayload.abilityId, prevSnapshotDoc);
    }
    saveLocalVersionSnapshot('henchies_ability_versions', dbPayload.abilityId, snapshotDoc);

    return true;
}

export async function fetchAbilityVersions(abilityId) {
    if (!abilityId) return [];
    const localVersions = JSON.parse(localStorage.getItem(`henchies_ability_versions_${abilityId}`) || '[]');

    if (await isReadyForDB()) {
        try {
            const snap = await getDocs(collection(db, "abilities", abilityId, "versions"));
            const versionsByNum = new Map();
            localVersions.forEach(v => versionsByNum.set(Number(v.version) || 1, v));
            snap.forEach(docSnap => {
                const data = docSnap.data();
                const ver = Number(data.version || docSnap.id) || 1;
                versionsByNum.set(ver, { ...data, version: ver });
            });
            const merged = Array.from(versionsByNum.values())
                .sort((a, b) => (Number(b.version) || 1) - (Number(a.version) || 1));
            try {
                localStorage.setItem(`henchies_ability_versions_${abilityId}`, JSON.stringify(merged));
            } catch (e) { }
            return merged;
        } catch (e) {
            console.warn(`Failed to fetch cloud versions for ability ${abilityId}, using local cache`, e);
        }
    }

    return localVersions.sort((a, b) => (Number(b.version) || 1) - (Number(a.version) || 1));
}

export function fetchCustomAbilities() {
    return syncCollection('abilities', 'henchies_custom_abilities', 'abilities', 'abilityId');
}

export async function deleteAbilityFromCatalog(abilityId) {
    if (await isReadyForDB()) {
        try {
            await updateDoc(doc(db, "abilities", abilityId), { isDeleted: true, updatedAt: Date.now() });
            console.log(`Ability ${abilityId} soft-deleted from Firestore`);
        } catch (e) {
            console.warn("Firestore soft-delete failed, falling back to LocalStorage", e);
        }
    }

    if (memoryCache.abilities) {
        memoryCache.abilities = memoryCache.abilities.filter(a => a.abilityId !== abilityId);
    }

    const existing = JSON.parse(localStorage.getItem('henchies_custom_abilities') || '[]');
    const filtered = existing.filter(a => a.abilityId !== abilityId);
    localStorage.setItem('henchies_custom_abilities', JSON.stringify(filtered));
}

export async function saveTribeToCatalog(tribeData) {
    tribeData.updatedAt = Date.now(); // Force fresh timestamp for delta sync
    if (await isReadyForDB()) {
        try {
            await setDoc(doc(db, "tribes", tribeData.id), tribeData);
            console.log("Tribe saved to Firestore");
        } catch (e) {
            console.warn("Firestore tribe save failed, saving to LocalStorage", e);
        }
    }

    if (memoryCache.tribes) {
        const idx = memoryCache.tribes.findIndex(t => t.id === tribeData.id);
        if (idx !== -1) memoryCache.tribes[idx] = tribeData;
        else memoryCache.tribes.push(tribeData);
    }

    const existing = JSON.parse(localStorage.getItem('henchies_custom_tribes') || '[]');
    const idx = existing.findIndex(t => t.id === tribeData.id);
    if (idx !== -1) existing[idx] = tribeData;
    else existing.push(tribeData);
    localStorage.setItem('henchies_custom_tribes', JSON.stringify(existing));
    return true;
}

export function fetchCustomTribes() {
    return syncCollection('tribes', 'henchies_custom_tribes', 'tribes', 'id');
}

export async function deleteTribeFromCatalog(tribeId) {
    if (await isReadyForDB()) {
        try {
            await updateDoc(doc(db, "tribes", tribeId), { isDeleted: true, updatedAt: Date.now() });
            console.log(`Tribe ${tribeId} soft-deleted from Firestore`);
        } catch (e) {
            console.warn("Firestore soft-delete failed, falling back to LocalStorage", e);
        }
    }

    if (memoryCache.tribes) {
        memoryCache.tribes = memoryCache.tribes.filter(t => t.id !== tribeId);
    }

    const existing = JSON.parse(localStorage.getItem('henchies_custom_tribes') || '[]');
    const filtered = existing.filter(t => t.id !== tribeId);
    localStorage.setItem('henchies_custom_tribes', JSON.stringify(filtered));
}


export async function uploadCardArt(file) {
    if ((await isReadyForDB()) && file) {
        try {
            const storageRef = ref(storage, `card_art/${Date.now()}_${file.name}`);
            const snapshot = await uploadBytes(storageRef, file);
            return await getDownloadURL(snapshot.ref);
        } catch (e) {
            console.warn("Firebase Storage upload failed", e);
        }
    }
    return null;
}

// =====================================
// CUSTOM DECKS CATALOG (DECKBUILDER)
// =====================================

async function getUserDeckDocuments(username, ownerUid) {
    const [ownedSnapshot, usernameSnapshot] = await Promise.all([
        ownerUid
            ? getDocs(query(collection(db, "custom_decks"), where("ownerUid", "==", ownerUid)))
            : Promise.resolve(null),
        username
            ? getDocs(query(collection(db, "custom_decks"), where("username", "==", username)))
            : Promise.resolve(null)
    ]);

    const documents = new Map();
    usernameSnapshot?.forEach(docSnap => {
        const data = docSnap.data();
        if (!ownerUid || !data.ownerUid || data.ownerUid === ownerUid) {
            documents.set(docSnap.id, docSnap);
        }
    });
    ownedSnapshot?.forEach(docSnap => documents.set(docSnap.id, docSnap));
    return [...documents.values()];
}

function getDeckDocumentId(owner, deckName) {
    return `${owner}_${deckName}`.replace(/[^a-zA-Z0-9_]/g, '_');
}

export async function fetchUserDecks(username, forceRefresh = false) {
    const ownerUid = auth?.currentUser?.uid || '';
    const ownerKey = ownerUid || username;
    const localData = JSON.parse(
        localStorage.getItem(`henchies_decks_${ownerKey}`) ||
        localStorage.getItem(`henchies_decks_${username}`) ||
        'null'
    );

    if (!forceRefresh && memoryCache.decks[ownerKey] && Object.keys(memoryCache.decks[ownerKey]).length > 0 && !(await isReadyForDB())) {
        return memoryCache.decks[ownerKey];
    }

    if (await isReadyForDB()) {
        try {
            console.log(`[FIREBASE] ☁️ Fetching DECKS for ${username} from Cloud...`);
            const userDecks = {};
            const documents = await getUserDeckDocuments(username, ownerUid);
            documents.forEach((docSnap) => {
                const data = docSnap.data();
                if (data.deckName) userDecks[data.deckName] = data;
            });
            memoryCache.decks[ownerKey] = userDecks;
            localStorage.setItem(`henchies_decks_${ownerKey}`, JSON.stringify(userDecks));
            return userDecks;
        } catch (e) {
            console.error("Error fetching decks:", e);
            return localData || {};
        }
    }

    console.log(`[FIREBASE] 💾 Loading DECKS for ${username} from LocalStorage cache (offline fallback).`);
    memoryCache.decks[ownerKey] = localData || {};
    return memoryCache.decks[ownerKey];
}

export async function saveDeckToCatalog(username, deckName, deckData, options = {}) {
    try {
        const ownerUid = auth?.currentUser?.uid || '';
        const ownerKey = ownerUid || username;
        const documents = await getUserDeckDocuments(username, ownerUid);
        const existingDeck = documents.find(
            docSnap => docSnap.data().ownerUid === ownerUid && docSnap.data().deckName === deckName
        ) || documents.find(docSnap => docSnap.data().deckName === deckName);
        const deckRef = existingDeck?.ref ||
            doc(db, "custom_decks", getDeckDocumentId(ownerKey, deckName));
        const existingBenchmark = existingDeck?.data()?.aiBenchmark ||
            memoryCache.decks?.[ownerKey]?.[deckName]?.aiBenchmark;
        const resolvedBenchmark = options.aiBenchmark !== undefined
            ? options.aiBenchmark
            : existingBenchmark;
        const payload = removeUndefinedFields({
            username,
            deckName,
            deckData,
            updatedAt: Date.now(),
            ...(ownerUid ? { ownerUid } : {}),
            ...(resolvedBenchmark ? { aiBenchmark: resolvedBenchmark } : {})
        });
        await setDoc(deckRef, payload);

        if (!memoryCache.decks[ownerKey]) memoryCache.decks[ownerKey] = {};
        memoryCache.decks[ownerKey][deckName] = payload;
        localStorage.setItem(`henchies_decks_${ownerKey}`, JSON.stringify(memoryCache.decks[ownerKey]));

        return true;
    } catch (e) {
        console.error("Error saving deck:", e);
        return false;
    }
}

/**
 * Persists flat AI benchmark summary metadata directly on a saved deck document
 * (`custom_decks/{docId}.aiBenchmark`) as matches progress or abort.
 */
export async function saveDeckBenchmarkMetadata(username, deckName, aiBenchmark) {
    if (!username || !deckName || !aiBenchmark) return false;
    const ownerUid = auth?.currentUser?.uid || '';
    const ownerKey = ownerUid || username;
    const cleanBenchmark = removeUndefinedFields(JSON.parse(JSON.stringify(aiBenchmark)));
    const now = Date.now();

    // Update RAM & LocalStorage immediately so aborts or refreshes never lose progress
    if (!memoryCache.decks[ownerKey]) {
        memoryCache.decks[ownerKey] = JSON.parse(localStorage.getItem(`henchies_decks_${ownerKey}`) || '{}');
    }
    if (!memoryCache.decks[ownerKey][deckName]) {
        memoryCache.decks[ownerKey][deckName] = { username, deckName };
    }
    memoryCache.decks[ownerKey][deckName] = {
        ...memoryCache.decks[ownerKey][deckName],
        aiBenchmark: cleanBenchmark,
        updatedAt: now
    };
    try {
        localStorage.setItem(`henchies_decks_${ownerKey}`, JSON.stringify(memoryCache.decks[ownerKey]));
    } catch (e) { }

    if (await isReadyForDB()) {
        try {
            const documents = await getUserDeckDocuments(username, ownerUid);
            const existingDeck = documents.find(
                docSnap => docSnap.data().ownerUid === ownerUid && docSnap.data().deckName === deckName
            ) || documents.find(docSnap => docSnap.data().deckName === deckName);
            const deckRef = existingDeck?.ref ||
                doc(db, "custom_decks", getDeckDocumentId(ownerKey, deckName));

            await setDoc(deckRef, removeUndefinedFields({
                username,
                deckName,
                ...(ownerUid ? { ownerUid } : {}),
                aiBenchmark: cleanBenchmark,
                updatedAt: now
            }), { merge: true });
            return true;
        } catch (e) {
            console.warn("Error saving deck AI benchmark metadata to cloud:", e);
            return false;
        }
    }
    return true;
}

export async function deleteDeckFromCatalog(username, deckName) {
    try {
        const ownerUid = auth?.currentUser?.uid || '';
        const ownerKey = ownerUid || username;
        const documents = await getUserDeckDocuments(username, ownerUid);
        const matchingDocuments = documents.filter(docSnap => docSnap.data().deckName === deckName);
        if (matchingDocuments.length > 0) {
            await Promise.all(matchingDocuments.map(docSnap => deleteDoc(docSnap.ref)));
        } else {
            await deleteDoc(doc(db, "custom_decks", getDeckDocumentId(ownerKey, deckName)));
        }

        if (memoryCache.decks[ownerKey]) {
            delete memoryCache.decks[ownerKey][deckName];
            localStorage.setItem(`henchies_decks_${ownerKey}`, JSON.stringify(memoryCache.decks[ownerKey]));
        }

        return true;
    } catch (e) {
        console.error("Error deleting deck:", e);
        return false;
    }
}

// =====================================
// LOBBY & MATCHMAKING
// =====================================

export async function findOpenQueueRoom(username) {
    if (await isReadyForDB()) {
        try {
            const currentUid = auth?.currentUser?.uid;
            const qOpen = query(collection(db, "games"), where("isOpen", "==", true), where("status", "==", "active"));
            const snapshot = await getDocs(qOpen);
            for (const docSnap of snapshot.docs) {
                const data = docSnap.data();
                if (
                    !(Array.isArray(data.participantUids) && data.participantUids.includes(currentUid)) &&
                    !(Array.isArray(data.participants) && data.participants.includes(username))
                ) {
                    return data.gameId;
                }
            }
        } catch (e) {
            console.error("Error finding open room:", e);
        }
    }
    return 'ROOM_' + Date.now() + '_' + Math.random().toString(36).substr(2, 5);
}

export async function sendDirectInvite(fromName, toName, gameId) {
    if (await isReadyForDB()) {
        try {
            await addDoc(collection(db, "invites"), {
                from: fromName,
                to: toName,
                gameId: gameId,
                status: 'pending',
                createdAt: Date.now()
            });
            await setDoc(doc(db, "games", gameId), { queueType: 'direct_invite' }, { merge: true }).catch(() => { });
            return true;
        } catch (e) {
            console.error("Error sending invite:", e);
        }
    }
    return false;
}

export async function updateInviteStatus(inviteId, status) {
    if (await isReadyForDB()) {
        try {
            await updateDoc(doc(db, "invites", inviteId), { status });
        } catch (e) {
            console.error("Error updating invite:", e);
        }
    }
}

export async function subscribeToUserInvites(username, callback) {
    if (await isReadyForDB()) {
        const q = query(collection(db, "invites"), where("to", "==", username), where("status", "==", "pending"));
        return onSnapshot(q, (snapshot) => {
            const invites = [];
            snapshot.forEach(docSnap => invites.push({ id: docSnap.id, ...docSnap.data() }));
            callback(invites);
        }, (err) => console.error("Invites subscription error:", err));
    }
    return () => { };
}

export async function subscribeToActiveMatches(username, callback) {
    if (await isReadyForDB()) {
        const currentUid = auth?.currentUser?.uid;
        const matchesByUid = new Map();
        const matchesByUsername = new Map();
        const emitMatches = () => {
            const uniqueMatches = new Map([...matchesByUsername, ...matchesByUid]);
            const matches = [...uniqueMatches.values()].filter(data => {
                const viewedByUsername = Array.isArray(data.viewedCompletedBy) &&
                    data.viewedCompletedBy.includes(username);
                const viewedByUid = currentUid &&
                    Array.isArray(data.viewedCompletedByUids) &&
                    data.viewedCompletedByUids.includes(currentUid);
                return data.status !== 'finished' || (!viewedByUsername && !viewedByUid);
            });
            callback(matches);
        };
        const subscriptions = [];
        const updateMatches = (target, snapshot) => {
            target.clear();
            snapshot.forEach(docSnap => {
                target.set(docSnap.id, normalizeGameRoom(docSnap.data(), docSnap.id));
            });
            emitMatches();
        };

        if (currentUid) {
            const uidQuery = query(
                collection(db, "games"),
                where("participantUids", "array-contains", currentUid)
            );
            subscriptions.push(onSnapshot(
                uidQuery,
                snapshot => updateMatches(matchesByUid, snapshot),
                err => console.error("Active match UID subscription error:", err)
            ));
        }
        if (username) {
            const usernameQuery = query(
                collection(db, "games"),
                where("participants", "array-contains", username)
            );
            subscriptions.push(onSnapshot(
                usernameQuery,
                snapshot => updateMatches(matchesByUsername, snapshot),
                err => console.error("Legacy active match subscription error:", err)
            ));
        }

        return () => subscriptions.forEach(unsubscribe => unsubscribe());
    }
    return () => { };
}

// =====================================
// PROFILE & PUSH NOTIFICATIONS API
// (Migrated from profile.js to centralize Firebase dependencies)
// =====================================

export async function fetchUserProfile(username) {
    if (!await isReadyForDB()) return null;
    try {
        const profileRef = doc(db, 'profiles', username);
        const snap = await getDoc(profileRef);
        if (snap.exists()) {
            updateDoc(profileRef, { lastActive: Date.now() }).catch(() => { });
            return snap.data();
        }
    } catch (e) {
        console.warn("⚠️ [FIREBASE] Profile read failed.", e);
        throw e;
    }
    return null;
}

export async function createUserProfile(username, defaultData) {
    if (!await isReadyForDB()) return false;
    try {
        await setDoc(doc(db, 'profiles', username), defaultData);
        return true;
    } catch (e) {
        console.error("[FIREBASE] Failed to create profile document", e);
        return false;
    }
}

export async function addFCMTokenToProfile(username, token) {
    if (!await isReadyForDB()) return false;
    try {
        console.log(`[NOTIF-DEBUG] Adding token to Firestore for ${username}: ${token.substring(0, 15)}...`);
        await updateDoc(doc(db, 'profiles', username), {
            fcmTokens: arrayUnion(token),
            lastActive: Date.now()
        });
        return true;
    } catch (e) {
        console.error("[FIREBASE] [NOTIF-DEBUG] Failed to add FCM token to profile", e);
        return false;
    }
}

export async function requestFCMToken(vapidKey, serviceWorkerRegistration) {
    console.log(`[NOTIF-DEBUG] requestFCMToken invoked. Messaging instance available: ${!!messaging}`);
    if (!messaging) return null;
    try {
        const token = await getToken(messaging, {
            vapidKey: vapidKey,
            serviceWorkerRegistration: serviceWorkerRegistration
        });
        console.log(`[NOTIF-DEBUG] getToken returned:`, token ? (token.substring(0, 15) + "...") : "null/empty");
        return token;
    } catch (e) {
        console.warn("[FIREBASE] [NOTIF-DEBUG] Failed to fetch FCM Token", e);
        return null;
    }
}

export function subscribeToFCMForeground(callback) {
    console.log(`[NOTIF-DEBUG] subscribeToFCMForeground invoked. Messaging instance available: ${!!messaging}`);
    if (!messaging) {
        console.warn("[NOTIF-DEBUG] Cannot subscribe to foreground messages, messaging is undefined.");
        return;
    }
    console.log("[NOTIF-DEBUG] Registering onMessage listener.");
    onMessage(messaging, callback);
}

export async function signInWithGoogleIdToken(idToken) {
    if (!auth) {
        throw new Error('Firebase Authentication is unavailable.');
    }
    return signInWithCredential(auth, GoogleAuthProvider.credential(idToken));
}

export async function setFirebaseAuthPersistence(rememberMe) {
    if (!auth) {
        throw new Error('Firebase Authentication is unavailable.');
    }
    await setPersistence(auth, rememberMe ? browserLocalPersistence : browserSessionPersistence);
}

export async function createEmailPasswordAccount(email, password, rememberMe) {
    if (!auth) {
        throw new Error('Firebase Authentication is unavailable.');
    }
    await setFirebaseAuthPersistence(rememberMe);
    return createUserWithEmailAndPassword(auth, email.trim(), password);
}

export async function signInWithEmailPassword(email, password, rememberMe) {
    if (!auth) {
        throw new Error('Firebase Authentication is unavailable.');
    }
    await setFirebaseAuthPersistence(rememberMe);
    return signInWithEmailAndPassword(auth, email.trim(), password);
}

export async function sendAccountVerificationEmail(user = auth?.currentUser) {
    if (!auth || !user || user.isAnonymous || !user.email) {
        throw new Error('A signed-in email account is required to send verification.');
    }
    return sendEmailVerification(user);
}

export async function sendAccountPasswordReset(email) {
    if (!auth) {
        throw new Error('Firebase Authentication is unavailable.');
    }
    return sendPasswordResetEmail(auth, email.trim());
}

export async function signOutFirebaseUser() {
    if (!auth) {
        throw new Error('Firebase Authentication is unavailable.');
    }
    return signOut(auth);
}

export async function getFirebaseCurrentUser() {
    if (!auth) {
        throw new Error('Firebase Authentication is unavailable.');
    }
    await auth.authStateReady();
    return auth.currentUser;
}

function requireAccountUser(user = auth?.currentUser) {
    if (!user || user.isAnonymous) {
        const error = new Error('Sign in with an account to manage a profile.');
        error.code = 'auth/required';
        throw error;
    }
    if (user.providerData.some(provider => provider.providerId === 'password') && !user.emailVerified) {
        const error = new Error('Verify your email address before managing your profile.');
        error.code = 'auth/email-not-verified';
        throw error;
    }
    return user;
}

export async function fetchAccountProfile() {
    const user = requireAccountUser(await getFirebaseCurrentUser());
    if (!db) {
        const error = new Error('Profile storage is unavailable.');
        error.code = 'profile/storage-unavailable';
        throw error;
    }
    const profileSnapshot = await getDoc(doc(db, 'accountProfiles', user.uid));
    return profileSnapshot.exists() ? profileSnapshot.data() : null;
}

async function attachLegacyMatchesToAccount(uid, username) {
    const pageSize = 400;
    let migratedCount = 0;
    const matchFilters = [
        where('participants', 'array-contains', username),
        where('players.player1Name', '==', username),
        where('players.player2Name', '==', username)
    ];

    for (const filter of matchFilters) {
        let cursor = null;
        while (true) {
            const constraints = [filter];
            if (cursor) constraints.push(startAfter(cursor));
            constraints.push(limit(pageSize));

            const snapshot = await getDocs(query(collection(db, 'games'), ...constraints));
            if (snapshot.empty) break;

            const batch = writeBatch(db);
            let writes = 0;
            for (const matchSnapshot of snapshot.docs) {
                const data = matchSnapshot.data();
                const playerUids = data.playerUids &&
                    typeof data.playerUids === 'object' &&
                    !Array.isArray(data.playerUids)
                    ? { ...data.playerUids }
                    : {};
                let state = null;
                if (data.turn_start_state) {
                    try {
                        state = typeof data.turn_start_state === 'string'
                            ? JSON.parse(data.turn_start_state)
                            : data.turn_start_state;
                    } catch {
                        state = null;
                    }
                }
                const getPlayerName = slot =>
                    data.players?.[`${slot}Name`] ||
                    data.players?.[slot]?.name ||
                    state?.players?.[slot]?.name ||
                    null;
                const matchingSlots = ['player1', 'player2'].filter(
                    slot => getPlayerName(slot) === username
                );
                if (matchingSlots.length === 0) continue;
                if (matchingSlots.some(slot => playerUids[slot] && playerUids[slot] !== uid)) {
                    continue;
                }

                const update = {};
                if (!Array.isArray(data.participantUids) || !data.participantUids.includes(uid)) {
                    update.participantUids = arrayUnion(uid);
                }
                for (const slot of matchingSlots) {
                    if (playerUids[slot] !== uid) {
                        update[`playerUids.${slot}`] = uid;
                    }
                }
                if (
                    Array.isArray(data.viewedCompletedBy) &&
                    data.viewedCompletedBy.includes(username) &&
                    (!Array.isArray(data.viewedCompletedByUids) || !data.viewedCompletedByUids.includes(uid))
                ) {
                    update.viewedCompletedByUids = arrayUnion(uid);
                }
                if (Object.keys(update).length > 0) {
                    batch.update(matchSnapshot.ref, update);
                    writes++;
                }
            }

            if (writes > 0) {
                await batch.commit();
                migratedCount += writes;
            }
            if (snapshot.size < pageSize) break;
            cursor = snapshot.docs[snapshot.docs.length - 1];
        }
    }
    return migratedCount;
}

async function attachLegacyDecksToAccount(uid, previousUsername, username) {
    const pageSize = 400;
    let cursor = null;
    let migratedCount = 0;

    while (true) {
        const constraints = [where('username', '==', previousUsername)];
        if (cursor) constraints.push(startAfter(cursor));
        constraints.push(limit(pageSize));

        const snapshot = await getDocs(query(collection(db, 'custom_decks'), ...constraints));
        if (snapshot.empty) return migratedCount;

        const batch = writeBatch(db);
        let writes = 0;
        for (const deckSnapshot of snapshot.docs) {
            const data = deckSnapshot.data();
            if (data.ownerUid && data.ownerUid !== uid) continue;
            if (data.ownerUid === uid && data.username === username) continue;

            batch.update(deckSnapshot.ref, { ownerUid: uid, username });
            writes++;
        }

        if (writes > 0) {
            await batch.commit();
            migratedCount += writes;
        }
        if (snapshot.size < pageSize) return migratedCount;
        cursor = snapshot.docs[snapshot.docs.length - 1];
    }
}

export async function recoverLegacyPlayerData(previousUsername) {
    const username = typeof previousUsername === 'string' ? previousUsername.trim() : '';
    if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
        const error = new Error('Enter the previous 3-20 character username.');
        error.code = 'profile/invalid-legacy-username';
        throw error;
    }

    const user = requireAccountUser(await getFirebaseCurrentUser());
    if (!db) {
        const error = new Error('Profile storage is unavailable.');
        error.code = 'profile/storage-unavailable';
        throw error;
    }

    const profileSnapshot = await getDoc(doc(db, 'accountProfiles', user.uid));
    const currentUsername = profileSnapshot.data()?.username;
    if (!currentUsername) {
        const error = new Error('A current username is required before recovering legacy data.');
        error.code = 'profile/invalid-legacy-username';
        throw error;
    }

    const claimSnapshot = await getDoc(doc(db, 'usernameClaims', username.toLowerCase()));
    if (claimSnapshot.exists() && claimSnapshot.data().uid !== user.uid) {
        const error = new Error('That username is now claimed by another account. Data recovery was stopped.');
        error.code = 'profile/legacy-username-claimed';
        throw error;
    }

    const matches = await attachLegacyMatchesToAccount(user.uid, username);
    const decks = await attachLegacyDecksToAccount(user.uid, username, currentUsername);
    return { matches, decks };
}

export async function saveAccountProfile(usernameInput) {
    const username = typeof usernameInput === 'string' ? usernameInput.trim() : '';
    if (!/^[A-Za-z0-9_]{3,20}$/.test(username)) {
        const error = new Error('Use 3-20 letters, numbers, or underscores.');
        error.code = 'profile/invalid-username';
        throw error;
    }

    const user = requireAccountUser(await getFirebaseCurrentUser());
    if (!db) {
        const error = new Error('Profile storage is unavailable.');
        error.code = 'profile/storage-unavailable';
        throw error;
    }
    const usernameKey = username.toLowerCase();
    const profileRef = doc(db, 'accountProfiles', user.uid);
    const usernameRef = doc(db, 'usernameClaims', usernameKey);
    const existingProfileSnapshot = await getDoc(profileRef);
    const previousUsername = existingProfileSnapshot.exists()
        ? existingProfileSnapshot.data().username || null
        : null;

    if (previousUsername && previousUsername !== username) {
        await attachLegacyMatchesToAccount(user.uid, previousUsername);
        await attachLegacyDecksToAccount(user.uid, previousUsername, username);
    }

    await runTransaction(db, async (transaction) => {
        const [profileSnapshot, usernameSnapshot] = await Promise.all([
            transaction.get(profileRef),
            transaction.get(usernameRef)
        ]);
        if ((profileSnapshot.data()?.username || null) !== previousUsername) {
            const error = new Error('The profile changed while saving. Please try again.');
            error.code = 'profile/changed-concurrently';
            throw error;
        }
        if (usernameSnapshot.exists() && usernameSnapshot.data().uid !== user.uid) {
            const error = new Error('That username is already in use.');
            error.code = 'profile/username-taken';
            throw error;
        }

        const oldUsernameKey = profileSnapshot.data()?.usernameKey;
        let oldUsernameSnapshot = null;
        let oldUsernameRef = null;
        if (oldUsernameKey && oldUsernameKey !== usernameKey) {
            oldUsernameRef = doc(db, 'usernameClaims', oldUsernameKey);
            oldUsernameSnapshot = await transaction.get(oldUsernameRef);
        }

        const now = Date.now();
        if (oldUsernameSnapshot?.exists() && oldUsernameSnapshot.data().uid === user.uid) {
            transaction.delete(oldUsernameRef);
        }
        transaction.set(usernameRef, {
            uid: user.uid,
            username,
            updatedAt: now
        });
        transaction.set(profileRef, {
            uid: user.uid,
            username,
            usernameKey,
            photoURL: user.photoURL || null,
            createdAt: profileSnapshot.data()?.createdAt || now,
            updatedAt: now
        });
    });

    return { uid: user.uid, username, usernameKey };
}

export { db, messaging };