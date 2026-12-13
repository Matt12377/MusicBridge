import test from 'node:test'
import assert from 'node:assert/strict'
import { lyricsEvidence, LyricsTasks } from '../../src/governance/lyrics-policy.js'
import { formatTimedLyrics, parseLocalPlaybackLrc } from '../../src/library/local-playback-lyrics.js'

test('三种歌词来源互斥计数，读不到目录时不推断缺词', () => {
  for (const onDisk of [true, false, undefined]) {
    for (const embedded of [true, false]) for (const stored of [true, false]) {
      const source = lyricsEvidence(onDisk, embedded, stored)
      assert.equal(source, onDisk ? 'sidecar' : embedded ? 'embedded' : stored ? 'private' : onDisk === false ? 'missing' : 'unchecked')
    }
  }
})

test('批量和自动补齐互斥，不同发行独立，旧任务的重复结束不能释放新任务', () => {
  const tasks = new LyricsTasks()
  const a = tasks.claim('首版')!
  assert.equal(tasks.claim('首版'), undefined)
  assert.ok(tasks.claim('重制版'))
  a()
  const b = tasks.claim('首版')!
  a()
  assert.equal(tasks.claim('首版'), undefined)
  b()
  assert.ok(tasks.claim('首版'))
})

test('已验证的同步正文保留毫秒，不将普通文字伪造为时间轴', () => {
  const raw = Buffer.from('[ti:示例]\n[00:01.123]甲\n[00:05.000]乙')
  assert.equal(formatTimedLyrics(parseLocalPlaybackLrc(raw)), '[00:01.123] 甲\n[00:05] 乙')
  assert.equal(formatTimedLyrics(parseLocalPlaybackLrc(Buffer.from('没有时间轴'))), undefined)
})

import { parsePrivateLyrics } from '../../src/library/local-timed-lyrics.js'

test('私有歌词和播放使用一致的正文，扩展头不显示，负偏移不改变同名源文件解析', () => {
  const raw = '[hash:h]\n[sign:s]\n[total:10000]\n[qq:1]\n[kana:k]\n[offset:-500]\n[00:00.00]甲\n[00:03.125]乙\t丙\n附注[00:05]不补时间'
  assert.equal(formatTimedLyrics(parsePrivateLyrics(raw)), '[00:00] 甲\n[00:02.625] 乙 丙')
  assert.equal(parseLocalPlaybackLrc(Buffer.from(raw)).status, 'unavailable')
  assert.equal(parsePrivateLyrics('[offset:-200]\n[00:00]甲\n[00:05]乙').lines[1]?.startMs, 4800)
})

test('私有歌词不伪造时间，不接受异常偏移、越界和损坏行', () => {
  for (const t of ['普通歌词', '说明[00:00]甲', '[offset:-3000]\n[00:00]甲', '[offset:30]\n[offset:40]\n[00:00]甲',
    '[00:00]甲\n[00:60]乙', '[00:00]甲\n[00:01]乙\u0000', '[00:00]甲\n' + 'x'.repeat(65536)]) {
    assert.equal(parsePrivateLyrics(t).status, 'unavailable')
  }
})
