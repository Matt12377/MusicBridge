import assert from 'node:assert/strict'
import test from 'node:test'
import type { RecordingRecordDetail } from '@music-bridge/contracts'
import { mobileRecordingSides } from '../src/main/mobile-collection-backend.js'

test('手机详情按实际执行帧计算曲长，面总长含间隔，Logic 采用实际标记', () => {
  const track = { trackId: 'track', metadata: { title: '测试曲', durationMs: 8000 } }
  const plan = {
    master: { content: { tracks: [track] } },
    layout: { timeline: { sampleRate: 48000, sides: [{ name: 'A', tracks: [track], totalFrames: 96000 }] } },
    execution: { audio: [{ audio: { frameCount: 144000 }, recipe: { side: 'A', format: { sampleRate: 48000 },
      segments: [{ kind: 'source', trackId: 'track' }, { kind: 'silence' }] }, segments: [{ startFrame: 0, endFrame: 96000 }, { startFrame: 96000, endFrame: 144000 }] }] },
  }
  const read = (value: unknown) => mobileRecordingSides(value as RecordingRecordDetail['plan'])[0]!
  assert.equal(read(plan).totalSeconds, 3)
  assert.equal(read(plan).tracks[0]?.durationSeconds, 2)
  assert.equal(read({ ...plan, prepared: { renderTimeline: { sides: [{ name: 'A', sampleRate: 96000,
    markers: [{ trackId: 'track', actualStartFrame: 48000, actualEndFrame: 144000 }] }] } } }).tracks[0]?.durationSeconds, 1)
  assert.throws(() => read({ ...plan, execution: { audio: [] } }))
})
