'use strict';

const http = require('http');

function jsonResponse(body, { status = 200, headers = {} } = {}) {
  const normalizedHeaders = new Map(
    Object.entries(headers).map(([key, value]) => [
      key.toLowerCase(),
      String(value)
    ])
  );

  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        const key = String(name).toLowerCase();
        return normalizedHeaders.has(key) ? normalizedHeaders.get(key) : null;
      }
    },
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    }
  };
}

function streamResponse(chunks, { status = 200, headers = {}, onCancel } = {}) {
  const normalizedHeaders = new Map(
    Object.entries(headers).map(([key, value]) => [
      key.toLowerCase(),
      String(value)
    ])
  );
  let index = 0;
  let cancelled = false;
  const encoder = new TextEncoder();

  const cancel = async () => {
    if (!cancelled) {
      cancelled = true;
      if (onCancel) onCancel();
    }
  };

  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        const key = String(name).toLowerCase();
        return normalizedHeaders.has(key) ? normalizedHeaders.get(key) : null;
      }
    },
    body: {
      cancel,
      getReader() {
        return {
          async read() {
            if (cancelled || index >= chunks.length) {
              return { done: true, value: undefined };
            }
            const chunk = chunks[index++];
            return {
              done: false,
              value:
                typeof chunk === 'string' ? encoder.encode(chunk) : chunk
            };
          },
          cancel,
          releaseLock() {}
        };
      }
    },
    async text() {
      throw new Error('streamResponse should be read through its body stream');
    }
  };
}

function silentLogger() {
  const entries = [];
  return {
    entries,
    debug(...args) {
      entries.push(['debug', ...args]);
    },
    info(...args) {
      entries.push(['info', ...args]);
    },
    warn(...args) {
      entries.push(['warn', ...args]);
    },
    error(...args) {
      entries.push(['error', ...args]);
    }
  };
}

async function startHttpServer(handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end(`test server error: ${err.message}`);
      } else {
        res.destroy();
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = server.address();
  return {
    server,
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close() {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  };
}

function rawRequest({ port, path, method = 'GET', headers = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8')
          });
        });
      }
    );
    req.on('error', reject);
    req.end();
  });
}

module.exports = {
  jsonResponse,
  rawRequest,
  silentLogger,
  startHttpServer,
  streamResponse
};
