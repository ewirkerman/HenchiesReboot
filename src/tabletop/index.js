import { CARD_CATALOG, GLOBAL_UNDO_POLICY } from '../engine/index.js';
import { showToast, loadUI } from '../ui.js';
import {
    fetchCustomAbilities,
    fetchCustomCards,
    fetchUserDecks,
    fetchCustomTribes,
    subscribeToGameRoom,
    subscribeToUserInvites,
    subscribeToActiveMatches,
    pushActionToLog,
    markCompletedGameViewed,
    fetchAccountProfile,
    db,
    messaging
} from '../firebase.js';
import { generateAbilityDescription } from '../language_description.js';
import { loadPlayProfile, enableTurnNotifications, listenForForegroundNotifications } from '../profile.js';

import { ClientState } from './client_state.js';
import { getMatchOpponentName, getMatchPlayerSlot } from './match_identity.js';
import { updateUI } from './renderer.js';
import {
    handleQueueMatch,
    handleAIMatch,
    handleSendChallenge,
    handleAcceptInvite,
    handleResumeMatch,
    connectToMatch,
    reconstructStateFromLog
} from './multiplayer.js';
import {
    handleSacrificeConfirm,
    handleSacrificeDecision,
    handleEndTurn,
    handleUndo,
    handleRestartMatch
} from './interactions.js';

window.ClientState = ClientState;

// Bind UI actions to window object for web components
window.handleSacrificeConfirm = handleSacrificeConfirm;
window.handleSacrificeDecision = handleSacrificeDecision;

import './modals.js';
import '../../components/main_nav.js';
// Removed synchronous match_lobby.js import for lazy loading
import '../../components/action_log.js';
import '../../components/harvest_modal.js';
import '../../components/unit_action_modal.js';
import '../../components/zone_viewer_modal.js';

// Track usernames whose FCM token has been synced from THIS browser session
const syncedNotificationUsers = new Set();
let profileUsername = '';

function getSessionUsername() {
    return profileUsername;
}

async function loadProfileUsername() {
    try {
        const profile = await fetchAccountProfile();
        profileUsername = profile?.username?.trim() || '';
        if (profileUsername) {
            window.HenchiesPlayerProfile = { uid: profile.uid, username: profileUsername };
            document.querySelectorAll('[data-session-username]').forEach(navUsername => {
                navUsername.textContent = profileUsername;
            });
        }
    } catch (error) {
        if (error.code !== 'auth/required') {
            console.warn('[INIT] Could not load the authenticated account username.', error);
        }
    }
}

// Global Fallback Error Handlers
window.onerror = function (msg, url, lineNo, columnNo, error) {
    console.error("[GLOBAL ERROR]", msg, url, lineNo, columnNo, error);
    showToast("Fatal UI Error: " + msg, "error");
    const btn = document.getElementById('launch-match-btn');
    if (btn) { btn.innerHTML = '🚀 Launch Battleboard Tabletop'; btn.disabled = false; }
    return false;
};

window.addEventListener("unhandledrejection", function (event) {
    console.error("[GLOBAL PROMISE REJECTION]", event.reason);
    showToast("Async Error: " + (event.reason?.message || "Unknown rejection"), "error");
    const btn = document.getElementById('launch-match-btn');
    if (btn) { btn.innerHTML = '🚀 Launch Battleboard Tabletop'; btn.disabled = false; }
});

window.addEventListener('hashchange', () => {
    const newHash = window.location.hash;
    const targetRoom = newHash.replace(/^#/, '');
    if (targetRoom === (ClientState.roomCode || '')) return;

    // Reload cleanly when navigating via Service Worker, direct hash change, or Browser Back/Forward
    if (newHash.includes('ROOM_') || (!targetRoom && ClientState.roomCode)) {
        console.log("[INIT] Dynamic room/lobby navigation detected. Reloading...");
        window.location.reload();
    }
});

// Synchronously swap UI to prevent lobby flashing in Sandbox mode
if (window.location.hash.startsWith('#test_')) {
    const tabletop = document.getElementById('match-tabletop-screen');
    if (tabletop) tabletop.classList.remove('hidden');
}

// Initialize Engine Catalogs & UI Safely
async function initializeApp() {
    try {
        await loadProfileUsername();
        const [abs, cards, tribes] = await Promise.all([
            fetchCustomAbilities(),
            fetchCustomCards(),
            fetchCustomTribes(),
            loadUI()
        ]);

        ClientState.allCardsRegistry = [...CARD_CATALOG, ...cards];
        ClientState.customTribesList = tribes;
        ClientState.allAbilitiesRegistry = abs.map(ab => {
            let desc = '';
            try { desc = generateAbilityDescription(ab, abs, ClientState.allCardsRegistry, tribes); } catch (e) { }
            return { ...ab, displayDescription: desc };
        });
        console.log("[INIT] Registries and UI Styles loaded.");

        const hashData = window.location.hash.replace('#', '');
        const isTestMode = hashData.startsWith('test_');
        const urlRoom = isTestMode ? hashData.replace('test_', '') : hashData;
        const savedName = getSessionUsername();

        if (isTestMode && urlRoom) {
            console.log("[INIT] Sandbox Test mode detected. Bypassing lobby.");
            ClientState.roomCode = urlRoom;
            ClientState.localPlayerRole = 'player1';
            document.getElementById('header-room-badge').innerText = `Sandbox: ${ClientState.roomCode}`;

            const anchor = document.getElementById('lobby-anchor');
            if (anchor) anchor.style.display = 'none';
            document.getElementById('match-tabletop-screen').classList.remove('hidden');

            console.log("[INIT] Subscribing to local Game Room...");
            subscribeToGameRoom(ClientState.roomCode, (data) => {
                if (data && data.turn_start_state) {
                    console.log("[INIT] Game room data received. Reconstructing board...");
                    reconstructStateFromLog(data);
                }
            });
        } else if (urlRoom && savedName) {
            // Direct Room URL Routing (BYPASS LOBBY ENTIRELY — works for both PvP ROOM_* and AI ROOM_AI_*)
            console.log(`[INIT] Direct room link detected. Connecting to ${urlRoom}...`);

            const anchor = document.getElementById('lobby-anchor');
            if (anchor) anchor.innerHTML = '<div class="text-amber-400 font-bold text-center mt-20 text-xl animate-pulse">Entering Match...</div>';

            connectToMatch(urlRoom, savedName);
            matchesUnsub = await subscribeToActiveMatches(savedName, (matches) => {
                latestMatches = matches || [];
                updateEndTurnButton();
            });

            // Ensure this browser's SW & FCM token are synced even when bypassing the lobby
            if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && !syncedNotificationUsers.has(savedName)) {
                enableTurnNotifications(messaging, db, savedName).then((ok) => {
                    if (ok) syncedNotificationUsers.add(savedName);
                }).catch((err) => console.warn('[NOTIF-DEBUG] Background token sync failed:', err));
            }
        } else {
            // MOUNT LOBBY
            await mountLobby();

            const undoCheckbox = document.getElementById('setup-allow-undo');
            if (undoCheckbox) {
                if (GLOBAL_UNDO_POLICY === 'FORCED_ON') {
                    undoCheckbox.checked = true;
                    undoCheckbox.disabled = true;
                } else if (GLOBAL_UNDO_POLICY === 'FORCED_OFF') {
                    undoCheckbox.checked = false;
                    undoCheckbox.disabled = true;
                }
            }

            await updateLobbyData();

            // Auto-trigger AI match if routed from the Deckbuilder.
            // Clean up the query string BEFORE clicking so replaceState never overwrites handleAIMatch's #ROOM_AI_* hash.
            if (window.location.search.includes('auto_ai=true')) {
                window.history.replaceState({}, document.title, window.location.pathname);
                const btn = document.getElementById('ai-match-btn');
                if (btn) btn.click();
            }
        }

        console.log(`[NOTIF-DEBUG] App initialized. Firebase messaging instance available: ${!!messaging}`);

        // Listen for foreground push notifications on the client
        listenForForegroundNotifications((title, body) => {
            console.log(`[NOTIF-DEBUG] Foreground callback executed! Title: ${title}`);
            showToast(`${title}: ${body}`, "info");
        });

    } catch (err) {
        console.error("[INIT] Initialization failed:", err);
        showToast("Failed to initialize game registries.", "error");
    }
}

// Lazy Load the Lobby Component
async function mountLobby() {
    await import('../../components/match_lobby.js');
    const anchor = document.getElementById('lobby-anchor');
    if (anchor) {
        anchor.innerHTML = '<match-lobby></match-lobby>';
    }

    document.getElementById('queue-match-btn')?.addEventListener('click', (e) => handleQueueMatch(e.target));
    document.getElementById('ai-match-btn')?.addEventListener('click', (e) => handleAIMatch(e.target));
    document.getElementById('send-challenge-btn')?.addEventListener('click', (e) => handleSendChallenge(e.target));
    document.getElementById('clear-inactive-btn')?.addEventListener('click', (e) => handleClearInactiveMatches(e.currentTarget));
}

async function updateDeckDropdown() {
    const username = getSessionUsername();
    const select = document.getElementById('setup-deck-select');
    const aiSelect = document.getElementById('setup-ai-deck-select');

    if (!username) {
        select.innerHTML = '<option value="">-- No signed-in username --</option>';
        select.disabled = true;
        if (aiSelect) {
            aiSelect.innerHTML = '<option value="">🪞 Mirror My Deck</option>';
            aiSelect.disabled = true;
        }
        return;
    }

    select.innerHTML = '<option value="">-- Loading Decks from Cloud... --</option>';
    select.disabled = true;
    if (aiSelect) {
        aiSelect.innerHTML = '<option value="">Loading Decks...</option>';
        aiSelect.disabled = true;
    }

    ClientState.loadedUserDecks = await fetchUserDecks(username);
    const deckNames = Object.keys(ClientState.loadedUserDecks);

    if (deckNames.length === 0) {
        select.innerHTML = '<option value="">No valid decks found for this username</option>';
        select.disabled = true;
        if (aiSelect) {
            aiSelect.innerHTML = '<option value="">🪞 Mirror My Deck</option>';
            aiSelect.disabled = true;
        }
    } else {
        select.innerHTML = '';
        deckNames.forEach(name => {
            const opt = document.createElement('option');
            opt.value = name;
            opt.textContent = name;
            select.appendChild(opt);
        });
        select.disabled = false;

        const savedDeck = localStorage.getItem('henchies_last_deck');
        if (savedDeck && deckNames.includes(savedDeck)) {
            select.value = savedDeck;
        }

        if (aiSelect) {
            aiSelect.innerHTML = '<option value="">🪞 Mirror My Deck</option>';
            deckNames.forEach(name => {
                const opt = document.createElement('option');
                opt.value = name;
                opt.textContent = name;
                aiSelect.appendChild(opt);
            });
            aiSelect.disabled = false;

            const savedAiDeck = localStorage.getItem('henchies_last_ai_deck');
            if (savedAiDeck && deckNames.includes(savedAiDeck)) {
                aiSelect.value = savedAiDeck;
            } else {
                aiSelect.value = '';
            }
        }
    }
}

let invitesUnsub = null;
let matchesUnsub = null;
let latestInvites = [];
let latestMatches = [];
let latestCompletedMatches = [];

/**
 * Marks all currently displayed completed matches as viewed for the active user,
 * dismissing them from the Active Games & Invites list.
 */
async function handleClearInactiveMatches(btn) {
    const username = getSessionUsername();
    if (!username || latestCompletedMatches.length === 0) return;

    const toClear = [...latestCompletedMatches];
    if (btn) {
        btn.disabled = true;
        btn.innerText = 'Clearing...';
    }

    try {
        const results = await Promise.all(
            toClear.map(m => markCompletedGameViewed(m.gameId, username, { winner: m.realWinner || null }))
        );
        const clearedCount = results.filter(Boolean).length;
        if (clearedCount > 0) {
            showToast(`Cleared ${clearedCount} completed ${clearedCount === 1 ? 'game' : 'games'}.`, 'success');
        } else {
            showToast('Failed to clear completed games.', 'error');
        }
    } catch (err) {
        console.error('[LOBBY] Failed to clear inactive matches:', err);
        showToast('Error clearing completed games.', 'error');
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerText = 'Clear Inactive';
        }
    }
}

function getEnrichedMatches(matches, username) {
    const uid = window.HenchiesPlayerProfile?.uid || '';
    return matches.map(m => {
        let realActivePlayerId = m.activePlayerId;
        let realTurnNumber = m.turnNumber || 1;
        let realTurnPhase = m.turnPhase || 'Setup';
        let activePlayerName = m.players ? m.players[realActivePlayerId + "Name"] : null;
        let realStatus = m.status || 'active';
        let realWinner = m.winner || null;
        let stateObj = null;

        if (m.turn_start_state) {
            try {
                stateObj = typeof m.turn_start_state === 'string' ? JSON.parse(m.turn_start_state) : m.turn_start_state;
                realActivePlayerId = stateObj.activePlayerId || realActivePlayerId;
                realTurnNumber = stateObj.turnNumber || realTurnNumber;
                realTurnPhase = stateObj.turnPhase || realTurnPhase;
                activePlayerName = stateObj.players?.[realActivePlayerId]?.name || activePlayerName;
                if (stateObj.status === 'finished') realStatus = 'finished';
                if (stateObj.winner) realWinner = stateObj.winner;
            } catch (e) {
                console.warn("Failed to parse match state", e);
            }
        }

        const isCompleted = realStatus === 'finished';
        const myPlayerId = getMatchPlayerSlot(m, uid, username);

        const isAiMatch = Boolean(
            m.isAI ||
            m.queueType === 'ai' ||
            String(m.gameId || '').startsWith('ROOM_AI_') ||
            m.initialDecks?.player1?.isAI ||
            m.initialDecks?.player2?.isAI ||
            stateObj?.players?.player1?.isAI ||
            stateObj?.players?.player2?.isAI
        );

        const isHumanTurn = myPlayerId
            ? realActivePlayerId === myPlayerId
            : activePlayerName === username;

        // Because the AI executes client-side in the human player's browser, an AI match paused
        // during the AI's turn still requires the human player to open/resume it to continue.
        const isAiActiveTurn = !isCompleted && isAiMatch && !isHumanTurn;
        const isMyTurn = !isCompleted && (isHumanTurn || isAiActiveTurn);

        return {
            ...m,
            isCompleted,
            realWinner,
            isMyTurn,
            isAiMatch,
            isAiActiveTurn,
            myPlayerId,
            realTurnNumber,
            realTurnPhase
        };
    });
}

function getNextTurnMatch() {
    const username = getSessionUsername();
    return getEnrichedMatches(latestMatches, username)
        .filter(m => !m.isCompleted && m.isMyTurn && m.gameId !== ClientState.roomCode)
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0] || null;
}

function updateEndTurnButton() {
    const button = document.getElementById('end-turn-btn');
    if (!button || !ClientState.gameState) return;

    if (ClientState.isMyTurn()) {
        button.dataset.action = 'end-turn';
        button.textContent = 'End Turn 🏁';
        button.title = 'Hotkey: E';
        button.className = 'bg-emerald-600 hover:bg-emerald-500 text-white text-[9px] sm:text-[10px] font-extrabold px-2 sm:px-3 py-1 rounded shadow border border-emerald-400 transition';
        return;
    }

    const nextMatch = getNextTurnMatch();
    button.dataset.action = nextMatch ? 'next-match' : 'lobby';
    button.textContent = nextMatch ? 'Next Match' : 'Return to Lobby';
    button.title = nextMatch ? 'Open another match where it is your turn' : 'Return to the match lobby';
    button.className = nextMatch
        ? 'bg-sky-600 hover:bg-sky-500 text-white text-[9px] sm:text-[10px] font-extrabold px-2 sm:px-3 py-1 rounded shadow border border-sky-400 transition'
        : 'bg-slate-700 hover:bg-slate-600 text-white text-[9px] sm:text-[10px] font-extrabold px-2 sm:px-3 py-1 rounded shadow border border-slate-500 transition';
}
window.updateEndTurnButton = updateEndTurnButton;

function renderCombinedLobbyList(username) {
    const listEl = document.getElementById('combined-matches-list');
    const countEl = document.getElementById('combined-count');
    const clearBtn = document.getElementById('clear-inactive-btn');
    if (!listEl) return;

    const uid = window.HenchiesPlayerProfile?.uid || '';
    const enrichedMatches = getEnrichedMatches(latestMatches, username);
    const completedMatches = enrichedMatches.filter(m => m.isCompleted).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const myTurnMatches = enrichedMatches.filter(m => !m.isCompleted && m.isMyTurn).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    const waitingMatches = enrichedMatches.filter(m => !m.isCompleted && !m.isMyTurn).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    latestCompletedMatches = completedMatches;
    clearBtn?.classList.toggle('hidden', completedMatches.length === 0);

    const totalItems = completedMatches.length + myTurnMatches.length + latestInvites.length + waitingMatches.length;
    if (countEl) countEl.innerText = totalItems;

    if (totalItems === 0) {
        listEl.innerHTML = '<span class="text-xs text-slate-500 italic px-1">No active games or invites.</span>';
        return;
    }

    let html = '';

    // Group 0: Completed Matches (Unviewed)
    completedMatches.forEach(m => {
        const oppName = getMatchOpponentName(m, uid, username);
        const winnerName = m.realWinner && m.players ? m.players[m.realWinner + 'Name'] : null;
        const isVictory = m.myPlayerId
            ? m.realWinner === m.myPlayerId
            : winnerName === username;
        const isDefeat = Boolean(m.realWinner && !isVictory);

        const borderClass = isVictory
            ? 'border-emerald-500/80 bg-emerald-950/30 hover:bg-emerald-950/50'
            : isDefeat
                ? 'border-rose-500/70 bg-rose-950/30 hover:bg-rose-950/50'
                : 'border-purple-500/70 bg-purple-950/30 hover:bg-purple-950/50';
        const statusLabel = isVictory ? '🏆 VICTORY' : isDefeat ? '💀 DEFEAT' : '🏁 MATCH ENDED';
        const statusColor = isVictory ? 'text-emerald-400' : isDefeat ? 'text-rose-400' : 'text-purple-300';

        html += `
            <div class="flex justify-between items-center p-1.5 sm:p-2 rounded-md border ${borderClass} shadow-sm transition group mb-1.5 cursor-pointer" onclick="window.handleResumeMatch('${m.gameId}')">
                <div class="flex flex-col gap-0.5 flex-1 min-w-0">
                    <span class="text-[10px] sm:text-[11px] font-black text-slate-100 uppercase tracking-wider leading-none truncate">vs ${oppName}</span>
                    <div class="flex items-center gap-1.5 mt-0.5">
                        <span class="text-[9px] font-bold ${statusColor} flex items-center gap-1 leading-none">
                            ${statusLabel}
                        </span>
                        <span class="text-[9px] text-slate-400 font-semibold truncate hidden sm:inline">• View to dismiss</span>
                    </div>
                </div>
                <div class="flex items-center gap-1 shrink-0 ml-2">
                    <button class="bg-slate-700 hover:bg-slate-600 text-white px-2.5 sm:px-3 py-1 rounded text-[9px] font-black shadow-md transition-all active:scale-95">
                        VIEW RESULT
                    </button>
                </div>
            </div>
        `;
    });

    // Group 1: Your Turn / Resumable AI Matches
    myTurnMatches.forEach(m => {
        const oppName = getMatchOpponentName(m, uid, username);
        const phaseStr = (m.realTurnPhase || 'Setup').replace('_', ' ');
        const turnBadgeLabel = m.isAiActiveTurn ? 'AI TURN (PAUSED)' : 'YOUR TURN';
        const actionBtnLabel = m.isAiActiveTurn ? 'RESUME' : 'PLAY';
        html += `
            <div class="flex justify-between items-center p-1.5 sm:p-2 rounded-md border border-amber-500/80 bg-amber-950/30 hover:bg-amber-950/50 shadow-[0_0_8px_rgba(245,158,11,0.1)] transition group mb-1.5 cursor-pointer" onclick="window.handleResumeMatch('${m.gameId}')">
                <div class="flex flex-col gap-0.5 flex-1 min-w-0">
                    <span class="text-[10px] sm:text-[11px] font-black text-amber-400 uppercase tracking-wider leading-none truncate">vs ${oppName}</span>
                    <div class="flex items-center gap-1.5 mt-0.5">
                        <span class="text-[9px] font-bold text-amber-500 animate-pulse flex items-center gap-1 leading-none">
                            <span class="h-1.5 w-1.5 rounded-full bg-amber-500 shadow-[0_0_4px_#f59e0b]"></span> ${turnBadgeLabel}
                        </span>
                        <span class="text-[9px] text-amber-600/70 font-semibold truncate hidden sm:inline">• T${m.realTurnNumber} • ${phaseStr}</span>
                    </div>
                </div>
                <div class="flex items-center gap-1 shrink-0 ml-2">
                    <button onclick="if(event)event.stopPropagation(); window.handleForfeitFromLobby('${m.gameId}')" class="text-[9px] text-amber-700 hover:text-red-500 font-bold px-1.5 py-0.5 rounded transition" title="Forfeit Match">🏳️</button>
                    <button class="bg-gradient-to-r from-amber-600 to-amber-500 hover:from-amber-500 hover:to-amber-400 text-black px-2.5 sm:px-3 py-1 rounded text-[9px] font-black shadow-md transition-all active:scale-95">
                        ${actionBtnLabel}
                    </button>
                </div>
            </div>
        `;
    });

    // Group 2: Pending Invites
    latestInvites.forEach(inv => {
        html += `
            <div class="flex justify-between items-center p-1.5 sm:p-2 rounded-md border border-sky-600/60 bg-sky-950/40 hover:bg-sky-900/50 shadow-sm transition group mb-1.5">
                <div class="flex flex-col gap-0.5 flex-1 min-w-0">
                    <span class="text-[10px] sm:text-[11px] font-black text-sky-300 uppercase tracking-wider leading-none truncate">Invite: ${inv.from}</span>
                    <div class="flex items-center gap-1.5 mt-0.5">
                        <span class="text-[9px] font-semibold text-sky-500 flex items-center gap-1 leading-none">
                            <span class="h-1 w-1 rounded-full bg-sky-500"></span> Pending...
                        </span>
                    </div>
                </div>
                <div class="flex items-center shrink-0 ml-2">
                    <button onclick="window.acceptAndJoinInvite('${inv.id}', '${inv.gameId}')" class="bg-sky-600 hover:bg-sky-500 text-white px-3 py-1 rounded text-[9px] font-bold shadow-md transition-all active:scale-95">
                        ACCEPT
                    </button>
                </div>
            </div>
        `;
    });

    // Group 3: Waiting on Opponent (PvP Matches)
    waitingMatches.forEach(m => {
        const oppName = getMatchOpponentName(m, uid, username);
        const phaseStr = (m.realTurnPhase || 'Setup').replace('_', ' ');
        html += `
            <div class="flex justify-between items-center p-1.5 sm:p-2 rounded-md border border-slate-700/50 bg-slate-800/30 opacity-70 hover:opacity-100 transition-opacity group mb-1.5 cursor-pointer" onclick="window.handleResumeMatch('${m.gameId}')">
                <div class="flex flex-col gap-0.5 flex-1 min-w-0">
                    <span class="text-[10px] sm:text-[11px] font-bold text-slate-300 leading-none truncate">vs ${oppName}</span>
                    <div class="flex items-center gap-1.5 mt-0.5">
                        <span class="text-[9px] font-semibold text-slate-500 flex items-center gap-1 leading-none">
                            <span class="h-1 w-1 rounded-full bg-slate-600"></span> Waiting
                        </span>
                        <span class="text-[9px] text-slate-600 font-semibold truncate hidden sm:inline">• T${m.realTurnNumber} • ${phaseStr}</span>
                    </div>
                </div>
                <div class="flex items-center gap-1 shrink-0 ml-2">
                    <button onclick="if(event)event.stopPropagation(); window.handleForfeitFromLobby('${m.gameId}')" class="text-[9px] text-slate-600 hover:text-red-500 font-bold px-1.5 py-0.5 rounded transition" title="Forfeit Match">🏳️</button>
                    <button class="bg-slate-700 hover:bg-slate-600 text-slate-200 px-2.5 py-1 rounded text-[9px] font-bold shadow-sm transition-colors border border-slate-600">
                        VIEW
                    </button>
                </div>
            </div>
        `;
    });

    listEl.innerHTML = html;
}

window.acceptAndJoinInvite = async (inviteId, gameId) => {
    // Attempt to accept it (resolves backend updates)
    if (window.handleAcceptInvite) {
        await window.handleAcceptInvite(inviteId, gameId);
    }
    // Route instantly into the game
    if (window.handleResumeMatch) {
        window.handleResumeMatch(gameId);
    }
};

async function updateLobbyData() {
    await updateDeckDropdown();

    const username = getSessionUsername();
    if (invitesUnsub) { invitesUnsub(); invitesUnsub = null; }
    if (matchesUnsub) { matchesUnsub(); matchesUnsub = null; }

    if (!username || window.location.hash.startsWith('#test_')) return;

    // Wire up push notification profile
    console.log(`[NOTIF-DEBUG] Lobby updated for user: ${username}. Fetching profile...`);
    ClientState.profile = await loadPlayProfile(db, username);
    const notifBtn = document.getElementById('enable-notifications-btn');

    if (notifBtn) {
        const updateBtnState = () => {
            if (typeof Notification === 'undefined') {
                notifBtn.innerText = "🔕 Unsupported";
                notifBtn.className = "bg-slate-800 border border-slate-700 text-slate-400 font-bold px-2 py-0.5 rounded text-[9px] shadow-sm transition opacity-70 cursor-not-allowed";
                notifBtn.disabled = true;
                notifBtn.title = "Notifications are not supported in this browser";
                return;
            }

            const currentUsername = getSessionUsername() || username;
            const isThisDeviceSynced = syncedNotificationUsers.has(currentUsername);

            console.log(`[NOTIF-DEBUG] UI Button State Update. Browser Permission: ${Notification.permission}, This Device Synced: ${isThisDeviceSynced}`);

            if (Notification.permission === 'granted') {
                if (isThisDeviceSynced) {
                    console.log("[NOTIF-DEBUG] This device is synced. UI Button -> Active (clickable to re-sync).");
                    notifBtn.innerText = "🔔 Notifications Active";
                    notifBtn.className = "bg-emerald-900/40 hover:bg-emerald-800 border border-emerald-700 text-emerald-300 font-bold px-2 py-0.5 rounded text-[9px] shadow-sm transition cursor-pointer";
                    notifBtn.disabled = false;
                    notifBtn.title = "Active on this device (click to re-sync)";
                } else {
                    console.log("[NOTIF-DEBUG] Permission granted, but this device has not synced yet. UI Button -> Sync.");
                    // Browser allows it, but we haven't verified/saved THIS browser's token yet
                    notifBtn.innerText = "🔄 Sync This Device";
                    notifBtn.className = "bg-amber-900/40 hover:bg-amber-800 border border-amber-700 text-amber-300 font-bold px-2 py-0.5 rounded text-[9px] shadow-sm transition cursor-pointer";
                    notifBtn.disabled = false;
                    notifBtn.title = "Register this browser for turn notifications";
                }
            } else if (Notification.permission === 'denied') {
                console.log("[NOTIF-DEBUG] Permission denied. UI Button -> Blocked.");
                notifBtn.innerText = "🔕 Notifications Blocked";
                notifBtn.className = "bg-red-900/40 border border-red-700 text-red-300 font-bold px-2 py-0.5 rounded text-[9px] shadow-sm transition opacity-70 cursor-not-allowed";
                notifBtn.disabled = true;
                notifBtn.title = "Unblock in browser settings (URL bar icon) to enable";
            } else {
                console.log("[NOTIF-DEBUG] Permission default (not asked). UI Button -> Enable.");
                notifBtn.innerText = "🔔 Notify on Turn";
                notifBtn.className = "bg-sky-900/40 hover:bg-sky-800 border border-sky-700 text-sky-300 font-bold px-2 py-0.5 rounded text-[9px] shadow-sm transition cursor-pointer";
                notifBtn.disabled = false;
                notifBtn.title = "Enable turn notifications";
            }
        };

        // Run immediately to set initial state
        updateBtnState();

        // Auto-sync this browser's SW + FCM token when permission is already granted
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && !syncedNotificationUsers.has(username)) {
            console.log(`[NOTIF-DEBUG] Permission already granted; auto-syncing this device for ${username}...`);
            enableTurnNotifications(messaging, db, username).then((success) => {
                if (success) {
                    syncedNotificationUsers.add(username);
                    console.log(`[NOTIF-DEBUG] Auto-sync succeeded for ${username}.`);
                } else {
                    console.warn(`[NOTIF-DEBUG] Auto-sync failed for ${username}. User can retry via Sync button.`);
                }
                // Only refresh button if the user hasn't switched to a different username
                if (getSessionUsername() === username) {
                    updateBtnState();
                }
            }).catch((err) => {
                console.error("[NOTIF-DEBUG] Auto-sync error:", err);
            });
        }

        // Listen to browser-level permission changes dynamically!
        if (navigator.permissions && navigator.permissions.query) {
            navigator.permissions.query({ name: 'notifications' }).then((status) => {
                status.onchange = () => {
                    console.log(`[NOTIF-DEBUG] Browser permission changed via system! New status: ${status.state}`);
                    updateBtnState();
                };
            });
        }

        notifBtn.onclick = async () => {
            console.log("[NOTIF-DEBUG] Notification button clicked!");
            if (typeof Notification === 'undefined') {
                showToast("Notifications are not supported in this browser.", "error");
                return;
            }
            if (Notification.permission === 'denied') {
                showToast("Please allow notifications in your browser's URL bar settings.", "error");
                return;
            }

            const activeUsername = getSessionUsername() || username;
            if (!activeUsername) {
                showToast("No signed-in username is available.", "error");
                return;
            }

            notifBtn.disabled = true;
            notifBtn.innerText = "⏳ Syncing...";

            try {
                const success = await enableTurnNotifications(messaging, db, activeUsername);
                if (success) {
                    console.log("[NOTIF-DEBUG] enableTurnNotifications returned success.");
                    syncedNotificationUsers.add(activeUsername);
                    showToast("Turn notifications synced for this device!", "success");
                } else {
                    console.error("[NOTIF-DEBUG] enableTurnNotifications returned false.");
                    showToast("Failed to enable notifications. (Check console)", "error");
                }
            } finally {
                updateBtnState();
            }
        };
    }

    invitesUnsub = await subscribeToUserInvites(username, (invites) => {
        latestInvites = invites || [];
        renderCombinedLobbyList(username);
    });

    matchesUnsub = await subscribeToActiveMatches(username, (matches) => {
        latestMatches = matches || [];
        renderCombinedLobbyList(username);
        updateEndTurnButton();
    });
}

let pendingLobbyForfeitGameId = null;
let pendingLobbyForfeitUntil = 0;

window.handleForfeitFromLobby = async (gameId) => {
    const username = getSessionUsername();
    if (!username) {
        showToast("No signed-in username is available.", "error");
        return;
    }

    const now = Date.now();
    if (pendingLobbyForfeitGameId !== gameId || now > pendingLobbyForfeitUntil) {
        pendingLobbyForfeitGameId = gameId;
        pendingLobbyForfeitUntil = now + 4000;
        showToast("Click 🏳️ again within 4 seconds to forfeit this match.", "info");
        return;
    }

    pendingLobbyForfeitGameId = null;
    pendingLobbyForfeitUntil = 0;

    const match = latestMatches.find(item => item.gameId === gameId);
    const resolvedSlot = getMatchPlayerSlot(match, window.HenchiesPlayerProfile?.uid || '', username);
    const isAiRoom = Boolean(match?.isAI || match?.queueType === 'ai' || String(gameId).startsWith('ROOM_AI_'));
    const playerId = resolvedSlot || (isAiRoom ? 'player1' : null);

    const actionPayload = { type: 'FORFEIT', playerId, playerName: username, actionIndex: Date.now() };
    await pushActionToLog(gameId, actionPayload, null, null);
    showToast("Match forfeited.", "info");
};

// Bind Global Event Listeners (Lobby listeners moved to mountLobby)
document.getElementById('cancel-action-btn').addEventListener('click', () => {
    ClientState.pendingAbility = null;
    ClientState.validTargets = [];
    updateUI();
});

window.handleAcceptInvite = handleAcceptInvite;
window.handleResumeMatch = handleResumeMatch;

document.getElementById('end-turn-btn').addEventListener('click', () => {
    if (ClientState.isMyTurn()) {
        handleEndTurn();
        return;
    }

    const nextMatch = getNextTurnMatch();
    const destination = nextMatch
        ? `${window.location.pathname}#${nextMatch.gameId}`
        : window.location.pathname;
    window.location.assign(destination);
});

document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;

    const zoneModal = document.getElementById('zone-viewer-modal');
    const isZoneOpen = zoneModal && !zoneModal.classList.contains('hidden');

    if (isZoneOpen) {
        if (e.key === 'Escape') window.closeZoneModal();
        return;
    }

    if (e.key.toLowerCase() === 'e') {
        const btn = document.getElementById('end-turn-btn');
        if (btn?.dataset.action === 'end-turn' && !btn.disabled && !btn.classList.contains('hidden')) btn.click();
    } else if (e.key.toLowerCase() === 'c') {
        const btn = document.getElementById('overlay-sacrifice-confirm-btn');
        if (btn && !btn.disabled) btn.click();
    } else if (e.key.toLowerCase() === 's') {
        const btn = document.getElementById('overlay-sacrifice-skip-btn');
        if (btn && !btn.disabled) btn.click();
    } else if (e.key.toLowerCase() === 'u') {
        const btn = document.getElementById('undo-action-btn');
        if (btn && !btn.disabled && !btn.classList.contains('hidden')) btn.click();
    } else if (e.key === 'Escape') {
        if (ClientState.pendingAbility) document.getElementById('cancel-action-btn')?.click();
    }
});

// Run Initial Setup
initializeApp();