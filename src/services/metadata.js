'use strict';

const { fetchJson } = require('../utils/http');

const DEFAULT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FAILURE_CACHE_TTL_MS = 60 * 1000;
const NULL_YEAR_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_INFLIGHT = 16;
const MAX_CACHE_ENTRIES = 200;
const MAX_RESPONSE_BYTES = 256 * 1024;
const ID_PATTERN = /^tt\d{1,12}$/;

function parseYear(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const year = Math.trunc(value);
    return year >= 1800 && year <= 2099 ? year : null;
  }
  if (typeof value !== 'string') return null;
  const match = /(?:^|[^\d])((?:18|19|20)\d{2})(?=[^\d]|$)/.exec(value);
  return match ? Number(match[1]) : null;
}

function baseIdOf(id) {
  return String(id || '').split(':')[0];
}

/**
 * Small cached Cinemeta lookup used to reject cross-mapped torrents. It is
 * deliberately fail-open: if metadata cannot be fetched, handlers proceed with
 * no year validation instead of blocking stream responses.
 */
function createMetadataService({
  baseUrl = 'https://v3-cinemeta.strem.io',
  timeoutMs = 2500,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  fetchImpl = globalThis.fetch,
  logger,
  now = Date.now
}) {
  const base = String(baseUrl).replace(/\/+$/, '');
  const cache = new Map();
  const inflight = new Map();

  function prune(timestamp) {
    for (const [key, entry] of cache) {
      if (entry.expiresAt <= timestamp) cache.delete(key);
    }
  }

  function cacheGet(key) {
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now()) {
      cache.delete(key);
      return undefined;
    }
    cache.delete(key);
    cache.set(key, entry);
    return entry.info;
  }

  function cacheSet(key, info, ttlMs = cacheTtlMs) {
    prune(now());
    if (cache.has(key)) cache.delete(key);
    while (cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
    cache.set(key, { info, expiresAt: now() + ttlMs });
  }

  async function fetchInfo(type, baseId) {
    const key = `${type}:${baseId}`;
    const url = `${base}/meta/${type}/${baseId}.json`;
    try {
      const data = await fetchJson(url, {
        timeoutMs,
        fetchImpl,
        maxBytes: MAX_RESPONSE_BYTES
      });
      const meta = data && typeof data === 'object' ? data.meta : null;
      if (!meta || typeof meta !== 'object') {
        logger?.debug?.('Cinemeta response missing meta', { type, id: baseId });
        cacheSet(key, null, Math.min(cacheTtlMs, FAILURE_CACHE_TTL_MS));
        return null;
      }
      const name = typeof meta.name === 'string' ? meta.name : '';
      const originalName =
        typeof meta.originalName === 'string' ? meta.originalName : '';
      const rawAliases = Array.isArray(meta.aliases)
        ? meta.aliases
        : typeof meta.aliases === 'string'
          ? [meta.aliases]
          : [];
      const titles = [];
      for (const value of [name, originalName, ...rawAliases]) {
        if (typeof value !== 'string') continue;
        const trimmed = value.trim();
        if (trimmed && !titles.includes(trimmed)) titles.push(trimmed);
      }
      const year = parseYear(meta.year) ?? parseYear(meta.releaseInfo);
      const info = { name, year, titles };
      cacheSet(
        key,
        info,
        year === null ? Math.min(cacheTtlMs, NULL_YEAR_CACHE_TTL_MS) : cacheTtlMs
      );
      return info;
    } catch (err) {
      logger?.debug?.('Cinemeta lookup failed', {
        type,
        id: baseId,
        message: err?.message || String(err)
      });
      cacheSet(key, null, Math.min(cacheTtlMs, FAILURE_CACHE_TTL_MS));
      return null;
    }
  }

  async function getTitleInfo({ type, id }) {
    if (type !== 'movie' && type !== 'series') return null;
    const baseId = baseIdOf(id);
    if (!ID_PATTERN.test(baseId)) return null;
    const key = `${type}:${baseId}`;
    const cached = cacheGet(key);
    if (cached !== undefined) return cached;
    const pending = inflight.get(key);
    if (pending) return pending;
    if (inflight.size >= MAX_INFLIGHT) {
      logger?.debug?.('Cinemeta concurrency limit reached', { type, id: baseId });
      return null;
    }
    const promise = fetchInfo(type, baseId);
    inflight.set(key, promise);
    const cleanup = () => {
      if (inflight.get(key) === promise) inflight.delete(key);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  return {
    getTitleInfo
  };
}

module.exports = {
  DEFAULT_CACHE_TTL_MS,
  createMetadataService,
  parseYear
};
