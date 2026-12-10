<script setup lang="ts">
import { computed } from 'vue'
import type { FavoritePage, FavoriteRecord, RoonLibraryItem, RoonLibraryPage } from '@music-bridge/contracts'
import RoonArtwork from '../RoonArtwork.vue'
import SidebarIcon from '../sidebar/SidebarIcon.vue'

const props = defineProps<{
  albumsPage: RoonLibraryPage
  albumsLoading: boolean
  favoritesPage: FavoritePage
  favoritesLoading: boolean
}>()

const emit = defineEmits<{
  'open-albums': []
  'open-artists': []
  'open-genres': []
  'open-playlists': []
  'open-favorites': []
  'select-album': [album: RoonLibraryItem]
}>()

const firstAlbumArtworkRef = computed(() =>
  props.albumsPage.items.find(a => Boolean(a.artworkReference))?.artworkReference,
)

const albumArtByTitle = computed(() => {
  const map = new Map<string, string>()
  for (const album of props.albumsPage.items) {
    if (album.artworkReference && album.title) {
      map.set(album.title.trim().toLowerCase(), album.artworkReference)
    }
  }
  return map
})

function favoriteArtworkRef(fav: FavoriteRecord): string | undefined {
  const albumTitle = (fav.album || fav.title || '').trim().toLowerCase()
  return albumTitle ? albumArtByTitle.value.get(albumTitle) : undefined
}

const roonEntries = [
  { id: 'albums', title: '专辑', subtitle: '按专辑封面浏览完整 Roon 曲库', icon: 'vinyl' as const },
  { id: 'artists', title: '艺术家', subtitle: '按演出者与创作者探索全部作品', icon: 'people' as const },
  { id: 'genres', title: '流派', subtitle: '按曲风流派分类发现音乐', icon: 'collection' as const },
  { id: 'playlists', title: 'Roon 歌单', subtitle: '浏览并播放你在 Roon 中创建的歌单', icon: 'music-list' as const },
  { id: 'favorites', title: 'Roon 收藏', subtitle: '你在 Roon 中收藏的歌曲、专辑与艺人', icon: 'bookmark' as const },
] as const

function onEntryClick(id: (typeof roonEntries)[number]['id']): void {
  if (id === 'albums') emit('open-albums')
  else if (id === 'artists') emit('open-artists')
  else if (id === 'genres') emit('open-genres')
  else if (id === 'playlists') emit('open-playlists')
  else emit('open-favorites')
}
</script>

<template>
  <section class="view hub-view roon-hub-view" aria-labelledby="roon-hub-heading">
    <header class="hub-hero-header">
      <div>
        <p class="section-kicker">Roon Core</p>
        <h2 id="roon-hub-heading">Roon 曲库</h2>
        <p class="lede">集中浏览 Roon 专辑、艺术家、流派与收藏。</p>
      </div>
    </header>

    <!-- 四大浏览入口 -->
    <section class="hub-section" aria-labelledby="roon-hub-entries-heading">
      <div class="hub-section-head">
        <h3 id="roon-hub-entries-heading">曲库入口</h3>
      </div>
      <div class="hub-quad-grid">
        <button
          v-for="entry in roonEntries"
          :key="entry.id"
          type="button"
          class="hub-entry-card"
          :data-roon-hub-entry="entry.id"
          @click="onEntryClick(entry.id)"
        >
          <span v-if="entry.id === 'albums' && firstAlbumArtworkRef" class="hub-entry-thumb">
            <RoonArtwork class="hub-entry-roon-art" :reference="firstAlbumArtworkRef" alt="Roon 专辑封面" />
          </span>
          <span v-else class="hub-entry-icon"><SidebarIcon :name="entry.icon" :size="19" /></span>
          <span class="hub-entry-copy">
            <strong>{{ entry.title }}</strong>
            <small>
              <template v-if="entry.id === 'albums' && (props.albumsPage.total ?? 0) > 0">共 {{ props.albumsPage.total }} 张专辑</template>
              <template v-else-if="entry.id === 'favorites' && (props.favoritesPage.total ?? 0) > 0">共 {{ props.favoritesPage.total }} 项收藏</template>
              <template v-else>{{ entry.subtitle }}</template>
            </small>
          </span>
          <span class="hub-entry-arrow" aria-hidden="true">→</span>
        </button>
      </div>
    </section>

    <!-- 精选 Roon 专辑预览 -->
    <section class="hub-section" aria-labelledby="roon-hub-albums-heading">
      <div class="hub-section-head">
        <div>
          <h3 id="roon-hub-albums-heading">专辑预览</h3>
          <p class="hub-section-desc">来自当前已连接的 Roon Core 音乐库</p>
        </div>
        <button type="button" class="text-button" @click="emit('open-albums')">查看全部专辑 →</button>
      </div>
      <div v-if="props.albumsLoading && !props.albumsPage.items.length" class="hub-preview-grid" aria-busy="true">
        <span v-for="idx in 5" :key="idx" class="home-cover-skeleton"></span>
      </div>
      <div v-else-if="props.albumsPage.items.length" class="hub-preview-grid">
        <button
          v-for="album in props.albumsPage.items.slice(0, 10)"
          :key="album.reference"
          type="button"
          class="home-cover-card"
          @click="emit('select-album', album)"
        >
          <span class="home-cover-frame">
            <RoonArtwork class="home-cover-art" :reference="album.artworkReference" :alt="`${album.title} 封面`" />
          </span>
          <span class="home-cover-copy">
            <strong>{{ album.title }}</strong>
            <small>{{ album.subtitle || 'Roon 专辑' }}</small>
          </span>
        </button>
      </div>
      <div v-else class="empty-collection">
        <span class="empty-glyph" aria-hidden="true"><SidebarIcon name="vinyl" :size="20" /></span>
        <div>
          <strong>暂未读取到 Roon 专辑</strong>
          <p>请确认 Roon Core 已连接，或点击进入专辑页重新刷新。</p>
        </div>
        <button type="button" class="secondary-button" @click="emit('open-albums')">打开专辑页</button>
      </div>
    </section>

    <!-- Roon 收藏快捷入口 -->
    <section class="hub-section" aria-labelledby="roon-hub-favs-heading">
      <div class="hub-section-head">
        <div>
          <h3 id="roon-hub-favs-heading">Roon 收藏</h3>
          <p class="hub-section-desc">快速进入你在 Roon 中标记的喜欢歌曲、专辑与艺人</p>
        </div>
        <button type="button" class="text-button" @click="emit('open-favorites')">查看全部收藏 →</button>
      </div>
      <div v-if="props.favoritesLoading && !props.favoritesPage.items.length" class="hub-fav-strip" aria-busy="true">
        <span class="loading-line"></span>
      </div>
      <div v-else-if="props.favoritesPage.items.length" class="hub-fav-strip">
        <button
          v-for="fav in props.favoritesPage.items.slice(0, 6)"
          :key="fav.favoriteId"
          type="button"
          class="hub-fav-chip"
          @click="emit('open-favorites')"
        >
          <span v-if="favoriteArtworkRef(fav)" class="hub-fav-thumb">
            <RoonArtwork class="hub-fav-roon-art" :reference="favoriteArtworkRef(fav)" :alt="fav.title" />
          </span>
          <SidebarIcon v-else name="bookmark" :size="13" />
          <span>{{ fav.title }}</span>
          <small v-if="fav.subtitle">{{ fav.subtitle }}</small>
        </button>
      </div>
      <div v-else class="hub-fav-empty">
        <span>暂无已读取的 Roon 收藏预览。</span>
        <button type="button" class="text-button" @click="emit('open-favorites')">前往 Roon 收藏 →</button>
      </div>
    </section>
  </section>
</template>
