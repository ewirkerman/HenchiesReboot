export class MatchLobby extends HTMLElement {
    connectedCallback() {
        const isTestMode = window.location.hash.startsWith('#test_');
        this.style.display = isTestMode ? 'none' : 'contents';

        // Load saved AI preferences with safe defaults
        const validDifficulties = ['EASY', 'MEDIUM', 'HARD', 'UNFAIR'];
        const validProfiles = ['AGGRO', 'CONTROL', 'BALANCED'];

        const rawSavedDiff = (localStorage.getItem('henchies_ai_difficulty') || 'HARD').toUpperCase();
        const rawSavedProf = (localStorage.getItem('henchies_ai_profile') || 'BALANCED').toUpperCase();
        const savedDiff = validDifficulties.includes(rawSavedDiff) ? rawSavedDiff : 'HARD';
        const savedProf = validProfiles.includes(rawSavedProf) ? rawSavedProf : 'BALANCED';

        this.innerHTML = `
        <div id="match-setup-screen" class="flex-1 max-w-4xl w-full mx-auto p-4 flex flex-col justify-center my-auto ${isTestMode ? 'hidden' : ''}">
            <div class="glass-panel rounded-3xl p-6 shadow-2xl border border-slate-800 flex flex-col gap-5">
            
            <div class="text-center border-b border-slate-800 pb-3">
                <h1 class="text-2xl font-black text-amber-400 tracking-wider">⚔️ HENCHIES 2 MATCH LOBBY</h1>
                <p class="text-xs text-slate-400 mt-1">Select your deck and start a match or rejoin an active battle.</p>
            </div>

            <!-- Identity & Deck Section -->
            <div class="bg-slate-900/50 p-4 rounded-xl border border-slate-700 flex flex-col sm:flex-row gap-4">
                <div class="flex-1">
                    <div class="flex justify-between items-end mb-1">
                        <label class="text-xs font-bold text-slate-300 block">Signed in as</label>
                        <!-- Added Turn Notification Subscribe Button -->
                        <button id="enable-notifications-btn" class="bg-sky-900/40 hover:bg-sky-800 border border-sky-700 text-sky-300 font-bold px-2 py-0.5 rounded text-[9px] shadow-sm transition">🔔 Notify on Turn</button>
                    </div>
                    <p id="lobby-session-username" class="text-amber-300 font-extrabold text-sm"></p>
                </div>
                <div class="flex-1">
                    <label class="text-xs font-bold text-amber-400 block mb-1">Select Battle Deck (41 Cards)</label>
                    <select id="setup-deck-select" class="bg-slate-950 border border-slate-700 p-2.5 rounded-xl text-xs text-white font-bold w-full focus:outline-none focus:border-amber-500">
                        <option value="">-- Loading your decks --</option>
                    </select>
                </div>
            </div>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
                <!-- Queue & Challenge -->
                <div class="bg-slate-900/30 p-4 rounded-xl border border-slate-700/50 flex flex-col gap-3">
                     <h3 class="text-amber-400 font-black uppercase tracking-wider border-b border-slate-700/50 pb-1 text-sm">Start a Match</h3>

                     <button id="queue-match-btn" class="w-full bg-gradient-to-r from-amber-500 to-amber-600 hover:from-amber-400 hover:to-yellow-500 text-black font-black text-xs p-2.5 rounded-lg shadow-md transition transform hover:scale-[1.01] whitespace-nowrap">🎲 Queue Random Match</button>

                     <!-- Integrated AI Match Selector -->
                     <div class="bg-slate-950/60 border border-emerald-500/25 rounded-xl p-2.5 flex flex-col gap-2">
                         <input type="hidden" id="setup-ai-difficulty" value="${savedDiff}" />
                         <input type="hidden" id="setup-ai-profile" value="${savedProf}" />

                         <div class="flex items-center justify-between gap-2">
                             <span class="text-[10px] font-bold uppercase tracking-wider text-slate-400 shrink-0">Difficulty</span>
                             <div id="ai-difficulty-pills" class="grid grid-cols-4 gap-1 flex-1 max-w-[235px]">
                                 <button type="button" data-ai-diff="EASY" class="ai-diff-pill px-1.5 py-1 rounded-md text-[10px] font-bold border transition">Easy</button>
                                 <button type="button" data-ai-diff="MEDIUM" class="ai-diff-pill px-1.5 py-1 rounded-md text-[10px] font-bold border transition">Medium</button>
                                 <button type="button" data-ai-diff="HARD" class="ai-diff-pill px-1.5 py-1 rounded-md text-[10px] font-bold border transition">Hard</button>
                                 <button type="button" data-ai-diff="UNFAIR" class="ai-diff-pill px-1.5 py-1 rounded-md text-[10px] font-bold border transition">Unfair</button>
                             </div>
                         </div>

                         <div class="flex items-center justify-between gap-2">
                             <span class="text-[10px] font-bold uppercase tracking-wider text-slate-400 shrink-0">Profile</span>
                             <div id="ai-profile-pills" class="grid grid-cols-3 gap-1 flex-1 max-w-[235px]">
                                 <button type="button" data-ai-prof="AGGRO" class="ai-prof-pill px-1.5 py-1 rounded-md text-[10px] font-bold border transition">⚔️ Aggro</button>
                                 <button type="button" data-ai-prof="CONTROL" class="ai-prof-pill px-1.5 py-1 rounded-md text-[10px] font-bold border transition">🛡️ Control</button>
                                 <button type="button" data-ai-prof="BALANCED" class="ai-prof-pill px-1.5 py-1 rounded-md text-[10px] font-bold border transition">⚖️ Balanced</button>
                             </div>
                         </div>

                         <div class="flex items-center justify-between gap-2">
                             <span class="text-[10px] font-bold uppercase tracking-wider text-slate-400 shrink-0">AI Deck</span>
                             <select id="setup-ai-deck-select" class="flex-1 max-w-[235px] bg-slate-900/90 border border-slate-700/80 px-2 py-1 rounded-md text-[10px] text-emerald-200 font-bold focus:outline-none focus:border-emerald-400 truncate cursor-pointer" disabled>
                                 <option value="">🪞 Mirror My Deck</option>
                             </select>
                         </div>

                         <button id="ai-match-btn" class="w-full mt-0.5 bg-gradient-to-r from-emerald-500 to-emerald-600 hover:from-emerald-400 hover:to-emerald-500 text-black font-black text-xs py-2.5 px-3 rounded-lg shadow-md transition transform hover:scale-[1.01] whitespace-nowrap">🤖 Play vs AI</button>
                     </div>

                     <div class="mt-1">
                         <label class="text-xs font-bold text-slate-300 block mb-1">Challenge a Friend</label>
                         <div class="flex gap-2">
                             <input type="text" id="challenge-username" placeholder="Friend's Username" class="bg-slate-950 border border-slate-700 p-2 rounded-lg text-amber-300 font-extrabold text-xs w-full focus:outline-none focus:border-amber-500" />
                             <button id="send-challenge-btn" class="bg-purple-600 hover:bg-purple-500 text-white font-bold text-xs px-4 rounded-lg shadow-md transition whitespace-nowrap">Send ⚔️</button>
                         </div>
                     </div>
                </div>
                
                <!-- Combined Active Matches & Invites -->
                <div class="bg-slate-900/30 p-3 sm:p-4 rounded-xl border border-slate-700/50 flex flex-col gap-2 h-full">
                     <h3 class="text-amber-400 font-black uppercase tracking-wider border-b border-slate-700/50 pb-1 text-xs flex justify-between items-center gap-2">
                        <span>Active Games & Invites</span>
                        <div class="flex items-center gap-1.5 shrink-0">
                            <button id="clear-inactive-btn" type="button" class="hidden bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white border border-slate-700 px-2 py-0.5 rounded text-[9px] font-bold uppercase tracking-wider transition cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed" title="Dismiss all completed games">Clear Inactive</button>
                            <span id="combined-count" class="bg-slate-800 text-slate-300 border border-slate-700 px-2 py-0.5 rounded text-[9px] font-bold">0</span>
                        </div>
                     </h3>
                     <div id="combined-matches-list" class="flex flex-col gap-1.5 min-h-[150px] max-h-[350px] overflow-y-auto minimal-scrollbar pr-1">
                         <span class="text-xs text-slate-500 italic px-1">No active games or invites.</span>
                     </div>
                </div>
            </div>

            <div class="flex items-center gap-2 justify-center border-t border-slate-800 pt-3 mt-1">
                <input type="checkbox" id="setup-allow-undo" checked class="w-4 h-4 accent-amber-500" />
                <label for="setup-allow-undo" class="text-[10px] font-bold text-slate-400 uppercase tracking-wider">Enable Undo Feature in new matches</label>
            </div>

            </div>
        </div>
        `;

        const sessionUsername = this.querySelector('#lobby-session-username');
        if (sessionUsername) {
            sessionUsername.textContent = window.HenchiesLocalSession?.getUser() || '';
        }

        // Wire segmented pill toggles for AI difficulty and profile
        const diffStyles = {
            EASY: 'bg-emerald-500/20 border-emerald-400 text-emerald-300 shadow-[0_0_8px_rgba(16,185,129,0.25)]',
            MEDIUM: 'bg-sky-500/20 border-sky-400 text-sky-300 shadow-[0_0_8px_rgba(56,189,248,0.25)]',
            HARD: 'bg-amber-500/20 border-amber-400 text-amber-300 shadow-[0_0_8px_rgba(245,158,11,0.25)]',
            UNFAIR: 'bg-rose-500/20 border-rose-400 text-rose-300 shadow-[0_0_8px_rgba(244,63,94,0.3)]'
        };
        const inactivePill = 'bg-slate-900/80 border-slate-700/80 text-slate-400 hover:text-slate-200 hover:border-slate-500';
        const activeProfPill = 'bg-emerald-500/20 border-emerald-400 text-emerald-200 shadow-[0_0_8px_rgba(16,185,129,0.2)]';

        const diffInput = this.querySelector('#setup-ai-difficulty');
        const profInput = this.querySelector('#setup-ai-profile');

        const syncPills = () => {
            const currentDiff = diffInput?.value || 'HARD';
            const currentProf = profInput?.value || 'BALANCED';

            this.querySelectorAll('.ai-diff-pill').forEach(btn => {
                const val = btn.dataset.aiDiff;
                btn.className = `ai-diff-pill px-1.5 py-1 rounded-md text-[10px] font-bold border transition cursor-pointer ${val === currentDiff ? (diffStyles[val] || diffStyles.HARD) : inactivePill}`;
            });
            this.querySelectorAll('.ai-prof-pill').forEach(btn => {
                const val = btn.dataset.aiProf;
                btn.className = `ai-prof-pill px-1.5 py-1 rounded-md text-[10px] font-bold border transition cursor-pointer ${val === currentProf ? activeProfPill : inactivePill}`;
            });
        };

        this.querySelectorAll('.ai-diff-pill').forEach(btn => {
            btn.addEventListener('click', () => {
                if (diffInput) diffInput.value = btn.dataset.aiDiff;
                localStorage.setItem('henchies_ai_difficulty', btn.dataset.aiDiff);
                syncPills();
            });
        });

        this.querySelectorAll('.ai-prof-pill').forEach(btn => {
            btn.addEventListener('click', () => {
                if (profInput) profInput.value = btn.dataset.aiProf;
                localStorage.setItem('henchies_ai_profile', btn.dataset.aiProf);
                syncPills();
            });
        });

        const aiDeckSelect = this.querySelector('#setup-ai-deck-select');
        aiDeckSelect?.addEventListener('change', () => {
            localStorage.setItem('henchies_last_ai_deck', aiDeckSelect.value);
        });

        syncPills();
    }
}
customElements.define('match-lobby', MatchLobby);