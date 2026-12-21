'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createStreamSources,
  dedupeStreamCandidates,
  extractReleaseTitleTokens,
  extractYears,
  filterCandidatesByTitle,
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

test('filterCometByYear rejects mismatched movies from all sources, ignores title years and preserves ranges', () => {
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
  assert.equal(yearFilteredCount, 3);
  assert.deepEqual(
    streams.map((item) => item.name),
    ['right', 'plus-one', 'no-year', 'resolution', 'color-space']
  );
  assert.equal(filterCometByYear(candidates, null).yearFilteredCount, 0);

  // Multiple conflicting years cannot use the ±1 tolerance to slip through as
  // a neighbouring film; an explicit range covering the expected year is kept.
  const conflicting = candidate({
    source: 'comet',
    name: 'conflicting-years',
    title: 'Wrong Film Part 2.2011.1080p',
    behaviorHints: { filename: 'Wrong.Film.Part.1.2010.1080p.mkv' }
  });
  const rangeCollection = candidate({
    source: 'comet',
    name: 'range-collection',
    title: 'Film Collection (2001-2011) 1080p',
    behaviorHints: { filename: 'Film.Collection.2001-2011.1080p.mkv' }
  });
  const conflictingFiltered = filterCometByYear(
    [conflicting, rangeCollection],
    2009
  );
  assert.equal(conflictingFiltered.yearFilteredCount, 1);
  assert.deepEqual(
    conflictingFiltered.streams.map((item) => item.name),
    ['range-collection']
  );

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

  // Explicit IMDb IDs from either source must match the requested movie.
  const wrongImdb = candidate({
    source: undefined,
    name: 'Part 2 wrong id',
    title: 'Harry Potter Part 2 [imdbid-tt1201607]',
    behaviorHints: { filename: 'Harry.Potter.Part.2.[imdbid-tt1201607].mkv' }
  });
  const rightImdb = candidate({
    source: 'comet',
    name: 'Part 1 right id',
    title: 'Harry Potter Part 1 [imdbid-tt0926084]',
    behaviorHints: { filename: 'Harry.Potter.Part.1.[imdbid-tt0926084].mkv' }
  });
  const imdbFiltered = filterCometByYear(
    [wrongImdb, rightImdb],
    2010,
    [],
    {
      expectedId: 'tt0926084',
      expectedTitles: ['Harry Potter and the Deathly Hallows: Part 1']
    }
  );
  assert.equal(imdbFiltered.yearFilteredCount, 1);
  assert.deepEqual(
    imdbFiltered.streams.map((item) => item.name),
    ['Part 1 right id']
  );

  // Part 2 rows cannot pass as Part 1 via the single-year tolerance.
  const part2NoYear = candidate({
    source: 'comet',
    name: 'Part 2 2011',
    title: 'Harry Potter and the Deathly Hallows Part 2 (2011) 1080p',
    behaviorHints: {
      filename: 'Harry.Potter.Deathly.Hallows.Part.2.2011.1080p.mkv'
    }
  });
  const part2NoYearText = candidate({
    source: 'comet',
    name: 'Part 2 marker',
    title: 'Harry Potter Deathly Hallows Partie 2 1080p',
    behaviorHints: { filename: 'Harry.Potter.Partie.2.1080p.mkv' }
  });
  const part1 = candidate({
    source: 'comet',
    name: 'Part 1 2010',
    title: 'Harry Potter and the Deathly Hallows Part 1 (2010) 1080p',
    behaviorHints: {
      filename: 'Harry.Potter.Deathly.Hallows.Part.1.2010.1080p.mkv'
    }
  });
  const partFiltered = filterCometByYear(
    [part2NoYear, part2NoYearText, part1],
    2010,
    [],
    {
      expectedId: 'tt0926084',
      expectedTitles: ['Harry Potter and the Deathly Hallows: Part 1']
    }
  );
  assert.equal(partFiltered.yearFilteredCount, 2);
  assert.deepEqual(
    partFiltered.streams.map((item) => item.name),
    ['Part 1 2010']
  );
});

test('filterCandidatesByTitle drops wrong-film rows and fails open on unclear titles', () => {
  const porrada = candidate({
    infoHash: HASH('a'),
    name: 'Torrentio 1080p',
    title: 'Porrada 2026 WEB-DL 1080p x264 DUAL 5.1\n👤 13 💾 2.39 GB ⚙️ BluDV',
    behaviorHints: { filename: 'Porrada 2026 WEB-DL 1080p x264 DUAL 5.1.mkv' }
  });
  const right = candidate({
    infoHash: HASH('b'),
    name: 'Torrentio 1080p',
    title: 'You Can See Everything 2026 1080p\n👤 20',
    behaviorHints: { filename: 'You.Can.See.Everything.2026.1080p.mkv' }
  });
  const localized = candidate({
    infoHash: HASH('c'),
    name: 'Torrentio 1080p',
    title: 'Harry Potter und der Halbblutprinz 2002 1080p',
    behaviorHints: {
      filename: 'Harry.Potter.und.der.Halbblutprinz.2002.1080p.mkv'
    }
  });
  assert.deepEqual(extractReleaseTitleTokens(porrada), ['porrada']);
  assert.deepEqual(extractReleaseTitleTokens(right), [
    'you',
    'can',
    'see',
    'everything'
  ]);

  const { streams, titleFilteredCount } = filterCandidatesByTitle(
    [porrada, right, localized],
    ['You Can See Everything', 'Harry Potter and the Chamber of Secrets']
  );
  assert.equal(titleFilteredCount, 1);
  assert.deepEqual(streams.map((item) => item.infoHash), [HASH('b'), HASH('c')]);

  // Fail open when the title list is missing/empty or a candidate has no
  // parseable title tokens.
  assert.equal(
    filterCandidatesByTitle([porrada], []).titleFilteredCount,
    0
  );
  assert.equal(
    filterCandidatesByTitle(
      [candidate({ infoHash: HASH('d'), title: '', behaviorHints: {} })],
      ['You Can See Everything']
    ).titleFilteredCount,
    0
  );
  // Title years such as 1917 are preserved rather than treated as release tags.
  assert.deepEqual(
    extractReleaseTitleTokens(
      candidate({
        title: '1917.2019.1080p.GERMAN',
        behaviorHints: { filename: '1917.2019.1080p.GERMAN.mkv' }
      })
    ),
    ['1917']
  );
});

test('createStreamSources applies title matching to Torrentio rows and supports disabling it', async () => {
  const torrentioStreams = [
    candidate({
      infoHash: HASH('a'),
      name: 'Porrada-wrong-film',
      title: 'Porrada 2026 WEB-DL 1080p x264 DUAL 5.1',
      behaviorHints: { filename: 'Porrada 2026 WEB-DL 1080p x264 DUAL 5.1.mkv' }
    }),
    candidate({
      infoHash: HASH('b'),
      name: 'You-Can-See-Everything',
      title: 'You.Can.See.Everything.2026.1080p.GERMAN',
      behaviorHints: { filename: 'You.Can.See.Everything.2026.1080p.GERMAN.mkv' }
    })
  ];
  const metadata = {
    getTitleInfo: async () => ({
      name: 'You Can See Everything',
      year: 2026,
      titles: ['You Can See Everything']
    })
  };
  const logger = silentLogger();
  const service = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: async () => torrentioStreams } }
    ],
    metadata,
    logger
  });
  const streams = await service.getStreams({ type: 'movie', id: 'tt45368240' });
  assert.deepEqual(streams.map((item) => item.name), ['You-Can-See-Everything']);
  const summary = logger.entries.find(
    (entry) => entry[1] === 'Stream sources merged'
  );
  assert.equal(summary[2].titleFilteredCount, 1);

  const disabled = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: async () => torrentioStreams } }
    ],
    metadata,
    titleFilterEnabled: false,
    logger: silentLogger()
  });
  const unfiltered = await disabled.getStreams({
    type: 'movie',
    id: 'tt45368240'
  });
  assert.equal(unfiltered.length, 2);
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

test('title matching uses both filename and title line, strips prefix tags and weak words', () => {
  const genericFilenameWithDuneTitle = candidate({
    infoHash: HASH('a'),
    name: 'Torrentio 1080p',
    title: 'Dune.Part.Two.2024.1080p.GERMAN',
    behaviorHints: { filename: 'Movie.mkv' }
  });
  const prefixed = candidate({
    infoHash: HASH('b'),
    name: 'Torrentio 1080p',
    title: '[YTS] The.Web.2024.1080p.GERMAN',
    behaviorHints: { filename: '[YTS] The.Web.2024.1080p.GERMAN.mkv' }
  });
  const wrongSharedWeakWord = candidate({
    infoHash: HASH('c'),
    name: 'Torrentio 1080p',
    title: 'You.Are.Next.2026.1080p.GERMAN',
    behaviorHints: { filename: 'You.Are.Next.2026.1080p.GERMAN.mkv' }
  });
  const dune = filterCandidatesByTitle(
    [genericFilenameWithDuneTitle],
    ['Dune: Part Two']
  );
  assert.equal(dune.titleFilteredCount, 0);
  assert.equal(dune.streams.length, 1);

  const web = filterCandidatesByTitle([prefixed], ['The Web']);
  assert.equal(web.titleFilteredCount, 0);

  const wrong = filterCandidatesByTitle(
    [wrongSharedWeakWord],
    ['You Can See Everything']
  );
  assert.equal(wrong.titleFilteredCount, 1);
  assert.equal(wrong.streams.length, 0);
});

test('title-year extraction uses originalName/aliases and skips metadata when unused', async () => {
  const rows = [
    candidate({
      infoHash: HASH('a'),
      name: '1917-GER',
      source: 'comet',
      title: '1917.2019.1080p.GERMAN',
      behaviorHints: { filename: '1917.2019.1080p.GERMAN.mkv' }
    })
  ];
  const service = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: async () => rows } },
      {
        name: 'comet',
        optional: true,
        service: { getStreams: async () => rows }
      }
    ],
    metadata: {
      getTitleInfo: async () => ({
        name: '1917',
        originalName: '1917',
        year: 2019,
        titles: ['1917']
      })
    },
    logger: silentLogger()
  });
  const merged = await service.getStreams({ type: 'movie', id: 'tt8579674' });
  assert.equal(merged.length, 1);

  let metadataCalls = 0;
  const skipped = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: async () => rows } }
    ],
    titleFilterEnabled: false,
    metadata: {
      getTitleInfo: async () => {
        metadataCalls += 1;
        return { name: '1917', year: 2019, titles: ['1917'] };
      }
    },
    logger: silentLogger()
  });
  assert.equal(
    (await skipped.getStreams({ type: 'movie', id: 'tt1' })).length,
    1
  );
  assert.equal(metadataCalls, 0);
});

test('title filter warns when it removes every candidate', async () => {
  const logger = silentLogger();
  const rows = [
    candidate({
      infoHash: HASH('a'),
      name: 'Porrada',
      title: 'Porrada 2026 1080p GERMAN',
      behaviorHints: { filename: 'Porrada.2026.1080p.GERMAN.mkv' }
    })
  ];
  const service = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: async () => rows } }
    ],
    metadata: {
      getTitleInfo: async () => ({
        name: 'You Can See Everything',
        year: 2026,
        titles: ['You Can See Everything']
      })
    },
    logger
  });
  const result = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.equal(result.length, 0);
  assert.ok(
    logger.entries.some(
      (entry) => entry[0] === 'warn' && entry[1] === 'Title filter removed all candidates'
    )
  );
});

test('createStreamSources honors a caller deadline to include late optional results', async () => {
  const torrentioStreams = [
    candidate({ infoHash: HASH('f'), name: 'Torrentio-fast' })
  ];
  let releaseComet;
  const cometResult = new Promise((resolve) => {
    releaseComet = resolve;
  });
  const service = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: async () => torrentioStreams } },
      { name: 'comet', optional: true, service: { getStreams: () => cometResult } }
    ],
    metadata: null,
    sourceGraceMs: 20,
    logger: silentLogger()
  });
  const started = Date.now();
  const deadline = started + 140;
  setTimeout(() => {
    releaseComet([
      candidate({ infoHash: HASH('e'), name: 'Comet-late' })
    ]);
  }, 70);
  const streams = await service.getStreams({
    type: 'movie',
    id: 'tt1',
    deadline
  });
  const elapsed = Date.now() - started;
  assert.deepEqual(
    streams.map((item) => item.name).sort(),
    ['Comet-late', 'Torrentio-fast']
  );
  assert.ok(elapsed >= 60, `expected to wait for late Comet, got ${elapsed}ms`);
  assert.ok(elapsed < 500, `deadline wait blocked too long: ${elapsed}ms`);
});

test('createStreamSources caps hanging optional sources at the caller deadline', async () => {
  const torrentioStreams = [
    candidate({ infoHash: HASH('f'), name: 'Torrentio-fast' })
  ];
  const never = new Promise(() => {});
  const service = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: async () => torrentioStreams } },
      { name: 'comet', optional: true, service: { getStreams: () => never } }
    ],
    metadata: null,
    sourceGraceMs: 5000,
    logger: silentLogger()
  });
  const started = Date.now();
  const streams = await service.getStreams({
    type: 'movie',
    id: 'tt1',
    deadline: started + 60
  });
  const elapsed = Date.now() - started;
  assert.deepEqual(streams.map((item) => item.name), ['Torrentio-fast']);
  assert.ok(elapsed >= 45, `expected deadline wait, got ${elapsed}ms`);
  assert.ok(elapsed < 300, `deadline wait blocked too long: ${elapsed}ms`);
});

test('createStreamSources caps hanging primary and fallback sources at the caller deadline', async () => {
  const never = new Promise(() => {});
  const service = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: () => never } },
      { name: 'comet', optional: true, service: { getStreams: () => never } }
    ],
    metadata: null,
    sourceGraceMs: 5000,
    logger: silentLogger()
  });
  const started = Date.now();
  await assert.rejects(
    () =>
      service.getStreams({
        type: 'movie',
        id: 'tt1',
        deadline: started + 60
      }),
    /All stream sources failed/
  );
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 45, `expected deadline wait, got ${elapsed}ms`);
  assert.ok(elapsed < 300, `deadline wait blocked too long: ${elapsed}ms`);
});

test('createStreamSources caps hanging Cinemeta metadata at the caller deadline', async () => {
  const torrentioStreams = [
    candidate({ infoHash: HASH('f'), name: 'Torrentio-fast' })
  ];
  const never = new Promise(() => {});
  const service = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: async () => torrentioStreams } }
    ],
    metadata: { getTitleInfo: () => never },
    logger: silentLogger()
  });
  const started = Date.now();
  const streams = await service.getStreams({
    type: 'movie',
    id: 'tt1',
    deadline: started + 60
  });
  const elapsed = Date.now() - started;
  assert.deepEqual(streams.map((item) => item.name), ['Torrentio-fast']);
  assert.ok(elapsed >= 45, `expected metadata deadline wait, got ${elapsed}ms`);
  assert.ok(elapsed < 300, `metadata deadline blocked too long: ${elapsed}ms`);
});

test('createStreamSources caps the primary phase when no caller deadline is given', async () => {
  const never = new Promise(() => {});
  const service = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: () => never } },
      {
        name: 'comet',
        optional: true,
        service: {
          getStreams: async () => [
            candidate({ infoHash: HASH('e'), name: 'Comet-fast', source: 'comet' })
          ]
        }
      }
    ],
    metadata: null,
    sourceGraceMs: 10,
    primaryWaitMs: 40,
    logger: silentLogger()
  });
  const started = Date.now();
  const streams = await service.getStreams({ type: 'movie', id: 'tt1' });
  const elapsed = Date.now() - started;
  assert.deepEqual(streams.map((item) => item.name), ['Comet-fast']);
  assert.ok(elapsed >= 30, `expected primary wait, got ${elapsed}ms`);
  assert.ok(elapsed < 500, `primary wait blocked too long: ${elapsed}ms`);
});

test('extracts Latin fallback tokens from bilingual localized release titles', () => {
  const bilingual = candidate({
    infoHash: HASH('e'),
    title:
      '📄 [47BT]哈利·波特与混血王子 4K Harry.Potter.and.the.Half-Blood.Prince.2009.2160p.BluRay.H265.10bit.AAC',
    behaviorHints: {}
  });
  const tokens = extractReleaseTitleTokens(bilingual);
  assert.ok(tokens.includes('harry'));
  assert.ok(tokens.includes('potter'));
  assert.equal(
    filterCandidatesByTitle(
      [bilingual],
      ['Harry Potter and the Half-Blood Prince']
    ).titleFilteredCount,
    0
  );

  const leadingMarker = candidate({
    infoHash: HASH('f'),
    title: '📄 [Group] 4K 中文 Harry.Potter.and.the.Half-Blood.Prince.2009.1080p',
    behaviorHints: {}
  });
  assert.equal(
    filterCandidatesByTitle(
      [leadingMarker],
      ['Harry Potter and the Half-Blood Prince']
    ).titleFilteredCount,
    0
  );

  // Numeric channel/codec tokens must not create false title matches.
  const wrong = candidate({
    infoHash: HASH('9'),
    title: '中文 4K Wrong.Film.2020.1080p.x265.5.1.YTS',
    behaviorHints: {}
  });
  assert.equal(filterCandidatesByTitle([wrong], ['5']).titleFilteredCount, 1);
});

test('filterCandidatesByTitle keeps fully localized configured-language releases as demoted fallback', async () => {
  const localized = candidate({
    infoHash: HASH('e'),
    name: 'Torrentio\n1080p',
    title:
      'Die Verurteilten (1994) [1080p] [2.0 5.1] [ger eng] [Vio]\n👤 20 💾 3 GB',
    behaviorHints: { filename: 'Die.Verurteilten.1994.1080p.mkv' }
  });
  const french = candidate({
    infoHash: HASH('f'),
    name: 'Torrentio\n1080p',
    title: 'Le Bon Film (1994) [1080p] [FRENCH]\n👤 20 💾 3 GB',
    behaviorHints: { filename: 'Le.Bon.Film.1994.1080p.mkv' }
  });

  const result = filterCandidatesByTitle(
    [localized, french],
    ['The Shawshank Redemption'],
    { allowedAudioLanguages: ['ger', 'eng'] }
  );
  assert.equal(result.titleFallbackCount, 1);
  assert.equal(result.titleFilteredCount, 1);
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].titleMismatch, true);
  assert.equal(result.streams[0].infoHash, HASH('e'));
  assert.notEqual(result.streams[0], localized);
  assert.equal(localized.titleMismatch, undefined);

  // Without configured allowed languages the existing strict drop remains.
  const strict = filterCandidatesByTitle(
    [localized],
    ['The Shawshank Redemption']
  );
  assert.equal(strict.titleFilteredCount, 1);
  assert.equal(strict.titleFallbackCount, 0);
  assert.equal(strict.streams.length, 0);

  // Explicit audio outside the allowed configuration is still dropped.
  const wrongLanguage = filterCandidatesByTitle(
    [localized],
    ['The Shawshank Redemption'],
    { allowedAudioLanguages: ['eng'] }
  );
  assert.equal(wrongLanguage.titleFilteredCount, 0);
  assert.equal(wrongLanguage.streams.length, 1);
  const frenchOnly = filterCandidatesByTitle(
    [french],
    ['The Shawshank Redemption'],
    { allowedAudioLanguages: ['ger'] }
  );
  assert.equal(frenchOnly.titleFilteredCount, 1);
  assert.equal(frenchOnly.titleFallbackCount, 0);

  // createStreamSources forwards the configured languages and logs the count.
  const logger = silentLogger();
  const service = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: async () => [localized] } }
    ],
    metadata: {
      getTitleInfo: async () => ({
        name: 'The Shawshank Redemption',
        year: 1994,
        titles: ['The Shawshank Redemption']
      })
    },
    allowedAudioLanguages: ['ger', 'eng'],
    logger
  });
  const merged = await service.getStreams({ type: 'movie', id: 'tt0111161' });
  assert.equal(merged.length, 1);
  assert.equal(merged[0].titleMismatch, true);
  const summary = logger.entries.find(
    (entry) => entry[1] === 'Stream sources merged'
  );
  assert.equal(summary[2].titleFallbackCount, 1);
  assert.equal(summary[2].titleFilteredCount, 0);
});

test('filterCometByYear rejects a conflicting behaviorHints filename in a multi-file collection', () => {
  const hp1WrongFile = candidate({
    infoHash: HASH('a'),
    title:
      '📄 Harry.Potter.à.l’école.des.sorciers.(2001).MULTI.4k.10Bits.UHDLight.x265.KiRA.mkv\n' +
      '📹 hevc\n👤 41 💾 11.7 GB 🔎 Torrentio|Torrent9',
    behaviorHints: {
      filename:
        'Harry.Potter.et.les.Reliques.de.la.Mort.Part.1.(2010).MULTI.4k.10Bits.UHDLight.x265.KiRA.mkv'
    }
  });
  const matchingCollection = candidate({
    infoHash: HASH('b'),
    title:
      'Harry Potter Complete Collection 2001-2011 MULTi 4k 10Bits UHDLight x265 KiRA\n' +
      'Harry.Potter.à.l’école.des.sorciers.(2001).MULTI.4k.10Bits.UHDLight.x265.KiRA.mkv\n' +
      '👤 48 💾 11.68 GB',
    behaviorHints: {
      filename:
        'Harry.Potter.à.l’école.des.sorciers.(2001).MULTI.4k.10Bits.UHDLight.x265.KiRA.mkv'
    }
  });
  const result = filterCometByYear(
    [hp1WrongFile, matchingCollection],
    2001,
    [],
    { expectedId: 'tt0241527', expectedTitles: ["Harry Potter and the Sorcerer's Stone"] }
  );
  assert.equal(result.yearFilteredCount, 1);
  assert.equal(result.streams.length, 1);
  assert.equal(result.streams[0].infoHash, HASH('b'));
});

test('filterCometByYear rejects a conflicting part marker in the selected filename', () => {
  const wrongPartFile = candidate({
    infoHash: HASH('c'),
    title:
      'Harry Potter and the Deathly Hallows Part 1 (2010) MULTI 1080p\n' +
      'Harry.Potter.Deathly.Hallows.Part.2.2011.mkv',
    behaviorHints: {
      filename: 'Harry.Potter.Deathly.Hallows.Part.2.2011.mkv'
    }
  });
  const result = filterCometByYear(
    [wrongPartFile],
    2010,
    [],
    {
      expectedId: 'tt0926084',
      expectedTitles: ['Harry Potter and the Deathly Hallows: Part 1']
    }
  );
  assert.equal(result.yearFilteredCount, 1);
  assert.equal(result.streams.length, 0);
});

test('dedupeStreamCandidates collapses MediaFusion duplicates onto earlier sources and keeps new hashes', () => {
  const hash = 'a'.repeat(40);
  const newHash = 'b'.repeat(40);
  const primary = {
    name: 'Torrentio\n4k HDR',
    title: 'Movie.2009.2160p.REMUX.GERMAN\n👤 5 💾 20 GB',
    infoHash: hash,
    behaviorHints: { filename: 'Movie.2009.2160p.REMUX.GERMAN.mkv' },
    sources: ['dht:' + hash]
  };
  const mediafusionDuplicate = {
    name: 'MediaFusion\n2160p',
    title:
      '📄 Movie 2009 2160p REMUX German\n📺 BluRay REMUX\n📦 20 GB 👤 5\n🌐 English + German',
    infoHash: hash,
    source: 'mediafusion',
    behaviorHints: { filename: 'Movie 2009 2160p REMUX German' },
    trackers: ['udp://tracker.opentrackr.org:1337/announce']
  };
  const mediafusionNew = {
    name: 'MediaFusion\n1080p',
    title:
      '📄 Other.2009.1080p.WEB-DL.mkv\n📺 WEB-DL\n📦 4 GB\n🌐 English',
    infoHash: newHash,
    source: 'mediafusion',
    behaviorHints: { filename: 'Other.2009.1080p.WEB-DL.mkv' },
    trackers: ['udp://tracker.opentrackr.org:1337/announce']
  };
  const { streams, dedupedCount } = dedupeStreamCandidates([
    primary,
    mediafusionDuplicate,
    mediafusionNew
  ]);
  assert.equal(streams.length, 2);
  assert.equal(dedupedCount, 1);
  assert.equal(streams[0].infoHash, hash);
  assert.equal(streams[0].name, 'Torrentio\n4k HDR');
  assert.equal(
    streams[0].behaviorHints.filename,
    'Movie.2009.2160p.REMUX.GERMAN.mkv'
  );
  assert.deepEqual(streams[0].trackers, [
    'udp://tracker.opentrackr.org:1337/announce'
  ]);
  assert.equal(streams[1].infoHash, newHash);
  assert.equal(streams[1].source, 'mediafusion');
});

test('dedupeStreamCandidates keeps MediaFusion-only multi-file rows and fills missing hints', () => {
  const hash = 'c'.repeat(40);
  const multiFile = dedupeStreamCandidates([
    {
      name: 'MediaFusion\n1080p',
      title: '📄 Film.Part.1.mkv\n🌐 German',
      infoHash: hash,
      source: 'mediafusion',
      behaviorHints: { filename: 'Film.Part.1.mkv' }
    },
    {
      name: 'MediaFusion\n1080p',
      title: '📄 Film.Part.2.mkv\n🌐 German',
      infoHash: hash,
      source: 'mediafusion',
      behaviorHints: { filename: 'Film.Part.2.mkv' }
    }
  ]);
  assert.equal(multiFile.streams.length, 2);
  assert.deepEqual(
    multiFile.streams.map((stream) => stream.behaviorHints.filename),
    ['Film.Part.1.mkv', 'Film.Part.2.mkv']
  );

  const emptyHintHash = 'd'.repeat(40);
  const filled = dedupeStreamCandidates([
    {
      name: 'Torrentio',
      title: 'Movie.2009.German',
      infoHash: emptyHintHash,
      behaviorHints: {},
      sources: ['dht:' + emptyHintHash]
    },
    {
      name: 'MediaFusion\n1080p',
      title: '📄 Movie.2009.German.mkv\n📦 4 GB\n🌐 German',
      infoHash: emptyHintHash,
      source: 'mediafusion',
      behaviorHints: {
        filename: 'Movie.2009.German.mkv',
        videoSize: 4 * 1024 ** 3
      },
      fileIdx: 1,
      trackers: ['udp://tracker.opentrackr.org:1337/announce']
    }
  ]);
  assert.equal(filled.streams.length, 1);
  assert.equal(filled.streams[0].name, 'Torrentio');
  assert.equal(filled.streams[0].behaviorHints.filename, 'Movie.2009.German.mkv');
  assert.equal(filled.streams[0].behaviorHints.videoSize, 4 * 1024 ** 3);
  assert.equal(filled.streams[0].fileIdx, 1);
  assert.deepEqual(filled.streams[0].trackers, [
    'udp://tracker.opentrackr.org:1337/announce'
  ]);
});

test('dedupeStreamCandidates merges duplicate trackers onto the matching multi-file candidate', () => {
  const hash = 'e'.repeat(40);
  const trackerA = 'udp://tracker.a.example:6969/announce';
  const trackerB = 'udp://tracker.b.example:6969/announce';
  const { streams } = dedupeStreamCandidates([
    {
      name: 'Torrentio',
      title: 'Movie CD1',
      infoHash: hash,
      behaviorHints: { filename: 'Movie.CD1.mkv' }
    },
    {
      name: 'Torrentio',
      title: 'Movie CD2',
      infoHash: hash,
      behaviorHints: { filename: 'Movie.CD2.mkv' }
    },
    {
      name: 'Comet',
      title: 'Movie CD2 duplicate',
      infoHash: hash,
      behaviorHints: { filename: 'Movie.CD2.mkv' },
      trackers: [trackerB]
    }
  ]);
  assert.equal(streams.length, 2);
  assert.equal(streams[0].behaviorHints.filename, 'Movie.CD1.mkv');
  assert.equal(streams[1].behaviorHints.filename, 'Movie.CD2.mkv');
  assert.equal(streams[0].trackers, undefined);
  assert.deepEqual(streams[1].trackers, [trackerB]);
  assert.notEqual(trackerA, trackerB);
});

test('dedupeStreamCandidates preserves trackers supplied by a later duplicate source', () => {
  const hash = 'a'.repeat(40);
  const primary = {
    name: 'Torrentio',
    title: 'Movie.2009.1080p.GERMAN',
    infoHash: hash,
    behaviorHints: { filename: 'Movie.mkv' },
    sources: ['dht:' + hash]
  };
  const donor = {
    name: 'Comet',
    title: 'Movie.2009.1080p.GERMAN',
    infoHash: hash,
    behaviorHints: { filename: 'Movie.mkv' },
    trackers: ['udp://tracker.opentrackr.org:1337/announce'],
    sources: ['dht:' + hash]
  };
  const { streams } = dedupeStreamCandidates([primary, donor]);
  assert.equal(streams.length, 1);
  assert.deepEqual(streams[0].trackers, [
    'udp://tracker.opentrackr.org:1337/announce'
  ]);
  assert.ok(streams[0].sources.includes('dht:' + hash));
});

test('dedupeStreamCandidates propagates IMDb-verified title identity from a later source', () => {
  const hash = 'a'.repeat(40);
  const primary = {
    name: 'Torrentio\n4k',
    title: 'Der Untergang 2004 2160p UHD BDRip German\n👤 28 💾 23.8 GB',
    infoHash: hash,
    behaviorHints: {},
    sources: ['dht:' + hash]
  };
  const donor = {
    name: 'TorrentGalaxy\n2160p',
    title: 'Der Untergang 2004 2160p UHD BDRip German\n👤 28 💾 23.8 GB',
    infoHash: hash,
    behaviorHints: {},
    source: 'torrentgalaxy',
    trustedTitleMatch: true
  };
  const { streams } = dedupeStreamCandidates([primary, donor]);
  assert.equal(streams.length, 1);
  assert.equal(streams[0].name, 'Torrentio\n4k');
  assert.equal(streams[0].trustedTitleMatch, true);
  const filtered = filterCandidatesByTitle(streams, ['Downfall'], {
    allowedAudioLanguages: ['ger', 'eng']
  });
  assert.equal(filtered.streams.length, 1);
  assert.equal(filtered.streams[0].trustedTitleMatch, true);
});

test('createStreamSources caps the primary phase inside a longer caller deadline', async () => {
  const never = new Promise(() => {});
  const service = createStreamSources({
    sources: [
      { name: 'torrentio', service: { getStreams: () => never } },
      {
        name: 'comet',
        optional: true,
        service: {
          getStreams: async () => [
            candidate({ infoHash: HASH('e'), name: 'Comet-fast', source: 'comet' })
          ]
        }
      }
    ],
    metadata: null,
    sourceGraceMs: 10,
    primaryWaitMs: 40,
    logger: silentLogger()
  });
  const started = Date.now();
  const streams = await service.getStreams({
    type: 'movie',
    id: 'tt1',
    deadline: started + 5000
  });
  const elapsed = Date.now() - started;
  assert.deepEqual(streams.map((item) => item.name), ['Comet-fast']);
  assert.ok(elapsed >= 30, `expected primary wait, got ${elapsed}ms`);
  assert.ok(elapsed < 500, `primary wait blocked too long: ${elapsed}ms`);
});
