<script setup lang="ts">
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import {
  DEFAULT_KARAOKE_VOCAL_MIX_PARAMS,
  type KaraokeCompressorPreset,
  type KaraokeExportFormat,
  type KaraokeReverbPreset,
  type KaraokeSeparationMode,
  type KaraokeStemRecord,
  type KaraokeTakeRecord,
  type KaraokeVocalMixParams,
} from '@music-bridge/contracts'
import { useKaraokeStudio } from '../../composables/useKaraokeStudio.js'
import type { KaraokeTrackLaunchInput } from '../../karaoke-context.js'

const props = defineProps<{
  pendingTrack?: KaraokeTrackLaunchInput | null
}>()
const emit = defineEmits<{
  'pending-track-consumed': []
  'studio-activity': [active: boolean]
}>()

const studio = useKaraokeStudio()
const subView = ref<'sing' | 'mix'>('sing')
const defaultMode = ref<KaraokeSeparationMode>('standard')
const countInBeats = ref(4)
const exportFormat = ref<KaraokeExportFormat>('flac')
const includeStemsFolder = ref(true)
const customExportTitle = ref('')
const lyricsViewport = ref<HTMLElement | null>(null)

const snap = computed(() => studio.snapshot.value)
const runtime = computed(() => snap.value?.runtime ?? null)
const devices = computed(() => snap.value?.devices ?? [])
const outputDevices = computed(() => devices.value.filter((d) => d.outputChannels > 0))
const inputDevices = computed(() => devices.value.filter((d) => d.inputChannels > 0))
const stems = computed(() => snap.value?.stems ?? [])
const renders = computed(() => snap.value?.renders ?? [])
const telemetry = computed(() => snap.value?.telemetry ?? null)
const activeJob = computed(() => snap.value?.activeJob ?? null)

const activeStem = computed<KaraokeStemRecord | null>(() => {
  const id = telemetry.value?.activeStemId
  if (!id) return stems.value[0] ?? null
  return stems.value.find((s) => s.id === id) ?? stems.value[0] ?? null
})

const stemTakes = computed<KaraokeTakeRecord[]>(() => {
  const sid = activeStem.value?.id
  if (!sid) return []
  return (snap.value?.takes ?? []).filter((t) => t.stemId === sid)
})

const activeTake = computed<KaraokeTakeRecord | null>(() => {
  const tid = telemetry.value?.activeTakeId
  if (tid) {
    const exact = stemTakes.value.find((t) => t.takeId === tid)
    if (exact) return exact
  }
  return stemTakes.value[0] ?? null
})

const selectedInputDevice = computed(() => {
  const uid = runtime.value?.activeInputDeviceUid
  return inputDevices.value.find((d) => d.uid === uid) ?? inputDevices.value[0] ?? null
})

const inputChannelsList = computed(() => {
  const dev = selectedInputDevice.value
  if (!dev || dev.inputChannels <= 0) return [{ index: 0, label: 'Input 1 (单声道话放)' }]
  return Array.from({ length: dev.inputChannels }, (_, idx) => ({
    index: idx,
    label: dev.inputChannelLabels[idx] || `Input ${idx + 1}`,
  }))
})

const isBusySession = computed(() => {
  const st = telemetry.value?.state
  return st === 'recording' || st === 'count_in'
})

watch(isBusySession, (active) => {
  emit('studio-activity', active)
}, { immediate: true })

// Local editable mix rack state synced from activeTake
const mixForm = reactive<KaraokeVocalMixParams>({ ...DEFAULT_KARAOKE_VOCAL_MIX_PARAMS })
watch(activeTake, (tk) => {
  if (!tk) return
  Object.assign(mixForm, DEFAULT_KARAOKE_VOCAL_MIX_PARAMS, tk.mixParams)
  customExportTitle.value = activeStem.value ? `${activeStem.value.title} (${tk.label})` : tk.label
}, { immediate: true })

// Active LRC line tracking
const lyricsLines = computed(() => activeStem.value?.lyrics?.status === 'ready' ? activeStem.value.lyrics.lines : [])
const activeLyricIndex = computed(() => {
  const lines = lyricsLines.value
  if (!lines.length) return -1
  const pos = telemetry.value?.positionMs ?? 0
  let best = -1
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.startMs <= pos + 140) best = i
    else break
  }
  return best
})

watch(activeLyricIndex, (idx) => {
  if (idx < 0 || !lyricsViewport.value) return
  void nextTick(() => {
    const el = lyricsViewport.value?.querySelector<HTMLElement>(`[data-lyric-idx="${idx}"]`)
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  })
})

function formatTime(ms: number | undefined): string {
  if (!ms || ms < 0) return '0:00'
  const sec = Math.floor(ms / 1000)
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function meterPercent(dbfs: number | undefined): number {
  if (dbfs === undefined || dbfs <= -60) return 0
  return Math.max(0, Math.min(100, ((dbfs + 60) / 60) * 100))
}

async function onOutputDeviceChange(event: Event): Promise<void> {
  const uid = (event.target as HTMLSelectElement).value
  const match = devices.value.find((d) => d.uid === uid)
  await studio.setDeviceConfig({
    outputDeviceUid: uid,
    ...(match?.isDuplexCapable && !runtime.value?.activeInputDeviceUid ? { inputDeviceUid: uid } : {}),
  })
}

async function onInputDeviceChange(event: Event): Promise<void> {
  const uid = (event.target as HTMLSelectElement).value
  await studio.setDeviceConfig({ inputDeviceUid: uid, inputChannelIndex: 0 })
}

async function onInputChannelChange(event: Event): Promise<void> {
  const idx = Number((event.target as HTMLSelectElement).value)
  await studio.setDeviceConfig({ inputChannelIndex: Number.isFinite(idx) ? idx : 0 })
}

async function toggleSoftwareMonitor(event: Event): Promise<void> {
  const checked = (event.target as HTMLInputElement).checked
  await studio.setGains({ softwareMonitorEnabled: checked })
}

async function handlePlayToggle(): Promise<void> {
  const st = telemetry.value?.state
  if (st === 'playing') {
    await studio.transportPause()
  } else if (st === 'paused') {
    await studio.transportResume()
  } else {
    if (!activeStem.value) return
    if (telemetry.value?.activeStemId !== activeStem.value.id) {
      await studio.loadStem({ stemId: activeStem.value.id, pitchSemitones: telemetry.value?.pitchSemitones ?? 0 })
    }
    await studio.transportPlay({
      startPositionMs: telemetry.value?.positionMs ?? 0,
      auditionTakeId: subView.value === 'mix' ? (activeTake.value?.takeId ?? null) : null,
    })
  }
}

async function handleRecordToggle(): Promise<void> {
  if (isBusySession.value) {
    const res = await studio.stopRecord()
    if (res?.take) subView.value = 'mix'
    return
  }
  if (!activeStem.value) return
  if (telemetry.value?.activeStemId !== activeStem.value.id) {
    await studio.loadStem({ stemId: activeStem.value.id, pitchSemitones: telemetry.value?.pitchSemitones ?? 0 })
  }
  await studio.startRecord({
    startPositionMs: 0,
    countInBeats: countInBeats.value,
    ...(activeStem.value.bpm ? { bpm: activeStem.value.bpm } : {}),
  })
}

function onGuideGainInput(val: number): void {
  void studio.setGains({ guideGain: val })
}

function onBackingGainInput(val: number): void {
  void studio.setGains({ backingGain: val })
}

async function stepPitch(delta: number): Promise<void> {
  if (!activeStem.value) return
  const next = Math.max(-6, Math.min(6, (telemetry.value?.pitchSemitones ?? 0) + delta))
  await studio.setPitch({ stemId: activeStem.value.id, semitones: next })
}

async function seekByRatio(event: MouseEvent): Promise<void> {
  if (!activeStem.value || isBusySession.value) return
  const el = event.currentTarget as HTMLElement
  const rect = el.getBoundingClientRect()
  const ratio = Math.max(0, Math.min(1, (event.clientX - rect.left) / Math.max(1, rect.width)))
  const dur = telemetry.value?.durationMs || activeStem.value.durationMs || 0
  if (dur > 0) await studio.transportSeek(Math.round(ratio * dur))
}

async function applyMixAndAudition(): Promise<void> {
  if (!activeTake.value) return
  await studio.updateTakeMix({
    takeId: activeTake.value.takeId,
    mixParams: { ...mixForm },
    renderAudition: true,
  })
  await studio.transportPlay({ startPositionMs: 0, auditionTakeId: activeTake.value.takeId })
}

async function exportCurrentTake(): Promise<void> {
  if (!activeTake.value) return
  await studio.updateTakeMix({
    takeId: activeTake.value.takeId,
    mixParams: { ...mixForm },
    renderAudition: false,
  })
  await studio.exportMix({
    takeId: activeTake.value.takeId,
    format: exportFormat.value,
    includeStemsFolder: includeStemsFolder.value,
    ...(customExportTitle.value.trim() ? { customTitle: customExportTitle.value.trim() } : {}),
  })
}

async function reExtractInOtherMode(): Promise<void> {
  if (!activeStem.value) return
  const targetMode: KaraokeSeparationMode = activeStem.value.mode === 'standard' ? 'karaoke' : 'standard'
  await studio.startSeparation({
    sourceTrackId: activeStem.value.sourceTrackId,
    title: activeStem.value.title,
    artist: activeStem.value.artist,
    album: activeStem.value.album,
    mode: targetMode,
  })
}

function canLeave(): boolean {
  return !isBusySession.value
}

function navigationContextKey(): string {
  return JSON.stringify(['karaoke', activeStem.value?.id ?? null, telemetry.value?.state ?? 'idle'])
}

defineExpose({ canLeave, navigationContextKey })

watch(() => props.pendingTrack, async (incoming) => {
  if (!incoming) return
  emit('pending-track-consumed')
  subView.value = 'sing'
  await studio.startSeparation({
    sourceTrackId: incoming.sourceTrackId,
    title: incoming.title,
    artist: incoming.artist,
    ...(incoming.album ? { album: incoming.album } : {}),
    mode: incoming.mode ?? defaultMode.value,
  })
}, { immediate: true })

onMounted(async () => {
  await studio.refresh(true)
})
</script>

<template>
  <div class="karaoke-studio" data-component="KaraokeStudioView">
    <!-- Top Studio Audio Interface Bar (Apogee + TLM 102 + DT 700 PRO X / NDH 30) -->
    <header class="ks-hardware-bar">
      <div class="ks-hw-group">
        <label class="ks-hw-field">
          <span>监听输出（DT 700 PRO X / NDH 30）</span>
          <select :value="runtime?.activeOutputDeviceUid ?? ''" :disabled="isBusySession" @change="onOutputDeviceChange">
            <option value="">跟随系统默认输出</option>
            <option v-for="d in outputDevices" :key="d.uid" :value="d.uid">
              {{ d.name }} ({{ d.activeSampleRateHz / 1000 }}kHz{{ d.isDuplexCapable ? ' · 全双工' : '' }})
            </option>
          </select>
        </label>
        <label class="ks-hw-field">
          <span>话放输入（Apogee / TLM 102）</span>
          <select :value="runtime?.activeInputDeviceUid ?? ''" :disabled="isBusySession" @change="onInputDeviceChange">
            <option value="">自动匹配同声卡输入</option>
            <option v-for="d in inputDevices" :key="d.uid" :value="d.uid">
              {{ d.name }} ({{ d.inputChannels }} 路)
            </option>
          </select>
        </label>
        <label class="ks-hw-field ks-hw-ch">
          <span>单声道通道</span>
          <select :value="runtime?.activeInputChannelIndex ?? 0" :disabled="isBusySession" @change="onInputChannelChange">
            <option v-for="ch in inputChannelsList" :key="ch.index" :value="ch.index">
              {{ ch.label }}
            </option>
          </select>
        </label>
        <button type="button" class="secondary-button ks-refresh-btn" :disabled="isBusySession" @click="studio.refreshDevices()">
          <i class="bi bi-arrow-clockwise" aria-hidden="true"></i> 刷新声卡
        </button>
      </div>

      <div class="ks-hw-status">
        <div class="ks-meter-box" title="建议录唱电平峰值落在 -18 至 -10 dBFS 之间">
          <span class="ks-meter-label">话筒电平</span>
          <div class="ks-meter-track">
            <div
              class="ks-meter-fill"
              :class="{ 'is-hot': (telemetry?.inputPeakDbfs ?? -120) > -3, 'is-good': (telemetry?.inputPeakDbfs ?? -120) > -24 && (telemetry?.inputPeakDbfs ?? -120) <= -3 }"
              :style="{ width: `${meterPercent(telemetry?.inputPeakDbfs)}%` }"
            ></div>
          </div>
          <span class="ks-meter-val">
            {{ (telemetry?.inputPeakDbfs ?? -120) <= -100 ? '—' : `${telemetry!.inputPeakDbfs.toFixed(1)} dB` }}
          </span>
          <span v-if="(telemetry?.clippedSamples ?? 0) > 0" class="ks-clip-pill">削波</span>
        </div>

        <label class="ks-sw-mon" title="使用 Apogee 硬件零延迟直通监听时请保持关闭，避免唱歌重影">
          <input type="checkbox" :checked="telemetry?.softwareMonitorEnabled ?? false" @change="toggleSoftwareMonitor" />
          <span>软件返听（Apogee 请关闭）</span>
        </label>

        <span class="ks-badge" :class="telemetry?.duplexSameClock ? 'is-ok' : ''">
          {{ telemetry?.duplexSameClock ? '单时钟全双工' : '标准双工' }}
          · 延迟 {{ (telemetry?.autoLatencyOffsetMs ?? 0).toFixed(1) }} ms
        </span>
      </div>
    </header>

    <div v-if="studio.error.value" class="ks-banner is-error" role="alert">
      <span>{{ studio.error.value }}</span>
      <button type="button" class="text-button" @click="studio.clearMessages()">关闭</button>
    </div>
    <div v-else-if="studio.notice.value" class="ks-banner is-notice" role="status">
      <span>{{ studio.notice.value }}</span>
      <button type="button" class="text-button" @click="studio.clearMessages()">知道了</button>
    </div>

    <!-- Active Separation Job Bar -->
    <div v-if="activeJob" class="ks-job-bar">
      <div class="ks-job-info">
        <strong>正在提取高保真伴奏：{{ activeJob.title }} — {{ activeJob.artist }}</strong>
        <span>{{ activeJob.stageText }}</span>
      </div>
      <div class="ks-job-progress">
        <div class="ks-job-progress-fill" :style="{ width: `${Math.round(activeJob.progress * 100)}%` }"></div>
      </div>
      <button type="button" class="secondary-button" @click="studio.cancelSeparation(activeJob.jobId)">取消</button>
    </div>

    <!-- Main Split Layout -->
    <div class="ks-body">
      <!-- Left Column: Cached Stems & Rendered Covers -->
      <aside class="ks-sidebar">
        <div class="ks-side-card">
          <div class="ks-side-header">
            <h3>高保真伴奏库 ({{ stems.length }})</h3>
            <select v-model="defaultMode" class="ks-mode-select" title="默认伴奏分离模式">
              <option value="standard">默认：全去人声 (BS-RoFormer)</option>
              <option value="karaoke">默认：保留和声 (Karaoke)</option>
            </select>
          </div>

          <div class="ks-runtime-pills">
            <span class="ks-pill" :class="runtime?.mlxRuntimeAvailable ? 'is-ok' : 'is-warn'">
              MLX GPU {{ runtime?.mlxRuntimeAvailable ? '就绪' : '未装' }}
            </span>
            <span class="ks-pill" :class="runtime?.standardModelReady ? 'is-ok' : 'is-warn'">
              BS-RoFormer {{ runtime?.standardModelReady ? '已缓存' : '首次自动下载' }}
            </span>
            <span class="ks-pill" :class="runtime?.karaokeModelReady ? 'is-ok' : 'is-warn'">
              和声版 {{ runtime?.karaokeModelReady ? '已缓存' : '按需下载' }}
            </span>
          </div>

          <div v-if="!stems.length" class="ks-empty-side">
            <p>还没有提取伴奏。去「本地音乐」任意曲目点右侧 <strong>… → 提取高保真伴奏 / K 歌</strong>，或从媒体处理中心「声学与乐理分析」一键挑歌开唱。</p>
          </div>
          <ul v-else class="ks-stem-list">
            <li
              v-for="s in stems"
              :key="s.id"
              class="ks-stem-item"
              :class="{ 'is-active': activeStem?.id === s.id }"
              @click="studio.loadStem({ stemId: s.id, pitchSemitones: 0 })"
            >
              <div class="ks-stem-main">
                <strong>{{ s.title }}</strong>
                <span>{{ s.artist }}</span>
                <div class="ks-stem-tags">
                  <span class="ks-mini-tag">{{ s.mode === 'karaoke' ? '保留和声' : '纯伴奏' }}</span>
                  <span v-if="s.keyName" class="ks-mini-tag">{{ s.keyName }}</span>
                  <span v-if="s.bpm" class="ks-mini-tag">{{ Math.round(s.bpm) }} BPM</span>
                  <span v-if="s.locked" class="ks-mini-tag is-lock" title="已有关联翻唱录音，缓存清理时自动保护">已锁定</span>
                </div>
              </div>
              <button
                type="button"
                class="ks-icon-del"
                title="删除此伴奏"
                :disabled="isBusySession"
                @click.stop="studio.deleteStem(s.id)"
              >
                <i class="bi bi-trash" aria-hidden="true"></i>
              </button>
            </li>
          </ul>

          <div class="ks-cache-footer">
            <span>独立缓存：{{ formatBytes(runtime?.cacheBytes ?? 0) }}</span>
            <button
              type="button"
              class="text-button"
              :disabled="isBusySession || !stems.some((s) => !s.locked)"
              @click="studio.clearUnlockedCache()"
            >
              清理未锁定缓存
            </button>
          </div>
        </div>

        <div class="ks-side-card">
          <div class="ks-side-header">
            <h3>我的翻唱成品 ({{ renders.length }})</h3>
          </div>
          <div v-if="!renders.length" class="ks-empty-side">
            <p>录音并在混音台导出后，无损 FLAC/WAV 成品会集中存放在这里（与 15.8 万首主曲库彻底隔离）。</p>
          </div>
          <ul v-else class="ks-render-list">
            <li v-for="r in renders" :key="r.renderId" class="ks-render-item">
              <div class="ks-render-meta">
                <strong>{{ r.title }}</strong>
                <span>{{ r.outputFormat.toUpperCase() }} · {{ r.sampleRateHz / 1000 }}kHz · 峰值 {{ r.peakDbfs.toFixed(1) }} dBTP</span>
              </div>
              <div class="ks-render-actions">
                <button type="button" class="text-button" @click="studio.revealInFinder(r.mixPath)">访达查看</button>
                <button v-if="r.stemsDir" type="button" class="text-button" @click="studio.revealInFinder(r.stemsDir)">分轨目录</button>
                <button type="button" class="ks-icon-del" title="删除成品" @click="studio.deleteRender(r.renderId)">
                  <i class="bi bi-trash" aria-hidden="true"></i>
                </button>
              </div>
            </li>
          </ul>
        </div>
      </aside>

      <!-- Right Stage: Sing / Record vs NDH 30 Mix Rack -->
      <main class="ks-stage">
        <div v-if="!activeStem" class="ks-empty-stage">
          <i class="bi bi-mic-fill" aria-hidden="true"></i>
          <h2>高保真 K 歌与人声录音棚</h2>
          <p>专为 Apogee + Neumann TLM 102 + DT 700 PRO X / NDH 30 定制。</p>
          <p class="ks-sub-hint">去「本地音乐」挑选任意无损歌曲（支持整轨 CUE 自动切片），点击右侧菜单「提取高保真伴奏 / K 歌」即可开始。</p>
        </div>

        <template v-else>
          <!-- Track Stage Header & Sub-View Switcher -->
          <div class="ks-stage-header">
            <div class="ks-track-title-block">
              <h2>{{ activeStem.title }}</h2>
              <p>
                {{ activeStem.artist }}
                <template v-if="activeStem.album"> · {{ activeStem.album }}</template>
                · {{ activeStem.sampleRateHz / 1000 }}kHz / 24-bit
                <template v-if="activeStem.keyName"> · 原调 <strong>{{ activeStem.keyName }}</strong></template>
                <template v-if="activeStem.bpm"> · <strong>{{ Math.round(activeStem.bpm) }} BPM</strong></template>
              </p>
            </div>
            <div class="ks-stage-actions">
              <button
                type="button"
                class="secondary-button"
                :disabled="Boolean(activeJob) || isBusySession"
                @click="reExtractInOtherMode"
              >
                {{ activeStem.mode === 'standard' ? '额外提取和声保留版' : '额外提取纯乐器伴奏' }}
              </button>
              <button
                type="button"
                class="secondary-button"
                :disabled="isBusySession"
                @click="studio.fetchLyrics(activeStem.id)"
              >
                <i class="bi bi-card-text" aria-hidden="true"></i> {{ lyricsLines.length ? '刷新歌词' : '拉取同步歌词' }}
              </button>
              <div class="ks-subtabs" role="tablist">
                <button type="button" role="tab" :aria-selected="subView === 'sing'" :class="{ 'is-active': subView === 'sing' }" @click="subView = 'sing'">
                  K 歌练唱与录歌
                </button>
                <button type="button" role="tab" :aria-selected="subView === 'mix'" :class="{ 'is-active': subView === 'mix' }" @click="subView = 'mix'">
                  NDH 30 混音台 ({{ stemTakes.length }})
                </button>
              </div>
            </div>
          </div>

          <!-- SUB-VIEW A: Singing & Recording Stage -->
          <section v-if="subView === 'sing'" class="ks-sing-stage">
            <div class="ks-teleprompter-wrap">
              <div v-if="telemetry?.state === 'count_in'" class="ks-countin-overlay">
                <span class="ks-countin-num">{{ telemetry.countInRemaining || 1 }}</span>
                <p>预备拍倒数，准备进唱…</p>
              </div>

              <div v-if="lyricsLines.length" ref="lyricsViewport" class="ks-lyrics-scroll">
                <button
                  v-for="(line, idx) in lyricsLines"
                  :key="`${line.startMs}-${idx}`"
                  type="button"
                  class="ks-lyric-line"
                  :class="{ 'is-current': idx === activeLyricIndex, 'is-past': idx < activeLyricIndex }"
                  :data-lyric-idx="idx"
                  @click="!isBusySession && studio.transportSeek(line.startMs)"
                >
                  {{ line.text }}
                </button>
              </div>
              <div v-else class="ks-no-lyrics">
                <i class="bi bi-music-note-beamed" aria-hidden="true"></i>
                <p>当前曲目暂无同步 LRC 歌词，可直接看下方波形跟唱，或点右上角「拉取同步歌词」。</p>
              </div>
            </div>

            <!-- Interactive Waveform Seek Bar -->
            <div class="ks-waveform-box" @click="seekByRatio">
              <div class="ks-waveform-bars">
                <span
                  v-for="(pk, idx) in (activeStem.waveformPeaks.length ? activeStem.waveformPeaks : Array(80).fill(0.2))"
                  :key="idx"
                  class="ks-wf-bar"
                  :class="{ 'is-played': (idx / Math.max(1, activeStem.waveformPeaks.length || 80)) <= ((telemetry?.positionMs ?? 0) / Math.max(1, telemetry?.durationMs || activeStem.durationMs || 1)) }"
                  :style="{ height: `${Math.max(8, Math.round(pk * 100))}%` }"
                ></span>
              </div>
              <div class="ks-time-row">
                <span>{{ formatTime(telemetry?.positionMs) }}</span>
                <span>{{ formatTime(telemetry?.durationMs || activeStem.durationMs) }}</span>
              </div>
            </div>

            <!-- Studio Transport + Guide Vocal + Pitch Shift -->
            <div class="ks-controls-deck">
              <div class="ks-transport-btns">
                <button type="button" class="primary-button" :disabled="isBusySession" @click="handlePlayToggle">
                  <i class="bi" :class="telemetry?.state === 'playing' ? 'bi-pause-fill' : 'bi-play-fill'" aria-hidden="true"></i>
                  {{ telemetry?.state === 'playing' ? '暂停伴奏' : telemetry?.state === 'paused' ? '继续播放' : '播放伴奏' }}
                </button>
                <button type="button" class="secondary-button" :disabled="telemetry?.state === 'idle'" @click="studio.transportStop()">
                  <i class="bi bi-stop-fill" aria-hidden="true"></i> 停止
                </button>
                <button
                  type="button"
                  class="ks-rec-btn"
                  :class="{ 'is-recording': isBusySession }"
                  @click="handleRecordToggle"
                >
                  <i class="bi" :class="isBusySession ? 'bi-stop-circle-fill' : 'bi-record-circle-fill'" aria-hidden="true"></i>
                  {{ isBusySession ? '停止并保存干声' : '戴 DT 700 PRO X 开录' }}
                </button>
                <label class="ks-countin-select">
                  <span>预备拍</span>
                  <select v-model.number="countInBeats" :disabled="isBusySession">
                    <option :value="0">立即开录</option>
                    <option :value="4">4 拍倒数</option>
                    <option :value="8">8 拍倒数</option>
                  </select>
                </label>
              </div>

              <div class="ks-practice-sliders">
                <div class="ks-slider-card">
                  <div class="ks-slider-head">
                    <span>原唱导唱混合</span>
                    <strong>{{ Math.round((telemetry?.guideGain ?? 0) * 100) }}%</strong>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.02"
                    :value="telemetry?.guideGain ?? 0"
                    @input="onGuideGainInput(Number(($event.target as HTMLInputElement).value))"
                  />
                  <div class="ks-preset-row">
                    <button type="button" class="ks-chip" :class="{ 'is-on': (telemetry?.guideGain ?? 0) < 0.05 }" @click="onGuideGainInput(0)">纯伴奏 0%</button>
                    <button type="button" class="ks-chip" :class="{ 'is-on': (telemetry?.guideGain ?? 0) >= 0.15 && (telemetry?.guideGain ?? 0) <= 0.3 }" @click="onGuideGainInput(0.22)">轻导唱 22%</button>
                    <button type="button" class="ks-chip" :class="{ 'is-on': (telemetry?.guideGain ?? 0) > 0.85 }" @click="onGuideGainInput(1.0)">原唱 100%</button>
                  </div>
                </div>

                <div class="ks-slider-card">
                  <div class="ks-slider-head">
                    <span>伴奏音量</span>
                    <strong>{{ Math.round((telemetry?.backingGain ?? 1) * 100) }}%</strong>
                  </div>
                  <input
                    type="range"
                    min="0"
                    max="1.5"
                    step="0.02"
                    :value="telemetry?.backingGain ?? 1"
                    @input="onBackingGainInput(Number(($event.target as HTMLInputElement).value))"
                  />
                </div>

                <div class="ks-slider-card">
                  <div class="ks-slider-head">
                    <span>高质量升降调</span>
                    <strong>
                      {{ telemetry?.pitchShiftingBusy ? '变调计算中…' : (telemetry?.pitchSemitones ?? 0) === 0 ? '原调 (0)' : `${(telemetry?.pitchSemitones ?? 0) > 0 ? '+' : ''}${telemetry?.pitchSemitones} 半音` }}
                    </strong>
                  </div>
                  <div class="ks-pitch-row">
                    <button type="button" class="secondary-button" :disabled="isBusySession || telemetry?.pitchShiftingBusy || (telemetry?.pitchSemitones ?? 0) <= -6" @click="stepPitch(-1)">降半音 (-1)</button>
                    <button type="button" class="secondary-button" :disabled="isBusySession || telemetry?.pitchShiftingBusy || (telemetry?.pitchSemitones ?? 0) === 0" @click="stepPitch(-(telemetry?.pitchSemitones ?? 0))">原调</button>
                    <button type="button" class="secondary-button" :disabled="isBusySession || telemetry?.pitchShiftingBusy || (telemetry?.pitchSemitones ?? 0) >= 6" @click="stepPitch(1)">升半音 (+1)</button>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <!-- SUB-VIEW B: NDH 30 Non-Destructive Mixing Rack -->
          <section v-else class="ks-mix-stage">
            <div v-if="!stemTakes.length" class="ks-empty-mix">
              <p>这首歌还没有录音 Take。先切回「K 歌练唱与录歌」录一遍干声吧！</p>
              <button type="button" class="primary-button" @click="subView = 'sing'">去录唱</button>
            </div>

            <template v-else>
              <!-- Take selector bar -->
              <div class="ks-takes-bar">
                <button
                  v-for="tk in stemTakes"
                  :key="tk.takeId"
                  type="button"
                  class="ks-take-pill"
                  :class="{ 'is-active': activeTake?.takeId === tk.takeId }"
                  @click="studio.transportPlay({ startPositionMs: 0, auditionTakeId: tk.takeId })"
                >
                  <strong>{{ tk.label }}</strong>
                  <span>{{ formatTime(tk.durationMs) }} · 峰值 {{ tk.peakDbfs.toFixed(1) }} dB</span>
                </button>
                <button v-if="activeTake" type="button" class="text-button ks-del-take" @click="studio.deleteTake(activeTake.takeId)">
                  删除当前 Take
                </button>
              </div>

              <!-- Vocal DSP Rack (TLM 102 tailored) -->
              <div v-if="activeTake" class="ks-rack-grid">
                <div class="ks-rack-card">
                  <h4>1. 节拍对齐与人声基础（TLM 102 专属）</h4>
                  <label class="ks-param">
                    <span>时间轴微调（自动补偿 {{ activeTake.autoLatencyOffsetMs.toFixed(1) }} ms 后微调）<strong>{{ mixForm.vocalOffsetMs > 0 ? `+${mixForm.vocalOffsetMs}` : mixForm.vocalOffsetMs }} ms</strong></span>
                    <input v-model.number="mixForm.vocalOffsetMs" type="range" min="-50" max="50" step="1" />
                  </label>
                  <label class="ks-param">
                    <span>高通低切 HPF（去近讲低频隆隆声与喷麦）</span>
                    <select v-model.number="mixForm.hpfHz">
                      <option :value="0">关闭</option>
                      <option :value="80">80 Hz（推荐 · 保留磁性厚度）</option>
                      <option :value="100">100 Hz（清爽防喷麦）</option>
                      <option :value="120">120 Hz（强低切）</option>
                    </select>
                  </label>
                  <label class="ks-param">
                    <span>齿音柔和器 De-Esser（驯服 7.5kHz 唇齿音）<strong>{{ Math.round(mixForm.deEsserAmount * 100) }}%</strong></span>
                    <input v-model.number="mixForm.deEsserAmount" type="range" min="0" max="1" step="0.05" />
                  </label>
                </div>

                <div class="ks-rack-card">
                  <h4>2. 动态压缩与空间混响</h4>
                  <label class="ks-param">
                    <span>人声动态压缩（让副歌高音贴合伴奏）</span>
                    <select v-model="(mixForm.compressorPreset as KaraokeCompressorPreset)">
                      <option value="off">关闭（纯原始动态）</option>
                      <option value="gentle">温和（2:1 · 轻度顺滑）</option>
                      <option value="studio">录音棚标准（2.8:1 · 推荐）</option>
                      <option value="broadcast">浓郁贴耳（4:1 · 流行厚实）</option>
                    </select>
                  </label>
                  <label class="ks-param">
                    <span>人声空间混响（含 20ms 预延迟保清晰）</span>
                    <select v-model="(mixForm.reverbPreset as KaraokeReverbPreset)">
                      <option value="off">关闭（纯干声）</option>
                      <option value="room">温暖录音室 Room</option>
                      <option value="plate">经典人声板式 Plate（推荐）</option>
                      <option value="hall">宽广音乐厅 Hall</option>
                    </select>
                  </label>
                  <label class="ks-param">
                    <span>混响干湿比 <strong>{{ Math.round(mixForm.reverbWet * 100) }}%</strong></span>
                    <input v-model.number="mixForm.reverbWet" type="range" min="0" max="0.45" step="0.02" :disabled="mixForm.reverbPreset === 'off'" />
                  </label>
                </div>

                <div class="ks-rack-card">
                  <h4>3. 轨道电平与防削波母带（-1.0 dBTP）</h4>
                  <label class="ks-param">
                    <span>你的人声增益 <strong>{{ mixForm.vocalGainDb >= 0 ? `+${mixForm.vocalGainDb.toFixed(1)}` : mixForm.vocalGainDb.toFixed(1) }} dB</strong></span>
                    <input v-model.number="mixForm.vocalGainDb" type="range" min="-12" max="10" step="0.5" />
                  </label>
                  <label class="ks-param">
                    <span>伴奏电平 <strong>{{ mixForm.backingGainDb >= 0 ? `+${mixForm.backingGainDb.toFixed(1)}` : mixForm.backingGainDb.toFixed(1) }} dB</strong></span>
                    <input v-model.number="mixForm.backingGainDb" type="range" min="-18" max="4" step="0.5" />
                  </label>
                  <div class="ks-audition-row">
                    <button type="button" class="primary-button" :disabled="Boolean(studio.busyAction.value)" @click="applyMixAndAudition">
                      <i class="bi bi-headphones" aria-hidden="true"></i>
                      {{ studio.busyAction.value === 'update-mix' ? '正在渲染试听…' : '应用效果并戴 NDH 30 试听' }}
                    </button>
                    <button type="button" class="secondary-button" @click="handlePlayToggle">
                      {{ telemetry?.state === 'playing' ? '暂停' : '播放' }}
                    </button>
                  </div>
                </div>
              </div>

              <!-- Lossless Export Strip -->
              <div v-if="activeTake" class="ks-export-strip">
                <input v-model="customExportTitle" type="text" class="ks-export-title" placeholder="作品名称（如：痴心换情深 - 个人翻唱）" />
                <select v-model="exportFormat" class="ks-export-fmt">
                  <option value="flac">24-bit 无损 FLAC</option>
                  <option value="wav">24-bit 无损 WAV</option>
                </select>
                <label class="ks-stems-check">
                  <input v-model="includeStemsFolder" type="checkbox" />
                  <span>附带对齐分轨文件夹（适合拖进 Logic Pro 精修）</span>
                </label>
                <button type="button" class="primary-button" :disabled="Boolean(studio.busyAction.value)" @click="exportCurrentTake">
                  <i class="bi bi-download" aria-hidden="true"></i>
                  {{ studio.busyAction.value === 'export-mix' ? '正在无损渲染导出…' : '导出无损翻唱成品' }}
                </button>
              </div>
            </template>
          </section>
        </template>
      </main>
    </div>
  </div>
</template>

<style scoped>
.karaoke-studio { display: flex; flex-direction: column; gap: 14px; color: var(--mb-text-primary); }
.ks-hardware-bar { display: flex; flex-direction: column; gap: 10px; padding: 14px 16px; border-radius: 14px; background: var(--mb-surface-elevated, rgba(255,255,255,0.04)); border: 1px solid var(--mb-divider); }
.ks-hw-group { display: flex; flex-wrap: wrap; align-items: flex-end; gap: 12px; }
.ks-hw-field { display: flex; flex-direction: column; gap: 4px; flex: 1 1 200px; min-width: 170px; font-size: 12px; color: var(--mb-text-secondary); }
.ks-hw-field.ks-hw-ch { flex: 0 1 160px; min-width: 140px; }
.ks-hw-field select { height: 34px; padding: 0 10px; border-radius: 8px; border: 1px solid var(--mb-divider); background: var(--mb-bg, #161618); color: var(--mb-text-primary); font-size: 13px; }
.ks-refresh-btn { height: 34px; padding: 0 12px; font-size: 12px; }
.ks-hw-status { display: flex; flex-wrap: wrap; align-items: center; gap: 14px; padding-top: 8px; border-top: 1px solid var(--mb-divider); font-size: 12px; }
.ks-meter-box { display: flex; align-items: center; gap: 8px; min-width: 240px; }
.ks-meter-label { color: var(--mb-text-secondary); white-space: nowrap; }
.ks-meter-track { flex: 1; height: 8px; border-radius: 99px; background: rgba(255,255,255,0.09); overflow: hidden; }
.ks-meter-fill { height: 100%; background: #64748b; transition: width 0.08s linear; }
.ks-meter-fill.is-good { background: linear-gradient(90deg, #22c55e, #84cc16); }
.ks-meter-fill.is-hot { background: #ef4444; }
.ks-meter-val { font-variant-numeric: tabular-nums; min-width: 58px; text-align: right; color: var(--mb-text-secondary); }
.ks-clip-pill { padding: 2px 6px; border-radius: 6px; background: rgba(239,68,68,0.22); color: #fca5a5; font-weight: 600; }
.ks-sw-mon { display: inline-flex; align-items: center; gap: 6px; color: var(--mb-text-secondary); cursor: pointer; }
.ks-badge { margin-left: auto; padding: 3px 9px; border-radius: 99px; background: rgba(255,255,255,0.07); color: var(--mb-text-secondary); font-variant-numeric: tabular-nums; }
.ks-badge.is-ok { background: rgba(34,197,94,0.16); color: #86efac; }

.ks-banner { display: flex; justify-content: space-between; align-items: center; padding: 10px 14px; border-radius: 10px; font-size: 13px; }
.ks-banner.is-error { background: rgba(239,68,68,0.14); border: 1px solid rgba(239,68,68,0.35); color: #fecaca; }
.ks-banner.is-notice { background: rgba(59,130,246,0.14); border: 1px solid rgba(59,130,246,0.35); color: #bfdbfe; }

.ks-job-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 12px 16px; border-radius: 12px; background: rgba(250,36,60,0.08); border: 1px solid rgba(250,36,60,0.3); }
.ks-job-info { display: flex; flex-direction: column; gap: 2px; flex: 1 1 240px; font-size: 13px; }
.ks-job-info span { font-size: 12px; color: var(--mb-text-secondary); }
.ks-job-progress { flex: 1 1 200px; height: 8px; border-radius: 99px; background: rgba(255,255,255,0.1); overflow: hidden; }
.ks-job-progress-fill { height: 100%; background: var(--mb-accent, #fa243c); transition: width 0.25s ease; }

.ks-body { display: grid; grid-template-columns: 300px minmax(0, 1fr); gap: 16px; align-items: start; }
@media (max-width: 980px) { .ks-body { grid-template-columns: 1fr; } }

.ks-sidebar { display: flex; flex-direction: column; gap: 14px; }
.ks-side-card { display: flex; flex-direction: column; gap: 10px; padding: 14px; border-radius: 14px; background: var(--mb-surface-elevated, rgba(255,255,255,0.035)); border: 1px solid var(--mb-divider); }
.ks-side-header { display: flex; flex-direction: column; gap: 8px; }
.ks-side-header h3 { margin: 0; font-size: 14px; font-weight: 600; }
.ks-mode-select { height: 30px; padding: 0 8px; border-radius: 7px; border: 1px solid var(--mb-divider); background: var(--mb-bg, #161618); color: var(--mb-text-primary); font-size: 12px; }
.ks-runtime-pills { display: flex; flex-wrap: wrap; gap: 6px; }
.ks-pill { font-size: 11px; padding: 2px 7px; border-radius: 99px; background: rgba(255,255,255,0.07); color: var(--mb-text-secondary); }
.ks-pill.is-ok { background: rgba(34,197,94,0.15); color: #86efac; }
.ks-pill.is-warn { background: rgba(245,158,11,0.15); color: #fde68a; }
.ks-empty-side { font-size: 12px; line-height: 1.6; color: var(--mb-text-secondary); }
.ks-stem-list, .ks-render-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; max-height: 360px; overflow-y: auto; }
.ks-stem-item { display: flex; align-items: center; gap: 8px; padding: 9px 10px; border-radius: 10px; border: 1px solid transparent; background: rgba(255,255,255,0.025); cursor: pointer; transition: background 0.14s ease, border-color 0.14s ease; }
.ks-stem-item:hover { background: rgba(255,255,255,0.06); }
.ks-stem-item.is-active { border-color: var(--mb-accent, #fa243c); background: rgba(250,36,60,0.09); }
.ks-stem-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.ks-stem-main strong { font-size: 13px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ks-stem-main > span { font-size: 12px; color: var(--mb-text-secondary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.ks-stem-tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 3px; }
.ks-mini-tag { font-size: 10px; padding: 1px 6px; border-radius: 5px; background: rgba(255,255,255,0.08); color: var(--mb-text-secondary); }
.ks-mini-tag.is-lock { background: rgba(59,130,246,0.18); color: #93c5fd; }
.ks-icon-del { background: transparent; border: 0; color: var(--mb-text-secondary); padding: 6px; border-radius: 6px; cursor: pointer; }
.ks-icon-del:hover { color: #f87171; background: rgba(239,68,68,0.12); }
.ks-cache-footer { display: flex; justify-content: space-between; align-items: center; padding-top: 8px; border-top: 1px solid var(--mb-divider); font-size: 12px; color: var(--mb-text-secondary); }
.ks-render-item { display: flex; flex-direction: column; gap: 6px; padding: 9px 10px; border-radius: 10px; background: rgba(255,255,255,0.025); }
.ks-render-meta { display: flex; flex-direction: column; gap: 2px; }
.ks-render-meta strong { font-size: 13px; }
.ks-render-meta span { font-size: 11px; color: var(--mb-text-secondary); }
.ks-render-actions { display: flex; align-items: center; gap: 10px; font-size: 12px; }

.ks-stage { display: flex; flex-direction: column; gap: 14px; padding: 18px; border-radius: 16px; background: var(--mb-surface-elevated, rgba(255,255,255,0.035)); border: 1px solid var(--mb-divider); min-height: 540px; }
.ks-empty-stage { margin: auto; text-align: center; max-width: 440px; padding: 48px 16px; color: var(--mb-text-secondary); }
.ks-empty-stage > i { font-size: 42px; color: var(--mb-accent, #fa243c); }
.ks-empty-stage h2 { margin: 12px 0 6px; color: var(--mb-text-primary); }
.ks-sub-hint { font-size: 13px; line-height: 1.6; }

.ks-stage-header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 12px; padding-bottom: 12px; border-bottom: 1px solid var(--mb-divider); }
.ks-track-title-block h2 { margin: 0 0 4px; font-size: 20px; }
.ks-track-title-block p { margin: 0; font-size: 13px; color: var(--mb-text-secondary); }
.ks-stage-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.ks-subtabs { display: inline-flex; padding: 3px; border-radius: 10px; background: rgba(255,255,255,0.06); gap: 3px; }
.ks-subtabs button { border: 0; background: transparent; color: var(--mb-text-secondary); padding: 6px 12px; border-radius: 8px; font-size: 13px; cursor: pointer; }
.ks-subtabs button.is-active { background: var(--mb-accent, #fa243c); color: #fff; font-weight: 600; }

.ks-sing-stage { display: flex; flex-direction: column; gap: 14px; }
.ks-teleprompter-wrap { position: relative; height: 260px; border-radius: 14px; background: rgba(0,0,0,0.28); border: 1px solid var(--mb-divider); overflow: hidden; display: flex; align-items: center; justify-content: center; }
.ks-countin-overlay { position: absolute; inset: 0; z-index: 5; background: rgba(0,0,0,0.78); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; }
.ks-countin-num { font-size: 72px; font-weight: 800; color: var(--mb-accent, #fa243c); font-variant-numeric: tabular-nums; }
.ks-lyrics-scroll { width: 100%; height: 100%; overflow-y: auto; padding: 92px 24px; display: flex; flex-direction: column; align-items: center; gap: 14px; scrollbar-width: thin; }
.ks-lyric-line { border: 0; background: transparent; color: rgba(255,255,255,0.45); font-size: 18px; line-height: 1.45; text-align: center; cursor: pointer; transition: all 0.2s ease; max-width: 680px; }
.ks-lyric-line.is-past { color: rgba(255,255,255,0.28); }
.ks-lyric-line.is-current { color: #fff; font-size: 24px; font-weight: 700; transform: scale(1.03); text-shadow: 0 2px 16px rgba(250,36,60,0.35); }
.ks-no-lyrics { text-align: center; color: var(--mb-text-secondary); padding: 24px; }
.ks-no-lyrics > i { font-size: 28px; display: block; margin-bottom: 8px; }

.ks-waveform-box { padding: 10px 14px; border-radius: 12px; background: rgba(0,0,0,0.22); cursor: pointer; user-select: none; }
.ks-waveform-bars { display: flex; align-items: center; gap: 2px; height: 52px; }
.ks-wf-bar { flex: 1; border-radius: 2px; background: rgba(255,255,255,0.18); min-height: 4px; transition: background 0.1s ease; }
.ks-wf-bar.is-played { background: var(--mb-accent, #fa243c); }
.ks-time-row { display: flex; justify-content: space-between; margin-top: 6px; font-size: 12px; color: var(--mb-text-secondary); font-variant-numeric: tabular-nums; }

.ks-controls-deck { display: flex; flex-direction: column; gap: 14px; }
.ks-transport-btns { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.ks-rec-btn { display: inline-flex; align-items: center; gap: 7px; height: 38px; padding: 0 18px; border-radius: 10px; border: 1px solid rgba(239,68,68,0.5); background: rgba(239,68,68,0.18); color: #fecaca; font-size: 13px; font-weight: 600; cursor: pointer; }
.ks-rec-btn.is-recording { background: #ef4444; color: #fff; animation: ks-pulse 1.2s infinite; }
@keyframes ks-pulse { 0%,100% { box-shadow: 0 0 0 0 rgba(239,68,68,0.5); } 50% { box-shadow: 0 0 0 8px rgba(239,68,68,0); } }
.ks-countin-select { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--mb-text-secondary); margin-left: auto; }
.ks-countin-select select { height: 32px; padding: 0 8px; border-radius: 8px; border: 1px solid var(--mb-divider); background: var(--mb-bg, #161618); color: var(--mb-text-primary); }

.ks-practice-sliders { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
@media (max-width: 900px) { .ks-practice-sliders { grid-template-columns: 1fr; } }
.ks-slider-card { display: flex; flex-direction: column; gap: 8px; padding: 12px; border-radius: 12px; background: rgba(255,255,255,0.03); border: 1px solid var(--mb-divider); }
.ks-slider-head { display: flex; justify-content: space-between; font-size: 12px; color: var(--mb-text-secondary); }
.ks-slider-head strong { color: var(--mb-text-primary); font-variant-numeric: tabular-nums; }
.ks-preset-row, .ks-pitch-row { display: flex; gap: 6px; flex-wrap: wrap; }
.ks-chip { border: 1px solid var(--mb-divider); background: transparent; color: var(--mb-text-secondary); padding: 4px 8px; border-radius: 7px; font-size: 11px; cursor: pointer; }
.ks-chip.is-on { border-color: var(--mb-accent, #fa243c); color: var(--mb-text-primary); background: rgba(250,36,60,0.14); }

.ks-mix-stage { display: flex; flex-direction: column; gap: 14px; }
.ks-empty-mix { text-align: center; padding: 48px 16px; color: var(--mb-text-secondary); }
.ks-takes-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.ks-take-pill { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 8px 12px; border-radius: 10px; border: 1px solid var(--mb-divider); background: rgba(255,255,255,0.03); color: var(--mb-text-primary); cursor: pointer; font-size: 12px; }
.ks-take-pill span { font-size: 11px; color: var(--mb-text-secondary); }
.ks-take-pill.is-active { border-color: var(--mb-accent, #fa243c); background: rgba(250,36,60,0.12); }
.ks-del-take { margin-left: auto; color: #f87171; }

.ks-rack-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
@media (max-width: 1040px) { .ks-rack-grid { grid-template-columns: 1fr; } }
.ks-rack-card { display: flex; flex-direction: column; gap: 10px; padding: 14px; border-radius: 12px; background: rgba(255,255,255,0.03); border: 1px solid var(--mb-divider); }
.ks-rack-card h4 { margin: 0; font-size: 13px; color: var(--mb-text-primary); }
.ks-param { display: flex; flex-direction: column; gap: 5px; font-size: 12px; color: var(--mb-text-secondary); }
.ks-param strong { color: var(--mb-text-primary); margin-left: 6px; }
.ks-param select { height: 32px; padding: 0 8px; border-radius: 7px; border: 1px solid var(--mb-divider); background: var(--mb-bg, #161618); color: var(--mb-text-primary); font-size: 12px; }
.ks-audition-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }

.ks-export-strip { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 14px; border-radius: 12px; background: rgba(34,197,94,0.06); border: 1px solid rgba(34,197,94,0.24); }
.ks-export-title { flex: 1 1 220px; height: 36px; padding: 0 12px; border-radius: 8px; border: 1px solid var(--mb-divider); background: var(--mb-bg, #161618); color: var(--mb-text-primary); font-size: 13px; }
.ks-export-fmt { height: 36px; padding: 0 10px; border-radius: 8px; border: 1px solid var(--mb-divider); background: var(--mb-bg, #161618); color: var(--mb-text-primary); font-size: 13px; }
.ks-stems-check { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--mb-text-secondary); cursor: pointer; }
</style>
