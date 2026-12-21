'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createCachedTitleService
} = require('../src/services/titleSearchSource');
const { silentLogger } = require('./helpers');

test('createCachedTitleService caps concurrent distinct loads', async () => {
  let calls = 0;
  let release;
  const service = createCachedTitleService({
    name: 'Test',
    maxInflight: 1,
    load: () => {
      calls += 1;
      return new Promise((resolve) => {
        release = () =>
          resolve([
            {
              infoHash: 'a'.repeat(40),
              title: 'Result\n👤 1'
            }
          ]);
      });
    },
    logger: silentLogger()
  });
  const first = service.getStreams({ type: 'movie', id: 'tt1' });
  await new Promise((resolve) => setImmediate(resolve));
  const blocked = await service.getStreams({ type: 'movie', id: 'tt2' });
  assert.deepEqual(blocked, []);
  assert.equal(calls, 1);
  release();
  const result = await first;
  assert.equal(result.length, 1);
});

test('createCachedTitleService enforces its byte budget and skips uncacheable results', async () => {
  let loads = 0;
  const big = [
    {
      infoHash: 'a'.repeat(40),
      title: `${'x'.repeat(200)}\n👤 1`
    }
  ];
  const service = createCachedTitleService({
    name: 'Test',
    cacheMaxBytes: 32,
    load: async () => {
      loads += 1;
      return big;
    },
    logger: silentLogger()
  });
  const first = await service.getStreams({ type: 'movie', id: 'tt1' });
  const second = await service.getStreams({ type: 'movie', id: 'tt1' });
  assert.deepEqual(first, big);
  assert.deepEqual(second, big);
  assert.equal(loads, 2);

  let uncacheableLoads = 0;
  const uncacheable = createCachedTitleService({
    name: 'Test',
    load: async () => {
      uncacheableLoads += 1;
      return { streams: [], cacheable: false };
    },
    logger: silentLogger()
  });
  await uncacheable.getStreams({ type: 'series', id: 'tt2:1:1' });
  await uncacheable.getStreams({ type: 'series', id: 'tt2:1:1' });
  assert.equal(uncacheableLoads, 2);
});
