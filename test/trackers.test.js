'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildMagnetLink,
  extractMagnetTrackers,
  extractTrackerUrls,
  normalizeTrackerList,
  normalizeTrackerUrl
} = require('../src/utils/trackers');

test('extractTrackerUrls parses Torrentio/Comet tracker entries and ignores dht/duplicates', () => {
  assert.deepEqual(
    extractTrackerUrls([
      'dht:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      'tracker:udp://tracker.opentrackr.org:1337/announce',
      'tracker:http://bt.example/ann?x=1',
      'tracker:udp://tracker.opentrackr.org:1337/announce',
      'tracker:not a url',
      'udp://open.stealth.si:80/announce',
      null,
      42
    ]),
    [
      'udp://tracker.opentrackr.org:1337/announce',
      'http://bt.example/ann?x=1',
      'udp://open.stealth.si:80/announce'
    ]
  );
});

test('normalizeTrackerUrl/list validate protocols and cap the list', () => {
  assert.equal(normalizeTrackerUrl('udp://tracker.example:80/a'), 'udp://tracker.example:80/a');
  assert.equal(normalizeTrackerUrl('ftp://bad.example/a'), null);
  assert.equal(normalizeTrackerUrl('tracker:'), null);
  const many = Array.from({ length: 40 }, (_, index) => `udp://t${index}.example:80/a`);
  assert.equal(normalizeTrackerList(many).length, 30);
});

test('buildMagnetLink adds encoded trackers only for valid hashes', () => {
  const hash = 'd2f01619075ae960729b61c0445c97f62630fcd4';
  const link = buildMagnetLink(hash, [
    'udp://tracker.opentrackr.org:1337/announce',
    'https://tracker.example/ann?x=1&y=2'
  ]);
  assert.ok(link.startsWith(`magnet:?xt=urn:btih:${hash}&tr=`));
  assert.ok(link.includes(encodeURIComponent('udp://tracker.opentrackr.org:1337/announce')));
  assert.ok(link.includes(encodeURIComponent('https://tracker.example/ann?x=1&y=2')));
  assert.equal(buildMagnetLink(hash, []), hash);
  assert.equal(buildMagnetLink('not-a-hash', ['udp://t.example:80/a']), 'not-a-hash');
});

test('extractMagnetTrackers decodes tr parameters and validates them', () => {
  const magnet =
    'magnet:?xt=urn:btih:' + 'A'.repeat(40) +
    '&dn=Movie%20Name&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce' +
    '&tr=https%3A%2F%2Ftracker.example%2Fann%3Fx%3D1%26y%3D2' +
    '&tr=wss%3A%2F%2Fbad.example%2Fannounce' +
    '&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce' +
    '&tr=bad%ZZ';
  assert.deepEqual(extractMagnetTrackers(magnet), [
    'udp://tracker.opentrackr.org:1337/announce',
    'https://tracker.example/ann?x=1&y=2'
  ]);
  assert.deepEqual(extractMagnetTrackers('not-a-magnet'), []);
  assert.deepEqual(extractMagnetTrackers(null), []);
});

test('tracker normalization rejects websocket trackers and oversized URLs', () => {
  assert.equal(normalizeTrackerUrl('ws://tracker.example:8080/announce'), null);
  assert.equal(normalizeTrackerUrl('wss://tracker.example/announce'), null);
  assert.equal(
    normalizeTrackerUrl(`udp://tracker.example:80/${'a'.repeat(600)}`),
    null
  );
});
