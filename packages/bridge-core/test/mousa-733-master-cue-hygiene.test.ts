import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import * as dto from '@music-bridge/contracts'
import { createLocalAlbumSqlReader } from '../src/collection/local-album-browser/sql-read.js'
import { groupLocalAlbumSnapshot, isStudioMasterAlbum } from '../src/collection/local-album-browser/grouping.js'
import { extractVersionTokens } from '../src/library/local-name-rules.js'
import type { LocalAlbumTrackFact } from '../src/collection/local-album-browser/types.js'
import type { LocalAlbumSqlCodec, LocalAlbumSqlCueStored } from '../src/collection/local-album-browser/sql-types.js'
import type { ScanFileState } from '../src/collection/local-scan-facts.js'
import { isMojibakeText, isSuspiciousDaily35Candidate } from '../src/recommendations/recommender.js'
import { computeFoldedArtistKey, computeFoldedWorkKey, FileAudioIndexPort, STUDIO_DURATION_SQL } from '../src/recommendations/audio-index.js'

const id = (n: number) => `33333333-3333-4333-8333-${String(n).padStart(12, '0')}`
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const rootId = id(1)
const rootView: dto.LocalRootView = {
  root: { id: rootId, sourceRootId: id(101), role: 'library', revision: '1' },
  label: '华语',
  availability: 'ONLINE',
}
const projectionFields = [...dto.LOCAL_METADATA_TEXT_FIELDS, ...dto.LOCAL_METADATA_ARTIST_FIELDS]
const tokens = (raw: dto.LocalMetadata): dto.VersionNameToken[] =>
  (['title', 'artist', 'album'] as const).flatMap(field => (raw[field] ? extractVersionTokens(raw[field]!, field) : [])).slice(0, 64)

function makeTrack(n: number, relative: string, raw: dto.LocalMetadata): LocalAlbumTrackFact {
  return {
    relative,
    rawMetadata: { ...raw },
    summary: {
      track: { id: id(1000 + n), assetId: id(10000 + n), selectionRevision: '1', segment: null },
      asset: {
        id: id(10000 + n),
        libraryRootId: rootId,
        sourceRootId: id(101),
        rootRevision: '1',
        fileRevision: '1',
        locationRevision: '1',
        sampleFrames: null,
        timebaseHz: null,
      },
      metadata: { ...raw },
      versionTokens: tokens(raw),
    },
    hasArtwork: true,
    artworkState: 'available',
    artworkRevision: 'embedded-1',
  }
}

function makeCue(n: number, relative: string, assets: readonly LocalAlbumTrackFact[]): LocalAlbumSqlCueStored {
  let fileOrdinal = 0
  let previous = ''
  const tracks: dto.LocalCueTrackFact[] = assets.map((fact, index) => {
    const asset = fact.summary.asset
    if (asset.id !== previous) {
      fileOrdinal += 1
      previous = asset.id
    }
    return {
      trackNumber: index + 1,
      fileOrdinal,
      assetReference: {
        assetId: asset.id,
        libraryRootId: asset.libraryRootId,
        sourceRootId: asset.sourceRootId,
        rootRevision: asset.rootRevision,
        fileRevision: asset.fileRevision,
        locationRevision: asset.locationRevision,
        relative: fact.relative,
        signature: `signature-${asset.id}`,
      },
      timebase: 'cue-cd-frames',
      framesPerSecond: 75,
      index00Frames: null,
      index01Frames: index * 75,
      endFrames: null,
      evidence: 'cue-text-declared',
      playback: 'NOT_VERIFIED',
    }
  })
  return {
    id: id(60000 + n),
    sidecarId: id(61000 + n),
    libraryRootId: rootId,
    sourceRootId: id(101),
    rootRevision: '1',
    item: {
      relative,
      signature: `cue-sig-${n}`,
      parserVersion: 'cue-text-75fps/mbrs003-v1',
      outcome: 'accepted',
      failureCode: null,
      reused: false,
      previousSnapshotId: null,
      result: { status: 'ok', tracks },
    },
  }
}

function buildSqlFixture(t: test.TestContext, tracks: readonly LocalAlbumTrackFact[], cues: readonly LocalAlbumSqlCueStored[]) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE local_catalog_tracks(id TEXT PRIMARY KEY,asset_id TEXT NOT NULL,data TEXT NOT NULL);
    CREATE TABLE local_catalog_assets(id TEXT PRIMARY KEY,root_id TEXT NOT NULL,source_root_id TEXT NOT NULL,relative TEXT NOT NULL,sha256 TEXT,data TEXT NOT NULL);
    CREATE INDEX local_scan_catalog_locator ON local_catalog_assets(root_id,relative);
    CREATE TABLE local_catalog_editions(id TEXT PRIMARY KEY,data TEXT NOT NULL);
    CREATE TABLE local_catalog_edition_tracks(id TEXT PRIMARY KEY,edition_id TEXT NOT NULL,track_id TEXT NOT NULL,data TEXT NOT NULL);
    CREATE TABLE local_catalog_overrides(track_id TEXT PRIMARY KEY,data TEXT NOT NULL);
    CREATE TABLE local_scan_file_state(library_root_id TEXT NOT NULL,relative TEXT NOT NULL,asset_id TEXT,data TEXT NOT NULL,PRIMARY KEY(library_root_id,relative));
    CREATE TABLE local_cue_sources(library_root_id TEXT NOT NULL,relative TEXT NOT NULL,data TEXT NOT NULL);`)
  const rawMap = new Map<string, { ordinal: number; fields: dto.LocalMetadata }>()
  for (const [index, fact] of tracks.entries()) {
    const { summary } = fact
    rawMap.set(summary.track.id, { ordinal: index + 1, fields: fact.rawMetadata })
    db.prepare('INSERT INTO local_catalog_tracks VALUES(?,?,?)').run(summary.track.id, summary.track.assetId, JSON.stringify(summary.track))
    db.prepare('INSERT INTO local_catalog_assets VALUES(?,?,?,?,?,?)').run(summary.asset.id, summary.asset.libraryRootId, summary.asset.sourceRootId, fact.relative, null, JSON.stringify(summary.asset))
    const scan: ScanFileState = {
      libraryRootId: summary.asset.libraryRootId,
      relative: fact.relative,
      signature: `signature-${summary.asset.id}`,
      parserVersion: 'music-metadata-11.15.0/mbrs003-v3',
      outcome: 'accepted',
      assetId: summary.asset.id,
      trackId: summary.track.id,
      failureCode: null,
      readFacts: {
        technical: { container: 'WAVE', codec: 'PCM', lossless: true, sampleRateHz: 44100, channels: 2, bitsPerSample: 16, durationSeconds: 240, evidence: 'bounded-parser-reported' },
        coverEvidence: [{ mime: 'image/jpeg', bytes: 4, sha256: 'a'.repeat(64), evidence: 'encoded-bytes-magic-and-digest' }],
        readEvidence: { bytesRead: 1024, readCalls: 1, maxReadBytes: 1024, allocationBytes: 1024, elapsedMs: 1, wholeAudioHash: false, wholeAudioDecode: false },
      },
    }
    db.prepare('INSERT INTO local_scan_file_state VALUES(?,?,?,?)').run(scan.libraryRootId, scan.relative, scan.assetId, JSON.stringify(scan))
  }
  for (const c of cues) {
    db.prepare('INSERT INTO local_cue_sources VALUES(?,?,?)').run(c.libraryRootId, c.item.relative, JSON.stringify(c))
  }
  const projectionSql = `WITH source_full AS(SELECT json_extract(value,'$.trackId') track_id,json_extract(value,'$.ordinal') ordinal,json_extract(value,'$.fields') fields FROM json_each(@sourceRaw)),candidates AS (
    SELECT t.rowid ordinal,t.id,t.asset_id,t.data,a.id asset_record_id,a.root_id,a.source_root_id,a.relative,a.sha256,a.data asset_data,
    ${projectionFields.flatMap(field => [
      `json_extract(sf.fields,'$.${field}') raw_${field}`,
      `coalesce(json_extract(v.data,'$.fields.${field}'),json_extract(sf.fields,'$.${field}')) effective_${field}`,
    ]).join(',')}
    FROM local_catalog_tracks t JOIN local_catalog_assets a ON a.id=t.asset_id LEFT JOIN local_catalog_overrides v ON v.track_id=t.id LEFT JOIN source_full sf ON sf.track_id=t.id WHERE @root IS NULL OR a.root_id=@root)`
  const codec: LocalAlbumSqlCodec = {
    boundedRow() {},
    track: row => JSON.parse(String(row.data)) as dto.LocalTrack,
    asset: row => JSON.parse(String(row.data)) as dto.AudioAsset,
    versionTokens: raw => tokens(raw),
    scanState(rid, relative) {
      const row = db.prepare('SELECT data FROM local_scan_file_state WHERE library_root_id=? AND relative=?').get(rid, relative)
      return row ? (JSON.parse(String(row.data)) as ScanFileState) : null
    },
    cue: raw => JSON.parse(String(raw)) as LocalAlbumSqlCueStored,
  }
  return createLocalAlbumSqlReader(db, { projectionSql, sourceLookup: trackId => rawMap.get(trackId) }, codec, {
    revision: 'source-733',
    roots: [rootView],
    nameEnhancements: [],
  })
}

test('Item 7: 同目录已有 14 首分轨曲目的整轨 CUE 不再误报 cue-unsplit，并标为 whole-disc-split', t => {
  const dir = '林俊杰/2004-江南[内地版][WAV]/2004-江南[内地版][WAV]'
  const splitTracks = Array.from({ length: 14 }, (_, i) =>
    makeTrack(i + 1, `${dir}/${String(i + 1).padStart(2, '0')} 林俊杰 - 曲目${i + 1}.wav`, {
      title: `曲目${i + 1}`,
      artist: '林俊杰',
      album: '江南 [内地版]',
      track: String(i + 1),
      year: '2004',
    }),
  )
  const wholeDisc = makeTrack(50, `${dir}/林俊杰.-.[江南](2004)[WAV].wav`, {})
  const cue = makeCue(1, `${dir}/林俊杰.-.[江南](2004)[WAV].cue`, Array.from({ length: 14 }, () => wholeDisc))
  const reader = buildSqlFixture(t, [...splitTracks, wholeDisc], [cue])
  const page = reader.queryAlbums({ query: '', rootId: null, filter: 'all', offset: 0, limit: 50 })

  const splitAlbum = page.items.find(item => item.title === '江南 [内地版]')!
  const masterAlbum = page.items.find(item => item.title === '2004-江南[内地版][WAV]')!
  assert.ok(splitAlbum, '已分轨的 14 首专辑应保留')
  assert.equal(splitAlbum.trackCount, 14)
  assert.equal(splitAlbum.statuses.includes('cue-unsplit'), false)
  assert.equal(splitAlbum.masterKind, undefined)

  assert.ok(masterAlbum, '整轨母带镜像条目应保留且清晰标识')
  assert.equal(masterAlbum.trackCount, 1)
  assert.equal(masterAlbum.statuses.includes('cue-unsplit'), false, '同目录已有 14 首分轨时不得误报未分轨')
  assert.equal(masterAlbum.masterKind, 'whole-disc-split')
  assert.equal(page.counts['cue-unsplit'], 0)
})

test('Item 7 & 8: 真正未分轨整轨母带保持 cue-unsplit + whole-disc-unsplit，编号轨道 CUE 不误判，MASTER/K2HD 标为 studio-master', t => {
  const unsplitWhole = makeTrack(1, 'Beyond/1994-真的爱你[引进版][WAV]/比安.-.[真的爱你](1994)[WAV].wav', {})
  const unsplitCue = makeCue(1, 'Beyond/1994-真的爱你[引进版][WAV]/比安.-.[真的爱你](1994)[WAV].cue', Array.from({ length: 10 }, () => unsplitWhole))

  const synthDir = '合成目录'
  const synth01 = makeTrack(10, `${synthDir}/01.wav`, { title: '甲', artist: '艺人', album: '合成盘', track: '1' })
  const synthOthers = [2, 3, 4, 5].map(n => makeTrack(10 + n, `${synthDir}/0${n}.wav`, { title: `曲${n}`, artist: '艺人', album: '合成盘', track: String(n) }))
  const synthCue = makeCue(2, `${synthDir}/disc.cue`, [synth01, synth01])

  const masterTrack = makeTrack(30, '林俊杰/JJ陆/01 林俊杰 - 小酒窝.wav', { title: '小酒窝', artist: '林俊杰', album: 'JJ陆 [MASTER]', track: '1' })
  const normalMetal = makeTrack(31, 'Metallica/1986-Master Of Puppets/01 Battery.flac', { title: 'Battery', artist: 'Metallica', album: 'Master Of Puppets', track: '1' })

  const reader = buildSqlFixture(t, [unsplitWhole, synth01, ...synthOthers, masterTrack, normalMetal], [unsplitCue, synthCue])
  const page = reader.queryAlbums({ query: '', rootId: null, filter: 'all', offset: 0, limit: 50 })

  const unsplitAlbum = page.items.find(item => item.title === '1994-真的爱你[引进版][WAV]')!
  assert.equal(unsplitAlbum.statuses.includes('cue-unsplit'), true)
  assert.equal(unsplitAlbum.masterKind, 'whole-disc-unsplit')

  const synthAlbum = page.items.find(item => item.title === '合成盘')!
  assert.equal(synthAlbum.statuses.includes('cue-unsplit'), true, 'CUE 指向 01.wav 等曲序文件时不误判为整轨已分轨')

  const jjMaster = page.items.find(item => item.title === 'JJ陆 [MASTER]')!
  assert.equal(jjMaster.masterKind, 'studio-master')

  const metallica = page.items.find(item => item.title === 'Master Of Puppets')!
  assert.equal(metallica.masterKind, undefined, '普通含单词 Master 的专辑名不误标为母带')
  assert.equal(isStudioMasterAlbum('精选 K2HD [日本限量版]', 'K2HD · 日本限量版', null), true)
  assert.equal(isStudioMasterAlbum('15周年经典延续贰 24K金碟限量版', '24K金碟限量版', null), true)

  // grouping.ts 纯快照路径同步验证
  const grouped = groupLocalAlbumSnapshot({
    revision: 'rev-1',
    roots: [rootView],
    tracks: [masterTrack, normalMetal],
    editions: [],
    editionLinks: [],
    rejected: [],
    cues: [],
    nameEnhancements: [],
  })
  assert.equal(grouped.groups.find(g => g.summary.title === 'JJ陆 [MASTER]')!.summary.masterKind, 'studio-master')
  assert.equal(grouped.groups.find(g => g.summary.title === 'Master Of Puppets')!.summary.masterKind, undefined)
})

test('Item 9: UTF-8-as-GBK 乱码与占位曲目拦截精准无误伤', () => {
  // 真实 M2 Max 乱码样本
  assert.equal(isMojibakeText('鍞夊０鍙规皵'), true, '唉声叹气乱码应被拦截')
  assert.equal(isMojibakeText('浜ゆ崲娓╂煍'), true, '交换温柔乱码应被拦截')
  assert.equal(isMojibakeText('鐖辩殑鎸芥瓕 Live'), true, '爱的挽歌 Live 乱码应被拦截')
  assert.equal(isMojibakeText('闂\ue1bd垜'), true, '含私用区字符乱码应被拦截')
  assert.equal(isMojibakeText('未知???'), true)

  // 正常简繁中日英曲名零误杀
  for (const clean of ['痴心换情深', '出嫁的清晨', '捨不得你', '终身美丽', 'My Story, Your Song', '雪の華', '100天', '江南', '愛的代價']) {
    assert.equal(isMojibakeText(clean), false, `正常曲名不应被误判为乱码: ${clean}`)
  }

  const base: dto.MousaRecordingSummary = {
    recordingId: 'rec:test',
    workKey: 'wk:test',
    title: '痴心换情深',
    artists: ['周慧敏'],
    album: '感情的分礼',
    durationMs: 258_000,
    versionMarkers: [],
    language: 'yue',
    sources: [],
  }
  assert.equal(isSuspiciousDaily35Candidate(base), false)
  assert.equal(isSuspiciousDaily35Candidate({ ...base, title: '鍞夊０鍙规皵', artists: ['郑秀文'] }), true)
  assert.equal(isSuspiciousDaily35Candidate({ ...base, title: 'Track 2 - T.T.L TIME TO LOVE', artists: ['未知艺人'], album: '未知专辑' }), true)
  assert.equal(isSuspiciousDaily35Candidate({ ...base, title: 'Track 05', artists: ['周慧敏'] }), true)
})

test('Item 9: 跨副本录音室时长异常检测拦截错轨 CUE（如 258s 的错标《出嫁的清晨》），保留正确副本与 Live 版', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mousa-dur-outlier-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const bundleDir = path.join(dir, 'v1')
  mkdirSync(bundleDir, { recursive: true })
  const sqlitePath = path.join(bundleDir, 'audio_features.v1.sqlite')
  const binPath = path.join(bundleDir, 'embeddings_fp16.bin')
  writeFileSync(binPath, Buffer.alloc(5 * 16 * 2))
  writeFileSync(path.join(bundleDir, 'manifest.json'), JSON.stringify({ indexVersion: 'test-v1', embeddingDim: 16, trackCount: 5, cueTrackCount: 0 }))
  writeFileSync(path.join(dir, 'current.json'), JSON.stringify({ dir: 'v1' }))

  const db = new DatabaseSync(sqlitePath)
  db.exec(`CREATE TABLE acoustic_tracks (
    row_index INTEGER PRIMARY KEY,
    source_entity_id TEXT, recording_id TEXT, work_key TEXT, folded_work_key TEXT, folded_artist_key TEXT,
    local_track_id TEXT, asset_id TEXT, is_cue_segment INTEGER,
    cue_start_frame INTEGER, cue_end_frame INTEGER, cue_timebase_hz INTEGER,
    title TEXT, artists_json TEXT, album TEXT, year INTEGER, duration_ms INTEGER,
    audio_format TEXT, edition_label TEXT, label_hint TEXT, relative_path TEXT,
    primary_genre TEXT, sub_genres_json TEXT, vocal_type TEXT, mood_tags_json TEXT,
    genre_confidence REAL, genre_sources_json TEXT,
    sub_bass_30_60 REAL, bass_60_120 REAL, low_mid_120_250 REAL, sustained_bass_vs_kick REAL,
    dynamic_range_db REAL, loudness_lufs REAL, spectral_centroid_hz REAL, vocal_ratio REAL,
    harmonic_ratio REAL, onset_density REAL, stereo_width REAL
  );
  CREATE INDEX idx_ac_fwk ON acoustic_tracks(folded_work_key);`)

  const fwk = computeFoldedWorkKey('出嫁的清晨', ['周慧敏'])
  const fak = computeFoldedArtistKey(['周慧敏'])
  const insert = db.prepare(`INSERT INTO acoustic_tracks VALUES (
    ?,?,?,?,?,?,?,?,0,NULL,NULL,NULL,?,?,?,?,?,'wav',NULL,NULL,?,'cantopop','[]','female_vocal','[]',0.9,'[]',
    0.1,0.2,0.2,0.4,11,-12,1800,0.6,0.7,0.2,0.5
  )`)
  const rows = [
    [0, 'e1', 'r1', '出嫁的清晨', '感情的分礼', 291_700, '周慧敏/1994-感情的分礼/02 周慧敏 - 出嫁的清晨.wav'],
    [1, 'e2', 'r2', '出嫁的清晨', '精选集', 292_100, '周慧敏/1996-精选/08 周慧敏 - 出嫁的清晨.wav'],
    [2, 'e3', 'r3', '出嫁的清晨', '珍藏版', 292_800, '周慧敏/2001-珍藏/04 周慧敏 - 出嫁的清晨.wav'],
    [3, 'e4', 'r4', '出嫁的清晨', '环球DSD视听之王[香港首版]', 257_930, '周慧敏/2003-环球DSD视听之王[香港首版][WAV]/10 周慧敏 - 出嫁的清晨.wav'],
    [4, 'e5', 'r5', '出嫁的清晨 (Live)', '美的化身演唱会', 340_000, '周慧敏/1994-美的化身演唱会/09 周慧敏 - 出嫁的清晨 (Live).wav'],
  ] as const
  for (const [idx, eid, rid, title, album, dur, rel] of rows) {
    insert.run(idx, eid, rid, fwk, fwk, fak, eid, eid, title, JSON.stringify(['周慧敏']), album, 1994, dur, rel)
  }
  // 生产索引同时含作品键与 CUE 标记。每首歌只能查本作品的副本，不能逐首遍历所有非整轨。
  db.exec('CREATE INDEX idx_ac_cue ON acoustic_tracks(is_cue_segment);')
  const plans = db.prepare('EXPLAIN QUERY PLAN ' + STUDIO_DURATION_SQL).all(fwk)
  db.close()
  assert.ok(plans.some(row => String(row.detail).includes('idx_ac_fwk')), '应仅比较同一作品的录音时长')

  const reader = new FileAudioIndexPort(dir)
  t.after(() => reader.close())

  // 257.93s 错轨副本与 3 份 292s 录音室共识偏差 34s -> 必须拦截
  assert.equal(reader.isStudioDurationOutlier({
    title: '出嫁的清晨',
    artists: ['周慧敏'],
    album: '环球DSD视听之王[香港首版]',
    durationMs: 257_930,
  }), true)

  // 292.1s 正版副本与共识一致 -> 必须放行
  assert.equal(reader.isStudioDurationOutlier({
    title: '出嫁的清晨',
    artists: ['周慧敏'],
    album: '精选集',
    durationMs: 292_100,
  }), false)

  // Live 版允许不同时长 -> 必须放行
  assert.equal(reader.isStudioDurationOutlier({
    title: '出嫁的清晨 (Live)',
    artists: ['周慧敏'],
    album: '美的化身演唱会',
    durationMs: 340_000,
  }), false)
})
