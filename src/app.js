'use strict';

const { loadConfig } = require('./config');
const { createLogger } = require('./utils/logger');
const { createTorrentioService } = require('./services/torrentio');
const { createTorrServerResolver } = require('./services/torrserver');
const { createStreamWarmup } = require('./services/streamWarmup');
const { createAddon } = require('./addon');
const { createMoisaHandler } = require('./http/handler');
const { createKeepAliveFetch } = require('./utils/keepaliveFetch');

function createApp({
  env = process.env,
  config: configOverrides,
  fetchImpl,
  logger: loggerOverride,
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

  const torrServer = createTorrServerResolver({
    internalUrl: config.torrServerInternalUrl,
    requestTimeoutMs: config.torrServerRequestTimeoutMs,
    pollIntervalMs: config.torrServerPollIntervalMs,
    resolveTimeoutMs: config.torrServerResolveTimeoutMs,
    fetchImpl: requestFetch,
    logger,
    now,
    sleep
  });

  const streamWarmup = createStreamWarmup({
    baseUrl: config.torrServerInternalUrl,
    fetchImpl: requestFetch
  });

  const addon = createAddon({
    config,
    torrentio,
    torrServer,
    streamWarmup,
    logger,
    now
  });
  const handler = createMoisaHandler({ addon, logger });

  return {
    config,
    logger,
    torrentio,
    torrServer,
    streamWarmup,
    addon,
    handler
  };
}

module.exports = {
  createApp
};
