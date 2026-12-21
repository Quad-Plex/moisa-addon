'use strict';

const { fetchJson } = require('../utils/http');
const { validInfoHash } = require('../utils/validation');
const { extractMagnetTrackers } = require('../utils/trackers');
const {
  BROWSER_USER_AGENT,
  buildCandidate,
  createCachedTitleService,
  dedupeCandidateList,
  formatBytes,
  looksLikeEpisodeRelease,
  padTwo,
  parseSeriesId,
  releaseMatchesSeries,
  uniqueTitles
} = require('./titleSearchSource');

// Knaben indexes both movie and TV categories under these IDs. The API's
// numeric mapping does not match its display wording consistently, so request
// all video categories and filter locally by the `category` label.
const KNABEN_VIDEO_CATEGORIES = Object.freeze([
  3000000, 3001000, 3002000, 3003000, 3004000, 3005000, 3006000, 3007000,
  2000000, 2001000, 2002000, 2003000, 2004000, 2005000, 2006000, 2007000
]);
const KNABEN_RESULT_LIMIT = 100;
const MAX_KNABEN_RESPONSE_BYTES = 4 * 1024 * 1024;

function categoryMatchesType(category, type) {
  const value = typeof category === 'string' ? category.trim() : '';
  if (type === 'movie') return /^movies?\b/i.test(value);
  if (type === 'series') return /^tv\b/i.test(value);
  return false;
}

function nonNegativeNumber(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function buildKnabenQueries({ type, titles, season, episode }) {
  const queries = [];
  const seen = new Set();
  for (const title of titles) {
    const query =
      type === 'series'
        ? `${title} S${padTwo(season)}E${padTwo(episode)}`
        : title;
    if (seen.has(query)) continue;
    seen.add(query);
    queries.push(query);
  }
  return queries;
}

function normalizeKnabenHits(hits, { type, titles, season, episode }) {
  const candidates = [];
  for (const hit of Array.isArray(hits) ? hits : []) {
    if (!hit || typeof hit !== 'object') continue;
    if (!categoryMatchesType(hit.category, type)) continue;
    const infoHash =
      typeof hit.hash === 'string' ? hit.hash.trim().toLowerCase() : '';
    if (!validInfoHash(infoHash)) continue;
    const releaseTitle =
      typeof hit.title === 'string' ? hit.title.trim() : '';
    if (!releaseTitle) continue;
    const bytes = nonNegativeNumber(hit.bytes) || 0;
    const seeders =
      nonNegativeNumber(hit.liveSeeders) ?? nonNegativeNumber(hit.seeders);
    const candidate = buildCandidate({
      source: 'knaben',
      label: 'Knaben',
      releaseTitle,
      infoHash,
      seeders,
      sizeText: bytes > 0 ? formatBytes(bytes) : '',
      trackers:
        typeof hit.magnetUrl === 'string'
          ? extractMagnetTrackers(hit.magnetUrl)
          : [],
      videoSize: bytes
    });
    if (type === 'movie') {
      if (looksLikeEpisodeRelease(releaseTitle)) continue;
    } else if (!releaseMatchesSeries(candidate, titles, season, episode)) {
      continue;
    }
    candidates.push(candidate);
  }
  return dedupeCandidateList(candidates);
}

function createKnabenService({
  baseUrl = 'https://api.knaben.org',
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
    if (!metadata || typeof metadata.getTitleInfo !== 'function') {
      return { streams: [], cacheable: false };
    }
    const series =
      type === 'series' ? parseSeriesId(id) : { season: undefined, episode: undefined };
    if (type === 'series' && !series) {
      return { streams: [], cacheable: false };
    }
    const info = await metadata.getTitleInfo({ type, id });
    const titles = uniqueTitles(info, 3);
    if (titles.length === 0) {
      return { streams: [], cacheable: false };
    }

    const queries = buildKnabenQueries({
      type,
      titles,
      season: series.season,
      episode: series.episode
    });
    const fetchQuery = async (query) => {
      const params = new URLSearchParams({
        q: query,
        sf: 'title',
        o: 'seeders',
        d: 'desc',
        s: String(KNABEN_RESULT_LIMIT),
        c: KNABEN_VIDEO_CATEGORIES.join(',')
      });
      const url = `${base}/v2/search?${params.toString()}`;
      const data = await fetchJson(url, {
        timeoutMs,
        fetchImpl,
        maxBytes: MAX_KNABEN_RESPONSE_BYTES,
        headers: { 'User-Agent': BROWSER_USER_AGENT }
      });
      if (!data || !Array.isArray(data.hits)) {
        throw new Error('Knaben response missing hits array');
      }
      return data.hits;
    };

    const settled = await Promise.allSettled(queries.map(fetchQuery));
    let succeeded = 0;
    let lastError = null;
    const candidates = [];
    for (const [index, result] of settled.entries()) {
      if (result.status === 'rejected') {
        lastError = result.reason;
        logger?.warn?.('Knaben query failed', {
          type,
          id,
          query: queries[index],
          message: result.reason?.message || String(result.reason)
        });
        continue;
      }
      succeeded += 1;
      candidates.push(
        ...normalizeKnabenHits(result.value, {
          type,
          titles,
          season: series.season,
          episode: series.episode
        })
      );
    }
    if (succeeded === 0) {
      throw lastError || new Error('Knaben queries failed');
    }
    return {
      streams: dedupeCandidateList(candidates),
      cacheable: succeeded === queries.length
    };
  }

  return createCachedTitleService({
    name: 'Knaben',
    load,
    cacheTtlMs,
    cacheMaxEntries,
    logger,
    now
  });
}

module.exports = {
  KNABEN_RESULT_LIMIT,
  KNABEN_VIDEO_CATEGORIES,
  buildKnabenQueries,
  categoryMatchesType,
  createKnabenService,
  normalizeKnabenHits
};
