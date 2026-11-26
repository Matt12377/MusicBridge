import assert from 'node:assert/strict';
import test from 'node:test';
import { assertSafeAudioUrl } from '../src/netease/policy.js';
import { assertPublicHttpsUrl } from '../src/stream/upstream-policy.js';
import { decodeCueBytes, parseCueText } from '../src/library/cue-text-reader.js';
import { parseLocalPlaybackLrc } from '../src/library/local-playback-lyrics.js';
import {
  MOBILE_CONTENT_STATE_SCHEMA,
  applyMobilePlaylistManageMutation,
  type MobileContentState,
} from '../src/mobile/content-state.js';
import type { MobileContentStateLimits } from '../src/mobile/content-types.js';
import { MobileServiceError } from '../src/mobile/types.js';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { createCollectionRepository } from '../src/collection/repository.js';
import { readLibraryOperationLine } from '../src/shared/library-operation-log.js';
import { seedMobileSqlWaveLibrary } from './helpers/mobile-sql-owned-wave-library.js';

test('SSRF 校验：拒绝带方括号的 IPv6 回环、链路本地、IPv4 映射地址与 CGNAT', async () => {
  const blocked = [
    'https://[::1]/track.mp3',
    'https://[::]/track.mp3',
    'https://[fe80::1]/track.mp3',
    'https://[fc00::1]/track.mp3',
    'https://[fd12:3456::1]/track.mp3',
    'https://[ff02::1]/track.mp3',
    'https://[::ffff:127.0.0.1]/track.mp3',
    'https://[::ffff:7f00:1]/track.mp3',
    'https://[::ffff:10.0.0.1]/track.mp3',
    'https://[::ffff:0a00:0001]/track.mp3',
    'https://[::ffff:169.254.169.254]/track.mp3',
    'https://[::ffff:a9fe:a9fe]/track.mp3',
    'https://100.64.0.1/track.mp3',
    'https://100.127.255.254/track.mp3',
    'https://224.0.0.1/track.mp3',
  ];
  for (const url of blocked) {
    assert.throws(() => assertSafeAudioUrl(url), `netease policy must reject ${url}`);
    await assert.rejects(() => assertPublicHttpsUrl(url), `upstream policy must reject ${url}`);
  }
  assert.equal(assertSafeAudioUrl('https://m801.music.126.net/ok.flac'), 'https://m801.music.126.net/ok.flac');
});

test('CUE 解析：支持 GB18030 中文编码、CATALOG/ISRC/SONGWRITER 与 FILE FLAC/APE', () => {
  // GBK bytes for "中文专辑" = D6 D0 CE C4 D7 A8 BC AD, "中文曲目" = D6 D0 CE C4 C7 FA C4 BF
  const asciiPrefix = Buffer.from(
    'CATALOG 0123456789012\r\nTITLE "',
    'ascii',
  );
  const gbkAlbum = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xd7, 0xa8, 0xbc, 0xad]);
  const mid = Buffer.from(
    '"\r\nFILE "disc.flac" FLAC\r\n  TRACK 01 AUDIO\r\n    TITLE "',
    'ascii',
  );
  const gbkTrack = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xc7, 0xfa, 0xc4, 0xbf]);
  const suffix = Buffer.from(
    '"\r\n    ISRC CN1234567890\r\n    SONGWRITER "Author"\r\n    INDEX 01 00:00:00\r\n',
    'ascii',
  );
  const raw = Buffer.concat([asciiPrefix, gbkAlbum, mid, gbkTrack, suffix]);
  const text = decodeCueBytes(raw);
  assert.ok(text);
  const parsed = parseCueText(raw, new Map([['disc.flac', ['asset-1']]]));
  assert.equal(parsed.status, 'ok');
  if (parsed.status === 'ok') {
    assert.equal(parsed.albumTitle, '中文专辑');
    assert.equal(parsed.tracks.length, 1);
    assert.equal(parsed.tracks[0]!.title, '中文曲目');
    assert.equal(parsed.tracks[0]!.assetReference, 'asset-1');
  }
});

test('LRC 解析：支持 UTF-16 LE BOM 与 GB18030 中文歌词文件', () => {
  // UTF-16 LE BOM + "[00:01.00]你好\n"
  const utf16Text = '[00:01.00]你好\n[00:05.50]世界\n';
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(utf16Text, 'utf16le')]);
  const parsedUtf16 = parseLocalPlaybackLrc(utf16);
  assert.equal(parsedUtf16.status, 'ready');
  assert.equal(parsedUtf16.lines[0]?.text, '你好');
  assert.equal(parsedUtf16.lines[1]?.text, '世界');

  // GBK: "[00:02.00]中文歌词\n"
  const gbk = Buffer.concat([
    Buffer.from('[00:02.00]', 'ascii'),
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb8, 0xe8, 0xb4, 0xca]),
    Buffer.from('\n', 'ascii'),
  ]);
  const parsedGbk = parseLocalPlaybackLrc(gbk);
  assert.equal(parsedGbk.status, 'ready');
  assert.equal(parsedGbk.lines[0]?.text, '中文歌词');
});

test('移动端歌单管理：expectedAccountDomain 不匹配时在修改前拒绝 409 SOURCE_CHANGED', () => {
  const serverId = `server:${randomUUID()}`;
  const datasetId = randomUUID();
  const base: MobileContentState = {
    schema: MOBILE_CONTENT_STATE_SCHEMA,
    serverId,
    datasetId,
    revision: 1,
    domains: [],
    receipts: [],
  };
  const limits: MobileContentStateLimits = {
    stateBytes: 1024 * 1024,
    receipts: 64,
    albums: 64,
    favoriteTracks: 64,
    playlists: 64,
    playlistTracks: 64,
  };
  const scope = {
    serverId,
    datasetId,
    deviceId: 'dev:test-device',
    deviceEpoch: 1,
    accessGeneration: 1,
    ownerEpoch: `owner:${randomUUID()}`,
    accountDomain: `local:${datasetId}`,
    providerEpoch: null,
  } as const;
  assert.throws(
    () => applyMobilePlaylistManageMutation(
      base,
      scope,
      {
        kind: 'delete',
        playlistId: `pl:${randomUUID()}`,
        expectedCollectionRevision: 'rev:1',
        expectedAccountDomain: 'netease:other-domain',
      },
      limits,
    ),
    (err: unknown) => err instanceof MobileServiceError && err.status === 409 && err.code === 'SOURCE_CHANGED',
  );
});

test('SQL 快速路径：仅传 trackId 的增量查询命中 DIRECTORY_FAST，不退化为 FULL_FALLBACK', async () => {
  const dir = mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'mb-trackid-fast-'));
  const repo = createCollectionRepository({ filePath: path.join(dir, 'catalog.sqlite') });
  try {
    const seeded = await seedMobileSqlWaveLibrary(repo, randomUUID(), path.join(dir, 'media'));
    const root = repo.localCatalog.root(seeded.rootId);
    const scope = { revision: 'rev-fast-1', roots: [{ root, label: 'fast-test', availability: 'ONLINE' as const }] };
    const warm = repo.localCatalog.privateAlbumBrowserMobile(
      { kind: 'groups', offset: 0, limit: 1, query: '', rootId: null, albumKey: null, trackId: null, editionId: null, groupHash: null },
      scope,
    );
    assert.ok(warm.total >= 1);

    const captured: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: unknown) => {
      captured.push(String(chunk));
      return true;
    }) as typeof process.stdout.write;
    try {
      const targetTrackId = seeded.trackIds[0]!;
      const hit = repo.localCatalog.privateAlbumBrowserMobile(
        { kind: 'members', offset: 0, limit: 100, query: '', rootId: null, albumKey: null, trackId: targetTrackId, editionId: null, groupHash: null },
        scope,
      );
      assert.equal(hit.total, 1);
      assert.equal(hit.items.length, 1);
      assert.equal(hit.items[0]!.member?.fact.summary.track.id, targetTrackId);

      const missing = repo.localCatalog.privateAlbumBrowserMobile(
        { kind: 'members', offset: 0, limit: 100, query: '', rootId: null, albumKey: null, trackId: randomUUID(), editionId: null, groupHash: null },
        scope,
      );
      assert.equal(missing.total, 0);
      assert.equal(missing.items.length, 0);
    } finally {
      process.stdout.write = origWrite;
    }

    const memberOps = captured
      .join('')
      .split('\n')
      .map(line => readLibraryOperationLine(line))
      .filter(row => row?.action === 'albums.mobile-members');
    assert.equal(memberOps.length, 2);
    assert.equal(memberOps[0]?.code, 'DIRECTORY_FAST', '存在的 trackId 必须命中 DIRECTORY_FAST');
    assert.equal(memberOps[1]?.code, 'DIRECTORY_FAST', '不存在的 trackId 也应快速返回 DIRECTORY_FAST');
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
