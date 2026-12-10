<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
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
import SidebarIcon from '../sidebar/SidebarIcon.vue'

const props = defineProps<{
  health: LibraryGovernanceHealthReport | null
  healthLoading: boolean
  healthError: string
  activeBucket: LibraryGovernanceBucket
  issuePage: LibraryGovernanceIssuePage | null
  issueLoading: boolean
  issueQuery: string
  preview: LibraryGovernanceFixPreview | null
  previewLoading: boolean
  applyingFix: boolean
  undoingBatchId: string
  actionNotice: string
  actionError: string
  artistAliases: readonly LibraryGovernanceArtistAliasRule[]
  aliasesLoading: boolean
  coverTarget: LibraryGovernanceIssueItem | null
  coverSearchQuery: string
  coverCandidates: readonly LibraryGovernanceCoverCandidate[]
  localCoverCandidates: readonly LibraryGovernanceCoverCandidate[]
  coverSearching: boolean
  coverApplyingUrl: string
  coverOverwriteExisting: boolean
  artworkBatchJob: LibraryGovernanceArtworkBatchJobStatus | null
  durationJob: LibraryGovernanceDurationJobStatus | null
  cueSplitPreview: LibraryGovernanceCueSplitPreview | null
  cueSplitPreviewLoading: boolean
  cueSplittingTrackId: string
  cueSplitMarkAsMaster: boolean
  cueSplitJob: LibraryGovernanceCueSplitJobStatus | null
  virtualCueTarget: LibraryGovernanceIssueItem | null
  virtualCueSearchQuery: string
  onlineAlbums: readonly LibraryGovernanceOnlineAlbumCandidate[]
  onlineAlbumsLoading: boolean
  virtualCuePlan: LibraryGovernanceVirtualCuePlan | null
  virtualCueBuilding: boolean
  virtualCueApplying: boolean
  virtualCueWriteFile: boolean
  virtualCueMarkMaster: boolean
  folderAlignTarget: { rootId: string; relativeDir: string; label: string } | null
  folderAlignSearchQuery: string
  folderAlignPreview: LibraryGovernanceFolderAlignPreview | null
  folderAlignLoading: boolean
  folderAlignApplying: boolean
  manualEditTarget: LibraryGovernanceIssueItem | null
  manualEditSaving: boolean
  multiEditionPage: LibraryGovernanceMultiEditionPage | null
  multiEditionLoading: boolean
  pinningGroupKey: string
  lyricsTarget: LibraryGovernanceIssueItem | null
  lyricsSearchQuery: string
  lyricsCandidates: readonly LibraryGovernanceLyricsCandidate[]
  lyricsSearching: boolean
  lyricsApplyingId: string
  lyricsOverwriteExisting: boolean
  lyricsBatchJob: LibraryGovernanceLyricsBatchJobStatus | null
  snapshotSyncBusy: boolean
  lastSnapshotSync: LibraryGovernanceSnapshotSyncResult | null
  onlineGenreEnrichJob?: LibraryGovernanceOnlineGenreEnrichJobStatus | null
  sacdMasters?: readonly LibraryGovernanceSacdMasterRecord[]
  sacdMastersLoading?: boolean
  sacdExtractAvailable?: boolean
  sacdExtractBinaryPath?: string
  sacdExtractJob?: LibraryGovernanceSacdExtractJobStatus | null
  rescanningLibrary?: boolean
  removingRootId?: string
}>()

const emit = defineEmits<{
  back: []
  refresh: []
  'rescan-library': []
  'select-bucket': [bucket: LibraryGovernanceBucket]
  'search-issues': [query: string]
  'load-more': []
  'open-preview': [kind: LibraryGovernanceFixKind]
  'close-preview': []
  'confirm-apply-fix': [kind: LibraryGovernanceFixKind]
  'undo-batch': [batchId: string]
  'start-duration-scan': []
  'stop-duration-scan': []
  'load-artist-aliases': []
  'add-artist-alias': [payload: { aliasDisplay: string; canonicalName: string }]
  'remove-artist-alias': [aliasKey: string]
  'toggle-track-role': [item: LibraryGovernanceIssueItem]
  'open-cover-picker': [item: LibraryGovernanceIssueItem]
  'close-cover-picker': []
  'update:coverSearchQuery': [value: string]
  'update:coverOverwriteExisting': [value: boolean]
  'search-covers': []
  'apply-cover': [candidate: LibraryGovernanceCoverCandidate]
  'apply-custom-cover': [payload: { bytesBase64?: string; imageUrl?: string; sourceLabel?: string }]
  'start-artwork-batch': [bucket: 'missing-artwork' | 'low-res-artwork' | 'non-square-artwork']
  'stop-artwork-batch': []
  'remove-overlapping-root': [rootId: string]
  'open-cue-split-preview': [item: LibraryGovernanceIssueItem]
  'close-cue-split-preview': []
  'update:cueSplitMarkAsMaster': [value: boolean]
  'confirm-cue-split': []
  'start-cue-split-batch': []
  'stop-cue-split-batch': []
  'open-virtual-cue': [item: LibraryGovernanceIssueItem]
  'close-virtual-cue': []
  'update:virtualCueSearchQuery': [value: string]
  'search-online-albums': [query: string]
  'select-virtual-cue-album': [album: LibraryGovernanceOnlineAlbumCandidate]
  'build-silence-only-virtual-cue': []
  'back-virtual-cue-albums': []
  'update:virtualCueWriteFile': [value: boolean]
  'update:virtualCueMarkMaster': [value: boolean]
  'confirm-virtual-cue-split': [tracks: readonly { trackNumber: number; title: string; artist: string; startMs: number; endMs?: number }[]]
  'open-folder-align': [item: LibraryGovernanceIssueItem]
  'close-folder-align': []
  'update:folderAlignSearchQuery': [value: string]
  'select-folder-align-album': [album: LibraryGovernanceOnlineAlbumCandidate]
  'back-folder-align-albums': []
  'confirm-folder-align': []
  'reveal-in-finder': [item: { rootId?: string; relativePath?: string }]
  'open-manual-edit': [item: LibraryGovernanceIssueItem]
  'close-manual-edit': []
  'save-manual-edit': [payload: {
    trackId: string
    title?: string
    artist?: string
    album?: string
    year?: number | null
    editionLabel?: string | null
    role?: LibraryGovernanceTrackRole
  }]
  'load-more-multi-editions': []
  'pin-primary-edition': [payload: { groupKey: string; edition?: LibraryGovernanceMultiEditionItem; clear?: boolean }]
  'open-lyrics-modal': [item: LibraryGovernanceIssueItem]
  'close-lyrics-modal': []
  'update:lyricsSearchQuery': [value: string]
  'update:lyricsOverwriteExisting': [value: boolean]
  'search-lyrics': []
  'apply-lyrics': [candidate: LibraryGovernanceLyricsCandidate]
  'start-lyrics-batch': []
  'stop-lyrics-batch': []
  'export-snapshot': []
  'import-snapshot': []
  'start-online-genre-enrich': []
  'stop-online-genre-enrich': []
  'scan-sacd-masters': []
  'pick-sacd-extract-binary': []
  'start-sacd-extract': [assetIds?: readonly string[]]
  'stop-sacd-extract': []
}>()

const aliasModalOpen = ref(false)
const snapshotModalOpen = ref(false)
const newAliasInput = ref('')
const newCanonicalInput = ref('')
const aliasFilter = ref('')
const topRef = ref<HTMLElement | null>(null)
const detailPanelRef = ref<HTMLElement | null>(null)
const detailPulse = ref(false)
let detailPulseTimer: ReturnType<typeof setTimeout> | null = null

// 封面拖拽 / 粘贴 URL / 选文件
const coverDragOver = ref(false)
const coverPastedUrl = ref('')
const coverFileInputRef = ref<HTMLInputElement | null>(null)

function readImageFileAsBase64(file: File): void {
  if (!file.type.startsWith('image/')) return
  const reader = new FileReader()
  reader.onload = () => {
    if (typeof reader.result === 'string' && reader.result.startsWith('data:image/')) {
      emit('apply-custom-cover', {
        bytesBase64: reader.result,
        sourceLabel: `本机导入 · ${file.name || '剪贴板图片'}`,
      })
    }
  }
  reader.readAsDataURL(file)
}

function handleCoverDrop(event: DragEvent): void {
  coverDragOver.value = false
  const file = event.dataTransfer?.files?.[0]
  if (file) readImageFileAsBase64(file)
}

function handleCoverFilePick(event: Event): void {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (file) readImageFileAsBase64(file)
  input.value = ''
}

function handleCoverPaste(event: ClipboardEvent): void {
  const items = event.clipboardData?.items
  if (!items) return
  for (const it of items) {
    if (it.type.startsWith('image/')) {
      const f = it.getAsFile()
      if (f) {
        event.preventDefault()
        readImageFileAsBase64(f)
        return
      }
    }
  }
}

function submitPastedCoverUrl(): void {
  const url = coverPastedUrl.value.trim()
  if (!/^https?:\/\//iu.test(url)) return
  emit('apply-custom-cover', { imageUrl: url, sourceLabel: '粘贴图片链接' })
  coverPastedUrl.value = ''
}

// 单条手工编辑表单草稿
const editTitle = ref('')
const editArtist = ref('')
const editAlbum = ref('')
const editYear = ref('')
const editEditionLabel = ref('')
const editRole = ref<LibraryGovernanceTrackRole>('playable_track')

watch(() => props.manualEditTarget, item => {
  if (!item) return
  editTitle.value = item.proposedTitle || item.title || ''
  editArtist.value = item.proposedArtist || item.artist || ''
  editAlbum.value = item.proposedAlbum || item.album || ''
  const y = item.proposedYear ?? item.year
  editYear.value = y !== undefined ? String(y) : ''
  editEditionLabel.value = item.proposedEditionLabel || item.editionLabel || ''
  editRole.value = item.role ?? 'playable_track'
}, { immediate: true })

function submitManualEdit(): void {
  const item = props.manualEditTarget
  if (!item?.trackId) return
  const parsedYear = editYear.value.trim() ? Number.parseInt(editYear.value.trim(), 10) : null
  emit('save-manual-edit', {
    trackId: item.trackId,
    ...(editTitle.value.trim() ? { title: editTitle.value.trim() } : {}),
    ...(editArtist.value.trim() ? { artist: editArtist.value.trim() } : {}),
    ...(editAlbum.value.trim() ? { album: editAlbum.value.trim() } : {}),
    year: parsedYear !== null && Number.isSafeInteger(parsedYear) && parsedYear >= 1900 && parsedYear <= 2100 ? parsedYear : null,
    editionLabel: editEditionLabel.value.trim() || null,
    role: editRole.value,
  })
}

function addVirtualCueSplitPoint(): void {
  const list = editedVirtualTracks.value
  const last = list[list.length - 1]
  const nextNum = list.length + 1
  const totalMs = props.virtualCuePlan?.audioTotalDurationMs ?? 0
  const lastStart = last ? parseTimeToMs(last.startTimeText) : 0
  const midMs = totalMs > lastStart + 4000 ? Math.round((lastStart + totalMs) / 2) : lastStart + 180_000
  list.push({
    trackNumber: nextNum,
    title: `Track ${String(nextNum).padStart(2, '0')}`,
    artist: props.virtualCuePlan?.artist || '',
    startTimeText: formatMs(midMs),
    snapStatus: 'snapped',
    outputFileName: `${String(nextNum).padStart(2, '0')} Track ${String(nextNum).padStart(2, '0')}`,
  })
}

function removeVirtualCueSplitPoint(idx: number): void {
  if (idx <= 0 || editedVirtualTracks.value.length <= 2) return
  editedVirtualTracks.value.splice(idx, 1)
  editedVirtualTracks.value.forEach((row, i) => {
    row.trackNumber = i + 1
  })
}

// 虚拟 CUE 可微调草稿行
const editedVirtualTracks = ref<Array<{
  trackNumber: number
  title: string
  artist: string
  startTimeText: string
  snapStatus: 'start' | 'snapped' | 'gapless-warning'
  snapOffsetMs?: number
  outputFileName: string
}>>([])

function parseTimeToMs(text: string): number {
  const m = /^(\d{1,3}):(\d{1,2})(?:\.(\d{1,3}))?$/u.exec(text.trim())
  if (!m) return 0
  const mins = Number.parseInt(m[1]!, 10)
  const secs = Number.parseInt(m[2]!, 10)
  const ms = m[3] ? Number.parseInt(m[3].padEnd(3, '0'), 10) : 0
  return Math.max(0, mins * 60_000 + secs * 1000 + ms)
}

watch(() => props.virtualCuePlan, plan => {
  if (!plan) {
    editedVirtualTracks.value = []
    return
  }
  editedVirtualTracks.value = plan.tracks.map(t => ({
    trackNumber: t.trackNumber,
    title: t.title,
    artist: t.artist,
    startTimeText: formatMs(t.startMs),
    snapStatus: t.snapStatus,
    ...(t.snapOffsetMs !== undefined ? { snapOffsetMs: t.snapOffsetMs } : {}),
    outputFileName: t.outputFileName,
  }))
}, { immediate: true })

function submitVirtualCueSplit(): void {
  const plan = props.virtualCuePlan
  if (!plan || !editedVirtualTracks.value.length) return
  const tracks = editedVirtualTracks.value.map((row, idx) => {
    const startMs = idx === 0 ? 0 : parseTimeToMs(row.startTimeText)
    const nextRow = editedVirtualTracks.value[idx + 1]
    const endMs = nextRow ? parseTimeToMs(nextRow.startTimeText) : plan.audioTotalDurationMs
    return {
      trackNumber: row.trackNumber,
      title: row.title.trim() || `Track ${row.trackNumber}`,
      artist: row.artist.trim() || plan.artist,
      startMs,
      ...(endMs > startMs ? { endMs } : {}),
    }
  })
  emit('confirm-virtual-cue-split', tracks)
}

function openBucketAndScroll(bucket: LibraryGovernanceBucket): void {
  emit('select-bucket', bucket)
  detailPulse.value = false
  void nextTick(() => {
    detailPanelRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    detailPulse.value = true
    if (detailPulseTimer) clearTimeout(detailPulseTimer)
    detailPulseTimer = setTimeout(() => {
      detailPulse.value = false
      detailPulseTimer = null
    }, 900)
  })
}

function scrollToTop(): void {
  topRef.value?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

function pendingCountForBucket(bucket: LibraryGovernanceBucket): number {
  const h = props.health
  if (!h) return 0
  if (bucket === 'whole-disc-with-splits') return Math.max(0, h.wholeDiscWithSplitsTotal - h.wholeDiscMarkedCount)
  return bucketCount(bucket)
}

const scoreTone = computed(() => {
  const s = props.health?.healthScore ?? 0
  if (s >= 85) return 'is-good'
  if (s >= 60) return 'is-warn'
  return 'is-alert'
})

const formatEntries = computed(() => {
  const fmts = props.health?.formats ?? {}
  return Object.entries(fmts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 7)
})

const durationPct = computed(() => {
  if (props.durationJob?.state !== 'running' && props.health && props.health.durationMissingCount === 0) {
    return 100
  }
  const total = props.durationJob?.totalTracks ?? props.health?.effectivePlayableTracks ?? 0
  const cached = props.durationJob?.cachedCount ?? props.health?.durationResolvedCount ?? 0
  if (total <= 0) return 0
  return Math.min(100, Math.round((cached / total) * 100))
})

const wholeDiscUnmarked = computed(() => {
  if (!props.health) return 0
  return Math.max(0, props.health.wholeDiscWithSplitsTotal - props.health.wholeDiscMarkedCount)
})

const filteredAliases = computed(() => {
  const q = aliasFilter.value.trim().toLowerCase()
  if (!q) return props.artistAliases
  return props.artistAliases.filter(
    r => r.aliasDisplay.toLowerCase().includes(q) || r.canonicalName.toLowerCase().includes(q),
  )
})

const bucketMeta: Record<LibraryGovernanceBucket, { label: string; hint: string; fixKind?: LibraryGovernanceFixKind }> = {
  'overlapping-roots': {
    label: '重复嵌套目录',
    hint: '仅移除重复子目录登记，绝不删除磁盘上任何音频文件。',
  },
  'whole-disc-with-splits': {
    label: '整轨母带（已有分轨）',
    hint: '完整保留原 WAV/APE 整轨文件供录音模块使用，仅在日常推荐中归类隐藏。',
    fixKind: 'mark-whole-disc-masters',
  },
  'standalone-whole-disc': {
    label: '纯整轨专辑清单',
    hint: '目录内含整轨+CUE（含自动宽容救活的失败 CUE），支持无损分轨并自动标记原整轨为录音母带。',
  },
  'uncued-whole-disc': {
    label: '无 CUE 疑似整轨',
    hint: '彻底无 .cue 文件的大体积整轨；支持联网曲目表 + 静音谷底生成虚拟 CUE 分轨，或保留为录音母带。',
  },
  mojibake: {
    label: 'GBK / Big5 编码乱码',
    hint: '确定性无损还原老文件 ID3v1 误读乱码，支持一键撤回。',
    fixKind: 'repair-mojibake',
  },
  'artist-aliases': {
    label: '艺人名规范合并',
    hint: '合并简繁与中英文/曾用名（王靖雯→王菲、G.E.M.→邓紫棋等），保留原名可检索。',
    fixKind: 'normalize-artists',
  },
  'missing-metadata': {
    label: '缺失标签智能补全',
    hint: '覆盖 WAV / FLAC / DFF / APE，绝不将 WAV 转 FLAC，所有补全写入独立治理库。',
    fixKind: 'infer-missing-metadata',
  },
  'generic-track-names': {
    label: '无名音轨对齐 (Track 01)',
    hint: '集中列出曲名缺失或仅为 Track 01 / 01.wav 的专辑目录，一键按在线官方曲目表按时长精准对齐。',
  },
  'edition-badges': {
    label: '多版本发烧徽章',
    hint: '按 Roon 理念保留各独立版本专辑目录，自动提取版次/母带徽章（如 香港限量黑胶版、K2HD、Hi-Res 24-96、DSD），并用于推荐优选。',
    fixKind: 'extract-editions',
  },
  'multi-editions': {
    label: '多版本专辑 · 首选锁定',
    hint: '按 Roon Versions 理念聚合同一专辑的多个独立版本目录，可手动锁定首选版本，让每日 35 首与 7 大纯本地频道最优先推送。',
  },
  'missing-artwork': {
    label: '缺失专辑封面',
    hint: '优先 100% 补齐缺图专辑，支持本机扫图/内嵌提取、拖拽导入与在线高清补齐，写入标准 cover.jpg，Roon 同步识别。',
  },
  'low-res-artwork': {
    label: '低分辨率封面 (<400px)',
    hint: '可选升级为 1000×1000 高清官方封面，仅在确认替换时写入。',
  },
  'non-square-artwork': {
    label: '非方形扫描封面',
    hint: '长宽比偏差超过 15% 的扫描图，可选升级为标准方形封面。',
  },
  'missing-lyrics': {
    label: '同步歌词补齐（多源时间轴）',
    hint: '为缺少歌词的单曲通过网易云 / QQ / 酷狗 / 酷我 / LRCLIB 五路多源精准检索同步歌词（默认安全写入 Mousa 私有歌词库，不改写源目录）。',
  },
  'rejected-files': {
    label: '扫描被拒文件诊断',
    hint: '展示扫描器真实拒收原因（PARSE_FAILED / UNSUPPORTED 等），一键在 Finder 中定位核查源文件。',
  },
  'unclassified-genre': {
    label: '双轴流派待分类',
    hint: '融合内嵌 GENRE 标签、目录先验与专辑一致性，补全「8 语种 × 9 大类 55 子流派」，可选 MusicBrainz 专辑级在线增强。',
    fixKind: 'classify-genre-language',
  },
  'sacd-iso-masters': {
    label: 'SACD .iso 母盘资产',
    hint: '识别 Scarlet Book SACD 镜像并自动关联同目录已解包 DSF/DFF；支持通过 sacd_extract 安全解包，绝不删除原始 .iso 母盘。',
  },
}

const bucketOrder: readonly LibraryGovernanceBucket[] = [
  'overlapping-roots',
  'whole-disc-with-splits',
  'standalone-whole-disc',
  'uncued-whole-disc',
  'mojibake',
  'artist-aliases',
  'missing-metadata',
  'generic-track-names',
  'edition-badges',
  'multi-editions',
  'unclassified-genre',
  'sacd-iso-masters',
  'missing-artwork',
  'low-res-artwork',
  'non-square-artwork',
  'missing-lyrics',
  'rejected-files',
]

function bucketCount(bucket: LibraryGovernanceBucket): number {
  const h = props.health
  if (!h) return 0
  switch (bucket) {
    case 'overlapping-roots': return h.overlappingRootsCount
    case 'whole-disc-with-splits': return h.wholeDiscWithSplitsTotal
    case 'standalone-whole-disc': return h.standaloneWholeDiscCount
    case 'uncued-whole-disc': return h.uncuedWholeDiscCount
    case 'mojibake': return h.mojibakePendingCount
    case 'artist-aliases': return h.artistAliasPendingCount
    case 'missing-metadata': return h.inferableMissingMetadataCount
    case 'generic-track-names': return h.genericTrackDirsCount
    case 'edition-badges': return h.editionPendingCount
    case 'multi-editions': return h.multiEditionGroupsCount
    case 'unclassified-genre': return h.unclassifiedGenreCount ?? 0
    case 'sacd-iso-masters': return h.sacdIsoMastersTotal ?? 0
    case 'missing-artwork': return h.artworkMissingCount
    case 'low-res-artwork': return h.artworkLowResCount
    case 'non-square-artwork': return h.artworkNonSquareCount
    case 'missing-lyrics': return h.missingLyricsCount
    case 'rejected-files': return h.rejectedFilesCount
  }
}

function openAliasManager(): void {
  aliasModalOpen.value = true
  emit('load-artist-aliases')
}

function submitNewAlias(): void {
  const aliasDisplay = newAliasInput.value.trim()
  const canonicalName = newCanonicalInput.value.trim()
  if (!aliasDisplay || !canonicalName) return
  emit('add-artist-alias', { aliasDisplay, canonicalName })
  newAliasInput.value = ''
  newCanonicalInput.value = ''
}

function formatTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatMs(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '--:--'
  const totalSec = Math.round(ms / 1000)
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

const cueSplitBatchPct = computed(() => {
  const job = props.cueSplitJob
  if (!job || job.totalDiscs <= 0) return 0
  return Math.min(100, Math.round((job.processedDiscs / job.totalDiscs) * 100))
})

const artworkBatchPct = computed(() => {
  const job = props.artworkBatchJob
  if (!job || job.totalAlbums <= 0) return 0
  return Math.min(100, Math.round((job.processedAlbums / job.totalAlbums) * 100))
})

const lyricsBatchPct = computed(() => {
  const job = props.lyricsBatchJob
  if (!job || job.totalTracks <= 0) return 0
  return Math.min(100, Math.round((job.processedTracks / job.totalTracks) * 100))
})

const genreEnrichPct = computed(() => {
  const job = props.onlineGenreEnrichJob
  if (!job || job.totalAlbums <= 0) return 0
  return Math.min(100, Math.round((job.processedAlbums / job.totalAlbums) * 100))
})

const sacdExtractPct = computed(() => {
  const job = props.sacdExtractJob
  if (!job || job.totalMasters <= 0) return 0
  return Math.min(100, Math.round((job.processedMasters / job.totalMasters) * 100))
})

const multiEditionAllPinned = computed(() => {
  const h = props.health
  if (!h || h.multiEditionGroupsCount <= 0) return false
  return (h.multiEditionPinnedCount ?? 0) >= h.multiEditionGroupsCount
})

onMounted(() => {
  if (!props.health && !props.healthLoading) {
    emit('refresh')
  }
})
</script>

<template>
  <section ref="topRef" class="view gov-view" aria-labelledby="gov-heading">
    <!-- 顶栏导航 -->
    <div class="gov-topbar">
      <button type="button" class="hub-back-pill" @click="emit('back')">
        <SidebarIcon name="chevron-left" :size="13" />
        <span>音乐库设置</span>
      </button>
      <div class="gov-topbar-actions">
        <span class="gov-guard-pill">WAV 原格式保护 · 绝不转 FLAC</span>
        <span class="gov-guard-pill">整轨母带保留 · 录音可用</span>
        <button type="button" class="gov-btn-ghost" :disabled="rescanningLibrary" @click="emit('rescan-library')">
          <span>{{ rescanningLibrary ? '重扫启动中…' : '增量重扫入库' }}</span>
        </button>
        <button type="button" class="gov-btn-ghost" :disabled="snapshotSyncBusy" @click="snapshotModalOpen = true">
          <span>双机同步快照</span>
        </button>
        <button type="button" class="gov-btn-ghost" :disabled="healthLoading" @click="emit('refresh')">
          <SidebarIcon name="refresh" :size="14" />
          <span>{{ healthLoading ? '体检中…' : '重新体检' }}</span>
        </button>
      </div>
    </div>

    <!-- 反馈横幅 -->
    <p v-if="healthError" class="gov-banner is-error" role="alert">{{ healthError }}</p>
    <p v-if="actionError" class="gov-banner is-error" role="alert">{{ actionError }}</p>
    <p v-if="actionNotice" class="gov-banner is-success" role="status">{{ actionNotice }}</p>

    <!-- 顶部健康总览 Hero -->
    <header class="gov-hero">
      <div class="gov-score-wrap">
        <div
          class="gov-score-ring"
          :class="scoreTone"
          :style="{ '--gov-score-deg': `${Math.round(((health?.healthScore ?? 0) / 100) * 360)}deg` }"
        >
          <div class="gov-score-inner">
            <strong>{{ health?.healthScore ?? '--' }}</strong>
            <span>健康分</span>
          </div>
        </div>
      </div>

      <div class="gov-hero-copy">
        <p class="section-kicker">Mousa · 本地无损曲库非破坏性治理</p>
        <h2 id="gov-heading">曲库治理中心</h2>
        <p class="gov-hero-lede">
          所有标签修复、艺人合并与整轨分类均写入独立治理侧库（<code>library-governance.v1.sqlite</code>），
          绝不改动原库表结构、绝不将 WAV 转为 FLAC，且支持逐批次一键撤回。
        </p>

        <div v-if="health" class="gov-stat-row">
          <div class="gov-stat-chip">
            <span class="gov-stat-label">有效单曲</span>
            <strong>{{ health.effectivePlayableTracks.toLocaleString() }}</strong>
          </div>
          <div class="gov-stat-chip">
            <span class="gov-stat-label">专辑目录</span>
            <strong>{{ health.albumDirs.toLocaleString() }}</strong>
          </div>
          <div class="gov-stat-chip">
            <span class="gov-stat-label">已治理叠加</span>
            <strong>{{ health.governedOverlayCount.toLocaleString() }}</strong>
          </div>
          <div class="gov-stat-chip">
            <span class="gov-stat-label">封面覆盖</span>
            <strong>
              {{ health.artworkTotalBindings > 0 ? Math.round(((health.artworkTotalBindings - health.artworkMissingCount) / health.artworkTotalBindings) * 100) : 100 }}%
            </strong>
          </div>
        </div>

        <div v-if="formatEntries.length" class="gov-format-strip">
          <span v-for="[fmt, cnt] in formatEntries" :key="fmt" class="gov-format-pill" :class="{ 'is-wav': fmt === 'WAV' }">
            <strong>{{ fmt }}</strong>
            <span>{{ cnt.toLocaleString() }}</span>
          </span>
        </div>
      </div>
    </header>

    <!-- 8 大核心治理任务卡片 -->
    <section v-if="health" class="gov-bucket-grid" aria-label="治理项目总览">
      <!-- 1. 重复目录根 -->
      <article
        class="gov-bucket-card"
        :class="{ 'is-active': activeBucket === 'overlapping-roots', 'is-clear': health.overlappingRootsCount === 0 }"
        @click="openBucketAndScroll('overlapping-roots')"
      >
        <div class="gov-bucket-head">
          <span class="gov-bucket-kicker">01 · 目录去重</span>
          <span class="gov-count-pill" :class="health.overlappingRootsCount > 0 ? 'is-alert' : 'is-good'">
            {{ health.overlappingRootsCount > 0 ? `${health.overlappingRootsCount} 个子根` : '已洁净' }}
          </span>
        </div>
        <h3>重复嵌套根目录</h3>
        <p v-if="health.overlappingRootsCount > 0">
          发现 {{ health.overlappingDuplicateTracks.toLocaleString() }} 首因嵌套子目录造成的重复登记（推荐与视图已自动去重，可一键安全移除登记）。
        </p>
        <p v-else>所有已注册本地目录互不重叠，无重复扫描。</p>
      </article>

      <!-- 2. 整轨母带归类 -->
      <article
        class="gov-bucket-card"
        :class="{
          'is-active': activeBucket === 'whole-disc-with-splits' || activeBucket === 'standalone-whole-disc' || activeBucket === 'uncued-whole-disc',
          'is-clear': wholeDiscUnmarked === 0,
        }"
        @click="openBucketAndScroll('whole-disc-with-splits')"
      >
        <div class="gov-bucket-head">
          <span class="gov-bucket-kicker">02 · 录音母带保护</span>
          <span class="gov-count-pill" :class="wholeDiscUnmarked > 0 ? 'is-warn' : 'is-good'">
            {{ wholeDiscUnmarked > 0 ? `${wholeDiscUnmarked.toLocaleString()} 待归类` : '已归类' }}
          </span>
        </div>
        <h3>整轨母带与无损分轨</h3>
        <p>
          已有分轨整轨 {{ health.wholeDiscWithSplitsTotal.toLocaleString() }} 张；纯整轨 {{ health.standaloneWholeDiscCount.toLocaleString() }} 张
          <template v-if="health.rescuedCueCount > 0">（含宽容救活 {{ health.rescuedCueCount }} 张失败 CUE）</template>
          <template v-if="health.uncuedWholeDiscCount > 0">；无 CUE 整轨 {{ health.uncuedWholeDiscCount }} 张</template>。
        </p>
        <div class="gov-card-actions" @click.stop>
          <button
            v-if="wholeDiscUnmarked > 0"
            type="button"
            class="gov-btn-primary"
            :disabled="previewLoading || applyingFix"
            @click="emit('open-preview', 'mark-whole-disc-masters')"
          >
            预览并归类整轨
          </button>
          <button
            type="button"
            class="gov-btn-subtle"
            :class="{ 'is-selected': activeBucket === 'standalone-whole-disc' }"
            @click="openBucketAndScroll('standalone-whole-disc')"
          >
            纯整轨 ({{ health.standaloneWholeDiscCount }})
          </button>
          <button
            v-if="health.uncuedWholeDiscCount > 0"
            type="button"
            class="gov-btn-subtle"
            :class="{ 'is-selected': activeBucket === 'uncued-whole-disc' }"
            @click="openBucketAndScroll('uncued-whole-disc')"
          >
            无 CUE 整轨 ({{ health.uncuedWholeDiscCount }})
          </button>
        </div>
      </article>

      <!-- 3. 乱码还原 -->
      <article
        class="gov-bucket-card"
        :class="{ 'is-active': activeBucket === 'mojibake', 'is-clear': health.mojibakePendingCount === 0 }"
        @click="openBucketAndScroll('mojibake')"
      >
        <div class="gov-bucket-head">
          <span class="gov-bucket-kicker">03 · 编码无损修复</span>
          <span class="gov-count-pill" :class="health.mojibakePendingCount > 0 ? 'is-alert' : 'is-good'">
            {{ health.mojibakePendingCount > 0 ? `${health.mojibakePendingCount} 首待还原` : '已洁净' }}
          </span>
        </div>
        <h3>GBK / Big5 乱码还原</h3>
        <p>
          识别老 MP3/WAV 中误按 Latin-1 读取的中文标签（如 <code>Âþ²½ÈËÉúÂ· → 漫步人生路</code>），已还原 {{ health.mojibakeFixedCount }} 首。
        </p>
        <div class="gov-card-actions" @click.stop>
          <button
            v-if="health.mojibakePendingCount > 0"
            type="button"
            class="gov-btn-primary"
            :disabled="previewLoading || applyingFix"
            @click="emit('open-preview', 'repair-mojibake')"
          >
            预览并还原乱码
          </button>
        </div>
      </article>

      <!-- 4. 艺人名规范合并 -->
      <article
        class="gov-bucket-card"
        :class="{ 'is-active': activeBucket === 'artist-aliases', 'is-clear': health.artistAliasPendingCount === 0 }"
        @click="openBucketAndScroll('artist-aliases')"
      >
        <div class="gov-bucket-head">
          <span class="gov-bucket-kicker">04 · 艺人规范词典</span>
          <span class="gov-count-pill" :class="health.artistAliasPendingCount > 0 ? 'is-warn' : 'is-good'">
            {{ health.artistAliasPendingCount > 0 ? `${health.artistAliasPendingCount.toLocaleString()} 首可合并` : '已规范' }}
          </span>
        </div>
        <h3>艺人名统一合并</h3>
        <p>
          含王靖雯→王菲、G.E.M.→邓紫棋、Beyond→BEYOND 及繁转简，已规整 {{ health.artistAliasAppliedCount.toLocaleString() }} 首。
        </p>
        <div class="gov-card-actions" @click.stop>
          <button
            v-if="health.artistAliasPendingCount > 0"
            type="button"
            class="gov-btn-primary"
            :disabled="previewLoading || applyingFix"
            @click="emit('open-preview', 'normalize-artists')"
          >
            预览并合并艺人
          </button>
          <button type="button" class="gov-btn-subtle" @click="openAliasManager">
            别名词典
          </button>
        </div>
      </article>

      <!-- 5. 缺失标签智能补全与多版本徽章（含 WAV） -->
      <article
        class="gov-bucket-card"
        :class="{
          'is-active': activeBucket === 'missing-metadata' || activeBucket === 'edition-badges',
          'is-clear': health.inferableMissingMetadataCount === 0 && health.editionPendingCount === 0,
        }"
        @click="openBucketAndScroll(health.inferableMissingMetadataCount > 0 ? 'missing-metadata' : 'edition-badges')"
      >
        <div class="gov-bucket-head">
          <span class="gov-bucket-kicker">05 · 全格式标签与多版本</span>
          <span class="gov-count-pill" :class="health.inferableMissingMetadataCount > 0 || health.editionPendingCount > 0 ? 'is-warn' : 'is-good'">
            <template v-if="health.inferableMissingMetadataCount > 0">
              {{ health.inferableMissingMetadataCount.toLocaleString() }} 首待补/重校
            </template>
            <template v-else-if="health.editionPendingCount > 0">
              {{ health.editionPendingCount.toLocaleString() }} 首待标版本
            </template>
            <template v-else>已补齐</template>
          </span>
        </div>
        <h3>缺失标签补全 &amp; 多版本徽章</h3>
        <p>
          缺曲名 {{ health.missingTitleCount.toLocaleString() }} · 缺艺人 {{ health.missingArtistCount.toLocaleString() }} ·
          缺专辑 {{ health.missingAlbumCount.toLocaleString() }} · 缺年份 {{ health.missingYearCount.toLocaleString() }}
          <template v-if="health.editionTaggedCount > 0"> · 已标版本 {{ health.editionTaggedCount.toLocaleString() }}</template>（WAV 原文件无损治理）。
        </p>
        <div class="gov-card-actions" @click.stop>
          <button
            v-if="health.inferableMissingMetadataCount > 0"
            type="button"
            class="gov-btn-primary"
            :disabled="previewLoading || applyingFix"
            @click="emit('open-preview', 'infer-missing-metadata')"
          >
            预览并补全标签
          </button>
          <button
            v-if="health.editionPendingCount > 0"
            type="button"
            :class="health.inferableMissingMetadataCount > 0 ? 'gov-btn-subtle' : 'gov-btn-primary'"
            :disabled="previewLoading || applyingFix"
            @click="emit('open-preview', 'extract-editions')"
          >
            提取版本徽章 ({{ health.editionPendingCount.toLocaleString() }})
          </button>
          <button
            v-if="health.editionPendingCount > 0 || health.editionTaggedCount > 0"
            type="button"
            class="gov-btn-subtle"
            :class="{ 'is-selected': activeBucket === 'edition-badges' }"
            @click="openBucketAndScroll('edition-badges')"
          >
            查看版本 ({{ health.editionPendingCount.toLocaleString() }})
          </button>
          <button
            v-if="health.genericTrackDirsCount > 0"
            type="button"
            class="gov-btn-subtle"
            :class="{ 'is-selected': activeBucket === 'generic-track-names' }"
            @click="openBucketAndScroll('generic-track-names')"
          >
            无名音轨对齐 ({{ health.genericTrackDirsCount }})
          </button>
        </div>
      </article>

      <!-- 6. 音频时长后台扫头 -->
      <article class="gov-bucket-card" :class="{ 'is-clear': health.durationMissingCount === 0 }">
        <div class="gov-bucket-head">
          <span class="gov-bucket-kicker">06 · 64KB 极速只读扫头</span>
          <span class="gov-count-pill" :class="durationJob?.state === 'running' ? 'is-warn' : health.durationMissingCount === 0 ? 'is-good' : 'is-warn'">
            {{ durationJob?.state === 'running' ? '扫描中…' : `${durationPct}% 已就绪` }}
          </span>
        </div>
        <h3>音频真实时长回填</h3>
        <p>
          仅读取文件前 64KB 头信息（零解码、零写盘），已获取 {{ (durationJob?.cachedCount ?? health.durationResolvedCount).toLocaleString() }} /
          {{ (durationJob?.totalTracks ?? health.effectivePlayableTracks).toLocaleString() }} 首。
        </p>
        <div class="gov-progress-track" role="progressbar" :aria-valuenow="durationPct" aria-valuemin="0" aria-valuemax="100">
          <div class="gov-progress-fill" :style="{ width: `${durationPct}%` }"></div>
        </div>
        <div class="gov-card-actions">
          <button
            v-if="durationJob?.state !== 'running' && health.durationMissingCount > 0"
            type="button"
            class="gov-btn-primary"
            @click="emit('start-duration-scan')"
          >
            {{ health.durationResolvedCount > 0 ? '继续后台扫描' : '启动极速扫描' }}
          </button>
          <button
            v-else-if="durationJob?.state === 'running'"
            type="button"
            class="gov-btn-subtle"
            @click="emit('stop-duration-scan')"
          >
            暂停扫描（本次已解析 {{ durationJob.resolvedInRun.toLocaleString() }}）
          </button>
          <span v-else class="gov-done-tag">
            全库时长已扫描完成
            <template v-if="health.effectivePlayableTracks > health.durationResolvedCount">
              （{{ (health.effectivePlayableTracks - health.durationResolvedCount).toLocaleString() }} 首文件头异常已跳过）
            </template>
          </span>
        </div>
      </article>

      <!-- 7. 专辑封面体检 -->
      <article
        class="gov-bucket-card"
        :class="{
          'is-active': activeBucket === 'missing-artwork' || activeBucket === 'low-res-artwork' || activeBucket === 'non-square-artwork',
          'is-clear': health.artworkMissingCount === 0,
        }"
        @click="openBucketAndScroll('missing-artwork')"
      >
        <div class="gov-bucket-head">
          <span class="gov-bucket-kicker">07 · 视觉封面治理</span>
          <span class="gov-count-pill" :class="artworkBatchJob?.state === 'running' ? 'is-warn' : health.artworkMissingCount > 0 ? 'is-alert' : 'is-good'">
            {{ artworkBatchJob?.state === 'running' ? `补齐中 ${artworkBatchPct}%` : health.artworkMissingCount > 0 ? `${health.artworkMissingCount} 张缺图` : '缺图已清零' }}
          </span>
        </div>
        <h3>专辑封面补齐与升级</h3>
        <p>
          已补齐 {{ health.artworkOverridesCount.toLocaleString() }} 张 · 待补 {{ health.artworkMissingCount }} 张缺图；
          另有 {{ health.artworkLowResCount }} 张低清图、{{ health.artworkNonSquareCount }} 张非方图（五重曲目表验真，默认存入私有封面库，不改写源目录）。
        </p>
        <div v-if="artworkBatchJob?.state === 'running'" class="gov-card-live-meta">
          <div class="gov-progress-track" role="progressbar" :aria-valuenow="artworkBatchPct" aria-valuemin="0" aria-valuemax="100">
            <div class="gov-progress-fill" :style="{ width: `${artworkBatchPct}%` }"></div>
          </div>
          <small class="gov-card-live-text">
            正在验真：{{ artworkBatchJob.currentAlbumLabel || '准备中…' }} · 已补 {{ artworkBatchJob.appliedCount }} · 跳过低置信 {{ artworkBatchJob.skippedLowConfidence }}
          </small>
        </div>
        <div class="gov-card-actions" @click.stop>
          <button
            v-if="artworkBatchJob?.state !== 'running' && health.artworkMissingCount > 0"
            type="button"
            class="gov-btn-primary"
            @click="emit('start-artwork-batch', 'missing-artwork')"
          >
            一键批量补齐高置信封面
          </button>
          <button
            v-else-if="artworkBatchJob?.state === 'running'"
            type="button"
            class="gov-btn-subtle"
            @click="emit('stop-artwork-batch')"
          >
            暂停补图（{{ artworkBatchJob.processedAlbums }}/{{ artworkBatchJob.totalAlbums }} · 已补 {{ artworkBatchJob.appliedCount }}）
          </button>
          <button type="button" class="gov-btn-subtle" :class="{ 'is-selected': activeBucket === 'missing-artwork' }" @click="openBucketAndScroll('missing-artwork')">
            缺图 ({{ health.artworkMissingCount }})
          </button>
          <button type="button" class="gov-btn-subtle" :class="{ 'is-selected': activeBucket === 'low-res-artwork' }" @click="openBucketAndScroll('low-res-artwork')">
            糊图 ({{ health.artworkLowResCount }})
          </button>
          <button type="button" class="gov-btn-subtle" :class="{ 'is-selected': activeBucket === 'non-square-artwork' }" @click="openBucketAndScroll('non-square-artwork')">
            非方图 ({{ health.artworkNonSquareCount }})
          </button>
        </div>
      </article>

      <!-- 8. 被拒文件诊断 -->
      <article
        class="gov-bucket-card"
        :class="{ 'is-active': activeBucket === 'rejected-files', 'is-clear': health.rejectedFilesCount === 0 }"
        @click="openBucketAndScroll('rejected-files')"
      >
        <div class="gov-bucket-head">
          <span class="gov-bucket-kicker">08 · 扫描异常诊断</span>
          <span class="gov-count-pill" :class="health.rejectedFilesCount > 0 ? 'is-warn' : 'is-good'">
            {{ health.rejectedFilesCount }} 个文件
          </span>
        </div>
        <h3>扫描被拒文件清单</h3>
        <p v-if="health.rejectedFilesCount > 0">
          {{ Object.entries(health.rejectedByReason).slice(0, 3).map(([k, v]) => `${k}: ${v}`).join(' · ') }}
        </p>
        <p v-else>所有扫描音频文件均已顺利解析入库。</p>
      </article>

      <!-- 9. Roon 风格多版本发烧专辑 -->
      <article
        class="gov-bucket-card"
        :class="{ 'is-active': activeBucket === 'multi-editions', 'is-clear': multiEditionAllPinned }"
        @click="openBucketAndScroll('multi-editions')"
      >
        <div class="gov-bucket-head">
          <span class="gov-bucket-kicker">09 · Roon 多版本优选</span>
          <span class="gov-count-pill" :class="multiEditionAllPinned ? 'is-good' : 'is-warn'">
            {{ multiEditionAllPinned ? `已全锁定 ${(health.multiEditionPinnedCount ?? 0).toLocaleString()} 组` : `${(health.multiEditionPinnedCount ?? 0).toLocaleString()} / ${health.multiEditionGroupsCount.toLocaleString()} 组已锁定` }}
          </span>
        </div>
        <h3>多版本发烧专辑 · 首选锁定</h3>
        <p>
          检测到 {{ health.multiEditionGroupsCount.toLocaleString() }} 组同专辑多版本收藏（共 {{ health.multiEditionAlbumsCount.toLocaleString() }} 个独立版本目录），已锁定 {{ (health.multiEditionPinnedCount ?? 0).toLocaleString() }} 组最高音质首选版。
        </p>
        <div class="gov-card-actions" @click.stop>
          <button
            v-if="health.multiEditionGroupsCount > 0 && !multiEditionAllPinned"
            type="button"
            class="gov-btn-primary"
            :disabled="pinningGroupKey === '__AUTO_LOCK_ALL__'"
            @click="emit('pin-primary-edition', { groupKey: '__AUTO_LOCK_ALL__' })"
          >
            {{ pinningGroupKey === '__AUTO_LOCK_ALL__' ? '锁定中…' : `一键锁定剩余 ${(health.multiEditionGroupsCount - (health.multiEditionPinnedCount ?? 0)).toLocaleString()} 组首选版` }}
          </button>
          <span v-else-if="multiEditionAllPinned" class="gov-done-tag">全部首选版已锁定</span>
          <button
            type="button"
            class="gov-btn-subtle"
            :class="{ 'is-selected': activeBucket === 'multi-editions' }"
            @click="openBucketAndScroll('multi-editions')"
          >
            管理多版本与首选版
          </button>
        </div>
      </article>

      <!-- 10. 同步歌词补齐 (.lrc) -->
      <article
        class="gov-bucket-card"
        :class="{ 'is-active': activeBucket === 'missing-lyrics', 'is-clear': health.missingLyricsCount === 0 && (health.lyricsLrcScanPendingDirs ?? 0) === 0 }"
        @click="openBucketAndScroll('missing-lyrics')"
      >
        <div class="gov-bucket-head">
          <span class="gov-bucket-kicker">10 · 时间轴歌词治理</span>
          <span class="gov-count-pill" :class="lyricsBatchJob?.state === 'running' || (health.lyricsLrcScanPendingDirs ?? 0) > 0 ? 'is-warn' : health.missingLyricsCount === 0 ? 'is-good' : 'is-warn'">
            {{ lyricsBatchJob?.state === 'running' ? `补齐中 ${lyricsBatchPct}%` : (health.lyricsLrcScanPendingDirs ?? 0) > 0 ? `核对本地 .lrc (剩 ${(health.lyricsLrcScanPendingDirs ?? 0).toLocaleString()} 目录)…` : `${health.missingLyricsCount.toLocaleString()} 首缺词` }}
          </span>
        </div>
        <h3>同步歌词补齐（多源时间轴）</h3>
        <p>
          已有歌词 {{ health.lyricsFilledCount.toLocaleString() }} 首（NAS 原有 .lrc {{ (health.lyricsLocalLrcCount ?? 0).toLocaleString() }} 首 + 私有补全库 {{ (health.lyricsPrivateDbCount ?? 0).toLocaleString() }} 首）· 待补 {{ health.missingLyricsCount.toLocaleString() }} 首人声<template v-if="(health.lyricsExcludedInstrumentalCount ?? 0) > 0">（已排除 {{ health.lyricsExcludedInstrumentalCount!.toLocaleString() }} 首古典/纯器乐）</template>。
          <br /><span class="gov-card-live-text">听歌顺位：1. NAS 原有 .lrc → 2. 文件内嵌词 → 3. 私有补全库 → 4. 实时联网（绝不覆盖已有歌词）</span>
        </p>
        <div v-if="lyricsBatchJob?.state === 'running'" class="gov-card-live-meta">
          <div class="gov-progress-track" role="progressbar" :aria-valuenow="lyricsBatchPct" aria-valuemin="0" aria-valuemax="100">
            <div class="gov-progress-fill" :style="{ width: `${lyricsBatchPct}%` }"></div>
          </div>
          <small class="gov-card-live-text">
            正在检索：{{ lyricsBatchJob.currentTrackLabel || '准备中…' }} · 已写 {{ lyricsBatchJob.writtenCount }} · 跳过 {{ lyricsBatchJob.skippedCount }}<template v-if="lyricsBatchJob.failedCount > 0"> · 失败 {{ lyricsBatchJob.failedCount }}</template>
          </small>
        </div>
        <div class="gov-card-actions" @click.stop>
          <button
            v-if="lyricsBatchJob?.state !== 'running' && health.missingLyricsCount > 0"
            type="button"
            class="gov-btn-primary"
            @click="emit('start-lyrics-batch')"
          >
            一键批量补齐同步歌词
          </button>
          <button
            v-else-if="lyricsBatchJob?.state === 'running'"
            type="button"
            class="gov-btn-subtle"
            @click="emit('stop-lyrics-batch')"
          >
            暂停补词（{{ lyricsBatchJob.processedTracks }}/{{ lyricsBatchJob.totalTracks }} · 已写 {{ lyricsBatchJob.writtenCount }}）
          </button>
          <button
            type="button"
            class="gov-btn-subtle"
            :class="{ 'is-selected': activeBucket === 'missing-lyrics' }"
            @click="openBucketAndScroll('missing-lyrics')"
          >
            单曲检索写入
          </button>
        </div>
      </article>

      <!-- 11. 双轴流派分类（8 语种 × 9 大类 55 子流派） -->
      <article
        class="gov-bucket-card"
        :class="{ 'is-active': activeBucket === 'unclassified-genre', 'is-clear': (health.unclassifiedGenreCount ?? 0) === 0 }"
        @click="openBucketAndScroll('unclassified-genre')"
      >
        <div class="gov-bucket-head">
          <span class="gov-bucket-kicker">11 · 双轴流派星海</span>
          <span class="gov-count-pill" :class="onlineGenreEnrichJob?.state === 'running' ? 'is-warn' : (health.unclassifiedGenreCount ?? 0) > 0 ? 'is-warn' : 'is-good'">
            {{ onlineGenreEnrichJob?.state === 'running' ? `在线增强 ${genreEnrichPct}%` : (health.unclassifiedGenreCount ?? 0) > 0 ? `${(health.unclassifiedGenreCount ?? 0).toLocaleString()} 首待分类` : '已全部分类' }}
          </span>
        </div>
        <h3>语种 × 9 大类 55 子流派</h3>
        <p>
          已分类 {{ (health.classifiedGenreCount ?? 0).toLocaleString() }} 首 · 待分类 {{ (health.unclassifiedGenreCount ?? 0).toLocaleString() }} 首（支持 MusicBrainz 专辑级在线增强，一键可撤回）。
        </p>
        <div v-if="onlineGenreEnrichJob?.state === 'running'" class="gov-card-live-meta">
          <div class="gov-progress-track" role="progressbar" :aria-valuenow="genreEnrichPct" aria-valuemin="0" aria-valuemax="100">
            <div class="gov-progress-fill" :style="{ width: `${genreEnrichPct}%` }"></div>
          </div>
          <small class="gov-card-live-text">
            在线核对：{{ onlineGenreEnrichJob.currentAlbum || '准备中…' }} · 已增强 {{ onlineGenreEnrichJob.enrichedAlbums }} 张（{{ onlineGenreEnrichJob.enrichedTracks }} 首）· 跳过 {{ onlineGenreEnrichJob.skippedAlbums }}
          </small>
        </div>
        <div class="gov-card-actions" @click.stop>
          <button
            v-if="(health.autoClassifiableGenreCount ?? health.unclassifiedGenreCount ?? 0) > 0"
            type="button"
            class="gov-btn-primary"
            :disabled="previewLoading || applyingFix"
            @click="emit('open-preview', 'classify-genre-language')"
          >
            一键补全双轴流派 ({{ (health.autoClassifiableGenreCount ?? health.unclassifiedGenreCount ?? 0).toLocaleString() }})
          </button>
          <span v-else-if="(health.unclassifiedGenreCount ?? 0) === 0" class="gov-done-tag">本地分类已闭环</span>
          <span v-else class="gov-done-tag">本地规则已闭环 · 剩余需在线增强</span>
          <button
            v-if="onlineGenreEnrichJob?.state !== 'running'"
            type="button"
            class="gov-btn-subtle"
            @click="emit('start-online-genre-enrich')"
          >
            MusicBrainz 在线增强
          </button>
          <button
            v-else
            type="button"
            class="gov-btn-subtle"
            @click="emit('stop-online-genre-enrich')"
          >
            暂停在线增强（{{ onlineGenreEnrichJob.processedAlbums }}/{{ onlineGenreEnrichJob.totalAlbums }}）
          </button>
        </div>
      </article>

      <!-- 12. SACD .iso 母盘资产与安全解包 -->
      <article
        class="gov-bucket-card"
        :class="{ 'is-active': activeBucket === 'sacd-iso-masters', 'is-clear': (health.sacdIsoMastersTotal ?? 0) > 0 && (health.sacdIsoPendingExtractCount ?? 0) === 0 }"
        @click="openBucketAndScroll('sacd-iso-masters')"
      >
        <div class="gov-bucket-head">
          <span class="gov-bucket-kicker">12 · SACD 母盘资产</span>
          <span class="gov-count-pill" :class="sacdExtractJob?.state === 'running' ? 'is-warn' : (health.sacdIsoPendingExtractCount ?? 0) > 0 ? 'is-warn' : 'is-good'">
            {{ sacdExtractJob?.state === 'running' ? `解包中 ${sacdExtractPct}%` : (health.sacdIsoMastersTotal ?? 0) > 0 ? `${health.sacdIsoMastersTotal} 张 SACD 母盘` : '点击扫描' }}
          </span>
        </div>
        <h3>SACD .iso 母盘识别与解包</h3>
        <p>
          已关联 DSF {{ health.sacdIsoLinkedDsfCount ?? 0 }} 张 · 待解包 {{ health.sacdIsoPendingExtractCount ?? 0 }} 张（原 .iso 永久标记为母盘资产，绝不删除）。
          <template v-if="!sacdExtractAvailable && (health.sacdIsoPendingExtractCount ?? 0) > 0">
            <br /><span class="gov-card-hint-warn">当前未检测到 <code>sacd_extract</code>，请先点击下方配置可执行文件后再一键解包为 2.0 DSF。</span>
          </template>
        </p>
        <div v-if="sacdExtractJob?.state === 'running'" class="gov-card-live-meta">
          <div class="gov-progress-track" role="progressbar" :aria-valuenow="sacdExtractPct" aria-valuemin="0" aria-valuemax="100">
            <div class="gov-progress-fill" :style="{ width: `${sacdExtractPct}%` }"></div>
          </div>
          <small class="gov-card-live-text">
            正在解包：{{ sacdExtractJob.currentIso || '准备中…' }} · 成功 {{ sacdExtractJob.extractedMasters }} · 失败 {{ sacdExtractJob.failedMasters }}
          </small>
        </div>
        <div class="gov-card-actions" @click.stop>
          <button type="button" class="gov-btn-primary" :disabled="sacdMastersLoading" @click="emit('scan-sacd-masters')">
            {{ sacdMastersLoading ? '扫描中…' : '扫描曲库 SACD .iso' }}
          </button>
          <button
            v-if="sacdExtractAvailable && (health.sacdIsoPendingExtractCount ?? 0) > 0 && sacdExtractJob?.state !== 'running'"
            type="button"
            class="gov-btn-primary"
            @click="emit('start-sacd-extract')"
          >
            一键解包 DSF ({{ health.sacdIsoPendingExtractCount }})
          </button>
          <button
            v-else-if="sacdExtractJob?.state === 'running'"
            type="button"
            class="gov-btn-subtle"
            @click="emit('stop-sacd-extract')"
          >
            暂停解包（{{ sacdExtractJob.processedMasters }}/{{ sacdExtractJob.totalMasters }}）
          </button>
          <button type="button" class="gov-btn-subtle" @click="emit('pick-sacd-extract-binary')">
            {{ sacdExtractAvailable ? 'sacd_extract ✓' : '配置 sacd_extract' }}
          </button>
        </div>
      </article>
    </section>

    <!-- 明细核查工作台 -->
    <section ref="detailPanelRef" class="gov-detail-panel" :class="{ 'is-just-focused': detailPulse }" aria-label="治理明细列表">
      <div class="gov-detail-tabs" role="tablist">
        <button
          v-for="b in bucketOrder"
          :key="b"
          type="button"
          role="tab"
          class="gov-tab-btn"
          :class="{ 'is-active': activeBucket === b }"
          :aria-selected="activeBucket === b"
          @click="emit('select-bucket', b)"
        >
          <span>{{ bucketMeta[b].label }}</span>
          <span class="gov-tab-count">{{ bucketCount(b).toLocaleString() }}</span>
        </button>
      </div>

      <div class="gov-detail-toolbar">
        <div class="gov-detail-hint">
          <strong>{{ bucketMeta[activeBucket].label }}</strong>
          <span>{{ bucketMeta[activeBucket].hint }}</span>
        </div>
        <div class="gov-detail-controls">
          <input
            type="search"
            class="gov-search-input"
            :value="issueQuery"
            placeholder="按路径、艺人、专辑或原因筛选…"
            @input="emit('search-issues', ($event.target as HTMLInputElement).value)"
          />
          <button
            v-if="bucketMeta[activeBucket].fixKind && pendingCountForBucket(activeBucket) > 0"
            type="button"
            class="gov-btn-primary"
            :disabled="previewLoading || applyingFix"
            @click="emit('open-preview', bucketMeta[activeBucket].fixKind!)"
          >
            预览并批量应用
          </button>
          <button
            v-if="activeBucket === 'standalone-whole-disc' && bucketCount('standalone-whole-disc') > 0 && cueSplitJob?.state !== 'running'"
            type="button"
            class="gov-btn-primary"
            :disabled="cueSplitPreviewLoading || !!cueSplittingTrackId"
            @click="emit('start-cue-split-batch')"
          >
            一键批量无损分轨并标为母带
          </button>
          <button
            v-else-if="activeBucket === 'standalone-whole-disc' && cueSplitJob?.state === 'running'"
            type="button"
            class="gov-btn-subtle"
            @click="emit('stop-cue-split-batch')"
          >
            暂停批量分轨（{{ cueSplitJob.processedDiscs }} / {{ cueSplitJob.totalDiscs }}）
          </button>
          <button
            v-if="activeBucket === 'missing-artwork' && bucketCount('missing-artwork') > 0 && artworkBatchJob?.state !== 'running'"
            type="button"
            class="gov-btn-primary"
            @click="emit('start-artwork-batch', 'missing-artwork')"
          >
            一键批量补齐高置信封面
          </button>
          <button
            v-else-if="(activeBucket === 'missing-artwork' || activeBucket === 'low-res-artwork' || activeBucket === 'non-square-artwork') && artworkBatchJob?.state === 'running'"
            type="button"
            class="gov-btn-subtle"
            @click="emit('stop-artwork-batch')"
          >
            暂停批量补图（{{ artworkBatchJob.processedAlbums }} / {{ artworkBatchJob.totalAlbums }}）
          </button>
          <button
            v-if="activeBucket === 'missing-lyrics' && bucketCount('missing-lyrics') > 0 && lyricsBatchJob?.state !== 'running'"
            type="button"
            class="gov-btn-primary"
            @click="emit('start-lyrics-batch')"
          >
            一键批量补齐同步歌词
          </button>
          <button
            v-else-if="activeBucket === 'missing-lyrics' && lyricsBatchJob?.state === 'running'"
            type="button"
            class="gov-btn-subtle"
            @click="emit('stop-lyrics-batch')"
          >
            暂停补词（{{ lyricsBatchJob.processedTracks }} / {{ lyricsBatchJob.totalTracks }}）
          </button>
          <button type="button" class="gov-btn-ghost" @click="scrollToTop">
            ↑ 回到总览
          </button>
        </div>
      </div>

      <!-- 批量补图 / 批量补词 实时进度横幅 -->
      <div v-if="(activeBucket === 'missing-artwork' || activeBucket === 'low-res-artwork' || activeBucket === 'non-square-artwork') && artworkBatchJob?.state === 'running'" class="gov-split-progress-box">
        <div class="gov-split-progress-head">
          <strong>正在自动补齐高置信封面：{{ artworkBatchJob.currentAlbumLabel || '准备中…' }}</strong>
          <span>{{ artworkBatchJob.processedAlbums }} / {{ artworkBatchJob.totalAlbums }} · 本机提取 {{ artworkBatchJob.localExtractedCount }} · 在线写入 {{ artworkBatchJob.onlineMatchedCount }} · 跳过低置信 {{ artworkBatchJob.skippedLowConfidence }}</span>
        </div>
        <div class="gov-progress-track"><div class="gov-progress-fill" :style="{ width: `${artworkBatchPct}%` }"></div></div>
      </div>
      <div v-if="activeBucket === 'missing-lyrics' && lyricsBatchJob?.state === 'running'" class="gov-split-progress-box">
        <div class="gov-split-progress-head">
          <strong>正在五路多源补齐同步歌词：{{ lyricsBatchJob.currentTrackLabel || '准备中…' }}</strong>
          <span>{{ lyricsBatchJob.processedTracks }} / {{ lyricsBatchJob.totalTracks }} · 已写入 {{ lyricsBatchJob.writtenCount }} · 跳过 {{ lyricsBatchJob.skippedCount }}</span>
        </div>
        <div class="gov-progress-track"><div class="gov-progress-fill" :style="{ width: `${lyricsBatchPct}%` }"></div></div>
      </div>
      <div v-if="activeBucket === 'unclassified-genre' && onlineGenreEnrichJob?.state === 'running'" class="gov-split-progress-box">
        <div class="gov-split-progress-head">
          <strong>MusicBrainz 正在专辑级流派增强：{{ onlineGenreEnrichJob.currentAlbum || '准备中…' }}</strong>
          <span>{{ onlineGenreEnrichJob.processedAlbums }} / {{ onlineGenreEnrichJob.totalAlbums }} · 已增强 {{ onlineGenreEnrichJob.enrichedAlbums }} 张（{{ onlineGenreEnrichJob.enrichedTracks }} 首）· 跳过 {{ onlineGenreEnrichJob.skippedAlbums }}</span>
        </div>
        <div class="gov-progress-track"><div class="gov-progress-fill" :style="{ width: `${genreEnrichPct}%` }"></div></div>
      </div>

      <!-- 纯整轨批量分轨进度条与就地完成/报错提示 -->
      <div v-if="activeBucket === 'standalone-whole-disc' && cueSplitJob && cueSplitJob.state === 'running'" class="gov-split-progress-box">
        <div class="gov-split-progress-head">
          <strong>正在无损分轨：{{ cueSplitJob.currentDiscLabel || '准备中…' }}</strong>
          <span>{{ cueSplitJob.processedDiscs }} / {{ cueSplitJob.totalDiscs }} 张 · 已生成 {{ cueSplitJob.createdTracksTotal }} 首单曲</span>
        </div>
        <div class="gov-progress-track">
          <div class="gov-progress-fill" :style="{ width: `${cueSplitBatchPct}%` }"></div>
        </div>
      </div>
      <div v-else-if="activeBucket === 'standalone-whole-disc' && cueSplitJob && (cueSplitJob.state === 'completed' || cueSplitJob.state === 'stopped') && cueSplitJob.totalDiscs > 0" class="gov-split-progress-box">
        <div class="gov-split-progress-head">
          <strong>
            {{ cueSplitJob.state === 'completed' ? '批量无损分轨已结束' : '批量无损分轨已暂停' }}：
            成功 {{ cueSplitJob.succeededDiscs }} 张（生成 {{ cueSplitJob.createdTracksTotal }} 首）
            <template v-if="cueSplitJob.failedDiscs > 0"> · 失败 {{ cueSplitJob.failedDiscs }} 张</template>
          </strong>
          <span v-if="cueSplitJob.error">{{ cueSplitJob.error }}</span>
        </div>
      </div>

      <!-- Roon 风格多版本发烧专辑分组视图 -->
      <template v-if="activeBucket === 'multi-editions'">
        <div v-if="multiEditionLoading && !multiEditionPage?.items.length" class="gov-empty-state">正在整理多版本发烧专辑分组…</div>
        <div v-else-if="!multiEditionPage || multiEditionPage.items.length === 0" class="gov-empty-state">
          当前筛选下没有多版本专辑分组。
        </div>
        <div v-else class="gov-multi-edition-list">
          <article v-for="group in multiEditionPage.items" :key="group.groupKey" class="gov-edition-group-card">
            <header class="gov-edition-group-head">
              <div>
                <strong>{{ group.pureAlbum }}</strong>
                <span class="gov-edition-group-artist">{{ group.canonicalArtist }} · 共 {{ group.editions.length }} 个版本</span>
              </div>
              <span v-if="group.pinnedRelativeDir" class="gov-applied-badge">已手动锁定首选版</span>
              <span v-else class="gov-conf-badge is-a">按发烧规格自动优选</span>
            </header>
            <div class="gov-edition-items">
              <div
                v-for="ed in group.editions"
                :key="`${ed.rootId}:${ed.relativeDir}`"
                class="gov-edition-row"
                :class="{ 'is-primary': ed.isPinnedPrimary || (!group.pinnedRelativeDir && ed.isAutoWinner) }"
              >
                <div class="gov-edition-row-main">
                  <div class="gov-issue-title-line">
                    <span class="gov-fmt-badge" :class="{ 'is-wav': ed.primaryFormat === 'WAV' }">{{ ed.primaryFormat }}</span>
                    <span v-if="ed.editionLabel" class="gov-dim-badge">{{ ed.editionLabel }}</span>
                    <span v-if="ed.isPinnedPrimary" class="gov-applied-badge">★ 当前锁定首选</span>
                    <span v-else-if="ed.isAutoWinner" class="gov-conf-badge is-a">自动最高规格</span>
                    <strong>{{ ed.albumName }}</strong>
                    <small>({{ ed.trackCount }} 首 · 权重 {{ ed.priorityScore }})</small>
                  </div>
                  <div class="gov-issue-path">{{ ed.relativeDir }}</div>
                </div>
                <div class="gov-issue-actions">
                  <button
                    v-if="!ed.isPinnedPrimary"
                    type="button"
                    class="gov-btn-primary"
                    :disabled="pinningGroupKey === group.groupKey"
                    @click="emit('pin-primary-edition', { groupKey: group.groupKey, edition: ed })"
                  >
                    设为首选版
                  </button>
                  <button
                    v-else
                    type="button"
                    class="gov-btn-subtle"
                    :disabled="pinningGroupKey === group.groupKey"
                    @click="emit('pin-primary-edition', { groupKey: group.groupKey, edition: ed, clear: true })"
                  >
                    取消锁定
                  </button>
                  <button
                    type="button"
                    class="gov-btn-ghost"
                    @click="emit('reveal-in-finder', { rootId: ed.rootId, relativePath: ed.relativeDir })"
                  >
                    Finder
                  </button>
                </div>
              </div>
            </div>
          </article>
          <div v-if="multiEditionPage.hasMore" class="gov-load-more">
            <button type="button" class="gov-btn-ghost" :disabled="multiEditionLoading" @click="emit('load-more-multi-editions')">
              {{ multiEditionLoading ? '加载中…' : `加载更多分组（已显示 ${multiEditionPage.items.length} / ${multiEditionPage.total.toLocaleString()}）` }}
            </button>
          </div>
        </div>
      </template>

      <!-- Mousa 7.1：SACD .iso 母盘资产专用视图 -->
      <template v-else-if="activeBucket === 'sacd-iso-masters'">
        <div class="gov-sacd-bar">
          <button type="button" class="gov-btn-primary" :disabled="sacdMastersLoading" @click="emit('scan-sacd-masters')">
            {{ sacdMastersLoading ? '扫描中…' : '重新扫描曲库 SACD .iso' }}
          </button>
          <button type="button" class="gov-btn-subtle" @click="emit('pick-sacd-extract-binary')">
            {{ sacdExtractAvailable ? `已配置 sacd_extract (${sacdExtractBinaryPath})` : '指定 sacd_extract 路径…' }}
          </button>
          <button
            v-if="sacdExtractAvailable && sacdExtractJob?.state !== 'running'"
            type="button"
            class="gov-btn-primary"
            @click="emit('start-sacd-extract')"
          >
            一键解包待处理母盘为 DSF（绝不删 .iso）
          </button>
          <button
            v-else-if="sacdExtractJob?.state === 'running'"
            type="button"
            class="gov-btn-subtle"
            @click="emit('stop-sacd-extract')"
          >
            暂停解包（{{ sacdExtractJob.processedMasters }}/{{ sacdExtractJob.totalMasters }}）
          </button>
          <span v-else-if="!sacdExtractAvailable" class="gov-card-hint-warn">
            提示：本机尚未检测到 <code>sacd_extract</code>，点击「指定 sacd_extract 路径…」指向可执行文件后即可一键解包为 2.0 DSF（绝不删除 .iso 母盘）。
          </span>
        </div>
        <div v-if="sacdMastersLoading && !(sacdMasters?.length)" class="gov-empty-state">正在检测 Scarlet Book SACD .iso 母盘…</div>
        <div v-else-if="!sacdMasters || sacdMasters.length === 0" class="gov-empty-state">
          尚未发现 SACD .iso 母盘，点击上方「重新扫描曲库 SACD .iso」立即检测。
        </div>
        <div v-else class="gov-issue-list">
          <div v-for="m in sacdMasters" :key="m.assetId" class="gov-issue-row">
            <div class="gov-issue-main">
              <div class="gov-issue-title-line">
                <span class="gov-fmt-badge">SACD ISO</span>
                <span class="gov-applied-badge" v-if="m.extractionStatus === 'linked_dsf'">已关联 {{ m.linkedDsfCount }} 首 DSF</span>
                <span class="gov-conf-badge is-b" v-else>仅母盘待解包</span>
                <strong class="gov-issue-name">{{ m.tocTitle || m.relativePath }}</strong>
                <span v-if="m.tocArtist" class="gov-dim-badge">{{ m.tocArtist }}</span>
                <span v-if="m.stereoTrackCount" class="gov-dim-badge">{{ m.stereoTrackCount }} 轨 2ch</span>
              </div>
              <p class="gov-issue-path">{{ m.relativePath }} · {{ (m.fileSizeBytes / 1e9).toFixed(2) }} GB</p>
            </div>
            <div class="gov-issue-actions">
              <button
                v-if="sacdExtractAvailable && m.extractionStatus !== 'linked_dsf'"
                type="button"
                class="gov-btn-primary"
                @click="emit('start-sacd-extract', [m.assetId])"
              >
                解包为 DSF
              </button>
              <button
                type="button"
                class="gov-btn-ghost"
                @click="emit('reveal-in-finder', { rootId: m.rootId, relativePath: m.relativePath })"
              >
                Finder
              </button>
            </div>
          </div>
        </div>
      </template>

      <template v-else>
      <div v-if="issueLoading && !issuePage?.items.length" class="gov-empty-state">正在加载明细列表…</div>
      <div v-else-if="!issuePage || issuePage.items.length === 0" class="gov-empty-state">
        当前分类下没有待处理项目。
      </div>
      <div v-else class="gov-issue-list">
        <div v-for="item in issuePage.items" :key="item.id" class="gov-issue-row">
          <div class="gov-issue-main">
            <div class="gov-issue-title-line">
              <span v-if="item.audioFormat" class="gov-fmt-badge" :class="{ 'is-wav': item.audioFormat === 'WAV' }">
                {{ item.audioFormat }}
              </span>
              <span v-if="item.confidence !== undefined" class="gov-conf-badge" :class="item.confidence >= 0.95 ? 'is-a' : 'is-b'">
                {{ item.confidence >= 0.95 ? 'A 档' : 'B 档' }}
              </span>
              <span v-if="item.applied" class="gov-applied-badge">已归类</span>
              <strong class="gov-issue-name">
                {{ item.title || item.album || item.relativePath }}
              </strong>
              <span v-if="item.artworkWidth && item.artworkHeight" class="gov-dim-badge">
                {{ item.artworkWidth }}×{{ item.artworkHeight }}
              </span>
              <span v-if="item.editionLabel" class="gov-dim-badge">
                {{ item.editionLabel }}
              </span>
            </div>

            <div class="gov-issue-path">{{ item.relativePath }}</div>

            <!-- Before -> After 字段对照 -->
            <div
              v-if="item.proposedTitle || item.proposedArtist || item.proposedAlbum || item.proposedYear !== undefined || item.proposedEditionLabel"
              class="gov-diff-strip"
            >
              <span v-if="item.proposedTitle" class="gov-diff-item">
                <em>曲名</em>
                <del v-if="item.title">{{ item.title }}</del>
                <span v-else class="gov-null-tag">空</span>
                <span class="gov-arrow">→</span>
                <ins>{{ item.proposedTitle }}</ins>
              </span>
              <span v-if="item.proposedArtist" class="gov-diff-item">
                <em>艺人</em>
                <del v-if="item.artist">{{ item.artist }}</del>
                <span v-else class="gov-null-tag">空</span>
                <span class="gov-arrow">→</span>
                <ins>{{ item.proposedArtist }}</ins>
              </span>
              <span v-if="item.proposedAlbum" class="gov-diff-item">
                <em>专辑</em>
                <del v-if="item.album">{{ item.album }}</del>
                <span v-else class="gov-null-tag">空</span>
                <span class="gov-arrow">→</span>
                <ins>{{ item.proposedAlbum }}</ins>
              </span>
              <span v-if="item.proposedYear !== undefined" class="gov-diff-item">
                <em>年份</em>
                <del v-if="item.year !== undefined">{{ item.year }}</del>
                <span v-else class="gov-null-tag">空</span>
                <span class="gov-arrow">→</span>
                <ins>{{ item.proposedYear }}</ins>
              </span>
              <span v-if="item.proposedEditionLabel" class="gov-diff-item">
                <em>版本</em>
                <del v-if="item.editionLabel">{{ item.editionLabel }}</del>
                <span v-else class="gov-null-tag">空</span>
                <span class="gov-arrow">→</span>
                <ins>{{ item.proposedEditionLabel }}</ins>
              </span>
            </div>

            <div class="gov-issue-reason">
              {{ item.reason }}
              <template v-if="item.detail"> · {{ item.detail }}</template>
            </div>
          </div>

          <div class="gov-issue-actions">
            <!-- 重复根目录：安全移除子根登记 -->
            <button
              v-if="item.bucket === 'overlapping-roots' && item.rootId"
              type="button"
              class="gov-btn-danger-outline"
              :disabled="removingRootId === item.rootId"
              @click="emit('remove-overlapping-root', item.rootId)"
            >
              {{ removingRootId === item.rootId ? '移除登记中…' : '移除重复子根（保留磁盘文件）' }}
            </button>

            <!-- 纯整轨：支持无损分轨并自动标为母带 + 手动切换角色 -->
            <template v-else-if="item.bucket === 'standalone-whole-disc' && item.trackId">
              <button
                type="button"
                class="gov-btn-primary"
                :disabled="cueSplitPreviewLoading || cueSplittingTrackId === item.trackId || cueSplitJob?.state === 'running'"
                @click="emit('open-cue-split-preview', item)"
              >
                {{ cueSplittingTrackId === item.trackId ? '分轨中…' : '无损分轨 → 母带' }}
              </button>
              <button
                type="button"
                class="gov-btn-subtle"
                @click="emit('toggle-track-role', item)"
              >
                {{ item.role === 'whole_disc_master' ? '恢复为单曲' : '仅标为母带' }}
              </button>
            </template>

            <!-- 无 CUE 疑似整轨：联网生成虚拟 CUE 分轨 或 仅标为母带 -->
            <template v-else-if="item.bucket === 'uncued-whole-disc' && item.trackId">
              <button
                type="button"
                class="gov-btn-primary"
                @click="emit('open-virtual-cue', item)"
              >
                联网生成虚拟 CUE 分轨
              </button>
              <button
                type="button"
                class="gov-btn-subtle"
                @click="emit('toggle-track-role', item)"
              >
                {{ item.role === 'whole_disc_master' ? '恢复为单曲' : '仅标为母带' }}
              </button>
            </template>

            <!-- 缺失标签 / 无名音轨目录：支持按在线专辑曲目表对齐整个目录 -->
            <button
              v-else-if="(item.bucket === 'missing-metadata' || item.bucket === 'generic-track-names') && item.rootId"
              type="button"
              :class="item.bucket === 'generic-track-names' ? 'gov-btn-primary' : 'gov-btn-subtle'"
              @click="emit('open-folder-align', item)"
            >
              按在线曲目表对齐目录
            </button>

            <!-- 同步歌词缺失：单曲搜词写入 .lrc -->
            <button
              v-else-if="item.bucket === 'missing-lyrics' && item.trackId"
              type="button"
              class="gov-btn-primary"
              @click="emit('open-lyrics-modal', item)"
            >
              搜词写入 .lrc
            </button>

            <!-- 已有分轨的整轨：单独切换角色 -->
            <button
              v-else-if="item.bucket === 'whole-disc-with-splits' && item.trackId"
              type="button"
              class="gov-btn-subtle"
              @click="emit('toggle-track-role', item)"
            >
              {{ item.role === 'whole_disc_master' ? '恢复为日常单曲' : '标记为整轨母带' }}
            </button>

            <!-- 封面桶：搜图并写入 cover.jpg -->
            <button
              v-else-if="item.bucket === 'missing-artwork' || item.bucket === 'low-res-artwork' || item.bucket === 'non-square-artwork'"
              type="button"
              class="gov-btn-primary"
              @click="emit('open-cover-picker', item)"
            >
              {{ item.bucket === 'missing-artwork' ? '补齐 cover.jpg' : '升级高清封面' }}
            </button>

            <!-- 通用快捷操作：单条手工编辑标签 + Finder 定位 -->
            <button
              v-if="item.trackId && item.bucket !== 'overlapping-roots'"
              type="button"
              class="gov-btn-ghost"
              @click="emit('open-manual-edit', item)"
            >
              编辑
            </button>
            <button
              v-if="item.rootId && item.relativePath && item.bucket !== 'overlapping-roots'"
              type="button"
              class="gov-btn-ghost"
              @click="emit('reveal-in-finder', item)"
            >
              Finder
            </button>
          </div>
        </div>

        <div v-if="issuePage.hasMore" class="gov-load-more">
          <button type="button" class="gov-btn-ghost" :disabled="issueLoading" @click="emit('load-more')">
            {{ issueLoading ? '加载中…' : `加载更多（已显示 ${issuePage.items.length} / ${issuePage.total.toLocaleString()}）` }}
          </button>
        </div>
      </div>
      </template>
    </section>

    <!-- 治理批次审计与一键撤回 -->
    <section v-if="health && health.recentBatches.length > 0" class="gov-batch-panel" aria-label="治理历史与一键撤回">
      <div class="gov-batch-head">
        <h3>最近治理记录（全批次支持一键撤回）</h3>
        <span>共 {{ health.recentBatches.length }} 条</span>
      </div>
      <div class="gov-batch-list">
        <div v-for="batch in health.recentBatches" :key="batch.batchId" class="gov-batch-row">
          <div class="gov-batch-info">
            <strong>{{ batch.title }}</strong>
            <small>
              {{ formatTime(batch.createdAt) }} · 影响 {{ batch.affectedCount.toLocaleString() }} 条
              <template v-if="batch.revertedAt"> · 已于 {{ formatTime(batch.revertedAt) }} 撤回</template>
            </small>
          </div>
          <button
            v-if="!batch.revertedAt"
            type="button"
            class="gov-btn-ghost"
            :disabled="undoingBatchId === batch.batchId"
            @click="emit('undo-batch', batch.batchId)"
          >
            {{ undoingBatchId === batch.batchId ? '撤回中…' : '一键撤回' }}
          </button>
          <span v-else class="gov-reverted-pill">已撤回</span>
        </div>
      </div>
    </section>

    <!-- 弹窗 1：批量修复 Before -> After 预览确认 -->
    <Teleport to="body">
    <div v-if="preview" class="gov-modal-backdrop" role="dialog" aria-modal="true" @click.self="emit('close-preview')">
      <div class="gov-modal">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">变更前预览（零破坏性写入独立治理库）</p>
            <h3>{{ preview.title }}</h3>
            <p class="gov-modal-desc">{{ preview.description }}</p>
          </div>
          <button type="button" class="gov-btn-ghost" @click="emit('close-preview')">关闭</button>
        </header>

        <div class="gov-preview-stats">
          <span>候选总数：<strong>{{ preview.totalCandidates.toLocaleString() }}</strong></span>
          <span>A 档高置信度 (≥95%)：<strong>{{ preview.tierACount.toLocaleString() }}</strong></span>
          <span>B 档路径推断：<strong>{{ preview.tierBCount.toLocaleString() }}</strong></span>
        </div>

        <div class="gov-modal-body">
          <div v-for="s in preview.samples" :key="s.id" class="gov-preview-sample">
            <div class="gov-preview-sample-top">
              <span v-if="s.audioFormat" class="gov-fmt-badge" :class="{ 'is-wav': s.audioFormat === 'WAV' }">{{ s.audioFormat }}</span>
              <span class="gov-issue-path">{{ s.relativePath }}</span>
            </div>
            <div class="gov-diff-strip">
              <span v-if="s.proposedTitle" class="gov-diff-item">
                <em>曲名</em> <del v-if="s.title">{{ s.title }}</del><span v-else class="gov-null-tag">空</span> → <ins>{{ s.proposedTitle }}</ins>
              </span>
              <span v-if="s.proposedArtist" class="gov-diff-item">
                <em>艺人</em> <del v-if="s.artist">{{ s.artist }}</del><span v-else class="gov-null-tag">空</span> → <ins>{{ s.proposedArtist }}</ins>
              </span>
              <span v-if="s.proposedAlbum" class="gov-diff-item">
                <em>专辑</em> <del v-if="s.album">{{ s.album }}</del><span v-else class="gov-null-tag">空</span> → <ins>{{ s.proposedAlbum }}</ins>
              </span>
              <span v-if="s.proposedYear !== undefined" class="gov-diff-item">
                <em>年份</em> <del v-if="s.year !== undefined">{{ s.year }}</del><span v-else class="gov-null-tag">空</span> → <ins>{{ s.proposedYear }}</ins>
              </span>
              <span v-if="s.proposedEditionLabel" class="gov-diff-item">
                <em>版本</em> <del v-if="s.editionLabel">{{ s.editionLabel }}</del><span v-else class="gov-null-tag">空</span> → <ins>{{ s.proposedEditionLabel }}</ins>
              </span>
              <span v-if="preview.kind === 'mark-whole-disc-masters'" class="gov-diff-item">
                <em>角色</em> <del>日常单曲</del> → <ins>整轨母带（录音保留）</ins>
              </span>
            </div>
          </div>
          <p v-if="preview.totalCandidates > preview.samples.length" class="gov-preview-more">
            以上展示前 {{ preview.samples.length }} 条抽样，确认后将批量应用全部 {{ preview.totalCandidates.toLocaleString() }} 条（生成独立批次，随时可一键撤回）。
          </p>
        </div>

        <footer class="gov-modal-foot">
          <button type="button" class="gov-btn-ghost" @click="emit('close-preview')">取消</button>
          <button
            type="button"
            class="gov-btn-primary"
            :disabled="applyingFix || preview.totalCandidates === 0"
            @click="emit('confirm-apply-fix', preview.kind)"
          >
            {{ applyingFix ? '正在写入治理库…' : `确认应用全部 ${preview.totalCandidates.toLocaleString()} 条` }}
          </button>
        </footer>
      </div>
    </div>

    <!-- 弹窗 2：艺人规范别名词典 -->
    <div v-if="aliasModalOpen" class="gov-modal-backdrop" role="dialog" aria-modal="true" @click.self="aliasModalOpen = false">
      <div class="gov-modal">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">艺人规范词典（保留原名用于搜索）</p>
            <h3>自定义艺人别名合并规则</h3>
          </div>
          <button type="button" class="gov-btn-ghost" @click="aliasModalOpen = false">关闭</button>
        </header>

        <form class="gov-alias-form" @submit.prevent="submitNewAlias">
          <input v-model="newAliasInput" type="text" class="gov-search-input" placeholder="原名 / 异体名（如 王靖雯、G.E.M.）" required />
          <span class="gov-arrow">→</span>
          <input v-model="newCanonicalInput" type="text" class="gov-search-input" placeholder="规范简体艺人名（如 王菲、邓紫棋）" required />
          <button type="submit" class="gov-btn-primary">添加规则</button>
        </form>

        <div class="gov-alias-filter">
          <input v-model="aliasFilter" type="search" class="gov-search-input" placeholder="筛选已有规则…" />
          <span>共 {{ filteredAliases.length }} 条规则</span>
        </div>

        <div class="gov-modal-body">
          <div v-if="aliasesLoading" class="gov-empty-state">加载中…</div>
          <div v-for="rule in filteredAliases" :key="rule.aliasKey" class="gov-alias-row">
            <div class="gov-alias-pair">
              <span class="gov-alias-from">{{ rule.aliasDisplay }}</span>
              <span class="gov-arrow">→</span>
              <strong class="gov-alias-to">{{ rule.canonicalName }}</strong>
              <span v-if="rule.builtIn" class="gov-builtin-tag">内置</span>
            </div>
            <button type="button" class="gov-btn-subtle" @click="emit('remove-artist-alias', rule.aliasKey)">删除</button>
          </div>
        </div>
      </div>
    </div>

    <!-- 弹窗 3：专辑封面检索与 cover.jpg 写入（含本机扫图/内嵌提取 + 拖拽/粘贴/选文件 + 在线多源） -->
    <div
      v-if="coverTarget"
      class="gov-modal-backdrop"
      role="dialog"
      aria-modal="true"
      @click.self="emit('close-cover-picker')"
      @paste="handleCoverPaste"
    >
      <div class="gov-modal is-wide">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">标准 cover.jpg 写入（Mousa 与 Roon 原生识别）</p>
            <h3>{{ coverTarget.album || coverTarget.relativePath }}</h3>
            <p class="gov-modal-desc">目标目录：{{ coverTarget.relativePath }}</p>
          </div>
          <div class="gov-issue-actions">
            <button
              v-if="coverTarget.rootId"
              type="button"
              class="gov-btn-ghost"
              @click="emit('reveal-in-finder', coverTarget)"
            >
              Finder 打开目录
            </button>
            <button type="button" class="gov-btn-ghost" @click="emit('close-cover-picker')">关闭</button>
          </div>
        </header>

        <form class="gov-cover-search-bar" @submit.prevent="emit('search-covers')">
          <input
            type="search"
            class="gov-search-input"
            :value="coverSearchQuery"
            placeholder="输入 艺人 专辑名 搜索高清封面…"
            @input="emit('update:coverSearchQuery', ($event.target as HTMLInputElement).value)"
          />
          <button type="submit" class="gov-btn-primary" :disabled="coverSearching">
            {{ coverSearching ? '搜索中…' : '在线搜图' }}
          </button>
        </form>
        <p v-if="actionError" class="gov-banner is-error" role="alert">{{ actionError }}</p>

        <!-- 本机拖拽 / 选文件 / Cmd+V 粘贴图片 / 粘贴 URL -->
        <div
          class="gov-cover-dropzone"
          :class="{ 'is-dragover': coverDragOver }"
          @dragover.prevent="coverDragOver = true"
          @dragleave.prevent="coverDragOver = false"
          @drop.prevent="handleCoverDrop"
        >
          <div class="gov-cover-drop-copy">
            <strong>拖入 JPG / PNG 封面图到此处，或直接按 ⌘V 粘贴剪贴板图片</strong>
            <div class="gov-cover-drop-controls">
              <input ref="coverFileInputRef" type="file" accept="image/jpeg,image/png" class="sr-only" @change="handleCoverFilePick" />
              <button type="button" class="gov-btn-subtle" :disabled="coverApplyingUrl.length > 0" @click="coverFileInputRef?.click()">
                选择本机图片文件
              </button>
              <form class="gov-cover-url-form" @submit.prevent="submitPastedCoverUrl">
                <input
                  v-model="coverPastedUrl"
                  type="url"
                  class="gov-search-input"
                  placeholder="或粘贴图片直链 https://… 回车写入"
                />
                <button type="submit" class="gov-btn-subtle" :disabled="!coverPastedUrl.trim() || coverApplyingUrl.length > 0">
                  从链接写入
                </button>
              </form>
            </div>
          </div>
        </div>

        <label class="gov-overwrite-toggle">
          <input
            type="checkbox"
            :checked="coverOverwriteExisting"
            @change="emit('update:coverOverwriteExisting', ($event.target as HTMLInputElement).checked)"
          />
          <span>允许替换目录中已有的 <code>cover.jpg</code>（缺图补齐默认不勾选，升级糊图/非方图时勾选）</span>
        </label>

        <div class="gov-modal-body">
          <!-- 本机目录 Scans/Booklet 与音轨内嵌候选 -->
          <template v-if="localCoverCandidates.length > 0">
            <p class="gov-subsection-title">本机目录扫图 &amp; 音轨内嵌封面（{{ localCoverCandidates.length }} 张，零网络延迟）</p>
            <div class="gov-cover-grid">
              <div v-for="cand in localCoverCandidates" :key="cand.id" class="gov-cover-card">
                <div class="gov-cover-thumb">
                  <img v-if="cand.previewUrl" :src="cand.previewUrl" :alt="cand.sourceLabel" loading="lazy" />
                  <span class="gov-cover-source">{{ cand.source === 'embedded' ? '内嵌封面' : '目录扫图' }}</span>
                </div>
                <div class="gov-cover-meta">
                  <strong>{{ cand.sourceLabel }}</strong>
                  <small v-if="cand.width && cand.height">{{ cand.width }}×{{ cand.height }}</small>
                </div>
                <button
                  type="button"
                  class="gov-btn-primary"
                  :disabled="coverApplyingUrl.length > 0"
                  @click="emit('apply-cover', cand)"
                >
                  {{ coverApplyingUrl === cand.id ? '正在写入…' : '采用写入 cover.jpg' }}
                </button>
              </div>
            </div>
          </template>

          <p class="gov-subsection-title">在线高清官方封面（Apple Music 港/台/美区 · 网易云 · Deezer）</p>
          <div v-if="coverSearching" class="gov-empty-state">正在从 Apple Music / 网易云 / Deezer 检索高清官方封面…</div>
          <div v-else-if="coverCandidates.length === 0" class="gov-empty-state">
            暂未搜到匹配封面，可精简关键词重试，或直接拖入/粘贴本机图片写入。
          </div>
          <div v-else class="gov-cover-grid">
            <div v-for="cand in coverCandidates" :key="cand.id" class="gov-cover-card">
              <div class="gov-cover-thumb">
                <img :src="cand.previewUrl" :alt="cand.albumName" loading="lazy" />
                <span class="gov-cover-source">{{ cand.sourceLabel }}</span>
              </div>
              <div class="gov-cover-meta">
                <strong>{{ cand.albumName }}</strong>
                <small>{{ cand.artistName }}</small>
                <small v-if="cand.width && cand.height">{{ cand.width }}×{{ cand.height }}</small>
              </div>
              <button
                type="button"
                class="gov-btn-primary"
                :disabled="coverApplyingUrl.length > 0"
                @click="emit('apply-cover', cand)"
              >
                {{ coverApplyingUrl === cand.id || coverApplyingUrl === cand.imageUrl ? '正在写入…' : '写入 cover.jpg' }}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 弹窗 4：纯整轨 CUE 无损分轨预览与确认 -->
    <div v-if="cueSplitPreview" class="gov-modal-backdrop" role="dialog" aria-modal="true" @click.self="emit('close-cue-split-preview')">
      <div class="gov-modal is-wide">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">无损分轨预览 · 原整轨与 CUE 完整保留供录音模块</p>
            <h3>{{ cueSplitPreview.album }} — {{ cueSplitPreview.artist }}</h3>
            <p class="gov-modal-desc">
              源文件：{{ cueSplitPreview.sourceRelativePath }}
            </p>
          </div>
          <button type="button" class="gov-btn-ghost" :disabled="!!cueSplittingTrackId" @click="emit('close-cue-split-preview')">关闭</button>
        </header>

        <div class="gov-preview-stats">
          <span>输出格式：<strong>{{ cueSplitPreview.outputFormatLabel }}</strong></span>
          <span>共切分：<strong>{{ cueSplitPreview.totalTracks }} 首单曲</strong></span>
          <span v-if="cueSplitPreview.alreadyExistingCount > 0">目录已存在（跳过不覆盖）：<strong>{{ cueSplitPreview.alreadyExistingCount }} 首</strong></span>
        </div>
        <p v-if="actionError" class="gov-banner is-error" role="alert">{{ actionError }}</p>

        <label class="gov-overwrite-toggle">
          <input
            type="checkbox"
            :checked="cueSplitMarkAsMaster"
            :disabled="!!cueSplittingTrackId"
            @change="emit('update:cueSplitMarkAsMaster', ($event.target as HTMLInputElement).checked)"
          />
          <span>分轨完成后自动将原整轨标记为「整轨母带」（保留原文件供录音模块，不混入日常推荐）</span>
        </label>

        <div class="gov-modal-body">
          <div v-for="tr in cueSplitPreview.tracks" :key="tr.trackNumber" class="gov-split-track-row">
            <span class="gov-split-num">{{ String(tr.trackNumber).padStart(2, '0') }}</span>
            <div class="gov-split-track-info">
              <strong>{{ tr.title }}</strong>
              <small>{{ tr.outputFileName }}</small>
            </div>
            <span class="gov-split-time">
              {{ formatMs(tr.startMs) }} – {{ formatMs(tr.endMs) }}
              <template v-if="tr.durationMs"> ({{ formatMs(tr.durationMs) }})</template>
            </span>
            <span v-if="tr.alreadyExists" class="gov-applied-badge">已存在</span>
          </div>
        </div>

        <footer class="gov-modal-foot">
          <button type="button" class="gov-btn-ghost" :disabled="!!cueSplittingTrackId" @click="emit('close-cue-split-preview')">取消</button>
          <button
            type="button"
            class="gov-btn-primary"
            :disabled="!!cueSplittingTrackId"
            @click="emit('confirm-cue-split')"
          >
            {{ cueSplittingTrackId ? `正在无损切分 ${cueSplitPreview.totalTracks} 首 ${cueSplitPreview.outputFormat}…` : `开始无损分轨（输出 ${cueSplitPreview.outputFormat}）` }}
          </button>
        </footer>
      </div>
    </div>

    <!-- 弹窗 5：无 CUE 整轨「联网曲目表 + 静音谷底 → 虚拟 CUE」工作室 -->
    <div v-if="virtualCueTarget" class="gov-modal-backdrop" role="dialog" aria-modal="true" @click.self="emit('close-virtual-cue')">
      <div class="gov-modal is-wide">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">虚拟 CUE 工作室 · 在线曲目表 + 静音谷底吸附</p>
            <h3>{{ virtualCuePlan ? `${virtualCuePlan.album} — ${virtualCuePlan.artist}` : (virtualCueTarget.album || virtualCueTarget.title || virtualCueTarget.relativePath) }}</h3>
            <p class="gov-modal-desc">源文件：{{ virtualCueTarget.relativePath }}</p>
          </div>
          <button type="button" class="gov-btn-ghost" :disabled="virtualCueApplying" @click="emit('close-virtual-cue')">关闭</button>
        </header>
        <p v-if="actionError" class="gov-banner is-error" role="alert">{{ actionError }}</p>

        <!-- 步骤 1：选择官方专辑曲目表 -->
        <template v-if="!virtualCuePlan">
          <form class="gov-cover-search-bar" @submit.prevent="emit('search-online-albums', virtualCueSearchQuery)">
            <input
              type="search"
              class="gov-search-input"
              :value="virtualCueSearchQuery"
              placeholder="输入 歌手 专辑名 检索官方曲目表与单曲时长…"
              @input="emit('update:virtualCueSearchQuery', ($event.target as HTMLInputElement).value)"
            />
            <button type="submit" class="gov-btn-primary" :disabled="onlineAlbumsLoading || virtualCueBuilding">
              {{ onlineAlbumsLoading ? '检索中…' : '检索曲目表' }}
            </button>
            <button
              type="button"
              class="gov-btn-subtle"
              :disabled="virtualCueBuilding"
              @click="emit('build-silence-only-virtual-cue')"
            >
              跳过搜表 · 纯静音谷底切分
            </button>
          </form>

          <div class="gov-modal-body">
            <div v-if="virtualCueBuilding" class="gov-empty-state">正在只读扫描整轨音频静音谷底并吸附官方曲目切点（大文件约需数秒）…</div>
            <div v-else-if="onlineAlbumsLoading" class="gov-empty-state">正在从 Apple Music / 网易云拉取官方专辑曲目表…</div>
            <div v-else-if="onlineAlbums.length === 0" class="gov-empty-state">暂未找到匹配专辑，可精简关键词（例如只留「歌手 专辑名」）重试。</div>
            <div v-else class="gov-online-album-list">
              <div v-for="alb in onlineAlbums" :key="alb.id" class="gov-online-album-row">
                <img v-if="alb.artworkUrl" :src="alb.artworkUrl" :alt="alb.albumName" class="gov-online-album-thumb" />
                <div class="gov-online-album-info">
                  <strong>{{ alb.albumName }}</strong>
                  <small>
                    {{ alb.artistName }}
                    <template v-if="alb.year"> · {{ alb.year }}</template>
                    · {{ alb.trackCount }} 首
                    <template v-if="alb.totalDurationMs"> · 总时长 {{ formatMs(alb.totalDurationMs) }}</template>
                    · {{ alb.sourceLabel }}
                  </small>
                  <div class="gov-online-track-preview">
                    {{ alb.tracks.slice(0, 5).map(t => `${t.trackNumber}.${t.title}`).join(' / ') }}
                    <template v-if="alb.tracks.length > 5"> …</template>
                  </div>
                </div>
                <button
                  type="button"
                  class="gov-btn-primary"
                  :disabled="virtualCueBuilding"
                  @click="emit('select-virtual-cue-album', alb)"
                >
                  扫描静音并生成虚拟 CUE
                </button>
              </div>
            </div>
          </div>
        </template>

        <!-- 步骤 2：静音谷底切点核对、手工微调与无损分轨 -->
        <template v-else>
          <div class="gov-preview-stats">
            <span>输出：<strong>{{ virtualCuePlan.outputFormatLabel }}</strong></span>
            <span>整轨实测：<strong>{{ formatMs(virtualCuePlan.audioTotalDurationMs) }}</strong></span>
            <span v-if="virtualCuePlan.officialTotalDurationMs">
              官方总长：<strong>{{ formatMs(virtualCuePlan.officialTotalDurationMs) }}</strong>
              <template v-if="virtualCuePlan.durationDeltaMs !== undefined">（差 {{ Math.round(virtualCuePlan.durationDeltaMs / 1000) }} 秒）</template>
            </span>
            <span>静音谷底：<strong>{{ virtualCuePlan.silenceValleyCount }} 处</strong></span>
          </div>

          <p v-if="virtualCuePlan.gaplessWarningCount > 0" class="gov-banner is-error">
            检测到 {{ virtualCuePlan.gaplessWarningCount }} 处切点附近无明显静音间隔（可能为 Live 演唱会或无缝连曲）。
            你可以直接修改下方 MM:SS 起始时间，或取消分轨、把原整轨保留为录音母带。
          </p>

          <div class="gov-vcue-options">
            <label class="gov-overwrite-toggle">
              <input
                type="checkbox"
                :checked="virtualCueWriteFile"
                :disabled="virtualCueApplying"
                @change="emit('update:virtualCueWriteFile', ($event.target as HTMLInputElement).checked)"
              />
              <span>同步在原目录生成标准 UTF-8 <code>.cue</code> 文件（绝不覆盖已有文件）</span>
            </label>
            <label class="gov-overwrite-toggle">
              <input
                type="checkbox"
                :checked="virtualCueMarkMaster"
                :disabled="virtualCueApplying"
                @change="emit('update:virtualCueMarkMaster', ($event.target as HTMLInputElement).checked)"
              />
              <span>分轨后自动将原整轨标为「整轨母带」（保留供录音模块）</span>
            </label>
          </div>

          <div class="gov-modal-body">
            <div v-for="(tr, idx) in editedVirtualTracks" :key="tr.trackNumber" class="gov-split-track-row">
              <span class="gov-split-num">{{ String(tr.trackNumber).padStart(2, '0') }}</span>
              <input v-model="tr.title" type="text" class="gov-inline-edit-title" :disabled="virtualCueApplying" />
              <input
                v-model="tr.startTimeText"
                type="text"
                class="gov-inline-edit-time"
                :disabled="idx === 0 || virtualCueApplying"
                title="切分起始时间 MM:SS"
              />
              <span
                class="gov-snap-badge"
                :class="tr.snapStatus === 'gapless-warning' ? 'is-warn' : 'is-ok'"
              >
                <template v-if="tr.snapStatus === 'start'">起始 00:00</template>
                <template v-else-if="tr.snapStatus === 'snapped'">
                  已吸附谷底{{ tr.snapOffsetMs !== undefined ? ` (${tr.snapOffsetMs >= 0 ? '+' : ''}${(tr.snapOffsetMs / 1000).toFixed(1)}s)` : '' }}
                </template>
                <template v-else>无明显静音</template>
              </span>
              <button
                v-if="idx > 0 && editedVirtualTracks.length > 2"
                type="button"
                class="gov-btn-ghost"
                :disabled="virtualCueApplying"
                title="删除此切点"
                @click="removeVirtualCueSplitPoint(idx)"
              >
                ×
              </button>
            </div>
          </div>

          <footer class="gov-modal-foot">
            <button type="button" class="gov-btn-ghost" :disabled="virtualCueApplying" @click="emit('back-virtual-cue-albums')">← 重选专辑</button>
            <button type="button" class="gov-btn-subtle" :disabled="virtualCueApplying" @click="addVirtualCueSplitPoint">+ 添加切点</button>
            <button
              type="button"
              class="gov-btn-primary"
              :disabled="virtualCueApplying"
              @click="submitVirtualCueSplit"
            >
              {{ virtualCueApplying ? `正在按虚拟 CUE 无损分轨 ${editedVirtualTracks.length} 首…` : `确认按虚拟 CUE 无损分轨（输出 ${virtualCuePlan.outputFormat}）` }}
            </button>
          </footer>
        </template>
      </div>
    </div>

    <!-- 弹窗 6：无 CUE 已分轨目录 -> 按在线专辑曲目表对齐补全标签 -->
    <div v-if="folderAlignTarget" class="gov-modal-backdrop" role="dialog" aria-modal="true" @click.self="emit('close-folder-align')">
      <div class="gov-modal is-wide">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">目录曲目对齐 · 按序号与 64KB 真实时长校验</p>
            <h3>{{ folderAlignPreview ? `${folderAlignPreview.albumName} — ${folderAlignPreview.artistName}` : folderAlignTarget.label }}</h3>
            <p class="gov-modal-desc">目标专辑目录：{{ folderAlignTarget.label }}</p>
          </div>
          <button type="button" class="gov-btn-ghost" :disabled="folderAlignApplying" @click="emit('close-folder-align')">关闭</button>
        </header>
        <p v-if="actionError" class="gov-banner is-error" role="alert">{{ actionError }}</p>

        <template v-if="!folderAlignPreview">
          <form class="gov-cover-search-bar" @submit.prevent="emit('search-online-albums', folderAlignSearchQuery)">
            <input
              type="search"
              class="gov-search-input"
              :value="folderAlignSearchQuery"
              placeholder="输入 歌手 专辑名 检索官方曲目表…"
              @input="emit('update:folderAlignSearchQuery', ($event.target as HTMLInputElement).value)"
            />
            <button type="submit" class="gov-btn-primary" :disabled="onlineAlbumsLoading">
              {{ onlineAlbumsLoading ? '检索中…' : '检索曲目表' }}
            </button>
          </form>

          <div class="gov-modal-body">
            <div v-if="folderAlignLoading" class="gov-empty-state">正在读取目录音轨时长并逐曲对齐…</div>
            <div v-else-if="onlineAlbumsLoading" class="gov-empty-state">正在检索在线官方专辑曲目表…</div>
            <div v-else-if="onlineAlbums.length === 0" class="gov-empty-state">暂未找到匹配专辑，可修改关键词重试。</div>
            <div v-else class="gov-online-album-list">
              <div v-for="alb in onlineAlbums" :key="alb.id" class="gov-online-album-row">
                <img v-if="alb.artworkUrl" :src="alb.artworkUrl" :alt="alb.albumName" class="gov-online-album-thumb" />
                <div class="gov-online-album-info">
                  <strong>{{ alb.albumName }}</strong>
                  <small>
                    {{ alb.artistName }}
                    <template v-if="alb.year"> · {{ alb.year }}</template>
                    · {{ alb.trackCount }} 首 · {{ alb.sourceLabel }}
                  </small>
                  <div class="gov-online-track-preview">
                    {{ alb.tracks.slice(0, 5).map(t => `${t.trackNumber}.${t.title}`).join(' / ') }}
                  </div>
                </div>
                <button
                  type="button"
                  class="gov-btn-primary"
                  :disabled="folderAlignLoading"
                  @click="emit('select-folder-align-album', alb)"
                >
                  预览逐曲对齐
                </button>
              </div>
            </div>
          </div>
        </template>

        <template v-else>
          <div class="gov-preview-stats">
            <span>本地曲目：<strong>{{ folderAlignPreview.localTrackCount }} 首</strong></span>
            <span>官方曲目：<strong>{{ folderAlignPreview.officialTrackCount }} 首</strong></span>
            <span>成功匹配：<strong>{{ folderAlignPreview.matchedCount }} 首</strong></span>
          </div>

          <div class="gov-modal-body">
            <div v-for="m in folderAlignPreview.items" :key="m.trackId" class="gov-split-track-row">
              <span class="gov-fmt-badge" :class="{ 'is-wav': m.audioFormat === 'WAV' }">{{ m.audioFormat }}</span>
              <div class="gov-split-track-info">
                <strong>
                  <del v-if="m.currentTitle">{{ m.currentTitle }}</del>
                  <span v-else class="gov-null-tag">无标题</span>
                  <span class="gov-arrow"> → </span>
                  <ins v-if="m.proposedTitle">{{ m.proposedTitle }}</ins>
                  <span v-else>未匹配</span>
                </strong>
                <small>{{ m.relativePath }}</small>
              </div>
              <span class="gov-split-time">
                本地 {{ formatMs(m.currentDurationMs) }} / 官方 {{ formatMs(m.officialDurationMs) }}
                <template v-if="m.durationDeltaMs !== undefined">（差 {{ Math.round(m.durationDeltaMs / 1000) }}s）</template>
              </span>
            </div>
          </div>

          <footer class="gov-modal-foot">
            <button type="button" class="gov-btn-ghost" :disabled="folderAlignApplying" @click="emit('back-folder-align-albums')">← 重选专辑</button>
            <button
              type="button"
              class="gov-btn-primary"
              :disabled="folderAlignApplying || folderAlignPreview.matchedCount === 0"
              @click="emit('confirm-folder-align')"
            >
              {{ folderAlignApplying ? '正在写入治理库…' : `确认补全全部 ${folderAlignPreview.matchedCount} 首标签` }}
            </button>
          </footer>
        </template>
      </div>
    </div>

    <!-- 弹窗 7：单条手工编辑曲目标签 -->
    <div v-if="manualEditTarget" class="gov-modal-backdrop" role="dialog" aria-modal="true" @click.self="emit('close-manual-edit')">
      <div class="gov-modal">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">非破坏性单条标签编辑（写入独立治理库，支持一键撤回）</p>
            <h3>编辑曲目标签</h3>
            <p class="gov-modal-desc">{{ manualEditTarget.relativePath }}</p>
          </div>
          <button type="button" class="gov-btn-ghost" :disabled="manualEditSaving" @click="emit('close-manual-edit')">关闭</button>
        </header>
        <p v-if="actionError" class="gov-banner is-error" role="alert">{{ actionError }}</p>
        <form class="gov-edit-form" @submit.prevent="submitManualEdit">
          <label class="gov-edit-field">
            <span>曲名</span>
            <input v-model="editTitle" type="text" class="gov-search-input" placeholder="曲目标题" />
          </label>
          <label class="gov-edit-field">
            <span>艺人</span>
            <input v-model="editArtist" type="text" class="gov-search-input" placeholder="规范艺人名" />
          </label>
          <label class="gov-edit-field">
            <span>专辑</span>
            <input v-model="editAlbum" type="text" class="gov-search-input" placeholder="专辑名称" />
          </label>
          <div class="gov-edit-row-2">
            <label class="gov-edit-field">
              <span>发行年份</span>
              <input v-model="editYear" type="text" inputmode="numeric" maxlength="4" class="gov-search-input" placeholder="如 1995（留空清除）" />
            </label>
            <label class="gov-edit-field">
              <span>发烧版本徽章</span>
              <input v-model="editEditionLabel" type="text" class="gov-search-input" placeholder="如 香港限量黑胶 / 24K金碟" />
            </label>
          </div>
          <label class="gov-edit-field">
            <span>曲目角色</span>
            <select v-model="editRole" class="gov-search-input">
              <option value="playable_track">日常单曲（参与浏览与推荐）</option>
              <option value="whole_disc_master">整轨母带（保留给录音模块，日常推荐隐藏）</option>
            </select>
          </label>
          <footer class="gov-modal-foot">
            <button type="button" class="gov-btn-ghost" :disabled="manualEditSaving" @click="emit('close-manual-edit')">取消</button>
            <button type="submit" class="gov-btn-primary" :disabled="manualEditSaving">
              {{ manualEditSaving ? '正在保存…' : '保存修改（可撤回）' }}
            </button>
          </footer>
        </form>
      </div>
    </div>

    <!-- 弹窗 8：单曲同步歌词检索与 .lrc 写入 -->
    <div v-if="lyricsTarget" class="gov-modal-backdrop" role="dialog" aria-modal="true" @click.self="emit('close-lyrics-modal')">
      <div class="gov-modal is-wide">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">五路多源同步歌词检索（网易云 / QQ / 酷狗 / 酷我 / LRCLIB，默认安全存入私有歌词库）</p>
            <h3>{{ lyricsTarget.title || lyricsTarget.relativePath }}</h3>
            <p class="gov-modal-desc">{{ [lyricsTarget.artist, lyricsTarget.album, lyricsTarget.relativePath].filter(Boolean).join(' · ') }}</p>
          </div>
          <button type="button" class="gov-btn-ghost" :disabled="!!lyricsApplyingId" @click="emit('close-lyrics-modal')">关闭</button>
        </header>
        <form class="gov-cover-search-bar" @submit.prevent="emit('search-lyrics')">
          <input
            type="search"
            class="gov-search-input"
            :value="lyricsSearchQuery"
            placeholder="输入 歌手 歌名 检索同步歌词…"
            @input="emit('update:lyricsSearchQuery', ($event.target as HTMLInputElement).value)"
          />
          <button type="submit" class="gov-btn-primary" :disabled="lyricsSearching">
            {{ lyricsSearching ? '检索中…' : '搜索歌词' }}
          </button>
        </form>
        <p v-if="actionError" class="gov-banner is-error" role="alert">{{ actionError }}</p>
        <label class="gov-overwrite-toggle">
          <input
            type="checkbox"
            :checked="lyricsOverwriteExisting"
            @change="emit('update:lyricsOverwriteExisting', ($event.target as HTMLInputElement).checked)"
          />
          <span>允许覆盖已存在的歌词缓存或同名 <code>.lrc</code>（默认绝不覆盖）</span>
        </label>
        <div class="gov-modal-body">
          <div v-if="lyricsSearching" class="gov-empty-state">正在并发检索网易云 / QQ / 酷狗 / 酷我 / LRCLIB 同步歌词…</div>
          <div v-else-if="lyricsCandidates.length === 0" class="gov-empty-state">暂未找到匹配歌词，可调整关键词重试。</div>
          <div v-else class="gov-lyrics-cand-list">
            <div v-for="cand in lyricsCandidates" :key="cand.id" class="gov-lyrics-cand-card">
              <div class="gov-lyrics-cand-head">
                <div>
                  <strong>{{ cand.title }}</strong>
                  <small>
                    {{ cand.artist }}
                    <template v-if="cand.album"> · {{ cand.album }}</template>
                    <template v-if="cand.durationMs"> · {{ formatMs(cand.durationMs) }}</template>
                    <template v-if="cand.sourceLabel"> · {{ cand.sourceLabel }}</template>
                  </small>
                </div>
                <div class="gov-issue-actions">
                  <span class="gov-conf-badge" :class="cand.synced ? 'is-a' : 'is-b'">
                    {{ cand.synced ? '时间轴同步' : '纯文本' }}
                  </span>
                  <button
                    type="button"
                    class="gov-btn-primary"
                    :disabled="!!lyricsApplyingId"
                    @click="emit('apply-lyrics', cand)"
                  >
                    {{ lyricsApplyingId === cand.id ? '写入中…' : '采纳此歌词' }}
                  </button>
                </div>
              </div>
              <pre class="gov-lyrics-preview">{{ cand.previewLines.join('\n') }}</pre>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- 弹窗 9：双机共享盘治理快照同步（M5 Ultra ↔ M2 Max） -->
    <div v-if="snapshotModalOpen" class="gov-modal-backdrop" role="dialog" aria-modal="true" @click.self="snapshotModalOpen = false">
      <div class="gov-modal">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">双机协作同步 · 跨 SQLite Track ID 按相对路径自动重映射</p>
            <h3>双机共享盘治理快照同步</h3>
            <p class="gov-modal-desc">
              将本机全部乱码修复、艺人合并、WAV 标签、发烧版本徽章、首选版本锁定与 64KB 时长压缩导出为
              <code>.mousa-governance-snapshot.json.gz</code> 存入共享 NAS 根目录，另一台 Mac 一键导入即可完全同步。
            </p>
          </div>
          <button type="button" class="gov-btn-ghost" :disabled="snapshotSyncBusy" @click="snapshotModalOpen = false">关闭</button>
        </header>
        <p v-if="actionError" class="gov-banner is-error" role="alert">{{ actionError }}</p>
        <p v-if="actionNotice" class="gov-banner is-success" role="status">{{ actionNotice }}</p>
        <div v-if="lastSnapshotSync" class="gov-preview-stats">
          <span>快照路径：<strong>{{ lastSnapshotSync.filePath }}</strong></span>
          <span>叠加层：<strong>{{ lastSnapshotSync.overlaysCount.toLocaleString() }}</strong></span>
          <span>时长缓存：<strong>{{ lastSnapshotSync.durationsCount.toLocaleString() }}</strong></span>
          <span>首选版：<strong>{{ lastSnapshotSync.primaryEditionsCount }}</strong></span>
        </div>
        <footer class="gov-modal-foot">
          <button type="button" class="gov-btn-primary" :disabled="snapshotSyncBusy" @click="emit('export-snapshot')">
            {{ snapshotSyncBusy ? '处理中…' : '导出治理快照到共享盘' }}
          </button>
          <button type="button" class="gov-btn-subtle" :disabled="snapshotSyncBusy" @click="emit('import-snapshot')">
            {{ snapshotSyncBusy ? '处理中…' : '从共享盘导入治理快照' }}
          </button>
        </footer>
      </div>
    </div>
    </Teleport>
  </section>
</template>

<style scoped>
.gov-sacd-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  margin-bottom: 10px;
  border-radius: 10px;
  background: var(--mb-surface-subtle, rgba(128, 128, 128, 0.06));
}
.gov-card-live-meta {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 4px 0 8px;
}
.gov-card-live-text {
  display: block;
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--mb-text-muted, rgba(255, 255, 255, 0.65));
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.gov-card-hint-warn {
  display: inline-block;
  margin-top: 4px;
  font-size: 11.5px;
  color: var(--mb-warn-text, #f5b971);
}
</style>
