'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ConfigError, loadConfig } = require('../src/config');

test('loadConfig returns validated defaults', () => {
  const config = loadConfig({});

  assert.deepEqual(config, {
    host: '0.0.0.0',
    port: 8080,
    torrentioBase: 'https://torrentio.strem.fun',
    torrentioPathPrefix: 'qualityfilter=threed,480p,scr,cam,unknown',
    torrentioTimeoutMs: 25000,
    torrentioCacheTtlMs: 300000,
    torrentioCacheMaxEntries: 200,
    torrentioCacheMaxBytes: 33554432,
    cometEnabled: true,
    cometBase: 'https://comet.feels.legal',
    cometPathPrefix: '',
    cometTimeoutMs: 8000,
    cometCacheTtlMs: 300000,
    cometCacheMaxEntries: 100,
    cometCacheMaxBytes: 33554432,
    mediafusionEnabled: false,
    mediafusionBase: 'https://mediafusionfortheweebs.midnightignite.me',
    mediafusionPathPrefix: '',
    mediafusionTimeoutMs: 10000,
    mediafusionCacheTtlMs: 300000,
    mediafusionCacheMaxEntries: 100,
    mediafusionCacheMaxBytes: 33554432,
    knabenEnabled: false,
    knabenBase: 'https://api.knaben.org',
    knabenTimeoutMs: 8000,
    knabenCacheTtlMs: 300000,
    knabenCacheMaxEntries: 100,
    torrentgalaxyEnabled: false,
    torrentgalaxyBase: 'https://torrentgalaxy.one',
    torrentgalaxyTimeoutMs: 8000,
    torrentgalaxyCacheTtlMs: 300000,
    torrentgalaxyCacheMaxEntries: 100,
    cinemetaEnabled: true,
    cinemetaBase: 'https://v3-cinemeta.strem.io',
    cinemetaTimeoutMs: 2500,
    torrServerUrl: 'http://127.0.0.1:8090',
    torrServerInternalUrl: 'http://127.0.0.1:8090',
    torrServerRequestTimeoutMs: 3000,
    torrServerPollIntervalMs: 100,
    torrServerResolveTimeoutMs: 8000,
    torrServerNoPeerTimeoutMs: 0,
    torrServerPlayMetadataWaitMs: 22000,
    torrServerTrackerStatePath: undefined,
    ffprobePath: '/usr/bin/ffprobe',
    codecProbeEnabled: false,
    codecProbeWaitMs: 3000,
    codecProbeTimeoutMs: 30000,
    codecProbeMetadataTimeoutMs: 15000,
    codecProbeProbeSize: '2M',
    codecProbeAnalyzeDuration: '2M',
    codecProbeConcurrency: 4,
    selfBaseUrl: undefined,
    streamLanguages: ['ger', 'eng'],
    streamAllowUnknownLanguages: false,
    streamInferOriginalLanguage: true,
    streamLanguageFallbackOnly: false,
    streamMinSeeders: 0,
    streamQualitySeedFloors: {},
    streamHeavyRemuxMinSeeders: 0,
    streamSizeDemotionGb: 0,
    streamMaxBitrateMbps: 0,
    streamDemoteVideoCodecs: [],
    streamPreferSurround: false,
    streamSourceGraceMs: 2000,
    streamPrimaryWaitMs: 10000,
    streamResultWaitMs: 10000,
    streamSortKeys: ['quality', 'seeders'],
    streamPrefetchCount: 1,
    streamPrefetchBytes: 0,
    streamPrefetchWarmupTimeoutMs: 5000,
    streamPrefetchMetadataTimeoutMs: 120000,
    streamReadinessGateEnabled: false,
    streamReadinessWaitMs: 20000,
    streamReadinessProbeCount: 4,
    streamReadinessReadyBytes: 4194304,
    streamReadinessHeavySizeGb: 30,
    streamReadinessHeavyBitrateMbps: 35,
    streamReadinessPreferredGraceMs: 8000,
    streamReadinessCollectMs: 0,
    streamReadinessMetadataTimeoutMs: 12000,
    streamReadinessWarmTimeoutMs: 20000,
    streamReadinessReadyResults: 1,
    streamReadinessMinBitrateMbps: 2,
    streamReadinessCodecProbeWaitMs: 3000,
    streamReadinessReadySeconds: 0,
    streamReadinessMaxProbes: 0,
    streamReadinessReuseReady: true,
    streamReadinessReuseMaxAgeMs: 600000,
    streamReadinessReadyTtlMs: 1800000,
    streamReadinessSlowTtlMs: 300000,
    streamReadinessHeaderProbe: false,
    streamReadinessHeaderProbeWaitMs: 3000,
    streamReadinessShareBandwidth: false,
    streamProbeUnknownLanguages: false,
    streamUnknownProbeCount: 2,
    streamReadinessStatePath: undefined,
    streamTitleFilterEnabled: true,
    maxStreams: 10,
    logLevel: 'info'
  });
  assert.equal(Object.isFrozen(config), true);
  assert.equal(Object.isFrozen(config.streamLanguages), true);
  assert.equal(Object.isFrozen(config.streamQualitySeedFloors), true);
  assert.equal(Object.isFrozen(config.streamSortKeys), true);
});

test('loadConfig parses and normalizes environment overrides', () => {
  const config = loadConfig({
    HOST: '192.168.2.206',
    PORT: '8093',
    TORRENTIO_BASE: 'https://torrentio.example/base/',
    TORRENTIO_PATH_PREFIX: '/filter=1080p,720p/',
    TORRENTIO_TIMEOUT_MS: '12000',
    TORRENTIO_CACHE_TTL_MS: '0',
    TORRENTIO_CACHE_MAX_ENTRIES: '50',
    TORRENTIO_CACHE_MAX_BYTES: '1048576',
    COMET_ENABLED: 'true',
    COMET_BASE: 'https://comet.example/base/',
    COMET_PATH_PREFIX: '/filter=1080p/',
    COMET_TIMEOUT_MS: '6000',
    COMET_CACHE_TTL_MS: '120000',
    COMET_CACHE_MAX_ENTRIES: '25',
    COMET_CACHE_MAX_BYTES: '2097152',
    KNABEN_ENABLED: 'true',
    KNABEN_BASE: 'https://knaben.example/',
    KNABEN_TIMEOUT_MS: '7000',
    KNABEN_CACHE_TTL_MS: '120000',
    KNABEN_CACHE_MAX_ENTRIES: '50',
    TORRENTGALAXY_ENABLED: 'true',
    TORRENTGALAXY_BASE: 'https://tgx.example/',
    TORRENTGALAXY_TIMEOUT_MS: '6500',
    TORRENTGALAXY_CACHE_TTL_MS: '180000',
    TORRENTGALAXY_CACHE_MAX_ENTRIES: '40',
    CINEMETA_ENABLED: 'true',
    CINEMETA_BASE: 'https://meta.example/',
    CINEMETA_TIMEOUT_MS: '2000',
    TORRSERVER_URL: 'http://192.168.2.206:8093/ts/',
    TORRSERVER_INTERNAL_URL: 'http://127.0.0.1:8090/',
    TORRSERVER_POLL_INTERVAL_MS: '250',
    TORRSERVER_PLAY_METADATA_WAIT_MS: '15000',
    TORRSERVER_TRACKER_STATE_PATH: '/var/lib/torrent-vpn/moisa-trackers.json',
    FFPROBE_PATH: '/opt/custom/ffprobe',
    CODEC_PROBE_ENABLED: 'true',
    CODEC_PROBE_WAIT_MS: '2500',
    CODEC_PROBE_TIMEOUT_MS: '4000',
    CODEC_PROBE_METADATA_TIMEOUT_MS: '1500',
    CODEC_PROBE_CONCURRENCY: '2',
    SELF_BASE_URL: 'https://addon.example/moisa/',
    STREAM_LANGUAGES: 'ger, eng',
    STREAM_ALLOW_UNKNOWN_LANGUAGES: 'false',
    STREAM_INFER_ORIGINAL_LANGUAGE: 'false',
    STREAM_LANGUAGE_FALLBACK_ONLY: 'true',
    STREAM_MIN_SEEDERS: '3',
    STREAM_QUALITY_SEED_FLOORS: '2160:5, 1440:3, 1080:2, 720:1, sd:1, unknown:0',
    STREAM_HEAVY_REMUX_MIN_SEEDERS: '15',
    STREAM_SIZE_DEMOTION_GB: '20',
    STREAM_MAX_BITRATE_MBPS: '30',
    STREAM_DEMOTE_VIDEO_CODECS: 'AV1, vc-1',
    STREAM_SOURCE_GRACE_MS: '1500',
    STREAM_RESULT_WAIT_MS: '12000',
    STREAM_SORT_KEYS: ' seeders , quality ',
    STREAM_PREFETCH_COUNT: '3',
    STREAM_PREFETCH_BYTES: '262144',
    STREAM_PREFETCH_WARMUP_TIMEOUT_MS: '30000',
    STREAM_PREFETCH_METADATA_TIMEOUT_MS: '90000',
    STREAM_READINESS_GATE_ENABLED: 'true',
    STREAM_READINESS_WAIT_MS: '12000',
    STREAM_READINESS_PROBE_COUNT: '3',
    STREAM_READINESS_READY_BYTES: '8388608',
    STREAM_READINESS_HEAVY_SIZE_GB: '40',
    STREAM_READINESS_HEAVY_BITRATE_MBPS: '50',
    STREAM_READINESS_PREFERRED_GRACE_MS: '5000',
    STREAM_READINESS_READY_RESULTS: '3',
    STREAM_READINESS_MIN_BITRATE_MBPS: '3',
    STREAM_READINESS_CODEC_PROBE_WAIT_MS: '2500',
    STREAM_READINESS_STATE_PATH: '/var/lib/torrent-vpn/readiness.json',
    STREAM_TITLE_FILTER_ENABLED: 'false',
    STREAM_MAX_RESULTS: '10',
    LOG_LEVEL: ' DEBUG '
  });

  assert.equal(config.host, '192.168.2.206');
  assert.equal(config.port, 8093);
  assert.equal(config.torrentioBase, 'https://torrentio.example/base');
  assert.equal(config.torrentioPathPrefix, 'filter=1080p,720p');
  assert.equal(config.torrentioTimeoutMs, 12000);
  assert.equal(config.torrentioCacheTtlMs, 0);
  assert.equal(config.torrentioCacheMaxEntries, 50);
  assert.equal(config.torrentioCacheMaxBytes, 1048576);
  assert.equal(config.cometEnabled, true);
  assert.equal(config.cometBase, 'https://comet.example/base');
  assert.equal(config.cometPathPrefix, 'filter=1080p');
  assert.equal(config.cometTimeoutMs, 6000);
  assert.equal(config.cometCacheTtlMs, 120000);
  assert.equal(config.cometCacheMaxEntries, 25);
  assert.equal(config.cometCacheMaxBytes, 2097152);
  assert.equal(config.knabenEnabled, true);
  assert.equal(config.knabenBase, 'https://knaben.example');
  assert.equal(config.knabenTimeoutMs, 7000);
  assert.equal(config.knabenCacheTtlMs, 120000);
  assert.equal(config.knabenCacheMaxEntries, 50);
  assert.equal(config.torrentgalaxyEnabled, true);
  assert.equal(config.torrentgalaxyBase, 'https://tgx.example');
  assert.equal(config.torrentgalaxyTimeoutMs, 6500);
  assert.equal(config.torrentgalaxyCacheTtlMs, 180000);
  assert.equal(config.torrentgalaxyCacheMaxEntries, 40);
  assert.equal(config.cinemetaEnabled, true);
  assert.equal(config.cinemetaBase, 'https://meta.example');
  assert.equal(config.cinemetaTimeoutMs, 2000);
  assert.equal(config.torrServerUrl, 'http://192.168.2.206:8093/ts');
  assert.equal(config.torrServerInternalUrl, 'http://127.0.0.1:8090');
  assert.equal(config.ffprobePath, '/opt/custom/ffprobe');
  assert.equal(config.codecProbeEnabled, true);
  assert.equal(config.codecProbeWaitMs, 2500);
  assert.equal(config.codecProbeTimeoutMs, 4000);
  assert.equal(config.codecProbeMetadataTimeoutMs, 1500);
  assert.equal(config.codecProbeConcurrency, 2);
  assert.equal(config.selfBaseUrl, 'https://addon.example/moisa');
  assert.deepEqual(config.streamLanguages, ['ger', 'eng']);
  assert.equal(config.streamAllowUnknownLanguages, false);
  assert.equal(config.streamInferOriginalLanguage, false);
  assert.equal(config.streamLanguageFallbackOnly, true);
  assert.equal(config.streamMinSeeders, 3);
  assert.deepEqual(config.streamQualitySeedFloors, {
    0: 0,
    1: 1,
    2: 1,
    3: 2,
    4: 3,
    5: 5
  });
  assert.equal(config.streamHeavyRemuxMinSeeders, 15);
  assert.equal(config.streamSizeDemotionGb, 20);
  assert.equal(config.streamMaxBitrateMbps, 30);
  assert.deepEqual(config.streamDemoteVideoCodecs, ['av1', 'vc1']);
  assert.equal(config.streamSourceGraceMs, 1500);
  assert.equal(config.streamResultWaitMs, 12000);
  assert.deepEqual(config.streamSortKeys, ['seeders', 'quality']);
  assert.equal(config.torrServerPollIntervalMs, 250);
  assert.equal(config.torrServerPlayMetadataWaitMs, 15000);
  assert.equal(
    config.torrServerTrackerStatePath,
    '/var/lib/torrent-vpn/moisa-trackers.json'
  );
  assert.equal(config.streamPrefetchCount, 3);
  assert.equal(config.streamPrefetchBytes, 262144);
  assert.equal(config.streamPrefetchWarmupTimeoutMs, 30000);
  assert.equal(config.streamPrefetchMetadataTimeoutMs, 90000);
  assert.equal(config.streamReadinessGateEnabled, true);
  assert.equal(config.streamReadinessWaitMs, 12000);
  assert.equal(config.streamReadinessProbeCount, 3);
  assert.equal(config.streamReadinessReadyBytes, 8388608);
  assert.equal(config.streamReadinessHeavySizeGb, 40);
  assert.equal(config.streamReadinessHeavyBitrateMbps, 50);
  assert.equal(config.streamReadinessPreferredGraceMs, 5000);
  assert.equal(config.streamReadinessReadyResults, 3);
  assert.equal(config.streamReadinessMinBitrateMbps, 3);
  assert.equal(config.streamReadinessCodecProbeWaitMs, 2500);
  assert.equal(
    config.streamReadinessStatePath,
    '/var/lib/torrent-vpn/readiness.json'
  );
  assert.equal(config.streamTitleFilterEnabled, false);
  assert.equal(config.maxStreams, 10);
  assert.equal(config.logLevel, 'debug');
});

test('loadConfig normalizes language aliases and supports legacy MAX_STREAMS alias', () => {
  const config = loadConfig({
    STREAM_LANGUAGES: 'english,de',
    STREAM_ALLOW_UNKNOWN_LANGUAGES: 'yes',
    STREAM_INFER_ORIGINAL_LANGUAGE: '1',
    STREAM_SORT_KEYS: 'seeders,quality',
    MAX_STREAMS: '7'
  });
  assert.deepEqual(config.streamLanguages, ['eng', 'ger']);
  assert.equal(config.streamAllowUnknownLanguages, true);
  assert.equal(config.streamInferOriginalLanguage, true);
  assert.deepEqual(config.streamSortKeys, ['seeders', 'quality']);
  assert.equal(config.maxStreams, 7);

  const preferred = loadConfig({ STREAM_MAX_RESULTS: '4', MAX_STREAMS: '7' });
  assert.equal(preferred.maxStreams, 4);
  assert.equal(
    loadConfig({ STREAM_MAX_RESULTS: '', MAX_STREAMS: '7' }).maxStreams,
    7
  );
  assert.equal(
    loadConfig({ STREAM_MAX_RESULTS: '', MAX_STREAMS: '' }).maxStreams,
    10
  );

  assert.equal(loadConfig({ STREAM_ALLOW_UNKNOWN_LANGUAGES: '0' }).streamAllowUnknownLanguages, false);
  assert.equal(loadConfig({ STREAM_ALLOW_UNKNOWN_LANGUAGES: 'on' }).streamAllowUnknownLanguages, true);
  assert.equal(loadConfig({ STREAM_LANGUAGE_FALLBACK_ONLY: '1' }).streamLanguageFallbackOnly, true);
  assert.equal(loadConfig({}).streamLanguageFallbackOnly, false);
});

test('loadConfig accepts root-relative TORRSERVER_URL paths', () => {
  assert.equal(loadConfig({ TORRSERVER_URL: '/ts/' }).torrServerUrl, '/ts');
  assert.equal(loadConfig({ TORRSERVER_URL: '/' }).torrServerUrl, '/');
  assert.equal(loadConfig({ TORRSERVER_URL: ' /sub/ts ' }).torrServerUrl, '/sub/ts');
});

test('loadConfig allows clearing the Torrentio path prefix and optional self base URL', () => {
  const config = loadConfig({
    TORRENTIO_PATH_PREFIX: '',
    SELF_BASE_URL: ''
  });
  assert.equal(config.torrentioPathPrefix, '');
  assert.equal(config.selfBaseUrl, undefined);
  assert.deepEqual(loadConfig({ STREAM_QUALITY_SEED_FLOORS: '' }).streamQualitySeedFloors, {});
  assert.deepEqual(
    loadConfig({ STREAM_QUALITY_SEED_FLOORS: '4k:5,1080p:2' }).streamQualitySeedFloors,
    { 3: 2, 5: 5 }
  );
});

test('loadConfig rejects invalid values with ConfigError', () => {
  const cases = [
    [{ PORT: '0' }, /PORT must be between/],
    [{ PORT: '65536' }, /PORT must be between/],
    [{ PORT: 'abc' }, /PORT must be an integer/],
    [{ HOST: 'bad host' }, /HOST must be/],
    [{ TORRENTIO_BASE: 'ftp://example.com' }, /must use http or https/],
    [{ TORRENTIO_BASE: 'http://user:pass@example.com' }, /must not contain credentials/],
    [{ TORRENTIO_BASE: 'https://example.com/?x=1' }, /must not contain a query/],
    [{ TORRENTIO_BASE: '' }, /must not be empty/],
    [{ TORRSERVER_URL: 'not a url' }, /must be a valid URL/],
    [{ TORRSERVER_URL: '//evil.example/ts' }, /root-relative/],
    [{ TORRSERVER_URL: '/ts?x=1' }, /root-relative/],
    [{ TORRSERVER_URL: '/../ts' }, /root-relative/],
    [{ TORRENTIO_PATH_PREFIX: 'filter?x=1' }, /invalid characters/],
    [{ COMET_BASE: 'ftp://example.com' }, /must use http or https/],
    [{ COMET_BASE: '' }, /must not be empty/],
    [{ COMET_PATH_PREFIX: 'filter?x=1' }, /COMET_PATH_PREFIX contains invalid characters/],
    [{ COMET_PATH_PREFIX: '../foo' }, /COMET_PATH_PREFIX contains invalid characters or dot segments/],
    [{ COMET_PATH_PREFIX: 'a b' }, /COMET_PATH_PREFIX contains invalid characters or dot segments/],
    [{ TORRENTIO_PATH_PREFIX: 'foo%20bar' }, /TORRENTIO_PATH_PREFIX contains invalid characters or dot segments/],
    [{ TORRENTIO_PATH_PREFIX: 'foo\\bar' }, /TORRENTIO_PATH_PREFIX contains invalid characters or dot segments/],
    [{ TORRENTIO_PATH_PREFIX: 'a/../b' }, /TORRENTIO_PATH_PREFIX contains invalid characters or dot segments/],
    [{ COMET_TIMEOUT_MS: '10' }, /COMET_TIMEOUT_MS must be between/],
    [{ COMET_CACHE_TTL_MS: '-1' }, /COMET_CACHE_TTL_MS/],
    [{ COMET_CACHE_MAX_ENTRIES: '0' }, /COMET_CACHE_MAX_ENTRIES must be between/],
    [{ COMET_CACHE_MAX_BYTES: '100' }, /COMET_CACHE_MAX_BYTES must be between/],
    [{ COMET_ENABLED: 'maybe' }, /COMET_ENABLED must be a boolean/],
    [{ KNABEN_BASE: 'ftp://example.com' }, /must use http or https/],
    [{ KNABEN_BASE: '' }, /must not be empty/],
    [{ KNABEN_TIMEOUT_MS: '10' }, /KNABEN_TIMEOUT_MS must be between/],
    [{ KNABEN_CACHE_TTL_MS: '-1' }, /KNABEN_CACHE_TTL_MS/],
    [{ KNABEN_CACHE_MAX_ENTRIES: '0' }, /KNABEN_CACHE_MAX_ENTRIES must be between/],
    [{ KNABEN_ENABLED: 'maybe' }, /KNABEN_ENABLED must be a boolean/],
    [{ TORRENTGALAXY_BASE: 'ftp://example.com' }, /must use http or https/],
    [{ TORRENTGALAXY_BASE: '' }, /must not be empty/],
    [{ TORRENTGALAXY_TIMEOUT_MS: '10' }, /TORRENTGALAXY_TIMEOUT_MS must be between/],
    [{ TORRENTGALAXY_CACHE_TTL_MS: '-1' }, /TORRENTGALAXY_CACHE_TTL_MS/],
    [{ TORRENTGALAXY_CACHE_MAX_ENTRIES: '0' }, /TORRENTGALAXY_CACHE_MAX_ENTRIES must be between/],
    [{ TORRENTGALAXY_ENABLED: 'maybe' }, /TORRENTGALAXY_ENABLED must be a boolean/],
    [{ CINEMETA_BASE: 'ftp://example.com' }, /must use http or https/],
    [{ CINEMETA_TIMEOUT_MS: '50' }, /CINEMETA_TIMEOUT_MS must be between/],
    [{ CINEMETA_ENABLED: 'maybe' }, /CINEMETA_ENABLED must be a boolean/],
    [{ STREAM_SIZE_DEMOTION_GB: '-1' }, /STREAM_SIZE_DEMOTION_GB/],
    [{ STREAM_SIZE_DEMOTION_GB: 'abc' }, /STREAM_SIZE_DEMOTION_GB must be an integer/],
    [{ STREAM_SOURCE_GRACE_MS: '10' }, /STREAM_SOURCE_GRACE_MS must be between/],
    [{ STREAM_SOURCE_GRACE_MS: '30001' }, /STREAM_SOURCE_GRACE_MS must be between/],
    [{ STREAM_SOURCE_GRACE_MS: 'abc' }, /STREAM_SOURCE_GRACE_MS must be an integer/],
    [{ STREAM_RESULT_WAIT_MS: '-1' }, /STREAM_RESULT_WAIT_MS must be an integer/],
    [{ STREAM_RESULT_WAIT_MS: '30001' }, /STREAM_RESULT_WAIT_MS must be between/],
    [{ STREAM_RESULT_WAIT_MS: 'abc' }, /STREAM_RESULT_WAIT_MS must be an integer/],
    [{ CODEC_PROBE_WAIT_MS: '-1' }, /CODEC_PROBE_WAIT_MS must be an integer/],
    [{ CODEC_PROBE_WAIT_MS: '30001' }, /CODEC_PROBE_WAIT_MS must be between/],
    [{ CODEC_PROBE_TIMEOUT_MS: '99' }, /CODEC_PROBE_TIMEOUT_MS must be between/],
    [{ CODEC_PROBE_METADATA_TIMEOUT_MS: '30001' }, /CODEC_PROBE_METADATA_TIMEOUT_MS must be between/],
    [{ STREAM_MAX_BITRATE_MBPS: '-1' }, /STREAM_MAX_BITRATE_MBPS must be an integer/],
    [{ STREAM_MAX_BITRATE_MBPS: '1001' }, /STREAM_MAX_BITRATE_MBPS must be between/],
    [{ STREAM_DEMOTE_VIDEO_CODECS: 'wmv3' }, /STREAM_DEMOTE_VIDEO_CODECS contains unsupported codec/],
    [{ STREAM_DEMOTE_VIDEO_CODECS: 'av1,av1' }, /STREAM_DEMOTE_VIDEO_CODECS contains duplicate/],
    [{ TORRSERVER_PLAY_METADATA_WAIT_MS: '-1' }, /TORRSERVER_PLAY_METADATA_WAIT_MS must be an integer/],
    [{ TORRSERVER_PLAY_METADATA_WAIT_MS: '120001' }, /TORRSERVER_PLAY_METADATA_WAIT_MS must be between/],
    [{ CODEC_PROBE_CONCURRENCY: '17' }, /CODEC_PROBE_CONCURRENCY must be between/],
    [{ FFPROBE_PATH: '  ' }, /FFPROBE_PATH must be a non-empty path/],
    [{ TORRENTIO_TIMEOUT_MS: '10' }, /TORRENTIO_TIMEOUT_MS must be between/],
    [{ TORRENTIO_CACHE_TTL_MS: '-1' }, /TORRENTIO_CACHE_TTL_MS/],
    [{ TORRENTIO_CACHE_MAX_ENTRIES: '0' }, /TORRENTIO_CACHE_MAX_ENTRIES must be between/],
    [{ TORRENTIO_CACHE_MAX_BYTES: '100' }, /TORRENTIO_CACHE_MAX_BYTES must be between/],
    [{ TORRSERVER_POLL_INTERVAL_MS: '10' }, /TORRSERVER_POLL_INTERVAL_MS must be between/],
    [{ TORRSERVER_POLL_INTERVAL_MS: '6000' }, /TORRSERVER_POLL_INTERVAL_MS must be between/],
    [{ STREAM_PREFETCH_COUNT: '-1' }, /STREAM_PREFETCH_COUNT must be (an integer|between)/],
    [{ STREAM_PREFETCH_COUNT: '11' }, /STREAM_PREFETCH_COUNT must be between/],
    [{ STREAM_PREFETCH_BYTES: '-1' }, /STREAM_PREFETCH_BYTES must be (an integer|between)/],
    [{ STREAM_PREFETCH_BYTES: '16777217' }, /STREAM_PREFETCH_BYTES must be between/],
    [{ STREAM_PREFETCH_WARMUP_TIMEOUT_MS: '99' }, /STREAM_PREFETCH_WARMUP_TIMEOUT_MS must be between/],
    [{ STREAM_PREFETCH_WARMUP_TIMEOUT_MS: '120001' }, /STREAM_PREFETCH_WARMUP_TIMEOUT_MS must be between/],
    [{ STREAM_PREFETCH_METADATA_TIMEOUT_MS: '600001' }, /STREAM_PREFETCH_METADATA_TIMEOUT_MS must be between/],
    [{ STREAM_TITLE_FILTER_ENABLED: 'maybe' }, /STREAM_TITLE_FILTER_ENABLED must be a boolean/],
    [{ STREAM_PREFETCH_BYTES: 'abc' }, /STREAM_PREFETCH_BYTES must be an integer/],
    [{ STREAM_READINESS_CODEC_PROBE_WAIT_MS: '15001' }, /STREAM_READINESS_CODEC_PROBE_WAIT_MS must be between/],
    [{ STREAM_READINESS_STATE_PATH: '/tmp/bad\u0000path' }, /STREAM_READINESS_STATE_PATH must not contain control characters/],
    [{ TORRSERVER_TRACKER_STATE_PATH: '/tmp/bad\u0000path' }, /TORRSERVER_TRACKER_STATE_PATH must not contain control characters/],
    [{ MAX_STREAMS: '101' }, /MAX_STREAMS must be between/],
    [{ STREAM_MAX_RESULTS: '0' }, /STREAM_MAX_RESULTS must be between/],
    [{ STREAM_LANGUAGES: '' }, /at least one language/],
    [{ STREAM_LANGUAGES: 'fra,eng' }, /unsupported language "fra"/],
    [{ STREAM_LANGUAGES: 'ger,de' }, /duplicate ger/],
    [{ STREAM_SORT_KEYS: 'quality,size' }, /unsupported key "size"/],
    [{ STREAM_SORT_KEYS: 'quality,quality' }, /duplicate quality/],
    [{ STREAM_SORT_KEYS: ' , ' }, /STREAM_SORT_KEYS must list/],
    [{ STREAM_ALLOW_UNKNOWN_LANGUAGES: 'maybe' }, /must be a boolean/],
    [{ STREAM_INFER_ORIGINAL_LANGUAGE: 'maybe' }, /must be a boolean/],
    [{ STREAM_LANGUAGE_FALLBACK_ONLY: 'maybe' }, /must be a boolean/],
    [{ STREAM_MIN_SEEDERS: '-1' }, /STREAM_MIN_SEEDERS/],
    [{ STREAM_QUALITY_SEED_FLOORS: '2160:5,4k:6' }, /duplicates the same quality tier/],
    [{ STREAM_QUALITY_SEED_FLOORS: '9999:5' }, /unsupported resolution/],
    [{ STREAM_QUALITY_SEED_FLOORS: '2160:abc' }, /invalid entry/],
    [{ STREAM_QUALITY_SEED_FLOORS: '2160' }, /invalid entry/],
    [{ STREAM_QUALITY_SEED_FLOORS: ',' }, /must list/],
    [{ STREAM_HEAVY_REMUX_MIN_SEEDERS: '-1' }, /STREAM_HEAVY_REMUX_MIN_SEEDERS/],
    [{ LOG_LEVEL: 'verbose' }, /LOG_LEVEL must be one of/]
  ];

  for (const [env, pattern] of cases) {
    assert.throws(() => loadConfig(env), (err) => {
      assert.ok(err instanceof ConfigError);
      assert.match(err.message, pattern);
      return true;
    });
  }
});

test('loadConfig parses probe window, readiness reuse and source wait overrides', () => {
  const config = loadConfig({
    CODEC_PROBE_PROBESIZE: '5m',
    CODEC_PROBE_ANALYZEDURATION: '500K',
    STREAM_PRIMARY_WAIT_MS: '4000',
    TORRSERVER_NO_PEER_TIMEOUT_MS: '9000',
    STREAM_READINESS_READY_SECONDS: '3',
    STREAM_READINESS_MAX_PROBES: '6',
    STREAM_READINESS_REUSE_READY: 'false',
    STREAM_READINESS_READY_TTL_MS: '900000',
    STREAM_READINESS_SLOW_TTL_MS: '120000',
    STREAM_READINESS_HEADER_PROBE: 'true',
    STREAM_READINESS_HEADER_PROBE_WAIT_MS: '2500',
    STREAM_READINESS_SHARE_BANDWIDTH: 'true',
    STREAM_PROBE_UNKNOWN_LANGUAGES: 'true',
    STREAM_UNKNOWN_PROBE_COUNT: '1',
    STREAM_PREFER_SURROUND: 'true'
  });
  assert.equal(config.codecProbeProbeSize, '5M');
  assert.equal(config.codecProbeAnalyzeDuration, '500K');
  assert.equal(config.streamPrimaryWaitMs, 4000);
  assert.equal(config.torrServerNoPeerTimeoutMs, 9000);
  assert.equal(config.streamReadinessReadySeconds, 3);
  assert.equal(config.streamReadinessMaxProbes, 6);
  assert.equal(config.streamReadinessReuseReady, false);
  assert.equal(config.streamReadinessReadyTtlMs, 900000);
  assert.equal(config.streamReadinessSlowTtlMs, 120000);
  assert.equal(config.streamReadinessHeaderProbe, true);
  assert.equal(config.streamReadinessHeaderProbeWaitMs, 2500);
  assert.equal(config.streamReadinessShareBandwidth, true);
  assert.equal(config.streamProbeUnknownLanguages, true);
  assert.equal(config.streamUnknownProbeCount, 1);
  assert.equal(config.streamPreferSurround, true);
  assert.throws(
    () => loadConfig({ CODEC_PROBE_PROBESIZE: 'lots' }),
    ConfigError
  );
});

test('loadConfig can disable Comet and Cinemeta and clear prefixes', () => {
  const config = loadConfig({
    COMET_ENABLED: 'false',
    COMET_PATH_PREFIX: '',
    CINEMETA_ENABLED: '0',
    STREAM_SIZE_DEMOTION_GB: '25'
  });
  assert.equal(config.cometEnabled, false);
  assert.equal(config.cometPathPrefix, '');
  assert.equal(config.cinemetaEnabled, false);
  assert.equal(config.streamSizeDemotionGb, 25);
});
