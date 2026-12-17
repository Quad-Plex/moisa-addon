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
    'Stremio addon that resolves Torrentio streams through TorrServer with filename-based file selection and caching.',
  resources: ['stream'],
  types: ['movie', 'series'],
  idPrefixes: ['tt'],
  catalogs: []
});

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

function formatAudioLine(candidate) {
  const detected = detectAudioLanguages(candidate);
  const labels = [];
  for (const [language, label] of AUDIO_LANGUAGE_LABELS) {
    if (detected.languages.has(language)) labels.push(label);
  }
  if (labels.length > 0) return `Audio: ${labels.join(' / ')}`;
  return detected.hasSignal ? 'Audio: 🌐 Other' : 'Audio: ❓ Unknown';
}

function formatStreamTitle(candidate, fallbackTitle) {
  const rawTitle = String(candidate?.title || fallbackTitle || 'Moisa stream');
  const audioLine = formatAudioLine(candidate);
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
    const filename =
      rawFilename && validFilename(rawFilename) ? rawFilename : '';

    const title = formatStreamTitle(
      candidate,
      candidate.title || filename || candidate.name || 'Moisa stream'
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
    const rawFilename =
      candidate &&
      candidate.behaviorHints &&
      typeof candidate.behaviorHints.filename === 'string'
        ? candidate.behaviorHints.filename
        : '';
    return rawFilename && validFilename(rawFilename) ? rawFilename : '';
  }

  function healthKey(infoHash, filename) {
    const normalizedFilename =
      filename && validFilename(filename) ? filename : '';
    return `${infoHash}:${normalizedFilename}`;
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
        logger?.warn?.('No streams returned from Torrentio', { type, id });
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

      const { season, episode } = parseSeriesInfo(type, id, extra);
      const streams = buildStremioStreams({
        candidates: selectedCandidates,
        type,
        id,
        selfBase,
        season,
        episode,
        maxStreams: config.maxStreams,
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

    if (index === null) {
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
  parseSeriesInfo
};
