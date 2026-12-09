import { createHash } from 'node:crypto';
import type {
  AcousticsAnalysisResult,
  AcousticsCalDirection,
  AcousticsCalOrientation,
  AcousticsCalibrationPoint,
  AcousticsCalibrationProfile,
  AcousticsCorrectionCandidate,
  AcousticsMeasurementChannel,
  AcousticsPeakTargetSpec,
  AcousticsPeakVerificationResult,
  AcousticsPositionRole,
  AcousticsReverificationReport,
  AcousticsWaterfallSlice,
  AudioPeqBand,
  AudioRoomCorrectionScope,
} from '@music-bridge/contracts';
import { ACOUSTICS_CONTRACT_VERSION } from '@music-bridge/contracts';

const TWO_PI = Math.PI * 2;

export interface BiquadCoeffsTs {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

export function sha256Text(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

export function computePeakingBiquadTs(sampleRateHz: number, freqHz: number, gainDb: number, q: number): BiquadCoeffsTs {
  if (sampleRateHz <= 0 || freqHz <= 0 || q <= 0 || Math.abs(gainDb) < 1e-9) {
    return { b0: 1, b1: 0, b2: 0, a1: 0, a2: 0 };
  }
  const safeFreq = Math.min(sampleRateHz * 0.49, Math.max(10, freqHz));
  const safeQ = Math.min(20, Math.max(0.1, q));
  const safeGain = Math.min(18, Math.max(-18, gainDb));
  const w0 = (TWO_PI * safeFreq) / sampleRateHz;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const A = Math.pow(10, safeGain / 40);
  const alpha = sinW0 / (2 * safeQ);
  const b0 = 1 + alpha * A;
  const b1 = -2 * cosW0;
  const b2 = 1 - alpha * A;
  const a0 = 1 + alpha / A;
  const a1 = -2 * cosW0;
  const a2 = 1 - alpha / A;
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

export function isBiquadStableTs(c: BiquadCoeffsTs): boolean {
  return (
    Number.isFinite(c.b0) &&
    Number.isFinite(c.b1) &&
    Number.isFinite(c.b2) &&
    Number.isFinite(c.a1) &&
    Number.isFinite(c.a2) &&
    Math.abs(c.a2) < 1 - 1e-12 &&
    Math.abs(c.a1) < 1 + c.a2 - 1e-12
  );
}

export function evaluateBiquadDbTs(c: BiquadCoeffsTs, sampleRateHz: number, freqHz: number): number {
  const w = (TWO_PI * freqHz) / sampleRateHz;
  const cos1 = Math.cos(w);
  const sin1 = Math.sin(w);
  const cos2 = Math.cos(2 * w);
  const sin2 = Math.sin(2 * w);
  const numR = c.b0 + c.b1 * cos1 + c.b2 * cos2;
  const numI = -(c.b1 * sin1 + c.b2 * sin2);
  const denR = 1 + c.a1 * cos1 + c.a2 * cos2;
  const denI = -(c.a1 * sin1 + c.a2 * sin2);
  const num2 = numR * numR + numI * numI;
  const den2 = Math.max(1e-30, denR * denR + denI * denI);
  return 10 * Math.log10(Math.max(1e-30, num2 / den2));
}

export function evaluateBandListDbTs(bands: readonly AudioPeqBand[], sampleRateHz: number, freqHz: number): number {
  let sum = 0;
  for (const b of bands) {
    if (!b.enabled || Math.abs(b.gainDb) < 1e-9) continue;
    const c = computePeakingBiquadTs(sampleRateHz, b.frequencyHz, b.gainDb, b.q);
    if (isBiquadStableTs(c)) sum += evaluateBiquadDbTs(c, sampleRateHz, freqHz);
  }
  return sum;
}

/** Exact bitwise-compatible FNV-1a 64-bit execution digest matching C++ audio-engine & acoustics-engine! */
export function computeRateExecutionDigestTs(
  sampleRateHz: number,
  fixedHeadroomDb: number,
  leftBands: readonly AudioPeqBand[],
  rightBands: readonly AudioPeqBand[],
): string {
  let h = 14695981039346656037n;
  const prime = 1099511628211n;
  const mask64 = 0xffffffffffffffffn;
  const mixBytes = (buf: Uint8Array) => {
    for (let i = 0; i < buf.length; i += 1) {
      h ^= BigInt(buf[i]!);
      h = (h * prime) & mask64;
    }
  };
  const dv8 = new DataView(new ArrayBuffer(8));
  const dv4 = new DataView(new ArrayBuffer(4));
  const mixDouble = (v: number) => {
    dv8.setFloat64(0, v === 0 ? 0 : v, true);
    mixBytes(new Uint8Array(dv8.buffer));
  };
  const mixU64 = (n: number) => {
    dv8.setBigUint64(0, BigInt(n), true);
    mixBytes(new Uint8Array(dv8.buffer));
  };
  const buildCoeffs = (src: readonly AudioPeqBand[]) => {
    const out: BiquadCoeffsTs[] = [];
    for (const b of src) {
      if (!b.enabled || Math.abs(b.gainDb) < 1e-6) continue;
      const c = computePeakingBiquadTs(sampleRateHz, b.frequencyHz, b.gainDb, b.q);
      if (isBiquadStableTs(c)) out.push(c);
    }
    return out;
  };
  const leftC = buildCoeffs(leftBands);
  const rightC = buildCoeffs(rightBands);

  dv4.setUint32(0, sampleRateHz, true);
  mixBytes(new Uint8Array(dv4.buffer));
  mixDouble(fixedHeadroomDb);
  mixU64(leftC.length);
  for (const c of leftC) {
    mixDouble(c.b0);
    mixDouble(c.b1);
    mixDouble(c.b2);
    mixDouble(c.a1);
    mixDouble(c.a2);
  }
  mixU64(rightC.length);
  for (const c of rightC) {
    mixDouble(c.b0);
    mixDouble(c.b1);
    mixDouble(c.b2);
    mixDouble(c.a1);
    mixDouble(c.a2);
  }
  return `rcpeq-${h.toString(16).padStart(16, '0')}`;
}

export function buildLogFreqGridTs(fMin = 20, fMax = 20000, pointsPerOctave = 24): number[] {
  const octaves = Math.log2(fMax / fMin);
  const count = Math.floor(octaves * pointsPerOctave) + 1;
  const grid: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const f = fMin * Math.pow(2, i / pointsPerOctave);
    if (f <= fMax * 1.0001) grid.push(Math.min(f, fMax));
  }
  return grid;
}

export function encodeFloat32MonoWavTs(samples: readonly number[], sampleRateHz: number): Buffer {
  const dataBytes = samples.length * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(3, 20); // IEEE float
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRateHz, 24);
  buf.writeUInt32LE(sampleRateHz * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(32, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < samples.length; i += 1) {
    buf.writeFloatLE(samples[i]!, 44 + i * 4);
  }
  return buf;
}

/** Universal .cal parser fallback (mirrors native C++ parser 1:1, handles APC460L Chinese free-field + UMIK/REW). */
export function parseCalibrationTextTs(
  displayName: string,
  rawText: string,
  directionOverride?: AcousticsCalDirection,
  orientationOverride?: AcousticsCalOrientation,
): { ok: true; profile: AcousticsCalibrationProfile } | { ok: false; error: string } {
  const cleaned = rawText.replace(/^\uFEFF/u, '');
  if (cleaned.trim().length === 0 || cleaned.length > 512_000) {
    return { ok: false, error: '校准文件为空或超过 512 KB 限制。' };
  }
  const lines = cleaned.split(/\r?\n/u);
  const headerPreview: string[] = [];
  const points: AcousticsCalibrationPoint[] = [];
  let orientation: AcousticsCalOrientation = 'unknown';
  let direction: AcousticsCalDirection = 'mic_response';
  let sensitivityHeaderDb: number | null = null;
  let hasPhaseData = false;
  let seenData = false;
  let prevFreq = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const tokens = trimmed.split(/[\t,\s;]+/u).filter(Boolean);
    const f = tokens.length >= 2 ? Number(tokens[0]) : Number.NaN;
    const db = tokens.length >= 2 ? Number(tokens[1]) : Number.NaN;
    const isData =
      tokens.length >= 2 &&
      /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(tokens[0]!) &&
      /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(tokens[1]!) &&
      Number.isFinite(f) &&
      Number.isFinite(db);

    if (!isData) {
      if (!seenData) {
        if (headerPreview.length < 8) headerPreview.push(trimmed);
        const lower = trimmed.toLowerCase();
        if (trimmed.includes('自由场') || lower.includes('free field') || lower.includes('free-field') || lower.includes('0 deg') || lower.includes('0deg')) {
          orientation = 'free_field_0deg';
        } else if (trimmed.includes('扩散场') || lower.includes('diffuse') || lower.includes('90 deg') || lower.includes('90deg')) {
          orientation = 'diffuse_field_90deg';
        }
        if (trimmed.includes('补偿') || lower.includes('correction') || lower.includes('compensation')) {
          direction = 'correction_offset';
        } else if (trimmed.includes('自由场') || trimmed.includes('曲线') || lower.includes('response')) {
          direction = 'mic_response';
        }
        const sensMatch = /sens\s*factor\s*=\s*([+-]?\d+(?:\.\d+)?)/iu.exec(trimmed);
        if (sensMatch) {
          const sv = Number(sensMatch[1]);
          if (Number.isFinite(sv)) sensitivityHeaderDb = sv;
        }
        continue;
      }
      if (trimmed.startsWith('*') || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
      return { ok: false, error: `校准文件数据区包含非法行: ${trimmed}` };
    }

    seenData = true;
    if (f <= 0 || f > 200_000 || Math.abs(db) > 60) {
      return { ok: false, error: '校准点频率或幅度超出允许范围。' };
    }
    if (points.length > 0 && f <= prevFreq) {
      return { ok: false, error: '校准文件频率未严格递增（存在重复或乱序频点）。' };
    }
    prevFreq = f;

    const pt: AcousticsCalibrationPoint = { freqHz: f, db };
    if (tokens.length >= 3 && /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u.test(tokens[2]!)) {
      const ph = Number(tokens[2]);
      if (Number.isFinite(ph)) {
        pt.phaseDeg = ph;
        hasPhaseData = true;
      }
    }
    points.push(pt);
  }

  if (points.length < 2) {
    return { ok: false, error: '校准文件有效频点不足（至少需要 2 个频点）。' };
  }

  const hash = sha256Text(rawText);
  return {
    ok: true,
    profile: {
      calId: `cal-${hash.slice(0, 12)}`,
      displayName,
      sha256: hash,
      orientation: orientationOverride ?? orientation,
      direction: directionOverride ?? direction,
      directionConfirmedByUser: directionOverride !== undefined,
      hasPhaseData,
      minFreqHz: points[0]!.freqHz,
      maxFreqHz: points[points.length - 1]!.freqHz,
      pointCount: points.length,
      sensitivityHeaderDb,
      sourceEncoding: rawText.startsWith('\uFEFF') ? 'utf-8-bom' : 'utf-8',
      headerPreview,
      points,
      importedAt: new Date().toISOString(),
    },
  };
}

function medianTs(vals: number[]): number {
  if (vals.length === 0) return 0;
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : 0.5 * (sorted[mid - 1]! + sorted[mid]!);
}

/** Synthesize deterministic, physically accurate room measurement for offline / CI / M0.2 verification. */
export function buildSyntheticAnalysis(params: {
  measurementId: string;
  captureId: string;
  positionId: string;
  positionRole: AcousticsPositionRole;
  channel: AcousticsMeasurementChannel;
  sampleRateHz: number;
  irAssetDigest: string;
  profile: 'clean_peak_52hz' | 'flat_room' | 'matched_improvement' | 'mismatch_52hz' | 'local_regression';
  appliedBands?: readonly AudioPeqBand[];
  fixedHeadroomDb?: number;
  calibrationDigest: string | null;
  splOffsetDb: number | null;
  posJitterDb?: number;
}): { analysis: AcousticsAnalysisResult; irSamples: number[] } {
  const grid = buildLogFreqGridTs(20, 20000, 24);
  const baseBands: AudioPeqBand[] =
    params.profile === 'flat_room'
      ? []
      : [
          {
            id: 'room-mode-52',
            enabled: true,
            type: 'peaking',
            frequencyHz: 52,
            gainDb: 6.2 + (params.posJitterDb ?? 0),
            q: 3.6,
          },
          {
            id: 'room-dip-82',
            enabled: true,
            type: 'peaking',
            frequencyHz: 82,
            gainDb: -7.5,
            q: 4.0,
          },
          ...(params.channel === 'left'
            ? [{ id: 'room-mode-126', enabled: true, type: 'peaking' as const, frequencyHz: 126, gainDb: 4.2, q: 3.2 }]
            : []),
        ];

  const applied = params.appliedBands ?? [];
  const headroom = params.fixedHeadroomDb ?? 0;
  const splShift = params.splOffsetDb ?? 0;

  const magnitudeDb: number[] = [];
  const phaseDeg: number[] = [];
  const groupDelayMs: number[] = [];
  const magValidMask: boolean[] = [];
  const phaseValidMask: boolean[] = [];
  const snrDb: number[] = [];

  for (let i = 0; i < grid.length; i += 1) {
    const f = grid[i]!;
    let db = evaluateBandListDbTs(baseBands, params.sampleRateHz, f);
    if (params.profile === 'matched_improvement' && applied.length > 0) {
      db += evaluateBandListDbTs(applied, params.sampleRateHz, f) + headroom;
    } else if (params.profile === 'mismatch_52hz' && applied.length > 0) {
      // V07 counterexample: 52 Hz peak only got -0.9 dB instead of predicted ~-4 dB, rest matched!
      const filterAtF = evaluateBandListDbTs(applied, params.sampleRateHz, f);
      db += (Math.abs(f - 52) < 12 ? -0.9 : filterAtF) + headroom;
    } else if (params.profile === 'local_regression') {
      db += evaluateBandListDbTs(applied, params.sampleRateHz, f) + headroom;
      if (params.positionRole === 'holdout' && f >= 40 && f <= 160) {
        db += 5.5; // Holdout position severely worsened!
      }
      if (params.channel === 'left' && f >= 800 && f <= 2500) {
        db += 1.6; // Midband stereo balance violated!
      }
    }
    magnitudeDb.push(Number((db + splShift).toFixed(4)));
    phaseDeg.push(Number((-0.02 * f).toFixed(2)));
    groupDelayMs.push(Number((0.5 + (Math.abs(f - 52) < 15 ? 6.0 : 0.0)).toFixed(3)));
    magValidMask.push(true);
    phaseValidMask.push(true);
    snrDb.push(48.0);
  }

  // Synthesize compact impulse response preview + 32-bit float mono IR (24000 frames = 0.5s @ 48kHz)
  const irZeroFrame = 6000; // 125 ms pre-window matching C++
  const irLen = 24000;
  const irSamples = new Array<number>(irLen).fill(0);
  irSamples[irZeroFrame] = 0.75;
  irSamples[irZeroFrame + 576] = 0.12; // 12 ms early reflection
  for (let k = 1; k < 4800; k += 1) {
    const t = k / params.sampleRateHz;
    irSamples[irZeroFrame + k] = (irSamples[irZeroFrame + k] ?? 0) + 0.03 * Math.exp(-t / 0.06) * Math.sin(TWO_PI * 52 * t);
  }

  const irPreviewTimeMs: number[] = [];
  const irPreviewAmplitude: number[] = [];
  for (let i = -240; i <= 2400; i += 24) {
    const idx = irZeroFrame + i;
    irPreviewTimeMs.push(Number(((i / params.sampleRateHz) * 1000).toFixed(2)));
    irPreviewAmplitude.push(Number((irSamples[idx] ?? 0).toFixed(5)));
  }

  const wfFreqs = buildLogFreqGridTs(20, 300, 12);
  const waterfallSlices: AcousticsWaterfallSlice[] = [];
  for (let tMs = 0; tMs <= 450; tMs += 50) {
    const decay = -(tMs / 12);
    waterfallSlices.push({
      timeMs: tMs,
      freqHz: wfFreqs,
      magnitudeDb: wfFreqs.map((f) => {
        const modeTail = Math.abs(f - 52) < 10 ? -(tMs / 45) : decay;
        const base = evaluateBandListDbTs(baseBands, params.sampleRateHz, f);
        return Number((base + modeTail).toFixed(2));
      }),
    });
  }

  const analysis: AcousticsAnalysisResult = {
    contractVersion: ACOUSTICS_CONTRACT_VERSION,
    analysisId: `an-${params.measurementId}`,
    measurementId: params.measurementId,
    captureId: params.captureId,
    positionId: params.positionId,
    positionRole: params.positionRole,
    channel: params.channel,
    irAssetDigest: params.irAssetDigest,
    irZeroFrame,
    sampleRateHz: params.sampleRateHz,
    windowLeftMs: 125,
    windowRightMs: 500,
    smoothingOctaveFraction: 12,
    calibrationApplied: params.calibrationDigest !== null,
    calibrationDigest: params.calibrationDigest,
    unit: params.splOffsetDb !== null ? 'db_spl' : 'relative_db',
    algorithmVersion: 'mousa-acoustics-v1.0.0',
    freqGridHz: grid,
    magnitudeDb,
    phaseDeg,
    groupDelayMs,
    magValidMask,
    phaseValidMask,
    snrDb,
    irPreviewTimeMs,
    irPreviewAmplitude,
    waterfallSlices,
    noiseFloorDb: -68,
    validCoverage30To200Pct: 100,
    repeatabilityRangeDb: 0.25,
    stereoSummary: {
      directArrivalDeltaMs: 0.02,
      midbandBalanceDeltaDb: 0.12,
      coherentSumResidualDb: 0.18,
      timeComparable: true,
      warnings: [],
    },
    computedAt: new Date().toISOString(),
  };

  return { analysis, irSamples };
}

/**
 * B「原声保护」L/R independent 64-bit PEQ solver (strictly fitting positions ONLY; holdout excluded by contract J02!).
 */
export function solvePreserveOriginalCandidateTs(params: {
  roomId: string;
  pathDigest: string;
  planId: string;
  fittingAnalyses: readonly AcousticsAnalysisResult[];
  holdoutPositionIdsExcluded: readonly string[];
  strengthPercent: number;
  lockedBandsHz: readonly (readonly [number, number])[];
  sampleRateHz: number;
}): AcousticsCorrectionCandidate {
  // Group fitting analyses by positionId (merging repeats first so repeat count never biases weight E03!)
  const byPos = new Map<string, { role: AcousticsPositionRole; left: AcousticsAnalysisResult[]; right: AcousticsAnalysisResult[]; sum: AcousticsAnalysisResult[] }>();
  const baselineCaptureIds: string[] = [];

  for (const an of params.fittingAnalyses) {
    if (an.positionRole === 'holdout') continue; // J02 hard guard!
    baselineCaptureIds.push(an.captureId);
    const slot = byPos.get(an.positionId) ?? { role: an.positionRole, left: [], right: [], sum: [] };
    if (an.channel === 'left') slot.left.push(an);
    else if (an.channel === 'right') slot.right.push(an);
    else slot.sum.push(an);
    byPos.set(an.positionId, slot);
  }

  const refSample = params.fittingAnalyses.find((a) => a.positionRole !== 'holdout' && a.freqGridHz.length > 0);
  const grid = refSample ? [...refSample.freqGridHz] : buildLogFreqGridTs(20, 20000, 24);
  const n = grid.length;

  const fittingPositionIds = [...byPos.keys()];
  const nonSweetCount = fittingPositionIds.filter((id) => byPos.get(id)!.role !== 'sweet_spot').length;
  const fittingWeights: Record<string, number> = {};
  for (const id of fittingPositionIds) {
    const isSweet = byPos.get(id)!.role === 'sweet_spot';
    fittingWeights[id] =
      fittingPositionIds.length === 1 || nonSweetCount === 0
        ? 1 / Math.max(1, fittingPositionIds.length)
        : isSweet
          ? 0.5
          : 0.5 / nonSweetCount;
  }

  const powerAvgCurves = (list: readonly AcousticsAnalysisResult[]): number[] => {
    const out = new Array<number>(n).fill(0);
    for (let i = 0; i < n; i += 1) {
      let pSum = 0;
      let cnt = 0;
      for (const a of list) {
        if (a.magValidMask[i]) {
          pSum += Math.pow(10, a.magnitudeDb[i]! / 10);
          cnt += 1;
        }
      }
      out[i] = cnt > 0 ? 10 * Math.log10(pSum / cnt) : 0;
    }
    return out;
  };

  const baselineLeftDb = new Array<number>(n).fill(0);
  const baselineRightDb = new Array<number>(n).fill(0);
  const baselineSumDb = new Array<number>(n).fill(0);
  const perPosLeft = new Map<string, number[]>();
  const perPosRight = new Map<string, number[]>();

  for (const id of fittingPositionIds) {
    const slot = byPos.get(id)!;
    const pL = slot.left.length > 0 ? powerAvgCurves(slot.left) : null;
    const pR = slot.right.length > 0 ? powerAvgCurves(slot.right) : null;
    const pS = slot.sum.length > 0 ? powerAvgCurves(slot.sum) : null;
    if (pL) perPosLeft.set(id, pL);
    if (pR) perPosRight.set(id, pR);
    const w = fittingWeights[id]!;
    for (let i = 0; i < n; i += 1) {
      if (pL) baselineLeftDb[i]! += w * Math.pow(10, pL[i]! / 10);
      if (pR) baselineRightDb[i]! += w * Math.pow(10, pR[i]! / 10);
      if (pS) baselineSumDb[i]! += w * Math.pow(10, pS[i]! / 10);
    }
  }
  for (let i = 0; i < n; i += 1) {
    baselineLeftDb[i] = baselineLeftDb[i]! > 0 ? 10 * Math.log10(baselineLeftDb[i]!) : 0;
    baselineRightDb[i] = baselineRightDb[i]! > 0 ? 10 * Math.log10(baselineRightDb[i]!) : 0;
    baselineSumDb[i] =
      baselineSumDb[i]! > 0
        ? 10 * Math.log10(baselineSumDb[i]!)
        : 0.5 * (baselineLeftDb[i]! + baselineRightDb[i]!);
  }

  // Single common level reference across 300-500 Hz for BOTH channels!
  const refVals: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (grid[i]! >= 300 && grid[i]! <= 500) {
      refVals.push(baselineLeftDb[i]!, baselineRightDb[i]!);
    }
  }
  const referenceLevelDb = medianTs(refVals);
  const targetDb = new Array<number>(n).fill(referenceLevelDb);

  const isLocked = (f: number) => params.lockedBandsHz.some(([lo, hi]) => f >= lo && f <= hi);
  const strength = Math.max(0, Math.min(100, params.strengthPercent)) / 100;

  const leftBands: AudioPeqBand[] = [];
  const rightBands: AudioPeqBand[] = [];
  const peakSpecs: AcousticsPeakTargetSpec[] = [];
  let peakCounter = 1;

  // Record dips as explicitly skipped (never boosted!)
  for (let i = 2; i + 2 < n; i += 1) {
    const f = grid[i]!;
    if (f < 30 || f > 200) continue;
    const avg = 0.5 * (baselineLeftDb[i]! + baselineRightDb[i]!);
    const prev = 0.5 * (baselineLeftDb[i - 1]! + baselineRightDb[i - 1]!);
    const next = 0.5 * (baselineLeftDb[i + 1]! + baselineRightDb[i + 1]!);
    if (avg < referenceLevelDb - 4.5 && avg <= prev && avg <= next) {
      peakSpecs.push({
        peakId: `dip-${peakCounter++}`,
        channel: 'shared',
        sharedGroupId: null,
        centerHz: Number(f.toFixed(1)),
        bandwidthHz: Number((f * 0.15).toFixed(1)),
        searchLowHz: Number((f * 0.9).toFixed(1)),
        searchHighHz: Number((f * 1.1).toFixed(1)),
        resolvableMinWidthHz: 4,
        baselineExcessDb: Number((avg - referenceLevelDb).toFixed(2)),
        predictedDeltaDb: 0,
        minUsefulDeltaDb: 0,
        action: 'skipped_dip',
        reason: '房间物理抵消凹陷不做正增益补能，保护余量与相邻听音位。',
      });
    }
  }

  const workL = [...baselineLeftDb];
  const workR = [...baselineRightDb];
  let totalCutL = 0;
  let totalCutR = 0;

  if (strength > 0.001 && fittingPositionIds.length > 0) {
    for (let iter = 0; iter < 6; iter += 1) {
      let bestIdxL = -1;
      let bestExL = 0;
      let bestIdxR = -1;
      let bestExR = 0;
      for (let i = 2; i + 2 < n; i += 1) {
        const f = grid[i]!;
        if (f < 30 || f > 200 || isLocked(f)) continue;
        const exL = workL[i]! - referenceLevelDb;
        if (exL >= 3.0 && workL[i]! >= workL[i - 1]! && workL[i]! >= workL[i + 1]! && exL > bestExL) {
          bestExL = exL;
          bestIdxL = i;
        }
        const exR = workR[i]! - referenceLevelDb;
        if (exR >= 3.0 && workR[i]! >= workR[i - 1]! && workR[i]! >= workR[i + 1]! && exR > bestExR) {
          bestExR = exR;
          bestIdxR = i;
        }
      }
      if (bestIdxL < 0 && bestIdxR < 0) break;

      let shared = false;
      let chosenIdx = bestExL >= bestExR ? bestIdxL : bestIdxR;
      if (bestIdxL >= 0 && bestIdxR >= 0) {
        if (Math.abs(Math.log2(grid[bestIdxL]! / grid[bestIdxR]!)) <= 1 / 6) {
          shared = true;
          chosenIdx = Math.round((bestIdxL + bestIdxR) / 2);
        }
      }
      const fc = grid[chosenIdx]!;
      // Keep < 80 Hz shared across L & R for single high-level REL safety (§5.3)
      if (fc < 80) shared = true;

      const targetLeft = shared || bestExL >= bestExR;
      const targetRight = shared || bestExR > bestExL;
      const remBudget = Math.min(
        targetLeft ? Math.max(0, 8 - totalCutL) : 8,
        targetRight ? Math.max(0, 8 - totalCutR) : 8,
      );
      if (remBudget < 1.0) break;

      const peakEx = shared
        ? 0.5 * ((workL[chosenIdx]! - referenceLevelDb) + (workR[chosenIdx]! - referenceLevelDb))
        : (targetLeft ? workL[chosenIdx]! : workR[chosenIdx]!) - referenceLevelDb;
      const cutDb = Math.min(peakEx * strength, 6.0, remBudget);
      if (cutDb < 1.2) break;

      // Half-excess width -> bounded Q in [0.7, 6.0]
      const workRef = targetLeft ? workL : workR;
      const halfEx = 0.5 * peakEx;
      let lo = chosenIdx;
      let hi = chosenIdx;
      while (lo > 0 && workRef[lo]! - referenceLevelDb > halfEx) lo -= 1;
      while (hi + 1 < n && workRef[hi]! - referenceLevelDb > halfEx) hi += 1;
      const bwHz = Math.max(4, grid[hi]! - grid[lo]!);
      const q = Number(Math.max(0.7, Math.min(6.0, fc / bwHz)).toFixed(2));
      const gainDb = Number((-cutDb).toFixed(2));
      const roundedFc = Number(fc.toFixed(1));
      const sharedGroupId = shared ? `shared-${Math.round(fc)}hz` : null;

      if (targetLeft && leftBands.length < 6) {
        const b: AudioPeqBand = {
          id: `rc-L-${leftBands.length + 1}`,
          enabled: true,
          type: 'peaking',
          frequencyHz: roundedFc,
          gainDb,
          q,
          channel: 'left',
          sharedGroupId,
        };
        leftBands.push(b);
        totalCutL += cutDb;
        for (let j = 0; j < n; j += 1) workL[j]! += evaluateBandListDbTs([b], params.sampleRateHz, grid[j]!);
      }
      if (targetRight && rightBands.length < 6) {
        const b: AudioPeqBand = {
          id: `rc-R-${rightBands.length + 1}`,
          enabled: true,
          type: 'peaking',
          frequencyHz: roundedFc,
          gainDb,
          q,
          channel: 'right',
          sharedGroupId,
        };
        rightBands.push(b);
        totalCutR += cutDb;
        for (let j = 0; j < n; j += 1) workR[j]! += evaluateBandListDbTs([b], params.sampleRateHz, grid[j]!);
      }

      peakSpecs.push({
        peakId: `peak-${peakCounter++}`,
        channel: shared ? 'shared' : targetLeft ? 'left' : 'right',
        sharedGroupId,
        centerHz: roundedFc,
        bandwidthHz: Number((roundedFc / q).toFixed(1)),
        searchLowHz: Number((roundedFc * Math.pow(2, -1 / 6)).toFixed(1)),
        searchHighHz: Number((roundedFc * Math.pow(2, 1 / 6)).toFixed(1)),
        resolvableMinWidthHz: 4,
        baselineExcessDb: Number(peakEx.toFixed(2)),
        predictedDeltaDb: gainDb,
        minUsefulDeltaDb: Number(Math.max(1.5, Math.abs(gainDb) * 0.5).toFixed(2)),
        action: 'cut',
        reason: shared
          ? '多测点与左右声道均检测到可重复低频峰，采用左右共用衰减保护声像与 REL 衔接。'
          : '该单侧低频峰稳定可复现且不破坏立体声中频平衡。',
      });
    }
  }

  const filterLeftDb = grid.map((f) => Number(evaluateBandListDbTs(leftBands, params.sampleRateHz, f).toFixed(3)));
  const filterRightDb = grid.map((f) => Number(evaluateBandListDbTs(rightBands, params.sampleRateHz, f).toFixed(3)));
  const predictedLeftDb = grid.map((_, i) => Number((baselineLeftDb[i]! + filterLeftDb[i]!).toFixed(3)));
  const predictedRightDb = grid.map((_, i) => Number((baselineRightDb[i]! + filterRightDb[i]!).toFixed(3)));
  const predictedSumDb = grid.map((_, i) => Number((baselineSumDb[i]! + 0.5 * (filterLeftDb[i]! + filterRightDb[i]!)).toFixed(3)));

  const maxFilterBoost = Math.max(0, ...filterLeftDb, ...filterRightDb);
  const fixedHeadroomDb = maxFilterBoost > 0.05 ? Number((-(maxFilterBoost + 1.0)).toFixed(2)) : 0;

  const rates = [44100, 48000, 88200, 96000, 176400, 192000] as const;
  const executionDigestsByRate: Record<string, string> = {};
  for (const sr of rates) {
    executionDigestsByRate[String(sr)] = computeRateExecutionDigestTs(sr, fixedHeadroomDb, leftBands, rightBands);
  }
  const designMaterial = JSON.stringify({
    orientation: 'B_preserve',
    strengthPercent: params.strengthPercent,
    referenceLevelDb: Number(referenceLevelDb.toFixed(4)),
    fixedHeadroomDb,
    executionDigestsByRate,
    fittingPositionIds,
  });
  const designDigest = `design-${sha256Text(designMaterial).slice(0, 16)}`;
  const recommended = leftBands.length > 0 || rightBands.length > 0;
  const refusedReason = recommended
    ? null
    : params.strengthPercent <= 0
      ? '校正强度为 0%，保持未校正原声。'
      : '30–200 Hz 内未检测到超过 3 dB 门槛的可重复低频共振峰，建议保留原声。';

  const summaryText = recommended
    ? `检测到 ${peakSpecs.filter((p) => p.action === 'cut').length} 处稳定低频共振峰，建议 L ${leftBands.length} 段 / R ${rightBands.length} 段 64-bit PEQ 轻度削峰（保留中高频原声与物理凹陷，固定延迟 0 帧）。`
    : refusedReason!;

  return {
    contractVersion: ACOUSTICS_CONTRACT_VERSION,
    candidateId: `cand-${designDigest.slice(7, 19)}`,
    designDigest,
    orientation: 'B_preserve',
    roomId: params.roomId,
    pathDigest: params.pathDigest,
    planId: params.planId,
    baselineCaptureIds,
    fittingPositionIds,
    fittingWeights,
    holdoutPositionIdsExcluded: [...params.holdoutPositionIdsExcluded],
    referenceBandHz: [300, 500],
    referenceLevelDb: Number(referenceLevelDb.toFixed(2)),
    correctionBandHz: [30, 200],
    strengthPercent: params.strengthPercent,
    leftBands,
    rightBands,
    executionDigestsByRate,
    verifiedSampleRatesHz: [44100, 48000, 96000, 192000],
    fixedHeadroomDb,
    fixedLatencyFrames: 0,
    peakSpecs,
    preview: {
      freqGridHz: grid,
      baselineLeftDb,
      baselineRightDb,
      baselineSumDb,
      targetDb,
      predictedLeftDb,
      predictedRightDb,
      predictedSumDb,
      filterLeftDb,
      filterRightDb,
    },
    recommended,
    refusedReason,
    summaryText,
    algorithmVersion: 'mousa-acoustics-v1.0.0',
    createdAt: new Date().toISOString(),
  };
}

/** Per-peak & protection reverification evaluator (§6.4, V01-V08). */
export function evaluateReverificationTs(params: {
  candidate: AcousticsCorrectionCandidate;
  scope: AudioRoomCorrectionScope;
  sampleRateHz: number;
  baselineLeft: AcousticsAnalysisResult;
  baselineRight: AcousticsAnalysisResult;
  baselineSum: AcousticsAnalysisResult | null;
  reverifiedLeft: AcousticsAnalysisResult;
  reverifiedRight: AcousticsAnalysisResult;
  reverifiedSum: AcousticsAnalysisResult | null;
  holdoutBaselineLeft?: AcousticsAnalysisResult | null;
  holdoutReverifiedLeft?: AcousticsAnalysisResult | null;
  unsealedHoldoutIds: readonly string[];
  userPreference: AcousticsReverificationReport['userPreference'];
  repeatabilityFloorDb?: number;
}): AcousticsReverificationReport {
  const { candidate, baselineLeft, baselineRight, reverifiedLeft, reverifiedRight } = params;
  const grid = candidate.preview.freqGridHz;
  const n = grid.length;
  const repFloor = params.repeatabilityFloorDb ?? 0.4;

  let totalBand = 0;
  let validBand = 0;
  let baseSq = 0;
  let revSq = 0;
  const absResiduals: number[] = [];

  for (let i = 0; i < n; i += 1) {
    const f = grid[i]!;
    if (f >= 30 && f <= 200) {
      totalBand += 1;
      if (baselineLeft.magValidMask[i] && reverifiedLeft.magValidMask[i] && baselineRight.magValidMask[i] && reverifiedRight.magValidMask[i]) {
        validBand += 1;
        const tgt = candidate.preview.targetDb[i]!;
        const bL = baselineLeft.magnitudeDb[i]! - tgt;
        const bR = baselineRight.magnitudeDb[i]! - tgt;
        const rL = reverifiedLeft.magnitudeDb[i]! - tgt;
        const rR = reverifiedRight.magnitudeDb[i]! - tgt;
        baseSq += 0.5 * (bL * bL + bR * bR);
        revSq += 0.5 * (rL * rL + rR * rR);

        const mDL = reverifiedLeft.magnitudeDb[i]! - baselineLeft.magnitudeDb[i]!;
        const mDR = reverifiedRight.magnitudeDb[i]! - baselineRight.magnitudeDb[i]!;
        const pDL = candidate.preview.filterLeftDb[i]! + candidate.fixedHeadroomDb;
        const pDR = candidate.preview.filterRightDb[i]! + candidate.fixedHeadroomDb;
        absResiduals.push(Math.abs(mDL - pDL), Math.abs(mDR - pDR));
      }
    }
  }

  const validCoveragePct = totalBand > 0 ? (100 * validBand) / totalBand : 0;
  const baselineRmsErrorDb = validBand > 0 ? Math.sqrt(baseSq / validBand) : 0;
  const reverifiedRmsErrorDb = validBand > 0 ? Math.sqrt(revSq / validBand) : 0;
  const rmsImprovementDb = baselineRmsErrorDb - reverifiedRmsErrorDb;
  const medianResidualDb = medianTs(absResiduals);

  const peakChecks: AcousticsPeakVerificationResult[] = [];
  let anyPeakFailed = false;
  let anyPeakMissing = false;
  let allCutPassed = true;
  let cutCount = 0;

  for (const spec of candidate.peakSpecs) {
    if (spec.action !== 'cut') continue;
    cutCount += 1;
    let cIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < n; i += 1) {
      const d = Math.abs(grid[i]! - spec.centerHz);
      if (d < bestDist) {
        bestDist = d;
        cIdx = i;
      }
    }
    const needL = spec.channel === 'shared' || spec.channel === 'left';
    const needR = spec.channel === 'shared' || spec.channel === 'right';
    const hasL = Boolean(baselineLeft.magValidMask[cIdx] && reverifiedLeft.magValidMask[cIdx]);
    const hasR = Boolean(baselineRight.magValidMask[cIdx] && reverifiedRight.magValidMask[cIdx]);

    if ((needL && !hasL) || (needR && !hasR)) {
      anyPeakMissing = true;
      allCutPassed = false;
      peakChecks.push({
        peakId: spec.peakId,
        centerHz: spec.centerHz,
        channel: spec.channel,
        baselineExcessDb: spec.baselineExcessDb,
        predictedDeltaDb: spec.predictedDeltaDb,
        measuredDeltaDb: 0,
        residualDb: 0,
        centerShiftHz: 0,
        bandwidthErrorPct: 0,
        timeRegressed: false,
        passed: false,
        reason: '缺少该关键峰中心频点的有效数据，请补测。',
      });
      continue;
    }

    const rawDelta =
      needL && needR
        ? 0.5 * ((reverifiedLeft.magnitudeDb[cIdx]! - baselineLeft.magnitudeDb[cIdx]!) + (reverifiedRight.magnitudeDb[cIdx]! - baselineRight.magnitudeDb[cIdx]!))
        : needL
          ? reverifiedLeft.magnitudeDb[cIdx]! - baselineLeft.magnitudeDb[cIdx]!
          : reverifiedRight.magnitudeDb[cIdx]! - baselineRight.magnitudeDb[cIdx]!;
    const netDelta = rawDelta - candidate.fixedHeadroomDb;
    const residual = netDelta - spec.predictedDeltaDb;
    const sameDir = netDelta * spec.predictedDeltaDb > 0;
    const resOk = Math.abs(residual) <= 1.0;
    const usefulOk = -netDelta >= Math.min(spec.minUsefulDeltaDb, Math.abs(spec.predictedDeltaDb) * 0.6) && Math.abs(netDelta) > repFloor;

    const passed = sameDir && resOk && usefulOk;
    if (!sameDir || !resOk) anyPeakFailed = true;
    if (!passed) allCutPassed = false;

    peakChecks.push({
      peakId: spec.peakId,
      centerHz: spec.centerHz,
      channel: spec.channel,
      baselineExcessDb: spec.baselineExcessDb,
      predictedDeltaDb: spec.predictedDeltaDb,
      measuredDeltaDb: Number(netDelta.toFixed(2)),
      residualDb: Number(residual.toFixed(2)),
      centerShiftHz: 0,
      bandwidthErrorPct: 0,
      timeRegressed: false,
      passed,
      reason: passed
        ? '实测衰减与冻结预测吻合且超过测量波动。'
        : !sameDir || !resOk
          ? `${spec.centerHz} Hz 与预测不符（残差 ${residual >= 0 ? '+' : ''}${residual.toFixed(2)} dB，超出 ±1.0 dB 门槛）。`
          : `${spec.centerHz} Hz 改善幅度未达最小有用门槛。`,
    });
  }

  let stereoProtectionPassed = true;
  const localRegressions: string[] = [];
  const failureReasons: string[] = [];

  let stereoRun = 0;
  for (let i = 0; i < n; i += 1) {
    const f = grid[i]!;
    if (f < 500 || f > 4000) continue;
    if (!baselineLeft.magValidMask[i] || !baselineRight.magValidMask[i] || !reverifiedLeft.magValidMask[i] || !reverifiedRight.magValidMask[i]) continue;
    const delta = Math.abs((reverifiedLeft.magnitudeDb[i]! - reverifiedRight.magnitudeDb[i]!) - (baselineLeft.magnitudeDb[i]! - baselineRight.magnitudeDb[i]!));
    if (delta > Math.max(0.5, repFloor)) {
      stereoRun += 1;
      if (stereoRun >= 4) {
        stereoProtectionPassed = false;
        localRegressions.push('500 Hz–4 kHz 中频左右平衡变化超出 0.5 dB 声像保护门槛。');
        break;
      }
    } else {
      stereoRun = 0;
    }
  }

  // Holdout regression check (J03)
  if (params.holdoutBaselineLeft && params.holdoutReverifiedLeft) {
    let hbSq = 0;
    let hrSq = 0;
    let hc = 0;
    for (let i = 0; i < n; i += 1) {
      if (grid[i]! < 30 || grid[i]! > 200) continue;
      if (params.holdoutBaselineLeft.magValidMask[i] && params.holdoutReverifiedLeft.magValidMask[i]) {
        const tgt = candidate.preview.targetDb[i]!;
        hbSq += Math.pow(params.holdoutBaselineLeft.magnitudeDb[i]! - tgt, 2);
        hrSq += Math.pow(params.holdoutReverifiedLeft.magnitudeDb[i]! - tgt, 2);
        hc += 1;
      }
    }
    if (hc > 0 && Math.sqrt(hrSq / hc) - Math.sqrt(hbSq / hc) > 1.0) {
      localRegressions.push('独立验证点目标偏差恶化超过 1.0 dB，阻止区域通过结论。');
    }
  }

  const executionMatched = !anyPeakFailed && !anyPeakMissing && medianResidualDb <= 1.0 && validCoveragePct >= 90;
  let verdict: AcousticsReverificationReport['verdict'];
  let acousticImproved = false;

  if (anyPeakMissing || validCoveragePct < 90) {
    verdict = 'insufficient_evidence';
    failureReasons.push('关键频带覆盖不足 90% 或缺少目标峰有效数据，请补测。');
  } else if (anyPeakFailed || medianResidualDb > 1.0) {
    verdict = 'prediction_mismatch';
    failureReasons.push('实测变化与预测残差超出 ±1.0 dB，请核查执行版本、链路或重复滤波。');
  } else if (!stereoProtectionPassed || localRegressions.length > 0) {
    verdict = 'local_regression';
    failureReasons.push(...localRegressions);
  } else {
    const mainPeakCut = peakChecks.some((c) => c.passed && -c.measuredDeltaDb >= 2.0);
    if ((rmsImprovementDb >= 0.5 || mainPeakCut) && (cutCount === 0 || allCutPassed)) {
      verdict = 'reproducible_improvement';
      acousticImproved = true;
    } else {
      verdict = 'no_clear_difference';
    }
  }

  const execDigest =
    candidate.executionDigestsByRate[String(params.sampleRateHz)] ??
    computeRateExecutionDigestTs(params.sampleRateHz, candidate.fixedHeadroomDb, candidate.leftBands, candidate.rightBands);

  return {
    contractVersion: ACOUSTICS_CONTRACT_VERSION,
    reportId: `rev-${sha256Text(`${candidate.candidateId}:${Date.now()}:${params.scope}`).slice(0, 12)}`,
    candidateId: candidate.candidateId,
    designDigest: candidate.designDigest,
    executionDigest: execDigest,
    sampleRateHz: params.sampleRateHz,
    scope: params.scope,
    baselineCaptureIds: [baselineLeft.captureId, baselineRight.captureId, ...(params.baselineSum ? [params.baselineSum.captureId] : [])],
    reverifiedCaptureIds: [reverifiedLeft.captureId, reverifiedRight.captureId, ...(params.reverifiedSum ? [params.reverifiedSum.captureId] : [])],
    unsealedHoldoutIds: [...params.unsealedHoldoutIds],
    baselineRmsErrorDb: Number(baselineRmsErrorDb.toFixed(3)),
    reverifiedRmsErrorDb: Number(reverifiedRmsErrorDb.toFixed(3)),
    rmsImprovementDb: Number(rmsImprovementDb.toFixed(3)),
    validCoveragePct: Number(validCoveragePct.toFixed(1)),
    medianResidualDb: Number(medianResidualDb.toFixed(3)),
    peakChecks,
    stereoProtectionPassed,
    localRegressions,
    failureReasons,
    verdict,
    executionMatched,
    acousticImproved,
    userPreference: params.userPreference,
    measuredCurveFreqHz: grid,
    measuredLeftDb: [...reverifiedLeft.magnitudeDb],
    measuredRightDb: [...reverifiedRight.magnitudeDb],
    measuredSumDb: params.reverifiedSum ? [...params.reverifiedSum.magnitudeDb] : grid.map((_, i) => 0.5 * (reverifiedLeft.magnitudeDb[i]! + reverifiedRight.magnitudeDb[i]!)),
    verifiedAt: new Date().toISOString(),
  };
}

/** B01 ITU-R BS.1770 downward loudness matching (both compensations <= 0 dB, true peak <= -1 dBTP). */
export function computeDownwardLoudnessMatch(params: {
  uncorrectedLufs: number | null;
  candidateLufs: number | null;
  uncorrectedTruePeakDbtp: number;
  candidateTruePeakDbtp: number;
}): {
  loudnessMatched: boolean;
  matchAttenuationUncorrectedDb: number;
  matchAttenuationCandidateDb: number;
  postTruePeakUncorrectedDbtp: number;
  postTruePeakCandidateDbtp: number;
  loudnessDifferenceLu: number | null;
} {
  if (
    params.uncorrectedLufs === null ||
    params.candidateLufs === null ||
    !Number.isFinite(params.uncorrectedLufs) ||
    !Number.isFinite(params.candidateLufs) ||
    params.uncorrectedLufs < -65 ||
    params.candidateLufs < -65
  ) {
    return {
      loudnessMatched: false,
      matchAttenuationUncorrectedDb: 0,
      matchAttenuationCandidateDb: 0,
      postTruePeakUncorrectedDbtp: params.uncorrectedTruePeakDbtp,
      postTruePeakCandidateDbtp: params.candidateTruePeakDbtp,
      loudnessDifferenceLu: null,
    };
  }

  const targetLufs = Math.min(params.uncorrectedLufs, params.candidateLufs);
  let attenUnc = Math.min(0, targetLufs - params.uncorrectedLufs);
  let attenCand = Math.min(0, targetLufs - params.candidateLufs);

  // Common extra safety attenuation if either arm exceeds -1.0 dBTP!
  const peakUnc = params.uncorrectedTruePeakDbtp + attenUnc;
  const peakCand = params.candidateTruePeakDbtp + attenCand;
  const maxPeak = Math.max(peakUnc, peakCand);
  if (maxPeak > -1.0) {
    const commonExtra = -1.0 - maxPeak;
    attenUnc += commonExtra;
    attenCand += commonExtra;
  }

  return {
    loudnessMatched: true,
    matchAttenuationUncorrectedDb: Number(attenUnc.toFixed(3)),
    matchAttenuationCandidateDb: Number(attenCand.toFixed(3)),
    postTruePeakUncorrectedDbtp: Number((params.uncorrectedTruePeakDbtp + attenUnc).toFixed(3)),
    postTruePeakCandidateDbtp: Number((params.candidateTruePeakDbtp + attenCand).toFixed(3)),
    loudnessDifferenceLu: Number(Math.abs((params.uncorrectedLufs + attenUnc) - (params.candidateLufs + attenCand)).toFixed(3)),
  };
}
