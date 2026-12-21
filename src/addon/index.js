'use strict';

const pkg = require('../../package.json');
const {
  validFilename,
  validId,
  validInfoHash,
  validType
} = require('../utils/validation');
const {
  audioSurroundRank,
  detectAudioLanguages,
  isCamReleaseCandidate,
  isHeavyRemuxCandidate,
  isTrailerOrSampleCandidate,
  normalizeVideoCodec,
  parseQualityBreakdown,
  parseQualityScore,
  parseSeederInfo,
  parseSeeders,
  parseSizeBytes,
  parseVideoCodec,
  selectStreamCandidates
} = require('../services/streamSelector');
const { codecCacheKey } = require('../services/codecProbe');
const { createReadinessStore } = require('../services/readinessStore');
const { extractTrackerUrls } = require('../utils/trackers');
const {
  canonicalAudioLanguageTag,
  formatAudioLanguageTag,
  normalizeAudioLanguageTag
} = require('../utils/languages');

const MAX_FILE_INDEX = 100000;
const PREFETCH_TTL_MS = 20_000;
const PREFETCH_CACHE_LIMIT = 100;
const SWARM_HEALTH_TTL_MS = 5 * 60_000;
const SWARM_DEAD_TTL_MS = 6 * 60 * 60_000;
const SWARM_HEALTH_CACHE_LIMIT = 300;
const SWARM_TIMEOUT_THRESHOLD = 2;
const SWARM_SLOW_TIMEOUT_THRESHOLD = 2;
const PREFETCH_MAX_CONCURRENCY = 2;
const PREFETCH_QUEUE_LIMIT = 64;
const LATE_PREFETCH_MAX_CONCURRENCY = 2;
const LATE_PREFETCH_QUEUE_LIMIT = 32;
const LATE_PREFETCH_QUEUE_TTL_MS = PREFETCH_TTL_MS;
const WARMUP_MAX_CONCURRENCY = 2;
const WARMUP_QUEUE_LIMIT = 32;
const MAX_AUDIO_LANGUAGE_LABELS = 6;
const DEFAULT_PRIORITY_BITRATE_MBPS = 10;
const MIN_PLAUSIBLE_BITRATE_MBPS = 0.5;
const MIN_PLAUSIBLE_MEDIA_SIZE_BYTES = 1024 * 1024;
const FLAG_CHAR_REGEX = /[\u{1F1E6}-\u{1F1FF}]{2}/u;

function computeMediaBitrateMbps(sizeBytes, runtimeMinutes) {
  const runtime = Number(runtimeMinutes);
  if (
    !Number.isFinite(sizeBytes) ||
    sizeBytes <= 0 ||
    !Number.isFinite(runtime) ||
    runtime <= 0
  ) {
    return null;
  }
  return (sizeBytes * 8) / (runtime * 60) / 1e6;
}

function isImplausibleMediaSize(sizeBytes, runtimeMinutes) {
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) return false;
  if (sizeBytes < MIN_PLAUSIBLE_MEDIA_SIZE_BYTES) return true;
  const bitrateMbps = computeMediaBitrateMbps(sizeBytes, runtimeMinutes);
  return (
    bitrateMbps !== null &&
    bitrateMbps < MIN_PLAUSIBLE_BITRATE_MBPS
  );
}

/**
 * Bytes a readiness probe must actually receive. With readySeconds > 0 the
 * target follows the file's estimated bitrate (a few seconds of content,
 * clamped to 2 MiB..configured target) instead of a fixed 8 MiB that is 32 s
 * of a 2 Mbps stream but one second of a 66 Mbps remux.
 */
function readinessReadyBytesFor(
  candidate,
  runtimeMinutes,
  configuredBytes,
  readySeconds
) {
  const configured = Number(configuredBytes);
  const ceiling =
    Number.isSafeInteger(configured) && configured > 0 ? configured : 0;
  if (!ceiling || !(Number(readySeconds) > 0)) return ceiling;
  const sizeBytes = parseSizeBytes(candidate);
  const bitrateMbps = computeMediaBitrateMbps(sizeBytes, runtimeMinutes);
  if (!Number.isFinite(bitrateMbps) || bitrateMbps <= 0) return ceiling;
  const target = Math.ceil((bitrateMbps * 1e6 * Number(readySeconds)) / 8);
  const floor = Math.min(2 * 1024 * 1024, ceiling);
  return Math.max(floor, Math.min(ceiling, target));
}

/**
 * Readiness probes race several torrents on one tunnel. A per-stream rate
 * measured while N streams transfer is roughly 1/N of what that stream could
 * sustain alone, so an otherwise playable high-bitrate file can fail the
 * bitrate test purely because its siblings were downloading. Multiplying by
 * the peak number of concurrently transferring probes estimates solo
 * throughput; it is opt-in because it can over-admit when siblings were idle.
 */
function effectiveMeasuredMbps(measuredMbps, concurrentWarmups, shareBandwidth) {
  const measured = Number(measuredMbps);
  if (!Number.isFinite(measured) || measured <= 0) return measured;
  if (!shareBandwidth) return measured;
  const concurrent = Number(concurrentWarmups);
  return measured * (Number.isFinite(concurrent) && concurrent > 1 ? concurrent : 1);
}

const MANIFEST = Object.freeze({
  id: 'org.stremio.moisa.addon',
  version: pkg.version,
  name: 'Moisa',
  description:
    'Stremio addon that resolves Torrentio, Comet, optional MediaFusion, Knaben and TorrentGalaxy streams through TorrServer with filename-based file selection and caching.',
  resources: ['stream'],
  types: ['movie', 'series'],
  idPrefixes: ['tt'],
  catalogs: []
});

/**
 * Normalize Torrentio/Comet behaviorHints.filename to the basename TorrServer's
 * file_stats paths can be matched against. Sources sometimes send a whole
 * relative path (or a path longer than the 255-char URL limit); keeping the
 * basename preserves filename-based file selection in both cases instead of
 * silently falling back to the largest file.
 */
function normalizeFilenameHint(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  const base = raw.split(/[\\/]/).pop().trim();
  return base && validFilename(base) ? base : '';
}

function toNonNegativeInteger(value, max = MAX_FILE_INDEX) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string' && !/^\d+$/.test(value.trim())) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= max
    ? parsed
    : undefined;
}

const VIDEO_CODEC_LABELS = Object.freeze({
  av1: 'AV1',
  hevc: 'HEVC',
  h264: 'H.264',
  vp9: 'VP9',
  vp8: 'VP8',
  mpeg4: 'MPEG-4',
  mpeg2video: 'MPEG-2',
  vc1: 'VC-1'
});
const AUDIO_CODEC_LABELS = Object.freeze({
  opus: 'Opus',
  aac: 'AAC',
  ac3: 'AC-3',
  eac3: 'E-AC-3',
  dts: 'DTS',
  truehd: 'TrueHD',
  flac: 'FLAC',
  mp3: 'MP3',
  vorbis: 'Vorbis',
  aac_latm: 'AAC-LATM'
});

function formatVideoCodec(video) {
  if (!video || !video.codec) return '';
  const codec = VIDEO_CODEC_LABELS[video.codec] || video.codec.toUpperCase();
  const parts = [codec];
  if (video.bitDepth) parts.push(`${video.bitDepth}-bit`);
  if (video.width && video.height) parts.push(`${video.width}x${video.height}`);
  return parts.join(' ');
}

function formatAudioCodecs(audio) {
  if (!Array.isArray(audio)) return '';
  const labels = [];
  for (const stream of audio) {
    if (!stream || !stream.codec) continue;
    const codec = AUDIO_CODEC_LABELS[stream.codec] || stream.codec.toUpperCase();
    const label = stream.layout ? `${codec} ${stream.layout}` : codec;
    if (!labels.includes(label)) labels.push(label);
  }
  if (labels.length === 0) return '';
  if (labels.length <= 3) return labels.join(', ');
  return `${labels.slice(0, 3).join(', ')} (+${labels.length - 3})`;
}

function formatCodecSummary(codec) {
  if (!codec) return '';
  if (codec.status === 'pending') return ' · Codec: probing';
  if (codec.status !== 'ok') return ' · Codec: unavailable';
  const parts = [];
  const video = formatVideoCodec(codec.video);
  const audio = formatAudioCodecs(codec.audio);
  if (video) parts.push(`Video: ${video}`);
  if (audio) parts.push(`Audio codec: ${audio}`);
  if (parts.length === 0) return ' · Codec: unavailable';
  return ` · ${parts.join(' · ')}`;
}

function probedAudioLanguageInfo(codec) {
  if (
    !codec ||
    codec.status !== 'ok' ||
    !Array.isArray(codec.audio) ||
    codec.audio.length === 0
  ) {
    return null;
  }
  const languages = [];
  let untagged = false;
  for (const stream of codec.audio) {
    const language = normalizeAudioLanguageTag(stream && stream.language);
    if (!language) {
      untagged = true;
      continue;
    }
    if (!languages.includes(language)) languages.push(language);
  }
  if (languages.length === 0) return null;
  return { languages, complete: !untagged };
}

function orderProbedAudioLanguages(languages, configuredLanguages) {
  const preferred =
    Array.isArray(configuredLanguages) && configuredLanguages.length > 0
      ? configuredLanguages
      : ['ger', 'eng'];
  const ordered = [];
  for (const target of preferred) {
    for (const language of languages) {
      const canonical = canonicalAudioLanguageTag(language);
      if ((canonical === target || language === target) && !ordered.includes(language)) {
        ordered.push(language);
      }
    }
  }
  for (const language of languages) {
    if (!ordered.includes(language)) ordered.push(language);
  }
  return ordered;
}

function probedAudioUntagged(codec) {
  if (
    !codec ||
    codec.status !== 'ok' ||
    !Array.isArray(codec.audio) ||
    codec.audio.length === 0
  ) {
    return false;
  }
  return codec.audio.some(
    (stream) => !normalizeAudioLanguageTag(stream && stream.language)
  );
}

function probedDefaultAudioLanguage(codec) {
  if (
    !codec ||
    codec.status !== 'ok' ||
    !Array.isArray(codec.audio)
  ) {
    return '';
  }
  for (const stream of codec.audio) {
    if (!stream || stream.default !== true) continue;
    const language = normalizeAudioLanguageTag(stream.language);
    if (language) return language;
  }
  return '';
}

function probedAudioLayouts(codec) {
  if (!codec || codec.status !== 'ok' || !Array.isArray(codec.audio)) {
    return [];
  }
  const layouts = [];
  for (const stream of codec.audio) {
    const layout = stream && typeof stream.layout === 'string' ? stream.layout : '';
    if (layout && !layouts.includes(layout)) layouts.push(layout);
  }
  return layouts;
}

function formatAudioLine(candidate, codec, options = {}) {
  const probed = probedAudioLanguageInfo(codec);
  const hasUntaggedProbedAudio = probedAudioUntagged(codec);
  if (probed) {
    const labels = [];
    const ordered = orderProbedAudioLanguages(
      probed.languages,
      options && options.languages
    );
    for (const language of ordered) {
      const label = formatAudioLanguageTag(language);
      if (label && !labels.includes(label)) labels.push(label);
    }
    if (labels.length > 0) {
      let shown =
        labels.length > MAX_AUDIO_LANGUAGE_LABELS
          ? `${labels.slice(0, MAX_AUDIO_LANGUAGE_LABELS).join(' / ')} (+${labels.length - MAX_AUDIO_LANGUAGE_LABELS})`
          : labels.join(' / ');
      const defaultLanguage = probedDefaultAudioLanguage(codec);
      const preferredLanguage =
        options && Array.isArray(options.languages) && options.languages.length > 0
          ? options.languages[0]
          : 'ger';
      if (
        defaultLanguage &&
        canonicalAudioLanguageTag(defaultLanguage) !== preferredLanguage
      ) {
        shown += ` (default: ${formatAudioLanguageTag(defaultLanguage)})`;
      }
      if (hasUntaggedProbedAudio) shown += ' (untagged tracks)';
      return `Audio: ${shown}${formatCodecSummary(codec)}`;
    }
  }
  const ignoreTitles = options && options.ignoreTitles;
  const originalLanguage = options && options.originalLanguage;
  const detected = detectAudioLanguages(candidate, { ignoreTitles });
  const labels = [];
  const configured =
    options && Array.isArray(options.languages) && options.languages.length > 0
      ? options.languages
      : ['ger', 'eng'];
  for (const language of configured) {
    if (detected.languages.has(language)) {
      const label = formatAudioLanguageTag(language);
      if (label && !labels.includes(label)) labels.push(label);
    }
  }
  let inferredLabel = '';
  if (
    labels.length === 0 &&
    !detected.hasSignal &&
    typeof originalLanguage === 'string' &&
    (originalLanguage === 'ger' || originalLanguage === 'eng')
  ) {
    inferredLabel = formatAudioLanguageTag(originalLanguage);
  }
  const base =
    labels.length > 0
      ? `Audio: ${labels.join(' / ')}${hasUntaggedProbedAudio ? ' (probe untagged)' : ''}`
      : inferredLabel
        ? `Audio: ${inferredLabel} (inferred${hasUntaggedProbedAudio ? '; probe untagged' : ''})`
        : detected.hasSignal
          ? `Audio: 🌐 Other${hasUntaggedProbedAudio ? ' (probe untagged)' : ''}`
          : 'Audio: ❓ Unknown';
  return `${base}${formatCodecSummary(codec)}`;
}

function formatStreamTitle(candidate, fallbackTitle, codec, options = {}) {
  const rawTitle = String(candidate?.title || fallbackTitle || 'Moisa stream');
  const audioLine = formatAudioLine(candidate, codec, options);
  const lines = rawTitle
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !FLAG_CHAR_REGEX.test(line));
  // Stremio on Android TV shows only ~5 lines. Keep the primary release line
  // separate, collapse all remaining source metadata lines (Comet often emits
  // one emoji field per line) into one long line, then append the audio/codec
  // line: at most 3 lines and long lines are fine.
  const output = [];
  if (lines.length > 0) {
    output.push(lines[0]);
    if (lines.length > 1) {
      output.push(lines.slice(1).join(' | '));
    }
  }
  output.push(audioLine);
  return output.join('\n');
}

function buildPlayProxyUrl({
  selfBase,
  infoHash,
  type,
  id,
  season,
  episode,
  filename,
  fileIndex
}) {
  if (!selfBase || !validInfoHash(infoHash)) return null;

  const base = String(selfBase).replace(/\/+$/, '');
  const params = new URLSearchParams();
  params.set('infoHash', infoHash);
  params.set('type', type);
  params.set('id', id);

  if (filename) params.set('filename', filename);
  if (season !== undefined && season !== null) {
    params.set('season', String(season));
  }
  if (episode !== undefined && episode !== null) {
    params.set('episode', String(episode));
  }
  if (fileIndex !== undefined && fileIndex !== null) {
    params.set('fileIndex', String(fileIndex));
  }

  return `${base}/play?${params.toString()}`;
}

function parseSeriesInfo(type, id, extra) {
  let season;
  let episode;

  if (type === 'series') {
    const idParts = String(id).split(':');
    if (idParts.length >= 3) {
      season = toNonNegativeInteger(idParts[idParts.length - 2]);
      episode = toNonNegativeInteger(idParts[idParts.length - 1]);
    }

    if (extra) {
      if (season === undefined) season = toNonNegativeInteger(extra.season);
      if (episode === undefined) episode = toNonNegativeInteger(extra.episode);
    }
  }

  return { season, episode };
}

function buildStremioStreams({
  candidates,
  type,
  id,
  selfBase,
  season,
  episode,
  maxStreams,
  codecs,
  ignoreTitles = [],
  originalLanguage = null,
  languages = ['ger', 'eng'],
  logger
}) {
  const streams = [];

  for (const [index, candidate] of candidates.entries()) {
    if (streams.length >= maxStreams) break;
    if (!candidate || typeof candidate !== 'object') continue;

    const infoHash =
      typeof candidate.infoHash === 'string'
        ? candidate.infoHash.trim().toLowerCase()
        : '';
    if (!validInfoHash(infoHash)) {
      logger?.warn?.('Skipping candidate with invalid or missing infoHash', {
        type,
        id,
        index
      });
      continue;
    }

    const rawFilename =
      candidate.behaviorHints &&
      typeof candidate.behaviorHints.filename === 'string'
        ? candidate.behaviorHints.filename
        : '';
    const filename = normalizeFilenameHint(rawFilename);

    const title = formatStreamTitle(
      candidate,
      candidate.title || filename || candidate.name || 'Moisa stream',
      codecs instanceof Map
        ? codecs.get(codecCacheKey(infoHash, filename))
        : undefined,
      { ignoreTitles, originalLanguage, languages }
    );
    const name =
      candidate.name || (filename ? `Moisa • ${filename}` : 'Moisa');

    const streamUrl = buildPlayProxyUrl({
      selfBase,
      infoHash,
      type,
      id,
      season,
      episode,
      filename,
      fileIndex: toNonNegativeInteger(candidate.fileIdx)
    });

    if (!streamUrl) {
      logger?.warn?.('Failed to build play proxy URL for candidate', {
        type,
        id,
        index
      });
      continue;
    }

    streams.push({ name, title, url: streamUrl });
  }

  return streams;
}

function createAddon({
  config,
  torrentio,
  torrServer,
  streamWarmup,
  readinessStore: providedReadinessStore,
  codecProbe,
  metadata,
  logger,
  now = Date.now
}) {
  const selectedCandidatesCache = new WeakMap();
  const prefetchedAt = new Map();
  const prefetchQueue = [];
  const prefetchKeysInFlight = new Set();
  const lateQueue = [];
  const lateKeysInFlight = new Set();
  const warmupQueue = [];
  const warmupKeysInFlight = new Set();
  const processedHealthResults = new WeakSet();
  const swarmHealth = new Map();
  const readinessStore =
    providedReadinessStore ||
    createReadinessStore({
      filePath: config.streamReadinessStatePath,
      ttlMs: config.streamReadinessSlowTtlMs,
      readyTtlMs: config.streamReadinessReadyTtlMs,
      maxEntries: SWARM_HEALTH_CACHE_LIMIT,
      logger,
      now
    });
  const activeProbeLookups = new Map();
  const recentlyServedHashes = new Map();
  const RECENTLY_SERVED_TTL_MS = 2 * 60_000;
  const RECENTLY_SERVED_MAX_ENTRIES = 500;
  let activePrefetches = 0;
  let activeLate = 0;
  let activeWarmups = 0;
  let healthVersion = 0;

  function adjustActiveProbeLookup(infoHash, delta) {
    const hash = String(infoHash || '').trim().toLowerCase();
    if (!hash) return 0;
    const next = Math.max(0, (activeProbeLookups.get(hash) || 0) + delta);
    if (next === 0) activeProbeLookups.delete(hash);
    else activeProbeLookups.set(hash, next);
    return next;
  }

  function pruneRecentlyServedHashes(timestamp = now()) {
    for (const [hash, servedAt] of recentlyServedHashes) {
      if (timestamp - servedAt >= RECENTLY_SERVED_TTL_MS) {
        recentlyServedHashes.delete(hash);
      }
    }
  }

  function markHashServed(infoHash) {
    const hash = String(infoHash || '').trim().toLowerCase();
    if (!validInfoHash(hash)) return;
    const timestamp = now();
    pruneRecentlyServedHashes(timestamp);
    recentlyServedHashes.delete(hash);
    recentlyServedHashes.set(hash, timestamp);
    while (recentlyServedHashes.size > RECENTLY_SERVED_MAX_ENTRIES) {
      const oldest = recentlyServedHashes.keys().next().value;
      if (oldest === undefined) break;
      recentlyServedHashes.delete(oldest);
    }
  }

  function isHashRecentlyServed(infoHash) {
    const hash = String(infoHash || '').trim().toLowerCase();
    if (!hash) return false;
    const timestamp = now();
    pruneRecentlyServedHashes(timestamp);
    return recentlyServedHashes.has(hash);
  }

  function invalidateReadiness(infoHash, filename) {
    const hash = String(infoHash || '').trim().toLowerCase();
    if (!validInfoHash(hash)) return false;
    return readinessStore.delete(healthKey(hash, normalizeFilenameHint(filename)));
  }

  function drainPrefetchQueue() {
    while (
      activePrefetches < PREFETCH_MAX_CONCURRENCY &&
      prefetchQueue.length > 0
    ) {
      const item = prefetchQueue.shift();
      if (!item) break;
      if (now() - item.timestamp >= PREFETCH_TTL_MS) {
        prefetchKeysInFlight.delete(item.key);
        if (prefetchedAt.get(item.key) === item.timestamp) {
          prefetchedAt.delete(item.key);
        }
        continue;
      }
      activePrefetches += 1;
      Promise.resolve()
        .then(item.task)
        .catch(() => {})
        .then(() => {
          activePrefetches -= 1;
          prefetchKeysInFlight.delete(item.key);
          drainPrefetchQueue();
        });
    }
  }

  function enqueuePrefetch(key, timestamp, task) {
    if (prefetchKeysInFlight.has(key)) return false;
    if (prefetchQueue.length >= PREFETCH_QUEUE_LIMIT) return false;
    prefetchKeysInFlight.add(key);
    prefetchQueue.push({ key, timestamp, task });
    drainPrefetchQueue();
    return true;
  }

  function drainLateQueue() {
    while (activeLate < LATE_PREFETCH_MAX_CONCURRENCY && lateQueue.length > 0) {
      const item = lateQueue.shift();
      if (!item) break;
      if (now() - item.timestamp >= LATE_PREFETCH_QUEUE_TTL_MS) {
        lateKeysInFlight.delete(item.key);
        continue;
      }
      activeLate += 1;
      Promise.resolve()
        .then(item.task)
        .catch(() => {})
        .then(() => {
          activeLate -= 1;
          lateKeysInFlight.delete(item.key);
          drainLateQueue();
        });
    }
  }

  function enqueueLatePrefetch(key, timestamp, task) {
    if (lateKeysInFlight.has(key)) return 'duplicate';
    if (lateQueue.length >= LATE_PREFETCH_QUEUE_LIMIT) return 'full';
    lateKeysInFlight.add(key);
    lateQueue.push({ key, timestamp, task });
    drainLateQueue();
    return 'queued';
  }

  function drainWarmupQueue() {
    while (
      activeWarmups < WARMUP_MAX_CONCURRENCY &&
      warmupQueue.length > 0
    ) {
      const item = warmupQueue.shift();
      if (!item) break;
      if (now() - item.timestamp >= PREFETCH_TTL_MS) {
        warmupKeysInFlight.delete(item.key);
        continue;
      }
      activeWarmups += 1;
      Promise.resolve()
        .then(item.task)
        .catch(() => {})
        .then(() => {
          activeWarmups -= 1;
          warmupKeysInFlight.delete(item.key);
          drainWarmupQueue();
        });
    }
  }

  function enqueueWarmup(key, timestamp, task) {
    if (warmupKeysInFlight.has(key)) return false;
    if (warmupQueue.length >= WARMUP_QUEUE_LIMIT) return false;
    warmupKeysInFlight.add(key);
    warmupQueue.push({ key, timestamp, task });
    drainWarmupQueue();
    return true;
  }

  function candidateFilename(candidate) {
    return normalizeFilenameHint(
      candidate && candidate.behaviorHints
        ? candidate.behaviorHints.filename
        : ''
    );
  }

  function healthKey(infoHash, filename) {
    return `${infoHash}:${normalizeFilenameHint(filename)}`;
  }

  // Swarm-level facts (metadata, peers, dead/slow) belong to the torrent, not a
  // single file alias. Readiness stays per file because transfer speed depends
  // on the selected file's size and bitrate.
  function swarmHealthKey(infoHash) {
    return String(infoHash || '').trim().toLowerCase();
  }

  function deleteHealthEntry(key, entry = swarmHealth.get(key)) {
    if (!entry) return;
    swarmHealth.delete(key);
    // Any removed health record can affect ranking (dead/slow filtering,
    // observed peer promotion), so invalidate the cached selection version.
    healthVersion += 1;
  }

  function healthTtl(entry) {
    // Confirmed dead swarms stay filtered much longer than ordinary health
    // observations so an unseeded Comet/Torrentio row does not reappear every
    // five minutes and keep returning 503 on /play. A successful metadata
    // lookup or connected peers still clears the dead latch immediately.
    return entry && entry.healthy === false
      ? SWARM_DEAD_TTL_MS
      : SWARM_HEALTH_TTL_MS;
  }

  function pruneHealth(timestamp) {
    for (const [key, entry] of swarmHealth) {
      if (timestamp - entry.checkedAt >= healthTtl(entry)) {
        deleteHealthEntry(key, entry);
      }
    }
    if (readinessStore.prune(timestamp) > 0) {
      healthVersion += 1;
    }
  }

  function getReadinessEntry(key) {
    return readinessStore.get(key);
  }

  function buildReadinessEntry(status, details, previous, timestamp) {
    const source =
      details && typeof details === 'object'
        ? details
        : Number.isFinite(details)
          ? { startupMs: details }
          : {};
    const hasStartup =
      source.startupMs !== null &&
      source.startupMs !== undefined &&
      source.startupMs !== '';
    const startupValue = hasStartup ? Number(source.startupMs) : NaN;
    const entry = {
      status,
      checkedAt: timestamp
    };
    if (Number.isFinite(startupValue) && startupValue >= 0) {
      entry.startupMs = startupValue;
    } else if (
      previous &&
      previous.startupMs !== null &&
      previous.startupMs !== undefined
    ) {
      entry.startupMs = previous.startupMs;
    }
    for (const field of [
      'firstByteMs',
      'receivedBytes',
      'measuredMbps',
      'requiredMbps',
      'transferMs'
    ]) {
      const rawValue = source[field];
      if (rawValue === null || rawValue === undefined || rawValue === '') {
        continue;
      }
      const value = Number(rawValue);
      if (Number.isFinite(value) && value >= 0) entry[field] = value;
    }
    if (
      typeof source.failureReason === 'string' &&
      source.failureReason
    ) {
      entry.failureReason = source.failureReason;
    }
    return entry;
  }

  function updateReadinessStatuses(updates) {
    const timestamp = now();
    const entries = [];
    let versionChanged = false;
    for (const update of Array.isArray(updates) ? updates : []) {
      if (!update || typeof update.key !== 'string' || !update.key) continue;
      const previous = readinessStore.get(update.key);
      const entry = buildReadinessEntry(
        update.status,
        update.details,
        previous,
        timestamp
      );
      if (!previous || previous.status !== update.status) {
        versionChanged = true;
      }
      entries.push([update.key, entry]);
    }
    if (entries.length === 0) return 0;
    const saved = readinessStore.setMany(entries);
    if (versionChanged) healthVersion += 1;
    return saved;
  }

  function recordReadinessStatus(key, status, details = null) {
    return updateReadinessStatuses([{ key, status, details }]);
  }

  function isReadinessSlow(infoHash, filename) {
    const entry = getReadinessEntry(healthKey(infoHash, filename));
    return entry ? entry.status === 'slow' : false;
  }

  function getHealthEntry(key) {
    const entry = swarmHealth.get(key);
    if (!entry) return null;
    if (now() - entry.checkedAt >= healthTtl(entry)) {
      deleteHealthEntry(key, entry);
      return null;
    }
    return entry;
  }

  function evaluateSwarmHealth(existing, { id, status }, timestamp) {
    const activePeers = Number(status?.active_peers) || 0;
    const totalPeers = Number(status?.total_peers) || 0;
    const connectedSeeders = Number(status?.connected_seeders) || 0;
    const peers = { activePeers, totalPeers, connectedSeeders };

    if (id !== null && id !== undefined) {
      return {
        healthy: true,
        slow: false,
        reason: 'metadata_ok',
        timeoutCount: 0,
        peerTimeoutCount: 0,
        noPeerTimeoutCount: 0,
        ...peers
      };
    }

    if (!status) {
      if (existing && existing.reason && String(existing.reason).startsWith('metadata_timeout')) {
        return {
          ...existing,
          slow: existing.slow === true,
          peerTimeoutCount: Number(existing.peerTimeoutCount) || 0,
          noPeerTimeoutCount: Number(existing.noPeerTimeoutCount) || 0,
          lastTimeoutAt: timestamp
        };
      }
      if (existing && (existing.healthy === true || existing.healthy === false)) {
        return {
          ...existing,
          slow: existing.slow === true,
          peerTimeoutCount: Number(existing.peerTimeoutCount) || 0,
          noPeerTimeoutCount: Number(existing.noPeerTimeoutCount) || 0,
          lastTimeoutAt: timestamp
        };
      }
      return {
        healthy: null,
        slow: false,
        reason: 'metadata_unavailable',
        timeoutCount: 0,
        peerTimeoutCount: 0,
        noPeerTimeoutCount: 0,
        ...peers
      };
    }

    const existingPeerCount =
      existing && Number.isSafeInteger(existing.peerTimeoutCount)
        ? existing.peerTimeoutCount
        : 0;
    const existingNoPeerCount =
      existing && Number.isSafeInteger(existing.noPeerTimeoutCount)
        ? existing.noPeerTimeoutCount
        : 0;

    // Metadata can be slow on a small but live swarm; connected peers are not
    // evidence of a dead torrent. Connected peers can also clear a previous
    // dead latch so a recovered swarm becomes selectable again. Repeated
    // metadata timeouts despite connected peers mark the swarm slow so it is
    // demoted below streams with confirmed metadata.
    if (activePeers > 0 || connectedSeeders > 0) {
      if (existing && existing.healthy === false) {
        return {
          healthy: null,
          slow: false,
          reason: 'metadata_timeout_peers_connected',
          timeoutCount: 1,
          peerTimeoutCount: 1,
          noPeerTimeoutCount: 0,
          ...peers
        };
      }
      const peerTimeoutCount = existingPeerCount + 1;
      const slow = peerTimeoutCount >= SWARM_SLOW_TIMEOUT_THRESHOLD;
      if (existing && existing.healthy === true) {
        return {
          ...existing,
          healthy: true,
          slow,
          reason: 'metadata_timeout_after_healthy',
          timeoutCount: peerTimeoutCount,
          peerTimeoutCount,
          noPeerTimeoutCount: 0,
          ...peers
        };
      }
      return {
        healthy: null,
        slow,
        reason: 'metadata_timeout_peers_connected',
        timeoutCount: peerTimeoutCount,
        peerTimeoutCount,
        noPeerTimeoutCount: 0,
        ...peers
      };
    }

    const noPeerTimeoutCount = existingNoPeerCount + 1;
    if (
      (existing && existing.healthy === false) ||
      noPeerTimeoutCount >= SWARM_TIMEOUT_THRESHOLD
    ) {
      return {
        healthy: false,
        slow: false,
        reason: 'metadata_timeout_no_peers',
        timeoutCount: noPeerTimeoutCount,
        peerTimeoutCount: 0,
        noPeerTimeoutCount,
        ...peers
      };
    }
    if (existing && existing.healthy === true) {
      return {
        ...existing,
        healthy: true,
        slow: false,
        reason: 'metadata_timeout_after_healthy',
        timeoutCount: noPeerTimeoutCount,
        peerTimeoutCount: 0,
        noPeerTimeoutCount,
        ...peers
      };
    }
    return {
      healthy: null,
      slow: false,
      reason: 'metadata_timeout',
      timeoutCount: noPeerTimeoutCount,
      peerTimeoutCount: 0,
      noPeerTimeoutCount,
      ...peers
    };
  }

  function setSwarmHealth(infoHash, filename, result) {
    const key = swarmHealthKey(infoHash);
    const timestamp = now();
    pruneHealth(timestamp);
    const existing = swarmHealth.get(key);
    const evaluated = evaluateSwarmHealth(existing, result, timestamp);
    const keepDeadSince = Boolean(
      existing && existing.healthy === false && evaluated.healthy === false
    );
    const record = {
      ...evaluated,
      // Repeated no-peer observations keep the original dead timestamp so a
      // dead entry still expires after SWARM_DEAD_TTL_MS instead of sliding
      // forward on every retry.
      checkedAt: keepDeadSince ? existing.checkedAt : timestamp
    };

    if (swarmHealth.has(key)) swarmHealth.delete(key);
    if (swarmHealth.size >= SWARM_HEALTH_CACHE_LIMIT) {
      const oldestKey = swarmHealth.keys().next().value;
      if (oldestKey !== undefined) {
        deleteHealthEntry(oldestKey);
      }
    }
    swarmHealth.set(key, record);

    const wasUnhealthy = Boolean(existing && existing.healthy === false);
    const isUnhealthy = record.healthy === false;
    const wasHealthy = Boolean(existing && existing.healthy === true);
    const isHealthy = record.healthy === true;
    const wasSlow = Boolean(existing && existing.slow === true);
    const isSlow = record.slow === true;
    const peerCountsChanged =
      isHealthy &&
      (!existing ||
        (Number(existing.connectedSeeders) || 0) !==
          (Number(record.connectedSeeders) || 0));
    if (
      wasUnhealthy !== isUnhealthy ||
      wasSlow !== isSlow ||
      wasHealthy !== isHealthy ||
      peerCountsChanged
    ) {
      healthVersion += 1;
    }
    return record;
  }

  function isSlowSwarm(infoHash, filename) {
    const entry = getHealthEntry(swarmHealthKey(infoHash));
    return entry ? entry.slow === true : false;
  }

  function isUnhealthySwarm(infoHash, filename) {
    const entry = getHealthEntry(swarmHealthKey(infoHash));
    return entry ? entry.healthy === false : false;
  }

  function recordResolveHealth(infoHash, filename, result) {
    const id =
      result && typeof result === 'object' && Object.hasOwn(result, 'id')
        ? result.id
        : result;
    const status =
      result && typeof result === 'object' && result.status
        ? result.status
        : null;
    const timedOut = Boolean(
      result && typeof result === 'object' && result.timedOut === true
    );
    const resolvedId = Number.isSafeInteger(id) && id > 0;
    const metadataPending = !resolvedId && Boolean(timedOut || status);
    // Coalesced resolver callers share a job token; apply one health timeout
    // per underlying lookup, but still record a later success from the same
    // job when a shorter waiter previously timed out.
    const token =
      result && typeof result === 'object'
        ? result.sharedToken || result
        : result;
    const canTrackToken = Boolean(token && typeof token === 'object');
    let health;
    if (canTrackToken && processedHealthResults.has(token)) {
      if (resolvedId) {
        health = setSwarmHealth(infoHash, filename, { id, status });
      } else {
        health = getHealthEntry(swarmHealthKey(infoHash)) || {
          healthy: null,
          slow: false,
          reason: 'metadata_pending',
          activePeers: 0,
          totalPeers: 0,
          connectedSeeders: 0
        };
      }
    } else {
      if (canTrackToken) processedHealthResults.add(token);
      health = setSwarmHealth(infoHash, filename, { id, status });
    }
    return {
      id,
      healthy: health.healthy,
      slow: health.slow === true,
      reason: health.reason,
      metadataPending,
      activePeers: health.activePeers,
      totalPeers: health.totalPeers,
      connectedSeeders: health.connectedSeeders
    };
  }

  async function resolveFileWithHealth(infoHash, filename, options) {
    let result;
    if (typeof torrServer.resolveFileIdWithStatus === 'function') {
      result =
        options && typeof options === 'object'
          ? await torrServer.resolveFileIdWithStatus(
              infoHash,
              filename,
              options
            )
          : await torrServer.resolveFileIdWithStatus(infoHash, filename);
    } else {
      const id = await torrServer.resolveFileId(infoHash, filename);
      result = { id, status: null };
    }
    if (
      result &&
      typeof result === 'object' &&
      result.aborted === true
    ) {
      return {
        id: null,
        healthy: null,
        slow: false,
        reason: 'aborted',
        metadataPending: false,
        activePeers: 0,
        totalPeers: 0,
        connectedSeeders: 0,
        added: result.added === true
      };
    }
    const health = recordResolveHealth(infoHash, filename, result);
    return {
      ...health,
      added: Boolean(result && result.added === true)
    };
  }

  function registerCandidateTrackers(candidates) {
    if (!torrServer || !Array.isArray(candidates)) return;
    const hasBatch = typeof torrServer.rememberTrackersMany === 'function';
    if (!hasBatch && typeof torrServer.rememberTrackers !== 'function') return;
    const byHash = new Map();
    for (const candidate of candidates) {
      if (!candidate || typeof candidate !== 'object') continue;
      const infoHash =
        typeof candidate.infoHash === 'string'
          ? candidate.infoHash.trim().toLowerCase()
          : '';
      if (!validInfoHash(infoHash)) continue;
      const trackers = [
        ...(Array.isArray(candidate.trackers) ? candidate.trackers : []),
        ...extractTrackerUrls(candidate.sources)
      ];
      if (trackers.length === 0) continue;
      const existing = byHash.get(infoHash) || [];
      byHash.set(infoHash, existing.concat(trackers));
    }
    if (byHash.size === 0) return;
    const entries = [...byHash.entries()].map(([infoHash, trackers]) => ({
      infoHash,
      trackers: [...new Set(trackers)]
    }));
    if (hasBatch) {
      torrServer.rememberTrackersMany(entries);
    } else {
      for (const entry of entries) {
        torrServer.rememberTrackers(entry.infoHash, entry.trackers);
      }
    }
  }

  function noteProbeResolution(infoHash, filename, result) {
    if (
      typeof infoHash !== 'string' ||
      !validInfoHash(infoHash.trim().toLowerCase()) ||
      !result ||
      typeof result !== 'object'
    ) {
      return;
    }
    recordResolveHealth(infoHash, filename, result);
  }

  if (codecProbe && typeof codecProbe.setResolveObserver === 'function') {
    codecProbe.setResolveObserver(noteProbeResolution);
  }

  function scheduleWarmup({
    key,
    timestamp,
    infoHash,
    filename,
    resolvedIndex,
    index,
    warmBytes,
    context
  }) {
    if (
      index !== 0 ||
      !Number.isSafeInteger(resolvedIndex) ||
      resolvedIndex <= 0 ||
      warmBytes <= 0 ||
      !streamWarmup ||
      typeof streamWarmup.warm !== 'function'
    ) {
      return;
    }
    const warmQueued = enqueueWarmup(key, timestamp, async () => {
      let warmed = false;
      try {
        warmed = await streamWarmup.warm({
          infoHash,
          filename,
          index: resolvedIndex,
          bytes: warmBytes
        });
      } catch {
        warmed = false;
      }
      logger?.debug?.(
        warmed ? 'Stream warmup finished' : 'Stream warmup skipped',
        { type: context.type, id: context.id, bytes: warmBytes }
      );
    });
    if (!warmQueued) {
      logger?.debug?.('Stream warmup skipped (queue full)', {
        type: context.type,
        id: context.id
      });
    }
  }

  function prefetchSelected(selectedCandidates, context, enabled) {
    if (!enabled) return;
    const requested = Number(config.streamPrefetchCount) || 0;
    const count = Math.max(0, Math.min(requested, selectedCandidates.length));
    if (count === 0) return;

    const timestamp = now();
    const warmBytes = Number(config.streamPrefetchBytes) || 0;
    for (let index = 0; index < count; index += 1) {
      const candidate = selectedCandidates[index];
      if (!candidate || typeof candidate !== 'object') continue;
      const infoHash =
        typeof candidate.infoHash === 'string'
          ? candidate.infoHash.trim().toLowerCase()
          : '';
      if (!validInfoHash(infoHash)) continue;
      const filename = candidateFilename(candidate);
      const key = `${infoHash}:${filename}`;
      if (prefetchKeysInFlight.has(key) || lateKeysInFlight.has(key)) continue;
      const previous = prefetchedAt.get(key);
      if (previous !== undefined && timestamp - previous < PREFETCH_TTL_MS) {
        continue;
      }
      prefetchedAt.delete(key);
      prefetchedAt.set(key, timestamp);
      if (prefetchedAt.size > PREFETCH_CACHE_LIMIT) {
        for (const [entryKey, entryTimestamp] of prefetchedAt) {
          if (
            prefetchedAt.size <= PREFETCH_CACHE_LIMIT &&
            timestamp - entryTimestamp < PREFETCH_TTL_MS
          ) {
            break;
          }
          prefetchedAt.delete(entryKey);
        }
      }

      const queued = enqueuePrefetch(key, timestamp, () =>
        Promise.resolve()
          .then(() => resolveFileWithHealth(infoHash, filename))
          .then((result) => {
            const message =
              result.healthy === true
                ? result.slow === true
                  ? 'Swarm health check passed but metadata is slow'
                  : 'Swarm health check passed'
                : result.healthy === false
                  ? 'Swarm health check marked dead swarm'
                  : 'Swarm health check inconclusive';
            logger?.debug?.(message, {
              type: context.type,
              id: context.id,
              reason: result.reason,
              slow: result.slow === true,
              activePeers: result.activePeers,
              totalPeers: result.totalPeers,
              connectedSeeders: result.connectedSeeders
            });

            if (Number.isSafeInteger(result.id) && result.id > 0) {
              scheduleWarmup({
                key,
                timestamp,
                infoHash,
                filename,
                resolvedIndex: result.id,
                index,
                warmBytes,
                context
              });
              return;
            }

            const peersConnected =
              result.activePeers > 0 || result.connectedSeeders > 0;
            const lateTimeoutMs =
              Number(config.streamPrefetchMetadataTimeoutMs) || 0;
            if (
              index === 0 &&
              lateTimeoutMs > 0 &&
              peersConnected &&
              typeof result.reason === 'string' &&
              result.reason.startsWith('metadata_timeout')
            ) {
              const scheduled = enqueueLatePrefetch(key, now(), async () => {
                logger?.debug?.('Late stream metadata watch started', {
                  type: context.type,
                  id: context.id,
                  timeoutMs: lateTimeoutMs
                });
                let lateResult;
                try {
                  lateResult = await resolveFileWithHealth(
                    infoHash,
                    filename,
                    { timeoutMs: lateTimeoutMs }
                  );
                } catch (err) {
                  logger?.debug?.('Late stream metadata lookup failed', {
                    type: context.type,
                    id: context.id,
                    message: err?.message || String(err)
                  });
                  return;
                }
                if (
                  lateResult &&
                  Number.isSafeInteger(lateResult.id) &&
                  lateResult.id > 0
                ) {
                  scheduleWarmup({
                    key,
                    timestamp: now(),
                    infoHash,
                    filename,
                    resolvedIndex: lateResult.id,
                    index,
                    warmBytes,
                    context
                  });
                  logger?.debug?.('Late stream metadata resolved', {
                    type: context.type,
                    id: context.id
                  });
                } else {
                  logger?.debug?.('Late stream metadata watch ended', {
                    type: context.type,
                    id: context.id,
                    reason: lateResult?.reason
                  });
                }
              });
              if (scheduled !== 'queued') {
                logger?.debug?.(
                  scheduled === 'duplicate'
                    ? 'Late stream metadata watch already active'
                    : 'Late stream metadata watch skipped (queue full)',
                  { type: context.type, id: context.id }
                );
              }
            }
          })
          .catch((err) => {
            if (prefetchedAt.get(key) === timestamp) prefetchedAt.delete(key);
            logger?.debug?.('Stream metadata prefetch failed', {
              type: context.type,
              id: context.id,
              message: err?.message || String(err)
            });
          })
      );
      if (!queued) {
        if (prefetchedAt.get(key) === timestamp) prefetchedAt.delete(key);
        logger?.debug?.('Stream metadata prefetch skipped (queue full)', {
          type: context.type,
          id: context.id
        });
      }
    }
  }

  function getManifest(baseUrl) {
    const base = String(config.selfBaseUrl || baseUrl || '').replace(/\/+$/, '');
    return {
      ...MANIFEST,
      logo: `${base}/assets/moisa-addon-icon-256.png`
    };
  }

  function lookupCodecResult(infoHash, filename, codecsMap) {
    const normalized = normalizeFilenameHint(filename);
    const key = codecCacheKey(infoHash, normalized);
    if (codecsMap instanceof Map && codecsMap.has(key)) {
      const local = codecsMap.get(key);
      if (!local || local.status !== 'pending') return local;
      if (codecProbe && typeof codecProbe.getCachedResult === 'function') {
        const cached = codecProbe.getCachedResult(infoHash, normalized);
        if (cached && cached.status !== 'pending') return cached;
      }
      return local;
    }
    if (codecProbe && typeof codecProbe.getCachedResult === 'function') {
      return codecProbe.getCachedResult(infoHash, normalized);
    }
    return undefined;
  }

  function lookupProbedLanguageInfo(infoHash, filename, codecsMap) {
    const codec = lookupCodecResult(infoHash, filename, codecsMap);
    return probedAudioLanguageInfo(codec);
  }

  function lookupProbedVideoCodec(infoHash, filename, codecsMap) {
    const codec = lookupCodecResult(infoHash, filename, codecsMap);
    if (
      !codec ||
      codec.status !== 'ok' ||
      !codec.video ||
      typeof codec.video.codec !== 'string'
    ) {
      return null;
    }
    return normalizeVideoCodec(codec.video.codec);
  }

  function currentCodecVersion() {
    return codecProbe && typeof codecProbe.getVersion === 'function'
      ? codecProbe.getVersion()
      : 0;
  }

  function sameProbedLanguageInfo(left, right) {
    if (!left || !right) return !left && !right;
    if (left.complete !== right.complete) return false;
    if (!Array.isArray(left.languages) || !Array.isArray(right.languages)) {
      return false;
    }
    const leftCanonical = new Set(
      left.languages
        .map((language) => canonicalAudioLanguageTag(language))
        .filter(Boolean)
    );
    const rightCanonical = new Set(
      right.languages
        .map((language) => canonicalAudioLanguageTag(language))
        .filter(Boolean)
    );
    if (leftCanonical.size !== rightCanonical.size) return false;
    for (const language of leftCanonical) {
      if (!rightCanonical.has(language)) return false;
    }
    return true;
  }

  function requiresProbedReselection(candidate, codecsMap) {
    const infoHash =
      typeof candidate?.infoHash === 'string'
        ? candidate.infoHash.trim().toLowerCase()
        : '';
    const filename = candidateFilename(candidate);
    const info = lookupProbedLanguageInfo(infoHash, filename, codecsMap);
    if (!info || !Array.isArray(info.languages) || info.languages.length === 0) {
      return false;
    }
    const canonical = info.languages
      .map((language) => canonicalAudioLanguageTag(language))
      .filter(Boolean);
    if (canonical.length === 0) return false;
    const configuredPresent = canonical.some((language) =>
      config.streamLanguages.includes(language)
    );
    if (info.complete && !configuredPresent) return true;
    return configuredPresent;
  }

  function probedSnapshotEntry(infoHash, filename, codecsMap) {
    return {
      audio: lookupProbedLanguageInfo(infoHash, filename, codecsMap),
      video: lookupProbedVideoCodec(infoHash, filename, codecsMap)
    };
  }

  function sameProbedSnapshotEntry(left, right) {
    return (
      sameProbedLanguageInfo(left?.audio || null, right?.audio || null) &&
      (left?.video || null) === (right?.video || null)
    );
  }

  function captureProbedSnapshot(candidateList, codecsMap) {
    const snapshot = new Map();
    for (const candidate of candidateList) {
      const infoHash =
        typeof candidate?.infoHash === 'string'
          ? candidate.infoHash.trim().toLowerCase()
          : '';
      const filename = candidateFilename(candidate);
      snapshot.set(
        `${infoHash}:${filename}`,
        probedSnapshotEntry(infoHash, filename, codecsMap)
      );
    }
    return snapshot;
  }

  function needsProbedReselection(candidateList, codecsMap, snapshot) {
    return candidateList.some((candidate) => {
      const infoHash =
        typeof candidate?.infoHash === 'string'
          ? candidate.infoHash.trim().toLowerCase()
          : '';
      const filename = candidateFilename(candidate);
      const previous = snapshot.get(`${infoHash}:${filename}`) || null;
      const current = probedSnapshotEntry(infoHash, filename, codecsMap);
      if (sameProbedSnapshotEntry(previous, current)) return false;
      const audioChanged = !sameProbedLanguageInfo(
        previous?.audio || null,
        current.audio
      );
      if (audioChanged && requiresProbedReselection(candidate, codecsMap)) {
        return true;
      }
      return (previous?.video || null) !== (current.video || null);
    });
  }

  function candidateReadinessLanguageRank(
    candidate,
    ignoreTitles,
    originalLanguage,
    infoHash,
    filename
  ) {
    const probed =
      typeof infoHash === 'string'
        ? lookupProbedLanguageInfo(infoHash, filename, null)
        : null;
    if (probed && Array.isArray(probed.languages) && probed.languages.length > 0) {
      const canonical = new Set(
        probed.languages
          .map((language) => canonicalAudioLanguageTag(language))
          .filter(Boolean)
      );
      const probedRank = config.streamLanguages.findIndex((language) =>
        canonical.has(language)
      );
      if (probedRank !== -1) return probedRank;
      if (probed.complete) return config.streamLanguages.length;
    }
    const detected = detectAudioLanguages(candidate, { ignoreTitles });
    let rank = config.streamLanguages.findIndex((language) =>
      detected.languages.has(language)
    );
    if (
      rank === -1 &&
      detected.languages.size === 0 &&
      config.streamInferOriginalLanguage &&
      typeof originalLanguage === 'string'
    ) {
      rank = config.streamLanguages.indexOf(originalLanguage);
    }
    return rank === -1 ? config.streamLanguages.length : rank;
  }

  function candidateReadinessPriority(entry, runtimeMinutes) {
    const candidate = entry.candidate;
    const seedInfo = parseSeederInfo(candidate);
    const seeds = seedInfo.known ? Math.max(0, seedInfo.count) : 0;
    // Raw seed counts are noisy and linear weighting lets tiny, heavily seeded
    // encodes permanently crowd out 4K/5.1 releases. Compress the seeder term
    // and use a resolution-first probe priority (resolution tier dominates,
    // HDR boosts, source rank is weighted lightly) so a dead 480p DVDRip with
    // inflated seeder counts cannot crowd out a healthy 1080p/4K German
    // stream and a no-source-token 1080p stream with more seeds/bitrate is not
    // buried behind a 1-seed BluRay row; bitrate remains a feasibility
    // preference rather than a hard quality veto. This intentionally differs
    // slightly from the selector's final qualityScore weights.
    const seedWeight = Math.log2(2 + seeds);
    const unknownSeedWeight = seedInfo.known ? 1 : 0.35;
    const breakdown = parseQualityBreakdown(candidate);
    const resolutionTier = Number.isFinite(breakdown?.resolutionTier)
      ? breakdown.resolutionTier
      : 0;
    const sourceRank = Number.isFinite(breakdown?.sourceRank)
      ? breakdown.sourceRank
      : 0;
    const hdrRank = Number.isFinite(breakdown?.hdrRank)
      ? breakdown.hdrRank
      : 0;
    const quality = Math.max(
      1,
      resolutionTier * 100 + sourceRank * 2 + hdrRank * 10
    );
    const qualityWeight = Math.pow(quality, 3);
    const sizeBytes = parseSizeBytes(candidate);
    const runtime = Number(runtimeMinutes);
    const computedBitrateMbps = computeMediaBitrateMbps(sizeBytes, runtime);
    // Broken source rows can report a sub-MB size for a feature film (e.g.
    // Comet placeholder sizes like "622 KB"). Treat their bitrate as unknown
    // here; buildReadinessProbeTiers also moves them to the lowest tier so
    // they cannot claim a 4K quality boost over real encodes.
    const bitrateMbps =
      Number.isFinite(computedBitrateMbps) &&
      !isImplausibleMediaSize(sizeBytes, runtime)
        ? computedBitrateMbps
        : DEFAULT_PRIORITY_BITRATE_MBPS;
    const readiness = getReadinessEntry(entry.key);
    const readinessWeight =
      readiness?.status === 'ready'
        ? 4
        : readiness?.status === 'slow'
          ? 0.25
          : 1;
    return (
      (readinessWeight * seedWeight * unknownSeedWeight * qualityWeight) /
      Math.sqrt(1 + Math.max(0, bitrateMbps))
    );
  }

  function readinessProbeEntry(
    candidate,
    {
      ignoreTitles,
      originalLanguage,
      runtimeMinutes,
      seenHashes,
      forceUnknown = false
    }
  ) {
    if (!candidate || typeof candidate !== 'object') return null;
    const infoHash =
      typeof candidate.infoHash === 'string'
        ? candidate.infoHash.trim().toLowerCase()
        : '';
    if (!validInfoHash(infoHash)) return null;
    if (
      isTrailerOrSampleCandidate(candidate) ||
      isCamReleaseCandidate(candidate)
    ) {
      return null;
    }
    // Multiple source rows can share one infoHash with different filename
    // hints (e.g. Comet's readme.mkv alias). Probe the best-ranked row once
    // instead of burning several probe slots on the same torrent.
    if (seenHashes.has(infoHash)) return null;
    seenHashes.add(infoHash);
    const filename = candidateFilename(candidate);
    const key = healthKey(infoHash, filename);
    const heavy = isHeavyRemuxCandidate(candidate, {
      runtimeMinutes,
      heavySizeGb: Number.isFinite(Number(config.streamReadinessHeavySizeGb))
        ? Number(config.streamReadinessHeavySizeGb)
        : undefined,
      heavyBitrateMbps: Number.isFinite(
        Number(config.streamReadinessHeavyBitrateMbps)
      )
        ? Number(config.streamReadinessHeavyBitrateMbps)
        : undefined
    });
    const probedCodec = lookupProbedVideoCodec(infoHash, filename, null);
    const codec = probedCodec || parseVideoCodec(candidate);
    const demotedCodec = Boolean(
      codec &&
        Array.isArray(config.streamDemoteVideoCodecs) &&
        config.streamDemoteVideoCodecs.includes(codec)
    );
    const languageRank = forceUnknown
      ? config.streamLanguages.length
      : candidateReadinessLanguageRank(
          candidate,
          ignoreTitles,
          originalLanguage,
          infoHash,
          filename
        );
    const sizeBytes = parseSizeBytes(candidate);
    return {
      candidate,
      infoHash,
      filename,
      key,
      heavy,
      demotedCodec,
      implausible: isImplausibleMediaSize(sizeBytes, runtimeMinutes),
      languageRank,
      // Rows admitted only because their language was unknown must prove a
      // configured audio language through the header probe before they count
      // as ready.
      requiresProbedLanguage: forceUnknown
    };
  }

  function buildReadinessProbeTiers(
    candidates,
    {
      ignoreTitles,
      originalLanguage,
      runtimeMinutes,
      unknownCandidates = []
    }
  ) {
    const maxProbes = Math.max(
      1,
      Math.min(8, Number(config.streamReadinessProbeCount) || 4)
    );
    const seenHashes = new Set();
    const classified = [];
    for (const candidate of candidates) {
      const entry = readinessProbeEntry(candidate, {
        ignoreTitles,
        originalLanguage,
        runtimeMinutes,
        seenHashes
      });
      if (entry) classified.push(entry);
    }
    const unknownClassified = [];
    for (const candidate of unknownCandidates) {
      const entry = readinessProbeEntry(candidate, {
        ignoreTitles,
        originalLanguage,
        runtimeMinutes,
        seenHashes,
        forceUnknown: true
      });
      if (entry && !entry.implausible) unknownClassified.push(entry);
    }
    const usable = classified.filter((entry) => !entry.implausible);
    const normal = usable.filter((entry) => !entry.heavy);
    const pools = [
      normal.filter((entry) => !entry.demotedCodec),
      normal.filter((entry) => entry.demotedCodec),
      usable.filter((entry) => entry.heavy && !entry.demotedCodec),
      usable.filter((entry) => entry.heavy && entry.demotedCodec),
      classified.filter((entry) => entry.implausible)
    ];
    const buildTier = (pool) => {
      if (pool.length === 0) return [];
      const groupCount = config.streamLanguages.length;
      const groups = Array.from({ length: groupCount + 1 }, () => []);
      for (const entry of pool) {
        if (
          entry.languageRank >= 0 &&
          entry.languageRank < groupCount
        ) {
          groups[entry.languageRank].push(entry);
        } else {
          groups[groupCount].push(entry);
        }
      }
      for (const group of groups) {
        group.sort(
          (left, right) =>
            candidateReadinessPriority(right, runtimeMinutes) -
            candidateReadinessPriority(left, runtimeMinutes)
        );
      }
      const list = [];
      let remaining = groups.reduce((total, group) => total + group.length, 0);
      let cursor = 0;
      while (remaining > 0) {
        const group = groups[cursor % groups.length];
        cursor += 1;
        if (group.length === 0) continue;
        list.push(group.shift());
        remaining -= 1;
      }
      return list;
    };
    const tiers = pools.map(buildTier).filter((tier) => tier.length > 0);
    if (unknownClassified.length > 0) {
      const unknownTier = buildTier(unknownClassified);
      if (unknownTier.length > 0) tiers.push(unknownTier);
    }
    return { tiers, maxProbes };
  }

  async function runReadinessGate(
    selectedCandidates,
    {
      type,
      id,
      ignoreTitles,
      originalLanguage,
      runtimeMinutes,
      deadlineAt: externalDeadlineAt,
      unknownCandidates = []
    }
  ) {
    const { tiers, maxProbes } = buildReadinessProbeTiers(
      selectedCandidates,
      { ignoreTitles, originalLanguage, runtimeMinutes, unknownCandidates }
    );
    if (tiers.length === 0) {
      return {
        readyCandidates: [],
        elapsedMs: 0,
        probeCount: 0,
        closeReason: 'empty',
        readyCount: 0
      };
    }
    const configuredWaitMs = Number(config.streamReadinessWaitMs);
    const requestedWaitMs = Number.isFinite(configuredWaitMs)
      ? Math.max(0, configuredWaitMs)
      : 20000;
    const gateStarted = now();
    const externalDeadline = Number(externalDeadlineAt);
    const deadlineAt =
      Number.isFinite(externalDeadline) && externalDeadline > 0
        ? Math.min(gateStarted + requestedWaitMs, externalDeadline)
        : gateStarted + requestedWaitMs;
    const waitMs = Math.max(0, deadlineAt - gateStarted);
    if (waitMs <= 0) {
      return {
        readyCandidates: [],
        elapsedMs: 0,
        probeCount: 0,
        closeReason: 'deadline',
        readyCount: 0
      };
    }
    const configuredReadyBytes = Number(config.streamReadinessReadyBytes);
    const readyBytes =
      Number.isSafeInteger(configuredReadyBytes) && configuredReadyBytes > 0
        ? Math.min(configuredReadyBytes, 16 * 1024 * 1024)
        : 4194304;
    const configuredPreferredGrace = Number(
      config.streamReadinessPreferredGraceMs
    );
    const preferredGraceMs = Number.isFinite(configuredPreferredGrace)
      ? Math.max(0, configuredPreferredGrace)
      : 8000;
    const configuredReadyResults = Number(config.streamReadinessReadyResults);
    const maxReadyResults = Math.max(
      1,
      Math.min(
        10,
        Number.isSafeInteger(configuredReadyResults) && configuredReadyResults > 0
          ? configuredReadyResults
          : 1
      )
    );
    const configuredMinBitrate = Number(config.streamReadinessMinBitrateMbps);
    const minBitrateMbps = Number.isFinite(configuredMinBitrate)
      ? Math.max(0, configuredMinBitrate)
      : 2;
    const configuredCollect = Number(config.streamReadinessCollectMs);
    const collectMs = Number.isFinite(configuredCollect)
      ? Math.max(0, configuredCollect)
      : 0;
    const configuredMetadataTimeout = Number(
      config.streamReadinessMetadataTimeoutMs
    );
    const metadataTimeoutMs =
      Number.isFinite(configuredMetadataTimeout) &&
      configuredMetadataTimeout > 0
        ? configuredMetadataTimeout
        : 12000;
    const configuredWarmTimeout = Number(
      config.streamReadinessWarmTimeoutMs
    );
    const warmTimeoutMs =
      Number.isFinite(configuredWarmTimeout) && configuredWarmTimeout > 0
        ? configuredWarmTimeout
        : 20000;
    // Adaptive ready target: a fixed 8 MiB is 32 s of content at 2 Mbps but
    // one second at 66 Mbps. readySeconds=0 keeps the fixed configured target.
    const configuredReadySeconds = Number(config.streamReadinessReadySeconds);
    const readySeconds =
      Number.isFinite(configuredReadySeconds) && configuredReadySeconds > 0
        ? Math.min(configuredReadySeconds, 15)
        : 0;
    // Cheap header probe before the 8 MiB warmup: verifies audio language,
    // video codec and channel layout for a few hundred KB instead of MiB.
    const configuredHeaderProbeWait = Number(
      config.streamReadinessHeaderProbeWaitMs
    );
    const headerProbeWaitMs =
      Number.isFinite(configuredHeaderProbeWait) && configuredHeaderProbeWait > 0
        ? configuredHeaderProbeWait
        : 3000;
    const headerProbeEnabled = Boolean(
      config.streamReadinessHeaderProbe &&
        codecProbe &&
        typeof codecProbe.probeCandidates === 'function'
    );
    const configuredMaxProbes = Number(config.streamReadinessMaxProbes);
    const maxProbesPerRequest =
      Number.isSafeInteger(configuredMaxProbes) && configuredMaxProbes > 0
        ? configuredMaxProbes
        : 0;
    const shareBandwidth = Boolean(config.streamReadinessShareBandwidth);
    const activeWarmupTasks = new Set();
    const BATCH_GRACE_MS = 500;
    let gateClosed = false;
    let deadlineTimer = null;
    let graceTimer = null;
    let firstReadyAt = null;
    let preferredGraceDeadline = null;
    let batchDeadline = null;
    const readyTasks = new Map();
    const tasks = [];
    const tierQueues = tiers.map((tier) => tier.slice());
    const activeByTier = tiers.map(() => 0);
    let currentTier = 0;
    let activeTasks = 0;
    let resolveGate;
    const gatePromise = new Promise((resolve) => {
      resolveGate = resolve;
    });

    const taskDetails = (task) => ({
      startupMs: task.startupMs,
      firstByteMs: task.firstByteMs,
      receivedBytes: task.receivedBytes,
      measuredMbps: task.measuredMbps,
      requiredMbps: task.requiredMbps,
      transferMs: task.transferMs,
      failureReason: task.failureReason
    });

    const maybeDropProbeTorrent = (task) => {
      if (
        !task ||
        task.ready ||
        task.cleanupAttempted ||
        !task.addedTorrent ||
        !task.metadataStarted ||
        !torrServer ||
        typeof torrServer.dropTorrent !== 'function'
      ) {
        return;
      }
      const hash = task.infoHash;
      const tryDrop = () => {
        if (!hash || task.ready || task.cleanupAttempted) return;
        if (isHashRecentlyServed(hash)) return;
        if ((activeProbeLookups.get(hash) || 0) > 0) return;
        if (
          typeof torrServer.isResolvingHash === 'function' &&
          torrServer.isResolvingHash(hash)
        ) {
          // A shared metadata job can outlive this probe's shorter metadata
          // timeout. Defer the drop until the hash stops resolving instead of
          // permanently skipping cleanup; mocks without the hook keep the
          // legacy skip behavior.
          if (typeof torrServer.whenResolvingIdle === 'function') {
            torrServer.whenResolvingIdle(hash, tryDrop);
          }
          return;
        }
        task.cleanupAttempted = true;
        Promise.resolve()
          .then(() => torrServer.dropTorrent(hash))
          .catch(() => {});
      };
      tryDrop();
    };

    const requestProbeCleanup = (task) => {
      if (
        !task ||
        task.ready ||
        !task.metadataStarted ||
        task.cleanupRequested
      ) {
        return;
      }
      task.cleanupRequested = true;
      if (task.asyncSettled) {
        maybeDropProbeTorrent(task);
      } else {
        task.cleanupAfterSettle = () => maybeDropProbeTorrent(task);
      }
    };

    const closeGate = (reason) => {
      if (gateClosed) return;
      gateClosed = true;
      if (deadlineTimer) clearTimeout(deadlineTimer);
      if (graceTimer) clearTimeout(graceTimer);
      for (const task of tasks) {
        if (task.ready) continue;
        task.abortedByGate = !task.settled;
        try {
          task.controller.abort();
        } catch {
          // best effort cancellation
        }
      }
      const elapsedMs = Math.max(0, now() - gateStarted);
      const readyKeys = new Set(readyTasks.keys());
      const readyCandidates = [];
      for (const candidate of selectedCandidates) {
        const infoHash =
          typeof candidate?.infoHash === 'string'
            ? candidate.infoHash.trim().toLowerCase()
            : '';
        const key = healthKey(infoHash, candidateFilename(candidate));
        if (readyKeys.has(key)) {
          readyCandidates.push(candidate);
          if (readyCandidates.length >= maxReadyResults) break;
        }
      }
      // Unknown-language rows admitted from the final probe tier are not part
      // of the ranked candidate list, so map any remaining ready tasks after
      // the ranked ones (their probe-confirmed language was already checked).
      if (readyCandidates.length < maxReadyResults) {
        const includedKeys = new Set(
          readyCandidates.map((candidate) => {
            const infoHash =
              typeof candidate?.infoHash === 'string'
                ? candidate.infoHash.trim().toLowerCase()
                : '';
            return healthKey(infoHash, candidateFilename(candidate));
          })
        );
        for (const task of tasks) {
          if (!task.ready || includedKeys.has(task.key)) continue;
          readyCandidates.push(task.candidate);
          includedKeys.add(task.key);
          if (readyCandidates.length >= maxReadyResults) break;
        }
      }
      // Within a language and quality tier, a verified 5.1/7.1 track breaks the
      // tie ahead of stereo. Quality still dominates, so this cannot promote a
      // 1080p stream over a healthy 4K one.
      if (config.streamPreferSurround && readyCandidates.length > 1) {
        const languageRankOf = (candidate) => {
          const infoHash =
            typeof candidate?.infoHash === 'string'
              ? candidate.infoHash.trim().toLowerCase()
              : '';
          return candidateReadinessLanguageRank(
            candidate,
            ignoreTitles,
            originalLanguage,
            infoHash,
            candidateFilename(candidate)
          );
        };
        const surroundRankOf = (candidate) => {
          const infoHash =
            typeof candidate?.infoHash === 'string'
              ? candidate.infoHash.trim().toLowerCase()
              : '';
          const codec = lookupCodecResult(
            infoHash,
            candidateFilename(candidate),
            null
          );
          return audioSurroundRank({ layouts: probedAudioLayouts(codec) });
        };
        readyCandidates.sort((left, right) => {
          const languageDiff = languageRankOf(left) - languageRankOf(right);
          if (languageDiff !== 0) return languageDiff;
          const qualityDiff =
            parseQualityScore(right) - parseQualityScore(left);
          if (qualityDiff !== 0) return qualityDiff;
          const seederDiff = parseSeeders(right) - parseSeeders(left);
          if (seederDiff !== 0) return seederDiff;
          return surroundRankOf(left) - surroundRankOf(right);
        });
      }
      for (const task of tasks) {
        if (!task.ready) continue;
        markHashServed(task.infoHash);
      }
      for (const candidate of readyCandidates) {
        markHashServed(candidate && candidate.infoHash);
      }
      const readinessUpdates = [];
      for (const task of tasks) {
        if (task.ready) {
          readinessUpdates.push({
            key: task.key,
            status: 'ready',
            details: taskDetails(task)
          });
          continue;
        }
        const failed =
          task.failureReason === 'slow_rate' ||
          task.failureReason === 'short_response' ||
          task.failureReason === 'implausible_size' ||
          task.failureReason === 'warm_failed' ||
          task.failureReason === 'metadata_failed';
        if (failed) {
          readinessUpdates.push({
            key: task.key,
            status: 'slow',
            details: taskDetails(task)
          });
        }
        requestProbeCleanup(task);
      }
      updateReadinessStatuses(readinessUpdates);
      logger?.debug?.('Readiness gate closed', {
        type,
        id,
        closeReason: reason,
        elapsedMs,
        readyCandidates: readyCandidates.length,
        tiers: tiers.length,
        probes: tasks.map((task) => ({
          filename: task.filename,
          tier: task.tier,
          languageRank: task.languageRank,
          ready: task.ready,
          settled: task.settled,
          failureReason: task.failureReason,
          firstByteMs: task.firstByteMs,
          startupMs: task.startupMs,
          receivedBytes: task.receivedBytes
        }))
      });
      resolveGate({
        readyCandidates,
        winner: readyCandidates[0] || null,
        elapsedMs,
        probeCount: tasks.length,
        closeReason: reason,
        readyCount: readyCandidates.length
      });
    };

    const bestReadyLanguageRank = () => {
      let bestRank = Infinity;
      for (const task of readyTasks.values()) {
        if (task.languageRank < bestRank) bestRank = task.languageRank;
      }
      return bestRank;
    };

    const pendingPreferredExists = () => {
      if (readyTasks.size === 0) return false;
      const bestRank = bestReadyLanguageRank();
      if (
        tasks.some(
          (task) =>
            !task.settled &&
            !task.ready &&
            task.languageRank < bestRank
        )
      ) {
        return true;
      }
      let readyTier = Infinity;
      for (const task of readyTasks.values()) {
        if (task.tier < readyTier) readyTier = task.tier;
      }
      const maxQueueTier = Math.min(currentTier, readyTier);
      for (let tier = 0; tier <= maxQueueTier; tier += 1) {
        if (
          tierQueues[tier] &&
          tierQueues[tier].some((entry) => entry.languageRank < bestRank)
        ) {
          return true;
        }
      }
      return false;
    };

    const hasQueuedProbeWork = () => {
      if (readyTasks.size === 0) return false;
      let readyTier = Infinity;
      for (const task of readyTasks.values()) {
        if (task.tier < readyTier) readyTier = task.tier;
      }
      if (tasks.some((task) => !task.settled && !task.ready)) return true;
      const maxQueueTier = Math.min(currentTier, readyTier);
      for (let tier = 0; tier <= maxQueueTier; tier += 1) {
        if (tierQueues[tier] && tierQueues[tier].length > 0) return true;
      }
      return false;
    };

    const recomputeGrace = () => {
      if (gateClosed || readyTasks.size === 0) return;
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      const remaining = deadlineAt - now();
      if (remaining <= 0) {
        closeGate('deadline');
        return;
      }
      refillDuringGrace();
      let target = now();
      if (pendingPreferredExists()) {
        target = Math.max(target, preferredGraceDeadline);
      }
      if (
        readyTasks.size < maxReadyResults &&
        collectMs > 0 &&
        hasQueuedProbeWork()
      ) {
        target = Math.max(target, firstReadyAt + collectMs);
      } else if (
        collectMs <= 0 &&
        readyTasks.size < maxReadyResults &&
        tasks.some((task) => !task.settled)
      ) {
        target = Math.max(target, batchDeadline);
      }
      const delay = Math.max(0, Math.min(target - now(), remaining));
      if (delay <= 0) {
        closeGate('ready');
        return;
      }
      graceTimer = setTimeout(() => {
        if (gateClosed) return;
        recomputeGrace();
      }, delay);
    };

    const atProbeCap = () =>
      maxProbesPerRequest > 0 && tasks.length >= maxProbesPerRequest;

    const refillDuringGrace = () => {
      if (gateClosed || readyTasks.size === 0) return;
      const atCapacity = readyTasks.size >= maxReadyResults;
      let readyTier = Infinity;
      for (const task of readyTasks.values()) {
        if (task.tier < readyTier) readyTier = task.tier;
      }
      const bestRank = bestReadyLanguageRank();
      while (
        activeTasks < maxProbes &&
        !atProbeCap() &&
        currentTier <= readyTier &&
        tierQueues[currentTier] &&
        tierQueues[currentTier].length > 0
      ) {
        const queue = tierQueues[currentTier];
        const preferredIndex = queue.findIndex(
          (entry) => entry.languageRank < bestRank
        );
        if (atCapacity && preferredIndex < 0) break;
        const entry =
          preferredIndex >= 0
            ? queue.splice(preferredIndex, 1)[0]
            : queue.shift();
        startTask(entry, currentTier);
      }
    };

    const startAvailable = () => {
      if (gateClosed || readyTasks.size > 0) return;
      if (atProbeCap()) {
        if (activeTasks === 0) closeGate('exhausted');
        return;
      }
      while (activeTasks < maxProbes) {
        if (atProbeCap()) {
          if (activeTasks === 0) closeGate('exhausted');
          return;
        }
        if (!tierQueues[currentTier]) break;
        if (tierQueues[currentTier].length > 0) {
          const entry = tierQueues[currentTier].shift();
          startTask(entry, currentTier);
          continue;
        }
        if (activeByTier[currentTier] > 0) return;
        let nextTier = currentTier + 1;
        while (
          nextTier < tierQueues.length &&
          tierQueues[nextTier].length === 0
        ) {
          nextTier += 1;
        }
        if (nextTier >= tierQueues.length) {
          if (activeTasks === 0) closeGate('exhausted');
          return;
        }
        currentTier = nextTier;
      }
    };

    const startTask = (entry, tierIndex) => {
      if (gateClosed) return;
      activeTasks += 1;
      activeByTier[tierIndex] += 1;
      const controller = new AbortController();
      const task = {
        ...entry,
        tier: tierIndex,
        controller,
        ready: false,
        settled: false,
        failureReason: null,
        startupMs: null,
        firstByteMs: null,
        firstByteAt: null,
        warmStarted: false,
        warmStartedAt: null,
        transferNotified: false,
        receivedBytes: 0,
        totalBytes: null,
        measuredMbps: null,
        requiredMbps: null,
        transferMs: null,
        metadataStarted: false,
        abortedByGate: false,
        addedTorrent: false,
        asyncSettled: false,
        cleanupRequested: false,
        cleanupAttempted: false,
        cleanupAfterSettle: null,
        probedConfiguredLanguage: false,
        peakWarmups: 1
      };
      tasks.push(task);
      const resolveProbe = (ready) => {
        if (task.settled) return;
        task.settled = true;
        activeTasks = Math.max(0, activeTasks - 1);
        activeByTier[tierIndex] = Math.max(0, activeByTier[tierIndex] - 1);
        if (gateClosed) return;
        if (ready) {
          task.ready = true;
          task.startupMs = Math.max(0, now() - gateStarted);
          readyTasks.set(task.key, task);
          if (firstReadyAt === null) {
            firstReadyAt = now();
            preferredGraceDeadline = firstReadyAt + preferredGraceMs;
            batchDeadline = firstReadyAt + BATCH_GRACE_MS;
          }
          refillDuringGrace();
          recomputeGrace();
        } else if (readyTasks.size > 0) {
          refillDuringGrace();
          recomputeGrace();
        } else {
          startAvailable();
        }
      };
      task.metadataStarted = true;
      adjustActiveProbeLookup(entry.infoHash, 1);
      const metadataPromise = Promise.resolve().then(() =>
        resolveFileWithHealth(entry.infoHash, entry.filename, {
          signal: controller.signal,
          timeoutMs: Math.max(
            1,
            Math.min(metadataTimeoutMs, deadlineAt - now())
          )
        })
      );
      const chain = metadataPromise
        .then(async (result) => {
          task.addedTorrent = Boolean(result && result.added === true);
          if (task.settled) return null;
          if (gateClosed || controller.signal.aborted) {
            resolveProbe(false);
            return null;
          }
          if (result && result.aborted === true) {
            resolveProbe(false);
            return null;
          }
          const index = result && result.id;
          if (!Number.isSafeInteger(index) || index <= 0) {
            task.failureReason = 'metadata_failed';
            resolveProbe(false);
            return null;
          }
          if (headerProbeEnabled) {
            let probeMap = null;
            try {
              probeMap = await codecProbe.probeCandidates(
                [{ infoHash: entry.infoHash, filename: entry.filename }],
                {
                  waitMs: Math.max(
                    1,
                    Math.min(headerProbeWaitMs, deadlineAt - now())
                  ),
                  foreground: true
                }
              );
            } catch {
              probeMap = null;
            }
            if (task.settled) return null;
            if (gateClosed || controller.signal.aborted) {
              resolveProbe(false);
              return null;
            }
            if (probeMap instanceof Map) {
              const codec = probeMap.get(
                codecCacheKey(entry.infoHash, entry.filename)
              );
              if (codec && codec.status === 'ok') {
                const audioInfo = probedAudioLanguageInfo(codec);
                if (audioInfo && audioInfo.complete) {
                  const canonical = new Set(
                    audioInfo.languages
                      .map((language) => canonicalAudioLanguageTag(language))
                      .filter(Boolean)
                  );
                  if (
                    config.streamLanguages.some((language) =>
                      canonical.has(language)
                    )
                  ) {
                    task.probedConfiguredLanguage = true;
                  } else {
                    // A complete probe proves the file has no configured
                    // audio language; do not spend MiB warming it.
                    task.failureReason = 'language_mismatch';
                    resolveProbe(false);
                    return null;
                  }
                }
              }
            }
          }
          const readyTarget = readinessReadyBytesFor(
            entry.candidate,
            runtimeMinutes,
            readyBytes,
            readySeconds
          );
          if (
            entry.requiresProbedLanguage &&
            !task.probedConfiguredLanguage
          ) {
            // Never spend MiB on a row admitted only for being untagged when
            // the header probe could not prove German/English audio.
            task.failureReason = 'language_unverified';
            resolveProbe(false);
            return null;
          }
          task.warmStarted = true;
          task.warmStartedAt = now();
          return Promise.resolve()
            .then(() =>
              streamWarmup.warm({
                infoHash: entry.infoHash,
                filename: entry.filename,
                index,
                bytes: readyTarget,
                timeoutMs: Math.max(
                  1,
                  Math.min(warmTimeoutMs, deadlineAt - now())
                ),
                signal: controller.signal,
                onFirstByte: () => {
                  if (gateClosed || task.firstByteMs !== null) return;
                  task.firstByteAt = now();
                  task.firstByteMs = Math.max(0, task.firstByteAt - gateStarted);
                  activeWarmupTasks.add(task);
                  for (const active of activeWarmupTasks) {
                    active.peakWarmups = Math.max(
                      active.peakWarmups || 1,
                      activeWarmupTasks.size
                    );
                  }
                },
                onComplete: (info) => {
                  if (!info || typeof info !== 'object') return;
                  task.transferNotified = true;
                  const received = Number(info.received);
                  if (Number.isSafeInteger(received) && received >= 0) {
                    task.receivedBytes = received;
                  }
                  const total = Number(info.totalBytes);
                  if (Number.isSafeInteger(total) && total > 0) {
                    task.totalBytes = total;
                  }
                }
              })
            )
            .then(
              (warmedValue) => warmedValue === true,
              () => false
            )
            .then((warmed) => {
              if (task.settled) return;
              if (!warmed || gateClosed) {
                if (!warmed && !gateClosed) task.failureReason = 'warm_failed';
                resolveProbe(false);
                return;
              }
              if (
                task.requiresProbedLanguage &&
                !task.probedConfiguredLanguage
              ) {
                task.failureReason = 'language_unverified';
                resolveProbe(false);
                return;
              }
              const declaredSizeBytes = parseSizeBytes(entry.candidate);
              const effectiveSizeBytes =
                task.transferNotified && task.totalBytes !== null
                  ? task.totalBytes
                  : declaredSizeBytes;
              const runtime = Number(runtimeMinutes);
              if (isImplausibleMediaSize(effectiveSizeBytes, runtime)) {
                task.failureReason = 'implausible_size';
                logger?.debug?.(
                  'Readiness probe rejected implausible media size',
                  {
                    type,
                    id,
                    filename: entry.filename,
                    sizeBytes: effectiveSizeBytes,
                    declaredSizeBytes,
                    totalBytes: task.totalBytes,
                    runtimeMinutes: Number.isFinite(runtime) ? runtime : null
                  }
                );
                resolveProbe(false);
                return;
              }
              const expectedBytes =
                task.transferNotified &&
                task.totalBytes !== null &&
                task.totalBytes < readyTarget
                  ? task.totalBytes
                  : readyTarget;
              const actualReceived = task.transferNotified
                ? task.receivedBytes
                : readyTarget;
              if (actualReceived < expectedBytes) {
                task.failureReason = 'short_response';
                logger?.debug?.('Readiness probe received short response', {
                  type,
                  id,
                  filename: entry.filename,
                  expectedBytes,
                  receivedBytes: actualReceived,
                  totalBytes: task.totalBytes
                });
                resolveProbe(false);
                return;
              }
              const warmElapsedMs = Math.max(
                1,
                now() - (task.warmStartedAt ?? gateStarted)
              );
              // Judge sustained transfer after the first verified bytes arrive.
              // A high-bitrate stream can legitimately spend seconds filling
              // its first large piece (e.g. Vio's 16 MiB piece at ~20 Mbps)
              // before TorrServer releases buffered bytes; counting that startup
              // wait against the file bitrate rejects playable streams, while a
              // stalled second piece still shows a low post-first-byte rate.
              const transferMs =
                task.firstByteAt !== null
                  ? Math.max(1, now() - task.firstByteAt)
                  : warmElapsedMs;
              const measuredMbps =
                ((actualReceived * 8) / (transferMs / 1000)) / 1e6;
              const effectiveMbps = effectiveMeasuredMbps(
                measuredMbps,
                task.peakWarmups,
                shareBandwidth
              );
              const computedRequiredMbps = computeMediaBitrateMbps(
                effectiveSizeBytes,
                runtime
              );
              const requiredMbps =
                Number.isFinite(computedRequiredMbps) &&
                computedRequiredMbps >= MIN_PLAUSIBLE_BITRATE_MBPS
                  ? computedRequiredMbps
                  : minBitrateMbps;
              task.measuredMbps = measuredMbps;
              task.requiredMbps = requiredMbps;
              task.transferMs = transferMs;
              if (
                requiredMbps > 0 &&
                effectiveMbps < requiredMbps * 0.85
              ) {
                task.failureReason = 'slow_rate';
                logger?.debug?.('Readiness probe too slow for stream bitrate', {
                  type,
                  id,
                  filename: entry.filename,
                  receivedBytes: actualReceived,
                  readyBytes: readyTarget,
                  warmElapsedMs,
                  transferMs,
                  measuredMbps: Number(measuredMbps.toFixed(2)),
                  effectiveMbps: Number(effectiveMbps.toFixed(2)),
                  peakWarmups: task.peakWarmups,
                  requiredMbps: Number(requiredMbps.toFixed(2)),
                  firstByteMs: task.firstByteMs
                });
                resolveProbe(false);
                return;
              }
              resolveProbe({ key: task.key, startupMs: task.startupMs });
            })
            .finally(() => {
              activeWarmupTasks.delete(task);
            });
        })
        .catch(() => {
          if (!task.failureReason && !gateClosed) {
            task.failureReason = 'warm_failed';
          }
          resolveProbe(false);
        })
        .finally(() => {
          adjustActiveProbeLookup(entry.infoHash, -1);
          task.asyncSettled = true;
          if (task.cleanupAfterSettle) {
            const callback = task.cleanupAfterSettle;
            task.cleanupAfterSettle = null;
            callback();
          }
        });
      task.chain = chain;
    };

    logger?.debug?.('Readiness gate probing candidates', {
      type,
      id,
      tiers: tiers.map((tier, index) => ({
        tier: index,
        probes: tier.map((entry) => entry.filename)
      })),
      readyBytes,
      readySeconds,
      headerProbe: headerProbeEnabled,
      maxProbesPerRequest,
      waitMs,
      preferredGraceMs,
      readyResults: maxReadyResults
    });
    deadlineTimer = setTimeout(() => closeGate('deadline'), waitMs);
    startAvailable();
    return gatePromise;
  }

  function awaitWithDeadline(promise, deadline) {
    if (deadline === null) return Promise.resolve(promise);
    const remaining = deadline - now();
    if (remaining <= 0) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      let timer;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(value);
      };
      timer = setTimeout(() => finish(null), remaining);
      Promise.resolve(promise).then(
        (value) => finish(value),
        () => finish(null)
      );
    });
  }

  async function handleStream({ type, id, extra }) {
    try {
      const requestStartedAt = now();
      let readinessGateMetrics = null;
      let codecResultCount = 0;
      const logRequestMetrics = (extra = {}) =>
        logger?.info?.('Stream request metrics', {
          type,
          id,
          totalMs: Math.max(0, now() - requestStartedAt),
          streams: 0,
          codecResults: codecResultCount,
          readinessGate: readinessGateMetrics,
          ...extra
        });
      if (!validType(type) || !validId(id)) {
        logger?.warn?.('Stream handler called with invalid type or id', {
          type,
          id
        });
        return { streams: [] };
      }

      const selfBase =
        config.selfBaseUrl || (extra && extra._base) || null;
      if (!selfBase) {
        logger?.warn?.('No addon base URL available; cannot build /play URLs', {
          type,
          id
        });
        return { streams: [] };
      }

      const prefetchEnabled = !extra || extra.prefetch !== false;
      const resultWaitMs = prefetchEnabled
        ? Math.max(0, Number(config.streamResultWaitMs) || 0)
        : 0;
      const requestDeadline =
        resultWaitMs > 0 ? now() + resultWaitMs : null;
      const remainingWaitMs = () =>
        requestDeadline === null
          ? 0
          : Math.max(0, requestDeadline - now());

      const metadataNeededForSelection = Boolean(
        config.streamInferOriginalLanguage ||
        config.streamTitleFilterEnabled ||
        (type === 'movie' && Number(config.streamMaxBitrateMbps) > 0)
      );
      const metadataPromise =
        metadataNeededForSelection &&
        metadata &&
        typeof metadata.getTitleInfo === 'function'
          ? Promise.resolve()
              .then(() => metadata.getTitleInfo({ type, id }))
              .catch(() => null)
          : Promise.resolve(null);
      const streamRequest = { type, id };
      if (requestDeadline !== null) streamRequest.deadline = requestDeadline;
      const candidates = await torrentio.getStreams(streamRequest);
      if (!candidates.length) {
        logger?.warn?.('No streams returned from stream sources', { type, id });
        logRequestMetrics({ streams: 0, reason: 'no_candidates' });
        return { streams: [] };
      }
      registerCandidateTrackers(candidates);

      const titleInfo = await awaitWithDeadline(
        metadataPromise,
        requestDeadline
      );
      const ignoreTitles =
        titleInfo && Array.isArray(titleInfo.titles)
          ? titleInfo.titles.filter((value) => typeof value === 'string')
          : [];
      const originalLanguage =
        config.streamInferOriginalLanguage &&
        titleInfo &&
        typeof titleInfo.originalLanguage === 'string' &&
        config.streamLanguages.includes(titleInfo.originalLanguage)
          ? titleInfo.originalLanguage
          : null;
      const runtimeMinutes =
        type === 'movie' &&
        titleInfo &&
        Number.isFinite(titleInfo.runtimeMinutes) &&
        titleInfo.runtimeMinutes > 0
          ? titleInfo.runtimeMinutes
          : null;
      const selectionMetadataKey = JSON.stringify([
        ignoreTitles,
        originalLanguage,
        Boolean(config.streamInferOriginalLanguage),
        runtimeMinutes
      ]);

      pruneHealth(now());
      const codecVersionAtStart = currentCodecVersion();
      let selectionHealthVersion = healthVersion;
      const baseSelectionVersion = `${healthVersion}:${codecVersionAtStart}:${selectionMetadataKey}`;
      let cachedSelection = selectedCandidatesCache.get(candidates);
      let selectedCandidates;
      const selectCandidates = (codecsMap, selectionOptions = {}) => {
        const requestedMaxResults = Number(selectionOptions.maxResults);
        const maxResults =
          Number.isSafeInteger(requestedMaxResults) && requestedMaxResults > 0
            ? requestedMaxResults
            : config.maxStreams;
        const selectionLogger = Object.hasOwn(selectionOptions, 'logger')
          ? selectionOptions.logger
          : logger;
        return selectStreamCandidates(
          candidates,
          {
            languages: config.streamLanguages,
            allowUnknownLanguages: config.streamAllowUnknownLanguages,
            languageFallbackOnly: Boolean(config.streamLanguageFallbackOnly),
            minSeeders: config.streamMinSeeders,
            qualitySeedFloors: config.streamQualitySeedFloors || {},
            heavyRemuxMinSeeders: config.streamHeavyRemuxMinSeeders || 0,
            sizeDemotionBytes:
              Math.max(0, Number(config.streamSizeDemotionGb) || 0) * 1024 ** 3,
            maxBitrateMbps: Math.max(
              0,
              Number(config.streamMaxBitrateMbps) || 0
            ),
            demoteVideoCodecs: config.streamDemoteVideoCodecs || [],
            runtimeMinutes,
            isUnhealthy: (candidate, infoHash, filename) =>
              isUnhealthySwarm(infoHash, filename),
            isSlow: (candidate, infoHash, filename) =>
              isSlowSwarm(infoHash, filename) ||
              isReadinessSlow(infoHash, filename),
            getProbedLanguageInfo: (candidate, infoHash, filename) =>
              lookupProbedLanguageInfo(infoHash, filename, codecsMap),
            getProbedVideoCodec: (candidate, infoHash, filename) =>
              lookupProbedVideoCodec(infoHash, filename, codecsMap),
            getProbedAudioInfo: (candidate, infoHash, filename) => ({
              layouts: probedAudioLayouts(
                lookupCodecResult(infoHash, filename, codecsMap)
              )
            }),
            preferSurround: Boolean(config.streamPreferSurround),
            getSwarmHealth: (candidate, infoHash, filename) =>
              getHealthEntry(swarmHealthKey(infoHash)),
            ignoreTitles,
            originalLanguage,
            inferOriginalLanguage: Boolean(config.streamInferOriginalLanguage),
            sortKeys: config.streamSortKeys,
            maxResults,
            context: { type, id }
          },
          selectionLogger
        );
      };
      const applySelection = (codecsMap) => {
        selectedCandidates = selectCandidates(codecsMap);
        cachedSelection = {
          version: `${healthVersion}:${currentCodecVersion()}:${selectionMetadataKey}`,
          selectedCandidates
        };
        selectedCandidatesCache.set(candidates, cachedSelection);
        selectionHealthVersion = healthVersion;
        return selectedCandidates;
      };

      if (cachedSelection && cachedSelection.version === baseSelectionVersion) {
        selectedCandidates = cachedSelection.selectedCandidates;
      } else {
        applySelection(null);
      }
      const unknownProbingPossible = Boolean(
        config.streamReadinessGateEnabled &&
          config.streamProbeUnknownLanguages &&
          config.streamReadinessHeaderProbe &&
          codecProbe &&
          typeof codecProbe.probeCandidates === 'function'
      );
      if (!selectedCandidates.length && !unknownProbingPossible) {
        logRequestMetrics({ streams: 0, reason: 'empty_selection' });
        return { streams: [] };
      }

      let codecs;
      let readinessGateApplied = false;
      if (
        config.streamReadinessGateEnabled &&
        prefetchEnabled &&
        streamWarmup &&
        typeof streamWarmup.warm === 'function'
      ) {
        let rankedCandidates = selectedCandidates;
        try {
          const fullRanking = selectCandidates(null, {
            maxResults: candidates.length,
            logger: null
          });
          if (Array.isArray(fullRanking) && fullRanking.length > 0) {
            rankedCandidates = fullRanking;
          }
        } catch (err) {
          logger?.warn?.('Readiness gate full candidate ranking failed', {
            type,
            id,
            message: err?.message || String(err)
          });
        }
        const configuredReadyResults = Number(
          config.streamReadinessReadyResults
        );
        const maxReadyResults = Math.max(
          1,
          Math.min(
            10,
            Number.isSafeInteger(configuredReadyResults) &&
              configuredReadyResults > 0
              ? configuredReadyResults
              : 1
          )
        );
        // A verified ready stream from a recent listing is served immediately;
        // re-proving it on every browse costs 12-30 s for no new information.
        // Entries expire by TTL and are invalidated by a failed /play or a
        // probe-confirmed foreign language, so a dead link does not stick for
        // the whole ready TTL.
        const reusedReady = [];
        if (config.streamReadinessReuseReady !== false) {
          const timestamp = now();
          const configuredMaxAge = Number(
            config.streamReadinessReuseMaxAgeMs
          );
          const maxAge =
            Number.isFinite(configuredMaxAge) && configuredMaxAge > 0
              ? configuredMaxAge
              : Infinity;
          const reusedHashes = new Set();
          for (const candidate of rankedCandidates) {
            const infoHash =
              typeof candidate?.infoHash === 'string'
                ? candidate.infoHash.trim().toLowerCase()
                : '';
            if (!validInfoHash(infoHash) || reusedHashes.has(infoHash)) {
              continue;
            }
            const filename = candidateFilename(candidate);
            const entry = readinessStore.get(healthKey(infoHash, filename));
            if (
              entry &&
              entry.status === 'ready' &&
              timestamp - Number(entry.checkedAt || 0) <= maxAge
            ) {
              reusedHashes.add(infoHash);
              reusedReady.push(candidate);
              if (reusedReady.length >= maxReadyResults) break;
            }
          }
        }
        let readinessGateReused = false;
        if (reusedReady.length > 0) {
          readinessGateReused = true;
          readinessGateApplied = true;
          selectedCandidates = reusedReady;
          codecs = new Map();
          for (const candidate of reusedReady) {
            const infoHash =
              typeof candidate?.infoHash === 'string'
                ? candidate.infoHash.trim().toLowerCase()
                : '';
            const filename = candidateFilename(candidate);
            markHashServed(infoHash);
            const cached = lookupCodecResult(infoHash, filename, null);
            if (cached) codecs.set(codecCacheKey(infoHash, filename), cached);
          }
          logger?.info?.('Readiness gate reused verified stream(s)', {
            type,
            id,
            readyCount: reusedReady.length
          });
          // The warm bytes from the original probe are gone after
          // TorrentDisconnectTimeout; re-warm the top reused stream in the
          // background so the click is not cold.
          prefetchSelected(reusedReady, { type, id }, prefetchEnabled);
          readinessGateMetrics = {
            reused: true,
            readyCount: reusedReady.length
          };
        } else {
          // Unknown-language rows are normally dropped before selection. When
          // the header probe is available, let a couple of the best ones into
          // the gate's last tier: they are returned only if ffprobe proves a
          // configured audio language.
          const unknownCandidatesForGate = [];
          if (
            config.streamProbeUnknownLanguages &&
            config.streamReadinessHeaderProbe &&
            codecProbe &&
            typeof codecProbe.probeCandidates === 'function'
          ) {
            const knownHashes = new Set();
            for (const candidate of rankedCandidates) {
              const infoHash =
                typeof candidate?.infoHash === 'string'
                  ? candidate.infoHash.trim().toLowerCase()
                  : '';
              if (validInfoHash(infoHash)) knownHashes.add(infoHash);
            }
            const pool = [];
            for (const candidate of candidates) {
              if (!candidate || typeof candidate !== 'object') continue;
              const infoHash =
                typeof candidate.infoHash === 'string'
                  ? candidate.infoHash.trim().toLowerCase()
                  : '';
              if (!validInfoHash(infoHash) || knownHashes.has(infoHash)) {
                continue;
              }
              const detected = detectAudioLanguages(candidate, {
                ignoreTitles
              });
              if (detected.languages.size > 0) continue;
              knownHashes.add(infoHash);
              pool.push(candidate);
            }
            pool.sort(
              (left, right) =>
                parseQualityScore(right) - parseQualityScore(left) ||
                parseSeeders(right) - parseSeeders(left)
            );
            const configuredCount = Number(config.streamUnknownProbeCount);
            const count =
              Number.isSafeInteger(configuredCount) && configuredCount >= 0
                ? Math.min(5, configuredCount)
                : 2;
            unknownCandidatesForGate.push(...pool.slice(0, count));
          }
          const readiness = await runReadinessGate(rankedCandidates, {
            type,
            id,
            ignoreTitles,
            originalLanguage,
            runtimeMinutes,
            deadlineAt: requestDeadline,
            unknownCandidates: unknownCandidatesForGate
          });
          selectedCandidates = readiness.readyCandidates;
          readinessGateApplied = true;
          if (!selectedCandidates.length) {
            logger?.warn?.('Readiness gate found no playable stream', {
              type,
              id,
              elapsedMs: readiness.elapsedMs,
              probed: readiness.probeCount
            });
            logRequestMetrics({ streams: 0, reason: 'gate_empty' });
            return { streams: [] };
          }
          for (const candidate of selectedCandidates) {
            markHashServed(candidate && candidate.infoHash);
          }
          logger?.info?.('Readiness gate selected ready stream(s)', {
            type,
            id,
            elapsedMs: readiness.elapsedMs,
            probed: readiness.probeCount,
            readyCount: readiness.readyCount,
            closeReason: readiness.closeReason
          });
          readinessGateMetrics = {
            elapsedMs: readiness.elapsedMs,
            probes: readiness.probeCount,
            ready: readiness.readyCount,
            closeReason: readiness.closeReason
          };
        }
        if (
          !readinessGateReused &&
          codecProbe &&
          typeof codecProbe.probeCandidates === 'function' &&
          selectedCandidates.length > 0
        ) {
          const configuredCodecWait = Number(
            config.streamReadinessCodecProbeWaitMs
          );
          let codecProbeWaitMs = Number.isFinite(configuredCodecWait)
            ? Math.max(0, configuredCodecWait)
            : 3000;
          if (requestDeadline !== null) {
            const remaining = requestDeadline - now();
            codecProbeWaitMs =
              remaining <= 0
                ? 0
                : Math.min(codecProbeWaitMs, Math.floor(remaining));
          }
          try {
            const probeItems = selectedCandidates
              .slice(0, config.maxStreams)
              .map((candidate) => {
                const infoHash =
                  typeof candidate?.infoHash === 'string'
                    ? candidate.infoHash.trim().toLowerCase()
                    : '';
                return {
                  infoHash,
                  filename: candidateFilename(candidate)
                };
              });
            const probed =
              codecProbeWaitMs > 0
                ? await codecProbe.probeCandidates(probeItems, {
                    waitMs: codecProbeWaitMs,
                    foreground: true
                  })
                : await codecProbe.probeCandidates(probeItems, {
                    waitMs: 0,
                    foreground: true
                  });
            if (probed instanceof Map) codecs = probed;
          } catch (err) {
            logger?.warn?.('Readiness gate codec probing failed', {
              type,
              id,
              message: err?.message || String(err)
            });
          }
          if (codecs instanceof Map && codecs.size > 0) {
            const candidateLanguageRankAfterProbe = (candidate) => {
              const infoHash =
                typeof candidate?.infoHash === 'string'
                  ? candidate.infoHash.trim().toLowerCase()
                  : '';
              const filename = candidateFilename(candidate);
              const probed = lookupProbedLanguageInfo(
                infoHash,
                filename,
                codecs
              );
              if (
                probed &&
                Array.isArray(probed.languages) &&
                probed.languages.length > 0
              ) {
                const canonical = new Set(
                  probed.languages
                    .map((language) => canonicalAudioLanguageTag(language))
                    .filter(Boolean)
                );
                if (probed.complete) {
                  const rank = config.streamLanguages.findIndex((language) =>
                    canonical.has(language)
                  );
                  if (rank !== -1) return rank;
                } else {
                  const detected = detectAudioLanguages(candidate, {
                    ignoreTitles
                  });
                  const combined = new Set([
                    ...detected.languages,
                    ...canonical
                  ]);
                  const rank = config.streamLanguages.findIndex((language) =>
                    combined.has(language)
                  );
                  if (rank !== -1) return rank;
                }
              }
              return candidateReadinessLanguageRank(
                candidate,
                ignoreTitles,
                originalLanguage,
                infoHash,
                filename
              );
            };
            const compatible = [];
            const demoted = [];
            for (const candidate of selectedCandidates) {
              const infoHash =
                typeof candidate?.infoHash === 'string'
                  ? candidate.infoHash.trim().toLowerCase()
                  : '';
              const filename = candidateFilename(candidate);
              const codec = codecs.get(codecCacheKey(infoHash, filename));
              if (codec && codec.status === 'ok') {
                const audioInfo = probedAudioLanguageInfo(codec);
                if (audioInfo && audioInfo.complete) {
                  const canonical = audioInfo.languages
                    .map((language) => canonicalAudioLanguageTag(language))
                    .filter(Boolean);
                  const allowed = canonical.some((language) =>
                    config.streamLanguages.includes(language)
                  );
                  if (canonical.length > 0 && !allowed) {
                    invalidateReadiness(infoHash, filename);
                    logger?.info?.(
                      'Readiness gate dropped probe-confirmed foreign stream',
                      { type, id, filename }
                    );
                    continue;
                  }
                }
                const videoCodec = normalizeVideoCodec(codec.video?.codec);
                if (
                  videoCodec &&
                  Array.isArray(config.streamDemoteVideoCodecs) &&
                  config.streamDemoteVideoCodecs.includes(videoCodec)
                ) {
                  demoted.push(candidate);
                  continue;
                }
              }
              compatible.push(candidate);
            }
            compatible.sort(
              (left, right) =>
                candidateLanguageRankAfterProbe(left) -
                candidateLanguageRankAfterProbe(right)
            );
            demoted.sort(
              (left, right) =>
                candidateLanguageRankAfterProbe(left) -
                candidateLanguageRankAfterProbe(right)
            );
            selectedCandidates = [...compatible, ...demoted];
            if (!selectedCandidates.length) {
              logger?.warn?.(
                'Readiness gate candidates filtered after codec probe',
                { type, id }
              );
              logRequestMetrics({ streams: 0, reason: 'codec_filtered' });
              return { streams: [] };
            }
          }
        }
      } else if (config.streamReadinessGateEnabled && prefetchEnabled) {
        logger?.warn?.('Readiness gate skipped: stream warmup unavailable', {
          type,
          id
        });
      }

      let prefetchStarted = false;
      if (
        !readinessGateApplied &&
        codecProbe &&
        typeof codecProbe.probeCandidates === 'function' &&
        prefetchEnabled
      ) {
        const buildProbeList = () =>
          selectedCandidates
            .slice(0, config.maxStreams)
            .map((candidate) => {
              const infoHash =
                typeof candidate?.infoHash === 'string'
                  ? candidate.infoHash.trim().toLowerCase()
                  : '';
              const rawFilename =
                candidate?.behaviorHints &&
                typeof candidate.behaviorHints.filename === 'string'
                  ? candidate.behaviorHints.filename
                  : '';
              return {
                infoHash,
                filename: normalizeFilenameHint(rawFilename)
              };
            });
        const warnAllFiltered = () => {
          logger?.warn?.(
            'All candidates filtered after probed language check',
            { type, id }
          );
          logRequestMetrics({ streams: 0, reason: 'codec_filtered' });
        };
        try {
          codecs = new Map();
          if (requestDeadline !== null) {
            // Budgeted path: use the request wait budget to probe all selected
            // streams concurrently, reselect/promote/filter, and backfill.
            // Prefetch waits until probing settles so a filtered top stream is
            // not warmed.
            const probeBudgetBatch = async (items, waitBudget) => {
              const results = new Map();
              const merge = (map) => {
                if (!(map instanceof Map)) return;
                for (const [key, value] of map) results.set(key, value);
              };
              if (waitBudget <= 0) {
                merge(
                  await codecProbe.probeCandidates(
                    items,
                    { waitMs: 0, foreground: false }
                  )
                );
                return results;
              }
              const [topCandidate, ...restCandidates] = items;
              if (restCandidates.length > 0) {
                merge(
                  await codecProbe.probeCandidates(
                    restCandidates,
                    { waitMs: 0, foreground: false }
                  )
                );
              }
              merge(
                await codecProbe.probeCandidates(
                  [topCandidate],
                  { waitMs: waitBudget, foreground: true }
                )
              );
              if (restCandidates.length > 0) {
                merge(
                  await codecProbe.probeCandidates(
                    restCandidates,
                    {
                      waitMs: remainingWaitMs(),
                      foreground: false
                    }
                  )
                );
              }
              return results;
            };
            const settledProbeKeys = new Set();
            let iterations = 0;
            const maxIterations = Math.max(
              2,
              Math.min(
                20,
                Math.ceil(
                  candidates.length / Math.max(1, config.maxStreams)
                ) + 2
              )
            );
            let firstPass = true;
            while (iterations < maxIterations) {
              iterations += 1;
              const probeCandidates = buildProbeList();
              const pendingCandidates = probeCandidates.filter(
                (probeCandidate) =>
                  !settledProbeKeys.has(
                    codecCacheKey(
                      probeCandidate.infoHash,
                      probeCandidate.filename
                    )
                  )
              );
              if (pendingCandidates.length === 0) break;
              const waitBudget = remainingWaitMs();
              if (!firstPass && waitBudget <= 0) break;
              firstPass = false;
              const snapshotBefore = captureProbedSnapshot(
                selectedCandidates,
                codecs
              );
              const probed = await probeBudgetBatch(
                pendingCandidates,
                waitBudget
              );
              let progress = false;
              let queueFullSeen = false;
              for (const [key, value] of probed) {
                const existing = codecs.get(key);
                if (
                  existing &&
                  existing.status !== 'pending' &&
                  value &&
                  value.status === 'pending'
                ) {
                  continue;
                }
                if (value) codecs.set(key, value);
                if (value && value.status !== 'pending') {
                  if (!settledProbeKeys.has(key)) progress = true;
                  settledProbeKeys.add(key);
                } else if (value && value.reason === 'queue_full') {
                  queueFullSeen = true;
                }
              }
              for (const probeCandidate of probeCandidates) {
                const key = codecCacheKey(
                  probeCandidate.infoHash,
                  probeCandidate.filename
                );
                const current = codecs.get(key);
                if (current && current.status !== 'pending') continue;
                const cached = lookupCodecResult(
                  probeCandidate.infoHash,
                  probeCandidate.filename,
                  codecs
                );
                if (cached && cached.status !== 'pending') {
                  codecs.set(key, cached);
                  if (!settledProbeKeys.has(key)) {
                    settledProbeKeys.add(key);
                    progress = true;
                  }
                } else if (cached && !codecs.has(key)) {
                  codecs.set(key, cached);
                }
              }
              if (
                healthVersion !== selectionHealthVersion ||
                needsProbedReselection(
                  selectedCandidates,
                  codecs,
                  snapshotBefore
                )
              ) {
                applySelection(codecs);
                if (!selectedCandidates.length) {
                  warnAllFiltered();
                  return { streams: [] };
                }
                progress = true;
              }
              const hasUnsettled = buildProbeList().some(
                (probeCandidate) =>
                  !settledProbeKeys.has(
                    codecCacheKey(
                      probeCandidate.infoHash,
                      probeCandidate.filename
                    )
                  )
              );
              if (iterations >= maxIterations) break;
              if (remainingWaitMs() <= 0) break;
              if (progress) continue;
              if (hasUnsettled) {
                if (queueFullSeen) {
                  await new Promise((resolve) =>
                    setTimeout(
                      resolve,
                      Math.min(25, Math.max(1, remainingWaitMs()))
                    )
                  );
                } else {
                  await Promise.resolve();
                }
                continue;
              }
              break;
            }
            prefetchSelected(selectedCandidates, { type, id }, prefetchEnabled);
            prefetchStarted = true;
            for (const probeCandidate of buildProbeList()) {
              const key = codecCacheKey(
                probeCandidate.infoHash,
                probeCandidate.filename
              );
              const current = codecs.get(key);
              if (current && current.status !== 'pending') continue;
              const cached = lookupCodecResult(
                probeCandidate.infoHash,
                probeCandidate.filename,
                codecs
              );
              if (cached && cached.status !== 'pending') {
                codecs.set(key, cached);
              } else if (!codecs.has(key)) {
                codecs.set(key, cached || { status: 'pending' });
              }
            }
          } else {
            let probeCandidates = buildProbeList();
            let probedSnapshot = captureProbedSnapshot(selectedCandidates, null);
            if (probeCandidates.length > 0) {
              // Give the top stream a foreground wait only when its metadata is
              // already cached (e.g. by a previous prefetch); cold metadata is
              // probed in the background so /stream is not held for it.
              const topHash = probeCandidates[0].infoHash;
              const metadataWarm =
                typeof torrServer?.hasCachedFileStats === 'function'
                  ? torrServer.hasCachedFileStats(topHash)
                  : true;
              const top = metadataWarm
                ? await codecProbe.probeCandidates(
                    [probeCandidates[0]],
                    { waitMs: config.codecProbeWaitMs }
                  )
                : await codecProbe.probeCandidates(
                    [probeCandidates[0]],
                    { waitMs: 0, foreground: true }
                  );
              if (top instanceof Map) {
                for (const [key, value] of top) codecs.set(key, value);
              }
            }

            let selectionChanged = false;
            if (
              healthVersion !== selectionHealthVersion ||
              needsProbedReselection(selectedCandidates, codecs, probedSnapshot)
            ) {
              applySelection(codecs);
              selectionChanged = true;
              if (!selectedCandidates.length) {
                warnAllFiltered();
                return { streams: [] };
              }
              probeCandidates = buildProbeList();
              probedSnapshot = captureProbedSnapshot(selectedCandidates, codecs);
            }

            // Start the top prefetch before queuing background codec probes so
            // their metadata adds do not compete with the prefetch target.
            prefetchSelected(selectedCandidates, { type, id }, prefetchEnabled);
            prefetchStarted = true;

            if (selectionChanged && probeCandidates.length > 0) {
              const newTop = probeCandidates[0];
              const cachedTop = lookupCodecResult(
                newTop.infoHash,
                newTop.filename,
                codecs
              );
              if (cachedTop) {
                const key = codecCacheKey(newTop.infoHash, newTop.filename);
                if (!codecs.has(key)) codecs.set(key, cachedTop);
              } else {
                const probedTop = await codecProbe.probeCandidates(
                  [newTop],
                  { waitMs: 0, foreground: true }
                );
                if (probedTop instanceof Map) {
                  for (const [key, value] of probedTop) codecs.set(key, value);
                }
              }
              if (
                healthVersion !== selectionHealthVersion ||
                needsProbedReselection(selectedCandidates, codecs, probedSnapshot)
              ) {
                applySelection(codecs);
                if (!selectedCandidates.length) {
                  warnAllFiltered();
                  return { streams: [] };
                }
                probeCandidates = buildProbeList();
                probedSnapshot = captureProbedSnapshot(
                  selectedCandidates,
                  codecs
                );
              }
            }

            if (probeCandidates.length > 1) {
              const rest = await codecProbe.probeCandidates(
                probeCandidates.slice(1),
                { waitMs: 0 }
              );
              if (rest instanceof Map) {
                for (const [key, value] of rest) codecs.set(key, value);
              }
            }

            for (const probeCandidate of probeCandidates) {
              const key = codecCacheKey(
                probeCandidate.infoHash,
                probeCandidate.filename
              );
              if (codecs.has(key)) continue;
              const cached = lookupCodecResult(
                probeCandidate.infoHash,
                probeCandidate.filename,
                codecs
              );
              if (cached) codecs.set(key, cached);
            }

            if (
              healthVersion !== selectionHealthVersion ||
              needsProbedReselection(selectedCandidates, codecs, probedSnapshot)
            ) {
              applySelection(codecs);
              if (!selectedCandidates.length) {
                warnAllFiltered();
                return { streams: [] };
              }
              probeCandidates = buildProbeList();
              const missing = probeCandidates.filter((probeCandidate) => {
                const key = codecCacheKey(
                  probeCandidate.infoHash,
                  probeCandidate.filename
                );
                if (codecs.has(key)) return false;
                const cached = lookupCodecResult(
                  probeCandidate.infoHash,
                  probeCandidate.filename,
                  codecs
                );
                if (cached) {
                  codecs.set(key, cached);
                  return false;
                }
                return true;
              });
              if (missing.length > 0) {
                const probed = await codecProbe.probeCandidates(
                  missing,
                  { waitMs: 0 }
                );
                if (probed instanceof Map) {
                  for (const [key, value] of probed) codecs.set(key, value);
                }
                for (const probeCandidate of missing) {
                  const key = codecCacheKey(
                    probeCandidate.infoHash,
                    probeCandidate.filename
                  );
                  if (!codecs.has(key)) {
                    codecs.set(key, { status: 'pending' });
                  }
                }
              }
            }
          }
        } catch (err) {
          logger?.warn?.('Codec probing failed', {
            type,
            id,
            message: err?.message || String(err)
          });
        }
      }

      // Verify a few unselected unknown-seed Comet rows in the background so
      // they are not permanently starved behind healthy Torrentio results: a
      // metadata resolve records observed connected seeders in swarm health,
      // letting a verified Comet release enter the selected list next time.
      if (
        !readinessGateApplied &&
        prefetchEnabled &&
        codecProbe &&
        typeof codecProbe.probeCandidates === 'function'
      ) {
        const selectedKeys = new Set(
          selectedCandidates.map((candidate) => {
            const infoHash =
              typeof candidate?.infoHash === 'string'
                ? candidate.infoHash.trim().toLowerCase()
                : '';
            return `${infoHash}:${candidateFilename(candidate)}`;
          })
        );
        const seenWatch = new Set();
        const watch = [];
        for (const candidate of candidates) {
          if (!candidate || candidate.source !== 'comet') continue;
          const infoHash =
            typeof candidate.infoHash === 'string'
              ? candidate.infoHash.trim().toLowerCase()
              : '';
          if (!validInfoHash(infoHash)) continue;
          const filename = candidateFilename(candidate);
          const key = `${infoHash}:${filename}`;
          if (selectedKeys.has(key) || seenWatch.has(key)) continue;
          seenWatch.add(key);
          if (parseSeederInfo(candidate).known) continue;
          const health = getHealthEntry(swarmHealthKey(infoHash));
          if (
            health &&
            (health.healthy !== null || health.slow === true)
          ) {
            continue;
          }
          const detected = detectAudioLanguages(candidate, { ignoreTitles });
          let languageRank = config.streamLanguages.findIndex((language) =>
            detected.languages.has(language)
          );
          if (
            languageRank === -1 &&
            detected.languages.size === 0 &&
            config.streamInferOriginalLanguage &&
            originalLanguage &&
            config.streamLanguages.includes(originalLanguage)
          ) {
            languageRank = config.streamLanguages.indexOf(originalLanguage);
          }
          if (languageRank === -1) continue;
          const sizeBytes = parseSizeBytes(candidate);
          watch.push({
            infoHash,
            filename,
            languageRank,
            quality: parseQualityScore(candidate),
            size: sizeBytes === null ? Number.POSITIVE_INFINITY : sizeBytes
          });
        }
        watch.sort(
          (a, b) =>
            a.languageRank - b.languageRank ||
            b.quality - a.quality ||
            a.size - b.size
        );
        const watchList = watch
          .slice(0, 3)
          .map(({ infoHash, filename }) => ({ infoHash, filename }));
        if (watchList.length > 0) {
          Promise.resolve()
            .then(() =>
              codecProbe.probeCandidates(watchList, {
                waitMs: 0,
                foreground: false
              })
            )
            .catch(() => {});
        }
      }

      const { season, episode } = parseSeriesInfo(type, id, extra);
      const streams = buildStremioStreams({
        candidates: selectedCandidates,
        type,
        id,
        selfBase,
        season,
        episode,
        maxStreams: config.maxStreams,
        codecs,
        ignoreTitles,
        originalLanguage,
        languages: config.streamLanguages,
        logger
      });

      if (!streams.length) {
        logger?.warn?.('No valid candidates after building proxy URLs', {
          type,
          id
        });
        return { streams };
      }

      if (!prefetchStarted && !readinessGateApplied) {
        prefetchSelected(selectedCandidates, { type, id }, prefetchEnabled);
      }

      codecResultCount = codecs instanceof Map ? codecs.size : 0;
      logRequestMetrics({ streams: streams.length });

      return { streams };
    } catch (err) {
      logger?.error?.('Stream handler error', {
        message: err?.message || String(err),
        stack: err?.stack
      });
      return { streams: [] };
    }
  }

  async function resolvePlayUrl({
    type,
    id,
    infoHash,
    season,
    episode,
    filename,
    fileIndex,
    requestBaseUrl
  }) {
    if (!validInfoHash(infoHash)) return null;
    markHashServed(infoHash);

    // Use the same basename normalization as candidate lookup/prefetch health
    // so /play coalesces with in-flight jobs and updates the same health key.
    const normalizedFilename = normalizeFilenameHint(filename);

    const configuredBase = config.torrServerUrl;
    let torrServerBase;
    if (configuredBase.startsWith('/')) {
      const origin = config.selfBaseUrl || requestBaseUrl;
      if (!origin) {
        logger?.warn?.('No base URL available for relative TorrServer URL', {
          type,
          id
        });
        return null;
      }
      const originBase = String(origin).replace(/\/+$/, '');
      torrServerBase =
        configuredBase === '/' ? originBase : `${originBase}${configuredBase}`;
    } else {
      torrServerBase = configuredBase.replace(/\/+$/, '');
    }

    // Normalize to the 1-based, path-sorted id TorrServer expects. Torrentio's
    // fileIdx is 0-based in the scraper's file order and is only a fallback.
    let index = null;
    let resolved = null;
    try {
      resolved = await resolveFileWithHealth(infoHash, normalizedFilename);
      index = resolved.id;
    } catch (err) {
      invalidateReadiness(infoHash, normalizedFilename);
      logger?.warn?.('TorrServer file id lookup failed', {
        type,
        id,
        message: err?.message || String(err)
      });
    }

    if (
      (!Number.isSafeInteger(index) || index <= 0) &&
      resolved &&
      resolved.metadataPending
    ) {
      const pendingWaitMs = Number(config.torrServerPlayMetadataWaitMs) || 0;
      const peersConnected =
        resolved.activePeers > 0 || resolved.connectedSeeders > 0;
      if (pendingWaitMs > 0 && peersConnected) {
        try {
          resolved = await resolveFileWithHealth(infoHash, normalizedFilename, {
            timeoutMs: pendingWaitMs
          });
          index = resolved.id;
        } catch (err) {
          logger?.warn?.('TorrServer file id lookup failed while pending', {
            type,
            id,
            message: err?.message || String(err)
          });
        }
      }
      if (!Number.isSafeInteger(index) || index <= 0) {
        invalidateReadiness(infoHash, normalizedFilename);
        const error = new Error(
          'TorrServer is still fetching metadata for this torrent; retry shortly'
        );
        error.statusCode = 503;
        error.code = 'METADATA_PENDING';
        error.publicMessage = 'metadata pending, retry shortly';
        error.retryAfterSeconds = 2;
        logger?.warn?.('TorrServer metadata pending during play', {
          type,
          id,
          activePeers: resolved.activePeers,
          connectedSeeders: resolved.connectedSeeders
        });
        throw error;
      }
    }

    if (!Number.isSafeInteger(index) || index <= 0) {
      invalidateReadiness(infoHash, normalizedFilename);
      const requested = toNonNegativeInteger(fileIndex);
      index = requested !== undefined ? requested + 1 : 1;
      logger?.warn?.('resolvePlayUrl fallback file index', {
        type,
        id,
        requestedFileIndex: fileIndex,
        resolvedIndex: index
      });
    }

    const safeName = encodeURIComponent(normalizedFilename || 'video');
    const directUrl =
      `${torrServerBase}/stream/${safeName}` +
      `?link=${encodeURIComponent(infoHash)}&index=${index}&play`;

    logger?.info?.('resolvePlayUrl', {
      type,
      id,
      season,
      episode,
      requestedFileIndex: fileIndex,
      resolvedIndex: index
    });

    return directUrl;
  }

  return {
    getManifest,
    handleStream,
    resolvePlayUrl
  };
}

module.exports = {
  MANIFEST,
  buildPlayProxyUrl,
  buildStremioStreams,
  createAddon,
  effectiveMeasuredMbps,
  formatAudioLine,
  formatAudioCodecs,
  formatCodecSummary,
  formatStreamTitle,
  formatVideoCodec,
  parseSeriesInfo,
  readinessReadyBytesFor
};
