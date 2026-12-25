<script setup lang="ts">
import { computed, inject, ref, watch, type ObjectDirective } from 'vue'
import type {
  MousaDaily35Issue,
  MousaDaily35Item,
  MousaDaily35SlotTier,
  MousaHeartbeatMode,
  MousaHeartbeatSessionBatch,
  MousaHeartSourceKind,
  MousaRecordingSourceRef,
  MousaRecordingSummary,
  MousaTasteProfileSummary,
} from '@music-bridge/contracts'
import {
  daily35Groups, daily35Stats, radarLabel,
  type Daily35GroupId, type Daily35PlayRequest,
} from '../../composables/application/daily35Radar.js'
import { appearanceKey } from '../../appearance.js'
import { mousaArtworkKey } from '../../mousa-artwork-context.js'
import { canOpenRecordingAlbum } from '../../composables/catalog/resolveTrackAlbumTarget.js'
import { localRevealTrackIdFromRecording, useCorrections } from '../../manual-corrections.js'
import CoverMosaic from '../media/CoverMosaic.vue'
import SafeArtwork from '../SafeArtwork.vue'

const props = defineProps<{
  issue: MousaDaily35Issue | null
  queuePreview?: string
  profile?: MousaTasteProfileSummary | null
  loading: boolean
  error?: string | null
  auditionExcludeMode: boolean
  localOnly?: boolean
  heartbeatSession?: MousaHeartbeatSessionBatch | null
  heartbeatLoading?: boolean
  heartbeatMode?: MousaHeartbeatMode
  heartbeatLocalOnly?: boolean
}>()

const emit = defineEmits<{
  back: []
  refresh: []
  'sync-hearts': []
  'open-hearts': []
  'open-netease-daily': []
  'toggle-audition-mode': [enabled: boolean]
  'toggle-local-only': [enabled: boolean]
  'start-heartbeat': [recording?: MousaRecordingSummary]
  'change-heartbeat-mode': [mode: MousaHeartbeatMode]
  'toggle-heartbeat-local-only': [localOnly: boolean]
  'stop-heartbeat': []
  visible: [item: MousaDaily35Item]
  play: [request: Daily35PlayRequest]
  'toggle-heart': [item: MousaDaily35Item]
  'open-album': [recording: MousaRecordingSummary]
  dislike: [recording: MousaRecordingSummary, slotIndex: number]
}>()

// 播放列表可能在首页预载。只有处于前台且持续可见的行才算曝光。
const disconnectors = new WeakMap<HTMLElement,()=>void>()
const vVisibleItem: ObjectDirective<HTMLElement,MousaDaily35Item> = {
  mounted(el,binding) {
    if (typeof IntersectionObserver==='undefined') return
    let timer:ReturnType<typeof setTimeout>|undefined
    let visible=false
    const sample=()=>{
      clearTimeout(timer)
      if (visible && !document.hidden) timer=setTimeout(()=>{
        if (visible && !document.hidden && el.isConnected) emit('visible',binding.value)
      },800)
    }
    const io=new IntersectionObserver(entries=>{
      visible=(entries.at(-1)?.intersectionRatio??0)>=0.6
      sample()
    },{threshold:0.6})
    io.observe(el)
    document.addEventListener('visibilitychange',sample)
    disconnectors.set(el,()=>{ clearTimeout(timer);io.disconnect();document.removeEventListener('visibilitychange',sample) })
  },
  unmounted(el) { disconnectors.get(el)?.();disconnectors.delete(el) },
}

const appearance = inject(appearanceKey, undefined)
const mousaArtwork = inject(mousaArtworkKey, undefined)
const corrections = useCorrections()
const isAppleStyle = computed(() => appearance?.style.value === 'apple' || appearance?.style.value === 'coda')
const expandedSlot = ref<number | null>(null)
const selectedGroup = ref<Daily35GroupId>('all')
const groups = computed(() => daily35Groups(props.issue?.items ?? []))
const activeGroup = computed(() => groups.value.find(g => g.id === selectedGroup.value) ?? groups.value[0]!)
const visibleItems = computed(() => activeGroup.value.items)
const playLabel = computed(() => activeGroup.value.id === 'all' ? '今日私藏' : activeGroup.value.label)
const stats = computed(() => daily35Stats(visibleItems.value))

watch([() => props.issue?.accountDomain, () => props.issue?.issueId, () => props.issue?.revision], () => {
  selectedGroup.value = 'all'
  expandedSlot.value = null
})
watch(selectedGroup, () => { expandedSlot.value = null })

function play(shuffle: boolean, start?: MousaDaily35Item) {
  if (!props.issue || !visibleItems.value.length) return
  emit('play', { issue: props.issue, group: activeGroup.value.id, start, shuffle })
}

function onRowDoubleClick(event: MouseEvent, item: MousaDaily35Item) {
  if ((event.target as HTMLElement | null)?.closest('button')) return
  play(false, item)
}

const heroMosaicSrcs = computed<string[]>(() => {
  const items = visibleItems.value
  if (mousaArtwork) return mousaArtwork.resolveRecordings(items.map(i => i.recording), 4)
  return items.map(i => i.recording.artworkUrl).filter((u): u is string => Boolean(u)).slice(0, 4)
})

function itemArtworkSrc(item: MousaDaily35Item): string | undefined {
  return mousaArtwork?.resolveRecording(item.recording) ?? item.recording.artworkUrl
}

function tierLabel(tier: MousaDaily35SlotTier): string {
  if (tier === 'core') return '强匹配'
  if (tier === 'adjacent') return '相邻'
  return '探索'
}

function sourceShort(kind: MousaHeartSourceKind, audioFormat?: string, isCueSegment?: boolean): string {
  if (kind === 'local') {
    const base = audioFormat || '本地'
    return isCueSegment ? `${base}·CUE` : base
  }
  if (kind === 'netease') return '网易云'
  if (kind === 'roon') return 'Roon'
  return 'iPhone'
}

function uniqueSourceTags(sources: readonly MousaRecordingSourceRef[]): Array<{ key: string; label: string; isCue: boolean; isLocal: boolean }> {
  const out: Array<{ key: string; label: string; isCue: boolean; isLocal: boolean }> = []
  const seen = new Set<string>()
  for (const src of sources) {
    const label = sourceShort(src.sourceKind, src.audioFormat, src.isCueSegment)
    if (seen.has(label)) continue
    seen.add(label)
    out.push({
      key: `${src.sourceKind}:${label}`,
      label,
      isCue: Boolean(src.isCueSegment),
      isLocal: src.sourceKind === 'local',
    })
    if (out.length >= 2) break
  }
  return out
}

const GENRE_LABEL_MAP: Record<string, string> = {
  pop: '流行',
  rock: '摇滚',
  jazz: '爵士',
  classical: '古典',
  folk: '民谣',
  electronic: '电子',
  'r&b': 'R&B',
  rnb: 'R&B',
  'hip-hop': '嘻哈',
  hiphop: '嘻哈',
  rap: '说唱',
  soundtrack: '原声',
  ost: '原声',
  ballad: '抒情',
  cantopop: '粤语流行',
  mandopop: '华语流行',
  'j-pop': '日本流行',
  jpop: '日本流行',
  'k-pop': '韩国流行',
  kpop: '韩国流行',
  blues: '蓝调',
  soul: '灵魂乐',
  metal: '金属',
  country: '乡村',
  ambient: '氛围',
  acoustic: '原声不插电',
  indie: '独立',
}

function formatGenreLabel(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  return GENRE_LABEL_MAP[trimmed.toLowerCase()] ?? trimmed
}

const ACOUSTIC_CHANNELS = new Set(['audio-neighbor', 'acoustic-genre', 'album-label-sibling', 'personal-attribute', 'bridge-exploration'])

function isAcousticItem(item: MousaDaily35Item): boolean {
  return item.recallChannels.some(c => ACOUSTIC_CHANNELS.has(c))
}

function channelLabel(ch: string): string {
  switch (ch) {
    case 'personal-return': return '个人重温'
    case 'netease-daily': return '云端协同推荐'
    case 'netease-heartbeat': return '心动协同'
    case 'netease-simi-song': return '歌单高共现'
    case 'netease-simi-artist': return '相似艺人代表作'
    case 'netease-simi-playlist': return '同歌单延伸'
    case 'netease-artist-top': return '艺人代表作'
    case 'user-playlist-cooccurrence': return '自建歌单共现'
    case 'audio-neighbor': return 'CLAP 声学近邻'
    case 'personal-attribute': return '私人声学属性'
    case 'acoustic-genre': return '声学流派'
    case 'album-label-sibling': return '同专辑/厂牌'
    case 'personal-co-listen': return '私人共听'
    case 'bridge-exploration': return '跨风格声学桥接'
    case 'local-library-meta': return '本地曲库'
    case 'local-deep-cut': return '本地深曲'
    case 'exploration': return '新鲜探索'
    default: return ch
  }
}

function familiarityLabel(f: MousaDaily35Item['familiarity']): string | null {
  if (f === 'unheard_in_mousa') return '在 Mousa 尚未有效听过'
  if (f === 'hearted') return '入选时已点红心'
  if (f === 'long_unheard') return '久未播放'
  if (f === 'heard_unhearted') return '听过'
  return null
}

const activeIndexVersion = computed(() => props.issue?.indexVersion || props.profile?.indexVersion || null)
const needsAcousticRefresh = computed(() => Boolean(props.issue && !props.issue.indexVersion && props.profile?.indexVersion))
const acousticMatchCount = computed(() => visibleItems.value.filter(isAcousticItem).length)

const topGenres = computed<string[]>(() => {
  const out: string[] = []
  const seen = new Set<string>()
  for (const cluster of props.profile?.interestClusters ?? []) {
    const label = cluster.label?.trim()
    if (!label || seen.has(label)) continue
    seen.add(label)
    out.push(label)
    if (out.length >= 3) break
  }
  if (out.length < 3) {
    for (const entry of props.profile?.topGenres ?? []) {
      const label = formatGenreLabel(entry.genre)
      if (!label || seen.has(label)) continue
      seen.add(label)
      out.push(label)
      if (out.length >= 3) break
    }
  }
  return out
})

const attributeBadges = computed<string[]>(() => {
  const attrs = props.profile?.attributePreferences ?? []
  return attrs
    .filter(a => a.confidence === 'high' || a.confidence === 'medium')
    .slice(0, 2)
    .map(a => a.label)
})

const degradationNotice = computed<string | null>(() => {
  const reasons = props.issue?.degradationReasons ?? []
  if (reasons.includes('cold_start_stratified_exploration')) {
    return '先从不同风格听起。点亮红心、主动回听，都能帮下一期选得更准。'
  }
  if (reasons.includes('qualified_exploration_insufficient')) {
    return '这期适合探索的歌曲较少，多选了一些你偏爱的风格。'
  }
  return null
})

const acousticTooltip = computed(() => {
  const parts: string[] = []
  if (props.profile?.indexedTrackCount) {
    const cuePart = props.profile.indexedCueTrackCount
      ? `（含 ${props.profile.indexedCueTrackCount.toLocaleString()} 首整轨 CUE）`
      : ''
    parts.push(`声学索引已建库 ${props.profile.indexedTrackCount.toLocaleString()} 首${cuePart}`)
  }
  if (activeIndexVersion.value) {
    parts.push(`版本 ${activeIndexVersion.value}`)
  }
  return parts.join(' · ') || 'CLAP 声学向量 + 物理 DSP 已启用'
})

const friendlyError = computed<string | null>(() => {
  const raw = props.error?.trim()
  if (!raw) return null
  if (/(?:Error invoking remote method|PublicIpcError|INTERNAL_ERROR|Core request failed|NOT_READY|timed?\s*out)/iu.test(raw)) {
    return '今日私藏正在准备中，点击重试即可获取最新歌单。'
  }
  return raw
})

function formatDuration(durationMs: number | undefined): string {
  if (!durationMs || durationMs <= 0) return '—'
  const totalSec = Math.floor(durationMs / 1000)
  return `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, '0')}`
}

function toggleReason(slotIndex: number): void {
  expandedSlot.value = expandedSlot.value === slotIndex ? null : slotIndex
}
</script>

<template>
  <section class="view view-playlist mousa-daily35-view" aria-labelledby="mousa-daily35-heading">
    <button type="button" class="back-link" :aria-label="isAppleStyle ? '返回' : '返回本地音乐'" @click="emit('back')">
      <i v-if="isAppleStyle" class="bi bi-chevron-left" aria-hidden="true"></i>
      <template v-else>← 返回本地音乐</template>
    </button>

    <div class="playlist-detail-hero mousa-daily35-hero">
      <div class="playlist-detail-art mousa-daily35-hero-art">
        <CoverMosaic
          v-if="heroMosaicSrcs.length"
          :srcs="heroMosaicSrcs"
          alt="Mousa 今日私藏封面"
          fallback-gradient="linear-gradient(135deg, #222228 0%, #fa2d48 100%)"
          :fallback-text="String(visibleItems.length || 35)"
        />
        <div v-else class="mousa-daily35-hero-glyph" aria-hidden="true"><span>{{ visibleItems.length || 35 }}</span></div>
      </div>

      <div class="playlist-detail-copy mousa-daily35-copy">
        <p class="section-kicker">Mousa · {{ props.issue?.recommendationDate ?? '今日' }}</p>
        <h2 id="mousa-daily35-heading">
          今日私藏
          <span v-if="groups.length > 1" class="mousa-version">
            {{ props.issue?.policyVersion === 'daily35-radar-v3.0' ? '3.0' : '2.0' }}
          </span>
        </h2>

        <div v-if="props.issue && visibleItems.length" class="mousa-hero-summary" role="status">
          <span v-if="activeGroup.id !== 'all'">{{ activeGroup.label }} · </span>
          <span>{{ visibleItems.length }} 首</span>
          <template v-if="stats.discovery || stats.returning">
            <span class="mousa-sep" aria-hidden="true">·</span>
            <span v-if="stats.returning">{{ stats.returning }} 首重温</span>
            <span v-if="stats.discovery" title="在 Mousa 尚未有效听过">{{ stats.discovery }} 首发现</span>
            <span v-if="stats.unknown">{{ stats.unknown }} 首待了解</span>
          </template>
          <span v-else-if="activeGroup.id === 'all'" class="mousa-tier-summary">
            {{ props.issue.tierCounts.core }} 强匹配 / {{ props.issue.tierCounts.adjacent }} 相邻 / {{ props.issue.tierCounts.explore }} 探索
          </span>
          <span v-if="props.issue.revision > 1" class="mousa-revision">第 {{ props.issue.revision }} 版</span>
          <template v-if="activeIndexVersion">
            <span class="mousa-sep" aria-hidden="true">·</span>
            <span class="mousa-acoustic-inline" :title="acousticTooltip">
              <i class="bi bi-soundwave" aria-hidden="true"></i>
              <template v-if="props.issue.indexVersion">声学匹配 {{ acousticMatchCount }}/{{ visibleItems.length }}</template>
              <template v-else>声学引擎就绪</template>
            </span>
          </template>
        </div>
        <p v-else class="mousa-hero-summary">
          重温喜欢的声音，发现曲库里的新歌。
        </p>

        <div v-if="topGenres.length || attributeBadges.length || needsAcousticRefresh" class="mousa-taste-row">
          <span v-for="genre in topGenres" :key="genre" class="mousa-genre-chip">{{ genre }}</span>
          <span v-for="attr in attributeBadges" :key="attr" class="mousa-genre-chip">{{ attr }}</span>
          <button
            v-if="needsAcousticRefresh"
            type="button"
            class="mousa-acoustic-upgrade-btn"
            :disabled="props.loading"
            @click="emit('refresh')"
          >
            升级至声学推荐 →
          </button>
        </div>

        <div class="apple-playlist-actions mousa-hero-actions">
          <div class="mousa-primary-actions">
            <button type="button" class="primary-button mousa-play-btn" :aria-label="`播放${playLabel}`" :disabled="!visibleItems.length" @click="play(false)">
              <i class="bi bi-play-fill" aria-hidden="true"></i> {{ activeGroup.id === 'all' ? '播放全部' : '播放此组' }}
            </button>
            <button type="button" class="apple-circle-action" :aria-label="`随机播放${playLabel}`" :title="`随机播放${playLabel}`" :disabled="visibleItems.length < 2" @click="play(true)">
              <i class="bi bi-shuffle" aria-hidden="true"></i>
            </button>
            <button
              type="button"
              class="apple-circle-action"
              :class="{ 'is-spinning': props.loading }"
              aria-label="换一批今日私藏"
              title="换一批今日私藏"
              :disabled="props.loading"
              @click="emit('refresh')"
            >
              <i class="bi bi-arrow-clockwise" aria-hidden="true"></i>
            </button>
          </div>

          <span class="mousa-action-divider" aria-hidden="true"></span>

          <div class="mousa-secondary-actions">
            <button
              type="button"
              class="secondary-button mousa-pill-btn mousa-heartbeat-btn"
              :class="{ 'is-heartbeat-active': Boolean(props.heartbeatSession) }"
              :disabled="props.heartbeatLoading"
              title="开启实时心动电台：红心与惊喜动态穿插，本地无损优先"
              @click="emit('start-heartbeat')"
            >
              <i class="bi bi-heart-pulse-fill" aria-hidden="true"></i>
              {{ props.heartbeatLoading ? '正在编排心动…' : '心动模式' }}
            </button>
            <button
              type="button"
              class="secondary-button mousa-pill-btn"
              :class="{ 'is-local-only-on': Boolean(props.localOnly) }"
              :aria-pressed="Boolean(props.localOnly)"
              title="切换本地无损优先（含云端补全）或仅播放本地曲库无损原件"
              @click="emit('toggle-local-only', !props.localOnly)"
            >
              <i class="bi bi-hdd-fill" aria-hidden="true"></i>
              {{ props.localOnly ? '仅本地无损' : '本地优先' }}
            </button>
            <button
              type="button"
              class="secondary-button mousa-pill-btn"
              :class="{ 'is-audition-on': props.auditionExcludeMode }"
              :aria-pressed="props.auditionExcludeMode"
              title="开启后，试音、比较母带或测试音箱不计入口味画像"
              @click="emit('toggle-audition-mode', !props.auditionExcludeMode)"
            >
              <i class="bi bi-ear" aria-hidden="true"></i>
              {{ props.auditionExcludeMode ? '试音模式 · 不计口味' : '试音不计口味' }}
            </button>
            <button type="button" class="secondary-button mousa-pill-btn" @click="emit('open-hearts')">
              <i class="bi bi-heart-fill" aria-hidden="true"></i> 红心歌单
            </button>
          </div>
        </div>
      </div>
    </div>

    <div v-if="props.heartbeatSession" class="mousa-heartbeat-bar" role="status">
      <div class="mousa-heartbeat-bar-info">
        <i class="bi bi-heart-pulse-fill mousa-heartbeat-pulse" aria-hidden="true"></i>
        <strong>心动电台进行中</strong>
        <span class="mousa-heartbeat-meta">
          起点《{{ props.heartbeatSession.anchor.recording.title }}》· 本地无损 {{ Math.round(props.heartbeatSession.localMatchRate * 100) }}%
        </span>
      </div>
      <div class="mousa-heartbeat-controls">
        <div class="mousa-hb-seg" role="group" aria-label="心动探索比例">
          <button type="button" class="mousa-hb-seg-btn" :class="{ 'is-active': (props.heartbeatMode ?? 'balanced') === 'familiar' }" @click="emit('change-heartbeat-mode', 'familiar')">偏熟悉</button>
          <button type="button" class="mousa-hb-seg-btn" :class="{ 'is-active': (props.heartbeatMode ?? 'balanced') === 'balanced' }" @click="emit('change-heartbeat-mode', 'balanced')">均衡</button>
          <button type="button" class="mousa-hb-seg-btn" :class="{ 'is-active': (props.heartbeatMode ?? 'balanced') === 'discovery' }" @click="emit('change-heartbeat-mode', 'discovery')">偏探索</button>
        </div>
        <button
          type="button"
          class="mousa-hb-toggle"
          :class="{ 'is-active': Boolean(props.heartbeatLocalOnly) }"
          @click="emit('toggle-heartbeat-local-only', !props.heartbeatLocalOnly)"
        >
          {{ props.heartbeatLocalOnly ? '仅本地无损' : '本地优先' }}
        </button>
        <button type="button" class="mousa-hb-exit" title="退出心动模式" @click="emit('stop-heartbeat')">退出</button>
      </div>
    </div>

    <nav v-if="groups.length > 1" class="mousa-radar-groups" aria-label="本期歌单分组">
      <button
        v-for="group in groups" :key="group.id" type="button" class="mousa-radar-group"
        :aria-pressed="activeGroup.id === group.id"
        :aria-label="`${group.label}，${group.items.length} 首`"
        @click="selectedGroup = group.id"
      >
        {{ group.label }} <span>{{ group.items.length }}</span>
      </button>
    </nav>

    <p v-if="props.queuePreview" class="mousa-queue-preview" role="status" :title="props.queuePreview">
      <i class="bi bi-music-note-list" aria-hidden="true"></i> {{ props.queuePreview }}
    </p>

    <p v-if="props.issue?.status === 'stale_fallback'" class="mousa-soft-notice" role="status">
      <i class="bi bi-clock-history" aria-hidden="true"></i>
      <span>新歌单暂时无法加载，先听 {{ props.issue.recommendationDate }} 的歌单。</span>
    </p>

    <p v-if="degradationNotice" class="mousa-soft-notice" role="status">
      <i class="bi bi-stars" aria-hidden="true"></i>
      <span>{{ degradationNotice }}</span>
    </p>

    <div v-if="friendlyError" class="mousa-soft-notice is-warning" role="status" :title="props.error ?? undefined">
      <i class="bi bi-info-circle" aria-hidden="true"></i>
      <span>{{ friendlyError }}</span>
      <button type="button" class="mousa-inline-retry" :disabled="props.loading" @click="emit('refresh')">
        {{ props.loading ? '正在刷新…' : '重新获取' }}
      </button>
    </div>

    <div v-if="props.loading && !props.issue?.items.length" class="empty-state" role="status">
      <span class="loading-line"></span>
      <p>正在根据你的收听偏好编排今日私藏…</p>
    </div>

    <div v-else-if="!props.issue || props.issue.status === 'needs_seed'" class="empty-state">
      <span class="empty-glyph" aria-hidden="true"><i class="bi bi-heart"></i></span>
      <h3>先选一首你喜欢的歌</h3>
      <p>在本地曲库或歌单里点亮红心，或者主动听几首歌，让 Mousa 了解你的喜好。</p>
      <div class="mousa-empty-actions">
        <button type="button" class="primary-button" :disabled="props.loading" @click="emit('refresh')">刷新试听歌单</button>
        <button type="button" class="secondary-button" @click="emit('open-hearts')">打开红心歌单</button>
      </div>
    </div>

    <div v-else-if="!props.issue.items.length" class="empty-state">
      <span class="empty-glyph" aria-hidden="true">✦</span>
      <h3>暂时没有可播放的歌曲</h3>
      <p>确认本地曲库已扫描且有可播放的歌曲后，再试一次。</p>
      <button type="button" class="secondary-button" @click="emit('refresh')">重新获取</button>
    </div>

    <div v-else class="mousa-track-list" role="table" :aria-label="playLabel">
      <div class="mousa-daily-header" role="row">
        <span>#</span>
        <span>歌曲</span>
        <span>艺人</span>
        <span>来源与匹配</span>
        <span class="mousa-col-duration">时长</span>
        <span class="visually-hidden">操作</span>
      </div>
      <div
        v-for="(item, index) in visibleItems"
        :key="`${item.slotIndex}:${item.recording.recordingId}`"
        class="mousa-daily-row-wrap"
        :class="{ 'is-expanded': expandedSlot === item.slotIndex }"
      >
        <div
          :key="[props.issue.issueId,props.issue.revision,item.slotIndex,item.recording.recordingId].join(':')"
          v-visible-item="item"
          class="mousa-daily-row"
          role="row"
          tabindex="0"
          @dblclick="onRowDoubleClick($event, item)"
          @keydown.enter.self="play(false, item)"
        >
          <span class="mousa-slot-num" role="cell">{{ index + 1 }}</span>

          <div class="mousa-track-song" role="cell">
            <button
              type="button"
              class="mousa-row-thumb-btn"
              :class="`is-tier-${item.slotTier}`"
              :aria-label="`播放 ${item.recording.title}`"
              title="立即播放"
              @click.stop="$event.detail < 2 && play(false, item)"
            >
              <SafeArtwork
                class="mousa-row-thumb-art"
                :src="itemArtworkSrc(item)"
                :alt="`${item.recording.title} 封面`"
              />
              <span class="mousa-row-thumb-play" aria-hidden="true">
                <i class="bi bi-play-fill"></i>
              </span>
            </button>

            <div class="mousa-track-meta">
              <div class="mousa-title-line">
                <button
                  type="button" class="mousa-track-title" :title="item.recording.title"
                  :aria-label="`播放${item.recording.title}，${item.recording.artists.join('、')}`"
                  @click.stop="$event.detail < 2 && play(false, item)"
                >{{ item.recording.title }}</button>
                <span
                  v-for="marker in item.recording.versionMarkers.slice(0, 1)"
                  :key="marker"
                  class="mousa-ver-tag"
                >{{ marker }}</span>
              </div>
              <small :title="item.reasonText">{{ item.reasonText }}</small>
            </div>
          </div>

          <span
            class="mousa-track-artist"
            role="cell"
            :title="item.recording.album ? `${item.recording.artists.join('、')} · ${item.recording.album}` : item.recording.artists.join('、')"
          >
            {{ item.recording.artists.join('、') }}
          </span>

          <div class="mousa-tier-cell" role="cell">
            <span class="mousa-tier-pill" :class="`is-${item.slotTier}`">
              <span class="mousa-tier-dot" aria-hidden="true"></span>
              {{ radarLabel(item) }}
            </span>
            <span
              v-for="src in uniqueSourceTags(item.recording.sources)"
              :key="src.key"
              class="mousa-src-mini"
              :class="{ 'is-cue': src.isCue, 'is-local': src.isLocal }"
            >{{ src.label }}</span>
          </div>

          <span class="mousa-track-duration" role="cell">{{ formatDuration(item.recording.durationMs) }}</span>

          <div class="mousa-track-actions" role="cell">
            <button
              type="button"
              class="mousa-icon-btn mousa-action-hover"
              :class="{ 'is-active': expandedSlot === item.slotIndex }"
              :aria-expanded="expandedSlot === item.slotIndex"
              aria-label="查看推荐依据"
              title="查看推荐依据"
              @click.stop="toggleReason(item.slotIndex)"
            >
              <i class="bi bi-info-circle" aria-hidden="true"></i>
            </button>
            <button
              v-if="canOpenRecordingAlbum(item.recording)"
              type="button"
              class="mousa-icon-btn mousa-action-hover"
              aria-label="查看整张专辑"
              :title="item.recording.album ? `查看整张专辑：${item.recording.album}` : '查看整张专辑'"
              @click.stop="emit('open-album', item.recording)"
            >
              <i class="bi bi-disc" aria-hidden="true"></i>
            </button>
            <button
              v-if="corrections && localRevealTrackIdFromRecording(item.recording)"
              type="button"
              class="mousa-icon-btn mousa-action-hover"
              aria-label="在访达中打开所在文件夹"
              title="在访达中打开所在文件夹"
              @click.stop="corrections.reveal(localRevealTrackIdFromRecording(item.recording))"
            >
              <i class="bi bi-folder2-open" aria-hidden="true"></i>
            </button>
            <button
              type="button"
              class="mousa-icon-btn"
              :class="item.aggregatedLiked ? 'is-hearted' : 'mousa-action-hover'"
              :aria-label="item.aggregatedLiked ? '已红心' : '加入红心歌单'"
              :title="item.aggregatedLiked ? '取消红心' : '加入红心歌单'"
              @click.stop="emit('toggle-heart', item)"
            >
              <i :class="item.aggregatedLiked ? 'bi bi-heart-fill' : 'bi bi-heart'" aria-hidden="true"></i>
            </button>
            <button
              type="button"
              class="mousa-icon-btn mousa-action-hover"
              aria-label="不再推荐这版录音"
              title="不再推荐这版录音"
              @click.stop="emit('dislike', item.recording, item.slotIndex)"
            >
              <i class="bi bi-slash-circle" aria-hidden="true"></i>
            </button>
          </div>
        </div>

        <div v-if="expandedSlot === item.slotIndex" class="mousa-reason-drawer">
          <span><strong>入选依据</strong> {{ item.reasonText }}</span>
          <span v-if="item.radarKind"><strong>兴趣匹配</strong> {{ tierLabel(item.slotTier) }}</span>
          <span v-if="item.recording.sources.some(s => s.editionLabel)"><strong>发行版</strong> {{ Array.from(new Set(item.recording.sources.map(s => s.editionLabel).filter(Boolean))).join(' · ') }}</span>
          <span v-if="item.recording.primaryGenre">
            <strong>流派</strong> {{ formatGenreLabel(item.recording.primaryGenre) }}<template v-if="item.recording.subGenres?.length">（{{ item.recording.subGenres.slice(0, 2).map(formatGenreLabel).join(' · ') }}）</template>
          </span>
          <span v-if="item.evidenceTags?.length"><strong>听感与版次</strong> {{ item.evidenceTags.join(' · ') }}</span>
          <span v-if="item.recording.album"><strong>专辑</strong> {{ item.recording.album }}</span>
          <span v-if="familiarityLabel(item.familiarity)"><strong>熟悉度</strong> {{ familiarityLabel(item.familiarity) }}</span>
          <span v-if="item.analysisState === 'metadata_only'"><strong>分析状态</strong> 仅基于曲库资料（待声学建库后升级）</span>
          <span v-if="item.recallChannels.length"><strong>推荐来源</strong> {{ item.recallChannels.map(channelLabel).join(' / ') }}</span>
          <span v-if="item.replacedCount > 0"><strong>补位</strong> 第 {{ item.replacedCount }} 次替换</span>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.mousa-daily35-view {
  container-type: inline-size;
}
.mousa-version {
  display: inline-block;
  vertical-align: middle;
  padding: 3px 7px;
  border-radius: 6px;
  margin: 0 0 5px 2px;
  font-size: 12px;
  font-weight: 650;
  line-height: 1.15;
  letter-spacing: 0.02em;
  color: var(--mb-accent, #fa2d48);
  background: color-mix(in srgb, currentColor 10%, transparent);
}
.mousa-radar-groups {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 0 0 14px;
}
.mousa-queue-preview {
  margin: 0 0 12px;
  padding-inline: 10px;
  font-size: 12.5px;
  opacity: 0.78;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mousa-queue-preview i {
  color: var(--mb-accent, #fa2d48);
  margin-right: 4px;
}
.mousa-radar-group {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  min-height: 32px;
  padding: 6px 13px;
  font-size: 13px;
  font-weight: 520;
  border: 0;
  border-radius: 999px;
  cursor: pointer;
  color: var(--mb-text-secondary, inherit);
  background: transparent;
}
.mousa-radar-group span {
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
  opacity: 0.78;
}
.mousa-radar-group:hover {
  background: rgba(128, 128, 128, 0.09);
}
.mousa-radar-group[aria-pressed='true'] {
  background: color-mix(in srgb, var(--mb-accent, #fa2d48) 12%, transparent);
  color: var(--mb-accent, #fa2d48);
  font-weight: 650;
}
.mousa-radar-group:focus-visible,
.mousa-track-title:focus-visible {
  outline: 2px solid var(--mb-accent, #fa2d48);
  outline-offset: 2px;
}
.mousa-daily35-hero-art {
  position: relative;
  overflow: hidden;
  display: grid;
  place-items: center;
}
.mousa-daily35-hero-glyph {
  width: 100%;
  height: 100%;
  display: grid;
  place-items: center;
  background: linear-gradient(135deg, #222228 0%, #fa2d48 100%);
  color: #fff;
  font-size: 72px;
  font-weight: 800;
  letter-spacing: -0.04em;
}

.mousa-daily35-copy {
  gap: 8px;
}

.mousa-hero-summary {
  margin: 0;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  line-height: 1.5;
  opacity: 0.72;
  font-variant-numeric: tabular-nums;
}
.mousa-sep {
  opacity: 0.42;
}
.mousa-tier-summary {
  opacity: 0.9;
}
.mousa-acoustic-inline {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--mb-success, #30d158);
  font-weight: 560;
  opacity: 1;
}

.mousa-taste-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
}
.mousa-genre-chip {
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11.5px;
  background: rgba(128, 128, 128, 0.12);
  border: 1px solid rgba(128, 128, 128, 0.14);
  opacity: 0.84;
}
.mousa-acoustic-upgrade-btn {
  padding: 3px 10px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--mb-accent, #fa2d48) 45%, transparent);
  background: color-mix(in srgb, var(--mb-accent, #fa2d48) 12%, transparent);
  color: var(--mb-accent, #fa2d48);
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
}
.mousa-acoustic-upgrade-btn:hover {
  background: color-mix(in srgb, var(--mb-accent, #fa2d48) 20%, transparent);
}

.mousa-hero-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-top: 8px;
}
.mousa-primary-actions,
.mousa-secondary-actions {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.mousa-play-btn {
  padding-inline: 20px;
}
.mousa-action-divider {
  width: 1px;
  height: 20px;
  background: rgba(128, 128, 128, 0.24);
  margin: 0 2px;
}
.mousa-pill-btn {
  height: 34px;
  min-height: 34px;
  padding: 0 13px;
  border-radius: 999px;
  font-size: 12.5px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
}
.mousa-pill-btn.is-audition-on {
  background: rgba(251, 191, 36, 0.16) !important;
  border-color: rgba(251, 191, 36, 0.5) !important;
  color: #f59e0b !important;
}
.mousa-compare-link {
  font-size: 12.5px;
  opacity: 0.66;
  padding: 4px 6px;
}
.mousa-compare-link:hover {
  opacity: 1;
}
.apple-circle-action.is-spinning i {
  display: inline-block;
  animation: mousa-spin 0.9s linear infinite;
}
@keyframes mousa-spin {
  to {
    transform: rotate(360deg);
  }
}

.mousa-soft-notice {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 0 14px;
  padding: 10px 14px;
  border-radius: 10px;
  border: 1px solid rgba(128, 128, 128, 0.18);
  background: rgba(128, 128, 128, 0.08);
  font-size: 12.5px;
  line-height: 1.45;
}
.mousa-soft-notice.is-warning {
  border-color: rgba(245, 158, 11, 0.28);
  background: rgba(245, 158, 11, 0.08);
}
.mousa-soft-notice > i {
  opacity: 0.72;
  font-size: 14px;
  flex: 0 0 auto;
}
.mousa-soft-notice > span {
  flex: 1 1 auto;
  min-width: 0;
  opacity: 0.88;
}
.mousa-inline-retry {
  flex: 0 0 auto;
  height: 28px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid rgba(128, 128, 128, 0.28);
  background: rgba(128, 128, 128, 0.12);
  color: inherit;
  font-size: 12px;
  font-weight: 560;
  cursor: pointer;
}
.mousa-inline-retry:hover:not(:disabled) {
  background: rgba(128, 128, 128, 0.22);
}

.mousa-empty-actions {
  display: flex;
  gap: 10px;
  margin-top: 10px;
}

.mousa-track-list {
  display: grid;
}
.mousa-daily-header {
  display: grid;
  grid-template-columns: 32px minmax(230px, 1.65fr) minmax(110px, 0.78fr) minmax(132px, 0.82fr) 50px 158px;
  gap: 12px;
  height: 32px;
  padding: 0 10px;
  align-items: center;
  border-bottom: 1px solid rgba(128, 128, 128, 0.16);
  font-size: 11.5px;
  letter-spacing: 0.02em;
  opacity: 0.52;
}
.mousa-daily-row-wrap {
  border-bottom: 1px solid rgba(128, 128, 128, 0.09);
}
.mousa-daily-row-wrap.is-expanded {
  background: rgba(128, 128, 128, 0.045);
  border-radius: 8px;
}
.mousa-daily-row {
  display: grid;
  grid-template-columns: 32px minmax(230px, 1.65fr) minmax(110px, 0.78fr) minmax(132px, 0.82fr) 50px 158px;
  gap: 12px;
  height: 60px;
  padding: 0 10px;
  align-items: center;
  border-radius: 8px;
  transition: background-color 120ms ease;
}
.mousa-daily-row:hover,
.mousa-daily-row:focus-within {
  background: rgba(128, 128, 128, 0.09);
}

.mousa-slot-num {
  font-size: 12px;
  opacity: 0.44;
  font-variant-numeric: tabular-nums;
  text-align: center;
}

.mousa-track-song {
  display: flex;
  align-items: center;
  gap: 12px;
  min-width: 0;
}

.mousa-row-thumb-btn {
  position: relative;
  width: 44px;
  height: 44px;
  flex: 0 0 44px;
  padding: 0;
  border: 0;
  border-radius: 7px;
  overflow: hidden;
  display: block;
  cursor: pointer;
  color: inherit;
  background: linear-gradient(135deg, rgba(128, 128, 128, 0.2), rgba(128, 128, 128, 0.08));
  box-shadow: inset 0 0 0 0.5px rgba(128, 128, 128, 0.18);
  transition: transform 140ms cubic-bezier(0.23, 1, 0.32, 1);
}
.mousa-row-thumb-btn.is-tier-core {
  background: linear-gradient(135deg, rgba(250, 45, 72, 0.22), rgba(128, 128, 128, 0.1));
}
.mousa-row-thumb-btn.is-tier-adjacent {
  background: linear-gradient(135deg, rgba(56, 189, 248, 0.2), rgba(128, 128, 128, 0.1));
}
.mousa-row-thumb-btn.is-tier-explore {
  background: linear-gradient(135deg, rgba(245, 158, 11, 0.2), rgba(128, 128, 128, 0.1));
}
.mousa-row-thumb-btn:active {
  transform: scale(0.95);
}
.mousa-row-thumb-art {
  width: 100%;
  height: 100%;
  display: block;
}
.mousa-row-thumb-art :deep(img) {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}
.mousa-row-thumb-art :deep(.artwork-fallback) {
  font-size: 16px;
  opacity: 0.52;
}
.mousa-row-thumb-play {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: grid;
  place-items: center;
  background: rgba(10, 10, 14, 0.46);
  color: #fff;
  font-size: 17px;
  opacity: 0;
  transition: opacity 140ms ease;
}
.mousa-daily-row:hover .mousa-row-thumb-play,
.mousa-row-thumb-btn:focus-visible .mousa-row-thumb-play {
  opacity: 1;
}

.mousa-track-meta {
  min-width: 0;
  display: grid;
  gap: 2px;
}
.mousa-title-line {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.mousa-track-title {
  border: 0;
  background: transparent;
  padding: 0;
  text-align: left;
  color: inherit;
  cursor: pointer;
  font-size: 13.5px;
  font-weight: 560;
  line-height: 1.3;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mousa-track-title:hover {
  color: var(--mb-accent, #fa2d48);
}
.mousa-ver-tag {
  flex: 0 0 auto;
  max-width: 40%;
  text-overflow: ellipsis;
  overflow: hidden;
  white-space: nowrap;
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 10px;
  background: rgba(128, 128, 128, 0.14);
  opacity: 0.78;
}
.mousa-track-meta small {
  font-size: 11.5px;
  line-height: 1.35;
  opacity: 0.54;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mousa-track-artist {
  font-size: 13px;
  opacity: 0.72;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.mousa-tier-cell {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: nowrap;
  overflow: hidden;
}
.mousa-tier-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 560;
  flex: 0 0 auto;
  background: rgba(128, 128, 128, 0.11);
}
.mousa-tier-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  flex: 0 0 6px;
}
.mousa-tier-pill.is-core .mousa-tier-dot {
  background: #fa2d48;
}
.mousa-tier-pill.is-adjacent .mousa-tier-dot {
  background: #38bdf8;
}
.mousa-tier-pill.is-explore .mousa-tier-dot {
  background: #f59e0b;
}

.mousa-src-mini {
  font-size: 11px;
  opacity: 0.56;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.mousa-src-mini.is-local {
  font-variant-numeric: tabular-nums;
  font-weight: 520;
  opacity: 0.68;
}
.mousa-src-mini.is-cue {
  color: var(--mb-warning, #f59e0b);
  opacity: 0.9;
  font-weight: 600;
}

.mousa-col-duration,
.mousa-track-duration {
  text-align: right;
  font-size: 12.5px;
  opacity: 0.5;
  font-variant-numeric: tabular-nums;
}

.mousa-track-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 2px;
}
.mousa-icon-btn {
  width: 30px;
  height: 30px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: inherit;
  display: grid;
  place-items: center;
  cursor: pointer;
  opacity: 0.72;
  transition: opacity 130ms ease, background-color 120ms ease, transform 120ms ease;
}
.mousa-icon-btn.mousa-action-hover {
  opacity: 0;
}
.mousa-daily-row:hover .mousa-icon-btn.mousa-action-hover,
.mousa-daily-row:focus-within .mousa-icon-btn.mousa-action-hover,
.mousa-icon-btn.is-active {
  opacity: 0.72;
}
.mousa-icon-btn:hover {
  background: rgba(128, 128, 128, 0.16);
  opacity: 1 !important;
}
.mousa-icon-btn:active {
  transform: scale(0.94);
}
.mousa-icon-btn.is-hearted {
  color: #fa2d48;
  opacity: 1;
}
.mousa-icon-btn.is-active {
  color: var(--mb-accent, #fa2d48);
  opacity: 1;
}

.mousa-reason-drawer {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 18px;
  margin: 0 10px 10px 54px;
  padding: 10px 14px;
  border-radius: 8px;
  background: rgba(128, 128, 128, 0.07);
  font-size: 12px;
  line-height: 1.5;
  opacity: 0.84;
}
.mousa-reason-drawer strong {
  font-weight: 600;
  opacity: 0.68;
  margin-right: 4px;
}

.mousa-heartbeat-btn.is-heartbeat-active {
  background: rgba(250, 45, 72, 0.2);
  border-color: rgba(250, 45, 72, 0.55);
  color: #ff5670;
}
.mousa-pill-btn.is-local-only-on {
  border-color: rgba(52, 211, 153, 0.55);
  background: rgba(52, 211, 153, 0.14);
  color: #34d399;
}
.mousa-heartbeat-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 14px;
  margin: 0 0 14px;
  padding: 10px 14px;
  border-radius: 10px;
  border: 1px solid rgba(250, 45, 72, 0.28);
  background: rgba(250, 45, 72, 0.08);
  font-size: 12.5px;
}
.mousa-heartbeat-bar-info {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.mousa-heartbeat-pulse { color: #fa2d48; }
.mousa-heartbeat-meta { opacity: 0.78; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mousa-heartbeat-controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.mousa-hb-seg { display: inline-flex; padding: 2px; border-radius: 999px; background: rgba(128, 128, 128, 0.16); }
.mousa-hb-seg-btn { border: 0; background: transparent; color: inherit; font-size: 11.5px; padding: 3px 9px; border-radius: 999px; cursor: pointer; opacity: 0.72; }
.mousa-hb-seg-btn.is-active { background: rgba(250, 45, 72, 0.24); color: #ff5c74; opacity: 1; font-weight: 600; }
.mousa-hb-toggle, .mousa-hb-exit { border: 1px solid rgba(255, 255, 255, 0.14); background: rgba(255, 255, 255, 0.05); color: inherit; font-size: 11.5px; padding: 4px 10px; border-radius: 999px; cursor: pointer; }
.mousa-hb-toggle.is-active { border-color: rgba(52, 211, 153, 0.55); background: rgba(52, 211, 153, 0.16); color: #34d399; }

@container (max-width: 860px) {
  .mousa-action-divider {
    display: none;
  }
  .mousa-daily-header,
  .mousa-daily-row {
    grid-template-columns: 26px minmax(0, 1.55fr) minmax(0, 0.7fr) 99px 42px 158px;
    gap: 8px;
  }
  .mousa-src-mini {
    display: none;
  }
}
@container (max-width: 656px) {
  .mousa-daily-header,
  .mousa-daily-row {
    grid-template-columns: 22px minmax(0, 1fr) 94px 132px;
    gap: 6px;
    padding-inline: 4px;
  }
  .mousa-daily-header span:nth-child(3),
  .mousa-track-artist,
  .mousa-col-duration,
  .mousa-track-duration {
    display: none;
  }
  .mousa-icon-btn { width: 24px; }
  .mousa-radar-group { padding-inline: 9px; }
  .mousa-track-song { gap: 8px; }
}
</style>
