<script setup lang="ts">
import { computed, inject } from 'vue'
import type {
  MousaHeartbeatMode,
  MousaHeartbeatSessionBatch,
  MousaHeartPlaylistEntry,
  MousaHeartPlaylistPage,
  MousaHeartSourceKind,
  MousaRecordingSummary,
} from '@music-bridge/contracts'
import { appearanceKey } from '../../appearance.js'
import { mousaArtworkKey } from '../../mousa-artwork-context.js'
import { canOpenRecordingAlbum } from '../../composables/catalog/resolveTrackAlbumTarget.js'
import { localRevealTrackIdFromRecording, useCorrections } from '../../manual-corrections.js'
import CoverMosaic from '../media/CoverMosaic.vue'
import SafeArtwork from '../SafeArtwork.vue'

const props = defineProps<{
  page: MousaHeartPlaylistPage
  loading: boolean
  syncing: boolean
  error?: string | null
  sourceFilter: MousaHeartSourceKind | 'all'
  query: string
  heartbeatSession?: MousaHeartbeatSessionBatch | null
  heartbeatLoading?: boolean
  heartbeatMode?: MousaHeartbeatMode
  heartbeatLocalOnly?: boolean
}>()

const emit = defineEmits<{
  back: []
  'update:sourceFilter': [source: MousaHeartSourceKind | 'all']
  'update:query': [query: string]
  sync: []
  'open-daily35': []
  play: [recording: MousaRecordingSummary]
  'play-all': [shuffle: boolean]
  'start-heartbeat': [recording?: MousaRecordingSummary]
  'change-heartbeat-mode': [mode: MousaHeartbeatMode]
  'toggle-heartbeat-local-only': [localOnly: boolean]
  'stop-heartbeat': []
  'open-album': [recording: MousaRecordingSummary]
  'unheart-source': [entry: MousaHeartPlaylistEntry, sourceKind: MousaHeartSourceKind, sourceEntityId: string]
  'load-more': []
}>()

const appearance = inject(appearanceKey, undefined)
const mousaArtwork = inject(mousaArtworkKey, undefined)
const corrections = useCorrections()
const isAppleStyle = computed(() => appearance?.style.value === 'apple' || appearance?.style.value === 'coda')

const heroMosaicSrcs = computed<string[]>(() => {
  const items = props.page.items
  if (mousaArtwork) return mousaArtwork.resolveRecordings(items.map(i => i.recording), 4)
  return items.map(i => i.recording.artworkUrl).filter((u): u is string => Boolean(u)).slice(0, 4)
})

function entryArtworkSrc(entry: MousaHeartPlaylistEntry): string | undefined {
  return mousaArtwork?.resolveRecording(entry.recording) ?? entry.recording.artworkUrl
}

const sourceOptions: readonly { id: MousaHeartSourceKind | 'all'; label: string }[] = [
  { id: 'all', label: '全部来源' },
  { id: 'netease', label: '网易云' },
  { id: 'local', label: '本地音乐' },
  { id: 'roon', label: 'Roon' },
  { id: 'mobile', label: 'iPhone' },
]

function sourceLabel(kind: MousaHeartSourceKind, audioFormat?: string): string {
  if (kind === 'local') return audioFormat ? `本地 ${audioFormat}` : '本地'
  if (kind === 'netease') return '网易云'
  if (kind === 'roon') return 'Roon'
  return 'iPhone'
}

function formatDuration(durationMs: number | undefined): string {
  if (!durationMs || durationMs <= 0) return '—'
  const totalSec = Math.floor(durationMs / 1000)
  return `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, '0')}`
}
</script>

<template>
  <section class="view view-playlist mousa-hearts-view" aria-labelledby="mousa-hearts-heading">
    <button type="button" class="back-link" :aria-label="isAppleStyle ? '返回' : '返回本地音乐'" @click="emit('back')">
      <i v-if="isAppleStyle" class="bi bi-chevron-left" aria-hidden="true"></i>
      <template v-else>← 返回本地音乐</template>
    </button>

    <div class="playlist-detail-hero">
      <div class="playlist-detail-art mousa-hearts-hero-art">
        <CoverMosaic
          v-if="heroMosaicSrcs.length"
          :srcs="heroMosaicSrcs"
          alt="Mousa 红心歌单封面"
          fallback-gradient="linear-gradient(135deg, #fa2d48 0%, #9b1c3c 100%)"
          fallback-icon="heart"
        />
        <div v-else class="mousa-hearts-hero-glyph" aria-hidden="true"><i class="bi bi-heart-fill"></i></div>
      </div>
      <div class="playlist-detail-copy">
        <p class="section-kicker">Mousa 私人红心</p>
        <h2 id="mousa-hearts-heading">红心歌单</h2>
        <span class="playlist-count">{{ props.page.total }} 首私人红心录音</span>
        <div class="apple-playlist-actions">
          <button type="button" class="apple-circle-action" aria-label="随机播放红心歌单" title="随机播放" :disabled="!props.page.items.length" @click="emit('play-all', true)">
            <i class="bi bi-shuffle" aria-hidden="true"></i>
          </button>
          <button type="button" class="primary-button" :disabled="!props.page.items.length" @click="emit('play-all', false)">
            <i class="bi bi-play-fill" aria-hidden="true"></i> 播放
          </button>
          <button
            type="button"
            class="secondary-button mousa-pill-btn mousa-heartbeat-btn"
            :class="{ 'is-heartbeat-active': Boolean(props.heartbeatSession) }"
            :disabled="!props.page.items.length || props.heartbeatLoading"
            title="以红心为情绪锚点，穿插同氛围红心与未红心惊喜（本地无损优先）"
            @click="emit('start-heartbeat')"
          >
            <i class="bi bi-heart-pulse-fill" aria-hidden="true"></i>
            {{ props.heartbeatLoading ? '正在编排心动…' : '心动模式' }}
          </button>
          <button type="button" class="secondary-button mousa-pill-btn" @click="emit('open-daily35')">
            <i class="bi bi-stars" aria-hidden="true"></i> 今日私藏
          </button>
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

    <div class="mousa-filter-toolbar">
      <div class="mousa-source-chips" role="tablist" aria-label="按红心来源筛选">
        <button
          v-for="opt in sourceOptions"
          :key="opt.id"
          type="button"
          class="mousa-chip"
          :class="{ 'is-active': props.sourceFilter === opt.id }"
          @click="emit('update:sourceFilter', opt.id)"
        >
          {{ opt.label }}
          <span v-if="opt.id === 'all'" class="mousa-chip-count">{{ props.page.total }}</span>
          <span v-else-if="props.page.sourceCounts[opt.id] > 0" class="mousa-chip-count">{{ props.page.sourceCounts[opt.id] }}</span>
        </button>
      </div>
      <input
        type="search"
        class="mousa-inline-search"
        :value="props.query"
        placeholder="筛选歌名、艺人或专辑…"
        aria-label="筛选红心歌单"
        @input="emit('update:query', ($event.target as HTMLInputElement).value)"
      />
    </div>

    <p v-if="props.error" class="persistent-error">{{ props.error }}</p>

    <div v-if="props.loading && !props.page.items.length" class="empty-state" role="status">
      <span class="loading-line"></span>
      <p>正在读取私人红心歌单…</p>
    </div>

    <div v-else-if="!props.page.items.length" class="empty-state">
      <span class="empty-glyph" aria-hidden="true"><i class="bi bi-heart"></i></span>
      <h3>还没有红心歌曲</h3>
      <p>在本地曲库、今日私藏或手机端点亮喜欢的歌曲，所有红心都归属于你的 Mousa 私人账号。</p>
      <button type="button" class="secondary-button" @click="emit('open-daily35')">前往今日私藏</button>
    </div>

    <div v-else class="mousa-track-list" role="table" aria-label="Mousa 红心歌单">
      <div class="mousa-track-header" role="row">
        <span>歌曲</span>
        <span>艺人</span>
        <span>来源</span>
        <span class="mousa-col-duration">时长</span>
        <span class="visually-hidden">操作</span>
      </div>
      <div
        v-for="entry in props.page.items"
        :key="entry.recording.recordingId"
        class="mousa-track-row"
        role="row"
        tabindex="0"
        @dblclick="emit('play', entry.recording)"
        @keydown.enter.self="emit('play', entry.recording)"
      >
        <div class="mousa-track-song" role="cell">
          <SafeArtwork class="mousa-track-art" :src="entryArtworkSrc(entry)" :alt="`${entry.recording.title} 封面`" />
          <div class="mousa-track-meta">
            <strong>{{ entry.recording.title }}</strong>
            <small v-if="entry.recording.album">{{ entry.recording.album }}</small>
          </div>
        </div>
        <span class="mousa-track-artist" role="cell">{{ entry.recording.artists.join('、') }}</span>
        <div class="mousa-source-badges" role="cell">
          <span
            v-for="src in entry.sources"
            :key="`${src.sourceKind}:${src.sourceEntityId}`"
            class="mousa-source-badge"
            :class="`is-${src.sourceKind}`"
          >
            {{ sourceLabel(src.sourceKind, entry.recording.sources.find(s => s.sourceKind === src.sourceKind)?.audioFormat) }}
          </span>
        </div>
        <span class="mousa-track-duration" role="cell">{{ formatDuration(entry.recording.durationMs) }}</span>
        <div class="mousa-track-actions" role="cell">
          <button type="button" class="mousa-icon-btn" aria-label="播放" title="播放" @click.stop="emit('play', entry.recording)">
            <i class="bi bi-play-fill" aria-hidden="true"></i>
          </button>
          <button
            type="button"
            class="mousa-icon-btn mousa-icon-heartbeat"
            aria-label="以此歌开启心动模式"
            title="以此歌开启心动模式"
            :disabled="props.heartbeatLoading"
            @click.stop="emit('start-heartbeat', entry.recording)"
          >
            <i class="bi bi-heart-pulse" aria-hidden="true"></i>
          </button>
          <button
            v-if="canOpenRecordingAlbum(entry.recording)"
            type="button"
            class="mousa-icon-btn"
            aria-label="查看整张专辑"
            :title="entry.recording.album ? `查看整张专辑：${entry.recording.album}` : '查看整张专辑'"
            @click.stop="emit('open-album', entry.recording)"
          >
            <i class="bi bi-disc" aria-hidden="true"></i>
          </button>
          <button
            v-if="corrections && localRevealTrackIdFromRecording(entry.recording)"
            type="button"
            class="mousa-icon-btn"
            aria-label="在访达中打开所在文件夹"
            title="在访达中打开所在文件夹"
            @click.stop="corrections.reveal(localRevealTrackIdFromRecording(entry.recording))"
          >
            <i class="bi bi-folder2-open" aria-hidden="true"></i>
          </button>
          <button
            v-if="entry.sources[0]"
            type="button"
            class="mousa-icon-btn is-hearted"
            aria-label="取消该来源红心"
            title="取消该来源红心"
            @click.stop="emit('unheart-source', entry, entry.sources[0].sourceKind, entry.sources[0].sourceEntityId)"
          >
            <i class="bi bi-heart-fill" aria-hidden="true"></i>
          </button>
        </div>
      </div>
      <div v-if="props.page.hasMore" class="mousa-load-more">
        <button type="button" class="text-button" :disabled="props.loading" @click="emit('load-more')">加载更多红心歌曲</button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.mousa-hearts-hero-art { position: relative; overflow: hidden; display: grid; place-items: center; }
.mousa-hearts-hero-glyph { width: 100%; height: 100%; display: grid; place-items: center; background: linear-gradient(135deg, #fa2d48 0%, #9b1c3c 100%); color: #fff; font-size: 64px; }
.mousa-pill-btn { height: 34px; min-height: 34px; padding: 0 14px; border-radius: 999px; font-size: 12.5px; display: inline-flex; align-items: center; gap: 5px; }
.mousa-filter-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; margin: 0 0 16px; }
.mousa-source-chips { display: flex; flex-wrap: wrap; gap: 6px; }
.mousa-chip { height: 28px; padding: 0 11px; border-radius: 999px; border: 1px solid rgba(255, 255, 255, 0.1); background: rgba(255, 255, 255, 0.05); color: inherit; font-size: 12px; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; }
.mousa-chip.is-active { background: rgba(250, 45, 72, 0.18); border-color: rgba(250, 45, 72, 0.65); color: #ff455f; }
.mousa-chip-count { opacity: 0.7; font-size: 11px; font-variant-numeric: tabular-nums; }
.mousa-inline-search { height: 30px; min-width: 200px; max-width: 260px; padding: 0 12px; border-radius: 999px; border: 1px solid rgba(255, 255, 255, 0.12); background: rgba(255, 255, 255, 0.05); color: inherit; font-size: 12.5px; }
.mousa-track-list { width: 100%; min-width: 0; }
.mousa-track-header { display: grid; grid-template-columns: minmax(220px, 1.5fr) minmax(110px, 0.85fr) minmax(110px, 0.8fr) 52px 168px; gap: 12px; height: 30px; padding: 0 10px; align-items: center; border-bottom: 1px solid rgba(255, 255, 255, 0.08); font-size: 11.5px; opacity: 0.55; }
.mousa-track-row { display: grid; grid-template-columns: minmax(220px, 1.5fr) minmax(110px, 0.85fr) minmax(110px, 0.8fr) 52px 168px; gap: 12px; height: 54px; padding: 0 10px; align-items: center; border-radius: 6px; border-bottom: 1px solid rgba(255, 255, 255, 0.055); transition: background-color 120ms ease; }
.mousa-track-row:hover, .mousa-track-row:focus-within { background: rgba(255, 255, 255, 0.06); }
.mousa-track-song { display: flex; align-items: center; gap: 11px; min-width: 0; }
.mousa-track-art { width: 40px; height: 40px; flex: 0 0 40px; border-radius: 6px; overflow: hidden; background: rgba(128, 128, 128, 0.14); }
.mousa-track-art :deep(img) { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: block; }
.mousa-track-meta { min-width: 0; display: grid; gap: 1px; }
.mousa-track-meta strong { font-size: 13.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mousa-track-meta small { font-size: 11.5px; opacity: 0.56; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mousa-track-artist { font-size: 13px; opacity: 0.68; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mousa-source-badges { display: flex; flex-wrap: wrap; gap: 4px; }
.mousa-source-badge { padding: 2px 7px; border-radius: 999px; font-size: 11px; background: rgba(255, 255, 255, 0.08); }
.mousa-source-badge.is-local { background: rgba(52, 211, 153, 0.16); color: #34d399; }
.mousa-source-badge.is-netease { background: rgba(250, 45, 72, 0.16); color: #ff6b81; }
.mousa-source-badge.is-roon { background: rgba(139, 92, 246, 0.18); color: #c4b5fd; }
.mousa-col-duration, .mousa-track-duration { text-align: right; font-size: 12.5px; opacity: 0.52; font-variant-numeric: tabular-nums; }
.mousa-track-actions { display: flex; align-items: center; justify-content: flex-end; gap: 4px; }
.mousa-icon-btn { width: 30px; height: 30px; border: 0; border-radius: 999px; background: transparent; color: inherit; display: grid; place-items: center; cursor: pointer; opacity: 0.72; }
.mousa-icon-btn:hover { background: rgba(255, 255, 255, 0.1); opacity: 1; }
.mousa-icon-btn.is-hearted { color: #fa2d48; opacity: 1; }
.mousa-icon-heartbeat:hover { color: #fa2d48; }
.mousa-heartbeat-btn.is-heartbeat-active { background: rgba(250, 45, 72, 0.2); border-color: rgba(250, 45, 72, 0.55); color: #ff5670; }
.mousa-heartbeat-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px 14px; margin: 0 0 14px; padding: 10px 14px; border-radius: 10px; border: 1px solid rgba(250, 45, 72, 0.28); background: rgba(250, 45, 72, 0.08); font-size: 12.5px; }
.mousa-heartbeat-bar-info { display: flex; align-items: center; gap: 8px; min-width: 0; }
.mousa-heartbeat-pulse { color: #fa2d48; }
.mousa-heartbeat-meta { opacity: 0.78; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mousa-heartbeat-controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.mousa-hb-seg { display: inline-flex; padding: 2px; border-radius: 999px; background: rgba(128, 128, 128, 0.16); }
.mousa-hb-seg-btn { border: 0; background: transparent; color: inherit; font-size: 11.5px; padding: 3px 9px; border-radius: 999px; cursor: pointer; opacity: 0.72; }
.mousa-hb-seg-btn.is-active { background: rgba(250, 45, 72, 0.24); color: #ff5c74; opacity: 1; font-weight: 600; }
.mousa-hb-toggle, .mousa-hb-exit { border: 1px solid rgba(255, 255, 255, 0.14); background: rgba(255, 255, 255, 0.05); color: inherit; font-size: 11.5px; padding: 4px 10px; border-radius: 999px; cursor: pointer; }
.mousa-hb-toggle.is-active { border-color: rgba(52, 211, 153, 0.55); background: rgba(52, 211, 153, 0.16); color: #34d399; }
.mousa-load-more { display: flex; justify-content: center; padding: 16px 0; }
</style>
