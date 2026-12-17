import assert from 'node:assert/strict'
import test from 'node:test'
import { isMousaFeedbackEventInput, type MousaFeedbackEventInput, type PlaybackSnapshot } from '@music-bridge/contracts'
import { createMousaListeningLedger } from '../src/renderer/src/composables/application/mousaListeningLedger.js'
import type { MousaQueueFeedback } from '../src/renderer/src/composables/application/mousaPlaybackQueue.js'

const ids = ['7b35b6cf-bb61-43ff-aef5-eaf1b5af2c82', 'b271810a-9312-403e-93ec-f1814ed18c38']
function state(index: number, positionMs = 0, queueId = 'queue-A', files = ids): PlaybackSnapshot {
  const trackId = files[index]!
  return {
    state: 'playing', positionMs, source: 'local_file',
    canNext: true, canPrevious: true, canStop: true, canPause: true, canResume: false,
    currentTrack: { id: trackId, title: '同名', artists: ['艺人'], album: '同名专辑', durationMs: 90_000 },
    queue: {
      index, queueId, hasNext: true, hasPrevious: false,
      items: files.map((id, i) => ({
        trackId: id, entryId: 'entry-' + i, qualityPreference: 'auto',
        local: { local_track_id: id, asset_id: 'file-' + id, asset_revision: '3', selection_revision: '1', location_revision: '1', root_revision: '1' },
      })),
    },
  }
}

function fixture() {
  let time = 1000
  let exclude = false
  const events: MousaFeedbackEventInput[] = []
  const meter = createMousaListeningLedger({
    now: () => time,
    excluded: () => exclude,
    submit: batch => {
      assert.ok(batch.every(isMousaFeedbackEventInput))
      events.push(...batch)
    },
  })
  function listen(index: number, seconds: number, queue = 'queue-A', files = ids) {
    for (let sec = 1; sec <= seconds; sec++) {
      time += 1000
      meter.observe(state(index, sec * 1000, queue, files))
    }
  }
  return { events, meter, listen, exclude: () => { exclude = true } }
}
const first: MousaQueueFeedback = {
  origin: 'daily35', trackId: ids[0]!, recordingId: 'rec1', issueId: 'daily35-1',
  selectionMode: 'direct', slotIndex: 22,
}
const second: MousaQueueFeedback = {
  origin: 'daily35', trackId: ids[1]!, recordingId: 'rec2', issueId: 'daily35-1',
  selectionMode: 'automatic', slotIndex: 7, canonicalRecordingId: 'backup-7', isBackupReplacement: true,
}
test('追加受理不启动试听，进度只计入当前队列当前录音，连播与重听不叠加', () => {
  const { meter, events, listen } = fixture()
  meter.accept(state(0), first, 'play')
  meter.accept(state(0), second, 'append')
  assert.deepEqual(events.map(x => x.eventType), ['play_start'])
  listen(0, 8)
  meter.observe(state(1))
  listen(1, 35)
  assert.deepEqual(events.map(x => [x.eventType, x.slotIndex, x.selectionMode]), [
    ['play_start', 22, 'direct'], ['play_start', 7, 'automatic'], ['effective_listen', 7, 'automatic'],
  ])
  assert.equal(events.at(-1)!.canonicalRecordingId, 'backup-7')
  assert.equal(events.at(-1)!.isBackupReplacement, true)
  meter.accept(state(1, 0, 'queue-B'), { ...second, selectionMode: 'direct' }, 'play')
  assert.equal(events.at(-1)?.eventType, 'play_start')
  listen(1, 35, 'queue-B')
  assert.deepEqual(events.slice(3).map(x => x.eventType), ['play_start', 'replay'])
})

test('快切只认明确手势，不学习换账号、系统中断和试音', () => {
  const { meter, events, listen, exclude } = fixture()
  meter.accept(state(0), first, 'play')
  meter.accept(state(0), second, 'append')
  listen(0, 4)
  meter.markNavigation()
  meter.observe(state(1))
  assert.equal(events.find(x => x.eventType === 'manual_skip')?.listenedMs, 4000)
  assert.equal(events.find(x => x.eventType === 'manual_skip')?.slotIndex, 22)
  exclude()
  listen(1, 33)
  assert.equal(events.at(-1)?.excludeFromLearning, true)
  meter.observe({ ...state(1), state: 'error', lastIssue: { code: 'ROON_TIMEOUT', message: '中断', retryable: true, diagnosticId: 'sample' } })
  assert.equal(events.at(-1)?.eventType, 'system_interrupt')
  assert.equal(events.at(-1)?.excludeFromLearning, true)
  meter.reset()
  const count = events.length
  listen(0, 35)
  assert.equal(events.length, count)
})

test('普通专辑和搜索按已确认曲目识别，冷恢复、外部队列、未知分轨均不学习', () => {
  const { meter, events, listen } = fixture()
  listen(0, 33)
  assert.equal(events.length, 0)
  meter.acceptLibrary(state(0), { local_track_id: ids[0]!, action: 'PLAY_NOW', context: { kind: 'search', query: '合成', revision: '1' } })
  listen(0, 35, 'external')
  assert.equal(events.length, 1)
  listen(0, 35)
  assert.equal(events.at(-1)?.recordingId, 'local-track:' + ids[0])
  assert.equal(events.at(-1)?.playbackOrigin, 'search')
  assert.equal(events.at(-1)?.selectionMode, 'direct')
  meter.observe(state(1))
  listen(1, 35)
  assert.equal(events.at(-1)?.recordingId, 'local-track:' + ids[1])
  assert.equal(events.at(-1)?.selectionMode, 'automatic')
  meter.reset()
  const count = events.length
  meter.acceptLibrary(state(0), { local_track_id: ids[0]!, action: 'PLAY_NOW', cue_segment: { segment_id: 'cue:1', start_frame: '75', timebase_hz: 75 } })
  listen(0, 35)
  assert.equal(events.length, count)
})

test('整轨共用文件时两首 CUE 按队列项和分轨标识区分，错配进度不入账', () => {
  const { meter, events, listen } = fixture()
  const files = [ids[0]!, ids[0]!]
  meter.accept(state(0, 0, 'cue', files), { ...first, sourceEntityId: 'cue:1' }, 'play')
  meter.accept(state(0, 0, 'cue', files), { ...second, trackId: ids[0]!, sourceEntityId: 'cue:2' }, 'append')
  listen(0, 4, 'cue', files)
  meter.observe(state(1, 0, 'cue', files))
  assert.equal(meter.current(state(1, 0, 'cue', files))?.sourceEntityId, 'cue:2')
  listen(1, 35, 'cue', files)
  assert.equal(events.at(-1)?.recordingId, 'rec2')
  assert.equal(events.filter(x => x.eventType === 'effective_listen').length, 1)
  const mismatch = state(1, 0, 'cue', files)
  mismatch.currentTrack!.id = ids[1]!
  assert.equal(meter.current(mismatch), undefined)
})
