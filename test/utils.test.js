'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchJson, fetchText, HttpError } = require('../src/utils/http');
const {
  validFilename,
  validId,
  validInfoHash,
  validType
} = require('../src/utils/validation');
const { createLogger } = require('../src/utils/logger');
const {
  canonicalAudioLanguageTag,
  formatAudioLanguageTag,
  normalizeAudioLanguageTag
} = require('../src/utils/languages');
const { jsonResponse, streamResponse } = require('./helpers');

test('fetchJson sends GET requests with accept headers and parses JSON', async () => {
  const requests = [];
  const data = await fetchJson('https://example.com/data.json', {
    timeoutMs: 1000,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return jsonResponse({ ok: true });
    }
  });

  assert.deepEqual(data, { ok: true });
  assert.equal(requests[0].url, 'https://example.com/data.json');
  assert.equal(requests[0].init.method, 'GET');
  assert.equal(requests[0].init.headers.Accept, 'application/json');
  assert.ok(requests[0].init.signal);
});

test('fetchJson sends POST bodies as JSON', async () => {
  let captured;
  await fetchJson('http://127.0.0.1:8090/torrents', {
    method: 'POST',
    body: { action: 'get', hash: 'a'.repeat(40) },
    timeoutMs: 1000,
    fetchImpl: async (_url, init) => {
      captured = init;
      return jsonResponse({ file_stats: [] });
    }
  });

  assert.equal(captured.method, 'POST');
  assert.equal(captured.headers['Content-Type'], 'application/json');
  assert.equal(
    captured.body,
    JSON.stringify({ action: 'get', hash: 'a'.repeat(40) })
  );
});

test('fetchJson reads chunked bodies incrementally', async () => {
  const data = await fetchJson('https://example.com/stream', {
    timeoutMs: 1000,
    fetchImpl: async () => streamResponse(['{"ok":', 'true}'])
  });
  assert.deepEqual(data, { ok: true });
});

test('fetchJson surfaces HTTP errors with status and cancels the body', async () => {
  let cancelled = 0;
  await assert.rejects(
    () =>
      fetchJson('https://example.com/fail', {
        timeoutMs: 1000,
        fetchImpl: async () =>
          streamResponse(['nope'], {
            status: 502,
            onCancel: () => {
              cancelled += 1;
            }
          })
      }),
    (err) => {
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, 502);
      assert.match(err.message, /Upstream HTTP 502/);
      return true;
    }
  );
  assert.equal(cancelled, 1);
});

test('fetchJson rejects invalid JSON unless tolerant parsing is enabled', async () => {
  await assert.rejects(
    () =>
      fetchJson('https://example.com/bad', {
        timeoutMs: 1000,
        fetchImpl: async () => jsonResponse('not json')
      }),
    /invalid JSON/
  );

  for (const body of ['', '   ', 'not json', '{"partial":']) {
    const result = await fetchJson('https://example.com/tolerant', {
      timeoutMs: 1000,
      tolerateInvalidJson: true,
      fetchImpl: async () => jsonResponse(body, { status: 204 })
    });
    assert.equal(result, null);
  }
});

test('fetchJson rejects oversized responses before buffering everything and cancels the stream', async () => {
  let cancelled = 0;
  await assert.rejects(
    () =>
      fetchJson('https://example.com/big', {
        timeoutMs: 1000,
        maxBytes: 10,
        fetchImpl: async () =>
          streamResponse(['{"big":"' + 'x'.repeat(200)], {
            onCancel: () => {
              cancelled += 1;
            }
          })
      }),
    /exceeds 10 bytes/
  );
  assert.equal(cancelled, 1);

  let lengthCancelled = 0;
  await assert.rejects(
    () =>
      fetchJson('https://example.com/big-length', {
        timeoutMs: 1000,
        maxBytes: 10,
        fetchImpl: async () =>
          streamResponse(['tiny'], {
            headers: { 'content-length': '200' },
            onCancel: () => {
              lengthCancelled += 1;
            }
          })
      }),
    /exceeds 10 bytes/
  );
  assert.equal(lengthCancelled, 1);

  await assert.rejects(
    () =>
      fetchJson('https://example.com/big-text', {
        timeoutMs: 1000,
        maxBytes: 10,
        fetchImpl: async () => jsonResponse({ big: 'x'.repeat(100) })
      }),
    /exceeds 10 bytes/
  );
});

test('fetchJson aborts requests after the timeout, including during body reads', async () => {
  const started = Date.now();
  await assert.rejects(
    () =>
      fetchJson('https://example.com/slow', {
        timeoutMs: 20,
        fetchImpl: (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          })
      }),
    /timed out after 20ms/
  );
  assert.ok(Date.now() - started < 1000);

  await assert.rejects(
    () =>
      fetchJson('https://example.com/slow-body', {
        timeoutMs: 20,
        fetchImpl: async (_url, init) => ({
          ok: true,
          status: 200,
          headers: { get: () => null },
          body: {
            getReader() {
              return {
                read() {
                  return new Promise((_resolve, reject) => {
                    init.signal.addEventListener('abort', () => {
                      const err = new Error('aborted');
                      err.name = 'AbortError';
                      reject(err);
                    });
                  });
                },
                releaseLock() {},
                cancel() {
                  return Promise.resolve();
                }
              };
            }
          }
        })
      }),
    /timed out after 20ms/
  );
});

test('fetchText reads HTML with the requested accept header and timeout', async () => {
  let request;
  const text = await fetchText('https://example.com/search?q=test', {
    timeoutMs: 1000,
    headers: { Cookie: 'tgok=1', 'User-Agent': 'Browser' },
    fetchImpl: async (url, init) => {
      request = { url, init };
      return jsonResponse('<html>ok</html>');
    }
  });
  assert.equal(text, '<html>ok</html>');
  assert.equal(request.init.headers.Accept, 'text/html');
  assert.equal(request.init.headers.Cookie, 'tgok=1');
  assert.equal(request.init.headers['User-Agent'], 'Browser');

  await assert.rejects(
    () =>
      fetchText('https://example.com/slow', {
        timeoutMs: 20,
        fetchImpl: (_url, init) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              const err = new Error('aborted');
              err.name = 'AbortError';
              reject(err);
            });
          })
      }),
    /timed out after 20ms/
  );
});

test('fetchJson wraps network failures', async () => {
  await assert.rejects(
    () =>
      fetchJson('https://example.com/network', {
        timeoutMs: 1000,
        fetchImpl: async () => {
          throw new TypeError('fetch failed');
        }
      }),
    /Request failed: fetch failed/
  );
});

test('validation helpers enforce expected formats', () => {
  assert.equal(validType('movie'), true);
  assert.equal(validType('series'), true);
  assert.equal(validType('channel'), false);
  assert.equal(validId('tt1234567:1:2'), true);
  assert.equal(validId('tt123'), true);
  assert.equal(validId('tt123 bad'), false);
  assert.equal(validId('xx123'), false);
  assert.equal(validId('tt1234567890123'), false);
  assert.equal(validId('tt' + '1'.repeat(81)), false);
  assert.equal(validInfoHash('a'.repeat(40)), true);
  assert.equal(validInfoHash('A'.repeat(40)), false);
  assert.equal(validInfoHash('a'.repeat(39)), false);
  assert.equal(validFilename('Movie.mkv'), true);
  assert.equal(validFilename(''), true);
  assert.equal(validFilename('bad\nname.mkv'), false);
  assert.equal(validFilename('x'.repeat(256)), false);
});

test('createLogger honors silent and threshold levels', () => {
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;
  const calls = [];
  console.log = (...args) => calls.push(['log', args]);
  console.warn = (...args) => calls.push(['warn', args]);
  console.error = (...args) => calls.push(['error', args]);

  try {
    const silent = createLogger({ level: 'silent' });
    silent.error('hidden');
    assert.equal(calls.length, 0);

    const warnLogger = createLogger({ level: 'warn' });
    warnLogger.info('hidden');
    warnLogger.warn('shown', { x: 1 });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'warn');
    assert.match(calls[0][1][0], /\[Moisa\]\[WARN\]/);

    const fallbackLogger = createLogger({ level: 'constructor' });
    fallbackLogger.info('fallback');
    assert.equal(calls.length, 2);
    assert.equal(calls[1][0], 'log');
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }
});

test('audio language tags normalize malformed markers and display names', () => {
  assert.equal(normalizeAudioLanguageTag('pt-BR'), 'pt');
  assert.equal(normalizeAudioLanguageTag(' English '), 'english');
  assert.equal(normalizeAudioLanguageTag('n/a'), '');
  assert.equal(normalizeAudioLanguageTag('N/A'), '');
  assert.equal(normalizeAudioLanguageTag('not available'), '');
  assert.equal(normalizeAudioLanguageTag('und'), '');
  assert.equal(normalizeAudioLanguageTag('none'), '');
  assert.equal(normalizeAudioLanguageTag('???'), '');
  assert.equal(normalizeAudioLanguageTag('1'), '');
  assert.equal(normalizeAudioLanguageTag('audio'), '');
  assert.equal(normalizeAudioLanguageTag('por'), 'por');
  assert.equal(canonicalAudioLanguageTag('English'), 'eng');
  assert.equal(canonicalAudioLanguageTag('deu'), 'ger');
  assert.equal(canonicalAudioLanguageTag('fra'), 'other');
  assert.equal(formatAudioLanguageTag('ger'), '🇩🇪 German');
  assert.equal(formatAudioLanguageTag('deu'), '🇩🇪 German');
  assert.equal(formatAudioLanguageTag('English'), '🇬🇧 English');
  assert.equal(formatAudioLanguageTag('Portuguese'), '🌐 Portuguese');
  assert.equal(formatAudioLanguageTag('por'), '🇵🇹 Portuguese');
  assert.equal(formatAudioLanguageTag('xyz'), '🌐 XYZ');
  assert.equal(formatAudioLanguageTag('n/a'), '');
});
