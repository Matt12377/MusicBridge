<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import type { CatalogItem } from '../../composables/catalog/catalog-presentation.js'
import { getSharedCatalogLocalAlbumArtworkLoader } from '../../composables/catalog/local-album-artwork.js'
import { getSharedLocalArtistArtworkLoader, type ResolvedLocalArtistArtwork } from '../../composables/catalog/local-artist-artwork.js'
import { roonArtworkCache, type RoonArtworkLease } from '../../roon-artwork-cache.js'
import SafeArtwork from '../SafeArtwork.vue'
import RoonArtwork from '../RoonArtwork.vue'

const props = defineProps<{ item: CatalogItem; circular?: boolean }>()
const root = ref<HTMLElement | null>(null), localUrl = ref<string>()
let generation = 0, disposed = false, visible = false, observer: IntersectionObserver | undefined
let roonLease: RoonArtworkLease | undefined, roonController: AbortController | undefined
let removeRoonInvalidation: (() => void) | undefined, removeLocalAlbumInvalidation: (() => void) | undefined, usingRoonPortrait = false

function releaseRoonLease(): void {
  roonController?.abort()
  roonController = undefined
  roonLease?.release()
  roonLease = undefined
  usingRoonPortrait = false
}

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

async function applyResolvedArtistArtwork(
  resolved: ResolvedLocalArtistArtwork | undefined,
  current: number,
  expectedKey: string,
): Promise<void> {
  if (disposed || !visible || current !== generation || targetKey.value !== expectedKey) return
  if (!resolved || resolved.kind === 'none') {
    releaseRoonLease()
    localUrl.value = undefined
    return
  }
  if (resolved.kind === 'url') {
    releaseRoonLease()
    localUrl.value = resolved.url
    return
  }
  releaseRoonLease()
  const controller = new AbortController()
  roonController = controller
  try {
    const acquired = await roonArtworkCache.acquire(
      { reference: resolved.reference, width: 256, height: 256, scale: 'fill', format: 'image/jpeg' },
      { signal: controller.signal, priority: 'visible' },
    )
    if (disposed || !visible || current !== generation || targetKey.value !== expectedKey || controller.signal.aborted) {
      acquired.release()
      return
    }
    roonLease = acquired
    usingRoonPortrait = true
    localUrl.value = acquired.url
  } catch {
    if (current === generation && targetKey.value === expectedKey) localUrl.value = undefined
  } finally {
    if (roonController === controller) roonController = undefined
  }
}

async function read(): Promise<void> {
  const item = props.item, identity = item.identity, expectedKey = targetKey.value, current = ++generation
  if (!visible || item.artworkUrl) { releaseRoonLease(); localUrl.value = undefined; return }
  if (identity.type === 'local-album') {
    releaseRoonLease()
    const album = identity.value
    const loader = getSharedCatalogLocalAlbumArtworkLoader()
    const cached = loader.peek(album)
    if (cached !== undefined) {
      localUrl.value = cached.status === 'ready' ? cached.url : undefined
      return
    }
    localUrl.value = undefined
    try {
      const resolved = await loader.load(album, () => !disposed && visible && current === generation && targetKey.value === expectedKey)
      if (disposed || !visible || current !== generation || targetKey.value !== expectedKey) return
      localUrl.value = resolved?.status === 'ready' ? resolved.url : undefined
    } catch { /* 保留明确的无图占位，不把封面失败升级为内容或播放失败。 */ }
    return
  }
  if (identity.type === 'local-artist') {
    const loader = getSharedLocalArtistArtworkLoader()
    const cached = loader.peek(identity.value)
    if (cached !== undefined) {
      await applyResolvedArtistArtwork(cached, current, expectedKey)
      return
    }
    releaseRoonLease()
    localUrl.value = undefined
    try {
      const resolved = await loader.load(identity.value, () => !disposed && visible && current === generation && targetKey.value === expectedKey)
      await applyResolvedArtistArtwork(resolved, current, expectedKey)
    } catch { /* 保留明确的无图占位，不把头像读取失败升级为页面错误。 */ }
    return
  }
  releaseRoonLease()
  localUrl.value = undefined
}
watch(targetKey, () => { void read() })
onMounted(() => {
  removeRoonInvalidation = roonArtworkCache.subscribeInvalidation(() => {
    const wasRoon = usingRoonPortrait
    releaseRoonLease()
    if (wasRoon) {
      localUrl.value = undefined
      if (visible) void read()
    }
  })
  removeLocalAlbumInvalidation = getSharedCatalogLocalAlbumArtworkLoader().subscribeInvalidation(albumKey => {
    if (props.item.identity.type !== 'local-album') return
    if (albumKey !== null && props.item.identity.value.id !== albumKey) return
    localUrl.value = undefined
    if (visible) void read()
  })
  if (typeof IntersectionObserver === 'undefined') { visible = true; void read(); return }
  const scrollRoot = root.value?.closest<HTMLElement>('.content-scroll') ?? null
  observer = new IntersectionObserver(entries => {
    const next = entries.some(entry => entry.isIntersecting)
    if (next === visible) return
    visible = next
    if (visible) void read()
    else { generation++; releaseRoonLease(); localUrl.value = undefined }
  }, { root: scrollRoot, rootMargin: '200px 0px' })
  if (root.value) observer.observe(root.value)
})
onUnmounted(() => {
  disposed = true
  generation++
  removeRoonInvalidation?.()
  removeRoonInvalidation = undefined
  removeLocalAlbumInvalidation?.()
  removeLocalAlbumInvalidation = undefined
  observer?.disconnect()
  releaseRoonLease()
  localUrl.value = undefined
})
</script>

<template>
  <span ref="root" class="catalog-artwork" :class="{ circular }">
    <RoonArtwork v-if="item.source === 'roon'" class="catalog-artwork-image" :reference="item.artworkReference" :alt="item.title" />
    <SafeArtwork v-else class="catalog-artwork-image" :src="item.artworkUrl ?? localUrl" :alt="item.title" :fallback="circular ? '♩' : '♪'" />
  </span>
</template>

<style scoped>
.catalog-artwork { position: relative; display: block; aspect-ratio: 1; width: 100%; overflow: hidden; border-radius: 10px; background: var(--mb-glass-clear); }
.catalog-artwork.circular { border-radius: 50%; }
.catalog-artwork-image { display: block; width: 100%; height: 100%; }
.catalog-artwork :deep(img) { width: 100%; height: 100%; object-fit: cover; display: block; }
.catalog-artwork.circular :deep(img) { object-position: center 20%; }
</style>
