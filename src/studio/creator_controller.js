/**
 * src/studio/creator_controller.js
 * Master orchestrator for the Unified Creator Studio.
 * Imports from existing sub-modules and manages layout rendering, routing,
 * immutable versioning, and ability-to-card version propagation.
 */

import { fetchCustomCards, fetchCustomAbilities, fetchCustomTribes, saveCardToCatalog, saveAbilityToCatalog, deleteCardFromCatalog, deleteAbilityFromCatalog } from '../firebase.js';
import { CARD_CATALOG } from '../engine/index.js';
import { hydrateAbility } from '../engine/utils.js';
import { generateAbilityDescription } from '../language_description.js';
import { extractGlossary, loadUI, showToast } from '../ui.js';
import { formatAbilityDescription } from '../ability_descriptions.js';
import { launchSandboxMatch } from '../testing.js';
import { processBulkImport } from './importer.js';
import { listenForForegroundNotifications } from '../profile.js';

import { CardState } from './card/state.js';
import { findAbilityByOptionValue, getAbilityOptionValue } from './card/ability_options.js';
import { StudioState } from './ability/state.js';

window.CardState = CardState;
window.StudioState = StudioState;

// Card logic
import {
    populateGenuses, populateFamily, toggleStatFields, resetForm as resetCardForm,
    buildCardState, populateCardTypes, hasCardGameplayChanged,
    ensureVersionDropdownMounted, setCardWorkspaceReadOnly
} from './card/form.js';
import { renderAssignedAbilities } from './card/abilities.js';
import { updatePreview as updateCardPreview, initImagePanning } from './card/preview.js';
import { loadCard, refreshVersionDropdownOptions } from './card/catalog_sync.js';

// Ability logic
import {
    resetForm as resetAbilityForm, updateJSONPreview as updateAbilityJSONPreview,
    renderAssociatedCards, getCurrentAbilityState, getAbilityTestTarget, loadAbility,
    hasAbilityGameplayChanged, ensureAbilityVersionDropdownMounted,
    setAbilityWorkspaceReadOnly, refreshAbilityVersionDropdownOptions
} from './ability/catalog_sync.js';
import { renderEffects, handleAddEffectGroup } from './ability/payloads.js';
import { renderLogicTrees } from './ability/logic_tree.js';
import { updateTargetingUI, updateTriggerComposite, populateBaseTriggers, renderAdditionalTriggers } from './ability/triggers.js';
import { validateAbilityLogic } from '../ability_validation.js';
import { escapeEditorHtml, getEditorDisplayName } from './editor_names.js';
import { handleDescriptionInput, handleDescriptionKeydown, closeMentionDropdown } from './ability/mentions.js';
import { ATTRIBUTE_MANIFEST } from '../engine/attributes.js';
import { CARD_TYPES } from '../engine/card_types.js';

// Import Web Components
import '../../components/main_nav.js';
import '../../components/catalog.js';
import '../../components/topbar.js';
import '../../components/card_preview.js';
import '../../components/art_panner.js';

export const CreatorState = {
    activeMode: 'empty', // 'empty', 'card', 'ability'
    activeId: null,
    isDirty: false,
    returnContext: null,
    pendingNavigation: null,
    hasRunMigration: false
};
window.CreatorState = CreatorState;

export { hasAbilityGameplayChanged };

/**
 * Extracts mechanical sub-ability IDs referenced by an ability's payloads
 * (GRANT_ABILITY, REMOVE_ABILITY, UPDATE_ABILITY_LEVEL).
 */
function getDirectMechanicalAbilityDeps(ab) {
    const deps = new Set();
    if (!ab || !Array.isArray(ab.effects)) return deps;

    ab.effects.forEach(g => {
        (g.payloads || []).forEach(p => {
            if (p.type === 'UPDATE_ABILITY_LEVEL' && p.abilityId) deps.add(p.abilityId);
            if ((p.type === 'GRANT_ABILITY' || p.type === 'REMOVE_ABILITY') && p.grantedAbilityId) deps.add(p.grantedAbilityId);
            (p.nestedGroup?.payloads || []).forEach(np => {
                if (np.type === 'UPDATE_ABILITY_LEVEL' && np.abilityId) deps.add(np.abilityId);
                if ((np.type === 'GRANT_ABILITY' || np.type === 'REMOVE_ABILITY') && np.grantedAbilityId) deps.add(np.grantedAbilityId);
            });
        });
    });

    return deps;
}

window.CreatorController = {
    async init() {
        await loadUI();
        ensureVersionDropdownMounted();
        ensureAbilityVersionDropdownMounted();

        // Listen for foreground push notifications so we can trigger OS popups if a turn changes while in the Studio
        listenForForegroundNotifications((title, body) => {
            console.log(`[NOTIF-DEBUG] Turn update caught on Creator Studio: ${title}`);
            showToast(`Turn Update: ${body}`, "info");
        });

        // Initial Hydration
        await this.refreshStudioData();

        // 3. Initialize Shared Form Elements
        const tribeSelect = document.getElementById('card-tribe');
        if (CardState.customTribes.length > 0) {
            tribeSelect.innerHTML = CardState.customTribes.map(t => `<option value="${t.id}">${t.name}</option>`).join('');
        } else {
            tribeSelect.innerHTML = `<option value="Generic">Generic</option>`;
        }
        tribeSelect.addEventListener('change', (e) => populateGenuses(e.target.value));

        populateCardTypes();
        populateFamily('');
        populateBaseTriggers();

        // Bind Card Specific UI
        const typeSelect = document.getElementById('card-type');
        if (typeSelect) typeSelect.addEventListener('change', () => toggleStatFields());

        const abilityDatalist = document.getElementById('ability-options');
        if (abilityDatalist) {
            abilityDatalist.innerHTML = CardState.allAbilities.map(ab => `<option value="${escapeEditorHtml(getAbilityOptionValue(ab))}" label="${escapeEditorHtml(getEditorDisplayName(ab))}"></option>`).join('');
        }

        const addAbilityInput = document.getElementById('add-ability-input');
        if (addAbilityInput) {
            addAbilityInput.addEventListener('change', (e) => {
                if (CardState.isReadOnlyVersion) {
                    e.target.value = '';
                    return;
                }
                const match = findAbilityByOptionValue(CardState.allAbilities, e.target.value);

                if (match) {
                    const abId = match.abilityId;
                    if (abId && !CardState.currentAbilities.some(a => a.id === abId)) {
                        CardState.currentAbilities.push({
                            id: abId,
                            abilityVersion: Number(match.version) || 1,
                            paramX: null,
                            isSelectable: false
                        });
                        renderAssignedAbilities();
                        window.updatePreview();
                        this.markDirty();
                    }
                    e.target.value = '';
                    e.target.blur();
                }
            });
        }

        // Bind Ability Specific UI
        document.getElementById('add-effect-group-btn').addEventListener('click', () => {
            if (StudioState.isReadOnlyVersion) return;
            handleAddEffectGroup();
            this.markDirty();
            window.updatePreview();
        });

        const updateTrig = () => {
            if (StudioState.isReadOnlyVersion) return;
            updateTriggerComposite();
            this.markDirty();
            window.updatePreview();
        };
        document.getElementById('ab-base-trigger').addEventListener('change', updateTrig);
        document.getElementById('ab-trigger-phase').addEventListener('change', updateTrig);
        document.getElementById('ab-trigger-role').addEventListener('change', updateTrig);

        const descInput = document.getElementById('ab-description');
        if (descInput) {
            descInput.addEventListener('input', handleDescriptionInput);
            descInput.addEventListener('keydown', handleDescriptionKeydown);
            descInput.addEventListener('blur', () => setTimeout(closeMentionDropdown, 200));
        }

        // 4. Dirty State Trackers (Event Delegation for dynamic elements, ignoring version selectors & read-only mode)
        const handleCardWorkspaceEdit = (e) => {
            if (e.target?.id === 'card-version-select' || CardState.isReadOnlyVersion) return;
            this.markDirty();
            window.updatePreview();
        };
        document.getElementById('workspace-card').addEventListener('input', handleCardWorkspaceEdit);
        document.getElementById('workspace-card').addEventListener('change', handleCardWorkspaceEdit);

        const handleAbilityWorkspaceEdit = (e) => {
            if (e.target?.id === 'ab-version-select' || StudioState.isReadOnlyVersion) return;
            this.markDirty();
            window.updatePreview();
        };
        document.getElementById('workspace-ability').addEventListener('input', handleAbilityWorkspaceEdit);
        document.getElementById('workspace-ability').addEventListener('change', handleAbilityWorkspaceEdit);
        document.getElementById('workspace-ability').addEventListener('click', (e) => {
            const btn = e.target.closest('button');
            if (btn && !StudioState.isReadOnlyVersion && btn.dataset.allowReadonly !== 'true') {
                this.markDirty();
            }
        });

        // 5. Setup Action Modals
        document.getElementById('btn-dirty-cancel').addEventListener('click', () => this.resolveDirtyModal(false));
        document.getElementById('btn-dirty-discard').addEventListener('click', () => this.resolveDirtyModal(true));

        const topbar = document.getElementById('global-topbar');
        topbar.addEventListener('save', () => this.handleSave());
        topbar.addEventListener('test', () => this.handleTest());
        topbar.addEventListener('clone', () => this.handleClone());
        topbar.addEventListener('delete', () => this.handleDelete());
        topbar.addEventListener('import', (e) => this.handleImport(e.detail));

        // Real-Time Delta Sync Listener
        window.addEventListener('catalog_delta_sync', () => {
            console.log("🔄 Real-time delta sync received! Updating catalog...");
            this.refreshStudioData();
        });

        // 6. Setup Catalog
        const catalogEl = document.getElementById('unified-catalog');
        catalogEl.setAttribute('hide-badges', 'true');
        catalogEl.addEventListener('new-item', (e) => {
            const type = e.detail?.type || (CreatorState.activeMode === 'ability' ? 'ability' : 'card');
            this.requestNavigation(type, '');
        });

        this.renderUnifiedCatalog();

        // 7. Initialize Quick Assigner for Abilities
        const assignInput = document.getElementById('assign-card-input');
        const assignDatalist = document.getElementById('assign-card-options');
        if (assignInput && assignDatalist) {
            assignDatalist.innerHTML = CardState.allCards.map(c => `<option value="${escapeEditorHtml(c.name || '')}" label="${escapeEditorHtml(getEditorDisplayName(c))}"></option>`).join('');
            assignInput.addEventListener('change', async (e) => {
                if (StudioState.isReadOnlyVersion) {
                    showToast('Switch to the latest ability version before assigning to a card.', 'warning');
                    assignInput.value = '';
                    return;
                }

                const val = e.target.value.toLowerCase();
                const match = CardState.allCards.find(c => c.name.toLowerCase() === val);

                if (!CreatorState.activeId || CreatorState.activeMode !== 'ability') {
                    showToast('Please select or save an ability first.', 'error');
                    assignInput.value = '';
                    return;
                }

                if (match) {
                    if (!match.abilities) match.abilities = [];
                    const hasAb = match.abilities.some(a => (a.abilityId || a.id || a) === CreatorState.activeId);

                    if (!hasAb) {
                        assignInput.disabled = true;
                        assignInput.value = 'Assigning...';

                        const prevCardSnapshot = JSON.parse(JSON.stringify(match));
                        const activeAb = StudioState.allAbilities.find(a => a.abilityId === CreatorState.activeId);
                        const hydratedAb = hydrateAbility(
                            { abilityId: CreatorState.activeId, paramX: null, isSelectable: false },
                            StudioState.allAbilities
                        ) || { abilityId: CreatorState.activeId, paramX: null, isSelectable: false };

                        hydratedAb.version = Number(activeAb?.version) || 1;
                        try {
                            hydratedAb.displayDescription = generateAbilityDescription(hydratedAb, StudioState.allAbilities, CardState.allCards, StudioState.customTribesList);
                        } catch (err) { }

                        match.abilities.push(hydratedAb);
                        match.version = (Number(match.version) || 1) + 1;
                        match.updatedAt = Date.now();

                        await saveCardToCatalog(match, {
                            previousSnapshot: prevCardSnapshot,
                            abilityRegistry: StudioState.allAbilities
                        });
                        delete CardState.cardVersionsCache[match.id];

                        showToast(`Ability assigned to ${match.name} (now v${match.version})!`, 'success');

                        const idx = CardState.allCards.findIndex(c => c.id === match.id);
                        if (idx !== -1) CardState.allCards[idx] = match;
                        renderAssociatedCards();
                        this.renderUnifiedCatalog();

                        assignInput.disabled = false;
                        assignInput.value = '';
                        assignInput.blur();
                    } else {
                        showToast(`${match.name} already has this ability.`, 'info');
                        assignInput.value = '';
                    }
                }
            });
        }

        // 8. Route Execution
        window.addEventListener('hashchange', () => this.handleHashRoute());
        this.handleHashRoute();

        initImagePanning();
    },

    async refreshStudioData() {
        CardState.customTribes = await fetchCustomTribes();
        StudioState.customTribesList = CardState.customTribes;

        const rawAbs = await fetchCustomAbilities();
        const customCards = await fetchCustomCards();

        if (!CreatorState.hasRunMigration) {
            CreatorState.hasRunMigration = true;

            // Auto-normalize legacy 'custom_' IDs to 'card_' when encountered
            for (const c of customCards) {
                if (c.id && c.id.startsWith('custom_')) {
                    const oldId = c.id;
                    c.id = c.id.replace('custom_', 'card_');
                    console.log(`🔄 Auto-migrating legacy ID: ${oldId} -> ${c.id}`);
                    saveCardToCatalog(c, { abilityRegistry: rawAbs }).then(() => deleteCardFromCatalog(oldId)).catch(console.error);
                }
            }

            // Auto-normalize legacy 'custom_' IDs referenced inside ability payloads
            for (const ab of rawAbs) {
                let abChanged = false;
                if (ab.effects) {
                    ab.effects.forEach(effect => {
                        if (effect.payloads) {
                            effect.payloads.forEach(p => {
                                if (p.cardId && p.cardId.startsWith('custom_')) {
                                    p.cardId = p.cardId.replace('custom_', 'card_');
                                    abChanged = true;
                                }
                                if (p.nestedGroup && p.nestedGroup.payloads) {
                                    p.nestedGroup.payloads.forEach(np => {
                                        if (np.cardId && np.cardId.startsWith('custom_')) {
                                            np.cardId = np.cardId.replace('custom_', 'card_');
                                            abChanged = true;
                                        }
                                    });
                                }
                            });
                        }
                    });
                }
                if (abChanged) {
                    console.log(`🔄 Auto-migrating legacy card references in ability: ${ab.name}`);
                    saveAbilityToCatalog(ab).catch(console.error);
                }
            }
        }

        const tempCards = [...CARD_CATALOG, ...customCards];

        // Dynamically Populate Tribes & Genuses for Logic Trees
        const allTribesSet = new Set(ATTRIBUTE_MANIFEST['tribe'].options || []);
        const allGenusesSet = new Set();

        CardState.customTribes.forEach(t => {
            if (t.name) allTribesSet.add(t.name);
            if (t.validGenuses && Array.isArray(t.validGenuses)) {
                t.validGenuses.forEach(g => { if (g) allGenusesSet.add(g.trim()); });
            }
        });

        tempCards.forEach(c => {
            if (c.tribe && !c.tribe.startsWith('tribe_')) allTribesSet.add(c.tribe);
            if (c.genus) allGenusesSet.add(c.genus.trim());
        });

        ATTRIBUTE_MANIFEST['tribe'].options = Array.from(allTribesSet).sort();
        const genusesArray = Array.from(allGenusesSet).filter(Boolean).sort();
        ATTRIBUTE_MANIFEST['genus'].options = genusesArray.length > 0 ? genusesArray : ['Generic'];

        StudioState.allAbilities = rawAbs.map(ab => {
            let desc = '';
            try { desc = generateAbilityDescription(ab, rawAbs, tempCards, StudioState.customTribesList); } catch (e) { }
            return { ...ab, version: Number(ab.version) || 1, displayDescription: desc };
        });
        StudioState.allAbilitiesRegistry = [...StudioState.allAbilities];
        CardState.allAbilities = StudioState.allAbilities;
        CardState.allAbilitiesRegistry = [...StudioState.allAbilities];

        const hydratedCustomCards = customCards.map(c => {
            const hydratedCard = { ...c, version: Number(c.version) || 1 };
            if (hydratedCard.abilities) {
                hydratedCard.abilities = hydratedCard.abilities.map(ab => {
                    const hyd = hydrateAbility(ab, rawAbs);
                    if (hyd) {
                        hyd.version = Number(hyd.version || ab.abilityVersion) || 1;
                        try { hyd.displayDescription = generateAbilityDescription(hyd, rawAbs, tempCards, StudioState.customTribesList); } catch (e) { }
                    }
                    return hyd;
                }).filter(Boolean);
            }
            return hydratedCard;
        });

        // Deduplicate so custom/versioned overrides replace static CARD_CATALOG entries with matching IDs
        const customIds = new Set(hydratedCustomCards.map(c => c.id));
        const baseCatalog = CARD_CATALOG
            .filter(c => !customIds.has(c.id))
            .map(c => ({ ...c, version: Number(c.version) || 1 }));

        CardState.allCards = [...baseCatalog, ...hydratedCustomCards];
        StudioState.allCards = CardState.allCards;

        this.renderUnifiedCatalog();

        // Gracefully hot-swap the active form if it isn't currently being edited or inspecting an old version
        if (CreatorState.activeId && !CreatorState.isDirty && !CardState.isReadOnlyVersion && !StudioState.isReadOnlyVersion) {
            this.switchWorkspace(CreatorState.activeMode, CreatorState.activeId);
        }
    },

    /**
     * Propagates an ability version bump to any parent abilities that grant/modify it
     * and to every card that holds any of those affected abilities.
     */
    async propagateAbilityVersionToCards(rootAbility) {
        const affectedAbilityIds = new Set([rootAbility.abilityId]);
        const queue = [rootAbility.abilityId];

        // 1. Walk reverse ability dependencies (e.g., Parent Ability grants/levels Child Ability)
        while (queue.length > 0) {
            const changedAbId = queue.shift();
            for (let i = 0; i < StudioState.allAbilities.length; i++) {
                const candidate = StudioState.allAbilities[i];
                if (affectedAbilityIds.has(candidate.abilityId)) continue;

                const deps = getDirectMechanicalAbilityDeps(candidate);
                if (deps.has(changedAbId)) {
                    const prevAbSnap = JSON.parse(JSON.stringify(candidate));
                    const bumpedAb = {
                        ...candidate,
                        version: (Number(candidate.version) || 1) + 1,
                        updatedAt: Date.now()
                    };
                    await saveAbilityToCatalog(bumpedAb, { previousSnapshot: prevAbSnap });
                    delete StudioState.abilityVersionsCache[bumpedAb.abilityId];

                    try {
                        bumpedAb.displayDescription = generateAbilityDescription(
                            bumpedAb, StudioState.allAbilities, CardState.allCards, StudioState.customTribesList
                        );
                    } catch (e) { }

                    StudioState.allAbilities[i] = bumpedAb;
                    affectedAbilityIds.add(bumpedAb.abilityId);
                    queue.push(bumpedAb.abilityId);
                }
            }
        }

        // Keep ability registries synchronized
        StudioState.allAbilitiesRegistry = [...StudioState.allAbilities];
        CardState.allAbilities = StudioState.allAbilities;
        CardState.allAbilitiesRegistry = [...StudioState.allAbilities];

        // 2. Bump version & write immutable snapshot for every card referencing any affected ability
        let cardsUpdatedCount = 0;

        for (let i = 0; i < CardState.allCards.length; i++) {
            const card = CardState.allCards[i];
            if (!Array.isArray(card.abilities) || card.abilities.length === 0) continue;

            const usesAffectedAbility = card.abilities.some(a => {
                const abId = a.abilityId || a.id || a;
                return affectedAbilityIds.has(abId);
            });

            if (!usesAffectedAbility) continue;

            const prevCardSnapshot = JSON.parse(JSON.stringify(card));
            const rehydratedAbilities = card.abilities.map(a => {
                const abId = a.abilityId || a.id || a;
                const paramX = a.paramX !== undefined ? a.paramX : null;
                const isSelectable = !!a.isSelectable;
                const hyd = hydrateAbility({ abilityId: abId, paramX, isSelectable }, StudioState.allAbilities);
                if (!hyd) return null;

                const latestAb = StudioState.allAbilities.find(x => x.abilityId === abId);
                hyd.version = Number(latestAb?.version || hyd.version) || 1;
                try {
                    hyd.displayDescription = generateAbilityDescription(
                        hyd, StudioState.allAbilities, CardState.allCards, StudioState.customTribesList
                    );
                } catch (e) { }
                return hyd;
            }).filter(Boolean);

            const updatedCard = {
                ...card,
                version: (Number(card.version) || 1) + 1,
                updatedAt: Date.now(),
                abilities: rehydratedAbilities
            };

            await saveCardToCatalog(updatedCard, {
                previousSnapshot: prevCardSnapshot,
                abilityRegistry: StudioState.allAbilities
            });

            CardState.allCards[i] = updatedCard;
            delete CardState.cardVersionsCache[updatedCard.id];
            cardsUpdatedCount++;
        }

        StudioState.allCards = CardState.allCards;
        return cardsUpdatedCount;
    },

    renderUnifiedCatalog() {
        const catalogEl = document.getElementById('unified-catalog');
        if (!catalogEl) return;

        const combined = [...CardState.allCards, ...StudioState.allAbilities].map(item => {
            return {
                ...item,
                unifiedId: item.id || item.abilityId,
                unifiedType: item.id ? 'card' : 'ability'
            };
        });

        catalogEl.setItems(combined, (item) => {
            const isCard = item.unifiedType === 'card';
            const verLabel = `v${item.version || 1}`;
            let contentHtml = '';

            if (isCard) {
                let tribeName = item.tribe || 'Generic';
                if (!tribeName.startsWith('tribe_')) {
                    const match = CardState.customTribes.find(t => t.id === tribeName || t.name === tribeName);
                    if (match) tribeName = match.name;
                } else {
                    const match = CardState.customTribes.find(t => t.id === tribeName);
                    if (match) tribeName = match.name;
                }

                contentHtml = `
                    <div class="flex items-center gap-2 overflow-hidden pointer-events-none">
                        <span class="w-6 h-6 rounded bg-amber-500 text-black font-extrabold flex items-center justify-center text-[10px] shrink-0 shadow border border-amber-700">${item.cost || 0}</span>
                        <div class="flex flex-col truncate">
                            <span class="font-bold text-amber-300 truncate">${escapeEditorHtml(getEditorDisplayName({ ...item, name: item.name || 'Unnamed Card' }))}</span>
                            <span class="text-[9px] text-slate-400 capitalize truncate">${tribeName} • ${item.type || 'Unit'} • ${verLabel}</span>
                        </div>
                    </div>
                    ${(item.abilities && item.abilities.length > 0) ? `<span class="text-[9px] bg-indigo-950 text-indigo-300 px-1.5 py-0.5 rounded border border-indigo-900 shrink-0 ml-1 shadow-inner">${item.abilities.length} Abil</span>` : ''}
                `;
            } else {
                let effectsCount = 0;
                if (item.effects) {
                    effectsCount = item.effects.reduce((acc, g) => acc + (g.payloads ? g.payloads.length : 1), 0);
                }
                contentHtml = `
                    <div class="flex items-center gap-2 overflow-hidden pointer-events-none w-full">
                        <span class="w-6 h-6 rounded bg-slate-800 text-amber-400 font-extrabold flex items-center justify-center text-[12px] shrink-0 shadow border border-slate-700">⚡</span>
                        <div class="flex flex-col truncate w-full">
                            <span class="font-bold text-amber-300 truncate">${escapeEditorHtml(getEditorDisplayName({ ...item, name: item.name || 'Unnamed Ability' }))}</span>
                            <span class="text-[9px] text-slate-400 capitalize truncate">${(item.trigger || 'MANUAL').replace(/_/g, ' ')} • ${item.effects ? item.effects.length : 0} Targets • ${verLabel}</span>
                        </div>
                    </div>
                    ${effectsCount > 0 ? `<span class="text-[9px] bg-emerald-950 text-emerald-300 px-1.5 py-0.5 rounded border border-emerald-900 shrink-0 ml-1 shadow-inner">${effectsCount} Acts</span>` : ''}
                `;
            }

            return `
                <div data-catalog-id="${item.unifiedId}" onclick="window.CreatorController.requestNavigation('${item.unifiedType}', '${item.unifiedId}')" 
                     class="p-2 bg-slate-900/60 border border-slate-700/50 hover:border-amber-500/50 rounded-xl text-xs cursor-pointer flex justify-between items-center transition-all group relative overflow-hidden">
                    ${contentHtml}
                </div>
            `;
        });

        if (CreatorState.activeId) {
            catalogEl.setActiveItem(CreatorState.activeId);
        }
    },

    async requestNavigation(type, id) {
        if (CreatorState.activeMode === type && CreatorState.activeId === id) {
            if (!id && CreatorState.isDirty) {
                const userConfirmedDiscard = await this.showDirtyModal();
                if (!userConfirmedDiscard) return;
                this.switchWorkspace(type, id);
            }
            return;
        }

        if (CreatorState.isDirty) {
            const userConfirmedDiscard = await this.showDirtyModal();
            if (!userConfirmedDiscard) return;
        }

        window.location.hash = id || `new_${type}`;
    },

    handleHashRoute() {
        const hash = window.location.hash.replace('#', '');
        if (!hash) {
            if (CreatorState.activeMode === 'card' && !CreatorState.activeId) return;
            if (CreatorState.activeMode === 'ability' && !CreatorState.activeId) return;

            this.switchWorkspace('empty', null);
            return;
        }

        let type = '';
        let id = '';

        if (hash.startsWith('new_')) {
            type = hash.split('_')[1];
            id = '';
        } else if (hash.startsWith('card_') || hash.startsWith('custom_')) {
            type = 'card';
            id = hash.replace('custom_', 'card_');

            if (hash.startsWith('custom_')) {
                window.history.replaceState(null, '', `#${id}`);
            }
        } else if (hash.startsWith('ability_')) {
            type = 'ability';
            id = hash;
        } else {
            if (CardState.allCards.some(c => c.id === hash)) {
                type = 'card';
                id = hash;
            } else if (StudioState.allAbilities.some(a => a.abilityId === hash || a.id === hash)) {
                type = 'ability';
                id = hash;
            } else {
                return;
            }
        }

        if (type === 'card' || type === 'ability') {
            this.switchWorkspace(type, id);
        }
    },

    switchWorkspace(mode, id) {
        CreatorState.activeMode = mode;
        CreatorState.activeId = id;

        // Ensure read-only state from viewing an older version never leaks across workspaces
        if (mode !== 'card') {
            setCardWorkspaceReadOnly(false, 1, 1);
        }
        if (mode !== 'ability') {
            setAbilityWorkspaceReadOnly(false, 1, 1);
        }

        document.getElementById('workspace-empty').classList.add('hidden');
        document.getElementById('workspace-card').classList.add('hidden');
        document.getElementById('workspace-card').classList.remove('flex');
        document.getElementById('workspace-ability').classList.add('hidden');
        document.getElementById('workspace-ability').classList.remove('flex');

        const titleEl = document.getElementById('workspace-title');
        const topbar = document.getElementById('global-topbar');

        const catalogEl = document.getElementById('unified-catalog');
        if (catalogEl) catalogEl.setActiveItem(id);

        if (mode === 'card') {
            titleEl.innerText = "⚡ Editing Card";
            titleEl.className = "text-lg font-black text-blue-400 uppercase tracking-wider";
            document.getElementById('workspace-card').classList.remove('hidden');
            document.getElementById('workspace-card').classList.add('flex');

            if (id) {
                const card = CardState.allCards.find(c => c.id === id);
                if (card) {
                    if (!document.getElementById('form-title')) {
                        const dummy = document.createElement('div');
                        dummy.id = 'form-title';
                        dummy.className = 'hidden';
                        document.body.appendChild(dummy);
                    }
                    loadCard(id);
                    this.updateRightPanePreview(card, 'card');
                    topbar.showButtons(true);
                } else {
                    showToast('Card not found.', 'error');
                    window.location.hash = '';
                    return;
                }
            } else {
                resetCardForm();
                topbar.showButtons(false);
            }

            document.getElementById('card-relationships-panel').classList.remove('hidden');
            document.getElementById('ability-relationships-panel').classList.add('hidden');

        } else if (mode === 'ability') {
            const existingAb = id ? StudioState.allAbilities.find(a => a.abilityId === id) : null;
            titleEl.innerText = existingAb ? `⚡ Editing Ability (v${existingAb.version || 1})` : "⚡ Editing Ability";
            titleEl.className = "text-lg font-black text-amber-400 uppercase tracking-wider";
            document.getElementById('workspace-ability').classList.remove('hidden');
            document.getElementById('workspace-ability').classList.add('flex');

            const banner = document.getElementById('jump-return-banner');
            if (CreatorState.returnContext) {
                banner.classList.remove('hidden');
                document.getElementById('jump-target-name').innerText = CreatorState.returnContext.name || 'Card';
            } else {
                banner.classList.add('hidden');
            }

            if (id) {
                if (existingAb) {
                    loadAbility(id);

                    updateTriggerComposite();
                    renderAdditionalTriggers();
                    renderLogicTrees();
                    renderEffects();
                    updateTargetingUI();
                    updateAbilityJSONPreview();

                    this.updateRightPanePreview(existingAb, 'ability');
                    renderAssociatedCards();
                    topbar.showButtons(true);
                } else {
                    showToast('Ability not found.', 'error');
                    window.location.hash = '';
                    return;
                }
            } else {
                resetAbilityForm();

                updateTriggerComposite();
                renderAdditionalTriggers();
                renderLogicTrees();
                renderEffects();
                updateTargetingUI();
                updateAbilityJSONPreview();
                renderAssociatedCards();

                topbar.showButtons(false);
            }

            document.getElementById('card-relationships-panel').classList.add('hidden');
            document.getElementById('ability-relationships-panel').classList.remove('hidden');

        } else {
            titleEl.innerText = "⚡ Workspace";
            document.getElementById('workspace-empty').classList.remove('hidden');

            const jsonContainer = document.getElementById('json-preview-container');
            if (jsonContainer) jsonContainer.innerHTML = '';

            const rightPreview = document.getElementById('right-preview-container');
            if (rightPreview) rightPreview.innerHTML = '<div class="text-xs text-slate-500 italic flex items-center justify-center h-full">Preview Area</div>';

            const rightTitle = document.getElementById('right-preview-title');
            if (rightTitle) rightTitle.innerText = 'Live Preview';

            topbar.showButtons(false);
        }

        this.clearDirty();
    },

    updateRightPanePreview(item, type) {
        const previewContainer = document.getElementById('right-preview-container');
        const titleEl = document.getElementById('right-preview-title');

        if (type === 'card') {
            titleEl.innerText = CardState.isReadOnlyVersion
                ? `Card Preview (v${CardState.viewingVersion} Snapshot)`
                : 'Card Preview';
            previewContainer.innerHTML = `<card-preview card-data="${encodeURIComponent(JSON.stringify(item)).replace(/'/g, "%27")}"></card-preview>`;
        } else {
            titleEl.innerText = StudioState.isReadOnlyVersion
                ? `Generated Glossary (v${StudioState.viewingVersion} Snapshot)`
                : 'Generated Glossary';
            const glossaryEntries = extractGlossary([item], StudioState.allAbilitiesRegistry, item.description);
            if (glossaryEntries.length === 0) {
                previewContainer.innerHTML = '<div class="text-xs text-slate-500 italic flex items-center justify-center h-full">No glossary terms detected.</div>';
                return;
            }

            previewContainer.innerHTML = `<div class="flex flex-col gap-2 w-full h-full overflow-y-auto minimal-scrollbar p-1 items-start justify-start">` +
                glossaryEntries.map(a => `
                    <div class="bg-slate-900/90 p-3 rounded-lg border border-slate-700 w-full shrink-0">
                        <div class="font-black text-fuchsia-300 text-[11px]">${a.name || a.abilityId || a.id}</div>
                        <div class="text-slate-300 text-[10px] mt-1">${formatAbilityDescription(a, StudioState.allAbilitiesRegistry)}</div>
                    </div>
                `).join('') + `</div>`;
        }
    },

    async jumpToNewAbility() {
        if (CardState.isReadOnlyVersion) {
            showToast('Switch to the latest card version before adding a new ability.', 'warning');
            return;
        }
        await this.handleSave(true); // Auto-save card (even as draft)

        const cardObj = buildCardState(CreatorState.activeId);
        CreatorState.returnContext = { id: cardObj.id, name: cardObj.name };

        const newAbilityId = 'ability_' + Date.now();
        window.location.hash = newAbilityId;
    },

    cancelJump() {
        if (CreatorState.returnContext) {
            const targetHash = CreatorState.returnContext.id;
            CreatorState.returnContext = null;
            window.location.hash = targetHash;
        }
    },

    async handleSave(isAutoSave = false) {
        if (
            (CreatorState.activeMode === 'card' && CardState.isReadOnlyVersion) ||
            (CreatorState.activeMode === 'ability' && StudioState.isReadOnlyVersion)
        ) {
            if (!isAutoSave) {
                showToast('Viewing historical version (read-only). Switch to latest version to edit.', 'warning');
            }
            return;
        }

        const topbar = document.getElementById('global-topbar');
        if (!isAutoSave) topbar.setLoading('save', true);

        if (CreatorState.activeMode === 'card') {
            const cardObj = buildCardState(CreatorState.activeId);
            cardObj.isValid = !!cardObj.name && (cardObj.type !== CARD_TYPES.UNIT || !!cardObj.family);

            const existingCard = CardState.allCards.find(c => c.id === cardObj.id);
            const prevCardSnapshot = existingCard ? JSON.parse(JSON.stringify(existingCard)) : null;
            const gameplayChanged = existingCard ? hasCardGameplayChanged(existingCard, cardObj) : false;

            if (existingCard && !isAutoSave && gameplayChanged) {
                cardObj.version = (Number(existingCard.version) || 1) + 1;
                cardObj.updatedAt = Date.now();
            } else {
                cardObj.version = existingCard ? (Number(existingCard.version) || 1) : 1;
            }

            await saveCardToCatalog(cardObj, {
                previousSnapshot: prevCardSnapshot,
                abilityRegistry: CardState.allAbilities
            });

            const idx = CardState.allCards.findIndex(c => c.id === cardObj.id);
            if (idx !== -1) CardState.allCards[idx] = cardObj;
            else CardState.allCards.push(cardObj);
            StudioState.allCards = CardState.allCards;

            CreatorState.activeId = cardObj.id;
            CardState.currentEditingId = cardObj.id;
            CardState.latestVersion = cardObj.version;
            CardState.viewingVersion = cardObj.version;
            delete CardState.cardVersionsCache[cardObj.id];
            refreshVersionDropdownOptions(cardObj.id, cardObj.version, cardObj.version);

            window.history.replaceState(null, '', `#${cardObj.id}`);
            document.getElementById('workspace-title').innerText = "⚡ Editing Card";
            topbar.showButtons(true);

            if (!isAutoSave) {
                const verMsg = gameplayChanged ? ` (bumped to v${cardObj.version})` : ` (v${cardObj.version})`;
                showToast(`Card ${getEditorDisplayName(cardObj)} saved${verMsg}!`, 'success');
            }

        } else if (CreatorState.activeMode === 'ability') {
            const abObj = getCurrentAbilityState(CreatorState.activeId);
            const errors = validateAbilityLogic(abObj);
            abObj.isValid = errors.length === 0;

            const existingAb = StudioState.allAbilities.find(a => a.abilityId === abObj.abilityId);
            const prevAbSnapshot = existingAb ? JSON.parse(JSON.stringify(existingAb)) : null;
            const abGameplayChanged = existingAb ? hasAbilityGameplayChanged(existingAb, abObj) : false;

            if (existingAb && !isAutoSave && abGameplayChanged) {
                abObj.version = (Number(existingAb.version) || 1) + 1;
                abObj.updatedAt = Date.now();
            } else {
                abObj.version = existingAb ? (Number(existingAb.version) || 1) : 1;
            }

            await saveAbilityToCatalog(abObj, { previousSnapshot: prevAbSnapshot });

            try {
                abObj.displayDescription = generateAbilityDescription(
                    abObj, StudioState.allAbilities, CardState.allCards, StudioState.customTribesList
                );
            } catch (e) { }

            const idx = StudioState.allAbilities.findIndex(a => a.abilityId === abObj.abilityId);
            if (idx !== -1) StudioState.allAbilities[idx] = abObj;
            else StudioState.allAbilities.push(abObj);

            StudioState.allAbilitiesRegistry = [...StudioState.allAbilities];
            CardState.allAbilities = StudioState.allAbilities;
            CardState.allAbilitiesRegistry = [...StudioState.allAbilities];

            CreatorState.activeId = abObj.abilityId;
            StudioState.currentEditingId = abObj.abilityId;
            StudioState.latestVersion = abObj.version;
            StudioState.viewingVersion = abObj.version;
            delete StudioState.abilityVersionsCache[abObj.abilityId];
            refreshAbilityVersionDropdownOptions(abObj.abilityId, abObj.version, abObj.version);

            window.history.replaceState(null, '', `#${abObj.abilityId}`);
            document.getElementById('workspace-title').innerText = `⚡ Editing Ability (v${abObj.version})`;
            topbar.showButtons(true);

            // Propagate mechanical ability updates to all cards (and parent abilities) using it
            let propagatedCount = 0;
            if (!isAutoSave && abGameplayChanged) {
                propagatedCount = await this.propagateAbilityVersionToCards(abObj);
                renderAssociatedCards();
            }

            const abilityDatalist = document.getElementById('ability-options');
            if (abilityDatalist) abilityDatalist.innerHTML = StudioState.allAbilities.map(a => `<option value="${escapeEditorHtml(getAbilityOptionValue(a))}" label="${escapeEditorHtml(getEditorDisplayName(a))}"></option>`).join('');

            if (!isAutoSave) {
                const propSuffix = propagatedCount > 0 ? ` • Updated ${propagatedCount} card${propagatedCount === 1 ? '' : 's'}` : '';
                showToast(`Ability ${getEditorDisplayName(abObj)} (v${abObj.version}) saved${propSuffix}!`, 'success');
            }

            // Handle Jump Return Injection
            if (!isAutoSave && CreatorState.returnContext) {
                const targetCard = CardState.allCards.find(c => c.id === CreatorState.returnContext.id);
                if (targetCard) {
                    const prevTargetSnap = JSON.parse(JSON.stringify(targetCard));
                    if (!targetCard.abilities) targetCard.abilities = [];

                    const hyd = hydrateAbility({ abilityId: abObj.abilityId, paramX: null, isSelectable: false }, StudioState.allAbilities)
                        || { abilityId: abObj.abilityId, paramX: null, isSelectable: false };
                    hyd.version = abObj.version;

                    targetCard.abilities.push(hyd);
                    targetCard.version = (Number(targetCard.version) || 1) + 1;
                    targetCard.updatedAt = Date.now();

                    await saveCardToCatalog(targetCard, {
                        previousSnapshot: prevTargetSnap,
                        abilityRegistry: StudioState.allAbilities
                    });
                    delete CardState.cardVersionsCache[targetCard.id];
                }
                const targetHash = CreatorState.returnContext.id;
                CreatorState.returnContext = null;
                window.location.hash = targetHash;
            }
        }

        this.clearDirty();
        this.renderUnifiedCatalog();
        if (!isAutoSave) topbar.setLoading('save', false);
    },

    showDirtyModal() {
        return new Promise((resolve) => {
            CreatorState.pendingNavigation = resolve;
            const modal = document.getElementById('dirty-state-modal');
            modal.classList.remove('hidden');
            modal.classList.add('flex');
        });
    },

    resolveDirtyModal(discardChanges) {
        const modal = document.getElementById('dirty-state-modal');
        modal.classList.add('hidden');
        modal.classList.remove('flex');

        if (discardChanges) {
            this.clearDirty();
            if (CreatorState.pendingNavigation) CreatorState.pendingNavigation(true);
        } else {
            if (CreatorState.pendingNavigation) CreatorState.pendingNavigation(false);
        }
        CreatorState.pendingNavigation = null;
    },

    markDirty() {
        if (CreatorState.activeMode === 'card' && CardState.isReadOnlyVersion) return;
        if (CreatorState.activeMode === 'ability' && StudioState.isReadOnlyVersion) return;
        CreatorState.isDirty = true;
        const btn = document.getElementById('btn-save');
        if (btn && !btn.innerHTML.includes('*')) {
            btn.innerHTML += '*';
        }
        this.evaluateDraftState();
    },

    clearDirty() {
        CreatorState.isDirty = false;
        const btn = document.getElementById('btn-save');
        if (btn) {
            btn.innerHTML = btn.innerHTML.replace('*', '');
        }
        this.evaluateDraftState();
    },

    evaluateDraftState() {
        const btn = document.getElementById('btn-save');
        const draftWarning = document.getElementById('draft-warning');
        if (!btn) return;

        // Clear previous error highlights
        document.querySelectorAll('.error-highlight').forEach(el => {
            el.classList.remove('error-highlight', '!border-red-500', 'shadow-[0_0_8px_rgba(239,68,68,0.5)]');
        });

        let isValid = true;
        const errorFields = [];
        const specificWarning = null;

        if (CreatorState.activeMode === 'card') {
            if (CardState.isReadOnlyVersion) {
                if (draftWarning) draftWarning.classList.add('hidden');
                return;
            }
            try {
                const cardObj = buildCardState();
                if (!cardObj.name || cardObj.name.trim() === 'Unnamed Card' || cardObj.name.trim() === '') {
                    isValid = false;
                    errorFields.push('card-name');
                }
                if (cardObj.type === CARD_TYPES.UNIT && !cardObj.family) {
                    isValid = false;
                    errorFields.push('card-family');
                }
            } catch (e) {
                isValid = false;
            }
        } else if (CreatorState.activeMode === 'ability') {
            if (StudioState.isReadOnlyVersion) {
                if (draftWarning) draftWarning.classList.add('hidden');
                return;
            }
            try {
                const abObj = getCurrentAbilityState();
                if (!abObj.name || abObj.name.trim() === '') {
                    isValid = false;
                    errorFields.push('ab-name');
                }
                const logicErrors = validateAbilityLogic(abObj);
                if (logicErrors.length > 0) {
                    isValid = false;
                }
            } catch (e) {
                isValid = false;
            }
        }

        // Apply error highlights
        errorFields.forEach(id => {
            const el = document.getElementById(id);
            if (el) {
                el.classList.add('error-highlight', '!border-red-500', 'shadow-[0_0_8px_rgba(239,68,68,0.5)]');
            }
        });

        if (isValid) {
            btn.innerHTML = btn.innerHTML.replace('Save Draft', 'Save');
            btn.classList.remove('bg-amber-600');
            btn.classList.add('bg-amber-500');
            if (draftWarning) draftWarning.classList.add('hidden');
        } else {
            if (!btn.innerHTML.includes('Draft')) btn.innerHTML = btn.innerHTML.replace('Save', 'Save Draft');
            btn.classList.remove('bg-amber-500');
            btn.classList.add('bg-amber-600');
            if (draftWarning) {
                draftWarning.innerText = specificWarning || '⚠️ Draft (Invalid)';
                draftWarning.classList.remove('hidden');
            }
        }
    },

    async handleTest() {
        if (CreatorState.isDirty) {
            showToast('Please save your changes before testing.', 'warning');
            return;
        }
        const topbar = document.getElementById('global-topbar');
        if (topbar) topbar.setLoading('test', true);

        try {
            if (CreatorState.activeMode === 'card') {
                const cardObj = buildCardState();
                await launchSandboxMatch(cardObj, 'card');
            } else if (CreatorState.activeMode === 'ability') {
                const abObj = getCurrentAbilityState();
                const { item, type } = getAbilityTestTarget(abObj);
                await launchSandboxMatch(item, type);
            }
        } catch (e) {
            console.error("Test match launch failed:", e);
            showToast('Failed to launch test match.', 'error');
        }
        if (topbar) topbar.setLoading('test', false);
    },

    handleClone() {
        if (!CreatorState.activeId) return;

        window.history.pushState(null, '', `#new_${CreatorState.activeMode}`);
        CreatorState.activeId = null;

        const catalogEl = document.getElementById('unified-catalog');
        if (catalogEl) catalogEl.setActiveItem(null);

        const topbar = document.getElementById('global-topbar');
        if (topbar) topbar.showButtons(false);

        if (CreatorState.activeMode === 'card') {
            CardState.currentEditingId = null;
            CardState.latestVersion = 1;
            CardState.viewingVersion = 1;
            CardState.activeVersionAbilitySnapshots = null;
            setCardWorkspaceReadOnly(false, 1, 1);

            const selectEl = ensureVersionDropdownMounted();
            if (selectEl) selectEl.classList.add('hidden');

            document.getElementById('workspace-title').innerText = "⚡ Editing Card (Cloned)";
            const nameInput = document.getElementById('card-name');
            if (nameInput) nameInput.value += ' (Copy)';
            renderAssignedAbilities();
        } else if (CreatorState.activeMode === 'ability') {
            StudioState.currentEditingId = null;
            StudioState.latestVersion = 1;
            StudioState.viewingVersion = 1;
            setAbilityWorkspaceReadOnly(false, 1, 1);

            const abSelectEl = ensureAbilityVersionDropdownMounted();
            if (abSelectEl) abSelectEl.classList.add('hidden');

            document.getElementById('workspace-title').innerText = "⚡ Editing Ability (Cloned)";
            const nameInput = document.getElementById('ab-name');
            if (nameInput) nameInput.value += ' (Copy)';
            renderEffects();
        }

        this.markDirty();
        window.updatePreview();
        showToast(`${CreatorState.activeMode === 'card' ? 'Card' : 'Ability'} cloned as new v1! Save to keep it.`, 'info');
    },

    async handleDelete() {
        if (!CreatorState.activeId) return;
        if (CreatorState.activeMode === 'card' && CardState.isReadOnlyVersion) {
            showToast('Switch to the latest card version before deleting.', 'warning');
            return;
        }
        if (CreatorState.activeMode === 'ability' && StudioState.isReadOnlyVersion) {
            showToast('Switch to the latest ability version before deleting.', 'warning');
            return;
        }

        const topbar = document.getElementById('global-topbar');
        topbar.setLoading('delete', true);

        if (CreatorState.activeMode === 'card') {
            await deleteCardFromCatalog(CreatorState.activeId);
            CardState.allCards = CardState.allCards.filter(c => c.id !== CreatorState.activeId);
            StudioState.allCards = CardState.allCards;
            showToast('Card deleted.', 'success');
        } else if (CreatorState.activeMode === 'ability') {
            await deleteAbilityFromCatalog(CreatorState.activeId);
            StudioState.allAbilities = StudioState.allAbilities.filter(a => a.abilityId !== CreatorState.activeId);
            StudioState.allAbilitiesRegistry = [...StudioState.allAbilities];
            CardState.allAbilities = StudioState.allAbilities;
            CardState.allAbilitiesRegistry = [...StudioState.allAbilities];
            showToast('Ability deleted.', 'success');
        }

        topbar.setLoading('delete', false);
        this.switchWorkspace('empty', null);
        this.renderUnifiedCatalog();
    },

    async handleImport(data) {
        const topbar = document.getElementById('global-topbar');
        topbar.setLoading('import', true);

        const results = await processBulkImport(data, CardState.allCards, StudioState.allAbilities, CardState.customTribes);

        if (results.errors.length > 0) {
            showToast(`Import finished with ${results.errors.length} errors. See console.`, 'warning');
            console.warn("Import Errors:", results.errors);
        } else {
            showToast(`Successfully imported ${results.cardsAdded} cards & ${results.abilitiesAdded} abilities.`, 'success');
        }

        await this.refreshStudioData();

        const abilityDatalist = document.getElementById('ability-options');
        if (abilityDatalist) {
            abilityDatalist.innerHTML = CardState.allAbilities.map(ab => `<option value="${escapeEditorHtml(getAbilityOptionValue(ab))}" label="${escapeEditorHtml(getEditorDisplayName(ab))}"></option>`).join('');
        }

        topbar.setLoading('import', false);

        if (results.cardsAdded > 0) {
            const newest = [...CardState.allCards].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
            if (newest) this.switchWorkspace('card', newest.id);
        } else if (results.abilitiesAdded > 0) {
            const newest = [...StudioState.allAbilities].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
            if (newest) this.switchWorkspace('ability', newest.abilityId);
        }
    }
};

document.addEventListener('DOMContentLoaded', () => window.CreatorController.init());

// Bind Global Scope Overrides
let isUpdatingPreview = false;
window.updatePreview = () => {
    if (isUpdatingPreview) return;
    isUpdatingPreview = true;

    // Temporarily detach to break circular recursion from sub-modules
    // and force them to render their own local JSON preview boxes.
    const originalPreview = window.updatePreview;
    window.updatePreview = null;

    try {
        if (CreatorState.activeMode === 'card') {
            updateCardPreview();
            const cardObj = buildCardState();
            window.CreatorController.updateRightPanePreview(cardObj, 'card');
        } else if (CreatorState.activeMode === 'ability') {
            updateAbilityJSONPreview();
            const abObj = getCurrentAbilityState();
            window.CreatorController.updateRightPanePreview(abObj, 'ability');
        }
    } catch (e) {
        console.error("Preview update error:", e);
    } finally {
        window.updatePreview = originalPreview;
        isUpdatingPreview = false;
    }
};
window.copyCardJSON = () => {
    const obj = buildCardState();
    navigator.clipboard.writeText(JSON.stringify(obj, null, 2)).then(() => showToast('JSON Copied!', 'success'));
};
window.copyJSONPreview = () => {
    const obj = getCurrentAbilityState();
    navigator.clipboard.writeText(JSON.stringify(obj, null, 2)).then(() => showToast('JSON Copied!', 'success'));
};