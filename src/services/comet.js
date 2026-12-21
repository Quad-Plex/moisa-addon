'use strict';

const { createStreamSourceService } = require('./streamSource');
const { validInfoHash } = require('../utils/validation');
const { extractTrackerUrls } = require('../utils/trackers');

const MAX_COMET_RESPONSE_BYTES = 4 * 1024 * 1024;
const COMET_LANGUAGE_LINE_EMOJI_REGEX =
  /[\u{1F1E6}-\u{1F1FF}\u{1F30E}\u{1F483}]/u;
const COMET_LANGUAGE_LINE_TEXT_REGEX = /[\p{L}\p{N}]/u;

/**
 * Comet appends its parsed language list as a trailing emoji-only line such as
 * "🌎/🇩🇪" or "🇩🇪". Comet's parser (RTN) mistakes ordinary Spanish/Portuguese/
 * French words like "de" and "la" for German/Latino language codes and alias
 * matching can also add codes without audio evidence, so trusting that line
 * mislabels foreign releases as German. Moisa detects languages from the
 * release filename/title itself; strip the emoji-only language line so it is
 * not parsed as a lone plain language flag.
 */
function stripCometLanguageLine(description) {
  const lines = String(description || '').split(/\r?\n/);
  if (lines.length <= 1) return description;
  const filtered = lines.filter((line) => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    if (!COMET_LANGUAGE_LINE_EMOJI_REGEX.test(trimmed)) return true;
    return COMET_LANGUAGE_LINE_TEXT_REGEX.test(trimmed);
  });
  const result = filtered.join('\n').trim();
  return result || description;
}

function normalizeCometName(value) {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  const raw = trimmed || 'Comet';
  const stripped = raw.replace(/^\[[^\]]*\]\s*/, '').trim() || 'Comet';
  return stripped.replace(/^Comet\s+(?=\S)/i, 'Comet\n');
}

/**
 * Convert Comet's Stremio stream objects into the candidate shape used by
 * Moisa's selector:
 *   - torrent entries only (valid 40-hex infoHash; debrid/external entries
 *     without an infoHash are dropped),
 *   - description (which carries filename, size, seeders and languages) is
 *     exposed as title so the existing language/quality/seeder parsers work,
 *   - behaviorHints is limited to filename/videoSize,
 *   - source is tagged so the aggregator can validate Comet-only year matches
 *     and log/dedupe by source.
 */
function normalizeCometStreams(streams) {
  if (!Array.isArray(streams)) return [];
  const normalized = [];

  for (const stream of streams) {
    if (!stream || typeof stream !== 'object') continue;
    const infoHash =
      typeof stream.infoHash === 'string'
        ? stream.infoHash.trim().toLowerCase()
        : '';
    if (!validInfoHash(infoHash)) continue;

    const rawDescription =
      typeof stream.description === 'string' && stream.description.trim()
        ? stream.description.trim()
        : typeof stream.title === 'string' && stream.title.trim()
          ? stream.title.trim()
          : '';
    const description = rawDescription
      ? stripCometLanguageLine(rawDescription)
      : '';
    const name = normalizeCometName(stream.name);
    const hints =
      stream.behaviorHints && typeof stream.behaviorHints === 'object'
        ? stream.behaviorHints
        : {};
    const behaviorHints = {};
    if (typeof hints.filename === 'string') {
      behaviorHints.filename = hints.filename;
    }
    if (
      typeof hints.videoSize === 'number' &&
      Number.isFinite(hints.videoSize) &&
      hints.videoSize > 0
    ) {
      behaviorHints.videoSize = hints.videoSize;
    }

    const candidate = {
      name,
      title: description || name,
      infoHash,
      behaviorHints,
      source: 'comet'
    };
    const trackers = extractTrackerUrls(stream.sources);
    if (trackers.length > 0) {
      candidate.trackers = trackers;
    }
    if (stream.fileIdx !== undefined && stream.fileIdx !== null) {
      candidate.fileIdx = stream.fileIdx;
    }
    normalized.push(candidate);
  }

  return normalized;
}

function createCometService(options) {
  return createStreamSourceService({
    name: 'Comet',
    maxResponseBytes: MAX_COMET_RESPONSE_BYTES,
    normalizeStreams: normalizeCometStreams,
    ...options
  });
}

module.exports = {
  MAX_COMET_RESPONSE_BYTES,
  createCometService,
  normalizeCometName,
  normalizeCometStreams,
  stripCometLanguageLine
};
