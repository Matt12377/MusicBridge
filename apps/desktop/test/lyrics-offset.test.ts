import assert from 'node:assert/strict'
import test from 'node:test'

import type { LyricsSnapshot } from '@music-bridge/contracts'
import {
  buildLyricsOffsetKey,
  clampLyricsOffsetMs,
  findActiveLyricsLineIndex,
  formatLyricsOffsetLabel,
  isSynchronizedLyricsSnapshot,
  LYRICS_OFFSET_MAX_ENTRIES,
  readTrackLyricsOffsetMs,
  writeTrackLyricsOffsetMs,
} from '../src/renderer/src/lyrics-offset.js'

function createMemoryStorage() {
  const map = new Map<string, string>()
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null
    },
    setItem(key: string, value: string) {
      map.set(key, value)
    },
  }
}

test('per-track lyrics offsets isolate tracks, clamp to bounds, and delete entries on reset', () => {
  const storage = createMemoryStorage()
  const keyA = buildLyricsOffsetKey({ id: 'track-a', title: 'A', artists: ['Singer'] }, 'local-a')
  const keyB = buildLyricsOffsetKey({ id: 'track-b', title: 'B', artists: ['Singer'] })

  assert.equal(keyA, 'local:local-a')
  assert.equal(keyB, 'track:track-b')
  assert.equal(readTrackLyricsOffsetMs(storage, keyA), 0)

  assert.equal(writeTrackLyricsOffsetMs(storage, keyA, 1500), 1500)
  assert.equal(writeTrackLyricsOffsetMs(storage, keyB, -2500), -2500)
  assert.equal(readTrackLyricsOffsetMs(storage, keyA), 1500)
  assert.equal(readTrackLyricsOffsetMs(storage, keyB), -2500)

  assert.equal(writeTrackLyricsOffsetMs(storage, keyA, 99_000), 15_000)
  assert.equal(writeTrackLyricsOffsetMs(storage, keyB, -99_000), -15_000)
  assert.equal(clampLyricsOffsetMs(Number.NaN), 0)

  assert.equal(writeTrackLyricsOffsetMs(storage, keyA, 0), 0)
  assert.equal(readTrackLyricsOffsetMs(storage, keyA), 0)
  assert.equal(readTrackLyricsOffsetMs(storage, keyB), -15_000)
})

test('lyrics offset storage bounds entries to LRU limit', () => {
  const storage = createMemoryStorage()
  for (let i = 0; i < LYRICS_OFFSET_MAX_ENTRIES + 25; i += 1) {
    writeTrackLyricsOffsetMs(storage, `track:${i}`, 500)
  }
  assert.equal(readTrackLyricsOffsetMs(storage, 'track:0'), 0)
  assert.equal(readTrackLyricsOffsetMs(storage, `track:${LYRICS_OFFSET_MAX_ENTRIES + 24}`), 500)
})

test('lyrics synchronization detection and active line lookup respond accurately to offset', () => {
  const synced: LyricsSnapshot = {
    status: 'ready',
    timingSource: 'estimated',
    activeLineIndex: 0,
    lines: [
      { startMs: 1000, text: 'Line 1' },
      { startMs: 5000, text: 'Line 2' },
      { startMs: 10000, text: 'Line 3' },
    ],
  }
  const staticLyrics: LyricsSnapshot = {
    status: 'ready',
    timingSource: 'static',
    activeLineIndex: -1,
    lines: [
      { startMs: 0, text: 'Plain 1' },
      { startMs: 0, text: 'Plain 2' },
    ],
  }

  assert.equal(isSynchronizedLyricsSnapshot(synced), true)
  assert.equal(isSynchronizedLyricsSnapshot(staticLyrics), false)
  assert.equal(findActiveLyricsLineIndex(synced.lines, 4800), 0)
  assert.equal(findActiveLyricsLineIndex(synced.lines, 4800 + 500), 1)
  assert.equal(findActiveLyricsLineIndex(synced.lines, 5200 - 500), 0)
  assert.equal(findActiveLyricsLineIndex(synced.lines, 0), -1)

  assert.equal(formatLyricsOffsetLabel(0), '歌词微调')
  assert.equal(formatLyricsOffsetLabel(500), '+0.5s')
  assert.equal(formatLyricsOffsetLabel(-1500), '-1.5s')
})
