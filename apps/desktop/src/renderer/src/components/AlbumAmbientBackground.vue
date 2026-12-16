<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue'
import type { TrackSummary } from '@music-bridge/contracts'
import defaultScene from '../assets/ambient-default-scene.png'
import { decodeAmbientImage, useAmbientArtwork } from '../composables/ambientArtwork.js'
import { DEFAULT_FLUID_PALETTE, extractArtworkPalette, type ArtworkFluidPalette } from '../composables/artworkPalette.js'
import { roonArtworkCache } from '../roon-artwork-cache.js'

const props = defineProps<{
  currentTrack?: TrackSummary
  playing?: boolean
}>()

const source = computed(() => props.currentTrack?.artworkReference
  ? `roon:${props.currentTrack.artworkReference}`
  : props.currentTrack?.artworkUrl)
const artwork = useAmbientArtwork(source, defaultScene, async (src, { signal }) => {
  if (!src.startsWith('roon:')) return decodeAmbientImage(src, { signal })
  const lease = await roonArtworkCache.acquire({ reference: src.slice(5), width: 768, height: 768, scale: 'fit', format: 'image/jpeg' }, { signal, priority: 'playing' })
  return { src: lease.url, release: () => lease.release() }
})
const unsubscribeInvalidation = roonArtworkCache.subscribeInvalidation(() => artwork.invalidate())
onScopeDispose(unsubscribeInvalidation)
const releaseFrame = (element: Element) => artwork.releaseFrame(element.getAttribute('data-artwork-frame') ?? '')

const palette = ref<ArtworkFluidPalette>(DEFAULT_FLUID_PALETTE)
let paletteSeq = 0
watch(() => [artwork.value.src, artwork.value.isCover] as const, ([src, isCover]) => {
  const token = ++paletteSeq
  if (!isCover || !src) {
    palette.value = DEFAULT_FLUID_PALETTE
    return
  }
  void extractArtworkPalette(src).then(extracted => {
    if (token === paletteSeq) palette.value = extracted
  })
}, { immediate: true })

const fluidVars = computed<Record<string, string>>(() => ({
  '--fluid-base': palette.value.base,
  '--fluid-c1': palette.value.orbs[0],
  '--fluid-c2': palette.value.orbs[1],
  '--fluid-c3': palette.value.orbs[2],
  '--fluid-c4': palette.value.orbs[3],
}))
</script>

<template>
  <div
    class="album-ambient"
    :class="{ 'has-cover': artwork.isCover }"
    :data-playing="props.playing === true ? 'true' : 'false'"
    :style="fluidVars"
    aria-hidden="true"
  >
    <Transition name="ambient-cover" @after-leave="releaseFrame">
      <div
        :key="artwork.frameToken"
        class="ambient-image-frame"
        :class="{ 'album-ambient-cover': artwork.isCover }"
        :data-artwork-frame="artwork.frameToken"
      >
        <img :src="artwork.src" alt="" />
      </div>
    </Transition>
    <div class="ambient-fluid-stage">
      <span class="ambient-fluid-orb orb-1"></span>
      <span class="ambient-fluid-orb orb-2"></span>
      <span class="ambient-fluid-orb orb-3"></span>
      <span class="ambient-fluid-orb orb-4"></span>
    </div>
    <div class="album-ambient-wash"></div>
  </div>
</template>
