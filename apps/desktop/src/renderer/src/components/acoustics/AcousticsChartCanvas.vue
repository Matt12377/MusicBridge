<script setup lang="ts">
import { computed, ref } from 'vue';
import type {
  AcousticsAnalysisResult,
  AcousticsCorrectionCandidate,
  AcousticsReverificationReport,
} from '@music-bridge/contracts';

type ChartTab = 'fr' | 'ir' | 'phase' | 'waterfall';

const props = defineProps<{
  analysis: AcousticsAnalysisResult | null;
  allAnalyses?: readonly AcousticsAnalysisResult[];
  candidate?: AcousticsCorrectionCandidate | null;
  reverification?: AcousticsReverificationReport | null;
}>();

const activeTab = ref<ChartTab>('fr');
const showLeft = ref(true);
const showRight = ref(true);
const showSum = ref(true);
const showTarget = ref(true);
const showPredicted = ref(true);
const showReverified = ref(true);

const SVG_W = 760;
const SVG_H = 290;
const PAD_L = 46;
const PAD_R = 18;
const PAD_T = 18;
const PAD_B = 30;
const PLOT_W = SVG_W - PAD_L - PAD_R;
const PLOT_H = SVG_H - PAD_T - PAD_B;

const MIN_FREQ = 20;
const MAX_FREQ = 20000;
const FREQ_GRID = [20, 30, 50, 80, 100, 200, 500, 1000, 2000, 5000, 10000, 20000] as const;

const hoverSvgX = ref<number | null>(null);
const svgRef = ref<SVGSVGElement | null>(null);

function freqToX(hz: number, minHz = MIN_FREQ, maxHz = MAX_FREQ): number {
  const clamped = Math.max(minHz, Math.min(maxHz, hz));
  const t = (Math.log10(clamped) - Math.log10(minHz)) / (Math.log10(maxHz) - Math.log10(minHz));
  return PAD_L + t * PLOT_W;
}

function xToFreq(x: number, minHz = MIN_FREQ, maxHz = MAX_FREQ): number {
  const t = Math.max(0, Math.min(1, (x - PAD_L) / PLOT_W));
  return Math.pow(10, Math.log10(minHz) + t * (Math.log10(maxHz) - Math.log10(minHz)));
}

const leftAnalysis = computed(() => {
  const list = props.allAnalyses ?? (props.analysis ? [props.analysis] : []);
  return [...list].reverse().find((a) => a.channel === 'left') ?? null;
});
const rightAnalysis = computed(() => {
  const list = props.allAnalyses ?? (props.analysis ? [props.analysis] : []);
  return [...list].reverse().find((a) => a.channel === 'right') ?? null;
});

const baselineFreqs = computed(() =>
  props.candidate?.preview.freqGridHz ?? props.analysis?.freqGridHz ?? [],
);
const baselineLeftDb = computed(() =>
  props.candidate?.preview.baselineLeftDb ?? leftAnalysis.value?.magnitudeDb ?? [],
);
const baselineRightDb = computed(() =>
  props.candidate?.preview.baselineRightDb ?? rightAnalysis.value?.magnitudeDb ?? [],
);
const baselineSumDb = computed(() =>
  props.candidate?.preview.baselineSumDb ?? props.analysis?.magnitudeDb ?? [],
);

const dbRange = computed(() => {
  const values: number[] = [
    ...baselineLeftDb.value,
    ...baselineRightDb.value,
    ...baselineSumDb.value,
  ];
  if (props.candidate) {
    values.push(...props.candidate.preview.predictedSumDb);
  }
  if (props.reverification) {
    values.push(...props.reverification.measuredSumDb);
  }
  const finite = values.filter((v) => Number.isFinite(v));
  if (!finite.length) return { min: -24, max: 18 };
  const lo = Math.floor((Math.min(...finite) - 4) / 6) * 6;
  const hi = Math.ceil((Math.max(...finite) + 4) / 6) * 6;
  return { min: Math.max(-48, Math.min(-18, lo)), max: Math.min(36, Math.max(12, hi)) };
});

const dbGridTicks = computed(() => {
  const { min, max } = dbRange.value;
  const span = max - min;
  const step = span > 42 ? 12 : 6;
  const ticks: number[] = [];
  for (let v = Math.ceil(min / step) * step; v <= max; v += step) {
    ticks.push(v);
  }
  return ticks;
});

function dbToY(db: number): number {
  const { min, max } = dbRange.value;
  const clamped = Math.max(min, Math.min(max, db));
  const t = (max - clamped) / Math.max(1, max - min);
  return PAD_T + t * PLOT_H;
}

function buildFreqPath(freqs: readonly number[], vals: readonly number[], minHz = MIN_FREQ, maxHz = MAX_FREQ): string {
  const n = Math.min(freqs.length, vals.length);
  const parts: string[] = [];
  for (let i = 0; i < n; i++) {
    const f = freqs[i]!;
    const v = vals[i]!;
    if (!Number.isFinite(f) || !Number.isFinite(v) || f < minHz || f > maxHz) continue;
    parts.push(`${parts.length === 0 ? 'M' : 'L'}${freqToX(f, minHz, maxHz).toFixed(1)},${dbToY(v).toFixed(1)}`);
  }
  return parts.join(' ');
}

function interpolateAt(freqs: readonly number[], vals: readonly number[], targetHz: number): number | null {
  const n = Math.min(freqs.length, vals.length);
  if (n === 0) return null;
  if (targetHz <= freqs[0]!) return vals[0]!;
  if (targetHz >= freqs[n - 1]!) return vals[n - 1]!;
  for (let i = 1; i < n; i++) {
    const f0 = freqs[i - 1]!;
    const f1 = freqs[i]!;
    if (targetHz >= f0 && targetHz <= f1) {
      const denom = Math.max(1e-9, Math.log10(f1) - Math.log10(f0));
      const t = (Math.log10(targetHz) - Math.log10(f0)) / denom;
      return vals[i - 1]! + t * (vals[i]! - vals[i - 1]!);
    }
  }
  return null;
}

const leftPath = computed(() =>
  baselineLeftDb.value.length
    ? buildFreqPath(props.candidate ? props.candidate.preview.freqGridHz : (leftAnalysis.value?.freqGridHz ?? baselineFreqs.value), baselineLeftDb.value)
    : '',
);
const rightPath = computed(() =>
  baselineRightDb.value.length
    ? buildFreqPath(props.candidate ? props.candidate.preview.freqGridHz : (rightAnalysis.value?.freqGridHz ?? baselineFreqs.value), baselineRightDb.value)
    : '',
);
const sumPath = computed(() =>
  baselineSumDb.value.length ? buildFreqPath(baselineFreqs.value, baselineSumDb.value) : '',
);
const targetPath = computed(() =>
  props.candidate ? buildFreqPath(props.candidate.preview.freqGridHz, props.candidate.preview.targetDb) : '',
);
const predictedPath = computed(() =>
  props.candidate ? buildFreqPath(props.candidate.preview.freqGridHz, props.candidate.preview.predictedSumDb) : '',
);
const reverifiedPath = computed(() =>
  props.reverification
    ? buildFreqPath(props.reverification.measuredCurveFreqHz, props.reverification.measuredSumDb)
    : '',
);

const correctionBox = computed(() => {
  const x1 = freqToX(30);
  const x2 = freqToX(200);
  return { x: x1, width: Math.max(2, x2 - x1) };
});

// IR preview path
const irPath = computed(() => {
  const times = props.analysis?.irPreviewTimeMs ?? [];
  const amps = props.analysis?.irPreviewAmplitude ?? [];
  const n = Math.min(times.length, amps.length);
  if (!n) return '';
  let maxAbs = 0.05;
  for (let i = 0; i < n; i++) maxAbs = Math.max(maxAbs, Math.abs(amps[i]!));
  const minT = times[0]!;
  const maxT = Math.max(minT + 1, times[n - 1]!);
  const parts: string[] = [];
  for (let i = 0; i < n; i++) {
    const x = PAD_L + ((times[i]! - minT) / (maxT - minT)) * PLOT_W;
    const y = PAD_T + PLOT_H * 0.5 - (amps[i]! / maxAbs) * (PLOT_H * 0.44);
    parts.push(`${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`);
  }
  return parts.join(' ');
});

// Phase & Group delay paths (20 - 1000 Hz)
const phasePath = computed(() => {
  if (!props.analysis) return '';
  const freqs = props.analysis.freqGridHz;
  const phase = props.analysis.phaseDeg;
  const n = Math.min(freqs.length, phase.length);
  const subset: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    const f = freqs[i]!;
    const p = phase[i]!;
    if (f >= 20 && f <= 1000 && Number.isFinite(p)) subset.push([f, p]);
  }
  if (!subset.length) return '';
  const lo = Math.min(...subset.map((s) => s[1]));
  const hi = Math.max(...subset.map((s) => s[1]));
  const span = Math.max(180, hi - lo);
  return subset
    .map(([f, p], idx) => {
      const x = freqToX(f, 20, 1000);
      const y = PAD_T + ((hi - p) / span) * (PLOT_H * 0.85) + PLOT_H * 0.05;
      return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
});

const groupDelayPath = computed(() => {
  if (!props.analysis) return '';
  const freqs = props.analysis.freqGridHz;
  const gd = props.analysis.groupDelayMs;
  const n = Math.min(freqs.length, gd.length);
  const subset: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    const f = freqs[i]!;
    const g = gd[i]!;
    if (f >= 20 && f <= 1000 && Number.isFinite(g)) subset.push([f, Math.max(-10, Math.min(50, g))]);
  }
  if (!subset.length) return '';
  return subset
    .map(([f, g], idx) => {
      const x = freqToX(f, 20, 1000);
      const y = PAD_T + ((50 - g) / 60) * PLOT_H;
      return `${idx === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
});

// Waterfall slices (20 - 300 Hz, back-to-front perspective)
const waterfallPaths = computed(() => {
  const slices = props.analysis?.waterfallSlices ?? [];
  if (!slices.length) return [];
  const total = slices.length;
  return slices
    .map((slice, idx) => {
      const depth = (total - 1 - idx) / Math.max(1, total - 1);
      const yOffset = -depth * 62;
      const xShift = depth * 28;
      const n = Math.min(slice.freqHz.length, slice.magnitudeDb.length);
      const pts: string[] = [];
      for (let i = 0; i < n; i++) {
        const f = slice.freqHz[i]!;
        const m = slice.magnitudeDb[i]!;
        if (f < 20 || f > 300 || !Number.isFinite(m)) continue;
        const x = freqToX(f, 20, 300) * 0.92 + xShift;
        const clamped = Math.max(-36, Math.min(18, m));
        const baseY = PAD_T + PLOT_H * 0.92 + yOffset;
        const y = baseY - ((clamped + 36) / 54) * (PLOT_H * 0.56);
        pts.push(`${pts.length === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`);
      }
      return {
        timeMs: slice.timeMs,
        path: pts.join(' '),
        opacity: Number((0.28 + (1 - depth) * 0.72).toFixed(2)),
        strokeWidth: idx === 0 ? 2 : 1.25,
      };
    })
    .reverse();
});

const avgLowFreqSnrDb = computed(() => {
  const a = props.analysis;
  if (!a) return 0;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < Math.min(a.freqGridHz.length, a.snrDb.length); i++) {
    const f = a.freqGridHz[i]!;
    if (f >= 30 && f <= 80 && Number.isFinite(a.snrDb[i]!)) {
      sum += a.snrDb[i]!;
      count += 1;
    }
  }
  return count > 0 ? sum / count : 0;
});

function formatFreq(hz: number): string {
  return hz >= 1000 ? `${(hz / 1000).toFixed(hz >= 10000 ? 0 : 1)}k` : String(Math.round(hz));
}

function onPointerMove(event: PointerEvent): void {
  const el = svgRef.value;
  if (!el) return;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0) return;
  const x = ((event.clientX - rect.left) / rect.width) * SVG_W;
  hoverSvgX.value = x >= PAD_L && x <= PAD_L + PLOT_W ? x : null;
}

const cursorReadout = computed(() => {
  if (hoverSvgX.value === null || activeTab.value !== 'fr' || !props.analysis) return null;
  const hz = xToFreq(hoverSvgX.value);
  const sumDb = interpolateAt(baselineFreqs.value, baselineSumDb.value, hz);
  const leftDb = baselineLeftDb.value.length ? interpolateAt(baselineFreqs.value, baselineLeftDb.value, hz) : null;
  const rightDb = baselineRightDb.value.length ? interpolateAt(baselineFreqs.value, baselineRightDb.value, hz) : null;
  const predDb = props.candidate
    ? interpolateAt(props.candidate.preview.freqGridHz, props.candidate.preview.predictedSumDb, hz)
    : null;
  const revDb = props.reverification
    ? interpolateAt(props.reverification.measuredCurveFreqHz, props.reverification.measuredSumDb, hz)
    : null;
  return { hz, sumDb, leftDb, rightDb, predDb, revDb };
});
</script>

<template>
  <div class="acoustics-chart-shell">
    <div class="chart-toolbar">
      <div class="chart-tabs" role="tablist" aria-label="声学专业视图切换">
        <button type="button" role="tab" :aria-selected="activeTab === 'fr'" :class="{ 'is-active': activeTab === 'fr' }" @click="activeTab = 'fr'">
          频响 / 三曲线验证
        </button>
        <button type="button" role="tab" :aria-selected="activeTab === 'ir'" :class="{ 'is-active': activeTab === 'ir' }" @click="activeTab = 'ir'">
          脉冲响应 (IR)
        </button>
        <button type="button" role="tab" :aria-selected="activeTab === 'phase'" :class="{ 'is-active': activeTab === 'phase' }" @click="activeTab = 'phase'">
          相位 &amp; 群延迟
        </button>
        <button type="button" role="tab" :aria-selected="activeTab === 'waterfall'" :class="{ 'is-active': activeTab === 'waterfall' }" @click="activeTab = 'waterfall'">
          低频衰减瀑布 (20–300Hz)
        </button>
      </div>

      <div v-if="activeTab === 'fr'" class="chart-legend">
        <label class="legend-chip is-sum"><input v-model="showSum" type="checkbox" /><span>原始响应</span></label>
        <label v-if="leftPath" class="legend-chip is-left"><input v-model="showLeft" type="checkbox" /><span>L 左声道</span></label>
        <label v-if="rightPath" class="legend-chip is-right"><input v-model="showRight" type="checkbox" /><span>R 右声道</span></label>
        <label v-if="candidate" class="legend-chip is-pred"><input v-model="showPredicted" type="checkbox" /><span>冻结预测</span></label>
        <label v-if="reverification" class="legend-chip is-rev"><input v-model="showReverified" type="checkbox" /><span>校正后实测</span></label>
        <label v-if="candidate" class="legend-chip is-target"><input v-model="showTarget" type="checkbox" /><span>目标参考</span></label>
      </div>
    </div>

    <div v-if="!analysis" class="chart-empty">
      <p>完成至少 1 个测点采集后，此处将实时渲染 1/12 倍频程频响、脉冲响应、相位群延迟及 20–300 Hz 低频衰减瀑布图。</p>
    </div>

    <div v-else class="chart-canvas-wrap">
      <svg
        ref="svgRef"
        class="acoustics-svg"
        :viewBox="`0 0 ${SVG_W} ${SVG_H}`"
        role="img"
        aria-label="听音室声学分析图表"
        @pointermove="onPointerMove"
        @pointerleave="hoverSvgX = null"
      >
        <g v-if="activeTab === 'fr'">
          <rect
            :x="correctionBox.x"
            :y="PAD_T"
            :width="correctionBox.width"
            :height="PLOT_H"
            class="correction-zone-fill"
          />
          <text :x="correctionBox.x + 6" :y="PAD_T + 12" class="zone-caption">30–200 Hz 原声保护校正带</text>

          <g v-for="hz in FREQ_GRID" :key="hz">
            <line :x1="freqToX(hz)" :y1="PAD_T" :x2="freqToX(hz)" :y2="PAD_T + PLOT_H" class="grid-line" />
            <text :x="freqToX(hz)" :y="SVG_H - 9" text-anchor="middle" class="axis-label">{{ formatFreq(hz) }}</text>
          </g>

          <g v-for="db in dbGridTicks" :key="db">
            <line
              :x1="PAD_L"
              :y1="dbToY(db)"
              :x2="PAD_L + PLOT_W"
              :y2="dbToY(db)"
              :class="db === 0 ? 'grid-line-zero' : 'grid-line'"
            />
            <text :x="PAD_L - 7" :y="dbToY(db) + 3.5" text-anchor="end" class="axis-label">
              {{ db > 0 ? `+${db}` : db }}
            </text>
          </g>

          <path v-if="showTarget && targetPath" :d="targetPath" class="curve-target" />
          <path v-if="showLeft && leftPath" :d="leftPath" class="curve-left" />
          <path v-if="showRight && rightPath" :d="rightPath" class="curve-right" />
          <path v-if="showSum && sumPath" :d="sumPath" class="curve-sum" />
          <path v-if="showPredicted && predictedPath" :d="predictedPath" class="curve-predicted" />
          <path v-if="showReverified && reverifiedPath" :d="reverifiedPath" class="curve-reverified" />

          <line
            v-if="hoverSvgX !== null"
            :x1="hoverSvgX"
            :y1="PAD_T"
            :x2="hoverSvgX"
            :y2="PAD_T + PLOT_H"
            class="cursor-line"
          />
        </g>

        <g v-else-if="activeTab === 'ir'">
          <line :x1="PAD_L" :y1="PAD_T + PLOT_H * 0.5" :x2="PAD_L + PLOT_W" :y2="PAD_T + PLOT_H * 0.5" class="grid-line-zero" />
          <rect :x="PAD_L" :y="PAD_T" :width="PLOT_W" :height="PLOT_H" class="plot-border" />
          <path :d="irPath" class="curve-sum" />
          <text :x="PAD_L + 8" :y="PAD_T + 14" class="zone-caption">
            归一化房间脉冲响应 (IR) · 窗口 -{{ analysis.windowLeftMs }} ms / +{{ analysis.windowRightMs }} ms
          </text>
          <text :x="PAD_L" :y="SVG_H - 9" class="axis-label">-5 ms</text>
          <text :x="PAD_L + PLOT_W * 0.5" :y="SVG_H - 9" text-anchor="middle" class="axis-label">时间窗 (ms)</text>
          <text :x="PAD_L + PLOT_W" :y="SVG_H - 9" text-anchor="end" class="axis-label">+60 ms</text>
        </g>

        <g v-else-if="activeTab === 'phase'">
          <g v-for="hz in [20, 30, 50, 80, 100, 200, 300, 500, 1000]" :key="hz">
            <line :x1="freqToX(hz, 20, 1000)" :y1="PAD_T" :x2="freqToX(hz, 20, 1000)" :y2="PAD_T + PLOT_H" class="grid-line" />
            <text :x="freqToX(hz, 20, 1000)" :y="SVG_H - 9" text-anchor="middle" class="axis-label">{{ formatFreq(hz) }}</text>
          </g>
          <path :d="phasePath" class="curve-left" />
          <path :d="groupDelayPath" class="curve-predicted" />
          <text :x="PAD_L + 8" :y="PAD_T + 14" class="zone-caption">
            蓝线：解缠绕相位（20–1000 Hz） · 橙虚线：群延迟 Group Delay（ms）
          </text>
        </g>

        <g v-else>
          <g v-for="hz in [20, 30, 50, 80, 100, 150, 200, 300]" :key="hz">
            <line :x1="freqToX(hz, 20, 300) * 0.92" :y1="PAD_T + 20" :x2="freqToX(hz, 20, 300) * 0.92" :y2="PAD_T + PLOT_H" class="grid-line" />
            <text :x="freqToX(hz, 20, 300) * 0.92" :y="SVG_H - 9" text-anchor="middle" class="axis-label">{{ hz }}Hz</text>
          </g>
          <path
            v-for="slice in waterfallPaths"
            :key="slice.timeMs"
            :d="slice.path"
            class="curve-waterfall"
            :style="{ opacity: slice.opacity, strokeWidth: `${slice.strokeWidth}px` }"
          />
          <text :x="PAD_L + 8" :y="PAD_T + 14" class="zone-caption">
            20–300 Hz 房间驻波能量衰减切片（0 ms → 300 ms，越往后越慢即驻波拖尾）
          </text>
        </g>
      </svg>

      <div class="chart-footer-bar">
        <div v-if="cursorReadout" class="cursor-metrics">
          <span><strong>{{ Math.round(cursorReadout.hz) }} Hz</strong></span>
          <span v-if="cursorReadout.sumDb !== null">原始: {{ cursorReadout.sumDb.toFixed(1) }} dB</span>
          <span v-if="cursorReadout.leftDb !== null">L: {{ cursorReadout.leftDb.toFixed(1) }}</span>
          <span v-if="cursorReadout.rightDb !== null">R: {{ cursorReadout.rightDb.toFixed(1) }}</span>
          <span v-if="cursorReadout.predDb !== null" class="is-pred">预测: {{ cursorReadout.predDb.toFixed(1) }} dB</span>
          <span v-if="cursorReadout.revDb !== null" class="is-rev">实测: {{ cursorReadout.revDb.toFixed(1) }} dB</span>
        </div>
        <div v-else class="cursor-metrics is-hint">
          <span>
            移动鼠标查看任意频率精确读数 · 30–80 Hz 平均信噪比 {{ avgLowFreqSnrDb.toFixed(1) }} dB ·
            有效覆盖 {{ analysis.validCoverage30To200Pct.toFixed(0) }}%
            <template v-if="analysis.stereoSummary?.midbandBalanceDeltaDb !== null && analysis.stereoSummary?.midbandBalanceDeltaDb !== undefined">
              · 左右平衡差 {{ analysis.stereoSummary.midbandBalanceDeltaDb.toFixed(1) }} dB
            </template>
          </span>
        </div>
        <span class="cal-badge">
          {{ analysis.calibrationApplied ? '已应用麦克风 .cal 校准' : '相对频响（未加载 .cal）' }}
          · {{ analysis.unit === 'db_spl' ? '手动声压计 dB SPL' : '相对 dB' }}
        </span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.acoustics-chart-shell { display: grid; gap: 10px; }
.chart-toolbar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
.chart-tabs { display: inline-flex; gap: 4px; padding: 3px; border-radius: 10px; background: var(--mb-glass-regular); border: 1px solid var(--mb-glass-border); }
.chart-tabs button { padding: 5px 11px; border: none; border-radius: 7px; background: transparent; color: var(--mb-text-secondary); font-size: 12px; font-weight: 500; cursor: pointer; }
.chart-tabs button.is-active { background: var(--mb-accent); color: #fff; }
.chart-legend { display: flex; flex-wrap: wrap; gap: 8px; font-size: 11.5px; }
.legend-chip { display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--mb-glass-border); background: var(--mb-glass-regular); cursor: pointer; user-select: none; }
.legend-chip.is-sum span { color: var(--mb-text); font-weight: 600; }
.legend-chip.is-left span { color: #38bdf8; }
.legend-chip.is-right span { color: #c084fc; }
.legend-chip.is-pred span { color: #f59e0b; }
.legend-chip.is-rev span { color: #22c55e; font-weight: 600; }
.legend-chip.is-target span { color: var(--mb-text-secondary); }
.chart-empty { padding: 36px 20px; border-radius: 12px; border: 1px dashed var(--mb-glass-border); text-align: center; color: var(--mb-text-secondary); font-size: 13px; }
.chart-canvas-wrap { display: grid; gap: 8px; padding: 10px; border-radius: 12px; border: 1px solid var(--mb-glass-border); background: color-mix(in srgb, var(--mb-glass-regular) 86%, #090c12 14%); }
.acoustics-svg { width: 100%; height: auto; display: block; }
.correction-zone-fill { fill: color-mix(in srgb, var(--mb-accent) 9%, transparent); }
.zone-caption { font-size: 10.5px; fill: var(--mb-text-secondary); }
.grid-line { stroke: var(--mb-divider); stroke-width: 0.7; opacity: 0.6; }
.grid-line-zero { stroke: var(--mb-text-secondary); stroke-width: 1; stroke-dasharray: 3 3; opacity: 0.7; }
.plot-border { fill: none; stroke: var(--mb-divider); stroke-width: 0.8; }
.axis-label { font-size: 10px; fill: var(--mb-text-secondary); font-variant-numeric: tabular-nums; }
.curve-sum { fill: none; stroke: var(--mb-text); stroke-width: 2; opacity: 0.88; }
.curve-left { fill: none; stroke: #38bdf8; stroke-width: 1.35; opacity: 0.8; }
.curve-right { fill: none; stroke: #c084fc; stroke-width: 1.35; opacity: 0.8; }
.curve-target { fill: none; stroke: var(--mb-text-secondary); stroke-width: 1.1; stroke-dasharray: 4 4; opacity: 0.75; }
.curve-predicted { fill: none; stroke: #f59e0b; stroke-width: 2; stroke-dasharray: 6 3; }
.curve-reverified { fill: none; stroke: #22c55e; stroke-width: 2.3; }
.curve-waterfall { fill: none; stroke: var(--mb-accent); }
.cursor-line { stroke: var(--mb-accent); stroke-width: 1; stroke-dasharray: 2 2; }
.chart-footer-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; font-size: 11.5px; color: var(--mb-text-secondary); font-variant-numeric: tabular-nums; }
.cursor-metrics { display: flex; flex-wrap: wrap; gap: 10px; }
.cursor-metrics .is-pred { color: #f59e0b; }
.cursor-metrics .is-rev { color: #22c55e; font-weight: 600; }
.cal-badge { padding: 2px 8px; border-radius: 999px; border: 1px solid var(--mb-glass-border); font-size: 11px; }
</style>
