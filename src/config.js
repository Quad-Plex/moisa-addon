'use strict';

const LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error', 'silent']);

class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function parseInteger(env, name, defaultValue, { min, max }) {
  const raw = env[name];
  if (raw === undefined) return defaultValue;
  if (!/^\d+$/.test(String(raw).trim())) {
    throw new ConfigError(`${name} must be an integer`);
  }
  const value = Number(String(raw).trim());
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConfigError(`${name} must be between ${min} and ${max}`);
  }
  return value;
}

function normalizeHttpUrl(value, name) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${name} must be a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`${name} must use http or https`);
  }
  if (url.username || url.password) {
    throw new ConfigError(`${name} must not contain credentials`);
  }
  if (url.search || url.hash) {
    throw new ConfigError(`${name} must not contain a query string or fragment`);
  }
  return url.href.replace(/\/+$/, '');
}

function parseHttpUrl(env, name, defaultValue, { optional = false } = {}) {
  const raw = env[name];
  if (raw === undefined) {
    return defaultValue ? normalizeHttpUrl(defaultValue, name) : undefined;
  }
  const value = String(raw).trim();
  if (!value) {
    if (optional) return undefined;
    throw new ConfigError(`${name} must not be empty`);
  }
  return normalizeHttpUrl(value, name);
}

function parseTorrServerUrl(env) {
  const raw = env.TORRSERVER_URL;
  if (raw === undefined) return 'http://127.0.0.1:8090';
  const value = String(raw).trim();
  if (!value) throw new ConfigError('TORRSERVER_URL must not be empty');

  if (value.startsWith('/')) {
    if (
      value.startsWith('//') ||
      /[\s\\?#\u0000-\u001f\u007f]/.test(value) ||
      value
        .split('/')
        .some((segment) => segment === '.' || segment === '..')
    ) {
      throw new ConfigError(
        'TORRSERVER_URL relative paths must be root-relative without queries or dot segments'
      );
    }
    return value.replace(/\/+$/, '') || '/';
  }

  return normalizeHttpUrl(value, 'TORRSERVER_URL');
}

function parsePathPrefix(env) {
  const raw = env.TORRENTIO_PATH_PREFIX;
  if (raw === undefined) {
    return 'qualityfilter=threed,480p,scr,cam,unknown';
  }
  const value = String(raw).trim().replace(/^\/+|\/+$/g, '');
  if (/[\u0000-\u001f\u007f?#]/.test(value)) {
    throw new ConfigError('TORRENTIO_PATH_PREFIX contains invalid characters');
  }
  return value;
}

function parseLogLevel(env) {
  const raw =
    env.LOG_LEVEL === undefined ? 'info' : String(env.LOG_LEVEL).trim().toLowerCase();
  if (!LOG_LEVELS.has(raw)) {
    throw new ConfigError(`LOG_LEVEL must be one of: ${[...LOG_LEVELS].join(', ')}`);
  }
  return raw;
}

function loadConfig(env = process.env) {
  const host = env.HOST === undefined ? '0.0.0.0' : String(env.HOST).trim();
  if (!host || /\s/.test(host)) {
    throw new ConfigError('HOST must be a non-empty address without whitespace');
  }

  return Object.freeze({
    host,
    port: parseInteger(env, 'PORT', 8080, { min: 1, max: 65535 }),

    torrentioBase: parseHttpUrl(env, 'TORRENTIO_BASE', 'https://torrentio.strem.fun'),
    torrentioPathPrefix: parsePathPrefix(env),
    torrentioTimeoutMs: parseInteger(env, 'TORRENTIO_TIMEOUT_MS', 25000, {
      min: 100,
      max: 120000
    }),
    torrentioCacheTtlMs: parseInteger(env, 'TORRENTIO_CACHE_TTL_MS', 300000, {
      min: 0,
      max: 3600000
    }),
    torrentioCacheMaxEntries: parseInteger(env, 'TORRENTIO_CACHE_MAX_ENTRIES', 200, {
      min: 1,
      max: 10000
    }),
    torrentioCacheMaxBytes: parseInteger(env, 'TORRENTIO_CACHE_MAX_BYTES', 33554432, {
      min: 1024,
      max: 268435456
    }),

    torrServerUrl: parseTorrServerUrl(env),
    torrServerInternalUrl: parseHttpUrl(
      env,
      'TORRSERVER_INTERNAL_URL',
      'http://127.0.0.1:8090'
    ),
    torrServerRequestTimeoutMs: 3000,
    torrServerPollIntervalMs: 350,
    torrServerResolveTimeoutMs: 8000,

    selfBaseUrl: parseHttpUrl(env, 'SELF_BASE_URL', undefined, { optional: true }),
    maxStreams: parseInteger(env, 'MAX_STREAMS', 25, { min: 1, max: 100 }),
    logLevel: parseLogLevel(env)
  });
}

module.exports = {
  ConfigError,
  loadConfig
};
