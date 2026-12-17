'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTorrentioService } = require('../src/services/torrentio');
const { jsonResponse, silentLogger } = require('./helpers');

test('createTorrentioService builds the Torrentio URL and returns streams', async () => {
  const requests = [];
  const service = createTorrentioService({
    baseUrl: 'https://torrentio.strem.fun',
    pathPrefix: 'qualityfilter=threed,480p',
    timeoutMs: 1000,
    cacheTtlMs: 0,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return jsonResponse({ streams: [{ name: 'A' }, { name: 'B' }] });
    },
    logger: silentLogger()
  });

  const streams = await service.getStreams({
    type: 'movie',
    id: 'tt0133093'
  });

  assert.deepEqual(streams, [{ name: 'A' }, { name: 'B' }]);
  assert.equal(requests.length, 1);
  assert.equal(
    requests[0].url,
    'https://torrentio.strem.fun/qualityfilter=threed,480p/stream/movie/tt0133093.json'
  );
  assert.equal(requests[0].init.method, 'GET');
  assert.equal(requests[0].init.headers.Accept, 'application/json');
});

test('createTorrentioService handles an empty prefix and invalid response shape', async () => {
  const urls = [];
  const service = createTorrentioService({
    baseUrl: 'https://torrentio.example/',
    pathPrefix: '',
    timeoutMs: 1000,
    cacheTtlMs: 0,
    fetchImpl: async (url) => {
      urls.push(url);
      return jsonResponse({ nope: true });
    },
    logger: silentLogger()
  });

  const streams = await service.getStreams({
    type: 'series',
    id: 'tt123:1:2'
  });

  assert.deepEqual(streams, []);
  assert.deepEqual(urls, [
    'https://torrentio.example/stream/series/tt123:1:2.json'
  ]);
});

test('createTorrentioService caches results until TTL expiry', async () => {
  let time = 1000;
  let calls = 0;
  const service = createTorrentioService({
    baseUrl: 'https://torrentio.strem.fun',
    pathPrefix: '',
    timeoutMs: 1000,
    cacheTtlMs: 100,
    cacheMaxEntries: 10,
    now: () => time,
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ streams: [{ n: calls }] });
    },
    logger: silentLogger()
  });

  const first = await service.getStreams({ type: 'movie', id: 'tt1' });
  const second = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.equal(calls, 1);
  assert.deepEqual(first, second);

  time += 101;
  // Expired entries are served stale immediately while refreshing in the background.
  const stale = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.deepEqual(stale, [{ n: 1 }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);

  const fresh = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.equal(calls, 2);
  assert.deepEqual(fresh, [{ n: 2 }]);
});

test('createTorrentioService serves stale results and cools down failed refreshes', async () => {
  let time = 1000;
  let calls = 0;
  const logger = silentLogger();
  const service = createTorrentioService({
    baseUrl: 'https://torrentio.strem.fun',
    pathPrefix: '',
    timeoutMs: 1000,
    cacheTtlMs: 100,
    now: () => time,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ streams: [{ n: 1 }] });
      return jsonResponse('down', { status: 503 });
    },
    logger
  });

  await service.getStreams({ type: 'movie', id: 'tt1' });
  time += 101;
  assert.deepEqual(await service.getStreams({ type: 'movie', id: 'tt1' }), [{ n: 1 }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
  assert.ok(
    logger.entries.some((entry) => entry[1] === 'Torrentio stale refresh failed')
  );
  // Within the cooldown stale data is returned without another upstream attempt.
  assert.deepEqual(await service.getStreams({ type: 'movie', id: 'tt1' }), [{ n: 1 }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);
  // After the cooldown a new refresh is attempted.
  time += 30_001;
  assert.deepEqual(await service.getStreams({ type: 'movie', id: 'tt1' }), [{ n: 1 }]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 3);
});

test('createTorrentioService reserves capacity for foreground requests', async () => {
  let time = 1000;
  let staleCalls = 0;
  let freshCalls = 0;
  const service = createTorrentioService({
    baseUrl: 'https://torrentio.strem.fun',
    pathPrefix: '',
    timeoutMs: 1000,
    cacheTtlMs: 100,
    maxInflight: 1,
    now: () => time,
    fetchImpl: async (url) => {
      if (url.includes('ttStale')) {
        staleCalls += 1;
        return jsonResponse({ streams: [{ id: 'stale' }] });
      }
      freshCalls += 1;
      return jsonResponse({ streams: [{ id: 'fresh' }] });
    },
    logger: silentLogger()
  });
  await service.getStreams({ type: 'movie', id: 'ttStale' });
  time += 101;
  assert.deepEqual(await service.getStreams({ type: 'movie', id: 'ttStale' }), [
    { id: 'stale' }
  ]);
  assert.equal(staleCalls, 1);
  assert.deepEqual(await service.getStreams({ type: 'movie', id: 'ttFresh' }), [
    { id: 'fresh' }
  ]);
  assert.equal(freshCalls, 1);
});

test('createTorrentioService blocks after the stale window expires', async () => {
  let time = 1000;
  let calls = 0;
  const service = createTorrentioService({
    baseUrl: 'https://torrentio.strem.fun',
    pathPrefix: '',
    timeoutMs: 1000,
    cacheTtlMs: 100,
    staleTtlMs: 200,
    now: () => time,
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ streams: [{ n: calls }] });
    },
    logger: silentLogger()
  });
  await service.getStreams({ type: 'movie', id: 'tt1' });
  time += 301;
  const result = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.equal(calls, 2);
  assert.deepEqual(result, [{ n: 2 }]);
});

test('createTorrentioService keeps blocking TTL behavior when stale window is disabled', async () => {
  let time = 1000;
  let calls = 0;
  const service = createTorrentioService({
    baseUrl: 'https://torrentio.strem.fun',
    pathPrefix: '',
    timeoutMs: 1000,
    cacheTtlMs: 100,
    staleTtlMs: 0,
    now: () => time,
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ streams: [{ n: calls }] });
    },
    logger: silentLogger()
  });
  await service.getStreams({ type: 'movie', id: 'tt1' });
  time += 101;
  const result = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.equal(calls, 2);
  assert.deepEqual(result, [{ n: 2 }]);
});

test('createTorrentioService does not cache malformed response shapes', async () => {
  let calls = 0;
  const service = createTorrentioService({
    baseUrl: 'https://torrentio.strem.fun',
    pathPrefix: '',
    timeoutMs: 1000,
    cacheTtlMs: 10000,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return jsonResponse({ streams: 'oops' });
      if (calls === 2) return jsonResponse({ streams: [] });
      return jsonResponse({ streams: [{ name: 'ok' }] });
    },
    logger: silentLogger()
  });

  assert.deepEqual(await service.getStreams({ type: 'movie', id: 'tt1' }), []);
  assert.equal(calls, 1);
  assert.deepEqual(await service.getStreams({ type: 'movie', id: 'tt1' }), []);
  assert.equal(calls, 2);
  // A valid empty streams array is cacheable.
  assert.deepEqual(await service.getStreams({ type: 'movie', id: 'tt1' }), []);
  assert.equal(calls, 2);
  assert.deepEqual(await service.getStreams({ type: 'movie', id: 'tt2' }), [
    { name: 'ok' }
  ]);
  assert.equal(calls, 3);
});

test('createTorrentioService coalesces concurrent requests for the same item', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });

  const service = createTorrentioService({
    baseUrl: 'https://torrentio.strem.fun',
    pathPrefix: '',
    timeoutMs: 1000,
    cacheTtlMs: 0,
    fetchImpl: async () => {
      calls += 1;
      await gate;
      return jsonResponse({ streams: [{ n: 1 }] });
    },
    logger: silentLogger()
  });

  const p1 = service.getStreams({ type: 'movie', id: 'tt1' });
  const p2 = service.getStreams({ type: 'movie', id: 'tt1' });
  await Promise.resolve();
  assert.equal(calls, 1);
  release();

  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, [{ n: 1 }]);
  assert.deepEqual(r2, [{ n: 1 }]);

  await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.equal(calls, 2);
});

test('createTorrentioService bounds in-flight upstream requests', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const service = createTorrentioService({
    baseUrl: 'https://torrentio.strem.fun',
    pathPrefix: '',
    timeoutMs: 1000,
    cacheTtlMs: 0,
    maxInflight: 1,
    fetchImpl: async () => {
      calls += 1;
      await gate;
      return jsonResponse({ streams: [{ name: 'ok' }] });
    },
    logger: silentLogger()
  });

  const p1 = service.getStreams({ type: 'movie', id: 'tt1' });
  await assert.rejects(
    () => service.getStreams({ type: 'movie', id: 'tt2' }),
    /concurrency limit reached/
  );
  assert.equal(calls, 1);
  release();
  assert.deepEqual(await p1, [{ name: 'ok' }]);
});

test('createTorrentioService evicts least recently used cache entries', async () => {
  let calls = 0;
  const service = createTorrentioService({
    baseUrl: 'https://torrentio.strem.fun',
    pathPrefix: '',
    timeoutMs: 1000,
    cacheTtlMs: 10000,
    cacheMaxEntries: 2,
    now: () => 1000,
    fetchImpl: async (url) => {
      calls += 1;
      return jsonResponse({ streams: [{ url }] });
    },
    logger: silentLogger()
  });

  const get = (id) => service.getStreams({ type: 'movie', id });
  await get('ttA');
  await get('ttB');
  await get('ttA'); // refresh A, making B oldest
  await get('ttC'); // evict B
  assert.equal(calls, 3);

  await get('ttA');
  await get('ttC');
  assert.equal(calls, 3);

  await get('ttB');
  assert.equal(calls, 4);
});

test('createTorrentioService enforces a byte budget and skips oversized entries', async () => {
  let calls = 0;
  const service = createTorrentioService({
    baseUrl: 'https://torrentio.strem.fun',
    pathPrefix: '',
    timeoutMs: 1000,
    cacheTtlMs: 10000,
    cacheMaxEntries: 10,
    cacheMaxBytes: 100,
    now: () => 1000,
    fetchImpl: async (url) => {
      calls += 1;
      const id = url.match(/\/(tt[^/]+)\.json$/)[1];
      if (id === 'ttHuge') {
        return jsonResponse({ streams: [{ blob: 'x'.repeat(300) }] });
      }
      return jsonResponse({ streams: [{ id, blob: 'x'.repeat(40) }] });
    },
    logger: silentLogger()
  });

  const get = (id) => service.getStreams({ type: 'movie', id });
  await get('ttA');
  await get('ttB'); // both entries individually fit, together exceed 100 bytes
  assert.equal(calls, 2);

  await get('ttB');
  assert.equal(calls, 2);

  await get('ttA'); // A was evicted by B
  assert.equal(calls, 3);

  await get('ttHuge');
  await get('ttHuge');
  assert.equal(calls, 5);
});

test('createTorrentioService does not cache upstream failures', async () => {
  let calls = 0;
  const service = createTorrentioService({
    baseUrl: 'https://torrentio.strem.fun',
    pathPrefix: '',
    timeoutMs: 1000,
    cacheTtlMs: 10000,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) return jsonResponse('oops', { status: 503 });
      return jsonResponse({ streams: [] });
    },
    logger: silentLogger()
  });

  await assert.rejects(
    () => service.getStreams({ type: 'movie', id: 'tt1' }),
    /Upstream HTTP 503/
  );
  const streams = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.deepEqual(streams, []);
  assert.equal(calls, 2);
});

test('createTorrentioService leaves a foreground slot when a stale refresh is running', async () => {
  let time = 1000;
  const calls = {};
  const gates = {};
  const service = createTorrentioService({
    baseUrl: 'https://torrentio.strem.fun',
    pathPrefix: '',
    timeoutMs: 1000,
    cacheTtlMs: 100,
    maxInflight: 2,
    now: () => time,
    fetchImpl: async (url) => {
      const id = url.match(/\/(tt[^/]+)\.json$/)[1];
      calls[id] = (calls[id] || 0) + 1;
      return new Promise((resolve) => {
        gates[id] = () => resolve(jsonResponse({ streams: [{ id }] }));
      });
    },
    logger: silentLogger()
  });

  const get = (id) => service.getStreams({ type: 'movie', id });
  const stalePromise = get('ttStale');
  await Promise.resolve();
  await Promise.resolve();
  gates.ttStale();
  assert.deepEqual(await stalePromise, [{ id: 'ttStale' }]);
  assert.equal(calls.ttStale, 1);

  time += 101;
  const busyPromise = get('ttBusy');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls.ttBusy, 1);

  // Stale response is served, but the background refresh must not consume the
  // last foreground slot while ttBusy is in flight.
  assert.deepEqual(await get('ttStale'), [{ id: 'ttStale' }]);
  await Promise.resolve();
  assert.equal(calls.ttStale, 1);

  const freshPromise = get('ttFresh');
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls.ttFresh, 1);
  gates.ttBusy();
  gates.ttFresh();
  assert.deepEqual(await busyPromise, [{ id: 'ttBusy' }]);
  assert.deepEqual(await freshPromise, [{ id: 'ttFresh' }]);
});
