'use strict';

const { spawn: defaultSpawn } = require('node:child_process');
const { validInfoHash } = require('../utils/validation');
const { normalizeAudioLanguageTag } = require('../utils/languages');

const DEFAULT_WAIT_MS = 3000;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_METADATA_TIMEOUT_MS = 15000;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_FAILURE_TTL_MS = 60 * 1000;
const DEFAULT_PENDING_TTL_MS = 5 * 1000;
const DEFAULT_CACHE_MAX_ENTRIES = 500;
const DEFAULT_QUEUE_LIMIT = 128;
const MAX_FFPROBE_STDOUT_BYTES = 512 * 1024;
const MAX_FFPROBE_STDERR_BYTES = 16 * 1024;
// Many-audio-track remuxes (Russian/Ukrainian dub packs, multi-language
// hybrids) can carry 20+ distinct codec/layout/language combinations; keep a
// high cap so German/English tracks late in the list are still identified.
const MAX_AUDIO_STREAMS = 64;

const FFPROBE_SHOW_ENTRIES =
  'stream=codec_type,codec_name,profile,width,height,pix_fmt,bits_per_raw_sample,channels,channel_layout:stream_tags=language:stream_disposition=default';

function buildFfprobeArgs({ probeSize = '2M', analyzeDuration = '2M' } = {}) {
  return [
    '-v',
    'error',
    '-probesize',
    probeSize,
    '-analyzeduration',
    analyzeDuration,
    '-show_entries',
    FFPROBE_SHOW_ENTRIES,
    '-of',
    'json'
  ];
}

const FFPROBE_ARGS = Object.freeze(buildFfprobeArgs());

function codecCacheKey(infoHash, filename) {
  return `${infoHash}:${filename || ''}`;
}

function inferBitDepth(stream) {
  const raw = Number(stream?.bits_per_raw_sample);
  if (Number.isSafeInteger(raw) && raw > 0 && raw <= 16) return raw;
  const pix = String(stream?.pix_fmt || '').toLowerCase();
  if (!pix) return null;
  if (/p010|p10(?:le|be)?|10le|10be/.test(pix)) return 10;
  if (/p012|p12(?:le|be)?|12le|12be/.test(pix)) return 12;
  if (/p014|p14(?:le|be)?|14le|14be/.test(pix)) return 14;
  if (/p016|p16(?:le|be)?|16le|16be/.test(pix)) return 16;
  if (/p9(?:le|be)?|9le|9be/.test(pix)) return 9;
  if (
    /^(?:yuvj?\d+p|yuva\d+p|yuv4\d+p|gbrp|gray|gray8|nv12|nv21|nv42|rgb24|bgr24|rgba|bgra|argb|abgr|uyvy422|yuyv422)(?:le|be)?$/.test(
      pix
    )
  ) {
    return 8;
  }
  return null;
}

function normalizeLayout(layout, channels) {
  const raw = typeof layout === 'string' ? layout.trim() : '';
  if (raw) {
    if (/^stereo$/i.test(raw)) return '2.0';
    if (/^mono$/i.test(raw)) return '1.0';
    const match = /^(\d+(?:\.\d+)+)/.exec(raw);
    if (match) return match[1];
    return raw;
  }
  const count = Number(channels);
  if (Number.isSafeInteger(count) && count > 0) return `${count}ch`;
  return '';
}

function parseFfprobeOutput(output) {
  let parsed;
  try {
    parsed = JSON.parse(String(output || ''));
  } catch {
    return null;
  }
  const streams = Array.isArray(parsed?.streams) ? parsed.streams : [];
  let video = null;
  const audio = [];
  const seenAudio = new Set();
  for (const stream of streams) {
    if (!stream || typeof stream !== 'object') continue;
    if (stream.codec_type === 'video' && !video) {
      const width = Number(stream.width);
      const height = Number(stream.height);
      const codec = typeof stream.codec_name === 'string' ? stream.codec_name.trim().toLowerCase() : '';
      if (!codec) continue;
      video = {
        codec,
        profile: typeof stream.profile === 'string' ? stream.profile.trim() : '',
        width: Number.isSafeInteger(width) && width > 0 ? width : null,
        height: Number.isSafeInteger(height) && height > 0 ? height : null,
        bitDepth: inferBitDepth(stream)
      };
    } else if (stream.codec_type === 'audio') {
      const codec = typeof stream.codec_name === 'string' ? stream.codec_name.trim().toLowerCase() : '';
      if (!codec) continue;
      const channels = Number(stream.channels);
      const layout = normalizeLayout(stream.channel_layout, stream.channels);
      const tags =
        stream.tags && typeof stream.tags === 'object' ? stream.tags : {};
      const language = normalizeAudioLanguageTag(tags.language);
      const audioKey = `${codec}|${layout}|${language}`;
      if (seenAudio.has(audioKey) || audio.length >= MAX_AUDIO_STREAMS) continue;
      seenAudio.add(audioKey);
      const track = {
        codec,
        profile: typeof stream.profile === 'string' ? stream.profile.trim() : '',
        channels: Number.isSafeInteger(channels) && channels > 0 ? channels : null,
        layout,
        language
      };
      // Keep the field absent for non-default tracks so existing consumers and
      // cached entries stay compact; a truthy `default` marks the track the
      // player will pick when it has no language preference of its own.
      if (stream.disposition && Number(stream.disposition.default) === 1) {
        track.default = true;
      }
      audio.push(track);
    }
  }
  if (!video && audio.length === 0) return null;
  return { video, audio };
}

function runFfprobe({
  ffprobePath,
  url,
  timeoutMs,
  spawnImpl = defaultSpawn,
  args = FFPROBE_ARGS
}) {
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let stdout = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timer;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    try {
      child = spawnImpl(ffprobePath, [...args, '-i', url], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH || '/usr/bin:/bin' }
      });
    } catch (err) {
      finish({ ok: false, reason: 'spawn_error', message: err?.message || String(err) });
      return;
    }

    if (!child || !child.stdout || !child.stderr) {
      finish({ ok: false, reason: 'spawn_error' });
      return;
    }

    timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      finish({ ok: false, reason: 'timeout' });
    }, timeoutMs);

    child.stdout.on('data', (chunk) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_FFPROBE_STDOUT_BYTES) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish({ ok: false, reason: 'output_too_large' });
        return;
      }
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      if (settled || stderrBytes >= MAX_FFPROBE_STDERR_BYTES) return;
      stderrBytes += chunk.length;
    });
    child.on('error', (err) => {
      finish({ ok: false, reason: 'spawn_error', message: err?.message || String(err) });
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      if (signal) {
        finish({ ok: false, reason: 'killed' });
        return;
      }
      if (code !== 0) {
        finish({ ok: false, reason: 'ffprobe_failed', exitCode: code });
        return;
      }
      const parsed = parseFfprobeOutput(stdout);
      if (!parsed) {
        finish({ ok: false, reason: 'parse_error' });
        return;
      }
      finish({ ok: true, ...parsed });
    });
  });
}

/**
 * Probe video/audio codecs for stream candidates through TorrServer's
 * loopback-only responsive ?probe stream endpoint and a short-lived ffprobe
 * child process. Results are cached per infoHash:filename; failures are cached
 * briefly. probeCandidates() returns cached results and waits up to waitMs for
 * newly queued probes, while the remaining probes continue in the background
 * and populate the cache for the next listing.
 */
function createCodecProbe({
  internalUrl,
  ffprobePath = '/usr/bin/ffprobe',
  probeSize = '2M',
  analyzeDuration = '2M',
  waitMs = DEFAULT_WAIT_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  metadataTimeoutMs = DEFAULT_METADATA_TIMEOUT_MS,
  concurrency = DEFAULT_CONCURRENCY,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  failureTtlMs = DEFAULT_FAILURE_TTL_MS,
  pendingTtlMs = DEFAULT_PENDING_TTL_MS,
  cacheMaxEntries = DEFAULT_CACHE_MAX_ENTRIES,
  queueLimit = DEFAULT_QUEUE_LIMIT,
  torrServer,
  spawnImpl = defaultSpawn,
  logger,
  now = Date.now
} = {}) {
  const base = String(internalUrl || '').replace(/\/+$/, '');
  const maxConcurrency = Math.max(1, Number(concurrency) || 1);
  const ffprobeArgs = buildFfprobeArgs({ probeSize, analyzeDuration });
  const cache = new Map();
  const inflight = new Map();
  const foregroundQueue = [];
  const backgroundQueue = [];
  const maxBackgroundConcurrency = maxConcurrency > 1 ? maxConcurrency - 1 : 1;
  let active = 0;
  let activeBackground = 0;
  let cacheVersion = 0;
  let resolveObserver = null;

  function deleteCacheEntry(key) {
    if (cache.delete(key)) cacheVersion += 1;
  }

  function getCached(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= now()) {
      deleteCacheEntry(key);
      return null;
    }
    cache.delete(key);
    cache.set(key, entry);
    return entry.result;
  }

  function cacheSet(key, result) {
    const ttl =
      result.status === 'ok'
        ? cacheTtlMs
        : result.status === 'pending'
          ? pendingTtlMs
          : failureTtlMs;
    if (ttl <= 0) {
      deleteCacheEntry(key);
      return;
    }
    if (cache.has(key)) cache.delete(key);
    while (cache.size >= cacheMaxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      deleteCacheEntry(oldestKey);
    }
    cache.set(key, { result, expiresAt: now() + ttl });
    cacheVersion += 1;
  }

  function buildProbeUrl(infoHash, fileId) {
    return `${base}/stream/probe.mkv?link=${encodeURIComponent(infoHash)}&index=${fileId}&play&probe`;
  }

  async function resolveProbeFileId(infoHash, filename) {
    if (!torrServer || typeof torrServer.resolveFileIdWithStatus !== 'function') {
      return { id: null, result: null };
    }
    const result = await torrServer.resolveFileIdWithStatus(infoHash, filename, {
      timeoutMs: metadataTimeoutMs
    });
    const id =
      result && typeof result === 'object' && Object.hasOwn(result, 'id')
        ? result.id
        : result;
    return {
      id: Number.isSafeInteger(id) && id > 0 ? id : null,
      result: result && typeof result === 'object' ? result : null
    };
  }

  async function runJob(entry) {
    let fileId;
    try {
      const metadata = await resolveProbeFileId(entry.infoHash, entry.filename);
      fileId = metadata.id;
      const observer =
        typeof entry.onResolveResult === 'function'
          ? entry.onResolveResult
          : resolveObserver;
      if (observer && metadata.result) {
        try {
          observer(entry.infoHash, entry.filename, metadata.result);
        } catch {
          // Health tracking must never break codec probing.
        }
      }
    } catch (err) {
      logger?.debug?.('Codec probe metadata lookup failed', {
        infoHash: entry.infoHash,
        message: err?.message || String(err)
      });
      return { status: 'failed', reason: 'metadata_error' };
    }
    if (!fileId) return { status: 'pending', reason: 'metadata_pending' };

    const result = await runFfprobe({
      ffprobePath,
      url: buildProbeUrl(entry.infoHash, fileId),
      timeoutMs,
      spawnImpl,
      args: ffprobeArgs
    });
    if (!result.ok) {
      logger?.debug?.('Codec probe ffprobe failed', {
        infoHash: entry.infoHash,
        reason: result.reason
      });
      return { status: 'failed', reason: result.reason || 'ffprobe_failed' };
    }
    return {
      status: 'ok',
      video: result.video,
      audio: result.audio
    };
  }

  function startJob(entry, isBackground) {
    active += 1;
    if (isBackground) activeBackground += 1;
    Promise.resolve()
      .then(() => runJob(entry))
      .catch((err) => ({
        status: 'failed',
        reason: err?.message || 'probe_error'
      }))
      .then((result) => {
        cacheSet(entry.key, result);
        const pending = inflight.get(entry.key);
        if (pending) {
          inflight.delete(entry.key);
          pending.resolve(result);
        }
      })
      .finally(() => {
        active -= 1;
        if (isBackground) activeBackground -= 1;
        drain();
      });
  }

  function drain() {
    // Foreground (top-stream) probes always take the next worker slot, and one
    // slot is reserved from background probing so a new listing's top probe is
    // never queued behind background jobs.
    while (active < maxConcurrency && foregroundQueue.length > 0) {
      startJob(foregroundQueue.shift(), false);
    }
    while (
      active < maxConcurrency &&
      activeBackground < maxBackgroundConcurrency &&
      backgroundQueue.length > 0
    ) {
      startJob(backgroundQueue.shift(), true);
    }
  }

  function enqueue(entry, enqueueJob = true, foreground = true) {
    const existing = inflight.get(entry.key);
    if (existing) return { promise: existing.promise };
    if (!enqueueJob) {
      return { promise: Promise.resolve({ status: 'pending' }) };
    }
    const targetQueue = foreground ? foregroundQueue : backgroundQueue;
    if (targetQueue.length >= queueLimit) {
      logger?.debug?.('Codec probe queue full', {
        infoHash: entry.infoHash,
        foreground
      });
      return { result: { status: 'pending', reason: 'queue_full' } };
    }
    let resolve;
    const promise = new Promise((res) => {
      resolve = res;
    });
    inflight.set(entry.key, { promise, resolve });
    targetQueue.push({ ...entry });
    drain();
    return { promise };
  }

  async function probeCandidates(candidates, options = {}) {
    const results = new Map();
    const pending = [];
    const pendingKeys = [];
    const enqueueJobs = options.enqueue !== false;
    const budget = Number.isFinite(options.waitMs) ? options.waitMs : waitMs;
    const foreground =
      options.foreground === true || (options.foreground !== false && budget > 0);
    const onResolveResult =
      typeof options.onResolveResult === 'function'
        ? options.onResolveResult
        : null;

    for (const candidate of Array.isArray(candidates) ? candidates : []) {
      if (!candidate || typeof candidate !== 'object') continue;
      const infoHash =
        typeof candidate.infoHash === 'string'
          ? candidate.infoHash.trim().toLowerCase()
          : '';
      if (!validInfoHash(infoHash)) continue;
      const filename = typeof candidate.filename === 'string' ? candidate.filename : '';
      const key = codecCacheKey(infoHash, filename);
      const cached = getCached(key);
      if (cached) {
        results.set(key, cached);
        continue;
      }
      const entry = { key, infoHash, filename, onResolveResult };
      const queued = enqueue(entry, enqueueJobs, foreground);
      if (queued.result) {
        results.set(key, queued.result);
        continue;
      }
      const promise = queued.promise;
      if (enqueueJobs && promise) {
        pending.push(
          promise.then((result) => {
            if (result) results.set(key, result);
          })
        );
        pendingKeys.push(key);
      } else {
        results.set(key, { status: 'pending' });
      }
    }

    if (pending.length > 0 && budget > 0) {
      let timer;
      try {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise((resolve) => {
            timer = setTimeout(resolve, budget);
          })
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    for (const key of pendingKeys) {
      if (results.has(key)) continue;
      const cached = getCached(key);
      if (cached) results.set(key, cached);
      else results.set(key, { status: 'pending' });
    }
    return new Map(results);
  }

  function getCachedResult(infoHash, filename) {
    const key = codecCacheKey(
      String(infoHash || '').trim().toLowerCase(),
      filename || ''
    );
    return getCached(key);
  }

  function pruneExpiredCache() {
    const current = now();
    for (const [key, entry] of cache) {
      if (entry.expiresAt <= current) deleteCacheEntry(key);
    }
  }

  function getVersion() {
    pruneExpiredCache();
    return cacheVersion;
  }

  function setResolveObserver(observer) {
    resolveObserver = typeof observer === 'function' ? observer : null;
  }

  return {
    getCachedResult,
    getVersion,
    probeCandidates,
    setResolveObserver
  };
}

module.exports = {
  FFPROBE_ARGS,
  buildFfprobeArgs,
  codecCacheKey,
  createCodecProbe,
  inferBitDepth,
  normalizeLayout,
  parseFfprobeOutput
};
