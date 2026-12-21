'use strict';

const {
  AMBIGUOUS_SHORT_CODES,
  canonicalAudioLanguageTag,
  FLAG_LANGUAGES,
  LANGUAGE_TOKENS,
  UPPER_TWO_LETTER_LANGUAGES
} = require('../utils/languages');
const { validInfoHash } = require('../utils/validation');

const FLAG_REGEX = /[\u{1F1E6}-\u{1F1FF}]{2}/gu;
const WORD_REGEX = /[a-z]+/gi;
const UPPER_TWO_LETTER_REGEX = /(?:^|[^A-Za-z])([A-Z]{2})(?=[^A-Za-z]|$)/g;
const SUBTITLE_GROUP_REGEX = /\b(?:subs?|subtitles?)\s*\(([^)]*)\)/gi;
const SUBTITLE_PREFIX_REGEX =
  /\b(?:subs?|subtitles?)\s*(?::|\s-\s)\s*([^|;\n]+?)(?=\s*\||\s*;|\s+\b(?:audio|dub(?:bed)?)\b|$)/gi;
const BARE_SUBTITLE_REGEX = /\b(?:subs?|subtitles?)\s+([^+\n|;]+)/gi;
// A language immediately before ".Subs"/" Sub" is subtitle metadata, but a
// language glued to an explicit "+" (e.g. "Ingles+Subs", "+ ENG + Sub")
// names an audio track plus subtitles and must remain audio evidence.
const SUBTITLE_SUFFIX_REGEX =
  /\b([a-z]{2,12})[.\s_-]+(?:subs?|subbed|subtitled|subtitles?)\b/gi;
const SUBTITLE_KEYWORD_REGEX =
  /\bsubs?\b|\bsubtitles?\b|\bsubbed\b|\bsubtitled\b/i;
const AUDIO_KEYWORD_REGEX = /\baudio\b/i;
const MULTI_AUDIO_KEYWORD_REGEX = /\bmulti\s+audio\b/i;
const MULTI_RELEASE_REGEX = /\bmulti\b/i;
const STANDALONE_SUBTITLE_LINE_REGEX =
  /^\s*(?:(?:multi\s+)?subs?|subtitles?|subbed|subtitled)\s*(?::|-)?\s*$/i;
const FRENCH_RELEASE_MARKER_REGEX =
  /\b(?:vff|vfq|vf2|truefrench|vostfr|french)\b/i;
// "[DEU Transfer]" / "DE Transfer" describes the video transfer/source, not
// German audio. Russian multi-audio remuxes use this tag while carrying only
// Russian/English tracks; strip it before language detection so it cannot
// create a false German match.
const NON_AUDIO_LANGUAGE_CONTEXT_REGEX =
  /\b(?:(?:deu|ger|german|deutsch|de)\s*[._-]?\s*(?:transfer|source)|(?:dts(?:[-._\s]?hd)?|dts[-._\s]?x)[-._\s]*(?:hr|hra|ma))\b/gi;
const SHORT_CODE_BRACKET_REGEX = /\[\s*[A-Z]{2}(?:\s*[-/,]\s*[A-Z]{2})*\s*\]/g;
const BRACKET_CODE_REGEX =
  /\[\s*([A-Za-z]{2,3}(?:\s*[-/,]\s*[A-Za-z]{2,3})*)\s*\]/g;
const CAM_RELEASE_REGEX =
  /(?:^|[^a-z0-9])(?:cam|hdcam|ts|telecine|telesync|scr|screener|dvdscr|hdts|hdtc)(?:[-. ]?rip)?(?:[^a-z0-9]|$)/i;
const TRAILER_SAMPLE_RELEASE_REGEX =
  /(?:^|[^a-z0-9])(?:trailer|teaser|sample|featurette|tlr)(?:[\s._-]*\d+)*(?:[^a-z0-9]|$)/i;
const RESOLUTION_REGEX =
  /(?:^|[^a-z0-9])(\d{3,4})[pi](?:[^a-z0-9]|$)/gi;
const UHD_REGEX = /(?:^|[^a-z0-9])(?:4k|uhd)(?:[^a-z0-9]|$)/i;
const SD_FALLBACK_REGEX =
  /(?:^|[^a-z0-9])(?:dvdrip|dvd|hdtv|hdtvrip|xvid|divx)(?:[^a-z0-9]|$)/i;
const REMUX_SOURCE_REGEX = /\b(?:bd)?remux\b/i;
const BLURAY_SOURCE_REGEX = /\b(?:bluray|blu-ray|bdrip|brrip|bdremux)\b/i;
const WEB_SOURCE_REGEX = /\b(?:web-dl|webrip|web)\b/i;
const HDTV_SOURCE_REGEX = /\b(?:hdtv|hdtvrip|dvdrip|dvd)\b/i;
const HDR_REGEX = /\b(?:hdr|hdr10\+?|dolby vision|dovi|dv)\b/i;
const VIDEO_CODEC_PATTERNS = Object.freeze([
  ['av1', /(?:^|[^a-z0-9])av1(?![a-z])/i],
  ['vc1', /(?:^|[^a-z0-9])vc-?1(?![a-z])/i],
  ['hevc', /(?:^|[^a-z0-9])(?:hevc|h[. ]?265|x[. ]?265)(?![a-z])/i],
  ['h264', /(?:^|[^a-z0-9])(?:avc|h[. ]?264|x[. ]?264)(?![a-z])/i],
  ['vp9', /(?:^|[^a-z0-9])vp9(?![a-z])/i],
  ['mpeg2', /(?:^|[^a-z0-9])mpeg-?2(?![a-z])/i],
  ['mpeg4', /(?:^|[^a-z0-9])(?:mpeg-?4|xvid|divx)(?![a-z])/i]
]);
const VIDEO_CODEC_ALIASES = Object.freeze({
  av1: 'av1',
  vc1: 'vc1',
  'vc-1': 'vc1',
  hevc: 'hevc',
  h265: 'hevc',
  'h.265': 'hevc',
  x265: 'hevc',
  h264: 'h264',
  avc: 'h264',
  'h.264': 'h264',
  x264: 'h264',
  vp8: 'vp8',
  vp9: 'vp9',
  mpeg2: 'mpeg2',
  mpeg2video: 'mpeg2',
  'mpeg-2': 'mpeg2',
  mpeg4: 'mpeg4',
  'mpeg-4': 'mpeg4',
  xvid: 'mpeg4',
  divx: 'mpeg4'
});
const MAX_TRUSTED_AUDIO_FLAGS = 6;
const DUAL_AUDIO_REGEX = /\bdual\b/i;
const MAX_IGNORE_PATTERN_CACHE = 100;
const MAX_IGNORE_TITLE_TOKENS = 32;
const MAX_IGNORE_TITLE_LENGTH = 256;
const ignorePatternCache = new Map();

const BRACKET_TWO_LETTER_LANGUAGES = new Map();
for (const [code, language] of UPPER_TWO_LETTER_LANGUAGES) {
  BRACKET_TWO_LETTER_LANGUAGES.set(code.toLowerCase(), language);
}
for (const [code, language] of Object.entries({
  it: 'other',
  no: 'other',
  sv: 'other',
  da: 'other',
  el: 'other',
  he: 'other',
  id: 'other',
  th: 'other',
  vi: 'other',
  ja: 'other',
  ko: 'other',
  zh: 'other',
  cs: 'other',
  hu: 'other',
  ro: 'other',
  sk: 'other',
  sl: 'other',
  et: 'other'
})) {
  BRACKET_TWO_LETTER_LANGUAGES.set(code, language);
}
// "UK" is ambiguous between the country (United Kingdom) and the Ukrainian
// language code; keep it neutral in brackets so origin inference or explicit
// 3-letter tags (UKR) decide instead of falsely marking the row foreign.
BRACKET_TWO_LETTER_LANGUAGES.delete('uk');
BRACKET_TWO_LETTER_LANGUAGES.delete('ua');

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeTitleMatchText(value) {
  return String(value || '')
    .normalize('NFKC')
    .replace(/['’`]/g, '');
}

function hashCacheKey(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function ignoreTitlesKey(ignoreTitles) {
  if (!ignoreTitles) return '';
  if (Array.isArray(ignoreTitles)) {
    return hashCacheKey(
      ignoreTitles.map((value) => String(value)).join('\u0000')
    );
  }
  return hashCacheKey(String(ignoreTitles));
}

function getIgnoreTitlePatterns(ignoreTitles) {
  if (!ignoreTitles) return [];
  if (Array.isArray(ignoreTitles) && ignoreTitles.length === 0) return [];
  const key = ignoreTitlesKey(ignoreTitles);
  const cached = ignorePatternCache.get(key);
  if (cached) {
    ignorePatternCache.delete(key);
    ignorePatternCache.set(key, cached);
    return cached;
  }
  const values = Array.isArray(ignoreTitles) ? ignoreTitles : [ignoreTitles];
  const patterns = [];
  const seen = new Set();
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const normalizedValue = normalizeTitleMatchText(value);
    if (normalizedValue.length > MAX_IGNORE_TITLE_LENGTH) continue;
    const tokens = normalizedValue.match(/[\p{L}\p{N}]+/gu) || [];
    if (tokens.length === 0 || tokens.length > MAX_IGNORE_TITLE_TOKENS) continue;
    const tokenKey = tokens.map((token) => token.toLowerCase()).join('\u0000');
    if (seen.has(tokenKey)) continue;
    seen.add(tokenKey);
    const joined = tokens.map(escapeRegex).join('[^\\p{L}\\p{N}]+');
    try {
      const flags = tokens.length > 1 ? 'giu' : 'iu';
      patterns.push(
        new RegExp(
          `(?<![\\p{L}\\p{N}])${joined}(?![\\p{L}\\p{N}])`,
          flags
        )
      );
    } catch {
      // Ignore malformed title entries and keep fail-open detection.
    }
  }
  if (ignorePatternCache.size >= MAX_IGNORE_PATTERN_CACHE) {
    const oldestKey = ignorePatternCache.keys().next().value;
    if (oldestKey !== undefined) ignorePatternCache.delete(oldestKey);
  }
  ignorePatternCache.set(key, patterns);
  return patterns;
}

function stripIgnoredTitles(text, patterns) {
  if (!patterns || patterns.length === 0) return String(text || '');
  let result = normalizeTitleMatchText(text);
  for (const pattern of patterns) {
    result = result.replace(pattern, ' ');
  }
  return result;
}

function resolveBracketLanguageToken(raw) {
  const token = String(raw || '').trim();
  if (!token) return null;
  const lower = token.toLowerCase();
  if (lower.length === 3) {
    return LANGUAGE_TOKENS.get(lower) || null;
  }
  if (lower.length === 2) {
    return BRACKET_TWO_LETTER_LANGUAGES.get(lower) || null;
  }
  return null;
}

function extractBracketLanguages(text) {
  const audioLanguages = [];
  const pairLanguages = [];
  const cleaned = String(text || '').replace(
    BRACKET_CODE_REGEX,
    (match, content) => {
      const rawContent = String(content);
      const parts = rawContent.split(/\s*[-/,]\s*/);
      const parsed = [];
      for (const part of parts) {
        const language = resolveBracketLanguageToken(part);
        if (language && !parsed.includes(language)) parsed.push(language);
      }
      if (parsed.length === 0) return match;
      // Hyphen/slash pairs like [ES-EN] are commonly subtitle/metadata
      // markers, while comma-separated language lists such as [ger, eng]
      // (Comet's audio-track catalogue) are audio evidence.
      const target =
        parts.length > 1 && !rawContent.includes(',')
          ? pairLanguages
          : audioLanguages;
      for (const language of parsed) {
        if (!target.includes(language)) target.push(language);
      }
      return ' ';
    }
  );
  return { cleaned, audioLanguages, pairLanguages };
}

function addTokens(text, target, { allowShortCodes = false } = {}) {
  const tokenText = text.replace(SHORT_CODE_BRACKET_REGEX, ' ');
  for (const match of tokenText.matchAll(WORD_REGEX)) {
    const raw = match[0];
    const token = raw.toLowerCase();
    // Standalone DE/EN tokens in all-caps release prose (especially French
    // MULTi VFF titles) are commonly ordinary words, not language tags.
    // Bracketed [DE]/[EN] and explicit subtitle parser calls still resolve
    // through their dedicated paths.
    if ((token === 'de' || token === 'en') && !allowShortCodes) {
      continue;
    }
    if (AMBIGUOUS_SHORT_CODES.has(token) && raw !== raw.toUpperCase()) {
      continue;
    }
    const language = LANGUAGE_TOKENS.get(token);
    if (language) target.add(language);
  }
  // Bracketed language pairs such as "[ES-EN]" are subtitle/metadata tags and
  // not reliable standalone audio evidence.
  const upperText = tokenText.replace(/\[[^\]]*\]/g, ' ');
  // In an all-caps title (e.g. French "...RELIQUES.DE.LA.MORT.MULTI.VFF...")
  // two-letter words like DE/EN are ordinary prose, not language codes.
  const uppercaseWordCount = (tokenText.match(/\b[A-Z]{3,}\b/g) || []).length;
  for (const match of upperText.matchAll(UPPER_TWO_LETTER_REGEX)) {
    if (
      uppercaseWordCount >= 3 &&
      (match[1] === 'DE' || match[1] === 'EN')
    ) {
      continue;
    }
    const language = UPPER_TWO_LETTER_LANGUAGES.get(match[1]);
    if (language) target.add(language);
  }
}

/**
 * Determine which audio languages are advertised by a Torrentio candidate.
 *
 * Torrentio puts language names/codes in release titles and flags on a
 * separate metadata line. Subtitle clauses like "Sub (Rus Eng Deu Heb)",
 * "Subs: English", "German.Subs", "ENG SUB" and "Multi Subs / …" are separated
 * from audio evidence. Plain flags are trusted only when corroborated by
 * audio-language text, or when the only language evidence is one plain flag
 * (multi-language plain flag rows can mix audio and subtitle languages).
 */
function detectAudioLanguagesUncached(candidate, options = {}) {
  const ignorePatterns = getIgnoreTitlePatterns(options.ignoreTitles);
  const audioTextLangs = new Set();
  const subtitleLangs = new Set();
  const audioFlagLangs = new Set();
  const plainFlagLangs = new Set();
  let ignoredAmbiguousAudioFlags = false;
  const lines = [];
  const seenLines = new Set();
  const addLines = (value) => {
    if (!value) return;
    for (const rawLine of String(value).split(/\r?\n/)) {
      if (!rawLine) continue;
      const line = ignorePatterns.length
        ? stripIgnoredTitles(rawLine, ignorePatterns)
        : rawLine;
      if (!line || seenLines.has(line)) continue;
      seenLines.add(line);
      lines.push(line);
    }
  };

  addLines(candidate.name);
  addLines(candidate.title);
  const filename =
    candidate.behaviorHints &&
    typeof candidate.behaviorHints.filename === 'string'
      ? candidate.behaviorHints.filename
      : '';
  if (filename) {
    for (const segment of filename.split(/[\\/]+/)) addLines(segment);
  }
  const releaseTitleLine = String(candidate.title || '').split(/\r?\n/)[0];
  const candidateHasMultiRelease = MULTI_RELEASE_REGEX.test(
    [candidate.name, releaseTitleLine, filename].filter(Boolean).join('\n')
  );

  const candidateHasAudioKeyword = lines.some((line) =>
    AUDIO_KEYWORD_REGEX.test(line)
  );
  const candidateHasStandaloneSubtitleContext =
    !candidateHasAudioKeyword &&
    lines.some((line) => STANDALONE_SUBTITLE_LINE_REGEX.test(line));

  for (const rawLine of lines) {
    if (!rawLine) continue;
    let line = rawLine.replace(NON_AUDIO_LANGUAGE_CONTEXT_REGEX, ' ');
    const hasAudioKeyword = AUDIO_KEYWORD_REGEX.test(line);
    const hasSubtitleKeyword = SUBTITLE_KEYWORD_REGEX.test(line);
    const isMultiAudioLine =
      hasAudioKeyword && MULTI_AUDIO_KEYWORD_REGEX.test(line);

    const flags = [];
    const rawFlags = [];
    line = line.replace(FLAG_REGEX, (flag) => {
      rawFlags.push(flag);
      flags.push(FLAG_LANGUAGES.get(flag) || 'other');
      return ' ';
    });

    if (flags.length > 0) {
      const distinctFlags = new Set(rawFlags);
      const distinctFlagLanguages = new Set(flags);
      const hasDualAudioClaim =
        hasAudioKeyword && DUAL_AUDIO_REGEX.test(rawLine);
      // Provider lines such as "Dual Audio / <20 flags>" list a language
      // catalogue (often audio+subtitle metadata), not the two audio tracks.
      // A long flag list or a Dual claim contradicted by the mapped language
      // count is not reliable audio evidence unless the title/filename names
      // languages. Multi Audio catalogue rows from MULTi releases (e.g. BTM)
      // are audio-track lists and are trusted after verification; long Dual
      // catalogues stay untrusted.
      const trustedMultiAudioCatalogue =
        isMultiAudioLine &&
        candidateHasMultiRelease &&
        !hasDualAudioClaim &&
        distinctFlags.size > MAX_TRUSTED_AUDIO_FLAGS;
      const untrustedAudioFlags =
        hasAudioKeyword &&
        ((hasDualAudioClaim && distinctFlagLanguages.size !== 2) ||
          (distinctFlags.size > MAX_TRUSTED_AUDIO_FLAGS &&
            !trustedMultiAudioCatalogue));
      if (untrustedAudioFlags) {
        ignoredAmbiguousAudioFlags = true;
      } else if (hasAudioKeyword) {
        for (const language of flags) audioFlagLangs.add(language);
      } else if (
        hasSubtitleKeyword ||
        candidateHasStandaloneSubtitleContext
      ) {
        for (const language of flags) subtitleLangs.add(language);
      } else {
        for (const language of flags) plainFlagLangs.add(language);
      }
    }

    // Bracketed language codes such as "[EN]" and "[ES-EN]" are audio
    // evidence unless the line is clearly a subtitle/metadata catalogue
    // (e.g. "Multiple Subtitle [ENG][POR-BR]…[GER]").
    if (line.includes('[')) {
      const bracketResult = extractBracketLanguages(line);
      line = bracketResult.cleaned;
      for (const language of bracketResult.pairLanguages) {
        subtitleLangs.add(language);
      }
      if (bracketResult.audioLanguages.length > 0) {
        const bracketTarget =
          hasSubtitleKeyword || candidateHasStandaloneSubtitleContext
            ? subtitleLangs
            : audioTextLangs;
        for (const language of bracketResult.audioLanguages) {
          bracketTarget.add(language);
        }
      }
    }

    let cleaned = line;
    if (hasSubtitleKeyword) {
      cleaned = cleaned.replace(SUBTITLE_GROUP_REGEX, (_match, group) => {
        addTokens(group, subtitleLangs, { allowShortCodes: true });
        return ' ';
      });
      cleaned = cleaned.replace(SUBTITLE_PREFIX_REGEX, (_match, group) => {
        addTokens(group, subtitleLangs, { allowShortCodes: true });
        return ' ';
      });
      cleaned = cleaned.replace(BARE_SUBTITLE_REGEX, (_match, group) => {
        addTokens(group, subtitleLangs, { allowShortCodes: true });
        return ' ';
      });
      cleaned = cleaned.replace(
        SUBTITLE_SUFFIX_REGEX,
        (match, word, offset, whole) => {
          // A trailing ".Subs" after multiple language tags (e.g.
          // "iTA.ENG.Subs") marks subtitles for a multi-language audio release;
          // keep the language tokens rather than stripping "ENG" as subtitles.
          const before = whole.slice(0, offset);
          const previousToken = /[A-Za-z]{2,12}[.\s_+-]+$/.exec(before);
          if (previousToken) {
            const token = previousToken[0]
              .replace(/[.\s_+-]+$/, '')
              .toLowerCase();
            if (LANGUAGE_TOKENS.has(token)) return match;
          }
          const language = LANGUAGE_TOKENS.get(word.toLowerCase());
          if (!language) return match;
          subtitleLangs.add(language);
          return ' ';
        }
      );
    }
    addTokens(cleaned, audioTextLangs);
  }

  const candidateHasFrenchReleaseMarker = lines.some((line) =>
    FRENCH_RELEASE_MARKER_REGEX.test(line)
  );
  const languages = new Set(audioTextLangs);
  for (const language of audioFlagLangs) languages.add(language);

  if (audioTextLangs.size > 0) {
    // With explicit audio-language text, require plain flags to agree with it.
    for (const language of plainFlagLangs) {
      if (audioTextLangs.has(language)) languages.add(language);
    }
  } else {
    // Without text, trust a single plain flag; multi-language plain rows are
    // too ambiguous (often subtitle lists) to prefer a language like German.
    // A French release marker plus a lone flag is likewise metadata noise
    // unless explicit German audio text corroborates it.
    const distinctPlainFlags = new Set(plainFlagLangs);
    if (distinctPlainFlags.size === 1 && !candidateHasFrenchReleaseMarker) {
      const [language] = distinctPlainFlags;
      if (!subtitleLangs.has(language)) languages.add(language);
    }
  }
  // A French release marker such as MULTi VFF/VFQ/VOSTFR is explicit evidence
  // of non-German/non-English audio. Do not let the English original-language
  // inference relabel it as English, and do not trust a lone flag over it.
  if (candidateHasFrenchReleaseMarker && languages.size === 0) {
    languages.add('other');
  }

  return {
    languages,
    hasSignal: languages.size > 0,
    untrustedFlagEvidence: ignoredAmbiguousAudioFlags
  };
}

const audioLanguageCache = new WeakMap();

function detectAudioLanguages(candidate, options = {}) {
  if (!candidate || typeof candidate !== 'object') {
    return detectAudioLanguagesUncached(candidate, options);
  }
  const key = ignoreTitlesKey(options && options.ignoreTitles);
  let bucket = audioLanguageCache.get(candidate);
  if (bucket && bucket.has(key)) return bucket.get(key);
  const result = detectAudioLanguagesUncached(candidate, options);
  if (!bucket) {
    bucket = new Map();
    audioLanguageCache.set(candidate, bucket);
  }
  if (bucket.size >= 8) bucket.clear();
  bucket.set(key, result);
  return result;
}

function parseSeederInfo(candidate) {
  const title = String(candidate?.title || '');
  if (!title.includes('👤')) return { known: false, count: 0 };
  const match = /👤\s*([\d.,]+)\s*([kKmM]?)/u.exec(title);
  if (!match) return { known: true, count: 0 };

  const suffix = match[2].toLowerCase();
  const raw = match[1];
  if (suffix) {
    let normalized = raw;
    if (raw.includes(',')) {
      normalized = /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(raw)
        ? raw.replace(/,/g, '')
        : raw.replace(',', '.');
    }
    const value = Number(normalized);
    if (!Number.isFinite(value) || value < 0) {
      return { known: true, count: 0 };
    }
    return { known: true, count: Math.round(value * (suffix === 'k' ? 1000 : 1000000)) };
  }
  const value = Number(raw.replace(/[.,]/g, ''));
  return Number.isSafeInteger(value) && value >= 0
    ? { known: true, count: value }
    : { known: true, count: 0 };
}

function parseSeeders(candidate) {
  return parseSeederInfo(candidate).count;
}

function parseSizeBytes(candidate) {
  const title = String(candidate?.title || '');
  // Torrentio/Comet use 💾; MediaFusion uses 📦 for the same size field.
  const match = /(?:💾|📦)\s*([\d.,]+)\s*(KB|MB|GB|TB)/iu.exec(title);
  if (match) {
    let raw = match[1];
    if (raw.includes(',') && raw.includes('.')) {
      const lastComma = raw.lastIndexOf(',');
      const lastDot = raw.lastIndexOf('.');
      raw =
        lastComma > lastDot
          ? raw.replace(/\./g, '').replace(',', '.')
          : raw.replace(/,/g, '');
    } else if (raw.includes(',')) {
      raw = /^\d{1,3}(,\d{3})+$/.test(raw)
        ? raw.replace(/,/g, '')
        : raw.replace(',', '.');
    }
    const value = Number(raw);
    if (Number.isFinite(value) && value > 0) {
      const units = { KB: 1024, MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };
      return Math.round(value * units[match[2].toUpperCase()]);
    }
  }
  const videoSize =
    candidate && candidate.behaviorHints
      ? candidate.behaviorHints.videoSize
      : undefined;
  if (
    typeof videoSize === 'number' &&
    Number.isFinite(videoSize) &&
    videoSize > 0
  ) {
    return Math.round(videoSize);
  }
  return null;
}

function candidateReleaseHaystack(candidate) {
  const name = String(candidate?.name || '');
  const title = String(candidate?.title || '');
  const behaviorHints = candidate?.behaviorHints || {};
  const filename = String(behaviorHints.filename || '');
  const bingeGroup = String(behaviorHints.bingeGroup || '');
  return [name, title, filename, bingeGroup]
    .join('\n')
    // A trailing .ts is a container extension, not a telesync release tag.
    .replace(/\.ts(?=\s*(?:\r?\n|$))/gi, '');
}

function isCamReleaseCandidate(candidate) {
  if (!candidate || typeof candidate !== 'object') return false;
  return CAM_RELEASE_REGEX.test(candidateReleaseHaystack(candidate));
}

function isTrailerOrSampleCandidate(candidate) {
  if (!candidate || typeof candidate !== 'object') return false;
  const filename =
    candidate.behaviorHints &&
    typeof candidate.behaviorHints.filename === 'string'
      ? candidate.behaviorHints.filename
      : '';
  const titleLine =
    typeof candidate.title === 'string'
      ? candidate.title.split(/\r?\n/)[0]
      : '';
  const haystack = [filename, titleLine]
    .join('\n')
    .replace(/\.ts(?=\s*(?:\r?\n|$))/gi, '');
  return TRAILER_SAMPLE_RELEASE_REGEX.test(haystack);
}

function parseQualityBreakdown(candidate) {
  const haystack = candidateReleaseHaystack(candidate);

  if (CAM_RELEASE_REGEX.test(haystack)) {
    return { qualityScore: 0, resolutionTier: 0, sourceRank: 0, hdrRank: 0 };
  }

  let maxResolution = 0;
  RESOLUTION_REGEX.lastIndex = 0;
  for (const match of haystack.matchAll(RESOLUTION_REGEX)) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value > maxResolution) {
      maxResolution = value;
    }
  }
  if (UHD_REGEX.test(haystack)) {
    maxResolution = Math.max(maxResolution, 2160);
  }

  let resolutionTier;
  if (maxResolution >= 2160) resolutionTier = 5;
  else if (maxResolution >= 1440) resolutionTier = 4;
  else if (maxResolution >= 1080) resolutionTier = 3;
  else if (maxResolution >= 720) resolutionTier = 2;
  else if (maxResolution > 0) resolutionTier = 1;
  else if (SD_FALLBACK_REGEX.test(haystack)) {
    resolutionTier = 1;
  } else {
    resolutionTier = 0;
  }

  let sourceRank = 0;
  if (REMUX_SOURCE_REGEX.test(haystack)) sourceRank = 4;
  else if (BLURAY_SOURCE_REGEX.test(haystack)) sourceRank = 3;
  else if (WEB_SOURCE_REGEX.test(haystack)) sourceRank = 2;
  else if (HDTV_SOURCE_REGEX.test(haystack)) sourceRank = 1;

  const hdrRank = HDR_REGEX.test(haystack) ? 1 : 0;

  return {
    qualityScore: resolutionTier * 100 + sourceRank * 10 + hdrRank,
    resolutionTier,
    sourceRank,
    hdrRank
  };
}

function parseQualityScore(candidate) {
  return parseQualityBreakdown(candidate).qualityScore;
}

/**
 * Rank a probed audio catalogue for surround preference: 0 when any track is
 * 5.1 or wider, 1 when only stereo/mono tracks are known, 2 when no layout was
 * probed. Only used as a tie-breaker so it cannot push an unplayable stream
 * above a healthy one.
 */
function audioSurroundRank(info) {
  const layouts = Array.isArray(info?.layouts) ? info.layouts : [];
  if (layouts.length === 0) return 2;
  let widest = 0;
  for (const layout of layouts) {
    const match = /^(\d+)(?:\.(\d+))?/.exec(String(layout || '').trim());
    if (!match) continue;
    const channels = Number(match[1]) + (match[2] ? Number(match[2]) : 0);
    if (Number.isFinite(channels) && channels > widest) widest = channels;
  }
  if (widest === 0) return 2;
  return widest >= 6 ? 0 : 1;
}

function isHeavyRemuxCandidate(
  candidate,
  { runtimeMinutes = null, heavySizeGb = 30, heavyBitrateMbps = 35 } = {}
) {
  if (!candidate || typeof candidate !== 'object') return false;
  if (parseQualityBreakdown(candidate).sourceRank >= 4) return true;
  const sizeBytes = parseSizeBytes(candidate);
  if (sizeBytes === null) return false;
  const sizeLimitGb = Number(heavySizeGb);
  if (
    Number.isFinite(sizeLimitGb) &&
    sizeLimitGb > 0 &&
    sizeBytes >= sizeLimitGb * 1024 ** 3
  ) {
    return true;
  }
  const bitrateLimitMbps = Number(heavyBitrateMbps);
  const runtime = Number(runtimeMinutes);
  if (
    Number.isFinite(bitrateLimitMbps) &&
    bitrateLimitMbps > 0 &&
    Number.isFinite(runtime) &&
    runtime > 0
  ) {
    const bitrateMbps = (sizeBytes * 8) / (runtime * 60) / 1e6;
    if (bitrateMbps > bitrateLimitMbps) return true;
  }
  return false;
}

function normalizeVideoCodec(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim().toLowerCase();
  if (!raw) return null;
  return VIDEO_CODEC_ALIASES[raw] || null;
}

function parseVideoCodec(candidate) {
  if (!candidate || typeof candidate !== 'object') return null;
  const behaviorHints =
    candidate.behaviorHints && typeof candidate.behaviorHints === 'object'
      ? candidate.behaviorHints
      : {};
  const haystack = [
    candidate.name,
    candidate.title,
    behaviorHints.filename,
    behaviorHints.bingeGroup
  ]
    .filter((value) => typeof value === 'string')
    .join('\n');
  for (const [codec, pattern] of VIDEO_CODEC_PATTERNS) {
    if (pattern.test(haystack)) return codec;
  }
  return null;
}

function selectStreamCandidates(
  candidates,
  {
    languages,
    allowUnknownLanguages = false,
    languageFallbackOnly = false,
    minSeeders = 0,
    qualitySeedFloors = {},
    heavyRemuxMinSeeders = 0,
    sizeDemotionBytes = 0,
    maxBitrateMbps = 0,
    demoteVideoCodecs = [],
    runtimeMinutes = null,
    isUnhealthy = null,
    isSlow = null,
    isLanguageMismatched = null,
    getProbedLanguageInfo = null,
    getProbedVideoCodec = null,
    getProbedAudioInfo = null,
    preferSurround = false,
    getSwarmHealth = null,
    ignoreTitles = [],
    originalLanguage = null,
    inferOriginalLanguage = false,
    sortKeys,
    maxResults,
    context = {}
  },
  logger
) {
  const entries = [];
  let invalidHashCount = 0;
  let junkFilteredCount = 0;
  let languageFilteredCount = 0;
  let seederFilteredCount = 0;
  let unhealthyFilteredCount = 0;
  let unknownSeederCount = 0;
  let probedLanguageFilteredCount = 0;
  let probedLanguagePromotedCount = 0;
  let originLanguageInferredCount = 0;
  let untrustedLanguageFilteredCount = 0;
  const maxBitrate = Number(maxBitrateMbps) > 0 ? Number(maxBitrateMbps) : 0;
  const runtime =
    Number.isFinite(runtimeMinutes) && runtimeMinutes > 0
      ? Number(runtimeMinutes)
      : null;
  const demotedCodecs = new Set(
    (Array.isArray(demoteVideoCodecs)
      ? demoteVideoCodecs
      : [demoteVideoCodecs]
    )
      .map((codec) => normalizeVideoCodec(codec))
      .filter(Boolean)
  );

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (!candidate || typeof candidate !== 'object') continue;
    const infoHash =
      typeof candidate.infoHash === 'string'
        ? candidate.infoHash.trim().toLowerCase()
        : '';
    if (!validInfoHash(infoHash)) {
      invalidHashCount += 1;
      continue;
    }
    if (isTrailerOrSampleCandidate(candidate)) {
      junkFilteredCount += 1;
      continue;
    }

    const filename =
      candidate.behaviorHints &&
      typeof candidate.behaviorHints.filename === 'string'
        ? candidate.behaviorHints.filename
        : '';

    const detected = detectAudioLanguages(candidate, { ignoreTitles });
    let effectiveLanguages = detected.languages;
    let languageRank = languages.findIndex((language) =>
      effectiveLanguages.has(language)
    );

    const probedInfo =
      typeof getProbedLanguageInfo === 'function'
        ? getProbedLanguageInfo(candidate, infoHash, filename)
        : null;
    if (
      probedInfo &&
      Array.isArray(probedInfo.languages) &&
      probedInfo.languages.length > 0
    ) {
      const probedComplete = probedInfo.complete === true;
      const canonical = new Set();
      for (const tag of probedInfo.languages) {
        const language = canonicalAudioLanguageTag(tag);
        if (language) canonical.add(language);
      }
      if (canonical.size > 0) {
        const configuredPresent = languages.some((language) =>
          canonical.has(language)
        );
        if (configuredPresent) {
          effectiveLanguages = probedComplete
            ? canonical
            : new Set([...detected.languages, ...canonical]);
          languageRank = languages.findIndex((language) =>
            effectiveLanguages.has(language)
          );
          if (!languages.some((language) => detected.languages.has(language))) {
            probedLanguagePromotedCount += 1;
          }
        } else if (probedComplete) {
          // Complete probed tags with no configured language prove the stream
          // does not carry German/English audio; filter it regardless of
          // metadata inference.
          probedLanguageFilteredCount += 1;
          continue;
        }
      }
    }

    if (
      languageRank === -1 &&
      effectiveLanguages.size === 0 &&
      inferOriginalLanguage &&
      originalLanguage &&
      languages.includes(originalLanguage)
    ) {
      effectiveLanguages = new Set([originalLanguage]);
      languageRank = languages.indexOf(originalLanguage);
      originLanguageInferredCount += 1;
    }

    if (languageRank === -1) {
      if (effectiveLanguages.size === 0) {
        if (!allowUnknownLanguages) {
          languageFilteredCount += 1;
          if (detected.untrustedFlagEvidence) {
            untrustedLanguageFilteredCount += 1;
          }
          continue;
        }
        languageRank = languages.length;
      } else {
        languageFilteredCount += 1;
        continue;
      }
    }

    if (
      typeof isLanguageMismatched === 'function' &&
      Boolean(isLanguageMismatched(candidate, infoHash, filename))
    ) {
      probedLanguageFilteredCount += 1;
      continue;
    }

    const seederInfo = parseSeederInfo(candidate);
    let seeders = seederInfo.count;
    let seedersKnown = seederInfo.known;
    // Comet rows omit seeders. Once metadata has been resolved, use observed
    // connected seeders (not active peers, which include leechers) as a
    // conservative effective count so a verified Comet release can rank
    // alongside known Torrentio swarms while untested rows stay demoted.
    if (!seedersKnown && typeof getSwarmHealth === 'function') {
      const health = getSwarmHealth(candidate, infoHash, filename);
      const connected = Number(health?.connectedSeeders) || 0;
      if (health && health.healthy === true && connected > 0) {
        seeders = connected;
        seedersKnown = true;
      }
    }
    if (seedersKnown && seeders < minSeeders) {
      seederFilteredCount += 1;
      continue;
    }
    if (!seedersKnown) unknownSeederCount += 1;

    const { qualityScore, resolutionTier, sourceRank } =
      parseQualityBreakdown(candidate);
    const floor = Number(qualitySeedFloors?.[resolutionTier] || 0);
    const seedFloorFailed = seedersKnown && floor > 0 && seeders < floor;
    if (
      typeof isUnhealthy === 'function' &&
      Boolean(isUnhealthy(candidate, infoHash, filename))
    ) {
      unhealthyFilteredCount += 1;
      continue;
    }
    const slow =
      typeof isSlow === 'function' &&
      Boolean(isSlow(candidate, infoHash, filename));
    const remuxBelowFloor =
      seedersKnown &&
      resolutionTier >= 5 &&
      sourceRank >= 4 &&
      heavyRemuxMinSeeders > 0 &&
      seeders < heavyRemuxMinSeeders;
    const probedCodec =
      typeof getProbedVideoCodec === 'function'
        ? normalizeVideoCodec(
            getProbedVideoCodec(candidate, infoHash, filename)
          )
        : null;
    const codec = probedCodec || parseVideoCodec(candidate);
    const incompatibleCodec = Boolean(
      codec && demotedCodecs.has(codec)
    );
    const probedAudio =
      typeof getProbedAudioInfo === 'function'
        ? getProbedAudioInfo(candidate, infoHash, filename)
        : null;
    const surroundRank = audioSurroundRank(probedAudio);
    const sizeBytes = parseSizeBytes(candidate);
    const bitrateMbps =
      sizeBytes !== null && runtime !== null
        ? (sizeBytes * 8) / (runtime * 60 * 1000000)
        : null;
    const useBitrate = maxBitrate > 0 && bitrateMbps !== null;
    const bitrateExceeded =
      useBitrate && bitrateMbps > maxBitrate;
    const oversize =
      !useBitrate &&
      sizeDemotionBytes > 0 &&
      sizeBytes !== null &&
      sizeBytes > sizeDemotionBytes;
    const unknownSeeders = !seedersKnown;

    entries.push({
      candidate,
      languageRank,
      seeders,
      seedersKnown,
      unknownSeeders,
      qualityScore,
      seedFloorFailed,
      slow,
      titleMismatch: candidate.titleMismatch === true,
      remuxBelowFloor,
      sizeBytes,
      bitrateMbps,
      bitrateExceeded,
      oversize,
      codec,
      incompatibleCodec,
      surroundRank,
      originalIndex: index
    });
  }

  let consideredEntries = entries;
  let fallbackOnlyFilteredCount = 0;
  if (languageFallbackOnly && entries.length > 0) {
    let bestLanguageRank = entries[0].languageRank;
    for (const entry of entries) {
      if (entry.languageRank < bestLanguageRank) {
        bestLanguageRank = entry.languageRank;
      }
    }
    consideredEntries = entries.filter(
      (entry) => entry.languageRank === bestLanguageRank
    );
    fallbackOnlyFilteredCount = entries.length - consideredEntries.length;
  }

  const demotionRank = (entry) => {
    // Within a language group, playback feasibility/reliability separates
    // well-seeded high-quality streams from lower-quality fallbacks so an
    // incompatible codec, unknown/low-seed swarm, oversized file or slow
    // metadata does not crowd a healthy stream out of its language slots.
    // Language itself is strictly the primary sort key below, so every
    // German candidate (healthy or fallback) precedes every English candidate.
    // A release retained by the localized-title fallback (no token overlap
    // with Cinemeta's English name, but explicit configured-language audio)
    // sorts after matched rows and other fallbacks within its language.
    if (entry.titleMismatch) return 9;
    if (entry.bitrateExceeded) return 8;
    if (entry.incompatibleCodec) return 7;
    if (entry.oversize) return 6;
    if (entry.unknownSeeders) return 5;
    if (entry.seedFloorFailed) return 4;
    if (entry.remuxBelowFloor) return 3;
    if (entry.slow) return 2;
    return 0;
  };

  for (const entry of consideredEntries) {
    entry.demotionRank = demotionRank(entry);
  }

  consideredEntries.sort((a, b) => {
    // Strict language-first fallback order: German preferred streams (healthy,
    // high-quality/well-seeded first) before lower-quality German fallbacks,
    // then the same ordering for English, before any later configured
    // languages. Within a language, demotionRank and STREAM_SORT_KEYS order
    // the streams.
    if (a.languageRank !== b.languageRank) {
      return a.languageRank - b.languageRank;
    }
    if (a.demotionRank !== b.demotionRank) {
      return a.demotionRank - b.demotionRank;
    }
    for (const key of sortKeys) {
      if (key === 'quality') {
        const diff = b.qualityScore - a.qualityScore;
        if (diff !== 0) return diff;
      } else if (key === 'seeders') {
        const diff = b.seeders - a.seeders;
        if (diff !== 0) return diff;
      }
    }
    if (preferSurround && a.surroundRank !== b.surroundRank) {
      return a.surroundRank - b.surroundRank;
    }
    return a.originalIndex - b.originalIndex;
  });

  const selected = consideredEntries.slice(0, maxResults);
  const seedFloorDemotedCount = selected.filter(
    (entry) => entry.seedFloorFailed
  ).length;
  const remuxLowSeedDemotedCount = selected.filter(
    (entry) => !entry.seedFloorFailed && entry.remuxBelowFloor
  ).length;
  const oversizeDemotedCount = selected.filter(
    (entry) => entry.oversize
  ).length;
  const bitrateDemotedCount = selected.filter(
    (entry) => entry.bitrateExceeded
  ).length;
  const codecDemotedCount = selected.filter(
    (entry) => entry.incompatibleCodec
  ).length;
  const unknownSeederDemotedCount = selected.filter(
    (entry) => entry.unknownSeeders
  ).length;
  const slowMetadataDemotedCount = selected.filter(
    (entry) => entry.slow
  ).length;
  const titleMismatchDemotedCount = selected.filter(
    (entry) => entry.titleMismatch
  ).length;
  const summary = {
    ...context,
    total: candidates.length,
    selected: selected.length,
    invalidHashCount,
    junkFilteredCount,
    languageFilteredCount,
    seederFilteredCount,
    unhealthyFilteredCount,
    unknownSeederCount,
    probedLanguageFilteredCount,
    probedLanguagePromotedCount,
    originLanguageInferredCount,
    untrustedLanguageFilteredCount,
    fallbackOnlyFilteredCount,
    seedFloorDemotedCount,
    remuxLowSeedDemotedCount,
    oversizeDemotedCount,
    bitrateDemotedCount,
    codecDemotedCount,
    unknownSeederDemotedCount,
    slowMetadataDemotedCount,
    titleMismatchDemotedCount
  };
  if (selected.length === 0) {
    logger?.warn?.('Stream selection returned no candidates', summary);
  } else {
    logger?.debug?.('Stream candidates selected', summary);
  }

  return selected.map((entry) => entry.candidate);
}

module.exports = {
  audioSurroundRank,
  detectAudioLanguages,
  isCamReleaseCandidate,
  isHeavyRemuxCandidate,
  isTrailerOrSampleCandidate,
  normalizeVideoCodec,
  parseQualityBreakdown,
  parseQualityScore,
  parseSeederInfo,
  parseSeeders,
  parseSizeBytes,
  parseVideoCodec,
  selectStreamCandidates
};
