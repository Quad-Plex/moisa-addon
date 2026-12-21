'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { jsonResponse, streamResponse } = require('./helpers');

test('createApp wires streamWarmup to the internal TorrServer URL', async () => {
  let request;
  const app = createApp({
    env: {
      TORRSERVER_URL: '/ts',
      TORRSERVER_INTERNAL_URL: 'http://127.0.0.1:9999',
      STREAM_PREFETCH_BYTES: '1024',
      STREAM_PREFETCH_WARMUP_TIMEOUT_MS: '15000',
      LOG_LEVEL: 'silent'
    },
    fetchImpl: async (url, init) => {
      request = { url, init };
      return streamResponse([Buffer.alloc(10)], {
        status: 206,
        headers: { 'content-length': '10', 'content-range': 'bytes 0-9/100' }
      });
    }
  });

  assert.equal(app.config.streamPrefetchBytes, 1024);
  assert.equal(app.config.streamPrefetchWarmupTimeoutMs, 15000);
  assert.equal(typeof app.streamWarmup.warm, 'function');
  const warmed = await app.streamWarmup.warm({
    infoHash: 'a'.repeat(40),
    filename: 'Movie.mkv',
    index: 1,
    bytes: 10
  });
  assert.equal(warmed, true);
  assert.ok(request.url.startsWith('http://127.0.0.1:9999/stream/Movie.mkv?'));
  assert.equal(request.init.headers.Range, 'bytes=0-9');
});

test('createApp fetches Torrentio and Comet, dedupes, filters years and orders comfortable streams first', async () => {
  const HASH_DUP = 'd2f01619075ae960729b61c0445c97f62630fcd4';
  const HASH_SMALL = 'b3b549fe0096f613d668813987702a6a9177e034';
  const HASH_WRONG = 'e983318710bf282c8681030caa76d0effcb9a245';
  const requests = [];
  const app = createApp({
    env: {
      LOG_LEVEL: 'silent',
      STREAM_PREFETCH_COUNT: '0',
      STREAM_MIN_SEEDERS: '1',
      STREAM_SIZE_DEMOTION_GB: '20',
      STREAM_QUALITY_SEED_FLOORS: '2160:5,1440:3,1080:2,720:1',
      STREAM_MAX_RESULTS: '10'
    },
    fetchImpl: async (url) => {
      const requestUrl = String(url);
      requests.push(requestUrl);
      if (requestUrl.startsWith('https://torrentio.strem.fun/')) {
        return jsonResponse({
          streams: [
            {
              infoHash: HASH_DUP,
              name: 'Torrentio\n4k HDR',
              title:
                'Harry Potter German 2002 [2160p] [HDR]\n👤 7 💾 75.05 GB ⚙️ T\n🇬🇧 / 🇩🇪',
              fileIdx: 0,
              behaviorHints: { filename: 'Harry.Potter.2002.2160p.mkv' }
            }
          ]
        });
      }
      if (requestUrl.startsWith('https://comet.feels.legal/')) {
        return jsonResponse({
          streams: [
            {
              name: '[TORRENT🧲] Comet 2160p',
              description:
                '📄 Harry.Potter.2002.2160p.mkv\n💾 75.05 GB 🔎 StremThru\n🌎/🇬🇧/🇩🇪',
              infoHash: HASH_DUP,
              fileIdx: 0,
              behaviorHints: { filename: 'Harry.Potter.2002.2160p.mkv' }
            },
            {
              name: '[TORRENT🧲] Comet 2160p',
              description:
                '📄 [Alyh] Harry Potter 2002 [2160p AV1][GER+ENG].mkv\n💾 3.8 GB 🔎 StremThru\n🌎/🇬🇧/🇩🇪',
              infoHash: HASH_SMALL,
              fileIdx: 0,
              behaviorHints: {
                filename: '[Alyh] Harry Potter 2002 [2160p AV1][GER+ENG].mkv',
                videoSize: 4035020625
              }
            },
            {
              name: '[TORRENT🧲] Comet 1080p',
              description:
                '📄 Wrong.2011.German.1080p.mkv\n💾 4.4 GB 🔎 Torrentio\n🌎/🇩🇪',
              infoHash: HASH_WRONG,
              fileIdx: 0,
              behaviorHints: { filename: 'Wrong.2011.German.1080p.mkv' }
            }
          ]
        });
      }
      if (requestUrl.startsWith('https://v3-cinemeta.strem.io/')) {
        return jsonResponse({
          meta: { name: 'Harry Potter and the Chamber of Secrets', year: '2002' }
        });
      }
      throw new Error(`unexpected fetch: ${requestUrl}`);
    }
  });

  assert.ok(app.comet);
  assert.ok(app.metadata);
  const result = await app.addon.handleStream({
    type: 'movie',
    id: 'tt0295297',
    extra: { _base: 'http://addon.local' }
  });

  assert.deepEqual(
    result.streams.map((stream) => stream.name),
    ['Comet\n2160p', 'Torrentio\n4k HDR']
  );
  assert.equal(
    new URL(result.streams[0].url).searchParams.get('infoHash'),
    HASH_SMALL
  );
  assert.equal(
    new URL(result.streams[1].url).searchParams.get('infoHash'),
    HASH_DUP
  );
  const hashes = result.streams.map((stream) =>
    new URL(stream.url).searchParams.get('infoHash')
  );
  assert.equal(new Set(hashes).size, hashes.length);
  assert.equal(
    requests.filter((url) => url.includes('/stream/movie/tt0295297.json')).length,
    2
  );
  assert.ok(requests.some((url) => url.startsWith('https://v3-cinemeta.strem.io/')));
});

test('createApp disables Comet and Cinemeta when requested', async () => {
  const requests = [];
  const app = createApp({
    env: {
      LOG_LEVEL: 'silent',
      COMET_ENABLED: 'false',
      CINEMETA_ENABLED: 'false',
      STREAM_PREFETCH_COUNT: '0'
    },
    fetchImpl: async (url) => {
      const requestUrl = String(url);
      requests.push(requestUrl);
      if (requestUrl.startsWith('https://torrentio.strem.fun/')) {
        return jsonResponse({
          streams: [
            {
              infoHash: 'a'.repeat(40),
              name: 'Torrentio',
              title: 'Movie.2002.1080p.GERMAN\n👤 5 💾 2 GB\n🇩🇪',
              fileIdx: 0,
              behaviorHints: { filename: 'Movie.mkv' }
            }
          ]
        });
      }
      throw new Error(`unexpected fetch: ${requestUrl}`);
    }
  });

  assert.equal(app.comet, null);
  assert.equal(app.metadata, null);
  const result = await app.addon.handleStream({
    type: 'movie',
    id: 'tt1',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.deepEqual(requests, [
    'https://torrentio.strem.fun/qualityfilter=threed,480p,scr,cam,unknown/stream/movie/tt1.json'
  ]);
});

test('createApp keeps Cinemeta title checks active for Torrentio when Comet is disabled', async () => {
  const requests = [];
  const app = createApp({
    env: {
      LOG_LEVEL: 'silent',
      COMET_ENABLED: 'false',
      STREAM_PREFETCH_COUNT: '0'
    },
    fetchImpl: async (url) => {
      const requestUrl = String(url);
      requests.push(requestUrl);
      if (requestUrl.startsWith('https://torrentio.strem.fun/')) {
        return jsonResponse({
          streams: [
            {
              infoHash: 'a'.repeat(40),
              name: 'Torrentio 1080p',
              title: 'Porrada 2026 WEB-DL 1080p x264 DUAL 5.1\n👤 13',
              fileIdx: 0,
              behaviorHints: { filename: 'Porrada 2026 WEB-DL 1080p x264 DUAL 5.1.mkv' }
            },
            {
              infoHash: 'b'.repeat(40),
              name: 'Torrentio 1080p',
              title: 'You Can See Everything 2026 1080p GERMAN\n👤 20\n🇩🇪',
              fileIdx: 0,
              behaviorHints: { filename: 'You.Can.See.Everything.2026.1080p.mkv' }
            }
          ]
        });
      }
      if (requestUrl.startsWith('https://v3-cinemeta.strem.io/')) {
        return jsonResponse({
          meta: { name: 'You Can See Everything', year: '2026' }
        });
      }
      throw new Error(`unexpected fetch: ${requestUrl}`);
    }
  });
  assert.ok(app.metadata);
  const result = await app.addon.handleStream({
    type: 'movie',
    id: 'tt45368240',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].title.startsWith('You Can See Everything 2026'));
  assert.ok(
    requests.some((url) => url.startsWith('https://v3-cinemeta.strem.io/'))
  );
});

test('createApp wires optional codec probing from environment', () => {
  const disabled = createApp({
    env: { LOG_LEVEL: 'silent' },
    fetchImpl: async () => jsonResponse({ streams: [] })
  });
  assert.equal(disabled.config.codecProbeEnabled, false);
  assert.equal(disabled.codecProbe, null);

  const enabled = createApp({
    env: {
      LOG_LEVEL: 'silent',
      CODEC_PROBE_ENABLED: 'true',
      CODEC_PROBE_WAIT_MS: '1500',
      FFPROBE_PATH: '/opt/bin/ffprobe'
    },
    fetchImpl: async () => jsonResponse({ streams: [] })
  });
  assert.equal(enabled.config.codecProbeEnabled, true);
  assert.equal(enabled.config.codecProbeWaitMs, 1500);
  assert.equal(enabled.config.ffprobePath, '/opt/bin/ffprobe');
  assert.equal(typeof enabled.codecProbe.probeCandidates, 'function');
});

test('createApp creates Cinemeta metadata for original-language inference and passes it to the addon', async () => {
  const urls = [];
  const app = createApp({
    env: {
      LOG_LEVEL: 'silent',
      COMET_ENABLED: 'false',
      STREAM_TITLE_FILTER_ENABLED: 'false',
      STREAM_INFER_ORIGINAL_LANGUAGE: 'true',
      STREAM_PREFETCH_COUNT: '0'
    },
    fetchImpl: async (url) => {
      const requestUrl = String(url);
      urls.push(requestUrl);
      if (requestUrl.startsWith('https://torrentio.strem.fun/')) {
        return jsonResponse({
          streams: [
            {
              infoHash: 'a'.repeat(40),
              name: 'Torrentio\n1080p',
              title: 'You.Can.See.Everything.2026.1080p.WEBRip\n👤 100',
              fileIdx: 0,
              behaviorHints: { filename: 'You.Can.See.Everything.2026.mkv' }
            }
          ]
        });
      }
      if (requestUrl.startsWith('https://v3-cinemeta.strem.io/')) {
        return jsonResponse({
          meta: {
            name: 'You Can See Everything',
            year: '2026',
            country: 'United States'
          }
        });
      }
      throw new Error(`unexpected fetch: ${requestUrl}`);
    }
  });
  assert.ok(app.metadata);
  const result = await app.addon.handleStream({
    type: 'movie',
    id: 'tt45368240',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.match(result.streams[0].title, /Audio: 🇬🇧 English \(inferred\)$/);
  assert.ok(urls.some((url) => url.includes('/meta/movie/tt45368240.json')));

  const disabled = createApp({
    env: {
      LOG_LEVEL: 'silent',
      COMET_ENABLED: 'false',
      STREAM_TITLE_FILTER_ENABLED: 'false',
      STREAM_INFER_ORIGINAL_LANGUAGE: 'false'
    },
    fetchImpl: async () => jsonResponse({ streams: [] })
  });
  assert.equal(disabled.metadata, null);
});

test('createApp wires persistent readiness state path into the readiness store', () => {
  const statePath = '/var/lib/torrent-vpn/moisa-readiness.json';
  const app = createApp({
    env: {
      LOG_LEVEL: 'silent',
      STREAM_READINESS_STATE_PATH: statePath,
      STREAM_READINESS_CODEC_PROBE_WAIT_MS: '2500',
      TORRSERVER_TRACKER_STATE_PATH: '/var/lib/torrent-vpn/moisa-trackers.json'
    },
    fetchImpl: async () => jsonResponse({ streams: [] })
  });
  assert.equal(app.config.streamReadinessStatePath, statePath);
  assert.equal(app.config.streamReadinessCodecProbeWaitMs, 2500);
  assert.equal(
    app.config.torrServerTrackerStatePath,
    '/var/lib/torrent-vpn/moisa-trackers.json'
  );
  assert.equal(app.readinessStore.filePath, statePath);
  assert.equal(typeof app.readinessStore.get, 'function');
});

test('createApp enables MediaFusion as an optional third source and keeps its new torrents', async () => {
  const HASH_TORRENTIO = 'a'.repeat(40);
  const HASH_MEDIAFUSION = 'b'.repeat(40);
  const requests = [];
  const app = createApp({
    env: {
      LOG_LEVEL: 'silent',
      COMET_ENABLED: 'false',
      MEDIAFUSION_ENABLED: 'true',
      MEDIAFUSION_BASE: 'https://mediafusion.example',
      MEDIAFUSION_PATH_PREFIX: 'token123',
      STREAM_PREFETCH_COUNT: '0',
      STREAM_MAX_RESULTS: '10'
    },
    fetchImpl: async (url) => {
      const requestUrl = String(url);
      requests.push(requestUrl);
      if (requestUrl.startsWith('https://torrentio.strem.fun/')) {
        return jsonResponse({
          streams: [
            {
              infoHash: HASH_TORRENTIO,
              name: 'Torrentio\n1080p',
              title: 'Movie.2009.1080p.German\n👤 5 💾 4 GB\n🇩🇪',
              behaviorHints: { filename: 'Movie.2009.1080p.German.mkv' }
            }
          ]
        });
      }
      if (requestUrl.startsWith('https://mediafusion.example/token123/')) {
        return jsonResponse({
          streams: [
            {
              name: 'MediaFusion | Midnight 🧲  ⏳ 1080p',
              description: '📺 BluRay\n📦 4 GB 👤 5\n🌐 German\n🔗 Example',
              infoHash: HASH_TORRENTIO,
              behaviorHints: { filename: 'Movie 2009 1080p German' }
            },
            {
              name: 'MediaFusion | Midnight 🧲  ⏳ 720p',
              description: '📺 WEB-DL\n📦 2 GB 👤 8\n🌐 German\n🔗 Example',
              infoHash: HASH_MEDIAFUSION,
              behaviorHints: {
                filename: 'Movie.2009.720p.German.mkv',
                videoSize: 2 * 1024 ** 3
              },
              sources: ['tracker:udp://tracker.opentrackr.org:1337/announce']
            }
          ]
        });
      }
      if (requestUrl.startsWith('https://v3-cinemeta.strem.io/')) {
        return jsonResponse({
          meta: { name: 'Movie', year: '2009' }
        });
      }
      throw new Error(`unexpected fetch: ${requestUrl}`);
    }
  });

  assert.ok(app.mediafusion);
  const result = await app.addon.handleStream({
    type: 'movie',
    id: 'tt1234567',
    extra: { _base: 'http://host' }
  });
  const hashes = result.streams.map((stream) =>
    new URL(stream.url).searchParams.get('infoHash')
  );
  assert.equal(new Set(hashes).size, hashes.length);
  assert.ok(hashes.includes(HASH_TORRENTIO));
  assert.ok(hashes.includes(HASH_MEDIAFUSION));
  assert.ok(
    requests.some((url) =>
      url.startsWith('https://mediafusion.example/token123/stream/movie/tt1234567.json')
    )
  );
});

test('createApp wires Knaben and TorrentGalaxy movie sources and keeps trusted IMDb matches', async () => {
  const HASH_TORRENTIO = 'e'.repeat(40);
  const HASH_KNABEN = 'f'.repeat(40);
  const HASH_TGX = '1'.repeat(40);
  const requests = [];
  const tgxRow = `<div class="tgxtablerow txlight">
    <div class="tgxtablecell"><a href="/get-posts/category:Movies:time:10D"><small>Movies</small></a></div>
    <div class="tgxtablecell"><a class="txlight" title="Der Untergang 2004 2160p UHD BDRip German DTS 5.1 MUSHR00M" href="/post-detail/abc/der-untergang/"><span><b>Der Untergang 2004 2160p UHD BDRip German DTS 5.1 MUSHR00M</b></span></a><a href="/imdb-detail/tt0363163/"><img /></a></div>
    <div class="tgxtablecell"><a href="magnet:?xt=urn:btih:${HASH_TGX.toUpperCase()}&amp;tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce"></a>
      <span class="badge badge-secondary">23.8&nbsp;GB</span>
      <span title="Seeders/Leechers"><font color="green"><b>28</b></font>/<font color="#ff0000"><b>3</b></font></span>
    </div>
  </div>`;
  const app = createApp({
    env: {
      LOG_LEVEL: 'silent',
      COMET_ENABLED: 'false',
      MEDIAFUSION_ENABLED: 'false',
      KNABEN_ENABLED: 'true',
      TORRENTGALAXY_ENABLED: 'true',
      STREAM_PREFETCH_COUNT: '0',
      STREAM_RESULT_WAIT_MS: '0',
      STREAM_READINESS_GATE_ENABLED: 'false',
      CODEC_PROBE_ENABLED: 'false',
      STREAM_MIN_SEEDERS: '1',
      STREAM_MAX_RESULTS: '10'
    },
    fetchImpl: async (url, init) => {
      const requestUrl = String(url);
      requests.push({ url: requestUrl, init });
      if (requestUrl.startsWith('https://torrentio.strem.fun/')) {
        return jsonResponse({
          streams: [
            {
              infoHash: HASH_TORRENTIO,
              name: 'Torrentio\n1080p',
              title: 'Downfall.2004.GERMAN.1080p.mkv\n👤 50 💾 4 GB',
              behaviorHints: { filename: 'Downfall.2004.GERMAN.1080p.mkv' }
            }
          ]
        });
      }
      if (requestUrl.startsWith('https://api.knaben.org/')) {
        return jsonResponse({
          hits: [
            {
              title: 'Downfall 2004 German 1080p BluRay x265 5.1 BONE',
              category: 'Movies / HD',
              hash: HASH_KNABEN.toUpperCase(),
              seeders: 90,
              liveSeeders: 85,
              bytes: 3 * 1024 ** 3,
              magnetUrl: `magnet:?xt=urn:btih:${HASH_KNABEN}&tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce`
            }
          ]
        });
      }
      if (requestUrl.startsWith('https://torrentgalaxy.one/')) {
        return jsonResponse(tgxRow);
      }
      if (requestUrl.startsWith('https://v3-cinemeta.strem.io/')) {
        return jsonResponse({
          meta: { name: 'Downfall', year: '2004', country: 'Germany' }
        });
      }
      throw new Error(`unexpected fetch: ${requestUrl}`);
    }
  });

  assert.ok(app.knaben);
  assert.ok(app.torrentgalaxy);
  assert.ok(app.metadata);
  const result = await app.addon.handleStream({
    type: 'movie',
    id: 'tt0363163',
    extra: { _base: 'http://host' }
  });
  const hashes = result.streams.map((stream) =>
    new URL(stream.url).searchParams.get('infoHash')
  );
  assert.ok(hashes.includes(HASH_TORRENTIO));
  assert.ok(hashes.includes(HASH_KNABEN));
  assert.ok(hashes.includes(HASH_TGX));
  const knabenStream = result.streams.find(
    (stream) => new URL(stream.url).searchParams.get('infoHash') === HASH_KNABEN
  );
  assert.equal(knabenStream.name, 'Knaben\n1080p');
  assert.match(knabenStream.title, /Audio: 🇩🇪 German/);
  const tgxStream = result.streams.find(
    (stream) => new URL(stream.url).searchParams.get('infoHash') === HASH_TGX
  );
  assert.equal(tgxStream.name, 'TorrentGalaxy\n2160p');
  assert.match(tgxStream.title, /^Der Untergang 2004/);
  assert.match(tgxStream.title, /Audio: 🇩🇪 German/);
  assert.ok(
    requests.some((request) => request.url.startsWith('https://api.knaben.org/v2/search?'))
  );
  assert.ok(
    requests.some((request) =>
      request.url.startsWith('https://torrentgalaxy.one/get-posts/?')
    )
  );
});

test('createApp stays fail-open when the optional MediaFusion source fails', async () => {
  const app = createApp({
    env: {
      LOG_LEVEL: 'silent',
      COMET_ENABLED: 'false',
      MEDIAFUSION_ENABLED: 'true',
      MEDIAFUSION_BASE: 'https://mediafusion.example',
      MEDIAFUSION_PATH_PREFIX: 'token123',
      STREAM_PREFETCH_COUNT: '0',
      STREAM_MAX_RESULTS: '10'
    },
    fetchImpl: async (url) => {
      const requestUrl = String(url);
      if (requestUrl.startsWith('https://torrentio.strem.fun/')) {
        return jsonResponse({
          streams: [
            {
              infoHash: 'a'.repeat(40),
              name: 'Torrentio\n1080p',
              title: 'Movie.2009.1080p.German\n👤 5 💾 4 GB\n🇩🇪',
              behaviorHints: { filename: 'Movie.2009.1080p.German.mkv' }
            }
          ]
        });
      }
      if (requestUrl.startsWith('https://mediafusion.example/')) {
        throw new Error('MediaFusion unavailable');
      }
      if (requestUrl.startsWith('https://v3-cinemeta.strem.io/')) {
        return jsonResponse({ meta: { name: 'Movie', year: '2009' } });
      }
      throw new Error(`unexpected fetch: ${requestUrl}`);
    }
  });

  const result = await app.addon.handleStream({
    type: 'movie',
    id: 'tt1234567',
    extra: { _base: 'http://host' }
  });
  assert.equal(result.streams.length, 1);
  assert.ok(result.streams[0].url.includes('a'.repeat(40)));
});
