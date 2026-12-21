'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createCometService,
  normalizeCometName,
  normalizeCometStreams
} = require('../src/services/comet');
const { detectAudioLanguages } = require('../src/services/streamSelector');
const { jsonResponse, silentLogger } = require('./helpers');

const HASH = 'b3b549fe0096f613d668813987702a6a9177e034';

test('normalizeCometName strips the torrent badge and formats the resolution line', () => {
  assert.equal(normalizeCometName('[TORRENT🧲] Comet 2160p'), 'Comet\n2160p');
  assert.equal(normalizeCometName('[TORRENT🧲] Comet 1080p'), 'Comet\n1080p');
  assert.equal(normalizeCometName('Comet'), 'Comet');
  assert.equal(normalizeCometName(''), 'Comet');
  assert.equal(normalizeCometName(null), 'Comet');
  assert.equal(normalizeCometName('Custom source 720p'), 'Custom source 720p');
});

test('normalizeCometStreams keeps only valid torrent entries and maps description to title', () => {
  const streams = normalizeCometStreams([
    {
      name: '[TORRENT🧲] Comet 2160p',
      description:
        '📄 [Alyh] Movie (2002) [2160p AV1+Opus][GER+ENG].mkv\n📹 av1\n💾 3.8 GB 🔎 StremThru\n🌎/🇬🇧/🇩🇪',
      infoHash: HASH.toUpperCase(),
      fileIdx: 0,
      behaviorHints: {
        filename: '[Alyh] Movie (2002) [2160p AV1+Opus][GER+ENG].mkv',
        videoSize: 4035020625,
        bingeGroup: 'comet|torrent|hash',
        notWebReady: true
      },
      sources: ['dht:' + HASH]
    },
    {
      name: '[DEBRID⚡️] Comet 1080p',
      description: '📄 Movie.mkv\n🔗 https://example.invalid',
      url: 'https://example.invalid/stream'
    },
    {
      name: '[TORRENT🧲] Comet 1080p',
      description: '📄 Bad hash.mkv',
      infoHash: 'not-a-hash'
    },
    null,
    'junk'
  ]);

  assert.equal(streams.length, 1);
  const candidate = streams[0];
  assert.equal(candidate.infoHash, HASH);
  assert.equal(candidate.name, 'Comet\n2160p');
  assert.equal(candidate.source, 'comet');
  assert.equal(candidate.fileIdx, 0);
  assert.match(candidate.title, /^📄 \[Alyh] Movie \(2002\)/);
  assert.equal(
    candidate.behaviorHints.filename,
    '[Alyh] Movie (2002) [2160p AV1+Opus][GER+ENG].mkv'
  );
  assert.equal(candidate.behaviorHints.videoSize, 4035020625);
  assert.equal(candidate.behaviorHints.bingeGroup, undefined);
  assert.equal(candidate.behaviorHints.notWebReady, undefined);
});

test('normalizeCometStreams keeps description-less entries with a safe title and omits null hints', () => {
  const streams = normalizeCometStreams([
    {
      name: '[TORRENT🧲] Comet 720p',
      infoHash: HASH,
      behaviorHints: { videoSize: -5, filename: 42 }
    }
  ]);
  assert.equal(streams.length, 1);
  assert.equal(streams[0].title, 'Comet\n720p');
  assert.deepEqual(streams[0].behaviorHints, {});
  assert.equal(Object.hasOwn(streams[0], 'fileIdx'), false);
});

test('normalizeCometStreams returns an empty array for non-array input', () => {
  assert.deepEqual(normalizeCometStreams(null), []);
  assert.deepEqual(normalizeCometStreams({ streams: [] }), []);
});

test('createCometService builds the Comet URL and caches normalized streams', async () => {
  const requests = [];
  let calls = 0;
  const service = createCometService({
    baseUrl: 'https://comet.example/',
    pathPrefix: 'config=abc',
    timeoutMs: 1000,
    cacheTtlMs: 10000,
    now: () => 1000,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      calls += 1;
      return jsonResponse({
        streams: [
          {
            name: '[TORRENT🧲] Comet 1080p',
            description: 'Movie.2002.1080p.GERMAN\n💾 2.7 GB',
            infoHash: HASH,
            behaviorHints: { filename: 'Movie.mkv' }
          }
        ]
      });
    },
    logger: silentLogger()
  });

  const first = await service.getStreams({ type: 'movie', id: 'tt0295297' });
  const second = await service.getStreams({ type: 'movie', id: 'tt0295297' });
  assert.equal(calls, 1);
  assert.equal(first.length, 1);
  assert.equal(first[0].source, 'comet');
  assert.equal(second[0], first[0]);
  assert.equal(
    requests[0].url,
    'https://comet.example/config=abc/stream/movie/tt0295297.json'
  );
  assert.equal(requests[0].init.method, 'GET');
});

test('normalizeCometStreams trims whitespace-only fields to safe fallbacks', () => {
  const streams = normalizeCometStreams([
    {
      name: '   ',
      description: '   ',
      title: '   ',
      infoHash: HASH,
      behaviorHints: { filename: 'Movie.mkv' }
    }
  ]);
  assert.equal(streams.length, 1);
  assert.equal(streams[0].name, 'Comet');
  assert.equal(streams[0].title, 'Comet');
});

test('normalizeCometStreams strips Comet emoji language lines that mislabel foreign titles', () => {
  const streams = normalizeCometStreams([
    {
      name: '[TORRENT🧲] Comet 2160p',
      description:
        '📄 Um.Sonho.de.Liberdade.1994.2160p.Bluray.DD5.1.H265.Dual-andrehsa.mkv\n' +
        '📹 hevc | 🔊 Dolby Digital • 5.1\n' +
        '⭐ BluRay | 🏷️ andrehsa\n' +
        '💾 6.7 GB 🔎 StremThru\n' +
        '🌎/🇩🇪',
      infoHash: HASH,
      behaviorHints: {
        filename: 'Um.Sonho.de.Liberdade.1994.2160p.Bluray.DD5.1.H265.Dual-andrehsa.mkv'
      }
    },
    {
      name: '[TORRENT🧲] Comet 1080p',
      description:
        '📄 Sueños.De.Fuga.1994.1080P-Dual-Lat.mkv\n' +
        '💾 2.3 GB 🔎 StremThru\n' +
        '🌎/💃🏻/🇩🇪',
      infoHash: 'c'.repeat(40),
      behaviorHints: { filename: 'Sueños.De.Fuga.1994.1080P-Dual-Lat.mkv' }
    },
    {
      name: '[TORRENT🧲] Comet 1080p',
      description:
        '📄 Harry.Potter.et.les.Reliques.de.la.Mort.Part.1.(2010).MULTI.1080p.BluRay.x264.mkv\n' +
        '🌎/🇩🇪',
      infoHash: 'd'.repeat(40),
      behaviorHints: {
        filename: 'Harry.Potter.et.les.Reliques.de.la.Mort.Part.1.(2010).MULTI.1080p.BluRay.x264.mkv'
      }
    },
    {
      name: '[TORRENT🧲] Comet 2160p',
      description:
        '📄 Movie.2004.2160p.BluRay.GERMAN.ENG.HEVC.mkv\n' +
        '🌎/🇩🇪',
      infoHash: 'e'.repeat(40),
      behaviorHints: {
        filename: 'Movie.2004.2160p.BluRay.GERMAN.ENG.HEVC.mkv'
      }
    }
  ]);

  assert.equal(streams.length, 4);
  for (const index of [0, 1, 2]) {
    assert.equal(streams[index].title.includes('🌎'), false);
    const detected = detectAudioLanguages(streams[index]);
    assert.equal(
      detected.languages.has('ger'),
      false,
      `Comet emoji line must not mark row ${index} German`
    );
  }
  const explicit = detectAudioLanguages(streams[3]);
  assert.equal(explicit.languages.has('ger'), true);
  assert.equal(explicit.languages.has('eng'), true);
});

test('stripCometLanguageLine removes single-line emoji language lines too', () => {
  const streams = normalizeCometStreams([
    {
      name: '[TORRENT🧲] Comet 1080p',
      description: '🇩🇪',
      infoHash: HASH,
      behaviorHints: { filename: 'Movie.mkv' }
    },
    {
      name: '[TORRENT🧲] Comet 1080p',
      description: '🌎/🇩🇪',
      infoHash: 'b'.repeat(40),
      behaviorHints: { filename: 'Movie2.mkv' }
    },
    {
      name: '[TORRENT🧲] Comet 1080p',
      title: '🇩🇪',
      infoHash: 'c'.repeat(40),
      behaviorHints: { filename: 'Movie3.mkv' }
    }
  ]);
  assert.equal(streams.length, 3);
  for (const stream of streams) {
    assert.equal(stream.title.includes('🇩🇪'), false);
    const detected = detectAudioLanguages(stream);
    assert.equal(detected.languages.has('ger'), false);
  }
});

test('normalizeCometStreams preserves tracker lists for TorrServer magnet adds', () => {
  const streams = normalizeCometStreams([
    {
      name: '[TORRENT🧲] Comet 1080p',
      description: 'Movie.2002.1080p.GERMAN',
      infoHash: HASH,
      behaviorHints: { filename: 'Movie.mkv' },
      sources: [
        'dht:' + HASH,
        'tracker:udp://tracker.opentrackr.org:1337/announce',
        'tracker:https://bt.example/ann?x=1'
      ]
    }
  ]);
  assert.equal(streams.length, 1);
  assert.deepEqual(streams[0].trackers, [
    'udp://tracker.opentrackr.org:1337/announce',
    'https://bt.example/ann?x=1'
  ]);
});
