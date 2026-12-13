<script setup lang="ts">
import { computed, ref } from 'vue'
import { catalogSourceLabel, type CatalogItem } from '../../composables/catalog/catalog-presentation.js'
import { useGridWindow } from '../../composables/useGridWindow.js'
import { localAlbumPrimaryBadge, type LocalAlbumBadge } from '../library/local-browser/presentation.js'
import CatalogArtwork from './CatalogArtwork.vue'
const props = defineProps<{ items: readonly CatalogItem[]; preview?: boolean }>()
const emit = defineEmits<{ select: [item: CatalogItem] }>()
const root = ref<HTMLElement | null>(null)
const grid = useGridWindow(computed(() => props.items), root, { enabled: () => !props.preview })
function itemBadge(item: CatalogItem): LocalAlbumBadge | null {
  return item.identity.type === 'local-album' ? localAlbumPrimaryBadge(item.identity.value) : null
}
function itemMetaLine(item: CatalogItem): string {
  if (item.identity.type !== 'local-album') return catalogSourceLabel[item.source]
  const album = item.identity.value
  const form = album.masterKind === 'whole-disc-split'
    ? `整轨备份 · ${album.trackCount} 轨（另有分轨）`
    : album.masterKind === 'whole-disc-unsplit' || album.statuses.includes('cue-unsplit')
      ? `整轨母带 · 未分轨 · ${album.trackCount} 轨`
      : album.trackCount >= 2
        ? `已分轨 · ${album.trackCount} 首`
        : null
  return [catalogSourceLabel[item.source], album.versionLabel, form].filter(Boolean).join(' · ')
}
</script>

<template>
  <div ref="root" class="catalog-album-grid" v-bind="grid.attrs.value" :style="grid.rootStyle.value" role="list" @focusin="grid.onFocusIn" @focusout="grid.onFocusOut" @keydown="grid.onKeydown">
    <div v-for="{ item, index, style } in grid.rendered.value" :key="item.key" :data-grid-index="index" :style="style" role="listitem">
      <button type="button" class="catalog-album-card" :aria-label="`${item.title} · ${catalogSourceLabel[item.source]}`" @click="emit('select', item)">
        <span class="catalog-album-art-frame">
          <CatalogArtwork :item="item" />
          <span v-if="itemBadge(item)" class="catalog-album-corner-badge" :class="`is-${itemBadge(item)!.tone}`">{{ itemBadge(item)!.label }}</span>
        </span>
        <strong>{{ item.title }}</strong><small>{{ item.subtitle }}</small><small class="catalog-album-source">{{ itemMetaLine(item) }}</small>
      </button>
    </div>
  </div>
</template>

<style scoped>
.catalog-album-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(176px, 1fr)); gap: 28px 24px; }
.catalog-album-card { display: flex; flex-direction: column; align-items: stretch; gap: 7px; width: 100%; height: 100%; padding: 0; border: 0; background: transparent; text-align: left; color: inherit; cursor: pointer; }
.catalog-album-card .catalog-artwork { margin-bottom: 7px; }
.catalog-album-art-frame { position: relative; display: block; width: 100%; }
.catalog-album-corner-badge { position: absolute; top: 8px; left: 8px; z-index: 2; max-width: calc(100% - 16px); padding: 2px 7px; border-radius: 999px; font-size: 10px; font-weight: 600; line-height: 1.45; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; backdrop-filter: blur(12px); -webkit-backdrop-filter: blur(12px); pointer-events: none; box-shadow: 0 2px 8px rgba(0, 0, 0, 0.35); }
.catalog-album-corner-badge.is-master { background: rgba(34, 26, 12, 0.82); color: #f5d380; border: 1px solid rgba(245, 211, 128, 0.42); }
.catalog-album-corner-badge.is-dsd { background: rgba(28, 22, 48, 0.84); color: #d1c4ff; border: 1px solid rgba(192, 174, 255, 0.42); }
.catalog-album-corner-badge.is-hires { background: rgba(24, 30, 38, 0.8); color: #9fd8ff; border: 1px solid rgba(140, 206, 255, 0.36); }
.catalog-album-corner-badge.is-whole-disc-split { background: rgba(22, 34, 38, 0.84); color: #a7e4d4; border: 1px solid rgba(130, 222, 198, 0.38); }
.catalog-album-corner-badge.is-whole-disc-unsplit { background: rgba(54, 28, 16, 0.88); color: #ffb98a; border: 1px solid rgba(255, 168, 112, 0.48); }
.catalog-album-card strong, .catalog-album-card small { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.catalog-album-card strong { font-size: 14px; font-weight: 600; }
.catalog-album-card small { color: var(--mb-text-secondary); font-size: 12px; }
.catalog-album-card .catalog-album-source { font-size: 10px; }
.catalog-album-card:focus-visible { outline: 2px solid var(--mb-accent); outline-offset: 4px; border-radius: 8px; }
@media (max-width: 800px) { .catalog-album-grid { grid-template-columns: repeat(auto-fill, minmax(138px, 1fr)); gap: 22px 16px; } }
</style>
