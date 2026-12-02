<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

type SignalKind = '315' | '400' | '1000' | '3150' | '10000' | '15000' | 'pink' | 'white' | 'pulse-1k'
type ChannelMode = 'stereo' | 'left' | 'right' | 'phase-invert'

interface OutputDeviceOption {
  deviceId: string
  label: string
}

const signalOptions: readonly { value: SignalKind; label: string; hint: string }[] = [
  { value: '315', label: '315 Hz 正弦波', hint: 'IEC / DIN 标准磁带电平校准基准' },
  { value: '400', label: '400 Hz 正弦波', hint: 'Dolby B/C / 录音灵敏度校准基准' },
  { value: '1000', label: '1 kHz 正弦波', hint: '通用 0 dB / -10 dB 电平对齐基准' },
  { value: '3150', label: '3.15 kHz 正弦波', hint: '抖晃率 (Wow & Flutter) 与带速检查' },
  { value: '10000', label: '10 kHz 正弦波', hint: '偏磁 (Bias) 与磁头方位角高频校准' },
  { value: '15000', label: '15 kHz 正弦波', hint: '高频延伸与 II/IV 类带响应核验' },
  { value: 'pink', label: '粉红噪声 (Pink)', hint: '每倍频程等能量，适合整体频响平衡检查' },
  { value: 'white', label: '白噪声 (White)', hint: '全频段等功率，适合底噪与声道一致性检查' },
  { value: 'pulse-1k', label: '1 kHz 节拍脉冲', hint: '每秒一次短脉冲，用于快速辨别声道与监听通路' },
]

const levelPresets = [0, -3, -6, -10, -12, -20] as const
const channelOptions: readonly { value: ChannelMode; label: string }[] = [
  { value: 'stereo', label: '立体声 (L+R 同相)' },
  { value: 'left', label: '仅左声道 (L)' },
  { value: 'right', label: '仅右声道 (R)' },
  { value: 'phase-invert', label: '左右反相 (L / -R)' },
]

const emit = defineEmits<{ activity: [active: boolean] }>()
let unsubscribePlayback: (() => void) | undefined
const running = ref(false)
const starting = ref(false)
watch(() => running.value || starting.value, active => emit('activity', active), { flush: 'sync' })
defineExpose({ canLeave: () => !running.value && !starting.value })
const signal = ref<SignalKind>('400')
const levelDb = ref(-20)
const channelMode = ref<ChannelMode>('stereo')
const outputDevices = ref<OutputDeviceOption[]>([])
const selectedSinkId = ref('')
const sinkSupported = ref(false)
const error = ref('')

const leftRmsDb = ref(-60)
const rightRmsDb = ref(-60)
const leftPeakDb = ref(-60)
const rightPeakDb = ref(-60)
const leftHoldDb = ref(-60)
const rightHoldDb = ref(-60)

const currentHint = computed(() => signalOptions.find(item => item.value === signal.value)?.hint ?? '')

let audioCtx: AudioContext | null = null
let activeSource: AudioScheduledSourceNode | null = null
let gainLeft: GainNode | null = null
let gainRight: GainNode | null = null
let masterGain: GainNode | null = null
let analyserLeft: AnalyserNode | null = null
let analyserRight: AnalyserNode | null = null
let rafId: number | null = null
let pulseTimer: ReturnType<typeof setInterval> | null = null
const leftBuf = new Float32Array(1024)
const rightBuf = new Float32Array(1024)

function dbToLinear(db: number): number {
  if (db <= -60) return 0
  return Math.pow(10, db / 20)
}

function linearToDb(value: number): number {
  if (!Number.isFinite(value) || value <= 1e-6) return -60
  return Math.max(-60, Math.min(0, 20 * Math.log10(value)))
}

function meterPercent(db: number): number {
  return Math.max(0, Math.min(100, ((db + 60) / 60) * 100))
}

function formatDb(db: number): string {
  return db <= -59.5 ? '-∞ dB' : `${db.toFixed(1)} dB`
}

function resetPeaks(): void {
  leftHoldDb.value = -60
  rightHoldDb.value = -60
}

function createNoiseBuffer(ctx: AudioContext, kind: 'pink' | 'white'): AudioBuffer {
  const sampleRate = ctx.sampleRate
  const length = sampleRate * 4
  const buffer = ctx.createBuffer(1, length, sampleRate)
  const data = buffer.getChannelData(0)
  if (kind === 'white') {
    for (let i = 0; i < length; i++) {
      data[i] = (Math.random() * 2 - 1) * 0.65
    }
  } else {
    // Paul Kellet pink noise filter
    let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0
    for (let i = 0; i < length; i++) {
      const white = Math.random() * 2 - 1
      b0 = 0.99886 * b0 + white * 0.0555179
      b1 = 0.99332 * b1 + white * 0.0750759
      b2 = 0.96900 * b2 + white * 0.1538520
      b3 = 0.86650 * b3 + white * 0.3104856
      b4 = 0.55000 * b4 + white * 0.5329522
      b5 = -0.7616 * b5 - white * 0.0168980
      data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11
      b6 = white * 0.115926
    }
  }
  return buffer
}

function applyGains(smooth = true): void {
  if (!audioCtx || !gainLeft || !gainRight || !masterGain) return
  const now = audioCtx.currentTime
  const ramp = smooth ? 0.018 : 0.004
  const amp = dbToLinear(levelDb.value)
  const lFactor = channelMode.value === 'right' ? 0 : 1
  const rFactor = channelMode.value === 'left' ? 0 : channelMode.value === 'phase-invert' ? -1 : 1
  gainLeft.gain.cancelScheduledValues(now)
  gainRight.gain.cancelScheduledValues(now)
  gainLeft.gain.setTargetAtTime(lFactor, now, ramp)
  gainRight.gain.setTargetAtTime(rFactor, now, ramp)
  if (signal.value !== 'pulse-1k') {
    masterGain.gain.cancelScheduledValues(now)
    masterGain.gain.setTargetAtTime(amp, now, ramp)
  }
}

function updateMeters(): void {
  if (!running.value || !analyserLeft || !analyserRight) return
  analyserLeft.getFloatTimeDomainData(leftBuf)
  analyserRight.getFloatTimeDomainData(rightBuf)
  let lSum = 0, rSum = 0, lPeak = 0, rPeak = 0
  for (let i = 0; i < leftBuf.length; i++) {
    const lv = Math.abs(leftBuf[i]!)
    const rv = Math.abs(rightBuf[i]!)
    lSum += lv * lv
    rSum += rv * rv
    if (lv > lPeak) lPeak = lv
    if (rv > rPeak) rPeak = rv
  }
  const lRms = linearToDb(Math.sqrt(lSum / leftBuf.length))
  const rRms = linearToDb(Math.sqrt(rSum / rightBuf.length))
  const lPk = linearToDb(lPeak)
  const rPk = linearToDb(rPeak)
  leftRmsDb.value = lRms
  rightRmsDb.value = rRms
  leftPeakDb.value = lPk
  rightPeakDb.value = rPk
  if (lPk > leftHoldDb.value) leftHoldDb.value = lPk
  if (rPk > rightHoldDb.value) rightHoldDb.value = rPk
  rafId = requestAnimationFrame(updateMeters)
}

function stopSourceOnly(): void {
  if (pulseTimer) { clearInterval(pulseTimer); pulseTimer = null }
  if (activeSource) {
    try { activeSource.stop(); activeSource.disconnect() } catch { /* already stopped */ }
    activeSource = null
  }
}

function attachSource(): void {
  if (!audioCtx || !masterGain) return
  stopSourceOnly()
  if (signal.value === 'pink' || signal.value === 'white') {
    const src = audioCtx.createBufferSource()
    src.buffer = createNoiseBuffer(audioCtx, signal.value)
    src.loop = true
    src.connect(masterGain)
    src.start()
    activeSource = src
  } else {
    const osc = audioCtx.createOscillator()
    osc.type = 'sine'
    osc.frequency.value = signal.value === 'pulse-1k' ? 1000 : Number(signal.value)
    osc.connect(masterGain)
    osc.start()
    activeSource = osc
    if (signal.value === 'pulse-1k') {
      const triggerPulse = () => {
        if (!audioCtx || !masterGain || !running.value) return
        const now = audioCtx.currentTime
        const amp = dbToLinear(levelDb.value)
        masterGain.gain.cancelScheduledValues(now)
        masterGain.gain.setValueAtTime(0, now)
        masterGain.gain.linearRampToValueAtTime(amp, now + 0.01)
        masterGain.gain.setValueAtTime(amp, now + 0.16)
        masterGain.gain.linearRampToValueAtTime(0, now + 0.19)
      }
      triggerPulse()
      pulseTimer = setInterval(triggerPulse, 1000)
    }
  }
  applyGains(true)
}

async function applySinkDevice(ctx: AudioContext): Promise<void> {
  const sinkCtx = ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> }
  if (!selectedSinkId.value) throw new Error('请先选择校准输出设备。')
  if (!sinkCtx.setSinkId) {
    if (selectedSinkId.value !== 'default') throw new Error('此系统无法使用指定声卡。')
    return
  }
  const requested = selectedSinkId.value === 'default' ? '' : selectedSinkId.value
  await sinkCtx.setSinkId(requested)
  if ('sinkId' in ctx && ctx.sinkId !== requested) throw new Error('所选声卡未生效。')
}

let alive = true
let startGeneration = 0

async function startSignal(): Promise<void> {
  if (running.value || starting.value || !selectedSinkId.value) return
  starting.value = true
  const gen = ++startGeneration
  error.value = ''
  try {
    const playback = await window.musicBridge.getPlaybackState()
    if (gen !== startGeneration || !alive) return
    if (playback.state !== 'idle' && playback.state !== 'paused') {
      error.value = '请先暂停播放器，再开启校准信号。'
      return
    }
    if (!audioCtx) {
      const AudioCtor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      audioCtx = new AudioCtor()
      sinkSupported.value = typeof (audioCtx as AudioContext & { setSinkId?: unknown }).setSinkId === 'function'
      masterGain = audioCtx.createGain()
      masterGain.gain.value = 0
      gainLeft = audioCtx.createGain()
      gainRight = audioCtx.createGain()
      const merger = audioCtx.createChannelMerger(2)
      analyserLeft = audioCtx.createAnalyser()
      analyserRight = audioCtx.createAnalyser()
      analyserLeft.fftSize = 2048
      analyserRight.fftSize = 2048
      masterGain.connect(gainLeft)
      masterGain.connect(gainRight)
      gainLeft.connect(analyserLeft)
      gainRight.connect(analyserRight)
      analyserLeft.connect(merger, 0, 0)
      analyserRight.connect(merger, 0, 1)
      merger.connect(audioCtx.destination)
    }
    const ctx = audioCtx
    await applySinkDevice(ctx)
    if (!alive || gen !== startGeneration || audioCtx !== ctx) return
    if (ctx.state === 'suspended') await ctx.resume()
    if (!alive || gen !== startGeneration || audioCtx !== ctx) return
    running.value = true
    resetPeaks()
    attachSource()
    if (rafId !== null) cancelAnimationFrame(rafId)
    rafId = requestAnimationFrame(updateMeters)
  } catch {
    if (alive && gen === startGeneration) {
      error.value = '所选输出设备无法使用。请检查连接并重新选择声卡。'
      stopSignal()
    }
  } finally {
    if (gen === startGeneration) starting.value = false
  }
}

function stopSignal(): void {
  startGeneration++
  starting.value = false
  running.value = false
  if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null }
  if (audioCtx && masterGain) {
    const now = audioCtx.currentTime
    masterGain.gain.cancelScheduledValues(now)
    masterGain.gain.setTargetAtTime(0, now, 0.01)
  }
  stopSourceOnly()
  leftRmsDb.value = -60
  rightRmsDb.value = -60
  leftPeakDb.value = -60
  rightPeakDb.value = -60
}

async function refreshAudioDevices(): Promise<void> {
  try {
    if (!navigator.mediaDevices?.enumerateDevices) return
    const devices = await navigator.mediaDevices.enumerateDevices()
    outputDevices.value = devices
      .filter(device => device.kind === 'audiooutput')
      .map((device, index) => ({
        deviceId: device.deviceId,
        label: device.label || (device.deviceId === 'default' ? '系统默认输出设备' : `音频输出设备 ${index + 1}`),
      }))
    const proto = typeof AudioContext !== 'undefined' ? (AudioContext.prototype as unknown as { setSinkId?: unknown }) : undefined
    sinkSupported.value = typeof proto?.setSinkId === 'function'
  } catch {
    outputDevices.value = []
  }
}

watch(signal, () => {
  if (running.value) attachSource()
})
watch([levelDb, channelMode], () => {
  if (running.value) applyGains(true)
})
function devicesChanged(): void {
  if (running.value || starting.value) {
    stopSignal()
    error.value = '音频设备已变化，校准已停止。请重新确认输出。'
  }
  selectedSinkId.value = ''
  void refreshAudioDevices()
}
onMounted(() => {
  unsubscribePlayback = window.musicBridge.onCoreEvent(event => {
    if ((running.value || starting.value) && event.event === 'playback.changed' &&
        !['idle', 'paused'].includes(event.payload.state.state)) {
      stopSignal()
      error.value = '播放器已开始输出，校准信号已停止。'
    }
  })
  void refreshAudioDevices()
  navigator.mediaDevices?.addEventListener('devicechange', devicesChanged)
})
onBeforeUnmount(() => {
  navigator.mediaDevices?.removeEventListener('devicechange', devicesChanged)
  alive = false
  unsubscribePlayback?.()
  stopSignal()
  if (audioCtx) {
    void audioCtx.close().catch(() => {})
    audioCtx = null
  }
})
</script>

<template>
  <section class="cal-panel" data-testid="recording-calibration-panel" aria-labelledby="cal-panel-title">
    <header class="cal-header">
      <div>
        <h4 id="cal-panel-title">校准卡座电平</h4>
        <p class="cal-sub">选择连接卡座的声卡，与卡座的输入电平表对照调整。</p>
      </div>
      <div class="cal-power">
        <button
          type="button"
          class="cal-toggle"
          :disabled="!selectedSinkId || starting"
          :class="{ 'is-live': running }"
          @click="running ? stopSignal() : startSignal()"
        >
          {{ starting ? '正在连接声卡…' : running ? '停止信号输出' : '开启测试信号' }}
        </button>
      </div>
    </header>

    <div class="cal-grid">
      <div class="cal-controls">
        <label class="cal-field">
          <span>测试信号类型</span>
          <select v-model="signal">
            <option v-for="opt in signalOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
          <small>{{ currentHint }}</small>
        </label>

        <label class="cal-field">
          <span>声道与相位模式</span>
          <select v-model="channelMode">
            <option v-for="opt in channelOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
          </select>
        </label>

        <div class="cal-field">
          <span>输出电平：<strong>{{ levelDb.toFixed(1) }} dBFS</strong></span>
          <div class="cal-presets">
            <button
              v-for="preset in levelPresets"
              :key="preset"
              type="button"
              class="cal-chip"
              :class="{ 'is-active': Math.abs(levelDb - preset) < 0.01 }"
              @click="levelDb = preset"
            >
              {{ preset }} dB
            </button>
          </div>
          <input v-model.number="levelDb" type="range" min="-40" max="0" step="0.5" aria-label="输出电平精细调节">
        </div>

        <label class="cal-field">
          <span>校准输出声卡</span>
          <div class="cal-device-row">
            <select v-model="selectedSinkId" :disabled="running || starting">
              <option disabled value="">选择要校准的输出</option>
              <option value="default">系统默认输出</option>
              <option v-for="dev in outputDevices.filter(device => sinkSupported && device.deviceId && device.deviceId !== 'default')" :key="dev.deviceId" :value="dev.deviceId">{{ dev.label }}</option>
            </select>
            <button type="button" class="cal-refresh" @click="refreshAudioDevices">刷新</button>
          </div>
        </label>
      </div>

      <div class="cal-meters" aria-label="实时双声道电平表">
        <div class="cal-meters-head">
          <strong>生成信号电平（dBFS）</strong>
          <button type="button" class="cal-reset" @click="resetPeaks">清除峰值保持</button>
        </div>

        <div class="cal-meter-row">
          <span class="cal-ch">L</span>
          <div class="cal-bar-track">
            <div class="cal-bar-rms" :style="{ width: meterPercent(leftRmsDb) + '%' }" />
            <div class="cal-bar-peak" :style="{ left: meterPercent(leftHoldDb) + '%' }" />
          </div>
          <span class="cal-readout">{{ formatDb(leftPeakDb) }} <small>峰值 {{ formatDb(leftHoldDb) }}</small></span>
        </div>

        <div class="cal-meter-row">
          <span class="cal-ch">R</span>
          <div class="cal-bar-track">
            <div class="cal-bar-rms" :style="{ width: meterPercent(rightRmsDb) + '%' }" />
            <div class="cal-bar-peak" :style="{ left: meterPercent(rightHoldDb) + '%' }" />
          </div>
          <span class="cal-readout">{{ formatDb(rightPeakDb) }} <small>峰值 {{ formatDb(rightHoldDb) }}</small></span>
        </div>

        <div class="cal-scale" aria-hidden="true">
          <span>-60</span><span>-40</span><span>-20</span><span>-12</span><span>-6</span><span>0 dB</span>
        </div>

        <p class="cal-tip">
          <strong v-if="running" class="is-on">正在输出：{{ signalOptions.find(s => s.value === signal)?.label }} @ {{ levelDb.toFixed(1) }} dBFS</strong>
          <span v-else>待机中。建议先以 -20 dBFS / 400 Hz 试探卡座输入表头，再切至 -10 dBFS 或 0 dBFS 精调。</span>
        </p>
      </div>
    </div>

    <p v-if="error" class="cal-error" role="alert">{{ error }}</p>
  </section>
</template>

<style scoped>
.cal-panel{box-sizing:border-box;padding:18px;border:1px solid var(--mb-glass-border);border-radius:12px;background:var(--mb-glass-clear);color:var(--mb-text-primary);margin:14px 0}
.cal-header{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;flex-wrap:wrap;margin-bottom:16px}
.cal-kicker{margin:0 0 4px;font-size:11px;font-weight:700;letter-spacing:.08em;color:var(--mb-accent)}
.cal-header h4{margin:0;font-size:17px}
.cal-sub{margin:4px 0 0;font-size:12px;color:var(--mb-text-secondary);line-height:1.6}
.cal-toggle{min-height:42px;padding:8px 18px;border-radius:10px;border:1px solid var(--mb-accent);background:var(--mb-accent);color:var(--mb-on-accent, #fff);font-weight:650;cursor:pointer}
.cal-toggle.is-live{background:#c63737;border-color:#c63737;color:#fff}
.cal-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}
.cal-controls{display:grid;gap:12px}
.cal-field{display:grid;gap:6px;font-size:13px}
.cal-field small{font-size:11px;color:var(--mb-text-secondary)}
.cal-field select{min-height:38px;padding:6px 10px;border-radius:8px;border:1px solid var(--mb-glass-border);background:var(--mb-bg-base);color:var(--mb-text-primary);font:inherit}
.cal-presets{display:flex;flex-wrap:wrap;gap:6px}
.cal-chip{min-height:30px;padding:4px 9px;border-radius:7px;border:1px solid var(--mb-glass-border);background:var(--mb-bg-base);color:var(--mb-text-primary);font-size:12px;cursor:pointer}
.cal-chip.is-active{border-color:var(--mb-accent);background:var(--mb-accent-soft, rgba(39,116,73,.16));color:var(--mb-accent);font-weight:650}
.cal-device-row{display:flex;gap:8px}
.cal-device-row select{flex:1;min-width:0}
.cal-refresh,.cal-reset{min-height:32px;padding:4px 10px;border-radius:7px;border:1px solid var(--mb-glass-border);background:var(--mb-bg-base);color:var(--mb-text-primary);font-size:12px;cursor:pointer}
.cal-meters{display:flex;flex-direction:column;gap:12px;padding:14px;border:1px solid var(--mb-glass-border);border-radius:10px;background:var(--mb-bg-base)}
.cal-meters-head{display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:13px}
.cal-meter-row{display:grid;grid-template-columns:22px minmax(0,1fr) 132px;align-items:center;gap:10px}
.cal-ch{font-weight:700;font-size:12px;color:var(--mb-accent)}
.cal-bar-track{position:relative;height:14px;border-radius:7px;background:rgba(128,128,128,.18);overflow:hidden}
.cal-bar-rms{height:100%;background:linear-gradient(90deg,#2e9b5c 0%,#86c232 68%,#e5a00d 85%,#d93838 100%);transition:width 45ms linear}
.cal-bar-peak{position:absolute;top:0;bottom:0;width:2px;background:#fff;box-shadow:0 0 4px rgba(0,0,0,.6)}
.cal-readout{font-size:11px;font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap}
.cal-readout small{display:block;color:var(--mb-text-secondary);font-size:10px}
.cal-scale{display:flex;justify-content:space-between;padding:0 140px 0 32px;font-size:10px;color:var(--mb-text-secondary);font-variant-numeric:tabular-nums}
.cal-tip{margin:auto 0 0;font-size:12px;color:var(--mb-text-secondary);line-height:1.55}
.cal-tip .is-on{color:var(--mb-accent)}
.cal-error{margin:10px 0 0;color:#d93838;font-size:12px}
@media(max-width:780px){.cal-grid{grid-template-columns:1fr}.cal-scale{padding-right:0}}
</style>
