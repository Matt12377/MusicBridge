<script setup lang="ts">
import {
  MOUSA_LOCAL_CHANNELS,
  type MousaDaily35Issue,
  type MousaLocalChannelId,
} from '@music-bridge/contracts'
import SidebarIcon from '../sidebar/SidebarIcon.vue'

const props = defineProps<{
  daily35Issue: MousaDaily35Issue | null
  heartsTotal: number
  localAlbumCount?: number
  personalPlaylistCount?: number
}>()

const emit = defineEmits<{
  'open-local-library': []
  'open-personal-playlists': []
  'open-daily35': []
  'play-daily35': []
  'open-hearts': []
  'play-hearts': []
  'open-channel': [channelId: MousaLocalChannelId]
  'play-channel': [channelId: MousaLocalChannelId]
}>()
</script>

<template>
  <section class="view hub-view local-hub-view" aria-labelledby="local-hub-heading">
    <header class="hub-hero-header">
      <div>
        <p class="section-kicker">Mousa · 本地音乐</p>
        <h2 id="local-hub-heading">本地音乐</h2>
        <p class="lede">私家无损曲库、个人歌单、每日私藏与纯本地分类精选。</p>
      </div>
    </header>

    <!-- 区域 1：核心入口 + 私人精选（四卡全景） -->
    <section class="hub-section" aria-labelledby="local-hub-core-heading">
      <div class="hub-section-head">
        <h3 id="local-hub-core-heading">曲库与私人精选</h3>
      </div>
      <div class="hub-bento-grid">
        <button type="button" class="hub-entry-card is-library" data-hub-action="local-library" @click="emit('open-local-library')">
          <span class="hub-entry-icon"><SidebarIcon name="folder" :size="20" /></span>
          <span class="hub-entry-copy">
            <strong>全部本地曲库</strong>
            <small>{{ props.localAlbumCount ? `已收录 ${props.localAlbumCount} 张本地专辑 · 扫描与元数据管理` : '浏览本机无损专辑、文件夹扫描与封面管理' }}</small>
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
          <div class="hub-feature-body">
            <strong>今日私藏</strong>
            <p>{{ props.daily35Issue?.items.length ? `${props.daily35Issue.recommendationDate} · 已为你精选 ${props.daily35Issue.items.length} 首` : '红心驱动的专属口味推荐，每天准时更新' }}</p>
          </div>
        </div>

        <div class="hub-feature-card is-hearts" role="button" tabindex="0" data-hub-action="mousa-hearts" @click="emit('open-hearts')" @keydown.enter.self="emit('open-hearts')">
          <div class="hub-feature-top">
            <span class="hub-feature-badge"><SidebarIcon name="heart" :size="14" /> 全源聚合</span>
            <button type="button" class="hub-quick-play" aria-label="立即播放红心歌单" title="立即播放" @click.stop="emit('play-hearts')">
              <SidebarIcon name="play" :size="15" />
            </button>
          </div>
          <div class="hub-feature-body">
            <strong>红心歌单</strong>
            <p>{{ props.heartsTotal > 0 ? `已汇聚 ${props.heartsTotal} 首红心珍藏 · 双端实时同步` : '汇总你在本地、网易云与手机端的所有红心歌曲' }}</p>
          </div>
        </div>
      </div>
    </section>

    <!-- 区域 2：7 大纯本地分类推荐频道封面墙 -->
    <section class="hub-section" aria-labelledby="local-hub-channels-heading">
      <div class="hub-section-head">
        <div>
          <h3 id="local-hub-channels-heading">分类推荐歌单</h3>
          <p class="hub-section-desc">严格仅从本机已扫描的无损文件实时精选，结合你的红心画像编排，绝不混入在线曲目。</p>
        </div>
        <span class="hub-pure-pill">纯本地无损 · 7 频道</span>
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
            <span class="hub-channel-cover-badge">{{ ch.badge }}</span>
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
            <small>{{ ch.subtitle }}</small>
          </div>
        </div>
      </div>
    </section>
  </section>
</template>
