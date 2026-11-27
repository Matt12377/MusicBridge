<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { CatalogItem } from '../../composables/catalog/catalog-presentation.js'
import { getSharedLocalArtistArtworkLoader } from '../../composables/catalog/local-artist-artwork.js'
import SafeArtwork from '../SafeArtwork.vue'
import RoonArtwork from '../RoonArtwork.vue'

const props = defineProps<{ item: CatalogItem; circular?: boolean }>()
const root = ref<HTMLElement | null>(null), localUrl = ref<string>()
let generation = 0, disposed = false, visible = false, observer: IntersectionObserver | undefined

function artworkTargetKey(item: CatalogItem): string {
  if (item.artworkUrl) return `url:${item.artworkUrl}`
  if (item.identity.type === 'local-album') {
    const album = item.identity.value
    return `local-album:${album.rootId}:${album.id}:${album.revision}:${album.artworkState ?? ''}`
  }
  if (item.identity.type === 'local-artist') {
    const artist = item.identity.value
    return `local-artist:${artist.id}:${artist.albumCount}:${artist.trackCount}`
  }
  return `other:${item.key}`
}

const targetKey = computed(() => artworkTargetKey(props.item))

async function read(): Promise<void> {
  const item = props.item, identity = item.identity, expectedKey = targetKey.value, current = ++generation
  if (!visible || item.artworkUrl) { localUrl.value = undefined; return }
  if (identity.type === 'local-album') {
    localUrl.value = undefined
    if (identity.value.artworkState === 'missing') return
    const album = identity.value
    try {
      const result = await window.musicBridge.getLocalAlbumArtwork({ albumKey: album.id, rootId: album.rootId, editionId: album.editionId,
        representativeTrackId: album.representativeTrackId, revision: album.revision, variant: 'grid' })
      if (disposed || !visible || current !== generation || targetKey.value !== expectedKey) return
      localUrl.value = result.grid?.dataUrl ?? result.image?.display.dataUrl
    } catch { /* 保留明确的无图占位，不把封面失败升级为内容或播放失败。 */ }
    return
  }
  if (identity.type === 'local-artist') {
    const loader = getSharedLocalArtistArtworkLoader()
    const cached = loader.peek(identity.value)
    if (cached !== undefined) { localUrl.value = cached ?? undefined; return }
    localUrl.value = undefined
    try {
      const resolved = await loader.load(identity.value, () => !disposed && visible && current === generation && targetKey.value === expectedKey)
      if (disposed || !visible || current !== generation || targetKey.value !== expectedKey) return
      localUrl.value = resolved ?? undefined
    } catch { /* 保留明确的无图占位，不把代表专辑封面读取失败升级为页面错误。 */ }
    return
  }
  localUrl.value = undefined
}
watch(targetKey, () => { void read() })
onMounted(() => {
  if (typeof IntersectionObserver === 'undefined') { visible = true; void read(); return }
  observer = new IntersectionObserver(entries => {
    const next = entries.some(entry => entry.isIntersecting)
    if (next === visible) return
    visible = next
    if (visible) void read()
    else { generation++; localUrl.value = undefined }
  }, { rootMargin: '100px' })
  if (root.value) observer.observe(root.value)
})
onUnmounted(() => { disposed = true; generation++; observer?.disconnect(); localUrl.value = undefined })
</script>

<template>
  <span ref="root" class="catalog-artwork" :class="{ circular }">
    <RoonArtwork v-if="item.source === 'roon'" class="catalog-artwork-image" :reference="item.artworkReference" :alt="item.title" />
    <SafeArtwork v-else class="catalog-artwork-image" :src="item.artworkUrl ?? localUrl" :alt="item.title" :fallback="circular ? '♩' : '♪'" />
  </span>
</template>

<style scoped>
.catalog-artwork { display: block; aspect-ratio: 1; width: 100%; overflow: hidden; border-radius: 10px; background: var(--mb-glass-clear); }
.catalog-artwork.circular { border-radius: 50%; }
.catalog-artwork-image { display: block; width: 100%; height: 100%; }
</style>
