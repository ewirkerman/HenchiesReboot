/**
 * src/statistics/statistics_view.js
 * Pure View / Presentation layer for Match Statistics & Balance Analytics.
 * Responsible strictly for reading UI filter controls and rendering HTML into the DOM.
 * Contains zero Firebase or business-aggregation dependencies.
 */

export function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function formatPct(wins, total) {
    if (!total || total <= 0) return '—';
    return `${((wins / total) * 100).toFixed(1)}%`;
}

export function getWinRateColorClass(wr, total) {
    if (!total || total < 1) return 'text-slate-500 border-slate-800 bg-slate-900/50';
    if (wr >= 0.56) return 'text-emerald-300 border-emerald-700/60 bg-emerald-950/60';
    if (wr <= 0.44) return 'text-rose-300 border-rose-700/60 bg-rose-950/60';
    return 'text-amber-200 border-slate-700 bg-slate-900/80';
}

export function formatDuration(ms) {
    if (!ms || ms <= 0) return '—';
    const totalSec = Math.round(ms / 1000);
    const mins = Math.floor(totalSec / 60);
    const secs = totalSec % 60;
    if (mins >= 60) {
        const hrs = Math.floor(mins / 60);
        return `${hrs}h ${mins % 60}m`;
    }
    return `${mins}m ${secs}s`;
}

function applySort(items, sortMode, getGames, getWins, getInclusion, getName) {
    return [...items].sort((a, b) => {
        const gA = getGames(a), gB = getGames(b);
        const wrA = gA > 0 ? getWins(a) / gA : -1;
        const wrB = gB > 0 ? getWins(b) / gB : -1;
        switch (sortMode) {
            case 'wr_desc': return (wrB - wrA) || (gB - gA);
            case 'wr_asc': return ((gA > 0 ? wrA : 2) - (gB > 0 ? wrB : 2)) || (gB - gA);
            case 'inc_desc': return (getInclusion(b) - getInclusion(a)) || (gB - gA);
            case 'name_asc': return getName(a).localeCompare(getName(b));
            case 'games_desc':
            default: return (gB - gA) || (wrB - wrA);
        }
    });
}

function renderCopyPill(bucketObj) {
    if (!bucketObj || bucketObj.games === 0) {
        if (bucketObj?.inclusions > 0) {
            return `<span class="text-[10px] text-slate-500 font-mono" title="Only appeared in mirror matches">Mir (${bucketObj.inclusions})</span>`;
        }
        return `<span class="text-[10px] text-slate-600">—</span>`;
    }
    const wr = bucketObj.wins / bucketObj.games;
    const cls = getWinRateColorClass(wr, bucketObj.games);
    return `
        <div class="inline-flex flex-col items-center px-2 py-0.5 rounded-md border ${cls} min-w-[58px]">
            <span class="text-[11px] font-black leading-tight">${(wr * 100).toFixed(1)}%</span>
            <span class="text-[9px] opacity-75 font-mono leading-tight">${bucketObj.wins}-${bucketObj.games - bucketObj.wins}</span>
        </div>
    `;
}

export const StatisticsView = {
    /**
     * Reads all filter, hygiene, and sorting inputs from the DOM in one snapshot.
     */
    readFilterInputs() {
        return {
            focusText: document.getElementById('query-focus-input')?.value.trim() || '',
            timeframe: document.getElementById('query-timeframe')?.value || 'ALL',
            queueMode: document.getElementById('query-queue')?.value || 'ALL',
            aiDifficulty: document.getElementById('query-ai-difficulty')?.value || 'ALL',
            aiProfile: document.getElementById('query-ai-profile')?.value || 'ALL',
            minGames: parseInt(document.getElementById('query-min-games')?.value, 10) || 1,
            maxResults: parseInt(document.getElementById('query-limit')?.value, 10) || 1000,
            excludeMirrors: Boolean(document.getElementById('chk-exclude-mirrors')?.checked),
            onlyValidForBalance: Boolean(document.getElementById('chk-balance-valid')?.checked),
            rollupVersions: Boolean(document.getElementById('chk-rollup-versions')?.checked),
            searchQuery: document.getElementById('table-search')?.value.trim().toLowerCase() || '',
            tribeFilter: document.getElementById('table-tribe-filter')?.value || 'ALL',
            typeFilter: document.getElementById('table-type-filter')?.value || 'NON_AVATAR',
            sortMode: document.getElementById('report-sort')?.value || 'games_desc'
        };
    },

    /**
     * Reveals the AI Difficulty & Profile filters only when an AI-capable Queue Mode is active.
     */
    syncAiFilterVisibility(queueMode) {
        const row = document.getElementById('ai-filters-row');
        if (!row) return;
        const showAiControls = ['ai', 'self_play', 'WITH_AI'].includes(queueMode);
        row.classList.toggle('hidden', !showAiControls);
        row.classList.toggle('flex', showAiControls);
    },

    clearFocusInput() {
        const input = document.getElementById('query-focus-input');
        if (input) input.value = '';
    },

    setQueryLoading(isLoading) {
        const btn = document.getElementById('btn-run-query');
        if (!btn) return;
        if (isLoading) {
            if (!btn.dataset.origHtml) btn.dataset.origHtml = btn.innerHTML;
            btn.innerHTML = '⏳ Querying...';
            btn.disabled = true;
        } else {
            btn.innerHTML = btn.dataset.origHtml || '🔄 Run Report';
            btn.disabled = false;
        }
    },

    setDemoModeUI(isDemoMode) {
        const badge = document.getElementById('demo-mode-badge');
        const btn = document.getElementById('btn-toggle-demo');
        if (badge) badge.classList.toggle('hidden', !isDemoMode);
        if (btn) btn.textContent = isDemoMode ? '☁️ Switch to Live Data' : '🧪 Sample Data';
    },

    setActiveTabUI(activeTab) {
        document.querySelectorAll('.report-tab-btn').forEach(btn => {
            const isActive = btn.dataset.tab === activeTab;
            btn.className = isActive
                ? 'report-tab-btn px-3.5 py-2 rounded-xl text-xs font-black uppercase tracking-wider transition bg-amber-500 text-black shadow'
                : 'report-tab-btn px-3.5 py-2 rounded-xl text-xs font-black uppercase tracking-wider transition bg-slate-900 text-slate-400 hover:text-white border border-slate-800';
        });
    },

    populateTribeFilter(tribes = []) {
        const tribeSelect = document.getElementById('table-tribe-filter');
        if (!tribeSelect) return;
        tribeSelect.innerHTML = '<option value="ALL">All Tribes</option>' +
            tribes.map(t => `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)}</option>`).join('');
    },

    populateFocusDatalist(cards = [], abilities = []) {
        const datalist = document.getElementById('query-focus-options');
        if (!datalist) return;

        const cardOpts = [...cards]
            .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
            .map(c => `<option value="${escapeHtml(c.name)} [${escapeHtml(c.id)}@v${c.version}]"></option>`);
        const abOpts = [...abilities]
            .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
            .map(a => `<option value="⚡ ${escapeHtml(a.name)} [${escapeHtml(a.abilityId)}@v${a.version}]"></option>`);

        datalist.innerHTML = [...cardOpts, ...abOpts].join('');
    },

    updateKPIStrip(comp) {
        document.getElementById('kpi-matches').textContent = comp.totalMatches.toLocaleString();
        document.getElementById('kpi-decks').textContent = `${comp.totalDecks.toLocaleString()} Original Decks`;

        if (comp.minDate && comp.maxDate) {
            const fmt = ts => new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
            document.getElementById('kpi-date-span').textContent = `${fmt(comp.minDate)} — ${fmt(comp.maxDate)}`;
        } else {
            document.getElementById('kpi-date-span').textContent = 'No completed matches in range';
        }

        if (comp.decidedMatches > 0) {
            const firstPct = (comp.firstPlayerWins / comp.decidedMatches) * 100;
            const secondPct = 100 - firstPct;
            document.getElementById('kpi-first-wr').textContent = `${firstPct.toFixed(1)}%`;
            document.getElementById('kpi-second-wr').textContent = `2nd: ${secondPct.toFixed(1)}%`;
            document.getElementById('kpi-first-bar').style.width = `${firstPct}%`;
            document.getElementById('kpi-second-bar').style.width = `${secondPct}%`;
        } else {
            document.getElementById('kpi-first-wr').textContent = '—';
            document.getElementById('kpi-second-wr').textContent = '2nd: —';
            document.getElementById('kpi-first-bar').style.width = '50%';
            document.getElementById('kpi-second-bar').style.width = '50%';
        }

        document.getElementById('kpi-avg-turns').textContent = comp.totalMatches > 0 ? `${comp.avgTurns.toFixed(1)} Turns` : '—';
        document.getElementById('kpi-median-turns').textContent = comp.totalMatches > 0 ? `Median length: ${comp.medianTurns} turns` : 'Median length: —';
        document.getElementById('kpi-avg-duration').textContent = `Avg: ${formatDuration(comp.avgDurationMs)}`;

        const defeats = comp.endReasons['avatar_defeated'] || 0;
        const forfeits = comp.endReasons['forfeit'] || 0;
        document.getElementById('kpi-defeat-rate').textContent = comp.totalMatches > 0
            ? `${((defeats / comp.totalMatches) * 100).toFixed(0)}% KO`
            : '—';
        document.getElementById('kpi-forfeit-rate').textContent = comp.totalMatches > 0
            ? `Forfeit: ${((forfeits / comp.totalMatches) * 100).toFixed(0)}%`
            : 'Forfeit: —';
        document.getElementById('kpi-end-breakdown').textContent = Object.entries(comp.endReasons)
            .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}`)
            .join(' • ') || 'No outcomes recorded';
    },

    renderEmptyState() {
        const viewport = document.getElementById('report-viewport');
        if (!viewport) return;
        viewport.innerHTML = `
            <div class="flex-1 flex flex-col items-center justify-center text-center p-8 gap-3">
                <div class="w-12 h-12 rounded-2xl bg-slate-900 border border-slate-700 flex items-center justify-center text-2xl">📭</div>
                <h3 class="text-sm font-black text-amber-300 uppercase tracking-wider">No Match Records Found</h3>
                <p class="text-xs text-slate-400 max-w-md">
                    Completed PvP games automatically save an immutable <code class="text-amber-300">match_records/{gameId}</code> snapshot.
                    You can also preview all reports right now using simulated sample data built from your card catalog.
                </p>
                <button type="button" data-action="enable-demo" class="mt-1 bg-fuchsia-600 hover:bg-fuchsia-500 text-white font-bold text-xs px-4 py-2 rounded-xl shadow-lg transition">
                    🧪 Load Simulated Sample Data
                </button>
            </div>
        `;
    },

    renderCardsTab(comp, filters, resolveTribeDisplay) {
        const viewport = document.getElementById('report-viewport');
        if (!viewport) return;

        const { minGames, searchQuery, tribeFilter, typeFilter, rollupVersions, sortMode } = filters;

        let rows = Array.from(comp.cardStatsMap.values()).filter(item => {
            if (item.games < minGames && item.inclusions < minGames) return false;
            if (typeFilter === 'NON_AVATAR' && item.type === 'avatar') return false;
            if (typeFilter !== 'ALL' && typeFilter !== 'NON_AVATAR' && item.type !== typeFilter) return false;
            if (tribeFilter !== 'ALL') {
                const itemTribeName = resolveTribeDisplay(item.tribe).toLowerCase();
                const filterTribeName = resolveTribeDisplay(tribeFilter).toLowerCase();
                if (item.tribe.toLowerCase() !== tribeFilter.toLowerCase() && itemTribeName !== filterTribeName) return false;
            }
            if (searchQuery) {
                const hay = `${item.name} ${item.cardId} ${item.key} ${resolveTribeDisplay(item.tribe)}`.toLowerCase();
                if (!hay.includes(searchQuery)) return false;
            }
            return true;
        });

        rows = applySort(rows, sortMode, r => r.games, r => r.wins, r => r.inclusions, r => r.name);

        if (rows.length === 0) {
            viewport.innerHTML = `<div class="text-xs text-slate-400 italic p-8 text-center">No cards match the active filters and minimum sample size (${minGames}+ games).</div>`;
            return;
        }

        viewport.innerHTML = `
            <div class="overflow-x-auto">
                <table class="w-full text-left border-collapse text-xs">
                    <thead>
                        <tr class="border-b border-slate-800 text-[10px] font-black uppercase tracking-wider text-slate-400">
                            <th class="py-2.5 px-2">Card ${rollupVersions ? '(All Versions)' : '(@Version)'}</th>
                            <th class="py-2.5 px-2 text-center">Meta Share</th>
                            <th class="py-2.5 px-2 text-center">Avg Copies</th>
                            <th class="py-2.5 px-2 text-center">Overall WR%</th>
                            <th class="py-2.5 px-2 text-center" title="Win Rate when running exactly 1 copy in original 41-card deck">1x Copy WR</th>
                            <th class="py-2.5 px-2 text-center" title="Win Rate when running exactly 2 copies in original 41-card deck">2x Copies WR</th>
                            <th class="py-2.5 px-2 text-center" title="Win Rate when running exactly 3 copies in original 41-card deck">3x Copies WR</th>
                            <th class="py-2.5 px-2 text-center" title="Win Rate when running the 4-of slot in original 41-card deck">4x Slot WR</th>
                            <th class="py-2.5 px-2 text-center">1st / 2nd WR</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-800/60">
                        ${rows.map(r => {
            const wr = r.games > 0 ? r.wins / r.games : 0;
            const wrBadge = getWinRateColorClass(wr, r.games);
            const incPct = comp.totalDecks > 0 ? ((r.inclusions / comp.totalDecks) * 100).toFixed(1) : '0.0';
            const avgCopies = r.inclusions > 0 ? (r.totalCopiesIncluded / r.inclusions).toFixed(2) : '—';
            const verBadge = rollupVersions
                ? `<span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-sky-300 border border-slate-700">${r.versionsSeen.size} ver</span>`
                : `<span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-indigo-950/80 text-indigo-300 border border-indigo-800/60">v${r.version}</span>`;

            return `
                                <tr class="hover:bg-slate-900/60 transition-colors">
                                    <td class="py-2.5 px-2">
                                        <div class="flex items-center gap-2">
                                            <span class="w-5 h-5 rounded bg-amber-500 text-black font-extrabold text-[10px] flex items-center justify-center shrink-0">${r.cost}</span>
                                            <div class="flex flex-col min-w-0">
                                                <div class="flex items-center gap-1.5">
                                                    <button type="button" data-inspect-card="${escapeHtml(r.cardId)}" data-inspect-version="${r.version}" class="font-bold text-amber-300 hover:text-white hover:underline truncate text-left" title="Inspect card snapshot">
                                                        ${escapeHtml(r.name)}
                                                    </button>
                                                    ${verBadge}
                                                </div>
                                                <span class="text-[10px] text-slate-400 capitalize">${escapeHtml(resolveTribeDisplay(r.tribe))} • ${escapeHtml(r.type)}</span>
                                            </div>
                                        </div>
                                    </td>
                                    <td class="py-2.5 px-2 text-center">
                                        <div class="font-bold text-slate-200">${incPct}%</div>
                                        <div class="text-[10px] text-slate-500">${r.inclusions} decks${r.mirrorMatches > 0 ? ` (${r.mirrorMatches} mir)` : ''}</div>
                                    </td>
                                    <td class="py-2.5 px-2 text-center font-mono font-bold text-slate-300">${avgCopies}x</td>
                                    <td class="py-2.5 px-2 text-center">
                                        <div class="inline-flex flex-col items-center px-2.5 py-1 rounded-lg border ${wrBadge} min-w-[72px]">
                                            <span class="text-xs font-black">${formatPct(r.wins, r.games)}</span>
                                            <span class="text-[9px] font-mono opacity-80">${r.wins}W - ${r.games - r.wins}L</span>
                                        </div>
                                    </td>
                                    <td class="py-2.5 px-2 text-center">${renderCopyPill(r.byCopies[1])}</td>
                                    <td class="py-2.5 px-2 text-center">${renderCopyPill(r.byCopies[2])}</td>
                                    <td class="py-2.5 px-2 text-center">${renderCopyPill(r.byCopies[3])}</td>
                                    <td class="py-2.5 px-2 text-center">${renderCopyPill(r.byCopies[4])}</td>
                                    <td class="py-2.5 px-2 text-center font-mono text-[10px]">
                                        <span class="text-amber-300" title="Went 1st">${formatPct(r.firstWins, r.firstGames)}</span>
                                        <span class="text-slate-600 mx-0.5">/</span>
                                        <span class="text-sky-300" title="Went 2nd">${formatPct(r.secondWins, r.secondGames)}</span>
                                    </td>
                                </tr>
                            `;
        }).join('')}
                    </tbody>
                </table>
            </div>
        `;
    },

    renderVersionsTab(multiVersionCards, resolveTribeDisplay) {
        const viewport = document.getElementById('report-viewport');
        if (!viewport) return;

        if (multiVersionCards.length === 0) {
            viewport.innerHTML = `
                <div class="text-xs text-slate-400 italic p-8 text-center">
                    No multi-version cards (<code class="text-amber-300">v2+</code>) detected yet. When a card's gameplay stats or abilities change in the Creator Studio, version-over-version win rate shifts will appear here automatically.
                </div>
            `;
            return;
        }

        viewport.innerHTML = `
            <div class="flex flex-col gap-3">
                ${multiVersionCards.map(group => {
            const newest = group.versions[0];
            const prev = group.versions[1] || null;
            const wrNew = newest && newest.games > 0 ? (newest.wins / newest.games) * 100 : null;
            const wrPrev = prev && prev.games > 0 ? (prev.wins / prev.games) * 100 : null;
            const delta = (wrNew !== null && wrPrev !== null) ? (wrNew - wrPrev) : null;

            const deltaHtml = delta !== null
                ? `<span class="px-2 py-0.5 rounded font-mono text-[11px] font-black ${delta >= 0 ? 'bg-emerald-950 text-emerald-300 border border-emerald-700/50' : 'bg-rose-950 text-rose-300 border border-rose-700/50'}">${delta >= 0 ? '+' : ''}${delta.toFixed(1)}% WR</span>`
                : `<span class="text-[10px] text-slate-500 italic">Awaiting multi-patch games</span>`;

            const vA = prev ? prev.version : Math.max(1, group.latestCatalogVer - 1);
            const vB = newest ? newest.version : group.latestCatalogVer;

            return `
                        <div class="bg-slate-900/70 border border-slate-800 rounded-xl p-3.5 flex flex-col gap-2.5">
                            <div class="flex flex-wrap items-center justify-between gap-2">
                                <div class="flex items-center gap-2">
                                    <span class="font-black text-amber-300 text-sm">${escapeHtml(group.name)}</span>
                                    <span class="text-[10px] text-slate-400 capitalize">${escapeHtml(resolveTribeDisplay(group.tribe))}</span>
                                    ${deltaHtml}
                                </div>
                                <button type="button" data-diff-card="${escapeHtml(group.cardId)}" data-diff-va="${vA}" data-diff-vb="${vB}" class="bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700 text-[11px] font-bold px-3 py-1 rounded-lg transition">
                                    🔍 Compare v${vA} → v${vB} Snapshot Diff
                                </button>
                            </div>
                            <div class="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-2">
                                ${group.versions.map(v => {
                const wr = v.games > 0 ? v.wins / v.games : 0;
                const cls = getWinRateColorClass(wr, v.games);
                const avgC = v.inclusions > 0 ? (v.totalCopiesIncluded / v.inclusions).toFixed(2) : '—';
                return `
                                        <div class="p-2.5 rounded-lg border ${cls} flex items-center justify-between">
                                            <div>
                                                <div class="font-mono font-black text-xs">Version v${v.version}</div>
                                                <div class="text-[10px] opacity-80">${v.inclusions} decks • Avg ${avgC}x</div>
                                            </div>
                                            <div class="text-right">
                                                <div class="text-sm font-black">${formatPct(v.wins, v.games)}</div>
                                                <div class="text-[10px] font-mono opacity-80">${v.wins}W-${v.games - v.wins}L</div>
                                            </div>
                                        </div>
                                    `;
            }).join('')}
                            </div>
                        </div>
                    `;
        }).join('')}
            </div>
        `;
    },

    renderAbilitiesTab(comp, filters) {
        const viewport = document.getElementById('report-viewport');
        if (!viewport) return;

        const { minGames, searchQuery, sortMode } = filters;

        let rows = Array.from(comp.abilityStatsMap.values()).filter(ab => {
            if (ab.games < minGames && ab.inclusions < minGames) return false;
            if (searchQuery && !`${ab.name} ${ab.abilityId} ${ab.trigger}`.toLowerCase().includes(searchQuery)) return false;
            return true;
        });

        rows = applySort(rows, sortMode, r => r.games, r => r.wins, r => r.inclusions, r => r.name);

        if (rows.length === 0) {
            viewport.innerHTML = `<div class="text-xs text-slate-400 italic p-8 text-center">No ability version records match the active filters.</div>`;
            return;
        }

        viewport.innerHTML = `
            <div class="overflow-x-auto">
                <table class="w-full text-left border-collapse text-xs">
                    <thead>
                        <tr class="border-b border-slate-800 text-[10px] font-black uppercase tracking-wider text-slate-400">
                            <th class="py-2.5 px-2">Ability (@Version)</th>
                            <th class="py-2.5 px-2">Trigger</th>
                            <th class="py-2.5 px-2 text-center">Deck Presence</th>
                            <th class="py-2.5 px-2 text-center">Avg Carrier Copies / Deck</th>
                            <th class="py-2.5 px-2 text-center">Non-Mirror Deck WR%</th>
                        </tr>
                    </thead>
                    <tbody class="divide-y divide-slate-800/60">
                        ${rows.map(r => {
            const wr = r.games > 0 ? r.wins / r.games : 0;
            const cls = getWinRateColorClass(wr, r.games);
            const deckShare = comp.totalDecks > 0 ? ((r.inclusions / comp.totalDecks) * 100).toFixed(1) : '0.0';
            const avgCarriers = r.inclusions > 0 ? (r.totalCarrierCopies / r.inclusions).toFixed(1) : '—';
            return `
                                <tr class="hover:bg-slate-900/60 transition-colors">
                                    <td class="py-2.5 px-2">
                                        <div class="flex items-center gap-2">
                                            <span class="w-6 h-6 rounded bg-slate-800 text-amber-400 flex items-center justify-center text-xs border border-slate-700">⚡</span>
                                            <div>
                                                <div class="flex items-center gap-1.5">
                                                    <span class="font-bold text-amber-300">${escapeHtml(r.name)}</span>
                                                    <span class="text-[10px] font-mono px-1.5 py-0.5 rounded bg-indigo-950 text-indigo-300 border border-indigo-800/60">v${r.version}</span>
                                                </div>
                                                <span class="text-[10px] text-slate-500 font-mono">${escapeHtml(r.abilityId)}</span>
                                            </div>
                                        </div>
                                    </td>
                                    <td class="py-2.5 px-2 font-mono text-[10px] text-slate-300">${escapeHtml(r.trigger)}</td>
                                    <td class="py-2.5 px-2 text-center">
                                        <div class="font-bold text-slate-200">${deckShare}%</div>
                                        <div class="text-[10px] text-slate-500">${r.inclusions} decks</div>
                                    </td>
                                    <td class="py-2.5 px-2 text-center font-mono font-bold text-cyan-300">${avgCarriers} cards</td>
                                    <td class="py-2.5 px-2 text-center">
                                        <div class="inline-flex flex-col items-center px-2.5 py-1 rounded-lg border ${cls} min-w-[76px]">
                                            <span class="text-xs font-black">${formatPct(r.wins, r.games)}</span>
                                            <span class="text-[9px] font-mono opacity-80">${r.wins}W - ${r.games - r.wins}L</span>
                                        </div>
                                    </td>
                                </tr>
                            `;
        }).join('')}
                    </tbody>
                </table>
            </div>
        `;
    },

    renderAvatarsTab(comp, filters, resolveTribeDisplay) {
        const viewport = document.getElementById('report-viewport');
        if (!viewport) return;

        let avatars = Array.from(comp.avatarStatsMap.values());
        avatars = applySort(avatars, filters.sortMode, a => a.games, a => a.wins, a => a.picks, a => a.name);

        if (avatars.length === 0) {
            viewport.innerHTML = `<div class="text-xs text-slate-400 italic p-8 text-center">No Commander Avatar data available in the loaded matches.</div>`;
            return;
        }

        const topMatrixAvatars = [...avatars].sort((a, b) => b.picks - a.picks).slice(0, 8);

        viewport.innerHTML = `
            <div class="flex flex-col gap-6">
                <!-- Avatar Leaderboard -->
                <div class="overflow-x-auto">
                    <h3 class="text-xs font-black text-amber-400 uppercase tracking-wider mb-2">👑 Commander Avatar Leaderboard</h3>
                    <table class="w-full text-left border-collapse text-xs">
                        <thead>
                            <tr class="border-b border-slate-800 text-[10px] font-black uppercase tracking-wider text-slate-400">
                                <th class="py-2 px-2">Commander Avatar</th>
                                <th class="py-2 px-2 text-center">Meta Share</th>
                                <th class="py-2 px-2 text-center">Win Rate</th>
                                <th class="py-2 px-2 text-center">Went 1st WR</th>
                                <th class="py-2 px-2 text-center">Went 2nd WR</th>
                                <th class="py-2 px-2 text-center">Avg Match Turns</th>
                            </tr>
                        </thead>
                        <tbody class="divide-y divide-slate-800/60">
                            ${avatars.map(av => {
            const wr = av.games > 0 ? av.wins / av.games : 0;
            const cls = getWinRateColorClass(wr, av.games);
            const share = comp.totalDecks > 0 ? ((av.picks / comp.totalDecks) * 100).toFixed(1) : '0.0';
            const avgT = av.picks > 0 ? (av.turnsSum / av.picks).toFixed(1) : '—';
            return `
                                    <tr class="hover:bg-slate-900/60">
                                        <td class="py-2 px-2">
                                            <div class="flex items-center gap-2">
                                                <span class="text-base">👑</span>
                                                <div>
                                                    <button type="button" data-inspect-card="${escapeHtml(av.cardId)}" data-inspect-version="${av.version}" class="font-bold text-amber-300 hover:underline">${escapeHtml(av.name)}</button>
                                                    <span class="text-[10px] font-mono text-indigo-300 ml-1">v${av.version}</span>
                                                    <div class="text-[10px] text-slate-400">${escapeHtml(resolveTribeDisplay(av.tribe))}</div>
                                                </div>
                                            </div>
                                        </td>
                                        <td class="py-2 px-2 text-center">
                                            <div class="font-bold text-white">${share}%</div>
                                            <div class="text-[10px] text-slate-500">${av.picks} picks (${av.mirrors} mir)</div>
                                        </td>
                                        <td class="py-2 px-2 text-center">
                                            <div class="inline-flex flex-col items-center px-2.5 py-1 rounded-lg border ${cls} min-w-[74px]">
                                                <span class="font-black">${formatPct(av.wins, av.games)}</span>
                                                <span class="text-[9px] font-mono opacity-80">${av.wins}W-${av.games - av.wins}L</span>
                                            </div>
                                        </td>
                                        <td class="py-2 px-2 text-center font-mono text-amber-300">${formatPct(av.firstWins, av.firstGames)}</td>
                                        <td class="py-2 px-2 text-center font-mono text-sky-300">${formatPct(av.secondWins, av.secondGames)}</td>
                                        <td class="py-2 px-2 text-center font-mono text-slate-300">${avgT}</td>
                                    </tr>
                                `;
        }).join('')}
                        </tbody>
                    </table>
                </div>

                <!-- 2D Head-to-Head Matchup Matrix -->
                <div class="overflow-x-auto border-t border-slate-800 pt-4">
                    <h3 class="text-xs font-black text-sky-400 uppercase tracking-wider mb-1">⚔️ Head-to-Head Matchup Matrix (Row WR% vs Column)</h3>
                    <p class="text-[11px] text-slate-400 mb-3">Showing top ${topMatrixAvatars.length} most-played Commander Avatar versions.</p>
                    <table class="w-full text-center border-collapse text-[11px]">
                        <thead>
                            <tr>
                                <th class="p-2 text-left text-[10px] text-slate-500 uppercase border border-slate-800 bg-slate-950/60">Row \\ Opponent</th>
                                ${topMatrixAvatars.map(col => `
                                    <th class="p-2 border border-slate-800 bg-slate-900/70 text-amber-300 font-bold max-w-[110px] truncate" title="${escapeHtml(col.name)} v${col.version}">
                                        ${escapeHtml(col.name)} <span class="text-[9px] font-mono text-indigo-300">v${col.version}</span>
                                    </th>
                                `).join('')}
                            </tr>
                        </thead>
                        <tbody>
                            ${topMatrixAvatars.map(row => `
                                <tr>
                                    <td class="p-2 text-left border border-slate-800 bg-slate-900/70 font-bold text-amber-300 whitespace-nowrap">
                                        ${escapeHtml(row.name)} <span class="text-[9px] font-mono text-indigo-300">v${row.version}</span>
                                    </td>
                                    ${topMatrixAvatars.map(col => {
            if (row.key === col.key) {
                return `<td class="p-2 border border-slate-800 bg-slate-950/80 text-slate-500 font-mono text-[10px]">Mirror (${row.mirrors})</td>`;
            }
            const cell = comp.matchupMatrixMap.get(`${row.key}||${col.key}`);
            if (!cell || cell.games === 0) {
                return `<td class="p-2 border border-slate-800 text-slate-600">—</td>`;
            }
            const wr = cell.wins / cell.games;
            const cls = getWinRateColorClass(wr, cell.games);
            return `
                                            <td class="p-2 border border-slate-800 ${cls}">
                                                <div class="font-black">${(wr * 100).toFixed(0)}%</div>
                                                <div class="text-[9px] font-mono opacity-80">${cell.wins}-${cell.games - cell.wins}</div>
                                            </td>
                                        `;
        }).join('')}
                                </tr>
                            `).join('')}
                        </tbody>
                    </table>
                </div>
            </div>
        `;
    },

    renderSynergyAndLedgerTab(topSynergies, recentMatches, minPairedGames, resolveCardNameAndVersion) {
        const viewport = document.getElementById('report-viewport');
        if (!viewport) return;

        viewport.innerHTML = `
            <div class="grid grid-cols-1 xl:grid-cols-2 gap-6">
                <!-- Synergy Lift Table -->
                <div class="flex flex-col gap-2">
                    <h3 class="text-xs font-black text-fuchsia-400 uppercase tracking-wider">🔗 Top Co-Occurring Card Synergies (${minPairedGames}+ Paired Games)</h3>
                    <p class="text-[11px] text-slate-400 mb-1">Highlights card pairs whose combined Win Rate outperforms the average individual Win Rate of both cards.</p>
                    ${topSynergies.length === 0 ? `<div class="text-xs text-slate-500 italic p-6 border border-dashed border-slate-800 rounded-xl text-center">Need more multi-game deck pairs (${minPairedGames}+ games) to compute synergy lift.</div>` : `
                        <div class="overflow-x-auto">
                            <table class="w-full text-left border-collapse text-xs">
                                <thead>
                                    <tr class="border-b border-slate-800 text-[10px] font-black uppercase text-slate-400">
                                        <th class="py-2 px-2">Card Pair</th>
                                        <th class="py-2 px-2 text-center">Pair WR%</th>
                                        <th class="py-2 px-2 text-center">Baseline</th>
                                        <th class="py-2 px-2 text-center">Synergy Lift</th>
                                    </tr>
                                </thead>
                                <tbody class="divide-y divide-slate-800/60">
                                    ${topSynergies.map(s => `
                                        <tr class="hover:bg-slate-900/60">
                                            <td class="py-2 px-2">
                                                <div class="font-bold text-amber-300">${escapeHtml(s.cA.name)} <span class="text-[9px] font-mono text-indigo-300">v${s.cA.version}</span></div>
                                                <div class="font-bold text-sky-300">+ ${escapeHtml(s.cB.name)} <span class="text-[9px] font-mono text-indigo-300">v${s.cB.version}</span></div>
                                            </td>
                                            <td class="py-2 px-2 text-center">
                                                <div class="font-black text-white">${(s.pairWr * 100).toFixed(1)}%</div>
                                                <div class="text-[9px] font-mono text-slate-400">${s.wins}W-${s.games - s.wins}L</div>
                                            </td>
                                            <td class="py-2 px-2 text-center font-mono text-slate-400">${(s.expectedWr * 100).toFixed(1)}%</td>
                                            <td class="py-2 px-2 text-center">
                                                <span class="px-2 py-0.5 rounded font-mono font-black text-[11px] ${s.lift >= 0 ? 'bg-emerald-950 text-emerald-300 border border-emerald-700/50' : 'bg-rose-950 text-rose-300 border border-rose-700/50'}">
                                                    ${s.lift >= 0 ? '+' : ''}${(s.lift * 100).toFixed(1)}%
                                                </span>
                                            </td>
                                        </tr>
                                    `).join('')}
                                </tbody>
                            </table>
                        </div>
                    `}
                </div>

                <!-- Recent Match Record Ledger -->
                <div class="flex flex-col gap-2">
                    <h3 class="text-xs font-black text-emerald-400 uppercase tracking-wider">📜 Recent Match Records (Latest ${recentMatches.length})</h3>
                    <p class="text-[11px] text-slate-400 mb-1">Click a match row to expand both players' version-pinned 41-card original decks.</p>
                    <div class="flex flex-col gap-2 max-h-[540px] overflow-y-auto pr-1">
                        ${recentMatches.map(m => {
            const p1 = m.players?.player1 || {};
            const p2 = m.players?.player2 || {};
            const av1 = resolveCardNameAndVersion(p1.avatarKey);
            const av2 = resolveCardNameAndVersion(p2.avatarKey);
            const dateStr = m.endedAt
                ? new Date(m.endedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
                : '';

            const formatAiBadge = (p) => {
                if (!p?.isAI && !p?.aiDifficulty && !p?.aiProfile) return '';
                const parts = [p.aiDifficulty, p.aiProfile].filter(Boolean);
                if (p.aiBudgetMs) parts.push(`${p.aiBudgetMs}ms`);
                const label = parts.length > 0 ? parts.join(' • ') : 'AI';
                return `<span class="ml-1 px-1.5 py-0.5 rounded bg-indigo-950/90 border border-indigo-700/60 text-indigo-300 font-mono text-[9px] font-bold">🤖 ${escapeHtml(label)}</span>`;
            };

            const renderDeckList = (deckObj) => Object.entries(deckObj || {})
                .map(([k, cnt]) => {
                    const meta = resolveCardNameAndVersion(k);
                    return `<span class="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-slate-950 border border-slate-800 text-[10px]">
                                        <strong class="text-amber-400">${cnt}x</strong>
                                        <span class="text-slate-200">${escapeHtml(meta.name)}</span>
                                        <span class="font-mono text-[9px] text-indigo-400">v${meta.version}</span>
                                    </span>`;
                }).join(' ');

            return `
                                <details class="bg-slate-900/70 border border-slate-800 rounded-xl p-2.5 group">
                                    <summary class="cursor-pointer list-none flex flex-wrap items-center justify-between gap-2 text-xs">
                                        <div class="flex flex-wrap items-center gap-1.5">
                                            <span class="font-bold ${p1.won ? 'text-emerald-300' : 'text-slate-300'}">${p1.won ? '🏆 ' : ''}${escapeHtml(p1.username || 'P1')} (${escapeHtml(av1.name)})</span>${formatAiBadge(p1)}
                                            <span class="text-slate-500 font-black text-[10px] mx-0.5">VS</span>
                                            <span class="font-bold ${p2.won ? 'text-emerald-300' : 'text-slate-300'}">${p2.won ? '🏆 ' : ''}${escapeHtml(p2.username || 'P2')} (${escapeHtml(av2.name)})</span>${formatAiBadge(p2)}
                                        </div>
                                        <div class="text-[10px] text-slate-400 font-mono">
                                            ${escapeHtml(m.queueType || 'pvp')} • T${m.totalTurns || 1} • ${escapeHtml(m.endReason || 'done')} • ${escapeHtml(dateStr)}
                                        </div>
                                    </summary>
                                    <div class="mt-2.5 pt-2.5 border-t border-slate-800 flex flex-col gap-2">
                                        <div>
                                            <div class="text-[10px] font-black text-slate-400 uppercase mb-1">${escapeHtml(p1.username || 'Player 1')} Original Deck</div>
                                            <div class="flex flex-wrap gap-1">${renderDeckList(p1.deck)}</div>
                                        </div>
                                        <div>
                                            <div class="text-[10px] font-black text-slate-400 uppercase mb-1">${escapeHtml(p2.username || 'Player 2')} Original Deck</div>
                                            <div class="flex flex-wrap gap-1">${renderDeckList(p2.deck)}</div>
                                        </div>
                                    </div>
                                </details>
                            `;
        }).join('')}
                    </div>
                </div>
            </div>
        `;
    },

    openDiffModalLoading(titleText) {
        const modal = document.getElementById('version-diff-modal');
        const body = document.getElementById('diff-modal-body');
        const titleEl = document.getElementById('diff-modal-title');
        if (titleEl) titleEl.textContent = titleText;
        if (body) body.innerHTML = `<div class="text-slate-400 italic p-4 text-center">Fetching immutable snapshots from Firestore...</div>`;
        if (modal) {
            modal.classList.remove('hidden');
            modal.classList.add('flex');
        }
    },

    renderDiffModalContent({ changes, verA, verB, missingSnapshots = false }) {
        const body = document.getElementById('diff-modal-body');
        if (!body) return;

        if (missingSnapshots) {
            body.innerHTML = `<div class="text-amber-300 p-4 rounded-xl bg-amber-950/40 border border-amber-700/50">Historical snapshot files for v${verA} or v${verB} were not found in storage (only live version metadata is available).</div>`;
            return;
        }

        body.innerHTML = changes.length === 0
            ? `<div class="p-4 rounded-xl bg-slate-950 border border-slate-800 text-slate-300">No top-level stat differences found between v${verA} and v${verB} (likely a transitive sub-ability logic update).</div>`
            : changes.map(ch => `
                <div class="p-3 rounded-xl bg-slate-950 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <span class="font-black text-slate-300 uppercase text-[10px] tracking-wider">${escapeHtml(ch.label)}</span>
                    <div class="flex items-center gap-2 font-mono text-xs">
                        <span class="px-2 py-0.5 rounded bg-rose-950/60 text-rose-300 border border-rose-800/50">${escapeHtml(ch.before)}</span>
                        <span class="text-slate-500">→</span>
                        <span class="px-2 py-0.5 rounded bg-emerald-950/60 text-emerald-300 border border-emerald-800/50">${escapeHtml(ch.after)}</span>
                    </div>
                </div>
            `).join('');
    },

    closeDiffModal() {
        const modal = document.getElementById('version-diff-modal');
        if (!modal) return;
        modal.classList.add('hidden');
        modal.classList.remove('flex');
    }
};