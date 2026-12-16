'use strict';

const { fetchJson } = require('../utils/http');

const MAX_TORRENTIO_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_INFLIGHT = 32;
const DEFAULT_MAX_CACHE_BYTES = 32 * 1024 * 1024;
const DEFAULT_STALE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_STALE_REFRESH_COOLDOWN_MS = 30 * 1000;

function createTorrentioService({
  baseUrl,
  pathPrefix,
  timeoutMs,
  cacheTtlMs = 300000,
  staleTtlMs = DEFAULT_STALE_TTL_MS,
  staleRefreshCooldownMs = DEFAULT_STALE_REFRESH_COOLDOWN_MS,
  cacheMaxEntries = 200,
  cacheMaxBytes = DEFAULT_MAX_CACHE_BYTES,
  maxInflight = DEFAULT_MAX_INFLIGHT,
  fetchImpl = globalThis.fetch,
  logger,
  now = Date.now
}) {
  const maxBackgroundInflight = Math.min(4, Math.max(0, maxInflight - 1));
  let backgroundInflight = 0;
  const base = String(baseUrl).replace(/\/+$/, '');
  const prefix = pathPrefix ? `${pathPrefix.replace(/^\/+|\/+$/g, '')}/` : '';
  const cache = new Map();
  const inflight = new Map();
  let cacheBytes = 0;

  function buildUrl(type, id) {
    return `${base}/${prefix}stream/${type}/${id}.json`;
  }

  function deleteCacheEntry(key) {
    const entry = cache.get(key);
    if (!entry) return;
    cacheBytes -= entry.sizeBytes;
    if (cacheBytes < 0) cacheBytes = 0;
    cache.delete(key);
  }

  function staleExpiresAt(entry) {
    return entry.expiresAt + staleTtlMs;
  }

  function pruneExpired() {
    if (cacheTtlMs <= 0) return;
    const current = now();
    for (const [key, entry] of cache) {
      if (staleExpiresAt(entry) <= current) deleteCacheEntry(key);
    }
  }

  function cacheGet(key) {
    if (cacheTtlMs <= 0) return null;
    const entry = cache.get(key);
    if (!entry) return null;
    const current = now();
    if (staleExpiresAt(entry) <= current) {
      deleteCacheEntry(key);
      return null;
    }
    // Refresh recency for bounded-LRU eviction.
    cache.delete(key);
    cache.set(key, entry);
    return {
      streams: entry.streams,
      stale: entry.expiresAt <= current,
      nextRefreshAt: entry.nextRefreshAt || 0
    };
  }

  function cacheSet(key, streams) {
    if (cacheTtlMs <= 0) return;
    let sizeBytes;
    try {
      sizeBytes = Buffer.byteLength(JSON.stringify(streams), 'utf8');
    } catch {
      return;
    }
    if (sizeBytes > cacheMaxBytes) {
      logger?.debug?.('Torrentio result too large to cache', {
        sizeBytes,
        cacheMaxBytes
      });
      return;
    }

    pruneExpired();
    if (cache.has(key)) deleteCacheEntry(key);

    while (
      cache.size > 0 &&
      (cache.size >= cacheMaxEntries || cacheBytes + sizeBytes > cacheMaxBytes)
    ) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      deleteCacheEntry(oldestKey);
    }

    cache.set(key, {
      streams,
      sizeBytes,
      expiresAt: now() + cacheTtlMs
    });
    cacheBytes += sizeBytes;
  }

  function startFetch({ type, id, key }) {
    const request = (async () => {
      const url = buildUrl(type, id);
      logger?.info?.('fetchTorrentioStreams request', { type, id });

      const data = await fetchJson(url, {
        timeoutMs,
        fetchImpl,
        maxBytes: MAX_TORRENTIO_BYTES
      });

      let streams = [];
      let validShape = false;
      if (!data || !Array.isArray(data.streams)) {
        logger?.warn?.('Torrentio responded without a streams array', {
          type,
          id
        });
      } else {
        streams = data.streams;
        validShape = true;
      }

      if (validShape) cacheSet(key, streams);
      logger?.info?.('fetchTorrentioStreams response', {
        type,
        id,
        count: streams.length
      });
      return streams;
    })();

    inflight.set(key, request);
    const cleanup = () => {
      if (inflight.get(key) === request) inflight.delete(key);
    };
    request.then(cleanup, cleanup);
    return request;
  }

  async function getStreams({ type, id }) {
    const key = `${type}:${id}`;
    const cached = cacheGet(key);

    if (cached && !cached.stale) {
      logger?.debug?.('Torrentio cache hit', { type, id });
      return cached.streams;
    }

    if (cached && cached.stale) {
      logger?.debug?.('Torrentio stale cache hit', { type, id });
      const current = now();
      const canRefresh =
        !inflight.has(key) &&
        current >= cached.nextRefreshAt &&
        backgroundInflight < maxBackgroundInflight &&
        inflight.size < maxInflight;
      if (canRefresh) {
        backgroundInflight += 1;
        const refresh = startFetch({ type, id, key });
        refresh.then(
          () => {
            backgroundInflight -= 1;
          },
          (err) => {
            backgroundInflight -= 1;
            const entry = cache.get(key);
            if (entry) {
              entry.nextRefreshAt = now() + staleRefreshCooldownMs;
            }
            logger?.warn?.('Torrentio stale refresh failed', {
              type,
              id,
              message: err?.message || String(err)
            });
          }
        );
      }
      return cached.streams;
    }

    const pending = inflight.get(key);
    if (pending) {
      logger?.debug?.('Torrentio request coalesced', { type, id });
      return pending;
    }

    if (inflight.size >= maxInflight) {
      throw new Error('Torrentio concurrency limit reached');
    }

    return startFetch({ type, id, key });
  }

  return {
    getStreams
  };
}

module.exports = {
  createTorrentioService
};
