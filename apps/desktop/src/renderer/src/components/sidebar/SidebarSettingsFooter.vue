<script setup lang="ts">
import { computed } from 'vue'
import type { BackgroundEngineSnapshot } from '@music-bridge/contracts'
import SidebarIcon from './SidebarIcon.vue'
import UiStyleSwitcher from './UiStyleSwitcher.vue'

const props = defineProps<{
  expanded: boolean
  active: boolean
  backgroundEngines?: BackgroundEngineSnapshot | null
}>()

const emit = defineEmits<{
  open: []
  'open-engines': []
}>()

const activeCount = computed(() => {
  const snap = props.backgroundEngines
  if (!snap) return 0
  return Math.max(snap.activeCount, snap.autoPipeline?.state === 'running' ? 1 : 0)
})
const modelReady = computed(() => props.backgroundEngines?.acousticModel.state === 'ready')
const engineSummary = computed(() => {
  const snap = props.backgroundEngines
  if (!snap) return '媒体处理中心'
  if (snap.yieldingReason === 'acoustics_measurement') return '媒体处理 · 测量避让中'
  if (snap.autoPipeline?.state === 'running') {
    if (snap.autoPipeline.summary.includes('等待')) return '媒体处理 · 等待空闲'
    const current = snap.autoPipeline.stages.findIndex(s => s.id === snap.autoPipeline?.currentStageId)
    return current < 0 ? '媒体处理 · 准备中' : `媒体处理 · 第 ${current+1}/${snap.autoPipeline.totalStages} 步`
  }
  if (snap.autoPipeline?.state === 'armed_after_scan') {
    return '媒体处理 · 等待处理'
  }
  if (snap.activeCount > 0) {
    const running = snap.tasks.find(t => t.state === 'running')
    return running ? `${running.label} ${running.progressPct}%` : `媒体处理 · ${snap.activeCount} 项运行中`
  }
  if (snap.autoPipeline?.state === 'error' || snap.hasError) return '媒体处理 · 有异常'
  if (snap.autoPipeline?.state === 'stopped') return '媒体处理 · 本批已停止'
  if (modelReady.value) return '媒体处理中心 · 空闲'
  return '媒体处理中心'
})
</script>

<template>
  <footer class="sidebar-settings-footer" :class="{ 'is-collapsed': !props.expanded }">
    <button
      v-if="props.backgroundEngines"
      type="button"
      class="sidebar-engine-pill"
      :class="{ 'is-running': activeCount > 0, 'is-ready': modelReady && activeCount === 0 }"
      :title="engineSummary"
      aria-label="打开媒体处理中心查看曲库状态与后台引擎"
      @click="emit('open-engines')"
    >
      <span class="sidebar-engine-dot" :class="{ 'is-running': activeCount > 0, 'is-ready': modelReady }"></span>
      <span v-if="props.expanded" class="sidebar-engine-text">{{ engineSummary }}</span>
    </button>
    <UiStyleSwitcher :expanded="props.expanded" />
    <button
      type="button"
      class="sidebar-settings-button"
      aria-label="打开设置"
      title="设置"
      :aria-current="props.active ? 'page' : undefined"
      @click="emit('open')"
    >
      <SidebarIcon name="settings" :size="18" />
      <span v-if="props.expanded" class="sidebar-settings-label">设置</span>
      <SidebarIcon v-if="props.expanded" name="chevron-right" :size="14" />
    </button>
  </footer>
</template>

<style scoped>
.sidebar-engine-pill {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 10px;
  border-radius: 9px;
  border: 1px solid var(--mb-divider, rgba(128, 128, 128, 0.16));
  background: var(--mb-surface-subtle, rgba(128, 128, 128, 0.07));
  color: inherit;
  font-size: 11.5px;
  cursor: pointer;
  margin-bottom: 4px;
  transition: border-color 0.15s ease, background 0.15s ease;
}
.sidebar-engine-pill:hover {
  border-color: var(--mb-accent, #fa2d48);
}
.sidebar-engine-pill.is-running {
  border-color: rgba(59, 130, 246, 0.4);
  background: rgba(59, 130, 246, 0.1);
}
.sidebar-engine-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
  background: rgba(148, 163, 184, 0.7);
}
.sidebar-engine-dot.is-ready {
  background: #22c55e;
}
.sidebar-engine-dot.is-running {
  background: #3b82f6;
  box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.25);
}
.sidebar-engine-text {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
</style>
