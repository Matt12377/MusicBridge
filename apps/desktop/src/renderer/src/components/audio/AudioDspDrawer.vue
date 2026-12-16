<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import type {
  AudioDitherMode,
  AudioLoudnessTier,
  AudioPeqBand,
  AudioPeqFilterType,
  AudioUpnpStreamingMode,
  AudioVolumeLevelingMode,
  PublicRoonZone,
} from '@music-bridge/contracts';
import { useAudioEngine } from '../../composables/useAudioEngine.js';
import PeqCurveCanvas from './PeqCurveCanvas.vue';
import SignalPathStrip from './SignalPathStrip.vue';

const props = defineProps<{
  selectedZone?: PublicRoonZone;
}>();

const emit = defineEmits<{
  close: [];
  'select-zone': [zoneId: string];
  'refresh-zones': [];
  'open-listening-room': [];
}>();

const {
  available,
  snapshot,
  config,
  telemetry,
  loudnessStatus,
  recordingPureDirectLocked,
  busyAction,
  errorMessage,
  loadState,
  updateConfigLive,
  flushNow,
  applyPreset,
  savePreset,
  deletePreset,
  bindDevicePreset,
  pickConvolutionIr,
  clearConvolutionIr,
  refreshDevices,
  discoverUpnp,
  addManualUpnp,
  removeManualUpnp,
  startLoudnessScan,
  stopLoudnessScan,
  resetClipCounter,
} = useAudioEngine();

type DspTab = 'peq' | 'loudness' | 'convolution' | 'output';
const activeTab = ref<DspTab>('peq');
const selectedBandIndex = ref(0);

// Save custom preset form
const savingPreset = ref(false);
const newPresetName = ref('');

// Manual UPnP form (e.g. Aurender N200)
const manualUpnpHost = ref('');
const manualUpnpPort = ref('');
const manualUpnpName = ref('Aurender N200');

const selectedBand = computed<AudioPeqBand | undefined>(
  () => config.value.peq.bands[selectedBandIndex.value] ?? config.value.peq.bands[0],
);

const currentZoneId = computed(() => props.selectedZone?.zoneId ?? telemetry.value.zoneId ?? null);
const currentBoundPresetId = computed(() =>
  currentZoneId.value ? (snapshot.value.devicePresetBindings[currentZoneId.value] ?? null) : null,
);

const filterTypeOptions: ReadonlyArray<{ value: AudioPeqFilterType; label: string }> = [
  { value: 'peaking', label: '峰值 (Peaking)' },
  { value: 'low_shelf', label: '低频搁架 (Low Shelf)' },
  { value: 'high_shelf', label: '高频搁架 (High Shelf)' },
  { value: 'high_pass', label: '高通 (High Pass)' },
  { value: 'low_pass', label: '低通 (Low Pass)' },
];

const scanProgressPercent = computed(() => {
  const s = loudnessStatus.value;
  if (!s.totalTracks) return 0;
  return Math.min(100, Math.round((s.analyzedTracks / s.totalTracks) * 100));
});

const irDurationMs = computed(() => {
  const c = config.value.convolution;
  if (!c.irFrames || !c.irSampleRateHz) return null;
  return ((c.irFrames / c.irSampleRateHz) * 1000).toFixed(1);
});

function togglePureDirect(): void {
  updateConfigLive((draft) => {
    draft.output.pureDirect = !draft.output.pureDirect;
  }, true);
}

function updateBand(index: number, patch: Partial<AudioPeqBand>): void {
  updateConfigLive((draft) => {
    const target = draft.peq.bands[index];
    if (!target) return;
    Object.assign(target, patch);
  });
}

function resetAllPeqBands(): void {
  updateConfigLive((draft) => {
    for (const band of draft.peq.bands) {
      band.gainDb = 0;
    }
  }, true);
}

function setLoudnessTier(tier: AudioLoudnessTier): void {
  updateConfigLive((draft) => {
    draft.loudness.mode = 'scene_tier';
    draft.loudness.tier = tier;
    draft.loudness.enabled = tier !== 'off';
  }, true);
}

function setVolumeLevelingMode(mode: AudioVolumeLevelingMode): void {
  updateConfigLive((draft) => {
    draft.volumeLeveling.mode = mode;
  }, true);
}

function setDitherMode(mode: AudioDitherMode): void {
  updateConfigLive((draft) => {
    draft.headroom.dither = mode;
  }, true);
}

function setUpnpStreamingMode(mode: AudioUpnpStreamingMode): void {
  updateConfigLive((draft) => {
    draft.output.upnpStreamingMode = mode;
  }, true);
}

async function handleSavePreset(): Promise<void> {
  const name = newPresetName.value.trim();
  if (!name) return;
  const res = await savePreset({
    name,
    description: '用户自定义 64-bit DSP 调音方案',
    config: config.value,
  });
  if (res) {
    newPresetName.value = '';
    savingPreset.value = false;
  }
}

async function handleBindCurrentPreset(): Promise<void> {
  if (!currentZoneId.value || !snapshot.value.activePresetId) return;
  const nextPresetId =
    currentBoundPresetId.value === snapshot.value.activePresetId ? null : snapshot.value.activePresetId;
  await bindDevicePreset({ zoneId: currentZoneId.value, presetId: nextPresetId });
}

async function handleRefreshDevices(): Promise<void> {
  await refreshDevices();
  emit('refresh-zones');
}

async function handleDiscoverUpnp(): Promise<void> {
  await discoverUpnp();
  emit('refresh-zones');
}

async function handleAddManualUpnp(): Promise<void> {
  const host = manualUpnpHost.value.trim();
  if (!host) return;
  const portNum = manualUpnpPort.value.trim() ? Number(manualUpnpPort.value.trim()) : undefined;
  const res = await addManualUpnp({
    host,
    ...(portNum && Number.isInteger(portNum) ? { port: portNum } : {}),
    ...(manualUpnpName.value.trim() ? { displayName: manualUpnpName.value.trim() } : {}),
  });
  if (res) {
    manualUpnpHost.value = '';
    manualUpnpPort.value = '';
    emit('refresh-zones');
  }
}

async function handleRemoveManualUpnp(udn: string): Promise<void> {
  await removeManualUpnp(udn);
  emit('refresh-zones');
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    const tag = (document.activeElement?.tagName ?? '').toLowerCase();
    if (tag === 'select' || tag === 'input' || tag === 'textarea') {
      (document.activeElement as HTMLElement | null)?.blur();
      return;
    }
    emit('close');
  }
}

onMounted(() => {
  void loadState(true);
  window.addEventListener('keydown', onKeydown);
});

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown);
});
</script>

<template>
  <Teleport to="body">
  <div class="dsp-backdrop" role="presentation" @click.self="emit('close')">
    <aside class="dsp-drawer" role="dialog" aria-modal="true" aria-label="Mousa 64-bit 音频引擎与调音台">
      <header class="dsp-header">
        <div class="dsp-header-title">
          <div class="dsp-title-row">
            <h3>64-bit 音频调音台</h3>
            <span class="dsp-engine-tag" :class="{ 'is-ready': snapshot.engineAvailable }">
              {{ snapshot.engineAvailable ? `Native v${snapshot.engineVersion ?? '1.0'}` : '引擎待机' }}
            </span>
          </div>
          <p class="dsp-subtitle">
            {{ recordingPureDirectLocked || config.output.pureDirect ? '原声直通 · 保留软件音量'
              : config.roomCorrection?.enabled ? '听音室接管 · 音色与等响度已旁路'
              : snapshot.telemetry.backend === 'roon' ? '仅预存 · Roon 独立处理音频'
              : snapshot.presets.find(p => p.id === snapshot.activePresetId)?.description || '当前设置 · 选择预设可重新载入音色' }}
          </p>
        </div>

        <div class="dsp-header-actions">
          <button
            type="button"
            class="pure-direct-btn"
            :class="{ 'is-active': config.output.pureDirect || recordingPureDirectLocked }"
            :disabled="recordingPureDirectLocked"
            :aria-pressed="config.output.pureDirect || recordingPureDirectLocked"
            :title="recordingPureDirectLocked ? '录音母带输出中已自动锁定 Pure Direct' : '一键纯直通旁路全部 DSP'"
            @click="togglePureDirect"
          >
            <i class="pd-led"></i>
            Pure Direct {{ recordingPureDirectLocked ? '录音锁定' : config.output.pureDirect ? '已开启' : '关闭' }}
          </button>
          <button type="button" class="dsp-close-btn" aria-label="关闭音频调音台" @click="emit('close')">×</button>
        </div>
      </header>

      <div class="dsp-body">
        <p v-if="!available" class="dsp-notice">
          当前运行环境未启用原生音频引擎通道（例如测试沙盒）。在正式 macOS 桌面会话中可直接控制本机 DAC 与 UPnP 网播。
        </p>
        <p v-if="config.roomCorrection?.enabled" class="dsp-notice">
          听音室 64-bit 房间校正已激活（左右独立零附加延迟 PEQ · {{ config.roomCorrection.bypassed ? '当前安全旁路' : '生效中' }}，已自动互斥旁路旧版手动 PEQ / 等响度 / 卷积）。
          <button type="button" class="dsp-inline-action" @click="emit('close'); emit('open-listening-room')">
            前往「听音室」管理或安全旁路
          </button>
        </p>
        <p v-if="config.output.pureDirect && config.output.softwareVolumeDb < -0.5" class="dsp-notice">
          软件音量保持 {{ config.output.softwareVolumeDb.toFixed(1) }} dB，切换直通不会改变音量设置。
        </p>
        <p v-if="recordingPureDirectLocked" class="dsp-notice is-warning" role="status">
          当前正在执行高保真磁带母带录音输出，已自动释放 CoreAudio 独占并锁定 Pure Direct 旁路，确保母带信号零污染。
        </p>
        <p v-if="errorMessage" class="dsp-error" role="alert">{{ errorMessage }}</p>

        <!-- Preset Bar -->
        <section class="dsp-presets-bar" aria-label="调音预设">
          <div class="preset-pills">
            <div
              v-for="preset in snapshot.presets"
              :key="preset.id"
              class="preset-pill-wrap"
              :class="{ 'is-active': snapshot.activePresetId === preset.id }"
            >
              <button
                type="button"
                class="preset-pill"
                :class="{ 'is-active': snapshot.activePresetId === preset.id }"
                :disabled="recordingPureDirectLocked || config.roomCorrection?.enabled === true"
                :title="preset.description"
                @click="applyPreset(preset.id)"
              >
                <span>{{ preset.name }}</span>
              </button>
              <button
                v-if="!preset.builtIn"
                type="button"
                class="preset-del"
                :aria-label="`删除自定义预设 ${preset.name}`"
                @click="deletePreset(preset.id)"
              >×</button>
            </div>
          </div>
          <div class="preset-actions">
            <button
              v-if="currentZoneId && snapshot.activePresetId"
              type="button"
              class="dsp-ghost-btn"
              :class="{ 'is-bound': currentBoundPresetId === snapshot.activePresetId }"
              @click="handleBindCurrentPreset"
            >
              {{ currentBoundPresetId === snapshot.activePresetId ? '已绑定当前设备 ✓' : '绑定到当前设备' }}
            </button>
            <button type="button" class="dsp-ghost-btn" @click="savingPreset = !savingPreset">
              {{ savingPreset ? '取消保存' : '+ 存为预设' }}
            </button>
          </div>
          <form v-if="savingPreset" class="save-preset-form" @submit.prevent="handleSavePreset">
            <input
              v-model="newPresetName"
              type="text"
              maxlength="60"
              placeholder="输入预设名称（如：Spendor 晚间爵士）"
            />
            <button type="submit" class="dsp-primary-btn" :disabled="!newPresetName.trim() || busyAction === 'save-preset'">
              保存预设
            </button>
          </form>
        </section>

        <!-- Real-time Signal Path & Meters -->
        <SignalPathStrip
          :telemetry="telemetry"
          :pure-direct="config.output.pureDirect || recordingPureDirectLocked"
          :selected-zone="selectedZone"
          :recording-pure-direct-locked="recordingPureDirectLocked"
          @reset-clips="resetClipCounter"
        />

        <!-- Segmented Tab Bar -->
        <nav class="dsp-tabs" role="tablist" aria-label="调音功能区">
          <button type="button" role="tab" :aria-selected="activeTab === 'peq'" :class="{ 'is-active': activeTab === 'peq' }" @click="activeTab = 'peq'">
            10段 PEQ
          </button>
          <button type="button" role="tab" :aria-selected="activeTab === 'loudness'" :class="{ 'is-active': activeTab === 'loudness' }" @click="activeTab = 'loudness'">
            等响度 & 统一响度
          </button>
          <button type="button" role="tab" :aria-selected="activeTab === 'convolution'" :class="{ 'is-active': activeTab === 'convolution' }" @click="activeTab = 'convolution'">
            房间卷积 (.wav)
          </button>
          <button type="button" role="tab" :aria-selected="activeTab === 'output'" :class="{ 'is-active': activeTab === 'output' }" @click="activeTab = 'output'">
            设备与输出设置
          </button>
        </nav>

        <!-- TAB 1: PEQ -->
        <section v-if="activeTab === 'peq'" class="dsp-panel" role="tabpanel">
          <div class="panel-row-between">
            <label class="dsp-switch">
              <input
                type="checkbox"
                :checked="config.peq.enabled"
                :disabled="config.output.pureDirect"
                @change="updateConfigLive((d) => { d.peq.enabled = ($event.target as HTMLInputElement).checked; }, true)"
              />
              <span>启用 64-bit 参数均衡器 (PEQ)</span>
            </label>
            <button
              type="button"
              class="dsp-ghost-btn"
              :disabled="config.output.pureDirect"
              @click="resetAllPeqBands"
            >
              全部增益归零
            </button>
          </div>

          <PeqCurveCanvas
            :config="config"
            :selected-band-index="selectedBandIndex"
            :sample-rate-hz="telemetry.outputSampleRateHz ?? 96000"
            @select-band="selectedBandIndex = $event"
            @update-band="updateBand"
            @flush="flushNow"
          />

          <div class="band-chips" role="group" aria-label="选择频段">
            <button
              v-for="(band, idx) in config.peq.bands"
              :key="band.id"
              type="button"
              class="band-chip"
              :class="{
                'is-selected': idx === selectedBandIndex,
                'is-modified': band.enabled && Math.abs(band.gainDb) > 0.05,
                'is-muted': !band.enabled,
              }"
              @click="selectedBandIndex = idx"
            >
              <b>B{{ idx + 1 }}</b>
              <span>{{ band.frequencyHz >= 1000 ? `${(band.frequencyHz / 1000).toFixed(band.frequencyHz % 1000 === 0 ? 0 : 1)}k` : band.frequencyHz }}Hz</span>
              <small>{{ band.gainDb > 0 ? `+${band.gainDb.toFixed(1)}` : band.gainDb.toFixed(1) }} dB</small>
            </button>
          </div>

          <div v-if="selectedBand" class="band-editor-card">
            <div class="band-editor-head">
              <strong>频段 {{ selectedBandIndex + 1 }} 精调</strong>
              <label class="dsp-switch is-compact">
                <input
                  type="checkbox"
                  :checked="selectedBand.enabled"
                  :disabled="config.output.pureDirect"
                  @change="updateBand(selectedBandIndex, { enabled: ($event.target as HTMLInputElement).checked })"
                />
                <span>启用本段</span>
              </label>
            </div>

            <div class="band-controls-grid">
              <div class="control-field">
                <label :for="'peq-type-' + selectedBandIndex">滤波器类型</label>
                <select
                  :id="'peq-type-' + selectedBandIndex"
                  :value="selectedBand.type"
                  :disabled="config.output.pureDirect"
                  @change="updateBand(selectedBandIndex, { type: ($event.target as HTMLSelectElement).value as AudioPeqFilterType })"
                >
                  <option v-for="opt in filterTypeOptions" :key="opt.value" :value="opt.value">{{ opt.label }}</option>
                </select>
              </div>

              <div class="control-field">
                <div class="field-top">
                  <label :for="'peq-freq-' + selectedBandIndex">中心频率</label>
                  <span class="field-num">{{ Math.round(selectedBand.frequencyHz) }} Hz</span>
                </div>
                <input
                  :id="'peq-freq-' + selectedBandIndex"
                  type="range"
                  min="1.301"
                  max="4.301"
                  step="0.005"
                  :disabled="config.output.pureDirect"
                  :value="Math.log10(Math.max(20, Math.min(20000, selectedBand.frequencyHz)))"
                  @input="updateBand(selectedBandIndex, { frequencyHz: Math.round(Math.pow(10, Number(($event.target as HTMLInputElement).value))) })"
                />
              </div>

              <div class="control-field">
                <div class="field-top">
                  <label :for="'peq-gain-' + selectedBandIndex">增益</label>
                  <span class="field-num">{{ selectedBand.gainDb >= 0 ? '+' : '' }}{{ selectedBand.gainDb.toFixed(1) }} dB</span>
                </div>
                <input
                  :id="'peq-gain-' + selectedBandIndex"
                  type="range"
                  min="-12"
                  max="12"
                  step="0.1"
                  :disabled="config.output.pureDirect || selectedBand.type === 'low_pass' || selectedBand.type === 'high_pass'"
                  :value="selectedBand.gainDb"
                  @input="updateBand(selectedBandIndex, { gainDb: Number(($event.target as HTMLInputElement).value) })"
                />
              </div>

              <div class="control-field">
                <div class="field-top">
                  <label :for="'peq-q-' + selectedBandIndex">Q 值（带宽）</label>
                  <span class="field-num">{{ selectedBand.q.toFixed(2) }}</span>
                </div>
                <input
                  :id="'peq-q-' + selectedBandIndex"
                  type="range"
                  min="0.2"
                  max="12"
                  step="0.05"
                  :disabled="config.output.pureDirect"
                  :value="selectedBand.q"
                  @input="updateBand(selectedBandIndex, { q: Number(($event.target as HTMLInputElement).value) })"
                />
              </div>
            </div>
          </div>
        </section>

        <!-- TAB 2: LOUDNESS & EBU R128 LEVELING -->
        <section v-else-if="activeTab === 'loudness'" class="dsp-panel" role="tabpanel">
          <div class="dsp-card">
            <div class="card-head">
              <div>
                <h4>等响度补偿 (Fletcher-Munson Loudness)</h4>
                <p>专为拧模拟前级旋钮（如 ARC LS28）设计：无需软件控音即可在小音量下保持丰润低频包围感与通透空气感，且突破 RME 192kHz / DSD 限制。</p>
              </div>
              <label class="dsp-switch">
                <input
                  type="checkbox"
                  :checked="config.loudness.enabled"
                  :disabled="config.output.pureDirect"
                  @change="updateConfigLive((d) => { d.loudness.enabled = ($event.target as HTMLInputElement).checked; }, true)"
                />
                <span>启用</span>
              </label>
            </div>

            <div class="mode-segment">
              <button
                type="button"
                :class="{ 'is-active': config.loudness.mode === 'scene_tier' }"
                :disabled="config.output.pureDirect"
                @click="updateConfigLive((d) => { d.loudness.mode = 'scene_tier'; }, true)"
              >
                手动档位 · LS28 旋钮控音
              </button>
              <button
                type="button"
                :class="{ 'is-active': config.loudness.mode === 'volume_dynamic' }"
                :disabled="config.output.pureDirect"
                @click="updateConfigLive((d) => { d.loudness.mode = 'volume_dynamic'; d.loudness.enabled = true; }, true)"
              >
                跟随软件音量
              </button>
            </div>

            <div v-if="config.loudness.mode === 'scene_tier'" class="tier-grid">
              <button
                type="button"
                class="tier-card"
                :class="{ 'is-active': !config.loudness.enabled || config.loudness.tier === 'off' }"
                :disabled="config.output.pureDirect"
                @click="setLoudnessTier('off')"
              >
                <strong>关闭</strong>
                <small>正常音量 · 不补偿</small>
              </button>
              <button
                type="button"
                class="tier-card"
                :class="{ 'is-active': config.loudness.enabled && config.loudness.tier === 'gentle' }"
                :disabled="config.output.pureDirect"
                @click="setLoudnessTier('gentle')"
              >
                <strong>轻柔</strong>
                <small>低频 +{{ config.loudness.gentleCurve.bassGainDb.toFixed(1) }} dB · 高频 +{{ config.loudness.gentleCurve.trebleGainDb.toFixed(1) }} dB</small>
              </button>
              <button
                type="button"
                class="tier-card"
                :class="{ 'is-active': config.loudness.enabled && config.loudness.tier === 'night' }"
                :disabled="config.output.pureDirect"
                @click="setLoudnessTier('night')"
              >
                <strong>加强</strong>
                <small>低频 +{{ config.loudness.nightCurve.bassGainDb.toFixed(1) }} dB · 高频 +{{ config.loudness.nightCurve.trebleGainDb.toFixed(1) }} dB</small>
              </button>
            </div>

            <div v-if="config.loudness.enabled && config.loudness.mode === 'volume_dynamic'" class="band-controls-grid">
              <div class="control-field">
                <div class="field-top"><label>参考响度音量 (Reference)</label><span class="field-num">{{ config.loudness.referenceVolumeDb.toFixed(0) }} dB</span></div>
                <input type="range" min="-40" max="0" step="1" :value="config.loudness.referenceVolumeDb" :disabled="config.output.pureDirect" @input="updateConfigLive((d) => { d.loudness.referenceVolumeDb = Number(($event.target as HTMLInputElement).value); })" />
              </div>
              <div class="control-field">
                <div class="field-top"><label>最大补偿下限 (Max Atten)</label><span class="field-num">{{ config.loudness.maxAttenuationDb.toFixed(0) }} dB</span></div>
                <input type="range" min="-60" max="-10" step="1" :value="config.loudness.maxAttenuationDb" :disabled="config.output.pureDirect" @input="updateConfigLive((d) => { d.loudness.maxAttenuationDb = Number(($event.target as HTMLInputElement).value); })" />
              </div>
            </div>

            <!-- Curve fine-tuning for active tier or dynamic max curve -->
            <div v-if="config.loudness.enabled && (config.loudness.mode === 'volume_dynamic' || config.loudness.tier !== 'off')" class="band-controls-grid">
              <template v-if="config.loudness.mode === 'scene_tier' && config.loudness.tier === 'gentle'">
                <div class="control-field">
                  <div class="field-top"><label>轻声低频增益</label><span class="field-num">+{{ config.loudness.gentleCurve.bassGainDb.toFixed(1) }} dB</span></div>
                  <input type="range" min="0" max="10" step="0.5" :value="config.loudness.gentleCurve.bassGainDb" :disabled="config.output.pureDirect" @input="updateConfigLive((d) => { d.loudness.gentleCurve.bassGainDb = Number(($event.target as HTMLInputElement).value); })" />
                </div>
                <div class="control-field">
                  <div class="field-top"><label>低频拐点</label><span class="field-num">{{ config.loudness.gentleCurve.bassFreqHz }} Hz</span></div>
                  <input type="range" min="40" max="200" step="5" :value="config.loudness.gentleCurve.bassFreqHz" :disabled="config.output.pureDirect" @input="updateConfigLive((d) => { d.loudness.gentleCurve.bassFreqHz = Number(($event.target as HTMLInputElement).value); })" />
                </div>
                <div class="control-field">
                  <div class="field-top"><label>轻声高频增益</label><span class="field-num">+{{ config.loudness.gentleCurve.trebleGainDb.toFixed(1) }} dB</span></div>
                  <input type="range" min="0" max="6" step="0.5" :value="config.loudness.gentleCurve.trebleGainDb" :disabled="config.output.pureDirect" @input="updateConfigLive((d) => { d.loudness.gentleCurve.trebleGainDb = Number(($event.target as HTMLInputElement).value); })" />
                </div>
                <div class="control-field">
                  <div class="field-top"><label>高频拐点</label><span class="field-num">{{ config.loudness.gentleCurve.trebleFreqHz }} Hz</span></div>
                  <input type="range" min="5000" max="16000" step="500" :value="config.loudness.gentleCurve.trebleFreqHz" :disabled="config.output.pureDirect" @input="updateConfigLive((d) => { d.loudness.gentleCurve.trebleFreqHz = Number(($event.target as HTMLInputElement).value); })" />
                </div>
              </template>
              <template v-else>
                <div class="control-field">
                  <div class="field-top"><label>{{ config.loudness.mode === 'volume_dynamic' ? '最大低频补偿' : '深夜低频增益' }}</label><span class="field-num">+{{ config.loudness.nightCurve.bassGainDb.toFixed(1) }} dB</span></div>
                  <input type="range" min="0" max="12" step="0.5" :value="config.loudness.nightCurve.bassGainDb" :disabled="config.output.pureDirect" @input="updateConfigLive((d) => { d.loudness.nightCurve.bassGainDb = Number(($event.target as HTMLInputElement).value); })" />
                </div>
                <div class="control-field">
                  <div class="field-top"><label>低频拐点</label><span class="field-num">{{ config.loudness.nightCurve.bassFreqHz }} Hz</span></div>
                  <input type="range" min="40" max="200" step="5" :value="config.loudness.nightCurve.bassFreqHz" :disabled="config.output.pureDirect" @input="updateConfigLive((d) => { d.loudness.nightCurve.bassFreqHz = Number(($event.target as HTMLInputElement).value); })" />
                </div>
                <div class="control-field">
                  <div class="field-top"><label>{{ config.loudness.mode === 'volume_dynamic' ? '最大高频补偿' : '深夜高频增益' }}</label><span class="field-num">+{{ config.loudness.nightCurve.trebleGainDb.toFixed(1) }} dB</span></div>
                  <input type="range" min="0" max="8" step="0.5" :value="config.loudness.nightCurve.trebleGainDb" :disabled="config.output.pureDirect" @input="updateConfigLive((d) => { d.loudness.nightCurve.trebleGainDb = Number(($event.target as HTMLInputElement).value); })" />
                </div>
                <div class="control-field">
                  <div class="field-top"><label>高频拐点</label><span class="field-num">{{ config.loudness.nightCurve.trebleFreqHz }} Hz</span></div>
                  <input type="range" min="5000" max="16000" step="500" :value="config.loudness.nightCurve.trebleFreqHz" :disabled="config.output.pureDirect" @input="updateConfigLive((d) => { d.loudness.nightCurve.trebleFreqHz = Number(($event.target as HTMLInputElement).value); })" />
                </div>
              </template>
            </div>
          </div>

          <!-- EBU R128 Volume Leveling -->
          <div class="dsp-card">
            <div class="card-head">
              <div>
                <h4>EBU R128 无损统一响度 (Volume Leveling)</h4>
                <p>仅做 64-bit 浮点纯线性增益对齐（零动态压缩），彻底消除切专辑时起身拧 LS28 音量旋钮的烦恼。</p>
              </div>
              <label class="dsp-switch">
                <input
                  type="checkbox"
                  :checked="config.volumeLeveling.enabled"
                  :disabled="config.output.pureDirect"
                  @change="updateConfigLive((d) => { d.volumeLeveling.enabled = ($event.target as HTMLInputElement).checked; }, true)"
                />
                <span>启用</span>
              </label>
            </div>

            <div class="mode-segment is-three">
              <button type="button" :class="{ 'is-active': config.volumeLeveling.mode === 'auto' }" :disabled="config.output.pureDirect" @click="setVolumeLevelingMode('auto')">
                自动 Auto（推荐）
              </button>
              <button type="button" :class="{ 'is-active': config.volumeLeveling.mode === 'album' }" :disabled="config.output.pureDirect" @click="setVolumeLevelingMode('album')">
                专辑模式 Album
              </button>
              <button type="button" :class="{ 'is-active': config.volumeLeveling.mode === 'track' }" :disabled="config.output.pureDirect" @click="setVolumeLevelingMode('track')">
                单曲模式 Track
              </button>
            </div>

            <div class="band-controls-grid">
              <div class="control-field">
                <div class="field-top">
                  <label>目标响度 (Target LUFS)</label>
                  <span class="field-num">{{ config.volumeLeveling.targetLufs.toFixed(1) }} LUFS</span>
                </div>
                <input
                  type="range"
                  min="-23"
                  max="-14"
                  step="0.5"
                  :disabled="config.output.pureDirect"
                  :value="config.volumeLeveling.targetLufs"
                  @input="updateConfigLive((d) => { d.volumeLeveling.targetLufs = Number(($event.target as HTMLInputElement).value); })"
                />
                <small class="field-hint">发烧推荐 -18 至 -20 LUFS，古典大动态零削波</small>
              </div>

              <div class="control-field">
                <div class="field-top">
                  <label>网易云未分析曲目保护衰减</label>
                  <span class="field-num">{{ config.volumeLeveling.neteaseFallbackGainDb.toFixed(1) }} dB</span>
                </div>
                <input
                  type="range"
                  min="-12"
                  max="0"
                  step="0.5"
                  :disabled="config.output.pureDirect"
                  :value="config.volumeLeveling.neteaseFallbackGainDb"
                  @input="updateConfigLive((d) => { d.volumeLeveling.neteaseFallbackGainDb = Number(($event.target as HTMLInputElement).value); })"
                />
                <small class="field-hint">防止在线高响度流行曲切歌时突然炸响</small>
              </div>
            </div>

            <label class="dsp-switch is-compact">
              <input
                type="checkbox"
                :checked="config.volumeLeveling.preventClipping"
                :disabled="config.output.pureDirect"
                @change="updateConfigLive((d) => { d.volumeLeveling.preventClipping = ($event.target as HTMLInputElement).checked; }, true)"
              />
              <span>开启 True Peak 真峰值防削波保护（上限 -0.5 dBTP）</span>
            </label>

            <div class="loudness-scan-box">
              <div class="scan-meta">
                <div>
                  <strong>本地曲库只读响度索引</strong>
                  <p>
                    已分析 {{ loudnessStatus.analyzedTracks }} / {{ loudnessStatus.totalTracks }} 首
                    <template v-if="loudnessStatus.albumCount"> · 覆盖 {{ loudnessStatus.albumCount }} 张专辑</template>
                  </p>
                  <p v-if="loudnessStatus.scanning && loudnessStatus.currentTrackTitle" class="scan-current">
                    正在分析：{{ loudnessStatus.currentTrackTitle }}
                  </p>
                </div>
                <button
                  v-if="!loudnessStatus.scanning"
                  type="button"
                  class="dsp-primary-btn"
                  :disabled="busyAction === 'loudness-scan'"
                  @click="startLoudnessScan"
                >
                  开始后台扫描
                </button>
                <button
                  v-else
                  type="button"
                  class="dsp-ghost-btn"
                  :disabled="busyAction === 'loudness-stop'"
                  @click="stopLoudnessScan"
                >
                  停止扫描
                </button>
              </div>
              <div v-if="loudnessStatus.totalTracks > 0" class="scan-bar-track">
                <div class="scan-bar-fill" :style="{ width: scanProgressPercent + '%' }"></div>
              </div>
            </div>
          </div>
        </section>

        <!-- TAB 3: ROOM CONVOLUTION -->
        <section v-else-if="activeTab === 'convolution'" class="dsp-panel" role="tabpanel">
          <div class="dsp-card">
            <div class="card-head">
              <div>
                <h4>64-bit 分区 FFT 房间声学校正 (REW .wav 卷积)</h4>
                <p>利用 Apple Accelerate 双精度 FFT 引擎，实时加载 REW 测量的客厅驻波与相位校正脉冲响应，源文件只读不改写。</p>
              </div>
              <label class="dsp-switch">
                <input
                  type="checkbox"
                  :checked="config.convolution.enabled"
                  :disabled="config.output.pureDirect || !config.convolution.irFileId"
                  @change="updateConfigLive((d) => { d.convolution.enabled = ($event.target as HTMLInputElement).checked; }, true)"
                />
                <span>启用卷积</span>
              </label>
            </div>

            <div class="ir-file-box">
              <div v-if="config.convolution.irFileId" class="ir-info">
                <strong>{{ config.convolution.irDisplayName }}</strong>
                <p>
                  {{ ((config.convolution.irSampleRateHz ?? 0) / 1000).toFixed(1) }} kHz ·
                  {{ config.convolution.irChannels === 4 ? '4声道真立体声 IR' : config.convolution.irChannels === 2 ? '双声道立体声 IR' : '单声道 IR' }} ·
                  {{ config.convolution.irFrames?.toLocaleString() }} 采样点
                  <template v-if="irDurationMs"> ({{ irDurationMs }} ms)</template>
                </p>
              </div>
              <p v-else class="ir-empty">尚未导入脉冲响应文件。支持单声道或立体声 16/24/32-bit PCM 及 32/64-bit Float WAV（自动 Kaiser-Sinc 重采样匹配当前播放采样率）。</p>

              <div class="ir-actions">
                <button
                  type="button"
                  class="dsp-primary-btn"
                  :disabled="busyAction === 'pick-ir'"
                  @click="pickConvolutionIr"
                >
                  {{ busyAction === 'pick-ir' ? '校验导入中…' : '导入 REW .wav 脉冲响应' }}
                </button>
                <button
                  v-if="config.convolution.irFileId"
                  type="button"
                  class="dsp-ghost-btn"
                  :disabled="busyAction === 'clear-ir'"
                  @click="clearConvolutionIr"
                >
                  清除 IR
                </button>
              </div>
            </div>

            <div class="control-field">
              <div class="field-top">
                <label>卷积前级增益补偿 (Pre-Gain)</label>
                <span class="field-num">{{ config.convolution.preGainDb >= 0 ? '+' : '' }}{{ config.convolution.preGainDb.toFixed(1) }} dB</span>
              </div>
              <input
                type="range"
                min="-12"
                max="6"
                step="0.5"
                :disabled="config.output.pureDirect"
                :value="config.convolution.preGainDb"
                @input="updateConfigLive((d) => { d.convolution.preGainDb = Number(($event.target as HTMLInputElement).value); })"
              />
            </div>
          </div>
        </section>

        <!-- TAB 4: OUTPUT, COREAUDIO & UPNP -->
        <section v-else class="dsp-panel" role="tabpanel">
          <!-- Headroom & Dither -->
          <div class="dsp-card">
            <div class="card-head">
              <div>
                <h4>数字余量 (Headroom) 与 24-bit 抖动</h4>
                <p>提升低频或加载卷积前自动预留安全余量，杜绝数字削波与 0 dBFS 过载。</p>
              </div>
            </div>

            <div class="band-controls-grid">
              <div class="control-field">
                <label class="dsp-switch is-compact">
                  <input
                    type="checkbox"
                    :checked="config.headroom.mode === 'auto'"
                    :disabled="config.output.pureDirect"
                    @change="updateConfigLive((d) => { d.headroom.mode = ($event.target as HTMLInputElement).checked ? 'auto' : 'manual'; }, true)"
                  />
                  <span>自动估算安全余量 (Auto Headroom)</span>
                </label>
                <small class="field-hint">根据 PEQ 与等响度最大正向峰值自动衰减并留 1 dB 余量</small>
              </div>

              <div class="control-field">
                <div class="field-top">
                  <label>手动衰减 (Manual Headroom)</label>
                  <span class="field-num">{{ config.headroom.manualDb.toFixed(1) }} dB</span>
                </div>
                <input
                  type="range"
                  min="-18"
                  max="0"
                  step="0.5"
                  :disabled="config.output.pureDirect || config.headroom.mode === 'auto'"
                  :value="config.headroom.manualDb"
                  @input="updateConfigLive((d) => { d.headroom.manualDb = Number(($event.target as HTMLInputElement).value); })"
                />
              </div>
            </div>

            <div class="mode-segment is-three">
              <button type="button" :class="{ 'is-active': config.headroom.dither === 'tpdf' }" :disabled="config.output.pureDirect" @click="setDitherMode('tpdf')">
                TPDF 三角抖动（推荐）
              </button>
              <button type="button" :class="{ 'is-active': config.headroom.dither === 'rpdf' }" :disabled="config.output.pureDirect" @click="setDitherMode('rpdf')">
                RPDF 矩形抖动
              </button>
              <button type="button" :class="{ 'is-active': config.headroom.dither === 'none' }" :disabled="config.output.pureDirect" @click="setDitherMode('none')">
                关闭抖动
              </button>
            </div>
          </div>

          <!-- CoreAudio HAL Settings -->
          <div class="dsp-card">
            <div class="card-head">
              <div>
                <h4>CoreAudio HAL 独占硬件直出设置</h4>
                <p>绕过 macOS 系统混音器，自动切换 DAC 采样率并支持 Integer Mode 与 DSD DoP 透传。</p>
              </div>
              <button type="button" class="dsp-ghost-btn" :disabled="busyAction === 'refresh-devices'" @click="handleRefreshDevices">
                刷新本机 DAC
              </button>
            </div>

            <div class="toggle-grid">
              <label class="dsp-switch is-compact">
                <input
                  type="checkbox"
                  :checked="config.output.exclusiveMode"
                  @change="updateConfigLive((d) => { d.output.exclusiveMode = ($event.target as HTMLInputElement).checked; }, true)"
                />
                <span>独占模式 (Hog Mode)</span>
              </label>
              <label class="dsp-switch is-compact">
                <input
                  type="checkbox"
                  :checked="config.output.integerMode"
                  @change="updateConfigLive((d) => { d.output.integerMode = ($event.target as HTMLInputElement).checked; }, true)"
                />
                <span>物理整数模式 (Integer Mode)</span>
              </label>
              <label class="dsp-switch is-compact">
                <input
                  type="checkbox"
                  :checked="config.output.dopEnabled"
                  @change="updateConfigLive((d) => { d.output.dopEnabled = ($event.target as HTMLInputElement).checked; }, true)"
                />
                <span>Pure Direct 下 DSD DoP 透传</span>
              </label>
            </div>

            <div class="band-controls-grid">
              <div class="control-field">
                <div class="field-top">
                  <label>切采样率静音保护 (Resync Delay)</label>
                  <span class="field-num">{{ config.output.resyncDelayMs }} ms</span>
                </div>
                <input
                  type="range"
                  min="0"
                  max="1000"
                  step="50"
                  :value="config.output.resyncDelayMs"
                  @input="updateConfigLive((d) => { d.output.resyncDelayMs = Number(($event.target as HTMLInputElement).value); })"
                />
              </div>

              <div class="control-field">
                <label for="audio-rate-cap">输出采样率上限</label>
                <select
                  id="audio-rate-cap"
                  :value="config.output.maxSampleRateHz"
                  @change="updateConfigLive((d) => { d.output.maxSampleRateHz = Number(($event.target as HTMLSelectElement).value) as 0 | 192000 | 384000 | 768000; }, true)"
                >
                  <option :value="0">无限制（跟随 DAC 原生上限）</option>
                  <option :value="192000">192 kHz（兼容 RME 硬件 EQ/Loudness）</option>
                  <option :value="384000">384 kHz</option>
                  <option :value="768000">768 kHz（RME ADI-2/4 Pro SE 满速）</option>
                </select>
              </div>
            </div>

            <div v-if="snapshot.coreAudioDevices.length" class="device-list">
              <div
                v-for="dev in snapshot.coreAudioDevices"
                :key="dev.uid"
                class="device-row"
                :class="{ 'is-selected': currentZoneId === dev.zoneId }"
              >
                <div class="device-copy">
                  <strong>{{ dev.name }}</strong>
                  <small>
                    {{ dev.channels }}ch · {{ dev.transportType.toUpperCase() }} ·
                    最高 {{ Math.max(...dev.sampleRates, dev.activeSampleRate) / 1000 }} kHz
                    <template v-if="dev.supportsIntegerMode"> · Integer</template>
                  </small>
                </div>
                <button
                  type="button"
                  class="dsp-ghost-btn"
                  @click="emit('select-zone', dev.zoneId)"
                >
                  {{ currentZoneId === dev.zoneId ? '当前输出 ✓' : '设为输出' }}
                </button>
              </div>
            </div>
          </div>

          <!-- LAN UPnP Network Renderers (Aurender N200) -->
          <div class="dsp-card">
            <div class="card-head">
              <div>
                <h4>局域网 UPnP / DLNA 网播设备（如 Aurender N200）</h4>
                <p>在 Aurender Conductor 设置中开启 Network Renderer 后，点击自动发现或填入 N200 局域网 IP 即可推送 64-bit DSP 24-bit 无损流。</p>
              </div>
              <button
                type="button"
                class="dsp-primary-btn"
                :disabled="busyAction === 'discover-upnp'"
                @click="handleDiscoverUpnp"
              >
                {{ busyAction === 'discover-upnp' ? '扫描中…' : '扫描局域网 UPnP' }}
              </button>
            </div>

            <div class="control-field">
              <div class="field-top">
                <label>UPnP 调音推流缓存模式</label>
                <span class="field-num">{{ (config.output.upnpStreamingMode ?? 'realtime_tune') === 'full_cache' ? '发烧静默 · 整曲预缓存' : '1.0× 实时试调' }}</span>
              </div>
              <div class="mode-segment">
                <button
                  type="button"
                  :class="{ 'is-active': (config.output.upnpStreamingMode ?? 'realtime_tune') === 'realtime_tune' }"
                  @click="setUpnpStreamingMode('realtime_tune')"
                >
                  实时试调（1.5–2 秒生效）
                </button>
                <button
                  type="button"
                  :class="{ 'is-active': config.output.upnpStreamingMode === 'full_cache' }"
                  @click="setUpnpStreamingMode('full_cache')"
                >
                  整曲预缓存（发烧静默）
                </button>
              </div>
              <small class="field-hint">
                {{
                  config.output.upnpStreamingMode === 'full_cache'
                    ? '开启 64-bit 调音后起播 1 秒全速算完灌满 N200 缓存，播中网卡零活动；源直出模式始终自带整曲全速预缓存。'
                    : '开启 64-bit 调音后按 1.0× 实时推流，曲中随时拖滑块或 A/B 对比原声约 1.5–2 秒平滑生效；调定稿后可零中断切入「整曲预缓存」。'
                }}
              </small>
            </div>

            <form class="upnp-manual-form" @submit.prevent="handleAddManualUpnp">
              <input
                v-model="manualUpnpHost"
                type="text"
                placeholder="局域网 IP（如 192.168.1.88）"
                autocomplete="off"
                spellcheck="false"
              />
              <input
                v-model="manualUpnpPort"
                type="text"
                inputmode="numeric"
                placeholder="端口（可选）"
                class="port-input"
              />
              <input
                v-model="manualUpnpName"
                type="text"
                placeholder="设备名称（如 Aurender N200）"
              />
              <button
                type="submit"
                class="dsp-ghost-btn"
                :disabled="!manualUpnpHost.trim() || busyAction === 'add-upnp'"
              >
                {{ busyAction === 'add-upnp' ? '探测中…' : '手动添加' }}
              </button>
            </form>

            <div v-if="snapshot.upnpDevices.length" class="device-list">
              <div
                v-for="upnp in snapshot.upnpDevices"
                :key="upnp.udn"
                class="device-row"
                :class="{ 'is-selected': currentZoneId === upnp.zoneId }"
              >
                <div class="device-copy">
                  <strong>{{ upnp.friendlyName }}</strong>
                  <small>
                    {{ upnp.host }}:{{ upnp.port }}
                    <template v-if="upnp.manufacturer"> · {{ upnp.manufacturer }}</template>
                    <template v-if="upnp.supportsGapless"> · Gapless</template>
                    · {{ upnp.online ? '在线' : '离线' }}
                  </small>
                </div>
                <div class="device-row-actions">
                  <button type="button" class="dsp-ghost-btn" @click="emit('select-zone', upnp.zoneId)">
                    {{ currentZoneId === upnp.zoneId ? '当前输出 ✓' : '设为输出' }}
                  </button>
                  <button
                    v-if="upnp.manual"
                    type="button"
                    class="dsp-danger-btn"
                    @click="handleRemoveManualUpnp(upnp.udn)"
                  >
                    移除
                  </button>
                </div>
              </div>
            </div>
            <p v-else class="ir-empty">尚未发现局域网 UPnP 网播设备。请确认 Aurender N200 与 Mac mini 在同一局域网并开启 Network Renderer。</p>
          </div>
        </section>
      </div>
    </aside>
  </div>
  </Teleport>
</template>

<style scoped>
.dsp-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  display: flex;
  justify-content: flex-end;
  background: var(--mb-scrim, rgba(16, 18, 28, 0.34));
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
}

.dsp-drawer {
  width: min(760px, calc(100vw - 88px));
  min-width: min(560px, 94vw);
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--mb-glass-strong);
  border-left: 1px solid var(--mb-glass-border);
  box-shadow: -18px 0 48px rgba(0, 0, 0, 0.22);
  backdrop-filter: blur(36px) saturate(140%);
  -webkit-backdrop-filter: blur(36px) saturate(140%);
  color: var(--mb-text-primary);
  animation: dspDrawerIn 240ms cubic-bezier(0.32, 0.72, 0, 1);
}

@keyframes dspDrawerIn {
  from {
    transform: translateX(36px);
    opacity: 0;
  }
  to {
    transform: translateX(0);
    opacity: 1;
  }
}

.dsp-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  padding: 18px 22px 14px;
  border-bottom: 1px solid var(--mb-divider);
}

.dsp-title-row {
  display: flex;
  align-items: center;
  gap: 9px;
}

.dsp-header h3 {
  margin: 0;
  font-size: 17px;
  font-weight: 700;
  letter-spacing: -0.01em;
}

.dsp-engine-tag {
  font-size: 10.5px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-clear);
  color: var(--mb-text-secondary);
  font-variant-numeric: tabular-nums;
}

.dsp-engine-tag.is-ready {
  border-color: rgba(42, 182, 115, 0.45);
  color: #2ab673;
}

.dsp-subtitle {
  margin: 4px 0 0;
  font-size: 11.5px;
  color: var(--mb-text-secondary);
}

.dsp-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.pure-direct-btn {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 32px;
  padding: 0 12px;
  border-radius: 999px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-clear);
  color: var(--mb-text-primary);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  transition: transform 140ms cubic-bezier(0.23, 1, 0.32, 1), background-color 160ms ease, border-color 160ms ease;
}

.pure-direct-btn:active {
  transform: scale(0.97);
}

.pure-direct-btn.is-active {
  border-color: rgba(42, 182, 115, 0.65);
  background: rgba(42, 182, 115, 0.16);
}

.pd-led {
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--mb-text-tertiary);
}

.pure-direct-btn.is-active .pd-led {
  background: #2ab673;
  box-shadow: 0 0 8px rgba(42, 182, 115, 0.7);
}

.dsp-close-btn {
  width: 32px;
  height: 32px;
  border-radius: 10px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-clear);
  color: var(--mb-text-primary);
  font-size: 18px;
  line-height: 1;
  cursor: pointer;
  transition: transform 140ms cubic-bezier(0.23, 1, 0.32, 1);
}

.dsp-close-btn:active {
  transform: scale(0.95);
}

.dsp-body {
  flex: 1 1 auto;
  overflow-y: auto;
  padding: 16px 22px 28px;
  display: grid;
  align-content: start;
  gap: 14px;
}

.dsp-notice {
  margin: 0;
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-clear);
  font-size: 12px;
  color: var(--mb-text-secondary);
}

.dsp-notice.is-warning {
  border-color: rgba(230, 155, 40, 0.55);
  background: rgba(230, 155, 40, 0.12);
  color: var(--mb-warning, #f59e0b);
}

.dsp-error {
  margin: 0;
  padding: 9px 12px;
  border-radius: 10px;
  border: 1px solid var(--mb-danger);
  background: rgba(230, 68, 96, 0.1);
  color: var(--mb-danger);
  font-size: 12px;
}

.dsp-presets-bar {
  display: grid;
  gap: 8px;
}

.preset-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.preset-pill-wrap {
  display: inline-flex;
  align-items: center;
  border-radius: 999px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-clear);
  transition: border-color 140ms ease, background-color 140ms ease;
}

.preset-pill-wrap.is-active {
  border-color: var(--mb-accent);
  background: var(--mb-accent-soft);
}

.preset-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 11px;
  border-radius: 999px;
  border: none;
  background: transparent;
  color: var(--mb-text-primary);
  font-size: 12px;
  cursor: pointer;
  transition: transform 140ms cubic-bezier(0.23, 1, 0.32, 1);
}

.preset-pill:active {
  transform: scale(0.97);
}

.preset-pill.is-active {
  color: var(--mb-accent);
  font-weight: 600;
}

.preset-del {
  display: inline-grid;
  place-items: center;
  width: 20px;
  height: 20px;
  margin-right: 5px;
  border: none;
  border-radius: 999px;
  background: transparent;
  color: var(--mb-text-secondary);
  cursor: pointer;
  border-radius: 999px;
  font-size: 12px;
  opacity: 0.7;
}

.preset-del:hover {
  background: var(--mb-divider);
  opacity: 1;
}

.preset-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.save-preset-form {
  display: flex;
  gap: 8px;
}

.save-preset-form input,
.upnp-manual-form input,
.control-field select {
  flex: 1 1 auto;
  min-width: 0;
  height: 32px;
  padding: 0 10px;
  border-radius: 9px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-regular);
  color: var(--mb-text-primary);
  font: inherit;
  font-size: 12px;
}

.dsp-tabs {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 4px;
  padding: 4px;
  border-radius: 12px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-clear);
}

.dsp-tabs button {
  height: 32px;
  border: 0;
  border-radius: 9px;
  background: transparent;
  color: var(--mb-text-secondary);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: transform 130ms cubic-bezier(0.23, 1, 0.32, 1), background-color 150ms ease, color 150ms ease;
}

.dsp-tabs button:active {
  transform: scale(0.97);
}

.dsp-tabs button.is-active {
  background: var(--mb-glass-strong);
  color: var(--mb-text-primary);
  font-weight: 650;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.08);
}

.dsp-panel {
  display: grid;
  gap: 12px;
}

.dsp-card,
.band-editor-card {
  display: grid;
  gap: 12px;
  padding: 14px;
  border-radius: 14px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-clear);
}

.card-head,
.panel-row-between,
.band-editor-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.card-head h4 {
  margin: 0;
  font-size: 13.5px;
  font-weight: 650;
}

.card-head p {
  margin: 4px 0 0;
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--mb-text-secondary);
}

.dsp-switch {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  flex-shrink: 0;
}

.dsp-switch.is-compact {
  font-size: 12px;
}

.dsp-switch input {
  width: 15px;
  height: 15px;
  accent-color: var(--mb-accent);
  margin: 0;
}

.dsp-primary-btn,
.dsp-ghost-btn,
.dsp-danger-btn {
  height: 30px;
  padding: 0 12px;
  border-radius: 9px;
  font: inherit;
  font-size: 12px;
  font-weight: 550;
  cursor: pointer;
  flex-shrink: 0;
  transition: transform 140ms cubic-bezier(0.23, 1, 0.32, 1), opacity 140ms ease;
}

.dsp-primary-btn:active,
.dsp-ghost-btn:active,
.dsp-danger-btn:active {
  transform: scale(0.97);
}

.dsp-primary-btn {
  border: 0;
  background: var(--mb-accent);
  color: var(--mb-on-accent);
}

.dsp-ghost-btn {
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-regular);
  color: var(--mb-text-primary);
}

.dsp-ghost-btn.is-bound {
  border-color: var(--mb-accent);
  color: var(--mb-accent);
}

.dsp-danger-btn {
  border: 1px solid rgba(230, 68, 96, 0.4);
  background: rgba(230, 68, 96, 0.1);
  color: var(--mb-danger);
}

.dsp-primary-btn:disabled,
.dsp-ghost-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.band-chips {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 6px;
}

.band-chip {
  display: grid;
  gap: 1px;
  padding: 6px 8px;
  border-radius: 10px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-clear);
  color: var(--mb-text-primary);
  text-align: left;
  cursor: pointer;
  font-variant-numeric: tabular-nums;
  transition: transform 130ms cubic-bezier(0.23, 1, 0.32, 1), border-color 140ms ease;
}

.band-chip:active {
  transform: scale(0.97);
}

.band-chip b {
  font-size: 10px;
  color: var(--mb-text-secondary);
}

.band-chip span {
  font-size: 11.5px;
  font-weight: 600;
}

.band-chip small {
  font-size: 10.5px;
  color: var(--mb-text-secondary);
}

.band-chip.is-modified small {
  color: var(--mb-accent);
  font-weight: 600;
}

.band-chip.is-selected {
  border-color: var(--mb-accent);
  background: var(--mb-accent-soft);
}

.band-chip.is-muted {
  opacity: 0.5;
}

.band-controls-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px 16px;
}

.control-field {
  display: grid;
  gap: 5px;
}

.control-field label {
  font-size: 11.5px;
  color: var(--mb-text-secondary);
}

.field-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.field-num {
  font-size: 12px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  color: var(--mb-text-primary);
}

.field-hint {
  font-size: 10.5px;
  color: var(--mb-text-secondary);
  opacity: 0.85;
}

.control-field input[type='range'] {
  width: 100%;
  accent-color: var(--mb-accent);
  margin: 0;
}

.mode-segment {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 5px;
  padding: 4px;
  border-radius: 10px;
  background: var(--mb-glass-regular);
  border: 1px solid var(--mb-glass-border);
}

.mode-segment.is-three {
  grid-template-columns: repeat(3, minmax(0, 1fr));
}

.mode-segment button {
  min-height: 30px;
  padding: 4px 8px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--mb-text-secondary);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
  transition: transform 130ms cubic-bezier(0.23, 1, 0.32, 1), background-color 140ms ease;
}

.mode-segment button:active {
  transform: scale(0.97);
}

.mode-segment button.is-active {
  background: var(--mb-glass-strong);
  color: var(--mb-text-primary);
  font-weight: 600;
}

.tier-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.tier-card {
  display: grid;
  gap: 3px;
  padding: 10px 11px;
  border-radius: 11px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-regular);
  color: var(--mb-text-primary);
  text-align: left;
  cursor: pointer;
  transition: transform 130ms cubic-bezier(0.23, 1, 0.32, 1), border-color 140ms ease;
}

.tier-card:active {
  transform: scale(0.97);
}

.tier-card strong {
  font-size: 13px;
}

.tier-card small {
  font-size: 10.5px;
  color: var(--mb-text-secondary);
  font-variant-numeric: tabular-nums;
}

.tier-card.is-active {
  border-color: var(--mb-accent);
  background: var(--mb-accent-soft);
}

.loudness-scan-box,
.ir-file-box {
  display: grid;
  gap: 10px;
  padding: 11px 12px;
  border-radius: 11px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-regular);
}

.scan-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.scan-meta strong,
.ir-info strong {
  font-size: 12.5px;
}

.scan-meta p,
.ir-info p,
.ir-empty {
  margin: 3px 0 0;
  font-size: 11.5px;
  color: var(--mb-text-secondary);
  font-variant-numeric: tabular-nums;
}

.scan-current {
  color: var(--mb-accent) !important;
  max-width: 380px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.scan-bar-track {
  height: 5px;
  border-radius: 999px;
  background: var(--mb-divider);
  overflow: hidden;
}

.scan-bar-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--mb-accent);
  transition: width 220ms ease-out;
}

.ir-actions {
  display: flex;
  gap: 8px;
}

.toggle-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 10px 18px;
}

.upnp-manual-form {
  display: grid;
  grid-template-columns: minmax(130px, 1.2fr) 92px minmax(110px, 1fr) auto;
  gap: 7px;
}

.device-list {
  display: grid;
  gap: 7px;
}

.device-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 11px;
  border-radius: 10px;
  border: 1px solid var(--mb-glass-border);
  background: var(--mb-glass-regular);
}

.device-row.is-selected {
  border-color: var(--mb-accent);
  background: var(--mb-accent-soft);
}

.device-copy {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.device-copy strong {
  font-size: 12.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.device-copy small {
  font-size: 11px;
  color: var(--mb-text-secondary);
  font-variant-numeric: tabular-nums;
}

.device-row-actions {
  display: flex;
  gap: 6px;
}

@media (max-width: 660px) {
  .band-chips {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .band-controls-grid,
  .tier-grid,
  .upnp-manual-form {
    grid-template-columns: 1fr;
  }
}
</style>
