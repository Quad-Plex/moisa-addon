'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const net = require('node:net');
const path = require('node:path');
const pkg = require('../package.json');
const { startServer } = require('../server');

const ROOT = path.resolve(__dirname, '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

test('startServer reports invalid configuration without throwing', () => {
  const originalError = console.error;
  const originalExitCode = process.exitCode;
  let logged = '';
  console.error = (...args) => {
    logged += args.join(' ');
  };
  try {
    process.exitCode = 0;
    assert.equal(startServer({ env: { PORT: 'not-a-port' } }), null);
    assert.equal(process.exitCode, 1);
    assert.match(logged, /configuration error/);
  } finally {
    console.error = originalError;
    process.exitCode = originalExitCode;
  }
});

test('server.js starts, serves the manifest and shuts down cleanly on SIGTERM', async () => {
  const port = await getFreePort();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      LOG_LEVEL: 'silent'
    },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  const exitPromise = once(child, 'exit');
  let exited = false;
  exitPromise.then(() => {
    exited = true;
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  try {
    let manifest;
    let lastErr;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/manifest.json`);
        assert.equal(res.status, 200);
        manifest = await res.json();
        break;
      } catch (err) {
        lastErr = err;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    if (!manifest) {
      throw new Error(`server did not start: ${lastErr?.message}; ${stderr}`);
    }
    assert.equal(manifest.id, 'org.stremio.moisa.addon');
    assert.equal(manifest.version, pkg.version);

    child.kill('SIGTERM');
    const [code, signal] = await exitPromise;
    assert.equal(code, 0, `stderr: ${stderr}`);
    assert.equal(signal, null);
  } finally {
    if (!exited) child.kill('SIGKILL');
  }
});
