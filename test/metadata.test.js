'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createMetadataService,
  inferOriginalLanguage,
  parseCountries,
  parseRuntimeMinutes,
  parseYear
} = require('../src/services/metadata');
const { jsonResponse, silentLogger } = require('./helpers');

test('parseCountries and inferOriginalLanguage map configured-language origins', () => {
  assert.deepEqual(parseCountries('United States, Canada'), [
    'united states',
    'canada'
  ]);
  assert.deepEqual(parseCountries(['Germany', 'United States']), [
    'germany',
    'united states'
  ]);
  assert.equal(inferOriginalLanguage('United States'), 'eng');
  assert.equal(inferOriginalLanguage('U.S.'), 'eng');
  assert.equal(inferOriginalLanguage('U.S.A.'), 'eng');
  assert.equal(inferOriginalLanguage('United Kingdom (UK)'), 'eng');
  assert.equal(inferOriginalLanguage('United Kingdom, France, United States'), 'eng');
  assert.equal(inferOriginalLanguage('Germany'), 'ger');
  assert.equal(inferOriginalLanguage('Austria'), 'ger');
  assert.equal(inferOriginalLanguage('Liechtenstein'), 'ger');
  assert.equal(inferOriginalLanguage('Germany, United States'), 'eng');
  assert.equal(inferOriginalLanguage('Spain'), null);
  assert.equal(inferOriginalLanguage('Japan'), null);
  assert.equal(inferOriginalLanguage(undefined), null);
});

test('createMetadataService infers originalLanguage from Cinemeta country', async () => {
  const metaByUrl = {
    'https://meta.example/meta/movie/tt1.json': {
      name: 'US Film',
      year: '2026',
      country: 'United States'
    },
    'https://meta.example/meta/movie/tt2.json': {
      name: 'German Film',
      year: '2026',
      country: 'Germany'
    },
    'https://meta.example/meta/movie/tt3.json': {
      name: 'Spanish Film',
      year: '2026',
      country: 'Spain'
    }
  };
  const service = createMetadataService({
    baseUrl: 'https://meta.example',
    timeoutMs: 1000,
    fetchImpl: async (url) => jsonResponse({ meta: metaByUrl[url] }),
    logger: silentLogger()
  });
  assert.equal(
    (await service.getTitleInfo({ type: 'movie', id: 'tt1' })).originalLanguage,
    'eng'
  );
  assert.equal(
    (await service.getTitleInfo({ type: 'movie', id: 'tt2' })).originalLanguage,
    'ger'
  );
  assert.equal(
    (await service.getTitleInfo({ type: 'movie', id: 'tt3' })).originalLanguage,
    null
  );
});

test('parseYear extracts a four-digit year from strings or numbers', () => {
  assert.equal(parseYear('2002'), 2002);
  assert.equal(parseYear(2002), 2002);
  assert.equal(parseYear('2011–2019'), 2011);
  assert.equal(parseYear('Released 2002-11-14'), 2002);
  assert.equal(parseYear('unknown'), null);
  assert.equal(parseYear(undefined), null);
  assert.equal(parseYear(2099), 2099);
  assert.equal(parseYear(2100), null);
  assert.equal(parseYear(2200), null);
});

test('createMetadataService fetches, caches and normalizes Cinemeta movie info', async () => {
  let time = 1000;
  let calls = 0;
  const urls = [];
  const service = createMetadataService({
    baseUrl: 'https://meta.example/',
    timeoutMs: 1000,
    cacheTtlMs: 5000,
    now: () => time,
    fetchImpl: async (url) => {
      urls.push(url);
      calls += 1;
      return jsonResponse({
        meta: { name: 'Harry Potter and the Chamber of Secrets', year: '2002' }
      });
    },
    logger: silentLogger()
  });

  const info = await service.getTitleInfo({ type: 'movie', id: 'tt0295297' });
  const cached = await service.getTitleInfo({ type: 'movie', id: 'tt0295297' });
  assert.equal(calls, 1);
  assert.deepEqual(info, {
    name: 'Harry Potter and the Chamber of Secrets',
    year: 2002,
    titles: ['Harry Potter and the Chamber of Secrets'],
    originalLanguage: null,
    runtimeMinutes: null
  });
  assert.equal(cached, info);
  assert.deepEqual(urls, ['https://meta.example/meta/movie/tt0295297.json']);

  time += 5001;
  await service.getTitleInfo({ type: 'movie', id: 'tt0295297' });
  assert.equal(calls, 2);
});

test('createMetadataService collects name, originalName and aliases as titles', async () => {
  const service = createMetadataService({
    baseUrl: 'https://meta.example',
    timeoutMs: 1000,
    fetchImpl: async () =>
      jsonResponse({
        meta: {
          name: 'Brawlers',
          originalName: 'Bagarre',
          aliases: ['Porrada', 'Brawlers'],
          year: '2026'
        }
      }),
    logger: silentLogger()
  });
  const info = await service.getTitleInfo({ type: 'movie', id: 'tt39402339' });
  assert.equal(info.name, 'Brawlers');
  assert.equal(info.year, 2026);
  assert.deepEqual(info.titles, ['Brawlers', 'Bagarre', 'Porrada']);
});

test('createMetadataService uses releaseInfo fallback and strips series episode ids', async () => {
  const urls = [];
  const service = createMetadataService({
    baseUrl: 'https://meta.example',
    timeoutMs: 1000,
    fetchImpl: async (url) => {
      urls.push(url);
      return jsonResponse({
        meta: { name: 'Series', releaseInfo: '2011–2019' }
      });
    },
    logger: silentLogger()
  });

  const info = await service.getTitleInfo({ type: 'series', id: 'tt123:2:5' });
  assert.deepEqual(info, {
    name: 'Series',
    year: 2011,
    titles: ['Series'],
    originalLanguage: null,
    runtimeMinutes: null
  });
  assert.deepEqual(urls, ['https://meta.example/meta/series/tt123.json']);
});

test('createMetadataService coalesces concurrent lookups and skips invalid ids', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const service = createMetadataService({
    baseUrl: 'https://meta.example',
    timeoutMs: 1000,
    fetchImpl: async () => {
      calls += 1;
      await gate;
      return jsonResponse({ meta: { name: 'Movie', year: '2002' } });
    },
    logger: silentLogger()
  });

  const p1 = service.getTitleInfo({ type: 'movie', id: 'tt1' });
  const p2 = service.getTitleInfo({ type: 'movie', id: 'tt1:1:1' });
  await Promise.resolve();
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(calls, 1);
  assert.equal(r1.year, 2002);
  assert.equal(r2, r1);
  assert.equal(await service.getTitleInfo({ type: 'movie', id: 'bad' }), null);
  assert.equal(await service.getTitleInfo({ type: 'channel', id: 'tt1' }), null);
  assert.equal(calls, 1);
});

test('createMetadataService fails open and caches failures for a short cooldown', async () => {
  let time = 1000;
  let calls = 0;
  const logger = silentLogger();
  const service = createMetadataService({
    baseUrl: 'https://meta.example',
    timeoutMs: 1000,
    cacheTtlMs: 5000,
    now: () => time,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) throw new Error('network down');
      return jsonResponse({ meta: { name: 'Movie', year: 2002 } });
    },
    logger
  });

  assert.equal(await service.getTitleInfo({ type: 'movie', id: 'tt1' }), null);
  assert.equal(await service.getTitleInfo({ type: 'movie', id: 'tt1' }), null);
  assert.equal(calls, 1);
  assert.ok(
    logger.entries.some((entry) => entry[1] === 'Cinemeta lookup failed')
  );
  time += 60_001;
  assert.equal((await service.getTitleInfo({ type: 'movie', id: 'tt1' })).year, 2002);
  assert.equal(calls, 2);
});

test('createMetadataService never throws on malformed responses', async () => {
  const service = createMetadataService({
    baseUrl: 'https://meta.example',
    timeoutMs: 1000,
    fetchImpl: async () => jsonResponse({ nope: true }),
    logger: silentLogger()
  });
  assert.equal(await service.getTitleInfo({ type: 'movie', id: 'tt1' }), null);
});

test('createMetadataService falls back to releaseInfo when year is invalid and shortens null-year cache', async () => {
  let time = 1000;
  let calls = 0;
  const service = createMetadataService({
    baseUrl: 'https://meta.example',
    timeoutMs: 1000,
    cacheTtlMs: 24 * 60 * 60 * 1000,
    now: () => time,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({
          meta: { name: 'Movie', year: '', releaseInfo: '2002-11-14' }
        });
      }
      return jsonResponse({ meta: { name: 'Movie', year: '' } });
    },
    logger: silentLogger()
  });

  assert.equal((await service.getTitleInfo({ type: 'movie', id: 'tt1' })).year, 2002);
  assert.equal(calls, 1);

  time += 10;
  const unknown = await service.getTitleInfo({ type: 'movie', id: 'tt2' });
  assert.equal(unknown.year, null);
  assert.equal(calls, 2);
  // Null-year info is cached briefly (5 min), not the full 24h TTL.
  time += 4 * 60 * 1000;
  await service.getTitleInfo({ type: 'movie', id: 'tt2' });
  assert.equal(calls, 2);
  time += 2 * 60 * 1000;
  await service.getTitleInfo({ type: 'movie', id: 'tt2' });
  assert.equal(calls, 3);
});

test('createMetadataService bounds concurrent Cinemeta requests', async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const service = createMetadataService({
    baseUrl: 'https://meta.example',
    timeoutMs: 1000,
    fetchImpl: async () => {
      calls += 1;
      await gate;
      return jsonResponse({ meta: { name: 'Movie', year: '2002' } });
    },
    logger: silentLogger()
  });

  const requests = [];
  for (let i = 0; i < 17; i += 1) {
    requests.push(service.getTitleInfo({ type: 'movie', id: `tt${i + 1}` }));
  }
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 16);
  assert.equal(await requests[16], null);
  release();
  const results = await Promise.all(requests.slice(0, 16));
  assert.ok(results.every((info) => info && info.year === 2002));
});

test('parseRuntimeMinutes parses Cinemeta runtime strings and numbers', () => {
  assert.equal(parseRuntimeMinutes('153 min'), 153);
  assert.equal(parseRuntimeMinutes('2 h 22 min'), 142);
  assert.equal(parseRuntimeMinutes('2h22m'), 142);
  assert.equal(parseRuntimeMinutes('1h30min'), 90);
  assert.equal(parseRuntimeMinutes('2 hours 22 mins'), 142);
  assert.equal(parseRuntimeMinutes('1h'), 60);
  assert.equal(parseRuntimeMinutes('45'), 45);
  assert.equal(parseRuntimeMinutes(120), 120);
  assert.equal(parseRuntimeMinutes(7200), 120);
  assert.equal(parseRuntimeMinutes('1 season'), null);
  assert.equal(parseRuntimeMinutes('unknown'), null);
  assert.equal(parseRuntimeMinutes(''), null);
  assert.equal(parseRuntimeMinutes(0), null);
  assert.equal(parseRuntimeMinutes(null), null);
});

test('createMetadataService stores Cinemeta runtime minutes', async () => {
  const service = createMetadataService({
    baseUrl: 'https://meta.example',
    timeoutMs: 1000,
    fetchImpl: async () =>
      jsonResponse({
        meta: {
          name: 'Film',
          year: '2009',
          country: 'United States',
          runtime: '153 min'
        }
      }),
    logger: silentLogger()
  });
  const info = await service.getTitleInfo({ type: 'movie', id: 'tt1' });
  assert.equal(info.runtimeMinutes, 153);
});
