'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createStreamWarmup } = require('../src/services/streamWarmup');
const { streamResponse } = require('./helpers');

test('stream warmup requests the first bytes with a Range header and stops at the limit', async () => {
  let request;
  let cancelled = false;
  const warmup = createStreamWarmup({
    baseUrl: 'http://127.0.0.1:8090/',
    fetchImpl: async (url, init) => {
      request = { url, init };
      return streamResponse([Buffer.alloc(1024), Buffer.alloc(1024), Buffer.alloc(1024)], {
        status: 206,
        headers: { 'content-length': '3072' },
        onCancel: () => {
          cancelled = true;
        }
      });
    }
  });

  const ok = await warmup.warm({
    infoHash: 'a'.repeat(40),
    filename: 'Movie Name.mkv',
    index: 2,
    bytes: 1500
  });

  assert.equal(ok, true);
  assert.ok(request.url.startsWith('http://127.0.0.1:8090/stream/Movie%20Name.mkv?'));
  assert.ok(request.url.includes(`link=${'a'.repeat(40)}`));
  assert.ok(request.url.includes('index=2'));
  assert.ok(request.url.endsWith('&play'));
  assert.equal(request.init.method, 'GET');
  assert.equal(request.init.headers.Range, 'bytes=0-1499');
  assert.equal(request.init.headers['Accept-Encoding'], 'identity');
  assert.equal(cancelled, true);
});

test('stream warmup handles direct bodies and non-ok responses', async () => {
  let called = 0;
  const noBody = createStreamWarmup({
    baseUrl: 'http://127.0.0.1:8090',
    fetchImpl: async () => {
      called += 1;
      return {
        ok: true,
        body: null,
        async arrayBuffer() {
          return new ArrayBuffer(10);
        }
      };
    }
  });
  assert.equal(
    await noBody.warm({
      infoHash: 'a'.repeat(40),
      filename: 'Movie.mkv',
      index: 1,
      bytes: 100
    }),
    true
  );
  assert.equal(called, 1);

  const failed = createStreamWarmup({
    baseUrl: 'http://127.0.0.1:8090',
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      body: { cancel: async () => {} }
    })
  });
  assert.equal(
    await failed.warm({
      infoHash: 'a'.repeat(40),
      filename: 'Movie.mkv',
      index: 1,
      bytes: 100
    }),
    false
  );
});

test('stream warmup ignores invalid arguments and aborts on timeout', async () => {
  let calls = 0;
  const warmup = createStreamWarmup({
    baseUrl: 'http://127.0.0.1:8090',
    timeoutMs: 20,
    fetchImpl: async (url, init) => {
      calls += 1;
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () =>
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        );
      });
    }
  });

  assert.equal(
    await warmup.warm({ infoHash: 'a'.repeat(40), filename: 'x', index: 0, bytes: 10 }),
    false
  );
  assert.equal(
    await warmup.warm({ infoHash: 'a'.repeat(40), filename: 'x', index: 1, bytes: 0 }),
    false
  );
  assert.equal(calls, 0);

  assert.equal(
    await warmup.warm({ infoHash: 'a'.repeat(40), filename: 'x', index: 1, bytes: 10 }),
    false
  );
  assert.equal(calls, 1);
});
