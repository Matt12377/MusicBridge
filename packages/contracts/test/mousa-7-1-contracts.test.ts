import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GENRE_TAXONOMY,
  LANGUAGE_TAXONOMY,
  PRIMARY_GENRE_CODES,
  LANGUAGE_CODES,
  normalizeRawGenreTag,
  normalizeRawGenreList,
  mapLegacyFlatGenreToDualAxis,
  inferDualAxisPriorFromPath,
  isBackgroundEngineCommandPayload,
  isBackgroundEngineCommandResult,
  isSmartPlaylistCommandPayload,
  isSmartPlaylistCommandResult,
  isLibraryGovernanceBucket,
  isLibraryGovernanceFixKind,
  isLibraryGovernanceTrackRole,
  isLibraryGovernanceCommandPayload,
  validateIpcRequest,
} from '../src/index.js';

test('Mousa 7.1 Dual-Axis Taxonomy integrity: 8 languages × 9 primary genres × unique sub-genres', () => {
  assert.equal(LANGUAGE_CODES.length, 8);
  assert.equal(LANGUAGE_TAXONOMY.length, 8);
  assert.equal(PRIMARY_GENRE_CODES.length, 9);
  assert.equal(GENRE_TAXONOMY.length, 9);

  const seenSubs = new Set<string>();
  for (const g of GENRE_TAXONOMY) {
    assert.ok(g.subGenres.length >= 3, `${g.code} should have >= 3 sub-genres`);
    for (const s of g.subGenres) {
      assert.equal(s.primary, g.code);
      assert.equal(seenSubs.has(s.code), false, `duplicate sub-genre ${s.code}`);
      seenSubs.add(s.code);
    }
  }
  assert.ok(seenSubs.size >= 45, `expected >= 45 sub-genres, got ${seenSubs.size}`);
});

test('Raw GENRE tag normalization separates language from genre & decodes ID3v1 codes', () => {
  assert.deepEqual(normalizeRawGenreTag('Cantopop'), {
    primaryGenre: 'pop',
    subGenre: 'mainstream_pop',
    language: 'zh-yue',
    region: '香港',
  });
  assert.deepEqual(normalizeRawGenreTag('Mandopop'), {
    primaryGenre: 'pop',
    subGenre: 'mainstream_pop',
    language: 'zh-cmn',
  });
  assert.deepEqual(normalizeRawGenreTag('(32)'), {
    primaryGenre: 'classical',
  });
  assert.deepEqual(normalizeRawGenreTag('(104)'), {
    primaryGenre: 'classical',
    subGenre: 'chamber',
  });
  assert.equal(normalizeRawGenreTag('Other'), null);
  assert.equal(normalizeRawGenreTag('未分类'), null);

  const multi = normalizeRawGenreList(['Vocal Jazz; Bossa Nova']);
  assert.equal(multi?.primaryGenre, 'jazz');
  assert.deepEqual(multi?.subGenres, ['vocal_jazz', 'bossa_latin_jazz']);
  assert.equal(multi?.source, 'embedded_tag');
});

test('Legacy 17-class acoustic genres remap losslessly to Dual-Axis without recomputing vectors', () => {
  const canto = mapLegacyFlatGenreToDualAxis('粤语流行');
  assert.equal(canto?.language, 'zh-yue');
  assert.equal(canto?.primaryGenre, 'pop');

  const sym = mapLegacyFlatGenreToDualAxis('古典交响');
  assert.equal(sym?.primaryGenre, 'classical');
  assert.deepEqual(sym?.subGenres, ['symphony_orchestral']);
  assert.equal(sym?.language, 'instrumental');

  const rock = mapLegacyFlatGenreToDualAxis('摇滚');
  assert.equal(rock?.primaryGenre, 'rock');
});

test('Directory & script prior infers classical/jazz/japanese/korean/cantonese cleanly', () => {
  const classical = inferDualAxisPriorFromPath({
    rootLabel: '古典',
    relativePath: 'Chopin/Nocturnes Solo Piano/01.flac',
  });
  assert.equal(classical?.primaryGenre, 'classical');
  assert.deepEqual(classical?.subGenres, ['solo_piano']);
  assert.equal(classical?.language, 'instrumental');

  const jp = inferDualAxisPriorFromPath({
    rootLabel: '日韩',
    relativePath: '久石让/2000-初恋/First Love.flac',
    title: 'はつこい',
  });
  assert.equal(jp?.language, 'ja');

  const ko = inferDualAxisPriorFromPath({
    rootLabel: '日韩',
    relativePath: 'IU/Love Poem/01.flac',
    title: '아이유 - 블루밍',
  });
  assert.equal(ko?.language, 'ko');
});

test('SACD ISO master role & governance buckets + new IPC commands validate strictly', () => {
  assert.equal(isLibraryGovernanceTrackRole('sacd_iso_master'), true);
  assert.equal(isLibraryGovernanceBucket('sacd-iso-masters'), true);
  assert.equal(isLibraryGovernanceBucket('unclassified-genre'), true);
  assert.equal(isLibraryGovernanceFixKind('classify-genre-language'), true);
  assert.equal(isLibraryGovernanceFixKind('link-sacd-iso-masters'), true);

  assert.equal(
    isLibraryGovernanceCommandPayload('libraryGovernance.batchSetGenreLanguage', {
      trackIds: ['trk-1'],
      primaryGenre: 'jazz',
      subGenres: ['vocal_jazz'],
      language: 'en',
    }),
    true,
  );
  assert.equal(
    isLibraryGovernanceCommandPayload('libraryGovernance.batchSetGenreLanguage', {
      trackIds: [],
    }),
    false,
  );

  assert.equal(
    isBackgroundEngineCommandPayload('backgroundEngines.controlTask', {
      taskId: 'acoustic-index',
      action: 'pause',
    }),
    true,
  );
  assert.equal(
    isBackgroundEngineCommandPayload('backgroundEngines.syncModelFromLanPeer', {
      peerBaseUrl: 'http://192.168.5.88:45391',
      includeAcousticIndex: true,
    }),
    true,
  );
  assert.equal(
    isBackgroundEngineCommandResult('backgroundEngines.getSnapshot', {
      activeCount: 1,
      hasError: false,
      yieldingReason: null,
      tasks: [],
      acousticModel: { state: 'ready' },
      updatedAt: Date.now(),
    }),
    true,
  );

  assert.equal(
    isSmartPlaylistCommandPayload('smartPlaylist.generateDraft', {
      query: '刘德华的金曲',
      limit: 30,
    }),
    true,
  );
  assert.equal(
    isSmartPlaylistCommandPayload('smartPlaylist.generateDraft', {
      query: 'a',
    }),
    false,
  );
  assert.equal(
    isSmartPlaylistCommandResult('smartPlaylist.generateDraft', {
      draftId: 'd-1',
      intent: { rawQuery: '98年国语金曲' },
      tracks: [],
    }),
    true,
  );

  const req = validateIpcRequest({
    version: 1,
    id: 'req-71-1',
    command: 'smartPlaylist.generateDraft',
    payload: { query: '98年国语金曲', limit: 25 },
  });
  assert.equal(req.ok, true);
});
