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

const mode = computed<'quad' | 'single' | 'fallback'>(() => {
  if (validSrcs.value.length >= 4) return 'quad'
  if (validSrcs.value.length >= 1) return 'single'
  return 'fallback'
})

function onImgError(url: string): void {
  const next = new Set(failedUrls.value)
  next.add(url)
  failedUrls.value = next
}
</script>

<template>
  <span class="cover-mosaic" :class="`is-${mode}`" :style="mode === 'fallback' ? { background: props.fallbackGradient } : undefined">
    <template v-if="mode === 'quad'">
      <img
        v-for="(src, idx) in validSrcs.slice(0, 4)"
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
  background: rgba(128, 128, 128, 0.14);
}
.cover-mosaic.is-quad {
  grid-template-columns: repeat(2, 1fr);
  grid-template-rows: repeat(2, 1fr);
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
