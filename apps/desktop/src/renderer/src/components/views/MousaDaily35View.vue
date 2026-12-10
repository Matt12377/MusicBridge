<script setup lang="ts">
import { computed, inject, ref } from 'vue'
import type {
  MousaDaily35Issue,
  MousaDaily35Item,
  MousaDaily35SlotTier,
  MousaHeartSourceKind,
  MousaRecordingSummary,
  MousaTasteProfileSummary,
} from '@music-bridge/contracts'
import { appearanceKey } from '../../appearance.js'
import { mousaArtworkKey } from '../../mousa-artwork-context.js'
import CoverMosaic from '../media/CoverMosaic.vue'
import SafeArtwork from '../SafeArtwork.vue'

const props = defineProps<{
  issue: MousaDaily35Issue | null
  profile?: MousaTasteProfileSummary | null
  loading: boolean
  error?: string | null
  auditionExcludeMode: boolean
}>()

const emit = defineEmits<{
  back: []
  refresh: []
  'sync-hearts': []
  'open-hearts': []
  'open-netease-daily': []
  'toggle-audition-mode': [enabled: boolean]
  play: [item: MousaDaily35Item]
  'play-all': [shuffle: boolean]
  'toggle-heart': [item: MousaDaily35Item]
  dislike: [recording: MousaRecordingSummary, slotIndex: number]
}>()

const appearance = inject(appearanceKey, undefined)
const mousaArtwork = inject(mousaArtworkKey, undefined)
const isAppleStyle = computed(() => appearance?.style.value === 'apple')
const expandedSlot = ref<number | null>(null)

const heroMosaicSrcs = computed<string[]>(() => {
  const items = props.issue?.items ?? []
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

const ACOUSTIC_CHANNELS = new Set(['audio-neighbor', 'acoustic-genre', 'album-label-sibling'])

function isAcousticItem(item: MousaDaily35Item): boolean {
  return item.recallChannels.some(c => ACOUSTIC_CHANNELS.has(c))
}

function channelLabel(ch: string): string {
  switch (ch) {
    case 'audio-neighbor': return 'CLAP 声学近邻'
    case 'acoustic-genre': return '四信号流派'
    case 'album-label-sibling': return '同专辑/厂牌'
    case 'netease-simi-song': return '相似单曲'
    case 'netease-simi-playlist': return '歌单共现'
    case 'netease-simi-artist': return '相似艺人'
    case 'netease-artist-top': return '艺人精选'
    case 'user-playlist-cooccurrence': return '自有歌单'
    case 'local-library-meta': return '本地曲库'
    case 'local-deep-cut': return '本地深曲'
    default: return ch
  }
}

const activeIndexVersion = computed(() => props.issue?.indexVersion || props.profile?.indexVersion || null)
const needsAcousticRefresh = computed(() => Boolean(props.issue && !props.issue.indexVersion && props.profile?.indexVersion))
const acousticMatchCount = computed(() => (props.issue?.items ?? []).filter(isAcousticItem).length)
const topGenres = computed(() => (props.profile?.topGenres ?? []).slice(0, 4))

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

    <div class="playlist-detail-hero">
      <div class="playlist-detail-art mousa-daily35-hero-art">
        <CoverMosaic
          v-if="heroMosaicSrcs.length"
          :srcs="heroMosaicSrcs"
          alt="Mousa 今日私藏封面"
          fallback-gradient="linear-gradient(135deg, #222228 0%, #fa2d48 100%)"
          fallback-text="35"
        />
        <div v-else class="mousa-daily35-hero-glyph" aria-hidden="true"><span>35</span></div>
      </div>
      <div class="playlist-detail-copy">
        <p class="section-kicker">Mousa 个人推荐 · {{ props.issue?.recommendationDate ?? '今日' }}</p>
        <h2 id="mousa-daily35-heading">今日私藏</h2>
        <span v-if="props.issue && props.issue.items.length" class="playlist-count">
          {{ props.issue.recommendationDate }} · 第 {{ props.issue.revision }} 版 · {{ props.issue.items.length }} 首
          （{{ props.issue.tierCounts.core }} 强匹配 · {{ props.issue.tierCounts.adjacent }} 相邻 · {{ props.issue.tierCounts.explore }} 探索）
        </span>
        <span v-else class="playlist-count">红心驱动的跨源个人歌单，与网易云原日推独立运行</span>

        <div v-if="activeIndexVersion" class="mousa-acoustic-strip" role="status">
          <span class="mousa-acoustic-badge" :title="`声学索引版本：${activeIndexVersion}`">
            <i class="bi bi-soundwave" aria-hidden="true"></i>
            声学引擎已接入 · CLAP + 物理 DSP
          </span>
          <span v-if="props.profile?.indexedTrackCount" class="mousa-acoustic-meta">
            已建库 {{ props.profile.indexedTrackCount.toLocaleString() }} 首
            <template v-if="props.profile.indexedCueTrackCount">（含 {{ props.profile.indexedCueTrackCount.toLocaleString() }} 首整轨 CUE）</template>
          </span>
          <span v-if="props.issue?.indexVersion && props.issue.items.length" class="mousa-acoustic-meta">
            本期 {{ acousticMatchCount }}/{{ props.issue.items.length }} 首声学/流派命中
          </span>
          <button
            v-if="needsAcousticRefresh"
            type="button"
            class="mousa-acoustic-upgrade-btn"
            :disabled="props.loading"
            @click="emit('refresh')"
          >
            点击升级今日歌单 →
          </button>
          <span v-for="g in topGenres" :key="g.genre" class="mousa-genre-chip">{{ g.genre }}</span>
        </div>

        <div class="apple-playlist-actions mousa-hero-actions">
          <button type="button" class="apple-circle-action" aria-label="随机播放今日私藏" title="随机播放" :disabled="!props.issue?.items.length" @click="emit('play-all', true)">
            <i class="bi bi-shuffle" aria-hidden="true"></i>
          </button>
          <button type="button" class="primary-button" :disabled="!props.issue?.items.length" @click="emit('play-all', false)">
            <i class="bi bi-play-fill" aria-hidden="true"></i> 播放
          </button>
          <button type="button" class="apple-circle-action" aria-label="换一批今日私藏" title="换一批今日私藏" :disabled="props.loading" @click="emit('refresh')">
            <i class="bi bi-arrow-clockwise" aria-hidden="true"></i>
          </button>
          <button
            type="button"
            class="secondary-button mousa-pill-btn"
            :class="{ 'is-audition-on': props.auditionExcludeMode }"
            :aria-pressed="props.auditionExcludeMode"
            title="开启后，试音、比较母带或测试音箱不计入口味画像"
            @click="emit('toggle-audition-mode', !props.auditionExcludeMode)"
          >
            <i class="bi bi-ear" aria-hidden="true"></i> {{ props.auditionExcludeMode ? '试音模式 · 不计口味' : '试音不计口味' }}
          </button>
          <button type="button" class="secondary-button mousa-pill-btn" @click="emit('open-hearts')">
            <i class="bi bi-heart-fill" aria-hidden="true"></i> 红心歌单
          </button>
          <button type="button" class="text-button mousa-compare-link" @click="emit('open-netease-daily')">网易云原日推 →</button>
        </div>
      </div>
    </div>

    <p v-if="props.issue?.status === 'stale_fallback'" class="notice-card">
      当前展示 {{ props.issue.recommendationDate }} 的已固化歌单（新期候选暂不可达，已保留真实日期）。
    </p>
    <p v-if="props.error" class="persistent-error">{{ props.error }}</p>

    <div v-if="props.loading && !props.issue?.items.length" class="empty-state" role="status">
      <span class="loading-line"></span>
      <p>正在根据你的红心画像编排今日私藏…</p>
    </div>

    <div v-else-if="!props.issue || props.issue.status === 'needs_seed'" class="empty-state">
      <span class="empty-glyph" aria-hidden="true"><i class="bi bi-heart"></i></span>
      <h3>点亮第一颗红心即可生成今日私藏</h3>
      <p>哪怕只有一颗红心，Mousa 当天就能为你生成专属试听歌单；也可以直接同步已有的网易云与本地收藏。</p>
      <div class="mousa-empty-actions">
        <button type="button" class="primary-button" @click="emit('sync-hearts')">同步已有红心并出榜</button>
        <button type="button" class="secondary-button" @click="emit('open-hearts')">打开红心歌单</button>
      </div>
    </div>

    <div v-else-if="!props.issue.items.length" class="empty-state">
      <span class="empty-glyph" aria-hidden="true">✦</span>
      <h3>暂未找到足够的可播候选</h3>
      <p>当前未伪造推荐列表；请确认网易云登录或本地曲库可用后重试。</p>
      <button type="button" class="secondary-button" @click="emit('refresh')">重新获取</button>
    </div>

    <div v-else class="mousa-track-list" role="table" aria-label="Mousa 今日私藏">
      <div class="mousa-daily-header" role="row">
        <span>#</span>
        <span>歌曲</span>
        <span>艺人</span>
        <span>推荐位置</span>
        <span class="mousa-col-duration">时长</span>
        <span class="visually-hidden">操作</span>
      </div>
      <div
        v-for="item in props.issue.items"
        :key="`${item.slotIndex}:${item.recording.recordingId}`"
        class="mousa-daily-row-wrap"
      >
        <div
          class="mousa-daily-row"
          role="row"
          tabindex="0"
          @dblclick="emit('play', item)"
          @keydown.enter.self="emit('play', item)"
        >
          <span class="mousa-slot-num" role="cell">{{ item.slotIndex + 1 }}</span>
          <div class="mousa-track-song" role="cell">
            <SafeArtwork class="mousa-track-art" :src="itemArtworkSrc(item)" :alt="`${item.recording.title} 封面`" />
            <div class="mousa-track-meta">
              <div class="mousa-title-line">
                <strong>{{ item.recording.title }}</strong>
                <span v-if="item.recording.primaryGenre" class="mousa-row-genre">{{ item.recording.primaryGenre }}</span>
                <span v-for="marker in item.recording.versionMarkers.slice(0, 2)" :key="marker" class="mousa-ver-tag">{{ marker }}</span>
              </div>
              <small><template v-if="isAcousticItem(item)">✦ </template>{{ item.reasonText }}</small>
            </div>
          </div>
          <span class="mousa-track-artist" role="cell">{{ item.recording.artists.join('、') }}</span>
          <div class="mousa-tier-cell" role="cell">
            <span class="mousa-tier-badge" :class="`is-${item.slotTier}`">{{ tierLabel(item.slotTier) }}</span>
            <span
              v-for="src in item.recording.sources.slice(0, 2)"
              :key="`${src.sourceKind}:${src.sourceEntityId}`"
              class="mousa-src-mini"
              :class="{ 'is-cue': src.isCueSegment }"
            >{{ sourceShort(src.sourceKind, src.audioFormat, src.isCueSegment) }}</span>
          </div>
          <span class="mousa-track-duration" role="cell">{{ formatDuration(item.recording.durationMs) }}</span>
          <div class="mousa-track-actions" role="cell">
            <button type="button" class="mousa-icon-btn" aria-label="查看推荐依据" title="查看推荐依据" @click.stop="toggleReason(item.slotIndex)">
              <i class="bi bi-info-circle" aria-hidden="true"></i>
            </button>
            <button
              type="button"
              class="mousa-icon-btn"
              :class="{ 'is-hearted': item.aggregatedLiked }"
              :aria-label="item.aggregatedLiked ? '已红心' : '加入红心歌单'"
              :title="item.aggregatedLiked ? '取消红心' : '加入红心歌单'"
              @click.stop="emit('toggle-heart', item)"
            >
              <i :class="item.aggregatedLiked ? 'bi bi-heart-fill' : 'bi bi-heart'" aria-hidden="true"></i>
            </button>
            <button
              type="button"
              class="mousa-icon-btn"
              aria-label="不再推荐这版录音"
              title="不再推荐这版录音（立即从备用池原位补齐）"
              @click.stop="emit('dislike', item.recording, item.slotIndex)"
            >
              <i class="bi bi-slash-circle" aria-hidden="true"></i>
            </button>
          </div>
        </div>
        <div v-if="expandedSlot === item.slotIndex" class="mousa-reason-drawer">
          <span><strong>入选依据：</strong>{{ item.reasonText }}</span>
          <span v-if="item.recording.primaryGenre">
            <strong>流派：</strong>{{ item.recording.primaryGenre }}<template v-if="item.recording.subGenres?.length">（{{ item.recording.subGenres.slice(0, 2).join(' · ') }}）</template>
          </span>
          <span v-if="item.evidenceTags?.length"><strong>听感/版次：</strong>{{ item.evidenceTags.join(' · ') }}</span>
          <span v-if="item.recording.album"><strong>专辑：</strong>{{ item.recording.album }}</span>
          <span><strong>通道：</strong>{{ item.recallChannels.map(channelLabel).join(' / ') }}</span>
          <span v-if="item.replacedCount > 0"><strong>已替换：</strong>第 {{ item.replacedCount }} 次补位</span>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.mousa-daily35-hero-art { position: relative; overflow: hidden; display: grid; place-items: center; }
.mousa-daily35-hero-glyph { width: 100%; height: 100%; display: grid; place-items: center; background: linear-gradient(135deg, #222228 0%, #fa2d48 100%); color: #fff; font-size: 72px; font-weight: 800; letter-spacing: -0.04em; }
.mousa-hero-actions { flex-wrap: wrap; }
.mousa-pill-btn { height: 34px; min-height: 34px; padding: 0 14px; border-radius: 999px; font-size: 12.5px; display: inline-flex; align-items: center; gap: 5px; }
.mousa-pill-btn.is-audition-on { background: rgba(251, 191, 36, 0.18) !important; border-color: rgba(251, 191, 36, 0.55) !important; color: #fbbf24 !important; }
.mousa-compare-link { font-size: 12px; opacity: 0.65; }
.mousa-empty-actions { display: flex; gap: 10px; margin-top: 10px; }
.mousa-daily-header { display: grid; grid-template-columns: 32px minmax(220px, 1.55fr) minmax(100px, 0.8fr) minmax(115px, 0.85fr) 52px 96px; gap: 10px; height: 30px; padding: 0 10px; align-items: center; border-bottom: 1px solid rgba(255, 255, 255, 0.08); font-size: 11.5px; opacity: 0.52; }
.mousa-daily-row { display: grid; grid-template-columns: 32px minmax(220px, 1.55fr) minmax(100px, 0.8fr) minmax(115px, 0.85fr) 52px 96px; gap: 10px; height: 54px; padding: 0 10px; align-items: center; border-radius: 6px; border-bottom: 1px solid rgba(255, 255, 255, 0.055); transition: background-color 120ms ease; }
.mousa-daily-row:hover, .mousa-daily-row:focus-within { background: rgba(255, 255, 255, 0.06); }
.mousa-slot-num { font-size: 12px; opacity: 0.48; font-variant-numeric: tabular-nums; text-align: center; }
.mousa-track-song { display: flex; align-items: center; gap: 11px; min-width: 0; }
.mousa-track-art { width: 40px; height: 40px; flex: 0 0 40px; border-radius: 5px; overflow: hidden; }
.mousa-track-meta { min-width: 0; display: grid; gap: 1px; }
.mousa-title-line { display: flex; align-items: center; gap: 6px; min-width: 0; }
.mousa-title-line strong { font-size: 13.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mousa-ver-tag { flex: 0 0 auto; padding: 1px 5px; border-radius: 4px; font-size: 10px; background: rgba(255, 255, 255, 0.1); opacity: 0.8; }
.mousa-row-genre { flex: 0 0 auto; padding: 1px 6px; border-radius: 999px; font-size: 10px; font-weight: 500; background: color-mix(in srgb, var(--mb-accent, #fa2d48) 14%, transparent); color: var(--mb-accent, #fa2d48); }
.mousa-acoustic-strip { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 8px; margin-top: 8px; margin-bottom: 2px; font-size: 11.5px; }
.mousa-acoustic-badge { display: inline-flex; align-items: center; gap: 5px; padding: 3px 10px; border-radius: 999px; font-weight: 600; background: color-mix(in srgb, var(--mb-success, #30d158) 16%, transparent); color: var(--mb-success, #30d158); border: 1px solid color-mix(in srgb, var(--mb-success, #30d158) 32%, transparent); }
.mousa-acoustic-meta { opacity: 0.72; font-variant-numeric: tabular-nums; }
.mousa-genre-chip { padding: 2px 8px; border-radius: 999px; font-size: 11px; background: color-mix(in srgb, currentColor 8%, transparent); opacity: 0.82; }
.mousa-acoustic-upgrade-btn { padding: 3px 10px; border-radius: 999px; border: 1px solid color-mix(in srgb, var(--mb-accent, #fa2d48) 45%, transparent); background: color-mix(in srgb, var(--mb-accent, #fa2d48) 14%, transparent); color: var(--mb-accent, #fa2d48); font-size: 11.5px; font-weight: 600; cursor: pointer; }
.mousa-acoustic-upgrade-btn:hover { background: color-mix(in srgb, var(--mb-accent, #fa2d48) 22%, transparent); }
.mousa-src-mini.is-cue { color: var(--mb-warning, #f59e0b); opacity: 0.9; font-weight: 600; }
.mousa-track-meta small { font-size: 11.5px; opacity: 0.54; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mousa-track-artist { font-size: 13px; opacity: 0.68; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mousa-tier-cell { display: flex; align-items: center; gap: 5px; flex-wrap: nowrap; overflow: hidden; }
.mousa-tier-badge { padding: 2px 7px; border-radius: 999px; font-size: 10.5px; font-weight: 600; flex: 0 0 auto; }
.mousa-tier-badge.is-core { background: rgba(250, 45, 72, 0.16); color: #ff6b81; }
.mousa-tier-badge.is-adjacent { background: rgba(56, 189, 248, 0.15); color: #7dd3fc; }
.mousa-tier-badge.is-explore { background: rgba(251, 191, 36, 0.16); color: #fcd34d; }
.mousa-src-mini { font-size: 10.5px; opacity: 0.52; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mousa-col-duration, .mousa-track-duration { text-align: right; font-size: 12.5px; opacity: 0.52; font-variant-numeric: tabular-nums; }
.mousa-track-actions { display: flex; align-items: center; justify-content: flex-end; gap: 2px; }
.mousa-icon-btn { width: 30px; height: 30px; border: 0; border-radius: 999px; background: transparent; color: inherit; display: grid; place-items: center; cursor: pointer; opacity: 0.68; }
.mousa-icon-btn:hover { background: rgba(255, 255, 255, 0.1); opacity: 1; }
.mousa-icon-btn.is-hearted { color: #fa2d48; opacity: 1; }
.mousa-reason-drawer { display: flex; flex-wrap: wrap; gap: 8px 18px; padding: 8px 16px 10px 54px; font-size: 11.5px; opacity: 0.72; border-bottom: 1px solid rgba(255, 255, 255, 0.055); }
</style>
