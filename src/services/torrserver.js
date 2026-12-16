'use strict';

const { fetchJson } = require('../utils/http');

const MAX_TORRSERVER_BYTES = 4 * 1024 * 1024;
const VIDEO_EXTENSION = /\.(mkv|mp4|avi|mov|webm|m4v|ts|m2ts|mpg|mpeg|wmv)$/i;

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
  fetchImpl = globalThis.fetch,
  logger,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
}) {
  const base = String(internalUrl).replace(/\/+$/, '');
  const inflight = new Map();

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

  async function getStatus(infoHash, timeoutMs) {
    let status;
    try {
      status = await post({ action: 'get', hash: infoHash }, timeoutMs);
    } catch (err) {
      // Preserve the legacy TorrServer behavior where a missing torrent is
      // reported with 400/404 and should fall through to action:add.
      if (err && (err.status === 400 || err.status === 404)) {
        logger?.debug?.('TorrServer reports torrent missing', {
          status: err.status
        });
        return null;
      }
      throw err;
    }
    return status && typeof status === 'object' ? status : null;
  }

  async function resolveFileOnce(infoHash, filename) {
    const startedAt = now();
    const deadline = startedAt + resolveTimeoutMs;

    const initialTimeout = Math.max(1, Math.min(requestTimeoutMs, resolveTimeoutMs));
    let status = await getStatus(infoHash, initialTimeout);
    let id = fileIdFromStatus(status, filename);
    if (id) return { id, status };

    const afterGetRemaining = deadline - now();
    if (afterGetRemaining <= 0) return { id: null, status };

    // A 2xx response with no file_stats yet means the torrent already exists
    // and is still fetching metadata; only add when it was actually missing.
    if (status === null) {
      await post(
        { action: 'add', link: infoHash },
        Math.max(1, Math.min(requestTimeoutMs, afterGetRemaining))
      );
    }

    while (true) {
      const remaining = deadline - now();
      if (remaining <= 0) return { id: null, status };
      await sleep(Math.max(1, Math.min(pollIntervalMs, remaining)));

      const left = deadline - now();
      if (left <= 0) return { id: null, status };

      status = await getStatus(
        infoHash,
        Math.max(1, Math.min(requestTimeoutMs, left))
      );
      id = fileIdFromStatus(status, filename);
      if (id) return { id, status };
    }
  }

  async function resolveFileIdWithStatus(infoHash, filename) {
    const key = `${infoHash}:${filename || ''}`;
    const pending = inflight.get(key);
    if (pending) return pending;

    const job = resolveFileOnce(infoHash, filename);
    inflight.set(key, job);
    try {
      return await job;
    } finally {
      if (inflight.get(key) === job) inflight.delete(key);
    }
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
