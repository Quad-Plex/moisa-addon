'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { createStreamWarmup } = require('../src/services/streamWarmup');
const { createKeepAliveFetch } = require('../src/utils/keepaliveFetch');
const { streamResponse } = require('./helpers');

const HASH = 'a'.repeat(40);

test('stream warmup reads an exact 206 range to completion without cancelling the socket', async () => {
  let request;
  let cancelled = false;
  const warmup = createStreamWarmup({
    baseUrl: 'http://127.0.0.1:8090/',
    fetchImpl: async (url, init) => {
      request = { url, init };
      return streamResponse([Buffer.alloc(1024), Buffer.alloc(1024)], {
        status: 206,
        headers: {
          'content-length': '2048',
          'content-range': 'bytes 0-2047/10000'
        },
        onCancel: () => {
          cancelled = true;
        }
      });
    }
  });

  const ok = await warmup.warm({
    infoHash: HASH,
    filename: 'Movie Name.mkv',
    index: 2,
    bytes: 2048
  });

  assert.equal(ok, true);
  assert.ok(request.url.startsWith('http://127.0.0.1:8090/stream/Movie%20Name.mkv?'));
  assert.ok(request.url.includes(`link=${HASH}`));
  assert.ok(request.url.includes('index=2'));
  assert.ok(request.url.endsWith('&play&warmup'));
  assert.equal(request.init.method, 'GET');
  assert.equal(request.init.headers.Range, 'bytes=0-2047');
  assert.equal(request.init.headers['Accept-Encoding'], 'identity');
  assert.equal(cancelled, false);
});

test('stream warmup cancels a 200 full-file response once the byte limit is reached', async () => {
  let cancelled = false;
  let reads = 0;
  const warmup = createStreamWarmup({
    baseUrl: 'http://127.0.0.1:8090',
    fetchImpl: async () => {
      const response = streamResponse(
        [Buffer.alloc(1024), Buffer.alloc(1024), Buffer.alloc(1024)],
        {
          status: 200,
          headers: { 'content-length': '3072' },
          onCancel: () => {
            cancelled = true;
          }
        }
      );
      const originalGetReader = response.body.getReader;
      response.body.getReader = () => {
        const reader = originalGetReader();
        const originalRead = reader.read;
        reader.read = async () => {
          reads += 1;
          return originalRead();
        };
        return reader;
      };
      return response;
    }
  });

  assert.equal(
    await warmup.warm({
      infoHash: HASH,
      filename: 'Movie.mkv',
      index: 1,
      bytes: 1024
    }),
    true
  );
  assert.equal(cancelled, true);
  assert.equal(reads, 1);
});

test('stream warmup drains a short 206 Content-Range without cancellation', async () => {
  let cancelled = false;
  const warmup = createStreamWarmup({
    baseUrl: 'http://127.0.0.1:8090',
    fetchImpl: async () =>
      streamResponse([Buffer.alloc(500)], {
        status: 206,
        headers: {
          'content-length': '500',
          'content-range': 'bytes 0-499/500'
        },
        onCancel: () => {
          cancelled = true;
        }
      })
  });

  assert.equal(
    await warmup.warm({
      infoHash: HASH,
      filename: 'Tiny.mkv',
      index: 1,
      bytes: 1024
    }),
    true
  );
  assert.equal(cancelled, false);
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
    await noBody.warm({ infoHash: HASH, filename: 'Movie.mkv', index: 1, bytes: 100 }),
    true
  );
  assert.equal(called, 1);

  const emptyBody = createStreamWarmup({
    baseUrl: 'http://127.0.0.1:8090',
    fetchImpl: async () => ({
      ok: true,
      body: null,
      async arrayBuffer() {
        return new ArrayBuffer(0);
      }
    })
  });
  assert.equal(
    await emptyBody.warm({ infoHash: HASH, filename: 'Movie.mkv', index: 1, bytes: 100 }),
    false
  );

  const failed = createStreamWarmup({
    baseUrl: 'http://127.0.0.1:8090',
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      body: { cancel: async () => {} }
    })
  });
  assert.equal(
    await failed.warm({ infoHash: HASH, filename: 'Movie.mkv', index: 1, bytes: 100 }),
    false
  );
});

test('stream warmup validates inputs and clamps the configured max bytes', async () => {
  let range;
  const warmup = createStreamWarmup({
    baseUrl: 'http://127.0.0.1:8090',
    maxBytes: 1024,
    fetchImpl: async (url, init) => {
      range = init.headers.Range;
      return streamResponse([Buffer.alloc(1024)], {
        status: 206,
        headers: { 'content-length': '1024', 'content-range': 'bytes 0-1023/10000' }
      });
    }
  });

  assert.equal(
    await warmup.warm({ infoHash: 'not-a-hash', filename: 'x', index: 1, bytes: 10 }),
    false
  );
  assert.equal(
    await warmup.warm({ infoHash: HASH, filename: 'bad\u0000name', index: 1, bytes: 10 }),
    false
  );
  assert.equal(
    await warmup.warm({ infoHash: HASH, filename: 123, index: 1, bytes: 10 }),
    false
  );
  assert.equal(
    await warmup.warm({ infoHash: HASH, filename: 'x', index: 0, bytes: 10 }),
    false
  );
  assert.equal(
    await warmup.warm({ infoHash: HASH, filename: 'x', index: 1, bytes: 10.5 }),
    false
  );
  assert.equal(range, undefined);

  assert.equal(
    await warmup.warm({ infoHash: HASH, filename: 'x', index: 1, bytes: 4096 }),
    true
  );
  assert.equal(range, 'bytes=0-1023');
});

test('stream warmup aborts before headers and during a slow body', async () => {
  let calls = 0;
  const beforeHeaders = createStreamWarmup({
    baseUrl: 'http://127.0.0.1:8090',
    timeoutMs: 20,
    fetchImpl: async () => {
      calls += 1;
      return new Promise((resolve, reject) => {
        setTimeout(() => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), 50);
      });
    }
  });
  assert.equal(
    await beforeHeaders.warm({ infoHash: HASH, filename: 'x', index: 1, bytes: 10 }),
    false
  );
  assert.equal(calls, 1);

  const midBody = createStreamWarmup({
    baseUrl: 'http://127.0.0.1:8090',
    timeoutMs: 20,
    fetchImpl: async (url, init) => {
      const response = streamResponse([Buffer.alloc(100)], {
        status: 206,
        headers: { 'content-length': '1000', 'content-range': 'bytes 0-999/10000' }
      });
      const originalGetReader = response.body.getReader;
      response.body.getReader = () => {
        const reader = originalGetReader();
        let reads = 0;
        const originalRead = reader.read;
        reader.read = () =>
          new Promise((resolve, reject) => {
            reads += 1;
            if (reads === 1) {
              resolve({ done: false, value: Buffer.alloc(100) });
              return;
            }
            init.signal.addEventListener('abort', () => {
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            });
            if (init.signal.aborted) {
              reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
            }
          });
        return reader;
      };
      return response;
    }
  });
  assert.equal(
    await midBody.warm({ infoHash: HASH, filename: 'x', index: 1, bytes: 1000 }),
    false
  );
});

test('stream warmup reuses a keep-alive socket for exact range responses', async () => {
  let connections = 0;
  const server = http.createServer((req, res) => {
    res.statusCode = 206;
    res.setHeader('Content-Length', '2048');
    res.setHeader('Content-Range', 'bytes 0-2047/10000');
    res.end(Buffer.alloc(2048));
  });
  server.on('connection', () => {
    connections += 1;
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const fetchImpl = createKeepAliveFetch();
  const warmup = createStreamWarmup({
    baseUrl: `http://127.0.0.1:${port}`,
    fetchImpl
  });

  try {
    for (let i = 0; i < 3; i += 1) {
      assert.equal(
        await warmup.warm({ infoHash: HASH, filename: 'Exact.mkv', index: 1, bytes: 2048 }),
        true
      );
    }
    assert.equal(connections, 1);
  } finally {
    fetchImpl.close();
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
});

test('stream warmup reports first bytes once and supports external cancellation', async () => {
  let firstByteCalls = 0;
  const warmup = createStreamWarmup({
    baseUrl: 'http://127.0.0.1:8090',
    fetchImpl: async () =>
      streamResponse([Buffer.alloc(1024), Buffer.alloc(1024)], {
        status: 206,
        headers: {
          'content-length': '2048',
          'content-range': 'bytes 0-2047/10000'
        }
      })
  });
  assert.equal(
    await warmup.warm({
      infoHash: HASH,
      filename: 'Movie.mkv',
      index: 1,
      bytes: 2048,
      onFirstByte: () => {
        firstByteCalls += 1;
      }
    }),
    true
  );
  assert.equal(firstByteCalls, 1);

  const controller = new AbortController();
  let aborted = false;
  const cancellable = createStreamWarmup({
    baseUrl: 'http://127.0.0.1:8090',
    timeoutMs: 1000,
    fetchImpl: async (url, init) =>
      new Promise((resolve, reject) => {
        const fail = () => {
          aborted = true;
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        };
        if (init.signal.aborted) {
          fail();
          return;
        }
        init.signal.addEventListener('abort', fail, { once: true });
      })
  });
  const pending = cancellable.warm({
    infoHash: HASH,
    filename: 'Movie.mkv',
    index: 1,
    bytes: 2048,
    signal: controller.signal
  });
  controller.abort();
  assert.equal(await pending, false);
  assert.equal(aborted, true);
});

test('stream warmup honors a shorter per-call timeout override', async () => {
  let aborted = false;
  const warmup = createStreamWarmup({
    baseUrl: 'http://127.0.0.1:8090',
    timeoutMs: 5000,
    fetchImpl: async (url, init) =>
      new Promise((resolve, reject) => {
        const fail = () => {
          aborted = true;
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        };
        if (init.signal.aborted) {
          fail();
          return;
        }
        init.signal.addEventListener('abort', fail, { once: true });
      })
  });
  const started = Date.now();
  const ok = await warmup.warm({
    infoHash: HASH,
    filename: 'Movie.mkv',
    index: 1,
    bytes: 2048,
    timeoutMs: 30
  });
  assert.equal(ok, false);
  assert.equal(aborted, true);
  assert.ok(Date.now() - started < 1000);
});

test('stream warmup reports actual received bytes and total size through onComplete', async () => {
  let completion;
  const warmup = createStreamWarmup({
    baseUrl: 'http://127.0.0.1:8090',
    fetchImpl: async () =>
      streamResponse([Buffer.alloc(512), Buffer.alloc(512)], {
        status: 206,
        headers: {
          'content-length': '1024',
          'content-range': 'bytes 0-1023/10000'
        }
      })
  });
  const ok = await warmup.warm({
    infoHash: HASH,
    filename: 'Movie.mkv',
    index: 1,
    bytes: 1024,
    onComplete: (info) => {
      completion = info;
    }
  });
  assert.equal(ok, true);
  assert.deepEqual(completion, { received: 1024, totalBytes: 10000 });
});

test('stream warmup honors a longer per-call timeout than the legacy constructor timeout', async () => {
  let abortedAt = null;
  const started = Date.now();
  const warmup = createStreamWarmup({
    baseUrl: 'http://127.0.0.1:8090',
    timeoutMs: 20,
    fetchImpl: async (url, init) =>
      new Promise((resolve, reject) => {
        const fail = () => {
          abortedAt = Date.now() - started;
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        };
        if (init.signal.aborted) {
          fail();
          return;
        }
        init.signal.addEventListener('abort', fail, { once: true });
      })
  });
  const ok = await warmup.warm({
    infoHash: HASH,
    filename: 'Movie.mkv',
    index: 1,
    bytes: 2048,
    timeoutMs: 120
  });
  assert.equal(ok, false);
  assert.ok(abortedAt !== null && abortedAt >= 90, `aborted at ${abortedAt}ms`);
});
