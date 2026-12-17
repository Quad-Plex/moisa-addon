'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { streamResponse } = require('./helpers');

test('createApp wires streamWarmup to the internal TorrServer URL', async () => {
  let request;
  const app = createApp({
    env: {
      TORRSERVER_URL: '/ts',
      TORRSERVER_INTERNAL_URL: 'http://127.0.0.1:9999',
      STREAM_PREFETCH_BYTES: '1024',
      LOG_LEVEL: 'silent'
    },
    fetchImpl: async (url, init) => {
      request = { url, init };
      return streamResponse([Buffer.alloc(10)], {
        status: 206,
        headers: { 'content-length': '10', 'content-range': 'bytes 0-9/100' }
      });
    }
  });

  assert.equal(app.config.streamPrefetchBytes, 1024);
  assert.equal(typeof app.streamWarmup.warm, 'function');
  const warmed = await app.streamWarmup.warm({
    infoHash: 'a'.repeat(40),
    filename: 'Movie.mkv',
    index: 1,
    bytes: 10
  });
  assert.equal(warmed, true);
  assert.ok(request.url.startsWith('http://127.0.0.1:9999/stream/Movie.mkv?'));
  assert.equal(request.init.headers.Range, 'bytes=0-9');
});
