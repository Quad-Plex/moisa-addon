'use strict';

const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const {
  validFilename,
  validId,
  validInfoHash,
  validType
} = require('../utils/validation');

const ASSETS_DIR = path.resolve(__dirname, '..', '..', 'assets');
const CONFIGURE_HTML = path.join(__dirname, 'configure.html');
const MAX_FILE_INDEX = 100000;
const MAX_SEASON_EPISODE = 100000;
const MIME_TYPES = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp'
};

function requestProto(req) {
  const forwarded = req.headers && req.headers['x-forwarded-proto'];
  if (typeof forwarded === 'string') {
    const first = forwarded.split(',')[0].trim().toLowerCase();
    if (first === 'https') return 'https';
  }
  const encrypted =
    (req.socket && req.socket.encrypted) ||
    (req.connection && req.connection.encrypted);
  return encrypted ? 'https' : 'http';
}

function setCommonHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Origin, X-Requested-With, Content-Type, Accept'
  );
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function sendJson(res, statusCode, payload, headOnly = false) {
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(headOnly ? undefined : body);
}

function sendBuffer(
  res,
  statusCode,
  contentType,
  body,
  headOnly = false,
  extraHeaders = {}
) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', body.length);
  for (const [name, value] of Object.entries(extraHeaders)) {
    res.setHeader(name, value);
  }
  res.end(headOnly ? undefined : body);
}

function createMoisaHandler({
  addon,
  logger,
  assetsDir = ASSETS_DIR,
  configureHtmlPath = CONFIGURE_HTML
}) {
  const resolvedAssetsDir = path.resolve(assetsDir);
  let configureHtmlPromise;

  function getConfigureHtml() {
    if (!configureHtmlPromise) {
      configureHtmlPromise = fs.promises.readFile(configureHtmlPath).catch((err) => {
        if (err && (err.code === 'ENOENT' || err.code === 'EISDIR')) return null;
        configureHtmlPromise = undefined;
        throw err;
      });
    }
    return configureHtmlPromise;
  }

  async function serveAsset(res, filename, headOnly) {
    const resolved = path.resolve(resolvedAssetsDir, filename);
    if (!resolved.startsWith(`${resolvedAssetsDir}${path.sep}`)) {
      sendJson(res, 400, { err: 'bad asset path' }, headOnly);
      return;
    }

    const mime = MIME_TYPES[path.extname(resolved).toLowerCase()];
    if (!mime) {
      sendJson(res, 404, { err: 'not found' }, headOnly);
      return;
    }

    let stat;
    try {
      stat = await fs.promises.stat(resolved);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EISDIR')) {
        sendJson(res, 404, { err: 'not found' }, headOnly);
        return;
      }
      throw err;
    }
    if (!stat.isFile()) {
      sendJson(res, 404, { err: 'not found' }, headOnly);
      return;
    }

    res.statusCode = 200;
    res.setHeader('Content-Type', mime);
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Cache-Control', 'public, max-age=86400');
    if (headOnly) {
      res.end();
      return;
    }

    try {
      await pipeline(fs.createReadStream(resolved), res);
    } catch (err) {
      if (
        res.destroyed ||
        res.writableEnded ||
        (err && err.code === 'ERR_STREAM_PREMATURE_CLOSE')
      ) {
        return;
      }
      throw err;
    }
  }

  return async function moisaHandler(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    const headOnly = method === 'HEAD';

    try {
      setCommonHeaders(res);

      if (method === 'OPTIONS') {
        res.statusCode = 204;
        res.end();
        return;
      }

      if (method !== 'GET' && !headOnly) {
        res.setHeader('Allow', 'GET, HEAD, OPTIONS');
        sendJson(res, 405, { err: 'method not allowed' }, headOnly);
        return;
      }

      const host =
        req.headers && req.headers.host ? req.headers.host : 'localhost';
      let fullUrl;
      let baseUrl;
      let proto;
      try {
        if (/[\s/\\?#@]/.test(host)) throw new Error('invalid host');
        proto = requestProto(req);
        baseUrl = `${proto}://${host}`;
        fullUrl = new URL(req.url || '/', baseUrl);
      } catch {
        sendJson(res, 400, { err: 'bad request' }, headOnly);
        return;
      }

      let pathname = fullUrl.pathname;
      let prefix = '';
      if (pathname === '/api/moisa' || pathname.startsWith('/api/moisa/')) {
        prefix = '/api/moisa';
        pathname = pathname.slice(prefix.length) || '/';
      }
      const requestBaseUrl = `${baseUrl}${prefix}`;

      // Favicon and static assets.
      if (pathname === '/favicon.ico') {
        await serveAsset(res, 'moisa-addon-icon-32.png', headOnly);
        return;
      }

      if (pathname.startsWith('/assets/')) {
        let assetRelPath;
        try {
          assetRelPath = decodeURIComponent(pathname.slice('/assets/'.length));
        } catch {
          sendJson(res, 400, { err: 'bad asset path' }, headOnly);
          return;
        }
        if (!assetRelPath || assetRelPath.includes('\u0000')) {
          sendJson(res, 404, { err: 'not found' }, headOnly);
          return;
        }
        await serveAsset(res, assetRelPath, headOnly);
        return;
      }

      // Configuration page.
      if (pathname === '/config' || pathname === '/configure') {
        const html = await getConfigureHtml();
        if (!html) {
          sendJson(res, 404, { err: 'not found' }, headOnly);
          return;
        }
        sendBuffer(res, 200, 'text/html; charset=utf-8', html, headOnly, {
          'Cache-Control': 'no-cache'
        });
        return;
      }

      // Manifest.
      if (pathname === '/' || pathname === '/manifest.json') {
        res.setHeader('Cache-Control', 'no-cache');
        sendJson(res, 200, addon.getManifest(requestBaseUrl), headOnly);
        return;
      }

      // Stream resource: /stream/:type/:id.json
      if (pathname.startsWith('/stream/')) {
        const parts = pathname.split('/').filter(Boolean);
        if (parts.length !== 3 || !parts[2].endsWith('.json')) {
          sendJson(res, 404, { err: 'not found' }, headOnly);
          return;
        }

        const type = parts[1];
        if (!validType(type)) {
          sendJson(res, 400, { err: 'invalid type' }, headOnly);
          return;
        }

        let id;
        try {
          id = decodeURIComponent(parts[2].slice(0, -'.json'.length));
        } catch {
          sendJson(res, 400, { err: 'invalid id' }, headOnly);
          return;
        }
        if (!validId(id)) {
          sendJson(res, 400, { err: 'invalid id' }, headOnly);
          return;
        }

        logger?.info?.('HTTP /stream', { type, id });
        const response = await addon.handleStream({
          type,
          id,
          extra: { _base: requestBaseUrl, prefetch: !headOnly }
        });
        sendJson(res, 200, response, headOnly);
        return;
      }

      // Play redirect: /play?infoHash=...
      if (pathname === '/play') {
        const infoHashRaw = fullUrl.searchParams.get('infoHash');
        const infoHash =
          typeof infoHashRaw === 'string' ? infoHashRaw.trim().toLowerCase() : '';
        const type = fullUrl.searchParams.get('type');
        const id = fullUrl.searchParams.get('id');

        if (!validInfoHash(infoHash) || !validType(type) || !validId(id)) {
          sendJson(res, 400, { err: 'invalid parameters' }, headOnly);
          return;
        }

        const rawFilename = fullUrl.searchParams.get('filename');
        const filename = rawFilename === null ? '' : rawFilename;
        if (!validFilename(filename)) {
          sendJson(res, 400, { err: 'invalid filename' }, headOnly);
          return;
        }

        const parseOptionalInt = (name, max) => {
          const raw = fullUrl.searchParams.get(name);
          if (raw === null) return undefined;
          if (!/^\d+$/.test(raw)) throw new Error(`invalid ${name}`);
          const parsed = Number(raw);
          if (!Number.isSafeInteger(parsed) || parsed > max) {
            throw new Error(`invalid ${name}`);
          }
          return parsed;
        };

        let fileIndex;
        let season;
        let episode;
        try {
          fileIndex = parseOptionalInt('fileIndex', MAX_FILE_INDEX);
          season = parseOptionalInt('season', MAX_SEASON_EPISODE);
          episode = parseOptionalInt('episode', MAX_SEASON_EPISODE);
        } catch {
          sendJson(res, 400, { err: 'invalid numeric parameter' }, headOnly);
          return;
        }

        // Never accept request-supplied TorrServer URLs, credentials, or
        // upstream path prefixes: all targets come from the service environment.
        logger?.info?.('HTTP /play request', {
          type,
          id,
          season,
          episode,
          fileIndex
        });

        const directUrl = await addon.resolvePlayUrl({
          type,
          id,
          infoHash,
          season,
          episode,
          filename,
          fileIndex,
          requestBaseUrl
        });

        if (!directUrl) {
          sendJson(res, 404, { err: 'unable to resolve stream' }, headOnly);
          return;
        }

        logger?.info?.('HTTP /play redirect', {
          type,
          id,
          season,
          episode,
          fileIndex
        });
        res.statusCode = 302;
        res.setHeader('Location', directUrl);
        res.setHeader('Cache-Control', 'no-store');
        res.end();
        return;
      }

      sendJson(res, 404, { err: 'not found' }, headOnly);
    } catch (err) {
      if (
        res.destroyed ||
        res.writableEnded ||
        (err && err.code === 'ERR_STREAM_PREMATURE_CLOSE')
      ) {
        return;
      }
      if (err && err.statusCode === 503) {
        if (res.headersSent) {
          if (!res.destroyed) res.destroy();
          return;
        }
        const retryAfter = Number(err.retryAfterSeconds);
        if (Number.isSafeInteger(retryAfter) && retryAfter > 0) {
          res.setHeader('Retry-After', String(retryAfter));
        }
        res.setHeader('Cache-Control', 'no-store');
        logger?.warn?.('HTTP handler retryable error', {
          message: err?.message || String(err),
          code: err?.code
        });
        sendJson(
          res,
          503,
          { err: err.publicMessage || 'service temporarily unavailable' },
          headOnly
        );
        return;
      }
      logger?.error?.('HTTP handler error', {
        message: err?.message || String(err),
        stack: err?.stack
      });
      if (res.headersSent) {
        if (!res.destroyed) res.destroy();
        return;
      }
      sendJson(res, 500, { err: 'internal error' }, headOnly);
    }
  };
}

module.exports = {
  ASSETS_DIR,
  CONFIGURE_HTML,
  createMoisaHandler
};
