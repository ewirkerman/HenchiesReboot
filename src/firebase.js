/**
 * Henchies 2 Firebase Persistence & Multiplayer Sync Module
 * Includes Firestore real-time snapshot sync + LocalStorage fallback for seamless local/offline testing.
 * Updated to include Anonymous Authentication to pass Firestore security rules.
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

export async function createGameRoom(gameId, state) {
    const currentUid = auth?.currentUser?.uid;
    const payload = removeUndefinedFields({
        gameId,
        status: state.status,
        isOpen: true,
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
        updatedAt: Date.now()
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
    if (gameId.startsWith('TEST_')) {
        const existing = localStorage.getItem(`henchies_game_${gameId}`);
        if (existing) {
            const data = JSON.parse(existing);

            // Fix: Reset the log array at the start of a new turn to prevent infinite scaling
            if (actionPayload.type === 'END_TURN' || actionPayload.type === 'PLAYER_JOINED') {
                data.action_log = [actionPayload];
            } else {
                if (!data.action_log) data.action_log = [];
                data.action_log.push(actionPayload);
            }

            if (currentHistoryLog) data.history_log = currentHistoryLog;
            if (updatedTurnStartState) data.turn_start_state = updatedTurnStartState;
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
            }
            if (actionPayload.type === 'FORFEIT') {
                data.status = 'finished';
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
        const firestoreActionPayload = removeUndefinedFields(actionPayload);
        const updateData = {
            updatedAt: Date.now()
        };
        if (currentUid) updateData.participantUids = arrayUnion(currentUid);

        // Fix: Reset the log array at the start of a new turn in Firebase
        if (firestoreActionPayload.type === 'END_TURN' || firestoreActionPayload.type === 'PLAYER_JOINED') {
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
            }
        }
        if (firestoreActionPayload.type === 'FORFEIT') {
            updateData.status = 'finished';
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
        await setDoc(doc(db, "games", gameId), updateData, { merge: true });
        return true;
    } catch (e) {
        console.error("[FIREBASE] Failed to mark completed game as viewed:", e);
        return false;
    }
}

export async function subscribeToGameRoom(gameId, callback) {
    if (gameId.startsWith('TEST_')) {
        const initial = localStorage.getItem(`henchies_game_${gameId}`);
        if (initial) callback(JSON.parse(initial));

        window.addEventListener('henchies_local_game_update', (e) => {
            if (e.detail && e.detail.gameId === gameId) {
                callback(e.detail);
            }
        });
        return;
    }

    if (await isReadyForDB()) {
        onSnapshot(doc(db, "games", gameId), (docSnap) => {
            if (docSnap.exists()) {
                callback(docSnap.data());
            } else {
                callback(null);
            }
        }, (err) => {
            console.error("Firestore subscription error:", err);
        });
    }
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
// CATALOG OPERATIONS
// ---------------------------------------------------------------------------

export async function saveCardToCatalog(cardData) {
    const dbPayload = JSON.parse(JSON.stringify(cardData));
    if (dbPayload.abilities) {
        dbPayload.abilities = dbPayload.abilities.map(ab => {
            return {
                abilityId: ab.abilityId || ab.id || ab,
                paramX: ab.paramX !== undefined ? ab.paramX : null,
                isSelectable: !!ab.isSelectable // Included in Firestore mapping so it persists
            };
        });
    }
    dbPayload.updatedAt = Date.now(); // Force fresh timestamp for delta sync
    if (await isReadyForDB()) {
        try {
            await setDoc(doc(db, "cards", dbPayload.id), dbPayload);
            console.log("Card saved to Firestore");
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

    // Update LocalStorage fallback
    const existing = JSON.parse(localStorage.getItem('henchies_custom_cards') || '[]');
    const idx = existing.findIndex(c => c.id === dbPayload.id);
    if (idx !== -1) existing[idx] = dbPayload;
    else existing.push(dbPayload);
    localStorage.setItem('henchies_custom_cards', JSON.stringify(existing));
    return true;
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


export async function saveAbilityToCatalog(abilityData) {
    const dbPayload = JSON.parse(JSON.stringify(abilityData));
    delete dbPayload.displayDescription;
    dbPayload.updatedAt = Date.now(); // Force fresh timestamp for delta sync
    if (await isReadyForDB()) {
        try {
            await setDoc(doc(db, "abilities", dbPayload.abilityId), dbPayload);
            console.log("Ability saved to Firestore");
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
    return true;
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

export async function saveDeckToCatalog(username, deckName, deckData) {
    try {
        const ownerUid = auth?.currentUser?.uid || '';
        const ownerKey = ownerUid || username;
        const documents = await getUserDeckDocuments(username, ownerUid);
        const existingDeck = documents.find(
            docSnap => docSnap.data().ownerUid === ownerUid && docSnap.data().deckName === deckName
        ) || documents.find(docSnap => docSnap.data().deckName === deckName);
        const deckRef = existingDeck?.ref ||
            doc(db, "custom_decks", getDeckDocumentId(ownerKey, deckName));
        const payload = {
            username,
            deckName,
            deckData,
            updatedAt: Date.now(),
            ...(ownerUid ? { ownerUid } : {})
        };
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