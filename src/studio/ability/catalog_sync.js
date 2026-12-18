import { StudioState } from './state.js';
import {
    fetchCustomAbilities, saveAbilityToCatalog, fetchCustomCards,
    deleteAbilityFromCatalog, saveCardToCatalog, fetchAbilityVersions
} from '../../firebase.js';
import { CARD_CATALOG } from '../../engine/index.js';
import { hydrateAbility } from '../../engine/utils.js';
import { generateAbilityDescription } from '../../language_description.js';
import { validateAbilityLogic } from '../../ability_validation.js';
import { renderJSONPreview, showToast, openInspectionModal } from '../../ui.js';
import { launchSandboxMatch } from '../../testing.js';
import { ACTION_MANIFEST, EVENT_MANIFEST } from '../../engine/actions/action_index.js';
import { escapeEditorHtml, getEditorDisplayName } from '../editor_names.js';

/**
 * Compares two ability definitions, ignoring cosmetic/editor-only metadata.
 */
const ABILITY_NON_GAMEPLAY_KEYS = new Set([
    'updatedAt', 'snapshotSavedAt', 'version', 'displayDescription',
    'editorNameSuffix', 'developerNotes', 'isValid', 'name', 'description'
]);

function stripNonGameplayAbilityFields(ab) {
    if (!ab) return null;
    const clone = JSON.parse(JSON.stringify(ab));
    for (const key of ABILITY_NON_GAMEPLAY_KEYS) {
        delete clone[key];
    }
    return clone;
}

export function hasAbilityGameplayChanged(oldAb, newAb) {
    if (!oldAb) return false;
    return JSON.stringify(stripNonGameplayAbilityFields(oldAb)) !==
        JSON.stringify(stripNonGameplayAbilityFields(newAb));
}

/**
 * Injects a subtle version dropdown between #ab-name and #ab-name-suffix
 * without disrupting either CSS Grid or Flexbox layouts.
 */
export function ensureAbilityVersionDropdownMounted() {
    let selectEl = document.getElementById('ab-version-select');
    if (selectEl) return selectEl;

    const nameInput = document.getElementById('ab-name');
    if (!nameInput) return null;

    const suffixInput = document.getElementById('ab-name-suffix');

    selectEl = document.createElement('select');
    selectEl.id = 'ab-version-select';
    selectEl.title = 'Ability Version History (older versions open in read-only mode)';
    selectEl.className = [
        'bg-slate-900/80', 'border', 'border-slate-700/70', 'hover:border-slate-500',
        'text-slate-400', 'text-[10px]', 'font-bold', 'rounded', 'px-1.5', 'py-1',
        'outline-none', 'focus:border-amber-500', 'transition-colors', 'shrink-0',
        'cursor-pointer', 'hidden'
    ].join(' ');

    selectEl.addEventListener('change', (e) => {
        e.stopPropagation();
        const targetVer = parseInt(e.target.value, 10);
        if (!isNaN(targetVer) && window.switchAbilityVersion) {
            window.switchAbilityVersion(targetVer);
        }
    });

    if (suffixInput && nameInput.parentElement === suffixInput.parentElement) {
        nameInput.parentElement.insertBefore(selectEl, suffixInput);
    } else {
        const parent = nameInput.parentElement;
        const rowWrapper = document.createElement('div');
        rowWrapper.className = 'flex items-center gap-1.5 w-full';
        parent.insertBefore(rowWrapper, nameInput);
        nameInput.classList.add('flex-1', 'min-w-0');
        rowWrapper.appendChild(nameInput);
        rowWrapper.appendChild(selectEl);
    }

    // Ensure the activation advanced-filters toggle remains clickable in read-only mode
    const actAdvToggleBtn = document.querySelector('#act-advanced-toggle-container button');
    if (actAdvToggleBtn) actAdvToggleBtn.dataset.allowReadonly = 'true';

    return selectEl;
}

/**
 * Re-applies disabled attributes to dynamically rendered controls inside #workspace-ability
 * while viewing a read-only historical snapshot.
 */
export function syncAbilityReadOnlyDOM() {
    const isReadOnly = !!StudioState.isReadOnlyVersion;
    const workspace = document.getElementById('workspace-ability') || document.getElementById('ability-form');
    if (!workspace) return;

    const actAdvToggleBtn = document.querySelector('#act-advanced-toggle-container button');
    if (actAdvToggleBtn) actAdvToggleBtn.dataset.allowReadonly = 'true';

    const controls = workspace.querySelectorAll('input, select, textarea, button');
    controls.forEach(el => {
        if (el.id === 'ab-version-select' || el.dataset.allowReadonly === 'true') {
            el.disabled = false;
            return;
        }
        if (isReadOnly) {
            el.disabled = true;
        }
    });
}

/**
 * Locks or unlocks the ability workspace when inspecting a historical version snapshot.
 */
export function setAbilityWorkspaceReadOnly(isReadOnly, viewingVersion = 1, latestVersion = 1) {
    StudioState.isReadOnlyVersion = !!isReadOnly;

    const workspace = document.getElementById('workspace-ability') || document.getElementById('ability-form');
    const selectEl = ensureAbilityVersionDropdownMounted();

    let banner = document.getElementById('ability-readonly-version-banner');
    if (workspace && !banner) {
        banner = document.createElement('div');
        banner.id = 'ability-readonly-version-banner';
        banner.className = 'hidden items-center justify-between gap-2 px-3 py-1.5 mb-2 rounded-lg bg-amber-950/50 border border-amber-700/50 text-[11px] text-amber-200';
        workspace.prepend(banner);
    }

    if (banner) {
        if (isReadOnly) {
            banner.innerHTML = `
                <span>🔒 Viewing immutable ability snapshot <strong>v${viewingVersion}</strong> (Read-Only)</span>
                <button type="button" data-allow-readonly="true" onclick="window.switchAbilityVersion(${latestVersion})"
                        class="px-2 py-0.5 rounded bg-amber-500/20 hover:bg-amber-500/30 border border-amber-500/40 text-amber-200 font-bold text-[10px] transition">
                    Return to v${latestVersion} (Latest)
                </button>
            `;
            banner.classList.remove('hidden');
            banner.classList.add('flex');
        } else {
            banner.classList.add('hidden');
            banner.classList.remove('flex');
        }
    }

    if (workspace) {
        const controls = workspace.querySelectorAll('input, select, textarea, button');
        controls.forEach(el => {
            if (el.id === 'ab-version-select' || el.dataset.allowReadonly === 'true') {
                el.disabled = false;
                return;
            }
            el.disabled = !!isReadOnly;
        });
    }

    if (!isReadOnly) {
        const baseTriggerEl = document.getElementById('ab-base-trigger');
        const triggerLimitSelect = document.getElementById('ab-trigger-limit');
        if (triggerLimitSelect && baseTriggerEl && baseTriggerEl.value.toUpperCase() === 'UNTRIGGERABLE') {
            triggerLimitSelect.disabled = true;
        }
    }

    if (selectEl) {
        if (isReadOnly) {
            selectEl.classList.remove('text-slate-400', 'border-slate-700/70');
            selectEl.classList.add('text-amber-300', 'border-amber-500/70', 'bg-amber-950/50');
        } else {
            selectEl.classList.add('text-slate-400', 'border-slate-700/70');
            selectEl.classList.remove('text-amber-300', 'border-amber-500/70', 'bg-amber-950/50');
        }
    }

    const saveBtn = document.getElementById('btn-save') || document.getElementById('save-ability-btn');
    const deleteBtn = document.getElementById('btn-delete');
    [saveBtn, deleteBtn].forEach(btn => {
        if (!btn) return;
        btn.disabled = !!isReadOnly;
        btn.classList.toggle('opacity-40', !!isReadOnly);
        btn.classList.toggle('pointer-events-none', !!isReadOnly);
    });
}

export function exportCurrentState(formData, uiState) {
    const activationData = {
        method: formData.actMethod,
        quickTargeting: formData.actQuickTargeting || { zones: ['FIELD'], alignment: ['ENEMY'], entityType: ['UNIT', 'AVATAR'], ignoreBattlelines: false, includeSelf: false },
        logicTree: JSON.parse(JSON.stringify(uiState.activationRoot))
    };

    if (formData.actMethod === 'NONE' && formData.triggerScope !== 'GLOBAL') {
        delete activationData.quickTargeting;
    }

    if (activationData.logicTree && activationData.logicTree.children && activationData.logicTree.children.length === 0) {
        delete activationData.logicTree;
    }

    const existingId = formData.abilityId || uiState.currentEditingId;
    const existingAb = StudioState.allAbilities?.find(a => a.abilityId === existingId);
    const resolvedVersion = StudioState.isReadOnlyVersion && StudioState.viewingVersion
        ? StudioState.viewingVersion
        : (existingAb ? (Number(existingAb.version) || 1) : 1);

    return {
        abilityId: existingId || ('ability_' + Date.now()),
        version: resolvedVersion,
        updatedAt: existingAb ? existingAb.updatedAt : Date.now(),
        name: formData.name,
        editorNameSuffix: formData.editorNameSuffix || '',
        isKeyword: !!formData.isKeyword,
        requiresX: !!formData.requiresX,
        description: formData.description || '',
        developerNotes: formData.developerNotes || '',
        trigger: formData.trigger,
        additionalTriggers: formData.additionalTriggers || [],
        triggerScope: formData.triggerScope || 'PERSONAL',
        triggerLimit: formData.triggerLimit || 'UNLIMITED',
        cooldownGroup: formData.cooldownGroup || null,
        passiveFlags: formData.passiveFlags || [],
        cost: {
            tribeAmount: parseInt(formData.tribeAmount) || 0,
            carnie: parseInt(formData.carnie) || 0,
            power: parseInt(formData.power) || 0,
            readinessCost: formData.readinessCost || 'NONE',
            escalates: !!formData.escalates,
            reuseIgnoresReadiness: !!formData.reuseIgnoresReadiness,
            requiresNoReadiness: !!formData.requiresNoReadiness,
            freeAction: !!formData.freeAction
        },
        activation: activationData,
        effects: JSON.parse(JSON.stringify(uiState.targetGroups)).map(group => {
            delete group.showAdvanced;
            if (['SELF', 'EVENT_SOURCE', 'EVENT_TARGET', 'AVATAR', 'ENEMY_AVATAR', 'SAME_AS_ACTIVATION', 'HOST', 'HOSTd'].includes(group.targetMethod)) {
                delete group.quickTargeting;
                delete group.logicTree;
                delete group.targetCount;
                delete group.targetCountIsX;
            } else {
                if (!['AUTO_RANDOM', 'AUTO_FIRST', 'AUTO_LAST'].includes(group.targetMethod)) {
                    delete group.targetCount;
                    delete group.targetCountIsX;
                } else if (!group.targetCountIsX) {
                    delete group.targetCountIsX;
                }
                if (group.logicTree && group.logicTree.children && group.logicTree.children.length === 0) {
                    delete group.logicTree;
                }
            }
            return group;
        })
    };
}

export function getCurrentAbilityState(forceId = null) {
    const triggerEl = document.getElementById('ab-trigger');
    let derivedTrigger = triggerEl ? triggerEl.value : null;

    if (!derivedTrigger) {
        const baseEl = document.getElementById('ab-base-trigger');
        const phaseEl = document.getElementById('ab-trigger-phase');
        const roleEl = document.getElementById('ab-trigger-role');

        const base = baseEl ? baseEl.value : 'MANUAL';
        const phase = phaseEl ? phaseEl.value : 'ON';
        const role = roleEl ? roleEl.value : 'ACTIVE';

        const actionManifest = ACTION_MANIFEST[base];
        const eventManifest = EVENT_MANIFEST[base];

        if (actionManifest) {
            let verb = base;
            if (role === 'PASSIVE' && actionManifest.passiveType) verb = actionManifest.passiveType;
            derivedTrigger = `${phase}_${verb}`;
        } else if (eventManifest) {
            let verb = base;
            if (role === 'PASSIVE' && eventManifest.passiveType) verb = eventManifest.passiveType;
            derivedTrigger = `${phase}_${verb}`;
        } else if (base.includes('COMBAT_ENDED')) {
            derivedTrigger = base.startsWith('ON_') ? base : `ON_${base}`;
        } else {
            derivedTrigger = base || 'MANUAL';
        }
    }

    const reqXEl = document.getElementById('ab-requires-x');
    const resolvedRequiresX = reqXEl ? reqXEl.checked : !!StudioState.requiresX;

    const formData = {
        abilityId: forceId || StudioState.currentEditingId,
        name: document.getElementById('ab-name') ? document.getElementById('ab-name').value.trim() : '',
        editorNameSuffix: document.getElementById('ab-name-suffix')?.value.trim() || '',
        isKeyword: document.getElementById('ab-is-keyword') ? document.getElementById('ab-is-keyword').checked : false,
        requiresX: resolvedRequiresX,
        description: document.getElementById('ab-description') ? document.getElementById('ab-description').value : '',
        developerNotes: document.getElementById('ab-developer-notes') ? document.getElementById('ab-developer-notes').value.trim() : '',
        trigger: derivedTrigger,
        additionalTriggers: StudioState.additionalTriggers || [],
        triggerScope: document.getElementById('ab-trigger-scope') ? document.getElementById('ab-trigger-scope').value : 'PERSONAL',
        triggerLimit: document.getElementById('ab-trigger-limit') ? document.getElementById('ab-trigger-limit').value : 'UNLIMITED',
        cooldownGroup: document.getElementById('ab-cooldown-group')?.value || null,
        passiveFlags: Array.from(document.querySelectorAll('.ab-flag-chk:checked')).map(cb => cb.value),
        tribeAmount: document.getElementById('ab-cost-tribe-amt') ? document.getElementById('ab-cost-tribe-amt').value : '0',
        carnie: document.getElementById('ab-cost-tent') ? document.getElementById('ab-cost-tent').value : '0',
        power: document.getElementById('ab-cost-power') ? document.getElementById('ab-cost-power').value : '0',
        readinessCost: document.getElementById('ab-cost-readiness') ? document.getElementById('ab-cost-readiness').value : 'NONE',
        escalates: document.getElementById('ab-cost-escalates') ? document.getElementById('ab-cost-escalates').checked : false,
        reuseIgnoresReadiness: document.getElementById('ab-cost-reuse-exempt') ? document.getElementById('ab-cost-reuse-exempt').checked : false,
        requiresNoReadiness: document.getElementById('ab-cost-no-readiness') ? document.getElementById('ab-cost-no-readiness').checked : false,
        freeAction: document.getElementById('ab-cost-free-action') ? document.getElementById('ab-cost-free-action').checked : false,
        actMethod: document.getElementById('ab-act-method') ? document.getElementById('ab-act-method').value : 'NONE',
        actQuickTargeting: StudioState.activationQuickTargeting
    };

    const uiState = {
        currentEditingId: StudioState.currentEditingId,
        activationRoot: StudioState.activationRoot,
        targetGroups: StudioState.effectGroups
    };

    return exportCurrentState(formData, uiState);
}

export function updateJSONPreview() {
    const state = getCurrentAbilityState();

    if (window.updatePreview) {
        window.updatePreview();
    } else {
        renderJSONPreview('json-preview-container', state, 'copyJSONPreview');
    }

    const stateForAutoGen = { ...state, description: '' };
    let autoDesc = 'Complete the ability details to generate a description.';
    try {
        const generated = generateAbilityDescription(stateForAutoGen, StudioState.allAbilities, StudioState.allCards, StudioState.customTribesList);
        if (generated) autoDesc = generated;
    } catch (e) {
        autoDesc = 'Unable to generate description (schema updating).';
    }
    const descEl = document.getElementById('ab-auto-description');
    if (descEl) descEl.innerText = autoDesc;
}

export function copyJSONPreview() {
    const state = getCurrentAbilityState();
    navigator.clipboard.writeText(JSON.stringify(state, null, 2)).then(() => {
        showToast('JSON Copied to Clipboard!', 'success');
    });
}

export async function handleSaveAbility() {
    if (StudioState.isReadOnlyVersion) {
        showToast('Viewing historical version (read-only). Switch to latest version to edit.', 'warning');
        return;
    }

    const ability = getCurrentAbilityState(StudioState.currentEditingId);

    const validationErrors = validateAbilityLogic(ability);
    if (validationErrors.length > 0) {
        showToast(`Cannot save: ${validationErrors[0]}`, 'error');
        return;
    }

    if (!ability.name || ability.name === '') {
        showToast(`Cannot save: Please provide an Ability Name!`, 'error');
        return;
    }

    const isDuplicate = StudioState.allAbilities.some(a => (a.name || '').trim().toLowerCase() === ability.name.toLowerCase() && a.abilityId !== ability.abilityId);
    const originalAb = StudioState.allAbilities.find(a => a.abilityId === StudioState.currentEditingId);
    const isNameChanged = !originalAb || (originalAb.name || '').trim().toLowerCase() !== ability.name.toLowerCase();

    if (isDuplicate && (!StudioState.currentEditingId || isNameChanged)) {
        showToast(`Cannot save: An ability named '${ability.name}' already exists!`, 'error');
        return;
    }

    const prevSnapshot = originalAb ? JSON.parse(JSON.stringify(originalAb)) : null;
    const gameplayChanged = originalAb ? hasAbilityGameplayChanged(originalAb, ability) : false;

    if (originalAb && gameplayChanged) {
        ability.version = (Number(originalAb.version) || 1) + 1;
        ability.updatedAt = Date.now();
    } else {
        ability.version = originalAb ? (Number(originalAb.version) || 1) : 1;
    }

    const topbar = document.getElementById('global-topbar') || document.getElementById('studio-topbar');
    if (topbar && topbar.setLoading) topbar.setLoading('save', true);

    const cloudSaveSuccess = await saveAbilityToCatalog(ability, { previousSnapshot: prevSnapshot });

    let newDesc = '';
    try { newDesc = generateAbilityDescription(ability, StudioState.allAbilities, StudioState.allCards, StudioState.customTribesList); } catch (e) { }
    const processedAbility = { ...ability, displayDescription: newDesc };

    StudioState.allAbilities = [...StudioState.allAbilities.filter(a => a.abilityId !== ability.abilityId), processedAbility];
    StudioState.allAbilitiesRegistry = [...StudioState.allAbilities];

    // Propagate version updates to cards if running in standalone mode without CreatorController
    let propagatedCards = 0;
    if (gameplayChanged && !window.CreatorController) {
        for (let i = 0; i < StudioState.allCards.length; i++) {
            const card = StudioState.allCards[i];
            if (!Array.isArray(card.abilities)) continue;
            const usesAb = card.abilities.some(a => (a.abilityId || a.id || a) === ability.abilityId);
            if (!usesAb) continue;

            const prevCardSnap = JSON.parse(JSON.stringify(card));
            const updatedCard = {
                ...card,
                version: (Number(card.version) || 1) + 1,
                updatedAt: Date.now()
            };
            await saveCardToCatalog(updatedCard, {
                previousSnapshot: prevCardSnap,
                abilityRegistry: StudioState.allAbilities
            });
            StudioState.allCards[i] = updatedCard;
            propagatedCards++;
        }
    }

    if (topbar && topbar.setLoading) topbar.setLoading('save', false);

    if (cloudSaveSuccess) {
        const propText = propagatedCards > 0 ? ` • Updated ${propagatedCards} card(s)` : '';
        showToast(`Ability '${getEditorDisplayName(ability)}' (v${ability.version}) saved${propText}!`, 'success');
    } else {
        showToast(`⚠️ Cloud save failed! '${getEditorDisplayName(ability)}' saved locally.`, 'error');
    }

    StudioState.currentEditingId = ability.abilityId;
    StudioState.latestVersion = ability.version;
    StudioState.viewingVersion = ability.version;
    delete StudioState.abilityVersionsCache[ability.abilityId];
    refreshAbilityVersionDropdownOptions(ability.abilityId, ability.version, ability.version);

    renderCatalogList();
    renderAssociatedCards();

    if (!window.CreatorController) {
        window.location.hash = ability.abilityId;
        const heading = document.getElementById('form-heading');
        if (heading) heading.innerText = `⚡ Edit: ${getEditorDisplayName(ability)}`;
    } else {
        window.history.replaceState(null, '', `#${ability.abilityId}`);
        const wsTitle = document.getElementById('workspace-title');
        if (wsTitle) wsTitle.innerText = `⚡ Editing Ability (v${ability.version})`;
    }

    if (topbar) topbar.showButtons(true);
}

export async function handleDeleteAbility() {
    if (StudioState.isReadOnlyVersion) {
        showToast('Switch to the latest ability version before deleting.', 'warning');
        return;
    }
    if (StudioState.currentEditingId) {
        await deleteAbilityFromCatalog(StudioState.currentEditingId);
        StudioState.allAbilities = StudioState.allAbilities.filter(a => a.abilityId !== StudioState.currentEditingId);
        StudioState.allAbilitiesRegistry = [...StudioState.allAbilities];
        resetForm();
        renderCatalogList();
    }
}

export function handleCloneAbility() {
    if (!StudioState.currentEditingId) return;

    const currentConfig = getCurrentAbilityState();
    StudioState.currentEditingId = null;
    StudioState.latestVersion = 1;
    StudioState.viewingVersion = 1;
    setAbilityWorkspaceReadOnly(false, 1, 1);

    const selectEl = ensureAbilityVersionDropdownMounted();
    if (selectEl) selectEl.classList.add('hidden');

    if (window.CreatorController) {
        window.history.pushState(null, '', `#new_ability`);
        const wsTitle = document.getElementById('workspace-title');
        if (wsTitle) wsTitle.innerText = `⚡ Editing Ability (Cloned)`;
    } else {
        window.location.hash = '';
        const heading = document.getElementById('form-heading');
        if (heading) heading.innerText = `⚡ Design Ability Logic (Cloned)`;
    }

    StudioState.activeAssignerId = null;
    const nameInput = document.getElementById('ab-name');
    if (nameInput) nameInput.value = currentConfig.name + ' (Copy)';

    const topbar = document.getElementById('global-topbar') || document.getElementById('studio-topbar');
    if (topbar) topbar.showButtons(false);

    if (typeof window.renderEffects === 'function') window.renderEffects();
    updateJSONPreview();
    showToast('Ability cloned as new v1! Save to keep it.', 'info');
}

export function resetForm() {
    StudioState.currentEditingId = null;
    StudioState.activeAssignerId = null;
    StudioState.requiresX = false;
    StudioState.latestVersion = 1;
    StudioState.viewingVersion = 1;
    StudioState.isReadOnlyVersion = false;

    const selectEl = ensureAbilityVersionDropdownMounted();
    if (selectEl) {
        selectEl.innerHTML = `<option value="1">v1</option>`;
        selectEl.classList.add('hidden');
    }

    if (!window.CreatorController) {
        window.location.hash = '';
        const headingEl = document.getElementById('form-heading');
        if (headingEl) headingEl.innerText = `⚡ Design Ability Logic`;
    }

    const elName = document.getElementById('ab-name');
    if (elName) elName.value = '';

    const elNameSuffix = document.getElementById('ab-name-suffix');
    if (elNameSuffix) elNameSuffix.value = '';

    const elKeyword = document.getElementById('ab-is-keyword');
    if (elKeyword) elKeyword.checked = false;

    const elReqX = document.getElementById('ab-requires-x');
    if (elReqX) elReqX.checked = false;

    const elDesc = document.getElementById('ab-description');
    if (elDesc) elDesc.value = '';

    const elDeveloperNotes = document.getElementById('ab-developer-notes');
    if (elDeveloperNotes) elDeveloperNotes.value = '';

    const elBaseTrig = document.getElementById('ab-base-trigger');
    if (elBaseTrig) elBaseTrig.value = 'MANUAL';

    const elPhase = document.getElementById('ab-trigger-phase');
    if (elPhase) elPhase.value = 'ON';

    const elRole = document.getElementById('ab-trigger-role');
    if (elRole) elRole.value = 'ACTIVE';

    if (typeof window.updateTriggerComposite === 'function') window.updateTriggerComposite();

    StudioState.additionalTriggers = [];
    if (typeof window.renderAdditionalTriggers === 'function') window.renderAdditionalTriggers();

    const elLimit = document.getElementById('ab-trigger-limit');
    if (elLimit) elLimit.value = 'UNLIMITED';

    const elCooldownGroup = document.getElementById('ab-cooldown-group');
    if (elCooldownGroup) elCooldownGroup.value = '';

    document.querySelectorAll('.ab-flag-chk').forEach(cb => cb.checked = false);
    if (typeof window.updatePassiveFlagsCount === 'function') window.updatePassiveFlagsCount();

    const elCostTribe = document.getElementById('ab-cost-tribe-amt');
    if (elCostTribe) elCostTribe.value = '0';

    const elCostTent = document.getElementById('ab-cost-tent');
    if (elCostTent) elCostTent.value = '0';

    const elCostPower = document.getElementById('ab-cost-power');
    if (elCostPower) elCostPower.value = '0';

    const elReady = document.getElementById('ab-cost-readiness');
    if (elReady) elReady.value = 'NONE';

    const elEscalates = document.getElementById('ab-cost-escalates');
    if (elEscalates) elEscalates.checked = false;

    const elReuse = document.getElementById('ab-cost-reuse-exempt');
    if (elReuse) elReuse.checked = false;

    const elNoReadiness = document.getElementById('ab-cost-no-readiness');
    if (elNoReadiness) elNoReadiness.checked = false;

    const elFree = document.getElementById('ab-cost-free-action');
    if (elFree) elFree.checked = false;

    const elActMethod = document.getElementById('ab-act-method');
    if (elActMethod) elActMethod.value = 'NONE';

    StudioState.activationQuickTargeting = { zones: ['FIELD'], alignment: ['ENEMY'], entityType: ['UNIT', 'AVATAR'], ignoreBattlelines: false, includeSelf: false };
    StudioState.showAdvancedActivation = false;
    StudioState.activationRoot = { type: 'group', logicalOperator: 'AND', children: [] };
    StudioState.effectGroups = [];

    const topbar = document.getElementById('global-topbar') || document.getElementById('studio-topbar');
    if (topbar) topbar.showButtons(false);

    setAbilityWorkspaceReadOnly(false, 1, 1);

    if (typeof window.renderLogicTrees === 'function') window.renderLogicTrees();
    if (typeof window.renderEffects === 'function') window.renderEffects();
    if (typeof window.updateTargetingUI === 'function') window.updateTargetingUI();
    updateJSONPreview();
    renderAssociatedCards();
}

export function renderCatalogList() {
    if (window.CreatorController) {
        window.CreatorController.renderUnifiedCatalog();
        return;
    }

    const catalogEl = document.getElementById('ability-catalog');
    if (!catalogEl) return;

    catalogEl.setItems(StudioState.allAbilities, (ab) => {
        let conditionCount = 0;
        const countConditions = (node) => {
            if (!node) return;
            if (node.type === 'condition') conditionCount++;
            else if (node.children) node.children.forEach(countConditions);
        };
        countConditions(ab.activation?.logicTree || ab.targeting?.logicTree);

        let effectsCount = 0;
        if (ab.effects) {
            effectsCount = ab.effects.reduce((acc, g) => acc + (g.payloads ? g.payloads.length : 1), 0);
        }

        return `
      <div onclick="window.loadAbility('${ab.abilityId}')" class="p-3 bg-slate-900 border border-slate-800 hover:border-amber-500 rounded-xl text-xs flex flex-col gap-1 cursor-pointer transition">
        <div class="flex justify-between items-center font-bold text-amber-300">
          <span>${escapeEditorHtml(getEditorDisplayName(ab))} <span class="text-[9px] text-slate-400 font-mono">v${ab.version || 1}</span></span>
          <span class="text-[9px] bg-amber-950 text-amber-400 px-1.5 py-0.5 rounded border border-amber-800 font-bold max-w-[120px] truncate" title="${ab.trigger}">${ab.trigger}</span>
        </div>
        <div class="text-[10px] text-emerald-400">${ab.effects?.length || 0} Targets, ${effectsCount} Actions</div>
        ${conditionCount > 0 ? `<div class="text-[9px] text-indigo-400 mt-1">${conditionCount} Nested Filters</div>` : ''}
      </div>
    `;
    });
}

function migrateLegacyXFlags(abilityData) {
    if (abilityData.requiresX) return true;
    let needsX = false;
    if (abilityData.effects) {
        abilityData.effects.forEach(g => {
            if (g.targetCountIsX) needsX = true;
            if (!g.payloads) return;
            g.payloads.forEach(p => {
                if (p.amountIsX || p.grantedAbilityParamXIsX || p.scriptUsesX) needsX = true;
                if (p.nestedGroup) {
                    if (p.nestedGroup.targetCountIsX) needsX = true;
                    if (p.nestedGroup.payloads) {
                        p.nestedGroup.payloads.forEach(np => {
                            if (np.amountIsX || np.grantedAbilityParamXIsX || np.scriptUsesX) needsX = true;
                        });
                    }
                }
            });
        });
    }
    return needsX;
}

export function populateAbilityFormFields(ab) {
    const elName = document.getElementById('ab-name');
    if (elName) elName.value = ab.name || '';

    const elNameSuffix = document.getElementById('ab-name-suffix');
    if (elNameSuffix) elNameSuffix.value = ab.editorNameSuffix || '';

    const elKeyword = document.getElementById('ab-is-keyword');
    if (elKeyword) elKeyword.checked = !!ab.isKeyword;

    StudioState.requiresX = migrateLegacyXFlags(ab);
    const elReqX = document.getElementById('ab-requires-x');
    if (elReqX) elReqX.checked = StudioState.requiresX;

    const elDesc = document.getElementById('ab-description');
    if (elDesc) elDesc.value = ab.description || '';

    const elDeveloperNotes = document.getElementById('ab-developer-notes');
    if (elDeveloperNotes) elDeveloperNotes.value = ab.developerNotes || '';

    let comp = { base: 'MANUAL', phase: 'ON', role: 'ACTIVE' };
    if (window.parseTriggerToComposite) {
        comp = window.parseTriggerToComposite(ab.trigger);
    } else if (ab.trigger) {
        const trigStr = ab.trigger.toUpperCase();
        if (trigStr.includes('COMBAT_ENDED')) {
            comp = { base: 'COMBAT_ENDED', phase: 'ON', role: 'ACTIVE' };
        } else if (trigStr.startsWith('WOULD_') || trigStr.startsWith('MODIFY_') || trigStr.startsWith('ON_')) {
            const parts = trigStr.split('_');
            comp = { phase: parts[0], base: parts.slice(1).join('_'), role: 'ACTIVE' };
        } else {
            comp = { base: trigStr, phase: 'ON', role: 'ACTIVE' };
        }
    }

    const elBase = document.getElementById('ab-base-trigger');
    if (elBase) {
        const optionExists = Array.from(elBase.options).some(opt => opt.value === comp.base);
        if (!optionExists && comp.base === 'COMBAT_ENDED') {
            const newOpt = document.createElement('option');
            newOpt.value = 'COMBAT_ENDED';
            newOpt.innerText = 'Combat Ended';
            elBase.appendChild(newOpt);
        }
        elBase.value = comp.base;
    }

    const elPhase = document.getElementById('ab-trigger-phase');
    if (elPhase) elPhase.value = comp.phase;

    const elRole = document.getElementById('ab-trigger-role');
    if (elRole) elRole.value = comp.role;

    const hiddenTrig = document.getElementById('ab-trigger');
    if (hiddenTrig) hiddenTrig.value = ab.trigger;

    if (typeof window.updateTriggerComposite === 'function') window.updateTriggerComposite();

    StudioState.additionalTriggers = Array.isArray(ab.additionalTriggers) ? [...ab.additionalTriggers] : [];
    if (typeof window.renderAdditionalTriggers === 'function') window.renderAdditionalTriggers();

    const elLimit = document.getElementById('ab-trigger-limit');
    if (elLimit) elLimit.value = ab.triggerLimit || 'UNLIMITED';

    const elCooldownGroup = document.getElementById('ab-cooldown-group');
    if (elCooldownGroup) elCooldownGroup.value = ab.cooldownGroup || '';

    document.querySelectorAll('.ab-flag-chk').forEach(cb => {
        cb.checked = ab.passiveFlags ? ab.passiveFlags.includes(cb.value) : false;
    });
    if (typeof window.updatePassiveFlagsCount === 'function') window.updatePassiveFlagsCount();

    const cost = ab.cost || {};
    const elTribeAmt = document.getElementById('ab-cost-tribe-amt');
    if (elTribeAmt) elTribeAmt.value = cost.tribeAmount || 0;

    const elTent = document.getElementById('ab-cost-tent');
    if (elTent) elTent.value = cost.carnie || cost.tent || 0;

    const elPow = document.getElementById('ab-cost-power');
    if (elPow) elPow.value = cost.power || 0;

    const elReady = document.getElementById('ab-cost-readiness');
    if (elReady) {
        if (cost.readinessCost) elReady.value = cost.readinessCost;
        else if (cost.exhausts) elReady.value = 'EXHAUSTS';
        else elReady.value = 'NONE';
    }

    const elEscalates = document.getElementById('ab-cost-escalates');
    if (elEscalates) elEscalates.checked = !!cost.escalates;

    const elReuse = document.getElementById('ab-cost-reuse-exempt');
    if (elReuse) elReuse.checked = !!cost.reuseIgnoresReadiness;

    const elNoReadiness = document.getElementById('ab-cost-no-readiness');
    if (elNoReadiness) elNoReadiness.checked = !!cost.requiresNoReadiness;

    const elFree = document.getElementById('ab-cost-free-action');
    if (elFree) elFree.checked = !!cost.freeAction;

    const elScope = document.getElementById('ab-trigger-scope');
    if (elScope) elScope.value = ab.triggerScope || 'PERSONAL';

    const srcAct = ab.activation || ab.targeting || {};
    const elActMethod = document.getElementById('ab-act-method');
    if (elActMethod) elActMethod.value = srcAct.method || 'NONE';

    const oldTargeting = srcAct.quickTargeting || {};
    StudioState.activationQuickTargeting = {
        zones: Array.isArray(oldTargeting.zones) ? oldTargeting.zones : ['FIELD'],
        alignment: Array.isArray(oldTargeting.alignment) ? oldTargeting.alignment :
            (oldTargeting.alignment === 'ANY' ? ['FRIENDLY', 'ENEMY'] : [oldTargeting.alignment || srcAct.affiliation || 'ENEMY']),
        entityType: Array.isArray(oldTargeting.entityType) ? oldTargeting.entityType :
            (oldTargeting.entityType === 'ANY' ? ['UNIT', 'AVATAR', 'EQUIPMENT', 'ARTIFACT', 'SPELL', 'BOON'] : [oldTargeting.entityType || 'UNIT']),
        ignoreBattlelines: oldTargeting.ignoreBattlelines !== undefined ? oldTargeting.ignoreBattlelines :
            (oldTargeting.line === 'ANY' || false),
        includeSelf: oldTargeting.includeSelf === true
    };

    if (srcAct.logicTree) StudioState.activationRoot = JSON.parse(JSON.stringify(srcAct.logicTree));
    else StudioState.activationRoot = { type: 'group', logicalOperator: 'AND', children: [] };

    StudioState.showAdvancedActivation = StudioState.activationRoot.children && StudioState.activationRoot.children.length > 0;

    const migrateConditions = (node) => {
        if (!node) return;
        if (node.type === 'condition' && node.attribute === 'hasTrait') node.attribute = 'hasAbility';
        if (node.children) node.children.forEach(migrateConditions);
    };
    migrateConditions(StudioState.activationRoot);

    const srcEffScope = ab.effectScope || {};

    if (ab.effects && ab.effects.length > 0) {
        StudioState.effectGroups = JSON.parse(JSON.stringify(ab.effects)).map(e => {
            if (e.payloads) {
                e.showAdvanced = e.logicTree && e.logicTree.children && e.logicTree.children.length > 0;
                migrateConditions(e.logicTree);

                if (!e.quickTargeting) e.quickTargeting = {};
                if (!Array.isArray(e.quickTargeting.zones)) e.quickTargeting.zones = ['FIELD'];
                if (!Array.isArray(e.quickTargeting.alignment)) e.quickTargeting.alignment = ['ENEMY'];
                if (!Array.isArray(e.quickTargeting.entityType)) e.quickTargeting.entityType = ['UNIT'];

                e.payloads = e.payloads.map(p => {
                    if (p.type === 'APPLY_TRAIT' || p.type === 'GRANT_TRAIT_OR_ABILITY') p.type = 'GRANT_ABILITY';
                    if (p.traitId) { p.grantedAbilityId = p.traitId; delete p.traitId; }
                    return p;
                });
                return e;
            }

            const group = {
                targetMethod: e.targetMethod || srcEffScope.method || 'SAME_AS_ACTIVATION',
                targetCount: e.targetCount || srcEffScope.count || 1,
                targetCountIsX: !!e.targetCountIsX,
                quickTargeting: e.quickTargeting || {},
                logicTree: e.logicTree || srcEffScope.logicTree || { type: 'group', logicalOperator: 'AND', children: [] },
                payloads: []
            };

            group.quickTargeting = {
                zones: Array.isArray(e.quickTargeting?.zones) ? e.quickTargeting.zones : ['FIELD'],
                alignment: Array.isArray(e.quickTargeting?.alignment) ? e.quickTargeting.alignment :
                    (e.quickTargeting?.alignment === 'ANY' ? ['FRIENDLY', 'ENEMY'] : [e.quickTargeting?.alignment || srcEffScope.affiliation || e.targetAffiliation || 'ENEMY']),
                entityType: Array.isArray(e.quickTargeting?.entityType) ? e.quickTargeting.entityType :
                    (e.quickTargeting?.entityType === 'ANY' ? ['UNIT', 'AVATAR', 'EQUIPMENT', 'ARTIFACT', 'SPELL', 'BOON'] : [e.quickTargeting?.entityType || 'UNIT']),
                ignoreBattlelines: e.quickTargeting?.ignoreBattlelines !== undefined ? e.quickTargeting.ignoreBattlelines :
                    (e.quickTargeting?.line === 'ANY' || false)
            };

            group.showAdvanced = group.logicTree.children && group.logicTree.children.length > 0;
            migrateConditions(group.logicTree);

            if (e.type === 'APPLY_TRAIT' || e.type === 'GRANT_TRAIT_OR_ABILITY') e.type = 'GRANT_ABILITY';

            group.payloads.push({
                type: e.type || 'DEAL_DAMAGE',
                duration: e.duration || 'INSTANT',
                amount: e.amount,
                stat: e.stat,
                grantedAbilityId: e.grantedAbilityId || e.traitId,
                cardId: e.cardId,
                script: e.script,
                ...(e.type === 'CUSTOM_SCRIPT' ? { undoSafe: e.undoSafe === true } : {}),
                zone: e.zone,
                zoneOwner: e.zoneOwner || 'CASTER',
                nestedGroup: e.nestedGroup
            });

            return group;
        });
    } else {
        StudioState.effectGroups = [];
    }
}

export async function refreshAbilityVersionDropdownOptions(abilityId, latestVer, selectedVer = latestVer) {
    const selectEl = ensureAbilityVersionDropdownMounted();
    if (!selectEl) return;

    selectEl.classList.remove('hidden');
    selectEl.innerHTML = `<option value="${latestVer}">v${latestVer}</option>`;
    selectEl.value = String(selectedVer);

    let versions = StudioState.abilityVersionsCache[abilityId];
    if (!versions) {
        versions = await fetchAbilityVersions(abilityId);
        StudioState.abilityVersionsCache[abilityId] = versions;
    }

    if (StudioState.currentEditingId !== abilityId) return;

    const versionNums = new Set([latestVer, ...(versions || []).map(v => Number(v.version) || 1)]);
    const sortedNums = Array.from(versionNums).sort((a, b) => b - a);

    selectEl.innerHTML = sortedNums.map(vNum => {
        const suffix = (vNum === latestVer && sortedNums.length > 1) ? ' (Latest)' : '';
        return `<option value="${vNum}">v${vNum}${suffix}</option>`;
    }).join('');

    selectEl.value = String(StudioState.viewingVersion || latestVer);
}

export async function switchAbilityVersion(targetVersion) {
    const abilityId = StudioState.currentEditingId;
    if (!abilityId) return;

    const latestAb = StudioState.allAbilities.find(a => a.abilityId === abilityId);
    if (!latestAb) return;

    const latestVer = Number(latestAb.version) || 1;
    const verNum = Number(targetVersion) || latestVer;
    const selectEl = ensureAbilityVersionDropdownMounted();

    if (window.CreatorController && window.CreatorState?.isDirty && !StudioState.isReadOnlyVersion) {
        const discard = await window.CreatorController.showDirtyModal();
        if (!discard) {
            if (selectEl) selectEl.value = String(StudioState.viewingVersion);
            return;
        }
    }

    const wsTitle = document.getElementById('workspace-title');

    if (verNum >= latestVer) {
        StudioState.viewingVersion = latestVer;
        StudioState.isReadOnlyVersion = false;

        populateAbilityFormFields(latestAb);
        if (typeof window.renderLogicTrees === 'function') window.renderLogicTrees();
        if (typeof window.renderEffects === 'function') window.renderEffects();
        if (typeof window.updateTargetingUI === 'function') window.updateTargetingUI();
        setAbilityWorkspaceReadOnly(false, latestVer, latestVer);

        updateJSONPreview();
        if (wsTitle && window.CreatorController) wsTitle.innerText = `⚡ Editing Ability (v${latestVer})`;
        if (window.CreatorController) window.CreatorController.clearDirty();
        if (selectEl) selectEl.value = String(latestVer);
        return;
    }

    let versions = StudioState.abilityVersionsCache[abilityId];
    if (!versions) {
        versions = await fetchAbilityVersions(abilityId);
        StudioState.abilityVersionsCache[abilityId] = versions;
    }

    const snapshot = (versions || []).find(v => Number(v.version) === verNum);
    if (!snapshot) {
        showToast(`Ability snapshot v${verNum} could not be found.`, 'error');
        if (selectEl) selectEl.value = String(StudioState.viewingVersion);
        return;
    }

    StudioState.viewingVersion = verNum;
    StudioState.isReadOnlyVersion = true;

    populateAbilityFormFields(snapshot);
    if (typeof window.renderLogicTrees === 'function') window.renderLogicTrees();
    if (typeof window.renderEffects === 'function') window.renderEffects();
    if (typeof window.updateTargetingUI === 'function') window.updateTargetingUI();
    setAbilityWorkspaceReadOnly(true, verNum, latestVer);

    updateJSONPreview();
    if (wsTitle && window.CreatorController) wsTitle.innerText = `⚡ Viewing Ability (v${verNum} Snapshot)`;
    if (window.CreatorController) window.CreatorController.clearDirty();
    if (selectEl) selectEl.value = String(verNum);
}

export function loadAbility(id) {
    const ab = StudioState.allAbilities.find(a => a.abilityId === id);
    if (!ab) return;

    const latestVer = Number(ab.version) || 1;
    StudioState.currentEditingId = ab.abilityId;
    StudioState.latestVersion = latestVer;
    StudioState.viewingVersion = latestVer;
    StudioState.isReadOnlyVersion = false;

    if (!window.CreatorController) {
        window.location.hash = id;
        const headingEl = document.getElementById('form-heading');
        if (headingEl) headingEl.innerText = `⚡ Edit: ${getEditorDisplayName(ab)}`;
    }

    const topbar = document.getElementById('global-topbar') || document.getElementById('studio-topbar');
    if (topbar) topbar.showButtons(true);

    populateAbilityFormFields(ab);

    if (typeof window.renderLogicTrees === 'function') window.renderLogicTrees();
    if (typeof window.renderEffects === 'function') window.renderEffects();
    if (typeof window.updateTargetingUI === 'function') window.updateTargetingUI();
    setAbilityWorkspaceReadOnly(false, latestVer, latestVer);

    updateJSONPreview();
    renderAssociatedCards();
    refreshAbilityVersionDropdownOptions(ab.abilityId, latestVer, latestVer);
}

export function getAssociatedCards() {
    if (!StudioState.currentEditingId) return [];
    const dependentAbilityIds = new Set([StudioState.currentEditingId]);
    let addedNew = true;

    while (addedNew) {
        addedNew = false;
        StudioState.allAbilities.forEach(ab => {
            if (dependentAbilityIds.has(ab.abilityId)) return;

            let isDependent = false;

            const desc = (ab.description || '') + ' ' + (ab.displayDescription || '');
            const mentionRegex = /@\[(.*?)\]/g;
            let mention;
            while ((mention = mentionRegex.exec(desc)) !== null) {
                if (dependentAbilityIds.has(mention[1])) {
                    isDependent = true;
                    break;
                }
            }

            if (!isDependent && ab.effects) {
                ab.effects.forEach(g => {
                    if (g.payloads) {
                        g.payloads.forEach(p => {
                            if (p.type === 'GRANT_ABILITY' || p.type === 'REMOVE_ABILITY') {
                                if (dependentAbilityIds.has(p.grantedAbilityId)) isDependent = true;
                            } else if (p.type === 'UPDATE_ABILITY_LEVEL') {
                                if (dependentAbilityIds.has(p.abilityId)) isDependent = true;
                            }
                            if (p.nestedGroup && p.nestedGroup.payloads) {
                                p.nestedGroup.payloads.forEach(np => {
                                    if (np.type === 'GRANT_ABILITY' || np.type === 'REMOVE_ABILITY') {
                                        if (dependentAbilityIds.has(np.grantedAbilityId)) isDependent = true;
                                    } else if (np.type === 'UPDATE_ABILITY_LEVEL') {
                                        if (dependentAbilityIds.has(np.abilityId)) isDependent = true;
                                    }
                                });
                            }
                        });
                    }
                });
            }

            if (isDependent) {
                dependentAbilityIds.add(ab.abilityId);
                addedNew = true;
            }
        });
    }

    return StudioState.allCards.filter(c => {
        if (!c.abilities) return false;
        return c.abilities.some(a => {
            const aId = typeof a === 'string' ? a : (a.abilityId || a.id);
            return dependentAbilityIds.has(aId);
        });
    });
}

export function getAbilityTestTarget(ability) {
    const testUnit = getAssociatedCards().find(card => card.type === 'unit');
    if (testUnit) {
        // When testing a historical read-only ability snapshot, inject that exact snapshot onto a clone of the test unit
        if (StudioState.isReadOnlyVersion) {
            const clonedUnit = JSON.parse(JSON.stringify(testUnit));
            clonedUnit.abilities = (clonedUnit.abilities || []).map(a => {
                const aId = typeof a === 'string' ? a : (a.abilityId || a.id);
                if (aId === ability.abilityId) {
                    const hyd = hydrateAbility({ abilityId: aId, paramX: a.paramX ?? null, isSelectable: !!a.isSelectable }, [ability, ...StudioState.allAbilities]);
                    return hyd || ability;
                }
                return a;
            });
            return { item: clonedUnit, type: 'card' };
        }
        return { item: testUnit, type: 'card' };
    }
    return { item: ability, type: 'ability' };
}

export function renderAssociatedCards() {
    const container = document.getElementById('associated-cards-list');
    if (!container) return;

    if (!StudioState.currentEditingId) {
        container.innerHTML = '<div class="text-xs text-slate-500 italic text-center p-4">Select an ability to see associated cards.</div>';
        const cntEl = document.getElementById('associated-cards-count');
        if (cntEl) cntEl.innerText = '0';
        return;
    }

    const linkedCards = getAssociatedCards();

    const cntEl = document.getElementById('associated-cards-count');
    if (cntEl) cntEl.innerText = linkedCards.length;

    if (linkedCards.length === 0) {
        container.innerHTML = '<div class="text-[10px] text-slate-500 italic text-center p-4 border border-dashed border-slate-700/50 rounded-lg mt-2">No cards natively use this ability.</div>';
        return;
    }

    container.innerHTML = linkedCards.map(c => {
        const json = encodeURIComponent(JSON.stringify(c)).replace(/'/g, "%27");
        const matchedTribe = StudioState.customTribesList?.find(t => t.id === c.tribe || t.name === c.tribe);
        const tribeName = matchedTribe ? matchedTribe.name : (c.tribe || 'Generic');
        const linkHref = window.CreatorController ? `#${c.id}` : `cards.html#${c.id}`;
        const verLabel = `v${c.version || 1}`;

        return `
        <div oncontextmenu="event.preventDefault(); window.inspectCard('${json}')" title="Right-click to inspect ${escapeEditorHtml(getEditorDisplayName(c))}" class="py-1.5 px-2 bg-slate-900/60 border border-slate-700/50 rounded-lg text-xs flex justify-between items-center transition-all group cursor-context-menu hover:border-sky-500/50 overflow-hidden">
            <div class="flex items-center gap-2 flex-1 min-w-0 pr-2 pointer-events-none">
                <span class="w-4 h-4 rounded bg-amber-500 text-black font-extrabold flex items-center justify-center text-[8px] shrink-0 shadow">${c.cost || 0}</span>
                <div class="flex flex-col truncate flex-1 min-w-0">
                    <span class="font-bold text-sky-300 truncate group-hover:text-white transition-colors text-[11px] leading-tight">${escapeEditorHtml(getEditorDisplayName(c))}</span>
                    <span class="text-[9px] text-slate-400 capitalize truncate leading-tight">${tribeName} • ${c.type || 'Unit'} • ${verLabel}</span>
                </div>
            </div>
            <div class="flex items-center gap-1 shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                <button type="button" data-allow-readonly="true" onclick="window.testAssociatedCard('${c.id}')" title="Test this card" class="text-slate-500 hover:text-purple-400 transition p-1">
                    🧪
                </button>
                <a href="${linkHref}" title="Edit ${escapeEditorHtml(getEditorDisplayName(c))}" class="text-slate-500 hover:text-sky-400 transition p-1">
                    <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor" class="w-3.5 h-3.5"><path stroke-linecap="round" stroke-linejoin="round" d="M13.19 8.688a4.5 4.5 0 011.242 7.244l-4.5 4.5a4.5 4.5 0 01-6.364-6.364l1.757-1.757m13.35-.622l1.757-1.757a4.5 4.5 0 00-6.364-6.364l-4.5 4.5a4.5 4.5 0 001.242 7.244" /></svg>
                </a>
            </div>
        </div>
    `;
    }).join('');
}

export function updateGlobalCard(updatedCard) {
    const idx = StudioState.allCards.findIndex(c => c.id === updatedCard.id);
    if (idx !== -1) StudioState.allCards[idx] = updatedCard;
    else StudioState.allCards.push(updatedCard);
    renderAssociatedCards();
}

export async function testAssociatedCard(cardId) {
    const card = StudioState.allCards.find(c => c.id === cardId);
    if (card) {
        const topbar = document.getElementById('global-topbar') || document.getElementById('studio-topbar');
        if (topbar && topbar.setLoading) topbar.setLoading('test', true);
        await launchSandboxMatch(card, 'card');
        if (topbar && topbar.setLoading) topbar.setLoading('test', false);
    }
}

export async function launchTestMatch() {
    const ability = getCurrentAbilityState();
    const { item, type } = getAbilityTestTarget(ability);
    const topbar = document.getElementById('global-topbar') || document.getElementById('studio-topbar');
    if (topbar && topbar.setLoading) topbar.setLoading('test', true);

    await launchSandboxMatch(item, type);

    if (topbar && topbar.setLoading) topbar.setLoading('test', false);
}

export async function initCardAssigner() {
    const panels = document.querySelectorAll('main .glass-panel');
    const usagePanel = panels.length >= 3 ? panels[panels.length - 1] : null;

    if (!usagePanel || document.getElementById('assign-card-container')) return;

    const container = document.createElement('div');
    container.id = 'assign-card-container';
    container.className = 'mt-auto pt-4 border-t border-slate-800 flex flex-col gap-2 w-full shrink-0';
    container.innerHTML = `
        <label class="text-[10px] font-black text-cyan-400 uppercase tracking-wider">➕ Quick Assign to Card</label>
        <input type="text" list="assign-card-options" id="assign-card-input" placeholder="Type to search cards..." class="bg-slate-900 border border-cyan-900/50 p-2 rounded text-cyan-300 text-xs w-full outline-none focus:border-cyan-500 placeholder-cyan-900/50" />
        <datalist id="assign-card-options"></datalist>
    `;
    usagePanel.appendChild(container);

    const customCards = await fetchCustomCards();
    const customIds = new Set(customCards.map(c => c.id));
    const allCards = [...CARD_CATALOG.filter(c => !customIds.has(c.id)), ...customCards];
    const datalist = document.getElementById('assign-card-options');

    allCards.forEach(c => {
        const opt = document.createElement('option');
        opt.value = (c.name || '').replace(/"/g, '&quot;');
        opt.label = getEditorDisplayName(c);
        datalist.appendChild(opt);
    });

    const input = document.getElementById('assign-card-input');
    input.addEventListener('change', async (e) => {
        if (StudioState.isReadOnlyVersion) {
            showToast('Switch to the latest ability version before assigning to a card.', 'warning');
            input.value = '';
            return;
        }

        const val = e.target.value.toLowerCase();
        const match = allCards.find(c => (c.name || '').toLowerCase() === val);

        let loadId = StudioState.activeAssignerId || window.location.hash.replace('#', '');
        if (window.CreatorController) loadId = StudioState.currentEditingId;

        if (!loadId) {
            showToast('Please select or save an ability first.', 'error');
            input.value = '';
            return;
        }

        if (match) {
            if (!match.abilities) match.abilities = [];
            const hasAb = match.abilities.some(a => (a.abilityId || a.id || a) === loadId);

            if (!hasAb) {
                input.disabled = true;
                input.value = 'Assigning...';

                const abs = await fetchCustomAbilities();
                const fullAb = abs.find(a => a.abilityId === loadId);

                if (fullAb) {
                    const prevCardSnap = JSON.parse(JSON.stringify(match));
                    match.abilities.push({
                        abilityId: fullAb.abilityId,
                        abilityVersion: Number(fullAb.version) || 1,
                        paramX: null,
                        isSelectable: false
                    });
                    match.version = (Number(match.version) || 1) + 1;
                    match.updatedAt = Date.now();

                    await saveCardToCatalog(match, {
                        previousSnapshot: prevCardSnap,
                        abilityRegistry: abs
                    });
                    showToast(`Ability assigned to ${match.name} (now v${match.version})!`, 'success');

                    updateGlobalCard(match);
                    loadAbility(loadId);
                } else {
                    showToast('Ability not found in database. Save it first.', 'error');
                }

                input.disabled = false;
                input.value = '';
                input.blur();
            } else {
                showToast(`${match.name} already has this ability.`, 'info');
                input.value = '';
            }
        }
    });
}

window.updateAbilityRequiresX = (checked) => {
    if (StudioState.isReadOnlyVersion) return;
    StudioState.requiresX = !!checked;
    updateJSONPreview();
};

window.inspectCard = (cardJson) => {
    openInspectionModal(JSON.parse(decodeURIComponent(cardJson)), StudioState.allAbilities);
};

// Bind window functions
window.loadAbility = loadAbility;
window.switchAbilityVersion = switchAbilityVersion;
window.copyJSONPreview = copyJSONPreview;
window.testAssociatedCard = testAssociatedCard;
window.updateGlobalCard = updateGlobalCard;
window.launchTestMatch = launchTestMatch;