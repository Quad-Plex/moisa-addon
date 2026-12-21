'use strict';

const { validInfoHash } = require('../utils/validation');
const { detectAudioLanguages } = require('./streamSelector');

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
  const merged = mergeTrackerFields(
    { ...primary, behaviorHints },
    donor
  );
  const donorFileIdx = toNonNegativeInteger(donor.fileIdx);
  if (toNonNegativeInteger(merged.fileIdx) === undefined && donorFileIdx !== undefined) {
    merged.fileIdx = donorFileIdx;
  }
  return merged;
}

function mergeTrackerFields(primary, donor) {
  if (!primary || typeof primary !== 'object' || !donor) return primary;
  const merged = { ...primary };
  if (
    Array.isArray(primary.trackers) ||
    Array.isArray(donor.trackers)
  ) {
    merged.trackers = [
      ...new Set([
        ...(Array.isArray(primary.trackers) ? primary.trackers : []),
        ...(Array.isArray(donor.trackers) ? donor.trackers : [])
      ])
    ];
  }
  if (Array.isArray(primary.sources) || Array.isArray(donor.sources)) {
    merged.sources = [
      ...new Set([
        ...(Array.isArray(primary.sources) ? primary.sources : []),
        ...(Array.isArray(donor.sources) ? donor.sources : [])
      ])
    ];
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
  // Map infoHash -> array of entries (one per distinct file of a multi-file
  // torrent) so duplicate trackers are merged onto the matching file instead
  // of the first file of that hash.
  const seen = new Map();
  let dedupedCount = 0;

  const sourceOf = (candidate) =>
    typeof candidate?.source === 'string'
      ? candidate.source.toLowerCase()
      : '';

  const addEntry = (hash, candidate, fileKey) => {
    const index = streams.length;
    const entry = {
      index,
      candidate,
      keys: new Set(fileKey === null ? [] : [fileKey]),
      hadEmpty: fileKey === null,
      source: sourceOf(candidate)
    };
    streams.push(candidate);
    const entries = seen.get(hash);
    if (entries) entries.push(entry);
    else seen.set(hash, [entry]);
    return entry;
  };

  const mergeIntoCandidate = (
    entry,
    candidate,
    { includeHints = false } = {}
  ) => {
    let merged = entry.candidate;
    if (includeHints) merged = mergeFilenameHints(merged, candidate);
    if (Array.isArray(candidate.trackers) || Array.isArray(candidate.sources)) {
      merged = mergeTrackerFields(merged, candidate);
    }
    if (candidate.trustedTitleMatch === true && merged.trustedTitleMatch !== true) {
      merged = { ...merged, trustedTitleMatch: true };
    }
    streams[entry.index] = merged;
    entry.candidate = merged;
  };

  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const hash = hashOf(candidate);
    if (!hash) {
      streams.push(candidate);
      continue;
    }
    const fileKey = normalizeFileKey(candidate);
    const source = sourceOf(candidate);
    const entries = seen.get(hash);
    if (!entries || entries.length === 0) {
      addEntry(hash, candidate, fileKey);
      continue;
    }

    if (source === 'mediafusion') {
      // MediaFusion's behaviorHints.filename is often the torrent display
      // name/truncated title rather than the exact video filename, and most of
      // its rows duplicate Torrentio/Comet. Collapse MediaFusion duplicates
      // onto an earlier non-MediaFusion candidate (preferring a matching file
      // key, then an entry that still lacks filename hints), preserving the
      // earlier source's filename while filling missing hints and merging
      // trackers. A MediaFusion-only hash keeps distinct files (multi-file
      // torrents) via the normal matching path below.
      const earlier = entries.filter((entry) => entry.source !== 'mediafusion');
      if (earlier.length > 0) {
        let target = null;
        if (fileKey !== null) {
          target =
            earlier.find((entry) =>
              [...entry.keys].some((key) => fileKeysMatch(key, fileKey))
            ) || null;
        }
        if (!target) {
          target = earlier.find((entry) => entry.hadEmpty) || earlier[0];
        }
        mergeIntoCandidate(target, candidate, { includeHints: true });
        if (target.hadEmpty && fileKey !== null) {
          target.hadEmpty = false;
          target.keys.add(fileKey);
        }
        dedupedCount += 1;
        continue;
      }
    }

    if (fileKey === null) {
      const target = entries.find((entry) => entry.hadEmpty) || entries[0];
      mergeIntoCandidate(target, candidate);
      dedupedCount += 1;
      continue;
    }

    const emptyEntry = entries.find((entry) => entry.hadEmpty);
    if (emptyEntry) {
      // Keep the first source's preferred metadata/language evidence and only
      // add the more specific filename/size hints from the duplicate.
      mergeIntoCandidate(emptyEntry, candidate, { includeHints: true });
      emptyEntry.hadEmpty = false;
      emptyEntry.keys.add(fileKey);
      dedupedCount += 1;
      continue;
    }

    const match = entries.find((entry) =>
      [...entry.keys].some((key) => fileKeysMatch(key, fileKey))
    );
    if (match) {
      mergeIntoCandidate(match, candidate);
      dedupedCount += 1;
      continue;
    }

    // Same torrent, different file (e.g. multi-episode/CD1-CD2 pack) -> keep.
    addEntry(hash, candidate, fileKey);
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

function extractYearRanges(text) {
  const ranges = [];
  const sanitized = sanitizeYearText(text);
  const regex =
    /(?:^|[^\d])((?:18|19|20)\d{2})\s*[-–—]\s*((?:18|19|20)\d{2})(?![xX×*]\d)(?=[^\d]|$)/g;
  for (const match of sanitized.matchAll(regex)) {
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (end >= start) ranges.push([start, end]);
  }
  return ranges;
}

const ROMAN_PART_VALUES = new Map([
  ['i', 1],
  ['ii', 2],
  ['iii', 3],
  ['iv', 4],
  ['v', 5],
  ['vi', 6],
  ['vii', 7],
  ['viii', 8],
  ['ix', 9],
  ['x', 10]
]);

function parsePartToken(value) {
  const token = String(value || '').trim().toLowerCase();
  if (/^\d+$/.test(token)) {
    const number = Number(token);
    return Number.isSafeInteger(number) && number > 0 && number <= 100
      ? number
      : null;
  }
  return ROMAN_PART_VALUES.get(token) || null;
}

function extractPartNumbers(text) {
  const parts = new Set();
  const value = String(text || '');
  for (const match of value.matchAll(
    /(?:^|[^a-z0-9])part(?:ie)?[\s._-]*(\d{1,3}|[ivx]{1,5})(?![a-z0-9])/gi
  )) {
    const number = parsePartToken(match[1]);
    if (number !== null) parts.add(number);
  }
  for (const match of value.matchAll(
    /(?:^|[^a-z0-9])(\d{1,3})(?:ere|ème|eme|e)?[\s._-]*partie(?![a-z0-9])/gi
  )) {
    const number = parsePartToken(match[1]);
    if (number !== null) parts.add(number);
  }
  return [...parts];
}

function extractExplicitImdbIds(text) {
  const ids = new Set();
  for (const match of String(text || '').matchAll(/\btt\d{7,10}\b/gi)) {
    ids.add(match[0].toLowerCase());
  }
  return [...ids];
}

function candidateIdentityText(candidate) {
  return [
    candidate && candidate.name,
    candidate && candidate.title,
    candidate &&
      candidate.behaviorHints &&
      candidate.behaviorHints.filename
  ]
    .filter((value) => typeof value === 'string')
    .join('\n');
}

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

// Weak title tokens are too common to prove two films are the same when a
// multi-word title has stronger tokens available.
const WEAK_TITLE_MATCH_TOKENS = new Set([
  'are',
  'as',
  'be',
  'been',
  'being',
  'but',
  'can',
  'chapter',
  'did',
  'do',
  'does',
  'episode',
  'film',
  'had',
  'has',
  'have',
  'he',
  'her',
  'hers',
  'him',
  'his',
  'i',
  'if',
  'is',
  'it',
  'its',
  'me',
  'movie',
  'my',
  'new',
  'no',
  'not',
  'old',
  'one',
  'or',
  'our',
  'ours',
  'part',
  'season',
  'she',
  'so',
  'that',
  'their',
  'theirs',
  'them',
  'they',
  'this',
  'those',
  'two',
  'us',
  'was',
  'we',
  'were',
  'will',
  'would',
  'you',
  'your',
  'yours'
]);

const GENERIC_RELEASE_TITLE_TOKENS = new Set([
  'download',
  'feature',
  'file',
  'film',
  'main',
  'movie',
  'untitled',
  'video'
]);

const RELEASE_TITLE_BOUNDARY_REGEX =
  /^(?:\d{3,4}p|4k|uhd|hdr(?:10\+?)?|dv|dolby|remux|bluray|bdremux|bdrip|brrip|web|webrip|hdtv|hdtvrip|dvdrip|dvd|xvid|divx|x264|x265|h264|hevc|av1|\d{1,2}bit|aac\d*|ac3|eac3|ddp\d*|dd\d*|dts|truehd|atmos|flac|opus|dual|multi|subbed|subs?|german|deutsch|english|eng|ger|french|fra|fre|italian|ita|spanish|spa|portuguese|por|russian|rus|japanese|jpn|korean|kor|chinese|chi|complete|repack|proper|internal|extended|unrated|directors?|cut|s\d{1,2}(?:e\d{1,3})?|season|episode|e\d{1,3})$/i;

const RELEASE_TITLE_YEAR_REGEX = /^(?:18|19|20)\d{2}$/;

function titleTokens(value) {
  const text = String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const tokens = [];
  for (const raw of text.match(/[\p{L}\p{N}]+/gu) || []) {
    if (TITLE_STOPWORDS.has(raw)) continue;
    tokens.push(raw);
  }
  return tokens;
}

function extractTitleTokensFromSource(source) {
  const cleaned = String(source || '')
    .replace(/^\s*(?:(?:\[[^\]]*\]|\([^)]*\))\s*)+/, '')
    .replace(/\.(?:mkv|mp4|avi|mov|webm|m4v|ts|m2ts|mpg|mpeg|wmv)$/i, '');
  const rawTokens = titleTokens(cleaned);
  const title = [];
  for (let index = 0; index < rawTokens.length; index += 1) {
    const token = rawTokens[index];
    if (
      index > 0 &&
      (RELEASE_TITLE_YEAR_REGEX.test(token) ||
        RELEASE_TITLE_BOUNDARY_REGEX.test(token))
    ) {
      break;
    }
    title.push(token);
  }
  return title;
}

function extractAllLatinTitleTokens(source) {
  const cleaned = String(source || '')
    .replace(/^\s*(?:(?:\[[^\]]*\]|\([^)]*\))\s*)+/, '')
    .replace(/\.(?:mkv|mp4|avi|mov|webm|m4v|ts|m2ts|mpg|mpeg|wmv)$/i, '');
  const rawTokens = titleTokens(cleaned);
  // Only bilingual localized titles need the fallback scan.
  if (!rawTokens.some((token) => /[^\x00-\x7f]/.test(token))) return [];
  let lastNonLatin = -1;
  for (let index = 0; index < rawTokens.length; index += 1) {
    if (/[^\x00-\x7f]/.test(rawTokens[index])) lastNonLatin = index;
  }
  if (lastNonLatin === -1) return [];
  const tokens = [];
  for (let index = lastNonLatin + 1; index < rawTokens.length; index += 1) {
    const token = rawTokens[index];
    if (RELEASE_TITLE_BOUNDARY_REGEX.test(token)) {
      if (tokens.length === 0) continue;
      break;
    }
    if (RELEASE_TITLE_YEAR_REGEX.test(token)) {
      if (tokens.length === 0) {
        tokens.push(token);
        continue;
      }
      break;
    }
    if (
      GENERIC_RELEASE_TITLE_TOKENS.has(token) ||
      /^\d+$/.test(token) ||
      token.length < 2 ||
      !/^[a-z0-9]+$/i.test(token)
    ) {
      continue;
    }
    if (!tokens.includes(token)) tokens.push(token);
  }
  return tokens;
}

function extractReleaseTitleTokens(candidate) {
  const filename =
    candidate &&
    candidate.behaviorHints &&
    typeof candidate.behaviorHints.filename === 'string'
      ? candidate.behaviorHints.filename.split(/[\\/]/).pop()
      : '';
  const titleLine =
    candidate && typeof candidate.title === 'string'
      ? candidate.title.split(/\r?\n/)[0]
      : '';
  const tokens = [];
  for (const source of [filename, titleLine]) {
    if (!source) continue;
    const prefixTokens = extractTitleTokensFromSource(source);
    for (const token of prefixTokens) {
      if (!tokens.includes(token)) tokens.push(token);
    }
    // Bilingual localized titles keep the embedded Latin title span after
    // the localized prefix; English release titles stay parsed as before.
    for (const token of extractAllLatinTitleTokens(source)) {
      if (!tokens.includes(token)) tokens.push(token);
    }
  }
  const meaningful = tokens.filter(
    (token) => !GENERIC_RELEASE_TITLE_TOKENS.has(token)
  );
  return meaningful.length > 0 ? meaningful : [];
}

function expectedTitleTokenSets(titles) {
  const sets = [];
  for (const value of Array.isArray(titles) ? titles : []) {
    const tokens = titleTokens(value);
    if (tokens.length === 0) continue;
    sets.push(new Set(tokens));
  }
  return sets;
}

function setsOverlap(candidateSet, expected) {
  for (const token of candidateSet) {
    if (expected.has(token)) return true;
  }
  return false;
}

function candidateTitleMatches(tokens, expectedSets) {
  if (tokens.length === 0 || expectedSets.length === 0) return true;
  const candidateSet = new Set(tokens);
  const candidateStrong = new Set(
    tokens.filter((token) => !WEAK_TITLE_MATCH_TOKENS.has(token))
  );
  return expectedSets.some((expected) => {
    const expectedStrong = new Set(
      [...expected].filter((token) => !WEAK_TITLE_MATCH_TOKENS.has(token))
    );
    if (expectedStrong.size > 0 && candidateStrong.size > 0) {
      return setsOverlap(candidateStrong, expectedStrong);
    }
    return setsOverlap(candidateSet, expected);
  });
}

/**
 * Drop candidates whose parsed release title shares no meaningful token with
 * the Cinemeta title/original/alias names (fail-open when either side has no
 * usable title text). This catches cross-mapped rows such as a Portuguese
 * "Porrada" release attached to an unrelated English film id.
 *
 * Cinemeta currently returns only the English name for many titles, so a
 * legitimate fully-localized German release (e.g. "Die Verurteilten" for The
 * Shawshank Redemption) has no token overlap. When
 * `options.allowedAudioLanguages` is set, a mismatched row advertising audio
 * in one of those configured languages is retained as a shallow copy marked
 * `titleMismatch: true` so the selector can use it only as a demoted fallback
 * within its language group instead of silently dropping all such releases.
 * Mismatched rows without explicit configured-language audio (and all
 * mismatches when no allowed languages are supplied) are still dropped.
 */
function filterCandidatesByTitle(candidates, titles, options = {}) {
  const expectedSets = expectedTitleTokenSets(titles);
  if (expectedSets.length === 0) {
    return {
      streams: candidates,
      titleFilteredCount: 0,
      titleFallbackCount: 0
    };
  }
  const allowedAudioLanguages = Array.isArray(options.allowedAudioLanguages)
    ? options.allowedAudioLanguages.filter(
        (language) => typeof language === 'string' && language
      )
    : [];
  const streams = [];
  let titleFilteredCount = 0;
  let titleFallbackCount = 0;
  for (const candidate of candidates) {
    if (candidate && candidate.trustedTitleMatch === true) {
      streams.push(candidate);
      continue;
    }
    if (
      candidate &&
      !candidateTitleMatches(
        extractReleaseTitleTokens(candidate),
        expectedSets
      )
    ) {
      const detected =
        allowedAudioLanguages.length > 0
          ? detectAudioLanguages(candidate, { ignoreTitles: titles })
          : null;
      const hasAllowedAudio = Boolean(
        detected &&
          allowedAudioLanguages.some((language) =>
            detected.languages.has(language)
          )
      );
      if (hasAllowedAudio) {
        streams.push({ ...candidate, titleMismatch: true });
        titleFallbackCount += 1;
      } else {
        titleFilteredCount += 1;
      }
      continue;
    }
    streams.push(candidate);
  }
  return { streams, titleFilteredCount, titleFallbackCount };
}

/**
 * Drop candidates whose explicit release year, IMDb ID or part/sequel marker
 * contradicts the expected movie identity. This applies to both Torrentio and
 * Comet rows: an explicit IMDb ID different from the requested one is decisive,
 * a conflicting Part/Partie number is rejected, and a single-year +/-1 tolerance
 * is not allowed when the expected title itself has a part marker (so Part 2
 * 2011 cannot slip through as Part 1 2010). Multiple distinct years must
 * include the expected year exactly or a range covering it (e.g. a collection
 * "2001-2011"); title years such as "1917" and resolution/color tokens are
 * ignored. Missing expected year disables filtering (fail-open).
 */
function filterCometByYear(
  candidates,
  expectedYear,
  titleYears = [],
  options = {}
) {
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
  const expectedId =
    typeof options.expectedId === 'string' &&
    /^tt\d{7,10}$/i.test(options.expectedId.trim())
      ? options.expectedId.trim().toLowerCase()
      : null;
  const expectedParts = new Set();
  for (const title of Array.isArray(options.expectedTitles)
    ? options.expectedTitles
    : []) {
    for (const part of extractPartNumbers(title)) expectedParts.add(part);
  }
  const yearIdentityFails = (text) => {
    const years = extractYears(text).filter(
      (year) => !ignoredTitleYears.has(year)
    );
    if (years.length === 0) return false;
    const distinctYears = new Set(years);
    const exactMatch = distinctYears.has(expectedYear);
    const rangeCoversExpected = extractYearRanges(text).some(
      ([start, end]) => expectedYear >= start && expectedYear <= end
    );
    const singleYearWithinTolerance =
      expectedParts.size === 0 &&
      distinctYears.size === 1 &&
      years.some((year) => Math.abs(year - expectedYear) <= 1);
    return !exactMatch && !rangeCoversExpected && !singleYearWithinTolerance;
  };
  const partIdentityFails = (text) => {
    if (expectedParts.size === 0) return false;
    const candidateParts = extractPartNumbers(text);
    return (
      candidateParts.length > 0 &&
      !candidateParts.some((part) => expectedParts.has(part))
    );
  };
  const streams = [];
  let yearFilteredCount = 0;
  for (const candidate of candidates) {
    if (candidate) {
      const text = candidateIdentityText(candidate);
      const filenameText =
        candidate.behaviorHints &&
        typeof candidate.behaviorHints.filename === 'string'
          ? candidate.behaviorHints.filename
          : '';
      const imdbIds = extractExplicitImdbIds(text);
      if (
        expectedId &&
        imdbIds.length > 0 &&
        !imdbIds.includes(expectedId)
      ) {
        yearFilteredCount += 1;
        continue;
      }
      if (partIdentityFails(text) || partIdentityFails(filenameText)) {
        yearFilteredCount += 1;
        continue;
      }
      // Check the filename separately from the title line: multi-file
      // collections can have a title line naming the requested movie while
      // Comet's behaviorHints.filename points at another file in the same
      // torrent (e.g. Harry Potter collection -> HP7 Part 1 for an HP1
      // request). Playback resolves by filename, so a conflicting filename
      // year/part must reject the candidate even when the title line matches.
      if (yearIdentityFails(text) || yearIdentityFails(filenameText)) {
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
  primaryWaitMs = 0,
  failureCooldownMs = DEFAULT_FAILURE_COOLDOWN_MS,
  titleFilterEnabled = true,
  allowedAudioLanguages = []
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
  const hasYearValidatedSource = sourceList.some((source) => {
    const name = source.name.toLowerCase();
    return (
      name === 'comet' ||
      name === 'mediafusion' ||
      name === 'knaben' ||
      name === 'torrentgalaxy'
    );
  });
  const graceMs =
    Number.isFinite(sourceGraceMs) && sourceGraceMs >= 0
      ? sourceGraceMs
      : DEFAULT_SOURCE_GRACE_MS;
  // Without a caller deadline a single hung primary source used to block the
  // whole listing until its own timeout (Torrentio defaults to 25 s). A
  // positive primaryWaitMs bounds that phase; late results still fill caches.
  const primaryWait =
    Number.isFinite(primaryWaitMs) && primaryWaitMs > 0 ? primaryWaitMs : 0;
  const cooldownMs =
    Number.isFinite(failureCooldownMs) && failureCooldownMs >= 0
      ? failureCooldownMs
      : DEFAULT_FAILURE_COOLDOWN_MS;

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

  async function getStreams({ type, id, deadline }) {
    if (sourceList.length === 0) return [];
    const key = `${type}:${id}`;
    const current = now();
    const hardDeadline =
      Number.isFinite(deadline) && deadline > 0 ? deadline : null;

    const metadataEntry =
      metadata &&
      type === 'movie' &&
      (titleFilterEnabled || hasYearValidatedSource)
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
    const primaryDeadline =
      hardDeadline !== null
        ? primaryWait > 0
          ? Math.min(hardDeadline, current + primaryWait)
          : hardDeadline
        : primaryWait > 0
          ? current + primaryWait
          : null;
    if (primaryDeadline !== null) {
      await waitUntil(primary, primaryDeadline);
      const pendingPrimary = primary.filter(
        (entry) => entry.result === undefined
      ).length;
      if (pendingPrimary > 0) {
        logger?.debug?.('Primary stream sources still pending after wait', {
          type,
          id,
          pendingPrimary
        });
      }
    } else {
      await Promise.all(
        primary.map((entry) => entry.promise || Promise.resolve())
      );
    }
    const primaryProduced = primary.some(
      (entry) => entry.result && entry.result.status === 'fulfilled'
    );
    // Grace is measured from when primary sources settle, not from request
    // start. If the caller supplied an absolute request deadline (the
    // /stream result wait budget), honor that deadline across optional
    // sources and metadata instead. If no primary source succeeded, give
    // optional sources their own configured timeout so Comet can still serve
    // as a fallback, capped by the caller deadline when present.
    const postPrimaryDeadline =
      hardDeadline !== null ? hardDeadline : now() + graceMs;
    let optionalDeadline = postPrimaryDeadline;
    if (!primaryProduced) {
      const sourceTimeouts = optional
        .map((entry) => Number(entry.source.timeoutMs))
        .filter((value) => Number.isFinite(value) && value > 0);
      const fallbackTimeout = sourceTimeouts.length > 0
        ? Math.max(...sourceTimeouts)
        : DEFAULT_OPTIONAL_FALLBACK_TIMEOUT_MS;
      const fallbackDeadline = now() + fallbackTimeout + 100;
      optionalDeadline =
        hardDeadline !== null
          ? Math.min(fallbackDeadline, hardDeadline)
          : fallbackDeadline;
    }
    await waitUntil(optional, optionalDeadline);

    let fulfilledCount = 0;
    const arrays = [];
    const counts = {};
    for (const entry of entries) {
      const result = entry.result;
      const source = entry.source;
      if (result && result.status === 'fulfilled') {
        arrays.push(result.value);
        counts[source.name] = result.value.length;
        fulfilledCount += 1;
      } else {
        arrays.push(EMPTY_STREAMS);
        counts[source.name] = 0;
      }
    }
    if (fulfilledCount === 0) {
      throw new Error('All stream sources failed');
    }

    const rawMerged = arrays.flat();
    let expectedYear = null;
    let expectedTitleYears = [];
    let expectedTitles = [];
    if (metadataEntry) {
      if (rawMerged.length > 0 && metadataEntry.result === undefined) {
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
        const name =
          typeof metaResult.value.name === 'string' ? metaResult.value.name : '';
        expectedTitles = Array.isArray(metaResult.value.titles)
          ? metaResult.value.titles.filter((value) => typeof value === 'string')
          : name
            ? [name]
            : [];
        const titleYears = new Set();
        for (const title of expectedTitles) {
          for (const year of extractYears(title)) titleYears.add(year);
        }
        expectedTitleYears = [...titleYears];
      }
    }

    const tokens = arrays.map((array) =>
      array === EMPTY_STREAMS ? 0 : tokenOf(array)
    );
    const metaKey = JSON.stringify([
      expectedYear,
      expectedTitleYears,
      expectedTitles
    ]);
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

    const { streams: unique, dedupedCount } = dedupeStreamCandidates(rawMerged);
    const { streams: yearFiltered, yearFilteredCount } = filterCometByYear(
      unique,
      expectedYear,
      expectedTitleYears,
      {
        expectedId: type === 'movie' && typeof id === 'string' ? id : null,
        expectedTitles
      }
    );
    const {
      streams: merged,
      titleFilteredCount,
      titleFallbackCount = 0
    } = titleFilterEnabled
      ? filterCandidatesByTitle(yearFiltered, expectedTitles, {
          allowedAudioLanguages
        })
      : { streams: yearFiltered, titleFilteredCount: 0, titleFallbackCount: 0 };
    if (titleFilteredCount > 0 && merged.length === 0 && rawMerged.length > 0) {
      logger?.warn?.('Title filter removed all candidates', {
        type,
        id,
        titleFilteredCount,
        rawCount: rawMerged.length,
        expectedTitles
      });
    }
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
      titleFilteredCount,
      titleFallbackCount,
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
  extractExplicitImdbIds,
  extractPartNumbers,
  extractReleaseTitleTokens,
  extractYears,
  filterCandidatesByTitle,
  filterCometByYear,
  normalizeFileKey
};
