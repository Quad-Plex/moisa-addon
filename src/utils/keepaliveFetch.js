'use strict';

const http = require('http');
const https = require('https');
const zlib = require('zlib');
const { PassThrough, Readable, pipeline } = require('stream');

const DEFAULT_AGENT_OPTIONS = Object.freeze({
  keepAlive: true,
  keepAliveMsecs: 60_000,
  maxSockets: 32,
  maxFreeSockets: 8
});

function normalizeHeaders(headers) {
  if (!headers) return [];
  if (typeof headers.forEach === 'function' && !Array.isArray(headers)) {
    const result = [];
    headers.forEach((value, key) => result.push([key, String(value)]));
    return result;
  }
  if (Array.isArray(headers)) {
    return headers
      .filter((entry) => Array.isArray(entry) && entry.length >= 2)
      .map(([key, value]) => [String(key), String(value)]);
  }
  return Object.entries(headers)
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => [String(key), String(value)]);
}

function createDecoderStream(encodingHeader) {
  const tokens = String(encodingHeader || '')
    .toLowerCase()
    .split(',')
    .map((token) => token.trim())
    .filter((token) => token && token !== 'identity')
    .reverse();
  if (tokens.length === 0) return null;

  const decoders = [];
  for (const token of tokens) {
    if (token === 'gzip' || token === 'x-gzip') {
      decoders.push(zlib.createGunzip());
    } else if (token === 'deflate') {
      decoders.push(zlib.createUnzip());
    } else if (token === 'br') {
      decoders.push(zlib.createBrotliDecompress());
    } else {
      for (const decoder of decoders) decoder.destroy();
      return null;
    }
  }
  return decoders;
}

function createKeepAliveFetch(options = {}) {
  const agentOptions = { ...DEFAULT_AGENT_OPTIONS, ...(options.agentOptions || {}) };
  const httpAgent = options.httpAgent || new http.Agent(agentOptions);
  const httpsAgent = options.httpsAgent || new https.Agent(agentOptions);
  const maxRedirects = options.maxRedirects ?? 5;

  async function keepAliveFetch(url, init = {}) {
    let currentUrl = String(url);
    let method = String(init.method || 'GET').toUpperCase();
    let body = init.body;
    let headers = normalizeHeaders(init.headers);
    const signal = init.signal;

    for (let redirectCount = 0; ; redirectCount += 1) {
      const parsed = new URL(currentUrl);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new TypeError(`Unsupported protocol: ${parsed.protocol}`);
      }
      const headerMap = new Map(
        headers.map(([key, value]) => [key.toLowerCase(), value])
      );
      if (!headerMap.has('accept-encoding')) {
        headers = [...headers, ['Accept-Encoding', 'gzip, deflate, br']];
        headerMap.set('accept-encoding', 'gzip, deflate, br');
      }
      let writeBody = body;
      if (writeBody !== undefined && writeBody !== null) {
        if (typeof writeBody === 'string') {
          writeBody = Buffer.from(writeBody);
        } else if (writeBody instanceof Uint8Array && !Buffer.isBuffer(writeBody)) {
          writeBody = Buffer.from(writeBody.buffer, writeBody.byteOffset, writeBody.byteLength);
        }
        if (!headerMap.has('content-length')) {
          headers = [...headers, ['Content-Length', String(writeBody.length)]];
          headerMap.set('content-length', String(writeBody.length));
        }
      }

      const result = await new Promise((resolve, reject) => {
        const transport = parsed.protocol === 'https:' ? https : http;
        const req = transport.request(
          parsed,
          {
            method,
            headers: Object.fromEntries(headers),
            agent: parsed.protocol === 'https:' ? httpsAgent : httpAgent,
            signal
          },
          (res) => {
            const status = res.statusCode || 0;
            const location = res.headers.location;
            const canRedirect =
              location &&
              [301, 302, 303, 307, 308].includes(status) &&
              redirectCount < maxRedirects;
            if (canRedirect) {
              res.resume();
              resolve({ redirect: { location, status } });
              return;
            }

            const responseHeaders = new Headers();
            for (const [name, value] of Object.entries(res.headers)) {
              if (value === undefined) continue;
              responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : String(value));
            }

            const decoders = createDecoderStream(res.headers['content-encoding']);
            let stream = res;
            let decoded = false;
            if (decoders && decoders.length > 0) {
              decoded = true;
              const output = new PassThrough();
              pipeline(res, ...decoders, output, (err) => {
                if (err && !output.destroyed) output.destroy(err);
              });
              stream = output;
              responseHeaders.delete('content-encoding');
              responseHeaders.delete('content-length');
            }

            const hasNoBody =
              method === 'HEAD' ||
              status === 204 ||
              status === 205 ||
              status === 304;
            if (hasNoBody) {
              res.resume();
              resolve({
                response: new Response(null, {
                  status,
                  statusText: res.statusMessage || '',
                  headers: responseHeaders
                })
              });
              return;
            }

            resolve({
              response: new Response(Readable.toWeb(stream), {
                status,
                statusText: res.statusMessage || '',
                headers: responseHeaders
              })
            });
          }
        );
        req.on('error', reject);
        if (writeBody !== undefined && writeBody !== null) req.write(writeBody);
        req.end();
      });

      if (result.response) return result.response;

      const status = result.redirect.status;
      if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
        method = 'GET';
        body = undefined;
        headers = headers.filter(([key]) => {
          const lower = key.toLowerCase();
          return lower !== 'content-length' && lower !== 'content-type';
        });
      }
      currentUrl = new URL(result.redirect.location, currentUrl).href;
      if (new URL(currentUrl).origin !== parsed.origin) {
        headers = headers.filter(([key]) => {
          const lower = key.toLowerCase();
          return lower !== 'authorization' && lower !== 'cookie';
        });
      }
    }
  }

  keepAliveFetch.close = () => {
    httpAgent.destroy();
    httpsAgent.destroy();
  };

  return keepAliveFetch;
}

module.exports = {
  createKeepAliveFetch
};
