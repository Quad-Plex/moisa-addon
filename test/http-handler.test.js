'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createApp } = require('../src/app');
const { createMoisaHandler } = require('../src/http/handler');
const pkg = require('../package.json');
const {
  jsonResponse,
  rawRequest,
  silentLogger,
  startHttpServer
} = require('./helpers');

const HASH = 'd2f01619075ae960729b61c0445c97f62630fcd4';
const META_FILES = [
  { id: 1, path: 'TorrentGalaxy.txt', length: 715 },
  { id: 2, path: 'Matrix.1999.mkv', length: 50000 }
];

function createFakeFetch(overrides = {}) {
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    const requestUrl = String(url);
    const request = {
      url: requestUrl,
      method: init.method || 'GET',
      body: init.body ? JSON.parse(init.body) : undefined
    };
    requests.push(request);

    if (requestUrl.startsWith('https://torrentio.strem.fun/')) {
      if (overrides.torrentio) {
        return overrides.torrentio(requestUrl, init, requests);
      }
      return jsonResponse({
        streams: [
          {
            infoHash: HASH,
            name: 'Torrentio 1080p',
            title: 'The Matrix\n👤 380 💾 18 GB ⚙️ X\n🇩🇪',
            fileIdx: 0,
            behaviorHints: { filename: 'Matrix.1999.mkv' }
          }
        ]
      });
    }

    if (requestUrl.endsWith('/torrents')) {
      if (overrides.torrServer) {
        return overrides.torrServer(requestUrl, init, requests);
      }
      if (request.body.action === 'get') {
        return jsonResponse({ file_stats: META_FILES });
      }
      if (request.body.action === 'add') {
        return jsonResponse({ status: 'ok' });
      }
    }

    throw new Error(`unexpected upstream request: ${requestUrl}`);
  };
  return { fetchImpl, requests };
}

function makeTestApp(options = {}) {
  const fakeFetch = options.fetchImpl
    ? { fetchImpl: options.fetchImpl, requests: options.requests || [] }
    : createFakeFetch(options.overrides);
  const logger = options.logger || silentLogger();
  const app = createApp({
    env: {
      LOG_LEVEL: 'silent',
      TORRENTIO_PATH_PREFIX: 'qualityfilter=test,1080p',
      TORRENTIO_CACHE_TTL_MS: '60000',
      COMET_ENABLED: 'false',
      CINEMETA_ENABLED: 'false',
      ...(options.env || {})
    },
    config: {
      torrServerRequestTimeoutMs: 100,
      torrServerPollIntervalMs: 5,
      torrServerResolveTimeoutMs: 20,
      streamPrefetchCount: 0,
      ...(options.config || {})
    },
    fetchImpl: fakeFetch.fetchImpl,
    logger,
    spawnImpl: options.spawnImpl,
    sleep: options.sleep
  });
  return { app, logger, requests: fakeFetch.requests };
}

test('serves manifest, config, static assets and HTTP method/CORS handling', async () => {
  const { app } = makeTestApp();
  const server = await startHttpServer(app.handler);
  try {
    const manifestRes = await fetch(`${server.baseUrl}/manifest.json`);
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers.get('content-type'), /application\/json/);
    assert.equal(manifestRes.headers.get('access-control-allow-origin'), '*');
    assert.equal(manifestRes.headers.get('x-content-type-options'), 'nosniff');
    const manifest = await manifestRes.json();
    assert.equal(manifest.id, 'org.stremio.moisa.addon');
    assert.equal(manifest.version, pkg.version);
    assert.equal(
      manifest.logo,
      `${server.baseUrl}/assets/moisa-addon-icon-256.png`
    );

    const prefixed = await fetch(`${server.baseUrl}/api/moisa/manifest.json`);
    assert.equal(prefixed.status, 200);
    const prefixedManifest = await prefixed.json();
    assert.equal(prefixedManifest.id, 'org.stremio.moisa.addon');
    assert.equal(
      prefixedManifest.logo,
      `${server.baseUrl}/api/moisa/assets/moisa-addon-icon-256.png`
    );
    const prefixedLogo = await fetch(prefixedManifest.logo);
    assert.equal(prefixedLogo.status, 200);
    assert.equal(prefixedLogo.headers.get('content-type'), 'image/png');

    const headManifest = await fetch(`${server.baseUrl}/manifest.json`, {
      method: 'HEAD'
    });
    assert.equal(headManifest.status, 200);
    assert.ok(Number(headManifest.headers.get('content-length')) > 0);
    assert.equal(await headManifest.text(), '');

    const options = await fetch(`${server.baseUrl}/stream/movie/tt1.json`, {
      method: 'OPTIONS'
    });
    assert.equal(options.status, 204);
    assert.equal(options.headers.get('access-control-allow-origin'), '*');
    assert.equal(
      options.headers.get('access-control-allow-methods'),
      'GET, HEAD, OPTIONS'
    );

    const post = await fetch(`${server.baseUrl}/manifest.json`, {
      method: 'POST'
    });
    assert.equal(post.status, 405);
    assert.equal(post.headers.get('allow'), 'GET, HEAD, OPTIONS');

    for (const route of ['/config', '/configure']) {
      const config = await fetch(`${server.baseUrl}${route}`);
      assert.equal(config.status, 200);
      assert.match(config.headers.get('content-type'), /text\/html/);
      assert.match(await config.text(), /Moisa/);
    }

    const favicon = await fetch(`${server.baseUrl}/favicon.ico`);
    assert.equal(favicon.status, 200);
    assert.equal(favicon.headers.get('content-type'), 'image/png');
    assert.ok((await favicon.arrayBuffer()).byteLength > 0);

    const icon = await fetch(
      `${server.baseUrl}/assets/moisa-addon-icon-256.png`
    );
    assert.equal(icon.status, 200);
    assert.equal(icon.headers.get('content-type'), 'image/png');
    assert.equal(icon.headers.get('cache-control'), 'public, max-age=86400');
    assert.ok((await icon.arrayBuffer()).byteLength > 0);

    const headIcon = await fetch(
      `${server.baseUrl}/assets/moisa-addon-icon-32.png`,
      { method: 'HEAD' }
    );
    assert.equal(headIcon.status, 200);
    assert.ok(Number(headIcon.headers.get('content-length')) > 0);
    assert.equal(await headIcon.text(), '');

    assert.equal(
      (await fetch(`${server.baseUrl}/assets/missing-icon.png`)).status,
      404
    );
    assert.equal(
      (await fetch(`${server.baseUrl}/assets/not-allowed.txt`)).status,
      404
    );
    assert.equal(
      (await fetch(`${server.baseUrl}/assets/moisa-addon-logo.png`)).status,
      404
    );
    assert.equal((await fetch(`${server.baseUrl}/unknown`)).status, 404);

    const traversal = await rawRequest({
      port: server.port,
      path: '/assets/%2e%2e%2fpackage.json'
    });
    assert.equal(traversal.status, 400);
    assert.equal(traversal.body.includes('"name": "moisa"'), false);

    const badHost = await rawRequest({
      port: server.port,
      path: '/manifest.json',
      headers: { Host: 'bad/host' }
    });
    assert.equal(badHost.status, 400);
    assert.deepEqual(JSON.parse(badHost.body), { err: 'bad request' });
  } finally {
    await server.close();
  }
});

test('GET /stream prefetches top metadata while HEAD does not', async () => {
  const { app, requests } = makeTestApp({
    config: { streamPrefetchCount: 1 }
  });
  const server = await startHttpServer(app.handler);
  const waitFor = async (predicate) => {
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      if (predicate()) return true;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return predicate();
  };
  try {
    const head = await fetch(
      `${server.baseUrl}/stream/movie/tt0133093.json`,
      { method: 'HEAD' }
    );
    assert.equal(head.status, 200);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      requests.some((request) => request.url.endsWith('/torrents')),
      false
    );

    const get = await fetch(`${server.baseUrl}/stream/movie/tt0133093.json`);
    assert.equal(get.status, 200);
    await waitFor(() =>
      requests.some((request) => request.url.endsWith('/torrents'))
    );
    const prefetch = requests.find((request) => request.url.endsWith('/torrents'));
    assert.deepEqual(prefetch.body, { action: 'get', hash: HASH });
  } finally {
    await server.close();
  }
});

test('HEAD /stream skips codec probing even when CODEC_PROBE_ENABLED is true', async () => {
  let spawnCalls = 0;
  const spawnImpl = () => {
    spawnCalls += 1;
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    return child;
  };
  const { app } = makeTestApp({
    env: { CODEC_PROBE_ENABLED: 'true', CODEC_PROBE_WAIT_MS: '10' },
    spawnImpl
  });
  const server = await startHttpServer(app.handler);
  try {
    const res = await fetch(
      `${server.baseUrl}/stream/movie/tt0133093.json`,
      { method: 'HEAD' }
    );
    assert.equal(res.status, 200);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(spawnCalls, 0);
  } finally {
    await server.close();
  }
});

test('stream endpoint returns /play URLs, validates input, and caches Torrentio', async () => {
  const { app, requests } = makeTestApp();
  const server = await startHttpServer(app.handler);
  try {
    const res = await fetch(
      `${server.baseUrl}/stream/movie/tt0133093.json?torrserver=http://evil.example&torrentioPathPrefix=evil`
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.streams.length, 1);
    const playUrl = new URL(body.streams[0].url);
    assert.equal(playUrl.origin, server.baseUrl);
    assert.equal(playUrl.pathname, '/play');
    assert.equal(playUrl.searchParams.get('infoHash'), HASH);
    assert.equal(playUrl.searchParams.get('type'), 'movie');
    assert.equal(playUrl.searchParams.get('id'), 'tt0133093');
    assert.equal(playUrl.searchParams.get('filename'), 'Matrix.1999.mkv');
    assert.equal(playUrl.searchParams.get('fileIndex'), '0');

    assert.equal(requests.length, 1);
    assert.equal(
      requests[0].url,
      'https://torrentio.strem.fun/qualityfilter=test,1080p/stream/movie/tt0133093.json'
    );

    const cached = await fetch(
      `${server.baseUrl}/stream/movie/tt0133093.json`
    );
    assert.equal(cached.status, 200);
    assert.equal(requests.length, 1);

    const prefixedStream = await fetch(
      `${server.baseUrl}/api/moisa/stream/movie/tt0133093.json`
    );
    assert.equal(prefixedStream.status, 200);
    const prefixedBody = await prefixedStream.json();
    assert.equal(
      new URL(prefixedBody.streams[0].url).pathname,
      '/api/moisa/play'
    );

    const seriesRes = await fetch(
      `${server.baseUrl}/stream/series/tt123:1:2.json`
    );
    assert.equal(seriesRes.status, 200);
    const seriesBody = await seriesRes.json();
    const seriesUrl = new URL(seriesBody.streams[0].url);
    assert.equal(seriesUrl.searchParams.get('season'), '1');
    assert.equal(seriesUrl.searchParams.get('episode'), '2');

    const headStream = await fetch(
      `${server.baseUrl}/stream/movie/tt0133093.json`,
      { method: 'HEAD' }
    );
    assert.equal(headStream.status, 200);
    assert.equal(await headStream.text(), '');

    assert.equal(
      (await fetch(`${server.baseUrl}/stream/channel/tt1.json`)).status,
      400
    );
    assert.equal(
      (await fetch(`${server.baseUrl}/stream/movie/bad%20id.json`)).status,
      400
    );
    assert.equal(
      (await fetch(`${server.baseUrl}/stream/movie/tt1`)).status,
      404
    );
    assert.equal(
      (await fetch(`${server.baseUrl}/stream/movie/tt1.json/extra`)).status,
      404
    );
    assert.equal(
      (await fetch(`${server.baseUrl}/stream/movie/%E0%A4%A.json`)).status,
      400
    );
  } finally {
    await server.close();
  }
});

test('stream endpoint returns empty streams when Torrentio fails', async () => {
  const logger = silentLogger();
  const { app } = makeTestApp({
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
    logger
  });
  const server = await startHttpServer(app.handler);
  try {
    const res = await fetch(`${server.baseUrl}/stream/movie/tt1.json`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { streams: [] });
    assert.ok(logger.entries.some((entry) => entry[0] === 'error'));
  } finally {
    await server.close();
  }
});

test('/play resolves the TorrServer file id and redirects without trusting query overrides', async () => {
  const { app, requests } = makeTestApp();
  const server = await startHttpServer(app.handler);
  try {
    const query = new URLSearchParams({
      infoHash: HASH,
      type: 'movie',
      id: 'tt123',
      filename: 'Matrix.1999.mkv',
      fileIndex: '0',
      torrserver: 'http://evil.example',
      torrserverUser: 'x',
      torrserverPass: 'y'
    });
    const res = await fetch(`${server.baseUrl}/play?${query}`, {
      redirect: 'manual'
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(
      res.headers.get('location'),
      `${app.config.torrServerUrl}/stream/Matrix.1999.mkv?link=${HASH}&index=2&play`
    );
    assert.equal(
      requests.some((r) => r.url.includes('evil.example')),
      false
    );
    assert.deepEqual(requests[0].body, { action: 'get', hash: HASH });
    assert.equal(requests.length, 1);

    const head = await fetch(`${server.baseUrl}/play?${query}`, {
      method: 'HEAD',
      redirect: 'manual'
    });
    assert.equal(head.status, 302);
    assert.equal(await head.text(), '');
  } finally {
    await server.close();
  }
});

test('/play supports root-relative TorrServer URLs using the request Host', async () => {
  const { app } = makeTestApp({ config: { torrServerUrl: '/ts' } });
  const server = await startHttpServer(app.handler);
  try {
    const query = new URLSearchParams({
      infoHash: HASH,
      type: 'movie',
      id: 'tt123',
      filename: 'Matrix.1999.mkv'
    });
    const res = await fetch(`${server.baseUrl}/play?${query}`, {
      redirect: 'manual'
    });
    assert.equal(res.status, 302);
    assert.equal(
      res.headers.get('location'),
      `${server.baseUrl}/ts/stream/Matrix.1999.mkv?link=${HASH}&index=2&play`
    );

    // Simulate Caddy receiving the Windows loopback Host header.
    const loopback = await rawRequest({
      port: server.port,
      path: `/play?${query}`,
      headers: { Host: '127.0.0.1:8094' }
    });
    assert.equal(loopback.status, 302);
    assert.equal(
      loopback.headers.location,
      `http://127.0.0.1:8094/ts/stream/Matrix.1999.mkv?link=${HASH}&index=2&play`
    );
  } finally {
    await server.close();
  }
});

test('SELF_BASE_URL drives manifest, play links and relative TorrServer redirects', async () => {
  const { app } = makeTestApp({
    config: {
      selfBaseUrl: 'https://public.example/moisa',
      torrServerUrl: '/ts'
    }
  });
  const server = await startHttpServer(app.handler);
  try {
    const manifest = await (
      await fetch(`${server.baseUrl}/manifest.json`)
    ).json();
    assert.equal(
      manifest.logo,
      'https://public.example/moisa/assets/moisa-addon-icon-256.png'
    );

    const streamBody = await (
      await fetch(`${server.baseUrl}/stream/movie/tt0133093.json`)
    ).json();
    assert.equal(
      new URL(streamBody.streams[0].url).origin + new URL(streamBody.streams[0].url).pathname,
      'https://public.example/moisa/play'
    );

    const query = new URLSearchParams({
      infoHash: HASH,
      type: 'movie',
      id: 'tt123',
      filename: 'Matrix.1999.mkv'
    });
    const res = await fetch(`${server.baseUrl}/play?${query}`, {
      redirect: 'manual'
    });
    assert.equal(res.status, 302);
    assert.equal(
      res.headers.get('location'),
      `https://public.example/moisa/ts/stream/Matrix.1999.mkv?link=${HASH}&index=2&play`
    );
  } finally {
    await server.close();
  }
});

test('/play falls back to the requested file index when TorrServer fails', async () => {
  const logger = silentLogger();
  const { app } = makeTestApp({
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
    logger
  });
  const server = await startHttpServer(app.handler);
  try {
    const query = new URLSearchParams({
      infoHash: HASH,
      type: 'movie',
      id: 'tt123',
      filename: 'Movie.mkv',
      fileIndex: '4'
    });
    const res = await fetch(`${server.baseUrl}/play?${query}`, {
      redirect: 'manual'
    });
    assert.equal(res.status, 302);
    assert.equal(
      res.headers.get('location'),
      `${app.config.torrServerUrl}/stream/Movie.mkv?link=${HASH}&index=5&play`
    );
    assert.ok(logger.entries.some((entry) => entry[0] === 'warn'));
  } finally {
    await server.close();
  }
});

test('/play returns a retryable 503 when TorrServer metadata is still pending', async () => {
  const logger = silentLogger();
  const handler = createMoisaHandler({
    addon: {
      getManifest() {
        return { id: 'x' };
      },
      async handleStream() {
        return { streams: [] };
      },
      async resolvePlayUrl() {
        const error = new Error('metadata pending');
        error.statusCode = 503;
        error.code = 'METADATA_PENDING';
        error.publicMessage = 'metadata pending, retry shortly';
        error.retryAfterSeconds = 2;
        throw error;
      }
    },
    logger
  });
  const server = await startHttpServer(handler);
  try {
    const query = new URLSearchParams({
      infoHash: HASH,
      type: 'movie',
      id: 'tt123',
      filename: 'Movie.mkv'
    });
    const res = await fetch(`${server.baseUrl}/play?${query}`, {
      redirect: 'manual'
    });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('retry-after'), '2');
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await res.json(), { err: 'metadata pending, retry shortly' });
    assert.ok(
      logger.entries.some((entry) => entry[1] === 'HTTP handler retryable error')
    );
  } finally {
    await server.close();
  }
});

test('/play validates every parameter', async () => {
  const { app } = makeTestApp();
  const server = await startHttpServer(app.handler);
  const base = {
    infoHash: HASH,
    type: 'movie',
    id: 'tt123',
    filename: 'Movie.mkv',
    fileIndex: '0',
    season: '1',
    episode: '2'
  };
  const badCases = [
    { infoHash: 'abc' },
    { infoHash: 'g'.repeat(40) },
    { type: 'tv' },
    { id: 'bad id' },
    { id: 'xx123' },
    { fileIndex: '-1' },
    { fileIndex: '1.5' },
    { fileIndex: 'abc' },
    { fileIndex: '' },
    { fileIndex: '100001' },
    { fileIndex: '9007199254740991' },
    { season: 'abc' },
    { season: '-1' },
    { season: '100001' },
    { episode: '1.5' },
    { filename: 'x'.repeat(256) },
    { filename: 'bad\nname.mkv' }
  ];

  try {
    for (const bad of badCases) {
      const params = new URLSearchParams({ ...base, ...bad });
      const res = await fetch(`${server.baseUrl}/play?${params}`, {
        redirect: 'manual'
      });
      assert.equal(res.status, 400, JSON.stringify(bad));
    }

    const missingHash = new URLSearchParams(base);
    missingHash.delete('infoHash');
    assert.equal(
      (await fetch(`${server.baseUrl}/play?${missingHash}`, {
        redirect: 'manual'
      })).status,
      400
    );

    const uppercaseHash = new URLSearchParams({ ...base, infoHash: HASH.toUpperCase() });
    const upperRes = await fetch(`${server.baseUrl}/play?${uppercaseHash}`, {
      redirect: 'manual'
    });
    assert.equal(upperRes.status, 302);
    assert.match(upperRes.headers.get('location'), new RegExp(`link=${HASH}`));

    const noFileIndex = new URLSearchParams({ ...base });
    noFileIndex.delete('fileIndex');
    const noIndexRes = await fetch(`${server.baseUrl}/play?${noFileIndex}`, {
      redirect: 'manual'
    });
    assert.equal(noIndexRes.status, 302);
  } finally {
    await server.close();
  }
});

test('handler returns JSON 500 on unexpected errors without crashing', async () => {
  const logger = silentLogger();
  const handler = createMoisaHandler({
    addon: {
      getManifest() {
        throw new Error('boom');
      },
      async handleStream() {
        return { streams: [] };
      },
      async resolvePlayUrl() {
        return null;
      }
    },
    logger
  });
  const server = await startHttpServer(handler);
  try {
    const res = await fetch(`${server.baseUrl}/manifest.json`);
    assert.equal(res.status, 500);
    assert.deepEqual(await res.json(), { err: 'internal error' });
    assert.ok(logger.entries.some((entry) => entry[0] === 'error'));

    const stillAlive = await fetch(`${server.baseUrl}/config`);
    assert.equal(stillAlive.status, 200);
  } finally {
    await server.close();
  }
});
