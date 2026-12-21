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

function uniqueTitles(info, limit = 3) {
  const titles = [];
  for (const value of Array.isArray(info?.titles) ? info.titles : []) {
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || titles.includes(trimmed)) continue;
    titles.push(trimmed);
    if (titles.length >= limit) break;
  }
  return titles;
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
  for (const match of value.matchAll(pattern)) {
    if (Number(match[1]) !== season || Number(match[2]) !== episode) continue;
    const endIndex = match.index + match[0].length;
    // Reject multi-episode packs such as S01E01E02: TorrServer would select
    // one file from the pack and could play a different episode.
    if (/^\s*e\d{1,3}(?![0-9])/i.test(value.slice(endIndex))) continue;
    return true;
  }
  return false;
}

const RELEASE_BOUNDARY_REGEX =
  /^(?:\d{3,4}p|4k|uhd|hdr(?:10\+?)?|dv|dolby|remux|bluray|bdremux|bdrip|brrip|web|webrip|hdtv|hdtvrip|dvdrip|dvd|xvid|divx|x264|x265|h264|hevc|av1|\d{1,2}bit|aac\d*|ac3|eac3|ddp\d*|dd\d*|dts|truehd|atmos|flac|opus|dual|multi|subbed|subs?|german|deutsch|english|eng|ger|french|fra|fre|italian|ita|spanish|spa|portuguese|por|russian|rus|japanese|jpn|korean|kor|chinese|chi|complete|repack|proper|internal|extended|unrated|directors?|cut|s\d{1,2}(?:e\d{1,3})?|season|episode|e\d{1,3})$/i;
const RELEASE_YEAR_REGEX = /^(?:18|19|20)\d{2}$/;

function strictTitlePrefixTokens(value) {
  const cleaned = String(value || '')
    .replace(/^\s*(?:(?:\[[^\]]*\]|\([^)]*\))\s*)+/, '')
    .replace(/\.(?:mkv|mp4|avi|mov|webm|m4v|ts|m2ts|mpg|mpeg|wmv)$/i, '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const tokens = [];
  for (const token of cleaned.match(/[\p{L}\p{N}]+/gu) || []) {
    if (
      tokens.length > 0 &&
      (RELEASE_YEAR_REGEX.test(token) || RELEASE_BOUNDARY_REGEX.test(token))
    ) {
      break;
    }
    tokens.push(token);
  }
  return tokens;
}

function releaseMatchesSeries(candidate, titles, season, episode) {
  const releaseTitle = String(candidate.title || '').split(/\r?\n/)[0];
  if (!hasEpisodeMarker(releaseTitle, season, episode)) return false;
  const candidateTokens = strictTitlePrefixTokens(releaseTitle);
  if (candidateTokens.length === 0) return false;
  const candidateKey = candidateTokens.join(' ');
  return titles.some(
    (title) =>
      strictTitlePrefixTokens(title).join(' ') === candidateKey
  );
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

function createCachedTitleService({
  name,
  load,
  cacheTtlMs = 300000,
  cacheMaxEntries = 100,
  logger,
  now = Date.now
}) {
  const cache = new Map();
  const inflight = new Map();

  function cacheGet(key) {
    if (!(cacheTtlMs > 0)) return undefined;
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now()) {
      cache.delete(key);
      return undefined;
    }
    cache.delete(key);
    cache.set(key, entry);
    return entry.streams;
  }

  function cacheSet(key, streams) {
    if (!(cacheTtlMs > 0)) return;
    if (cache.has(key)) cache.delete(key);
    while (cache.size > 0 && cache.size >= cacheMaxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
    cache.set(key, { streams, expiresAt: now() + cacheTtlMs });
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
    const request = Promise.resolve()
      .then(() => load({ type, id }))
      .then((streams) => {
        const normalized = Array.isArray(streams) ? streams : [];
        cacheSet(key, normalized);
        logger?.info?.(`fetch${name}Streams response`, {
          type,
          id,
          count: normalized.length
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
  looksLikeEpisodeRelease,
  padTwo,
  parseSeriesId,
  qualityLabel,
  releaseMatchesSeries,
  uniqueTitles
};
