import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type {
  AcousticsAnalysisResult,
  AcousticsCalibrationProfile,
  AcousticsCaptureRecord,
  AcousticsCorrectionCandidate,
  AcousticsExportFormat,
  AcousticsExportResult,
  AcousticsMeasurementPlan,
  AcousticsPathSnapshot,
  AcousticsReverificationReport,
  AcousticsRoomBinding,
  AcousticsRoomProfile,
  AudioDspConfig,
} from '@music-bridge/contracts';
import { ACOUSTICS_CONTRACT_VERSION } from '@music-bridge/contracts';

export interface AcousticsPersistedVaultState {
  contractVersion: typeof ACOUSTICS_CONTRACT_VERSION;
  activeRoomId: string | null;
  rooms: AcousticsRoomProfile[];
  calibrations: AcousticsCalibrationProfile[];
  activePath: AcousticsPathSnapshot | null;
  plans: AcousticsMeasurementPlan[];
  /** Includes BOTH fitting and sealed holdout captures (holdout strictly filtered out of public projection until unsealed!). */
  captures: AcousticsCaptureRecord[];
  analyses: AcousticsAnalysisResult[];
  candidates: AcousticsCorrectionCandidate[];
  reverifications: AcousticsReverificationReport[];
  bindings: AcousticsRoomBinding[];
  /** Audit log for holdout position sealing/unsealing (§10.1, J02). */
  holdoutAuditLog: Array<{ planId: string; positionId: string; event: 'sealed' | 'unsealed'; at: string; candidateId?: string }>;
  /** 试听前 DSP 配置持久化快照，防止异常重启后临时试听滤波残留（AC04）。 */
  preAuditionDspBackup?: AudioDspConfig | null;
}

function createEmptyVaultState(): AcousticsPersistedVaultState {
  return {
    contractVersion: ACOUSTICS_CONTRACT_VERSION,
    activeRoomId: null,
    rooms: [],
    calibrations: [],
    activePath: null,
    plans: [],
    captures: [],
    analyses: [],
    candidates: [],
    reverifications: [],
    bindings: [],
    holdoutAuditLog: [],
    preAuditionDspBackup: null,
  };
}

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function assertSafeAssetId(id: string): string {
  if (!/^[a-zA-Z0-9._-]{1,128}$/u.test(id)) {
    throw new Error(`非法声学资产标识符: ${id}`);
  }
  return id;
}

/**
 * Atomic, isolated local vault for Mousa 7.0 Acoustics (§10.1-10.2, D01-D02).
 * Completely separate from music library, convolution-ir/, and production SQLite DBs.
 */
export class AcousticsVault {
  readonly rootDir: string;
  readonly irAssetsDir: string;
  readonly calDir: string;
  readonly exportsDir: string;
  private readonly statePath: string;
  private state: AcousticsPersistedVaultState;

  constructor(dataDirectory: string) {
    this.rootDir = path.join(dataDirectory, 'acoustics');
    this.irAssetsDir = path.join(this.rootDir, 'ir-assets');
    this.calDir = path.join(this.rootDir, 'calibrations');
    this.exportsDir = path.join(this.rootDir, 'exports');
    this.statePath = path.join(this.rootDir, 'vault.v1.json');
    mkdirSync(this.irAssetsDir, { recursive: true });
    mkdirSync(this.calDir, { recursive: true });
    mkdirSync(this.exportsDir, { recursive: true });
    this.state = this.load();
  }

  private load(): AcousticsPersistedVaultState {
    if (!existsSync(this.statePath)) return createEmptyVaultState();
    try {
      const parsed = JSON.parse(readFileSync(this.statePath, 'utf8')) as Partial<AcousticsPersistedVaultState>;
      if (parsed.contractVersion !== ACOUSTICS_CONTRACT_VERSION) return createEmptyVaultState();
      return {
        ...createEmptyVaultState(),
        ...parsed,
        rooms: Array.isArray(parsed.rooms) ? parsed.rooms : [],
        calibrations: Array.isArray(parsed.calibrations) ? parsed.calibrations : [],
        plans: Array.isArray(parsed.plans) ? parsed.plans : [],
        captures: Array.isArray(parsed.captures) ? parsed.captures : [],
        analyses: Array.isArray(parsed.analyses) ? parsed.analyses : [],
        candidates: Array.isArray(parsed.candidates) ? parsed.candidates : [],
        reverifications: Array.isArray(parsed.reverifications) ? parsed.reverifications : [],
        bindings: Array.isArray(parsed.bindings) ? parsed.bindings : [],
        holdoutAuditLog: Array.isArray(parsed.holdoutAuditLog) ? parsed.holdoutAuditLog : [],
      };
    } catch {
      return createEmptyVaultState();
    }
  }

  getState(): AcousticsPersistedVaultState {
    return this.state;
  }

  commit(): void {
    const serialized = `${JSON.stringify(this.state, null, 2)}\n`;
    const staging = `${this.statePath}.staging.${process.pid}.${Date.now()}`;
    writeFileSync(staging, serialized, { mode: 0o600 });
    renameSync(staging, this.statePath);
  }

  writeIrAssetFloat32Wav(assetId: string, wavBytes: Buffer): { assetId: string; sha256: string; filePath: string } {
    const safe = assertSafeAssetId(assetId);
    const filePath = path.join(this.irAssetsDir, `${safe}.wav`);
    const staging = `${filePath}.staging.${process.pid}`;
    writeFileSync(staging, wavBytes, { mode: 0o600 });
    renameSync(staging, filePath);
    return { assetId: safe, sha256: sha256(wavBytes), filePath };
  }

  readIrAssetVerified(assetId: string, expectedSha256: string | null): Buffer | null {
    const safe = assertSafeAssetId(assetId);
    const filePath = path.join(this.irAssetsDir, `${safe}.wav`);
    if (!existsSync(filePath)) return null;
    const bytes = readFileSync(filePath);
    if (expectedSha256 && sha256(bytes) !== expectedSha256) {
      return null; // Integrity mismatch (D01)
    }
    return bytes;
  }

  writeCalibrationCopy(calId: string, rawText: string): string {
    const safe = assertSafeAssetId(calId);
    const filePath = path.join(this.calDir, `${safe}.cal.txt`);
    const staging = `${filePath}.staging.${process.pid}`;
    writeFileSync(staging, rawText, { encoding: 'utf8', mode: 0o600 });
    renameSync(staging, filePath);
    return filePath;
  }

  /**
   * Standard exchange exporter (§10.2, X03):
   * - Never exports sealed holdout data, raw audio, personal paths, or private identifiers.
   * - Exports UTF-8 .txt (Tab) / .csv (comma) unsmoothed curve, bit-identical IEEE float32 .wav IR, and manifest JSON.
   */
  exportMeasurementArtifact(params: {
    analysis: AcousticsAnalysisResult;
    capture: AcousticsCaptureRecord;
    format: AcousticsExportFormat;
    targetDirectory?: string;
    includeManifest?: boolean;
  }): AcousticsExportResult {
    const outDir = params.targetDirectory
      ? path.resolve(params.targetDirectory)
      : path.join(this.exportsDir, `${assertSafeAssetId(params.analysis.measurementId)}-${Date.now()}`);
    mkdirSync(outDir, { recursive: true });

    const files: string[] = [];
    const checksums: Record<string, string> = {};

    const writeOut = (fileName: string, content: Buffer | string) => {
      const fullPath = path.join(outDir, fileName);
      const staging = `${fullPath}.staging.${process.pid}`;
      writeFileSync(staging, content);
      renameSync(staging, fullPath);
      files.push(fullPath);
      checksums[fileName] = sha256(content);
    };

    if (params.format === 'txt' || params.format === 'csv' || params.format === 'bundle_manifest') {
      const sep = params.format === 'csv' ? ',' : '\t';
      const ext = params.format === 'csv' ? 'csv' : 'txt';
      const lines: string[] = [];
      for (let i = 0; i < params.analysis.freqGridHz.length; i += 1) {
        if (!params.analysis.magValidMask[i]) continue; // Never zero-fill invalid bins!
        const f = params.analysis.freqGridHz[i]!.toFixed(4);
        const db = params.analysis.magnitudeDb[i]!.toFixed(3);
        if (params.analysis.phaseValidMask[i]) {
          lines.push(`${f}${sep}${db}${sep}${params.analysis.phaseDeg[i]!.toFixed(2)}`);
        } else {
          lines.push(`${f}${sep}${db}`);
        }
      }
      writeOut(`freq-response-${params.analysis.channel}.${ext}`, `${lines.join('\n')}\n`);
    }

    if (params.format === 'wav_ir' || params.format === 'bundle_manifest') {
      if (!params.capture.irAssetId) {
        return { exported: false, error: '该测量记录缺少完整测量 IR 资产。' };
      }
      const irBytes = this.readIrAssetVerified(params.capture.irAssetId, params.capture.irAssetSha256);
      if (!irBytes) {
        return { exported: false, error: '测量 IR 资产完整性校验失败（文件损坏或丢失）。' };
      }
      writeOut(`measurement-ir-${params.analysis.channel}-precal-f32.wav`, irBytes);
    }

    let manifestSha = '';
    if (params.includeManifest !== false || params.format === 'bundle_manifest') {
      const manifestObj = {
        contractVersion: ACOUSTICS_CONTRACT_VERSION,
        purpose: 'mousa_measurement_exchange_not_playback_filter',
        warning: '此文件为房间实测响应/测量IR，不可直接作为回放卷积滤波器使用。',
        measurementId: params.analysis.measurementId,
        channel: params.analysis.channel,
        sampleRateHz: params.analysis.sampleRateHz,
        irZeroFrame: params.analysis.irZeroFrame,
        windowLeftMs: params.analysis.windowLeftMs,
        windowRightMs: params.analysis.windowRightMs,
        smoothingOctaveFraction: params.analysis.smoothingOctaveFraction,
        calibrationApplied: params.analysis.calibrationApplied,
        calibrationDigest: params.analysis.calibrationDigest,
        unit: params.analysis.unit,
        sweepTier: params.capture.sweepTier,
        levelDbfs: params.capture.levelDbfs,
        commonAttenuationDb: params.capture.commonAttenuationDb,
        clockDriftPpm: params.capture.clockDriftPpm,
        checksums,
      };
      const manifestJson = `${JSON.stringify(manifestObj, null, 2)}\n`;
      writeOut('manifest.json', manifestJson);
      manifestSha = sha256(manifestJson);
    }

    const finalSha = manifestSha || Object.values(checksums)[0];
    return {
      exported: true,
      outputDir: outDir,
      files,
      ...(finalSha ? { manifestSha256: finalSha } : {}),
    };
  }
}
