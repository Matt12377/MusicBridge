<script setup lang="ts">
import { computed, inject } from 'vue'
import {
  MOUSA_LOCAL_CHANNELS,
  type MousaDaily35Issue,
  type MousaHeartPlaylistPage,
  type MousaLocalChannelId,
  type MousaLocalChannelPreview,
  type LibraryGovernanceHealthReport,
  type LibraryGovernanceFacetTrackItem,
} from '@music-bridge/contracts'
import { mousaArtworkKey } from '../../mousa-artwork-context.js'
import CoverMosaic from '../media/CoverMosaic.vue'
import SidebarIcon from '../sidebar/SidebarIcon.vue'
import DualAxisGenreBrowser from './DualAxisGenreBrowser.vue'

const props = defineProps<{
  daily35Issue: MousaDaily35Issue | null
  heartsPage: MousaHeartPlaylistPage
  heartsTotal: number
  channelPreviews: Partial<Record<MousaLocalChannelId, MousaLocalChannelPreview>>
  localAlbumCount?: number
  personalPlaylistCount?: number
  governanceHealth?: LibraryGovernanceHealthReport | null
}>()

const emit = defineEmits<{
  'open-local-library': []
  'open-library-governance': []
  'open-personal-playlists': []
  'open-daily35': []
  'play-daily35': []
  'open-hearts': []
  'play-hearts': []
  'open-channel': [channelId: MousaLocalChannelId]
  'play-channel': [channelId: MousaLocalChannelId]
  'reveal-in-finder': [payload: { rootId: string; relativePath: string }]
  'play-facet-tracks': [tracks: readonly LibraryGovernanceFacetTrackItem[]]
}>()

const mousaArtwork = inject(mousaArtworkKey, undefined)

// 顶部一行关键数字：只展示已经读到的真实统计，没读到的不占位、不显示 0
const heroStats = computed(() => {
  const stats: Array<{ key: string; value: string; label: string }> = []
  if (props.localAlbumCount && props.localAlbumCount > 0) {
    stats.push({ key: 'albums', value: props.localAlbumCount.toLocaleString(), label: '张专辑' })
  }
  const tracks = props.governanceHealth?.effectivePlayableTracks ?? 0
  if (tracks > 0) stats.push({ key: 'tracks', value: tracks.toLocaleString(), label: '首曲目' })
  if (props.heartsTotal > 0) stats.push({ key: 'hearts', value: props.heartsTotal.toLocaleString(), label: '首红心' })
  if (props.personalPlaylistCount && props.personalPlaylistCount > 0) {
    stats.push({ key: 'playlists', value: props.personalPlaylistCount.toLocaleString(), label: '个歌单' })
  }
  return stats
})

const daily35Srcs = computed<string[]>(() => {
  const items = props.daily35Issue?.items ?? []
  return mousaArtwork?.resolveRecordings(items.map(i => i.recording), 4)
    ?? items.map(i => i.recording.artworkUrl).filter((u): u is string => Boolean(u)).slice(0, 4)
})

const heartsSrcs = computed<string[]>(() => {
  const items = props.heartsPage.items
  return mousaArtwork?.resolveRecordings(items.map(i => i.recording), 4)
    ?? items.map(i => i.recording.artworkUrl).filter((u): u is string => Boolean(u)).slice(0, 4)
})

const libraryPreviewSrcs = computed<string[]>(() => {
  if (!mousaArtwork) return []
  const hashes: string[] = []
  for (const ch of MOUSA_LOCAL_CHANNELS) {
    const preview = props.channelPreviews[ch.id]
    if (preview?.artworkHashes.length) {
      hashes.push(...preview.artworkHashes)
      if (hashes.length >= 8) break
    }
  }
  return mousaArtwork.resolveHashes(hashes, 4)
})

function channelCoverSrcs(channelId: MousaLocalChannelId): string[] {
  const preview = props.channelPreviews[channelId]
  if (!preview?.artworkHashes.length || !mousaArtwork) return []
  return mousaArtwork.resolveHashes(preview.artworkHashes, 4)
}

function channelMatchedCount(channelId: MousaLocalChannelId): number | undefined {
  return props.channelPreviews[channelId]?.totalMatched
}
</script>

<template>
  <section class="view hub-view local-hub-view" aria-labelledby="local-hub-heading">
    <header class="hub-hero-header">
      <div>
        <p class="section-kicker">Mousa · 本地音乐</p>
        <h2 id="local-hub-heading">本地音乐</h2>
        <p class="lede">私家无损曲库、个人歌单、今日私藏与纯本地分类精选。</p>
        <ul v-if="heroStats.length" class="hub-hero-stats" aria-label="本地曲库概况">
          <li v-for="stat in heroStats" :key="stat.key">
            <strong class="tabular-nums">{{ stat.value }}</strong>
            <span>{{ stat.label }}</span>
          </li>
        </ul>
      </div>
      <button
        type="button"
        class="hub-media-center-btn"
        data-hub-action="library-governance"
        @click="emit('open-library-governance')"
      >
        <SidebarIcon name="settings" :size="14" />
        <span>媒体处理中心</span>
        <span aria-hidden="true">→</span>
      </button>
    </header>

    <!-- 区域 1：核心入口 + 私人精选（四卡全景 + 真实封面拼贴） -->
    <section class="hub-section" aria-labelledby="local-hub-core-heading">
      <div class="hub-section-head">
        <h3 id="local-hub-core-heading">曲库与私人精选</h3>
      </div>
      <div class="hub-bento-grid">
        <button type="button" class="hub-entry-card is-library" data-hub-action="local-library" @click="emit('open-local-library')">
          <span v-if="libraryPreviewSrcs.length" class="hub-entry-thumb">
            <CoverMosaic :srcs="libraryPreviewSrcs" alt="本地曲库封面" />
          </span>
          <span v-else class="hub-entry-icon"><SidebarIcon name="folder" :size="20" /></span>
          <span class="hub-entry-copy">
            <strong>全部本地曲库</strong>
            <small>{{ props.localAlbumCount ? `${props.localAlbumCount.toLocaleString()} 张专辑 · 按封面墙浏览与播放` : '浏览本机无损专辑与封面墙' }}</small>
          </span>
          <span class="hub-entry-arrow" aria-hidden="true">→</span>
        </button>

        <button type="button" class="hub-entry-card is-playlists" data-hub-action="personal-playlists" @click="emit('open-personal-playlists')">
          <span class="hub-entry-icon"><SidebarIcon name="music-list" :size="20" /></span>
          <span class="hub-entry-copy">
            <strong>个人歌单</strong>
            <small>{{ props.personalPlaylistCount ? `${props.personalPlaylistCount} 个自建歌单 · 支持自由整理与混编` : '管理你的自建私人歌单与收藏合集' }}</small>
          </span>
          <span class="hub-entry-arrow" aria-hidden="true">→</span>
        </button>

        <div class="hub-feature-card is-daily35" role="button" tabindex="0" data-hub-action="mousa-daily35" @click="emit('open-daily35')" @keydown.enter.self="emit('open-daily35')">
          <div class="hub-feature-top">
            <span class="hub-feature-badge"><SidebarIcon name="sparkles" :size="14" /> 每日 35 首</span>
            <button type="button" class="hub-quick-play" aria-label="立即播放今日私藏" title="立即播放" @click.stop="emit('play-daily35')">
              <SidebarIcon name="play" :size="15" />
            </button>
          </div>
          <div class="hub-feature-row">
            <span class="hub-feature-thumb">
              <CoverMosaic
                :srcs="daily35Srcs"
                alt="今日私藏封面"
                fallback-gradient="linear-gradient(135deg, #2a2430 0%, #f59e0b 100%)"
                fallback-icon="sparkles"
              />
            </span>
            <div class="hub-feature-body">
              <strong>今日私藏</strong>
              <p>{{ props.daily35Issue?.items.length ? `${props.daily35Issue.recommendationDate} · 已为你精选 ${props.daily35Issue.items.length} 首` : '根据红心和收听记录，重温偏爱、发现新歌' }}</p>
            </div>
          </div>
        </div>

        <div class="hub-feature-card is-hearts" role="button" tabindex="0" data-hub-action="mousa-hearts" @click="emit('open-hearts')" @keydown.enter.self="emit('open-hearts')">
          <div class="hub-feature-top">
            <span class="hub-feature-badge"><SidebarIcon name="heart" :size="14" /> 私人红心</span>
            <button type="button" class="hub-quick-play" aria-label="立即播放红心歌单" title="立即播放" @click.stop="emit('play-hearts')">
              <SidebarIcon name="play" :size="15" />
            </button>
          </div>
          <div class="hub-feature-row">
            <span class="hub-feature-thumb">
              <CoverMosaic
                :srcs="heartsSrcs"
                alt="红心歌单封面"
                fallback-gradient="linear-gradient(135deg, #fa2d48 0%, #9b1c3c 100%)"
                fallback-icon="heart"
              />
            </span>
            <div class="hub-feature-body">
              <strong>红心歌单</strong>
              <p>{{ props.heartsTotal > 0 ? `已珍藏 ${props.heartsTotal} 首私人红心 · 独立于云平台` : '你的 Mousa 私人红心珍藏 · 独立于云平台账号' }}</p>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- 区域 2：7 大纯本地分类推荐频道封面墙（真实 2×2 本机无损封面拼贴） -->
    <section class="hub-section" aria-labelledby="local-hub-channels-heading">
      <div class="hub-section-head">
        <div>
          <h3 id="local-hub-channels-heading">分类推荐歌单</h3>
          <p class="hub-section-desc">严格仅从本机已扫描的无损文件实时精选，结合你的红心画像编排，绝不混入在线曲目。</p>
        </div>
        <span class="hub-pure-pill">纯本地无损 · {{ MOUSA_LOCAL_CHANNELS.length }} 频道</span>
      </div>
      <div class="hub-channel-wall">
        <div
          v-for="ch in MOUSA_LOCAL_CHANNELS"
          :key="ch.id"
          class="hub-channel-card"
          role="button"
          tabindex="0"
          :data-hub-channel="ch.id"
          @click="emit('open-channel', ch.id)"
          @keydown.enter.self="emit('open-channel', ch.id)"
        >
          <div class="hub-channel-cover" :style="{ background: `linear-gradient(135deg, #1b1d24 0%, ${ch.accent} 100%)` }">
            <CoverMosaic
              v-if="channelCoverSrcs(ch.id).length"
              class="hub-channel-cover-mosaic"
              :srcs="channelCoverSrcs(ch.id)"
              :alt="`${ch.title} 封面`"
              :fallback-gradient="`linear-gradient(135deg, #1b1d24 0%, ${ch.accent} 100%)`"
            />
            <span class="hub-channel-cover-scrim" :class="{ 'has-art': channelCoverSrcs(ch.id).length > 0 }" aria-hidden="true"></span>
            <span class="hub-channel-cover-badge" :style="{ '--ch-accent': ch.accent }">{{ ch.badge }}</span>
            <strong class="hub-channel-cover-title">{{ ch.shortTitle }}</strong>
            <button
              type="button"
              class="hub-cover-play"
              :aria-label="`立即播放 ${ch.title}`"
              title="一键起播"
              @click.stop="emit('play-channel', ch.id)"
            >
              <SidebarIcon name="play" :size="16" />
            </button>
          </div>
          <div class="hub-channel-meta">
            <strong>{{ ch.title }}</strong>
            <small>
              <template v-if="channelMatchedCount(ch.id)">本机匹配 {{ channelMatchedCount(ch.id) }} 首 · 纯本地无损</template>
              <template v-else>{{ ch.subtitle }}</template>
            </small>
          </div>
        </div>
      </div>
    </section>

    <!-- 区域 3：按流派与语种探索（与上方 Bento / 封面墙完全统一视觉语言） -->
    <DualAxisGenreBrowser
      @open-governance="emit('open-library-governance')"
      @reveal-in-finder="emit('reveal-in-finder', $event)"
      @play-tracks="emit('play-facet-tracks', $event)"
    />
  </section>
</template>

<style scoped>
.hub-hero-header {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
}
.hub-hero-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 18px;
  margin: 14px 0 0;
  padding: 0;
  list-style: none;
}
.hub-hero-stats li {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  font-size: 12px;
  color: var(--mb-text-secondary);
}
.hub-hero-stats strong {
  font-size: 17px;
  font-weight: 680;
  letter-spacing: -0.3px;
  color: var(--mb-text-primary);
}
.hub-media-center-btn {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 8px 14px;
  border-radius: 999px;
  border: 1px solid var(--mb-glass-border, rgba(255, 255, 255, 0.14));
  background: var(--mb-glass-clear, rgba(255, 255, 255, 0.06));
  color: inherit;
  font: inherit;
  font-size: 12.5px;
  font-weight: 600;
  cursor: pointer;
  transition: border-color 150ms ease, background-color 150ms ease;
}
.hub-media-center-btn:hover {
  border-color: var(--mb-accent, #fa2d48);
  background: color-mix(in srgb, var(--mb-accent, #fa2d48) 12%, transparent);
}
</style>
