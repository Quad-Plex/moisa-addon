'use strict';

const { fetchJson } = require('../utils/http');

const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_INFLIGHT = 32;
const DEFAULT_MAX_CACHE_BYTES = 32 * 1024 * 1024;
const DEFAULT_STALE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_STALE_REFRESH_COOLDOWN_MS = 30 * 1000;

/**
 * Persistent HTTP source for Stremio stream JSON endpoints, with bounded
 * caching, request coalescing, stale-while-revalidate and stale-refresh
 * cooldown. Torrentio and Comet share this implementation; each gets its own
 * name for logs and its own cache and concurrency budget.
 */
function createStreamSourceService({
  name = 'Torrentio',
  baseUrl,
  pathPrefix = '',
  timeoutMs,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  normalizeStreams = null,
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
  const prefix = pathPrefix
    ? `${pathPrefix.replace(/^\/+|\/+$/g, '')}/`
    : '';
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
      logger?.debug?.(`${name} result too large to cache`, {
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
      logger?.info?.(`fetch${name}Streams request`, { type, id });

      const data = await fetchJson(url, {
        timeoutMs,
        fetchImpl,
        maxBytes: maxResponseBytes
      });

      let streams = [];
      let validShape = false;
      if (!data || !Array.isArray(data.streams)) {
        logger?.warn?.(`${name} responded without a streams array`, {
          type,
          id
        });
      } else {
        streams = data.streams;
        validShape = true;
      }

      if (validShape && typeof normalizeStreams === 'function') {
        try {
          const normalized = normalizeStreams(streams);
          streams = Array.isArray(normalized) ? normalized : [];
        } catch (err) {
          logger?.warn?.(`${name} stream normalization failed`, {
            type,
            id,
            message: err?.message || String(err)
          });
          streams = [];
          validShape = false;
        }
      }

      if (validShape) cacheSet(key, streams);
      logger?.info?.(`fetch${name}Streams response`, {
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
      logger?.debug?.(`${name} cache hit`, { type, id });
      return cached.streams;
    }

    if (cached && cached.stale) {
      logger?.debug?.(`${name} stale cache hit`, { type, id });
      const current = now();
      const canRefresh =
        !inflight.has(key) &&
        current >= cached.nextRefreshAt &&
        backgroundInflight < maxBackgroundInflight &&
        inflight.size < maxInflight - 1;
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
            logger?.warn?.(`${name} stale refresh failed`, {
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
      logger?.debug?.(`${name} request coalesced`, { type, id });
      return pending;
    }

    if (inflight.size >= maxInflight) {
      throw new Error(`${name} concurrency limit reached`);
    }

    return startFetch({ type, id, key });
  }

  return {
    getStreams
  };
}

module.exports = {
  createStreamSourceService
};
