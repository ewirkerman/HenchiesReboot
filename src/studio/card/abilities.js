import { CardState } from './state.js';
import { updatePreview } from './preview.js';
import { buildCardState } from './form.js';
import { saveCardToCatalog } from '../../firebase.js';
import { escapeEditorHtml, getEditorDisplayName } from '../editor_names.js';
import { showToast } from '../../ui.js';

function getActiveAbilityLookupPool() {
    if (CardState.isReadOnlyVersion && Array.isArray(CardState.activeVersionAbilitySnapshots) && CardState.activeVersionAbilitySnapshots.length > 0) {
        return [
            ...CardState.activeVersionAbilitySnapshots,
            ...CardState.allAbilitiesRegistry.filter(live => !CardState.activeVersionAbilitySnapshots.some(snap => snap.abilityId === live.abilityId))
        ];
    }
    return CardState.allAbilities;
}

export function renderAssignedAbilities() {
    const container = document.getElementById('assigned-abilities');
    if (!container) return;

    if (CardState.currentAbilities.length === 0) {
        container.innerHTML = `<span class="text-xs text-slate-500 italic">No abilities assigned.</span>`;
        renderReferencedAbilities();
        return;
    }

    const isReadOnly = !!CardState.isReadOnlyVersion;
    const abilityPool = getActiveAbilityLookupPool();

    container.innerHTML = CardState.currentAbilities.map((obj, index) => {
        const ab = abilityPool.find(a => a.abilityId === obj.id);
        if (!ab) return '';

        let hasX = !!ab.requiresX;
        if (!hasX && ab.effects) {
            hasX = ab.effects.some(g => g.payloads && g.payloads.some(p => p.amountIsX || p.grantedAbilityParamXIsX || (p.nestedGroup && p.nestedGroup.payloads && p.nestedGroup.payloads.some(np => np.amountIsX || np.grantedAbilityParamXIsX))));
        }

        const xInputHtml = hasX ? `
            <div class="pointer-events-auto flex items-center gap-1 bg-amber-950/50 px-2 py-0.5 rounded border border-amber-900/50 ml-2">
                <span class="text-[10px] font-black text-amber-500">X =</span>
                <input type="number" ${isReadOnly ? 'disabled' : ''} value="${obj.paramX !== null ? obj.paramX : 1}" onchange="window.updateAbilityParamX(${index}, this.value)" class="w-10 bg-slate-900 border border-slate-700 rounded text-[10px] text-white px-1 text-center font-bold outline-none focus:border-amber-500 disabled:opacity-60">
            </div>
        ` : '';

        // Only show the toggle if the ability is specifically ON_BE_PLAYED
        const isPlayMandatory = ab.trigger === 'ON_BE_PLAYED';
        const selectableHtml = isPlayMandatory ? `
            <button ${isReadOnly ? 'disabled' : ''} onclick="window.toggleAbilitySelectable(${index})" title="${obj.isSelectable ? 'Selectable option in UI' : 'Auto-casts on play'}" class="pointer-events-auto ml-2 px-1.5 py-0.5 rounded border text-[9px] font-bold transition-colors disabled:opacity-60 ${obj.isSelectable ? 'bg-fuchsia-900/40 border-fuchsia-700/50 text-fuchsia-300' : 'bg-slate-800/50 border-slate-700 text-slate-500 hover:text-slate-300'}">
                ${obj.isSelectable ? '☑ Selectable' : '☐ Auto-cast'}
            </button>
        ` : '';

        const linkHref = window.CreatorController ? `#${ab.abilityId}` : `abilities.html#${ab.abilityId}`;
        const abVersionBadge = ab.version ? `<span class="text-[9px] text-indigo-400/70 font-mono shrink-0">v${ab.version}</span>` : '';

        return `
            <div draggable="${!isReadOnly}" 
                 ondragstart="window.handleDragStart(event, ${index})"
                 ondragover="window.handleDragOver(event)"
                 ondrop="window.handleDrop(event, ${index})"
                 ondragend="window.handleDragEnd(event)"
                 class="flex justify-between items-center bg-indigo-950/40 hover:bg-indigo-900/60 border border-indigo-900 py-1.5 px-2 rounded text-xs ${isReadOnly ? 'cursor-default' : 'cursor-move'} transition-all group overflow-hidden">
                <div class="pointer-events-none flex items-center gap-1.5 flex-1 min-w-0 pr-2">
                    ${isReadOnly ? '' : '<span class="text-indigo-500/50 text-[10px] shrink-0">☰</span>'}
                    <span class="font-bold text-indigo-300 truncate">${escapeEditorHtml(getEditorDisplayName(ab))}</span>
                    ${abVersionBadge}
                    ${xInputHtml}
                    ${selectableHtml}
                </div>
                <div class="flex items-center gap-1.5 shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                    <button data-allow-readonly="true" onclick="window.copyAbilityJSON('${ab.abilityId}')" title="Copy JSON" class="text-slate-400 hover:text-amber-400 transition p-1 rounded bg-slate-900 border border-slate-700 text-[10px] flex items-center justify-center">📋</button>
                    <a href="${linkHref}" onclick="event.stopPropagation()" title="Open Ability in Studio" class="text-indigo-400 hover:text-indigo-200 transition p-1">
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor" class="w-3.5 h-3.5"><path stroke-linecap="round" stroke-linejoin="round" d="M13.19 8.688a4.5 4.5 0 011.242 7.244l-4.5 4.5a4.5 4.5 0 01-6.364-6.364l1.757-1.757m13.35-.622l1.757-1.757a4.5 4.5 0 00-6.364-6.364l-4.5 4.5a4.5 4.5 0 001.242 7.244" /></svg>
                    </a>
                    ${isReadOnly ? '' : `<button onclick="window.removeAbility(${index})" title="Remove" class="text-red-400 hover:text-red-300 font-black p-1 leading-none">&times;</button>`}
                </div>
            </div>
        `;
    }).join('');

    renderReferencedAbilities();
}

export function renderReferencedAbilities() {
    const container = document.getElementById('referenced-abilities-container');
    const listContainer = document.getElementById('referenced-abilities-list');
    if (!container || !listContainer) return;

    const abilityPool = getActiveAbilityLookupPool();
    const dependentAbilityIds = new Set();
    const queue = CardState.currentAbilities.map(a => a.id);
    const processed = new Set();

    while (queue.length > 0) {
        const currentId = queue.shift();
        if (processed.has(currentId)) continue;
        processed.add(currentId);

        const ab = abilityPool.find(a => a.abilityId === currentId);
        if (!ab) continue;

        const text = (ab.displayDescription || '') + ' ' + (ab.description || '');
        const mentionRegex = /@\[(.*?)\]/g;
        let match;
        while ((match = mentionRegex.exec(text)) !== null) {
            const matchedAbilityId = match[1];
            const found = abilityPool.find(a => a.abilityId === matchedAbilityId);
            if (found && !CardState.currentAbilities.some(ca => ca.id === found.abilityId)) {
                dependentAbilityIds.add(found.abilityId);
                queue.push(found.abilityId);
            }
        }

        if (ab.effects) {
            ab.effects.forEach(g => {
                if (g.payloads) {
                    g.payloads.forEach(p => {
                        if (p.type === 'UPDATE_ABILITY_LEVEL') {
                            if (p.abilityId && !CardState.currentAbilities.some(ca => ca.id === p.abilityId)) {
                                dependentAbilityIds.add(p.abilityId);
                                queue.push(p.abilityId);
                            }
                        } else if (p.type === 'GRANT_ABILITY' || p.type === 'REMOVE_ABILITY') {
                            if (p.grantedAbilityId && !CardState.currentAbilities.some(ca => ca.id === p.grantedAbilityId)) {
                                dependentAbilityIds.add(p.grantedAbilityId);
                                queue.push(p.grantedAbilityId);
                            }
                        }
                        if (p.nestedGroup && p.nestedGroup.payloads) {
                            p.nestedGroup.payloads.forEach(np => {
                                if (np.type === 'UPDATE_ABILITY_LEVEL') {
                                    if (np.abilityId && !CardState.currentAbilities.some(ca => ca.id === np.abilityId)) {
                                        dependentAbilityIds.add(np.abilityId);
                                        queue.push(np.abilityId);
                                    }
                                } else if (np.type === 'GRANT_ABILITY' || np.type === 'REMOVE_ABILITY') {
                                    if (np.grantedAbilityId && !CardState.currentAbilities.some(ca => ca.id === np.grantedAbilityId)) {
                                        dependentAbilityIds.add(np.grantedAbilityId);
                                        queue.push(np.grantedAbilityId);
                                    }
                                }
                            });
                        }
                    });
                }
            });
        }
    }

    if (dependentAbilityIds.size === 0) {
        container.classList.add('hidden');
        return;
    }

    container.classList.remove('hidden');
    listContainer.innerHTML = Array.from(dependentAbilityIds).map(abId => {
        const ab = abilityPool.find(a => a.abilityId === abId);
        if (!ab) return '';

        const linkHref = window.CreatorController ? `#${ab.abilityId}` : `abilities.html#${ab.abilityId}`;

        return `
            <div class="flex justify-between items-center bg-slate-900/60 border border-slate-700/50 py-1.5 px-2 rounded text-xs transition-colors group overflow-hidden">
                <div class="pointer-events-none flex items-center gap-1.5 flex-1 min-w-0 pr-2">
                    <span class="font-bold text-sky-300 truncate">${escapeEditorHtml(getEditorDisplayName(ab))}</span>
                    ${ab.version ? `<span class="text-[9px] text-sky-400/70 font-mono shrink-0">v${ab.version}</span>` : ''}
                </div>
                <div class="flex items-center gap-1.5 shrink-0 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity">
                    <button data-allow-readonly="true" onclick="window.copyAbilityJSON('${ab.abilityId}')" title="Copy JSON" class="text-slate-400 hover:text-amber-400 transition p-1 rounded bg-slate-900 border border-slate-700 text-[10px] flex items-center justify-center">📋</button>
                    <a href="${linkHref}" onclick="event.stopPropagation()" title="Open Ability in Studio" class="text-slate-500 hover:text-sky-300 transition p-1 group-hover:text-sky-400">
                        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2.5" stroke="currentColor" class="w-3.5 h-3.5"><path stroke-linecap="round" stroke-linejoin="round" d="M13.19 8.688a4.5 4.5 0 011.242 7.244l-4.5 4.5a4.5 4.5 0 01-6.364-6.364l1.757-1.757m13.35-.622l1.757-1.757a4.5 4.5 0 00-6.364-6.364l-4.5 4.5a4.5 4.5 0 001.242 7.244" /></svg>
                    </a>
                </div>
            </div>
        `;
    }).join('');
}

export function removeAbility(index) {
    if (CardState.isReadOnlyVersion) return;
    CardState.currentAbilities.splice(index, 1);
    renderAssignedAbilities();
    updatePreview();
}

export function toggleAbilitySelectable(index) {
    if (CardState.isReadOnlyVersion) return;
    CardState.currentAbilities[index].isSelectable = !CardState.currentAbilities[index].isSelectable;
    renderAssignedAbilities();
    updatePreview();
}

export function updateAbilityParamX(index, value) {
    if (CardState.isReadOnlyVersion) return;
    CardState.currentAbilities[index].paramX = parseInt(value);
    updatePreview();
}

export function copyAbilityJSON(abilityId) {
    const abilityPool = getActiveAbilityLookupPool();
    const ab = abilityPool.find(a => a.abilityId === abilityId);
    if (ab) {
        navigator.clipboard.writeText(JSON.stringify(ab, null, 2)).then(() => {
            showToast('Ability JSON Copied!', 'success');
        });
    }
}

export function handleDragStart(e, index) {
    if (CardState.isReadOnlyVersion) {
        e.preventDefault();
        return;
    }
    CardState.draggedAbilityIndex = index;
    e.dataTransfer.effectAllowed = 'move';
    setTimeout(() => e.target.classList.add('opacity-50'), 0);
}

export function handleDragOver(e) {
    if (CardState.isReadOnlyVersion) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
}

export function handleDrop(e, targetIndex) {
    if (CardState.isReadOnlyVersion) return;
    e.preventDefault();
    if (CardState.draggedAbilityIndex === null || CardState.draggedAbilityIndex === targetIndex) return;
    const draggedItem = CardState.currentAbilities.splice(CardState.draggedAbilityIndex, 1)[0];
    CardState.currentAbilities.splice(targetIndex, 0, draggedItem);
    renderAssignedAbilities();
    updatePreview();
}

export function handleDragEnd(e) {
    CardState.draggedAbilityIndex = null;
    e.target.classList.remove('opacity-50');
    renderAssignedAbilities();
}

export async function createNewAbilityForCard() {
    if (CardState.isReadOnlyVersion) {
        showToast('Switch to the latest card version before adding abilities.', 'warning');
        return;
    }
    const card = buildCardState();
    if (!card.name || card.name.trim() === 'Unnamed Card') {
        showToast('Please name the card before creating an ability.', 'error');
        return;
    }

    const btn = document.getElementById('create-new-ability-btn');
    btn.innerHTML = 'Saving...';
    btn.disabled = true;

    await saveCardToCatalog(card, { abilityRegistry: CardState.allAbilities });
    window.location.href = `abilities.html?returnToCard=${card.id}`;
}

// Bind to window
window.removeAbility = removeAbility;
window.toggleAbilitySelectable = toggleAbilitySelectable;
window.copyAbilityJSON = copyAbilityJSON;
window.handleDragStart = handleDragStart;
window.handleDragOver = handleDragOver;
window.handleDrop = handleDrop;
window.handleDragEnd = handleDragEnd;
window.createNewAbilityForCard = createNewAbilityForCard;
window.updateAbilityParamX = updateAbilityParamX;