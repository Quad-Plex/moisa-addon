'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const pkg = require('../package.json');
const {
  MANIFEST,
  buildPlayProxyUrl,
  buildStremioStreams,
  createAddon,
  effectiveMeasuredMbps,
  formatAudioLine,
  parseSeriesInfo,
  readinessReadyBytesFor
} = require('../src/addon');
const { createTorrServerResolver } = require('../src/services/torrserver');
const { silentLogger } = require('./helpers');

const HASH = 'd2f01619075ae960729b61c0445c97f62630fcd4';

function baseConfig(overrides = {}) {
  return {
    torrentioBase: 'https://torrentio.strem.fun',
    torrentioPathPrefix: '',
    torrentioTimeoutMs: 1000,
    torrentioCacheTtlMs: 0,
    torrentioCacheMaxEntries: 10,
    torrentioCacheMaxBytes: 33554432,
    torrServerUrl: 'http://127.0.0.1:8090',
    torrServerInternalUrl: 'http://127.0.0.1:8090',
    torrServerRequestTimeoutMs: 1000,
    torrServerPollIntervalMs: 10,
    torrServerResolveTimeoutMs: 50,
    selfBaseUrl: undefined,
    streamLanguages: ['ger', 'eng'],
    streamAllowUnknownLanguages: false,
    streamInferOriginalLanguage: true,
    streamLanguageFallbackOnly: false,
    streamMinSeeders: 0,
    streamQualitySeedFloors: {},
    streamHeavyRemuxMinSeeders: 0,
    streamSortKeys: ['quality', 'seeders'],
    streamTitleFilterEnabled: true,
    streamPrefetchCount: 0,
    streamPrefetchBytes: 0,
    streamReadinessPreferredGraceMs: 0,
    streamReadinessReadyResults: 1,
    streamReadinessMinBitrateMbps: 2,
    streamReadinessCodecProbeWaitMs: 0,
    maxStreams: 25,
    logLevel: 'silent',
    ...overrides
  };
}

test('manifest matches package version and exposes the logo', () => {
  assert.equal(MANIFEST.version, pkg.version);
  const addon = createAddon({
    config: baseConfig(),
    torrentio: { getStreams: async () => [] },
    torrServer: { resolveFileId: async () => null },
    logger: silentLogger()
  });
  const manifest = addon.getManifest('http://192.168.2.206:8093/');
  assert.equal(manifest.id, 'org.stremio.moisa.addon');
  assert.equal(manifest.version, pkg.version);
  assert.deepEqual(manifest.resources, ['stream']);
  assert.deepEqual(manifest.types, ['movie', 'series']);
  assert.equal(
    manifest.logo,
    'http://192.168.2.206:8093/assets/moisa-addon-icon-256.png'
  );
});

test('manifest logo honors SELF_BASE_URL over the request base', () => {
  const addon = createAddon({
    config: baseConfig({ selfBaseUrl: 'https://public.example/moisa' }),
    torrentio: { getStreams: async () => [] },
    torrServer: { resolveFileId: async () => null },
    logger: silentLogger()
  });
  assert.equal(
    addon.getManifest('http://127.0.0.1:8094/').logo,
    'https://public.example/moisa/assets/moisa-addon-icon-256.png'
  );
});

test('parseSeriesInfo reads season/episode from series ids and extra', () => {
  assert.deepEqual(parseSeriesInfo('series', 'tt123:2:5', {}), {
    season: 2,
    episode: 5
  });
  assert.deepEqual(
    parseSeriesInfo('series', 'tt123', { season: '1', episode: '3' }),
    { season: 1, episode: 3 }
  );
  assert.deepEqual(parseSeriesInfo('movie', 'tt123', { season: '1' }), {
    season: undefined,
    episode: undefined
  });
  assert.deepEqual(parseSeriesInfo('series', 'tt123', { season: 'x' }), {
    season: undefined,
    episode: undefined
  });
  assert.deepEqual(parseSeriesInfo('series', 'tt123:1:999999', {}), {
    season: 1,
    episode: undefined
  });
});

test('buildPlayProxyUrl encodes params and validates hashes', () => {
  const url = buildPlayProxyUrl({
    selfBase: 'http://192.168.2.206:8093/',
    infoHash: HASH,
    type: 'movie',
    id: 'tt123',
    filename: 'My Movie (2024).mkv',
    fileIndex: 0
  });
  assert.ok(url);
  const parsed = new URL(url);
  assert.equal(parsed.origin + parsed.pathname, 'http://192.168.2.206:8093/play');
  assert.equal(parsed.searchParams.get('infoHash'), HASH);
  assert.equal(parsed.searchParams.get('type'), 'movie');
  assert.equal(parsed.searchParams.get('id'), 'tt123');
  assert.equal(parsed.searchParams.get('filename'), 'My Movie (2024).mkv');
  assert.equal(parsed.searchParams.get('fileIndex'), '0');

  assert.equal(
    buildPlayProxyUrl({ selfBase: 'http://x', infoHash: 'bad', type: 'movie', id: 'tt1' }),
    null
  );
  assert.equal(
    buildPlayProxyUrl({ selfBase: '', infoHash: HASH, type: 'movie', id: 'tt1' }),
    null
  );
});

test('buildStremioStreams filters invalid candidates and respects maxStreams', () => {
  const logger = silentLogger();
  const streams = buildStremioStreams({
    candidates: [
      { infoHash: 'bad', name: 'bad' },
      { infoHash: HASH.toUpperCase(), name: 'Good', title: 'Good title', fileIdx: 1 },
      { infoHash: 'b'.repeat(40), behaviorHints: { filename: 'Other.mkv' } },
      { infoHash: 'c'.repeat(40), behaviorHints: { filename: 'Skipped.mkv' } }
    ],
    type: 'series',
    id: 'tt123:1:2',
    selfBase: 'http://addon.local/base',
    season: 1,
    episode: 2,
    maxStreams: 2,
    logger
  });

  assert.equal(streams.length, 2);
  assert.equal(streams[0].name, 'Good');
  assert.equal(streams[0].title, 'Good title\nAudio: ❓ Unknown');
  const firstUrl = new URL(streams[0].url);
  assert.equal(firstUrl.searchParams.get('infoHash'), HASH);
  assert.equal(firstUrl.searchParams.get('season'), '1');
  assert.equal(firstUrl.searchParams.get('episode'), '2');
  assert.equal(firstUrl.searchParams.get('fileIndex'), '1');
  assert.equal(streams[1].name, 'Moisa • Other.mkv');
  assert.equal(streams[1].title, 'Other.mkv\nAudio: ❓ Unknown');
});

test('stream titles replace Torrentio flags with detected audio-only status', () => {
  const streams = buildStremioStreams({
    candidates: [
      {
        infoHash: HASH,
        name: 'Torrentio\n4k DV | HDR',
        title:
          'Сумерки. Сага. Рассвет: Часть 1 / The Twilight Saga: Breaking Dawn - Part 1 [2011 UHD BDRemux 2160p HDR10 Dolby Vision] Dub (Пифагор) + Dub Ukr + Sub Rus Ukr Deu Pol Eng + Original Eng\n👤 44 💾 72.32 GB ⚙️ Rutracker\n🇬🇧 / 🇷🇺 / 🇩🇪 / 🇵🇱 / 🇺🇦',
        fileIdx: 0,
        behaviorHints: { filename: 'Twilight.mkv' }
      },
      {
        infoHash: 'b'.repeat(40),
        name: 'Torrentio\n4k DV | HDR',
        title:
          'Movie.2024.2160p.BluRay.Remux.Eng.Fre.Ger.Ita\n👤 15 💾 20 GB ⚙️ Example\n🇬🇧 / 🇩🇪 / 🇮🇹',
        fileIdx: 0,
        behaviorHints: { filename: 'Multi.mkv' }
      },
      {
        infoHash: 'c'.repeat(40),
        name: 'Torrentio\n1080p',
        title: 'Movie.2024.1080p.WEB-DL\n👤 30 💾 5 GB\n🇩🇪',
        fileIdx: 0,
        behaviorHints: { filename: 'German.mkv' }
      }
    ],
    type: 'movie',
    id: 'tt1324999',
    selfBase: 'http://addon.local',
    maxStreams: 10,
    logger: silentLogger()
  });

  assert.equal(streams.length, 3);
  assert.equal(
    streams[0].title,
    'Сумерки. Сага. Рассвет: Часть 1 / The Twilight Saga: Breaking Dawn - Part 1 [2011 UHD BDRemux 2160p HDR10 Dolby Vision] Dub (Пифагор) + Dub Ukr + Sub Rus Ukr Deu Pol Eng + Original Eng\n👤 44 💾 72.32 GB ⚙️ Rutracker\nAudio: 🇬🇧 English'
  );
  assert.equal(streams[0].title.includes('🇩🇪'), false);
  assert.match(streams[0].title, /Audio: 🇬🇧 English$/);

  assert.match(streams[1].title, /Audio: 🇩🇪 German \/ 🇬🇧 English$/);
  assert.match(streams[2].title, /Audio: 🇩🇪 German$/);
  assert.equal(streams[0].name, 'Torrentio\n4k DV | HDR');
});

test('formatStreamTitle compacts multi-line Comet descriptions to at most three lines', () => {
  const streams = buildStremioStreams({
    candidates: [
      {
        infoHash: HASH,
        name: 'Comet\n2160p',
        title:
          '📄 Harry.Potter.and.the.Half-Blood.Prince.2009.Eng.Fre.Ger.Ita.2160p.BluRay.Hybrid.Remux.DV.HDR.HEVC.DTS-X.7.1-SGF.mkv\n📹 hevc • DV • HDR | 🔊 DTS Lossless\n⭐ BluRay REMUX | 🏷️ SGF\n💾 66.7 GB 🔎 StremThru\n🌎/🇬🇧/🇩🇪',
        behaviorHints: { filename: 'Movie.mkv' }
      }
    ],
    type: 'movie',
    id: 'tt1',
    selfBase: 'http://host',
    maxStreams: 1,
    logger: silentLogger()
  });
  assert.equal(streams.length, 1);
  const lines = streams[0].title.split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^📄 Harry\.Potter/);
  assert.equal(
    lines[1],
    '📹 hevc • DV • HDR | 🔊 DTS Lossless | ⭐ BluRay REMUX | 🏷️ SGF | 💾 66.7 GB 🔎 StremThru'
  );
  assert.match(lines[2], /^Audio: /);
  assert.equal(streams[0].title.includes('🌎'), false);
});

test('buildStremioStreams drops overly long filenames and huge file indices', () => {
  const streams = buildStremioStreams({
    candidates: [
      {
        infoHash: HASH,
        fileIdx: 100001,
        behaviorHints: { filename: 'x'.repeat(256) }
      }
    ],
    type: 'movie',
    id: 'tt1',
    selfBase: 'http://addon.local',
    maxStreams: 5,
    logger: silentLogger()
  });
  assert.equal(streams.length, 1);
  assert.equal(new URL(streams[0].url).searchParams.has('filename'), false);
  assert.equal(new URL(streams[0].url).searchParams.has('fileIndex'), false);
});

test('buildStremioStreams keeps the basename of path-shaped filename hints', () => {
  const streams = buildStremioStreams({
    candidates: [
      {
        infoHash: HASH,
        behaviorHints: { filename: 'Season 1/Episode 01/Movie.mkv' }
      },
      {
        infoHash: HASH,
        behaviorHints: { filename: `${'d'.repeat(250)}/Movie.mkv` }
      }
    ],
    type: 'movie',
    id: 'tt1',
    selfBase: 'http://addon.local',
    maxStreams: 5,
    logger: silentLogger()
  });
  assert.equal(streams.length, 2);
  for (const stream of streams) {
    assert.equal(new URL(stream.url).searchParams.get('filename'), 'Movie.mkv');
  }
});

test('handleStream uses request base and leaves room for SELF_BASE_URL and error handling', async () => {
  let calls = 0;
  const addon = createAddon({
    config: baseConfig(),
    torrentio: {
      async getStreams({ type, id }) {
        calls += 1;
        assert.equal(type, 'movie');
        assert.equal(id, 'tt0133093');
        return [
          {
            infoHash: HASH,
            name: 'Torrentio 1080p',
            title: 'The Matrix\n👤 380 💾 18 GB ⚙️ X\n🇩🇪',
            fileIdx: 0,
            behaviorHints: { filename: 'Matrix.mkv' }
          }
        ];
      }
    },
    torrServer: { resolveFileId: async () => 1 },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt0133093',
    extra: { _base: 'http://192.168.2.206:8093' }
  });
  assert.equal(calls, 1);
  assert.equal(result.streams.length, 1);
  assert.match(result.streams[0].url, /^http:\/\/192\.168\.2\.206:8093\/play\?/);

  const invalid = await addon.handleStream({
    type: 'channel',
    id: 'x',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(invalid, { streams: [] });
  assert.equal(calls, 1);

  const selfBased = createAddon({
    config: baseConfig({ selfBaseUrl: 'https://public.example/moisa' }),
    torrentio: {
      async getStreams() {
        return [
          {
            infoHash: HASH,
            name: 'T',
            title: 'T\n🇩🇪',
            fileIdx: 0
          }
        ];
      }
    },
    torrServer: { resolveFileId: async () => 1 },
    logger: silentLogger()
  });
  const selfResult = await selfBased.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://internal.example' }
  });
  assert.match(
    selfResult.streams[0].url,
    /^https:\/\/public\.example\/moisa\/play\?/
  );

  const failing = createAddon({
    config: baseConfig(),
    torrentio: {
      async getStreams() {
        throw new Error('torrentio down');
      }
    },
    torrServer: { resolveFileId: async () => null },
    logger: silentLogger()
  });
  assert.deepEqual(
    await failing.handleStream({
      type: 'movie',
      id: 'tt1',
      extra: { _base: 'http://host' }
    }),
    { streams: [] }
  );
});

test('handleStream filters, sorts and caps candidates using stream selection config', async () => {
  const addon = createAddon({
    config: baseConfig({ maxStreams: 2 }),
    torrentio: {
      async getStreams() {
        return [
          {
            infoHash: HASH,
            name: 'ENG 4K',
            title: 'Movie.2024.2160p.WEB-DL\n👤 500\n🇬🇧',
            fileIdx: 0
          },
          {
            infoHash: 'b'.repeat(40),
            name: 'SPA 4K',
            title: 'Movie.2024.2160p.WEB-DL\n👤 999\n🇪🇸',
            fileIdx: 0
          },
          {
            infoHash: 'c'.repeat(40),
            name: 'GER 1080p',
            title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 50\n🇩🇪',
            fileIdx: 0
          },
          {
            infoHash: 'd'.repeat(40),
            name: 'GER 4K',
            title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 10\n🇩🇪',
            fileIdx: 0
          }
        ];
      }
    },
    torrServer: { resolveFileId: async () => 1 },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(
    result.streams.map((stream) => stream.name),
    ['GER 4K', 'GER 1080p']
  );
});

test('handleStream wires language order, sort keys, seeder floor, unknown policy, and empty-selection logging', async () => {
  const candidates = [
    {
      infoHash: 'a'.repeat(40),
      name: 'ENG-100',
      title: 'Movie.2024.1080p.WEB-DL\n👤 100\n🇬🇧',
      fileIdx: 0
    },
    {
      infoHash: 'b'.repeat(40),
      name: 'GER-50',
      title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 50\n🇩🇪',
      fileIdx: 0
    },
    {
      infoHash: 'c'.repeat(40),
      name: 'GER-5',
      title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 5\n🇩🇪',
      fileIdx: 0
    },
    {
      infoHash: 'd'.repeat(40),
      name: 'UNKNOWN-1000',
      title: 'Movie.2024.1080p.WEB-DL\n👤 1000',
      fileIdx: 0
    },
    {
      infoHash: 'e'.repeat(40),
      name: 'SPA-1000',
      title: 'Movie.2024.1080p.WEB-DL\n👤 1000\n🇪🇸',
      fileIdx: 0
    }
  ];
  const logger = silentLogger();
  const make = (config) =>
    createAddon({
      config: baseConfig(config),
      torrentio: { getStreams: async () => candidates },
      torrServer: { resolveFileId: async () => 1 },
      logger
    });

  const strict = await make({
    maxStreams: 2,
    streamLanguages: ['eng', 'ger'],
    streamSortKeys: ['seeders', 'quality'],
    streamMinSeeders: 10,
    streamAllowUnknownLanguages: false
  }).handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(
    strict.streams.map((stream) => stream.name),
    ['ENG-100', 'GER-50']
  );

  const withUnknown = await make({
    maxStreams: 3,
    streamLanguages: ['eng', 'ger'],
    streamSortKeys: ['seeders', 'quality'],
    streamMinSeeders: 10,
    streamAllowUnknownLanguages: true
  }).handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(
    withUnknown.streams.map((stream) => stream.name),
    ['ENG-100', 'GER-50', 'UNKNOWN-1000']
  );

  const allFilteredLogger = silentLogger();
  const allFiltered = await createAddon({
    config: baseConfig({ streamLanguages: ['ger'] }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: 'f'.repeat(40),
          name: 'SPA',
          title: 'Movie.2024.1080p\n👤 100\n🇪🇸'
        }
      ]
    },
    torrServer: { resolveFileId: async () => 1 },
    logger: allFilteredLogger
  }).handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(allFiltered, { streams: [] });
  assert.ok(
    allFilteredLogger.entries.some(
      (entry) =>
        entry[0] === 'warn' &&
        entry[1] === 'Stream selection returned no candidates' &&
        entry[2].type === 'movie' &&
        entry[2].id === 'tt1' &&
        entry[2].languageFilteredCount === 1
    )
  );
});

test('handleStream wires language fallback-only preference', async () => {
  const candidates = [
    {
      infoHash: 'a'.repeat(40),
      name: 'ENG-4K',
      title: 'Movie.2024.2160p.WEB-DL\n👤 500\n🇬🇧',
      fileIdx: 0
    },
    {
      infoHash: 'b'.repeat(40),
      name: 'GER-1080p',
      title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 50\n🇩🇪',
      fileIdx: 0
    }
  ];
  const make = (fallbackOnly) =>
    createAddon({
      config: baseConfig({ streamLanguageFallbackOnly: fallbackOnly }),
      torrentio: { getStreams: async () => candidates },
      torrServer: { resolveFileId: async () => 1 },
      logger: silentLogger()
    }).handleStream({
      type: 'movie',
      id: 'tt1',
      extra: { _base: 'http://host' }
    });

  assert.deepEqual(
    (await make(true)).streams.map((stream) => stream.name),
    ['GER-1080p']
  );
  assert.deepEqual(
    (await make(false)).streams.map((stream) => stream.name),
    ['GER-1080p', 'ENG-4K']
  );
});

test('handleStream memoizes selection for reused Torrentio arrays', async () => {
  const logger = silentLogger();
  const candidates = [
    {
      infoHash: HASH,
      name: 'T',
      title: 'Movie.2024.1080p.WEB-DL\n👤 10\n🇩🇪',
      fileIdx: 0
    }
  ];
  const addon = createAddon({
    config: baseConfig(),
    torrentio: { getStreams: async () => candidates },
    torrServer: { resolveFileId: async () => 1 },
    logger
  });
  for (let i = 0; i < 2; i += 1) {
    const result = await addon.handleStream({
      type: 'movie',
      id: 'tt1',
      extra: { _base: 'http://host' }
    });
    assert.equal(result.streams.length, 1);
  }
  assert.equal(
    logger.entries.filter(
      (entry) => entry[0] === 'debug' && entry[1] === 'Stream candidates selected'
    ).length,
    1
  );
});

test('handleStream prefetches top streams once, honors prefetch:false and retries failures', async () => {
  const hashes = ['a'.repeat(40), 'b'.repeat(40), 'c'.repeat(40)];
  const candidates = hashes.map((hash, index) => ({
    infoHash: hash,
    name: `Stream ${index + 1}`,
    title: `Movie.2024.2160p.WEB-DL\n👤 ${10 - index}\n🇩🇪`,
    behaviorHints: { filename: `Movie.${index + 1}.mkv` },
    fileIdx: index
  }));
  let clock = 1000;
  const calls = [];
  const addon = createAddon({
    config: baseConfig({ streamPrefetchCount: 2 }),
    torrentio: { getStreams: async () => candidates },
    torrServer: {
      async resolveFileId(infoHash, filename) {
        calls.push({ infoHash, filename });
        return 1;
      }
    },
    logger: silentLogger(),
    now: () => clock
  });
  const extra = { _base: 'http://host' };

  await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [
    { infoHash: hashes[0], filename: 'Movie.1.mkv' },
    { infoHash: hashes[1], filename: 'Movie.2.mkv' }
  ]);

  await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 2);

  await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host', prefetch: false }
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 2);

  clock += 20_001;
  await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 4);

  let attempts = 0;
  const failingLogger = silentLogger();
  const failing = createAddon({
    config: baseConfig({ streamPrefetchCount: 1 }),
    torrentio: { getStreams: async () => candidates },
    torrServer: {
      async resolveFileId() {
        attempts += 1;
        throw new Error('temporarily offline');
      }
    },
    logger: failingLogger
  });
  await failing.handleStream({ type: 'movie', id: 'tt1', extra });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 1);
  assert.ok(
    failingLogger.entries.some(
      (entry) => entry[0] === 'debug' && entry[1] === 'Stream metadata prefetch failed'
    )
  );
  await failing.handleStream({ type: 'movie', id: 'tt1', extra });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 2);
});

test('handleStream warms the first bytes of only the top prefetched stream', async () => {
  const candidates = [
    {
      infoHash: HASH,
      name: 'GER-4K',
      title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 20\n🇩🇪',
      behaviorHints: { filename: 'Movie.mkv' }
    },
    {
      infoHash: 'b'.repeat(40),
      name: 'ENG-1080p',
      title: 'Movie.2024.1080p.WEB-DL.ENGLISH\n👤 10\n🇬🇧',
      behaviorHints: { filename: 'Movie.1080.mkv' }
    }
  ];
  const warmed = [];
  const addon = createAddon({
    config: baseConfig({
      streamPrefetchCount: 2,
      streamPrefetchBytes: 524288
    }),
    torrentio: { getStreams: async () => candidates },
    torrServer: {
      async resolveFileIdWithStatus(infoHash) {
        return {
          id: infoHash === HASH ? 3 : 4,
          status: {
            file_stats: [
              {
                id: infoHash === HASH ? 3 : 4,
                path: infoHash === HASH ? 'Movie.mkv' : 'Movie.1080.mkv',
                length: 1000
              }
            ],
            active_peers: 2,
            total_peers: 5,
            connected_seeders: 1
          }
        };
      }
    },
    streamWarmup: {
      async warm(args) {
        warmed.push(args);
        return true;
      }
    },
    logger: silentLogger()
  });

  await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));

  assert.deepEqual(warmed, [
    { infoHash: HASH, filename: 'Movie.mkv', index: 3, bytes: 524288 }
  ]);
});

test('handleStream does not wait for a slow background warmup', async () => {
  const candidate = {
    infoHash: HASH,
    name: 'GER-4K',
    title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 20\n🇩🇪',
    behaviorHints: { filename: 'Movie.mkv' }
  };
  let release;
  const pendingWarm = new Promise((resolve) => {
    release = resolve;
  });
  let warmCalls = 0;
  const addon = createAddon({
    config: baseConfig({
      streamPrefetchCount: 1,
      streamPrefetchBytes: 524288
    }),
    torrentio: { getStreams: async () => [candidate] },
    torrServer: {
      async resolveFileIdWithStatus() {
        return {
          id: 3,
          status: {
            file_stats: [{ id: 3, path: 'Movie.mkv' }],
            active_peers: 1,
            total_peers: 1,
            connected_seeders: 0
          }
        };
      }
    },
    streamWarmup: {
      warm() {
        warmCalls += 1;
        return pendingWarm;
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(warmCalls, 1);
  release(true);
  await new Promise((resolve) => setImmediate(resolve));
});

test('slow warmup does not hold metadata prefetch slots', async () => {
  const candidates = ['a', 'b', 'c'].map((char, index) => ({
    infoHash: char.repeat(40),
    name: `Stream ${index + 1}`,
    title: `Movie.2024.2160p.WEB-DL.GERMAN\n👤 ${10 - index}\n🇩🇪`,
    behaviorHints: { filename: `Movie.${index + 1}.mkv` }
  }));
  let resolved = 0;
  let warmCalls = 0;
  let release;
  const pendingWarm = new Promise((resolve) => {
    release = resolve;
  });
  const addon = createAddon({
    config: baseConfig({
      streamPrefetchCount: 3,
      streamPrefetchBytes: 524288
    }),
    torrentio: { getStreams: async () => candidates },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename) {
        resolved += 1;
        return {
          id: resolved,
          status: {
            file_stats: [{ id: resolved, path: filename }],
            active_peers: 1,
            total_peers: 2,
            connected_seeders: 0
          }
        };
      }
    },
    streamWarmup: {
      warm() {
        warmCalls += 1;
        return pendingWarm;
      }
    },
    logger: silentLogger()
  });

  await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  for (let i = 0; i < 10; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(resolved, 3);
  assert.equal(warmCalls, 1);
  release(true);
  await new Promise((resolve) => setImmediate(resolve));
});

test('handleStream does not warm bytes when prefetch is disabled or resolution fails', async () => {
  const candidate = {
    infoHash: HASH,
    name: 'GER-4K',
    title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 20\n🇩🇪',
    behaviorHints: { filename: 'Movie.mkv' }
  };
  let warmed = 0;
  const addon = createAddon({
    config: baseConfig({
      streamPrefetchCount: 1,
      streamPrefetchBytes: 524288
    }),
    torrentio: { getStreams: async () => [candidate] },
    torrServer: {
      async resolveFileIdWithStatus() {
        return {
          id: null,
          status: {
            file_stats: [],
            active_peers: 0,
            total_peers: 0,
            connected_seeders: 0
          }
        };
      }
    },
    streamWarmup: {
      async warm() {
        warmed += 1;
        return true;
      }
    },
    logger: silentLogger()
  });

  await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host', prefetch: false }
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(warmed, 0);

  await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(warmed, 0);
});

test('resolvePlayUrl uses the resolved TorrServer id and absolute URLs', async () => {
  let requested;
  const addon = createAddon({
    config: baseConfig({ torrServerUrl: 'http://192.168.2.206:8093/ts/' }),
    torrentio: { getStreams: async () => [] },
    torrServer: {
      async resolveFileId(infoHash, filename) {
        requested = { infoHash, filename };
        return 7;
      }
    },
    logger: silentLogger()
  });

  const url = await addon.resolvePlayUrl({
    type: 'movie',
    id: 'tt1',
    infoHash: HASH,
    filename: 'My Movie.mkv',
    fileIndex: 2
  });
  assert.deepEqual(requested, { infoHash: HASH, filename: 'My Movie.mkv' });
  assert.equal(
    url,
    `http://192.168.2.206:8093/ts/stream/My%20Movie.mkv?link=${HASH}&index=7&play`
  );
});

test('resolvePlayUrl resolves root-relative TorrServer URLs against the request origin or SELF_BASE_URL', async () => {
  const config = baseConfig({ torrServerUrl: '/ts' });
  const fakeTorr = { resolveFileId: async () => 2 };

  const requestAddon = createAddon({
    config,
    torrentio: { getStreams: async () => [] },
    torrServer: fakeTorr,
    logger: silentLogger()
  });
  const loopbackUrl = await requestAddon.resolvePlayUrl({
    type: 'movie',
    id: 'tt1',
    infoHash: HASH,
    filename: 'Matrix.1999.mkv',
    requestBaseUrl: 'http://127.0.0.1:8094/'
  });
  assert.equal(
    loopbackUrl,
    `http://127.0.0.1:8094/ts/stream/Matrix.1999.mkv?link=${HASH}&index=2&play`
  );

  assert.equal(
    await requestAddon.resolvePlayUrl({
      type: 'movie',
      id: 'tt1',
      infoHash: HASH,
      filename: 'Matrix.1999.mkv'
    }),
    null
  );

  const publicAddon = createAddon({
    config: baseConfig({
      torrServerUrl: '/ts',
      selfBaseUrl: 'https://public.example/moisa'
    }),
    torrentio: { getStreams: async () => [] },
    torrServer: fakeTorr,
    logger: silentLogger()
  });
  assert.equal(
    await publicAddon.resolvePlayUrl({
      type: 'movie',
      id: 'tt1',
      infoHash: HASH,
      filename: 'Matrix.1999.mkv',
      requestBaseUrl: 'http://127.0.0.1:8094'
    }),
    `https://public.example/moisa/ts/stream/Matrix.1999.mkv?link=${HASH}&index=2&play`
  );
});

test('resolvePlayUrl normalizes path-shaped filenames to the basename', async () => {
  let requested;
  const addon = createAddon({
    config: baseConfig(),
    torrentio: { getStreams: async () => [] },
    torrServer: {
      async resolveFileId(infoHash, filename) {
        requested = { infoHash, filename };
        return 7;
      }
    },
    logger: silentLogger()
  });

  const url = await addon.resolvePlayUrl({
    type: 'movie',
    id: 'tt1',
    infoHash: HASH,
    filename: 'Season 1/Episode 1/Movie.mkv',
    fileIndex: 0
  });
  assert.deepEqual(requested, { infoHash: HASH, filename: 'Movie.mkv' });
  assert.equal(
    url,
    `${baseConfig().torrServerUrl}/stream/Movie.mkv?link=${HASH}&index=7&play`
  );
});

test('resolvePlayUrl falls back safely when TorrServer lookup fails', async () => {
  const fallbackAddon = createAddon({
    config: baseConfig(),
    torrentio: { getStreams: async () => [] },
    torrServer: {
      async resolveFileId() {
        throw new Error('offline');
      }
    },
    logger: silentLogger()
  });
  const fallbackUrl = await fallbackAddon.resolvePlayUrl({
    type: 'movie',
    id: 'tt1',
    infoHash: HASH,
    filename: '',
    fileIndex: 3
  });
  assert.equal(
    fallbackUrl,
    `${baseConfig().torrServerUrl}/stream/video?link=${HASH}&index=4&play`
  );

  const noIndexUrl = await fallbackAddon.resolvePlayUrl({
    type: 'movie',
    id: 'tt1',
    infoHash: HASH,
    filename: 'Movie.mkv'
  });
  assert.equal(
    noIndexUrl,
    `${baseConfig().torrServerUrl}/stream/Movie.mkv?link=${HASH}&index=1&play`
  );

  const invalidIdAddon = createAddon({
    config: baseConfig(),
    torrentio: { getStreams: async () => [] },
    torrServer: {
      async resolveFileIdWithStatus() {
        return { id: 0, status: null };
      }
    },
    logger: silentLogger()
  });
  const invalidIdUrl = await invalidIdAddon.resolvePlayUrl({
    type: 'movie',
    id: 'tt1',
    infoHash: HASH,
    filename: 'Movie.mkv',
    fileIndex: 2
  });
  assert.equal(
    invalidIdUrl,
    `${baseConfig().torrServerUrl}/stream/Movie.mkv?link=${HASH}&index=3&play`
  );

  const oversizedIndexUrl = await fallbackAddon.resolvePlayUrl({
    type: 'movie',
    id: 'tt1',
    infoHash: HASH,
    filename: 'Movie.mkv',
    fileIndex: 100001
  });
  assert.equal(
    oversizedIndexUrl,
    `${baseConfig().torrServerUrl}/stream/Movie.mkv?link=${HASH}&index=1&play`
  );

  assert.equal(
    await fallbackAddon.resolvePlayUrl({
      type: 'movie',
      id: 'tt1',
      infoHash: 'invalid'
    }),
    null
  );
});

test('handleStream applies quality seed floors and demotes dead prefetched swarms on the next request', async () => {
  const hashes = {
    deadFourK: 'a'.repeat(40),
    lowSeedFourK: 'b'.repeat(40),
    healthyHd: 'c'.repeat(40)
  };
  const candidates = [
    {
      infoHash: hashes.deadFourK,
      name: 'GER-4K-dead',
      title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 500\n🇩🇪',
      behaviorHints: { filename: 'Movie.4K.dead.mkv' }
    },
    {
      infoHash: hashes.lowSeedFourK,
      name: 'GER-4K-low',
      title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 3\n🇩🇪',
      behaviorHints: { filename: 'Movie.4K.low.mkv' }
    },
    {
      infoHash: hashes.healthyHd,
      name: 'GER-1080p-healthy',
      title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 50\n🇩🇪',
      behaviorHints: { filename: 'Movie.1080.mkv' }
    }
  ];
  const statusCalls = [];
  let clock = 1000;
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 2,
      streamPrefetchCount: 1,
      streamQualitySeedFloors: { 5: 5, 3: 2 }
    }),
    torrentio: { getStreams: async () => candidates },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename) {
        statusCalls.push({ infoHash, filename });
        if (infoHash === hashes.deadFourK) {
          return {
            id: null,
            status: {
              file_stats: [],
              active_peers: 0,
              total_peers: 21,
              connected_seeders: 0
            }
          };
        }
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: filename, length: 1000 }],
            active_peers: 12,
            total_peers: 40,
            connected_seeders: 8
          }
        };
      }
    },
    logger: silentLogger(),
    now: () => clock
  });
  const extra = { _base: 'http://host' };

  const first = await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  assert.deepEqual(
    first.streams.map((stream) => stream.name),
    ['GER-4K-dead', 'GER-1080p-healthy']
  );
  await new Promise((resolve) => setTimeout(resolve, 0));

  // One metadata timeout is inconclusive and must not demote the stream.
  clock += 20_001;
  const second = await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  assert.deepEqual(
    second.streams.map((stream) => stream.name),
    ['GER-4K-dead', 'GER-1080p-healthy']
  );
  await new Promise((resolve) => setTimeout(resolve, 0));

  const third = await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  assert.deepEqual(
    third.streams.map((stream) => stream.name),
    ['GER-1080p-healthy', 'GER-4K-low']
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(
    statusCalls.map((call) => call.infoHash),
    [hashes.deadFourK, hashes.deadFourK, hashes.healthyHd]
  );
});

test('handleStream bounds concurrent metadata prefetch work', async () => {
  const candidates = ['a', 'b', 'c', 'd'].map((char) => ({
    infoHash: char.repeat(40),
    name: char,
    title: 'Movie.2024.2160p.WEB-DL\n👤 10\n🇩🇪',
    behaviorHints: { filename: `${char}.mkv` }
  }));
  let active = 0;
  let maxActive = 0;
  const releases = [];
  const addon = createAddon({
    config: baseConfig({ maxStreams: 4, streamPrefetchCount: 4 }),
    torrentio: { getStreams: async () => candidates },
    torrServer: {
      resolveFileIdWithStatus() {
        active += 1;
        maxActive = Math.max(maxActive, active);
        return new Promise((resolve) => {
          releases.push(() => {
            active -= 1;
            resolve({
              id: 1,
              status: {
                file_stats: [{ id: 1, path: 'x.mkv', length: 1 }],
                active_peers: 1,
                connected_seeders: 1,
                total_peers: 2
              }
            });
          });
        });
      }
    },
    logger: silentLogger()
  });
  await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(maxActive, 2);
  assert.equal(releases.length, 2);
  releases.shift()();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(releases.length, 2);
  while (releases.length > 0) {
    releases.shift()();
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(maxActive, 2);
});

test('coalesced prefetch and play lookup counts one metadata timeout once', async () => {
  const deadResult = {
    id: null,
    status: {
      file_stats: [],
      active_peers: 0,
      total_peers: 21,
      connected_seeders: 0
    }
  };
  let release;
  const shared = new Promise((resolve) => {
    release = resolve;
  });
  let calls = 0;
  const candidate = {
    infoHash: HASH,
    name: 'GER-4K',
    title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 20\n🇩🇪',
    behaviorHints: { filename: 'Movie.mkv' }
  };
  const addon = createAddon({
    config: baseConfig({ maxStreams: 10, streamPrefetchCount: 1 }),
    torrentio: { getStreams: async () => [candidate] },
    torrServer: {
      resolveFileIdWithStatus() {
        calls += 1;
        return shared;
      }
    },
    logger: silentLogger()
  });
  const extra = { _base: 'http://host' };

  const firstPromise = addon.handleStream({ type: 'movie', id: 'tt1', extra });
  await new Promise((resolve) => setImmediate(resolve));
  const playPromise = addon
    .resolvePlayUrl({
      type: 'movie',
      id: 'tt1',
      infoHash: HASH,
      filename: 'Movie.mkv',
      fileIndex: 0,
      requestBaseUrl: 'http://host'
    })
    .then(
      (value) => ({ ok: true, value }),
      (error) => ({ ok: false, error })
    );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 2);

  release(deadResult);
  const first = await firstPromise;
  const play = await playPromise;
  assert.equal(play.ok, false);
  assert.equal(play.error.statusCode, 503);
  assert.equal(play.error.retryAfterSeconds, 2);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(first.streams.length, 1);

  // One coalesced timeout is inconclusive; a second request must still list it.
  const second = await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  assert.equal(second.streams.length, 1);
});

test('healthy stream survives one timeout and is filtered after two consecutive no-peer timeouts', async () => {
  let clock = 1000;
  let mode = 'healthy';
  let calls = 0;
  const candidate = {
    infoHash: HASH,
    name: 'GER-4K',
    title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 20\n🇩🇪',
    behaviorHints: { filename: 'Movie.mkv' }
  };
  const addon = createAddon({
    config: baseConfig({ maxStreams: 10, streamPrefetchCount: 1 }),
    torrentio: { getStreams: async () => [candidate] },
    torrServer: {
      async resolveFileIdWithStatus() {
        calls += 1;
        if (mode === 'healthy') {
          return {
            id: 1,
            status: {
              file_stats: [{ id: 1, path: 'Movie.mkv', length: 1000 }],
              active_peers: 3,
              total_peers: 10,
              connected_seeders: 2
            }
          };
        }
        return {
          id: null,
          status: {
            file_stats: [],
            active_peers: 0,
            total_peers: 10,
            connected_seeders: 0
          }
        };
      }
    },
    logger: silentLogger(),
    now: () => clock
  });
  const extra = { _base: 'http://host' };

  await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  await new Promise((resolve) => setTimeout(resolve, 0));
  mode = 'dead';

  clock += 20_001;
  const second = await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  assert.equal(second.streams.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 0));

  clock += 20_001;
  const third = await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  assert.equal(third.streams.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 0));

  const fourth = await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  assert.equal(fourth.streams.length, 0);
  assert.equal(calls, 3);
});

test('handleStream wires streamSizeDemotionGb so smaller streams rank above oversized remuxes', async () => {
  const addon = createAddon({
    config: baseConfig({
      streamSizeDemotionGb: 20,
      streamMinSeeders: 1,
      streamQualitySeedFloors: { 5: 5 }
    }),
    torrentio: {
      async getStreams() {
        return [
          {
            infoHash: 'a'.repeat(40),
            name: 'Big 4K remux',
            title: 'Movie.2002.2160p.BluRay.REMUX.GERMAN\n👤 50 💾 75 GB\n🇩🇪',
            fileIdx: 0
          },
          {
            infoHash: 'b'.repeat(40),
            name: 'Small Comet 4K',
            title: 'Movie.2002.2160p.AV1.GERMAN\n💾 3.8 GB\n🇩🇪',
            fileIdx: 0,
            source: 'comet'
          }
        ];
      }
    },
    torrServer: { resolveFileId: async () => 1 },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(
    result.streams.map((stream) => stream.name),
    ['Small Comet 4K', 'Big 4K remux']
  );
});

test('prefetch health uses normalized path-shaped filenames to filter dead swarms', async () => {
  const dead = {
    infoHash: 'a'.repeat(40),
    name: 'GER-4K-dead',
    title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 500\n🇩🇪',
    behaviorHints: { filename: 'Season 1/Episode 1/Movie.dead.mkv' }
  };
  const healthy = {
    infoHash: 'b'.repeat(40),
    name: 'GER-1080p-healthy',
    title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 50\n🇩🇪',
    behaviorHints: { filename: 'Season 1/Episode 1/Movie.healthy.mkv' }
  };
  const candidates = [dead, healthy];
  const resolveCalls = [];
  let clock = 1000;
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 2,
      streamPrefetchCount: 1,
      streamQualitySeedFloors: { 5: 5 }
    }),
    torrentio: { getStreams: async () => candidates },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename) {
        resolveCalls.push({ infoHash, filename });
        if (infoHash === dead.infoHash) {
          return {
            id: null,
            status: {
              file_stats: [],
              active_peers: 0,
              total_peers: 20,
              connected_seeders: 0
            }
          };
        }
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: filename, length: 1000 }],
            active_peers: 10,
            total_peers: 20,
            connected_seeders: 5
          }
        };
      }
    },
    logger: silentLogger(),
    now: () => clock
  });
  const extra = { _base: 'http://host' };

  await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(resolveCalls[0].filename, 'Movie.dead.mkv');
  clock += 20_001;
  await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const third = await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  assert.deepEqual(
    third.streams.map((stream) => stream.name),
    ['GER-1080p-healthy']
  );
});

test('buildStremioStreams appends probed video/audio codecs to the Audio line', () => {
  const { formatAudioCodecs } = require('../src/addon');
  const codecs = new Map([
    [
      `${HASH}:Movie.mkv`,
      {
        status: 'ok',
        video: { codec: 'av1', width: 3840, height: 2160, bitDepth: 10 },
        audio: [
          { codec: 'opus', layout: '7.1' },
          { codec: 'opus', layout: '5.1' },
          { codec: 'aac', layout: '2.0' },
          { codec: 'dts', layout: '5.1' }
        ]
      }
    ],
    [
      `${'b'.repeat(40)}:Pending.mkv`,
      { status: 'pending' }
    ],
    [
      `${'c'.repeat(40)}:Dead.mkv`,
      { status: 'failed', reason: 'metadata_timeout' }
    ]
  ]);
  const streams = buildStremioStreams({
    candidates: [
      {
        infoHash: HASH,
        name: 'Comet AV1',
        title: 'Movie.2024.German.English\n🇬🇧 / 🇩🇪',
        behaviorHints: { filename: 'Folder/Movie.mkv' }
      },
      {
        infoHash: 'b'.repeat(40),
        name: 'Pending',
        title: 'Pending.German\n🇩🇪',
        behaviorHints: { filename: 'Pending.mkv' }
      },
      {
        infoHash: 'c'.repeat(40),
        name: 'Dead',
        title: 'Dead.German\n🇩🇪',
        behaviorHints: { filename: 'Dead.mkv' }
      }
    ],
    type: 'movie',
    id: 'tt1',
    selfBase: 'http://host',
    maxStreams: 3,
    codecs,
    logger: silentLogger()
  });

  assert.equal(
    streams[0].title,
    'Movie.2024.German.English\nAudio: 🇩🇪 German / 🇬🇧 English (probe untagged) · Video: AV1 10-bit 3840x2160 · Audio codec: Opus 7.1, Opus 5.1, AAC 2.0 (+1)'
  );
  assert.equal(streams[1].title, 'Pending.German\nAudio: 🇩🇪 German · Codec: probing');
  assert.equal(streams[2].title, 'Dead.German\nAudio: 🇩🇪 German · Codec: unavailable');
  assert.equal(
    formatAudioCodecs([
      { codec: 'dts', layout: '7.1' },
      { codec: 'dts', layout: '7.1' }
    ]),
    'DTS 7.1'
  );
});

test('handleStream probes every selected stream before building and skips HEAD requests', async () => {
  const candidate = {
    infoHash: HASH,
    name: 'GER-4K',
    title: 'Movie.2024.German.English\n🇬🇧 / 🇩🇪',
    behaviorHints: { filename: 'Folder/Movie.mkv' }
  };
  const probeCalls = [];
  const addon = createAddon({
    config: baseConfig({ maxStreams: 1, streamPrefetchCount: 0, codecProbeWaitMs: 1234 }),
    torrentio: { getStreams: async () => [candidate] },
    torrServer: { resolveFileId: async () => 1 },
    codecProbe: {
      probeCandidates: async (candidates, options) => {
        probeCalls.push({ candidates, options });
        return new Map([
          [
            `${HASH}:Movie.mkv`,
            {
              status: 'ok',
              video: { codec: 'hevc', width: 3840, height: 2160, bitDepth: 10 },
              audio: [{ codec: 'ac3', layout: '5.1' }]
            }
          ]
        ]);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(probeCalls, [
    {
      candidates: [{ infoHash: HASH, filename: 'Movie.mkv' }],
      options: { waitMs: 1234 }
    }
  ]);
  assert.match(
    result.streams[0].title,
    /Audio: 🇩🇪 German \/ 🇬🇧 English \(probe untagged\) · Video: HEVC 10-bit 3840x2160 · Audio codec: AC-3 5\.1$/
  );

  await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host', prefetch: false }
  });
  assert.equal(probeCalls.length, 1);
});

test('handleStream still lists streams when codec probing throws', async () => {
  const addon = createAddon({
    config: baseConfig({ maxStreams: 1, streamPrefetchCount: 0 }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: HASH,
          name: 'GER-1080p',
          title: 'Movie.German\n🇩🇪',
          behaviorHints: { filename: 'Movie.mkv' }
        }
      ]
    },
    torrServer: { resolveFileId: async () => 1 },
    codecProbe: {
      probeCandidates: async () => {
        throw new Error('boom');
      }
    },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].title, 'Movie.German\nAudio: 🇩🇪 German');
});

test('handleStream gives the top stream the foreground probe wait and queues the rest in background', async () => {
  const calls = [];
  const addon = createAddon({
    config: baseConfig({ maxStreams: 2, streamPrefetchCount: 0, codecProbeWaitMs: 2500 }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: HASH,
          name: 'Top',
          title: 'Top.German\n🇩🇪',
          behaviorHints: { filename: 'Top.mkv' }
        },
        {
          infoHash: 'b'.repeat(40),
          name: 'Second',
          title: 'Second.German\n🇩🇪',
          behaviorHints: { filename: 'Second.mkv' }
        }
      ]
    },
    torrServer: { resolveFileId: async () => 1 },
    codecProbe: {
      probeCandidates: async (candidates, options) => {
        calls.push({ candidates, options });
        return new Map(
          candidates.map((c) => [
            `${c.infoHash}:${c.filename}`,
            options.waitMs > 0
              ? {
                  status: 'ok',
                  video: { codec: 'hevc', width: 1920, height: 1080, bitDepth: 10 },
                  audio: [{ codec: 'ac3', layout: '5.1' }]
                }
              : { status: 'pending' }
          ])
        );
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].candidates.length, 1);
  assert.equal(calls[0].candidates[0].filename, 'Top.mkv');
  assert.deepEqual(calls[0].options, { waitMs: 2500 });
  assert.deepEqual(calls[1].candidates.map((c) => c.filename), ['Second.mkv']);
  assert.deepEqual(calls[1].options, { waitMs: 0 });
  assert.match(result.streams[0].title, /Video: HEVC 10-bit 1920x1080 · Audio codec: AC-3 5\.1$/);
  assert.match(result.streams[1].title, /Codec: probing$/);
});

test('buildStremioStreams shows actual probed track languages instead of inferred flags', () => {
  const codecs = new Map([
    [
      `${HASH}:Porrada.mkv`,
      {
        status: 'ok',
        video: { codec: 'h264', width: 1920, height: 1080, bitDepth: 8 },
        audio: [
          { codec: 'ac3', layout: '5.1', language: 'por' },
          { codec: 'ac3', layout: '5.1', language: 'fra' }
        ]
      }
    ]
  ]);
  const streams = buildStremioStreams({
    candidates: [
      {
        infoHash: HASH,
        name: 'Torrentio\n1080p',
        title: 'Porrada 2026 DUAL 5.1\n🇩🇪 / 🇬🇧',
        behaviorHints: { filename: 'Porrada.mkv' }
      }
    ],
    type: 'movie',
    id: 'tt1',
    selfBase: 'http://host',
    maxStreams: 1,
    codecs,
    logger: silentLogger()
  });
  assert.equal(
    streams[0].title,
    'Porrada 2026 DUAL 5.1\nAudio: 🇵🇹 Portuguese / 🇫🇷 French · Video: H.264 8-bit 1920x1080 · Audio codec: AC-3 5.1'
  );
});

test('handleStream filters probed-language mismatches and backfills from the next candidate', async () => {
  const candidates = [
    {
      infoHash: HASH,
      name: 'Fake-GER',
      title: 'Fake.Movie.2026.1080p.GERMAN\n👤 50\n🇩🇪',
      behaviorHints: { filename: 'Fake.mkv' }
    },
    {
      infoHash: 'b'.repeat(40),
      name: 'Real-ENG',
      title: 'Real.Movie.2026.1080p.ENGLISH\n👤 10\n🇬🇧',
      behaviorHints: { filename: 'Real.mkv' }
    }
  ];
  const addon = createAddon({
    config: baseConfig({ maxStreams: 2, streamPrefetchCount: 0, codecProbeWaitMs: 100 }),
    torrentio: { getStreams: async () => candidates },
    torrServer: {
      hasCachedFileStats: () => true,
      resolveFileId: async () => 1
    },
    codecProbe: {
      probeCandidates: async (items) => {
        const results = new Map();
        for (const item of items) {
          if (item.infoHash === HASH) {
            results.set(`${item.infoHash}:${item.filename}`, {
              status: 'ok',
              video: { codec: 'h264', width: 1920, height: 1080 },
              audio: [
                { codec: 'ac3', layout: '5.1', language: 'por' },
                { codec: 'ac3', layout: '5.1', language: 'fra' }
              ]
            });
          } else {
            results.set(`${item.infoHash}:${item.filename}`, {
              status: 'pending'
            });
          }
        }
        return results;
      }
    },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(
    result.streams.map((stream) => stream.name),
    ['Real-ENG']
  );
});

test('handleStream only foreground-waits for the top codec probe when metadata is cached', async () => {
  const calls = [];
  let metadataWarm = false;
  const candidate = {
    infoHash: HASH,
    name: 'GER-1080p',
    title: 'Movie.2026.1080p.GERMAN\n👤 10\n🇩🇪',
    behaviorHints: { filename: 'Movie.mkv' }
  };
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 1,
      streamPrefetchCount: 0,
      codecProbeWaitMs: 1234
    }),
    torrentio: { getStreams: async () => [candidate] },
    torrServer: {
      hasCachedFileStats: () => metadataWarm,
      resolveFileId: async () => 1
    },
    codecProbe: {
      probeCandidates: async (items, options) => {
        calls.push({ items, options });
        return new Map(
          items.map((item) => [
            `${item.infoHash}:${item.filename}`,
            { status: 'pending' }
          ])
        );
      }
    },
    logger: silentLogger()
  });

  const cold = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(calls[0].options, { waitMs: 0, foreground: true });
  assert.match(cold.streams[0].title, /Codec: probing$/);

  metadataWarm = true;
  await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(calls[1].options, { waitMs: 1234 });
});

test('handleStream demotes a slow-metadata swarm with connected peers after two timeouts', async () => {
  const top = {
    infoHash: 'a'.repeat(40),
    name: 'GER-4K-slow',
    title: 'Movie.2026.2160p.WEB-DL.GERMAN\n👤 500\n🇩🇪',
    behaviorHints: { filename: 'Movie.4K.mkv' }
  };
  const second = {
    infoHash: 'b'.repeat(40),
    name: 'GER-1080p-healthy',
    title: 'Movie.2026.1080p.WEB-DL.GERMAN\n👤 50\n🇩🇪',
    behaviorHints: { filename: 'Movie.1080.mkv' }
  };
  let clock = 1000;
  let calls = 0;
  const logger = silentLogger();
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 2,
      streamPrefetchCount: 1,
      streamPrefetchMetadataTimeoutMs: 0
    }),
    torrentio: { getStreams: async () => [top, second] },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename) {
        calls += 1;
        return {
          id: null,
          status: {
            file_stats: [],
            active_peers: 2,
            total_peers: 10,
            connected_seeders: 1
          }
        };
      }
    },
    logger,
    now: () => clock
  });
  const extra = { _base: 'http://host' };

  const first = await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(
    first.streams.map((stream) => stream.name),
    ['GER-4K-slow', 'GER-1080p-healthy']
  );

  clock += 20_001;
  const secondResult = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(
    secondResult.streams.map((stream) => stream.name),
    ['GER-4K-slow', 'GER-1080p-healthy']
  );

  const third = await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  assert.deepEqual(
    third.streams.map((stream) => stream.name),
    ['GER-1080p-healthy', 'GER-4K-slow']
  );
  const selectionLog = logger.entries.find(
    (entry) =>
      entry[1] === 'Stream candidates selected' &&
      entry[2] &&
      entry[2].slowMetadataDemotedCount === 1
  );
  assert.ok(selectionLog, 'slow demotion should be reported in selection summary');
  assert.equal(calls, 2);
});

test('a late metadata watcher warms the top stream once metadata arrives', async () => {
  const warmed = [];
  const resolverCalls = [];
  let resolveWarm;
  const warmedOnce = new Promise((resolve) => {
    resolveWarm = resolve;
  });
  const candidate = {
    infoHash: HASH,
    name: 'GER-1080p',
    title: 'Movie.2026.1080p.GERMAN\n👤 20\n🇩🇪',
    behaviorHints: { filename: 'Movie.mkv' }
  };
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 1,
      streamPrefetchCount: 1,
      streamPrefetchBytes: 512,
      streamPrefetchMetadataTimeoutMs: 5000
    }),
    torrentio: { getStreams: async () => [candidate] },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename, options) {
        resolverCalls.push({ infoHash, filename, options });
        if (options && options.timeoutMs) {
          return {
            id: 9,
            status: {
              file_stats: [{ id: 9, path: 'Movie.mkv', length: 1000 }],
              active_peers: 2,
              total_peers: 10,
              connected_seeders: 1
            }
          };
        }
        return {
          id: null,
          status: {
            file_stats: [],
            active_peers: 2,
            total_peers: 10,
            connected_seeders: 1
          }
        };
      }
    },
    streamWarmup: {
      async warm(args) {
        warmed.push(args);
        resolveWarm();
        return true;
      }
    },
    logger: silentLogger()
  });

  await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  await Promise.race([
    warmedOnce,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('warm did not run in time')), 500)
    )
  ]);
  assert.equal(resolverCalls.length, 2);
  assert.deepEqual(resolverCalls[1].options, { timeoutMs: 5000 });
  assert.deepEqual(warmed, [
    { infoHash: HASH, filename: 'Movie.mkv', index: 9, bytes: 512 }
  ]);
});

test('resolvePlayUrl waits longer for pending metadata with peers, then returns retryable 503', async () => {
  const calls = [];
  const addon = createAddon({
    config: baseConfig({ torrServerPlayMetadataWaitMs: 5000 }),
    torrentio: { getStreams: async () => [] },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename, options) {
        calls.push({ infoHash, filename, options });
        if (options && options.timeoutMs) {
          return {
            id: 4,
            status: {
              file_stats: [{ id: 4, path: 'Movie.mkv', length: 1000 }],
              active_peers: 2,
              total_peers: 10,
              connected_seeders: 1
            }
          };
        }
        return {
          id: null,
          status: {
            file_stats: [],
            active_peers: 2,
            total_peers: 10,
            connected_seeders: 1
          }
        };
      }
    },
    logger: silentLogger()
  });
  const url = await addon.resolvePlayUrl({
    type: 'movie',
    id: 'tt1',
    infoHash: HASH,
    filename: 'Movie.mkv',
    fileIndex: 0
  });
  assert.equal(
    url,
    `${baseConfig().torrServerUrl}/stream/Movie.mkv?link=${HASH}&index=4&play`
  );
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].options, { timeoutMs: 5000 });

  const stillPending = createAddon({
    config: baseConfig({ torrServerPlayMetadataWaitMs: 5000 }),
    torrentio: { getStreams: async () => [] },
    torrServer: {
      resolveFileIdWithStatus: async () => ({
        id: null,
        status: {
          file_stats: [],
          active_peers: 2,
          total_peers: 10,
          connected_seeders: 1
        }
      })
    },
    logger: silentLogger()
  });
  await assert.rejects(
    () =>
      stillPending.resolvePlayUrl({
        type: 'movie',
        id: 'tt1',
        infoHash: HASH,
        filename: 'Movie.mkv',
        fileIndex: 0
      }),
    (err) => err.statusCode === 503 && err.retryAfterSeconds === 2
  );
});

test('probing equivalent language tags does not duplicate audio labels', () => {
  const codecs = new Map([
    [
      `${HASH}:Movie.mkv`,
      {
        status: 'ok',
        video: { codec: 'h264', width: 1920, height: 1080 },
        audio: [
          { codec: 'aac', layout: '2.0', language: 'ger' },
          { codec: 'aac', layout: '2.0', language: 'deu' },
          { codec: 'aac', layout: '2.0', language: 'en' },
          { codec: 'aac', layout: '2.0', language: 'eng' }
        ]
      }
    ]
  ]);
  const streams = buildStremioStreams({
    candidates: [
      {
        infoHash: HASH,
        name: 'Torrentio 1080p',
        title: 'Movie.2026.German.English\n🇩🇪 / 🇬🇧',
        behaviorHints: { filename: 'Movie.mkv' }
      }
    ],
    type: 'movie',
    id: 'tt1',
    selfBase: 'http://host',
    maxStreams: 1,
    codecs,
    logger: silentLogger()
  });
  assert.equal(
    streams[0].title,
    'Movie.2026.German.English\nAudio: 🇩🇪 German / 🇬🇧 English · Video: H.264 1920x1080 · Audio codec: AAC 2.0'
  );
});

test('a probed-language mismatch filters every candidate and returns an empty list', async () => {
  const candidate = {
    infoHash: HASH,
    name: 'Fake-GER',
    title: 'Movie.2026.1080p.GERMAN\n👤 50\n🇩🇪',
    behaviorHints: { filename: 'Movie.mkv' }
  };
  const addon = createAddon({
    config: baseConfig({ maxStreams: 2, streamPrefetchCount: 0 }),
    torrentio: { getStreams: async () => [candidate] },
    torrServer: { hasCachedFileStats: () => true, resolveFileId: async () => 1 },
    codecProbe: {
      probeCandidates: async (items) =>
        new Map(
          items.map((item) => [
            `${item.infoHash}:${item.filename}`,
            {
              status: 'ok',
              video: { codec: 'h264', width: 1920, height: 1080 },
              audio: [
                { codec: 'ac3', layout: '5.1', language: 'por' },
                { codec: 'ac3', layout: '5.1', language: 'fra' }
              ]
            }
          ])
        )
    },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(result, { streams: [] });
});

test('backfilled top candidate is probed after a probed-language reselection', async () => {
  const candidates = [
    {
      infoHash: HASH,
      name: 'Fake-GER',
      title: 'Fake.Movie.2026.1080p.GERMAN\n👤 50\n🇩🇪',
      behaviorHints: { filename: 'Fake.mkv' }
    },
    {
      infoHash: 'b'.repeat(40),
      name: 'Real-ENG',
      title: 'Real.Movie.2026.1080p.ENGLISH\n👤 10\n🇬🇧',
      behaviorHints: { filename: 'Real.mkv' }
    }
  ];
  const calls = [];
  const addon = createAddon({
    config: baseConfig({ maxStreams: 2, streamPrefetchCount: 0, codecProbeWaitMs: 100 }),
    torrentio: { getStreams: async () => candidates },
    torrServer: { hasCachedFileStats: () => true, resolveFileId: async () => 1 },
    codecProbe: {
      probeCandidates: async (items, options) => {
        calls.push({ items, options });
        const map = new Map();
        for (const item of items) {
          if (item.infoHash === HASH) {
            map.set(`${item.infoHash}:${item.filename}`, {
              status: 'ok',
              video: { codec: 'h264', width: 1920, height: 1080 },
              audio: [
                { codec: 'ac3', layout: '5.1', language: 'por' },
                { codec: 'ac3', layout: '5.1', language: 'fra' }
              ]
            });
          } else {
            map.set(`${item.infoHash}:${item.filename}`, {
              status: 'pending'
            });
          }
        }
        return map;
      }
    },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(result.streams.map((stream) => stream.name), ['Real-ENG']);
  assert.match(result.streams[0].title, /Codec: probing$/);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].items[0].infoHash, 'b'.repeat(40));
  assert.deepEqual(calls[1].options, { waitMs: 0, foreground: true });
});

test('mixed tagged and untagged probed audio tracks do not filter a candidate', async () => {
  const candidate = {
    infoHash: HASH,
    name: 'Movie-GER',
    title: 'Movie.2026.1080p.GERMAN\n👤 50\n🇩🇪',
    behaviorHints: { filename: 'Movie.mkv' }
  };
  const addon = createAddon({
    config: baseConfig({ maxStreams: 1, streamPrefetchCount: 0 }),
    torrentio: { getStreams: async () => [candidate] },
    torrServer: { hasCachedFileStats: () => true, resolveFileId: async () => 1 },
    codecProbe: {
      probeCandidates: async (items) =>
        new Map(
          items.map((item) => [
            `${item.infoHash}:${item.filename}`,
            {
              status: 'ok',
              video: { codec: 'h264', width: 1920, height: 1080 },
              audio: [
                { codec: 'ac3', layout: '5.1', language: 'por' },
                { codec: 'ac3', layout: '5.1', language: '' }
              ]
            }
          ])
        )
    },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.match(result.streams[0].title, /Audio: 🇵🇹 Portuguese/);
});

test('consecutive timeout counters stay separate across peer/no-peer transitions', async () => {
  const top = {
    infoHash: 'a'.repeat(40),
    name: 'GER-4K',
    title: 'Movie.2026.2160p.WEB-DL.GERMAN\n👤 500\n🇩🇪',
    behaviorHints: { filename: 'Movie.4K.mkv' }
  };
  const second = {
    infoHash: 'b'.repeat(40),
    name: 'GER-1080p',
    title: 'Movie.2026.1080p.WEB-DL.GERMAN\n👤 50\n🇩🇪',
    behaviorHints: { filename: 'Movie.1080.mkv' }
  };
  let clock = 1000;
  let calls = 0;
  const logger = silentLogger();
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 2,
      streamPrefetchCount: 1,
      streamPrefetchMetadataTimeoutMs: 0
    }),
    torrentio: { getStreams: async () => [top, second] },
    torrServer: {
      async resolveFileIdWithStatus() {
        calls += 1;
        if (calls === 1) {
          return {
            id: null,
            status: {
              file_stats: [],
              active_peers: 0,
              total_peers: 5,
              connected_seeders: 0
            }
          };
        }
        return {
          id: null,
          status: {
            file_stats: [],
            active_peers: 2,
            total_peers: 5,
            connected_seeders: 1
          }
        };
      }
    },
    logger,
    now: () => clock
  });
  const extra = { _base: 'http://host' };
  await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  await new Promise((resolve) => setTimeout(resolve, 0));
  clock += 20_001;
  await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const third = await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  assert.deepEqual(
    third.streams.map((stream) => stream.name),
    ['GER-4K', 'GER-1080p']
  );
  assert.equal(
    logger.entries.some(
      (entry) =>
        entry[1] === 'Stream candidates selected' &&
        entry[2] &&
        entry[2].slowMetadataDemotedCount === 1
    ),
    false
  );
});

test('resolvePlayUrl joins an in-flight longer metadata job and resolves after pending wait', async () => {
  const started = Date.now();
  const resolver = createTorrServerResolver({
    internalUrl: 'http://127.0.0.1:8090',
    requestTimeoutMs: 100,
    pollIntervalMs: 5,
    resolveTimeoutMs: 20,
    fetchImpl: async (_url, init) => {
      const payload = JSON.parse(init.body);
      if (payload.action !== 'get') {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () => JSON.stringify({ status: 'ok' })
        };
      }
      if (Date.now() - started >= 35) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          text: async () =>
            JSON.stringify({
              file_stats: [{ id: 4, path: 'Movie.mkv', length: 100 }],
              active_peers: 2,
              total_peers: 5,
              connected_seeders: 1
            })
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () =>
          JSON.stringify({
            file_stats: [],
            active_peers: 2,
            total_peers: 5,
            connected_seeders: 1
          })
      };
    },
    logger: silentLogger()
  });
  const addon = createAddon({
    config: baseConfig({ torrServerPlayMetadataWaitMs: 300 }),
    torrentio: { getStreams: async () => [] },
    torrServer: resolver,
    logger: silentLogger()
  });
  const probeJob = resolver.resolveFileIdWithStatus(HASH, 'Movie.mkv', {
    timeoutMs: 250
  });
  const url = await addon.resolvePlayUrl({
    type: 'movie',
    id: 'tt1',
    infoHash: HASH,
    filename: 'Movie.mkv',
    fileIndex: 0
  });
  assert.equal(
    url,
    `${baseConfig().torrServerUrl}/stream/Movie.mkv?link=${HASH}&index=4&play`
  );
  await probeJob;
});

test('buildStremioStreams labels inferred original language when no detected or probed language exists', () => {
  const streams = buildStremioStreams({
    candidates: [
      {
        infoHash: HASH,
        name: 'Torrentio\n1080p',
        title: 'Movie.2026.1080p.WEB-DL\n👤 50',
        behaviorHints: { filename: 'Movie.mkv' }
      }
    ],
    type: 'movie',
    id: 'tt1',
    selfBase: 'http://host',
    maxStreams: 1,
    originalLanguage: 'eng',
    ignoreTitles: ['Movie'],
    logger: silentLogger()
  });
  assert.equal(
    streams[0].title,
    'Movie.2026.1080p.WEB-DL\n👤 50\nAudio: 🇬🇧 English (inferred)'
  );
});

test('handleStream uses Cinemeta original language for untagged streams and strips movie title words', async () => {
  const metadataCalls = [];
  const make = (config, candidates, info) =>
    createAddon({
      config: baseConfig({
        maxStreams: 1,
        streamPrefetchCount: 0,
        ...config
      }),
      torrentio: { getStreams: async () => candidates },
      metadata: {
        getTitleInfo: async (args) => {
          metadataCalls.push(args);
          return info;
        }
      },
      torrServer: { resolveFileId: async () => 1 },
      logger: silentLogger()
    });

  const inferred = await make(
    { streamInferOriginalLanguage: true },
    [
      {
        infoHash: HASH,
        name: 'Torrentio\n1080p',
        title: 'You.Can.See.Everything.2026.1080p.WEBRip\n👤 100',
        behaviorHints: { filename: 'You.Can.See.Everything.2026.mkv' }
      }
    ],
    { titles: ['You Can See Everything'], originalLanguage: 'eng' }
  ).handleStream({
    type: 'movie',
    id: 'tt45368240',
    extra: { _base: 'http://host' }
  });
  assert.equal(inferred.streams.length, 1);
  assert.match(inferred.streams[0].title, /Audio: 🇬🇧 English \(inferred\)$/);
  assert.deepEqual(metadataCalls, [
    { type: 'movie', id: 'tt45368240' }
  ]);

  const disabled = await make(
    { streamInferOriginalLanguage: false },
    [
      {
        infoHash: HASH,
        name: 'Torrentio\n1080p',
        title: 'You.Can.See.Everything.2026.1080p.WEBRip\n👤 100',
        behaviorHints: { filename: 'You.Can.See.Everything.2026.mkv' }
      }
    ],
    { titles: ['You Can See Everything'], originalLanguage: 'eng' }
  ).handleStream({
    type: 'movie',
    id: 'tt45368240',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(disabled, { streams: [] });

  const titleWordFalsePositive = await make(
    { streamInferOriginalLanguage: false },
    [
      {
        infoHash: HASH,
        name: 'Torrentio\n1080p',
        title: 'The German Doctor 2013 1080p WEBRip\n👤 3',
        behaviorHints: { filename: 'The German Doctor 2013 1080p WEBRip.mkv' }
      }
    ],
    { titles: ['The German Doctor', 'Wakolda'], originalLanguage: null }
  ).handleStream({
    type: 'movie',
    id: 'tt1847746',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(titleWordFalsePositive, { streams: [] });

  const series = await make(
    { streamInferOriginalLanguage: true },
    [
      {
        infoHash: HASH,
        name: 'Torrentio\n1080p',
        title: 'Series.2026.S01E01.1080p.WEB-DL\n👤 20',
        behaviorHints: { filename: 'Series.S01E01.mkv' }
      }
    ],
    { titles: ['Series'], originalLanguage: 'eng' }
  ).handleStream({
    type: 'series',
    id: 'tt999:1:1',
    extra: { _base: 'http://host' }
  });
  assert.equal(series.streams.length, 1);
  assert.deepEqual(metadataCalls[metadataCalls.length - 1], {
    type: 'series',
    id: 'tt999:1:1'
  });
});

test('handleStream promotes a probed German audio track and ignores metadata-only inference', async () => {
  const candidate = {
    infoHash: HASH,
    name: 'Torrentio\n1080p',
    title: 'Movie.2026.1080p.WEB-DL\n👤 100',
    behaviorHints: { filename: 'Movie.mkv' }
  };
  const probeCalls = [];
  const logger = silentLogger();
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 1,
      streamPrefetchCount: 0,
      codecProbeWaitMs: 100
    }),
    torrentio: { getStreams: async () => [candidate] },
    metadata: {
      getTitleInfo: async () => ({
        titles: ['Movie'],
        originalLanguage: 'eng'
      })
    },
    torrServer: {
      hasCachedFileStats: () => true,
      resolveFileId: async () => 1
    },
    codecProbe: {
      probeCandidates: async (items, options) => {
        probeCalls.push({ items, options });
        return new Map(
          items.map((item) => [
            `${item.infoHash}:${item.filename}`,
            {
              status: 'ok',
              video: { codec: 'h264', width: 1920, height: 1080 },
              audio: [
                { codec: 'ac3', layout: '5.1', language: 'ger' },
                { codec: 'ac3', layout: '5.1', language: 'eng' }
              ]
            }
          ])
        );
      }
    },
    logger
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.match(
    result.streams[0].title,
    /Audio: 🇩🇪 German \/ 🇬🇧 English · Video: H\.264 1920x1080 · Audio codec: AC-3 5\.1$/
  );
  assert.equal(probeCalls.length, 1);
  const selectionLogs = logger.entries.filter(
    (entry) => entry[1] === 'Stream candidates selected'
  );
  assert.equal(selectionLogs.length, 2);
  assert.equal(selectionLogs[0][2].originLanguageInferredCount, 1);
  assert.equal(selectionLogs[1][2].probedLanguagePromotedCount, 1);
});

test('handleStream filters a complete probed foreign track even when original language is inferred', async () => {
  const candidate = {
    infoHash: HASH,
    name: 'Torrentio\n1080p',
    title: 'Movie.2026.1080p.WEB-DL\n👤 100',
    behaviorHints: { filename: 'Movie.mkv' }
  };
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 1,
      streamPrefetchCount: 0,
      codecProbeWaitMs: 100
    }),
    torrentio: { getStreams: async () => [candidate] },
    metadata: {
      getTitleInfo: async () => ({
        titles: ['Movie'],
        originalLanguage: 'eng'
      })
    },
    torrServer: {
      hasCachedFileStats: () => true,
      resolveFileId: async () => 1
    },
    codecProbe: {
      probeCandidates: async (items) =>
        new Map(
          items.map((item) => [
            `${item.infoHash}:${item.filename}`,
            {
              status: 'ok',
              video: { codec: 'h264', width: 1920, height: 1080 },
              audio: [{ codec: 'ac3', layout: '5.1', language: 'spa' }]
            }
          ])
        )
    },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(result, { streams: [] });
});

test('handleStream fails open when Cinemeta metadata lookup fails', async () => {
  const addon = createAddon({
    config: baseConfig({ maxStreams: 1, streamPrefetchCount: 0 }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: HASH,
          name: 'Torrentio',
          title: 'Movie.2026.1080p.WEB-DL.GERMAN\n👤 10\n🇩🇪',
          behaviorHints: { filename: 'Movie.mkv' }
        }
      ]
    },
    metadata: {
      getTitleInfo: async () => {
        throw new Error('cinemeta down');
      }
    },
    torrServer: { resolveFileId: async () => 1 },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.match(result.streams[0].title, /Audio: 🇩🇪 German$/);
});

test('handleStream invalidates cached selection when Cinemeta metadata recovers', async () => {
  const candidates = [
    {
      infoHash: HASH,
      name: 'Torrentio\n1080p',
      title: 'Series.2026.S01E01.1080p.WEB-DL\n👤 20',
      behaviorHints: { filename: 'Series.S01E01.mkv' }
    }
  ];
  let metadataCalls = 0;
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 1,
      streamPrefetchCount: 0,
      streamInferOriginalLanguage: true,
      streamTitleFilterEnabled: true
    }),
    torrentio: { getStreams: async () => candidates },
    metadata: {
      getTitleInfo: async () => {
        metadataCalls += 1;
        return metadataCalls === 1
          ? null
          : { titles: ['Series'], originalLanguage: 'eng' };
      }
    },
    torrServer: { resolveFileId: async () => 1 },
    logger: silentLogger()
  });
  const first = await addon.handleStream({
    type: 'series',
    id: 'tt1:1:1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(first, { streams: [] });
  const second = await addon.handleStream({
    type: 'series',
    id: 'tt1:1:1',
    extra: { _base: 'http://host' }
  });
  assert.equal(second.streams.length, 1);
  assert.match(second.streams[0].title, /Audio: 🇬🇧 English \(inferred\)$/);
  assert.equal(metadataCalls, 2);
});

function createMockCodecProbe(resultsByHash) {
  const cache = new Map();
  let version = 0;
  return {
    cache,
    bumpVersion() {
      version += 1;
    },
    completeBackground(infoHash, filename, result) {
      cache.set(`${infoHash}:${filename}`, result);
      version += 1;
    },
    getCachedResult(infoHash, filename) {
      return cache.get(`${infoHash}:${filename}`);
    },
    getVersion() {
      return version;
    },
    async probeCandidates(items) {
      const results = new Map();
      for (const item of items) {
        const key = `${item.infoHash}:${item.filename}`;
        if (cache.has(key)) {
          results.set(key, cache.get(key));
          continue;
        }
        const result = resultsByHash[item.infoHash];
        if (result) {
          cache.set(key, result);
          version += 1;
          results.set(key, result);
        } else {
          results.set(key, { status: 'pending' });
        }
      }
      return results;
    }
  };
}

function okAudio(languages) {
  return {
    status: 'ok',
    video: { codec: 'h264', width: 1920, height: 1080 },
    audio: languages.map((language) => ({
      codec: 'ac3',
      layout: '5.1',
      language
    }))
  };
}

test('a non-top probed foreign mismatch is filtered on the first and later requests', async () => {
  const hashA = 'a'.repeat(40);
  const hashB = 'b'.repeat(40);
  const candidates = [
    {
      infoHash: hashA,
      name: 'Torrentio\n1080p',
      title: 'Movie.2026.1080p.WEB-DL.GERMAN\n👤 100\n🇩🇪',
      behaviorHints: { filename: 'Movie.A.mkv' }
    },
    {
      infoHash: hashB,
      name: 'Torrentio\n1080p',
      title: 'Movie.2026.1080p.WEB-DL.ENGLISH\n👤 50\n🇬🇧',
      behaviorHints: { filename: 'Movie.B.mkv' }
    }
  ];
  const codecProbe = createMockCodecProbe({
    [hashA]: okAudio(['ger']),
    [hashB]: okAudio(['spa'])
  });
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 2,
      streamPrefetchCount: 0,
      codecProbeWaitMs: 100
    }),
    torrentio: { getStreams: async () => candidates },
    metadata: {
      getTitleInfo: async () => ({ titles: ['Movie'], originalLanguage: null })
    },
    torrServer: { hasCachedFileStats: () => true, resolveFileId: async () => 1 },
    codecProbe,
    logger: silentLogger()
  });
  for (let request = 0; request < 2; request += 1) {
    const result = await addon.handleStream({
      type: 'movie',
      id: 'tt1',
      extra: { _base: 'http://host' }
    });
    assert.equal(result.streams.length, 1);
    assert.equal(new URL(result.streams[0].url).searchParams.get('filename'), 'Movie.A.mkv');
  }
});

test('a non-top probed German track promotes the candidate above an English top stream', async () => {
  const hashA = 'a'.repeat(40);
  const hashB = 'b'.repeat(40);
  const candidates = [
    {
      infoHash: hashA,
      name: 'Torrentio\n1080p',
      title: 'Movie.2026.1080p.WEB-DL.ENGLISH\n👤 100\n🇬🇧',
      behaviorHints: { filename: 'Movie.A.mkv' }
    },
    {
      infoHash: hashB,
      name: 'Torrentio\n1080p',
      title: 'Movie.2026.1080p.WEB-DL\n👤 50',
      behaviorHints: { filename: 'Movie.B.mkv' }
    }
  ];
  const codecProbe = createMockCodecProbe({
    [hashA]: okAudio(['eng']),
    [hashB]: okAudio(['ger'])
  });
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 2,
      streamPrefetchCount: 0,
      codecProbeWaitMs: 100,
      streamInferOriginalLanguage: true
    }),
    torrentio: { getStreams: async () => candidates },
    metadata: {
      getTitleInfo: async () => ({ titles: ['Movie'], originalLanguage: 'eng' })
    },
    torrServer: { hasCachedFileStats: () => true, resolveFileId: async () => 1 },
    codecProbe,
    logger: silentLogger()
  });
  for (let request = 0; request < 2; request += 1) {
    const result = await addon.handleStream({
      type: 'movie',
      id: 'tt1',
      extra: { _base: 'http://host' }
    });
    assert.deepEqual(
      result.streams.map(
        (stream) => new URL(stream.url).searchParams.get('filename')
      ),
      ['Movie.B.mkv', 'Movie.A.mkv']
    );
    assert.match(result.streams[0].title, /Audio: 🇩🇪 German/);
  }
});

test('selection cache does not stamp newer probe versions without recomputing', async () => {
  const hashA = 'a'.repeat(40);
  const hashB = 'b'.repeat(40);
  const candidates = [
    {
      infoHash: hashA,
      name: 'Torrentio\n1080p',
      title: 'Movie.2026.1080p.WEB-DL.GERMAN\n👤 100\n🇩🇪',
      behaviorHints: { filename: 'Movie.A.mkv' }
    },
    {
      infoHash: hashB,
      name: 'Torrentio\n1080p',
      title: 'Movie.2026.1080p.WEB-DL.ENGLISH\n👤 50\n🇬🇧',
      behaviorHints: { filename: 'Movie.B.mkv' }
    }
  ];
  const codecProbe = createMockCodecProbe({
    [hashA]: okAudio(['ger'])
  });
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 2,
      streamPrefetchCount: 0,
      codecProbeWaitMs: 100
    }),
    torrentio: { getStreams: async () => candidates },
    metadata: {
      getTitleInfo: async () => ({ titles: ['Movie'], originalLanguage: null })
    },
    torrServer: { hasCachedFileStats: () => true, resolveFileId: async () => 1 },
    codecProbe,
    logger: silentLogger()
  });
  const first = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(
    first.streams.map((stream) => new URL(stream.url).searchParams.get('filename')),
    ['Movie.A.mkv', 'Movie.B.mkv']
  );

  codecProbe.completeBackground(hashB, 'Movie.B.mkv', okAudio(['spa']));
  const second = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(
    second.streams.map((stream) => new URL(stream.url).searchParams.get('filename')),
    ['Movie.A.mkv']
  );
});

test('equivalent canonical probe tags do not trigger a redundant reselection', async () => {
  const candidate = {
    infoHash: 'a'.repeat(40),
    name: 'Torrentio\n1080p',
    title: 'Movie.2026.1080p.WEB-DL.GERMAN\n👤 100\n🇩🇪',
    behaviorHints: { filename: 'Movie.A.mkv' }
  };
  const codecProbe = createMockCodecProbe({
    [candidate.infoHash]: okAudio(['ger'])
  });
  const logger = silentLogger();
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 1,
      streamPrefetchCount: 0,
      codecProbeWaitMs: 100
    }),
    torrentio: { getStreams: async () => [candidate] },
    metadata: {
      getTitleInfo: async () => ({ titles: ['Movie'], originalLanguage: null })
    },
    torrServer: { hasCachedFileStats: () => true, resolveFileId: async () => 1 },
    codecProbe: {
      getCachedResult: () => ({
        status: 'ok',
        video: { codec: 'h264', width: 1920, height: 1080 },
        audio: [{ codec: 'ac3', layout: '5.1', language: 'deu' }]
      }),
      getVersion: () => 3,
      probeCandidates: async (items) =>
        new Map(
          items.map((item) => [
            `${item.infoHash}:${item.filename}`,
            {
              status: 'ok',
              video: { codec: 'h264', width: 1920, height: 1080 },
              audio: [{ codec: 'ac3', layout: '5.1', language: 'ger' }]
            }
          ])
        )
    },
    logger
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  const selectionLogs = logger.entries.filter(
    (entry) => entry[1] === 'Stream candidates selected'
  );
  assert.equal(selectionLogs.length, 1);
});

test('final probed reselection queues a newly backfilled candidate for probing', async () => {
  const hashA = 'a'.repeat(40);
  const hashB = 'b'.repeat(40);
  const hashC = 'c'.repeat(40);
  const candidates = [
    {
      infoHash: hashA,
      name: 'Torrentio\n1080p',
      title: 'Movie.2026.1080p.WEB-DL.GERMAN\n👤 100\n🇩🇪',
      behaviorHints: { filename: 'Movie.A.mkv' }
    },
    {
      infoHash: hashB,
      name: 'Torrentio\n1080p',
      title: 'Movie.2026.1080p.WEB-DL.ENGLISH\n👤 80\n🇬🇧',
      behaviorHints: { filename: 'Movie.B.mkv' }
    },
    {
      infoHash: hashC,
      name: 'Torrentio\n1080p',
      title: 'Movie.2026.1080p.WEB-DL.ENGLISH\n👤 20\n🇬🇧',
      behaviorHints: { filename: 'Movie.C.mkv' }
    }
  ];
  const probeCalls = [];
  const codecProbe = createMockCodecProbe({
    [hashA]: okAudio(['ger']),
    [hashB]: okAudio(['spa'])
  });
  const originalProbe = codecProbe.probeCandidates;
  codecProbe.probeCandidates = async (items, options) => {
    probeCalls.push(items.map((item) => item.filename));
    return originalProbe(items, options);
  };
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 2,
      streamPrefetchCount: 0,
      codecProbeWaitMs: 100
    }),
    torrentio: { getStreams: async () => candidates },
    metadata: {
      getTitleInfo: async () => ({ titles: ['Movie'], originalLanguage: null })
    },
    torrServer: { hasCachedFileStats: () => true, resolveFileId: async () => 1 },
    codecProbe,
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(
    result.streams.map(
      (stream) => new URL(stream.url).searchParams.get('filename')
    ),
    ['Movie.A.mkv', 'Movie.C.mkv']
  );
  assert.match(result.streams[1].title, /Codec: probing$/);
  assert.ok(probeCalls.some((files) => files.includes('Movie.C.mkv')));
});

test('handleStream skips Cinemeta lookup when inference and title filtering are disabled', async () => {
  let metadataCalls = 0;
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 1,
      streamPrefetchCount: 0,
      streamInferOriginalLanguage: false,
      streamTitleFilterEnabled: false
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: HASH,
          name: 'Torrentio',
          title: 'Movie.2026.1080p.WEB-DL.GERMAN\n👤 10\n🇩🇪',
          behaviorHints: { filename: 'Movie.mkv' }
        }
      ]
    },
    metadata: {
      getTitleInfo: async () => {
        metadataCalls += 1;
        return { titles: ['Movie'], originalLanguage: 'eng' };
      }
    },
    torrServer: { resolveFileId: async () => 1 },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.equal(metadataCalls, 0);
});

test('handleStream uses the result wait budget to probe all selected streams and improve results', async () => {
  const hashA = 'a'.repeat(40);
  const hashB = 'b'.repeat(40);
  const hashC = 'c'.repeat(40);
  const candidates = [
    {
      infoHash: hashA,
      name: 'Torrentio\n1080p',
      title: 'Movie.2026.1080p.WEB-DL.GERMAN\n👤 100\n🇩🇪',
      behaviorHints: { filename: 'Movie.A.mkv' }
    },
    {
      infoHash: hashB,
      name: 'Torrentio\n1080p',
      title: 'Movie.2026.1080p.WEB-DL.ENGLISH\n👤 80\n🇬🇧',
      behaviorHints: { filename: 'Movie.B.mkv' }
    },
    {
      infoHash: hashC,
      name: 'Torrentio\n1080p',
      title: 'Movie.2026.1080p.WEB-DL.ENGLISH\n👤 20\n🇬🇧',
      behaviorHints: { filename: 'Movie.C.mkv' }
    }
  ];
  const resultsByHash = {
    [hashA]: okAudio(['ger']),
    [hashB]: okAudio(['spa']),
    [hashC]: okAudio(['ger'])
  };
  const probeCalls = [];
  const getStreamsCalls = [];
  let clock = 1000;
  const fixedNow = () => clock;
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 2,
      streamPrefetchCount: 0,
      streamResultWaitMs: 10000
    }),
    torrentio: {
      getStreams: async (args) => {
        getStreamsCalls.push(args);
        return candidates;
      }
    },
    metadata: {
      getTitleInfo: async () => ({ titles: ['Movie'], originalLanguage: null })
    },
    torrServer: { resolveFileId: async () => 1 },
    codecProbe: {
      probeCandidates: async (items, options) => {
        probeCalls.push({ items, options });
        if (options.waitMs > 0) clock += 2500;
        return new Map(
          items.map((item) => [
            `${item.infoHash}:${item.filename}`,
            resultsByHash[item.infoHash] || { status: 'pending' }
          ])
        );
      }
    },
    logger: silentLogger(),
    now: fixedNow
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(getStreamsCalls, [
    { type: 'movie', id: 'tt1', deadline: 11000 }
  ]);
  assert.deepEqual(
    probeCalls.map((call) => ({
      files: call.items.map((item) => item.filename),
      options: call.options
    })),
    [
      { files: ['Movie.B.mkv'], options: { waitMs: 0, foreground: false } },
      { files: ['Movie.A.mkv'], options: { waitMs: 10000, foreground: true } },
      { files: ['Movie.B.mkv'], options: { waitMs: 7500, foreground: false } },
      { files: ['Movie.C.mkv'], options: { waitMs: 5000, foreground: true } }
    ]
  );
  assert.deepEqual(
    result.streams.map(
      (stream) => new URL(stream.url).searchParams.get('filename')
    ),
    ['Movie.A.mkv', 'Movie.C.mkv']
  );
  assert.match(result.streams[0].title, /Audio: 🇩🇪 German/);
  assert.match(result.streams[1].title, /Audio: 🇩🇪 German/);
});

test('handleStream bounds metadata wait by the result budget', async () => {
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 1,
      streamPrefetchCount: 0,
      streamResultWaitMs: 25,
      streamInferOriginalLanguage: true,
      streamTitleFilterEnabled: true
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: HASH,
          name: 'Torrentio',
          title: 'Movie.2026.1080p.WEB-DL.GERMAN\n👤 10\n🇩🇪',
          behaviorHints: { filename: 'Movie.mkv' }
        }
      ]
    },
    metadata: { getTitleInfo: () => new Promise(() => {}) },
    torrServer: { resolveFileId: async () => 1 },
    logger: silentLogger()
  });
  const started = Date.now();
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  const elapsed = Date.now() - started;
  assert.equal(result.streams.length, 1);
  assert.ok(elapsed >= 15, `expected metadata wait budget, got ${elapsed}ms`);
  assert.ok(elapsed < 500, `metadata wait blocked too long: ${elapsed}ms`);
});

test('handleStream skips the result wait budget for HEAD/prefetch-disabled requests', async () => {
  const getStreamsCalls = [];
  let probeCalls = 0;
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 1,
      streamPrefetchCount: 0,
      streamResultWaitMs: 10000
    }),
    torrentio: {
      getStreams: async (args) => {
        getStreamsCalls.push(args);
        return [
          {
            infoHash: HASH,
            name: 'Torrentio',
            title: 'Movie.2026.1080p.WEB-DL.GERMAN\n👤 10\n🇩🇪',
            behaviorHints: { filename: 'Movie.mkv' }
          }
        ];
      }
    },
    metadata: null,
    torrServer: { resolveFileId: async () => 1 },
    codecProbe: {
      probeCandidates: async () => {
        probeCalls += 1;
        return new Map();
      }
    },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host', prefetch: false }
  });
  assert.deepEqual(getStreamsCalls, [{ type: 'movie', id: 'tt1' }]);
  assert.equal(probeCalls, 0);
  assert.equal(result.streams.length, 1);
});

test('handleStream retries pending probes and prefers newly cached results over pending entries', async () => {
  const candidate = {
    infoHash: HASH,
    name: 'Torrentio\n1080p',
    title: 'Movie.2026.1080p.WEB-DL\n👤 100',
    behaviorHints: { filename: 'Movie.A.mkv' }
  };
  let calls = 0;
  let cachedResult = null;
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 1,
      streamPrefetchCount: 0,
      streamResultWaitMs: 10000
    }),
    torrentio: { getStreams: async () => [candidate] },
    metadata: {
      getTitleInfo: async () => ({ titles: ['Movie'], originalLanguage: 'eng' })
    },
    torrServer: { resolveFileId: async () => 1 },
    codecProbe: {
      getCachedResult: () => cachedResult,
      probeCandidates: async (items) => {
        calls += 1;
        if (calls === 1) {
          cachedResult = okAudio(['ger']);
          return new Map(
            items.map((item) => [
              `${item.infoHash}:${item.filename}`,
              { status: 'pending' }
            ])
          );
        }
        return new Map(
          items.map((item) => [
            `${item.infoHash}:${item.filename}`,
            okAudio(['ger'])
          ])
        );
      }
    },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(calls, 1);
  assert.match(result.streams[0].title, /Audio: 🇩🇪 German/);
  assert.doesNotMatch(result.streams[0].title, /Codec: probing/);
});

test('budgeted selection continues backfilling beyond four probe waves', async () => {
  const hashes = ['a', 'b', 'c', 'd', 'e'].map((c) => c.repeat(40));
  const candidates = hashes.map((infoHash, index) => ({
    infoHash,
    name: 'Torrentio\n1080p',
    title: `Movie.2026.1080p.WEB-DL.GERMAN\n👤 ${100 - index}\n🇩🇪`,
    behaviorHints: { filename: `Movie.${index}.mkv` }
  }));
  const probeCalls = [];
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 1,
      streamPrefetchCount: 0,
      streamResultWaitMs: 10000
    }),
    torrentio: { getStreams: async () => candidates },
    metadata: {
      getTitleInfo: async () => ({ titles: ['Movie'], originalLanguage: null })
    },
    torrServer: { resolveFileId: async () => 1 },
    codecProbe: {
      probeCandidates: async (items) => {
        probeCalls.push(items.map((item) => item.filename));
        return new Map(
          items.map((item, index) => [
            `${item.infoHash}:${item.filename}`,
            item.infoHash === hashes[4]
              ? okAudio(['ger'])
              : okAudio(['spa'])
          ])
        );
      }
    },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(probeCalls.length, 5);
  assert.equal(result.streams.length, 1);
  assert.equal(
    new URL(result.streams[0].url).searchParams.get('filename'),
    'Movie.4.mkv'
  );
});

test('budget-exhausted probing queues background work instead of foreground work', async () => {
  let clock = 1000;
  const probeCalls = [];
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 1,
      streamPrefetchCount: 0,
      streamResultWaitMs: 100
    }),
    torrentio: {
      getStreams: async () => {
        clock += 100;
        return [
          {
            infoHash: HASH,
            name: 'Torrentio\n1080p',
            title: 'Movie.2026.1080p.WEB-DL.GERMAN\n👤 100\n🇩🇪',
            behaviorHints: { filename: 'Movie.A.mkv' }
          }
        ];
      }
    },
    metadata: null,
    torrServer: { resolveFileId: async () => 1 },
    codecProbe: {
      probeCandidates: async (items, options) => {
        probeCalls.push({ items, options });
        return new Map(
          items.map((item) => [
            `${item.infoHash}:${item.filename}`,
            { status: 'pending' }
          ])
        );
      }
    },
    logger: silentLogger(),
    now: () => clock
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.match(result.streams[0].title, /Codec: probing$/);
  assert.ok(
    probeCalls.every(
      (call) =>
        call.options.waitMs === 0 && call.options.foreground === false
    )
  );
});

test('handleStream retries pending probes while budget remains when no cached result appears', async () => {
  const candidate = {
    infoHash: HASH,
    name: 'Torrentio\n1080p',
    title: 'Movie.2026.1080p.WEB-DL.GERMAN\n👤 100\n🇩🇪',
    behaviorHints: { filename: 'Movie.A.mkv' }
  };
  let calls = 0;
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 1,
      streamPrefetchCount: 0,
      streamResultWaitMs: 10000
    }),
    torrentio: { getStreams: async () => [candidate] },
    metadata: {
      getTitleInfo: async () => ({ titles: ['Movie'], originalLanguage: null })
    },
    torrServer: { resolveFileId: async () => 1 },
    codecProbe: {
      probeCandidates: async (items) => {
        calls += 1;
        return new Map(
          items.map((item) => [
            `${item.infoHash}:${item.filename}`,
            calls === 1 ? { status: 'pending' } : okAudio(['ger'])
          ])
        );
      }
    },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(calls, 2);
  assert.match(result.streams[0].title, /Audio: 🇩🇪 German/);
  assert.doesNotMatch(result.streams[0].title, /Codec: probing/);
});

test('confirmed dead swarms stay filtered past the 5-minute health TTL', async () => {
  let clock = 1000;
  let dead = false;
  const candidate = {
    infoHash: HASH,
    name: 'GER-1080p-comet',
    title: 'Movie.2009.1080p.GERMAN\n💾 2.1 GB\n🇩🇪',
    behaviorHints: { filename: 'Movie.mkv' }
  };
  const addon = createAddon({
    config: baseConfig({ maxStreams: 10, streamPrefetchCount: 1 }),
    torrentio: { getStreams: async () => [candidate] },
    torrServer: {
      async resolveFileIdWithStatus() {
        if (!dead) {
          return {
            id: 1,
            status: {
              file_stats: [{ id: 1, path: 'Movie.mkv', length: 1000 }],
              active_peers: 3,
              total_peers: 10,
              connected_seeders: 2
            }
          };
        }
        return {
          id: null,
          status: {
            file_stats: [],
            active_peers: 0,
            total_peers: 5,
            connected_seeders: 0
          }
        };
      }
    },
    logger: silentLogger(),
    now: () => clock
  });
  const extra = { _base: 'http://host' };

  await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  await new Promise((resolve) => setTimeout(resolve, 0));
  dead = true;
  for (let i = 0; i < 2; i += 1) {
    clock += 20_001;
    await addon.handleStream({ type: 'movie', id: 'tt1', extra });
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  const filtered = await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  assert.equal(filtered.streams.length, 0);

  // Still filtered after the old 5-minute TTL expired.
  clock += 5 * 60_000 + 1;
  const stillFiltered = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra
  });
  assert.equal(stillFiltered.streams.length, 0);

  // A repeated /play retry on the dead link keeps it filtered but must not
  // slide the 6-hour dead TTL forward.
  await assert.rejects(
    () =>
      addon.resolvePlayUrl({
        type: 'movie',
        id: 'tt1',
        infoHash: HASH,
        filename: 'Movie.mkv'
      }),
    /metadata/i
  );

  // Re-checked after the original 6-hour dead-swarm TTL from first marking.
  clock += 5 * 60 * 60_000 + 55 * 60_000 + 2_000;
  const rechecked = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra
  });
  assert.equal(rechecked.streams.length, 1);
});

test('codec probe metadata timeouts feed swarm health and filter dead links', async () => {
  let observer = null;
  let probeCalls = 0;
  const candidate = {
    infoHash: HASH,
    name: 'GER-4K',
    title: 'Movie.2024.2160p.WEB-DL.GERMAN\n💾 3 GB\n🇩🇪',
    behaviorHints: { filename: 'Movie.mkv' }
  };
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 10,
      codecProbeWaitMs: 0
    }),
    torrentio: { getStreams: async () => [candidate] },
    torrServer: { resolveFileId: async () => null },
    codecProbe: {
      setResolveObserver(fn) {
        observer = fn;
      },
      async probeCandidates(items) {
        probeCalls += 1;
        for (const item of items) {
          observer?.(item.infoHash, item.filename, {
            id: null,
            status: {
              file_stats: [],
              active_peers: 0,
              total_peers: 5,
              connected_seeders: 0
            }
          });
        }
        return new Map();
      }
    },
    logger: silentLogger()
  });
  const extra = { _base: 'http://host' };

  const first = await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  assert.equal(first.streams.length, 1);
  // The second probe timeout marks the swarm dead and the same request
  // reselects without it.
  const second = await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  assert.equal(second.streams.length, 0);
  const third = await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  assert.equal(third.streams.length, 0);
  assert.equal(probeCalls, 2);
});

test('handleStream uses Cinemeta runtime bitrate budget and probed codec to rank playable streams', async () => {
  const candidates = [
    {
      infoHash: 'a'.repeat(40),
      name: 'GER-4K-REMUX-66GB',
      title: 'Movie.2009.2160p.BluRay.REMUX.HEVC.GERMAN\n👤 50 💾 66.7 GB\n🇩🇪',
      behaviorHints: { filename: 'Remux.mkv' }
    },
    {
      infoHash: 'b'.repeat(40),
      name: 'GER-4K-ENCODE-8GB',
      title: 'Movie.2009.2160p.WEB-DL.HEVC.GERMAN\n👤 50 💾 8 GB\n🇩🇪',
      behaviorHints: { filename: 'Encode.mkv' }
    }
  ];
  const config = baseConfig({
    maxStreams: 10,
    streamMaxBitrateMbps: 30,
    streamDemoteVideoCodecs: ['av1'],
    streamSortKeys: ['quality', 'seeders']
  });
  const addon = createAddon({
    config,
    metadata: {
      async getTitleInfo() {
        return {
          name: 'Movie',
          year: 2009,
          titles: ['Movie'],
          originalLanguage: 'eng',
          runtimeMinutes: 153
        };
      }
    },
    torrentio: { getStreams: async () => candidates },
    torrServer: { resolveFileId: async () => 1 },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(
    result.streams.map((stream) => stream.name),
    ['GER-4K-ENCODE-8GB', 'GER-4K-REMUX-66GB']
  );

  // A probed AV1 result overrides a title with no codec keyword and demotes
  // it below a compatible HEVC stream; the label shows the probed codec.
  const av1Hash = 'c'.repeat(40);
  const hevcHash = 'd'.repeat(40);
  const av1Candidates = [
    {
      infoHash: av1Hash,
      name: 'GER-4K-A',
      title: 'Movie.2009.2160p.WEB-DL.GERMAN\n👤 50 💾 3 GB\n🇩🇪',
      behaviorHints: { filename: 'A.mkv' }
    },
    {
      infoHash: hevcHash,
      name: 'GER-1080p-B',
      title: 'Movie.2009.1080p.WEB-DL.GERMAN\n👤 50 💾 2 GB\n🇩🇪',
      behaviorHints: { filename: 'B.mkv' }
    }
  ];
  const probeResults = {
    [`${av1Hash}:A.mkv`]: {
      status: 'ok',
      video: { codec: 'av1', width: 3840, height: 2160, bitDepth: 10 },
      audio: []
    },
    [`${hevcHash}:B.mkv`]: {
      status: 'ok',
      video: { codec: 'hevc', width: 1920, height: 1080, bitDepth: 10 },
      audio: []
    }
  };
  const probedAddon = createAddon({
    config: baseConfig({
      maxStreams: 10,
      codecProbeWaitMs: 0,
      streamDemoteVideoCodecs: ['av1']
    }),
    torrentio: { getStreams: async () => av1Candidates },
    torrServer: { resolveFileId: async () => 1 },
    codecProbe: {
      setResolveObserver() {},
      getVersion: () => 1,
      async probeCandidates(items) {
        const result = new Map();
        for (const item of items) {
          const value = probeResults[`${item.infoHash}:${item.filename}`];
          if (value) result.set(`${item.infoHash}:${item.filename}`, value);
        }
        return result;
      }
    },
    logger: silentLogger()
  });
  const probed = await probedAddon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(
    probed.streams.map((stream) => stream.name),
    ['GER-1080p-B', 'GER-4K-A']
  );
  assert.match(probed.streams[1].title, /Video: AV1 10-bit 3840x2160/);
});

test('expired healthy swarm health invalidates cached selection order', async () => {
  let clock = 1000;
  const promotedHash = 'a'.repeat(40);
  const unverifiedHash = 'b'.repeat(40);
  const candidates = [
    {
      infoHash: promotedHash,
      name: 'COMET-1080p-A',
      title: 'Movie.2009.1080p.BluRay.HEVC.GERMAN\n💾 3 GB\n🇩🇪',
      behaviorHints: { filename: 'A.mkv' },
      source: 'comet'
    },
    {
      infoHash: unverifiedHash,
      name: 'COMET-4K-B',
      title: 'Movie.2009.2160p.BluRay.HEVC.GERMAN\n💾 8 GB\n🇩🇪',
      behaviorHints: { filename: 'B.mkv' },
      source: 'comet'
    }
  ];
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 10,
      streamPrefetchCount: 0,
      streamQualitySeedFloors: { 5: 8, 3: 4 }
    }),
    torrentio: { getStreams: async () => candidates },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename) {
        if (infoHash === promotedHash) {
          return {
            id: 1,
            status: {
              file_stats: [{ id: 1, path: filename, length: 1000 }],
              active_peers: 10,
              total_peers: 20,
              connected_seeders: 10
            }
          };
        }
        return { id: null, status: null };
      }
    },
    logger: silentLogger(),
    now: () => clock
  });
  const extra = { _base: 'http://host' };

  // Establish healthy observed-peer health for A via /play.
  const playUrl = await addon.resolvePlayUrl({
    type: 'movie',
    id: 'tt1',
    infoHash: promotedHash,
    filename: 'A.mkv',
    fileIndex: 0
  });
  assert.ok(playUrl);
  const first = await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  assert.deepEqual(
    first.streams.map((stream) => stream.name),
    ['COMET-1080p-A', 'COMET-4K-B']
  );

  // After the 5-minute health TTL the promoted row reverts to unknown-seed
  // tier and the cached selection version must be invalidated.
  clock += 5 * 60_000 + 1;
  const second = await addon.handleStream({ type: 'movie', id: 'tt1', extra });
  assert.deepEqual(
    second.streams.map((stream) => stream.name),
    ['COMET-4K-B', 'COMET-1080p-A']
  );
});

test('handleStream schedules background verification for unselected Comet candidates', async () => {
  const healthyCandidates = [
    {
      infoHash: 'a'.repeat(40),
      name: 'ENG-4K-100',
      title: 'Movie.2009.2160p.WEB-DL.HEVC\n👤 100 💾 8 GB\n🇬🇧',
      behaviorHints: { filename: 'Eng.mkv' }
    },
    {
      infoHash: 'b'.repeat(40),
      name: 'ENG-1080p-90',
      title: 'Movie.2009.1080p.WEB-DL.HEVC\n👤 90 💾 3 GB\n🇬🇧',
      behaviorHints: { filename: 'Eng2.mkv' }
    }
  ];
  const cometHash = 'c'.repeat(40);
  const germanComet = {
    infoHash: cometHash,
    name: 'COMET-German-1080p',
    title: 'Movie.2009.1080p.BluRay.HEVC.GERMAN\n💾 2 GB\n🇩🇪',
    behaviorHints: { filename: 'German.mkv' },
    source: 'comet'
  };
  const probeCalls = [];
  const addon = createAddon({
    config: baseConfig({
      maxStreams: 1,
      streamPrefetchCount: 0,
      codecProbeWaitMs: 0,
      streamDemoteVideoCodecs: []
    }),
    metadata: {
      async getTitleInfo() {
        return {
          name: 'Movie',
          year: 2009,
          titles: ['Movie'],
          originalLanguage: 'eng',
          runtimeMinutes: null
        };
      }
    },
    torrentio: { getStreams: async () => [...healthyCandidates, germanComet] },
    torrServer: { resolveFileId: async () => 1 },
    codecProbe: {
      setResolveObserver() {},
      getVersion: () => 0,
      async probeCandidates(items, options) {
        probeCalls.push({ items, options });
        return new Map();
      }
    },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(
    probeCalls.some((call) =>
      call.items.some((item) => item.infoHash === cometHash)
    ),
    'the unselected Comet candidate should be queued for metadata verification'
  );
});

test('readiness gate skips heavy remuxes, races normal candidates and returns only the ready stream', async () => {
  const heavyHash = 'a'.repeat(40);
  const slowGermanHash = 'b'.repeat(40);
  const readyEnglishHash = 'c'.repeat(40);
  const candidates = [
    {
      infoHash: heavyHash,
      name: 'Torrentio\n4k',
      title:
        'Movie.2009.2160p.UHD.BluRay.REMUX.HEVC.GERMAN\n👤 50 💾 60 GB\n🇩🇪',
      behaviorHints: { filename: 'Movie.2009.2160p.REMUX.GERMAN.mkv' }
    },
    {
      infoHash: slowGermanHash,
      name: 'Torrentio\n4k',
      title: 'Movie.2009.2160p.WEB-DL.HEVC.GERMAN\n👤 20 💾 12 GB\n🇩🇪',
      behaviorHints: { filename: 'Movie.2009.2160p.WEB-DL.GERMAN.mkv' }
    },
    {
      infoHash: readyEnglishHash,
      name: 'Torrentio\n1080p',
      title: 'Movie.2009.1080p.WEB-DL.H264.ENGLISH\n👤 80 💾 8 GB\n🇬🇧',
      behaviorHints: { filename: 'Movie.2009.1080p.WEB-DL.ENGLISH.mkv' }
    }
  ];
  const fileIds = new Map([
    [heavyHash, 1],
    [slowGermanHash, 2],
    [readyEnglishHash, 3]
  ]);
  const warmCalls = [];
  const aborted = [];
  const codecProbeCalls = [];
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 200,
      streamReadinessProbeCount: 4,
      streamReadinessReadyBytes: 2048,
      streamReadinessCodecProbeWaitMs: 250,
      streamPrefetchBytes: 2048,
      maxStreams: 15
    }),
    torrentio: { getStreams: async () => candidates },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename) {
        return {
          id: fileIds.get(infoHash),
          status: {
            file_stats: [{ id: fileIds.get(infoHash), path: filename }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, index, bytes, signal, onFirstByte }) {
        warmCalls.push({ infoHash, index, bytes });
        if (infoHash === readyEnglishHash) {
          if (typeof onFirstByte === 'function') onFirstByte();
          return Promise.resolve(true);
        }
        return new Promise((resolve) => {
          const fail = () => {
            aborted.push(infoHash);
            resolve(false);
          };
          if (signal && signal.aborted) fail();
          else if (signal) signal.addEventListener('abort', fail, { once: true });
        });
      }
    },
    codecProbe: {
      setResolveObserver() {},
      getVersion: () => 0,
      async probeCandidates(items, options) {
        codecProbeCalls.push({ items, options });
        return new Map();
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });

  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(readyEnglishHash));
  assert.equal(result.streams[0].url.includes(heavyHash), false);
  assert.equal(
    warmCalls.some((call) => call.infoHash === heavyHash),
    false,
    'heavy remuxes must not be probed when normal candidates exist'
  );
  assert.ok(
    warmCalls.some(
      (call) => call.infoHash === slowGermanHash && call.bytes === 2048
    )
  );
  assert.ok(warmCalls.some((call) => call.infoHash === readyEnglishHash));
  assert.ok(aborted.includes(slowGermanHash));
  assert.equal(codecProbeCalls.length, 1);
  assert.deepEqual(
    codecProbeCalls[0].items.map((item) => item.infoHash),
    [readyEnglishHash],
    'codec probe runs only for the verified ready stream(s)'
  );
  assert.equal(codecProbeCalls[0].options.waitMs, 250);
  assert.equal(codecProbeCalls[0].options.foreground, true);
});

test('readiness gate returns no streams when no candidate produces bytes before the deadline', async () => {
  const hash = 'd'.repeat(40);
  let aborted = false;
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 30,
      streamReadinessProbeCount: 2,
      streamReadinessReadyBytes: 1024,
      streamPrefetchBytes: 1024,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.WEB-DL.GERMAN\n👤 10 💾 8 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.2009.1080p.GERMAN.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus() {
        return {
          id: 2,
          status: {
            file_stats: [{ id: 2, path: 'Movie.2009.1080p.GERMAN.mkv' }],
            active_peers: 2,
            total_peers: 4,
            connected_seeders: 1
          }
        };
      }
    },
    streamWarmup: {
      warm({ signal }) {
        return new Promise((resolve) => {
          const fail = () => {
            aborted = true;
            resolve(false);
          };
          if (signal && signal.aborted) fail();
          else if (signal) signal.addEventListener('abort', fail, { once: true });
        });
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(result.streams, []);
  assert.equal(aborted, true);
});

test('readiness gate falls back to heavy candidates when no normal candidate is available', async () => {
  const hash = 'e'.repeat(40);
  let warmCalls = 0;
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 200,
      streamReadinessProbeCount: 2,
      streamReadinessReadyBytes: 1024,
      streamPrefetchBytes: 1024,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n4k',
          title:
            'Movie.2009.2160p.UHD.BluRay.REMUX.HEVC.GERMAN\n👤 20 💾 60 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.2009.2160p.REMUX.GERMAN.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus() {
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: 'Movie.2009.2160p.REMUX.GERMAN.mkv' }],
            active_peers: 20,
            total_peers: 30,
            connected_seeders: 10
          }
        };
      }
    },
    streamWarmup: {
      warm({ onFirstByte }) {
        warmCalls += 1;
        if (typeof onFirstByte === 'function') onFirstByte();
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(warmCalls, 1);
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(hash));
});

test('readiness gate does not accept first bytes that stall before the ready byte target', async () => {
  const hash = 'f'.repeat(40);
  let aborted = false;
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 30,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.WEB-DL.GERMAN\n👤 10 💾 8 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.2009.1080p.GERMAN.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus() {
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: 'Movie.2009.1080p.GERMAN.mkv' }],
            active_peers: 2,
            total_peers: 4,
            connected_seeders: 1
          }
        };
      }
    },
    streamWarmup: {
      warm({ onFirstByte, signal }) {
        if (typeof onFirstByte === 'function') onFirstByte();
        return new Promise((resolve) => {
          const fail = () => {
            aborted = true;
            resolve(false);
          };
          if (signal && signal.aborted) fail();
          else if (signal) signal.addEventListener('abort', fail, { once: true });
        });
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(result.streams, []);
  assert.equal(aborted, true);
});

test('readiness gate considers normal candidates outside the top maxStreams selection window', async () => {
  const heavyHash = '1'.repeat(40);
  const slowHash = '2'.repeat(40);
  const readyHash = '3'.repeat(40);
  const candidates = [
    {
      infoHash: heavyHash,
      name: 'Torrentio\n4k',
      title:
        'Movie.2009.2160p.UHD.BluRay.REMUX.HEVC.GERMAN\n👤 50 💾 60 GB\n🇩🇪',
      behaviorHints: { filename: 'Movie.2009.2160p.REMUX.GERMAN.mkv' }
    },
    {
      infoHash: slowHash,
      name: 'Torrentio\n1080p',
      title: 'Movie.2009.1080p.WEB-DL.GERMAN\n💾 6 GB\n🇩🇪',
      behaviorHints: { filename: 'Movie.2009.1080p.WEB-DL.GERMAN.mkv' }
    },
    {
      infoHash: readyHash,
      name: 'Torrentio\n1080p',
      title: 'Movie.2009.1080p.WEB-DL.GERMAN\n👤 100 💾 6 GB\n🇩🇪',
      behaviorHints: { filename: 'Movie.2009.1080p.WEB-DL.GERMAN.mkv' }
    }
  ];
  const fileIds = new Map([
    [heavyHash, 1],
    [slowHash, 2],
    [readyHash, 3]
  ]);
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 200,
      streamReadinessProbeCount: 2,
      streamReadinessReadyBytes: 1024,
      maxStreams: 1
    }),
    torrentio: { getStreams: async () => candidates },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename) {
        return {
          id: fileIds.get(infoHash),
          status: {
            file_stats: [{ id: fileIds.get(infoHash), path: filename }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, signal }) {
        if (infoHash === readyHash) return Promise.resolve(true);
        return new Promise((resolve) => {
          const fail = () => resolve(false);
          if (signal && signal.aborted) fail();
          else if (signal) signal.addEventListener('abort', fail, { once: true });
        });
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(readyHash));
});

test('readiness gate probes a plausible healthy English fallback before a tiny placeholder-size row', async () => {
  const germanHash = 'e1'.repeat(20);
  const tinyHash = 'e2'.repeat(20);
  const healthyHash = 'e3'.repeat(20);
  const fileIds = new Map([
    [germanHash, 1],
    [tinyHash, 2],
    [healthyHash, 3]
  ]);
  const warmCalls = [];
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 300,
      streamReadinessProbeCount: 2,
      streamReadinessReadyBytes: 1024,
      streamReadinessPreferredGraceMs: 50,
      streamReadinessReadyResults: 1,
      codecProbeWaitMs: 0,
      maxStreams: 10
    }),
    metadata: {
      async getTitleInfo() {
        return {
          name: 'Movie',
          year: 2024,
          titles: ['Movie'],
          originalLanguage: 'eng',
          runtimeMinutes: 167
        };
      }
    },
    torrentio: {
      getStreams: async () => [
        {
          infoHash: germanHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2024.1080p.WEB-DL.HEVC.GERMAN\n👤 15 💾 4.13 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.2024.1080p.WEB-DL.HEVC.GERMAN.mkv' }
        },
        {
          infoHash: tinyHash,
          name: 'Torrentio\n2160p',
          title: 'Movie.2024.2160p.WEB-DL.HEVC.ENGLISH\n👤 47 💾 622 KB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2024.2160p.WEB-DL.HEVC.ENGLISH.mkv' }
        },
        {
          infoHash: healthyHash,
          name: 'Torrentio\n2160p',
          title: 'Movie.2024.2160p.WEB-DL.HEVC.ENGLISH\n👤 190 💾 3.46 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2024.2160p.WEB-DL.HEVC.ENGLISH.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename) {
        return {
          id: fileIds.get(infoHash),
          status: {
            file_stats: [{ id: fileIds.get(infoHash), path: filename }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, signal }) {
        warmCalls.push(infoHash);
        if (infoHash === healthyHash) return Promise.resolve(true);
        return new Promise((resolve) => {
          const fail = () => resolve(false);
          if (signal && signal.aborted) fail();
          else if (signal) signal.addEventListener('abort', fail, { once: true });
        });
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });

  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(healthyHash));
  assert.equal(
    warmCalls.includes(tinyHash),
    false,
    'placeholder sub-MB size must not outrank a real encoded English fallback'
  );
  assert.ok(warmCalls.includes(germanHash));
});

test('readiness gate puts low-quality placeholder 4K rows behind plausible 1080p fallbacks', async () => {
  const placeholderOne = 'f1'.repeat(20);
  const placeholderTwo = 'f2'.repeat(20);
  const healthy = 'f3'.repeat(20);
  const fileIds = new Map([
    [placeholderOne, 1],
    [placeholderTwo, 2],
    [healthy, 3]
  ]);
  const warmCalls = [];
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 300,
      streamReadinessProbeCount: 2,
      streamReadinessReadyBytes: 1024,
      streamReadinessPreferredGraceMs: 0,
      streamReadinessReadyResults: 1,
      streamReadinessCodecProbeWaitMs: 0,
      maxStreams: 10
    }),
    metadata: {
      async getTitleInfo() {
        return {
          name: 'Movie',
          year: 2024,
          titles: ['Movie'],
          originalLanguage: 'eng',
          runtimeMinutes: 167
        };
      }
    },
    torrentio: {
      getStreams: async () => [
        {
          infoHash: placeholderOne,
          name: 'Torrentio\n2160p',
          title: 'Movie.2024.2160p.WEB-DL.HEVC.ENGLISH\n👤 500 💾 622 KB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2024.2160p.PlaceholderOne.mkv' }
        },
        {
          infoHash: placeholderTwo,
          name: 'Torrentio\n2160p',
          title: 'Movie.2024.2160p.WEB-DL.HEVC.ENGLISH\n👤 47 💾 622 KB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2024.2160p.PlaceholderTwo.mkv' }
        },
        {
          infoHash: healthy,
          name: 'Torrentio\n1080p',
          title: 'Movie.2024.1080p.WEB-DL.H264.ENGLISH\n👤 100 💾 1.4 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2024.1080p.WEB-DL.H264.ENGLISH.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash) {
        return {
          id: fileIds.get(infoHash),
          status: {
            file_stats: [{ id: fileIds.get(infoHash), path: `${infoHash}.mkv` }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, signal, onComplete }) {
        warmCalls.push(infoHash);
        if (infoHash === healthy) {
          if (typeof onComplete === 'function') {
            onComplete({
              received: 1024,
              totalBytes: Math.round(1.4 * 1024 ** 3)
            });
          }
          return Promise.resolve(true);
        }
        return new Promise((resolve) => {
          const fail = () => resolve(false);
          if (signal && signal.aborted) fail();
          else if (signal) signal.addEventListener('abort', fail, { once: true });
        });
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(healthy));
  assert.ok(warmCalls.includes(healthy));
  assert.equal(warmCalls.includes(placeholderOne), false);
  assert.equal(warmCalls.includes(placeholderTwo), false);
});

test('readiness gate rejects an implausibly small warmed file even when it reports ready', async () => {
  const hash = 'f4'.repeat(20);
  let warmCalls = 0;
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 200,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 8 * 1024 * 1024,
      streamReadinessPreferredGraceMs: 0,
      streamReadinessReadyResults: 1,
      streamReadinessCodecProbeWaitMs: 0,
      maxStreams: 10
    }),
    metadata: {
      async getTitleInfo() {
        return {
          name: 'Movie',
          year: 2024,
          titles: ['Movie'],
          originalLanguage: 'eng',
          runtimeMinutes: 167
        };
      }
    },
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n2160p',
          title: 'Movie.2024.2160p.WEB-DL.HEVC.ENGLISH\n👤 47 💾 622 KB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2024.2160p.Placeholder.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus() {
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: 'Movie.2024.2160p.Placeholder.mkv' }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ onFirstByte, onComplete }) {
        warmCalls += 1;
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 622 * 1024, totalBytes: 622 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(warmCalls, 1);
  assert.deepEqual(result.streams, []);
});

test('readiness gate treats exactly 0.5 Mbps as plausible and uses unknown-runtime fallback', async () => {
  const low = 'f5'.repeat(20);
  const boundary = 'f6'.repeat(20);
  const warmCalls = [];
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 300,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      streamReadinessPreferredGraceMs: 0,
      streamReadinessReadyResults: 1,
      streamReadinessCodecProbeWaitMs: 0,
      maxStreams: 10
    }),
    metadata: {
      async getTitleInfo() {
        return {
          name: 'Movie',
          year: 2024,
          titles: ['Movie'],
          originalLanguage: 'eng',
          runtimeMinutes: 60
        };
      }
    },
    torrentio: {
      getStreams: async () => [
        {
          infoHash: low,
          name: 'Torrentio\n2160p',
          title: 'Movie.2024.2160p.WEB-DL.HEVC.ENGLISH\n👤 200 💾 210 MB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2024.2160p.Low.mkv' }
        },
        {
          infoHash: boundary,
          name: 'Torrentio\n1080p',
          title: 'Movie.2024.1080p.WEB-DL.H264.ENGLISH\n👤 2 💾 215 MB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2024.1080p.Boundary.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash) {
        const id = infoHash === boundary ? 2 : 1;
        return {
          id,
          status: {
            file_stats: [{ id, path: `${infoHash}.mkv` }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, onFirstByte, onComplete }) {
        warmCalls.push(infoHash);
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 215 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(boundary));
  assert.deepEqual(warmCalls, [boundary]);

  const unknownRuntime = 'f7'.repeat(20);
  const unknownWarmCalls = [];
  const unknownAddon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 200,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      streamReadinessPreferredGraceMs: 0,
      streamReadinessReadyResults: 1,
      streamReadinessCodecProbeWaitMs: 0,
      maxStreams: 10
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: unknownRuntime,
          name: 'Torrentio\n1080p',
          title: 'Movie.2024.1080p.WEB-DL.H264.ENGLISH\n👤 10 💾 5 MB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2024.Short.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus() {
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: 'Movie.2024.Short.mkv' }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, onFirstByte, onComplete }) {
        unknownWarmCalls.push(infoHash);
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 5 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });
  const unknownResult = await unknownAddon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(unknownResult.streams.length, 1);
  assert.ok(unknownResult.streams[0].url.includes(unknownRuntime));
  assert.deepEqual(unknownWarmCalls, [unknownRuntime]);
});

test('readiness gate probes a shared infoHash alias only once so healthy candidates keep a slot', async () => {
  const duplicate = 'f8'.repeat(20);
  const healthy = 'f9'.repeat(20);
  const warmCalls = [];
  const fileIds = new Map([
    [duplicate, 1],
    [healthy, 2]
  ]);
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 300,
      streamReadinessProbeCount: 2,
      streamReadinessReadyBytes: 1024,
      streamReadinessPreferredGraceMs: 0,
      streamReadinessReadyResults: 1,
      streamReadinessCodecProbeWaitMs: 0,
      maxStreams: 10
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: duplicate,
          name: 'Torrentio\n1080p',
          title: 'Movie.2024.1080p.WEB-DL.H264.ENGLISH\n👤 10 💾 2 GB\n🇬🇧',
          behaviorHints: { filename: 'readme.mkv' }
        },
        {
          infoHash: duplicate,
          name: 'Torrentio\n1080p',
          title: 'Movie.2024.1080p.WEB-DL.H264.ENGLISH\n👤 10 💾 2 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2024.1080p.WEB-DL.H264.ENGLISH.mkv' }
        },
        {
          infoHash: healthy,
          name: 'Torrentio\n1080p',
          title: 'Movie.2024.1080p.WEB-DL.H264.ENGLISH\n👤 5 💾 2 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2024.1080p.Healthy.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash) {
        return {
          id: fileIds.get(infoHash),
          status: {
            file_stats: [{ id: fileIds.get(infoHash), path: `${infoHash}.mkv` }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, signal, onComplete }) {
        warmCalls.push(infoHash);
        if (infoHash === healthy) {
          if (typeof onComplete === 'function') {
            onComplete({
              received: 1024,
              totalBytes: Math.round(1.4 * 1024 ** 3)
            });
          }
          return Promise.resolve(true);
        }
        return new Promise((resolve) => {
          const fail = () => resolve(false);
          if (signal && signal.aborted) fail();
          else if (signal) signal.addEventListener('abort', fail, { once: true });
        });
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(healthy));
  assert.equal(
    warmCalls.filter((hash) => hash === duplicate).length,
    1,
    'shared infoHash alias rows must consume only one probe slot'
  );
  assert.ok(warmCalls.includes(healthy));
});

test('readiness gate ignores trailer and CAM-only rows instead of returning them', async () => {
  const trailer = 'fa'.repeat(20);
  const cam = 'fb'.repeat(20);
  const warmCalls = [];
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 200,
      streamReadinessProbeCount: 2,
      streamReadinessReadyBytes: 1024,
      streamReadinessPreferredGraceMs: 0,
      streamReadinessReadyResults: 1,
      streamReadinessCodecProbeWaitMs: 0,
      maxStreams: 10
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: trailer,
          name: 'Torrentio\n2160p',
          title: 'Movie.2024.Trailer.2.2160p.ENGLISH\n👤 500 💾 0.7 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2024.Trailer.2.2160p.mkv' }
        },
        {
          infoHash: cam,
          name: 'Torrentio\n4k HDCAM',
          title: 'Movie.2024.1080p.HDCAM.GERMAN\n👤 999 💾 2 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.2024.HDCAM.GERMAN.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus() {
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: 'Movie.mkv' }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ onFirstByte, onComplete }) {
        warmCalls.push(true);
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(result.streams, []);
  assert.deepEqual(warmCalls, []);
});

test('readiness gate round-robins unknown-language fallback groups instead of queuing them last', async () => {
  const german = 'fc'.repeat(20);
  const fallback = 'fd'.repeat(20);
  const warmCalls = [];
  const fileIds = new Map([
    [german, 1],
    [fallback, 2]
  ]);
  const addon = createAddon({
    config: baseConfig({
      streamAllowUnknownLanguages: true,
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 300,
      streamReadinessProbeCount: 2,
      streamReadinessReadyBytes: 1024,
      streamReadinessPreferredGraceMs: 0,
      streamReadinessReadyResults: 1,
      streamReadinessCodecProbeWaitMs: 0,
      maxStreams: 10
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: german,
          name: 'Torrentio\n1080p',
          title: 'Movie.2024.1080p.WEB-DL.H264.GERMAN\n👤 10 💾 4 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.2024.1080p.GERMAN.mkv' }
        },
        {
          infoHash: fallback,
          name: 'Torrentio\n1080p',
          title: 'Movie.2024.1080p.WEB-DL.H264\n👤 100 💾 4 GB',
          behaviorHints: { filename: 'Movie.2024.1080p.Fallback.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash) {
        return {
          id: fileIds.get(infoHash),
          status: {
            file_stats: [{ id: fileIds.get(infoHash), path: `${infoHash}.mkv` }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, signal, onComplete }) {
        warmCalls.push(infoHash);
        if (infoHash === fallback) {
          if (typeof onComplete === 'function') {
            onComplete({
              received: 1024,
              totalBytes: Math.round(1.4 * 1024 ** 3)
            });
          }
          return Promise.resolve(true);
        }
        return new Promise((resolve) => {
          const fail = () => resolve(false);
          if (signal && signal.aborted) fail();
          else if (signal) signal.addEventListener('abort', fail, { once: true });
        });
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(fallback));
  assert.ok(warmCalls.includes(fallback));
});

test('readiness gate prefers compatible normal encodes over demoted TV codecs', async () => {
  const av1Hash = '4'.repeat(40);
  const h264Hash = '5'.repeat(40);
  const fileIds = new Map([
    [av1Hash, 1],
    [h264Hash, 2]
  ]);
  const warmCalls = [];
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 200,
      streamReadinessProbeCount: 4,
      streamReadinessReadyBytes: 1024,
      streamDemoteVideoCodecs: ['av1', 'vc1'],
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: av1Hash,
          name: 'Comet\n2160p',
          title: 'Movie.2009.2160p.AV1.GERMAN\n👤 200 💾 3 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.2009.2160p.AV1.GERMAN.mkv' }
        },
        {
          infoHash: h264Hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.H264.ENGLISH\n👤 50 💾 6 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2009.1080p.H264.ENGLISH.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename) {
        return {
          id: fileIds.get(infoHash),
          status: {
            file_stats: [{ id: fileIds.get(infoHash), path: filename }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash }) {
        warmCalls.push(infoHash);
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(h264Hash));
  assert.equal(
    warmCalls.includes(av1Hash),
    false,
    'AV1 must not be probed while a compatible normal encode exists'
  );
  assert.ok(warmCalls.includes(h264Hash));
});

test('readiness gate rejects a candidate whose post-first-byte transfer is too slow for its bitrate', async () => {
  const hash = '6'.repeat(40);
  let currentTime = 1000;
  let warmCalls = 0;
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 200,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.WEB-DL.GERMAN\n👤 10 💾 10 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.2009.1080p.WEB-DL.GERMAN.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus() {
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: 'Movie.2009.1080p.WEB-DL.GERMAN.mkv' }],
            active_peers: 10,
            total_peers: 20,
            connected_seeders: 5
          }
        };
      }
    },
    metadata: {
      async getTitleInfo() {
        return {
          name: 'Movie',
          year: 2009,
          titles: ['Movie'],
          originalLanguage: 'eng',
          runtimeMinutes: 60
        };
      }
    },
    streamWarmup: {
      warm({ onFirstByte }) {
        warmCalls += 1;
        if (typeof onFirstByte === 'function') onFirstByte();
        currentTime += 5000;
        return Promise.resolve(true);
      }
    },
    now: () => currentTime,
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(warmCalls, 1);
  assert.deepEqual(result.streams, []);
});

test('readiness gate waits a bounded preferred-language grace and returns multiple ready streams in ranking order', async () => {
  const germanHash = '7'.repeat(40);
  const englishHash = '8'.repeat(40);
  const fileIds = new Map([
    [germanHash, 1],
    [englishHash, 2]
  ]);
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 500,
      streamReadinessProbeCount: 4,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 3,
      streamReadinessPreferredGraceMs: 150,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: germanHash,
          name: 'Torrentio\n4k',
          title: 'Movie.2009.2160p.WEB-DL.HEVC.GERMAN\n👤 7 💾 20 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.2009.2160p.GERMAN.mkv' }
        },
        {
          infoHash: englishHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.WEB-DL.H264.ENGLISH\n👤 800 💾 2 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2009.1080p.ENGLISH.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename) {
        return {
          id: fileIds.get(infoHash),
          status: {
            file_stats: [{ id: fileIds.get(infoHash), path: filename }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, onFirstByte, onComplete }) {
        const complete = () => {
          if (typeof onFirstByte === 'function') onFirstByte();
          if (typeof onComplete === 'function') {
            onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
          }
          return true;
        };
        if (infoHash === englishHash) return Promise.resolve(complete());
        return new Promise((resolve) => {
          setTimeout(() => resolve(complete()), 25);
        });
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt0926084',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 2);
  assert.ok(result.streams[0].url.includes(germanHash));
  assert.ok(result.streams[1].url.includes(englishHash));
});

test('readiness gate rejects a short response that reports fewer bytes than the ready target', async () => {
  const hash = '9'.repeat(40);
  let warmCalls = 0;
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 200,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.WEB-DL.GERMAN\n👤 10 💾 2 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.2009.1080p.GERMAN.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus() {
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: 'Movie.2009.1080p.GERMAN.mkv' }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ onFirstByte, onComplete }) {
        warmCalls += 1;
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 512, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(warmCalls, 1);
  assert.deepEqual(result.streams, []);
});

test('readiness gate falls back to demoted normal codecs only after compatible normal probes fail', async () => {
  const h264Hash = 'a1'.repeat(20);
  const av1Hash = 'a2'.repeat(20);
  const remuxHash = 'a3'.repeat(20);
  const warmCalls = [];
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 300,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      streamDemoteVideoCodecs: ['av1', 'vc1'],
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: h264Hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.H264.ENGLISH\n👤 100 💾 5 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2009.1080p.H264.ENGLISH.mkv' }
        },
        {
          infoHash: av1Hash,
          name: 'Comet\n2160p',
          title: 'Movie.2009.2160p.AV1.GERMAN\n👤 50 💾 4 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.2009.2160p.AV1.GERMAN.mkv' }
        },
        {
          infoHash: remuxHash,
          name: 'Torrentio\n4k',
          title: 'Movie.2009.2160p.REMUX.HEVC.ENGLISH\n👤 200 💾 60 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2009.2160p.REMUX.ENGLISH.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash) {
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: `${infoHash}.mkv` }],
            active_peers: 2,
            total_peers: 3,
            connected_seeders: 1
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, onFirstByte, onComplete }) {
        warmCalls.push(infoHash);
        if (infoHash === h264Hash) return Promise.resolve(false);
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(warmCalls, [h264Hash, av1Hash]);
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(av1Hash));
  assert.equal(warmCalls.includes(remuxHash), false);
});

test('readiness gate refills failed normal slots with the next compatible normal candidate', async () => {
  const failHash = 'b1'.repeat(20);
  const readyHash = 'b2'.repeat(20);
  const warmCalls = [];
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 300,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: failHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.H264.ENGLISH\n👤 500 💾 4 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2009.1080p.FAIL.mkv' }
        },
        {
          infoHash: readyHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.H264.ENGLISH\n👤 100 💾 4 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.2009.1080p.READY.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus() {
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: 'Movie.mkv' }],
            active_peers: 2,
            total_peers: 3,
            connected_seeders: 1
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, onFirstByte, onComplete }) {
        warmCalls.push(infoHash);
        if (infoHash === failHash) return Promise.resolve(false);
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(warmCalls, [failHash, readyHash]);
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(readyHash));
});

test('readiness gate briefly probes the selected winner and exposes actual codec/audio labels', async () => {
  const hash = 'c1'.repeat(20);
  const filename = 'Movie.2009.2160p.HDR.HEVC.GERMAN.mkv';
  let probeOptions = null;
  const codecKey = `${hash}:${filename}`;
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 200,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      streamReadinessCodecProbeWaitMs: 250,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n4k',
          title: 'Movie.2009.2160p.HDR.HEVC.GERMAN\n👤 20 💾 20 GB\n🇩🇪',
          behaviorHints: { filename }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus() {
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: filename }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ onFirstByte, onComplete }) {
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    codecProbe: {
      setResolveObserver() {},
      getVersion: () => 0,
      async probeCandidates(items, options) {
        probeOptions = options;
        const map = new Map();
        if (items.some((item) => item.infoHash === hash && item.filename === filename)) {
          map.set(codecKey, {
            status: 'ok',
            video: {
              codec: 'hevc',
              bitDepth: 10,
              width: 3840,
              height: 1600
            },
            audio: [
              { codec: 'dts', layout: '5.1', language: 'ger' },
              { codec: 'dts', layout: '7.1', language: 'eng' }
            ]
          });
        }
        return map;
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(probeOptions.waitMs, 250);
  assert.equal(probeOptions.foreground, true);
  assert.equal(result.streams.length, 1);
  assert.match(result.streams[0].title, /Video: HEVC 10-bit 3840x1600/);
  assert.match(result.streams[0].title, /Audio codec: DTS 5\.1, DTS 7\.1/);
});

test('handleStream registers candidate tracker lists with TorrServer before streaming', async () => {
  const hash = 'd1'.repeat(20);
  const remembered = [];
  const addon = createAddon({
    config: baseConfig(),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.GERMAN\n👤 10 💾 4 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.2009.1080p.GERMAN.mkv' },
          sources: [
            'tracker:udp://tracker.opentrackr.org:1337/announce',
            'dht:' + hash,
            'tracker:https://bt.example/ann'
          ]
        }
      ]
    },
    torrServer: {
      rememberTrackers(infoHash, trackers) {
        remembered.push({ infoHash, trackers });
      },
      resolveFileId: async () => 1
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host', prefetch: false }
  });
  assert.equal(result.streams.length, 1);
  assert.deepEqual(remembered, [
    {
      infoHash: hash,
      trackers: [
        'udp://tracker.opentrackr.org:1337/announce',
        'https://bt.example/ann'
      ]
    }
  ]);
});

test('readiness gate aborts cancelled metadata lookups and drops cancelled probe torrents', async () => {
  const slowHash = 'e1'.repeat(20);
  const readyHash = 'e2'.repeat(20);
  let slowSignal = null;
  let slowResolved = false;
  const dropped = [];
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 300,
      streamReadinessProbeCount: 2,
      streamReadinessReadyBytes: 1024,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: slowHash,
          name: 'Torrentio\n4k',
          title: 'Movie.2009.2160p.WEB-DL.GERMAN\n👤 20 💾 12 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.Slow.mkv' }
        },
        {
          infoHash: readyHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.WEB-DL.ENGLISH\n👤 80 💾 4 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.Ready.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename, options) {
        if (infoHash === readyHash) {
          return {
            id: 2,
            status: {
              file_stats: [{ id: 2, path: filename }],
              active_peers: 3,
              total_peers: 5,
              connected_seeders: 2
            }
          };
        }
        slowSignal = options?.signal || null;
        return new Promise((resolve) => {
          const finish = () => {
            slowResolved = true;
            resolve({ id: null, aborted: true, added: true });
          };
          if (slowSignal?.aborted) finish();
          else slowSignal?.addEventListener('abort', finish, { once: true });
        });
      },
      async dropTorrent(infoHash) {
        dropped.push(infoHash);
        return true;
      }
    },
    streamWarmup: {
      warm({ infoHash, onFirstByte, onComplete }) {
        if (infoHash !== readyHash) return Promise.resolve(false);
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(readyHash));
  assert.equal(slowSignal?.aborted, true);
  assert.equal(slowResolved, true);
  assert.deepEqual(dropped, [slowHash]);
});

test('readiness gate persists ready/slow health through the configured state file', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moisa-addon-state-'));
  const statePath = path.join(dir, 'readiness.json');
  const hash = 'f1'.repeat(20);
  const filename = 'Movie.2009.1080p.GERMAN.mkv';
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 200,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      streamReadinessStatePath: statePath,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.GERMAN\n👤 20 💾 4 GB\n🇩🇪',
          behaviorHints: { filename }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus() {
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: filename }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ onFirstByte, onComplete }) {
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(raw.version, 1);
  const saved = raw.entries.find((entry) => entry.key === `${hash}:${filename}`);
  assert.equal(saved.status, 'ready');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readiness gate drops probe-confirmed complete-foreign winners', async () => {
  const hash = 'aa'.repeat(20);
  const filename = 'Movie.2009.1080p.GERMAN.mkv';
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 200,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      streamReadinessCodecProbeWaitMs: 200,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.GERMAN\n👤 10 💾 4 GB\n🇩🇪',
          behaviorHints: { filename }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus() {
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: filename }],
            active_peers: 2,
            total_peers: 3,
            connected_seeders: 1
          }
        };
      }
    },
    streamWarmup: {
      warm({ onFirstByte, onComplete }) {
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    codecProbe: {
      setResolveObserver() {},
      getVersion: () => 0,
      async probeCandidates(items) {
        const map = new Map();
        for (const item of items) {
          map.set(`${item.infoHash}:${item.filename}`, {
            status: 'ok',
            video: { codec: 'h264', bitDepth: 8, width: 1920, height: 800 },
            audio: [{ codec: 'ac3', layout: '5.1', language: 'fre' }]
          });
        }
        return map;
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(result.streams, []);
});

test('readiness gate demotes a probe-confirmed AV1 winner behind a compatible winner', async () => {
  const av1Hash = 'ab'.repeat(20);
  const h264Hash = 'ac'.repeat(20);
  const fileIds = new Map([
    [av1Hash, 1],
    [h264Hash, 2]
  ]);
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 300,
      streamReadinessProbeCount: 2,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 2,
      streamReadinessCodecProbeWaitMs: 250,
      streamDemoteVideoCodecs: ['av1', 'vc1'],
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: av1Hash,
          name: 'Torrentio\n4k',
          title: 'Movie.2009.2160p.GERMAN\n👤 20 💾 10 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.CandidateOne.mkv' }
        },
        {
          infoHash: h264Hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.ENGLISH\n👤 20 💾 6 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.H264.ENGLISH.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash) {
        return {
          id: fileIds.get(infoHash),
          status: {
            file_stats: [{ id: fileIds.get(infoHash), path: `${infoHash}.mkv` }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ onFirstByte, onComplete }) {
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    codecProbe: {
      setResolveObserver() {},
      getVersion: () => 0,
      async probeCandidates(items) {
        const map = new Map();
        for (const item of items) {
          if (item.infoHash === av1Hash) {
            map.set(`${item.infoHash}:${item.filename}`, {
              status: 'ok',
              video: { codec: 'av1', bitDepth: 10, width: 3840, height: 2160 },
              audio: [{ codec: 'opus', layout: '5.1', language: 'ger' }]
            });
          } else if (item.infoHash === h264Hash) {
            map.set(`${item.infoHash}:${item.filename}`, {
              status: 'ok',
              video: { codec: 'h264', bitDepth: 8, width: 1920, height: 800 },
              audio: [{ codec: 'aac', layout: '5.1', language: 'eng' }]
            });
          }
        }
        return map;
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 2);
  assert.ok(result.streams[0].url.includes(h264Hash));
  assert.ok(result.streams[1].url.includes(av1Hash));
});

test('readiness gate probes normal candidates beyond the old eight-entry tier cap', async () => {
  const candidates = Array.from({ length: 10 }, (_, index) => {
    const hash = (index + 1).toString(16).padStart(2, '0').repeat(20);
    return {
      infoHash: hash,
      name: 'Torrentio\n1080p',
      title: 'Movie.2009.1080p.H264.GERMAN\n👤 50 💾 5 GB\n🇩🇪',
      behaviorHints: { filename: `Movie.${index}.mkv` }
    };
  });
  const readyHash = candidates[9].infoHash;
  const warmCalls = [];
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 300,
      streamReadinessProbeCount: 4,
      streamReadinessReadyBytes: 1024,
      maxStreams: 15
    }),
    torrentio: { getStreams: async () => candidates },
    torrServer: {
      async resolveFileIdWithStatus(infoHash) {
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: `${infoHash}.mkv` }],
            active_peers: 2,
            total_peers: 3,
            connected_seeders: 1
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, onFirstByte, onComplete }) {
        warmCalls.push(infoHash);
        if (infoHash !== readyHash) return Promise.resolve(false);
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(readyHash));
  assert.equal(warmCalls.length, 10);
});

test('readiness gate refills a freed slot with a queued preferred-language candidate after a fallback becomes ready', async () => {
  const slowGermanHash = 'ad'.repeat(20);
  const readyGermanHash = 'ae'.repeat(20);
  const readyEnglishHash = 'af'.repeat(20);
  const fileIds = new Map([
    [slowGermanHash, 1],
    [readyGermanHash, 2],
    [readyEnglishHash, 3]
  ]);
  const warmCalls = [];
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 400,
      streamReadinessProbeCount: 2,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 2,
      streamReadinessPreferredGraceMs: 100,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: slowGermanHash,
          name: 'Torrentio\n4k',
          title: 'Movie.2009.2160p.H264.GERMAN\n👤 40 💾 12 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.SlowGerman.mkv' }
        },
        {
          infoHash: readyGermanHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.H264.GERMAN\n👤 20 💾 5 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.ReadyGerman.mkv' }
        },
        {
          infoHash: readyEnglishHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.H264.ENGLISH\n👤 80 💾 4 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.ReadyEnglish.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash) {
        return {
          id: fileIds.get(infoHash),
          status: {
            file_stats: [{ id: fileIds.get(infoHash), path: `${infoHash}.mkv` }],
            active_peers: 2,
            total_peers: 4,
            connected_seeders: 1
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, signal, onFirstByte, onComplete }) {
        warmCalls.push(infoHash);
        if (infoHash === slowGermanHash) {
          return new Promise((resolve) => {
            const fail = () => resolve(false);
            if (signal && signal.aborted) fail();
            else if (signal) signal.addEventListener('abort', fail, { once: true });
          });
        }
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.ok(warmCalls.includes(readyGermanHash));
  assert.equal(result.streams.length, 2);
  assert.ok(result.streams[0].url.includes(readyGermanHash));
  assert.ok(result.streams[1].url.includes(readyEnglishHash));
});

test('readiness gate passes its remaining deadline as resolver metadata timeout', async () => {
  const hash = 'b0'.repeat(20);
  let observedTimeoutMs = null;
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 30000,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.GERMAN\n👤 10 💾 4 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.Metadata.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename, options) {
        observedTimeoutMs = options && options.timeoutMs;
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: filename }],
            active_peers: 2,
            total_peers: 3,
            connected_seeders: 1
          }
        };
      }
    },
    streamWarmup: {
      warm({ onFirstByte, onComplete }) {
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(observedTimeoutMs > 8000 && observedTimeoutMs <= 30000);
});

test('readiness gate honors the request result deadline when configured', async () => {
  const hash = 'b1'.repeat(20);
  let aborted = false;
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 300,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      streamResultWaitMs: 40,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.GERMAN\n👤 10 💾 4 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.Deadline.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus() {
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: 'Movie.Deadline.mkv' }],
            active_peers: 2,
            total_peers: 3,
            connected_seeders: 1
          }
        };
      }
    },
    streamWarmup: {
      warm({ signal }) {
        return new Promise((resolve) => {
          const fail = () => {
            aborted = true;
            resolve(false);
          };
          if (signal && signal.aborted) fail();
          else if (signal) signal.addEventListener('abort', fail, { once: true });
        });
      }
    },
    logger: silentLogger()
  });
  const started = Date.now();
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  const elapsed = Date.now() - started;
  assert.deepEqual(result.streams, []);
  assert.equal(aborted, true);
  assert.ok(elapsed < 220, `gate exceeded request deadline (${elapsed}ms)`);
});

test('readiness gate does not drop pre-existing or still-resolving probe torrents', async () => {
  const preExistingHash = 'b2'.repeat(20);
  const sharedHash = 'b3'.repeat(20);
  const readyHash = 'b4'.repeat(20);
  const dropped = [];
  const signals = new Map();
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 300,
      streamReadinessProbeCount: 3,
      streamReadinessReadyBytes: 1024,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: preExistingHash,
          name: 'Torrentio\n4k',
          title: 'Movie.2009.2160p.WEB-DL.GERMAN\n👤 20 💾 12 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.PreExisting.mkv' }
        },
        {
          infoHash: sharedHash,
          name: 'Torrentio\n4k',
          title: 'Movie.2009.2160p.WEB-DL.GERMAN\n👤 15 💾 12 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.Shared.mkv' }
        },
        {
          infoHash: readyHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.WEB-DL.ENGLISH\n👤 80 💾 4 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.Ready.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename, options) {
        if (infoHash === readyHash) {
          return {
            id: 3,
            status: {
              file_stats: [{ id: 3, path: filename }],
              active_peers: 3,
              total_peers: 5,
              connected_seeders: 2
            }
          };
        }
        signals.set(infoHash, options && options.signal);
        return new Promise((resolve) => {
          const finish = () => {
            resolve({
              id: null,
              aborted: true,
              added: infoHash === sharedHash
            });
          };
          const signal = options && options.signal;
          if (signal && signal.aborted) finish();
          else if (signal) signal.addEventListener('abort', finish, { once: true });
        });
      },
      isResolvingHash(hash) {
        return hash === sharedHash;
      },
      async dropTorrent(infoHash) {
        dropped.push(infoHash);
        return true;
      }
    },
    streamWarmup: {
      warm({ infoHash, onFirstByte, onComplete }) {
        if (infoHash !== readyHash) return Promise.resolve(false);
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(result.streams.length, 1);
  assert.equal(signals.get(preExistingHash)?.aborted, true);
  assert.deepEqual(dropped, []);
});

test('formatAudioLine prioritizes German/English and caps long probed language lists', () => {
  const line = formatAudioLine(
    {
      name: 'Comet',
      title: 'Movie.2024.Multi',
      behaviorHints: { filename: 'Movie.mkv' }
    },
    {
      status: 'ok',
      video: { codec: 'hevc', width: 3840, height: 2160, bitDepth: 10 },
      audio: [
        { codec: 'ac3', layout: '5.1', language: 'rus' },
        { codec: 'ac3', layout: '5.1', language: 'ukr' },
        { codec: 'ac3', layout: '5.1', language: 'fre' },
        { codec: 'ac3', layout: '5.1', language: 'spa' },
        { codec: 'ac3', layout: '5.1', language: 'ita' },
        { codec: 'ac3', layout: '5.1', language: 'por' },
        { codec: 'dts', layout: '5.1', language: 'ger' },
        { codec: 'dts', layout: '7.1', language: 'eng' }
      ]
    },
    { languages: ['ger', 'eng'] }
  );
  assert.equal(
    line,
    'Audio: 🇩🇪 German / 🇬🇧 English / 🇷🇺 Russian / 🇺🇦 Ukrainian / 🇫🇷 French / 🇪🇸 Spanish (+2) · Video: HEVC 10-bit 3840x2160 · Audio codec: AC-3 5.1, DTS 5.1, DTS 7.1'
  );
});

test('readiness gate collects additional ready streams within the configured collect window', async () => {
  const germanHash = 'c1'.repeat(20);
  const englishOneHash = 'c2'.repeat(20);
  const englishTwoHash = 'c3'.repeat(20);
  const fileIds = new Map([
    [germanHash, 1],
    [englishOneHash, 2],
    [englishTwoHash, 3]
  ]);
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 1000,
      streamReadinessProbeCount: 3,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 3,
      streamReadinessPreferredGraceMs: 0,
      streamReadinessCollectMs: 300,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: germanHash,
          name: 'Torrentio\n4k',
          title: 'Movie.2009.2160p.WEB-DL.HEVC.GERMAN\n👤 7 💾 20 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.German.mkv' }
        },
        {
          infoHash: englishOneHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.WEB-DL.H264.ENGLISH\n👤 80 💾 4 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.English.One.mkv' }
        },
        {
          infoHash: englishTwoHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.WEB-DL.H264.ENGLISH\n👤 60 💾 4 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.English.Two.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename) {
        return {
          id: fileIds.get(infoHash),
          status: {
            file_stats: [{ id: fileIds.get(infoHash), path: filename }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, onFirstByte, onComplete }) {
        const delay = infoHash === germanHash ? 0 : infoHash === englishOneHash ? 30 : 60;
        return new Promise((resolve) => {
          setTimeout(() => {
            if (typeof onFirstByte === 'function') onFirstByte();
            if (typeof onComplete === 'function') {
              onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
            }
            resolve(true);
          }, delay);
        });
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 3);
  assert.ok(result.streams[0].url.includes(germanHash));
  assert.ok(result.streams[1].url.includes(englishOneHash));
  assert.ok(result.streams[2].url.includes(englishTwoHash));
});

test('readiness gate priority prefers a healthy 1080p stream over a 480p high-seed DVDRip', async () => {
  const lowResHash = 'c4'.repeat(20);
  const highResHash = 'c5'.repeat(20);
  const warmCalls = [];
  const fileIds = new Map([
    [lowResHash, 1],
    [highResHash, 2]
  ]);
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 300,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 1,
      streamReadinessPreferredGraceMs: 0,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: lowResHash,
          name: 'Torrentio\n480p',
          title: 'Movie.1994.German.DVDRip.480p\n👤 1400 💾 0.74 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.1994.480p.avi' }
        },
        {
          infoHash: highResHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.1994.1080p.BluRay.German\n👤 2 💾 27 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.1994.1080p.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename) {
        return {
          id: fileIds.get(infoHash),
          status: {
            file_stats: [{ id: fileIds.get(infoHash), path: filename }],
            active_peers: 2,
            total_peers: 4,
            connected_seeders: 1
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, onFirstByte, onComplete }) {
        warmCalls.push(infoHash);
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(highResHash));
  assert.equal(warmCalls[0], highResHash);
  assert.equal(warmCalls.includes(lowResHash), false);
});

test('readiness gate caps per-probe metadata and warmup timeouts by configuration', async () => {
  const hash = 'c6'.repeat(20);
  let observedMetadataTimeoutMs = null;
  let observedWarmTimeoutMs = null;
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 30000,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      streamReadinessMetadataTimeoutMs: 5000,
      streamReadinessWarmTimeoutMs: 7000,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.GERMAN\n👤 10 💾 4 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.Metadata.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename, options) {
        observedMetadataTimeoutMs = options && options.timeoutMs;
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: filename }],
            active_peers: 2,
            total_peers: 3,
            connected_seeders: 1
          }
        };
      }
    },
    streamWarmup: {
      warm({ timeoutMs, onFirstByte, onComplete }) {
        observedWarmTimeoutMs = timeoutMs;
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(
    observedMetadataTimeoutMs > 0 && observedMetadataTimeoutMs <= 5000,
    `metadata timeout was ${observedMetadataTimeoutMs}`
  );
  assert.ok(
    observedWarmTimeoutMs > 0 && observedWarmTimeoutMs <= 7000,
    `warm timeout was ${observedWarmTimeoutMs}`
  );
});

test('readiness gate reorders ready winners using probe-confirmed audio languages', async () => {
  const germanMetadataHash = 'c7'.repeat(20);
  const englishMetadataHash = 'c8'.repeat(20);
  const fileIds = new Map([
    [germanMetadataHash, 1],
    [englishMetadataHash, 2]
  ]);
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 500,
      streamReadinessProbeCount: 2,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 2,
      streamReadinessPreferredGraceMs: 0,
      streamReadinessCollectMs: 200,
      streamReadinessCodecProbeWaitMs: 200,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: germanMetadataHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.GERMAN\n👤 20 💾 5 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.MetadataGerman.mkv' }
        },
        {
          infoHash: englishMetadataHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.ENGLISH\n👤 15 💾 5 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.MetadataEnglish.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename) {
        return {
          id: fileIds.get(infoHash),
          status: {
            file_stats: [{ id: fileIds.get(infoHash), path: filename }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ onFirstByte, onComplete }) {
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    codecProbe: {
      setResolveObserver() {},
      getVersion: () => 0,
      async probeCandidates() {
        return new Map([
          [
            `${germanMetadataHash}:Movie.MetadataGerman.mkv`,
            {
              status: 'ok',
              video: { codec: 'h264', width: 1920, height: 1080 },
              audio: [{ codec: 'ac3', layout: '5.1', language: 'eng' }]
            }
          ],
          [
            `${englishMetadataHash}:Movie.MetadataEnglish.mkv`,
            {
              status: 'ok',
              video: { codec: 'h264', width: 1920, height: 1080 },
              audio: [{ codec: 'ac3', layout: '5.1', language: 'ger' }]
            }
          ]
        ]);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 2);
  assert.ok(result.streams[0].url.includes(englishMetadataHash));
  assert.match(result.streams[0].title, /Audio: 🇩🇪 German/);
  assert.ok(result.streams[1].url.includes(germanMetadataHash));
  assert.match(result.streams[1].title, /Audio: 🇬🇧 English/);
});

test('formatAudioLine marks partial and all-untagged probed audio tracks', () => {
  const candidate = {
    name: 'Torrentio\n1080p',
    title: 'Movie.2024.German.English',
    behaviorHints: { filename: 'Movie.mkv' }
  };
  const video = { codec: 'h264', width: 1920, height: 1080 };
  const partial = formatAudioLine(
    candidate,
    {
      status: 'ok',
      video,
      audio: [
        { codec: 'ac3', layout: '5.1', language: 'ger' },
        { codec: 'ac3', layout: '2.0' }
      ]
    },
    { languages: ['ger', 'eng'] }
  );
  assert.equal(
    partial,
    'Audio: 🇩🇪 German (untagged tracks) · Video: H.264 1920x1080 · Audio codec: AC-3 5.1, AC-3 2.0'
  );

  const allUntagged = formatAudioLine(
    candidate,
    { status: 'ok', video, audio: [{ codec: 'ac3', layout: '5.1' }] },
    { languages: ['ger', 'eng'] }
  );
  assert.equal(
    allUntagged,
    'Audio: 🇩🇪 German / 🇬🇧 English (probe untagged) · Video: H.264 1920x1080 · Audio codec: AC-3 5.1'
  );

  const inferred = formatAudioLine(
    { name: 'Torrentio', title: 'Movie', behaviorHints: { filename: 'Movie.mkv' } },
    { status: 'ok', video, audio: [{ codec: 'ac3', layout: '5.1' }] },
    { languages: ['ger', 'eng'], originalLanguage: 'ger' }
  );
  assert.equal(
    inferred,
    'Audio: 🇩🇪 German (inferred; probe untagged) · Video: H.264 1920x1080 · Audio codec: AC-3 5.1'
  );
});

test('readiness gate refills a slot and waits for a delayed second ready stream inside the collect window', async () => {
  const firstHash = 'd1'.repeat(20);
  const secondHash = 'd2'.repeat(20);
  const fileIds = new Map([
    [firstHash, 1],
    [secondHash, 2]
  ]);
  const warmCalls = [];
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 2000,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 2,
      streamReadinessPreferredGraceMs: 0,
      streamReadinessCollectMs: 1000,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: firstHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.WEB-DL.ENGLISH\n👤 80 💾 4 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.First.mkv' }
        },
        {
          infoHash: secondHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.WEB-DL.ENGLISH\n👤 60 💾 4 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.Second.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename) {
        return {
          id: fileIds.get(infoHash),
          status: {
            file_stats: [{ id: fileIds.get(infoHash), path: filename }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, onFirstByte, onComplete }) {
        warmCalls.push(infoHash);
        const delay = infoHash === secondHash ? 700 : 0;
        return new Promise((resolve) => {
          setTimeout(() => {
            if (typeof onFirstByte === 'function') onFirstByte();
            if (typeof onComplete === 'function') {
              onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
            }
            resolve(true);
          }, delay);
        });
      }
    },
    logger: silentLogger()
  });

  const started = Date.now();
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  const elapsed = Date.now() - started;
  assert.equal(result.streams.length, 2);
  assert.ok(result.streams[0].url.includes(firstHash));
  assert.ok(result.streams[1].url.includes(secondHash));
  assert.equal(warmCalls.length, 2);
  assert.ok(elapsed >= 600, `gate closed too early (${elapsed}ms)`);
});

test('readiness gate frees a slot after the per-probe metadata timeout and probes the next candidate', async () => {
  const slowHash = 'd3'.repeat(20);
  const readyHash = 'd4'.repeat(20);
  let observedMetadataTimeoutMs = null;
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 500,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 1,
      streamReadinessPreferredGraceMs: 0,
      streamReadinessCollectMs: 0,
      streamReadinessMetadataTimeoutMs: 40,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: slowHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.GERMAN\n👤 20 💾 4 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.SlowMetadata.mkv' }
        },
        {
          infoHash: readyHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.GERMAN\n👤 2 💾 4 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.Ready.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename, options) {
        if (infoHash === slowHash) {
          observedMetadataTimeoutMs = options && options.timeoutMs;
          return new Promise((resolve) => {
            const finish = () =>
              resolve({ id: null, timedOut: true, status: { file_stats: [] } });
            const timer = setTimeout(finish, Math.max(1, options.timeoutMs));
            if (options.signal) {
              if (options.signal.aborted) {
                clearTimeout(timer);
                finish();
              } else {
                options.signal.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer);
                    resolve({ id: null, aborted: true });
                  },
                  { once: true }
                );
              }
            }
          });
        }
        return {
          id: 2,
          status: {
            file_stats: [{ id: 2, path: filename }],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ onFirstByte, onComplete }) {
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const started = Date.now();
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  const elapsed = Date.now() - started;
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(readyHash));
  assert.ok(
    observedMetadataTimeoutMs > 0 && observedMetadataTimeoutMs <= 50,
    `metadata timeout was ${observedMetadataTimeoutMs}`
  );
  assert.ok(elapsed >= 30 && elapsed < 400, `elapsed ${elapsed}ms`);
});

test('readiness gate frees a slot after the per-probe warm timeout and probes the next candidate', async () => {
  const slowHash = 'd5'.repeat(20);
  const readyHash = 'd6'.repeat(20);
  let observedWarmTimeoutMs = null;
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 500,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 1,
      streamReadinessPreferredGraceMs: 0,
      streamReadinessCollectMs: 0,
      streamReadinessWarmTimeoutMs: 40,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: slowHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.GERMAN\n👤 20 💾 4 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.SlowWarm.mkv' }
        },
        {
          infoHash: readyHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.GERMAN\n👤 2 💾 4 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.ReadyWarm.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename) {
        return {
          id: infoHash === slowHash ? 1 : 2,
          status: {
            file_stats: [
              { id: infoHash === slowHash ? 1 : 2, path: filename }
            ],
            active_peers: 3,
            total_peers: 5,
            connected_seeders: 2
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, timeoutMs, signal, onFirstByte, onComplete }) {
        if (infoHash === slowHash) {
          observedWarmTimeoutMs = timeoutMs;
          return new Promise((resolve) => {
            let settled = false;
            const finish = () => {
              if (settled) return;
              settled = true;
              resolve(false);
            };
            const timer = setTimeout(finish, Math.max(1, timeoutMs));
            if (signal) {
              if (signal.aborted) {
                clearTimeout(timer);
                finish();
              } else {
                signal.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer);
                    finish();
                  },
                  { once: true }
                );
              }
            }
          });
        }
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(readyHash));
  assert.ok(
    observedWarmTimeoutMs > 0 && observedWarmTimeoutMs <= 50,
    `warm timeout was ${observedWarmTimeoutMs}`
  );
});

test('readiness gate defers probe-torrent cleanup until an outliving resolver job finishes', async () => {
  const hash = 'd7'.repeat(20);
  const dropped = [];
  let resolving = true;
  let idleCallback = null;
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 200,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 1,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.GERMAN\n👤 5 💾 4 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.Deferred.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus() {
        return {
          id: null,
          added: true,
          status: { file_stats: [], active_peers: 1, total_peers: 2 }
        };
      },
      isResolvingHash() {
        return resolving;
      },
      whenResolvingIdle(targetHash, callback) {
        assert.equal(targetHash, hash);
        idleCallback = callback;
        return true;
      },
      async dropTorrent(infoHash) {
        dropped.push(infoHash);
        return true;
      }
    },
    streamWarmup: {
      warm() {
        return Promise.resolve(false);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(result.streams, []);
  assert.deepEqual(dropped, []);
  assert.equal(typeof idleCallback, 'function');
  resolving = false;
  idleCallback();
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(dropped, [hash]);
});

test('readiness gate priority stays finite for CAM releases and prefers a normal encode', async () => {
  const camHash = 'd8'.repeat(20);
  const normalHash = 'd9'.repeat(20);
  const warmCalls = [];
  const fileIds = new Map([
    [camHash, 1],
    [normalHash, 2]
  ]);
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 300,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 1,
      streamReadinessPreferredGraceMs: 0,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: camHash,
          name: 'Torrentio\n4k HDCAM',
          title: 'Movie.2009.1080p.HDCAM.GERMAN\n👤 999 💾 2 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.2009.HDCAM.GERMAN.mkv' }
        },
        {
          infoHash: normalHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.WEB-DL.GERMAN\n👤 2 💾 5 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.2009.1080p.WEB-DL.GERMAN.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename) {
        return {
          id: fileIds.get(infoHash),
          status: {
            file_stats: [{ id: fileIds.get(infoHash), path: filename }],
            active_peers: 2,
            total_peers: 4,
            connected_seeders: 1
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, onFirstByte, onComplete }) {
        warmCalls.push(infoHash);
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(normalHash));
  assert.equal(warmCalls[0], normalHash);
});

test('readiness gate canonicalizes probed ISO-639-2 tags such as deu when ranking languages', async () => {
  const probedHash = 'da'.repeat(20);
  const germanHash = 'db'.repeat(20);
  const warmCalls = [];
  const fileIds = new Map([
    [probedHash, 1],
    [germanHash, 2]
  ]);
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 300,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 1,
      streamReadinessPreferredGraceMs: 0,
      streamReadinessCodecProbeWaitMs: 0,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: probedHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.WEB-DL.ENGLISH\n👤 50 💾 5 GB\n🇬🇧',
          behaviorHints: { filename: 'Movie.Probed.mkv' }
        },
        {
          infoHash: germanHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.WEB-DL.GERMAN\n👤 2 💾 5 GB\n🇩🇪',
          behaviorHints: { filename: 'Movie.German.mkv' }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus(infoHash, filename) {
        return {
          id: fileIds.get(infoHash),
          status: {
            file_stats: [{ id: fileIds.get(infoHash), path: filename }],
            active_peers: 2,
            total_peers: 4,
            connected_seeders: 1
          }
        };
      }
    },
    streamWarmup: {
      warm({ infoHash, onFirstByte, onComplete }) {
        warmCalls.push(infoHash);
        if (typeof onFirstByte === 'function') onFirstByte();
        if (typeof onComplete === 'function') {
          onComplete({ received: 1024, totalBytes: 8 * 1024 * 1024 });
        }
        return Promise.resolve(true);
      }
    },
    codecProbe: {
      setResolveObserver() {},
      getVersion: () => 0,
      getCachedResult(infoHash, filename) {
        if (infoHash === probedHash && filename === 'Movie.Probed.mkv') {
          return {
            status: 'ok',
            video: { codec: 'h264', width: 1920, height: 1080 },
            audio: [{ codec: 'ac3', layout: '5.1', language: 'deu' }]
          };
        }
        return undefined;
      },
      async probeCandidates() {
        return new Map();
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(probedHash));
  assert.equal(warmCalls[0], probedHash);
});

test('readiness gate does not mark in-flight probes slow when the gate deadline aborts them', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moisa-addon-deadline-'));
  const statePath = path.join(dir, 'readiness.json');
  const hash = 'dc'.repeat(20);
  const filename = 'Movie.Slow.mkv';
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 60,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 1,
      streamReadinessStatePath: statePath,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.GERMAN\n👤 20 💾 4 GB\n🇩🇪',
          behaviorHints: { filename }
        }
      ]
    },
    torrServer: {
      async resolveFileIdWithStatus() {
        return {
          id: 1,
          status: {
            file_stats: [{ id: 1, path: filename }],
            active_peers: 2,
            total_peers: 4,
            connected_seeders: 1
          }
        };
      }
    },
    streamWarmup: {
      warm({ signal }) {
        return new Promise((resolve) => {
          if (signal) {
            if (signal.aborted) resolve(false);
            else signal.addEventListener('abort', () => resolve(false), { once: true });
          }
        });
      }
    },
    logger: silentLogger()
  });

  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(result.streams, []);
  if (fs.existsSync(statePath)) {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const saved = (raw.entries || []).find((entry) => entry.key === `${hash}:${filename}`);
    assert.notEqual(saved?.status, 'slow');
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readiness gate reuses a verified ready stream without re-probing', async () => {
  const hash = 'a1'.repeat(20);
  const filename = 'Movie.2009.1080p.GERMAN.mkv';
  let warmCalls = 0;
  const logger = silentLogger();
  const store = {
    get(key) {
      return key === `${hash}:${filename}`
        ? { status: 'ready', checkedAt: Date.now(), measuredMbps: 20 }
        : null;
    },
    prune() {
      return 0;
    },
    setMany() {
      return 0;
    }
  };
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 500,
      streamReadinessReadyResults: 3,
      streamPrefetchCount: 1,
      streamPrefetchBytes: 1024,
      maxStreams: 15
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.GERMAN\n👤 20 💾 4 GB',
          behaviorHints: { filename }
        }
      ]
    },
    torrServer: {
      resolveFileIdWithStatus: async () => ({
        id: 1,
        status: { file_stats: [{ id: 1, path: filename }] }
      })
    },
    streamWarmup: {
      warm: async () => {
        warmCalls += 1;
        return true;
      }
    },
    readinessStore: store,
    codecProbe: {
      setResolveObserver() {},
      getVersion: () => 0,
      getCachedResult: () => null,
      async probeCandidates() {
        return new Map();
      }
    },
    logger
  });

  const started = Date.now();
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(hash));
  assert.ok(Date.now() - started < 500);
  // The gate is skipped, but the top reused stream is re-warmed in the
  // background because TorrServer's cached bytes expire after 60 s.
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(warmCalls, 1);
  const metrics = logger.entries.find(
    (entry) => entry[1] === 'Stream request metrics'
  );
  assert.ok(metrics);
  assert.equal(metrics[2].readinessGate.reused, true);
});

test('readiness gate header probe rejects a complete foreign stream before warmup', async () => {
  const hash = 'a2'.repeat(20);
  const filename = 'Movie.2009.1080p.GERMAN.mkv';
  let warmCalls = 0;
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 500,
      streamReadinessProbeCount: 1,
      streamReadinessHeaderProbe: true,
      streamReadinessHeaderProbeWaitMs: 100,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 1
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.GERMAN\n👤 20 💾 4 GB',
          behaviorHints: { filename }
        }
      ]
    },
    torrServer: {
      resolveFileIdWithStatus: async () => ({
        id: 1,
        status: {
          file_stats: [{ id: 1, path: filename }],
          active_peers: 3
        }
      })
    },
    streamWarmup: {
      warm: async () => {
        warmCalls += 1;
        return true;
      }
    },
    codecProbe: {
      setResolveObserver() {},
      getVersion: () => 0,
      async probeCandidates(items) {
        const map = new Map();
        for (const item of items) {
          map.set(`${item.infoHash}:${item.filename}`, {
            status: 'ok',
            video: { codec: 'h264' },
            audio: [{ codec: 'ac3', layout: '5.1', language: 'fra' }]
          });
        }
        return map;
      }
    },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(result.streams, []);
  assert.equal(warmCalls, 0);
});

test('readiness gate adaptive byte target follows the estimated bitrate', async () => {
  const hash = 'a3'.repeat(20);
  const filename = 'Movie.2009.1080p.GERMAN.mkv';
  const warmCalls = [];
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 500,
      streamReadinessProbeCount: 1,
      streamReadinessReadyBytes: 8 * 1024 * 1024,
      streamReadinessReadySeconds: 4,
      streamReadinessReadyResults: 1
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.GERMAN\n👤 20 💾 1 GB',
          behaviorHints: { filename }
        }
      ]
    },
    metadata: {
      getTitleInfo: async () => ({
        name: 'Movie',
        year: 2009,
        titles: ['Movie'],
        runtimeMinutes: 100
      })
    },
    torrServer: {
      resolveFileIdWithStatus: async () => ({
        id: 1,
        status: { file_stats: [{ id: 1, path: filename }] }
      })
    },
    streamWarmup: {
      warm: async (call) => {
        warmCalls.push(call);
        return true;
      }
    },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  // 1 GB over 100 min is ~1.43 Mbps, so 4 s of content is below the 2 MiB floor.
  assert.equal(warmCalls[0].bytes, 2 * 1024 * 1024);
});

test('readiness gate caps the total number of probes per request', async () => {
  const candidates = ['b1', 'b2', 'b3'].map((prefix) => {
    const hash = prefix.repeat(20);
    return {
      infoHash: hash,
      name: 'Torrentio\n1080p',
      title: `Movie.2009.1080p.GERMAN.${prefix}\n👤 20 💾 4 GB`,
      behaviorHints: { filename: `Movie.${prefix}.mkv` }
    };
  });
  const warmCalls = [];
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 80,
      streamReadinessProbeCount: 4,
      streamReadinessMaxProbes: 2,
      streamReadinessReadyBytes: 1024,
      streamReadinessPreferredGraceMs: 0,
      streamReadinessReadyResults: 1
    }),
    torrentio: { getStreams: async () => candidates },
    torrServer: {
      resolveFileIdWithStatus: async (infoHash, filename) => ({
        id: 1,
        status: { file_stats: [{ id: 1, path: filename }], active_peers: 2 }
      })
    },
    streamWarmup: {
      warm({ infoHash, signal }) {
        warmCalls.push(infoHash);
        return new Promise((resolve) => {
          if (signal && signal.aborted) resolve(false);
          else if (signal) signal.addEventListener('abort', () => resolve(false), { once: true });
        });
      }
    },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(result.streams, []);
  assert.equal(warmCalls.length, 2);
});

test('readiness gate closes as exhausted when the probe cap is reached', async () => {
  const logger = silentLogger();
  const candidates = ['f2', 'f3'].map((prefix) => {
    const hash = prefix.repeat(20);
    return {
      infoHash: hash,
      name: 'Torrentio\n1080p',
      title: `Movie.2009.1080p.GERMAN.${prefix}\n👤 20 💾 4 GB`,
      behaviorHints: { filename: `Movie.${prefix}.mkv` }
    };
  });
  const warmCalls = [];
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 500,
      streamReadinessProbeCount: 4,
      streamReadinessMaxProbes: 2,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 1
    }),
    torrentio: { getStreams: async () => candidates },
    torrServer: {
      resolveFileIdWithStatus: async (infoHash, filename) => ({
        id: 1,
        status: { file_stats: [{ id: 1, path: filename }], active_peers: 2 }
      })
    },
    streamWarmup: {
      warm: async ({ infoHash }) => {
        warmCalls.push(infoHash);
        return false;
      }
    },
    logger
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(result.streams, []);
  assert.equal(warmCalls.length, 2);
  const closed = logger.entries.find(
    (entry) => entry[1] === 'Readiness gate closed'
  );
  assert.equal(closed[2].closeReason, 'exhausted');
});

test('readiness gate admits an unknown-language row only after the header probe confirms German', async () => {
  const knownHash = 'c1'.repeat(20);
  const unknownHash = 'c2'.repeat(20);
  const logger = silentLogger();
  const unknownFilename = 'Movie.2009.1080p.WEB-DL.mkv';
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 500,
      streamReadinessProbeCount: 1,
      streamReadinessHeaderProbe: true,
      streamReadinessHeaderProbeWaitMs: 100,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 1,
      streamReadinessPreferredGraceMs: 0,
      streamProbeUnknownLanguages: true,
      streamUnknownProbeCount: 1
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: knownHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.GERMAN.known\n👤 20 💾 4 GB',
          behaviorHints: { filename: 'Movie.known.mkv' }
        },
        {
          infoHash: unknownHash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.WEB-DL\n👤 10 💾 3 GB',
          behaviorHints: { filename: unknownFilename }
        }
      ]
    },
    metadata: {
      getTitleInfo: async () => ({
        name: 'Movie',
        year: 2009,
        titles: ['Movie'],
        originalLanguage: null
      })
    },
    torrServer: {
      resolveFileIdWithStatus: async (infoHash, filename) => ({
        id: 1,
        status: { file_stats: [{ id: 1, path: filename }], active_peers: 2 }
      })
    },
    streamWarmup: {
      warm: async ({ infoHash }) => infoHash === unknownHash
    },
    codecProbe: {
      setResolveObserver() {},
      getVersion: () => 0,
      async probeCandidates(items) {
        const map = new Map();
        for (const item of items) {
          map.set(`${item.infoHash}:${item.filename}`, {
            status: 'ok',
            video: { codec: 'h264' },
            audio:
              item.infoHash === unknownHash
                ? [{ codec: 'ac3', layout: '5.1', language: 'ger' }]
                : [{ codec: 'ac3', layout: '5.1', language: 'eng' }]
          });
        }
        return map;
      }
    },
    logger
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1, JSON.stringify(logger.entries, null, 2));
  assert.ok(result.streams[0].url.includes(unknownHash));
});

test('readiness gate surrounds a stereo ready stream with a 5.1 one at equal quality', async () => {
  const stereoHash = 'd1'.repeat(20);
  const surroundHash = 'd2'.repeat(20);
  const makeCandidate = (hash, tag) => ({
    infoHash: hash,
    name: 'Torrentio\n1080p',
    title: `Movie.2009.1080p.GERMAN.${tag}\n👤 20 💾 4 GB`,
    behaviorHints: { filename: `Movie.${tag}.mkv` }
  });
  const layouts = new Map([
    [stereoHash, { layouts: ['2.0'] }],
    [surroundHash, { layouts: ['5.1'] }]
  ]);
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 500,
      streamReadinessProbeCount: 2,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 2,
      streamReadinessPreferredGraceMs: 0,
      streamReadinessCollectMs: 0,
      streamPreferSurround: true
    }),
    torrentio: {
      getStreams: async () => [
        makeCandidate(stereoHash, 'stereo'),
        makeCandidate(surroundHash, 'surround')
      ]
    },
    torrServer: {
      resolveFileIdWithStatus: async (infoHash, filename) => ({
        id: 1,
        status: { file_stats: [{ id: 1, path: filename }], active_peers: 2 }
      })
    },
    streamWarmup: { warm: async () => true },
    codecProbe: {
      setResolveObserver() {},
      getVersion: () => 0,
      getCachedResult(infoHash) {
        const entry = layouts.get(infoHash);
        if (!entry) return null;
        return { status: 'ok', video: { codec: 'h264' }, audio: entry.layouts.map((layout) => ({ codec: 'ac3', layout, language: 'ger' })) };
      },
      async probeCandidates() {
        return new Map();
      }
    },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 2);
  assert.ok(result.streams[0].url.includes(surroundHash));
  assert.ok(result.streams[1].url.includes(stereoHash));
});

test('effectiveMeasuredMbps only extrapolates when sharing is enabled', () => {
  assert.equal(effectiveMeasuredMbps(10, 4, true), 40);
  assert.equal(effectiveMeasuredMbps(10, 4, false), 10);
  assert.equal(effectiveMeasuredMbps(10, 1, true), 10);
  assert.equal(effectiveMeasuredMbps(10, null, true), 10);
});

test('formatAudioLine warns when the default audio track is not the preferred language', () => {
  const line = formatAudioLine(
    { title: 'Movie' },
    {
      status: 'ok',
      video: { codec: 'hevc' },
      audio: [
        { codec: 'dts', layout: '7.1', language: 'eng', default: true },
        { codec: 'dts', layout: '5.1', language: 'ger' }
      ]
    },
    { languages: ['ger', 'eng'] }
  );
  assert.match(line, /default: 🇬🇧 English/);
});

test('readinessReadyBytesFor scales with bitrate between the floor and ceiling', () => {
  const ceiling = 8 * 1024 * 1024;
  const movie = (sizeGb) => ({
    title: `Movie\n💾 ${sizeGb} GB`,
    behaviorHints: {}
  });
  assert.equal(
    readinessReadyBytesFor(movie(1), 100, ceiling, 4),
    2 * 1024 * 1024
  );
  // 4 GiB over 100 min is ~5.73 Mbps; 4 s is 2,863,312 bytes.
  assert.equal(readinessReadyBytesFor(movie(4), 100, ceiling, 4), 2863312);
  assert.equal(readinessReadyBytesFor(movie(60), 120, ceiling, 4), ceiling);
  assert.equal(readinessReadyBytesFor(movie(60), null, ceiling, 4), ceiling);
  assert.equal(readinessReadyBytesFor(movie(4), 100, ceiling, 0), ceiling);
  assert.equal(readinessReadyBytesFor(movie(4), 100, 1024, 4), 1024);
});

test('readiness gate probes unknown-language rows even when selection is empty', async () => {
  const hash = 'e3'.repeat(20);
  const filename = 'Movie.2009.1080p.WEB-DL.mkv';
  let warmCalls = 0;
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 500,
      streamReadinessProbeCount: 1,
      streamReadinessHeaderProbe: true,
      streamReadinessHeaderProbeWaitMs: 100,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 1,
      streamProbeUnknownLanguages: true,
      streamUnknownProbeCount: 1
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.WEB-DL\n👤 10 💾 3 GB',
          behaviorHints: { filename }
        }
      ]
    },
    metadata: {
      getTitleInfo: async () => ({
        name: 'Movie',
        year: 2009,
        titles: ['Movie'],
        originalLanguage: null
      })
    },
    torrServer: {
      resolveFileIdWithStatus: async (infoHash, name) => ({
        id: 1,
        status: { file_stats: [{ id: 1, path: name }], active_peers: 2 }
      })
    },
    streamWarmup: {
      warm: async () => {
        warmCalls += 1;
        return true;
      }
    },
    codecProbe: {
      setResolveObserver() {},
      getVersion: () => 0,
      async probeCandidates(items) {
        const map = new Map();
        for (const item of items) {
          map.set(`${item.infoHash}:${item.filename}`, {
            status: 'ok',
            video: { codec: 'h264' },
            audio: [{ codec: 'ac3', layout: '5.1', language: 'ger' }]
          });
        }
        return map;
      }
    },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes(hash));
  assert.equal(warmCalls, 1);
});

test('resolvePlayUrl invalidates readiness when the file lookup fails', async () => {
  const hash = 'f1'.repeat(20);
  const deleted = [];
  const addon = createAddon({
    config: baseConfig({ torrServerUrl: 'http://127.0.0.1:8090' }),
    torrentio: { getStreams: async () => [] },
    torrServer: {
      resolveFileIdWithStatus: async () => {
        throw new Error('torrserver down');
      }
    },
    readinessStore: {
      get() {
        return null;
      },
      prune() {
        return 0;
      },
      setMany() {
        return 0;
      },
      delete(key) {
        deleted.push(key);
        return true;
      }
    },
    logger: silentLogger()
  });
  const url = await addon.resolvePlayUrl({
    type: 'movie',
    id: 'tt1',
    infoHash: hash,
    filename: 'Movie.mkv',
    requestBaseUrl: 'http://host'
  });
  assert.ok(url);
  assert.ok(deleted.includes(`${hash}:Movie.mkv`));
});

test('readiness gate does not warm an unknown-language row when the header probe stays pending', async () => {
  const hash = 'e4'.repeat(20);
  const filename = 'Movie.2009.1080p.WEB-DL.mkv';
  let warmCalls = 0;
  const addon = createAddon({
    config: baseConfig({
      streamReadinessGateEnabled: true,
      streamReadinessWaitMs: 500,
      streamReadinessProbeCount: 1,
      streamReadinessHeaderProbe: true,
      streamReadinessHeaderProbeWaitMs: 100,
      streamReadinessReadyBytes: 1024,
      streamReadinessReadyResults: 1,
      streamProbeUnknownLanguages: true,
      streamUnknownProbeCount: 1
    }),
    torrentio: {
      getStreams: async () => [
        {
          infoHash: hash,
          name: 'Torrentio\n1080p',
          title: 'Movie.2009.1080p.WEB-DL\n👤 10 💾 3 GB',
          behaviorHints: { filename }
        }
      ]
    },
    metadata: {
      getTitleInfo: async () => ({
        name: 'Movie',
        year: 2009,
        titles: ['Movie'],
        originalLanguage: null
      })
    },
    torrServer: {
      resolveFileIdWithStatus: async (infoHash, name) => ({
        id: 1,
        status: { file_stats: [{ id: 1, path: name }], active_peers: 2 }
      })
    },
    streamWarmup: {
      warm: async () => {
        warmCalls += 1;
        return true;
      }
    },
    codecProbe: {
      setResolveObserver() {},
      getVersion: () => 0,
      async probeCandidates(items) {
        const map = new Map();
        for (const item of items) {
          map.set(`${item.infoHash}:${item.filename}`, {
            status: 'pending',
            reason: 'metadata_pending'
          });
        }
        return map;
      }
    },
    logger: silentLogger()
  });
  const result = await addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.deepEqual(result.streams, []);
  assert.equal(warmCalls, 0);
});
