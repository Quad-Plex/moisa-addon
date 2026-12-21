'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_ENTRIES = 300;
const VALID_STATUSES = new Set(['ready', 'slow']);

function finiteNonNegative(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function normalizeEntry(raw, now, ttlMs, readyTtlMs = ttlMs) {
  if (!raw || typeof raw !== 'object') return null;
  const status = typeof raw.status === 'string' ? raw.status : '';
  if (!VALID_STATUSES.has(status)) return null;
  const checkedAt = finiteNonNegative(raw.checkedAt);
  if (checkedAt === null) return null;
  const ttl = status === 'ready' ? readyTtlMs : ttlMs;
  if (now - checkedAt >= ttl) return null;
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
  readyTtlMs = ttlMs,
  maxEntries = DEFAULT_MAX_ENTRIES,
  now = Date.now,
  logger,
  fsImpl = fs
} = {}) {
  const entries = new Map();
  const effectiveTtlMs =
    Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : DEFAULT_TTL_MS;
  // Verified-ready entries are worth keeping much longer than slow ones: a
  // ready stream can be offered immediately on a later listing, while a slow
  // entry should stop demoting a recovered swarm soon.
  const effectiveReadyTtlMs =
    Number.isFinite(readyTtlMs) && readyTtlMs > 0
      ? readyTtlMs
      : effectiveTtlMs;
  const ttlForEntry = (entry) =>
    entry && entry.status === 'ready' ? effectiveReadyTtlMs : effectiveTtlMs;
  const effectiveMaxEntries =
    Number.isSafeInteger(maxEntries) && maxEntries > 0
      ? maxEntries
      : DEFAULT_MAX_ENTRIES;
  let loaded = false;

  function persist() {
    if (!filePath) return;
    let tempPath = null;
    let fd = null;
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
      tempPath = `${filePath}.tmp.${process.pid}.${crypto
        .randomBytes(6)
        .toString('hex')}`;
      fd = fsImpl.openSync(tempPath, 'wx', 0o600);
      fsImpl.writeFileSync(fd, payload);
      try {
        fsImpl.fchmodSync(fd, 0o600);
      } catch {
        // best effort mode hardening
      }
      fsImpl.closeSync(fd);
      fd = null;
      fsImpl.renameSync(tempPath, filePath);
      tempPath = null;
    } catch (err) {
      logger?.debug?.('Readiness state persist failed', {
        message: err?.message || String(err)
      });
      if (fd !== null) {
        try {
          fsImpl.closeSync(fd);
        } catch {
          // ignore
        }
      }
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
      if (timestamp - entry.checkedAt >= ttlForEntry(entry)) {
        entries.delete(key);
        removed += 1;
      }
    }
    if (removed > 0) persist();
    return removed;
  }

  function load() {
    if (loaded) return;
    if (!filePath) {
      loaded = true;
      return;
    }
    let raw;
    try {
      raw = fsImpl.readFileSync(filePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        loaded = true;
        return;
      }
      logger?.debug?.('Readiness state load failed', {
        message: err?.message || String(err)
      });
      return;
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      logger?.debug?.('Readiness state load failed', {
        message: err?.message || String(err)
      });
      loaded = true;
      return;
    }
    loaded = true;
    let changed = false;
    let list;
    if (Array.isArray(data)) {
      list = data;
    } else if (
      data &&
      typeof data === 'object' &&
      Array.isArray(data.entries)
    ) {
      list = data.entries;
    } else {
      list = [];
      changed = true;
    }
    const timestamp = now();
    for (const item of list) {
      if (!item || typeof item !== 'object') {
        changed = true;
        continue;
      }
      const key = typeof item.key === 'string' ? item.key : '';
      const entry = key
        ? normalizeEntry(
            item,
            timestamp,
            effectiveTtlMs,
            effectiveReadyTtlMs
          )
        : null;
      if (!key || !entry) {
        changed = true;
        continue;
      }
      if (entries.has(key)) changed = true;
      const allowedKeys = new Set(['key', ...Object.keys(entry)]);
      if (Object.keys(item).some((field) => !allowedKeys.has(field))) {
        changed = true;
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
  }

  function get(key, timestamp = now()) {
    load();
    if (typeof key !== 'string' || !key) return null;
    const entry = entries.get(key);
    if (!entry) return null;
    if (timestamp - entry.checkedAt >= ttlForEntry(entry)) {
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
      const entry = normalizeEntry(
        value,
        timestamp,
        effectiveTtlMs,
        effectiveReadyTtlMs
      );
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

  function deleteEntry(key) {
    load();
    if (typeof key !== 'string' || !key) return false;
    if (!entries.delete(key)) return false;
    persist();
    return true;
  }

  function snapshot() {
    load();
    prune(now());
    return [...entries.entries()].map(([key, entry]) => ({ key, ...entry }));
  }

  return {
    filePath,
    delete: deleteEntry,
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
