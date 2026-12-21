'use strict';

const { loadConfig } = require('./config');
const { createLogger } = require('./utils/logger');
const { createTorrentioService } = require('./services/torrentio');
const { createCometService } = require('./services/comet');
const { createMediaFusionService } = require('./services/mediafusion');
const { createKnabenService } = require('./services/knaben');
const { createTorrentGalaxyService } = require('./services/torrentgalaxy');
const { createMetadataService } = require('./services/metadata');
const { createStreamSources } = require('./services/streamSources');
const { createTorrServerResolver } = require('./services/torrserver');
const { createStreamWarmup } = require('./services/streamWarmup');
const { createReadinessStore } = require('./services/readinessStore');
const { createCodecProbe } = require('./services/codecProbe');
const { createAddon } = require('./addon');
const { createMoisaHandler } = require('./http/handler');
const { createKeepAliveFetch } = require('./utils/keepaliveFetch');

function createApp({
  env = process.env,
  config: configOverrides,
  fetchImpl,
  logger: loggerOverride,
  spawnImpl,
  now = Date.now,
  sleep
} = {}) {
  const baseConfig = loadConfig(env);
  const requestFetch = fetchImpl || createKeepAliveFetch();
  const config = configOverrides
    ? Object.freeze({ ...baseConfig, ...configOverrides })
    : baseConfig;
  const logger = loggerOverride || createLogger({ level: config.logLevel });

  const torrentio = createTorrentioService({
    baseUrl: config.torrentioBase,
    pathPrefix: config.torrentioPathPrefix,
    timeoutMs: config.torrentioTimeoutMs,
    cacheTtlMs: config.torrentioCacheTtlMs,
    cacheMaxEntries: config.torrentioCacheMaxEntries,
    cacheMaxBytes: config.torrentioCacheMaxBytes,
    fetchImpl: requestFetch,
    logger,
    now
  });

  const comet = config.cometEnabled
    ? createCometService({
        baseUrl: config.cometBase,
        pathPrefix: config.cometPathPrefix,
        timeoutMs: config.cometTimeoutMs,
        cacheTtlMs: config.cometCacheTtlMs,
        cacheMaxEntries: config.cometCacheMaxEntries,
        cacheMaxBytes: config.cometCacheMaxBytes,
        fetchImpl: requestFetch,
        logger,
        now
      })
    : null;

  const mediafusion = config.mediafusionEnabled
    ? createMediaFusionService({
        baseUrl: config.mediafusionBase,
        pathPrefix: config.mediafusionPathPrefix,
        timeoutMs: config.mediafusionTimeoutMs,
        cacheTtlMs: config.mediafusionCacheTtlMs,
        cacheMaxEntries: config.mediafusionCacheMaxEntries,
        cacheMaxBytes: config.mediafusionCacheMaxBytes,
        fetchImpl: requestFetch,
        logger,
        now
      })
    : null;

  const metadata =
    config.cinemetaEnabled &&
    (config.streamTitleFilterEnabled ||
      config.streamInferOriginalLanguage ||
      comet ||
      mediafusion ||
      config.knabenEnabled ||
      config.torrentgalaxyEnabled)
      ? createMetadataService({
          baseUrl: config.cinemetaBase,
          timeoutMs: config.cinemetaTimeoutMs,
          fetchImpl: requestFetch,
          logger,
          now
        })
      : null;

  const knaben = config.knabenEnabled
    ? createKnabenService({
        baseUrl: config.knabenBase,
        timeoutMs: config.knabenTimeoutMs,
        cacheTtlMs: config.knabenCacheTtlMs,
        cacheMaxEntries: config.knabenCacheMaxEntries,
        fetchImpl: requestFetch,
        metadata,
        logger,
        now
      })
    : null;

  const torrentgalaxy = config.torrentgalaxyEnabled
    ? createTorrentGalaxyService({
        baseUrl: config.torrentgalaxyBase,
        timeoutMs: config.torrentgalaxyTimeoutMs,
        cacheTtlMs: config.torrentgalaxyCacheTtlMs,
        cacheMaxEntries: config.torrentgalaxyCacheMaxEntries,
        fetchImpl: requestFetch,
        metadata,
        logger,
        now
      })
    : null;

  const streamSources = createStreamSources({
    sources: [
      { name: 'torrentio', service: torrentio },
      ...(comet ? [{ name: 'comet', service: comet, optional: true, timeoutMs: config.cometTimeoutMs }] : []),
      ...(mediafusion
        ? [
            {
              name: 'mediafusion',
              service: mediafusion,
              optional: true,
              timeoutMs: config.mediafusionTimeoutMs
            }
          ]
        : []),
      ...(knaben
        ? [
            {
              name: 'knaben',
              service: knaben,
              timeoutMs: config.knabenTimeoutMs
            }
          ]
        : []),
      ...(torrentgalaxy
        ? [
            {
              name: 'torrentgalaxy',
              service: torrentgalaxy,
              timeoutMs: config.torrentgalaxyTimeoutMs
            }
          ]
        : [])
    ],
    metadata,
    logger,
    sourceGraceMs: config.streamSourceGraceMs,
    primaryWaitMs: config.streamPrimaryWaitMs,
    titleFilterEnabled: config.streamTitleFilterEnabled,
    allowedAudioLanguages: config.streamLanguages,
    now
  });

  const torrServer = createTorrServerResolver({
    internalUrl: config.torrServerInternalUrl,
    requestTimeoutMs: config.torrServerRequestTimeoutMs,
    pollIntervalMs: config.torrServerPollIntervalMs,
    resolveTimeoutMs: config.torrServerResolveTimeoutMs,
    noPeerTimeoutMs: config.torrServerNoPeerTimeoutMs,
    trackerStatePath: config.torrServerTrackerStatePath,
    fetchImpl: requestFetch,
    logger,
    now,
    sleep
  });

  const streamWarmup = createStreamWarmup({
    baseUrl: config.torrServerInternalUrl,
    fetchImpl: requestFetch,
    timeoutMs: config.streamPrefetchWarmupTimeoutMs
  });

  const readinessStore = createReadinessStore({
    filePath: config.streamReadinessStatePath,
    ttlMs: config.streamReadinessSlowTtlMs,
    readyTtlMs: config.streamReadinessReadyTtlMs,
    maxEntries: 300,
    logger,
    now
  });

  const codecProbe = config.codecProbeEnabled
    ? createCodecProbe({
        internalUrl: config.torrServerInternalUrl,
        ffprobePath: config.ffprobePath,
        probeSize: config.codecProbeProbeSize,
        analyzeDuration: config.codecProbeAnalyzeDuration,
        waitMs: config.codecProbeWaitMs,
        timeoutMs: config.codecProbeTimeoutMs,
        metadataTimeoutMs: config.codecProbeMetadataTimeoutMs,
        concurrency: config.codecProbeConcurrency,
        torrServer,
        spawnImpl,
        logger,
        now
      })
    : null;

  const addon = createAddon({
    config,
    torrentio: streamSources,
    torrServer,
    streamWarmup,
    readinessStore,
    codecProbe,
    metadata,
    logger,
    now
  });
  const handler = createMoisaHandler({ addon, logger });

  return {
    config,
    logger,
    torrentio,
    comet,
    mediafusion,
    knaben,
    torrentgalaxy,
    metadata,
    streamSources,
    torrServer,
    streamWarmup,
    readinessStore,
    codecProbe,
    addon,
    handler
  };
}

module.exports = {
  createApp
};
