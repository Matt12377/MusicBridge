import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  buildReleaseHardEvidence,
  detectCrossCueSameSourceConflicts,
  recomputeCueDiscIdsWithTotalSeconds,
  type CueHardEvidence,
  type ReleaseHardEvidence,
  type RipLogHardEvidence,
} from './release-evidence.js';
import { detectClassicalProfile, detectCompilationProfile, type ClassicalProfile } from './classical-rules.js';
import { normalized, placeholder } from './recording-match.js';

/**
 * Phase 2 · 扫描期目录切分与发行单元（Release Unit）组织器
 *
 * 将目录内零散曲目切分为干净、锚定安全相对路径的发行单元：
 * - `ordinary_album`     常规单碟专辑
 * - `multi_disc_album`   严格多碟专辑（CD1/CD2 或多碟标签）
 * - `format_split`       同目录混放多格式（如 FLAC + DSD/WAV/MP3）自动拆分，避免曲数翻倍
 * - `same_dir_split`     同目录混放多张专辑（按稳定内嵌专辑标签切分）
 * - `loose_singles`      散放单曲（直走单曲声纹通道，不做伪专辑匹配）
 *
 * 整轨保护：当目录内同时存在 `whole_disc_master`（如 CDImage.wav）与分轨单曲时，
 * 仅将整轨挂在 `linkedMasterAssetIds`，绝不计入分轨曲数，保护 1:1 曲目结构核对。
 */

export type ReleaseUnitKind =
  | 'ordinary_album'
  | 'multi_disc_album'
  | 'format_split'
  | 'same_dir_split'
  | 'loose_singles';

export type ReleaseScriptProfile = 'cjk' | 'latin' | 'mixed';

export interface OrganizerTrackInput {
  readonly trackId: string;
  readonly assetId: string;
  readonly rootId: string;
  readonly relativePath: string;
  readonly audioFormat: string;
  readonly discNumber?: number | null;
  readonly trackNumber?: number | null;
  readonly durationMs?: number | null;
  readonly title: string;
  readonly artist: string;
  readonly album: string;
  readonly albumArtist?: string;
  readonly year?: number | null;
  readonly existingEditionLabel?: string | null;
  readonly isCueSegment?: boolean;
  readonly isWholeDiscMaster?: boolean;
  readonly rawFields: Readonly<Record<string, unknown>>;
}

export interface ReleaseUnitDisc {
  readonly discNumber: number;
  readonly tracks: readonly OrganizerTrackInput[];
}

export interface ReleaseUnitCandidate {
  readonly releaseUnitKey: string;
  readonly kind: ReleaseUnitKind;
  readonly rootId: string;
  readonly relativeDir: string;
  readonly partitionKey: string;
  readonly displayTitle: string;
  readonly displayArtist: string;
  readonly year?: number;
  readonly formatFamily: string;
  readonly discs: readonly ReleaseUnitDisc[];
  readonly tracks: readonly OrganizerTrackInput[];
  readonly linkedMasterAssetIds: readonly string[];
  readonly isCompilation: boolean;
  readonly classical: ClassicalProfile;
  readonly scriptProfile: ReleaseScriptProfile;
  readonly evidence: ReleaseHardEvidence;
  readonly structuralWarnings?: readonly string[];
}

const DISC_SUBDIR_RE = /^(?:cd|disc|disk|side)[\s._-]*0*(\d{1,2})$/iu;
const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const LATIN_RE = /[A-Za-z]{2,}/u;
const WHOLE_DISC_NAME_RE = /^(?:cdimage|image|disc\s*\d*|cd\s*\d*|full\s*album|整轨|整軌)$/iu;

function sha16(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
}

export function normalizeAlbumDir(relativePath: string): { albumDir: string; dirDiscNumber: number | null } {
  const norm = relativePath.replace(/\\/gu, '/');
  const slash = norm.lastIndexOf('/');
  const dir = slash >= 0 ? norm.slice(0, slash) : '';
  if (!dir) return { albumDir: '', dirDiscNumber: null };
  const parts = dir.split('/').filter(Boolean);
  const last = parts[parts.length - 1] ?? '';
  const m = DISC_SUBDIR_RE.exec(last.trim());
  if (m && parts.length >= 2) {
    return {
      albumDir: parts.slice(0, -1).join('/'),
      dirDiscNumber: Number(m[1]),
    };
  }
  return { albumDir: dir, dirDiscNumber: null };
}

export function classifyFormatFamily(audioFormat: string, relativePath: string): string {
  const ext = path.posix.extname(relativePath).replace(/^\./u, '').toUpperCase();
  const fmt = (audioFormat || ext || 'UNKNOWN').trim().toUpperCase();
  if (fmt === 'DSF' || fmt === 'DFF' || fmt === 'DSD') return 'DSD';
  if (fmt === 'WAV' || fmt === 'WAVE' || fmt === 'AIFF' || fmt === 'AIF' || fmt === 'AIFC' || fmt === 'PCM') {
    return 'PCM_UNCOMPRESSED';
  }
  if (fmt === 'FLAC' || fmt === 'ALAC' || fmt === 'APE' || fmt === 'WV' || fmt === 'WAVPACK') {
    return 'LOSSLESS_COMPRESSED';
  }
  if (fmt === 'MP3' || fmt === 'AAC' || fmt === 'M4A' || fmt === 'OGG' || fmt === 'OPUS' || fmt === 'WMA') {
    return 'LOSSY';
  }
  return fmt;
}

function normalizeAlbumPartitionKey(raw: string): string {
  return normalized(raw)
    .toLowerCase()
    .normalize('NFKC')
    .replace(/\s*(?:[\[(（【](?:cd|disc|disk)\s*\d+[\])）】]|(?:cd|disc|disk)\s*\d+)$/iu, '')
    .replace(/[\s\-_.,'·•!?:;()（）[\]【】]+/gu, '');
}

function detectScriptProfile(texts: readonly string[]): ReleaseScriptProfile {
  let hasCjk = false;
  let hasLatin = false;
  for (const t of texts) {
    if (!t) continue;
    if (CJK_RE.test(t)) hasCjk = true;
    if (LATIN_RE.test(t)) hasLatin = true;
  }
  if (hasCjk && hasLatin) return 'mixed';
  if (hasCjk) return 'cjk';
  return 'latin';
}

function pickMajorityString(values: readonly string[], fallback: string): string {
  const counts = new Map<string, { display: string; count: number }>();
  for (const raw of values) {
    const clean = normalized(raw);
    if (!clean || placeholder(clean)) continue;
    const k = clean.toLowerCase();
    const cur = counts.get(k);
    if (cur) cur.count += 1;
    else counts.set(k, { display: clean, count: 1 });
  }
  let best: { display: string; count: number } | null = null;
  for (const entry of counts.values()) {
    if (!best || entry.count > best.count || (entry.count === best.count && entry.display.length > best.display.length)) {
      best = entry;
    }
  }
  return best?.display ?? fallback;
}

function sortTracksCanonical(
  tracks: readonly OrganizerTrackInput[],
  effectiveDiscFn: (tr: OrganizerTrackInput) => number,
): OrganizerTrackInput[] {
  return [...tracks].sort((a, b) => {
    const da = effectiveDiscFn(a);
    const db = effectiveDiscFn(b);
    if (da !== db) return da - db;
    const ta = a.trackNumber ?? Number.MAX_SAFE_INTEGER;
    const tb = b.trackNumber ?? Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    return a.relativePath.localeCompare(b.relativePath, undefined, { numeric: true });
  });
}

function detectWholeDiscMastersInBucket(
  bucketTracks: readonly OrganizerTrackInput[],
  bucketCues: readonly CueHardEvidence[],
): { masters: OrganizerTrackInput[]; regular: OrganizerTrackInput[] } {
  const cueRefFiles = new Set<string>();
  const cueRefStems = new Set<string>();
  for (const cue of bucketCues) {
    if (cue.fileCount > 1 || cue.tracks.length < 2) continue;
    for (const ref of cue.referencedFiles ?? []) {
      const base = path.posix.basename(ref.replace(/\\/gu, '/')).trim().toLowerCase();
      if (!base) continue;
      cueRefFiles.add(base);
      const stem = path.posix.basename(base, path.posix.extname(base)).trim();
      if (stem) cueRefStems.add(stem);
    }
  }

  const masters: OrganizerTrackInput[] = [];
  const regular: OrganizerTrackInput[] = [];
  for (const tr of bucketTracks) {
    if (tr.isWholeDiscMaster) {
      masters.push(tr);
      continue;
    }
    if (tr.isCueSegment) {
      regular.push(tr);
      continue;
    }
    const others = bucketTracks.filter((o) => o !== tr && !o.isWholeDiscMaster && !o.isCueSegment);
    const baseName = path.posix.basename(tr.relativePath).trim().toLowerCase();
    const stem = path.posix.basename(baseName, path.posix.extname(baseName)).trim();
    const trMs = tr.durationMs ?? 0;
    const otherTotalMs = others.reduce((acc, o) => acc + Math.max(0, o.durationMs ?? 0), 0);

    // E16: 同目录 CUE 单镜像引用该整轨文件且存在 >=2 首分轨时，自动识别为整轨母带而不计入分轨曲数
    const referencedBySingleImageCue =
      others.length >= 2 &&
      (cueRefFiles.has(baseName) ||
        (cueRefStems.has(stem) && trMs >= 10 * 60 * 1000)) &&
      (otherTotalMs === 0 || trMs === 0 || trMs >= otherTotalMs * 0.75);

    const legacyWholeDisc =
      bucketTracks.length >= 3 && WHOLE_DISC_NAME_RE.test(stem) && trMs >= 20 * 60 * 1000;

    if (referencedBySingleImageCue || legacyWholeDisc) {
      masters.push(tr);
    } else {
      regular.push(tr);
    }
  }
  return { masters, regular };
}

function scoreCueForUnit(
  cue: CueHardEvidence,
  unitTracks: readonly OrganizerTrackInput[],
  unitMasterFileNames: ReadonlySet<string>,
  unitAlbumNorm: string,
): number {
  const unitFileNames = new Set(unitTracks.map((t) => path.posix.basename(t.relativePath).toLowerCase()));
  const trackCount = unitTracks.length;
  const totalSec = unitTracks.reduce((acc, t) => acc + ((t.durationMs ?? 0) > 0 ? (t.durationMs ?? 0) / 1000 : 0), 0);

  const directFileMatch = Boolean(
    cue.referencedFiles?.some((f) => {
      const b = path.posix.basename(f.replace(/\\/gu, '/')).toLowerCase();
      return unitFileNames.has(b) || unitMasterFileNames.has(b);
    }),
  );

  if (!directFileMatch && cue.tracks.length > 0 && cue.tracks.length !== trackCount) {
    return -1;
  }

  let score = 0;
  if (directFileMatch) score += 100;

  const cueAlbNorm = cue.albumTitle ? normalized(cue.albumTitle).toLowerCase() : '';
  if (cueAlbNorm && unitAlbumNorm) {
    if (cueAlbNorm === unitAlbumNorm) score += 60;
    else if (cueAlbNorm.length >= 2 && unitAlbumNorm.length >= 2 && (cueAlbNorm.includes(unitAlbumNorm) || unitAlbumNorm.includes(cueAlbNorm))) {
      score += 35;
    }
  }

  if (cue.fileName && unitAlbumNorm) {
    const fnStem = path.posix.basename(cue.fileName, path.posix.extname(cue.fileName)).toLowerCase();
    if (fnStem.includes(unitAlbumNorm)) score += 30;
  }

  // 逐轨曲名重合度（E18 等曲数双碟区分关键线索）
  if (cue.tracks.length === trackCount && trackCount > 0) {
    let comparable = 0;
    let matched = 0;
    for (let i = 0; i < trackCount; i += 1) {
      const ct = normalized(cue.tracks[i]?.title ?? '').toLowerCase();
      const lt = normalized(unitTracks[i]?.title ?? '').toLowerCase();
      if (!ct || !lt || placeholder(ct) || placeholder(lt)) continue;
      comparable += 1;
      if (ct === lt) matched += 1;
    }
    if (comparable > 0 && matched / comparable >= 0.5) {
      score += 45;
    }
  }

  if (totalSec > 0 && cue.computedDiscIds?.totalDurationSeconds) {
    const diff = Math.abs(cue.computedDiscIds.totalDurationSeconds - totalSec);
    if (diff <= 18) score += 15;
    else if (!directFileMatch && score < 60) return -1;
  } else if (cue.tracks.length === trackCount) {
    score += 5;
  }

  return score;
}

function scoreLogForUnit(
  log: RipLogHardEvidence,
  unitTracks: readonly OrganizerTrackInput[],
  unitAlbumNorm: string,
): number {
  const trackCount = unitTracks.length;
  if (log.tracks.length > 0 && log.tracks.length !== trackCount) return -1;
  const totalSec = unitTracks.reduce((acc, t) => acc + ((t.durationMs ?? 0) > 0 ? (t.durationMs ?? 0) / 1000 : 0), 0);
  let score = 0;
  if (log.tracks.length === trackCount && trackCount > 0) score += 20;
  if (totalSec > 0 && log.computedDiscIds?.totalDurationSeconds) {
    const diff = Math.abs(log.computedDiscIds.totalDurationSeconds - totalSec);
    if (diff <= 18) score += 30;
    else return -1;
  }
  const fnStem = path.posix.basename(log.fileName, path.posix.extname(log.fileName)).toLowerCase();
  if (unitAlbumNorm && fnStem.includes(unitAlbumNorm)) score += 40;
  if (unitAlbumNorm && log.albumHeader && normalized(log.albumHeader).toLowerCase().includes(unitAlbumNorm)) score += 40;
  return score;
}

function assignSplitEvidenceAcrossUnits(
  units: readonly { tracks: readonly OrganizerTrackInput[]; linkedMasters: readonly OrganizerTrackInput[] }[],
  allLogs: readonly RipLogHardEvidence[],
  allCues: readonly CueHardEvidence[],
): Array<{ logs: RipLogHardEvidence[]; cues: CueHardEvidence[] }> {
  const result = units.map(() => ({ logs: [] as RipLogHardEvidence[], cues: [] as CueHardEvidence[] }));
  const unitMeta = units.map((u) => ({
    albumNorm: pickMajorityString(u.tracks.map((t) => t.album), '').toLowerCase(),
    masterFiles: new Set(u.linkedMasters.map((m) => path.posix.basename(m.relativePath).toLowerCase())),
  }));

  // 1-to-1 唯一归属 CUE：严禁把两份同曲数 CUE 同时复制给两个单元（E18）
  for (const cue of allCues) {
    const scored = units.map((u, idx) => ({
      idx,
      score: scoreCueForUnit(cue, u.tracks, unitMeta[idx]!.masterFiles, unitMeta[idx]!.albumNorm),
    }));
    scored.sort((a, b) => b.score - a.score);
    const best = scored[0];
    const second = scored[1];
    if (!best || best.score <= 0) continue;
    // 若两个单元得分完全相同（例如同曲数且无任何 FILE/标题/时长区分），不盲目广播给两边
    if (second && best.score === second.score) continue;
    result[best.idx]!.cues.push(cue);
  }

  // 1-to-1 唯一归属抓轨日志
  for (const log of allLogs) {
    const scored = units.map((u, idx) => ({
      idx,
      score: scoreLogForUnit(log, u.tracks, unitMeta[idx]!.albumNorm),
    }));
    scored.sort((a, b) => b.score - a.score);
    const best = scored[0];
    const second = scored[1];
    if (!best || best.score <= 0) continue;
    if (second && best.score === second.score) continue;
    result[best.idx]!.logs.push(log);
  }

  return result;
}

export const STRUCTURAL_WARNING_MISMATCHED_DISC_LOG = 'mismatched_disc_log' as const;

function collectUnitDirectoryEvidence(input: {
  rootId: string;
  relativeDir: string;
  discs: readonly ReleaseUnitDisc[];
  tracks: readonly OrganizerTrackInput[];
  cueByDir?: ReadonlyMap<string, readonly CueHardEvidence[]> | undefined;
  ripLogsByDir?: ReadonlyMap<string, readonly RipLogHardEvidence[]> | undefined;
}): { logs: RipLogHardEvidence[]; cues: CueHardEvidence[]; warnings: string[] } {
  const warnings: string[] = [];
  const logs: RipLogHardEvidence[] = [];
  const cues: CueHardEvidence[] = [];
  const seenLogKey = new Set<string>();
  const seenCueKey = new Set<string>();

  const rootDirKey = `${input.rootId}\0${input.relativeDir}`;
  const addLog = (log: RipLogHardEvidence, expectedTrackCount: number | null) => {
    // E15: 若抓轨日志有明确曲数且与目标碟曲数不符，拒绝并记录告警，避免拿第 1 碟日志冒充第 2 碟
    if (expectedTrackCount !== null && log.tracks.length > 0 && log.tracks.length !== expectedTrackCount) {
      if (!warnings.includes(STRUCTURAL_WARNING_MISMATCHED_DISC_LOG)) {
        warnings.push(STRUCTURAL_WARNING_MISMATCHED_DISC_LOG);
      }
      return;
    }
    const key = `${log.fileName}:${log.computedDiscIds?.musicBrainzDiscId ?? log.tracks.length}`;
    if (seenLogKey.has(key)) return;
    seenLogKey.add(key);
    logs.push(log);
  };
  const addCue = (cue: CueHardEvidence, expectedTrackCount: number | null) => {
    if (expectedTrackCount !== null && cue.tracks.length > 0 && cue.tracks.length !== expectedTrackCount) {
      return;
    }
    const key = `${cue.fileName ?? ''}:${cue.computedDiscIds?.musicBrainzDiscId ?? ''}:${cue.barcode ?? ''}:${cue.tracks.length}`;
    if (seenCueKey.has(key)) return;
    seenCueKey.add(key);
    cues.push(cue);
  };

  const singleExpected = input.discs.length === 1 ? input.tracks.length : null;
  for (const log of input.ripLogsByDir?.get(rootDirKey) ?? []) {
    addLog(log, singleExpected);
  }
  for (const cue of input.cueByDir?.get(rootDirKey) ?? []) {
    addCue(cue, singleExpected);
  }

  // E19: 多碟子目录（如 CD1/、CD2/）按碟只读各自所在子目录的 CUE 与抓轨日志
  for (const disc of input.discs) {
    const subDirs = new Set<string>();
    for (const tr of disc.tracks) {
      const norm = tr.relativePath.replace(/\\/gu, '/');
      const slash = norm.lastIndexOf('/');
      const subDir = slash >= 0 ? norm.slice(0, slash) : '';
      if (subDir && subDir !== input.relativeDir) subDirs.add(subDir);
    }
    for (const subDir of subDirs) {
      const subKey = `${input.rootId}\0${subDir}`;
      for (const log of input.ripLogsByDir?.get(subKey) ?? []) {
        addLog(log, disc.tracks.length);
      }
      for (const cue of input.cueByDir?.get(subKey) ?? []) {
        addCue(cue, disc.tracks.length);
      }
    }
  }

  return { logs, cues, warnings };
}

function matchMastersForUnit(
  unitTracks: readonly OrganizerTrackInput[],
  masters: readonly OrganizerTrackInput[],
  allCues: readonly CueHardEvidence[] = [],
): OrganizerTrackInput[] {
  if (masters.length === 0) return [];
  const totalMs = unitTracks.reduce((acc, t) => acc + Math.max(0, t.durationMs ?? 0), 0);
  const unitDiscs = new Set(unitTracks.map((t) => t.discNumber ?? 1));
  const unitAlbumNorm = pickMajorityString(unitTracks.map((t) => t.album), '').toLowerCase();

  // 通过同标题 CUE 的 FILE 引用反查所属母带（即使母带尚未缓存时长也能精准关联：A11/A12/D01/E18）
  const cueMasterFiles = new Set<string>();
  for (const cue of allCues) {
    const cueAlb = cue.albumTitle ? normalized(cue.albumTitle).toLowerCase() : '';
    if (cueAlb && unitAlbumNorm && cueAlb === unitAlbumNorm) {
      for (const ref of cue.referencedFiles ?? []) {
        cueMasterFiles.add(path.posix.basename(ref.replace(/\\/gu, '/')).toLowerCase());
      }
    }
  }

  const unitSubDirs = new Set(
    unitTracks.map((t) => path.posix.dirname(t.relativePath.replace(/\\/gu, '/')).toLowerCase()),
  );
  const masterSubDirCounts = new Map<string, number>();
  for (const m of masters) {
    const md = path.posix.dirname(m.relativePath.replace(/\\/gu, '/')).toLowerCase();
    masterSubDirCounts.set(md, (masterSubDirCounts.get(md) ?? 0) + 1);
  }

  const matched: OrganizerTrackInput[] = [];
  for (const m of masters) {
    const mBase = path.posix.basename(m.relativePath).toLowerCase();
    const mStem = path.posix.basename(mBase, path.posix.extname(mBase)).toLowerCase();
    const mAlb = normalized(m.album).toLowerCase();
    const mSubDir = path.posix.dirname(m.relativePath.replace(/\\/gu, '/')).toLowerCase();
    const cueRefMatch = cueMasterFiles.has(mBase);
    const albumMatch = Boolean(unitAlbumNorm && mAlb && mAlb === unitAlbumNorm);
    const stemMatch = Boolean(unitAlbumNorm && unitAlbumNorm.length >= 2 && mStem.includes(unitAlbumNorm));
    const discMatch = m.discNumber !== null && m.discNumber !== undefined && unitDiscs.has(m.discNumber);
    const durMatch = totalMs > 0 && (m.durationMs ?? 0) > 0 && Math.abs((m.durationMs ?? 0) - totalMs) <= 25_000;
    // D01: 当整轨母带与本单元分轨独占同一个子目录（如 CD1/、EP/、Bonus EP/）时，无需等待母带时长缓存即可精确关联
    const sameExclusiveSubdirMatch =
      unitSubDirs.size === 1 && unitSubDirs.has(mSubDir) && (masterSubDirCounts.get(mSubDir) ?? 0) === 1;
    if (
      cueRefMatch ||
      albumMatch ||
      stemMatch ||
      durMatch ||
      sameExclusiveSubdirMatch ||
      (discMatch && masters.length <= unitDiscs.size)
    ) {
      matched.push(m);
    }
  }
  return matched;
}

function finalizeReleaseUnit(input: {
  kind: ReleaseUnitKind;
  rootId: string;
  relativeDir: string;
  partitionKey: string;
  tracks: readonly OrganizerTrackInput[];
  linkedMasterAssetIds: readonly string[];
  dirDiscMap: ReadonlyMap<string, number | null>;
  cueByDir?: ReadonlyMap<string, readonly CueHardEvidence[]> | undefined;
  ripLogsByDir?: ReadonlyMap<string, readonly RipLogHardEvidence[]> | undefined;
  assignedEvidence?: { logs: RipLogHardEvidence[]; cues: CueHardEvidence[] } | undefined;
  lightweightSkeleton?: boolean | undefined;
}): ReleaseUnitCandidate {
  const structuralWarnings: string[] = [];

  // E14: 检测目录分碟（Disc 1/Disc 2）与内嵌标签碟号（全标 1）冲突导致的曲序交错（1,1,2,2）
  const distinctDirDiscs = new Set<number>();
  for (const tr of input.tracks) {
    const dd = input.dirDiscMap.get(tr.trackId);
    if (dd !== null && dd !== undefined) distinctDirDiscs.add(dd);
  }
  let preferFolderDisc = false;
  if (distinctDirDiscs.size >= 2) {
    const tagBuckets = new Map<number, { dirDiscs: Set<number>; trackNums: number[] }>();
    for (const tr of input.tracks) {
      const dd = input.dirDiscMap.get(tr.trackId) ?? 1;
      const td = tr.discNumber ?? dd;
      const b = tagBuckets.get(td) ?? { dirDiscs: new Set<number>(), trackNums: [] };
      b.dirDiscs.add(dd);
      if (typeof tr.trackNumber === 'number') b.trackNums.push(tr.trackNumber);
      tagBuckets.set(td, b);
    }
    const tagCollapsesFolders = [...tagBuckets.values()].some(
      (b) => b.dirDiscs.size >= 2 && new Set(b.trackNums).size < b.trackNums.length,
    );
    if (tagCollapsesFolders) {
      preferFolderDisc = true;
      structuralWarnings.push('folder_tag_disc_conflict');
    }
  }

  const effectiveDiscOf = (tr: OrganizerTrackInput): number => {
    const dd = input.dirDiscMap.get(tr.trackId);
    if (preferFolderDisc && dd !== null && dd !== undefined) return dd;
    return tr.discNumber ?? dd ?? 1;
  };

  const sorted = sortTracksCanonical(input.tracks, effectiveDiscOf);
  const byDisc = new Map<number, OrganizerTrackInput[]>();
  for (const tr of sorted) {
    const dn = effectiveDiscOf(tr);
    const list = byDisc.get(dn) ?? [];
    list.push(tr);
    byDisc.set(dn, list);
  }
  const discs: ReleaseUnitDisc[] = [...byDisc.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([discNumber, dTracks]) => ({ discNumber, tracks: dTracks }));

  const effectiveKind: ReleaseUnitKind =
    input.kind === 'ordinary_album' && discs.length > 1 ? 'multi_disc_album' : input.kind;

  const dirLeaf = input.relativeDir ? path.posix.basename(input.relativeDir) : '单曲';
  const displayTitle = pickMajorityString(
    sorted.map((t) => t.album),
    dirLeaf,
  );
  const isCompilation = detectCompilationProfile({
    albumTitle: displayTitle,
    albumArtists: sorted.map((t) => t.albumArtist ?? ''),
    trackArtists: sorted.map((t) => t.artist),
    relativeDir: input.relativeDir,
  });
  const displayArtist = isCompilation
    ? 'Various Artists'
    : pickMajorityString(
        sorted.map((t) => t.albumArtist || t.artist),
        pickMajorityString(sorted.map((t) => t.artist), '未知艺人'),
      );

  const years = sorted
    .map((t) => t.year)
    .filter((y): y is number => typeof y === 'number' && Number.isSafeInteger(y) && y >= 1880 && y <= 2099);
  const year = years.length > 0 ? Math.min(...years) : undefined;

  const formatFamily = classifyFormatFamily(sorted[0]?.audioFormat ?? '', sorted[0]?.relativePath ?? '');
  const classical: ClassicalProfile = input.lightweightSkeleton
    ? { isClassical: false, workNumbers: [], confidence: 0 }
    : detectClassicalProfile({
        albumTitle: displayTitle,
        albumArtist: displayArtist,
        tracks: sorted.map((t) => ({
          title: t.title,
          artist: t.artist,
          rawFields: t.rawFields,
        })),
      });
  const scriptProfile = detectScriptProfile([
    displayTitle,
    displayArtist,
    ...sorted.slice(0, 8).map((t) => t.title),
  ]);

  let boundLogs: RipLogHardEvidence[] = [];
  let boundCues: CueHardEvidence[] = [];
  if (!input.lightweightSkeleton) {
    if (input.assignedEvidence) {
      boundLogs = input.assignedEvidence.logs;
      boundCues = input.assignedEvidence.cues;
    } else {
      const collected = collectUnitDirectoryEvidence({
        rootId: input.rootId,
        relativeDir: input.relativeDir,
        discs,
        tracks: sorted,
        cueByDir: input.cueByDir,
        ripLogsByDir: input.ripLogsByDir,
      });
      boundLogs = collected.logs;
      boundCues = collected.cues;
      structuralWarnings.push(...collected.warnings);
    }
  }

  // 5.1 + R6 #09: 单表重复同源起点 + 多份 CUE 跨表同源冲突早期预警，阻断自动定版与危险分轨
  if (!input.lightweightSkeleton) {
    if (
      boundCues.some(
        (c) =>
          c.splitSafetyStatus === 'unsafe_duplicate_source_file' ||
          (c.duplicateSourceOffsetCount ?? 0) > 0 ||
          (c.duplicateSourceFileRefs?.length ?? 0) > 0,
      ) &&
      !structuralWarnings.includes('cue_duplicate_source_offsets')
    ) {
      structuralWarnings.push('cue_duplicate_source_offsets');
    }
    const dirAllCues = input.cueByDir?.get(`${input.rootId}\0${input.relativeDir}`) ?? boundCues;
    if (
      detectCrossCueSameSourceConflicts(dirAllCues).length > 0 &&
      !structuralWarnings.includes('cue_cross_sheet_same_source_conflict')
    ) {
      structuralWarnings.push('cue_cross_sheet_same_source_conflict');
    }
  }

  // 5.1: 对于缺母带时长、且无抓轨日志兜底的已归属 CUE，严格仅按「本碟自身分轨总长（含首轨前导间隙）」补算盘号；
  // 绝不混入同目录另一张碟的时长；若分轨时长亦不完整或无法唯一对应到某一碟，则暂缓生成盘号并记录 missing_master_duration 提示。
  if (!input.lightweightSkeleton && boundLogs.length === 0 && boundCues.some((c) => !c.computedDiscIds && c.tracks.length > 0)) {
    const unitAlbumNorm = displayTitle.toLowerCase();
    boundCues = boundCues.map((cue) => {
      if (
        cue.computedDiscIds ||
        cue.splitSafetyStatus === 'unsafe_duplicate_source_file' ||
        (cue.duplicateSourceOffsetCount ?? 0) > 0 ||
        (cue.duplicateSourceFileRefs?.length ?? 0) > 0 ||
        cue.tracks.length === 0
      ) {
        return cue;
      }
      let targetDiscTracks: readonly OrganizerTrackInput[] | undefined;
      if (discs.length === 1) {
        if (sorted.length === cue.tracks.length) targetDiscTracks = sorted;
      } else {
        const scoredDiscs = discs
          .map((d) => ({
            tracks: d.tracks,
            score: d.tracks.length === cue.tracks.length ? scoreCueForUnit(cue, d.tracks, new Set(), unitAlbumNorm) : -1,
          }))
          .sort((a, b) => b.score - a.score);
        if (scoredDiscs[0] && scoredDiscs[0].score > 0 && (!scoredDiscs[1] || scoredDiscs[0].score > scoredDiscs[1].score)) {
          targetDiscTracks = scoredDiscs[0].tracks;
        }
      }
      if (
        targetDiscTracks &&
        targetDiscTracks.length > 0 &&
        targetDiscTracks.every((t) => typeof t.durationMs === 'number' && Number.isFinite(t.durationMs) && t.durationMs > 0)
      ) {
        const discDurSec = targetDiscTracks.reduce((acc, t) => acc + t.durationMs! / 1000, 0);
        const pregapSec = (cue.tracks[0]?.index01Frames ?? 0) > 0 ? cue.tracks[0]!.index01Frames / 75 : 0;
        if (discDurSec > 10) {
          const recomputed = recomputeCueDiscIdsWithTotalSeconds(cue, discDurSec + pregapSec);
          if (recomputed.computedDiscIds) return recomputed;
        }
      }
      if (!structuralWarnings.includes('missing_master_duration')) {
        structuralWarnings.push('missing_master_duration');
      }
      return cue;
    });
  }

  const evidence: ReleaseHardEvidence = input.lightweightSkeleton
    ? {
        evidenceFingerprint: '',
        discIds: [],
        barcodes: [],
        labels: [],
        catalogNumbers: [],
        isrcs: [],
        editionHints: [],
        cueEvidence: [],
        ripLogs: [],
        hasClassicalTags: false,
      }
    : buildReleaseHardEvidence({
        tracks: sorted.map((t) => ({
          trackId: t.trackId,
          relativePath: t.relativePath,
          discNumber: effectiveDiscOf(t),
          trackNumber: t.trackNumber ?? null,
          durationMs: t.durationMs ?? null,
          rawFields: t.rawFields,
        })),
        cueEvidence: boundCues,
        ripLogs: boundLogs,
      });

  const releaseUnitKey = `ru1:${input.rootId}:${effectiveKind}:${sha16([
    input.rootId,
    input.relativeDir,
    effectiveKind,
    input.partitionKey,
  ])}`;

  return {
    releaseUnitKey,
    kind: effectiveKind,
    rootId: input.rootId,
    relativeDir: input.relativeDir,
    partitionKey: input.partitionKey,
    displayTitle,
    displayArtist,
    ...(year !== undefined ? { year } : {}),
    formatFamily,
    discs,
    tracks: sorted,
    linkedMasterAssetIds: [...new Set(input.linkedMasterAssetIds)],
    isCompilation,
    classical,
    scriptProfile,
    evidence,
    ...(structuralWarnings.length > 0 ? { structuralWarnings } : {}),
  };
}

/**
 * 将一组本地曲目按目录结构切分为干净的 `ReleaseUnitCandidate` 列表。
 * 纯函数、零副作用，同时服务于后台存量识别与入库预检台。
 */
export function organizeTracksIntoReleaseUnits(input: {
  readonly tracks: readonly OrganizerTrackInput[];
  readonly cueByDir?: ReadonlyMap<string, readonly CueHardEvidence[]>;
  readonly ripLogsByDir?: ReadonlyMap<string, readonly RipLogHardEvidence[]>;
  readonly lightweightSkeleton?: boolean;
}): ReleaseUnitCandidate[] {
  const byAlbumDir = new Map<string, { rootId: string; albumDir: string; tracks: OrganizerTrackInput[] }>();
  const dirDiscMap = new Map<string, number | null>();

  for (const tr of input.tracks) {
    const { albumDir, dirDiscNumber } = normalizeAlbumDir(tr.relativePath);
    dirDiscMap.set(tr.trackId, dirDiscNumber);
    const key = `${tr.rootId}\0${albumDir}`;
    let bucket = byAlbumDir.get(key);
    if (!bucket) {
      bucket = { rootId: tr.rootId, albumDir, tracks: [] };
      byAlbumDir.set(key, bucket);
    }
    bucket.tracks.push(tr);
  }

  const units: ReleaseUnitCandidate[] = [];

  for (const [bucketKey, bucket] of byAlbumDir.entries()) {
    const bucketDirCues = input.cueByDir?.get(bucketKey) ?? [];
    const bucketDirLogs = input.ripLogsByDir?.get(bucketKey) ?? [];
    const { masters, regular } = detectWholeDiscMastersInBucket(bucket.tracks, bucketDirCues);

    // 仅含已标记整轨母带（whole_disc_master）且无日常分轨的目录，绝不升格为普通可编辑发行单元
    if (regular.length === 0) continue;
    const activeTracks = regular;
    const linkedMasterAssetIds = masters.map((m) => m.assetId);

    // 1. Check for mixed format families inside the same album directory (`format_split`)
    // Only split when >= 2 format families each hold >= 2 tracks (avoids splitting a single bonus MP3 or stray track)
    const byFormat = new Map<string, OrganizerTrackInput[]>();
    for (const tr of activeTracks) {
      const fam = classifyFormatFamily(tr.audioFormat, tr.relativePath);
      const list = byFormat.get(fam) ?? [];
      list.push(tr);
      byFormat.set(fam, list);
    }
    const substantialFormats = [...byFormat.entries()].filter(([, list]) => list.length >= 2);
    if (substantialFormats.length >= 2) {
      const sortedFams = [...byFormat.entries()].sort((a, b) => a[0].localeCompare(b[0]));
      const splitSpecs = sortedFams.map(([fam, list]) => ({
        fam,
        tracks: list,
        linkedMasters: fam === 'PCM_UNCOMPRESSED' || fam === 'LOSSLESS_COMPRESSED' ? masters : [],
      }));
      const assigned = assignSplitEvidenceAcrossUnits(splitSpecs, bucketDirLogs, bucketDirCues);
      for (let idx = 0; idx < splitSpecs.length; idx += 1) {
        const spec = splitSpecs[idx]!;
        const kind: ReleaseUnitKind = spec.tracks.length >= 2 ? 'format_split' : 'loose_singles';
        units.push(
          finalizeReleaseUnit({
            kind,
            rootId: bucket.rootId,
            relativeDir: bucket.albumDir,
            partitionKey: `fmt:${spec.fam}`,
            tracks: spec.tracks,
            linkedMasterAssetIds: spec.linkedMasters.map((m) => m.assetId),
            dirDiscMap,
            assignedEvidence: assigned[idx],
            lightweightSkeleton: input.lightweightSkeleton,
          }),
        );
      }
      continue;
    }

    // 2. Check for mixed distinct albums inside the same directory (`same_dir_split`)
    // Split ONLY when >= 2 distinct non-placeholder album tags each have >= 2 tracks AND they don't share the same album directory leaf
    const byAlbumTag = new Map<string, OrganizerTrackInput[]>();
    const ungrouped: OrganizerTrackInput[] = [];
    for (const tr of activeTracks) {
      const rawAlb = normalized(tr.album);
      const pKey = rawAlb && !placeholder(rawAlb) ? normalizeAlbumPartitionKey(rawAlb) : '';
      if (!pKey) {
        ungrouped.push(tr);
      } else {
        const list = byAlbumTag.get(pKey) ?? [];
        list.push(tr);
        byAlbumTag.set(pKey, list);
      }
    }

    const multiTrackAlbums = [...byAlbumTag.entries()].filter(([, list]) => list.length >= 2);
    if (multiTrackAlbums.length >= 2) {
      const sortedAlbums = multiTrackAlbums.sort((a, b) => a[0].localeCompare(b[0]));
      const splitSpecs = sortedAlbums.map(([pKey, list]) => ({
        pKey,
        tracks: list,
        linkedMasters: matchMastersForUnit(list, masters, bucketDirCues),
      }));
      const assigned = assignSplitEvidenceAcrossUnits(splitSpecs, bucketDirLogs, bucketDirCues);
      for (let idx = 0; idx < splitSpecs.length; idx += 1) {
        const spec = splitSpecs[idx]!;
        units.push(
          finalizeReleaseUnit({
            kind: 'same_dir_split',
            rootId: bucket.rootId,
            relativeDir: bucket.albumDir,
            partitionKey: `alb:${spec.pKey}`,
            tracks: spec.tracks,
            linkedMasterAssetIds: spec.linkedMasters.map((m) => m.assetId),
            dirDiscMap,
            assignedEvidence: assigned[idx],
            lightweightSkeleton: input.lightweightSkeleton,
          }),
        );
      }
      const leftover = [
        ...ungrouped,
        ...[...byAlbumTag.entries()].filter(([, list]) => list.length < 2).flatMap(([, list]) => list),
      ];
      if (leftover.length > 0) {
        units.push(
          finalizeReleaseUnit({
            kind: 'loose_singles',
            rootId: bucket.rootId,
            relativeDir: bucket.albumDir,
            partitionKey: 'loose:remainder',
            tracks: leftover,
            linkedMasterAssetIds: [],
            dirDiscMap,
            assignedEvidence: { logs: [], cues: [] },
            lightweightSkeleton: input.lightweightSkeleton,
          }),
        );
      }
      continue;
    }

    // 3. Flat single-track folder with unrelated tracks (`loose_singles`):
    // If >= 4 tracks each carry a distinct single-track album tag and no folder structure matches, treat as loose singles
    if (
      activeTracks.length >= 4 &&
      byAlbumTag.size >= Math.ceil(activeTracks.length * 0.75) &&
      multiTrackAlbums.length === 0
    ) {
      units.push(
        finalizeReleaseUnit({
          kind: 'loose_singles',
          rootId: bucket.rootId,
          relativeDir: bucket.albumDir,
          partitionKey: 'loose:mixed_singles',
          tracks: activeTracks,
          linkedMasterAssetIds: [],
          dirDiscMap,
          cueByDir: input.cueByDir,
          ripLogsByDir: input.ripLogsByDir,
          lightweightSkeleton: input.lightweightSkeleton,
        }),
      );
      continue;
    }

    // 4. Standard single-disc or multi-disc album
    units.push(
      finalizeReleaseUnit({
        kind: 'ordinary_album',
        rootId: bucket.rootId,
        relativeDir: bucket.albumDir,
        partitionKey: 'dir:default',
        tracks: activeTracks,
        linkedMasterAssetIds,
        dirDiscMap,
        cueByDir: input.cueByDir,
        ripLogsByDir: input.ripLogsByDir,
        lightweightSkeleton: input.lightweightSkeleton,
      }),
    );
  }

  return units.sort((a, b) => a.releaseUnitKey.localeCompare(b.releaseUnitKey));
}
