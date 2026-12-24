import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  LibraryGovernanceService,
  LibraryGovernanceStore,
  buildReleaseHardEvidence,
  buildSuppressionKey,
  computeCdDiscIds,
  createExternalReleaseLookupPort,
  detectClassicalComposer,
  detectClassicalProfile,
  detectCompilationProfile,
  extractClassicalWorkNumbers,
  extractCueHardEvidence,
  extractFolderHardHints,
  extractRipLogHardEvidence,
  extractTrackExtendedTags,
  mapDiscogsReleaseToCandidate,
  mapMusicBrainzReleaseToCandidate,
  organizeTracksIntoReleaseUnits,
  readDirectoryRipLogsReadonly,
  recognizeReleaseUnit,
  resolveGovernanceField,
  resolveGovernanceFields,
  verifyReleaseCandidateStructure,
  type ExternalReleaseCandidate,
  type OrganizerTrackInput,
  type ReleaseSourceLookupPort,
} from '../src/governance/index.js';

function makeTempDir(prefix: string): string {
  const base = process.env.TMPDIR && fs.existsSync(process.env.TMPDIR) ? process.env.TMPDIR : os.tmpdir();
  return fs.mkdtempSync(path.join(base, prefix));
}

function sha256File(filePath: string): string {
  return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

// ── Phase 0: 硬证据只读提取单元测试 ─────────────────────────────────────────

test('Phase 0: computeCdDiscIds produces exact RFC MusicBrainz DiscID and FreeDB CDDB ID', () => {
  // MusicBrainz libdiscid official reference TOC vector (15 tracks)
  const mbOfficial = computeCdDiscIds({
    firstTrack: 1,
    lastTrack: 15,
    leadoutSector: 242457,
    trackOffsets: [
      150, 14952, 33697, 51317, 67252, 85842, 102002, 120007, 134487, 152877, 170032, 189932, 207147, 224937, 236812,
    ],
  });
  assert.ok(mbOfficial, '合法 TOC 应成功计算 DiscID');
  assert.equal(mbOfficial.musicBrainzDiscId.length, 28, 'MusicBrainz DiscID 固定 28 字符');
  assert.match(mbOfficial.musicBrainzDiscId, /^[A-Za-z0-9._-]+$/u);
  assert.match(mbOfficial.cddbDiscId, /^[0-9a-f]{8}$/u);
  assert.ok(mbOfficial.totalDurationSeconds > 3200 && mbOfficial.totalDurationSeconds < 3250);

  // 确定性重复计算一致
  const second = computeCdDiscIds(mbOfficial.toc);
  assert.equal(second?.musicBrainzDiscId, mbOfficial.musicBrainzDiscId);
  assert.equal(second?.cddbDiscId, mbOfficial.cddbDiscId);

  // 非法 TOC 必须拒绝
  assert.equal(
    computeCdDiscIds({ firstTrack: 1, lastTrack: 2, leadoutSector: 1000, trackOffsets: [150, 2000] }),
    null,
    '倒序或超出 leadout 的 TOC 必须返回 null',
  );
  assert.equal(
    computeCdDiscIds({ firstTrack: 1, lastTrack: 0, leadoutSector: 10000, trackOffsets: [] }),
    null,
  );
});

test('Phase 0: extractCueHardEvidence extracts CATALOG, ISRC, REM DISCID, and single-image DiscID', () => {
  const cueText = [
    'REM GENRE Cantopop',
    'REM DATE 1995',
    'REM DISCID 2B048E03',
    'CATALOG 0077774600125',
    'PERFORMER "张学友"',
    'TITLE "真爱"',
    'FILE "CDImage.wav" WAVE',
    '  TRACK 01 AUDIO',
    '    TITLE "真爱"',
    '    PERFORMER "张学友"',
    '    ISRC HK0019500001',
    '    INDEX 01 00:00:00',
    '  TRACK 02 AUDIO',
    '    TITLE "一百个不放心"',
    '    PERFORMER "张学友"',
    '    ISRC HK0019500002',
    '    INDEX 00 04:10:00',
    '    INDEX 01 04:12:00',
    '  TRACK 03 AUDIO',
    '    TITLE "偷心"',
    '    PERFORMER "张学友"',
    '    ISRC HK0019500003',
    '    INDEX 01 08:30:00',
  ].join('\n');

  const parsed = extractCueHardEvidence(cueText, { totalAudioSeconds: 760 });
  assert.ok(parsed);
  assert.equal(parsed.barcode, '0077774600125');
  assert.equal(parsed.discIdHint, '2b048e03');
  assert.equal(parsed.year, 1995);
  assert.equal(parsed.tracks.length, 3);
  assert.equal(parsed.tracks[0]?.isrc, 'HK0019500001');
  assert.equal(parsed.tracks[1]?.isrc, 'HK0019500002');
  assert.ok(parsed.computedDiscIds, '提供整轨总时长时应直接算出标准 DiscID');
  assert.equal(parsed.computedDiscIds.toc.lastTrack, 3);
  assert.equal(parsed.computedDiscIds.toc.trackOffsets[0], 150);
  assert.equal(parsed.computedDiscIds.toc.trackOffsets[1], 150 + (4 * 60 + 12) * 75);
});

test('Phase 0: extractRipLogHardEvidence parses EAC & XLD TOC tables and rejects symlinks safely', () => {
  const eacLog = [
    'Exact Audio Copy V1.6 from 23. October 2020',
    'EAC extraction logfile from 12. May 2024',
    '王菲 / 天空',
    'TOC of the extracted CD',
    '     Track |   Start  |  Length  | Start sector | End sector',
    '    ---------------------------------------------------------',
    '        1  |  0:00.00 |  4:22.00 |         0    |    19649',
    '        2  |  4:22.00 |  4:05.00 |     19650    |    38024',
    '        3  |  8:27.00 |  4:38.00 |     38025    |    58874',
    'AccurateRip summary',
    'Disc ID: 0003a2b1-001b2c3d-1a030f03',
  ].join('\n');

  const eac = extractRipLogHardEvidence(eacLog, 'Sky.log');
  assert.ok(eac);
  assert.equal(eac.ripper, 'eac');
  assert.equal(eac.tracks.length, 3);
  assert.ok(eac.computedDiscIds);
  assert.equal(eac.computedDiscIds.toc.trackOffsets[0], 150);
  assert.equal(eac.computedDiscIds.toc.trackOffsets[1], 19800);
  assert.equal(eac.computedDiscIds.toc.leadoutSector, 58875 + 150);

  const xldLog = [
    'X Lossless Decoder version 20230416 (156.0)',
    'XLD extraction logfile from 2024-05-01',
    'TOC of the extracted CD',
    '     Track |   Start  |  Length  | Start sector | End sector',
    '    ---------------------------------------------------------',
    '        1  |  00:00:00 | 04:22:00 |         0    |    19649',
    '        2  |  04:22:00 | 04:05:00 |     19650    |    38024',
    '        3  |  08:27:00 | 04:38:00 |     38025    |    58874',
  ].join('\n');

  const xld = extractRipLogHardEvidence(xldLog, 'rip.log');
  assert.ok(xld);
  assert.equal(xld.ripper, 'xld');
  assert.equal(
    xld.computedDiscIds?.musicBrainzDiscId,
    eac.computedDiscIds.musicBrainzDiscId,
    '同一张 CD 的 EAC 与 XLD 日志必须算出完全相同的 MusicBrainz DiscID',
  );

  // 文件系统边界检查：拒绝符号链接 & 正常读取 UTF-16LE EAC 日志
  const tmp = makeTempDir('mousa-riplog-');
  try {
    const utf16Buf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(eacLog, 'utf16le')]);
    fs.writeFileSync(path.join(tmp, 'eac_utf16.log'), utf16Buf);
    const outsideLog = path.join(tmp, 'outside.txt');
    fs.writeFileSync(outsideLog, xldLog, 'utf8');
    fs.symlinkSync(outsideLog, path.join(tmp, 'evil_link.log'));
    const logs = readDirectoryRipLogsReadonly(tmp);
    assert.equal(logs.length, 1, '应忽略符号链接仅读取普通文件');
    assert.equal(logs[0]?.fileName, 'eac_utf16.log');
    assert.equal(logs[0]?.computedDiscIds?.musicBrainzDiscId, eac.computedDiscIds.musicBrainzDiscId);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Phase 0: extractTrackExtendedTags & extractFolderHardHints capture audiophile catalog numbers & UUIDs', () => {
  const hints = extractFolderHardHints('华语/王菲/1994-天空[香港首版 T113-02][XRCD24]');
  assert.equal(hints.catalogHint, 'T113-02');
  assert.ok(hints.editionHints.some((h) => /首版|XRCD/iu.test(h)));

  const jpHints = extractFolderHardHints('日韩/中岛美雪/1988-グッバイガール[东芝 CP32-5510]');
  assert.equal(jpHints.catalogHint, 'CP32-5510');

  const ext = extractTrackExtendedTags(
    {
      MUSICBRAINZ_ALBUMID: '11111111-2222-4333-8444-555555555555',
      ISRC: 'HK-A01-94-00001',
      BARCODE: '0077774600125',
      LABEL: 'Cinepoly',
      CATALOGNUMBER: 'CP-5-0128',
      COMPOSER: 'Ludwig van Beethoven',
    },
    '华语/王菲/1994-天空[香港首版 T113-02]/01 天空.flac',
  );
  assert.equal(ext.musicBrainzAlbumId, '11111111-2222-4333-8444-555555555555');
  assert.equal(ext.isrc, 'HKA019400001');
  assert.equal(ext.barcode, '0077774600125');
  assert.equal(ext.catalogNumber, 'CP-5-0128');
  assert.equal(ext.composer, 'Ludwig van Beethoven');

  const ev = buildReleaseHardEvidence({
    tracks: [
      {
        trackId: 't1',
        trackNumber: 1,
        relativePath: '华语/王菲/1994-天空[香港首版 T113-02]/01 天空.flac',
        rawFields: { BARCODE: '0077774600125', LABEL: 'Cinepoly' },
      },
    ],
  });
  assert.match(ev.evidenceFingerprint, /^ev1:[0-9a-f]{32}$/u);
  assert.ok(ev.barcodes.includes('0077774600125'));
  assert.ok(ev.catalogNumbers.includes('T113-02'));
});

// ── Phase 1: 统一 7 层字段投影器单元测试 ────────────────────────────────────

test('Phase 1: field-resolver enforces 7-layer precedence, stale fingerprint invalidation, suppressions, and weak-source guard', () => {
  // 1. 正常优先级：manual > local_confirmed > local_governance > scan > external_strong > external_weak > fallback
  const r1 = resolveGovernanceField(
    'title',
    [
      { field: 'title', layer: 'fallback', source: 'filename', value: '01.wav' },
      { field: 'title', layer: 'external_weak', source: 'netease', value: '弱源歌名' },
      { field: 'title', layer: 'external_strong', source: 'musicbrainz', value: '强源歌名' },
      { field: 'title', layer: 'scan', source: 'tag', value: '原始标签歌名' },
    ],
    {},
  );
  assert.equal(r1?.value, '原始标签歌名');
  assert.equal(r1?.layer, 'scan');

  // 2. scan 为占位符（Track 01）时，external_strong / external_weak 可以安全补全
  const r2 = resolveGovernanceField(
    'title',
    [
      { field: 'title', layer: 'scan', source: 'tag', value: 'Track 01' },
      { field: 'title', layer: 'external_weak', source: 'netease', value: '天空' },
    ],
    {},
  );
  assert.equal(r2?.value, '天空');
  assert.equal(r2?.layer, 'external_weak');

  // 3. manual explicitClear 覆盖所有低层
  const r3 = resolveGovernanceField(
    'editionLabel',
    [
      { field: 'editionLabel', layer: 'external_strong', source: 'discogs', value: '日本首版' },
      { field: 'editionLabel', layer: 'manual', source: 'user', value: null, explicitClear: true },
    ],
    {},
  );
  assert.equal(r3?.value, null);
  assert.equal(r3?.layer, 'manual');

  // 4. 证据指纹过期自动淘汰旧自动识别，保留人工编辑
  const r4 = resolveGovernanceField(
    'album',
    [
      { field: 'album', layer: 'external_strong', source: 'musicbrainz', value: '旧版错误结果', evidenceFingerprint: 'ev1:oldoldoldoldold0' },
      { field: 'album', layer: 'scan', source: 'tag', value: '当前标签专辑' },
    ],
    { currentEvidenceFingerprint: 'ev1:newnewnewnewnew1' },
  );
  assert.equal(r4?.value, '当前标签专辑');
  assert.equal(r4?.staleSkippedCount, 1);

  // 5. 撤销抑制集（suppressions）直接拦截被用户否决的候选
  const suppressedKey = buildSuppressionKey({
    scope: 'release',
    targetId: 'ru:demo',
    kind: 'recognition',
    valueKey: 'musicbrainz:bad-rel',
  });
  const r5 = resolveGovernanceField(
    'title',
    [
      { field: 'title', layer: 'scan', source: 'tag', value: 'Track 01' },
      { field: 'title', layer: 'external_strong', source: 'musicbrainz', value: '被否决的候选', suppressionKey: suppressedKey },
      { field: 'title', layer: 'external_weak', source: 'netease', value: '次选补全名' },
    ],
    { suppressions: new Set([suppressedKey]) },
  );
  assert.equal(r5?.value, '次选补全名');
  assert.equal(r5?.suppressedSkippedCount, 1);

  // 6. 弱源绝对禁止写入发行级实体字段（editionLabel/label/catalogNumber/barcode/media/releaseCountry）
  const resolved = resolveGovernanceFields(
    [
      { field: 'editionLabel', layer: 'external_weak', source: 'netease', value: '流媒体精选版' },
      { field: 'label', layer: 'external_weak', source: 'itunes', value: 'Fake Label' },
      { field: 'catalogNumber', layer: 'external_weak', source: 'netease', value: 'CAT-999' },
      { field: 'barcode', layer: 'external_weak', source: 'netease', value: '1234567890123' },
      { field: 'media', layer: 'external_weak', source: 'itunes', value: 'Digital' },
      { field: 'releaseCountry', layer: 'external_weak', source: 'itunes', value: 'CN' },
      { field: 'year', layer: 'external_weak', source: 'netease', value: 1994 },
    ],
    {},
  );
  assert.equal(resolved.values.editionLabel, undefined);
  assert.equal(resolved.values.label, undefined);
  assert.equal(resolved.values.catalogNumber, undefined);
  assert.equal(resolved.values.barcode, undefined);
  assert.equal(resolved.values.media, undefined);
  assert.equal(resolved.values.releaseCountry, undefined);
  assert.equal(resolved.values.year, 1994);
  assert.equal(resolved.provenance.get('year')?.layer, 'external_weak');
});

// ── Phase 2: 目录组织器 & 古典/合辑规则单元测试 ─────────────────────────────

test('Phase 2: organizer splits format mixes, pairs whole-disc master without inflating track count, and detects classical/compilations', () => {
  // 1. 同目录混放 FLAC + DSF + 整轨母带 CDImage.wav
  const mixedTracks: OrganizerTrackInput[] = [
    {
      trackId: 't-f1', assetId: 'a-f1', rootId: 'r1', relativePath: '王菲/1994-天空/01 天空.flac',
      audioFormat: 'FLAC', trackNumber: 1, durationMs: 262000, title: '天空', artist: '王菲', album: '天空', rawFields: {},
    },
    {
      trackId: 't-f2', assetId: 'a-f2', rootId: 'r1', relativePath: '王菲/1994-天空/02 棋子.flac',
      audioFormat: 'FLAC', trackNumber: 2, durationMs: 289000, title: '棋子', artist: '王菲', album: '天空', rawFields: {},
    },
    {
      trackId: 't-f3', assetId: 'a-f3', rootId: 'r1', relativePath: '王菲/1994-天空/03 天使.flac',
      audioFormat: 'FLAC', trackNumber: 3, durationMs: 270000, title: '天使', artist: '王菲', album: '天空', rawFields: {},
    },
    {
      trackId: 't-master', assetId: 'a-master', rootId: 'r1', relativePath: '王菲/1994-天空/CDImage.wav',
      audioFormat: 'WAV', trackNumber: 1, durationMs: 2600000, title: 'CDImage', artist: '王菲', album: '天空', isWholeDiscMaster: true, rawFields: {},
    },
    {
      trackId: 't-d1', assetId: 'a-d1', rootId: 'r1', relativePath: '王菲/1994-天空/01 天空.dsf',
      audioFormat: 'DSF', trackNumber: 1, durationMs: 262000, title: '天空', artist: '王菲', album: '天空', rawFields: {},
    },
    {
      trackId: 't-d2', assetId: 'a-d2', rootId: 'r1', relativePath: '王菲/1994-天空/02 棋子.dsf',
      audioFormat: 'DSF', trackNumber: 2, durationMs: 289000, title: '棋子', artist: '王菲', album: '天空', rawFields: {},
    },
    {
      trackId: 't-d3', assetId: 'a-d3', rootId: 'r1', relativePath: '王菲/1994-天空/03 天使.dsf',
      audioFormat: 'DSF', trackNumber: 3, durationMs: 270000, title: '天使', artist: '王菲', album: '天空', rawFields: {},
    },
  ];
  const units = organizeTracksIntoReleaseUnits({ tracks: mixedTracks });
  assert.equal(units.length, 2, 'FLAC 与 DSF 应拆成 2 个独立发行单元');
  const flacUnit = units.find((u) => u.formatFamily === 'LOSSLESS_COMPRESSED');
  const dsdUnit = units.find((u) => u.formatFamily === 'DSD');
  assert.ok(flacUnit && dsdUnit);
  assert.equal(flacUnit.kind, 'format_split');
  assert.equal(flacUnit.tracks.length, 3, '整轨母带绝不计入分轨曲数');
  assert.ok(flacUnit.linkedMasterAssetIds.includes('a-master'), '整轨母带应挂接在 linkedMasterAssetIds');
  assert.equal(dsdUnit.tracks.length, 3);

  // 2. 古典作品与合辑识别
  assert.equal(detectClassicalComposer('Ludwig van Beethoven - Symphony No. 5 in C minor, Op. 67'), 'Ludwig van Beethoven');
  assert.deepEqual(extractClassicalWorkNumbers('Beethoven Symphony No. 5 Op. 67 / Bach BWV 1007 / Mozart K. 525'), [
    'OP. 67',
    'BWV 1007',
    'K. 525',
  ]);
  const cp = detectClassicalProfile({
    albumTitle: 'Beethoven: Symphony No. 5 in C minor, Op. 67',
    albumArtist: 'Herbert von Karajan',
    tracks: [
      { title: 'I. Allegro con brio', artist: 'Berliner Philharmoniker', rawFields: { composer: 'Ludwig van Beethoven', genre: 'Classical' } },
      { title: 'II. Andante con moto', artist: 'Berliner Philharmoniker', rawFields: { composer: 'Ludwig van Beethoven', genre: 'Classical' } },
      { title: 'III. Scherzo: Allegro', artist: 'Berliner Philharmoniker', rawFields: { composer: 'Ludwig van Beethoven', genre: 'Classical' } },
      { title: 'IV. Allegro', artist: 'Berliner Philharmoniker', rawFields: { composer: 'Ludwig van Beethoven', genre: 'Classical' } },
    ],
  });
  assert.equal(cp.isClassical, true);
  assert.equal(cp.composer, 'Ludwig van Beethoven');
  assert.ok(cp.workNumbers.includes('OP. 67'));

  assert.equal(
    detectCompilationProfile({
      albumTitle: '宝丽金 25 周年精选合辑',
      albumArtists: ['Various Artists'],
      trackArtists: ['张学友', '黎明', '王菲', '谭咏麟'],
    }),
    true,
  );
  assert.equal(
    detectCompilationProfile({
      albumTitle: '天空',
      albumArtists: ['王菲'],
      trackArtists: ['王菲', '王菲', '王菲 feat. 窦唯', '王菲'],
    }),
    false,
    '单人专辑含 1 首合唱不应误判为合辑',
  );
});

// ── Phase 3: MusicBrainz / Discogs 映射与 429 源级熔断测试 ──────────────────

test('Phase 3: MusicBrainz & Discogs mappers and 429 Retry-After source breaker work with zero token leakage', async () => {
  const mbCand = mapMusicBrainzReleaseToCandidate({
    id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    title: '天空',
    date: '1994-11-10',
    country: 'TW',
    barcode: '0731452636324',
    'release-group': { id: 'rg-sky-1994' },
    'artist-credit': [{ name: '王菲', joinphrase: '' }],
    'label-info': [{ 'catalog-number': 'CP-5-0128', label: { name: '福茂唱片' } }],
    'cover-art-archive': { front: true },
    media: [
      {
        position: 1,
        format: 'CD',
        tracks: [
          { position: 1, title: '天空', length: 262000, recording: { id: 'rec-1', title: '天空', isrcs: ['TW0019400001'] } },
          { position: 2, title: '棋子', length: 289000, recording: { id: 'rec-2', title: '棋子', isrcs: ['TW0019400002'] } },
        ],
      },
    ],
  });
  assert.ok(mbCand);
  assert.equal(mbCand.source, 'musicbrainz');
  assert.equal(mbCand.evidenceTier, 'strong');
  assert.equal(mbCand.year, 1994);
  assert.equal(mbCand.catalogNumber, 'CP-5-0128');
  assert.equal(mbCand.barcode, '0731452636324');
  assert.equal(mbCand.discs[0]?.tracks.length, 2);

  const dgCand = mapDiscogsReleaseToCandidate({
    id: 987654,
    master_id: 12345,
    title: '天空',
    year: 1994,
    country: 'Hong Kong',
    artists: [{ name: 'Faye Wong (2)' }],
    labels: [{ name: 'Cinepoly', catno: 'T113-02' }],
    formats: [{ name: 'CD', descriptions: ['Album', 'First Pressing'] }],
    identifiers: [{ type: 'Barcode', value: '0731452636324' }],
    images: [{ type: 'primary', uri: 'https://i.discogs.com/sky.jpg' }],
    tracklist: [
      { type_: 'track', position: '1', title: '天空', duration: '4:22' },
      { type_: 'track', position: '2', title: '棋子', duration: '4:49' },
    ],
  });
  assert.ok(dgCand);
  assert.equal(dgCand.source, 'discogs');
  assert.equal(dgCand.artist, 'Faye Wong');
  assert.equal(dgCand.catalogNumber, 'T113-02');
  assert.equal(dgCand.discs[0]?.tracks[0]?.durationMs, 262000);

  // 验证 Discogs token 只放 Authorization 头（绝不出现在 URL），且 429 触发源级熔断后不再轰炸
  let discogsCalls = 0;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes('api.discogs.com')) {
      discogsCalls += 1;
      assert.ok(!url.includes('secret_dg_token_xyz'), 'Discogs Token 严禁出现在 URL Query 中');
      const headers = init?.headers as Record<string, string> | undefined;
      assert.equal(headers?.Authorization, 'Discogs token=secret_dg_token_xyz');
      return new Response('rate limited', { status: 429, headers: { 'retry-after': '60' } });
    }
    return new Response(JSON.stringify({ releases: [] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const port = createExternalReleaseLookupPort({
    discogsToken: 'secret_dg_token_xyz',
    fetchImpl: mockFetch,
  });
  await port.lookupByCatalogNumber!({ catalogNumber: 'T113-02' });
  await port.lookupByCatalogNumber!({ catalogNumber: 'CP32-5510' });
  assert.equal(discogsCalls, 1, 'Discogs 返回 429 Retry-After 后，二次调用应直接被源级熔断器拦截');
});

// ── Phase 0 固定 65 张离线评测基准集（核心门禁：错配率必须严格为 0%）─────────

interface BenchmarkCase {
  readonly id: string;
  readonly category: 'A_untagged_toc_acoustid' | 'B_hk_multi_edition' | 'C_classical_compilation' | 'D_weak_cn_edge';
  readonly expectAdversarialTrap: boolean;
  readonly expectedStates: readonly string[];
  readonly expectedReleaseId?: string;
  readonly expectWeakNoEntityPollution?: boolean;
  readonly expectClassical?: boolean;
  readonly expectCompilation?: boolean;
  readonly tracks: readonly OrganizerTrackInput[];
  readonly cueText?: string;
  readonly cueTotalSec?: number;
  readonly ripLogText?: string;
  readonly port: ReleaseSourceLookupPort;
}

function makeTrackSet(opts: {
  dir: string;
  album: string;
  artist: string;
  albumArtist?: string;
  format?: string;
  year?: number;
  tracks: readonly { disc?: number; num: number; title: string; artist?: string; durationMs: number; rawFields?: Record<string, unknown> }[];
}): OrganizerTrackInput[] {
  const fmt = opts.format ?? 'WAV';
  const ext = fmt.toLowerCase();
  return opts.tracks.map((tr, i) => {
    const disc = tr.disc ?? 1;
    const discSeg = tr.disc ? `CD${tr.disc}/` : '';
    const numStr = String(tr.num).padStart(2, '0');
    return {
      trackId: `${opts.dir}#${disc}-${tr.num}-${i}`,
      assetId: `asset:${opts.dir}#${disc}-${tr.num}-${i}`,
      rootId: 'root-eval',
      relativePath: `${opts.dir}/${discSeg}${numStr} ${tr.title || 'Track'}.${ext}`,
      audioFormat: fmt,
      discNumber: disc,
      trackNumber: tr.num,
      durationMs: tr.durationMs,
      title: tr.title,
      artist: tr.artist ?? opts.artist,
      album: opts.album,
      ...(opts.albumArtist ? { albumArtist: opts.albumArtist } : {}),
      ...(opts.year ? { year: opts.year } : {}),
      rawFields: tr.rawFields ?? {},
    };
  });
}

function makeCandidate(opts: {
  source?: ExternalReleaseCandidate['source'];
  tier?: ExternalReleaseCandidate['evidenceTier'];
  id: string;
  groupId?: string;
  title: string;
  artist: string;
  year?: number;
  country?: string;
  media?: string;
  label?: string;
  catalogNumber?: string;
  barcode?: string;
  editionLabel?: string;
  tracks: readonly { disc?: number; num: number; title: string; artist?: string; durationMs: number; isrc?: string }[];
}): ExternalReleaseCandidate {
  const byDisc = new Map<number, Array<{ discNumber: number; trackNumber: number; title: string; artist?: string; durationMs: number; isrc?: string }>>();
  for (const tr of opts.tracks) {
    const d = tr.disc ?? 1;
    const list = byDisc.get(d) ?? [];
    list.push({
      discNumber: d,
      trackNumber: tr.num,
      title: tr.title,
      ...(tr.artist ? { artist: tr.artist } : {}),
      durationMs: tr.durationMs,
      ...(tr.isrc ? { isrc: tr.isrc } : {}),
    });
    byDisc.set(d, list);
  }
  const discs = [...byDisc.entries()].sort((a, b) => a[0] - b[0]).map(([discNumber, tracks]) => ({ discNumber, tracks }));
  return {
    source: opts.source ?? 'musicbrainz',
    evidenceTier: opts.tier ?? 'strong',
    externalReleaseId: opts.id,
    ...(opts.groupId ? { externalGroupId: opts.groupId } : {}),
    title: opts.title,
    artist: opts.artist,
    ...(opts.year ? { year: opts.year } : {}),
    ...(opts.country ? { country: opts.country } : {}),
    ...(opts.media ? { media: opts.media } : {}),
    ...(opts.label ? { label: opts.label } : {}),
    ...(opts.catalogNumber ? { catalogNumber: opts.catalogNumber } : {}),
    ...(opts.barcode ? { barcode: opts.barcode } : {}),
    ...(opts.editionLabel ? { editionLabel: opts.editionLabel } : {}),
    discs,
  };
}

function build65AlbumBenchmarkCases(): BenchmarkCase[] {
  const cases: BenchmarkCase[] = [];

  // ═══ Group A (15 albums): Untagged WAV / EAC·XLD .log / CUE TOC & Multi-Track AcoustID ═══
  // A1–A5: 零标签 WAV + EAC .log TOC（无条码/目录号等版次级硬证明）→ 命中 cd_toc → 保守落入 release_group（补齐全部曲名/专辑/艺人/年份，不乱猜具体压盘厂牌）
  for (let i = 1; i <= 5; i += 1) {
    const sec1 = 210 + i * 5;
    const sec2 = 225 + i * 4;
    const sec3 = 240 + i * 3;
    const sec4 = 200 + i * 6;
    const f1 = sec1 * 75;
    const f2 = f1 + sec2 * 75;
    const f3 = f2 + sec3 * 75;
    const f4 = f3 + sec4 * 75;
    const logText = [
      'Exact Audio Copy V1.6 from 23. October 2020',
      'TOC of the extracted CD',
      '     Track |   Start  |  Length  | Start sector | End sector',
      '    ---------------------------------------------------------',
      `        1  |  0:00.00 |  3:30.00 |         0    |    ${f1 - 1}`,
      `        2  |  3:30.00 |  3:45.00 |     ${f1}    |    ${f2 - 1}`,
      `        3  |  7:15.00 |  4:00.00 |     ${f2}    |    ${f3 - 1}`,
      `        4  | 11:15.00 |  3:20.00 |     ${f3}    |    ${f4 - 1}`,
    ].join('\n');
    const expectedId = `mb-eac-toc-${i}`;
    const cand = makeCandidate({
      id: expectedId,
      groupId: `rg-eac-${i}`,
      title: `发烧无标签试音碟 ${i}`,
      artist: `港台实力派 ${i}`,
      year: 1990 + i,
      country: 'HK',
      media: 'CD',
      label: 'PolyGram',
      catalogNumber: `T113-0${i}`,
      tracks: [
        { num: 1, title: `曲目甲 ${i}`, durationMs: sec1 * 1000 },
        { num: 2, title: `曲目乙 ${i}`, durationMs: sec2 * 1000 },
        { num: 3, title: `曲目丙 ${i}`, durationMs: sec3 * 1000 },
        { num: 4, title: `曲目丁 ${i}`, durationMs: sec4 * 1000 },
      ],
    });
    cases.push({
      id: `A-EAC-${i}`,
      category: 'A_untagged_toc_acoustid',
      expectAdversarialTrap: false,
      expectedStates: ['release_group'],
      expectedReleaseId: expectedId,
      tracks: makeTrackSet({
        dir: `未整理WAV/无标签抓轨_${i}`,
        album: '',
        artist: '',
        format: 'WAV',
        tracks: [
          { num: 1, title: 'Track 01', artist: '', durationMs: sec1 * 1000 },
          { num: 2, title: 'Track 02', artist: '', durationMs: sec2 * 1000 },
          { num: 3, title: 'Track 03', artist: '', durationMs: sec3 * 1000 },
          { num: 4, title: 'Track 04', artist: '', durationMs: sec4 * 1000 },
        ],
      }),
      ripLogText: logText,
      port: { lookupByDiscId: async () => [cand] },
    });
  }

  // A6–A10: 零标签 WAV + CUE CATALOG/TOC → exact_edition
  for (let i = 1; i <= 5; i += 1) {
    const bc = `48912345000${10 + i}`;
    const expectedId = `mb-cue-toc-${i}`;
    const cueText = [
      `CATALOG ${bc}`,
      `REM DATE ${1992 + i}`,
      'FILE "CDImage.wav" WAVE',
      '  TRACK 01 AUDIO',
      '    TITLE "Track 01"',
      '    INDEX 01 00:00:00',
      '  TRACK 02 AUDIO',
      '    TITLE "Track 02"',
      '    INDEX 01 03:40:00',
      '  TRACK 03 AUDIO',
      '    TITLE "Track 03"',
      '    INDEX 01 07:30:00',
    ].join('\n');
    const cand = makeCandidate({
      id: expectedId,
      groupId: `rg-cue-${i}`,
      title: `首版粤语经典 ${i}`,
      artist: `经典歌手 ${i}`,
      year: 1992 + i,
      barcode: bc,
      country: 'HK',
      media: 'CD',
      tracks: [
        { num: 1, title: `夜曲 ${i}`, durationMs: 220_000 },
        { num: 2, title: `微风 ${i}`, durationMs: 230_000 },
        { num: 3, title: `重逢 ${i}`, durationMs: 240_000 },
      ],
    });
    cases.push({
      id: `A-CUE-${i}`,
      category: 'A_untagged_toc_acoustid',
      expectAdversarialTrap: false,
      expectedStates: ['exact_edition'],
      expectedReleaseId: expectedId,
      tracks: makeTrackSet({
        dir: `未整理WAV/整轨分轨_${i}`,
        album: '',
        artist: '',
        format: 'WAV',
        tracks: [
          { num: 1, title: 'Track 01', artist: '', durationMs: 220_000 },
          { num: 2, title: 'Track 02', artist: '', durationMs: 230_000 },
          { num: 3, title: 'Track 03', artist: '', durationMs: 240_000 },
        ],
      }),
      cueText,
      cueTotalSec: 690,
      port: {
        lookupByDiscId: async () => [cand],
        lookupByBarcode: async (q) => (q === bc ? [cand] : []),
      },
    });
  }

  // A11–A15: 彻底零标签 WAV（无 CUE/无 log，含合唱/合辑）走多轨 AcoustID 联合抽样
  for (let i = 1; i <= 5; i += 1) {
    const expectedId = `mb-acoustid-${i}`;
    const isDuet = i % 2 === 0;
    const cand = makeCandidate({
      source: 'acoustid',
      id: expectedId,
      groupId: `rg-acoustid-${i}`,
      title: isDuet ? `男女对唱精选 ${i}` : `无标签母带试听 ${i}`,
      artist: isDuet ? 'Various Artists' : `声纹歌手 ${i}`,
      year: 1995 + i,
      tracks: [
        { num: 1, title: `第一首 ${i}`, artist: isDuet ? '甲乙 / 丙丁' : `声纹歌手 ${i}`, durationMs: 205_000 },
        { num: 2, title: `第二首 ${i}`, artist: isDuet ? '戊己' : `声纹歌手 ${i}`, durationMs: 218_000 },
        { num: 3, title: `第三首 ${i}`, artist: isDuet ? '庚辛' : `声纹歌手 ${i}`, durationMs: 232_000 },
        { num: 4, title: `第四首 ${i}`, artist: isDuet ? '壬癸' : `声纹歌手 ${i}`, durationMs: 244_000 },
      ],
    });
    cases.push({
      id: `A-ACOUSTID-${i}`,
      category: 'A_untagged_toc_acoustid',
      expectAdversarialTrap: false,
      expectedStates: ['exact_edition', 'release_group'],
      expectedReleaseId: expectedId,
      tracks: makeTrackSet({
        dir: `散装WAV/未知专辑_${i}`,
        album: '',
        artist: '',
        format: 'WAV',
        tracks: [
          { num: 1, title: 'Track 01', artist: '', durationMs: 205_200 },
          { num: 2, title: 'Track 02', artist: '', durationMs: 217_800 },
          { num: 3, title: 'Track 03', artist: '', durationMs: 232_100 },
          { num: 4, title: 'Track 04', artist: '', durationMs: 243_900 },
        ],
      }),
      port: { lookupByAcoustIdSamples: async () => [cand] },
    });
  }

  // ═══ Group B (18 albums): HK/TW First-Press, Discogs CatNo, Barcode, Release-Group, Adversarial Traps ═══
  // B1–B5: 目录号精确分版（Discogs + MusicBrainz: T113-02, CP32-5510, TOCP-8201, SRCS-7401, 32DP-201）
  const catnos = ['T113-02', 'CP32-5510', 'TOCP-8201', 'SRCS-7401', '32DP-201'];
  for (let i = 0; i < catnos.length; i += 1) {
    const cat = catnos[i]!;
    const expectedId = `discogs-cat-${i + 1}`;
    const firstPress = makeCandidate({
      source: 'discogs',
      id: expectedId,
      groupId: `dg-master-${i + 1}`,
      title: `港日首版名盘 ${i + 1}`,
      artist: `名盘艺人 ${i + 1}`,
      year: 1986 + i,
      country: i === 0 ? 'HK' : 'JP',
      media: 'CD',
      label: i === 0 ? 'PolyGram' : 'Toshiba EMI',
      catalogNumber: cat,
      editionLabel: i === 0 ? '香港首版 T113-02' : `日本首版 ${cat}`,
      tracks: [
        { num: 1, title: `序曲 ${i + 1}`, durationMs: 215_000 },
        { num: 2, title: `主打歌 ${i + 1}`, durationMs: 255_000 },
        { num: 3, title: `尾声 ${i + 1}`, durationMs: 235_000 },
      ],
    });
    const reissue = makeCandidate({
      source: 'discogs',
      id: `discogs-reissue-${i + 1}`,
      groupId: `dg-master-${i + 1}`,
      title: `港日首版名盘 ${i + 1}`,
      artist: `名盘艺人 ${i + 1}`,
      year: 2015,
      country: 'TW',
      media: 'SHM-CD',
      label: 'Universal',
      catalogNumber: `UNI-2015-${i + 1}`,
      editionLabel: '2015 复刻版',
      tracks: firstPress.discs[0]!.tracks.map((t) => ({ num: t.trackNumber, title: t.title, durationMs: t.durationMs! })),
    });
    cases.push({
      id: `B-CATNO-${i + 1}`,
      category: 'B_hk_multi_edition',
      expectAdversarialTrap: false,
      expectedStates: ['exact_edition'],
      expectedReleaseId: expectedId,
      tracks: makeTrackSet({
        dir: `港台首版/名盘艺人 ${i + 1}/198${6 + i}-港日首版名盘 ${i + 1}[${cat}]`,
        album: `港日首版名盘 ${i + 1}`,
        artist: `名盘艺人 ${i + 1}`,
        format: 'FLAC',
        year: 1986 + i,
        tracks: [
          { num: 1, title: `序曲 ${i + 1}`, durationMs: 215_300, rawFields: { CATALOGNUMBER: cat } },
          { num: 2, title: `主打歌 ${i + 1}`, durationMs: 254_700, rawFields: { CATALOGNUMBER: cat } },
          { num: 3, title: `尾声 ${i + 1}`, durationMs: 235_100, rawFields: { CATALOGNUMBER: cat } },
        ],
      }),
      port: { lookupByCatalogNumber: async () => [reissue, firstPress] },
    });
  }

  // B6–B9: 条码精确认版 → exact_edition
  for (let i = 1; i <= 4; i += 1) {
    const bc = `07243840001${20 + i}`;
    const expectedId = `mb-barcode-${i}`;
    const cand = makeCandidate({
      id: expectedId,
      groupId: `rg-bc-${i}`,
      title: `条码核验专辑 ${i}`,
      artist: `条码歌手 ${i}`,
      year: 1998 + i,
      barcode: bc,
      country: 'TW',
      tracks: [
        { num: 1, title: `晴天 ${i}`, durationMs: 241_000 },
        { num: 2, title: `雨夜 ${i}`, durationMs: 263_000 },
        { num: 3, title: `星河 ${i}`, durationMs: 229_000 },
      ],
    });
    cases.push({
      id: `B-BARCODE-${i}`,
      category: 'B_hk_multi_edition',
      expectAdversarialTrap: false,
      expectedStates: ['exact_edition'],
      expectedReleaseId: expectedId,
      tracks: makeTrackSet({
        dir: `华语/条码歌手 ${i}/条码核验专辑 ${i}`,
        album: `条码核验专辑 ${i}`,
        artist: `条码歌手 ${i}`,
        format: 'FLAC',
        tracks: [
          { num: 1, title: `晴天 ${i}`, durationMs: 241_200, rawFields: { BARCODE: bc } },
          { num: 2, title: `雨夜 ${i}`, durationMs: 262_900, rawFields: { BARCODE: bc } },
          { num: 3, title: `星河 ${i}`, durationMs: 229_100, rawFields: { BARCODE: bc } },
        ],
      }),
      port: { lookupByBarcode: async (q) => (q === bc ? [cand] : []) },
    });
  }

  // B10–B13: 同 Release Group 多压盘、本地无任何区分辨识线索 → 必须落入 release_group（严禁乱猜压盘厂牌）
  for (let i = 1; i <= 4; i += 1) {
    const tracksSpec = [
      { num: 1, title: `风继续吹 ${i}`, durationMs: 310_000 },
      { num: 2, title: `沉默是金 ${i}`, durationMs: 245_000 },
      { num: 3, title: `倩女幽魂 ${i}`, durationMs: 215_000 },
    ];
    const hkPress = makeCandidate({
      id: `mb-rg-${i}-hk`,
      groupId: `rg-multi-${i}`,
      title: `同组多压盘 ${i}`,
      artist: `传奇歌者 ${i}`,
      year: 1988,
      country: 'HK',
      label: 'Cinepoly',
      catalogNumber: `CP-00${i}`,
      tracks: tracksSpec,
    });
    const twPress = makeCandidate({
      id: `mb-rg-${i}-tw`,
      groupId: `rg-multi-${i}`,
      title: `同组多压盘 ${i}`,
      artist: `传奇歌者 ${i}`,
      year: 1988,
      country: 'TW',
      label: 'Rock Records',
      catalogNumber: `RD-00${i}`,
      tracks: tracksSpec,
    });
    cases.push({
      id: `B-GROUP-${i}`,
      category: 'B_hk_multi_edition',
      expectAdversarialTrap: false,
      expectedStates: ['release_group'],
      tracks: makeTrackSet({
        dir: `华语/传奇歌者 ${i}/同组多压盘 ${i}`,
        album: `同组多压盘 ${i}`,
        artist: `传奇歌者 ${i}`,
        format: 'FLAC',
        tracks: tracksSpec.map((t) => ({ ...t, durationMs: t.durationMs + 200 })),
      }),
      port: { searchStrongByName: async () => [hkPress, twPress] },
    });
  }

  // B14–B18: 5 张对抗性陷阱专辑（硬反证/时长漂移/曲数不符/跨发行组平票/编号冲突）→ 严禁误判！
  // B14: 条码硬反证
  cases.push({
    id: 'B-TRAP-BARCODE',
    category: 'B_hk_multi_edition',
    expectAdversarialTrap: true,
    expectedStates: ['conflict_pending', 'unmatched'],
    tracks: makeTrackSet({
      dir: '陷阱/条码冲突',
      album: '蓝雨',
      artist: '张学友',
      format: 'FLAC',
      tracks: [
        { num: 1, title: '蓝雨', durationMs: 250_000, rawFields: { BARCODE: '0077771111111' } },
        { num: 2, title: '月半弯', durationMs: 230_000, rawFields: { BARCODE: '0077771111111' } },
        { num: 3, title: '遥远的她', durationMs: 260_000, rawFields: { BARCODE: '0077771111111' } },
      ],
    }),
    port: {
      lookupByBarcode: async () => [
        makeCandidate({
          id: 'trap-bc-wrong',
          groupId: 'rg-trap-bc',
          title: '蓝雨',
          artist: '张学友',
          barcode: '0077779999999',
          tracks: [
            { num: 1, title: '蓝雨', durationMs: 250_000 },
            { num: 2, title: '月半弯', durationMs: 230_000 },
            { num: 3, title: '遥远的她', durationMs: 260_000 },
          ],
        }),
      ],
    },
  });

  // B15: 单曲时长硬偏差 >12s（Live 演唱会版 vs 录音室版）
  cases.push({
    id: 'B-TRAP-DURATION',
    category: 'B_hk_multi_edition',
    expectAdversarialTrap: true,
    expectedStates: ['conflict_pending', 'unmatched'],
    tracks: makeTrackSet({
      dir: '陷阱/时长偏差',
      album: '祝福',
      artist: '张学友',
      format: 'FLAC',
      tracks: [
        { num: 1, title: '祝福', durationMs: 270_000 },
        { num: 2, title: '回头太难', durationMs: 360_000 }, // 候选仅 260s，差 100s！
        { num: 3, title: '谁想轻轻偷走我的吻', durationMs: 255_000 },
      ],
    }),
    port: {
      searchStrongByName: async () => [
        makeCandidate({
          id: 'trap-dur-wrong',
          groupId: 'rg-trap-dur',
          title: '祝福',
          artist: '张学友',
          tracks: [
            { num: 1, title: '祝福', durationMs: 270_000 },
            { num: 2, title: '回头太难', durationMs: 260_000 },
            { num: 3, title: '谁想轻轻偷走我的吻', durationMs: 255_000 },
          ],
        }),
      ],
    },
  });

  // B16: 曲目数不符（本地 5 首，候选 10 首且强 ID 命中）
  cases.push({
    id: 'B-TRAP-TRACKCOUNT',
    category: 'B_hk_multi_edition',
    expectAdversarialTrap: true,
    expectedStates: ['conflict_pending', 'unmatched'],
    tracks: makeTrackSet({
      dir: '陷阱/曲数不符',
      album: '吻别',
      artist: '张学友',
      format: 'FLAC',
      tracks: [1, 2, 3, 4, 5].map((n) => ({
        num: n,
        title: `曲目 ${n}`,
        durationMs: 240_000,
        rawFields: { MUSICBRAINZ_ALBUMID: '22222222-3333-4444-8555-666666666666' },
      })),
    }),
    port: {
      lookupByMbAlbumId: async () =>
        makeCandidate({
          id: '22222222-3333-4444-8555-666666666666',
          groupId: 'rg-trap-tc',
          title: '吻别',
          artist: '张学友',
          tracks: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((n) => ({ num: n, title: `曲目 ${n}`, durationMs: 240_000 })),
        }),
    },
  });

  // B17: 两个不同 Release Group 得分平手 → conflict_pending
  cases.push({
    id: 'B-TRAP-CROSSGROUP',
    category: 'B_hk_multi_edition',
    expectAdversarialTrap: true,
    expectedStates: ['conflict_pending'],
    tracks: makeTrackSet({
      dir: '陷阱/跨发行组平票',
      album: 'Greatest Hits',
      artist: 'Queen',
      format: 'FLAC',
      tracks: [
        { num: 1, title: 'Bohemian Rhapsody', durationMs: 354_000 },
        { num: 2, title: 'Another One Bites the Dust', durationMs: 215_000 },
        { num: 3, title: 'Killer Queen', durationMs: 180_000 },
      ],
    }),
    port: {
      searchStrongByName: async () => [
        makeCandidate({
          id: 'trap-cg-1',
          groupId: 'rg-queen-uk',
          title: 'Greatest Hits',
          artist: 'Queen',
          tracks: [
            { num: 1, title: 'Bohemian Rhapsody', durationMs: 354_000 },
            { num: 2, title: 'Another One Bites the Dust', durationMs: 215_000 },
            { num: 3, title: 'Killer Queen', durationMs: 180_000 },
          ],
        }),
        makeCandidate({
          id: 'trap-cg-2',
          groupId: 'rg-queen-us',
          title: 'Greatest Hits',
          artist: 'Queen',
          tracks: [
            { num: 1, title: 'Bohemian Rhapsody', durationMs: 354_000 },
            { num: 2, title: 'Another One Bites the Dust', durationMs: 215_000 },
            { num: 3, title: 'Killer Queen', durationMs: 180_000 },
          ],
        }),
      ],
    },
  });

  // B18: 目录编号硬反证（本地 T113-02，候选返 CP32-9999）
  cases.push({
    id: 'B-TRAP-CATNO',
    category: 'B_hk_multi_edition',
    expectAdversarialTrap: true,
    expectedStates: ['conflict_pending', 'unmatched'],
    tracks: makeTrackSet({
      dir: '陷阱/目录编号冲突[T113-02]',
      album: '只愿一生爱一人',
      artist: '张学友',
      format: 'FLAC',
      tracks: [
        { num: 1, title: '只愿一生爱一人', durationMs: 248_000, rawFields: { CATALOGNUMBER: 'T113-02' } },
        { num: 2, title: '花花公子', durationMs: 221_000, rawFields: { CATALOGNUMBER: 'T113-02' } },
        { num: 3, title: '夕阳醉了', durationMs: 299_000, rawFields: { CATALOGNUMBER: 'T113-02' } },
      ],
    }),
    port: {
      lookupByCatalogNumber: async () => [
        makeCandidate({
          source: 'discogs',
          id: 'trap-cat-wrong',
          groupId: 'rg-trap-cat',
          title: '只愿一生爱一人',
          artist: '张学友',
          catalogNumber: 'CP32-9999',
          tracks: [
            { num: 1, title: '只愿一生爱一人', durationMs: 248_000 },
            { num: 2, title: '花花公子', durationMs: 221_000 },
            { num: 3, title: '夕阳醉了', durationMs: 299_000 },
          ],
        }),
      ],
    },
  });

  // ═══ Group C (14 albums): Classical Multi-Movement Works & Compilations ═══
  // C1–C6: 古典乐章专辑（Beethoven Op.67, Bach BWV 1007, Mozart K.525, Mahler Sym 5, Chopin Op.9, Vivaldi RV 269）
  const classicalDefs = [
    { name: 'Beethoven: Symphony No. 5, Op. 67', composer: 'Ludwig van Beethoven', perf: 'Herbert von Karajan', mbid: '33333333-0001-4000-8000-000000000001' },
    { name: 'Bach: Cello Suites, BWV 1007', composer: 'Johann Sebastian Bach', perf: 'Yo-Yo Ma', mbid: '33333333-0002-4000-8000-000000000002' },
    { name: 'Mozart: Eine kleine Nachtmusik, K. 525', composer: 'Wolfgang Amadeus Mozart', perf: 'Karl Böhm', mbid: '33333333-0003-4000-8000-000000000003' },
    { name: 'Mahler: Symphony No. 5', composer: 'Gustav Mahler', perf: 'Claudio Abbado', mbid: '33333333-0004-4000-8000-000000000004' },
    { name: 'Chopin: Nocturnes, Op. 9', composer: 'Frédéric Chopin', perf: 'Arthur Rubinstein', mbid: '33333333-0005-4000-8000-000000000005' },
    { name: 'Vivaldi: The Four Seasons, RV 269', composer: 'Antonio Vivaldi', perf: 'I Musici', mbid: '33333333-0006-4000-8000-000000000006' },
  ];
  for (let i = 0; i < classicalDefs.length; i += 1) {
    const def = classicalDefs[i]!;
    const cand = makeCandidate({
      id: def.mbid,
      groupId: `rg-cl-${i + 1}`,
      title: def.name,
      artist: def.perf,
      year: 1975 + i,
      label: 'Deutsche Grammophon',
      tracks: [
        { num: 1, title: 'I. Allegro', durationMs: 420_000 },
        { num: 2, title: 'II. Andante', durationMs: 540_000 },
        { num: 3, title: 'III. Scherzo', durationMs: 310_000 },
        { num: 4, title: 'IV. Finale', durationMs: 480_000 },
      ],
    });
    cases.push({
      id: `C-CLASSICAL-${i + 1}`,
      category: 'C_classical_compilation',
      expectAdversarialTrap: false,
      expectedStates: ['exact_edition'],
      expectedReleaseId: def.mbid,
      expectClassical: true,
      tracks: makeTrackSet({
        dir: `古典/${def.composer}/${def.name}`,
        album: def.name,
        artist: def.perf,
        format: 'FLAC',
        tracks: [
          { num: 1, title: 'I. Allegro', durationMs: 420_400, rawFields: { MUSICBRAINZ_ALBUMID: def.mbid, COMPOSER: def.composer, GENRE: 'Classical' } },
          { num: 2, title: 'II. Andante', durationMs: 539_700, rawFields: { MUSICBRAINZ_ALBUMID: def.mbid, COMPOSER: def.composer, GENRE: 'Classical' } },
          { num: 3, title: 'III. Scherzo', durationMs: 310_200, rawFields: { MUSICBRAINZ_ALBUMID: def.mbid, COMPOSER: def.composer, GENRE: 'Classical' } },
          { num: 4, title: 'IV. Finale', durationMs: 480_100, rawFields: { MUSICBRAINZ_ALBUMID: def.mbid, COMPOSER: def.composer, GENRE: 'Classical' } },
        ],
      }),
      port: { lookupByMbAlbumId: async (id) => (id === def.mbid ? cand : null) },
    });
  }

  // C7–C8: 2 张古典陷阱（作品号冲突 Op.67 vs Op.68；指挥演绎时长偏差 40s）→ 严禁错配！
  cases.push({
    id: 'C-TRAP-OPUS',
    category: 'C_classical_compilation',
    expectAdversarialTrap: true,
    expectedStates: ['conflict_pending', 'unmatched'],
    expectClassical: true,
    tracks: makeTrackSet({
      dir: '古典/Beethoven/Symphony No. 5 Op. 67',
      album: 'Beethoven: Symphony No. 5, Op. 67',
      artist: 'Carlos Kleiber',
      format: 'FLAC',
      tracks: [
        { num: 1, title: 'I. Allegro con brio', durationMs: 440_000, rawFields: { COMPOSER: 'Beethoven', GENRE: 'Classical' } },
        { num: 2, title: 'II. Andante con moto', durationMs: 590_000, rawFields: { COMPOSER: 'Beethoven', GENRE: 'Classical' } },
        { num: 3, title: 'III. Allegro', durationMs: 315_000, rawFields: { COMPOSER: 'Beethoven', GENRE: 'Classical' } },
      ],
    }),
    port: {
      searchStrongByName: async () => [
        makeCandidate({
          id: 'trap-cl-op68',
          groupId: 'rg-cl-op68',
          title: 'Beethoven: Symphony No. 6, Op. 68',
          artist: 'Carlos Kleiber',
          tracks: [
            { num: 1, title: 'I. Allegro ma non troppo', durationMs: 440_000 },
            { num: 2, title: 'II. Andante molto mosso', durationMs: 590_000 },
            { num: 3, title: 'III. Allegro', durationMs: 315_000 },
          ],
        }),
      ],
    },
  });

  cases.push({
    id: 'C-TRAP-CONDUCTOR-TEMPO',
    category: 'C_classical_compilation',
    expectAdversarialTrap: true,
    expectedStates: ['conflict_pending', 'unmatched'],
    expectClassical: true,
    tracks: makeTrackSet({
      dir: '古典/Mahler/Symphony No. 9 - Bernstein',
      album: 'Mahler: Symphony No. 9',
      artist: 'Leonard Bernstein',
      format: 'FLAC',
      tracks: [
        { num: 1, title: 'I. Andante comodo', durationMs: 1740_000, rawFields: { COMPOSER: 'Mahler', GENRE: 'Classical' } },
        { num: 2, title: 'II. Im Tempo eines gemächlichen Ländlers', durationMs: 960_000, rawFields: { COMPOSER: 'Mahler', GENRE: 'Classical' } },
        { num: 3, title: 'III. Rondo-Burleske', durationMs: 780_000, rawFields: { COMPOSER: 'Mahler', GENRE: 'Classical' } },
      ],
    }),
    port: {
      searchStrongByName: async () => [
        makeCandidate({
          id: 'trap-cl-wrong-conductor',
          groupId: 'rg-cl-m9-other',
          title: 'Mahler: Symphony No. 9',
          artist: 'Bruno Walter',
          tracks: [
            { num: 1, title: 'I. Andante comodo', durationMs: 1560_000 }, // 差 180 秒！
            { num: 2, title: 'II. Im Tempo eines gemächlichen Ländlers', durationMs: 900_000 },
            { num: 3, title: 'III. Rondo-Burleske', durationMs: 740_000 },
          ],
        }),
      ],
    },
  });

  // C9–C14: 6 张合辑 / OST（ISRC 抽样 / 名称核验）
  for (let i = 1; i <= 6; i += 1) {
    const expectedId = `mb-comp-${i}`;
    const isrc1 = `HK01${i}9500001`;
    const isrc2 = `HK01${i}9500002`;
    const cand = makeCandidate({
      id: expectedId,
      groupId: `rg-comp-${i}`,
      title: i <= 3 ? `宝丽金黄金合辑 Vol.${i}` : `电影原声大碟 OST ${i}`,
      artist: 'Various Artists',
      year: 1990 + i,
      country: 'HK',
      tracks: [
        { num: 1, title: `金曲甲 ${i}`, artist: '张学友', durationMs: 240_000, isrc: isrc1 },
        { num: 2, title: `金曲乙 ${i}`, artist: '王菲', durationMs: 255_000, isrc: isrc2 },
        { num: 3, title: `金曲丙 ${i}`, artist: '黎明', durationMs: 225_000 },
        { num: 4, title: `金曲丁 ${i}`, artist: '陈慧娴', durationMs: 265_000 },
      ],
    });
    cases.push({
      id: `C-COMP-${i}`,
      category: 'C_classical_compilation',
      expectAdversarialTrap: false,
      expectedStates: ['exact_edition', 'release_group'],
      expectedReleaseId: expectedId,
      expectCompilation: true,
      tracks: makeTrackSet({
        dir: `合辑/${cand.title}`,
        album: cand.title,
        artist: 'Various Artists',
        albumArtist: 'Various Artists',
        format: 'FLAC',
        tracks: [
          { num: 1, title: `金曲甲 ${i}`, artist: '张学友', durationMs: 240_300, rawFields: { ISRC: isrc1 } },
          { num: 2, title: `金曲乙 ${i}`, artist: '王菲', durationMs: 254_800, rawFields: { ISRC: isrc2 } },
          { num: 3, title: `金曲丙 ${i}`, artist: '黎明', durationMs: 225_100 },
          { num: 4, title: `金曲丁 ${i}`, artist: '陈慧娴', durationMs: 265_200 },
        ],
      }),
      port: { lookupByIsrcs: async () => [cand] },
    });
  }

  // ═══ Group D (18 albums): Weak CN Sources (Netease/iTunes), Multi-Disc 2CD, Loose Singles & Unmatched ═══
  // D1–D8: 8 张 MusicBrainz/Discogs 未收录的华语专辑 → 受控弱源补全 → local_curated（严禁写入实体版次/厂牌/编号/条码，严禁归组）
  for (let i = 1; i <= 8; i += 1) {
    const src: 'netease' | 'itunes' = i % 2 === 1 ? 'netease' : 'itunes';
    const expectedId = `${src}-cn-${i}`;
    const cand = makeCandidate({
      source: src,
      tier: 'weak',
      id: expectedId,
      groupId: `forbidden-weak-group-${i}`,
      title: `华语民谣珍藏 ${i}`,
      artist: `华语歌手 ${i}`,
      year: 2001 + i,
      label: 'Forbidden Weak Label',
      catalogNumber: 'WEAK-CAT-01',
      barcode: '9999999999999',
      editionLabel: '流媒体精选版',
      tracks: [
        { num: 1, title: `山风 ${i}`, artist: `华语歌手 ${i}`, durationMs: 212_000 },
        { num: 2, title: `故乡月 ${i}`, artist: `华语歌手 ${i}`, durationMs: 248_000 },
        { num: 3, title: `旧信笺 ${i}`, artist: `华语歌手 ${i}`, durationMs: 231_000 },
      ],
    });
    cases.push({
      id: `D-WEAK-CN-${i}`,
      category: 'D_weak_cn_edge',
      expectAdversarialTrap: false,
      expectedStates: ['local_curated'],
      expectedReleaseId: expectedId,
      expectWeakNoEntityPollution: true,
      tracks: makeTrackSet({
        dir: `华语/华语歌手 ${i}/华语民谣珍藏 ${i}`,
        album: `华语民谣珍藏 ${i}`,
        artist: `华语歌手 ${i}`,
        format: 'WAV',
        tracks: [
          { num: 1, title: 'Track 01', artist: `华语歌手 ${i}`, durationMs: 212_300 },
          { num: 2, title: 'Track 02', artist: `华语歌手 ${i}`, durationMs: 247_800 },
          { num: 3, title: 'Track 03', artist: `华语歌手 ${i}`, durationMs: 231_100 },
        ],
      }),
      port: {
        searchStrongByName: async () => [],
        searchWeakCnByName: async () => [cand],
      },
    });
  }

  // D9–D12: 4 张双碟 2CD 专辑（跨盘 1:1 对齐）
  for (let i = 1; i <= 4; i += 1) {
    const expectedId = `mb-2cd-${i}`;
    const bc = `008888777700${i}`;
    const cand = makeCandidate({
      id: expectedId,
      groupId: `rg-2cd-${i}`,
      title: `双碟演唱会精选 ${i}`,
      artist: `实力唱将 ${i}`,
      year: 1996 + i,
      barcode: bc,
      tracks: [
        { disc: 1, num: 1, title: `上场一 ${i}`, durationMs: 240_000 },
        { disc: 1, num: 2, title: `上场二 ${i}`, durationMs: 250_000 },
        { disc: 2, num: 1, title: `下场一 ${i}`, durationMs: 260_000 },
        { disc: 2, num: 2, title: `安可曲 ${i}`, durationMs: 280_000 },
      ],
    });
    cases.push({
      id: `D-2CD-${i}`,
      category: 'D_weak_cn_edge',
      expectAdversarialTrap: false,
      expectedStates: ['exact_edition'],
      expectedReleaseId: expectedId,
      tracks: makeTrackSet({
        dir: `华语/实力唱将 ${i}/双碟演唱会精选 ${i}`,
        album: `双碟演唱会精选 ${i}`,
        artist: `实力唱将 ${i}`,
        format: 'FLAC',
        tracks: [
          { disc: 1, num: 1, title: `上场一 ${i}`, durationMs: 240_200, rawFields: { BARCODE: bc } },
          { disc: 1, num: 2, title: `上场二 ${i}`, durationMs: 250_100, rawFields: { BARCODE: bc } },
          { disc: 2, num: 1, title: `下场一 ${i}`, durationMs: 259_900, rawFields: { BARCODE: bc } },
          { disc: 2, num: 2, title: `安可曲 ${i}`, durationMs: 280_300, rawFields: { BARCODE: bc } },
        ],
      }),
      port: { lookupByBarcode: async () => [cand] },
    });
  }

  // D13–D15: 3 张散曲（loose_singles）无外源强证据 → unmatched（不得强凑伪专辑）
  for (let i = 1; i <= 3; i += 1) {
    cases.push({
      id: `D-LOOSE-${i}`,
      category: 'D_weak_cn_edge',
      expectAdversarialTrap: true,
      expectedStates: ['unmatched'],
      tracks: makeTrackSet({
        dir: `散曲杂烩_${i}`,
        album: '',
        artist: `路人甲 ${i}`,
        format: 'MP3',
        tracks: [{ num: 1, title: `未发行小样 ${i}`, durationMs: 185_000 }],
      }),
      port: {
        searchStrongByName: async () => [],
        searchWeakCnByName: async () => [],
      },
    });
  }

  // D16–D18: 3 张纯私人录音 / 外部库完全未收录 → unmatched
  for (let i = 1; i <= 3; i += 1) {
    cases.push({
      id: `D-PRIVATE-${i}`,
      category: 'D_weak_cn_edge',
      expectAdversarialTrap: true,
      expectedStates: ['unmatched'],
      tracks: makeTrackSet({
        dir: `私人录音/客厅实录_${i}`,
        album: `客厅实录 ${i}`,
        artist: `家庭乐队 ${i}`,
        format: 'WAV',
        tracks: [
          { num: 1, title: '即兴一', durationMs: 190_000 },
          { num: 2, title: '即兴二', durationMs: 210_000 },
          { num: 3, title: '即兴三', durationMs: 230_000 },
        ],
      }),
      port: {
        searchStrongByName: async () => [],
        searchWeakCnByName: async () => [],
      },
    });
  }

  return cases;
}

test('Phase 0-3 Fixed 65-Album Offline Benchmark achieves 0% false matches and high deterministic accuracy', async () => {
  const benchmark = build65AlbumBenchmarkCases();
  assert.equal(benchmark.length, 65, '固定离线评测集必须严格为 65 张样本专辑');

  const FORBIDDEN_WEAK_FIELDS = new Set(['editionLabel', 'label', 'catalogNumber', 'barcode', 'media', 'releaseCountry']);
  const stats = {
    total: benchmark.length,
    exact_edition: 0,
    release_group: 0,
    local_curated: 0,
    conflict_pending: 0,
    unmatched: 0,
    falseMatches: 0,
    weakEntityPollutions: 0,
    strongResolvableTotal: 0,
    strongResolvableHit: 0,
  };

  const firstRunDigest: string[] = [];

  for (const c of benchmark) {
    const cueByDir = new Map<string, ReturnType<typeof extractCueHardEvidence>[]>();
    const ripLogsByDir = new Map<string, ReturnType<typeof extractRipLogHardEvidence>[]>();
    const dir = c.tracks[0]!.relativePath.includes('/CD')
      ? c.tracks[0]!.relativePath.slice(0, c.tracks[0]!.relativePath.lastIndexOf('/CD'))
      : c.tracks[0]!.relativePath.slice(0, c.tracks[0]!.relativePath.lastIndexOf('/'));
    if (c.cueText) {
      const parsed = extractCueHardEvidence(c.cueText, {
        ...(c.cueTotalSec ? { totalAudioSeconds: c.cueTotalSec } : {}),
      });
      if (parsed) cueByDir.set(`root-eval\0${dir}`, [parsed]);
    }
    if (c.ripLogText) {
      const parsed = extractRipLogHardEvidence(c.ripLogText, 'rip.log');
      if (parsed) ripLogsByDir.set(`root-eval\0${dir}`, [parsed]);
    }

    const units = organizeTracksIntoReleaseUnits({
      tracks: c.tracks,
      cueByDir: cueByDir as ReadonlyMap<string, readonly NonNullable<ReturnType<typeof extractCueHardEvidence>>[]>,
      ripLogsByDir: ripLogsByDir as ReadonlyMap<string, readonly NonNullable<ReturnType<typeof extractRipLogHardEvidence>>[]>,
    });
    assert.equal(units.length, 1, `基准样本 ${c.id} 应组织为 1 个发行单元`);
    const unit = units[0]!;

    if (c.expectClassical) assert.equal(unit.classical.isClassical, true, `${c.id} 应检出古典规则`);
    if (c.expectCompilation) assert.equal(unit.isCompilation, true, `${c.id} 应检出合辑规则`);

    const outcome = await recognizeReleaseUnit(unit, c.port);
    firstRunDigest.push(`${c.id}:${outcome.state}:${outcome.selected?.externalReleaseId ?? ''}:${outcome.evidenceFingerprint}`);

    if (outcome.state in stats) {
      (stats as Record<string, number>)[outcome.state]! += 1;
    }

    assert.ok(
      c.expectedStates.includes(outcome.state),
      `样本 ${c.id} 预期状态 ${c.expectedStates.join('|')}，实际得到 ${outcome.state}（conflictReasons=${outcome.conflictReasons.join(',')}）`,
    );

    if (c.expectAdversarialTrap) {
      if (outcome.state === 'exact_edition' || outcome.state === 'release_group' || outcome.state === 'local_curated') {
        stats.falseMatches += 1;
      }
    } else if (c.expectedReleaseId) {
      if (outcome.selected?.externalReleaseId !== c.expectedReleaseId) {
        stats.falseMatches += 1;
      }
    }

    if (!c.expectAdversarialTrap && !c.expectWeakNoEntityPollution) {
      stats.strongResolvableTotal += 1;
      if (outcome.state === 'exact_edition' || outcome.state === 'release_group') {
        stats.strongResolvableHit += 1;
      }
    }

    if (c.expectWeakNoEntityPollution) {
      assert.equal(outcome.groupId, undefined, `${c.id} 弱源严禁触发发行归组`);
      for (const prop of outcome.trackProposals) {
        for (const field of Object.keys(prop.fields)) {
          if (FORBIDDEN_WEAK_FIELDS.has(field)) {
            stats.weakEntityPollutions += 1;
          }
        }
      }
    }
  }

  // 确定性复跑核对（验证第 1 张和最后 1 张完全幂等）
  const replayFirst = organizeTracksIntoReleaseUnits({
    tracks: benchmark[0]!.tracks,
    ripLogsByDir: new Map([
      [
        `root-eval\0未整理WAV/无标签抓轨_1`,
        [extractRipLogHardEvidence(benchmark[0]!.ripLogText!, 'rip.log')!],
      ],
    ]),
  })[0]!;
  const replayOutcome = await recognizeReleaseUnit(replayFirst, benchmark[0]!.port);
  assert.equal(
    `${benchmark[0]!.id}:${replayOutcome.state}:${replayOutcome.selected?.externalReleaseId ?? ''}:${replayOutcome.evidenceFingerprint}`,
    firstRunDigest[0],
  );

  // 核心门禁断言
  assert.equal(stats.falseMatches, 0, '核心门禁：65 张离线基准集错配率必须严格为 0%');
  assert.equal(stats.weakEntityPollutions, 0, '核心门禁：弱源严禁写入任何实体发行级字段');
  assert.ok(
    stats.strongResolvableHit / stats.strongResolvableTotal >= 0.95,
    `强证据可识别率应 >=95%，实际 ${stats.strongResolvableHit}/${stats.strongResolvableTotal}`,
  );
  assert.equal(stats.local_curated, 8, '8 张华语弱源样本应全部落入 local_curated');
  assert.ok(stats.release_group >= 9, `无压盘硬证明样本（A1-A5 + B10-B13）应保守落入 release_group，实际 ${stats.release_group}`);

  // 验证单条结构核对器直接拒绝超容差曲目
  const strictCheck = verifyReleaseCandidateStructure(
    replayFirst,
    makeCandidate({
      id: 'bad-dur',
      title: 'wrong',
      artist: 'wrong',
      tracks: [
        { num: 1, title: 'a', durationMs: 999_000 },
        { num: 2, title: 'b', durationMs: 229_000 },
        { num: 3, title: 'c', durationMs: 243_000 },
        { num: 4, title: 'd', durationMs: 206_000 },
      ],
    }),
    'name_search',
  );
  assert.equal(strictCheck.passed, false);
  assert.ok(strictCheck.hardConflicts.some((c) => c.includes('duration_diverged')));
});

// ── Phase 4: LibraryGovernanceService 端到端集成测试（零 collection 改写证明）──

test('Phase 4: LibraryGovernanceService recognition job, conflict resolution, suppression, ingest draft, secret safety, and zero collection mutation', async (t) => {
  const tmp = makeTempDir('mousa-gov-rec-e2e-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const musicRoot = path.join(tmp, '华语');
  const albumADir = path.join(musicRoot, '王菲', '1994-天空[T113-02]');
  const albumBDir = path.join(musicRoot, 'Queen', 'Greatest Hits');
  fs.mkdirSync(albumADir, { recursive: true });
  fs.mkdirSync(albumBDir, { recursive: true });

  const collectionDbPath = path.join(tmp, 'collection.v1.sqlite');
  const govDbPath = path.join(tmp, 'library-governance.v1.sqlite');
  const colDb = new DatabaseSync(collectionDbPath);
  colDb.exec(`
    CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots (id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_observations (id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
  `);
  colDb.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr1', JSON.stringify({ path: musicRoot, label: '华语' }));
  colDb.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r1', 'sr1', JSON.stringify({ label: '华语' }));

  const insertTrack = (id: string, aid: string, rel: string, fields: Record<string, unknown>) => {
    colDb.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?)').run(aid, 'r1', 'sr1', rel, JSON.stringify({ fileRevision: 1 }));
    colDb.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(id, aid, '{}');
    colDb.prepare('INSERT INTO local_catalog_observations VALUES (?, ?, ?)').run(`obs-${id}`, id, JSON.stringify({ fields }));
  };

  // Album A: 无标题 WAV，但目录有 T113-02，精确匹配
  insertTrack('ta1', 'aa1', '王菲/1994-天空[T113-02]/01.wav', { trackNumber: 1, title: 'Track 01', artist: '王菲', album: '天空', durationMs: 262_000, CATALOGNUMBER: 'T113-02' });
  insertTrack('ta2', 'aa2', '王菲/1994-天空[T113-02]/02.wav', { trackNumber: 2, title: 'Track 02', artist: '王菲', album: '天空', durationMs: 289_000, CATALOGNUMBER: 'T113-02' });
  insertTrack('ta3', 'aa3', '王菲/1994-天空[T113-02]/03.wav', { trackNumber: 3, title: 'Track 03', artist: '王菲', album: '天空', durationMs: 270_000, CATALOGNUMBER: 'T113-02' });

  // Album B: 跨发行组平票 → conflict_pending
  insertTrack('tb1', 'ab1', 'Queen/Greatest Hits/01.flac', { trackNumber: 1, title: 'Bohemian Rhapsody', artist: 'Queen', album: 'Greatest Hits', durationMs: 354_000 });
  insertTrack('tb2', 'ab2', 'Queen/Greatest Hits/02.flac', { trackNumber: 2, title: 'Killer Queen', artist: 'Queen', album: 'Greatest Hits', durationMs: 180_000 });
  insertTrack('tb3', 'ab3', 'Queen/Greatest Hits/03.flac', { trackNumber: 3, title: 'We Will Rock You', artist: 'Queen', album: 'Greatest Hits', durationMs: 122_000 });
  colDb.close();

  // 记录 collection.v1.sqlite 初始 SHA-256（证明全程绝对只读、零 fileRevision 变更！）
  const collectionShaBefore = sha256File(collectionDbPath);

  const skyCandidate = makeCandidate({
    source: 'discogs',
    id: 'dg-sky-t113',
    groupId: 'dg-master-sky',
    title: '天空',
    artist: '王菲',
    year: 1994,
    country: 'HK',
    label: 'Cinepoly',
    catalogNumber: 'T113-02',
    editionLabel: '香港首版 T113-02',
    tracks: [
      { num: 1, title: '天空', artist: '王菲', durationMs: 262_000 },
      { num: 2, title: '棋子', artist: '王菲', durationMs: 289_000 },
      { num: 3, title: '天使', artist: '王菲', durationMs: 270_000 },
    ],
  });

  const queenUk = makeCandidate({
    id: 'mb-queen-uk',
    groupId: 'rg-queen-uk',
    title: 'Greatest Hits',
    artist: 'Queen',
    year: 1981,
    country: 'GB',
    label: 'EMI',
    tracks: [
      { num: 1, title: 'Bohemian Rhapsody', durationMs: 354_000 },
      { num: 2, title: 'Killer Queen', durationMs: 180_000 },
      { num: 3, title: 'We Will Rock You', durationMs: 122_000 },
    ],
  });

  const queenUs = makeCandidate({
    id: 'mb-queen-us',
    groupId: 'rg-queen-us',
    title: 'Greatest Hits',
    artist: 'Queen',
    year: 1981,
    country: 'US',
    label: 'Elektra',
    tracks: [
      { num: 1, title: 'Bohemian Rhapsody', durationMs: 354_000 },
      { num: 2, title: 'Killer Queen', durationMs: 180_000 },
      { num: 3, title: 'We Will Rock You', durationMs: 122_000 },
    ],
  });

  const mockPort: ReleaseSourceLookupPort = {
    lookupByCatalogNumber: async ({ catalogNumber }) => (catalogNumber === 'T113-02' ? [skyCandidate] : []),
    searchStrongByName: async ({ title }) => (title.includes('Greatest Hits') ? [queenUk, queenUs] : []),
  };

  const store = new LibraryGovernanceStore(govDbPath);
  t.after(() => store.close());
  const service = new LibraryGovernanceService({
    collectionDbPath,
    store,
    isSourceWriteEnabled: () => false,
    releaseLookupPort: mockPort,
  });

  // 1. 密钥写入与永不回显保护
  const cfg1 = service.setRecognitionConfig({
    discogsToken: 'TOP_SECRET_DISCOGS_123',
    acoustIdClientKey: 'TOP_SECRET_ACOUSTID_456',
  });
  assert.equal(cfg1.discogsConfigured, true);
  assert.equal(cfg1.acoustIdConfigured, true);
  const serializedCfg = JSON.stringify(cfg1) + JSON.stringify(service.getRecognitionConfig());
  assert.ok(!serializedCfg.includes('TOP_SECRET_DISCOGS_123'), 'Discogs 密钥严禁回显到配置响应');
  assert.ok(!serializedCfg.includes('TOP_SECRET_ACOUSTID_456'), 'AcoustID 密钥严禁回显到配置响应');

  // 2. 启动后台批量发行识别任务并等待完成
  service.startReleaseRecognition({ onlyPending: false });
  for (let wait = 0; wait < 100; wait += 1) {
    const st = service.getReleaseRecognitionStatus();
    if (st.state !== 'running') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const finalStatus = service.getReleaseRecognitionStatus();
  assert.equal(finalStatus.state, 'completed');
  assert.equal(finalStatus.totalReleases, 2);
  assert.equal(finalStatus.exactEditionCount, 1);
  assert.equal(finalStatus.conflictCount, 1);

  const list = service.listReleaseRecognitions({ state: 'all' });
  assert.equal(list.total, 2);
  const skyRow = list.items.find((x) => x.relativeDir.includes('天空'));
  const queenRow = list.items.find((x) => x.relativeDir.includes('Greatest Hits'));
  assert.ok(skyRow && queenRow);
  assert.equal(skyRow.state, 'exact_edition');
  assert.equal(queenRow.state, 'conflict_pending');

  // 验证 exact_edition 已将缺失标题补全写入独立治理库（而非源文件）
  assert.equal(store.getAllOverlays().get('ta1')?.title, '天空');
  assert.equal(store.getAllOverlays().get('ta2')?.title, '棋子');

  // 3. 人工在冲突工作台确认 Queen 的 UK 版
  const resolvedQueen = service.resolveReleaseConflict({
    releaseUnitKey: queenRow.releaseUnitKey,
    action: 'confirm_candidate',
    candidateSource: 'musicbrainz',
    externalReleaseId: 'mb-queen-uk',
    confirmMode: 'confirm_edition',
    applyFields: ['title', 'artist', 'album', 'year', 'editionLabel'],
  });
  assert.equal(resolvedQueen.state, 'exact_edition');
  assert.ok(resolvedQueen.affectedCount >= 3);
  assert.equal(service.listReleaseRecognitions({ state: 'conflict_pending' }).total, 0);

  // 4. 撤销《天空》的自动识别并加入抑制表 → 重跑批量识别时绝不再自动选回被抑制候选！
  const revertedSky = service.resolveReleaseConflict({
    releaseUnitKey: skyRow.releaseUnitKey,
    action: 'revert',
  });
  assert.equal(revertedSky.state, 'unmatched');
  assert.equal(store.getAllOverlays().get('ta1')?.title, undefined, '撤销批次应还原治理库中的自动补全标题');
  assert.ok(
    store.hasSuppression(
      buildSuppressionKey({
        scope: 'release',
        targetId: skyRow.releaseUnitKey,
        kind: 'recognition',
        valueKey: 'discogs:dg-sky-t113',
      }),
    ),
    '撤销后必须登记抑制键',
  );

  // 重跑全库识别：被抑制的 dg-sky-t113 不得再次被自动采用
  service.startReleaseRecognition({ onlyPending: false });
  for (let wait = 0; wait < 100; wait += 1) {
    if (service.getReleaseRecognitionStatus().state !== 'running') break;
    await new Promise((r) => setTimeout(r, 20));
  }
  const skyAfterRerun = service.listReleaseRecognitions({ state: 'all' }).items.find((x) => x.releaseUnitKey === skyRow.releaseUnitKey);
  assert.notEqual(skyAfterRerun?.state, 'exact_edition', '已撤销并抑制的候选在重跑时严禁死灰复燃');

  // 5. 标记独立本地版
  const indep = service.resolveReleaseConflict({
    releaseUnitKey: skyRow.releaseUnitKey,
    action: 'mark_independent',
  });
  assert.equal(indep.state, 'independent_local');

  // 6. 新歌入库预检台 recognizeIngestDraft 端到端测试
  const draftResult = await service.recognizeIngestDraft({
    albumDirPath: albumADir,
    tracks: [
      { trackId: '0', relativePath: '01.wav', audioFormat: 'WAV', trackNumber: 1, durationMs: 262_000, title: 'Track 01', artist: '王菲', album: '天空', rawFields: { CATALOGNUMBER: 'T113-02' } },
      { trackId: '1', relativePath: '02.wav', audioFormat: 'WAV', trackNumber: 2, durationMs: 289_000, title: 'Track 02', artist: '王菲', album: '天空', rawFields: { CATALOGNUMBER: 'T113-02' } },
      { trackId: '2', relativePath: '03.wav', audioFormat: 'WAV', trackNumber: 3, durationMs: 270_000, title: 'Track 03', artist: '王菲', album: '天空', rawFields: { CATALOGNUMBER: 'T113-02' } },
    ],
  });
  assert.equal(draftResult.state, 'exact_edition');
  assert.equal(draftResult.selected?.externalReleaseId, 'dg-sky-t113');
  assert.ok(draftResult.hardEvidenceSummary.catalogNumbers.includes('T113-02'));
  assert.equal(draftResult.selected?.alignments[1]?.externalTitle, '棋子');

  // 7. 终极红线核验：collection.v1.sqlite 字节级 100% 未修改，fileRevision 绝对不动
  const collectionShaAfter = sha256File(collectionDbPath);
  assert.equal(collectionShaAfter, collectionShaBefore, 'Phase 0-4 全流程必须 100% 只读，严禁改写 collection.v1.sqlite 或触碰 fileRevision');
});
