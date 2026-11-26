<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { MasterDraft } from '@music-bridge/contracts'

interface SideGroup {
  name: string
  tracks: MasterDraft['tracks']
}

interface ZoneOption {
  zoneId: string
  displayName: string
  selected: boolean
}

type DeckPhase = 'idle' | 'preroll' | 'playing' | 'gap' | 'side-complete' | 'stopped'

const props = defineProps<{
  draft?: MasterDraft
  sides: readonly SideGroup[]
}>()

const api = window.musicBridge
const zones = ref<ZoneOption[]>([])
const selectedZoneId = ref('')
const loadingZones = ref(false)
const selectedSideName = ref('A')
const preRollSeconds = ref(5)
const gapSeconds = ref(3)

const phase = ref<DeckPhase>('idle')
const countdownSec = ref(0)
const currentTrackIndex = ref(-1)
const trackElapsedSec = ref(0)
const sideElapsedSec = ref(0)
const statusMessage = ref('')
const error = ref('')
const completedSides = ref<string[]>([])
const cueLog = ref<{ side: string; index: number; title: string; startSec: number; durationSec: number }[]>([])

let tickTimer: ReturnType<typeof setInterval> | null = null
let runToken = 0

const activeSide = computed(() =>
  props.sides.find(side => side.name === selectedSideName.value) ?? props.sides[0],
)
const activeTracks = computed(() => activeSide.value?.tracks ?? [])
const totalSideDurationSec = computed(() => {
  const tracks = activeTracks.value
  const musicSec = tracks.reduce((sum, item) => sum + Math.round((item.metadata.durationMs ?? 210_000) / 1000), 0)
  const gaps = Math.max(0, tracks.length - 1) * gapSeconds.value
  return musicSec + gaps
})
const hasSideB = computed(() => props.sides.some(side => side.name === 'B' && side.tracks.length > 0))
const currentTrack = computed(() => (currentTrackIndex.value >= 0 ? activeTracks.value[currentTrackIndex.value] : undefined))

function fmtSec(total: number): string {
  const safe = Math.max(0, Math.floor(total))
  const m = Math.floor(safe / 60)
  const s = safe % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

function clearTimers(): void {
  if (tickTimer) { clearInterval(tickTimer); tickTimer = null }
}

async function refreshZones(): Promise<void> {
  loadingZones.value = true
  error.value = ''
  try {
    const result = await api.listZones()
    zones.value = result.zones.map(z => ({ zoneId: z.zoneId, displayName: z.displayName, selected: !!z.selected }))
    if (!selectedZoneId.value || !zones.value.some(z => z.zoneId === selectedZoneId.value)) {
      const preferred = zones.value.find(z => z.selected) ?? zones.value[0]
      selectedZoneId.value = preferred?.zoneId ?? ''
    }
  } catch {
    error.value = '无法读取 Roon 播放区域列表；请先确保 Roon Core 已连接。'
  } finally {
    loadingZones.value = false
  }
}

async function pauseOutputSafely(): Promise<void> {
  try {
    if (selectedZoneId.value && typeof api.selectZone === 'function') {
      await api.selectZone(selectedZoneId.value).catch(() => undefined)
    }
    await api.pause()
  } catch {
    // Best-effort pause
  }
}

async function startTrackAt(index: number, token: number): Promise<void> {
  if (token !== runToken || !props.draft) return
  const tracks = activeTracks.value
  if (index >= tracks.length) {
    clearTimers()
    await pauseOutputSafely()
    if (token !== runToken) return
    phase.value = 'side-complete'
    const finishedSide = activeSide.value?.name ?? selectedSideName.value
    if (!completedSides.value.includes(finishedSide)) {
      completedSides.value = [...completedSides.value, finishedSide]
    }
    statusMessage.value = finishedSide === 'A' && hasSideB.value
      ? 'A 面全部曲目播放完成！已自动暂停输出。请停止卡座、翻至 B 面后，手动切换并开始 B 面录带。'
      : `${finishedSide === 'Program' ? '连续节目' : `${finishedSide} 面`} 录带输出已完成！已自动暂停输出。`
    return
  }

  const track = tracks[index]!
  currentTrackIndex.value = index
  trackElapsedSec.value = 0
  phase.value = 'playing'
  statusMessage.value = `正在输出第 ${index + 1}/${tracks.length} 首：${track.metadata.title}`

  try {
    const runtime = await api.getMasterDraftTrackRuntime(props.draft.id, track.id)
    if (token !== runToken) return
    if (!runtime.reference) {
      throw new Error(`曲目「${track.metadata.title}」尚未绑定 Roon 可播引用，请先在工作台核对音源。`)
    }
    if (!selectedZoneId.value) {
      throw new Error('请先选择一个目标输出区域（Roon Zone）。')
    }
    if (typeof api.selectZone === 'function') {
      await api.selectZone(selectedZoneId.value).catch(() => undefined)
    }
    await api.playRoonTrack(runtime.reference, selectedZoneId.value)
    if (token !== runToken) return
  } catch (cause) {
    if (token !== runToken) return
    clearTimers()
    phase.value = 'stopped'
    error.value = cause instanceof Error ? cause.message : `曲目「${track.metadata.title}」播放启动失败，已停止本次录带。`
    return
  }

  const targetSec = Math.max(5, Math.round((track.metadata.durationMs ?? 210_000) / 1000))
  cueLog.value = [
    ...cueLog.value,
    { side: activeSide.value?.name ?? selectedSideName.value, index: index + 1, title: track.metadata.title, startSec: sideElapsedSec.value, durationSec: targetSec },
  ]

  clearTimers()
  tickTimer = setInterval(() => {
    if (token !== runToken) { clearTimers(); return }
    trackElapsedSec.value += 1
    sideElapsedSec.value += 1
    if (trackElapsedSec.value >= targetSec) {
      clearTimers()
      if (index + 1 < tracks.length && gapSeconds.value > 0) {
        void enterGap(index + 1, token)
      } else {
        void startTrackAt(index + 1, token)
      }
    }
  }, 1000)
}

async function enterGap(nextIndex: number, token: number): Promise<void> {
  if (token !== runToken) return
  phase.value = 'gap'
  countdownSec.value = gapSeconds.value
  statusMessage.value = `曲间静音间隔 ${gapSeconds.value} 秒，下一首：${activeTracks.value[nextIndex]?.metadata.title ?? ''}`
  await pauseOutputSafely()
  if (token !== runToken) return
  clearTimers()
  tickTimer = setInterval(() => {
    if (token !== runToken) { clearTimers(); return }
    countdownSec.value -= 1
    sideElapsedSec.value += 1
    if (countdownSec.value <= 0) {
      clearTimers()
      void startTrackAt(nextIndex, token)
    }
  }, 1000)
}

function startRecordingSide(): void {
  error.value = ''
  if (!props.draft || !activeTracks.value.length) {
    error.value = '当前面没有曲目，请先在工作台添加并分配曲目。'
    return
  }
  if (!selectedZoneId.value) {
    error.value = '请先选择目标输出区域（连接卡座的 DAC / Roon Zone）。'
    return
  }
  clearTimers()
  const token = ++runToken
  currentTrackIndex.value = -1
  trackElapsedSec.value = 0
  sideElapsedSec.value = 0
  cueLog.value = cueLog.value.filter(entry => entry.side !== (activeSide.value?.name ?? selectedSideName.value))

  if (preRollSeconds.value > 0) {
    phase.value = 'preroll'
    countdownSec.value = preRollSeconds.value
    statusMessage.value = `预卷倒计时 ${preRollSeconds.value} 秒：请立即按下卡座 REC + PLAY！`
    tickTimer = setInterval(() => {
      if (token !== runToken) { clearTimers(); return }
      countdownSec.value -= 1
      if (countdownSec.value <= 0) {
        clearTimers()
        void startTrackAt(0, token)
      }
    }, 1000)
  } else {
    void startTrackAt(0, token)
  }
}

function skipToNextTrack(): void {
  if (!['playing', 'gap'].includes(phase.value)) return
  const next = currentTrackIndex.value + 1
  const token = ++runToken
  clearTimers()
  void startTrackAt(next, token)
}

async function stopRecording(): Promise<void> {
  ++runToken
  clearTimers()
  await pauseOutputSafely()
  phase.value = 'stopped'
  statusMessage.value = '已手动停止本机直出录带输出。'
}

function switchToSideB(): void {
  selectedSideName.value = 'B'
  phase.value = 'idle'
  currentTrackIndex.value = -1
  trackElapsedSec.value = 0
  sideElapsedSec.value = 0
  statusMessage.value = '已切至 B 面。确认磁带已翻面并拉过片头后，点击「开始 B 面直出录带」。'
}

watch(() => props.sides, (list) => {
  if (list.length && !list.some(s => s.name === selectedSideName.value)) {
    selectedSideName.value = list[0]!.name
  }
}, { immediate: true })

onMounted(() => { void refreshZones() })
onBeforeUnmount(() => {
  const wasActive = ['playing', 'gap', 'preroll'].includes(phase.value)
  ++runToken
  clearTimers()
  if (wasActive) void pauseOutputSafely()
})
</script>

<template>
  <section class="deck-panel" data-testid="recording-direct-deck-panel" aria-labelledby="deck-panel-title">
    <header class="deck-header">
      <div>
        <p class="deck-kicker">DIRECT TAPE DECK OUTPUT</p>
        <h4 id="deck-panel-title">本机直出录带工作流（A/B 分面自动播控）</h4>
      </div>
      <span class="deck-badge">非 Gate B 审计认证 · 实用录带模式</span>
    </header>

    <p class="deck-note">
      通过你选定的 DAC / Roon 区域，按当前草稿分面曲序依次播放并自动插入预卷倒计时与曲间静音；A 面结束后自动暂停并提示翻面，永不自动续录 B 面。此模式不改写实体库存，不生成 Gate B 审计认证记录。
    </p>

    <div v-if="!draft" class="deck-empty">
      请先在「我的制作」打开一份录音草稿，即可在此直接驱动卡座按 A/B 面录带。
    </div>

    <template v-else>
      <div class="deck-config">
        <label class="deck-field">
          <span>目标输出区域（连接卡座的 DAC / Roon Zone）</span>
          <div class="deck-row">
            <select v-model="selectedZoneId" :disabled="phase === 'preroll' || phase === 'playing' || phase === 'gap'">
              <option value="">请选择输出区域</option>
              <option v-for="z in zones" :key="z.zoneId" :value="z.zoneId">{{ z.displayName }}{{ z.selected ? '（当前已选）' : '' }}</option>
            </select>
            <button type="button" :disabled="loadingZones" @click="refreshZones">{{ loadingZones ? '刷新中…' : '刷新区域' }}</button>
          </div>
        </label>

        <div class="deck-inline-fields">
          <label class="deck-field">
            <span>录制面</span>
            <select v-model="selectedSideName" :disabled="phase === 'preroll' || phase === 'playing' || phase === 'gap'">
              <option v-for="side in sides" :key="side.name" :value="side.name">
                {{ side.name === 'Program' ? '连续节目 (Program)' : `SIDE ${side.name}` }}（{{ side.tracks.length }} 首）{{ completedSides.includes(side.name) ? ' ✓ 已录' : '' }}
              </option>
            </select>
          </label>
          <label class="deck-field">
            <span>预卷倒计时（秒）</span>
            <select v-model.number="preRollSeconds" :disabled="phase === 'preroll' || phase === 'playing' || phase === 'gap'">
              <option :value="0">0 秒（立即开始）</option>
              <option :value="3">3 秒</option>
              <option :value="5">5 秒（推荐）</option>
              <option :value="8">8 秒</option>
              <option :value="10">10 秒</option>
            </select>
          </label>
          <label class="deck-field">
            <span>曲间静音间隔（秒）</span>
            <select v-model.number="gapSeconds" :disabled="phase === 'preroll' || phase === 'playing' || phase === 'gap'">
              <option :value="0">0 秒（无缝连播）</option>
              <option :value="2">2 秒</option>
              <option :value="3">3 秒（标准）</option>
              <option :value="5">5 秒</option>
            </select>
          </label>
        </div>
      </div>

      <div class="deck-transport">
        <div class="deck-status">
          <strong v-if="phase === 'preroll'" class="deck-countdown">预卷倒计时 {{ countdownSec }} 秒 · 请立即按下卡座 REC + PLAY！</strong>
          <strong v-else-if="phase === 'playing' && currentTrack">
            正在录制 {{ activeSide?.name === 'Program' ? 'Program' : `SIDE ${activeSide?.name}` }} · 第 {{ currentTrackIndex + 1 }}/{{ activeTracks.length }} 首：{{ currentTrack.metadata.title }}
          </strong>
          <strong v-else-if="phase === 'gap'">曲间静音间隔中… 还剩 {{ countdownSec }} 秒</strong>
          <strong v-else-if="phase === 'side-complete'" class="deck-done">{{ statusMessage }}</strong>
          <span v-else>{{ statusMessage || `已就绪：共 ${activeTracks.length} 首，预计总时长 ${fmtSec(totalSideDurationSec)}` }}</span>

          <div class="deck-progress-line">
            <span>本面已录：{{ fmtSec(sideElapsedSec) }} / {{ fmtSec(totalSideDurationSec) }}</span>
            <span v-if="currentTrack">当前曲目：{{ fmtSec(trackElapsedSec) }} / {{ fmtSec((currentTrack.metadata.durationMs ?? 210000) / 1000) }}</span>
          </div>
        </div>

        <div class="deck-actions">
          <button
            v-if="phase === 'idle' || phase === 'stopped' || phase === 'side-complete'"
            type="button"
            class="deck-primary"
            :disabled="!activeTracks.length || !selectedZoneId"
            @click="startRecordingSide"
          >
            开始 {{ activeSide?.name === 'Program' ? '连续节目' : `SIDE ${activeSide?.name}` }} 直出录带
          </button>
          <button
            v-if="phase === 'playing' || phase === 'gap'"
            type="button"
            @click="skipToNextTrack"
          >
            切到下一曲
          </button>
          <button
            v-if="phase === 'preroll' || phase === 'playing' || phase === 'gap'"
            type="button"
            class="deck-stop"
            @click="stopRecording"
          >
            立即停止录带
          </button>
          <button
            v-if="phase === 'side-complete' && activeSide?.name === 'A' && hasSideB"
            type="button"
            class="deck-primary"
            @click="switchToSideB"
          >
            我已翻面，准备录制 SIDE B →
          </button>
        </div>
      </div>

      <p v-if="error" class="deck-error" role="alert">{{ error }}</p>

      <details v-if="cueLog.length" class="deck-cuelog" open>
        <summary>本次直出录带时间码记录（可用于手写 J-Card 卡片，共 {{ cueLog.length }} 首）</summary>
        <ol>
          <li v-for="item in cueLog" :key="`${item.side}-${item.index}`">
            <code>{{ item.side }} · {{ fmtSec(item.startSec) }}</code> — {{ item.title }}（约 {{ fmtSec(item.durationSec) }}）
          </li>
        </ol>
      </details>
    </template>
  </section>
</template>

<style scoped>
.deck-panel{box-sizing:border-box;padding:18px;border:1px solid var(--mb-glass-border);border-radius:12px;background:var(--mb-glass-clear);color:var(--mb-text-primary);margin:14px 0}
.deck-header{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.deck-kicker{margin:0 0 4px;font-size:11px;font-weight:700;letter-spacing:.08em;color:var(--mb-accent)}
.deck-header h4{margin:0;font-size:17px}
.deck-badge{padding:4px 10px;border-radius:999px;font-size:11px;font-weight:650;background:var(--mb-accent-soft, rgba(39,116,73,.16));color:var(--mb-accent);border:1px solid var(--mb-glass-border)}
.deck-note{margin:10px 0 16px;padding-left:12px;border-left:3px solid var(--mb-accent);font-size:12px;color:var(--mb-text-secondary);line-height:1.6}
.deck-empty{padding:16px;border-radius:10px;background:var(--mb-bg-base);font-size:13px;color:var(--mb-text-secondary)}
.deck-config{display:grid;gap:12px;margin-bottom:16px}
.deck-inline-fields{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}
.deck-field{display:grid;gap:6px;font-size:12px}
.deck-row{display:flex;gap:8px}
.deck-row select{flex:1;min-width:0}
.deck-field select,.deck-row button,.deck-actions button{min-height:38px;padding:6px 12px;border-radius:8px;border:1px solid var(--mb-glass-border);background:var(--mb-bg-base);color:var(--mb-text-primary);font:inherit;font-size:13px;cursor:pointer}
.deck-actions button:disabled,.deck-field select:disabled{opacity:.5;cursor:not-allowed}
.deck-transport{padding:14px;border:1px solid var(--mb-glass-border);border-radius:10px;background:var(--mb-bg-base);display:grid;gap:12px}
.deck-status{display:grid;gap:6px;font-size:13px}
.deck-countdown{color:#e07b00;font-size:15px}
.deck-done{color:var(--mb-accent)}
.deck-progress-line{display:flex;gap:18px;flex-wrap:wrap;font-size:12px;color:var(--mb-text-secondary);font-variant-numeric:tabular-nums}
.deck-actions{display:flex;gap:10px;flex-wrap:wrap}
.deck-primary{background:var(--mb-accent) !important;border-color:var(--mb-accent) !important;color:var(--mb-on-accent, #fff) !important;font-weight:650}
.deck-stop{background:#c63737 !important;border-color:#c63737 !important;color:#fff !important;font-weight:650}
.deck-error{margin:10px 0 0;color:#d93838;font-size:12px}
.deck-cuelog{margin-top:14px;font-size:12px}
.deck-cuelog summary{cursor:pointer;font-weight:600;padding:6px 0}
.deck-cuelog ol{margin:6px 0 0;padding-left:20px;line-height:1.7}
@media(max-width:780px){.deck-inline-fields{grid-template-columns:1fr}}
</style>
