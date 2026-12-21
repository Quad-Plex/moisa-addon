'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const {
  FFPROBE_ARGS,
  buildFfprobeArgs,
  codecCacheKey,
  createCodecProbe,
  inferBitDepth,
  normalizeLayout,
  parseFfprobeOutput
} = require('../src/services/codecProbe');
const { silentLogger } = require('./helpers');

const HASH = 'b3b549fe0096f613d668813987702a6a9177e034';

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killedWith = null;
  child.kill = (signal) => {
    child.killedWith = signal;
  };
  return child;
}

function makeSpawnController() {
  const calls = [];
  const children = [];
  const spawnImpl = (command, args, options) => {
    const child = fakeChild();
    calls.push({ command, args, options });
    children.push(child);
    return child;
  };
  return { calls, children, spawnImpl };
}

function ffprobeJson(streams) {
  return JSON.stringify({ streams });
}

function finishChild(child, streams) {
  child.stdout.emit('data', ffprobeJson(streams));
  child.emit('close', 0, null);
}

test('parseFfprobeOutput extracts video and audio codec details', () => {
  const parsed = parseFfprobeOutput(
    ffprobeJson([
      { codec_type: 'video', codec_name: 'av1', profile: 'Main', width: 3840, height: 2160, pix_fmt: 'yuv420p10le' },
      { codec_type: 'audio', codec_name: 'opus', channels: 8, channel_layout: '7.1' },
      { codec_type: 'audio', codec_name: 'opus', channels: 6, channel_layout: '5.1' },
      { codec_type: 'audio', codec_name: 'aac', channels: 2, channel_layout: 'stereo' },
      { codec_type: 'audio', codec_name: 'opus', channels: 8, channel_layout: '7.1' },
      { codec_type: 'subtitle', codec_name: 'hdmv_pgs_subtitle' }
    ])
  );
  assert.deepEqual(parsed, {
    video: {
      codec: 'av1',
      profile: 'Main',
      width: 3840,
      height: 2160,
      bitDepth: 10
    },
    audio: [
      { codec: 'opus', profile: '', channels: 8, layout: '7.1', language: '' },
      { codec: 'opus', profile: '', channels: 6, layout: '5.1', language: '' },
      { codec: 'aac', profile: '', channels: 2, layout: '2.0', language: '' }
    ]
  });
  assert.equal(parseFfprobeOutput('not json'), null);
  assert.equal(parseFfprobeOutput(JSON.stringify({ streams: [] })), null);
});

test('parseFfprobeOutput records audio language tags and dedupes by codec+layout+language', () => {
  assert.ok(
    FFPROBE_ARGS.some((arg) => arg.includes('stream_tags=language')),
    'ffprobe should request audio language tags'
  );
  const parsed = parseFfprobeOutput(
    ffprobeJson([
      { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 },
      {
        codec_type: 'audio',
        codec_name: 'ac3',
        channels: 6,
        channel_layout: '5.1',
        tags: { language: 'por' }
      },
      {
        codec_type: 'audio',
        codec_name: 'ac3',
        channels: 6,
        channel_layout: '5.1',
        tags: { language: 'fra' }
      },
      {
        codec_type: 'audio',
        codec_name: 'ac3',
        channels: 6,
        channel_layout: '5.1',
        tags: { language: 'POR' }
      },
      {
        codec_type: 'audio',
        codec_name: 'aac',
        channels: 2,
        channel_layout: 'stereo',
        tags: { language: 'und' }
      }
    ])
  );
  assert.deepEqual(parsed.audio, [
    { codec: 'ac3', profile: '', channels: 6, layout: '5.1', language: 'por' },
    { codec: 'ac3', profile: '', channels: 6, layout: '5.1', language: 'fra' },
    { codec: 'aac', profile: '', channels: 2, layout: '2.0', language: '' }
  ]);
});

test('parseFfprobeOutput bounds and deduplicates audio streams', () => {
  const streams = [
    { codec_type: 'video', codec_name: 'hevc', width: 1920, height: 1080, pix_fmt: 'yuv420p' }
  ];
  for (let i = 0; i < 70; i += 1) {
    streams.push({
      codec_type: 'audio',
      codec_name: 'aac',
      channels: 2,
      channel_layout: `${i}.0`
    });
  }
  const parsed = parseFfprobeOutput(ffprobeJson(streams));
  assert.equal(parsed.audio.length, 64);
  assert.equal(parsed.audio[0].layout, '0.0');
  assert.equal(parsed.audio[63].layout, '63.0');
});

test('parseFfprobeOutput keeps a German track late in a many-audio-track remux', () => {
  const streams = [
    { codec_type: 'video', codec_name: 'hevc', width: 3840, height: 2160, pix_fmt: 'yuv420p10le' }
  ];
  for (let i = 0; i < 20; i += 1) {
    streams.push({
      codec_type: 'audio',
      codec_name: 'ac3',
      channels: 6,
      channel_layout: `${i + 1}.1`,
      tags: { language: i === 19 ? 'ger' : 'rus' }
    });
  }
  const parsed = parseFfprobeOutput(ffprobeJson(streams));
  assert.equal(parsed.audio.length, 20);
  assert.equal(parsed.audio[19].language, 'ger');
  assert.equal(parsed.audio[19].layout, '20.1');
});

test('inferBitDepth and normalizeLayout handle common ffprobe formats', () => {
  assert.equal(inferBitDepth({ pix_fmt: 'yuv420p10le' }), 10);
  assert.equal(inferBitDepth({ pix_fmt: 'yuv420p' }), 8);
  assert.equal(inferBitDepth({ pix_fmt: 'p010le' }), 10);
  assert.equal(inferBitDepth({ pix_fmt: 'p016le' }), 16);
  assert.equal(inferBitDepth({ pix_fmt: 'yuv420p12le' }), 12);
  assert.equal(inferBitDepth({ pix_fmt: 'yuv420p9le' }), 9);
  assert.equal(inferBitDepth({ bits_per_raw_sample: '10', pix_fmt: 'yuv420p' }), 10);
  assert.equal(inferBitDepth({ pix_fmt: 'weirdfmt' }), null);
  assert.equal(inferBitDepth({}), null);
  assert.equal(normalizeLayout('stereo', 2), '2.0');
  assert.equal(normalizeLayout('mono', 1), '1.0');
  assert.equal(normalizeLayout('5.1(side)', 6), '5.1');
  assert.equal(normalizeLayout('7.1.4', 8), '7.1.4');
  assert.equal(normalizeLayout('5.1.2', 8), '5.1.2');
  assert.equal(normalizeLayout('', 6), '6ch');
});

test('parseFfprobeOutput marks the default audio track and buildFfprobeArgs is configurable', () => {
  assert.ok(
    FFPROBE_ARGS.some((arg) => arg.includes('stream_disposition=default')),
    'ffprobe should request the default disposition'
  );
  assert.deepEqual(buildFfprobeArgs({ probeSize: '5M', analyzeDuration: '10M' }), [
    '-v',
    'error',
    '-probesize',
    '5M',
    '-analyzeduration',
    '10M',
    '-show_entries',
    'stream=codec_type,codec_name,profile,width,height,pix_fmt,bits_per_raw_sample,channels,channel_layout:stream_tags=language:stream_disposition=default',
    '-of',
    'json'
  ]);
  const parsed = parseFfprobeOutput(
    ffprobeJson([
      {
        codec_type: 'audio',
        codec_name: 'dts',
        channels: 6,
        channel_layout: '5.1(side)',
        tags: { language: 'ger' },
        disposition: { default: 1 }
      },
      {
        codec_type: 'audio',
        codec_name: 'dts',
        channels: 8,
        channel_layout: '7.1',
        tags: { language: 'eng' },
        disposition: { default: 0 }
      }
    ])
  );
  assert.deepEqual(parsed.audio, [
    { codec: 'dts', profile: '', channels: 6, layout: '5.1', language: 'ger', default: true },
    { codec: 'dts', profile: '', channels: 8, layout: '7.1', language: 'eng' }
  ]);
});

test('probeCandidates resolves metadata, invokes ffprobe with probe endpoint and caches result', async () => {
  const { calls, children, spawnImpl } = makeSpawnController();
  const resolverCalls = [];
  const probe = createCodecProbe({
    internalUrl: 'http://127.0.0.1:8090/',
    ffprobePath: '/usr/bin/ffprobe',
    timeoutMs: 1000,
    metadataTimeoutMs: 1234,
    spawnImpl,
    torrServer: {
      resolveFileIdWithStatus: async (hash, filename, options) => {
        resolverCalls.push({ hash, filename, options });
        return { id: 2, status: null };
      }
    },
    logger: silentLogger(),
    now: () => 1000
  });

  const firstPromise = probe.probeCandidates(
    [{ infoHash: HASH.toUpperCase(), filename: 'Movie.mkv' }],
    { waitMs: 1000 }
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(children.length, 1);
  const spawnCall = calls[0];
  assert.equal(spawnCall.command, '/usr/bin/ffprobe');
  assert.equal(
    spawnCall.args[spawnCall.args.length - 1],
    `http://127.0.0.1:8090/stream/probe.mkv?link=${HASH}&index=2&play&probe`
  );
  assert.deepEqual(Object.keys(spawnCall.options.env), ['PATH']);
  assert.deepEqual(resolverCalls, [
    { hash: HASH, filename: 'Movie.mkv', options: { timeoutMs: 1234 } }
  ]);
  finishChild(children[0], [
    { codec_type: 'video', codec_name: 'hevc', width: 1920, height: 1080, pix_fmt: 'yuv420p10le' },
    { codec_type: 'audio', codec_name: 'ac3', channels: 6, channel_layout: '5.1' }
  ]);
  const results = await firstPromise;
  const result = results.get(codecCacheKey(HASH, 'Movie.mkv'));
  assert.equal(result.status, 'ok');
  assert.equal(result.video.codec, 'hevc');
  assert.deepEqual(result.audio, [
    { codec: 'ac3', profile: '', channels: 6, layout: '5.1', language: '' }
  ]);

  const cached = await probe.probeCandidates(
    [{ infoHash: HASH, filename: 'Movie.mkv' }],
    { waitMs: 1000 }
  );
  assert.equal(cached.get(codecCacheKey(HASH, 'Movie.mkv')), result);
  assert.equal(children.length, 1);
  assert.equal(resolverCalls.length, 1);
});

test('probeCandidates returns pending after wait while background probe fills cache', async () => {
  const { children, spawnImpl } = makeSpawnController();
  const probe = createCodecProbe({
    internalUrl: 'http://127.0.0.1:8090',
    spawnImpl,
    torrServer: { resolveFileIdWithStatus: async () => ({ id: 1 }) },
    logger: silentLogger()
  });
  const candidate = { infoHash: HASH, filename: 'Slow.mkv' };
  const key = codecCacheKey(HASH, 'Slow.mkv');

  const immediate = await probe.probeCandidates([candidate], { waitMs: 1 });
  assert.deepEqual(immediate.get(key), { status: 'pending' });
  assert.equal(children.length, 1);

  finishChild(children[0], [
    { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, pix_fmt: 'yuv420p' }
  ]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(immediate.get(key), { status: 'pending' });
  const later = await probe.probeCandidates([candidate], { waitMs: 0 });
  assert.equal(later.get(key).status, 'ok');
  assert.equal(later.get(key).video.codec, 'h264');
  assert.equal(children.length, 1);
});

test('probeCandidates caches short failures and expiry, and handles metadata timeout', async () => {
  let clock = 1000;
  const spawned = [];
  const probe = createCodecProbe({
    internalUrl: 'http://127.0.0.1:8090',
    spawnImpl: () => {
      const child = fakeChild();
      spawned.push(child);
      return child;
    },
    torrServer: {
      resolveFileIdWithStatus: async (hash, filename) => {
        if (filename === 'Dead.mkv') return { id: null, status: null };
        return { id: 1 };
      }
    },
    failureTtlMs: 5000,
    logger: silentLogger(),
    now: () => clock
  });

  const dead = await probe.probeCandidates(
    [{ infoHash: HASH, filename: 'Dead.mkv' }],
    { waitMs: 1000 }
  );
  assert.deepEqual(dead.get(codecCacheKey(HASH, 'Dead.mkv')), {
    status: 'pending',
    reason: 'metadata_pending'
  });
  assert.equal(spawned.length, 0);

  const badPromise = probe.probeCandidates(
    [{ infoHash: 'b'.repeat(40), filename: 'Bad.mkv' }],
    { waitMs: 1000 }
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(spawned.length, 1);
  spawned[0].emit('error', new Error('ENOENT'));
  const bad = await badPromise;
  assert.deepEqual(bad.get(codecCacheKey('b'.repeat(40), 'Bad.mkv')), {
    status: 'failed',
    reason: 'spawn_error'
  });

  const cachedDead = await probe.probeCandidates(
    [{ infoHash: HASH, filename: 'Dead.mkv' }],
    { waitMs: 1000 }
  );
  assert.equal(cachedDead.get(codecCacheKey(HASH, 'Dead.mkv')).reason, 'metadata_pending');

  clock += 5001;
  const retriedPromise = probe.probeCandidates(
    [{ infoHash: HASH, filename: 'Dead.mkv' }],
    { waitMs: 1000 }
  );
  const retried = await retriedPromise;
  assert.equal(retried.get(codecCacheKey(HASH, 'Dead.mkv')).reason, 'metadata_pending');
});

test('probeCandidates caches metadata-pending briefly, exposes cached results and version', async () => {
  let clock = 1000;
  let calls = 0;
  const probe = createCodecProbe({
    internalUrl: 'http://127.0.0.1:8090',
    spawnImpl: () => fakeChild(),
    pendingTtlMs: 25,
    torrServer: {
      resolveFileIdWithStatus: async () => {
        calls += 1;
        return { id: null, status: { file_stats: [] } };
      }
    },
    logger: silentLogger(),
    now: () => clock
  });
  const first = await probe.probeCandidates(
    [{ infoHash: HASH, filename: 'Slow.mkv' }],
    { waitMs: 1000 }
  );
  assert.equal(first.get(codecCacheKey(HASH, 'Slow.mkv')).status, 'pending');
  assert.equal(first.get(codecCacheKey(HASH, 'Slow.mkv')).reason, 'metadata_pending');
  assert.equal(probe.getCachedResult(HASH, 'Slow.mkv').status, 'pending');
  const version = probe.getVersion();
  assert.ok(version > 0);

  // Cached pending result is reused until its short TTL expires.
  const cached = await probe.probeCandidates(
    [{ infoHash: HASH, filename: 'Slow.mkv' }],
    { waitMs: 1000 }
  );
  assert.equal(cached.get(codecCacheKey(HASH, 'Slow.mkv')).status, 'pending');
  assert.equal(calls, 1);

  clock += 26;
  await probe.probeCandidates(
    [{ infoHash: HASH, filename: 'Slow.mkv' }],
    { waitMs: 1000 }
  );
  assert.equal(calls, 2);
  assert.ok(probe.getVersion() > version);
});

test('probeCandidates runs at most concurrency probes and skips queue overflow', async () => {
  let active = 0;
  let maxActive = 0;
  const children = [];
  const probe = createCodecProbe({
    internalUrl: 'http://127.0.0.1:8090',
    concurrency: 2,
    queueLimit: 2,
    spawnImpl: () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      const child = fakeChild();
      child.on('close', () => {
        active -= 1;
      });
      children.push(child);
      return child;
    },
    torrServer: { resolveFileIdWithStatus: async () => ({ id: 1 }) },
    logger: silentLogger()
  });
  const candidates = ['a', 'b', 'c', 'd', 'e'].map((name) => ({
    infoHash: (name.repeat(40).slice(0, 40)),
    filename: `${name}.mkv`
  }));
  const batchPromise = probe.probeCandidates(candidates, { waitMs: 5 });
  await new Promise((resolve) => setImmediate(resolve));
  const pending = await batchPromise;
  assert.deepEqual(pending.get(codecCacheKey(candidates[4].infoHash, 'e.mkv')), {
    status: 'pending',
    reason: 'queue_full'
  });

  while (children.length > 0 && active > 0) {
    const child = children.shift();
    finishChild(child, [
      { codec_type: 'video', codec_name: 'hevc', width: 1920, height: 1080 }
    ]);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(maxActive <= 2);
});

test('probeCandidates kills timed-out ffprobe and caches failure', async () => {
  const children = [];
  const probe = createCodecProbe({
    internalUrl: 'http://127.0.0.1:8090',
    timeoutMs: 15,
    spawnImpl: () => {
      const child = fakeChild();
      children.push(child);
      return child;
    },
    torrServer: { resolveFileIdWithStatus: async () => ({ id: 1 }) },
    logger: silentLogger()
  });
  const result = await probe.probeCandidates(
    [{ infoHash: HASH, filename: 'Hang.mkv' }],
    { waitMs: 100 }
  );
  assert.deepEqual(result.get(codecCacheKey(HASH, 'Hang.mkv')), {
    status: 'failed',
    reason: 'timeout'
  });
  assert.equal(children[0].killedWith, 'SIGKILL');
});

test('probeCandidates skips enqueue when requested and returns cached results only', async () => {
  let spawned = 0;
  const probe = createCodecProbe({
    internalUrl: 'http://127.0.0.1:8090',
    spawnImpl: () => {
      spawned += 1;
      return fakeChild();
    },
    torrServer: { resolveFileIdWithStatus: async () => ({ id: 1 }) },
    logger: silentLogger()
  });
  const results = await probe.probeCandidates(
    [{ infoHash: HASH, filename: 'Movie.mkv' }],
    { waitMs: 100, enqueue: false }
  );
  assert.deepEqual(results.get(codecCacheKey(HASH, 'Movie.mkv')), { status: 'pending' });
  assert.equal(spawned, 0);
});


test('foreground probe gets a reserved slot ahead of queued background jobs despite queue_full', async () => {
  const spawnedUrls = [];
  const children = [];
  const probe = createCodecProbe({
    internalUrl: 'http://127.0.0.1:8090',
    concurrency: 2,
    queueLimit: 2,
    spawnImpl: (_command, args) => {
      spawnedUrls.push(args[args.length - 1]);
      const child = fakeChild();
      children.push(child);
      return child;
    },
    torrServer: { resolveFileIdWithStatus: async () => ({ id: 1 }) },
    logger: silentLogger()
  });
  const bg = ['1', '2', '3', '4'].map((n) => ({
    infoHash: n.repeat(40),
    filename: `bg${n}.mkv`
  }));
  const bgResult = await probe.probeCandidates(bg, { waitMs: 0 });
  assert.equal(bgResult.get(codecCacheKey('4'.repeat(40), 'bg4.mkv')).reason, 'queue_full');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(children.length, 1);

  const topHash = 'f'.repeat(40);
  const topPromise = probe.probeCandidates(
    [{ infoHash: topHash, filename: 'Top.mkv' }],
    { waitMs: 1000 }
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(children.length, 2);
  assert.match(spawnedUrls[1], new RegExp(`link=${topHash}`));

  const topChild = children.splice(1, 1)[0];
  finishChild(topChild, [
    { codec_type: 'video', codec_name: 'hevc', width: 1920, height: 1080 }
  ]);
  const top = await topPromise;
  assert.equal(top.get(codecCacheKey(topHash, 'Top.mkv')).status, 'ok');

  // Drain remaining fake children so background jobs do not linger.
  for (let guard = 0; guard < 20; guard += 1) {
    if (children.length === 0) {
      await new Promise((resolve) => setImmediate(resolve));
      if (children.length === 0) break;
    }
    const child = children.shift();
    finishChild(child, [
      { codec_type: 'video', codec_name: 'hevc', width: 1920, height: 1080 }
    ]);
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(children.length, 0);
});

test('runFfprobe failure branches map to failed reasons', async () => {
  const cases = [
    {
      name: 'output_too_large',
      trigger: (child) => child.stdout.emit('data', Buffer.alloc(512 * 1024 + 1)),
      expected: { status: 'failed', reason: 'output_too_large' },
      killedWith: 'SIGKILL'
    },
    {
      name: 'ffprobe_failed',
      trigger: (child) => child.emit('close', 1, null),
      expected: { status: 'failed', reason: 'ffprobe_failed' }
    },
    {
      name: 'killed',
      trigger: (child) => child.emit('close', null, 'SIGKILL'),
      expected: { status: 'failed', reason: 'killed' }
    },
    {
      name: 'parse_error',
      trigger: (child) => {
        child.stdout.emit('data', 'not json');
        child.emit('close', 0, null);
      },
      expected: { status: 'failed', reason: 'parse_error' }
    }
  ];

  for (const [index, scenario] of cases.entries()) {
    const children = [];
    const hash = 'a'.repeat(39) + index.toString(16);
    const probe = createCodecProbe({
      internalUrl: 'http://127.0.0.1:8090',
      spawnImpl: () => {
        const child = fakeChild();
        children.push(child);
        return child;
      },
      torrServer: { resolveFileIdWithStatus: async () => ({ id: 1 }) },
      logger: silentLogger()
    });
    const promise = probe.probeCandidates(
      [{ infoHash: hash, filename: `${scenario.name}.mkv` }],
      { waitMs: 1000 }
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(children.length, 1);
    scenario.trigger(children[0]);
    if (scenario.killedWith) {
      assert.equal(children[0].killedWith, scenario.killedWith);
    }
    const result = await promise;
    assert.deepEqual(result.get(codecCacheKey(hash, `${scenario.name}.mkv`)), scenario.expected);
  }
});

test('codec cache expiry bumps getVersion so selection memoization invalidates', async () => {
  let clock = 1000;
  const { children, spawnImpl } = makeSpawnController();
  const probe = createCodecProbe({
    internalUrl: 'http://127.0.0.1:8090',
    spawnImpl,
    cacheTtlMs: 50,
    torrServer: { resolveFileIdWithStatus: async () => ({ id: 1 }) },
    logger: silentLogger(),
    now: () => clock
  });
  const first = probe.probeCandidates(
    [{ infoHash: HASH, filename: 'Movie.mkv' }],
    { waitMs: 1000 }
  );
  await new Promise((resolve) => setImmediate(resolve));
  finishChild(children[0], [
    { codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080 }
  ]);
  const result = await first;
  assert.equal(result.get(codecCacheKey(HASH, 'Movie.mkv')).status, 'ok');
  const version = probe.getVersion();
  clock += 51;
  assert.ok(probe.getVersion() > version);
  assert.equal(probe.getCachedResult(HASH, 'Movie.mkv'), null);
});

test('probeCandidates reports metadata resolution results to the resolve observer', async () => {
  const { spawnImpl } = makeSpawnController();
  const resolverResult = {
    id: null,
    status: { file_stats: [], active_peers: 0, total_peers: 3 },
    timedOut: true
  };
  const observed = [];
  const probe = createCodecProbe({
    internalUrl: 'http://127.0.0.1:8090',
    spawnImpl,
    torrServer: {
      resolveFileIdWithStatus: async () => resolverResult
    },
    logger: silentLogger(),
    now: () => 1000
  });
  probe.setResolveObserver((infoHash, filename, result) => {
    observed.push({ infoHash, filename, result });
  });

  const results = await probe.probeCandidates(
    [{ infoHash: HASH, filename: 'Movie.mkv' }],
    { waitMs: 1000 }
  );
  assert.equal(results.get(codecCacheKey(HASH, 'Movie.mkv')).status, 'pending');
  assert.deepEqual(observed, [
    { infoHash: HASH, filename: 'Movie.mkv', result: resolverResult }
  ]);

  // Per-call callbacks still work and an observer exception is contained.
  let perCall = 0;
  probe.setResolveObserver(() => {
    throw new Error('observer failure');
  });
  await probe.probeCandidates(
    [{ infoHash: 'c'.repeat(40), filename: 'Other.mkv' }],
    {
      waitMs: 1000,
      onResolveResult() {
        perCall += 1;
      }
    }
  );
  assert.equal(perCall, 1);
});
