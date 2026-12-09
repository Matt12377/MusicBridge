<script setup lang="ts">
import { computed, ref } from 'vue'
import type {
  AcousticWorkerMode,
  BackgroundEngineSnapshot,
  BackgroundTaskControlAction,
  BackgroundTaskId,
  BackgroundTaskSnapshot,
} from '@music-bridge/contracts'

const props = defineProps<{
  snapshot: BackgroundEngineSnapshot | null
  loading: boolean
  busy: boolean
  notice: string
  error: string
}>()

const emit = defineEmits<{
  refresh: []
  'control-task': [payload: { taskId: BackgroundTaskId; action: BackgroundTaskControlAction }]
  'update-policy': [patch: {
    mode?: AcousticWorkerMode
    maxWorkers?: number
    yieldOnHiResPlayback?: boolean
    pauseOnAcousticsMeasurement?: boolean
    autoIndexNewTracks?: boolean
  }]
  'start-download': [mirrorUrl: string]
  'pick-local-pack': []
  'sync-lan-peer': [payload: { peerBaseUrl: string; includeAcousticIndex: boolean }]
  'remove-model': []
  'trigger-incremental': [opts?: { remapLegacyGenresOnly?: boolean }]
  'pick-sacd-extract': []
}>()

const installTab = ref<'lan' | 'local' | 'mirror'>('lan')
const lanPeerUrl = ref('http://192.168.5.88:45391')
const lanIncludeIndex = ref(true)
const mirrorUrl = ref('')

const model = computed(() => props.snapshot?.acousticModel ?? null)
const tasks = computed(() => props.snapshot?.tasks ?? [])
const hostCpuCores = computed(() => props.snapshot?.hostCpuCores ?? 0)
const hostMemoryGb = computed(() => props.snapshot?.hostMemoryGb ?? 0)
const workerPresets = computed<readonly number[]>(() => props.snapshot?.availableWorkerPresets?.length ? props.snapshot.availableWorkerPresets : [1, 2, 4])
const recommendedWorkers = computed(() => props.snapshot?.recommendedWorkers ?? 4)
const effectiveWorkers = computed(() => props.snapshot?.effectiveWorkers ?? policy.value.maxWorkers)
const policy = computed(() => model.value?.policy ?? {
  mode: 'balanced' as AcousticWorkerMode,
  maxWorkers: 4,
  yieldOnHiResPlayback: true,
  pauseOnAcousticsMeasurement: true,
  autoIndexNewTracks: true,
})

function formatBytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '0 MB'
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`
  return `${(bytes / 1e6).toFixed(1)} MB`
}

function modelStateLabel(state: string | undefined): string {
  switch (state) {
    case 'ready': return '已就绪 · CoreML 原生加速'
    case 'downloading': return '下载模型包中…'
    case 'lan_syncing': return '局域网高速同步中…'
    case 'importing': return '校验并解包模型中…'
    case 'verifying': return 'SHA-256 校验中…'
    case 'error': return '异常'
    default: return '未安装模型包'
  }
}

function taskStateLabel(task: BackgroundTaskSnapshot): string {
  switch (task.state) {
    case 'running': return '运行中'
    case 'yielding': return '已自动避让'
    case 'paused': return '已暂停'
    case 'completed': return '已完成'
    case 'error': return '出错'
    case 'unavailable': return '未配置'
    default: return '空闲'
  }
}

function yieldReasonLabel(reason: BackgroundEngineSnapshot['yieldingReason']): string {
  if (reason === 'acoustics_measurement') return '正在执行 7.0 房间声学测量，后台高负载任务已自动暂停避让'
  if (reason === 'hires_playback') return '正在播放 Hi-Res / DSD 高码率音频，后台索引已自动降速避让'
  return ''
}
</script>

<template>
  <section class="engines-center" aria-label="后台引擎与声学模型中心">
    <!-- 顶部状态总览 + 原生 CLAP FP16 双塔模型卡 -->
    <article class="settings-card settings-glass-panel engines-model-card">
      <div class="engines-head">
        <div>
          <p class="section-kicker">Mousa 7.1 · 原生 CoreML ANE 零 Python 引擎</p>
          <h4>后台引擎与声学模型中心</h4>
          <p class="muted-copy">
            完整保留 CLAP Audio + Text 双塔（FP16 CoreML，~395 MB），支持增量声学特征提取、9×55 双轴流派识别与自然语言智能歌单搜索。
          </p>
        </div>
        <div class="engines-head-right">
          <span
            class="engines-pill"
            :class="`is-${model?.state ?? 'not_installed'}`"
          >
            {{ modelStateLabel(model?.state) }}
          </span>
          <button type="button" class="secondary-button" :disabled="loading" @click="emit('refresh')">
            {{ loading ? '刷新中…' : '刷新状态' }}
          </button>
        </div>
      </div>

      <p v-if="props.snapshot?.yieldingReason" class="engines-yield-banner" role="status">
        {{ yieldReasonLabel(props.snapshot.yieldingReason) }}
      </p>
      <p v-if="props.notice" class="engines-notice" role="status">{{ props.notice }}</p>
      <p v-if="props.error || model?.error" class="persistent-error" role="alert">{{ props.error || model?.error }}</p>

      <!-- 模型与索引关键指标 -->
      <div class="engines-metrics-grid">
        <div class="engines-metric">
          <span class="metric-label">内置推理引擎</span>
          <strong class="metric-value">{{ model?.workerBinaryPresent ? 'mousa-acoustic-worker ✓' : '待编译打包' }}</strong>
          <small>{{ model?.workerBackend === 'coreml-ane' ? 'Apple Neural Engine + Accelerate' : '本地 DSP 模式' }}</small>
        </div>
        <div class="engines-metric">
          <span class="metric-label">CLAP FP16 双塔模型</span>
          <strong class="metric-value">
            {{ model?.state === 'ready' ? formatBytes(model.totalSizeBytes) : '未安装 (~395 MB)' }}
          </strong>
          <small>
            {{ model?.state === 'ready'
              ? `Audio ${formatBytes(model.audioTowerBytes)} + Text ${formatBytes(model.textTowerBytes)}`
              : '与应用解耦，独立存放于 Application Support/Mousa/models' }}
          </small>
        </div>
        <div class="engines-metric">
          <span class="metric-label">曲库声学索引覆盖</span>
          <strong class="metric-value tabular-nums">
            {{ (model?.indexedTrackCount ?? 0).toLocaleString() }} / {{ (model?.totalCatalogTracks ?? 0).toLocaleString() }}
          </strong>
          <small>
            {{ (model?.pendingTrackCount ?? 0) > 0
              ? `待增量分析 ${model!.pendingTrackCount.toLocaleString()} 首新曲目（保留已有向量不重算）`
              : (model?.indexVersion ? `索引版本 ${model.indexVersion} · 已全部覆盖` : '尚未建立声学索引') }}
          </small>
        </div>
      </div>

      <!-- 传输/安装进度条 -->
      <div v-if="model && ['downloading', 'lan_syncing', 'importing', 'verifying'].includes(model.state)" class="engines-transfer-box">
        <div class="engines-transfer-head">
          <span>{{ model.transferDetail || modelStateLabel(model.state) }}</span>
          <strong class="tabular-nums">{{ model.transferProgressPct ?? 0 }}%</strong>
        </div>
        <div class="engines-progress-track">
          <div class="engines-progress-fill" :style="{ width: `${Math.min(100, model.transferProgressPct ?? 0)}%` }"></div>
        </div>
      </div>

      <!-- 已安装操作条 vs 三通道新机部署面板 -->
      <div v-if="model?.state === 'ready'" class="engines-ready-actions">
        <button
          type="button"
          class="primary-button"
          :disabled="busy || !model.workerBinaryPresent"
          @click="emit('trigger-incremental', {})"
        >
          {{ (model.pendingTrackCount ?? 0) > 0 ? `增量索引 ${model.pendingTrackCount} 首新曲目` : '检查并增量索引新曲目' }}
        </button>
        <button
          type="button"
          class="secondary-button"
          :disabled="busy || !model.workerBinaryPresent"
          @click="emit('trigger-incremental', { remapLegacyGenresOnly: true })"
        >
          同步旧索引至 9×55 双轴流派
        </button>
        <button type="button" class="text-button engines-danger-link" :disabled="busy" @click="emit('remove-model')">
          移除本地模型包
        </button>
      </div>

      <div v-else class="engines-install-box">
        <div class="engines-install-tabs" role="tablist" aria-label="模型获取方式">
          <button type="button" role="tab" :aria-selected="installTab === 'lan'" :class="{ active: installTab === 'lan' }" @click="installTab = 'lan'">
            局域网主机一键同步（推荐新机）
          </button>
          <button type="button" role="tab" :aria-selected="installTab === 'local'" :class="{ active: installTab === 'local' }" @click="installTab = 'local'">
            导入本地离线包 (.mousa-model)
          </button>
          <button type="button" role="tab" :aria-selected="installTab === 'mirror'" :class="{ active: installTab === 'mirror' }" @click="installTab = 'mirror'">
            镜像地址在线下载
          </button>
        </div>

        <div v-if="installTab === 'lan'" class="engines-install-pane">
          <p class="muted-copy">新 Mac 安装 Mousa 后，可直接从局域网内已就绪主机（如 M5 Ultra）免外网高速拉取完整双塔模型与已算好的 12 万首声学向量库。</p>
          <div class="engines-input-row">
            <input v-model="lanPeerUrl" type="url" placeholder="http://192.168.5.88:45391" aria-label="局域网主机地址" />
            <button
              type="button"
              class="primary-button"
              :disabled="busy || !lanPeerUrl.trim()"
              @click="emit('sync-lan-peer', { peerBaseUrl: lanPeerUrl, includeAcousticIndex: lanIncludeIndex })"
            >
              一键同步
            </button>
          </div>
          <label class="engines-checkbox">
            <input v-model="lanIncludeIndex" type="checkbox" />
            <span>同时同步已建好的声学索引（新 Mac 零重复计算，即刻可用）</span>
          </label>
        </div>

        <div v-else-if="installTab === 'local'" class="engines-install-pane">
          <p class="muted-copy">选择离线导出的 <code>clap-music-speech-fp16-v1.mousa-model</code> 压缩包或已解压的模型目录，校验 SHA-256 后自动安装。</p>
          <button type="button" class="primary-button" :disabled="busy" @click="emit('pick-local-pack')">
            选择本地 .mousa-model 模型包…
          </button>
        </div>

        <div v-else class="engines-install-pane">
          <p class="muted-copy">填写模型包 HTTP/HTTPS 镜像下载地址，支持断点续传与 SHA-256 完整性校验。</p>
          <div class="engines-input-row">
            <input v-model="mirrorUrl" type="url" placeholder="https://mirror.example.com/mousa/models" aria-label="镜像下载地址" />
            <button type="button" class="primary-button" :disabled="busy || !mirrorUrl.trim()" @click="emit('start-download', mirrorUrl)">
              开始下载
            </button>
          </div>
        </div>
      </div>
    </article>

    <!-- 算力调度与高保真避让策略 -->
    <article class="settings-card settings-glass-panel">
      <div class="engines-subhead">
        <h5>后台算力与 CPU 核心调度</h5>
        <span class="muted-copy">
          <template v-if="hostCpuCores > 0">
            本机识别：{{ hostCpuCores }} 核 CPU<template v-if="hostMemoryGb > 0"> · {{ hostMemoryGb }} GB 内存</template> · 当前生效 {{ effectiveWorkers }} 核
          </template>
          <template v-else>保障 Hi-Res / DSD 播放与 7.0 声学测量零抖动</template>
        </span>
      </div>
      <div class="engines-policy-grid">
        <div class="settings-row">
          <div class="settings-row-copy">
            <span class="settings-row-title">后台分析速度档位</span>
            <p>「仅空闲」限流 ≤2 核；「平衡」按推荐核心数运行；「全速」自动解锁本机最高核心档位</p>
          </div>
          <div class="engines-seg">
            <button
              v-for="opt in ([['idle_only', '仅空闲'], ['balanced', '平衡'], ['turbo', '全速']] as const)"
              :key="opt[0]"
              type="button"
              :class="{ active: policy.mode === opt[0] }"
              :disabled="busy"
              @click="emit('update-policy', { mode: opt[0] })"
            >
              {{ opt[1] }}
            </button>
          </div>
        </div>

        <div class="settings-row engines-row-wrap">
          <div class="settings-row-copy">
            <span class="settings-row-title">音频分析并发 CPU 核心数（实时生效）</span>
            <p>
              同步控制「响度分析 (EBU R128)」与「声学向量引擎」，无需重启任务。
              <template v-if="hostCpuCores > 0">
                本机 {{ hostCpuCores }} 核推荐 {{ recommendedWorkers }} 核日常运行，冲刺可选 {{ workerPresets[workerPresets.length - 1] }} 核（已为系统与实时播放预留余量）。
              </template>
            </p>
          </div>
          <div class="engines-seg engines-seg-wrap">
            <button
              v-for="n in workerPresets"
              :key="n"
              type="button"
              :class="{ active: policy.maxWorkers === n }"
              :disabled="busy"
              @click="emit('update-policy', { maxWorkers: n, ...(policy.mode === 'idle_only' && n > 2 ? { mode: 'balanced' } : {}) })"
            >
              {{ n }} 核
            </button>
          </div>
        </div>

        <label class="engines-checkbox">
          <input
            type="checkbox"
            :checked="policy.yieldOnHiResPlayback"
            :disabled="busy"
            @change="emit('update-policy', { yieldOnHiResPlayback: ($event.target as HTMLInputElement).checked })"
          />
          <span>播放 Hi-Res (&gt;48kHz) 或 DSD 时自动降速避让</span>
        </label>
        <label class="engines-checkbox">
          <input
            type="checkbox"
            :checked="policy.pauseOnAcousticsMeasurement"
            :disabled="busy"
            @change="emit('update-policy', { pauseOnAcousticsMeasurement: ($event.target as HTMLInputElement).checked })"
          />
          <span>7.0 原生房间声学测量期间强制暂停所有高负载后台任务</span>
        </label>
        <label class="engines-checkbox">
          <input
            type="checkbox"
            :checked="policy.autoIndexNewTracks"
            :disabled="busy"
            @change="emit('update-policy', { autoIndexNewTracks: ($event.target as HTMLInputElement).checked })"
          />
          <span>新导入或修改曲库后自动后台增量补全声学索引（不重算已有曲目）</span>
        </label>
      </div>
    </article>

    <!-- 统一后台任务监控台（全部 9 项任务） -->
    <article class="settings-card settings-glass-panel">
      <div class="engines-subhead">
        <h5>全部后台任务实时运行态</h5>
        <span class="muted-copy">
          {{ (props.snapshot?.activeCount ?? 0) > 0 ? `${props.snapshot!.activeCount} 项任务运行中` : '当前全部空闲' }}
        </span>
      </div>
      <div class="engines-task-list">
        <div v-for="task in tasks" :key="task.id" class="engines-task-row" :class="`is-${task.state}`">
          <div class="engines-task-main">
            <div class="engines-task-title">
              <strong>{{ task.label }}</strong>
              <span class="engines-task-badge" :class="`is-${task.state}`">{{ taskStateLabel(task) }}</span>
              <span v-if="task.total > 0" class="engines-task-counter tabular-nums">
                {{ task.current.toLocaleString() }} / {{ task.total.toLocaleString() }} ({{ task.progressPct }}%)
              </span>
              <span v-if="task.ratePerSec" class="engines-task-rate tabular-nums">{{ task.ratePerSec.toFixed(1) }} 首/秒</span>
            </div>
            <p class="engines-task-desc" :class="{ 'is-error-text': Boolean(task.error) }">{{ task.error || task.detail || task.description }}</p>
            <div v-if="task.state === 'running' || task.state === 'paused' || task.state === 'yielding'" class="engines-progress-track is-thin">
              <div class="engines-progress-fill" :style="{ width: `${Math.min(100, task.progressPct)}%` }"></div>
            </div>
          </div>
          <div class="engines-task-actions">
            <button
              v-if="task.id === 'sacd-extract' && task.state === 'unavailable'"
              type="button"
              class="secondary-button is-compact"
              :disabled="busy"
              @click="emit('pick-sacd-extract')"
            >
              配置程序
            </button>
            <button
              v-if="task.canStart"
              type="button"
              class="secondary-button is-compact"
              :disabled="busy"
              @click="emit('control-task', { taskId: task.id, action: 'start' })"
            >
              启动
            </button>
            <button
              v-if="task.canPause"
              type="button"
              class="secondary-button is-compact"
              :disabled="busy"
              @click="emit('control-task', { taskId: task.id, action: 'pause' })"
            >
              暂停
            </button>
            <button
              v-if="task.canResume"
              type="button"
              class="primary-button is-compact"
              :disabled="busy"
              @click="emit('control-task', { taskId: task.id, action: 'resume' })"
            >
              继续
            </button>
            <button
              v-if="task.canStop"
              type="button"
              class="text-button is-compact"
              :disabled="busy"
              @click="emit('control-task', { taskId: task.id, action: 'stop' })"
            >
              停止
            </button>
          </div>
        </div>
      </div>
    </article>
  </section>
</template>

<style scoped>
.engines-center { display: grid; gap: 16px; }
.engines-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
.engines-head h4 { margin: 2px 0 4px; font-size: 16px; }
.engines-head-right { display: flex; align-items: center; gap: 8px; }
.engines-subhead { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; margin-bottom: 12px; }
.engines-subhead h5 { margin: 0; font-size: 14px; font-weight: 600; }
.engines-pill { display: inline-flex; align-items: center; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; background: var(--mb-surface-muted, rgba(128,128,128,.12)); }
.engines-pill.is-ready { background: rgba(34, 197, 94, 0.16); color: #16a34a; }
.engines-pill.is-downloading, .engines-pill.is-lan_syncing, .engines-pill.is-importing, .engines-pill.is-verifying { background: rgba(59, 130, 246, 0.16); color: #2563eb; }
.engines-pill.is-error { background: rgba(239, 68, 68, 0.16); color: #dc2626; }
.engines-yield-banner { margin: 12px 0 0; padding: 10px 12px; border-radius: 10px; background: rgba(245, 158, 11, 0.14); color: #b45309; font-size: 13px; }
.engines-notice { margin: 10px 0 0; padding: 9px 12px; border-radius: 10px; background: rgba(34, 197, 94, 0.12); color: #15803d; font-size: 13px; }
.engines-metrics-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-top: 14px; }
.engines-metric { padding: 12px; border-radius: 12px; background: var(--mb-surface-subtle, rgba(128,128,128,.07)); border: 1px solid var(--mb-divider, rgba(128,128,128,.14)); display: grid; gap: 4px; }
.metric-label { font-size: 11px; color: var(--mb-text-secondary); }
.metric-value { font-size: 14px; font-weight: 600; }
.engines-metric small { font-size: 11px; color: var(--mb-text-secondary); line-height: 1.4; }
.engines-transfer-box { margin-top: 14px; display: grid; gap: 6px; }
.engines-transfer-head { display: flex; justify-content: space-between; font-size: 12px; }
.engines-progress-track { height: 7px; border-radius: 999px; background: var(--mb-divider, rgba(128,128,128,.18)); overflow: hidden; }
.engines-progress-track.is-thin { height: 4px; margin-top: 6px; }
.engines-progress-fill { height: 100%; border-radius: 999px; background: var(--mb-accent, #fa2d48); transition: width .25s ease; }
.engines-ready-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 14px; }
.engines-danger-link { margin-left: auto; color: #dc2626; }
.engines-install-box { margin-top: 14px; padding-top: 14px; border-top: 1px solid var(--mb-divider); display: grid; gap: 12px; }
.engines-install-tabs { display: flex; flex-wrap: wrap; gap: 6px; }
.engines-install-tabs button { padding: 6px 12px; border-radius: 8px; border: 1px solid var(--mb-divider); background: transparent; color: inherit; font-size: 12px; cursor: pointer; }
.engines-install-tabs button.active { background: var(--mb-accent, #fa2d48); color: #fff; border-color: transparent; font-weight: 600; }
.engines-install-pane { display: grid; gap: 10px; }
.engines-input-row { display: flex; gap: 8px; }
.engines-input-row input { flex: 1; min-width: 0; }
.engines-checkbox { display: flex; align-items: center; gap: 8px; font-size: 13px; cursor: pointer; }
.engines-policy-grid { display: grid; gap: 12px; }
.engines-seg { display: inline-flex; border-radius: 8px; border: 1px solid var(--mb-divider); overflow: hidden; flex-shrink: 0; }
.engines-seg.engines-seg-wrap { flex-wrap: wrap; }
.engines-row-wrap { flex-wrap: wrap; row-gap: 10px; }
.engines-seg button { padding: 5px 11px; border: 0; background: transparent; color: inherit; font-size: 12px; cursor: pointer; font-variant-numeric: tabular-nums; }
.engines-seg button.active { background: var(--mb-accent, #fa2d48); color: #fff; font-weight: 600; }
.engines-task-list { display: grid; gap: 8px; }
.engines-task-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 10px 12px; border-radius: 10px; background: var(--mb-surface-subtle, rgba(128,128,128,.06)); border: 1px solid transparent; }
.engines-task-row.is-running { border-color: rgba(59, 130, 246, 0.35); }
.engines-task-row.is-error { border-color: rgba(239, 68, 68, 0.35); }
.engines-task-main { flex: 1; min-width: 0; }
.engines-task-title { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; font-size: 13px; }
.engines-task-badge { font-size: 11px; padding: 2px 7px; border-radius: 999px; background: rgba(128,128,128,.14); }
.engines-task-badge.is-running { background: rgba(59, 130, 246, 0.16); color: #2563eb; }
.engines-task-badge.is-completed { background: rgba(34, 197, 94, 0.14); color: #16a34a; }
.engines-task-badge.is-yielding, .engines-task-badge.is-paused { background: rgba(245, 158, 11, 0.16); color: #b45309; }
.engines-task-badge.is-error { background: rgba(239, 68, 68, 0.16); color: #dc2626; }
.engines-task-counter, .engines-task-rate { font-size: 12px; color: var(--mb-text-secondary); }
.engines-task-desc { margin: 3px 0 0; font-size: 12px; color: var(--mb-text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.engines-task-desc.is-error-text { color: #dc2626; white-space: normal; overflow: visible; text-overflow: unset; line-height: 1.45; }
.engines-task-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
.is-compact { padding: 4px 10px; font-size: 12px; }
.tabular-nums { font-variant-numeric: tabular-nums; }
@media (max-width: 820px) { .engines-metrics-grid { grid-template-columns: 1fr; } }
</style>
