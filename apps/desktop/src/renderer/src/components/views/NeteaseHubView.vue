<script setup lang="ts">
import type { DailyRecommendationTrack, PlaylistSummary } from '@music-bridge/contracts'
import NeteasePlaylistGrid from '../NeteasePlaylistGrid.vue'
import SidebarIcon from '../sidebar/SidebarIcon.vue'

const props = defineProps<{
  authenticated: boolean
  playlists: readonly PlaylistSummary[]
  playlistState: 'loading' | 'ready' | 'error'
  dailyDayKey: string
  dailyTracks: readonly DailyRecommendationTrack[]
  likedTotal: number
}>()

const emit = defineEmits<{
  'open-daily': []
  'play-all-daily': []
  'open-liked': []
  'select-playlist': [playlist: PlaylistSummary]
  'retry-playlists': []
  'open-settings': []
}>()
</script>

<template>
  <section class="view hub-view netease-hub-view" aria-labelledby="netease-hub-heading">
    <header class="hub-hero-header">
      <div>
        <p class="section-kicker">在线流媒体</p>
        <h2 id="netease-hub-heading">网易云音乐</h2>
        <p class="lede">每日推荐、我喜欢的音乐与全部网易云歌单。</p>
      </div>
    </header>

    <div v-if="!props.authenticated" class="empty-collection hub-auth-banner">
      <span class="empty-glyph" aria-hidden="true"><SidebarIcon name="cloud" :size="20" /></span>
      <div>
        <strong>登录网易云音乐后即可浏览全部在线歌单</strong>
        <p>前往设置扫码或验证凭据，即可同步网易云日推、红心与个人歌单。</p>
      </div>
      <button type="button" class="primary-button" @click="emit('open-settings')">前往登录</button>
    </div>

    <!-- 顶部精选双卡：网易云每日推荐 + 我喜欢的音乐 -->
    <section class="hub-section" aria-labelledby="netease-hub-featured-heading">
      <div class="hub-section-head">
        <h3 id="netease-hub-featured-heading">精选直达</h3>
      </div>
      <div class="hub-dual-grid">
        <div class="hub-feature-card is-netease-daily" role="button" tabindex="0" data-netease-hub="daily" @click="emit('open-daily')" @keydown.enter.self="emit('open-daily')">
          <div class="hub-feature-top">
            <span class="hub-feature-badge"><SidebarIcon name="sparkles" :size="14" /> {{ props.dailyDayKey || '今日' }}</span>
            <button
              v-if="props.dailyTracks.length"
              type="button"
              class="hub-quick-play"
              aria-label="播放全部网易云每日推荐"
              title="播放全部"
              @click.stop="emit('play-all-daily')"
            >
              <SidebarIcon name="play" :size="15" />
            </button>
          </div>
          <div class="hub-feature-body">
            <strong>网易云每日推荐</strong>
            <p>{{ props.dailyTracks.length ? `今日已更新 ${props.dailyTracks.length} 首在线推荐` : '来自网易云官方每日歌单推荐' }}</p>
          </div>
        </div>

        <div class="hub-feature-card is-netease-liked" role="button" tabindex="0" data-netease-hub="liked" @click="emit('open-liked')" @keydown.enter.self="emit('open-liked')">
          <div class="hub-feature-top">
            <span class="hub-feature-badge"><SidebarIcon name="heart" :size="14" /> 网易云收藏</span>
            <span class="hub-entry-arrow" aria-hidden="true">→</span>
          </div>
          <div class="hub-feature-body">
            <strong>我喜欢的音乐</strong>
            <p>{{ props.likedTotal > 0 ? `共 ${props.likedTotal} 首网易云红心曲目` : '浏览你在网易云收藏的全部红心歌曲' }}</p>
          </div>
        </div>
      </div>
    </section>

    <!-- 全部网易云歌单封面墙 -->
    <section class="hub-section" aria-labelledby="netease-hub-playlists-heading">
      <div class="hub-section-head">
        <div>
          <h3 id="netease-hub-playlists-heading">我的歌单</h3>
          <p class="hub-section-desc">{{ props.playlists.length ? `共 ${props.playlists.length} 个网易云歌单` : '你创建与收藏的网易云歌单' }}</p>
        </div>
        <button v-if="props.playlistState === 'error'" type="button" class="text-button" @click="emit('retry-playlists')">重新加载 ↻</button>
      </div>
      <p v-if="props.playlistState === 'error'" class="persistent-error">歌单暂时无法加载，请稍后重试。</p>
      <NeteasePlaylistGrid
        :playlists="props.playlists"
        :loading="props.playlistState === 'loading'"
        @select="emit('select-playlist', $event)"
      />
    </section>
  </section>
</template>
