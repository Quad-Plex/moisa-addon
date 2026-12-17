'use strict';

const pkg = require('../../package.json');
const {
  validFilename,
  validId,
  validInfoHash,
  validType
} = require('../utils/validation');
const {
  detectAudioLanguages,
  selectStreamCandidates
} = require('../services/streamSelector');
const { codecCacheKey } = require('../services/codecProbe');

const MAX_FILE_INDEX = 100000;
const PREFETCH_TTL_MS = 20_000;
const PREFETCH_CACHE_LIMIT = 100;
const SWARM_HEALTH_TTL_MS = 5 * 60_000;
const SWARM_HEALTH_CACHE_LIMIT = 300;
const SWARM_TIMEOUT_THRESHOLD = 2;
const PREFETCH_MAX_CONCURRENCY = 2;
const PREFETCH_QUEUE_LIMIT = 64;
const WARMUP_MAX_CONCURRENCY = 2;
const WARMUP_QUEUE_LIMIT = 32;
const FLAG_CHAR_REGEX = /[\u{1F1E6}-\u{1F1FF}]{2}/u;
const AUDIO_LANGUAGE_LABELS = Object.freeze([
  ['ger', '🇩🇪 German'],
  ['eng', '🇬🇧 English']
]);

const MANIFEST = Object.freeze({
  id: 'org.stremio.moisa.addon',
  version: pkg.version,
  name: 'Moisa',
  description:
    'Stremio addon that resolves Torrentio and Comet streams through TorrServer with filename-based file selection and caching.',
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

function formatAudioLine(candidate, codec) {
  const detected = detectAudioLanguages(candidate);
  const labels = [];
  for (const [language, label] of AUDIO_LANGUAGE_LABELS) {
    if (detected.languages.has(language)) labels.push(label);
  }
  const base =
    labels.length > 0
      ? `Audio: ${labels.join(' / ')}`
      : detected.hasSignal
        ? 'Audio: 🌐 Other'
        : 'Audio: ❓ Unknown';
  return `${base}${formatCodecSummary(codec)}`;
}

function formatStreamTitle(candidate, fallbackTitle, codec) {
  const rawTitle = String(candidate?.title || fallbackTitle || 'Moisa stream');
  const audioLine = formatAudioLine(candidate, codec);
  const lines = rawTitle.split(/\r?\n/);
  const output = [];
  let placed = false;
  for (const line of lines) {
    if (FLAG_CHAR_REGEX.test(line)) {
      if (!placed) {
        output.push(audioLine);
        placed = true;
      }
      continue;
    }
    output.push(line);
  }
  if (!placed) output.push(audioLine);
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
        : undefined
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
  codecProbe,
  logger,
  now = Date.now
}) {
  const selectedCandidatesCache = new WeakMap();
  const prefetchedAt = new Map();
  const prefetchQueue = [];
  const prefetchKeysInFlight = new Set();
  const warmupQueue = [];
  const warmupKeysInFlight = new Set();
  const processedHealthResults = new WeakSet();
  const swarmHealth = new Map();
  let activePrefetches = 0;
  let activeWarmups = 0;
  let healthVersion = 0;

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

  function pruneHealth(timestamp) {
    for (const [key, entry] of swarmHealth) {
      if (timestamp - entry.checkedAt >= SWARM_HEALTH_TTL_MS) {
        swarmHealth.delete(key);
        if (entry.healthy === false) healthVersion += 1;
      }
    }
  }

  function evaluateSwarmHealth(existing, { id, status }, timestamp) {
    const activePeers = Number(status?.active_peers) || 0;
    const totalPeers = Number(status?.total_peers) || 0;
    const connectedSeeders = Number(status?.connected_seeders) || 0;
    const peers = { activePeers, totalPeers, connectedSeeders };

    if (id !== null && id !== undefined) {
      return {
        healthy: true,
        reason: 'metadata_ok',
        timeoutCount: 0,
        ...peers
      };
    }

    if (!status) {
      if (existing && existing.reason && String(existing.reason).startsWith('metadata_timeout')) {
        return { ...existing, lastTimeoutAt: timestamp };
      }
      if (existing && (existing.healthy === true || existing.healthy === false)) {
        return { ...existing, lastTimeoutAt: timestamp };
      }
      return {
        healthy: null,
        reason: 'metadata_unavailable',
        timeoutCount: 0,
        ...peers
      };
    }

    // Metadata can be slow on a small but live swarm; connected peers are not
    // evidence of a dead torrent. Connected peers can also clear a previous
    // dead latch so a recovered swarm becomes selectable again.
    if (activePeers > 0 || connectedSeeders > 0) {
      if (existing && existing.healthy === true) {
        return {
          ...existing,
          reason: 'metadata_timeout_peers_connected',
          timeoutCount: 0,
          ...peers
        };
      }
      return {
        healthy: null,
        reason: 'metadata_timeout_peers_connected',
        timeoutCount: 0,
        ...peers
      };
    }

    const previousCount =
      existing &&
      typeof existing.reason === 'string' &&
      existing.reason.startsWith('metadata_timeout')
        ? Number(existing.timeoutCount) || 0
        : 0;
    const timeoutCount = previousCount + 1;
    if (
      (existing && existing.healthy === false) ||
      timeoutCount >= SWARM_TIMEOUT_THRESHOLD
    ) {
      return {
        healthy: false,
        reason: 'metadata_timeout_no_peers',
        timeoutCount,
        ...peers
      };
    }
    if (existing && existing.healthy === true) {
      return {
        ...existing,
        reason: 'metadata_timeout_after_healthy',
        timeoutCount,
        ...peers
      };
    }
    return {
      healthy: null,
      reason: 'metadata_timeout',
      timeoutCount,
      ...peers
    };
  }

  function setSwarmHealth(infoHash, filename, result) {
    const key = healthKey(infoHash, filename);
    const timestamp = now();
    pruneHealth(timestamp);
    const existing = swarmHealth.get(key);
    const evaluated = evaluateSwarmHealth(existing, result, timestamp);
    const record = {
      ...evaluated,
      checkedAt:
        evaluated.checkedAt === undefined ? timestamp : evaluated.checkedAt
    };

    if (swarmHealth.has(key)) swarmHealth.delete(key);
    if (swarmHealth.size >= SWARM_HEALTH_CACHE_LIMIT) {
      const oldestKey = swarmHealth.keys().next().value;
      if (oldestKey !== undefined) {
        const oldest = swarmHealth.get(oldestKey);
        if (oldest && oldest.healthy === false) healthVersion += 1;
        swarmHealth.delete(oldestKey);
      }
    }
    swarmHealth.set(key, record);

    const wasUnhealthy = Boolean(existing && existing.healthy === false);
    const isUnhealthy = record.healthy === false;
    if (wasUnhealthy !== isUnhealthy) healthVersion += 1;
    return record;
  }

  function isUnhealthySwarm(infoHash, filename) {
    const key = healthKey(infoHash, filename);
    const entry = swarmHealth.get(key);
    if (!entry) return false;
    if (now() - entry.checkedAt >= SWARM_HEALTH_TTL_MS) {
      swarmHealth.delete(key);
      if (entry.healthy === false) healthVersion += 1;
      return false;
    }
    return entry.healthy === false;
  }

  async function resolveFileWithHealth(infoHash, filename) {
    let result;
    if (typeof torrServer.resolveFileIdWithStatus === 'function') {
      result = await torrServer.resolveFileIdWithStatus(infoHash, filename);
    } else {
      const id = await torrServer.resolveFileId(infoHash, filename);
      result = { id, status: null };
    }

    const id =
      result && typeof result === 'object' && Object.hasOwn(result, 'id')
        ? result.id
        : result;
    const status =
      result && typeof result === 'object' && result.status
        ? result.status
        : null;
    // coalesced resolver callers share the same result object; apply one
    // health update per underlying lookup so one timeout cannot count twice.
    const sharedResult = result && typeof result === 'object';
    let health;
    if (sharedResult && processedHealthResults.has(result)) {
      health = swarmHealth.get(healthKey(infoHash, filename)) || {
        healthy: null,
        reason: 'metadata_pending',
        activePeers: 0,
        totalPeers: 0,
        connectedSeeders: 0
      };
    } else {
      if (sharedResult) processedHealthResults.add(result);
      health = setSwarmHealth(infoHash, filename, { id, status });
    }
    return {
      id,
      healthy: health.healthy,
      reason: health.reason,
      activePeers: health.activePeers,
      totalPeers: health.totalPeers,
      connectedSeeders: health.connectedSeeders
    };
  }

  function prefetchSelected(selectedCandidates, context, enabled) {
    if (!enabled) return;
    const requested = Number(config.streamPrefetchCount) || 0;
    const count = Math.max(0, Math.min(requested, selectedCandidates.length));
    if (count === 0) return;

    const timestamp = now();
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
      if (prefetchKeysInFlight.has(key)) continue;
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
                ? 'Swarm health check passed'
                : result.healthy === false
                  ? 'Swarm health check marked dead swarm'
                  : 'Swarm health check inconclusive';
            logger?.debug?.(message, {
              type: context.type,
              id: context.id,
              reason: result.reason,
              activePeers: result.activePeers,
              totalPeers: result.totalPeers,
              connectedSeeders: result.connectedSeeders
            });

            const warmBytes = Number(config.streamPrefetchBytes) || 0;
            if (
              index === 0 &&
              Number.isSafeInteger(result.id) &&
              result.id > 0 &&
              warmBytes > 0 &&
              streamWarmup &&
              typeof streamWarmup.warm === 'function'
            ) {
              const warmQueued = enqueueWarmup(key, timestamp, async () => {
                let warmed = false;
                try {
                  warmed = await streamWarmup.warm({
                    infoHash,
                    filename,
                    index: result.id,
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

  async function handleStream({ type, id, extra }) {
    try {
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

      const candidates = await torrentio.getStreams({ type, id });
      if (!candidates.length) {
        logger?.warn?.('No streams returned from stream sources', { type, id });
        return { streams: [] };
      }

      pruneHealth(now());
      let cachedSelection = selectedCandidatesCache.get(candidates);
      let selectedCandidates;
      if (cachedSelection && cachedSelection.version === healthVersion) {
        selectedCandidates = cachedSelection.selectedCandidates;
      } else {
        selectedCandidates = selectStreamCandidates(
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
            isUnhealthy: (candidate, infoHash, filename) =>
              isUnhealthySwarm(infoHash, filename),
            sortKeys: config.streamSortKeys,
            maxResults: config.maxStreams,
            context: { type, id }
          },
          logger
        );
        cachedSelection = { version: healthVersion, selectedCandidates };
        selectedCandidatesCache.set(candidates, cachedSelection);
      }
      if (!selectedCandidates.length) {
        return { streams: [] };
      }

      const prefetchEnabled = !extra || extra.prefetch !== false;
      let codecs;
      if (
        codecProbe &&
        typeof codecProbe.probeCandidates === 'function' &&
        prefetchEnabled
      ) {
        const probeCandidates = selectedCandidates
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
        try {
          codecs = new Map();
          if (probeCandidates.length > 0) {
            // Give the top stream the whole foreground wait budget without
            // competing against the rest; its codec is the one used to decide
            // whether the TV can decode the stream. The remaining probes are
            // queued in the background and fill the cache for the next listing.
            const top = await codecProbe.probeCandidates(
              [probeCandidates[0]],
              { waitMs: config.codecProbeWaitMs }
            );
            if (top instanceof Map) {
              for (const [key, value] of top) codecs.set(key, value);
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
        } catch (err) {
          logger?.warn?.('Codec probing failed', {
            type,
            id,
            message: err?.message || String(err)
          });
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
        logger
      });

      if (!streams.length) {
        logger?.warn?.('No valid candidates after building proxy URLs', {
          type,
          id
        });
        return { streams };
      }

      prefetchSelected(
        selectedCandidates,
        { type, id },
        !extra || extra.prefetch !== false
      );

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
    try {
      const resolved = await resolveFileWithHealth(infoHash, filename);
      index = resolved.id;
    } catch (err) {
      logger?.warn?.('TorrServer file id lookup failed', {
        type,
        id,
        message: err?.message || String(err)
      });
    }

    if (!Number.isSafeInteger(index) || index <= 0) {
      const requested = toNonNegativeInteger(fileIndex);
      index = requested !== undefined ? requested + 1 : 1;
      logger?.warn?.('resolvePlayUrl fallback file index', {
        type,
        id,
        requestedFileIndex: fileIndex,
        resolvedIndex: index
      });
    }

    const safeName = encodeURIComponent(filename || 'video');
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
  formatAudioLine,
  formatAudioCodecs,
  formatCodecSummary,
  formatStreamTitle,
  formatVideoCodec,
  parseSeriesInfo
};
