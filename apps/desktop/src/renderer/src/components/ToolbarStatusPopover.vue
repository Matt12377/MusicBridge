<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type {
  BackgroundEngineSnapshot,
  BackgroundTaskControlAction,
  BackgroundTaskId,
  PublicBridgeState,
  PublicRoonZone,
} from '@music-bridge/contracts'
import SidebarIcon from './sidebar/SidebarIcon.vue'

const props = defineProps<{
  coreState: PublicBridgeState | null
  selectedZone?: PublicRoonZone
  backgroundEngines?: BackgroundEngineSnapshot | null
}>()

const emit = defineEmits<{
  diagnostics: []
  'open-engines': []
  'control-task': [payload: { taskId: BackgroundTaskId; action: BackgroundTaskControlAction }]
}>()

const root = ref<HTMLElement | null>(null)
const open = ref(false)
const activeTaskCount = computed(() => props.backgroundEngines?.activeCount ?? 0)
const runningTasks = computed(() =>
  (props.backgroundEngines?.tasks ?? []).filter(t => t.state === 'running' || t.state === 'paused' || t.state === 'yielding'),
)
const modelReady = computed(() => props.backgroundEngines?.acousticModel.state === 'ready')
const connectionLabel = computed(() => {
  if (props.coreState?.runtime === 'failed' || props.coreState?.roon === 'disconnected') return '未连接'
  if (props.coreState?.runtime === 'ready' && props.coreState.roon === 'ready') {
    return activeTaskCount.value > 0 ? `后台 ${activeTaskCount.value} 项` : '已连接'
  }
  return '连接中'
})

function closeOnOutside(event: MouseEvent): void {
  if (open.value && root.value && !root.value.contains(event.target as Node)) open.value = false
}

function statusLabel(status: string | undefined): string {
  switch (status) {
    case 'ready':
    case 'configured':
    case 'authorized':
      return status === 'configured' || status === 'authorized' ? '已登录' : '已就绪'
    case 'paired':
      return '已连接'
    case 'missing':
      return '未配置'
    case 'disconnected':
      return '未连接'
    default:
      return status ?? '读取中'
  }
}

function close(): void {
  open.value = false
}

onMounted(() => document.addEventListener('mousedown', closeOnOutside))
onUnmounted(() => document.removeEventListener('mousedown', closeOnOutside))
</script>

<template>
  <div ref="root" class="toolbar-status-wrap">
    <button type="button" class="toolbar-status-button" aria-label="查看连接与后台引擎状态" :aria-expanded="open" aria-haspopup="dialog" @click="open = !open">
      <i class="status-led" :class="[coreState?.runtime ?? 'starting', { 'is-pulsing': activeTaskCount > 0 }]"></i>
      <span>{{ connectionLabel }}</span>
      <SidebarIcon name="chevron-down" :size="14" />
    </button>
    <div v-if="open" class="toolbar-status-popover" role="dialog" aria-label="连接与后台引擎状态" @keydown.esc="close">
      <div class="popover-heading"><strong>连接与引擎运行态</strong><button type="button" class="popover-close" aria-label="关闭状态浮层" @click="close">×</button></div>
      <dl class="toolbar-status-list">
        <div><dt>Mousa Core</dt><dd><i class="status-led" :class="coreState?.runtime ?? 'starting'"></i>{{ statusLabel(coreState?.runtime) }}</dd></div>
        <div><dt>Roon</dt><dd><i class="status-led" :class="coreState?.roon ?? 'disconnected'"></i>{{ coreState?.roon === 'ready' ? '已连接' : statusLabel(coreState?.roon) }}</dd></div>
        <div><dt>网易云</dt><dd><i class="status-led" :class="coreState?.provider === 'configured' ? 'authorized' : 'missing'"></i>{{ coreState?.provider === 'configured' ? '已登录' : '未登录' }}</dd></div>
        <div><dt>当前播放设备</dt><dd>{{ selectedZone?.displayName ?? '未选择' }}</dd></div>
        <div v-if="backgroundEngines">
          <dt>声学模型</dt>
          <dd>
            <i class="status-led" :class="modelReady ? 'ready' : 'missing'"></i>
            {{ modelReady ? `CoreML FP16 已就绪 (${backgroundEngines.acousticModel.indexedTrackCount.toLocaleString()} 首)` : '未安装模型包' }}
          </dd>
        </div>
      </dl>
      <div v-if="runningTasks.length > 0" class="toolbar-active-tasks">
        <div v-for="task in runningTasks.slice(0, 3)" :key="task.id" class="toolbar-task-item">
          <div class="toolbar-task-head">
            <span>{{ task.label }}</span>
            <span>{{ task.progressPct }}%</span>
          </div>
          <div class="toolbar-task-bar"><div class="toolbar-task-fill" :style="{ width: `${Math.min(100, task.progressPct)}%` }"></div></div>
          <div class="toolbar-task-ctrl">
            <small>{{ task.detail || task.description }}</small>
            <button v-if="task.canPause" type="button" class="text-button" @click="emit('control-task', { taskId: task.id, action: 'pause' })">暂停</button>
            <button v-else-if="task.canResume" type="button" class="text-button" @click="emit('control-task', { taskId: task.id, action: 'resume' })">继续</button>
          </div>
        </div>
      </div>
      <div class="toolbar-popover-footer">
        <button type="button" class="toolbar-diagnostics-link" @click="emit('open-engines'); close()">引擎与模型中心</button>
        <button type="button" class="toolbar-diagnostics-link" @click="emit('diagnostics'); close()">打开诊断</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.status-led.is-pulsing { box-shadow: 0 0 0 3px rgba(59, 130, 246, 0.35); }
.toolbar-active-tasks { display: grid; gap: 8px; margin: 10px 0; padding-top: 10px; border-top: 1px solid var(--mb-divider); }
.toolbar-task-item { display: grid; gap: 4px; font-size: 12px; }
.toolbar-task-head { display: flex; justify-content: space-between; font-weight: 600; }
.toolbar-task-bar { height: 4px; border-radius: 999px; background: var(--mb-divider); overflow: hidden; }
.toolbar-task-fill { height: 100%; background: var(--mb-accent, #fa2d48); }
.toolbar-task-ctrl { display: flex; justify-content: space-between; align-items: center; gap: 8px; color: var(--mb-text-secondary); }
.toolbar-task-ctrl small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.toolbar-popover-footer { display: flex; gap: 8px; justify-content: space-between; }
</style>
