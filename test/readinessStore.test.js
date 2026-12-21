'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createReadinessStore } = require('../src/services/readinessStore');
const { silentLogger } = require('./helpers');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'moisa-readiness-'));
}

test('readiness store persists entries atomically and reloads them', () => {
  const dir = tempDir();
  const filePath = path.join(dir, 'readiness.json');
  let time = 1000;
  const store = createReadinessStore({
    filePath,
    ttlMs: 5000,
    maxEntries: 2,
    now: () => time,
    logger: silentLogger()
  });
  store.set('hash1:Movie.mkv', {
    status: 'ready',
    checkedAt: time,
    startupMs: 1200,
    measuredMbps: 25.5,
    firstByteMs: 300
  });
  store.set('hash2:Movie.mkv', { status: 'slow', checkedAt: time, failureReason: 'slow_rate' });
  assert.equal(fs.existsSync(filePath), true);
  assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.equal(raw.version, 1);
  assert.equal(raw.entries.length, 2);

  time = 2000;
  const reloaded = createReadinessStore({
    filePath,
    ttlMs: 5000,
    maxEntries: 2,
    now: () => time,
    logger: silentLogger()
  });
  const ready = reloaded.get('hash1:Movie.mkv');
  assert.equal(ready.status, 'ready');
  assert.equal(ready.startupMs, 1200);
  assert.equal(ready.measuredMbps, 25.5);
  assert.equal(reloaded.get('hash2:Movie.mkv').failureReason, 'slow_rate');

  // Expired entries disappear and old entries are evicted in LRU order.
  time = 7000;
  assert.equal(reloaded.get('hash1:Movie.mkv'), null);
  assert.equal(reloaded.prune(time), 1);
  reloaded.set('a', { status: 'ready', checkedAt: time });
  reloaded.set('b', { status: 'ready', checkedAt: time });
  reloaded.set('c', { status: 'ready', checkedAt: time });
  assert.deepEqual(reloaded.snapshot().map((entry) => entry.key), ['b', 'c']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readiness store keeps ready entries longer than slow entries', () => {
  const dir = tempDir();
  const filePath = path.join(dir, 'readiness.json');
  let time = 1000;
  const store = createReadinessStore({
    filePath,
    ttlMs: 1000,
    readyTtlMs: 5000,
    now: () => time,
    logger: silentLogger()
  });
  store.set('ready:Movie.mkv', { status: 'ready', checkedAt: time });
  store.set('slow:Movie.mkv', { status: 'slow', checkedAt: time });

  time = 3000;
  assert.equal(store.get('ready:Movie.mkv').status, 'ready');
  assert.equal(store.get('slow:Movie.mkv'), null);

  time = 7000;
  assert.equal(store.get('ready:Movie.mkv'), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readiness store deletes an invalidated entry and persists the change', () => {
  const dir = tempDir();
  const filePath = path.join(dir, 'readiness.json');
  const time = 1000;
  const store = createReadinessStore({
    filePath,
    ttlMs: 5000,
    now: () => time,
    logger: silentLogger()
  });
  store.set('hash:Movie.mkv', { status: 'ready', checkedAt: time });
  assert.equal(store.delete('hash:Movie.mkv'), true);
  assert.equal(store.get('hash:Movie.mkv'), null);
  assert.equal(store.delete('hash:Movie.mkv'), false);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(filePath, 'utf8')).entries,
    []
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readiness store tolerates a missing or corrupt state file', () => {
  const dir = tempDir();
  const filePath = path.join(dir, 'readiness.json');
  const missing = createReadinessStore({ filePath, logger: silentLogger() });
  assert.equal(missing.get('x'), null);
  fs.writeFileSync(filePath, '{not json', 'utf8');
  const corrupt = createReadinessStore({ filePath, logger: silentLogger() });
  assert.equal(corrupt.get('x'), null);
  assert.equal(corrupt.set('x', { status: 'ready', checkedAt: Date.now() }), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readiness store rewrites the state file when load prunes expired entries', () => {
  const dir = tempDir();
  const filePath = path.join(dir, 'readiness.json');
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      version: 1,
      entries: [
        { key: 'expired', status: 'ready', checkedAt: 1000 },
        { key: 'fresh', status: 'ready', checkedAt: 9000 }
      ]
    })
  );
  const store = createReadinessStore({
    filePath,
    ttlMs: 5000,
    now: () => 10000,
    logger: silentLogger()
  });
  assert.ok(store.get('fresh'));
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.deepEqual(raw.entries.map((entry) => entry.key), ['fresh']);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readiness store applies per-status TTL when loading and pruning', () => {
  const dir = tempDir();
  const filePath = path.join(dir, 'readiness.json');
  fs.writeFileSync(
    filePath,
    JSON.stringify({
      version: 1,
      entries: [
        { key: 'ready-old', status: 'ready', checkedAt: 1000 },
        { key: 'slow-old', status: 'slow', checkedAt: 1000 }
      ]
    })
  );
  const store = createReadinessStore({
    filePath,
    ttlMs: 1000,
    readyTtlMs: 5000,
    now: () => 3000,
    logger: silentLogger()
  });
  assert.ok(store.get('ready-old'));
  assert.equal(store.get('slow-old'), null);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(filePath, 'utf8')).entries.map((entry) => entry.key),
    ['ready-old']
  );
  assert.equal(store.prune(6000), 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readiness store omits null metrics and setMany persists a batch', () => {
  const dir = tempDir();
  const filePath = path.join(dir, 'readiness.json');
  const time = 1000;
  const store = createReadinessStore({
    filePath,
    ttlMs: 5000,
    now: () => time,
    logger: silentLogger()
  });
  assert.equal(
    store.setMany([
      [
        'slow:Movie.mkv',
        {
          status: 'slow',
          checkedAt: time,
          startupMs: null,
          firstByteMs: undefined,
          receivedBytes: '',
          measuredMbps: null,
          failureReason: 'metadata_failed'
        }
      ],
      ['ready:Movie.mkv', { status: 'ready', checkedAt: time, startupMs: 12 }]
    ]),
    2
  );
  const snapshot = store.snapshot();
  const slow = snapshot.find((entry) => entry.key === 'slow:Movie.mkv');
  assert.equal(slow.status, 'slow');
  assert.equal(slow.failureReason, 'metadata_failed');
  assert.equal(Object.hasOwn(slow, 'startupMs'), false);
  assert.equal(Object.hasOwn(slow, 'firstByteMs'), false);
  assert.equal(Object.hasOwn(slow, 'receivedBytes'), false);
  assert.equal(Object.hasOwn(slow, 'measuredMbps'), false);
  const ready = snapshot.find((entry) => entry.key === 'ready:Movie.mkv');
  assert.equal(ready.startupMs, 12);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('readiness store canonicalizes malformed shapes, duplicate keys and unknown/null fields', () => {
  const dir = tempDir();
  const filePath = path.join(dir, 'readiness.json');
  let time = 2000;
  fs.writeFileSync(filePath, JSON.stringify({ entries: 'bad' }));
  const malformed = createReadinessStore({ filePath, now: () => time });
  assert.equal(malformed.get('missing'), null);
  assert.deepEqual(JSON.parse(fs.readFileSync(filePath, 'utf8')).entries, []);
  assert.deepEqual(fs.readdirSync(dir), ['readiness.json']);

  fs.writeFileSync(
    filePath,
    JSON.stringify({
      version: 1,
      entries: [
        {
          key: 'dup',
          status: 'ready',
          checkedAt: 1000,
          startupMs: null,
          extra: 'drop-me'
        },
        { key: 'dup', status: 'slow', checkedAt: 1500, startupMs: 42 }
      ]
    })
  );
  const canonical = createReadinessStore({
    filePath,
    ttlMs: 5000,
    now: () => time
  });
  assert.equal(canonical.get('dup').status, 'slow');
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  assert.deepEqual(raw.entries, [
    { key: 'dup', status: 'slow', checkedAt: 1500, startupMs: 42 }
  ]);
  fs.rmSync(dir, { recursive: true, force: true });
});
