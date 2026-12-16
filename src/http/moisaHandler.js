const addonInterface = require('../addon');
const { log, logError } = require('../utils/logger');
const fs = require('fs');
const path = require('path');

const ASSETS_DIR = path.resolve(__dirname, '..', '..', 'assets');

function requestProto(req) {
  const forwarded = req.headers['x-forwarded-proto'];
  if (typeof forwarded === 'string') {
    const first = forwarded.split(',')[0].trim().toLowerCase();
    if (first === 'https') return 'https';
  }
  return req.connection && req.connection.encrypted ? 'https' : 'http';
}

function validType(value) {
  return value === 'movie' || value === 'series';
}

function validId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9:_-]{1,80}$/.test(value);
}

function validInfoHash(value) {
  return typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
}

/**
 * Main HTTP handler used both for local `server.js` and Vercel `api/moisa.js`.
 *
 * Routes:
 *   - GET /favicon.ico                     – 32x32 browser tab icon.
 *   - GET /assets/*                       – static assets (PNG/SVG/WebP icons, logos, etc.).
 *   - GET /manifest.json                  – Stremio addon manifest (includes `logo` field).
 *   - GET /stream/:type/:id.json          – Stremio stream resource.
 *   - GET /play?infoHash=...              – proxy that resolves to a direct TorrServer URL.
 *   - GET /config or /configure           – lightweight HTML config UI.
 */
module.exports = async (req, res) => {
  // Derive a full URL object from the incoming request.
  const baseProto = requestProto(req);
  const baseHost = req.headers.host || 'localhost';
  const fullUrl = new URL(req.url, `${baseProto}://${baseHost}`);
  const baseUrl = `${baseProto}://${baseHost}`;

  // Normalized path relative to the API root, e.g. "/manifest.json".
  const pathname = fullUrl.pathname.replace(/^\/api\/moisa/, '') || '/';
  const query = Object.fromEntries(fullUrl.searchParams.entries());

  // CORS – needed for Stremio Web.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Origin, X-Requested-With, Content-Type, Accept'
  );
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return;
  }

  // ---------------------------------------------------------------------------
  // Favicon: /favicon.ico -> 32x32 PNG icon used in the browser tab.
  // ---------------------------------------------------------------------------

  if (pathname === '/favicon.ico') {
    const faviconPath = path.join(
      __dirname,
      '..',
      '..',
      'assets',
      'moisa-addon-icon-32.png'
    );

    fs.stat(faviconPath, (err, stat) => {
      if (err || !stat.isFile()) {
        res.statusCode = 404;
        res.end('Not found');
        return;
      }

      res.setHeader('Content-Type', 'image/png');

      const stream = fs.createReadStream(faviconPath);
      stream.on('error', () => {
        res.statusCode = 500;
        res.end('Error reading favicon');
      });
      stream.pipe(res);
    });

    return;
  }

  // ---------------------------------------------------------------------------
  // Static assets: /assets/* – icons and other static files for the addon.
  // ---------------------------------------------------------------------------

  if (pathname.startsWith('/assets/')) {
    const assetRelPath = pathname.replace(/^\/assets\//, '');
    const assetPath = path.resolve(ASSETS_DIR, assetRelPath);
    if (!assetPath.startsWith(`${ASSETS_DIR}${path.sep}`)) {
      res.statusCode = 400;
      res.end('Bad request');
      return;
    }

    fs.stat(assetPath, (err, stat) => {
      if (err || !stat.isFile()) {
        res.statusCode = 404;
        res.end('Not found');
        return;
      }

      const ext = path.extname(assetPath).toLowerCase();
      const mimeTypes = {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.svg': 'image/svg+xml',
        '.webp': 'image/webp'
      };

      res.setHeader(
        'Content-Type',
        mimeTypes[ext] || 'application/octet-stream'
      );

      const stream = fs.createReadStream(assetPath);
      stream.on('error', () => {
        res.statusCode = 500;
        res.end('Error reading asset');
      });
      stream.pipe(res);
    });

    return;
  }

  // ---------------------------------------------------------------------------
  // Configuration page – HTML UI used in the browser to generate the addon URL.
  // HTML is kept in a separate file (`configure.html`) to avoid inline markup.
  // ---------------------------------------------------------------------------

  if (pathname === '/config' || pathname === '/configure') {
    const htmlPath = path.join(__dirname, 'configure.html');
    fs.readFile(htmlPath, 'utf8', (err, content) => {
      if (err) {
        logError('Failed to read configure.html', {
          message: err.message || String(err),
          stack: err.stack
        });
        res.statusCode = 500;
        res.end('Internal server error');
        return;
      }

      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.statusCode = 200;
      res.end(content);
    });
    return;
  }

  // ---------------------------------------------------------------------------
  // Manifest
  // ---------------------------------------------------------------------------

  if (pathname === '/' || pathname === '/manifest.json') {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.statusCode = 200;
    const manifest = {
      ...addonInterface.manifest,
      // Use a single static 256x256 PNG icon for the addon logo.
      logo: `${baseUrl}/assets/moisa-addon-icon-256.png`
    };
    res.end(JSON.stringify(manifest));
    return;
  }

  // ---------------------------------------------------------------------------
  // Stream: /stream/:type/:id.json
  // ---------------------------------------------------------------------------

  if (pathname.startsWith('/stream/')) {
    const parts = pathname.split('/').filter(Boolean);
    if (parts.length < 3) {
      res.statusCode = 404;
      res.end(JSON.stringify({ err: 'not found' }));
      return;
    }

    const type = parts[1];
    if (!validType(type)) {
      res.statusCode = 400;
      res.end(JSON.stringify({ err: 'invalid type' }));
      return;
    }
    const rawId = parts[2].replace(/\.json$/, '');
    let id;
    try {
      id = decodeURIComponent(rawId);
    } catch {
      res.statusCode = 400;
      res.end(JSON.stringify({ err: 'invalid id' }));
      return;
    }
    if (!validId(id)) {
      res.statusCode = 400;
      res.end(JSON.stringify({ err: 'invalid id' }));
      return;
    }

    const proto = requestProto(req);
    const host = req.headers.host;
    const baseUrl = `${proto}://${host}`;
    // Never forward request query parameters into the stream handler: the
    // TorrServer base comes from the service environment, not the caller.
    const extra = { _base: baseUrl };

    log('HTTP /stream', { type, id });

    try {
      const response = await addonInterface.get('stream', type, id, extra);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.statusCode = 200;
      res.end(JSON.stringify(response));
    } catch (err) {
      logError('Moisa HTTP stream handler error', {
        message: err.message || String(err),
        stack: err.stack
      });
      res.statusCode = 500;
      res.end(JSON.stringify({ err: 'handler error' }));
    }
    return;
  }

  // ---------------------------------------------------------------------------
  // Play proxy: /play?infoHash=...
  // ---------------------------------------------------------------------------

  if (pathname === '/play') {
    const infoHash =
      typeof query.infoHash === 'string' ? query.infoHash.trim().toLowerCase() : '';
    const type = query.type;
    const id = query.id;
    const filename =
      typeof query.filename === 'string' ? query.filename.slice(0, 255) : '';

    if (!validInfoHash(infoHash) || !validType(type) || !validId(id)) {
      res.statusCode = 400;
      res.end(JSON.stringify({ err: 'invalid parameters' }));
      return;
    }

    let fileIndex;
    if (query.fileIndex !== undefined) {
      fileIndex = Number(query.fileIndex);
      if (!Number.isInteger(fileIndex) || fileIndex < 0) {
        res.statusCode = 400;
        res.end(JSON.stringify({ err: 'invalid fileIndex' }));
        return;
      }
    }

    const parseOptionalInt = (value) => {
      if (value === undefined) return undefined;
      const parsed = Number(value);
      return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
    };
    const season = parseOptionalInt(query.season);
    const episode = parseOptionalInt(query.episode);

    // Trusted service configuration only. Never accept a caller-supplied
    // TorrServer URL or credentials: that would make /play an SSRF/open
    // redirect through the VPN namespace.
    const torrServerBase =
      process.env.TORRSERVER_URL || 'http://127.0.0.1:8090';

    log('HTTP /play request', {
      type,
      id,
      season,
      episode,
      fileIndex
    });

    try {
      const directUrl = await addonInterface.resolvePlayUrl({
        torrServerBase,
        type,
        id,
        infoHash,
        season,
        episode,
        filename,
        fileIndex
      });

      if (!directUrl) {
        res.statusCode = 404;
        res.end(JSON.stringify({ err: 'unable to resolve stream' }));
        return;
      }

      log('HTTP /play redirect', {
        type,
        id,
        season,
        episode,
        fileIndex
      });

      res.statusCode = 302;
      res.setHeader('Location', directUrl);
      res.end();
    } catch (err) {
      logError('Moisa HTTP play proxy error', {
        message: err.message || String(err),
        stack: err.stack
      });
      if (res.headersSent || res.destroyed) {
        res.destroy();
        return;
      }
      res.statusCode = 500;
      res.end(JSON.stringify({ err: 'play handler error' }));
    }
    return;
  }

  // ---------------------------------------------------------------------------
  // Fallback 404
  // ---------------------------------------------------------------------------

  res.statusCode = 404;
  res.end(JSON.stringify({ err: 'not found' }));
};


