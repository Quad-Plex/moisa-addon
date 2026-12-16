'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const zlib = require('zlib');
const { createKeepAliveFetch } = require('../src/utils/keepaliveFetch');
const { fetchJson } = require('../src/utils/http');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((done) => server.close(done))
      });
    });
  });
}

test('keepAliveFetch reuses pooled connections and decodes gzip/brotli bodies', async () => {
  let connections = 0;
  let requests = 0;
  let received;
  const server = http.createServer((req, res) => {
    requests += 1;
    if (req.url === '/gzip') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip'
      });
      res.end(zlib.gzipSync(JSON.stringify({ ok: 'gzip' })));
    } else if (req.url === '/br') {
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Encoding': 'br'
      });
      res.end(zlib.brotliCompressSync(JSON.stringify({ ok: 'br' })));
    } else if (req.url === '/post') {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        received = {
          method: req.method,
          body,
          headers: req.headers
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body);
      });
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: 'json' }));
    }
  });
  server.on('connection', () => {
    connections += 1;
  });
  const { port, close } = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  const fetchImpl = createKeepAliveFetch();
  try {
    assert.deepEqual(await (await fetchImpl(`${base}/gzip`)).json(), { ok: 'gzip' });
    assert.deepEqual(await (await fetchImpl(`${base}/br`)).json(), { ok: 'br' });
    assert.deepEqual(await (await fetchImpl(`${base}/json`)).json(), { ok: 'json' });
    assert.equal(connections, 1);
    assert.equal(requests, 3);

    const post = await fetchImpl(`${base}/post`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ action: 'get' })
    });
    assert.deepEqual(await post.json(), { action: 'get' });
    assert.equal(received.method, 'POST');
    assert.equal(received.headers['content-type'], 'application/json');
    assert.match(received.headers['content-length'], /^\d+$/);
    assert.equal(received.body, JSON.stringify({ action: 'get' }));
    assert.equal(connections, 1);
  } finally {
    fetchImpl.close();
    await close();
  }
});

test('keepAliveFetch follows redirects, drops body on 302 and surfaces HTTP errors', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/target' });
      res.end();
    } else if (req.url === '/target') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ redirected: true, method: req.method }));
    } else if (req.url === '/missing') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"error":"missing"}');
    } else if (req.url === '/empty') {
      res.writeHead(204);
      res.end();
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    }
  });
  const { port, close } = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  const fetchImpl = createKeepAliveFetch();
  try {
    const redirected = await fetchImpl(`${base}/redirect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"x":1}'
    });
    assert.deepEqual(await redirected.json(), { redirected: true, method: 'GET' });
    const empty = await fetchImpl(`${base}/empty`);
    assert.equal(empty.status, 204);
    assert.equal(await empty.text(), '');
    await assert.rejects(
      () => fetchJson(`${base}/missing`, { fetchImpl, timeoutMs: 1000 }),
      /Upstream HTTP 404/
    );
  } finally {
    fetchImpl.close();
    await close();
  }
});

test('keepAliveFetch aborts timed-out requests and streaming reads', async () => {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === '/trickle') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"slow":');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('{}');
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const { port, close } = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  const fetchImpl = createKeepAliveFetch();
  try {
    await assert.rejects(
      () => fetchJson(`${base}/trickle`, { fetchImpl, timeoutMs: 40 }),
      /Request timed out after 40ms/
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const socket of sockets) socket.destroy();
  } finally {
    fetchImpl.close();
    await close();
  }
});

test('keepAliveFetch streams compressed bodies through fetchJson byte limits', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Encoding': 'gzip'
    });
    res.end(zlib.gzipSync(JSON.stringify({ data: 'x'.repeat(2000) })));
  });
  const { port, close } = await listen(server);
  const fetchImpl = createKeepAliveFetch();
  try {
    await assert.rejects(
      () =>
        fetchJson(`http://127.0.0.1:${port}/big`, {
          fetchImpl,
          timeoutMs: 1000,
          maxBytes: 100
        }),
      /exceeds 100 bytes/
    );
  } finally {
    fetchImpl.close();
    await close();
  }
});
