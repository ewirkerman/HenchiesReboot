import { CardState } from './state.js';
import { updatePreview } from './preview.js';
import { renderAssignedAbilities } from './abilities.js';
import { ATTRIBUTE_MANIFEST } from '../../engine/attributes.js';
import { hydrateAbility } from '../../engine/utils.js';
import { generateAbilityDescription } from '../../language_description.js';
import { CARD_TYPES, CARD_TYPE_LABELS } from '../../engine/card_types.js';

const CARD_GAMEPLAY_FIELDS = [
    'type', 'tribe', 'genus', 'family', 'cost',
    'power', 'health', 'maxHealth', 'strength', 'defaultLine'
];

/**
 * Returns true only when gameplay-affecting fields or assigned abilities change.
 * Cosmetic tweaks (art panning, developer notes, editor suffix, flavor text) do not bump versions.
 */
export function hasCardGameplayChanged(oldCard, newCard) {
    if (!oldCard) return false;

    for (const field of CARD_GAMEPLAY_FIELDS) {
        if ((oldCard[field] ?? null) !== (newCard[field] ?? null)) {
            return true;
        }
    }

    const normalizeAbilities = (abs = []) => abs.map(a => {
        if (typeof a === 'string') return { id: a, paramX: null, isSelectable: false };
        return {
            id: a.abilityId || a.id,
            paramX: a.paramX ?? null,
            isSelectable: !!a.isSelectable
        };
    });

    return JSON.stringify(normalizeAbilities(oldCard.abilities)) !==
        JSON.stringify(normalizeAbilities(newCard.abilities));
}

export const hasGameplayChanged = hasCardGameplayChanged;

/**
 * Injects a subtle version dropdown between #card-name and #card-name-suffix
 * without disrupting either CSS Grid or Flexbox layouts.
 */
export function ensureVersionDropdownMounted() {
    let selectEl = document.getElementById('card-version-select');
    if (selectEl) return selectEl;

    const nameInput = document.getElementById('card-name');
    if (!nameInput) return null;

    const suffixInput = document.getElementById('card-name-suffix');

    selectEl = document.createElement('select');
    selectEl.id = 'card-version-select';
    selectEl.title = 'Card Version History (older versions open in read-only mode)';
    selectEl.className = [
        'bg-slate-900/80', 'border', 'border-slate-700/70', 'hover:border-slate-500',
        'text-slate-400', 'text-[10px]', 'font-bold', 'rounded', 'px-1.5', 'py-1',
        'outline-none', 'focus:border-amber-500', 'transition-colors', 'shrink-0',
        'cursor-pointer', 'hidden'
    ].join(' ');

    selectEl.addEventListener('change', (e) => {
        e.stopPropagation(); // Prevent bubbling into dirty-state tracker
        const targetVer = parseInt(e.target.value, 10);
        if (!isNaN(targetVer) && window.switchCardVersion) {
            window.switchCardVersion(targetVer);
        }
    });

    if (suffixInput && nameInput.parentElement === suffixInput.parentElement) {
        // Direct siblings in the same flex/inline row: insert right between Name and Suffix
        nameInput.parentElement.insertBefore(selectEl, suffixInput);
    } else {
        // Inputs are in separate labeled column wrappers (e.g. a 2-col grid):
        // Wrap #card-name in a tight flex row so the selector sits right between Name and Suffix
        const parent = nameInput.parentElement;
        const rowWrapper = document.createElement('div');
        rowWrapper.className = 'flex items-center gap-1.5 w-full';
        parent.insertBefore(rowWrapper, nameInput);
        nameInput.classList.add('flex-1', 'min-w-0');
        rowWrapper.appendChild(nameInput);
        rowWrapper.appendChild(selectEl);
    }

    return selectEl;
}

/**
 * Locks or unlocks the card workspace when inspecting a historical version.
 */
export function setCardWorkspaceReadOnly(isReadOnly, viewingVersion = 1, latestVersion = 1) {
    CardState.isReadOnlyVersion = !!isReadOnly;

    const workspace = document.getElementById('workspace-card');
    const selectEl = ensureVersionDropdownMounted();

    // Manage subtle read-only banner at the top of the card workspace
    let banner = document.getElementById('card-readonly-version-banner');
    if (workspace && !banner) {
        banner = document.createElement('div');
        banner.id = 'card-readonly-version-banner';
        banner.className = 'hidden items-center justify-between gap-2 px-3 py-1.5 mb-2 rounded-lg bg-amber-950/50 border border-amber-700/50 text-[11px] text-amber-200';
        workspace.prepend(banner);
    }

    if (banner) {
        if (isReadOnly) {
            banner.innerHTML = `
                <span>🔒 Viewing immutable snapshot <strong>v${viewingVersion}</strong> (Read-Only)</span>
                <button type="button" data-allow-readonly="true" onclick="window.switchCardVersion(${latestVersion})"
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
            if (el.id === 'card-version-select' || el.dataset.allowReadonly === 'true') {
                el.disabled = false;
                return;
            }
            el.disabled = !!isReadOnly;
        });
    }

    if (!isReadOnly) {
        // Re-apply type-based stat disabling rules when returning to editable mode
        toggleStatFields();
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

    // Dim/disable Save and Delete buttons while viewing an older snapshot (Clone & Test remain usable)
    const saveBtn = document.getElementById('btn-save') || document.getElementById('save-card-btn');
    const deleteBtn = document.getElementById('btn-delete');
    [saveBtn, deleteBtn].forEach(btn => {
        if (!btn) return;
        btn.disabled = !!isReadOnly;
        btn.classList.toggle('opacity-40', !!isReadOnly);
        btn.classList.toggle('pointer-events-none', !!isReadOnly);
    });
}

export function populateCardTypes() {
    const typeSelect = document.getElementById('card-type');
    if (!typeSelect) return;

    const currentVal = typeSelect.value;
    let optionsHtml = '';

    for (const [key, value] of Object.entries(CARD_TYPES)) {
        const label = CARD_TYPE_LABELS[value] || value.charAt(0).toUpperCase() + value.slice(1);
        optionsHtml += `<option value="${value}">${label}</option>`;
    }

    typeSelect.innerHTML = optionsHtml;
    if (currentVal && typeSelect.querySelector(`option[value="${currentVal}"]`)) {
        typeSelect.value = currentVal;
    } else {
        typeSelect.value = CARD_TYPES.UNIT;
    }
}

export function populateGenuses(tribeId, currentGenus = '') {
    const genusSelect = document.getElementById('card-genus');
    let optionsHtml = '<option value="">None</option>';
    const tribe = CardState.customTribes.find(t => t.id === tribeId || t.name === tribeId);
    if (tribe && tribe.validGenuses && tribe.validGenuses.length > 0) {
        tribe.validGenuses.forEach(g => {
            optionsHtml += `<option value="${g}">${g}</option>`;
        });
    }
    genusSelect.innerHTML = optionsHtml;
    if (currentGenus && genusSelect.querySelector(`option[value="${currentGenus}"]`)) {
        genusSelect.value = currentGenus;
    } else {
        genusSelect.value = '';
    }
}

export function populateFamily(currentFamily = '') {
    const familySelect = document.getElementById('card-family');
    if (!familySelect) return;
    let optionsHtml = '<option value="">None</option>';
    const familyDef = ATTRIBUTE_MANIFEST['family'];
    if (familyDef && familyDef.options) {
        familyDef.options.forEach(f => {
            optionsHtml += `<option value="${f}">${f}</option>`;
        });
    }
    familySelect.innerHTML = optionsHtml;
    if (currentFamily && familySelect.querySelector(`option[value="${currentFamily}"]`)) {
        familySelect.value = currentFamily;
    } else {
        familySelect.value = '';
    }
}

export function toggleStatFields() {
    const typeEl = document.getElementById('card-type');
    if (!typeEl) return;
    const type = typeEl.value;
    const typeUpper = type.toUpperCase();

    const fieldMapping = {
        'health': 'stat-health-container',
        'strength': 'stat-strength-container',
        'power': 'stat-power-container',
        'line': 'stat-line-container',
        'family': 'stat-family-container',
        'cost': 'stat-cost-container',
        'genus': 'stat-genus-container'
    };

    const healthInput = document.getElementById('card-health');
    if (healthInput && !CardState.isReadOnlyVersion) {
        if (type === CARD_TYPES.AVATAR && healthInput.value === '1') {
            healthInput.value = '20';
        } else if (type === CARD_TYPES.UNIT && healthInput.value === '20') {
            healthInput.value = '1';
        } else if (type !== CARD_TYPES.AVATAR && type !== CARD_TYPES.UNIT) {
            if (healthInput.value === '1' || healthInput.value === '20') {
                healthInput.value = ''; // Clear it out to show it is optional
            }
        }
    }

    for (const [attr, containerId] of Object.entries(fieldMapping)) {
        const container = document.getElementById(containerId);
        if (!container) continue;

        const inputEl = container.querySelector('input, select');
        const manifestDef = ATTRIBUTE_MANIFEST[attr];

        if (manifestDef && (manifestDef.allowedTypes.includes('ALL') || manifestDef.allowedTypes.includes(typeUpper))) {
            container.classList.remove('opacity-40', 'pointer-events-none', 'grayscale');
            if (inputEl && !CardState.isReadOnlyVersion) inputEl.disabled = false;
        } else {
            container.classList.add('opacity-40', 'pointer-events-none', 'grayscale');
            if (inputEl) inputEl.disabled = true;
        }
    }

    if (!CardState.isReadOnlyVersion && type === CARD_TYPES.EQUIPMENT) {
        const attachAb = CardState.allAbilities.find(a => a.name.toLowerCase() === 'attach to a unit' || a.name.toLowerCase() === 'attach');
        if (attachAb && !CardState.currentAbilities.some(a => a.id === attachAb.abilityId)) {
            CardState.currentAbilities.push({ id: attachAb.abilityId, paramX: null, isSelectable: false });
            renderAssignedAbilities();
            updatePreview();
        }
    }
}

export function resetForm() {
    CardState.currentEditingId = null;
    CardState.latestVersion = 1;
    CardState.viewingVersion = 1;
    CardState.isReadOnlyVersion = false;
    CardState.activeVersionAbilitySnapshots = null;
    window.location.hash = '';

    const selectEl = ensureVersionDropdownMounted();
    if (selectEl) {
        selectEl.innerHTML = `<option value="1">v1</option>`;
        selectEl.classList.add('hidden');
    }

    const titleEl = document.getElementById('form-title') || document.getElementById('workspace-title');
    if (titleEl) titleEl.innerText = '⚡ Design New Card';

    document.getElementById('card-name').value = '';
    const nameSuffixEl = document.getElementById('card-name-suffix');
    if (nameSuffixEl) nameSuffixEl.value = '';

    const tribeEl = document.getElementById('card-tribe');
    if (tribeEl && CardState.customTribes.length > 0) tribeEl.value = CardState.customTribes[0].id;

    document.getElementById('card-type').value = CARD_TYPES.UNIT;
    document.getElementById('card-default-line').value = 'mid';
    populateGenuses(tribeEl ? tribeEl.value : '', '');
    populateFamily('');
    document.getElementById('card-cost').value = '1';
    document.getElementById('card-power').value = '0';
    document.getElementById('card-health').value = '1';
    document.getElementById('card-strength').value = '';
    document.getElementById('card-art').value = '';

    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    setVal('card-art-x', 0); setVal('card-art-y', 0); setVal('card-art-scale', 100);
    setVal('card-nano-art-x', 0); setVal('card-nano-art-y', 0); setVal('card-nano-art-scale', 110);

    document.getElementById('card-description').value = '';
    const developerNotesEl = document.getElementById('card-developer-notes');
    if (developerNotesEl) developerNotesEl.value = '';
    const hideDeckbuilderFlag = document.getElementById('card-hide-from-deckbuilder');
    if (hideDeckbuilderFlag) hideDeckbuilderFlag.checked = false;

    const seriesDropdown = document.getElementById('card-series');
    if (seriesDropdown) seriesDropdown.value = 'Base Set';

    CardState.currentAbilities = [];

    const topbar = document.getElementById('global-topbar') || document.getElementById('studio-topbar');
    if (topbar) topbar.showButtons(false);

    populateCardTypes();
    setCardWorkspaceReadOnly(false, 1, 1);
    renderAssignedAbilities();
    updatePreview();
}

export function buildCardState(forceId = null) {
    const strVal = document.getElementById('card-strength').value;
    const cardType = document.getElementById('card-type').value;
    const typeUpper = cardType.toUpperCase();

    const isAllowed = (attr) => {
        const def = ATTRIBUTE_MANIFEST[attr];
        return def && (def.allowedTypes.includes('ALL') || def.allowedTypes.includes(typeUpper));
    };

    const parsedHealth = parseInt(document.getElementById('card-health').value);
    let defaultHealth = null;
    if (cardType === CARD_TYPES.AVATAR) defaultHealth = 20;
    else if (cardType === CARD_TYPES.UNIT) defaultHealth = 1;

    const finalHealth = isAllowed('health') ? (!isNaN(parsedHealth) ? parsedHealth : defaultHealth) : null;

    const valX = parseInt(document.getElementById('card-art-x')?.value) || 0;
    const valY = parseInt(document.getElementById('card-art-y')?.value) || 0;
    const valScale = parseInt(document.getElementById('card-art-scale')?.value);

    const nanoX = parseInt(document.getElementById('card-nano-art-x')?.value) || 0;
    const nanoY = parseInt(document.getElementById('card-nano-art-y')?.value) || 0;
    const nanoScale = parseInt(document.getElementById('card-nano-art-scale')?.value);

    const searchId = forceId || CardState.currentEditingId;
    const existingCard = CardState.allCards.find(c => c.id === searchId);
    const hideDeckbuilderCheckbox = document.getElementById('card-hide-from-deckbuilder');
    const seriesDropdown = document.getElementById('card-series');
    const selectedTribe = document.getElementById('card-tribe').value;
    const selectedTribeDefinition = CardState.customTribes.find(t => t.id === selectedTribe);

    // When viewing a historical read-only version, hydrate abilities against that snapshot's frozen abilities
    const abilityPool = (CardState.isReadOnlyVersion && Array.isArray(CardState.activeVersionAbilitySnapshots) && CardState.activeVersionAbilitySnapshots.length > 0)
        ? [
            ...CardState.activeVersionAbilitySnapshots,
            ...CardState.allAbilities.filter(live => !CardState.activeVersionAbilitySnapshots.some(snap => snap.abilityId === live.abilityId))
        ]
        : CardState.allAbilities;

    const resolvedVersion = CardState.isReadOnlyVersion && CardState.viewingVersion
        ? CardState.viewingVersion
        : (existingCard ? (Number(existingCard.version) || 1) : 1);

    const state = {
        id: searchId || ('card_' + Date.now()),
        version: resolvedVersion,
        updatedAt: existingCard ? existingCard.updatedAt : Date.now(),
        name: document.getElementById('card-name').value || 'Unnamed Card',
        editorNameSuffix: document.getElementById('card-name-suffix')?.value.trim() || '',
        tribe: selectedTribeDefinition && !selectedTribeDefinition.isDefault
            ? selectedTribeDefinition.name
            : selectedTribe,
        type: cardType,
        series: seriesDropdown ? seriesDropdown.value : 'Base Set',
        genus: isAllowed('genus') ? (document.getElementById('card-genus').value || '') : '',
        family: isAllowed('family') ? (document.getElementById('card-family').value || '') : '',
        cost: isAllowed('cost') ? (parseInt(document.getElementById('card-cost').value) || 0) : 0,
        power: isAllowed('power') ? (parseInt(document.getElementById('card-power').value) || 0) : 0,
        health: finalHealth,
        maxHealth: finalHealth,
        strength: isAllowed('strength') && strVal !== '' ? parseInt(strVal) : null,
        description: document.getElementById('card-description').value || '',
        developerNotes: document.getElementById('card-developer-notes')?.value.trim() || '',
        artUrl: document.getElementById('card-art').value || '',
        hideFromDeckBuilder: !!(hideDeckbuilderCheckbox && hideDeckbuilderCheckbox.checked),
        artX: valX,
        artY: valY,
        artScale: !isNaN(valScale) ? valScale : 100,
        nanoArtX: nanoX,
        nanoArtY: nanoY,
        nanoArtScale: !isNaN(nanoScale) ? nanoScale : 110,
        abilities: (CardState.currentAbilities || []).map(obj => {
            const ab = abilityPool.find(a => a.abilityId === obj.id);
            if (!ab) return null;

            let hasX = !!ab.requiresX;
            if (!hasX && ab.effects) {
                hasX = ab.effects.some(g => g.payloads && g.payloads.some(p => p.amountIsX || p.grantedAbilityParamXIsX || (p.nestedGroup && p.nestedGroup.payloads && p.nestedGroup.payloads.some(np => np.amountIsX || np.grantedAbilityParamXIsX))));
            }

            let pX = obj.paramX;
            if (hasX && (pX === null || pX === undefined)) pX = 1;

            const hydrated = hydrateAbility({ abilityId: obj.id, paramX: pX, isSelectable: obj.isSelectable }, abilityPool);
            if (!hydrated) return null;

            hydrated.version = Number(ab.version || obj.abilityVersion) || 1;

            try {
                hydrated.displayDescription = generateAbilityDescription(hydrated, abilityPool, CardState.allCards, CardState.customTribes);
            } catch (e) {
                console.warn("Failed to generate description for hydrated ability", e);
            }

            return hydrated;
        }).filter(Boolean)
    };

    if (isAllowed('line')) {
        state.defaultLine = document.getElementById('card-default-line').value;
    }

    populateCardTypes();
    return state;
}

// Bind for HTML calls
window.populateCardTypes = populateCardTypes;
window.populateGenuses = populateGenuses;
window.populateFamily = populateFamily;