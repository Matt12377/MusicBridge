import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type {
  AcousticsCalibrationPoint,
  AcousticsCalDirection,
  AcousticsCalOrientation,
  AcousticsInputDeviceInfo,
  AcousticsOfflineDiagnosticsResult,
  AcousticsSweepTier,
  AcousticsMeasurementChannel,
  AudioPeqBand,
} from '@music-bridge/contracts';
import type { Logger } from '../shared/logger.js';

export interface NativeParsedCalibration {
  valid: boolean;
  error: string | null;
  sha256: string;
  orientation: AcousticsCalOrientation;
  direction: AcousticsCalDirection;
  hasPhaseData: boolean;
  sensitivityHeaderDb: number | null;
  sourceEncoding: string;
  minFreqHz: number;
  maxFreqHz: number;
  pointCount: number;
  headerPreview: string[];
  points: AcousticsCalibrationPoint[];
}

export interface NativeGeneratedStimulusWav {
  sampleRateHz: number;
  totalFrames: number;
  totalBytes: number;
  actualPeakLeftDbfs: number;
  actualPeakRightDbfs: number;
  analysisReferenceDigest: string;
  actualSentDigest: string;
}

export function resolveAcousticsEngineBinaryPath(explicitPath?: string | null): string | null {
  if (explicitPath && existsSync(explicitPath)) return explicitPath;
  const candidates = [
    path.resolve(process.cwd(), 'apps/desktop/native/acoustics-engine/darwin-arm64/bin/mousa-acoustics-engine'),
    path.resolve(process.cwd(), '../../apps/desktop/native/acoustics-engine/darwin-arm64/bin/mousa-acoustics-engine'),
  ];
  for (const cand of candidates) {
    if (existsSync(cand)) return cand;
  }
  return null;
}

export class AcousticsEngineProcess {
  readonly binaryPath: string | null;
  private versionCache: string | null = null;

  constructor(
    binaryPath: string | null,
    private readonly logger: Logger,
  ) {
    this.binaryPath = resolveAcousticsEngineBinaryPath(binaryPath);
  }

  isAvailable(): boolean {
    return this.binaryPath !== null && existsSync(this.binaryPath);
  }

  getVersion(): string | null {
    return this.versionCache ?? (this.isAvailable() ? '1.0.0' : null);
  }

  private execOneshot(args: readonly string[], stdinText?: string, timeoutMs = 15_000): Promise<string | null> {
    if (!this.binaryPath || !existsSync(this.binaryPath)) return Promise.resolve(null);
    return new Promise((resolve) => {
      const child = execFile(
        this.binaryPath!,
        [...args],
        { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' },
        (err, stdout) => {
          if (err && (!stdout || stdout.trim().length === 0)) {
            this.logger.warn?.('acoustics-engine oneshot failed', { args: args[0], error: err.message });
            resolve(null);
            return;
          }
          resolve(stdout.trim());
        },
      );
      if (stdinText !== undefined && child.stdin) {
        child.stdin.write(stdinText);
        child.stdin.end();
      }
    });
  }

  async probeVersion(): Promise<string | null> {
    const out = await this.execOneshot(['--version'], undefined, 5_000);
    if (!out) return null;
    try {
      const parsed = JSON.parse(out) as { version?: string };
      if (typeof parsed.version === 'string' && parsed.version.length > 0) {
        this.versionCache = parsed.version;
        return parsed.version;
      }
    } catch {
      // ignore
    }
    return null;
  }

  async listInputDevices(): Promise<AcousticsInputDeviceInfo[]> {
    const out = await this.execOneshot(['--list-inputs'], undefined, 8_000);
    if (!out) return [];
    try {
      const parsed = JSON.parse(out) as { ok?: boolean; devices?: AcousticsInputDeviceInfo[] };
      if (parsed.ok && Array.isArray(parsed.devices)) {
        return parsed.devices;
      }
    } catch {
      // ignore
    }
    return [];
  }

  async runSelfTest(): Promise<AcousticsOfflineDiagnosticsResult | null> {
    const out = await this.execOneshot(['--self-test'], undefined, 20_000);
    if (!out) return null;
    try {
      const parsed = JSON.parse(out) as {
        passed?: boolean;
        engineVersion?: string;
        checks?: Array<{ id: string; label: string; passed: boolean; detail: string }>;
      };
      if (typeof parsed.passed === 'boolean' && Array.isArray(parsed.checks)) {
        return {
          passed: parsed.passed,
          engineVersion: parsed.engineVersion ?? '1.0.0',
          checks: parsed.checks,
          ranAt: new Date().toISOString(),
        };
      }
    } catch {
      // ignore
    }
    return null;
  }

  async parseCalibrationText(
    rawText: string,
    directionOverride?: AcousticsCalDirection,
    orientationOverride?: AcousticsCalOrientation,
  ): Promise<NativeParsedCalibration | null> {
    const args = ['--parse-cal'];
    if (directionOverride || orientationOverride) {
      args.push(directionOverride ?? '');
      if (orientationOverride) args.push(orientationOverride);
    }
    const out = await this.execOneshot(args, rawText, 8_000);
    if (!out) return null;
    try {
      return JSON.parse(out) as NativeParsedCalibration;
    } catch {
      return null;
    }
  }

  async generateStimulusWav(params: {
    outWavPath: string;
    tier: AcousticsSweepTier;
    levelDbfs: number;
    channel: AcousticsMeasurementChannel;
    referenceSpeaker: 'left' | 'right';
    leftBands?: readonly AudioPeqBand[];
    rightBands?: readonly AudioPeqBand[];
    commonAttenuationDb?: number;
  }): Promise<NativeGeneratedStimulusWav | null> {
    const args = [
      '--generate-stimulus-wav',
      params.outWavPath,
      params.tier,
      String(params.levelDbfs),
      params.channel,
      params.referenceSpeaker,
    ];
    let stdinJson: string | undefined;
    if ((params.leftBands && params.leftBands.length > 0) || (params.rightBands && params.rightBands.length > 0) || params.commonAttenuationDb) {
      args.push('--peq-stdin');
      stdinJson = JSON.stringify({
        leftBands: params.leftBands ?? [],
        rightBands: params.rightBands ?? [],
        commonAttenuationDb: params.commonAttenuationDb ?? 0,
      });
    }
    const out = await this.execOneshot(args, stdinJson, 15_000);
    if (!out) return null;
    try {
      const parsed = JSON.parse(out) as { ok?: boolean } & Partial<NativeGeneratedStimulusWav>;
      if (parsed.ok && typeof parsed.totalFrames === 'number' && typeof parsed.actualSentDigest === 'string') {
        return {
          sampleRateHz: parsed.sampleRateHz ?? 48000,
          totalFrames: parsed.totalFrames,
          totalBytes: parsed.totalBytes ?? 0,
          actualPeakLeftDbfs: parsed.actualPeakLeftDbfs ?? -120,
          actualPeakRightDbfs: parsed.actualPeakRightDbfs ?? -120,
          analysisReferenceDigest: parsed.analysisReferenceDigest ?? '',
          actualSentDigest: parsed.actualSentDigest,
        };
      }
    } catch {
      // ignore
    }
    return null;
  }
}
