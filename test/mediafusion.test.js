'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createMediaFusionService,
  normalizeMediaFusionName,
  normalizeMediaFusionStreams
} = require('../src/services/mediafusion');
const { detectAudioLanguages, parseSeederInfo, parseSizeBytes } = require('../src/services/streamSelector');
const { jsonResponse, silentLogger } = require('./helpers');

const HASH = 'b3b549fe0096f613d668813987702a6a9177e034';

test('normalizeMediaFusionName extracts resolution and formats the source line', () => {
  assert.equal(
    normalizeMediaFusionName('MediaFusion | Midnight 🧲  ⏳ 2160p'),
    'MediaFusion\n2160p'
  );
  assert.equal(
    normalizeMediaFusionName('MediaFusion | Midnight 🧲', 'Movie.1080p.mkv'),
    'MediaFusion\n1080p'
  );
  assert.equal(normalizeMediaFusionName(''), 'MediaFusion');
});

test('normalizeMediaFusionStreams keeps torrent entries, maps description and preserves trackers', () => {
  const streams = normalizeMediaFusionStreams([
    {
      name: 'MediaFusion | Midnight 🧲  ⏳ 2160p',
      description:
        '📺 BluRay REMUX 🎞️ hevc\n📦 75.20 GB 👤 1\n🌐 English + German + Russian + Ukrainian\n🔗 52BT',
      infoHash: HASH.toUpperCase(),
      fileIdx: 2,
      behaviorHints: {
        filename:
          'Гарри Поттер и узник Азкабана --Harry Potter and the Prisoner of Azkaban.2004.HEVC.Remux.mkv',
        videoSize: 80745381888,
        bingeGroup: 'MediaFusion-|-Midnight-2160P',
        notWebReady: true
      },
      sources: [
        'dht:' + HASH,
        'tracker:udp://tracker.opentrackr.org:1337/announce',
        'tracker:https://bt.example/ann?x=1'
      ]
    },
    {
      name: 'MediaFusion | Midnight 🧲',
      description: 'Direct HTTP stream',
      url: 'https://example.invalid/stream'
    },
    {
      name: 'MediaFusion | Midnight 🧲',
      description: 'Bad hash',
      infoHash: 'not-a-hash'
    },
    null,
    'junk'
  ]);

  assert.equal(streams.length, 1);
  const candidate = streams[0];
  assert.equal(candidate.infoHash, HASH);
  assert.equal(candidate.name, 'MediaFusion\n2160p');
  assert.equal(candidate.source, 'mediafusion');
  assert.equal(candidate.fileIdx, 2);
  assert.match(candidate.title, /^📄 Гарри Поттер/);
  assert.match(candidate.title, /🌐 English \+ German \+ Russian \+ Ukrainian/);
  assert.equal(
    candidate.behaviorHints.filename,
    'Гарри Поттер и узник Азкабана --Harry Potter and the Prisoner of Azkaban.2004.HEVC.Remux.mkv'
  );
  assert.equal(candidate.behaviorHints.videoSize, 80745381888);
  assert.equal(candidate.behaviorHints.bingeGroup, undefined);
  assert.equal(candidate.behaviorHints.notWebReady, undefined);
  assert.deepEqual(candidate.trackers, [
    'udp://tracker.opentrackr.org:1337/announce',
    'https://bt.example/ann?x=1'
  ]);
  const detected = detectAudioLanguages(candidate);
  assert.equal(detected.languages.has('ger'), true);
  assert.equal(detected.languages.has('eng'), true);
  assert.equal(parseSizeBytes(candidate), Math.round(75.2 * 1024 ** 3));
  assert.deepEqual(parseSeederInfo(candidate), { known: true, count: 1 });
});

test('normalizeMediaFusionStreams avoids duplicating a filename line already present', () => {
  const streams = normalizeMediaFusionStreams([
    {
      name: 'MediaFusion | Midnight 🧲  ⏳ 1080p',
      description: '📄 Movie.2004.1080p.German.mkv\n🌐 German + English',
      infoHash: HASH,
      behaviorHints: { filename: 'Movie.2004.1080p.German.mkv' }
    }
  ]);
  assert.equal(streams.length, 1);
  assert.equal(
    streams[0].title,
    '📄 Movie.2004.1080p.German.mkv\n🌐 German + English'
  );
});

test('createMediaFusionService builds the configured URL and caches normalized streams', async () => {
  const requests = [];
  let calls = 0;
  const service = createMediaFusionService({
    baseUrl: 'https://mediafusion.example/',
    pathPrefix: 'config-token',
    timeoutMs: 1000,
    cacheTtlMs: 10000,
    now: () => 1000,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      calls += 1;
      return jsonResponse({
        streams: [
          {
            name: 'MediaFusion | Midnight 🧲  ⏳ 1080p',
            description: '📺 BluRay\n📦 2.7 GB\n🌐 German',
            infoHash: HASH,
            behaviorHints: { filename: 'Movie.mkv', videoSize: 2899102925 }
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
  assert.equal(first[0].source, 'mediafusion');
  assert.equal(second[0], first[0]);
  assert.equal(
    requests[0].url,
    'https://mediafusion.example/config-token/stream/movie/tt0295297.json'
  );
  assert.equal(requests[0].init.method, 'GET');
});
