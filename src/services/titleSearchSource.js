'use strict';

const { validId, validType } = require('../utils/validation');

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function toNonNegativeInteger(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseSeriesId(id) {
  const parts = String(id || '').split(':');
  if (parts.length < 3) return null;
  const season = toNonNegativeInteger(parts[parts.length - 2]);
  const episode = toNonNegativeInteger(parts[parts.length - 1]);
  if (season === undefined || episode === undefined) return null;
  return { season, episode };
}

function padTwo(value) {
  return String(value).padStart(2, '0');
}

// German-looking aliases are the ones most likely to match a German-dubbed
// release, but Cinemeta orders aliases arbitrarily. Keep the primary title
// first (it drives general results) and move localized aliases ahead of the
// remaining ones so a small query window does not miss them.
const LOCALIZED_TITLE_HINT_REGEX =
  /[äöüß]|\b(?:der|die|das|den|dem|des|und|ein|eine|einen|einem|einer|nicht|kein|keine|im|am|zum|zur|von|mit|für|über|unter|hinter|vor|nach|bei|aus|auf|ist|sind|wird|werden)\b/i;

function localizedTitleScore(title) {
  return LOCALIZED_TITLE_HINT_REGEX.test(String(title || '')) ? 1 : 0;
}

function orderTitlesForQueries(titles, limit = 3) {
  const list = [];
  for (const value of Array.isArray(titles) ? titles : []) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || list.includes(trimmed)) continue;
    list.push(trimmed);
  }
  if (list.length <= 1) return list.slice(0, limit);
  const [primary, ...rest] = list;
  const ordered = rest
    .map((title, index) => ({ title, index, score: localizedTitleScore(title) }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map((entry) => entry.title);
  return [primary, ...ordered].slice(0, limit);
}

function uniqueTitles(info, limit = 3) {
  const titles = [];
  for (const value of Array.isArray(info?.titles) ? info.titles : []) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || titles.includes(trimmed)) continue;
    titles.push(trimmed);
  }
  return orderTitlesForQueries(titles, limit);
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  if (unitIndex === 0) return `${Math.round(value)} B`;
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

function qualityLabel(text) {
  const value = String(text || '');
  const patterns = [
    [/\b(?:2160p|4k|uhd)\b/i, '2160p'],
    [/\b1440p\b/i, '1440p'],
    [/\b1080p\b/i, '1080p'],
    [/\b720p\b/i, '720p'],
    [/\b576p\b/i, '576p'],
    [/\b480p\b/i, '480p'],
    [/\b360p\b/i, '360p']
  ];
  for (const [pattern, label] of patterns) {
    if (pattern.test(value)) return label;
  }
  return null;
}

function buildCandidate({
  source,
  label,
  releaseTitle,
  infoHash,
  seeders,
  sizeText,
  trackers,
  videoSize
}) {
  const release = String(releaseTitle || '').replace(/\s+/g, ' ').trim();
  const quality = qualityLabel(release);
  const name = quality ? `${label}\n${quality}` : label;
  const metadata = [];
  if (Number.isFinite(seeders) && seeders >= 0) {
    metadata.push(`👤 ${Math.trunc(seeders)}`);
  }
  const size = String(sizeText || '').trim();
  if (size) metadata.push(`💾 ${size}`);
  const title = metadata.length > 0 ? `${release}\n${metadata.join(' ')}` : release;

  const behaviorHints = {};
  if (Number.isFinite(videoSize) && videoSize > 0) {
    behaviorHints.videoSize = Math.trunc(videoSize);
  }
  const candidate = {
    name,
    title,
    infoHash,
    behaviorHints,
    source
  };
  if (Array.isArray(trackers) && trackers.length > 0) {
    candidate.trackers = trackers;
  }
  return candidate;
}

function looksLikeEpisodeRelease(title) {
  const value = String(title || '');
  return (
    /(?:^|[^a-z0-9])s\d{1,2}[\s._-]*e\d{1,3}(?![0-9])/i.test(value) ||
    /(?:^|[^a-z0-9])\d{1,2}x\d{1,2}(?![0-9])/i.test(value) ||
    /\[cap\.?\s*\d+\]/i.test(value)
  );
}

function hasEpisodeMarker(title, season, episode) {
  const value = String(title || '');
  const pattern = /(?:^|[^a-z0-9])s(\d{1,2})[\s._-]*e(\d{1,3})(?![0-9])/gi;
  const matches = [...value.matchAll(pattern)];
  if (matches.length !== 1) return false;
  const match = matches[0];
  if (Number(match[1]) !== season || Number(match[2]) !== episode) return false;
  const endIndex = match.index + match[0].length;
  // Reject multi-episode packs/ranges such as S01E01E02, S01E01-E02,
  // S01E01.E02, S01E01-02 and S01E01-S01E02: without a filename hint
  // TorrServer would select one file from the pack and could play the wrong
  // episode. A normal title tag like "S01E01 - 1080p" does not match the
  // numeric-range branch because 1080p is not a short standalone number.
  if (
    /^\s*(?:(?:[-._]\s*)?(?:e\d{1,3}|s\d{1,2}[\s._-]*e\d{1,3})(?![0-9])|[-._]\s*\d{1,3}(?![0-9a-z]))/i.test(
      value.slice(endIndex)
    )
  ) {
    return false;
  }
  return true;
}

const RELEASE_BOUNDARY_REGEX =
  /^(?:\d{3,4}p|4k|uhd|hdr(?:10\+?)?|dv|dolby|remux|bluray|bdremux|bdrip|brrip|web|webrip|hdtv|hdtvrip|dvdrip|dvd|xvid|divx|x264|x265|h264|hevc|av1|\d{1,2}bit|aac\d*|ac3|eac3|ddp\d*|dd\d*|dts|truehd|atmos|flac|opus|dual|multi|subbed|subs?|german|deutsch|english|eng|ger|french|fra|fre|italian|ita|spanish|spa|portuguese|por|russian|rus|japanese|jpn|korean|kor|chinese|chi|complete|repack|proper|internal|extended|unrated|directors?|cut|s\d{1,2}(?:e\d{1,3})?|season|episode|e\d{1,3})$/i;
const RELEASE_YEAR_REGEX = /^(?:18|19|20)\d{2}$/;
const TITLE_STOPWORDS = new Set([
  'a',
  'an',
  'and',
  'at',
  'by',
  'das',
  'de',
  'der',
  'des',
  'die',
  'du',
  'el',
  'en',
  'et',
  'for',
  'from',
  'in',
  'la',
  'le',
  'les',
  'of',
  'on',
  'the',
  'to',
  'un',
  'una',
  'und',
  'une',
  'with'
]);

function normalizedTitleTokens(value) {
  const normalized = String(value || '')
    .replace(/^\s*(?:(?:\[[^\]]*\]|\([^)]*\))\s*)+/, '')
    .replace(/\.(?:mkv|mp4|avi|mov|webm|m4v|ts|m2ts|mpg|mpeg|wmv)$/i, '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return normalized.match(/[\p{L}\p{N}]+/gu) || [];
}

function movieTitleMatchesTitles(releaseTitle, titles) {
  const releaseTokens = new Set(normalizedTitleTokens(releaseTitle));
  if (releaseTokens.size === 0) return false;
  return (Array.isArray(titles) ? titles : []).some((title) => {
    const expected = normalizedTitleTokens(title);
    const meaningful = expected.filter((token) => !TITLE_STOPWORDS.has(token));
    const required = meaningful.length > 0 ? meaningful : expected;
    return (
      required.length > 0 &&
      required.every((token) => releaseTokens.has(token))
    );
  });
}

function releaseMatchesSeries(candidate, titles, season, episode) {
  const releaseTitle = String(candidate.title || '').split(/\r?\n/)[0];
  if (!hasEpisodeMarker(releaseTitle, season, episode)) return false;
  const releaseTokens = normalizedTitleTokens(releaseTitle);
  if (releaseTokens.length === 0) return false;
  return (Array.isArray(titles) ? titles : []).some((title) => {
    const expected = normalizedTitleTokens(title);
    if (expected.length === 0 || releaseTokens.length <= expected.length) {
      return false;
    }
    for (let index = 0; index < expected.length; index += 1) {
      if (releaseTokens[index] !== expected[index]) return false;
    }
    const afterTitle = releaseTokens[expected.length];
    return (
      RELEASE_YEAR_REGEX.test(afterTitle) ||
      RELEASE_BOUNDARY_REGEX.test(afterTitle)
    );
  });
}

function dedupeCandidateList(candidates) {
  const result = [];
  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const release = String(candidate.title || '').split(/\r?\n/)[0].toLowerCase();
    const key = `${candidate.infoHash}\u0000${release}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
  }
  return result;
}

const DEFAULT_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_INFLIGHT = 16;

function createCachedTitleService({
  name,
  load,
  cacheTtlMs = 300000,
  cacheMaxEntries = 100,
  cacheMaxBytes = DEFAULT_CACHE_MAX_BYTES,
  maxInflight = DEFAULT_MAX_INFLIGHT,
  logger,
  now = Date.now
}) {
  const cache = new Map();
  const inflight = new Map();
  let cacheBytes = 0;

  function estimateBytes(streams) {
    try {
      return Buffer.byteLength(JSON.stringify(streams), 'utf8');
    } catch {
      return Infinity;
    }
  }

  function deleteCacheEntry(key) {
    const entry = cache.get(key);
    if (!entry) return;
    cache.delete(key);
    cacheBytes -= entry.sizeBytes;
    if (cacheBytes < 0) cacheBytes = 0;
  }

  function cacheGet(key) {
    if (!(cacheTtlMs > 0)) return undefined;
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now()) {
      deleteCacheEntry(key);
      return undefined;
    }
    // Refresh recency for bounded-LRU eviction without changing byte count.
    cache.delete(key);
    cache.set(key, entry);
    return entry.streams;
  }

  function cacheSet(key, streams) {
    if (!(cacheTtlMs > 0)) return;
    const sizeBytes = estimateBytes(streams);
    if (!Number.isFinite(sizeBytes) || sizeBytes > cacheMaxBytes) return;
    deleteCacheEntry(key);
    while (
      cache.size > 0 &&
      (cache.size >= cacheMaxEntries || cacheBytes + sizeBytes > cacheMaxBytes)
    ) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      deleteCacheEntry(oldestKey);
    }
    cache.set(key, {
      streams,
      sizeBytes,
      expiresAt: now() + cacheTtlMs
    });
    cacheBytes += sizeBytes;
  }

  async function getStreams({ type, id } = {}) {
    if (!validType(type) || !validId(id)) return [];
    const key = `${type}:${id}`;
    const cached = cacheGet(key);
    if (cached !== undefined) {
      logger?.debug?.(`${name} cache hit`, { type, id });
      return cached;
    }
    const pending = inflight.get(key);
    if (pending) return pending;
    if (inflight.size >= maxInflight) {
      logger?.warn?.(`${name} concurrency limit reached`, { type, id });
      return [];
    }
    const request = Promise.resolve()
      .then(() => load({ type, id }))
      .then((result) => {
        const wrapped =
          result && typeof result === 'object' && !Array.isArray(result);
        const normalized = Array.isArray(result)
          ? result
          : wrapped && Array.isArray(result.streams)
            ? result.streams
            : [];
        const cacheable = !(wrapped && result.cacheable === false);
        if (cacheable) cacheSet(key, normalized);
        logger?.info?.(`fetch${name}Streams response`, {
          type,
          id,
          count: normalized.length,
          cacheable
        });
        return normalized;
      });
    inflight.set(key, request);
    const cleanup = () => {
      if (inflight.get(key) === request) inflight.delete(key);
    };
    request.then(cleanup, cleanup);
    return request;
  }

  return { getStreams };
}

module.exports = {
  BROWSER_USER_AGENT,
  buildCandidate,
  createCachedTitleService,
  dedupeCandidateList,
  formatBytes,
  hasEpisodeMarker,
  localizedTitleScore,
  looksLikeEpisodeRelease,
  movieTitleMatchesTitles,
  normalizedTitleTokens,
  orderTitlesForQueries,
  padTwo,
  parseSeriesId,
  qualityLabel,
  releaseMatchesSeries,
  uniqueTitles
};
