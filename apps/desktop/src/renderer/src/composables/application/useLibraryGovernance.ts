import { onUnmounted, ref, shallowRef } from 'vue'
import type {
  LibraryGovernanceArtistAliasRule,
  LibraryGovernanceBucket,
  LibraryGovernanceCoverCandidate,
  LibraryGovernanceCueSplitJobStatus,
  LibraryGovernanceCueSplitPreview,
  LibraryGovernanceDurationJobStatus,
  LibraryGovernanceFixKind,
  LibraryGovernanceFixPreview,
  LibraryGovernanceHealthReport,
  LibraryGovernanceIssueItem,
  LibraryGovernanceIssuePage,
} from '@music-bridge/contracts'
import type { LibraryGovernancePublicApi } from '../../../../preload/api.js'

export interface UseLibraryGovernanceOptions {
  api?: LibraryGovernancePublicApi | undefined
  onMutated?: () => void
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

  const artistAliases = shallowRef<readonly LibraryGovernanceArtistAliasRule[]>([])
  const aliasesLoading = ref(false)

  const coverTarget = shallowRef<LibraryGovernanceIssueItem | null>(null)
  const coverSearchQuery = ref('')
  const coverCandidates = shallowRef<readonly LibraryGovernanceCoverCandidate[]>([])
  const coverSearching = ref(false)
  const coverApplyingUrl = ref('')
  const coverOverwriteExisting = ref(false)

  const durationJob = shallowRef<LibraryGovernanceDurationJobStatus | null>(null)
  const cueSplitPreview = shallowRef<LibraryGovernanceCueSplitPreview | null>(null)
  const cueSplitPreviewLoading = ref(false)
  const cueSplittingTrackId = ref('')
  const cueSplitMarkAsMaster = ref(true)
  const cueSplitJob = shallowRef<LibraryGovernanceCueSplitJobStatus | null>(null)
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let cueSplitPollTimer: ReturnType<typeof setInterval> | null = null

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
            actionNotice.value = `批量无损分轨完成：成功 ${status.succeededDiscs} 张专辑、共生成 ${status.createdTracksTotal} 首单曲，原整轨已保留并标记为录音母带。`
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
      if (report.durationJob.state === 'running') {
        ensureDurationPolling()
      }
      // 首次进入若当前选中的桶为空，自动切到第一个待治理桶
      if (!issuePage.value) {
        const preferredOrder: LibraryGovernanceBucket[] = [
          'overlapping-roots',
          'whole-disc-with-splits',
          'mojibake',
          'artist-aliases',
          'missing-metadata',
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
          if (b === 'missing-artwork') return report.artworkMissingCount > 0
          if (b === 'standalone-whole-disc') return report.standaloneWholeDiscCount > 0
          return report.rejectedFilesCount > 0
        })
        if (firstWithItems) activeBucket.value = firstWithItems
      }
      await loadIssues(activeBucket.value, 0, issueQuery.value)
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
    void loadIssues(bucket, 0, '')
  }

  function searchIssues(query: string): void {
    issueQuery.value = query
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
      actionNotice.value = `已撤回批次，共恢复 ${res.revertedCount.toLocaleString()} 条记录。`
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

  async function toggleTrackRole(item: LibraryGovernanceIssueItem): Promise<void> {
    if (!options.api || !item.trackId) return
    const nextRole = item.role === 'whole_disc_master' ? 'playable_track' : 'whole_disc_master'
    actionError.value = ''
    try {
      await options.api.setTrackRole({ trackId: item.trackId, role: nextRole })
      actionNotice.value = nextRole === 'whole_disc_master'
        ? `已将「${item.title || item.relativePath}」标记为整轨母带（保留供录音模块，不混入日常推荐）。`
        : `已将「${item.title || item.relativePath}」恢复为日常单曲。`
      await loadHealth(true)
      options.onMutated?.()
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '更新轨目角色失败'
    }
  }

  async function openCoverPicker(item: LibraryGovernanceIssueItem): Promise<void> {
    coverTarget.value = item
    coverOverwriteExisting.value = item.bucket !== 'missing-artwork'
    const defaultQuery = [item.artist, item.album].filter(Boolean).join(' ').trim()
      || item.relativePath.split('/').filter(Boolean).slice(-2).join(' ')
    coverSearchQuery.value = defaultQuery
    coverCandidates.value = []
    if (defaultQuery) {
      await searchCovers(defaultQuery)
    }
  }

  function closeCoverPicker(): void {
    coverTarget.value = null
    coverCandidates.value = []
    coverApplyingUrl.value = ''
  }

  async function searchCovers(customQuery?: string): Promise<void> {
    if (!options.api) return
    const q = (customQuery ?? coverSearchQuery.value).trim()
    if (!q) return
    coverSearching.value = true
    actionError.value = ''
    try {
      const res = await options.api.searchAlbumCovers({
        query: q,
        ...(coverTarget.value?.artist ? { artist: coverTarget.value.artist } : {}),
        ...(coverTarget.value?.album ? { album: coverTarget.value.album } : {}),
      })
      coverCandidates.value = res.candidates
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '搜索专辑封面失败'
    } finally {
      coverSearching.value = false
    }
  }

  async function applyCover(candidate: LibraryGovernanceCoverCandidate): Promise<void> {
    if (!options.api || !coverTarget.value || !coverTarget.value.rootId) return
    coverApplyingUrl.value = candidate.imageUrl
    actionError.value = ''
    actionNotice.value = ''
    try {
      const res = await options.api.applyAlbumCover({
        rootId: coverTarget.value.rootId,
        relativeDir: coverTarget.value.relativePath,
        imageUrl: candidate.imageUrl,
        sourceLabel: candidate.sourceLabel,
        overwriteExisting: coverOverwriteExisting.value,
      })
      actionNotice.value = `已将高清封面写入 ${res.filePath}（${res.width}×${res.height}），Mousa 与 Roon 均可直接识别。`
      closeCoverPicker()
      await loadHealth(true)
      options.onMutated?.()
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '写入封面失败'
    } finally {
      coverApplyingUrl.value = ''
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
      const createdMsg = receipt.createdFiles.length > 0
        ? `新生成 ${receipt.createdFiles.length} 首 ${receipt.outputFormat}`
        : `目标目录已有全部 ${receipt.skippedExisting.length} 首分轨`
      const masterMsg = receipt.markedAsMaster ? '，并已将原整轨自动标记为「整轨母带」（保留供录音模块）' : ''
      actionNotice.value = `「${albumName}」无损分轨完成：${createdMsg}${masterMsg}。`
      await loadHealth(true)
      options.onMutated?.()
    } catch (err) {
      actionError.value = err instanceof Error ? err.message : '无损分轨执行失败'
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
      } else {
        actionNotice.value = '没有待分轨的纯整轨专辑。'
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

  onUnmounted(() => {
    stopDurationPolling()
    stopCueSplitPolling()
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
    actionNotice,
    actionError,
    artistAliases,
    aliasesLoading,
    coverTarget,
    coverSearchQuery,
    coverCandidates,
    coverSearching,
    coverApplyingUrl,
    coverOverwriteExisting,
    durationJob,
    cueSplitPreview,
    cueSplitPreviewLoading,
    cueSplittingTrackId,
    cueSplitMarkAsMaster,
    cueSplitJob,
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
    openCueSplitPreview,
    closeCueSplitPreview,
    confirmCueSplit,
    startCueSplitBatch,
    stopCueSplitBatch,
  }
}
