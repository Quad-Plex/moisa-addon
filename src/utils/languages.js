'use strict';

const CONFIG_LANGUAGE_ALIASES = new Map([
  ['ger', 'ger'],
  ['german', 'ger'],
  ['deutsch', 'ger'],
  ['deu', 'ger'],
  ['de', 'ger'],
  ['eng', 'eng'],
  ['english', 'eng'],
  ['en', 'eng']
]);

const FLAG_LANGUAGES = new Map([
  ['🇩🇪', 'ger'],
  ['🇬🇧', 'eng'],
  ['🇺🇸', 'eng'],
  ['🇦🇺', 'eng'],
  ['🇨🇦', 'eng'],
  ['🇳🇿', 'eng']
]);

const UPPER_TWO_LETTER_LANGUAGES = new Map([
  ['EN', 'eng'],
  ['DE', 'ger'],
  ['FR', 'other'],
  ['ES', 'other'],
  ['PT', 'other'],
  ['NL', 'other'],
  ['PL', 'other'],
  ['RU', 'other'],
  ['DK', 'other'],
  ['FI', 'other'],
  ['TR', 'other'],
  ['JP', 'other'],
  ['KR', 'other'],
  ['CN', 'other'],
  ['ZH', 'other'],
  ['CS', 'other'],
  ['CZ', 'other'],
  ['HU', 'other'],
  ['RO', 'other'],
  ['BG', 'other'],
  ['HR', 'other'],
  ['SR', 'other'],
  ['SK', 'other'],
  ['SL', 'other'],
  ['UK', 'other'],
  ['UA', 'other'],
  ['GR', 'other'],
  ['IL', 'other'],
  ['AR', 'other'],
  ['SA', 'other'],
  ['FA', 'other'],
  ['IR', 'other'],
  ['TL', 'other'],
  ['TA', 'other'],
  ['TE', 'other'],
  ['LT', 'other'],
  ['LV', 'other'],
  ['ET', 'other']
]);

const OTHER_LANGUAGE_TOKENS = [
  'french',
  'fre',
  'fra',
  'frances',
  'italian',
  'ita',
  'italiano',
  'spanish',
  'spa',
  'esp',
  'castellano',
  'espanol',
  'latino',
  'lat',
  'russian',
  'rus',
  'ruso',
  'ukrainian',
  'ukr',
  'portuguese',
  'por',
  'portugues',
  'polish',
  'pol',
  'polaco',
  'czech',
  'cze',
  'ces',
  'hungarian',
  'hun',
  'turkish',
  'tur',
  'japanese',
  'jpn',
  'jap',
  'chinese',
  'chi',
  'zho',
  'mandarin',
  'cantonese',
  'korean',
  'kor',
  'hindi',
  'hin',
  'dutch',
  'dut',
  'nld',
  'swedish',
  'swe',
  'norwegian',
  'nor',
  'danish',
  'dan',
  'finnish',
  'fin',
  'greek',
  'gre',
  'ell',
  'hebrew',
  'heb',
  'arabic',
  'ara',
  'thai',
  'tha',
  'vietnamese',
  'vie',
  'indonesian',
  'ind',
  'romanian',
  'rom',
  'bulgarian',
  'bul',
  'croatian',
  'hrv',
  'serbian',
  'srp',
  'slovak',
  'slo',
  'slk',
  'slovakian',
  'slovenian',
  'slv',
  'lithuanian',
  'lit',
  'latvian',
  'lav',
  'estonian',
  'est',
  'persian',
  'per',
  'fas',
  'malay',
  'msa',
  'tagalog',
  'fil',
  'tamil',
  'tam',
  'telugu',
  'tel',
  'mvo',
  'dvo',
  'avo'
];

const LANGUAGE_TOKENS = new Map([
  ['ger', 'ger'],
  ['german', 'ger'],
  ['deutsch', 'ger'],
  ['deu', 'ger'],
  ['aleman', 'ger'],
  ['de', 'ger'],
  ['eng', 'eng'],
  ['english', 'eng'],
  ['ingles', 'eng'],
  ['en', 'eng'],
  ...OTHER_LANGUAGE_TOKENS.map((token) => [token, 'other'])
]);

const AMBIGUOUS_SHORT_CODES = new Set([
  'dan',
  'nor',
  'per',
  'fin',
  'ind',
  'est',
  'lat',
  'chi',
  'lit',
  'rom',
  'spa',
  'pol',
  'ara',
  'fil',
  'tam',
  'tel',
  'hun',
  'gre',
  'fre',
  'ita',
  'rus',
  'por',
  'tur',
  'swe',
  'bul',
  'lav',
  'slv',
  'slo',
  'slk',
  'hrv',
  'srp',
  'msa',
  'fas',
  'zho',
  'ces',
  'nld',
  'ell',
  'ukr',
  'hin',
  'jpn',
  'kor',
  'tha',
  'vie',
  'heb'
]);

const AUDIO_LANGUAGE_DISPLAY = new Map([
  ['ger', '🇩🇪 German'],
  ['deu', '🇩🇪 German'],
  ['de', '🇩🇪 German'],
  ['eng', '🇬🇧 English'],
  ['en', '🇬🇧 English'],
  ['por', '🇵🇹 Portuguese'],
  ['pt', '🇵🇹 Portuguese'],
  ['fra', '🇫🇷 French'],
  ['fre', '🇫🇷 French'],
  ['fr', '🇫🇷 French'],
  ['spa', '🇪🇸 Spanish'],
  ['es', '🇪🇸 Spanish'],
  ['ita', '🇮🇹 Italian'],
  ['it', '🇮🇹 Italian'],
  ['rus', '🇷🇺 Russian'],
  ['ru', '🇷🇺 Russian'],
  ['jpn', '🇯🇵 Japanese'],
  ['ja', '🇯🇵 Japanese'],
  ['kor', '🇰🇷 Korean'],
  ['ko', '🇰🇷 Korean'],
  ['zho', '🇨🇳 Chinese'],
  ['chi', '🇨🇳 Chinese'],
  ['zh', '🇨🇳 Chinese'],
  ['nld', '🇳🇱 Dutch'],
  ['dut', '🇳🇱 Dutch'],
  ['nl', '🇳🇱 Dutch'],
  ['pol', '🇵🇱 Polish'],
  ['pl', '🇵🇱 Polish'],
  ['cze', '🇨🇿 Czech'],
  ['ces', '🇨🇿 Czech'],
  ['cs', '🇨🇿 Czech'],
  ['hun', '🇭🇺 Hungarian'],
  ['hu', '🇭🇺 Hungarian'],
  ['tur', '🇹🇷 Turkish'],
  ['tr', '🇹🇷 Turkish'],
  ['ukr', '🇺🇦 Ukrainian'],
  ['uk', '🇺🇦 Ukrainian'],
  ['ara', '🇸🇦 Arabic'],
  ['ar', '🇸🇦 Arabic'],
  ['swe', '🇸🇪 Swedish'],
  ['sv', '🇸🇪 Swedish'],
  ['nor', '🇳🇴 Norwegian'],
  ['no', '🇳🇴 Norwegian'],
  ['dan', '🇩🇰 Danish'],
  ['da', '🇩🇰 Danish'],
  ['fin', '🇫🇮 Finnish'],
  ['fi', '🇫🇮 Finnish'],
  ['ell', '🇬🇷 Greek'],
  ['gre', '🇬🇷 Greek'],
  ['el', '🇬🇷 Greek'],
  ['heb', '🇮🇱 Hebrew'],
  ['he', '🇮🇱 Hebrew'],
  ['tha', '🇹🇭 Thai'],
  ['th', '🇹🇭 Thai'],
  ['vie', '🇻🇳 Vietnamese'],
  ['vi', '🇻🇳 Vietnamese'],
  ['ind', '🇮🇩 Indonesian'],
  ['id', '🇮🇩 Indonesian'],
  ['ron', '🇷🇴 Romanian'],
  ['rum', '🇷🇴 Romanian'],
  ['ro', '🇷🇴 Romanian'],
  ['bul', '🇧🇬 Bulgarian'],
  ['bg', '🇧🇬 Bulgarian'],
  ['hrv', '🇭🇷 Croatian'],
  ['hr', '🇭🇷 Croatian'],
  ['srp', '🇷🇸 Serbian'],
  ['sr', '🇷🇸 Serbian'],
  ['slk', '🇸🇰 Slovak'],
  ['slo', '🇸🇰 Slovak'],
  ['sk', '🇸🇰 Slovak'],
  ['slv', '🇸🇮 Slovenian'],
  ['sl', '🇸🇮 Slovenian'],
  ['lit', '🇱🇹 Lithuanian'],
  ['lt', '🇱🇹 Lithuanian'],
  ['lav', '🇱🇻 Latvian'],
  ['lv', '🇱🇻 Latvian'],
  ['est', '🇪🇪 Estonian'],
  ['et', '🇪🇪 Estonian'],
  ['fas', '🇮🇷 Persian'],
  ['per', '🇮🇷 Persian'],
  ['fa', '🇮🇷 Persian'],
  ['msa', '🇲🇾 Malay'],
  ['may', '🇲🇾 Malay'],
  ['ms', '🇲🇾 Malay'],
  ['fil', '🇵🇭 Filipino'],
  ['tl', '🇵🇭 Filipino'],
  ['hin', '🇮🇳 Hindi'],
  ['hi', '🇮🇳 Hindi'],
  ['tam', '🇮🇳 Tamil'],
  ['ta', '🇮🇳 Tamil'],
  ['tel', '🇮🇳 Telugu'],
  ['te', '🇮🇳 Telugu']
]);

const IGNORED_AUDIO_LANGUAGE_TAGS = new Set([
  '',
  'und',
  'unknown',
  'zxx',
  'mul',
  'mis',
  'none',
  'n/a',
  'na',
  'not available',
  'not applicable',
  'unavailable'
]);

function normalizeAudioLanguageTag(value) {
  const raw = String(value === undefined || value === null ? '' : value)
    .trim()
    .toLowerCase();
  if (!raw || IGNORED_AUDIO_LANGUAGE_TAGS.has(raw)) return '';
  const primary = raw.split(/[-_/\s]/)[0];
  if (
    !primary ||
    IGNORED_AUDIO_LANGUAGE_TAGS.has(primary) ||
    !/^[a-z]+$/.test(primary)
  ) {
    return '';
  }
  if (primary.length >= 2 && primary.length <= 3) return primary;
  if (LANGUAGE_TOKENS.has(primary) || AUDIO_LANGUAGE_DISPLAY.has(primary)) {
    return primary;
  }
  return '';
}

function formatAudioLanguageTag(code) {
  const normalized = normalizeAudioLanguageTag(code);
  if (!normalized) return '';
  const display = AUDIO_LANGUAGE_DISPLAY.get(normalized);
  if (display) return display;
  const canonical = LANGUAGE_TOKENS.get(normalized);
  if (canonical === 'ger') return AUDIO_LANGUAGE_DISPLAY.get('ger');
  if (canonical === 'eng') return AUDIO_LANGUAGE_DISPLAY.get('eng');
  if (normalized.length > 3) {
    return `🌐 ${normalized.charAt(0).toUpperCase()}${normalized.slice(1)}`;
  }
  return `🌐 ${normalized.toUpperCase()}`;
}

function canonicalAudioLanguageTag(code) {
  const normalized = normalizeAudioLanguageTag(code);
  if (!normalized) return null;
  return LANGUAGE_TOKENS.get(normalized) || 'other';
}

function normalizeConfiguredLanguage(value) {
  return CONFIG_LANGUAGE_ALIASES.get(String(value).trim().toLowerCase()) || null;
}

module.exports = {
  AMBIGUOUS_SHORT_CODES,
  canonicalAudioLanguageTag,
  formatAudioLanguageTag,
  FLAG_LANGUAGES,
  LANGUAGE_TOKENS,
  UPPER_TWO_LETTER_LANGUAGES,
  normalizeAudioLanguageTag,
  normalizeConfiguredLanguage
};
