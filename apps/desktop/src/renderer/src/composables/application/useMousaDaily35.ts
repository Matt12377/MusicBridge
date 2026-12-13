import type { MousaDaily35Item } from '@music-bridge/contracts'
import { computed, ref } from 'vue'
import type {
  MousaDaily35Issue,
  MousaFeedbackEventInput,
  MousaHeartPlaylistEntry,
  MousaHeartPlaylistPage,
  MousaHeartSourceKind,
  MousaHeartToggleRequest,
  MousaLocalChannelId,
  MousaLocalChannelPlaylist,
  MousaLocalChannelPreview,
  MousaPlaybackOrigin,
  MousaRecordingSummary,
  MousaTasteProfileSummary,
} from '@music-bridge/contracts'
import type { MousaDaily35PublicApi } from '../../../../preload/api.js'
import {
  inferHeartSourceKind,
  normalizeHeartEntityId,
  sanitizeHeartArtists,
  sanitizeHeartArtworkUrl,
  sanitizeHeartNonNegInt,
  sanitizeHeartString,
  type MousaHeartProbe,
  type MousaHeartToggleInput,
} from '../../mousa-heart-context.js'

function heartIdempotencyKey(entityKey: string, targetLiked: boolean): string {
  const suffix = `:${targetLiked ? 1 : 0}:${Date.now()}`
  const prefix = 'ui-heart:'
  const maxSeed = 160 - prefix.length - suffix.length
  if (entityKey.length <= maxSeed) return `${prefix}${entityKey}${suffix}`
  let hash = 0x811c9dc5
  for (let i = 0; i < entityKey.length; i += 1) {
    hash ^= entityKey.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  const tag = (hash >>> 0).toString(16).padStart(8, '0')
  return `${prefix}${entityKey.slice(0, Math.max(1, maxSeed - 9))}:${tag}${suffix}`
}

const AUDITION_STORAGE_PREFIX = 'mousa.daily35.auditionExcludeMode'

function normalizeTextKey(value: string | undefined): string {
  return (value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\-_()[\]【】（）·•.,'"!?/\\]+/gu, '')
    .trim()
}

function makeTitleArtistKey(title: string | undefined, artists: readonly string[] | undefined): string | null {
  const t = normalizeTextKey(title)
  if (!t) return null
  const a = normalizeTextKey(artists?.[0])
  return a ? `${t}::${a}` : null
}

function auditionStorageKey(accountDomain: string): string {
  return `${AUDITION_STORAGE_PREFIX}:${accountDomain || 'mousa:owner'}`
}

function readAuditionMode(accountDomain = 'mousa:owner'): boolean {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return false
    const scoped = window.localStorage.getItem(auditionStorageKey(accountDomain))
    if (scoped !== null) return scoped === '1'
    if (accountDomain === 'mousa:owner' || accountDomain === 'local-default') {
      return window.localStorage.getItem(AUDITION_STORAGE_PREFIX) === '1'
    }
    return false
  } catch {
    return false
  }
}

function emptyHeartsPage(): MousaHeartPlaylistPage {
  return {
    accountDomain: 'mousa:owner',
    total: 0,
    offset: 0,
    limit: 50,
    hasMore: false,
    sourceCounts: { netease: 0, local: 0, mobile: 0, roon: 0 },
    items: [],
  }
}

export function useMousaDaily35(
  getApi: () => MousaDaily35PublicApi | undefined,
  options?: {
    resolveTargetClient?: () => Promise<'desktop' | 'mobile' | 'roon'>
  },
) {
  const heartsPage = ref<MousaHeartPlaylistPage>(emptyHeartsPage())
  const heartsLoading = ref(false)
  const heartsSyncing = ref(false)
  const heartsError = ref<string | null>(null)
  const heartsSourceFilter = ref<MousaHeartSourceKind | 'all'>('all')
  const heartsQuery = ref('')

  // 全站红心状态索引：按 sourceKind:entityId 与归一化 title::artist 双重匹配，让任意页面/播放栏都能 O(1) 显示红心
  const heartedEntityKeys = ref<Set<string>>(new Set())
  const heartedTitleArtistKeys = ref<Set<string>>(new Set())
  const pendingHeartKeys = ref<Set<string>>(new Set())
  let heartIndexLoaded = false

  const daily35Issue = ref<MousaDaily35Issue | null>(null)
  const daily35Loading = ref(false)
  const daily35Error = ref<string | null>(null)
  const activeLocalChannelId = ref<MousaLocalChannelId>('hk-tw-pop')
  const localChannelPlaylist = ref<MousaLocalChannelPlaylist | null>(null)
  const localChannelLoading = ref(false)
  const localChannelError = ref<string | null>(null)
  const localChannelPreviews = ref<Partial<Record<MousaLocalChannelId, MousaLocalChannelPreview>>>({})
  let localChannelPreviewsLoaded = false
  let localChannelPreviewsInFlight: Promise<void> | null = null
  let localChannelRequestSeq = 0
  const profileSummary = ref<MousaTasteProfileSummary | null>(null)
  const activeAccountDomain = ref<string>('mousa:owner')
  const auditionExcludeMode = ref<boolean>(readAuditionMode('mousa:owner'))

  const impressionSentForIssue = new Set<string>()
  const activeSession = ref<{
    recordingId: string
    canonicalRecordingId?: string
    isBackupReplacement?: boolean
    issueId?: string
    slotIndex?: number
    origin: MousaPlaybackOrigin
    lastPosition: number | null
    listened: number
    lastSampleAt:number
    excluded:boolean
    durationMs?: number
    effectiveLogged: boolean
  } | null>(null)

  const hasApi = computed(() => Boolean(getApi()))

  function syncAccountDomain(domain: string | undefined): void {
    const clean = domain?.trim()
    if (!clean || clean === activeAccountDomain.value) return
    activeAccountDomain.value = clean
    auditionExcludeMode.value = readAuditionMode(clean)
  }

  function setAuditionExcludeMode(enabled: boolean): void {
    auditionExcludeMode.value = enabled
    try {
      window.localStorage?.setItem(auditionStorageKey(activeAccountDomain.value), enabled ? '1' : '0')
    } catch {
      // ignore storage errors
    }
  }

  function indexHeartEntries(entries: readonly MousaHeartPlaylistEntry[], replaceAll: boolean): void {
    const nextEntities = replaceAll ? new Set<string>() : new Set(heartedEntityKeys.value)
    const nextTitleArtists = replaceAll ? new Set<string>() : new Set(heartedTitleArtistKeys.value)
    for (const entry of entries) {
      const taKey = makeTitleArtistKey(entry.recording.title, entry.recording.artists)
      if (taKey) nextTitleArtists.add(taKey)
      for (const src of entry.sources) {
        const cleanId = normalizeHeartEntityId(src.sourceKind, src.sourceEntityId)
        nextEntities.add(`${src.sourceKind}:${cleanId}`)
      }
      for (const src of entry.recording.sources) {
        const cleanId = normalizeHeartEntityId(src.sourceKind, src.sourceEntityId)
        nextEntities.add(`${src.sourceKind}:${cleanId}`)
      }
    }
    heartedEntityKeys.value = nextEntities
    heartedTitleArtistKeys.value = nextTitleArtists
  }

  function isHearted(probe: MousaHeartProbe): boolean {
    if (probe.sourceEntityId) {
      const kind = probe.sourceKind ?? inferHeartSourceKind(probe.sourceEntityId)
      const cleanId = normalizeHeartEntityId(kind, probe.sourceEntityId)
      if (heartedEntityKeys.value.has(`${kind}:${cleanId}`)) return true
    }
    const taKey = makeTitleArtistKey(probe.title, probe.artists)
    if (taKey && heartedTitleArtistKeys.value.has(taKey)) return true
    return false
  }

  function pendingKeyFor(probe: MousaHeartProbe): string {
    if (probe.sourceEntityId) {
      const kind = probe.sourceKind ?? inferHeartSourceKind(probe.sourceEntityId)
      return `${kind}:${normalizeHeartEntityId(kind, probe.sourceEntityId)}`
    }
    return makeTitleArtistKey(probe.title, probe.artists) ?? ''
  }

  function isPending(probe: MousaHeartProbe): boolean {
    const key = pendingKeyFor(probe)
    return Boolean(key && pendingHeartKeys.value.has(key))
  }

  async function preloadHeartIndex(force = false): Promise<void> {
    const api = getApi()
    if (!api) return
    if (heartIndexLoaded && !force) return
    heartIndexLoaded = true
    try {
      const collected: MousaHeartPlaylistEntry[] = []
      let offset = 0
      const limit = 200
      for (let i = 0; i < 4; i += 1) {
        const page = await api.listHearts({ offset, limit, source: 'all' })
        if (i === 0 && heartsPage.value.items.length === 0 && heartsSourceFilter.value === 'all' && !heartsQuery.value.trim()) {
          heartsPage.value = page
        }
        collected.push(...page.items)
        if (!page.hasMore || page.items.length === 0) break
        offset += page.items.length
      }
      indexHeartEntries(collected, true)
    } catch {
      heartIndexLoaded = false
    }
  }

  async function toggleTrackHeart(input: MousaHeartToggleInput): Promise<boolean | undefined> {
    const api = getApi()
    if (!api) return undefined
    const sourceKind = input.sourceKind ?? inferHeartSourceKind(input.sourceEntityId)
    const sourceEntityId = normalizeHeartEntityId(sourceKind, input.sourceEntityId)
    const entityKey = `${sourceKind}:${sourceEntityId}`
    const taKey = makeTitleArtistKey(input.title, input.artists)
    if (pendingHeartKeys.value.has(entityKey)) return undefined

    const currentlyLiked = isHearted({
      sourceKind,
      sourceEntityId,
      title: input.title,
      artists: input.artists,
    })
    const targetLiked = !currentlyLiked

    const nextPending = new Set(pendingHeartKeys.value)
    nextPending.add(entityKey)
    pendingHeartKeys.value = nextPending

    // 乐观更新本地索引，给用户零延迟红心反馈
    const optimisticEntities = new Set(heartedEntityKeys.value)
    const optimisticTA = new Set(heartedTitleArtistKeys.value)
    if (targetLiked) {
      optimisticEntities.add(entityKey)
      if (taKey) optimisticTA.add(taKey)
    } else {
      optimisticEntities.delete(entityKey)
      if (taKey) optimisticTA.delete(taKey)
    }
    heartedEntityKeys.value = optimisticEntities
    heartedTitleArtistKeys.value = optimisticTA

    try {
      const cleanEntityId = sanitizeHeartString(sourceEntityId, 256)
      if (!cleanEntityId) return undefined
      const cleanTitle = sanitizeHeartString(input.title, 512) ?? '未知曲目'
      const cleanArtists = sanitizeHeartArtists(input.artists)
      const cleanAlbum = sanitizeHeartString(input.album, 512)
      const cleanYear = sanitizeHeartNonNegInt(input.year)
      const cleanDurationMs = sanitizeHeartNonNegInt(input.durationMs)
      const cleanVersion = sanitizeHeartString(input.version, 256)
      const cleanArtworkUrl = sanitizeHeartArtworkUrl(input.artworkUrl)
      const cleanAudioFormat = sanitizeHeartString(input.audioFormat, 128)
      const result = await api.toggleHeart({
        sourceKind,
        sourceEntityId: cleanEntityId,
        entityLevel: 'track',
        liked: targetLiked,
        title: cleanTitle,
        artists: cleanArtists,
        ...(cleanAlbum ? { album: cleanAlbum } : {}),
        ...(cleanYear !== undefined ? { year: cleanYear } : {}),
        ...(cleanDurationMs !== undefined ? { durationMs: cleanDurationMs } : {}),
        ...(cleanVersion ? { version: cleanVersion } : {}),
        ...(cleanArtworkUrl ? { artworkUrl: cleanArtworkUrl } : {}),
        ...(cleanAudioFormat ? { audioFormat: cleanAudioFormat } : {}),
        ...(targetLiked ? {} : { clearAllSources: true }),
        idempotencyKey: heartIdempotencyKey(entityKey, targetLiked),
      })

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
      if (localChannelPlaylist.value) {
        localChannelPlaylist.value = {
          ...localChannelPlaylist.value,
          items: localChannelPlaylist.value.items.map(item =>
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
      if (result.aggregatedLiked && (!daily35Issue.value || daily35Issue.value.status === 'needs_seed')) {
        void loadDaily35()
      }
      // 刷新全站红心索引，确保跨源合并状态与服务端完全一致
      void preloadHeartIndex(true)
      if (heartsPage.value.items.length > 0 || heartsSourceFilter.value !== 'all') {
        void loadHearts({ offset: 0 })
      }
      return result.aggregatedLiked
    } catch (error) {
      // 回滚乐观更新
      void preloadHeartIndex(true)
      throw error
    } finally {
      const donePending = new Set(pendingHeartKeys.value)
      donePending.delete(entityKey)
      pendingHeartKeys.value = donePending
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
        indexHeartEntries(page.items, false)
      } else {
        heartsPage.value = page
        syncAccountDomain(page.accountDomain)
        if (heartsSourceFilter.value === 'all' && !heartsQuery.value.trim() && !page.hasMore) {
          indexHeartEntries(page.items, true)
        } else {
          indexHeartEntries(page.items, false)
        }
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

  async function resolveDesktopTargetClient(): Promise<'desktop' | 'mobile' | 'roon'> {
    if (options?.resolveTargetClient) {
      try {
        return await options.resolveTargetClient()
      } catch {
        return 'desktop'
      }
    }
    try {
      const target = typeof window !== 'undefined'
        ? await window.musicBridge?.getLocalLibraryPlaybackTarget?.()
        : null
      if (target && typeof target === 'object' && 'core_id' in target) {
        const coreId = (target as { core_id?: unknown }).core_id
        if (typeof coreId === 'string' && coreId.length > 0) {
          return coreId === 'mousa-local-audio' || coreId === 'mousa-upnp' ? 'desktop' : 'roon'
        }
      }
    } catch {
      // ignore target lookup failure -> default desktop
    }
    return 'desktop'
  }

  async function loadDaily35(forceRefresh = false, retryAttempt = 0): Promise<void> {
    const api = getApi()
    if (!api) return
    daily35Loading.value = true
    daily35Error.value = null
    let scheduledRetry = false
    try {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
      // Audit #R04: Pass `'roon'` when Roon is the active desktop output so CUE-only slots are substituted!
      const targetClient = await resolveDesktopTargetClient()
      const issue = await api.getIssue({ timeZone, targetClient, ...(forceRefresh ? { refresh: true } : {}) })
      daily35Issue.value = issue
      syncAccountDomain(issue.accountDomain)
      void loadProfileSummary()
    } catch (error) {
      const message = error instanceof Error ? error.message : '读取今日私藏失败'
      const isTransient = /(?:INTERNAL_ERROR|Core request failed|NOT_READY|timed?\s*out)/iu.test(message)
      if (!forceRefresh && isTransient && retryAttempt < 2) {
        scheduledRetry = true
        setTimeout(() => {
          void loadDaily35(false, retryAttempt + 1)
        }, retryAttempt === 0 ? 1200 : 2800)
        return
      }
      daily35Error.value = message
    } finally {
      if (!scheduledRetry) {
        daily35Loading.value = false
      }
    }
  }

  async function loadProfileSummary(): Promise<void> {
    const api = getApi()
    if (!api) return
    try {
      const summary = await api.getProfileSummary()
      profileSummary.value = summary
      syncAccountDomain(summary.accountDomain)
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
    void preloadHeartIndex(true)
    await loadHearts({ offset: 0 })
  }

  async function dislikeRecording(recording: MousaRecordingSummary, slotIndex?: number): Promise<void> {
    const api = getApi()
    if (!api) return
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
    const issueId = daily35Issue.value?.issueId
    // Audit D07: Pass active targetClient ('desktop' | 'roon') so feedback replies never inject unplayable CUE slots!
    const targetClient = await resolveDesktopTargetClient()
    const matchedItem = daily35Issue.value?.items.find(
      it => it.recording.recordingId === recording.recordingId && (slotIndex === undefined || it.slotIndex === slotIndex),
    )
    const result = await api.submitFeedback({
      events: [
        {
          eventType: 'dislike_recording',
          recordingId: recording.recordingId,
          ...(matchedItem?.canonicalRecordingId ? { canonicalRecordingId: matchedItem.canonicalRecordingId } : {}),
          ...(matchedItem?.isBackupReplacement ? { isBackupReplacement: true } : {}),
          ...(issueId ? { issueId } : {}),
          ...(slotIndex !== undefined ? { slotIndex } : {}),
          playbackOrigin: 'daily35',
          idempotencyKey: `dislike:${issueId ?? 'none'}:${recording.recordingId}:${Date.now()}`,
        },
      ],
      timeZone,
      targetClient,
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

  function observeVisibleRecording(item: MousaDaily35Item): void {
    const issue=daily35Issue.value
    if (issue?.status!=='ready' || !issue.items.some(i=>i.slotIndex===item.slotIndex && i.recording.recordingId===item.recording.recordingId)) return
    const key=['imp',issue.issueId,issue.revision,item.slotIndex,item.recording.recordingId].join(':')
    if (impressionSentForIssue.has(key)) return
    impressionSentForIssue.add(key)
    submitEvents([{eventType:'impression',recordingId:item.recording.recordingId,issueId:issue.issueId,
      slotIndex:item.slotIndex,playbackOrigin:'daily35',idempotencyKey:key}])
  }

  function beginPlaybackSession(input: {
    recordingId: string
    canonicalRecordingId?: string
    isBackupReplacement?: boolean
    issueId?: string
    slotIndex?: number
    origin: MousaPlaybackOrigin
    durationMs?: number
  }, manual = false): void {
    const prev = activeSession.value
    const now = Date.now()
    if (prev && prev.recordingId !== input.recordingId) {
      const listenedMs = prev.listened
      if (manual && !prev.excluded && !prev.effectiveLogged && listenedMs > 0 && listenedMs < 15_000) {
        submitEvents([
          {
            eventType: 'manual_skip',
            recordingId: prev.recordingId,
            ...(prev.canonicalRecordingId ? { canonicalRecordingId: prev.canonicalRecordingId } : {}),
            ...(prev.isBackupReplacement ? { isBackupReplacement: true } : {}),
            ...(prev.issueId ? { issueId: prev.issueId } : {}),
            ...(prev.slotIndex !== undefined ? { slotIndex: prev.slotIndex } : {}),
            listenedMs,
            ...(prev.durationMs ? { trackDurationMs: prev.durationMs } : {}),
            playbackOrigin: prev.origin,
          },
        ])
      }
    }
    const matchedItem = daily35Issue.value?.items.find(
      it => it.recording.recordingId === input.recordingId && (input.slotIndex === undefined || it.slotIndex === input.slotIndex),
    )
    const canonicalRecordingId = input.canonicalRecordingId ?? matchedItem?.canonicalRecordingId
    const isBackupReplacement = input.isBackupReplacement ?? matchedItem?.isBackupReplacement
    const isReplay = prev?.recordingId === input.recordingId && prev.effectiveLogged
    activeSession.value = {
      ...input,
      ...(canonicalRecordingId ? { canonicalRecordingId } : {}),
      ...(isBackupReplacement ? { isBackupReplacement: true } : {}),
      lastPosition:null, listened:0, lastSampleAt:now, excluded:auditionExcludeMode.value,
      effectiveLogged: false,
    }
    submitEvents([
      {
        eventType: isReplay ? 'replay' : 'play_start',
        recordingId: input.recordingId,
        ...(canonicalRecordingId ? { canonicalRecordingId } : {}),
        ...(isBackupReplacement ? { isBackupReplacement: true } : {}),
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
    const now=Date.now()
    const delta=positionMs-(session.lastPosition ?? 0)
    // 进度必须与实际经过时间相符。缓冲、暂停和拖动进度条不折算成听歌时长。
    if (delta>0 && delta<=Math.min(6000,now-session.lastSampleAt+800)) session.listened+=Math.round(delta)
    session.lastPosition=positionMs
    session.lastSampleAt=now
    session.excluded ||= auditionExcludeMode.value
    const reachedEffective = session.listened >= 30_000 || (targetDuration > 0 && session.listened >= targetDuration * 0.4)
    if (reachedEffective) {
      session.effectiveLogged = true
      submitEvents([
        {
          eventType: 'effective_listen',
          recordingId: session.recordingId,
          ...(session.canonicalRecordingId ? { canonicalRecordingId: session.canonicalRecordingId } : {}),
          ...(session.isBackupReplacement ? { isBackupReplacement: true } : {}),
          ...(session.issueId ? { issueId: session.issueId } : {}),
          ...(session.slotIndex !== undefined ? { slotIndex: session.slotIndex } : {}),
          listenedMs: session.listened,
          excludeFromLearning:session.excluded,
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
        ...(session.canonicalRecordingId ? { canonicalRecordingId: session.canonicalRecordingId } : {}),
        ...(session.isBackupReplacement ? { isBackupReplacement: true } : {}),
        ...(session.issueId ? { issueId: session.issueId } : {}),
        ...(session.slotIndex !== undefined ? { slotIndex: session.slotIndex } : {}),
        listenedMs: session.listened,
        playbackOrigin: session.origin,
        excludeFromLearning: true,
        interruptReason: reason,
      },
    ])
    activeSession.value = null
  }

  async function loadLocalChannel(channelId: MousaLocalChannelId, refresh = false): Promise<void> {
    const api = getApi()
    activeLocalChannelId.value = channelId
    if (!api) return
    const seq = ++localChannelRequestSeq
    localChannelLoading.value = true
    localChannelError.value = null
    try {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
      const playlist = await api.getLocalChannel({ channelId, refresh, timeZone })
      if (seq !== localChannelRequestSeq) return
      localChannelPlaylist.value = playlist
      const distinctHashes: string[] = []
      const seen = new Set<string>()
      for (const item of playlist.items) {
        const hash = item.recording.localArtworkHash
        if (hash && !seen.has(hash)) {
          seen.add(hash)
          distinctHashes.push(hash)
          if (distinctHashes.length >= 4) break
        }
      }
      localChannelPreviews.value = {
        ...localChannelPreviews.value,
        [channelId]: {
          channelId,
          totalMatched: playlist.totalMatched,
          artworkHashes: distinctHashes,
        },
      }
    } catch (error) {
      if (seq !== localChannelRequestSeq) return
      localChannelError.value = error instanceof Error ? error.message : '无法加载本地分类推荐歌单。'
    } finally {
      if (seq === localChannelRequestSeq) localChannelLoading.value = false
    }
  }

  async function loadLocalChannelPreviews(force = false): Promise<void> {
    const api = getApi()
    if (!api?.getLocalChannelPreviews) return
    if (localChannelPreviewsLoaded && !force) return
    if (localChannelPreviewsInFlight) return localChannelPreviewsInFlight
    const job = (async () => {
      try {
        const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
        const res = await api.getLocalChannelPreviews({ timeZone })
        const next: Partial<Record<MousaLocalChannelId, MousaLocalChannelPreview>> = {}
        for (const ch of res.channels) {
          next[ch.channelId] = ch
        }
        localChannelPreviews.value = next
        localChannelPreviewsLoaded = true
      } catch {
        // 封面预览读取失败静默降级为渐变色卡片
      }
    })().finally(() => {
      if (localChannelPreviewsInFlight === job) localChannelPreviewsInFlight = null
    })
    localChannelPreviewsInFlight = job
    return job
  }

  function resetOnAccountChange(nextAccountDomain = 'mousa:owner'): void {
    activeAccountDomain.value = nextAccountDomain
    auditionExcludeMode.value = readAuditionMode(nextAccountDomain)
    heartsPage.value = emptyHeartsPage()
    heartedEntityKeys.value = new Set()
    heartedTitleArtistKeys.value = new Set()
    pendingHeartKeys.value = new Set()
    heartIndexLoaded = false
    daily35Issue.value = null
    localChannelPlaylist.value = null
    localChannelPreviews.value = {}
    localChannelPreviewsLoaded = false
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
    activeLocalChannelId,
    localChannelPlaylist,
    localChannelLoading,
    localChannelError,
    localChannelPreviews,
    profileSummary,
    auditionExcludeMode,
    setAuditionExcludeMode,
    isHearted,
    isPending,
    preloadHeartIndex,
    toggleTrackHeart,
    loadHearts,
    syncHearts,
    loadDaily35,
    loadLocalChannel,
    loadLocalChannelPreviews,
    loadProfileSummary,
    toggleHeart,
    dislikeRecording,
    beginPlaybackSession,
    observeVisibleRecording,
    observePlaybackProgress,
    recordSystemInterrupt,
    resetOnAccountChange,
  }
}
