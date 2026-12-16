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
    torrServerUrl: 'http://127.0.0.1:8090',
    torrServerInternalUrl: 'http://127.0.0.1:8090',
    torrServerRequestTimeoutMs: 3000,
    torrServerPollIntervalMs: 350,
    torrServerResolveTimeoutMs: 8000,
    selfBaseUrl: undefined,
    maxStreams: 25,
    logLevel: 'info'
  });
  assert.equal(Object.isFrozen(config), true);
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
    TORRSERVER_URL: 'http://192.168.2.206:8093/ts/',
    TORRSERVER_INTERNAL_URL: 'http://127.0.0.1:8090/',
    SELF_BASE_URL: 'https://addon.example/moisa/',
    MAX_STREAMS: '10',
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
  assert.equal(config.torrServerUrl, 'http://192.168.2.206:8093/ts');
  assert.equal(config.torrServerInternalUrl, 'http://127.0.0.1:8090');
  assert.equal(config.selfBaseUrl, 'https://addon.example/moisa');
  assert.equal(config.maxStreams, 10);
  assert.equal(config.logLevel, 'debug');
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
    [{ TORRENTIO_TIMEOUT_MS: '10' }, /TORRENTIO_TIMEOUT_MS must be between/],
    [{ TORRENTIO_CACHE_TTL_MS: '-1' }, /TORRENTIO_CACHE_TTL_MS/],
    [{ TORRENTIO_CACHE_MAX_ENTRIES: '0' }, /TORRENTIO_CACHE_MAX_ENTRIES must be between/],
    [{ TORRENTIO_CACHE_MAX_BYTES: '100' }, /TORRENTIO_CACHE_MAX_BYTES must be between/],
    [{ MAX_STREAMS: '101' }, /MAX_STREAMS must be between/],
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
