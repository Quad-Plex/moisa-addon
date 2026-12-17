'use strict';

const { fetchJson } = require('../utils/http');

const MAX_TORRSERVER_BYTES = 4 * 1024 * 1024;
const VIDEO_EXTENSION = /\.(mkv|mp4|avi|mov|webm|m4v|ts|m2ts|mpg|mpeg|wmv)$/i;
const DEFAULT_FILE_CACHE_TTL_MS = 60_000;
const FILE_CACHE_MAX_ENTRIES = 200;
const POLL_BACKOFF_AFTER_MS = 1500;
const POLL_BACKOFF_INTERVAL_MS = 250;

function basename(value) {
  return String(value || '')
    .split(/[\\/]/)
    .pop()
    .trim()
    .toLowerCase();
}

function isVideoFile(file) {
  return VIDEO_EXTENSION.test(String(file?.path || ''));
}

function usableFiles(files) {
  if (!Array.isArray(files)) return [];
  return files.filter((file) => {
    if (!file || typeof file !== 'object') return false;
    const id = Number(file.id);
    return Number.isSafeInteger(id) && id > 0;
  });
}

/**
 * Pick TorrServer's 1-based file id for a Torrentio candidate.
 *
 * Prefer a video file whose basename matches Torrentio's filename hint, then
 * a video path ending in that filename, then the largest video file. If a
 * torrent has no recognized video extension, fall back to the largest file.
 * Subtitles/readme files are never selected by an exact basename match.
 */
function selectFileId(files, filename) {
  const usable = usableFiles(files);
  if (usable.length === 0) return null;

  const videos = usable.filter(isVideoFile);
  const wanted = basename(filename);

  if (wanted && videos.length > 0) {
    const exact = videos.find((file) => basename(file.path) === wanted);
    if (exact) return Number(exact.id);

    const suffix = videos.find((file) =>
      String(file.path || '')
        .trim()
        .toLowerCase()
        .endsWith(wanted)
    );
    if (suffix) return Number(suffix.id);
  }

  const pool = videos.length > 0 ? videos : usable;
  let largest = null;
  for (const file of pool) {
    const length = Number(file.length) || 0;
    if (!largest || length > (Number(largest.length) || 0)) {
      largest = file;
    }
  }
  return largest ? Number(largest.id) : null;
}

function createTorrServerResolver({
  internalUrl,
  requestTimeoutMs = 3000,
  pollIntervalMs = 350,
  resolveTimeoutMs = 8000,
  fileCacheTtlMs = DEFAULT_FILE_CACHE_TTL_MS,
  fetchImpl = globalThis.fetch,
  logger,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}) {
  const base = String(internalUrl).replace(/\/+$/, '');
  const inflight = new Map();
  const fileCache = new Map();

  async function post(payload, timeoutMs) {
    let data;
    try {
      data = await fetchJson(`${base}/torrents`, {
        method: 'POST',
        body: payload,
        timeoutMs,
        fetchImpl,
        maxBytes: MAX_TORRSERVER_BYTES,
        tolerateInvalidJson: true
      });
    } catch (err) {
      if (err && err.status !== undefined) {
        const log =
          err.status === 400 || err.status === 404 ? 'debug' : 'warn';
        logger?.[log]?.('TorrServer API HTTP error', {
          action: payload.action,
          status: err.status
        });
      }
      throw err;
    }
    return data && typeof data === 'object' ? data : null;
  }

  function fileIdFromStatus(status, filename) {
    if (
      status &&
      Array.isArray(status.file_stats) &&
      status.file_stats.length > 0
    ) {
      return selectFileId(status.file_stats, filename);
    }
    return null;
  }

  function deleteFileCache(infoHash) {
    fileCache.delete(infoHash);
  }

  function pruneFileCache(timestamp) {
    for (const [infoHash, entry] of fileCache) {
      if (entry.expiresAt <= timestamp) fileCache.delete(infoHash);
    }
  }

  function getCachedFileStats(infoHash) {
    if (fileCacheTtlMs <= 0) return null;
    const entry = fileCache.get(infoHash);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      fileCache.delete(infoHash);
      return null;
    }
    fileCache.delete(infoHash);
    fileCache.set(infoHash, entry);
    return entry.status;
  }

  function cacheFileStats(infoHash, status) {
    if (
      fileCacheTtlMs <= 0 ||
      !status ||
      !Array.isArray(status.file_stats) ||
      status.file_stats.length === 0
    ) {
      return;
    }
    const timestamp = now();
    pruneFileCache(timestamp);
    if (fileCache.has(infoHash)) fileCache.delete(infoHash);
    while (fileCache.size >= FILE_CACHE_MAX_ENTRIES) {
      const oldestKey = fileCache.keys().next().value;
      if (oldestKey === undefined) break;
      fileCache.delete(oldestKey);
    }
    fileCache.set(infoHash, {
      status: { ...status, file_stats: status.file_stats },
      expiresAt: timestamp + fileCacheTtlMs
    });
  }

  async function getStatus(infoHash, timeoutMs) {
    let status;
    try {
      status = await post({ action: 'get', hash: infoHash }, timeoutMs);
    } catch (err) {
      // Preserve the legacy TorrServer behavior where a missing torrent is
      // reported with 400/404 and should fall through to action:add.
      if (err && (err.status === 400 || err.status === 404)) {
        deleteFileCache(infoHash);
        logger?.debug?.('TorrServer reports torrent missing', {
          status: err.status
        });
        return null;
      }
      deleteFileCache(infoHash);
      throw err;
    }
    const result = status && typeof status === 'object' ? status : null;
    if (result) cacheFileStats(infoHash, result);
    else deleteFileCache(infoHash);
    return result;
  }

  async function resolveFileOnce(infoHash, filename, timeoutMs = resolveTimeoutMs) {
    const cachedStatus = getCachedFileStats(infoHash);
    if (cachedStatus) {
      const cachedId = fileIdFromStatus(cachedStatus, filename);
      if (cachedId) return { id: cachedId, status: cachedStatus };
    }

    const startedAt = now();
    const deadline = startedAt + timeoutMs;

    const initialTimeout = Math.max(1, Math.min(requestTimeoutMs, timeoutMs));
    let status = await getStatus(infoHash, initialTimeout);
    let id = fileIdFromStatus(status, filename);
    if (id) return { id, status };

    const afterGetRemaining = deadline - now();
    if (afterGetRemaining <= 0) return { id: null, status };

    // A 2xx response with no file_stats yet means the torrent already exists
    // and is still fetching metadata; only add when it was actually missing.
    let readded = false;
    if (status === null) {
      await post(
        { action: 'add', link: infoHash },
        Math.max(1, Math.min(requestTimeoutMs, afterGetRemaining))
      );
    }

    const pollStartedAt = now();
    while (true) {
      const remaining = deadline - now();
      if (remaining <= 0) return { id: null, status };
      const elapsed = now() - pollStartedAt;
      const interval =
        elapsed >= POLL_BACKOFF_AFTER_MS
          ? Math.max(pollIntervalMs * 2, POLL_BACKOFF_INTERVAL_MS)
          : pollIntervalMs;
      await sleep(Math.max(1, Math.min(interval, remaining)));

      const left = deadline - now();
      if (left <= 0) return { id: null, status };

      status = await getStatus(
        infoHash,
        Math.max(1, Math.min(requestTimeoutMs, left))
      );
      id = fileIdFromStatus(status, filename);
      if (id) return { id, status };

      // The pending torrent may have been dropped by TorrServer while we
      // were polling (for example between metadata timeout cycles); re-add it
      // once so the next polls have a live TorrServer document again.
      if (status === null && !readded) {
        const addRemaining = deadline - now();
        if (addRemaining <= 0) return { id: null, status };
        await post(
          { action: 'add', link: infoHash },
          Math.max(1, Math.min(requestTimeoutMs, addRemaining))
        );
        readded = true;
      }
    }
  }

  function startResolveJob(key, infoHash, filename, timeoutMs) {
    const job = resolveFileOnce(infoHash, filename, timeoutMs);
    const entry = { promise: job, timeoutMs };
    inflight.set(key, entry);
    const cleanup = () => {
      if (inflight.get(key) === entry) inflight.delete(key);
    };
    job.then(cleanup, cleanup);
    return entry;
  }

  function waitWithTimeout(promise, timeoutMs) {
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ id: null, status: null }), timeoutMs);
      timer.unref?.();
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer) clearTimeout(timer);
    });
  }

  async function resolveFileIdWithStatus(infoHash, filename, options = {}) {
    const requested =
      options && typeof options === 'object' ? Number(options.timeoutMs) : NaN;
    const requestedTimeout =
      Number.isFinite(requested) && requested > 0
        ? Math.min(120000, Math.max(1, Math.round(requested)))
        : null;
    const waitTimeout = requestedTimeout || resolveTimeoutMs;
    const key = `${infoHash}:${filename || ''}`;
    let entry = inflight.get(key);
    if (!entry) {
      // A probe may ask for a longer deadline than the default /play lookup;
      // the shared job gets the longer deadline and every caller still races
      // its own deadline without cancelling the shared work. When /play
      // started the job first, probes join its existing 8 s deadline.
      const jobTimeout = requestedTimeout
        ? Math.max(resolveTimeoutMs, requestedTimeout)
        : resolveTimeoutMs;
      entry = startResolveJob(key, infoHash, filename, jobTimeout);
    }
    if (waitTimeout >= entry.timeoutMs) return entry.promise;
    return waitWithTimeout(entry.promise, waitTimeout);
  }

  async function resolveFileId(infoHash, filename) {
    const result = await resolveFileIdWithStatus(infoHash, filename);
    return result ? result.id : null;
  }

  return {
    resolveFileId,
    resolveFileIdWithStatus
  };
}

module.exports = {
  createTorrServerResolver,
  selectFileId
};
