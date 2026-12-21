'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  buildTorrentGalaxyQueries,
  createTorrentGalaxyService,
  decodeHtmlEntities,
  isChallengePage,
  parseTorrentGalaxyCount,
  parseTorrentGalaxyHtml
} = require('../src/services/torrentgalaxy');
const { detectAudioLanguages, parseSeederInfo } = require('../src/services/streamSelector');
const { jsonResponse, silentLogger } = require('./helpers');

const HASH_A = '74f01a0000000000000000000000000000000001';
const HASH_B = '92e97e0000000000000000000000000000000002';

function row({
  title = 'Downfall 2004 REMASTERED 1080p German BluRay HEVC x265 5 1 BONE',
  href = '/post-detail/74f01a/downfall/',
  category = 'Movies',
  imdb = 'tt0363163',
  magnet = `magnet:?xt=urn:btih:${HASH_A.toUpperCase()}&amp;dn=Downfall&amp;tr=udp%3A%2F%2Ftracker.opentrackr.org%3A1337%2Fannounce`,
  size = '20.3&nbsp;GB',
  seeders = 149
} = {}) {
  const categoryLink =
    category === null
      ? ''
      : `<div class="tgxtablecell"><a href="/get-posts/category:${category}:time:10D"><small>${category}</small></a></div>`;
  const imdbLink =
    imdb === null
      ? ''
      : `<a href="/imdb-detail/${imdb}/" title="All releases"><img src="/imdb.png" /></a>`;
  const magnetLink = magnet
    ? `<a href="${magnet}" role="button"><i></i></a>`
    : '';
  const sizeBadge = size
    ? `<span class="badge badge-secondary txlight" style="border-radius:4px;">${size}</span>`
    : '';
  return `<div class="tgxtablerow txlight">
    ${categoryLink}
    <div class="tgxtablecell">
      <a class="txlight" title="${title}" href="${href}"><span src="torrent"><b>${title}</b></span></a>
      ${imdbLink}
    </div>
    <div class="tgxtablecell">
      ${magnetLink}
      ${sizeBadge}
      <span title="Seeders/Leechers">[<font color="green"><b>${seeders}</b></font>/<font color="#ff0000"><b>4</b></font>]</span>
    </div>
  </div>`;
}

test('decodeHtmlEntities and isChallengePage handle TorrentGalaxy markup', () => {
  assert.equal(
    decodeHtmlEntities('Downfall &amp; Extras &#39;x&#x27; &quot;q&quot;'),
    'Downfall & Extras \'x\' "q"'
  );
  assert.equal(isChallengePage('<title>Searching...</title>'), true);
  assert.equal(isChallengePage('<div>normal search</div>'), false);
});

test('parseTorrentGalaxyCount normalizes formatted seeder counts', () => {
  assert.equal(parseTorrentGalaxyCount('149'), 149);
  assert.equal(parseTorrentGalaxyCount('1,234'), 1234);
  assert.equal(parseTorrentGalaxyCount('1.2K'), 1200);
  assert.equal(parseTorrentGalaxyCount('2M'), 2000000);
  assert.equal(parseTorrentGalaxyCount('0'), 0);
  assert.equal(parseTorrentGalaxyCount('abc'), undefined);
  assert.equal(parseTorrentGalaxyCount(''), undefined);
});

test('parseTorrentGalaxyHtml maps rows, extracts trackers and rejects mismatched films', () => {
  const html = [
    '<html><body>',
    row(),
    row({ title: 'Downfall (2004) Spanish', href: '/post-detail/x/', imdb: 'tt9999999', magnet: `magnet:?xt=urn:btih:${'a'.repeat(40)}` }),
    row({ title: 'Downfall S01E01 German', href: '/post-detail/y/', magnet: `magnet:?xt=urn:btih:${'b'.repeat(40)}` }),
    row({ title: 'Other German Movie', href: '/post-detail/z/', category: 'TV', magnet: `magnet:?xt=urn:btih:${'c'.repeat(40)}` }),
    row({ title: 'Downfall 2004 German', href: '/post-detail/no-category/', category: null, magnet: `magnet:?xt=urn:btih:${'d'.repeat(40)}` }),
    '</body></html>'
  ].join('\n');
  const candidates = parseTorrentGalaxyHtml(html, {
    type: 'movie',
    imdbId: 'tt0363163',
    kind: 'title',
    titles: ['Downfall']
  });
  assert.equal(candidates.length, 1);
  const candidate = candidates[0];
  assert.equal(candidate.source, 'torrentgalaxy');
  assert.equal(candidate.name, 'TorrentGalaxy\n1080p');
  assert.equal(candidate.infoHash, HASH_A);
  assert.match(candidate.title, /^Downfall 2004 REMASTERED.*\n👤 149 💾 20\.3 GB$/);
  assert.deepEqual(candidate.trackers, [
    'udp://tracker.opentrackr.org:1337/announce'
  ]);
  assert.equal(candidate.behaviorHints.filename, undefined);
  assert.equal(detectAudioLanguages(candidate).languages.has('ger'), true);
  assert.deepEqual(parseSeederInfo(candidate), { known: true, count: 149 });

  const idSearch = parseTorrentGalaxyHtml(
    row({
      category: null,
      imdb: null,
      magnet: `magnet:?xt=urn:btih:${HASH_B}`
    }),
    {
      type: 'movie',
      imdbId: 'tt0363163',
      kind: 'imdb',
      titles: ['Downfall'],
      expectedYear: 2004
    }
  );
  assert.equal(idSearch.length, 1);
  assert.equal(idSearch[0].infoHash, HASH_B);
  assert.equal(idSearch[0].name, 'TorrentGalaxy\n1080p');
  assert.equal(idSearch[0].trustedTitleMatch, true);

  const unverifiedIdSearch = parseTorrentGalaxyHtml(
    row({
      title: 'Completely Unrelated Feature',
      category: null,
      imdb: null,
      magnet: `magnet:?xt=urn:btih:${'e'.repeat(40)}`
    }),
    {
      type: 'movie',
      imdbId: 'tt0363163',
      kind: 'imdb',
      titles: ['Downfall'],
      expectedYear: 2004
    }
  );
  assert.deepEqual(unverifiedIdSearch, []);

  const localizedYearMatch = parseTorrentGalaxyHtml(
    row({
      title: 'Der Untergang 2004 2160p UHD BDRip German DTS 5.1',
      category: null,
      imdb: null,
      magnet: `magnet:?xt=urn:btih:${'f'.repeat(40)}`
    }),
    {
      type: 'movie',
      imdbId: 'tt0363163',
      kind: 'imdb',
      titles: ['Downfall'],
      expectedYear: 2005
    }
  );
  assert.equal(localizedYearMatch.length, 1);
  assert.equal(localizedYearMatch[0].trustedTitleMatch, true);
});

test('parseTorrentGalaxyHtml enforces series title tokens and episode markers', () => {
  const html = [
    row({
      title: 'Dark S01E01 Secrets 1080p NF WEB-DL DUAL DDP5 1 Atmos H 264-Kitsune',
      category: 'TV',
      imdb: 'tt5753856',
      magnet: `magnet:?xt=urn:btih:${'a'.repeat(40)}`
    }),
    row({
      title: 'Dark Matter S01E01 1080p WEB H264-SuccessfulCrab',
      category: 'TV',
      imdb: 'tt5753856',
      magnet: `magnet:?xt=urn:btih:${'b'.repeat(40)}`
    }),
    row({
      title: 'In The Dark S01E01 03 ITA DLMux x264 UBi',
      category: 'TV shows',
      imdb: null,
      magnet: `magnet:?xt=urn:btih:${'d'.repeat(40)}`
    }),
    row({
      title: 'Dark S03E01 08 1080p WEBDL DDP5 1 ITA GER G66',
      category: 'TV',
      imdb: 'tt5753856',
      magnet: `magnet:?xt=urn:btih:${'c'.repeat(40)}`
    }),
    row({
      title: 'Dark S01E01-E02 Secrets 1080p GERMAN',
      category: 'TV',
      imdb: 'tt5753856',
      magnet: `magnet:?xt=urn:btih:${'5'.repeat(40)}`
    }),
    row({
      title: 'Dark S01E01.E02 Secrets 1080p GERMAN',
      category: 'TV',
      imdb: 'tt5753856',
      magnet: `magnet:?xt=urn:btih:${'6'.repeat(40)}`
    }),
    row({
      title: 'Dark S01E01-02 Secrets 1080p GERMAN',
      category: 'TV',
      imdb: 'tt5753856',
      magnet: `magnet:?xt=urn:btih:${'7'.repeat(40)}`
    }),
    row({
      title: 'Dark S01E01 - 1080p WEB-DL GERMAN',
      category: 'TV',
      imdb: 'tt5753856',
      magnet: `magnet:?xt=urn:btih:${'8'.repeat(40)}`
    })
  ].join('\n');
  const candidates = parseTorrentGalaxyHtml(html, {
    type: 'series',
    imdbId: 'tt5753856',
    kind: 'title',
    titles: ['Dark'],
    season: 1,
    episode: 1
  });
  assert.equal(candidates.length, 2);
  assert.match(candidates[0].title, /^Dark S01E01 Secrets/);
  assert.match(candidates[1].title, /^Dark S01E01 - 1080p/);
  assert.equal(candidates[0].name, 'TorrentGalaxy\n1080p');
  assert.equal(candidates[0].trustedTitleMatch, true);

  const englishGameRows = parseTorrentGalaxyHtml(
    [
      row({
        title: 'The English Game S01E01 1080p GERMAN',
        category: 'TV',
        imdb: 'tt10000001',
        magnet: `magnet:?xt=urn:btih:${'9'.repeat(40)}`
      }),
      row({
        title: 'The French Connection S01E01 1080p GERMAN',
        category: 'TV',
        imdb: 'tt10000001',
        magnet: `magnet:?xt=urn:btih:${'0'.repeat(40)}`
      })
    ].join('\n'),
    {
      type: 'series',
      imdbId: 'tt10000001',
      kind: 'title',
      titles: ['The English Game'],
      season: 1,
      episode: 1
    }
  );
  assert.equal(englishGameRows.length, 1);
  assert.match(englishGameRows[0].title, /^The English Game/);
});

test('parseTorrentGalaxyHtml normalizes formatted seeder counts', () => {
  const candidates = parseTorrentGalaxyHtml(
    row({ seeders: '1.2K' }),
    { type: 'movie', imdbId: 'tt0363163', kind: 'title', titles: ['Downfall'] }
  );
  assert.equal(candidates.length, 1);
  assert.deepEqual(parseSeederInfo(candidates[0]), { known: true, count: 1200 });
});

test('buildTorrentGalaxyQueries adds IMDb and German title searches', () => {
  assert.deepEqual(
    buildTorrentGalaxyQueries({
      type: 'movie',
      titles: ['Downfall', 'Der Untergang'],
      baseId: 'tt0363163',
      season: undefined,
      episode: undefined
    }),
    [
      { keywords: 'tt0363163', kind: 'imdb' },
      { keywords: 'Downfall German', kind: 'title' },
      { keywords: 'Der Untergang German', kind: 'title' }
    ]
  );
  assert.deepEqual(
    buildTorrentGalaxyQueries({
      type: 'series',
      titles: ['Dark'],
      baseId: 'tt5753856',
      season: 1,
      episode: 2
    }),
    [{ keywords: 'Dark S01E02 German', kind: 'title' }]
  );
});

test('createTorrentGalaxyService fetches with cookie and caches parsed results', async () => {
  const requests = [];
  let fetches = 0;
  const service = createTorrentGalaxyService({
    baseUrl: 'https://tgx.example/',
    timeoutMs: 1000,
    cacheTtlMs: 10000,
    cacheMaxEntries: 10,
    metadata: {
      async getTitleInfo() {
        return { name: 'Downfall', titles: ['Downfall'], year: 2004 };
      }
    },
    fetchImpl: async (url, init) => {
      fetches += 1;
      requests.push({ url, init });
      if (url.includes('keywords=tt0363163')) {
        return jsonResponse(
          row({
            category: null,
            imdb: null,
            title: 'Der Untergang 2004 2160p UHD BDRip German DTS 5.1',
            magnet: `magnet:?xt=urn:btih:${'a'.repeat(40)}`
          })
        );
      }
      return jsonResponse(row());
    },
    logger: silentLogger(),
    now: () => 1000
  });

  const streams = await service.getStreams({ type: 'movie', id: 'tt0363163' });
  assert.equal(streams.length, 2);
  assert.ok(streams.some((stream) => stream.infoHash === HASH_A));
  assert.ok(streams.some((stream) => stream.infoHash === 'a'.repeat(40)));
  assert.equal(fetches, 2);
  assert.equal(requests[0].init.headers.Cookie, 'tgok=1');
  assert.match(requests[0].init.headers['User-Agent'], /Mozilla/);
  assert.equal(requests[0].init.headers.Accept, 'text/html,application/xhtml+xml');
  assert.deepEqual(
    requests.map((request) => new URL(request.url).searchParams.get('keywords')).sort(),
    ['Downfall German', 'tt0363163']
  );

  const cached = await service.getStreams({ type: 'movie', id: 'tt0363163' });
  assert.equal(cached, streams);
  assert.equal(fetches, 2);
});

test('createTorrentGalaxyService rejects verification pages and fail-open partial results', async () => {
  const challenge =
    '<!doctype html><title>Searching...</title><script>document.cookie="tgok=1; path=/"</script>';
  const service = createTorrentGalaxyService({
    timeoutMs: 1000,
    metadata: {
      async getTitleInfo() {
        return { name: 'Downfall', titles: ['Downfall'] };
      }
    },
    fetchImpl: async () => jsonResponse(challenge),
    logger: silentLogger()
  });
  await assert.rejects(
    () => service.getStreams({ type: 'movie', id: 'tt0363163' }),
    /verification page/
  );

  const partial = createTorrentGalaxyService({
    timeoutMs: 1000,
    metadata: {
      async getTitleInfo() {
        return { name: 'Downfall', titles: ['Downfall'] };
      }
    },
    fetchImpl: async (url) => {
      if (String(url).includes('keywords=tt0363163')) {
        throw new Error('network down');
      }
      return jsonResponse(row());
    },
    logger: silentLogger()
  });
  const streams = await partial.getStreams({ type: 'movie', id: 'tt0363163' });
  assert.equal(streams.length, 1);
  assert.equal(streams[0].infoHash, HASH_A);
});

test('createTorrentGalaxyService does not cache empty results while metadata is unavailable', async () => {
  let info = null;
  let metadataCalls = 0;
  let fetches = 0;
  const service = createTorrentGalaxyService({
    cacheTtlMs: 60000,
    metadata: {
      async getTitleInfo() {
        metadataCalls += 1;
        return info;
      }
    },
    fetchImpl: async () => {
      fetches += 1;
      return jsonResponse(
        row({
          title: 'Dark S01E01 Secrets 1080p DUAL',
          category: 'TV',
          imdb: 'tt5753856',
          magnet: `magnet:?xt=urn:btih:${'a'.repeat(40)}`
        })
      );
    },
    logger: silentLogger(),
    now: () => 1000
  });
  assert.deepEqual(
    await service.getStreams({ type: 'series', id: 'tt5753856:1:1' }),
    []
  );
  assert.equal(fetches, 0);
  assert.equal(metadataCalls, 1);

  info = { name: 'Dark', titles: ['Dark'] };
  const streams = await service.getStreams({
    type: 'series',
    id: 'tt5753856:1:1'
  });
  assert.equal(streams.length, 1);
  assert.equal(fetches, 1);
  assert.equal(metadataCalls, 2);

  const cached = await service.getStreams({
    type: 'series',
    id: 'tt5753856:1:1'
  });
  assert.equal(cached, streams);
  assert.equal(fetches, 1);
});
