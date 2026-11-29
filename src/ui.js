/**
 * Henchies 2 Shared UI Rendering Components, Modals & Toast System
 * 5:7 Ratio Physical Card Layout, Lighter Bottom Area, Double-Click Inspection, Armor Badge.
 */

import { fetchCustomTribes } from './firebase.js';
import { formatCardText } from '../components/card_text.js';
import { formatAbilityDescription, getAbilityDescription } from './ability_descriptions.js';
import { getTriggerWord } from './language/triggers.js';

export const CARD_BASE_CLASSES = "w-[128px] h-[179px] sm:w-[144px] sm:h-[201px]";
export const TRIBE_STYLES = {}; // Legacy fallback to prevent import crashes

import {
  SVG_CLASS,
  SVG_EXHAUST as RAW_SVG_EXHAUST,
  SVG_UNREADY as RAW_SVG_UNREADY,
  SVG_FREE as RAW_SVG_FREE,
  SVG_DAZED,
  SVG_STUNNED,
  SYSTEM_GLOSSARY,
  getSystemLineAbility,
  getIconSvg,
  getLineIconSvg
} from './glossary.js';

export const SVG_FREE = `<span class="inline-flex items-center justify-center w-[1.1em] h-[1.1em] align-middle -translate-y-[0.05em] drop-shadow-sm [&>svg]:!w-full [&>svg]:!h-full [&>svg]:!m-0">${RAW_SVG_FREE}</span>`;
export const SVG_EXHAUST = `<span class="inline-flex items-center justify-center w-[1.1em] h-[1.1em] align-middle -translate-y-[0.05em] drop-shadow-sm [&>svg]:!w-full [&>svg]:!h-full [&>svg]:!m-0">${RAW_SVG_EXHAUST}</span>`;
export const SVG_UNREADY = `<span class="inline-flex items-center justify-center w-[1.1em] h-[1.1em] align-middle -translate-y-[0.05em] drop-shadow-sm [&>svg]:!w-full [&>svg]:!h-full [&>svg]:!m-0">${RAW_SVG_UNREADY}</span>`;

export { SVG_CLASS, SVG_DAZED, SVG_STUNNED, SYSTEM_GLOSSARY, getSystemLineAbility, getIconSvg, getLineIconSvg };

import '../components/game_card.js';
import '../components/card_preview.js';

export async function loadUI() {
  if (typeof document !== 'undefined' && !document.getElementById('raw-svg-styles')) {
    const style = document.createElement('style');
    style.id = 'raw-svg-styles';
    style.innerHTML = `
            @import url('https://fonts.googleapis.com/css2?family=Roboto+Condensed:wght@400;700;900&display=swap');
            .font-roboto-condensed {
                font-family: 'Roboto Condensed', sans-serif !important;
            }
        `;
    document.head.appendChild(style);
  }
}

import { formatAbilityCostBadge, hasEngineFlag, renderCardHTML, computeAbilitiesData } from '../components/game_card.js';
export { formatAbilityCostBadge, hasEngineFlag, formatCardText, renderCardHTML, computeAbilitiesData };

/**
 * Retrieves a shared catalog list (e.g. cards or tribes) from global state,
 * matching the lookup order used by game_card.js.
 */
function getGlobalList(...properties) {
  if (typeof window === 'undefined') return [];
  const states = [window.ClientState, window.StudioState, window.CardState];
  for (const state of states) {
    if (!state) continue;
    for (const prop of properties) {
      if (state[prop] && state[prop].length > 0) return state[prop];
    }
  }
  return [];
}

/**
 * Extracts non-recursive card references driven by @[...] tokens in the card's
 * own ability descriptions and card description, resolved against the global card catalog.
 */
export function extractReferencedCards(cardOrUnit, allAbilitiesRegistry = []) {
  if (!cardOrUnit) return [];

  let globalCards = getGlobalList('allCards', 'cards');
  const globalTribes = getGlobalList('customTribesList', 'customTribes');

  if (globalCards.length === 0 && typeof window !== 'undefined' && window.__GAME_CARD_CACHE) {
    globalCards = Array.from(window.__GAME_CARD_CACHE.values());
  }
  if (globalCards.length === 0) return [];

  const texts = [];
  if (cardOrUnit.abilities && cardOrUnit.abilities.length > 0) {
    cardOrUnit.abilities.forEach(a => {
      const regMatch = allAbilitiesRegistry.find(reg => (reg.abilityId || reg.id) === (a.abilityId || a.id)) || {};
      const ab = { ...regMatch, ...a };
      const desc = getAbilityDescription(ab, allAbilitiesRegistry, globalCards, globalTribes);
      if (desc) texts.push(desc);
    });
  }
  if (cardOrUnit.description) {
    texts.push(cardOrUnit.description);
  }

  const selfId = cardOrUnit.id || cardOrUnit.cardId || null;
  const selfName = (cardOrUnit.name || '').toLowerCase();
  const referencedMap = new Map();
  const mentionRegex = /@\[(.*?)\]/g;

  texts.forEach(text => {
    let match;
    mentionRegex.lastIndex = 0;
    while ((match = mentionRegex.exec(text)) !== null) {
      const ref = match[1].trim();
      if (!ref) continue;

      const refLower = ref.toLowerCase();
      const foundCard = globalCards.find(c =>
        c.id === ref ||
        c.cardId === ref ||
        (c.name && c.name.toLowerCase() === refLower)
      );

      if (!foundCard) continue;

      const foundId = foundCard.id || foundCard.cardId || foundCard.name;
      const foundName = (foundCard.name || '').toLowerCase();
      if ((selfId && foundId === selfId) || (selfName && foundName === selfName)) continue;

      if (!referencedMap.has(foundId)) {
        referencedMap.set(foundId, foundCard);
      }
    }
  });

  return Array.from(referencedMap.values());
}

/**
 * Groups referenced cards into rows of at most 2 cards, filling lower rows first
 * (e.g., 1 -> [1], 2 -> [2], 3 -> [1, 2], 4 -> [2, 2], 5 -> [1, 2, 2]).
 */
function buildReferencedCardRows(cards) {
  const rows = [];
  let i = 0;

  if (cards.length % 2 === 1) {
    rows.push([{ card: cards[0], idx: 0 }]);
    i = 1;
  }

  while (i < cards.length) {
    rows.push([
      { card: cards[i], idx: i },
      { card: cards[i + 1], idx: i + 1 }
    ]);
    i += 2;
  }

  return rows;
}

/**
 * Generates the human-readable trigger string for a glossary ability
 * using the same getTriggerWord and scope prefixing logic as game_card.js.
 */
function formatGlossaryTrigger(ab) {
  if (!ab || !ab.trigger || ab.trigger === 'MANUAL' || ab.trigger === 'UNTRIGGERABLE') return '';

  let event = getTriggerWord(ab.trigger, ab.effects, ab.additionalTriggers);
  if (!event) return '';

  const trigger = (ab.trigger || '').toUpperCase();
  const isTurnEvent = /^(?:OWN_|OPP_)?TURN_(?:STARTING|STARTED|ENDING|ENDED)$/.test(trigger);

  if (isTurnEvent) {
    const turnScope = trigger.startsWith('OWN_TURN_')
      ? 'OWN'
      : trigger.startsWith('OPP_TURN_')
        ? 'OPP'
        : ab.triggerScope === 'GLOBAL'
          ? 'ANY'
          : ab.triggerScope === 'HOST'
            ? 'HOST'
            : 'OWN';
    event = `${turnScope} ${event}`;
  } else if (ab.triggerScope === 'GLOBAL') {
    if (event.toUpperCase().startsWith('BLOCK ')) {
      event = event.substring(0, 6) + 'ANY ' + event.substring(6);
    } else {
      event = `ANY ${event}`;
    }
  } else if (ab.triggerScope === 'HOST') {
    event = `HOST ${event}`;
  }

  return event;
}

export function extractGlossary(baseAbilities, allAbilitiesRegistry, cardText = '') {
  if (!allAbilitiesRegistry || allAbilitiesRegistry.length === 0) return [];

  let glossaryMap = new Map();
  let systemMap = new Map();
  let baseIds = new Set((baseAbilities || []).map(a => a.abilityId || a.id).filter(Boolean));

  function findAbility(reference) {
    if (!reference) return null;
    return allAbilitiesRegistry.find(a => (a.abilityId || a.id) === reference) || null;
  }

  function addReferencedAbility(reference) {
    const found = findAbility(reference);
    const id = found?.abilityId || found?.id;
    if (!found || !id || glossaryMap.has(id) || baseIds.has(id)) return;
    glossaryMap.set(id, found);
    processAbility(found);
  }

  if (baseAbilities) {
    baseAbilities.forEach(a => {
      // Automatically extract Evergreen Keywords into the Glossary, even if they aren't explicitly mentioned in text!
      const id = a.abilityId || a.id;
      const regMatch = findAbility(id) || {};
      const merged = { ...regMatch, ...a };
      if (merged.isKeyword || merged.trigger === 'UNTRIGGERABLE') {
        if (id && !glossaryMap.has(id) && merged.name) {
          glossaryMap.set(id, merged);
        }
      }
    });
  }

  function processAbility(current) {
    if (!current) return;
    const text = getAbilityDescription(current, allAbilitiesRegistry);

    const mentionRegex = /@\[(.*?)\]/g;
    let match;
    while ((match = mentionRegex.exec(text)) !== null) {
      addReferencedAbility(match[1]);
    }

    // Find deeply nested GRANT_ABILITY effects
    if (current.effects) {
      current.effects.forEach(group => {
        if (group.payloads) {
          group.payloads.forEach(eff => {
            if (eff.type === 'GRANT_ABILITY') {
              addReferencedAbility(eff.grantedAbilityId);
            } else if (eff.type === 'UPDATE_ABILITY_LEVEL') {
              addReferencedAbility(eff.abilityId);
            }
            if (eff.nestedGroup && eff.nestedGroup.payloads) {
              eff.nestedGroup.payloads.forEach(neff => {
                if (neff.type === 'GRANT_ABILITY') {
                  addReferencedAbility(neff.grantedAbilityId);
                } else if (neff.type === 'UPDATE_ABILITY_LEVEL') {
                  addReferencedAbility(neff.abilityId);
                }
              });
            }
          });
        }
      });
    }

    SYSTEM_GLOSSARY.forEach(sys => {
      if (!systemMap.has(sys.id) && sys.regex.test(text)) {
        systemMap.set(sys.id, sys);
      }
    });
  }

  if (baseAbilities) {
    baseAbilities.forEach(a => processAbility(a));
  }
  if (cardText) {
    processAbility({ displayDescription: cardText, abilityId: 'card_text_dummy' });
  }

  return [...Array.from(glossaryMap.values()), ...Array.from(systemMap.values())];
}

export function openInspectionModal(cardOrUnit, allAbilitiesRegistry = [], isNested = false, abilityUses = {}, isHand = false) {
  if (!window._inspectHistory) window._inspectHistory = [];
  if (!isNested) window._inspectHistory = [];

  const currentRef = cardOrUnit.instanceId || cardOrUnit.id || cardOrUnit.name;
  const lastInHistory = window._inspectHistory.length > 0 ? window._inspectHistory[window._inspectHistory.length - 1] : null;
  const lastRef = lastInHistory ? (lastInHistory.card.instanceId || lastInHistory.card.id || lastInHistory.card.name) : null;

  if (currentRef !== lastRef) {
    window._inspectHistory.push({ card: cardOrUnit, registry: allAbilitiesRegistry, abilityUses, isHand });
  }

  let modal = document.getElementById('inspection-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'inspection-modal';
    modal.className = 'fixed inset-0 z-[100] bg-black/20 backdrop-blur-md flex items-center justify-center p-2 sm:p-4 select-none overflow-x-hidden';

    const handleBack = () => {
      if (window._inspectHistory && window._inspectHistory.length > 1) {
        window._inspectHistory.pop();
        const prev = window._inspectHistory[window._inspectHistory.length - 1];
        openInspectionModal(prev.card, prev.registry, true, prev.abilityUses || {}, prev.isHand || false);
      } else {
        modal.classList.add('hidden');
        window._inspectHistory = [];
        document.body.style.overflow = ''; // Restore horizontal scroll rule
      }
    };

    window._handleModalBack = handleBack;
    modal.onclick = (e) => { if (e.target === modal) handleBack(); };
    modal.oncontextmenu = (e) => { if (e.target === modal) { e.preventDefault(); handleBack(); } };

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !modal.classList.contains('hidden')) {
        handleBack();
      }
    });

    document.body.appendChild(modal);
  }

  window.closeInspectionModal = () => {
    window._inspectHistory = [];
    const m = document.getElementById('inspection-modal');
    if (m) m.classList.add('hidden');
    document.body.style.overflow = ''; // Restore horizontal scroll rule
  };

  window._toggleGlossaryMode = () => {
    const chk = document.getElementById('glossary-toggle-chk');
    const newMode = chk.checked ? 'full' : 'essentials';
    localStorage.setItem('henchies_glossary_mode', newMode);

    const items = document.querySelectorAll('.glossary-item');
    items.forEach(el => {
      if (el.dataset.isSystem === 'true') {
        el.style.display = newMode === 'essentials' ? 'none' : 'flex';
      }
    });
  };

  window.inspectNestedCard = (cardJson) => {
    const card = JSON.parse(decodeURIComponent(cardJson));
    const currentRegistry = window._inspectHistory.length > 0 ? window._inspectHistory[window._inspectHistory.length - 1].registry : [];
    openInspectionModal(card, currentRegistry, true);
  };

  window._inspectReferencedCard = (index) => {
    const refCard = window._currentReferencedCards?.[index];
    if (!refCard) return;
    const currentRegistry = window._inspectHistory.length > 0 ? window._inspectHistory[window._inspectHistory.length - 1].registry : [];
    openInspectionModal(refCard, currentRegistry, true);
  };

  // Prevent body horizontal/vertical scrolling entirely while modal is open
  document.body.style.overflow = 'hidden';

  // Extract Referenced Cards & Glossary
  const referencedCards = extractReferencedCards(cardOrUnit, allAbilitiesRegistry);
  window._currentReferencedCards = referencedCards;
  const referencedRows = buildReferencedCardRows(referencedCards);

  const referencedCardsHtml = referencedCards.length > 0 ? `
        <!-- LEFT COLUMN: Referenced Cards (Standard Size, Max 2 Columns, Lower Rows First) -->
        <div class="w-full md:w-[350px] md:h-full flex flex-col justify-center shrink-0 pointer-events-auto z-0 px-2 sm:px-0" onclick="if(event.target === this) window._handleModalBack()">
          <div class="w-full max-h-full overflow-y-auto minimal-scrollbar py-2 flex flex-col items-center gap-3 my-auto" onclick="if(event.target === this) window._handleModalBack()">
            ${referencedRows.map(row => `
              <div class="flex items-center justify-center gap-3 w-full" onclick="if(event.target === this) window._handleModalBack()">
                ${row.map(({ card, idx }) => `
                  <div class="shrink-0 pointer-events-auto">
                    ${renderCardHTML(card, { onInspect: `window._inspectReferencedCard(${idx})` })}
                  </div>
                `).join('')}
              </div>
            `).join('')}
          </div>
        </div>
  ` : `
        <!-- LEFT SPACER (Forces card to perfect center on desktop) -->
        <div class="hidden md:block md:w-[350px] shrink-0 pointer-events-none" onclick="if(event.target === this) window._handleModalBack()"></div>
  `;

  const glossaryAbilities = extractGlossary(cardOrUnit.abilities || [], allAbilitiesRegistry, cardOrUnit.description);

  const cardHtml = renderCardHTML(cardOrUnit, { size: 'jumbo', abilityUses: abilityUses, isHand: isHand });

  modal.innerHTML = `
      <!-- Close Button (Fixed Top Right) -->
      <button 
        onclick="window.closeInspectionModal()"
        class="fixed top-4 right-4 sm:top-6 sm:right-6 text-slate-400 hover:text-white text-xl font-bold w-10 h-10 rounded-full bg-slate-900/80 backdrop-blur flex items-center justify-center border border-slate-700 z-[60] shadow-2xl transition-transform hover:scale-110 pointer-events-auto"
      >✕</button>

      <!-- Main Layout Container: Top-aligned on mobile, Centered on desktop, No overflow -->
      <div class="w-full h-full max-w-[1400px] text-slate-100 flex flex-col md:flex-row items-center md:justify-center justify-start pt-12 sm:pt-4 pb-4 gap-4 md:gap-8 pointer-events-none mx-auto overflow-hidden" onclick="if(event.target === this) window._handleModalBack()">
        
        ${referencedCardsHtml}

        <!-- CENTER: The Giant 5x7 Card Layout (Pinned to top on mobile) -->
        <div class="flex items-center justify-center pointer-events-auto shrink-0 z-10 relative mt-2 md:mt-0 max-w-[100vw]">
          ${cardHtml}
        </div>

        <!-- RIGHT COLUMN: Recursive Glossary Bubbles -->
        <!-- On mobile: min-h-0 allows flex-1 to shrink and scroll internally instead of expanding the screen -->
        <div class="w-full max-w-full md:w-[350px] flex flex-col flex-1 min-h-0 pointer-events-auto shrink-0 z-0 px-2 sm:px-0" onclick="if(event.target === this) window._handleModalBack()">
          
          <!-- Fixed Sticky Header -->
          <div class="flex justify-between items-center mb-2 md:mb-3 pb-2 border-b border-slate-700/50 shrink-0 bg-transparent px-2 md:px-0">
             <span class="text-xs font-black text-slate-400 uppercase tracking-widest">Glossary</span>
             <label class="relative inline-flex items-center cursor-pointer" title="Toggle System Definitions">
               <input type="checkbox" id="glossary-toggle-chk" onchange="window._toggleGlossaryMode()" class="sr-only peer" ${localStorage.getItem('henchies_glossary_mode') !== 'essentials' ? 'checked' : ''}>
               <div class="w-8 h-4 bg-slate-700 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-slate-300 after:border after:rounded-full after:h-3 after:w-3 after:transition-all peer-checked:bg-emerald-500"></div>
               <span id="glossary-toggle-label" class="ml-2 text-[10px] font-bold text-slate-300 whitespace-nowrap">Full Glossary</span>
             </label>
          </div>
          
          <!-- Scrollable Items List (Takes remaining height) -->
          <div class="flex-1 overflow-y-auto minimal-scrollbar md:pr-2 pb-4 w-full" onclick="if(event.target === this) window._handleModalBack()">
            ${glossaryAbilities.length > 0 ? `
              <div class="flex flex-col gap-2.5 md:gap-3 w-full">
                ${glossaryAbilities.map(a => {
    const isSystem = a.id && a.id.startsWith('sys_');
    const displayStyle = localStorage.getItem('henchies_glossary_mode') === 'essentials' && isSystem ? 'none' : 'flex';
    const formattedDesc = formatAbilityDescription(a, allAbilitiesRegistry);
    const triggerText = formatGlossaryTrigger(a);
    const costBadge = !isSystem ? formatAbilityCostBadge(a.cost, a.tribe || a.cost?.tribe || cardOrUnit.tribe) : '';
    return `
                  <div class="glossary-item bg-slate-900/90 backdrop-blur-md p-3 md:p-4 rounded-xl border border-slate-700 shadow-xl flex-col gap-1.5 transform transition-transform hover:scale-[1.02] w-full" data-is-system="${isSystem}" style="display: ${displayStyle};">
                    <div class="flex items-center gap-2 border-b border-slate-700/50 pb-1 md:pb-1.5">
                        <div class="font-black text-fuchsia-300 text-xs md:text-sm drop-shadow-md truncate">${a.name || a.abilityId || a.id}</div>
                        ${costBadge ? `<div class="shrink-0 flex items-center text-xs md:text-sm">${costBadge}</div>` : ''}
                    </div>
                    <div class="text-slate-200 text-[11px] md:text-xs leading-snug break-words">${triggerText ? `<span class="font-black uppercase text-amber-300 mr-1">${triggerText}:</span>` : ''}${formattedDesc}</div>
                  </div>
                `}).join('')}
              </div>
            ` : ''}
          </div>
        </div>

      </div>
    `;
  modal.classList.remove('hidden');
}

export function renderHistorySlider(container, historyLog, currentStep, onStepChange, label = "Replay Scrub:") {
  if (!container) return;

  container.innerHTML = `
    <div class="flex items-center gap-3 bg-slate-900/90 border border-slate-700/80 rounded-xl px-4 py-2 shadow-xl backdrop-blur-md">
      <span class="text-xs font-black text-amber-400 uppercase tracking-wider">${label}</span>
      <input 
        type="range" 
        min="0" 
        max="${Math.max(0, historyLog.length - 1)}" 
        value="${currentStep}" 
        onchange="${onStepChange}(this.value)"
        class="w-full h-2 bg-slate-700 rounded-lg appearance-none cursor-pointer accent-amber-500"
      />
      <span class="text-xs text-slate-300 font-mono font-bold whitespace-nowrap">${currentStep} / ${Math.max(0, historyLog.length - 1)}</span>
    </div>
  `;
}

export function renderJSONPreview(containerId, jsonObject, copyCallbackName, title = "Data Structure Preview") {
  const container = document.getElementById(containerId);
  if (!container) return;

  const safeJson = JSON.stringify(jsonObject, null, 2)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  container.innerHTML = `
      <div class="glass-panel rounded-2xl p-4 flex flex-col gap-2 shadow-2xl border border-slate-800 w-full h-full relative flex-1">
        <div class="flex justify-between items-center border-b border-slate-800 pb-1 shrink-0">
          <h2 class="text-[10px] font-black text-slate-400 uppercase tracking-wider">
            ${title}
          </h2>
          <button type="button" onclick="window.${copyCallbackName}()" class="text-[10px] bg-slate-800 hover:bg-slate-700 text-slate-300 px-2 py-0.5 rounded transition shadow font-bold border border-slate-600">
            📋 Copy JSON
          </button>
        </div>
        <div class="flex-1 w-full overflow-y-auto minimal-scrollbar bg-slate-950/80 rounded-lg border border-slate-900 shadow-inner p-3 relative">
            <pre id="${containerId}-pre" class="text-[10px] text-cyan-400 font-mono m-0 leading-tight w-full break-all whitespace-pre-wrap selection:bg-cyan-900/50">${safeJson}</pre>
        </div>
      </div>
    `;
}

export function openJSONImportModal(onImport) {
  let modal = document.getElementById('json-import-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'json-import-modal';
    modal.className = 'fixed inset-0 z-[120] bg-black/60 backdrop-blur-md flex items-center justify-center p-4';
    document.body.appendChild(modal);
  }

  modal.innerHTML = `
  <div class="glass-panel rounded-2xl p-6 shadow-2xl border border-slate-700 max-w-lg w-full flex flex-col gap-4 relative">
    <div class="flex justify-between items-center border-b border-slate-800 pb-2">
      <h3 class="text-lg font-black text-emerald-400 uppercase tracking-wider">📥 Import JSON</h3>
      <button onclick="document.getElementById('json-import-modal').classList.add('hidden')" class="text-slate-400 hover:text-white font-bold text-xl leading-none">&times;</button>
    </div>
    <p class="text-xs text-slate-400">Paste your JSON data below to import it into the editor. It will be loaded as an unsaved draft.</p>
    <textarea id="import-json-textarea" rows="10" class="bg-slate-900 border border-slate-700 p-2 rounded text-emerald-300 font-mono text-[10px] w-full focus:outline-none focus:border-emerald-500 custom-scrollbar" placeholder="{...}"></textarea>
    <div class="flex justify-end gap-3 mt-2">
      <button onclick="document.getElementById('json-import-modal').classList.add('hidden')" class="bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-bold px-4 py-2 rounded transition">Cancel</button>
      <button id="confirm-import-btn" class="bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold px-4 py-2 rounded shadow transition">Import Data</button>
    </div>
  </div>
`;
  modal.classList.remove('hidden');

  document.getElementById('confirm-import-btn').onclick = () => {
    const val = document.getElementById('import-json-textarea').value;
    try {
      const parsed = JSON.parse(val);
      onImport(parsed);
      modal.classList.add('hidden');
    } catch (e) {
      console.error("Failed to parse JSON for import", e);
      showToast("Invalid JSON data.", "error");
    }
  };
}

export function showToast(message, type = 'info') {
  let container = document.getElementById('toast-container');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toast-container';
    container.className = 'fixed top-20 left-1/2 -translate-x-1/2 z-[150] flex flex-col gap-2 pointer-events-none max-w-md w-full px-4 items-center';
    document.body.appendChild(container);
  }

  const toast = document.createElement('div');
  const bgColors = {
    success: 'bg-emerald-600 text-white',
    error: 'bg-red-600 text-white',
    info: 'bg-cyan-600 text-white',
    warning: 'bg-amber-600 text-black'
  };
  const colorClass = bgColors[type] || bgColors.info;
  toast.className = `${colorClass} px-4 py-2 rounded-xl shadow-2xl text-xs font-bold pointer-events-auto transition-all duration-300 z-[150] opacity-0 translate-y-[-1rem]`;
  toast.innerText = message;
  container.appendChild(toast);

  // Animate in
  setTimeout(() => {
    toast.style.opacity = '1';
    toast.style.transform = 'translateY(0)';
  }, 10);

  // Animate out and remove
  setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(-1rem)';
    setTimeout(() => toast.remove(), 300);
  }, 3000);
}