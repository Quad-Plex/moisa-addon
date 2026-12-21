'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  KNABEN_VIDEO_CATEGORIES,
  buildKnabenQueries,
  createKnabenService,
  normalizeKnabenHits
} = require('../src/services/knaben');
const {
  detectAudioLanguages,
  parseSeederInfo
} = require('../src/services/streamSelector');
const { jsonResponse, silentLogger } = require('./helpers');

const HASH_A = 'f2e6dcec6c7582bc809ab99d232fa35bbadc3fc6';
const HASH_B = 'e78bea6e8c6c702194fbf4879867ff9a0248eea8';

function metadataWith(titles) {
  return {
    async getTitleInfo() {
      return { name: titles[0], titles, year: 2004 };
    }
  };
}

test('normalizeKnabenHits maps Knaben hits and drops wrong categories, episodes and duplicates', () => {
  const magnet =
    `magnet:?xt=urn:btih:${HASH_A.toUpperCase()}` +
    '&dn=Downfall&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce' +
    '&tr=https%3A%2F%2Ftracker.example%2Fann';
  const candidates = normalizeKnabenHits(
    [
      {
        title: 'Downfall 2004 REMASTERED 1080p German BluRay HEVC x265 5.1 BONE',
        category: 'Movies / HD',
        seeders: 145,
        liveSeeders: 140,
        bytes: 2158221066,
        hash: HASH_A.toUpperCase(),
        magnetUrl: magnet
      },
      {
        title: 'Downfall 2004 REMASTERED 1080p German BluRay HEVC x265 5.1 BONE',
        category: 'Movies / HD',
        hash: HASH_A,
        seeders: 1
      },
      {
        title: 'Dark S01E01 Secrets 1080p German',
        category: 'TV / HD',
        hash: HASH_B,
        seeders: 20
      },
      {
        title: 'Downfall 2004 S01E01 German',
        category: 'Movies / HD',
        hash: 'a'.repeat(40),
        seeders: 10
      },
      {
        title: 'Downfall 2004 German',
        category: 'Anime / Subbed',
        hash: 'b'.repeat(40),
        seeders: 10
      },
      {
        title: 'Downfall 2004 German',
        category: 'Movies / HD',
        hash: 'not-a-hash',
        seeders: 10
      }
    ],
    { type: 'movie', titles: ['Downfall'], season: undefined, episode: undefined }
  );

  assert.equal(candidates.length, 1);
  const candidate = candidates[0];
  assert.equal(candidate.source, 'knaben');
  assert.equal(candidate.name, 'Knaben\n1080p');
  assert.equal(candidate.infoHash, HASH_A);
  assert.match(candidate.title, /^Downfall 2004 REMASTERED.*\n👤 140 💾 2\.0 GB$/);
  assert.equal(candidate.behaviorHints.videoSize, 2158221066);
  assert.deepEqual(candidate.trackers, [
    'udp://tracker.opentrackr.org:1337/announce',
    'https://tracker.example/ann'
  ]);
  assert.equal(detectAudioLanguages(candidate).languages.has('ger'), true);
  assert.deepEqual(parseSeederInfo(candidate), { known: true, count: 140 });
});

test('normalizeKnabenHits keeps only the requested series episode and exact title tokens', () => {
  const hits = [
    {
      title: 'Dark S01E01 Secrets 1080p NF WEB-DL DUAL DDP5 1 Atmos H 264-Kitsune',
      category: 'TV / HD',
      hash: 'a'.repeat(40),
      seeders: 23,
      bytes: 3 * 1024 ** 3
    },
    {
      title: 'Dark Matter S01E01 1080p WEB H264-SuccessfulCrab',
      category: 'TV / HD',
      hash: 'b'.repeat(40),
      seeders: 48
    },
    {
      title: 'In The Dark S01E01 03 ITA DLMux x264 UBi',
      category: 'TV / HD',
      hash: 'e'.repeat(40),
      seeders: 30
    },
    {
      title: 'Dark S01E02 Secrets 1080p NF WEB-DL DUAL DDP5 1 Atmos H 264-Kitsune',
      category: 'TV / HD',
      hash: 'c'.repeat(40),
      seeders: 20
    },
    {
      title: 'Dark S01E01E02 Secrets 1080p NF WEB-DL DUAL DDP5 1 Atmos',
      category: 'TV / HD',
      hash: 'd'.repeat(40),
      seeders: 20
    },
    {
      title: 'Dark S01E01-E02 Secrets 1080p NF WEB-DL DUAL DDP5 1 Atmos',
      category: 'TV / HD',
      hash: '5'.repeat(40),
      seeders: 20
    },
    {
      title: 'Dark S01E01.E02 Secrets 1080p NF WEB-DL DUAL DDP5 1 Atmos',
      category: 'TV / HD',
      hash: '6'.repeat(40),
      seeders: 20
    },
    {
      title: 'Dark S01E01-02 Secrets 1080p NF WEB-DL DUAL DDP5 1 Atmos',
      category: 'TV / HD',
      hash: '7'.repeat(40),
      seeders: 20
    }
  ];
  const candidates = normalizeKnabenHits(hits, {
    type: 'series',
    titles: ['Dark'],
    season: 1,
    episode: 1
  });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].infoHash, 'a'.repeat(40));
  assert.equal(candidates[0].name, 'Knaben\n1080p');
});

test('normalizeKnabenHits matches series titles containing release-keyword words', () => {
  const hits = [
    {
      title: 'The English Game S01E01 1080p GERMAN',
      category: 'TV / HD',
      hash: 'a'.repeat(40),
      seeders: 20
    },
    {
      title: 'The French Connection S01E01 1080p GERMAN',
      category: 'TV / HD',
      hash: 'b'.repeat(40),
      seeders: 30
    }
  ];
  const candidates = normalizeKnabenHits(hits, {
    type: 'series',
    titles: ['The English Game'],
    season: 1,
    episode: 1
  });
  assert.equal(candidates.length, 1);
  assert.match(candidates[0].title, /^The English Game/);
});

test('buildKnabenQueries asks for series episodes and uses movie titles directly', () => {
  assert.deepEqual(
    buildKnabenQueries({
      type: 'movie',
      titles: ['Downfall', 'Der Untergang'],
      season: undefined,
      episode: undefined
    }),
    ['Downfall', 'Der Untergang']
  );
  assert.deepEqual(
    buildKnabenQueries({
      type: 'series',
      titles: ['Dark'],
      season: 1,
      episode: 2
    }),
    ['Dark S01E02']
  );
});

test('createKnabenService queries the v2 API, caches results and rejects failed upstreams', async () => {
  const requests = [];
  let fetches = 0;
  let fail = true;
  const logger = silentLogger();
  const service = createKnabenService({
    baseUrl: 'https://knaben.example/',
    timeoutMs: 1000,
    cacheTtlMs: 10000,
    cacheMaxEntries: 10,
    metadata: metadataWith(['Downfall', 'Der Untergang']),
    fetchImpl: async (url, init) => {
      fetches += 1;
      requests.push({ url, init });
      if (fail) throw new Error('network down');
      return jsonResponse({
        hits: [
          {
            title: 'Downfall 2004 German 1080p BluRay x265 5.1-BONE',
            category: 'Movies / HD',
            hash: 'c'.repeat(40),
            seeders: 30,
            liveSeeders: 28,
            bytes: 2 * 1024 ** 3,
            magnetUrl: `magnet:?xt=urn:btih:${'c'.repeat(40)}`
          }
        ]
      });
    },
    logger,
    now: () => 1000
  });

  await assert.rejects(
    () => service.getStreams({ type: 'movie', id: 'tt0363163' }),
    /network down/
  );
  assert.equal(fetches, 2);
  fail = false;
  const streams = await service.getStreams({ type: 'movie', id: 'tt0363163' });
  assert.equal(streams.length, 1);
  assert.equal(streams[0].infoHash, 'c'.repeat(40));
  assert.equal(fetches, 4);
  assert.ok(logger.entries.some(([level]) => level === 'warn'));

  for (const request of requests) {
    const url = new URL(request.url);
    assert.equal(url.origin + url.pathname, 'https://knaben.example/v2/search');
    assert.equal(url.searchParams.get('sf'), 'title');
    assert.equal(url.searchParams.get('o'), 'seeders');
    assert.equal(url.searchParams.get('d'), 'desc');
    assert.equal(url.searchParams.get('s'), '100');
    assert.equal(
      url.searchParams.get('c'),
      KNABEN_VIDEO_CATEGORIES.join(',')
    );
    assert.match(request.init.headers['User-Agent'], /Mozilla/);
  }
  assert.deepEqual(
    requests.slice(0, 2).map((request) => new URL(request.url).searchParams.get('q')),
    ['Downfall', 'Der Untergang']
  );

  const cached = await service.getStreams({ type: 'movie', id: 'tt0363163' });
  assert.equal(cached, streams);
  assert.equal(fetches, 4);
});

test('createKnabenService does not cache empty results while metadata is unavailable', async () => {
  let info = null;
  let metadataCalls = 0;
  let fetches = 0;
  const service = createKnabenService({
    cacheTtlMs: 60000,
    metadata: {
      async getTitleInfo() {
        metadataCalls += 1;
        return info;
      }
    },
    fetchImpl: async () => {
      fetches += 1;
      return jsonResponse({
        hits: [
          {
            title: 'Dark S01E01 Secrets 1080p GERMAN',
            category: 'TV / HD',
            hash: 'a'.repeat(40),
            seeders: 20,
            bytes: 2 * 1024 ** 3,
            magnetUrl: `magnet:?xt=urn:btih:${'a'.repeat(40)}`
          }
        ]
      });
    },
    now: () => 1000
  });
  assert.deepEqual(
    await service.getStreams({ type: 'series', id: 'tt5753856:1:1' }),
    []
  );
  assert.equal(fetches, 0);
  assert.equal(metadataCalls, 1);

  info = { name: 'Dark', titles: ['Dark'] };
  const streams = await service.getStreams({
    type: 'series',
    id: 'tt5753856:1:1'
  });
  assert.equal(streams.length, 1);
  assert.equal(fetches, 1);
  assert.equal(metadataCalls, 2);

  const cached = await service.getStreams({
    type: 'series',
    id: 'tt5753856:1:1'
  });
  assert.equal(cached, streams);
  assert.equal(fetches, 1);
});

test('createKnabenService returns no candidates without metadata or series episode info', async () => {
  let fetches = 0;
  const withoutMetadata = createKnabenService({
    fetchImpl: async () => {
      fetches += 1;
      return jsonResponse({ hits: [] });
    }
  });
  assert.deepEqual(
    await withoutMetadata.getStreams({ type: 'movie', id: 'tt0363163' }),
    []
  );
  assert.equal(fetches, 0);

  const series = createKnabenService({
    metadata: metadataWith(['Dark']),
    fetchImpl: async () => {
      fetches += 1;
      return jsonResponse({ hits: [] });
    }
  });
  assert.deepEqual(await series.getStreams({ type: 'series', id: 'tt5753856' }), []);
  assert.equal(fetches, 0);
});
