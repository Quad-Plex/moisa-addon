'use strict';

const { normalizeConfiguredLanguage } = require('./utils/languages');
const { normalizeVideoCodec } = require('./services/streamSelector');

const LOG_LEVELS = new Set(['debug', 'info', 'warn', 'error', 'silent']);
const SORT_KEYS = new Set(['quality', 'seeders']);
const VIDEO_CODECS = new Set([
  'av1',
  'vc1',
  'hevc',
  'h264',
  'vp8',
  'vp9',
  'mpeg2',
  'mpeg4'
]);
const QUALITY_TIER_ALIASES = new Map([
  ['2160', 5],
  ['2160p', 5],
  ['4k', 5],
  ['uhd', 5],
  ['1440', 4],
  ['1440p', 4],
  ['1080', 3],
  ['1080p', 3],
  ['720', 2],
  ['720p', 2],
  ['sd', 1],
  ['480', 1],
  ['480p', 1],
  ['unknown', 0],
  ['other', 0]
]);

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

function parsePathPrefix(env, name, defaultValue) {
  const raw = env[name];
  if (raw === undefined) return defaultValue;
  const value = String(raw).trim().replace(/^\/+|\/+$/g, '');
  if (
    /[\s\\%?#\u0000-\u001f\u007f]/.test(value) ||
    value.split('/').some((segment) => segment === '.' || segment === '..')
  ) {
    throw new ConfigError(`${name} contains invalid characters or dot segments`);
  }
  return value;
}

function parseFfprobePath(env) {
  const raw =
    env.FFPROBE_PATH === undefined ? '/usr/bin/ffprobe' : String(env.FFPROBE_PATH).trim();
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw new ConfigError('FFPROBE_PATH must be a non-empty path');
  }
  return raw;
}

function parseOptionalPath(env, name) {
  const raw = env[name];
  if (raw === undefined) return undefined;
  const value = String(raw).trim();
  if (!value) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new ConfigError(`${name} must not contain control characters`);
  }
  return value;
}

function parseProbeWindow(env, name, defaultValue) {
  const raw =
    env[name] === undefined ? defaultValue : String(env[name]).trim();
  if (!/^\d+[KMGT]?$/i.test(raw)) {
    throw new ConfigError(`${name} must be a size such as 2M or 500K`);
  }
  return raw.toUpperCase();
}

function parseLogLevel(env) {
  const raw =
    env.LOG_LEVEL === undefined ? 'info' : String(env.LOG_LEVEL).trim().toLowerCase();
  if (!LOG_LEVELS.has(raw)) {
    throw new ConfigError(`LOG_LEVEL must be one of: ${[...LOG_LEVELS].join(', ')}`);
  }
  return raw;
}

function parseBoolean(env, name, defaultValue) {
  const raw = env[name];
  if (raw === undefined) return defaultValue;
  const value = String(raw).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(value)) return true;
  if (['false', '0', 'no', 'off'].includes(value)) return false;
  throw new ConfigError(
    `${name} must be a boolean (true/false, 1/0, yes/no, on/off)`
  );
}

function parseStreamLanguages(env) {
  if (env.STREAM_LANGUAGES === undefined) return Object.freeze(['ger', 'eng']);
  const parts = String(env.STREAM_LANGUAGES)
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new ConfigError('STREAM_LANGUAGES must list at least one language');
  }
  const languages = [];
  for (const part of parts) {
    const normalized = normalizeConfiguredLanguage(part);
    if (!normalized) {
      throw new ConfigError(
        `STREAM_LANGUAGES contains unsupported language "${part}" (supported: ger, eng)`
      );
    }
    if (languages.includes(normalized)) {
      throw new ConfigError(`STREAM_LANGUAGES contains duplicate ${normalized}`);
    }
    languages.push(normalized);
  }
  return Object.freeze(languages);
}

function parseStreamSortKeys(env) {
  if (env.STREAM_SORT_KEYS === undefined) {
    return Object.freeze(['quality', 'seeders']);
  }
  const parts = String(env.STREAM_SORT_KEYS)
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new ConfigError('STREAM_SORT_KEYS must list quality and/or seeders');
  }
  const keys = [];
  for (const key of parts) {
    if (!SORT_KEYS.has(key)) {
      throw new ConfigError(
        `STREAM_SORT_KEYS contains unsupported key "${key}" (supported: quality, seeders)`
      );
    }
    if (keys.includes(key)) {
      throw new ConfigError(`STREAM_SORT_KEYS contains duplicate ${key}`);
    }
    keys.push(key);
  }
  return Object.freeze(keys);
}

function parseStreamQualitySeedFloors(env) {
  const raw = env.STREAM_QUALITY_SEED_FLOORS;
  if (raw === undefined || String(raw).trim() === '') {
    return Object.freeze({});
  }
  const floors = {};
  const parts = String(raw)
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new ConfigError(
      'STREAM_QUALITY_SEED_FLOORS must list <resolution>:<seeders> pairs'
    );
  }
  for (const part of parts) {
    const match = /^([a-z0-9]+)\s*:\s*(\d+)$/i.exec(part);
    if (!match) {
      throw new ConfigError(
        `STREAM_QUALITY_SEED_FLOORS has invalid entry "${part}" (expected <resolution>:<seeders>)`
      );
    }
    const alias = match[1].toLowerCase();
    const tier = QUALITY_TIER_ALIASES.get(alias);
    if (tier === undefined) {
      throw new ConfigError(
        `STREAM_QUALITY_SEED_FLOORS has unsupported resolution "${match[1]}"`
      );
    }
    if (Object.hasOwn(floors, tier)) {
      throw new ConfigError(
        `STREAM_QUALITY_SEED_FLOORS duplicates the same quality tier via "${match[1]}"`
      );
    }
    const value = Number(match[2]);
    if (!Number.isSafeInteger(value) || value < 0 || value > 1000000000) {
      throw new ConfigError(
        'STREAM_QUALITY_SEED_FLOORS values must be between 0 and 1000000000'
      );
    }
    floors[tier] = value;
  }
  return Object.freeze(floors);
}

function parseStreamDemoteVideoCodecs(env) {
  if (env.STREAM_DEMOTE_VIDEO_CODECS === undefined) {
    return Object.freeze([]);
  }
  const parts = String(env.STREAM_DEMOTE_VIDEO_CODECS)
    .split(',')
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  const codecs = [];
  for (const part of parts) {
    const normalized = normalizeVideoCodec(part);
    if (!normalized || !VIDEO_CODECS.has(normalized)) {
      throw new ConfigError(
        `STREAM_DEMOTE_VIDEO_CODECS contains unsupported codec "${part}" (supported: ${[...VIDEO_CODECS].join(', ')})`
      );
    }
    if (codecs.includes(normalized)) {
      throw new ConfigError(
        `STREAM_DEMOTE_VIDEO_CODECS contains duplicate ${normalized}`
      );
    }
    codecs.push(normalized);
  }
  return Object.freeze(codecs);
}

function parseStreamMaxResults(env) {
  const hasValue = (name) =>
    env[name] !== undefined && String(env[name]).trim() !== '';
  if (hasValue('STREAM_MAX_RESULTS')) {
    return parseInteger(env, 'STREAM_MAX_RESULTS', 10, { min: 1, max: 100 });
  }
  if (hasValue('MAX_STREAMS')) {
    return parseInteger(env, 'MAX_STREAMS', 10, { min: 1, max: 100 });
  }
  return 10;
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
    torrentioPathPrefix: parsePathPrefix(
      env,
      'TORRENTIO_PATH_PREFIX',
      'qualityfilter=threed,480p,scr,cam,unknown'
    ),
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

    cometEnabled: parseBoolean(env, 'COMET_ENABLED', true),
    cometBase: parseHttpUrl(env, 'COMET_BASE', 'https://comet.feels.legal'),
    cometPathPrefix: parsePathPrefix(env, 'COMET_PATH_PREFIX', ''),
    cometTimeoutMs: parseInteger(env, 'COMET_TIMEOUT_MS', 8000, {
      min: 100,
      max: 120000
    }),
    cometCacheTtlMs: parseInteger(env, 'COMET_CACHE_TTL_MS', 300000, {
      min: 0,
      max: 3600000
    }),
    cometCacheMaxEntries: parseInteger(env, 'COMET_CACHE_MAX_ENTRIES', 100, {
      min: 1,
      max: 10000
    }),
    cometCacheMaxBytes: parseInteger(env, 'COMET_CACHE_MAX_BYTES', 33554432, {
      min: 1024,
      max: 268435456
    }),

    mediafusionEnabled: parseBoolean(env, 'MEDIAFUSION_ENABLED', false),
    mediafusionBase: parseHttpUrl(
      env,
      'MEDIAFUSION_BASE',
      'https://mediafusionfortheweebs.midnightignite.me'
    ),
    mediafusionPathPrefix: parsePathPrefix(
      env,
      'MEDIAFUSION_PATH_PREFIX',
      ''
    ),
    mediafusionTimeoutMs: parseInteger(env, 'MEDIAFUSION_TIMEOUT_MS', 10000, {
      min: 100,
      max: 120000
    }),
    mediafusionCacheTtlMs: parseInteger(
      env,
      'MEDIAFUSION_CACHE_TTL_MS',
      300000,
      { min: 0, max: 3600000 }
    ),
    mediafusionCacheMaxEntries: parseInteger(
      env,
      'MEDIAFUSION_CACHE_MAX_ENTRIES',
      100,
      { min: 1, max: 10000 }
    ),
    mediafusionCacheMaxBytes: parseInteger(
      env,
      'MEDIAFUSION_CACHE_MAX_BYTES',
      33554432,
      { min: 1024, max: 268435456 }
    ),

    knabenEnabled: parseBoolean(env, 'KNABEN_ENABLED', false),
    knabenBase: parseHttpUrl(env, 'KNABEN_BASE', 'https://api.knaben.org'),
    knabenTimeoutMs: parseInteger(env, 'KNABEN_TIMEOUT_MS', 8000, {
      min: 100,
      max: 120000
    }),
    knabenCacheTtlMs: parseInteger(env, 'KNABEN_CACHE_TTL_MS', 300000, {
      min: 0,
      max: 3600000
    }),
    knabenCacheMaxEntries: parseInteger(env, 'KNABEN_CACHE_MAX_ENTRIES', 100, {
      min: 1,
      max: 10000
    }),

    torrentgalaxyEnabled: parseBoolean(env, 'TORRENTGALAXY_ENABLED', false),
    torrentgalaxyBase: parseHttpUrl(
      env,
      'TORRENTGALAXY_BASE',
      'https://torrentgalaxy.one'
    ),
    torrentgalaxyTimeoutMs: parseInteger(env, 'TORRENTGALAXY_TIMEOUT_MS', 8000, {
      min: 100,
      max: 120000
    }),
    torrentgalaxyCacheTtlMs: parseInteger(
      env,
      'TORRENTGALAXY_CACHE_TTL_MS',
      300000,
      { min: 0, max: 3600000 }
    ),
    torrentgalaxyCacheMaxEntries: parseInteger(
      env,
      'TORRENTGALAXY_CACHE_MAX_ENTRIES',
      100,
      { min: 1, max: 10000 }
    ),

    cinemetaEnabled: parseBoolean(env, 'CINEMETA_ENABLED', true),
    cinemetaBase: parseHttpUrl(
      env,
      'CINEMETA_BASE',
      'https://v3-cinemeta.strem.io'
    ),
    cinemetaTimeoutMs: parseInteger(env, 'CINEMETA_TIMEOUT_MS', 2500, {
      min: 100,
      max: 30000
    }),

    torrServerUrl: parseTorrServerUrl(env),
    torrServerInternalUrl: parseHttpUrl(
      env,
      'TORRSERVER_INTERNAL_URL',
      'http://127.0.0.1:8090'
    ),
    torrServerRequestTimeoutMs: 3000,
    torrServerPollIntervalMs: parseInteger(
      env,
      'TORRSERVER_POLL_INTERVAL_MS',
      100,
      { min: 25, max: 5000 }
    ),
    torrServerResolveTimeoutMs: 8000,
    torrServerNoPeerTimeoutMs: parseInteger(
      env,
      'TORRSERVER_NO_PEER_TIMEOUT_MS',
      0,
      { min: 0, max: 120000 }
    ),
    torrServerPlayMetadataWaitMs: parseInteger(
      env,
      'TORRSERVER_PLAY_METADATA_WAIT_MS',
      22000,
      { min: 0, max: 120000 }
    ),
    torrServerTrackerStatePath: parseOptionalPath(
      env,
      'TORRSERVER_TRACKER_STATE_PATH'
    ),
    ffprobePath: parseFfprobePath(env),
    codecProbeEnabled: parseBoolean(env, 'CODEC_PROBE_ENABLED', false),
    codecProbeWaitMs: parseInteger(env, 'CODEC_PROBE_WAIT_MS', 3000, {
      min: 0,
      max: 30000
    }),
    codecProbeTimeoutMs: parseInteger(env, 'CODEC_PROBE_TIMEOUT_MS', 30000, {
      min: 100,
      max: 30000
    }),
    codecProbeMetadataTimeoutMs: parseInteger(
      env,
      'CODEC_PROBE_METADATA_TIMEOUT_MS',
      15000,
      { min: 100, max: 30000 }
    ),
    codecProbeProbeSize: parseProbeWindow(env, 'CODEC_PROBE_PROBESIZE', '2M'),
    codecProbeAnalyzeDuration: parseProbeWindow(
      env,
      'CODEC_PROBE_ANALYZEDURATION',
      '2M'
    ),
    codecProbeConcurrency: parseInteger(env, 'CODEC_PROBE_CONCURRENCY', 4, {
      min: 1,
      max: 16
    }),

    selfBaseUrl: parseHttpUrl(env, 'SELF_BASE_URL', undefined, { optional: true }),
    streamLanguages: parseStreamLanguages(env),
    streamAllowUnknownLanguages: parseBoolean(
      env,
      'STREAM_ALLOW_UNKNOWN_LANGUAGES',
      false
    ),
    streamInferOriginalLanguage: parseBoolean(
      env,
      'STREAM_INFER_ORIGINAL_LANGUAGE',
      true
    ),
    streamLanguageFallbackOnly: parseBoolean(
      env,
      'STREAM_LANGUAGE_FALLBACK_ONLY',
      false
    ),
    streamMinSeeders: parseInteger(env, 'STREAM_MIN_SEEDERS', 0, {
      min: 0,
      max: 1000000000
    }),
    streamQualitySeedFloors: parseStreamQualitySeedFloors(env),
    streamHeavyRemuxMinSeeders: parseInteger(
      env,
      'STREAM_HEAVY_REMUX_MIN_SEEDERS',
      0,
      { min: 0, max: 1000000000 }
    ),
    streamSizeDemotionGb: parseInteger(env, 'STREAM_SIZE_DEMOTION_GB', 0, {
      min: 0,
      max: 100000
    }),
    streamMaxBitrateMbps: parseInteger(env, 'STREAM_MAX_BITRATE_MBPS', 0, {
      min: 0,
      max: 1000
    }),
    streamDemoteVideoCodecs: parseStreamDemoteVideoCodecs(env),
    streamPreferSurround: parseBoolean(env, 'STREAM_PREFER_SURROUND', false),
    streamSourceGraceMs: parseInteger(env, 'STREAM_SOURCE_GRACE_MS', 2000, {
      min: 100,
      max: 30000
    }),
    streamPrimaryWaitMs: parseInteger(env, 'STREAM_PRIMARY_WAIT_MS', 10000, {
      min: 0,
      max: 60000
    }),
    streamResultWaitMs: parseInteger(env, 'STREAM_RESULT_WAIT_MS', 10000, {
      min: 0,
      max: 30000
    }),
    streamSortKeys: parseStreamSortKeys(env),
    streamPrefetchCount: parseInteger(env, 'STREAM_PREFETCH_COUNT', 1, {
      min: 0,
      max: 10
    }),
    streamPrefetchBytes: parseInteger(env, 'STREAM_PREFETCH_BYTES', 0, {
      min: 0,
      max: 16777216
    }),
    streamPrefetchWarmupTimeoutMs: parseInteger(
      env,
      'STREAM_PREFETCH_WARMUP_TIMEOUT_MS',
      5000,
      { min: 100, max: 120000 }
    ),
    streamPrefetchMetadataTimeoutMs: parseInteger(
      env,
      'STREAM_PREFETCH_METADATA_TIMEOUT_MS',
      120000,
      { min: 0, max: 600000 }
    ),
    streamReadinessGateEnabled: parseBoolean(
      env,
      'STREAM_READINESS_GATE_ENABLED',
      false
    ),
    streamReadinessWaitMs: parseInteger(env, 'STREAM_READINESS_WAIT_MS', 20000, {
      min: 100,
      max: 60000
    }),
    streamReadinessProbeCount: parseInteger(
      env,
      'STREAM_READINESS_PROBE_COUNT',
      4,
      { min: 1, max: 8 }
    ),
    streamReadinessReadyBytes: parseInteger(
      env,
      'STREAM_READINESS_READY_BYTES',
      4194304,
      { min: 1048576, max: 16777216 }
    ),
    streamReadinessHeavySizeGb: parseInteger(
      env,
      'STREAM_READINESS_HEAVY_SIZE_GB',
      30,
      { min: 0, max: 1000 }
    ),
    streamReadinessHeavyBitrateMbps: parseInteger(
      env,
      'STREAM_READINESS_HEAVY_BITRATE_MBPS',
      35,
      { min: 0, max: 1000 }
    ),
    streamReadinessPreferredGraceMs: parseInteger(
      env,
      'STREAM_READINESS_PREFERRED_GRACE_MS',
      8000,
      { min: 0, max: 30000 }
    ),
    streamReadinessCollectMs: parseInteger(
      env,
      'STREAM_READINESS_COLLECT_MS',
      0,
      { min: 0, max: 30000 }
    ),
    streamReadinessMetadataTimeoutMs: parseInteger(
      env,
      'STREAM_READINESS_METADATA_TIMEOUT_MS',
      12000,
      { min: 1000, max: 60000 }
    ),
    streamReadinessWarmTimeoutMs: parseInteger(
      env,
      'STREAM_READINESS_WARM_TIMEOUT_MS',
      20000,
      { min: 1000, max: 120000 }
    ),
    streamReadinessReadyResults: parseInteger(
      env,
      'STREAM_READINESS_READY_RESULTS',
      1,
      { min: 1, max: 10 }
    ),
    streamReadinessMinBitrateMbps: parseInteger(
      env,
      'STREAM_READINESS_MIN_BITRATE_MBPS',
      2,
      { min: 0, max: 1000 }
    ),
    streamReadinessCodecProbeWaitMs: parseInteger(
      env,
      'STREAM_READINESS_CODEC_PROBE_WAIT_MS',
      3000,
      { min: 0, max: 15000 }
    ),
    streamReadinessReadySeconds: parseInteger(
      env,
      'STREAM_READINESS_READY_SECONDS',
      0,
      { min: 0, max: 15 }
    ),
    streamReadinessMaxProbes: parseInteger(
      env,
      'STREAM_READINESS_MAX_PROBES',
      0,
      { min: 0, max: 50 }
    ),
    streamReadinessReuseReady: parseBoolean(
      env,
      'STREAM_READINESS_REUSE_READY',
      true
    ),
    streamReadinessReuseMaxAgeMs: parseInteger(
      env,
      'STREAM_READINESS_REUSE_MAX_AGE_MS',
      10 * 60_000,
      { min: 0, max: 86_400_000 }
    ),
    streamReadinessReadyTtlMs: parseInteger(
      env,
      'STREAM_READINESS_READY_TTL_MS',
      30 * 60_000,
      { min: 60_000, max: 86_400_000 }
    ),
    streamReadinessSlowTtlMs: parseInteger(
      env,
      'STREAM_READINESS_SLOW_TTL_MS',
      5 * 60_000,
      { min: 60_000, max: 86_400_000 }
    ),
    streamReadinessHeaderProbe: parseBoolean(
      env,
      'STREAM_READINESS_HEADER_PROBE',
      false
    ),
    streamReadinessHeaderProbeWaitMs: parseInteger(
      env,
      'STREAM_READINESS_HEADER_PROBE_WAIT_MS',
      3000,
      { min: 100, max: 15000 }
    ),
    streamReadinessShareBandwidth: parseBoolean(
      env,
      'STREAM_READINESS_SHARE_BANDWIDTH',
      false
    ),
    streamProbeUnknownLanguages: parseBoolean(
      env,
      'STREAM_PROBE_UNKNOWN_LANGUAGES',
      false
    ),
    streamUnknownProbeCount: parseInteger(
      env,
      'STREAM_UNKNOWN_PROBE_COUNT',
      2,
      { min: 0, max: 5 }
    ),
    streamReadinessStatePath: parseOptionalPath(
      env,
      'STREAM_READINESS_STATE_PATH'
    ),
    streamTitleFilterEnabled: parseBoolean(
      env,
      'STREAM_TITLE_FILTER_ENABLED',
      true
    ),
    maxStreams: parseStreamMaxResults(env),
    logLevel: parseLogLevel(env)
  });
}

module.exports = {
  ConfigError,
  loadConfig
};
