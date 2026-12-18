'use strict';

const http = require('http');
const { createApp } = require('./src/app');

function startServer({ env = process.env } = {}) {
  let app;
  try {
    app = createApp({ env });
  } catch (err) {
    console.error(`[Moisa] configuration error: ${err.message}`);
    process.exitCode = 1;
    return null;
  }

  const { config, logger, handler } = app;
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      logger.error('Unhandled request error', {
        message: err?.message || String(err),
        stack: err?.stack
      });
      if (!res.headersSent && !res.writableEnded) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.end(JSON.stringify({ err: 'internal error' }));
      } else if (!res.destroyed) {
        res.destroy();
      }
    });
  });

  // Bound slow/hanging clients. Leave room for the configured upstream and
  // /play metadata budgets rather than cutting off a slow request before its
  // own timeout.
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 30_000;
  const playBudgetMs =
    config.torRServerResolveTimeoutMs + config.torRServerPlayMetadataWaitMs;
  server.timeout = Math.max(
    30_000,
    config.torrentioTimeoutMs + 15_000,
    config.cometTimeoutMs + 15_000,
    config.cinemetaTimeoutMs + 15_000,
    config.streamResultWaitMs + 15_000,
    playBudgetMs + 15_000
  );

  server.on('error', (err) => {
    logger.error('HTTP server error', {
      message: err?.message || String(err),
      code: err?.code
    });
    process.exitCode = 1;
  });

  server.listen(config.port, config.host, () => {
    logger.info(
      `Moisa addon running on http://${config.host}:${config.port}/manifest.json`
    );
  });

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down', { signal });
    const forceTimer = setTimeout(() => {
      logger.warn('Forcing shutdown after timeout');
      if (typeof server.closeAllConnections === 'function') {
        server.closeAllConnections();
      }
      process.exit(0);
    }, 5000);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();

    server.close((err) => {
      if (err) {
        logger.error('HTTP server close error', {
          message: err.message || String(err)
        });
        process.exit(1);
      }
      process.exit(0);
    });
  };

  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));

  return server;
}

if (require.main === module) {
  startServer();
}

module.exports = {
  startServer
};
