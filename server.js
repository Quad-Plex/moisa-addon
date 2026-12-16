const http = require('http');
const handler = require('./src/http/moisaHandler');

const PORT = Number(process.env.PORT) || 8080;
const HOST = process.env.HOST || '0.0.0.0';

const server = http.createServer((req, res) => {
  handler(req, res);
});

// Bound slow/hanging clients (the addon only returns small JSON/redirects).
server.headersTimeout = 15_000;
server.requestTimeout = 30_000;
server.keepAliveTimeout = 30_000;
server.timeout = 30_000;

server.listen(PORT, HOST, () => {
  console.log(
    `Moisa addon running on http://${HOST}:${PORT}/manifest.json`
  );
});
