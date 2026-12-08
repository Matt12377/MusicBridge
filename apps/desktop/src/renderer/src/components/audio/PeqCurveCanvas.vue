<script setup lang="ts">
import { computed, ref } from 'vue';
import type { AudioDspConfig, AudioPeqBand } from '@music-bridge/contracts';
import { evaluateBandCurveDb, evaluateTotalCurveDb } from '../../composables/useAudioEngine.js';

const props = defineProps<{
  config: AudioDspConfig;
  selectedBandIndex: number;
  sampleRateHz?: number;
}>();

const emit = defineEmits<{
  'select-band': [index: number];
  'update-band': [index: number, patch: Partial<AudioPeqBand>];
  flush: [];
}>();

const gradientId = `mb-peq-fill-${Math.random().toString(36).slice(2, 9)}`;
const peqInteractive = computed(() => !props.config.output.pureDirect && props.config.peq.enabled);

const SVG_W = 680;
const SVG_H = 216;
const PAD_L = 38;
const PAD_R = 14;
const PAD_T = 16;
const PAD_B = 26;
const PLOT_W = SVG_W - PAD_L - PAD_R;
const PLOT_H = SVG_H - PAD_T - PAD_B;
const MIN_FREQ = 20;
const MAX_FREQ = 20000;
const MIN_DB = -15;
const MAX_DB = 15;

const LOG_MIN = Math.log10(MIN_FREQ);
const LOG_MAX = Math.log10(MAX_FREQ);

const FREQ_GRID = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000] as const;
const DB_GRID = [12, 6, 0, -6, -12] as const;

const SAMPLE_FREQS: readonly number[] = Array.from({ length: 220 }, (_, i) => {
  const t = i / 219;
  return Math.pow(10, LOG_MIN + t * (LOG_MAX - LOG_MIN));
});

function freqToX(freqHz: number): number {
  const clamped = Math.max(MIN_FREQ, Math.min(MAX_FREQ, freqHz));
  const t = (Math.log10(clamped) - LOG_MIN) / (LOG_MAX - LOG_MIN);
  return PAD_L + t * PLOT_W;
}

function xToFreq(x: number): number {
  const t = Math.max(0, Math.min(1, (x - PAD_L) / PLOT_W));
  return Math.round(Math.pow(10, LOG_MIN + t * (LOG_MAX - LOG_MIN)));
}

function dbToY(db: number): number {
  const clamped = Math.max(MIN_DB, Math.min(MAX_DB, db));
  const t = (MAX_DB - clamped) / (MAX_DB - MIN_DB);
  return PAD_T + t * PLOT_H;
}

function yToDb(y: number): number {
  const t = Math.max(0, Math.min(1, (y - PAD_T) / PLOT_H));
  const raw = MAX_DB - t * (MAX_DB - MIN_DB);
  return Math.round(Math.max(-12, Math.min(12, raw)) * 10) / 10;
}

function formatFreqLabel(hz: number): string {
  return hz >= 1000 ? `${hz / 1000}k` : String(hz);
}

function pointsToLinePath(valuesDb: readonly number[]): string {
  return SAMPLE_FREQS.map((f, i) => {
    const cmd = i === 0 ? 'M' : 'L';
    return `${cmd}${freqToX(f).toFixed(1)},${dbToY(valuesDb[i] ?? 0).toFixed(1)}`;
  }).join(' ');
}

function pointsToAreaPath(valuesDb: readonly number[]): string {
  const zeroY = dbToY(0).toFixed(1);
  const startX = freqToX(SAMPLE_FREQS[0]!).toFixed(1);
  const endX = freqToX(SAMPLE_FREQS[SAMPLE_FREQS.length - 1]!).toFixed(1);
  return `${pointsToLinePath(valuesDb)} L${endX},${zeroY} L${startX},${zeroY} Z`;
}

const activeRate = computed(() => Math.max(44100, props.sampleRateHz || 96000));

const curves = computed(() => evaluateTotalCurveDb(props.config, SAMPLE_FREQS, activeRate.value));
const totalLinePath = computed(() => pointsToLinePath(curves.value.totalDb));
const totalAreaPath = computed(() => pointsToAreaPath(curves.value.totalDb));
const loudnessLinePath = computed(() => pointsToLinePath(curves.value.loudnessDb));
const hasLoudnessContribution = computed(() => curves.value.loudnessDb.some((v) => Math.abs(v) > 0.05));

const selectedBandCurvePath = computed(() => {
  const band = props.config.peq.bands[props.selectedBandIndex];
  if (!band || !band.enabled || props.config.output.pureDirect || !props.config.peq.enabled) return '';
  return pointsToAreaPath(evaluateBandCurveDb(band, SAMPLE_FREQS, activeRate.value));
});

const svgRef = ref<SVGSVGElement | null>(null);
const draggingIndex = ref<number | null>(null);

function clientToSvg(event: PointerEvent): { x: number; y: number } {
  const el = svgRef.value;
  if (!el) return { x: PAD_L, y: dbToY(0) };
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return { x: PAD_L, y: dbToY(0) };
  return {
    x: ((event.clientX - rect.left) / rect.width) * SVG_W,
    y: ((event.clientY - rect.top) / rect.height) * SVG_H,
  };
}

function onNodePointerDown(index: number, event: PointerEvent): void {
  if (!peqInteractive.value) return;
  event.preventDefault();
  emit('select-band', index);
  draggingIndex.value = index;
  const target = event.currentTarget as SVGGElement | null;
  target?.setPointerCapture?.(event.pointerId);
}

function onPointerMove(event: PointerEvent): void {
  if (draggingIndex.value === null || !peqInteractive.value) return;
  const { x, y } = clientToSvg(event);
  const band = props.config.peq.bands[draggingIndex.value];
  if (!band) return;
  const freq = xToFreq(x);
  const gain = band.type === 'low_pass' || band.type === 'high_pass' ? band.gainDb : yToDb(y);
  emit('update-band', draggingIndex.value, {
    frequencyHz: Math.max(20, Math.min(20000, freq)),
    gainDb: gain,
    enabled: true,
  });
}

function onPointerUp(): void {
  if (draggingIndex.value !== null) {
    draggingIndex.value = null;
    emit('flush');
  }
}

function onNodeWheel(index: number, event: WheelEvent): void {
  if (!peqInteractive.value) return;
  const band = props.config.peq.bands[index];
  if (!band) return;
  event.preventDefault();
  emit('select-band', index);
  const delta = event.deltaY < 0 ? 1.12 : 1 / 1.12;
  const nextQ = Math.round(Math.max(0.2, Math.min(12, band.q * delta)) * 100) / 100;
  emit('update-band', index, { q: nextQ });
}

function onNodeDoubleClick(index: number): void {
  if (!peqInteractive.value) return;
  emit('select-band', index);
  emit('update-band', index, { gainDb: 0 });
  emit('flush');
}
</script>

<template>
  <div class="peq-canvas-shell" :class="{ 'is-bypassed': config.output.pureDirect }">
    <svg
      ref="svgRef"
      class="peq-svg"
      :viewBox="`0 0 ${SVG_W} ${SVG_H}`"
      role="img"
      aria-label="10段参数均衡器与等响度频率响应曲线"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerUp"
    >
      <defs>
        <linearGradient :id="gradientId" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="var(--mb-accent)" stop-opacity="0.28" />
          <stop offset="100%" stop-color="var(--mb-accent)" stop-opacity="0.02" />
        </linearGradient>
      </defs>

      <!-- Vertical log-frequency grid -->
      <g class="peq-grid">
        <line
          v-for="hz in FREQ_GRID"
          :key="'v-' + hz"
          :x1="freqToX(hz)"
          :y1="PAD_T"
          :x2="freqToX(hz)"
          :y2="PAD_T + PLOT_H"
          class="peq-grid-line"
        />
        <text
          v-for="hz in FREQ_GRID"
          :key="'vl-' + hz"
          :x="freqToX(hz)"
          :y="SVG_H - 7"
          text-anchor="middle"
          class="peq-axis-label"
        >
          {{ formatFreqLabel(hz) }}
        </text>
      </g>

      <!-- Horizontal dB grid -->
      <g class="peq-grid">
        <line
          v-for="db in DB_GRID"
          :key="'h-' + db"
          :x1="PAD_L"
          :y1="dbToY(db)"
          :x2="PAD_L + PLOT_W"
          :y2="dbToY(db)"
          :class="db === 0 ? 'peq-zero-line' : 'peq-grid-line'"
        />
        <text
          v-for="db in DB_GRID"
          :key="'hl-' + db"
          :x="PAD_L - 7"
          :y="dbToY(db) + 3.5"
          text-anchor="end"
          class="peq-axis-label"
        >
          {{ db > 0 ? `+${db}` : db }}
        </text>
      </g>

      <!-- Selected band individual contribution fill -->
      <path
        v-if="selectedBandCurvePath"
        :d="selectedBandCurvePath"
        class="peq-selected-band-fill"
      />

      <!-- Combined total fill + stroke -->
      <path :d="totalAreaPath" :fill="`url(#${gradientId})`" />

      <!-- Loudness contribution dashed curve -->
      <path
        v-if="hasLoudnessContribution && !config.output.pureDirect"
        :d="loudnessLinePath"
        class="peq-loudness-curve"
      />

      <!-- Combined response line -->
      <path :d="totalLinePath" class="peq-total-curve" />

      <!-- Draggable PEQ band handles -->
      <g
        v-for="(band, index) in config.peq.bands"
        :key="band.id"
        class="peq-node"
        :class="{
          'is-selected': index === selectedBandIndex,
          'is-disabled': !band.enabled || !config.peq.enabled || config.output.pureDirect,
          'is-dragging': draggingIndex === index,
        }"
        :transform="`translate(${freqToX(band.frequencyHz).toFixed(1)}, ${dbToY(band.type === 'low_pass' || band.type === 'high_pass' ? 0 : band.gainDb).toFixed(1)})`"
        @pointerdown="onNodePointerDown(index, $event)"
        @wheel="onNodeWheel(index, $event)"
        @dblclick="onNodeDoubleClick(index)"
      >
        <circle class="peq-node-hit" r="14" />
        <circle class="peq-node-ring" :r="index === selectedBandIndex ? 10.5 : 8.5" />
        <text class="peq-node-index" y="3.2" text-anchor="middle">{{ index + 1 }}</text>
      </g>
    </svg>

    <div class="peq-canvas-legend">
      <span class="peq-legend-item">
        <i class="legend-swatch is-total"></i>
        总频响 (64-bit)
      </span>
      <span v-if="hasLoudnessContribution && !config.output.pureDirect" class="peq-legend-item">
        <i class="legend-swatch is-loudness"></i>
        等响度补偿
      </span>
      <span class="peq-canvas-hint">拖拽节点调频点与增益 · 滚轮调 Q 值 · 双击归零</span>
    </div>

    <div v-if="config.output.pureDirect" class="peq-bypass-badge">
      Pure Direct 纯直通旁路 · 零 DSP 处理
    </div>
  </div>
</template>

<style scoped>
.peq-canvas-shell {
  position: relative;
  border-radius: 14px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-clear);
  padding: 10px 10px 8px;
  overflow: hidden;
  user-select: none;
}

.peq-canvas-shell.is-bypassed .peq-total-curve {
  opacity: 0.35;
}

.peq-svg {
  display: block;
  width: 100%;
  height: auto;
  touch-action: none;
}

.peq-grid-line {
  stroke: var(--mb-divider);
  stroke-width: 1;
}

.peq-zero-line {
  stroke: var(--mb-text-tertiary);
  stroke-opacity: 0.45;
  stroke-width: 1.1;
  stroke-dasharray: 4 3;
}

.peq-axis-label {
  fill: var(--mb-text-secondary);
  font-size: 9.5px;
  font-variant-numeric: tabular-nums;
}

.peq-selected-band-fill {
  fill: var(--mb-accent);
  fill-opacity: 0.14;
}

.peq-loudness-curve {
  fill: none;
  stroke: var(--mb-loudness-curve, #d9932e);
  stroke-width: 1.6;
  stroke-dasharray: 5 3;
  stroke-linecap: round;
  opacity: 0.9;
}

.peq-total-curve {
  fill: none;
  stroke: var(--mb-accent);
  stroke-width: 2.3;
  stroke-linecap: round;
  stroke-linejoin: round;
  transition: opacity 160ms ease-out;
}

.peq-node {
  cursor: grab;
}

.peq-node.is-dragging {
  cursor: grabbing;
}

.peq-node-hit {
  fill: transparent;
}

.peq-node-ring {
  fill: var(--mb-glass-strong);
  stroke: var(--mb-accent);
  stroke-width: 2;
  transition: stroke-width 140ms ease-out, fill 140ms ease-out;
}

.peq-node.is-selected .peq-node-ring {
  fill: var(--mb-accent);
  stroke: var(--mb-on-accent);
  stroke-width: 2;
}

.peq-node.is-disabled .peq-node-ring {
  opacity: 0.42;
  stroke: var(--mb-text-tertiary);
}

.peq-node-index {
  fill: var(--mb-text-primary);
  font-size: 9px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
}

.peq-node.is-selected .peq-node-index {
  fill: var(--mb-on-accent);
}

.peq-canvas-legend {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 12px;
  margin-top: 6px;
  padding: 0 4px;
  font-size: 11px;
  color: var(--mb-text-secondary);
}

.peq-legend-item {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.legend-swatch {
  display: inline-block;
  width: 12px;
  height: 2.5px;
  border-radius: 2px;
}

.legend-swatch.is-total {
  background: var(--mb-accent);
}

.legend-swatch.is-loudness {
  background: var(--mb-loudness-curve, #d9932e);
}

.peq-canvas-hint {
  margin-left: auto;
  font-size: 10.5px;
  opacity: 0.8;
}

.peq-bypass-badge {
  position: absolute;
  top: 12px;
  right: 14px;
  padding: 4px 10px;
  border-radius: 999px;
  background: var(--mb-glass-strong);
  border: 1px solid var(--mb-glass-border);
  font-size: 11px;
  font-weight: 600;
  color: var(--mb-text-primary);
}
</style>
