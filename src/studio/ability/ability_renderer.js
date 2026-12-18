import { CONTEXT_TYPES, ATTRIBUTE_MANIFEST } from '../../engine/attributes.js';
import { CARD_TYPES, CARD_TYPE_LABELS } from '../../engine/card_types.js';
import { escapeEditorHtml, getEditorDisplayName } from '../editor_names.js';
import { getAbilityOptionValue } from '../card/ability_options.js';

export const OPERATORS = {
    '==': 'Is (==)',
    '!=': 'Is Not (!=)',
    '>': 'Greater Than (>)',
    '<': 'Less Than (<)',
    '>=': 'X or more (>=)',
    '<=': 'X or less (<=)'
};

export function generateQuickMatrixHTML(context, targetState, index = null, showIncludeSelf = false) {
    const activeBg = context === 'activation' ? 'bg-indigo-600 border-indigo-500' : 'bg-fuchsia-600 border-fuchsia-500';
    const hoverBg = context === 'activation' ? 'hover:bg-indigo-900/50' : 'hover:bg-fuchsia-900/50';

    const buildMultiPills = (field, options, currentArray) => {
        const arr = currentArray || [];
        return options.map(opt => {
            const isActive = arr.includes(opt.value);
            const baseClass = "px-3 py-1.5 text-[10px] font-bold rounded-md cursor-pointer transition-all border whitespace-nowrap disabled:opacity-60 disabled:cursor-not-allowed";
            const activeClass = isActive
                ? `${activeBg} text-white shadow-md`
                : `bg-slate-800 border-slate-700 text-slate-400 ${hoverBg}`;

            const clickHandler = context === 'activation'
                ? `window.toggleQuickMatrixArray('activation', null, '${field}', '${opt.value}')`
                : `window.toggleQuickMatrixArray('effect', ${index}, '${field}', '${opt.value}')`;

            return `<button type="button" onclick="${clickHandler}" class="${baseClass} ${activeClass}">${opt.label}</button>`;
        }).join('');
    };

    const zoneOptions = [
        { label: 'Field', value: 'FIELD' }, { label: 'Equator', value: 'EQUATOR' }, { label: 'Hand', value: 'HAND' },
        { label: 'Deck', value: 'DECK' }, { label: 'Discard', value: 'DISCARD' },
        { label: 'Banish', value: 'BANISH' }, { label: 'Orig. Deck', value: 'ORIGINAL_DECK' }
    ];
    const alignmentOptions = [{ label: 'Friendly', value: 'FRIENDLY' }, { label: 'Enemy', value: 'ENEMY' }];
    const entityOptions = Object.values(CARD_TYPES).map(type => ({
        label: CARD_TYPE_LABELS[type] || type.charAt(0).toUpperCase() + type.slice(1),
        value: type.toUpperCase()
    }));
    entityOptions.push({ label: 'Buff', value: 'BUFF' }, { label: 'Debuff', value: 'DEBUFF' });

    const toggleBoolHandler = context === 'activation'
        ? `window.toggleQuickMatrixBoolean('activation', null, 'ignoreBattlelines')`
        : `window.toggleQuickMatrixBoolean('effect', ${index}, 'ignoreBattlelines')`;
    const toggleIncludeSelfHandler = `window.toggleQuickMatrixBoolean('activation', null, 'includeSelf')`;

    const isIgnoreLines = targetState.ignoreBattlelines;
    const isIncludeSelf = targetState.includeSelf === true;
    const boolActiveClass = isIgnoreLines ? `${activeBg} text-white shadow-md` : `bg-slate-800 border-slate-700 text-slate-400 ${hoverBg}`;

    return `
        <div class="flex flex-col gap-4 bg-slate-900/70 p-3 rounded-lg border border-slate-700/50 shadow-inner">
            <div class="w-full">
                <label class="text-[9px] font-bold text-slate-500 uppercase tracking-widest block mb-2">Zone Scope (Multi)</label>
                <div class="flex flex-wrap gap-1.5">${buildMultiPills('zones', zoneOptions, targetState.zones)}</div>
            </div>
            <div class="flex flex-col md:flex-row flex-wrap gap-4">
                <div class="flex-1 min-w-[150px]">
                    <label class="text-[9px] font-bold text-slate-500 uppercase tracking-widest block mb-2">Target Alignment (Multi)</label>
                    <div class="flex flex-wrap gap-1.5">${buildMultiPills('alignment', alignmentOptions, targetState.alignment)}</div>
                </div>
                <div class="flex-1 min-w-[200px]">
                    <label class="text-[9px] font-bold text-slate-500 uppercase tracking-widest block mb-2">Entity Type (Multi)</label>
                    <div class="flex flex-wrap gap-1.5">${buildMultiPills('entityType', entityOptions, targetState.entityType)}</div>
                </div>
                <div class="w-full md:w-auto flex flex-col justify-end">
                    <label class="text-[9px] font-bold text-slate-500 uppercase tracking-widest block mb-2">Restrictions</label>
                    <button type="button" onclick="${toggleBoolHandler}" class="px-3 py-1.5 text-[10px] font-bold rounded-md cursor-pointer transition-all border whitespace-nowrap flex items-center gap-2 disabled:opacity-60 disabled:cursor-not-allowed ${boolActiveClass}">
                        <div class="w-3 h-3 rounded-sm border ${isIgnoreLines ? 'border-white bg-white/20' : 'border-slate-500'} flex items-center justify-center transition-colors">
                            ${isIgnoreLines ? '✓' : ''}
                        </div>
                        Ignore Battlelines
                    </button>
                    ${showIncludeSelf ? `
                    <label class="flex items-center gap-2 mt-2 text-[10px] font-bold text-slate-300 cursor-pointer" title="Adds this ability's source as an additional target, even when it falls outside the selected zones, alignment, or entity types.">
                        <input type="checkbox" ${isIncludeSelf ? 'checked' : ''} onchange="${toggleIncludeSelfHandler}" class="accent-indigo-500 w-3.5 h-3.5" />
                        Include self
                    </label>` : ''}
                </div>
            </div>
        </div>
    `;
}

export function generateConditionHTML(treeType, cond, path, parentBorderClass) {
    const pathStr = JSON.stringify(path);
    const contextVal = cond.context || 'EVAL_TARGET';
    const currentDomain = contextVal === 'EVENT' ? 'EVENT' : 'ENTITY';

    const ctxOptions = Object.entries(CONTEXT_TYPES).map(([val, label]) => `<option value="${val}" ${contextVal === val ? 'selected' : ''}>${label}</option>`).join('');

    const attrOptions = Object.entries(ATTRIBUTE_MANIFEST)
        .filter(([, def]) => def.evaluable && def.domain === currentDomain)
        .map(([key, def]) => `<option value="${key}" ${cond.attribute === key ? 'selected' : ''}>${def.label}</option>`)
        .join('');

    const typeDef = ATTRIBUTE_MANIFEST[cond.attribute] || Object.values(ATTRIBUTE_MANIFEST).find(t => t.evaluable && t.domain === currentDomain);
    const opOptions = Object.entries(OPERATORS).map(([val, label]) => `<option value="${val}" ${cond.operator === val ? 'selected' : ''}>${label}</option>`).join('');

    let valueInputHTML = '';
    let customScriptExtra = '';

    if (cond.attribute === 'customScript') {
        valueInputHTML = `<input type="text" value="${escapeEditorHtml(cond.value || '')}" placeholder="return target.strength < source.strength;" onchange="window.updateNodeField('${treeType}', '${pathStr}', 'value', this.value)" class="bg-slate-900 border border-slate-700 p-1 rounded text-amber-300 font-mono flex-1 min-w-[80px]" />`;
        customScriptExtra = `
        <div class="w-full flex flex-col gap-1 mt-1 pl-1">
            <div class="flex justify-between text-[9px] text-slate-400 font-bold px-1">
                <span>Vars: (target, source, state, eventPayload, engine)</span>
                <a href="../docs.html" target="_blank" class="text-sky-400 hover:text-sky-300 hover:underline">📚 API Docs</a>
            </div>
            <label class="flex items-center gap-2 cursor-pointer text-[10px] text-amber-300" title="Uncheck when this condition depends on randomness or hidden information.">
                <input type="checkbox" ${cond.undoSafe !== false ? 'checked' : ''} onchange="window.updateNodeField('${treeType}', '${pathStr}', 'undoSafe', this.checked)" class="accent-amber-500 w-3 h-3" />
                <span class="font-bold uppercase tracking-wider">Undo Safe</span>
            </label>
            <input type="text" value="${escapeEditorHtml(cond.description || '')}" placeholder="Language desc (e.g. whose strength is less than this card)" onchange="window.updateNodeField('${treeType}', '${pathStr}', 'description', this.value)" class="bg-slate-900 border border-slate-700 p-1 rounded text-white flex-1 w-full" />
        </div>`;
    } else if (typeDef.type === 'select') {
        const activeVal = cond.value !== undefined ? cond.value : (typeDef.options[0] || '');
        const optionsToRender = [...typeDef.options];
        if (activeVal && !optionsToRender.includes(activeVal)) {
            optionsToRender.push(activeVal);
        }
        valueInputHTML = `<select onchange="window.updateNodeField('${treeType}', '${pathStr}', 'value', this.value)" class="bg-slate-900 border border-slate-700 p-1 rounded text-white flex-1 min-w-[80px]">
            ${optionsToRender.map(opt => `<option value="${opt}" ${activeVal === opt ? 'selected' : ''}>${opt}</option>`).join('')}
        </select>`;
    } else if (typeDef.type === 'text') {
        if (typeDef.options && typeDef.options.length > 0) {
            const listId = `datalist-${treeType}-${pathStr.replace(/[^a-zA-Z0-9]/g, '')}`;
            valueInputHTML = `<input type="text" list="${listId}" value="${escapeEditorHtml(cond.value || '')}" placeholder="Value..." onchange="window.updateNodeField('${treeType}', '${pathStr}', 'value', this.value)" class="bg-slate-900 border border-slate-700 p-1 rounded text-white flex-1 min-w-[80px]" />
            <datalist id="${listId}">${typeDef.options.map(opt => `<option value="${opt}"></option>`).join('')}</datalist>`;
        } else {
            valueInputHTML = `<input type="text" value="${escapeEditorHtml(cond.value || '')}" placeholder="Value..." onchange="window.updateNodeField('${treeType}', '${pathStr}', 'value', this.value)" class="bg-slate-900 border border-slate-700 p-1 rounded text-white flex-1 min-w-[80px]" />`;
        }
    } else {
        const xChecked = cond.valueIsX === true;
        valueInputHTML = `
            <input type="number" value="${cond.value ?? ''}" ${xChecked ? 'disabled' : ''} onchange="window.updateNodeField('${treeType}', '${pathStr}', 'value', this.value)" class="bg-slate-900 border border-slate-700 p-1 rounded text-white flex-1 min-w-[80px] ${xChecked ? 'opacity-50' : ''}" />
            <label class="flex items-center gap-1 cursor-pointer whitespace-nowrap text-[9px] font-bold text-amber-400">
                <input type="checkbox" ${xChecked ? 'checked' : ''} onchange="window.updateNodeField('${treeType}', '${pathStr}', 'valueIsX', this.checked)" class="accent-amber-500 w-3 h-3" />
                Var X
            </label>`;
    }

    return `
    <div class="flex flex-wrap items-center gap-1.5 bg-slate-900/90 p-1.5 rounded border border-slate-700 ml-4 logic-group-border ${parentBorderClass} hover:border-slate-500 transition-colors">
        <select onchange="window.updateNodeField('${treeType}', '${pathStr}', 'context', this.value)" class="bg-slate-950 border border-slate-700 p-1 rounded text-emerald-300 font-bold flex-1 min-w-[150px]">${ctxOptions}</select>
        <select onchange="window.updateNodeField('${treeType}', '${pathStr}', 'attribute', this.value)" class="bg-slate-950 border border-slate-700 p-1 rounded text-cyan-300 font-bold flex-1 min-w-[120px]">${attrOptions}</select>
        <select onchange="window.updateNodeField('${treeType}', '${pathStr}', 'operator', this.value)" class="bg-slate-950 border border-slate-700 p-1 rounded text-pink-300 font-bold w-20 shrink-0">${opOptions}</select>
        ${valueInputHTML}
        <button type="button" onclick='window.removeNode("${treeType}", "${pathStr}")' class="text-slate-500 hover:text-red-400 font-bold px-2 disabled:opacity-30">&times;</button>
        ${customScriptExtra}
    </div>
    `;
}

export function generateGroupHTML(treeType, group, path) {
    const pathStr = JSON.stringify(path);
    const isRoot = path.length === 0;
    const isAnd = group.logicalOperator === 'AND';
    const borderClass = isAnd ? 'border-and' : 'border-or';
    const isActivation = treeType === 'activation';
    const bgClass = isActivation
        ? (isAnd ? 'bg-indigo-950/40' : 'bg-amber-950/40')
        : (isAnd ? 'bg-fuchsia-950/40' : 'bg-amber-950/40');
    const textClass = isActivation
        ? (isAnd ? 'text-indigo-400' : 'text-amber-400')
        : (isAnd ? 'text-fuchsia-400' : 'text-amber-400');

    let childrenHTML = '';
    if (group.children && group.children.length > 0) {
        childrenHTML = group.children.map((child, index) => {
            const childPath = [...path, index];
            if (child.type === 'group') return generateGroupHTML(treeType, child, childPath);
            else return generateConditionHTML(treeType, child, childPath, borderClass);
        }).join('');
    } else {
        childrenHTML = `<div class="text-[10px] text-slate-500 italic p-2 ml-4">Empty Group. (Always evaluates to true)</div>`;
    }

    return `
    <div class="flex flex-col gap-2 rounded-lg border border-slate-700/50 p-2 ${bgClass} ${isRoot ? '' : 'ml-4 logic-group-border ' + borderClass}">
        <div class="flex justify-between items-center bg-slate-900/60 p-1.5 rounded border border-slate-800">
        <div class="flex items-center gap-2">
            <span class="text-[10px] font-black uppercase tracking-widest ${textClass}">${isRoot ? 'ROOT MATCH' : 'SUB-GROUP'}</span>
            <select onchange="window.updateNodeField('${treeType}', '${pathStr}', 'logicalOperator', this.value)" class="bg-slate-950 border border-slate-700 px-1 py-0.5 rounded text-xs font-bold ${textClass}">
            <option value="AND" ${group.logicalOperator === 'AND' ? 'selected' : ''}>Match ALL (AND)</option>
            <option value="OR" ${group.logicalOperator === 'OR' ? 'selected' : ''}>Match ANY (OR)</option>
            </select>
        </div>
        <div class="flex items-center gap-1">
            <button type="button" onclick='window.addConditionToGroup("${treeType}", "${pathStr}")' class="bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-600 text-[10px] font-bold px-1.5 py-0.5 rounded transition disabled:opacity-40">+ Condition</button>
            <button type="button" onclick='window.addGroupToGroup("${treeType}", "${pathStr}")' class="bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-600 text-[10px] font-bold px-1.5 py-0.5 rounded transition disabled:opacity-40">+ Group</button>
            ${!isRoot ? `<button type="button" onclick='window.removeNode("${treeType}", "${pathStr}")' class="text-slate-500 hover:text-red-400 font-black px-1.5 ml-1 transition disabled:opacity-30">&times;</button>` : ''}
        </div>
        </div>
        <div class="flex flex-col gap-1.5">${childrenHTML}</div>
    </div>
    `;
}

export function generateEffectsHTML(ctx) {
    const {
        effectGroups, baseTrigger, scope, actMethod, activationQuickTargeting,
        getValidActionsForZones, calculateEffectiveZones, EFFECT_TYPES, getValidEffectTypes, ACTION_MANIFEST, ACTION_CATEGORIES,
        allAbilities, allCards, customTribesList, getValidTargetMethods,
        requiresX, isReadOnly = false
    } = ctx;

    // Unified payload renderer to handle BOTH root actions and nested actions
    function renderPayload(payload, gIdx, pIdx, nestedPath = [], group = null) {
        const isNested = nestedPath.length > 0;
        const isElseNested = isNested && nestedPath[0] === 'else';
        const nestedPathJson = `[${nestedPath.map(item =>
            typeof item === 'string'
                ? `'${item.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
                : String(item)
        ).join(',')}]`;
        const manifest = ACTION_MANIFEST[payload.type] || { canInvert: true, canBeCost: true, validDurations: ['INSTANT'] };

        const upd = (field, valStr) =>
            `window.updatePayloadAtPath(${gIdx}, ${pIdx}, ${nestedPathJson}, '${field}', ${valStr})`;

        const updAbil = (valStr) => isNested
            ? `window.updateGrantedAbilityAtPath(${gIdx}, ${pIdx}, ${nestedPathJson}, ${valStr})`
            : `window.updateGrantedAbility(${gIdx}, ${pIdx}, ${valStr})`;
        const updAbility = (valStr) =>
            `window.updateAbilitySelectionAtPath(${gIdx}, ${pIdx}, ${nestedPathJson}, ${valStr})`;

        const updCard = (valStr) => isNested
            ? `window.updateSummonCardAtPath(${gIdx}, ${pIdx}, ${nestedPathJson}, ${valStr})`
            : `window.updateSummonCard(${gIdx}, ${pIdx}, ${valStr})`;

        let validEffectTypes = EFFECT_TYPES;
        if (!isNested) {
            let baseZones = group.quickTargeting?.zones || ['FIELD'];
            if (group.targetMethod === 'SAME_AS_ACTIVATION') baseZones = activationQuickTargeting?.zones || ['FIELD'];

            const effectiveZones = calculateEffectiveZones(baseZones, group.payloads, pIdx);

            const baseValidEffectTypes = typeof getValidActionsForZones !== 'undefined'
                ? (group.targetMethod === 'SELF' ? EFFECT_TYPES : getValidActionsForZones(effectiveZones))
                : EFFECT_TYPES;

            validEffectTypes = getValidEffectTypes(baseTrigger, baseValidEffectTypes);

            if (!isReadOnly && !validEffectTypes.includes(payload.type)) {
                payload.type = validEffectTypes.includes('DEAL_DAMAGE') ? 'DEAL_DAMAGE' : (validEffectTypes.length > 0 ? validEffectTypes[0] : 'CUSTOM_SCRIPT');
            }
        }

        const typeOptions = Object.entries(ACTION_CATEGORIES).map(([cat, actions]) => {
            const validActions = actions.filter(a => (isNested || isReadOnly) ? true : validEffectTypes.includes(a));
            if (validActions.length === 0) return '';
            return `<optgroup label="${cat}">${validActions.map(t => `<option value="${t}" ${payload.type === t ? 'selected' : ''}>${t.replace(/_/g, ' ')}</option>`).join('')}</optgroup>`;
        }).join('');

        let fieldsHtml = '';

        if (manifest.requiresAmount) {
            const amtValue = payload.amount !== undefined ? payload.amount : 1;
            const xChecked = payload.amountIsX ? 'checked' : '';
            const inputDisabled = payload.amountIsX ? 'disabled opacity-50' : '';

            if (payload.type === 'SET_STAT' && payload.stat === 'line') {
                fieldsHtml += `<div class="flex-1 min-w-[100px] pb-0.5"><label class="block text-[9px] font-bold text-slate-400 mb-0.5 uppercase tracking-wider">Line</label><select onchange="${upd('amount', 'this.value')}" class="bg-slate-950 border border-slate-700 p-1.5 rounded text-white font-black w-full text-[10px]">
                  <option value="front" ${payload.amount === 'front' ? 'selected' : ''}>Front</option>
                  <option value="mid" ${payload.amount === 'mid' ? 'selected' : ''}>Mid</option>
                  <option value="back" ${payload.amount === 'back' ? 'selected' : ''}>Back</option>
                  <option value="sheltered" ${payload.amount === 'sheltered' ? 'selected' : ''}>Sheltered</option>
                  <option value="sideline" ${payload.amount === 'sideline' ? 'selected' : ''}>Sideline</option>
                  <option value="taunt" ${payload.amount === 'taunt' ? 'selected' : ''}>Taunt</option>
                  <option value="bodyguard" ${payload.amount === 'bodyguard' ? 'selected' : ''}>Bodyguard</option>
              </select></div>`;
            } else {
                fieldsHtml += `<div class="flex-1 min-w-[120px] pb-0.5 flex flex-col"><label class="flex justify-between items-center text-[9px] font-bold text-slate-400 mb-0.5 uppercase tracking-wider"><span>Magnitude</span><label class="flex items-center gap-1 cursor-pointer text-amber-400 hover:text-amber-300 ml-1"><input type="checkbox" onchange="${upd('amountIsX', 'this.checked')}" ${xChecked} class="w-2.5 h-2.5 accent-amber-500">Var X</label></label><input type="number" value="${amtValue}" onchange="${upd('amount', 'parseInt(this.value)')}" class="bg-slate-950 border border-slate-700 p-1.5 rounded text-white font-black w-full text-[10px] ${inputDisabled}" /></div>`;
            }
        }

        if (payload.type === 'UPDATE_ABILITY_LEVEL') {
            fieldsHtml += `<label class="flex items-center gap-1.5 cursor-pointer whitespace-nowrap text-[9px] font-black text-cyan-400 uppercase tracking-wider"><input type="checkbox" ${payload.modify ? 'checked' : ''} onchange="${upd('modify', 'this.checked')}" class="accent-cyan-500 w-3 h-3" />Add to current X</label>`;
        }

        if (manifest.requiresStat) {
            const validStats = Object.entries(ATTRIBUTE_MANIFEST).filter(([, def]) => {
                if (payload.type === 'SET_STAT') return def.settable;
                if (payload.type === 'MODIFY_STAT') return def.modifiable;
                return false;
            });
            const statOptions = validStats.map(([key, def]) => `<option value="${key}" ${payload.stat === key ? 'selected' : ''}>${def.label}</option>`).join('');

            fieldsHtml += `<div class="flex-1 min-w-[120px] pb-0.5"><label class="block text-[9px] font-bold text-amber-400 mb-0.5 uppercase tracking-wider">Target Stat</label><select onchange="${upd('stat', 'this.value')}" class="bg-slate-950 border border-slate-700 p-1.5 rounded text-amber-300 font-bold w-full text-[10px]">${statOptions}</select></div>`;
        }

        if (manifest.requiresResource) {
            let resourceOptions = `
                <option value="Carnie" ${(payload.resource === 'Carnie' || payload.resource === 'maxCarnie') ? 'selected' : ''}>Carnie</option>
            `;
            if (customTribesList) {
                customTribesList.forEach(t => {
                    if (t.name !== 'Carnie' && t.name !== 'Generic') {
                        resourceOptions += `<option value="${t.id}" ${payload.resource === t.id ? 'selected' : ''}>${t.name}</option>`;
                    }
                });
            }
            fieldsHtml += `<div class="flex-1 min-w-[120px] pb-0.5"><label class="block text-[9px] font-bold text-amber-400 mb-0.5 uppercase tracking-wider">Resource Type</label><select onchange="${upd('resource', 'this.value')}" class="bg-slate-950 border border-slate-700 p-1.5 rounded text-amber-300 font-bold w-full text-[10px]">${resourceOptions}</select></div>`;

            if (payload.type === 'MODIFY_RESOURCE') {
                const poolValue = payload.targetPool || (payload.resource === 'maxCarnie' ? 'MAX' : 'CURRENT');
                fieldsHtml += `<div class="flex-1 min-w-[100px] pb-0.5"><label class="block text-[9px] font-bold text-amber-400 mb-0.5 uppercase tracking-wider">Target Pool</label>
                <select onchange="${upd('targetPool', 'this.value')}" class="bg-slate-950 border border-slate-700 p-1.5 rounded text-amber-300 font-bold w-full text-[10px]">
                    <option value="CURRENT" ${poolValue === 'CURRENT' ? 'selected' : ''}>Current</option>
                    <option value="MAX" ${poolValue === 'MAX' ? 'selected' : ''}>Max</option>
                </select></div>`;

                if (poolValue === 'CURRENT') {
                    const respectMaxChecked = payload.respectMax ? 'checked' : '';
                    fieldsHtml += `<div class="flex-1 min-w-[110px] pb-0.5 flex flex-col justify-end"><label class="flex items-center gap-1.5 cursor-pointer hover:text-white transition whitespace-nowrap bg-slate-900/50 px-2 rounded border border-transparent hover:border-slate-700 h-[27px]" title="Prevent the current amount from exceeding the max">
                        <input type="checkbox" ${respectMaxChecked} onchange="${upd('respectMax', 'this.checked')}" class="accent-amber-500 w-3 h-3" />
                        <span class="text-[9px] font-black text-amber-400 uppercase tracking-wider">Respect Max</span>
                    </label></div>`;
                }
            }
        }

        if (manifest.requiresGrantedAbility || manifest.requiresAbility) {
            const customOptions = allAbilities.map(a => `<option value="${escapeEditorHtml(getAbilityOptionValue(a))}" label="${escapeEditorHtml(getEditorDisplayName(a))}"></option>`).join('');
            const abilityField = manifest.requiresAbility ? 'abilityId' : 'grantedAbilityId';
            const selectedAbilityId = payload[abilityField] || '';
            let displayValue = selectedAbilityId;
            const foundAb = allAbilities.find(a => a.abilityId === displayValue);
            if (foundAb) displayValue = getAbilityOptionValue(foundAb);
            const abLabel = payload.type === 'REMOVE_ABILITY'
                ? 'Ability to Remove'
                : payload.type === 'UPDATE_ABILITY_LEVEL' ? 'Ability to Update' : 'Ability to Grant';
            const listId = isNested ? `nest-ability-list-${gIdx}-${pIdx}-${nestedPath.join('-')}` : `ability-list-${gIdx}-${pIdx}`;
            const updateAbilityHandler = manifest.requiresAbility ? updAbility('this.value') : updAbil('this.value');

            fieldsHtml += `<div class="flex-1 min-w-[160px] pb-0.5"><label class="block text-[9px] font-bold text-cyan-400 mb-0.5 uppercase tracking-wider">${abLabel}</label><input list="${listId}" value="${escapeEditorHtml(displayValue)}" onchange="${updateAbilityHandler}" placeholder="Search or select ability..." class="bg-slate-950 border border-slate-700 p-1.5 rounded text-cyan-300 font-bold w-full text-[10px]" />
            <datalist id="${listId}">${customOptions}</datalist></div>`;

            if (payload.type === 'GRANT_ABILITY') {
                const xChecked = payload.grantedAbilityParamXIsX ? 'checked' : '';
                const inputDisabled = payload.grantedAbilityParamXIsX ? 'disabled opacity-50' : '';
                const paramVal = payload.grantedAbilityParamX !== undefined && payload.grantedAbilityParamX !== null ? payload.grantedAbilityParamX : '';
                fieldsHtml += `<div class="flex-1 min-w-[120px] pb-0.5 flex flex-col"><label class="flex justify-between items-center text-[9px] font-bold text-cyan-400 mb-0.5 uppercase tracking-wider"><span>Param X</span><label class="flex items-center gap-1 cursor-pointer text-amber-400 hover:text-amber-300 ml-1"><input type="checkbox" onchange="${upd('grantedAbilityParamXIsX', 'this.checked')}" ${xChecked} class="w-2.5 h-2.5 accent-amber-500">Var X</label></label><input type="number" value="${paramVal}" placeholder="None" onchange="${upd('grantedAbilityParamX', 'this.value === \'\' ? null : parseInt(this.value)')}" class="bg-slate-950 border border-slate-700 p-1.5 rounded text-white font-black w-full text-[10px] ${inputDisabled}" /></div>`;
            }
        }

        if (manifest.requiresCardId) {
            const cardOptions = allCards.map(c => `<option value="${escapeEditorHtml(c.name)}" label="${escapeEditorHtml(getEditorDisplayName(c))}"></option>`).join('');
            let displayValue = payload.cardId || '';
            const foundCard = allCards.find(c => c.id === displayValue);
            if (foundCard) displayValue = foundCard.name;
            const listId = isNested ? `nest-card-list-${gIdx}-${pIdx}-${nestedPath.join('-')}` : `card-list-${gIdx}-${pIdx}`;

            fieldsHtml += `<div class="flex-1 min-w-[160px] pb-0.5"><label class="block text-[9px] font-bold text-fuchsia-400 mb-0.5 uppercase tracking-wider">Card to Summon</label><input list="${listId}" value="${escapeEditorHtml(displayValue)}" onchange="${updCard('this.value')}" placeholder="Search or type card name..." class="bg-slate-950 border border-slate-700 p-1.5 rounded text-fuchsia-300 font-bold w-full text-[10px]" />
            <datalist id="${listId}">${cardOptions}</datalist></div>`;
        }

        if (manifest.requiresZone) {
            fieldsHtml += `<div class="flex-1 min-w-[130px] pb-0.5"><label class="block text-[9px] font-bold text-sky-400 mb-0.5 uppercase tracking-wider">Destination Zone</label><select onchange="${upd('zone', 'this.value')}" class="bg-slate-950 border border-slate-700 p-1.5 rounded text-white font-bold w-full text-[10px]">
                ${['FIELD', 'HAND', 'DECK', 'DISCARD', 'BANISH'].map(z => `<option value="${z}" ${payload.zone === z ? 'selected' : ''}>${z}</option>`).join('')}
            </select></div>`;
        }

        if (manifest.requiresZoneOwner) {
            fieldsHtml += `<div class="flex-1 min-w-[110px] pb-0.5"><label class="block text-[9px] font-bold text-sky-400 mb-0.5 uppercase tracking-wider">Zone Owner</label><select onchange="${upd('zoneOwner', 'this.value')}" class="bg-slate-950 border border-slate-700 p-1.5 rounded text-white font-bold w-full text-[10px]">
                <option value="CASTER" ${payload.zoneOwner === 'CASTER' || !payload.zoneOwner ? 'selected' : ''}>Caster</option>
                <option value="TARGET" ${payload.zoneOwner === 'TARGET' ? 'selected' : ''}>Target</option>
            </select></div>`;
        }

        if (manifest.validDurations && manifest.validDurations.length > 1) {
            fieldsHtml += `<div class="flex-1 min-w-[130px] pb-0.5"><label class="block text-[9px] font-bold text-sky-400 mb-0.5 uppercase tracking-wider">Duration</label><select onchange="${upd('duration', 'this.value')}" class="bg-slate-950 border border-slate-700 p-1.5 rounded text-sky-300 font-bold w-full text-[10px]">
                <option value="INSTANT" ${payload.duration === 'INSTANT' ? 'selected' : ''}>Instant</option>
                <option value="ACTION" ${payload.duration === 'ACTION' ? 'selected' : ''}>Action (Event)</option>
                <option value="BRIEF" ${payload.duration === 'BRIEF' ? 'selected' : ''}>Brief (Turn)</option>
                <option value="TEMPORARY" ${payload.duration === 'TEMPORARY' ? 'selected' : ''}>Temporary (Round)</option>
                <option value="WHILE_ATTACHED" ${payload.duration === 'WHILE_ATTACHED' ? 'selected' : ''}>While Attached</option>
                <option value="INDEFINITE" ${payload.duration === 'INDEFINITE' ? 'selected' : ''}>Indefinite (While on Board)</option>
                <option value="PERMANENT" ${payload.duration === 'PERMANENT' ? 'selected' : ''}>Permanent</option>
            </select></div>`;
        }

        let checkboxesHtml = '';
        if (manifest.canOverheal) checkboxesHtml += `<label class="flex items-center gap-1.5 cursor-pointer hover:text-white transition whitespace-nowrap bg-slate-900/50 px-2 py-1 rounded"><input type="checkbox" ${payload.overheal ? 'checked' : ''} onchange="${upd('overheal', 'this.checked')}" class="accent-emerald-500 w-3 h-3" /><span class="text-[9px] font-black text-emerald-400 uppercase tracking-wider">Overheal</span></label>`;
        if (manifest.canBlockDuplicates) checkboxesHtml += `<label class="flex items-center gap-1.5 cursor-pointer hover:text-white transition whitespace-nowrap bg-slate-900/50 px-2 py-1 rounded"><input type="checkbox" ${payload.blockDuplicates ? 'checked' : ''} onchange="${upd('blockDuplicates', 'this.checked')}" class="accent-cyan-500 w-3 h-3" /><span class="text-[9px] font-black text-cyan-400 uppercase tracking-wider">Block Dupes</span></label>`;
        if (manifest.canLimitStacks) checkboxesHtml += `<div class="flex items-center gap-1.5 bg-slate-900/50 px-2 py-0.5 rounded"><span class="text-[9px] font-black text-pink-400 uppercase tracking-wider">Src Cap:</span><input type="number" value="${payload.maxStacks || 0}" min="0" onchange="${upd('maxStacks', 'parseInt(this.value)')}" class="bg-slate-950 border border-slate-700 p-0.5 rounded text-white font-black w-10 text-[10px] text-center" /></div>`;

        if (checkboxesHtml) {
            fieldsHtml += `<div class="w-full flex flex-wrap items-center gap-2 pt-1.5 border-t border-slate-800/80 mt-1">${checkboxesHtml}</div>`;
        }

        let fullWidthHtml = '';
        if (manifest.requiresScript) {
            fullWidthHtml += `
            <div class="w-full mt-2 border-t border-slate-700/50 pt-2" data-script-editor>
                <div class="flex justify-between items-end mb-1">
                    <label class="text-[10px] font-bold text-amber-400">⚡ Execution Script</label>
                    <div class="flex items-center gap-2">
                        <span class="text-slate-500 font-normal text-[10px]">Vars: (state, target, params, engine, actionDepth) | <a href="../docs.html" target="_blank" class="text-sky-400 hover:underline">📚 API Docs</a></span>
                        <button type="button" onmousedown="event.preventDefault()" onclick="window.prettifyPayloadScriptAtPath(${gIdx}, ${pIdx}, ${nestedPathJson}, this)" class="bg-slate-800 hover:bg-slate-700 text-amber-300 px-2 py-1 rounded text-[10px] font-bold disabled:opacity-40">Prettify</button>
                    </div>
                </div>
                <textarea onchange="${upd('script', 'this.value')}" rows="8" class="bg-slate-950 border border-slate-700 p-2 rounded text-amber-300 font-mono text-[11px] w-full focus:outline-none focus:border-amber-500">${escapeEditorHtml(payload.script || '')}</textarea>
                <label class="flex items-center gap-2 cursor-pointer mt-2 text-[10px] text-amber-300" title="Developer assertion: this script is safe to undo and replay.">
                    <input type="checkbox" ${payload.undoSafe === true ? 'checked' : ''} onchange="${upd('undoSafe', 'this.checked')}" class="accent-amber-500 w-3 h-3" />
                    <span class="font-bold uppercase tracking-wider">Undo Safe</span>
                </label>
                <label class="block text-[10px] font-bold text-amber-400 mb-1 mt-2">Script Language Description</label>
                <input type="text" onchange="${upd('description', 'this.value')}" value="${escapeEditorHtml(payload.description || '')}" placeholder="e.g. set {POSS} health to 1" class="bg-slate-950 border border-slate-700 p-1.5 rounded text-white font-bold w-full text-[10px]" />
            </div>`;
        }

        if (manifest.hasNestedGroup && payload.nestedGroup) {
            const ng = payload.nestedGroup;

            const nestedPayloadsHtml = ng.payloads.map((np, childNIdx) =>
                renderPayload(np, gIdx, pIdx, [...nestedPath, childNIdx], group)
            ).join('');

            const conditionalLogicHtml = manifest.hasLogicTree ? `
                <div class="w-full mb-3 bg-slate-950/70 p-2 rounded border border-amber-700/50">
                    <label class="block text-[10px] font-black text-amber-400 tracking-wider mb-2">CONDITION MUST PASS</label>
                    ${generateGroupHTML(`conditional_${gIdx}_${pIdx}${nestedPath.length ? `_${nestedPath.join('_')}` : ''}`, ng.logicTree || { type: 'group', logicalOperator: 'AND', children: [] }, [])}
                </div>
            ` : '';

            const ngCountIsX = ng.targetCountIsX ? 'checked' : '';
            const ngInputDisabled = ng.targetCountIsX ? 'disabled opacity-50' : '';

            const nestedGroupHtml = `
            <div class="w-full mt-3 bg-slate-900/80 p-3 rounded-lg border border-fuchsia-700/50 shadow-inner">
                <div class="flex justify-between items-center mb-3 border-b border-fuchsia-900/50 pb-2">
                   <label class="block text-[11px] font-black text-fuchsia-400 tracking-wider">🎯 ${manifest.hasLogicTree ? 'CONDITIONAL ACTIONS' : 'POST-SUMMON ACTIONS'}</label>
                   <button type="button" onclick="window.addNestedPayloadAtPath(${gIdx}, ${pIdx}, ${nestedPathJson})" class="text-[10px] bg-fuchsia-600 hover:bg-fuchsia-500 text-white px-3 py-1 rounded shadow transition disabled:opacity-40">+ Add Nested Action</button>
                </div>
                ${conditionalLogicHtml}
                ${!manifest.hasLogicTree ? `<div class="flex flex-wrap gap-3 mb-3 w-full">
                    <div class="flex-1 min-w-[200px]">
                        <label class="block text-[9px] font-bold text-slate-500 mb-1 uppercase tracking-wider">Target Scope</label>
                        <select onchange="window.updateNestedGroupAtPath(${gIdx}, ${pIdx}, ${nestedPathJson}, 'targetMethod', this.value)" class="bg-slate-950 border border-slate-700 p-1.5 rounded text-white text-[10px] w-full">
                            <option value="AUTO_ALL" ${ng.targetMethod === 'AUTO_ALL' ? 'selected' : ''}>Apply to ALL Summoned Units</option>
                            <option value="AUTO_RANDOM" ${ng.targetMethod === 'AUTO_RANDOM' ? 'selected' : ''}>Apply to RANDOM N Summoned Units</option>
                            <option value="AUTO_FIRST" ${ng.targetMethod === 'AUTO_FIRST' ? 'selected' : ''}>Apply to FIRST N Summoned Units</option>
                        </select>
                    </div>
                    ${['AUTO_RANDOM', 'AUTO_FIRST'].includes(ng.targetMethod) ? `
                    <div class="w-32 flex flex-col">
                        <label class="flex justify-between items-center text-[9px] font-bold text-slate-500 mb-1 uppercase tracking-wider">
                            <span>Count (N)</span>
                            <label class="flex items-center gap-1 cursor-pointer text-amber-400 hover:text-amber-300 ml-1">
                                <input type="checkbox" ${ngCountIsX} onchange="window.updateNestedGroupAtPath(${gIdx}, ${pIdx}, ${nestedPathJson}, 'targetCountIsX', this.checked)" class="w-2.5 h-2.5 accent-amber-500" />
                                <span>Var X</span>
                            </label>
                        </label>
                        <input type="number" value="${ng.targetCount || 1}" ${ngInputDisabled} onchange="window.updateNestedGroupAtPath(${gIdx}, ${pIdx}, ${nestedPathJson}, 'targetCount', parseInt(this.value))" class="bg-slate-950 border border-slate-700 p-1.5 rounded text-amber-300 font-bold w-full text-[10px]" />
                    </div>
                    ` : ''}
                </div>` : ''}
                <div class="flex flex-col gap-2">
                    ${nestedPayloadsHtml}
                </div>
                ${ng.payloads.length === 0 ? `<div class="text-[10px] text-slate-500 italic mt-2 text-center p-2 border border-dashed border-slate-700 rounded">No actions defined here.</div>` : ''}
                ${manifest.hasLogicTree ? `
                    <div class="mt-3 pt-3 border-t border-sky-900/50">
                        <div class="flex justify-between items-center mb-2">
                            <label class="block text-[11px] font-black text-sky-400 tracking-wider">ELSE ACTIONS</label>
                            <button type="button" onclick="window.addElsePayload(${gIdx}, ${pIdx})" class="text-[10px] bg-sky-700 hover:bg-sky-600 text-white px-3 py-1 rounded shadow transition disabled:opacity-40">+ Add Else Action</button>
                        </div>
                        <div class="flex flex-col gap-2">
                            ${(payload.elsePayloads || []).map((elsePayload, elseIndex) =>
                renderPayload(elsePayload, gIdx, pIdx, ['else', elseIndex], group)
            ).join('')}
                        </div>
                        ${(payload.elsePayloads || []).length === 0 ? `<div class="text-[10px] text-slate-500 italic mt-2 text-center p-2 border border-dashed border-slate-700 rounded">No else actions defined.</div>` : ''}
                    </div>
                ` : ''}
            </div>
            `;
            fullWidthHtml += nestedGroupHtml;
        }

        const containerClasses = isNested
            ? "flex flex-col gap-2 bg-slate-950 p-2 pl-6 rounded border border-slate-700/60 relative shadow-sm transition-all mt-1 w-full"
            : "flex flex-col gap-2 bg-slate-950 p-3 pl-8 rounded-lg border border-slate-800 relative shadow-md transition-all";

        const removeFn = isElseNested && nestedPath.length === 2
            ? `window.removeElsePayload(${gIdx}, ${pIdx}, ${nestedPath[1]})`
            : isNested
                ? `window.removeNestedPayloadAtPath(${gIdx}, ${pIdx}, ${JSON.stringify(nestedPath.slice(0, -1))}, ${nestedPath[nestedPath.length - 1]})`
                : `window.removePayload(${gIdx}, ${pIdx})`;

        const dragHandles = (!isNested && !isReadOnly) ? `
            draggable="true"
            ondragstart="window.handlePayloadDragStart(event, ${gIdx}, ${pIdx})"
            ondragover="window.handlePayloadDragOver(event, ${gIdx})"
            ondrop="window.handlePayloadDrop(event, ${gIdx}, ${pIdx})"
            ondragend="window.handlePayloadDragEnd(event)"
        ` : '';

        const dragIcon = (!isNested && !isReadOnly)
            ? `<div class="absolute left-1.5 top-1/2 -translate-y-1/2 text-slate-600 hover:text-slate-400 cursor-grab active:cursor-grabbing text-lg" title="Drag to reorder">☰</div>`
            : '';

        return `
            <div ${dragHandles} class="${containerClasses}">
                ${dragIcon}
                ${isReadOnly ? '' : `<button type="button" onclick="${removeFn}" class="absolute top-1 right-2 text-slate-600 hover:text-red-400 font-black px-1.5 text-[16px] leading-none transition-colors">&times;</button>`}
                <div class="w-full flex flex-wrap items-end gap-3 pr-4">
                    <div class="flex-1 min-w-[200px] flex flex-col pb-0.5">
                        <label class="block text-[9px] font-bold text-emerald-500 mb-0.5 uppercase tracking-wider">Action Effect</label>
                        <div class="flex flex-wrap items-center gap-2 w-full">
                            <select onchange="${upd('type', 'this.value')}" class="bg-slate-900 border border-slate-700 p-1.5 rounded text-emerald-400 font-bold flex-1 min-w-[120px] text-[10px] focus:outline-none focus:border-emerald-500">
                                ${typeOptions}
                            </select>
                            ${manifest.canInvert ? `
                            <label class="flex items-center gap-1 bg-indigo-950/40 border border-indigo-900/50 px-1.5 py-1 rounded cursor-pointer hover:bg-indigo-900/40 transition whitespace-nowrap" title="Swap Source and Target roles for this action.">
                                <input type="checkbox" ${payload.invertRoles ? 'checked' : ''} onchange="${upd('invertRoles', 'this.checked')}" class="accent-indigo-500 w-3 h-3" />
                                <span class="text-[9px] font-black text-indigo-400 uppercase tracking-wider">Invert Roles</span>
                            </label>` : ''}
                            ${(!isNested && manifest.canBeCost) ? `
                            <label class="flex items-center gap-1 bg-rose-950/40 border border-rose-900/50 px-1.5 py-1 rounded cursor-pointer hover:bg-rose-900/40 transition whitespace-nowrap" title="Require this action to execute for the ability to resolve.">
                                <input type="checkbox" ${payload.isCost ? 'checked' : ''} onchange="${upd('isCost', 'this.checked')}" class="accent-rose-500 w-3 h-3" />
                                <span class="text-[9px] font-black text-rose-400 uppercase tracking-wider">Is Cost</span>
                            </label>` : ''}
                        </div>
                    </div>
                    ${fieldsHtml}
                </div>
                ${fullWidthHtml}
            </div>
        `;
    }

    const existingCheckbox = document.getElementById('ab-requires-x');
    const isReqX = requiresX !== undefined ? !!requiresX : !!(existingCheckbox && existingCheckbox.checked);
    const xCheckedStr = isReqX ? 'checked' : '';

    const globalSettingsHtml = `
        <div class="w-full mb-4 bg-slate-900/80 p-3 rounded-lg border border-amber-700/50 shadow-inner flex flex-col md:flex-row items-start md:items-center justify-between gap-3">
            <div class="flex flex-col">
                <span class="text-[11px] font-black text-amber-400 uppercase tracking-wider">⚡ Variable Magnitude (X)</span>
                <span class="text-[9px] text-slate-400">Require an X value to be provided when assigning this ability to a card.</span>
            </div>
            <label class="flex items-center gap-2 cursor-pointer bg-slate-950 p-2 rounded border border-slate-700 hover:border-amber-500 transition">
                <input type="checkbox" id="ab-requires-x" class="accent-amber-500 w-4 h-4" ${xCheckedStr} onchange="if(window.updateAbilityRequiresX) window.updateAbilityRequiresX(this.checked)" />
                <span class="text-[10px] font-bold text-amber-300 uppercase tracking-wider">Requires X</span>
            </label>
        </div>
    `;

    let effectsHtml = '';
    if (effectGroups.length === 0) {
        effectsHtml = `<div class="text-slate-500 italic text-xs p-3 text-center border border-dashed border-slate-700 rounded-xl">No target blocks added. This ability does nothing.</div>`;
    } else {
        effectsHtml = effectGroups.map((group, gIdx) => {
            const payloadsHtml = group.payloads.map((payload, pIdx) => renderPayload(payload, gIdx, pIdx, [], group)).join('');
            group.quickTargeting = group.quickTargeting || { zones: ['FIELD'], alignment: ['ENEMY'], entityType: [CARD_TYPES.UNIT.toUpperCase(), CARD_TYPES.AVATAR.toUpperCase()], ignoreBattlelines: false };

            const moveUpDisabled = gIdx === 0 ? 'opacity-30 cursor-not-allowed' : '';
            const moveDownDisabled = gIdx === effectGroups.length - 1 ? 'opacity-30 cursor-not-allowed' : '';

            const isCountX = group.targetCountIsX ? 'checked' : '';
            const countInputDisabled = group.targetCountIsX ? 'disabled opacity-50' : '';

            return `
              <div class="flex flex-col gap-3 bg-slate-900/80 p-4 rounded-xl border border-slate-700 relative shadow-inner">
                ${isReadOnly ? '' : `
                <button type="button" onclick="window.removeEffectGroup(${gIdx})" class="absolute top-2 right-2 text-slate-500 hover:text-red-400 font-black px-1.5 bg-slate-950 rounded">&times; Remove Target Group</button>
                <div class="absolute top-2 right-40 flex gap-1">
                    <button type="button" onclick="window.moveEffectGroup(${gIdx}, -1)" class="bg-slate-800 hover:bg-slate-700 text-white px-2 py-0.5 rounded text-[10px] font-bold shadow ${moveUpDisabled}">↑ Move Up</button>
                    <button type="button" onclick="window.moveEffectGroup(${gIdx}, 1)" class="bg-slate-800 hover:bg-slate-700 text-white px-2 py-0.5 rounded text-[10px] font-bold shadow ${moveDownDisabled}">↓ Move Down</button>
                </div>
                `}
                
                <div class="flex flex-col gap-2">
                  <h4 class="text-[11px] font-black text-fuchsia-400 uppercase tracking-widest flex items-center gap-1">
                    <span>🎯 Target Group ${gIdx + 1}</span>
                  </h4>
                  <div class="flex flex-wrap items-center gap-2 w-full md:w-5/6">
                    <select onchange="window.updateEffectGroup(${gIdx}, 'targetMethod', this.value)" class="bg-slate-950 border border-slate-700 p-1.5 rounded text-white flex-1 font-bold min-w-[200px]">
                      ${(function () {
                    const validTargets = getValidTargetMethods(baseTrigger, scope, actMethod);
                    if (!isReadOnly && !validTargets.includes(group.targetMethod)) {
                        group.targetMethod = validTargets.includes('SAME_AS_ACTIVATION') ? 'SAME_AS_ACTIVATION' : validTargets[0];
                    }
                    const labels = {
                        'SAME_AS_ACTIVATION': 'Run on Activated Target(s) / Event Trigger',
                        'EVENT_SOURCE': 'Run on Event Source (e.g. Attacker, Caster)',
                        'EVENT_TARGET': 'Run on Event Target (e.g. Defender, Victim)',
                        'SELF': 'Run on Self (Card with ability)',
                        'HOST': 'Run on Host (Attached Card)',
                        'AVATAR': 'Run on Your Avatar',
                        'ENEMY_AVATAR': 'Run on Enemy Avatar',
                        'AUTO_ALL': 'Auto-Target ALL Valid Below',
                        'AUTO_RANDOM': 'Auto-Target N RANDOM Below',
                        'AUTO_FIRST': 'Auto-Target FIRST N Valid Below',
                        'AUTO_LAST': 'Auto-Target LAST N Valid Below'
                    };
                    const optionsList = isReadOnly && !validTargets.includes(group.targetMethod)
                        ? [...validTargets, group.targetMethod]
                        : validTargets;
                    return optionsList.map(t => `<option value="${t}" ${group.targetMethod === t ? 'selected' : ''}>${labels[t] || t}</option>`).join('');
                })()}
                    </select>
                    ${['AUTO_RANDOM', 'AUTO_FIRST', 'AUTO_LAST'].includes(group.targetMethod) ? `
                    <div class="flex items-center gap-1.5 bg-slate-950 border border-slate-700 px-2 py-1 rounded">
                        <label class="flex items-center gap-1 cursor-pointer text-amber-400 hover:text-amber-300 text-[10px] font-bold">
                            <input type="checkbox" ${isCountX} onchange="window.updateEffectGroup(${gIdx}, 'targetCountIsX', this.checked)" class="w-3 h-3 accent-amber-500" />
                            <span>Var X</span>
                        </label>
                        <input type="number" value="${group.targetCount || 1}" ${countInputDisabled} onchange="window.updateEffectGroup(${gIdx}, 'targetCount', parseInt(this.value))" title="Number of targets (N)" class="bg-slate-900 border border-slate-700 px-1 py-0.5 rounded text-amber-300 font-bold w-14 text-center text-[10px]" />
                    </div>
                    ` : ''}
                  </div>
                  
                  ${group.targetMethod.startsWith('AUTO_') ? `
                  <div class="flex flex-col gap-2 mt-2">
                    ${generateQuickMatrixHTML('effect', group.quickTargeting, gIdx)}
                  </div>
                  ` : ''}
                  
                  <div class="mt-2">
                     <button type="button" data-allow-readonly="true" onclick="window.toggleAdvancedLogic('effect', ${gIdx})" class="text-[10px] font-bold text-slate-400 hover:text-fuchsia-400 flex items-center gap-1.5 transition-colors bg-slate-900/80 hover:bg-slate-800 px-3 py-1.5 rounded-lg border border-slate-700/50 w-max">
                       <span style="transform: rotate(${group.showAdvanced ? '90deg' : '0deg'});" class="transition-transform duration-200">▶</span>
                       <span>⚙️ Advanced Filters (Conditions & Scope)</span>
                     </button>
                  </div>

                  ${group.showAdvanced ? `
                  <div class="flex flex-col gap-2 mt-2 pl-3 border-l-2 border-fuchsia-500/30">
                    <label class="font-bold text-fuchsia-300 block mb-1 text-[9px]">Advanced Execution Conditions</label>
                    <div class="flex flex-col gap-2 min-h-[40px]">
                      ${generateGroupHTML(`effect_${gIdx}`, group.logicTree || { type: 'group', logicalOperator: 'AND', children: [] }, [])}
                    </div>
                  </div>
                  ` : ''}
                </div>

                <div class="mt-3 pl-3 md:pl-5 border-l-2 border-emerald-500/30 flex flex-col gap-3">
                   <h5 class="text-[10px] font-black text-slate-400 uppercase tracking-widest flex justify-between items-center pr-2 border-b border-slate-800 pb-1">
                      <span>⚡ Executed Actions (${group.payloads.length})</span>
                      ${isReadOnly ? '' : `<button type="button" onclick="window.addPayload(${gIdx})" class="text-emerald-400 hover:text-emerald-300 transition-colors">+ Add Action</button>`}
                   </h5>
                   ${payloadsHtml}
                   ${group.payloads.length === 0 ? `<div class="text-xs text-slate-500 italic">No actions defined for this target.</div>` : ''}
                </div>

              </div>
            `;
        }).join('');
    }

    return globalSettingsHtml + effectsHtml;
}