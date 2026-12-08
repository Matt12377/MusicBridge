<script setup lang="ts">
import { computed } from 'vue';
import type { AudioEngineTelemetry, PublicRoonZone } from '@music-bridge/contracts';

const props = defineProps<{
  telemetry: AudioEngineTelemetry;
  pureDirect: boolean;
  selectedZone?: PublicRoonZone;
  recordingPureDirectLocked?: boolean;
}>();

const isRoonZoneSelected = computed(() => {
  const id = props.selectedZone?.zoneId;
  return Boolean(id && !id.startsWith('mousa-dac:') && !id.startsWith('mousa-upnp:'));
});

const emit = defineEmits<{
  'reset-clips': [];
}>();

function meterPercent(dbfs: number): number {
  if (!Number.isFinite(dbfs) || dbfs <= -72) return 0;
  const clamped = Math.max(-72, Math.min(0, dbfs));
  return Math.round(((clamped + 72) / 72) * 100);
}

function formatDb(dbfs: number): string {
  if (!Number.isFinite(dbfs) || dbfs <= -90) return '-∞';
  return `${dbfs >= 0 ? '+' : ''}${dbfs.toFixed(1)}`;
}

const leftPct = computed(() => meterPercent(props.telemetry.peakDbLeft));
const rightPct = computed(() => meterPercent(props.telemetry.peakDbRight));
const hasClipping = computed(() => props.telemetry.clippedSamples > 0);

const backendLabel = computed(() => {
  switch (props.telemetry.backend) {
    case 'coreaudio':
      return 'CoreAudio 直出';
    case 'upnp':
      return 'UPnP 网播';
    case 'roon':
      return 'Roon 链路';
    default:
      return '待机';
  }
});

const rateSummary = computed(() => {
  if (!props.telemetry.outputSampleRateHz) return '空闲';
  const khz = (props.telemetry.outputSampleRateHz / 1000).toFixed(props.telemetry.outputSampleRateHz % 1000 === 0 ? 0 : 1);
  return props.telemetry.outputFormat ? `${khz} kHz · ${props.telemetry.outputFormat}` : `${khz} kHz`;
});
</script>

<template>
  <section class="signal-path-card" aria-label="实时信号链路与峰值监控">
    <div class="signal-path-top">
      <div class="signal-path-title">
        <span
          class="signal-dot"
          :class="{
            'is-pure': pureDirect && telemetry.backend !== 'idle',
            'is-enhanced': !pureDirect && telemetry.backend !== 'idle',
            'is-idle': telemetry.backend === 'idle',
          }"
        ></span>
        <strong>信号链路</strong>
        <span class="signal-badge">{{ backendLabel }}</span>
        <span class="signal-rate">{{ rateSummary }}</span>
        <span v-if="recordingPureDirectLocked" class="signal-chip is-warning">录音保护 · Pure Direct 锁定</span>
        <span v-if="telemetry.exclusiveActive" class="signal-chip">独占 Hog</span>
        <span v-if="telemetry.integerModeActive" class="signal-chip">Integer</span>
        <span v-if="telemetry.dopActive" class="signal-chip is-dsd">DoP DSD</span>
      </div>

      <div class="signal-telemetry-right">
        <span v-if="telemetry.appliedHeadroomDb < -0.05" class="signal-headroom">
          余量 {{ telemetry.appliedHeadroomDb.toFixed(1) }} dB
        </span>
        <span v-if="Math.abs(telemetry.appliedLevelingDb) > 0.05" class="signal-headroom">
          响度 {{ telemetry.appliedLevelingDb > 0 ? '+' : '' }}{{ telemetry.appliedLevelingDb.toFixed(1) }} dB
        </span>
        <button
          v-if="hasClipping"
          type="button"
          class="clip-alert-btn"
          title="点击清零削波计数"
          @click="emit('reset-clips')"
        >
          削波 {{ telemetry.clippedSamples }} · 清零
        </button>
      </div>
    </div>

    <div v-if="telemetry.stages.length" class="signal-stages">
      <template v-for="(stage, idx) in telemetry.stages" :key="stage.id">
        <span class="signal-stage" :class="'is-' + stage.quality">
          <b>{{ stage.label }}</b>
          <small>{{ stage.detail }}</small>
        </span>
        <span v-if="idx < telemetry.stages.length - 1" class="signal-arrow" aria-hidden="true">→</span>
      </template>
    </div>
    <p v-else-if="isRoonZoneSelected" class="signal-empty">
      当前选中 Roon 播放设备（{{ selectedZone?.displayName }}）：音频由 Roon Core 链路直通处理。如需启用 Mousa 64-bit PEQ / 等响度 / 房间卷积，请在下方或播放设备中切换至本机 CoreAudio DAC（如 RME ADI-2/4 Pro SE）或 UPnP 网播设备（如 Aurender N200）。
    </p>
    <p v-else class="signal-empty">
      选择本机 CoreAudio DAC（如 RME ADI-2/4 Pro SE）或 UPnP 网播设备（如 Aurender N200）开始播放后，此处将透明展示每一级 64-bit 信号链路。
    </p>

    <div class="peak-meters" aria-label="实时双声道数字峰值">
      <div class="meter-row">
        <span class="meter-ch">L</span>
        <div class="meter-track">
          <div class="meter-fill" :class="{ 'is-hot': telemetry.peakDbLeft > -1.0 }" :style="{ width: leftPct + '%' }"></div>
        </div>
        <span class="meter-val">{{ formatDb(telemetry.peakDbLeft) }} dBFS</span>
      </div>
      <div class="meter-row">
        <span class="meter-ch">R</span>
        <div class="meter-track">
          <div class="meter-fill" :class="{ 'is-hot': telemetry.peakDbRight > -1.0 }" :style="{ width: rightPct + '%' }"></div>
        </div>
        <span class="meter-val">{{ formatDb(telemetry.peakDbRight) }} dBFS</span>
      </div>
    </div>
  </section>
</template>

<style scoped>
.signal-path-card {
  border-radius: 14px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-clear);
  padding: 11px 13px;
  display: grid;
  gap: 9px;
}

.signal-path-top {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.signal-path-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  color: var(--mb-text-primary);
}

.signal-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  flex: 0 0 auto;
}

.signal-dot.is-pure {
  background: #2ab673;
  box-shadow: 0 0 8px rgba(42, 182, 115, 0.55);
}

.signal-dot.is-enhanced {
  background: #3b82f6;
  box-shadow: 0 0 8px rgba(59, 130, 246, 0.55);
}

.signal-dot.is-idle {
  background: var(--mb-text-tertiary);
  opacity: 0.55;
}

.signal-badge,
.signal-rate,
.signal-chip,
.signal-headroom {
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  padding: 2px 7px;
  border-radius: 999px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-regular);
  color: var(--mb-text-secondary);
}

.signal-chip.is-dsd {
  border-color: var(--mb-accent);
  color: var(--mb-accent);
}

.signal-chip.is-warning {
  border-color: rgba(230, 155, 40, 0.55);
  color: var(--mb-warning, #f59e0b);
  background: rgba(230, 155, 40, 0.12);
}

.signal-telemetry-right {
  display: flex;
  align-items: center;
  gap: 6px;
}

.clip-alert-btn {
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid var(--mb-danger);
  background: rgba(235, 64, 92, 0.14);
  color: var(--mb-danger);
  font-size: 11px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: transform 140ms cubic-bezier(0.23, 1, 0.32, 1);
}

.clip-alert-btn:active {
  transform: scale(0.96);
}

.signal-stages {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 5px;
}

.signal-stage {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
  padding: 3px 8px;
  border-radius: 8px;
  background: var(--mb-glass-regular);
  border: 1px solid var(--mb-glass-border);
  font-size: 11px;
}

.signal-stage b {
  font-weight: 600;
  color: var(--mb-text-primary);
}

.signal-stage small {
  color: var(--mb-text-secondary);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}

.signal-stage.is-lossless {
  border-color: rgba(42, 182, 115, 0.35);
}

.signal-stage.is-enhanced {
  border-color: rgba(59, 130, 246, 0.35);
}

.signal-stage.is-warning {
  border-color: rgba(230, 155, 40, 0.45);
}

.signal-arrow {
  color: var(--mb-text-tertiary);
  font-size: 11px;
}

.signal-empty {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--mb-text-secondary);
}

.peak-meters {
  display: grid;
  gap: 4px;
}

.meter-row {
  display: grid;
  grid-template-columns: 14px minmax(0, 1fr) 62px;
  align-items: center;
  gap: 8px;
}

.meter-ch,
.meter-val {
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
  color: var(--mb-text-secondary);
}

.meter-val {
  text-align: right;
}

.meter-track {
  height: 5px;
  border-radius: 999px;
  background: var(--mb-divider);
  overflow: hidden;
}

.meter-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #2ab673 0%, #63b549 65%, #e5a632 88%, #e54865 100%);
  transition: width 75ms linear;
}

.meter-fill.is-hot {
  background: #e54865;
}
</style>
