<script setup lang="ts">
import { computed, inject, ref } from 'vue'
import type { DailyRecommendationTrack, TrackSummary } from '@music-bridge/contracts'
import type { HomeRecommendationState } from '../composables/homeRecommendations.js'
import type { ViewId } from './navigation.js'
import { appearanceKey } from '../appearance.js'
import DailyRecommendationsSection from './home/DailyRecommendationsSection.vue'
import SafeArtwork from './SafeArtwork.vue'
import SidebarIcon from './sidebar/SidebarIcon.vue'

const props = defineProps<{
  likedTracks: readonly TrackSummary[]
  recentTracks: readonly TrackSummary[]
  likedState: 'unauthorized' | 'loading' | 'ready' | 'empty' | 'error'
  likedError?: string | null
  playlistTracks: readonly TrackSummary[]
  playlistRecommendationsState: HomeRecommendationState
  dailyDayKey: string
  dailyTracks: readonly DailyRecommendationTrack[]
  dailyState: 'idle' | 'loading' | 'ready' | 'empty' | 'error'
  dailyAuthenticated: boolean
  dailyError?: string | null
  greeting: string
}>()

const emit = defineEmits<{
  navigate: [view: ViewId]
  play: [track: TrackSummary]
  refreshPlaylists: []
  'play-daily': [track: DailyRecommendationTrack]
  'play-all-daily': []
  'view-all-daily': []
  'open-settings': []
  'retry-daily': []
}>()

const appearance = inject(appearanceKey, undefined)
const isAppleStyle = computed(() => appearance?.style.value === 'apple')
const likedShelf = ref<HTMLElement | null>(null)
const playlistShelf = ref<HTMLElement | null>(null)

function scrollShelf(container: HTMLElement | null, direction: -1 | 1): void {
  if (!container || typeof container.scrollBy !== 'function') return
  const step = Math.max(320, Math.round(container.clientWidth * 0.78))
  container.scrollBy({ left: direction * step, behavior: 'smooth' })
}

const playlistCoverTracks = computed(() => props.playlistTracks)
const likedErrorMessage = computed(() => {
  if (!props.likedError) return '请稍后重试。'
  if (props.likedError === 'auth-required') return '请先登录音乐服务，再打开我喜欢的音乐。'
  if (props.likedError === 'auth-expired') return '登录已过期，请从侧栏账户菜单重新登录。'
  if (props.likedError === 'generic') return '我喜欢的音乐暂时不可用，请稍后重试。'
  return props.likedError
})

</script>

<template>
  <section class="view home-view" aria-labelledby="home-heading">
    <header class="home-browse-header">
      <div>
        <p class="section-kicker">Mousa</p>
        <h2 id="home-heading">{{ isAppleStyle ? '主页' : props.greeting }}</h2>
        <p class="lede">让音乐，为此刻添一点颜色。</p>
      </div>
    </header>

    <DailyRecommendationsSection
      :day-key="props.dailyDayKey"
      :tracks="props.dailyTracks"
      :state="props.dailyState"
      :authenticated="props.dailyAuthenticated"
      :error="props.dailyError"
      @play="emit('play-daily', $event)"
      @play-all="emit('play-all-daily')"
      @view-all="emit('view-all-daily')"
      @open-settings="emit('open-settings')"
      @retry="emit('retry-daily')"
    />

    <section class="home-media-section" aria-labelledby="liked-home-heading">
      <div class="home-section-heading">
        <div><h3 id="liked-home-heading">我喜欢的音乐</h3><p class="home-section-description">那些值得反复聆听的时刻</p></div>
        <button type="button" class="text-button" @click="emit('navigate', 'liked')">查看全部 →</button>
      </div>
      <div v-if="props.likedState === 'loading'" class="home-cover-wall home-cover-wall-loading" aria-label="正在读取收藏" aria-busy="true"><span v-for="index in (isAppleStyle ? 10 : 5)" :key="index" class="home-cover-skeleton"></span></div>
      <div v-else-if="props.likedState === 'ready' && props.likedTracks.length" class="apple-shelf-wrap">
        <button v-if="isAppleStyle" type="button" class="apple-shelf-chevron is-prev" aria-label="向左滚动我喜欢的音乐" @click="scrollShelf(likedShelf, -1)"><SidebarIcon name="chevron-left" :size="16" /></button>
        <div ref="likedShelf" class="home-cover-wall" aria-label="我喜欢的音乐封面">
          <button v-for="track in props.likedTracks.slice(0, isAppleStyle ? 24 : 12)" :key="track.id" type="button" class="home-cover-card" :aria-label="`播放 ${track.title}`" @click="emit('play', track)">
            <span class="home-cover-frame"><SafeArtwork class="home-cover-art" :src="track.artworkUrl" :alt="`${track.title} 封面`" /><span class="home-cover-play" aria-hidden="true"><SidebarIcon name="play" :size="16" /></span></span>
            <span class="home-cover-copy"><strong>{{ track.title }}</strong><small>{{ track.artists.join('、') }}</small></span>
          </button>
        </div>
        <button v-if="isAppleStyle" type="button" class="apple-shelf-chevron is-next" aria-label="向右滚动我喜欢的音乐" @click="scrollShelf(likedShelf, 1)"><SidebarIcon name="chevron-right" :size="16" /></button>
      </div>
      <div v-else-if="props.likedState === 'unauthorized'" class="empty-collection"><span class="empty-glyph" aria-hidden="true">♫</span><div><strong>登录后查看收藏</strong><p>登录网易云后，你喜欢的音乐会出现在这里。</p></div><button type="button" class="secondary-button" @click="emit('open-settings')">去登录</button></div>
      <div v-else-if="props.likedState === 'error'" class="empty-collection"><span class="empty-glyph" aria-hidden="true">!</span><div><strong>收藏暂时不可用</strong><p>{{ likedErrorMessage }}</p></div><button type="button" class="secondary-button" @click="emit('navigate', 'liked')">重试</button></div>
      <div v-else class="empty-collection"><span class="empty-glyph" aria-hidden="true">♫</span><div><strong>还没有收藏歌曲</strong><p>你喜欢的音乐会出现在这里。</p></div><button type="button" class="secondary-button" @click="emit('navigate', 'liked')">打开收藏</button></div>
    </section>

    <section class="home-media-section" aria-labelledby="playlist-home-heading">
      <div class="home-section-heading">
        <div><p class="section-kicker">歌单</p><h3 id="playlist-home-heading">来自我的歌单</h3></div>
        <div class="home-section-actions"><span v-if="playlistCoverTracks.length" class="home-section-note">{{ playlistCoverTracks.length }} 首随机内容</span><button type="button" class="text-button" :disabled="props.playlistRecommendationsState === 'loading'" @click="emit('refreshPlaylists')">换一批 ↻</button><button type="button" class="text-button" @click="emit('navigate', 'playlists')">查看全部 →</button></div>
      </div>
      <div v-if="props.playlistRecommendationsState === 'loading'" class="home-cover-wall home-cover-wall-loading" aria-label="正在读取歌单歌曲"><span v-for="index in 12" :key="index" class="home-cover-skeleton"></span></div>
      <div v-else-if="playlistCoverTracks.length" class="apple-shelf-wrap">
        <button v-if="isAppleStyle" type="button" class="apple-shelf-chevron is-prev" aria-label="向左滚动来自我的歌单" @click="scrollShelf(playlistShelf, -1)"><SidebarIcon name="chevron-left" :size="16" /></button>
        <div ref="playlistShelf" class="home-cover-wall" aria-label="我的歌单随机歌曲">
          <button v-for="track in playlistCoverTracks.slice(0, isAppleStyle ? 24 : 12)" :key="track.id" type="button" class="home-cover-card" :aria-label="`播放 ${track.title}`" @click="emit('play', track)">
            <span class="home-cover-frame"><SafeArtwork class="home-cover-art" :src="track.artworkUrl" :alt="`${track.title} 封面`" /><span class="home-cover-play" aria-hidden="true"><SidebarIcon name="play" :size="16" /></span></span>
            <span class="home-cover-copy"><strong>{{ track.title }}</strong><small>{{ track.artists.join('、') }}</small></span>
          </button>
        </div>
        <button v-if="isAppleStyle" type="button" class="apple-shelf-chevron is-next" aria-label="向右滚动来自我的歌单" @click="scrollShelf(playlistShelf, 1)"><SidebarIcon name="chevron-right" :size="16" /></button>
      </div>
      <div v-else class="empty-collection"><span class="empty-glyph" aria-hidden="true">♫</span><div><strong>歌单暂时没有可展示的歌曲</strong><p>稍后再刷新一次，主页会从你的歌单中随机抽取内容。</p></div><button type="button" class="secondary-button" @click="emit('refreshPlaylists')">重新读取</button></div>
    </section>

    <section v-if="props.recentTracks.length" class="home-recent-section" aria-labelledby="recent-heading">
      <div class="home-section-heading"><div><p class="section-kicker">最近</p><h3 id="recent-heading">最近听过</h3></div></div>
      <div class="home-recent-list">
        <button v-for="track in props.recentTracks" :key="track.id" type="button" class="home-recent-row" @click="emit('play', track)"><SafeArtwork class="home-recent-art" :src="track.artworkUrl" :alt="`${track.title} 封面`" /><span><strong>{{ track.title }}</strong><small>{{ track.artists.join('、') }} · {{ track.album }}</small></span><span class="home-recent-play" aria-hidden="true">▶</span></button>
      </div>
    </section>
  </section>
</template>
