'use strict';

const { fetchJson } = require('../utils/http');

const MAX_TORRENTIO_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_INFLIGHT = 32;
const DEFAULT_MAX_CACHE_BYTES = 32 * 1024 * 1024;

function createTorrentioService({
  baseUrl,
  pathPrefix,
  timeoutMs,
  cacheTtlMs = 300000,
  cacheMaxEntries = 200,
  cacheMaxBytes = DEFAULT_MAX_CACHE_BYTES,
  maxInflight = DEFAULT_MAX_INFLIGHT,
  fetchImpl = globalThis.fetch,
  logger,
  now = Date.now
}) {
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

  function pruneExpired() {
    if (cacheTtlMs <= 0) return;
    const current = now();
    for (const [key, entry] of cache) {
      if (entry.expiresAt <= current) deleteCacheEntry(key);
    }
  }

  function cacheGet(key) {
    if (cacheTtlMs <= 0) return null;
    const entry = cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      deleteCacheEntry(key);
      return null;
    }
    // Refresh recency for bounded-LRU eviction.
    cache.delete(key);
    cache.set(key, entry);
    return entry.streams;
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

  async function getStreams({ type, id }) {
    const key = `${type}:${id}`;
    const cached = cacheGet(key);
    if (cached) {
      logger?.debug?.('Torrentio cache hit', { type, id });
      return cached;
    }

    const pending = inflight.get(key);
    if (pending) {
      logger?.debug?.('Torrentio request coalesced', { type, id });
      return pending;
    }

    if (inflight.size >= maxInflight) {
      throw new Error('Torrentio concurrency limit reached');
    }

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
    try {
      return await request;
    } finally {
      if (inflight.get(key) === request) inflight.delete(key);
    }
  }

  return {
    getStreams
  };
}

module.exports = {
  createTorrentioService
};
