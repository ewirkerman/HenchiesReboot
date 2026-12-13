/**
 * Manages an optional pool of ES-Module Web Workers for non-blocking,
 * root-parallel Minimax search and cooperatively paced background pondering.
 */
export class MinimaxWorkerPool {
  constructor(aiModuleUrl, workerCount = 1, debug = false) {
    this.aiModuleUrl = aiModuleUrl;
    this.workerCount = Math.max(1, workerCount);
    this.debug = debug;
    this.workers = null;
    this.workerHasCatalogs = [];
    this.ponderWorker = null;
    this.ponderWorkerHasCatalogs = false;
    this.ponderGeneration = 0;
    this.ponderStatus = null;
    this.ponderPendingSearch = null;
    this.ponderPendingSacrifice = null;
    this.ponderDispatch = null;
    this.onPonderProgress = null;
    this.disabled = false;
    this.seq = 0;
  }

  /**
   * Lazily initializes the root-parallel worker pool when `workerCount > 1`.
   */
  init() {
    if (this.workers || this.disabled || typeof Worker === 'undefined' || this.workerCount <= 1) {
      return Boolean(this.workers);
    }

    try {
      const workerSource = `
        import { MinimaxAI } from ${JSON.stringify(this.aiModuleUrl)};
        let workerAi = null;
        let cachedCatalogs = null;

        self.onmessage = (e) => {
          const { reqId, config, state, catalogs, legalActions } = e.data;
          try {
            if (catalogs) cachedCatalogs = catalogs;
            const activeCatalogs = catalogs || cachedCatalogs;
            for (const key of ['abilityCatalog', 'catalog', 'tribeCatalog']) {
              if (activeCatalogs?.[key]) {
                Object.defineProperty(state, key, {
                  value: activeCatalogs[key],
                  enumerable: false,
                  configurable: true
                });
              }
            }
            if (!workerAi ||
                workerAi.playerId !== config.playerId ||
                workerAi.profileKey !== config.profileKey ||
                workerAi.difficultyKey !== config.difficultyKey) {
              workerAi = new MinimaxAI(config.playerId, config.profileKey, config.difficultyKey, {
                ...config.options,
                workerCount: 1,
                reuseTree: false
              });
            }
            workerAi.unfair = Boolean(config.options.unfair);
            workerAi.enablePonder = false;
            workerAi.minRolloutMode = config.options.minRolloutMode ?? workerAi.minRolloutMode;
            workerAi.myopicHeuristics = Boolean(config.options.myopicHeuristics);
            workerAi.selectionScoreSlack = Math.max(0, config.options.selectionScoreSlack ?? 0);
            workerAi.sacrificeScoreSlack = Math.max(0, config.options.sacrificeScoreSlack ?? 0);
            if (config.options.baselineMaxDepth !== undefined) workerAi.baselineMaxDepth = config.options.baselineMaxDepth;
            if (config.options.maxSearchDepth !== undefined) workerAi.maxSearchDepth = config.options.maxSearchDepth;
            if (config.options.baselineOpponentDepth !== undefined) workerAi.baselineOpponentDepth = config.options.baselineOpponentDepth;
            if (config.options.maxOpponentPlies !== undefined) workerAi.maxOpponentPlies = config.options.maxOpponentPlies;
            if (config.options.safetyMaxPlies !== undefined) workerAi.safetyMaxPlies = config.options.safetyMaxPlies;
            if (config.options.rngSamples !== undefined) {
              workerAi.rngSamples = Math.max(1, config.options.rngSamples);
              workerAi.ply1RngSamples = Math.max(1, Math.min(2, workerAi.rngSamples));
            }
            if (config.options.minReserveMs !== undefined) workerAi.minReserveMs = config.options.minReserveMs;
            if (config.options.maxSliceMs !== undefined) workerAi.maxSliceMs = config.options.maxSliceMs;
            if (config.options.minSliceMs !== undefined) workerAi.minSliceMs = config.options.minSliceMs;
            workerAi.timeBudgetMs = config.options.timeBudgetMs;
            workerAi.ponderTimeBudgetMs = config.options.ponderTimeBudgetMs;
            if (config.options.maxMinRolloutCacheSize) {
              workerAi.maxMinRolloutCacheSize = Math.max(128, config.options.maxMinRolloutCacheSize);
            }
            workerAi.isPondering = false;
            workerAi.usedFreeActions = new Set(config.usedFreeActions || []);

            const { move, minimaxScore, passBaselineScore } = workerAi.searchBestMove(state, legalActions);
            self.postMessage({
              reqId,
              ok: true,
              move,
              score: minimaxScore,
              baseScore: passBaselineScore
            });
          } catch (err) {
            self.postMessage({ reqId, ok: false, error: err.message });
          }
        };
      `;

      const blob = new Blob([workerSource], { type: 'application/javascript' });
      const blobUrl = URL.createObjectURL(blob);
      this.workers = Array.from(
        { length: this.workerCount },
        () => new Worker(blobUrl, { type: 'module' })
      );
      this.workerHasCatalogs = this.workers.map(() => false);
      URL.revokeObjectURL(blobUrl);
      return true;
    } catch (err) {
      this.disabled = true;
      if (this.debug) {
        console.log(`[MinimaxAI] [WARN] Web Workers unavailable, falling back to main thread: ${err.message}`);
      }
      return false;
    }
  }

  /**
   * Terminates all root-parallel and persistent ponder workers.
   */
  terminate() {
    if (this.workers) {
      for (const w of this.workers) w.terminate();
      this.workers = null;
      this.workerHasCatalogs = [];
    }
    this.terminatePonderWorker(this.ponderGeneration + 1);
  }

  /**
   * Spawns the persistent background AI worker that handles cooperatively sliced
   * opponent-turn pondering, off-thread sacrifice evaluation, and tree/cache handoff
   * into live `ACTION_PHASE` searches.
   */
  createPonderWorker() {
    if (typeof Worker === 'undefined') {
      if (this.debug) {
        console.log('[MinimaxAI] [WARN] Ponder worker unavailable: Web Workers are not supported.');
      }
      return null;
    }

    try {
      const stateUtilsUrl = new URL('./minimax/state_utils.js', this.aiModuleUrl).href;
      const flowUrl = new URL('../engine/flow.js', this.aiModuleUrl).href;
      const workerSource = `
        import { MinimaxAI } from ${JSON.stringify(this.aiModuleUrl)};
        import { prepareSimState, hashGameState } from ${JSON.stringify(stateUtilsUrl)};
        import { endTurn, executeSacrificeDecision } from ${JSON.stringify(flowUrl)};

        let workerAi = null;
        let cachedCatalogs = null;
        let ponderedRoot = null;
        let ponderedBaseHash = null;
        let ponderedMinRolloutCache = null;
        let ponderedCacheTurnKey = null;
        let lastPonderSourceHash = null;
        let activeGeneration = null;
        let ponderTimer = null;
        let ponderLoopToken = 0;
        let ponderReadySent = false;

        function attachCatalogs(state, catalogs) {
          if (catalogs) cachedCatalogs = catalogs;
          const activeCatalogs = catalogs || cachedCatalogs;
          for (const key of ['abilityCatalog', 'catalog', 'tribeCatalog']) {
            if (activeCatalogs?.[key]) {
              Object.defineProperty(state, key, {
                value: activeCatalogs[key],
                enumerable: false,
                configurable: true
              });
            }
          }
          return state;
        }

        function ensureAI(config) {
          if (!workerAi ||
              workerAi.playerId !== config.playerId ||
              workerAi.profileKey !== config.profileKey ||
              workerAi.difficultyKey !== config.difficultyKey) {
            workerAi = new MinimaxAI(
              config.playerId,
              config.profileKey,
              config.difficultyKey,
              { ...config.options, workerCount: 1 }
            );
            ponderedRoot = null;
            ponderedBaseHash = null;
            ponderedMinRolloutCache = null;
            ponderedCacheTurnKey = null;
          }
          workerAi.unfair = Boolean(config.options.unfair);
          workerAi.enablePonder = Boolean(config.options.enablePonder ?? true);
          workerAi.reuseTree = Boolean(config.options.reuseTree ?? true);
          workerAi.minRolloutMode = config.options.minRolloutMode ?? workerAi.minRolloutMode;
          workerAi.myopicHeuristics = Boolean(config.options.myopicHeuristics);
          workerAi.selectionScoreSlack = Math.max(0, config.options.selectionScoreSlack ?? 0);
          workerAi.sacrificeScoreSlack = Math.max(0, config.options.sacrificeScoreSlack ?? 0);
          if (config.options.baselineMaxDepth !== undefined) workerAi.baselineMaxDepth = config.options.baselineMaxDepth;
          if (config.options.maxSearchDepth !== undefined) workerAi.maxSearchDepth = config.options.maxSearchDepth;
          if (config.options.baselineOpponentDepth !== undefined) workerAi.baselineOpponentDepth = config.options.baselineOpponentDepth;
          if (config.options.maxOpponentPlies !== undefined) workerAi.maxOpponentPlies = config.options.maxOpponentPlies;
          if (config.options.safetyMaxPlies !== undefined) workerAi.safetyMaxPlies = config.options.safetyMaxPlies;
          if (config.options.rngSamples !== undefined) {
            workerAi.rngSamples = Math.max(1, config.options.rngSamples);
            workerAi.ply1RngSamples = Math.max(1, Math.min(2, workerAi.rngSamples));
          }
          if (config.options.minReserveMs !== undefined) workerAi.minReserveMs = config.options.minReserveMs;
          if (config.options.maxSliceMs !== undefined) workerAi.maxSliceMs = config.options.maxSliceMs;
          if (config.options.minSliceMs !== undefined) workerAi.minSliceMs = config.options.minSliceMs;
          workerAi.timeBudgetMs = config.options.timeBudgetMs;
          workerAi.ponderTimeBudgetMs = config.options.ponderSliceMs ?? config.options.ponderTimeBudgetMs ?? 80;
          workerAi.ponderYieldMs = config.options.ponderYieldMs ?? 250;
          workerAi.maxPonderSlices = config.options.maxPonderSlices > 0 ? config.options.maxPonderSlices : Infinity;
          if (config.options.maxMinRolloutCacheSize) {
            workerAi.maxMinRolloutCacheSize = Math.max(128, config.options.maxMinRolloutCacheSize);
          }
          workerAi.isPondering = false;
          workerAi.usedFreeActions = new Set(config.usedFreeActions || []);
        }

        function respond(data) {
          self.postMessage(data);
        }

        function stopPonderLoop() {
          ponderLoopToken++;
          if (ponderTimer !== null) {
            clearTimeout(ponderTimer);
            ponderTimer = null;
          }
        }

        function clearWorkerState(generation = null) {
          stopPonderLoop();
          if (generation !== null && generation !== undefined) {
            activeGeneration = generation;
          }
          ponderedRoot = null;
          ponderedBaseHash = null;
          ponderedMinRolloutCache = null;
          ponderedCacheTurnKey = null;
          lastPonderSourceHash = null;
          ponderReadySent = false;
          if (workerAi) {
            workerAi.isPondering = false;
            workerAi.cachedSubtree = null;
            workerAi.cachedSubtreeSkipReason = null;
            workerAi.minRolloutCache?.clear();
            workerAi.minRolloutCacheTurnKey = null;
            workerAi.usedFreeActions.clear();
          }
        }

        function getTreeProgress(root, safetyMaxPlies) {
          const seen = new Set();
          const stack = [root];
          let known = 0;
          let expanded = 0;
          let nonDeterministicNodes = 0;
          let hasPendingWork = false;

          while (stack.length) {
            const node = stack.pop();
            if (!node || seen.has(node)) continue;
            seen.add(node);
            known++;
            if (node.nonDeterministic) nonDeterministicNodes++;
            if (
              (node.type === 'MAX' &&
                ((node === root && !node.passChild) ||
                  (node.depth > 0 &&
                    node.depth < safetyMaxPlies &&
                    !node.exhausted &&
                    (node.unexploredActions === null || node.unexploredActions.length > 0)) ||
                  (node.children.length === 0 &&
                    !node.passChild &&
                    !node.exhausted))) ||
              (node.type === 'MIN' &&
                !node.exhausted &&
                !node.minRollouts?.some((rollout) =>
                  rollout.status === 'action-failed' ||
                  rollout.status === 'no-successful-actions'
                ))
            ) {
              hasPendingWork = true;
            }
            if (node.expansions > 0 ||
                node.children?.length ||
                node.passChild ||
                node.minRollouts?.length ||
                node.exhausted) {
              expanded++;
            }
            for (const child of node.children || []) stack.push(child);
            if (node.passChild) stack.push(node.passChild);
          }

          return { expanded, known, nonDeterministicNodes, hasPendingWork };
        }

        function runPonderCycle(
          generation,
          token,
          hypotheticalState,
          legalActions,
          baseHash,
          previousProgress = null,
          sliceIndex = 0
        ) {
          if (token !== ponderLoopToken || generation !== activeGeneration) return;
          try {
            const debug = workerAi.debug;
            let searchResult = null;
            try {
              workerAi.debug = false;
              workerAi.isPondering = true;
              workerAi.cachedSubtree = ponderedRoot;
              if (ponderedMinRolloutCache && workerAi.minRolloutCache) {
                workerAi.minRolloutCache = new Map(ponderedMinRolloutCache);
                workerAi.minRolloutCacheTurnKey = ponderedCacheTurnKey;
              }
              searchResult = workerAi.searchBestMove(hypotheticalState, legalActions);
            } finally {
              workerAi.debug = debug;
              workerAi.isPondering = false;
            }

            const root = workerAi.lastSearchRoot;
            const progress = getTreeProgress(root, workerAi.safetyMaxPlies);
            if (!root) {
              ponderedRoot = null;
              ponderedBaseHash = null;
              ponderedMinRolloutCache = null;
              ponderedCacheTurnKey = null;
              workerAi.cachedSubtree = null;
              workerAi.cachedSubtreeSkipReason = 'no-search-root';
              respond({
                type: 'ponder-ready',
                generation,
                usable: false,
                reason: 'no-search-root'
              });
              return;
            }

            ponderedRoot = root;
            ponderedBaseHash = baseHash;
            ponderedMinRolloutCache = workerAi.minRolloutCache
              ? new Map(workerAi.minRolloutCache)
              : null;
            ponderedCacheTurnKey = workerAi.minRolloutCacheTurnKey || null;
            workerAi.cachedSubtree = root;
            workerAi.cachedSubtreeSkipReason = null;

            if (!ponderReadySent) {
              ponderReadySent = true;
              respond({
                type: 'ponder-ready',
                generation,
                usable: true,
                baseHash
              });
            }
            respond({
              type: 'ponder-progress',
              generation,
              baseHash,
              usable: true,
              expanded: progress.expanded,
              known: progress.known,
              slices: sliceIndex + 1,
              exhausted: Boolean(searchResult?.exhausted)
            });

            const nextSlice = sliceIndex + 1;
            const maxSlices = workerAi.maxPonderSlices > 0 ? workerAi.maxPonderSlices : Infinity;
            const exhausted = Boolean(searchResult?.exhausted);
            const stalled = Boolean(
              previousProgress &&
              progress.expanded <= previousProgress.expanded &&
              progress.known <= previousProgress.known
            );

            // Keep pondering in paced slices until MAX is exhausted & verified, stalls, or hits an explicit cap.
            if (!exhausted && !stalled && nextSlice < maxSlices) {
              const yieldDelay = Math.max(50, workerAi.ponderYieldMs || 250);
              ponderTimer = setTimeout(() => {
                ponderTimer = null;
                runPonderCycle(
                  generation,
                  token,
                  hypotheticalState,
                  legalActions,
                  baseHash,
                  progress,
                  nextSlice
                );
              }, yieldDelay);
            } else if (workerAi.debug) {
              const sliceLabel = nextSlice === 1 ? 'slice' : 'slices';
              if (exhausted) {
                console.log(
                  '[MinimaxAI] [INFO] Ponder MAX exhausted after ' + nextSlice + ' ' + sliceLabel +
                  ' (gen ' + generation + ', expanded ' + progress.expanded + '/' + progress.known + ' nodes).'
                );
              } else if (stalled) {
                console.log(
                  '[MinimaxAI] [INFO] Ponder stopped (no further progress) after ' + nextSlice + ' ' + sliceLabel +
                  ' (gen ' + generation + ', expanded ' + progress.expanded + '/' + progress.known + ' nodes).'
                );
              } else {
                console.log(
                  '[MinimaxAI] [INFO] Ponder reached slice cap (' + nextSlice + '/' + maxSlices +
                  ', gen ' + generation + ', expanded ' + progress.expanded + '/' + progress.known + ' nodes).'
                );
              }
            }
          } catch (err) {
            workerAi.isPondering = false;
            respond({
              type: 'ponder-ready',
              generation,
              usable: false,
              ok: false,
              error: err?.message || String(err)
            });
          }
        }

        self.onmessage = (e) => {
          const data = e.data || {};
          try {
            if (data.type === 'clear') {
              clearWorkerState(data.generation);
              return;
            }

            ensureAI(data.config);
            const state = attachCatalogs(data.state, data.catalogs);

            if (data.type === 'sacrifice') {
              stopPonderLoop();
              workerAi.isPondering = false;
              const simState = prepareSimState(state);
              const decision = workerAi.determineSacrifice(simState);
              respond({
                type: 'sacrifice-result',
                requestId: data.requestId,
                ok: true,
                decision
              });
              return;
            }

            if (data.type === 'ponder') {
              if (!workerAi.enablePonder || !workerAi.reuseTree) {
                clearWorkerState(data.generation);
                respond({
                  type: 'ponder-ready',
                  generation: data.generation,
                  usable: false,
                  reason: 'ponder-disabled'
                });
                return;
              }

              const sourceHash = hashGameState(state);
              if (data.sourceHash && sourceHash !== data.sourceHash) {
                clearWorkerState(data.generation);
                respond({
                  type: 'ponder-ready',
                  generation: data.generation,
                  usable: false,
                  reason: 'source-state-mismatch'
                });
                return;
              }

              // If the board state hasn't actually changed, keep the existing ponder tree & rollout cache warm.
              if (ponderedRoot && ponderedBaseHash && sourceHash === lastPonderSourceHash) {
                activeGeneration = data.generation;
                respond({
                  type: 'ponder-ready',
                  generation: data.generation,
                  usable: true,
                  baseHash: ponderedBaseHash
                });
                return;
              }

              clearWorkerState(data.generation);
              lastPonderSourceHash = sourceHash;
              workerAi.isPondering = true;

              const hypotheticalState = prepareSimState(state);
              endTurn(hypotheticalState);
              if (hypotheticalState.activePlayerId !== workerAi.playerId ||
                  hypotheticalState.status === 'finished') {
                respond({
                  type: 'ponder-ready',
                  generation: data.generation,
                  usable: false,
                  reason: 'turn-transition-unavailable'
                });
                return;
              }

              if (hypotheticalState.turnPhase === 'SACRIFICE_DECISION') {
                const prevDebug = workerAi.debug;
                try {
                  workerAi.debug = false;
                  const sacrifice = workerAi.determineSacrifice(hypotheticalState);
                  executeSacrificeDecision(
                    hypotheticalState,
                    sacrifice.action,
                    sacrifice.cardId
                  );
                } finally {
                  workerAi.debug = prevDebug;
                }
              }
              if (hypotheticalState.turnPhase !== 'ACTION_PHASE') {
                respond({
                  type: 'ponder-ready',
                  generation: data.generation,
                  usable: false,
                  reason: 'action-phase-transition-unavailable'
                });
                return;
              }

              hypotheticalState.history_log = [];
              const baseHash = hashGameState(hypotheticalState);
              const legalActions = workerAi.computeAllLegalActions(hypotheticalState, {
                actorId: workerAi.playerId,
                usedFreeActions: workerAi.usedFreeActions
              });
              const token = ++ponderLoopToken;
              // Yield briefly before the first slice so any queued search message can preempt immediately.
              ponderTimer = setTimeout(() => {
                ponderTimer = null;
                runPonderCycle(data.generation, token, hypotheticalState, legalActions, baseHash, null, 0);
              }, 20);
              return;
            }

            if (data.type === 'search') {
              stopPonderLoop();
              workerAi.isPondering = false;
              const searchState = prepareSimState(state);
              const liveHash = hashGameState(searchState);
              const reusePonder = Boolean(
                workerAi.enablePonder &&
                workerAi.reuseTree &&
                ponderedRoot &&
                ponderedBaseHash &&
                liveHash === ponderedBaseHash
              );

              if (reusePonder) {
                workerAi.cachedSubtree = ponderedRoot;
                workerAi.cachedSubtreeSkipReason = null;
                // Restore the pondered MIN rollout cache (which determineSacrifice cleared)
                if (ponderedMinRolloutCache && workerAi.minRolloutCache) {
                  workerAi.minRolloutCache = new Map(ponderedMinRolloutCache);
                  workerAi.minRolloutCacheTurnKey = ponderedCacheTurnKey;
                }
              } else if (!data.keepSearchTree || !workerAi.reuseTree) {
                workerAi.cachedSubtree = null;
                workerAi.cachedSubtreeSkipReason = null;
                workerAi.minRolloutCache?.clear();
                workerAi.minRolloutCacheTurnKey = null;
              }

              workerAi.usedFreeActions = new Set(data.config.usedFreeActions || []);
              ponderedRoot = null;
              ponderedBaseHash = null;
              ponderedMinRolloutCache = null;
              ponderedCacheTurnKey = null;
              lastPonderSourceHash = null;

              const result = workerAi.searchBestMove(searchState, data.legalActions);
              respond({
                type: 'search-result',
                requestId: data.requestId,
                generation: data.generation,
                ok: true,
                move: result.move,
                reusedPonder: reusePonder
              });
            }
          } catch (err) {
            respond({
              type: data.type === 'search'
                ? 'search-result'
                : (data.type === 'sacrifice' ? 'sacrifice-result' : 'ponder-ready'),
              requestId: data.requestId,
              generation: data.generation,
              ok: false,
              usable: false,
              error: err?.message || String(err)
            });
          }
        };
      `;

      const blob = new Blob([workerSource], { type: 'application/javascript' });
      const blobUrl = URL.createObjectURL(blob);
      const worker = new Worker(blobUrl, { type: 'module' });
      URL.revokeObjectURL(blobUrl);
      this.attachPersistentWorkerHandlers(worker);
      return worker;
    } catch (err) {
      if (this.debug) {
        console.log(`[MinimaxAI] [WARN] Ponder worker unavailable: ${err.message}`);
      }
      return null;
    }
  }

  ensurePonderWorker() {
    if (this.ponderWorker) return this.ponderWorker;
    const worker = this.createPonderWorker();
    if (!worker) return null;
    this.ponderWorker = worker;
    this.ponderWorkerHasCatalogs = false;
    if (this.debug) {
      console.log('[MinimaxAI] [INFO] Persistent AI worker initialized.');
    }
    return worker;
  }

  serializeWorkerState(state, includeCatalogs = true) {
    const payload = {
      state: { ...state, history_log: [] }
    };
    if (includeCatalogs) {
      payload.catalogs = {
        abilityCatalog: state.abilityCatalog,
        catalog: state.catalog,
        tribeCatalog: state.tribeCatalog
      };
    }
    return payload;
  }

  clearPendingDispatch() {
    if (!this.ponderDispatch) return;
    if (this.ponderDispatch.idle) {
      globalThis.cancelIdleCallback?.(this.ponderDispatch.id);
    } else {
      clearTimeout(this.ponderDispatch.id);
    }
    this.ponderDispatch = null;
  }

  resolvePendingSearch(value) {
    const pending = this.ponderPendingSearch;
    if (!pending) return;
    this.ponderPendingSearch = null;
    if (pending.timeoutId !== null) {
      clearTimeout(pending.timeoutId);
    }
    pending.resolve(value);
  }

  resolvePendingSacrifice(value) {
    const pending = this.ponderPendingSacrifice;
    if (!pending) return;
    this.ponderPendingSacrifice = null;
    if (pending.timeoutId !== null) {
      clearTimeout(pending.timeoutId);
    }
    pending.resolve(value);
  }

  terminatePonderWorker(generation = this.ponderGeneration + 1) {
    this.ponderGeneration = generation;
    this.clearPendingDispatch();
    if (this.ponderWorker) {
      this.ponderWorker.terminate();
      this.ponderWorker = null;
      this.ponderWorkerHasCatalogs = false;
    }
    this.resolvePendingSearch(null);
    this.resolvePendingSacrifice(null);
    this.ponderStatus = null;
  }

  /**
   * Signals the persistent worker to stop pondering and clear its cached trees
   * and rollout caches without terminating the worker or losing its cached catalogs.
   */
  cancelPonder(generation = this.ponderGeneration + 1, { terminate = false } = {}) {
    if (terminate) {
      this.terminatePonderWorker(generation);
      return;
    }

    this.ponderGeneration = generation;
    this.clearPendingDispatch();
    this.resolvePendingSearch(null);
    this.ponderStatus = null;

    if (this.ponderWorker) {
      try {
        this.ponderWorker.postMessage({ type: 'clear', generation });
      } catch {
        this.terminatePonderWorker(generation);
      }
    }
  }

  attachPersistentWorkerHandlers(worker) {
    worker.onmessage = (event) => {
      if (this.ponderWorker !== worker) return;
      const data = event.data || {};

      if (data.type === 'search-result') {
        if (this.ponderPendingSearch?.requestId !== data.requestId) return;
        if (!data.ok && this.debug) {
          console.log(`[MinimaxAI] [WARN] Worker search failed: ${data.error || 'unknown worker error'}`);
        }
        this.resolvePendingSearch(data.ok ? data.move : null);
        return;
      }

      if (data.type === 'sacrifice-result') {
        if (this.ponderPendingSacrifice?.requestId !== data.requestId) return;
        if (!data.ok && this.debug) {
          console.log(`[MinimaxAI] [WARN] Worker sacrifice eval failed: ${data.error || 'unknown worker error'}`);
        }
        this.resolvePendingSacrifice(data.ok ? data.decision : null);
        return;
      }

      if (data.generation !== this.ponderGeneration) return;

      if (data.type === 'ponder-ready') {
        this.ponderStatus = {
          generation: data.generation,
          sourceHash: this.ponderStatus?.sourceHash || null,
          baseHash: data.baseHash || null,
          ready: Boolean(data.ok !== false && data.usable && data.baseHash),
          searchReady: false,
          expanded: this.ponderStatus?.expanded || 0,
          known: this.ponderStatus?.known || 0
        };
        if (!this.ponderStatus.ready && this.debug) {
          console.log(`[MinimaxAI] [INFO] Ponder tree discarded (${data.reason || data.error || 'unavailable'}).`);
        }
      } else if (data.type === 'ponder-progress') {
        this.ponderStatus = {
          generation: data.generation,
          sourceHash: this.ponderStatus?.sourceHash || null,
          baseHash: data.baseHash || null,
          ready: Boolean(data.usable && data.baseHash),
          searchReady: false,
          expanded: data.expanded,
          known: data.known
        };
        this.onPonderProgress?.(this.ponderStatus);
      }
    };

    worker.onerror = (error) => {
      if (this.ponderWorker !== worker) return;
      if (this.debug) {
        console.log(`[MinimaxAI] [WARN] AI worker crashed; recreating on next request: ${error.message || 'unknown worker error'}`);
      }
      this.terminatePonderWorker(this.ponderGeneration + 1);
    };

    worker.onmessageerror = () => {
      if (this.ponderWorker !== worker) return;
      if (this.debug) {
        console.log('[MinimaxAI] [WARN] Worker message deserialization failed; recreating on next request.');
      }
      this.terminatePonderWorker(this.ponderGeneration + 1);
    };
  }

  startPonder(state, sharedConfig, generation, sourceHash = null) {
    if (
      sharedConfig?.options?.enablePonder === false ||
      sharedConfig?.options?.reuseTree === false
    ) {
      this.cancelPonder(generation);
      return false;
    }

    this.ponderGeneration = generation;
    this.clearPendingDispatch();
    this.resolvePendingSearch(null);
    this.ponderStatus = {
      generation,
      sourceHash,
      baseHash: null,
      ready: false,
      searchReady: false,
      expanded: 0,
      known: 0
    };

    const debounceMs = Math.max(0, sharedConfig?.options?.ponderDebounceMs ?? 250);

    const dispatch = () => {
      this.ponderDispatch = null;
      if (generation !== this.ponderGeneration) return;

      const worker = this.ensurePonderWorker();
      if (!worker) return;

      try {
        const includeCatalogs = !this.ponderWorkerHasCatalogs;
        worker.postMessage({
          type: 'ponder',
          generation,
          sourceHash,
          config: sharedConfig,
          ...this.serializeWorkerState(state, includeCatalogs)
        });
        this.ponderWorkerHasCatalogs = true;
      } catch (err) {
        this.terminatePonderWorker(generation);
        if (this.debug) {
          console.log(`[MinimaxAI] [WARN] Ponder state could not be serialized: ${err.message}`);
        }
      }
    };

    const scheduleIdleDispatch = () => {
      this.ponderDispatch = null;
      if (generation !== this.ponderGeneration) return;
      if (typeof globalThis.requestIdleCallback === 'function') {
        const id = globalThis.requestIdleCallback(dispatch, { timeout: 750 });
        this.ponderDispatch = { id, idle: true };
      } else {
        const id = setTimeout(dispatch, 0);
        this.ponderDispatch = { id, idle: false };
      }
    };

    if (debounceMs > 0) {
      const id = setTimeout(scheduleIdleDispatch, debounceMs);
      this.ponderDispatch = { id, idle: false };
    } else {
      scheduleIdleDispatch();
    }
    return true;
  }

  async runSacrifice(state, sharedConfig, timeoutMs = 2000) {
    this.clearPendingDispatch();
    this.resolvePendingSacrifice(null);

    const worker = this.ensurePonderWorker();
    if (!worker) return null;

    const requestId = ++this.seq;
    const result = new Promise((resolve) => {
      const timeoutId = setTimeout(() => {
        if (this.ponderPendingSacrifice?.requestId !== requestId) return;
        if (this.debug) {
          console.log(`[MinimaxAI] [WARN] Worker sacrifice timed out after ${timeoutMs}ms; terminating worker.`);
        }
        this.terminatePonderWorker(this.ponderGeneration + 1);
      }, Math.max(500, timeoutMs));

      this.ponderPendingSacrifice = { requestId, resolve, timeoutId };
    });

    try {
      const includeCatalogs = !this.ponderWorkerHasCatalogs;
      worker.postMessage({
        type: 'sacrifice',
        requestId,
        generation: this.ponderGeneration,
        config: sharedConfig,
        ...this.serializeWorkerState(state, includeCatalogs)
      });
      this.ponderWorkerHasCatalogs = true;
    } catch (err) {
      this.terminatePonderWorker(this.ponderGeneration + 1);
      if (this.debug) {
        console.log(`[MinimaxAI] [WARN] Sacrifice state could not be serialized: ${err.message}`);
      }
      return null;
    }

    return result;
  }

  async runPonderedSearch(
    state,
    legalActions,
    sharedConfig,
    generation,
    timeoutMs = (sharedConfig?.options?.timeBudgetMs ?? 1400) + 2500
  ) {
    this.clearPendingDispatch();
    this.resolvePendingSearch(null);

    const worker = this.ensurePonderWorker();
    if (!worker) return null;

    const allowTreeReuse = sharedConfig?.options?.reuseTree !== false;
    const readyPonder = Boolean(
      allowTreeReuse &&
      sharedConfig?.options?.enablePonder !== false &&
      this.ponderStatus?.ready &&
      this.ponderStatus.generation === generation
    );
    const keepSearchTree = Boolean(
      allowTreeReuse &&
      this.ponderStatus?.searchReady &&
      this.ponderStatus.generation === generation
    );

    this.ponderGeneration = generation;

    const requestId = ++this.seq;
    const result = new Promise((resolve) => {
      const timeoutId = setTimeout(() => {
        if (this.ponderPendingSearch?.requestId !== requestId) return;
        if (this.debug) {
          console.log(
            `[MinimaxAI] [WARN] Worker search timed out after ${timeoutMs}ms ` +
            `(reusedPonder=${readyPonder}); terminating stuck worker.`
          );
        }
        this.terminatePonderWorker(this.ponderGeneration + 1);
      }, Math.max(500, timeoutMs));

      this.ponderPendingSearch = { requestId, resolve, timeoutId };
    });

    try {
      const includeCatalogs = !this.ponderWorkerHasCatalogs;
      worker.postMessage({
        type: 'search',
        requestId,
        generation,
        reusePonder: readyPonder,
        keepSearchTree,
        config: sharedConfig,
        legalActions,
        ...this.serializeWorkerState(state, includeCatalogs)
      });
      this.ponderWorkerHasCatalogs = true;
    } catch (err) {
      this.terminatePonderWorker(this.ponderGeneration + 1);
      if (this.debug) {
        console.log(`[MinimaxAI] [WARN] Search state could not be serialized: ${err.message}`);
      }
      return null;
    }

    const move = await result;
    if (move && generation === this.ponderGeneration && this.ponderWorker === worker) {
      this.ponderStatus = {
        generation,
        sourceHash: null,
        baseHash: null,
        ready: false,
        searchReady: true
      };
    }
    return move;
  }

  /**
   * Partitions `legalActions` across workers and returns the winning root move
   * using each worker's true Minimax score and verified PASS baseline,
   * or `null` if workers are disabled or encountered an error (signaling sync fallback).
   */
  async runRootParallelSearch(state, legalActions, sharedConfig) {
    if (this.workerCount <= 1 || legalActions.length <= 1 || !this.init()) {
      return null;
    }

    const activeWorkers = Math.min(this.workers.length, legalActions.length);
    const buckets = Array.from({ length: activeWorkers }, () => []);
    legalActions.forEach((act, idx) => buckets[idx % activeWorkers].push(act));

    try {
      const results = await Promise.all(
        buckets.map((slice, idx) => new Promise((resolve, reject) => {
          const worker = this.workers[idx];
          const includeCatalogs = !this.workerHasCatalogs[idx];
          const workerState = this.serializeWorkerState(state, includeCatalogs);
          const reqId = ++this.seq;
          const handleMessage = (e) => {
            if (e.data?.reqId !== reqId) return;
            worker.removeEventListener('message', handleMessage);
            worker.removeEventListener('error', handleError);
            if (e.data.ok) resolve(e.data);
            else reject(new Error(e.data.error));
          };
          const handleError = (err) => {
            worker.removeEventListener('message', handleMessage);
            worker.removeEventListener('error', handleError);
            reject(err);
          };
          worker.addEventListener('message', handleMessage);
          worker.addEventListener('error', handleError);
          worker.postMessage({
            reqId,
            config: sharedConfig,
            ...workerState,
            legalActions: slice
          });
          this.workerHasCatalogs[idx] = true;
        }))
      );

      let bestMove = { action: { type: 'PASS' } };
      let bestScore = results[0]?.baseScore ?? -Infinity;

      for (const r of results) {
        if (typeof r.baseScore === 'number' && r.baseScore < bestScore && bestMove.action.type === 'PASS') {
          bestScore = r.baseScore;
        }
      }
      for (const r of results) {
        if (r.move?.action?.type !== 'PASS' && r.score > bestScore) {
          bestScore = r.score;
          bestMove = r.move;
        }
      }
      return bestMove;
    } catch (err) {
      this.disabled = true;
      this.terminate();
      if (this.debug) {
        console.log(`[MinimaxAI] [WARN] Worker execution failed (${err.message}); falling back to sync search.`);
      }
      return null;
    }
  }
}