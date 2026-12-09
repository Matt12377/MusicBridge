<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  ACOUSTICS_LEVEL_STEPS_DBFS,
  type AcousticsAuditionPreference,
  type AcousticsCalDirection,
  type AcousticsCalOrientation,
  type AcousticsExportFormat,
  type AcousticsLevelStepDbfs,
  type AcousticsOutputPathKind,
  type AcousticsPlanTemplate,
  type AcousticsPositionSpec,
  type AcousticsRelState,
  type AcousticsSweepTier,
  type AudioRoomCorrectionScope,
  type PublicRoonZone,
} from '@music-bridge/contracts';
import { useAcoustics } from '../../composables/useAcoustics.js';
import { useAudioEngine } from '../../composables/useAudioEngine.js';
import AcousticsChartCanvas from './AcousticsChartCanvas.vue';

const props = defineProps<{
  zones: readonly PublicRoonZone[];
  selectedZone?: PublicRoonZone;
}>();

const emit = defineEmits<{
  'open-audio-dsp': [];
}>();

const acoustics = useAcoustics();
const audioEngine = useAudioEngine();

type WizardStep = 1 | 2 | 3 | 4 | 5;
const activeStep = ref<WizardStep>(1);
const proWorkbenchOpen = ref(false);
const remotePanelOpen = ref(false);

// Step 1: Room & Chain form state
const roomName = ref('主听音室');
const roomLengthM = ref('5.2');
const roomWidthM = ref('4.0');
const roomHeightM = ref('2.8');
const openAreaNote = ref('已完成房间声学装修，APC460L 硬件保持旁路不入链');
const outputDeviceLabel = ref('Mac (Mousa) → LAN → Aurender N200');
const dacLabel = ref('RME ADI-2/4 Pro SE (USB)');
const dacDspNote = ref('RME 内部 EQ/Loudness 关闭，由 Mousa 64-bit 统一处理');
const preampLabel = ref('Audio Research LS28 (XLR)');
const preampKnobPosition = ref('10 点钟方向（固定不拧动）');
const powerAmpLabel = ref('McIntosh MC312');
const speakersLabel = ref('Spendor Classic 100');
const relModel = ref('REL T/9x（高电平单炮）');
const relState = ref<AcousticsRelState>('on');
const externalProcessorNote = ref('APC460L 硬件已完全旁路，仅使用其原配 XLR 测量麦与校准文件');

const outputPathKind = ref<AcousticsOutputPathKind>('upnp_n200');
const outputZoneId = ref('');
const sampleRateHz = ref<number>(48000);
const referenceSpeaker = ref<'left' | 'right'>('left');
const inputDeviceUid = ref('');
const inputStreamIndex = ref<number>(0);
const inputPhysicalChannel = ref<number>(0);
const microphoneModel = ref('SineMedia APC460L 配套 XLR 测量麦');
const microphoneOrientation = ref<AcousticsCalOrientation>('free_field_0deg');
const selectedCalId = ref<string>('');
const hardwareGainNote = ref('声卡话放增益固定，测量期间不拧动旋钮');
const phantom48vReady = ref(true);

// Optional manual SPL offset
const manualSplOpen = ref(false);
const manualSplDb = ref('75.0');
const manualSplRms = ref('-24.0');
const manualSplWeighting = ref<'C' | 'Z' | 'A'>('C');
const manualSplSource = ref('手持声压计（慢速 C 计权）');

// Step 2: Safety & Level state
const directMonitorConfirmedOff = ref(false);
const phantom48vConfirmed = ref(false);
const selectedLevelDbfs = ref<AcousticsLevelStepDbfs>(-36);
const onsiteLevelConfirmed = ref(false);

// Step 3: Plan & Point Measurement state
const planTemplate = ref<AcousticsPlanTemplate>('five_point_default');
const planPurpose = ref<'room_correction' | 'measure_only'>('room_correction');
const sweepTier = ref<AcousticsSweepTier>('balanced_6s');
const standMarkerNote = ref('麦克风水平指向两只主音箱中线，主听音位测量完毕后保持支架不动');

// Step 4: Candidate & Audition state
const strengthPercent = ref(100);
const auditionTrackTitle = ref('当前正在播放曲目（同路径试听）');
const auditionStartSec = ref(30);
const auditionDurationSec = ref<15 | 30 | 60>(30);
const auditionLevelConfirmed = ref(false);
const auditionNote = ref('');

// Step 5: Reverification & Adoption state
const reverifyScope = ref<Exclude<AudioRoomCorrectionScope, 'none'>>('sweet_spot');
const confirmBypassLegacyDsp = ref(false);

// Mobile LAN remote grant state
const pairedMobileDevices = ref<Array<{ deviceId: string; deviceName: string }>>([]);
const selectedRemoteDeviceId = ref('');
const remoteRemainingDisplay = ref(0);
let remoteCountdownTimer: ReturnType<typeof setInterval> | null = null;

const stepItems: ReadonlyArray<{ num: WizardStep; title: string; subtitle: string }> = [
  { num: 1, title: '1. 选系统与麦', subtitle: '听音链 · 声卡口 · .cal' },
  { num: 2, title: '2. 查安全电平', subtitle: '防啸叫 · 阶梯试测' },
  { num: 3, title: '3. 按位置测量', subtitle: '5 点单座 · 主位压轴' },
  { num: 4, title: '4. 听原声与候选', subtitle: 'B 原声保护 · A/B 对比' },
  { num: 5, title: '5. 复测与采用', subtitle: '三曲线验证 · 显式绑定' },
];

const availableOutputZones = computed(() => {
  const list: Array<{ id: string; label: string; kind: AcousticsOutputPathKind }> = [];
  for (const upnp of audioEngine.snapshot.value.upnpDevices) {
    list.push({
      id: `upnp:${upnp.udn}`,
      label: `${upnp.friendlyName} (UPnP 网播 · ${upnp.host})`,
      kind: 'upnp_n200',
    });
  }
  for (const dev of audioEngine.snapshot.value.coreAudioDevices) {
    list.push({
      id: `coreaudio:${dev.uid}`,
      label: `${dev.name} (本机 CoreAudio DAC)`,
      kind: 'coreaudio_duplex',
    });
  }
  for (const z of props.zones) {
    if (!list.some((item) => item.id === z.zoneId)) {
      list.push({
        id: z.zoneId,
        label: z.displayName,
        kind: z.zoneId.startsWith('upnp:') ? 'upnp_n200' : 'coreaudio_duplex',
      });
    }
  }
  if (!list.length) {
    list.push({
      id: 'upnp:aurender-n200',
      label: 'Aurender N200 (局域网 UPnP 待发现)',
      kind: 'upnp_n200',
    });
  }
  return list;
});

const selectedInputDevice = computed(
  () => acoustics.snapshot.value.inputDevices.find((d) => d.uid === inputDeviceUid.value) ?? null,
);

const availableChannelsForSelectedDevice = computed(() => {
  const dev = selectedInputDevice.value;
  if (!dev) return [{ index: 0, streamIndex: 0, label: 'Ch 1 (Mic / XLR 1)' }];
  const out: Array<{ index: number; streamIndex: number; label: string }> = [];
  let flat = 0;
  for (const stream of dev.streams) {
    for (let c = 0; c < stream.channelCount; c++) {
      const label = stream.channelLabels[c] ?? `Ch ${stream.startingChannel + c}`;
      out.push({
        index: flat,
        streamIndex: stream.streamIndex,
        label: `${label} (流 #${stream.streamIndex + 1} · ${stream.isInterleaved ? '交织' : '非交织'})`,
      });
      flat += 1;
    }
  }
  return out.length ? out : [{ index: 0, streamIndex: 0, label: 'Ch 1' }];
});

const activeCalibration = computed(
  () =>
    acoustics.snapshot.value.calibrations.find((c) => c.calId === selectedCalId.value) ??
    acoustics.snapshot.value.calibrations[acoustics.snapshot.value.calibrations.length - 1] ??
    null,
);

function positionStatus(pos: AcousticsPositionSpec): 'completed' | 'running' | 'failed' | 'pending' {
  if (pos.items.length > 0 && pos.items.every((it) => it.status === 'completed')) return 'completed';
  if (pos.items.some((it) => it.status === 'running')) return 'running';
  if (pos.items.some((it) => it.status === 'failed')) return 'failed';
  return 'pending';
}

const currentPlanPositionIndex = computed(() => {
  const plan = acoustics.snapshot.value.activePlan;
  if (!plan || !plan.positions.length) return -1;
  const idx = plan.positions.findIndex((p) => positionStatus(p) !== 'completed');
  return idx >= 0 ? idx : plan.positions.length - 1;
});

const currentPlanPosition = computed(() => {
  const plan = acoustics.snapshot.value.activePlan;
  if (!plan || currentPlanPositionIndex.value < 0) return null;
  return plan.positions[currentPlanPositionIndex.value] ?? null;
});

const completedPositionCount = computed(() => {
  const plan = acoustics.snapshot.value.activePlan;
  if (!plan) return 0;
  return plan.positions.filter((p) => positionStatus(p) === 'completed').length;
});

const candidateMaxCutDb = computed(() => {
  const cand = acoustics.latestCandidate.value;
  if (!cand) return 0;
  return Math.max(0, ...[...cand.leftBands, ...cand.rightBands].map((b) => Math.abs(Math.min(0, b.gainDb))));
});

const candidateCutSpecs = computed(() =>
  (acoustics.latestCandidate.value?.peakSpecs ?? []).filter((p) => p.action === 'cut'),
);

const candidateSkippedSpecs = computed(() =>
  (acoustics.latestCandidate.value?.peakSpecs ?? []).filter((p) => p.action !== 'cut'),
);

const sessionStateLabel = computed(() => {
  const map: Record<string, string> = {
    draft: '空闲就绪',
    preflight: '安全与电平预检',
    awaiting_confirm: '等待本测点确认',
    countdown_sync: '声学同步倒计时',
    capturing: '正在发声扫频',
    analyzing: '声学分析计算中',
    candidate_ready: '候选方案已生成',
    auditioning: 'A/B 同路径试听中',
    reverifying: '分层复测验证中',
    stopping: '正在急停静音',
    ended: '本轮已完成',
  };
  return map[acoustics.snapshot.value.sessionState] ?? acoustics.snapshot.value.sessionState;
});

const verdictLabel = computed(() => {
  const v = acoustics.latestReverification.value?.verdict;
  if (v === 'reproducible_improvement') return { text: '可复现改善 · 可安全采用', cls: 'is-pass' };
  if (v === 'no_clear_difference') return { text: '接近无明显差异 · 可结合听感决定', cls: 'is-warn' };
  if (v === 'insufficient_evidence') return { text: '证据不足 · 建议补测后再采用', cls: 'is-warn' };
  if (v === 'local_regression') return { text: '检测到局部变差 · 阻止自动采用', cls: 'is-fail' };
  if (v === 'prediction_mismatch') return { text: '预测与实测偏差超限 · 阻止自动采用', cls: 'is-fail' };
  if (v === 'incomparable_or_unsafe') return { text: '复测不可比或存在安全异常 · 禁止采用', cls: 'is-fail' };
  return null;
});

const adoptionBlockedByVerdict = computed(() => {
  const v = acoustics.latestReverification.value?.verdict;
  return v !== 'reproducible_improvement' && v !== 'no_clear_difference';
});

async function refreshPairedMobileDevices(): Promise<void> {
  if (typeof window === 'undefined' || !window.musicBridgeMobile) return;
  try {
    const mobileState = await window.musicBridgeMobile.getMobileConnectionSettings();
    pairedMobileDevices.value = mobileState.devices
      .filter((d) => !d.revoked)
      .map((d) => ({ deviceId: d.deviceId, deviceName: d.deviceName }));
    if (!selectedRemoteDeviceId.value && pairedMobileDevices.value.length > 0) {
      selectedRemoteDeviceId.value = pairedMobileDevices.value[0]!.deviceId;
    }
  } catch {
    // Mobile service may be off; non-fatal.
  }
}

function syncFromSnapshot(): void {
  const snap = acoustics.snapshot.value;
  const room = acoustics.activeRoom.value;
  if (room) {
    roomName.value = room.name;
    if (room.dimensionsMeters) {
      roomLengthM.value = String(room.dimensionsMeters.length);
      roomWidthM.value = String(room.dimensionsMeters.width);
      roomHeightM.value = String(room.dimensionsMeters.height);
    }
    openAreaNote.value = room.openAreaNote;
    outputDeviceLabel.value = room.chain.outputDeviceLabel;
    dacLabel.value = room.chain.dacLabel;
    dacDspNote.value = room.chain.dacDspNote;
    preampLabel.value = room.chain.preampLabel;
    preampKnobPosition.value = room.chain.preampKnobPosition ?? '';
    powerAmpLabel.value = room.chain.powerAmpLabel;
    speakersLabel.value = room.chain.speakersLabel;
    relModel.value = room.chain.relModel;
    relState.value = room.chain.relState;
    externalProcessorNote.value = room.chain.externalProcessorNote;
  }
  if (snap.activePath) {
    outputPathKind.value = snap.activePath.outputPathKind;
    outputZoneId.value = snap.activePath.outputZoneId;
    sampleRateHz.value = snap.activePath.sampleRateHz;
    referenceSpeaker.value = snap.activePath.referenceSpeaker;
    inputDeviceUid.value = snap.activePath.inputDeviceUid;
    inputStreamIndex.value = snap.activePath.inputStreamIndex;
    inputPhysicalChannel.value = snap.activePath.inputPhysicalChannel;
    microphoneModel.value = snap.activePath.microphoneModel;
    microphoneOrientation.value = snap.activePath.microphoneOrientation;
    if (snap.activePath.calibrationId) selectedCalId.value = snap.activePath.calibrationId;
  } else {
    if (!outputZoneId.value && availableOutputZones.value.length > 0) {
      const preferred =
        availableOutputZones.value.find((z) => z.kind === 'upnp_n200') ?? availableOutputZones.value[0]!;
      outputZoneId.value = preferred.id;
      outputPathKind.value = preferred.kind;
    }
    if (!inputDeviceUid.value && snap.inputDevices.length > 0) {
      const nonVirtual = snap.inputDevices.find((d) => !d.isLikelyLoopbackOrVirtual) ?? snap.inputDevices[0]!;
      inputDeviceUid.value = nonVirtual.uid;
    }
  }
  if (!selectedCalId.value && snap.calibrations.length > 0) {
    selectedCalId.value = snap.calibrations[snap.calibrations.length - 1]!.calId;
  }
}

watch(() => acoustics.snapshot.value.sessionRevision, () => {
  syncFromSnapshot();
});

onMounted(async () => {
  await Promise.all([acoustics.loadState(true), audioEngine.loadState(), refreshPairedMobileDevices()]);
  syncFromSnapshot();
  remoteCountdownTimer = setInterval(() => {
    const exp = acoustics.snapshot.value.remoteControl.expiresAtIso;
    if (!acoustics.snapshot.value.remoteControl.active || !exp) {
      remoteRemainingDisplay.value = 0;
      return;
    }
    remoteRemainingDisplay.value = Math.max(0, Math.floor((Date.parse(exp) - Date.now()) / 1000));
  }, 1000);
});

onUnmounted(() => {
  if (remoteCountdownTimer) clearInterval(remoteCountdownTimer);
});

function formatMmSs(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

async function handleSaveRoomAndPath(): Promise<void> {
  const len = Number(roomLengthM.value);
  const wid = Number(roomWidthM.value);
  const hgt = Number(roomHeightM.value);
  const saved = await acoustics.saveRoom({
    ...(acoustics.activeRoom.value ? { roomId: acoustics.activeRoom.value.roomId } : {}),
    name: roomName.value.trim() || '主听音室',
    dimensionsMeters:
      Number.isFinite(len) && Number.isFinite(wid) && Number.isFinite(hgt) && len > 0 && wid > 0 && hgt > 0
        ? { length: len, width: wid, height: hgt }
        : null,
    openAreaNote: openAreaNote.value.trim(),
    chain: {
      outputDeviceLabel: outputDeviceLabel.value.trim() || 'Aurender N200',
      outputSource: 'user_confirmed',
      dacLabel: dacLabel.value.trim() || 'RME ADI-2/4 Pro SE',
      dacDspNote: dacDspNote.value.trim(),
      dacSource: 'user_confirmed',
      preampLabel: preampLabel.value.trim() || 'Audio Research LS28',
      preampKnobPosition: preampKnobPosition.value.trim() || null,
      preampSource: 'user_confirmed',
      powerAmpLabel: powerAmpLabel.value.trim() || 'McIntosh MC312',
      speakersLabel: speakersLabel.value.trim() || 'Spendor Classic 100',
      relModel: relModel.value.trim() || 'REL T/9x',
      relState: relState.value,
      relSource: 'user_confirmed',
      externalProcessorNote: externalProcessorNote.value.trim(),
    },
  });
  if (!saved) return;
  const roomId = saved.activeRoomId ?? saved.rooms[0]?.roomId;
  if (!roomId) return;
  const chosenChannel = availableChannelsForSelectedDevice.value.find((c) => c.index === inputPhysicalChannel.value);
  await acoustics.setPathConfig({
    roomId,
    inputDeviceUid: inputDeviceUid.value || 'unselected-input',
    inputStreamIndex: chosenChannel?.streamIndex ?? inputStreamIndex.value,
    inputPhysicalChannel: inputPhysicalChannel.value,
    inputType: 'mic',
    microphoneModel: microphoneModel.value.trim() || 'XLR 测量麦克风',
    microphoneOrientation: microphoneOrientation.value,
    calibrationId: selectedCalId.value || null,
    hardwareGainNote: hardwareGainNote.value.trim(),
    phantom48vStatus: phantom48vReady.value ? 'on' : 'unknown',
    phantom48vSource: 'user_confirmed',
    outputPathKind: outputPathKind.value,
    outputZoneId: outputZoneId.value || 'upnp:aurender-n200',
    sampleRateHz: sampleRateHz.value,
    referenceSpeaker: referenceSpeaker.value,
  });
}

async function handleConfirmCalDirection(direction: AcousticsCalDirection): Promise<void> {
  const cal = activeCalibration.value;
  if (!cal) return;
  await acoustics.confirmCalibrationDirection(cal.calId, direction, microphoneOrientation.value);
}

async function handleSaveManualSpl(): Promise<void> {
  const spl = Number(manualSplDb.value);
  const rms = Number(manualSplRms.value);
  if (!Number.isFinite(spl) || !Number.isFinite(rms)) return;
  await acoustics.setManualSplOffset({
    referenceSplDb: spl,
    measuredRmsDbfs: rms,
    weighting: manualSplWeighting.value,
    integrationMs: 1000,
    sourceLabel: manualSplSource.value.trim() || '手持声压计',
  });
  manualSplOpen.value = false;
}

async function handleRunFeedbackGuard(): Promise<void> {
  await acoustics.runFeedbackGuard({
    directMonitorConfirmedOff: directMonitorConfirmedOff.value,
    phantom48vConfirmed: phantom48vConfirmed.value,
  });
}

async function handleRunShortLevelTest(): Promise<void> {
  await acoustics.runShortLevelTest({
    levelDbfs: selectedLevelDbfs.value,
    userConfirmedOnsite: onsiteLevelConfirmed.value,
  });
}

async function handleCreatePlan(): Promise<void> {
  await acoustics.createPlan({
    template: planTemplate.value,
    purpose: planPurpose.value,
    sweepTier: sweepTier.value,
    levelDbfs: selectedLevelDbfs.value,
    sweetSpotLast: true,
  });
}

async function handleConfirmCurrentPoint(): Promise<void> {
  const plan = acoustics.snapshot.value.activePlan;
  const pos = currentPlanPosition.value;
  if (!plan || !pos) return;
  const commandId =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `cmd-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  await acoustics.confirmPoint({
    planId: plan.planId,
    positionId: pos.positionId,
    commandId,
    repositioned: positionStatus(pos) === 'completed',
    standMarkerNote: standMarkerNote.value.trim(),
  });
}

async function handleGenerateCandidate(): Promise<void> {
  const plan = acoustics.snapshot.value.activePlan;
  if (!plan) return;
  await acoustics.generateCandidate({
    planId: plan.planId,
    strengthPercent: strengthPercent.value,
  });
}

async function handleStartAudition(): Promise<void> {
  const cand = acoustics.latestCandidate.value;
  if (!cand) return;
  await acoustics.startAudition({
    candidateId: cand.candidateId,
    sourceTrackId: 'current-playback-program',
    sourceTrackTitle: auditionTrackTitle.value.trim() || '试听片段',
    startSec: Math.max(0, Math.round(auditionStartSec.value)),
    durationSec: auditionDurationSec.value,
    userConfirmedLevel: auditionLevelConfirmed.value,
  });
}

async function handleRecordPreference(pref: AcousticsAuditionPreference): Promise<void> {
  await acoustics.recordAuditionPreference(pref, auditionNote.value.trim() || undefined);
}

async function handleStartReverification(): Promise<void> {
  const cand = acoustics.latestCandidate.value;
  if (!cand) return;
  await acoustics.startReverification({
    candidateId: cand.candidateId,
    scope: reverifyScope.value,
  });
}

async function handleAdoptBinding(): Promise<void> {
  const rep = acoustics.latestReverification.value;
  if (!rep) return;
  await acoustics.adoptBinding({
    reportId: rep.reportId,
    confirmBypassLegacyDsp: confirmBypassLegacyDsp.value,
  });
}

async function handleExport(format: AcousticsExportFormat): Promise<void> {
  const measurementId =
    acoustics.latestAnalysis.value?.measurementId ?? acoustics.snapshot.value.captures[0]?.measurementId;
  if (!measurementId) return;
  await acoustics.exportArtifact(measurementId, format);
}

async function handleGrantRemote(): Promise<void> {
  const dev = pairedMobileDevices.value.find((d) => d.deviceId === selectedRemoteDeviceId.value);
  if (!dev) return;
  await acoustics.grantRemoteControl({
    deviceId: dev.deviceId,
    deviceName: dev.deviceName,
    durationMinutes: 30,
  });
}
</script>

<template>
  <section class="listening-room-view" aria-labelledby="listening-room-heading">
    <!-- TOP BAR -->
    <header class="lr-header lr-glass-panel">
      <div class="lr-title-block">
        <p class="lr-kicker">MOUSA 7.0 ACOUSTICS · 64-BIT 零附加延迟听音室</p>
        <div class="lr-title-row">
          <h1 id="listening-room-heading">听音室</h1>
          <span class="lr-state-pill" :class="{ 'is-active': acoustics.isMeasurementActive.value }">
            {{ sessionStateLabel }}
          </span>
          <span v-if="acoustics.activeBinding.value" class="lr-binding-pill" :class="{ 'is-bypassed': acoustics.activeBinding.value.bypassed }">
            {{ acoustics.activeBinding.value.bypassed ? '房间校正已安全旁路' : '房间校正已生效' }}
          </span>
        </div>
        <p class="lr-subtitle">
          {{ acoustics.activeRoom.value?.name ?? '主听音室' }} ·
          {{ acoustics.snapshot.value.activePath?.outputDeviceName ?? 'Aurender N200 / CoreAudio 待配置' }}
          <template v-if="acoustics.snapshot.value.engineVersion">
            · 原生引擎 v{{ acoustics.snapshot.value.engineVersion }}
          </template>
        </p>
      </div>

      <div class="lr-header-actions">
        <button
          type="button"
          class="lr-btn is-subtle"
          :disabled="acoustics.busyAction.value === 'diagnostics'"
          @click="acoustics.runOfflineDiagnostics()"
        >
          {{ acoustics.busyAction.value === 'diagnostics' ? '自检中…' : '离线自检（零发声）' }}
        </button>

        <button
          type="button"
          class="lr-btn is-subtle"
          :class="{ 'is-on': remotePanelOpen || acoustics.snapshot.value.remoteControl.active }"
          @click="remotePanelOpen = !remotePanelOpen"
        >
          iPhone 局域网遥控
          <template v-if="acoustics.snapshot.value.remoteControl.active">
            ({{ formatMmSs(remoteRemainingDisplay || acoustics.snapshot.value.remoteControl.remainingSec) }})
          </template>
        </button>

        <button
          type="button"
          class="lr-btn is-subtle"
          :class="{ 'is-on': proWorkbenchOpen }"
          @click="proWorkbenchOpen = !proWorkbenchOpen"
        >
          {{ proWorkbenchOpen ? '收起专业图谱' : '展开专业声学分析' }}
        </button>

        <button type="button" class="lr-btn is-subtle" @click="emit('open-audio-dsp')">
          64-bit 调音台
        </button>

        <button
          type="button"
          class="lr-btn is-emergency"
          aria-label="立即停止发声并静音"
          @click="acoustics.stop({ reason: 'mac_emergency_stop', onsiteConfirmedSilent: true })"
        >
          急停静音
        </button>
      </div>
    </header>

    <!-- ALERTS -->
    <div v-if="acoustics.errorMessage.value || acoustics.snapshot.value.lastError" class="lr-banner is-error" role="alert">
      <strong>{{ acoustics.snapshot.value.lastError?.code ?? '操作受阻' }}</strong>
      <span>{{ acoustics.errorMessage.value || acoustics.snapshot.value.lastError?.message }}</span>
      <small v-if="acoustics.snapshot.value.lastError?.allowedNextActions.length">
        建议下一步：{{ acoustics.snapshot.value.lastError.allowedNextActions.join(' / ') }}
      </small>
    </div>

    <div v-else-if="acoustics.statusMessage.value" class="lr-banner is-info" role="status">
      <span>{{ acoustics.statusMessage.value }}</span>
    </div>

    <!-- OFFLINE DIAGNOSTICS REPORT -->
    <div v-if="acoustics.diagnosticsResult.value" class="lr-glass-panel lr-diagnostics-card">
      <div class="card-head">
        <div>
          <h3>原生声学引擎离线自检报告（零发声 · {{ acoustics.diagnosticsResult.value.passed ? '全部通过' : '存在失败项' }}）</h3>
          <p>验证 Apple Accelerate vDSP 解卷积精度 (A01)、异步时钟漂移重采样 (A02)、丢帧检测 (Q01)、防啸叫门禁 (S04) 与 L/R PEQ 闭环 (V01)。</p>
        </div>
        <button type="button" class="lr-btn is-subtle" @click="acoustics.diagnosticsResult.value = null">关闭</button>
      </div>
      <div class="diag-grid">
        <div v-for="chk in acoustics.diagnosticsResult.value.checks" :key="chk.id" class="diag-item" :class="chk.passed ? 'is-pass' : 'is-fail'">
          <strong>{{ chk.passed ? 'PASS' : 'FAIL' }} · {{ chk.id }}</strong>
          <span>{{ chk.label }}</span>
          <small>{{ chk.detail }}</small>
        </div>
      </div>
    </div>

    <!-- IPHONE LAN REMOTE CONTROL PANEL -->
    <div v-if="remotePanelOpen" class="lr-glass-panel lr-remote-card">
      <div class="card-head">
        <div>
          <h3>iPhone 局域网沙发遥控（R01–R04）</h3>
          <p>授权单台已配对 iPhone 在家里局域网内逐点确认扫频、触发急停与沙发 A/B 切换（30 分钟有效，到期需手动续期；日常采用仅限 Mac 端；远程 Tailscale 自动禁用发声控制）。</p>
        </div>
        <button type="button" class="lr-btn is-subtle" @click="refreshPairedMobileDevices">刷新已配对手机</button>
      </div>

      <div v-if="acoustics.snapshot.value.remoteControl.active" class="remote-active-bar">
        <div>
          <strong>已授权：{{ acoustics.snapshot.value.remoteControl.authorizedDeviceName }}</strong>
          <small>
            剩余 {{ formatMmSs(remoteRemainingDisplay || acoustics.snapshot.value.remoteControl.remainingSec) }} ·
            代次 #{{ acoustics.snapshot.value.remoteControl.generation }} ·
            防息屏保活已下发
          </small>
        </div>
        <div class="btn-row">
          <button
            type="button"
            class="lr-btn is-subtle"
            @click="acoustics.renewRemoteControl(acoustics.snapshot.value.remoteControl.generation)"
          >
            续期 30 分钟
          </button>
          <button type="button" class="lr-btn is-danger-outline" @click="acoustics.revokeRemoteControl('user_revoked')">
            立即收回授权
          </button>
        </div>
      </div>

      <div v-else class="remote-grant-row">
        <select v-if="pairedMobileDevices.length" v-model="selectedRemoteDeviceId" class="lr-input">
          <option v-for="dev in pairedMobileDevices" :key="dev.deviceId" :value="dev.deviceId">
            {{ dev.deviceName }} ({{ dev.deviceId.slice(0, 8) }})
          </option>
        </select>
        <span v-else class="lr-muted">未检测到已配对手机，请先在「设置 → 手机连接」中完成局域网配对。</span>
        <button type="button" class="lr-btn is-primary" :disabled="!selectedRemoteDeviceId" @click="handleGrantRemote">
          授权 30 分钟局域网遥控
        </button>
      </div>
    </div>

    <!-- 5-STEP STEPPER -->
    <nav class="lr-stepper" aria-label="声学测量与校正五步向导">
      <button
        v-for="item in stepItems"
        :key="item.num"
        type="button"
        class="step-pill"
        :class="{ 'is-active': activeStep === item.num }"
        @click="activeStep = item.num"
      >
        <strong>{{ item.title }}</strong>
        <small>{{ item.subtitle }}</small>
      </button>
    </nav>

    <!-- STEP 1 -->
    <section v-if="activeStep === 1" class="lr-step-grid">
      <article class="lr-glass-panel lr-card">
        <div class="card-head">
          <div>
            <h2>系统链路与听音室档案</h2>
            <p>完整记录你的发烧重放链；默认标注 APC460L 保持旁路，避免旧 EQ 与 Mousa 64-bit 校正叠加。</p>
          </div>
        </div>

        <div class="form-grid-2">
          <label class="field">
            <span>听音室名称</span>
            <input v-model="roomName" class="lr-input" type="text" placeholder="主听音室" />
          </label>
          <label class="field">
            <span>房间尺寸（长 × 宽 × 高，米）</span>
            <div class="dims-row">
              <input v-model="roomLengthM" class="lr-input" type="number" step="0.1" placeholder="长" />
              <input v-model="roomWidthM" class="lr-input" type="number" step="0.1" placeholder="宽" />
              <input v-model="roomHeightM" class="lr-input" type="number" step="0.1" placeholder="高" />
            </div>
          </label>
          <label class="field">
            <span>数字转盘 / 网播音源</span>
            <input v-model="outputDeviceLabel" class="lr-input" type="text" />
          </label>
          <label class="field">
            <span>解码器 DAC</span>
            <input v-model="dacLabel" class="lr-input" type="text" />
          </label>
          <label class="field">
            <span>前级放大器与固定旋钮位置</span>
            <div class="sub-row">
              <input v-model="preampLabel" class="lr-input" type="text" />
              <input v-model="preampKnobPosition" class="lr-input" type="text" placeholder="旋钮刻度" />
            </div>
          </label>
          <label class="field">
            <span>后级功放</span>
            <input v-model="powerAmpLabel" class="lr-input" type="text" />
          </label>
          <label class="field">
            <span>主音箱</span>
            <input v-model="speakersLabel" class="lr-input" type="text" />
          </label>
          <label class="field">
            <span>低音炮与开关状态</span>
            <div class="sub-row">
              <input v-model="relModel" class="lr-input" type="text" />
              <select v-model="relState" class="lr-input">
                <option value="on">REL 开启入链</option>
                <option value="off">REL 关闭</option>
                <option value="unknown">未确认</option>
              </select>
            </div>
          </label>
        </div>

        <div class="form-grid-2">
          <label class="field">
            <span>外置声学设备旁路说明</span>
            <input v-model="externalProcessorNote" class="lr-input" type="text" />
          </label>
          <label class="field">
            <span>声学装修 / 开放区域备注</span>
            <input v-model="openAreaNote" class="lr-input" type="text" />
          </label>
        </div>
      </article>

      <article class="lr-glass-panel lr-card">
        <div class="card-head">
          <div>
            <h2>输出通路、声卡麦克风口与校准文件 (.cal)</h2>
            <p>支持 Aurender N200 UPnP 网播直通（头尾声学同步，精准重采样）与本机 CoreAudio 全双工声卡。</p>
          </div>
          <button
            type="button"
            class="lr-btn is-subtle"
            :disabled="acoustics.busyAction.value === 'refresh-inputs'"
            @click="acoustics.refreshInputDevices()"
          >
            {{ acoustics.busyAction.value === 'refresh-inputs' ? '枚举中…' : '检查测量麦（请求麦克风权限）' }}
          </button>
        </div>

        <div class="form-grid-2">
          <label class="field">
            <span>测量输出模式</span>
            <select v-model="outputPathKind" class="lr-input">
              <option value="upnp_n200">Aurender N200 UPnP 网播直通（独立时钟 · 声学同步）</option>
              <option value="coreaudio_duplex">本机 CoreAudio 全双工（同钟低延迟 · RME / Apogee）</option>
            </select>
          </label>
          <label class="field">
            <span>目标播放设备 / 区域</span>
            <select v-model="outputZoneId" class="lr-input">
              <option v-for="z in availableOutputZones" :key="z.id" :value="z.id">{{ z.label }}</option>
            </select>
          </label>
          <label class="field">
            <span>测量采样率</span>
            <select v-model.number="sampleRateHz" class="lr-input">
              <option :value="48000">48 kHz（推荐，兼容全部网播与声卡）</option>
              <option :value="96000">96 kHz（高解析）</option>
              <option :value="192000">192 kHz（旗舰高解析）</option>
            </select>
          </label>
          <label class="field">
            <span>同步基准音箱</span>
            <select v-model="referenceSpeaker" class="lr-input">
              <option value="left">左声道 (L)</option>
              <option value="right">右声道 (R)</option>
            </select>
          </label>
          <label class="field">
            <span>录音输入声卡（RME UCX II / Apogee 等）</span>
            <select v-model="inputDeviceUid" class="lr-input">
              <option v-if="!acoustics.snapshot.value.inputDevices.length" value="">
                点击右上角「检查测量麦」枚举本机 CoreAudio 输入口
              </option>
              <option v-for="dev in acoustics.snapshot.value.inputDevices" :key="dev.uid" :value="dev.uid">
                {{ dev.name }} ({{ dev.totalChannels }}ch · {{ dev.activeSampleRateHz }}Hz){{ dev.isLikelyLoopbackOrVirtual ? ' [虚拟/环回]' : '' }}
              </option>
            </select>
          </label>
          <label class="field">
            <span>测量麦物理输入通道（独立选通不混音）</span>
            <select v-model.number="inputPhysicalChannel" class="lr-input">
              <option v-for="ch in availableChannelsForSelectedDevice" :key="ch.index" :value="ch.index">
                {{ ch.label }}
              </option>
            </select>
          </label>
          <label class="field">
            <span>麦克风型号与指向角</span>
            <div class="sub-row">
              <input v-model="microphoneModel" class="lr-input" type="text" />
              <select v-model="microphoneOrientation" class="lr-input">
                <option value="free_field_0deg">0° 自由场（水平对准音箱）</option>
                <option value="diffuse_field_90deg">90° 扩散场（垂直朝天花板）</option>
              </select>
            </div>
          </label>
          <label class="field">
            <span>话放与 48V 备注</span>
            <input v-model="hardwareGainNote" class="lr-input" type="text" />
          </label>
        </div>

        <label class="lr-checkbox">
          <input v-model="phantom48vReady" type="checkbox" />
          <span>我已在声卡（TotalMix FX / Apogee Control）上为所选 XLR 话放通道开启 <strong>+48V 幻象供电</strong>，且测量期间不改变旋钮增益。</span>
        </label>

        <div class="cal-box">
          <div class="cal-box-head">
            <div>
              <strong>测量麦克风校准文件 (.cal / .txt / .csv)</strong>
              <p>原生支持 APC460L 中文自由场文件（如 <code>频率(Hz) 自由场曲线（dB）</code>）、UMIK-1 / REW 标准文件；超范围不外推。</p>
            </div>
            <div class="btn-row">
              <button type="button" class="lr-btn is-subtle" @click="acoustics.pickCalibrationFile()">
                导入 .cal 校准文件
              </button>
              <button type="button" class="lr-btn is-subtle" @click="manualSplOpen = !manualSplOpen">
                {{ manualSplOpen ? '收起手动 SPL' : '可选：手动声压计偏置' }}
              </button>
            </div>
          </div>

          <div v-if="activeCalibration" class="cal-detail-card">
            <div class="cal-meta">
              <strong>{{ activeCalibration.displayName }}</strong>
              <span>{{ activeCalibration.pointCount }} 点 · {{ activeCalibration.minFreqHz.toFixed(1) }} – {{ activeCalibration.maxFreqHz.toFixed(0) }} Hz</span>
              <span class="cal-status" :class="activeCalibration.directionConfirmedByUser ? 'is-ok' : 'is-pending'">
                {{ activeCalibration.directionConfirmedByUser ? '方向已确认' : '请确认校准方向' }}
              </span>
            </div>
            <p class="cal-explain">
              {{ activeCalibration.direction === 'mic_response'
                ? '当前识别为「麦克风自身频响曲线（自由场）」：系统将在计算房间频响时【减去】该曲线（如 APC460L 20kHz -2.15 dB 将补偿 +2.15 dB）。'
                : '当前识别为「校准修正值」：系统将在计算房间频响时【加上】该修正曲线。' }}
            </p>
            <div class="btn-row">
              <button
                type="button"
                class="lr-btn"
                :class="activeCalibration.direction === 'mic_response' && activeCalibration.directionConfirmedByUser ? 'is-primary' : 'is-subtle'"
                @click="handleConfirmCalDirection('mic_response')"
              >
                确认为「测得响应」（应用时相减 · APC460L 推荐）
              </button>
              <button
                type="button"
                class="lr-btn"
                :class="activeCalibration.direction === 'correction_offset' && activeCalibration.directionConfirmedByUser ? 'is-primary' : 'is-subtle'"
                @click="handleConfirmCalDirection('correction_offset')"
              >
                确认为「校准修正值」（应用时相加）
              </button>
            </div>
          </div>

          <div v-if="manualSplOpen" class="manual-spl-form">
            <label class="field"><span>声压计读数 (dB SPL)</span><input v-model="manualSplDb" class="lr-input" type="number" step="0.1" /></label>
            <label class="field"><span>对应麦克风 RMS (dBFS)</span><input v-model="manualSplRms" class="lr-input" type="number" step="0.1" /></label>
            <label class="field">
              <span>计权方式</span>
              <select v-model="manualSplWeighting" class="lr-input">
                <option value="C">C 计权（推荐）</option>
                <option value="Z">Z 无计权</option>
                <option value="A">A 计权</option>
              </select>
            </label>
            <button type="button" class="lr-btn is-primary" @click="handleSaveManualSpl">保存 SPL 偏置</button>
          </div>
        </div>

        <div class="step-footer-actions">
          <button
            type="button"
            class="lr-btn is-primary"
            :disabled="acoustics.busyAction.value !== null"
            @click="handleSaveRoomAndPath().then(() => { activeStep = 2 })"
          >
            保存档案与链路，进入第 2 步：安全与电平
          </button>
        </div>
      </article>
    </section>

    <!-- STEP 2 -->
    <section v-else-if="activeStep === 2" class="lr-step-grid">
      <article class="lr-glass-panel lr-card">
        <div class="card-head">
          <div>
            <h2>防啸叫静音开麦检查（Feedback Guard · S04）</h2>
            <p>在使用 RME UCX II 或 Apogee Symphony Desktop 连接大功率后级（MC312）与 Spendor 落地箱前，必须确保硬件直接监听已关闭，防止正反馈啸叫损坏高音单元。</p>
          </div>
          <span
            v-if="acoustics.snapshot.value.preflight"
            class="status-chip"
            :class="acoustics.snapshot.value.preflight.feedbackGuardPassed ? 'is-pass' : 'is-fail'"
          >
            {{ acoustics.snapshot.value.preflight.feedbackGuardPassed ? '防啸叫已通过' : '尚未通过' }}
          </span>
        </div>

        <div class="safety-checklist">
          <label class="lr-checkbox">
            <input v-model="directMonitorConfirmedOff" type="checkbox" />
            <span>我已确认 <strong>TotalMix FX / Apogee Direct Monitor</strong> 的麦克风直接监听（Hardware Input → Main Out 路由）已全部静音或关闭，麦克风信号不会回送到功放。</span>
          </label>
          <label class="lr-checkbox">
            <input v-model="phantom48vConfirmed" type="checkbox" />
            <span>我已确认 XLR 麦克风已牢固接好、+48V 已稳定开启，前级旋钮已置于日常舒适中低音量位置（非最大）。</span>
          </label>
        </div>

        <div class="btn-row">
          <button
            type="button"
            class="lr-btn is-primary"
            :disabled="!directMonitorConfirmedOff || acoustics.busyAction.value === 'feedback-guard'"
            @click="handleRunFeedbackGuard"
          >
            {{ acoustics.busyAction.value === 'feedback-guard' ? '静音监听检测中…' : '执行静音防啸叫自检（零发声）' }}
          </button>
        </div>

        <div v-if="acoustics.snapshot.value.preflight" class="metric-strip">
          <div><small>静默底噪</small><strong>{{ acoustics.snapshot.value.preflight.feedbackGuard.noiseFloorDbfs.toFixed(1) }} dBFS</strong></div>
          <div><small>输入峰值</small><strong>{{ acoustics.snapshot.value.preflight.feedbackGuard.inputPeakDbfs.toFixed(1) }} dBFS</strong></div>
          <div><small>窄带爬升峰值</small><strong>{{ acoustics.snapshot.value.preflight.feedbackGuard.maxNarrowbandRiseDb.toFixed(1) }} dB</strong></div>
          <div><small>啸叫风险判定</small><strong>{{ acoustics.snapshot.value.preflight.feedbackGuard.feedbackRiskDetected ? '检测到啸叫风险' : '无自激' }}</strong></div>
        </div>
      </article>

      <article class="lr-glass-panel lr-card">
        <div class="card-head">
          <div>
            <h2>手动阶梯电平试测（S05 · 绝不自动加压）</h2>
            <p>从 -42 dBFS 开始由你逐级手动上调；系统绝不自动提高输出电平。目标：30–80 Hz 信噪比 ≥ 20 dB 且无削波。</p>
          </div>
        </div>

        <div class="ladder-grid">
          <button
            v-for="stepDb in ACOUSTICS_LEVEL_STEPS_DBFS"
            :key="stepDb"
            type="button"
            class="ladder-chip"
            :class="{ 'is-active': selectedLevelDbfs === stepDb }"
            @click="selectedLevelDbfs = stepDb; acoustics.selectLevelStep(stepDb)"
          >
            <strong>{{ stepDb }} dBFS</strong>
            <small>{{ stepDb <= -36 ? '超轻试探' : stepDb <= -24 ? '常规建议' : '高电平注意声压' }}</small>
          </button>
        </div>

        <label class="lr-checkbox">
          <input v-model="onsiteLevelConfirmed" type="checkbox" />
          <span>我在现场且已确认功放与低音炮状态安全，同意以 <strong>{{ selectedLevelDbfs }} dBFS</strong> 播放 1.5 秒短试测信号。</span>
        </label>

        <div class="btn-row">
          <button
            type="button"
            class="lr-btn is-primary"
            :disabled="!onsiteLevelConfirmed || !acoustics.snapshot.value.preflight?.feedbackGuardPassed || acoustics.busyAction.value === 'level-test'"
            @click="handleRunShortLevelTest"
          >
            {{ acoustics.busyAction.value === 'level-test' ? '试测中…' : `确认发声试测 (${selectedLevelDbfs} dBFS · 1.5s)` }}
          </button>
          <button
            type="button"
            class="lr-btn is-subtle"
            :disabled="!acoustics.snapshot.value.preflight?.shortTestPassed"
            @click="activeStep = 3"
          >
            进入第 3 步：按位置测量 →
          </button>
        </div>

        <div v-if="acoustics.snapshot.value.preflight?.shortTestPassed" class="metric-strip is-pass-strip">
          <div><small>选定测量电平</small><strong>{{ acoustics.snapshot.value.preflight.selectedLevelDbfs }} dBFS</strong></div>
          <div><small>30–80 Hz SNR</small><strong>{{ (acoustics.snapshot.value.preflight.lowFreqSnr30To80Db ?? 0).toFixed(1) }} dB</strong></div>
          <div><small>输入余量</small><strong>{{ (acoustics.snapshot.value.preflight.inputHeadroomDb ?? 0).toFixed(1) }} dB</strong></div>
          <div><small>试测峰值</small><strong>{{ (acoustics.snapshot.value.preflight.shortTestInputPeakDbfs ?? -60).toFixed(1) }} dBFS</strong></div>
        </div>
      </article>
    </section>

    <!-- STEP 3 -->
    <section v-else-if="activeStep === 3" class="lr-step-grid">
      <article class="lr-glass-panel lr-card">
        <div class="card-head">
          <div>
            <h2>创建声学测量计划（主听音位压轴留架）</h2>
            <p>默认 5 点单座优化：先测周围 4 点（含 1 个自动封存的独立验证点，生成方案前不泄露），最后测主听音位并保留支架原位不动，第 5 步即可零位移快速复测。</p>
          </div>
        </div>

        <div class="form-grid-3">
          <label class="field">
            <span>测点模板</span>
            <select v-model="planTemplate" class="lr-input">
              <option value="five_point_default">5 点单座深度优化（推荐 · 含独立验证点）</option>
              <option value="single_point">1 点主位快速排查</option>
            </select>
          </label>
          <label class="field">
            <span>本次目的</span>
            <select v-model="planPurpose" class="lr-input">
              <option value="room_correction">测量并生成房间低频校正</option>
              <option value="measure_only">仅测量诊断（不做校正）</option>
            </select>
          </label>
          <label class="field">
            <span>单声道 ESS 扫频时长</span>
            <select v-model="sweepTier" class="lr-input">
              <option value="fast_4s">快速 4 秒（快速排查）</option>
              <option value="balanced_6s">均衡 6 秒（默认推荐）</option>
              <option value="standard_8s">高信噪比 8 秒（低频深挖）</option>
            </select>
          </label>
        </div>

        <div class="btn-row">
          <button
            type="button"
            class="lr-btn is-primary"
            :disabled="acoustics.busyAction.value === 'create-plan'"
            @click="handleCreatePlan"
          >
            {{ acoustics.snapshot.value.activePlan ? '重新创建测量计划' : '创建测量计划' }}
          </button>
          <span v-if="acoustics.snapshot.value.activePlan" class="lr-muted">
            当前进度：{{ completedPositionCount }} / {{ acoustics.snapshot.value.activePlan.positions.length }} 测点已完成
          </span>
        </div>
      </article>

      <article v-if="acoustics.snapshot.value.activePlan" class="lr-glass-panel lr-card">
        <div class="card-head">
          <div>
            <h2>逐点摆放与发声确认</h2>
            <p>每个测点均需人工点击确认后才发声（不会自动连续发声）；也可使用已授权的 iPhone 在沙发旁操作。</p>
          </div>
        </div>

        <div class="position-list">
          <div
            v-for="(pos, idx) in acoustics.snapshot.value.activePlan.positions"
            :key="pos.positionId"
            class="position-row"
            :class="{
              'is-current': idx === currentPlanPositionIndex,
              'is-done': positionStatus(pos) === 'completed',
            }"
          >
            <div class="pos-index">{{ idx + 1 }}</div>
            <div class="pos-copy">
              <div class="pos-title-row">
                <strong>{{ pos.label }}</strong>
                <span v-if="pos.sealed" class="badge is-holdout">独立验证点（封存防过拟合）</span>
                <span v-if="pos.role === 'sweet_spot'" class="badge is-sweet">主位压轴 · 测完请留架不动</span>
              </div>
              <small>相对主听位耳位坐标：右 {{ pos.xCm }} cm · 前 {{ pos.yCm }} cm · 高 {{ pos.zCm }} cm · {{ pos.items.length }} 条扫频</small>
            </div>
            <span class="pos-status">
              {{ positionStatus(pos) === 'completed' ? '已完成' : idx === currentPlanPositionIndex ? '当前测点' : '待测' }}
            </span>
          </div>
        </div>

        <div v-if="currentPlanPosition" class="confirm-point-box">
          <label class="field">
            <span>支架位置记录（可选）</span>
            <input v-model="standMarkerNote" class="lr-input" type="text" />
          </label>
          <div class="btn-row">
            <button
              type="button"
              class="lr-btn is-primary"
              :disabled="acoustics.busyAction.value === 'confirm-point'"
              @click="handleConfirmCurrentPoint"
            >
              {{ acoustics.busyAction.value === 'confirm-point' ? '扫频采集中…' : `确认「${currentPlanPosition.label}」已就位 · 开始本测点` }}
            </button>
            <button
              type="button"
              class="lr-btn is-subtle"
              :disabled="completedPositionCount === 0"
              @click="activeStep = 4"
            >
              进入第 4 步：生成校正与 A/B 试听 →
            </button>
          </div>
        </div>
      </article>
    </section>

    <!-- STEP 4 -->
    <section v-else-if="activeStep === 4" class="lr-step-grid">
      <article class="lr-glass-panel lr-card">
        <div class="card-head">
          <div>
            <h2>B「原声保护」左右独立 64-bit PEQ 校正候选</h2>
            <p>专为 Spendor Classic 100 + REL T/9x 声学装修听音室设计：仅在 30–200 Hz 温和削峰，不盲补房间几何深谷，不破坏 200 Hz 以上原始胆机与箱体音色，固定 0 帧零附加延迟。</p>
          </div>
        </div>

        <div class="strength-bar">
          <label for="acoustics-strength">校正强度：<strong>{{ strengthPercent }}%</strong></label>
          <input id="acoustics-strength" v-model.number="strengthPercent" type="range" min="40" max="100" step="5" />
          <button
            type="button"
            class="lr-btn is-primary"
            :disabled="!acoustics.snapshot.value.activePlan || acoustics.busyAction.value === 'generate-candidate'"
            @click="handleGenerateCandidate"
          >
            {{ acoustics.busyAction.value === 'generate-candidate' ? '计算中…' : acoustics.latestCandidate.value ? '按当前强度重新生成' : '生成原声保护校正方案' }}
          </button>
        </div>

        <div v-if="acoustics.latestCandidate.value" class="candidate-summary">
          <p class="lr-muted">{{ acoustics.latestCandidate.value.summaryText }}</p>
          <div class="metric-strip">
            <div><small>左右 PEQ 总段数</small><strong>L {{ acoustics.latestCandidate.value.leftBands.length }} 段 / R {{ acoustics.latestCandidate.value.rightBands.length }} 段</strong></div>
            <div><small>最大单峰衰减</small><strong>-{{ candidateMaxCutDb.toFixed(1) }} dB</strong></div>
            <div><small>固定余量保护</small><strong>-{{ acoustics.latestCandidate.value.fixedHeadroomDb.toFixed(1) }} dB</strong></div>
            <div><small>固定附加延迟</small><strong>{{ acoustics.latestCandidate.value.fixedLatencyFrames }} 帧（零延迟）</strong></div>
          </div>

          <div class="peq-table-wrap">
            <table class="lr-table">
              <thead>
                <tr>
                  <th>声道</th>
                  <th>中心频率</th>
                  <th>增益（仅削峰）</th>
                  <th>Q 值</th>
                  <th>说明</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="band in [...acoustics.latestCandidate.value.leftBands, ...acoustics.latestCandidate.value.rightBands]" :key="band.id">
                  <td><span class="ch-tag" :class="band.channel === 'left' ? 'is-left' : 'is-right'">{{ band.channel === 'left' ? 'L 左' : 'R 右' }}</span></td>
                  <td>{{ band.frequencyHz.toFixed(1) }} Hz</td>
                  <td>{{ band.gainDb.toFixed(1) }} dB</td>
                  <td>{{ band.q.toFixed(2) }}</td>
                  <td>{{ band.sharedGroupId ? '左右共模驻波削峰' : '单侧低频驻波削峰' }}</td>
                </tr>
              </tbody>
            </table>
          </div>

          <div class="explain-columns">
            <div class="explain-box">
              <h4>为何修正这些峰（{{ candidateCutSpecs.length }} 处）</h4>
              <ul>
                <li v-for="pk in candidateCutSpecs" :key="pk.peakId">
                  {{ pk.centerHz.toFixed(1) }} Hz ({{ pk.channel }})：高出基线 +{{ pk.baselineExcessDb.toFixed(1) }} dB，预计修平 {{ pk.predictedDeltaDb.toFixed(1) }} dB — {{ pk.reason }}
                </li>
                <li v-if="!candidateCutSpecs.length">房间低频本身已非常平顺，当前无需额外削峰。</li>
              </ul>
            </div>
            <div class="explain-box">
              <h4>为何保留这些低谷 / 保护频段（{{ candidateSkippedSpecs.length }} 处）</h4>
              <ul>
                <li v-for="pk in candidateSkippedSpecs" :key="pk.peakId">
                  {{ pk.centerHz.toFixed(1) }} Hz ({{ pk.action }})：{{ pk.reason }}
                </li>
                <li v-if="!candidateSkippedSpecs.length">200 Hz 以上中高频保持 0 dB 原声直通，所有房间几何抵消深谷均不盲目加增益。</li>
              </ul>
            </div>
          </div>
        </div>
      </article>

      <article v-if="acoustics.latestCandidate.value" class="lr-glass-panel lr-card">
        <div class="card-head">
          <div>
            <h2>同路径响度对齐 A/B 试听（B01 · BS.1770 向下对齐）</h2>
            <p>两条分支走完全相同的播放链与 64-bit 余量衰减（差值 ≤ 0.2 LU，峰值 ≤ -1 dBTP），避免“大声听起来更好”的心理错觉；退出试听立即精确恢复你原本的 DSP 设置。</p>
          </div>
        </div>

        <div v-if="!acoustics.snapshot.value.audition" class="audition-setup">
          <div class="form-grid-3">
            <label class="field">
              <span>试听参考曲目</span>
              <input v-model="auditionTrackTitle" class="lr-input" type="text" />
            </label>
            <label class="field">
              <span>起点 (秒)</span>
              <input v-model.number="auditionStartSec" class="lr-input" type="number" min="0" />
            </label>
            <label class="field">
              <span>循环片段时长</span>
              <select v-model.number="auditionDurationSec" class="lr-input">
                <option :value="15">15 秒</option>
                <option :value="30">30 秒（推荐）</option>
                <option :value="60">60 秒</option>
              </select>
            </label>
          </div>
          <label class="lr-checkbox">
            <input v-model="auditionLevelConfirmed" type="checkbox" />
            <span>我已确认当前听音音量舒适，准备进入同路径 A/B 试听。</span>
          </label>
          <div class="btn-row">
            <button type="button" class="lr-btn is-primary" :disabled="!auditionLevelConfirmed" @click="handleStartAudition">
              开始同路径 A/B 试听
            </button>
            <button type="button" class="lr-btn is-subtle" @click="activeStep = 5">
              跳过试听，直接进入第 5 步复测 →
            </button>
          </div>
        </div>

        <div v-else class="audition-active">
          <div class="ab-toggle-row">
            <button
              type="button"
              class="ab-big-btn"
              :class="{ 'is-selected': acoustics.snapshot.value.audition.activeArm === 'uncorrected' }"
              @click="acoustics.switchAuditionArm('uncorrected')"
            >
              <strong>A · 原声（未校正）</strong>
              <small>向下衰减 -{{ acoustics.snapshot.value.audition.matchAttenuationUncorrectedDb.toFixed(2) }} dB</small>
            </button>
            <button
              type="button"
              class="ab-big-btn"
              :class="{ 'is-selected': acoustics.snapshot.value.audition.activeArm === 'candidate' }"
              @click="acoustics.switchAuditionArm('candidate')"
            >
              <strong>B · 候选原声保护方案</strong>
              <small>向下衰减 -{{ acoustics.snapshot.value.audition.matchAttenuationCandidateDb.toFixed(2) }} dB</small>
            </button>
          </div>

          <div class="metric-strip">
            <div><small>响度对齐差值</small><strong>{{ (acoustics.snapshot.value.audition.loudnessDifferenceLu ?? 0).toFixed(2) }} LU</strong></div>
            <div><small>真峰值上限</small><strong>{{ Math.max(acoustics.snapshot.value.audition.truePeakUncorrectedDbtp, acoustics.snapshot.value.audition.truePeakCandidateDbtp).toFixed(1) }} dBTP</strong></div>
            <div><small>切换状态</small><strong>{{ acoustics.snapshot.value.audition.switchState }}</strong></div>
            <div><small>当前听感选择</small><strong>{{ acoustics.snapshot.value.audition.preference ?? '未记录' }}</strong></div>
          </div>

          <div class="pref-row">
            <input v-model="auditionNote" class="lr-input" type="text" placeholder="可选：记录你的听感笔记（如：低频收紧、人声厚度保持自然）" />
            <div class="btn-row">
              <button type="button" class="lr-btn is-subtle" @click="handleRecordPreference('candidate')">更喜欢候选方案</button>
              <button type="button" class="lr-btn is-subtle" @click="handleRecordPreference('uncorrected')">更喜欢原声</button>
              <button type="button" class="lr-btn is-subtle" @click="handleRecordPreference('no_difference')">接近无差异</button>
              <button type="button" class="lr-btn is-primary" @click="acoustics.stopAudition('user_completed').then(() => { activeStep = 5 })">
                退出试听并前往第 5 步复测 →
              </button>
            </div>
          </div>
        </div>
      </article>
    </section>

    <!-- STEP 5 -->
    <section v-else class="lr-step-grid">
      <article class="lr-glass-panel lr-card">
        <div class="card-head">
          <div>
            <h2>分层复测闭环验证（V07 / J03）</h2>
            <p>带上冻结的候选 PEQ 通过同一条真实播放链再测一遍，逐峰核对「预测降幅 vs 实测降幅」，只有真正改善听感与声学指标才会开放采用。</p>
          </div>
          <span v-if="verdictLabel" class="status-chip" :class="verdictLabel.cls">{{ verdictLabel.text }}</span>
        </div>

        <div class="scope-grid">
          <button type="button" class="scope-card" :class="{ 'is-active': reverifyScope === 'sweet_spot' }" @click="reverifyScope = 'sweet_spot'">
            <strong>主位快验（推荐）</strong>
            <small>主位支架未动 · 约 15 秒完成三曲线叠加与逐峰核验</small>
          </button>
          <button type="button" class="scope-card" :class="{ 'is-active': reverifyScope === 'sweet_spot_plus_holdout' }" @click="reverifyScope = 'sweet_spot_plus_holdout'">
            <strong>主位 + 独立点抽验</strong>
            <small>此时正式解封独立验证点，检查单座空间泛化是否过拟合</small>
          </button>
          <button type="button" class="scope-card" :class="{ 'is-active': reverifyScope === 'full_5pt' }" @click="reverifyScope = 'full_5pt'">
            <strong>5 点完整归档</strong>
            <small>完整 5 点复测归档，生成最高置信度听音室档案</small>
          </button>
        </div>

        <div class="btn-row">
          <button
            type="button"
            class="lr-btn is-primary"
            :disabled="!acoustics.latestCandidate.value || acoustics.busyAction.value === 'reverify'"
            @click="handleStartReverification"
          >
            {{ acoustics.busyAction.value === 'reverify' ? '复测计算中…' : '开始校正后闭环复测' }}
          </button>
        </div>

        <div v-if="acoustics.latestReverification.value" class="reverify-report">
          <div class="metric-strip">
            <div><small>原始低频 RMS 偏差</small><strong>{{ acoustics.latestReverification.value.baselineRmsErrorDb.toFixed(2) }} dB</strong></div>
            <div><small>复测低频 RMS 偏差</small><strong>{{ acoustics.latestReverification.value.reverifiedRmsErrorDb.toFixed(2) }} dB</strong></div>
            <div><small>净改善幅度</small><strong>+{{ acoustics.latestReverification.value.rmsImprovementDb.toFixed(2) }} dB</strong></div>
            <div><small>预测-实测中位残差</small><strong>{{ acoustics.latestReverification.value.medianResidualDb.toFixed(2) }} dB</strong></div>
          </div>

          <div v-if="acoustics.latestReverification.value.peakChecks.length" class="peq-table-wrap">
            <table class="lr-table">
              <thead>
                <tr>
                  <th>峰频率</th>
                  <th>声道</th>
                  <th>预测降幅</th>
                  <th>实测降幅</th>
                  <th>残差</th>
                  <th>判定</th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="pk in acoustics.latestReverification.value.peakChecks" :key="pk.peakId">
                  <td>{{ pk.centerHz.toFixed(1) }} Hz</td>
                  <td>{{ pk.channel }}</td>
                  <td>{{ pk.predictedDeltaDb.toFixed(1) }} dB</td>
                  <td>{{ pk.measuredDeltaDb.toFixed(1) }} dB</td>
                  <td>{{ pk.residualDb.toFixed(2) }} dB</td>
                  <td>
                    <span class="status-chip" :class="pk.passed ? 'is-pass' : 'is-fail'">
                      {{ pk.passed ? '达标' : pk.reason }}
                    </span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </article>

      <article class="lr-glass-panel lr-card">
        <div class="card-head">
          <div>
            <h2>采用绑定、安全旁路与回退（仅限 Mac 端）</h2>
            <p>绑定后将精确挂接到当前输出设备（如 Aurender N200），切换其他设备自动失效不误用；安全旁路保留相同数字余量衰减，A/B 切换绝无音量突跳。</p>
          </div>
        </div>

        <div v-if="acoustics.latestReverification.value" class="adopt-box">
          <label class="lr-checkbox">
            <input v-model="confirmBypassLegacyDsp" type="checkbox" />
            <span>我已知晓：采用 64-bit 房间校正后，旧版手动音色 PEQ / 等响度 / 外部卷积将保持互斥旁路，确保只有一套干净透明的滤波链路。</span>
          </label>
          <div class="btn-row">
            <button
              type="button"
              class="lr-btn is-primary"
              :disabled="!confirmBypassLegacyDsp || adoptionBlockedByVerdict"
              @click="handleAdoptBinding"
            >
              显式采用并绑定当前听音链
            </button>
          </div>
        </div>

        <div v-if="acoustics.activeBinding.value" class="binding-active-card">
          <div>
            <strong>当前绑定：{{ acoustics.activeBinding.value.outputDeviceName }}</strong>
            <small>
              验证档位：{{ acoustics.activeBinding.value.verifiedScope }} ·
              保留余量：-{{ acoustics.activeBinding.value.preservedCommonAttenuationDb.toFixed(1) }} dB ·
              状态：{{ acoustics.activeBinding.value.bypassed ? '已安全旁路' : '生效中' }}
            </small>
          </div>
          <div class="btn-row">
            <button
              type="button"
              class="lr-btn is-subtle"
              @click="acoustics.bypassBinding({
                bindingId: acoustics.activeBinding.value.bindingId,
                bypassed: !acoustics.activeBinding.value.bypassed,
                preserveCommonAttenuation: true,
              })"
            >
              {{ acoustics.activeBinding.value.bypassed ? '恢复启用房间校正' : '一键安全旁路（无音量跳变）' }}
            </button>
            <button
              v-if="acoustics.activeBinding.value.previousBindingId"
              type="button"
              class="lr-btn is-subtle"
              @click="acoustics.restorePreviousBinding(acoustics.activeBinding.value.outputZoneId)"
            >
              恢复上一版校正
            </button>
          </div>
        </div>
      </article>
    </section>

    <!-- EXPANDABLE PROFESSIONAL WORKBENCH -->
    <section v-if="proWorkbenchOpen || acoustics.latestAnalysis.value" class="lr-glass-panel lr-pro-workbench">
      <div class="card-head">
        <div>
          <h2>专业声学分析工作台（随时展开 · 绝不触发发声）</h2>
          <p>支持 1/12 倍频程频响、三曲线叠加验证、脉冲响应 IR、相位群延迟与 20–300 Hz 驻波瀑布图，并可导出标准 REW 兼容文件与 32-bit 浮点 WAV 脉冲。</p>
        </div>
        <div class="btn-row">
          <button type="button" class="lr-btn is-subtle" :disabled="!acoustics.latestAnalysis.value" @click="handleExport('txt')">
            导出频响 .txt (REW)
          </button>
          <button type="button" class="lr-btn is-subtle" :disabled="!acoustics.latestAnalysis.value" @click="handleExport('csv')">
            导出 .csv
          </button>
          <button type="button" class="lr-btn is-subtle" :disabled="!acoustics.latestAnalysis.value" @click="handleExport('wav_ir')">
            导出 32-bit Float IR .wav
          </button>
        </div>
      </div>

      <AcousticsChartCanvas
        :analysis="acoustics.latestAnalysis.value"
        :all-analyses="acoustics.snapshot.value.analyses"
        :candidate="acoustics.latestCandidate.value"
        :reverification="acoustics.latestReverification.value"
      />
    </section>
  </section>
</template>

<style scoped>
.listening-room-view { display: grid; gap: 16px; padding: 20px 24px 36px; max-width: 1180px; margin: 0 auto; }
.lr-glass-panel { border-radius: 14px; border: 1px solid var(--mb-glass-border); background: var(--mb-glass-regular); padding: 16px 18px; }
.lr-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 14px; }
.lr-kicker { margin: 0 0 4px; font-size: 11px; letter-spacing: 0.08em; color: var(--mb-text-secondary); }
.lr-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.lr-title-row h1 { margin: 0; font-size: 24px; font-weight: 700; }
.lr-subtitle { margin: 5px 0 0; font-size: 12.5px; color: var(--mb-text-secondary); }
.lr-state-pill, .lr-binding-pill, .status-chip { display: inline-flex; align-items: center; padding: 3px 10px; border-radius: 999px; font-size: 11.5px; font-weight: 600; border: 1px solid var(--mb-glass-border); background: var(--mb-glass-regular); }
.lr-state-pill.is-active { border-color: var(--mb-accent); background: var(--mb-accent-soft); color: var(--mb-accent); }
.lr-binding-pill { color: var(--mb-success, #22c55e); border-color: color-mix(in srgb, var(--mb-success, #22c55e) 45%, transparent); }
.lr-binding-pill.is-bypassed { color: var(--mb-warning, #f59e0b); }
.lr-header-actions, .btn-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.lr-btn { padding: 7px 13px; border-radius: 9px; border: 1px solid var(--mb-glass-border); background: var(--mb-glass-regular); color: var(--mb-text); font-size: 12.5px; font-weight: 600; cursor: pointer; }
.lr-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.lr-btn.is-primary { background: var(--mb-accent); border-color: var(--mb-accent); color: #fff; }
.lr-btn.is-subtle.is-on { border-color: var(--mb-accent); background: var(--mb-accent-soft); }
.lr-btn.is-emergency { background: #dc2626; border-color: #ef4444; color: #fff; box-shadow: 0 2px 10px rgba(220, 38, 38, 0.35); }
.lr-btn.is-danger-outline { border-color: rgba(239, 68, 68, 0.5); color: #ef4444; }
.lr-banner { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; padding: 10px 14px; border-radius: 10px; font-size: 12.5px; }
.lr-banner.is-error { border: 1px solid rgba(239, 68, 68, 0.45); background: rgba(239, 68, 68, 0.12); color: var(--mb-text); }
.lr-banner.is-info { border: 1px solid color-mix(in srgb, var(--mb-accent) 40%, transparent); background: var(--mb-accent-soft); }
.lr-stepper { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 8px; }
.step-pill { display: grid; gap: 2px; text-align: left; padding: 10px 12px; border-radius: 11px; border: 1px solid var(--mb-glass-border); background: var(--mb-glass-regular); color: var(--mb-text); cursor: pointer; }
.step-pill strong { font-size: 13px; }
.step-pill small { font-size: 11px; color: var(--mb-text-secondary); }
.step-pill.is-active { border-color: var(--mb-accent); background: var(--mb-accent-soft); }
.lr-step-grid, .lr-card, .safety-checklist, .position-list { display: grid; gap: 14px; }
.card-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 12px; }
.card-head h2, .card-head h3 { margin: 0; font-size: 16px; }
.card-head p { margin: 4px 0 0; font-size: 12.5px; color: var(--mb-text-secondary); line-height: 1.5; }
.form-grid-2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 11px; }
.form-grid-3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 11px; }
.field { display: grid; gap: 5px; }
.field span { font-size: 12px; color: var(--mb-text-secondary); }
.lr-input { width: 100%; box-sizing: border-box; padding: 7px 10px; border-radius: 8px; border: 1px solid var(--mb-glass-border); background: color-mix(in srgb, var(--mb-glass-regular) 75%, transparent); color: var(--mb-text); font-size: 13px; }
.dims-row { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 6px; }
.sub-row { display: grid; grid-template-columns: 1.4fr 1fr; gap: 6px; }
.lr-checkbox { display: flex; align-items: flex-start; gap: 9px; font-size: 12.5px; line-height: 1.5; cursor: pointer; }
.lr-checkbox input { margin-top: 3px; }
.cal-box, .cal-detail-card, .confirm-point-box, .binding-active-card, .remote-active-bar { display: grid; gap: 10px; padding: 12px 14px; border-radius: 11px; border: 1px solid var(--mb-glass-border); background: color-mix(in srgb, var(--mb-glass-regular) 65%, transparent); }
.cal-box-head, .remote-active-bar, .binding-active-card { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; }
.cal-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; font-size: 12.5px; }
.cal-explain { margin: 0; font-size: 12px; color: var(--mb-text-secondary); }
.cal-status.is-ok, .status-chip.is-pass { color: #22c55e; border-color: rgba(34, 197, 94, 0.4); }
.cal-status.is-pending, .status-chip.is-warn { color: #f59e0b; border-color: rgba(245, 158, 11, 0.4); }
.status-chip.is-fail { color: #ef4444; border-color: rgba(239, 68, 68, 0.4); }
.manual-spl-form { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)) auto; align-items: end; gap: 8px; }
.metric-strip { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--mb-glass-border); }
.metric-strip small { display: block; font-size: 11px; color: var(--mb-text-secondary); }
.metric-strip strong { font-size: 14px; font-variant-numeric: tabular-nums; }
.ladder-grid { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 8px; }
.ladder-chip { display: grid; gap: 3px; padding: 10px 8px; border-radius: 10px; border: 1px solid var(--mb-glass-border); background: var(--mb-glass-regular); color: var(--mb-text); cursor: pointer; }
.ladder-chip.is-active { border-color: var(--mb-accent); background: var(--mb-accent-soft); }
.ladder-chip strong { font-size: 13.5px; }
.ladder-chip small { font-size: 10.5px; color: var(--mb-text-secondary); }
.position-row { display: grid; grid-template-columns: 30px 1fr auto; align-items: center; gap: 12px; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--mb-glass-border); }
.position-row.is-current { border-color: var(--mb-accent); background: var(--mb-accent-soft); }
.position-row.is-done { border-color: rgba(34, 197, 94, 0.35); }
.pos-index { width: 26px; height: 26px; border-radius: 999px; display: grid; place-items: center; font-size: 12px; font-weight: 700; background: var(--mb-glass-regular); border: 1px solid var(--mb-glass-border); }
.pos-title-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.pos-copy small { color: var(--mb-text-secondary); font-size: 12px; }
.badge { padding: 1px 7px; border-radius: 999px; font-size: 10.5px; font-weight: 600; }
.badge.is-holdout { background: rgba(168, 85, 247, 0.16); color: #c084fc; }
.badge.is-sweet { background: rgba(56, 189, 248, 0.16); color: #38bdf8; }
.strength-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; }
.strength-bar input[type='range'] { flex: 1; min-width: 160px; }
.peq-table-wrap { overflow-x: auto; }
.lr-table { width: 100%; border-collapse: collapse; font-size: 12.5px; font-variant-numeric: tabular-nums; }
.lr-table th, .lr-table td { padding: 8px 10px; border-bottom: 1px solid var(--mb-divider); text-align: left; }
.lr-table th { font-size: 11.5px; color: var(--mb-text-secondary); }
.ch-tag { padding: 2px 7px; border-radius: 6px; font-size: 11px; font-weight: 600; }
.ch-tag.is-left { background: rgba(56, 189, 248, 0.16); color: #38bdf8; }
.ch-tag.is-right { background: rgba(192, 132, 252, 0.16); color: #c084fc; }
.explain-columns { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.explain-box { padding: 11px 13px; border-radius: 10px; border: 1px solid var(--mb-glass-border); }
.explain-box h4 { margin: 0 0 6px; font-size: 13px; }
.explain-box ul { margin: 0; padding-left: 16px; font-size: 12px; color: var(--mb-text-secondary); display: grid; gap: 4px; }
.ab-toggle-row { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.ab-big-btn { display: grid; gap: 4px; padding: 16px; border-radius: 12px; border: 1.5px solid var(--mb-glass-border); background: var(--mb-glass-regular); color: var(--mb-text); text-align: left; cursor: pointer; }
.ab-big-btn.is-selected { border-color: var(--mb-accent); background: var(--mb-accent-soft); }
.ab-big-btn strong { font-size: 15px; }
.ab-big-btn small { font-size: 12px; color: var(--mb-text-secondary); }
.scope-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.scope-card { display: grid; gap: 4px; text-align: left; padding: 12px; border-radius: 11px; border: 1px solid var(--mb-glass-border); background: var(--mb-glass-regular); color: var(--mb-text); cursor: pointer; }
.scope-card.is-active { border-color: var(--mb-accent); background: var(--mb-accent-soft); }
.scope-card strong { font-size: 13.5px; }
.scope-card small { font-size: 11.5px; color: var(--mb-text-secondary); }
.diag-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 8px; }
.diag-item { display: grid; gap: 2px; padding: 9px 11px; border-radius: 9px; border: 1px solid var(--mb-glass-border); font-size: 12px; }
.diag-item.is-pass strong { color: #22c55e; }
.diag-item.is-fail strong { color: #ef4444; }
.diag-item small { color: var(--mb-text-secondary); font-size: 11px; }
.remote-grant-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.remote-grant-row .lr-input { max-width: 340px; }
.lr-muted { font-size: 12px; color: var(--mb-text-secondary); margin: 0; }
.step-footer-actions { display: flex; justify-content: flex-end; }
@media (max-width: 860px) {
  .lr-stepper, .form-grid-2, .form-grid-3, .metric-strip, .ladder-grid, .explain-columns, .scope-grid, .ab-toggle-row {
    grid-template-columns: 1fr;
  }
}
</style>
