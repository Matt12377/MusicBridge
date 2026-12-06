import { computed, ref } from 'vue'
import type {
  MousaDaily35Issue,
  MousaFeedbackEventInput,
  MousaHeartPlaylistPage,
  MousaHeartSourceKind,
  MousaHeartToggleRequest,
  MousaPlaybackOrigin,
  MousaRecordingSummary,
  MousaTasteProfileSummary,
} from '@music-bridge/contracts'
import type { MousaDaily35PublicApi } from '../../../../preload/api.js'

const AUDITION_STORAGE_KEY = 'mousa.daily35.auditionExcludeMode'

function readAuditionMode(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage?.getItem(AUDITION_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function emptyHeartsPage(): MousaHeartPlaylistPage {
  return {
    accountDomain: 'local-default',
    total: 0,
    offset: 0,
    limit: 50,
    hasMore: false,
    sourceCounts: { netease: 0, local: 0, mobile: 0, roon: 0 },
    items: [],
  }
}

export function useMousaDaily35(getApi: () => MousaDaily35PublicApi | undefined) {
  const heartsPage = ref<MousaHeartPlaylistPage>(emptyHeartsPage())
  const heartsLoading = ref(false)
  const heartsSyncing = ref(false)
  const heartsError = ref<string | null>(null)
  const heartsSourceFilter = ref<MousaHeartSourceKind | 'all'>('all')
  const heartsQuery = ref('')

  const daily35Issue = ref<MousaDaily35Issue | null>(null)
  const daily35Loading = ref(false)
  const daily35Error = ref<string | null>(null)
  const profileSummary = ref<MousaTasteProfileSummary | null>(null)
  const auditionExcludeMode = ref<boolean>(readAuditionMode())

  const impressionSentForIssue = new Set<string>()
  const activeSession = ref<{
    recordingId: string
    issueId?: string
    slotIndex?: number
    origin: MousaPlaybackOrigin
    startedAt: number
    durationMs?: number
    effectiveLogged: boolean
  } | null>(null)

  const hasApi = computed(() => Boolean(getApi()))

  function setAuditionExcludeMode(enabled: boolean): void {
    auditionExcludeMode.value = enabled
    try {
      window.localStorage?.setItem(AUDITION_STORAGE_KEY, enabled ? '1' : '0')
    } catch {
      // ignore storage errors
    }
  }

  async function loadHearts(options: { offset?: number; append?: boolean } = {}): Promise<void> {
    const api = getApi()
    if (!api) return
    heartsLoading.value = true
    heartsError.value = null
    try {
      const offset = options.offset ?? 0
      const page = await api.listHearts({
        offset,
        limit: 60,
        source: heartsSourceFilter.value,
        ...(heartsQuery.value.trim() ? { query: heartsQuery.value.trim() } : {}),
      })
      if (options.append && offset > 0) {
        heartsPage.value = {
          ...page,
          items: [...heartsPage.value.items, ...page.items],
        }
      } else {
        heartsPage.value = page
      }
    } catch (error) {
      heartsError.value = error instanceof Error ? error.message : '读取红心歌单失败'
    } finally {
      heartsLoading.value = false
    }
  }

  async function syncHearts(): Promise<void> {
    const api = getApi()
    if (!api || heartsSyncing.value) return
    heartsSyncing.value = true
    heartsError.value = null
    try {
      await api.syncHearts({ force: true })
      await loadHearts({ offset: 0 })
      if (daily35Issue.value?.status === 'needs_seed') {
        await loadDaily35()
      }
    } catch (error) {
      heartsError.value = error instanceof Error ? error.message : '同步红心失败'
    } finally {
      heartsSyncing.value = false
    }
  }

  async function loadDaily35(): Promise<void> {
    const api = getApi()
    if (!api) return
    daily35Loading.value = true
    daily35Error.value = null
    try {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
      const issue = await api.getIssue({ timeZone, targetClient: 'desktop' })
      daily35Issue.value = issue
      // 首次打开当日歌单时上报可见槽位曝光事件（幂等去重）
      if (issue.status === 'ready' && issue.items.length > 0 && !impressionSentForIssue.has(`${issue.issueId}:${issue.revision}`)) {
        impressionSentForIssue.add(`${issue.issueId}:${issue.revision}`)
        const events: MousaFeedbackEventInput[] = issue.items.slice(0, 15).map(item => ({
          eventType: 'impression',
          recordingId: item.recording.recordingId,
          issueId: issue.issueId,
          slotIndex: item.slotIndex,
          playbackOrigin: 'daily35',
          idempotencyKey: `imp:${issue.issueId}:${issue.revision}:${item.slotIndex}`,
        }))
        void api.submitFeedback({ events, timeZone }).catch(() => undefined)
      }
    } catch (error) {
      daily35Error.value = error instanceof Error ? error.message : '读取每日 35 首失败'
    } finally {
      daily35Loading.value = false
    }
  }

  async function loadProfileSummary(): Promise<void> {
    const api = getApi()
    if (!api) return
    try {
      profileSummary.value = await api.getProfileSummary()
    } catch {
      // optional diagnostic summary
    }
  }

  async function toggleHeart(request: MousaHeartToggleRequest): Promise<void> {
    const api = getApi()
    if (!api) return
    const result = await api.toggleHeart(request)
    if (daily35Issue.value) {
      daily35Issue.value = {
        ...daily35Issue.value,
        items: daily35Issue.value.items.map(item =>
          item.recording.recordingId === result.recordingId
            ? {
                ...item,
                aggregatedLiked: result.aggregatedLiked,
                activeHeartSources: result.activeSources,
              }
            : item,
        ),
      }
    }
    // 首颗红心点亮且今日尚未生成时，立即刷新当日 35 首
    if (result.aggregatedLiked && (!daily35Issue.value || daily35Issue.value.status === 'needs_seed')) {
      void loadDaily35()
    }
    await loadHearts({ offset: 0 })
  }

  async function dislikeRecording(recording: MousaRecordingSummary, slotIndex?: number): Promise<void> {
    const api = getApi()
    if (!api) return
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
    const issueId = daily35Issue.value?.issueId
    const result = await api.submitFeedback({
      events: [
        {
          eventType: 'dislike_recording',
          recordingId: recording.recordingId,
          ...(issueId ? { issueId } : {}),
          ...(slotIndex !== undefined ? { slotIndex } : {}),
          playbackOrigin: 'daily35',
          idempotencyKey: `dislike:${issueId ?? 'none'}:${recording.recordingId}:${Date.now()}`,
        },
      ],
      timeZone,
    })
    if (result.issue) {
      daily35Issue.value = result.issue
    } else {
      await loadDaily35()
    }
  }

  function submitEvents(events: readonly MousaFeedbackEventInput[]): void {
    const api = getApi()
    if (!api || !events.length) return
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
    const enriched = events.map(ev => ({
      ...ev,
      excludeFromLearning:
        ev.excludeFromLearning === true
        || auditionExcludeMode.value
        || ev.playbackOrigin === 'recording-workbench'
        || ev.playbackOrigin === 'test-audition',
    }))
    void api.submitFeedback({ events: enriched, timeZone }).catch(() => undefined)
  }

  function beginPlaybackSession(input: {
    recordingId: string
    issueId?: string
    slotIndex?: number
    origin: MousaPlaybackOrigin
    durationMs?: number
  }): void {
    const prev = activeSession.value
    const now = Date.now()
    if (prev && prev.recordingId !== input.recordingId) {
      const listenedMs = Math.max(0, now - prev.startedAt)
      if (!prev.effectiveLogged && listenedMs < 20_000) {
        submitEvents([
          {
            eventType: 'manual_skip',
            recordingId: prev.recordingId,
            ...(prev.issueId ? { issueId: prev.issueId } : {}),
            ...(prev.slotIndex !== undefined ? { slotIndex: prev.slotIndex } : {}),
            listenedMs,
            ...(prev.durationMs ? { trackDurationMs: prev.durationMs } : {}),
            playbackOrigin: prev.origin,
          },
        ])
      }
    }
    const isReplay = prev?.recordingId === input.recordingId
    activeSession.value = {
      ...input,
      startedAt: now,
      effectiveLogged: false,
    }
    submitEvents([
      {
        eventType: isReplay ? 'replay' : 'play_start',
        recordingId: input.recordingId,
        ...(input.issueId ? { issueId: input.issueId } : {}),
        ...(input.slotIndex !== undefined ? { slotIndex: input.slotIndex } : {}),
        ...(input.durationMs ? { trackDurationMs: input.durationMs } : {}),
        playbackOrigin: input.origin,
      },
    ])
  }

  function observePlaybackProgress(positionMs: number, durationMs?: number): void {
    const session = activeSession.value
    if (!session || session.effectiveLogged) return
    const targetDuration = durationMs ?? session.durationMs ?? 0
    const reachedEffective = positionMs >= 30_000 || (targetDuration > 0 && positionMs >= targetDuration * 0.4)
    if (reachedEffective) {
      session.effectiveLogged = true
      submitEvents([
        {
          eventType: 'effective_listen',
          recordingId: session.recordingId,
          ...(session.issueId ? { issueId: session.issueId } : {}),
          ...(session.slotIndex !== undefined ? { slotIndex: session.slotIndex } : {}),
          listenedMs: Math.round(positionMs),
          ...(targetDuration > 0 ? { trackDurationMs: Math.round(targetDuration) } : {}),
          playbackOrigin: session.origin,
        },
      ])
    }
  }

  function recordSystemInterrupt(reason: 'call' | 'bluetooth' | 'roon_timeout' | 'route_change' | 'other'): void {
    const session = activeSession.value
    if (!session) return
    submitEvents([
      {
        eventType: 'system_interrupt',
        recordingId: session.recordingId,
        ...(session.issueId ? { issueId: session.issueId } : {}),
        ...(session.slotIndex !== undefined ? { slotIndex: session.slotIndex } : {}),
        listenedMs: Math.max(0, Date.now() - session.startedAt),
        playbackOrigin: session.origin,
        excludeFromLearning: true,
        interruptReason: reason,
      },
    ])
    activeSession.value = null
  }

  function resetOnAccountChange(): void {
    heartsPage.value = emptyHeartsPage()
    daily35Issue.value = null
    profileSummary.value = null
    impressionSentForIssue.clear()
    activeSession.value = null
  }

  return {
    hasApi,
    heartsPage,
    heartsLoading,
    heartsSyncing,
    heartsError,
    heartsSourceFilter,
    heartsQuery,
    daily35Issue,
    daily35Loading,
    daily35Error,
    profileSummary,
    auditionExcludeMode,
    setAuditionExcludeMode,
    loadHearts,
    syncHearts,
    loadDaily35,
    loadProfileSummary,
    toggleHeart,
    dislikeRecording,
    beginPlaybackSession,
    observePlaybackProgress,
    recordSystemInterrupt,
    resetOnAccountChange,
  }
}
