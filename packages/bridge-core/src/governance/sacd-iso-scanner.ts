/**
 * Mousa 7.1 SACD ISO Master Asset Scanner & Safe DSF Extractor.
 *
 * - Strictly READ-ONLY 8-byte Scarlet Book Master TOC probe (`SACDMTOC` at sector 510).
 * - Distinguishes genuine SACD ISO masters from ordinary data CD ISOs (e.g. CD EXTRA.iso).
 * - Links extracted sibling `.dsf`/`.dff` tracks automatically while locking `.iso` as master.
 * - Optional user-configured `sacd_extract` execution NEVER deletes `.iso` masters.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';

export interface SacdIsoProbeResult {
  isSacd: boolean;
  sectorSize: 2048 | 2064 | null;
  fileSizeBytes: number;
  tocTitle?: string;
  tocArtist?: string;
  catalogNumber?: string;
  releaseYear?: number;
  stereoTrackCount?: number;
  multichannelTrackCount?: number;
}

const SACD_MTOC_MAGIC = Buffer.from('SACDMTOC', 'ascii');
const SACD_AREA_MAGIC = Buffer.from('TWOCHTOC', 'ascii');
const SACD_MULCH_MAGIC = Buffer.from('MULCHTOC', 'ascii');
const SACD_TEXT_MAGIC = Buffer.from('SACDText', 'ascii');

function readNullTerminatedText(buf: Buffer, offset: number, maxLen: number): string | undefined {
  if (offset <= 0 || offset >= buf.length) return undefined;
  const end = Math.min(buf.length, offset + maxLen);
  let stop = offset;
  while (stop < end && buf[stop] !== 0) stop += 1;
  if (stop === offset) return undefined;
  const raw = buf.subarray(offset, stop);
  const utf8 = raw.toString('utf8').replace(/\u0000/gu, '').trim();
  if (!utf8 || utf8.includes('\uFFFD')) {
    const latin = raw.toString('latin1').replace(/\u0000/gu, '').trim();
    return latin || undefined;
  }
  return utf8;
}

function parseMasterText(sectorBuf: Buffer): { title?: string; artist?: string } {
  if (sectorBuf.length < 64 || !sectorBuf.subarray(0, 8).equals(SACD_TEXT_MAGIC)) {
    return {};
  }
  // Scarlet Book Master_Text table: big-endian 16-bit offsets starting at byte 16
  // 16: album_title_ptr, 18: album_artist_ptr, 20: album_publisher_ptr, 22: album_copyright_ptr
  // 24: disc_title_ptr, 26: disc_artist_ptr
  const albumTitlePtr = sectorBuf.readUInt16BE(16);
  const albumArtistPtr = sectorBuf.readUInt16BE(18);
  const discTitlePtr = sectorBuf.readUInt16BE(24);
  const discArtistPtr = sectorBuf.readUInt16BE(26);
  const title = readNullTerminatedText(sectorBuf, albumTitlePtr, 256)
    ?? readNullTerminatedText(sectorBuf, discTitlePtr, 256);
  const artist = readNullTerminatedText(sectorBuf, albumArtistPtr, 256)
    ?? readNullTerminatedText(sectorBuf, discArtistPtr, 256);
  return {
    ...(title ? { title } : {}),
    ...(artist ? { artist } : {}),
  };
}

async function readSector(
  handle: fs.promises.FileHandle,
  sectorIndex: number,
  sectorSize: 2048 | 2064,
): Promise<Buffer | null> {
  const payloadOffset = sectorSize === 2064 ? 12 : 0;
  const fileOffset = sectorIndex * sectorSize + payloadOffset;
  const buf = Buffer.allocUnsafe(2048);
  const { bytesRead } = await handle.read(buf, 0, 2048, fileOffset);
  if (bytesRead < 256) return null;
  return buf.subarray(0, bytesRead);
}

/**
 * Ultra-lightweight read-only Scarlet Book SACD ISO probe (reads only ~6 KB across sectors 510-511 + area TOCs).
 */
export async function probeSacdIsoFile(isoPath: string): Promise<SacdIsoProbeResult> {
  const handle = await open(isoPath, fs.constants.O_RDONLY);
  try {
    const st = await handle.stat();
    const fileSizeBytes = st.size;
    if (!st.isFile() || fileSizeBytes < 512 * 2048) {
      return { isSacd: false, sectorSize: null, fileSizeBytes };
    }

    let sectorSize: 2048 | 2064 | null = null;
    let mtoc: Buffer | null = null;

    for (const candidateSize of [2048, 2064] as const) {
      const sec = await readSector(handle, 510, candidateSize);
      if (sec && sec.subarray(0, 8).equals(SACD_MTOC_MAGIC)) {
        sectorSize = candidateSize;
        mtoc = sec;
        break;
      }
    }

    if (!sectorSize || !mtoc) {
      return { isSacd: false, sectorSize: null, fileSizeBytes };
    }

    // Master TOC fields (Scarlet Book Part 3, verified against real SACD ISO):
    // 24..39: album_catalog_number (16 ASCII bytes)
    // 64..67: area_1_toc_1_start (2ch stereo area start LSN, uint32 BE)
    // 72..75: area_2_toc_1_start (multichannel area start LSN, uint32 BE)
    // 120..121: disc_date_year (uint16 BE)
    const catalogRaw = mtoc.subarray(24, 40).toString('ascii').replace(/[\u0000-\u001f]/gu, '').trim();
    const yearRaw = mtoc.length >= 122 ? mtoc.readUInt16BE(120) : 0;
    const releaseYear = yearRaw >= 1950 && yearRaw <= 2100 ? yearRaw : undefined;

    const textSector = await readSector(handle, 511, sectorSize);
    const textInfo = textSector ? parseMasterText(textSector) : {};

    let stereoTrackCount: number | undefined;
    let multichannelTrackCount: number | undefined;

    const twoChStart = mtoc.length >= 68 ? mtoc.readUInt32BE(64) : 0;
    if (twoChStart > 510 && twoChStart * sectorSize < fileSizeBytes) {
      const area = await readSector(handle, twoChStart, sectorSize);
      if (area && area.subarray(0, 8).equals(SACD_AREA_MAGIC) && area.length >= 70) {
        const count = area.readUInt8(69);
        if (count > 0 && count <= 255) stereoTrackCount = count;
      }
    }

    const mulChStart = mtoc.length >= 76 ? mtoc.readUInt32BE(72) : 0;
    if (mulChStart > 510 && mulChStart * sectorSize < fileSizeBytes) {
      const area = await readSector(handle, mulChStart, sectorSize);
      if (area && area.subarray(0, 8).equals(SACD_MULCH_MAGIC) && area.length >= 70) {
        const count = area.readUInt8(69);
        if (count > 0 && count <= 255) multichannelTrackCount = count;
      }
    }

    return {
      isSacd: true,
      sectorSize,
      fileSizeBytes,
      ...(textInfo.title ? { tocTitle: textInfo.title } : {}),
      ...(textInfo.artist ? { tocArtist: textInfo.artist } : {}),
      ...(catalogRaw ? { catalogNumber: catalogRaw } : {}),
      ...(releaseYear ? { releaseYear } : {}),
      ...(stereoTrackCount !== undefined ? { stereoTrackCount } : {}),
      ...(multichannelTrackCount !== undefined ? { multichannelTrackCount } : {}),
    };
  } finally {
    await handle.close();
  }
}

export function computeSacdMasterAssetId(rootId: string, relativePath: string): string {
  return `sacd:${createHash('sha256').update(`${rootId}\0${relativePath.normalize('NFC')}`).digest('hex').slice(0, 24)}`;
}

/**
 * Count extracted `.dsf`/`.dff` audio tracks sitting in the same album dir (or 1-level child dir)
 * as the SACD `.iso` master.
 */
export function countSiblingDsfTracks(isoFullPath: string): number {
  const dir = path.dirname(isoFullPath);
  let count = 0;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isFile() && /\.(?:dsf|dff)$/iu.test(ent.name)) {
        count += 1;
      } else if (ent.isDirectory() && !ent.name.startsWith('.') && ent.name !== '__MACOSX') {
        try {
          const sub = fs.readdirSync(path.join(dir, ent.name), { withFileTypes: true });
          for (const s of sub) {
            if (s.isFile() && /\.(?:dsf|dff)$/iu.test(s.name)) count += 1;
          }
        } catch {
          // ignore unreadable child
        }
      }
    }
  } catch {
    return 0;
  }
  return count;
}

export function detectSacdExtractBinary(preferredPath?: string): { available: boolean; binaryPath?: string; versionText?: string } {
  const candidates = [
    preferredPath,
    '/opt/homebrew/bin/sacd_extract',
    '/usr/local/bin/sacd_extract',
    path.join(process.env.HOME ?? '', 'bin/sacd_extract'),
  ].filter((p): p is string => typeof p === 'string' && p.trim().length > 0);

  for (const cand of candidates) {
    try {
      fs.accessSync(cand, fs.constants.X_OK);
      const res = spawnSync(cand, ['-v'], { encoding: 'utf8', timeout: 4000 });
      const ver = `${res.stdout ?? ''} ${res.stderr ?? ''}`.trim().slice(0, 160);
      return { available: true, binaryPath: cand, ...(ver ? { versionText: ver } : {}) };
    } catch {
      // try next candidate
    }
  }
  return { available: false, ...(preferredPath ? { binaryPath: preferredPath } : {}) };
}

/**
 * Safely extract 2.0 Stereo DSF tracks from a SACD `.iso` using `sacd_extract` into a sibling folder,
 * while strictly NEVER modifying or deleting the original `.iso` master file.
 */
export async function extractSacdIsoToDsf(params: {
  binaryPath: string;
  isoFullPath: string;
  signal?: AbortSignal;
}): Promise<{ ok: boolean; extractedDsfCount: number; outputDir: string; error?: string }> {
  const { binaryPath, isoFullPath, signal } = params;
  const outputDir = path.dirname(isoFullPath);
  const beforeCount = countSiblingDsfTracks(isoFullPath);

  return new Promise(resolve => {
    const child = spawn(binaryPath, ['-2', '-s', '-c', '-i', isoFullPath], {
      cwd: outputDir,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', chunk => { stderr += String(chunk).slice(0, 1000); });
    const onAbort = () => { child.kill('SIGTERM'); };
    signal?.addEventListener('abort', onAbort, { once: true });

    child.on('error', err => {
      signal?.removeEventListener('abort', onAbort);
      resolve({ ok: false, extractedDsfCount: 0, outputDir, error: err.message });
    });
    child.on('close', code => {
      signal?.removeEventListener('abort', onAbort);
      const afterCount = countSiblingDsfTracks(isoFullPath);
      const created = Math.max(0, afterCount - beforeCount);
      if (code === 0 && afterCount > 0) {
        resolve({ ok: true, extractedDsfCount: created || afterCount, outputDir });
      } else {
        resolve({
          ok: false,
          extractedDsfCount: created,
          outputDir,
          error: stderr.trim() || `sacd_extract exited with code ${code}`,
        });
      }
    });
  });
}
