import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type {
  AudioCoreAudioDevice,
  AudioDspConfig,
  AudioEngineTelemetry,
  AudioSignalPathStage,
} from '@music-bridge/contracts';
import { createEmptyAudioEngineTelemetry } from '@music-bridge/contracts';
import type { Logger } from '../shared/logger.js';

export interface NativePlayCommand {
  sessionId: string;
  mediaUrl: string;
  formatHint?: string;
  localFilePath?: string;
  ffmpegPath?: string;
  outputMode: 'coreaudio' | 'lpcm-stream';
  deviceUid?: string;
  lpcmPort?: number;
  lpcmStreamId?: string;
  lpcmFormat?: 'wav' | 'flac';
  lpcmPacingMode?: 'realtime' | 'burst_cache';
  startPositionMs?: number;
  endPositionMs?: number;
  dsp: AudioDspConfig;
  effectiveLevelingDb: number;
  sourceTruePeakDb?: number | undefined;
  resolvedIrPath: string | null;
}

export interface NativeLoudnessMeasurement {
  integratedLufs: number;
  truePeakDbtp: number;
  sampleRateHz: number;
  channels: number;
  durationMs: number;
  /** Compact 0.1 LU sparse histogram of 400 ms BS.1770-4 blocks above -70 LUFS: [lufsTenths, blockCount]. */
  blockHistogram?: Array<[number, number]>;
}

export interface NativeIrInspection {
  sampleRateHz: number;
  channels: number;
  frames: number;
}

export interface NativeEngineRawTelemetry {
  sessionId: string;
  backend: 'coreaudio' | 'upnp';
  deviceName: string;
  inputFormat: string;
  outputFormat: string;
  inputSampleRateHz: number;
  outputSampleRateHz: number;
  sourceBitsPerSample?: number;
  outputBitsPerSample?: number;
  sourceIsLossless?: boolean;
  durationMs: number;
  positionMs: number;
  bitPerfect: boolean;
  exclusiveActive: boolean;
  integerModeActive: boolean;
  dopActive: boolean;
  peqActive: boolean;
  loudnessActive: boolean;
  studioToneActive?: boolean;
  convolutionActive: boolean;
  roomCorrectionActive?: boolean;
  roomCorrectionDesignDigest?: string | null;
  roomCorrectionExecutionDigest?: string | null;
  roomCorrectionFixedLatencyFrames?: number;
  appliedHeadroomDb: number;
  appliedLevelingDb: number;
  limiterReductionDb?: number;
  peakDbLeft: number;
  peakDbRight: number;
  clippedSamples: number;
}

export interface AudioEngineProcessListener {
  onState?(sessionId: string, state: 'preparing' | 'playing' | 'paused'): void;
  onTelemetry?(raw: NativeEngineRawTelemetry): void;
  onTrackPromoted?(fromSessionId: string, toSessionId: string): void;
  onEnded?(sessionId: string): void;
  onStopped?(): void;
  onError?(sessionId: string, message: string): void;
  onDevices?(devices: readonly AudioCoreAudioDevice[]): void;
}

export function serializeDspForNative(
  config: AudioDspConfig,
  effectiveLevelingDb: number,
  resolvedIrPath: string | null,
  sourceTruePeakDb?: number,
): Record<string, unknown> {
  return {
    pureDirect: config.output.pureDirect,
    peqEnabled: config.peq.enabled,
    peqBands: config.peq.bands.map((b) => ({
      enabled: b.enabled,
      type: b.type,
      frequencyHz: b.frequencyHz,
      gainDb: b.gainDb,
      q: b.q,
      ...(b.channel ? { channel: b.channel } : {}),
    })),
    loudnessEnabled: config.loudness.enabled,
    loudnessMode: config.loudness.mode,
    loudnessTier: config.loudness.tier,
    gentleCurve: config.loudness.gentleCurve,
    nightCurve: config.loudness.nightCurve,
    referenceVolumeDb: config.loudness.referenceVolumeDb,
    maxAttenuationDb: config.loudness.maxAttenuationDb,
    headroomMode: config.headroom.mode,
    manualHeadroomDb: config.headroom.manualDb,
    ditherMode: config.headroom.dither,
    volumeLevelingEnabled: config.volumeLeveling.enabled,
    volumeLevelingGainDb:
      config.volumeLeveling.enabled && (config.studioTone !== undefined || !config.output.pureDirect)
        ? effectiveLevelingDb
        : 0,
    ...(typeof sourceTruePeakDb === 'number' && Number.isFinite(sourceTruePeakDb) ? { sourceTruePeakDb } : {}),
    softwareVolumeDb: config.output.softwareVolumeDb,
    convolutionEnabled: config.convolution.enabled && resolvedIrPath !== null,
    convolutionIrPath: resolvedIrPath ?? '',
    convolutionPreGainDb: config.convolution.preGainDb,
    ...(config.studioTone
      ? {
          studioTone: {
            directSource: config.studioTone.directSource,
            comparingOriginal: config.studioTone.comparingOriginal === true,
            levelMode: config.studioTone.levelMode,
            preampDb: config.studioTone.preampDb,
            eqEnabled: config.studioTone.eqEnabled,
            eqProportionalQ: config.studioTone.eqProportionalQ,
            bands: config.studioTone.bands.map((b) => ({
              enabled: b.enabled,
              type: b.type,
              frequencyHz: b.frequencyHz,
              gainDb: b.gainDb,
              q: b.q,
            })),
            clearBass: config.studioTone.clearBass,
            tiltDb: config.studioTone.tiltDb,
            vocalFocus: config.studioTone.vocalFocus,
            spatialStage: config.studioTone.spatialStage,
            transientPunch: config.studioTone.transientPunch,
            analogMode: config.studioTone.analogMode,
            analogDepth: config.studioTone.analogDepth,
            airAmount: config.studioTone.airAmount,
          },
        }
      : {}),
    ...(config.roomCorrection
      ? {
          roomCorrection: {
            enabled: config.roomCorrection.enabled,
            bypassed: config.roomCorrection.bypassed,
            designDigest: config.roomCorrection.designDigest ?? '',
            fixedHeadroomDb: config.roomCorrection.fixedHeadroomDb,
            leftBands: config.roomCorrection.leftBands.map((b) => ({
              enabled: b.enabled,
              type: b.type,
              frequencyHz: b.frequencyHz,
              gainDb: b.gainDb,
              q: b.q,
              channel: 'left',
            })),
            rightBands: config.roomCorrection.rightBands.map((b) => ({
              enabled: b.enabled,
              type: b.type,
              frequencyHz: b.frequencyHz,
              gainDb: b.gainDb,
              q: b.q,
              channel: 'right',
            })),
          },
        }
      : {}),
  };
}

export function countActivePeqBands(config: AudioDspConfig): number {
  if (!config.peq.enabled) return 0;
  return config.peq.bands.filter(
    (b) => b.enabled && (b.type === 'low_pass' || b.type === 'high_pass' || Math.abs(b.gainDb) > 0.01),
  ).length;
}

export function buildSignalPathStages(
  raw: NativeEngineRawTelemetry,
  config: AudioDspConfig,
): AudioSignalPathStage[] {
  const sourceQuality: AudioSignalPathStage['quality'] = raw.sourceIsLossless === false ? 'warning' : 'lossless';
  const stages: AudioSignalPathStage[] = [
    {
      id: 'source',
      label: '音源输入',
      detail: raw.inputFormat,
      kind: 'source',
      quality: sourceQuality,
    },
  ];

  const studioToneMode = Boolean(config.studioTone && !config.roomCorrection?.enabled);
  const studioDirectOnly =
    studioToneMode &&
    config.studioTone!.directSource &&
    !config.volumeLeveling.enabled;

  if ((!studioToneMode && config.output.pureDirect) || studioDirectOnly) {
    stages.push({
      id: 'pure-direct',
      label: 'Pure Direct 零染色直通',
      detail: raw.dopActive ? '1-bit DSD → DoP 无损封装' : '100% 旁路全部 DSP 与音量计算',
      kind: 'decode',
      quality: 'lossless',
    });
  } else {
    stages.push({
      id: 'decode-64',
      label: '64-bit 浮点解码',
      detail: `IEEE 64-bit Float · ${(raw.outputSampleRateHz / 1000).toFixed(1)} kHz`,
      kind: 'decode',
      quality: 'lossless',
    });

    if (Math.abs(raw.appliedLevelingDb) > 0.05) {
      stages.push({
        id: 'leveling',
        label: 'EBU R128 统一响度',
        detail: `${raw.appliedLevelingDb >= 0 ? '+' : ''}${raw.appliedLevelingDb.toFixed(1)} dB（目标 ${config.volumeLeveling.targetLufs} LUFS）`,
        kind: 'dsp',
        quality: 'enhanced',
      });
    }

    if (studioToneMode && config.studioTone) {
      const st = config.studioTone;
      if (st.directSource) {
        stages.push({
          id: 'studio-tone-direct',
          label: '音源直通（仅保留音量均衡）',
          detail: 'Pro 调音链路已旁路',
          kind: 'dsp',
          quality: 'lossless',
        });
      } else if (st.comparingOriginal) {
        stages.push({
          id: 'studio-tone-ab',
          label: '原声 A/B 实时对比中',
          detail: '所有 EQ 与母带模块已临时旁路',
          kind: 'dsp',
          quality: 'lossless',
        });
      } else {
        const activeBandCount = st.eqEnabled
          ? st.bands.filter((b) => b.enabled && Math.abs(b.gainDb) > 0.05).length
          : 0;
        const parts: string[] = [];
        if (activeBandCount > 0) parts.push(`${activeBandCount} 段 EQ`);
        if (Math.abs(st.clearBass) > 0.05) parts.push(`清澈低音 ${st.clearBass > 0 ? '+' : ''}${st.clearBass.toFixed(1)} dB`);
        if (Math.abs(st.tiltDb) > 0.05) parts.push(`母带倾斜 ${st.tiltDb > 0 ? '+' : ''}${st.tiltDb.toFixed(1)} dB`);
        if (Math.abs(st.vocalFocus) > 0.05) parts.push('人声聚焦');
        if (Math.abs(st.spatialStage) > 0.01) parts.push(st.spatialStage < 0 ? '交叉馈送' : '声场扩展');
        if (Math.abs(st.transientPunch) > 0.01) parts.push('瞬态打击');
        if (st.analogMode !== 'off' && st.analogDepth > 0.01) parts.push(`模拟染色(${st.analogMode})`);
        if (st.airAmount > 0.01) parts.push('空气感激励');
        stages.push({
          id: 'studio-tone',
          label: 'Mousa 64-bit Pro 调音室',
          detail: parts.length > 0 ? parts.join(' · ') : '零染色参考母带链（智能防削波待命）',
          kind: 'dsp',
          quality: 'enhanced',
        });
      }
    } else {
      if (Math.abs(raw.appliedHeadroomDb) > 0.05) {
        stages.push({
          id: 'headroom',
          label: '余量防削波保护',
          detail: `${raw.appliedHeadroomDb.toFixed(1)} dB（${config.headroom.mode === 'auto' ? '自动计算' : '手动'}）`,
          kind: 'dsp',
          quality: raw.clippedSamples > 0 ? 'warning' : 'enhanced',
        });
      }

      if (raw.roomCorrectionActive) {
        const lCount = config.roomCorrection?.leftBands.filter((b) => b.enabled && Math.abs(b.gainDb) > 0.01).length ?? 0;
        const rCount = config.roomCorrection?.rightBands.filter((b) => b.enabled && Math.abs(b.gainDb) > 0.01).length ?? 0;
        const digestShort = raw.roomCorrectionExecutionDigest ? ` · ${raw.roomCorrectionExecutionDigest.slice(0, 14)}` : '';
        stages.push({
          id: 'room-correction',
          label: '听音室 64-bit 房间校正 (原声保护)',
          detail: `L ${lCount} 段 / R ${rCount} 段 · 固定延迟 0 帧${digestShort}`,
          kind: 'dsp',
          quality: 'enhanced',
        });
      } else if (config.roomCorrection?.enabled && config.roomCorrection.bypassed) {
        stages.push({
          id: 'room-correction-bypass',
          label: '听音室房间校正（已旁路）',
          detail: config.roomCorrection.bypassReason ?? '保持安全衰减旁路',
          kind: 'dsp',
          quality: 'warning',
        });
      } else if (raw.peqActive) {
        const activeCount = countActivePeqBands(config);
        stages.push({
          id: 'peq',
          label: '64-bit 参数均衡 (PEQ)',
          detail: `${activeCount} 段 TDF-II 滤波器生效中`,
          kind: 'dsp',
          quality: 'enhanced',
        });
      }

      if (raw.convolutionActive) {
        stages.push({
          id: 'convolution',
          label: '64-bit 房间声学卷积',
          detail: config.convolution.irDisplayName ?? 'REW 脉冲响应',
          kind: 'dsp',
          quality: 'enhanced',
        });
      }

      if (raw.loudnessActive) {
        const detail =
          config.loudness.mode === 'scene_tier'
            ? config.loudness.tier === 'night'
              ? '深夜饱满档（适配硬件前级）'
              : '轻声微补档（适配硬件前级）'
            : '软件音量自适应动态等响度';
        stages.push({
          id: 'loudness',
          label: 'Fletcher-Munson Loudness',
          detail,
          kind: 'dsp',
          quality: 'enhanced',
        });
      }
    }

    // Only report integer dither when output wire is actually integer (not CoreAudio Float32)
    const isFloatWire = raw.backend === 'coreaudio' && !raw.integerModeActive && raw.outputFormat.includes('Float');
    if (config.headroom.dither !== 'none' && !isFloatWire) {
      stages.push({
        id: 'dither',
        label: '高精度抖动量化',
        detail: `${config.headroom.dither.toUpperCase()} Dither → 整数输出`,
        kind: 'dsp',
        quality: 'enhanced',
      });
    }
  }

  stages.push({
    id: 'output',
    label: raw.backend === 'upnp' ? 'UPnP 局域网无损推流' : 'CoreAudio HAL 输出',
    detail:
      raw.backend === 'upnp'
        ? `${raw.outputFormat} → ${raw.deviceName}`
        : `${raw.outputFormat}${raw.exclusiveActive ? ' · 独占 Hog Mode' : ''}${raw.integerModeActive ? ' · Integer Mode' : ''}`,
    kind: 'output',
    quality: raw.bitPerfect ? 'lossless' : 'enhanced',
  });

  return stages;
}

export function rawToPublicTelemetry(
  raw: NativeEngineRawTelemetry,
  zoneId: string | null,
  state: AudioEngineTelemetry['state'],
  config: AudioDspConfig,
): AudioEngineTelemetry {
  return {
    backend: raw.backend,
    zoneId,
    deviceName: raw.deviceName,
    state,
    inputFormat: raw.inputFormat,
    outputFormat: raw.outputFormat,
    inputSampleRateHz: raw.inputSampleRateHz,
    outputSampleRateHz: raw.outputSampleRateHz,
    bitPerfect: raw.bitPerfect,
    exclusiveActive: raw.exclusiveActive,
    integerModeActive: raw.integerModeActive,
    dopActive: raw.dopActive,
    appliedLevelingDb: raw.appliedLevelingDb,
    appliedHeadroomDb: raw.appliedHeadroomDb,
    ...(typeof raw.limiterReductionDb === 'number' && Number.isFinite(raw.limiterReductionDb)
      ? { limiterReductionDb: raw.limiterReductionDb }
      : {}),
    ...(typeof raw.studioToneActive === 'boolean' ? { studioToneActive: raw.studioToneActive } : {}),
    peakDbLeft: raw.peakDbLeft,
    peakDbRight: raw.peakDbRight,
    clippedSamples: raw.clippedSamples,
    stages: buildSignalPathStages(raw, config),
  };
}

export class AudioEngineProcess {
  private child: ChildProcessWithoutNullStreams | null = null;
  private version: string | null = null;
  private ready = false;
  private shuttingDown = false;
  private readonly listeners = new Set<AudioEngineProcessListener>();
  private devices: AudioCoreAudioDevice[] = [];
  private telemetry: AudioEngineTelemetry = createEmptyAudioEngineTelemetry();

  constructor(
    private readonly binaryPath: string | null,
    private readonly logger: Logger,
  ) {}

  isAvailable(): boolean {
    return this.binaryPath !== null && existsSync(this.binaryPath);
  }

  getVersion(): string | null {
    return this.version;
  }

  getBinaryPath(): string | null {
    return this.binaryPath;
  }

  getDevices(): readonly AudioCoreAudioDevice[] {
    return this.devices;
  }

  getTelemetry(): AudioEngineTelemetry {
    return this.telemetry;
  }

  setTelemetry(telemetry: AudioEngineTelemetry): void {
    this.telemetry = telemetry;
  }

  addListener(listener: AudioEngineProcessListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async ensureStarted(): Promise<boolean> {
    if (!this.isAvailable() || !this.binaryPath) return false;
    if (this.child && !this.child.killed && this.ready) return true;
    await this.shutdown();
    this.shuttingDown = false;

    const child = spawn(this.binaryPath, ['--daemon'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
    });
    this.child = child;
    this.ready = false;

    const rl = createInterface({ input: child.stdout });
    const readyPromise = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 5_000);
      timer.unref();

      rl.on('line', (line) => {
        if (!line.trim()) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        const event = msg.event;
        if (event === 'ready') {
          this.ready = true;
          this.version = typeof msg.version === 'string' ? msg.version : '2.0.0';
          clearTimeout(timer);
          resolve(true);
          return;
        }
        if (event === 'devices' && Array.isArray(msg.devices)) {
          this.devices = this.normalizeDevices(msg.devices);
          for (const l of this.listeners) l.onDevices?.(this.devices);
          return;
        }
        if (event === 'state' && typeof msg.sessionId === 'string' && typeof msg.state === 'string') {
          const st = msg.state as 'preparing' | 'playing' | 'paused';
          for (const l of this.listeners) l.onState?.(msg.sessionId, st);
          return;
        }
        if (event === 'telemetry' && typeof msg.sessionId === 'string') {
          const raw = msg as unknown as NativeEngineRawTelemetry;
          for (const l of this.listeners) l.onTelemetry?.(raw);
          return;
        }
        if (event === 'track_promoted' && typeof msg.fromSessionId === 'string' && typeof msg.toSessionId === 'string') {
          for (const l of this.listeners) l.onTrackPromoted?.(msg.fromSessionId, msg.toSessionId);
          return;
        }
        if (event === 'ended' && typeof msg.sessionId === 'string') {
          for (const l of this.listeners) l.onEnded?.(msg.sessionId);
          return;
        }
        if (event === 'stopped') {
          for (const l of this.listeners) l.onStopped?.();
          return;
        }
        if (event === 'error' && typeof msg.sessionId === 'string') {
          const message = typeof msg.message === 'string' ? msg.message : '原生音频引擎播放异常';
          for (const l of this.listeners) l.onError?.(msg.sessionId, message);
        }
      });

      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        const wasReady = this.ready;
        if (this.child === child) {
          this.child = null;
          this.ready = false;
        }
        if (!wasReady) resolve(false);
        this.logger.info('audio_engine_process_exited', { code, signal });
        if (wasReady && !this.shuttingDown) {
          // Notify active adapters immediately so playback never freezes in a zombie state!
          for (const l of this.listeners) {
            l.onError?.('*', `原生音频引擎异常退出（code=${code ?? 'null'}, signal=${signal ?? 'null'}）`);
          }
        }
      });
    });

    child.stderr.resume();

    const started = await readyPromise;
    if (started) {
      await this.refreshDevices();
    }
    return started;
  }

  private sendCommand(payload: Record<string, unknown>): boolean {
    if (!this.child || this.child.killed || !this.child.stdin.writable) return false;
    try {
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private normalizeDevices(rawList: unknown[]): AudioCoreAudioDevice[] {
    const out: AudioCoreAudioDevice[] = [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const d = item as Record<string, unknown>;
      if (typeof d.uid !== 'string' || d.uid.length === 0) continue;
      const transport = ['usb', 'builtin', 'thunderbolt', 'hdmi', 'virtual', 'bluetooth', 'other'].includes(
        String(d.transportType),
      )
        ? (d.transportType as AudioCoreAudioDevice['transportType'])
        : 'other';
      out.push({
        uid: d.uid,
        zoneId: `mousa-dac:${d.uid.slice(0, 110)}`,
        name: typeof d.name === 'string' && d.name.length > 0 ? d.name : '音频设备',
        manufacturer: typeof d.manufacturer === 'string' ? d.manufacturer : '',
        transportType: transport,
        channels: typeof d.channels === 'number' && Number.isFinite(d.channels) ? d.channels : 2,
        sampleRates: Array.isArray(d.sampleRates)
          ? d.sampleRates.filter((r): r is number => typeof r === 'number' && Number.isFinite(r))
          : [44100, 48000],
        activeSampleRate: typeof d.activeSampleRate === 'number' ? d.activeSampleRate : 44100,
        supportsIntegerMode: d.supportsIntegerMode === true,
        supportsHogMode: d.supportsHogMode === true,
        isDefault: d.isDefault === true,
      });
    }
    return out;
  }

  async refreshDevices(): Promise<readonly AudioCoreAudioDevice[]> {
    if (!this.isAvailable() || !this.binaryPath) return [];
    const output = await this.execOneshot(['--list-devices'], 5_000);
    if (!output) return this.devices;
    try {
      const parsed = JSON.parse(output) as { ok?: boolean; version?: string; devices?: unknown[] };
      if (parsed.ok && Array.isArray(parsed.devices)) {
        if (typeof parsed.version === 'string') this.version = parsed.version;
        this.devices = this.normalizeDevices(parsed.devices);
      }
    } catch {
      // ignore malformed output
    }
    return this.devices;
  }

  private buildPlayPayload(op: 'play' | 'queue_next', command: NativePlayCommand): Record<string, unknown> {
    return {
      op,
      sessionId: command.sessionId,
      mediaUrl: command.mediaUrl,
      formatHint: command.formatHint ?? '',
      localFilePath: command.localFilePath ?? '',
      ffmpegPath: command.ffmpegPath ?? '',
      outputMode: command.outputMode,
      deviceUid: command.deviceUid ?? 'default',
      exclusiveMode: command.dsp.output.exclusiveMode,
      integerMode: command.dsp.output.integerMode,
      dopEnabled: command.dsp.output.dopEnabled,
      resyncDelayMs: command.dsp.output.resyncDelayMs,
      maxSampleRateHz: command.dsp.output.maxSampleRateHz,
      lpcmPort: command.lpcmPort ?? 0,
      lpcmStreamId: command.lpcmStreamId ?? command.sessionId,
      lpcmFormat: command.lpcmFormat ?? 'wav',
      lpcmPacingMode:
        command.lpcmPacingMode ??
        (command.dsp.output.upnpStreamingMode === 'full_cache' ? 'burst_cache' : 'realtime'),
      startPositionMs: command.startPositionMs ?? 0,
      endPositionMs: command.endPositionMs ?? 0,
      effectiveLevelingDb: command.effectiveLevelingDb,
      ...(typeof command.sourceTruePeakDb === 'number' && Number.isFinite(command.sourceTruePeakDb)
        ? { sourceTruePeakDb: command.sourceTruePeakDb }
        : {}),
      dsp: serializeDspForNative(command.dsp, command.effectiveLevelingDb, command.resolvedIrPath, command.sourceTruePeakDb),
    };
  }

  async play(command: NativePlayCommand): Promise<boolean> {
    const ok = await this.ensureStarted();
    if (!ok) return false;
    return this.sendCommand(this.buildPlayPayload('play', command));
  }

  queueNext(command: NativePlayCommand): boolean {
    if (!this.child || !this.ready) return false;
    return this.sendCommand(this.buildPlayPayload('queue_next', command));
  }

  updateQueuedLeveling(sessionId: string, effectiveLevelingDb: number, sourceTruePeakDb?: number): boolean {
    if (!this.child || !this.ready) return false;
    return this.sendCommand({
      op: 'update_queued_leveling',
      sessionId,
      effectiveLevelingDb,
      ...(typeof sourceTruePeakDb === 'number' && Number.isFinite(sourceTruePeakDb)
        ? { sourceTruePeakDb }
        : { clearSourceTruePeak: true }),
    });
  }

  cancelNext(): boolean {
    if (!this.child || !this.ready) return false;
    return this.sendCommand({ op: 'cancel_next' });
  }

  updateDsp(
    config: AudioDspConfig,
    effectiveLevelingDb: number,
    resolvedIrPath: string | null,
    sourceTruePeakDb?: number,
  ): void {
    if (!this.child || !this.ready) return;
    this.sendCommand({
      op: 'update_dsp',
      lpcmPacingMode: config.output.upnpStreamingMode === 'full_cache' ? 'burst_cache' : 'realtime',
      dsp: serializeDspForNative(config, effectiveLevelingDb, resolvedIrPath, sourceTruePeakDb),
    });
  }

  pause(): void {
    this.sendCommand({ op: 'pause' });
  }

  resume(): void {
    this.sendCommand({ op: 'resume' });
  }

  seek(positionMs: number): void {
    this.sendCommand({ op: 'seek', positionMs: Math.max(0, Math.round(positionMs)) });
  }

  stop(): void {
    this.sendCommand({ op: 'stop' });
  }

  /** Sends stop and waits for the native daemon's {"event":"stopped"} ack (after CoreAudio Hog Mode release!). */
  async stopAndWait(timeoutMs = 2_500): Promise<boolean> {
    if (!this.child || !this.ready) return true;
    const child = this.child;
    return await new Promise<boolean>((resolve) => {
      let done = false;
      const finish = (ok: boolean): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        detach();
        child.off('exit', onExit);
        resolve(ok);
      };
      const onExit = (): void => finish(true);
      const detach = this.addListener({
        onStopped: () => finish(true),
      });
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref();
      child.once('exit', onExit);
      if (!this.sendCommand({ op: 'stop' })) {
        finish(false);
      }
    });
  }

  resetClips(): void {
    this.sendCommand({ op: 'reset_clips' });
  }

  async analyzeLoudnessFile(
    filePath: string,
    signalOrOpts?: AbortSignal | { startMs?: number; endMs?: number; ffmpegPath?: string; signal?: AbortSignal },
  ): Promise<NativeLoudnessMeasurement | null> {
    if (!this.isAvailable() || !this.binaryPath) return null;
    const opts =
      signalOrOpts && 'aborted' in signalOrOpts
        ? { signal: signalOrOpts }
        : (signalOrOpts ?? {});
    const args = ['--analyze-loudness', filePath];
    if (opts.startMs && opts.startMs > 0) args.push('--start-ms', String(Math.round(opts.startMs)));
    if (opts.endMs && opts.endMs > 0) args.push('--end-ms', String(Math.round(opts.endMs)));
    if (opts.ffmpegPath) args.push('--ffmpeg', opts.ffmpegPath);

    const output = await this.execOneshot(args, 90_000, opts.signal);
    if (!output) return null;
    try {
      const parsed = JSON.parse(output) as {
        ok?: boolean;
        integratedLufs?: number;
        truePeakDbtp?: number;
        sampleRateHz?: number;
        channels?: number;
        durationMs?: number;
        blockHistogram?: unknown;
      };
      if (
        parsed.ok &&
        typeof parsed.integratedLufs === 'number' &&
        Number.isFinite(parsed.integratedLufs) &&
        typeof parsed.truePeakDbtp === 'number' &&
        Number.isFinite(parsed.truePeakDbtp)
      ) {
        let blockHistogram: Array<[number, number]> | undefined;
        if (Array.isArray(parsed.blockHistogram)) {
          const clean: Array<[number, number]> = [];
          for (const entry of parsed.blockHistogram) {
            if (
              Array.isArray(entry) &&
              entry.length === 2 &&
              typeof entry[0] === 'number' &&
              typeof entry[1] === 'number' &&
              Number.isFinite(entry[0]) &&
              Number.isFinite(entry[1]) &&
              entry[1] > 0
            ) {
              clean.push([Math.round(entry[0]), Math.round(entry[1])]);
            }
          }
          if (clean.length > 0) blockHistogram = clean;
        }
        return {
          integratedLufs: parsed.integratedLufs,
          truePeakDbtp: parsed.truePeakDbtp,
          sampleRateHz: parsed.sampleRateHz ?? 44100,
          channels: parsed.channels ?? 2,
          durationMs: parsed.durationMs ?? 0,
          ...(blockHistogram ? { blockHistogram } : {}),
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  async inspectIrFile(wavPath: string): Promise<NativeIrInspection | null> {
    if (!this.isAvailable() || !this.binaryPath) return null;
    const output = await this.execOneshot(['--inspect-ir', wavPath], 10_000);
    if (!output) return null;
    try {
      const parsed = JSON.parse(output) as {
        ok?: boolean;
        sampleRateHz?: number;
        channels?: number;
        frames?: number;
      };
      if (
        parsed.ok &&
        typeof parsed.sampleRateHz === 'number' &&
        typeof parsed.channels === 'number' &&
        typeof parsed.frames === 'number'
      ) {
        return {
          sampleRateHz: parsed.sampleRateHz,
          channels: parsed.channels,
          frames: parsed.frames,
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  private execOneshot(args: readonly string[], timeoutMs: number, signal?: AbortSignal): Promise<string | null> {
    if (!this.binaryPath || signal?.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
      // Keep stdin piped (not ignored) and drain stderr so stderr never deadlocks at 64 KiB
      const child = spawn(this.binaryPath!, [...args], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' },
      });
      child.stderr.resume();
      let stdout = '';
      let settled = false;
      const finish = (val: string | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(val);
      };
      const onAbort = () => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish(null);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish(null);
      }, timeoutMs);
      timer.unref();
      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < 512 * 1024) stdout += chunk.toString('utf8');
      });
      child.once('error', () => finish(null));
      child.once('close', (code) => finish(code === 0 ? stdout.trim() : null));
    });
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (!this.child) return;
    const child = this.child;
    this.child = null;
    this.ready = false;
    try {
      child.stdin.write('{"op":"shutdown"}\n');
      child.stdin.end();
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 2_000);
      timer.unref();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}
