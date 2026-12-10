<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import SidebarIcon from '../sidebar/SidebarIcon.vue'

type FallbackIcon = 'sparkles' | 'heart' | 'folder' | 'music-list' | 'vinyl' | 'cloud' | 'bookmark'

const props = withDefaults(defineProps<{
  srcs: readonly string[]
  alt?: string
  fallbackGradient?: string
  fallbackIcon?: FallbackIcon
  fallbackText?: string
}>(), {
  alt: '',
  fallbackGradient: 'linear-gradient(135deg, #252632 0%, #3d3448 100%)',
})

const failedUrls = ref<Set<string>>(new Set())

watch(() => props.srcs, () => {
  if (failedUrls.value.size > 0) failedUrls.value = new Set()
})

const validSrcs = computed(() => {
  const out: string[] = []
  const seen = new Set<string>()
  for (const s of props.srcs) {
    if (!s || seen.has(s) || failedUrls.value.has(s)) continue
    seen.add(s)
    out.push(s)
    if (out.length >= 4) break
  }
  return out
})

// 2–3 张封面时不再退化为单图，按对开 / 一大两小拼贴，封面墙更饱满
const mode = computed<'quad' | 'trio' | 'duo' | 'single' | 'fallback'>(() => {
  const n = validSrcs.value.length
  if (n >= 4) return 'quad'
  if (n === 3) return 'trio'
  if (n === 2) return 'duo'
  if (n === 1) return 'single'
  return 'fallback'
})

function onImgError(url: string): void {
  const next = new Set(failedUrls.value)
  next.add(url)
  failedUrls.value = next
}
</script>

<template>
  <span class="cover-mosaic" :class="`is-${mode}`" :style="{ background: props.fallbackGradient }">
    <template v-if="mode === 'quad' || mode === 'trio' || mode === 'duo'">
      <img
        v-for="(src, idx) in validSrcs"
        :key="`${idx}:${src.slice(0, 48)}`"
        :src="src"
        :alt="idx === 0 ? props.alt : ''"
        loading="lazy"
        decoding="async"
        @error="onImgError(src)"
      />
    </template>
    <img
      v-else-if="mode === 'single'"
      :src="validSrcs[0]"
      :alt="props.alt"
      loading="lazy"
      decoding="async"
      @error="onImgError(validSrcs[0]!)"
    />
    <span v-else class="cover-mosaic-fallback" aria-hidden="true">
      <SidebarIcon v-if="props.fallbackIcon" :name="props.fallbackIcon" :size="22" />
      <strong v-else-if="props.fallbackText">{{ props.fallbackText }}</strong>
      <span v-else>♪</span>
    </span>
  </span>
</template>

<style scoped>
.cover-mosaic {
  position: relative;
  display: grid;
  width: 100%;
  height: 100%;
  overflow: hidden;
}
.cover-mosaic.is-quad {
  grid-template-columns: repeat(2, 1fr);
  grid-template-rows: repeat(2, 1fr);
  gap: 1px;
}
.cover-mosaic.is-trio {
  grid-template-columns: repeat(2, 1fr);
  grid-template-rows: repeat(2, 1fr);
  gap: 1px;
}
.cover-mosaic.is-trio img:first-child {
  grid-row: 1 / span 2;
}
.cover-mosaic.is-duo {
  grid-template-columns: repeat(2, 1fr);
  grid-template-rows: 1fr;
  gap: 1px;
}
.cover-mosaic.is-single {
  grid-template-columns: 1fr;
  grid-template-rows: 1fr;
}
.cover-mosaic img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
  min-height: 0;
  animation: cover-mosaic-fade 280ms ease both;
}
@keyframes cover-mosaic-fade {
  from { opacity: 0; }
  to { opacity: 1; }
}
@media (prefers-reduced-motion: reduce) {
  .cover-mosaic img { animation: none; }
}
.cover-mosaic.is-fallback {
  place-items: center;
  color: #fff;
}
.cover-mosaic-fallback {
  display: grid;
  place-items: center;
  font-size: 20px;
  font-weight: 700;
  opacity: 0.92;
}
</style>
