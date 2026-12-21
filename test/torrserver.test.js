'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  createTorrServerResolver,
  selectFileId
} = require('../src/services/torrserver');
const { jsonResponse, silentLogger } = require('./helpers');

const FILES = [
  { id: 1, path: 'TorrentGalaxy.txt', length: 715 },
  {
    id: 2,
    path: 'Harry.Potter.und.der.Halbblutprinz.2009.2160p.HDR.mkv',
    length: 20322179062
  },
  { id: 3, path: 'Subs/German.srt', length: 90000 }
];

test('selectFileId prefers exact video basename matches and ignores non-video matches', () => {
  assert.equal(
    selectFileId(
      FILES,
      'Harry.Potter.und.der.Halbblutprinz.2009.2160p.HDR.mkv'
    ),
    2
  );
  assert.equal(
    selectFileId(FILES, 'harry.potter.und.der.halbblutprinz.2009.2160p.hdr.MKV'),
    2
  );
  assert.equal(selectFileId(FILES, 'TorrentGalaxy.txt'), 2);
  assert.equal(selectFileId(FILES, 'German.srt'), 2);
});

test('selectFileId supports filename suffix matches and folder paths', () => {
  const files = [
    { id: 1, path: 'Release/readme.nfo', length: 1000 },
    { id: 2, path: 'Release/Movie.2024.1080p.mkv', length: 5000 },
    { id: 3, path: 'Release/Movie.2024.2160p.mkv', length: 9000 }
  ];

  assert.equal(selectFileId(files, 'Movie.2024.1080p.mkv'), 2);
  assert.equal(selectFileId(files, '2024.1080p.mkv'), 2);
  assert.equal(selectFileId(files, 'missing.mkv'), 3);
});

test('selectFileId falls back to the largest video then largest usable file', () => {
  assert.equal(selectFileId(FILES, ''), 2);
  assert.equal(selectFileId(FILES, 'different.mkv'), 2);

  const noVideos = [
    { id: 1, path: 'small.bin', length: 10 },
    { id: 2, path: 'large.bin', length: 200 },
    { id: 0, path: 'invalid.mkv', length: 999999 },
    { id: 'nope', path: 'invalid2.mkv', length: 999999 }
  ];
  assert.equal(selectFileId(noVideos, ''), 2);
});

test('selectFileId handles empty or invalid input', () => {
  assert.equal(selectFileId(null, 'x'), null);
  assert.equal(selectFileId([], 'x'), null);
  assert.equal(selectFileId([{ id: 0, path: 'x.mkv', length: 1 }], 'x.mkv'), null);
});

function makeResolver(fetchImpl, overrides = {}) {
  return createTorrServerResolver({
    internalUrl: overrides.internalUrl || 'http://127.0.0.1:8090',
    requestTimeoutMs: overrides.requestTimeoutMs ?? 500,
    pollIntervalMs: overrides.pollIntervalMs ?? 10,
    resolveTimeoutMs: overrides.resolveTimeoutMs ?? 50,
    trackerStatePath: overrides.trackerStatePath,
    trackerCacheTtlMs: overrides.trackerCacheTtlMs,
    trackerCacheMaxEntries: overrides.trackerCacheMaxEntries,
    fileCacheTtlMs:
      overrides.fileCacheTtlMs === undefined
        ? 60_000
        : overrides.fileCacheTtlMs,
    noPeerTimeoutMs: overrides.noPeerTimeoutMs,
    fetchImpl,
    logger: overrides.logger || silentLogger(),
    now: overrides.now,
    sleep: overrides.sleep
  });
}

test('resolveFileId uses metadata already loaded in TorrServer', async () => {
  const calls = [];
  const resolver = makeResolver(async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return jsonResponse({ file_stats: FILES });
  });

  const id = await resolver.resolveFileId(
    'd2f01619075ae960729b61c0445c97f62630fcd4',
    'Harry.Potter.und.der.Halbblutprinz.2009.2160p.HDR.mkv'
  );

  assert.equal(id, 2);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:8090/torrents');
  assert.deepEqual(calls[0].body, {
    action: 'get',
    hash: 'd2f01619075ae960729b61c0445c97f62630fcd4'
  });
});

test('resolveFileId adds a missing torrent and polls until metadata appears', async () => {
  let time = 0;
  const actions = [];
  let getCount = 0;

  const resolver = makeResolver(
    async (_url, init) => {
      const payload = JSON.parse(init.body);
      actions.push(payload.action);
      if (payload.action === 'add') {
        return jsonResponse({ status: 'ok' });
      }
      getCount += 1;
      if (getCount === 1) {
        return jsonResponse({ error: 'not found' }, { status: 404 });
      }
      if (getCount < 3) {
        return jsonResponse({ file_stats: [] });
      }
      return jsonResponse({ file_stats: FILES });
    },
    {
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      }
    }
  );

  const id = await resolver.resolveFileId('a'.repeat(40), 'missing.mkv');

  assert.equal(id, 2);
  assert.deepEqual(actions, ['get', 'add', 'get', 'get']);
});

test('resolveFileId tolerates empty/plain-text 2xx responses from TorrServer', async () => {
  const actions = [];
  let getCount = 0;

  const resolver = makeResolver(async (_url, init) => {
    const payload = JSON.parse(init.body);
    actions.push(payload.action);
    if (payload.action === 'get') {
      getCount += 1;
      if (getCount === 1) return jsonResponse('', { status: 204 });
      return jsonResponse({ file_stats: FILES });
    }
    // A plain-text 200 from action:add is intentionally ignored.
    return jsonResponse('OK', { status: 200 });
  });

  const id = await resolver.resolveFileId('a'.repeat(40), 'missing.mkv');

  assert.equal(id, 2);
  assert.deepEqual(actions, ['get', 'add', 'get']);
});

test('resolveFileId returns null when metadata never becomes ready', async () => {
  let time = 0;
  const actions = [];

  const resolver = makeResolver(
    async (_url, init) => {
      const payload = JSON.parse(init.body);
      actions.push(payload.action);
      if (payload.action === 'get' && actions.length === 1) {
        return jsonResponse({ error: 'not found' }, { status: 404 });
      }
      return jsonResponse({ file_stats: [] });
    },
    {
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      }
    }
  );

  const id = await resolver.resolveFileId('a'.repeat(40), 'missing.mkv');

  assert.equal(id, null);
  assert.deepEqual(actions, ['get', 'add', 'get', 'get', 'get', 'get']);
});

test('resolveFileId treats 400/404 metadata lookups as missing and adds the torrent', async () => {
  const actions = [];
  const resolver = makeResolver(async (_url, init) => {
    const payload = JSON.parse(init.body);
    actions.push(payload.action);
    if (payload.action === 'get' && actions.length === 1) {
      return jsonResponse({ error: 'not found' }, { status: 404 });
    }
    if (payload.action === 'add') {
      return jsonResponse({ status: 'ok' });
    }
    return jsonResponse({ file_stats: FILES });
  });

  const id = await resolver.resolveFileId('a'.repeat(40), '');
  assert.equal(id, 2);
  assert.deepEqual(actions, ['get', 'add', 'get']);
});

test('resolveFileId fails fast on server/auth HTTP errors instead of polling', async () => {
  for (const status of [401, 429, 500]) {
    const actions = [];
    const resolver = makeResolver(async (_url, init) => {
      const payload = JSON.parse(init.body);
      actions.push(payload.action);
      return jsonResponse({ error: 'failed' }, { status });
    });

    await assert.rejects(
      () => resolver.resolveFileId('a'.repeat(40), ''),
      new RegExp(`Upstream HTTP ${status}`)
    );
    assert.deepEqual(actions, ['get']);
  }

  const actions = [];
  const addFails = makeResolver(async (_url, init) => {
    const payload = JSON.parse(init.body);
    actions.push(payload.action);
    if (payload.action === 'get') {
      return jsonResponse({ error: 'missing' }, { status: 404 });
    }
    return jsonResponse({ error: 'bad request' }, { status: 400 });
  });

  await assert.rejects(
    () => addFails.resolveFileId('a'.repeat(40), ''),
    /Upstream HTTP 400/
  );
  assert.deepEqual(actions, ['get', 'add']);
});

test('resolveFileId stops at the wall-clock deadline even with slow responses', async () => {
  let time = 0;
  const actions = [];
  const resolver = makeResolver(
    async (_url, init) => {
      const payload = JSON.parse(init.body);
      actions.push(payload.action);
      if (payload.action === 'get') {
        time += 30;
        return jsonResponse({ error: 'not found' }, { status: 404 });
      }
      time += 30;
      return jsonResponse('', { status: 204 });
    },
    {
      resolveTimeoutMs: 50,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      }
    }
  );

  const id = await resolver.resolveFileId('a'.repeat(40), 'missing.mkv');

  assert.equal(id, null);
  assert.deepEqual(actions, ['get', 'add']);
});

test('resolveFileId coalesces concurrent lookups for the same torrent and filename', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const resolver = makeResolver(async () => {
    calls += 1;
    await gate;
    return jsonResponse({ file_stats: FILES });
  });

  const p1 = resolver.resolveFileId('a'.repeat(40), 'missing.mkv');
  const p2 = resolver.resolveFileId('a'.repeat(40), 'missing.mkv');
  await Promise.resolve();
  assert.equal(calls, 1);
  release();

  assert.deepEqual(await Promise.all([p1, p2]), [2, 2]);
});

test('resolveFileId propagates network failures for caller fallback', async () => {
  const resolver = makeResolver(async () => {
    throw new TypeError('fetch failed');
  });

  await assert.rejects(
    () => resolver.resolveFileId('a'.repeat(40), ''),
    /Request failed: fetch failed/
  );
});

test('resolveFileIdWithStatus returns the resolved id plus live peer status', async () => {
  const resolver = makeResolver(async () =>
    jsonResponse({
      file_stats: FILES,
      active_peers: 7,
      total_peers: 40,
      connected_seeders: 5
    })
  );
  const result = await resolver.resolveFileIdWithStatus(
    'd2f01619075ae960729b61c0445c97f62630fcd4',
    'Harry.Potter.und.der.Halbblutprinz.2009.2160p.HDR.mkv'
  );
  assert.equal(result.id, 2);
  assert.equal(result.status.active_peers, 7);
  assert.equal(result.status.total_peers, 40);
  assert.equal(result.status.connected_seeders, 5);
});

test('resolveFileId stops early when a pending torrent has no peers', async () => {
  let time = 0;
  const resolver = makeResolver(
    async (_url, init) => {
      const payload = JSON.parse(init.body);
      if (payload.action === 'add') return jsonResponse({ status: 'ok' });
      return jsonResponse({
        file_stats: [],
        active_peers: 0,
        total_peers: 0,
        connected_seeders: 0
      });
    },
    {
      resolveTimeoutMs: 100000,
      noPeerTimeoutMs: 30,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      }
    }
  );
  const result = await resolver.resolveFileIdWithStatus('a'.repeat(40), '');
  assert.equal(result.id, null);
  assert.equal(result.timedOut, true);
  assert.equal(result.noPeers, true);
  assert.ok(time < 100000, `should stop before the full timeout, used ${time}ms`);
});

test('resolveFileId keeps waiting when a pending torrent has connected peers', async () => {
  let time = 0;
  let getCount = 0;
  const resolver = makeResolver(
    async (_url, init) => {
      const payload = JSON.parse(init.body);
      if (payload.action === 'add') return jsonResponse({ status: 'ok' });
      getCount += 1;
      if (getCount < 4) {
        return jsonResponse({
          file_stats: [],
          active_peers: 2,
          total_peers: 4,
          connected_seeders: 1
        });
      }
      return jsonResponse({ file_stats: FILES });
    },
    {
      resolveTimeoutMs: 100000,
      noPeerTimeoutMs: 30,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      }
    }
  );
  const result = await resolver.resolveFileIdWithStatus('a'.repeat(40), '');
  assert.equal(result.id, 2);
});

test('resolveFileId keeps waiting when a pending torrent reports only total peers', async () => {
  let time = 0;
  let getCount = 0;
  const resolver = makeResolver(
    async (_url, init) => {
      const payload = JSON.parse(init.body);
      if (payload.action === 'add') return jsonResponse({ status: 'ok' });
      getCount += 1;
      if (getCount < 4) {
        return jsonResponse({
          file_stats: [],
          active_peers: 0,
          connected_seeders: 0,
          total_peers: 7
        });
      }
      return jsonResponse({ file_stats: FILES });
    },
    {
      resolveTimeoutMs: 100000,
      noPeerTimeoutMs: 30,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      }
    }
  );
  const result = await resolver.resolveFileIdWithStatus('a'.repeat(40), '');
  assert.equal(result.id, 2);
});

test('resolveFileIdWithStatus returns null id and last status when metadata times out', async () => {
  let time = 0;
  const resolver = makeResolver(
    async () =>
      jsonResponse({
        file_stats: [],
        active_peers: 0,
        total_peers: 21,
        connected_seeders: 0
      }),
    {
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      }
    }
  );
  const result = await resolver.resolveFileIdWithStatus('a'.repeat(40), '');
  assert.equal(result.id, null);
  assert.equal(result.status.active_peers, 0);
  assert.equal(result.status.total_peers, 21);
});

test('resolveFileId and resolveFileIdWithStatus coalesce the same in-flight lookup', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const resolver = makeResolver(async () => {
    calls += 1;
    await gate;
    return jsonResponse({ file_stats: FILES, active_peers: 3 });
  });

  const byId = resolver.resolveFileId('a'.repeat(40), 'missing.mkv');
  const byStatus = resolver.resolveFileIdWithStatus('a'.repeat(40), 'missing.mkv');
  await Promise.resolve();
  assert.equal(calls, 1);
  release();

  assert.equal(await byId, 2);
  assert.equal((await byStatus).status.active_peers, 3);
});

test('resolveFileId polls an existing pending torrent without posting add again', async () => {
  const actions = [];
  let getCount = 0;
  const resolver = makeResolver(async (_url, init) => {
    const payload = JSON.parse(init.body);
    actions.push(payload.action);
    if (payload.action === 'add') {
      return jsonResponse({ error: 'already exists' }, { status: 400 });
    }
    getCount += 1;
    if (getCount === 1) return jsonResponse({ file_stats: [], stat_string: 'Torrent getting info' });
    return jsonResponse({ file_stats: FILES });
  });

  const id = await resolver.resolveFileId('a'.repeat(40), 'missing.mkv');
  assert.equal(id, 2);
  assert.deepEqual(actions, ['get', 'get']);
});

test('resolveFileId caches file_stats briefly per hash and reuses them for other filenames', async () => {
  let time = 1000;
  let calls = 0;
  const resolver = makeResolver(
    async () => {
      calls += 1;
      return jsonResponse({
        file_stats: FILES,
        active_peers: 4,
        connected_seeders: 3,
        total_peers: 20
      });
    },
    { fileCacheTtlMs: 100, now: () => time }
  );
  const hash = 'a'.repeat(40);

  assert.equal(
    await resolver.resolveFileId(
      hash,
      'Harry.Potter.und.der.Halbblutprinz.2009.2160p.HDR.mkv'
    ),
    2
  );
  assert.equal(await resolver.resolveFileId(hash, 'different.mkv'), 2);
  assert.equal(calls, 1);

  time += 101;
  assert.equal(await resolver.resolveFileId(hash, 'missing.mkv'), 2);
  assert.equal(calls, 2);
});

test('resolveFileId backs off TorrServer polling after the first 1.5 seconds', async () => {
  let time = 0;
  const sleeps = [];
  const resolver = makeResolver(
    async () => jsonResponse({ file_stats: [], stat_string: 'Torrent getting info' }),
    {
      pollIntervalMs: 100,
      resolveTimeoutMs: 2000,
      now: () => time,
      sleep: async (ms) => {
        sleeps.push(ms);
        time += ms;
      }
    }
  );
  const id = await resolver.resolveFileId('a'.repeat(40), '');
  assert.equal(id, null);
  assert.equal(sleeps[0], 100);
  assert.ok(sleeps.includes(250));
  assert.ok(sleeps.every((ms) => ms === 100 || ms === 250));
});

test('resolveFileId re-adds a pending torrent that disappears during polling', async () => {
  let time = 0;
  const actions = [];
  let getCount = 0;
  const resolver = makeResolver(
    async (_url, init) => {
      const payload = JSON.parse(init.body);
      actions.push(payload.action);
      if (payload.action === 'add') return jsonResponse({ status: 'ok' });
      getCount += 1;
      if (getCount === 1) return jsonResponse({ file_stats: [] });
      if (getCount === 2) {
        return jsonResponse({ error: 'missing' }, { status: 404 });
      }
      return jsonResponse({ file_stats: FILES });
    },
    {
      pollIntervalMs: 10,
      resolveTimeoutMs: 100,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      }
    }
  );
  const id = await resolver.resolveFileId('a'.repeat(40), 'missing.mkv');
  assert.equal(id, 2);
  assert.deepEqual(actions, ['get', 'get', 'add', 'get']);
});

test('resolveFileId re-adds a newly added torrent that disappears during polling', async () => {
  let time = 0;
  const actions = [];
  let getCount = 0;
  const resolver = makeResolver(
    async (_url, init) => {
      const payload = JSON.parse(init.body);
      actions.push(payload.action);
      if (payload.action === 'add') return jsonResponse({ status: 'ok' });
      getCount += 1;
      if (getCount === 1) {
        return jsonResponse({ error: 'missing' }, { status: 404 });
      }
      if (getCount === 2) {
        return jsonResponse({ error: 'dropped' }, { status: 404 });
      }
      return jsonResponse({ file_stats: FILES });
    },
    {
      pollIntervalMs: 10,
      resolveTimeoutMs: 100,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      }
    }
  );
  const id = await resolver.resolveFileId('a'.repeat(40), 'missing.mkv');
  assert.equal(id, 2);
  assert.deepEqual(actions, ['get', 'add', 'get', 'add', 'get']);
});

test('resolveFileIdWithStatus shares one job and races each caller deadline', async () => {
  let fetchCount = 0;
  let releaseNormal;
  const resolver = makeResolver(
    async (_url, init) => {
      fetchCount += 1;
      const payload = JSON.parse(init.body);
      if (payload.action === 'get') {
        return new Promise((resolve) => {
          releaseNormal = () => resolve(jsonResponse({ file_stats: FILES }));
        });
      }
      return jsonResponse({ status: 'ok' });
    },
    {
      resolveTimeoutMs: 5000,
      pollIntervalMs: 10,
      requestTimeoutMs: 500
    }
  );

  const normal = resolver.resolveFileIdWithStatus('a'.repeat(40), 'Movie.mkv');
  const quick = await resolver.resolveFileIdWithStatus('a'.repeat(40), 'Movie.mkv', {
    timeoutMs: 25
  });
  assert.deepEqual(quick, { id: null, status: null, timedOut: true });
  assert.equal(fetchCount, 1);
  releaseNormal();
  const resolved = await normal;
  assert.equal(resolved.id, 2);
  assert.equal(fetchCount, 1);
});

test('a probe-started metadata job continues after a shorter prefetch deadline and is reused', async () => {
  let fetchCount = 0;
  let release;
  const resolver = makeResolver(
    async (_url, init) => {
      fetchCount += 1;
      const payload = JSON.parse(init.body);
      if (payload.action === 'get') {
        return new Promise((resolve) => {
          release = () => resolve(jsonResponse({ file_stats: FILES }));
        });
      }
      return jsonResponse({ status: 'ok' });
    },
    { resolveTimeoutMs: 25, pollIntervalMs: 10, requestTimeoutMs: 500 }
  );

  const probe = resolver.resolveFileIdWithStatus('a'.repeat(40), 'Movie.mkv', {
    timeoutMs: 200
  });
  const prefetch = await resolver.resolveFileIdWithStatus('a'.repeat(40), 'Movie.mkv');
  assert.deepEqual(prefetch, { id: null, status: null, timedOut: true });
  assert.equal(fetchCount, 1);
  release();
  const resolved = await probe;
  assert.equal(resolved.id, 2);
  assert.equal(fetchCount, 1);
});

test('a shorter waiter times out with timedOut and the latest TorrServer status', async () => {
  const resolver = createTorrServerResolver({
    internalUrl: 'http://127.0.0.1:8090',
    requestTimeoutMs: 20,
    pollIntervalMs: 5,
    resolveTimeoutMs: 60,
    fetchImpl: async () =>
      jsonResponse({
        file_stats: [],
        active_peers: 2,
        total_peers: 5,
        connected_seeders: 1
      }),
    logger: silentLogger()
  });
  const hash = 'a'.repeat(40);
  const long = resolver.resolveFileIdWithStatus(hash, 'Movie.mkv', {
    timeoutMs: 60
  });
  const short = await resolver.resolveFileIdWithStatus(hash, 'Movie.mkv', {
    timeoutMs: 20
  });
  assert.equal(short.id, null);
  assert.equal(short.timedOut, true);
  assert.equal(short.status.active_peers, 2);
  assert.equal(short.status.file_stats.length, 0);
  const longResult = await long;
  assert.equal(longResult.id, null);
});

test('a longer resolve request extends an already-running shorter shared job', async () => {
  let time = 0;
  const resolver = createTorrServerResolver({
    internalUrl: 'http://127.0.0.1:8090',
    requestTimeoutMs: 500,
    pollIntervalMs: 10,
    resolveTimeoutMs: 30,
    now: () => time,
    sleep: async (ms) => {
      time += ms;
    },
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(init.body);
      if (payload.action !== 'get') return jsonResponse({ status: 'ok' });
      if (time >= 80) {
        return jsonResponse({
          file_stats: FILES,
          active_peers: 2,
          total_peers: 5,
          connected_seeders: 1
        });
      }
      return jsonResponse({
        file_stats: [],
        active_peers: 2,
        total_peers: 5,
        connected_seeders: 1
      });
    },
    logger: silentLogger()
  });
  const hash = 'a'.repeat(40);
  const short = resolver.resolveFileIdWithStatus(hash, '', {
    timeoutMs: 30
  });
  const long = resolver.resolveFileIdWithStatus(hash, '', {
    timeoutMs: 120
  });
  const shortResult = await short;
  assert.equal(shortResult.id, null);
  const longResult = await long;
  assert.equal(longResult.id, 2);
});

test('hasCachedFileStats reflects cached metadata for a resolved torrent', async () => {
  const resolver = makeResolver(async () =>
    jsonResponse({ file_stats: FILES, active_peers: 2 })
  );
  const hash = 'a'.repeat(40);
  assert.equal(resolver.hasCachedFileStats(hash), false);
  await resolver.resolveFileIdWithStatus(
    hash,
    'Harry.Potter.und.der.Halbblutprinz.2009.2160p.HDR.mkv'
  );
  assert.equal(resolver.hasCachedFileStats(hash), true);
  assert.equal(resolver.hasCachedFileStats('b'.repeat(40)), false);
});

test('resolveFileId keeps a pending status when a deadline-capped poll times out', async () => {
  let time = 0;
  let getCount = 0;
  const resolver = makeResolver(
    async (_url, init) => {
      const payload = JSON.parse(init.body);
      if (payload.action === 'add') return jsonResponse({ status: 'ok' });
      getCount += 1;
      if (getCount === 1) {
        return jsonResponse({ error: 'not found' }, { status: 404 });
      }
      if (getCount === 2) {
        return jsonResponse({
          file_stats: [],
          active_peers: 0,
          total_peers: 3,
          connected_seeders: 0
        });
      }
      const abort = new Error('aborted');
      abort.name = 'AbortError';
      throw abort;
    },
    {
      resolveTimeoutMs: 50,
      requestTimeoutMs: 100,
      pollIntervalMs: 10,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      }
    }
  );

  const result = await resolver.resolveFileIdWithStatus(
    'a'.repeat(40),
    'Movie.mkv'
  );
  assert.equal(result.id, null);
  assert.equal(result.status.total_peers, 3);
  assert.equal(result.timedOut, true);
});

test('resolveFileId marks a deadline timeout with no status as timedOut', async () => {
  let time = 0;
  let getCount = 0;
  const resolver = makeResolver(
    async (_url, init) => {
      const payload = JSON.parse(init.body);
      if (payload.action === 'add') return jsonResponse({ status: 'ok' });
      getCount += 1;
      if (getCount <= 2) {
        return jsonResponse({ error: 'not found' }, { status: 404 });
      }
      const abort = new Error('aborted');
      abort.name = 'AbortError';
      throw abort;
    },
    {
      resolveTimeoutMs: 60,
      requestTimeoutMs: 100,
      pollIntervalMs: 10,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      }
    }
  );

  const result = await resolver.resolveFileIdWithStatus(
    'a'.repeat(40),
    'Movie.mkv'
  );
  assert.equal(result.id, null);
  assert.equal(result.status, null);
  assert.equal(result.timedOut, true);
});

test('resolveFileId propagates early poll timeouts as transport failures', async () => {
  let time = 0;
  let getCount = 0;
  const resolver = makeResolver(
    async (_url, init) => {
      const payload = JSON.parse(init.body);
      if (payload.action === 'add') return jsonResponse({ status: 'ok' });
      getCount += 1;
      if (getCount === 1) {
        return jsonResponse({ error: 'not found' }, { status: 404 });
      }
      const abort = new Error('aborted');
      abort.name = 'AbortError';
      throw abort;
    },
    {
      resolveTimeoutMs: 500,
      requestTimeoutMs: 50,
      pollIntervalMs: 10,
      now: () => time,
      sleep: async (ms) => {
        time += ms;
      }
    }
  );

  await assert.rejects(
    () => resolver.resolveFileIdWithStatus('a'.repeat(40), 'Movie.mkv'),
    /Request timed out/
  );
});

test('rememberTrackers turns subsequent missing-torrent adds into a tracker magnet', async () => {
  const hash = 'd2f01619075ae960729b61c0445c97f62630fcd4';
  const calls = [];
  let getCount = 0;
  const resolver = makeResolver(async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    if (body.action === 'get') {
      getCount += 1;
      if (getCount === 1) {
        return jsonResponse({ error: 'missing' }, { status: 404 });
      }
      return jsonResponse({ file_stats: FILES });
    }
    return jsonResponse({ status: 'ok' });
  });
  assert.equal(
    resolver.rememberTrackers(hash, [
      'udp://tracker.opentrackr.org:1337/announce',
      'https://bt.example/ann?x=1&y=2'
    ]),
    2
  );
  const result = await resolver.resolveFileIdWithStatus(
    hash,
    'Harry.Potter.und.der.Halbblutprinz.2009.2160p.HDR.mkv'
  );
  assert.equal(result.id, 2);
  const add = calls.find((call) => call.action === 'add');
  assert.ok(add.link.startsWith(`magnet:?xt=urn:btih:${hash}&tr=`));
  assert.ok(
    add.link.includes(
      encodeURIComponent('udp://tracker.opentrackr.org:1337/announce')
    )
  );
});

test('dropTorrent posts action drop and swallows failures', async () => {
  const calls = [];
  const resolver = makeResolver(async (_url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body);
    return jsonResponse({ status: 'ok' });
  });
  const hash = 'a'.repeat(40);
  assert.equal(await resolver.dropTorrent(hash), true);
  assert.deepEqual(calls[0], { action: 'drop', hash });
  assert.equal(await resolver.dropTorrent('not-a-hash'), false);

  const failing = makeResolver(async () => {
    throw new Error('network down');
  });
  assert.equal(await failing.dropTorrent(hash), false);
});

test('resolveFileIdWithStatus abort signal stops metadata polling and returns aborted', async () => {
  const hash = 'b'.repeat(40);
  let calls = 0;
  const resolver = makeResolver(
    async () => {
      calls += 1;
      return jsonResponse({
        file_stats: [],
        active_peers: 0,
        total_peers: 1,
        connected_seeders: 0
      });
    },
    { resolveTimeoutMs: 500, pollIntervalMs: 5, requestTimeoutMs: 100 }
  );
  const controller = new AbortController();
  const pending = resolver.resolveFileIdWithStatus(hash, 'Movie.mkv', {
    timeoutMs: 500,
    signal: controller.signal
  });
  await new Promise((resolve) => setTimeout(resolve, 25));
  controller.abort();
  const result = await pending;
  assert.equal(result.id, null);
  assert.equal(result.aborted, true);
  const callsAfterAbort = calls;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, callsAfterAbort);
});

test('aborting a short waiter keeps an extended waiter on the same shared job', async () => {
  const hash = 'c'.repeat(40);
  const filename = 'Movie.mkv';
  let calls = 0;
  let getCount = 0;
  let adds = 0;
  const resolver = makeResolver(
    async (_url, init) => {
      calls += 1;
      const payload = JSON.parse(init.body);
      if (payload.action === 'add') {
        adds += 1;
        return jsonResponse({ status: 'ok' });
      }
      if (payload.action === 'drop') return jsonResponse({ status: 'ok' });
      getCount += 1;
      if (getCount === 1) {
        return jsonResponse({ error: 'missing' }, { status: 404 });
      }
      if (getCount < 5) {
        return jsonResponse({
          file_stats: [],
          active_peers: 1,
          total_peers: 2,
          connected_seeders: 0
        });
      }
      return jsonResponse({ file_stats: FILES });
    },
    { resolveTimeoutMs: 200, pollIntervalMs: 5, requestTimeoutMs: 100 }
  );
  const shortController = new AbortController();
  const short = resolver.resolveFileIdWithStatus(hash, filename, {
    timeoutMs: 150,
    signal: shortController.signal
  });
  const long = resolver.resolveFileIdWithStatus(hash, filename, {
    timeoutMs: 250
  });
  setTimeout(() => shortController.abort(), 15);
  const shortResult = await short;
  assert.equal(shortResult.aborted, true);
  const longResult = await long;
  assert.equal(longResult.id, 2);
  assert.equal(adds, 1);
  assert.ok(calls >= 5);
});


test('tracker state persists and reloads into magnet adds after resolver restart', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moisa-trackers-'));
  const statePath = path.join(dir, 'trackers.json');
  const hash = 'c'.repeat(40);
  const now = () => 1000;
  const first = makeResolver(async () => jsonResponse({ status: 'ok' }), {
    trackerStatePath: statePath,
    now
  });
  assert.equal(
    first.rememberTrackers(hash, [
      'udp://tracker.opentrackr.org:1337/announce'
    ]),
    1
  );
  assert.equal(fs.statSync(statePath).mode & 0o777, 0o600);
  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(saved.entries.length, 1);
  assert.equal(saved.entries[0].hash, hash);

  const calls = [];
  let getCount = 0;
  const second = makeResolver(
    async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (body.action === 'get') {
        getCount += 1;
        return getCount === 1
          ? jsonResponse({ error: 'missing' }, { status: 404 })
          : jsonResponse({ file_stats: FILES });
      }
      return jsonResponse({ status: 'ok' });
    },
    { trackerStatePath: statePath, now: () => 2000 }
  );
  const result = await second.resolveFileIdWithStatus(
    hash,
    'Harry.Potter.und.der.Halbblutprinz.2009.2160p.HDR.mkv'
  );
  assert.equal(result.id, 2);
  const add = calls.find((call) => call.action === 'add');
  assert.ok(add.link.startsWith(`magnet:?xt=urn:btih:${hash}&tr=`));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('rememberTrackersMany applies a batch with a single persisted state update', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moisa-trackers-batch-'));
  const statePath = path.join(dir, 'trackers.json');
  const resolver = makeResolver(async () => jsonResponse({ status: 'ok' }), {
    trackerStatePath: statePath,
    now: () => 1000
  });
  assert.equal(
    resolver.rememberTrackersMany([
      {
        infoHash: 'd'.repeat(40),
        trackers: ['udp://tracker.opentrackr.org:1337/announce']
      },
      {
        infoHash: 'e'.repeat(40),
        trackers: ['https://bt.example/ann']
      }
    ]),
    2
  );
  const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(saved.entries.length, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('tracker state load prunes malformed/expired entries, merges duplicates and caps size', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moisa-trackers-load-'));
  const statePath = path.join(dir, 'trackers.json');
  const hashA = '1'.repeat(40);
  const hashB = '2'.repeat(40);
  const hashC = '3'.repeat(40);
  const hashD = '4'.repeat(40);
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      version: 1,
      entries: [
        {
          hash: hashA,
          trackers: ['udp://tracker.a.example:80/announce'],
          expiresAt: 100000
        },
        {
          hash: hashA,
          trackers: ['https://tracker.b.example/announce'],
          expiresAt: 200000
        },
        {
          hash: hashB,
          trackers: ['udp://tracker.expired.example:80/announce'],
          expiresAt: 1000
        },
        { hash: 'bad-hash', trackers: ['udp://x.example:80/a'], expiresAt: 100000 },
        { hash: hashC, trackers: '', expiresAt: 100000 }
      ]
    })
  );
  const resolver = makeResolver(
    async () => jsonResponse({ status: 'ok' }),
    {
      trackerStatePath: statePath,
      trackerCacheTtlMs: 500000,
      trackerCacheMaxEntries: 2,
      now: () => 5000
    }
  );
  resolver.rememberTrackers(hashD, ['udp://tracker.d.example:80/announce']);
  const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(raw.entries.length, 2);
  const a = raw.entries.find((entry) => entry.hash === hashA);
  assert.deepEqual(a.trackers, [
    'udp://tracker.a.example:80/announce',
    'https://tracker.b.example/announce'
  ]);
  assert.ok(raw.entries.some((entry) => entry.hash === hashD));
  assert.equal(fs.readdirSync(dir).some((name) => name.includes('.tmp.')), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('tracker cache with zero TTL is not persisted or inserted', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moisa-trackers-zero-'));
  const statePath = path.join(dir, 'trackers.json');
  const calls = [];
  let getCount = 0;
  const resolver = makeResolver(
    async (_url, init) => {
      const body = JSON.parse(init.body);
      calls.push(body);
      if (body.action === 'get') {
        getCount += 1;
        return getCount === 1
          ? jsonResponse({ error: 'missing' }, { status: 404 })
          : jsonResponse({ file_stats: FILES });
      }
      return jsonResponse({ status: 'ok' });
    },
    { trackerStatePath: statePath, trackerCacheTtlMs: 0 }
  );
  const hash = '5'.repeat(40);
  assert.equal(
    resolver.rememberTrackers(hash, ['udp://tracker.x.example:80/a']),
    1
  );
  assert.equal(fs.existsSync(statePath), false);
  await resolver.resolveFileIdWithStatus(hash, 'test.mkv');
  const add = calls.find((call) => call.action === 'add');
  assert.equal(add.link, hash);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('whenResolvingIdle fires after an in-flight resolve job finishes', async () => {
  let release;
  const hash = 'c'.repeat(40);
  const resolver = createTorrServerResolver({
    internalUrl: 'http://127.0.0.1:8090',
    requestTimeoutMs: 500,
    pollIntervalMs: 10,
    resolveTimeoutMs: 200,
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(init.body);
      if (payload.action === 'get') {
        return new Promise((resolve) => {
          release = () =>
            resolve(
              jsonResponse({
                file_stats: [{ id: 1, path: 'Movie.mkv' }],
                active_peers: 2,
                total_peers: 5,
                connected_seeders: 1
              })
            );
        });
      }
      return jsonResponse({ status: 'ok' });
    },
    logger: silentLogger()
  });
  const long = resolver.resolveFileIdWithStatus(hash, 'Movie.mkv', {
    timeoutMs: 400
  });
  const short = await resolver.resolveFileIdWithStatus(hash, 'Movie.mkv', {
    timeoutMs: 20
  });
  assert.equal(short.timedOut, true);
  assert.equal(resolver.isResolvingHash(hash), true);
  let idle = false;
  const wait = new Promise((resolve) => {
    const deferred = resolver.whenResolvingIdle(hash, () => {
      idle = true;
      resolve();
    });
    assert.equal(deferred, true);
  });
  release();
  await long;
  await wait;
  assert.equal(idle, true);
  assert.equal(resolver.isResolvingHash(hash), false);
});

test('a last waiter timing out cancels its shared resolve job', async () => {
  const hash = 'd'.repeat(40);
  const resolver = createTorrServerResolver({
    internalUrl: 'http://127.0.0.1:8090',
    requestTimeoutMs: 500,
    pollIntervalMs: 10,
    resolveTimeoutMs: 500,
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(init.body);
      if (payload.action === 'get') {
        return new Promise((resolve) => {
          // Never resolves metadata; the job should be cancelled on timeout.
          void resolve;
        });
      }
      return jsonResponse({ status: 'ok' });
    },
    logger: silentLogger()
  });
  const result = await resolver.resolveFileIdWithStatus(hash, 'Movie.mkv', {
    timeoutMs: 25
  });
  assert.equal(result.timedOut, true);
  assert.equal(resolver.isResolvingHash(hash), false);
});
