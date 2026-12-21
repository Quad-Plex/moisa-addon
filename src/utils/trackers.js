'use strict';

const MAX_TRACKERS = 30;
const MAX_TRACKER_URL_LENGTH = 512;
const TRACKER_PROTOCOLS = new Set(['udp:', 'http:', 'https:']);
const TRACKER_PATTERN = /^(?:udp|https?):\/\/[^\s\u0000-\u001f\u007f]+$/i;

function normalizeTrackerUrl(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const withoutPrefix = /^tracker:/i.test(trimmed)
    ? trimmed.replace(/^tracker:/i, '').trim()
    : trimmed;
  if (withoutPrefix.length > MAX_TRACKER_URL_LENGTH) return null;
  if (!TRACKER_PATTERN.test(withoutPrefix)) return null;
  try {
    const parsed = new URL(withoutPrefix);
    if (!TRACKER_PROTOCOLS.has(parsed.protocol)) return null;
  } catch {
    return null;
  }
  return withoutPrefix;
}

function normalizeTrackerList(values) {
  if (!Array.isArray(values) && typeof values !== 'string') return [];
  const list = Array.isArray(values) ? values : [values];
  const result = [];
  const seen = new Set();
  for (const value of list) {
    const normalized = normalizeTrackerUrl(value);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
    if (result.length >= MAX_TRACKERS) break;
  }
  return result;
}

/**
 * Extract tracker URLs from Stremio source hints such as
 * `['tracker:udp://...', 'dht:<hash>']`. DHT entries and malformed URLs are
 * ignored; order is preserved and duplicates are removed.
 */
function extractTrackerUrls(sources) {
  if (!Array.isArray(sources)) return [];
  const result = [];
  const seen = new Set();
  for (const source of sources) {
    if (typeof source !== 'string') continue;
    const trimmed = source.trim();
    if (!trimmed) continue;
    if (!/^tracker:/i.test(trimmed) && !/^(?:udp|https?):\/\//i.test(trimmed)) {
      continue;
    }
    const normalized = normalizeTrackerUrl(trimmed);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    result.push(normalized);
    if (result.length >= MAX_TRACKERS) break;
  }
  return result;
}

function buildMagnetLink(infoHash, trackers) {
  const hash = String(infoHash || '').trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(hash)) return infoHash;
  const list = normalizeTrackerList(trackers);
  if (list.length === 0) return hash;
  return `magnet:?xt=urn:btih:${hash}${list
    .map((tracker) => `&tr=${encodeURIComponent(tracker)}`)
    .join('')}`;
}

/**
 * Extract and validate `tr` announce URLs from a magnet URI, as returned by
 * torrent search APIs/HTML rows. Malformed entries are ignored.
 */
function extractMagnetTrackers(magnetUrl) {
  if (typeof magnetUrl !== 'string') return [];
  const trimmed = magnetUrl.trim();
  if (!/^magnet:\?/i.test(trimmed)) return [];
  const query = trimmed.slice(trimmed.indexOf('?') + 1);
  if (!query) return [];
  const trackers = [];
  for (const part of query.split('&')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    let key;
    let value;
    try {
      key = decodeURIComponent(part.slice(0, separator).replace(/\+/g, ' '));
      value = decodeURIComponent(part.slice(separator + 1).replace(/\+/g, ' '));
    } catch {
      continue;
    }
    if (key.toLowerCase() !== 'tr') continue;
    trackers.push(value);
  }
  return normalizeTrackerList(trackers);
}

module.exports = {
  MAX_TRACKERS,
  MAX_TRACKER_URL_LENGTH,
  buildMagnetLink,
  extractMagnetTrackers,
  extractTrackerUrls,
  normalizeTrackerList,
  normalizeTrackerUrl
};
