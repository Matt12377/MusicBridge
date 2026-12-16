<script setup lang="ts">
import { computed, inject, ref } from 'vue'
import type { DailyRecommendationTrack } from '@music-bridge/contracts'
import { appearanceKey } from '../../appearance.js'
import SafeArtwork from '../SafeArtwork.vue'
import SidebarIcon from '../sidebar/SidebarIcon.vue'

const props = defineProps<{
  dayKey: string
  tracks: readonly DailyRecommendationTrack[]
  state: 'idle' | 'loading' | 'ready' | 'empty' | 'error'
  authenticated: boolean
  error?: string | null
}>()

const emit = defineEmits<{
  play: [track: DailyRecommendationTrack]
  'play-all': []
  'view-all': []
  'open-settings': []
  retry: []
}>()

const appearance = inject(appearanceKey, undefined)
const isAppleStyle = computed(() => appearance?.style.value === 'apple' || appearance?.style.value === 'coda')
const dailyShelf = ref<HTMLElement | null>(null)
const visibleDailyTracks = computed(() => isAppleStyle.value ? props.tracks.slice(0, 15) : props.tracks.slice(0, 5))

function scrollDailyShelf(direction: -1 | 1): void {
  const container = dailyShelf.value
  if (!container || typeof container.scrollBy !== 'function') return
  const step = Math.max(320, Math.round(container.clientWidth * 0.78))
  container.scrollBy({ left: direction * step, behavior: 'smooth' })
}

function formatDayKey(dayKey: string): string {
  const parts = dayKey.split('-')
  return parts.length === 3 ? parts[1] + '/' + parts[2] : dayKey
}
</script>

<template>
  <section class="home-media-section daily-recommendations-section" aria-labelledby="daily-recommendations-heading">
    <div class="home-section-heading">
      <div class="daily-heading-copy">
        <span class="visually-hidden">{{ formatDayKey(props.dayKey) }} 今日推荐</span>
        <div><h3 id="daily-recommendations-heading">每日推荐</h3><p class="daily-heading-note">为今天挑选的一些温柔声音</p></div>
      </div>
      <div class="home-section-actions">
        <button type="button" class="text-button" :disabled="props.state === 'loading'" @click="emit('view-all')">查看全部 →</button>
        <button type="button" class="text-button daily-refresh" :disabled="props.state === 'loading'" aria-label="刷新每日推荐" title="刷新每日推荐" @click="emit('retry')"><SidebarIcon name="refresh" :size="14" /></button>
        <button v-if="props.tracks.length" type="button" class="primary-button" @click="emit('play-all')"><SidebarIcon name="play" :size="14" /> 播放全部</button>
      </div>
    </div>

    <div v-if="props.state === 'loading'" class="daily-recommendation-grid daily-recommendation-grid-loading" aria-label="正在读取每日推荐">
      <template v-if="isAppleStyle"><span v-for="index in 8" :key="index" class="daily-recommendation-skeleton"></span></template>
      <template v-else><span v-for="index in 5" :key="index" class="daily-recommendation-skeleton"></span></template>
    </div>
    <div v-else-if="props.tracks.length" class="apple-shelf-wrap">
      <button v-if="isAppleStyle" type="button" class="apple-shelf-chevron is-prev" aria-label="向左滚动每日推荐" @click="scrollDailyShelf(-1)"><SidebarIcon name="chevron-left" :size="16" /></button>
      <div ref="dailyShelf" class="daily-recommendation-grid" aria-label="每日推荐歌曲">
        <button v-for="track in visibleDailyTracks" :key="track.id" type="button" class="daily-recommendation-tile" :aria-label="'播放 ' + track.title" @click="emit('play', track)">
          <span class="home-cover-frame"><SafeArtwork class="daily-recommendation-art" :src="track.artworkUrl" :alt="track.title + ' 封面'" /><span class="home-cover-play" aria-hidden="true"><SidebarIcon name="play" :size="16" /></span></span>
          <span class="daily-recommendation-copy"><strong>{{ track.title }}</strong><small>{{ track.artists.join('、') }}</small><em v-if="track.recommendationReason" class="visually-hidden">{{ track.recommendationReason }}</em></span>
        </button>
      </div>
      <button v-if="isAppleStyle" type="button" class="apple-shelf-chevron is-next" aria-label="向右滚动每日推荐" @click="scrollDailyShelf(1)"><SidebarIcon name="chevron-right" :size="16" /></button>
    </div>
    <div v-else-if="props.state === 'error'" class="daily-recommendation-message">
      <div><strong>每日推荐暂时不可用</strong><p>{{ props.error ?? '请稍后重试，登录状态不会因此丢失。' }}</p></div>
      <button type="button" class="secondary-button" @click="emit('retry')">重试</button>
    </div>
    <div v-else-if="!props.authenticated" class="daily-recommendation-message">
      <div><strong>每日推荐需要网易云登录</strong><p>前往设置完成登录后，这里会显示今天的推荐内容。</p></div>
      <button type="button" class="secondary-button" @click="emit('open-settings')">打开设置</button>
    </div>
    <div v-else class="daily-recommendation-message">
      <div><strong>今天还没有可显示的推荐</strong><p>网易云每日推荐为空时，这里会保持轻量空状态。</p></div>
      <button type="button" class="secondary-button" @click="emit('view-all')">打开每日推荐</button>
    </div>

    <div v-if="props.tracks.length" class="daily-recommendation-footer">
      <span>{{ props.tracks.length }} 首今日推荐</span>
    </div>
  </section>
</template>
