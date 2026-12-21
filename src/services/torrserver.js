'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { fetchJson } = require('../utils/http');
const {
  buildMagnetLink,
  normalizeTrackerList
} = require('../utils/trackers');

const MAX_TORRSERVER_BYTES = 4 * 1024 * 1024;
const TRACKER_CACHE_TTL_MS = 60 * 60 * 1000;
const TRACKER_CACHE_MAX_ENTRIES = 1000;
const TRACKER_PERSIST_INTERVAL_MS = 5 * 60 * 1000;
const VIDEO_EXTENSION = /\.(mkv|mp4|avi|mov|webm|m4v|ts|m2ts|mpg|mpeg|wmv)$/i;
const DEFAULT_FILE_CACHE_TTL_MS = 60_000;
const FILE_CACHE_MAX_ENTRIES = 200;
const POLL_BACKOFF_AFTER_MS = 1500;
const POLL_BACKOFF_INTERVAL_MS = 250;
const POLL_SLOW_AFTER_MS = 10_000;
const POLL_SLOW_INTERVAL_MS = 1000;
const MAX_REQUESTED_TIMEOUT_MS = 600_000;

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
  noPeerTimeoutMs = 0,
  fileCacheTtlMs = DEFAULT_FILE_CACHE_TTL_MS,
  trackerCacheTtlMs = TRACKER_CACHE_TTL_MS,
  trackerCacheMaxEntries = TRACKER_CACHE_MAX_ENTRIES,
  trackerStatePath,
  fetchImpl = globalThis.fetch,
  logger,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}) {
  const base = String(internalUrl).replace(/\/+$/, '');
  const noPeerTimeout =
    Number.isFinite(noPeerTimeoutMs) && noPeerTimeoutMs > 0
      ? Math.min(noPeerTimeoutMs, MAX_REQUESTED_TIMEOUT_MS)
      : 0;
  const inflight = new Map();
  const idleWaiters = new Map();
  const fileCache = new Map();
  const trackerCache = new Map();

  let trackerStateLoaded = false;
  let lastTrackerPersistAt = 0;

  function pruneTrackerCache(timestamp) {
    let removed = 0;
    for (const [hash, entry] of trackerCache) {
      if (entry.expiresAt <= timestamp) {
        trackerCache.delete(hash);
        removed += 1;
      }
    }
    return removed;
  }

  function persistTrackerState(timestamp = now()) {
    if (!trackerStatePath || trackerCacheTtlMs <= 0) return;
    let tempPath = null;
    let fd = null;
    try {
      pruneTrackerCache(timestamp);
      const directory = path.dirname(trackerStatePath);
      if (directory && directory !== '.') {
        fs.mkdirSync(directory, { recursive: true });
      }
      const payload = JSON.stringify({
        version: 1,
        entries: [...trackerCache.entries()].map(([hash, entry]) => ({
          hash,
          trackers: entry.trackers,
          expiresAt: entry.expiresAt
        }))
      });
      tempPath = `${trackerStatePath}.tmp.${process.pid}.${crypto
        .randomBytes(6)
        .toString('hex')}`;
      fd = fs.openSync(tempPath, 'wx', 0o600);
      fs.writeFileSync(fd, payload);
      try {
        fs.fchmodSync(fd, 0o600);
      } catch {
        // best effort mode hardening
      }
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tempPath, trackerStatePath);
      tempPath = null;
      lastTrackerPersistAt = timestamp;
    } catch (err) {
      logger?.debug?.('Tracker state persist failed', {
        message: err?.message || String(err)
      });
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
      }
      if (tempPath) {
        try {
          fs.unlinkSync(tempPath);
        } catch {
          // ignore
        }
      }
    }
  }

  function loadTrackerState() {
    if (trackerStateLoaded) return;
    if (!trackerStatePath || trackerCacheTtlMs <= 0) {
      trackerStateLoaded = true;
      return;
    }
    let raw;
    try {
      raw = fs.readFileSync(trackerStatePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        trackerStateLoaded = true;
        return;
      }
      logger?.debug?.('Tracker state load failed', {
        message: err?.message || String(err)
      });
      return;
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch (err) {
      logger?.debug?.('Tracker state load failed', {
        message: err?.message || String(err)
      });
      trackerStateLoaded = true;
      return;
    }
    trackerStateLoaded = true;
    const list =
      data && Array.isArray(data.entries)
        ? data.entries
        : Array.isArray(data)
          ? data
          : [];
    const timestamp = now();
    let changed = !data || typeof data !== 'object';
    for (const item of list) {
      if (!item || typeof item !== 'object') {
        changed = true;
        continue;
      }
      const hash =
        typeof item.hash === 'string'
          ? item.hash.trim().toLowerCase()
          : typeof item.key === 'string'
            ? item.key.trim().toLowerCase()
            : '';
      const expiresAt = Number(item.expiresAt);
      const trackers = normalizeTrackerList(item.trackers);
      if (
        !/^[0-9a-f]{40}$/.test(hash) ||
        trackers.length === 0 ||
        !Number.isFinite(expiresAt) ||
        expiresAt <= timestamp
      ) {
        changed = true;
        continue;
      }
      const cappedExpiry = Math.min(expiresAt, timestamp + trackerCacheTtlMs);
      const existing = trackerCache.get(hash);
      if (existing) {
        const merged = normalizeTrackerList([
          ...existing.trackers,
          ...trackers
        ]);
        const mergedExpiry = Math.max(existing.expiresAt, cappedExpiry);
        if (
          merged.length !== existing.trackers.length ||
          merged.some((tracker, index) => tracker !== existing.trackers[index]) ||
          mergedExpiry !== existing.expiresAt
        ) {
          changed = true;
        }
        trackerCache.set(hash, {
          trackers: merged,
          expiresAt: mergedExpiry
        });
      } else {
        trackerCache.set(hash, {
          trackers,
          expiresAt: cappedExpiry
        });
      }
    }
    while (trackerCache.size > trackerCacheMaxEntries) {
      const oldest = trackerCache.keys().next().value;
      if (oldest === undefined) break;
      trackerCache.delete(oldest);
      changed = true;
    }
    if (changed) persistTrackerState(timestamp);
    lastTrackerPersistAt = timestamp;
  }

  function applyRememberTrackers(infoHash, trackers, timestamp) {
    const hash = String(infoHash || '').trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(hash)) return { length: 0, changed: false };
    const normalized = normalizeTrackerList(trackers);
    if (normalized.length === 0) return { length: 0, changed: false };
    if (trackerCacheTtlMs <= 0) {
      return { length: normalized.length, changed: false };
    }
    if (
      trackerCache.size >= trackerCacheMaxEntries &&
      !trackerCache.has(hash)
    ) {
      pruneTrackerCache(timestamp);
    }
    const existing = trackerCache.get(hash);
    const existingValid = Boolean(existing && existing.expiresAt > timestamp);
    const previous = existingValid ? existing.trackers : [];
    const merged = normalizeTrackerList([...previous, ...normalized]);
    const changed =
      !existingValid ||
      merged.length !== previous.length ||
      merged.some((tracker, index) => tracker !== previous[index]);
    trackerCache.delete(hash);
    trackerCache.set(hash, {
      trackers: merged,
      expiresAt: timestamp + trackerCacheTtlMs
    });
    while (trackerCache.size > trackerCacheMaxEntries) {
      const oldest = trackerCache.keys().next().value;
      if (oldest === undefined) break;
      trackerCache.delete(oldest);
    }
    return { length: merged.length, changed };
  }

  function rememberTrackers(infoHash, trackers) {
    loadTrackerState();
    const timestamp = now();
    const result = applyRememberTrackers(infoHash, trackers, timestamp);
    if (
      result.length > 0 &&
      (result.changed ||
        timestamp - lastTrackerPersistAt >= TRACKER_PERSIST_INTERVAL_MS)
    ) {
      persistTrackerState(timestamp);
    }
    return result.length;
  }

  function rememberTrackersMany(entries) {
    loadTrackerState();
    if (!Array.isArray(entries) || entries.length === 0) return 0;
    const timestamp = now();
    let changed = false;
    let updated = 0;
    for (const item of entries) {
      if (!item || typeof item !== 'object') continue;
      const result = applyRememberTrackers(
        item.infoHash,
        item.trackers,
        timestamp
      );
      if (result.length > 0) {
        updated += 1;
        if (result.changed) changed = true;
      }
    }
    if (
      updated > 0 &&
      (changed ||
        timestamp - lastTrackerPersistAt >= TRACKER_PERSIST_INTERVAL_MS)
    ) {
      persistTrackerState(timestamp);
    }
    return updated;
  }

  function getTrackers(infoHash) {
    loadTrackerState();
    const hash = String(infoHash || '').trim().toLowerCase();
    if (!hash) return [];
    const entry = trackerCache.get(hash);
    if (!entry) return [];
    if (entry.expiresAt <= now()) {
      trackerCache.delete(hash);
      return [];
    }
    return entry.trackers;
  }

  function addLink(infoHash) {
    return buildMagnetLink(infoHash, getTrackers(infoHash));
  }

  async function post(payload, timeoutMs, signal) {
    let data;
    try {
      data = await fetchJson(`${base}/torrents`, {
        method: 'POST',
        body: payload,
        timeoutMs,
        fetchImpl,
        maxBytes: MAX_TORRSERVER_BYTES,
        tolerateInvalidJson: true,
        signal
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

  async function getStatus(infoHash, timeoutMs, signal) {
    let status;
    try {
      status = await post({ action: 'get', hash: infoHash }, timeoutMs, signal);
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

  async function sleepWithSignal(ms, signal) {
    if (!signal) {
      await sleep(ms);
      return true;
    }
    if (signal.aborted) return false;
    let onAbort;
    const aborted = new Promise((resolve) => {
      onAbort = () => resolve(false);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    try {
      const result = await Promise.race([
        Promise.resolve()
          .then(() => sleep(ms))
          .then(() => true),
        aborted
      ]);
      return result === true && !signal.aborted;
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  async function resolveFileOnce(
    infoHash,
    filename,
    timeoutMs = resolveTimeoutMs,
    entry = null,
    signal = null
  ) {
    const abortedResult = () => ({
      id: null,
      status: entry?.statusBox?.status || null,
      aborted: true,
      added: entry?.added === true
    });
    if (signal && signal.aborted) return abortedResult();

    const cachedStatus = getCachedFileStats(infoHash);
    if (cachedStatus) {
      if (entry) entry.statusBox.status = cachedStatus;
      const cachedId = fileIdFromStatus(cachedStatus, filename);
      if (cachedId) return { id: cachedId, status: cachedStatus };
    }

    const startedAt = now();
    const deadline = startedAt + timeoutMs;
    const rememberStatus = (value) => {
      if (entry && value && typeof value === 'object') {
        entry.statusBox.status = value;
      }
    };

    try {
      const initialTimeout = Math.max(1, Math.min(requestTimeoutMs, timeoutMs));
      let status = await getStatus(infoHash, initialTimeout, signal);
      if (signal && signal.aborted) return abortedResult();
      rememberStatus(status);
      let id = fileIdFromStatus(status, filename);
      if (id) return { id, status };

      const afterGetRemaining = deadline - now();
      if (afterGetRemaining <= 0) return { id: null, status };

      // A 2xx response with no file_stats yet means the torrent already exists
      // and is still fetching metadata; only add when it was actually missing.
      let readded = false;
      if (status === null) {
        if (entry) entry.added = true;
        await post(
          { action: 'add', link: addLink(infoHash) },
          Math.max(1, Math.min(requestTimeoutMs, afterGetRemaining)),
          signal
        );
        if (signal && signal.aborted) return abortedResult();
      }

      const pollStartedAt = now();
      while (true) {
        if (signal && signal.aborted) return abortedResult();
        const remaining = deadline - now();
        if (remaining <= 0) return { id: null, status };
        const elapsed = now() - pollStartedAt;
        let interval = pollIntervalMs;
        if (elapsed >= POLL_SLOW_AFTER_MS) {
          interval = Math.max(
            interval,
            POLL_SLOW_INTERVAL_MS,
            pollIntervalMs * 2
          );
        } else if (elapsed >= POLL_BACKOFF_AFTER_MS) {
          interval = Math.max(pollIntervalMs * 2, POLL_BACKOFF_INTERVAL_MS);
        }
        const slept = await sleepWithSignal(
          Math.max(1, Math.min(interval, remaining)),
          signal
        );
        if (!slept) return abortedResult();

        const left = deadline - now();
        if (left <= 0) return { id: null, status };

        // Only a poll whose timeout was capped by the overall deadline is a
        // pending metadata result. An earlier request timeout is a transport
        // failure and must propagate instead of being recorded as a dead swarm.
        const deadlineCapped = left <= requestTimeoutMs;
        const pollTimeout = Math.max(1, Math.min(requestTimeoutMs, left));
        let polled;
        try {
          polled = await getStatus(infoHash, pollTimeout, signal);
        } catch (err) {
          if (signal && signal.aborted) return abortedResult();
          if (
            deadlineCapped &&
            /timed out/i.test(String(err?.message || ''))
          ) {
            return { id: null, status, timedOut: true };
          }
          throw err;
        }
        if (signal && signal.aborted) return abortedResult();
        status = polled;
        rememberStatus(status);
        id = fileIdFromStatus(status, filename);
        if (id) return { id, status };

        // TorrServer gives up on an add after its own internal timeout when no
        // peer answers. Keeping the probe slot for the full metadata budget
        // wastes it on a swarm that has shown nothing. Only stop early when the
        // torrent exists and reports no peers at all; connected peers or a
        // missing status document keep the normal retry path.
        if (
          noPeerTimeout > 0 &&
          status &&
          (!Array.isArray(status.file_stats) ||
            status.file_stats.length === 0) &&
          now() - pollStartedAt >= noPeerTimeout
        ) {
          const activePeers = Number(status.active_peers) || 0;
          const connectedSeeders = Number(status.connected_seeders) || 0;
          const totalPeers = Number(status.total_peers) || 0;
          if (
            activePeers === 0 &&
            connectedSeeders === 0 &&
            totalPeers === 0
          ) {
            return { id: null, status, timedOut: true, noPeers: true };
          }
        }

        // The pending torrent may have been dropped by TorrServer while we
        // were polling (for example between metadata timeout cycles); re-add it
        // once so the next polls have a live TorrServer document again.
        if (status === null && !readded) {
          const addRemaining = deadline - now();
          if (addRemaining <= 0) return { id: null, status };
          if (entry) entry.added = true;
          await post(
            { action: 'add', link: addLink(infoHash) },
            Math.max(1, Math.min(requestTimeoutMs, addRemaining)),
            signal
          );
          if (signal && signal.aborted) return abortedResult();
          readded = true;
        }
      }
    } catch (err) {
      if (signal && signal.aborted) return abortedResult();
      throw err;
    }
  }

  function attachSharedToken(result, statusBox) {
    if (!result || typeof result !== 'object') return result;
    try {
      Object.defineProperty(result, 'sharedToken', {
        value: statusBox,
        enumerable: false,
        configurable: true
      });
    } catch {
      // ignore
    }
    return result;
  }

  function hasInflightHash(hash) {
    const prefix = `${hash}:`;
    for (const key of inflight.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  function notifyResolveIdle(infoHash) {
    const hash = String(infoHash || '').trim().toLowerCase();
    if (!hash || hasInflightHash(hash)) return;
    const waiters = idleWaiters.get(hash);
    if (!waiters) return;
    idleWaiters.delete(hash);
    for (const callback of waiters) {
      try {
        callback();
      } catch {
        // best-effort cleanup hook
      }
    }
  }

  function whenResolvingIdle(infoHash, callback) {
    const hash = String(infoHash || '').trim().toLowerCase();
    if (!hash || typeof callback !== 'function') return false;
    if (!hasInflightHash(hash)) {
      Promise.resolve()
        .then(() => callback())
        .catch(() => {});
      return false;
    }
    let waiters = idleWaiters.get(hash);
    if (!waiters) {
      waiters = new Set();
      idleWaiters.set(hash, waiters);
    }
    waiters.add(callback);
    return true;
  }

  function startResolveJob(key, infoHash, filename, timeoutMs) {
    const entry = {
      promise: null,
      timeoutMs,
      statusBox: { status: null },
      controller: new AbortController(),
      waiters: 0,
      finished: false,
      added: false
    };
    const job = resolveFileOnce(
      infoHash,
      filename,
      timeoutMs,
      entry,
      entry.controller.signal
    ).then((result) => {
      const decorated = { ...result };
      if (result?.added === true || entry.added === true) {
        decorated.added = true;
      }
      return attachSharedToken(decorated, entry.statusBox);
    });
    entry.promise = job;
    inflight.set(key, entry);
    const cleanup = () => {
      entry.finished = true;
      if (inflight.get(key) === entry) inflight.delete(key);
      notifyResolveIdle(infoHash);
    };
    job.then(cleanup, cleanup);
    return entry;
  }

  function waitWithTimeout(promise, timeoutMs, entry, signal) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const currentAdded = () => entry?.added === true;
      const finish = (handler, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
        handler(value);
      };
      const onAbort = () => {
        const result = {
          id: null,
          status: entry?.statusBox?.status || null,
          aborted: true
        };
        if (currentAdded()) result.added = true;
        finish(resolve, attachSharedToken(result, entry?.statusBox));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      timer = setTimeout(() => {
        const result = {
          id: null,
          status: entry?.statusBox?.status || null,
          timedOut: true
        };
        if (currentAdded()) result.added = true;
        finish(resolve, attachSharedToken(result, entry?.statusBox));
      }, timeoutMs);
      Promise.resolve(promise).then(
        (value) => finish(resolve, value),
        (err) => finish(reject, err)
      );
    });
  }

  async function resolveFileIdWithStatus(infoHash, filename, options = {}) {
    const requested =
      options && typeof options === 'object' ? Number(options.timeoutMs) : NaN;
    const requestedTimeout =
      Number.isFinite(requested) && requested > 0
        ? Math.min(MAX_REQUESTED_TIMEOUT_MS, Math.max(1, Math.round(requested)))
        : null;
    const waitTimeout = requestedTimeout || resolveTimeoutMs;
    const signal =
      options && typeof options === 'object' && options.signal
        ? options.signal
        : null;
    const key = `${infoHash}:${filename || ''}`;
    let entry = inflight.get(key);
    if (!entry) {
      const jobTimeout = requestedTimeout
        ? Math.max(resolveTimeoutMs, requestedTimeout)
        : resolveTimeoutMs;
      entry = startResolveJob(key, infoHash, filename, jobTimeout);
    } else if (requestedTimeout && requestedTimeout > entry.timeoutMs) {
      // A longer waiter (late metadata watcher or /play pending wait) must
      // extend an already-running shorter job instead of inheriting its early
      // deadline. Keep the prior status while waiting for the existing job,
      // then continue polling for the remaining requested budget.
      const prior = entry;
      const startedAt = now();
      const extended = {
        promise: null,
        timeoutMs: requestedTimeout,
        statusBox: prior.statusBox,
        controller: new AbortController(),
        waiters: 0,
        finished: false,
        added: prior.added === true,
        prior,
        priorReleased: false
      };
      prior.waiters = (prior.waiters || 0) + 1;
      const releasePrior = () => {
        if (extended.priorReleased || !extended.prior) return;
        extended.priorReleased = true;
        const dependency = extended.prior;
        dependency.waiters = Math.max(0, (dependency.waiters || 1) - 1);
        if (dependency.waiters === 0 && !dependency.finished) {
          try {
            dependency.controller?.abort();
          } catch {
            // ignore
          }
        }
      };
      extended.releasePrior = releasePrior;
      const extendedPromise = prior.promise
        .then((priorResult) => {
          if (priorResult && priorResult.added === true) {
            extended.added = true;
          }
          if (
            priorResult &&
            priorResult.id !== null &&
            priorResult.id !== undefined
          ) {
            return priorResult;
          }
          if (extended.controller.signal.aborted) {
            const aborted = {
              id: null,
              status: extended.statusBox.status || null,
              aborted: true
            };
            if (extended.added) aborted.added = true;
            return attachSharedToken(aborted, extended.statusBox);
          }
          const remaining = Math.max(
            1,
            requestedTimeout - (now() - startedAt)
          );
          return resolveFileOnce(
            infoHash,
            filename,
            remaining,
            extended,
            extended.controller.signal
          );
        })
        .then((result) => {
          const decorated = { ...result };
          if (result?.added === true || extended.added === true) {
            decorated.added = true;
          }
          return attachSharedToken(decorated, extended.statusBox);
        })
        .finally(() => {
          releasePrior();
        });
      extended.promise = extendedPromise;
      inflight.set(key, extended);
      const cleanupExtended = () => {
        extended.finished = true;
        if (inflight.get(key) === extended) inflight.delete(key);
        notifyResolveIdle(infoHash);
      };
      extendedPromise.then(cleanupExtended, cleanupExtended);
      entry = extended;
    }

    entry.waiters = (entry.waiters || 0) + 1;
    let timedOut = false;
    try {
      if (signal && signal.aborted) {
        const aborted = {
          id: null,
          status: entry?.statusBox?.status || null,
          aborted: true
        };
        if (entry?.added === true) aborted.added = true;
        return attachSharedToken(aborted, entry?.statusBox);
      }
      if (!signal && waitTimeout >= entry.timeoutMs) return await entry.promise;
      const result = await waitWithTimeout(
        entry.promise,
        waitTimeout,
        entry,
        signal
      );
      if (result && result.timedOut === true) timedOut = true;
      return result;
    } finally {
      entry.waiters = Math.max(0, (entry.waiters || 1) - 1);
      if (
        ((signal && signal.aborted) || timedOut) &&
        entry.waiters === 0 &&
        !entry.finished
      ) {
        try {
          entry.controller?.abort();
        } catch {
          // ignore
        }
        if (typeof entry.releasePrior === 'function') {
          entry.releasePrior();
        }
        if (inflight.get(key) === entry) inflight.delete(key);
        notifyResolveIdle(infoHash);
      }
    }
  }

  async function resolveFileId(infoHash, filename) {
    const result = await resolveFileIdWithStatus(infoHash, filename);
    return result ? result.id : null;
  }

  async function dropTorrent(infoHash) {
    const hash = String(infoHash || '').trim().toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(hash)) return false;
    try {
      await post(
        { action: 'drop', hash },
        Math.min(requestTimeoutMs, 2000)
      );
      return true;
    } catch (err) {
      logger?.debug?.('TorrServer drop failed', {
        message: err?.message || String(err)
      });
      return false;
    }
  }

  function isResolvingHash(infoHash) {
    const hash = String(infoHash || '').trim().toLowerCase();
    if (!hash) return false;
    return hasInflightHash(hash);
  }

  function hasCachedFileStats(infoHash) {
    if (!infoHash) return false;
    const status = getCachedFileStats(String(infoHash).trim().toLowerCase());
    return Boolean(
      status &&
        Array.isArray(status.file_stats) &&
        status.file_stats.length > 0
    );
  }

  return {
    dropTorrent,
    hasCachedFileStats,
    isResolvingHash,
    rememberTrackers,
    rememberTrackersMany,
    resolveFileId,
    resolveFileIdWithStatus,
    whenResolvingIdle
  };
}

module.exports = {
  createTorrServerResolver,
  selectFileId
};
