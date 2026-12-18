// filepath: src/studio/card/state.js

/**
 * Global UI State Store for the Card Studio.
 * Centralizes variables so modules can read/write without circular dependencies.
 */
export const CardState = {
    allCards: [],
    allAbilities: [],
    allAbilitiesRegistry: [],
    customTribes: [],
    currentEditingId: null,
    currentAbilities: [],
    draggedAbilityIndex: null,

    // Version history & historical read-only state
    latestVersion: 1,
    viewingVersion: 1,
    isReadOnlyVersion: false,
    cardVersionsCache: {},
    activeVersionAbilitySnapshots: null
};