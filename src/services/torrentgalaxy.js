'use strict';

const { fetchText } = require('../utils/http');
const { validInfoHash } = require('../utils/validation');
const { extractMagnetTrackers } = require('../utils/trackers');
const { extractYears } = require('./streamSources');
const {
  BROWSER_USER_AGENT,
  buildCandidate,
  createCachedTitleService,
  dedupeCandidateList,
  looksLikeEpisodeRelease,
  movieTitleMatchesTitles,
  padTwo,
  parseSeriesId,
  releaseMatchesSeries,
  uniqueTitles
} = require('./titleSearchSource');

const MAX_TORRENTGALAXY_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_TITLE_QUERIES = 2;

const ROW_START_REGEX =
  /<div\b[^>]*\bclass="[^"]*\btgxtablerow\b[^"]*"[^>]*>/gi;

function decodeHtmlEntities(value) {
  return String(value || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (match, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    })
    .replace(/&#(\d+);/g, (match, decimal) => {
      const code = Number(decimal);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : match;
    })
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&#39;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&');
}

function categoryMatchesType(category, type) {
  const value = typeof category === 'string' ? category.trim() : '';
  if (type === 'movie') return /^movies?\b/i.test(value);
  if (type === 'series') return /^tv(?:\s+shows?)?\b/i.test(value);
  return false;
}

function isChallengePage(html) {
  const value = String(html || '');
  return (
    /<title>\s*Searching\.\.\.\s*<\/title>/i.test(value) ||
    /document\.cookie\s*=\s*["']tgok=1/i.test(value) ||
    /Just a moment\.\.\.|cf-turnstile|Attention Required!|challenge-platform/i.test(
      value
    )
  );
}

function parseTorrentGalaxyCount(value) {
  const raw = String(value ?? '')
    .trim()
    .replace(/[\s\u00a0]+/g, '');
  if (!raw) return undefined;
  const suffixMatch = /([kKmM])$/.exec(raw);
  const multiplier = suffixMatch
    ? suffixMatch[1].toLowerCase() === 'm'
      ? 1_000_000
      : 1_000
    : 1;
  let base = suffixMatch ? raw.slice(0, -1) : raw;
  if (/^\d{1,3}(?:,\d{3})+$/.test(base)) {
    base = base.replace(/,/g, '');
  } else if (/^\d+(?:[.,]\d+)?$/.test(base)) {
    base = base.replace(',', '.');
  } else {
    return undefined;
  }
  const parsed = Number(base);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.round(parsed * multiplier);
}

function extractRowCandidates(
  segment,
  { type, imdbId, kind, titles, season, episode, expectedYear }
) {
  const anchor = /<a\b[^>]*\bhref="\/post-detail\/[^"]*"[^>]*>/i.exec(segment);
  if (!anchor) return null;
  const titleAttr = /\btitle="([^"]*)"/i.exec(anchor[0]);
  const releaseTitle = decodeHtmlEntities(titleAttr ? titleAttr[1] : '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!releaseTitle) return null;

  let category = '';
  const categoryMatch =
    /<a\b[^>]*\bhref="\/get-posts\/category:([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(
      segment
    );
  if (categoryMatch) {
    const small = /<small>([\s\S]*?)<\/small>/i.exec(categoryMatch[2]);
    const rawCategory = small
      ? decodeHtmlEntities(small[1])
      : decodeHtmlEntities(categoryMatch[1]).split(':')[0];
    category = rawCategory.replace(/\s+/g, ' ').trim();
  }
  if (category) {
    if (!categoryMatchesType(category, type)) return null;
  } else if (kind !== 'imdb') {
    // Title/keyword searches always carry the category cell; an ID search
    // page omits it because the listing is already scoped to that IMDb id.
    return null;
  }

  const imdbMatch = /href="\/imdb-detail\/(tt\d+)\/"/i.exec(segment);
  if (imdbMatch && imdbId && imdbMatch[1].toLowerCase() !== imdbId.toLowerCase()) {
    return null;
  }
  const imdbLinkMatches = Boolean(
    imdbMatch && imdbId && imdbMatch[1].toLowerCase() === imdbId.toLowerCase()
  );
  let trustedTitleMatch = imdbLinkMatches;
  if (kind === 'imdb' && !trustedTitleMatch) {
    // ID-search pages omit the per-row IMDb link because the whole listing
    // is scoped to that IMDb id. Still require identity evidence (matching
    // title tokens or the expected release year ±1) before trusting a row
    // and bypassing the movie title filter; a featured/fallback unrelated row
    // must not be admitted as the requested film.
    const titleEvidence = movieTitleMatchesTitles(releaseTitle, titles);
    const releaseYears = extractYears(releaseTitle);
    const yearEvidence =
      Number.isSafeInteger(expectedYear) &&
      releaseYears.some((year) => Math.abs(year - expectedYear) <= 1);
    if (!titleEvidence && !yearEvidence) return null;
    trustedTitleMatch = true;
  }

  let infoHash = '';
  let trackers = [];
  const magnetMatch = /href="(magnet:\?[^"]+)"/i.exec(segment);
  if (magnetMatch) {
    const magnet = decodeHtmlEntities(magnetMatch[1]);
    const hashMatch = /xt=urn:btih:([0-9a-f]{40})/i.exec(magnet);
    if (hashMatch) infoHash = hashMatch[1].toLowerCase();
    trackers = extractMagnetTrackers(magnet);
  }
  if (!infoHash) {
    const fallbackHash =
      /\/(?:torrent\/|btih:)([0-9a-f]{40})(?:\.torrent)?/i.exec(segment);
    if (fallbackHash) infoHash = fallbackHash[1].toLowerCase();
  }
  if (!validInfoHash(infoHash)) return null;

  let seeders;
  const seedTitleIndex = segment.search(/title="Seeders\/Leechers"/i);
  if (seedTitleIndex >= 0) {
    const seedSection = segment.slice(seedTitleIndex, seedTitleIndex + 400);
    const seedMatch = /<b>\s*([^<]+?)\s*<\/b>/i.exec(seedSection);
    if (seedMatch) seeders = parseTorrentGalaxyCount(seedMatch[1]);
  }
  if (seeders === undefined) {
    const green =
      /<font\b[^>]*color="green"[^>]*>\s*<b>\s*([^<]+?)\s*<\/b>/i.exec(
        segment
      );
    if (green) seeders = parseTorrentGalaxyCount(green[1]);
  }

  let sizeText = '';
  const sizeMatch =
    /<span\b[^>]*\bclass="[^"]*\bbadge\b[^"]*"[^>]*>\s*([\d.,]+)\s*(?:&nbsp;|\s)*(KB|MB|GB|TB)\s*<\/span>/i.exec(
      segment
    );
  if (sizeMatch) {
    sizeText = `${sizeMatch[1]} ${sizeMatch[2].toUpperCase()}`;
  }

  if (type === 'movie' && looksLikeEpisodeRelease(releaseTitle)) return null;

  const candidate = buildCandidate({
    source: 'torrentgalaxy',
    label: 'TorrentGalaxy',
    releaseTitle,
    infoHash,
    seeders,
    sizeText,
    trackers
  });
  if (trustedTitleMatch) candidate.trustedTitleMatch = true;
  if (
    type === 'series' &&
    !releaseMatchesSeries(candidate, titles, season, episode)
  ) {
    return null;
  }
  return candidate;
}

function parseTorrentGalaxyHtml(
  html,
  {
    type,
    imdbId = '',
    kind = 'title',
    titles = [],
    season,
    episode,
    expectedYear
  } = {}
) {
  const value = String(html || '');
  const starts = [];
  ROW_START_REGEX.lastIndex = 0;
  let match;
  while ((match = ROW_START_REGEX.exec(value)) !== null) {
    starts.push({ start: match.index, end: ROW_START_REGEX.lastIndex });
  }
  if (starts.length === 0) return [];
  const candidates = [];
  for (let index = 0; index < starts.length; index += 1) {
    const segment = value.slice(
      starts[index].end,
      index + 1 < starts.length ? starts[index + 1].start : value.length
    );
    const candidate = extractRowCandidates(segment, {
      type,
      imdbId,
      kind,
      titles,
      season,
      episode,
      expectedYear
    });
    if (candidate) candidates.push(candidate);
  }
  return dedupeCandidateList(candidates);
}

function buildTorrentGalaxyQueries({ type, titles, baseId, season, episode }) {
  const queries = [];
  if (type === 'movie') {
    if (baseId) queries.push({ keywords: baseId, kind: 'imdb' });
    for (const title of titles.slice(0, MAX_TITLE_QUERIES)) {
      queries.push({ keywords: `${title} German`, kind: 'title' });
    }
  } else {
    for (const title of titles.slice(0, MAX_TITLE_QUERIES)) {
      queries.push({
        keywords: `${title} S${padTwo(season)}E${padTwo(episode)} German`,
        kind: 'title'
      });
    }
  }
  const seen = new Set();
  return queries.filter((query) => {
    const key = `${query.kind}:${query.keywords.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function createTorrentGalaxyService({
  baseUrl = 'https://torrentgalaxy.one',
  timeoutMs = 8000,
  cacheTtlMs = 300000,
  cacheMaxEntries = 100,
  fetchImpl = globalThis.fetch,
  metadata,
  logger,
  now = Date.now
} = {}) {
  const base = String(baseUrl).replace(/\/+$/, '');

  async function load({ type, id }) {
    const baseId = String(id).split(':')[0];
    const series =
      type === 'series' ? parseSeriesId(id) : { season: undefined, episode: undefined };
    if (type === 'series' && !series) {
      return { streams: [], cacheable: false };
    }
    let titles = [];
    let metadataAvailable = false;
    let expectedYear;
    if (metadata && typeof metadata.getTitleInfo === 'function') {
      const info = await metadata.getTitleInfo({ type, id });
      titles = uniqueTitles(info, MAX_TITLE_QUERIES);
      metadataAvailable = titles.length > 0;
      if (Number.isSafeInteger(info?.year)) expectedYear = info.year;
    }
    if (type === 'series' && titles.length === 0) {
      return { streams: [], cacheable: false };
    }
    if (type === 'movie' && titles.length === 0 && !baseId) {
      return { streams: [], cacheable: false };
    }

    const queries = buildTorrentGalaxyQueries({
      type,
      titles,
      baseId,
      season: series.season,
      episode: series.episode
    });
    if (queries.length === 0) {
      return { streams: [], cacheable: false };
    }

    const fetchQuery = async ({ keywords, kind }) => {
      const url = `${base}/get-posts/?keywords=${encodeURIComponent(keywords)}`;
      const html = await fetchText(url, {
        timeoutMs,
        fetchImpl,
        maxBytes: MAX_TORRENTGALAXY_RESPONSE_BYTES,
        headers: {
          Cookie: 'tgok=1',
          'User-Agent': BROWSER_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml'
        }
      });
      const candidates = parseTorrentGalaxyHtml(html, {
        type,
        imdbId: baseId,
        kind,
        titles,
        season: series.season,
        episode: series.episode,
        expectedYear
      });
      if (candidates.length === 0 && isChallengePage(html)) {
        throw new Error('TorrentGalaxy returned a verification page');
      }
      return candidates;
    };

    const settled = await Promise.allSettled(
      queries.map((query) => fetchQuery(query))
    );
    let succeeded = 0;
    let lastError = null;
    const candidates = [];
    for (const [index, result] of settled.entries()) {
      if (result.status === 'rejected') {
        lastError = result.reason;
        logger?.warn?.('TorrentGalaxy query failed', {
          type,
          id,
          query: queries[index].keywords,
          message: result.reason?.message || String(result.reason)
        });
        continue;
      }
      succeeded += 1;
      candidates.push(...result.value);
    }
    if (succeeded === 0) {
      throw lastError || new Error('TorrentGalaxy queries failed');
    }
    return {
      streams: dedupeCandidateList(candidates),
      cacheable: metadataAvailable && succeeded === queries.length
    };
  }

  return createCachedTitleService({
    name: 'TorrentGalaxy',
    load,
    cacheTtlMs,
    cacheMaxEntries,
    logger,
    now
  });
}

module.exports = {
  MAX_TITLE_QUERIES,
  MAX_TORRENTGALAXY_RESPONSE_BYTES,
  buildTorrentGalaxyQueries,
  categoryMatchesType,
  createTorrentGalaxyService,
  decodeHtmlEntities,
  isChallengePage,
  parseTorrentGalaxyCount,
  parseTorrentGalaxyHtml
};
