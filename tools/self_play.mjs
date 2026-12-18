/**
 * Headless Node AI-vs-AI self-play runner for Henchies 2.
 *
 * Loads exported catalogs (`./llm_abilities_export.json`, `./llm_cards_export.json`),
 * runs one or more deterministic matches between two MinimaxAI instances, writes
 * a concise Markdown digest designed for LLM strategic & algorithmic review, and
 * optionally uploads version-pinned `match_records` to Firestore (`--upload-records`).
 *
 * Example usage (from project root):
 *   node scripts/self_play.mjs --config ./scripts/self_play.config.json
 *   node scripts/self_play.mjs --config ./scripts/self_play.config.json --games 8 --seed 99 --upload-records
 *   node scripts/self_play.mjs --games 2 --budget 500 --seed 42
 *   node scripts/self_play.mjs --games 8 --workers 4 --budget 400 --seed 100 --upload-records
 *   node scripts/self_play.mjs --p1-profile AGGRO --p2-profile CONTROL --p1-avatar Megatonne --p2-avatar Harmonia
 *   node scripts/self_play.mjs --p1-deck ./decks/robot.json --p2-deck ./decks/mythic.json --out ./report.md
 *   node scripts/self_play.mjs --p1-player Alice --p1-deck-name "Robot Rush" --p2-player Bob
 *   node scripts/self_play.mjs --list-decks Alice
 * Player names are resolved to account UIDs before querying saved decks.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  Worker,
  isMainThread,
  parentPort,
  workerData
} from 'worker_threads';
import {
  GameEngine,
  LINES,
  getAvatar,
  getOwnerId,
  hasEngineFlag,
  instantiateEntity
} from '../src/engine/index.js';
import { initGame, joinGame } from '../src/engine/state.js';
import {
  startTurn,
  endTurn,
  executeSacrificeDecision
} from '../src/engine/flow.js';
import { captureInitialDecksSnapshot, buildMatchRecord } from '../src/match_records.js';
import { MinimaxAI, evaluateStateWithProfile } from '../src/ai/minimax_ai.js';
import { getFreeActionKey } from '../src/ai/base.js';
import {
  nowMs,
  isPlayerDead,
  getUnitReadiness,
  formatSigned
} from '../src/ai/minimax/state_utils.js';
import {
  formatMoveDescription,
  formatExpectedMinReply
} from '../src/ai/minimax/logger.js';
import {
  extractPrincipalVariation,
  isMaxLeafVerified
} from '../src/ai/minimax/tree.js';
import { fileURLToPath } from 'url';

// ============================================================================
// Configuration Loading, CLI Argument Parsing & Seeded PRNG
// ============================================================================

const FIREBASE_CONFIG = {
  apiKey: 'AIzaSyACHtGdXLq9TNZZchfrx46pUQcGb6ndtAI',
  projectId: 'henchies-reboot'
};

const DEFAULT_ARGS = {
  config: null,
  games: 1,
  workers: 0, // 0 = auto (uses available CPU cores - 1 when games > 1)
  seed: 1337,
  budget: 500,
  maxTurns: 25,
  maxActionsPerTurn: 30,
  p1Profile: 'BALANCED',
  p2Profile: 'BALANCED',
  p1Difficulty: 'HARD',
  p2Difficulty: 'HARD',
  p1Avatar: null,
  p2Avatar: null,
  p1Deck: null,
  p2Deck: null,
  p1Player: null,
  p2Player: null,
  p1DeckName: null,
  p2DeckName: null,
  p1AiOptions: {},
  p2AiOptions: {},
  listDecks: null,
  abilities: './llm_abilities_export.json',
  cards: './llm_cards_export.json',
  out: './self_play_report.md',
  deckSize: 30,
  uploadRecords: false
};

/**
 * Loads and normalizes a JSON config file.
 * Supports both nested `p1` / `p2` blocks and flat keys (e.g. `p1Profile`).
 */
export function loadConfigFile(configPath) {
  const resolved = path.resolve(configPath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Config file not found: ${resolved}`);
  }

  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    throw new Error(`Failed to parse JSON config "${resolved}": ${err.message}`);
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Config file "${resolved}" must contain a top-level JSON object.`);
  }

  const normalized = {};
  const setIfDefined = (key, value) => {
    if (value !== undefined) normalized[key] = value;
  };

  setIfDefined('games', raw.games);
  setIfDefined('workers', raw.workers ?? raw.concurrency);
  setIfDefined('seed', raw.seed);
  setIfDefined('budget', raw.budget);
  setIfDefined('maxTurns', raw.maxTurns);
  setIfDefined('maxActionsPerTurn', raw.maxActionsPerTurn);
  setIfDefined('deckSize', raw.deckSize);
  setIfDefined('abilities', raw.abilities);
  setIfDefined('cards', raw.cards);
  setIfDefined('out', raw.out);
  setIfDefined('listDecks', raw.listDecks);
  setIfDefined('uploadRecords', raw.uploadRecords);

  // Flat player keys (optional)
  setIfDefined('p1Profile', raw.p1Profile);
  setIfDefined('p2Profile', raw.p2Profile);
  setIfDefined('p1Difficulty', raw.p1Difficulty);
  setIfDefined('p2Difficulty', raw.p2Difficulty);
  setIfDefined('p1Avatar', raw.p1Avatar);
  setIfDefined('p2Avatar', raw.p2Avatar);
  setIfDefined('p1Deck', raw.p1Deck);
  setIfDefined('p2Deck', raw.p2Deck);
  setIfDefined('p1Player', raw.p1Player);
  setIfDefined('p2Player', raw.p2Player);
  setIfDefined('p1DeckName', raw.p1DeckName);
  setIfDefined('p2DeckName', raw.p2DeckName);
  setIfDefined('p1AiOptions', raw.p1AiOptions);
  setIfDefined('p2AiOptions', raw.p2AiOptions);

  // With a player, nested `deck` names a Firestore deck; otherwise it is a file path.
  for (const prefix of ['p1', 'p2']) {
    const block = raw[prefix];
    if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
    setIfDefined(`${prefix}Profile`, block.profile);
    setIfDefined(`${prefix}Difficulty`, block.difficulty);
    setIfDefined(`${prefix}Avatar`, block.avatar);
    setIfDefined(`${prefix}Player`, block.player);
    if (block.player && block.deckName === undefined) {
      setIfDefined(`${prefix}DeckName`, block.deck);
    } else {
      setIfDefined(`${prefix}Deck`, block.deck);
      setIfDefined(`${prefix}DeckName`, block.deckName);
    }
    if (block.aiOptions && typeof block.aiOptions === 'object' && !Array.isArray(block.aiOptions)) {
      normalized[`${prefix}AiOptions`] = {
        ...(normalized[`${prefix}AiOptions`] || {}),
        ...block.aiOptions
      };
    }
  }

  return normalized;
}

/**
 * Parses CLI flags, loads `--config` if specified, and merges with precedence:
 *   DEFAULT_ARGS < config file < explicit CLI flags
 */
function parseArgs(argv) {
  let configPath = null;
  const cliOverrides = {};

  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (!flag.startsWith('-')) continue;
    switch (flag) {
      case '--config':
      case '-c': configPath = next; i++; break;
      case '--games': cliOverrides.games = Number(next); i++; break;
      case '--workers':
      case '--concurrency': cliOverrides.workers = Number(next); i++; break;
      case '--seed': cliOverrides.seed = Number(next); i++; break;
      case '--budget': cliOverrides.budget = Number(next); i++; break;
      case '--max-turns': cliOverrides.maxTurns = Number(next); i++; break;
      case '--max-actions-per-turn': cliOverrides.maxActionsPerTurn = Number(next); i++; break;
      case '--p1-profile': cliOverrides.p1Profile = next; i++; break;
      case '--p2-profile': cliOverrides.p2Profile = next; i++; break;
      case '--p1-difficulty': cliOverrides.p1Difficulty = next; i++; break;
      case '--p2-difficulty': cliOverrides.p2Difficulty = next; i++; break;
      case '--p1-avatar': cliOverrides.p1Avatar = next; i++; break;
      case '--p2-avatar': cliOverrides.p2Avatar = next; i++; break;
      case '--p1-deck': cliOverrides.p1Deck = next; i++; break;
      case '--p2-deck': cliOverrides.p2Deck = next; i++; break;
      case '--p1-player': cliOverrides.p1Player = next; i++; break;
      case '--p2-player': cliOverrides.p2Player = next; i++; break;
      case '--p1-deck-name': cliOverrides.p1DeckName = next; i++; break;
      case '--p2-deck-name': cliOverrides.p2DeckName = next; i++; break;
      case '--list-decks': cliOverrides.listDecks = next; i++; break;
      case '--abilities': cliOverrides.abilities = next; i++; break;
      case '--cards': cliOverrides.cards = next; i++; break;
      case '--out': cliOverrides.out = next; i++; break;
      case '--deck-size': cliOverrides.deckSize = Number(next); i++; break;
      case '--upload-records':
        if (next && !next.startsWith('-')) {
          cliOverrides.uploadRecords = next !== 'false' && next !== '0';
          i++;
        } else {
          cliOverrides.uploadRecords = true;
        }
        break;
      case '--no-upload-records':
        cliOverrides.uploadRecords = false;
        break;
      default: break;
    }
  }

  const fileConfig = configPath ? loadConfigFile(configPath) : {};
  const merged = {
    ...DEFAULT_ARGS,
    ...fileConfig,
    ...cliOverrides,
    config: configPath
  };

  // Coerce & clamp final values safely
  merged.games = Math.max(1, Number(merged.games) || DEFAULT_ARGS.games);
  merged.workers = Math.max(0, Number(merged.workers) || 0);
  merged.seed = Number.isFinite(Number(merged.seed)) ? Number(merged.seed) : DEFAULT_ARGS.seed;
  merged.budget = Math.max(50, Number(merged.budget) || DEFAULT_ARGS.budget);
  merged.maxTurns = Math.max(1, Number(merged.maxTurns) || DEFAULT_ARGS.maxTurns);
  merged.maxActionsPerTurn = Math.max(1, Number(merged.maxActionsPerTurn) || DEFAULT_ARGS.maxActionsPerTurn);
  merged.deckSize = Math.max(10, Number(merged.deckSize) || DEFAULT_ARGS.deckSize);
  merged.p1Profile = String(merged.p1Profile || 'BALANCED').toUpperCase();
  merged.p2Profile = String(merged.p2Profile || 'BALANCED').toUpperCase();
  merged.p1Difficulty = String(merged.p1Difficulty || 'HARD').toUpperCase();
  merged.p2Difficulty = String(merged.p2Difficulty || 'HARD').toUpperCase();
  merged.p1AiOptions = (merged.p1AiOptions && typeof merged.p1AiOptions === 'object') ? merged.p1AiOptions : {};
  merged.p2AiOptions = (merged.p2AiOptions && typeof merged.p2AiOptions === 'object') ? merged.p2AiOptions : {};
  merged.uploadRecords = Boolean(merged.uploadRecords);

  return merged;
}

// ============================================================================
// Firestore REST Client (mirrors extract_abilities.mjs & firebase.js)
// ============================================================================

function mapFirestoreValue(value) {
  if (!value) return null;
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.integerValue !== undefined) return parseInt(value.integerValue, 10);
  if (value.doubleValue !== undefined) return parseFloat(value.doubleValue);
  if (value.booleanValue !== undefined) return value.booleanValue;
  if (value.nullValue !== undefined) return null;
  if (value.mapValue !== undefined) return mapFirestoreDocument(value.mapValue.fields);
  if (value.arrayValue !== undefined) {
    return (value.arrayValue.values || []).map(mapFirestoreValue);
  }
  return value;
}

function mapFirestoreDocument(fields) {
  if (!fields) return {};
  const obj = {};
  for (const key in fields) {
    obj[key] = mapFirestoreValue(fields[key]);
  }
  return obj;
}

/**
 * Serializes a plain JS value into Firestore REST typed Value format.
 */
export function toFirestoreValue(val) {
  if (val === null || val === undefined) return { nullValue: null };
  if (typeof val === 'boolean') return { booleanValue: val };
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return { nullValue: null };
    return Number.isInteger(val)
      ? { integerValue: String(val) }
      : { doubleValue: val };
  }
  if (typeof val === 'string') return { stringValue: val };
  if (Array.isArray(val)) {
    return {
      arrayValue: {
        values: val.filter((v) => v !== undefined).map(toFirestoreValue)
      }
    };
  }
  if (typeof val === 'object') {
    return {
      mapValue: {
        fields: toFirestoreFields(val)
      }
    };
  }
  return { stringValue: String(val) };
}

export function toFirestoreFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (v === undefined) continue;
    fields[k] = toFirestoreValue(v);
  }
  return fields;
}

/**
 * Batch-uploads completed self-play `match_records` documents to Firestore via REST `:commit`.
 */
export async function uploadMatchRecordsToFirestore(records, idToken) {
  const validRecords = (records || []).filter((r) => r && r.gameId);
  if (validRecords.length === 0) return 0;

  const commitUrl = `https://firestore.googleapis.com/v1/projects/${FIREBASE_CONFIG.projectId}/databases/(default)/documents:commit`;
  const batchSize = 200; // Firestore REST commit limit is 500 writes per request
  let uploadedCount = 0;

  for (let i = 0; i < validRecords.length; i += batchSize) {
    const chunk = validRecords.slice(i, i + batchSize);
    const writes = chunk.map((rec) => ({
      update: {
        name: `projects/${FIREBASE_CONFIG.projectId}/databases/(default)/documents/match_records/${encodeURIComponent(rec.gameId)}`,
        fields: toFirestoreFields(rec)
      }
    }));

    const res = await fetch(commitUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ writes })
    });

    const data = await res.json();
    if (!res.ok || data?.error) {
      throw new Error(`Firestore match_records batch upload failed: ${data?.error?.message || res.statusText}`);
    }
    uploadedCount += chunk.length;
  }

  return uploadedCount;
}

async function authenticateFirebaseAnonymously() {
  const url = `https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=${FIREBASE_CONFIG.apiKey}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ returnSecureToken: true })
  });
  const data = await res.json();
  if (data.error) {
    throw new Error(`Firebase Anonymous Auth failed: ${data.error.message}`);
  }
  return data.idToken;
}

export async function fetchUserIdentityFromFirestore(username, idToken) {
  const requestedUsername = typeof username === 'string' ? username.trim() : '';
  if (!requestedUsername) {
    throw new Error('A username is required to look up a Firestore account.');
  }

  const usernameKey = requestedUsername.toLowerCase();
  const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_CONFIG.projectId}/databases/(default)/documents/usernameClaims/${encodeURIComponent(usernameKey)}`;
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${idToken}` }
  });
  const data = await res.json();
  if (res.status === 404 || data?.error?.status === 'NOT_FOUND') return null;
  if (!res.ok || data?.error) {
    throw new Error(`Firestore username lookup failed: ${data?.error?.message || res.statusText}`);
  }

  const identity = mapFirestoreDocument(data.fields);
  if (!identity.uid) {
    throw new Error(`Firestore username claim for "${requestedUsername}" has no account UID.`);
  }
  return {
    uid: identity.uid,
    username: identity.username || requestedUsername
  };
}

async function queryUserDecksFromFirestore(fieldPath, value, idToken) {
  const url = `https://firestore.googleapis.com/v1/projects/${FIREBASE_CONFIG.projectId}/databases/(default)/documents:runQuery`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${idToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      structuredQuery: {
        from: [{ collectionId: 'custom_decks' }],
        where: {
          fieldFilter: {
            field: { fieldPath },
            op: 'EQUAL',
            value: { stringValue: value }
          }
        }
      }
    })
  });

  const rows = await res.json();
  if (!res.ok || rows?.error) {
    throw new Error(`Firestore deck query failed: ${rows?.error?.message || res.statusText}`);
  }
  if (!Array.isArray(rows)) return [];
  return rows;
}

export async function fetchUserDecksFromFirestore(username, ownerUid, idToken) {
  const [ownedRows, usernameRows] = await Promise.all([
    ownerUid ? queryUserDecksFromFirestore('ownerUid', ownerUid, idToken) : [],
    queryUserDecksFromFirestore('username', username, idToken)
  ]);

  const decks = [];
  const seenDocuments = new Set();
  const candidates = [
    ...ownedRows.map((row) => ({ row, isUsernameQuery: false })),
    ...usernameRows.map((row) => ({ row, isUsernameQuery: true }))
  ];
  for (const { row, isUsernameQuery } of candidates) {
    if (!row?.document?.fields) continue;
    const parsed = mapFirestoreDocument(row.document.fields);
    const documentKey = row.document.name || `${parsed.username}/${parsed.deckName}`;
    if (
      parsed.deckName &&
      Array.isArray(parsed.deckData) &&
      (!isUsernameQuery || !parsed.ownerUid || parsed.ownerUid === ownerUid) &&
      !seenDocuments.has(documentKey)
    ) {
      decks.push(parsed);
      seenDocuments.add(documentKey);
    }
  }
  // Most recently updated first
  decks.sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
  return decks;
}

function buildDeckFromDeckData(deckData, cardCatalog, label = 'deck') {
  const cards = [];
  const missing = [];
  for (const entry of deckData || []) {
    const query = typeof entry === 'string' ? entry : (entry?.id || entry?.name);
    const found = findCardByNameOrId(cardCatalog, query);
    if (!found) {
      missing.push(String(query));
      continue;
    }
    cards.push(found);
  }
  if (missing.length > 0) {
    throw new Error(
      `Deck "${label}" is missing ${missing.length} card(s) from llm_cards_export.json: ${missing.slice(0, 5).join(', ')}`
    );
  }
  return cards;
}

export function selectDeckByName(userDecks, deckName) {
  if (!Array.isArray(userDecks) || userDecks.length === 0) return null;

  const target = typeof deckName === 'string' ? deckName.trim().toLowerCase() : '';
  if (!target) {
    return userDecks.find((deck) => deck.deckData?.length === 41) || userDecks[0];
  }

  const exactMatch = userDecks.find((deck) => (
    String(deck.deckName || '').trim().toLowerCase() === target
  ));
  if (exactMatch) return exactMatch;

  return userDecks.find((deck) => (
    String(deck.deckName || '').trim().toLowerCase().includes(target)
  )) || null;
}

async function resolvePlayerDeckFromFirestore(username, deckName, cardCatalog, authCache, deckCache) {
  if (!authCache.token) {
    authCache.token = await authenticateFirebaseAnonymously();
  }
  const identity = await fetchUserIdentityFromFirestore(username, authCache.token);
  const canonicalUsername = identity?.username || username.trim();
  const ownerUid = identity?.uid || null;
  const deckCacheKey = ownerUid || canonicalUsername.toLowerCase();
  if (!deckCache.has(deckCacheKey)) {
    deckCache.set(
      deckCacheKey,
      await fetchUserDecksFromFirestore(canonicalUsername, ownerUid, authCache.token)
    );
  }
  const userDecks = deckCache.get(deckCacheKey);
  if (userDecks.length === 0) {
    throw new Error(`No decks found in Firestore custom_decks for player "${username}".`);
  }

  let chosen = null;
  if (deckName) {
    chosen = selectDeckByName(userDecks, deckName);
    if (!chosen) {
      const names = userDecks.map((d) => `"${d.deckName}" (${d.deckData.length} cards)`).join(', ');
      throw new Error(
        `Deck "${deckName}" not found for player "${username}". Available: ${names}`
      );
    }
  } else {
    chosen = selectDeckByName(userDecks, null);
  }

  const cards = buildDeckFromDeckData(chosen.deckData, cardCatalog, `${canonicalUsername}/${chosen.deckName}`);
  return {
    deckName: chosen.deckName,
    username: canonicalUsername,
    cards,
    availableCount: userDecks.length
  };
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ============================================================================
// Catalog Loading & Deck Construction
// ============================================================================

function normalizeTribeSlug(rawTribe) {
  return String(rawTribe || '').trim().replace(/^tribe_/i, '').toLowerCase();
}

function loadCatalogs(abilitiesPath, cardsPath) {
  const rawAbilities = JSON.parse(fs.readFileSync(path.resolve(abilitiesPath), 'utf8'));
  const abilityCatalog = rawAbilities.map((entry) => (entry && entry.input ? entry.input : entry));

  const cardCatalog = JSON.parse(fs.readFileSync(path.resolve(cardsPath), 'utf8'));

  // Build canonical tribeCatalog keyed by normalized tribe slug so mixed raw strings
  // (e.g. "Undead" and "tribe_undead") collapse to a single canonical `tribe_<slug>` entry.
  const tribeMap = new Map();
  for (const card of cardCatalog) {
    if (!card?.tribe) continue;
    const raw = String(card.tribe).trim();
    const cleanLower = normalizeTribeSlug(raw);
    if (!cleanLower) continue;

    const canonicalName = cleanLower
      .split('_')
      .map((w) => (w ? w.charAt(0).toUpperCase() + w.slice(1) : ''))
      .join(' ');
    const isNeutral = cleanLower === 'carnie' || cleanLower === 'generic';
    const canonicalId = isNeutral
      ? canonicalName
      : (raw.toLowerCase().startsWith('tribe_') ? raw.toLowerCase() : `tribe_${cleanLower}`);

    const existing = tribeMap.get(cleanLower);
    if (!existing || (!existing.id.startsWith('tribe_') && canonicalId.startsWith('tribe_'))) {
      tribeMap.set(cleanLower, {
        id: canonicalId,
        name: canonicalName
      });
    }
  }
  const tribeCatalog = [...tribeMap.values()];

  return { abilityCatalog, cardCatalog, tribeCatalog };
}

function findCardByNameOrId(cardCatalog, query) {
  if (!query) return null;
  const q = String(query).trim().toLowerCase();
  return (
    cardCatalog.find((c) => String(c.id || '').toLowerCase() === q) ||
    cardCatalog.find((c) => String(c.name || '').trim().toLowerCase() === q) ||
    cardCatalog.find((c) => String(c.name || '').toLowerCase().includes(q)) ||
    null
  );
}

function isCollectibleCard(card) {
  if (!card || card.isToken || card.isDeleted) return false;
  if (card.collectible === false) return false;
  return true;
}

function isCarnieOrGeneric(tribe) {
  if (!tribe) return true;
  const t = normalizeTribeSlug(tribe);
  return !t || t === 'carnie' || t === 'generic';
}

function buildDeckFromFile(deckPath, cardCatalog) {
  const raw = JSON.parse(fs.readFileSync(path.resolve(deckPath), 'utf8'));
  const entries = Array.isArray(raw)
    ? raw
    : [raw.avatar, ...(raw.cards || [])].filter(Boolean);

  const cards = [];
  for (const entry of entries) {
    if (typeof entry === 'string') {
      const found = findCardByNameOrId(cardCatalog, entry);
      if (!found) throw new Error(`Card not found in catalog: "${entry}"`);
      cards.push(found);
    } else if (entry && typeof entry === 'object') {
      const count = Math.max(1, Number(entry.count) || 1);
      const found = findCardByNameOrId(cardCatalog, entry.id || entry.name);
      if (!found) throw new Error(`Card not found in catalog: ${JSON.stringify(entry)}`);
      for (let i = 0; i < count; i++) cards.push(found);
    }
  }
  return cards;
}

function buildAutoDeck(cardCatalog, avatarQuery, deckSize, rng, fallbackIndex = 0) {
  const avatars = cardCatalog.filter((c) => isCollectibleCard(c) && c.type === 'avatar');
  if (avatars.length === 0) {
    throw new Error('No avatar cards found in llm_cards_export.json');
  }

  let avatar = avatarQuery ? findCardByNameOrId(avatars, avatarQuery) : null;
  if (!avatar) {
    avatar = avatars[fallbackIndex % avatars.length];
  }

  const avatarTribe = normalizeTribeSlug(avatar.tribe);
  const nonAvatars = cardCatalog.filter((c) => isCollectibleCard(c) && c.type !== 'avatar');

  const tribePool = nonAvatars.filter((c) => normalizeTribeSlug(c.tribe) === avatarTribe);
  const neutralPool = nonAvatars.filter((c) => isCarnieOrGeneric(c.tribe));
  const combinedPool = [...tribePool, ...tribePool, ...neutralPool]; // weight toward tribal synergy
  const sourcePool = combinedPool.length > 0 ? combinedPool : nonAvatars;

  const deck = [avatar];
  const copyCounts = new Map();
  let guard = 0;

  while (deck.length < deckSize + 1 && guard < 5000) {
    guard++;
    const pick = sourcePool[Math.floor(rng() * sourcePool.length)];
    if (!pick) break;
    const key = pick.id || pick.name;
    const count = copyCounts.get(key) || 0;
    if (count >= 3 && sourcePool.length * 3 >= deckSize) continue;
    copyCounts.set(key, count + 1);
    deck.push(pick);
  }

  return deck;
}

function hydrateDeck(rawDeck, abilityCatalog, playerId) {
  return rawDeck.map((card) => {
    const inst = instantiateEntity(card, abilityCatalog, null, playerId);
    // Preserve card version metadata on hydrated entity for match_records snapshotting
    if (card.version !== undefined && inst.version === undefined) {
      inst.version = card.version;
    }
    // Remove pre-stamped instanceId so initGame/joinGame assigns canonical p1_/p2_ IDs
    delete inst.instanceId;
    return inst;
  });
}

function summarizeDeck(rawDeck) {
  const avatar = rawDeck.find((c) => c.type === 'avatar');
  const counts = new Map();
  for (const c of rawDeck) {
    if (c.type === 'avatar') continue;
    counts.set(c.name, (counts.get(c.name) || 0) + 1);
  }
  const list = [...counts.entries()]
    .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
    .map(([name, n]) => `${n}x ${name}`)
    .join(', ');
  return `Avatar: ${avatar?.name || 'None'} (${avatar?.tribe || 'Generic'}) | ${rawDeck.length - 1} cards: ${list}`;
}

// ============================================================================
// Compact State & Search Formatters
// ============================================================================

function formatResources(player) {
  if (!player?.resources) return 'none';
  return Object.entries(player.resources)
    .map(([k, v]) => `${k.replace(/^tribe_/, '')}:${v.current ?? 0}/${v.max ?? 0}`)
    .join(', ');
}

function formatBoardSide(player) {
  const parts = [];
  for (const line of LINES) {
    const units = (player?.lines?.[line] || []).filter((u) => u && u.type !== 'avatar');
    if (units.length === 0) continue;
    const uStr = units
      .map((u) => `${u.name}(${u.strength ?? 0}/${u.health ?? 0} R${getUnitReadiness(u)})`)
      .join(', ');
    parts.push(`${line}:[${uStr}]`);
  }
  return parts.length > 0 ? parts.join(' ') : '(empty)';
}

function formatEquator(state) {
  if (!Array.isArray(state.equator) || state.equator.length === 0) return '';
  return state.equator
    .map((e) => `${e.name}(${e.ownerId || getOwnerId(state, e) || '?'})`)
    .join(', ');
}

function summarizeTree(rootNode) {
  if (!rootNode) return { maxNodes: 0, maxDepth: 0, minRollouts: 0 };
  let maxNodes = 0;
  let maxDepth = 0;
  let minRollouts = 0;
  const stack = [rootNode];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.depth > 0) maxNodes++;
    if (node.depth > maxDepth) maxDepth = node.depth;
    if (node.passChild?.minRollouts) {
      minRollouts += node.passChild.minRollouts.filter((r) => r.complete).length;
    }
    for (const c of node.children || []) stack.push(c);
  }
  return { maxNodes, maxDepth, minRollouts };
}

function extractTopUntakenOnPass(rootNode, topN = 3) {
  if (!rootNode) return [];
  const passScore = rootNode.passChild ? rootNode.passChild.minimaxScore : rootNode.staticScore;
  const nodes = [];
  const stack = [...(rootNode.children || [])];
  while (stack.length > 0) {
    const n = stack.pop();
    if (!n) continue;
    const verified = isMaxLeafVerified(n, 'opp', 1);
    const score = (verified && n.passChild) ? n.passChild.minimaxScore : n.staticScore;
    nodes.push({ node: n, verified, score });
    for (const c of n.children || []) stack.push(c);
  }
  nodes.sort((a, b) => (Number(b.verified) - Number(a.verified)) || (b.score - a.score));
  return nodes.slice(0, topN).map(({ node, verified, score }) => {
    const pv = extractPrincipalVariation(rootNode, node);
    const line = pv.maxSteps.map((s) => formatMoveDescription(s.state, s.move)).join(' -> ') || 'PASS';
    const delta = verified ? formatSigned(score - passScore) : 'unverified';
    return `${line} (mm:${score.toFixed(1)}, ${delta} vs PASS)`;
  });
}

function hasReadyAttacker(state, playerId) {
  const player = state.players?.[playerId];
  if (!player?.lines) return false;
  for (const line of LINES) {
    for (const unit of player.lines[line] || []) {
      if (!unit || unit.type === 'avatar') continue;
      if (hasEngineFlag(state, unit, 'BLOCK_ATTACK')) continue;
      if ((unit.strength || 0) > 0 && getUnitReadiness(unit) >= 1) return true;
    }
  }
  return false;
}

// ============================================================================
// Single Match Runner
// ============================================================================

function runSingleGame(gameIndex, args, catalogs, preloadedDecks = {}, runId = 'SP_LOCAL') {
  const { abilityCatalog, cardCatalog, tribeCatalog } = catalogs;
  const gameSeed = (args.seed + (gameIndex * 7919)) >>> 0;
  const deckRng = mulberry32(gameSeed ^ 0x517CC1B7);
  const matchGameId = `${runId}_g${gameIndex + 1}`;

  const rawP1Deck = preloadedDecks.p1
    ? preloadedDecks.p1.cards
    : args.p1Deck
      ? buildDeckFromFile(args.p1Deck, cardCatalog)
      : buildAutoDeck(cardCatalog, args.p1Avatar, args.deckSize, deckRng, 0);
  const rawP2Deck = preloadedDecks.p2
    ? preloadedDecks.p2.cards
    : args.p2Deck
      ? buildDeckFromFile(args.p2Deck, cardCatalog)
      : buildAutoDeck(cardCatalog, args.p2Avatar, args.deckSize, deckRng, 1);

  const p1Deck = hydrateDeck(rawP1Deck, abilityCatalog, 'player1');
  const p2Deck = hydrateDeck(rawP2Deck, abilityCatalog, 'player2');

  const state = initGame(
    matchGameId,
    `AI_P1(${args.p1Profile})`,
    p1Deck,
    abilityCatalog,
    cardCatalog,
    tribeCatalog
  );
  state.rngSeed = gameSeed;
  joinGame(state, `AI_P2(${args.p2Profile})`, p2Deck);
  state.players.player1.isAI = true;
  state.players.player1.aiProfile = args.p1Profile;
  state.players.player1.aiDifficulty = args.p1Difficulty;
  state.players.player1.aiBudgetMs = Number(args.p1AiOptions?.timeBudgetMs) || args.budget;
  state.players.player2.isAI = true;
  state.players.player2.aiProfile = args.p2Profile;
  state.players.player2.aiDifficulty = args.p2Difficulty;
  state.players.player2.aiBudgetMs = Number(args.p2AiOptions?.timeBudgetMs) || args.budget;
  if (preloadedDecks.p1?.deckName) state.players.player1.deckId = preloadedDecks.p1.deckName;
  if (preloadedDecks.p2?.deckName) state.players.player2.deckId = preloadedDecks.p2.deckName;

  // Capture untouched starting decks before Turn 1 setup mutates zones
  const initialDecks = args.uploadRecords
    ? captureInitialDecksSnapshot(state, cardCatalog, abilityCatalog)
    : null;
  const matchStartedAt = Date.now();

  state.debugConfig = { suppressAll: true };
  state.isReconstructing = true; // Silence verbose engine console.log spam

  const ais = {
    player1: new MinimaxAI('player1', args.p1Profile, args.p1Difficulty, {
      debug: false,
      timeBudgetMs: args.budget,
      workerCount: 1,
      reuseTree: true,
      ...args.p1AiOptions
    }),
    player2: new MinimaxAI('player2', args.p2Profile, args.p2Difficulty, {
      debug: false,
      timeBudgetMs: args.budget,
      workerCount: 1,
      reuseTree: true,
      ...args.p2AiOptions
    })
  };

  // Suppress noisy console.trace('Emitting TURN_STARTING') inside flow.js during headless runs
  const origTrace = console.trace;
  const origInfo = console.info;
  console.trace = () => { };
  console.info = () => { };

  const lines = [];
  const anomalies = [];
  const metrics = {
    actions: 0,
    passes: 0,
    totalSearchMs: 0,
    unverifiedLeaders: 0,
    forcedLethalResists: 0,
    minDriftSamples: []
  };

  // Track each player's end-of-turn MIN prediction to compare against actual opponent turn
  const pendingPrediction = { player1: null, player2: null };
  const lastTurnActualMoves = { player1: [], player2: [] };

  try {
    startTurn(state, new GameEngine(state));

    while (
      state.status !== 'finished' &&
      !isPlayerDead(state, 'player1') &&
      !isPlayerDead(state, 'player2') &&
      state.turnNumber <= args.maxTurns
    ) {
      const pId = state.activePlayerId;
      const oppId = pId === 'player1' ? 'player2' : 'player1';
      const ai = ais[pId];
      ai.resetTurn();

      // Check MIN prediction accuracy from this player's previous turn
      if (pendingPrediction[pId]) {
        const pred = pendingPrediction[pId];
        const actualScore = evaluateStateWithProfile(state, pId, ai.profile, false).total;
        const drift = actualScore - pred.expectedPostMin;
        metrics.minDriftSamples.push(drift);
        const oppMovesStr = lastTurnActualMoves[oppId].length > 0
          ? lastTurnActualMoves[oppId].join(' -> ')
          : 'PASS';

        const driftFlag = Math.abs(drift) >= 40 ? ` [ANOMALY: MIN_DRIFT_${formatSigned(drift)}]` : '';
        if (driftFlag) anomalies.push(`T${state.turnNumber} ${pId}: MIN_DRIFT ${formatSigned(drift)}`);

        lines.push(
          `> **MIN Check (prev ${pId} T${pred.turn}):** Expected \`${pred.expectedPostMin.toFixed(1)}\` vs Actual \`${actualScore.toFixed(1)}\` (drift \`${formatSigned(drift)}\`)${driftFlag}  \n` +
          `> Actual ${oppId} turn: ${oppMovesStr}`
        );
        pendingPrediction[pId] = null;
      }

      const p = state.players[pId];
      const opp = state.players[oppId];
      const pHp = (getAvatar(state, pId) || (!p.setupComplete ? p.unplayedAvatar : null))?.health ?? 0;
      const oHp = (getAvatar(state, oppId) || (!opp.setupComplete ? opp.unplayedAvatar : null))?.health ?? 0;
      const handStr = (p.hand || []).map((c) => c.name).join(', ') || '(empty)';

      lines.push('');
      lines.push(
        `### T${state.turnNumber} ${pId} (${ai.profileKey}) | HP ${pHp}v${oHp} | Res: ${formatResources(p)} | Hand(${p.hand.length}): [${handStr}]`
      );
      const eqStr = formatEquator(state);
      lines.push(
        `- Board: Ally ${formatBoardSide(p)} | Enemy ${formatBoardSide(opp)}${eqStr ? ` | Eq: [${eqStr}]` : ''}`
      );

      // 1. Sacrifice Phase
      if (state.turnPhase === 'SACRIFICE_DECISION') {
        const sac = ai.determineSacrifice(state);
        executeSacrificeDecision(state, sac.action, sac.cardId);
        lines.push(`- Sacrifice: ${sac.action === 'SKIP' ? 'SKIP' : sac.detail}`);
      }

      // 2. Action Phase
      const playedThisTurn = [];
      let actionIdx = 0;

      while (
        state.turnPhase === 'ACTION_PHASE' &&
        state.status !== 'finished' &&
        !isPlayerDead(state, 'player1') &&
        !isPlayerDead(state, 'player2') &&
        actionIdx < args.maxActionsPerTurn
      ) {
        const legalActions = ai.computeAllLegalActions(state);
        if (legalActions.length === 0) {
          lines.push(`- PASS (no legal actions)`);
          break;
        }

        const t0 = nowMs();
        const result = ai.searchBestMove(state, legalActions);
        const searchMs = nowMs() - t0;
        metrics.totalSearchMs += searchMs;

        const move = result.move;
        const root = ai.lastSearchRoot;
        const treeInfo = summarizeTree(root);

        if (!move || move.action?.type === 'PASS') {
          metrics.passes++;
          const passVerified = isMaxLeafVerified(root, oppId, ai.minVerificationChecks);
          const expectedReply = formatExpectedMinReply(root);
          const untaken = extractTopUntakenOnPass(root, 3);
          const readyAtk = hasReadyAttacker(state, pId);
          const tags = [];
          if (!passVerified) tags.push('PASS_UNVERIFIED');
          if (readyAtk && result.minimaxScore > -90000) tags.push('PASSED_WITH_READY_ATTACKER');
          if (tags.length > 0) anomalies.push(`T${state.turnNumber} ${pId}: ${tags.join(',')}`);

          lines.push(
            `- **PASS** | 1-ply \`${root.staticScore.toFixed(1)}\` -> mm \`${result.minimaxScore.toFixed(1)}\` | ` +
            `${searchMs.toFixed(0)}ms, tree ${treeInfo.maxNodes}n d${treeInfo.maxDepth} ` +
            `${result.exhausted ? '[exhausted]' : '[time-cap]'}${tags.length ? ` [${tags.join(', ')}]` : ''}`
          );
          lines.push(`  - Expected MIN: ${expectedReply}`);
          if (untaken.length > 0) {
            lines.push(`  - Top Untaken: ${untaken.join(' ; ')}`);
          }

          pendingPrediction[pId] = {
            turn: state.turnNumber,
            expectedPostMin: result.minimaxScore
          };
          break;
        }

        actionIdx++;
        metrics.actions++;
        const moveDesc = formatMoveDescription(state, move);
        const chosenChild = root?.children?.find((c) => c.rootMove === move) || null;
        const chosenVerified = chosenChild
          ? isMaxLeafVerified(chosenChild, oppId, ai.minVerificationChecks)
          : false;

        const tags = [];
        if (!chosenVerified && !result.exhausted && result.minimaxScore < 90000) {
          metrics.unverifiedLeaders++;
          tags.push('UNVERIFIED_LEADER');
        }
        if (result.minimaxScore <= -90000 && result.passBaselineScore <= -90000) {
          metrics.forcedLethalResists++;
          tags.push('FORCED_LETHAL_RESIST');
        }

        const applyRes = ai.applyMoveToState(state, move, pId);
        if (!applyRes?.success) {
          lines.push(`- ${actionIdx}. [FAILED] ${moveDesc} (${applyRes?.reason || 'rejected'}) -> forcing PASS`);
          anomalies.push(`T${state.turnNumber} ${pId}: FAILED_MOVE ${moveDesc}`);
          break;
        }

        if (move.action.isFree && move.action.actionKey) {
          ai.usedFreeActions.add(getFreeActionKey(move.action, move.targetId));
        }

        playedThisTurn.push(moveDesc);
        lines.push(
          `- ${actionIdx}. **${moveDesc}** | 1-ply \`${(chosenChild?.staticScore ?? root.staticScore).toFixed(1)}\` -> mm \`${result.minimaxScore.toFixed(1)}\` | ` +
          `${searchMs.toFixed(0)}ms, tree ${treeInfo.maxNodes}n d${treeInfo.maxDepth}` +
          `${tags.length ? ` [${tags.join(', ')}]` : ''}`
        );

        // Trim growing history_log in headless mode to keep clones fast
        if (state.history_log.length > 20) state.history_log.length = 0;
      }

      lastTurnActualMoves[pId] = playedThisTurn;

      if (
        state.status === 'finished' ||
        isPlayerDead(state, 'player1') ||
        isPlayerDead(state, 'player2')
      ) {
        break;
      }

      endTurn(state);
    }
  } finally {
    console.trace = origTrace;
    console.info = origInfo;
  }

  const matchEndedAt = Date.now();
  const p1Dead = isPlayerDead(state, 'player1');
  const p2Dead = isPlayerDead(state, 'player2');
  let winner = 'DRAW / TURN_CAP';
  if (p1Dead && !p2Dead) winner = 'player2';
  else if (p2Dead && !p1Dead) winner = 'player1';

  const isDecided = winner === 'player1' || winner === 'player2';
  const matchRecord = args.uploadRecords
    ? buildMatchRecord({
      gameId: matchGameId,
      roomData: {
        queueType: 'self_play',
        isOpen: false,
        startedAt: matchStartedAt,
        endedAt: matchEndedAt,
        firstPlayerSlot: 'player1',
        initialDecks,
        players: {
          player1Name: state.players.player1.name,
          player2Name: state.players.player2.name
        }
      },
      finalState: state,
      completionMeta: {
        endedAt: matchEndedAt,
        winnerSlot: isDecided ? winner : null,
        endReason: isDecided ? 'avatar_defeated' : (p1Dead && p2Dead ? 'draw' : 'turn_cap')
      },
      catalogCards: cardCatalog,
      catalogAbilities: abilityCatalog
    })
    : null;

  const totalDecisions = metrics.actions + metrics.passes;
  const avgMs = totalDecisions > 0 ? (metrics.totalSearchMs / totalDecisions) : 0;
  const avgAbsDrift = metrics.minDriftSamples.length > 0
    ? metrics.minDriftSamples.reduce((s, d) => s + Math.abs(d), 0) / metrics.minDriftSamples.length
    : 0;

  const p1DeckTag = preloadedDecks.p1
    ? ` [${preloadedDecks.p1.username}/${preloadedDecks.p1.deckName}]`
    : '';
  const p2DeckTag = preloadedDecks.p2
    ? ` [${preloadedDecks.p2.username}/${preloadedDecks.p2.deckName}]`
    : '';

  const header = [
    `## Game ${gameIndex + 1} (seed ${gameSeed}) — Winner: **${winner}** in ${state.turnNumber} turns`,
    `- **P1 (${args.p1Profile}/${args.p1Difficulty})${p1DeckTag}:** ${summarizeDeck(rawP1Deck)}`,
    `- **P2 (${args.p2Profile}/${args.p2Difficulty})${p2DeckTag}:** ${summarizeDeck(rawP2Deck)}`,
    `- **Search Stats:** ${metrics.actions} actions, ${metrics.passes} passes, avg ${avgMs.toFixed(0)}ms/decision, ` +
    `unverified leaders: ${metrics.unverifiedLeaders}, forced-lethal resists: ${metrics.forcedLethalResists}, ` +
    `avg |MIN drift|: ${avgAbsDrift.toFixed(1)}`,
    `- **Anomalies (${anomalies.length}):** ${anomalies.length > 0 ? anomalies.slice(0, 10).join(' | ') : 'none'}`
  ];

  return {
    winner,
    turns: state.turnNumber,
    avgMs,
    avgAbsDrift,
    anomaliesCount: anomalies.length,
    markdown: [...header, ...lines].join('\n'),
    matchRecord
  };
}

// ============================================================================
// Main Entrypoint & Worker Thread Pool
// ============================================================================

function resolveWorkerCount(requestedWorkers, totalGames) {
  if (totalGames <= 1) return 1;
  if (requestedWorkers > 0) return Math.min(totalGames, requestedWorkers);
  const cpuCount = typeof os.availableParallelism === 'function'
    ? os.availableParallelism()
    : (os.cpus()?.length || 1);
  return Math.min(totalGames, Math.max(1, cpuCount - 1));
}

function runGamesInWorkerPool(args, catalogs, preloadedDecks, workerCount, runId) {
  return new Promise((resolve, reject) => {
    const results = new Array(args.games);
    const pendingIndices = Array.from({ length: args.games }, (_, idx) => idx);
    let completed = 0;
    let settled = false;
    const workers = [];

    const shutdownAll = () => {
      for (const w of workers) {
        try { w.terminate(); } catch { }
      }
    };

    const fail = (err) => {
      if (settled) return;
      settled = true;
      shutdownAll();
      reject(err);
    };

    const dispatchNext = (worker) => {
      if (settled) return;
      if (pendingIndices.length === 0) {
        worker.postMessage({ done: true });
        return;
      }
      const gameIndex = pendingIndices.shift();
      worker.postMessage({ gameIndex });
    };

    for (let i = 0; i < workerCount; i++) {
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { args, catalogs, preloadedDecks, runId }
      });
      workers.push(worker);

      worker.on('message', (msg) => {
        if (settled) return;
        if (!msg.ok) {
          fail(new Error(`Worker failed on Game ${msg.gameIndex + 1}: ${msg.error}`));
          return;
        }

        const res = msg.result;
        results[msg.gameIndex] = res;
        completed++;
        console.log(
          `Game ${msg.gameIndex + 1}/${args.games} (${completed}/${args.games} done): ` +
          `Winner=${res.winner} | Turns=${res.turns} | ` +
          `Avg=${res.avgMs.toFixed(0)}ms | Avg|MIN drift|=${res.avgAbsDrift.toFixed(1)} | ` +
          `Anomalies=${res.anomaliesCount}`
        );

        if (completed >= args.games) {
          settled = true;
          shutdownAll();
          resolve(results);
        } else {
          dispatchNext(worker);
        }
      });

      worker.on('error', (err) => fail(err));
      worker.on('exit', (code) => {
        if (!settled && code !== 0) {
          fail(new Error(`Worker exited unexpectedly with code ${code}`));
        }
      });

      dispatchNext(worker);
    }
  });
}

async function main() {
  const startWallMs = nowMs();
  const args = parseArgs(process.argv.slice(2));
  if (args.config) {
    console.log(`Loaded config: ${path.resolve(args.config)}`);
  }
  const catalogs = loadCatalogs(args.abilities, args.cards);

  const authCache = { token: null };
  const deckCache = new Map();

  if (args.listDecks) {
    authCache.token = await authenticateFirebaseAnonymously();
    const identity = await fetchUserIdentityFromFirestore(args.listDecks, authCache.token);
    const username = identity?.username || args.listDecks.trim();
    const decks = await fetchUserDecksFromFirestore(username, identity?.uid || null, authCache.token);
    if (decks.length === 0) {
      console.log(`No decks found for player "${args.listDecks}".`);
    } else {
      console.log(`Decks for player "${username}" (${decks.length}):`);
      for (const d of decks) {
        const avEntry = (d.deckData || []).find((entry) => {
          const q = typeof entry === 'string' ? entry : (entry?.id || entry?.name);
          return findCardByNameOrId(catalogs.cardCatalog, q)?.type === 'avatar';
        });
        const avCard = avEntry
          ? findCardByNameOrId(catalogs.cardCatalog, typeof avEntry === 'string' ? avEntry : (avEntry?.id || avEntry?.name))
          : null;
        console.log(`  - "${d.deckName}" | ${d.deckData.length} cards | Avatar: ${avCard?.name || 'Unknown'}`);
      }
    }
    return;
  }

  const preloadedDecks = {};
  if (args.p1Player) {
    preloadedDecks.p1 = await resolvePlayerDeckFromFirestore(
      args.p1Player,
      args.p1DeckName,
      catalogs.cardCatalog,
      authCache,
      deckCache
    );
    console.log(
      `Loaded P1 deck from Firestore: ${preloadedDecks.p1.username} / "${preloadedDecks.p1.deckName}" ` +
      `(${preloadedDecks.p1.cards.length} cards)`
    );
  }
  if (args.p2Player) {
    preloadedDecks.p2 = await resolvePlayerDeckFromFirestore(
      args.p2Player,
      args.p2DeckName,
      catalogs.cardCatalog,
      authCache,
      deckCache
    );
    console.log(
      `Loaded P2 deck from Firestore: ${preloadedDecks.p2.username} / "${preloadedDecks.p2.deckName}" ` +
      `(${preloadedDecks.p2.cards.length} cards)`
    );
  }

  const workerCount = resolveWorkerCount(args.workers, args.games);
  const runId = `SP_${Date.now()}_s${args.seed}`;

  console.log(
    `Loaded ${catalogs.abilityCatalog.length} abilities, ${catalogs.cardCatalog.length} cards, ` +
    `${catalogs.tribeCatalog.length} tribes. Running ${args.games} game(s) at ${args.budget}ms/move ` +
    `across ${workerCount} worker(s)...` +
    (args.uploadRecords ? ` [Firestore upload enabled: ${runId}]` : '')
  );

  let results;
  if (workerCount > 1) {
    results = await runGamesInWorkerPool(args, catalogs, preloadedDecks, workerCount, runId);
  } else {
    results = [];
    for (let g = 0; g < args.games; g++) {
      const res = runSingleGame(g, args, catalogs, preloadedDecks, runId);
      results.push(res);
      console.log(
        `Game ${g + 1}/${args.games}: Winner=${res.winner} | Turns=${res.turns} | ` +
        `Avg=${res.avgMs.toFixed(0)}ms | Avg|MIN drift|=${res.avgAbsDrift.toFixed(1)} | Anomalies=${res.anomaliesCount}`
      );
    }
  }

  if (args.uploadRecords) {
    const recordsToUpload = results.map((r) => r.matchRecord).filter(Boolean);
    if (recordsToUpload.length > 0) {
      if (!authCache.token) {
        authCache.token = await authenticateFirebaseAnonymously();
      }
      const uploaded = await uploadMatchRecordsToFirestore(recordsToUpload, authCache.token);
      console.log(`📊 Uploaded ${uploaded} self-play match record(s) to Firestore (queueType: "self_play").`);
    }
  }

  const p1Wins = results.filter((r) => r.winner === 'player1').length;
  const p2Wins = results.filter((r) => r.winner === 'player2').length;
  const draws = results.length - p1Wins - p2Wins;
  const wallSec = ((nowMs() - startWallMs) / 1000).toFixed(1);

  const configTag = args.config ? `file=${args.config}, ` : '';
  const report = [
    `# Henchies 2 Self-Play Report`,
    `- **Config:** ${configTag}${args.games} game(s), workers=${workerCount}, budget=${args.budget}ms, P1=${args.p1Profile}/${args.p1Difficulty}, P2=${args.p2Profile}/${args.p2Difficulty}`,
    `- **Series Result:** P1 ${p1Wins} - P2 ${p2Wins} - Draws ${draws} (completed in ${wallSec}s)`,
    '',
    ...results.map((r) => r.markdown)
  ].join('\n\n');

  const outPath = path.resolve(args.out);
  fs.writeFileSync(outPath, report, 'utf8');
  console.log(`Done in ${wallSec}s. Report written to ${outPath}`);
}

if (isMainThread && process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('[SelfPlay] Fatal error:', err);
    process.exitCode = 1;
  });
} else if (!isMainThread && parentPort) {
  const { args, catalogs, preloadedDecks, runId } = workerData;
  parentPort.on('message', (msg) => {
    if (msg?.done) {
      parentPort.close();
      return;
    }
    try {
      const result = runSingleGame(msg.gameIndex, args, catalogs, preloadedDecks, runId);
      parentPort.postMessage({ ok: true, gameIndex: msg.gameIndex, result });
    } catch (err) {
      parentPort.postMessage({
        ok: false,
        gameIndex: msg.gameIndex,
        error: err?.stack || err?.message || String(err)
      });
    }
  });
}