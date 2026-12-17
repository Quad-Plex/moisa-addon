'use strict';

const { validInfoHash } = require('../utils/validation');

const MAX_MERGED_CACHE_ENTRIES = 50;
const MAX_MERGED_CACHE_BYTES = 8 * 1024 * 1024;
const DEFAULT_SOURCE_GRACE_MS = 2000;
const DEFAULT_FAILURE_COOLDOWN_MS = 30 * 1000;
const DEFAULT_OPTIONAL_FALLBACK_TIMEOUT_MS = 30 * 1000;
const EMPTY_STREAMS = Object.freeze([]);
const VIDEO_EXTENSION_REGEX = /\.(mkv|mp4|avi|mov|webm|m4v|ts|m2ts|mpg|mpeg|wmv)$/i;

function toNonNegativeInteger(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'string' && !/^\d+$/.test(value.trim())) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function normalizeFileKey(candidate) {
  const raw =
    candidate &&
    candidate.behaviorHints &&
    typeof candidate.behaviorHints.filename === 'string'
      ? candidate.behaviorHints.filename.trim()
      : '';
  if (!raw) return null;
  const normalized = raw.replace(/\\/g, '/').normalize('NFKC').trim();
  const segments = [];
  for (const segment of normalized.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length > 0) segments.pop();
      continue;
    }
    segments.push(segment);
  }
  if (segments.length > 0) {
    segments[segments.length - 1] = segments[segments.length - 1].replace(
      VIDEO_EXTENSION_REGEX,
      ''
    );
  }
  const cleaned = [];
  for (const [index, segment] of segments.entries()) {
    const value = segment
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
    if (value) {
      cleaned.push(value);
    } else if (index === segments.length - 1) {
      // Preserve a punctuation-only basename instead of collapsing the key to
      // its parent directory (or an empty string).
      cleaned.push(`raw:${segment.toLowerCase()}`);
    }
  }
  if (cleaned.length > 0) return cleaned.join('/');
  // A filename hint was present but had no letters/digits after cleanup; keep
  // it distinct and non-empty rather than treating it like no hint.
  return `raw:${normalized.toLowerCase()}`;
}

function hasDirectory(key) {
  return key.includes('/');
}

function basenameOfKey(key) {
  const slash = key.lastIndexOf('/');
  return slash >= 0 ? key.slice(slash + 1) : key;
}

function fileKeysMatch(left, right) {
  if (left === right) return true;
  // One source supplied only a basename while the other supplied a path for
  // the same file; treat those as the same entry. Two different paths with the
  // same basename (CD1/Movie vs CD2/Movie) stay distinct.
  return (
    hasDirectory(left) !== hasDirectory(right) &&
    basenameOfKey(left) === basenameOfKey(right)
  );
}

function hashOf(candidate) {
  if (!candidate || typeof candidate !== 'object') return '';
  const raw =
    typeof candidate.infoHash === 'string'
      ? candidate.infoHash.trim().toLowerCase()
      : '';
  return validInfoHash(raw) ? raw : '';
}

function mergeFilenameHints(primary, donor) {
  const primaryHints =
    primary.behaviorHints && typeof primary.behaviorHints === 'object'
      ? primary.behaviorHints
      : {};
  const donorHints =
    donor.behaviorHints && typeof donor.behaviorHints === 'object'
      ? donor.behaviorHints
      : {};
  const behaviorHints = { ...primaryHints };
  if (
    typeof donorHints.filename === 'string' &&
    !(typeof behaviorHints.filename === 'string' && behaviorHints.filename.trim())
  ) {
    behaviorHints.filename = donorHints.filename;
  }
  if (
    Number.isFinite(donorHints.videoSize) &&
    donorHints.videoSize > 0 &&
    !(Number.isFinite(behaviorHints.videoSize) && behaviorHints.videoSize > 0)
  ) {
    behaviorHints.videoSize = donorHints.videoSize;
  }
  const merged = { ...primary, behaviorHints };
  const donorFileIdx = toNonNegativeInteger(donor.fileIdx);
  if (toNonNegativeInteger(merged.fileIdx) === undefined && donorFileIdx !== undefined) {
    merged.fileIdx = donorFileIdx;
  }
  return merged;
}

/**
 * Merge streams from multiple sources. Duplicate torrents (same infoHash and
 * same normalized filename/path) are collapsed keeping the first source's
 * record (Torrentio is passed first). Streams for different files of the same
 * multi-file torrent are preserved. Invalid/missing infoHash rows are left for
 * the existing validation/selection layer to report.
 */
function dedupeStreamCandidates(candidates) {
  const streams = [];
  const seen = new Map();
  let dedupedCount = 0;

  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const hash = hashOf(candidate);
    if (!hash) {
      streams.push(candidate);
      continue;
    }
    const fileKey = normalizeFileKey(candidate);
    const existing = seen.get(hash);
    if (!existing) {
      const index = streams.length;
      seen.set(hash, {
        index,
        candidate,
        keys: new Set(fileKey === null ? [] : [fileKey]),
        hadEmpty: fileKey === null
      });
      streams.push(candidate);
      continue;
    }

    if (fileKey === null) {
      dedupedCount += 1;
      continue;
    }
    if (existing.hadEmpty) {
      // Keep the first source's preferred metadata/language evidence and only
      // add the more specific filename/size hints from the duplicate.
      const merged = mergeFilenameHints(existing.candidate, candidate);
      streams[existing.index] = merged;
      existing.candidate = merged;
      existing.hadEmpty = false;
      existing.keys.add(fileKey);
      dedupedCount += 1;
      continue;
    }
    if ([...existing.keys].some((key) => fileKeysMatch(key, fileKey))) {
      dedupedCount += 1;
      continue;
    }
    // Same torrent, different file (e.g. multi-episode/CD1-CD2 pack) -> keep.
    existing.keys.add(fileKey);
    streams.push(candidate);
  }

  return { streams, dedupedCount };
}

function sanitizeYearText(text) {
  return String(text || '')
    .replace(/\b\d{3,4}\s*[xX×*]\s*\d{3,4}[pi]?/gi, ' ')
    .replace(/\b(?:bt|rec)\.?\s*2020\b/gi, ' ');
}

function extractYears(text) {
  const years = new Set();
  const sanitized = sanitizeYearText(text);
  const regex = /(?:^|[^\d])((?:18|19|20)\d{2})(?![xX×*]\d)(?=[^\d]|$)/g;
  for (const match of sanitized.matchAll(regex)) {
    years.add(Number(match[1]));
  }
  return [...years];
}

/**
 * Drop Comet candidates whose explicit release year contradicts the expected
 * movie year (±1 year tolerance for festival/release-date differences).
 * Years belonging to the movie title (e.g. "1917", "2001: A Space Odyssey")
 * are ignored via titleYears, as are resolution and color-space tokens.
 * Candidates without an explicit year are kept; Torrentio candidates are
 * trusted as-is. Missing expected year disables filtering (fail-open).
 */
function filterCometByYear(candidates, expectedYear, titleYears = []) {
  if (
    !Number.isSafeInteger(expectedYear) ||
    expectedYear < 1800 ||
    expectedYear > 2200
  ) {
    return { streams: candidates, yearFilteredCount: 0 };
  }
  const ignoredTitleYears = new Set(
    (Array.isArray(titleYears) ? titleYears : []).filter((year) =>
      Number.isSafeInteger(year)
    )
  );
  const streams = [];
  let yearFilteredCount = 0;
  for (const candidate of candidates) {
    if (candidate && candidate.source === 'comet') {
      const text = [
        candidate.name,
        candidate.title,
        candidate.behaviorHints && candidate.behaviorHints.filename
      ]
        .filter((value) => typeof value === 'string')
        .join('\n');
      const years = extractYears(text).filter(
        (year) => !ignoredTitleYears.has(year)
      );
      if (
        years.length > 0 &&
        !years.some((year) => Math.abs(year - expectedYear) <= 1)
      ) {
        yearFilteredCount += 1;
        continue;
      }
    }
    streams.push(candidate);
  }
  return { streams, yearFilteredCount };
}

function createStreamSources({
  sources = [],
  metadata = null,
  logger,
  now = Date.now,
  sourceGraceMs = DEFAULT_SOURCE_GRACE_MS,
  failureCooldownMs = DEFAULT_FAILURE_COOLDOWN_MS
}) {
  const mergedCache = new Map();
  const sourceCooldowns = new Map();
  const arrayTokens = new WeakMap();
  let nextArrayToken = 1;
  let mergedCacheBytes = 0;

  const sourceList = Array.isArray(sources)
    ? sources.filter(
        (source) => source && typeof source.name === 'string' && source.service
      )
    : [];
  const graceMs =
    Number.isFinite(sourceGraceMs) && sourceGraceMs >= 0
      ? sourceGraceMs
      : DEFAULT_SOURCE_GRACE_MS;
  const cooldownMs =
    Number.isFinite(failureCooldownMs) && failureCooldownMs >= 0
      ? failureCooldownMs
      : DEFAULT_FAILURE_COOLDOWN_MS;
  const hasCometSource = sourceList.some(
    (source) => source.name.toLowerCase() === 'comet'
  );

  function tokenOf(array) {
    if (!array || typeof array !== 'object') return 0;
    let token = arrayTokens.get(array);
    if (!token) {
      token = nextArrayToken;
      nextArrayToken += 1;
      arrayTokens.set(array, token);
    }
    return token;
  }

  function estimateBytes(value) {
    try {
      return Buffer.byteLength(JSON.stringify(value), 'utf8');
    } catch {
      return Infinity;
    }
  }

  function deleteMergedEntry(key) {
    const entry = mergedCache.get(key);
    if (!entry) return;
    mergedCache.delete(key);
    mergedCacheBytes -= entry.sizeBytes;
    if (mergedCacheBytes < 0) mergedCacheBytes = 0;
  }

  function rememberMerged(key, entry) {
    if (entry.sizeBytes > MAX_MERGED_CACHE_BYTES) {
      deleteMergedEntry(key);
      logger?.debug?.('Merged stream result too large to cache', {
        sizeBytes: entry.sizeBytes,
        maxBytes: MAX_MERGED_CACHE_BYTES
      });
      return;
    }
    deleteMergedEntry(key);
    while (
      mergedCache.size > 0 &&
      (mergedCache.size >= MAX_MERGED_CACHE_ENTRIES ||
        mergedCacheBytes + entry.sizeBytes > MAX_MERGED_CACHE_BYTES)
    ) {
      const oldestKey = mergedCache.keys().next().value;
      if (oldestKey === undefined) break;
      deleteMergedEntry(oldestKey);
    }
    mergedCache.set(key, entry);
    mergedCacheBytes += entry.sizeBytes;
  }

  async function waitUntil(entries, deadline) {
    const pending = entries.filter(
      (entry) => entry && entry.result === undefined && entry.promise
    );
    if (pending.length === 0) return;
    const remaining = deadline - now();
    if (remaining <= 0) return;
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(finish, remaining);
      Promise.all(pending.map((entry) => entry.promise)).then(() => {
        if (!settled) clearTimeout(timer);
        finish();
      });
    });
  }

  async function getStreams({ type, id }) {
    if (sourceList.length === 0) return [];
    const key = `${type}:${id}`;
    const current = now();

    const metadataEntry =
      metadata && hasCometSource && type === 'movie'
        ? { result: undefined, promise: null }
        : null;
    if (metadataEntry) {
      metadataEntry.promise = Promise.resolve()
        .then(() => metadata.getTitleInfo({ type, id }))
        .then(
          (value) => {
            metadataEntry.result = { status: 'fulfilled', value };
          },
          (reason) => {
            metadataEntry.result = { status: 'rejected', reason };
          }
        );
    }

    const entries = sourceList.map((source) => {
      const cooldownUntil = sourceCooldowns.get(source.name) || 0;
      if (cooldownUntil > current) {
        logger?.debug?.('Skipping stream source during failure cooldown', {
          type,
          id,
          source: source.name,
          remainingMs: cooldownUntil - current
        });
        return {
          source,
          result: { status: 'skipped' },
          promise: null
        };
      }
      const entry = { source, result: undefined, promise: null };
      entry.promise = Promise.resolve()
        .then(() => source.service.getStreams({ type, id }))
        .then(
          (value) => {
            if (Array.isArray(value)) {
              sourceCooldowns.delete(source.name);
              entry.result = { status: 'fulfilled', value };
            } else {
              sourceCooldowns.set(source.name, now() + cooldownMs);
              entry.result = { status: 'invalid' };
              logger?.warn?.(`${source.name} source returned invalid data`, {
                type,
                id
              });
            }
          },
          (reason) => {
            sourceCooldowns.set(source.name, now() + cooldownMs);
            entry.result = { status: 'rejected', reason };
            logger?.warn?.(`${source.name} source failed`, {
              type,
              id,
              message: reason?.message || String(reason)
            });
          }
        );
      return entry;
    });

    const primary = entries.filter((entry) => !entry.source.optional);
    const optional = entries.filter((entry) => entry.source.optional);
    await Promise.all(primary.map((entry) => entry.promise || Promise.resolve()));
    const primaryProduced = primary.some(
      (entry) => entry.result && entry.result.status === 'fulfilled'
    );
    // Grace is measured from when primary sources settle, not from request
    // start. If no primary source succeeded, give optional sources their own
    // configured timeout so Comet can still serve as a fallback.
    const postPrimaryDeadline = now() + graceMs;
    let optionalDeadline = postPrimaryDeadline;
    if (!primaryProduced) {
      const sourceTimeouts = optional
        .map((entry) => Number(entry.source.timeoutMs))
        .filter((value) => Number.isFinite(value) && value > 0);
      const fallbackTimeout = sourceTimeouts.length > 0
        ? Math.max(...sourceTimeouts)
        : DEFAULT_OPTIONAL_FALLBACK_TIMEOUT_MS;
      optionalDeadline = now() + fallbackTimeout + 100;
    }
    await waitUntil(optional, optionalDeadline);

    let fulfilledCount = 0;
    const arrays = [];
    const counts = {};
    let cometProduced = false;
    for (const entry of entries) {
      const result = entry.result;
      const source = entry.source;
      if (result && result.status === 'fulfilled') {
        arrays.push(result.value);
        counts[source.name] = result.value.length;
        fulfilledCount += 1;
        if (
          result.value.some(
            (candidate) => candidate && candidate.source === 'comet'
          )
        ) {
          cometProduced = true;
        }
      } else {
        arrays.push(EMPTY_STREAMS);
        counts[source.name] = 0;
      }
    }
    if (fulfilledCount === 0) {
      throw new Error('All stream sources failed');
    }

    let expectedYear = null;
    let expectedTitleYears = [];
    if (metadataEntry) {
      if (cometProduced) {
        await waitUntil([metadataEntry], postPrimaryDeadline);
      }
      const metaResult = metadataEntry.result;
      if (
        metaResult &&
        metaResult.status === 'fulfilled' &&
        metaResult.value &&
        typeof metaResult.value === 'object'
      ) {
        expectedYear = Number.isSafeInteger(metaResult.value.year)
          ? metaResult.value.year
          : null;
        expectedTitleYears = extractYears(metaResult.value.name);
      }
    }

    const tokens = arrays.map((array) =>
      array === EMPTY_STREAMS ? 0 : tokenOf(array)
    );
    const metaKey = `${expectedYear === null ? '' : expectedYear}:${expectedTitleYears.join(',')}`;
    const previous = mergedCache.get(key);
    if (
      previous &&
      previous.tokens.length === tokens.length &&
      previous.tokens.every((token, index) => token === tokens[index]) &&
      previous.metaKey === metaKey
    ) {
      mergedCache.delete(key);
      mergedCache.set(key, previous);
      logger?.debug?.('Stream sources merged cache hit', { type, id });
      return previous.merged;
    }

    const rawMerged = arrays.flat();
    const { streams: unique, dedupedCount } = dedupeStreamCandidates(rawMerged);
    const { streams: merged, yearFilteredCount } = filterCometByYear(
      unique,
      expectedYear,
      expectedTitleYears
    );
    rememberMerged(key, {
      tokens,
      metaKey,
      merged,
      sizeBytes: estimateBytes(merged)
    });
    logger?.info?.('Stream sources merged', {
      type,
      id,
      sources: counts,
      rawCount: rawMerged.length,
      dedupedCount,
      yearFilteredCount,
      expectedYear,
      mergedCount: merged.length
    });
    return merged;
  }

  return {
    getStreams
  };
}

module.exports = {
  createStreamSources,
  dedupeStreamCandidates,
  extractYears,
  filterCometByYear,
  normalizeFileKey
};
