'use strict';

const { loadConfig } = require('./config');
const { createLogger } = require('./utils/logger');
const { createTorrentioService } = require('./services/torrentio');
const { createTorrServerResolver } = require('./services/torrserver');
const { createAddon } = require('./addon');
const { createMoisaHandler } = require('./http/handler');

function createApp({
  env = process.env,
  config: configOverrides,
  fetchImpl = globalThis.fetch,
  logger: loggerOverride,
  now = Date.now,
  sleep
} = {}) {
  const baseConfig = loadConfig(env);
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
    fetchImpl,
    logger,
    now
  });

  const torrServer = createTorrServerResolver({
    internalUrl: config.torrServerInternalUrl,
    requestTimeoutMs: config.torrServerRequestTimeoutMs,
    pollIntervalMs: config.torrServerPollIntervalMs,
    resolveTimeoutMs: config.torrServerResolveTimeoutMs,
    fetchImpl,
    logger,
    now,
    sleep
  });

  const addon = createAddon({ config, torrentio, torrServer, logger });
  const handler = createMoisaHandler({ addon, logger });

  return {
    config,
    logger,
    torrentio,
    torrServer,
    addon,
    handler
  };
}

module.exports = {
  createApp
};
