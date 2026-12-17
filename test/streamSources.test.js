'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createStreamSources,
  dedupeStreamCandidates,
  extractYears,
  filterCometByYear,
  normalizeFileKey
} = require('../src/services/streamSources');
const { createCometService } = require('../src/services/comet');
const { jsonResponse, silentLogger } = require('./helpers');

const HASH = (char) => char.repeat(40);

function candidate(overrides = {}) {
  return {
    infoHash: HASH('a'),
    name: 'Source 1080p',
    title: 'Movie.2002.1080p\n👤 10 💾 4 GB',
    behaviorHints: { filename: 'Movie.2002.1080p.mkv' },
    ...overrides
  };
}

test('normalizeFileKey keeps paths, Unicode, case and distinguishes missing hints', () => {
  assert.equal(
    normalizeFileKey({ behaviorHints: { filename: '/dir/Movie.2002.mkv' } }),
    'dir/movie 2002'
  );
  assert.equal(
    normalizeFileKey({ behaviorHints: { filename: 'Movie 2002 MKV' } }),
    'movie 2002 mkv'
  );
  assert.equal(
    normalizeFileKey({ behaviorHints: { filename: 'Movie.2002.MKV' } }),
    'movie 2002'
  );
  assert.equal(
    normalizeFileKey({ behaviorHints: { filename: 'CD1/Movie.mkv' } }),
    'cd1/movie'
  );
  assert.equal(
    normalizeFileKey({ behaviorHints: { filename: 'CD2/Movie.mkv' } }),
    'cd2/movie'
  );
  assert.equal(
    normalizeFileKey({ behaviorHints: { filename: 'CD1/../Movie.mkv' } }),
    'movie'
  );
  assert.equal(
    normalizeFileKey({ behaviorHints: { filename: 'dir/---.mkv' } }),
    'dir/raw:---'
  );
  assert.equal(
    normalizeFileKey({ behaviorHints: { filename: '电影.mkv' } }),
    '电影'
  );
  assert.equal(
    normalizeFileKey({ behaviorHints: { filename: 'Пираты.Карибского.моря.mkv' } }),
    'пираты карибского моря'
  );
  assert.equal(normalizeFileKey({}), null);
  assert.equal(normalizeFileKey({ behaviorHints: { filename: '   ' } }), null);
  assert.match(
    normalizeFileKey({ behaviorHints: { filename: '---.mkv' } }),
    /^raw:/
  );
});

test('dedupeStreamCandidates collapses same hash and file, keeping source order', () => {
  const torrentio = candidate({
    name: 'Torrentio 1080p',
    source: undefined,
    behaviorHints: { filename: 'Movie.2002.1080p.mkv' }
  });
  const cometDuplicate = candidate({
    name: 'Comet\n1080p',
    source: 'comet',
    behaviorHints: { filename: 'Movie.2002.1080p.MKV' }
  });
  const cometDifferentFile = candidate({
    infoHash: HASH('a'),
    name: 'Comet 720p',
    source: 'comet',
    behaviorHints: { filename: 'Extra.mkv' }
  });
  const { streams, dedupedCount } = dedupeStreamCandidates([
    torrentio,
    cometDuplicate,
    cometDifferentFile
  ]);
  assert.equal(dedupedCount, 1);
  assert.equal(streams.length, 2);
  assert.equal(streams[0], torrentio);
  assert.equal(streams[1], cometDifferentFile);
});

test('dedupeStreamCandidates keeps CD1/CD2 files and non-ASCII distinct names under one hash', () => {
  const cd1 = candidate({
    infoHash: HASH('a'),
    behaviorHints: { filename: 'CD1/Movie.mkv' }
  });
  const cd2 = candidate({
    infoHash: HASH('a'),
    behaviorHints: { filename: 'CD2/Movie.mkv' }
  });
  const first = candidate({
    infoHash: HASH('b'),
    behaviorHints: { filename: '电影.mkv' }
  });
  const second = candidate({
    infoHash: HASH('b'),
    behaviorHints: { filename: '电视剧.mkv' }
  });
  const { streams, dedupedCount } = dedupeStreamCandidates([
    cd1,
    cd2,
    first,
    second
  ]);
  assert.equal(dedupedCount, 0);
  assert.deepEqual(streams, [cd1, cd2, first, second]);
});

test('dedupeStreamCandidates collapses path-shaped vs basename duplicates for the same file', () => {
  const torrentio = candidate({
    infoHash: HASH('a'),
    name: 'Torrentio-path',
    behaviorHints: { filename: 'Folder/Movie.mkv' }
  });
  const comet = candidate({
    infoHash: HASH('a'),
    name: 'Comet-basename',
    behaviorHints: { filename: 'Movie.mkv' }
  });
  const { streams, dedupedCount } = dedupeStreamCandidates([
    torrentio,
    comet
  ]);
  assert.equal(dedupedCount, 1);
  assert.equal(streams.length, 1);
  assert.equal(streams[0], torrentio);
});

test('dedupeStreamCandidates merges missing filename hints while keeping first-source metadata', () => {
  const primary = candidate({
    infoHash: HASH('c'),
    name: 'Torrentio',
    title: 'Movie.2002.1080p.GERMAN\n👤 0 💾 4 GB\n🇩🇪',
    behaviorHints: {}
  });
  const donor = candidate({
    infoHash: HASH('C'),
    name: 'Comet',
    title: 'Comet description',
    fileIdx: 3,
    behaviorHints: {
      filename: 'Film.mkv',
      videoSize: 4000000000,
      bingeGroup: 'ignored'
    },
    source: 'comet'
  });
  const duplicateNoHint = candidate({
    infoHash: HASH('c'),
    name: 'dup-no-hint',
    behaviorHints: {}
  });
  const { streams, dedupedCount } = dedupeStreamCandidates([
    primary,
    donor,
    duplicateNoHint
  ]);
  assert.equal(dedupedCount, 2);
  assert.equal(streams.length, 1);
  const merged = streams[0];
  assert.equal(merged.name, 'Torrentio');
  assert.equal(merged.title, primary.title);
  assert.equal(merged.source, undefined);
  assert.equal(merged.behaviorHints.filename, 'Film.mkv');
  assert.equal(merged.behaviorHints.videoSize, 4000000000);
  assert.equal(merged.behaviorHints.bingeGroup, undefined);
  assert.equal(merged.fileIdx, 3);
  assert.equal(primary.behaviorHints.filename, undefined);
});

test('dedupeStreamCandidates ignores duplicate empty hints after a specific row exists', () => {
  const noHint = candidate({
    infoHash: HASH('d'),
    name: 'first-empty',
    behaviorHints: {}
  });
  const withHint = candidate({
    infoHash: HASH('d'),
    name: 'second-hint',
    behaviorHints: { filename: 'Film.mkv' }
  });
  const secondEmpty = candidate({
    infoHash: HASH('d'),
    name: 'third-empty',
    behaviorHints: {}
  });
  const { streams, dedupedCount } = dedupeStreamCandidates([
    noHint,
    withHint,
    secondEmpty
  ]);
  assert.equal(dedupedCount, 2);
  assert.equal(streams.length, 1);
  assert.equal(streams[0].name, 'first-empty');
  assert.equal(streams[0].behaviorHints.filename, 'Film.mkv');
});

test('dedupeStreamCandidates preserves invalid rows for the selector to report', () => {
  const invalid = candidate({ infoHash: 'bad', name: 'bad' });
  const valid = candidate({ infoHash: HASH('e'), name: 'valid' });
  const { streams, dedupedCount } = dedupeStreamCandidates([invalid, valid]);
  assert.equal(dedupedCount, 0);
  assert.deepEqual(streams, [invalid, valid]);
});

test('extractYears ignores resolutions, color-space tokens and finds multiple years', () => {
  assert.deepEqual(extractYears('Movie.1920x1080.2002.mkv'), [2002]);
  assert.deepEqual(extractYears('Movie.1920 x 1080.2002'), [2002]);
  assert.deepEqual(extractYears('Movie.1920x1080p.2002'), [2002]);
  assert.deepEqual(extractYears('Movie.1920x1080i.2002'), [2002]);
  assert.deepEqual(extractYears('Movie.1920*1080.2002'), [2002]);
  assert.deepEqual(extractYears('Movie.1920x1080p'), []);
  assert.deepEqual(extractYears('Movie.BT.2020.HDR.2002'), [2002]);
  assert.deepEqual(extractYears('Movie.BT2020.Rec.2020'), []);
  assert.deepEqual(extractYears('Metropolis.1927.2010.Restored'), [1927, 2010]);
  assert.deepEqual(extractYears('No year 2160p x265'), []);
});

test('filterCometByYear rejects mismatched Comet movies, ignores title years and leaves Torrentio alone', () => {
  const candidates = [
    candidate({ source: 'comet', name: 'wrong-2011', title: 'Movie.2011.1080p.GERMAN', behaviorHints: { filename: 'Movie.2011.mkv' } }),
    candidate({ source: 'comet', name: 'wrong-2005', title: 'Movie.2005.1080p.GERMAN', behaviorHints: { filename: 'Movie.2005.mkv' } }),
    candidate({ source: 'comet', name: 'right', title: 'Movie.2002.1080p.GERMAN', behaviorHints: { filename: 'Movie.2002.mkv' } }),
    candidate({ source: 'comet', name: 'plus-one', title: 'Movie.2003.1080p.GERMAN', behaviorHints: { filename: 'Movie.2003.mkv' } }),
    candidate({ source: 'comet', name: 'no-year', title: 'Movie.1080p.GERMAN', behaviorHints: { filename: 'Movie.1080p.mkv' } }),
    candidate({ source: undefined, name: 'torrentio-2011', title: 'Movie.2011.1080p.GERMAN', behaviorHints: { filename: 'Movie.2011.mkv' } }),
    candidate({ source: 'comet', name: 'resolution', title: 'Movie.1920 x 1080.GERMAN', behaviorHints: { filename: 'Movie.mkv' } }),
    candidate({ source: 'comet', name: 'color-space', title: 'Movie.Rec.2020.GERMAN', behaviorHints: { filename: 'Movie.mkv' } })
  ];
  const { streams, yearFilteredCount } = filterCometByYear(candidates, 2002);
  assert.equal(yearFilteredCount, 2);
  assert.deepEqual(
    streams.map((item) => item.name),
    ['right', 'plus-one', 'no-year', 'torrentio-2011', 'resolution', 'color-space']
  );
  assert.equal(filterCometByYear(candidates, null).yearFilteredCount, 0);

  const titleYear = candidate({
    source: 'comet',
    name: '1917',
    title: '1917.German.1080p.BluRay',
    behaviorHints: { filename: '1917.German.1080p.mkv' }
  });
  assert.equal(filterCometByYear([titleYear], 2019).yearFilteredCount, 1);
  assert.equal(
    filterCometByYear([titleYear], 2019, extractYears('1917')).yearFilteredCount,
    0
  );
  const spaceOdyssey = candidate({
    source: 'comet',
    name: '2001',
    title: '2001.A.Space.Odyssey.German.1080p',
    behaviorHints: { filename: '2001.A.Space.Odyssey.mkv' }
  });
  assert.equal(
    filterCometByYear(
      [spaceOdyssey],
      1968,
      extractYears('2001: A Space Odyssey')
    ).yearFilteredCount,
    0
  );
  // Without title-year metadata a title-year token is still treated as a year.
  assert.equal(filterCometByYear([titleYear], 2019, []).yearFilteredCount, 1);
});

test('createStreamSources merges, dedupes, filters Comet years and logs a summary', async () => {
  const logger = silentLogger();
  const torrentioStreams = [
    candidate({
      infoHash: HASH('1'),
      name: 'Torrentio-4K',
      behaviorHints: { filename: 'Movie.2002.2160p.mkv' }
    })
  ];
  const cometStreams = [
    candidate({
      infoHash: HASH('1'),
      name: 'Comet-4K',
      source: 'comet',
      behaviorHints: { filename: 'Movie.2002.2160p.mkv' },
      title: 'Movie.2002.2160p.GERMAN'
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'Comet-1080p',
      source: 'comet',
      behaviorHints: { filename: 'Movie.2002.1080p.mkv' },
      title: 'Movie.2002.1080p.GERMAN'
    }),
    candidate({
      infoHash: HASH('3'),
      name: 'Comet-wrong-movie',
      source: 'comet',
      behaviorHints: { filename: 'Other.2011.1080p.mkv' },
      title: 'Other.2011.1080p.GERMAN'
    })
  ];
  const calls = [];
  const service = createStreamSources({
    sources: [
      {
        name: 'torrentio',
        service: {
          getStreams: async () => {
            calls.push('torrentio');
            return torrentioStreams;
          }
        }
      },
      {
        name: 'comet',
        optional: true,
        service: {
          getStreams: async () => {
            calls.push('comet');
            return cometStreams;
          }
        }
      }
    ],
    metadata: {
      getTitleInfo: async () => {
        calls.push('metadata');
        return { name: 'Movie', year: 2002 };
      }
    },
    logger
  });

  const merged = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.deepEqual(calls.sort(), ['comet', 'metadata', 'torrentio']);
  assert.deepEqual(
    merged.map((item) => item.name),
    ['Torrentio-4K', 'Comet-1080p']
  );
  const summary = logger.entries.find((entry) => entry[1] === 'Stream sources merged');
  assert.ok(summary);
  assert.equal(summary[2].rawCount, 4);
  assert.equal(summary[2].dedupedCount, 1);
  assert.equal(summary[2].yearFilteredCount, 1);
  assert.equal(summary[2].mergedCount, 2);
  assert.equal(summary[2].sources.torrentio, 1);
  assert.equal(summary[2].sources.comet, 3);
});

test('createStreamSources returns the primary source within the grace period when Comet hangs', async () => {
  const torrentioStreams = [
    candidate({ infoHash: HASH('f'), name: 'Torrentio-fast' })
  ];
  const never = new Promise(() => {});
  const service = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: async () => torrentioStreams } },
      { name: 'comet', optional: true, service: { getStreams: () => never } }
    ],
    metadata: { getTitleInfo: () => never },
    sourceGraceMs: 40,
    logger: silentLogger()
  });
  const started = Date.now();
  const streams = await service.getStreams({ type: 'movie', id: 'tt1' });
  const elapsed = Date.now() - started;
  assert.deepEqual(streams.map((item) => item.name), ['Torrentio-fast']);
  assert.ok(elapsed >= 30, `expected to wait grace, got ${elapsed}ms`);
  assert.ok(elapsed < 500, `grace wait blocked too long: ${elapsed}ms`);
});

test('createStreamSources late Comet results fill the source cache for the next request', async () => {
  let cometCalls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const comet = createCometService({
    baseUrl: 'https://comet.example',
    timeoutMs: 1000,
    cacheTtlMs: 10000,
    fetchImpl: async () => {
      cometCalls += 1;
      await gate;
      return jsonResponse({
        streams: [
          {
            name: '[TORRENT🧲] Comet 1080p',
            description: 'Movie.2002.1080p.GERMAN\n💾 2.7 GB',
            infoHash: HASH('a'),
            behaviorHints: { filename: 'Movie.mkv' }
          }
        ]
      });
    },
    logger: silentLogger()
  });
  const torrentioStreams = [
    candidate({ infoHash: HASH('b'), name: 'Torrentio-fast' })
  ];
  const service = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: async () => torrentioStreams } },
      { name: 'comet', optional: true, service: comet }
    ],
    metadata: null,
    sourceGraceMs: 30,
    logger: silentLogger()
  });

  const first = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.deepEqual(first.map((item) => item.name), ['Torrentio-fast']);
  assert.equal(cometCalls, 1);
  release();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const second = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.equal(cometCalls, 1);
  assert.deepEqual(
    second.map((item) => item.name).sort(),
    ['Comet\n1080p', 'Torrentio-fast']
  );
});

test('createStreamSources anchors grace after primary settlement so timely Comet is included', async () => {
  const torrentioStreams = [
    candidate({ infoHash: HASH('f'), name: 'Torrentio-slowish' })
  ];
  const cometStreams = [
    candidate({ infoHash: HASH('a'), name: 'Comet-timely', source: 'comet' })
  ];
  const delay = (ms, value) =>
    new Promise((resolve) => setTimeout(() => resolve(value), ms));
  const service = createStreamSources({
    sources: [
      {
        name: 'torrentio',
        service: { getStreams: () => delay(50, torrentioStreams) }
      },
      {
        name: 'comet',
        optional: true,
        service: { getStreams: () => delay(100, cometStreams) }
      }
    ],
    metadata: null,
    sourceGraceMs: 80,
    logger: silentLogger()
  });
  const streams = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.deepEqual(
    streams.map((item) => item.name).sort(),
    ['Comet-timely', 'Torrentio-slowish']
  );
});

test('createStreamSources waits for delayed Comet when primary Torrentio fails', async () => {
  const cometStreams = [
    candidate({ infoHash: HASH('a'), name: 'Comet-after-primary-fail', source: 'comet' })
  ];
  const service = createStreamSources({
    sources: [
      {
        name: 'torrentio',
        service: { getStreams: async () => { throw new Error('down'); } }
      },
      {
        name: 'comet',
        optional: true,
        service: {
          getStreams: () =>
            new Promise((resolve) => setTimeout(() => resolve(cometStreams), 60))
        }
      }
    ],
    metadata: null,
    sourceGraceMs: 20,
    logger: silentLogger()
  });
  const streams = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.deepEqual(
    streams.map((item) => item.name),
    ['Comet-after-primary-fail']
  );
});

test('createStreamSources does not wait for slow Cinemeta when Comet produced candidates', async () => {
  const cometStreams = [
    candidate({
      infoHash: HASH('c'),
      name: 'Comet-small',
      source: 'comet',
      title: 'Movie.2011.GERMAN',
      behaviorHints: { filename: 'Movie.2011.mkv' }
    })
  ];
  const service = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: async () => [] } },
      { name: 'comet', optional: true, service: { getStreams: async () => cometStreams } }
    ],
    metadata: { getTitleInfo: () => new Promise(() => {}) },
    sourceGraceMs: 40,
    logger: silentLogger()
  });
  const started = Date.now();
  const streams = await service.getStreams({ type: 'movie', id: 'tt1' });
  const elapsed = Date.now() - started;
  assert.deepEqual(streams.map((item) => item.name), ['Comet-small']);
  assert.ok(elapsed < 500, `metadata blocked too long: ${elapsed}ms`);
});

test('createStreamSources cooldown skips a failing optional source and retries later', async () => {
  let time = 1000;
  let cometCalls = 0;
  const torrentioStreams = [
    candidate({ infoHash: HASH('d'), name: 'Torrentio-fast' })
  ];
  const cometStreams = [
    candidate({ infoHash: HASH('e'), name: 'Comet-later', source: 'comet' })
  ];
  const logger = silentLogger();
  const service = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: async () => torrentioStreams } },
      {
        name: 'comet',
        optional: true,
        service: {
          getStreams: async () => {
            cometCalls += 1;
            if (cometCalls === 1) throw new Error('comet down');
            return cometStreams;
          }
        }
      }
    ],
    metadata: null,
    now: () => time,
    sourceGraceMs: 10,
    failureCooldownMs: 1000,
    logger
  });

  const first = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.deepEqual(first.map((item) => item.name), ['Torrentio-fast']);
  assert.equal(cometCalls, 1);
  time += 100;
  const second = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.equal(cometCalls, 1);
  assert.deepEqual(second.map((item) => item.name), ['Torrentio-fast']);
  assert.ok(
    logger.entries.some(
      (entry) => entry[1] === 'Skipping stream source during failure cooldown'
    )
  );
  time += 1000;
  const third = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.equal(cometCalls, 2);
  assert.deepEqual(
    third.map((item) => item.name).sort(),
    ['Comet-later', 'Torrentio-fast']
  );
});

test('createStreamSources invalidates merged cache when metadata recovers', async () => {
  const torrentioStreams = [
    candidate({ infoHash: HASH('f'), name: 'Torrentio' })
  ];
  const cometStreams = [
    candidate({
      infoHash: HASH('1'),
      name: 'Comet-wrong-year',
      source: 'comet',
      title: 'Wrong.2011.1080p.GERMAN',
      behaviorHints: { filename: 'Wrong.2011.mkv' }
    })
  ];
  let metadataCalls = 0;
  const service = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: async () => torrentioStreams } },
      { name: 'comet', optional: true, service: { getStreams: async () => cometStreams } }
    ],
    metadata: {
      getTitleInfo: async () => {
        metadataCalls += 1;
        return metadataCalls === 1
          ? null
          : { name: 'Movie', year: 2002 };
      }
    },
    sourceGraceMs: 50,
    logger: silentLogger()
  });

  const first = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.deepEqual(
    first.map((item) => item.name).sort(),
    ['Comet-wrong-year', 'Torrentio']
  );
  const second = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.deepEqual(second.map((item) => item.name), ['Torrentio']);
});

test('createStreamSources tolerates one source or metadata failing and throws only if all sources fail', async () => {
  const logger = silentLogger();
  const service = createStreamSources({
    sources: [
      {
        name: 'torrentio',
        service: {
          getStreams: async () => {
            throw new Error('torrentio down');
          }
        }
      },
      {
        name: 'comet',
        optional: true,
        service: {
          getStreams: async () => [
            candidate({ infoHash: HASH('d'), name: 'Comet-live', source: 'comet' })
          ]
        }
      }
    ],
    metadata: {
      getTitleInfo: async () => {
        throw new Error('metadata down');
      }
    },
    logger
  });

  const streams = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.deepEqual(streams.map((item) => item.name), ['Comet-live']);
  assert.ok(
    logger.entries.some(
      (entry) => entry[0] === 'warn' && entry[1] === 'torrentio source failed'
    )
  );

  const allFail = createStreamSources({
    sources: [
      {
        name: 'torrentio',
        service: { getStreams: async () => { throw new Error('down'); } }
      }
    ],
    logger: silentLogger()
  });
  await assert.rejects(
    () => allFail.getStreams({ type: 'movie', id: 'tt1' }),
    /All stream sources failed/
  );
});

test('createStreamSources skips metadata for series and returns a stable merged array for cached sources', async () => {
  const sourceArray = [candidate({ infoHash: HASH('e'), name: 'T' })];
  let metadataCalls = 0;
  const service = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: async () => sourceArray } }
    ],
    metadata: {
      getTitleInfo: async () => {
        metadataCalls += 1;
        return { name: 'Series', year: 2020 };
      }
    },
    logger: silentLogger()
  });

  const first = await service.getStreams({ type: 'series', id: 'tt1:1:2' });
  const second = await service.getStreams({ type: 'series', id: 'tt1:1:2' });
  assert.equal(metadataCalls, 0);
  assert.equal(first, second);
  assert.equal(first[0], sourceArray[0]);
});

test('createStreamSources filters out non-array source results without hiding other sources', async () => {
  const service = createStreamSources({
    sources: [
      {
        name: 'torrentio',
        service: { getStreams: async () => ({ nope: true }) }
      },
      {
        name: 'comet',
        optional: true,
        service: {
          getStreams: async () => [candidate({ name: 'Comet', source: 'comet' })]
        }
      }
    ],
    logger: silentLogger()
  });
  const streams = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.deepEqual(streams.map((item) => item.name), ['Comet']);
});
