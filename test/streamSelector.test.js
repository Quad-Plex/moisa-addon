'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  audioSurroundRank,
  detectAudioLanguages,
  isCamReleaseCandidate,
  isHeavyRemuxCandidate,
  isTrailerOrSampleCandidate,
  normalizeVideoCodec,
  parseQualityBreakdown,
  parseQualityScore,
  parseSeederInfo,
  parseVideoCodec,
  parseSeeders,
  parseSizeBytes,
  selectStreamCandidates
} = require('../src/services/streamSelector');
const { silentLogger } = require('./helpers');

const HASH = (char) => char.repeat(40);

function candidate(overrides = {}) {
  return {
    name: 'Torrentio\n1080p',
    title: 'Movie.2024.1080p.WEB-DL\n👤 10 💾 4 GB ⚙️ Tracker',
    infoHash: HASH('a'),
    fileIdx: 0,
    behaviorHints: { filename: 'Movie.2024.1080p.WEB-DL.mkv' },
    ...overrides
  };
}

test('detectAudioLanguages recognizes German and English flags and text tokens', () => {
  const ger = detectAudioLanguages(
    candidate({
      title: 'Dark.S01.GERMAN.2160p.NF.WEBRip\n👤 10\n🇩🇪'
    })
  );
  assert.equal(ger.hasSignal, true);
  assert.deepEqual([...ger.languages].sort(), ['ger']);

  const eng = detectAudioLanguages(
    candidate({
      title: 'The.Matrix.1999.Eng.Ger.Italian\n👤 5\n🇬🇧 / 🇮🇹'
    })
  );
  assert.equal(eng.languages.has('eng'), true);
  assert.equal(eng.languages.has('ger'), true);
  assert.equal(eng.languages.has('other'), true);

  const slashCodes = detectAudioLanguages(
    candidate({
      title: 'Inception 2010 Bluray 2160p EN/FR/DE/ITA/ES OPUS 5.1'
    })
  );
  assert.equal(slashCodes.languages.has('eng'), true);
  assert.equal(slashCodes.languages.has('ger'), true);
});

test('detectAudioLanguages separates subtitle-only markers from audio evidence', () => {
  const russianWithEnglishOriginalAndGermanSubs = detectAudioLanguages(
    candidate({
      name: 'Torrentio\n4k HDR',
      title:
        'Тьма / Dark ... 7 x MVO + DVO ... + Eng + Original + Sub (Rus Eng Deu Heb)\n' +
        '👤 20 💾 5 GB ⚙️ EXT\n' +
        '🇬🇧 / 🇷🇺 / 🇩🇪 / 🇮🇱',
      behaviorHints: { filename: 'Dark.S01E01.mkv' }
    })
  );
  assert.equal(russianWithEnglishOriginalAndGermanSubs.languages.has('eng'), true);
  assert.equal(russianWithEnglishOriginalAndGermanSubs.languages.has('ger'), false);

  const russianOnlyWithGermanSubs = detectAudioLanguages(
    candidate({
      name: 'Torrentio\n1080p',
      title:
        'Тьма / Dark [S01] MVO + Sub (Rus Eng Deu Heb)\n' +
        '👤 4 💾 2 GB\n' +
        '🇷🇺 / 🇩🇪',
      behaviorHints: { filename: 'Dark.S01E01.mkv' }
    })
  );
  assert.equal(russianOnlyWithGermanSubs.languages.has('ger'), false);
  assert.equal(russianOnlyWithGermanSubs.languages.has('eng'), false);
  assert.equal(russianOnlyWithGermanSubs.languages.has('other'), true);

  const subtitleFlagsOnly = detectAudioLanguages(
    candidate({
      title: 'Some Movie 1080p\nMulti Subs / 🇩🇪'
    })
  );
  assert.equal(subtitleFlagsOnly.languages.has('ger'), false);
  assert.equal(subtitleFlagsOnly.hasSignal, false);
});

test('detectAudioLanguages treats Multi/Dual Audio flags as audio languages', () => {
  const multi = detectAudioLanguages(
    candidate({
      title:
        'The Matrix 1999 UHD Blu-ray 2160p HDR Remux\n' +
        '👤 76 💾 51 GB\n' +
        'Multi Audio / 🇬🇧 / 🇮🇹 / 🇩🇪 / 🇸🇦'
    })
  );
  assert.equal(multi.languages.has('ger'), true);
  assert.equal(multi.languages.has('eng'), true);
  assert.equal(multi.languages.has('other'), true);

  const dual = detectAudioLanguages(
    candidate({
      title: 'Dark.S01.DUAL-AUDIO.GER-ENG.1080p\n👤 12\nDual Audio / 🇬🇧 / 🇩🇪'
    })
  );
  assert.equal(dual.languages.has('ger'), true);
  assert.equal(dual.languages.has('eng'), true);

  const mixed = detectAudioLanguages(
    candidate({
      title: 'Dark Season 1\n👤 12\nMulti Subs / Dual Audio / 🇬🇧 / 🇩🇪'
    })
  );
  assert.equal(mixed.languages.has('ger'), true);
  assert.equal(mixed.languages.has('eng'), true);

  const noSignal = detectAudioLanguages(
    candidate({
      title: 'The.Matrix.1999.RERIP.2160p.UHD.BluRay.x265\n👤 126 💾 35 GB'
    })
  );
  assert.equal(noSignal.hasSignal, false);
});

test('detectAudioLanguages ignores provider Dual Audio catalogue flag lists', () => {
  const porrada = detectAudioLanguages(
    candidate({
      name: 'Torrentio\n1080p',
      title:
        'Porrada 2026 WEB-DL 1080p x264 DUAL 5.1\n' +
        '👤 13 💾 2.39 GB ⚙️ BluDV\n' +
        'Dual Audio / 🇬🇧 / 🇯🇵 / 🇮🇹 / 🇵🇹 / 🇪🇸 / 🇰🇷 / 🇫🇷 / 🇩🇪 / 🇳🇱 / 🇮🇳 / 🇵🇱 / 🇨🇿 / 🇭🇺 / 🇭🇷 / 🇺🇦 / 🇹🇷 / 🇸🇦 / 🇻🇳 / 🇮🇩 / 🇹🇭',
      behaviorHints: { filename: 'Porrada 2026 WEB-DL 1080p x264 DUAL 5.1.mkv' }
    })
  );
  assert.equal(porrada.hasSignal, false);
  assert.equal(porrada.untrustedFlagEvidence, true);
  assert.equal(porrada.languages.has('ger'), false);
  assert.equal(porrada.languages.has('eng'), false);

  // Dual Audio flags that map to only one distinct language are inconsistent.
  const dualSameLanguage = detectAudioLanguages(
    candidate({
      title: 'Movie 2026 1080p\nDual Audio / 🇬🇧 / 🇺🇸'
    })
  );
  assert.equal(dualSameLanguage.hasSignal, false);
  assert.equal(dualSameLanguage.untrustedFlagEvidence, true);

  // A very long Multi Audio flag catalogue is also untrusted.
  const longMulti = detectAudioLanguages(
    candidate({
      title:
        'Movie 2026 1080p\nMulti Audio / 🇬🇧 / 🇯🇵 / 🇮🇹 / 🇵🇹 / 🇪🇸 / 🇰🇷 / 🇫🇷 / 🇩🇪'
    })
  );
  assert.equal(longMulti.hasSignal, false);
  assert.equal(longMulti.untrustedFlagEvidence, true);

  // Explicit title text still wins over an untrusted flag line.
  const explicitTitle = detectAudioLanguages(
    candidate({
      title:
        'Movie 2026 German 1080p\nDual Audio / 🇬🇧 / 🇯🇵 / 🇮🇹 / 🇵🇹 / 🇪🇸 / 🇰🇷 / 🇫🇷 / 🇩🇪'
    })
  );
  assert.equal(explicitTitle.languages.has('ger'), true);
  assert.equal(explicitTitle.languages.has('eng'), false);
});

test('selectStreamCandidates filters a false-language provider row out of GER/ENG results', () => {
  const candidates = [
    candidate({
      infoHash: HASH('1'),
      name: 'Porrada-fake',
      title:
        'Porrada 2026 WEB-DL 1080p x264 DUAL 5.1\n' +
        '👤 13 💾 2.39 GB ⚙️ BluDV\n' +
        'Dual Audio / 🇬🇧 / 🇯🇵 / 🇮🇹 / 🇵🇹 / 🇪🇸 / 🇰🇷 / 🇫🇷 / 🇩🇪 / 🇳🇱 / 🇮🇳 / 🇵🇱 / 🇨🇿 / 🇭🇺 / 🇭🇷 / 🇺🇦 / 🇹🇷 / 🇸🇦 / 🇻🇳 / 🇮🇩 / 🇹🇭',
      behaviorHints: { filename: 'Porrada 2026 WEB-DL 1080p x264 DUAL 5.1.mkv' }
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'Real-GER',
      title: 'Movie.2026.1080p.WEB-DL.GERMAN\n👤 20\n🇩🇪'
    })
  ];
  const logger = silentLogger();
  const result = selectStreamCandidates(
    candidates,
    {
      languages: ['ger', 'eng'],
      sortKeys: ['quality', 'seeders'],
      maxResults: 10,
      context: { type: 'movie', id: 'tt45368240' }
    },
    logger
  );
  assert.deepEqual(result.map((item) => item.name), ['Real-GER']);
  const summary = logger.entries.find(
    (entry) => entry[1] === 'Stream candidates selected'
  );
  assert.equal(summary[2].languageFilteredCount, 1);
});

test('detectAudioLanguages handles ambiguous title words, subtitle lines, and filename-only hints', () => {
  const danTitle = detectAudioLanguages(
    candidate({
      title: 'Dan.in.Real.Life.2007.1080p.BluRay.x264\n👤 50',
      behaviorHints: { filename: 'Dan.in.Real.Life.2007.1080p.BluRay.x264.mkv' }
    })
  );
  assert.equal(danTitle.hasSignal, false);

  const uppercaseCode = detectAudioLanguages(
    candidate({
      title: 'Movie.2024.1080p.DAN\n👤 5'
    })
  );
  assert.equal(uppercaseCode.languages.has('other'), true);

  const separateMultiSubs = detectAudioLanguages(
    candidate({
      title: 'Some.Movie.2024.1080p\nMulti Subs\n👤 50\n🇩🇪'
    })
  );
  assert.equal(separateMultiSubs.languages.has('ger'), false);
  assert.equal(separateMultiSubs.hasSignal, false);

  const prefixedSubtitles = detectAudioLanguages(
    candidate({
      title: 'The.Matrix.1999.1080p\nSubs: English\n👤 50 💾 1 GB'
    })
  );
  assert.equal(prefixedSubtitles.languages.has('eng'), false);
  assert.equal(prefixedSubtitles.hasSignal, false);

  const filenameOnly = detectAudioLanguages(
    candidate({
      name: 'Torrentio\n1080p',
      title: 'Movie.2024.1080p\n👤 20',
      behaviorHints: { filename: 'Movie.2024.German.1080p.mkv' }
    })
  );
  assert.equal(filenameOnly.languages.has('ger'), true);
});

test('detectAudioLanguages handles subtitle punctuation/variants and Spanish/English title forms', () => {
  const deSubs = detectAudioLanguages(
    candidate({ title: 'Movie.2024.1080p.(DE subs)\n👤 5\n🇩🇪' })
  );
  assert.equal(deSubs.languages.has('ger'), false);
  assert.equal(deSubs.hasSignal, false);

  const dottedSubs = detectAudioLanguages(
    candidate({ title: 'Movie.2024.1080p.German.Subs\n👤 5\n🇩🇪' })
  );
  assert.equal(dottedSubs.languages.has('ger'), false);
  assert.equal(dottedSubs.hasSignal, false);

  const subbed = detectAudioLanguages(
    candidate({ title: 'Movie.2024.1080p\n👤 5\n🇩🇪 Subbed' })
  );
  assert.equal(subbed.languages.has('ger'), false);
  assert.equal(subbed.hasSignal, false);

  const subZero = detectAudioLanguages(
    candidate({
      title: 'Sub-Zero.2024.1080p.German.WEB-DL\n👤 5\n🇩🇪'
    })
  );
  assert.equal(subZero.languages.has('ger'), true);

  const subClause = detectAudioLanguages(
    candidate({
      title: 'Movie.2024.1080p\nSub: Eng | Audio: German\n👤 5'
    })
  );
  assert.equal(subClause.languages.has('eng'), false);
  assert.equal(subClause.languages.has('ger'), true);

  const subClauseDub = detectAudioLanguages(
    candidate({
      title: 'Movie.2024.1080p\nSub: Eng Dub: German\n👤 5'
    })
  );
  assert.equal(subClauseDub.languages.has('eng'), false);
  assert.equal(subClauseDub.languages.has('ger'), true);

  const dualAudioSubs = detectAudioLanguages(
    candidate({
      title:
        'Matrix.1999.UHD.BluRay.2160p.AC3.iTA.ENG.Subs.x265-BJL.mkv\n' +
        '👤 3 💾 23.5 GB ⚙️ 1337x\n' +
        '🇬🇧 / 🇮🇹'
    })
  );
  assert.equal(dualAudioSubs.languages.has('eng'), true);
  assert.equal(dualAudioSubs.languages.has('ger'), false);

  const heAac = detectAudioLanguages(
    candidate({
      title: 'Movie.2024.1080p.HE-AAC\n👤 5\n🇩🇪'
    })
  );
  assert.equal(heAac.languages.has('ger'), true);
  assert.equal(heAac.languages.has('other'), false);

  const itTitle = detectAudioLanguages(
    candidate({
      title: 'IT.2017.1080p.BluRay\n👤 5\n🇬🇧'
    })
  );
  assert.equal(itTitle.languages.has('eng'), true);
  assert.equal(itTitle.languages.has('other'), false);

  const engSubThenGerman = detectAudioLanguages(
    candidate({
      title: 'Movie.2024.1080p ENG SUB GERMAN\n👤 5'
    })
  );
  assert.equal(engSubThenGerman.languages.has('eng'), true);
  assert.equal(engSubThenGerman.languages.has('ger'), false);

  const engSubDeuFra = detectAudioLanguages(
    candidate({
      title: 'Movie.2024.1080p ENG SUB DEU FRA\n👤 5'
    })
  );
  assert.equal(engSubDeuFra.languages.has('eng'), true);
  assert.equal(engSubDeuFra.languages.has('ger'), false);

  const trailingSub = detectAudioLanguages(
    candidate({
      title: 'Movie.2024.1080p ENG SUB\n👤 5'
    })
  );
  assert.equal(trailingSub.languages.has('eng'), false);
  assert.equal(trailingSub.hasSignal, false);

  const spanishRelease = detectAudioLanguages(
    candidate({
      name: 'Torrentio\n4k HDR',
      title:
        'Matrix [4K UHDremux][2160p][HDR10][DTS-HD 7.1 Castellano-Dolby TrueHD 7.1-Ingles+Subs][ES-EN]\n' +
        '👤 19 💾 56.19 GB ⚙️ MejorTorrent\n' +
        '🇬🇧 / 🇪🇸',
      behaviorHints: { filename: 'Matrix.4Kremux.mkv' }
    })
  );
  assert.equal(spanishRelease.languages.has('eng'), true);
  assert.equal(spanishRelease.hasSignal, true);
});

test('detectAudioLanguages requires plain flags to be corroborated by audio text', () => {
  const inceptionVito = detectAudioLanguages(
    candidate({
      name: 'Torrentio\n1080p',
      title:
        'Inception.2010.1080p.BluRay... (Eng DDP 5.1 - Hin DD 5.1 DDP 2.0).VITOENCODES\n' +
        '👤 6 💾 5 GB ⚙️ Tracker\n' +
        '🇬🇧 / 🇩🇪 / 🇮🇳',
      behaviorHints: { filename: 'Inception.2010.1080p.BluRay.VITOENCODES.mkv' }
    })
  );
  assert.equal(inceptionVito.languages.has('eng'), true);
  assert.equal(inceptionVito.languages.has('ger'), false);

  const inceptionRussian = detectAudioLanguages(
    candidate({
      name: 'Torrentio\n4k',
      title:
        'Начало / Inception [2010 UHD Blu-ray disc 2160p] Dub + Sub Rus Eng + Original Eng\n' +
        '👤 9 💾 56 GB ⚙️ Rutor\n' +
        '🇬🇧 / 🇷🇺 / 🇩🇪',
      behaviorHints: { filename: 'Inception.2010.UHD.BluRay.mkv' }
    })
  );
  assert.equal(inceptionRussian.languages.has('eng'), true);
  assert.equal(inceptionRussian.languages.has('ger'), false);

  const multiPlainNoText = detectAudioLanguages(
    candidate({
      name: 'Torrentio\n4k DV | HDR',
      title:
        'The.Matrix.1999.2160p.YouTubeMovies.WEB-DL.DDP5.1.HDR.VP9-SomniWare\n' +
        '👤 33 💾 19.47 GB ⚙️ ThePirateBay\n' +
        '🇬🇧 / 🇷🇺 / 🇮🇹 / 🇩🇪 / 🇫🇷',
      behaviorHints: { filename: 'The.Matrix.1999.2160p.WEB-DL.mkv' }
    })
  );
  assert.equal(multiPlainNoText.languages.has('ger'), false);
  assert.equal(multiPlainNoText.hasSignal, false);

  const singlePlainFlag = detectAudioLanguages(
    candidate({
      title: 'Dark.Complete.Series.2017-2020.2160p\n👤 11\n🇩🇪'
    })
  );
  assert.equal(singlePlainFlag.languages.has('ger'), true);

  const explicitForeignCodes = detectAudioLanguages(
    candidate({ title: 'Movie.2024.1080p.FR\n👤 5' })
  );
  assert.equal(explicitForeignCodes.languages.has('other'), true);
  assert.equal(explicitForeignCodes.hasSignal, true);

  const explicitForeignCodes2 = detectAudioLanguages(
    candidate({ title: 'Movie.2024.1080p.ES\n👤 5' })
  );
  assert.equal(explicitForeignCodes2.languages.has('other'), true);
  assert.equal(explicitForeignCodes2.hasSignal, true);
});

test('parseSeeders reads Torrentio seed counts and handles suffixes/missing values', () => {
  assert.equal(parseSeeders({ title: 'Movie\n👤 380 💾 18 GB' }), 380);
  assert.equal(parseSeeders({ title: 'Movie\n👤 0 💾 1 GB' }), 0);
  assert.equal(parseSeeders({ title: 'Movie\n👤 1,234 💾 1 GB' }), 1234);
  assert.equal(parseSeeders({ title: 'Movie\n👤 1.2K 💾 1 GB' }), 1200);
  assert.equal(parseSeeders({ title: 'Movie\n👤 1,234K 💾 1 GB' }), 1234000);
  assert.equal(parseSeeders({ title: 'Movie\n👤 2m 💾 1 GB' }), 2000000);
  assert.equal(parseSeeders({ title: 'Movie without metrics' }), 0);
});

test('parseQualityScore ranks resolution, source, and HDR quality', () => {
  const score = (overrides) => parseQualityScore(candidate(overrides));
  const fourKRemux = score({
    name: 'Torrentio\n4k DV | HDR',
    title: 'Movie.2024.2160p.UHD.BluRay.REMUX.HDR\n👤 5',
    behaviorHints: { filename: 'Movie.2024.2160p.mkv', bingeGroup: 'torrentio|4k|BluRay REMUX|HDR' }
  });
  const fourKWeb = score({
    name: 'Torrentio\n4k HDR',
    title: 'Movie.2024.2160p.WEB-DL.HDR\n👤 5',
    behaviorHints: { filename: 'Movie.2024.2160p.mkv' }
  });
  const fourKSdr = score({
    name: 'Torrentio\n4k',
    title: 'Movie.2024.2160p.WEB-DL\n👤 5',
    behaviorHints: { filename: 'Movie.2024.2160p.mkv' }
  });
  const hdRemux = score({
    name: 'Torrentio\n1080p',
    title: 'Movie.2024.1080p.BluRay.REMUX\n👤 5',
    behaviorHints: { filename: 'Movie.2024.1080p.mkv' }
  });
  const hdWeb = score({
    name: 'Torrentio\n1080p',
    title: 'Movie.2024.1080p.WEB-DL\n👤 5',
    behaviorHints: { filename: 'Movie.2024.1080p.mkv' }
  });
  const sd = score({
    name: 'Torrentio\n480p',
    title: 'Movie.2024.480p.DVDRip\n👤 5',
    behaviorHints: {}
  });
  const cam = score({
    name: 'Torrentio\n4k HDCAM',
    title: 'Movie.2024.2160p.HDCAM\n👤 5',
    behaviorHints: {}
  });
  const camRip = score({
    name: 'Torrentio\n4k',
    title: 'Movie.2024.2160p.CAMRip\n👤 5',
    behaviorHints: {}
  });
  const scrRip = score({
    name: 'Torrentio\n1080p',
    title: 'Movie.2024.1080p.SCRRip\n👤 5',
    behaviorHints: {}
  });
  const bdRemux = score({
    name: 'Torrentio\n4k',
    title: 'Movie.2024.2160p.BDRemux\n👤 5',
    behaviorHints: {}
  });
  const hd1080i = score({
    name: 'Torrentio\n1080p',
    title: 'Movie.2024.1080i.BluRay.REMUX\n👤 5',
    behaviorHints: {}
  });

  assert.ok(fourKRemux > fourKWeb);
  assert.ok(fourKWeb > fourKSdr);
  assert.ok(fourKWeb > hdRemux);
  assert.ok(hdRemux > hdWeb);
  assert.ok(hdWeb > sd);
  assert.equal(cam, 0);
  assert.equal(camRip, 0);
  assert.equal(scrRip, 0);
  assert.ok(bdRemux >= 540);
  assert.ok(hd1080i > 300);
});

test('filters trailer and sample rows while treating .ts containers as normal video', () => {
  const trailer = candidate({
    infoHash: HASH('6'),
    title: 'Movie.2024.2160p.WEB-DL.TRAILER\n👤 500 💾 0.7 GB\n🇬🇧',
    behaviorHints: { filename: 'Movie.2024.Trailer.mkv' }
  });
  const sample = candidate({
    infoHash: HASH('7'),
    title: 'Movie.2024.1080p.WEB-DL\n👤 100 💾 0.1 GB\n🇬🇧',
    behaviorHints: { filename: 'Movie.2024.Sample.mkv' }
  });
  const tsContainer = candidate({
    infoHash: HASH('8'),
    title: 'Movie.2024.1080p.WEB-DL\n👤 100 💾 4 GB\n🇬🇧',
    behaviorHints: { filename: 'Movie.2024.1080p.ts' }
  });
  const telesync = candidate({
    infoHash: HASH('9'),
    title: 'Movie.2024.1080p.TS.x264\n👤 100 💾 2 GB\n🇬🇧',
    behaviorHints: { filename: 'Movie.2024.TS.x264.mkv' }
  });

  assert.equal(isTrailerOrSampleCandidate(trailer), true);
  assert.equal(isTrailerOrSampleCandidate(sample), true);
  assert.equal(isTrailerOrSampleCandidate(tsContainer), false);
  assert.equal(isCamReleaseCandidate(tsContainer), false);
  assert.equal(isCamReleaseCandidate(telesync), true);
  assert.ok(parseQualityScore(tsContainer) > 0);
  assert.equal(parseQualityScore(telesync), 0);

  const logger = silentLogger();
  const selected = selectStreamCandidates(
    [trailer, sample, tsContainer, telesync],
    {
      languages: ['eng'],
      sortKeys: ['quality', 'seeders'],
      maxResults: 1
    },
    logger
  );
  assert.deepEqual(
    selected.map((item) => item.infoHash),
    [tsContainer.infoHash]
  );
  const summary = logger.entries.find(
    (entry) => entry[1] === 'Stream candidates selected'
  );
  assert.equal(summary[2].junkFilteredCount, 2);
});

test('selectStreamCandidates filters languages, prefers GER over ENG, sorts and caps results', () => {
  const candidates = [
    candidate({
      infoHash: HASH('1'),
      name: 'ENG-4K-500',
      title: 'Movie.2024.2160p.WEB-DL\n👤 500\n🇬🇧'
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'GER-1080p-100',
      title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 100\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('3'),
      name: 'GER-4K-10',
      title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 10\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('4'),
      name: 'GER-4K-50',
      title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 50\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('5'),
      name: 'SPA-only',
      title: 'Movie.2024.2160p.WEB-DL\n👤 999\n🇪🇸'
    }),
    candidate({
      infoHash: HASH('6'),
      name: 'Unknown-language',
      title: 'Movie.2024.2160p.WEB-DL\n👤 999'
    }),
    candidate({
      infoHash: HASH('7'),
      name: 'GER-CAM',
      title: 'Movie.2024.2160p.HDCAM.GERMAN\n👤 1000\n🇩🇪'
    })
  ];

  const select = (options = {}) =>
    selectStreamCandidates(candidates, {
      languages: ['ger', 'eng'],
      allowUnknownLanguages: false,
      minSeeders: 0,
      sortKeys: ['quality', 'seeders'],
      maxResults: 10,
      ...options
    });

  assert.deepEqual(
    select().map((item) => item.name),
    [
      'GER-4K-50',
      'GER-4K-10',
      'GER-1080p-100',
      'GER-CAM',
      'ENG-4K-500'
    ]
  );

  assert.deepEqual(
    select({ maxResults: 2 }).map((item) => item.name),
    ['GER-4K-50', 'GER-4K-10']
  );

  assert.deepEqual(
    select({ sortKeys: ['seeders', 'quality'] }).map((item) => item.name),
    [
      'GER-CAM',
      'GER-1080p-100',
      'GER-4K-50',
      'GER-4K-10',
      'ENG-4K-500'
    ]
  );

  assert.deepEqual(
    select({ minSeeders: 20 }).map((item) => item.name),
    ['GER-4K-50', 'GER-1080p-100', 'GER-CAM', 'ENG-4K-500']
  );

  assert.deepEqual(
    select({ languages: ['eng', 'ger'] }).map((item) => item.name),
    [
      'ENG-4K-500',
      'GER-4K-50',
      'GER-4K-10',
      'GER-1080p-100',
      'GER-CAM'
    ]
  );

  assert.deepEqual(
    select({ allowUnknownLanguages: true }).map((item) => item.name),
    [
      'GER-4K-50',
      'GER-4K-10',
      'GER-1080p-100',
      'GER-CAM',
      'ENG-4K-500',
      'Unknown-language'
    ]
  );

  assert.deepEqual(
    select({ languageFallbackOnly: true }).map((item) => item.name),
    ['GER-4K-50', 'GER-4K-10', 'GER-1080p-100', 'GER-CAM']
  );
});

test('selectStreamCandidates languageFallbackOnly uses lower languages only when none survive', () => {
  const candidates = [
    candidate({
      infoHash: HASH('1'),
      name: 'ENG-4K-500',
      title: 'Movie.2024.2160p.WEB-DL\n👤 500\n🇬🇧'
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'GER-4K-20',
      title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 20\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('3'),
      name: 'GER-1080p-5',
      title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 5\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('4'),
      name: 'UNKNOWN-600',
      title: 'Movie.2024.1080p.WEB-DL\n👤 600'
    })
  ];
  const select = (options = {}) =>
    selectStreamCandidates(candidates, {
      languages: ['ger', 'eng'],
      allowUnknownLanguages: true,
      languageFallbackOnly: true,
      minSeeders: 0,
      sortKeys: ['quality', 'seeders'],
      maxResults: 10,
      ...options
    });

  assert.deepEqual(
    select().map((item) => item.name),
    ['GER-4K-20', 'GER-1080p-5']
  );
  assert.deepEqual(
    select({ minSeeders: 10 }).map((item) => item.name),
    ['GER-4K-20']
  );
  assert.deepEqual(
    select({ minSeeders: 30 }).map((item) => item.name),
    ['ENG-4K-500']
  );
  assert.deepEqual(
    select({ minSeeders: 550 }).map((item) => item.name),
    ['UNKNOWN-600']
  );
  assert.deepEqual(
    select({ languages: ['eng', 'ger'] }).map((item) => item.name),
    ['ENG-4K-500']
  );
  assert.deepEqual(
    select({ maxResults: 1 }).map((item) => item.name),
    ['GER-4K-20']
  );
});

test('selectStreamCandidates skips invalid infoHashes and uses stable tie-breaking', () => {
  const candidates = [
    candidate({
      infoHash: 'not-a-hash',
      name: 'invalid',
      title: 'Movie.2024.2160p.WEB-DL\n👤 999\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('a'),
      name: 'first-tie',
      title: 'Movie.2024.1080p.WEB-DL\n👤 10\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('b'),
      name: 'second-tie',
      title: 'Movie.2024.1080p.WEB-DL\n👤 10\n🇩🇪'
    })
  ];

  const result = selectStreamCandidates(candidates, {
    languages: ['ger', 'eng'],
    sortKeys: ['quality', 'seeders'],
    maxResults: 10
  });
  assert.deepEqual(
    result.map((item) => item.name),
    ['first-tie', 'second-tie']
  );
});

test('quality seed floors demote low-seed high-resolution streams within the same language group', () => {
  const candidates = [
    candidate({
      infoHash: HASH('1'),
      name: 'GER-4K-3',
      title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 3\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'GER-1080p-50',
      title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 50\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('3'),
      name: 'ENG-4K-2',
      title: 'Movie.2024.2160p.WEB-DL\n👤 2\n🇬🇧'
    }),
    candidate({
      infoHash: HASH('4'),
      name: 'ENG-1080p-100',
      title: 'Movie.2024.1080p.WEB-DL\n👤 100\n🇬🇧'
    })
  ];
  const select = (options = {}) =>
    selectStreamCandidates(candidates, {
      languages: ['ger', 'eng'],
      sortKeys: ['quality', 'seeders'],
      maxResults: 10,
      qualitySeedFloors: { 5: 5, 3: 2 },
      ...options
    });

  // Strict language-first order puts all German streams (healthy then
  // fallback) ahead of every English stream.
  assert.deepEqual(
    select().map((item) => item.name),
    ['GER-1080p-50', 'GER-4K-3', 'ENG-1080p-100', 'ENG-4K-2']
  );
  assert.deepEqual(
    select({ maxResults: 2 }).map((item) => item.name),
    ['GER-1080p-50', 'GER-4K-3']
  );
  assert.deepEqual(
    select({ qualitySeedFloors: {} }).map((item) => item.name),
    ['GER-4K-3', 'GER-1080p-50', 'ENG-4K-2', 'ENG-1080p-100']
  );
});

test('strictly orders German quality/well-seeded, German fallback, English quality/well-seeded, English fallback', () => {
  const candidates = [
    candidate({
      infoHash: HASH('1'),
      name: 'GER-4K-good',
      title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 50\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'GER-1080p-good',
      title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 200\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('3'),
      name: 'GER-4K-lowseed',
      title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 3\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('4'),
      name: 'ENG-4K-good',
      title: 'Movie.2024.2160p.WEB-DL\n👤 50\n🇬🇧'
    }),
    candidate({
      infoHash: HASH('5'),
      name: 'ENG-1080p-good',
      title: 'Movie.2024.1080p.WEB-DL\n👤 200\n🇬🇧'
    }),
    candidate({
      infoHash: HASH('6'),
      name: 'ENG-4K-lowseed',
      title: 'Movie.2024.2160p.WEB-DL\n👤 3\n🇬🇧'
    })
  ];
  const result = selectStreamCandidates(candidates, {
    languages: ['ger', 'eng'],
    sortKeys: ['quality', 'seeders'],
    maxResults: 10,
    qualitySeedFloors: { 5: 5, 3: 2 }
  });
  assert.deepEqual(
    result.map((item) => item.name),
    [
      'GER-4K-good',
      'GER-1080p-good',
      'GER-4K-lowseed',
      'ENG-4K-good',
      'ENG-1080p-good',
      'ENG-4K-lowseed'
    ]
  );
});

test('4K remuxes are not demoted when bandwidth, size and heavy-remux demotion are disabled', () => {
  const candidates = [
    candidate({
      infoHash: HASH('1'),
      name: 'GER-4K-REMUX-66GB',
      title: 'Movie.2009.2160p.BluRay.REMUX.HEVC.GERMAN\n👤 16 💾 66.7 GB\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'GER-1080p-8GB',
      title: 'Movie.2009.1080p.WEB-DL.HEVC.GERMAN\n👤 100 💾 8 GB\n🇩🇪'
    })
  ];
  const logger = silentLogger();
  const result = selectStreamCandidates(
    candidates,
    {
      languages: ['ger', 'eng'],
      sortKeys: ['quality', 'seeders'],
      maxResults: 10,
      qualitySeedFloors: { 5: 8, 3: 4 },
      heavyRemuxMinSeeders: 0,
      sizeDemotionBytes: 0,
      maxBitrateMbps: 0,
      runtimeMinutes: 153,
      demoteVideoCodecs: []
    },
    logger
  );
  assert.deepEqual(
    result.map((item) => item.name),
    ['GER-4K-REMUX-66GB', 'GER-1080p-8GB']
  );
  const summary = logger.entries.find(
    (entry) => entry[1] === 'Stream candidates selected'
  );
  assert.equal(summary[2].bitrateDemotedCount, 0);
  assert.equal(summary[2].oversizeDemotedCount, 0);
  assert.equal(summary[2].remuxLowSeedDemotedCount, 0);
});

test('selectStreamCandidates filters probed-language mismatches and demotes slow-metadata streams', () => {
  const candidates = [
    candidate({
      infoHash: HASH('1'),
      name: 'GER-4K-slow',
      title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 500\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'GER-1080p-probed-french',
      title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 50\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('3'),
      name: 'GER-1080p-healthy',
      title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 10\n🇩🇪'
    })
  ];
  const logger = silentLogger();
  const result = selectStreamCandidates(
    candidates,
    {
      languages: ['ger', 'eng'],
      sortKeys: ['quality', 'seeders'],
      maxResults: 10,
      isSlow: (_candidate, infoHash) => infoHash === HASH('1'),
      isLanguageMismatched: (_candidate, infoHash) =>
        infoHash === HASH('2'),
      context: { type: 'movie', id: 'tt1' }
    },
    logger
  );
  assert.deepEqual(
    result.map((item) => item.name),
    ['GER-1080p-healthy', 'GER-4K-slow']
  );
  const summary = logger.entries.find(
    (entry) => entry[1] === 'Stream candidates selected'
  );
  assert.equal(summary[2].probedLanguageFilteredCount, 1);
  assert.equal(summary[2].slowMetadataDemotedCount, 1);
});

test('selectStreamCandidates removes confirmed unhealthy swarms and backfills', () => {
  const logger = silentLogger();
  const candidates = [
    candidate({
      infoHash: HASH('1'),
      name: 'GER-4K-3',
      title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 3\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'GER-1080p-50',
      title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 50\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('3'),
      name: 'GER-4K-dead',
      title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 500\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('4'),
      name: 'ENG-1080p-80',
      title: 'Movie.2024.1080p.WEB-DL\n👤 80\n🇬🇧'
    })
  ];
  const result = selectStreamCandidates(
    candidates,
    {
      languages: ['ger', 'eng'],
      sortKeys: ['quality', 'seeders'],
      maxResults: 3,
      qualitySeedFloors: { 5: 5 },
      isUnhealthy: (_candidate, infoHash) => infoHash === HASH('3'),
      context: { type: 'movie', id: 'tt1' }
    },
    logger
  );
  assert.deepEqual(
    result.map((item) => item.name),
    ['GER-1080p-50', 'GER-4K-3', 'ENG-1080p-80']
  );
  assert.ok(
    logger.entries.some(
      (entry) =>
        entry[0] === 'debug' &&
        entry[2].unhealthyFilteredCount === 1 &&
        entry[2].seedFloorDemotedCount === 1
    )
  );
});

test('confirmed dead German streams do not block English language fallback', () => {
  const candidates = [
    candidate({
      infoHash: HASH('1'),
      name: 'GER-dead',
      title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 500\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'ENG-live',
      title: 'Movie.2024.1080p.WEB-DL\n👤 50\n🇬🇧'
    })
  ];
  const result = selectStreamCandidates(candidates, {
    languages: ['ger', 'eng'],
    languageFallbackOnly: true,
    sortKeys: ['quality', 'seeders'],
    maxResults: 10,
    isUnhealthy: (_candidate, infoHash) => infoHash === HASH('1')
  });
  assert.deepEqual(
    result.map((item) => item.name),
    ['ENG-live']
  );
});

test('selectStreamCandidates demotes low-seed 4K remux sources below healthy candidates', () => {
  const candidates = [
    candidate({
      infoHash: HASH('1'),
      name: 'GER-4K-REMUX-20',
      title: 'Movie.2024.2160p.UHD.BluRay.REMUX.GERMAN\n👤 20\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'GER-4K-WEB-5',
      title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 5\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('3'),
      name: 'GER-4K-REMUX-8',
      title: 'Movie.2024.2160p.UHD.BluRay.REMUX.GERMAN\n👤 8\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('4'),
      name: 'GER-1080p-50',
      title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 50\n🇩🇪'
    })
  ];
  const select = (options = {}) =>
    selectStreamCandidates(candidates, {
      languages: ['ger'],
      sortKeys: ['quality', 'seeders'],
      maxResults: 10,
      qualitySeedFloors: { 5: 5, 3: 2 },
      heavyRemuxMinSeeders: 15,
      ...options
    });
  assert.deepEqual(
    select().map((item) => item.name),
    ['GER-4K-REMUX-20', 'GER-4K-WEB-5', 'GER-1080p-50', 'GER-4K-REMUX-8']
  );
  assert.deepEqual(
    select({ heavyRemuxMinSeeders: 0 }).map((item) => item.name),
    [
      'GER-4K-REMUX-20',
      'GER-4K-REMUX-8',
      'GER-4K-WEB-5',
      'GER-1080p-50'
    ]
  );
});

test('parseSeederInfo distinguishes missing seeders from an explicit zero', () => {
  assert.deepEqual(parseSeederInfo({ title: 'Movie without metrics' }), {
    known: false,
    count: 0
  });
  assert.deepEqual(parseSeederInfo({ title: 'Movie\n👤 0 💾 1 GB' }), {
    known: true,
    count: 0
  });
  assert.deepEqual(parseSeederInfo({ title: 'Movie\n👤 1.2K 💾 1 GB' }), {
    known: true,
    count: 1200
  });
  assert.deepEqual(parseSeederInfo({ title: 'Movie\n👤 nope 💾 1 GB' }), {
    known: true,
    count: 0
  });
});

test('parseSizeBytes reads Torrentio/Comet byte sizes and videoSize fallback', () => {
  assert.equal(parseSizeBytes({ title: 'Movie\n💾 3.8 GB 🔎' }), Math.round(3.8 * 1024 ** 3));
  assert.equal(parseSizeBytes({ title: 'Movie\n💾 800 MB' }), 800 * 1024 ** 2);
  assert.equal(parseSizeBytes({ title: 'Movie\n💾 1.5 TB' }), Math.round(1.5 * 1024 ** 4));
  assert.equal(parseSizeBytes({ title: 'Movie\n💾 1,234.5 GB' }), Math.round(1234.5 * 1024 ** 3));
  assert.equal(parseSizeBytes({ title: 'Movie\n💾 1.234,5 GB' }), Math.round(1234.5 * 1024 ** 3));
  assert.equal(
    parseSizeBytes({ title: 'Movie', behaviorHints: { videoSize: 4035020625 } }),
    4035020625
  );
  assert.equal(parseSizeBytes({ title: 'Movie' }), null);
  assert.equal(parseSizeBytes({ title: 'Movie\n💾 nope GB' }), null);
  assert.equal(parseSizeBytes({ title: 'Movie\n💾 0 GB' }), null);
  assert.equal(parseSizeBytes({ title: 'Movie', behaviorHints: { videoSize: -1 } }), null);
  assert.equal(
    parseSizeBytes({ title: 'Movie\n📺 BluRay\n📦 75.20 GB 👤 1\n🌐 English + German' }),
    Math.round(75.2 * 1024 ** 3)
  );
  assert.equal(
    parseSizeBytes({ title: 'Movie\n📦 14.12 GB' }),
    Math.round(14.12 * 1024 ** 3)
  );
});

test('unknown seeder counts pass minSeeders and skip seeder floors, explicit zero is filtered', () => {
  const candidates = [
    candidate({
      infoHash: HASH('1'),
      name: 'COMET-small-unknown',
      title: 'Movie.2002.2160p.AV1.ENG\n💾 3.8 GB\n🇬🇧'
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'COMET-small-zero',
      title: 'Movie.2002.2160p.AV1.ENG\n👤 0 💾 3.8 GB\n🇬🇧'
    }),
    candidate({
      infoHash: HASH('3'),
      name: 'COMET-4K-known-low',
      title: 'Movie.2002.2160p.WEB-DL.ENG\n👤 3 💾 12 GB\n🇬🇧'
    })
  ];
  const result = selectStreamCandidates(candidates, {
    languages: ['eng'],
    minSeeders: 1,
    qualitySeedFloors: { 5: 5 },
    sortKeys: ['quality', 'seeders'],
    maxResults: 10
  });
  assert.deepEqual(
    result.map((item) => item.name),
    ['COMET-4K-known-low', 'COMET-small-unknown']
  );
});

test('oversize candidates are demoted below smaller healthy streams', () => {
  const candidates = [
    candidate({
      infoHash: HASH('1'),
      name: 'GER-4K-REMUX-50SEEDS-75GB',
      title: 'Movie.2002.2160p.BluRay.REMUX.GERMAN\n👤 50 💾 75 GB\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'GER-4K-AV1-3.8GB',
      title: 'Movie.2002.2160p.AV1.GERMAN\n💾 3.8 GB\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('3'),
      name: 'GER-1080p-HEVC-2.7GB',
      title: 'Movie.2002.1080p.BluRay.x265.GERMAN\n💾 2.7 GB\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('4'),
      name: 'GER-4K-WEB-15GB',
      title: 'Movie.2002.2160p.WEB-DL.GERMAN\n👤 8 💾 15 GB\n🇩🇪'
    })
  ];
  const options = {
    languages: ['ger'],
    sortKeys: ['quality', 'seeders'],
    maxResults: 10,
    qualitySeedFloors: { 5: 5 },
    sizeDemotionBytes: 20 * 1024 ** 3
  };
  const logger = silentLogger();
  const result = selectStreamCandidates(candidates, options, logger);
  assert.deepEqual(
    result.map((item) => item.name),
    [
      'GER-4K-WEB-15GB',
      'GER-4K-AV1-3.8GB',
      'GER-1080p-HEVC-2.7GB',
      'GER-4K-REMUX-50SEEDS-75GB'
    ]
  );
  const summary = logger.entries.find(
    (entry) => entry[1] === 'Stream candidates selected'
  );
  assert.equal(summary[2].oversizeDemotedCount, 1);

  assert.deepEqual(
    selectStreamCandidates(candidates, { ...options, sizeDemotionBytes: 0 }).map(
      (item) => item.name
    ),
    [
      'GER-4K-REMUX-50SEEDS-75GB',
      'GER-4K-WEB-15GB',
      'GER-4K-AV1-3.8GB',
      'GER-1080p-HEVC-2.7GB'
    ]
  );
});

test('detectAudioLanguages treats comma-separated bracketed language lists as audio', () => {
  const result = detectAudioLanguages(
    candidate({
      title:
        'Harry Potter und der Halbblutprinz (2009) [2160p] [HDR] [5.1, 7.1] [ger, eng] [Vio].mkv\n👤 7 💾 20.32 GB\n🌎/🇬🇧/🇩🇪'
    })
  );
  assert.equal(result.languages.has('ger'), true);
  assert.equal(result.languages.has('eng'), true);
  assert.equal(result.hasSignal, true);
});

test('detectAudioLanguages handles bracketed codes, title words and subtitle catalogues', () => {
  const repeatedBracket = detectAudioLanguages(
    candidate({
      title:
        'National Lampoons Christmas Vacation (1989) (WEBDL-2160p h265 DV HDR10 EAC3 5.1 [EN] [EN]) MrPanda\n👤 10',
      behaviorHints: { filename: 'Christmas.Vacation.mkv' }
    })
  );
  assert.equal(repeatedBracket.languages.has('eng'), true);

  const bracketCodes = detectAudioLanguages(
    candidate({
      title: 'Movie.2024.1080p [IT]\n👤 5',
      behaviorHints: { filename: 'Movie.mkv' }
    })
  );
  assert.equal(bracketCodes.languages.has('other'), true);
  assert.equal(bracketCodes.hasSignal, true);

  const lowercaseBracket = detectAudioLanguages(
    candidate({
      title: 'Movie.2024.1080p [en]\n👤 5',
      behaviorHints: { filename: 'Movie.mkv' }
    })
  );
  assert.equal(lowercaseBracket.languages.has('eng'), true);

  const countryBracket = detectAudioLanguages(
    candidate({
      title: 'Movie.2024.1080p [UK]\n👤 5',
      behaviorHints: { filename: 'Movie.mkv' }
    })
  );
  assert.equal(countryBracket.hasSignal, false);

  const bracketPairOnly = detectAudioLanguages(
    candidate({
      title: 'Movie.2024.1080p [ES-EN]\n👤 5',
      behaviorHints: { filename: 'Movie.mkv' }
    })
  );
  assert.equal(bracketPairOnly.hasSignal, false);

  const blackClover = detectAudioLanguages(
    candidate({
      name: 'Torrentio\n1080p',
      title:
        '[Erai-raws] Black Clover (TV) - 001 ~ 170 [1080p][BATCH][Multiple Subtitle] [ENG][POR-BR][SPA-LA][SPA][ARA][FRE][GER]\n👤 6',
      behaviorHints: { filename: 'Black.Clover.mkv' }
    })
  );
  assert.equal(blackClover.languages.has('eng'), false);
  assert.equal(blackClover.languages.has('ger'), false);
  assert.equal(blackClover.hasSignal, false);

  const castellanoInglesSubs = detectAudioLanguages(
    candidate({
      name: 'Torrentio\n4k HDR',
      title:
        'Dune [4K UHDremux][2160p][HDR10][AC3 5.1 Castellano-TrueHD 7.1-Ingles+Subs][ES-EN]\n' +
        '👤 22 💾 68.65 GB ⚙️ MejorTorrent\n🇬🇧 / 🇪🇸',
      behaviorHints: { filename: 'Dune.mkv' }
    })
  );
  assert.equal(castellanoInglesSubs.languages.has('eng'), true);
  assert.equal(castellanoInglesSubs.languages.has('other'), true);

  const plusEngSub = detectAudioLanguages(
    candidate({
      name: 'Torrentio\n4k',
      title:
        'Рождественские каникулы / National Lampoon\'s Christmas Vacation [1989 BDRemux 1080p] Dub + MVO + AVO (Карповский) + UKR (1+1) + ENG + Sub\n' +
        '👤 5 💾 14.23 GB ⚙️ Rutracker\n🇬🇧 / 🇷🇺 / 🇺🇦',
      behaviorHints: { filename: 'Christmas.mkv' }
    })
  );
  assert.equal(plusEngSub.languages.has('eng'), true);

  for (const title of [
    'Movie.2024.1080p.ENG-SUB\n👤 5',
    'Movie.2024.1080p.German-Subs\n👤 5',
    'Movie.2024.1080p.GERMAN-SUBBED\n👤 5'
  ]) {
    const subtitleSuffix = detectAudioLanguages(
      candidate({
        title,
        behaviorHints: { filename: 'Movie.mkv' }
      })
    );
    assert.equal(subtitleSuffix.hasSignal, false, title);
  }
});

test('detectAudioLanguages strips Cinemeta movie titles before language detection', () => {
  const frenchConnection = candidate({
    name: 'Torrentio\n1080p',
    title:
      'The.French.Connection.1971.REMASTERED.1080p.BluRay.H264-GoodFilm\n👤 168',
    behaviorHints: {
      filename: 'The.French.Connection.1971.REMASTERED.1080p.BluRay.H264-GoodFilm.mkv'
    }
  });
  assert.equal(detectAudioLanguages(frenchConnection).languages.has('other'), true);
  assert.equal(
    detectAudioLanguages(frenchConnection, {
      ignoreTitles: ['The French Connection']
    }).hasSignal,
    false
  );

  const frenchRelease = candidate({
    title: 'The.French.Connection.1971.1080p.FRENCH.BluRay\n👤 5',
    behaviorHints: {
      filename: 'The.French.Connection.1971.1080p.FRENCH.BluRay.mkv'
    }
  });
  assert.equal(
    detectAudioLanguages(frenchRelease, {
      ignoreTitles: ['The French Connection']
    }).languages.has('other'),
    true
  );

  const germanDoctor = candidate({
    title: 'The German Doctor 2013 1080p WEBRip\n👤 3',
    behaviorHints: { filename: 'The German Doctor 2013 1080p WEBRip.mkv' }
  });
  assert.equal(detectAudioLanguages(germanDoctor).languages.has('ger'), true);
  assert.equal(
    detectAudioLanguages(germanDoctor, {
      ignoreTitles: ['The German Doctor', 'Wakolda']
    }).hasSignal,
    false
  );

  const titleIsLanguage = candidate({
    title: 'English.2024.1080p.ENGLISH.BluRay\n👤 20',
    behaviorHints: { filename: 'English.2024.1080p.ENGLISH.BluRay.mkv' }
  });
  assert.equal(
    detectAudioLanguages(titleIsLanguage, { ignoreTitles: ['English'] })
      .languages.has('eng'),
    true
  );

  const apostropheTitle = candidate({
    title: 'Schindlers.List.1993.1080p.GERMAN.BluRay\n👤 20',
    behaviorHints: { filename: 'Schindlers.List.1993.1080p.GERMAN.BluRay.mkv' }
  });
  const apostropheDetected = detectAudioLanguages(apostropheTitle, {
    ignoreTitles: ["Schindler's List"]
  });
  assert.equal(apostropheDetected.languages.has('ger'), true);
});

test('detectAudioLanguages trusts verified Multi Audio catalogues only on MULTi releases', () => {
  const multiAudio = detectAudioLanguages(
    candidate({
      name: 'Torrentio\n4k',
      title:
        'Project.Hail.Mary.2026.1080p.BluRay.Remux.MULTi.TrueHD.Atmos.H264-BTM\n' +
        '👤 217 💾 40.19 GB ⚙️ ThePirateBay\n' +
        'Multi Audio / 🇬🇧 / 🇯🇵 / 🇷🇺 / 🇮🇹 / 🇵🇹 / 🇪🇸 / 🇰🇷 / 🇨🇳 / 🇫🇷 / 🇩🇪 / 🇳🇱 / 🇮🇳 / 🇵🇱 / 🇨🇿 / 🇭🇺 / 🇧🇬 / 🇭🇷 / 🇩🇰 / 🇸🇪 / 🇳🇴 / 🇹🇷 / 🇸🇦 / 🇮🇱 / 🇮🇩 / 🇹🇭',
      behaviorHints: {
        filename:
          'Project.Hail.Mary.2026.1080p.BluRay.Remux.MULTi.TrueHD.Atmos.H264-BTM.mkv'
      }
    })
  );
  assert.equal(multiAudio.untrustedFlagEvidence, false);
  assert.equal(multiAudio.languages.has('eng'), true);
  assert.equal(multiAudio.languages.has('ger'), true);

  const longMultiWithoutMultiRelease = detectAudioLanguages(
    candidate({
      title:
        'Movie 2026 1080p\nMulti Audio / 🇬🇧 / 🇯🇵 / 🇮🇹 / 🇵🇹 / 🇪🇸 / 🇰🇷 / 🇫🇷 / 🇩🇪',
      behaviorHints: { filename: 'Movie.2026.mkv' }
    })
  );
  assert.equal(longMultiWithoutMultiRelease.untrustedFlagEvidence, true);
  assert.equal(longMultiWithoutMultiRelease.hasSignal, false);
});

test('selectStreamCandidates infers original language for untagged candidates only', () => {
  const candidates = [
    candidate({
      infoHash: HASH('1'),
      name: 'german-low',
      title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 20\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'untagged-high',
      title: 'Movie.2024.2160p.WEB-DL\n👤 500'
    }),
    candidate({
      infoHash: HASH('3'),
      name: 'tagged-other-high',
      title: 'Movie.2024.2160p.WEB-DL.SPANISH\n👤 800\n🇪🇸'
    })
  ];
  const options = {
    languages: ['ger', 'eng'],
    sortKeys: ['quality', 'seeders'],
    maxResults: 10,
    originalLanguage: 'eng'
  };
  const withoutInference = selectStreamCandidates(
    candidates,
    { ...options, inferOriginalLanguage: false },
    silentLogger()
  );
  assert.deepEqual(
    withoutInference.map((item) => item.name),
    ['german-low']
  );

  const logger = silentLogger();
  const withInference = selectStreamCandidates(
    candidates,
    { ...options, inferOriginalLanguage: true },
    logger
  );
  assert.deepEqual(
    withInference.map((item) => item.name),
    ['german-low', 'untagged-high']
  );
  const summary = logger.entries.find(
    (entry) => entry[1] === 'Stream candidates selected'
  );
  assert.equal(summary[2].originLanguageInferredCount, 1);

  const foreignOrigin = selectStreamCandidates(
    candidates,
    { ...options, inferOriginalLanguage: true, originalLanguage: null },
    silentLogger()
  );
  assert.deepEqual(
    foreignOrigin.map((item) => item.name),
    ['german-low']
  );
});

test('selectStreamCandidates promotes probed configured languages and filters complete mismatches', () => {
  const candidates = [
    candidate({
      infoHash: HASH('1'),
      name: 'german-low',
      title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 100\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'mismatch-high',
      title: 'Movie.2024.2160p.WEB-DL.GERMAN\n👤 50\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('3'),
      name: 'probed-high',
      title: 'Movie.2024.2160p.WEB-DL\n👤 10'
    }),
    candidate({
      infoHash: HASH('4'),
      name: 'untagged-inferred-high',
      title: 'Movie.2024.2160p.WEB-DL\n👤 500'
    }),
    candidate({
      infoHash: HASH('5'),
      name: 'english-low',
      title: 'Movie.2024.1080p.WEB-DL.ENGLISH\n👤 5\n🇬🇧'
    }),
    candidate({
      infoHash: HASH('6'),
      name: 'untagged-inferred-low',
      title: 'Movie.2024.1080p.WEB-DL\n👤 20'
    }),
    candidate({
      infoHash: HASH('7'),
      name: 'incomplete-probe-high',
      title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 30\n🇩🇪'
    })
  ];
  const probed = new Map([
    [HASH('2'), { languages: ['por', 'fra'], complete: true }],
    [HASH('3'), { languages: ['ger', 'eng'], complete: true }],
    [HASH('4'), { languages: ['fra'], complete: true }],
    [HASH('7'), { languages: ['por'], complete: false }]
  ]);
  const logger = silentLogger();
  const result = selectStreamCandidates(
    candidates,
    {
      languages: ['ger', 'eng'],
      sortKeys: ['quality', 'seeders'],
      maxResults: 10,
      originalLanguage: 'eng',
      inferOriginalLanguage: true,
      getProbedLanguageInfo: (_candidate, infoHash) =>
        probed.get(infoHash) || null
    },
    logger
  );
  assert.deepEqual(
    result.map((item) => item.name),
    [
      'probed-high',
      'german-low',
      'incomplete-probe-high',
      'untagged-inferred-low',
      'english-low'
    ]
  );
  const summary = logger.entries.find(
    (entry) => entry[1] === 'Stream candidates selected'
  );
  assert.equal(summary[2].probedLanguageFilteredCount, 2);
  assert.equal(summary[2].probedLanguagePromotedCount, 1);
  assert.equal(summary[2].originLanguageInferredCount, 1);
});

test('detectAudioLanguages strips repeated title occurrences across filename path segments', () => {
  const repeatedPathTitle = candidate({
    title: 'The German Doctor 2013 1080p WEBRip\n👤 3',
    behaviorHints: {
      filename: 'The.German.Doctor/The.German.Doctor.2013.mkv'
    }
  });
  assert.equal(
    detectAudioLanguages(repeatedPathTitle, {
      ignoreTitles: ['The German Doctor', 'Wakolda']
    }).hasSignal,
    false
  );

  const repeatedSingleWord = candidate({
    title: 'Movie.2024.1080p.WEB-DL\n👤 3',
    behaviorHints: {
      filename: 'English/English.2024.1080p.ENGLISH.mkv'
    }
  });
  assert.equal(
    detectAudioLanguages(repeatedSingleWord, { ignoreTitles: ['English'] })
      .languages.has('eng'),
    true
  );
});

test('detectAudioLanguages caps ignore-title token and character lengths', () => {
  const manyTokensTitle = Array.from(
    { length: 33 },
    (_, index) => `word${index}`
  ).join(' ');
  const longCharTitle = 'a'.repeat(300);
  const c1 = candidate({
    title: `${manyTokensTitle} GERMAN\n👤 5`,
    behaviorHints: { filename: 'Movie.mkv' }
  });
  assert.equal(
    detectAudioLanguages(c1, { ignoreTitles: [manyTokensTitle] }).languages.has(
      'ger'
    ),
    true
  );
  const c2 = candidate({
    title: `${longCharTitle} GERMAN\n👤 5`,
    behaviorHints: { filename: 'Movie.mkv' }
  });
  assert.equal(
    detectAudioLanguages(c2, { ignoreTitles: [longCharTitle] }).languages.has(
      'ger'
    ),
    true
  );
});

test('demotes incompatible video codecs and excessive bitrate below playable encodes', () => {
  const candidates = [
    candidate({
      infoHash: HASH('1'),
      name: 'GER-4K-AV1-3.4GB',
      title: 'Movie.2009.2160p.AV1.GERMAN\n💾 3.4 GB\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'GER-4K-REMUX-66GB',
      title: 'Movie.2009.2160p.BluRay.REMUX.HEVC.GERMAN\n👤 20 💾 66.7 GB\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('3'),
      name: 'GER-4K-HEVC-18GB',
      title: 'Movie.2009.2160p.WEB-DL.HEVC.GERMAN\n👤 50 💾 18 GB\n🇩🇪'
    })
  ];
  const options = {
    languages: ['ger'],
    sortKeys: ['quality', 'seeders'],
    maxResults: 10,
    qualitySeedFloors: { 5: 8 },
    heavyRemuxMinSeeders: 15,
    runtimeMinutes: 153,
    maxBitrateMbps: 30,
    demoteVideoCodecs: ['av1', 'vc1']
  };
  const logger = silentLogger();
  const result = selectStreamCandidates(candidates, options, logger);
  assert.deepEqual(
    result.map((item) => item.name),
    ['GER-4K-HEVC-18GB', 'GER-4K-AV1-3.4GB', 'GER-4K-REMUX-66GB']
  );
  const summary = logger.entries.find(
    (entry) => entry[1] === 'Stream candidates selected'
  );
  assert.equal(summary[2].codecDemotedCount, 1);
  assert.equal(summary[2].bitrateDemotedCount, 1);

  // Without the bitrate budget and codec demotion the old quality-first order
  // would put the remux first; explicit options keep that behavior available.
  const legacy = selectStreamCandidates(candidates, {
    ...options,
    maxBitrateMbps: 0,
    demoteVideoCodecs: [],
    sizeDemotionBytes: 0
  });
  assert.deepEqual(
    legacy.map((item) => item.name),
    ['GER-4K-REMUX-66GB', 'GER-4K-HEVC-18GB', 'GER-4K-AV1-3.4GB']
  );
});

test('uses swarm health peer counts for Comet candidates with unknown seeders', () => {
  const candidates = [
    candidate({
      infoHash: HASH('1'),
      name: 'COMET-known-low',
      title: 'Movie.2009.1080p.BluRay.HEVC.GERMAN\n👤 3 💾 3 GB\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'COMET-unverified',
      title: 'Movie.2009.1080p.BluRay.HEVC.GERMAN\n💾 3 GB\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('3'),
      name: 'COMET-verified',
      title: 'Movie.2009.2160p.WEB-DL.HEVC.GERMAN\n💾 8 GB\n🇩🇪'
    })
  ];
  const result = selectStreamCandidates(candidates, {
    languages: ['ger'],
    sortKeys: ['quality', 'seeders'],
    maxResults: 10,
    qualitySeedFloors: { 5: 8, 3: 4 },
    getSwarmHealth: (_candidate, infoHash) =>
      infoHash === HASH('3')
        ? { healthy: true, activePeers: 12, connectedSeeders: 10 }
        : null
  });
  assert.deepEqual(
    result.map((item) => item.name),
    ['COMET-verified', 'COMET-known-low', 'COMET-unverified']
  );
});

test('parseVideoCodec and normalizeVideoCodec handle common release tags', () => {
  assert.equal(parseVideoCodec({ title: 'Movie.HEVC10.1080p' }), 'hevc');
  assert.equal(parseVideoCodec({ title: 'Movie.AVC1.1080p' }), 'h264');
  assert.equal(parseVideoCodec({ title: 'Movie.x264.DTS' }), 'h264');
  assert.equal(parseVideoCodec({ title: 'Movie.x265.10bit' }), 'hevc');
  assert.equal(parseVideoCodec({ title: 'Movie.AV1.HDR' }), 'av1');
  assert.equal(parseVideoCodec({ title: 'Movie.VC-1.REMUX' }), 'vc1');
  assert.equal(parseVideoCodec({ title: 'Movie.nAV1gator.mkv' }), null);
  assert.equal(normalizeVideoCodec('x265'), 'hevc');
  assert.equal(normalizeVideoCodec('vc-1'), 'vc1');
  assert.equal(normalizeVideoCodec('mpeg2video'), 'mpeg2');
  assert.equal(normalizeVideoCodec('weirdcodec'), null);
});

test('active peers alone do not count as connected seeders for Comet promotion', () => {
  const candidates = [
    candidate({
      infoHash: HASH('1'),
      name: 'COMET-known-low',
      title: 'Movie.2009.1080p.BluRay.HEVC.GERMAN\n👤 3 💾 3 GB\n🇩🇪'
    }),
    candidate({
      infoHash: HASH('2'),
      name: 'COMET-leechers-only',
      title: 'Movie.2009.2160p.WEB-DL.HEVC.GERMAN\n💾 8 GB\n🇩🇪'
    })
  ];
  const result = selectStreamCandidates(candidates, {
    languages: ['ger'],
    sortKeys: ['quality', 'seeders'],
    maxResults: 10,
    qualitySeedFloors: { 5: 8, 3: 4 },
    getSwarmHealth: () => ({
      healthy: true,
      activePeers: 12,
      connectedSeeders: 0
    })
  });
  assert.deepEqual(
    result.map((item) => item.name),
    ['COMET-known-low', 'COMET-leechers-only']
  );
});

test('localized-title fallback is demoted within its language but still precedes English', () => {
  const localizedGerman = candidate({
    infoHash: HASH('a'),
    name: 'Torrentio\n1080p',
    title:
      'Die Verurteilten (1994) [1080p] [ger eng]\n👤 20 💾 3 GB',
    behaviorHints: { filename: 'Die.Verurteilten.1994.1080p.mkv' },
    titleMismatch: true
  });
  const matchedGerman = candidate({
    infoHash: HASH('b'),
    name: 'Torrentio\n1080p',
    title: 'Shawshank.Redemption.1994.1080p.GERMAN\n👤 5 💾 3 GB',
    behaviorHints: { filename: 'Shawshank.Redemption.1994.1080p.GERMAN.mkv' }
  });
  const matchedEnglish = candidate({
    infoHash: HASH('c'),
    name: 'Torrentio\n4k',
    title: 'The.Shawshank.Redemption.1994.2160p.WEB-DL.ENGLISH\n👤 100 💾 10 GB',
    behaviorHints: {
      filename: 'The.Shawshank.Redemption.1994.2160p.WEB-DL.ENGLISH.mkv'
    }
  });
  const result = selectStreamCandidates(
    [matchedEnglish, localizedGerman, matchedGerman],
    {
      languages: ['ger', 'eng'],
      sortKeys: ['quality', 'seeders'],
      maxResults: 10
    },
    silentLogger()
  );
  assert.deepEqual(
    result.map((item) => item.infoHash),
    [HASH('b'), HASH('a'), HASH('c')]
  );
});

test('isHeavyRemuxCandidate flags remuxes and oversized/high-bitrate files but not normal 4K encodes', () => {
  assert.equal(
    isHeavyRemuxCandidate(
      candidate({
        title: 'Movie.2009.2160p.UHD.BluRay.REMUX.HEVC.GERMAN\n👤 20 💾 60 GB'
      })
    ),
    true
  );
  assert.equal(
    isHeavyRemuxCandidate(
      candidate({ title: 'Movie.2009.1080p.BluRay.BDRemux.GERMAN\n💾 20 GB' })
    ),
    true
  );
  assert.equal(
    isHeavyRemuxCandidate(
      candidate({ title: 'Movie.2009.2160p.WEB-DL.HEVC.GERMAN\n💾 40 GB' }),
      { runtimeMinutes: 240 }
    ),
    true
  );
  assert.equal(
    isHeavyRemuxCandidate(
      candidate({ title: 'Movie.2009.2160p.WEB-DL.HEVC.GERMAN\n💾 32 GB' }),
      { runtimeMinutes: 120, heavySizeGb: 100, heavyBitrateMbps: 35 }
    ),
    true
  );
  assert.equal(
    isHeavyRemuxCandidate(
      candidate({ title: 'Movie.2009.2160p.WEB-DL.HEVC.GERMAN\n💾 20 GB' }),
      { runtimeMinutes: 153, heavySizeGb: 30, heavyBitrateMbps: 35 }
    ),
    false
  );
  assert.equal(isHeavyRemuxCandidate(null), false);
});

test('detectAudioLanguages does not treat ordinary uppercase DE or a lone flag on French releases as German audio', () => {
  const frenchMulti = detectAudioLanguages(
    candidate({
      title:
        'Harry.Potter.ET.LES.RELIQUES.DE.LA.MORT.MULTI.VFF.1080p.BluRay\n👤 6 💾 16 GB\n🇩🇪'
    })
  );
  assert.equal(frenchMulti.languages.has('ger'), false);
  assert.equal(frenchMulti.languages.has('other'), true);

  const explicitGerman = detectAudioLanguages(
    candidate({
      title:
        'Harry.Potter.und.der.Halbblutprinz.2009.German.DL.1080p.BluRay\n👤 6 💾 16 GB'
    })
  );
  assert.equal(explicitGerman.languages.has('ger'), true);

  const bracketedGerman = detectAudioLanguages(
    candidate({
      title: 'Harry.Potter.2009.1080p.[DE]\n👤 6 💾 16 GB'
    })
  );
  assert.equal(bracketedGerman.languages.has('ger'), true);
});

test('detectAudioLanguages handles many-audio-track releases and ignores DEU Transfer source tags', () => {
  const ivaMultiAudio = detectAudioLanguages(
    candidate({
      name: 'Torrentio\n4k',
      title:
        'Harry.Potter.and.the.Prisoner.of.Azkaban.2004.2160p.BluRay.REMUX.HEVC.DTS-X.7.1.IVA(3xRUS.3xUKR.ENG.GER).mkv\n' +
        '👤 10 💾 70.05 GB ⚙️ TorrentGalaxy\n' +
        '🇬🇧 / 🇩🇪'
    })
  );
  assert.equal(ivaMultiAudio.languages.has('ger'), true);
  assert.equal(ivaMultiAudio.languages.has('eng'), true);

  const russianDubsOnly = detectAudioLanguages(
    candidate({
      name: 'Torrentio\n1080p',
      title:
        'Побег из Шоушенка / The Shawshank redemption [1994 BDRemux 1080p] [DEU Transfer] ' +
        '2x Dub (Кириллица IVI) + 6x MVO (Киномания LDV Союз Видео ОРТ СТС РТР) + ' +
        '2x DVO (Videogram Видеофильм) + 9x AVO (Гаврилов Живов) + Sub (Rus Eng) + Original (Eng)\n' +
        '👤 7 💾 54.05 GB ⚙️ Torrentio\n' +
        '🇬🇧 / 🇷🇺 / 🇩🇪',
      behaviorHints: { filename: 'Побег из Шоушенка (1994) BDRemux 1080p.mkv' }
    })
  );
  assert.equal(russianDubsOnly.languages.has('ger'), false);
  assert.equal(russianDubsOnly.languages.has('eng'), true);
  assert.equal(russianDubsOnly.languages.has('other'), true);

  const germanTransferTag = detectAudioLanguages(
    candidate({
      title:
        'Movie.1994.1080p.BluRay.DEU.Transfer.DUAL.GER.ENG\n👤 5 💾 8 GB'
    })
  );
  // The explicit GER audio tag still counts; only the transfer tag is ignored.
  assert.equal(germanTransferTag.languages.has('ger'), true);
});

test('DTS-HD.HR audio format tags do not count as Croatian language evidence', () => {
  const stream = candidate({
    infoHash: HASH('7'),
    name: 'Torrentio\n4k',
    title:
      'Der Untergang 2004 2160p UHD BDRip HEVC 10bit HDR DTS-HD.HR.5.1 MUSHR00M\n' +
      '👤 28 💾 23.8 GB',
    behaviorHints: {}
  });
  const detected = detectAudioLanguages(stream);
  assert.equal(detected.hasSignal, false);
  assert.equal(detected.languages.size, 0);

  const selected = selectStreamCandidates(
    [stream],
    {
      languages: ['ger', 'eng'],
      sortKeys: ['quality', 'seeders'],
      maxResults: 10,
      originalLanguage: 'ger',
      inferOriginalLanguage: true
    },
    silentLogger()
  );
  assert.equal(selected.length, 1);
  assert.equal(selected[0].infoHash, HASH('7'));
});

test('parseQualityBreakdown returns hdrRank 0 for CAM releases', () => {
  assert.deepEqual(
    parseQualityBreakdown(
      candidate({
        name: 'Torrentio\n4k HDCAM',
        title: 'Movie.2024.2160p.HDCAM\n👤 5',
        behaviorHints: {}
      })
    ),
    { qualityScore: 0, resolutionTier: 0, sourceRank: 0, hdrRank: 0 }
  );
});

test('audioSurroundRank classifies probed layouts and only breaks full ties', () => {
  assert.equal(audioSurroundRank({ layouts: ['7.1', '2.0'] }), 0);
  assert.equal(audioSurroundRank({ layouts: ['5.1(side)'] }), 0);
  assert.equal(audioSurroundRank({ layouts: ['2.0'] }), 1);
  assert.equal(audioSurroundRank(null), 2);

  const stereo = candidate({
    infoHash: HASH('a'),
    name: 'GER-stereo',
    title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 20 💾 4 GB'
  });
  const surround = candidate({
    infoHash: HASH('b'),
    name: 'GER-5.1',
    title: 'Movie.2024.1080p.WEB-DL.GERMAN\n👤 20 💾 4 GB'
  });
  const layouts = new Map([
    [HASH('a'), { layouts: ['2.0'] }],
    [HASH('b'), { layouts: ['5.1'] }]
  ]);
  const select = (options = {}) =>
    selectStreamCandidates([stereo, surround], {
      languages: ['ger', 'eng'],
      sortKeys: ['quality', 'seeders'],
      maxResults: 10,
      getProbedAudioInfo: (_candidate, infoHash) => layouts.get(infoHash),
      ...options
    });
  assert.deepEqual(select().map((item) => item.name), ['GER-stereo', 'GER-5.1']);
  assert.deepEqual(
    select({ preferSurround: true }).map((item) => item.name),
    ['GER-5.1', 'GER-stereo']
  );
});
