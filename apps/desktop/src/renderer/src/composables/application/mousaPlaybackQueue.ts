import type {
  LocalPlayAccepted,
  LocalPlayRequest,
  LocalPlayTarget,
  LocalSourceUnsupported,
  MousaDaily35Item,
  MousaRecordingSummary,
  TrackSummary,
} from '@music-bridge/contracts'
import { isLocalPlayTarget } from '@music-bridge/contracts'
import type { PlaybackDispatchReceipt } from './usePlaybackSession.js'

export interface MousaPlayContext {
  origin: 'daily35' | 'heartbeat' | 'heart-playlist' | 'library' | 'search'
  issueId?: string
  slotIndex?: number
  canonicalRecordingId?: string
  isBackupReplacement?: boolean
  selectionMode?: 'direct' | 'automatic'
}

export interface MousaQueueFeedback extends MousaPlayContext {
  recordingId: string
  trackId: string
  durationMs?: number
  sourceEntityId?: string
}

export interface MousaPlaybackQueueDeps {
  getLocalLibraryPlaybackTarget: () => Promise<unknown>
  getLocalLibraryTrackDetail: (trackId: string) => Promise<{
    track: { id: string; assetId: string }
    asset: { fileRevision: string }
  }>
  playLocalLibrarySelection: (req: LocalPlayRequest) => Promise<LocalPlayAccepted | LocalSourceUnsupported>
  playNeteaseTrack: (track: TrackSummary) => Promise<PlaybackDispatchReceipt>
  appendNeteaseTrackSilent: (track: TrackSummary) => Promise<PlaybackDispatchReceipt>
  insertNeteaseTrackNextSilent?: (track: TrackSummary) => Promise<PlaybackDispatchReceipt>
  beginPlaybackSession: (input: MousaQueueFeedback) => void
  rememberAppendedEntry?: (input: MousaQueueFeedback) => void
  isStillCurrent?: () => boolean
  showToast: (message: string) => void
  recordActionError: (error: unknown) => void
  nextRequestId?: () => string
}

export interface MousaSinglePlayOutcome {
  status: 'accepted' | 'rejected' | 'unconfirmed'
  accepted: boolean
  mode: 'local' | 'local-cue' | 'netease' | 'none'
  reason?: string
  unsupportedReason?: LocalSourceUnsupported['reason']
}

export interface MousaBatchPlayOutcome {
  startedCount: number
  enqueuedCount: number
  skippedCount: number
  unconfirmedCount: number
  orderedActions: Array<{
    recordingId: string
    action: 'PLAY_NOW' | 'APPEND'
    mode: 'local' | 'local-cue' | 'netease'
  }>
}

export function recordingToNeteaseTrackSummary(recording: MousaRecordingSummary): TrackSummary | null {
  const neteaseSource = recording.sources.find(src => src.sourceKind === 'netease' && src.playable)
  if (!neteaseSource) return null
  return {
    id: neteaseSource.sourceEntityId,
    title: recording.title,
    artists: [...recording.artists],
    album: recording.album ?? '',
    durationMs: recording.durationMs ?? 0,
    ...(recording.artworkUrl ? { artworkUrl: recording.artworkUrl } : {}),
  }
}

export function isNativeAudioLocalTarget(target: unknown): target is LocalPlayTarget {
  return Boolean(
    target
    && isLocalPlayTarget(target)
    && (target.core_id === 'mousa-local-audio' || target.core_id === 'mousa-upnp'),
  )
}

function makeRequestId(custom?: () => string): string {
  if (custom) return custom()
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `mousa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * Audit #R14: Inspect explicit `LocalPlayAccepted | LocalSourceUnsupported` receipts BEFORE calling
 * `beginPlaybackSession`, and fall back to NetEase (or surface an explicit toast) when local playback
 * explicitly returns `unsupported`. Never records false sessions or silently drops rejected local plays.
 */
export async function dispatchMousaRecordingAction(
  recording: MousaRecordingSummary,
  action: 'PLAY_NOW' | 'APPEND_MB_QUEUE' | 'PLAY_NEXT_MB_QUEUE',
  context: MousaPlayContext,
  deps: MousaPlaybackQueueDeps,
  cachedTarget?: { resolved: true; value: unknown },
): Promise<MousaSinglePlayOutcome> {
  const target = cachedTarget?.resolved
    ? cachedTarget.value
    : await deps.getLocalLibraryPlaybackTarget().catch(() => null)
  const validLocalTarget = target && isLocalPlayTarget(target) ? target : null
  const isNativeAudioTarget = isNativeAudioLocalTarget(validLocalTarget)

  const directLocalSource = recording.sources.find(src => src.sourceKind === 'local' && src.playable && !src.isCueSegment)
  const cueLocalSource = isNativeAudioTarget
    ? recording.sources.find(src => src.sourceKind === 'local' && src.playable && src.isCueSegment && Boolean(src.parentTrackId))
    : undefined
  const preferredLocalSource = directLocalSource ?? cueLocalSource
  const neteaseTrack = recordingToNeteaseTrackSummary(recording)

  const rememberAccepted = (trackId: string, sourceEntityId?: string): void => {
    if (deps.isStillCurrent?.() === false) return
    const entry: MousaQueueFeedback = {
      ...context, recordingId: recording.recordingId, trackId,
      ...(sourceEntityId ? { sourceEntityId } : {}),
      ...(recording.durationMs ? { durationMs: recording.durationMs } : {}),
    }
    if (action === 'PLAY_NOW') deps.beginPlaybackSession(entry)
    else deps.rememberAppendedEntry?.(entry)
  }
  const superseded: MousaSinglePlayOutcome = { status: 'rejected', accepted: false, mode: 'none', reason: 'superseded' }
  if (deps.isStillCurrent?.() === false) return superseded

  let lastUnsupportedReason: LocalSourceUnsupported['reason'] | undefined
  // 本地优先：只要录音存在本地直放无损原件，无论 USB DAC、UPnP 还是 Roon 目标均优先直放本地无损，
  // 仅在本地确无直放原件或目标明确不支持时才回退网易云在线源。
  const shouldUseLocalFirst = Boolean(directLocalSource || (cueLocalSource && isNativeAudioTarget))
  if (shouldUseLocalFirst && preferredLocalSource) {
    if (!validLocalTarget) {
      if (!neteaseTrack) {
        if (action === 'PLAY_NOW') {
          deps.showToast('请先在顶部或设置中选择可用的播放区域（USB DAC / UPnP / Roon），再播放本地无损录音。')
        }
        return { status: 'rejected', accepted: false, mode: 'none', reason: 'no_target' }
      }
    } else {
      try {
        const trackIdForDetail = preferredLocalSource.isCueSegment && preferredLocalSource.parentTrackId
          ? preferredLocalSource.parentTrackId
          : preferredLocalSource.sourceEntityId
        const detail = await deps.getLocalLibraryTrackDetail(trackIdForDetail)
        if (deps.isStillCurrent?.() === false) return superseded
        const req: LocalPlayRequest = {
          schema_version: '1.2',
          request_id: makeRequestId(deps.nextRequestId),
          route: 'roon_audio_input',
          source_kind: 'local_file',
          local_track_id: detail.track.id,
          asset_id: detail.track.assetId,
          expected_asset_revision: detail.asset.fileRevision,
          target: { ...validLocalTarget },
          action,
          ...(preferredLocalSource.isCueSegment && preferredLocalSource.parentTrackId
            ? {
                cue_segment: {
                  segment_id: preferredLocalSource.sourceEntityId,
                  start_frame: String(preferredLocalSource.cueStartFrame ?? 0),
                  ...(preferredLocalSource.cueEndFrame !== undefined && preferredLocalSource.cueEndFrame > (preferredLocalSource.cueStartFrame ?? 0)
                    ? { end_frame_exclusive: String(preferredLocalSource.cueEndFrame) }
                    : {}),
                  timebase_hz: preferredLocalSource.cueTimebaseHz ?? 75,
                  title: recording.title,
                  ...(recording.artists[0] ? { artist: recording.artists[0] } : {}),
                  ...(recording.album ? { album: recording.album } : {}),
                },
              }
            : {}),
        }
        const receipt = await deps.playLocalLibrarySelection(req)
        if (receipt && receipt.status === 'accepted') {
          rememberAccepted(req.local_track_id, req.cue_segment?.segment_id)
          return {
            status: 'accepted',
            accepted: true,
            mode: preferredLocalSource.isCueSegment ? 'local-cue' : 'local',
          }
        }
        // Audit #R14: Explicit `unsupported` receipt — NOT accepted! Do NOT begin session; fall through to fallback/toast!
        if (receipt && receipt.status === 'unsupported') {
          lastUnsupportedReason = receipt.reason
        } else {
          // Unknown/missing receipt — do not silently double-dispatch
          if (action === 'PLAY_NOW') {
            deps.showToast('本地点播结果尚未确认，请在播放队列核对状态后再试。')
          }
          return { status: 'unconfirmed', accepted: false, mode: 'none', reason: 'submission_unknown' }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : ''
        // Only fall back on definite pre-dispatch errors, NOT on unconfirmed submission errors!
        const isSubmissionUnknown = message.includes('结果仍未确认') || message.includes('SUBMISSION_UNKNOWN')
        if (isSubmissionUnknown || !neteaseTrack) {
          if (action === 'PLAY_NOW') {
            deps.recordActionError(error)
          }
          return {
            status: isSubmissionUnknown ? 'unconfirmed' : 'rejected',
            accepted: false,
            mode: 'none',
            reason: isSubmissionUnknown ? 'submission_unknown' : 'error',
          }
        }
      }
    }
  }

  if (neteaseTrack) {
    if (deps.isStillCurrent?.() === false) return superseded
    // Audit D09: Inspect explicit tri-state receipt BEFORE registering session or marking success!
    const receipt = action === 'PLAY_NOW'
      ? await deps.playNeteaseTrack(neteaseTrack)
      : action === 'PLAY_NEXT_MB_QUEUE' && deps.insertNeteaseTrackNextSilent
        ? await deps.insertNeteaseTrackNextSilent(neteaseTrack)
        : await deps.appendNeteaseTrackSilent(neteaseTrack)
    if (receipt?.status === 'accepted') {
      rememberAccepted(neteaseTrack.id)
      return { status: 'accepted', accepted: true, mode: 'netease' }
    }
    if (receipt?.status === 'unconfirmed') {
      return {
        status: 'unconfirmed',
        accepted: false,
        mode: 'none',
        reason: receipt.reason ?? 'submission_unknown',
      }
    }
    return {
      status: 'rejected',
      accepted: false,
      mode: 'none',
      reason: receipt?.reason ?? 'error',
    }
  }

  if (action === 'PLAY_NOW') {
    if (lastUnsupportedReason === 'LOCAL_SEGMENT_UNSUPPORTED' || recording.sources.some(src => src.sourceKind === 'local' && src.isCueSegment)) {
      deps.showToast('该曲为整轨 CUE 分轨，请在底栏切换至「本机 USB DAC」或「UPnP 网播」即可零拆轨直放。')
    } else if (lastUnsupportedReason) {
      deps.showToast(`当前播放目标暂不支持此本地曲目（${lastUnsupportedReason}），请检查输出设备。`)
    } else {
      deps.showToast('该录音当前无可直播来源（仅存元数据）。')
    }
  }
  return {
    status: 'rejected',
    accepted: false,
    mode: 'none',
    reason: lastUnsupportedReason ?? 'no_playable_source',
    ...(lastUnsupportedReason ? { unsupportedReason: lastUnsupportedReason } : {}),
  }
}

/**
 * Audit #R05 / D09: Unified mixed-source "Play All / Shuffle" queue builder.
 * Preserves exact visible (or shuffled) order across local lossless, whole-disc CUE, AND NetEase tracks:
 * plays the first playable item immediately (`PLAY_NOW`) and appends ALL subsequent items in order
 * onto the unified MusicBridge queue (`APPEND_MB_QUEUE` / `appendNeteaseTrackSilent`), never dropping local/CUE tracks,
 * and strictly verifying tri-state receipts before switching to append or counting accepted items!
 */
export async function playAllMousaRecordingsOrchestrated(
  recordings: readonly MousaRecordingSummary[],
  origin: 'daily35' | 'heartbeat' | 'heart-playlist' | 'library' | 'search',
  shuffle: boolean,
  deps: MousaPlaybackQueueDeps,
  options?: {
    issueId?: string
    dailyItems?: readonly MousaDaily35Item[]
    directStart?: boolean
    isStillCurrent?: () => boolean
    rng?: () => number
  },
): Promise<MousaBatchPlayOutcome> {
  const orderedActions: MousaBatchPlayOutcome['orderedActions'] = []
  if (!recordings.length) {
    return { startedCount: 0, enqueuedCount: 0, skippedCount: 0, unconfirmedCount: 0, orderedActions }
  }

  const list = [...recordings]
  if (shuffle) {
    const rand = options?.rng ?? Math.random
    for (let i = list.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1))
      const tmp = list[i]!
      list[i] = list[j]!
      list[j] = tmp
    }
  }

  const target = await deps.getLocalLibraryPlaybackTarget().catch(() => null)
  const cachedTarget = { resolved: true as const, value: target }
  const isCurrent = () => options?.isStillCurrent?.() !== false && deps.isStillCurrent?.() !== false
  const guardedDeps = { ...deps, isStillCurrent: isCurrent }
  const dailyItems = new Map(options?.dailyItems?.map(item => [item.recording.recordingId, item]))

  let started = false
  let startedCount = 0
  let enqueuedCount = 0
  let skippedCount = 0
  let unconfirmedCount = 0

  for (let idx = 0; idx < list.length; idx += 1) {
    if (!isCurrent()) break
    const rec = list[idx]!
    const action: 'PLAY_NOW' | 'APPEND_MB_QUEUE' = started ? 'APPEND_MB_QUEUE' : 'PLAY_NOW'
    const original = dailyItems.get(rec.recordingId)
    const outcome = await dispatchMousaRecordingAction(
      rec,
      action,
      {
        origin,
        ...(options?.issueId ? { issueId: options.issueId } : {}),
        ...(original ? {
          slotIndex: original.slotIndex,
          canonicalRecordingId: original.canonicalRecordingId,
          isBackupReplacement: original.isBackupReplacement,
        } : {}),
        selectionMode: !started && options?.directStart ? 'direct' : 'automatic',
      },
      guardedDeps,
      cachedTarget,
    )
    if (outcome.status === 'accepted' && outcome.mode !== 'none') {
      if (!started) {
        started = true
        startedCount += 1
        orderedActions.push({ recordingId: rec.recordingId, action: 'PLAY_NOW', mode: outcome.mode })
      } else {
        enqueuedCount += 1
        orderedActions.push({ recordingId: rec.recordingId, action: 'APPEND', mode: outcome.mode })
      }
    } else if (outcome.status === 'unconfirmed') {
      unconfirmedCount += 1
      if (!started) {
        // Audit D09: Unconfirmed start must stop batch immediately to avoid duplicate PLAY_NOW!
        break
      }
    } else {
      skippedCount += 1
      if (!started && (options?.directStart || outcome.reason === 'busy' || outcome.reason === 'not_ready')) {
        // Audit D09: Player busy or not ready — stop immediately rather than silently flipping to APPEND or spamming starts!
        break
      }
    }
  }

  return { startedCount, enqueuedCount, skippedCount, unconfirmedCount, orderedActions }
}

// 只串行化正在提交的那一项。新的点击让旧批次在下一次派发前退出，不等待余下的整份歌单。
export function createMousaQueueCoordinator() {
  let generation = 0
  let pending: Promise<void> | undefined

  function cancel() {
    ++generation
  }

  async function replace(run: (isStillCurrent: () => boolean) => Promise<void>): Promise<void> {
    const id = ++generation
    const current = () => id === generation
    const previous = pending
    const next = (async () => {
      if (previous) await previous.catch(() => undefined)
      if (current()) await run(current)
    })()
    pending = next
    try {
      await next
    } finally {
      if (pending === next) pending = undefined
    }
  }

  return { replace, cancel }
}
