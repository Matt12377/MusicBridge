<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import type {
  LibraryGovernanceArtistAliasRule,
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
  LibraryGovernanceOnlineAlbumCandidate,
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
  coverSearching: boolean
  coverApplyingUrl: string
  coverOverwriteExisting: boolean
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
  removingRootId?: string
}>()

const emit = defineEmits<{
  back: []
  refresh: []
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
}>()

const aliasModalOpen = ref(false)
const newAliasInput = ref('')
const newCanonicalInput = ref('')
const aliasFilter = ref('')
const topRef = ref<HTMLElement | null>(null)
const detailPanelRef = ref<HTMLElement | null>(null)
const detailPulse = ref(false)
let detailPulseTimer: ReturnType<typeof setTimeout> | null = null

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
  'edition-badges': {
    label: '多版本发烧徽章',
    hint: '按 Roon 理念保留各独立版本专辑目录，自动提取版次/母带徽章（如 香港限量黑胶版、K2HD、Hi-Res 24-96、DSD），并用于推荐优选。',
    fixKind: 'extract-editions',
  },
  'missing-artwork': {
    label: '缺失专辑封面',
    hint: '优先 100% 补齐缺图专辑，写入标准 cover.jpg（不覆盖已有图片），Roon 同步识别。',
  },
  'low-res-artwork': {
    label: '低分辨率封面 (<400px)',
    hint: '可选升级为 1000×1000 高清官方封面，仅在确认替换时写入。',
  },
  'non-square-artwork': {
    label: '非方形扫描封面',
    hint: '长宽比偏差超过 15% 的扫描图，可选升级为标准方形封面。',
  },
  'rejected-files': {
    label: '扫描被拒文件诊断',
    hint: '仅展示只读诊断原因，方便排查损坏文件或非支持封装格式。',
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
  'edition-badges',
  'missing-artwork',
  'low-res-artwork',
  'non-square-artwork',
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
    case 'edition-badges': return h.editionPendingCount
    case 'missing-artwork': return h.artworkMissingCount
    case 'low-res-artwork': return h.artworkLowResCount
    case 'non-square-artwork': return h.artworkNonSquareCount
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
        <span>本地音乐</span>
      </button>
      <div class="gov-topbar-actions">
        <span class="gov-guard-pill">WAV 原格式保护 · 绝不转 FLAC</span>
        <span class="gov-guard-pill">整轨母带保留 · 录音可用</span>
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
          <span class="gov-count-pill" :class="health.artworkMissingCount > 0 ? 'is-alert' : 'is-good'">
            {{ health.artworkMissingCount > 0 ? `${health.artworkMissingCount} 张缺图` : '缺图已清零' }}
          </span>
        </div>
        <h3>专辑封面补齐与升级</h3>
        <p>
          优先补齐 {{ health.artworkMissingCount }} 张缺图专辑（写 <code>cover.jpg</code>）；
          另有 {{ health.artworkLowResCount }} 张低清图、{{ health.artworkNonSquareCount }} 张非方图可选升级。
        </p>
        <div class="gov-card-actions" @click.stop>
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
          <button type="button" class="gov-btn-ghost" @click="scrollToTop">
            ↑ 回到总览
          </button>
        </div>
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

            <!-- 缺失标签：支持按在线专辑曲目表对齐整个目录 -->
            <button
              v-else-if="item.bucket === 'missing-metadata' && item.rootId"
              type="button"
              class="gov-btn-subtle"
              @click="emit('open-folder-align', item)"
            >
              按在线曲目表对齐目录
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
              {{ item.bucket === 'missing-artwork' ? '搜图并补齐 cover.jpg' : '搜图升级高清封面' }}
            </button>
          </div>
        </div>

        <div v-if="issuePage.hasMore" class="gov-load-more">
          <button type="button" class="gov-btn-ghost" :disabled="issueLoading" @click="emit('load-more')">
            {{ issueLoading ? '加载中…' : `加载更多（已显示 ${issuePage.items.length} / ${issuePage.total.toLocaleString()}）` }}
          </button>
        </div>
      </div>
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

    <!-- 弹窗 3：专辑封面检索与 cover.jpg 写入 -->
    <div v-if="coverTarget" class="gov-modal-backdrop" role="dialog" aria-modal="true" @click.self="emit('close-cover-picker')">
      <div class="gov-modal is-wide">
        <header class="gov-modal-head">
          <div>
            <p class="section-kicker">标准 cover.jpg 写入（Mousa 与 Roon 原生识别）</p>
            <h3>{{ coverTarget.album || coverTarget.relativePath }}</h3>
            <p class="gov-modal-desc">目标目录：{{ coverTarget.relativePath }}</p>
          </div>
          <button type="button" class="gov-btn-ghost" @click="emit('close-cover-picker')">关闭</button>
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
            {{ coverSearching ? '搜索中…' : '搜索封面' }}
          </button>
        </form>
        <p v-if="actionError" class="gov-banner is-error" role="alert">{{ actionError }}</p>

        <label class="gov-overwrite-toggle">
          <input
            type="checkbox"
            :checked="coverOverwriteExisting"
            @change="emit('update:coverOverwriteExisting', ($event.target as HTMLInputElement).checked)"
          />
          <span>允许替换目录中已有的 <code>cover.jpg</code>（缺图补齐默认不勾选，升级糊图/非方图时勾选）</span>
        </label>

        <div class="gov-modal-body">
          <div v-if="coverSearching" class="gov-empty-state">正在从 Apple Music / 网易云检索高清官方封面…</div>
          <div v-else-if="coverCandidates.length === 0" class="gov-empty-state">
            暂未搜到匹配封面，可尝试精简关键词（例如只保留「艺人 专辑名」核心词）。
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
                {{ coverApplyingUrl === cand.imageUrl ? '正在写入…' : '写入 cover.jpg' }}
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
            <button type="submit" class="gov-btn-primary" :disabled="onlineAlbumsLoading">
              {{ onlineAlbumsLoading ? '检索中…' : '检索曲目表' }}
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
            </div>
          </div>

          <footer class="gov-modal-foot">
            <button type="button" class="gov-btn-ghost" :disabled="virtualCueApplying" @click="emit('back-virtual-cue-albums')">← 重选专辑</button>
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
    </Teleport>
  </section>
</template>
