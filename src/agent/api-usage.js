const fs = require('fs');
const path = require('path');

const DEFAULT_USAGE_FILE = path.resolve(__dirname, '../../data/api-usage.json');
const RPM_WINDOW_MS = 60_000;
const MAX_RECENT_TIMESTAMPS = 200;
const MAX_TRACKED_USERS = 2000;
const RESERVED_STORE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

let activeUsageFile = DEFAULT_USAGE_FILE;
let memoryStore = null;

function isSafeStoreKey(uid) {
  return Boolean(uid && !RESERVED_STORE_KEYS.has(uid));
}

function toSafeStoreObject(parsed) {
  const store = Object.create(null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return store;
  }
  for (const [k, v] of Object.entries(parsed)) {
    if (isSafeStoreKey(k) && v && typeof v === 'object') {
      store[k] = v;
    }
  }
  return store;
}

function pruneTrackedUsers(store, activeDayKey) {
  const keys = Object.keys(store);
  if (keys.length <= MAX_TRACKED_USERS) return;

  for (const k of keys) {
    if (Object.keys(store).length <= MAX_TRACKED_USERS) break;
    if (store[k]?.dayKey !== activeDayKey) {
      delete store[k];
    }
  }

  const remaining = Object.keys(store);
  if (remaining.length <= MAX_TRACKED_USERS) return;

  remaining.sort((a, b) => {
    const ta = Date.parse(store[a]?.lastUpdatedAt || '') || 0;
    const tb = Date.parse(store[b]?.lastUpdatedAt || '') || 0;
    return ta - tb;
  });

  const toDelete = remaining.length - MAX_TRACKED_USERS;
  for (let i = 0; i < toDelete; i += 1) {
    delete store[remaining[i]];
  }
}

function setUsageFileForTests(filePath) {
  activeUsageFile = filePath ? path.resolve(filePath) : DEFAULT_USAGE_FILE;
  memoryStore = null;
}

function getDayKey(nowMs = Date.now()) {
  return new Date(nowMs).toISOString().slice(0, 10);
}

function createEmptyUserRecord(dayKey) {
  return {
    dayKey,
    provider: null,
    lastModel: null,
    requestsToday: 0,
    cascadesToday: 0,
    rateLimitErrorsToday: 0,
    recentTimestamps: [],
    tokensToday: {
      input: 0,
      output: 0,
      thought: 0,
      cached: 0,
      total: 0,
    },
    lastStatus: null,
    lastStatusCode: null,
    lastUpdatedAt: null,
    providerRateLimit: null,
  };
}

function ensureStoreLoaded() {
  if (memoryStore) return memoryStore;
  try {
    if (fs.existsSync(activeUsageFile)) {
      const raw = fs.readFileSync(activeUsageFile, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        memoryStore = toSafeStoreObject(parsed);
        return memoryStore;
      }
    }
  } catch {
    // Fichier absent ou corrompu : repart d'un store vide sans bloquer les appels LLM
  }
  memoryStore = Object.create(null);
  return memoryStore;
}

function persistStore(store) {
  try {
    const dir = path.dirname(activeUsageFile);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${activeUsageFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, activeUsageFile);
    try {
      fs.chmodSync(activeUsageFile, 0o600);
    } catch {
      // Ignore sur plateformes sans chmod POSIX
    }
  } catch {
    // Ne jamais faire echouer un appel LLM sur une erreur d'ecriture de stats
  }
}

function getHeaderCaseInsensitive(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    const v = headers.get(name);
    return v !== undefined && v !== null ? String(v).trim() : null;
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === target && v !== undefined && v !== null) {
      return String(v).trim();
    }
  }
  return null;
}

function parseOptionalInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

/**
 * Extrait les headers standards x-ratelimit-* et retry-after d'une reponse HTTP.
 */
function extractRateLimitHeaders(headers, nowMs = Date.now()) {
  if (!headers) return null;

  const limitRequests = parseOptionalInt(getHeaderCaseInsensitive(headers, 'x-ratelimit-limit-requests'));
  const remainingRequests = parseOptionalInt(
    getHeaderCaseInsensitive(headers, 'x-ratelimit-remaining-requests')
  );
  const resetRequests = getHeaderCaseInsensitive(headers, 'x-ratelimit-reset-requests');

  const limitTokens = parseOptionalInt(getHeaderCaseInsensitive(headers, 'x-ratelimit-limit-tokens'));
  const remainingTokens = parseOptionalInt(
    getHeaderCaseInsensitive(headers, 'x-ratelimit-remaining-tokens')
  );
  const resetTokens = getHeaderCaseInsensitive(headers, 'x-ratelimit-reset-tokens');
  const retryAfter = getHeaderCaseInsensitive(headers, 'retry-after');

  const hasAny =
    limitRequests !== null ||
    remainingRequests !== null ||
    limitTokens !== null ||
    remainingTokens !== null ||
    retryAfter !== null;

  if (!hasAny) return null;

  return {
    limitRequests,
    remainingRequests,
    resetRequests: resetRequests || null,
    limitTokens,
    remainingTokens,
    resetTokens: resetTokens || null,
    retryAfter: retryAfter || null,
    capturedAt: new Date(nowMs).toISOString(),
  };
}

function toNonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Enregistre un appel API LLM pour un utilisateur donne (sans stocker de secret ni de contenu).
 */
function recordApiCall({
  userId,
  provider = null,
  model = null,
  ok = true,
  statusCode = null,
  cascade = false,
  hadRateLimit = false,
  stats = null,
  headers = null,
  nowMs = Date.now(),
} = {}) {
  const uid = String(userId || '').trim();
  if (!isSafeStoreKey(uid)) return null;

  const store = ensureStoreLoaded();
  const dayKey = getDayKey(nowMs);
  let rec = Object.prototype.hasOwnProperty.call(store, uid) ? store[uid] : null;
  if (!rec || rec.dayKey !== dayKey) {
    rec = createEmptyUserRecord(dayKey);
  }

  if (provider) rec.provider = String(provider);
  if (model) rec.lastModel = String(model);

  rec.requestsToday += 1;
  if (cascade) rec.cascadesToday += 1;
  if (statusCode === 429 || hadRateLimit) rec.rateLimitErrorsToday += 1;

  const cutoff = nowMs - RPM_WINDOW_MS;
  const recent = Array.isArray(rec.recentTimestamps)
    ? rec.recentTimestamps.filter((ts) => Number.isFinite(ts) && ts >= cutoff && ts <= nowMs)
    : [];
  recent.push(nowMs);
  rec.recentTimestamps = recent.slice(-MAX_RECENT_TIMESTAMPS);

  if (stats && typeof stats === 'object') {
    const input = toNonNegInt(stats.promptTokens);
    const output = toNonNegInt(stats.completionTokens);
    const thought = toNonNegInt(stats.thoughtTokens);
    const cached = toNonNegInt(stats.cachedTokens);
    const total = toNonNegInt(stats.totalTokens) || input + output + thought;

    rec.tokensToday.input += input;
    rec.tokensToday.output += output;
    rec.tokensToday.thought += thought;
    rec.tokensToday.cached += cached;
    rec.tokensToday.total += total;
  }

  if (statusCode === 429) {
    rec.lastStatus = 'quota_429';
  } else if (ok && cascade) {
    rec.lastStatus = 'cascade';
  } else if (ok) {
    rec.lastStatus = 'ok';
  } else {
    rec.lastStatus = 'error';
  }
  rec.lastStatusCode = Number.isFinite(statusCode) ? statusCode : null;
  rec.lastUpdatedAt = new Date(nowMs).toISOString();

  const parsedHeaders = extractRateLimitHeaders(headers, nowMs);
  if (parsedHeaders) {
    rec.providerRateLimit = parsedHeaders;
  }

  store[uid] = rec;
  pruneTrackedUsers(store, dayKey);
  persistStore(store);
  return getUsageSnapshot(uid, { nowMs });
}

function getUsageSnapshot(userId, { nowMs = Date.now() } = {}) {
  const uid = String(userId || '').trim();
  const dayKey = getDayKey(nowMs);
  if (!isSafeStoreKey(uid)) {
    return { ...createEmptyUserRecord(dayKey), rpm: 0 };
  }

  const store = ensureStoreLoaded();
  const rec = Object.prototype.hasOwnProperty.call(store, uid) ? store[uid] : null;
  if (!rec || rec.dayKey !== dayKey) {
    return { ...createEmptyUserRecord(dayKey), rpm: 0 };
  }

  const cutoff = nowMs - RPM_WINDOW_MS;
  const recent = Array.isArray(rec.recentTimestamps)
    ? rec.recentTimestamps.filter((ts) => Number.isFinite(ts) && ts >= cutoff && ts <= nowMs)
    : [];

  return {
    dayKey: rec.dayKey,
    provider: rec.provider || null,
    lastModel: rec.lastModel || null,
    requestsToday: toNonNegInt(rec.requestsToday),
    cascadesToday: toNonNegInt(rec.cascadesToday),
    rateLimitErrorsToday: toNonNegInt(rec.rateLimitErrorsToday),
    rpm: recent.length,
    tokensToday: {
      input: toNonNegInt(rec.tokensToday?.input),
      output: toNonNegInt(rec.tokensToday?.output),
      thought: toNonNegInt(rec.tokensToday?.thought),
      cached: toNonNegInt(rec.tokensToday?.cached),
      total: toNonNegInt(rec.tokensToday?.total),
    },
    lastStatus: rec.lastStatus || null,
    lastStatusCode: rec.lastStatusCode ?? null,
    lastUpdatedAt: rec.lastUpdatedAt || null,
    providerRateLimit: rec.providerRateLimit || null,
  };
}

function clearUserUsage(userId) {
  const uid = String(userId || '').trim();
  if (!isSafeStoreKey(uid)) return;
  const store = ensureStoreLoaded();
  if (Object.prototype.hasOwnProperty.call(store, uid)) {
    delete store[uid];
    persistStore(store);
  }
}

function formatCompactNumber(value) {
  const n = toNonNegInt(value);
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
}

/**
 * Genere une barre de progression visuelle pour un quota restant/total.
 */
function formatQuotaBar(remaining, limit, width = 10) {
  const rem = Number(remaining);
  const lim = Number(limit);
  if (!Number.isFinite(rem) || !Number.isFinite(lim) || lim <= 0) {
    return null;
  }
  const clampedRem = Math.max(0, Math.min(lim, rem));
  const ratio = clampedRem / lim;
  const pct = Math.round(ratio * 100);
  const filled = Math.max(0, Math.min(width, Math.round(ratio * width)));
  const empty = Math.max(0, width - filled);

  let fillChar = '🟩';
  if (pct < 20) fillChar = '🟥';
  else if (pct < 50) fillChar = '🟨';

  const bar = fillChar.repeat(filled) + '⬜'.repeat(empty);
  return `${bar} **${pct}%** (${formatCompactNumber(clampedRem)}/${formatCompactNumber(lim)})`;
}

module.exports = {
  MAX_TRACKED_USERS,
  setUsageFileForTests,
  getDayKey,
  extractRateLimitHeaders,
  recordApiCall,
  getUsageSnapshot,
  clearUserUsage,
  formatCompactNumber,
  formatQuotaBar,
};
