<script setup lang="ts">
import { computed, inject, ref } from 'vue'
import {
  MOUSA_LOCAL_CHANNELS,
  type DailyRecommendationTrack,
  type MousaLocalChannelId,
  type MousaLocalChannelPreview,
  type MousaRecentLocalAlbum,
  type TrackSummary,
} from '@music-bridge/contracts'
import type { HomeRecommendationState } from '../composables/homeRecommendations.js'
import type { ViewId } from './navigation.js'
import { appearanceKey } from '../appearance.js'
import { mousaArtworkKey } from '../mousa-artwork-context.js'
import DailyRecommendationsSection from './home/DailyRecommendationsSection.vue'
import CoverMosaic from './media/CoverMosaic.vue'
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
  daily35Count?: number
  heartsTotal?: number
  daily35Covers?: readonly string[]
  heartsCovers?: readonly string[]
  channelPreviews?: Partial<Record<MousaLocalChannelId, MousaLocalChannelPreview>>
  recentLocalAlbums?: readonly MousaRecentLocalAlbum[]
  recentLocalAlbumsLoading?: boolean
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
  'open-daily35': []
  'play-daily35': []
  'open-hearts': []
  'play-hearts': []
  'open-local-channel': [channelId: MousaLocalChannelId]
  'open-local-hub': []
  'open-recent-local-album': [album: MousaRecentLocalAlbum]
  'refresh-recent-local-albums': []
}>()

const appearance = inject(appearanceKey, undefined)
const mousaArtwork = inject(mousaArtworkKey, undefined)
const isAppleStyle = computed(() => appearance?.style.value === 'apple' || appearance?.style.value === 'coda')
const recentAlbumsShelf = ref<HTMLElement | null>(null)
const likedShelf = ref<HTMLElement | null>(null)
const playlistShelf = ref<HTMLElement | null>(null)

function recentAlbumCoverSrc(album: MousaRecentLocalAlbum): string | undefined {
  if (!mousaArtwork) return undefined
  return mousaArtwork.resolveHash(album.artworkContentHash) || mousaArtwork.resolveTrackId(album.representativeTrackId)
}

function recentAlbumSubtitle(album: MousaRecentLocalAlbum): string {
  const artist = album.artists.join('、')
  const tail = album.editionLabel || album.year || album.sourceLabel || ''
  return [artist, tail, `${album.trackCount} 首`].filter(Boolean).join(' · ')
}

function channelThumbSrc(channelId: MousaLocalChannelId): string | undefined {
  const hashes = props.channelPreviews?.[channelId]?.artworkHashes
  if (!hashes?.length || !mousaArtwork) return undefined
  return mousaArtwork.resolveHashes(hashes, 1)[0]
}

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

    <section class="home-mousa-strip" aria-labelledby="home-mousa-heading">
      <div class="home-section-heading">
        <div>
          <p class="section-kicker">私家曲库 · 纯本地精选</p>
          <h3 id="home-mousa-heading">今日私藏与本地频道</h3>
        </div>
        <button type="button" class="text-button" @click="emit('open-local-hub')">本地音乐全部 →</button>
      </div>

      <div class="home-mousa-pair">
        <div
          class="home-mousa-card is-daily35"
          role="button"
          tabindex="0"
          data-home-mousa="daily35"
          @click="emit('open-daily35')"
          @keydown.enter.self="emit('open-daily35')"
        >
          <span class="home-mousa-card-thumb">
            <CoverMosaic
              :srcs="props.daily35Covers ?? []"
              alt="今日私藏封面"
              fallback-gradient="linear-gradient(135deg, #2a2430 0%, #f59e0b 100%)"
              fallback-icon="sparkles"
            />
          </span>
          <span class="home-mousa-card-copy">
            <strong>今日私藏</strong>
            <small>{{ props.daily35Count ? `从你的曲库精选 ${props.daily35Count} 首` : '重温偏爱，发现新歌' }}</small>
          </span>
          <button
            type="button"
            class="home-mousa-card-play"
            aria-label="播放今日私藏"
            title="立即播放"
            @click.stop="emit('play-daily35')"
          >
            <SidebarIcon name="play" :size="15" />
          </button>
        </div>

        <div
          class="home-mousa-card is-hearts"
          role="button"
          tabindex="0"
          data-home-mousa="hearts"
          @click="emit('open-hearts')"
          @keydown.enter.self="emit('open-hearts')"
        >
          <span class="home-mousa-card-thumb">
            <CoverMosaic
              :srcs="props.heartsCovers ?? []"
              alt="红心歌单封面"
              fallback-gradient="linear-gradient(135deg, #fa2d48 0%, #9b1c3c 100%)"
              fallback-icon="heart"
            />
          </span>
          <span class="home-mousa-card-copy">
            <strong>红心歌单</strong>
            <small>{{ props.heartsTotal ? `已聚合 ${props.heartsTotal} 首本地、网易云与手机端红心` : '全源红心珍藏实时同步' }}</small>
          </span>
          <button
            type="button"
            class="home-mousa-card-play"
            aria-label="播放红心歌单"
            title="立即播放"
            @click.stop="emit('play-hearts')"
          >
            <SidebarIcon name="play" :size="15" />
          </button>
        </div>
      </div>

      <div class="home-mousa-channels" role="list" aria-label="纯本地分类推荐频道">
        <button
          v-for="ch in MOUSA_LOCAL_CHANNELS"
          :key="ch.id"
          type="button"
          role="listitem"
          class="home-channel-pill"
          :data-home-channel="ch.id"
          @click="emit('open-local-channel', ch.id)"
        >
          <img
            v-if="channelThumbSrc(ch.id)"
            class="home-channel-thumb"
            :src="channelThumbSrc(ch.id)"
            alt=""
            loading="lazy"
            decoding="async"
          />
          <span v-else class="home-channel-dot" :style="{ background: ch.accent }" aria-hidden="true"></span>
          <span>{{ ch.title }}</span>
        </button>
      </div>
    </section>

    <section
      v-if="props.recentLocalAlbumsLoading || (props.recentLocalAlbums && props.recentLocalAlbums.length)"
      class="home-media-section"
      aria-labelledby="recent-local-albums-heading"
    >
      <div class="home-section-heading">
        <div>
          <p class="section-kicker">私家曲库 · 新碟上架</p>
          <h3 id="recent-local-albums-heading">最近入库</h3>
        </div>
        <div class="home-section-actions">
          <button
            type="button"
            class="text-button"
            :disabled="props.recentLocalAlbumsLoading"
            @click="emit('refresh-recent-local-albums')"
          >刷新 ↻</button>
          <button type="button" class="text-button" @click="emit('navigate', 'local-library')">本地曲库 →</button>
        </div>
      </div>
      <div
        v-if="props.recentLocalAlbumsLoading && !(props.recentLocalAlbums && props.recentLocalAlbums.length)"
        class="home-cover-wall home-cover-wall-loading"
        aria-label="正在读取最近入库专辑"
        aria-busy="true"
      >
        <span v-for="index in (isAppleStyle ? 8 : 5)" :key="index" class="home-cover-skeleton"></span>
      </div>
      <div v-else-if="props.recentLocalAlbums && props.recentLocalAlbums.length" class="apple-shelf-wrap">
        <button
          v-if="isAppleStyle"
          type="button"
          class="apple-shelf-chevron is-prev"
          aria-label="向左滚动最近入库"
          @click="scrollShelf(recentAlbumsShelf, -1)"
        ><SidebarIcon name="chevron-left" :size="16" /></button>
        <div ref="recentAlbumsShelf" class="home-cover-wall" aria-label="最近入库专辑">
          <button
            v-for="album in props.recentLocalAlbums"
            :key="album.id"
            type="button"
            class="home-cover-card"
            :aria-label="`打开专辑 ${album.title}`"
            @click="emit('open-recent-local-album', album)"
          >
            <span class="home-cover-frame">
              <SafeArtwork class="home-cover-art" :src="recentAlbumCoverSrc(album)" :alt="`${album.title} 封面`" />
              <span v-if="album.audioFormat" class="home-recent-format-pill">{{ album.audioFormat }}</span>
              <span class="home-cover-play" aria-hidden="true"><SidebarIcon name="disc" :size="16" /></span>
            </span>
            <span class="home-cover-copy">
              <strong>{{ album.title }}</strong>
              <small>{{ recentAlbumSubtitle(album) }}</small>
            </span>
          </button>
        </div>
        <button
          v-if="isAppleStyle"
          type="button"
          class="apple-shelf-chevron is-next"
          aria-label="向右滚动最近入库"
          @click="scrollShelf(recentAlbumsShelf, 1)"
        ><SidebarIcon name="chevron-right" :size="16" /></button>
      </div>
    </section>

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

<style scoped>
.home-recent-format-pill {
  position: absolute;
  top: 8px;
  left: 8px;
  padding: 2px 6px;
  border-radius: 6px;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.04em;
  line-height: 1.3;
  color: rgba(255, 255, 255, 0.94);
  background: rgba(16, 18, 24, 0.66);
  backdrop-filter: blur(8px);
  -webkit-backdrop-filter: blur(8px);
  pointer-events: none;
}
</style>
