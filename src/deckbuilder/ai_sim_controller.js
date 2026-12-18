/**
 * src/deckbuilder/ai_sim_controller.js
 * Orchestrates multi-worker (1..5 threads) HARD AI-vs-AI deck benchmarking in Deckbuilder.
 *
 * Features:
 * - Single-opponent or Random-without-replacement opponent deck & AI profile gauntlets
 *   (including mirrors), paired as 2 games (P1 + P2) per drawn matchup and cut off at
 *   the user's chosen match count.
 * - Smooth per-turn estimated progress bar & dynamic ETA countdown.
 * - Live incremental logging: each finished match immediately uploads to global
 *   Firestore `match_records` (`queueType: "self_play"`) and updates flat `aiBenchmark`
 *   metadata on the active deck so aborted runs remain accessible.
 * - Empirical-Bayes seat & profile calibration against historical `HARD` `self_play`
 *   statistics + exact Bayesian Beta-Binomial confidence (`P(theta > mu_0 | W, L)`),
 *   excluding draws/turn-cap games from win-rate confidence.
 */

import {
  fetchMatchRecords,
  saveMatchRecordDirect,
  saveDeckBenchmarkMetadata
} from '../firebase.js';
import { showToast } from '../ui.js';

const MAX_ALLOWED_WORKERS = 5;
const DEFAULT_TIME_BUDGET_MS = 500;
const MAX_TURNS_PER_GAME = 25;
const PRIOR_PSEUDOCOUNTS = 6;
const RANDOM_DECK_VALUE = '__RANDOM__';
const RANDOM_PROFILE_VALUE = 'RANDOM';
const CONCRETE_PROFILES = ['BALANCED', 'AGGRO', 'CONTROL'];

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatClockDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    return `${hrs}h ${mins % 60}m`;
  }
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

/**
 * Seeded Mulberry32 PRNG + Fisher-Yates bag sampler without replacement.
 * Draws every item once in random order before reshuffling a fresh pass.
 */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createWithoutReplacementBag(items, rng) {
  let bag = [];
  const refill = () => {
    bag = [...items];
    for (let i = bag.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = bag[i];
      bag[i] = bag[j];
      bag[j] = tmp;
    }
  };
  return () => {
    if (bag.length === 0) refill();
    return bag.pop();
  };
}

/**
 * Computes a deterministic version-aware signature for a 41-card deck so the UI
 * can detect if cards or card versions changed after the last stored benchmark.
 */
export function computeDeckSignature(avatar, cards = []) {
  if (!avatar) return '';
  const avPart = `${avatar.id}@v${Number(avatar.version) || 1}`;
  const counts = new Map();
  for (const c of cards) {
    if (!c?.id) continue;
    const key = `${c.id}@v${Number(c.version) || 1}`;
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const cardsPart = [...counts.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([k, n]) => `${k}:${n}`)
    .join(',');
  return `${avPart}|${cardsPart}`;
}

/**
 * Exact log-space computation of `P(theta > mu0 | W, L)` where `theta ~ Beta(W + 1, L + 1)`.
 * Using the Beta-Binomial identity for integer parameters:
 *   `1 - I_{mu0}(W + 1, L + 1) = sum_{k = 0}^{W} C(N + 1, k) * mu0^k * (1 - mu0)^(N + 1 - k)`
 * where `N = W + L` (draws excluded).
 */
export function computeBayesianConfidenceStronger(wins, losses, baselineMu = 0.5) {
  const W = Math.max(0, Math.floor(Number(wins) || 0));
  const L = Math.max(0, Math.floor(Number(losses) || 0));
  const N = W + L;
  if (N === 0) return 0.5;

  const mu = Math.min(0.999, Math.max(0.001, Number(baselineMu) || 0.5));
  const M = N + 1;

  const logFact = new Float64Array(M + 1);
  for (let i = 2; i <= M; i++) {
    logFact[i] = logFact[i - 1] + Math.log(i);
  }

  const logMu = Math.log(mu);
  const logOneMinusMu = Math.log(1 - mu);

  const logTerms = new Float64Array(W + 1);
  let maxLog = -Infinity;
  for (let k = 0; k <= W; k++) {
    const logBinom = logFact[M] - logFact[k] - logFact[M - k];
    const val = logBinom + (k * logMu) + ((M - k) * logOneMinusMu);
    logTerms[k] = val;
    if (val > maxLog) maxLog = val;
  }

  let sumExp = 0;
  for (let k = 0; k <= W; k++) {
    sumExp += Math.exp(logTerms[k] - maxLog);
  }

  const prob = Math.exp(maxLog) * sumExp;
  return Math.min(1, Math.max(0, prob));
}

/**
 * Calibrates expected 1st-player (`p1`) and 2nd-player (`p2`) win rates for
 * `(alphaProfile vs betaProfile)` at `HARD` difficulty from historical `self_play` records.
 */
export function computeHistoricalBaseline(selfPlayRecords, alphaProfile, betaProfile) {
  const profA = String(alphaProfile || 'BALANCED').toUpperCase();
  const profB = String(betaProfile || 'BALANCED').toUpperCase();

  let globalGames = 0;
  let globalFirstWins = 0;

  let pairFirstGames = 0;
  let pairFirstWins = 0;

  let pairSecondGames = 0;
  let pairSecondWins = 0;

  for (const rec of selfPlayRecords || []) {
    if (!rec || rec.queueType !== 'self_play') continue;
    if (rec.winnerSlot !== 'player1' && rec.winnerSlot !== 'player2') continue;
    if ((Number(rec.totalTurns) || 0) < 2) continue;

    const firstSlot = rec.firstPlayerSlot === 'player2' ? 'player2' : 'player1';
    const secondSlot = firstSlot === 'player1' ? 'player2' : 'player1';
    const pFirst = rec.players?.[firstSlot];
    const pSecond = rec.players?.[secondSlot];
    if (!pFirst || !pSecond) continue;

    const diff1 = String(pFirst.aiDifficulty || 'HARD').toUpperCase();
    const diff2 = String(pSecond.aiDifficulty || 'HARD').toUpperCase();
    if (diff1 !== 'HARD' || diff2 !== 'HARD') continue;

    const firstWon = rec.winnerSlot === firstSlot;
    globalGames++;
    if (firstWon) globalFirstWins++;

    const firstProf = String(pFirst.aiProfile || 'BALANCED').toUpperCase();
    const secondProf = String(pSecond.aiProfile || 'BALANCED').toUpperCase();

    if (firstProf === profA && secondProf === profB) {
      pairFirstGames++;
      if (firstWon) pairFirstWins++;
    }
    if (firstProf === profB && secondProf === profA) {
      pairSecondGames++;
      if (!firstWon) pairSecondWins++;
    }
  }

  const globalP1 = (globalFirstWins + 2) / (globalGames + 4);
  const globalP2 = 1 - globalP1;

  const p1 = (pairFirstWins + (PRIOR_PSEUDOCOUNTS * globalP1)) / (pairFirstGames + PRIOR_PSEUDOCOUNTS);
  const p2 = (pairSecondWins + (PRIOR_PSEUDOCOUNTS * globalP2)) / (pairSecondGames + PRIOR_PSEUDOCOUNTS);

  const pairSampleSize = pairFirstGames + pairSecondGames;
  const source = pairSampleSize >= 10
    ? 'profile_pair'
    : (globalGames >= 5 ? 'global_self_play' : 'neutral_50');

  return {
    p1,
    p2,
    globalP1,
    globalGames,
    pairFirstGames,
    pairSecondGames,
    pairSampleSize,
    source
  };
}

/**
 * Builds a lookup table of `(p1, p2)` baselines for `alphaProfile` against all three
 * concrete opponent AI profiles (`BALANCED`, `AGGRO`, `CONTROL`) plus an equal-weighted average.
 */
function buildProfileBaselineTable(selfPlayRecords, alphaProfile) {
  const byProfile = {};
  let avgP1 = 0;
  let avgP2 = 0;
  let globalP1 = 0.5;
  let totalPairSamples = 0;
  let globalGames = 0;

  for (const prof of CONCRETE_PROFILES) {
    const b = computeHistoricalBaseline(selfPlayRecords, alphaProfile, prof);
    byProfile[prof] = b;
    avgP1 += b.p1 / CONCRETE_PROFILES.length;
    avgP2 += b.p2 / CONCRETE_PROFILES.length;
    globalP1 = b.globalP1;
    totalPairSamples += b.pairSampleSize;
    globalGames = Math.max(globalGames, b.globalGames);
  }

  return {
    byProfile,
    average: {
      p1: avgP1,
      p2: avgP2,
      globalP1,
      globalGames,
      pairSampleSize: totalPairSamples,
      source: totalPairSamples >= 15
        ? 'profile_mix'
        : (globalGames >= 5 ? 'global_self_play' : 'neutral_50')
    }
  };
}

export function initDeckbuilderAISim(bridge) {
  const defaultHardwareWorkers = typeof navigator !== 'undefined' && navigator.hardwareConcurrency
    ? Math.min(MAX_ALLOWED_WORKERS, Math.max(1, navigator.hardwareConcurrency - 1))
    : 3;

  const state = {
    isRunning: false,
    workers: [],
    inFlightTurns: new Map(), // gameIndex -> { turnNumber, maxTurns }
    jobsByIndex: new Map(),   // gameIndex -> scheduled job metadata
    timerInterval: null,
    runStartedWallMs: 0,
    activeSummary: null,
    activeOwner: '',
    activeDeckKey: '',
    baselineTable: null,
    metadataFlushPromise: null,
    pendingMetadataSnapshot: null
  };

  const workerInput = document.getElementById('ai-sim-worker-count');
  if (workerInput) {
    const savedWorkers = parseInt(localStorage.getItem('henchies_ai_sim_workers'), 10);
    workerInput.value = String(
      Number.isFinite(savedWorkers)
        ? Math.min(MAX_ALLOWED_WORKERS, Math.max(1, savedWorkers))
        : defaultHardwareWorkers
    );
  }

  const alphaProfSelect = document.getElementById('ai-sim-alpha-profile');
  const betaProfSelect = document.getElementById('ai-sim-beta-profile');
  if (alphaProfSelect && localStorage.getItem('henchies_ai_sim_alpha_prof')) {
    alphaProfSelect.value = localStorage.getItem('henchies_ai_sim_alpha_prof');
  }
  if (betaProfSelect && localStorage.getItem('henchies_ai_sim_beta_prof')) {
    const savedBetaProf = localStorage.getItem('henchies_ai_sim_beta_prof');
    if ([RANDOM_PROFILE_VALUE, ...CONCRETE_PROFILES].includes(savedBetaProf)) {
      betaProfSelect.value = savedBetaProf;
    }
  }

  window.addEventListener('beforeunload', (e) => {
    if (!state.isRunning) return;
    e.preventDefault();
    e.returnValue = '';
  });

  function queueMetadataPersist(owner, deckName, summary) {
    state.pendingMetadataSnapshot = {
      owner,
      deckName,
      summary: JSON.parse(JSON.stringify(summary))
    };
    bridge.onBenchmarkUpdated?.(deckName, state.pendingMetadataSnapshot.summary);

    if (state.metadataFlushPromise) return state.metadataFlushPromise;

    const drain = async () => {
      while (state.pendingMetadataSnapshot) {
        const next = state.pendingMetadataSnapshot;
        state.pendingMetadataSnapshot = null;
        await saveDeckBenchmarkMetadata(next.owner, next.deckName, next.summary);
      }
    };

    state.metadataFlushPromise = drain().finally(() => {
      state.metadataFlushPromise = null;
    });
    return state.metadataFlushPromise;
  }

  function normalizeEvenMatchCount(showNotice = false) {
    const input = document.getElementById('ai-sim-match-count');
    if (!input) return 10;
    let val = parseInt(input.value, 10);
    if (!Number.isFinite(val) || val < 2) val = 2;
    if (val > 200) val = 200;
    if (val % 2 !== 0) {
      val += 1;
      if (showNotice) {
        showToast(`Rounded match count to ${val} so 50% are played going 1st and 50% going 2nd.`, 'info');
      }
    }
    input.value = String(val);
    return val;
  }

  function normalizeWorkerCount() {
    const input = document.getElementById('ai-sim-worker-count');
    if (!input) return 1;
    let val = parseInt(input.value, 10);
    if (!Number.isFinite(val) || val < 1) val = 1;
    if (val > MAX_ALLOWED_WORKERS) val = MAX_ALLOWED_WORKERS;
    input.value = String(val);
    localStorage.setItem('henchies_ai_sim_workers', String(val));
    return val;
  }

  function syncControlsUI() {
    const activeSnap = bridge.getActiveDeckSnapshot();
    const allDecks = bridge.getAllDecks() || [];
    const validOpponentDecks = allDecks.filter(d => Array.isArray(d.deckData) && d.deckData.length === 41);

    // Populate Green Deck Alpha selector & keep it two-way synced with Deckbuilder
    const alphaSelect = document.getElementById('ai-sim-alpha-deck');
    if (alphaSelect && !state.isRunning) {
      const optionsHtml = [];
      const hasSavedMatch = Boolean(
        activeSnap.currentEditingId &&
        allDecks.some(d => d.name === activeSnap.currentEditingId)
      );

      if (!hasSavedMatch) {
        const avLabel = activeSnap.avatar ? ` — ${activeSnap.avatar.name}` : ' — No Avatar';
        const cardTotal = (activeSnap.avatar ? 1 : 0) + (activeSnap.cards?.length || 0);
        optionsHtml.push(
          `<option value="__UNSAVED__">✏️ [Unsaved] ${escapeHtml(activeSnap.deckName || 'Untitled Deck')}${escapeHtml(avLabel)} (${cardTotal}/41)</option>`
        );
      }

      allDecks.forEach(d => {
        const count = Array.isArray(d.deckData) ? d.deckData.length : 0;
        const avName = bridge.resolveDeckAvatarName?.(d.deckData) || 'Avatar';
        const countTag = count === 41 ? '' : ` (${count}/41)`;
        optionsHtml.push(
          `<option value="${escapeHtml(d.name)}">${escapeHtml(d.name)} — ${escapeHtml(avName)}${countTag}</option>`
        );
      });

      alphaSelect.innerHTML = optionsHtml.join('');
      alphaSelect.value = hasSavedMatch ? activeSnap.currentEditingId : '__UNSAVED__';
    }

    const alphaStatus = document.getElementById('ai-sim-alpha-status');
    if (alphaStatus) {
      if (activeSnap.validation?.valid) {
        alphaStatus.textContent = '41/41 Valid';
        alphaStatus.className = 'text-[10px] font-black px-2 py-0.5 rounded bg-emerald-950/80 border border-emerald-500/40 text-emerald-300';
      } else {
        alphaStatus.textContent = 'Incomplete Deck';
        alphaStatus.className = 'text-[10px] font-black px-2 py-0.5 rounded bg-amber-950/80 border border-amber-500/40 text-amber-300';
      }
    }

    // Populate Opponent Deck selector (🎲 Random without replacement + all valid 41-card saved decks)
    const oppSelect = document.getElementById('ai-sim-opponent-deck');
    if (oppSelect && !state.isRunning) {
      const prevChoice = oppSelect.value || localStorage.getItem('henchies_ai_sim_opp_deck') || '';
      if (validOpponentDecks.length === 0) {
        oppSelect.innerHTML = `<option value="">Save a 41-card deck first...</option>`;
      } else {
        const randomOpt = `<option value="${RANDOM_DECK_VALUE}">🎲 Random (All ${validOpponentDecks.length} Saved Deck${validOpponentDecks.length === 1 ? '' : 's'})</option>`;
        const deckOpts = validOpponentDecks.map(d => {
          const avName = bridge.resolveDeckAvatarName?.(d.deckData) || 'Avatar';
          const isSelf = d.name === activeSnap.deckName ? ' (Mirror)' : '';
          return `<option value="${escapeHtml(d.name)}">${escapeHtml(d.name)} — ${escapeHtml(avName)}${isSelf}</option>`;
        }).join('');

        oppSelect.innerHTML = randomOpt + deckOpts;

        if (prevChoice === RANDOM_DECK_VALUE || (prevChoice && validOpponentDecks.some(d => d.name === prevChoice))) {
          oppSelect.value = prevChoice;
        } else {
          const nonSelf = validOpponentDecks.find(d => d.name !== activeSnap.deckName);
          oppSelect.value = (nonSelf || validOpponentDecks[0]).name;
        }
      }
    }

    const controlIds = [
      'ai-sim-alpha-deck',
      'ai-sim-alpha-profile',
      'ai-sim-opponent-deck',
      'ai-sim-beta-profile',
      'ai-sim-match-count',
      'ai-sim-worker-count'
    ];
    controlIds.forEach(id => {
      const el = document.getElementById(id);
      if (el) el.disabled = state.isRunning;
    });

    bridge.onRunStateChange?.(state.isRunning, state.activeSummary);

    const startBtn = document.getElementById('btn-start-ai-sim');
    const abortBtn = document.getElementById('btn-abort-ai-sim');
    const warningBanner = document.getElementById('ai-sim-active-warning');
    const progressWrap = document.getElementById('ai-sim-progress-wrapper');

    if (startBtn) {
      startBtn.classList.toggle('hidden', state.isRunning);
      startBtn.disabled = state.isRunning || !activeSnap.validation?.valid || validOpponentDecks.length === 0;
    }
    if (abortBtn) abortBtn.classList.toggle('hidden', !state.isRunning);
    if (warningBanner) warningBanner.classList.toggle('hidden', !state.isRunning);
    if (progressWrap) progressWrap.classList.toggle('hidden', !state.isRunning);

    const summaryToDisplay = (state.isRunning && state.activeSummary)
      ? state.activeSummary
      : (activeSnap.existingBenchmark || null);

    renderBenchmarkResults(summaryToDisplay, activeSnap);
  }

  function updateProgressBarUI() {
    if (!state.isRunning || !state.activeSummary) return;

    const sum = state.activeSummary;
    const target = Math.max(2, sum.targetMatches || 2);
    const completed = sum.completedMatches || 0;
    const avgTurns = completed > 0 ? Math.max(4, sum.totalTurns / completed) : 11;

    let fractionalInFlight = 0;
    const activeTurnLabels = [];
    for (const info of state.inFlightTurns.values()) {
      const frac = Math.min(0.92, (info.turnNumber || 1) / avgTurns);
      fractionalInFlight += frac;
      activeTurnLabels.push(`T${info.turnNumber || 1}`);
    }

    const effectiveDone = Math.min(target, completed + fractionalInFlight);
    const pct = Math.min(99.5, Math.max(1, (effectiveDone / target) * 100));
    const elapsedMs = Date.now() - state.runStartedWallMs;
    const estRemainingMs = effectiveDone >= 0.35
      ? (elapsedMs * ((target - effectiveDone) / effectiveDone))
      : NaN;

    const barEl = document.getElementById('ai-sim-progress-bar');
    const pctEl = document.getElementById('ai-sim-progress-pct');
    const detailEl = document.getElementById('ai-sim-progress-detail');
    const etaEl = document.getElementById('ai-sim-progress-eta');

    if (barEl) barEl.style.width = `${pct.toFixed(1)}%`;
    if (pctEl) pctEl.textContent = `${pct.toFixed(0)}%`;
    if (detailEl) {
      const workerNote = activeTurnLabels.length > 0
        ? ` • ${activeTurnLabels.length} worker${activeTurnLabels.length === 1 ? '' : 's'} active (${activeTurnLabels.join(', ')})`
        : '';
      detailEl.textContent = `${completed} / ${target} matches finished (${sum.alphaWins}W - ${sum.betaWins}L${sum.draws ? ` - ${sum.draws}D` : ''})${workerNote}`;
    }
    if (etaEl) {
      const etaStr = Number.isFinite(estRemainingMs)
        ? `~${formatClockDuration(estRemainingMs)} remaining`
        : 'Calibrating speed...';
      etaEl.textContent = `Elapsed ${formatClockDuration(elapsedMs)} • ${etaStr}`;
    }

    bridge.onRunStateChange?.(state.isRunning, sum);
  }

  function renderCompactSidebarCard(summary, activeSnap) {
    const miniEl = document.getElementById('deck-ai-sim-mini-summary');
    if (!miniEl) return;

    const isLabOpen = Boolean(bridge.isLabViewActive?.());
    const toggleLabel = isLabOpen ? '🎴 Cards' : '⚔️ AI Lab';
    const handleToggleSubpage = () => {
      if (bridge.isLabViewActive?.()) bridge.openCatalogView?.();
      else bridge.openAILabView?.();
    };

    if (!summary || (summary.completedMatches || 0) === 0) {
      miniEl.innerHTML = `
                <div class="flex items-center justify-between gap-2">
                    <span class="text-[10px] text-slate-400 italic">No AI benchmark logged yet</span>
                    <button type="button" id="btn-jump-ai-sim" class="bg-indigo-600/80 hover:bg-indigo-500 text-white font-bold px-2.5 py-1 rounded text-[10px] border border-indigo-400/30 shadow transition whitespace-nowrap">
                        ${isLabOpen ? '🎴 Back to Cards' : '⚔️ Open AI Lab'}
                    </button>
                </div>
            `;
      miniEl.querySelector('#btn-jump-ai-sim')?.addEventListener('click', handleToggleSubpage);
      return;
    }

    const decided = (summary.alphaWins || 0) + (summary.betaWins || 0);
    const wrStr = decided > 0 ? `${(((summary.alphaWins || 0) / decided) * 100).toFixed(0)}% WR` : 'No decision';
    const h2hConf = summary.confidenceBeatsOpponent ??
      computeBayesianConfidenceStronger(summary.alphaWins || 0, summary.betaWins || 0, summary.headToHeadExpectedWinRate ?? 0.5);
    const profConf = summary.confidenceOutperformsProfile ??
      summary.confidenceAlphaStronger ??
      computeBayesianConfidenceStronger(summary.alphaWins || 0, summary.betaWins || 0, summary.baselineExpectedWinRate ?? 0.5);
    const h2hPct = (h2hConf * 100).toFixed(0);
    const profPct = (profConf * 100).toFixed(0);
    const currentSig = computeDeckSignature(activeSnap.avatar, activeSnap.cards);
    const isStale = Boolean(summary.deckSignature && currentSig && summary.deckSignature !== currentSig);

    const confColor = h2hConf >= 0.65
      ? 'text-emerald-300'
      : (h2hConf <= 0.35 ? 'text-rose-300' : 'text-amber-300');

    miniEl.innerHTML = `
            <div class="flex items-center justify-between gap-2">
                <div class="flex flex-col min-w-0">
                    <div class="flex items-center gap-1.5">
                        <span class="text-[10px] font-black uppercase tracking-wider ${confColor}">⚔️ ${h2hPct}% vs Opp • ${profPct}% vs ${escapeHtml(summary.alphaProfile || 'AI')} Avg</span>
                        ${isStale ? `<span class="text-[9px] px-1 rounded bg-amber-950 text-amber-300 border border-amber-700/50" title="Cards or card versions changed since this benchmark">Edited</span>` : ''}
                    </div>
                    <span class="text-[10px] text-slate-400 truncate">${wrStr} (${summary.alphaWins}W-${summary.betaWins}L) vs ${escapeHtml(summary.betaDeckName || 'Opponent')}</span>
                </div>
                <button type="button" id="btn-jump-ai-sim" class="bg-indigo-600/80 hover:bg-indigo-500 text-white font-bold px-2.5 py-1 rounded text-[10px] border border-indigo-400/30 shadow transition shrink-0">
                    ${toggleLabel}
                </button>
            </div>
        `;
    miniEl.querySelector('#btn-jump-ai-sim')?.addEventListener('click', handleToggleSubpage);
  }

  function renderGauntletBreakdownHtml(summary) {
    const showDeckChips = Boolean(summary.isRandomDeck && summary.deckBreakdown && Object.keys(summary.deckBreakdown).length > 0);
    const showProfChips = Boolean(summary.isRandomProfile && summary.profileBreakdown && Object.keys(summary.profileBreakdown).length > 0);
    if (!showDeckChips && !showProfChips) return '';

    const renderChip = (label, stats, isMirror = false) => {
      const w = stats.wins || 0;
      const l = stats.losses || 0;
      const d = stats.draws || 0;
      const tone = w > l
        ? 'border-emerald-700/60 bg-emerald-950/50 text-emerald-200'
        : (l > w ? 'border-rose-700/60 bg-rose-950/50 text-rose-200' : 'border-slate-700 bg-slate-900 text-slate-300');
      return `
                <span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[10px] font-bold ${tone}">
                    <span>${escapeHtml(label)}${isMirror ? ' <em class="text-slate-400 not-italic">(Mirror)</em>' : ''}</span>
                    <strong class="font-mono">${w}W-${l}L${d ? `-${d}D` : ''}</strong>
                </span>
            `;
    };

    const deckRow = showDeckChips ? `
            <div class="flex flex-wrap items-center gap-1.5">
                <span class="text-[10px] font-black text-slate-400 uppercase tracking-wider mr-1">🎲 Decks Faced:</span>
                ${Object.entries(summary.deckBreakdown)
        .sort((a, b) => ((b[1].wins + b[1].losses + b[1].draws) - (a[1].wins + a[1].losses + a[1].draws)) || a[0].localeCompare(b[0]))
        .map(([dName, st]) => renderChip(dName, st, dName === summary.alphaDeckName))
        .join('')}
            </div>
        ` : '';

    const profRow = showProfChips ? `
            <div class="flex flex-wrap items-center gap-1.5">
                <span class="text-[10px] font-black text-slate-400 uppercase tracking-wider mr-1">🎲 Profiles Faced:</span>
                ${CONCRETE_PROFILES
        .filter(p => summary.profileBreakdown[p])
        .map(p => renderChip(`vs ${p}`, summary.profileBreakdown[p], false))
        .join('')}
            </div>
        ` : '';

    return `
            <div class="p-3 rounded-xl bg-slate-900/60 border border-slate-800 flex flex-col gap-2">
                ${deckRow}
                ${profRow}
            </div>
        `;
  }

  function renderBenchmarkResults(summary, activeSnap) {
    renderCompactSidebarCard(summary, activeSnap);

    const container = document.getElementById('ai-sim-results-container');
    if (!container) return;

    if (!summary || ((summary.completedMatches || 0) === 0 && !state.isRunning)) {
      container.innerHTML = `
                <div class="p-6 rounded-xl bg-slate-950/60 border border-dashed border-slate-800 text-center text-xs text-slate-400">
                    Choose a saved opponent deck (or <strong class="text-rose-300">🎲 Random</strong> across your deck pool), AI profiles, match count, and worker threads above to benchmark <strong class="text-amber-300">${escapeHtml(activeSnap.deckName || 'your deck')}</strong> at <strong class="text-indigo-300">HARD</strong> difficulty.
                    Every matchup is played as a 2-game pair (1st &amp; 2nd seat).
                </div>
            `;
      return;
    }

    const wins = summary.alphaWins || 0;
    const losses = summary.betaWins || 0;
    const draws = summary.draws || 0;
    const decided = wins + losses;
    const rawWr = decided > 0 ? (wins / decided) : null;

    // 1. Head-to-Head Confidence (Seat-balanced ~50% equal-deck baseline, no profile handicap)
    const h2hBaseline = summary.headToHeadExpectedWinRate ?? 0.5;
    const h2hConf = summary.confidenceBeatsOpponent ??
      computeBayesianConfidenceStronger(wins, losses, h2hBaseline);
    const h2hConfPct = (h2hConf * 100).toFixed(1);
    const h2hBasePct = (h2hBaseline * 100).toFixed(1);

    // 2. Historical Profile Baseline Confidence (Outperforms typical <AlphaProfile> AI runs)
    const profBaseline = summary.baselineExpectedWinRate ?? 0.5;
    const profConf = summary.confidenceOutperformsProfile ??
      summary.confidenceAlphaStronger ??
      computeBayesianConfidenceStronger(wins, losses, profBaseline);
    const profConfPct = (profConf * 100).toFixed(1);
    const baselinePct = (profBaseline * 100).toFixed(1);
    const p1BasePct = ((summary.baselineP1Rate ?? 0.5) * 100).toFixed(1);
    const p2BasePct = ((summary.baselineP2Rate ?? 0.5) * 100).toFixed(1);

    const firstGames = summary.alphaFirstGames || 0;
    const firstWins = summary.alphaFirstWins || 0;
    const firstWrStr = firstGames > 0 ? `${((firstWins / firstGames) * 100).toFixed(1)}%` : '—';

    const secondGames = summary.alphaSecondGames || 0;
    const secondWins = summary.alphaSecondWins || 0;
    const secondWrStr = secondGames > 0 ? `${((secondWins / secondGames) * 100).toFixed(1)}%` : '—';

    const avgTurns = summary.completedMatches > 0
      ? (summary.totalTurns / summary.completedMatches).toFixed(1)
      : '—';

    const currentSig = computeDeckSignature(activeSnap.avatar, activeSnap.cards);
    const isStale = !state.isRunning && Boolean(summary.deckSignature && currentSig && summary.deckSignature !== currentSig);

    const targetLabel = summary.isRandomDeck ? 'your saved deck pool' : summary.betaDeckName;
    const getCardTone = (prob) => {
      if (decided >= 2 && prob >= 0.80) {
        return { border: 'border-emerald-500/50 bg-emerald-950/30', text: 'text-emerald-300' };
      }
      if (decided >= 2 && prob <= 0.20) {
        return { border: 'border-rose-500/50 bg-rose-950/30', text: 'text-rose-300' };
      }
      return { border: 'border-slate-700 bg-slate-900/80', text: 'text-amber-300' };
    };

    const h2hTone = getCardTone(h2hConf);
    let h2hSubNote = `Close / inconclusive head-to-head record against ${targetLabel}`;
    if (decided >= 2 && h2hConf >= 0.80) {
      h2hSubNote = `Strong head-to-head evidence that ${summary.alphaDeckName} beats ${targetLabel}`;
    } else if (decided >= 2 && h2hConf <= 0.20) {
      h2hSubNote = summary.isRandomDeck
        ? `${((1 - h2hConf) * 100).toFixed(1)}% confident ${summary.alphaDeckName} wins <50% against your saved deck pool`
        : `${((1 - h2hConf) * 100).toFixed(1)}% confident ${summary.betaDeckName} beats ${summary.alphaDeckName} head-to-head`;
    }

    const profTone = getCardTone(profConf);
    const alphaProfLabel = summary.alphaProfile || 'BALANCED';
    let profSubNote = `Performing in line with the historical ${alphaProfLabel}-piloted average (${baselinePct}% WR)`;
    if (decided >= 2 && profConf >= 0.80) {
      profSubNote = `Wins significantly more often than typical ${alphaProfLabel}-piloted decks in these seats/matchups`;
    } else if (decided >= 2 && profConf <= 0.20) {
      profSubNote = `${((1 - profConf) * 100).toFixed(1)}% confident this run trails the historical ${alphaProfLabel}-piloted average`;
    }

    const h2hHeadline = decided > 0
      ? (summary.isRandomDeck
        ? `${h2hConfPct}% Confident Beats Your Deck Pool`
        : `${h2hConfPct}% Confident Beats "${escapeHtml(summary.betaDeckName)}"`)
      : 'Waiting for first decided match...';

    const profHeadline = decided > 0
      ? `${profConfPct}% Confident Outperforms ${escapeHtml(alphaProfLabel)} Avg`
      : 'Waiting for first decided match...';

    const statusBadge = summary.status === 'running'
      ? `<span class="px-2 py-0.5 rounded bg-indigo-950 text-indigo-300 border border-indigo-500/50 text-[10px] font-black uppercase animate-pulse">Running (${summary.completedMatches}/${summary.targetMatches})</span>`
      : summary.status === 'aborted'
        ? `<span class="px-2 py-0.5 rounded bg-amber-950 text-amber-300 border border-amber-600/50 text-[10px] font-black uppercase">Aborted (${summary.completedMatches}/${summary.targetMatches} Saved)</span>`
        : `<span class="px-2 py-0.5 rounded bg-emerald-950 text-emerald-300 border border-emerald-600/50 text-[10px] font-black uppercase">Completed (${summary.completedMatches} Matches)</span>`;

    const betaProfileDisplay = summary.isRandomProfile ? '🎲 RANDOM PROFILE' : summary.betaProfile;

    const baselineSourceLabel = summary.baselineSource === 'profile_pair'
      ? `${summary.baselineSampleSize} historical HARD ${summary.alphaProfile} vs ${summary.betaProfile} self-play games`
      : summary.baselineSource === 'profile_mix'
        ? `per-match HARD ${summary.alphaProfile} vs sampled profile baselines (${summary.baselineSampleSize} historical games)`
        : summary.baselineSource === 'global_self_play'
          ? `global HARD self-play seat rates (${summary.baselineGlobalGames || 0} games)`
          : 'neutral 50% seat prior (building HARD self-play history)';

    const updatedDateStr = summary.updatedAt
      ? new Date(summary.updatedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
      : '';

    container.innerHTML = `
            <div class="flex flex-col gap-3">
                ${isStale ? `
                    <div class="px-3 py-2 rounded-xl bg-amber-950/60 border border-amber-500/40 text-amber-200 text-xs font-bold flex items-center justify-between gap-2">
                        <span>⚠️ Note: Cards or card versions in "${escapeHtml(activeSnap.deckName)}" have been modified since this benchmark was recorded.</span>
                    </div>
                ` : ''}

                <!-- Series Context Header -->
                <div class="px-3.5 py-2.5 rounded-xl bg-slate-900/90 border border-slate-800 flex flex-wrap items-center justify-between gap-2">
                    <div class="flex flex-wrap items-center gap-2">
                        ${statusBadge}
                        <span class="text-xs font-bold text-slate-400">
                            <strong class="text-emerald-300">${escapeHtml(summary.alphaDeckName)}</strong> (${escapeHtml(summary.alphaProfile)} • HARD)
                            vs
                            <strong class="text-rose-300">${escapeHtml(summary.betaDeckName)}</strong> (${escapeHtml(betaProfileDisplay)} • HARD)
                        </span>
                    </div>
                    <div class="text-[10px] text-slate-400 font-mono flex items-center gap-3">
                        <span>Draws excluded: ${draws}</span>
                        ${updatedDateStr ? `<span>${escapeHtml(updatedDateStr)}</span>` : ''}
                    </div>
                </div>

                <!-- Dual Confidence Comparison Cards -->
                <div class="grid grid-cols-1 xl:grid-cols-2 gap-3">
                    <!-- 1. Direct Head-to-Head vs Opponent / Pool -->
                    <div class="p-4 rounded-xl border ${h2hTone.border} flex flex-col justify-between gap-3">
                        <div class="flex flex-col gap-1">
                            <span class="text-[10px] font-black uppercase tracking-wider text-slate-400">
                                ⚔️ Head-to-Head vs ${summary.isRandomDeck ? 'Your Deck Pool' : 'Opponent Deck'}
                            </span>
                            <div class="text-base sm:text-lg font-black ${h2hTone.text}">
                                ${h2hHeadline}
                            </div>
                            <div class="text-[11px] text-slate-300">${escapeHtml(h2hSubNote)}</div>
                            <div class="text-[10px] text-slate-400 mt-0.5">
                                Actual <strong class="text-white">${rawWr !== null ? `${(rawWr * 100).toFixed(1)}%` : '—'} WR</strong> (${wins}W - ${losses}L)
                                vs <strong class="text-sky-300">${h2hBasePct}% WR</strong> seat-balanced head-to-head baseline (no profile handicap).
                            </div>
                        </div>
                        <div class="flex flex-col gap-1 bg-slate-950/80 p-2.5 rounded-xl border border-slate-800">
                            <div class="flex justify-between text-[10px] font-black uppercase tracking-wider">
                                <span class="text-rose-400">${summary.isRandomDeck ? 'Pool' : 'Opponent'}</span>
                                <span class="text-slate-400">50% Even</span>
                                <span class="text-emerald-400">${escapeHtml(summary.alphaDeckName)}</span>
                            </div>
                            <div class="relative w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                                <div class="absolute left-1/2 top-0 bottom-0 w-0.5 bg-slate-400/60 z-10"></div>
                                <div class="h-full transition-all duration-300 ${h2hConf >= 0.5 ? 'bg-emerald-500' : 'bg-rose-500'}" style="width: ${Math.max(2, h2hConf * 100).toFixed(1)}%"></div>
                            </div>
                        </div>
                    </div>

                    <!-- 2. Relative to Historical AI Profile Baseline -->
                    <div class="p-4 rounded-xl border ${profTone.border} flex flex-col justify-between gap-3">
                        <div class="flex flex-col gap-1">
                            <span class="text-[10px] font-black uppercase tracking-wider text-slate-400">
                                📊 Relative to Historical ${escapeHtml(alphaProfLabel)} AI Baseline
                            </span>
                            <div class="text-base sm:text-lg font-black ${profTone.text}">
                                ${profHeadline}
                            </div>
                            <div class="text-[11px] text-slate-300">${escapeHtml(profSubNote)}</div>
                            <div class="text-[10px] text-slate-400 mt-0.5">
                                Historical ${escapeHtml(alphaProfLabel)} average: <strong class="text-sky-300">${baselinePct}% WR</strong>
                                (1st: ${p1BasePct}%, 2nd: ${p2BasePct}% — ${escapeHtml(baselineSourceLabel)}).
                            </div>
                        </div>
                        <div class="flex flex-col gap-1 bg-slate-950/80 p-2.5 rounded-xl border border-slate-800">
                            <div class="flex justify-between text-[10px] font-black uppercase tracking-wider">
                                <span class="text-rose-400">Below ${escapeHtml(alphaProfLabel)} Avg</span>
                                <span class="text-slate-400">Avg</span>
                                <span class="text-emerald-400">Above ${escapeHtml(alphaProfLabel)} Avg</span>
                            </div>
                            <div class="relative w-full h-2 bg-slate-800 rounded-full overflow-hidden">
                                <div class="absolute left-1/2 top-0 bottom-0 w-0.5 bg-slate-400/60 z-10"></div>
                                <div class="h-full transition-all duration-300 ${profConf >= 0.5 ? 'bg-emerald-500' : 'bg-rose-500'}" style="width: ${Math.max(2, profConf * 100).toFixed(1)}%"></div>
                            </div>
                        </div>
                    </div>
                </div>

                <!-- 4 KPI Breakdown Cards -->
                <div class="grid grid-cols-2 lg:grid-cols-4 gap-2.5">
                    <div class="p-3 rounded-xl bg-slate-900/70 border border-slate-800 flex flex-col justify-between">
                        <span class="text-[10px] font-black text-slate-400 uppercase tracking-wider">Overall Win Rate (Excl. Draws)</span>
                        <div class="flex items-baseline justify-between mt-1">
                            <span class="text-xl font-black text-white">${rawWr !== null ? `${(rawWr * 100).toFixed(1)}%` : '—'}</span>
                            <span class="text-xs font-mono text-slate-300">${wins}W - ${losses}L</span>
                        </div>
                        <span class="text-[10px] text-slate-500 mt-1">${draws} turn-cap/draws • Avg ${avgTurns} turns</span>
                    </div>

                    <div class="p-3 rounded-xl bg-slate-900/70 border border-slate-800 flex flex-col justify-between">
                        <span class="text-[10px] font-black text-amber-400 uppercase tracking-wider">Going 1st (Play Seat)</span>
                        <div class="flex items-baseline justify-between mt-1">
                            <span class="text-xl font-black text-amber-300">${firstWrStr}</span>
                            <span class="text-xs font-mono text-slate-300">${firstWins}W - ${firstGames - firstWins}L</span>
                        </div>
                        <span class="text-[10px] text-slate-500 mt-1">Expected 1st baseline: ${p1BasePct}%${summary.alphaFirstDraws ? ` • ${summary.alphaFirstDraws}D` : ''}</span>
                    </div>

                    <div class="p-3 rounded-xl bg-slate-900/70 border border-slate-800 flex flex-col justify-between">
                        <span class="text-[10px] font-black text-sky-400 uppercase tracking-wider">Going 2nd (Draw + Dummy)</span>
                        <div class="flex items-baseline justify-between mt-1">
                            <span class="text-xl font-black text-sky-300">${secondWrStr}</span>
                            <span class="text-xs font-mono text-slate-300">${secondWins}W - ${secondGames - secondWins}L</span>
                        </div>
                        <span class="text-[10px] text-slate-500 mt-1">Expected 2nd baseline: ${p2BasePct}%${summary.alphaSecondDraws ? ` • ${summary.alphaSecondDraws}D` : ''}</span>
                    </div>

                    <div class="p-3 rounded-xl bg-slate-900/70 border border-slate-800 flex flex-col justify-between">
                        <span class="text-[10px] font-black text-indigo-300 uppercase tracking-wider">Global Self-Play Telemetry</span>
                        <div class="flex items-baseline justify-between mt-1">
                            <span class="text-sm font-black text-emerald-300">✅ Auto-Logged</span>
                            <span class="text-[11px] font-mono text-slate-400">${summary.completedMatches} records</span>
                        </div>
                        <a href="./statistics.html" class="text-[10px] font-bold text-indigo-300 hover:text-indigo-200 hover:underline mt-1">
                            Open Statistics Page →
                        </a>
                    </div>
                </div>

                ${renderGauntletBreakdownHtml(summary)}
            </div>
        `;
  }

  function terminateAllWorkers() {
    for (const w of state.workers) {
      try { w.terminate(); } catch (e) { }
    }
    state.workers = [];
    state.inFlightTurns.clear();
    state.jobsByIndex.clear();
    if (state.timerInterval) {
      clearInterval(state.timerInterval);
      state.timerInterval = null;
    }
  }

  function recomputeSummaryStats(summary, baselineTable) {
    const n1 = summary.alphaFirstGames || 0;
    const n2 = summary.alphaSecondGames || 0;
    const decided = n1 + n2;

    const refBaseline = summary.isRandomProfile
      ? baselineTable.average
      : (baselineTable.byProfile[summary.betaProfile] || baselineTable.average);

    const p1Rate = n1 > 0 && Number.isFinite(summary.expectedFirstWinsSum)
      ? (summary.expectedFirstWinsSum / n1)
      : refBaseline.p1;
    const p2Rate = n2 > 0 && Number.isFinite(summary.expectedSecondWinsSum)
      ? (summary.expectedSecondWinsSum / n2)
      : refBaseline.p2;

    const expectedWr = decided > 0 && Number.isFinite(summary.expectedWinsSum)
      ? (summary.expectedWinsSum / decided)
      : ((p1Rate + p2Rate) / 2);

    // Seat-only equal-deck baseline (exact 50.0% whenever n1 === n2; seat-adjusted mid-pair)
    const globalP1 = baselineTable?.average?.globalP1 ?? 0.5;
    const globalP2 = 1 - globalP1;
    const h2hExpectedWr = decided > 0
      ? (((n1 * globalP1) + (n2 * globalP2)) / decided)
      : 0.5;

    summary.baselineP1Rate = Number(p1Rate.toFixed(4));
    summary.baselineP2Rate = Number(p2Rate.toFixed(4));
    summary.baselineExpectedWinRate = Number(expectedWr.toFixed(4));
    summary.headToHeadExpectedWinRate = Number(h2hExpectedWr.toFixed(4));
    summary.baselineSampleSize = refBaseline.pairSampleSize;
    summary.baselineGlobalGames = refBaseline.globalGames;
    summary.baselineSource = refBaseline.source;

    const wins = summary.alphaWins || 0;
    const losses = summary.betaWins || 0;
    summary.confidenceBeatsOpponent = Number(
      computeBayesianConfidenceStronger(wins, losses, h2hExpectedWr).toFixed(4)
    );
    summary.confidenceOutperformsProfile = Number(
      computeBayesianConfidenceStronger(wins, losses, expectedWr).toFixed(4)
    );
    summary.confidenceAlphaStronger = summary.confidenceBeatsOpponent;
    summary.updatedAt = Date.now();
  }

  async function startSimulation() {
    if (state.isRunning) return;

    const owner = bridge.getDeckOwner();
    if (!owner) {
      showToast('Please sign in with a username before running AI benchmarks.', 'error');
      return;
    }

    const activeSnap = bridge.getActiveDeckSnapshot();
    if (!activeSnap.validation?.valid) {
      showToast(`Cannot benchmark incomplete deck: ${activeSnap.validation?.reason || '41 cards required'}`, 'error');
      return;
    }
    if (!activeSnap.deckName) {
      showToast('Please enter a Deck Name before starting an AI benchmark.', 'error');
      return;
    }

    const oppChoice = document.getElementById('ai-sim-opponent-deck')?.value || '';
    const isRandomDeck = oppChoice === RANDOM_DECK_VALUE;
    const alphaProfile = (document.getElementById('ai-sim-alpha-profile')?.value || 'BALANCED').toUpperCase();
    const betaProfileChoice = (document.getElementById('ai-sim-beta-profile')?.value || 'BALANCED').toUpperCase();
    const isRandomProfile = betaProfileChoice === RANDOM_PROFILE_VALUE;

    const targetMatches = normalizeEvenMatchCount(true);
    const requestedWorkers = normalizeWorkerCount();
    const activeWorkerCount = Math.min(MAX_ALLOWED_WORKERS, requestedWorkers, targetMatches);

    localStorage.setItem('henchies_ai_sim_opp_deck', oppChoice);
    localStorage.setItem('henchies_ai_sim_alpha_prof', alphaProfile);
    localStorage.setItem('henchies_ai_sim_beta_prof', betaProfileChoice);

    // Save the active deck first so it is included in `allDecks` (mirror-eligible in Random Pool)
    const savedOk = await bridge.saveActiveDeckForBenchmark();
    if (!savedOk) {
      showToast('Could not save active deck before starting benchmark.', 'error');
      return;
    }

    const { cardCatalog, abilityCatalog, tribeCatalog } = bridge.getCatalogs();
    const alphaCards = [activeSnap.avatar, ...activeSnap.cards].map(c => {
      const fresh = cardCatalog.find(cat => cat.id === c.id) || c;
      return JSON.parse(JSON.stringify(fresh));
    });

    // Resolve & pre-hydrate candidate opponent deck(s)
    const allDecks = bridge.getAllDecks() || [];
    const rawCandidates = isRandomDeck
      ? allDecks.filter(d => Array.isArray(d.deckData) && d.deckData.length === 41)
      : allDecks.filter(d => d.name === oppChoice && Array.isArray(d.deckData) && d.deckData.length === 41);

    const hydratedOpponentPool = [];
    for (const entry of rawCandidates) {
      const cards = [];
      let missingId = null;
      for (const ref of entry.deckData) {
        const cid = ref?.id || ref;
        const found = cardCatalog.find(cat => cat.id === cid);
        if (!found) {
          missingId = cid;
          break;
        }
        cards.push(JSON.parse(JSON.stringify(found)));
      }
      if (missingId) {
        if (!isRandomDeck) {
          showToast(`Opponent deck "${entry.name}" references a deleted card (${missingId}).`, 'error');
          return;
        }
        console.warn(`[AI-SIM] Skipping "${entry.name}" from random pool (missing card ${missingId}).`);
        continue;
      }
      hydratedOpponentPool.push({
        name: entry.name,
        avatarName: cards.find(c => c.type === 'avatar')?.name || 'Avatar',
        cards
      });
    }

    if (hydratedOpponentPool.length === 0) {
      showToast('Please select or save at least one valid 41-card opponent deck.', 'error');
      return;
    }

    // Fetch pre-run HARD self-play records once for unbiased profile & seat calibration
    let historicalRecords = [];
    try {
      historicalRecords = await fetchMatchRecords({
        queueType: 'self_play',
        includeAI: true,
        aiDifficulty: 'HARD',
        onlyValidForBalance: false,
        maxResults: 1500
      });
    } catch (e) {
      console.warn('[AI-SIM] Historical self_play query fallback to neutral prior:', e);
    }
    const baselineTable = buildProfileBaselineTable(historicalRecords, alphaProfile);
    state.baselineTable = baselineTable;

    const now = Date.now();
    const runId = `DBSIM_${now}_${Math.random().toString(36).slice(2, 6)}`;
    const deckSig = computeDeckSignature(activeSnap.avatar, activeSnap.cards);

    const summaryBetaDeckLabel = isRandomDeck
      ? `Random Pool (${hydratedOpponentPool.length} Decks)`
      : hydratedOpponentPool[0].name;
    const summaryBetaAvatarLabel = isRandomDeck
      ? 'Mixed'
      : hydratedOpponentPool[0].avatarName;

    // Build match queue in 2-game (P1 + P2) pairs, drawing without replacement and cutting off at targetMatches
    const baseSeed = (now ^ 0x5F3759DF) >>> 0;
    const scheduleRng = mulberry32(baseSeed ^ 0x9E3779B9);
    const drawOpponentDeck = createWithoutReplacementBag(hydratedOpponentPool, scheduleRng);
    const drawOpponentProfile = createWithoutReplacementBag(CONCRETE_PROFILES, scheduleRng);

    const pendingJobs = [];
    state.jobsByIndex.clear();
    let currentPairOpp = null;
    let currentPairProf = null;

    for (let idx = 0; idx < targetMatches; idx++) {
      if (idx % 2 === 0) {
        currentPairOpp = isRandomDeck ? drawOpponentDeck() : hydratedOpponentPool[0];
        currentPairProf = isRandomProfile ? drawOpponentProfile() : betaProfileChoice;
      }
      const job = {
        runId,
        gameIndex: idx,
        seed: baseSeed,
        maxTurns: MAX_TURNS_PER_GAME,
        maxActionsPerTurn: 30,
        timeBudgetMs: DEFAULT_TIME_BUDGET_MS,
        alphaGoesFirst: (idx % 2 === 0),
        alphaDeckName: activeSnap.deckName,
        betaDeckName: currentPairOpp.name,
        alphaProfile,
        betaProfile: currentPairProf,
        alphaCards,
        betaCards: currentPairOpp.cards
      };
      pendingJobs.push(job);
      state.jobsByIndex.set(idx, {
        betaDeckName: job.betaDeckName,
        betaProfile: job.betaProfile,
        alphaGoesFirst: job.alphaGoesFirst
      });
    }

    state.isRunning = true;
    state.runStartedWallMs = now;
    state.activeOwner = owner;
    state.activeDeckKey = activeSnap.deckName;
    state.activeSummary = {
      runId,
      status: 'running',
      startedAt: now,
      updatedAt: now,
      deckSignature: deckSig,
      alphaDeckName: activeSnap.deckName,
      betaDeckName: summaryBetaDeckLabel,
      alphaAvatarName: activeSnap.avatar?.name || 'Avatar',
      betaAvatarName: summaryBetaAvatarLabel,
      alphaProfile,
      betaProfile: isRandomProfile ? RANDOM_PROFILE_VALUE : betaProfileChoice,
      isRandomDeck,
      isRandomProfile,
      difficulty: 'HARD',
      workerCount: activeWorkerCount,
      targetMatches,
      completedMatches: 0,
      alphaWins: 0,
      betaWins: 0,
      draws: 0,
      alphaFirstWins: 0,
      alphaFirstGames: 0,
      alphaFirstDraws: 0,
      alphaSecondWins: 0,
      alphaSecondGames: 0,
      alphaSecondDraws: 0,
      expectedWinsSum: 0,
      expectedFirstWinsSum: 0,
      expectedSecondWinsSum: 0,
      deckBreakdown: {},
      profileBreakdown: {},
      totalTurns: 0
    };
    recomputeSummaryStats(state.activeSummary, baselineTable);
    queueMetadataPersist(owner, activeSnap.deckName, state.activeSummary);

    syncControlsUI();
    updateProgressBarUI();

    state.timerInterval = setInterval(() => {
      updateProgressBarUI();
    }, 500);

    const serializableCatalogs = JSON.parse(JSON.stringify({
      cardCatalog,
      abilityCatalog,
      tribeCatalog
    }));

    const dispatchNextJob = (worker) => {
      if (!state.isRunning) return;
      if (pendingJobs.length === 0) return;
      const job = pendingJobs.shift();
      state.inFlightTurns.set(job.gameIndex, { turnNumber: 1, maxTurns: job.maxTurns });
      updateProgressBarUI();
      worker.postMessage({ type: 'run_game', job });
    };

    const finishSimulation = async (finalStatus) => {
      if (!state.isRunning && finalStatus !== 'aborted') return;
      state.isRunning = false;
      terminateAllWorkers();

      if (state.activeSummary) {
        state.activeSummary.status = finalStatus;
        recomputeSummaryStats(state.activeSummary, state.baselineTable || baselineTable);
        await queueMetadataPersist(state.activeOwner, state.activeDeckKey, state.activeSummary);
      }

      syncControlsUI();

      if (finalStatus === 'completed') {
        showToast(`AI Benchmark complete! (${state.activeSummary.alphaWins}W - ${state.activeSummary.betaWins}L)`, 'success');
      } else if (finalStatus === 'aborted') {
        showToast(`Benchmark aborted. Saved ${state.activeSummary?.completedMatches || 0} completed match(es) to deck & self-play stats.`, 'info');
      }
    };

    for (let i = 0; i < activeWorkerCount; i++) {
      const workerUrl = new URL('./ai_sim_worker.js?v=2', import.meta.url);
      const worker = new Worker(workerUrl, { type: 'module' });
      state.workers.push(worker);

      worker.addEventListener('message', (e) => {
        if (!state.isRunning) return;
        const msg = e.data;
        if (!msg) return;

        if (msg.type === 'ready') {
          dispatchNextJob(worker);
          return;
        }

        if (msg.type === 'turn_progress') {
          state.inFlightTurns.set(msg.gameIndex, {
            turnNumber: msg.turnNumber,
            maxTurns: msg.maxTurns
          });
          updateProgressBarUI();
          return;
        }

        if (msg.type === 'game_complete') {
          const gIdx = msg.ok ? msg.result.gameIndex : msg.gameIndex;
          state.inFlightTurns.delete(gIdx);

          if (!msg.ok) {
            console.error(`[AI-SIM] Worker match ${gIdx + 1} failed:`, msg.error);
            showToast(`Match ${gIdx + 1} encountered an error; continuing remaining matches.`, 'warning');
          } else {
            const res = msg.result;
            const scheduledMeta = state.jobsByIndex.get(res.gameIndex);
            const sum = state.activeSummary;
            sum.completedMatches++;
            sum.totalTurns += (Number(res.turns) || 1);

            const concreteDeck = scheduledMeta?.betaDeckName || res.betaDeckName || 'Opponent';
            const concreteProf = String(scheduledMeta?.betaProfile || res.betaProfile || 'BALANCED').toUpperCase();
            if (!sum.deckBreakdown[concreteDeck]) {
              sum.deckBreakdown[concreteDeck] = { wins: 0, losses: 0, draws: 0 };
            }
            if (!sum.profileBreakdown[concreteProf]) {
              sum.profileBreakdown[concreteProf] = { wins: 0, losses: 0, draws: 0 };
            }

            const profBaseline = (state.baselineTable || baselineTable).byProfile[concreteProf]
              || (state.baselineTable || baselineTable).average;
            const matchExpectedWin = res.alphaGoesFirst ? profBaseline.p1 : profBaseline.p2;

            if (res.outcomeForAlpha === 'win') {
              sum.alphaWins++;
              sum.deckBreakdown[concreteDeck].wins++;
              sum.profileBreakdown[concreteProf].wins++;
              sum.expectedWinsSum += matchExpectedWin;
              if (res.alphaGoesFirst) {
                sum.alphaFirstGames++;
                sum.alphaFirstWins++;
                sum.expectedFirstWinsSum += matchExpectedWin;
              } else {
                sum.alphaSecondGames++;
                sum.alphaSecondWins++;
                sum.expectedSecondWinsSum += matchExpectedWin;
              }
            } else if (res.outcomeForAlpha === 'loss') {
              sum.betaWins++;
              sum.deckBreakdown[concreteDeck].losses++;
              sum.profileBreakdown[concreteProf].losses++;
              sum.expectedWinsSum += matchExpectedWin;
              if (res.alphaGoesFirst) {
                sum.alphaFirstGames++;
                sum.expectedFirstWinsSum += matchExpectedWin;
              } else {
                sum.alphaSecondGames++;
                sum.expectedSecondWinsSum += matchExpectedWin;
              }
            } else {
              sum.draws++;
              sum.deckBreakdown[concreteDeck].draws++;
              sum.profileBreakdown[concreteProf].draws++;
              if (res.alphaGoesFirst) sum.alphaFirstDraws++;
              else sum.alphaSecondDraws++;
            }

            recomputeSummaryStats(sum, state.baselineTable || baselineTable);

            // 1. Log finished match to global Firestore `match_records` (`self_play`) immediately
            if (res.matchRecord) {
              saveMatchRecordDirect(res.matchRecord).catch((err) =>
                console.warn('[AI-SIM] Non-fatal match_records upload warning:', err)
              );
            }

            // 2. Log updated flat summary on the deck itself immediately
            queueMetadataPersist(state.activeOwner, state.activeDeckKey, sum);
            renderBenchmarkResults(sum, bridge.getActiveDeckSnapshot());
          }

          updateProgressBarUI();

          if (pendingJobs.length > 0) {
            dispatchNextJob(worker);
          } else if (state.inFlightTurns.size === 0) {
            finishSimulation('completed');
          }
        }
      });

      worker.addEventListener('error', (err) => {
        console.error('[AI-SIM] Worker fatal error:', err);
        showToast('An AI benchmark worker encountered a fatal error. Aborting remaining queue.', 'error');
        finishSimulation('aborted');
      });

      worker.postMessage({
        type: 'init',
        ...serializableCatalogs
      });
    }
  }

  async function abortSimulation() {
    if (!state.isRunning) return;
    state.isRunning = false;
    terminateAllWorkers();

    if (state.activeSummary && state.baselineTable) {
      state.activeSummary.status = 'aborted';
      recomputeSummaryStats(state.activeSummary, state.baselineTable);
      await queueMetadataPersist(state.activeOwner, state.activeDeckKey, state.activeSummary);
    }

    syncControlsUI();
    showToast(
      `Benchmark stopped. ${state.activeSummary?.completedMatches || 0} completed match(es) remain saved on "${state.activeDeckKey}".`,
      'info'
    );
  }

  function scrollToSection() {
    bridge.openAILabView?.();
  }

  document.getElementById('ai-sim-alpha-deck')?.addEventListener('change', (e) => {
    if (state.isRunning) return;
    const chosen = e.target.value;
    if (chosen && chosen !== '__UNSAVED__') {
      bridge.onSelectAlphaDeck?.(chosen);
    }
  });
  document.getElementById('ai-sim-match-count')?.addEventListener('change', () => normalizeEvenMatchCount(true));
  document.getElementById('ai-sim-worker-count')?.addEventListener('change', () => normalizeWorkerCount());
  document.getElementById('btn-start-ai-sim')?.addEventListener('click', () => startSimulation());
  document.getElementById('btn-abort-ai-sim')?.addEventListener('click', () => abortSimulation());

  syncControlsUI();

  return {
    refreshUI: syncControlsUI,
    isRunning: () => state.isRunning,
    scrollToSection
  };
}