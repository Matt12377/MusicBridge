import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  LibraryGovernanceFolderTrackMatch,
  LibraryGovernanceOnlineAlbumCandidate,
  LibraryGovernanceVirtualCueTrackPlan,
} from '@music-bridge/contracts';
import { resolveCueSplitOutputSpec, sanitizeTrackFileName } from './cue-splitter.js';

export interface SilenceValley {
  startMs: number;
  endMs: number;
  centerMs: number;
  durationMs: number;
  minRms: number;
}

export interface SilenceScanResult {
  totalDurationMs: number;
  valleys: readonly SilenceValley[];
}

const PCM_SUBFORMAT_GUID = Buffer.from([
  0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00,
  0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]);

function locateBundledCueFfmpeg(): string | null {
  const candidates: string[] = [];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'cue-ffmpeg', 'darwin-arm64', 'bin', 'ffmpeg'));
  }
  candidates.push(
    '/Applications/Mousa.app/Contents/Resources/cue-ffmpeg/darwin-arm64/bin/ffmpeg',
    path.resolve(process.cwd(), 'native', 'cue-ffmpeg', 'darwin-arm64', 'bin', 'ffmpeg'),
  );
  for (const bin of candidates) {
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

function finalizeValleys(
  windowRms: readonly number[],
  windowMs: number,
  thresholdRms = 0.0085, // ≈ -41.4 dBFS
  minValleyMs = 400,
): SilenceValley[] {
  const valleys: SilenceValley[] = [];
  let inSilence = false;
  let startIdx = 0;
  let minRms = 1;

  for (let i = 0; i < windowRms.length; i += 1) {
    const r = windowRms[i]!;
    if (r <= thresholdRms) {
      if (!inSilence) {
        inSilence = true;
        startIdx = i;
        minRms = r;
      } else if (r < minRms) {
        minRms = r;
      }
    } else if (inSilence) {
      const startMs = startIdx * windowMs;
      const endMs = i * windowMs;
      const durationMs = endMs - startMs;
      if (durationMs >= minValleyMs && startMs > 2000) {
        valleys.push({
          startMs,
          endMs,
          centerMs: Math.round((startMs + endMs) / 2),
          durationMs,
          minRms,
        });
      }
      inSilence = false;
    }
  }
  return valleys;
}

/**
 * 纯 Node 只读扫描 PCM WAV 静音谷底（2MB 顺序缓冲，SMB 上约 2–4 秒扫完一张 600MB 整轨）。
 */
async function scanPcmWavSilenceValleys(filePath: string): Promise<SilenceScanResult | null> {
  const handle = await fsp.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 44) return null;
    const headLen = Math.min(stat.size, 131_072);
    const head = Buffer.allocUnsafe(headLen);
    const { bytesRead } = await handle.read(head, 0, headLen, 0);
    const view = head.subarray(0, bytesRead);
    const riff = view.subarray(0, 4).toString('ascii');
    if ((riff !== 'RIFF' && riff !== 'RF64') || view.subarray(8, 12).toString('ascii') !== 'WAVE') return null;

    let offset = 12;
    let isPcm = false;
    let channels = 0;
    let sampleRate = 0;
    let blockAlign = 0;
    let bitsPerSample = 0;
    let rf64DataSize = 0;
    let dataOffset = -1;
    let dataSize = 0;

    while (offset + 8 <= view.length) {
      const id = view.subarray(offset, offset + 4).toString('ascii');
      const size = view.readUInt32LE(offset + 4);
      const body = offset + 8;
      if (id === 'ds64' && body + 16 <= view.length) {
        rf64DataSize = Number(view.readBigUInt64LE(body + 8));
      } else if (id === 'fmt ' && body + 16 <= view.length) {
        const audioFormat = view.readUInt16LE(body);
        channels = view.readUInt16LE(body + 2);
        sampleRate = view.readUInt32LE(body + 4);
        blockAlign = view.readUInt16LE(body + 12);
        bitsPerSample = view.readUInt16LE(body + 14);
        if (audioFormat === 1) isPcm = true;
        else if (audioFormat === 0xfffe && body + 40 <= view.length) {
          isPcm = view.subarray(body + 24, body + 40).equals(PCM_SUBFORMAT_GUID);
        }
      } else if (id === 'data') {
        dataOffset = body;
        const declared = size === 0xffffffff && rf64DataSize > 0 ? rf64DataSize : size;
        const remaining = Math.max(0, stat.size - body);
        dataSize = declared > 0 && declared <= remaining ? declared : remaining;
        break;
      }
      const advance = size + (size & 1);
      if (advance <= 0 || body + advance > view.length) break;
      offset = body + advance;
    }

    if (!isPcm || dataOffset < 0 || dataSize <= 0 || sampleRate <= 0 || blockAlign <= 0 || (bitsPerSample !== 16 && bitsPerSample !== 24 && bitsPerSample !== 8)) {
      return null;
    }

    const totalFrames = Math.floor(dataSize / blockAlign);
    const totalDurationMs = Math.round((totalFrames / sampleRate) * 1000);
    const windowMs = 100;
    const framesPerWindow = Math.max(1, Math.round(sampleRate * (windowMs / 1000)));
    const stepFrames = Math.max(1, Math.floor(framesPerWindow / 64)); // 每 100ms 均匀抽样 64 帧，极速且精准

    const windowRms: number[] = [];
    const chunkBytes = Math.floor((2 * 1024 * 1024) / blockAlign) * blockAlign;
    const buf = Buffer.allocUnsafe(chunkBytes);

    let filePos = dataOffset;
    let remaining = totalFrames * blockAlign;
    let accSq = 0;
    let accCount = 0;
    let framesInWindow = 0;
    let frameCounter = 0;

    while (remaining > 0) {
      const toRead = Math.min(chunkBytes, remaining);
      const res = await handle.read(buf, 0, toRead, filePos);
      if (res.bytesRead <= 0) break;
      const validBytes = Math.floor(res.bytesRead / blockAlign) * blockAlign;
      const framesRead = validBytes / blockAlign;

      for (let f = 0; f < framesRead; f += 1) {
        if (frameCounter % stepFrames === 0) {
          const bytePos = f * blockAlign;
          let sampleNorm = 0;
          if (bitsPerSample === 16) {
            sampleNorm = buf.readInt16LE(bytePos) / 32768;
          } else if (bitsPerSample === 24) {
            const raw24 = buf[bytePos]! | (buf[bytePos + 1]! << 8) | (buf[bytePos + 2]! << 16);
            const signed24 = raw24 >= 0x800000 ? raw24 - 0x1000000 : raw24;
            sampleNorm = signed24 / 8388608;
          } else {
            sampleNorm = (buf[bytePos]! - 128) / 128;
          }
          accSq += sampleNorm * sampleNorm;
          accCount += 1;
        }
        frameCounter += 1;
        framesInWindow += 1;
        if (framesInWindow >= framesPerWindow) {
          windowRms.push(accCount > 0 ? Math.sqrt(accSq / accCount) : 0);
          accSq = 0;
          accCount = 0;
          framesInWindow = 0;
        }
      }

      filePos += validBytes;
      remaining -= validBytes;
    }
    if (accCount > 0) {
      windowRms.push(Math.sqrt(accSq / accCount));
    }

    return {
      totalDurationMs,
      valleys: finalizeValleys(windowRms, windowMs),
    };
  } finally {
    try { await handle.close(); } catch { /* ignore */ }
  }
}

async function scanViaCueFfmpegSilenceValleys(filePath: string, sourceFormat: string): Promise<SilenceScanResult> {
  const ffmpeg = locateBundledCueFfmpeg();
  if (!ffmpeg) {
    throw new Error('未找到内置 cue-ffmpeg 引擎，无法扫描非 PCM 整轨静音谷底');
  }
  const spec = resolveCueSplitOutputSpec(sourceFormat);
  const srcHandle = await fsp.open(filePath, 'r');
  try {
    return await new Promise<SilenceScanResult>((resolve, reject) => {
      const sr = 8000;
      const windowMs = 100;
      const samplesPerWindow = Math.round(sr * (windowMs / 1000));
      const windowRms: number[] = [];
      let totalSamples = 0;
      let accSq = 0;
      let accCount = 0;
      let leftover: Buffer = Buffer.alloc(0);

      const child = spawn(
        ffmpeg,
        [
          '-hide_banner', '-nostdin', '-v', 'error',
          '-protocol_whitelist', 'fd',
          '-f', spec.demuxer, '-fd', '3', '-i', 'fd:',
          '-map', '0:a:0', '-ac', '1', '-ar', String(sr),
          '-c:a', 'pcm_s16le', '-f', 's16le', '-fd', '1', 'fd:',
        ],
        { stdio: ['ignore', 'pipe', 'pipe', srcHandle.fd] },
      );

      const errChunks: Buffer[] = [];
      child.stderr?.on('data', (c: Buffer) => errChunks.push(c));
      child.stdout?.on('data', (chunk: Buffer) => {
        const merged = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;
        const evenLen = merged.length & ~1;
        leftover = merged.length > evenLen ? merged.subarray(evenLen) : Buffer.alloc(0);
        for (let i = 0; i < evenLen; i += 2) {
          const norm = merged.readInt16LE(i) / 32768;
          accSq += norm * norm;
          accCount += 1;
          totalSamples += 1;
          if (accCount >= samplesPerWindow) {
            windowRms.push(Math.sqrt(accSq / accCount));
            accSq = 0;
            accCount = 0;
          }
        }
      });
      child.on('error', reject);
      child.on('close', code => {
        if (code !== 0) {
          reject(new Error(Buffer.concat(errChunks).toString('utf8').trim() || `静音扫描失败（退出码 ${code}）`));
          return;
        }
        if (accCount > 0) windowRms.push(Math.sqrt(accSq / accCount));
        const totalDurationMs = Math.round((totalSamples / sr) * 1000);
        resolve({ totalDurationMs, valleys: finalizeValleys(windowRms, windowMs) });
      });
    });
  } finally {
    try { await srcHandle.close(); } catch { /* ignore */ }
  }
}

export async function detectAudioSilenceValleys(filePath: string, sourceFormat: string): Promise<SilenceScanResult> {
  const upper = sourceFormat.toUpperCase();
  if (upper === 'WAV' || upper === 'WAVE') {
    const direct = await scanPcmWavSilenceValleys(filePath);
    if (direct) return direct;
  }
  return scanViaCueFfmpegSilenceValleys(filePath, sourceFormat);
}

/**
 * 将在线官方专辑曲目表（含每首时长）与真实音频静音谷底对齐，生成「虚拟 CUE 分轨预览」。
 * 若某切点附近无明显静音间隙（如 Live 演唱会 / Gapless 专辑），显式标出 gapless-warning 防盲切。
 */
export function snapTracklistToSilenceValleys(input: {
  album: LibraryGovernanceOnlineAlbumCandidate;
  sourceFormat: string;
  targetDir: string;
  audioTotalDurationMs: number;
  valleys: readonly SilenceValley[];
  canonicalizeArtist: (name: string) => string;
}): {
  tracks: LibraryGovernanceVirtualCueTrackPlan[];
  gaplessWarningCount: number;
} {
  const spec = resolveCueSplitOutputSpec(input.sourceFormat);
  const discArtist = input.canonicalizeArtist(input.album.artistName) || '未知艺人';
  const officialTracks = input.album.tracks;
  const usedNames = new Set<string>();
  const startTimes: Array<{ expectedStartMs: number; startMs: number; snapStatus: 'start' | 'snapped' | 'gapless-warning'; snapOffsetMs?: number }> = [];

  // 先为缺失单曲时长的官方列表做均分兜底
  const avgFallbackMs = officialTracks.length > 0
    ? Math.round(input.audioTotalDurationMs / officialTracks.length)
    : 210_000;

  let cumulativeExpected = 0;
  let driftMs = 0;
  let gaplessWarningCount = 0;

  for (let i = 0; i < officialTracks.length; i += 1) {
    if (i === 0) {
      startTimes.push({ expectedStartMs: 0, startMs: 0, snapStatus: 'start' });
    } else {
      const prevDur = officialTracks[i - 1]!.durationMs ?? avgFallbackMs;
      cumulativeExpected += prevDur;
      const targetMs = Math.max(2000, Math.min(input.audioTotalDurationMs - 2000, cumulativeExpected + driftMs));

      // 在目标切点附近优先 ±6s 寻找最佳静音谷底（兼顾距离与静音深度），放宽至 ±12s 兜底
      const prevStart = startTimes[i - 1]!.startMs;
      const findBestValley = (maxWindowMs: number): SilenceValley | null => {
        let best: SilenceValley | null = null;
        let bestScore = Number.POSITIVE_INFINITY;
        for (const v of input.valleys) {
          if (v.centerMs <= prevStart + 2000) continue;
          const dist = Math.abs(v.centerMs - targetMs);
          if (dist > maxWindowMs) continue;
          // 优先更接近预期时间、且更深/更宽的静音谷底
          const score = dist - Math.min(1800, v.durationMs * 0.4);
          if (score < bestScore) {
            bestScore = score;
            best = v;
          }
        }
        return best;
      };

      const snapped = findBestValley(6000) ?? findBestValley(12_000);
      if (snapped) {
        const offset = snapped.centerMs - cumulativeExpected;
        driftMs = Math.max(-15_000, Math.min(15_000, offset));
        startTimes.push({
          expectedStartMs: cumulativeExpected,
          startMs: snapped.centerMs,
          snapStatus: 'snapped',
          snapOffsetMs: snapped.centerMs - targetMs,
        });
      } else {
        gaplessWarningCount += 1;
        startTimes.push({
          expectedStartMs: cumulativeExpected,
          startMs: targetMs,
          snapStatus: 'gapless-warning',
        });
      }
    }
  }

  const tracks: LibraryGovernanceVirtualCueTrackPlan[] = [];
  for (let i = 0; i < officialTracks.length; i += 1) {
    const ot = officialTracks[i]!;
    const st = startTimes[i]!;
    const nextSt = startTimes[i + 1];
    const startMs = st.startMs;
    const endMs = nextSt ? nextSt.startMs : input.audioTotalDurationMs;
    const durationMs = endMs > startMs ? endMs - startMs : undefined;

    const artist = input.canonicalizeArtist(ot.artist || '') || discArtist;
    let fileName = sanitizeTrackFileName(ot.trackNumber || i + 1, ot.title, spec.outputExtension);
    let suffix = 2;
    while (usedNames.has(fileName.toLowerCase())) {
      const ext = spec.outputExtension;
      fileName = `${fileName.slice(0, -ext.length)} (${suffix++})${ext}`;
    }
    usedNames.add(fileName.toLowerCase());
    const alreadyExists = fs.existsSync(path.join(input.targetDir, fileName));

    tracks.push({
      trackNumber: ot.trackNumber || i + 1,
      title: ot.title,
      artist,
      album: input.album.albumName,
      ...(input.album.year !== undefined ? { year: input.album.year } : {}),
      expectedStartMs: st.expectedStartMs,
      startMs,
      ...(endMs > startMs ? { endMs } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(ot.durationMs !== undefined ? { officialDurationMs: ot.durationMs } : {}),
      snapStatus: st.snapStatus,
      ...(st.snapOffsetMs !== undefined ? { snapOffsetMs: st.snapOffsetMs } : {}),
      outputFileName: fileName,
      alreadyExists,
    });
  }

  return { tracks, gaplessWarningCount };
}

function extractLeadingTrackNo(relativePath: string): number | undefined {
  const base = path.basename(relativePath, path.extname(relativePath)).trim();
  const m = /^(?:\d{1,2}-)?(\d{1,3})(?:[\s._\-]|$)/u.exec(base)
    ?? /^track[\s._\-]*(\d{1,3})$/iu.exec(base);
  if (!m) return undefined;
  const n = Number.parseInt(m[1]!, 10);
  return Number.isSafeInteger(n) && n > 0 && n <= 200 ? n : undefined;
}

/**
 * 将无 CUE 的已分轨目录（如 01.wav / 02.wav 或缺失标签单曲）按曲号 + 真实时长对齐官方专辑曲目表。
 */
export function alignFolderTracksToAlbum(input: {
  localTracks: readonly {
    trackId: string;
    relativePath: string;
    audioFormat: string;
    currentTitle?: string | undefined;
    currentArtist?: string | undefined;
    currentAlbum?: string | undefined;
    currentDurationMs?: number | undefined;
  }[];
  album: LibraryGovernanceOnlineAlbumCandidate;
  canonicalizeArtist: (name: string) => string;
}): LibraryGovernanceFolderTrackMatch[] {
  const sorted = [...input.localTracks].sort((a, b) => {
    const na = extractLeadingTrackNo(a.relativePath);
    const nb = extractLeadingTrackNo(b.relativePath);
    if (na !== undefined && nb !== undefined && na !== nb) return na - nb;
    return a.relativePath.localeCompare(b.relativePath, 'zh-Hans-CN', { numeric: true });
  });

  const officialByNum = new Map(input.album.tracks.map(t => [t.trackNumber, t]));
  const discArtist = input.canonicalizeArtist(input.album.artistName) || '未知艺人';

  return sorted.map((lt, idx) => {
    const leadingNo = extractLeadingTrackNo(lt.relativePath);
    const official = (leadingNo !== undefined ? officialByNum.get(leadingNo) : undefined)
      ?? input.album.tracks[idx];

    if (!official) {
      return {
        trackId: lt.trackId,
        relativePath: lt.relativePath,
        audioFormat: lt.audioFormat,
        ...(lt.currentTitle ? { currentTitle: lt.currentTitle } : {}),
        ...(lt.currentArtist ? { currentArtist: lt.currentArtist } : {}),
        ...(lt.currentAlbum ? { currentAlbum: lt.currentAlbum } : {}),
        ...(lt.currentDurationMs !== undefined ? { currentDurationMs: lt.currentDurationMs } : {}),
        matched: false,
      };
    }

    const durationDeltaMs = lt.currentDurationMs !== undefined && official.durationMs !== undefined
      ? Math.abs(lt.currentDurationMs - official.durationMs)
      : undefined;

    return {
      trackId: lt.trackId,
      relativePath: lt.relativePath,
      audioFormat: lt.audioFormat,
      ...(lt.currentTitle ? { currentTitle: lt.currentTitle } : {}),
      ...(lt.currentArtist ? { currentArtist: lt.currentArtist } : {}),
      ...(lt.currentAlbum ? { currentAlbum: lt.currentAlbum } : {}),
      ...(lt.currentDurationMs !== undefined ? { currentDurationMs: lt.currentDurationMs } : {}),
      matchedTrackNumber: official.trackNumber || idx + 1,
      proposedTitle: official.title,
      proposedArtist: input.canonicalizeArtist(official.artist || '') || discArtist,
      proposedAlbum: input.album.albumName,
      ...(input.album.year !== undefined ? { proposedYear: input.album.year } : {}),
      ...(official.durationMs !== undefined ? { officialDurationMs: official.durationMs } : {}),
      ...(durationDeltaMs !== undefined ? { durationDeltaMs } : {}),
      matched: true,
    };
  });
}
