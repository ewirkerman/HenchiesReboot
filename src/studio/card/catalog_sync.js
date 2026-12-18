import { CardState } from './state.js';
import {
    buildCardState, resetForm, toggleStatFields, populateGenuses,
    populateCardTypes, hasCardGameplayChanged, ensureVersionDropdownMounted, setCardWorkspaceReadOnly
} from './form.js';
import { updatePreview } from './preview.js';
import { renderAssignedAbilities } from './abilities.js';
import { saveCardToCatalog, deleteCardFromCatalog, fetchCardVersions } from '../../firebase.js';
import { showToast } from '../../ui.js';
import { launchSandboxMatch } from '../../testing.js';
import { CARD_TYPES, CARD_TYPE_LABELS } from '../../engine/card_types.js';
import { escapeEditorHtml, getEditorDisplayName } from '../editor_names.js';

export async function saveCard() {
    if (CardState.isReadOnlyVersion) {
        showToast('Viewing historical version (read-only). Switch to latest to edit.', 'warning');
        return;
    }

    const card = buildCardState();
    if (!card.name || card.name.trim() === 'Unnamed Card') {
        showToast('Please provide a name for the card.', 'error');
        return;
    }
    if (card.type === CARD_TYPES.UNIT && !card.family) {
        showToast('Units must have a Family assigned.', 'error');
        return;
    }

    const existingCard = CardState.allCards.find(c => c.id === card.id);
    const prevSnapshot = existingCard ? JSON.parse(JSON.stringify(existingCard)) : null;

    if (existingCard && hasCardGameplayChanged(existingCard, card)) {
        card.version = (Number(existingCard.version) || 1) + 1;
        card.updatedAt = Date.now();
    } else {
        card.version = existingCard ? (Number(existingCard.version) || 1) : 1;
    }

    const btn = document.getElementById('save-card-btn');
    const origText = btn ? btn.innerHTML : '';
    if (btn) {
        btn.innerHTML = 'Saving...';
        btn.disabled = true;
    }

    const topbar = document.getElementById('global-topbar') || document.getElementById('studio-topbar');
    if (topbar && topbar.setLoading) topbar.setLoading('save', true);

    const cloudSaveSuccess = await saveCardToCatalog(card, {
        previousSnapshot: prevSnapshot,
        abilityRegistry: CardState.allAbilities
    });

    CardState.allCards = [...CardState.allCards.filter(c => c.id !== card.id), card];
    CardState.currentEditingId = card.id;
    CardState.latestVersion = card.version;
    CardState.viewingVersion = card.version;
    delete CardState.cardVersionsCache[card.id];
    refreshVersionDropdownOptions(card.id, card.version);

    const titleEl = document.getElementById('form-title') || document.getElementById('workspace-title');
    if (titleEl) titleEl.innerText = `⚡ Edit: ${getEditorDisplayName(card)}`;
    if (topbar) topbar.showButtons(true);

    if (btn) {
        btn.innerHTML = origText;
        btn.disabled = false;
    }

    if (topbar && topbar.setLoading) topbar.setLoading('save', false);

    if (cloudSaveSuccess) {
        showToast(`Card '${getEditorDisplayName(card)}' (v${card.version}) saved!`, 'success');
    } else {
        showToast(`⚠️ Cloud save failed! Card '${getEditorDisplayName(card)}' saved locally.`, 'error');
    }
    renderCatalog();
}

export function cloneCard() {
    if (!CardState.currentEditingId) return;

    // Unlock read-only mode if cloning from an older version snapshot
    CardState.currentEditingId = null;
    CardState.latestVersion = 1;
    CardState.viewingVersion = 1;
    CardState.activeVersionAbilitySnapshots = null;
    setCardWorkspaceReadOnly(false, 1, 1);

    const selectEl = ensureVersionDropdownMounted();
    if (selectEl) selectEl.classList.add('hidden');

    const titleEl = document.getElementById('form-title') || document.getElementById('workspace-title');
    if (titleEl) titleEl.innerText = `⚡ Design New Card (Cloned)`;
    document.getElementById('card-name').value += ' (Copy)';

    const topbar = document.getElementById('global-topbar') || document.getElementById('studio-topbar');
    if (topbar) topbar.showButtons(false);

    renderAssignedAbilities();
    updatePreview();
    showToast('Card cloned as new v1! Save to keep it.', 'info');
}

export async function deleteCard() {
    if (!CardState.currentEditingId) return;
    if (CardState.isReadOnlyVersion) {
        showToast('Switch to the latest version before deleting a card.', 'warning');
        return;
    }
    await deleteCardFromCatalog(CardState.currentEditingId);
    CardState.allCards = CardState.allCards.filter(c => c.id !== CardState.currentEditingId);
    showToast('Card deleted.', 'success');
    resetForm();
    renderCatalog();
}

export async function launchTestMatch() {
    const card = buildCardState();
    const topbar = document.getElementById('global-topbar') || document.getElementById('studio-topbar');
    if (topbar && topbar.setLoading) topbar.setLoading('test', true);

    await launchSandboxMatch(card, 'card');

    if (topbar && topbar.setLoading) topbar.setLoading('test', false);
}

export function renderCatalog() {
    const catalogEl = document.getElementById('card-catalog');
    if (!catalogEl) return;

    catalogEl.setItems(CardState.allCards, (c) => {
        const matchedTribe = CardState.customTribes.find(t => t.id === c.tribe || t.name === c.tribe);
        const tribeName = matchedTribe ? matchedTribe.name : c.tribe;
        const typeLabel = CARD_TYPE_LABELS[c.type] || c.type;
        const verLabel = `v${c.version || 1}`;
        return `
        <div onclick="window.loadCard('${c.id}')" class="p-2 bg-slate-900 border border-slate-800 hover:border-amber-500 rounded-xl text-xs flex justify-between items-center cursor-pointer transition">
            <div class="flex items-center gap-2">
                <span class="w-6 h-6 rounded bg-amber-500 text-black font-extrabold flex items-center justify-center text-[10px]">${c.cost || 0}</span>
                <div class="flex flex-col">
                    <span class="font-bold text-amber-300">${escapeEditorHtml(getEditorDisplayName(c))}</span>
                    <span class="text-[9px] text-slate-400 capitalize">${tribeName} • ${typeLabel} • ${verLabel}</span>
                </div>
            </div>
            ${c.abilities && c.abilities.length > 0 ? `<span class="text-[9px] bg-indigo-950 text-indigo-300 px-1.5 py-0.5 rounded border border-indigo-900">${c.abilities.length} Abil</span>` : ''}
        </div>
        `;
    });
}

export function populateCardFormFields(card) {
    document.getElementById('card-name').value = card.name || '';
    const nameSuffixEl = document.getElementById('card-name-suffix');
    if (nameSuffixEl) nameSuffixEl.value = card.editorNameSuffix || '';

    let mappedTribe = card.tribe || 'Generic';
    const tribeMatch = CardState.customTribes.find(t =>
        t.id === mappedTribe || t.name.toLowerCase() === mappedTribe.toLowerCase()
    );
    if (tribeMatch) mappedTribe = tribeMatch.id;
    document.getElementById('card-tribe').value = mappedTribe;
    populateGenuses(mappedTribe, card.genus || '');

    populateCardTypes();
    document.getElementById('card-type').value = card.type || CARD_TYPES.UNIT;
    document.getElementById('card-default-line').value = card.defaultLine || 'mid';
    document.getElementById('card-genus').value = card.genus || '';
    document.getElementById('card-family').value = card.family || '';
    document.getElementById('card-cost').value = card.cost || 0;
    document.getElementById('card-power').value = card.power || 0;
    document.getElementById('card-health').value = card.maxHealth || card.health || 1;
    document.getElementById('card-strength').value = (card.strength !== undefined && card.strength !== null) ? card.strength : '';
    document.getElementById('card-art').value = card.artUrl || '';

    document.getElementById('card-art-x').value = card.artX ?? 0;
    document.getElementById('card-art-y').value = card.artY ?? 0;
    const sScale = document.getElementById('card-art-scale');
    if (sScale) sScale.value = card.artScale ?? 100;

    const mX = document.getElementById('card-micro-art-x');
    if (mX) mX.value = card.microArtX ?? card.artX ?? 0;
    const mY = document.getElementById('card-micro-art-y');
    if (mY) mY.value = card.microArtY ?? card.artY ?? 0;
    const mScale = document.getElementById('card-micro-art-scale');
    if (mScale) mScale.value = card.microArtScale ?? card.artScale ?? 125;

    const nX = document.getElementById('card-nano-art-x');
    if (nX) nX.value = card.nanoArtX ?? card.artX ?? 0;
    const nY = document.getElementById('card-nano-art-y');
    if (nY) nY.value = card.nanoArtY ?? card.artY ?? 0;
    const nScale = document.getElementById('card-nano-art-scale');
    if (nScale) nScale.value = card.nanoArtScale ?? card.artScale ?? 110;

    document.getElementById('card-description').value = card.description || '';
    const developerNotesEl = document.getElementById('card-developer-notes');
    if (developerNotesEl) developerNotesEl.value = card.developerNotes || '';
    const hideDeckbuilderCheckbox = document.getElementById('card-hide-from-deckbuilder');
    if (hideDeckbuilderCheckbox) hideDeckbuilderCheckbox.checked = !!card.hideFromDeckBuilder;

    const seriesDropdown = document.getElementById('card-series');
    if (seriesDropdown && card.series) seriesDropdown.value = card.series;

    CardState.currentAbilities = (card.abilities || []).map(a => {
        if (typeof a === 'string') return { id: a, abilityVersion: 1, paramX: null, isSelectable: false };
        return {
            id: a.abilityId || a.id,
            abilityVersion: Number(a.version || a.abilityVersion) || 1,
            paramX: a.paramX !== undefined ? a.paramX : null,
            isSelectable: !!a.isSelectable
        };
    });
}

export async function refreshVersionDropdownOptions(cardId, latestVer, selectedVer = latestVer) {
    const selectEl = ensureVersionDropdownMounted();
    if (!selectEl) return;

    selectEl.classList.remove('hidden');

    // Render immediate option so UI never flickers while querying Firestore subcollection
    selectEl.innerHTML = `<option value="${latestVer}">v${latestVer}</option>`;
    selectEl.value = String(selectedVer);

    let versions = CardState.cardVersionsCache[cardId];
    if (!versions) {
        versions = await fetchCardVersions(cardId);
        CardState.cardVersionsCache[cardId] = versions;
    }

    // Guard against race conditions if user navigated to another card mid-fetch
    if (CardState.currentEditingId !== cardId) return;

    const versionNums = new Set([latestVer, ...(versions || []).map(v => Number(v.version) || 1)]);
    const sortedNums = Array.from(versionNums).sort((a, b) => b - a);

    selectEl.innerHTML = sortedNums.map(vNum => {
        const suffix = (vNum === latestVer && sortedNums.length > 1) ? ' (Latest)' : '';
        return `<option value="${vNum}">v${vNum}${suffix}</option>`;
    }).join('');

    selectEl.value = String(CardState.viewingVersion || latestVer);
}

export async function switchCardVersion(targetVersion) {
    const cardId = CardState.currentEditingId;
    if (!cardId) return;

    const latestCard = CardState.allCards.find(c => c.id === cardId);
    if (!latestCard) return;

    const latestVer = Number(latestCard.version) || 1;
    const verNum = Number(targetVersion) || latestVer;
    const selectEl = ensureVersionDropdownMounted();

    // Prompt if user has unsaved edits on the latest version before loading a historical snapshot
    if (window.CreatorController && window.CreatorState?.isDirty && !CardState.isReadOnlyVersion) {
        const discard = await window.CreatorController.showDirtyModal();
        if (!discard) {
            if (selectEl) selectEl.value = String(CardState.viewingVersion);
            return;
        }
    }

    if (verNum >= latestVer) {
        CardState.viewingVersion = latestVer;
        CardState.activeVersionAbilitySnapshots = null;
        CardState.isReadOnlyVersion = false;

        populateCardFormFields(latestCard);
        setCardWorkspaceReadOnly(false, latestVer, latestVer);
        renderAssignedAbilities();
        if (window.updatePreview) window.updatePreview();
        else updatePreview();
        if (window.CreatorController) window.CreatorController.clearDirty();
        if (selectEl) selectEl.value = String(latestVer);
        return;
    }

    // Load historical immutable snapshot
    let versions = CardState.cardVersionsCache[cardId];
    if (!versions) {
        versions = await fetchCardVersions(cardId);
        CardState.cardVersionsCache[cardId] = versions;
    }

    const snapshot = (versions || []).find(v => Number(v.version) === verNum);
    if (!snapshot) {
        showToast(`Snapshot v${verNum} could not be found.`, 'error');
        if (selectEl) selectEl.value = String(CardState.viewingVersion);
        return;
    }

    CardState.viewingVersion = verNum;
    CardState.activeVersionAbilitySnapshots = Array.isArray(snapshot.abilitySnapshots) ? snapshot.abilitySnapshots : null;

    populateCardFormFields(snapshot);
    renderAssignedAbilities();
    setCardWorkspaceReadOnly(true, verNum, latestVer);

    if (window.updatePreview) window.updatePreview();
    else updatePreview();
    if (window.CreatorController) window.CreatorController.clearDirty();
    if (selectEl) selectEl.value = String(verNum);
}

export function loadCard(id) {
    const card = CardState.allCards.find(c => c.id === id);
    if (!card) return;

    const latestVer = Number(card.version) || 1;
    CardState.currentEditingId = card.id;
    CardState.latestVersion = latestVer;
    CardState.viewingVersion = latestVer;
    CardState.isReadOnlyVersion = false;
    CardState.activeVersionAbilitySnapshots = null;

    window.location.hash = id;

    const titleEl = document.getElementById('form-title') || document.getElementById('workspace-title');
    if (titleEl) titleEl.innerText = `⚡ Edit: ${getEditorDisplayName(card)}`;

    populateCardFormFields(card);

    const topbar = document.getElementById('global-topbar') || document.getElementById('studio-topbar');
    if (topbar) topbar.showButtons(true);

    setCardWorkspaceReadOnly(false, latestVer, latestVer);
    renderAssignedAbilities();
    updatePreview();
    refreshVersionDropdownOptions(card.id, latestVer, latestVer);
}

// Bind to window
window.loadCard = loadCard;
window.switchCardVersion = switchCardVersion;
window.launchTestMatch = launchTestMatch;