import { computed, ref, shallowRef } from 'vue';
import {
  createBuiltInAudioPresets,
  createDefaultAudioDspConfig,
  createEmptyAudioEngineTelemetry,
  createEmptyLoudnessStatus,
  type AudioBindDevicePresetRequest,
  type AudioDspConfig,
  type AudioEngineSnapshot,
  type AudioPeqBand,
  type AudioSavePresetRequest,
  type AudioUpnpAddManualRequest,
} from '@music-bridge/contracts';

function cloneConfig(config: AudioDspConfig): AudioDspConfig {
  return JSON.parse(JSON.stringify(config)) as AudioDspConfig;
}

function emptySnapshot(): AudioEngineSnapshot {
  return {
    engineAvailable: false,
    engineVersion: 'unavailable',
    activePresetId: 'builtin-pure-direct',
    recordingPureDirectLocked: false,
    config: createDefaultAudioDspConfig(),
    presets: createBuiltInAudioPresets(),
    devicePresetBindings: {},
    coreAudioDevices: [],
    upnpDevices: [],
    telemetry: createEmptyAudioEngineTelemetry(),
    loudnessStatus: createEmptyLoudnessStatus(),
  };
}

// Shared reactive singleton state across BottomPlayer, NowPlayingView, SettingsView, ZonePopover, and AudioDspDrawer.
const snapshot = shallowRef<AudioEngineSnapshot>(emptySnapshot());
const loaded = ref(false);
const loading = ref(false);
const busyAction = ref<string | null>(null);
const errorMessage = ref('');
let unsubscribeCoreEvents: (() => void) | null = null;
let pendingUpdateTimer: ReturnType<typeof setTimeout> | undefined;
let queuedConfig: AudioDspConfig | null = null;
let inFlightUpdates = 0;
let configEpoch = 0;
let lastPushAtMs = 0;
const LIVE_UPDATE_THROTTLE_MS = 30;

function cancelPendingConfigPush(): void {
  if (pendingUpdateTimer !== undefined) {
    clearTimeout(pendingUpdateTimer);
    pendingUpdateTimer = undefined;
  }
  queuedConfig = null;
  configEpoch += 1;
}

function ensureSubscribed(): void {
  if (unsubscribeCoreEvents !== null) return;
  if (typeof window === 'undefined' || typeof window.musicBridge?.onCoreEvent !== 'function') return;
  unsubscribeCoreEvents = window.musicBridge.onCoreEvent((event) => {
    if (event.event === 'core.ready') {
      if (window.musicBridgeAudio) {
        void loadState(true);
      }
      return;
    }
    if (event.event === 'audioEngine.changed') {
      // Do not overwrite user's in-flight drag edits while a debounced or in-flight config push is active.
      if (queuedConfig !== null || inFlightUpdates > 0) {
        snapshot.value = {
          ...event.payload.state,
          config: queuedConfig ?? snapshot.value.config,
        };
      } else {
        snapshot.value = event.payload.state;
      }
      loaded.value = true;
    }
  });
}

async function loadState(force = false): Promise<void> {
  ensureSubscribed();
  if (typeof window === 'undefined' || !window.musicBridgeAudio) return;
  if (loaded.value && !force) return;
  loading.value = true;
  errorMessage.value = '';
  try {
    const fresh = await window.musicBridgeAudio.getState();
    if (queuedConfig === null && inFlightUpdates === 0) {
      snapshot.value = fresh;
    } else {
      snapshot.value = { ...fresh, config: queuedConfig ?? snapshot.value.config };
    }
    loaded.value = true;
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '读取音频引擎状态失败';
  } finally {
    loading.value = false;
  }
}

async function flushQueuedConfig(): Promise<void> {
  if (pendingUpdateTimer !== undefined) {
    clearTimeout(pendingUpdateTimer);
    pendingUpdateTimer = undefined;
  }
  const next = queuedConfig;
  queuedConfig = null;
  if (!next || typeof window === 'undefined' || !window.musicBridgeAudio) return;
  const epochAtSend = configEpoch;
  inFlightUpdates += 1;
  lastPushAtMs = Date.now();
  try {
    const updated = await window.musicBridgeAudio.updateConfig(next);
    if (queuedConfig === null && epochAtSend === configEpoch) {
      snapshot.value = updated;
    }
    errorMessage.value = '';
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '更新 DSP 参数失败';
    if (queuedConfig === null && epochAtSend === configEpoch) {
      // Roll back optimistic state to backend truth on validation or IPC failure.
      void loadState(true);
    }
  } finally {
    inFlightUpdates = Math.max(0, inFlightUpdates - 1);
    // If newer drag values arrived while this IPC was in flight, schedule trailing flush immediately!
    if (queuedConfig !== null && pendingUpdateTimer === undefined) {
      const remaining = Math.max(0, LIVE_UPDATE_THROTTLE_MS - (Date.now() - lastPushAtMs));
      pendingUpdateTimer = setTimeout(() => {
        pendingUpdateTimer = undefined;
        void flushQueuedConfig();
      }, remaining);
    }
  }
}

function updateConfigLive(mutator: (draft: AudioDspConfig) => void, immediate = false): void {
  const draft = cloneConfig(queuedConfig ?? snapshot.value.config);
  mutator(draft);
  queuedConfig = draft;
  configEpoch += 1;
  snapshot.value = {
    ...snapshot.value,
    config: draft,
  };
  if (immediate) {
    if (pendingUpdateTimer !== undefined) {
      clearTimeout(pendingUpdateTimer);
      pendingUpdateTimer = undefined;
    }
    void flushQueuedConfig();
    return;
  }
  // Audit #11: leading + interval throttle (30 ms) instead of debounce so continuous EQ drags stream live!
  const elapsed = Date.now() - lastPushAtMs;
  if (elapsed >= LIVE_UPDATE_THROTTLE_MS && inFlightUpdates === 0) {
    if (pendingUpdateTimer !== undefined) {
      clearTimeout(pendingUpdateTimer);
      pendingUpdateTimer = undefined;
    }
    void flushQueuedConfig();
    return;
  }
  if (pendingUpdateTimer === undefined) {
    const waitMs = Math.max(10, LIVE_UPDATE_THROTTLE_MS - elapsed);
    pendingUpdateTimer = setTimeout(() => {
      pendingUpdateTimer = undefined;
      void flushQueuedConfig();
    }, waitMs);
  }
}

async function runAction<T>(
  name: string,
  work: () => Promise<T>,
  applySnapshot?: (result: T) => void,
): Promise<T | null> {
  if (typeof window === 'undefined' || !window.musicBridgeAudio) {
    errorMessage.value = '当前会话未启用原生音频引擎接口。';
    return null;
  }
  busyAction.value = name;
  errorMessage.value = '';
  try {
    const result = await work();
    if (applySnapshot) applySnapshot(result);
    return result;
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '操作执行失败';
    return null;
  } finally {
    if (busyAction.value === name) busyAction.value = null;
  }
}

export function disposeAudioEngineSubscription(): void {
  cancelPendingConfigPush();
  unsubscribeCoreEvents?.();
  unsubscribeCoreEvents = null;
}

export function useAudioEngine() {
  ensureSubscribed();

  const available = computed(() => typeof window !== 'undefined' && Boolean(window.musicBridgeAudio));
  const config = computed(() => snapshot.value.config);
  const telemetry = computed(() => snapshot.value.telemetry);
  const loudnessStatus = computed(() => snapshot.value.loudnessStatus);
  const recordingPureDirectLocked = computed(() => snapshot.value.recordingPureDirectLocked === true);
  const isDspEngaged = computed(() => {
    const c = snapshot.value.config;
    if (c.output.pureDirect || snapshot.value.recordingPureDirectLocked === true) return false;
    const peqActive =
      c.peq.enabled &&
      c.peq.bands.some((b) => b.enabled && (Math.abs(b.gainDb) > 0.01 || b.type === 'low_pass' || b.type === 'high_pass'));
    const loudActive =
      c.loudness.enabled &&
      ((c.loudness.mode === 'scene_tier' && c.loudness.tier !== 'off') ||
        c.loudness.mode === 'volume_dynamic');
    const convActive = c.convolution.enabled && Boolean(c.convolution.irFileId);
    const levelActive = c.volumeLeveling.enabled;
    return peqActive || loudActive || convActive || levelActive;
  });

  return {
    available,
    snapshot,
    config,
    telemetry,
    loudnessStatus,
    recordingPureDirectLocked,
    loaded,
    loading,
    busyAction,
    errorMessage,
    isDspEngaged,
    loadState,
    updateConfigLive,
    flushNow: flushQueuedConfig,
    applyPreset: (presetId: string) => {
      cancelPendingConfigPush();
      return runAction('preset', () => window.musicBridgeAudio!.applyPreset(presetId), (s) => {
        cancelPendingConfigPush();
        snapshot.value = s;
      });
    },
    savePreset: (request: AudioSavePresetRequest) =>
      runAction('save-preset', () => window.musicBridgeAudio!.savePreset(request), (s) => {
        snapshot.value = s;
      }),
    deletePreset: (presetId: string) =>
      runAction('delete-preset', () => window.musicBridgeAudio!.deletePreset(presetId), (s) => {
        snapshot.value = s;
      }),
    bindDevicePreset: (request: AudioBindDevicePresetRequest) =>
      runAction('bind-preset', () => window.musicBridgeAudio!.bindDevicePreset(request), (s) => {
        snapshot.value = s;
      }),
    pickConvolutionIr: () => {
      cancelPendingConfigPush();
      return runAction('pick-ir', () => window.musicBridgeAudio!.pickConvolutionIr(), (res) => {
        if (!res.cancelled) {
          cancelPendingConfigPush();
          snapshot.value = res.snapshot;
        }
      });
    },
    clearConvolutionIr: () => {
      cancelPendingConfigPush();
      return runAction('clear-ir', () => window.musicBridgeAudio!.clearConvolutionIr(), (s) => {
        cancelPendingConfigPush();
        snapshot.value = s;
      });
    },
    refreshDevices: () =>
      runAction('refresh-devices', () => window.musicBridgeAudio!.refreshDevices(), (s) => {
        snapshot.value = s;
      }),
    discoverUpnp: () =>
      runAction('discover-upnp', () => window.musicBridgeAudio!.discoverUpnp(), (s) => {
        snapshot.value = s;
      }),
    addManualUpnp: (request: AudioUpnpAddManualRequest) =>
      runAction('add-upnp', () => window.musicBridgeAudio!.addManualUpnp(request), (s) => {
        snapshot.value = s;
      }),
    removeManualUpnp: (udn: string) =>
      runAction('remove-upnp', () => window.musicBridgeAudio!.removeManualUpnp(udn), (s) => {
        snapshot.value = s;
      }),
    startLoudnessScan: () =>
      runAction('loudness-scan', () => window.musicBridgeAudio!.startLoudnessScan(), (loudStatus) => {
        snapshot.value = {
          ...snapshot.value,
          loudnessStatus: loudStatus,
        };
      }),
    stopLoudnessScan: () =>
      runAction('loudness-stop', () => window.musicBridgeAudio!.stopLoudnessScan(), (loudStatus) => {
        snapshot.value = {
          ...snapshot.value,
          loudnessStatus: loudStatus,
        };
      }),
    resetClipCounter: () =>
      runAction('reset-clip', () => window.musicBridgeAudio!.resetClipCounter(), (nextTelemetry) => {
        snapshot.value = {
          ...snapshot.value,
          telemetry: nextTelemetry,
        };
      }),
  };
}

// --- RBJ Audio EQ Cookbook magnitude evaluation (exact match to native C++20 engine) ---

interface BiquadCoeffs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

function computeRbjBiquad(
  type: AudioPeqBand['type'],
  freqHz: number,
  gainDb: number,
  q: number,
  sampleRateHz: number,
): BiquadCoeffs {
  const fs = Math.max(44100, sampleRateHz);
  const f0 = Math.max(10, Math.min(fs * 0.45, freqHz));
  const w0 = (2 * Math.PI * f0) / fs;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const Q = Math.max(0.1, Math.min(20, q));
  const A = Math.pow(10, gainDb / 40);
  // Matches C++20 native engine: Q-parameterized RBJ alpha = sinW0 / (2 * Q) for ALL filter types (zero NaN at high Q!).
  const alpha = sinW0 / (2 * Q);

  let b0 = 1;
  let b1 = 0;
  let b2 = 0;
  let a0 = 1;
  let a1 = 0;
  let a2 = 0;

  if (type === 'peaking') {
    b0 = 1 + alpha * A;
    b1 = -2 * cosW0;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cosW0;
    a2 = 1 - alpha / A;
  } else if (type === 'low_shelf') {
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha);
    b1 = 2 * A * (A - 1 - (A + 1) * cosW0);
    b2 = A * (A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha);
    a0 = A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha;
    a1 = -2 * (A - 1 + (A + 1) * cosW0);
    a2 = A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha;
  } else if (type === 'high_shelf') {
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    b0 = A * (A + 1 + (A - 1) * cosW0 + twoSqrtAAlpha);
    b1 = -2 * A * (A - 1 + (A + 1) * cosW0);
    b2 = A * (A + 1 + (A - 1) * cosW0 - twoSqrtAAlpha);
    a0 = A + 1 - (A - 1) * cosW0 + twoSqrtAAlpha;
    a1 = 2 * (A - 1 - (A + 1) * cosW0);
    a2 = A + 1 - (A - 1) * cosW0 - twoSqrtAAlpha;
  } else if (type === 'low_pass') {
    b0 = (1 - cosW0) / 2;
    b1 = 1 - cosW0;
    b2 = (1 - cosW0) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosW0;
    a2 = 1 - alpha;
  } else if (type === 'high_pass') {
    b0 = (1 + cosW0) / 2;
    b1 = -(1 + cosW0);
    b2 = (1 + cosW0) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosW0;
    a2 = 1 - alpha;
  }

  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

function evalBiquadDb(coeffs: BiquadCoeffs, freqHz: number, sampleRateHz: number): number {
  const w = (2 * Math.PI * freqHz) / Math.max(44100, sampleRateHz);
  const cos1 = Math.cos(-w);
  const sin1 = Math.sin(-w);
  const cos2 = Math.cos(-2 * w);
  const sin2 = Math.sin(-2 * w);
  const numRe = coeffs.b0 + coeffs.b1 * cos1 + coeffs.b2 * cos2;
  const numIm = coeffs.b1 * sin1 + coeffs.b2 * sin2;
  const denRe = 1 + coeffs.a1 * cos1 + coeffs.a2 * cos2;
  const denIm = coeffs.a1 * sin1 + coeffs.a2 * sin2;
  const magSq = (numRe * numRe + numIm * numIm) / Math.max(1e-24, denRe * denRe + denIm * denIm);
  return 10 * Math.log10(Math.max(1e-12, magSq));
}

export function evaluateBandCurveDb(
  band: AudioPeqBand,
  freqs: readonly number[],
  sampleRateHz = 96000,
): number[] {
  if (!band.enabled) return freqs.map(() => 0);
  const c = computeRbjBiquad(band.type, band.frequencyHz, band.gainDb, band.q, sampleRateHz);
  return freqs.map((f) => evalBiquadDb(c, f, sampleRateHz));
}

export function evaluateLoudnessCurveDb(
  config: AudioDspConfig,
  freqs: readonly number[],
  sampleRateHz = 96000,
): number[] {
  if (config.output.pureDirect || !config.loudness.enabled) return freqs.map(() => 0);
  let bassGain = 0;
  let bassFreq = 85;
  let trebleGain = 0;
  let trebleFreq = 10000;
  if (config.loudness.mode === 'scene_tier') {
    if (config.loudness.tier === 'off') return freqs.map(() => 0);
    const tier = config.loudness.tier === 'gentle' ? config.loudness.gentleCurve : config.loudness.nightCurve;
    bassGain = tier.bassGainDb;
    bassFreq = tier.bassFreqHz;
    trebleGain = tier.trebleGainDb;
    trebleFreq = tier.trebleFreqHz;
  } else {
    const ref = config.loudness.referenceVolumeDb;
    const low = Math.min(config.loudness.maxAttenuationDb, ref - 1);
    const atten = Math.max(0, ref - config.output.softwareVolumeDb);
    const scale = Math.max(0, Math.min(1, atten / Math.max(1, ref - low)));
    bassGain = config.loudness.nightCurve.bassGainDb * scale;
    bassFreq = config.loudness.nightCurve.bassFreqHz;
    trebleGain = config.loudness.nightCurve.trebleGainDb * scale;
    trebleFreq = config.loudness.nightCurve.trebleFreqHz;
  }
  const lowC = computeRbjBiquad('low_shelf', bassFreq, bassGain, 0.707, sampleRateHz);
  const highC = computeRbjBiquad('high_shelf', trebleFreq, trebleGain, 0.707, sampleRateHz);
  return freqs.map((f) => evalBiquadDb(lowC, f, sampleRateHz) + evalBiquadDb(highC, f, sampleRateHz));
}

export function evaluateTotalCurveDb(
  config: AudioDspConfig,
  freqs: readonly number[],
  sampleRateHz = 96000,
): { peqDb: number[]; loudnessDb: number[]; totalDb: number[] } {
  const loudnessDb = evaluateLoudnessCurveDb(config, freqs, sampleRateHz);
  const peqDb = freqs.map(() => 0);
  if (!config.output.pureDirect && config.peq.enabled) {
    for (const band of config.peq.bands) {
      if (!band.enabled) continue;
      const c = computeRbjBiquad(band.type, band.frequencyHz, band.gainDb, band.q, sampleRateHz);
      for (let i = 0; i < freqs.length; i++) {
        peqDb[i]! += evalBiquadDb(c, freqs[i]!, sampleRateHz);
      }
    }
  }
  const totalDb = freqs.map((_, i) => peqDb[i]! + loudnessDb[i]!);
  return { peqDb, loudnessDb, totalDb };
}
