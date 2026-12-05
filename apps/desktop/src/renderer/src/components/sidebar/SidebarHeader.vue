<script setup lang="ts">
defineProps<{
  expanded: boolean
  version?: string
}>()

const emit = defineEmits<{
  toggle: []
}>()
</script>

<template>
  <header class="sidebar-header">
    <span class="sidebar-brand" :title="expanded ? 'Mousa' : '展开侧栏'">
      <strong v-if="expanded">Mousa</strong>
      <strong v-else aria-hidden="true">M</strong>
      <small v-if="expanded && version" class="sidebar-brand-version" :title="`版本 ${version}`">{{ version }}</small>
    </span>
    <button type="button" class="sidebar-collapse-button" :aria-label="expanded ? '收起侧栏' : '展开侧栏'" :title="expanded ? '收起侧栏 (⌘\\)' : '展开侧栏 (⌘\\)'" @click="emit('toggle')">
      <span v-if="expanded" class="sidebar-brand-mark" aria-hidden="true">M</span>
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path v-if="expanded" d="m15 6-6 6 6 6" />
        <path v-else d="m9 6 6 6-6 6" />
      </svg>
    </button>
  </header>
</template>
