import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isFixturePath } from '../../../../scripts/ci/test-storage-paths.mjs';
import {
  artistDigest, albumCreditKey, decideAlbumCredit, suggestAlbumCredit, readAlbumReviews, type AlbumCreditInput,
} from '../../src/collection/album-artist-credits.js';

function album(credits = [['独唱者'], ['独唱者'], ['独唱者', '客串歌手']]): AlbumCreditInput {
  return {
    albumId: '作品一-发行甲', editionId: null, title: '作品一', year: '2026', versionLabel: '首版',
    trackCount: credits.length, members: credits.map((performers, i) => ({
      id: String(i), fileRevision: '1', title: '歌曲' + i, album: '作品一', artist: performers.join('、'),
      performers, albumArtists: [], taggedAlbumArtist: '',
    })),
  };
}
test('唯一共同演出者有多数独唱与首署名支持，判为专辑艺人，不改变参与者', () => {
  const source = album(), before = structuredClone(source);
  assert.equal(decideAlbumCredit(source, new Map()), null);
  assert.deepEqual(suggestAlbumCredit(source), { method: 'consensus', artists: [artistDigest('独唱者')] });
  assert.deepEqual(source, before);
  assert.equal(artistDigest('ＡBC   组合'), artistDigest('abc 组合'));
  assert.equal(suggestAlbumCredit(album([['完整乐队'], ['完整乐队'], ['完整乐队']])), null);
});
test('拒绝多人合辑、部分参与、单曲、缺轨、重复曲名、弱证据与显式归属冲突', () => {
  const cases = [
    album([['甲'], ['乙'], ['甲', '乙']]), album([['甲']]), album([['甲'], ['甲', '乙']]),
    album([['甲', '乙'], ['甲', '丙'], ['甲']]), album([['甲'], ['甲'], ['乙', '甲']]),
    album([['Various Artists'], ['Various Artists'], ['Various Artists', '甲']]),
    { ...album(), title: '电影原声大碟 OST' }, { ...album(), title: '群星合辑' }, { ...album(), trackCount: 4 },
  ];
  for (const patch of [{ albumArtists: ['他人'] }, { taggedAlbumArtist: 'Various Artists' },
    { artist: '他人' }, { album: '另一张作品' }, { performers: [] }, { id: '1' }]) {
    const source = album(); Object.assign(source.members[0]!, patch); cases.push(source);
  }
  const repeats = album(); for (const t of repeats.members) t.title = '同名'; cases.push(repeats);
  for (const item of cases) assert.equal(suggestAlbumCredit(item), null);
});
test('核准仅对同一发行和同一组曲目有效，不能凭同名、同一首合作曲或缓存顺序套用', () => {
  const item = album([['甲', '乙', '客人'], ['乙', '甲']]);
  const owners = ['甲', '乙'].map(artistDigest).sort();
  const key = albumCreditKey(item), reviews = new Map([[key, owners]]);
  assert.equal(suggestAlbumCredit(item), null);
  assert.deepEqual(decideAlbumCredit(item, reviews), { method: 'review', artists: owners });
  assert.equal(decideAlbumCredit(item, new Map([[key, [artistDigest('客人')]]])), null);
  assert.equal(albumCreditKey({ ...item, members: [...item.members].reverse() }), key);
  for (const patch of [{ albumId: '其他根目录/作品一' }, { editionId: '另一版' }, { versionLabel: '再版' }, { year: '2027' }]) {
    assert.equal(decideAlbumCredit({ ...item, ...patch }, reviews), null);
  }
  for (const patch of [{ id: '另一个文件' }, { fileRevision: '2' }, { title: '改名' }, { performers: ['乙', '甲'] }]) {
    const changed = structuredClone(item); Object.assign(changed.members[0]!, patch);
    assert.equal(decideAlbumCredit(changed, reviews), null);
  }
  item.members[0]!.albumArtists = ['有明确归属'];
  assert.equal(decideAlbumCredit(item, new Map([[albumCreditKey(item), owners]])), null);
});
test('核准文件仅接受有界的摘要映射，拒绝重复、错误版本、符号链接和损坏内容', t => {
  const tmp = path.resolve(process.env.TMPDIR!);
  assert.ok(isFixturePath(tmp, '/Volumes/LifeWeave/Developer/CommandLine/'));
  const dir = mkdtempSync(path.join(tmp, 'album-credit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'album-artist-reviews.v1.json');
  const empty = readAlbumReviews(null);
  assert.equal(readAlbumReviews(dir).revision, empty.revision);
  const entry = { key: albumCreditKey(album()), artists: [artistDigest('独唱者')] };
  const valid = { version: 1, entries: [entry] };
  for (const content of ['{', JSON.stringify({ ...valid, version: 2 }), JSON.stringify({ ...valid, entries: [entry, entry] }),
    JSON.stringify({ ...valid, entries: [{ ...entry, artists: ['客人'] }] }), ' '.repeat(2_100_000)]) {
    writeFileSync(file, content); assert.equal(readAlbumReviews(dir).revision, empty.revision);
  }
  writeFileSync(file, JSON.stringify(valid));
  assert.deepEqual(readAlbumReviews(dir).entries.get(entry.key), entry.artists);
  assert.notEqual(readAlbumReviews(dir).revision, empty.revision);
  rmSync(file); writeFileSync(file + '.real', JSON.stringify(valid)); symlinkSync(file + '.real', file);
  assert.equal(readAlbumReviews(dir).revision, empty.revision);
});

test('孤立署名可和同一版的合唱字段核对，不从一个客串或标点生成新艺人', () => {
  const item = album([['甲'], ['甲'], ['甲'], ['甲/乙']]);
  const review = (name: string) => new Map([[albumCreditKey(item), [artistDigest(name)]]]);
  assert.equal(suggestAlbumCredit(item), null);
  assert.equal(decideAlbumCredit(item, review('甲'))?.method, 'review');
  for (const n of ['甲/乙', '乙', '丙']) assert.equal(decideAlbumCredit(item, review(n)), null);
  item.members[3]!.performers = ['甲乙'];
  assert.equal(decideAlbumCredit(item, review('甲')), null);
});
test('完整连续序号只在逐版核准后补归属，有缺号、混名或未核准时不猜测', () => {
  const item = album([['002.乐手'], ['001.乐手'], ['003.乐手']]);
  const resolve = () => decideAlbumCredit(item, new Map([[albumCreditKey(item), [artistDigest('乐手')]]]));
  assert.equal(decideAlbumCredit(item, new Map()), null);
  assert.equal(resolve()?.method, 'numbered');
  for (const artist of ['002.乐手', '004.乐手', '003.其他人', '乐手']) {
    Object.assign(item.members[2]!, { artist, performers: [artist] });
    assert.equal(resolve(), null);
  }
});
