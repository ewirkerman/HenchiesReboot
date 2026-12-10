export const AI_PROFILES = {
  AGGRO: { hpWeight: 25, oppHpWeight: 25, selfHpWeight: 8, boardWeight: 3, handWeight: 1, equatorWeight: 2, resourceWeight: 3 },
  CONTROL: { hpWeight: 5, oppHpWeight: 5, selfHpWeight: 10, boardWeight: 15, handWeight: 8, equatorWeight: 6, resourceWeight: 10 },
  BALANCED: { hpWeight: 10, oppHpWeight: 10, selfHpWeight: 10, boardWeight: 6, handWeight: 4, equatorWeight: 4, resourceWeight: 6 }
};

export function getProfileHpWeights(profile) {
  const oppHpWeight = profile?.oppHpWeight ?? profile?.hpWeight ?? 0;
  const selfHpWeight = profile?.selfHpWeight ?? profile?.hpWeight ?? 0;
  // Continuous higher valuation per HP once at or below 8 HP so all profiles
  // (including CONTROL and BALANCED) prioritize survival in lethal / burn range
  // and pivot cleanly to closing pressure once the opponent is at or below 8 HP.
  const dangerSelfHpWeight = selfHpWeight * 2;
  const dangerOppHpWeight = oppHpWeight > 0 ? Math.max(oppHpWeight * 2, 12) : 0;
  return { oppHpWeight, dangerOppHpWeight, selfHpWeight, dangerSelfHpWeight };
}

export function scoreSelfHealth(hp, baseWeight, dangerWeight) {
  const safeHp = Math.max(0, hp);
  const lowBand = Math.min(safeHp, 8);
  const highBand = Math.max(0, safeHp - 8);
  return (lowBand * dangerWeight) + (highBand * baseWeight);
}

export function scoreOppHealth(hp, baseWeight, dangerWeight) {
  const safeHp = Math.max(0, hp);
  const lowBand = Math.min(safeHp, 8);
  const highBand = Math.max(0, safeHp - 8);
  return (lowBand * dangerWeight) + (highBand * baseWeight);
}

export const BAD_PASSIVE_FLAGS = new Set([
  'BLOCK_ACT',
  'BLOCK_RETALIATE',
  'STRIKE_SLOW',
  'BLOCK_AVATAR_TARGET',
  'BLOCK_TARGET_AVATAR'
]);

export const GOOD_PASSIVE_FLAGS = new Set([
  'BLOCK_TARGETING',
  'STRIKE_FAST'
]);

export const PLAY_ONLY_TRIGGERS = new Set([
  'PLAY',
  'PLAY_OPTIONAL',
  'ON_PLAY',
  'ON_PLAYED',
  'ON_BE_PLAYED',
  'ON_PLAY_OPTIONAL',
  'MODIFY_PLAY',
  'WOULD_PLAY',
  'WOULD_BE_PLAYED',
  'WOULD_PLAY_OPTIONAL'
]);

export const ENTRY_ONLY_PERSONAL_TRIGGERS = new Set([
  'FIELD',
  'BE_FIELDED',
  'ON_FIELD',
  'ON_BE_FIELDED',
  'WOULD_FIELD',
  'WOULD_BE_FIELDED',
  'MODIFY_FIELD',
  'MODIFY_BE_FIELDED',
  'BE_SUMMONED',
  'ON_BE_SUMMONED',
  'WOULD_BE_SUMMONED',
  'MODIFY_BE_SUMMONED'
]);

export const ATTACK_SELF_BUFF_TRIGGERS = new Set([
  'ATTACK',
  'WOULD_ATTACK',
  'MODIFY_ATTACK',
  'ON_ATTACK'
]);

export const PERSONAL_BE_ATTACKED_TRIGGERS = new Set([
  'BE_ATTACKED',
  'ON_BE_ATTACKED',
  'WOULD_BE_ATTACKED',
  'MODIFY_BE_ATTACKED'
]);

export const DEFAULT_PLAY_TRIGGERS = new Set([
  'PLAY',
  'ON_PLAY',
  'ON_BE_PLAYED',
  'PLAYED',
  'MODIFY_PLAY',
  'WOULD_PLAY',
  'WOULD_BE_PLAYED'
]);

export const SELF_DESTRUCT_PAYLOADS = new Set([
  'SACRIFICE',
  'DESTROY',
  'KILL',
  'BANISH'
]);

export const NON_RESOURCE_ABILITY_COST_KEYS = new Set([
  'power',
  'readinessCost',
  'escalates',
  'freeAction',
  'reuseIgnoresReadiness',
  'requiresNoReadiness',
  'tribe'
]);

export const COMBAT_TRIGGER_REGEX = /(WOULD|MODIFY|ON)_(ATTACK|BE_ATTACKED|HIT|BE_HIT)/i;

// Exact ACTION_MANIFEST payload sets (from src/engine/actions/core.js & action_index.js)
export const DAMAGE_ACTION_TYPES = new Set([
  'DEAL_DAMAGE',
  'HIT',
  'ATTACK'
]);

export const HARD_BAD_ACTION_TYPES = new Set([
  'KILL',
  'TRASH',
  'BANISH',
  'DISCARD',
  'DISCARD_CARD',
  'MILL',
  'UNFIELD',
  'RETURN',
  'UNATTACH',
  'REBEL'
]);

export const SOFT_BAD_ACTION_TYPES = new Set([
  'BLOCK_ACT',
  'BLOCK_ATTACK',
  'BLOCK_RETALIATE',
  'REMOVE_ABILITY',
  'CANCEL_EVENT',
  'SHUFFLE',
  'DONATE'
]);

export const GOOD_ACTION_TYPES = new Set([
  'HEAL',
  'RECOVER',
  'REVIVE',
  'FIELD',
  'PLAY',
  'SUMMON',
  'DRAW_CARD',
  'HARVEST',
  'ATTACH',
  'BLOCK_TARGETING'
]);
