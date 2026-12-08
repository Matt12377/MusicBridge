<script setup lang="ts">
import { computed, inject } from 'vue'
import {
  MOUSA_LOCAL_CHANNELS,
  type MousaLocalChannelId,
  type MousaLocalChannelPlaylist,
  type MousaLocalChannelTrackItem,
} from '@music-bridge/contracts'
import { appearanceKey } from '../../appearance.js'

const props = defineProps<{
  channelId: MousaLocalChannelId
  playlist: MousaLocalChannelPlaylist | null
  loading: boolean
  error?: string | null
  isHearted: (item: MousaLocalChannelTrackItem) => boolean
}>()

const emit = defineEmits<{
  back: []
  'select-channel': [channelId: MousaLocalChannelId]
  refresh: []
  play: [item: MousaLocalChannelTrackItem]
  'play-all': [shuffle: boolean]
  'queue-track': [item: MousaLocalChannelTrackItem]
  'toggle-heart': [item: MousaLocalChannelTrackItem]
  'open-local-library': []
}>()

const appearance = inject(appearanceKey, undefined)
const isAppleStyle = computed(() => appearance?.style.value === 'apple')

const activeChannel = computed(() =>
  props.playlist?.channel ?? MOUSA_LOCAL_CHANNELS.find(c => c.id === props.channelId) ?? MOUSA_LOCAL_CHANNELS[0]!,
)

const heroGradient = computed(() => {
  const accent = activeChannel.value.accent
  return `linear-gradient(135deg, #1b1d24 0%, ${accent} 100%)`
})

function formatDuration(durationMs: number | undefined): string {
  if (!durationMs || durationMs <= 0) return '—'
  const totalSec = Math.floor(durationMs / 1000)
  return `${Math.floor(totalSec / 60)}:${String(totalSec % 60).padStart(2, '0')}`
}
</script>

<template>
  <section class="view view-playlist mousa-local-channel-view" aria-labelledby="mousa-local-channel-heading">
    <button type="button" class="back-link" :aria-label="isAppleStyle ? '返回' : '返回本地音乐'" @click="emit('back')">
      <i v-if="isAppleStyle" class="bi bi-chevron-left" aria-hidden="true"></i>
      <template v-else>← 返回本地音乐</template>
    </button>

    <div class="playlist-detail-hero">
      <div class="playlist-detail-art mousa-channel-hero-art" :style="{ background: heroGradient }">
        <div class="mousa-channel-hero-glyph" aria-hidden="true">
          <span class="mousa-channel-badge">{{ activeChannel.badge }}</span>
          <strong>{{ activeChannel.shortTitle }}</strong>
        </div>
      </div>
      <div class="playlist-detail-copy">
        <p class="section-kicker">本地音乐 · 分类推荐歌单 · 纯本地无损</p>
        <h2 id="mousa-local-channel-heading">{{ activeChannel.title }}</h2>
        <span v-if="props.playlist && props.playlist.items.length" class="playlist-count">
          {{ activeChannel.subtitle }} · 精选 {{ props.playlist.items.length }} 首（本机库共匹配 {{ props.playlist.totalMatched }} 首）
        </span>
        <span v-else class="playlist-count">{{ activeChannel.subtitle }}</span>

        <div class="apple-playlist-actions mousa-hero-actions">
          <button
            type="button"
            class="apple-circle-action"
            aria-label="随机播放当前频道"
            title="随机播放"
            :disabled="!props.playlist?.items.length"
            @click="emit('play-all', true)"
          >
            <i class="bi bi-shuffle" aria-hidden="true"></i>
          </button>
          <button
            type="button"
            class="primary-button"
            :disabled="!props.playlist?.items.length"
            @click="emit('play-all', false)"
          >
            <i class="bi bi-play-fill" aria-hidden="true"></i> 播放全部
          </button>
          <button
            type="button"
            class="secondary-button mousa-pill-btn"
            :disabled="props.loading"
            title="从本机匹配曲库中重新编排一批不重样的曲目"
            @click="emit('refresh')"
          >
            <i class="bi bi-arrow-clockwise" aria-hidden="true"></i> 换一批
          </button>
          <button type="button" class="secondary-button mousa-pill-btn" @click="emit('open-local-library')">
            <i class="bi bi-folder2-open" aria-hidden="true"></i> 管理本地曲库
          </button>
        </div>
      </div>
    </div>

    <div class="mousa-channel-pills" role="tablist" aria-label="本地推荐分类频道">
      <button
        v-for="ch in MOUSA_LOCAL_CHANNELS"
        :key="ch.id"
        type="button"
        role="tab"
        class="mousa-channel-pill"
        :class="{ active: ch.id === props.channelId }"
        :aria-selected="ch.id === props.channelId"
        :style="ch.id === props.channelId ? { '--channel-accent': ch.accent } : undefined"
        @click="emit('select-channel', ch.id)"
      >
        <span class="mousa-channel-dot" :style="{ background: ch.accent }" aria-hidden="true"></span>
        <span>{{ ch.title }}</span>
      </button>
    </div>

    <p v-if="props.error" class="persistent-error">{{ props.error }}</p>

    <p
      v-if="props.playlist && !props.loading && props.playlist.items.length > 0 && props.playlist.totalMatched < props.playlist.targetCount"
      class="notice-card"
    >
      当前本机已扫描曲库共匹配 {{ props.playlist.totalMatched }} 首可直放无损曲目（严格纯本地、不混入在线曲目）。如需扩充该分类，可在「本地音乐」中添加对应文件夹（如日韩、欧美、演唱会目录）。
    </p>

    <div v-if="props.loading && !props.playlist?.items.length" class="empty-state" role="status">
      <span class="loading-line"></span>
      <p>正在从本机无损曲库甄选「{{ activeChannel.title }}」…</p>
    </div>

    <div v-else-if="!props.playlist || !props.playlist.items.length" class="empty-state">
      <span class="empty-glyph" aria-hidden="true"><i class="bi bi-disc"></i></span>
      <h3>本机曲库暂未匹配到「{{ activeChannel.title }}」曲目</h3>
      <p>当前严格仅从已扫描的本地无损曲库推荐（已扫描 {{ props.playlist?.totalScanned ?? 0 }} 首）。在「本地音乐」中添加更多曲库目录后即可自动生成。</p>
      <div class="mousa-empty-actions">
        <button type="button" class="primary-button" @click="emit('open-local-library')">前往本地音乐库</button>
        <button type="button" class="secondary-button" @click="emit('refresh')">重新扫描匹配</button>
      </div>
    </div>

    <div v-else class="mousa-track-list" role="table" :aria-label="`本地推荐：${activeChannel.title}`">
      <div class="mousa-channel-header" role="row">
        <span>#</span>
        <span>歌曲</span>
        <span>艺人</span>
        <span>专辑</span>
        <span>规格</span>
        <span class="mousa-col-duration">时长</span>
        <span class="visually-hidden">操作</span>
      </div>
      <div
        v-for="item in props.playlist.items"
        :key="`${item.slotIndex}:${item.localTrackId}`"
        class="mousa-channel-row"
        role="row"
        tabindex="0"
        @dblclick="emit('play', item)"
        @keydown.enter.self="emit('play', item)"
      >
        <span class="mousa-slot-num" role="cell">{{ item.slotIndex + 1 }}</span>
        <div class="mousa-track-song" role="cell">
          <button
            type="button"
            class="mousa-row-play-badge"
            :style="{ '--channel-accent': activeChannel.accent }"
            :aria-label="`播放 ${item.recording.title}`"
            title="立即播放"
            @click.stop="emit('play', item)"
          >
            <i class="bi bi-play-fill" aria-hidden="true"></i>
          </button>
          <div class="mousa-track-meta">
            <div class="mousa-title-line">
              <strong>{{ item.recording.title }}</strong>
              <span v-if="item.recording.year" class="mousa-ver-tag">{{ item.recording.year }}</span>
            </div>
            <small>{{ item.reasonText }}</small>
          </div>
        </div>
        <span class="mousa-track-artist" role="cell">{{ item.recording.artists.join('、') }}</span>
        <span class="mousa-track-album" role="cell">{{ item.recording.album || '—' }}</span>
        <span class="mousa-fmt-badge" role="cell">{{ item.audioFormat || '本地' }}</span>
        <span class="mousa-track-duration" role="cell">{{ formatDuration(item.recording.durationMs) }}</span>
        <div class="mousa-track-actions" role="cell">
          <button
            type="button"
            class="mousa-icon-btn"
            aria-label="加入播放队列"
            title="加入播放队列"
            @click.stop="emit('queue-track', item)"
          >
            <i class="bi bi-plus-lg" aria-hidden="true"></i>
          </button>
          <button
            type="button"
            class="mousa-icon-btn"
            :class="{ 'is-hearted': props.isHearted(item) || item.aggregatedLiked }"
            :aria-label="(props.isHearted(item) || item.aggregatedLiked) ? '取消红心' : '加入红心歌单'"
            :title="(props.isHearted(item) || item.aggregatedLiked) ? '取消红心' : '加入红心歌单'"
            @click.stop="emit('toggle-heart', item)"
          >
            <i :class="(props.isHearted(item) || item.aggregatedLiked) ? 'bi bi-heart-fill' : 'bi bi-heart'" aria-hidden="true"></i>
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.mousa-channel-hero-art { position: relative; overflow: hidden; display: grid; place-items: center; }
.mousa-channel-hero-glyph { width: 100%; height: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; color: #fff; padding: 14px; text-align: center; }
.mousa-channel-badge { font-size: 11px; font-weight: 700; letter-spacing: 0.14em; text-transform: uppercase; padding: 2px 8px; border-radius: 999px; background: rgba(0, 0, 0, 0.28); border: 1px solid rgba(255, 255, 255, 0.22); }
.mousa-channel-hero-glyph strong { font-size: 26px; font-weight: 800; letter-spacing: -0.02em; text-shadow: 0 2px 12px rgba(0, 0, 0, 0.28); }
.mousa-hero-actions { flex-wrap: wrap; }
.mousa-pill-btn { height: 34px; min-height: 34px; padding: 0 14px; border-radius: 999px; font-size: 12.5px; display: inline-flex; align-items: center; gap: 5px; }
.mousa-empty-actions { display: flex; gap: 10px; margin-top: 10px; }

.mousa-channel-pills { display: flex; flex-wrap: wrap; gap: 8px; margin: 4px 0 14px; }
.mousa-channel-pill {
  display: inline-flex; align-items: center; gap: 7px; height: 32px; padding: 0 13px; border-radius: 999px;
  border: 1px solid rgba(128, 128, 128, 0.22); background: rgba(128, 128, 128, 0.08);
  color: inherit; font-size: 12.5px; font-weight: 500; cursor: pointer;
  transition: background-color 150ms ease-out, border-color 150ms ease-out, transform 120ms ease-out;
}
.mousa-channel-pill:hover { background: rgba(128, 128, 128, 0.16); }
.mousa-channel-pill:active { transform: scale(0.97); }
.mousa-channel-pill.active {
  background: color-mix(in srgb, var(--channel-accent, #fa2d48) 18%, transparent);
  border-color: color-mix(in srgb, var(--channel-accent, #fa2d48) 55%, transparent);
  font-weight: 600;
}
.mousa-channel-dot { width: 7px; height: 7px; border-radius: 999px; flex: 0 0 7px; }

.mousa-channel-header { display: grid; grid-template-columns: 32px minmax(200px, 1.45fr) minmax(90px, 0.72fr) minmax(110px, 0.85fr) 62px 52px 72px; gap: 10px; height: 30px; padding: 0 10px; align-items: center; border-bottom: 1px solid rgba(128, 128, 128, 0.16); font-size: 11.5px; opacity: 0.54; }
.mousa-channel-row { display: grid; grid-template-columns: 32px minmax(200px, 1.45fr) minmax(90px, 0.72fr) minmax(110px, 0.85fr) 62px 52px 72px; gap: 10px; height: 54px; padding: 0 10px; align-items: center; border-radius: 7px; border-bottom: 1px solid rgba(128, 128, 128, 0.09); transition: background-color 120ms ease; }
.mousa-channel-row:hover, .mousa-channel-row:focus-within { background: rgba(128, 128, 128, 0.10); }
.mousa-slot-num { font-size: 12px; opacity: 0.48; font-variant-numeric: tabular-nums; text-align: center; }
.mousa-track-song { display: flex; align-items: center; gap: 11px; min-width: 0; }
.mousa-row-play-badge {
  width: 36px; height: 36px; flex: 0 0 36px; border-radius: 7px; border: 0;
  background: color-mix(in srgb, var(--channel-accent, #fa2d48) 16%, rgba(128, 128, 128, 0.12));
  color: inherit; display: grid; place-items: center; cursor: pointer;
  transition: transform 120ms ease-out, background-color 140ms ease-out;
}
.mousa-row-play-badge:hover { background: color-mix(in srgb, var(--channel-accent, #fa2d48) 32%, rgba(128, 128, 128, 0.16)); }
.mousa-row-play-badge:active { transform: scale(0.95); }
.mousa-track-meta { min-width: 0; display: grid; gap: 1px; }
.mousa-title-line { display: flex; align-items: center; gap: 6px; min-width: 0; }
.mousa-title-line strong { font-size: 13.5px; font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mousa-ver-tag { flex: 0 0 auto; padding: 1px 5px; border-radius: 4px; font-size: 10px; background: rgba(128, 128, 128, 0.16); opacity: 0.8; font-variant-numeric: tabular-nums; }
.mousa-track-meta small { font-size: 11.5px; opacity: 0.56; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mousa-track-artist, .mousa-track-album { font-size: 13px; opacity: 0.68; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mousa-fmt-badge { justify-self: start; padding: 2px 7px; border-radius: 999px; font-size: 10.5px; font-weight: 600; background: rgba(16, 185, 129, 0.14); color: #34d399; }
.mousa-col-duration, .mousa-track-duration { text-align: right; font-size: 12.5px; opacity: 0.54; font-variant-numeric: tabular-nums; }
.mousa-track-actions { display: flex; align-items: center; justify-content: flex-end; gap: 2px; }
.mousa-icon-btn { width: 30px; height: 30px; border: 0; border-radius: 999px; background: transparent; color: inherit; display: grid; place-items: center; cursor: pointer; opacity: 0.68; transition: background-color 120ms ease, transform 120ms ease; }
.mousa-icon-btn:hover { background: rgba(128, 128, 128, 0.16); opacity: 1; }
.mousa-icon-btn:active { transform: scale(0.95); }
.mousa-icon-btn.is-hearted { color: #fa2d48; opacity: 1; }
</style>
