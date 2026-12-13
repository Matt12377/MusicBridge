import test from 'node:test';
import assert from 'node:assert/strict';
import { missingArtistLink, classifiedAlbumKey, inferDirectoryRelease, recoverAdvertisedArtist, releaseTrackMetadata, type ReleaseEvidence } from '../../src/collection/local-album-browser/release-classification.js';

const directory = '艺人/演唱会 Live 2020';
const tracks = (): ReleaseEvidence[] => Array.from({ length: 12 }, (_, i) => [
  directory + '/' + String(i + 1).padStart(2, '0') + ' 曲名.flac',
  i % 3 ? '误写的专辑 ' + i : '演唱会 Live 2020', i % 3 ? '其他人 ' + i : '歌手', '歌手', i + 1, 1, '曲名', '[]',
]);
test('专辑名被分散写入时，以目录、曲序及一致专辑艺人交叉核实，扫描缺一首也不补造曲目', () => {
  const rows = tracks();
  rows.splice(4, 1);
  const plan = inferDirectoryRelease(directory, rows);
  assert.equal(plan?.title, '演唱会 Live 2020');
  assert.equal(plan?.owner, '歌手');
  assert.deepEqual(inferDirectoryRelease(directory, rows.reverse()), plan);
  rows[1]![4] = 2;
  assert.equal(inferDirectoryRelease(directory, rows), null);
});
test('同名发行按各自目录保留，混合版次、音频类型、盘号和冲突曲序不自动归并', () => {
  const title = '演唱会 Live 2020';
  assert.notEqual(classifiedAlbumKey('r','日版',title), classifiedAlbumKey('r','美版',title));
  assert.notEqual(classifiedAlbumKey('r','原版',title), classifiedAlbumKey('r','母带重制',title));
  for (const suffix of [' (Deluxe Edition)', ' [2019 Remaster]', ' Mono', ' 豪华版', ' SACD']) {
    const rows = tracks();
    rows[1]![1] = title + suffix;
    assert.equal(inferDirectoryRelease(directory, rows), null, suffix);
  }
  for (const mutation of [
    (r: ReleaseEvidence) => { r[5] = 2; }, (r: ReleaseEvidence) => { r[3] = '另一名艺人'; },
    (r: ReleaseEvidence) => { r[4] = 1; }, (r: ReleaseEvidence) => { r[0] = '02.wav'; },
  ]) {
    const rows = tracks(); mutation(rows[1]!); assert.equal(inferDirectoryRelease(directory, rows), null);
  }
  assert.equal(inferDirectoryRelease('群星/单曲合集', tracks()), null);
  assert.equal(inferDirectoryRelease('群星/Various Artists', tracks()), null);
});
test('只改派生字段，客串、多人标签、人工发行与原标签均保留', () => {
  const title = '演唱会 Live 2020';
  const album = { rootId:'r', id:classifiedAlbumKey('r',directory,title), title, artists:['歌手'], editionId:null };
  const original = { title:'歌名', album:'另一首歌', artist:'误标艺人', albumArtist:'歌手' };
  const value = releaseTrackMetadata(original, directory+'/01.flac', album);
  assert.deepEqual([value.artist,value.album], [original.artist,title]);
  assert.equal(original.artist, '误标艺人');
  assert.equal(original.album, '另一首歌');
  for (const extra of [{artist:'歌手 feat. 嘉宾'}, {artist:'嘉宾', artists:['嘉宾','歌手']}, {artist:'嘉宾',title:'合唱 (Live)'}]) {
    const input = { ...original,...extra };
    assert.equal(releaseTrackMetadata(input, directory+'/02.flac',album).artist, input.artist);
  }
  assert.deepEqual(releaseTrackMetadata(original, directory+'/01.flac',{...album,editionId:'手动指定'}),original);
});
test('广告占用艺人时只接受有文件名佐证的艺人或原专辑艺人', () => {
  assert.equal(recoverAdvertisedArtist('乐队/录音/乐队 - 曲名.mp3','[example.com分享]'),'乐队');
  assert.equal(recoverAdvertisedArtist('乐队 + 歌手/录音/乐队 - 曲名.mp3','[example.com]分享'),'乐队 + 歌手');
  assert.equal(recoverAdvertisedArtist('合辑/03.mp3','[example.com分享]'),'');
  assert.equal(recoverAdvertisedArtist('乐队/03.mp3','AC/DC'),'AC/DC');
});

test('分散标签中存在异名 SACD 时不吞版，独立客席保留，清除占位符不改原标签', () => {
  const rows = tracks();
  rows[1]![1] = '另一张 [SACD]';
  rows[1]![7] = '["SACD"]';
  assert.equal(inferDirectoryRelease(directory, rows), null);
  rows[1]![1] = '另一张';
  assert.equal(inferDirectoryRelease(directory, rows), null);
  const title = '演唱会 Live 2020';
  const album = {rootId:'r', id:classifiedAlbumKey('r',directory,title), title, artists:['原演唱'], editionId:null};
  const original = {title:'曲名', artist:'客席', artists:['客席','???'], album:'曲名'};
  const result = releaseTrackMetadata(original, directory+'/04.flac', album);
  assert.deepEqual(result.artists, ['客席']);
  assert.equal(result.artist, '客席');
  assert.deepEqual(original.artists, ['客席','???']);
});

test('缺少表演署名时需要目录和独立证据，冲突、合辑和无署名的单曲留空', () => {
  assert.equal(missingArtistLink('张学友/遥远的她/张学友.-.[遥远的她].wav', []), '张学友');
  assert.equal(missingArtistLink('黎明/专辑/01 爱不完.wav', ['黎明']), '黎明');
  assert.equal(missingArtistLink('黎明/专辑/01 爱不完.wav', ['嘉宾']), undefined);
  assert.equal(missingArtistLink('黎明/专辑/01 爱不完.wav', []), undefined);
  assert.equal(missingArtistLink('群星/歌单/群星 - 歌曲.wav', []), undefined);
  assert.equal(missingArtistLink('[Hires]AKB48音乐合集/公演音源/Team A/01.wav', []), 'AKB48');
  assert.equal(missingArtistLink('[Hires]AKB48音乐合集/个人单曲/01.wav', []), undefined);
});
