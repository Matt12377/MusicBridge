import type { LocalPlayRequest, MousaFeedbackEventInput, PlaybackSnapshot } from '@music-bridge/contracts'
import type { MousaQueueFeedback } from './mousaPlaybackQueue.js'

const localTrackId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu

interface ListeningSession {
  queueId: string
  entryId: string
  selection: MousaQueueFeedback
  lastPosition: number
  lastSampleAt: number
  listened: number
  effectiveLogged: boolean
  replay: boolean
  excluded: boolean
}

// 只附着在 Core 已受理的队列项上，不管理播放、不推断标题，也不学习重启恢复的旧队列。
export function createMousaListeningLedger(options: {
  submit: (events: readonly MousaFeedbackEventInput[]) => void
  excluded: () => boolean
  now?: () => number
}) {
  const now = options.now ?? Date.now
  const bindings = new Map<string, MousaQueueFeedback>()
  let queueId: string | undefined
  let active: ListeningSession | undefined
  let navigation: { at: number; target?: string } | undefined
  let firstEntry: string | undefined

  function reset() {
    bindings.clear()
    active = undefined
    navigation = undefined
    queueId = undefined
    firstEntry = undefined
  }

  function markNavigation(target?: string) {
    navigation = { at: now(), target }
  }

  function current(snapshot: PlaybackSnapshot | null): MousaQueueFeedback | undefined {
    if (!queueId || !snapshot || snapshot.queue.queueId !== queueId) return
    const item = snapshot.queue.items[snapshot.queue.index]
    if (!item?.entryId || snapshot.currentTrack?.id !== item.trackId) return
    const selected = bindings.get(item.entryId)
    if (!selected || selected.trackId !== item.trackId) return
    if (item.local) {
      if (snapshot.source !== 'local_file' || item.local.local_track_id !== item.trackId) return
      // 无缝衔接时没有独立的 local 叶。存在时还需同时核对资产版本和所有权。
      if (snapshot.local && (snapshot.local.local_track_id !== item.local.local_track_id
        || snapshot.local.asset_id !== item.local.asset_id || snapshot.local.asset_revision !== item.local.asset_revision
        || snapshot.local.ownership !== 'MB_OWNED')) return
    } else if (snapshot.source === 'local_file') return
    return selected
  }

  function send(session: ListeningSession, eventType: MousaFeedbackEventInput['eventType'], interrupt?: MousaFeedbackEventInput['interruptReason']) {
    const item = session.selection
    options.submit([{
      recordingId: item.recordingId,
      playbackOrigin: item.origin,
      eventType,
      ...(item.selectionMode ? { selectionMode: item.selectionMode } : {}),
      ...(item.canonicalRecordingId ? { canonicalRecordingId: item.canonicalRecordingId } : {}),
      ...(item.isBackupReplacement ? { isBackupReplacement: true } : {}),
      ...(item.issueId ? { issueId: item.issueId } : {}),
      ...(item.slotIndex !== undefined ? { slotIndex: item.slotIndex } : {}),
      ...(item.durationMs ? { trackDurationMs: Math.round(item.durationMs) } : {}),
      ...(eventType !== 'play_start' ? { listenedMs: session.listened } : {}),
      ...(interrupt ? { interruptReason: interrupt } : {}),
      excludeFromLearning: session.excluded || !!interrupt,
    }])
  }

  function observe(snapshot: PlaybackSnapshot | null) {
    if (!snapshot || !queueId || snapshot.queue.queueId !== queueId) return
    const entryId = snapshot.queue.items[snapshot.queue.index]?.entryId
    if (!entryId) return
    if (snapshot.state === 'error' || snapshot.local?.phase === 'OWNERSHIP_LOST') {
      if (active?.queueId === queueId && active.entryId === entryId) {
        send(active, 'system_interrupt', snapshot.lastIssue?.code === 'ROON_TIMEOUT' ? 'roon_timeout' : 'other')
        active = undefined
      }
      navigation = undefined
      return
    }
    if (snapshot.state !== 'playing') return
    const selected = current(snapshot)
    if (!selected) return
    const t = now()
    const position = snapshot.positionMs
    if (active?.queueId !== queueId || active.entryId !== entryId || firstEntry === entryId) {
      const manual = navigation && t - navigation.at < 10_000 && (!navigation.target || navigation.target === entryId)
      const direct = (firstEntry === entryId && selected.selectionMode === 'direct')
        || (manual && navigation?.target === entryId)
      const replay = Boolean(direct && active?.effectiveLogged && !active.excluded && active.selection.recordingId === selected.recordingId)
      if (active && (manual || direct) && active.selection.recordingId !== selected.recordingId
        && !active.effectiveLogged && !active.excluded && active.listened > 0 && active.listened < 15_000
        && t - active.lastSampleAt < 10_000) {
        send(active, 'manual_skip')
      }
      active = {
        queueId, entryId, selection: { ...selected, selectionMode: direct ? 'direct' : 'automatic' },
        lastPosition: position, lastSampleAt: t, listened: 0,
        effectiveLogged: false, replay, excluded: options.excluded(),
      }
      firstEntry = undefined
      navigation = undefined
      send(active, 'play_start')
      return
    }
    active.excluded ||= options.excluded()
    if (active.effectiveLogged) return
    const delta = position - active.lastPosition
    // 进度仅按实际正向时间累计，暂停、缓冲、进度拖动和无关播放都不能代替有效收听。
    if (delta > 0 && delta <= Math.min(6000, t - active.lastSampleAt + 800)) active.listened += Math.round(delta)
    active.lastPosition = position
    active.lastSampleAt = t
    const duration = active.selection.durationMs ?? snapshot.currentTrack?.durationMs ?? 0
    if (active.listened >= 30_000 || (duration > 0 && active.listened >= duration * 0.4)) {
      active.effectiveLogged = true
      send(active, active.replay ? 'replay' : 'effective_listen')
    }
  }

  function accept(snapshot: PlaybackSnapshot | null, selected: MousaQueueFeedback, action: 'play' | 'append') {
    const queue = snapshot?.queue
    if (!queue?.queueId) return
    const item = action === 'play' ? queue.items[queue.index] : queue.items.at(-1)
    if (!item?.entryId || item.trackId !== selected.trackId) return
    if (action === 'play') {
      bindings.clear()
      queueId = queue.queueId
      firstEntry = item.entryId
      navigation = undefined
    } else if (queue.queueId !== queueId || bindings.has(item.entryId)) return
    bindings.set(item.entryId, selected)
    observe(snapshot)
  }

  function acceptLibrary(snapshot: PlaybackSnapshot | null, request: Pick<LocalPlayRequest, 'local_track_id' | 'action' | 'context' | 'cue_segment'>) {
    const queue = snapshot?.queue
    if (!queue?.queueId || request.action !== 'PLAY_NOW' || request.cue_segment) return
    const first = queue.items[queue.index]
    if (!first?.entryId || !first.local || first.trackId !== request.local_track_id || !localTrackId.test(first.trackId)) return
    queueId = queue.queueId
    firstEntry = first.entryId
    bindings.clear()
    navigation = undefined
    // 服务端按本地实体核对真实录音。无法映射的 UUID 或整轨分段不以标题、专辑猜测。
    for (const item of queue.items) {
      if (!item.entryId || item.local?.local_track_id !== item.trackId || !localTrackId.test(item.trackId)) continue
      bindings.set(item.entryId, {
        origin: request.context?.kind === 'search' ? 'search' : 'library',
        trackId: item.trackId, recordingId: 'local-track:' + item.trackId,
        selectionMode: item.entryId === firstEntry ? 'direct' : 'automatic',
        durationMs: item.track?.durationMs,
      })
    }
    observe(snapshot)
  }
  return { observe, reset, accept, acceptLibrary, markNavigation, current }
}
