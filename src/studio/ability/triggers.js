// filepath: src/studio/ability/triggers.js

import { StudioState } from './state.js';
import { ACTION_MANIFEST, ACTION_CATEGORIES, EVENT_MANIFEST, EVENT_CATEGORIES } from '../../engine/actions/action_index.js';
import { updateJSONPreview, syncAbilityReadOnlyDOM } from './catalog_sync.js';
import { getValidScopes, getValidActivationMethods } from '../../ability_validation.js';
import { generateQuickMatrixHTML } from './ability_renderer.js';
import { renderEffects, revalidatePayloadTypes } from './payloads.js';

const EVENT_DISPLAY_LABELS = {
    'COMBAT_ENDED': 'Combat Ended',
    'HIT': 'Hit'
};

function formatEventLabel(key) {
    if (EVENT_DISPLAY_LABELS[key]) return EVENT_DISPLAY_LABELS[key];
    return key.replace(/_/g, ' ');
}

export function populateBaseTriggers() {
    const baseTriggerSelect = document.getElementById('ab-base-trigger');
    if (!baseTriggerSelect) return;

    const basics = [
        { val: 'MANUAL', label: 'Manual Activation' },
        { val: 'ON_BE_PLAYED', label: 'When Played (Mandatory)' },
        { val: 'PLAY_OPTIONAL', label: 'When Played (Optional)' },
        { val: 'UNTRIGGERABLE', label: 'Passive / Untriggerable' },
        { val: 'GAME_STARTING', label: 'Game Starting' },
        { val: 'TURN_STARTING', label: 'Turn Starting' },
        { val: 'TURN_STARTED', label: 'Turn Started' },
        { val: 'TURN_ENDING', label: 'Turn Ending' },
        { val: 'TURN_ENDED', label: 'Turn Ended' },
        { val: 'OWN_TURN_STARTING', label: 'Own Turn Starting' },
        { val: 'OWN_TURN_STARTED', label: 'Own Turn Started' },
        { val: 'OWN_TURN_ENDING', label: 'Own Turn Ending' },
        { val: 'OWN_TURN_ENDED', label: 'Own Turn Ended' },
        { val: 'OPP_TURN_STARTING', label: 'Opponent Turn Starting' },
        { val: 'OPP_TURN_STARTED', label: 'Opponent Turn Started' },
        { val: 'OPP_TURN_ENDING', label: 'Opponent Turn Ending' },
        { val: 'OPP_TURN_ENDED', label: 'Opponent Turn Ended' },
        { val: 'ON_ACT', label: 'When Acting (Ability/Attack)' }
    ];

    let baseOptionsHtml = `<optgroup label="Basic Triggers">` + basics.map(t => `<option value="${t.val}">${t.label}</option>`).join('') + `</optgroup>`;

    Object.entries(ACTION_CATEGORIES).forEach(([categoryName, actions]) => {
        baseOptionsHtml += `<optgroup label="${categoryName} Events">` + actions.map(t => `<option value="${t}">${t.replace(/_/g, ' ')}</option>`).join('') + `</optgroup>`;
    });
    Object.entries(EVENT_CATEGORIES).forEach(([categoryName, events]) => {
        baseOptionsHtml += `<optgroup label="${categoryName} Events">` + events.map(t => `<option value="${t}">${formatEventLabel(t)}</option>`).join('') + `</optgroup>`;
    });

    baseTriggerSelect.innerHTML = baseOptionsHtml;
}

export function parseTriggerToComposite(triggerString) {
    if (!triggerString) return { base: 'MANUAL', phase: 'ON', role: 'ACTIVE' };
    const cleanStr = String(triggerString).toUpperCase();

    if (cleanStr.includes('COMBAT_ENDED')) {
        return { base: 'COMBAT_ENDED', phase: 'ON', role: 'ACTIVE' };
    }

    const basics = ['MANUAL', 'ON_BE_PLAYED', 'PLAY_OPTIONAL', 'UNTRIGGERABLE', 'GAME_STARTING', 'TURN_STARTING', 'TURN_STARTED', 'TURN_ENDING', 'TURN_ENDED', 'OWN_TURN_STARTING', 'OWN_TURN_STARTED', 'OWN_TURN_ENDING', 'OWN_TURN_ENDED', 'OPP_TURN_STARTING', 'OPP_TURN_STARTED', 'OPP_TURN_ENDING', 'OPP_TURN_ENDED', 'ON_ACT'];
    if (basics.includes(triggerString)) return { base: triggerString, phase: 'ON', role: 'ACTIVE' };

    for (const effect in ACTION_MANIFEST) {
        const passive = ACTION_MANIFEST[effect].passiveType;
        for (const phase of ['ON', 'WOULD', 'MODIFY']) {
            if (triggerString === `${phase}_${effect}`) return { base: effect, phase, role: 'ACTIVE' };
            if (passive && triggerString === `${phase}_${passive}`) return { base: effect, phase, role: 'PASSIVE' };
        }
        if (triggerString === effect) return { base: effect, phase: 'ON', role: 'ACTIVE' };
        if (passive && triggerString === passive) return { base: effect, phase: 'ON', role: 'PASSIVE' };
    }
    for (const event in EVENT_MANIFEST) {
        const passive = EVENT_MANIFEST[event].passiveType;
        for (const phase of EVENT_MANIFEST[event].phases || ['ON']) {
            if (triggerString === `${phase}_${event}`) return { base: event, phase, role: 'ACTIVE' };
            if (passive && triggerString === `${phase}_${passive}`) return { base: event, phase, role: 'PASSIVE' };
        }
        if (triggerString === event) return { base: event, phase: 'ON', role: 'ACTIVE' };
        if (passive && triggerString === passive) return { base: event, phase: 'ON', role: 'PASSIVE' };
    }
    return { base: 'MANUAL', phase: 'ON', role: 'ACTIVE' };
}

export function renderAdditionalTriggers() {
    const container = document.getElementById('additional-triggers-container');
    if (!container) return;

    if (StudioState.additionalTriggers.length === 0) {
        container.innerHTML = '';
        return;
    }

    const basics = [
        { val: 'MANUAL', label: 'Manual Activation' },
        { val: 'ON_BE_PLAYED', label: 'When Played (Mandatory)' },
        { val: 'PLAY_OPTIONAL', label: 'When Played (Optional)' },
        { val: 'UNTRIGGERABLE', label: 'Passive / Untriggerable' },
        { val: 'GAME_STARTING', label: 'Game Starting' },
        { val: 'TURN_STARTING', label: 'Turn Starting' },
        { val: 'TURN_STARTED', label: 'Turn Started' },
        { val: 'TURN_ENDING', label: 'Turn Ending' },
        { val: 'TURN_ENDED', label: 'Turn Ended' },
        { val: 'OWN_TURN_STARTING', label: 'Own Turn Starting' },
        { val: 'OWN_TURN_STARTED', label: 'Own Turn Started' },
        { val: 'OWN_TURN_ENDING', label: 'Own Turn Ending' },
        { val: 'OWN_TURN_ENDED', label: 'Own Turn Ended' },
        { val: 'OPP_TURN_STARTING', label: 'Opponent Turn Starting' },
        { val: 'OPP_TURN_STARTED', label: 'Opponent Turn Started' },
        { val: 'OPP_TURN_ENDING', label: 'Opponent Turn Ending' },
        { val: 'OPP_TURN_ENDED', label: 'Opponent Turn Ended' },
        { val: 'ON_ACT', label: 'When Acting (Ability/Attack)' }
    ];

    let baseOptionsHtml = `<optgroup label="Basic Triggers">` + basics.map(t => `<option value="${t.val}">${t.label}</option>`).join('') + `</optgroup>`;

    Object.entries(ACTION_CATEGORIES).forEach(([categoryName, actions]) => {
        baseOptionsHtml += `<optgroup label="${categoryName} Events">` + actions.map(t => `<option value="${t}">${t.replace(/_/g, ' ')}</option>`).join('') + `</optgroup>`;
    });
    Object.entries(EVENT_CATEGORIES).forEach(([categoryName, events]) => {
        baseOptionsHtml += `<optgroup label="${categoryName} Events">` + events.map(t => `<option value="${t}">${formatEventLabel(t)}</option>`).join('') + `</optgroup>`;
    });

    const isReadOnly = !!StudioState.isReadOnlyVersion;

    container.innerHTML = StudioState.additionalTriggers.map((trigStr, idx) => {
        const comp = parseTriggerToComposite(trigStr);
        const manifest = ACTION_MANIFEST[comp.base] || EVENT_MANIFEST[comp.base] || {};
        const isAction = !!manifest.validDurations;
        const isEvent = !!EVENT_MANIFEST[comp.base];
        const hasPhase = isAction || isEvent;
        const hasDual = hasPhase && manifest.passiveType;

        return `
        <div class="flex items-center gap-1.5 bg-slate-900/60 p-1.5 rounded border border-slate-700/80">
            <span class="text-[9px] text-slate-500 font-black uppercase tracking-widest px-1">OR</span>
            <select ${isReadOnly ? 'disabled' : ''} onchange="window.updateAdditionalTrigger(${idx}, 'base', this.value)" class="bg-slate-950 border border-slate-700 p-1 rounded text-amber-300 text-[10px] font-bold flex-1 w-full min-w-[80px]">
                ${baseOptionsHtml.replace(`value="${comp.base}"`, `value="${comp.base}" selected`)}
            </select>
            ${hasPhase ? `
            <select ${isReadOnly ? 'disabled' : ''} onchange="window.updateAdditionalTrigger(${idx}, 'phase', this.value)" class="bg-slate-950 border border-slate-700 p-1 rounded text-amber-300 text-[10px] font-bold w-20 shrink-0">
                <option value="ON" ${comp.phase === 'ON' ? 'selected' : ''}>React</option>
                <option value="WOULD" ${comp.phase === 'WOULD' ? 'selected' : ''}>Int</option>
                <option value="MODIFY" ${comp.phase === 'MODIFY' ? 'selected' : ''}>Mod</option>
            </select>
            ` : ''}
            ${hasDual ? `
            <select ${isReadOnly ? 'disabled' : ''} onchange="window.updateAdditionalTrigger(${idx}, 'role', this.value)" class="bg-slate-950 border border-slate-700 p-1 rounded text-amber-300 text-[10px] font-bold w-20 shrink-0">
                <option value="ACTIVE" ${comp.role === 'ACTIVE' ? 'selected' : ''}>Subj</option>
                <option value="PASSIVE" ${comp.role === 'PASSIVE' ? 'selected' : ''}>Obj</option>
            </select>
            ` : ''}
            ${isReadOnly ? '' : `<button type="button" onclick="window.removeAdditionalTrigger(${idx})" class="text-red-400 hover:text-red-300 font-black px-1.5">&times;</button>`}
        </div>
        `;
    }).join('');
}

export function addAdditionalTrigger() {
    if (StudioState.isReadOnlyVersion) return;
    StudioState.additionalTriggers.push('TURN_STARTING');
    renderAdditionalTriggers();
    updateJSONPreview();
}

export function removeAdditionalTrigger(idx) {
    if (StudioState.isReadOnlyVersion) return;
    StudioState.additionalTriggers.splice(idx, 1);
    renderAdditionalTriggers();
    updateJSONPreview();
}

export function updateAdditionalTrigger(idx, field, value) {
    if (StudioState.isReadOnlyVersion) return;
    const comp = parseTriggerToComposite(StudioState.additionalTriggers[idx]);
    comp[field] = value;

    const manifest = ACTION_MANIFEST[comp.base] || EVENT_MANIFEST[comp.base] || {};
    const isAction = !!manifest.validDurations;
    const isEvent = !!EVENT_MANIFEST[comp.base];
    const hasPhase = isAction || isEvent;
    const hasDual = hasPhase && manifest.passiveType;

    if (field === 'base') {
        comp.phase = 'ON';
        comp.role = 'ACTIVE';
    }

    let finalStr = comp.base;
    if (hasPhase) {
        let verb = comp.base;
        if (comp.role === 'PASSIVE' && hasDual) verb = manifest.passiveType;
        finalStr = `${comp.phase}_${verb}`;
    }

    StudioState.additionalTriggers[idx] = finalStr;
    renderAdditionalTriggers();
    updateJSONPreview();
}

export function updateTriggerComposite() {
    const baseEl = document.getElementById('ab-base-trigger');
    const base = baseEl ? baseEl.value : 'MANUAL';
    const phaseSelect = document.getElementById('ab-trigger-phase');
    const roleSelect = document.getElementById('ab-trigger-role');
    const hiddenTrigger = document.getElementById('ab-trigger');
    const preview = document.getElementById('ab-trigger-preview');

    const manifest = ACTION_MANIFEST[base] || EVENT_MANIFEST[base];
    const isAction = !!ACTION_MANIFEST[base];
    const isEvent = !!EVENT_MANIFEST[base];
    const hasPhase = isAction || isEvent;
    const hasDual = hasPhase && manifest?.passiveType;

    if (hasPhase) {
        if (phaseSelect) phaseSelect.classList.remove('hidden');
        if (hasDual) {
            if (roleSelect) roleSelect.classList.remove('hidden');
        } else {
            if (roleSelect) {
                roleSelect.classList.add('hidden');
                roleSelect.value = 'ACTIVE';
            }
        }

        let verb = base;
        if (roleSelect && roleSelect.value === 'PASSIVE' && hasDual) {
            verb = manifest.passiveType;
        }

        const phaseVal = phaseSelect ? phaseSelect.value : 'ON';
        if (hiddenTrigger) hiddenTrigger.value = `${phaseVal}_${verb}`;
    } else {
        if (phaseSelect) phaseSelect.classList.add('hidden');
        if (roleSelect) roleSelect.classList.add('hidden');
        if (hiddenTrigger) hiddenTrigger.value = base;
    }

    if (preview && hiddenTrigger) {
        preview.innerText = `Final Event: ${hiddenTrigger.value}`;
    }

    updateTargetingUI();
    revalidatePayloadTypes();
    renderEffects();
}

export function updateTargetingUI() {
    const triggerEl = document.getElementById('ab-trigger');
    const baseTriggerEl = document.getElementById('ab-base-trigger');
    const triggerValue = triggerEl ? triggerEl.value.toUpperCase() : 'MANUAL';
    const baseTrigger = baseTriggerEl ? baseTriggerEl.value.toUpperCase() : 'MANUAL';
    const actMethodSelect = document.getElementById('ab-act-method');
    const triggerLimitSelect = document.getElementById('ab-trigger-limit');
    const scopeSelect = document.getElementById('ab-trigger-scope');

    const validScopes = getValidScopes(baseTrigger);
    if (!validScopes.includes('HOST')) validScopes.push('HOST');

    const scopeLabels = {
        'PERSONAL': 'Personal (Self only)',
        'GLOBAL': 'Global (Board-wide)',
        'HOST': 'Host (Attached Unit)'
    };

    const scopeContainer = document.getElementById('trigger-scope-container');

    if (scopeContainer && scopeSelect) {
        if (validScopes.length > 1) {
            scopeContainer.classList.remove('hidden');
            scopeSelect.innerHTML = validScopes.map(s => `<option value="${s}" ${scopeSelect.value === s ? 'selected' : ''}>${scopeLabels[s] || s}</option>`).join('');
        } else {
            scopeContainer.classList.add('hidden');
            scopeSelect.innerHTML = `<option value="${validScopes[0]}" selected>${scopeLabels[validScopes[0]] || validScopes[0]}</option>`;
        }
    }

    const scope = scopeSelect ? scopeSelect.value : 'PERSONAL';

    if (!StudioState.isReadOnlyVersion && triggerValue !== StudioState.lastTriggerValue) {
        if (baseTrigger === 'ON_BE_PLAYED' || baseTrigger === 'PLAY' || baseTrigger === 'PLAY_OPTIONAL') {
            StudioState.activationQuickTargeting.ignoreBattlelines = true;
        } else if (baseTrigger === 'MANUAL') {
            StudioState.activationQuickTargeting.ignoreBattlelines = false;
        }
        StudioState.lastTriggerValue = triggerValue;
    }

    if (triggerLimitSelect) {
        if (baseTrigger === 'UNTRIGGERABLE' || StudioState.isReadOnlyVersion) {
            triggerLimitSelect.disabled = true;
            triggerLimitSelect.title = baseTrigger === 'UNTRIGGERABLE' ? "Not applicable for UNTRIGGERABLE abilities" : "";
        } else {
            triggerLimitSelect.disabled = false;
            triggerLimitSelect.title = "";
        }
    }

    const validActMethods = getValidActivationMethods(baseTrigger, scope);
    if (actMethodSelect) {
        if (!StudioState.isReadOnlyVersion && !validActMethods.includes(actMethodSelect.value)) {
            actMethodSelect.value = validActMethods[0];
        }

        actMethodSelect.innerHTML = validActMethods.map(m => {
            const label = m === 'NONE' ? 'None (Self, Global, or Auto-Trigger)' : 'Player Choice (Click 1 Target)';
            return `<option value="${m}" ${actMethodSelect.value === m ? 'selected' : ''}>${label}</option>`;
        }).join('');
    }

    const matrixContainer = document.getElementById('act-quick-matrix-container');
    const advancedToggleContainer = document.getElementById('act-advanced-toggle-container');
    const advancedTreeWrapper = document.getElementById('act-logic-tree-wrapper');
    const advancedIcon = document.getElementById('act-advanced-icon');

    const section3Header = document.getElementById('section3-header');
    const actMethodContainer = document.getElementById('act-method-container');

    if (scope === 'GLOBAL') {
        if (actMethodContainer) actMethodContainer.classList.add('hidden');
        if (matrixContainer) {
            matrixContainer.classList.remove('hidden');
            matrixContainer.innerHTML = generateQuickMatrixHTML('activation', StudioState.activationQuickTargeting);
        }
        if (advancedToggleContainer) advancedToggleContainer.classList.remove('hidden');
        if (section3Header) section3Header.innerText = "3. Global Event Filter (Who triggered this?)";

        if (StudioState.showAdvancedActivation) {
            if (advancedTreeWrapper) advancedTreeWrapper.classList.remove('hidden');
            if (advancedIcon) advancedIcon.style.transform = 'rotate(90deg)';
        } else {
            if (advancedTreeWrapper) advancedTreeWrapper.classList.add('hidden');
            if (advancedIcon) advancedIcon.style.transform = 'rotate(0deg)';
        }
    } else {
        if (actMethodContainer) actMethodContainer.classList.remove('hidden');

        if (actMethodSelect && actMethodSelect.value === 'PLAYER_CHOICE') {
            if (section3Header) section3Header.innerText = "3. Player Activation Targets (Input)";
            if (matrixContainer) {
                matrixContainer.classList.remove('hidden');
                matrixContainer.innerHTML = generateQuickMatrixHTML('activation', StudioState.activationQuickTargeting, null, true);
            }
            if (advancedToggleContainer) advancedToggleContainer.classList.remove('hidden');

            if (StudioState.showAdvancedActivation) {
                if (advancedTreeWrapper) advancedTreeWrapper.classList.remove('hidden');
                if (advancedIcon) advancedIcon.style.transform = 'rotate(90deg)';
            } else {
                if (advancedTreeWrapper) advancedTreeWrapper.classList.add('hidden');
                if (advancedIcon) advancedIcon.style.transform = 'rotate(0deg)';
            }
        } else {
            if (section3Header) section3Header.innerText = "3. Event Conditions (Optional)";
            if (matrixContainer) matrixContainer.classList.add('hidden');
            if (advancedToggleContainer) advancedToggleContainer.classList.remove('hidden');

            if (StudioState.showAdvancedActivation) {
                if (advancedTreeWrapper) advancedTreeWrapper.classList.remove('hidden');
                if (advancedIcon) advancedIcon.style.transform = 'rotate(90deg)';
            } else {
                if (advancedTreeWrapper) advancedTreeWrapper.classList.add('hidden');
                if (advancedIcon) advancedIcon.style.transform = 'rotate(0deg)';
            }
        }
    }

    if (StudioState.isReadOnlyVersion) {
        syncAbilityReadOnlyDOM();
    }

    updateJSONPreview();
}

// Bind to window for HTML inline access
window.parseTriggerToComposite = parseTriggerToComposite;
window.renderAdditionalTriggers = renderAdditionalTriggers;
window.addAdditionalTrigger = addAdditionalTrigger;
window.removeAdditionalTrigger = removeAdditionalTrigger;
window.updateAdditionalTrigger = updateAdditionalTrigger;
window.updateTriggerComposite = updateTriggerComposite;
window.updateTargetingUI = updateTargetingUI;