import type { MousaDaily35Item } from '@music-bridge/contracts'
import { computed, ref } from 'vue'
import type {
  MousaDaily35Issue,
  MousaFeedbackEventInput,
  MousaHeartbeatFeedbackResult,
  MousaHeartbeatFeedbackSignal,
  MousaHeartbeatMode,
  MousaHeartbeatSessionBatch,
  MousaHeartbeatTrackItem,
  MousaHeartPlaylistEntry,
  MousaHeartPlaylistPage,
  MousaHeartSourceKind,
  MousaHeartToggleRequest,
  MousaLocalChannelId,
  MousaLocalChannelPlaylist,
  MousaLocalChannelPreview,
  MousaRecentLocalAlbum,
  MousaRecordingSummary,
  MousaTasteProfileSummary,
} from '@music-bridge/contracts'
import { createMousaListeningLedger } from './mousaListeningLedger.js'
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
    onHeartbeatReplacements?: (items: readonly MousaHeartbeatTrackItem[]) => void
  },
) {
  const heartsPage = ref<MousaHeartPlaylistPage>(emptyHeartsPage())
  const heartsLoading = ref(false)
  const heartsSyncing = ref(false)
  const heartsError = ref<string | null>(null)
  const heartsSourceFilter = ref<MousaHeartSourceKind | 'all'>('all')
  const heartsQuery = ref('')

  // 有曲源 ID 时只认精确实体。仅无 ID 的旧探针可按曲名、艺人匹配。
  const heartedEntityKeys = ref<Set<string>>(new Set())
  const heartedTitleArtistKeys = ref<Set<string>>(new Set())
  const pendingHeartKeys = ref<Set<string>>(new Set())
  let heartIndexLoaded = false

  const daily35Issue = ref<MousaDaily35Issue | null>(null)
  const daily35Loading = ref(false)
  const daily35Error = ref<string | null>(null)
  const daily35LocalOnly = ref(false)

  const heartbeatSession = ref<MousaHeartbeatSessionBatch | null>(null)
  const heartbeatItems = ref<readonly MousaHeartbeatTrackItem[]>([])
  const heartbeatLoading = ref(false)
  const heartbeatError = ref<string | null>(null)
  const heartbeatMode = ref<MousaHeartbeatMode>('balanced')
  const heartbeatLocalOnly = ref(false)
  let heartbeatGeneration = 0
  const activeLocalChannelId = ref<MousaLocalChannelId>('hk-tw-pop')
  const localChannelPlaylist = ref<MousaLocalChannelPlaylist | null>(null)
  const localChannelLoading = ref(false)
  const localChannelError = ref<string | null>(null)
  const localChannelPreviews = ref<Partial<Record<MousaLocalChannelId, MousaLocalChannelPreview>>>({})
  let localChannelPreviewsLoaded = false
  let localChannelPreviewsInFlight: Promise<void> | null = null
  let localChannelRequestSeq = 0
  const recentLocalAlbums = ref<readonly MousaRecentLocalAlbum[]>([])
  const recentLocalAlbumsLoading = ref(false)
  let recentLocalAlbumsLoaded = false
  let recentLocalAlbumsSeq = 0
  const profileSummary = ref<MousaTasteProfileSummary | null>(null)
  const activeAccountDomain = ref<string>('mousa:owner')
  const auditionExcludeMode = ref<boolean>(readAuditionMode('mousa:owner'))

  const impressionSentForIssue = new Set<string>()
  const listening = createMousaListeningLedger({ submit: submitEvents, excluded: () => auditionExcludeMode.value })
  let accountGeneration = 0
  let dailyGeneration = 0
  let profileGeneration = 0
  let heartsGeneration = 0
  let indexGeneration = 0
  let memberDomain: string | undefined

  const hasApi = computed(() => Boolean(getApi()))

  function acceptAccount(domain: string): boolean {
    const clean = domain.trim()
    if (!clean || (memberDomain && memberDomain !== clean)) return false
    memberDomain = clean
    if (clean !== activeAccountDomain.value) {
      activeAccountDomain.value = clean
      auditionExcludeMode.value = readAuditionMode(clean)
    }
    return true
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
      const key = `${kind}:${cleanId}`
      if (pendingHeartKeys.value.has(key)) return heartedEntityKeys.value.has(key)
      const known = daily35Issue.value?.items.find(item => item.recording.sources.some(source =>
        source.sourceKind === kind && normalizeHeartEntityId(kind, source.sourceEntityId) === cleanId,
      ))
      return known?.aggregatedLiked ?? heartedEntityKeys.value.has(key)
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
    const generation = ++indexGeneration
    try {
      const collected: MousaHeartPlaylistEntry[] = []
      let offset = 0
      const limit = 200
      for (let i = 0; i < 4; i += 1) {
        const page = await api.listHearts({ offset, limit, source: 'all' })
        if (generation !== indexGeneration) return
        if (!acceptAccount(page.accountDomain)) {
          heartIndexLoaded = false
          return
        }
        if (i === 0 && heartsPage.value.items.length === 0 && heartsSourceFilter.value === 'all' && !heartsQuery.value.trim()) {
          heartsPage.value = page
        }
        collected.push(...page.items)
        if (!page.hasMore || page.items.length === 0) break
        offset += page.items.length
      }
      indexHeartEntries(collected, true)
    } catch {
      if (generation === indexGeneration) heartIndexLoaded = false
    }
  }

  async function toggleTrackHeart(input: MousaHeartToggleInput): Promise<boolean | undefined> {
    const api = getApi()
    if (!api) return undefined
    const account = accountGeneration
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
        ...(input.recordingId ? { recordingId: input.recordingId } : {}),
        ...(input.isCueSegment ? { isCueSegment: true } : {}),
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

      if (account !== accountGeneration) return undefined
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
      if (account !== accountGeneration) return undefined
      // 回滚乐观更新
      void preloadHeartIndex(true)
      throw error
    } finally {
      if (account === accountGeneration) {
        const donePending = new Set(pendingHeartKeys.value)
        donePending.delete(entityKey)
        pendingHeartKeys.value = donePending
      }
    }
  }

  async function loadHearts(options: { offset?: number; append?: boolean } = {}): Promise<void> {
    const api = getApi()
    if (!api) return
    const generation = ++heartsGeneration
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
      if (generation !== heartsGeneration || !acceptAccount(page.accountDomain)) return
      if (options.append && offset > 0) {
        heartsPage.value = {
          ...page,
          items: [...heartsPage.value.items, ...page.items],
        }
        indexHeartEntries(page.items, false)
      } else {
        heartsPage.value = page
        if (heartsSourceFilter.value === 'all' && !heartsQuery.value.trim() && !page.hasMore) {
          indexHeartEntries(page.items, true)
        } else {
          indexHeartEntries(page.items, false)
        }
      }
    } catch (error) {
      if (generation !== heartsGeneration) return
      heartsError.value = error instanceof Error ? error.message : '读取红心歌单失败'
    } finally {
      if (generation === heartsGeneration) heartsLoading.value = false
    }
  }

  async function syncHearts(): Promise<void> {
    const api = getApi()
    if (!api || heartsSyncing.value) return
    const account = accountGeneration
    heartsSyncing.value = true
    heartsError.value = null
    try {
      await api.syncHearts({ force: true })
      if (account !== accountGeneration) return
      await loadHearts({ offset: 0 })
      if (account !== accountGeneration) return
      if (daily35Issue.value?.status === 'needs_seed') {
        await loadDaily35()
      }
    } catch (error) {
      if (account === accountGeneration) heartsError.value = error instanceof Error ? error.message : '同步红心失败'
    } finally {
      if (account === accountGeneration) heartsSyncing.value = false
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
    const generation = ++dailyGeneration
    daily35Loading.value = true
    daily35Error.value = null
    let scheduledRetry = false
    try {
      const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
      // Audit #R04: Pass `'roon'` when Roon is the active desktop output so CUE-only slots are substituted!
      const targetClient = await resolveDesktopTargetClient()
      if (generation !== dailyGeneration) return
      const issue = await api.getIssue({
        timeZone,
        targetClient,
        ...(forceRefresh ? { refresh: true } : {}),
        ...(daily35LocalOnly.value ? { localOnly: true } : {}),
      })
      if (generation !== dailyGeneration || !acceptAccount(issue.accountDomain)) return
      daily35Issue.value = issue
      void loadProfileSummary()
    } catch (error) {
      if (generation !== dailyGeneration) return
      const message = error instanceof Error ? error.message : '读取今日私藏失败'
      const isTransient = /(?:INTERNAL_ERROR|Core request failed|NOT_READY|timed?\s*out)/iu.test(message)
      if (!forceRefresh && isTransient && retryAttempt < 2) {
        scheduledRetry = true
        setTimeout(() => {
          if (generation === dailyGeneration) void loadDaily35(false, retryAttempt + 1)
        }, retryAttempt === 0 ? 1200 : 2800)
        return
      }
      daily35Error.value = message
    } finally {
      if (!scheduledRetry && generation === dailyGeneration) {
        daily35Loading.value = false
      }
    }
  }

  async function loadProfileSummary(): Promise<void> {
    const api = getApi()
    if (!api) return
    try {
      const generation = ++profileGeneration
      const summary = await api.getProfileSummary()
      if (generation !== profileGeneration || !acceptAccount(summary.accountDomain)) return
      profileSummary.value = summary
    } catch {
      // optional diagnostic summary
    }
  }

  async function toggleHeart(request: MousaHeartToggleRequest): Promise<void> {
    const api = getApi()
    if (!api) return
    const account = accountGeneration
    const result = await api.toggleHeart(request)
    if (account !== accountGeneration) return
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
    const generation = dailyGeneration
    // Audit D07: Pass active targetClient ('desktop' | 'roon') so feedback replies never inject unplayable CUE slots!
    const targetClient = await resolveDesktopTargetClient()
    if (generation !== dailyGeneration) return
    const matchedItem = daily35Issue.value?.items.find(
      it => it.recording.recordingId === recording.recordingId && (slotIndex === undefined || it.slotIndex === slotIndex),
    )
    if (!matchedItem) return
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
    if (generation !== dailyGeneration || issueId !== daily35Issue.value?.issueId) return
    if (result.issue) {
      if (!acceptAccount(result.issue.accountDomain) || result.issue.issueId !== issueId
        || result.issue.revision < (daily35Issue.value?.revision ?? 0)) return
      daily35Issue.value = result.issue
    } else {
      await loadDaily35()
    }
  }

  function setDaily35LocalOnly(enabled: boolean): void {
    if (daily35LocalOnly.value === enabled) return
    daily35LocalOnly.value = enabled
    void loadDaily35(false)
  }

  async function startHeartbeat(opts: {
    seedRecordingId?: string
    seedLocalTrackId?: string
    seedNeteaseTrackId?: string
    mode?: MousaHeartbeatMode
    localOnly?: boolean
    batchSize?: number
  } = {}): Promise<MousaHeartbeatSessionBatch | null> {
    const api = getApi()
    if (!api?.heartbeatStart) return null
    const generation = ++heartbeatGeneration
    const mode = opts.mode ?? heartbeatMode.value
    const localOnly = opts.localOnly ?? heartbeatLocalOnly.value
    heartbeatMode.value = mode
    heartbeatLocalOnly.value = localOnly
    heartbeatLoading.value = true
    heartbeatError.value = null
    try {
      const targetClient = await resolveDesktopTargetClient()
      if (generation !== heartbeatGeneration) return null
      const batch = await api.heartbeatStart({
        ...(opts.seedRecordingId ? { seedRecordingId: opts.seedRecordingId } : {}),
        ...(opts.seedLocalTrackId ? { seedLocalTrackId: opts.seedLocalTrackId } : {}),
        ...(opts.seedNeteaseTrackId ? { seedNeteaseTrackId: opts.seedNeteaseTrackId } : {}),
        mode,
        localOnly,
        ...(opts.batchSize !== undefined ? { batchSize: opts.batchSize } : {}),
        targetClient,
      })
      if (generation !== heartbeatGeneration || !acceptAccount(batch.accountDomain)) return null
      heartbeatSession.value = batch
      heartbeatItems.value = batch.items
      return batch
    } catch (error) {
      if (generation === heartbeatGeneration) {
        heartbeatError.value = error instanceof Error ? error.message : '无法开启心动模式'
      }
      return null
    } finally {
      if (generation === heartbeatGeneration) heartbeatLoading.value = false
    }
  }

  async function fetchNextHeartbeat(count = 8): Promise<readonly MousaHeartbeatTrackItem[]> {
    const api = getApi()
    const current = heartbeatSession.value
    if (!api?.heartbeatNext || !current) return []
    const generation = heartbeatGeneration
    try {
      const targetClient = await resolveDesktopTargetClient()
      const res = await api.heartbeatNext({
        sessionId: current.sessionId,
        count,
        mode: heartbeatMode.value,
        localOnly: heartbeatLocalOnly.value,
        targetClient,
      })
      if (generation !== heartbeatGeneration || heartbeatSession.value?.sessionId !== current.sessionId) return []
      heartbeatSession.value = {
        ...current,
        mode: res.mode,
        localOnly: res.localOnly,
        localMatchRate: res.localMatchRate,
      }
      heartbeatItems.value = [...heartbeatItems.value, ...res.items]
      return res.items
    } catch {
      return []
    }
  }

  async function sendHeartbeatFeedback(
    recordingId: string,
    signal: MousaHeartbeatFeedbackSignal,
    listenedMs?: number,
    replacementCount = 4,
  ): Promise<MousaHeartbeatFeedbackResult | null> {
    const api = getApi()
    const current = heartbeatSession.value
    if (!api?.heartbeatFeedback || !current) return null
    const generation = heartbeatGeneration
    try {
      const targetClient = await resolveDesktopTargetClient()
      const res = await api.heartbeatFeedback({
        sessionId: current.sessionId,
        recordingId,
        signal,
        ...(listenedMs !== undefined ? { listenedMs } : {}),
        replacementCount,
        targetClient,
      })
      if (generation !== heartbeatGeneration || heartbeatSession.value?.sessionId !== current.sessionId) return null
      if (res.replacementItems?.length) {
        heartbeatItems.value = [...heartbeatItems.value, ...res.replacementItems]
        options?.onHeartbeatReplacements?.(res.replacementItems)
      }
      return res
    } catch {
      return null
    }
  }

  function setHeartbeatMode(mode: MousaHeartbeatMode): void {
    heartbeatMode.value = mode
    if (heartbeatSession.value) {
      heartbeatSession.value = { ...heartbeatSession.value, mode }
    }
  }

  function setHeartbeatLocalOnly(localOnly: boolean): void {
    heartbeatLocalOnly.value = localOnly
    if (heartbeatSession.value) {
      heartbeatSession.value = { ...heartbeatSession.value, localOnly }
    }
  }

  function stopHeartbeat(): void {
    ++heartbeatGeneration
    heartbeatSession.value = null
    heartbeatItems.value = []
    heartbeatLoading.value = false
    heartbeatError.value = null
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
    // 心动模式会话中的有效收听/重听/快速切歌交由 heartbeatFeedback 单路径写账本并驱动 CLAP 氛围漂移，
    // 避免同时调用 submitFeedback 造成同条事件 2× 重复写入；仅在会话已失效未能受理时才回退 submitFeedback。
    const canRouteHeartbeat = Boolean(heartbeatSession.value && !auditionExcludeMode.value && api.heartbeatFeedback)
    const remaining: typeof enriched = []
    for (const ev of enriched) {
      const isHeartbeatHandled = canRouteHeartbeat
        && ev.playbackOrigin === 'heartbeat'
        && !ev.excludeFromLearning
        && (ev.eventType === 'effective_listen' || ev.eventType === 'replay' || ev.eventType === 'manual_skip')
      if (isHeartbeatHandled) {
        void sendHeartbeatFeedback(ev.recordingId, ev.eventType as 'effective_listen' | 'replay' | 'manual_skip', ev.listenedMs)
          .then(result => {
            if (!result) {
              void api.submitFeedback({ events: [ev], timeZone }).catch(() => undefined)
            }
          })
          .catch(() => {
            void api.submitFeedback({ events: [ev], timeZone }).catch(() => undefined)
          })
      } else {
        remaining.push(ev)
      }
    }
    if (remaining.length > 0) {
      void api.submitFeedback({ events: remaining, timeZone }).catch(() => undefined)
    }
  }

  function observeVisibleRecording(item: MousaDaily35Item): void {
    const issue = daily35Issue.value
    if (issue?.status !== 'ready' || !issue.items.some(i => i.slotIndex === item.slotIndex && i.recording.recordingId === item.recording.recordingId)) return
    const key = ['imp', issue.issueId, issue.revision, item.slotIndex, item.recording.recordingId].join(':')
    if (impressionSentForIssue.has(key)) return
    impressionSentForIssue.add(key)
    submitEvents([{
      eventType: 'impression', recordingId: item.recording.recordingId, issueId: issue.issueId,
      slotIndex: item.slotIndex, playbackOrigin: 'daily35',
      ...(key.length <= 160 ? { idempotencyKey: key } : {}),
      ...(item.canonicalRecordingId ? { canonicalRecordingId: item.canonicalRecordingId } : {}),
      ...(item.isBackupReplacement ? { isBackupReplacement: true } : {}),
    }])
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
    const account = accountGeneration
    const job = (async () => {
      try {
        const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'
        const res = await api.getLocalChannelPreviews({ timeZone })
        if (account !== accountGeneration) return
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

  async function loadRecentLocalAlbums(force = false, limit = 24): Promise<void> {
    const api = getApi()
    if (!api?.getRecentLocalAlbums) return
    if (recentLocalAlbumsLoaded && !force) return
    const seq = ++recentLocalAlbumsSeq
    const account = accountGeneration
    recentLocalAlbumsLoading.value = true
    try {
      const res = await api.getRecentLocalAlbums({ limit })
      if (seq !== recentLocalAlbumsSeq || account !== accountGeneration) return
      recentLocalAlbums.value = res.albums
      recentLocalAlbumsLoaded = true
    } catch {
      // 最近入库读取失败静默保留当前列表
    } finally {
      if (seq === recentLocalAlbumsSeq) recentLocalAlbumsLoading.value = false
    }
  }

  function resetOnAccountChange(nextAccountDomain?: string): void {
    ++accountGeneration
    ++dailyGeneration
    ++profileGeneration
    ++heartsGeneration
    ++indexGeneration
    ++localChannelRequestSeq
    ++heartbeatGeneration
    memberDomain = nextAccountDomain?.trim() || undefined
    activeAccountDomain.value = memberDomain ?? 'mousa:owner'
    auditionExcludeMode.value = readAuditionMode(activeAccountDomain.value)
    heartsPage.value = { ...emptyHeartsPage(), accountDomain: activeAccountDomain.value }
    heartsError.value = null
    heartsLoading.value = false
    heartsSyncing.value = false
    heartsQuery.value = ''
    heartsSourceFilter.value = 'all'
    daily35Loading.value = false
    daily35Error.value = null
    localChannelLoading.value = false
    localChannelError.value = null
    localChannelPreviewsInFlight = null
    heartedEntityKeys.value = new Set()
    heartedTitleArtistKeys.value = new Set()
    pendingHeartKeys.value = new Set()
    heartIndexLoaded = false
    daily35Issue.value = null
    daily35LocalOnly.value = false
    heartbeatSession.value = null
    heartbeatItems.value = []
    heartbeatLoading.value = false
    heartbeatError.value = null
    localChannelPlaylist.value = null
    localChannelPreviews.value = {}
    localChannelPreviewsLoaded = false
    recentLocalAlbums.value = []
    recentLocalAlbumsLoading.value = false
    recentLocalAlbumsLoaded = false
    ++recentLocalAlbumsSeq
    profileSummary.value = null
    impressionSentForIssue.clear()
    listening.reset()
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
    daily35LocalOnly,
    setDaily35LocalOnly,
    heartbeatSession,
    heartbeatItems,
    heartbeatLoading,
    heartbeatError,
    heartbeatMode,
    heartbeatLocalOnly,
    startHeartbeat,
    fetchNextHeartbeat,
    sendHeartbeatFeedback,
    setHeartbeatMode,
    setHeartbeatLocalOnly,
    stopHeartbeat,
    activeLocalChannelId,
    localChannelPlaylist,
    localChannelLoading,
    localChannelError,
    localChannelPreviews,
    recentLocalAlbums,
    recentLocalAlbumsLoading,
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
    loadRecentLocalAlbums,
    loadProfileSummary,
    toggleHeart,
    dislikeRecording,
    listening,
    observeVisibleRecording,
    resetOnAccountChange,
  }
}
