import { onUnmounted, ref, shallowRef } from 'vue'
import type {
  LibraryGovernanceArtistAliasRule,
  LibraryGovernanceArtworkBatchJobStatus,
  LibraryGovernanceBucket,
  LibraryGovernanceCoverCandidate,
  LibraryGovernanceCueSplitJobStatus,
  LibraryGovernanceCueSplitPreview,
  LibraryGovernanceDurationJobStatus,
  LibraryGovernanceFixKind,
  LibraryGovernanceFixPreview,
  LibraryGovernanceFolderAlignPreview,
  LibraryGovernanceHealthReport,
  LibraryGovernanceIssueItem,
  LibraryGovernanceIssuePage,
  LibraryGovernanceLyricsBatchJobStatus,
  LibraryGovernanceLyricsCandidate,
  LibraryGovernanceMultiEditionItem,
  LibraryGovernanceMultiEditionPage,
  LibraryGovernanceOnlineAlbumCandidate,
  LibraryGovernanceOnlineGenreEnrichJobStatus,
  LibraryGovernanceSacdExtractJobStatus,
  LibraryGovernanceSacdMasterRecord,
  LibraryGovernanceSnapshotSyncResult,
  LibraryGovernanceTrackRole,
  LibraryGovernanceVirtualCuePlan,
} from '@music-bridge/contracts'
import type { LibraryGovernancePublicApi } from '../../../../preload/api.js'

export interface UseLibraryGovernanceOptions {
  api?: LibraryGovernancePublicApi | undefined
  onMutated?: (kind?: 'artwork' | 'lyrics', albumKey?: string) => void
}

/** 只接受本目录、当前问题的完整身份，保留专辑键内的冒号。 */
export function artworkIssueAlbumKey(item: LibraryGovernanceIssueItem): string | undefined {
  if (!item.rootId) return
  const prefix = `art:${item.bucket}:${item.rootId}:`
  const key = item.id.startsWith(prefix) ? item.id.slice(prefix.length) : ''
  return /^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,255}$/u.test(key) ? key : undefined
}

export function formatGovernanceError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  if (!raw.trim()) return fallback
  const cleaned = raw
    .replace(/^Error invoking remote method '[^']+':\s*/u, '')
    .replace(/^(?:PublicIpcError|Error):\s*/u, '')
    .replace(/^\[[A-Z0-9_]+\]\s*/u, '')
    .trim()
  return cleaned || fallback
}

export function useLibraryGovernance(options: UseLibraryGovernanceOptions) {
  const health = shallowRef<LibraryGovernanceHealthReport | null>(null)
  const healthLoading = ref(false)
  const healthError = ref('')

  const activeBucket = ref<LibraryGovernanceBucket>('whole-disc-with-splits')
  const issuePage = shallowRef<LibraryGovernanceIssuePage | null>(null)
  const issueLoading = ref(false)
  const issueQuery = ref('')

  const preview = shallowRef<LibraryGovernanceFixPreview | null>(null)
  const previewLoading = ref(false)
  const applyingFix = ref(false)
  const undoingBatchId = ref('')
  const actionNotice = ref('')
  const actionError = ref('')
  const syncCover = ref(false)
  const syncLyrics = ref(false)
  const syncTags = ref(false)
  const savePrivateOnly = '已确认并保存在 Mousa 私有库，未改动源文件。'
  const saveAndSync = '已锁定私有资料，并完成源目录写回。'
  async function syncManual(request: Extract<import('@music-bridge/contracts').LibraryManualAction,{action:'write'}>) {
    try {
      if (!options.api) throw new Error('媒体处理中心未就绪')
      await options.api.manualAction(request)
    } catch (e) {
      throw new Error('私有修改已锁定。同步未完成，请检查隔离清单。'+(e instanceof Error ? e.message : ''))
    }
  }
  async function afterManualSave(kind?: 'artwork'|'lyrics',key?:string) {
    options.onMutated?.(kind,key)
    if (health.value) await loadHealth(true)
  }

  const artistAliases = shallowRef<readonly LibraryGovernanceArtistAliasRule[]>([])
  const aliasesLoading = ref(false)

  const coverTarget = shallowRef<LibraryGovernanceIssueItem | null>(null)
  const coverSearchQuery = ref('')
  const coverCandidates = shallowRef<readonly LibraryGovernanceCoverCandidate[]>([])
  const localCoverCandidates = shallowRef<readonly LibraryGovernanceCoverCandidate[]>([])
  const coverSearching = ref(false)
  const coverApplyingUrl = ref('')
  const coverOverwriteExisting = ref(false)
  const artworkBatchJob = shallowRef<LibraryGovernanceArtworkBatchJobStatus | null>(null)

  const durationJob = shallowRef<LibraryGovernanceDurationJobStatus | null>(null)
  const cueSplitPreview = shallowRef<LibraryGovernanceCueSplitPreview | null>(null)
  const cueSplitPreviewLoading = ref(false)
  const cueSplittingTrackId = ref('')
  const cueSplitMarkAsMaster = ref(true)
  const cueSplitJob = shallowRef<LibraryGovernanceCueSplitJobStatus | null>(null)

  // 无 CUE 整轨 -> 虚拟 CUE 向导状态
  const virtualCueTarget = shallowRef<LibraryGovernanceIssueItem | null>(null)
  const virtualCueSearchQuery = ref('')
  const onlineAlbums = shallowRef<readonly LibraryGovernanceOnlineAlbumCandidate[]>([])
  const onlineAlbumsLoading = ref(false)
  const virtualCuePlan = shallowRef<LibraryGovernanceVirtualCuePlan | null>(null)
  const virtualCueBuilding = ref(false)
  const virtualCueApplying = ref(false)
  const virtualCueWriteFile = ref(true)
  const virtualCueMarkMaster = ref(true)

  // 无 CUE 已分轨目录 / 无名音轨目录 -> 在线专辑曲目表对齐状态
  const folderAlignTarget = shallowRef<{ rootId: string; relativeDir: string; label: string } | null>(null)
  const folderAlignSearchQuery = ref('')
  const folderAlignPreview = shallowRef<LibraryGovernanceFolderAlignPreview | null>(null)
  const folderAlignSelectedAlbum = shallowRef<LibraryGovernanceOnlineAlbumCandidate | null>(null)
  const folderAlignLoading = ref(false)
  const folderAlignApplying = ref(false)

  // 单条手工编辑标签状态
  const manualEditTarget = shallowRef<LibraryGovernanceIssueItem | null>(null)
  const manualEditSaving = ref(false)

  // Roon 风格多版本发烧专辑分组与首选版本锁定状态
  const multiEditionPage = shallowRef<LibraryGovernanceMultiEditionPage | null>(null)
  const multiEditionLoading = ref(false)
  const multiEditionQuery = ref('')
  const pinningGroupKey = ref('')

  // 同步歌词补齐（.lrc）状态
  const lyricsTarget = shallowRef<LibraryGovernanceIssueItem | null>(null)
  const lyricsSearchQuery = ref('')
  const lyricsCandidates = shallowRef<readonly LibraryGovernanceLyricsCandidate[]>([])
  const lyricsSearching = ref(false)
  const lyricsApplyingId = ref('')
  const lyricsOverwriteExisting = ref(false)
  const lyricsBatchJob = shallowRef<LibraryGovernanceLyricsBatchJobStatus | null>(null)

  // Mousa 7.1：双轴流派在线补全（MusicBrainz）与 SACD .iso 母盘资产
  const onlineGenreEnrichJob = shallowRef<LibraryGovernanceOnlineGenreEnrichJobStatus | null>(null)
  const sacdMasters = shallowRef<readonly LibraryGovernanceSacdMasterRecord[]>([])
  const sacdMastersLoading = ref(false)
  const sacdExtractAvailable = ref(false)
  const sacdExtractBinaryPath = ref('')
  const sacdExtractJob = shallowRef<LibraryGovernanceSacdExtractJobStatus | null>(null)
  let genreEnrichTimer: ReturnType<typeof setInterval> | null = null
  let sacdExtractTimer: ReturnType<typeof setInterval> | null = null

  // 双机共享 NAS 快照同步状态
  const snapshotSyncBusy = ref(false)
  const lastSnapshotSync = shallowRef<LibraryGovernanceSnapshotSyncResult | null>(null)

  let pollTimer: ReturnType<typeof setInterval> | null = null
  let cueSplitPollTimer: ReturnType<typeof setInterval> | null = null
  let artworkBatchPollTimer: ReturnType<typeof setInterval> | null = null
  let lyricsBatchPollTimer: ReturnType<typeof setInterval> | null = null
  let lrcWarmRefreshTimer: ReturnType<typeof setTimeout> | null = null
  let lrcWarmLastPendingDirs = -1
  let lrcWarmStallPolls = 0

  function stopLrcWarmRefresh(): void {
    if (lrcWarmRefreshTimer !== null) {
      clearTimeout(lrcWarmRefreshTimer)
      lrcWarmRefreshTimer = null
    }
    lrcWarmLastPendingDirs = -1
    lrcWarmStallPolls = 0
  }

  function scheduleLrcWarmRefresh(): void {
    if (lrcWarmRefreshTimer !== null || !options.api) return
    lrcWarmRefreshTimer = setTimeout(async () => {
      lrcWarmRefreshTimer = null
      if (!options.api) return
      try {
        const rep = await options.api.getHealth({ refresh: false })
        health.value = rep
        const pending = rep.lyricsLrcScanPendingDirs ?? 0
        if (pending <= 0) {
          stopLrcWarmRefresh()
          return
        }
        if (pending === lrcWarmLastPendingDirs) {
          lrcWarmStallPolls += 1
        } else {
          lrcWarmLastPendingDirs = pending
          lrcWarmStallPolls = 0
        }
        // 播放让行或暂停导致待扫目录连续 3 轮无变化时停止空轮询，待下次打开页面再刷新
        if (lrcWarmStallPolls < 3) {
          scheduleLrcWarmRefresh()
        }
      } catch {
        // non-fatal
      }
    }, 10_000)
  }

  function stopArtworkBatchPolling(): void {
    if (artworkBatchPollTimer !== null) {
      clearInterval(artworkBatchPollTimer)
      artworkBatchPollTimer = null
    }
  }

  function ensureArtworkBatchPolling(): void {
    if (artworkBatchPollTimer !== null || !options.api) return
    artworkBatchPollTimer = setInterval(async () => {
      if (!options.api) { stopArtworkBatchPolling(); return }
      try {
        const status = await options.api.getArtworkBatchStatus()
        artworkBatchJob.value = status
        if (status.state !== 'running') {
          stopArtworkBatchPolling()
          if (status.state === 'completed') {
            actionNotice.value = `批量自动补齐封面完成：成功写入 ${status.appliedCount} 张（本机提取 ${status.localExtractedCount} / 在线高置信 ${status.onlineMatchedCount}），低置信跳过 ${status.skippedLowConfidence} 张。`
          } else if (status.state === 'stopped') {
            actionNotice.value = `已暂停批量补图：本次已写入 ${status.appliedCount} 张封面。`
          }
          void loadHealth(true)
          if (status.appliedCount > 0) options.onMutated?.('artwork')
        }
      } catch {
        stopArtworkBatchPolling()
      }
    }, 1500)
  }

  function stopLyricsBatchPolling(): void {
    if (lyricsBatchPollTimer !== null) {
      clearInterval(lyricsBatchPollTimer)
      lyricsBatchPollTimer = null
    }
  }

  function ensureLyricsBatchPolling(): void {
    if (lyricsBatchPollTimer !== null || !options.api) return
    lyricsBatchPollTimer = setInterval(async () => {
      if (!options.api) { stopLyricsBatchPolling(); return }
      try {
        const status = await options.api.getLyricsBatchStatus()
        lyricsBatchJob.value = status
        if (status.state !== 'running') {
          stopLyricsBatchPolling()
          if (status.state === 'completed') {
            actionNotice.value = `批量同步歌词补齐完成：已写入 ${status.writtenCount} 首同步歌词，跳过 ${status.skippedCount} 首${status.failedCount > 0 ? `，失败 ${status.failedCount} 首` : ''}。`
          } else if (status.state === 'stopped') {
            actionNotice.value = `已暂停批量补齐歌词：本次已写入 ${status.writtenCount} 首同步歌词。`
          } else if (status.state === 'error') {
            actionError.value = status.error || '批量补齐歌词遇到错误'
          }
          void loadHealth(true)
          if (status.writtenCount > 0) options.onMutated?.('lyrics')
        }
      } catch {
        stopLyricsBatchPolling()
      }
    }, 1500)
  }

  function stopCueSplitPolling(): void {
    if (cueSplitPollTimer !== null) {
      clearInterval(cueSplitPollTimer)
      cueSplitPollTimer = null
    }
  }

  function ensureCueSplitPolling(): void {
    if (cueSplitPollTimer !== null || !options.api) return
    cueSplitPollTimer = setInterval(async () => {
      if (!options.api) { stopCueSplitPolling(); return }
      try {
        const status = await options.api.getCueSplitBatchStatus()
        cueSplitJob.value = status
        if (status.state !== 'running') {
          stopCueSplitPolling()
          if (status.state === 'completed') {
            if (status.failedDiscs > 0 && status.succeededDiscs === 0) {
              actionError.value = `批量分轨未能完成（失败 ${status.failedDiscs} 张）：${status.error || '请单张预览确认 CUE 与音频格式'}`
            } else if (status.failedDiscs > 0) {
              actionNotice.value = `批量无损分轨完成：成功 ${status.succeededDiscs} 张（生成 ${status.createdTracksTotal} 首），另有 ${status.failedDiscs} 张失败（${status.error || '请单张排查'}）。`
            } else {
              actionNotice.value = `批量无损分轨完成：成功 ${status.succeededDiscs} 张专辑、共生成 ${status.createdTracksTotal} 首单曲，原整轨已保留并标记为录音母带。`
            }
          } else if (status.state === 'stopped') {
            actionNotice.value = `已暂停批量无损分轨：已完成 ${status.succeededDiscs} 张专辑（生成 ${status.createdTracksTotal} 首单曲）。`
          }
          void loadHealth(true)
          options.onMutated?.()
        }
      } catch {
        stopCueSplitPolling()
      }
    }, 1500)
  }

  function stopDurationPolling(): void {
    if (pollTimer !== null) {
      clearInterval(pollTimer)
      pollTimer = null
    }
  }

  function ensureDurationPolling(): void {
    if (pollTimer !== null || !options.api) return
    pollTimer = setInterval(async () => {
      if (!options.api) { stopDurationPolling(); return }
      try {
        const status = await options.api.getDurationScanStatus()
        durationJob.value = status
        if (health.value) {
          health.value = {
            ...health.value,
            durationResolvedCount: status.cachedCount,
            durationMissingCount: Math.max(0, status.totalTracks - status.cachedCount),
            durationJob: status,
          }
        }
        if (status.state !== 'running') {
          stopDurationPolling()
          void loadHealth(true)
          options.onMutated?.()
        }
      } catch {
        stopDurationPolling()
      }
    }, 1500)
  }

  async function loadHealth(refresh = false): Promise<void> {
    if (!options.api) {
      healthError.value = '当前版本尚未连接本地曲库治理服务'
      return
    }
    healthLoading.value = true
    healthError.value = ''
    try {
      const report = await options.api.getHealth({ refresh })
      health.value = report
      durationJob.value = report.durationJob
      if (report.artworkBatchJob) {
        artworkBatchJob.value = report.artworkBatchJob
        if (report.artworkBatchJob.state === 'running') ensureArtworkBatchPolling()
      }
      if (report.lyricsBatchJob) {
        lyricsBatchJob.value = report.lyricsBatchJob
        if (report.lyricsBatchJob.state === 'running') ensureLyricsBatchPolling()
      }
      if (report.genreEnrichJob) {
        onlineGenreEnrichJob.value = report.genreEnrichJob
        if (report.genreEnrichJob.state === 'running') ensureGenreEnrichPolling()
      }
      if (report.sacdExtractJob) {
        sacdExtractJob.value = report.sacdExtractJob
        sacdExtractAvailable.value = report.sacdExtractJob.sacdExtractAvailable
        sacdExtractBinaryPath.value = report.sacdExtractJob.sacdExtractBinaryPath ?? ''
        if (report.sacdExtractJob.state === 'running') ensureSacdExtractPolling()
      }
      if (report.durationJob.state === 'running') {
        ensureDurationPolling()
      }
      if ((report.lyricsLrcScanPendingDirs ?? 0) > 0) {
        scheduleLrcWarmRefresh()
      } else {
        stopLrcWarmRefresh()
      }
      // 首次进入若当前选中的桶为空，自动切到第一个待治理桶
      if (!issuePage.value) {
        const preferredOrder: LibraryGovernanceBucket[] = [
          'overlapping-roots',
          'whole-disc-with-splits',
          'mojibake',
          'artist-aliases',
          'missing-metadata',
          'edition-badges',
          'missing-artwork',
          'standalone-whole-disc',
          'rejected-files',
        ]
        const firstWithItems = preferredOrder.find(b => {
          if (b === 'overlapping-roots') return report.overlappingRootsCount > 0
          if (b === 'whole-disc-with-splits') return report.wholeDiscWithSplitsTotal > report.wholeDiscMarkedCount
          if (b === 'mojibake') return report.mojibakePendingCount > 0
          if (b === 'artist-aliases') return report.artistAliasPendingCount > 0
          if (b === 'missing-metadata') return report.inferableMissingMetadataCount > 0
          if (b === 'edition-badges') return report.editionPendingCount > 0
          if (b === 'missing-artwork') return report.artworkMissingCount > 0
          if (b === 'standalone-whole-disc') return report.standaloneWholeDiscCount > 0
          return report.rejectedFilesCount > 0
        })
        if (firstWithItems) activeBucket.value = firstWithItems
      }
      await loadIssues(activeBucket.value, 0, issueQuery.value)
      if (activeBucket.value === 'multi-editions') {
        await loadMultiEditions(0, multiEditionQuery.value)
      }
    } catch (err) {
      healthError.value = err instanceof Error ? err.message : '曲库体检加载失败'
    } finally {
      healthLoading.value = false
    }
  }

  async function loadIssues(bucket: LibraryGovernanceBucket, offset = 0, query = ''): Promise<void> {
    if (!options.api) return
    issueLoading.value = true
    try {
      const page = await options.api.listIssues({
        bucket,
        offset,
        limit: 50,
        ...(query.trim() ? { query: query.trim() } : {}),
      })
      if (offset > 0 && issuePage.value && issuePage.value.bucket === bucket) {
        issuePage.value = {
          ...page,
          items: [...issuePage.value.items, ...page.items],
        }
      } else {
        issuePage.value = page
      }
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '读取问题列表失败'
    } finally {
      issueLoading.value = false
    }
  }

  function selectBucket(bucket: LibraryGovernanceBucket): void {
    activeBucket.value = bucket
    issueQuery.value = ''
    if (bucket === 'multi-editions') {
      multiEditionQuery.value = ''
      void loadMultiEditions(0, '')
    }
    if (bucket === 'sacd-iso-masters') {
      void loadSacdMasters('')
    }
    void loadIssues(bucket, 0, '')
  }

  function searchIssues(query: string): void {
    issueQuery.value = query
    if (activeBucket.value === 'multi-editions') {
      multiEditionQuery.value = query
      void loadMultiEditions(0, query)
    }
    if (activeBucket.value === 'sacd-iso-masters') {
      void loadSacdMasters(query)
    }
    void loadIssues(activeBucket.value, 0, query)
  }

  function loadMoreIssues(): void {
    const page = issuePage.value
    if (!page || !page.hasMore || issueLoading.value) return
    void loadIssues(page.bucket, page.items.length, issueQuery.value)
  }

  async function openPreview(kind: LibraryGovernanceFixKind): Promise<void> {
    if (!options.api) return
    previewLoading.value = true
    actionError.value = ''
    try {
      preview.value = await options.api.previewFix({ kind, limit: 50 })
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '预览修复失败'
    } finally {
      previewLoading.value = false
    }
  }

  function closePreview(): void {
    preview.value = null
  }

  async function confirmApplyFix(kind: LibraryGovernanceFixKind, trackIds?: readonly string[]): Promise<void> {
    if (!options.api || applyingFix.value) return
    applyingFix.value = true
    actionError.value = ''
    actionNotice.value = ''
    try {
      const receipt = await options.api.applyFix({
        kind,
        ...(trackIds && trackIds.length > 0 ? { trackIds } : {}),
      })
      preview.value = null
      actionNotice.value = `已完成「${receipt.title}」，共治理 ${receipt.affectedCount.toLocaleString()} 条记录（已写入独立治理库，支持一键撤回）。`
      await loadHealth(true)
      options.onMutated?.()
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '应用治理失败'
    } finally {
      applyingFix.value = false
    }
  }

  async function undoBatch(batchId: string): Promise<void> {
    if (!options.api || undoingBatchId.value) return
    undoingBatchId.value = batchId
    actionError.value = ''
    actionNotice.value = ''
    try {
      const res = await options.api.undoBatch({ batchId })
      actionNotice.value =
        (res.preservedConflictCount ?? 0) > 0
          ? `已撤回批次，恢复 ${res.revertedCount.toLocaleString()} 条，保留 ${res.preservedConflictCount!.toLocaleString()} 条后续人工编辑。`
          : `已撤回批次，共恢复 ${res.revertedCount.toLocaleString()} 条记录。`
      await loadHealth(true)
      options.onMutated?.()
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '撤回批次失败'
    } finally {
      undoingBatchId.value = ''
    }
  }

  async function startDurationScan(): Promise<void> {
    if (!options.api) return
    actionError.value = ''
    try {
      const status = await options.api.startDurationScan()
      durationJob.value = status
      if (status.state === 'running') {
        ensureDurationPolling()
      } else {
        await loadHealth(true)
      }
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '启动时长扫描失败'
    }
  }

  async function stopDurationScan(): Promise<void> {
    if (!options.api) return
    try {
      const status = await options.api.stopDurationScan()
      durationJob.value = status
      stopDurationPolling()
      await loadHealth(true)
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '暂停时长扫描失败'
    }
  }

  async function loadArtistAliases(): Promise<void> {
    if (!options.api) return
    aliasesLoading.value = true
    try {
      const res = await options.api.listArtistAliases()
      artistAliases.value = res.rules
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '读取艺人别名规则失败'
    } finally {
      aliasesLoading.value = false
    }
  }

  async function addArtistAlias(aliasDisplay: string, canonicalName: string): Promise<boolean> {
    if (!options.api) return false
    actionError.value = ''
    try {
      await options.api.upsertArtistAlias({ aliasDisplay, canonicalName })
      actionNotice.value = `已保存艺人合并规则：「${aliasDisplay}」→「${canonicalName}」`
      await loadArtistAliases()
      await loadHealth(true)
      return true
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '保存别名规则失败'
      return false
    }
  }

  async function removeArtistAlias(aliasKey: string): Promise<void> {
    if (!options.api) return
    actionError.value = ''
    try {
      await options.api.deleteArtistAlias({ aliasKey })
      await loadArtistAliases()
      await loadHealth(true)
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '删除别名规则失败'
    }
  }

  function removeCompletedTrackIssueOptimistically(
    trackId: string,
    bucket?: 'standalone-whole-disc' | 'uncued-whole-disc' | 'whole-disc-with-splits',
  ): void {
    const page = issuePage.value
    if (page && (!bucket || page.bucket === bucket)) {
      const nextItems = page.items.filter(item => item.trackId !== trackId)
      if (nextItems.length !== page.items.length) {
        const removed = page.items.length - nextItems.length
        issuePage.value = {
          ...page,
          total: Math.max(0, page.total - removed),
          items: nextItems,
        }
      }
    }
    if (health.value && bucket) {
      if (bucket === 'uncued-whole-disc' && health.value.uncuedWholeDiscCount > 0) {
        health.value = { ...health.value, uncuedWholeDiscCount: health.value.uncuedWholeDiscCount - 1 }
      } else if (bucket === 'standalone-whole-disc' && health.value.standaloneWholeDiscCount > 0) {
        health.value = { ...health.value, standaloneWholeDiscCount: health.value.standaloneWholeDiscCount - 1 }
      }
    }
  }

  async function toggleTrackRole(item: LibraryGovernanceIssueItem): Promise<void> {
    if (!options.api || !item.trackId) return
    const nextRole = item.role === 'whole_disc_master' ? 'playable_track' : 'whole_disc_master'
    actionError.value = ''
    try {
      await options.api.setTrackRole({ trackId: item.trackId, role: nextRole })
      if (nextRole === 'whole_disc_master' && (item.bucket === 'uncued-whole-disc' || item.bucket === 'standalone-whole-disc')) {
        removeCompletedTrackIssueOptimistically(item.trackId, item.bucket)
      }
      actionNotice.value = nextRole === 'whole_disc_master'
        ? `已将「${item.title || item.relativePath}」标记为整轨母带（保留供录音模块，不混入日常推荐）。`
        : `已将「${item.title || item.relativePath}」恢复为日常单曲。`
      await loadHealth(true)
      options.onMutated?.()
    } catch (err) {
      actionError.value = formatGovernanceError(err, '更新轨目角色失败')
    }
  }

  // 搜索可能在关窗、换发行或重新提交后才返回。只有当前请求可发布结果。
  let coverSession = 0, coverQuery = 0, lyricsQuery = 0
  async function openCoverPicker(item: LibraryGovernanceIssueItem): Promise<void> {
    if (coverApplyingUrl.value) return
    const session = ++coverSession
    ++coverQuery
    coverSearching.value = false
    syncCover.value = false
    coverTarget.value = item
    coverOverwriteExisting.value = item.bucket !== 'missing-artwork'
    const defaultQuery = cleanFolderSearchGuess(item.relativePath, item.artist, item.album)
      || [item.artist, item.album].filter(Boolean).join(' ').trim()
      || item.relativePath.split('/').filter(Boolean).slice(-2).join(' ')
    coverSearchQuery.value = defaultQuery
    coverCandidates.value = []
    localCoverCandidates.value = []
    const tasks: Promise<unknown>[] = []
    if (options.api && item.rootId) {
      tasks.push(
        options.api.listLocalCoverCandidates({ rootId: item.rootId, relativeDir: item.relativePath })
          .then(res => { if (session === coverSession) localCoverCandidates.value = res.candidates })
          .catch(() => { if (session === coverSession) localCoverCandidates.value = [] }),
      )
    }
    if (defaultQuery) {
      tasks.push(searchCovers(defaultQuery))
    }
    await Promise.all(tasks)
  }

  function closeCoverPicker(): void {
    if (coverApplyingUrl.value) return
    ++coverSession
    ++coverQuery
    coverSearching.value = false
    coverTarget.value = null
    coverCandidates.value = []
    localCoverCandidates.value = []
  }

  async function searchCovers(customQuery?: string): Promise<void> {
    if (!options.api) return
    const q = (customQuery ?? coverSearchQuery.value).trim()
    if (!q) return
    if (!coverTarget.value || coverApplyingUrl.value) return
    const query = ++coverQuery
    coverCandidates.value = []
    coverSearching.value = true
    actionError.value = ''
    try {
      const res = await options.api.searchAlbumCovers({
        query: q,
        ...(coverTarget.value?.artist ? { artist: coverTarget.value.artist } : {}),
        ...(coverTarget.value?.album ? { album: coverTarget.value.album } : {}),
      })
      if (query === coverQuery) coverCandidates.value = res.candidates
    } catch (err) {
      if (query !== coverQuery) return
      actionError.value = err instanceof Error ? err.message : '搜索专辑封面失败'
    } finally {
      if (query === coverQuery) coverSearching.value = false
    }
  }

  async function applyCover(candidate: LibraryGovernanceCoverCandidate): Promise<void> {
    if (!options.api || coverApplyingUrl.value || !coverTarget.value?.rootId) return
    if (![...coverCandidates.value, ...localCoverCandidates.value].some(item =>
      item.id === candidate.id && item.imageUrl === candidate.imageUrl && item.localFilePath === candidate.localFilePath)) return
    const key = artworkIssueAlbumKey(coverTarget.value)
    coverApplyingUrl.value = candidate.id || candidate.imageUrl
    actionError.value = ''
    actionNotice.value = ''
    try {
      const isLocal = candidate.source === 'local-folder' || candidate.source === 'embedded'
      const res = isLocal
        ? await options.api.applyLocalAlbumCover({
          rootId: coverTarget.value.rootId,
          relativeDir: coverTarget.value.relativePath,
          ...(candidate.localFilePath ? { localFilePath: candidate.localFilePath } : { bytesBase64: candidate.imageUrl }),
          sourceLabel: candidate.sourceLabel,
          overwriteExisting: coverOverwriteExisting.value,
        })
        : await options.api.applyAlbumCover({
          rootId: coverTarget.value.rootId,
          relativeDir: coverTarget.value.relativePath,
          imageUrl: candidate.imageUrl,
          sourceLabel: candidate.sourceLabel,
          overwriteExisting: coverOverwriteExisting.value,
        })
      if (!res.applied) throw new Error('未能确认封面')
      if (syncCover.value) await syncManual({action:'write',field:'cover',rootId:coverTarget.value.rootId,
        relativeDir:coverTarget.value.relativePath,confirmed:true})
      actionNotice.value = syncCover.value ? saveAndSync : savePrivateOnly
      coverApplyingUrl.value = ''
      closeCoverPicker()
      await afterManualSave('artwork',key)
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '写入封面失败'
    } finally {
      coverApplyingUrl.value = ''
    }
  }

  async function applyCustomLocalCover(payload: { bytesBase64?: string; imageUrl?: string; sourceLabel?: string }): Promise<void> {
    if (!options.api || coverApplyingUrl.value || !coverTarget.value?.rootId) return
    const key = artworkIssueAlbumKey(coverTarget.value)
    coverApplyingUrl.value = '__custom__'
    actionError.value = ''
    actionNotice.value = ''
    try {
      const res = await options.api.applyLocalAlbumCover({
        rootId: coverTarget.value.rootId,
        relativeDir: coverTarget.value.relativePath,
        ...(payload.bytesBase64 ? { bytesBase64: payload.bytesBase64 } : {}),
        ...(payload.imageUrl ? { imageUrl: payload.imageUrl } : {}),
        sourceLabel: payload.sourceLabel || '手动导入封面',
        overwriteExisting: coverOverwriteExisting.value,
      })
      if (!res.applied) throw new Error('未能确认封面')
      if (syncCover.value) await syncManual({action:'write',field:'cover',rootId:coverTarget.value.rootId,
        relativeDir:coverTarget.value.relativePath,confirmed:true})
      actionNotice.value = syncCover.value ? saveAndSync : savePrivateOnly
      coverApplyingUrl.value = ''
      closeCoverPicker()
      await afterManualSave('artwork',key)
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '写入自定义封面失败'
    } finally {
      coverApplyingUrl.value = ''
    }
  }

  async function startArtworkBatch(bucket: 'missing-artwork' | 'low-res-artwork' | 'non-square-artwork' = 'missing-artwork'): Promise<void> {
    if (!options.api) return
    actionError.value = ''
    actionNotice.value = ''
    try {
      const status = await options.api.startArtworkBatch({
        bucket,
        overwriteExisting: bucket !== 'missing-artwork',
      })
      artworkBatchJob.value = status
      if (status.state === 'running') {
        ensureArtworkBatchPolling()
      } else {
        actionNotice.value = '当前分类下没有可自动补齐封面的专辑。'
      }
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '启动批量补图失败'
    }
  }

  async function stopArtworkBatch(): Promise<void> {
    if (!options.api) return
    try {
      const status = await options.api.stopArtworkBatch()
      artworkBatchJob.value = status
      stopArtworkBatchPolling()
      await loadHealth(true)
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '暂停批量补图失败'
    }
  }

  async function openCueSplitPreview(item: LibraryGovernanceIssueItem): Promise<void> {
    if (!options.api || !item.trackId) return
    cueSplitPreviewLoading.value = true
    cueSplitMarkAsMaster.value = true
    actionError.value = ''
    try {
      cueSplitPreview.value = await options.api.previewCueSplit({ trackId: item.trackId })
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '读取 CUE 分轨预览失败'
    } finally {
      cueSplitPreviewLoading.value = false
    }
  }

  function closeCueSplitPreview(): void {
    if (cueSplittingTrackId.value) return
    cueSplitPreview.value = null
  }

  async function confirmCueSplit(): Promise<void> {
    if (!options.api || !cueSplitPreview.value || cueSplittingTrackId.value) return
    const targetTrackId = cueSplitPreview.value.trackId
    const albumName = cueSplitPreview.value.album
    cueSplittingTrackId.value = targetTrackId
    actionError.value = ''
    actionNotice.value = ''
    try {
      const receipt = await options.api.splitWholeDisc({
        trackId: targetTrackId,
        markAsMaster: cueSplitMarkAsMaster.value,
      })
      cueSplitPreview.value = null
      if (receipt.markedAsMaster) {
        removeCompletedTrackIssueOptimistically(targetTrackId, 'standalone-whole-disc')
      }
      const createdMsg = receipt.createdFiles.length > 0
        ? `新生成 ${receipt.createdFiles.length} 首 ${receipt.outputFormat}`
        : `目标目录已有全部 ${receipt.skippedExisting.length} 首分轨`
      const masterMsg = receipt.markedAsMaster ? '，并已将原整轨自动标记为「整轨母带」（保留供录音模块）' : ''
      const scanHint = receipt.createdFiles.length > 0 ? '；新分轨已落盘，点击右上角「扫描新歌」即可入库显示' : ''
      actionNotice.value = `「${albumName}」无损分轨完成：${createdMsg}${masterMsg}${scanHint}。`
      await loadHealth(true)
      options.onMutated?.()
    } catch (err) {
      actionError.value = formatGovernanceError(err, '无损分轨执行失败')
    } finally {
      cueSplittingTrackId.value = ''
    }
  }

  async function startCueSplitBatch(): Promise<void> {
    if (!options.api) return
    actionError.value = ''
    actionNotice.value = ''
    try {
      const status = await options.api.startCueSplitBatch({ markAsMaster: true })
      cueSplitJob.value = status
      if (status.state === 'running') {
        ensureCueSplitPolling()
      } else if (status.totalDiscs === 0) {
        actionNotice.value = '当前没有待分轨的纯整轨专辑（已分轨的整轨均已归类为录音母带）。'
        void loadHealth(true)
      } else if (status.failedDiscs > 0 && status.succeededDiscs === 0) {
        actionError.value = `批量分轨未能完成（失败 ${status.failedDiscs} 张）：${status.error || '请单张预览确认'}`
        void loadHealth(true)
      } else {
        actionNotice.value = `批量无损分轨完成：成功 ${status.succeededDiscs} 张专辑、共生成 ${status.createdTracksTotal} 首单曲。`
        void loadHealth(true)
      }
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '启动批量分轨失败'
    }
  }

  async function stopCueSplitBatch(): Promise<void> {
    if (!options.api) return
    try {
      const status = await options.api.stopCueSplitBatch()
      cueSplitJob.value = status
      stopCueSplitPolling()
      await loadHealth(true)
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '暂停批量分轨失败'
    }
  }

  function cleanFolderSearchGuess(relativePath: string, artist?: string, album?: string): string {
    const cleanChunk = (s: string) => s
      .replace(/[[【(（][^[\]】()（）]*[\]】)）]/gu, ' ')
      .replace(/\.-\./gu, ' ')
      .replace(/(?:^|[\s._\-])(?:19[5-9]\d|20[0-2]\d)(?:[\s._\-]+|$)/gu, ' ')
      .replace(/(?:^|[\s._\-])(?:cd\s*\d+|disc\s*\d+|\d+\s*cd|hqcd[Ⅱ2]?|hq[Ⅱ2]|sacd|dsd\d*|k2hd|xrcd\d*|lpcd\d*|wav|flac|ape|hi-?res|24-?\d{2,3}|头版限量编号|限量版|纪念版|香港首版|台湾首版|港首版|粤语版|国语版|引进版|ep)(?=$|[\s._\-])/giu, ' ')
      .replace(/《|》/gu, ' ')
      .replace(/[\s._\-]+/gu, ' ')
      .trim()
    const cleanArtist = artist ? cleanChunk(artist) : ''
    let cleanAlbum = album ? cleanChunk(album) : ''
    if (/^(?:bonus\s*cd|bonus\s*disc|cd\s*\d+|disc\s*\d+|cdimage|image)$/iu.test(cleanAlbum)) {
      cleanAlbum = ''
    }
    if (cleanArtist && cleanAlbum.toLowerCase().startsWith(cleanArtist.toLowerCase())) {
      const stripped = cleanAlbum.slice(cleanArtist.length).trim()
      if (stripped.length >= 1) cleanAlbum = stripped
    }
    const fromMeta = cleanArtist && cleanAlbum ? `${cleanArtist} ${cleanAlbum}`.trim() : ''
    if (fromMeta) return fromMeta
    const parts = relativePath.split('/').filter(Boolean)
    const dirParts = parts.filter(p => !/^(?:cd\s*\d+|disc\s*\d+|wav|flac|ape|bonus\s*cd|bonus\s*disc)$/iu.test(p) && !/\.(?:wav|flac|ape|mp3|dsf|dff)$/iu.test(p))
    const picked = dirParts.slice(-2).map(cleanChunk).filter(Boolean)
    const fromDir = [...new Set(picked)].join(' ').trim()
    return fromDir || [cleanArtist, cleanAlbum].filter(Boolean).join(' ').trim()
  }

  async function searchOnlineAlbums(query: string): Promise<void> {
    if (!options.api || !query.trim()) return
    onlineAlbumsLoading.value = true
    actionError.value = ''
    try {
      const res = await options.api.searchOnlineAlbums({ query: query.trim() })
      onlineAlbums.value = res.candidates
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '搜索在线专辑曲目表失败'
    } finally {
      onlineAlbumsLoading.value = false
    }
  }

  async function openVirtualCueWizard(item: LibraryGovernanceIssueItem): Promise<void> {
    virtualCueTarget.value = item
    virtualCuePlan.value = null
    virtualCueWriteFile.value = true
    virtualCueMarkMaster.value = true
    onlineAlbums.value = []
    const guess = cleanFolderSearchGuess(item.relativePath, item.artist, item.album)
    virtualCueSearchQuery.value = guess
    if (guess) {
      await searchOnlineAlbums(guess)
    }
  }

  function closeVirtualCueWizard(): void {
    if (virtualCueApplying.value) return
    virtualCueTarget.value = null
    virtualCuePlan.value = null
    onlineAlbums.value = []
  }

  async function selectVirtualCueAlbum(album: LibraryGovernanceOnlineAlbumCandidate): Promise<void> {
    if (!options.api || !virtualCueTarget.value?.trackId) return
    virtualCueBuilding.value = true
    actionError.value = ''
    try {
      virtualCuePlan.value = await options.api.buildVirtualCue({
        trackId: virtualCueTarget.value.trackId,
        album,
      })
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '扫描静音谷底并生成虚拟 CUE 失败'
    } finally {
      virtualCueBuilding.value = false
    }
  }

  async function confirmVirtualCueSplit(editedTracks: readonly { trackNumber: number; title: string; artist: string; startMs: number; endMs?: number }[]): Promise<void> {
    if (!options.api || !virtualCuePlan.value || virtualCueApplying.value) return
    virtualCueApplying.value = true
    actionError.value = ''
    actionNotice.value = ''
    try {
      const plan = virtualCuePlan.value
      const receipt = await options.api.applyVirtualCueSplit({
        trackId: plan.trackId,
        album: plan.album,
        artist: plan.artist,
        ...(plan.year !== undefined ? { year: plan.year } : {}),
        writeCueFile: virtualCueWriteFile.value,
        markAsMaster: virtualCueMarkMaster.value,
        tracks: editedTracks,
      })
      virtualCueTarget.value = null
      virtualCuePlan.value = null
      if (receipt.markedAsMaster) {
        removeCompletedTrackIssueOptimistically(plan.trackId, 'uncued-whole-disc')
      }
      const createdMsg = receipt.createdFiles.length > 0
        ? `生成 ${receipt.createdFiles.length} 首 ${receipt.outputFormat}`
        : `目标目录已有全部 ${receipt.skippedExisting.length} 首分轨`
      const cueNote = receipt.cueFilePath ? '，并已落盘标准 .cue 文件' : ''
      const masterNote = receipt.markedAsMaster ? '，原整轨已自动标为录音母带' : ''
      const scanHint = receipt.createdFiles.length > 0 ? '；新分轨已落盘，点击右上角「扫描新歌」即可入库显示' : ''
      actionNotice.value = `虚拟 CUE 无损分轨完成：${createdMsg}${cueNote}${masterNote}${scanHint}。`
      await loadHealth(true)
      options.onMutated?.()
    } catch (err) {
      actionError.value = formatGovernanceError(err, '虚拟 CUE 分轨失败')
    } finally {
      virtualCueApplying.value = false
    }
  }

  async function buildSilenceOnlyVirtualCue(): Promise<void> {
    if (!options.api || !virtualCueTarget.value?.trackId) return
    virtualCueBuilding.value = true
    actionError.value = ''
    try {
      virtualCuePlan.value = await options.api.buildSilenceOnlyVirtualCue({
        trackId: virtualCueTarget.value.trackId,
      })
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '纯静音谷底扫描失败'
    } finally {
      virtualCueBuilding.value = false
    }
  }

  async function openFolderAlignModal(item: LibraryGovernanceIssueItem): Promise<void> {
    if (!item.rootId) return
    const idx = item.relativePath.lastIndexOf('/')
    const relativeDir = item.bucket === 'generic-track-names'
      ? item.relativePath
      : (idx >= 0 ? item.relativePath.slice(0, idx) : '')
    folderAlignTarget.value = {
      rootId: item.rootId,
      relativeDir,
      label: relativeDir || item.relativePath,
    }
    folderAlignPreview.value = null
    folderAlignSelectedAlbum.value = null
    onlineAlbums.value = []
    const guess = cleanFolderSearchGuess(item.relativePath, item.artist ?? item.proposedArtist, item.album ?? item.proposedAlbum)
    folderAlignSearchQuery.value = guess
    if (guess) {
      await searchOnlineAlbums(guess)
    }
  }

  function closeFolderAlignModal(): void {
    if (folderAlignApplying.value) return
    folderAlignTarget.value = null
    folderAlignPreview.value = null
    folderAlignSelectedAlbum.value = null
    onlineAlbums.value = []
  }

  async function selectFolderAlignAlbum(album: LibraryGovernanceOnlineAlbumCandidate): Promise<void> {
    if (!options.api || !folderAlignTarget.value) return
    folderAlignLoading.value = true
    folderAlignSelectedAlbum.value = album
    actionError.value = ''
    try {
      folderAlignPreview.value = await options.api.previewFolderAlign({
        rootId: folderAlignTarget.value.rootId,
        relativeDir: folderAlignTarget.value.relativeDir,
        album,
      })
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '目录曲目对齐预览失败'
    } finally {
      folderAlignLoading.value = false
    }
  }

  async function confirmFolderAlign(): Promise<void> {
    if (!options.api || !folderAlignTarget.value || !folderAlignSelectedAlbum.value || folderAlignApplying.value) return
    folderAlignApplying.value = true
    actionError.value = ''
    actionNotice.value = ''
    try {
      const receipt = await options.api.applyFolderAlign({
        rootId: folderAlignTarget.value.rootId,
        relativeDir: folderAlignTarget.value.relativeDir,
        album: folderAlignSelectedAlbum.value,
      })
      folderAlignTarget.value = null
      folderAlignPreview.value = null
      folderAlignSelectedAlbum.value = null
      actionNotice.value = `已完成「${receipt.title}」，对齐补全 ${receipt.affectedCount} 首曲目标签（支持一键撤回）。`
      await loadHealth(true)
      options.onMutated?.()
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '应用目录曲目对齐失败'
    } finally {
      folderAlignApplying.value = false
    }
  }

  async function revealInFinder(item: { rootId?: string; relativePath?: string }): Promise<void> {
    if (!options.api || !item.rootId || !item.relativePath) return
    actionError.value = ''
    try {
      const res = await options.api.revealInFinder({ rootId: item.rootId, relativePath: item.relativePath })
      if (!res.revealed) {
        actionError.value = `磁盘路径当前不可访问（请确认硬盘或 NAS 已挂载）：${res.fullPath}`
      }
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '无法在 Finder 中定位该文件'
    }
  }

  function openManualEdit(item: LibraryGovernanceIssueItem): void {
    if (!item.trackId) return
    actionError.value = ''
    syncTags.value = false
    manualEditTarget.value = item
  }

  function closeManualEdit(): void {
    if (manualEditSaving.value) return
    manualEditTarget.value = null
  }

  async function saveManualEdit(payload: {
    trackId: string
    albumTrackIds?: readonly string[]
    title?: string
    artist?: string
    album?: string
    year?: number | null
    editionLabel?: string | null
    primaryGenre?: string
    role?: LibraryGovernanceTrackRole
  }): Promise<void> {
    if (!options.api || manualEditSaving.value) return
    manualEditSaving.value = true
    actionError.value = ''
    actionNotice.value = ''
    try {
      const receipt = await options.api.updateTrackMetadata(payload)
      if(syncTags.value)await syncManual({action:'write',field:'tags',trackId:payload.trackId,confirmed:true})
      manualEditTarget.value = null
      actionNotice.value = receipt.affectedCount ? (syncTags.value?saveAndSync:savePrivateOnly) : '未修改任何字段'
      await afterManualSave()
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '保存手工标签失败'
    } finally {
      manualEditSaving.value = false
    }
  }

  async function loadMultiEditions(offset = 0, query = ''): Promise<void> {
    if (!options.api) return
    multiEditionLoading.value = true
    try {
      const page = await options.api.listMultiEditionGroups({
        ...(query.trim() ? { query: query.trim() } : {}),
        offset,
        limit: 30,
      })
      if (offset > 0 && multiEditionPage.value) {
        multiEditionPage.value = {
          ...page,
          items: [...multiEditionPage.value.items, ...page.items],
        }
      } else {
        multiEditionPage.value = page
      }
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '读取多版本专辑分组失败'
    } finally {
      multiEditionLoading.value = false
    }
  }

  function loadMoreMultiEditions(): void {
    const page = multiEditionPage.value
    if (!page || !page.hasMore || multiEditionLoading.value) return
    void loadMultiEditions(page.items.length, multiEditionQuery.value)
  }

  async function pinPrimaryEdition(groupKey: string, edition?: LibraryGovernanceMultiEditionItem, clear = false): Promise<void> {
    if (!options.api || pinningGroupKey.value) return
    pinningGroupKey.value = groupKey
    actionError.value = ''
    actionNotice.value = ''
    try {
      if (groupKey === '__AUTO_LOCK_ALL__') {
        const res = await options.api.setPrimaryEdition({ groupKey: '__AUTO_LOCK_ALL__' })
        actionNotice.value = res.pinnedRelativeDir || '已自动按最高音质锁定全部首选版本。'
      } else if (edition) {
        await options.api.setPrimaryEdition({
          groupKey,
          ...(clear ? { clear: true } : {
            rootId: edition.rootId,
            relativeDir: edition.relativeDir,
            ...(edition.editionLabel ? { editionLabel: edition.editionLabel } : {}),
          }),
        })
        actionNotice.value = clear
          ? '已取消该专辑的首选版本锁定，恢复按发烧音质规格自动优选。'
          : `已将「${edition.editionLabel || edition.primaryFormat}」锁定为首选版本（每日 35 首与 11 大纯本地频道将最优先推送此版本）。`
      }
      await loadMultiEditions(0, multiEditionQuery.value)
      await loadHealth(true)
      options.onMutated?.()
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '设置首选版本失败'
    } finally {
      pinningGroupKey.value = ''
    }
  }

  async function openLyricsModal(item: LibraryGovernanceIssueItem): Promise<void> {
    if (!item.trackId) return
    if (lyricsApplyingId.value) return
    syncLyrics.value = false
    lyricsTarget.value = item
    lyricsCandidates.value = []
    lyricsOverwriteExisting.value = item.id.startsWith('manual-lyrics:')
    actionError.value = ''
    const q = [item.artist, item.title].filter(Boolean).join(' ').trim()
    lyricsSearchQuery.value = q
    await searchLyrics()
  }

  function closeLyricsModal(): void {
    if (lyricsApplyingId.value) return
    ++lyricsQuery
    lyricsSearching.value = false
    lyricsTarget.value = null
    lyricsCandidates.value = []
  }

  async function searchLyrics(customQuery?: string): Promise<void> {
    if (!options.api || !lyricsTarget.value?.trackId) return
    if (lyricsApplyingId.value) return
    const query = ++lyricsQuery
    lyricsCandidates.value = []
    lyricsSearching.value = true
    actionError.value = ''
    try {
      const q = (customQuery ?? lyricsSearchQuery.value).trim()
      const res = await options.api.searchTrackLyrics({
        trackId: lyricsTarget.value.trackId,
        ...(q ? { query: q } : {}),
      })
      if (query === lyricsQuery) lyricsCandidates.value = res.candidates
    } catch (err) {
      if (query !== lyricsQuery) return
      actionError.value = err instanceof Error ? err.message : '检索同步歌词失败'
    } finally {
      if (query === lyricsQuery) lyricsSearching.value = false
    }
  }

  async function applyLyrics(candidate: LibraryGovernanceLyricsCandidate): Promise<void> {
    if (!options.api || !lyricsTarget.value?.trackId) return
    if (lyricsApplyingId.value || !lyricsCandidates.value.some(item => item.id === candidate.id && item.lrcText === candidate.lrcText)) return
    lyricsApplyingId.value = candidate.id
    actionError.value = ''
    actionNotice.value = ''
    try {
      const res = await options.api.applyTrackLyrics({
        trackId: lyricsTarget.value.trackId,
        lrcText: candidate.lrcText,
        overwriteExisting: lyricsOverwriteExisting.value,
      })
      if (!res.written) throw new Error('未能确认歌词')
      if(syncLyrics.value)await syncManual({action:'write',trackId:lyricsTarget.value.trackId,field:'lyrics',confirmed:true})
      actionNotice.value = syncLyrics.value ? saveAndSync : savePrivateOnly
      lyricsTarget.value = null
      lyricsCandidates.value = []
      await afterManualSave('lyrics')
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '写入歌词文件失败'
    } finally {
      lyricsApplyingId.value = ''
    }
  }

  async function startLyricsBatch(maxTracks = 20000): Promise<void> {
    if (!options.api) return
    actionError.value = ''
    actionNotice.value = ''
    try {
      const status = await options.api.startLyricsBatch({ maxTracks })
      lyricsBatchJob.value = status
      if (status.state === 'running') {
        ensureLyricsBatchPolling()
      } else if (status.state === 'error') {
        actionError.value = status.error || '启动批量补齐歌词失败'
      } else {
        actionNotice.value = '当前没有可直接补齐的曲目，未核对的目录会在后台继续检查。'
      }
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '启动批量补齐歌词失败'
    }
  }

  async function stopLyricsBatch(): Promise<void> {
    if (!options.api) return
    try {
      const status = await options.api.stopLyricsBatch()
      lyricsBatchJob.value = status
      stopLyricsBatchPolling()
      await loadHealth(true)
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '暂停批量补齐歌词失败'
    }
  }

  async function exportGovernanceSnapshot(rootId?: string): Promise<void> {
    if (!options.api || snapshotSyncBusy.value) return
    snapshotSyncBusy.value = true
    actionError.value = ''
    actionNotice.value = ''
    try {
      const res = await options.api.exportSnapshot(rootId ? { rootId } : {})
      lastSnapshotSync.value = res
      actionNotice.value = `已导出治理快照到共享盘：${res.filePath}（叠加层 ${res.overlaysCount.toLocaleString()} 条 · 时长 ${res.durationsCount.toLocaleString()} 条 · 别名 ${res.aliasesCount} 条 · 首选版 ${res.primaryEditionsCount} 组）。`
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '导出双机同步快照失败'
    } finally {
      snapshotSyncBusy.value = false
    }
  }

  async function importGovernanceSnapshot(rootId?: string): Promise<void> {
    if (!options.api || snapshotSyncBusy.value) return
    snapshotSyncBusy.value = true
    actionError.value = ''
    actionNotice.value = ''
    try {
      const res = await options.api.importSnapshot(rootId ? { rootId } : {})
      lastSnapshotSync.value = res
      actionNotice.value = `已从共享盘同步导入治理快照：匹配 ${res.matchedTracksCount?.toLocaleString() ?? res.overlaysCount.toLocaleString()} 首叠加层 · ${res.durationsCount.toLocaleString()} 条时长 · ${res.primaryEditionsCount} 组首选版（支持一键撤回）。`
      await loadHealth(true)
      options.onMutated?.()
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '导入双机同步快照失败'
    } finally {
      snapshotSyncBusy.value = false
    }
  }

  function stopGenreEnrichPolling(): void {
    if (genreEnrichTimer) { clearInterval(genreEnrichTimer); genreEnrichTimer = null }
  }

  function ensureGenreEnrichPolling(): void {
    if (genreEnrichTimer || !options.api?.getOnlineGenreEnrichStatus) return
    genreEnrichTimer = setInterval(async () => {
      if (!options.api?.getOnlineGenreEnrichStatus) { stopGenreEnrichPolling(); return }
      const cur = await options.api.getOnlineGenreEnrichStatus().catch(() => null)
      if (!cur) return
      onlineGenreEnrichJob.value = cur
      if (cur.state !== 'running') {
        stopGenreEnrichPolling()
        if (cur.state === 'error') {
          actionError.value = cur.error || 'MusicBrainz 在线流派补全中断'
        } else if (cur.enrichedTracks > 0) {
          actionNotice.value = `MusicBrainz 流派增强完成：已补齐 ${cur.enrichedAlbums} 张专辑（${cur.enrichedTracks} 首），跳过 ${cur.skippedAlbums} 张。`
          void loadHealth(true)
          options.onMutated?.()
        } else if (cur.state === 'completed') {
          actionNotice.value = `MusicBrainz 本轮核对 ${cur.processedAlbums} 张专辑完成，暂未发现更细粒度流派标签（已缓存跳过避免重复请求）。`
        } else if (cur.state === 'stopped') {
          actionNotice.value = `已暂停 MusicBrainz 在线流派增强：本次已处理 ${cur.processedAlbums} 张专辑（增强 ${cur.enrichedAlbums} 张）。`
        }
      }
    }, 1800)
  }

  async function startOnlineGenreEnrich(): Promise<void> {
    if (!options.api?.startOnlineGenreEnrich) return
    actionError.value = ''
    actionNotice.value = ''
    try {
      const st = await options.api.startOnlineGenreEnrich({ maxAlbums: 200 })
      onlineGenreEnrichJob.value = st
      if (st.state === 'running') {
        ensureGenreEnrichPolling()
      } else if (st.state === 'completed' && st.totalAlbums === 0) {
        actionNotice.value = '当前曲库专辑均已完成高置信流派分类或已在 30 天内在线核对完毕。'
      }
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '启动在线流派补全失败'
    }
  }

  async function stopOnlineGenreEnrich(): Promise<void> {
    if (!options.api?.stopOnlineGenreEnrich) return
    try {
      onlineGenreEnrichJob.value = await options.api.stopOnlineGenreEnrich()
      stopGenreEnrichPolling()
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '暂停在线流派补全失败'
    }
  }

  function stopSacdExtractPolling(): void {
    if (sacdExtractTimer) { clearInterval(sacdExtractTimer); sacdExtractTimer = null }
  }

  function ensureSacdExtractPolling(): void {
    if (sacdExtractTimer || !options.api?.getSacdExtractStatus) return
    sacdExtractTimer = setInterval(async () => {
      if (!options.api?.getSacdExtractStatus) { stopSacdExtractPolling(); return }
      const cur = await options.api.getSacdExtractStatus().catch(() => null)
      if (!cur) return
      sacdExtractJob.value = cur
      if (cur.state !== 'running') {
        stopSacdExtractPolling()
        if (cur.state === 'error' && cur.error) {
          actionError.value = cur.error
        } else {
          actionNotice.value = `SACD 安全解包完成：成功 ${cur.extractedMasters} 张${cur.failedMasters > 0 ? `，失败 ${cur.failedMasters} 张` : ''}（原 .iso 母盘均完整保留）。`
        }
        void loadSacdMasters(issueQuery.value)
        void loadHealth(true)
        options.onMutated?.()
      }
    }, 1800)
  }

  async function loadSacdMasters(query = ''): Promise<void> {
    if (!options.api?.listSacdMasters) return
    sacdMastersLoading.value = true
    try {
      const res = await options.api.listSacdMasters({ query: query.trim() || undefined, limit: 200 })
      sacdMasters.value = res.items
      sacdExtractAvailable.value = res.sacdExtractAvailable
      sacdExtractBinaryPath.value = res.sacdExtractBinaryPath ?? ''
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '读取 SACD 母盘清单失败'
    } finally {
      sacdMastersLoading.value = false
    }
  }

  async function scanSacdMasters(): Promise<void> {
    if (!options.api?.scanSacdMasters) return
    sacdMastersLoading.value = true
    actionError.value = ''
    actionNotice.value = ''
    try {
      const res = await options.api.scanSacdMasters()
      actionNotice.value = `SACD 母盘扫描完成：共检测 ${res.scannedCount} 个 .iso，发现 ${res.sacdMastersFound} 张 SACD 母盘（已关联 DSF ${res.linkedDsfCount} 张，忽略非 SACD 数据镜像 ${res.dataIsoIgnored} 个）。`
      await loadSacdMasters(issueQuery.value)
      await loadHealth(true)
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : 'SACD 母盘扫描失败'
    } finally {
      sacdMastersLoading.value = false
    }
  }

  async function pickSacdExtractBinary(): Promise<void> {
    if (!options.api?.pickSacdExtractBinary) return
    try {
      const res = await options.api.pickSacdExtractBinary()
      if (!res.cancelled) {
        sacdExtractAvailable.value = res.available
        sacdExtractBinaryPath.value = res.binaryPath
        actionNotice.value = res.available
          ? `已配置 sacd_extract：${res.binaryPath}`
          : `所选路径不可执行：${res.binaryPath}`
      }
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '配置 sacd_extract 路径失败'
    }
  }

  async function startSacdExtract(assetIds?: readonly string[]): Promise<void> {
    if (!options.api?.startSacdExtract) return
    actionError.value = ''
    try {
      const st = await options.api.startSacdExtract(assetIds?.length ? { assetIds } : {})
      sacdExtractJob.value = st
      if (st.state === 'error' && st.error) {
        actionError.value = st.error
        return
      }
      if (st.state === 'running') {
        ensureSacdExtractPolling()
      }
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '启动 SACD 解包失败'
    }
  }

  async function stopSacdExtract(): Promise<void> {
    if (!options.api?.stopSacdExtract) return
    try {
      sacdExtractJob.value = await options.api.stopSacdExtract()
      stopSacdExtractPolling()
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '停止 SACD 解包失败'
    }
  }

  onUnmounted(() => {
    ++coverSession
    ++coverQuery
    ++lyricsQuery
    stopDurationPolling()
    stopCueSplitPolling()
    stopArtworkBatchPolling()
    stopLyricsBatchPolling()
    stopGenreEnrichPolling()
    stopSacdExtractPolling()
    stopLrcWarmRefresh()
  })

  return {
    health,
    healthLoading,
    healthError,
    activeBucket,
    issuePage,
    issueLoading,
    issueQuery,
    preview,
    previewLoading,
    applyingFix,
    undoingBatchId,
    syncCover, syncTags, syncLyrics,
    actionNotice,
    actionError,
    artistAliases,
    aliasesLoading,
    coverTarget,
    coverSearchQuery,
    coverCandidates,
    localCoverCandidates,
    coverSearching,
    coverApplyingUrl,
    coverOverwriteExisting,
    artworkBatchJob,
    durationJob,
    cueSplitPreview,
    cueSplitPreviewLoading,
    cueSplittingTrackId,
    cueSplitMarkAsMaster,
    cueSplitJob,
    virtualCueTarget,
    virtualCueSearchQuery,
    onlineAlbums,
    onlineAlbumsLoading,
    virtualCuePlan,
    virtualCueBuilding,
    virtualCueApplying,
    virtualCueWriteFile,
    virtualCueMarkMaster,
    folderAlignTarget,
    folderAlignSearchQuery,
    folderAlignPreview,
    folderAlignLoading,
    folderAlignApplying,
    manualEditTarget,
    manualEditSaving,
    multiEditionPage,
    multiEditionLoading,
    multiEditionQuery,
    pinningGroupKey,
    lyricsTarget,
    lyricsSearchQuery,
    lyricsCandidates,
    lyricsSearching,
    lyricsApplyingId,
    lyricsOverwriteExisting,
    lyricsBatchJob,
    snapshotSyncBusy,
    lastSnapshotSync,
    loadHealth,
    selectBucket,
    searchIssues,
    loadMoreIssues,
    openPreview,
    closePreview,
    confirmApplyFix,
    undoBatch,
    startDurationScan,
    stopDurationScan,
    loadArtistAliases,
    addArtistAlias,
    removeArtistAlias,
    toggleTrackRole,
    openCoverPicker,
    closeCoverPicker,
    searchCovers,
    applyCover,
    applyCustomLocalCover,
    startArtworkBatch,
    stopArtworkBatch,
    openCueSplitPreview,
    closeCueSplitPreview,
    confirmCueSplit,
    startCueSplitBatch,
    stopCueSplitBatch,
    searchOnlineAlbums,
    openVirtualCueWizard,
    closeVirtualCueWizard,
    selectVirtualCueAlbum,
    buildSilenceOnlyVirtualCue,
    confirmVirtualCueSplit,
    openFolderAlignModal,
    closeFolderAlignModal,
    selectFolderAlignAlbum,
    confirmFolderAlign,
    revealInFinder,
    openManualEdit,
    closeManualEdit,
    saveManualEdit,
    loadMultiEditions,
    loadMoreMultiEditions,
    pinPrimaryEdition,
    openLyricsModal,
    closeLyricsModal,
    searchLyrics,
    applyLyrics,
    startLyricsBatch,
    stopLyricsBatch,
    exportGovernanceSnapshot,
    importGovernanceSnapshot,
    onlineGenreEnrichJob,
    startOnlineGenreEnrich,
    stopOnlineGenreEnrich,
    sacdMasters,
    sacdMastersLoading,
    sacdExtractAvailable,
    sacdExtractBinaryPath,
    sacdExtractJob,
    loadSacdMasters,
    scanSacdMasters,
    pickSacdExtractBinary,
    startSacdExtract,
    stopSacdExtract,
  }
}
