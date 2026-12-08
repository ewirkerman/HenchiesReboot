/**
 * Henchies 2 Responsive Play History Drawer (<action-log>)
 *
 * Responsive Layout:
 * - Desktop (md+): 360px right-hand slide-over drawer toggled via #history-log-btn or [H] key.
 * - Mobile (<md): Full-width slide-over overlay toggled via a right-edge floating pull-tab.
 *
 * Z-Index Layering (aligned with game.html & ui.js):
 * - #player-hand-wrapper: z-[80]
 * - Mobile pull-tab:      z-[85]
 * - #match-status-bar:    z-[90]
 * - Drawer backdrop:      z-[94]
 * - Drawer panel:         z-[95]
 * - openInspectionModal:  z-[100] (opens cleanly above the drawer when tapping card chips)
 */

import {
    escapeHtml,
    CardCatalogResolver,
    ReplayPreviewBuilder
} from './action_log_services.js';

const ACTION_META = {
    PLAY_CARD: { icon: '🃏', label: 'Played', accent: 'text-amber-300' },
    ATTACK: { icon: '⚔️', label: 'Attacked', accent: 'text-rose-400' },
    ABILITY: { icon: '✨', label: 'Triggered', accent: 'text-fuchsia-300' },
    DAMAGE: { icon: '💥', label: 'Damage', accent: 'text-red-400' },
    HEAL: { icon: '💚', label: 'Healed', accent: 'text-emerald-400' },
    KILL: { icon: '💀', label: 'Destroyed', accent: 'text-rose-400' },
    STATUS: { icon: '🔥', label: 'Status', accent: 'text-orange-400' },
    MODIFY_STAT: { icon: '📈', label: 'Stat', accent: 'text-emerald-300' },
    SET_STAT: { icon: '📊', label: 'Stat', accent: 'text-sky-300' },
    MODIFY_RESOURCE: { icon: '💎', label: 'Resource', accent: 'text-amber-300' },
    GRANT_ABILITY: { icon: '✨', label: 'Granted', accent: 'text-fuchsia-300' },
    REMOVE_ABILITY: { icon: '🚫', label: 'Removed', accent: 'text-rose-300' },
    UPDATE_ABILITY_LEVEL: { icon: '⬆️', label: 'Upgraded', accent: 'text-fuchsia-300' },
    HARVEST: { icon: '🌾', label: 'Harvested', accent: 'text-amber-400' },
    RECOVER: { icon: '♻️', label: 'Recovered', accent: 'text-emerald-300' },
    REVIVE: { icon: '🌟', label: 'Revived', accent: 'text-emerald-300' },
    RETURN: { icon: '↩️', label: 'Returned', accent: 'text-cyan-300' },
    SHUFFLE: { icon: '🔀', label: 'Shuffled', accent: 'text-sky-300' },
    TOP_DECK: { icon: '⬆️', label: 'Top Deck', accent: 'text-sky-300' },
    BANISH: { icon: '🌀', label: 'Banished', accent: 'text-purple-400' },
    DISCARD: { icon: '🗑️', label: 'Discarded', accent: 'text-rose-400' },
    MILL: { icon: '🌪️', label: 'Milled', accent: 'text-rose-400' },
    EQUIP: { icon: '⚡', label: 'Equipped', accent: 'text-cyan-300' },
    UNATTACH: { icon: '🔌', label: 'Unattached', accent: 'text-slate-300' },
    TRANSFORM: { icon: '🦋', label: 'Transformed', accent: 'text-orange-300' },
    REBEL: { icon: '🚩', label: 'Rebelled', accent: 'text-orange-400' },
    DONATE: { icon: '🎁', label: 'Donated', accent: 'text-orange-300' },
    CANCEL_EVENT: { icon: '🛑', label: 'Cancelled', accent: 'text-rose-400' },
    FIELD: { icon: '⚔️', label: 'Fielded', accent: 'text-emerald-300' },
    UNFIELD: { icon: '💨', label: 'Unfielded', accent: 'text-slate-400' },
    SACRIFICE: { icon: '🩸', label: 'Sacrificed', accent: 'text-purple-400' },
    TRASH: { icon: '🗑️', label: 'Trashed', accent: 'text-rose-400' },
    CLEANSE: { icon: '✨', label: 'Cleansed', accent: 'text-sky-300' },
    DRAW: { icon: '🎴', label: 'Drew', accent: 'text-sky-300' },
    UPKEEP: { icon: '🔄', label: 'Upkeep', accent: 'text-slate-400' },
    SYSTEM: { icon: '📜', label: 'System', accent: 'text-slate-400' }
};

export class ActionLog extends HTMLElement {
    constructor() {
        super();
        this.isOpen = false;
        this.events = [];
        this.unreadCount = 0;
        this.activeFilter = 'ALL'; // 'ALL' | 'COMBAT' | 'PLAYS'
        this.showUpkeep = false;   // Collapses housekeeping lines into a compact pill by default
        this.cardLookupMap = new Map();
        this._cardCatalog = new CardCatalogResolver({
            getWindow: () => window,
            cardLookupMap: this.cardLookupMap
        });
        this._previewBuilder = new ReplayPreviewBuilder({
            getWindow: () => window,
            getReplayStates: () => this._getReplayStates()
        });
        this.expandedUpkeepKeys = new Set(); // Preserves open/closed state of upkeep groups across re-renders
        this._customInspectHandler = null;
        this._currentTurn = 0;
        this._currentActor = 'SYSTEM';
        this._currentActorName = 'Match Setup';
        this._p1Name = null;
        this._inTurnStartPhase = false;
        this._lastSyncSignature = '';
        this._hasExplicitSync = false;
        this._legacyObserver = null;
        this.selectedEventId = null;
        this._pendingAnchorEventId = null;
        this._onKeyDown = this._handleKeyDown.bind(this);
        this._onViewportChange = this._handleViewportChange.bind(this);
        this._onDocumentClick = this._handleDocumentClick.bind(this);
    }

    connectedCallback() {
        this.style.display = 'contents';
        this.renderShell();
        this.bindGlobalAPI();
        this._setupLegacyBridge();
        this._tryAutoSyncFromGameState();
        document.addEventListener('keydown', this._onKeyDown);
        document.addEventListener('click', this._onDocumentClick);
        window.addEventListener('resize', this._onViewportChange);
        window.addEventListener('scroll', this._onViewportChange, true);
    }

    disconnectedCallback() {
        document.removeEventListener('keydown', this._onKeyDown);
        document.removeEventListener('click', this._onDocumentClick);
        window.removeEventListener('resize', this._onViewportChange);
        window.removeEventListener('scroll', this._onViewportChange, true);
        document.getElementById('match-tabletop-screen')?.classList.remove('action-log-open');
        if (this._legacyObserver) {
            this._legacyObserver.disconnect();
            this._legacyObserver = null;
        }
    }

    /**
     * When the drawer is docked on desktop (where the backdrop is hidden), clicking outside
     * the drawer while previewing a past frame exits preview and closes the drawer—while
     * leaving Focus View (#inspection-modal) interactions untouched.
     */
    _handleDocumentClick(e) {
        if (!window.ClientState?.historyPreview) return;
        if (e.button && e.button !== 0) return;
        const target = e.target;
        if (!target || typeof target.closest !== 'function') return;
        if (
            target.closest('#action-log-drawer') ||
            target.closest('#action-log-mobile-tab') ||
            target.closest('#replay-bar-container') ||
            target.closest('#history-log-btn') ||
            target.closest('#inspection-modal') ||
            target.closest('game-card[size="jumbo"]')
        ) {
            return;
        }
        this.exitPreview(true);
    }

    _handleViewportChange() {
        if (window.ClientState?.historyPreview) {
            requestAnimationFrame(() => this.renderPreviewOverlay());
        }
    }

    /**
     * Renders the mobile floating pull-tab, backdrop, and slide-over drawer shell.
     */
    renderShell() {
        this.innerHTML = `
      <!-- Mobile Floating Pull-Tab (Hidden on md+ where status bar button lives) -->
      <button
        id="action-log-mobile-tab"
        type="button"
        aria-label="Open Play History"
        class="md:hidden fixed right-0 top-1/2 -translate-y-1/2 z-[85] flex flex-col items-center justify-center gap-1 bg-slate-900/95 hover:bg-slate-800 border-y border-l border-amber-500/40 rounded-l-xl px-2 py-3 shadow-[0_0_20px_rgba(0,0,0,0.75)] backdrop-blur-md transition-transform active:scale-95"
      >
        <span class="text-sm leading-none">📜</span>
        <span class="text-[8px] font-black uppercase tracking-widest text-amber-400 [writing-mode:vertical-rl] rotate-180">Log</span>
        <span id="action-log-mobile-badge" class="hidden min-w-[16px] h-4 px-1 rounded-full bg-amber-500 text-black text-[9px] font-black flex items-center justify-center leading-none">0</span>
      </button>

      <!-- Click-to-close Backdrop -->
      <div
        id="action-log-backdrop"
        class="fixed inset-0 z-[94] bg-black/50 backdrop-blur-[2px] md:bg-black/20 md:backdrop-blur-none opacity-0 pointer-events-none transition-opacity duration-200"
      ></div>

      <!-- Slide-Over Drawer Panel -->
      <aside
        id="action-log-drawer"
        aria-label="Play History"
        class="fixed top-0 right-0 bottom-0 z-[95] w-full sm:w-[360px] bg-slate-950/95 backdrop-blur-xl border-l border-slate-700/80 shadow-[-10px_0_35px_rgba(0,0,0,0.75)] flex flex-col transform translate-x-full transition-transform duration-250 ease-out"
      >
        <!-- Drawer Header -->
        <div class="px-4 py-3 border-b border-slate-800 bg-slate-900/80 flex items-center justify-between shrink-0">
          <div class="flex items-center gap-2">
            <span class="text-sm">📜</span>
            <h2 class="text-xs font-black uppercase tracking-widest text-amber-400">Play History</h2>
            <span id="action-log-count" class="text-[10px] font-mono text-slate-400 bg-slate-800 px-1.5 py-0.5 rounded border border-slate-700">0</span>
          </div>
          <button
            id="action-log-close-btn"
            type="button"
            class="w-7 h-7 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-400 hover:text-white flex items-center justify-center border border-slate-700 transition text-sm font-bold"
            title="Close (Esc or H)"
          >✕</button>
        </div>

        <!-- Category Filter Bar -->
        <div class="px-3 py-2 border-b border-slate-800/80 bg-slate-900/40 flex items-center justify-between gap-1.5 shrink-0">
          <div class="flex items-center gap-1.5">
            <button type="button" data-log-filter="ALL" class="log-filter-btn px-2.5 py-1 rounded-md text-[10px] font-bold uppercase tracking-wider bg-amber-500 text-black transition">All</button>
            <button type="button" data-log-filter="COMBAT" class="log-filter-btn px-2.5 py-1 rounded-md text-[10px] font-bold uppercase tracking-wider bg-slate-800 text-slate-300 hover:bg-slate-700 transition">Combat</button>
            <button type="button" data-log-filter="PLAYS" class="log-filter-btn px-2.5 py-1 rounded-md text-[10px] font-bold uppercase tracking-wider bg-slate-800 text-slate-300 hover:bg-slate-700 transition">Cards</button>
          </div>
          <button
            id="action-log-upkeep-toggle"
            type="button"
            class="px-2 py-1 rounded-md text-[10px] font-bold uppercase tracking-wider bg-slate-800 text-slate-400 hover:text-white border border-slate-700 transition"
            title="Show/hide automatic upkeep & line-return events"
          >Upkeep: Off</button>
        </div>

        <!-- Hidden Legacy Sink: catches direct DOM writes from older tabletop code without clobbering the UI -->
        <div id="history-log-text" class="hidden" aria-hidden="true"></div>

        <!-- Scrollable Event Feed -->
        <div id="action-log-feed" class="flex-1 overflow-y-auto p-3 flex flex-col gap-2 minimal-scrollbar select-text">
          <div class="text-xs text-slate-500 italic text-center py-8">
            Waiting for match actions...
          </div>
        </div>

        <!-- Footer Hint -->
        <div class="px-3 py-2 border-t border-slate-800/80 bg-slate-900/60 flex items-center justify-between text-[10px] text-slate-400 shrink-0">
          <span>Click frame to preview • Right-click card to inspect</span>
          <span class="hidden md:inline font-mono text-slate-500">Hotkey: [H]</span>
        </div>
      </aside>
    `;

        // Prevent clicks inside the drawer/tab from bubbling into global tabletop handlers
        this.querySelector('#action-log-drawer')?.addEventListener('click', (e) => e.stopPropagation());
        this.querySelector('#action-log-mobile-tab')?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.toggle(true);
        });
        this.querySelector('#action-log-close-btn')?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.exitPreview(true);
        });
        this.querySelector('#action-log-backdrop')?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.exitPreview(true);
        });

        this.querySelectorAll('.log-filter-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                this.activeFilter = btn.dataset.logFilter || 'ALL';
                this._updateFilterButtons();
                this.renderEvents({ preserveScroll: true });
            });
        });

        this.querySelector('#action-log-upkeep-toggle')?.addEventListener('click', (e) => {
            e.stopPropagation();
            this.showUpkeep = !this.showUpkeep;
            const btn = this.querySelector('#action-log-upkeep-toggle');
            if (btn) {
                btn.textContent = this.showUpkeep ? 'Upkeep: On' : 'Upkeep: Off';
                btn.className = this.showUpkeep
                    ? 'px-2 py-1 rounded-md text-[10px] font-bold uppercase tracking-wider bg-indigo-600/80 text-white border border-indigo-400/60 transition'
                    : 'px-2 py-1 rounded-md text-[10px] font-bold uppercase tracking-wider bg-slate-800 text-slate-400 hover:text-white border border-slate-700 transition';
            }
            this.renderEvents({ preserveScroll: true });
        });

        const feed = this.querySelector('#action-log-feed');

        // Event delegation for clickable & right-clickable card chips -> focus view,
        // and clickable root frames -> Past Board Preview (untap selected frame to return to present)
        const handleFeedClick = (e) => {
            const chip = e.target.closest('[data-card-lookup-key]');
            if (chip) {
                e.stopPropagation();
                this._inspectCardByKey(chip.dataset.cardLookupKey);
                return;
            }
            const frame = e.target.closest('[data-preview-event-id]');
            if (frame) {
                e.stopPropagation();
                this.toggleFramePreview(frame.dataset.previewEventId);
            }
        };
        const handleFeedContextMenu = (e) => {
            const chip = e.target.closest('[data-card-lookup-key]');
            if (!chip) return;
            e.preventDefault();
            e.stopPropagation();
            this._inspectCardByKey(chip.dataset.cardLookupKey);
        };
        feed?.addEventListener('click', handleFeedClick);
        feed?.addEventListener('contextmenu', handleFeedContextMenu);

        // Track expanded/collapsed upkeep groups so re-renders never snap them shut
        feed?.addEventListener('toggle', (e) => {
            const details = e.target;
            if (details?.tagName !== 'DETAILS') return;
            const key = details.dataset.upkeepKey;
            if (!key) return;
            if (details.open) {
                this.expandedUpkeepKeys.add(key);
            } else {
                this.expandedUpkeepKeys.delete(key);
            }
        }, true);
    }

    /**
     * Exposes global helpers for game.html buttons and tabletop engine modules.
     */
    bindGlobalAPI() {
        window.toggleActionLog = (forceState) => this.toggle(forceState);

        window.ActionLogAPI = {
            toggle: (force) => this.toggle(force),
            sync: (historyLog) => {
                this._hasExplicitSync = true;
                this.sync(historyLog);
            },
            pushEvent: (evt) => this.pushEvent(evt),
            pushText: (text, meta = {}) => this.pushText(text, meta),
            ingestRawLog: (lines) => this.ingestRawLog(lines),
            clear: () => this.clear(),
            setInspectHandler: (fn) => { this._customInspectHandler = fn; },
            enterPreview: (eventId) => this.toggleFramePreview(eventId, true),
            exitPreview: (closeDrawer = false) => this.exitPreview(closeDrawer),
            stepPreview: (delta) => this.stepPreview(delta),
            renderPreviewOverlay: () => this.renderPreviewOverlay(),
            clearPreviewOverlay: () => this.clearPreviewOverlay(),
            dumpDebug: () => this.dumpDebug()
        };
        window.dumpHistoryDebug = () => this.dumpDebug();
    }

    /**
     * Prints a complete breakdown of raw history_log entries, timeline bounds, and
     * why any root frame is or isn't visible / previewable.
     */
    dumpDebug() {
        const liveLog = this._findGameHistoryLog() || [];
        const states = this._getReplayStates();
        const bounds = states.map((s, idx) => ({
            step: idx,
            isDelta: Boolean(s?.__isDelta),
            actionIndex: s?.actionIndex ?? null,
            historyLogLength: typeof s?.historyLogLength === 'number'
                ? s.historyLogLength
                : (Array.isArray(s?.history_log) ? s.history_log.length : null)
        }));
        const roots = this.events
            .filter(e => !e.isUpkeep && (e.visualDepth ?? e.depth ?? 0) === 0)
            .map(e => ({
                id: e.id,
                turn: e.turn,
                actor: e.actor,
                type: e.type,
                summary: `${e.sourceCard?.name || ''} ${e.summary || ''} ${e.targetCard?.name || ''}`.trim(),
                rawIndex: e.rawIndex,
                replayStep: e.replayStep,
                previewable: this._isPreviewableRoot(e)
            }));

        console.group('[HISTORY-DEBUG] Full ActionLog Dump');
        console.log('Room:', window.ClientState?.roomCode, '| Timeline source:', window.ClientState?.historyTimeline?.length >= 2 ? 'historyTimeline' : 'localReplayStates');
        console.log('Live state.history_log length:', liveLog.length, '| Parsed events:', this.events.length, '| Active filter:', this.activeFilter);
        console.table(bounds);
        console.table(roots);
        console.groupEnd();
        return { liveLogLength: liveLog.length, eventsCount: this.events.length, bounds, roots };
    }

    /**
     * Watches the hidden #history-log-text node so existing tabletop code that writes
     * directly to #history-log-text automatically feeds the drawer without wiping UI state.
     */
    _setupLegacyBridge() {
        const legacySink = this.querySelector('#history-log-text');
        if (!legacySink || typeof MutationObserver === 'undefined') return;

        this._legacyObserver = new MutationObserver(() => {
            if (this._hasExplicitSync) return;

            // Prefer the live structured array from game state if available
            const liveLog = this._findGameHistoryLog();
            if (liveLog && liveLog.length > 0) {
                this.sync(liveLog);
                return;
            }

            // Fallback: extract text lines written into #history-log-text by legacy renderers
            const lines = Array.from(legacySink.children)
                .map(el => (el.textContent || '').trim())
                .filter(Boolean);

            if (lines.length === 0) {
                const rawText = (legacySink.textContent || '').trim();
                if (rawText) {
                    this.sync(rawText.split('\n').map(l => l.trim()).filter(Boolean));
                }
            } else {
                this.sync(lines);
            }
        });

        this._legacyObserver.observe(legacySink, {
            childList: true,
            subtree: true,
            characterData: true
        });
    }

    /**
     * Locates the live match history_log array on common global state containers.
     */
    _findGameHistoryLog() {
        const candidates = [
            window.ClientState?.matchState?.history_log,
            window.ClientState?.gameState?.history_log,
            window.ClientState?.state?.history_log,
            window.ClientState?.history_log,
            window.matchState?.history_log,
            window.gameState?.history_log
        ];
        return candidates.find(arr => Array.isArray(arr)) || null;
    }

    /**
     * Pulls the latest history_log from live game state if available.
     */
    _tryAutoSyncFromGameState() {
        const liveLog = this._findGameHistoryLog();
        if (liveLog) {
            this.sync(liveLog);
        }
    }

    /**
     * Computes a lightweight fingerprint for an incoming history_log array
     * so redundant sync calls on UI re-renders are safely skipped.
     */
    _computeSignature(entries) {
        const states = this._getReplayStates();
        const timelineLen = states.length;
        const firstAct = timelineLen > 0 ? (states[0]?.actionIndex ?? 0) : 0;
        const lastAct = timelineLen > 0 ? (states[timelineLen - 1]?.actionIndex ?? 0) : 0;
        const timelineKey = `${timelineLen}:${firstAct}-${lastAct}`;
        if (!Array.isArray(entries) || entries.length === 0) return `0::${timelineKey}`;
        const first = entries[0];
        const last = entries[entries.length - 1];
        const firstKey = typeof first === 'string' ? first : `${first?.id || ''}|${first?.text || ''}|${first?.type || ''}`;
        const lastKey = typeof last === 'string' ? last : `${last?.id || ''}|${last?.text || ''}|${last?.type || ''}`;
        return `${entries.length}::${timelineKey}::${firstKey}::${lastKey}`;
    }

    /**
     * Idempotently syncs the drawer with the game engine's authoritative history_log array.
     * Supports mixed arrays of structured events (e.g. from play.js) and legacy { text, depth } / string entries.
     * Safely handles Undo, Restart, and repeated re-renders without duplicating or losing UI state.
     */
    sync(entries) {
        if (!Array.isArray(entries)) return;

        const sig = this._computeSignature(entries);
        if (sig === this._lastSyncSignature) return;
        this._lastSyncSignature = sig;

        const prevNonUpkeepCount = this.events.filter(e => !e.isUpkeep).length;

        // Reset parser cursor & rebuild deterministically from the authoritative game array
        this.events = [];
        this._currentTurn = 0;
        this._currentActor = 'SYSTEM';
        this._currentActorName = 'Match Setup';
        this._p1Name = null;
        this._inTurnStartPhase = false;
        this.cardLookupMap.clear();

        entries.forEach((entry, idx) => {
            if (!entry) return;

            // Structured event emitted by upgraded engine actions (e.g., play.js)
            if (typeof entry === 'object' && entry.type && (entry.sourceCard || entry.targetCard || entry.summary)) {
                if (entry._isTurnStartTrigger) this._inTurnStartPhase = true;
                if (typeof entry.turn === 'number') this._currentTurn = entry.turn;

                const isSubRow = (typeof entry.depth === 'number' && entry.depth > 0) || Boolean(entry.isSubEvent);
                const isTurnBoundary = Boolean(entry._isTurnStartTrigger || entry.isUpkeep || !isSubRow);
                let effectiveActor = entry.actor || this._currentActor;
                let effectiveActorName = entry.actorName || this._currentActorName;
                let effectiveSubjectActor = entry.subjectActor || null;

                // Keep opponent reactive triggers/retaliations inside the active player's turn group
                // while preserving the unit owner's border color via subjectActor.
                if (!isTurnBoundary && this._currentActor !== 'SYSTEM' && effectiveActor && effectiveActor !== this._currentActor) {
                    effectiveSubjectActor = effectiveSubjectActor || effectiveActor;
                    effectiveActor = this._currentActor;
                    effectiveActorName = this._currentActorName;
                } else {
                    if (entry.actor) this._currentActor = entry.actor;
                    if (entry.actorName) this._currentActorName = entry.actorName;
                }

                this._appendNormalizedEvent({
                    ...entry,
                    actor: effectiveActor,
                    actorName: effectiveActorName,
                    subjectActor: effectiveSubjectActor,
                    id: entry.id || `sync_${idx}`,
                    rawIndex: idx,
                    _pendingTurnAssignment: entry._pendingTurnAssignment ?? this._inTurnStartPhase,
                    _fromTurnStart: entry._fromTurnStart ?? this._inTurnStartPhase
                });
                return;
            }

            // Legacy { text, depth } object or raw string
            const rawText = typeof entry === 'string' ? entry : (entry.text || '');
            if (!rawText.trim()) return;
            const entryDepth = typeof entry === 'object' && typeof entry.depth === 'number' ? entry.depth : null;
            const parsed = this._parseRawLine(rawText, {
                depth: entryDepth,
                isSubEvent: entryDepth !== null ? entryDepth > 0 : false
            });
            if (parsed) {
                if (entryDepth !== null) {
                    parsed.depth = entryDepth;
                    parsed.isSubEvent = entryDepth > 0;
                }
                parsed.id = (typeof entry === 'object' && entry.id) ? entry.id : `sync_${idx}`;
                parsed.rawIndex = idx;
                this._appendNormalizedEvent(parsed);
            }
        });

        this._recomputeVisualDepths();
        this._computeReplayLinks();

        const turns = [...new Set(this.events.map(e => e.turn))].sort((a, b) => a - b);
        const rootEvents = this.events.filter(e => !e.isUpkeep && (e.visualDepth ?? e.depth ?? 0) === 0);
        const unlinkedRoots = rootEvents.filter(e => !this._isPreviewableRoot(e));
        console.info('[HISTORY-DEBUG] ActionLog.sync summary:', {
            rawEntriesIn: entries.length,
            parsedEvents: this.events.length,
            turnsPresent: turns,
            rootFramesTotal: rootEvents.length,
            rootFramesPreviewable: rootEvents.length - unlinkedRoots.length,
            rootFramesUnlinked: unlinkedRoots.map(e => ({ turn: e.turn, type: e.type, rawIndex: e.rawIndex, replayStep: e.replayStep }))
        });

        // If the currently previewed frame was peeled out by an Undo, return cleanly to live state
        if (this.selectedEventId) {
            const activeEvt = this.events.find(e => e.id === this.selectedEventId);
            if (!activeEvt || !this._isPreviewableRoot(activeEvt)) {
                this.selectedEventId = null;
                if (window.ClientState) window.ClientState.historyPreview = null;
                this.clearPreviewOverlay();
            }
        }

        const nextNonUpkeepCount = this.events.filter(e => !e.isUpkeep).length;
        if (!this.isOpen) {
            const delta = nextNonUpkeepCount - prevNonUpkeepCount;
            this.unreadCount = delta > 0 ? this.unreadCount + delta : 0;
        } else {
            this.unreadCount = 0;
        }

        this._updateUnreadBadges();
        this.renderEvents();
    }

    /**
     * Keeps all TURN_STARTING triggers (e.g. Waste Not, Power Up) and any child
     * events they produce (summons, triggers, draws, damage, etc.) grouped inside
     * the Upkeep section while nesting child events underneath their trigger.
     */
    _groupTurnStartUpkeep() {
        let activeTurnStartTrigger = null;

        for (const evt of this.events) {
            if (evt._isTurnStartTrigger) {
                evt.isUpkeep = true;
                evt._turnStartChild = false;
                activeTurnStartTrigger = evt;
                continue;
            }

            if (!evt._fromTurnStart) {
                activeTurnStartTrigger = null;
                continue;
            }

            if (
                activeTurnStartTrigger &&
                evt.turn === activeTurnStartTrigger.turn &&
                evt.actor === activeTurnStartTrigger.actor
            ) {
                evt.isUpkeep = true;
                evt.isSubEvent = true;
                evt._turnStartChild = true;
            }
        }
    }

    /**
     * Compresses raw engine call-stack depths into contiguous visual tree levels (0, 1, 2...)
     * so payloads that increment processingDepth twice (e.g. 0 -> 2 on manual abilities)
     * never skip an indentation level.
     */
    _recomputeVisualDepths() {
        this._groupTurnStartUpkeep();

        let lastTurnKey = null;
        let mainStack = [];
        let upkeepStack = [];

        for (const evt of this.events) {
            const turnKey = `${evt.turn}_${evt.actor}`;
            if (turnKey !== lastTurnKey) {
                lastTurnKey = turnKey;
                mainStack = [];
                upkeepStack = [];
            }

            const stack = evt.isUpkeep ? upkeepStack : mainStack;
            if (!evt.isUpkeep) upkeepStack = [];

            let rawDepth = Math.max(0, typeof evt.depth === 'number' ? evt.depth : (evt.isSubEvent ? 1 : 0));
            if (evt._isTurnStartTrigger) {
                rawDepth = 0;
            } else if (evt._turnStartChild) {
                rawDepth += 1;
            }

            if (rawDepth === 0 || stack.length === 0) {
                stack.length = 0;
                stack.push(rawDepth);
                evt.visualDepth = 0;
            } else {
                while (stack.length > 1 && stack[stack.length - 1] >= rawDepth) {
                    stack.pop();
                }
                if (rawDepth > stack[stack.length - 1]) {
                    stack.push(rawDepth);
                }
                evt.visualDepth = stack.length - 1;
            }
        }
    }

    /**
     * Internal helper to normalize and append an event without triggering a full render per item.
     */
    _appendNormalizedEvent(event = {}) {
        const normalized = {
            id: event.id || `evt_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            rawIndex: typeof event.rawIndex === 'number' ? event.rawIndex : null,
            replayStep: typeof event.replayStep === 'number' ? event.replayStep : null,
            turn: event.turn ?? this._currentTurn,
            actor: event.actor || this._currentActor || 'SYSTEM',
            subjectActor: event.subjectActor || null,
            actorName: event.actorName || this._currentActorName || (event.actor === 'PLAYER1' ? 'Player 1' : event.actor === 'PLAYER2' ? 'Opponent' : 'System'),
            type: event.type || 'SYSTEM',
            sourceCard: event.sourceCard || null,
            targetCard: event.targetCard || null,
            sourceAbilityId: event.sourceAbilityId || null,
            actionContext: event.actionContext || null,
            abilityName: event.abilityName || '',
            targetPreposition: event.targetPreposition || '',
            summary: event.summary || '',
            badge: event.badge || '',
            badgeTone: event.badgeTone || 'neutral',
            depth: typeof event.depth === 'number' ? event.depth : (event.isSubEvent || event.parentEventId ? 1 : 0),
            isSubEvent: typeof event.depth === 'number' ? event.depth > 0 : Boolean(event.isSubEvent || event.parentEventId),
            isUpkeep: Boolean(event.isUpkeep),
            _pendingTurnAssignment: Boolean(event._pendingTurnAssignment),
            _fromTurnStart: Boolean(event._fromTurnStart),
            _isTurnStartTrigger: Boolean(event._isTurnStartTrigger),
            _turnStartChild: Boolean(event._turnStartChild)
        };

        this._registerCard(normalized.sourceCard);
        this._registerCard(normalized.targetCard);
        this.events.push(normalized);
        return normalized;
    }

    /**
     * Handles [H] toggle and [Escape] close without clashing with text inputs or open inspection modals.
     */
    _handleKeyDown(e) {
        const tag = document.activeElement?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.isContentEditable) return;

        if (e.key === 'h' || e.key === 'H') {
            const tabletop = document.getElementById('match-tabletop-screen');
            if (tabletop && !tabletop.classList.contains('hidden')) {
                e.preventDefault();
                if (this.isOpen) this.exitPreview(true);
                else this.toggle(true);
            }
        } else if (e.key === 'Escape') {
            // Allow the inspection modal to handle Escape first if it is open above the drawer
            const inspectModal = document.getElementById('inspection-modal');
            if (inspectModal && !inspectModal.classList.contains('hidden')) return;
            if (window.ClientState?.historyPreview) {
                e.preventDefault();
                this.exitPreview(false);
            } else if (this.isOpen) {
                this.toggle(false);
            }
        } else if (window.ClientState?.historyPreview && (e.key === 'ArrowUp' || e.key === 'ArrowLeft')) {
            e.preventDefault();
            this.stepPreview(-1);
        } else if (window.ClientState?.historyPreview && (e.key === 'ArrowDown' || e.key === 'ArrowRight')) {
            e.preventDefault();
            this.stepPreview(1);
        }
    }

    /**
     * Opens, closes, or toggles the drawer panel.
     */
    toggle(forceState) {
        const next = typeof forceState === 'boolean' ? forceState : !this.isOpen;
        const changed = this.isOpen !== next;
        this.isOpen = next;

        const drawer = this.querySelector('#action-log-drawer');
        const backdrop = this.querySelector('#action-log-backdrop');
        const desktopBtn = document.getElementById('history-log-btn');
        const tabletop = document.getElementById('match-tabletop-screen');

        if (!drawer || !backdrop) return;

        // Displace the right edge of the tabletop on desktop so the full board stays visible
        tabletop?.classList.toggle('action-log-open', this.isOpen);

        if (this.isOpen) {
            this._tryAutoSyncFromGameState();
            drawer.classList.remove('translate-x-full');
            backdrop.classList.remove('opacity-0', 'pointer-events-none');
            if (desktopBtn) desktopBtn.classList.add('ring-1', 'ring-amber-400', 'text-amber-300');
            this.unreadCount = 0;
            this._updateUnreadBadges();
            this._scrollToBottom();
        } else {
            drawer.classList.add('translate-x-full');
            backdrop.classList.add('opacity-0', 'pointer-events-none');
            if (desktopBtn) desktopBtn.classList.remove('ring-1', 'ring-amber-400', 'text-amber-300');
        }

        if (changed && window.innerWidth >= 768) {
            if (typeof window.updateUI === 'function' && window.ClientState?.gameState) {
                window.updateUI();
            }
            setTimeout(() => {
                if (window.ClientState?.historyPreview) this.renderPreviewOverlay();
            }, 270);
        }
    }

    /**
     * Appends a structured play history event to the feed.
     * @param {Object} event
     * @param {number} [event.turn=1] - Turn number for grouping headers.
     * @param {string} [event.actor='SYSTEM'] - 'PLAYER1' | 'PLAYER2' | 'SYSTEM'
     * @param {string} [event.actorName] - Display name for the turn divider.
     * @param {string} [event.type='SYSTEM'] - Action type key from ACTION_META.
     * @param {Object|string|null} [event.sourceCard] - Source card object or name.
     * @param {Object|string|null} [event.targetCard] - Target card object or name.
     * @param {string} [event.summary] - Short verb/detail phrase between chips.
     * @param {string} [event.badge] - Optional pill badge (e.g., '-2 HP', 'Burning (1)').
     * @param {string} [event.badgeTone='neutral'] - 'danger' | 'buff' | 'status' | 'neutral'
     * @param {boolean} [event.isSubEvent=false] - Indents row as a chained trigger.
     */
    pushEvent(event = {}) {
        const normalized = this._appendNormalizedEvent(event);
        this._recomputeVisualDepths();

        if (!this.isOpen && !normalized.isUpkeep) {
            this.unreadCount += 1;
            this._updateUnreadBadges();
        } else {
            const countLabel = this.querySelector('#action-log-count');
            if (countLabel) countLabel.textContent = String(this.events.length);
        }

        this.renderEvents();
    }

    /**
     * Smart parser for existing engine log strings.
     * Strips debug brackets [entityId=...], humanizes tribe IDs, links cards, and flags upkeep noise.
     */
    pushText(rawText, meta = {}) {
        if (!rawText || typeof rawText !== 'string') return;
        const parsed = this._parseRawLine(rawText, meta);
        if (parsed) this.pushEvent(parsed);
    }

    /**
     * Batch-ingests an array of raw log strings (or a newline-separated string).
     */
    ingestRawLog(lines) {
        const arr = Array.isArray(lines) ? lines : String(lines).split('\n');
        arr.forEach(line => {
            const trimmed = line.trim();
            if (trimmed) this.pushText(trimmed);
        });
    }

    /**
     * Clears all history entries and resets turn/unread state.
     */
    clear() {
        this.events = [];
        this.unreadCount = 0;
        this._currentTurn = 0;
        this._currentActor = 'SYSTEM';
        this._currentActorName = 'Match Setup';
        this._p1Name = null;
        this._inTurnStartPhase = false;
        this._lastSyncSignature = '';
        this.selectedEventId = null;
        if (window.ClientState?.historyPreview) {
            window.ClientState.historyPreview = null;
            this.clearPreviewOverlay();
        }
        this.expandedUpkeepKeys.clear();
        this.cardLookupMap.clear();
        this._updateUnreadBadges();
        this.renderEvents();
    }

    /* =========================================================================
       PAST BOARD PREVIEW & MULTI-ARROW OVERLAY
       ========================================================================= */

    /**
     * Returns the persistent full-match snapshot timeline (falling back to localReplayStates).
     */
    _getReplayStates() {
        const timeline = window.ClientState?.historyTimeline;
        if (Array.isArray(timeline) && timeline.length >= 2) return timeline;
        return window.ClientState?.localReplayStates || [];
    }

    /**
     * Maps each history_log entry to its exact replay step in the match timeline
     * using each snapshot's history_log length boundary (accounting for any pre-checkpoint
     * log entries when a room resumes from a mid-match turn_start_state).
     */
    _computeReplayLinks() {
        const states = this._getReplayStates();
        if (!Array.isArray(states) || states.length < 2) {
            this.events.forEach(evt => { evt.replayStep = null; });
            return;
        }

        const bounds = states.map(s =>
            typeof s?.historyLogLength === 'number'
                ? s.historyLogLength
                : (Array.isArray(s?.history_log) ? s.history_log.length : 0)
        );

        for (const evt of this.events) {
            if (typeof evt.rawIndex !== 'number') {
                evt.replayStep = null;
                continue;
            }
            let matchedStep = null;
            for (let step = 1; step < bounds.length; step++) {
                const startIdx = bounds[step - 1];
                const endIdx = bounds[step];
                if (evt.rawIndex >= startIdx && evt.rawIndex < endIdx) {
                    matchedStep = step;
                    break;
                }
            }
            evt.replayStep = matchedStep;
        }

        const firstBound = bounds[0] ?? null;
        const lastBound = bounds[bounds.length - 1] ?? null;
        const preBoundEvents = this.events.filter(e => typeof e.rawIndex === 'number' && firstBound !== null && e.rawIndex < firstBound);
        if (preBoundEvents.length > 0) {
            console.warn(
                `[HISTORY-DEBUG] _computeReplayLinks: ${preBoundEvents.length} log entries (rawIndex 0..${firstBound - 1}) precede the earliest timeline snapshot (firstBound=${firstBound}, lastBound=${lastBound}, states=${states.length}). Those older frames will not be clickable unless earlier snapshots are loaded.`
            );
        }
    }

    /**
     * Returns true when an event is a root main action that has a valid (preState, postState) pair.
     */
    _isPreviewableRoot(evt) {
        if (!evt || evt.isUpkeep) return false;
        const depth = typeof evt.visualDepth === 'number' ? evt.visualDepth : (evt.depth || 0);
        if (depth !== 0) return false;
        const states = this._getReplayStates();
        return typeof evt.replayStep === 'number' &&
            evt.replayStep >= 1 &&
            Array.isArray(states) &&
            Boolean(states[evt.replayStep - 1]) &&
            Boolean(states[evt.replayStep]);
    }

    /**
     * Selects a root frame to enter Past Board Preview, or untaps the active frame to return to present.
     */
    toggleFramePreview(eventId, forceEnter = false) {
        if (!eventId) return;

        // Untap selected frame -> return to live present while keeping drawer open
        if (!forceEnter && this.selectedEventId === eventId && window.ClientState?.historyPreview) {
            this.exitPreview(false);
            return;
        }

        const evt = this.events.find(e => e.id === eventId);
        if (!evt || !this._isPreviewableRoot(evt)) return;

        const previewData = this._buildPreviewData(evt);
        if (!previewData) return;

        this.selectedEventId = evt.id;
        this._pendingAnchorEventId = evt.id;
        window.ClientState.historyPreview = previewData;

        // On mobile, collapse the full-width drawer so the board & arrows are clearly visible
        if (window.innerWidth < 768 && this.isOpen) {
            this.toggle(false);
        }

        this.renderEvents({ preserveScroll: true });
        if (typeof window.updateUI === 'function') window.updateUI();
    }

    /**
     * Exits Past Board Preview and restores the live board.
     * Optionally closes the drawer at the same time (e.g. when tapping outside the drawer).
     */
    exitPreview(closeDrawer = false) {
        const wasPreviewing = Boolean(window.ClientState?.historyPreview || this.selectedEventId);
        this.selectedEventId = null;
        this._pendingAnchorEventId = null;
        if (window.ClientState) {
            window.ClientState.historyPreview = null;
        }
        this.clearPreviewOverlay();

        if (closeDrawer && this.isOpen) {
            this.toggle(false);
        }

        if (wasPreviewing) {
            this.renderEvents({ preserveScroll: true });
            if (typeof window.updateUI === 'function') window.updateUI();
        }
    }

    /**
     * Steps backward (-1) or forward (+1) through selectable root frames.
     */
    stepPreview(delta) {
        const frames = this.events.filter(e => this._isPreviewableRoot(e));
        if (frames.length === 0) return;

        const currentIdx = frames.findIndex(e => e.id === this.selectedEventId);
        const nextIdx = currentIdx === -1
            ? (delta < 0 ? frames.length - 1 : 0)
            : Math.max(0, Math.min(frames.length - 1, currentIdx + delta));

        const targetEvt = frames[nextIdx];
        if (!targetEvt) return;

        this.toggleFramePreview(targetEvt.id, true);
    }

    /**
     * Locates an entity across lines, attachments, equator, and piles in a given state snapshot.
     * Matches strictly by instanceId first; only falls back to name when no instanceId is provided.
     */
    _findEntityInState(state, instanceId, nameFallback = null, preferredOwnerId = null) {
        const resolved = this._previewBuilder.findEntityInState(
            state,
            instanceId,
            nameFallback,
            preferredOwnerId
        );
        if (resolved) return resolved;
        if (!state) return null;

        const scanAll = (predicate) => {
            const matches = [];
            for (const item of state.equator || []) {
                if (predicate(item)) matches.push({ entity: item, ownerId: item.ownerId || state.activePlayerId, zone: 'equator', isField: false });
                for (const att of item.attachments || []) {
                    if (predicate(att)) matches.push({ entity: att, ownerId: att.ownerId || item.ownerId, zone: 'attachment', host: item, isField: false });
                }
            }
            for (const pId of ['player1', 'player2']) {
                const p = state.players?.[pId];
                if (!p) continue;
                for (const [line, arr] of Object.entries(p.lines || {})) {
                    for (const u of arr || []) {
                        if (predicate(u)) matches.push({ entity: u, ownerId: pId, zone: line, isField: true });
                        for (const att of u.attachments || []) {
                            if (predicate(att)) matches.push({ entity: att, ownerId: pId, zone: 'attachment', host: u, isField: true });
                        }
                    }
                }
                for (const pile of ['hand', 'discard', 'banish', 'deck']) {
                    for (const c of p[pile] || []) {
                        if (predicate(c)) matches.push({ entity: c, ownerId: pId, zone: pile, isField: false });
                    }
                }
            }
            return matches;
        };

        // Pass 1: Strict instanceId match across all zones (never confuses two copies of the same card)
        if (instanceId) {
            const exact = scanAll(ent => ent && ent.instanceId === instanceId);
            if (exact.length > 0) return exact[0];
            return null;
        }

        // Pass 2: Name fallback (only when an older text log entry lacked an instanceId)
        const normName = nameFallback ? String(nameFallback).trim().toLowerCase() : null;
        if (!normName) return null;

        const byName = scanAll(ent => ent && ent.name?.trim().toLowerCase() === normName);
        if (byName.length === 0) return null;
        if (byName.length === 1) return byName[0];

        if (preferredOwnerId) {
            const owned = byName.filter(m => m.ownerId === preferredOwnerId);
            if (owned.length > 0) return owned.find(m => m.isField) || owned[0];
        }
        return byName.find(m => m.isField) || byName[0];
    }

    /**
     * Resolves an event's card reference to a unique instanceId in displayState.
     * Prefers ref.instanceId directly; for legacy name-only entries, disambiguates using
     * known instanceIds in the same replay step and pre/post state diffs (HP, armor, zone).
     */
    _resolveStepEntityId(ref, displayState, preState, postState, knownIds = [], preferredOwnerId = null) {
        const resolved = this._previewBuilder.resolveStepEntityId(
            ref,
            displayState,
            preState,
            postState,
            knownIds,
            preferredOwnerId
        );
        if (resolved) return resolved;
        if (!ref) return null;
        if (ref.instanceId) return ref.instanceId;

        const normName = ref.name ? String(ref.name).trim().toLowerCase() : null;
        if (!normName) return null;

        // 1. Check already-identified entities in this replay step (e.g. attack source/target)
        for (const kid of knownIds) {
            if (!kid) continue;
            const loc = this._findEntityInState(displayState, kid) || this._findEntityInState(postState, kid);
            if (loc?.entity?.name?.trim().toLowerCase() === normName) return kid;
        }

        // 2. Collect all entities with this name in preState and prefer the one that actually changed in postState
        const candidates = [];
        for (const pId of ['player1', 'player2']) {
            const p = preState?.players?.[pId];
            if (!p?.lines) continue;
            for (const [line, arr] of Object.entries(p.lines)) {
                for (const u of arr || []) {
                    if (u?.instanceId && u.name?.trim().toLowerCase() === normName) {
                        candidates.push({ entity: u, ownerId: pId, zone: line });
                    }
                }
            }
        }

        if (candidates.length === 1) return candidates[0].entity.instanceId;
        if (candidates.length > 1) {
            const changed = candidates.filter(c => {
                const after = this._findEntityInState(postState, c.entity.instanceId);
                if (!after) return true;
                return after.zone !== c.zone ||
                    after.entity.health !== c.entity.health ||
                    after.entity.armor !== c.entity.armor ||
                    after.entity.strength !== c.entity.strength;
            });
            if (changed.length === 1) return changed[0].entity.instanceId;
            if (changed.length > 1 && preferredOwnerId) {
                const ownedChanged = changed.find(c => c.ownerId === preferredOwnerId);
                if (ownedChanged) return ownedChanged.entity.instanceId;
            }
            if (changed.length > 0) return changed[0].entity.instanceId;
        }

        const fallback = this._findEntityInState(displayState, null, ref.name, preferredOwnerId);
        return fallback?.entity?.instanceId || null;
    }

    /**
     * Collects all field entities in a snapshot keyed by instanceId.
     */
    _collectFieldEntities(state) {
        const resolved = this._previewBuilder.collectFieldEntities(state);
        if (resolved.size > 0) return resolved;
        const map = new Map();
        if (!state) return map;
        for (const pId of ['player1', 'player2']) {
            const p = state.players?.[pId];
            if (!p?.lines) continue;
            for (const [line, arr] of Object.entries(p.lines)) {
                for (const u of arr || []) {
                    if (u?.instanceId) map.set(u.instanceId, { entity: u, ownerId: pId, zone: line });
                    for (const att of u?.attachments || []) {
                        if (att?.instanceId) map.set(att.instanceId, { entity: att, ownerId: pId, zone: 'attachment' });
                    }
                }
            }
        }
        for (const item of state.equator || []) {
            if (item?.instanceId) map.set(item.instanceId, { entity: item, ownerId: item.ownerId || state.activePlayerId, zone: 'equator' });
        }
        return map;
    }

    /**
     * Builds the staged pre-state board, spotlight set, multi-layer arrows, and floating delta pills
     * for a selected root action frame.
     */
    _buildPreviewData(rootEvt) {
        const built = this._previewBuilder.build(rootEvt, this.events);
        if (built) return built;
        const states = this._getReplayStates();
        const step = rootEvt.replayStep;
        const resolveState = (idx) => (typeof window.resolveTimelineState === 'function'
            ? window.resolveTimelineState(states, idx)
            : states?.[idx]);
        const preState = resolveState(step - 1);
        const postState = resolveState(step);
        if (!preState || !postState) return null;

        const displayState = JSON.parse(JSON.stringify(preState));
        const liveState = window.ClientState?.gameState;
        if (liveState?.abilityCatalog) Object.defineProperty(displayState, 'abilityCatalog', { value: liveState.abilityCatalog, enumerable: false, configurable: true });
        if (liveState?.catalog) Object.defineProperty(displayState, 'catalog', { value: liveState.catalog, enumerable: false, configurable: true });
        if (liveState?.tribeCatalog) Object.defineProperty(displayState, 'tribeCatalog', { value: liveState.tribeCatalog, enumerable: false, configurable: true });

        const stepEvents = this.events.filter(e => e.replayStep === step);
        const ownerId = rootEvt.actor === 'PLAYER1' ? 'player1' : (rootEvt.actor === 'PLAYER2' ? 'player2' : preState.activePlayerId);

        const spotlight = new Map(); // instanceId -> 'source' | 'target' | 'danger'
        const spotlightZones = new Set(); // `${ownerId}:${zone}`
        const arrows = [];
        const deltas = new Map(); // instanceId -> Array<{ text, tone }>

        const addDelta = (id, text, tone = 'neutral') => {
            if (!id || !text) return;
            if (!deltas.has(id)) deltas.set(id, []);
            const list = deltas.get(id);
            if (!list.some(d => d.text === text)) list.push({ text, tone });
        };

        // 1. Resolve or stage the primary source card
        let sourceId = rootEvt.sourceCard?.instanceId || null;
        const sourceName = rootEvt.sourceCard?.name || null;
        const sourcePre = this._findEntityInState(displayState, sourceId, sourceId ? null : sourceName, ownerId);
        const sourcePost = this._findEntityInState(postState, sourceId || sourcePre?.entity?.instanceId, (sourceId || sourcePre?.entity?.instanceId) ? null : sourceName, ownerId);

        if (!sourceId) {
            sourceId = sourcePre?.entity?.instanceId || sourcePost?.entity?.instanceId || null;
        }

        if (rootEvt.type === 'PLAY_CARD' && (sourcePre || sourcePost)) {
            const cardObj = JSON.parse(JSON.stringify(sourcePost?.entity || sourcePre?.entity));
            const cardOwner = sourcePost?.ownerId || sourcePre?.ownerId || ownerId;
            sourceId = cardObj.instanceId || sourceId;

            // Remove from pre-state hand so it doesn't appear twice
            const handArr = displayState.players?.[cardOwner]?.hand;
            if (Array.isArray(handArr)) {
                const hIdx = handArr.findIndex(c => c.instanceId === sourceId);
                if (hIdx !== -1) handArr.splice(hIdx, 1);
            }

            if (cardObj.type === 'spell' || (sourcePost && !sourcePost.isField && sourcePost.zone !== 'equator')) {
                // Stage the spell in the Equator so it's visible on screen in full color
                if (!displayState.equator) displayState.equator = [];
                if (!displayState.equator.some(i => i.instanceId === sourceId)) {
                    displayState.equator.push(cardObj);
                }
                const destZone = sourcePost?.zone || 'discard';
                if (['discard', 'banish', 'hand'].includes(destZone)) {
                    const destLabel = destZone === 'hand' ? 'Returned to Hand' : (destZone === 'banish' ? 'Banished' : 'To Discard');
                    arrows.push({
                        fromType: 'card',
                        fromId: sourceId,
                        toType: 'zone',
                        toOwner: cardOwner,
                        toZone: destZone,
                        color: 'cyan',
                        dashed: true,
                        label: destLabel
                    });
                    spotlightZones.add(`${cardOwner}:${destZone}`);
                }
            } else if (sourcePost?.isField || sourcePost?.zone === 'equator') {
                // Stage played unit/item onto its destination line so ETB triggers have a board anchor
                if (sourcePost.zone === 'equator') {
                    if (!displayState.equator) displayState.equator = [];
                    if (!displayState.equator.some(i => i.instanceId === sourceId)) displayState.equator.push(cardObj);
                } else if (displayState.players?.[cardOwner]?.lines?.[sourcePost.zone]) {
                    const lineArr = displayState.players[cardOwner].lines[sourcePost.zone];
                    if (!lineArr.some(u => u.instanceId === sourceId)) lineArr.push(cardObj);
                }
                addDelta(sourceId, 'Played', 'buff');
            }
        } else if (rootEvt.type === 'HARVEST' && (sourcePre || sourcePost)) {
            const cardObj = JSON.parse(JSON.stringify(sourcePre?.entity || sourcePost?.entity));
            const cardOwner = sourcePre?.ownerId || sourcePost?.ownerId || ownerId;
            sourceId = cardObj.instanceId || sourceId;
            const handArr = displayState.players?.[cardOwner]?.hand;
            if (Array.isArray(handArr)) {
                const hIdx = handArr.findIndex(c => c.instanceId === sourceId);
                if (hIdx !== -1) handArr.splice(hIdx, 1);
            }
            if (!displayState.equator) displayState.equator = [];
            if (!displayState.equator.some(i => i.instanceId === sourceId)) displayState.equator.push(cardObj);
            if (rootEvt.badge) addDelta(sourceId, rootEvt.badge, 'buff');
            arrows.push({
                fromType: 'card',
                fromId: sourceId,
                toType: 'zone',
                toOwner: cardOwner,
                toZone: 'discard',
                color: 'amber',
                dashed: true,
                label: 'Harvested'
            });
            spotlightZones.add(`${cardOwner}:discard`);
        }

        if (sourceId) spotlight.set(sourceId, 'source');

        // 2. Collect effect targets & floating delta badges from all events in this step
        const knownStepIds = [
            sourceId,
            rootEvt.targetCard?.instanceId,
            ...stepEvents.map(se => se.sourceCard?.instanceId),
            ...stepEvents.map(se => se.targetCard?.instanceId)
        ].filter(Boolean);

        const effectTargets = new Set();
        const trashedIds = new Set();
        for (const se of stepEvents) {
            const tRef = se.targetCard;
            const preferredTargetOwner = se.subjectActor === 'PLAYER1' ? 'player1' : (se.subjectActor === 'PLAYER2' ? 'player2' : null);
            const tId = this._resolveStepEntityId(tRef, displayState, preState, postState, knownStepIds, preferredTargetOwner);
            if (tId) {
                if (!knownStepIds.includes(tId)) knownStepIds.push(tId);
                if (tId !== sourceId) {
                    effectTargets.add(tId);
                    if (!spotlight.has(tId)) spotlight.set(tId, 'target');
                }
                if (se.type === 'TRASH') {
                    trashedIds.add(tId);
                } else if (se.type === 'GRANT_ABILITY' && se.abilityName) {
                    addDelta(tId, `+${se.abilityName}`, 'buff');
                } else if (se.type === 'REMOVE_ABILITY' && se.abilityName) {
                    addDelta(tId, `-${se.abilityName}`, 'danger');
                } else if (se.badge && ['DAMAGE', 'HEAL', 'STATUS', 'ABILITY', 'MODIFY_STAT', 'SET_STAT', 'UPDATE_ABILITY_LEVEL'].includes(se.type)) {
                    addDelta(tId, se.badge, se.badgeTone || 'neutral');
                }
            }
        }

        const effectColor = rootEvt.type === 'ATTACK' ? 'rose' : (['PLAY_CARD', 'ABILITY'].includes(rootEvt.type) ? 'fuchsia' : 'amber');
        if (sourceId) {
            for (const targetId of effectTargets) {
                arrows.push({
                    fromType: 'card',
                    fromId: sourceId,
                    toType: 'card',
                    toId: targetId,
                    color: effectColor,
                    dashed: false
                });
            }
        }

        // 3. Diff preState vs postState field units -> draw death / zone-exit arrows to Discard/Banish/Hand
        const preField = this._collectFieldEntities(preState);
        const postField = this._collectFieldEntities(postState);

        for (const [entId, info] of preField.entries()) {
            if (postField.has(entId)) continue;
            const afterLoc = this._findEntityInState(postState, entId);
            const destZone = afterLoc?.zone || 'discard';
            const destOwner = afterLoc?.ownerId || info.ownerId;

            if (destZone === 'discard' || destZone === 'banish') {
                const exitLabel = trashedIds.has(entId)
                    ? '🗑️ Trashed'
                    : (destZone === 'banish' ? 'Banished' : '💀 Destroyed');
                spotlight.set(entId, 'danger');
                addDelta(entId, exitLabel, 'danger');
                arrows.push({
                    fromType: 'card',
                    fromId: entId,
                    toType: 'zone',
                    toOwner: destOwner,
                    toZone: destZone,
                    color: 'rose',
                    dashed: true,
                    label: destZone === 'banish' ? 'To Banish' : 'To Discard'
                });
                spotlightZones.add(`${destOwner}:${destZone}`);
            } else if (destZone === 'hand') {
                if (!spotlight.has(entId)) spotlight.set(entId, 'target');
                addDelta(entId, '↩ To Hand', 'zone');
                arrows.push({
                    fromType: 'card',
                    fromId: entId,
                    toType: 'zone',
                    toOwner: destOwner,
                    toZone: 'hand',
                    color: 'cyan',
                    dashed: true,
                    label: '↩ To Hand'
                });
            }
        }

        const labelParts = [
            rootEvt.sourceCard?.name,
            rootEvt.summary,
            rootEvt.abilityName,
            rootEvt.targetCard?.name
        ].filter(Boolean);

        return {
            eventId: rootEvt.id,
            replayStep: step,
            turn: rootEvt.turn,
            actorName: rootEvt.actorName,
            label: labelParts.join(' '),
            displayState,
            spotlight,
            spotlightZones,
            arrows,
            deltas
        };
    }

    /**
     * Resolves a DOM bounding box for either a card instanceId or a player zone (discard/banish/hand/deck).
     */
    _resolveAnchorRect(type, idOrOwner, zone = null) {
        if (type === 'card' && idOrOwner) {
            const el = document.querySelector(`game-card[data-instance-id="${CSS.escape(idOrOwner)}"]`);
            const target = el?.firstElementChild || el;
            if (target) {
                const r = target.getBoundingClientRect();
                if (r.width > 0 && r.height > 0) return r;
            }
            return null;
        }

        if (type === 'zone') {
            const localRole = window.ClientState?.localPlayerRole || 'player1';
            const prefix = idOrOwner === localRole ? 'player' : 'opp';
            const candidates = [];

            if (zone === 'hand') {
                candidates.push(prefix === 'player' ? '#player-hand-container' : '#opp-hand-count');
                candidates.push(prefix === 'player' ? '#player-board' : '#opponent-board');
            } else {
                const zoneKey = zone === 'banish' ? 'discard' : zone;
                candidates.push(`#${prefix}-${zoneKey}-container`);
                candidates.push(`#${prefix}-${zoneKey}-badge`);
            }

            for (const sel of candidates) {
                const el = document.querySelector(sel);
                if (!el) continue;
                const r = el.getBoundingClientRect();
                if (r.width > 0 && r.height > 0) return r;
            }
        }
        return null;
    }

    /**
     * Clears spotlight classes, SVG arrows, and floating delta pills.
     */
    clearPreviewOverlay() {
        document.querySelectorAll('.history-spotlight, .history-spotlight--source, .history-spotlight--target, .history-spotlight--danger, .history-spotlight--zone')
            .forEach(el => el.classList.remove('history-spotlight', 'history-spotlight--source', 'history-spotlight--target', 'history-spotlight--danger', 'history-spotlight--zone'));

        const svgOverlay = document.getElementById('history-arrow-overlay');
        const arrowGroup = document.getElementById('history-arrow-group');
        const deltaOverlay = document.getElementById('history-delta-overlay');
        if (arrowGroup) arrowGroup.innerHTML = '';
        if (svgOverlay) svgOverlay.classList.add('hidden');
        if (deltaOverlay) {
            deltaOverlay.innerHTML = '';
            deltaOverlay.classList.add('hidden');
        }
    }

    /**
     * Applies full-saturation spotlight classes and renders curved SVG arrows + floating delta pills.
     */
    renderPreviewOverlay() {
        const preview = window.ClientState?.historyPreview;
        this.clearPreviewOverlay();
        if (!preview) return;

        // 1. Spotlight involved cards
        for (const [id, role] of preview.spotlight.entries()) {
            document.querySelectorAll(`game-card[data-instance-id="${CSS.escape(id)}"]`).forEach(el => {
                el.classList.add('history-spotlight', `history-spotlight--${role}`);
            });
        }

        // 2. Spotlight destination zones
        const localRole = window.ClientState?.localPlayerRole || 'player1';
        for (const zoneKey of preview.spotlightZones) {
            const [owner, zone] = zoneKey.split(':');
            const prefix = owner === localRole ? 'player' : 'opp';
            const mapped = zone === 'banish' ? 'discard' : zone;
            [`#${prefix}-${mapped}-container`, `#${prefix}-${mapped}-badge`].forEach(sel => {
                const el = document.querySelector(sel);
                if (el) el.classList.add('history-spotlight', 'history-spotlight--zone');
            });
        }

        // 3. Draw curved SVG arrows
        const svgOverlay = document.getElementById('history-arrow-overlay');
        const arrowGroup = document.getElementById('history-arrow-group');
        const colorHex = {
            amber: '#fbbf24',
            rose: '#f43f5e',
            cyan: '#22d3ee',
            emerald: '#34d399',
            fuchsia: '#e879f9'
        };

        if (svgOverlay && arrowGroup && preview.arrows.length > 0) {
            let pathsHtml = '';
            const arrowLabels = [];
            preview.arrows.forEach((arrow, idx) => {
                const fromRect = this._resolveAnchorRect(arrow.fromType, arrow.fromId);
                const toRect = arrow.toType === 'card'
                    ? this._resolveAnchorRect('card', arrow.toId)
                    : this._resolveAnchorRect('zone', arrow.toOwner, arrow.toZone);

                if (!fromRect || !toRect) return;

                const x1 = fromRect.left + fromRect.width / 2;
                const y1 = fromRect.top + fromRect.height / 2;
                const x2 = toRect.left + toRect.width / 2;
                const y2 = toRect.top + toRect.height / 2;

                const dx = x2 - x1;
                const dy = y2 - y1;
                const dist = Math.hypot(dx, dy) || 1;
                const trimStart = Math.min(24, dist * 0.18);
                const trimEnd = Math.min(28, dist * 0.22);
                const sx = x1 + (dx / dist) * trimStart;
                const sy = y1 + (dy / dist) * trimStart;
                const ex = x2 - (dx / dist) * trimEnd;
                const ey = y2 - (dy / dist) * trimEnd;

                // Perpendicular curve offset so multiple arrows separate cleanly
                const curveDir = idx % 2 === 0 ? 1 : -1;
                const curveMag = Math.min(60, Math.max(22, dist * 0.16)) * curveDir;
                const mx = (sx + ex) / 2 - (dy / dist) * curveMag;
                const my = (sy + ey) / 2 + (dx / dist) * curveMag;

                const stroke = colorHex[arrow.color] || colorHex.amber;
                const dashAttr = arrow.dashed ? 'stroke-dasharray="7,5"' : '';
                const markerId = `history-arrow-${arrow.color || 'amber'}`;

                pathsHtml += `
                  <path
                    d="M ${sx.toFixed(1)},${sy.toFixed(1)} Q ${mx.toFixed(1)},${my.toFixed(1)} ${ex.toFixed(1)},${ey.toFixed(1)}"
                    fill="none"
                    stroke="${stroke}"
                    stroke-width="3.5"
                    stroke-linecap="round"
                    ${dashAttr}
                    marker-end="url(#${markerId})"
                    filter="url(#history-arrow-glow)"
                    opacity="0.95"
                  />
                `;

                if (arrow.label) {
                    const bx = 0.25 * sx + 0.5 * mx + 0.25 * ex;
                    const by = 0.25 * sy + 0.5 * my + 0.25 * ey;
                    const tone = arrow.color === 'rose' ? 'danger' : (arrow.color === 'cyan' ? 'zone' : 'neutral');
                    arrowLabels.push({ x: bx, y: by, text: arrow.label, tone });
                }
            });

            if (pathsHtml) {
                arrowGroup.innerHTML = pathsHtml;
                svgOverlay.classList.remove('hidden');
            }

            // 4. Render floating delta pills above involved cards & midpoint labels on dashed arrows
            const deltaOverlay = document.getElementById('history-delta-overlay');
            if (deltaOverlay && (preview.deltas.size > 0 || arrowLabels.length > 0)) {
                let pillsHtml = '';
                for (const [id, list] of preview.deltas.entries()) {
                    const rect = this._resolveAnchorRect('card', id);
                    if (!rect) continue;
                    const cx = rect.left + rect.width / 2;
                    list.forEach((pill, i) => {
                        const cy = Math.max(18, rect.top - 8 - (i * 20));
                        const tone = pill.tone || 'neutral';
                        pillsHtml += `<div class="history-delta-pill history-delta-pill--${this._escape(tone)}" style="left:${cx.toFixed(1)}px;top:${cy.toFixed(1)}px;">${this._escape(pill.text)}</div>`;
                    });
                }
                arrowLabels.forEach((lbl) => {
                    pillsHtml += `<div class="history-delta-pill history-delta-pill--${this._escape(lbl.tone)}" style="left:${lbl.x.toFixed(1)}px;top:${lbl.y.toFixed(1)}px;">${this._escape(lbl.text)}</div>`;
                });
                if (pillsHtml) {
                    deltaOverlay.innerHTML = pillsHtml;
                    deltaOverlay.classList.remove('hidden');
                }
            }
            return;
        }

        // 4. Render floating delta pills when there are no arrows
        const deltaOverlay = document.getElementById('history-delta-overlay');
        if (deltaOverlay && preview.deltas.size > 0) {
            let pillsHtml = '';
            for (const [id, list] of preview.deltas.entries()) {
                const rect = this._resolveAnchorRect('card', id);
                if (!rect) continue;
                const cx = rect.left + rect.width / 2;
                list.forEach((pill, i) => {
                    const cy = Math.max(18, rect.top - 8 - (i * 20));
                    const tone = pill.tone || 'neutral';
                    pillsHtml += `<div class="history-delta-pill history-delta-pill--${this._escape(tone)}" style="left:${cx.toFixed(1)}px;top:${cy.toFixed(1)}px;">${this._escape(pill.text)}</div>`;
                });
            }
            if (pillsHtml) {
                deltaOverlay.innerHTML = pillsHtml;
                deltaOverlay.classList.remove('hidden');
            }
        }
    }

    /**
     * Humanizes raw engine tokens like `tribe_elemental` -> `Elemental`.
     */
    _humanizeText(text) {
        if (!text) return '';
        return text.replace(/\btribe_([a-z0-9_]+)\b/gi, (_, slug) => {
            const customTribes = window.ClientState?.customTribesList || window.ClientState?.customTribes || [];
            const found = customTribes.find(t => t.id === `tribe_${slug}` || t.id === slug);
            if (found?.name) return found.name;
            return slug
                .split('_')
                .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
                .join(' ');
        });
    }

    /**
     * Infers PLAYER1 / PLAYER2 from entity/instance ID prefixes (`p1_` / `p2_`) or player name.
     */
    _inferActor(idStr, playerName) {
        if (idStr) {
            if (idStr.startsWith('p1_')) return 'PLAYER1';
            if (idStr.startsWith('p2_')) return 'PLAYER2';
        }
        if (playerName) {
            if (/^ai\b|opponent/i.test(playerName)) return 'PLAYER2';
            if (this._p1Name && playerName.toLowerCase() === this._p1Name.toLowerCase()) return 'PLAYER1';
            if (!this._p1Name) {
                this._p1Name = playerName;
                return 'PLAYER1';
            }
        }
        return this._currentActor || 'SYSTEM';
    }

    /**
     * Infers which player owns a specific entity (by card object or name) using
     * live game state so end-of-turn return/cleanse bubbles can be colored by the
     * affected unit's owner without breaking turn grouping.
     */
    _inferEntityOwnerActor(cardOrName) {
        if (!cardOrName) return null;

        const state =
            window.ClientState?.matchState ||
            window.ClientState?.gameState ||
            window.ClientState?.state ||
            window.matchState ||
            window.gameState;

        if (typeof cardOrName === 'object') {
            if (cardOrName.ownerId === 'player1' || cardOrName.instanceId?.startsWith('p1_')) return 'PLAYER1';
            if (cardOrName.ownerId === 'player2' || cardOrName.instanceId?.startsWith('p2_')) return 'PLAYER2';
            if (cardOrName.instanceId && state) {
                const loc = this._findEntityInState(state, cardOrName.instanceId);
                if (loc?.ownerId === 'player1') return 'PLAYER1';
                if (loc?.ownerId === 'player2') return 'PLAYER2';
            }
        }

        const name = (typeof cardOrName === 'string' ? cardOrName : cardOrName.name || '').trim().toLowerCase();
        if (!name || !state?.players) return null;

        const hasInField = (player) => {
            if (!player?.lines) return false;
            return Object.values(player.lines).some(arr =>
                Array.isArray(arr) && arr.some(u =>
                    u?.name?.toLowerCase() === name ||
                    u?.attachments?.some(att => att?.name?.toLowerCase() === name)
                )
            );
        };

        const hasAnywhere = (player) => {
            if (hasInField(player)) return true;
            return ['hand', 'discard', 'banish', 'deck'].some(zone =>
                Array.isArray(player?.[zone]) && player[zone].some(c => c?.name?.toLowerCase() === name)
            );
        };

        const p1Field = hasInField(state.players.player1);
        const p2Field = hasInField(state.players.player2);
        if (p1Field && !p2Field) return 'PLAYER1';
        if (p2Field && !p1Field) return 'PLAYER2';

        const p1Any = hasAnywhere(state.players.player1);
        const p2Any = hasAnywhere(state.players.player2);
        if (p1Any && !p2Any) return 'PLAYER1';
        if (p2Any && !p1Any) return 'PLAYER2';

        return null;
    }

    /**
     * Parses a raw Henchies 2 log line into a structured event object.
     */
    _parseRawLine(rawLine, meta = {}) {
        let line = rawLine.trim();
        const isSubEvent = line.startsWith('↳');
        if (isSubEvent) line = line.replace(/^↳\s*/, '');

        // 1. Extract & strip engine telemetry brackets: [entityId=... abilityId=... event=...] or [instanceId=...]
        const telemetry = {};
        line = line.replace(/\[([^\]]+)\]/g, (_, inside) => {
            inside.split(/\s+/).forEach(pair => {
                const [k, v] = pair.split('=');
                if (k && v) telemetry[k.trim()] = v.trim();
            });
            return '';
        }).trim();

        // Strip leading emojis for clean regex matching
        const clean = this._humanizeText(line.replace(/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\uFE0F\s]+/gu, '').trim());
        const idRef = telemetry.instanceId || telemetry.entityId || null;

        // Ignore legacy undo marker lines from older saved matches
        if (/^Previous Action Undone\.?$/i.test(clean)) {
            return null;
        }

        // 2. Turn Start: "Turn 1 begins for NSEnigma. Drew 2 cards."
        const turnMatch = clean.match(/^Turn\s+(\d+)\s+begins\s+for\s+(.+?)\.(?:\s+Drew\s+(\d+)\s+cards?\.)?$/i);
        if (turnMatch) {
            const turnNum = parseInt(turnMatch[1], 10);
            const actorName = turnMatch[2].trim();
            const drawn = turnMatch[3];
            const actor = this._inferActor(null, actorName);
            this._currentTurn = turnNum;
            this._currentActor = actor;
            this._currentActorName = actorName;
            this._inTurnStartPhase = false;

            // Retroactively attach all pre-turn TURN_STARTING triggers and their child effects
            // (e.g. Waste Not -> Summoned Pet Rock) to this newly started turn.
            for (let i = this.events.length - 1; i >= 0; i--) {
                const prev = this.events[i];
                if (prev._pendingTurnAssignment || (prev.isUpkeep && prev.turn < turnNum && prev.actor === actor)) {
                    prev.turn = turnNum;
                    prev.actor = actor;
                    prev.actorName = actorName;
                    prev._pendingTurnAssignment = false;
                } else {
                    break;
                }
            }

            return {
                turn: turnNum,
                actor,
                actorName,
                type: 'DRAW',
                summary: drawn ? `started turn (drew ${drawn})` : 'started turn',
                isUpkeep: true
            };
        }

        // 3. Match Setup / Boilerplate
        if (/^Match initialized|^AI Opponent joined|deployed (their )?Avatar/i.test(clean)) {
            const p1Match = clean.match(/^(.+?)\s+deployed their Avatar/i);
            if (p1Match) this._p1Name = p1Match[1].trim();
            return {
                turn: 0,
                actor: 'SYSTEM',
                actorName: 'Match Setup',
                type: 'SYSTEM',
                summary: clean.replace(/in room\s+\S+\.?/i, '').trim(),
                isUpkeep: true
            };
        }

        // 4. End Turn & Line Returns (Upkeep)
        const returnMatch = clean.match(/^'(.+?)'\s+returned to\s+(.+?)\s+line\.?$/i);
        if (returnMatch) {
            return {
                turn: this._currentTurn,
                actor: this._currentActor,
                subjectActor: this._inferEntityOwnerActor(returnMatch[1]),
                actorName: this._currentActorName,
                type: 'UPKEEP',
                sourceCard: { name: returnMatch[1] },
                summary: `returned to ${returnMatch[2]}`,
                isUpkeep: true
            };
        }
        if (/ended their turn\.?$/i.test(clean)) {
            return {
                turn: this._currentTurn,
                actor: this._currentActor,
                actorName: this._currentActorName,
                type: 'UPKEEP',
                summary: 'Ended turn',
                isUpkeep: true
            };
        }

        // 5. Harvest: "NSEnigma harvested 'Pyrotech' for +1 Max Carnie & +1 Max Elemental!"
        const harvestMatch = clean.match(/^(.+?)\s+harvested\s+'(.+?)'\s+for\s+(.+?)!?$/i);
        if (harvestMatch) {
            const actorName = harvestMatch[1].trim();
            const cardName = harvestMatch[2].trim();
            const gains = harvestMatch[3].replace(/\bMax\s+/gi, '').trim();
            return {
                turn: this._currentTurn,
                actor: this._inferActor(null, actorName),
                actorName,
                type: 'HARVEST',
                sourceCard: { name: cardName },
                summary: 'harvested',
                badge: gains,
                badgeTone: 'buff'
            };
        }

        // 6. Skipped Sacrifice
        const skipMatch = clean.match(/^(.+?)\s+skipped the Sacrifice Phase\.?$/i);
        if (skipMatch) {
            const actorName = skipMatch[1].trim();
            return {
                turn: this._currentTurn,
                actor: this._inferActor(null, actorName),
                actorName,
                type: 'SACRIFICE',
                summary: 'Skipped Harvest Phase',
                isUpkeep: true
            };
        }

        // 7. Played Card: "Played Scorch."
        const playMatch = clean.match(/^Played\s+(.+?)\.?$/i);
        if (playMatch) {
            const cardName = playMatch[1].trim();
            const actor = this._inferActor(idRef, null);
            return {
                turn: this._currentTurn,
                actor,
                actorName: actor === 'PLAYER1' ? (this._p1Name || 'Player 1') : 'AI Opponent',
                type: 'PLAY_CARD',
                sourceCard: idRef ? { instanceId: idRef, name: cardName } : { name: cardName },
                summary: 'played',
                isSubEvent,
                _pendingTurnAssignment: this._inTurnStartPhase,
                _fromTurnStart: this._inTurnStartPhase
            };
        }

        // 8. Activated Ability: "Magmar, Duke of Fire activated 'Power Up'"
        const abilityMatch = clean.match(/^(.+?)\s+activated\s+'(.+?)'$/i);
        if (abilityMatch) {
            const cardName = abilityMatch[1].trim();
            const abilityName = abilityMatch[2].trim();
            const actor = this._inferActor(idRef, null);
            const evtType = telemetry.event || '';
            const isTurnStarting = evtType === 'TURN_STARTING';
            const isAutoUpkeep = isTurnStarting || evtType === 'GAME_STARTING';
            const actorName = actor === 'PLAYER1' ? (this._p1Name || 'Player 1') : 'AI Opponent';

            // TURN_STARTING fires before "Turn X begins", so switch the active actor context
            // immediately so any child effects (summons, token triggers) inherit the incoming player.
            if (isTurnStarting && actor !== 'SYSTEM') {
                this._inTurnStartPhase = true;
                this._currentActor = actor;
                this._currentActorName = actorName;
            }

            return {
                turn: this._currentTurn,
                actor,
                actorName,
                type: 'ABILITY',
                sourceCard: idRef ? { instanceId: idRef, name: cardName } : { name: cardName },
                abilityName,
                summary: evtType === 'MANUAL' ? 'used' : 'triggered',
                isSubEvent: isSubEvent && !isAutoUpkeep,
                isUpkeep: isAutoUpkeep,
                _pendingTurnAssignment: this._inTurnStartPhase,
                _fromTurnStart: this._inTurnStartPhase,
                _isTurnStartTrigger: isTurnStarting
            };
        }

        // 8b. Summoned Unit: "Summoned Pet Rock ." (excludes batch summary lines like "Summoned 1 Pet Rock(s)!")
        const summonMatch = clean.match(/^Summoned\s+(?!\d+\s)(.+?)\s*\.?$/i);
        if (summonMatch) {
            const cardName = summonMatch[1].trim();
            return {
                turn: this._currentTurn,
                actor: this._currentActor,
                actorName: this._currentActorName,
                type: 'PLAY_CARD',
                sourceCard: idRef ? { instanceId: idRef, name: cardName } : { name: cardName },
                summary: 'summoned',
                isSubEvent,
                _pendingTurnAssignment: this._inTurnStartPhase,
                _fromTurnStart: this._inTurnStartPhase
            };
        }

        // 9. Attack: "Spark attacks Blaze!"
        const attackMatch = clean.match(/^(.+?)\s+attacks\s+(.+?)!?$/i);
        if (attackMatch) {
            return {
                turn: this._currentTurn,
                actor: this._currentActor,
                actorName: this._currentActorName,
                type: 'ATTACK',
                sourceCard: { name: attackMatch[1].trim() },
                summary: 'attacked',
                targetCard: { name: attackMatch[2].trim() },
                isSubEvent,
                _pendingTurnAssignment: this._inTurnStartPhase,
                _fromTurnStart: this._inTurnStartPhase
            };
        }

        // 10. Damage: "Target Dummy took 2 damage."
        const dmgMatch = clean.match(/^(.+?)\s+took\s+(\d+)\s+damage\.?$/i);
        if (dmgMatch) {
            const dmgVal = parseInt(dmgMatch[2], 10);
            return {
                turn: this._currentTurn,
                actor: this._currentActor,
                actorName: this._currentActorName,
                type: 'DAMAGE',
                targetCard: { name: dmgMatch[1].trim() },
                summary: 'took damage',
                badge: dmgVal === 0 ? '0 DMG' : `-${dmgVal} HP`,
                badgeTone: dmgVal === 0 ? 'neutral' : 'danger',
                isSubEvent,
                _pendingTurnAssignment: this._inTurnStartPhase,
                _fromTurnStart: this._inTurnStartPhase
            };
        }

        // 10b. Armor Absorption: "Pet Rock's Armor absorbed 1 combat damage! (0 remaining)"
        const armorMatch = clean.match(/^(.+?)'s\s+Armor\s+absorbed\s+(\d+)\s+.*?\((\d+)\s+remaining\)/i);
        if (armorMatch) {
            return {
                turn: this._currentTurn,
                actor: this._currentActor,
                actorName: this._currentActorName,
                type: 'STATUS',
                targetCard: { name: armorMatch[1].trim() },
                summary: `armor absorbed (${armorMatch[3]} left)`,
                badge: `-${armorMatch[2]} Armor`,
                badgeTone: 'neutral',
                isSubEvent: true,
                _pendingTurnAssignment: this._inTurnStartPhase,
                _fromTurnStart: this._inTurnStartPhase
            };
        }

        // 10c. Heal / Overheal: "Pet Rock healed 2 HP." / "Pet Rock overhealed 2 HP (+1 Max)."
        const healMatch = clean.match(/^(.+?)\s+(?:was\s+)?(overhealed|healed)(?:\s+for)?\s+(\d+)(?:\s*(?:HP|health))?(?:\s*\(\+?(\d+)\s*Max(?:\s*HP)?\))?\.?$/i);
        if (healMatch) {
            const isOverheal = healMatch[2].toLowerCase() === 'overhealed';
            const amt = parseInt(healMatch[3], 10);
            const maxAmt = healMatch[4] ? parseInt(healMatch[4], 10) : 0;
            const badge = maxAmt > 0 ? `+${amt} HP (+${maxAmt} Max)` : `+${amt} HP`;
            return {
                turn: this._currentTurn,
                actor: this._currentActor,
                actorName: this._currentActorName,
                type: 'HEAL',
                targetCard: { name: healMatch[1].trim() },
                summary: isOverheal ? 'overhealed' : 'healed',
                badge,
                badgeTone: 'buff',
                isSubEvent,
                _pendingTurnAssignment: this._inTurnStartPhase,
                _fromTurnStart: this._inTurnStartPhase
            };
        }

        // 11. Recover: "Recovered 'Pet Rock' from discard to hand."
        const recoverMatch = clean.match(/^Recovered\s+'(.+?)'\s+from\s+(.+?)\.?$/i);
        if (recoverMatch) {
            return {
                turn: this._currentTurn,
                actor: this._currentActor,
                actorName: this._currentActorName,
                type: 'RECOVER',
                sourceCard: { name: recoverMatch[1].trim() },
                summary: `recovered from ${recoverMatch[2].trim()}`,
                badge: 'To Hand',
                badgeTone: 'buff',
                isSubEvent,
                _pendingTurnAssignment: this._inTurnStartPhase,
                _fromTurnStart: this._inTurnStartPhase
            };
        }

        // 12. Destination Redirect: "Destination changed to hand."
        const destMatch = clean.match(/^Destination changed to\s+(.+?)\.?$/i);
        if (destMatch) {
            return {
                turn: this._currentTurn,
                actor: this._currentActor,
                actorName: this._currentActorName,
                type: 'ABILITY',
                summary: `returned to ${destMatch[1].trim()}`,
                isSubEvent: true,
                _pendingTurnAssignment: this._inTurnStartPhase,
                _fromTurnStart: this._inTurnStartPhase
            };
        }

        // 13. Draw: "NSEnigma drew a card."
        const drawMatch = clean.match(/^(.+?)\s+drew\s+(a|\d+)\s+cards?\.?$/i);
        if (drawMatch) {
            const actorName = drawMatch[1].trim();
            const count = drawMatch[2] === 'a' ? 1 : drawMatch[2];
            return {
                turn: this._currentTurn,
                actor: this._inferActor(null, actorName),
                actorName,
                type: 'DRAW',
                summary: `drew ${count} card${count == 1 ? '' : 's'}`,
                isSubEvent,
                isUpkeep: this._currentTurn === 0 || this._inTurnStartPhase,
                _pendingTurnAssignment: this._inTurnStartPhase,
                _fromTurnStart: this._inTurnStartPhase
            };
        }

        // Fallback for any unrecognized line
        return {
            turn: meta.turn ?? this._currentTurn,
            actor: meta.actor || this._currentActor,
            actorName: meta.actorName || this._currentActorName,
            type: meta.type || 'SYSTEM',
            summary: clean,
            isSubEvent,
            _pendingTurnAssignment: this._inTurnStartPhase,
            _fromTurnStart: this._inTurnStartPhase
        };
    }

    _registerCard(card) {
        if (!card || typeof card !== 'object') return;
        const key = card.instanceId || card.id || card.cardId || card.name;
        if (key) this.cardLookupMap.set(String(key), card);
    }

    /**
     * Retrieves a shared global list using the same state priority as game_card.js.
     */
    _getGlobalList(...properties) {
        return this._cardCatalog.getGlobalList(...properties);
    }

    /**
     * Resolves a canonical card definition from the catalog (matching by id, cardId, or name),
     * falling back to the live card cache or stored snapshot if not found in the catalog.
     */
    _resolveCatalogCard(key) {
        return this._cardCatalog.resolve(key);
    }

    /**
     * Resolves a clicked/right-clicked card chip from the catalog and opens it in focus view
     * using the same window.inspectCard() pipeline as right-clicking a <game-card>.
     */
    _inspectCardByKey(key) {
        try {
            this._cardCatalog.inspect(key, this._customInspectHandler);
        } catch (err) {
            console.error('[ActionLog] Failed to inspect card from history chip:', err);
        }
    }

    _updateFilterButtons() {
        this.querySelectorAll('.log-filter-btn').forEach(btn => {
            const active = btn.dataset.logFilter === this.activeFilter;
            btn.className = active
                ? 'log-filter-btn px-2.5 py-1 rounded-md text-[10px] font-bold uppercase tracking-wider bg-amber-500 text-black transition'
                : 'log-filter-btn px-2.5 py-1 rounded-md text-[10px] font-bold uppercase tracking-wider bg-slate-800 text-slate-300 hover:bg-slate-700 transition';
        });
    }

    _updateUnreadBadges() {
        const mobileBadge = this.querySelector('#action-log-mobile-badge');
        const desktopBadge = document.getElementById('history-log-desktop-badge');
        const countLabel = this.querySelector('#action-log-count');

        if (countLabel) countLabel.textContent = String(this.events.length);

        const badgeText = this.unreadCount > 99 ? '99+' : String(this.unreadCount);
        [mobileBadge, desktopBadge].forEach(el => {
            if (!el) return;
            if (this.unreadCount > 0) {
                el.textContent = badgeText;
                el.classList.remove('hidden');
            } else {
                el.classList.add('hidden');
            }
        });
    }

    _passesFilter(evt) {
        if (this.activeFilter === 'ALL') return true;
        if (this.activeFilter === 'COMBAT') return ['ATTACK', 'DAMAGE', 'HEAL', 'STATUS', 'KILL'].includes(evt.type);
        if (this.activeFilter === 'PLAYS') {
            return [
                'PLAY_CARD', 'ABILITY', 'GRANT_ABILITY', 'REMOVE_ABILITY', 'UPDATE_ABILITY_LEVEL',
                'HARVEST', 'RECOVER', 'REVIVE', 'RETURN', 'BANISH', 'EQUIP', 'SACRIFICE',
                'TRASH', 'DISCARD', 'MILL', 'TRANSFORM'
            ].includes(evt.type);
        }
        return true;
    }

    _renderAbilityPill(name) {
        if (!name) return '';
        return `<span class="inline-flex items-center px-1.5 py-0.5 rounded bg-fuchsia-950/80 border border-fuchsia-500/40 text-[10px] font-bold text-fuchsia-300 align-middle">${this._escape(name)}</span>`;
    }

    _renderCardChip(card) {
        if (!card) return '';
        const name = typeof card === 'string' ? card : (card.name || card.id || 'Card');
        const key = typeof card === 'string' ? card : (card.instanceId || card.id || card.cardId || card.name);
        const safeName = this._escape(name);
        const safeKey = this._escape(String(key));
        return `
      <button
        type="button"
        data-card-lookup-key="${safeKey}"
        class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-800 hover:bg-amber-500/20 border border-slate-600 hover:border-amber-400/70 text-[11px] font-extrabold text-amber-200 transition-colors align-middle max-w-[140px] truncate cursor-pointer"
        title="Right-click or tap to inspect ${safeName}"
      >${safeName}</button>
    `;
    }

    _renderBadge(text, tone) {
        if (!text) return '';
        const tones = {
            danger: 'bg-rose-950/90 text-rose-300 border-rose-700/70',
            buff: 'bg-emerald-950/90 text-emerald-300 border-emerald-700/70',
            status: 'bg-orange-950/90 text-orange-300 border-orange-700/70',
            neutral: 'bg-slate-800 text-slate-300 border-slate-700'
        };
        const cls = tones[tone] || tones.neutral;
        return `<span class="shrink-0 px-1.5 py-0.5 rounded border text-[10px] font-black whitespace-nowrap ${cls}">${this._escape(text)}</span>`;
    }

    _renderEventRow(evt) {
        const meta = ACTION_META[evt.type] || ACTION_META.SYSTEM;
        const displayActor = evt.subjectActor || evt.actor;
        const borderAccent =
            displayActor === 'PLAYER1' ? 'border-l-emerald-500/70' :
                displayActor === 'PLAYER2' ? 'border-l-rose-500/70' :
                    'border-l-slate-600';

        const depth = typeof evt.visualDepth === 'number'
            ? evt.visualDepth
            : (typeof evt.depth === 'number' ? evt.depth : (evt.isSubEvent ? 1 : 0));
        const indentMap = [
            'bg-slate-900/85',
            'ml-4 border-dashed bg-slate-900/55',
            'ml-8 border-dashed bg-slate-900/40',
            'ml-12 border-dashed bg-slate-900/30'
        ];
        const indentClass = indentMap[Math.min(depth, indentMap.length - 1)];

        const sameEntity = Boolean(
            evt.sourceCard && evt.targetCard && (
                (evt.sourceCard.instanceId && evt.sourceCard.instanceId === evt.targetCard.instanceId) ||
                (!evt.sourceCard.instanceId && !evt.targetCard.instanceId &&
                    evt.sourceCard.name && evt.targetCard.name &&
                    evt.sourceCard.name.toLowerCase() === evt.targetCard.name.toLowerCase())
            )
        );
        const parentAlreadyShowsAbility = Boolean(
            depth > 0 &&
            !['ABILITY', 'GRANT_ABILITY', 'REMOVE_ABILITY', 'UPDATE_ABILITY_LEVEL'].includes(evt.type) &&
            evt.abilityName &&
            this.events.some(other =>
                other !== evt &&
                other.type === 'ABILITY' &&
                other.abilityName === evt.abilityName &&
                other.turn === evt.turn &&
                other.actor === evt.actor &&
                (other.visualDepth ?? other.depth ?? 0) < depth
            )
        );

        const sourceChip = this._renderCardChip(evt.sourceCard);
        const targetChip = sameEntity ? '' : this._renderCardChip(evt.targetCard);
        const abilityPill = parentAlreadyShowsAbility ? '' : this._renderAbilityPill(evt.abilityName);
        const prepositionHtml = (sourceChip && targetChip && evt.targetPreposition)
            ? `<span class="text-slate-400">${this._escape(evt.targetPreposition)}</span>`
            : '';

        // When an event only has a targetCard (e.g. DAMAGE, HEAL, MODIFY_STAT), put the target chip first: "[Hellcat] took damage -2 HP"
        const contentHtml = (!sourceChip && targetChip)
            ? `${targetChip} ${evt.summary ? `<span class="text-slate-300">${this._escape(evt.summary)}</span>` : ''} ${abilityPill}`
            : `${sourceChip} ${evt.summary ? `<span class="text-slate-300">${this._escape(evt.summary)}</span>` : ''} ${abilityPill} ${prepositionHtml} ${targetChip}`;

        const isPreviewable = this._isPreviewableRoot(evt);
        const isSelected = isPreviewable &&
            this.selectedEventId === evt.id &&
            Boolean(window.ClientState?.historyPreview);
        const isChildOfSelected = !isSelected &&
            Boolean(window.ClientState?.historyPreview) &&
            typeof evt.replayStep === 'number' &&
            evt.replayStep === window.ClientState.historyPreview.replayStep;

        // Hide nested sub-events until their root frame is clicked for preview
        if (!evt.isUpkeep && depth > 0 && !isChildOfSelected) {
            return '';
        }

        const previewAttrs = isPreviewable
            ? `data-preview-event-id="${this._escape(evt.id)}" data-preview-step="${typeof evt.replayStep === 'number' ? evt.replayStep : ''}" title="${isSelected ? 'Click again to return to live board' : 'Click to preview board state & expand sub-events'}"`
            : '';
        const childAttrs = isChildOfSelected
            ? `data-expanded-child-for="${this._escape(this.selectedEventId || '')}"`
            : '';
        const previewStateClasses = isSelected
            ? 'ring-2 ring-cyan-400 bg-cyan-950/45 border-cyan-500/60 cursor-pointer'
            : isChildOfSelected
                ? 'border-cyan-500/35 bg-cyan-950/20'
                : isPreviewable
                    ? 'cursor-pointer hover:border-cyan-500/50 hover:bg-slate-800/80 transition-colors'
                    : '';
        const previewIndicator = isPreviewable
            ? `<span class="shrink-0 text-[10px] ${isSelected ? 'text-cyan-300' : 'text-slate-500'}" aria-hidden="true">${isSelected ? '👁️' : '⏱️'}</span>`
            : '';

        return `
      <div ${previewAttrs} ${childAttrs} class="rounded-lg border border-slate-800 border-l-2 ${borderAccent} ${indentClass} ${previewStateClasses} px-2.5 py-2 flex items-start gap-2 shadow-sm">
        <span class="text-xs leading-none mt-0.5 shrink-0" title="${meta.label}">${depth > 0 ? '↳' : meta.icon}</span>
        <div class="flex-1 min-w-0 text-[11px] text-slate-200 leading-snug flex flex-wrap items-center gap-1">
          ${contentHtml}
        </div>
        ${this._renderBadge(evt.badge, evt.badgeTone)}
        ${previewIndicator}
      </div>
    `;
    }

    /**
     * Adjusts scrollTop after a frame selection so the clicked root frame stays put,
     * pulls the frame + expanded sub-events upward if they extend past the bottom of the
     * feed, and never pushes the clicked frame above the top of the scroll viewport.
     */
    _applyFrameExpansionScroll(container, anchorEventId, prevScrollTop, prevFeedRect) {
        const nextRow = container.querySelector(`[data-preview-event-id="${CSS.escape(anchorEventId)}"]`);
        if (!nextRow) {
            container.scrollTop = prevScrollTop;
            return;
        }

        const nextFeedRect = container.getBoundingClientRect();
        const feedTop = nextFeedRect.height > 0 ? nextFeedRect.top : prevFeedRect.top;
        const feedHeight = nextFeedRect.height > 0 ? nextFeedRect.height : prevFeedRect.height;

        // If the drawer was still sliding open on desktop, compute the clicked frame's
        // intended top relative to the scroll container from its current offsetTop and scrollTop.
        let desiredScrollTop = prevScrollTop;
        const prevRow = container.querySelector(`[data-preview-event-id="${CSS.escape(anchorEventId)}"]`);
        if (prevRow && prevFeedRect.height > 0) {
            const oldOffsetInFeed = prevRow.getBoundingClientRect().top - prevFeedRect.top;
            const newOffsetInFeed = nextRow.getBoundingClientRect().top - feedTop;
            desiredScrollTop = prevScrollTop + (newOffsetInFeed - oldOffsetInFeed);
        }

        // Measure the bottom edge of the clicked frame together with its expanded sub-events
        let groupBottom = nextRow.getBoundingClientRect().bottom;
        const children = container.querySelectorAll(`[data-expanded-child-for="${CSS.escape(anchorEventId)}"]`);
        children.forEach(child => {
            const r = child.getBoundingClientRect();
            if (r.bottom > groupBottom) groupBottom = r.bottom;
        });

        const padding = 8;
        const groupHeight = groupBottom - nextRow.getBoundingClientRect().top;
        const projectedBottomInFeed = (nextRow.getBoundingClientRect().top - (desiredScrollTop - prevScrollTop) - feedTop) + groupHeight;
        const overflowBottom = projectedBottomInFeed - (feedHeight - padding);

        if (overflowBottom > 0) {
            // Pull down (increase scrollTop) so expanded sub-events come into view,
            // but cap so the clicked frame never rises above feedTop + padding.
            const rowOffsetFromScrollTop = nextRow.offsetTop - desiredScrollTop;
            const maxScrollTopToKeepFrameOnScreen = Math.max(0, rowOffsetFromScrollTop - padding);
            desiredScrollTop = Math.min(desiredScrollTop + overflowBottom, maxScrollTopToKeepFrameOnScreen);
        }

        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
        const prevAnchor = container.style.overflowAnchor;
        container.style.overflowAnchor = 'none';
        container.scrollTop = Math.max(0, Math.min(maxScroll, desiredScrollTop));
        container.style.overflowAnchor = prevAnchor;
    }

    /**
     * Renders the filtered event list grouped under sticky turn headers,
     * collapsing consecutive upkeep events into a tidy expandable pill unless Upkeep is toggled On.
     */
    renderEvents(options = {}) {
        const container = this.querySelector('#action-log-feed');
        if (!container) return;

        const prevScrollTop = container.scrollTop;
        const prevFeedRect = container.getBoundingClientRect();
        const wasNearBottom = (container.scrollHeight - container.scrollTop - container.clientHeight) < 48;
        const anchorEventId = this._pendingAnchorEventId;
        this._pendingAnchorEventId = null;

        // Capture old row screen position before replacing innerHTML when anchoring a clicked frame
        let oldOffsetInFeed = null;
        if (anchorEventId && prevFeedRect.height > 0) {
            const existingRow = container.querySelector(`[data-preview-event-id="${CSS.escape(anchorEventId)}"]`);
            if (existingRow) {
                oldOffsetInFeed = existingRow.getBoundingClientRect().top - prevFeedRect.top;
            }
        }

        const filtered = this.events.filter(e => this._passesFilter(e));
        if (filtered.length === 0) {
            container.innerHTML = `<div class="text-xs text-slate-500 italic text-center py-8">${this.events.length === 0 ? 'Waiting for match actions...' : 'No matching events for this filter.'}</div>`;
            return;
        }

        let html = '';
        let lastTurnKey = null;
        let upkeepGroupIdx = 0;
        let i = 0;

        while (i < filtered.length) {
            const evt = filtered[i];
            const turnKey = `${evt.turn}_${evt.actor}`;

            if (turnKey !== lastTurnKey) {
                lastTurnKey = turnKey;
                upkeepGroupIdx = 0;
                const headerColor =
                    evt.actor === 'PLAYER1' ? 'text-emerald-400 border-emerald-500/30' :
                        evt.actor === 'PLAYER2' ? 'text-rose-400 border-rose-500/30' :
                            'text-slate-400 border-slate-700/60';

                const headerLabel = evt.turn === 0
                    ? 'Match Setup'
                    : `Turn ${evt.turn} • ${this._escape(evt.actorName)}`;

                html += `
          <div class="sticky top-0 z-10 bg-slate-950/95 backdrop-blur py-1.5 mt-1 first:mt-0 border-b ${headerColor} flex items-center justify-between">
            <span class="text-[10px] font-black uppercase tracking-widest">${headerLabel}</span>
          </div>
        `;
            }

            // Collapse consecutive upkeep rows in the same turn when showUpkeep is false
            if (!this.showUpkeep && evt.isUpkeep) {
                const upkeepBatch = [];
                while (i < filtered.length && filtered[i].isUpkeep && `${filtered[i].turn}_${filtered[i].actor}` === turnKey) {
                    upkeepBatch.push(filtered[i]);
                    i++;
                }

                const upkeepKey = `${turnKey}_u${upkeepGroupIdx++}`;
                const isExpanded = this.expandedUpkeepKeys.has(upkeepKey);

                html += `
          <details data-upkeep-key="${this._escape(upkeepKey)}" ${isExpanded ? 'open' : ''} class="group rounded-lg border border-slate-800/70 bg-slate-900/40 px-2.5 py-1.5 text-[10px] text-slate-400">
            <summary class="cursor-pointer list-none flex items-center justify-between font-bold select-none hover:text-slate-200 transition">
              <span class="flex items-center gap-1.5">
                <span>⚙️</span>
                <span>${evt.turn === 0 ? 'Match Setup' : 'Upkeep & Turn Effects'} (${upkeepBatch.length})</span>
              </span>
              <span class="text-[9px] text-slate-500 group-open:rotate-180 transition-transform">▼</span>
            </summary>
            <div class="mt-2 flex flex-col gap-1.5">
              ${upkeepBatch.map(u => this._renderEventRow(u)).join('')}
            </div>
          </details>
        `;
                continue;
            }

            html += this._renderEventRow(evt);
            i++;
        }

        container.innerHTML = html;

        if (anchorEventId) {
            const nextRow = container.querySelector(`[data-preview-event-id="${CSS.escape(anchorEventId)}"]`);
            const nextFeedRect = container.getBoundingClientRect();
            const feedTop = nextFeedRect.height > 0 ? nextFeedRect.top : prevFeedRect.top;
            const feedHeight = nextFeedRect.height > 0 ? nextFeedRect.height : prevFeedRect.height;

            if (nextRow && feedHeight > 0) {
                let desiredScrollTop = prevScrollTop;
                if (oldOffsetInFeed !== null) {
                    const newOffsetInFeed = nextRow.getBoundingClientRect().top - feedTop;
                    desiredScrollTop = prevScrollTop + (newOffsetInFeed - oldOffsetInFeed);
                }

                const rowRect = nextRow.getBoundingClientRect();
                let groupBottom = rowRect.bottom;
                container.querySelectorAll(`[data-expanded-child-for="${CSS.escape(anchorEventId)}"]`).forEach(child => {
                    const r = child.getBoundingClientRect();
                    if (r.bottom > groupBottom) groupBottom = r.bottom;
                });

                const padding = 8;
                const scrollDelta = desiredScrollTop - prevScrollTop;
                const projectedBottom = groupBottom - scrollDelta - feedTop;
                const overflowBottom = projectedBottom - (feedHeight - padding);

                if (overflowBottom > 0) {
                    const rowTopAtDesired = rowRect.top - scrollDelta;
                    const maxLift = Math.max(0, rowTopAtDesired - (feedTop + padding));
                    desiredScrollTop += Math.min(overflowBottom, maxLift);
                }

                const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
                const prevAnchor = container.style.overflowAnchor;
                container.style.overflowAnchor = 'none';
                container.scrollTop = Math.max(0, Math.min(maxScroll, desiredScrollTop));
                container.style.overflowAnchor = prevAnchor;
            } else {
                container.scrollTop = prevScrollTop;
            }
        } else if (options.preserveScroll) {
            container.scrollTop = prevScrollTop;
        } else if (this.isOpen && wasNearBottom) {
            this._scrollToBottom();
        }
    }

    _scrollToBottom() {
        const container = this.querySelector('#action-log-feed');
        if (container) {
            requestAnimationFrame(() => {
                container.scrollTop = container.scrollHeight;
            });
        }
    }

    _escape(str) {
        return escapeHtml(str);
    }
}

if (!customElements.get('action-log')) {
    customElements.define('action-log', ActionLog);
}