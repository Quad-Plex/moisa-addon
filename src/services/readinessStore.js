'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_ENTRIES = 300;
const VALID_STATUSES = new Set(['ready', 'slow']);

function finiteNonNegative(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function normalizeEntry(raw, now, ttlMs) {
  if (!raw || typeof raw !== 'object') return null;
  const status = typeof raw.status === 'string' ? raw.status : '';
  if (!VALID_STATUSES.has(status)) return null;
  const checkedAt = finiteNonNegative(raw.checkedAt);
  if (checkedAt === null) return null;
  if (now - checkedAt >= ttlMs) return null;
  const entry = {
    status,
    checkedAt
  };
  for (const field of [
    'startupMs',
    'firstByteMs',
    'receivedBytes',
    'measuredMbps',
    'requiredMbps',
    'transferMs'
  ]) {
    const value = finiteNonNegative(raw[field]);
    if (value !== null) entry[field] = value;
  }
  if (typeof raw.failureReason === 'string' && raw.failureReason) {
    entry.failureReason = raw.failureReason;
  }
  return entry;
}

/**
 * Small persistent store for readiness health (`ready`/`slow` per
 * infoHash:filename). Without `filePath` it stays in memory. Writes are
 * best-effort, atomic (temp file + rename) and never throw into request
 * handling.
 */
function createReadinessStore({
  filePath,
  ttlMs = DEFAULT_TTL_MS,
  maxEntries = DEFAULT_MAX_ENTRIES,
  now = Date.now,
  logger,
  fsImpl = fs
} = {}) {
  const entries = new Map();
  const effectiveTtlMs =
    Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_TTL_MS;
  const effectiveMaxEntries =
    Number.isSafeInteger(maxEntries) && maxEntries > 0
      ? maxEntries
      : DEFAULT_MAX_ENTRIES;
  let loaded = false;

  function persist() {
    if (!filePath) return;
    let tempPath = null;
    try {
      const directory = path.dirname(filePath);
      if (directory && directory !== '.') {
        fsImpl.mkdirSync(directory, { recursive: true });
      }
      const payload = JSON.stringify({
        version: 1,
        entries: [...entries.entries()].map(([key, entry]) => ({
          key,
          ...entry
        }))
      });
      tempPath = `${filePath}.tmp.${process.pid}`;
      fsImpl.writeFileSync(tempPath, payload, { mode: 0o600 });
      fsImpl.renameSync(tempPath, filePath);
      tempPath = null;
    } catch (err) {
      logger?.debug?.('Readiness state persist failed', {
        message: err?.message || String(err)
      });
      if (tempPath) {
        try {
          fsImpl.unlinkSync(tempPath);
        } catch {
          // ignore
        }
      }
    }
  }

  function prune(timestamp = now()) {
    let removed = 0;
    for (const [key, entry] of entries) {
      if (timestamp - entry.checkedAt >= effectiveTtlMs) {
        entries.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) persist();
    return removed;
  }

  function load() {
    if (loaded) return;
    loaded = true;
    if (!filePath) return;
    try {
      const raw = fsImpl.readFileSync(filePath, 'utf8');
      const data = JSON.parse(raw);
      const list = Array.isArray(data)
        ? data
        : Array.isArray(data?.entries)
          ? data.entries
          : [];
      const timestamp = now();
      let changed = false;
      for (const item of list) {
        if (!item || typeof item !== 'object') {
          changed = true;
          continue;
        }
        const key = typeof item.key === 'string' ? item.key : '';
        const entry = key
          ? normalizeEntry(item, timestamp, effectiveTtlMs)
          : null;
        if (!key || !entry) {
          changed = true;
          continue;
        }
        entries.set(key, entry);
      }
      while (entries.size > effectiveMaxEntries) {
        const oldestKey = entries.keys().next().value;
        if (oldestKey === undefined) break;
        entries.delete(oldestKey);
        changed = true;
      }
      if (changed) persist();
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        logger?.debug?.('Readiness state load failed', {
          message: err?.message || String(err)
        });
      }
    }
  }

  function get(key, timestamp = now()) {
    load();
    if (typeof key !== 'string' || !key) return null;
    const entry = entries.get(key);
    if (!entry) return null;
    if (timestamp - entry.checkedAt >= effectiveTtlMs) {
      entries.delete(key);
      persist();
      return null;
    }
    return entry;
  }

  function setMany(items) {
    load();
    const timestamp = now();
    let changed = 0;
    for (const item of Array.isArray(items) ? items : []) {
      const key = Array.isArray(item)
        ? item[0]
        : item && typeof item === 'object'
          ? item.key
          : null;
      const value = Array.isArray(item)
        ? item[1]
        : item && typeof item === 'object'
          ? item.entry !== undefined
            ? item.entry
            : item.value
          : null;
      if (typeof key !== 'string' || !key) continue;
      const entry = normalizeEntry(value, timestamp, effectiveTtlMs);
      if (!entry) continue;
      entries.delete(key);
      entries.set(key, entry);
      changed += 1;
    }
    while (entries.size > effectiveMaxEntries) {
      const oldestKey = entries.keys().next().value;
      if (oldestKey === undefined) break;
      entries.delete(oldestKey);
    }
    if (changed > 0) persist();
    return changed;
  }

  function set(key, value) {
    return setMany([[key, value]]) > 0;
  }

  function snapshot() {
    load();
    prune(now());
    return [...entries.entries()].map(([key, entry]) => ({ key, ...entry }));
  }

  return {
    filePath,
    get,
    prune,
    set,
    setMany,
    snapshot
  };
}

module.exports = {
  DEFAULT_MAX_ENTRIES,
  DEFAULT_TTL_MS,
  createReadinessStore
};
