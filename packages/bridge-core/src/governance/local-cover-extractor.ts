import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { LibraryGovernanceCoverCandidate } from '@music-bridge/contracts';

// 显示用副本仅写入资料库，路径按原图内容隔离，绝不在 NAS 图片旁写入缓存。
export function privatePreviewPath(database: string | null, digest: string): string | undefined {
  if (!database || !path.isAbsolute(database) || !/^[a-f0-9]{64}$/u.test(digest)) return;
  return path.join(path.dirname(database),'artwork-previews',digest+'.jpg');
}
export const previewSettings = [
  ['-s','format','jpeg','-s','formatOptions','88','-Z','1000'],
  ['-m','/System/Library/ColorSync/Profiles/sRGB Profile.icc','-s','format','jpeg','-s','formatOptions','76','-Z','800'],
];

export async function warmPrivatePreview(database:string, file:string, digest:string):Promise<void> {
  const target=privatePreviewPath(database,digest);
  if(process.platform!=='darwin' || !target) return;
  const current=await fsp.lstat(target).catch(()=>undefined);
  if(current && (!current.isFile() || current.size>0 && current.size<=1024*1024)) return;
  for(const args of previewSettings) {
    const temp=target+'.'+randomUUID()+'.jpg';
    try {
      await fsp.mkdir(path.dirname(target),{recursive:true,mode:0o700});
      await promisify(execFile)('/usr/bin/sips',[...args,file,'--out',temp],{timeout:5000});
      const data=await fsp.readFile(temp);
      const header=inspectImageHeaderBuffer(data);
      if(header?.mime==='image/jpeg' && header.width<=1200 && header.height<=1200 && data.length<=1024*1024) {
        await fsp.rename(temp,target);
        return;
      }
    } catch { /* 含大色彩配置的图可改用标准色彩空间重试。 */ }
    finally {await fsp.unlink(temp).catch(()=>undefined);}
  }
}

export interface ImageHeaderInfo {
  mime: 'image/jpeg' | 'image/png';
  ext: '.jpg' | '.png';
  width: number;
  height: number;
}

export function inspectImageHeaderBuffer(buf: Buffer): ImageHeaderInfo | null {
  if (buf.length < 24) return null;
  // PNG signature
  if (
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width > 0 && height > 0 && width <= 16_000 && height <= 16_000) {
      return { mime: 'image/png', ext: '.png', width, height };
    }
    return null;
  }
  // JPEG signature
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    for (let i = 0; i < 512 && offset + 4 < buf.length; i += 1) {
      if (buf[offset] !== 0xff) break;
      while (offset < buf.length && buf[offset] === 0xff) offset += 1;
      const marker = buf[offset++];
      if (marker === undefined || marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > buf.length) break;
      const len = buf.readUInt16BE(offset);
      if (len < 2 || offset + len > buf.length) break;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc && len >= 7) {
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        if (width > 0 && height > 0 && width <= 16_000 && height <= 16_000) {
          return { mime: 'image/jpeg', ext: '.jpg', width, height };
        }
      }
      offset += len;
    }
    return { mime: 'image/jpeg', ext: '.jpg', width: 600, height: 600 };
  }
  return null;
}

function readSynchsafe32(buf: Buffer, offset: number): number {
  return ((buf[offset]! & 0x7f) << 21)
    | ((buf[offset + 1]! & 0x7f) << 14)
    | ((buf[offset + 2]! & 0x7f) << 7)
    | (buf[offset + 3]! & 0x7f);
}

/**
 * 从 FLAC METADATA_BLOCK_PICTURE 或 ID3v2 (MP3/WAV) APIC 帧无损提取内嵌专辑封面。
 */
export async function extractEmbeddedCoverFromAudio(filePath: string): Promise<{
  buffer: Buffer;
  info: ImageHeaderInfo;
  sourceLabel: string;
} | null> {
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(filePath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 64) return null;

    // 最多读取前 4MB（覆盖绝大多数高清内嵌封面，避免读取整个大无损文件）
    const readLen = Math.min(stat.size, 4 * 1024 * 1024);
    const buf = Buffer.allocUnsafe(readLen);
    const { bytesRead } = await handle.read(buf, 0, readLen, 0);
    const view = buf.subarray(0, bytesRead);
    if (view.length < 32) return null;

    // Case 1: FLAC (fLaC) — 可能前置 ID3v2
    let offset = 0;
    if (view.subarray(0, 3).toString('ascii') === 'ID3' && view.length >= 10) {
      const id3Ver = view[3]!;
      const id3Size = readSynchsafe32(view, 6);
      const id3End = Math.min(view.length, 10 + id3Size);

      // 先尝试从 ID3v2 APIC 提取封面
      if (id3Ver === 3 || id3Ver === 4) {
        let pos = 10;
        if ((view[5]! & 0x40) !== 0 && pos + 4 <= id3End) {
          const extSize = id3Ver === 4 ? readSynchsafe32(view, pos) : view.readUInt32BE(pos);
          pos += id3Ver === 4 ? extSize : extSize + 4;
        }
        while (pos + 10 < id3End) {
          const frameId = view.subarray(pos, pos + 4).toString('ascii');
          if (!/^[A-Z0-9]{4}$/u.test(frameId)) break;
          const frameSize = id3Ver === 4 ? readSynchsafe32(view, pos + 4) : view.readUInt32BE(pos + 4);
          pos += 10;
          if (frameSize <= 0 || pos + frameSize > id3End) break;
          if (frameId === 'APIC' && frameSize > 24) {
            const frameBody = view.subarray(pos, pos + frameSize);
            const textEncoding = frameBody[0]!;
            const mimeEnd = frameBody.indexOf(0, 1);
            if (mimeEnd > 1 && mimeEnd + 2 < frameBody.length && frameBody[mimeEnd + 1] === 3) {
              // skip mime + NUL + pictureType (1 byte)
              let descPos = mimeEnd + 2;
              if (textEncoding === 1 || textEncoding === 2) {
                // UTF-16 terminated by 0x00 0x00
                while (descPos + 1 < frameBody.length && !(frameBody[descPos] === 0 && frameBody[descPos + 1] === 0)) {
                  descPos += 2;
                }
                descPos += 2;
              } else {
                const nul = frameBody.indexOf(0, descPos);
                descPos = nul >= 0 ? nul + 1 : frameBody.length;
              }
              if (descPos < frameBody.length) {
                const imgBuf = Buffer.from(frameBody.subarray(descPos));
                const info = inspectImageHeaderBuffer(imgBuf);
                if (info) {
                  return {
                    buffer: imgBuf,
                    info,
                    sourceLabel: `音轨内嵌封面 (ID3 APIC · ${path.basename(filePath)})`,
                  };
                }
              }
            }
          }
          pos += frameSize;
        }
      }

      // 若前置 ID3v2 后面紧跟 fLaC，继续向后检查 FLAC PICTURE 块
      const nextOffset = 10 + id3Size + ((view[5]! & 0x10) !== 0 ? 10 : 0);
      if (nextOffset + 4 < view.length && view.subarray(nextOffset, nextOffset + 4).toString('ascii') === 'fLaC') {
        offset = nextOffset;
      }
    }

    if (offset + 8 < view.length && view.subarray(offset, offset + 4).toString('ascii') === 'fLaC') {
      let pos = offset + 4;
      for (let i = 0; i < 64 && pos + 4 <= view.length; i += 1) {
        const headerByte = view[pos]!;
        const isLast = (headerByte & 0x80) !== 0;
        const blockType = headerByte & 0x7f;
        const blockLen = (view[pos + 1]! << 16) | (view[pos + 2]! << 8) | view[pos + 3]!;
        pos += 4;
        if (blockLen < 0 || pos + blockLen > view.length) break;
        if (blockType === 6 && blockLen > 32 && view.readUInt32BE(pos) === 3) {
          // METADATA_BLOCK_PICTURE
          let p = pos;
          const end = pos + blockLen;
          p += 4; // pictureType
          if (p + 4 <= end) {
            const mimeLen = view.readUInt32BE(p); p += 4 + mimeLen;
          }
          if (p + 4 <= end) {
            const descLen = view.readUInt32BE(p); p += 4 + descLen;
          }
          p += 16; // width, height, depth, colors
          if (p + 4 <= end) {
            const dataLen = view.readUInt32BE(p); p += 4;
            if (dataLen > 24 && p + dataLen <= end) {
              const imgBuf = Buffer.from(view.subarray(p, p + dataLen));
              const info = inspectImageHeaderBuffer(imgBuf);
              if (info) {
                return {
                  buffer: imgBuf,
                  info,
                  sourceLabel: `音轨内嵌封面 (FLAC · ${path.basename(filePath)})`,
                };
              }
            }
          }
        }
        pos += blockLen;
        if (isLast) break;
      }
    }

    return null;
  } catch {
    return null;
  } finally {
    try { await handle?.close(); } catch { /* ignore */ }
  }
}

const IMAGE_EXT_RE = /\.(?:jpe?g|png)$/iu;
const PRIORITY_SUBDIR_RE = /^(?:scans?|booklets?|covers?|artworks?|images?|pics?|photos?|\[原始文件\]|封面|图片|扫图|内页)$/iu;
const COVER_NAME_PRIORITY_RE = /(?:cover|front|folder|albumart|封面|正面)/iu;
const NON_FRONT_COVER_RE = /(?:^|[\s._\-\/])(?:back|rear|inlay|tray|obi|spine|matrix|disc\s*\d*|cd\s*\d*|cd\s*face|inside|inner|lyric|lyrics|booklet|封底|背面|盘面|碟面|光盘|内页|歌词|侧标|側標|小册子)(?:$|[\s._\-\/\d])/iu;
const BOOKLET_NON_FIRST_PAGE_RE = /(?:booklet|scans?|内页|扫图)\/.*(?:0?[2-9]|[1-9]\d)\.(?:jpe?g|png)$/iu;
const EMBED_AUDIO_EXT_RE = /\.(?:flac|mp3|wav)$/iu;

/**
 * 严格判定某张本地候选图是否允许「自动批量应用」为专辑正面封面：
 * - 允许：音轨内嵌封面，或明确命名且非封底/内页/盘面的正面封面图（cover / front / folder / 封面 / albumart）；
 * - 拒绝自动应用：back / rear / inlay / tray / disc / cd / booklet 第 2 页起 / 封底 / 盘面 / 随机无名扫图（仍保留在手动弹窗中供用户自选）。
 */
export function isSafeAutoFrontCoverCandidate(candidate: Pick<LibraryGovernanceCoverCandidate, 'source' | 'sourceLabel' | 'localFilePath'>): boolean {
  if (candidate.source === 'embedded') return true;
  const rel = candidate.sourceLabel.replace(/^本机目录图\s*·\s*/u, '').trim();
  if (!rel) return false;
  const base = path.basename(rel, path.extname(rel));
  if (NON_FRONT_COVER_RE.test(base) || NON_FRONT_COVER_RE.test(rel) || BOOKLET_NON_FIRST_PAGE_RE.test(rel)) {
    return false;
  }
  return COVER_NAME_PRIORITY_RE.test(base);
}

/**
 * 扫描专辑目录及子文件夹（如 Scans/、Booklet/、Cover/、[原始文件]/）中的本地图片，
 * 以及音频文件内嵌封面，输出可直接展示的 data: URL 候选列表。
 */
export async function scanLocalCoverCandidates(input: {
  targetDir: string;
  rootPath: string;
  albumName: string;
  artistName: string;
}): Promise<LibraryGovernanceCoverCandidate[]> {
  const candidates: LibraryGovernanceCoverCandidate[] = [];
  const normalizedRoot = path.resolve(input.rootPath);
  const resolvedTarget = path.resolve(input.targetDir);
  if (resolvedTarget !== normalizedRoot && !resolvedTarget.startsWith(`${normalizedRoot}${path.sep}`)) {
    return [];
  }
  // 禁止中间符号链接将扫描引出授权目录或引入其他发行版的图片。
  if (await fsp.realpath(resolvedTarget).catch(()=>null) !== resolvedTarget) return [];

  const foundImages: Array<{ fullPath: string; relLabel: string; priority: number }> = [];
  const audioSamplePaths: string[] = [];

  const collectDir = async (dirPath: string, depth: number, relPrefix: string) => {
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dirPath, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs: Array<{ name: string; fullPath: string; prio: boolean }> = [];
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(dirPath, ent.name);
      if (ent.isFile()) {
        if (IMAGE_EXT_RE.test(ent.name)) {
          const isBackOrInner = NON_FRONT_COVER_RE.test(ent.name) || (relPrefix ? NON_FRONT_COVER_RE.test(`${relPrefix}/${ent.name}`) : false);
          const prio = (depth === 0 ? 10 : 0) + (COVER_NAME_PRIORITY_RE.test(ent.name) && !isBackOrInner ? 8 : 0) - (isBackOrInner ? 12 : 0);
          foundImages.push({
            fullPath: full,
            relLabel: relPrefix ? `${relPrefix}/${ent.name}` : ent.name,
            priority: prio,
          });
        } else if (depth === 0 && EMBED_AUDIO_EXT_RE.test(ent.name) && audioSamplePaths.length < 3) {
          audioSamplePaths.push(full);
        }
      } else if (ent.isDirectory() && depth < 2) {
        subdirs.push({ name: ent.name, fullPath: full, prio: PRIORITY_SUBDIR_RE.test(ent.name) });
      }
    }
    subdirs.sort((a, b) => Number(b.prio) - Number(a.prio) || a.name.localeCompare(b.name));
    for (const sub of subdirs.slice(0, 6)) {
      if (foundImages.length >= 16) break;
      await collectDir(sub.fullPath, depth + 1, relPrefix ? `${relPrefix}/${sub.name}` : sub.name);
    }
  };

  await collectDir(resolvedTarget, 0, '');
  foundImages.sort((a, b) => b.priority - a.priority || a.relLabel.localeCompare(b.relLabel));

  for (const img of foundImages.slice(0, 8)) {
    try {
      const st = await fsp.stat(img.fullPath);
      if (!st.isFile() || st.size < 24 || st.size > 8 * 1024 * 1024) continue;
      const buf = await fsp.readFile(img.fullPath);
      const info = inspectImageHeaderBuffer(buf);
      if (!info) continue;
      const dataUrl = buf.byteLength <= 2 * 1024 * 1024
        ? `data:${info.mime};base64,${buf.toString('base64')}`
        : '';
      candidates.push({
        id: `local:${img.relLabel}`,
        source: 'local-folder',
        sourceLabel: `本机目录图 · ${img.relLabel}`,
        albumName: input.albumName,
        artistName: input.artistName,
        imageUrl: dataUrl || `local-file://${img.relLabel}`,
        previewUrl: dataUrl,
        localFilePath: img.fullPath,
        width: info.width,
        height: info.height,
      });
    } catch {
      // skip unreadable image
    }
  }

  // 尝试提取最多 1 张音轨内嵌封面
  for (const audioPath of audioSamplePaths) {
    const embedded = await extractEmbeddedCoverFromAudio(audioPath);
    if (embedded) {
      const dataUrl = `data:${embedded.info.mime};base64,${embedded.buffer.toString('base64')}`;
      candidates.push({
        id: `embedded:${path.basename(audioPath)}`,
        source: 'embedded',
        sourceLabel: embedded.sourceLabel,
        albumName: input.albumName,
        artistName: input.artistName,
        imageUrl: dataUrl,
        previewUrl: dataUrl,
        width: embedded.info.width,
        height: embedded.info.height,
      });
      break;
    }
  }

  return candidates;
}
