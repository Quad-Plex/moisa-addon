'use strict';

const { createStreamSourceService } = require('./streamSource');
const { validInfoHash } = require('../utils/validation');
const { extractTrackerUrls } = require('../utils/trackers');

const MAX_MEDIAFUSION_RESPONSE_BYTES = 4 * 1024 * 1024;
const RESOLUTION_REGEX = /\b(4320p|2160p|4k|1440p|1080p|720p|576p|480p|360p|240p)\b/i;

function normalizeMediaFusionName(value, fallbackText = '') {
  const raw = typeof value === 'string' ? value.trim() : '';
  const match = RESOLUTION_REGEX.exec(raw) || RESOLUTION_REGEX.exec(fallbackText);
  if (match) return `MediaFusion\n${match[1].toLowerCase()}`;
  return 'MediaFusion';
}

/**
 * Convert MediaFusion's Stremio stream objects into Moisa's candidate shape:
 *   - torrent entries only (valid 40-hex infoHash; direct/debrid URL entries
 *     without an infoHash are dropped because Moisa plays through TorrServer),
 *   - description becomes the title (language lines such as
 *     "🌐 English + German" are parsed by the existing detector),
 *   - behaviorHints is limited to filename/videoSize,
 *   - sources tracker URLs are preserved for TorrServer magnet adds,
 *   - source is tagged so the aggregator can collapse MediaFusion duplicates
 *     onto Torrentio/Comet candidates with more reliable filenames.
 */
function normalizeMediaFusionStreams(streams) {
  if (!Array.isArray(streams)) return [];
  const normalized = [];

  for (const stream of streams) {
    if (!stream || typeof stream !== 'object') continue;
    const infoHash =
      typeof stream.infoHash === 'string'
        ? stream.infoHash.trim().toLowerCase()
        : '';
    if (!validInfoHash(infoHash)) continue;

    const hints =
      stream.behaviorHints && typeof stream.behaviorHints === 'object'
        ? stream.behaviorHints
        : {};
    const filename =
      typeof hints.filename === 'string' ? hints.filename.trim() : '';
    const description =
      typeof stream.description === 'string' && stream.description.trim()
        ? stream.description.trim()
        : typeof stream.title === 'string' && stream.title.trim()
          ? stream.title.trim()
          : '';
    const name = normalizeMediaFusionName(
      stream.name,
      [filename, description].filter(Boolean).join(' ')
    );

    const lines = [];
    if (filename && !/^\s*(?:📄|📂)\s/m.test(description)) {
      lines.push(`📄 ${filename}`);
    }
    if (description) lines.push(description);
    const title = lines.join('\n') || name;

    const behaviorHints = {};
    if (filename) behaviorHints.filename = filename;
    if (
      typeof hints.videoSize === 'number' &&
      Number.isFinite(hints.videoSize) &&
      hints.videoSize > 0
    ) {
      behaviorHints.videoSize = hints.videoSize;
    }

    const candidate = {
      name,
      title,
      infoHash,
      behaviorHints,
      source: 'mediafusion'
    };
    if (stream.fileIdx !== undefined && stream.fileIdx !== null) {
      candidate.fileIdx = stream.fileIdx;
    }
    const trackers = extractTrackerUrls(stream.sources);
    if (trackers.length > 0) {
      candidate.trackers = trackers;
    }
    normalized.push(candidate);
  }

  return normalized;
}

function createMediaFusionService(options) {
  return createStreamSourceService({
    name: 'MediaFusion',
    maxResponseBytes: MAX_MEDIAFUSION_RESPONSE_BYTES,
    normalizeStreams: normalizeMediaFusionStreams,
    ...options
  });
}

module.exports = {
  MAX_MEDIAFUSION_RESPONSE_BYTES,
  createMediaFusionService,
  normalizeMediaFusionName,
  normalizeMediaFusionStreams
};
