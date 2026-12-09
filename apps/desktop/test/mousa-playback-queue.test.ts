import assert from 'node:assert/strict'
import test from 'node:test'
import type { LocalPlayRequest, MousaRecordingSourceRef, MousaRecordingSummary, TrackSummary } from '@music-bridge/contracts'
import {
  dispatchMousaRecordingAction,
  playAllMousaRecordingsOrchestrated,
  type MousaPlaybackQueueDeps,
} from '../src/renderer/src/composables/application/mousaPlaybackQueue.js'

const NATIVE_TARGET = {
  core_id: 'mousa-local-audio',
  zone_id: 'dac-zone-1',
}

function makeRecording(input: {
  id: string
  title: string
  localId?: string
  cueParentId?: string
  neteaseId?: string
}): MousaRecordingSummary {
  const sources: MousaRecordingSourceRef[] = []
  if (input.localId) {
    sources.push({
      sourceKind: 'local',
      sourceEntityId: input.localId,
      playable: true,
      isCueSegment: false,
      trackId: input.localId,
    })
  }
  if (input.cueParentId) {
    sources.push({
      sourceKind: 'local',
      sourceEntityId: `cue:${input.id}:1`,
      playable: true,
      isCueSegment: true,
      parentTrackId: input.cueParentId,
      cueStartFrame: 1500,
      cueEndFrame: 9000,
      cueTimebaseHz: 75,
      trackId: input.cueParentId,
    })
  }
  if (input.neteaseId) {
    sources.push({
      sourceKind: 'netease',
      sourceEntityId: input.neteaseId,
      playable: true,
      trackId: input.neteaseId,
    })
  }
  return {
    recordingId: input.id,
    workKey: `wk:${input.id}`,
    title: input.title,
    artists: ['测试艺人'],
    versionMarkers: [],
    language: 'zh',
    durationMs: 210_000,
    sources,
  }
}

test('Audit #R14: local play returning unsupported does NOT record false session and falls back cleanly to NetEase or toast', async () => {
  const sessions: string[] = []
  const playedNetease: string[] = []
  const toasts: string[] = []

  const deps: MousaPlaybackQueueDeps = {
    getLocalLibraryPlaybackTarget: async () => NATIVE_TARGET,
    getLocalLibraryTrackDetail: async (trackId) => ({
      track: { id: trackId, assetId: `asset-${trackId}` },
      asset: { fileRevision: '1' },
    }),
    playLocalLibrarySelection: async () => ({
      status: 'unsupported',
      reason: 'TARGET_AUTHORITY_UNAVAILABLE',
    }),
    playNeteaseTrack: async (track: TrackSummary) => {
      playedNetease.push(track.id)
    },
    appendNeteaseTrackSilent: async () => undefined,
    beginPlaybackSession: (input) => {
      sessions.push(input.recordingId)
    },
    showToast: (msg) => toasts.push(msg),
    recordActionError: () => undefined,
  }

  // 1. Dual-source recording: local returns unsupported -> falls back to NetEase and records session ONLY once after NetEase succeeds
  const dual = makeRecording({ id: 'rec:dual', title: '双源曲', localId: 'loc-1', neteaseId: 'ne-1' })
  const resDual = await dispatchMousaRecordingAction(dual, 'PLAY_NOW', { origin: 'daily35', slotIndex: 0 }, deps)
  assert.equal(resDual.accepted, true)
  assert.equal(resDual.mode, 'netease')
  assert.deepEqual(playedNetease, ['ne-1'], '本地返回 unsupported 后应自动回退网易云可播源')
  assert.deepEqual(sessions, ['rec:dual'], '仅在回退成功受理后登记一次播放会话')

  // 2. Local-only recording: local returns unsupported -> 0 sessions recorded, explicit toast shown!
  sessions.length = 0
  toasts.length = 0
  const localOnly = makeRecording({ id: 'rec:loc-only', title: '纯本地曲', localId: 'loc-2' })
  const resLocal = await dispatchMousaRecordingAction(localOnly, 'PLAY_NOW', { origin: 'daily35', slotIndex: 1 }, deps)
  assert.equal(resLocal.accepted, false)
  assert.equal(resLocal.unsupportedReason, 'TARGET_AUTHORITY_UNAVAILABLE')
  assert.equal(sessions.length, 0, '本地明确 unsupported 且无备用源时绝不能误登记播放会话')
  assert.equal(toasts.length, 1, '必须向用户展示明确失败提示')
})

test('Audit #R05: Play All preserves exact visible order across Local CUE, NetEase, and Local direct tracks without dropping local items', async () => {
  const dispatched: string[] = []
  const sessions: string[] = []

  const deps: MousaPlaybackQueueDeps = {
    getLocalLibraryPlaybackTarget: async () => NATIVE_TARGET,
    getLocalLibraryTrackDetail: async (trackId) => ({
      track: { id: trackId, assetId: `asset-${trackId}` },
      asset: { fileRevision: '1' },
    }),
    playLocalLibrarySelection: async (req: LocalPlayRequest) => {
      const kind = req.cue_segment ? `cue:${req.cue_segment.segment_id}` : `local:${req.local_track_id}`
      dispatched.push(`${req.action}:${kind}`)
      return { status: 'accepted', request_id: req.request_id, action: req.action }
    },
    playNeteaseTrack: async (track) => {
      dispatched.push(`PLAY_NOW:netease:${track.id}`)
    },
    appendNeteaseTrackSilent: async (track) => {
      dispatched.push(`APPEND_MB_QUEUE:netease:${track.id}`)
    },
    beginPlaybackSession: (input) => {
      sessions.push(input.recordingId)
    },
    showToast: () => undefined,
    recordActionError: () => undefined,
  }

  // Case A: Mixed queue [Local CUE A, NetEase B, Local Direct C]
  const recA = makeRecording({ id: 'rec:A', title: 'A-CUE', cueParentId: 'parent-A' })
  const recB = makeRecording({ id: 'rec:B', title: 'B-NetEase', neteaseId: 'ne-B' })
  const recC = makeRecording({ id: 'rec:C', title: 'C-Local', localId: 'loc-C' })

  const outMixed = await playAllMousaRecordingsOrchestrated([recA, recB, recC], 'daily35', false, deps)
  assert.equal(outMixed.startedCount, 1)
  assert.equal(outMixed.enqueuedCount, 2)
  assert.equal(outMixed.skippedCount, 0)
  assert.deepEqual(
    dispatched,
    [
      'PLAY_NOW:cue:cue:rec:A:1',
      'APPEND_MB_QUEUE:netease:ne-B',
      'APPEND_MB_QUEUE:local:loc-C',
    ],
    '混合队列「播放全部」必须按前台可见顺序完整入队 CUE A -> 网易云 B -> 本地 C',
  )
  assert.deepEqual(sessions, ['rec:A'])

  // Case B: Pure-local queue [Local A, Local C] -> plays A AND appends C (never stops at A!)
  dispatched.length = 0
  const locA = makeRecording({ id: 'rec:LA', title: 'LA', localId: 'loc-A' })
  const outLocal = await playAllMousaRecordingsOrchestrated([locA, recC], 'daily35', false, deps)
  assert.equal(outLocal.startedCount, 1)
  assert.equal(outLocal.enqueuedCount, 1)
  assert.deepEqual(dispatched, ['PLAY_NOW:local:loc-A', 'APPEND_MB_QUEUE:local:loc-C'])
})
