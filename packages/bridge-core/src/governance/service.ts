import type { LibraryManualAction, LibraryManualStatus } from '@music-bridge/contracts';
import { writeManualSelection } from './manual-write.js';
import type { ScanScope } from '../background-engines/scan-followup.js';
import { lyricsEvidence, LyricsTasks } from './lyrics-policy.js';
import { matchingStyle, type VerifiedStyle, libraryBindings, loadFileEvidence, evidenceFor, readEvidencePages } from './catalog-evidence.js';
import { IdleBackfill, type IdleLoudness } from './idle-backfill.js';
import { warmPrivatePreview } from './local-cover-extractor.js';
import { AutomaticRecognition } from './automatic-recognition.js';
import { credible, hasFpcalc, placeholder } from './recording-match.js';
import {
  detectCrossCueSameSourceConflicts,
  extractCueHardEvidence,
  formatCueSafetyWarning,
  probeDirectorySidecarDigestAsync,
  readDirectoryCueSheetsReadonlyAsync,
  readDirectoryCueSheetsReadonlySync,
  readDirectoryRipLogsReadonly,
  readDirectoryRipLogsReadonlyAsync,
  readDirectorySidecarDigestAsync,
  type CueHardEvidence,
  type RipLogHardEvidence,
} from './release-evidence.js';
import { buildSuppressionKey } from './field-resolver.js';
import {
  normalizeAlbumDir,
  organizeTracksIntoReleaseUnits,
  type OrganizerTrackInput,
  type ReleaseUnitCandidate,
} from './release-organizer.js';
import {
  buildFieldPatchesFromRecognition,
  recognizeReleaseUnit,
  type ReleaseRecognitionCandidateSummary,
  type ReleaseSourceHealthSnapshot,
  type ReleaseSourceLookupPort,
} from './release-matcher.js';
import { createExternalReleaseLookupPort } from './release-sources.js';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync, gzipSync } from 'node:zlib';
import type {
  AlbumDetail,
  AlbumSummary,
  LibraryGovernanceArtistAliasRule,
  LibraryGovernanceArtworkBatchJobStatus,
  LibraryGovernanceBatchReceipt,
  LibraryGovernanceBatchSummary,
  LibraryGovernanceBucket,
  LibraryGovernanceCoverCandidate,
  LibraryGovernanceCueSplitJobStatus,
  LibraryGovernanceCueSplitPreview,
  LibraryGovernanceCueSplitReceipt,
  LibraryGovernanceCueSplitTrackPlan,
  LibraryGovernanceDurationJobStatus,
  LibraryGovernanceDualAxisFacets,
  LibraryGovernanceFacetTrackItem,
  LibraryGovernanceFacetTrackPage,
  LibraryGovernanceFixKind,
  LibraryGovernanceFixPreview,
  LibraryGovernanceFolderAlignPreview,
  LibraryGovernanceHealthReport,
  LibraryGovernanceIngestRecognitionResult,
  LibraryGovernanceIngestRecognitionTrackInput,
  LibraryGovernanceIssueItem,
  LibraryGovernanceIssuePage,
  LibraryGovernanceLyricsBatchJobStatus,
  LibraryGovernanceLyricsCandidate,
  LibraryGovernanceMultiEditionGroup,
  LibraryGovernanceMultiEditionItem,
  LibraryGovernanceMultiEditionPage,
  LibraryGovernanceOnlineAlbumCandidate,
  LibraryGovernanceOnlineAlbumTrack,
  LibraryGovernanceOnlineGenreEnrichJobStatus,
  LibraryGovernanceRecognitionCandidateItem,
  LibraryGovernanceRecognitionConfig,
  LibraryGovernanceReleaseRecognitionItem,
  LibraryGovernanceReleaseRecognitionJobStatus,
  LibraryGovernanceReleaseRecognitionState,
  LibraryGovernanceRootSummary,
  LibraryGovernanceSacdExtractJobStatus,
  LibraryGovernanceSacdMasterRecord,
  LibraryGovernanceSnapshotSyncResult,
  LibraryGovernanceTrackRole,
  LibraryGovernanceVirtualCuePlan,
  LibraryGovernanceVirtualCueTrackPlan,
  LanguageCode,
  LyricsSnapshot,
  PrimaryGenreCode,
  Page,
  PageRequest,
  TrackSummary,
} from '@music-bridge/contracts';
import { parsePrivateLyrics } from '../library/local-timed-lyrics.js';
import {
  GENRE_TAXONOMY,
  LANGUAGE_TAXONOMY,
  getLanguageLabel,
  getPrimaryGenreLabel,
  isPrimaryGenreCode,
  inferDualAxisPriorFromPath,
  normalizeLanguageCode,
} from '@music-bridge/contracts';
import {
  applyAlbumMajorityConsistency,
  classifyTrackDualAxis,
  lookupMusicBrainzAlbumGenre,
} from './genre-classifier.js';
import {
  computeSacdMasterAssetId,
  countSiblingDsfTracks,
  detectSacdExtractBinary,
  extractSacdIsoToDsf,
  probeSacdIsoFile,
} from './sacd-iso-scanner.js';
import { foldTraditionalChinese, type SmartCatalogTrackCandidate } from '../smart-playlist/engine.js';
import { computeRecordingIdentity } from '../recommendations/recording-identity.js';
import {
  detectActualAudioFormat,
  executeLosslessCueSplit,
  resolveCueSplitOutputSpec,
  sanitizeTrackFileName,
} from './cue-splitter.js';
import { parseAudioHeaderDuration } from './duration-scanner.js';
import { inspectImageHeaderBuffer, isSafeAutoFrontCoverCandidate, scanLocalCoverCandidates } from './local-cover-extractor.js';
import { MultiSourceLyricsResolver } from './multi-source-lyrics.js';
import { repairMojibake } from './mojibake.js';
import { extractAlbumAndEdition, inferMissingTrackMetadata } from './path-metadata-parser.js';
import { audiophileEditionPriority } from '../recommendations/local-channel-recommender.js';
import { buildLoudnessAlbumKey } from '../audio-engine/loudness-store.js';
import { SOURCE_WRITES_OPERATION } from '../collection/local-source-writes-journal.js';
import { LibraryGovernanceError } from './errors.js';
import {
  LibraryGovernanceStore,
  normalizeArtistAliasKey,
  type ArtworkOverrideRecord,
  type DurationCacheRecord,
  type TrackGovernanceOverlayRecord,
} from './store.js';
import { generateStandardCueText, parseTolerantCueFile } from './tolerant-cue-parser.js';
import {
  alignFolderTracksToAlbum,
  detectAudioSilenceValleys,
  snapTracklistToSilenceValleys,
} from './virtual-cue-matcher.js';

export interface GovernanceNeteaseAlbumSearchPort {
  searchAlbums(query: string, page: PageRequest): Promise<Page<AlbumSummary>>;
  getAlbum?(albumId: string, page: PageRequest): Promise<AlbumDetail>;
  getAlbumForArtwork?(albumId:string,page:PageRequest):Promise<{album:AlbumDetail;year:number|undefined}>;
  searchTracks?(query: string, page: PageRequest): Promise<Page<TrackSummary>>;
  getLyrics?(trackId: string): Promise<LyricsSnapshot>;
}

interface AcousticGenreHint {
  primaryGenre: string;
  subGenres: string[];
  confidence: number;
}

interface RawRoot {
  automatic?: boolean;
  rootId: string;
  sourceRootId: string;
  label: string;
  path: string;
  overlappedByRootId?: string;
  overlappedByPath?: string;
}

interface RawTrack {
  trackId: string;
  assetId: string;
  rootId: string;
  rootPath: string;
  rootLabel: string;
  relative: string;
  /** Portable key within its root: `relative` (NFC) or `relative@startMs-endMs` for CUE segments. */
  portableKey: string;
  dirKey: string;
  audioFormat: string;
  isCueSegment: boolean;
  segmentStartMs?: number;
  segmentEndMs?: number;
  fileSignature?: string;
  rawTitle?: string;
  rawArtist?: string;
  rawAlbum?: string;
  rawAlbumArtist?: string;
  rawDiscNumber?: number;
  rawTrackNumber?: number;
  rawYear?: number;
  rawDurationMs?: number;
  rawGenres?: readonly string[];
  obsEvidenceSig?: string;
  support?: VerifiedStyle;
  hasOverride?: boolean;
  embeddedLyrics?: boolean;
  embeddedArt?: boolean;
}

export interface ControlledSourceWriteJournalEntry {
  id: string;
  timestamp: string;
  phase: 'intent' | 'committed' | 'rolled_back' | 'restored';
  kind: 'artwork' | 'lyrics' | 'cue' | 'tags';
  destPath: string;
  beforeSha256: string | null;
  afterSha256: string;
  backupPath: string | null;
  quarantine?: true;
  error?: string;
}

function extractTrackSegmentBounds(segment: unknown): { startMs?: number; endMs?: number } {
  if (!segment || typeof segment !== 'object') return {};
  const seg = segment as Record<string, unknown>;
  let startMs: number | undefined;
  let endMs: number | undefined;
  if (
    typeof seg.startFrame === 'string' &&
    typeof seg.endFrameExclusive === 'string' &&
    typeof seg.timebaseHz === 'number' &&
    Number.isFinite(seg.timebaseHz) &&
    seg.timebaseHz > 0
  ) {
    try {
      const rate = BigInt(Math.round(seg.timebaseHz));
      const sf = BigInt(seg.startFrame);
      const ef = BigInt(seg.endFrameExclusive);
      if (ef > sf && rate > 0n) {
        const s = (sf * 1000n + rate / 2n) / rate;
        const e = (ef * 1000n + rate / 2n) / rate;
        if (s <= BigInt(Number.MAX_SAFE_INTEGER) && e <= BigInt(Number.MAX_SAFE_INTEGER)) {
          startMs = Number(s);
          endMs = Number(e);
        }
      }
    } catch {
      // ignore malformed bigint strings
    }
  }
  if (startMs === undefined && typeof seg.startMs === 'number' && Number.isFinite(seg.startMs)) {
    startMs = Math.max(0, Math.round(seg.startMs));
  }
  if (endMs === undefined && typeof seg.endMs === 'number' && Number.isFinite(seg.endMs)) {
    endMs = Math.max(0, Math.round(seg.endMs));
  }
  if (startMs === undefined && typeof seg.startSec === 'number' && Number.isFinite(seg.startSec)) {
    startMs = Math.max(0, Math.round(seg.startSec * 1000));
  }
  if (endMs === undefined && typeof seg.endSec === 'number' && Number.isFinite(seg.endSec)) {
    endMs = Math.max(0, Math.round(seg.endSec * 1000));
  }
  return {
    ...(startMs !== undefined ? { startMs } : {}),
    ...(endMs !== undefined ? { endMs } : {}),
  };
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

interface RawArtworkIssue {
  albumKey: string;
  rootId: string;
  relativeDir: string;
  albumName?: string;
  artistName?: string;
  contentHash?: string;
  width?: number;
  height?: number;
  kind: 'missing-artwork' | 'low-res-artwork' | 'non-square-artwork';
  reason: string;
}

interface GovernanceSnapshot {
  computedAt: number;
  health: LibraryGovernanceHealthReport;
  buckets: Record<LibraryGovernanceBucket, LibraryGovernanceIssueItem[]>;
  pendingWholeDiscPatches: Array<{ trackId: string; role: 'whole_disc_master'; confidence: number; ruleSource: string }>;
  pendingMojibakePatches: Array<{
    trackId: string;
    title?: string;
    artist?: string;
    album?: string;
    confidence: number;
    ruleSource: string;
  }>;
  pendingArtistPatches: Array<{
    trackId: string;
    canonicalArtist: string;
    confidence: number;
    ruleSource: string;
  }>;
  pendingMissingMetaPatches: Array<{
    trackId: string;
    title?: string;
    artist?: string;
    album?: string;
    year?: number;
    language?: string;
    region?: string;
    editionKind?: string;
    editionLabel?: string;
    confidence: number;
    ruleSource: string;
  }>;
  pendingEditionPatches: Array<{
    trackId: string;
    editionLabel: string;
    confidence: number;
    ruleSource: string;
  }>;
  pendingGenrePatches: Array<{
    trackId: string;
    primaryGenre?: string;
    subGenres?: readonly string[];
    language?: string;
    region?: string;
    genreConfidence: number;
    genreSource: string;
    confidence: number;
    ruleSource: string;
  }>;
  durationTargets: Array<{ assetId: string; relative: string; fullPath: string }>;
  rootsById: Map<string, RawRoot>;
  tracksById: Map<string, RawTrack>;
  durationsByAssetId: Map<string, DurationCacheRecord>;
  rescuedCuePathByTrackId: Map<string, string>;
  multiEditionGroups: LibraryGovernanceMultiEditionGroup[];
  lrcTrackTargets: Array<{
    trackId: string;
    rootId: string;
    rootPath: string;
    relative: string;
    dirKey: string;
    title: string;
    artist: string;
    album: string;
    durationMs?: number;
  }>;
}

const SNAPSHOT_TTL_MS = 30 * 60 * 1000;
const SYNC_DISK_PROBE_DIR_LIMIT = 64;
const SNAPSHOT_ASYNC_SLICE_MS = 10;
const EXISTING_COVER_FILENAMES = ['cover.jpg', 'cover.jpeg', 'cover.png', 'folder.jpg', 'folder.png', 'front.jpg', 'front.png'];
const GENERIC_TRACK_TITLE_RE = /^(?:track\s*\d+|audio\s*track\s*\d+|cd\s*track\s*\d+|音轨\s*\d+|曲目\s*\d+|\d{1,2}|untitled)$/iu;
const DISC_SUBFOLDER_RE = /^(?:cd|disc|disk|vol\.?|side)\s*[-_.]?\s*[0-9a-z]{1,3}$/iu;
const GENERIC_ALBUM_GROUP_RE = /^(?:cd\s*\d+|disc\s*\d+|单曲|精选|精选集|合集|va|群星|various(?:\s+artists)?|music|flac|wav|mp3|dsd|sacd|未分类)$/iu;
const GOVERNANCE_SNAPSHOT_FILENAME = '.mousa-governance-snapshot.json.gz';

function normalizeMatchToken(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/[[【(（][^[\]】()（）]*[\]】)）]/gu, '')
    .replace(/[\s._\-'"`·•,，。!！?？:：;；/\\&]+/gu, '')
    .toLowerCase()
    .trim();
}

function isConfidentTextMatch(expected: string | undefined, actual: string | undefined): boolean {
  const e = normalizeMatchToken(expected ?? '');
  const a = normalizeMatchToken(actual ?? '');
  if (!e || !a) return false;
  if (e === a) return true;
  if (e.length >= 2 && a.length >= 2 && (a.includes(e) || e.includes(a))) return true;
  return false;
}

function safeJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function getRelativeDir(relative: string): string {
  const idx = relative.lastIndexOf('/');
  return idx >= 0 ? relative.slice(0, idx) : '';
}

function inferFormat(relative: string): string {
  const ext = path.extname(relative).replace(/^\./u, '').toUpperCase();
  return ext || 'UNKNOWN';
}

function inspectImageHeader(buf: Buffer): { mime: 'image/jpeg' | 'image/png'; ext: '.jpg' | '.png'; width: number; height: number } | null {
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

function mostCommonString(counts: Map<string, number>, minRatio = 0.6): string | undefined {
  let total = 0;
  let bestKey: string | undefined;
  let bestVal = 0;
  for (const [k, v] of counts.entries()) {
    total += v;
    if (v > bestVal) {
      bestVal = v;
      bestKey = k;
    }
  }
  if (!bestKey || total === 0) return undefined;
  return bestVal / total >= minRatio ? bestKey : undefined;
}

function mostCommonNumber(counts: Map<number, number>, minRatio = 0.6): number | undefined {
  let total = 0;
  let bestKey: number | undefined;
  let bestVal = 0;
  for (const [k, v] of counts.entries()) {
    total += v;
    if (v > bestVal) {
      bestVal = v;
      bestKey = k;
    }
  }
  if (bestKey === undefined || total === 0) return undefined;
  return bestVal / total >= minRatio ? bestKey : undefined;
}

function buildOnlineSearchQueries(rawQuery: string, artist?: string, album?: string): string[] {
  const cleanChunk = (s: string): string => s
    .replace(/[[【(（][^[\]】()（）]*[\]】)）]/gu, ' ')
    .replace(/\.-\./gu, ' ')
    .replace(/(?:^|[\s._\-])(?:19[5-9]\d|20[0-2]\d)(?:[\s._\-]+|$)/gu, ' ')
    .replace(/(?:^|[\s._\-])(?:cd\s*\d+|disc\s*\d+|\d+\s*cd|hqcd[Ⅱ2]?|hq[Ⅱ2]|sacd|dsd\d*|k2hd|xrcd\d*|lpcd\d*|wav|flac|ape|hi-?res|24-?\d{2,3}|头版限量编号|限量版|纪念版|香港首版|台湾首版|港首版|粤语版|国语版|引进版|ep)(?=$|[\s._\-])/giu, ' ')
    .replace(/《|》/gu, ' ')
    .replace(/[\s._\-]+/gu, ' ')
    .trim();

  const out: string[] = [];
  const push = (q: string) => {
    const trimmed = q.replace(/\s+/gu, ' ').trim();
    if (trimmed.length >= 1 && !out.some(x => x.toLowerCase() === trimmed.toLowerCase())) {
      out.push(trimmed);
    }
  };

  const cleanedRaw = cleanChunk(rawQuery);
  if (cleanedRaw) push(cleanedRaw);

  const cleanArt = artist ? cleanChunk(artist) : '';
  let cleanAlb = album ? cleanChunk(album) : '';
  if (cleanArt && cleanAlb.toLowerCase().startsWith(cleanArt.toLowerCase())) {
    const stripped = cleanAlb.slice(cleanArt.length).trim();
    if (stripped.length >= 1) cleanAlb = stripped;
  }
  if (cleanArt && cleanAlb) push(`${cleanArt} ${cleanAlb}`);
  if (cleanAlb && cleanAlb.length >= 2) push(cleanAlb);
  // 若清洗后仍是原始未清洗的词且与原输入不同，兜底保留前 2 个核心词
  const tokens = (cleanedRaw || rawQuery.trim()).split(/\s+/u).filter(Boolean);
  if (tokens.length >= 3) {
    push(tokens.slice(0, 2).join(' '));
  }
  if (out.length === 0 && rawQuery.trim()) push(rawQuery.trim());
  return out.slice(0, 3);
}

const AUDIO_FILE_EXT_RE = /\.(?:wav|wave|flac|ape|wv|aiff|aif|alac|m4a|mp3|dsf|dff|ogg|opus)$/iu;
const NUMBERED_SINGLE_TRACK_RE = /^(?:\d{1,2}|[（(]\d{1,2}[)）])[\s._\-]+/u;

function countDiskAudioFilesInDir(dirPath: string, cache: Map<string, number>): number {
  const hit = cache.get(dirPath);
  if (hit !== undefined) return hit;
  let count = 0;
  try {
    for (const name of fs.readdirSync(dirPath)) {
      if (name.startsWith('.')) continue;
      if (AUDIO_FILE_EXT_RE.test(name)) count += 1;
    }
  } catch {
    count = 0;
  }
  cache.set(dirPath, count);
  return count;
}

async function countDiskAudioFilesInDirAsync(dirPath: string): Promise<number> {
  let count = 0;
  try {
    for (const name of await fsp.readdir(dirPath)) {
      if (name.startsWith('.')) continue;
      if (AUDIO_FILE_EXT_RE.test(name)) count += 1;
    }
  } catch {
    count = 0;
  }
  return count;
}

function cueFileHasMultipleTracksSync(cueFullPath: string): boolean {
  try {
    const fd = fs.openSync(cueFullPath, 'r');
    try {
      const buf = Buffer.alloc(16_384);
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
      const text = buf.subarray(0, bytesRead).toString('latin1');
      const matches = text.match(/\bTRACK\s+\d+\s+AUDIO\b/giu);
      return (matches?.length ?? 0) >= 2;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

async function cueFileHasMultipleTracksAsync(cueFullPath: string): Promise<boolean> {
  try {
    const fh = await fsp.open(cueFullPath, 'r');
    try {
      const buf = Buffer.alloc(16_384);
      const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
      const text = buf.subarray(0, bytesRead).toString('latin1');
      const matches = text.match(/\bTRACK\s+\d+\s+AUDIO\b/giu);
      return (matches?.length ?? 0) >= 2;
    } finally {
      await fh.close();
    }
  } catch {
    return false;
  }
}

export interface LibraryGovernanceServiceOptions {
  collectionDbPath: string;
  store: LibraryGovernanceStore;
  netease?: GovernanceNeteaseAlbumSearchPort | undefined;
  onGovernanceMutated?: (() => void) | undefined;
  onLyricsConfirmed?: ((trackId: string) => void) | undefined;
  fetchImpl?: typeof fetch | undefined;
  /** Optional deterministic release lookup port override (used for offline benchmarks and isolated tests). */
  releaseLookupPort?: ReleaseSourceLookupPort | undefined;
  /**
   * Audit #06: Controls whether governance is permitted to write/overwrite files inside user music directories.
   * Defaults to reading the latest `SOURCE_WRITES_V1` policy from `collection.v1.sqlite` (fail-closed: `false`).
   */
  isSourceWriteEnabled?: (() => boolean) | undefined;
  /** Optional host-level online recognition permission check (defaults to `recognition-online.enabled` beside collection DB). */
  isOnlineAllowed?: (() => boolean) | undefined;
  /** Directory inside Mousa's own app data for controlled-write backups, journal, and pure-DB artwork overrides. */
  sourceWriteControlDir?: string | undefined;
  /** Optional host-pinned trust anchor for bundled cue-ffmpeg (`null` = fail-closed disabled). */
  cueNative?: { root: string; manifestSha256: string } | null | undefined;
  /** Optional directory containing `recommendations-index/current.json` + `audio_features.v1.sqlite` for Layer-4 acoustic genre lookup. */
  acousticIndexDir?: string | undefined;
  exportAudioSyncData?: (() => {
    loudnessByRelative: Record<string, unknown>;
    portableState: unknown;
  }) | undefined;
  importAudioSyncData?: ((
    data: {
      loudnessByRelative?: Record<string, unknown>;
      portableState?: unknown;
    },
    resolveTrackByRelative: (relativePath: string) => {
      trackKey: string;
      albumKey: string;
      relativePath: string;
      fileSignature?: string;
    } | null,
  ) => void) | undefined;
}

/**
 * 本地曲库非破坏性治理服务：
 * - 严格只读 collection.v1.sqlite 与 album-artwork-resources.sqlite，绝不修改原库结构与音频文件格式；
 * - 绝不将 WAV 转为 FLAC；绝不删除或移动整轨母带文件（供录音模块复用）；
 * - 全部治理结果写入独立 library-governance.v1.sqlite，每批操作均支持一键撤回。
 */
interface GenreView {
  revision:string;
  tracksById:Map<string,RawTrack>;
  rootsById:Map<string,RawRoot>;
  dirs:Map<string,RawTrack[]>;
  overlays:Map<string,TrackGovernanceOverlayRecord>;
  resolved:Map<string,{
    language?:LanguageCode;region?:string;primaryGenre?:PrimaryGenreCode;subGenres:readonly string[];
    genreConfidence?:number;genreSource?:string;
  }>;
  facets:Map<string,LibraryGovernanceDualAxisFacets>;
  page?:{key:string;revision:string;tracks:RawTrack[]};
}

export class LibraryGovernanceService {
  private readonly collectionDbPath: string;
  private readonly artworkDbPath: string;
  private readonly acousticIndexDir: string;
  private readonly store: LibraryGovernanceStore;
  private readonly netease?: GovernanceNeteaseAlbumSearchPort | undefined;
  private readonly onLyricsConfirmed?: ((trackId:string) => void) | undefined;
  private readonly onGovernanceMutated?: (() => void) | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly releaseLookupPortOverride?: ReleaseSourceLookupPort | undefined;
  private readonly onlineAllowedOverride?: (() => boolean) | undefined;
  /** P0-3: 外部识别源凭据严禁明文写入 SQLite，仅由 Main safeStorage 保险库注入或驻留运行期内存。 */
  private runtimeDiscogsToken = (process.env.MOUSA_DISCOGS_TOKEN ?? '').trim();
  private runtimeAcoustIdKey = (process.env.MOUSA_ACOUSTID_KEY ?? '').trim();
  private recognitionSecretBackend: 'safe_storage' | 'memory_only' = 'memory_only';
  private lastSourceHealth: ReleaseSourceHealthSnapshot = {
    musicbrainz: 'configured',
    discogs: (process.env.MOUSA_DISCOGS_TOKEN ?? '').trim() ? 'configured' : 'unconfigured',
    acoustid: (process.env.MOUSA_ACOUSTID_KEY ?? '').trim() ? 'configured' : 'unconfigured',
    itunes: 'configured',
    netease: 'unconfigured',
  };
  private readonly lyricsResolver: MultiSourceLyricsResolver;
  private readonly isSourceWriteEnabledOverride?: (() => boolean) | undefined;
  private readonly sourceWriteControlDir: string;
  private readonly cueNative?: { root: string; manifestSha256: string } | null | undefined;
  private readonly exportAudioSyncData?: LibraryGovernanceServiceOptions['exportAudioSyncData'];
  private readonly importAudioSyncData?: LibraryGovernanceServiceOptions['importAudioSyncData'];

  private cachedSnapshot: GovernanceSnapshot | null = null;
  private snapshotBuildPromise: Promise<GovernanceSnapshot> | null = null;
  private singleFileSizeCache = new Map<string, number>();
  private failedCueMultiTrackCache = new Map<string, boolean>();
  private diskAudioCountCache = new Map<string, number>();
  private snapshotDiskWarmPromise: Promise<void> | null = null;
  private durationJobAbort = false;
  private durationJobPromise: Promise<void> | null = null;
  private durationJobStatus: LibraryGovernanceDurationJobStatus = {
    state: 'idle',
    totalTracks: 0,
    cachedCount: 0,
    scannedInRun: 0,
    resolvedInRun: 0,
    skippedInRun: 0,
    updatedAt: Date.now(),
  };
  private cueSplitAbortController: AbortController | null = null;
  private cueSplitJobPromise: Promise<void> | null = null;
  private cueSplitJobStatus: LibraryGovernanceCueSplitJobStatus = {
    state: 'idle',
    totalDiscs: 0,
    processedDiscs: 0,
    succeededDiscs: 0,
    failedDiscs: 0,
    createdTracksTotal: 0,
    updatedAt: Date.now(),
  };
  private artworkBatchAbort = false;
  private artworkBatchPromise: Promise<void> | null = null;
  private artworkBatchStatus: LibraryGovernanceArtworkBatchJobStatus = {
    state: 'idle',
    totalAlbums: 0,
    processedAlbums: 0,
    appliedCount: 0,
    localExtractedCount: 0,
    onlineMatchedCount: 0,
    skippedLowConfidence: 0,
    failedCount: 0,
    updatedAt: Date.now(),
  };
  private readonly lyricsTasks = new LyricsTasks();
  private lyricsBatchAbort = false;
  private lyricsBatchStop?: AbortController;
  private playbackBusy: () => boolean = () => false;

  private async yieldToPlayback(stopped: () => boolean): Promise<void> {
    while (!stopped() && this.playbackBusy()) await new Promise(resolve => setTimeout(resolve, 400));
  }
  private lyricsBatchPromise: Promise<void> | null = null;
  private lyricsBatchStatus: LibraryGovernanceLyricsBatchJobStatus = {
    state: 'idle',
    totalTracks: 0,
    processedTracks: 0,
    writtenCount: 0,
    skippedCount: 0,
    failedCount: 0,
    updatedAt: Date.now(),
  };
  private genreEnrichAbort: AbortController | null = null;
  private genreEnrichPromise: Promise<void> | null = null;
  private genreEnrichStatus: LibraryGovernanceOnlineGenreEnrichJobStatus = {
    state: 'idle',
    totalAlbums: 0,
    processedAlbums: 0,
    enrichedAlbums: 0,
    enrichedTracks: 0,
    skippedAlbums: 0,
    failedAlbums: 0,
    updatedAt: Date.now(),
  };
  private sacdExtractAbort: AbortController | null = null;
  private sacdExtractPromise: Promise<void> | null = null;
  private sacdExtractStatus: LibraryGovernanceSacdExtractJobStatus = {
    state: 'idle',
    sacdExtractAvailable: false,
    totalMasters: 0,
    processedMasters: 0,
    extractedMasters: 0,
    failedMasters: 0,
    updatedAt: Date.now(),
  };
  private releaseRecognitionAbort: AbortController | null = null;
  private releaseRecognitionPromise: Promise<void> | null = null;
  private recognitionJobSeq = 0;
  private activeRecognitionJobId = 0;
  private recognitionUnitMutationEpoch = new Map<string, number>();
  private recognitionCatalogGen = 0;
  private lastHydrationMappingBySkeleton = new Map<
    string,
    {
      kind: 'exact' | 'rekeyed' | 'merged' | 'split' | 'mapping_pending';
      targets: ReleaseUnitCandidate[];
      missingTrackIds: string[];
      memberHash: string;
    }
  >();
  private cachedRecognitionCatalog: {
    cacheKey: string;
    rootIdFilter: string;
    units: ReleaseUnitCandidate[];
    trackPathById: Map<string, string>;
    dirFullPathByKey: Map<string, string>;
    tracksByDirKey: Map<string, RawTrack[]>;
    tracksById: Map<string, RawTrack>;
    rootsById: Map<string, RawRoot>;
  } | null = null;
  private releaseRecognitionStatus: LibraryGovernanceReleaseRecognitionJobStatus = {
    state: 'idle',
    totalReleases: 0,
    processedReleases: 0,
    exactEditionCount: 0,
    releaseGroupCount: 0,
    localCuratedCount: 0,
    conflictCount: 0,
    unmatchedCount: 0,
    skippedCount: 0,
    updatedAt: Date.now(),
  };
  private dirLrcStemsCache = new Map<string, Set<string>>();
  /** GV03: 记录单次目录读取失败的短时冷却（仅内存、不落盘），避免把瞬态不可读误固化为空 LRC 缓存。 */
  private lrcDirReadFailedUntil = new Map<string, number>();
  private lrcWarmPromise: Promise<void> | null = null;
  private lrcWarmRemainingDirs = 0;
  private lyricsFilledInSession = 0;
  private lastKnownRootsById = new Map<string, RawRoot>();
  private acousticGenreCache: {
    versionKey: string;
    checkedAt: number;
    byTrackId: Map<string, AcousticGenreHint>;
    byRelative: Map<string, AcousticGenreHint>;
  } | null = null;

  constructor(options: LibraryGovernanceServiceOptions) {
    this.collectionDbPath = options.collectionDbPath;
    this.artworkDbPath = options.collectionDbPath ? `${options.collectionDbPath}.album-artwork-resources.sqlite` : '';
    this.acousticIndexDir =
      options.acousticIndexDir ||
      (options.collectionDbPath && options.collectionDbPath !== ':memory:'
        ? path.join(path.dirname(path.resolve(options.collectionDbPath)), 'recommendations-index')
        : '');
    this.store = options.store;
    this.forgetGenreEdits=this.store.observeGenreEdits?.(ids=>{
      for(const id of ids) this.dirtyGenreTracks.add(id);
    });
    this.netease = options.netease;
    this.onGovernanceMutated = options.onGovernanceMutated;
    this.onLyricsConfirmed = options.onLyricsConfirmed;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.releaseLookupPortOverride = options.releaseLookupPort;
    this.onlineAllowedOverride = options.isOnlineAllowed;
    // P0-3: 启动时主动清理历史残留的明文密钥行（SQLite 零明文凭据）
    this.store.deleteSetting('recognition_discogs_token');
    this.store.deleteSetting('recognition_acoustid_key');
    this.lastSourceHealth = {
      ...this.lastSourceHealth,
      netease: this.netease ? 'configured' : 'unconfigured',
    };
    this.lyricsResolver = new MultiSourceLyricsResolver(this.fetchImpl, this.netease);
    this.isSourceWriteEnabledOverride = options.isSourceWriteEnabled;
    this.sourceWriteControlDir =
      options.sourceWriteControlDir ||
      (options.collectionDbPath && options.collectionDbPath !== ':memory:'
        ? path.join(path.dirname(path.resolve(options.collectionDbPath)), 'source-writes', 'governance')
        : path.join(os.tmpdir(), 'mousa-governance-controlled-writes'));
    this.cueNative = options.cueNative;
    this.exportAudioSyncData = options.exportAudioSyncData;
    this.importAudioSyncData = options.importAudioSyncData;
    this.hydrateDirLrcCacheFromStore();
    this.runArtworkHygienePassIfNeeded();
  }

  private hydrateDirLrcCacheFromStore(): void {
    try {
      const persisted = this.store.getAllDirLrcIndex();
      for (const [dirKey, stems] of persisted.entries()) {
        this.dirLrcStemsCache.set(dirKey, stems);
      }
    } catch {
      // non-fatal cache hydration error
    }
  }

  /**
   * 一次性治理自愈（v7.1.8）：清理此前宽松规则误自动套用的封底/小册子内页/过低分辨率或泛化专辑名封面记录，
   * 严格保留用户手工选图与有效高清正面封面。
   */
  private runArtworkHygienePassIfNeeded(): void {
    try {
      if (this.store.getSetting('artwork_hygiene_v718_done') === '1') return;
      const overrides = this.store.getAllArtworkOverrides();
      const genericFolderRe = /^(?:album|albums|cd\s*\d+|disc\s*\d+|vol\.?\s*\d+|精选|精選|合集|群星|老歌|情歌|金曲|best|hits|collection|greatest\s*hits)$/iu;
      for (const rec of overrides.values()) {
        const label = rec.sourceLabel ?? '';
        const isLocalAuto = label.startsWith('本机目录图');
        const isOnlineAuto = label.includes('(自动高置信)');
        let bad = false;
        if (isLocalAuto && !isSafeAutoFrontCoverCandidate({ source: 'local-folder', sourceLabel: label })) {
          bad = true;
        }
        if (!bad && isOnlineAuto) {
          if (Math.min(rec.width, rec.height) < 550) {
            bad = true;
          } else {
            const folderTail = path.basename(rec.relativeDir);
            const cleanedTail = folderTail
              .replace(/^(?:19[5-9]\d|20[0-2]\d)[\s._\-]+/u, '')
              .replace(/^[^/.\s]+\./u, '')
              .replace(/[[【(（][^[\]】()（）]*[\]】)）]/gu, '')
              .trim();
            if (genericFolderRe.test(cleanedTail) || genericFolderRe.test(folderTail.split('.').pop() ?? '')) {
              bad = true;
            }
          }
        }
        if (bad) {
          this.store.deleteArtworkOverride(rec.albumKey);
        }
      }
      this.store.setSetting('artwork_hygiene_v718_done', '1');
    } catch {
      // non-fatal hygiene check
    }
  }

  /**
   * 一次性可撤回精准纠偏（v7.1.11）：
   * 仅修正高确定性的历史自动治理误填（全量写入独立治理批次，支持在「最近治理记录」中一键撤回，绝不触碰手工编辑）：
   *   1) 614 条误填艺人（`公演音源` / `Track 1..16` / `古典` / `纯音乐`）按新规则重推或置空；
   *   2) 28 条标题明写国语/普通话/Mandarin 却归粤语的语种冲突；
   *   3) 309 条因 `live`/`ost` 缺单词边界误标 `soundtrack_stage` 的目录先验；
   *   4) 15 条 `sub_genres` 与 `primary_genre` 跨大类不匹配；
   *   5) 华语/日韩人声目录中被 V1 扁平声学模型误归为 `classical` 的 `legacy_remap` 记录。
   */
  private runMetadataHygienePassV7111IfNeeded(
    rawTracks: readonly RawTrack[],
    overlays: ReadonlyMap<string, TrackGovernanceOverlayRecord>,
    rootsById: ReadonlyMap<string, RawRoot>,
    overlappedRootIds: ReadonlySet<string>,
    aliasByKey: ReadonlyMap<string, LibraryGovernanceArtistAliasRule>,
  ): boolean {
    try {
      if (this.store.getSetting('metadata_hygiene_v7111_done') === '1') return false;
      // GV04: 空曲库或尚无治理覆盖记录时，严禁提前打上“已完成”永久标记，防止后续导入旧数据时错失纠偏
      if (rawTracks.length === 0 || overlays.size === 0) {
        return false;
      }

      const BAD_ARTIST_RE = /^(?:公演音源|古典|古典乐|古典樂|纯音乐|純音樂|track\s*\d+)$/iu;
      const EXPLICIT_MANDO_TITLE_RE = /国语|國語|普通话|普通話|\bmandarin\b/iu;
      const EXPLICIT_CANTO_TITLE_RE = /粤语|粵語|\bcantonese\b/iu;
      const VOCAL_POP_ROOT_RE = /(?:^|\/)(?:华语|華語|国语|國語|粤语|粵語|日韩|日韓)(?:\/|$)/iu;
      const CLASSICAL_CUE_RE = /古典|交响|交響|协奏|協奏|奏鸣|奏鳴|室内乐|室內樂|歌剧|歌劇|巴洛克|大提琴|小提琴|钢琴独奏|鋼琴獨奏|\bclassical\b|\bsymphony\b|\bconcerto\b|\bsonata\b|\bphilharmonic\b|\borchestra\b/iu;
      const allowedSubsByPrimary = new Map<string, ReadonlySet<string>>(
        GENRE_TAXONOMY.map(g => [g.code, new Set(g.subGenres.map(s => s.code))]),
      );

      const patches: Parameters<LibraryGovernanceStore['applyOverlayBatch']>[0]['patches'][number][] = [];
      const cueAssetIds = new Set<string>();
      for (const rt of rawTracks) {
        if (rt.isCueSegment) cueAssetIds.add(rt.assetId);
      }
      const wholeDirWholeCounts = new Map<string, number>();
      const wholeDirNonWholeCounts = new Map<string, number>();
      for (const rt of rawTracks) {
        if (overlappedRootIds.has(rt.rootId) || rt.isCueSegment) continue;
        const dirKey = `${rt.rootId}\0${getRelativeDir(rt.relative)}`;
        const rtOv = overlays.get(rt.trackId);
        const isWhole = cueAssetIds.has(rt.assetId) || rtOv?.role === 'whole_disc_master';
        if (isWhole) {
          wholeDirWholeCounts.set(dirKey, (wholeDirWholeCounts.get(dirKey) ?? 0) + 1);
        } else {
          wholeDirNonWholeCounts.set(dirKey, (wholeDirNonWholeCounts.get(dirKey) ?? 0) + 1);
        }
      }
      for (const t of rawTracks) {
        if (overlappedRootIds.has(t.rootId)) continue;
        const ov = overlays.get(t.trackId);
        if (!ov || ov.role === 'sacd_iso_master') continue;
        const isManual = ov.genreSource === 'manual' || ov.ruleSource === 'manual' || ov.ruleSource === 'manual-edit' || ov.ruleSource === 'manual-genre-batch';
        if (isManual) continue;

        // 0. 释放「盘上 0 分轨却被旧阈值误标为 whole_disc_master」的整轨（如双整轨 WAV、0 分轨目录）
        if (ov.role === 'whole_disc_master') {
          if (ov.ruleSource === 'cue-coexists-with-splits' && t.rootPath) {
            const dirKey = `${t.rootId}\0${getRelativeDir(t.relative)}`;
            const indexedNonWhole = wholeDirNonWholeCounts.get(dirKey) ?? 0;
            if (indexedNonWhole === 0) {
              const wholeInDir = Math.max(1, wholeDirWholeCounts.get(dirKey) ?? 1);
              const dirFull = path.dirname(path.join(t.rootPath, t.relative));
              const diskTotal = this.diskAudioCountCache.get(dirFull)
                ?? (wholeDirWholeCounts.size <= SYNC_DISK_PROBE_DIR_LIMIT ? countDiskAudioFilesInDir(dirFull, this.diskAudioCountCache) : undefined);
              if (diskTotal !== undefined && diskTotal <= wholeInDir) {
                patches.push({
                  trackId: t.trackId,
                  role: 'playable_track',
                  confidence: 0.96,
                  ruleSource: 'hygiene-v7111',
                });
              }
            }
          }
          continue;
        }

        const rootLabel = rootsById.get(t.rootId)?.label ?? '';
        const effTitle = ov.title ?? t.rawTitle ?? '';
        const effAlbum = ov.album ?? t.rawAlbum ?? '';
        let effArtist = ov.canonicalArtist ?? ov.artist ?? t.rawArtist ?? '';

        const patch: Parameters<LibraryGovernanceStore['applyOverlayBatch']>[0]['patches'][number] = {
          trackId: t.trackId,
          confidence: 0.92,
          ruleSource: 'hygiene-v7111',
        };
        let dirty = false;

        // 1. 纠偏误填艺人（公演音源 / Track N / 古典），仅针对原始扫描原本缺艺人的记录
        const ovArtistCandidate = (ov.canonicalArtist ?? ov.artist ?? '').trim();
        if (!t.rawArtist && ovArtistCandidate && BAD_ARTIST_RE.test(ovArtistCandidate)) {
          const reinferred = inferMissingTrackMetadata({
            rootLabel,
            rootPath: t.rootPath,
            relativePath: t.relative,
            currentTitle: effTitle || undefined,
            currentArtist: undefined,
            currentAlbum: effAlbum || undefined,
            currentYear: ov.year ?? t.rawYear,
          });
          if (reinferred?.artist && !BAD_ARTIST_RE.test(reinferred.artist)) {
            const canon = aliasByKey.get(normalizeArtistAliasKey(reinferred.artist))?.canonicalName ?? reinferred.artist;
            patch.artist = reinferred.artist;
            patch.canonicalArtist = canon;
            effArtist = canon;
          } else {
            patch.artist = null;
            patch.canonicalArtist = null;
            effArtist = '';
          }
          dirty = true;
        }

        // 2. 纠偏标题明写「国语/普通话/Mandarin」却被标为粤语的记录
        if (ov.language === 'zh-yue' && EXPLICIT_MANDO_TITLE_RE.test(effTitle) && !EXPLICIT_CANTO_TITLE_RE.test(effTitle)) {
          patch.language = 'zh-cmn';
          dirty = true;
        }

        // 3. 精准纠偏 live/ost 词边界误标（仅当新词边界先验不再判 soundtrack_stage 时）或 华语/日韩库 V1 声学误归古典（legacy_remap -> classical）
        let needLiveOstRecheck = false;
        if (ov.primaryGenre === 'soundtrack_stage' && ov.genreSource === 'dir_prior') {
          const recheckedPrior = inferDualAxisPriorFromPath({
            rootLabel,
            relativePath: t.relative,
            title: effTitle,
            artist: effArtist,
            album: effAlbum,
          });
          needLiveOstRecheck = recheckedPrior?.primaryGenre !== 'soundtrack_stage';
        }
        const needLegacyClassicalRecheck =
          ov.primaryGenre === 'classical'
          && ov.genreSource === 'legacy_remap'
          && VOCAL_POP_ROOT_RE.test(`${rootLabel}/${t.relative}`)
          && !CLASSICAL_CUE_RE.test(`${rootLabel} ${t.relative} ${effAlbum} ${effArtist}`);

        if (needLiveOstRecheck || needLegacyClassicalRecheck) {
          const acousticHit = needLegacyClassicalRecheck ? null : this.lookupAcousticGenreHint(t.trackId, t.relative);
          const next = classifyTrackDualAxis({
            trackId: t.trackId,
            rootLabel,
            relativePath: t.relative,
            title: effTitle,
            artist: effArtist,
            album: effAlbum,
            ...(t.rawGenres?.length ? { embeddedGenres: t.rawGenres } : {}),
            ...(acousticHit ? {
              acousticPrimaryGenre: acousticHit.primaryGenre,
              acousticSubGenres: acousticHit.subGenres,
              acousticConfidence: acousticHit.confidence,
            } : {}),
          });
          if (next?.primaryGenre && next.primaryGenre !== ov.primaryGenre) {
            patch.primaryGenre = next.primaryGenre;
            patch.subGenres = next.subGenres;
            patch.genreConfidence = next.confidence;
            patch.genreSource = next.source;
            if (next.language && !patch.language && next.language !== 'instrumental') {
              patch.language = next.language;
            }
            dirty = true;
          } else if (!next?.primaryGenre) {
            patch.primaryGenre = null;
            patch.subGenres = null;
            patch.genreConfidence = null;
            patch.genreSource = null;
            dirty = true;
          }
        }

        // 4. 纠偏主/子流派跨大类错配与非规范子流派编码
        const LEGACY_SUB_REMAP: Record<string, string> = {
          smooth_contemporary_jazz: 'smooth_jazz',
          lofi_chillhop: 'downtempo_triphop',
          indie_alternative: 'alt_indie_rock',
          world_ethnic: 'latin_world',
          singer_songwriter: 'contemporary_folk',
        };
        const finalPrimary = patch.primaryGenre === null ? undefined : (patch.primaryGenre ?? ov.primaryGenre);
        const currentSubs = patch.subGenres === null ? undefined : (patch.subGenres ?? ov.subGenres);
        if (finalPrimary && currentSubs && currentSubs.length > 0) {
          const allowed = allowedSubsByPrimary.get(finalPrimary);
          if (allowed) {
            const remapped: string[] = [];
            for (const sg of currentSubs) {
              const canon = LEGACY_SUB_REMAP[sg] ?? sg;
              if (allowed.has(canon) && !remapped.includes(canon)) {
                remapped.push(canon);
              }
            }
            const changed = remapped.length !== currentSubs.length || remapped.some((v, idx) => v !== currentSubs[idx]);
            if (changed) {
              patch.subGenres = remapped;
              dirty = true;
            }
          }
        }

        if (dirty) {
          patches.push(patch);
        }
      }

      if (patches.length > 0) {
        this.store.applyOverlayBatch({
          action: 'hygiene-v7111',
          title: `Mousa 7.1.11 精准数据纠偏（误填艺人 / 词边界 / 语种 / 华语误入古典 · ${patches.length} 条）`,
          patches,
        });
        this.onGovernanceMutated?.();
      }
      this.store.setSetting('metadata_hygiene_v7111_done', '1');
      return patches.length > 0;
    } catch {
      return false;
    }
  }

  /**
   * Audit #06: Read controlled source-write policy from `collection.v1.sqlite` (`SOURCE_WRITES_V1`).
   * Strictly fail-closed (`false`) when unconfigured, missing, or disabled.
   */
  isSourceWriteEnabled(): boolean {
    if (this.isSourceWriteEnabledOverride) {
      return Boolean(this.isSourceWriteEnabledOverride());
    }
    return this.withReadOnlyDb(this.collectionDbPath, false, (db) => {
      try {
        const rows = db
          .prepare(`SELECT request FROM local_catalog_ledger WHERE operation = ? ORDER BY rowid ASC`)
          .all(SOURCE_WRITES_OPERATION) as Array<{ request: string }>;
        let enabled = false;
        for (const row of rows) {
          const ev = safeJson<{
            kind?: string;
            command?: string;
            policy?: { enabled?: unknown } | null;
          }>(row.request, {});
          if (
            ev.kind === 'receipt' &&
            ev.command === 'localSourceWrites.setPolicy' &&
            ev.policy &&
            typeof ev.policy.enabled === 'boolean'
          ) {
            enabled = ev.policy.enabled;
          } else if (ev.kind === 'policy-quiet' && ev.policy && typeof ev.policy.enabled === 'boolean') {
            enabled = ev.policy.enabled;
          }
        }
        return enabled;
      } catch {
        return false;
      }
    });
  }

  private assertSourceWriteAllowed(actionLabel: string): void {
    if (!this.isSourceWriteEnabled()) {
      throw new LibraryGovernanceError(
        'INVENTORY_CONFLICT',
        `受控源目录写入当前已关闭（${actionLabel}）：请先在「设置 → 高级 → 资料整理 → 音乐文件写入 → 允许修改源文件」开启受控写回授权后再操作。`,
      );
    }
  }

  private getControlledWriteJournalPath(): string {
    return path.join(this.sourceWriteControlDir, 'governance-write-journal.jsonl');
  }

  private async appendControlledWriteJournal(entry: ControlledSourceWriteJournalEntry): Promise<void> {
    await fsp.mkdir(this.sourceWriteControlDir, { recursive: true, mode: 0o700 });
    await fsp.appendFile(this.getControlledWriteJournalPath(), `${JSON.stringify(entry)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  /**
   * Audit #06: Controlled source-file write with mandatory policy gate, pre-write backup + SHA-256 verify,
   * append-only recovery journal, atomic fsync+rename, and post-write read-back verification with auto-rollback.
   */
  private async writeControlledSourceFile(
    destPath: string,
    payload: Buffer | string,
    kind: 'artwork' | 'lyrics' | 'cue',
    actionLabel: string,
  ): Promise<{ journalId: string; backupPath: string | null; sha256: string }> {
    this.assertSourceWriteAllowed(actionLabel);
    const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
    const afterSha256 = sha256Hex(buf);
    const journalId = randomUUID();
    const backupsDir = path.join(this.sourceWriteControlDir, 'backups');
    await fsp.mkdir(backupsDir, { recursive: true, mode: 0o700 });

    let beforeSha256: string | null = null;
    let backupPath: string | null = null;
    if (fs.existsSync(destPath)) {
      const beforeBuf = await fsp.readFile(destPath);
      beforeSha256 = sha256Hex(beforeBuf);
      const safeName = path.basename(destPath).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]+/gu, '_');
      backupPath = path.join(backupsDir, `${Date.now()}-${beforeSha256.slice(0, 12)}-${safeName}`);
      await fsp.writeFile(backupPath, beforeBuf, { mode: 0o600 });
      const verifyBackup = await fsp.readFile(backupPath);
      if (sha256Hex(verifyBackup) !== beforeSha256) {
        await fsp.unlink(backupPath).catch(() => undefined);
        throw new Error('受控源写入中断：原件备份校验失败，已中止覆盖');
      }
    }

    await this.appendControlledWriteJournal({
      id: journalId,
      timestamp: new Date().toISOString(),
      phase: 'intent',
      kind,
      destPath,
      beforeSha256,
      afterSha256,
      backupPath,
    });

    const tmpPath = `${destPath}.mousa-tmp-${Date.now()}-${process.pid}`;
    try {
      const fh = await fsp.open(tmpPath, 'w');
      try {
        await fh.writeFile(buf);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await fsp.rename(tmpPath, destPath);
      // Mandatory post-write read-back SHA-256 verification
      const readBack = await fsp.readFile(destPath);
      const actualSha = sha256Hex(readBack);
      if (actualSha !== afterSha256) {
        throw new Error(`受控源写入回读校验失败（expected=${afterSha256.slice(0, 12)}, actual=${actualSha.slice(0, 12)}）`);
      }
    } catch (err) {
      await fsp.unlink(tmpPath).catch(() => undefined);
      // Automatic rollback from backup if target was touched
      try {
        if (backupPath && fs.existsSync(backupPath)) {
          const restoreBuf = await fsp.readFile(backupPath);
          const restoreTmp = `${destPath}.mousa-rollback-${Date.now()}`;
          await fsp.writeFile(restoreTmp, restoreBuf);
          await fsp.rename(restoreTmp, destPath);
        } else if (beforeSha256 === null && fs.existsSync(destPath)) {
          await fsp.unlink(destPath);
        }
      } catch {
        // best-effort rollback
      }
      await this.appendControlledWriteJournal({
        id: journalId,
        timestamp: new Date().toISOString(),
        phase: 'rolled_back',
        kind,
        destPath,
        beforeSha256,
        afterSha256,
        backupPath,
        error: err instanceof Error ? err.message : String(err),
      }).catch(() => undefined);
      throw err;
    }

    await this.appendControlledWriteJournal({
      id: journalId,
      timestamp: new Date().toISOString(),
      phase: 'committed',
      kind,
      destPath,
      beforeSha256,
      afterSha256,
      backupPath,
    });
    return { journalId, backupPath, sha256: afterSha256 };
  }

  /**
   * Audit #06: Read recovery journal entries for controlled governance source writes.
   */
  listControlledSourceWriteJournal(): ControlledSourceWriteJournalEntry[] {
    const journalPath = this.getControlledWriteJournalPath();
    if (!fs.existsSync(journalPath)) return [];
    const lines = fs.readFileSync(journalPath, 'utf8').split('\n').filter(Boolean);
    const out: ControlledSourceWriteJournalEntry[] = [];
    for (const line of lines) {
      const parsed = safeJson<ControlledSourceWriteJournalEntry | null>(line, null);
      if (parsed && typeof parsed.id === 'string' && typeof parsed.destPath === 'string') {
        out.push(parsed);
      }
    }
    return out;
  }

  private assertPathWithinAuthorizedRoot(destPath: string, actionLabel: string): void {
    const resolvedDest = path.resolve(destPath);
    const canonicalDest = (() => {
      try {
        if (fs.existsSync(resolvedDest)) return fs.realpathSync(resolvedDest);
        const parent = path.dirname(resolvedDest);
        if (fs.existsSync(parent)) return path.join(fs.realpathSync(parent), path.basename(resolvedDest));
      } catch {
        // fall back to resolvedDest
      }
      return resolvedDest;
    })();
    const authorizedRoots: string[] = [];
    if (this.collectionDbPath && fs.existsSync(this.collectionDbPath)) {
      this.withReadOnlyDb(this.collectionDbPath, undefined, (db) => {
        try {
          const rows = db.prepare(`SELECT data FROM source_roots`).all() as Array<{ data: string }>;
          for (const row of rows) {
            const sr = safeJson<{ path?: string; authorized?: boolean }>(row.data, {});
            if (sr.authorized === false) continue;
            if (typeof sr.path === 'string' && sr.path.trim()) {
              authorizedRoots.push(path.resolve(sr.path.trim()));
            }
          }
        } catch {
          // 最小测试库无 source_roots 表时留空，下面回退检查快照根
        }
      });
    }
    if (authorizedRoots.length === 0) {
      for (const root of this.getSnapshot(false).rootsById.values()) {
        if (root.path) authorizedRoots.push(path.resolve(root.path));
      }
    }
    const isWithin = (target: string, root: string): boolean => {
      const rel = path.relative(root, target);
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    };
    const matched = authorizedRoots.some((root) => {
      if (isWithin(resolvedDest, root)) return true;
      try {
        if (fs.existsSync(root)) {
          return isWithin(canonicalDest, fs.realpathSync(root));
        }
      } catch {
        // ignore
      }
      return false;
    });
    if (!matched) {
      throw new Error(`目标路径不在已授权本地曲库根目录内（${actionLabel}）：${destPath}`);
    }
  }

  /**
   * Audit #06 / D06: Conflict-safe restore of a previous controlled governance source write.
   * Refuses to overwrite external edits, requires active write policy + authorized root,
   * refuses duplicate restore, verifies backup + current target SHA-256, and never records
   * success unless the restore actually executed and read-back verified.
   */
  async restoreControlledSourceWriteBackup(journalId: string): Promise<{
    restored: boolean;
    conflict?: boolean;
    reason?: 'ALREADY_RESTORED' | 'EXTERNAL_MODIFICATION' | 'TARGET_MISSING';
    destPath: string;
  }> {
    this.assertSourceWriteAllowed('恢复受控源写入备份');
    const entries = this.listControlledSourceWriteJournal();
    const committed = [...entries].reverse().find((e) => e.id === journalId && e.phase === 'committed');
    if (!committed) {
      throw new Error(`未找到可恢复的受控写入日志记录：${journalId}`);
    }
    if (committed.quarantine) throw new Error('本次原件保存在隔离区，请按对应 manifest.csv 核对后恢复');
    this.assertPathWithinAuthorizedRoot(committed.destPath, '恢复受控源写入备份');

    // Audit D06: Reject duplicate restore of an already-restored journal entry!
    if (entries.some((e) => e.id === journalId && e.phase === 'restored')) {
      return {
        restored: false,
        conflict: true,
        reason: 'ALREADY_RESTORED',
        destPath: committed.destPath,
      };
    }

    // Audit D06: Verify target still matches our post-write SHA-256 BEFORE touching disk!
    // If externally modified or deleted since Mousa's write, return conflict and preserve BOTH sides untouched.
    if (!fs.existsSync(committed.destPath)) {
      return {
        restored: false,
        conflict: true,
        reason: 'TARGET_MISSING',
        destPath: committed.destPath,
      };
    }
    const currentBuf = await fsp.readFile(committed.destPath);
    if (sha256Hex(currentBuf) !== committed.afterSha256) {
      return {
        restored: false,
        conflict: true,
        reason: 'EXTERNAL_MODIFICATION',
        destPath: committed.destPath,
      };
    }

    if (committed.backupPath && committed.beforeSha256) {
      if (!fs.existsSync(committed.backupPath)) {
        throw new Error(`原件备份文件已缺失：${committed.backupPath}`);
      }
      const backupBuf = await fsp.readFile(committed.backupPath);
      if (sha256Hex(backupBuf) !== committed.beforeSha256) {
        throw new Error('原件备份文件校验和异常，已拒绝恢复');
      }
      const tmpRestore = `${committed.destPath}.mousa-restore-${Date.now()}-${process.pid}`;
      const fh = await fsp.open(tmpRestore, 'w');
      try {
        await fh.writeFile(backupBuf);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await fsp.rename(tmpRestore, committed.destPath);
      const verified = await fsp.readFile(committed.destPath);
      if (sha256Hex(verified) !== committed.beforeSha256) {
        throw new Error('恢复回读校验失败');
      }
    } else if (committed.beforeSha256 === null) {
      await fsp.unlink(committed.destPath);
    } else {
      throw new Error('受控写入日志缺少原件备份校验信息，已拒绝恢复');
    }

    await this.appendControlledWriteJournal({
      id: journalId,
      timestamp: new Date().toISOString(),
      phase: 'restored',
      kind: committed.kind,
      destPath: committed.destPath,
      beforeSha256: committed.beforeSha256,
      afterSha256: committed.afterSha256,
      backupPath: committed.backupPath,
    });
    this.invalidate();
    this.onGovernanceMutated?.();
    return { restored: true, conflict: false, destPath: committed.destPath };
  }

  /**
   * Audit #06: Pure-DB album artwork storage inside Mousa's own app-data directory.
   * Zero bytes are written to the user's music folder when controlled source writes are disabled.
   */
  private async saveDbOnlyAlbumCover(imageBuf: Buffer, ext: '.jpg' | '.png'): Promise<string> {
    const dbCoversDir = path.join(this.sourceWriteControlDir, 'db-covers');
    await fsp.mkdir(dbCoversDir, { recursive: true, mode: 0o700 });
    const hash = sha256Hex(imageBuf);
    const destPath = path.join(dbCoversDir, `${hash}${ext}`);
    if (!fs.existsSync(destPath)) {
      const tmpPath = `${destPath}.tmp-${Date.now()}-${process.pid}`;
      await fsp.writeFile(tmpPath, imageBuf, { mode: 0o600 });
      await fsp.rename(tmpPath, destPath);
    }
    return destPath;
  }

  invalidate(): void {
    this.cachedSnapshot = null;
    this.cachedRecognitionCatalog = null;
    this.recognitionCatalogGen += 1;
  }

  private automaticRecognition?: AutomaticRecognition;
  private idleTimer?: NodeJS.Timeout;
  private idleJob: Promise<void> | undefined;
  private lastBackgroundMutatedAt = 0;

  /** 后台自动补词/补图/响度回填高频写入时不每 10 秒清空全库推荐缓存；最多每 15 分钟温和刷新一次。 */
  private notifyBackgroundGovernanceMutated(): void {
    this.invalidate();
    const now = Date.now();
    if (now - this.lastBackgroundMutatedAt >= 15 * 60 * 1000) {
      this.lastBackgroundMutatedAt = now;
      this.onGovernanceMutated?.();
    }
  }

  private startIdleBackfill(dataset:string, busy:()=>boolean, audio?:IdleLoudness):void {
    const work=new IdleBackfill(this.collectionDbPath,dataset,this.store,()=>{
      this.notifyBackgroundGovernanceMutated();
    },audio);
    const blocked=()=>this.genreClosed || busy() || !this.automaticProcessingEnabled();
    const run=async()=>{
      let delay=10_000;
      try {
        if(blocked()) return;
        await this.prepareGenreBrowser(true);
        const view=this.genreProjection;
        if(!view || blocked() || view.revision!==this.genreStamp()) return;
        this.refreshEditedDirectories(view);
        delay=await work.step(view,()=>{
          try {return blocked() || this.genreProjection!==view || this.genreStamp()!==view.revision;}
          catch {return true;}
        });
      } catch {
        // 库切换或短时读锁时保留进度，稍后重新验证。
        delay=30_000;
      } finally { if(!this.genreClosed) schedule(delay); }
    };
    const schedule=(delay:number)=>{
      this.idleTimer=setTimeout(()=>{this.idleJob=run();},delay);
      this.idleTimer.unref();
    };
    schedule(20_000);
  }
  interruptRecognitionForPlayback(): void { this.automaticRecognition?.yieldToPlayback(); }
  startRecognition(datasetId: string, busy: () => boolean, batchActive?: () => boolean, audio?:IdleLoudness): void {
    this.playbackBusy = busy;
    if (!this.genreWarmTimer && this.store.dbPath!==':memory:' && this.collectionDbPath && !this.genreClosed) {
      // 让首屏和播放先行。未启用联网识别也能本地预建。
      this.genreWarmTimer=setTimeout(()=>{
        void this.prepareGenreBrowser(true).catch(()=>{ /* 访问时重试，绝不发布半成品 */ });
      },1800);
      this.genreWarmTimer.unref();
    }
    if (this.automaticRecognition || !this.collectionDbPath || this.store.dbPath === ':memory:'
      || !/^[a-zA-Z0-9_-]{1,128}$/u.test(datasetId) || this.store.getSetting('recognition_enabled') === '0') return;
    const root = path.dirname(this.collectionDbPath);
    // 联网按本机授权开启。变更只交给资料库现有的可撤回批次和私有封面/歌词存储。
    const online = fs.existsSync(path.join(root,'recognition-online.enabled'));
    this.automaticRecognition = new AutomaticRecognition({
      database:this.collectionDbPath,store:this.store,online,busy:() => busy() || !!batchActive?.(),lyrics:this.lyricsResolver,lyricsTasks:this.lyricsTasks,
      artistDatabase:path.join(root,'artist-search',datasetId,'catalog.sqlite'),
      changed:() => { this.notifyBackgroundGovernanceMutated(); },
      privateLyricsSaved: trackId => this.notePrivateLyrics(trackId),
      covers:active => {
        if (this.artworkBatchStatus.state==='running' || busy() || !this.automaticProcessingEnabled()) return false;
        // 索引换代时等空闲预建完成，禁止回退到同步的全库健康报告。
        if (!this.genreProjection || this.genreProjection.revision!==this.genreStamp()) {
          void this.prepareGenreBrowser(true).catch(()=>undefined);
          return false;
        }
        this.startArtworkBatch({bucket:'missing-artwork',overwriteExisting:false,privateOnly:true,active,localOnly:!online});
        return true;
      },
    });
    this.startIdleBackfill(datasetId,()=>busy() || !!batchActive?.(),audio);
    this.automaticRecognition.start();
  }

  async shutdown(): Promise<void> {
    this.genreClosed=true;
    if(this.idleTimer) clearTimeout(this.idleTimer);
    if (this.genreWarmTimer) clearTimeout(this.genreWarmTimer);
    this.forgetGenreEdits?.();
    this.genreProjection=undefined;
    const stoppingRecognition = this.automaticRecognition?.close();
    await this.idleJob;
    this.durationJobAbort = true;
    this.artworkBatchAbort = true;
    this.lyricsBatchAbort = true;
    this.lyricsBatchStop?.abort();
    this.cueSplitAbortController?.abort();
    this.genreEnrichAbort?.abort();
    this.sacdExtractAbort?.abort();
    this.activeRecognitionJobId = 0;
    this.releaseRecognitionAbort?.abort();
    const pending = [
      this.preparingGenres,
      stoppingRecognition,
      this.durationJobPromise,
      this.cueSplitJobPromise,
      this.artworkBatchPromise,
      this.lyricsBatchPromise,
      this.genreEnrichPromise,
      this.sacdExtractPromise,
      this.releaseRecognitionPromise,
      this.lrcWarmPromise,
      this.snapshotDiskWarmPromise,
      this.snapshotBuildPromise,
    ].filter(Boolean);
    if (pending.length > 0) {
      await Promise.allSettled(pending);
    }
  }

  /**
   * 轻量按 rootId 读取根目录元信息：绝不在批量补图/补词循环中触发 10 万首全库快照重建！
   */
  private getRootByIdFast(rootId: string): RawRoot | undefined {
    const fromFast = this.lastKnownRootsById.get(rootId) ?? this.cachedSnapshot?.rootsById.get(rootId);
    if (fromFast) return fromFast;
    let found: RawRoot | undefined;
    this.withReadOnlyDb(this.collectionDbPath, undefined, db => {
      try {
        const row = db.prepare(`
          SELECT lcr.id AS root_id, lcr.source_root_id, lcr.data AS lcr_data, sr.data AS sr_data
          FROM local_catalog_roots lcr
          JOIN source_roots sr ON sr.id = lcr.source_root_id
          WHERE lcr.id = ?
        `).get(rootId) as { root_id: string; source_root_id: string; lcr_data: string; sr_data: string } | undefined;
        if (!row) return;
        const sr = safeJson<{ path?: string; label?: string; authorized?:boolean }>(row.sr_data, {});
        if (sr.authorized===false || libraryBindings(db).get(rootId)===false) return;
        const lcr = safeJson<{ label?: string }>(row.lcr_data, {});
        const rootPath = typeof sr.path === 'string' ? sr.path.replace(/\/+$/u, '') : '';
        const label = (typeof lcr.label === 'string' && lcr.label.trim())
          || (typeof sr.label === 'string' && sr.label.trim())
          || path.basename(rootPath)
          || row.root_id;
        found = { rootId: row.root_id, sourceRootId: row.source_root_id, label, path: rootPath };
        this.lastKnownRootsById.set(rootId, found);
      } catch {
        // ignore minimal test DBs without source_roots
      }
    });
    return found ?? this.getSnapshot(false).rootsById.get(rootId);
  }

  private withReadOnlyDb<T>(dbPath: string, fallback: T, fn: (db: DatabaseSync) => T): T {
    if (!dbPath || !fs.existsSync(dbPath)) return fallback;
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 1000;');
      return fn(db);
    } catch {
      return fallback;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  private catalogueRoots(db:DatabaseSync, bindings:Map<string,boolean>) {
      const rawRoots: RawRoot[]=[];
      // 已停用入口只从当前视图排除，库记录和历史保留。
      try {
        const rootRows = db.prepare(`
          SELECT lcr.id AS root_id, lcr.source_root_id, lcr.data AS lcr_data, sr.data AS sr_data
          FROM local_catalog_roots lcr
          JOIN source_roots sr ON sr.id = lcr.source_root_id
        `).all() as Array<{ root_id: string; source_root_id: string; lcr_data: string; sr_data: string }>;
        for (const row of rootRows) {
          if (bindings.get(row.root_id) === false) continue;
          const sr = safeJson<{ path?: string; label?: string; authorized?:boolean }>(row.sr_data, {});
          if (sr.authorized===false) {bindings.set(row.root_id,false);continue;}
          const lcr = safeJson<{ label?: string; role?:string }>(row.lcr_data, {});
          const rootPath = typeof sr.path === 'string' ? sr.path.replace(/\/+$/u, '') : '';
          const label = (typeof lcr.label === 'string' && lcr.label.trim())
            || (typeof sr.label === 'string' && sr.label.trim())
            || path.basename(rootPath)
            || row.root_id;
          rawRoots.push({
            automatic: bindings.get(row.root_id)===true && sr.authorized===true && lcr.role==='library' && path.isAbsolute(rootPath),
            rootId: row.root_id,
            sourceRootId: row.source_root_id,
            label,
            path: rootPath,
          });
        }
      } catch {
        // 最小测试库可能无 source_roots 表
      }

      // 检测重叠嵌套子根（例如 华语/Beyond 嵌套在 华语 下）
      for (const child of rawRoots) {
        if (!child.path) continue;
        for (const parent of rawRoots) {
          if (parent.rootId === child.rootId || !parent.path) continue;
          if (child.path.startsWith(`${parent.path}/`)) {
            if (!child.overlappedByPath || parent.path.length < child.overlappedByPath.length) {
              child.overlappedByRootId = parent.rootId;
              child.overlappedByPath = parent.path;
            }
          }
        }
      }

      const rootById = new Map(rawRoots.map(r => [r.rootId, r]));

      return rootById;
  }

  private *catalogueTracks(db:DatabaseSync, bindings:Map<string,boolean>,
    evidence:ReturnType<typeof loadFileEvidence>, rootById:ReadonlyMap<string,RawRoot>, scope?: ScanScope):Generator<RawTrack> {
      // 全量曲目
      const assetCols = db.prepare(`PRAGMA table_info(local_catalog_assets)`).all() as Array<{ name: string }>;
      const hasAssetSha256 = assetCols.some((c) => c.name === 'sha256');
      const trackRows = db.prepare(`
        SELECT t.id, t.asset_id, t.data AS track_data, a.root_id, a.relative,
               ${hasAssetSha256 ? 'a.sha256 AS asset_sha256,' : 'NULL AS asset_sha256,'}
               a.data AS asset_data,
               o.data AS obs_data, o.rowid AS obs_id, ov.data AS override_data
        FROM local_catalog_tracks t
        JOIN local_catalog_assets a ON a.id = t.asset_id
        LEFT JOIN local_catalog_observations o ON o.rowid = (
          SELECT MAX(last.rowid) FROM local_catalog_observations last WHERE last.track_id = t.id
        )
        LEFT JOIN local_catalog_overrides ov ON ov.track_id = t.id
        ${scope ? 'WHERE t.id IN (SELECT value FROM json_each(?))' : ''}
      `).iterate(...(scope ? [JSON.stringify([...scope.neighbors])] : [])) as Iterable<{
        id: string;
        asset_id: string;
        track_data: string;
        root_id: string;
        relative: string;
        asset_sha256: string | null;
        asset_data: string | null;
        obs_data: string | null;
        obs_id: number | null;
        override_data: string | null;
      }>;

      const suppressedIds = this.store.getSuppressedTrackIds();
      for (const r of trackRows) {
        if (bindings.get(r.root_id) === false) continue;
        if (suppressedIds.has(r.id)) continue;
        const trackJson = safeJson<{ segment?: unknown }>(r.track_data, {});
        const assetJson = safeJson<{ size?: unknown; mtimeMs?: unknown; fileRevision?: string }>(r.asset_data, {});
        const obsJson = safeJson<{ fields?: Record<string, unknown> }>(r.obs_data, {});
        const ovJson = safeJson<{ fields?: Record<string, { action?: string; value?: string }> }>(r.override_data, {});
        const fields = obsJson.fields ?? {};
        const pick = (key: string): string | undefined => {
          const ov = ovJson.fields?.[key];
          if (ov?.action === 'set' && typeof ov.value === 'string') return ov.value.trim() || undefined;
          if (ov?.action === 'clear') return undefined;
          const v = fields[key];
          return typeof v === 'string' ? v.trim() || undefined : undefined;
        };

        const rawArtists = Array.isArray(fields.artists)
          ? fields.artists.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
          : [];
        const rawArtist = rawArtists[0] ?? pick('artist') ?? pick('albumArtist');
        const rawTitle = pick('title');
        const rawAlbum = pick('album');
        const yearStr = pick('year') ?? (typeof fields.year === 'number' && Number.isFinite(fields.year) ? String(Math.round(fields.year)) : undefined);
        const yearNum = yearStr ? Number.parseInt(yearStr.slice(0, 4), 10) : NaN;
        const rawYear = Number.isSafeInteger(yearNum) && yearNum >= 1900 && yearNum <= 2100 ? yearNum : undefined;
        const durRaw = fields.durationMs ?? fields.duration_ms;
        const rawDurationMs = typeof durRaw === 'number' && Number.isFinite(durRaw) && durRaw > 0
          ? Math.round(durRaw)
          : undefined;
        const rawGenresList: string[] = [];
        if (Array.isArray(fields.genres)) {
          for (const g of fields.genres) {
            if (typeof g === 'string' && g.trim()) rawGenresList.push(g.trim());
          }
        }
        const fileEvidence = evidenceFor(evidence, r.id, r.asset_id, assetJson.fileRevision);
        if (!rawGenresList.length && !fields.genre && fileEvidence) rawGenresList.push(...fileEvidence.genres);
        const singleGenre = pick('genre');
        if (singleGenre && !rawGenresList.includes(singleGenre)) rawGenresList.push(singleGenre);

        const root = rootById.get(r.root_id);
        const dirRel = getRelativeDir(r.relative);
        const isCueSegment = trackJson.segment !== null && trackJson.segment !== undefined;
        const bounds = isCueSegment ? extractTrackSegmentBounds(trackJson.segment) : {};
        const segSuffix =
          isCueSegment && (bounds.startMs !== undefined || bounds.endMs !== undefined)
            ? `@${bounds.startMs ?? 0}-${bounds.endMs ?? 0}`
            : '';
        const normRel = r.relative.normalize('NFC');
        const baseSig =
          typeof r.asset_sha256 === 'string' && r.asset_sha256.length > 0
            ? r.asset_sha256
            : typeof assetJson.size === 'number' && typeof assetJson.mtimeMs === 'number'
              ? `${assetJson.size}:${Math.trunc(assetJson.mtimeMs)}`
              : undefined;

        const obsEvidenceSig = this.computeTrackObsEvidenceSig(fields, ovJson.fields);

        yield {
          trackId: r.id,
          ...(r.override_data ? {hasOverride:true} : {}),
          assetId: r.asset_id,
          rootId: r.root_id,
          rootPath: root?.path ?? '',
          rootLabel: root?.label ?? r.root_id,
          relative: r.relative,
          portableKey: `${normRel}${segSuffix}`,
          dirKey: `${r.root_id}\0${dirRel}`,
          audioFormat: inferFormat(r.relative),
          isCueSegment,
          ...(bounds.startMs !== undefined ? { segmentStartMs: bounds.startMs } : {}),
          ...(bounds.endMs !== undefined ? { segmentEndMs: bounds.endMs } : {}),
          ...(baseSig ? { fileSignature: `${baseSig}${segSuffix}` } : {}),
          ...(rawTitle ? { rawTitle } : {}),
          ...(rawArtist ? { rawArtist } : {}),
          ...(rawAlbum ? { rawAlbum } : {}),
          ...(rawYear !== undefined ? { rawYear } : {}),
          ...(rawDurationMs !== undefined ? { rawDurationMs } : {}),
          obsEvidenceSig,
          ...(fileEvidence?.style && !r.override_data && !isCueSegment &&
              fileEvidence.style.root===r.root_id && fileEvidence.style.relative===r.relative &&
              fileEvidence.style.observation===r.obs_id ? {support:fileEvidence.style} : {}),
          ...(fileEvidence?.embeddedLyrics ? {embeddedLyrics:true} : {}),
          ...(fileEvidence?.embeddedArt ? {embeddedArt:true} : {}),
          ...(rawGenresList.length > 0 ? { rawGenres: rawGenresList } : {}),
        };
      }

  }

  private decorateCachedSnapshot(snapshot: GovernanceSnapshot): GovernanceSnapshot {
    const recSummary = this.store.getRecognitionSummaryCounts();
    return {
      ...snapshot,
      health: {
        ...snapshot.health,
        suppressedTracksCount: this.store.getSuppressedTrackIds().size,
        sourceWriteEnabled: this.isSourceWriteEnabled(),
        recognitionSummary: {
          exactEdition: recSummary.counts.exact_edition,
          releaseGroup: recSummary.counts.release_group,
          localCurated: recSummary.counts.local_curated,
          conflictPending: recSummary.counts.conflict_pending,
          unmatched: recSummary.counts.unmatched,
          independentLocal: recSummary.counts.independent_local,
          retryPending: recSummary.retryPending,
        },
        lyricsLrcScanPendingDirs: this.lrcWarmRemainingDirs,
        durationJob: { ...this.durationJobStatus },
        releaseRecognitionJob: this.getReleaseRecognitionStatus(),
        artworkBatchJob: { ...this.artworkBatchStatus },
        lyricsBatchJob: { ...this.lyricsBatchStatus },
        genreEnrichJob: { ...this.genreEnrichStatus },
        sacdExtractJob: this.getSacdExtractStatus(),
        recentBatches: this.store.listBatches(15),
      },
    };
  }

  private getSnapshot(forceRefresh = false, scope?: ScanScope): GovernanceSnapshot {
    const now = Date.now();
    if (!scope && !forceRefresh && this.cachedSnapshot && now - this.cachedSnapshot.computedAt < SNAPSHOT_TTL_MS) {
      return this.decorateCachedSnapshot(this.cachedSnapshot);
    }
    const iter = this.buildSnapshotSteps(forceRefresh, scope);
    for (;;) {
      const step = iter.next();
      if (step.done) return step.value;
    }
  }

  /**
   * 协同时间片异步构建全库治理快照：每 ~10ms 主动让出 Node/libuv 事件循环（每 4 片使用 setTimeout(0)
   * 确保 timers 与 I/O poll 完整执行），彻底杜绝 15 万首曲库快照重建卡死主事件循环、饿死 Roon 10 秒心跳；
   * 同时具备单飞合并（防重复 350MB 分配）与播放期 stale-while-revalidate 护栏。
   */
  private async getSnapshotAsync(forceRefresh = false, scope?: ScanScope): Promise<GovernanceSnapshot> {
    const now = Date.now();
    if (!scope && !forceRefresh && this.cachedSnapshot) {
      if (now - this.cachedSnapshot.computedAt < SNAPSHOT_TTL_MS || this.playbackBusy()) {
        return this.decorateCachedSnapshot(this.cachedSnapshot);
      }
    }
    if (!scope && !forceRefresh && this.snapshotBuildPromise) {
      return this.decorateCachedSnapshot(await this.snapshotBuildPromise);
    }
    const run = async (): Promise<GovernanceSnapshot> => {
      const iter = this.buildSnapshotSteps(forceRefresh, scope);
      let sliceCount = 0;
      try {
        for (;;) {
          if (this.genreClosed && this.cachedSnapshot && !scope) {
            return this.decorateCachedSnapshot(this.cachedSnapshot);
          }
          const sliceDeadline = performance.now() + SNAPSHOT_ASYNC_SLICE_MS;
          for (;;) {
            const step = iter.next();
            if (step.done) return step.value;
            if (performance.now() >= sliceDeadline) break;
          }
          sliceCount += 1;
          if (sliceCount % 4 === 0) {
            await new Promise<void>(resolve => setTimeout(resolve, 0));
          } else {
            await new Promise<void>(resolve => setImmediate(resolve));
          }
        }
      } finally {
        try { iter.return(undefined as unknown as GovernanceSnapshot); } catch { /* ignore */ }
      }
    };
    if (scope) {
      return run();
    }
    const flight = run();
    this.snapshotBuildPromise = flight;
    try {
      return await flight;
    } finally {
      if (this.snapshotBuildPromise === flight) {
        this.snapshotBuildPromise = null;
      }
    }
  }

  async ensureSnapshotAsync(forceRefresh = false): Promise<void> {
    await this.getSnapshotAsync(forceRefresh);
  }

  private *buildSnapshotSteps(forceRefresh = false, scope?: ScanScope): Generator<void, GovernanceSnapshot> {
    const now = Date.now();

    // 重要：绝不在 forceRefresh 时清空已持久化的 NAS .lrc 目录索引（用户 NAS 可能有 6 万+ 真实 .lrc）；
    // 小曲库（<= 64 目录）下方会自动同步刷新，大 NAS 曲库只增量补扫未缓存目录！

    let overlays: Map<string, TrackGovernanceOverlayRecord>;
    if (scope?.neighbors) {
      overlays = this.store.getAllOverlays(scope.neighbors);
    } else {
      overlays = new Map<string, TrackGovernanceOverlayRecord>();
      for (const [k, v] of this.store.overlayEntries()) {
        overlays.set(k, v);
        if (overlays.size % 512 === 0) yield;
      }
    }
    yield;
    const durations = this.store.getAllDurations(scope?.neighborAssets);
    yield;
    const artworkOverrides = this.store.getAllArtworkOverrides();
    const primaryEditions = this.store.getAllPrimaryEditions();
    const aliasRules = this.store.listArtistAliases();
    const aliasByKey = new Map<string, LibraryGovernanceArtistAliasRule>();
    for (const r of aliasRules) {
      aliasByKey.set(r.aliasKey, r);
    }

    // 1. 从只读 collection.v1.sqlite 读取根目录、音轨、CUE 引用、被拒文件
    const rawRoots: RawRoot[] = [];
    const rawTracks: RawTrack[] = [];
    const cueAssetTrackCounts = new Map<string, number>();
    const failedCueByDir = new Map<string, { relative: string; failureCode: string }>();
    const rejectedIssues: LibraryGovernanceIssueItem[] = [];
    const rejectedByReason: Record<string, number> = {};

    if (this.collectionDbPath && fs.existsSync(this.collectionDbPath)) {
      let db: DatabaseSync | undefined;
      try {
        db = new DatabaseSync(this.collectionDbPath, { readOnly: true });
        db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 500;');
        const bindings = libraryBindings(db);
        yield;
        const evidence = yield* readEvidencePages(this.store.dbPath, scope?.neighbors);
        yield;
        const rootById = this.catalogueRoots(db, bindings);
        rawRoots.push(...rootById.values());

        // CUE 引用的 asset_id 及单张快照内被几首 CUE 曲目指向（>= 2 说明是整轨镜像，避免重扫叠加误判分轨 CUE）
        try {
          const cueRows = db.prepare(`
            SELECT asset_id, MAX(cnt) AS cnt
            FROM (
              SELECT snapshot_id, asset_id, COUNT(*) AS cnt
              FROM local_cue_tracks
              GROUP BY snapshot_id, asset_id
            )
            GROUP BY asset_id
          `).all() as Array<{ asset_id: string; cnt: number }>;
          for (const cr of cueRows) {
            cueAssetTrackCounts.set(cr.asset_id, Number(cr.cnt) || 0);
          }
        } catch {
          // local_cue_tracks 不存在时跳过
        }
        yield;

        // 捕获被原严格扫描器拒收的 .cue（outcome = 'rejected'，排除已成功解析为 'accepted' 的单曲 CUE）
        try {
          const failedRows = db.prepare(`
            SELECT library_root_id, relative, json_extract(data, '$.item.failureCode') AS failure_code
            FROM local_cue_sources
            WHERE json_extract(data, '$.item.outcome') = 'rejected'
            ORDER BY rowid ASC
          `).all() as Array<{ library_root_id: string; relative: string; failure_code: string | null }>;
          for (const fr of failedRows) {
            const dirKey = `${fr.library_root_id}\0${getRelativeDir(fr.relative)}`;
            failedCueByDir.set(dirKey, {
              relative: fr.relative,
              failureCode: fr.failure_code || 'CUE_FAILED',
            });
          }
        } catch {
          // local_cue_sources 不存在时跳过
        }
        yield;

        for (const track of this.catalogueTracks(db, bindings, evidence, rootById, scope)) {
          rawTracks.push(track);
          if (rawTracks.length % 256 === 0) yield;
        }
        yield;

        if (!scope) {
          // 扫描被拒文件（解析真实的 failureCode 如 PARSE_FAILED / UNSUPPORTED）
          try {
            const rejRows = db.prepare(`
              SELECT library_root_id, relative, data
              FROM local_scan_file_state
              WHERE json_extract(data, '$.outcome') = 'rejected'
            `).all() as Array<{ library_root_id: string; relative: string; data: string }>;
            for (const rr of rejRows) {
              const d = safeJson<{ failureCode?: string; code?: string; reason?: string; message?: string }>(rr.data, {});
              const code = d.failureCode || d.code || d.reason || 'REJECTED';
              const friendlyDetail = d.message || (
                code === 'PARSE_FAILED'
                  ? '音频容器头或内嵌标签损坏，原扫描器无法解析（点击 Finder 检查原文件）'
                  : code === 'UNSUPPORTED'
                    ? '扫描器暂不支持该文件封装或编码格式（点击 Finder 检查原文件）'
                    : code === 'BUDGET_EXCEEDED'
                      ? '单文件内嵌标签或封面体积超出扫描器安全预算（点击 Finder 检查原文件）'
                      : code === 'CATALOG_FIELD_INVALID_ALBUM' || code === 'CATALOG_FIELD_INVALID_TITLE'
                        ? '原文件内嵌专辑名/曲名含非法控制字符或 URL 链接，被扫描器安全拦截（点击 Finder 检查原文件）'
                        : undefined
              );
              rejectedByReason[code] = (rejectedByReason[code] ?? 0) + 1;
              rejectedIssues.push({
                id: `rej:${rr.library_root_id}:${rr.relative}`,
                bucket: 'rejected-files',
                rootId: rr.library_root_id,
                relativePath: rr.relative,
                audioFormat: inferFormat(rr.relative),
                reason: code,
                ...(friendlyDetail ? { detail: friendlyDetail } : {}),
              });
            }
          } catch {
            // 表不存在时忽略
          }
        }
      } catch {
        // 与 withReadOnlyDb 保持一致的只读容错
      } finally {
        try { db?.close(); } catch { /* ignore */ }
      }
    }
    yield;

    if (scope && !rawTracks.length) {
      const suppressedIds = this.store.getSuppressedTrackIds();
      const allSuppressed = scope.tracks.size > 0 && [...scope.tracks].every((id) => suppressedIds.has(id));
      if (!allSuppressed) throw new Error('本批曲目已变更或目录不可用');
    }
    const rootsById = new Map(rawRoots.map(r => [r.rootId, r]));
    this.lastKnownRootsById = new Map(rootsById);
    const overlappedRootIds = new Set(rawRoots.filter(r => Boolean(r.overlappedByRootId)).map(r => r.rootId));

    // Mousa 7.1.11 一次性可撤回精准纠偏：修复历史规则遗留的 614 误填艺人、28 国/粤冲突、
    // 309 live/ost 词边界误标、15 主/子流派错配与华语库 V1 声学误归古典（全量写入独立治理批次，支持一键撤回）
    if (!scope && this.runMetadataHygienePassV7111IfNeeded(rawTracks, overlays, rootsById, overlappedRootIds, aliasByKey)) {
      overlays = this.store.getAllOverlays();
    }

    // 统计各根目录曲目数、格式分布、目录内音频数与同目录兄弟共识
    const rootTrackCounts = new Map<string, number>();
    const formats: Record<string, number> = {};
    const dirFileCount = new Map<string, number>();
    const activeUnitDirKeys = new Set<string>();
    const dirWholeDiscCount = new Map<string, number>();
    const dirArtists = new Map<string, Map<string, number>>();
    const dirAlbums = new Map<string, Map<string, number>>();
    const dirYears = new Map<string, Map<number, number>>();
    const trackById = new Map<string, RawTrack>();

    let pass1Count = 0;
    for (const t of rawTracks) {
      if (++pass1Count % 512 === 0) yield;
      trackById.set(t.trackId, t);
      rootTrackCounts.set(t.rootId, (rootTrackCounts.get(t.rootId) ?? 0) + 1);
      if (overlappedRootIds.has(t.rootId)) continue;

      formats[t.audioFormat] = (formats[t.audioFormat] ?? 0) + 1;
      if (!t.isCueSegment) {
        dirFileCount.set(t.dirKey, (dirFileCount.get(t.dirKey) ?? 0) + 1);
        activeUnitDirKeys.add(t.dirKey);
        const { albumDir } = normalizeAlbumDir(t.relative);
        activeUnitDirKeys.add(`${t.rootId}\0${albumDir}`);
        const cueTracks = cueAssetTrackCounts.get(t.assetId) ?? 0;
        if (cueTracks >= 2) {
          dirWholeDiscCount.set(t.dirKey, (dirWholeDiscCount.get(t.dirKey) ?? 0) + 1);
        }
      }

      const ov = overlays.get(t.trackId);
      const effArtist = ov?.canonicalArtist ?? ov?.artist ?? t.rawArtist;
      const effAlbum = ov?.album ?? t.rawAlbum;
      const effYear = ov?.year ?? t.rawYear;

      if (effArtist && !repairMojibake(effArtist)) {
        let m = dirArtists.get(t.dirKey);
        if (!m) { m = new Map(); dirArtists.set(t.dirKey, m); }
        m.set(effArtist, (m.get(effArtist) ?? 0) + 1);
      }
      if (effAlbum && !repairMojibake(effAlbum)) {
        let m = dirAlbums.get(t.dirKey);
        if (!m) { m = new Map(); dirAlbums.set(t.dirKey, m); }
        m.set(effAlbum, (m.get(effAlbum) ?? 0) + 1);
      }
      if (effYear !== undefined) {
        let m = dirYears.get(t.dirKey);
        if (!m) { m = new Map(); dirYears.set(t.dirKey, m); }
        m.set(effYear, (m.get(effYear) ?? 0) + 1);
      }
    }

    const rootSummaries: LibraryGovernanceRootSummary[] = rawRoots.map(r => ({
      rootId: r.rootId,
      sourceRootId: r.sourceRootId,
      label: r.label,
      path: r.path,
      trackCount: rootTrackCounts.get(r.rootId) ?? 0,
      ...(r.overlappedByRootId ? { overlappedByRootId: r.overlappedByRootId } : {}),
      ...(r.overlappedByPath ? { overlappedByPath: r.overlappedByPath } : {}),
    }));

    const overlappingRootIssues: LibraryGovernanceIssueItem[] = rootSummaries
      .filter(r => Boolean(r.overlappedByRootId))
      .map(r => ({
        id: `root:${r.rootId}`,
        bucket: 'overlapping-roots',
        rootId: r.rootId,
        relativePath: r.path,
        title: r.label,
        reason: `嵌套在父目录「${r.overlappedByPath}」内，造成 ${r.trackCount.toLocaleString()} 首重复登记`,
        detail: `仅从曲库目录配置中安全移除重复子根，绝不删除磁盘上的任何音频文件`,
      }));
    const overlappingDuplicateTracks = rootSummaries
      .filter(r => Boolean(r.overlappedByRootId))
      .reduce((acc, r) => acc + r.trackCount, 0);

    // 初始化桶与待应用补丁
    const buckets: Record<LibraryGovernanceBucket, LibraryGovernanceIssueItem[]> = {
      'overlapping-roots': overlappingRootIssues,
      'whole-disc-with-splits': [],
      'standalone-whole-disc': [],
      'uncued-whole-disc': [],
      mojibake: [],
      'artist-aliases': [],
      'missing-metadata': [],
      'generic-track-names': [],
      'edition-badges': [],
      'multi-editions': [],
      'missing-artwork': [],
      'low-res-artwork': [],
      'non-square-artwork': [],
      'missing-lyrics': [],
      'unclassified-genre': [],
      'sacd-iso-masters': [],
      'rejected-files': rejectedIssues,
    };

    const pendingWholeDiscPatches: GovernanceSnapshot['pendingWholeDiscPatches'] = [];
    const pendingMojibakePatches: GovernanceSnapshot['pendingMojibakePatches'] = [];
    const pendingArtistPatches: GovernanceSnapshot['pendingArtistPatches'] = [];
    const pendingMissingMetaPatches: GovernanceSnapshot['pendingMissingMetaPatches'] = [];
    const pendingEditionPatches: GovernanceSnapshot['pendingEditionPatches'] = [];
    const pendingGenrePatches: GovernanceSnapshot['pendingGenrePatches'] = [];
    const durationTargets: GovernanceSnapshot['durationTargets'] = [];
    const rescuedCuePathByTrackId = new Map<string, string>();
    const genericDirMap = new Map<string, {
      rootId: string;
      relativeDir: string;
      artist?: string;
      album?: string;
      audioFormat: string;
      count: number;
      sampleNames: string[];
    }>();
    const editionDirAgg = new Map<string, {
      rootId: string;
      relativeDir: string;
      artistCounts: Map<string, number>;
      albumCounts: Map<string, number>;
      editionCounts: Map<string, number>;
      formatCounts: Map<string, number>;
      trackCount: number;
    }>();
    const mountedRootCache = new Map<string, boolean>();
    const isRootMounted = (rootPath: string): boolean => {
      if (!rootPath) return false;
      const hit = mountedRootCache.get(rootPath);
      if (hit !== undefined) return hit;
      const exists = fs.existsSync(rootPath);
      mountedRootCache.set(rootPath, exists);
      return exists;
    };
    const lrcCheckableTracks: Array<{
      track: RawTrack;
      title: string;
      artist: string;
      album: string;
      durationMs?: number;
    }> = [];

    let totalPrimaryTracks = 0;
    let effectivePlayableTracks = 0;
    let wholeDiscWithSplitsTotal = 0;
    let wholeDiscMarkedCount = 0;
    let standaloneWholeDiscCount = 0;
    let rescuedCueCount = 0;
    let uncuedWholeDiscCount = 0;
    let mojibakeFixedCount = 0;
    let artistAliasAppliedCount = 0;
    let editionTaggedCount = 0;
    let missingTitleCount = 0;
    let missingArtistCount = 0;
    let missingAlbumCount = 0;
    let missingYearCount = 0;
    let lyricsExcludedInstrumentalCount = 0;
    const INSTRUMENTAL_ROOT_RE = /(?:^|\/)(?:古典|classical|纯音乐|純音樂|instrumental)(?:\/|$)/iu;
    const INSTRUMENTAL_TITLE_RE = /\binstrumental\b|伴奏|纯音乐|純音樂|カラオケ|karaoke|(?:\b|\s)(?:overture|symphony|concerto|sonata|quartet|prelude|interlude)\b/iu;
    let durationResolvedCount = 0;
    let durationMissingCount = 0;
    let durationUnresolvedCount = 0;
    const seenDurationAsset = new Set<string>();
    // 小库（<= 64 目录，如单元测试/小曲库）允许同步探测盘面；大 NAS 曲库严禁在播放/Roon 主事件循环同步读 SMB，
    // 全部交由异步后台预热并向正在播放的音频让行，彻底杜绝事件循环卡死触发 Roon 10 秒心跳断连。
    const allowSyncDiskProbe = !scope && dirFileCount.size <= SYNC_DISK_PROBE_DIR_LIMIT;
    const pendingCueProbes = new Set<string>();
    const pendingDirAudioProbes = new Set<string>();
    const pendingSingleFileStats = new Map<string, string>();

    let pass2Count = 0;
    for (const t of rawTracks) {
      if (++pass2Count % 256 === 0) yield;
      if (overlappedRootIds.has(t.rootId)) continue;
      totalPrimaryTracks += 1;

      const ov: TrackGovernanceOverlayRecord | undefined = overlays.get(t.trackId);
      const cueTrackCount = cueAssetTrackCounts.get(t.assetId) ?? 0;
      const totalInDir = dirFileCount.get(t.dirKey) ?? 1;
      const wholeCountInDir = dirWholeDiscCount.get(t.dirKey) ?? 0;
      const splitSiblings = Math.max(0, totalInDir - wholeCountInDir);
      const role: LibraryGovernanceTrackRole = ov?.role ?? 'playable_track';

      const failedCue = failedCueByDir.get(t.dirKey);
      const baseNameLower = path.basename(t.relative, path.extname(t.relative)).toLowerCase();
      const failedCueStemLower = failedCue
        ? path.basename(failedCue.relative, path.extname(failedCue.relative)).toLowerCase()
        : '';
      const looksLikeCdImageName = /^(?:cdimage|image|disc\s*\d+|cd\s*\d+)$/iu.test(baseNameLower);
      const failedCueFullPath = failedCue && t.rootPath ? path.join(t.rootPath, failedCue.relative) : '';
      let failedCueHasMulti = false;
      if (!t.isCueSegment && cueTrackCount < 2 && Boolean(failedCue)
        && (totalInDir === 1 || looksLikeCdImageName || (failedCueStemLower.length > 0 && baseNameLower === failedCueStemLower))
        && totalInDir < 2 && failedCueFullPath.length > 0) {
        const cachedCue = this.failedCueMultiTrackCache.get(failedCueFullPath);
        if (cachedCue !== undefined) {
          failedCueHasMulti = cachedCue;
        } else if (allowSyncDiskProbe) {
          failedCueHasMulti = cueFileHasMultipleTracksSync(failedCueFullPath);
          this.failedCueMultiTrackCache.set(failedCueFullPath, failedCueHasMulti);
        } else {
          pendingCueProbes.add(failedCueFullPath);
        }
      }
      const isRescuedFailedCueWholeDisc = !t.isCueSegment && cueTrackCount < 2 && Boolean(failedCue)
        && (totalInDir === 1 || looksLikeCdImageName || (failedCueStemLower.length > 0 && baseNameLower === failedCueStemLower))
        && (totalInDir >= 2 || failedCueHasMulti);
      const isWholeDiscImage = (!t.isCueSegment && cueTrackCount >= 2) || isRescuedFailedCueWholeDisc;

      if (isWholeDiscImage) {
        if (isRescuedFailedCueWholeDisc && failedCue) {
          rescuedCueCount += 1;
          rescuedCuePathByTrackId.set(t.trackId, failedCue.relative);
        }
        const effectiveSplits = isRescuedFailedCueWholeDisc
          ? Math.max(0, totalInDir - Math.max(1, wholeCountInDir))
          : splitSiblings;
        // 严格扣除同目录所有整轨母带文件数，避免「2 份整轨 WAV、0 分轨」（如杨曼莉）被误判为已有分轨；
        // 且要求盘上分轨数达到 CUE 轨数下限（至少 2 首）才按刚分轨待重扫处理
        let diskAudioCount = 0;
        if (effectiveSplits < 2 && t.rootPath) {
          const dirFull = path.dirname(path.join(t.rootPath, t.relative));
          const cachedCount = this.diskAudioCountCache.get(dirFull);
          if (cachedCount !== undefined) {
            diskAudioCount = cachedCount;
          } else if (allowSyncDiskProbe) {
            diskAudioCount = countDiskAudioFilesInDir(dirFull, this.diskAudioCountCache);
          } else {
            pendingDirAudioProbes.add(dirFull);
          }
        }
        const diskNonWholeCount = Math.max(0, diskAudioCount - Math.max(1, wholeCountInDir));
        const expectedMinSplits = cueTrackCount >= 2 ? cueTrackCount : 2;
        const alreadySplitOrMastered =
          effectiveSplits >= 2
          || diskNonWholeCount >= expectedMinSplits
          || role === 'whole_disc_master';
        if (alreadySplitOrMastered) {
          wholeDiscWithSplitsTotal += 1;
          const isMarked = role === 'whole_disc_master';
          if (isMarked) wholeDiscMarkedCount += 1;
          else {
            pendingWholeDiscPatches.push({
              trackId: t.trackId,
              role: 'whole_disc_master',
              confidence: 0.99,
              ruleSource: isRescuedFailedCueWholeDisc ? 'failed-cue-coexists-with-splits' : 'cue-coexists-with-splits',
            });
          }
          const effArtist = ov?.canonicalArtist ?? ov?.artist ?? t.rawArtist;
          const effAlbum = ov?.album ?? t.rawAlbum;
          const splitStatusDetail = cueTrackCount >= 2 && effectiveSplits < cueTrackCount
            ? `已保留母带 · 已入库分轨 ${effectiveSplits}/${cueTrackCount} 首${diskNonWholeCount > effectiveSplits ? `（盘上共 ${diskNonWholeCount} 个分轨文件，部分待重扫或被拒收）` : '（建议核查分轨是否齐全）'}`
            : `已保留母带 · 已入库分轨 ${effectiveSplits} 首${diskNonWholeCount > effectiveSplits ? `（盘上 ${diskNonWholeCount} 个）` : ''}`;
          buckets['whole-disc-with-splits'].push({
            id: `wd:${t.trackId}`,
            bucket: 'whole-disc-with-splits',
            trackId: t.trackId,
            rootId: t.rootId,
            relativePath: t.relative,
            audioFormat: t.audioFormat,
            title: ov?.title ?? t.rawTitle ?? path.basename(t.relative),
            ...(effArtist ? { artist: effArtist } : {}),
            ...(effAlbum ? { album: effAlbum } : {}),
            role,
            applied: isMarked,
            confidence: 0.99,
            reason: ov?.ruleSource === 'cue-split-mark-master' || ov?.ruleSource === 'virtual-cue-split-master'
              ? `已完成无损分轨，原整轨已保护为录音母带`
              : isRescuedFailedCueWholeDisc
                ? `已宽容救活失败 CUE（${failedCue?.failureCode}），保留原整轨供录音模块`
                : `CUE 指向 ${cueTrackCount} 首，保留原整轨供录音模块使用`,
            detail: splitStatusDetail,
          });
        } else {
          standaloneWholeDiscCount += 1;
          const effArtist = ov?.canonicalArtist ?? ov?.artist ?? t.rawArtist;
          const effAlbum = ov?.album ?? t.rawAlbum;
          buckets['standalone-whole-disc'].push({
            id: `swd:${t.trackId}`,
            bucket: 'standalone-whole-disc',
            trackId: t.trackId,
            rootId: t.rootId,
            relativePath: t.relative,
            audioFormat: t.audioFormat,
            title: ov?.title ?? t.rawTitle ?? path.basename(t.relative),
            ...(effArtist ? { artist: effArtist } : {}),
            ...(effAlbum ? { album: effAlbum } : {}),
            role,
            applied: false,
            confidence: 0.95,
            reason: isRescuedFailedCueWholeDisc
              ? `已宽容救活失败 CUE（${failedCue?.failureCode}），支持自动重绑并无损分轨`
              : `独立整轨专辑（CUE 含 ${cueTrackCount} 首），支持无损分轨并标记为录音母带`,
          });
        }
      } else if (!scope && !t.isCueSegment && totalInDir === 1 && !failedCue && t.rootPath) {
        // 检测彻底无 .cue 文件的疑似大体积整轨（排除已带 01/02 曲号前缀的普通大体积单曲）
        const cachedDurVal = durations.get(t.assetId)?.durationMs;
        const cachedDurMs = (cachedDurVal !== undefined && cachedDurVal > 0 ? cachedDurVal : undefined) ?? t.rawDurationMs;
        let fileSizeBytes = this.singleFileSizeCache.get(t.assetId);
        if (fileSizeBytes === undefined) {
          const fullPath = path.join(t.rootPath, t.relative);
          if (allowSyncDiskProbe) {
            try {
              fileSizeBytes = fs.statSync(fullPath).size;
            } catch {
              fileSizeBytes = -1;
            }
            this.singleFileSizeCache.set(t.assetId, fileSizeBytes);
          } else {
            pendingSingleFileStats.set(t.assetId, fullPath);
            fileSizeBytes = -1;
          }
        }
        const looksLikeNumberedSingle = NUMBERED_SINGLE_TRACK_RE.test(baseNameLower)
          && !looksLikeCdImageName
          && !/整轨/u.test(baseNameLower)
          && (cachedDurMs === undefined || cachedDurMs < 25 * 60 * 1000);
        const isLargeWholeDisc = !looksLikeNumberedSingle && (
          (cachedDurMs !== undefined && cachedDurMs >= 14 * 60 * 1000)
          || fileSizeBytes >= 150 * 1024 * 1024
          || looksLikeCdImageName
        );
        if (isLargeWholeDisc && role !== 'whole_disc_master') {
          uncuedWholeDiscCount += 1;
          const effArtist = ov?.canonicalArtist ?? ov?.artist ?? t.rawArtist;
          const effAlbum = ov?.album ?? t.rawAlbum;
          const sizeMb = fileSizeBytes > 0 ? Math.round(fileSizeBytes / (1024 * 1024)) : 0;
          buckets['uncued-whole-disc'].push({
            id: `ucwd:${t.trackId}`,
            bucket: 'uncued-whole-disc',
            trackId: t.trackId,
            rootId: t.rootId,
            relativePath: t.relative,
            audioFormat: t.audioFormat,
            title: ov?.title ?? t.rawTitle ?? path.basename(t.relative),
            ...(effArtist ? { artist: effArtist } : {}),
            ...(effAlbum ? { album: effAlbum } : {}),
            role,
            applied: false,
            confidence: 0.9,
            reason: `无 CUE 疑似整轨${sizeMb > 0 ? `（${sizeMb} MB）` : ''}；支持联网曲目表 + 静音谷底生成虚拟 CUE 分轨，或保留为录音母带`,
          });
        }
      }

      if (role === 'whole_disc_master') {
        // 已归类为整轨母带：不计入日常单曲的缺失元数据/推荐噪音
        continue;
      }
      effectivePlayableTracks += 1;

      const curTitle = ov?.title ?? t.rawTitle;
      const curArtist = ov?.canonicalArtist ?? ov?.artist ?? t.rawArtist;
      const curAlbum = ov?.album ?? t.rawAlbum;
      const curYear = ov?.year ?? t.rawYear;

      // 统计时长（原库或 duration_cache；durationMs < 0 为已扫描且文件头损坏的哨兵，不再重复挂起扫头）
      const durCached: DurationCacheRecord | undefined = durations.get(t.assetId);
      const hasDuration = (t.rawDurationMs !== undefined && t.rawDurationMs > 0)
        || (durCached !== undefined && durCached.durationMs > 0);
      const isCheckedUnreadable = !hasDuration && durCached !== undefined && durCached.durationMs < 0;
      if (hasDuration) {
        durationResolvedCount += 1;
      } else if (isCheckedUnreadable) {
        durationUnresolvedCount += 1;
      } else {
        durationMissingCount += 1;
        if (!t.isCueSegment && t.rootPath && !seenDurationAsset.has(t.assetId)) {
          seenDurationAsset.add(t.assetId);
          durationTargets.push({
            assetId: t.assetId,
            relative: t.relative,
            fullPath: path.join(t.rootPath, t.relative),
          });
        }
      }

      // 乱码检测（含对历史 mojibake-repair 批次的自动复校：纠正旧版把日文假名落到 Big5 或英文间隔点误改的记录）
      if (ov?.ruleSource === 'mojibake-repair') {
        const reTitle = repairMojibake(t.rawTitle);
        const reArtist = repairMojibake(t.rawArtist);
        const reAlbum = repairMojibake(t.rawAlbum);
        const expectedTitle = reTitle ? reTitle.repaired : t.rawTitle;
        const expectedArtist = reArtist ? reArtist.repaired : t.rawArtist;
        const expectedAlbum = reAlbum ? reAlbum.repaired : t.rawAlbum;
        const titleNeedsFix = ov.title !== undefined && expectedTitle !== undefined && ov.title !== expectedTitle;
        const artistNeedsFix = ov.artist !== undefined && expectedArtist !== undefined && ov.artist !== expectedArtist;
        const albumNeedsFix = ov.album !== undefined && expectedAlbum !== undefined && ov.album !== expectedAlbum;

        if (titleNeedsFix || artistNeedsFix || albumNeedsFix) {
          pendingMojibakePatches.push({
            trackId: t.trackId,
            ...(titleNeedsFix ? { title: expectedTitle } : {}),
            ...(artistNeedsFix ? { artist: expectedArtist } : {}),
            ...(albumNeedsFix ? { album: expectedAlbum } : {}),
            confidence: 0.99,
            ruleSource: 'mojibake-repair',
          });
          buckets.mojibake.push({
            id: `moji-recal:${t.trackId}`,
            bucket: 'mojibake',
            trackId: t.trackId,
            rootId: t.rootId,
            relativePath: t.relative,
            audioFormat: t.audioFormat,
            ...(ov.title ? { title: ov.title } : {}),
            ...(ov.artist ? { artist: ov.artist } : {}),
            ...(ov.album ? { album: ov.album } : {}),
            ...(titleNeedsFix ? { proposedTitle: expectedTitle } : {}),
            ...(artistNeedsFix ? { proposedArtist: expectedArtist } : {}),
            ...(albumNeedsFix ? { proposedAlbum: expectedAlbum } : {}),
            confidence: 0.99,
            reason: !reTitle && titleNeedsFix
              ? '复校历史乱码误判：英文间隔点误改，恢复原始干净标题'
              : '复校历史乱码：修正为准确的 GB18030 日文假名 / 中文还原',
          });
        } else {
          mojibakeFixedCount += 1;
        }
      } else {
        const repTitle = repairMojibake(curTitle);
        const repArtist = repairMojibake(curArtist);
        const repAlbum = repairMojibake(curAlbum);
        if (repTitle || repArtist || repAlbum) {
          const conf = Math.min(
            repTitle?.confidence ?? 1,
            repArtist?.confidence ?? 1,
            repAlbum?.confidence ?? 1,
          );
          const encodings = [...new Set([repTitle?.encoding, repArtist?.encoding, repAlbum?.encoding].filter(Boolean))].join('/');
          pendingMojibakePatches.push({
            trackId: t.trackId,
            ...(repTitle ? { title: repTitle.repaired } : {}),
            ...(repArtist ? { artist: repArtist.repaired } : {}),
            ...(repAlbum ? { album: repAlbum.repaired } : {}),
            confidence: conf,
            ruleSource: 'mojibake-repair',
          });
          buckets.mojibake.push({
            id: `moji:${t.trackId}`,
            bucket: 'mojibake',
            trackId: t.trackId,
            rootId: t.rootId,
            relativePath: t.relative,
            audioFormat: t.audioFormat,
            ...(curTitle ? { title: curTitle } : {}),
            ...(curArtist ? { artist: curArtist } : {}),
            ...(curAlbum ? { album: curAlbum } : {}),
            ...(repTitle ? { proposedTitle: repTitle.repaired } : {}),
            ...(repArtist ? { proposedArtist: repArtist.repaired } : {}),
            ...(repAlbum ? { proposedAlbum: repAlbum.repaired } : {}),
            confidence: conf,
            reason: `检测到 ${encodings.toUpperCase()} 编码按 Latin-1 误读，可无损还原`,
          });
        }
      }

      // 艺人名规范合并检测
      if (ov?.canonicalArtist) {
        artistAliasAppliedCount += 1;
      }
      if (curArtist) {
        const key = normalizeArtistAliasKey(curArtist);
        const rule = aliasByKey.get(key);
        if (rule && rule.canonicalName !== curArtist) {
          pendingArtistPatches.push({
            trackId: t.trackId,
            canonicalArtist: rule.canonicalName,
            confidence: 0.99,
            ruleSource: 'artist-alias',
          });
          buckets['artist-aliases'].push({
            id: `alias:${t.trackId}`,
            bucket: 'artist-aliases',
            trackId: t.trackId,
            rootId: t.rootId,
            relativePath: t.relative,
            audioFormat: t.audioFormat,
            ...(curTitle ? { title: curTitle } : {}),
            artist: curArtist,
            ...(curAlbum ? { album: curAlbum } : {}),
            proposedArtist: rule.canonicalName,
            confidence: 0.99,
            reason: `合并别名「${curArtist}」→「${rule.canonicalName}」（保留搜索别名）`,
          });
        }
      }

      // 缺失元数据检测 & 路径+同专辑共识推断（含对历史多碟盒装误把专辑目录当艺人的自动复校）
      const staleBoxArtist = ov?.ruleSource === 'path-sibling-infer'
        && typeof ov.artist === 'string'
        && (/[[\]【】《》]|\d{4}|\b\d*cd\b|\bwav\b|\bflac\b|\bdsd\b|\bsacd\b|\bdts\b/iu.test(ov.artist) || ov.artist.length > 20);

      if (!curTitle) missingTitleCount += 1;
      if (!curArtist || staleBoxArtist) missingArtistCount += 1;
      if (!curAlbum) missingAlbumCount += 1;
      if (curYear === undefined) missingYearCount += 1;

      if (!curTitle || !curArtist || !curAlbum || curYear === undefined || staleBoxArtist) {
        const consensusArtist = dirArtists.get(t.dirKey) ? mostCommonString(dirArtists.get(t.dirKey)!) : undefined;
        const consensusAlbum = dirAlbums.get(t.dirKey) ? mostCommonString(dirAlbums.get(t.dirKey)!) : undefined;
        const consensusYear = dirYears.get(t.dirKey) ? mostCommonNumber(dirYears.get(t.dirKey)!) : undefined;
        const inferred = inferMissingTrackMetadata({
          rootLabel: t.rootLabel,
          rootPath: t.rootPath,
          relativePath: t.relative,
          currentTitle: curTitle,
          currentArtist: staleBoxArtist ? undefined : curArtist,
          currentAlbum: curAlbum,
          currentYear: curYear,
          siblingConsensus: {
            artist: consensusArtist,
            album: consensusAlbum,
            year: consensusYear,
          },
        });
        if (inferred) {
          let finalProposedArtist = inferred.artist;
          if (finalProposedArtist) {
            const matchedRule = aliasByKey.get(normalizeArtistAliasKey(finalProposedArtist));
            if (matchedRule) finalProposedArtist = matchedRule.canonicalName;
          }
          // 若是历史盒装误判复校但新推断艺人相同则跳过
          if (!staleBoxArtist || (finalProposedArtist && finalProposedArtist !== ov?.artist)) {
            pendingMissingMetaPatches.push({
              trackId: t.trackId,
              ...(inferred.title ? { title: inferred.title } : {}),
              ...(finalProposedArtist ? { artist: finalProposedArtist } : {}),
              ...(inferred.album ? { album: inferred.album } : {}),
              ...(inferred.year !== undefined ? { year: inferred.year } : {}),
              ...(inferred.language ? { language: inferred.language } : {}),
              ...(inferred.region ? { region: inferred.region } : {}),
              ...(inferred.editionKind ? { editionKind: inferred.editionKind } : {}),
              ...(inferred.editionLabel ? { editionLabel: inferred.editionLabel } : {}),
              confidence: inferred.confidence,
              ruleSource: 'path-sibling-infer',
            });
            buckets['missing-metadata'].push({
              id: `meta:${t.trackId}`,
              bucket: 'missing-metadata',
              trackId: t.trackId,
              rootId: t.rootId,
              relativePath: t.relative,
              audioFormat: t.audioFormat,
              ...(curTitle ? { title: curTitle } : {}),
              ...(curArtist ? { artist: curArtist } : {}),
              ...(curAlbum ? { album: curAlbum } : {}),
              ...(curYear !== undefined ? { year: curYear } : {}),
              ...(inferred.title ? { proposedTitle: inferred.title } : {}),
              ...(finalProposedArtist ? { proposedArtist: finalProposedArtist } : {}),
              ...(inferred.album ? { proposedAlbum: inferred.album } : {}),
              ...(inferred.year !== undefined ? { proposedYear: inferred.year } : {}),
              ...(inferred.language ? { proposedLanguage: inferred.language } : {}),
              ...(inferred.region ? { proposedRegion: inferred.region } : {}),
              ...(inferred.editionKind ? { proposedEdition: inferred.editionKind } : {}),
              ...(inferred.editionLabel ? { proposedEditionLabel: inferred.editionLabel } : {}),
              confidence: inferred.confidence,
              reason: staleBoxArtist
                ? `复校历史多碟套装误判：将盒装目录名修正为顶层艺人「${finalProposedArtist}」`
                : inferred.reasons.join('、'),
            });
          }
        }
      }

      // Roon 风格发烧版本徽章检测（保留用户精细标注的香港首版/黑胶/K2HD/24-96/DSD等版本属性）
      const dirRel = getRelativeDir(t.relative);
      let effEditionLabel = ov?.editionLabel;
      if (ov?.editionLabel) {
        editionTaggedCount += 1;
      } else {
        const dirText = dirRel.replace(/\//gu, ' ');
        const extractedEd = extractAlbumAndEdition(`${dirText} ${curAlbum ?? ''}`, curArtist);
        if (extractedEd.editionLabel) {
          effEditionLabel = extractedEd.editionLabel;
          pendingEditionPatches.push({
            trackId: t.trackId,
            editionLabel: extractedEd.editionLabel,
            confidence: 0.97,
            ruleSource: 'edition-badge-extract',
          });
          buckets['edition-badges'].push({
            id: `ed:${t.trackId}`,
            bucket: 'edition-badges',
            trackId: t.trackId,
            rootId: t.rootId,
            relativePath: t.relative,
            audioFormat: t.audioFormat,
            ...(curTitle ? { title: curTitle } : {}),
            ...(curArtist ? { artist: curArtist } : {}),
            ...(curAlbum ? { album: curAlbum } : {}),
            proposedEditionLabel: extractedEd.editionLabel,
            confidence: 0.97,
            reason: `从文件夹/专辑名识别独立发烧版本徽章「${extractedEd.editionLabel}」（不改动原专辑名，用于展示与推荐优选）`,
          });
        }
      }

      // 无名音轨目录（Track 01 / 01.wav / Audio Track / 缺失曲名）汇总
      const isGenericName = !curTitle || GENERIC_TRACK_TITLE_RE.test(curTitle.trim());
      if (isGenericName && !t.isCueSegment && dirRel) {
        let g = genericDirMap.get(t.dirKey);
        if (!g) {
          g = {
            rootId: t.rootId,
            relativeDir: dirRel,
            ...(curArtist ? { artist: curArtist } : {}),
            ...(curAlbum ? { album: curAlbum } : {}),
            audioFormat: t.audioFormat,
            count: 0,
            sampleNames: [],
          };
          genericDirMap.set(t.dirKey, g);
        }
        g.count += 1;
        if (!g.artist && curArtist) g.artist = curArtist;
        if (!g.album && curAlbum) g.album = curAlbum;
        const sample = curTitle?.trim() || path.basename(t.relative);
        if (g.sampleNames.length < 4 && !g.sampleNames.includes(sample)) {
          g.sampleNames.push(sample);
        }
      }

      // 多版本发烧专辑目录聚合（多碟 CD1/CD2 合并归属于其父专辑目录，避免把同套装不同碟误判成不同版本）
      if (dirRel && !t.isCueSegment) {
        const lastSeg = path.basename(dirRel);
        const parentRel = dirRel.includes('/') ? dirRel.slice(0, dirRel.lastIndexOf('/')) : '';
        const editionRelDir = DISC_SUBFOLDER_RE.test(lastSeg) && parentRel ? parentRel : dirRel;
        const editionDirKey = `${t.rootId}\0${editionRelDir}`;
        let agg = editionDirAgg.get(editionDirKey);
        if (!agg) {
          agg = {
            rootId: t.rootId,
            relativeDir: editionRelDir,
            artistCounts: new Map(),
            albumCounts: new Map(),
            editionCounts: new Map(),
            formatCounts: new Map(),
            trackCount: 0,
          };
          editionDirAgg.set(editionDirKey, agg);
        }
        agg.trackCount += 1;
        agg.formatCounts.set(t.audioFormat, (agg.formatCounts.get(t.audioFormat) ?? 0) + 1);
        if (curArtist) {
          const canonArtist = aliasByKey.get(normalizeArtistAliasKey(curArtist))?.canonicalName ?? curArtist;
          agg.artistCounts.set(canonArtist, (agg.artistCounts.get(canonArtist) ?? 0) + 1);
        }
        if (curAlbum) {
          agg.albumCounts.set(curAlbum, (agg.albumCounts.get(curAlbum) ?? 0) + 1);
        }
        if (effEditionLabel) {
          agg.editionCounts.set(effEditionLabel, (agg.editionCounts.get(effEditionLabel) ?? 0) + 1);
        }
      }

      // 同步歌词补齐候选（仅纳入人声曲目：自动排除古典/纯器乐/伴奏曲目）
      if (!t.isCueSegment && !isGenericName && curTitle && t.rootPath && isRootMounted(t.rootPath)) {
        const isOperaVocal = Boolean(ov?.subGenres?.includes('opera_art_song'));
        const isInstrumentalTrack =
          ov?.language === 'instrumental'
          || (ov?.primaryGenre === 'classical' && !isOperaVocal)
          || (INSTRUMENTAL_ROOT_RE.test(t.rootLabel) && !isOperaVocal)
          || INSTRUMENTAL_TITLE_RE.test(curTitle);
        if (isInstrumentalTrack) {
          lyricsExcludedInstrumentalCount += 1;
        } else {
          const effDur = (durCached && durCached.durationMs > 0 ? durCached.durationMs : undefined) ?? t.rawDurationMs;
          lrcCheckableTracks.push({
            track: t,
            title: curTitle,
            artist: curArtist ?? '',
            album: curAlbum ?? '',
            ...(effDur !== undefined ? { durationMs: effDur } : {}),
          });
        }
      }
    }

    // 汇总「无名音轨目录（Track 01 对齐）」桶
    let genericTrackCount = 0;
    for (const [dirKey, g] of genericDirMap.entries()) {
      genericTrackCount += g.count;
      const consArtist = g.artist || (dirArtists.get(dirKey) ? mostCommonString(dirArtists.get(dirKey)!, 0.4) : undefined);
      const consAlbum = g.album || (dirAlbums.get(dirKey) ? mostCommonString(dirAlbums.get(dirKey)!, 0.4) : undefined) || path.basename(g.relativeDir);
      buckets['generic-track-names'].push({
        id: `gen:${dirKey}`,
        bucket: 'generic-track-names',
        rootId: g.rootId,
        relativePath: g.relativeDir,
        audioFormat: g.audioFormat,
        title: `${g.count} 首无名音轨（${g.sampleNames.join('、')}）`,
        ...(consArtist ? { artist: consArtist } : {}),
        ...(consAlbum ? { album: consAlbum } : {}),
        reason: `该目录含 ${g.count} 首未命名或泛化编号曲目（如 Track 01），支持一键按在线曲目表按时长对齐`,
        detail: g.sampleNames.join(' · '),
      });
    }
    buckets['generic-track-names'].sort((a, b) => a.relativePath.localeCompare(b.relativePath));

    // 汇总「多版本发烧专辑（Roon Versions）」分组与首选版本锁定
    const groupEditionsMap = new Map<string, {
      canonicalArtist: string;
      pureAlbum: string;
      editions: Array<{
        rootId: string;
        relativeDir: string;
        albumName: string;
        editionLabel?: string;
        primaryFormat: string;
        formats: string[];
        trackCount: number;
        baseScore: number;
      }>;
    }>();
    for (const agg of editionDirAgg.values()) {
      if (agg.trackCount === 0) continue;
      const canonicalArtist = mostCommonString(agg.artistCounts, 0.4) ?? '';
      const rawAlbumName = mostCommonString(agg.albumCounts, 0.4) ?? path.basename(agg.relativeDir);
      if (!canonicalArtist || !rawAlbumName) continue;
      const extracted = extractAlbumAndEdition(rawAlbumName, canonicalArtist);
      const dirExtracted = extractAlbumAndEdition(path.basename(agg.relativeDir), canonicalArtist);
      const pureAlbum = (extracted.pureAlbum || dirExtracted.pureAlbum || rawAlbumName)
        .replace(/^(?:19[5-9]\d|20[0-2]\d)[\s._\-]+/u, '')
        .replace(/[\s._\-]+(?:cd|disc)\s*\d+$/iu, '')
        .trim();
      if (!pureAlbum || GENERIC_ALBUM_GROUP_RE.test(pureAlbum)) continue;
      const artistKey = normalizeArtistAliasKey(canonicalArtist);
      const albumKey = normalizeMatchToken(pureAlbum);
      if (!artistKey || !albumKey) continue;
      const groupKey = `${artistKey}::${albumKey}`;

      const sortedFormats = [...agg.formatCounts.entries()].sort((a, b) => b[1] - a[1]);
      const primaryFormat = sortedFormats[0]?.[0] ?? 'UNKNOWN';
      const formatsList = sortedFormats.map(([fmt]) => fmt);
      const editionLabel = mostCommonString(agg.editionCounts, 0.3) ?? dirExtracted.editionLabel ?? extracted.editionLabel;
      const baseScore = audiophileEditionPriority({
        audioFormat: primaryFormat,
        ...(editionLabel ? { editionLabel } : {}),
        isPinnedPrimary: false,
      });

      let grp = groupEditionsMap.get(groupKey);
      if (!grp) {
        grp = { canonicalArtist, pureAlbum, editions: [] };
        groupEditionsMap.set(groupKey, grp);
      }
      grp.editions.push({
        rootId: agg.rootId,
        relativeDir: agg.relativeDir,
        albumName: rawAlbumName,
        ...(editionLabel ? { editionLabel } : {}),
        primaryFormat,
        formats: formatsList,
        trackCount: agg.trackCount,
        baseScore,
      });
    }

    const multiEditionGroups: LibraryGovernanceMultiEditionGroup[] = [];
    let multiEditionAlbumsCount = 0;
    for (const [groupKey, grp] of groupEditionsMap.entries()) {
      if (grp.editions.length < 2) continue;
      const pin = primaryEditions.get(groupKey);
      let maxBaseScore = -Infinity;
      let autoWinnerDir = grp.editions[0]!.relativeDir;
      for (const ed of grp.editions) {
        if (ed.baseScore > maxBaseScore) {
          maxBaseScore = ed.baseScore;
          autoWinnerDir = ed.relativeDir;
        }
      }
      const editions: LibraryGovernanceMultiEditionItem[] = grp.editions
        .map(ed => {
          const isPinnedPrimary = Boolean(pin && pin.rootId === ed.rootId && pin.relativeDir === ed.relativeDir);
          const priorityScore = audiophileEditionPriority({
            audioFormat: ed.primaryFormat,
            ...(ed.editionLabel ? { editionLabel: ed.editionLabel } : {}),
            isPinnedPrimary,
          });
          return {
            rootId: ed.rootId,
            relativeDir: ed.relativeDir,
            albumName: ed.albumName,
            ...(ed.editionLabel ? { editionLabel: ed.editionLabel } : {}),
            primaryFormat: ed.primaryFormat,
            formats: ed.formats,
            trackCount: ed.trackCount,
            priorityScore,
            isAutoWinner: ed.relativeDir === autoWinnerDir,
            isPinnedPrimary,
          };
        })
        .sort((a, b) => b.priorityScore - a.priorityScore || b.trackCount - a.trackCount || a.relativeDir.localeCompare(b.relativeDir));

      multiEditionAlbumsCount += editions.length;
      const pinnedEd = editions.find(e => e.isPinnedPrimary);
      const group: LibraryGovernanceMultiEditionGroup = {
        groupKey,
        canonicalArtist: grp.canonicalArtist,
        pureAlbum: grp.pureAlbum,
        ...(pinnedEd ? { pinnedRelativeDir: pinnedEd.relativeDir } : {}),
        editions,
      };
      multiEditionGroups.push(group);
      const topEd = editions[0]!;
      buckets['multi-editions'].push({
        id: `me:${groupKey}`,
        bucket: 'multi-editions',
        rootId: topEd.rootId,
        relativePath: topEd.relativeDir,
        artist: grp.canonicalArtist,
        album: grp.pureAlbum,
        audioFormat: topEd.primaryFormat,
        ...(topEd.editionLabel ? { editionLabel: topEd.editionLabel } : {}),
        reason: `共收藏 ${editions.length} 个独立版本（${editions.map(e => e.editionLabel || e.primaryFormat).slice(0, 4).join(' / ')}）`,
        detail: pinnedEd
          ? `已手动锁定首选版：${pinnedEd.editionLabel || pinnedEd.primaryFormat}`
          : `系统自动优选：${topEd.editionLabel || topEd.primaryFormat}`,
      });
    }
    multiEditionGroups.sort((a, b) => b.editions.length - a.editions.length || a.canonicalArtist.localeCompare(b.canonicalArtist) || a.pureAlbum.localeCompare(b.pureAlbum));
    buckets['multi-editions'].sort((a, b) => (a.artist ?? '').localeCompare(b.artist ?? '') || (a.album ?? '').localeCompare(b.album ?? ''));

    // 汇总「同步歌词补齐（.lrc）」：小曲库（<= 64 目录）即时同步扫描；大 SMB 曲库依托 SQLite 持久化 dir_lrc_index 毫秒级命中，仅增量扫描未缓存目录
    const distinctLrcDirs = new Map<string, string>();
    for (const item of lrcCheckableTracks) {
      if (!distinctLrcDirs.has(item.track.dirKey)) {
        const dirFull = path.dirname(path.join(item.track.rootPath, item.track.relative));
        distinctLrcDirs.set(item.track.dirKey, dirFull);
      }
    }
    const dirsToScanSync: Array<[string, string]> = [];
    const uncachedLrcDirs: Array<[string, string]> = [];
    const nowMsForLrc = Date.now();
    if (!scope && forceRefresh) {
      this.lrcDirReadFailedUntil.clear();
    }
    if (scope) {
      // 单张专辑也不能在播放线程同步访问 NAS。缺失的索引由歌词任务异步核实。
    } else if (distinctLrcDirs.size <= 64) {
      for (const entry of distinctLrcDirs.entries()) {
        if (forceRefresh || this.lrcDirReadFailedUntil.has(entry[0]) || !this.dirLrcStemsCache.has(entry[0])) dirsToScanSync.push(entry);
      }
    } else {
      for (const entry of distinctLrcDirs.entries()) {
        const failedUntil = this.lrcDirReadFailedUntil.get(entry[0]) ?? 0;
        if (forceRefresh || ((failedUntil > 0 || !this.dirLrcStemsCache.has(entry[0])) && nowMsForLrc >= failedUntil)) {
          uncachedLrcDirs.push(entry);
        }
      }
    }
    if (dirsToScanSync.length > 0) {
      const persistedBatch: Array<{ dirKey: string; stems: string[]; scannedAt: number }> = [];
      const scanTs = Date.now();
      for (const [dirKey, dirFull] of dirsToScanSync) {
        const stems = new Set<string>();
        let readOk = false;
        try {
          for (const f of fs.readdirSync(dirFull)) {
            if (f.toLowerCase().endsWith('.lrc')) {
              stems.add(f.slice(0, -4).normalize('NFC').toLowerCase());
            }
          }
          readOk = true;
        } catch {
          // GV03: 目录不可读/瞬态挂载失败时严禁把空集合写入持久缓存，仅记短时冷却待恢复后重试
          this.lrcDirReadFailedUntil.set(dirKey, scanTs + 60_000);
        }
        if (readOk) {
          this.lrcDirReadFailedUntil.delete(dirKey);
          this.dirLrcStemsCache.set(dirKey, stems);
          persistedBatch.push({ dirKey, stems: [...stems], scannedAt: scanTs });
        }
      }
      if (persistedBatch.length > 0) {
        try {
          this.store.upsertDirLrcIndexBatch(persistedBatch);
        } catch {
          // non-fatal
        }
      }
    } else if (uncachedLrcDirs.length > 0) {
      this.scheduleWarmLrcCache(uncachedLrcDirs, forceRefresh);
    }
    if (!scope && (pendingCueProbes.size > 0 || pendingDirAudioProbes.size > 0 || pendingSingleFileStats.size > 0)) {
      this.scheduleWarmSnapshotDiskFacts([...pendingCueProbes], [...pendingDirAudioProbes], [...pendingSingleFileStats.entries()]);
    }

    let existingLrcCount = 0;
    let lyricsLocalLrcCount = 0;
    let lyricsPrivateDbCount = 0;
    const dbLyricsIds = this.store.getAllLyricsOverrideIds();
    let lyricsEmbeddedCount = 0, lyricsUncheckedCount = 0;
    const lrcTrackTargets: GovernanceSnapshot['lrcTrackTargets'] = [];
    let lrcLoopCount = 0;
    for (const item of lrcCheckableTracks) {
      if (++lrcLoopCount % 512 === 0) yield;
      const stems = this.lrcDirReadFailedUntil.has(item.track.dirKey) ? undefined : this.dirLrcStemsCache.get(item.track.dirKey);
      const audioStem = path.basename(item.track.relative, path.extname(item.track.relative)).normalize('NFC').toLowerCase();
      const evidence = lyricsEvidence(stems?.has(audioStem), item.track.embeddedLyrics === true, dbLyricsIds.has(item.track.trackId));
      if (evidence === 'unchecked') {
        lyricsUncheckedCount += 1;
        continue;
      }
      if (evidence !== 'missing') {
        existingLrcCount += 1;
        if (evidence === 'sidecar') lyricsLocalLrcCount += 1;
        else if (evidence === 'embedded') lyricsEmbeddedCount += 1;
        else lyricsPrivateDbCount += 1;
        continue;
      }
      lrcTrackTargets.push({
        trackId: item.track.trackId,
        rootId: item.track.rootId,
        rootPath: item.track.rootPath,
        relative: item.track.relative,
        dirKey: item.track.dirKey,
        title: item.title,
        artist: item.artist,
        album: item.album,
        ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
      });
      buckets['missing-lyrics'].push({
        id: `lrc:${item.track.trackId}`,
        bucket: 'missing-lyrics',
        trackId: item.track.trackId,
        rootId: item.track.rootId,
        relativePath: item.track.relative,
        audioFormat: item.track.audioFormat,
        title: item.title,
        ...(item.artist ? { artist: item.artist } : {}),
        ...(item.album ? { album: item.album } : {}),
        reason: '未发现同名歌词、内嵌标记或私有歌词，可在媒体处理中心查询。',
      });
    }

    // 2. 从只读 album-artwork-resources.sqlite 读取专辑封面体检数据
    let artworkTotalBindings = 0;
    const rawArtworkIssues: RawArtworkIssue[] = [];

    if (this.artworkDbPath && fs.existsSync(this.artworkDbPath)) {
      let artDb: DatabaseSync | undefined;
      try {
        artDb = new DatabaseSync(this.artworkDbPath, { readOnly: true });
        artDb.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 500;');
        const dimByHash = new Map<string, { width: number; height: number }>();
        let hasArtTables = true;
        try {
          const resRows = artDb.prepare(
            'SELECT content_hash, metadata FROM local_album_artwork_resources',
          ).all() as Array<{ content_hash: string; metadata: string }>;
          let resCount = 0;
          for (const rr of resRows) {
            if (++resCount % 512 === 0) yield;
            const meta = safeJson<{
              original?: { width?: number; height?: number };
              display?: { width?: number; height?: number };
            }>(rr.metadata, {});
            const width = meta.original?.width ?? meta.display?.width ?? 0;
            const height = meta.original?.height ?? meta.display?.height ?? 0;
            if (width > 0 && height > 0) {
              dimByHash.set(rr.content_hash, { width, height });
            }
          }
        } catch {
          hasArtTables = false;
        }
        yield;

        if (hasArtTables) {
          const bindingRows = artDb.prepare(`
            SELECT root_id, album_key, representative_track_id, content_hash, evidence
            FROM local_album_artwork_bindings
          `).all() as Array<{
            root_id: string;
            album_key: string;
            representative_track_id: string | null;
            content_hash: string | null;
            evidence: string;
          }>;
          yield;

          let bindCount = 0;
          for (const b of bindingRows) {
            if (++bindCount % 512 === 0) yield;
            if (overlappedRootIds.has(b.root_id)) continue;
            artworkTotalBindings += 1;

            const repTrack = b.representative_track_id ? trackById.get(b.representative_track_id) : undefined;
            let relativeDir = repTrack ? getRelativeDir(repTrack.relative) : '';
            if (!relativeDir) {
              const ev = safeJson<{
                independent?: Array<{ relative?: string }>;
                embedded?: { relative?: string } | null;
              }>(b.evidence, {});
              const rel = ev.independent?.[0]?.relative ?? ev.embedded?.relative;
              if (typeof rel === 'string') relativeDir = getRelativeDir(rel);
            }

            const override: ArtworkOverrideRecord | undefined = artworkOverrides.get(`${b.root_id}\0${relativeDir}`);
            const repOverlay = repTrack ? overlays.get(repTrack.trackId) : undefined;
            const albumName = repOverlay?.album ?? repTrack?.rawAlbum ?? (relativeDir ? path.basename(relativeDir) : b.album_key);
            const artistName = repOverlay?.canonicalArtist ?? repOverlay?.artist ?? repTrack?.rawArtist;

            if (!b.content_hash) {
              if (override || !relativeDir) {
                // 已经通过治理写入封面，或为已失效的无路径孤立 binding（如 directory-... 哈希键），不计入缺图待办
                continue;
              }
              rawArtworkIssues.push({
                albumKey: b.album_key,
                rootId: b.root_id,
                relativeDir,
                albumName,
                ...(artistName ? { artistName } : {}),
                kind: 'missing-artwork',
                reason: '缺少专辑封面（默认写入 Mousa 私有封面库，绝不覆盖源文件）',
              });
            } else {
              const dims = override
                ? { width: override.width, height: override.height }
                : dimByHash.get(b.content_hash);
              if (dims) {
                const minSide = Math.min(dims.width, dims.height);
                const maxSide = Math.max(dims.width, dims.height);
                if (minSide < 400) {
                  rawArtworkIssues.push({
                    albumKey: b.album_key,
                    rootId: b.root_id,
                    relativeDir,
                    albumName,
                    ...(artistName ? { artistName } : {}),
                    contentHash: b.content_hash,
                    width: dims.width,
                    height: dims.height,
                    kind: 'low-res-artwork',
                    reason: `封面分辨率偏低（${dims.width}×${dims.height} < 400px），可选升级高清封面`,
                  });
                }
                const aspectDiff = Math.abs(maxSide - minSide) / Math.max(1, maxSide);
                if (aspectDiff > 0.15) {
                  rawArtworkIssues.push({
                    albumKey: b.album_key,
                    rootId: b.root_id,
                    relativeDir,
                    albumName,
                    ...(artistName ? { artistName } : {}),
                    contentHash: b.content_hash,
                    width: dims.width,
                    height: dims.height,
                    kind: 'non-square-artwork',
                    reason: `非方形扫描封面（${dims.width}×${dims.height}，比例偏差 ${Math.round(aspectDiff * 100)}%）`,
                  });
                }
              }
            }
          }
        }
      } catch {
        // 与 withReadOnlyDb 保持一致的只读容错
      } finally {
        try { artDb?.close(); } catch { /* ignore */ }
      }
    }
    yield;

    for (const art of rawArtworkIssues) {
      buckets[art.kind].push({
        id: `art:${art.kind}:${art.rootId}:${art.albumKey}`,
        bucket: art.kind,
        rootId: art.rootId,
        relativePath: art.relativeDir || art.albumKey,
        ...(art.albumName ? { album: art.albumName } : {}),
        ...(art.artistName ? { artist: art.artistName } : {}),
        ...(art.width !== undefined ? { artworkWidth: art.width } : {}),
        ...(art.height !== undefined ? { artworkHeight: art.height } : {}),
        ...(art.contentHash ? { artworkContentHash: art.contentHash } : {}),
        reason: art.reason,
      });
    }

    // 更新 durationJobStatus 的总体统计（若非运行中）
    if (!scope && this.durationJobStatus.state !== 'running') {
      this.durationJobStatus = {
        ...this.durationJobStatus,
        totalTracks: effectivePlayableTracks,
        cachedCount: durationResolvedCount,
        updatedAt: now,
      };
    }

    // 7.1 SACD ISO 母盘资产识别：先从 rejected-files 中升格移出已识别 SACD .iso，再精确汇总原因与健康分
    const sacdMasters = this.store.getAllSacdMasters();
    const sacdMasterPaths = new Set(sacdMasters.map(m => `${m.rootId}\0${m.relativePath.normalize('NFC')}`));
    const filteredRejected = rejectedIssues.filter(item => {
      if (!/\.iso$/iu.test(item.relativePath)) return true;
      const key = `${item.rootId ?? ''}\0${item.relativePath.normalize('NFC')}`;
      return !sacdMasterPaths.has(key);
    });
    buckets['rejected-files'] = filteredRejected;
    const filteredRejectedByReason: Record<string, number> = {};
    for (const item of filteredRejected) {
      filteredRejectedByReason[item.reason] = (filteredRejectedByReason[item.reason] ?? 0) + 1;
    }

    // 计算综合健康分（0–100）
    const overlappingCount = overlappingRootIssues.length;
    const unmarkedWholeDiscs = Math.max(0, wholeDiscWithSplitsTotal - wholeDiscMarkedCount);
    const denomTracks = Math.max(1, effectivePlayableTracks);
    let penalty = 0;
    if (overlappingCount > 0) penalty += Math.min(8, overlappingCount * 4);
    if (wholeDiscWithSplitsTotal > 0) penalty += Math.round((unmarkedWholeDiscs / wholeDiscWithSplitsTotal) * 12);
    if (buckets.mojibake.length > 0) {
      penalty += Math.max(2, Math.min(10, Math.round((buckets.mojibake.length / denomTracks) * 800)));
    }
    if (buckets['artist-aliases'].length > 0) {
      penalty += Math.max(1, Math.min(10, Math.round((buckets['artist-aliases'].length / denomTracks) * 120)));
    }
    penalty += Math.min(24, Math.round(((missingTitleCount + missingArtistCount + missingAlbumCount) / (denomTracks * 3)) * 80));
    penalty += Math.round((durationMissingCount / denomTracks) * 16);
    if (artworkTotalBindings > 0 && buckets['missing-artwork'].length > 0) {
      penalty += Math.min(15, Math.round((buckets['missing-artwork'].length / artworkTotalBindings) * 180));
    }
    if (filteredRejected.length > 0) {
      penalty += Math.min(5, Math.max(1, Math.round((filteredRejected.length / Math.max(1, totalPrimaryTracks)) * 500)));
    }
    const healthScore = Math.max(0, Math.min(100, Math.round(100 - penalty)));

    let sacdIsoLinkedDsfCount = 0;
    let sacdIsoPendingExtractCount = 0;
    for (const m of sacdMasters) {
      if (m.extractionStatus === 'linked_dsf') sacdIsoLinkedDsfCount += 1;
      else sacdIsoPendingExtractCount += 1;
      buckets['sacd-iso-masters'].push({
        id: m.assetId,
        bucket: 'sacd-iso-masters',
        rootId: m.rootId,
        relativePath: m.relativePath,
        audioFormat: 'SACD-ISO',
        ...(m.tocTitle ? { title: m.tocTitle } : {}),
        ...(m.tocArtist ? { artist: m.tocArtist } : {}),
        role: 'sacd_iso_master',
        applied: m.extractionStatus === 'linked_dsf',
        reason: m.extractionStatus === 'linked_dsf'
          ? `SACD 母盘已关联 ${m.linkedDsfCount} 首 DSF 播放轨（原盘永久保留）`
          : `SACD 母盘待提取 2.0 DSF${m.stereoTrackCount ? `（含 ${m.stereoTrackCount} 首立体声曲目）` : ''}`,
        detail: `${(m.fileSizeBytes / 1e9).toFixed(2)} GB · ${m.albumDir}`,
      });
    }

    // 双轴流派统计与待分类补丁（先协同加载声学提示缓存，再逐批让出事件循环）
    yield* this.acousticPages(false);
    yield;
    let classifiedGenreCount = 0;
    let unclassifiedGenreCount = 0;
    let genreDecisionCount = 0;
    for (const {item,ov,res,kept} of this.genreDecisions(rawTracks,overlays,rootsById)) {
        if (++genreDecisionCount % 256 === 0) yield;
        if (kept) {classifiedGenreCount++;continue;}
        const hasLegacyShortLang = ov?.language === 'zh' || ov?.language === 'yue';
        const existingNormLang = normalizeLanguageCode(ov?.language);
        // 幂等性保护：若自愈复检得出的 (primaryGenre, language) 与现有覆盖层完全一致（如华语库里真正的日/韩文原声曲），
        // 直接记为已分类，彻底杜绝「反复治理同样 843 首」的死循环！
        if (
          res?.primaryGenre
          && ov?.primaryGenre === res.primaryGenre
          && ov.genreSource === res.source
          && existingNormLang === res.language
          && !hasLegacyShortLang
        ) {
          classifiedGenreCount += 1;
          continue;
        }
        if (res?.primaryGenre) {
          pendingGenrePatches.push({
            trackId: item.t.trackId,
            primaryGenre: res.primaryGenre,
            subGenres: res.subGenres,
            ...(res.language ? { language: res.language } : {}),
            ...(res.region ? { region: res.region } : {}),
            genreConfidence: res.confidence,
            genreSource: res.source,
            confidence: res.confidence,
            ruleSource: `dual-axis:${res.source}`,
          });
          unclassifiedGenreCount += 1;
          buckets['unclassified-genre'].push({
            id: `genre:${item.t.trackId}`,
            bucket: 'unclassified-genre',
            trackId: item.t.trackId,
            rootId: item.t.rootId,
            relativePath: item.t.relative,
            audioFormat: item.t.audioFormat,
            title: item.effTitle || path.basename(item.t.relative),
            artist: item.effArtist,
            album: item.effAlbum,
            ...(ov?.language ? { language: ov.language } : {}),
            ...(ov?.primaryGenre ? { primaryGenre: ov.primaryGenre } : {}),
            proposedPrimaryGenre: res.primaryGenre,
            proposedSubGenres: res.subGenres,
            ...(res.language ? { proposedLanguage: res.language } : {}),
            ...(res.region ? { proposedRegion: res.region } : {}),
            genreSource: res.source,
            confidence: res.confidence,
            reason: `建议分类：${res.language ? getLanguageLabel(res.language) : '语种待核'} · ${getPrimaryGenreLabel(res.primaryGenre)}`,
          });
        } else {
          unclassifiedGenreCount += 1;
          buckets['unclassified-genre'].push({
            id: `genre:${item.t.trackId}`,
            bucket: 'unclassified-genre',
            trackId: item.t.trackId,
            rootId: item.t.rootId,
            relativePath: item.t.relative,
            audioFormat: item.t.audioFormat,
            title: item.effTitle || path.basename(item.t.relative),
            artist: item.effArtist,
            album: item.effAlbum,
            ...(ov?.language ? { language: ov.language } : {}),
            ...(ov?.primaryGenre ? { primaryGenre: ov.primaryGenre } : {}),
            ...(res?.language ? { proposedLanguage: res.language } : {}),
            ...(res?.primaryGenre ? { proposedPrimaryGenre: res.primaryGenre } : {}),
            ...(res?.subGenres?.length ? { proposedSubGenres: res.subGenres } : {}),
            confidence: res?.confidence ?? 0.4,
            reason: '缺少双轴流派或语种标签（可在线补全或批量指定）',
          });
        }
    }

    const health: LibraryGovernanceHealthReport = {
      generatedAt: now,
      healthScore,
      totalTracks: totalPrimaryTracks,
      effectivePlayableTracks,
      albumDirs: dirFileCount.size,
      formats,
      roots: rootSummaries,
      overlappingRootsCount: overlappingCount,
      overlappingDuplicateTracks,
      wholeDiscWithSplitsTotal,
      wholeDiscMarkedCount,
      standaloneWholeDiscCount,
      rescuedCueCount,
      uncuedWholeDiscCount,
      mojibakePendingCount: buckets.mojibake.length,
      mojibakeFixedCount,
      artistAliasPendingCount: buckets['artist-aliases'].length,
      artistAliasAppliedCount,
      missingTitleCount,
      missingArtistCount,
      missingAlbumCount,
      missingYearCount,
      inferableMissingMetadataCount: buckets['missing-metadata'].length,
      genericTrackDirsCount: buckets['generic-track-names'].length,
      genericTrackCount,
      editionPendingCount: buckets['edition-badges'].length,
      editionTaggedCount,
      multiEditionGroupsCount: multiEditionGroups.length,
      multiEditionAlbumsCount,
      multiEditionPinnedCount: multiEditionGroups.filter(g => Boolean(g.pinnedRelativeDir)).length,
      governedOverlayCount: overlays.size,
      durationResolvedCount,
      durationMissingCount,
      durationUnresolvedCount,
      artworkTotalBindings,
      artworkMissingCount: buckets['missing-artwork'].length,
      artworkLowResCount: buckets['low-res-artwork'].length,
      artworkNonSquareCount: buckets['non-square-artwork'].length,
      artworkOverridesCount: artworkOverrides.size,
      missingLyricsCount: buckets['missing-lyrics'].length,
      lyricsFilledCount: existingLrcCount,
      lyricsLocalLrcCount,
      lyricsPrivateDbCount,
      lyricsEmbeddedCount,
      lyricsUncheckedCount,
      lyricsExcludedInstrumentalCount,
      lyricsLrcScanPendingDirs: this.lrcWarmRemainingDirs,
      unclassifiedGenreCount,
      autoClassifiableGenreCount: pendingGenrePatches.length,
      classifiedGenreCount,
      sacdIsoMastersTotal: sacdMasters.length,
      sacdIsoLinkedDsfCount,
      sacdIsoPendingExtractCount,
      suppressedTracksCount: this.store.getSuppressedTrackIds().size,
      sourceWriteEnabled: this.isSourceWriteEnabled(),
      recognitionSummary: (() => {
        const s = this.store.getRecognitionSummaryCounts(activeUnitDirKeys);
        return {
          exactEdition: s.counts.exact_edition,
          releaseGroup: s.counts.release_group,
          localCurated: s.counts.local_curated,
          conflictPending: s.counts.conflict_pending,
          unmatched: s.counts.unmatched,
          independentLocal: s.counts.independent_local,
          retryPending: s.retryPending,
          ...(s.activeCheckedTotal !== undefined ? { activeCheckedTotal: s.activeCheckedTotal } : {}),
          ...(s.activeExactEdition !== undefined ? { activeExactEdition: s.activeExactEdition } : {}),
          ...(s.activeConflictPending !== undefined ? { activeConflictPending: s.activeConflictPending } : {}),
          ...(s.archivedOrHiddenCount !== undefined ? { archivedOrHiddenCount: s.archivedOrHiddenCount } : {}),
        };
      })(),
      rejectedFilesCount: filteredRejected.length,
      rejectedByReason: filteredRejectedByReason,
      durationJob: { ...this.durationJobStatus },
      releaseRecognitionJob: this.getReleaseRecognitionStatus(),
      artworkBatchJob: { ...this.artworkBatchStatus },
      lyricsBatchJob: { ...this.lyricsBatchStatus },
      genreEnrichJob: { ...this.genreEnrichStatus },
      sacdExtractJob: this.getSacdExtractStatus(),
      recentBatches: this.store.listBatches(15),
    };

    const snapshot: GovernanceSnapshot = {
      computedAt: now,
      health,
      buckets,
      pendingWholeDiscPatches,
      pendingMojibakePatches,
      pendingArtistPatches,
      pendingMissingMetaPatches,
      pendingEditionPatches,
      pendingGenrePatches,
      durationTargets,
      rootsById,
      tracksById: trackById,
      durationsByAssetId: durations,
      rescuedCuePathByTrackId,
      multiEditionGroups,
      lrcTrackTargets,
    };
    if (!scope) this.cachedSnapshot = snapshot;
    return snapshot;
  }

  // 后台进度只读已算好的数量。没有快照时，调度器已有已索引数量和待分析数量可用。
  cachedPlayableCount(): number {
    return this.cachedSnapshot?.health.effectivePlayableTracks ?? 0;
  }

  // 私有歌词按曲目直接读取。补一首歌词只变更缺词清单和计数，不能使全库投影和专辑缓存失效。
  private notePrivateLyrics(trackId: string): void {
    const snapshot = this.cachedSnapshot;
    if (!snapshot) return;
    const missing = snapshot.buckets['missing-lyrics'];
    const index = missing.findIndex(item => item.trackId === trackId);
    if (index < 0) return;
    const targets = snapshot.lrcTrackTargets;
    const target = targets[index]?.trackId === trackId ? index : targets.findIndex(item => item.trackId === trackId);
    if (target < 0) { this.invalidate(); return; }
    missing.splice(index, 1);
    targets.splice(target, 1);
    const h = snapshot.health;
    snapshot.health = { ...h, missingLyricsCount: missing.length, lyricsFilledCount: h.lyricsFilledCount + 1,
      lyricsPrivateDbCount: (h.lyricsPrivateDbCount ?? 0) + 1 };
  }

  /** 零阻塞只读缓存快照：供播放期间的后台轮询与轻量状态读取使用，绝不触发冷重建或 SMB 同步读盘。 */
  getCachedHealthReport(): LibraryGovernanceHealthReport | null {
    if (!this.cachedSnapshot) return null;
    const recSummary = this.store.getRecognitionSummaryCounts();
    return {
      ...this.cachedSnapshot.health,
      suppressedTracksCount: this.store.getSuppressedTrackIds().size,
      sourceWriteEnabled: this.isSourceWriteEnabled(),
      recognitionSummary: {
        exactEdition: recSummary.counts.exact_edition,
        releaseGroup: recSummary.counts.release_group,
        localCurated: recSummary.counts.local_curated,
        conflictPending: recSummary.counts.conflict_pending,
        unmatched: recSummary.counts.unmatched,
        independentLocal: recSummary.counts.independent_local,
        retryPending: recSummary.retryPending,
      },
      lyricsLrcScanPendingDirs: this.lrcWarmRemainingDirs,
      durationJob: { ...this.durationJobStatus },
      releaseRecognitionJob: this.getReleaseRecognitionStatus(),
      artworkBatchJob: { ...this.artworkBatchStatus },
      lyricsBatchJob: { ...this.lyricsBatchStatus },
      genreEnrichJob: { ...this.genreEnrichStatus },
      sacdExtractJob: this.getSacdExtractStatus(),
      recentBatches: this.store.listBatches(15),
    };
  }

  getHealthReport(refresh = false): LibraryGovernanceHealthReport {
    return this.getSnapshot(refresh).health;
  }

  async getHealthReportAsync(refresh = false): Promise<LibraryGovernanceHealthReport> {
    const snap = await this.getSnapshotAsync(refresh);
    return snap.health;
  }

  /** 随手修按曲目编号精确读取，不依赖全库健康检查已完成。 */
  private manualTrack(trackId: string): RawTrack {
    const track = this.withReadOnlyDb<RawTrack | undefined>(this.collectionDbPath,undefined,db=>{
      const bindings = libraryBindings(db);
      const scope: ScanScope = { tracks:new Set([trackId]), neighbors:new Set([trackId]), assets:new Set(), directories:new Set(), neighborAssets:new Set() };
      return [...this.catalogueTracks(db,bindings,new Map(),this.catalogueRoots(db,bindings),scope)][0];
    });
    if (!track?.rootPath) throw new Error('曲目已变动或曲库未就绪，请重新打开专辑');
    return track;
  }

  private readonly writing = new Set<string>();

  async manualAction(input: LibraryManualAction): Promise<LibraryManualStatus> {
    const enabled = this.isSourceWriteEnabled();
    if (input.action==='settings') {
      const saved = this.store.manualEntries('review');
      // 持久化决定长期保留，但只从当前仍存在的同一条异常里扣数。
      let reviews = saved;
      if (saved.length && this.cachedSnapshot) {
        const active = new Set<string>();
        for (const [bucket,items] of Object.entries(this.cachedSnapshot.buckets)) {
          for (const issue of items) active.add(JSON.stringify([bucket,issue.id]));
        }
        reviews=saved.filter(([key])=>active.has(key));
      }
      return {
        enabled, groups:this.store.manualEntries('group'), reviews,
        hidden:this.store.manualEntries('hidden').map(([id,s])=>[id,JSON.parse(s).relativePath]),
      };
    }
    if (input.action==='review') {
      this.store.decide('review',JSON.stringify([input.bucket,input.issueId]),input.state==='clear'?null:input.state);
      return {enabled};
    }
    if (input.action==='group') {
      this.store.decide('group',input.albumId,input.group.trim() || null);
      return {enabled};
    }
    if (input.action==='write') {
      this.assertSourceWriteAllowed('同步已确认的资料');
      if (input.confirmed!==true) throw new Error('本次写入未经确认');
      let rootPath: string, relative: string, content: string;
      let signature: string | undefined;
      let tags: Record<string,string> | undefined;
      if (input.field==='cover') {
        const root = this.getRootByIdFast(input.rootId);
        const art = this.store.getAllArtworkOverrides().get(input.rootId+'\0'+input.relativeDir);
        if (!root || !art || !this.store.manualValue('artwork',art.albumKey)) throw new Error('请先确认主封面');
        this.assertDirectorySingleReleaseForCover(input.rootId,input.relativeDir);
        rootPath=root.path; relative=input.relativeDir; content=art.filePath;
      } else {
        const t = this.manualTrack(input.trackId);
        if (t.isCueSegment) throw new Error('整轨分段不能写回整张母带，请保留私有修改');
        rootPath=t.rootPath; relative=t.relative;
        signature=this.withReadOnlyDb<string|undefined>(this.collectionDbPath, undefined, db => {
          const row=db.prepare('SELECT data FROM local_catalog_observations WHERE track_id=? ORDER BY rowid DESC LIMIT 1').get(t.trackId);
          const sig=typeof row?.data==='string' ? safeJson<{signature?:unknown}>(row.data,{}).signature : undefined;
          return typeof sig==='string' ? sig : t.fileSignature;
        });
        if (input.field==='lyrics') {
          const lyric=this.store.getLyricsOverride(input.trackId);
          if (!lyric || !this.store.manualValue('lyrics',input.trackId)) throw new Error('请先确认歌词');
          content=lyric.lrcText;
        } else {
          const ov=this.store.getAllOverlays(new Set([t.trackId])).get(t.trackId);
          const locks = this.store.manualValue('metadata',t.trackId);
          if (!ov || !locks) throw new Error('请先确认标签');
          tags={};
          const values = {title:ov.title,artist:ov.artist,album:ov.album,year:ov.year,editionLabel:ov.editionLabel,primaryGenre:ov.primaryGenre};
          for (const [k,v] of Object.entries(values)) if (k in JSON.parse(locks) && v!==undefined) tags[k]=String(v);
          if (!Object.keys(tags).length) throw new Error('没有可写回的非空标准标签');
          content='';
        }
      }
      const key=path.join(rootPath,relative).normalize('NFC').toLowerCase();
      if (this.writing.has(key)) throw new Error('正在写入，请勿重复提交');
      this.writing.add(key);
      try {
        await writeManualSelection({rootPath,relative,field:input.field,content,tags,signature,
          journal: entry=>this.appendControlledWriteJournal(entry),
          authorize:()=>{
            this.assertSourceWriteAllowed('同步已确认的资料');
            this.assertPathWithinAuthorizedRoot(path.join(rootPath,relative), '同步已确认的资料');
          }});
      } finally { this.writing.delete(key); }
      return {enabled};
    }
    if (input.action==='unhide') {
      this.store.decide('hidden',input.trackId,null);
      this.invalidate(); this.onGovernanceMutated?.();
      return {enabled};
    }
    const t=this.manualTrack(input.trackId);
    if (input.action==='hide') {
      this.store.decide('hidden',t.trackId,JSON.stringify({
        trackId:t.trackId, assetId:t.assetId, rootId:t.rootId, relativeDir:getRelativeDir(t.relative),
        relativePath:t.relative, sourceRole:'manual_hidden', reason:'手动隐藏', updatedAt:Date.now(),
      }));
      this.invalidate(); this.onGovernanceMutated?.();
      return {enabled};
    }
    const ov=this.store.getAllOverlays(new Set([t.trackId])).get(t.trackId);
    const year=ov?.year ?? t.rawYear;
    return {enabled, chinese:path.basename(t.rootPath)==='华语',item:{
      id:'manual-edit:'+t.trackId, bucket:'missing-metadata', trackId:t.trackId, rootId:t.rootId,
      relativePath:t.relative, audioFormat:t.audioFormat, reason:'人工确认', title:ov?.title ?? t.rawTitle ?? '',
      artist:ov?.artist ?? t.rawArtist ?? '', album:ov?.album ?? t.rawAlbum ?? '',
      ...(year ? {year}:{}), ...(ov?.role ? {role:ov.role}:{}),
      ...(ov?.editionLabel ? {editionLabel:ov.editionLabel}:{}), ...(ov?.primaryGenre ? {primaryGenre:ov.primaryGenre}:{}),
    }};
  }

  getLockedLyrics(trackId:string): LyricsSnapshot | null {
    return this.store.manualValue('lyrics',trackId) ? this.getCachedLyricsSnapshot(trackId) : null;
  }

  listIssues(input: {
    bucket: LibraryGovernanceBucket;
    offset?: number | undefined;
    limit?: number | undefined;
    query?: string | undefined;
  }): LibraryGovernanceIssuePage {
    const snap = this.getSnapshot(false);
    const all = snap.buckets[input.bucket] ?? [];
    const q = (input.query ?? '').trim().toLowerCase();
    const filtered = q
      ? all.filter(item =>
        item.relativePath.toLowerCase().includes(q)
        || (item.title?.toLowerCase().includes(q) ?? false)
        || (item.artist?.toLowerCase().includes(q) ?? false)
        || (item.album?.toLowerCase().includes(q) ?? false)
        || (item.proposedTitle?.toLowerCase().includes(q) ?? false)
        || (item.proposedArtist?.toLowerCase().includes(q) ?? false)
        || (item.proposedAlbum?.toLowerCase().includes(q) ?? false)
        || item.reason.toLowerCase().includes(q))
      : all;
    const offset = Math.max(0, input.offset ?? 0);
    const limit = Math.max(1, Math.min(200, input.limit ?? 50));
    const slice = filtered.slice(offset, offset + limit);
    return {
      bucket: input.bucket,
      total: filtered.length,
      offset,
      limit,
      hasMore: offset + slice.length < filtered.length,
      items: slice,
    };
  }

  previewFix(input: { kind: LibraryGovernanceFixKind; limit?: number | undefined }): LibraryGovernanceFixPreview {
    const snap = this.getSnapshot(false);
    const limit = Math.max(1, Math.min(200, input.limit ?? 40));

    let items: LibraryGovernanceIssueItem[];
    let title: string;
    let description: string;
    switch (input.kind) {
      case 'mark-whole-disc-masters':
        items = snap.buckets['whole-disc-with-splits'].filter(i => !i.applied);
        title = '将已有分轨的整轨镜像归类为「整轨母带」';
        description = '绝不删除、绝不移动、绝不转码磁盘文件。标记后日常推荐与单曲检索不再混入整轨镜像，录音模块仍可直接调用完整母带。';
        break;
      case 'repair-mojibake':
        items = snap.buckets.mojibake;
        title = '无损还原 GBK / Big5 / UTF-8 误读乱码';
        description = '仅对可 100% 确定性还原为合法中文的标签写入非破坏性治理叠加层，所有改动支持一键撤回。';
        break;
      case 'normalize-artists':
        items = snap.buckets['artist-aliases'];
        title = '按规范艺人词典合并艺人别名';
        description = '统一繁简体与中英文/曾用名（如 王靖雯→王菲、G.E.M.→邓紫棋、Beyond→BEYOND），原名保留用于搜索。';
        break;
      case 'infer-missing-metadata':
        items = snap.buckets['missing-metadata'];
        title = '按路径与同专辑共识补全缺失标签（含历史盒装艺人复校）';
        description = '保持 WAV 等原始无损格式不动，仅在独立治理库中补全缺失的曲名、艺人、专辑、年份与发烧版本徽章。';
        break;
      case 'extract-editions':
        items = snap.buckets['edition-badges'];
        title = '提取 Roon 风格独立发烧版本徽章（保留多版本差异）';
        description = '从你精心命名的文件夹与专辑名中提取独立版本徽章（如 香港限量黑胶版、K2HD、24K金碟、Hi-Res 24-96、DSD），绝不合并原专辑，并赋能推荐系统按 WAV/母带 优先挑选版本。';
        break;
      case 'classify-genre-language':
        items = snap.buckets['unclassified-genre'].filter(i => Boolean(i.proposedPrimaryGenre && i.proposedLanguage));
        title = '按双轴体系批量补全「语种 × 二级音乐流派」';
        description = '彻底将语种（国语/粤语/英语/日语/韩语/纯器乐）与 9 大类 55 细分子流派解耦，按原生标签 + 目录共识写入可回滚覆盖层，绝不改写原盘。';
        break;
      case 'link-sacd-iso-masters':
        items = snap.buckets['sacd-iso-masters'];
        title = '核验并关联 SACD .iso 母盘资产';
        description = '只读探测 Scarlet Book SACDMTOC 魔数，将 SACD 原盘标记为「母盘」并与同目录提取的 DSF 自动关联，绝不删除任何 .iso 文件。';
        break;
    }

    const tierACount = items.filter(i => (i.confidence ?? 0) >= 0.95).length;
    const tierBCount = items.length - tierACount;
    return {
      kind: input.kind,
      title,
      description,
      totalCandidates: items.length,
      tierACount,
      tierBCount,
      samples: items.slice(0, limit),
    };
  }

  // 所有自动入口遵守同一识别设置，源文件保持只读。
  automaticProcessingEnabled(): boolean {
    return this.store.getSetting('recognition_enabled') !== '0';
  }

  runSafeAutoRules(scope?: ScanScope): { appliedTotal: number; appliedRules: string[]; summary: string } {
    // 共用同一份目录事实。按规则分别留撤回记录，不为资料补齐锁定首选发行版。
    const tracks = scope?.tracks;
    const snap = this.getSnapshot(true,scope);
    const overlays = this.store.getAllOverlays(tracks);
    const appliedRules: string[] = [];
    let appliedTotal = 0;
    const apply = (action:string, title:string, candidates:Parameters<LibraryGovernanceStore['applyOverlayBatch']>[0]['patches']) => {
      const patches = candidates.filter(p => {
        if ((tracks && !tracks.has(p.trackId)) || snap.tracksById.get(p.trackId)?.hasOverride) return false;
        const old = overlays.get(p.trackId);
        if (old && (old.role === 'whole_disc_master' || old.role === 'sacd_iso_master'
          || old.genreSource === 'manual' || /manual|user[-_]|locked|hand-edit|人工|手动/iu.test(old.ruleSource))) return false;
        if (old?.genreSource === 'online_db' && p.primaryGenre) return false;
        return true;
      });
      if (!patches.length) return;
      const receipt = this.store.applyOverlayBatch({action,title,patches});
      appliedTotal += receipt.affectedCount;
      appliedRules.push(title + ' ' + receipt.affectedCount + ' 项');
    };
    try {
      apply('repair-mojibake','乱码还原',snap.pendingMojibakePatches);
      apply('normalize-artists','艺人别名',snap.pendingArtistPatches);
      apply('infer-missing-metadata','标签补齐',snap.pendingMissingMetaPatches);
      apply('extract-editions','版本标记',snap.pendingEditionPatches);
      apply('classify-genre-language','流派分类',snap.pendingGenrePatches);
    } finally {
      if (appliedTotal) { this.invalidate(); this.onGovernanceMutated?.(); }
    }
    return {appliedTotal, appliedRules, summary: appliedRules.join(' · ') || '本批没有可安全应用的规则'};
  }

  applyFix(input: { kind: LibraryGovernanceFixKind; trackIds?: readonly string[] | undefined }): LibraryGovernanceBatchReceipt {
    const snap = this.getSnapshot(false);
    const filterSet = input.trackIds && input.trackIds.length > 0 ? new Set(input.trackIds) : null;

    let title: string;
    let patches: Parameters<LibraryGovernanceStore['applyOverlayBatch']>[0]['patches'];

    switch (input.kind) {
      case 'mark-whole-disc-masters':
        title = '归类整轨母带（已有分轨镜像）';
        patches = filterSet
          ? snap.pendingWholeDiscPatches.filter(p => filterSet.has(p.trackId))
          : snap.pendingWholeDiscPatches;
        break;
      case 'repair-mojibake':
        title = '无损还原 GBK / Big5 编码乱码';
        patches = filterSet
          ? snap.pendingMojibakePatches.filter(p => filterSet.has(p.trackId))
          : snap.pendingMojibakePatches;
        break;
      case 'normalize-artists':
        title = '统一规范艺人名';
        patches = filterSet
          ? snap.pendingArtistPatches.filter(p => filterSet.has(p.trackId))
          : snap.pendingArtistPatches;
        break;
      case 'infer-missing-metadata':
        title = '智能补全缺失曲目元数据（含套装艺人复校）';
        patches = filterSet
          ? snap.pendingMissingMetaPatches.filter(p => filterSet.has(p.trackId))
          : snap.pendingMissingMetaPatches;
        break;
      case 'extract-editions':
        title = '提取独立发烧版本徽章（多版本区分）';
        patches = filterSet
          ? snap.pendingEditionPatches.filter(p => filterSet.has(p.trackId))
          : snap.pendingEditionPatches;
        break;
      case 'classify-genre-language':
        title = '批量补全双轴「语种 × 二级流派」分类';
        patches = filterSet
          ? snap.pendingGenrePatches.filter(p => filterSet.has(p.trackId))
          : snap.pendingGenrePatches;
        break;
      case 'link-sacd-iso-masters':
        title = '标记 SACD .iso 母盘关联';
        patches = [];
        break;
    }

    const receipt = this.store.applyOverlayBatch({
      action: input.kind,
      title,
      patches,
    });
    this.invalidate();
    this.onGovernanceMutated?.();
    return {
      batchId: receipt.batchId,
      kind: input.kind,
      title,
      affectedCount: receipt.affectedCount,
      createdAt: receipt.createdAt,
    };
  }

  undoBatch(batchId: string): { batchId: string; revertedCount: number; preservedConflictCount?: number } {
    const res = this.store.undoBatch(batchId);
    if (res.revertedCount > 0 || (res.preservedConflictCount ?? 0) > 0) {
      this.invalidate();
      this.onGovernanceMutated?.();
    }
    return res;
  }

  listBatches(limit = 20): readonly LibraryGovernanceBatchSummary[] {
    return this.store.listBatches(limit);
  }

  setTrackRole(trackId: string, role: LibraryGovernanceTrackRole): { trackId: string; role: LibraryGovernanceTrackRole } {
    this.store.setTrackRole(trackId, role);
    this.invalidate();
    this.onGovernanceMutated?.();
    return { trackId, role };
  }

  listArtistAliases(): readonly LibraryGovernanceArtistAliasRule[] {
    return this.store.listArtistAliases();
  }

  upsertArtistAlias(aliasDisplay: string, canonicalName: string): LibraryGovernanceArtistAliasRule {
    const rule = this.store.upsertArtistAlias(aliasDisplay, canonicalName);
    this.invalidate();
    return rule;
  }

  deleteArtistAlias(aliasKey: string): boolean {
    const deleted = this.store.deleteArtistAlias(aliasKey);
    if (deleted) this.invalidate();
    return deleted;
  }

  getDurationScanStatus(): LibraryGovernanceDurationJobStatus {
    return { ...this.durationJobStatus };
  }

  startDurationScan(scope?: ScanScope): LibraryGovernanceDurationJobStatus {
    if (this.durationJobStatus.state === 'running') {
      return { ...this.durationJobStatus };
    }
    const assets = scope?.assets;
    const snap = this.getSnapshot(false,scope);
    const targets = assets ? snap.durationTargets.filter(t => assets.has(t.assetId)) : snap.durationTargets;
    const now = Date.now();
    this.durationJobAbort = false;
    this.durationJobStatus = {
      state: targets.length > 0 ? 'running' : 'completed',
      totalTracks: snap.health.effectivePlayableTracks,
      cachedCount: snap.health.durationResolvedCount,
      scannedInRun: 0,
      resolvedInRun: 0,
      skippedInRun: 0,
      startedAt: now,
      updatedAt: now,
    };

    if (targets.length === 0) {
      return { ...this.durationJobStatus };
    }

    this.durationJobPromise = (async () => {
      const BATCH_SIZE = 25;
      try {
        for (let i = 0; i < targets.length; i += BATCH_SIZE) {
          if (this.playbackBusy()) await this.yieldToPlayback(() => this.durationJobAbort);
          if (this.durationJobAbort) {
            this.durationJobStatus = {
              ...this.durationJobStatus,
              state: 'stopped',
              updatedAt: Date.now(),
            };
            return;
          }
          const slice = targets.slice(i, i + BATCH_SIZE);
          const parsedResults = await Promise.all(
            slice.map(async item => ({ item, parsed: await parseAudioHeaderDuration(item.fullPath) })),
          );
          const toPersist: DurationCacheRecord[] = [];
          const scannedAt = Date.now();
          let resolvedDelta = 0;
          let skippedDelta = 0;
          for (const { item, parsed } of parsedResults) {
            if (parsed && parsed.durationMs > 0) {
              resolvedDelta += 1;
              toPersist.push({
                assetId: item.assetId,
                relative: item.relative,
                durationMs: parsed.durationMs,
                ...(parsed.sampleRate !== undefined ? { sampleRate: parsed.sampleRate } : {}),
                ...(parsed.bitDepth !== undefined ? { bitDepth: parsed.bitDepth } : {}),
                ...(parsed.channels !== undefined ? { channels: parsed.channels } : {}),
                scannedAt,
              });
            } else {
              skippedDelta += 1;
              // 写入哨兵 -1，标记该文件头已扫描且无有效时长信息，避免扫描完成后永远卡在「继续后台扫描」
              toPersist.push({
                assetId: item.assetId,
                relative: item.relative,
                durationMs: -1,
                scannedAt,
              });
            }
          }
          if (toPersist.length > 0) {
            this.store.upsertDurations(toPersist);
          }
          this.durationJobStatus = {
            ...this.durationJobStatus,
            cachedCount: this.durationJobStatus.cachedCount + resolvedDelta,
            scannedInRun: this.durationJobStatus.scannedInRun + slice.length,
            resolvedInRun: this.durationJobStatus.resolvedInRun + resolvedDelta,
            skippedInRun: this.durationJobStatus.skippedInRun + skippedDelta,
            updatedAt: Date.now(),
          };
          // 让出事件循环，绝不阻塞播放与 UI 响应
          await new Promise(resolve => setTimeout(resolve, 12));
        }

        this.durationJobStatus = {
          ...this.durationJobStatus,
          state: 'completed',
          updatedAt: Date.now(),
        };
        this.invalidate();
        this.onGovernanceMutated?.();
      } catch (err) {
        this.durationJobStatus = {
          ...this.durationJobStatus,
          state: 'error',
          error: err instanceof Error ? err.message : String(err),
          updatedAt: Date.now(),
        };
      } finally {
        this.durationJobPromise = null;
      }
    })();

    return { ...this.durationJobStatus };
  }

  stopDurationScan(): LibraryGovernanceDurationJobStatus {
    this.durationJobAbort = true;
    if (this.durationJobStatus.state === 'running') {
      this.durationJobStatus = {
        ...this.durationJobStatus,
        state: 'stopped',
        updatedAt: Date.now(),
      };
    }
    return { ...this.durationJobStatus };
  }

  private async fetchPreviewDataUrl(url: string): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const resp = await this.fetchImpl(url, { signal: controller.signal });
      if (!resp.ok) return url;
      const ab = await resp.arrayBuffer();
      if (ab.byteLength <= 0 || ab.byteLength > 600_000) return url;
      const buf = Buffer.from(ab);
      const info = inspectImageHeader(buf);
      if (!info) return url;
      return `data:${info.mime};base64,${buf.toString('base64')}`;
    } catch {
      return url;
    } finally {
      clearTimeout(timer);
    }
  }

  private async searchItunesCollectionSummaries(
    term: string,
    limit: number,
    allowOnlineCheck?: () => boolean,
  ): Promise<Array<{
    collectionId: number;
    collectionName: string;
    artistName: string;
    artworkUrl100?: string;
    country: 'hk' | 'tw' | 'us';
  }>> {
    const fetchOneCountry = async (country: 'hk' | 'tw' | 'us') => {
      if (allowOnlineCheck && !allowOnlineCheck()) return [];
      const url = `https://itunes.apple.com/search?media=music&entity=album&limit=${limit}&country=${country}&term=${encodeURIComponent(term)}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 8000);
      try {
        const resp = await this.fetchImpl(url, { signal: controller.signal });
        if (!resp.ok) return [];
        const json = await resp.json() as {
          results?: Array<{
            collectionId?: number;
            collectionName?: string;
            artistName?: string;
            artworkUrl100?: string;
          }>;
        };
        return (json.results ?? [])
          .filter(r => typeof r.collectionId === 'number' && r.collectionId > 0)
          .map(r => ({
            collectionId: r.collectionId!,
            collectionName: r.collectionName ?? term,
            artistName: r.artistName ?? '',
            ...(r.artworkUrl100 ? { artworkUrl100: r.artworkUrl100 } : {}),
            country,
          }));
      } catch {
        return [];
      } finally {
        clearTimeout(timer);
      }
    };

    // Apple Music 港区/台区对华语与粤语专辑覆盖最全（country=cn 已长期返回空）
    if (allowOnlineCheck && !allowOnlineCheck()) return [];
    const [hk, tw] = await Promise.all([fetchOneCountry('hk'), fetchOneCountry('tw')]);
    const merged: Array<{
      collectionId: number;
      collectionName: string;
      artistName: string;
      artworkUrl100?: string;
      country: 'hk' | 'tw' | 'us';
    }> = [];
    const seenIds = new Set<number>();
    for (const item of [...hk, ...tw]) {
      if (seenIds.has(item.collectionId)) continue;
      seenIds.add(item.collectionId);
      merged.push(item);
    }
    if (merged.length === 0 && (!allowOnlineCheck || allowOnlineCheck())) {
      const us = await fetchOneCountry('us');
      for (const item of us) {
        if (seenIds.has(item.collectionId)) continue;
        seenIds.add(item.collectionId);
        merged.push(item);
      }
    }
    return merged;
  }

  async searchAlbumCovers(input: {
    query: string;
    artist?: string | undefined;
    album?: string | undefined;
    skipPreviewHydration?: boolean | undefined;
    allowOnlineCheck?: (() => boolean) | undefined;
  }): Promise<readonly LibraryGovernanceCoverCandidate[]> {
    const allowOnline = input.allowOnlineCheck;
    if (allowOnline && !allowOnline()) return [];
    const queryVariants = buildOnlineSearchQueries(input.query, input.artist, input.album);
    if (queryVariants.length === 0) return [];
    const rawCandidates: LibraryGovernanceCoverCandidate[] = [];
    const seenUrls = new Set<string>();

    for (const q of queryVariants) {
      if (allowOnline && !allowOnline()) break;
      // 1 & 2. 并行检索 Apple Music（港/台/美区）与网易云（若已配置且 4 秒内返回），避免慢源阻塞快源
      const [itunesItems, neteaseAlbums] = await Promise.all([
        this.searchItunesCollectionSummaries(q, 8, allowOnline),
        this.netease && (!allowOnline || allowOnline())
          ? Promise.race([
              this.netease.searchAlbums(q, { limit: 8, offset: 0 }).then(p => p.items).catch(() => []),
              new Promise<readonly AlbumSummary[]>(resolve => setTimeout(() => resolve([]), 4000)),
            ])
          : Promise.resolve<readonly AlbumSummary[]>([]),
      ]);
      if (allowOnline && !allowOnline()) break;

      for (const item of itunesItems) {
        if (!item.artworkUrl100) continue;
        const highRes = item.artworkUrl100.replace(/100x100bb/u, '1000x1000bb');
        const preview = item.artworkUrl100.replace(/100x100bb/u, '300x300bb');
        if (seenUrls.has(highRes)) continue;
        seenUrls.add(highRes);
        rawCandidates.push({
          id: `itunes:${item.collectionId}`,
          source: 'itunes',
          sourceLabel: `Apple Music (${item.country.toUpperCase()})`,
          albumName: item.collectionName,
          artistName: item.artistName,
          imageUrl: highRes,
          previewUrl: preview,
          width: 1000,
          height: 1000,
        });
      }

      for (const album of neteaseAlbums) {
        if (!album.artworkUrl) continue;
        const highRes = album.artworkUrl.replace(/^http:\/\//u, 'https://');
        if (seenUrls.has(highRes)) continue;
        seenUrls.add(highRes);
        rawCandidates.push({
          id: `netease:${album.id}`,
          source: 'netease',
          sourceLabel: '网易云音乐',
          albumName: album.name,
          artistName: album.artistName,
          imageUrl: highRes,
          previewUrl: highRes.includes('?') ? highRes : `${highRes}?param=300y300`,
        });
      }

      // 3. Deezer 公共专辑库兜底（免密钥、1000×1000 官方封面，补全独立/内地/欧美发行）
      if (rawCandidates.length < 4 && (!allowOnline || allowOnline())) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 7000);
        try {
          const resp = await this.fetchImpl(
            `https://api.deezer.com/search/album?limit=6&q=${encodeURIComponent(q)}`,
            { signal: ctrl.signal },
          );
          if (resp.ok) {
            const json = await resp.json() as {
              data?: Array<{
                id?: number;
                title?: string;
                artist?: { name?: string };
                cover_xl?: string;
                cover_big?: string;
                cover_medium?: string;
              }>;
            };
            for (const alb of json.data ?? []) {
              if (!Number.isSafeInteger(alb.id) || !alb.id || alb.id<1) continue;
              const highRes = alb.cover_xl || alb.cover_big;
              if (!highRes || seenUrls.has(highRes)) continue;
              seenUrls.add(highRes);
              rawCandidates.push({
                id: `deezer:${alb.id ?? rawCandidates.length}`,
                source: 'deezer',
                sourceLabel: 'Deezer',
                albumName: alb.title || q,
                artistName: alb.artist?.name || '',
                imageUrl: highRes,
                previewUrl: alb.cover_medium || highRes,
                width: 1000,
                height: 1000,
              });
            }
          }
        } catch {
          // ignore Deezer network failure
        } finally {
          clearTimeout(timer);
        }
      }

      if (rawCandidates.length >= 4) break;
    }

    // 在后端并行预取 300×300 缩略图为 data: URL，严格兼容桌面端 CSP 且确保弹窗即时出图；
    // 后台批处理模式无需弹窗预览图，跳过 12 次冗余图片下载！
    const limited = rawCandidates.slice(0, 12);
    if (input.skipPreviewHydration) {
      return rawCandidates;
    }
    const hydrated = await Promise.all(limited.map(async cand => {
      if (cand.source === 'netease' || cand.previewUrl.startsWith('data:')) return cand;
      const previewDataUrl = await this.fetchPreviewDataUrl(cand.previewUrl);
      return { ...cand, previewUrl: previewDataUrl };
    }));
    return hydrated;
  }

  /** 目录级私有/源写封面落库前校验：同一目录混放不同专辑、年份或发行版本时拒绝整目录覆盖。 */
  private assertDirectorySingleReleaseForCover(rootId: string, cleanRelDir: string): void {
    // 只核对当前目录，避免点一次换图就同步重建全库快照。
    const members = this.withReadOnlyDb<RawTrack[]>(this.collectionDbPath,[], db => {
      const rel = cleanRelDir ? cleanRelDir + '/' : '';
      const rows = db.prepare(`SELECT t.id FROM local_catalog_assets a JOIN local_catalog_tracks t ON a.id=t.asset_id
        WHERE a.root_id=? AND a.relative>=? AND a.relative<? AND instr(substr(a.relative,length(?)+1),'/')=0`)
        .all(rootId,rel,rel ? cleanRelDir+'0' : '\u{10ffff}',rel);
      const ids = new Set(rows.map(row=>String(row.id)));
      const bindings = libraryBindings(db);
      const scope: ScanScope = {tracks:ids,neighbors:ids,assets:new Set(),directories:new Set(),neighborAssets:new Set()};
      return [...this.catalogueTracks(db,bindings,new Map(),this.catalogueRoots(db,bindings),scope)];
    });
    if (!members.length) throw new Error('该目录没有可核对的曲目，请先刷新入库记录');
    const overlays = this.store.getAllOverlays(new Set(members.map(t=>t.trackId)));
    const targetDirKey = `${rootId}\0${cleanRelDir.normalize('NFC')}`;
    const releases = new Set<string>();
    const editions = new Set<string>();
    const years = new Set<number>();
    for (const t of members) {
      if (t.dirKey.normalize('NFC') !== targetDirKey) continue;
      const ov = overlays.get(t.trackId);
      if (ov?.role === 'whole_disc_master' || ov?.role === 'sacd_iso_master') continue;
      const rel = (ov?.album ?? t.rawAlbum)?.normalize('NFKC').trim().toLowerCase();
      if (rel) releases.add(rel);
      const ed = ov?.editionLabel?.normalize('NFKC').trim().toLowerCase();
      if (ed) editions.add(ed);
      const yr = ov?.year ?? t.rawYear;
      if (typeof yr === 'number' && yr > 0) years.add(yr);
    }
    if (releases.size > 1 || editions.size > 1 || years.size > 1) {
      throw new Error('该目录混放了多个不同专辑、年份或发行版本，为避免跨版误覆盖封面，已拦截整目录换封面。');
    }
  }

  async applyAlbumCover(input: {
    manual?: boolean | undefined;
    rootId: string;
    relativeDir: string;
    imageUrl: string;
    sourceLabel?: string | undefined;
    overwriteExisting?: boolean | undefined;
    deferInvalidate?: boolean | undefined;
    minResolutionPx?: number | undefined;
    maxAspectDiff?: number | undefined;
    privateOnly?: boolean | undefined;
  }): Promise<{ applied: boolean; filePath: string; width: number; height: number; dataUrl?: string }> {
    const root = this.getRootByIdFast(input.rootId);
    if (!root || !root.path) {
      throw new Error('未找到对应的本地曲库根目录');
    }

    const cleanRelDir = input.relativeDir.replace(/^\/+/u, '');
    if (cleanRelDir.split('/').some(seg => seg === '..')) {
      throw new Error('非法的相对目录路径');
    }
    const targetDir = path.resolve(root.path, cleanRelDir);
    const normalizedRoot = path.resolve(root.path);
    if (targetDir !== normalizedRoot && !targetDir.startsWith(`${normalizedRoot}${path.sep}`)) {
      throw new Error('目标专辑目录越界，已拒绝写入');
    }

    const stat = await fsp.stat(targetDir).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      throw new Error(`专辑目录不存在：${targetDir}`);
    }

    this.assertDirectorySingleReleaseForCover(input.rootId, cleanRelDir);

    // 默认绝不覆盖已有封面，除非显式勾选升级覆盖（低分辨率/非方形升级场景）
    const albumKey = `${input.rootId}:${cleanRelDir}`;
    if (!input.overwriteExisting) {
      for (const name of EXISTING_COVER_FILENAMES) {
        const candidatePath = path.join(targetDir, name);
        if (fs.existsSync(candidatePath)) {
          throw new Error(`该专辑目录已存在封面文件 ${name}；如需替换请勾选覆盖升级`);
        }
      }
      if (this.store.getAllArtworkOverrides().has(`${input.rootId}\0${cleanRelDir}`)) {
        throw new Error('该专辑目录已存在封面文件（数据库叠加记录）；如需替换请勾选覆盖升级');
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15_000);
    let imageBuf: Buffer;
    try {
      const resp = await this.fetchImpl(input.imageUrl, { signal: controller.signal });
      if (!resp.ok) {
        throw new Error(`封面下载失败（HTTP ${resp.status}）`);
      }
      const ab = await resp.arrayBuffer();
      if (ab.byteLength === 0 || ab.byteLength > 8 * 1024 * 1024) {
        throw new Error('封面文件大小异常（需在 1B – 8MB 之间）');
      }
      imageBuf = Buffer.from(ab);
    } finally {
      clearTimeout(timer);
    }

    const info = inspectImageHeader(imageBuf);
    if (!info) {
      throw new Error('下载的图片不是有效的 JPEG 或 PNG 封面');
    }
    if (input.minResolutionPx && Math.min(info.width, info.height) < input.minResolutionPx) {
      throw new Error(`下载封面分辨率不足（${info.width}×${info.height} < ${input.minResolutionPx}px）`);
    }
    if (input.maxAspectDiff !== undefined) {
      const maxS = Math.max(1, info.width, info.height);
      const minS = Math.min(info.width, info.height);
      if ((maxS - minS) / maxS > input.maxAspectDiff) {
        throw new Error(`下载封面非方图（${info.width}×${info.height}）`);
      }
    }

    // Audit #06: When controlled source writes are disabled (default) or privateOnly is requested (auto pipeline),
    // store purely in Mousa app-data DB path with ZERO mutation to the user's music folder.
    let destPath: string;
    if (!input.manual && this.store.manualValue('artwork',albumKey)) throw new Error('已保留手选封面');
    if (!input.manual && !input.privateOnly && this.isSourceWriteEnabled()) {
      const fileName = info.ext === '.png' ? 'cover.png' : 'cover.jpg';
      destPath = path.join(targetDir, fileName);
      await this.writeControlledSourceFile(destPath, imageBuf, 'artwork', '写入源目录专辑封面');
    } else {
      destPath = await this.saveDbOnlyAlbumCover(imageBuf, info.ext);
      if(input.privateOnly && (info.mime!=='image/jpeg' || Math.max(info.width,info.height)>1200 || imageBuf.length>1024*1024)) {
        await warmPrivatePreview(this.store.dbPath,destPath,sha256Hex(imageBuf));
      }
    }

    if(input.privateOnly && !input.overwriteExisting && this.store.getAllArtworkOverrides().has(input.rootId+'\0'+cleanRelDir)) {
      throw new Error('此专辑已有新选择，保留当前封面');
    }
    this.store.upsertArtworkOverride({
      albumKey,
      rootId: input.rootId,
      relativeDir: cleanRelDir,
      filePath: destPath,
      sourceLabel: input.sourceLabel || 'online-cover',
      width: info.width,
      height: info.height,
      updatedAt: Date.now(),
    }, input.manual);

    if (!input.deferInvalidate) {
      this.invalidate();
      this.onGovernanceMutated?.();
    }

    const dataUrl = imageBuf.byteLength <= 1_500_000
      ? `data:${info.mime};base64,${imageBuf.toString('base64')}`
      : undefined;

    return {
      applied: true,
      filePath: destPath,
      width: info.width,
      height: info.height,
      ...(dataUrl ? { dataUrl } : {}),
    };
  }

  private resolveSafeTrackPaths(track: Pick<RawTrack, 'rootPath' | 'relative'>): { sourcePath: string; targetDir: string; targetDirRelative: string } {
    if (!track.rootPath) {
      throw new Error('未找到对应的本地曲库根目录路径');
    }
    const cleanRel = track.relative.replace(/^\/+/u, '');
    if (cleanRel.split('/').some(seg => seg === '..')) {
      throw new Error('非法的音频相对路径');
    }
    const normalizedRoot = path.resolve(track.rootPath);
    const sourcePath = path.resolve(normalizedRoot, cleanRel);
    const targetDir = path.dirname(sourcePath);
    if (sourcePath !== normalizedRoot && !sourcePath.startsWith(`${normalizedRoot}${path.sep}`)) {
      throw new Error('源音频路径越界，已拒绝操作');
    }
    if (targetDir !== normalizedRoot && !targetDir.startsWith(`${normalizedRoot}${path.sep}`)) {
      throw new Error('输出专辑目录越界，已拒绝操作');
    }
    return { sourcePath, targetDir, targetDirRelative: getRelativeDir(cleanRel) };
  }

  async previewCueSplit(trackId: string): Promise<LibraryGovernanceCueSplitPreview> {
    const snap = this.getSnapshot(false);
    const track = snap.tracksById.get(trackId);
    if (!track) {
      throw new Error('未找到对应的整轨曲目记录');
    }
    const { sourcePath, targetDir, targetDirRelative } = this.resolveSafeTrackPaths(track);
    if (!fs.existsSync(sourcePath)) {
      throw new Error(`源整轨文件当前不可访问（请确认硬盘或 NAS 已挂载）：${track.relative}`);
    }

    const aliasByKey = new Map<string, string>();
    for (const r of this.store.listArtistAliases()) {
      aliasByKey.set(r.aliasKey, r.canonicalName);
    }
    const cleanText = (val: string | undefined): string => {
      if (!val) return '';
      const trimmed = val.trim();
      if (!trimmed) return '';
      return repairMojibake(trimmed)?.repaired ?? trimmed;
    };
    const canonicalizeArtist = (raw: string): string => {
      const c = cleanText(raw);
      if (!c) return '';
      return aliasByKey.get(normalizeArtistAliasKey(c)) ?? c;
    };

    let cueData = this.withReadOnlyDb<{
      cueRelativePath: string;
      albumTitle?: string;
      albumPerformer?: string;
      year?: number;
      tracks: Array<{ trackNumber: number; index01Frames: number; title?: string; performer?: string }>;
    } | null>(this.collectionDbPath, null, db => {
      const latest = db.prepare(
        'SELECT snapshot_id FROM local_cue_tracks WHERE asset_id = ? ORDER BY rowid DESC LIMIT 1',
      ).get(track.assetId) as { snapshot_id: string } | undefined;
      if (!latest) return null;
      const rows = db.prepare(
        'SELECT ordinal, data FROM local_cue_tracks WHERE snapshot_id = ? AND asset_id = ? ORDER BY ordinal ASC',
      ).all(latest.snapshot_id, track.assetId) as Array<{ ordinal: number; data: string }>;
      if (rows.length < 2) return null;

      let cueRelativePath = '';
      let albumTitle: string | undefined;
      let albumPerformer: string | undefined;
      try {
        const srcRow = db.prepare('SELECT relative, data FROM local_cue_sources WHERE id = ?').get(latest.snapshot_id) as {
          relative: string;
          data: string;
        } | undefined;
        if (srcRow) {
          cueRelativePath = srcRow.relative;
          const parsed = safeJson<{ item?: { result?: { albumTitle?: string; albumPerformer?: string } } }>(srcRow.data, {});
          albumTitle = parsed.item?.result?.albumTitle;
          albumPerformer = parsed.item?.result?.albumPerformer;
        }
      } catch {
        // ignore missing local_cue_sources in minimal test DB
      }

      const cueTracks: Array<{ trackNumber: number; index01Frames: number; title?: string; performer?: string }> = [];
      for (const r of rows) {
        const d = safeJson<{ trackNumber?: number; index01Frames?: number; title?: string; performer?: string }>(r.data, {});
        if (typeof d.index01Frames !== 'number' || !Number.isSafeInteger(d.index01Frames) || d.index01Frames < 0) continue;
        cueTracks.push({
          trackNumber: typeof d.trackNumber === 'number' && d.trackNumber > 0 ? d.trackNumber : r.ordinal + 1,
          index01Frames: d.index01Frames,
          ...(typeof d.title === 'string' ? { title: d.title } : {}),
          ...(typeof d.performer === 'string' ? { performer: d.performer } : {}),
        });
      }
      return cueTracks.length >= 2
        ? { cueRelativePath, ...(albumTitle ? { albumTitle } : {}), ...(albumPerformer ? { albumPerformer } : {}), tracks: cueTracks }
        : null;
    });

    // 若原库 CUE 曾因 UNBOUND_FILE / GBK 编码 / 非标指令而失败，自动启用宽容 CUE 解析器从磁盘救活
    if (!cueData) {
      let candidateCueRel = snap.rescuedCuePathByTrackId.get(trackId);
      let candidateCueFull = candidateCueRel ? path.resolve(track.rootPath, candidateCueRel) : '';
      if (!candidateCueFull || !fs.existsSync(candidateCueFull)) {
        try {
          const entries = fs.readdirSync(targetDir);
          const cueFile = entries.find(f => /\.cue$/iu.test(f));
          if (cueFile) {
            candidateCueFull = path.join(targetDir, cueFile);
            candidateCueRel = targetDirRelative ? `${targetDirRelative}/${cueFile}` : cueFile;
          }
        } catch {
          // ignore readdir failure
        }
      }
      if (candidateCueFull && fs.existsSync(candidateCueFull)) {
        const rescued = await parseTolerantCueFile(candidateCueFull);
        if (rescued) {
          cueData = {
            cueRelativePath: candidateCueRel || path.basename(candidateCueFull),
            ...(rescued.albumTitle ? { albumTitle: rescued.albumTitle } : {}),
            ...(rescued.albumPerformer ? { albumPerformer: rescued.albumPerformer } : {}),
            ...(rescued.year !== undefined ? { year: rescued.year } : {}),
            tracks: rescued.tracks.map(t => ({
              trackNumber: t.trackNumber,
              index01Frames: t.index01Frames,
              ...(t.title ? { title: t.title } : {}),
              ...(t.performer ? { performer: t.performer } : {}),
            })),
          };
        }
      }
    }

    if (!cueData) {
      throw new Error('该音轨没有可用的多曲 CUE 分轨索引表，可使用「生成虚拟 CUE」功能');
    }

    const overlays = this.store.getAllOverlays();
    const ov = overlays.get(trackId);
    const durations = this.store.getAllDurations();
    const cachedDurVal = durations.get(track.assetId)?.durationMs;
    let totalDurationMs = (cachedDurVal !== undefined && cachedDurVal > 0 ? cachedDurVal : undefined) ?? track.rawDurationMs;
    if (!totalDurationMs) {
      const parsedHeader = await parseAudioHeaderDuration(sourcePath);
      if (parsedHeader?.durationMs) totalDurationMs = parsedHeader.durationMs;
    }

    const discAlbum = cleanText(cueData.albumTitle) || cleanText(ov?.album) || cleanText(track.rawAlbum) || path.basename(targetDir);
    const discArtist = canonicalizeArtist(cueData.albumPerformer || ov?.canonicalArtist || ov?.artist || track.rawArtist || '') || '未知艺人';
    const discYear = cueData.year ?? ov?.year ?? track.rawYear;

    const actualFormat = await detectActualAudioFormat(sourcePath, track.audioFormat);
    const spec = resolveCueSplitOutputSpec(actualFormat);
    // 多碟同目录防撞名保护（如王菲 2CD 两碟首轨同名）：同目录存在多份 .cue 时自动提取 CD1/CD2 碟号前缀
    let discPrefix: string | undefined;
    try {
      const cueFiles = fs.readdirSync(targetDir).filter(f => /\.cue$/iu.test(f));
      if (cueFiles.length > 1) {
        const nameHint = `${path.basename(sourcePath)} ${cueData.cueRelativePath}`;
        const mDisc = /(?:cd|disc|disk)\s*0*(\d{1,2})/iu.exec(nameHint);
        if (mDisc) {
          discPrefix = `CD${mDisc[1]}`;
        } else {
          const sortedCues = [...cueFiles].sort((a, b) => a.localeCompare(b));
          const cueBase = path.basename(cueData.cueRelativePath);
          const idx = sortedCues.indexOf(cueBase);
          discPrefix = `CD${idx >= 0 ? idx + 1 : 1}`;
        }
      }
    } catch {
      // ignore readdir failure
    }
    const usedNames = new Set<string>();
    const plannedTracks: LibraryGovernanceCueSplitTrackPlan[] = [];

    for (let i = 0; i < cueData.tracks.length; i += 1) {
      const ct = cueData.tracks[i]!;
      const next = cueData.tracks[i + 1];
      const title = cleanText(ct.title) || `Track ${String(ct.trackNumber).padStart(2, '0')}`;
      const artist = canonicalizeArtist(ct.performer || '') || discArtist;

      let fileName = sanitizeTrackFileName(ct.trackNumber, title, spec.outputExtension, discPrefix);
      let suffix = 2;
      while (usedNames.has(fileName.toLowerCase())) {
        const ext = spec.outputExtension;
        fileName = `${fileName.slice(0, -ext.length)} (${suffix++})${ext}`;
      }
      usedNames.add(fileName.toLowerCase());

      const startMs = Math.round((ct.index01Frames / 75) * 1000);
      const endCdFrames = next ? next.index01Frames : undefined;
      const endMs = endCdFrames !== undefined ? Math.round((endCdFrames / 75) * 1000) : totalDurationMs;
      const durationMs = endMs !== undefined && endMs > startMs ? endMs - startMs : undefined;
      const alreadyExists = fs.existsSync(path.join(targetDir, fileName));

      plannedTracks.push({
        trackNumber: ct.trackNumber,
        title,
        artist,
        album: discAlbum,
        ...(discYear !== undefined ? { year: discYear } : {}),
        startCdFrames: ct.index01Frames,
        ...(endCdFrames !== undefined ? { endCdFrames } : {}),
        startMs,
        ...(endMs !== undefined ? { endMs } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        outputFileName: fileName,
        alreadyExists,
      });
    }

    return {
      trackId,
      assetId: track.assetId,
      rootId: track.rootId,
      sourceRelativePath: track.relative,
      cueRelativePath: cueData.cueRelativePath,
      targetDirRelative,
      sourceFormat: actualFormat,
      outputFormat: spec.outputFormat,
      outputFormatLabel: spec.outputFormatLabel,
      album: discAlbum,
      artist: discArtist,
      ...(discYear !== undefined ? { year: discYear } : {}),
      totalTracks: plannedTracks.length,
      alreadyExistingCount: plannedTracks.filter(t => t.alreadyExists).length,
      isAlreadyMaster: ov?.role === 'whole_disc_master',
      tracks: plannedTracks,
    };
  }

  async splitWholeDisc(
    input: { trackId: string; markAsMaster?: boolean | undefined },
    signal?: AbortSignal,
  ): Promise<LibraryGovernanceCueSplitReceipt> {
    this.assertSourceWriteAllowed('整轨无损分轨');
    const preview = await this.previewCueSplit(input.trackId);
    const snap = this.getSnapshot(false);
    const track = snap.tracksById.get(input.trackId);
    if (!track) throw new LibraryGovernanceError('INVALID_IPC_REQUEST', '未找到对应的整轨曲目记录');
    const { sourcePath, targetDir, targetDirRelative } = this.resolveSafeTrackPaths(track);

    const execRes = await executeLosslessCueSplit({
      sourcePath,
      targetDir,
      sourceFormat: preview.sourceFormat,
      tracks: preview.tracks,
      signal,
      ...(this.cueNative !== undefined ? { cueNative: this.cueNative } : {}),
    });
    this.diskAudioCountCache.delete(targetDir);

    const shouldMark = input.markAsMaster !== false;
    let markedAsMaster = preview.isAlreadyMaster;
    let batchId: string | undefined;

    // 仅当全部预期分轨均真实新建或通过非空可解码核验、且不存在任何 0 字节/损坏同名残文件时，才允许将整轨归为母带（GV02）
    const allSplitTracksVerified =
      preview.totalTracks > 0 &&
      execRes.invalidExisting.length === 0 &&
      execRes.createdFiles.length + execRes.skippedExisting.length === preview.totalTracks;

    if (shouldMark && !markedAsMaster && allSplitTracksVerified) {
      const receipt = this.store.applyOverlayBatch({
        action: 'cue-split-mark-master',
        title: `无损分轨并归类录音母带：${preview.album}`,
        patches: [{
          trackId: input.trackId,
          role: 'whole_disc_master',
          confidence: 1.0,
          ruleSource: 'cue-split-master',
        }],
      });
      markedAsMaster = true;
      batchId = receipt.batchId;
      this.invalidate();
      this.onGovernanceMutated?.();
    }

    return {
      trackId: input.trackId,
      sourceRelativePath: preview.sourceRelativePath,
      targetDirRelative,
      outputFormat: execRes.outputFormat,
      createdFiles: execRes.createdFiles,
      skippedExisting: execRes.skippedExisting,
      ...(execRes.invalidExisting.length > 0 ? { invalidExisting: execRes.invalidExisting } : {}),
      markedAsMaster,
      ...(batchId ? { batchId } : {}),
    };
  }

  getCueSplitBatchStatus(): LibraryGovernanceCueSplitJobStatus {
    return { ...this.cueSplitJobStatus };
  }

  startCueSplitBatch(input: { trackIds?: readonly string[] | undefined; markAsMaster?: boolean | undefined }): LibraryGovernanceCueSplitJobStatus {
    if (this.cueSplitJobStatus.state === 'running') {
      return { ...this.cueSplitJobStatus };
    }
    const snap = this.getSnapshot(false);
    const allStandalone = snap.buckets['standalone-whole-disc'].filter(item => item.trackId && item.role !== 'whole_disc_master');
    const filterSet = input.trackIds && input.trackIds.length > 0 ? new Set(input.trackIds) : null;
    const targets = filterSet
      ? allStandalone.filter(item => item.trackId && filterSet.has(item.trackId))
      : allStandalone;

    const now = Date.now();
    this.cueSplitJobStatus = {
      state: targets.length > 0 ? 'running' : 'completed',
      totalDiscs: targets.length,
      processedDiscs: 0,
      succeededDiscs: 0,
      failedDiscs: 0,
      createdTracksTotal: 0,
      startedAt: now,
      updatedAt: now,
    };

    if (targets.length === 0) {
      return { ...this.cueSplitJobStatus };
    }

    const controller = new AbortController();
    this.cueSplitAbortController = controller;
    const markAsMaster = input.markAsMaster !== false;

    this.cueSplitJobPromise = (async () => {
      try {
        for (const item of targets) {
          if (controller.signal.aborted) {
            this.cueSplitJobStatus = {
              ...this.cueSplitJobStatus,
              state: 'stopped',
              updatedAt: Date.now(),
            };
            return;
          }
          const label = item.album || item.title || item.relativePath;
          this.cueSplitJobStatus = {
            ...this.cueSplitJobStatus,
            currentDiscLabel: label,
            updatedAt: Date.now(),
          };
          try {
            const res = await this.splitWholeDisc({ trackId: item.trackId!, markAsMaster }, controller.signal);
            this.cueSplitJobStatus = {
              ...this.cueSplitJobStatus,
              processedDiscs: this.cueSplitJobStatus.processedDiscs + 1,
              succeededDiscs: this.cueSplitJobStatus.succeededDiscs + 1,
              createdTracksTotal: this.cueSplitJobStatus.createdTracksTotal + res.createdFiles.length,
              updatedAt: Date.now(),
            };
          } catch (err) {
            if (controller.signal.aborted) {
              this.cueSplitJobStatus = {
                ...this.cueSplitJobStatus,
                state: 'stopped',
                updatedAt: Date.now(),
              };
              return;
            }
            this.cueSplitJobStatus = {
              ...this.cueSplitJobStatus,
              processedDiscs: this.cueSplitJobStatus.processedDiscs + 1,
              failedDiscs: this.cueSplitJobStatus.failedDiscs + 1,
              error: err instanceof Error ? err.message : String(err),
              updatedAt: Date.now(),
            };
          }
        }
        this.cueSplitJobStatus = {
          ...this.cueSplitJobStatus,
          state: 'completed',
          updatedAt: Date.now(),
        };
        this.invalidate();
        this.onGovernanceMutated?.();
      } finally {
        this.cueSplitAbortController = null;
        this.cueSplitJobPromise = null;
      }
    })();

    return { ...this.cueSplitJobStatus };
  }

  stopCueSplitBatch(): LibraryGovernanceCueSplitJobStatus {
    this.cueSplitAbortController?.abort();
    if (this.cueSplitJobStatus.state === 'running') {
      this.cueSplitJobStatus = {
        ...this.cueSplitJobStatus,
        state: 'stopped',
        updatedAt: Date.now(),
      };
    }
    return { ...this.cueSplitJobStatus };
  }

  private buildCanonicalizer(): (raw: string) => string {
    const aliasByKey = new Map<string, string>();
    for (const r of this.store.listArtistAliases()) {
      aliasByKey.set(r.aliasKey, r.canonicalName);
    }
    return (raw: string): string => {
      const trimmed = raw.trim();
      if (!trimmed) return '';
      const fixed = repairMojibake(trimmed)?.repaired ?? trimmed;
      return aliasByKey.get(normalizeArtistAliasKey(fixed)) ?? fixed;
    };
  }

  async searchOnlineAlbums(input: {
    query: string;
    artist?: string | undefined;
    album?: string | undefined;
  }): Promise<readonly LibraryGovernanceOnlineAlbumCandidate[]> {
    const queryVariants = buildOnlineSearchQueries(input.query, input.artist, input.album);
    if (queryVariants.length === 0) return [];
    const results: LibraryGovernanceOnlineAlbumCandidate[] = [];
    const seen = new Set<string>();

    for (const q of queryVariants) {
      // 1. Apple Music / iTunes（港区 + 台区 + 美区兜底）+ Lookup 精确官方曲目顺序与毫秒时长
      try {
        const summaries = await this.searchItunesCollectionSummaries(q, 8);
        const top = summaries.slice(0, 6);
        if (top.length > 0) {
          const lookups = await Promise.all(top.map(async sum => {
            const ctrl = new AbortController();
            const t = setTimeout(() => ctrl.abort(), 8000);
            try {
              const resp = await this.fetchImpl(
                `https://itunes.apple.com/lookup?id=${sum.collectionId}&entity=song&country=${sum.country}`,
                { signal: ctrl.signal },
              );
              if (!resp.ok) return null;
              const json = await resp.json() as {
                results?: Array<{
                  wrapperType?: string;
                  collectionId?: number;
                  collectionName?: string;
                  artistName?: string;
                  releaseDate?: string;
                  artworkUrl100?: string;
                  trackNumber?: number;
                  discNumber?: number;
                  trackName?: string;
                  trackTimeMillis?: number;
                }>;
              };
              const list = json.results ?? [];
              const col = list.find(r => r.wrapperType === 'collection');
              const songRows = list
                .filter(r => r.wrapperType === 'track' && r.trackName)
                .sort((a, b) => ((a.discNumber ?? 1) - (b.discNumber ?? 1)) || ((a.trackNumber ?? 0) - (b.trackNumber ?? 0)));
              if (!col || songRows.length === 0) return null;

              const tracks: LibraryGovernanceOnlineAlbumTrack[] = songRows.map((s, idx) => ({
                trackNumber: idx + 1,
                title: s.trackName!,
                artist: s.artistName || col.artistName || '',
                ...(typeof s.trackTimeMillis === 'number' && s.trackTimeMillis > 0 ? { durationMs: s.trackTimeMillis } : {}),
              }));
              const totalDurationMs = tracks.every(tr => tr.durationMs !== undefined)
                ? tracks.reduce((sumMs, tr) => sumMs + (tr.durationMs ?? 0), 0)
                : undefined;
              const yearParsed = col.releaseDate ? Number.parseInt(col.releaseDate.slice(0, 4), 10) : NaN;
              const year = Number.isSafeInteger(yearParsed) && yearParsed >= 1950 && yearParsed <= 2035 ? yearParsed : undefined;
              const thumbUrl = col.artworkUrl100 ? col.artworkUrl100.replace(/100x100bb/u, '300x300bb') : undefined;
              const artworkUrl = thumbUrl ? await this.fetchPreviewDataUrl(thumbUrl) : undefined;
              const candidate: LibraryGovernanceOnlineAlbumCandidate = {
                id: `itunes:${sum.collectionId}`,
                source: 'itunes',
                sourceLabel: `Apple Music (${sum.country.toUpperCase()})`,
                albumName: col.collectionName || q,
                artistName: col.artistName || '',
                ...(year !== undefined ? { year } : {}),
                ...(artworkUrl ? { artworkUrl } : {}),
                trackCount: tracks.length,
                ...(totalDurationMs !== undefined ? { totalDurationMs } : {}),
                tracks,
              };
              return candidate;
            } catch {
              return null;
            } finally {
              clearTimeout(t);
            }
          }));
          for (const cand of lookups) {
            if (!cand) continue;
            if (!seen.has(cand.id)) {
              seen.add(cand.id);
              results.push(cand);
            }
          }
        }
      } catch {
        // 网络失败时继续尝试网易云 / Deezer
      }

      // 2. 网易云音乐专辑详情（华语/港台覆盖极全）
      if (this.netease && this.netease.getAlbum) {
        try {
          const searchPage = await this.netease.searchAlbums(q, { limit: 5, offset: 0 });
          const details = await Promise.all(searchPage.items.slice(0, 4).map(async item => {
            try {
              const detail = await this.netease!.getAlbum!(item.id, { limit: 100, offset: 0 });
              if (!detail.tracks.items.length) return null;
              const tracks: LibraryGovernanceOnlineAlbumTrack[] = detail.tracks.items.map((tr, idx) => ({
                trackNumber: idx + 1,
                title: tr.title,
                artist: tr.artists.join(' / ') || detail.artistName,
                ...(typeof tr.durationMs === 'number' && tr.durationMs > 0 ? { durationMs: tr.durationMs } : {}),
              }));
              const totalDurationMs = tracks.every(tr => tr.durationMs !== undefined)
                ? tracks.reduce((sumMs, tr) => sumMs + (tr.durationMs ?? 0), 0)
                : undefined;
              const cand: LibraryGovernanceOnlineAlbumCandidate = {
                id: `netease:${detail.id}`,
                source: 'netease',
                sourceLabel: '网易云音乐',
                albumName: detail.name,
                artistName: detail.artistName,
                ...(detail.artworkUrl ? { artworkUrl: detail.artworkUrl.replace(/^http:\/\//u, 'https://') } : {}),
                trackCount: tracks.length,
                ...(totalDurationMs !== undefined ? { totalDurationMs } : {}),
                tracks,
              };
              return cand;
            } catch {
              return null;
            }
          }));
          for (const cand of details) {
            if (!cand) continue;
            if (!seen.has(cand.id)) {
              seen.add(cand.id);
              results.push(cand);
            }
          }
        } catch {
          // 网易云未登录或失败时静默降级
        }
      }

      // 3. Deezer 公共专辑曲目表兜底（精确提供每首秒级时长）
      if (results.length < 3) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 7000);
        try {
          const resp = await this.fetchImpl(
            `https://api.deezer.com/search/album?limit=4&q=${encodeURIComponent(q)}`,
            { signal: ctrl.signal },
          );
          if (resp.ok) {
            const json = await resp.json() as {
              data?: Array<{ id?: number; title?: string; artist?: { name?: string }; cover_medium?: string }>;
            };
            const albumIds = (json.data ?? [])
              .map(a => a.id)
              .filter((id): id is number => typeof id === 'number' && id > 0)
              .slice(0, 3);
            const dzDetails = await Promise.all(albumIds.map(async aid => {
              const c2 = new AbortController();
              const t2 = setTimeout(() => c2.abort(), 7000);
              try {
                const r2 = await this.fetchImpl(`https://api.deezer.com/album/${aid}`, { signal: c2.signal });
                if (!r2.ok) return null;
                const d = await r2.json() as {
                  id?: number;
                  title?: string;
                  release_date?: string;
                  cover_medium?: string;
                  artist?: { name?: string };
                  tracks?: { data?: Array<{ title?: string; duration?: number; artist?: { name?: string } }> };
                };
                const rawTracks = d.tracks?.data ?? [];
                if (!rawTracks.length) return null;
                const tracks: LibraryGovernanceOnlineAlbumTrack[] = rawTracks.map((tr, idx) => ({
                  trackNumber: idx + 1,
                  title: tr.title || `Track ${idx + 1}`,
                  artist: tr.artist?.name || d.artist?.name || '',
                  ...(typeof tr.duration === 'number' && tr.duration > 0 ? { durationMs: tr.duration * 1000 } : {}),
                }));
                const totalDurationMs = tracks.every(tr => tr.durationMs !== undefined)
                  ? tracks.reduce((sumMs, tr) => sumMs + (tr.durationMs ?? 0), 0)
                  : undefined;
                const y = d.release_date ? Number.parseInt(d.release_date.slice(0, 4), 10) : NaN;
                const year = Number.isSafeInteger(y) && y >= 1950 && y <= 2035 ? y : undefined;
                const artworkUrl = d.cover_medium ? await this.fetchPreviewDataUrl(d.cover_medium) : undefined;
                return {
                  id: `deezer:${aid}`,
                  source: 'deezer' as const,
                  sourceLabel: 'Deezer',
                  albumName: d.title || q,
                  artistName: d.artist?.name || '',
                  ...(year !== undefined ? { year } : {}),
                  ...(artworkUrl ? { artworkUrl } : {}),
                  trackCount: tracks.length,
                  ...(totalDurationMs !== undefined ? { totalDurationMs } : {}),
                  tracks,
                } satisfies LibraryGovernanceOnlineAlbumCandidate;
              } catch {
                return null;
              } finally {
                clearTimeout(t2);
              }
            }));
            for (const cand of dzDetails) {
              if (!cand || seen.has(cand.id)) continue;
              seen.add(cand.id);
              results.push(cand);
            }
          }
        } catch {
          // ignore Deezer network failure
        } finally {
          clearTimeout(timer);
        }
      }

      if (results.length >= 3) break;
    }

    return results;
  }

  async buildVirtualCue(input: {
    trackId: string;
    album: LibraryGovernanceOnlineAlbumCandidate;
  }): Promise<LibraryGovernanceVirtualCuePlan> {
    const snap = this.getSnapshot(false);
    const track = snap.tracksById.get(input.trackId);
    if (!track) {
      throw new Error('未找到对应的整轨曲目记录');
    }
    const { sourcePath, targetDir, targetDirRelative } = this.resolveSafeTrackPaths(track);
    if (!fs.existsSync(sourcePath)) {
      throw new Error(`源整轨文件当前不可访问：${track.relative}`);
    }

    const actualFormat = await detectActualAudioFormat(sourcePath, track.audioFormat);
    const scan = await detectAudioSilenceValleys(sourcePath, actualFormat);
    const spec = resolveCueSplitOutputSpec(actualFormat);
    const canonicalizeArtist = this.buildCanonicalizer();
    const { tracks, gaplessWarningCount } = snapTracklistToSilenceValleys({
      album: input.album,
      sourceFormat: track.audioFormat,
      targetDir,
      audioTotalDurationMs: scan.totalDurationMs,
      valleys: scan.valleys,
      canonicalizeArtist,
    });

    const officialTotalDurationMs = input.album.totalDurationMs;
    const durationDeltaMs = officialTotalDurationMs !== undefined
      ? Math.abs(scan.totalDurationMs - officialTotalDurationMs)
      : undefined;

    return {
      trackId: input.trackId,
      sourceRelativePath: track.relative,
      targetDirRelative,
      sourceFormat: actualFormat,
      outputFormat: spec.outputFormat,
      outputFormatLabel: spec.outputFormatLabel,
      album: input.album.albumName,
      artist: canonicalizeArtist(input.album.artistName) || '未知艺人',
      ...(input.album.year !== undefined ? { year: input.album.year } : {}),
      audioTotalDurationMs: scan.totalDurationMs,
      ...(officialTotalDurationMs !== undefined ? { officialTotalDurationMs } : {}),
      ...(durationDeltaMs !== undefined ? { durationDeltaMs } : {}),
      silenceValleyCount: scan.valleys.length,
      gaplessWarningCount,
      tracks,
    };
  }

  async applyVirtualCueSplit(input: {
    trackId: string;
    album: string;
    artist: string;
    year?: number | undefined;
    writeCueFile?: boolean | undefined;
    markAsMaster?: boolean | undefined;
    tracks: readonly {
      trackNumber: number;
      title: string;
      artist: string;
      startMs: number;
      endMs?: number | undefined;
    }[];
  }): Promise<LibraryGovernanceCueSplitReceipt> {
    this.assertSourceWriteAllowed('虚拟 CUE 无损分轨');
    if (!input.tracks.length) {
      throw new LibraryGovernanceError('INVALID_IPC_REQUEST', '虚拟 CUE 分轨列表不能为空，请先添加至少一首曲目切点');
    }
    const snap = this.getSnapshot(false);
    const track = snap.tracksById.get(input.trackId);
    if (!track) throw new LibraryGovernanceError('INVALID_IPC_REQUEST', '未找到对应的整轨曲目记录');
    const { sourcePath, targetDir, targetDirRelative } = this.resolveSafeTrackPaths(track);
    if (!fs.existsSync(sourcePath)) {
      throw new LibraryGovernanceError('INVENTORY_UNAVAILABLE', `源整轨文件当前不可访问：${track.relative}`);
    }

    const actualFormat = await detectActualAudioFormat(sourcePath, track.audioFormat);
    const spec = resolveCueSplitOutputSpec(actualFormat);
    const canonicalizeArtist = this.buildCanonicalizer();
    const discArtist = canonicalizeArtist(input.artist) || '未知艺人';
    const sorted = [...input.tracks].sort((a, b) => a.startMs - b.startMs);
    const usedNames = new Set<string>();

    const plannedTracks: LibraryGovernanceCueSplitTrackPlan[] = sorted.map((tr, idx) => {
      const next = sorted[idx + 1];
      const startCdFrames = Math.max(0, Math.round((tr.startMs / 1000) * 75));
      const endMs = next ? next.startMs : tr.endMs;
      const endCdFrames = next ? Math.max(startCdFrames + 1, Math.round((next.startMs / 1000) * 75)) : undefined;
      let fileName = sanitizeTrackFileName(tr.trackNumber || idx + 1, tr.title, spec.outputExtension);
      let suffix = 2;
      while (usedNames.has(fileName.toLowerCase())) {
        const ext = spec.outputExtension;
        fileName = `${fileName.slice(0, -ext.length)} (${suffix++})${ext}`;
      }
      usedNames.add(fileName.toLowerCase());
      return {
        trackNumber: tr.trackNumber || idx + 1,
        title: tr.title,
        artist: canonicalizeArtist(tr.artist || '') || discArtist,
        album: input.album,
        ...(input.year !== undefined ? { year: input.year } : {}),
        startCdFrames,
        ...(endCdFrames !== undefined ? { endCdFrames } : {}),
        startMs: tr.startMs,
        ...(endMs !== undefined ? { endMs } : {}),
        outputFileName: fileName,
        alreadyExists: fs.existsSync(path.join(targetDir, fileName)),
      };
    });

    // 1. 可选生成并落盘标准 UTF-8 .cue（绝不覆盖已有 .cue）
    let cueFilePath: string | undefined;
    if (input.writeCueFile !== false) {
      const audioBase = path.basename(sourcePath, path.extname(sourcePath));
      const destCue = path.join(targetDir, `${audioBase}.cue`);
      if (!fs.existsSync(destCue)) {
        const cueText = generateStandardCueText({
          audioFileName: path.basename(sourcePath),
          album: input.album,
          artist: discArtist,
          year: input.year,
          tracks: plannedTracks.map(t => ({
            trackNumber: t.trackNumber,
            title: t.title,
            artist: t.artist,
            startMs: t.startMs,
          })),
        });
        await this.writeControlledSourceFile(destCue, cueText, 'cue', '写入源目录 .cue 文件');
        this.failedCueMultiTrackCache.delete(destCue);
        cueFilePath = destCue;
      }
    }

    // 2. 执行无损分轨（WAV -> WAV 逐采样直切，FLAC -> FLAC，APE -> WAV）
    const execRes = await executeLosslessCueSplit({
      sourcePath,
      targetDir,
      sourceFormat: actualFormat,
      tracks: plannedTracks,
      ...(this.cueNative !== undefined ? { cueNative: this.cueNative } : {}),
    });
    this.diskAudioCountCache.delete(targetDir);

    // 3. 自动将原整轨标为录音母带（幂等防重：已是 whole_disc_master 时不重复记批次；存在损坏残文件时不标母带）
    const existingOverlay = this.store.getAllOverlays(new Set([input.trackId])).get(input.trackId);
    const shouldMark = input.markAsMaster !== false;
    let markedAsMaster = existingOverlay?.role === 'whole_disc_master';
    let batchId: string | undefined;
    const allSplitTracksVerified =
      plannedTracks.length > 0 &&
      execRes.invalidExisting.length === 0 &&
      execRes.createdFiles.length + execRes.skippedExisting.length >= plannedTracks.length;
    if (shouldMark && !markedAsMaster && allSplitTracksVerified) {
      const receipt = this.store.applyOverlayBatch({
        action: 'virtual-cue-split-master',
        title: `虚拟 CUE 无损分轨并标为录音母带：${input.album}`,
        patches: [{
          trackId: input.trackId,
          role: 'whole_disc_master',
          album: input.album,
          canonicalArtist: discArtist,
          ...(input.year !== undefined ? { year: input.year } : {}),
          confidence: 1.0,
          ruleSource: 'virtual-cue-split-master',
        }],
      });
      markedAsMaster = true;
      batchId = receipt.batchId;
      this.invalidate();
      this.onGovernanceMutated?.();
    }

    return {
      trackId: input.trackId,
      sourceRelativePath: track.relative,
      targetDirRelative,
      outputFormat: execRes.outputFormat,
      createdFiles: execRes.createdFiles,
      skippedExisting: execRes.skippedExisting,
      ...(execRes.invalidExisting.length > 0 ? { invalidExisting: execRes.invalidExisting } : {}),
      markedAsMaster,
      ...(batchId ? { batchId } : {}),
      ...(cueFilePath ? { cueFilePath } : {}),
    };
  }

  async previewFolderAlign(input: {
    rootId: string;
    relativeDir: string;
    album: LibraryGovernanceOnlineAlbumCandidate;
  }): Promise<LibraryGovernanceFolderAlignPreview> {
    const snap = this.getSnapshot(false);
    let overlays = this.store.getAllOverlays();
    const durations = this.store.getAllDurations();
    const cleanDir = input.relativeDir.replace(/^\/+|\/+$/gu, '');
    const targetDirKey = `${input.rootId}\0${cleanDir}`;

    const folderTracks: RawTrack[] = [];
    for (const t of snap.tracksById.values()) {
      if (t.dirKey !== targetDirKey || t.isCueSegment) continue;
      if (overlays.get(t.trackId)?.role === 'whole_disc_master') continue;
      folderTracks.push(t);
    }

    // 即时补读该目录缺失的 64KB 时长以供精准时长比对
    const enriched = await Promise.all(folderTracks.map(async t => {
      const ov = overlays.get(t.trackId);
      let durMs = durations.get(t.assetId)?.durationMs ?? t.rawDurationMs;
      if (!durMs && t.rootPath) {
        const parsed = await parseAudioHeaderDuration(path.join(t.rootPath, t.relative));
        if (parsed?.durationMs) durMs = parsed.durationMs;
      }
      return {
        trackId: t.trackId,
        relativePath: t.relative,
        audioFormat: t.audioFormat,
        currentTitle: ov?.title ?? t.rawTitle,
        currentArtist: ov?.canonicalArtist ?? ov?.artist ?? t.rawArtist,
        currentAlbum: ov?.album ?? t.rawAlbum,
        currentDurationMs: durMs,
      };
    }));

    const canonicalizeArtist = this.buildCanonicalizer();
    const items = alignFolderTracksToAlbum({
      localTracks: enriched,
      album: input.album,
      canonicalizeArtist,
    });

    return {
      rootId: input.rootId,
      relativeDir: cleanDir,
      albumName: input.album.albumName,
      artistName: canonicalizeArtist(input.album.artistName) || '未知艺人',
      ...(input.album.year !== undefined ? { year: input.album.year } : {}),
      localTrackCount: items.length,
      officialTrackCount: input.album.tracks.length,
      matchedCount: items.filter(i => i.matched).length,
      items,
    };
  }

  async applyFolderAlign(input: {
    rootId: string;
    relativeDir: string;
    album: LibraryGovernanceOnlineAlbumCandidate;
  }): Promise<LibraryGovernanceBatchReceipt> {
    const preview = await this.previewFolderAlign(input);
    const patches = preview.items
      .filter(i => i.matched && i.proposedTitle)
      .map(i => ({
        trackId: i.trackId,
        title: i.proposedTitle!,
        ...(i.proposedArtist ? { artist: i.proposedArtist, canonicalArtist: i.proposedArtist } : {}),
        ...(i.proposedAlbum ? { album: i.proposedAlbum } : {}),
        ...(i.proposedYear !== undefined ? { year: i.proposedYear } : {}),
        confidence: 0.96,
        ruleSource: 'online-album-align',
      }));

    const title = `在线曲目表对齐补全：${preview.albumName}`;
    const receipt = this.store.applyOverlayBatch({
      action: 'folder-album-align',
      title,
      patches,
    });
    this.invalidate();
    this.onGovernanceMutated?.();
    return {
      batchId: receipt.batchId,
      kind: 'infer-missing-metadata',
      title,
      affectedCount: receipt.affectedCount,
      createdAt: receipt.createdAt,
    };
  }

  // ==================== v5.7.0 新增：全链路治理闭环能力 ====================

  private scheduleWarmSnapshotDiskFacts(
    cuePaths: readonly string[],
    dirPaths: readonly string[],
    singleFiles: readonly [string, string][],
  ): void {
    if (this.snapshotDiskWarmPromise || this.genreClosed) return;
    if (cuePaths.length === 0 && dirPaths.length === 0 && singleFiles.length === 0) return;
    this.snapshotDiskWarmPromise = (async () => {
      const CONCURRENCY = 6;
      let changed = false;

      const runPool = async <T>(items: readonly T[], task: (item: T) => Promise<void>): Promise<void> => {
        let cursor = 0;
        const worker = async (): Promise<void> => {
          while (!this.genreClosed && cursor < items.length) {
            if (this.playbackBusy()) await this.yieldToPlayback(() => this.genreClosed);
            if (this.genreClosed) return;
            const idx = cursor++;
            await task(items[idx]!);
          }
        };
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, () => worker()));
      };

      await runPool(cuePaths, async (cuePath) => {
        if (this.failedCueMultiTrackCache.has(cuePath)) return;
        const hasMulti = await cueFileHasMultipleTracksAsync(cuePath);
        this.failedCueMultiTrackCache.set(cuePath, hasMulti);
        if (hasMulti) changed = true;
      });

      await runPool(dirPaths, async (dirPath) => {
        if (this.diskAudioCountCache.has(dirPath)) return;
        const count = await countDiskAudioFilesInDirAsync(dirPath);
        this.diskAudioCountCache.set(dirPath, count);
        if (count > 0) changed = true;
      });

      await runPool(singleFiles, async ([assetId, fullPath]) => {
        if (this.singleFileSizeCache.has(assetId)) return;
        let size = -1;
        try {
          size = (await fsp.stat(fullPath)).size;
        } catch {
          size = -1;
        }
        this.singleFileSizeCache.set(assetId, size);
        if (size >= 150 * 1024 * 1024) changed = true;
      });

      if (changed && !this.genreClosed) {
        this.cachedSnapshot = null;
      }
    })().finally(() => {
      this.snapshotDiskWarmPromise = null;
    });
  }

  private scheduleWarmLrcCache(entries: readonly [string, string][], forceRefresh = false): void {
    if (this.lrcWarmPromise || this.genreClosed || entries.length === 0) return;
    const batch = [...entries];
    this.lrcWarmRemainingDirs = batch.length;
    this.lrcWarmPromise = (async () => {
      const CONCURRENCY = 8;
      let cursor = 0;
      const pendingPersist: Array<{ dirKey: string; stems: string[]; scannedAt: number }> = [];
      const flushPersist = () => {
        if (pendingPersist.length === 0) return;
        const slice = pendingPersist.splice(0, pendingPersist.length);
        try {
          this.store.upsertDirLrcIndexBatch(slice);
        } catch {
          // non-fatal persistence error
        }
      };
      const worker = async () => {
        while (!this.genreClosed && cursor < batch.length) {
          if (this.playbackBusy()) await this.yieldToPlayback(() => this.genreClosed);
          if (this.genreClosed) return;
          const idx = cursor++;
          const [dirKey, dirFull] = batch[idx]!;
          if (!forceRefresh && !this.lrcDirReadFailedUntil.has(dirKey) && this.dirLrcStemsCache.has(dirKey)) {
            this.lrcWarmRemainingDirs = Math.max(0, this.lrcWarmRemainingDirs - 1);
            continue;
          }
          const stems = new Set<string>();
          let readOk = false;
          try {
            const names = await fsp.readdir(dirFull);
            for (const f of names) {
              if (f.toLowerCase().endsWith('.lrc')) {
                stems.add(f.slice(0, -4).normalize('NFC').toLowerCase());
              }
            }
            readOk = true;
          } catch {
            // GV03: 区分目录不可读与确实为空；读盘失败不写入 SQLite 持久缓存，待挂载恢复或手动刷新后自动重试
            this.lrcDirReadFailedUntil.set(dirKey, Date.now() + 60_000);
          }
          if (readOk) {
            this.lrcDirReadFailedUntil.delete(dirKey);
            this.dirLrcStemsCache.set(dirKey, stems);
            pendingPersist.push({ dirKey, stems: [...stems], scannedAt: Date.now() });
          }
          this.lrcWarmRemainingDirs = Math.max(0, this.lrcWarmRemainingDirs - 1);
          if (pendingPersist.length >= 250) {
            flushPersist();
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batch.length) }, () => worker()));
      flushPersist();
      this.lrcWarmRemainingDirs = 0;
      this.invalidate();
    })().finally(() => {
      this.lrcWarmRemainingDirs = 0;
      this.lrcWarmPromise = null;
    });
  }

  resolvePath(input: { rootId: string; relativePath: string }): { fullPath: string; exists: boolean } {
    const root = this.getRootByIdFast(input.rootId);
    if (!root || !root.path) {
      throw new Error('未找到对应的本地曲库根目录');
    }
    const cleanRel = input.relativePath.replace(/^\/+/u, '');
    if (cleanRel.split('/').some(seg => seg === '..')) {
      throw new Error('非法的相对路径');
    }
    const normalizedRoot = path.resolve(root.path);
    const fullPath = cleanRel ? path.resolve(normalizedRoot, cleanRel) : normalizedRoot;
    if (fullPath !== normalizedRoot && !fullPath.startsWith(`${normalizedRoot}${path.sep}`)) {
      throw new Error('路径越界，已拒绝定位');
    }
    return { fullPath, exists: fs.existsSync(fullPath) };
  }

  updateTrackMetadata(input: {
    trackId: string;
    albumTrackIds?: readonly string[] | undefined;
    title?: string | undefined;
    artist?: string | undefined;
    album?: string | undefined;
    year?: number | null | undefined;
    editionLabel?: string | null | undefined;
    language?: string | null | undefined;
    region?: string | null | undefined;
    primaryGenre?: string | null | undefined;
    subGenres?: readonly string[] | null | undefined;
    role?: LibraryGovernanceTrackRole | undefined;
  }): LibraryGovernanceBatchReceipt {
    if (input.primaryGenre != null && !isPrimaryGenreCode(input.primaryGenre)) throw new Error('请选择已支持的流派。');
    const track = this.manualTrack(input.trackId);
    const canonicalizeArtist = this.buildCanonicalizer();
    const cleanedTitle = input.title !== undefined ? input.title.trim() : undefined;
    const cleanedArtist = input.artist !== undefined ? input.artist.trim() : undefined;
    const canonicalArtist = cleanedArtist ? canonicalizeArtist(cleanedArtist) : undefined;
    const cleanedAlbum = input.album !== undefined ? input.album.trim() : undefined;
    const cleanedEdition = input.editionLabel === null
      ? null
      : (input.editionLabel !== undefined ? (input.editionLabel.trim() || null) : undefined);

    const patch: Parameters<LibraryGovernanceStore['applyOverlayBatch']>[0]['patches'][number] = {
      trackId: input.trackId,
      ...(input.role ? { role: input.role } : {}),
      ...(cleanedTitle ? { title: cleanedTitle } : {}),
      ...(cleanedArtist ? { artist: cleanedArtist, ...(canonicalArtist ? { canonicalArtist } : {}) } : {}),
      ...(cleanedAlbum ? { album: cleanedAlbum } : {}),
      ...(input.year !== undefined ? { year: input.year } : {}),
      ...(cleanedEdition !== undefined ? { editionLabel: cleanedEdition } : {}),
      ...(input.language !== undefined ? { language: input.language } : {}),
      ...(input.region !== undefined ? { region: input.region } : {}),
      ...(input.primaryGenre !== undefined ? { primaryGenre: input.primaryGenre, genreSource: 'manual', genreConfidence: 1.0 } : {}),
      ...(input.subGenres !== undefined ? { subGenres: input.subGenres } : input.primaryGenre !== undefined ? { subGenres: [] } : {}),
      confidence: 1.0,
      ruleSource: 'manual-edit',
    };

    const patches = [patch];
    if (input.albumTrackIds && (cleanedAlbum || input.year !== undefined || cleanedEdition !== undefined)) {
      const ids = new Set(input.albumTrackIds);
      if (!ids.has(track.trackId) || ids.size > 1000) throw new Error('无效的发行版范围');
      const members = this.withReadOnlyDb<RawTrack[]>(this.collectionDbPath, [], db => {
        const bindings = libraryBindings(db);
        const scope: ScanScope = { tracks: ids, neighbors: ids, assets: new Set(), directories: new Set(), neighborAssets: new Set() };
        return [...this.catalogueTracks(db, bindings, new Map(), this.catalogueRoots(db, bindings), scope)];
      });
      const releaseDir = (t: RawTrack) => getRelativeDir(t.relative).normalize('NFC').replace(/\/(?:cd|disc|disk)\s*0*\d+$/iu, '');
      if (ids.size !== members.length || members.some(t=>t.rootId !== track.rootId || releaseDir(t) !== releaseDir(track))) {
        throw new Error('曲目跨发行目录或已变化，请按发行版分别确认');
      }
      for (const member of members) {
        if (member.trackId !== track.trackId) patches.push({
          trackId: member.trackId,
          ...(cleanedAlbum ? { album: cleanedAlbum } : {}),
          ...(input.year !== undefined ? {year: input.year} : {}),
          ...(cleanedEdition !== undefined ? {editionLabel: cleanedEdition} : {}),
          confidence: 1, ruleSource: 'manual-edit',
        });
      }
    }
    const label = cleanedTitle || track.rawTitle || path.basename(track.relative);
    const title = `手工编辑曲目标签：${label}`;
    const receipt = this.store.applyOverlayBatch({
      action: 'manual-edit',
      title,
      patches,
    });
    this.invalidate();
    this.onGovernanceMutated?.();
    return {
      batchId: receipt.batchId,
      kind: 'infer-missing-metadata',
      title,
      affectedCount: receipt.affectedCount,
      createdAt: receipt.createdAt,
    };
  }

  async listLocalCoverCandidates(input: {
    rootId: string;
    relativeDir: string;
  }): Promise<readonly LibraryGovernanceCoverCandidate[]> {
    const root = this.getRootByIdFast(input.rootId);
    if (!root || !root.path) return [];
    const cleanRelDir = input.relativeDir.replace(/^\/+/u, '');
    if (cleanRelDir.split('/').some(seg => seg === '..')) return [];
    const targetDir = path.resolve(root.path, cleanRelDir);
    const dirName = path.basename(targetDir);
    return scanLocalCoverCandidates({
      targetDir,
      rootPath: root.path,
      albumName: dirName,
      artistName: '',
    });
  }

  async applyLocalAlbumCover(input: {
    manual?: boolean | undefined;
    rootId: string;
    relativeDir: string;
    bytesBase64?: string | undefined;
    localFilePath?: string | undefined;
    imageUrl?: string | undefined;
    sourceLabel?: string | undefined;
    overwriteExisting?: boolean | undefined;
    deferInvalidate?: boolean | undefined;
    privateOnly?: boolean | undefined;
  }): Promise<{ applied: boolean; filePath: string; width: number; height: number; dataUrl?: string }> {
    if (input.imageUrl && !input.bytesBase64 && !input.localFilePath) {
      if (input.imageUrl.startsWith('data:image/')) {
        return this.applyLocalAlbumCover({
          rootId: input.rootId,
          relativeDir: input.relativeDir,
          bytesBase64: input.imageUrl, manual: input.manual,
          sourceLabel: input.sourceLabel || 'embedded-cover',
          overwriteExisting: input.overwriteExisting,
          deferInvalidate: input.deferInvalidate,
          privateOnly: input.privateOnly,
        });
      }
      return this.applyAlbumCover({
        rootId: input.rootId,
        relativeDir: input.relativeDir,
        imageUrl: input.imageUrl,
        sourceLabel: input.sourceLabel || 'pasted-url', manual: input.manual,
        overwriteExisting: input.overwriteExisting,
        deferInvalidate: input.deferInvalidate,
        privateOnly: input.privateOnly,
      });
    }

    const root = this.getRootByIdFast(input.rootId);
    if (!root || !root.path) {
      throw new Error('未找到对应的本地曲库根目录');
    }
    const cleanRelDir = input.relativeDir.replace(/^\/+/u, '');
    if (cleanRelDir.split('/').some(seg => seg === '..')) {
      throw new Error('非法的相对目录路径');
    }
    const normalizedRoot = path.resolve(root.path);
    const targetDir = path.resolve(normalizedRoot, cleanRelDir);
    if (targetDir !== normalizedRoot && !targetDir.startsWith(`${normalizedRoot}${path.sep}`)) {
      throw new Error('目标专辑目录越界，已拒绝写入');
    }
    const stat = await fsp.stat(targetDir).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      throw new Error(`专辑目录不存在：${targetDir}`);
    }

    this.assertDirectorySingleReleaseForCover(input.rootId, cleanRelDir);

    let imageBuf: Buffer;
    if (input.bytesBase64) {
      const stripped = input.bytesBase64.replace(/^data:image\/[a-z0-9.+-]+;base64,/iu, '').trim();
      imageBuf = Buffer.from(stripped, 'base64');
      if (imageBuf.byteLength === 0 || imageBuf.byteLength > 8 * 1024 * 1024) {
        throw new Error('图片文件大小异常（需在 1B – 8MB 之间）');
      }
    } else if (input.localFilePath) {
      const resolvedSrc = path.resolve(input.localFilePath);
      if (resolvedSrc !== normalizedRoot && !resolvedSrc.startsWith(`${normalizedRoot}${path.sep}`)) {
        throw new Error('本地候选封面不在授权曲库目录内，已拒绝读取');
      }
      if (input.privateOnly && (!resolvedSrc.startsWith(targetDir + path.sep) || await fsp.realpath(resolvedSrc) !== resolvedSrc)) {
        throw new Error('自动封面必须是当前专辑目录中的普通文件');
      }
      const srcStat = await fsp.lstat(resolvedSrc).catch(() => null);
      if (!srcStat || !srcStat.isFile() || srcStat.size === 0 || srcStat.size > 8 * 1024 * 1024) {
        throw new Error('本地候选封面文件不存在或体积超出限制（最大 8MB）');
      }
      imageBuf = await fsp.readFile(resolvedSrc);
    } else {
      throw new Error('请提供本地图片数据、目录内图片路径或图片链接');
    }

    const info = inspectImageHeaderBuffer(imageBuf);
    if (!info) {
      throw new Error('所选图片不是有效的 JPEG 或 PNG 封面');
    }

    const albumKey = `${input.rootId}:${cleanRelDir}`;
    if (!input.overwriteExisting) {
      for (const name of EXISTING_COVER_FILENAMES) {
        const candidatePath = path.join(targetDir, name);
        if (fs.existsSync(candidatePath)) {
          // 已有图恰好是这次收录的原图时，只复制到私有库。即使同名，也不接受不同内容。
          if (input.privateOnly && input.localFilePath) {
            const stat=await fsp.lstat(candidatePath);
            if (stat.isFile() && stat.size===imageBuf.length && (await fsp.readFile(candidatePath)).equals(imageBuf)) continue;
          }
          throw new Error(`该专辑目录已存在封面文件 ${name}；如需替换请勾选覆盖升级`);
        }
      }
      if (this.store.getAllArtworkOverrides().has(`${input.rootId}\0${cleanRelDir}`)) {
        throw new Error('该专辑目录已存在封面文件（数据库叠加记录）；如需替换请勾选覆盖升级');
      }
    }

    // Audit #06: When controlled source writes are disabled (default) or privateOnly is requested (auto pipeline),
    // keep pure-DB cover selection path inside Mousa's app-data dir (never writing/overwriting files in the music folder).
    let destPath: string;
    if (!input.manual && this.store.manualValue('artwork',albumKey)) throw new Error('已保留手选封面');
    if (!input.manual && !input.privateOnly && this.isSourceWriteEnabled()) {
      const fileName = info.ext === '.png' ? 'cover.png' : 'cover.jpg';
      destPath = path.join(targetDir, fileName);
      await this.writeControlledSourceFile(destPath, imageBuf, 'artwork', '写入源目录本地封面');
    } else {
      destPath = await this.saveDbOnlyAlbumCover(imageBuf, info.ext);
      if(input.privateOnly && (info.mime!=='image/jpeg' || Math.max(info.width,info.height)>1200 || imageBuf.length>1024*1024)) {
        await warmPrivatePreview(this.store.dbPath,destPath,sha256Hex(imageBuf));
      }
    }

    if(input.privateOnly && !input.overwriteExisting && this.store.getAllArtworkOverrides().has(input.rootId+'\0'+cleanRelDir)) {
      throw new Error('此专辑已有新选择，保留当前封面');
    }
    this.store.upsertArtworkOverride({
      albumKey,
      rootId: input.rootId,
      relativeDir: cleanRelDir,
      filePath: destPath,
      sourceLabel: input.sourceLabel || 'local-cover',
      width: info.width,
      height: info.height,
      updatedAt: Date.now(),
    }, input.manual);

    if (!input.deferInvalidate) {
      this.invalidate();
      this.onGovernanceMutated?.();
    }

    const dataUrl = imageBuf.byteLength <= 1_500_000
      ? `data:${info.mime};base64,${imageBuf.toString('base64')}`
      : undefined;

    return {
      applied: true,
      filePath: destPath,
      width: info.width,
      height: info.height,
      ...(dataUrl ? { dataUrl } : {}),
    };
  }

  getArtworkBatchStatus(): LibraryGovernanceArtworkBatchJobStatus {
    return { ...this.artworkBatchStatus };
  }

  private async fetchRemoteAlbumVerification(candidate: LibraryGovernanceCoverCandidate): Promise<{
    trackTitles: string[];
    year?: number;
  } | null> {
    if (this.onlineAllowedOverride && !this.onlineAllowedOverride()) return null;
    try {
      if (candidate.source === 'itunes' && candidate.id.startsWith('itunes:')) {
        const colId = candidate.id.slice('itunes:'.length).trim();
        if (!/^\d+$/u.test(colId)) return null;
        const country = candidate.sourceLabel.includes('(TW)') ? 'tw' : candidate.sourceLabel.includes('(US)') ? 'us' : 'hk';
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 6000);
        try {
          const resp = await this.fetchImpl(
            `https://itunes.apple.com/lookup?id=${colId}&entity=song&country=${country}`,
            { signal: ctrl.signal },
          );
          if (!resp.ok) return null;
          const json = (await resp.json()) as {
            results?: Array<{ wrapperType?: string; trackName?: string; releaseDate?: string }>;
          };
          const trackTitles: string[] = [];
          let year: number | undefined;
          for (const row of json.results ?? []) {
            if (row.wrapperType === 'collection' && typeof row.releaseDate === 'string') {
              const y = Number.parseInt(row.releaseDate.slice(0, 4), 10);
              if (Number.isSafeInteger(y) && y >= 1950 && y <= 2035) year = y;
            } else if (row.wrapperType === 'track' && typeof row.trackName === 'string' && row.trackName.trim()) {
              trackTitles.push(row.trackName.trim());
            }
          }
          return { trackTitles, ...(year !== undefined ? { year } : {}) };
        } finally {
          clearTimeout(timer);
        }
      }
      if (candidate.source === 'deezer' && /^deezer:[1-9]\d*$/u.test(candidate.id)) {
        const id = candidate.id.slice('deezer:'.length);
        const resp = await this.fetchImpl('https://api.deezer.com/album/'+id,
          {signal:AbortSignal.timeout(6000),redirect:'error'});
        if (!resp.ok) return null;
        const detail = await resp.json() as { id?:number; title?:string; artist?:{name?:string};
          nb_tracks?:number; release_date?:string; tracks?:{next?:string;data?:Array<{title?:string}>} };
        const tracks = detail.tracks?.data;
        if (String(detail.id)!==id || detail.title!==candidate.albumName || detail.artist?.name!==candidate.artistName
          || !Array.isArray(tracks) || detail.tracks?.next || !tracks.length || tracks.length!==detail.nb_tracks) return null;
        const year = Number(detail.release_date?.slice(0,4));
        if (!Number.isSafeInteger(year) || year<1950 || year>2035 || tracks.some(t=>!t.title?.trim())) return null;
        return {year,trackTitles:tracks.map(t=>t.title!.trim())};
      }
      if (candidate.source === 'netease' && candidate.id.startsWith('netease:') && this.netease?.getAlbum) {
        const albId = candidate.id.slice('netease:'.length).trim();
        const page={offset:0,limit:60};
        const info = await Promise.race([
          this.netease.getAlbumForArtwork?.(albId,page) ?? this.netease.getAlbum(albId,page).then(album=>({album,year:undefined})),
          new Promise<null>(resolve => setTimeout(() => resolve(null), 5000).unref()),
        ]);
        const detail=info?.album;
        if (!detail || detail.id!==albId || detail.name!==candidate.albumName || detail.artistName!==candidate.artistName ||
          detail.tracks.total!==detail.tracks.items.length || detail.trackCount!==detail.tracks.total) return null;
        const trackTitles = detail.tracks.items.map(t => t.title.trim()).filter(Boolean);
        if(trackTitles.length!==detail.tracks.total) return null;
        return {trackTitles,...(info?.year ? {year:info.year}:{})};
      }
    } catch {
      // network/timeout error returns null so strict gate decides fail-closed
    }
    return null;
  }

  private async pickVerifiedOnlineCoverCandidate(input: {
    candidates: readonly LibraryGovernanceCoverCandidate[];
    localArtist?: string;
    localAlbum: string;
    localYear?: number;
    localTrackTitles: readonly string[];
    strictRelease?: boolean;
    incomplete?: ()=>void;
    canonicalizeArtist: (name: string) => string;
  }): Promise<LibraryGovernanceCoverCandidate | null> {
    const foldNorm = (raw: string): string =>
      normalizeMatchToken(
        foldTraditionalChinese(raw)
          .replace(/[[【(（][^[\]】()（）]{1,40}[\]】)）]/gu, ' ')
          .replace(/(?:19[5-9]\d|20[0-2]\d)[\s._\-]*/gu, ' '),
      );
    const isLiveName = (s: string): boolean => /(?:演唱会|演唱會|红馆|紅館|现场|現場|\blive\b|concert|unplugged)/iu.test(s);
    const genericAlbumRe = /^(?:album|albums|cd\s*\d+|disc\s*\d+|vol\.?\s*\d+|精选|精選|合集|群星|老歌|情歌|金曲|best|hits|collection|greatest\s*hits|untitled)$/iu;

    const cleanLocalAlb = extractAlbumAndEdition(input.localAlbum, input.localArtist).pureAlbum || input.localAlbum;
    const normLocalAlb = foldNorm(cleanLocalAlb);
    const isGenericAlbum = !normLocalAlb || normLocalAlb.length < 2 || genericAlbumRe.test(cleanLocalAlb.trim()) || genericAlbumRe.test(normLocalAlb);
    const localLive = isLiveName(input.localAlbum);
    const normLocalArt = input.localArtist ? foldNorm(input.canonicalizeArtist(input.localArtist)) : '';
    // 完整曲名含括号、年代和版次；不能把同名不同混音折叠，单字曲名也有鉴别力。
    const exact = (v:string) => foldTraditionalChinese(v.normalize('NFKC')).trim().replace(/\s+/gu,' ').toLowerCase();
    const trackKey = input.strictRelease ? exact : foldNorm;
    const localTrackSet = new Set(input.localTrackTitles.map(trackKey).filter(s => s.length >= (input.strictRelease ? 1 : 2)));

    const scoredCandidates: Array<{ cand: LibraryGovernanceCoverCandidate; exactAlbum: boolean; score: number }> = [];
    for (const c of input.candidates) {
      // Gate 0: Pre-check declared dimensions if provided
      if (c.width && c.height) {
        const minSide = Math.min(c.width, c.height);
        const maxSide = Math.max(c.width, c.height);
        if (minSide < 600 || Math.abs(maxSide - minSide) / Math.max(1, maxSide) > 0.10) continue;
      }
      // Gate 1: Strict Live vs Studio isolation
      if (localLive !== isLiveName(c.albumName)) continue;
      if (input.strictRelease && (exact(c.albumName) !== exact(input.localAlbum)
        || !input.localArtist || exact(c.artistName) !== exact(input.localArtist))) continue;

      // Gate 2: Strict Artist exact match (post CJK-folding + canonical alias; reject loose substring!)
      if (normLocalArt) {
        const candArtists = c.artistName.split(/[/,&、×]+/u).map(a => foldNorm(input.canonicalizeArtist(a))).filter(Boolean);
        const fullCandArt = foldNorm(input.canonicalizeArtist(c.artistName));
        const artistExact = fullCandArt === normLocalArt || candArtists.includes(normLocalArt);
        if (!artistExact) continue;
      }

      // Gate 3: Album title similarity
      const cleanCandAlb = extractAlbumAndEdition(c.albumName, c.artistName).pureAlbum || c.albumName;
      const normCandAlb = foldNorm(cleanCandAlb);
      if (!normCandAlb) continue;
      const exactAlbum = !isGenericAlbum && normCandAlb === normLocalAlb;
      const strongPrefix =
        !isGenericAlbum
        && normLocalAlb.length >= 4
        && normCandAlb.length >= 4
        && (normCandAlb.startsWith(normLocalAlb) || normLocalAlb.startsWith(normCandAlb))
        && Math.min(normLocalAlb.length, normCandAlb.length) / Math.max(normLocalAlb.length, normCandAlb.length) >= 0.72;

      if (!exactAlbum && !strongPrefix && !isGenericAlbum) continue;
      scoredCandidates.push({ cand: c, exactAlbum, score: exactAlbum ? 100 : strongPrefix ? 80 : 50 });
    }

    scoredCandidates.sort((a, b) => b.score - a.score);

    // 逐一排除不符的发行；多个吻合或另有无法验证的同名候选时均不猜测。
    if (input.strictRelease) {
      if (isGenericAlbum || !input.localYear || localTrackSet.size < 3
        || input.localTrackTitles.length !== localTrackSet.size || scoredCandidates.length>3) return null;
      let verified: LibraryGovernanceCoverCandidate | null = null;
      for (const {cand} of scoredCandidates) {
        if (this.playbackBusy()) await this.yieldToPlayback(() => this.artworkBatchAbort);
        if (this.artworkBatchAbort) return null;
        const remote = await this.fetchRemoteAlbumVerification(cand);
        if (!remote?.year || !remote.trackTitles.length) { input.incomplete?.(); return null; }
        if (remote.year!==input.localYear || remote.trackTitles.length!==localTrackSet.size) continue;
        const names = new Set(remote.trackTitles.map(exact));
        if (names.size!==localTrackSet.size || ![...names].every(title=>localTrackSet.has(title))) continue;
        if (verified) return null;
        verified = cand;
      }
      return verified;
    }
    for (const entry of scoredCandidates.slice(0, 3)) {
      const remote = await this.fetchRemoteAlbumVerification(entry.cand);
      if (remote && remote.trackTitles.length >= 2 && localTrackSet.size >= 2) {
        let hits = 0;
        const remoteNorms = remote.trackTitles.map(foldNorm).filter(s => s.length >= 2);
        for (const rt of remoteNorms) {
          if (localTrackSet.has(rt)) {
            hits += 1;
            continue;
          }
          for (const lt of localTrackSet) {
            if (lt.length >= 3 && rt.length >= 3 && (lt.includes(rt) || rt.includes(lt))) {
              hits += 1;
              break;
            }
          }
        }
        const denom = Math.max(1, Math.min(localTrackSet.size, remoteNorms.length));
        const overlap = hits / denom;
        const yearDiff = input.localYear && remote.year ? Math.abs(input.localYear - remote.year) : 0;
        if (isGenericAlbum) {
          // Generic album names (e.g. `Album`, `精选`) require strong tracklist proof!
          if (hits >= 3 && overlap >= 0.5) return entry.cand;
          continue;
        }
        if ((overlap >= 0.5 || hits >= 3) && (yearDiff <= 5 || overlap >= 0.6)) {
          return entry.cand;
        }
        // Tracklist explicitly disagreed -> reject this candidate!
        continue;
      }

      // No remote tracklist available (e.g. Deezer or single-track album):
      // ONLY accept non-generic albums with EXACT normalized artist + EXACT normalized album!
      if (!isGenericAlbum && entry.exactAlbum && normLocalAlb.length >= 3) {
        return entry.cand;
      }
    }
    return null;
  }

  // 空闲补图只读取资源归属和已有的曲目投影，避免在播放服务线程重新计算全库健康报告。
  private missingArtwork(view:GenreView, active:Set<string>):LibraryGovernanceIssueItem[] {
    const out=new Map<string,LibraryGovernanceIssueItem>();
    const occupied=new Set(this.store.getAllArtworkOverrides().keys());
    const db=new DatabaseSync(this.artworkDbPath,{readOnly:true,allowExtension:false});
    try {
      db.exec('PRAGMA query_only=ON;PRAGMA busy_timeout=150');
      for(const row of db.prepare('SELECT root_id,representative_track_id,content_hash FROM local_album_artwork_bindings').iterate()) {
        const t=view.tracksById.get(String(row.representative_track_id));
        if(!t || t.rootId!==row.root_id || !active.has(t.rootId) || !view.rootsById.get(t.rootId)?.automatic) continue;
        if(row.content_hash) {occupied.add(t.dirKey);out.delete(t.dirKey);continue;}
        if(occupied.has(t.dirKey) || out.has(t.dirKey)) continue;
        const relativePath=getRelativeDir(t.relative);
        if(!relativePath) continue;
        const ov=view.overlays.get(t.trackId);
        const artist=ov?.canonicalArtist??ov?.artist??t.rawArtist;
        out.set(t.dirKey,{id:'art:'+t.trackId,bucket:'missing-artwork',reason:'缺少专辑封面',rootId:t.rootId,
          relativePath, album:ov?.album??t.rawAlbum??path.basename(relativePath),...(artist?{artist}:{})});
      }
    } finally {db.close();}
    this.lastKnownRootsById=new Map(view.rootsById);
    return [...out.values()];
  }

  startArtworkBatch(input: {
    scope?: ScanScope | undefined;
    localOnly?: boolean | undefined;
    active?: Set<string>;
    bucket?: 'missing-artwork' | 'low-res-artwork' | 'non-square-artwork' | undefined;
    overwriteExisting?: boolean | undefined;
    privateOnly?: boolean | undefined;
  }): LibraryGovernanceArtworkBatchJobStatus {
    if (this.artworkBatchStatus.state === 'running') {
      return { ...this.artworkBatchStatus };
    }
    const bucket = input.bucket ?? 'missing-artwork';
    const view=input.active && !input.scope && input.privateOnly && bucket==='missing-artwork' &&
      this.genreProjection?.revision===this.genreStamp() ? this.genreProjection : undefined;
    if(view) this.refreshEditedDirectories(view);
    const snap=view ? undefined : this.getSnapshot(false,input.scope);
    const issues=view ? this.missingArtwork(view,input.active!) : snap!.buckets[bucket];
    const overlays=view?.overlays ?? this.store.getAllOverlays(input.scope?.neighbors);
    const overwriteExisting = input.overwriteExisting ?? (bucket !== 'missing-artwork');
    // 旧缓存只看目录，会让刚修正的版次、曲表被阻塞 30 天。新缓存只约束同一组线上查询。
    const missedCache = this.loadMissedCache('artwork_batch_missed_v2',24*3600_000);

    // Pre-build dirKey -> local track titles & year map ONCE (O(N)) for Gate-4 tracklist verification
    const dirTrackInfo = new Map<string, { titles: string[]; year?: number; releases: Set<string>; editions: Set<string>; years: Set<number> }>();
    const needed=new Set(issues.map(item=>item.rootId+'\0'+item.relativePath));
    for (const t of (view??snap!).tracksById.values()) {
      if(!needed.has(t.dirKey)) continue;
      const ov = overlays.get(t.trackId);
      if (ov?.role === 'whole_disc_master' || ov?.role === 'sacd_iso_master') continue;
      let info = dirTrackInfo.get(t.dirKey);
      if (!info) { info = { titles: [], releases:new Set(), editions:new Set(), years:new Set() }; dirTrackInfo.set(t.dirKey, info); }
      const tit = ov?.title ?? t.rawTitle ?? path.basename(t.relative, path.extname(t.relative));
      if (tit) info.titles.push(tit);
      const release = (ov?.album ?? t.rawAlbum)?.normalize('NFKC').trim().toLowerCase();
      if (release) info.releases.add(release);
      if (ov?.editionLabel) info.editions.add(ov.editionLabel.normalize('NFKC').trim().toLowerCase());
      if (ov?.year ?? t.rawYear) info.years.add((ov?.year ?? t.rawYear)!);
      const yr = ov?.year ?? t.rawYear;
      if (yr && !info.year) info.year = yr;
    }

    const selectedDirs = new Set<string>();
    const targets = issues.filter(item => {
      if (!item.rootId || !item.relativePath || (input.active && !input.active.has(item.rootId))) return false;
      const dirKey = item.rootId + '\0' + item.relativePath;
      if (input.scope && !input.scope.directories.has(dirKey)) return false;
      const info = dirTrackInfo.get(dirKey);
      // 按目录保存，同一目录最多处理一次。缺少曲目依据或混放发行时不自动贴图。
      if (!info || info.releases.size > 1 || info.editions.size > 1 || info.years.size > 1 || selectedDirs.has(dirKey)) return false;
      selectedDirs.add(dirKey);
      return true;
    });
    const canonicalizeArtist = this.buildCanonicalizer();
    const now = Date.now();
    this.artworkBatchAbort = false;
    this.artworkBatchStatus = {
      state: targets.length > 0 ? 'running' : 'completed',
      totalAlbums: targets.length,
      processedAlbums: 0,
      appliedCount: 0,
      localExtractedCount: 0,
      onlineMatchedCount: 0,
      skippedLowConfidence: 0,
      failedCount: 0,
      startedAt: now,
      updatedAt: now,
    };

    if (targets.length === 0) {
      return { ...this.artworkBatchStatus };
    }

    this.artworkBatchPromise = (async () => {
      let appliedSinceFlush = 0;
      const network:typeof targets=[];
      try {
        // 本地候选全部检查后再联网。缺图目录没有网络响应时也不会阻塞后面的本地封面。
        for (const group of [targets,network]) for (const item of group) {
          if(this.artworkBatchAbort) break;
          if(input.active && (!this.automaticProcessingEnabled() || (view && this.genreStamp()!==view.revision))) {
            this.artworkBatchAbort=true;
            break;
          }
          if (this.playbackBusy()) await this.yieldToPlayback(() => this.artworkBatchAbort);
          if (this.artworkBatchAbort) break;
          const label = [item.artist, item.album || item.relativePath].filter(Boolean).join(' - ');
          this.artworkBatchStatus = {
            ...this.artworkBatchStatus,
            currentAlbumLabel: label,
            updatedAt: Date.now(),
          };
          const dirKey = `${item.rootId!}\0${item.relativePath}`;
          const facts = dirTrackInfo.get(dirKey)!;
          const cacheKey = sha256Hex(Buffer.from(JSON.stringify(['release-year-v3',bucket,dirKey,item.album,item.artist,
            [...facts.releases],[...facts.editions],[...facts.years],facts.titles])));
          try {
            let applied = false;
            // 第 1 优先级：音轨内嵌 Front Cover 或明确命名的正面封面图（严格屏蔽 back / inlay / 封底 / Booklet 02+）
            const localCandidates = group===network ? [] : await this.listLocalCoverCandidates({
              rootId: item.rootId!,
              relativeDir: item.relativePath,
            });
            if (this.playbackBusy()) await this.yieldToPlayback(() => this.artworkBatchAbort);
            if (this.artworkBatchAbort) break;
            if (view && view.revision!==this.genreStamp()) {this.artworkBatchAbort=true;break;}
            const eligibleLocal = localCandidates.filter(c => {
              if (!isSafeAutoFrontCoverCandidate(c)) return false;
              const w = c.width ?? 0;
              const h = c.height ?? 0;
              const minSide = Math.min(w, h);
              const maxSide = Math.max(w, h);
              return minSide >= 500 && Math.abs(maxSide - minSide) / Math.max(1, maxSide) <= 0.12;
            });
            const goodLocal = eligibleLocal[0];
            // 多个互相冲突的正面图保留供手选，不让目录遍历顺序决定发行。
            if (eligibleLocal.some(c => c.imageUrl !== goodLocal?.imageUrl)) {
              this.artworkBatchStatus.processedAlbums++;
              this.artworkBatchStatus.skippedLowConfidence++;
              continue;
            }
            if (goodLocal) {
              if (goodLocal.localFilePath) {
                await this.applyLocalAlbumCover({
                  rootId: item.rootId!,
                  relativeDir: item.relativePath,
                  localFilePath: goodLocal.localFilePath,
                  sourceLabel: goodLocal.sourceLabel,
                  overwriteExisting,
                  deferInvalidate: true,
                  privateOnly: input.privateOnly,
                });
              } else if (goodLocal.imageUrl.startsWith('data:image/')) {
                await this.applyLocalAlbumCover({
                  rootId: item.rootId!,
                  relativeDir: item.relativePath,
                  bytesBase64: goodLocal.imageUrl,
                  sourceLabel: goodLocal.sourceLabel,
                  overwriteExisting,
                  deferInvalidate: true,
                  privateOnly: input.privateOnly,
                });
              } else {
                this.artworkBatchStatus.processedAlbums++;
                this.artworkBatchStatus.skippedLowConfidence++;
                continue;
              }
              applied = true;
              appliedSinceFlush += 1;
              this.artworkBatchStatus = {
                ...this.artworkBatchStatus,
                processedAlbums: this.artworkBatchStatus.processedAlbums + 1,
                appliedCount: this.artworkBatchStatus.appliedCount + 1,
                localExtractedCount: this.artworkBatchStatus.localExtractedCount + 1,
                updatedAt: Date.now(),
              };
            }

            // 第 2 优先级：联网多源五重硬门禁验真（含曲目表重合度 + 年份 + 实测像素 >=600 方图）
            const versioned = /(?:xrcd|k2hd|shm-?cd|sacd|hdcd|hqcd|remaster|deluxe|复刻|再版|初回|日版|黑胶|首版)/iu;
            const releaseSpecific = versioned.test(path.basename(item.relativePath)) || !!facts?.editions.size;
            const hostOnlineBlocked = this.onlineAllowedOverride ? !this.onlineAllowedOverride() : false;
            if (!applied && (input.localOnly || hostOnlineBlocked || missedCache.has(cacheKey) || facts.years.size !== 1 || releaseSpecific
              || !credible(item.artist ?? '') || !credible(item.album ?? ''))) {
              this.artworkBatchStatus.processedAlbums++;
              this.artworkBatchStatus.skippedLowConfidence++;
              this.artworkBatchStatus.updatedAt = Date.now();
              continue;
            }
            if(!applied && group!==network) {network.push(item);continue;}
            if (!applied) {
              const allowArtworkOnline = () =>
                !this.artworkBatchAbort && (!this.onlineAllowedOverride || this.onlineAllowedOverride());
              if (!allowArtworkOnline()) {
                this.artworkBatchAbort = true;
                break;
              }
              const queryStr = [item.artist, item.album].filter(Boolean).join(' ').trim() || path.basename(item.relativePath);
              if (this.playbackBusy()) await this.yieldToPlayback(() => this.artworkBatchAbort);
              if (!allowArtworkOnline()) { this.artworkBatchAbort = true; break; }
              const onlineCandidates = await this.searchAlbumCovers({
                query: queryStr,
                ...(item.artist ? { artist: item.artist } : {}),
                ...(item.album ? { album: item.album } : {}),
                skipPreviewHydration: true,
                allowOnlineCheck: allowArtworkOnline,
              });
              const localInfo = dirTrackInfo.get(dirKey);
              if (this.playbackBusy()) await this.yieldToPlayback(() => this.artworkBatchAbort);
              if (!allowArtworkOnline()) { this.artworkBatchAbort = true; break; }
              let incomplete=false;
              const highConf = await this.pickVerifiedOnlineCoverCandidate({
                incomplete:()=>{incomplete=true;},
                candidates: onlineCandidates,
                ...(item.artist ? { localArtist: item.artist } : {}),
                localAlbum: item.album || path.basename(item.relativePath),
                ...(localInfo?.year !== undefined ? { localYear: localInfo.year } : {}),
                localTrackTitles: localInfo?.titles ?? [],
                strictRelease:true,
                canonicalizeArtist,
              });
              if (!allowArtworkOnline()) { this.artworkBatchAbort = true; break; }
              if (highConf) {
                if (this.playbackBusy()) await this.yieldToPlayback(() => this.artworkBatchAbort);
                if (!allowArtworkOnline()) { this.artworkBatchAbort = true; break; }
                if (view && view.revision!==this.genreStamp()) {this.artworkBatchAbort=true;break;}
                await this.applyAlbumCover({
                  rootId: item.rootId!,
                  relativeDir: item.relativePath,
                  imageUrl: highConf.imageUrl,
                  sourceLabel: `${highConf.sourceLabel} (曲目验真高置信)`,
                  overwriteExisting,
                  deferInvalidate: true,
                  minResolutionPx: 600,
                  maxAspectDiff: 0.10,
                  privateOnly: input.privateOnly,
                });
                appliedSinceFlush += 1;
                this.artworkBatchStatus = {
                  ...this.artworkBatchStatus,
                  processedAlbums: this.artworkBatchStatus.processedAlbums + 1,
                  appliedCount: this.artworkBatchStatus.appliedCount + 1,
                  onlineMatchedCount: this.artworkBatchStatus.onlineMatchedCount + 1,
                  updatedAt: Date.now(),
                };
              } else {
                // 空结果也可能是断网或限流，本轮结束后可重试。不得借此屏蔽本地新图片。
                if (onlineCandidates.length && !incomplete) missedCache.set(cacheKey, Date.now());
                this.artworkBatchStatus = {
                  ...this.artworkBatchStatus,
                  processedAlbums: this.artworkBatchStatus.processedAlbums + 1,
                  skippedLowConfidence: this.artworkBatchStatus.skippedLowConfidence + 1,
                  updatedAt: Date.now(),
                };
                if (this.artworkBatchStatus.skippedLowConfidence % 25 === 0) {
                  this.saveMissedCache('artwork_batch_missed_v2', missedCache);
                }
              }
              await new Promise(resolve => setTimeout(resolve, 100));
            }
            if (appliedSinceFlush && (this.artworkBatchStatus.appliedCount===1 || appliedSinceFlush >= 8)) {
              appliedSinceFlush = 0;
              this.invalidate();
              this.onGovernanceMutated?.();
              this.saveMissedCache('artwork_batch_missed_v2', missedCache);
            }
          } catch (err) {
            this.artworkBatchStatus = {
              ...this.artworkBatchStatus,
              processedAlbums: this.artworkBatchStatus.processedAlbums + 1,
              failedCount: this.artworkBatchStatus.failedCount + 1,
              error: err instanceof Error ? err.message : String(err),
              updatedAt: Date.now(),
            };
          }
        }
        this.saveMissedCache('artwork_batch_missed_v2', missedCache);
        this.artworkBatchStatus = {
          ...this.artworkBatchStatus,
          state: this.artworkBatchAbort ? 'stopped' : 'completed',
          updatedAt: Date.now(),
        };
        if (this.artworkBatchStatus.appliedCount > 0) {
          this.invalidate();
          this.onGovernanceMutated?.();
        }
      } catch (err) {
        this.saveMissedCache('artwork_batch_missed_v2', missedCache);
        this.artworkBatchStatus = {
          ...this.artworkBatchStatus,
          state: 'error',
          error: err instanceof Error ? err.message : String(err),
          updatedAt: Date.now(),
        };
      } finally {
        this.artworkBatchPromise = null;
      }
    })();

    return { ...this.artworkBatchStatus };
  }

  stopArtworkBatch(): LibraryGovernanceArtworkBatchJobStatus {
    this.artworkBatchAbort = true;
    if (this.artworkBatchStatus.state === 'running') {
      this.artworkBatchStatus = {
        ...this.artworkBatchStatus,
        state: 'stopped',
        updatedAt: Date.now(),
      };
    }
    return { ...this.artworkBatchStatus };
  }

  async buildSilenceOnlyVirtualCue(input: { trackId: string }): Promise<LibraryGovernanceVirtualCuePlan> {
    const snap = this.getSnapshot(false);
    const track = snap.tracksById.get(input.trackId);
    if (!track) {
      throw new Error('未找到对应的整轨曲目记录');
    }
    const { sourcePath, targetDir, targetDirRelative } = this.resolveSafeTrackPaths(track);
    if (!fs.existsSync(sourcePath)) {
      throw new Error(`源整轨文件当前不可访问：${track.relative}`);
    }

    const actualFormat = await detectActualAudioFormat(sourcePath, track.audioFormat);
    const scan = await detectAudioSilenceValleys(sourcePath, actualFormat);
    const spec = resolveCueSplitOutputSpec(actualFormat);
    const canonicalizeArtist = this.buildCanonicalizer();
    const ov = this.store.getAllOverlays().get(input.trackId);

    const discAlbum = ov?.album || track.rawAlbum || path.basename(targetDir);
    const discArtist = canonicalizeArtist(ov?.canonicalArtist || ov?.artist || track.rawArtist || '') || '未知艺人';
    const discYear = ov?.year ?? track.rawYear;

    // 离线纯静音谷底自动分点：长整轨保持 >=25 秒最短单曲间隔，避免抒情段短停顿误切；短测试音轨保持 >=2 秒
    const minSegMs = scan.totalDurationMs >= 120_000 ? 25_000 : 2_000;
    const splitPoints: number[] = [0];
    for (const v of scan.valleys) {
      const prev = splitPoints[splitPoints.length - 1]!;
      if (v.centerMs - prev >= minSegMs && scan.totalDurationMs - v.centerMs >= minSegMs) {
        splitPoints.push(v.centerMs);
      }
    }

    const tracks: LibraryGovernanceVirtualCueTrackPlan[] = splitPoints.map((startMs, idx) => {
      const endMs = idx + 1 < splitPoints.length ? splitPoints[idx + 1]! : scan.totalDurationMs;
      const trackNumber = idx + 1;
      const title = `Track ${String(trackNumber).padStart(2, '0')}`;
      const fileName = sanitizeTrackFileName(trackNumber, title, spec.outputExtension);
      return {
        trackNumber,
        title,
        artist: discArtist,
        album: discAlbum,
        ...(discYear !== undefined ? { year: discYear } : {}),
        expectedStartMs: startMs,
        startMs,
        endMs,
        durationMs: Math.max(0, endMs - startMs),
        snapStatus: idx === 0 ? 'start' : 'snapped',
        snapOffsetMs: 0,
        outputFileName: fileName,
        alreadyExists: fs.existsSync(path.join(targetDir, fileName)),
      };
    });

    return {
      trackId: input.trackId,
      sourceRelativePath: track.relative,
      targetDirRelative,
      sourceFormat: actualFormat,
      outputFormat: spec.outputFormat,
      outputFormatLabel: spec.outputFormatLabel,
      album: discAlbum,
      artist: discArtist,
      ...(discYear !== undefined ? { year: discYear } : {}),
      audioTotalDurationMs: scan.totalDurationMs,
      silenceValleyCount: scan.valleys.length,
      gaplessWarningCount: 0,
      tracks,
    };
  }

  listMultiEditionGroups(input: {
    query?: string | undefined;
    offset?: number | undefined;
    limit?: number | undefined;
  }): LibraryGovernanceMultiEditionPage {
    const snap = this.getSnapshot(false);
    const q = (input.query ?? '').trim().toLowerCase();
    const filtered = q
      ? snap.multiEditionGroups.filter(g =>
        g.canonicalArtist.toLowerCase().includes(q)
        || g.pureAlbum.toLowerCase().includes(q)
        || g.editions.some(e =>
          e.relativeDir.toLowerCase().includes(q)
          || e.albumName.toLowerCase().includes(q)
          || (e.editionLabel?.toLowerCase().includes(q) ?? false)
          || e.primaryFormat.toLowerCase().includes(q)))
      : snap.multiEditionGroups;
    const offset = Math.max(0, input.offset ?? 0);
    const limit = Math.max(1, Math.min(200, input.limit ?? 30));
    const slice = filtered.slice(offset, offset + limit);
    return {
      total: filtered.length,
      offset,
      limit,
      hasMore: offset + slice.length < filtered.length,
      items: slice,
    };
  }

  setPrimaryEdition(input: {
    groupKey: string;
    rootId?: string | undefined;
    relativeDir?: string | undefined;
    editionLabel?: string | undefined;
    clear?: boolean | undefined;
  }): { groupKey: string; pinnedRelativeDir?: string } {
    if (input.groupKey === '__AUTO_LOCK_ALL__') {
      const snap = this.getSnapshot(false);
      const existing = this.store.getAllPrimaryEditions();
      const now = Date.now();
      let lockedCount = 0;
      for (const grp of snap.multiEditionGroups) {
        if (existing.has(grp.groupKey)) continue;
        const winner = grp.editions.find(e => e.isAutoWinner) ?? grp.editions[0];
        if (!winner) continue;
        this.store.setPrimaryEdition({
          groupKey: grp.groupKey,
          rootId: winner.rootId,
          relativeDir: winner.relativeDir,
          ...(winner.editionLabel ? { editionLabel: winner.editionLabel } : {}),
          updatedAt: now,
        });
        lockedCount += 1;
      }
      if (lockedCount > 0) {
        this.invalidate();
        this.onGovernanceMutated?.();
      }
      return {
        groupKey: '__AUTO_LOCK_ALL__',
        pinnedRelativeDir: lockedCount > 0
          ? `已按发烧音质优先级自动锁定 ${lockedCount} 组多版本专辑首选版`
          : '全部多版本专辑均已锁定首选版本',
      };
    }
    if (input.clear) {
      this.store.clearPrimaryEdition(input.groupKey);
      this.invalidate();
      this.onGovernanceMutated?.();
      return { groupKey: input.groupKey };
    }
    if (!input.rootId || !input.relativeDir) {
      throw new Error('请指定要锁定为首选版本的目录');
    }
    this.store.setPrimaryEdition({
      groupKey: input.groupKey,
      rootId: input.rootId,
      relativeDir: input.relativeDir,
      ...(input.editionLabel ? { editionLabel: input.editionLabel } : {}),
      updatedAt: Date.now(),
    });
    this.invalidate();
    this.onGovernanceMutated?.();
    return { groupKey: input.groupKey, pinnedRelativeDir: input.relativeDir };
  }

  private async queryLrclib(params: {
    q?: string | undefined;
    trackName?: string | undefined;
    artistName?: string | undefined;
  }): Promise<Array<{
    id: number;
    trackName: string;
    artistName: string;
    albumName?: string;
    duration?: number;
    syncedLyrics?: string;
    plainLyrics?: string;
  }>> {
    const sp = new URLSearchParams();
    if (params.trackName) sp.set('track_name', params.trackName);
    if (params.artistName) sp.set('artist_name', params.artistName);
    if (!params.trackName && params.q) sp.set('q', params.q);
    const url = `https://lrclib.net/api/search?${sp.toString()}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    try {
      const resp = await this.fetchImpl(url, {
        signal: ctrl.signal,
        headers: { 'User-Agent': 'Mousa/5.7.0 (https://mousa.local)' },
      });
      if (!resp.ok) return [];
      const arr = await resp.json();
      if (!Array.isArray(arr)) return [];
      return arr
        .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
        .map((r, idx) => ({
          id: typeof r.id === 'number' ? r.id : idx + 1,
          trackName: typeof r.trackName === 'string' ? r.trackName : '',
          artistName: typeof r.artistName === 'string' ? r.artistName : '',
          ...(typeof r.albumName === 'string' ? { albumName: r.albumName } : {}),
          ...(typeof r.duration === 'number' && r.duration > 0 ? { duration: r.duration } : {}),
          ...(typeof r.syncedLyrics === 'string' && r.syncedLyrics.trim() ? { syncedLyrics: r.syncedLyrics } : {}),
          ...(typeof r.plainLyrics === 'string' && r.plainLyrics.trim() ? { plainLyrics: r.plainLyrics } : {}),
        }))
        .filter(r => Boolean(r.syncedLyrics || r.plainLyrics));
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  async searchTrackLyrics(input: {
    trackId: string;
    query?: string | undefined;
  }): Promise<readonly LibraryGovernanceLyricsCandidate[]> {
    const track = this.manualTrack(input.trackId);
    const ov = this.store.getAllOverlays(new Set([input.trackId])).get(input.trackId);
    const durRec = this.store.getAllDurations(new Set([track.assetId])).get(track.assetId);
    const localDurMs = (durRec && durRec.durationMs > 0 ? durRec.durationMs : undefined) ?? track.rawDurationMs;
    const effTitle = ov?.title ?? track.rawTitle ?? path.basename(track.relative, path.extname(track.relative));
    const effArtist = ov?.canonicalArtist ?? ov?.artist ?? track.rawArtist ?? '';
    const effAlbum = ov?.album ?? track.rawAlbum ?? '';

    const customQ = input.query?.trim();
    const multiHits = await this.lyricsResolver.searchAllSources({
      title: effTitle,
      ...(effArtist ? { artist: effArtist } : {}),
      ...(effAlbum ? { album: effAlbum } : {}),
      ...(localDurMs !== undefined ? { durationMs: localDurMs } : {}),
      ...(customQ ? { customQuery: customQ } : {}),
    });

    const candidates: LibraryGovernanceLyricsCandidate[] = multiHits.map(hit => ({
      id: hit.id,
      source: hit.source,
      sourceLabel: hit.sourceLabel,
      title: hit.title || effTitle,
      artist: hit.artist || effArtist,
      ...(hit.album ? { album: hit.album } : {}),
      ...(hit.durationMs !== undefined ? { durationMs: hit.durationMs } : {}),
      synced: hit.synced,
      lrcText: hit.lrcText,
      previewLines: hit.lrcText
        .split(/\r?\n/u)
        .map(line => line.trim())
        .filter(Boolean)
        .slice(0, 6),
    }));

    return candidates.slice(0, 12);
  }

  /**
   * 方案 A：从 Mousa 私有歌词库（library-governance.v1.sqlite -> lyrics_overrides）
   * 读取已补全的同步歌词并解析为标准 LyricsSnapshot，供本地播放无感加载。
   */
  getCachedLyricsSnapshot(trackId: string): LyricsSnapshot | null {
    const rec = this.store.getLyricsOverride(trackId);
    if (!rec?.lrcText) return null;
    const parsed = parsePrivateLyrics(rec.lrcText);
    if (parsed.status !== 'ready' || parsed.lines.length === 0) return null;
    return parsed;
  }

  async applyTrackLyrics(input: {
    manual?: boolean;
    trackId: string;
    lrcText: string;
    overwriteExisting?: boolean | undefined;
    sourceLabel?: string | undefined;
    deferInvalidate?: boolean | undefined;
    privateOnly?: boolean | undefined;
    resolvedTrack?: { rootPath: string; relative: string; dirKey: string } | undefined;
  }): Promise<{ written: boolean; lrcFilePath: string }> {
    const track = input.resolvedTrack ?? this.manualTrack(input.trackId);
    if (!track) throw new Error('未找到对应的曲目记录');
    const { sourcePath, targetDir } = this.resolveSafeTrackPaths(track);
    const stem = path.basename(sourcePath, path.extname(sourcePath));
    const lrcFilePath = path.join(targetDir, `${stem}.lrc`);
    const normalizedText = input.lrcText.replace(/\r\n/gu, '\n').trim() + '\n';
    if (input.manual && parsePrivateLyrics(normalizedText).status!=='ready') throw new Error('此歌词缺少有效时间轴，请选择可同步播放的候选');
    if (!input.manual && this.store.manualValue('lyrics',input.trackId)) throw new Error('已保留手选歌词');
    const sourceWriteOn = !input.manual && !input.privateOnly && this.isSourceWriteEnabled();

    if (sourceWriteOn) {
      const targetExists = await fsp.stat(targetDir).then(s => s.isDirectory(), () => false);
      if (!targetExists) {
        throw new Error(`音频所在目录不可访问：${targetDir}`);
      }
      const lrcExists = await fsp.access(lrcFilePath).then(() => true, () => false);
      if (!input.overwriteExisting && lrcExists) {
        throw new Error(`同目录已存在同名歌词文件 ${stem}.lrc；如需替换请勾选允许覆盖`);
      }
      await this.writeControlledSourceFile(lrcFilePath, normalizedText, 'lyrics', '写入源目录歌词 .lrc');

      let stems = this.dirLrcStemsCache.get(track.dirKey);
      if (!stems) {
        stems = new Set<string>();
        this.dirLrcStemsCache.set(track.dirKey, stems);
      }
      stems.add(stem.normalize('NFC').toLowerCase());
      try {
        this.store.upsertDirLrcIndexBatch([{ dirKey: track.dirKey, stems: [...stems], scannedAt: Date.now() }]);
      } catch {
        // non-fatal
      }
      this.store.upsertLyricsOverride({
        trackId: input.trackId,
        lrcText: normalizedText,
        sourceLabel: input.sourceLabel ?? '多源同步歌词',
        updatedAt: Date.now(),
      });
      this.lyricsFilledInSession += 1;
      if (!input.deferInvalidate) this.invalidate();
      return { written: true, lrcFilePath };
    }

    // 方案 A（受控源写关闭时的纯私有库模式）：绝不修改 NAS / 本地音频源目录；
    // 若源目录已存在同名 .lrc 且试图覆盖，仍严格触发 Audit #06 门禁拒绝。
    const cachedDirStems = this.dirLrcStemsCache.get(track.dirKey);
    const lrcExists = cachedDirStems
      ? cachedDirStems.has(stem.normalize('NFC').toLowerCase())
      : await fsp.access(lrcFilePath).then(() => true, () => false);
    if (lrcExists && !(input.manual && input.overwriteExisting)) {
      if (input.overwriteExisting) {
        this.assertSourceWriteAllowed('写入源目录歌词 .lrc');
      }
      throw new Error(`同目录已存在同名歌词文件 ${stem}.lrc；如需替换请开启源目录写入并勾选允许覆盖`);
    }
    if (!input.overwriteExisting && this.store.getLyricsOverride(input.trackId)) {
      throw new Error('私有歌词库已存在该曲目缓存；如需替换请勾选允许覆盖');
    }
    this.store.upsertLyricsOverride({
      trackId: input.trackId,
      lrcText: normalizedText,
      sourceLabel: input.sourceLabel ?? '多源同步歌词',
      updatedAt: Date.now(),
    }, input.manual);
    this.lyricsFilledInSession += 1;
    if (!input.deferInvalidate) this.notePrivateLyrics(input.trackId);
    if (input.manual) this.onLyricsConfirmed?.(input.trackId);
    return { written: true, lrcFilePath: `mousa-db://lyrics/${input.trackId}` };
  }

  getLyricsBatchStatus(): LibraryGovernanceLyricsBatchJobStatus {
    return { ...this.lyricsBatchStatus };
  }

  startLyricsBatch(input: { scope?: ScanScope | undefined; maxTracks?: number | undefined; privateOnly?: boolean | undefined }): LibraryGovernanceLyricsBatchJobStatus {
    if (this.lyricsBatchStatus.state === 'running') {
      return { ...this.lyricsBatchStatus };
    }
    if (this.onlineAllowedOverride && !this.onlineAllowedOverride()) {
      const now = Date.now();
      this.lyricsBatchStatus = {
        state: 'completed',
        totalTracks: 0,
        processedTracks: 0,
        writtenCount: 0,
        skippedCount: 0,
        failedCount: 0,
        currentTrackLabel: '未启用联网识别，保留本地歌词',
        startedAt: now,
        updatedAt: now,
      };
      return { ...this.lyricsBatchStatus };
    }
    const snap = this.getSnapshot(false,input.scope);
    const cap = input.maxTracks && input.maxTracks > 0 ? Math.min(input.maxTracks, 100_000) : 20_000;
    const missedCache = this.loadMissedCache('lyrics_batch_missed_v1');
    const dbLyricsIds = this.store.getAllLyricsOverrideIds();

    // 仅选择已确认缺词的项目。提交前若目录索引失效，重新核对原目录。
    const confirmedMissing: typeof snap.lrcTrackTargets = [];
    const uncheckedMissing: typeof snap.lrcTrackTargets = [];
    for (const t of snap.lrcTrackTargets) {
      if (input.scope && !input.scope.tracks.has(t.trackId)) continue;
      if (missedCache.has(t.trackId) || dbLyricsIds.has(t.trackId) || snap.tracksById.get(t.trackId)?.embeddedLyrics
        || !t.durationMs || !t.artist || !credible(t.artist) || !credible(t.title)
        || /纯音乐|純音樂|instrumental|伴奏|karaoke|交响|协奏|奏鸣/iu.test([t.title,t.album].join(' '))) continue;
      const stems = this.dirLrcStemsCache.get(t.dirKey);
      if (stems) {
        const audioStem = path.basename(t.relative, path.extname(t.relative)).normalize('NFC').toLowerCase();
        if (stems.has(audioStem)) continue;
        confirmedMissing.push(t);
      } else {
        uncheckedMissing.push(t);
      }
    }
    const targets = [...confirmedMissing, ...uncheckedMissing].slice(0, cap);
    const now = Date.now();
    this.lyricsBatchAbort = false;
    const stop = this.lyricsBatchStop = new AbortController();
    this.lyricsBatchStatus = {
      state: targets.length > 0 ? 'running' : 'completed',
      totalTracks: targets.length,
      processedTracks: 0,
      writtenCount: 0,
      skippedCount: 0,
      failedCount: 0,
      ...(targets.length > 0 ? { currentTrackLabel: '正在启动五路多源同步歌词检索…' } : {}),
      startedAt: now,
      updatedAt: now,
    };
    if (targets.length === 0) {
      return { ...this.lyricsBatchStatus };
    }

    this.lyricsBatchPromise = (async () => {
      let writtenSinceFlush = 0;
      const onDemandPersist: Array<{ dirKey: string; stems: string[]; scannedAt: number }> = [];
      const flushOnDemandDirs = () => {
        if (onDemandPersist.length === 0) return;
        const slice = onDemandPersist.splice(0, onDemandPersist.length);
        try {
          this.store.upsertDirLrcIndexBatch(slice);
        } catch {
          // non-fatal
        }
      };
      try {
        // 各工作线程按曲目领取任务，自动识别已领取的项目不重复派发。
        const allowLyricsOnline = () =>
          !this.lyricsBatchAbort && !stop.signal.aborted && (!this.onlineAllowedOverride || this.onlineAllowedOverride());
        const batchLyricsResolver = this.onlineAllowedOverride
          ? new MultiSourceLyricsResolver(
              this.createGuardedFetch(allowLyricsOnline),
              this.createGuardedNetease(allowLyricsOnline),
            )
          : this.lyricsResolver;
        let cursor = 0;
        const workerCount = Math.min(3, targets.length);
        const runWorker = async () => {
          while (!this.lyricsBatchAbort) {
            if (!allowLyricsOnline()) {
              this.lyricsBatchAbort = true;
              stop.abort();
              break;
            }
            if (this.playbackBusy()) await this.yieldToPlayback(() => this.lyricsBatchAbort);
            if (!allowLyricsOnline()) {
              this.lyricsBatchAbort = true;
              stop.abort();
              break;
            }
            const idx = cursor++;
            if (idx >= targets.length) break;
            const t = targets[idx]!;
            const releaseLyrics = this.lyricsTasks.claim(t.trackId);
            if (!releaseLyrics) {
              this.lyricsBatchStatus = { ...this.lyricsBatchStatus, processedTracks: this.lyricsBatchStatus.processedTracks + 1,
                skippedCount: this.lyricsBatchStatus.skippedCount + 1, updatedAt: Date.now() };
              continue;
            }
            const label = [t.artist, t.title].filter(Boolean).join(' - ');
            this.lyricsBatchStatus = {
              ...this.lyricsBatchStatus,
              currentTrackLabel: label,
              updatedAt: Date.now(),
            };
            try {
              const fullAudio = path.join(t.rootPath, t.relative);
              const dirFull = path.dirname(fullAudio);
              const stem = path.basename(fullAudio, path.extname(fullAudio));
              const normStem = stem.normalize('NFC').toLowerCase();
              let cachedStems = this.dirLrcStemsCache.get(t.dirKey);
              if (!cachedStems) {
                const stems = new Set<string>();
                try {
                  const names = await fsp.readdir(dirFull);
                  for (const f of names) {
                    if (f.toLowerCase().endsWith('.lrc')) {
                      stems.add(f.slice(0, -4).normalize('NFC').toLowerCase());
                    }
                  }
                } catch {
                  // 读取失败不可缓存为空目录，也不可凭此向外查询。
                  this.lrcDirReadFailedUntil.set(t.dirKey, Date.now() + 60_000);
                  throw new Error('歌词目录暂时无法读取，请在来源恢复后重试。');
                }
                this.dirLrcStemsCache.set(t.dirKey, stems);
                onDemandPersist.push({ dirKey: t.dirKey, stems: [...stems], scannedAt: Date.now() });
                if (onDemandPersist.length >= 50) flushOnDemandDirs();
                cachedStems = stems;
              }
              const hasDiskLrc = cachedStems.has(normStem);
              if (hasDiskLrc || this.store.getLyricsOverride(t.trackId)) {
                this.lyricsBatchStatus = {
                  ...this.lyricsBatchStatus,
                  processedTracks: this.lyricsBatchStatus.processedTracks + 1,
                  skippedCount: this.lyricsBatchStatus.skippedCount + 1,
                  updatedAt: Date.now(),
                };
                continue;
              }

              if (this.playbackBusy()) await this.yieldToPlayback(() => this.lyricsBatchAbort);
              if (!allowLyricsOnline()) {
                this.lyricsBatchAbort = true;
                stop.abort();
                break;
              }
              const matched = await batchLyricsResolver.findBestSyncedLyrics({
                signal: stop.signal, title: t.title,
                ...(t.artist ? { artist: t.artist } : {}),
                ...(t.album ? { album: t.album } : {}),
                ...(t.durationMs !== undefined ? { durationMs: t.durationMs } : {}),
              }, true);
              if (this.playbackBusy()) await this.yieldToPlayback(() => this.lyricsBatchAbort);
              if (!allowLyricsOnline()) {
                this.lyricsBatchAbort = true;
                stop.abort();
                break;
              }

              if (matched?.lrcText && !this.store.getLyricsOverride(t.trackId)
                  && !(await fsp.readdir(dirFull)).some(n => n.normalize('NFC').toLowerCase() === normStem+'.lrc')) {
                if (stop.signal.aborted || !allowLyricsOnline() || this.store.getLyricsOverride(t.trackId)) continue;
                await this.applyTrackLyrics({
                  trackId: t.trackId,
                  lrcText: matched.lrcText,
                  overwriteExisting: false,
                  sourceLabel: matched.sourceLabel,
                  deferInvalidate: true,
                  privateOnly: input.privateOnly,
                  resolvedTrack: { rootPath: t.rootPath, relative: t.relative, dirKey: t.dirKey },
                });
                writtenSinceFlush += 1;
                this.lyricsBatchStatus = {
                  ...this.lyricsBatchStatus,
                  processedTracks: this.lyricsBatchStatus.processedTracks + 1,
                  writtenCount: this.lyricsBatchStatus.writtenCount + 1,
                  updatedAt: Date.now(),
                };
                if (writtenSinceFlush >= 25) {
                  writtenSinceFlush = 0;
                  this.saveMissedCache('lyrics_batch_missed_v1', missedCache);
                  flushOnDemandDirs();
                }
              } else {
                missedCache.set(t.trackId, Date.now());
                this.lyricsBatchStatus = {
                  ...this.lyricsBatchStatus,
                  processedTracks: this.lyricsBatchStatus.processedTracks + 1,
                  skippedCount: this.lyricsBatchStatus.skippedCount + 1,
                  updatedAt: Date.now(),
                };
                if (this.lyricsBatchStatus.skippedCount % 50 === 0) {
                  this.saveMissedCache('lyrics_batch_missed_v1', missedCache);
                  flushOnDemandDirs();
                }
              }
              await new Promise(resolve => setTimeout(resolve, 100));
            } catch (err) {
              this.lyricsBatchStatus = {
                ...this.lyricsBatchStatus,
                processedTracks: this.lyricsBatchStatus.processedTracks + 1,
                failedCount: this.lyricsBatchStatus.failedCount + 1,
                error: err instanceof Error ? err.message : String(err),
                updatedAt: Date.now(),
              };
            } finally { releaseLyrics(); }
          }
        };

        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        flushOnDemandDirs();
        this.saveMissedCache('lyrics_batch_missed_v1', missedCache);
        this.lyricsBatchStatus = {
          ...this.lyricsBatchStatus,
          state: this.lyricsBatchAbort ? 'stopped' : 'completed',
          updatedAt: Date.now(),
        };
        if (this.lyricsBatchStatus.writtenCount > 0 || onDemandPersist.length > 0) {
          this.invalidate();
          this.onGovernanceMutated?.();
        }
      } catch (err) {
        flushOnDemandDirs();
        this.saveMissedCache('lyrics_batch_missed_v1', missedCache);
        this.lyricsBatchStatus = {
          ...this.lyricsBatchStatus,
          state: 'error',
          error: err instanceof Error ? err.message : String(err),
          updatedAt: Date.now(),
        };
      } finally {
        this.lyricsBatchPromise = null;
      }
    })();

    return { ...this.lyricsBatchStatus };
  }

  stopLyricsBatch(): LibraryGovernanceLyricsBatchJobStatus {
    this.lyricsBatchAbort = true;
    this.lyricsBatchStop?.abort();
    if (this.lyricsBatchStatus.state === 'running') {
      this.lyricsBatchStatus = {
        ...this.lyricsBatchStatus,
        state: 'stopped',
        updatedAt: Date.now(),
      };
    }
    return { ...this.lyricsBatchStatus };
  }

  private resolveSnapshotRoot(rootId?: string): RawRoot {
    const snap = this.getSnapshot(false);
    if (rootId) {
      const root = snap.rootsById.get(rootId);
      if (!root || !root.path || !fs.existsSync(root.path)) {
        throw new Error('指定的共享曲库根目录当前未挂载或不存在');
      }
      return root;
    }
    // 自动挑选曲目数最多且当前已挂载的非嵌套主根（如共享 NAS 的 /Volumes/RoonMusic-4/RoonMusic/华语）
    const primaryRoots = snap.health.roots
      .filter(r => !r.overlappedByRootId && r.path && fs.existsSync(r.path))
      .sort((a, b) => b.trackCount - a.trackCount);
    const chosen = primaryRoots[0];
    if (!chosen) {
      throw new Error('当前没有已挂载的共享曲库根目录可供同步快照');
    }
    return snap.rootsById.get(chosen.rootId)!;
  }

  async exportSnapshot(input: { rootId?: string | undefined }): Promise<LibraryGovernanceSnapshotSyncResult> {
    const root = this.resolveSnapshotRoot(input.rootId);
    const snap = this.getSnapshot(false);
    let overlays = this.store.getAllOverlays();
    const durations = this.store.getAllDurations();
    const aliases = this.store.listArtistAliases();
    const primaryEditions = this.store.getAllPrimaryEditions();

    // Audit #07: Strictly scope snapshot export to the selected library root (never bleed across roots!)
    // and preserve CUE segment bounds via `portableKey` (`relative` or `relative@startMs-endMs`).
    const rootAssetIds = new Set<string>();
    const rootBaseRelatives = new Set<string>();
    const rootPortableKeyCounts = new Map<string, number>();
    for (const tr of snap.tracksById.values()) {
      if (tr.rootId !== root.rootId) continue;
      rootAssetIds.add(tr.assetId);
      rootBaseRelatives.add(tr.relative.normalize('NFC'));
      rootPortableKeyCounts.set(tr.portableKey, (rootPortableKeyCounts.get(tr.portableKey) ?? 0) + 1);
    }

    const overlaysByRelative: Record<string, {
      role: LibraryGovernanceTrackRole;
      title?: string;
      artist?: string;
      canonicalArtist?: string;
      album?: string;
      year?: number;
      language?: string;
      region?: string;
      editionKind?: string;
      editionLabel?: string;
      confidence: number;
      ruleSource: string;
    }> = {};
    for (const [trackId, ov] of overlays.entries()) {
      const tr = snap.tracksById.get(trackId);
      if (!tr || tr.rootId !== root.rootId) continue;
      // Skip intra-root ambiguous keys so two distinct tracks never clobber each other
      if ((rootPortableKeyCounts.get(tr.portableKey) ?? 0) > 1) continue;
      overlaysByRelative[tr.portableKey] = {
        role: ov.role,
        ...(ov.title !== undefined ? { title: ov.title } : {}),
        ...(ov.artist !== undefined ? { artist: ov.artist } : {}),
        ...(ov.canonicalArtist !== undefined ? { canonicalArtist: ov.canonicalArtist } : {}),
        ...(ov.album !== undefined ? { album: ov.album } : {}),
        ...(ov.year !== undefined ? { year: ov.year } : {}),
        ...(ov.language !== undefined ? { language: ov.language } : {}),
        ...(ov.region !== undefined ? { region: ov.region } : {}),
        ...(ov.editionKind !== undefined ? { editionKind: ov.editionKind } : {}),
        ...(ov.editionLabel !== undefined ? { editionLabel: ov.editionLabel } : {}),
        confidence: ov.confidence,
        ruleSource: ov.ruleSource,
      };
    }

    const durationsByRelative: Record<string, { durationMs: number; sampleRate?: number; bitDepth?: number; channels?: number }> = {};
    for (const rec of durations.values()) {
      if (!rec.relative || !rootAssetIds.has(rec.assetId)) continue;
      durationsByRelative[rec.relative.normalize('NFC')] = {
        durationMs: rec.durationMs,
        ...(rec.sampleRate !== undefined ? { sampleRate: rec.sampleRate } : {}),
        ...(rec.bitDepth !== undefined ? { bitDepth: rec.bitDepth } : {}),
        ...(rec.channels !== undefined ? { channels: rec.channels } : {}),
      };
    }

    const customAliases = aliases.map(a => ({ aliasDisplay: a.aliasDisplay, canonicalName: a.canonicalName }));
    const pinnedList = [...primaryEditions.values()]
      .filter((p) => p.rootId === root.rootId)
      .map(p => ({
        groupKey: p.groupKey,
        relativeDir: p.relativeDir.normalize('NFC'),
        ...(p.editionLabel ? { editionLabel: p.editionLabel } : {}),
      }));

    const rawAudioSync = this.exportAudioSyncData?.();
    let scopedLoudnessByRelative: Record<string, unknown> | undefined;
    if (rawAudioSync?.loudnessByRelative) {
      scopedLoudnessByRelative = {};
      for (const [rawKey, val] of Object.entries(rawAudioSync.loudnessByRelative)) {
        const normKey = rawKey.normalize('NFC');
        const atIdx = normKey.lastIndexOf('@');
        const baseRel = atIdx > 0 && /@\d+-\d+$/u.test(normKey.slice(atIdx)) ? normKey.slice(0, atIdx) : normKey;
        if (rootBaseRelatives.has(baseRel)) {
          scopedLoudnessByRelative[normKey] = val;
        }
      }
    }
    const exportedAt = Date.now();
    const payload = {
      version: 1 as const,
      rootScoped: true as const,
      sourceRootId: root.rootId,
      sourceRootLabel: root.label,
      exportedAt,
      overlaysByRelative,
      aliases: customAliases,
      primaryEditions: pinnedList,
      durationsByRelative,
      ...(rawAudioSync ? {
        audioLoudnessByRelative: scopedLoudnessByRelative ?? {},
        audioEnginePortableState: rawAudioSync.portableState,
      } : {}),
    };

    const destPath = path.join(root.path, GOVERNANCE_SNAPSHOT_FILENAME);
    const tmpPath = `${destPath}.tmp-${exportedAt}`;
    const compressed = gzipSync(Buffer.from(JSON.stringify(payload), 'utf8'));
    await fsp.writeFile(tmpPath, compressed);
    await fsp.rename(tmpPath, destPath);

    return {
      filePath: destPath,
      overlaysCount: Object.keys(overlaysByRelative).length,
      aliasesCount: customAliases.length,
      primaryEditionsCount: pinnedList.length,
      durationsCount: Object.keys(durationsByRelative).length,
      timestamp: exportedAt,
    };
  }

  async importSnapshot(input: { rootId?: string | undefined }): Promise<LibraryGovernanceSnapshotSyncResult> {
    const root = this.resolveSnapshotRoot(input.rootId);
    const srcPath = path.join(root.path, GOVERNANCE_SNAPSHOT_FILENAME);
    if (!fs.existsSync(srcPath)) {
      throw new Error(`共享目录尚未找到同步快照文件：${srcPath}（请先在另一台 Mac 点击「导出治理快照到共享盘」）`);
    }
    const rawBuf = await fsp.readFile(srcPath);
    const parsed = JSON.parse(gunzipSync(rawBuf).toString('utf8')) as {
      version?: number;
      rootScoped?: boolean;
      overlaysByRelative?: Record<string, {
        role?: LibraryGovernanceTrackRole;
        title?: string;
        artist?: string;
        canonicalArtist?: string;
        album?: string;
        year?: number;
        language?: string;
        region?: string;
        editionKind?: string;
        editionLabel?: string;
        confidence?: number;
        ruleSource?: string;
      }>;
      aliases?: Array<{ aliasDisplay: string; canonicalName: string }>;
      primaryEditions?: Array<{ groupKey: string; relativeDir: string; editionLabel?: string }>;
      durationsByRelative?: Record<string, { durationMs: number; sampleRate?: number; bitDepth?: number; channels?: number }>;
      audioLoudnessByRelative?: Record<string, unknown>;
      audioEnginePortableState?: unknown;
    };
    if (parsed.version !== 1) {
      throw new Error('不支持的治理快照版本');
    }

    const snap = this.getSnapshot(false);
    // Audit #07: Strictly index ONLY tracks belonging to the target `root.rootId` (never match tracks in other roots!)
    // and mark intra-root duplicate keys as ambiguous (`null`) instead of silently picking the first hit.
    const AMBIGUOUS = null;
    const trackByPortableKey = new Map<string, RawTrack | null>();
    const nonSegmentByBaseRel = new Map<string, RawTrack | null>();
    const assetByRel = new Map<string, { assetId: string; relative: string } | null>();
    const rootDirSet = new Set<string>();

    for (const tr of snap.tracksById.values()) {
      if (tr.rootId !== root.rootId) continue;
      const normRel = tr.relative.normalize('NFC');
      const existingPortable = trackByPortableKey.get(tr.portableKey);
      if (existingPortable === undefined) {
        trackByPortableKey.set(tr.portableKey, tr);
      } else if (existingPortable !== AMBIGUOUS && existingPortable.trackId !== tr.trackId) {
        trackByPortableKey.set(tr.portableKey, AMBIGUOUS);
      }

      if (!tr.isCueSegment) {
        const existingBase = nonSegmentByBaseRel.get(normRel);
        if (existingBase === undefined) {
          nonSegmentByBaseRel.set(normRel, tr);
        } else if (existingBase !== AMBIGUOUS && existingBase.trackId !== tr.trackId) {
          nonSegmentByBaseRel.set(normRel, AMBIGUOUS);
        }
      }

      const existingAsset = assetByRel.get(normRel);
      if (existingAsset === undefined) {
        assetByRel.set(normRel, { assetId: tr.assetId, relative: tr.relative });
      } else if (existingAsset !== AMBIGUOUS && existingAsset.assetId !== tr.assetId) {
        assetByRel.set(normRel, AMBIGUOUS);
      }

      const dir = getRelativeDir(normRel);
      if (dir) rootDirSet.add(dir);
    }

    // 1. 导入艺人别名规则
    let aliasesCount = 0;
    for (const a of parsed.aliases ?? []) {
      if (a.aliasDisplay && a.canonicalName) {
        this.store.upsertArtistAlias(a.aliasDisplay, a.canonicalName);
        aliasesCount += 1;
      }
    }

    // 2. 按根内便携键（相对路径或 CUE 相对路径@起点-终点）重映射曲目治理叠加层（一次可撤回批次）
    const patches: Array<Parameters<LibraryGovernanceStore['applyOverlayBatch']>[0]['patches'][number]> = [];
    let matchedTracksCount = 0;
    let unmatchedTracksCount = 0;
    for (const [rel, ov] of Object.entries(parsed.overlaysByRelative ?? {})) {
      const norm = rel.normalize('NFC');
      const matched = trackByPortableKey.get(norm);
      if (!matched) {
        unmatchedTracksCount += 1;
        continue;
      }
      matchedTracksCount += 1;
      patches.push({
        trackId: matched.trackId,
        ...(ov.role ? { role: ov.role } : {}),
        ...(ov.title !== undefined ? { title: ov.title } : {}),
        ...(ov.artist !== undefined ? { artist: ov.artist } : {}),
        ...(ov.canonicalArtist !== undefined ? { canonicalArtist: ov.canonicalArtist } : {}),
        ...(ov.album !== undefined ? { album: ov.album } : {}),
        ...(ov.year !== undefined ? { year: ov.year } : {}),
        ...(ov.language !== undefined ? { language: ov.language } : {}),
        ...(ov.region !== undefined ? { region: ov.region } : {}),
        ...(ov.editionKind !== undefined ? { editionKind: ov.editionKind } : {}),
        ...(ov.editionLabel !== undefined ? { editionLabel: ov.editionLabel } : {}),
        confidence: ov.confidence ?? 0.99,
        ruleSource: ov.ruleSource ?? 'snapshot-import',
      });
    }
    if (patches.length > 0) {
      this.store.applyOverlayBatch({
        action: 'snapshot-import',
        title: `同步导入双机曲库治理快照（命中 ${matchedTracksCount.toLocaleString()} 首）`,
        patches,
      });
    }

    // 3. 按根内相对路径重映射 64KB 真实时长缓存
    const now = Date.now();
    const durationBatch: DurationCacheRecord[] = [];
    for (const [rel, d] of Object.entries(parsed.durationsByRelative ?? {})) {
      const asset = assetByRel.get(rel.normalize('NFC'));
      if (!asset) continue;
      durationBatch.push({
        assetId: asset.assetId,
        relative: asset.relative,
        durationMs: d.durationMs,
        ...(d.sampleRate !== undefined ? { sampleRate: d.sampleRate } : {}),
        ...(d.bitDepth !== undefined ? { bitDepth: d.bitDepth } : {}),
        ...(d.channels !== undefined ? { channels: d.channels } : {}),
        scannedAt: now,
      });
    }
    if (durationBatch.length > 0) {
      this.store.upsertDurations(durationBatch);
    }

    // 4. 重映射首选发烧版本锁定（仅匹配当前根）
    let primaryEditionsCount = 0;
    for (const p of parsed.primaryEditions ?? []) {
      const normDir = p.relativeDir.normalize('NFC');
      if (rootDirSet.size > 0 && !rootDirSet.has(normDir) && parsed.rootScoped !== true) {
        continue;
      }
      this.store.setPrimaryEdition({
        groupKey: p.groupKey,
        rootId: root.rootId,
        relativeDir: normDir,
        ...(p.editionLabel ? { editionLabel: p.editionLabel } : {}),
        updatedAt: now,
      });
      primaryEditionsCount += 1;
    }

    // 5. 同步 64-bit 音频引擎响度扫描库与便携自定义 EQ / UPnP 配置（保留 CUE 分轨身份 + 绑定本机文件签名）
    if (this.importAudioSyncData && (parsed.audioLoudnessByRelative || parsed.audioEnginePortableState)) {
      const statSigCache = new Map<string, string | undefined>();
      const resolveLocalFileSignature = (tr: RawTrack, segSuffix: string): string | undefined => {
        if (tr.fileSignature) return tr.fileSignature;
        if (!tr.rootPath) return undefined;
        const fullPath = path.join(tr.rootPath, tr.relative);
        let base = statSigCache.get(fullPath);
        if (base === undefined && !statSigCache.has(fullPath)) {
          try {
            const st = fs.statSync(fullPath);
            base = st.isFile() ? `${st.size}:${Math.trunc(st.mtimeMs)}` : undefined;
          } catch {
            base = undefined;
          }
          statSigCache.set(fullPath, base);
        }
        return base ? `${base}${segSuffix}` : undefined;
      };

      try {
        this.importAudioSyncData(
          {
            ...(parsed.audioLoudnessByRelative ? { loudnessByRelative: parsed.audioLoudnessByRelative } : {}),
            ...(parsed.audioEnginePortableState !== undefined ? { portableState: parsed.audioEnginePortableState } : {}),
          },
          (relKey: string) => {
            const norm = relKey.normalize('NFC');
            const atIdx = norm.lastIndexOf('@');
            const segSuffix = atIdx > 0 && /@\d+-\d+$/u.test(norm.slice(atIdx)) ? norm.slice(atIdx) : '';
            const baseRel = segSuffix ? norm.slice(0, atIdx) : norm;

            // Priority 1: Exact root-scoped portableKey match (matches exact CUE segment track row!)
            const exact = trackByPortableKey.get(norm);
            if (exact) {
              const albumName = (exact.rawAlbum ?? '').trim();
              const artistName = (exact.rawArtist ?? '').trim();
              const dirName = path.basename(path.dirname(path.join(exact.rootPath || root.path, exact.relative)));
              const albumKey = albumName
                ? buildLoudnessAlbumKey(albumName, artistName || dirName)
                : `dir:${path.join(exact.rootPath || root.path, getRelativeDir(exact.relative))}`;
              const fileSignature = resolveLocalFileSignature(exact, segSuffix);
              return {
                trackKey: `track:${exact.trackId}`,
                albumKey,
                relativePath: norm,
                ...(fileSignature ? { fileSignature } : {}),
              };
            }

            // Priority 2: CUE segment imported onto a Mac whose DB only has the parent whole-disc track
            // Keep `@start-end` suffix on trackKey so distinct CUE segments NEVER collide on ON CONFLICT(track_key)!
            if (segSuffix) {
              const parent = nonSegmentByBaseRel.get(baseRel);
              if (!parent) return null;
              const albumName = (parent.rawAlbum ?? '').trim();
              const artistName = (parent.rawArtist ?? '').trim();
              const dirName = path.basename(path.dirname(path.join(parent.rootPath || root.path, parent.relative)));
              const albumKey = albumName
                ? buildLoudnessAlbumKey(albumName, artistName || dirName)
                : `dir:${path.join(parent.rootPath || root.path, getRelativeDir(parent.relative))}`;
              const fileSignature = resolveLocalFileSignature(parent, segSuffix);
              return {
                trackKey: `track:${parent.trackId}${segSuffix}`,
                albumKey,
                relativePath: norm,
                ...(fileSignature ? { fileSignature } : {}),
              };
            }

            return null;
          },
        );
      } catch {
        // 音频引擎同步失败不阻断曲库治理导入
      }
    }

    this.invalidate();
    this.onGovernanceMutated?.();

    return {
      filePath: srcPath,
      overlaysCount: patches.length,
      aliasesCount,
      primaryEditionsCount,
      durationsCount: durationBatch.length,
      matchedTracksCount,
      unmatchedTracksCount,
      timestamp: now,
    };
  }

  // ---------------------------------------------------------------------------
  // Mousa 7.1: Dual-Axis Genre × Language Facets, Online Enrich, SACD ISO Masters & Smart Candidates
  // ---------------------------------------------------------------------------

  // 只按曲目编号匹配。分段读取，避免一次分配整张声学表。
  private cachedAcoustics() {
    if(this.acousticGenreCache && Date.now()-this.acousticGenreCache.checkedAt<15_000) return this.acousticGenreCache;
    const it=this.acousticPages(false);
    for(;;){
      const next=it.next();
      if(next.done) return next.value;
    }
  }

  private *acousticPages(force:boolean):Generator<void,{
    byTrackId: Map<string,AcousticGenreHint>;
    byRelative: Map<string,AcousticGenreHint>;
  }> {
    const now = Date.now();
    if (!force && this.acousticGenreCache && now - this.acousticGenreCache.checkedAt < 15_000) {
      return this.acousticGenreCache;
    }
    const empty = { versionKey:'', checkedAt:now, byTrackId: new Map<string, AcousticGenreHint>(), byRelative: new Map<string, AcousticGenreHint>() };
    if (!this.acousticIndexDir) return (this.acousticGenreCache=empty);
    const ptrPath = path.join(this.acousticIndexDir, 'current.json');
    if (!fs.existsSync(ptrPath)) return (this.acousticGenreCache=empty);
    try {
      const st = fs.statSync(ptrPath);
      const ptr = safeJson<{ version?: string; indexVersion?: string; dir?: string }>(fs.readFileSync(ptrPath, 'utf8'), {});
      const dirName = ptr.dir || ptr.version || ptr.indexVersion || '';
      const versionKey = `${dirName}:${st.mtimeMs}`;
      if (this.acousticGenreCache && this.acousticGenreCache.versionKey === versionKey) {
        this.acousticGenreCache.checkedAt = now;
        return this.acousticGenreCache;
      }
      const candidates = [
        dirName ? path.join(this.acousticIndexDir, dirName, 'audio_features.v1.sqlite') : '',
        dirName ? path.join(this.acousticIndexDir, 'versions', dirName, 'audio_features.v1.sqlite') : '',
      ].filter(Boolean);
      const dbPath = candidates.find(p => fs.existsSync(p));
      if (!dbPath) return (this.acousticGenreCache=empty);
      const byTrackId = new Map<string, AcousticGenreHint>();
      const byRelative = new Map<string, AcousticGenreHint>();
      const adb=new DatabaseSync(dbPath,{readOnly:true});
      try {
        adb.exec('PRAGMA query_only=ON;PRAGMA busy_timeout=250');
        let n=0;
        const rows = adb.prepare(`
          SELECT local_track_id, relative_path, primary_genre, sub_genres_json, genre_confidence
          FROM acoustic_tracks
          WHERE primary_genre IS NOT NULL AND primary_genre != ''
        `).iterate() as Iterable<{
          local_track_id: string | null;
          relative_path: string | null;
          primary_genre: string;
          sub_genres_json: string | null;
          genre_confidence: number | null;
        }>;
        for (const row of rows) {
          // 不让低分旧模型或描述录音规格、演出场景的标签代替音乐风格。
          if (!Number.isFinite(row.genre_confidence) || (row.genre_confidence ?? 0)<0.72 ||
              ['发烧人声','现场演唱会','未知','其他'].includes(row.primary_genre)) continue;
          const subs = safeJson<string[]>(row.sub_genres_json, []).filter(s => typeof s === 'string' && s.length > 0);
          const hint: AcousticGenreHint = {
            primaryGenre: row.primary_genre,
            subGenres: subs,
            confidence: typeof row.genre_confidence === 'number' && Number.isFinite(row.genre_confidence)
              ? Math.max(0.55, Math.min(0.84, row.genre_confidence))
              : 0.78,
          };
          if (row.local_track_id) byTrackId.set(row.local_track_id, hint);
          if (++n%512===0) yield;
        }
      } finally { adb.close(); }
      this.acousticGenreCache = { versionKey, checkedAt: now, byTrackId, byRelative };
      return this.acousticGenreCache;
    } catch {
      return (this.acousticGenreCache=empty);
    }
  }

  private lookupAcousticGenreHint(trackId: string, relativePath: string): AcousticGenreHint | undefined {
    const cache = this.cachedAcoustics();
    const byId = cache.byTrackId.get(trackId);
    if (byId) return byId;
    return undefined;
  }

  // 快速浏览与完整治理共用同一份证据、同一版次分组和同一套多数票规则。
  private *genreDecisions(rawTracks: Iterable<RawTrack>, overlays:ReadonlyMap<string,TrackGovernanceOverlayRecord>,
    rootsById:ReadonlyMap<string,RawRoot>) {
    const byDirForGenre = new Map<string, Array<{
      t: RawTrack;
      rootLabel: string;
      effTitle: string;
      effArtist: string;
      effAlbum: string;
    }>>();

    for (const t of rawTracks) {
      if (rootsById.get(t.rootId)?.overlappedByRootId) continue;
      const ov = overlays.get(t.trackId);
      if (ov?.role === 'whole_disc_master' || ov?.role === 'sacd_iso_master') continue;
      const rootLabel = rootsById.get(t.rootId)?.label ?? '';
      const isManualOverlay = ov?.genreSource === 'manual' || ov?.ruleSource === 'manual' || ov?.ruleSource === 'manual-genre-batch';
      const hasLegacyShortLang = ov?.language === 'zh' || ov?.language === 'yue';
      const hasSuspectAutoJpKrInChineseRoot =
        !isManualOverlay
        && (
          ((ov?.language === 'ja' || ov?.language === 'ko') && /(?:^|\/)(?:华语|華語|国语|國語|粤语|粵語)(?:\/|$)/iu.test(rootLabel))
          || (ov?.language === 'ko' && ov?.ruleSource === 'path-sibling-infer' && /(?:^|\/)(?:日韩|日韓)(?:\/|$)/iu.test(rootLabel))
        );
      if ((isManualOverlay && ov?.primaryGenre) || (ov?.genreSource === 'online_db' && !t.rawGenres?.length && ov.primaryGenre && ov.language && !hasLegacyShortLang && !hasSuspectAutoJpKrInChineseRoot)) {
        yield { item:{t,rootLabel,effTitle:"",effArtist:"",effAlbum:""}, ov, res:null, kept:true };
        continue;
      }
      const artist = ov?.canonicalArtist ?? ov?.artist ?? t.rawArtist;
      const album = ov?.album ?? t.rawAlbum;
      const groupId = artist && album && credible(artist) && credible(album)
        ? JSON.stringify([t.rootId,t.dirKey,artist.normalize('NFC').trim().toLowerCase(),
          album.normalize('NFC').trim().toLowerCase(),ov?.year ?? t.rawYear,ov?.editionLabel,ov?.editionKind])
        : t.trackId;
      let list = byDirForGenre.get(groupId);
      if (!list) { list = []; byDirForGenre.set(groupId, list); }
      list.push({
        t,
        rootLabel,
        effTitle: ov?.title ?? t.rawTitle ?? '',
        effArtist: ov?.canonicalArtist ?? ov?.artist ?? t.rawArtist ?? '',
        effAlbum: ov?.album ?? t.rawAlbum ?? '',
      });
    }

    for (const group of byDirForGenre.values()) {
      const classifiedMap = new Map<string, ReturnType<typeof classifyTrackDualAxis>>();
      for (const item of group) {
        const ov = overlays.get(item.t.trackId);
        const acousticHit = this.lookupAcousticGenreHint(item.t.trackId, item.t.relative);
        const res = classifyTrackDualAxis({
          trackId: item.t.trackId,
          rootLabel: item.rootLabel,
          relativePath: item.t.relative,
          title: item.effTitle,
          artist: item.effArtist,
          album: item.effAlbum,
          ...(item.t.rawGenres?.length ? { embeddedGenres: item.t.rawGenres } : {}),
          ...(acousticHit ? {
            acousticPrimaryGenre: acousticHit.primaryGenre,
            acousticSubGenres: acousticHit.subGenres,
            acousticConfidence: acousticHit.confidence,
          } : {}),
          ...(ov ? {
            existingOverlay: {
              ...(ov.primaryGenre ? { primaryGenre: ov.primaryGenre } : {}),
              ...(ov.subGenres ? { subGenres: ov.subGenres } : {}),
              ...(ov.language ? { language: ov.language } : {}),
              ...(ov.region ? { region: ov.region } : {}),
              ...(ov.genreConfidence !== undefined ? { genreConfidence: ov.genreConfidence } : {}),
              ...(ov.genreSource ? { genreSource: ov.genreSource } : {}),
            },
          } : {}),
        });
        classifiedMap.set(item.t.trackId, res);
      }
      // 少于半张专辑有标签时，至少三首不同标题明确一致，且没有反例，才补主流派。
      // 不拿同名再版、其他目录、选集、语言或推断结果充当证据。
      const distinct = new Set<string>();
      const strong = new Set<PrimaryGenreCode>();
      for (const member of group) {
        const vote = classifiedMap.get(member.t.trackId);
        if (vote?.primaryGenre && vote.source === 'embedded_tag' && vote.confidence>=0.85) {
          strong.add(vote.primaryGenre);
          if (credible(member.effTitle)) distinct.add(member.effTitle.normalize('NFC').trim().toLowerCase());
        }
      }
      const consensus = strong.size===1 && distinct.size>=3 && distinct.size*3>=group.length &&
        group.every(m=>!m.t.isCueSegment && !/(?:群星|合辑|合輯|精选|精選|various artists|compilation|greatest hits|best of)/iu.test(m.effArtist+' '+m.effAlbum))
        ? strong.values().next().value : undefined;
      applyAlbumMajorityConsistency(classifiedMap);
      if (consensus) {
        for (const [id,current] of classifiedMap) {
          if (!current?.primaryGenre) classifiedMap.set(id,{
            ...current,primaryGenre:consensus,subGenres:[],confidence:0.8,source:'album_evidence',
          });
        }
      }
      for (const item of group) {
        let res = classifiedMap.get(item.t.trackId);
        const ov = overlays.get(item.t.trackId);
        // 同版判断结束后才允许使用旁证，禁止将推断反过来作为同版投票。
        const support = !res?.primaryGenre && matchingStyle(item.t.support,ov);
        if (support) res = {
          ...(res?.language ? {language:res.language} : {}),
          ...(res?.region ? {region:res.region} : {}),
          primaryGenre:support.primaryGenre, subGenres:[],
          confidence:support.confidence, source:support.source,
        };
        yield {item,ov,res,kept:false};
      }
    }
  }

  private resolveEffectiveDualAxis(
    t: RawTrack,
    overlays: ReadonlyMap<string, TrackGovernanceOverlayRecord>,
    rootsById: ReadonlyMap<string, RawRoot>,
  ): {
    language?: LanguageCode;
    region?: string;
    primaryGenre?: PrimaryGenreCode;
    subGenres: readonly string[];
    genreConfidence?: number;
    genreSource?: string;
  } {
    const ov = overlays.get(t.trackId);
    const rootLabel = rootsById.get(t.rootId)?.label ?? '';
    const isManualOverlay = ov?.genreSource === 'manual' || ov?.ruleSource === 'manual' || ov?.ruleSource === 'manual-genre-batch';
    const normOvLang = normalizeLanguageCode(ov?.language);
    // Self-heal stale automatic `ja`/`ko` tags inside `华语` roots (caused in <=7.1.6 by `[日本东芝]/[日本母带]` pressings, `・`, or decorative `の`)
    // AND stale `path-sibling-infer` `ko` tags inside `日韩` roots (caused by matching `韩` inside folder name `日韩`)
    const suspectStaleAutoJpKr =
      !isManualOverlay
      && (
        ((normOvLang === 'ja' || normOvLang === 'ko') && /(?:^|\/)(?:华语|華語|国语|國語|粤语|粵語)(?:\/|$)/iu.test(rootLabel))
        || (normOvLang === 'ko' && ov?.ruleSource === 'path-sibling-infer' && /(?:^|\/)(?:日韩|日韓)(?:\/|$)/iu.test(rootLabel))
      );

    if (isManualOverlay && ov?.primaryGenre && !suspectStaleAutoJpKr) {
      return {
        ...(normOvLang ? {language:normOvLang} : {}),
        ...(ov.region ? { region: ov.region } : {}),
        primaryGenre: ov.primaryGenre as PrimaryGenreCode,
        subGenres: ov.subGenres ?? [],
        ...(ov.genreConfidence !== undefined ? { genreConfidence: ov.genreConfidence } : {}),
        ...(ov.genreSource ? { genreSource: ov.genreSource } : {}),
      };
    }
    const acousticHit = this.lookupAcousticGenreHint(t.trackId, t.relative);
    const inferred = classifyTrackDualAxis({
      trackId: t.trackId,
      rootLabel,
      relativePath: t.relative,
      title: ov?.title ?? t.rawTitle ?? '',
      artist: ov?.canonicalArtist ?? ov?.artist ?? t.rawArtist ?? '',
      album: ov?.album ?? t.rawAlbum ?? '',
      ...(t.rawGenres?.length ? { embeddedGenres: t.rawGenres } : {}),
      ...(acousticHit ? {
        acousticPrimaryGenre: acousticHit.primaryGenre,
        acousticSubGenres: acousticHit.subGenres,
        acousticConfidence: acousticHit.confidence,
      } : {}),
      ...(ov ? {
        existingOverlay: {
          ...(ov.primaryGenre ? { primaryGenre: ov.primaryGenre } : {}),
          ...(ov.subGenres ? { subGenres: ov.subGenres } : {}),
          ...(!suspectStaleAutoJpKr && normOvLang ? { language: normOvLang } : {}),
          ...(ov.region ? { region: ov.region } : {}),
          ...(ov.genreConfidence !== undefined ? { genreConfidence: ov.genreConfidence } : {}),
          ...(ov.genreSource ? { genreSource: ov.genreSource } : {}),
        },
      } : {}),
    });
    const finalPrimary = inferred?.primaryGenre;
    const finalSubs = inferred?.subGenres ?? [];
    return {
      ...(inferred?.language ? { language: inferred.language } : (!suspectStaleAutoJpKr && normOvLang ? { language: normOvLang } : {})),
      ...(inferred?.region ? { region: inferred.region } : (ov?.region ? { region: ov.region } : {})),
      ...(finalPrimary ? { primaryGenre: finalPrimary } : {}),
      subGenres: finalSubs,
      ...(inferred?.confidence !== undefined ? { genreConfidence: inferred.confidence } : (ov?.genreConfidence !== undefined ? { genreConfidence: ov.genreConfidence } : {})),
      ...(inferred?.source ? { genreSource: inferred.source } : (ov?.genreSource ? { genreSource: ov.genreSource } : {})),
    };
  }

  // 浏览层只读索引，不发网络请求，不枚举 NAS，也不触发全库健康检查。
  private genreProjection: GenreView | undefined;
  private readonly dirtyGenreTracks = new Set<string>();
  private readonly forgetGenreEdits: (() => void) | undefined;
  private preparingGenres: Promise<void> | undefined;
  private genreWarmTimer?: ReturnType<typeof setTimeout>;
  private genreClosed = false;
  private genreRequested = false;

  // 首屏只缓存统计和可复核的版本信息，不包含文件名、歌单和播放记录。
  private summaryRevision(revision:string) {
    return '723|'+revision+'|'+(this.store.getSetting('genre_overlay_revision')??'initial');
  }

  async readGenreFacets(input?: {language?:string|undefined;primaryGenre?:string|undefined}) {
    if(this.genreClosed) throw new Error('流派浏览已关闭');
    if(!input?.language && !input?.primaryGenre && !this.genreProjection) {
      const cached=this.store.getSetting('genre_summary_v721');
      if(cached && cached.length<128000) {
        const entry=safeJson<{revision?:string;data?:string;hash?:string}>(cached,{});
        if(entry?.data && entry.revision===this.summaryRevision(this.genreStamp()) &&
          createHash('sha256').update(entry.data).digest('hex')===entry.hash) {
          const summary=safeJson<LibraryGovernanceDualAxisFacets|null>(entry.data,null);
          if(summary && Array.isArray(summary.genres) && Array.isArray(summary.languages)){
            void this.prepareGenreBrowser(true).catch(()=>{ /* 有筛选请求时重新准备 */ });
            return summary;
          }
        }
      }
    }
    await this.prepareGenreBrowser();
    return this.getGenreFacets(input);
  }

  private genreStamp():string {
    const file = this.collectionDbPath;
    const identity = (p:string) => {
      const st=fs.statSync(p,{throwIfNoEntry:false});
      return st ? [st.dev,st.ino,st.size,st.mtimeMs] : [];
    };
    // 扫描/移除、覆盖编辑、目录绑定和授权变更均会更新相应来源。无关的播放进度不参与。
    const db=new DatabaseSync(file,{readOnly:true});
    try {
      db.exec('PRAGMA query_only=ON;PRAGMA busy_timeout=150');
      const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>String(r.name)));
      const rev = ['local_catalog_ledger','local_catalog_assets','local_catalog_tracks','local_catalog_observations',
        'local_catalog_overrides','local_scan_snapshot_commits'].map(name=>tables.has(name)
          ? db.prepare('SELECT MAX(rowid) AS n FROM '+name).get()?.n : null);
      const roots = tables.has('source_roots') && tables.has('local_catalog_roots')
        ? db.prepare('SELECT l.id,l.data,s.data AS source FROM local_catalog_roots l JOIN source_roots s ON l.source_root_id=s.id ORDER BY l.id').all() : [];
      return createHash('sha256').update(JSON.stringify([
        identity(file).slice(0,2),rev,roots,this.store.externalRevision(),
        identity(path.join(path.dirname(this.store.dbPath),'library-genre-evidence.v2.sqlite')),
        this.acousticIndexDir && identity(path.join(this.acousticIndexDir,'current.json')),
      ])).digest('hex');
    } finally {db.close();}
  }

  private *resolveDirectories(view:GenreView, dirs:Iterable<RawTrack[]>):Generator<void> {
    let n=0;
    for (const group of dirs) {
      for (const t of group) view.resolved.delete(t.trackId);
      for (const {item,res,kept} of this.genreDecisions(group,view.overlays,view.rootsById)) {
        const t=item.t;
        const effective = kept ? this.resolveEffectiveDualAxis(t,view.overlays,view.rootsById) : {
          ...(res?.language ? {language:res.language} : {}),
          ...(res?.region ? {region:res.region} : {}),
          ...(res?.primaryGenre ? {primaryGenre:res.primaryGenre,genreConfidence:res.confidence,genreSource:res.source} : {}),
          subGenres:res?.subGenres??[],
        };
        view.resolved.set(t.trackId,effective);
        if (++n%256===0) yield;
      }
    }
  }

  private *buildGenreView(revision:string):Generator<void | GenreView,void> {
    const db=new DatabaseSync(this.collectionDbPath,{readOnly:true});
    const view:GenreView={revision,tracksById:new Map(),rootsById:new Map(),overlays:new Map(),resolved:new Map(),dirs:new Map(),facets:new Map()};
    try {
      db.exec('PRAGMA query_only=ON;PRAGMA busy_timeout=500');
      const bindings=libraryBindings(db);
      view.rootsById=this.catalogueRoots(db,bindings);
      const evidence=yield* readEvidencePages(this.store.dbPath);
      for(const t of this.catalogueTracks(db,bindings,evidence,view.rootsById)) {
        if(view.rootsById.get(t.rootId)?.overlappedByRootId) continue;
        view.tracksById.set(t.trackId,t);
        let group=view.dirs.get(t.dirKey);
        if(!group){group=[];view.dirs.set(t.dirKey,group);}
        group.push(t);
        if(view.tracksById.size%384===0) yield;
      }
    } finally {db.close();}
    for(const [k,v] of this.store.overlayEntries()){
      view.overlays.set(k,v);
      if(view.overlays.size%512===0) yield;
    }
    yield* this.acousticPages(true);
    yield* this.resolveDirectories(view,view.dirs.values());
    yield view;
  }

  private refreshEditedDirectories(view:GenreView):void {
    if(!this.dirtyGenreTracks.size) return;
    const ids=[...this.dirtyGenreTracks], dirs=new Set<RawTrack[]>();
    for (const id of ids) {
      view.overlays.delete(id);
      const track=view.tracksById.get(id);
      if(track) dirs.add(view.dirs.get(track.dirKey)!);
    }
    for(let start=0;start<ids.length;start+=500) {
      for(const [id,row] of this.store.overlayEntries(ids.slice(start,start+500))) view.overlays.set(id,row);
    }
    // 只重算涉及的目录。艺人、年份或版次改动可能同时改变新旧两组的多数票。
    for (const _ of this.resolveDirectories(view,dirs)) { /* 同一轮提交 */ }
    this.dirtyGenreTracks.clear();
    view.facets.clear();
    delete view.page;
  }

  private publishGenreView(view:GenreView):void {
    this.refreshEditedDirectories(view);
    this.genreProjection=view;
  }

  async prepareGenreBrowser(background=false):Promise<void> {
    if(this.genreClosed) return;
    if(!background) this.genreRequested=true;
    if(this.preparingGenres) return this.preparingGenres;
    const run=async()=>{
      for(let retry=0;retry<3 && !this.genreClosed;retry++){
        const revision=this.genreStamp();
        if(this.genreProjection?.revision===revision) return;
        this.dirtyGenreTracks.clear();
        const iter=this.buildGenreView(revision);
        await new Promise<void>(resolve=>setImmediate(resolve));
        try {
          build: while (!this.genreClosed) {
            if(background && !this.genreRequested && this.playbackBusy()) {
              if(this.genreWarmTimer) clearTimeout(this.genreWarmTimer);
              this.genreWarmTimer=setTimeout(()=>{void this.prepareGenreBrowser(true).catch(()=>{});},15_000);
              this.genreWarmTimer.unref();
              return;
            }
            const until=performance.now()+8;
            do {
              const step=iter.next();
              if(step.value) {
                if(this.genreClosed) return;
                if(this.genreStamp()===revision) {
                  this.publishGenreView(step.value);
                  if(background) this.getGenreFacets();
                  return;
                }
                break build;
              }
            } while(performance.now()<until);
            await new Promise<void>(resolve=>setImmediate(resolve));
          }
        } finally {iter.return();}
      }
      if(!this.genreClosed) throw new Error('曲库正在更新，请稍后重试');
    };
    try {await (this.preparingGenres=run());}
    finally {this.preparingGenres=undefined;this.genreRequested=false;}
  }

  private currentProjection():GenreView {
    if(this.genreClosed) throw new Error('流派浏览已关闭');
    const revision=this.genreStamp();
    if(this.genreProjection?.revision===revision) {
      this.refreshEditedDirectories(this.genreProjection);
      return this.genreProjection;
    }
    // 同步调用用于已在库进程内的调用方。桌面和手机通过异步入口共用一个准备任务。
    const iter=this.buildGenreView(revision);
    for(;;) {
      const step=iter.next();
      if(step.value) {
        if(this.genreStamp()!==revision) throw new Error('曲库正在更新，请稍后重试');
        iter.return();
        this.publishGenreView(step.value);
        return step.value;
      }
    }
  }

  getGenreFacets(input?: { language?: string | undefined; primaryGenre?: string | undefined }): LibraryGovernanceDualAxisFacets {
    const projection=this.currentProjection();
    const snap=projection;
    const key=JSON.stringify([input?.language,input?.primaryGenre]);
    const cached=projection.facets.get(key);
    if (cached) return cached;
    const overlays=projection.overlays;
    const langCounts = new Map<string, number>();
    const primaryCounts = new Map<string, number>();
    const subCounts = new Map<string, number>();
    let totalClassified = 0;
    let totalUnclassified = 0;

    for (const t of snap.tracksById.values()) {
      const ov = overlays.get(t.trackId);
      if (ov?.role === 'whole_disc_master' || ov?.role === 'sacd_iso_master') continue;
      const eff=projection.resolved.get(t.trackId);
      if (!eff) continue;
      if (!input?.language || eff.language===input.language) {
        if (eff.primaryGenre) totalClassified++;
        else totalUnclassified++;
      }

      if (input?.primaryGenre === 'unclassified' ? !eff.primaryGenre : !input?.primaryGenre || eff.primaryGenre === input.primaryGenre) {
        if (eff.language) langCounts.set(eff.language, (langCounts.get(eff.language) ?? 0) + 1);
      }
      if (!input?.language || eff.language === input.language) {
        if (eff.primaryGenre) {
          primaryCounts.set(eff.primaryGenre, (primaryCounts.get(eff.primaryGenre) ?? 0) + 1);
          for (const sg of eff.subGenres) {
            subCounts.set(sg, (subCounts.get(sg) ?? 0) + 1);
          }
        }
      }
    }

    const result:LibraryGovernanceDualAxisFacets = {
      totalClassified,
      totalUnclassified,
      languages: LANGUAGE_TAXONOMY.map(l => ({
        code: l.code,
        label: l.label,
        trackCount: langCounts.get(l.code) ?? 0,
      })),
      genres: GENRE_TAXONOMY.map(g => ({
        code: g.code,
        label: g.label,
        trackCount: primaryCounts.get(g.code) ?? 0,
        subGenres: g.subGenres.map(s => ({
          code: s.code,
          label: s.label,
          trackCount: subCounts.get(s.code) ?? 0,
        })),
      })),
      updatedAt: Date.now(),
    };
    if (projection.facets.size>=16) projection.facets.clear();
    projection.facets.set(key,result);
    if(!input?.language && !input?.primaryGenre && this.store.dbPath!==':memory:') {
      try {
        const revision=this.summaryRevision(projection.revision);
        const current=safeJson<{revision?:string}>(this.store.getSetting('genre_summary_v721'),{});
        if(current?.revision!==revision) {
          const data=JSON.stringify(result);
          this.store.setSetting('genre_summary_v721',JSON.stringify({revision,data,hash:createHash('sha256').update(data).digest('hex')}));
        }
      } catch { /* 只读检查或缓存失败不影响浏览 */ }
    }
    return result;
  }

  listTracksByFacet(input: {
    language?: string | undefined;
    primaryGenre?: string | undefined;
    subGenre?: string | undefined;
    semanticTag?: string | undefined;
    semanticTrackIds?: ReadonlySet<string> | undefined;
    semanticRelativePaths?: ReadonlySet<string> | undefined;
    query?: string | undefined;
    offset?: number | undefined;
    limit?: number | undefined;
  }): LibraryGovernanceFacetTrackPage {
    const projection=this.currentProjection();
    const snap=projection;
    const overlays=projection.overlays;
    const key=JSON.stringify([
      input.language,
      input.primaryGenre,
      input.subGenre,
      input.semanticTag,
      input.semanticTrackIds?.size ?? -1,
      input.semanticRelativePaths?.size ?? -1,
      input.query,
    ]);
    const offset=Math.max(0,input.offset??0), limit=Math.max(1,Math.min(200,input.limit??50));
    const materialize = (page:NonNullable<GenreView['page']>): LibraryGovernanceFacetTrackPage => {
      const tracks=page.tracks.slice(offset,offset+limit);
      const durations=this.store.pageDurations(tracks.map(t=>t.assetId));
      const sacdDirs=new Set(this.store.getAllSacdMasters().map(m=>m.rootId+'\0'+m.albumDir.normalize('NFC')));
      const items=tracks.map((t):LibraryGovernanceFacetTrackItem=>{
        const ov=overlays.get(t.trackId);
        const eff=projection.resolved.get(t.trackId)!;
        const durationMs=durations.get(t.assetId)??t.rawDurationMs;
        const year=ov?.year??t.rawYear;
        return {
          trackId:t.trackId,rootId:t.rootId,relativePath:t.relative,audioFormat:t.audioFormat,
          title:ov?.title??t.rawTitle??path.basename(t.relative),
          artist:ov?.canonicalArtist??ov?.artist??t.rawArtist??'未知艺人',
          album:ov?.album??t.rawAlbum??'未知专辑',
          ...(year ? {year} : {}),...(durationMs!==undefined ? {durationMs} : {}),
          ...(ov?.editionLabel ? { editionLabel: ov.editionLabel } : {}),
          ...(ov?.role ? { role: ov.role } : {}),
          ...eff,
          hasLinkedSacdMaster:sacdDirs.has(t.rootId+'\0'+getRelativeDir(t.relative).normalize('NFC')),
        };
      });
      return {total:page.tracks.length,revision:page.revision,offset,limit,items};
    };
    if (projection.page?.key===key) return materialize(projection.page);
    const q = (input.query ?? '').trim().toLowerCase();
    const matched: Array<{ track:RawTrack; confidence:number; nativeRootRank:number }> = [];

    const rootMatchesSelectedLanguage = (rootLabel: string, lang?: string): number => {
      if (!lang) return 0;
      if ((lang === 'ja' || lang === 'ko') && /日韩|日韓|日本|韩国|韓國|日语|韩语/iu.test(rootLabel)) return 2;
      if ((lang === 'zh-cmn' || lang === 'zh-yue' || lang === 'zh-nan') && /华语|華語|国语|國語|粤语|粵語/iu.test(rootLabel)) return 2;
      if (lang === 'en' && /欧美|歐美|英文/iu.test(rootLabel)) return 2;
      if (lang === 'instrumental' && /古典|纯音乐|純音樂|器乐|classical/iu.test(rootLabel)) return 2;
      return 1;
    };

    for (const t of snap.tracksById.values()) {
      const ov = overlays.get(t.trackId);
      if (ov?.role === 'whole_disc_master' || ov?.role === 'sacd_iso_master') continue;
      const eff=projection.resolved.get(t.trackId);
      if (!eff) continue;
      if (input.language && eff.language !== input.language) continue;
      if (input.primaryGenre === 'unclassified' ? !!eff.primaryGenre : input.primaryGenre && eff.primaryGenre !== input.primaryGenre) continue;
      if (input.subGenre && !eff.subGenres.includes(input.subGenre)) continue;
      if (input.semanticTrackIds || input.semanticRelativePaths) {
        const matchById = input.semanticTrackIds?.has(t.trackId) ?? false;
        const matchByRel = !matchById && Boolean(
          input.semanticRelativePaths
          && (input.semanticRelativePaths.has(t.relative) || input.semanticRelativePaths.has(t.relative.normalize('NFC'))),
        );
        if (!matchById && !matchByRel) continue;
      }

      const title = ov?.title ?? t.rawTitle ?? path.basename(t.relative);
      const artist = ov?.canonicalArtist ?? ov?.artist ?? t.rawArtist ?? '未知艺人';
      const album = ov?.album ?? t.rawAlbum ?? '未知专辑';
      if (q && !title.toLowerCase().includes(q) && !artist.toLowerCase().includes(q) && !album.toLowerCase().includes(q)) {
        continue;
      }
      matched.push({
        track:t,
        confidence:eff.genreConfidence??0,
        nativeRootRank:rootMatchesSelectedLanguage(t.rootLabel,input.language),
      });
    }
    if(input.language) matched.sort((a,b)=>b.nativeRootRank-a.nativeRootRank || b.confidence-a.confidence);
    const tracks=matched.map(m=>m.track);
    const revision=createHash('sha256').update(this.summaryRevision(projection.revision))
      .update(JSON.stringify(tracks.map(t=>t.trackId))).digest('hex');
    projection.page={key,revision,tracks};
    return materialize(projection.page);
  }

  batchSetGenreLanguage(input: {
    trackIds: readonly string[];
    primaryGenre?: string | null | undefined;
    subGenres?: readonly string[] | null | undefined;
    language?: string | null | undefined;
    region?: string | null | undefined;
  }): LibraryGovernanceBatchReceipt {
    if (input.primaryGenre != null && !isPrimaryGenreCode(input.primaryGenre)) {
      throw new Error('请选择已支持的流派。');
    }
    const patches = input.trackIds.map(trackId => ({
      trackId,
      ...(input.primaryGenre !== undefined ? { primaryGenre: input.primaryGenre } : {}),
      ...(input.subGenres !== undefined ? { subGenres: input.subGenres } : input.primaryGenre !== undefined ? { subGenres: [] } : {}),
      ...(input.language !== undefined ? { language: input.language } : {}),
      ...(input.region !== undefined ? { region: input.region } : {}),
      genreConfidence: 1.0,
      genreSource: 'manual',
      confidence: 1.0,
      ruleSource: 'manual-genre-batch',
    }));
    const title = `批量指定双轴流派/语种（${patches.length} 首）`;
    const receipt = this.store.applyOverlayBatch({
      action: 'batch-genre-language',
      title,
      patches,
    });
    this.invalidate();
    this.onGovernanceMutated?.();
    return {
      batchId: receipt.batchId,
      kind: 'classify-genre-language',
      title,
      affectedCount: receipt.affectedCount,
      createdAt: receipt.createdAt,
    };
  }

  getOnlineGenreEnrichStatus(): LibraryGovernanceOnlineGenreEnrichJobStatus {
    return { ...this.genreEnrichStatus };
  }

  stopOnlineGenreEnrich(): LibraryGovernanceOnlineGenreEnrichJobStatus {
    this.genreEnrichAbort?.abort();
    if (this.genreEnrichStatus.state === 'running') {
      this.genreEnrichStatus = { ...this.genreEnrichStatus, state: 'stopped', updatedAt: Date.now() };
    }
    return { ...this.genreEnrichStatus };
  }

  private loadMissedCache(settingKey: string, ttlMs = 30 * 24 * 3600 * 1000): Map<string, number> {
    const raw = this.store.getSetting(settingKey);
    const now = Date.now();
    const map = new Map<string, number>();
    if (!raw) return map;
    const parsed = safeJson<Record<string, number>>(raw, {});
    for (const [k, ts] of Object.entries(parsed)) {
      if (typeof ts === 'number' && now - ts < ttlMs) map.set(k, ts);
    }
    return map;
  }

  private saveMissedCache(settingKey: string, map: Map<string, number>, maxEntries = 15_000): void {
    try {
      const entries = [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, maxEntries);
      this.store.setSetting(settingKey, JSON.stringify(Object.fromEntries(entries)));
    } catch {
      // non-fatal cache save error
    }
  }

  startOnlineGenreEnrich(input?: { maxAlbums?: number | undefined }): LibraryGovernanceOnlineGenreEnrichJobStatus {
    if (this.genreEnrichStatus.state === 'running') return { ...this.genreEnrichStatus };
    const snap = this.getSnapshot(false);
    const overlays = this.store.getAllOverlays();
    const missedCache = this.loadMissedCache('online_genre_missed_v1');
    const maxAlbums = Math.max(1, Math.min(5000, input?.maxAlbums ?? 1000));

    const albums = new Map<string, { dirKey: string; artist: string; album: string; trackIds: string[]; priority: number }>();
    for (const t of snap.tracksById.values()) {
      const ov = overlays.get(t.trackId);
      if (ov?.role === 'whole_disc_master' || ov?.role === 'sacd_iso_master') continue;
      if (ov?.primaryGenre && (ov.genreSource === 'manual' || ov.genreSource === 'embedded_tag' || ov.genreSource === 'online_db')) continue;
      const artist = (ov?.canonicalArtist ?? ov?.artist ?? t.rawArtist ?? '').trim();
      const album = (ov?.album ?? t.rawAlbum ?? '').trim();
      if (!artist || !album) continue;
      if (!credible(artist) || !credible(album) || (t.rawGenres?.length && classifyTrackDualAxis({
        trackId:t.trackId,relativePath:t.relative,embeddedGenres:t.rawGenres,
      })?.source === 'embedded_tag')) continue;
      const key = JSON.stringify([t.rootId,t.dirKey,artist,album,ov?.year ?? t.rawYear,ov?.editionLabel]);
      if (missedCache.has(key)) continue;
      let grp = albums.get(key);
      // Prioritize albums completely lacking primaryGenre (priority 2) over ones with heuristic dir_prior/acoustic (priority 1)
      const prio = ov?.primaryGenre ? 1 : 2;
      if (!grp) { grp = { dirKey: key, artist, album, trackIds: [], priority: prio }; albums.set(key, grp); }
      else if (prio > grp.priority) grp.priority = prio;
      grp.trackIds.push(t.trackId);
    }

    const targets = [...albums.values()]
      .sort((a, b) => b.priority - a.priority || b.trackIds.length - a.trackIds.length)
      .slice(0, maxAlbums);
    const ac = new AbortController();
    this.genreEnrichAbort = ac;
    this.genreEnrichStatus = {
      state: targets.length > 0 ? 'running' : 'completed',
      totalAlbums: targets.length,
      processedAlbums: 0,
      enrichedAlbums: 0,
      enrichedTracks: 0,
      skippedAlbums: 0,
      failedAlbums: 0,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };
    if (targets.length === 0) return { ...this.genreEnrichStatus };

    this.genreEnrichPromise = (async () => {
      const pendingPatches: Parameters<LibraryGovernanceStore['applyOverlayBatch']>[0]['patches'][number][] = [];
      let pendingAlbumsCount = 0;
      const flushPatches = () => {
        if (pendingPatches.length === 0) return;
        // 网络查询中用户可能刚确认过资料，落库时再次排除这些记录。
        const current=this.store.getAllOverlays();
        const batch = pendingPatches.splice(0, pendingPatches.length).filter(p=>{
          const now=current.get(p.trackId);
          const before=overlays.get(p.trackId);
          return now?.genreSource!=='manual' && now?.ruleSource!=='manual' && now?.ruleSource!=='manual-genre-batch'
            && now?.genreSource===before?.genreSource && now?.primaryGenre===before?.primaryGenre
            && now?.artist===before?.artist && now?.canonicalArtist===before?.canonicalArtist && now?.album===before?.album;
        });
        if (!batch.length) { pendingAlbumsCount=0; return; }
        const albCnt = pendingAlbumsCount;
        pendingAlbumsCount = 0;
        this.store.applyOverlayBatch({
          action: 'online-genre-enrich',
          title: `MusicBrainz 在线流派增强（${albCnt} 张专辑 · ${batch.length} 首）`,
          patches: batch,
        });
      };

      try {
        for (const grp of targets) {
          if (ac.signal.aborted) break;
          this.genreEnrichStatus = {
            ...this.genreEnrichStatus,
            currentAlbum: `${grp.artist} - ${grp.album}`,
            updatedAt: Date.now(),
          };
          const res = await lookupMusicBrainzAlbumGenre({ artist: grp.artist, album: grp.album, signal: ac.signal });
          if (ac.signal.aborted) break;
          if (res?.primaryGenre) {
            const primaryGenreValue = res.primaryGenre;
            for (const trackId of grp.trackIds) {
              pendingPatches.push({
                trackId,
                primaryGenre: primaryGenreValue,
                subGenres: res.subGenres,
                ...(res.language ? { language: res.language } : {}),
                ...(res.region ? { region: res.region } : {}),
                genreConfidence: res.confidence,
                genreSource: 'online_db',
                confidence: res.confidence,
                ruleSource: 'online-musicbrainz',
              });
            }
            pendingAlbumsCount += 1;
            this.genreEnrichStatus.enrichedAlbums += 1;
            this.genreEnrichStatus.enrichedTracks += grp.trackIds.length;
            if (pendingAlbumsCount >= 5) {
              flushPatches();
              this.saveMissedCache('online_genre_missed_v1', missedCache);
            }
          } else {
            missedCache.set(grp.dirKey, Date.now());
            this.genreEnrichStatus.skippedAlbums += 1;
            if (this.genreEnrichStatus.skippedAlbums % 25 === 0) {
              this.saveMissedCache('online_genre_missed_v1', missedCache);
            }
          }
          this.genreEnrichStatus.processedAlbums += 1;
          this.genreEnrichStatus.updatedAt = Date.now();
          await new Promise(r => setTimeout(r, 1050));
        }
        flushPatches();
        this.saveMissedCache('online_genre_missed_v1', missedCache);
        this.genreEnrichStatus = {
          ...this.genreEnrichStatus,
          state: ac.signal.aborted ? 'stopped' : 'completed',
          updatedAt: Date.now(),
        };
        if (this.genreEnrichStatus.enrichedTracks > 0) {
          this.invalidate();
          this.onGovernanceMutated?.();
        }
      } catch (err) {
        flushPatches();
        this.saveMissedCache('online_genre_missed_v1', missedCache);
        this.genreEnrichStatus = {
          ...this.genreEnrichStatus,
          state: 'error',
          error: err instanceof Error ? err.message : String(err),
          updatedAt: Date.now(),
        };
      }
    })();

    return { ...this.genreEnrichStatus };
  }

  async scanSacdMasters(): Promise<{
    scannedCount: number;
    sacdMastersFound: number;
    linkedDsfCount: number;
    dataIsoIgnored: number;
  }> {
    const snap = this.getSnapshot(false);
    let scannedCount = 0;
    let sacdMastersFound = 0;
    let linkedDsfCount = 0;
    let dataIsoIgnored = 0;

    const walkIsoFiles = (dir: string, out: string[]): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (ent.name === '__MACOSX' || ent.name.startsWith('.')) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walkIsoFiles(full, out);
        else if (ent.isFile() && ent.name.toLowerCase().endsWith('.iso')) out.push(full);
      }
    };

    for (const root of snap.rootsById.values()) {
      if (root.overlappedByRootId || !root.path || !fs.existsSync(root.path)) continue;
      const isoFiles: string[] = [];
      walkIsoFiles(root.path, isoFiles);
      for (const fullIso of isoFiles) {
        scannedCount += 1;
        const rel = path.relative(root.path, fullIso).split(path.sep).join('/');
        try {
          const probe = await probeSacdIsoFile(fullIso);
          if (!probe.isSacd) {
            dataIsoIgnored += 1;
            continue;
          }
          sacdMastersFound += 1;
          const dsfCount = countSiblingDsfTracks(fullIso);
          const linked = dsfCount > 0;
          if (linked) linkedDsfCount += 1;
          const albumDir = getRelativeDir(rel);
          const rec: LibraryGovernanceSacdMasterRecord = {
            assetId: computeSacdMasterAssetId(root.rootId, rel),
            rootId: root.rootId,
            relativePath: rel,
            albumDir,
            fileSizeBytes: probe.fileSizeBytes,
            ...(probe.tocTitle ? { tocTitle: probe.tocTitle } : {}),
            ...(probe.tocArtist ? { tocArtist: probe.tocArtist } : {}),
            ...(probe.stereoTrackCount !== undefined ? { stereoTrackCount: probe.stereoTrackCount } : {}),
            ...(probe.multichannelTrackCount !== undefined ? { multichannelTrackCount: probe.multichannelTrackCount } : {}),
            extractionStatus: linked ? 'linked_dsf' : 'master_only',
            linkedDsfCount: dsfCount,
            updatedAt: Date.now(),
          };
          this.store.upsertSacdMaster(rec);
        } catch {
          dataIsoIgnored += 1;
        }
      }
    }

    this.invalidate();
    return { scannedCount, sacdMastersFound, linkedDsfCount, dataIsoIgnored };
  }

  listSacdMasters(input?: {
    status?: 'all' | 'master_only' | 'linked_dsf' | undefined;
    query?: string | undefined;
    offset?: number | undefined;
    limit?: number | undefined;
  }): {
    total: number;
    linkedCount: number;
    pendingCount: number;
    sacdExtractAvailable: boolean;
    sacdExtractBinaryPath?: string;
    items: readonly LibraryGovernanceSacdMasterRecord[];
  } {
    const all = this.store.getAllSacdMasters();
    const linkedCount = all.filter(m => m.extractionStatus === 'linked_dsf').length;
    const pendingCount = all.length - linkedCount;
    const q = (input?.query ?? '').trim().toLowerCase();
    const filtered = all.filter(m => {
      if (input?.status && input.status !== 'all' && m.extractionStatus !== input.status) return false;
      if (q && !m.relativePath.toLowerCase().includes(q) && !(m.tocTitle?.toLowerCase().includes(q)) && !(m.tocArtist?.toLowerCase().includes(q))) {
        return false;
      }
      return true;
    });
    const offset = Math.max(0, input?.offset ?? 0);
    const limit = Math.max(1, Math.min(200, input?.limit ?? 100));
    const bin = detectSacdExtractBinary(this.store.getSetting('sacd_extract_path'));
    return {
      total: filtered.length,
      linkedCount,
      pendingCount,
      sacdExtractAvailable: bin.available,
      ...(bin.binaryPath ? { sacdExtractBinaryPath: bin.binaryPath } : {}),
      items: filtered.slice(offset, offset + limit),
    };
  }

  setSacdExtractPath(binaryPath: string): { binaryPath: string; available: boolean; versionText?: string } {
    const trimmed = binaryPath.trim();
    this.store.setSetting('sacd_extract_path', trimmed);
    const check = detectSacdExtractBinary(trimmed);
    this.sacdExtractStatus = {
      ...this.sacdExtractStatus,
      sacdExtractAvailable: check.available,
      ...(check.binaryPath ? { sacdExtractBinaryPath: check.binaryPath } : {}),
      updatedAt: Date.now(),
    };
    return {
      binaryPath: check.binaryPath ?? trimmed,
      available: check.available,
      ...(check.versionText ? { versionText: check.versionText } : {}),
    };
  }

  getSacdExtractStatus(): LibraryGovernanceSacdExtractJobStatus {
    const check = detectSacdExtractBinary(this.store.getSetting('sacd_extract_path'));
    return {
      ...this.sacdExtractStatus,
      sacdExtractAvailable: check.available,
      ...(check.binaryPath ? { sacdExtractBinaryPath: check.binaryPath } : {}),
    };
  }

  stopSacdExtract(): LibraryGovernanceSacdExtractJobStatus {
    this.sacdExtractAbort?.abort();
    if (this.sacdExtractStatus.state === 'running') {
      this.sacdExtractStatus = { ...this.sacdExtractStatus, state: 'stopped', updatedAt: Date.now() };
    }
    return this.getSacdExtractStatus();
  }

  startSacdExtract(input?: { assetIds?: readonly string[] | undefined }): LibraryGovernanceSacdExtractJobStatus {
    if (this.sacdExtractStatus.state === 'running') return this.getSacdExtractStatus();
    const check = detectSacdExtractBinary(this.store.getSetting('sacd_extract_path'));
    if (!check.available || !check.binaryPath) {
      this.sacdExtractStatus = {
        ...this.sacdExtractStatus,
        state: 'error',
        sacdExtractAvailable: false,
        error: '未找到可用的 sacd_extract 可执行文件，请先在设置中指定路径',
        updatedAt: Date.now(),
      };
      return this.getSacdExtractStatus();
    }
    const snap = this.getSnapshot(false);
    const all = this.store.getAllSacdMasters();
    const idFilter = input?.assetIds?.length ? new Set(input.assetIds) : null;
    const targets = all.filter(m =>
      m.extractionStatus !== 'linked_dsf' && (!idFilter || idFilter.has(m.assetId)),
    );

    const ac = new AbortController();
    this.sacdExtractAbort = ac;
    this.sacdExtractStatus = {
      state: 'running',
      sacdExtractAvailable: true,
      sacdExtractBinaryPath: check.binaryPath,
      totalMasters: targets.length,
      processedMasters: 0,
      extractedMasters: 0,
      failedMasters: 0,
      startedAt: Date.now(),
      updatedAt: Date.now(),
    };

    const binPath = check.binaryPath;
    this.sacdExtractPromise = (async () => {
      for (const m of targets) {
        if (ac.signal.aborted) break;
        const root = snap.rootsById.get(m.rootId);
        if (!root?.path) {
          this.sacdExtractStatus.failedMasters += 1;
          this.sacdExtractStatus.processedMasters += 1;
          continue;
        }
        const isoFullPath = path.join(root.path, m.relativePath);
        this.sacdExtractStatus = { ...this.sacdExtractStatus, currentIso: m.relativePath, updatedAt: Date.now() };
        this.store.upsertSacdMaster({ ...m, extractionStatus: 'extracting', updatedAt: Date.now() });
        const res = await extractSacdIsoToDsf({ binaryPath: binPath, isoFullPath, signal: ac.signal });
        if (res.ok) {
          this.store.upsertSacdMaster({
            ...m,
            extractionStatus: 'linked_dsf',
            linkedDsfCount: res.extractedDsfCount,
            updatedAt: Date.now(),
          });
          this.sacdExtractStatus.extractedMasters += 1;
        } else {
          this.store.upsertSacdMaster({ ...m, extractionStatus: 'error', updatedAt: Date.now() });
          this.sacdExtractStatus.failedMasters += 1;
        }
        this.sacdExtractStatus.processedMasters += 1;
        this.sacdExtractStatus.updatedAt = Date.now();
      }
      this.sacdExtractStatus = {
        ...this.sacdExtractStatus,
        state: ac.signal.aborted ? 'stopped' : 'completed',
        updatedAt: Date.now(),
      };
      this.invalidate();
      this.onGovernanceMutated?.();
    })();

    return this.getSacdExtractStatus();
  }

  getSmartPlaylistCandidates(heartedRecordingIds?: ReadonlySet<string>): {
    candidates: SmartCatalogTrackCandidate[];
    knownArtists: Map<string, string>;
  } {
    const snap = this.getSnapshot(false);
    let overlays = this.store.getAllOverlays();
    const durations = this.store.getAllDurations();
    const aliases = this.store.listArtistAliases();
    const knownArtists = new Map<string, string>();
    for (const r of aliases) {
      knownArtists.set(r.aliasKey, r.canonicalName);
      knownArtists.set(normalizeArtistAliasKey(r.canonicalName), r.canonicalName);
    }

    const candidates: SmartCatalogTrackCandidate[] = [];
    for (const t of snap.tracksById.values()) {
      const ov = overlays.get(t.trackId);
      if (ov?.role === 'whole_disc_master' || ov?.role === 'sacd_iso_master') continue;
      const title = ov?.title ?? t.rawTitle ?? path.basename(t.relative);
      const rawArtist = ov?.artist ?? t.rawArtist ?? '未知艺人';
      const canonicalArtist = ov?.canonicalArtist ?? rawArtist;
      const album = ov?.album ?? t.rawAlbum ?? '未知专辑';
      const year = ov?.year ?? t.rawYear;
      const dur = durations.get(t.assetId);
      const eff = this.resolveEffectiveDualAxis(t, overlays, snap.rootsById);

      const ak = normalizeArtistAliasKey(canonicalArtist);
      if (ak) knownArtists.set(ak, canonicalArtist);
      const rak = normalizeArtistAliasKey(rawArtist);
      if (rak && !knownArtists.has(rak)) knownArtists.set(rak, canonicalArtist);

      const recId = computeRecordingIdentity({
        title,
        artists: [canonicalArtist],
        album,
      });

      candidates.push({
        trackId: t.trackId,
        recordingId: recId.recordingId,
        workKey: recId.workKey,
        title,
        artist: rawArtist,
        canonicalArtist,
        album,
        ...(year !== undefined ? { year } : {}),
        ...(eff.language ? { language: eff.language } : {}),
        ...(eff.primaryGenre ? { primaryGenre: eff.primaryGenre } : {}),
        ...(eff.subGenres.length ? { subGenres: eff.subGenres } : {}),
        audioFormat: t.audioFormat,
        ...(dur?.sampleRate ? { sampleRate: dur.sampleRate } : {}),
        ...(dur?.bitDepth ? { bitDepth: dur.bitDepth } : {}),
        ...(dur?.durationMs ?? t.rawDurationMs ? { durationMs: dur?.durationMs ?? t.rawDurationMs } : {}),
        ...(ov?.editionLabel ? { editionLabel: ov.editionLabel } : {}),
        rootId: t.rootId,
        relativePath: t.relative,
        ...(heartedRecordingIds?.has(recId.recordingId) ? { isHearted: true } : {}),
      });
    }
    return { candidates, knownArtists };
  }

  // -------------------------------------------------------------------------
  // Phase 2–4 · 整张发行识别引擎、冲突拍板台、Discogs/MB/华语多源配置与入库预检识别
  // -------------------------------------------------------------------------

  private toContractCandidate(c: ReleaseRecognitionCandidateSummary): LibraryGovernanceRecognitionCandidateItem {
    return {
      source: c.source,
      evidenceTier: c.evidenceTier,
      method: c.method,
      externalReleaseId: c.externalReleaseId,
      ...(c.externalGroupId ? { externalGroupId: c.externalGroupId } : {}),
      title: c.title,
      artist: c.artist,
      ...(c.year !== undefined ? { year: c.year } : {}),
      ...(c.country ? { country: c.country } : {}),
      ...(c.media ? { media: c.media } : {}),
      ...(c.label ? { label: c.label } : {}),
      ...(c.catalogNumber ? { catalogNumber: c.catalogNumber } : {}),
      ...(c.barcode ? { barcode: c.barcode } : {}),
      ...(c.editionLabel ? { editionLabel: c.editionLabel } : {}),
      ...(c.artworkUrl ? { artworkUrl: c.artworkUrl } : {}),
      trackCount: c.trackCount,
      score: c.verification.score,
      avgDurationDeltaMs: c.verification.avgDurationDeltaMs,
      maxDurationDeltaMs: c.verification.maxDurationDeltaMs,
      hardConflicts: [...c.verification.hardConflicts],
      ...(c.verification.softNotes.length > 0 ? { softConflicts: [...c.verification.softNotes] } : {}),
      alignments: c.verification.alignments.map((a) => ({ ...a })),
    };
  }

  private createGuardedFetch(allowOnline: () => boolean): typeof fetch {
    const baseFetch = this.fetchImpl;
    return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      if (!allowOnline()) {
        throw new DOMException('Online access revoked by user setting', 'AbortError');
      }
      return baseFetch(input, init);
    }) as typeof fetch;
  }

  private createGuardedNetease(allowOnline: () => boolean): GovernanceNeteaseAlbumSearchPort | undefined {
    const base = this.netease;
    if (!base) return undefined;
    return new Proxy(base, {
      get(target, prop, receiver) {
        const val = Reflect.get(target, prop, receiver);
        if (typeof val !== 'function') return val;
        return (...args: unknown[]) => {
          if (!allowOnline()) {
            return Promise.reject(new DOMException('Online access revoked by user setting', 'AbortError'));
          }
          return (val as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  }

  private createReleaseLookupPort(trackPathResolver?: (trackId: string, relativePath: string) => string | undefined): ReleaseSourceLookupPort {
    if (this.releaseLookupPortOverride) return this.releaseLookupPortOverride;
    const discogsToken = this.runtimeDiscogsToken;
    const acoustIdClientKey = this.runtimeAcoustIdKey;
    const neteasePort = this.netease;
    const allowOnline = () => this.isRecognitionOnlineAllowed();
    return createExternalReleaseLookupPort({
      ...(discogsToken ? { discogsToken } : {}),
      ...(acoustIdClientKey ? { acoustIdClientKey } : {}),
      fetchImpl: this.createGuardedFetch(allowOnline),
      isOnlineAllowed: allowOnline,
      ...(trackPathResolver ? { resolveTrackFilePath: trackPathResolver } : {}),
      ...(neteasePort
        ? {
            neteaseSearchAlbums: async (query) => {
              if (!allowOnline()) return [];
              const page = await neteasePort.searchAlbums(query, { offset: 0, limit: 4 }).catch(() => null);
              if (!page?.items?.length || !allowOnline()) return [];
              const out: Array<{
                id: string;
                albumName: string;
                artistName: string;
                year?: number;
                artworkUrl?: string;
                tracks: Array<{ trackNumber: number; title: string; artist: string; durationMs?: number }>;
              }> = [];
              for (const alb of page.items.slice(0, 3)) {
                if (!allowOnline()) break;
                if (!neteasePort.getAlbum) continue;
                const detail = await neteasePort.getAlbum(alb.id, { offset: 0, limit: 100 }).catch(() => null);
                const tracks = detail?.tracks?.items ?? [];
                if (tracks.length === 0) continue;
                const art = detail?.artworkUrl || alb.artworkUrl;
                out.push({
                  id: alb.id,
                  albumName: detail?.name || alb.name,
                  artistName: detail?.artistName || alb.artistName || '',
                  ...(art ? { artworkUrl: art } : {}),
                  tracks: tracks.map((tr, idx) => ({
                    trackNumber: idx + 1,
                    title: tr.title,
                    artist: tr.artists.join(' / '),
                    ...(typeof tr.durationMs === 'number' && tr.durationMs > 0 ? { durationMs: tr.durationMs } : {}),
                  })),
                });
              }
              return out;
            },
          }
        : {}),
    });
  }

  isAutoBackfillEnabled(): boolean {
    return this.store.getSetting('recognition_auto_backfill_enabled') !== '0';
  }

  isAutoNormalizeExactEnabled(): boolean {
    return this.store.getSetting('recognition_auto_normalize_exact') !== '0';
  }

  private cachedActiveRecognitionDirKeys: { cacheKey: string; dirs: Set<string> } | null = null;

  private getActiveRecognitionDirKeys(): ReadonlySet<string> | null {
    if (!this.collectionDbPath || this.collectionDbPath === ':memory:' || !fs.existsSync(this.collectionDbPath)) {
      return null;
    }
    const cacheKey = `${this.computeCollectionFileStamp()}|${this.store.getRecognitionCatalogRevisions()}`;
    if (this.cachedActiveRecognitionDirKeys?.cacheKey === cacheKey) {
      return this.cachedActiveRecognitionDirKeys.dirs;
    }
    if (this.cachedRecognitionCatalog && this.cachedRecognitionCatalog.rootIdFilter === '' && this.cachedRecognitionCatalog.cacheKey === cacheKey) {
      const dirs = new Set<string>();
      for (const k of this.cachedRecognitionCatalog.tracksByDirKey.keys()) dirs.add(k);
      for (const u of this.cachedRecognitionCatalog.units) dirs.add(`${u.rootId}\0${u.relativeDir}`);
      this.cachedActiveRecognitionDirKeys = { cacheKey, dirs };
      return dirs;
    }
    try {
      const db = new DatabaseSync(this.collectionDbPath, { readOnly: true });
      try {
        db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 500;');
        const bindings = libraryBindings(db);
        const rootsById = this.catalogueRoots(db, bindings);
        const overlappedRootIds = new Set(
          [...rootsById.values()].filter((r) => Boolean(r.overlappedByRootId)).map((r) => r.rootId),
        );
        const suppressedIds = this.store.getSuppressedTrackIds();
        const mirrorIds = this.store.getExcludedMirrorTrackIds();
        const overlays = this.store.getAllOverlays();
        const dirs = new Set<string>();
        const rows = db
          .prepare(`
            SELECT t.id, t.data AS track_data, a.root_id, a.relative
            FROM local_catalog_tracks t
            JOIN local_catalog_assets a ON a.id = t.asset_id
          `)
          .iterate() as Iterable<{ id: string; track_data: string; root_id: string; relative: string }>;
        for (const r of rows) {
          if (bindings.get(r.root_id) === false || overlappedRootIds.has(r.root_id)) continue;
          if (suppressedIds.has(r.id) || mirrorIds.has(r.id)) continue;
          const ov = overlays.get(r.id);
          if (ov?.role === 'sacd_iso_master' || ov?.role === 'whole_disc_master') continue;
          const trackJson = safeJson<{ segment?: unknown }>(r.track_data, {});
          if (trackJson.segment !== null && trackJson.segment !== undefined) continue;
          const { albumDir } = normalizeAlbumDir(r.relative);
          dirs.add(`${r.root_id}\0${albumDir}`);
          dirs.add(`${r.root_id}\0${getRelativeDir(r.relative)}`);
        }
        this.cachedActiveRecognitionDirKeys = { cacheKey, dirs };
        return dirs;
      } finally {
        db.close();
      }
    } catch {
      return null;
    }
  }

  getRecognitionConfig(): LibraryGovernanceRecognitionConfig {
    const activeDirs = this.getActiveRecognitionDirKeys();
    const { counts, activeCounts, retryPending } = this.store.getRecognitionSummaryCounts(activeDirs ?? undefined);
    return {
      discogsConfigured: this.runtimeDiscogsToken.length > 0,
      acoustIdConfigured: this.runtimeAcoustIdKey.length > 0,
      fpcalcAvailable: hasFpcalc(),
      storageBackend: this.recognitionSecretBackend,
      autoBackfillEnabled: this.isAutoBackfillEnabled(),
      autoNormalizeExactEnabled: this.isAutoNormalizeExactEnabled(),
      retryPendingCount: retryPending,
      sourceHealth: {
        ...this.lastSourceHealth,
        discogs: this.runtimeDiscogsToken.length > 0 ? (this.lastSourceHealth.discogs === 'unconfigured' ? 'configured' : this.lastSourceHealth.discogs) : 'unconfigured',
        acoustid: this.runtimeAcoustIdKey.length > 0 ? (this.lastSourceHealth.acoustid === 'unconfigured' ? 'configured' : this.lastSourceHealth.acoustid) : 'unconfigured',
        netease: this.netease ? (this.lastSourceHealth.netease === 'unconfigured' ? 'configured' : this.lastSourceHealth.netease) : 'unconfigured',
      },
      stateCounts: activeCounts ?? counts,
    };
  }

  setRecognitionConfig(input: {
    discogsToken?: string | null;
    acoustIdClientKey?: string | null;
    storageBackend?: 'safe_storage' | 'memory_only';
    autoBackfillEnabled?: boolean;
    autoNormalizeExactEnabled?: boolean;
  }): LibraryGovernanceRecognitionConfig {
    // P0-3: 严禁写入 SQLite，并主动擦除历史遗留明文键
    this.store.deleteSetting('recognition_discogs_token');
    this.store.deleteSetting('recognition_acoustid_key');
    if (input.storageBackend) {
      this.recognitionSecretBackend = input.storageBackend;
    }
    if (typeof input.autoBackfillEnabled === 'boolean') {
      this.store.setSetting('recognition_auto_backfill_enabled', input.autoBackfillEnabled ? '1' : '0');
    }
    if (typeof input.autoNormalizeExactEnabled === 'boolean') {
      this.store.setSetting('recognition_auto_normalize_exact', input.autoNormalizeExactEnabled ? '1' : '0');
    }
    if (input.discogsToken !== undefined) {
      this.runtimeDiscogsToken = typeof input.discogsToken === 'string' ? input.discogsToken.trim() : '';
      this.lastSourceHealth = {
        ...this.lastSourceHealth,
        discogs: this.runtimeDiscogsToken.length > 0 ? 'configured' : 'unconfigured',
      };
    }
    if (input.acoustIdClientKey !== undefined) {
      this.runtimeAcoustIdKey = typeof input.acoustIdClientKey === 'string' ? input.acoustIdClientKey.trim() : '';
      this.lastSourceHealth = {
        ...this.lastSourceHealth,
        acoustid: this.runtimeAcoustIdKey.length > 0 ? 'configured' : 'unconfigured',
      };
    }
    return this.getRecognitionConfig();
  }

  private parseOrdinalNumber(raw: unknown): number | undefined {
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 && raw <= 999) return raw;
    if (typeof raw === 'string') {
      const m = /^\s*(?:cd|disc|disk|track|tr)?\s*0*([1-9]\d{0,2})(?:\s*(?:\/|of)\s*\d+)?\s*$/iu.exec(raw);
      if (m?.[1]) {
        const n = Number(m[1]);
        if (Number.isSafeInteger(n) && n > 0 && n <= 999) return n;
      }
    }
    return undefined;
  }

  listReleaseRecognitions(input: {
    state?: 'all' | LibraryGovernanceReleaseRecognitionState;
    query?: string;
    offset?: number;
    limit?: number;
    includeArchived?: boolean;
  } = {}): {
    total: number;
    counts: Record<LibraryGovernanceReleaseRecognitionState, number>;
    items: readonly LibraryGovernanceReleaseRecognitionItem[];
  } {
    const activeDirs = input.includeArchived ? null : this.getActiveRecognitionDirKeys();
    const page = this.store.listReleaseRecognitions({
      ...input,
      ...(activeDirs ? { activeUnitDirKeys: activeDirs } : {}),
    });
    const items: LibraryGovernanceReleaseRecognitionItem[] = page.items.map((row) => {
      let parsedCandidates: LibraryGovernanceRecognitionCandidateItem[] = [];
      let parsedSelected: LibraryGovernanceRecognitionCandidateItem | undefined;
      let conflictReasons: string[] = [];
      let localYear: number | undefined;
      let localEditionLabel: string | undefined;
      let mappingAudit: LibraryGovernanceReleaseRecognitionItem['mappingAudit'];
      let borrowedBatches: LibraryGovernanceReleaseRecognitionItem['borrowedBatches'];
      if (row.candidatesJson) {
        try {
          const parsed = JSON.parse(row.candidatesJson) as {
            candidates?: LibraryGovernanceRecognitionCandidateItem[];
            conflictReasons?: string[];
            localYear?: number;
            localEditionLabel?: string;
            mappingAudit?: LibraryGovernanceReleaseRecognitionItem['mappingAudit'];
            borrowedBatches?: LibraryGovernanceReleaseRecognitionItem['borrowedBatches'];
          };
          if (Array.isArray(parsed.candidates)) parsedCandidates = parsed.candidates;
          if (Array.isArray(parsed.conflictReasons)) conflictReasons = parsed.conflictReasons;
          if (typeof parsed.localYear === 'number') localYear = parsed.localYear;
          if (typeof parsed.localEditionLabel === 'string' && parsed.localEditionLabel.trim()) {
            localEditionLabel = parsed.localEditionLabel.trim();
          }
          if (parsed.mappingAudit && typeof parsed.mappingAudit === 'object') {
            mappingAudit = parsed.mappingAudit;
          }
          if (Array.isArray(parsed.borrowedBatches) && parsed.borrowedBatches.length > 0) {
            borrowedBatches = parsed.borrowedBatches;
          }
        } catch {
          // ignore malformed JSON
        }
      }
      if (row.matchedPayloadJson) {
        try {
          parsedSelected = JSON.parse(row.matchedPayloadJson) as LibraryGovernanceRecognitionCandidateItem;
        } catch {
          // ignore
        }
      }
      return {
        releaseUnitKey: row.releaseUnitKey,
        rootId: row.rootId,
        relativeDir: row.relativeDir,
        displayTitle: row.displayTitle,
        displayArtist: row.displayArtist,
        ...(localYear !== undefined ? { localYear } : {}),
        ...(localEditionLabel ? { localEditionLabel } : {}),
        state: row.state,
        evidenceFingerprint: row.evidenceFingerprint,
        ...(row.primarySource ? { primarySource: row.primarySource } : {}),
        ...(row.externalReleaseId ? { externalReleaseId: row.externalReleaseId } : {}),
        ...(row.externalGroupId ? { externalGroupId: row.externalGroupId } : {}),
        confidence: row.confidence,
        confirmedByUser: row.confirmedByUser,
        ...(row.batchId ? { batchId: row.batchId } : {}),
        ...(row.lastQueryStatus ? { lastQueryStatus: row.lastQueryStatus as NonNullable<LibraryGovernanceReleaseRecognitionItem['lastQueryStatus']> } : {}),
        ...(row.lastCheckedAt !== undefined ? { lastCheckedAt: row.lastCheckedAt } : {}),
        conflictReasons,
        ...(parsedSelected ? { selected: parsedSelected } : {}),
        candidates: parsedCandidates,
        ...(mappingAudit ? { mappingAudit } : {}),
        ...(borrowedBatches ? { borrowedBatches } : {}),
        ...(row.recordVersion !== undefined ? { recordVersion: row.recordVersion } : {}),
        updatedAt: row.updatedAt,
      };
    });
    return { total: page.total, counts: page.counts, items };
  }

  getReleaseRecognitionStatus(): LibraryGovernanceReleaseRecognitionJobStatus {
    return { ...this.releaseRecognitionStatus };
  }

  stopReleaseRecognition(): LibraryGovernanceReleaseRecognitionJobStatus {
    // P0-B: 立即使当前任务代次失效，任何在途查询均不得再写入治理库或覆写后续任务句柄
    this.activeRecognitionJobId = 0;
    this.releaseRecognitionAbort?.abort();
    this.releaseRecognitionAbort = null;
    if (this.releaseRecognitionStatus.state === 'running') {
      this.releaseRecognitionStatus = {
        ...this.releaseRecognitionStatus,
        state: 'stopped',
        updatedAt: Date.now(),
      };
    }
    return this.getReleaseRecognitionStatus();
  }

  private computeTrackObsEvidenceSig(
    obsFields: Readonly<Record<string, unknown>>,
    ovFields?: Readonly<Record<string, { action?: string; value?: string }>>,
  ): string {
    const lower = new Map<string, unknown>();
    for (const [k, v] of Object.entries(obsFields)) {
      lower.set(k.toLowerCase(), v);
    }
    const pickVal = (...keys: string[]): string => {
      for (const k of keys) {
        const ov = ovFields?.[k];
        if (ov?.action === 'set' && typeof ov.value === 'string') return ov.value.trim();
        if (ov?.action === 'clear') return '';
        const raw = lower.get(k.toLowerCase());
        if (typeof raw === 'string' && raw.trim()) return raw.trim();
        if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
        if (Array.isArray(raw) && raw.length > 0) {
          const strs = raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
          if (strs.length > 0) return strs.join('|');
        }
      }
      return '';
    };
    return JSON.stringify([
      pickVal('trackNumber', 'track', 'tracknumber'),
      pickVal('discNumber', 'disc', 'discnumber'),
      pickVal('barcode', 'upc', 'ean'),
      pickVal('catalogNumber', 'catno', 'catalog'),
      pickVal('label', 'organization', 'publisher'),
      pickVal('musicbrainz_albumid', 'musicBrainzAlbumId'),
      pickVal('isrc'),
      pickVal('albumArtist', 'albumartist', 'albumArtists'),
    ]);
  }

  private computeCollectionFileStamp(): string {
    if (!this.collectionDbPath || this.collectionDbPath === ':memory:') {
      return `mem:${this.recognitionCatalogGen}`;
    }
    const statPart = (p: string): string => {
      try {
        const st = fs.statSync(p);
        return `${st.size}:${Math.trunc(st.mtimeMs)}`;
      } catch {
        return 'none';
      }
    };
    return `${statPart(this.collectionDbPath)}|${statPart(`${this.collectionDbPath}-wal`)}|${this.recognitionCatalogGen}`;
  }

  private escapeLikePattern(raw: string): string {
    return raw.replace(/[\\%_]/gu, (m) => `\\${m}`);
  }

  private isRecognitionOnlineAllowed(): boolean {
    if (this.onlineAllowedOverride) return Boolean(this.onlineAllowedOverride());
    if (!this.collectionDbPath || this.collectionDbPath === ':memory:') return false;
    try {
      return fs.existsSync(path.join(path.dirname(path.resolve(this.collectionDbPath)), 'recognition-online.enabled'));
    } catch {
      return false;
    }
  }

  private isKnownAutoGovernanceRuleSource(ruleSource: string | undefined): boolean {
    if (!ruleSource) return false;
    return (
      ruleSource.startsWith('external-strong:') ||
      ruleSource.startsWith('external-weak:') ||
      ruleSource.startsWith('dual-axis:') ||
      ruleSource === 'release-recognition' ||
      ruleSource === 'mojibake-repair' ||
      ruleSource === 'artist-alias' ||
      ruleSource === 'path-sibling-infer' ||
      ruleSource === 'edition-badge-extract' ||
      ruleSource === 'hygiene-v7111' ||
      ruleSource === 'online-album-align' ||
      ruleSource === 'online-musicbrainz' ||
      ruleSource === 'cue-coexists-with-splits' ||
      ruleSource === 'failed-cue-coexists-with-splits' ||
      ruleSource === 'cue-split-master' ||
      ruleSource === 'virtual-cue-split-master' ||
      ruleSource === 'verified-cue-and-directory-v1' ||
      ruleSource === 'safe'
    );
  }

  private loadRecognitionTracksLean(options: {
    rootIdFilter?: string;
    dirFilter?: { rootId: string; relativeDir: string };
    scopedTrackIds?: ReadonlySet<string>;
  } = {}): {
    rootsById: Map<string, RawRoot>;
    tracks: RawTrack[];
  } {
    const empty = { rootsById: new Map<string, RawRoot>(), tracks: [] as RawTrack[] };
    if (!this.collectionDbPath || this.collectionDbPath === ':memory:' || !fs.existsSync(this.collectionDbPath)) {
      return empty;
    }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(this.collectionDbPath, { readOnly: true });
      db.exec('PRAGMA query_only = ON; PRAGMA busy_timeout = 500;');
      const bindings = libraryBindings(db);
      const rootsById = this.catalogueRoots(db, bindings);
      const overlappedRootIds = new Set(
        [...rootsById.values()].filter((r) => Boolean(r.overlappedByRootId)).map((r) => r.rootId),
      );

      type RawCatalogRow = {
        id: string;
        asset_id: string;
        track_data: string;
        root_id: string;
        relative: string;
        obs_data: string | null;
        override_data: string | null;
      };
      const idxList = db.prepare('PRAGMA index_list(local_catalog_assets)').all() as Array<{ name: string }>;
      let hasRootRelativeIndex = false;
      for (const idx of idxList) {
        if (!idx.name) continue;
        const cols = db
          .prepare(`PRAGMA index_info("${idx.name.replace(/"/gu, '""')}")`)
          .all() as Array<{ name: string }>;
        if (cols.length >= 2 && cols[0]?.name === 'root_id' && cols[1]?.name === 'relative') {
          hasRootRelativeIndex = true;
          break;
        }
      }

      let whereSql = '';
      const params: Array<string> = [];
      let allowedScopedDirs: Set<string> | undefined;
      let indexedDirQueries: Array<{ rootId: string; albumDir: string }> | null = null;
      if (options.dirFilter) {
        const { rootId, relativeDir } = options.dirFilter;
        if (bindings.get(rootId) === false || overlappedRootIds.has(rootId)) {
          return { rootsById, tracks: [] };
        }
        if (!relativeDir) {
          whereSql = `WHERE a.root_id = ? AND instr(replace(a.relative, '\\', '/'), '/') = 0`;
          params.push(rootId);
        } else if (hasRootRelativeIndex && !relativeDir.includes('\\')) {
          indexedDirQueries = [{ rootId, albumDir: relativeDir }];
        } else {
          whereSql = `WHERE a.root_id = ? AND replace(a.relative, '\\', '/') LIKE ? ESCAPE '\\'`;
          params.push(rootId, `${this.escapeLikePattern(relativeDir)}/%`);
        }
      } else if (options.scopedTrackIds && options.scopedTrackIds.size > 0 && options.scopedTrackIds.size <= 2000) {
        // P2 + R6 #07 效率优化：按去重目标目录数选择索引范围查或单遍过滤，彻底消除 500 目录 OR+LIKE 拐点
        const ids = [...options.scopedTrackIds];
        const seedRows: Array<{ root_id: string; relative: string }> = [];
        for (let off = 0; off < ids.length; off += 500) {
          const chunk = ids.slice(off, off + 500);
          const ph = chunk.map(() => '?').join(',');
          const part = db
            .prepare(
              `SELECT a.root_id, a.relative
               FROM local_catalog_tracks t
               JOIN local_catalog_assets a ON a.id = t.asset_id
               WHERE t.id IN (${ph})`,
            )
            .all(...chunk) as Array<{ root_id: string; relative: string }>;
          for (const r of part) seedRows.push(r);
        }
        allowedScopedDirs = new Set<string>();
        const uniqueDirs: Array<{ rootId: string; albumDir: string }> = [];
        let hasBackslash = false;
        for (const sr of seedRows) {
          if (options.rootIdFilter && sr.root_id !== options.rootIdFilter) continue;
          if (bindings.get(sr.root_id) === false || overlappedRootIds.has(sr.root_id)) continue;
          if (sr.relative.includes('\\')) hasBackslash = true;
          const { albumDir } = normalizeAlbumDir(sr.relative);
          const dk = `${sr.root_id}\0${albumDir}`;
          if (allowedScopedDirs.has(dk)) continue;
          allowedScopedDirs.add(dk);
          uniqueDirs.push({ rootId: sr.root_id, albumDir });
        }
        if (uniqueDirs.length === 0) {
          return { rootsById, tracks: [] };
        }
        if (hasRootRelativeIndex && !hasBackslash && uniqueDirs.length <= 1000) {
          // 命中 (root_id, relative) B-Tree 复合索引：逐目录 O(log N) 范围定位，500/501 目录均 <100ms
          indexedDirQueries = uniqueDirs;
        } else if (uniqueDirs.length <= 24) {
          const clauses: string[] = [];
          for (const u of uniqueDirs) {
            if (!u.albumDir) {
              clauses.push(`(a.root_id = ? AND instr(replace(a.relative, '\\', '/'), '/') = 0)`);
              params.push(u.rootId);
            } else {
              clauses.push(`(a.root_id = ? AND replace(a.relative, '\\', '/') LIKE ? ESCAPE '\\')`);
              params.push(u.rootId, `${this.escapeLikePattern(u.albumDir)}/%`);
            }
          }
          whereSql = `WHERE ${clauses.join(' OR ')}`;
        } else if (options.rootIdFilter) {
          whereSql = 'WHERE a.root_id = ?';
          params.push(options.rootIdFilter);
        }
      } else if (options.rootIdFilter) {
        if (bindings.get(options.rootIdFilter) === false || overlappedRootIds.has(options.rootIdFilter)) {
          return { rootsById, tracks: [] };
        }
        whereSql = 'WHERE a.root_id = ?';
        params.push(options.rootIdFilter);
      }

      const rowSources: Iterable<RawCatalogRow> = indexedDirQueries
        ? (() => {
            const byPrefixStmt = db.prepare(`
              SELECT t.id, t.asset_id, t.data AS track_data, a.root_id, a.relative,
                     o.data AS obs_data, ov.data AS override_data
              FROM local_catalog_assets a
              JOIN local_catalog_tracks t ON t.asset_id = a.id
              LEFT JOIN local_catalog_observations o ON o.rowid = (
                SELECT MAX(last.rowid) FROM local_catalog_observations last WHERE last.track_id = t.id
              )
              LEFT JOIN local_catalog_overrides ov ON ov.track_id = t.id
              WHERE a.root_id = ? AND a.relative >= ? AND a.relative < ?
            `);
            const rootLevelStmt = db.prepare(`
              SELECT t.id, t.asset_id, t.data AS track_data, a.root_id, a.relative,
                     o.data AS obs_data, ov.data AS override_data
              FROM local_catalog_assets a
              JOIN local_catalog_tracks t ON t.asset_id = a.id
              LEFT JOIN local_catalog_observations o ON o.rowid = (
                SELECT MAX(last.rowid) FROM local_catalog_observations last WHERE last.track_id = t.id
              )
              LEFT JOIN local_catalog_overrides ov ON ov.track_id = t.id
              WHERE a.root_id = ? AND instr(a.relative, '/') = 0
            `);
            const collected: RawCatalogRow[] = [];
            for (const q of indexedDirQueries) {
              const part = q.albumDir
                ? (byPrefixStmt.all(q.rootId, `${q.albumDir}/`, `${q.albumDir}0`) as RawCatalogRow[])
                : (rootLevelStmt.all(q.rootId) as RawCatalogRow[]);
              for (const row of part) collected.push(row);
            }
            return collected;
          })()
        : (db
            .prepare(`
              SELECT t.id, t.asset_id, t.data AS track_data, a.root_id, a.relative,
                     o.data AS obs_data, ov.data AS override_data
              FROM local_catalog_tracks t
              JOIN local_catalog_assets a ON a.id = t.asset_id
              LEFT JOIN local_catalog_observations o ON o.rowid = (
                SELECT MAX(last.rowid) FROM local_catalog_observations last WHERE last.track_id = t.id
              )
              LEFT JOIN local_catalog_overrides ov ON ov.track_id = t.id
              ${whereSql}
            `)
            .iterate(...params) as Iterable<RawCatalogRow>);

      const suppressedIds = this.store.getSuppressedTrackIds();
      const mirrorIds = this.store.getExcludedMirrorTrackIds();
      const tracks: RawTrack[] = [];
      for (const r of rowSources) {
        if (bindings.get(r.root_id) === false || overlappedRootIds.has(r.root_id)) continue;
        if (suppressedIds.has(r.id) || mirrorIds.has(r.id)) continue;
        if (options.dirFilter) {
          const { albumDir } = normalizeAlbumDir(r.relative);
          if (albumDir !== options.dirFilter.relativeDir) continue;
        } else if (allowedScopedDirs) {
          const { albumDir } = normalizeAlbumDir(r.relative);
          if (!allowedScopedDirs.has(`${r.root_id}\0${albumDir}`)) continue;
        }
        const trackJson = safeJson<{ segment?: unknown }>(r.track_data, {});
        const isCueSegment = trackJson.segment !== null && trackJson.segment !== undefined;
        if (isCueSegment) continue;

        const obsJson = safeJson<{ fields?: Record<string, unknown> }>(r.obs_data, {});
        const ovJson = safeJson<{ fields?: Record<string, { action?: string; value?: string }> }>(r.override_data, {});
        const fields = obsJson.fields ?? {};
        const pick = (key: string): string | undefined => {
          const ov = ovJson.fields?.[key];
          if (ov?.action === 'set' && typeof ov.value === 'string') return ov.value.trim() || undefined;
          if (ov?.action === 'clear') return undefined;
          const v = fields[key];
          return typeof v === 'string' ? v.trim() || undefined : undefined;
        };

        const rawArtists = Array.isArray(fields.artists)
          ? fields.artists.filter((a): a is string => typeof a === 'string' && a.trim().length > 0)
          : [];
        const rawArtist = rawArtists[0] ?? pick('artist') ?? pick('albumArtist');
        const rawTitle = pick('title');
        const rawAlbum = pick('album');
        const rawAlbumArtist =
          pick('albumArtist') ??
          pick('albumartist') ??
          (Array.isArray(fields.albumArtists) && typeof fields.albumArtists[0] === 'string' && fields.albumArtists[0].trim()
            ? fields.albumArtists[0].trim()
            : undefined);
        const rawDiscNumber = this.parseOrdinalNumber(
          ovJson.fields?.discNumber?.action === 'set'
            ? ovJson.fields.discNumber.value
            : fields.discNumber ?? fields.disc ?? fields.discnumber,
        );
        const rawTrackNumber = this.parseOrdinalNumber(
          ovJson.fields?.trackNumber?.action === 'set'
            ? ovJson.fields.trackNumber.value
            : fields.trackNumber ?? fields.track ?? fields.tracknumber,
        );
        const yearStr =
          pick('year') ??
          (typeof fields.year === 'number' && Number.isFinite(fields.year) ? String(Math.round(fields.year)) : undefined);
        const yearNum = yearStr ? Number.parseInt(yearStr.slice(0, 4), 10) : NaN;
        const rawYear = Number.isSafeInteger(yearNum) && yearNum >= 1900 && yearNum <= 2100 ? yearNum : undefined;
        const durRaw = fields.durationMs ?? fields.duration_ms;
        const rawDurationMs = typeof durRaw === 'number' && Number.isFinite(durRaw) && durRaw > 0 ? Math.round(durRaw) : undefined;
        const rawGenresList: string[] = [];
        if (Array.isArray(fields.genres)) {
          for (const g of fields.genres) {
            if (typeof g === 'string' && g.trim()) rawGenresList.push(g.trim());
          }
        }
        const singleGenre = pick('genre');
        if (singleGenre && !rawGenresList.includes(singleGenre)) rawGenresList.push(singleGenre);

        const root = rootsById.get(r.root_id);
        const dirRel = getRelativeDir(r.relative);
        const normRel = r.relative.normalize('NFC');
        const obsEvidenceSig = this.computeTrackObsEvidenceSig(fields, ovJson.fields);

        tracks.push({
          trackId: r.id,
          ...(r.override_data ? { hasOverride: true } : {}),
          assetId: r.asset_id,
          rootId: r.root_id,
          rootPath: root?.path ?? '',
          rootLabel: root?.label ?? r.root_id,
          relative: r.relative,
          portableKey: normRel,
          dirKey: `${r.root_id}\0${dirRel}`,
          audioFormat: inferFormat(r.relative),
          isCueSegment: false,
          ...(rawTitle ? { rawTitle } : {}),
          ...(rawArtist ? { rawArtist } : {}),
          ...(rawAlbum ? { rawAlbum } : {}),
          ...(rawAlbumArtist ? { rawAlbumArtist } : {}),
          ...(rawDiscNumber !== undefined ? { rawDiscNumber } : {}),
          ...(rawTrackNumber !== undefined ? { rawTrackNumber } : {}),
          ...(rawYear !== undefined ? { rawYear } : {}),
          ...(rawDurationMs !== undefined ? { rawDurationMs } : {}),
          obsEvidenceSig,
          ...(rawGenresList.length > 0 ? { rawGenres: rawGenresList } : {}),
        });
      }

      return { rootsById, tracks };
    } catch {
      return empty;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  private computeLightweightUnitSignature(unit: ReleaseUnitCandidate): string {
    const items = unit.tracks
      .map((t) => {
        const obsSig =
          typeof t.rawFields.__obsEvidenceSig === 'string'
            ? t.rawFields.__obsEvidenceSig
            : this.computeTrackObsEvidenceSig(t.rawFields);
        return [
          t.trackId,
          t.assetId,
          t.relativePath,
          t.durationMs ?? null,
          t.rawFields.title || null,
          t.rawFields.artist || null,
          t.rawFields.album || null,
          typeof t.rawFields.year === 'number' ? t.rawFields.year : null,
          obsSig,
          t.isWholeDiscMaster ? 1 : 0,
        ];
      })
      .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    return `lw2:${createHash('sha256')
      .update(JSON.stringify({ tracks: items, masters: [...unit.linkedMasterAssetIds].sort() }))
      .digest('hex')
      .slice(0, 16)}`;
  }

  private parseCandidatesMeta(candidatesJson?: string): Record<string, unknown> {
    if (!candidatesJson) return {};
    try {
      const parsed = JSON.parse(candidatesJson);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : {};
    } catch {
      return {};
    }
  }

  private extractStoredLightweightSig(candidatesJson?: string): string | undefined {
    const parsed = this.parseCandidatesMeta(candidatesJson);
    return typeof parsed.lightweightSig === 'string' && parsed.lightweightSig ? parsed.lightweightSig : undefined;
  }

  private extractStoredSidecarSig(candidatesJson?: string): string | undefined {
    const parsed = this.parseCandidatesMeta(candidatesJson);
    return typeof parsed.sidecarSig === 'string' && parsed.sidecarSig ? parsed.sidecarSig : undefined;
  }

  private extractAppliedBatchIds(existing: { batchId?: string; candidatesJson?: string }): string[] {
    const parsed = this.parseCandidatesMeta(existing.candidatesJson);
    const out: string[] = [];
    const seen = new Set<string>();
    if (Array.isArray(parsed.appliedBatchIds)) {
      for (const id of parsed.appliedBatchIds) {
        if (typeof id === 'string' && id.trim() && !seen.has(id)) {
          seen.add(id);
          out.push(id);
        }
      }
    }
    if (existing.batchId && !seen.has(existing.batchId)) {
      seen.add(existing.batchId);
      out.push(existing.batchId);
    }
    return out;
  }

  private undoAllAppliedBatches(existing: { batchId?: string; candidatesJson?: string }): {
    revertedCount: number;
    preservedConflictCount: number;
  } {
    const batchIds = this.extractAppliedBatchIds(existing);
    let totalReverted = 0;
    let totalPreserved = 0;
    for (let i = batchIds.length - 1; i >= 0; i -= 1) {
      const r = this.store.undoBatch(batchIds[i]!);
      totalReverted += r.revertedCount;
      totalPreserved += r.preservedConflictCount ?? 0;
    }
    return { revertedCount: totalReverted, preservedConflictCount: totalPreserved };
  }

  private collectUnitSidecarDirPaths(
    rootId: string,
    relativeDir: string,
    dirFullPath: string | undefined,
    dirTracks: readonly RawTrack[],
  ): string[] {
    const paths = new Set<string>();
    if (dirFullPath) paths.add(dirFullPath);
    for (const tr of dirTracks) {
      if (tr.rootId !== rootId || !tr.rootPath) continue;
      const normRel = tr.relative.replace(/\\/gu, '/');
      const slash = normRel.lastIndexOf('/');
      const actualRelDir = slash >= 0 ? normRel.slice(0, slash) : '';
      const subFull = actualRelDir ? path.join(tr.rootPath, actualRelDir) : tr.rootPath;
      if (subFull) paths.add(subFull);
      if (paths.size >= 9) break;
    }
    if (paths.size === 0 && relativeDir) {
      const root = this.cachedRecognitionCatalog?.rootsById.get(rootId) ?? this.lastKnownRootsById.get(rootId);
      if (root?.path) paths.add(path.join(root.path, relativeDir));
    }
    return [...paths];
  }

  private buildLightweightUnitsFromSnapshot(
    rootIdFilter?: string,
    scopedTrackIds?: ReadonlySet<string>,
  ): {
    units: ReleaseUnitCandidate[];
    trackPathById: Map<string, string>;
    dirFullPathByKey: Map<string, string>;
    tracksByDirKey: Map<string, RawTrack[]>;
  } {
    const filterKey = rootIdFilter ?? '';
    const collectionStamp = this.computeCollectionFileStamp();
    // 6.1: 仅绑定 collection.v1.sqlite 变更戳 + overlay/duration 修订号；单纯识别记录写入不破坏 15 万目录缓存，续批秒级启动！
    const fullCacheKey = `${collectionStamp}|${this.store.getRecognitionCatalogRevisions()}`;
    if (
      this.cachedRecognitionCatalog &&
      this.cachedRecognitionCatalog.rootIdFilter === filterKey &&
      this.cachedRecognitionCatalog.cacheKey === fullCacheKey
    ) {
      return {
        units: this.cachedRecognitionCatalog.units,
        trackPathById: this.cachedRecognitionCatalog.trackPathById,
        dirFullPathByKey: this.cachedRecognitionCatalog.dirFullPathByKey,
        tracksByDirKey: this.cachedRecognitionCatalog.tracksByDirKey,
      };
    }

    const useScopedFastPath = Boolean(scopedTrackIds && scopedTrackIds.size > 0 && scopedTrackIds.size <= 2000);
    // 6.1 + P2: 少量变更曲目走定向目录快路径，全库走精简识别目录加载，彻底跳过全库健康桶、乱码正则、流派分类与 LRC 扫描
    const { rootsById, tracks } = this.loadRecognitionTracksLean({
      ...(rootIdFilter ? { rootIdFilter } : {}),
      ...(useScopedFastPath && scopedTrackIds ? { scopedTrackIds } : {}),
    });
    const overlays = useScopedFastPath
      ? this.store.getAllOverlays(new Set(tracks.map((t) => t.trackId)))
      : this.store.getAllOverlays();
    const durations = useScopedFastPath
      ? this.store.getAllDurations(new Set(tracks.map((t) => t.assetId)))
      : this.store.getAllDurations();
    const organizerTracks: OrganizerTrackInput[] = [];
    const trackPathById = new Map<string, string>();
    const dirFullPathByKey = new Map<string, string>();
    const tracksByDirKey = new Map<string, RawTrack[]>();
    const tracksById = new Map<string, RawTrack>();

    for (const tr of tracks) {
      tracksById.set(tr.trackId, tr);
      const ov = overlays.get(tr.trackId);
      if (ov?.role === 'sacd_iso_master') continue;
      const dur = durations.get(tr.assetId)?.durationMs ?? tr.rawDurationMs ?? null;
      const { albumDir } = normalizeAlbumDir(tr.relative);
      const dirKey = `${tr.rootId}\0${albumDir}`;
      const listForDir = tracksByDirKey.get(dirKey);
      if (listForDir) listForDir.push(tr);
      else tracksByDirKey.set(dirKey, [tr]);

      const fullPath = tr.rootPath ? path.join(tr.rootPath, tr.relative) : '';
      if (fullPath) {
        trackPathById.set(tr.trackId, fullPath);
        if (!dirFullPathByKey.has(dirKey)) {
          dirFullPathByKey.set(dirKey, albumDir ? path.join(tr.rootPath, albumDir) : tr.rootPath);
        }
      }
      const isAutoExternalOverlay = Boolean(ov && /^(?:external-strong:|external-weak:)/iu.test(ov.ruleSource));
      const baseTitle = (!isAutoExternalOverlay ? ov?.title : undefined) ?? tr.rawTitle ?? path.posix.basename(tr.relative, path.posix.extname(tr.relative));
      const baseArtist = (!isAutoExternalOverlay ? ov?.artist : undefined) ?? tr.rawArtist ?? '';
      const baseAlbum = (!isAutoExternalOverlay ? ov?.album : undefined) ?? tr.rawAlbum ?? '';
      organizerTracks.push({
        trackId: tr.trackId,
        assetId: tr.assetId,
        rootId: tr.rootId,
        relativePath: tr.relative,
        audioFormat: tr.audioFormat,
        ...(tr.rawDiscNumber !== undefined ? { discNumber: tr.rawDiscNumber } : {}),
        ...(tr.rawTrackNumber !== undefined ? { trackNumber: tr.rawTrackNumber } : {}),
        durationMs: dur,
        title: baseTitle,
        artist: baseArtist,
        album: baseAlbum,
        ...(tr.rawAlbumArtist ? { albumArtist: tr.rawAlbumArtist } : {}),
        year: (!isAutoExternalOverlay ? ov?.year : undefined) ?? tr.rawYear ?? null,
        existingEditionLabel: (!isAutoExternalOverlay ? ov?.editionLabel : undefined) ?? null,
        isWholeDiscMaster: ov?.role === 'whole_disc_master',
        rawFields: {
          ...(tr.rawTitle ? { title: tr.rawTitle } : {}),
          ...(tr.rawArtist ? { artist: tr.rawArtist } : {}),
          ...(tr.rawAlbum ? { album: tr.rawAlbum } : {}),
          ...(tr.rawAlbumArtist ? { albumArtist: tr.rawAlbumArtist } : {}),
          ...(tr.rawDiscNumber !== undefined ? { discNumber: tr.rawDiscNumber } : {}),
          ...(tr.rawTrackNumber !== undefined ? { trackNumber: tr.rawTrackNumber } : {}),
          ...(tr.rawYear !== undefined ? { year: tr.rawYear } : {}),
          ...(tr.rawGenres?.length ? { genres: tr.rawGenres } : {}),
          ...(tr.obsEvidenceSig ? { __obsEvidenceSig: tr.obsEvidenceSig } : {}),
        },
      });
    }

    // P1-3 & 6.1: 启动期零同步盘面 I/O 且只构造轻量单元骨架（跳过 15 万首古典/硬证据正则），具体证据在异步水合时按需计算
    const units = organizeTracksIntoReleaseUnits({
      tracks: organizerTracks,
      lightweightSkeleton: true,
    });

    if (!useScopedFastPath) {
      this.cachedRecognitionCatalog = {
        cacheKey: fullCacheKey,
        rootIdFilter: filterKey,
        units,
        trackPathById,
        dirFullPathByKey,
        tracksByDirKey,
        tracksById,
        rootsById,
      };
    }
    return { units, trackPathById, dirFullPathByKey, tracksByDirKey };
  }

  private loadDirTracksFreshSync(rootId: string, relativeDir: string): {
    dirTracks: RawTrack[];
    dirFullPath: string | undefined;
  } {
    const dirKey = `${rootId}\0${relativeDir}`;
    const collectionStamp = this.computeCollectionFileStamp();
    const expectedCacheKey = `${collectionStamp}|${this.store.getRecognitionCatalogRevisions()}`;
    const suppressedIds = this.store.getSuppressedTrackIds();
    const mirrorIds = this.store.getExcludedMirrorTrackIds();
    // 6.1 + P1-1: 必须同时核对 collectionStamp 与包含 bindings 的治理修订号，隐藏关系变化立即绕过旧目录缓存！
    if (
      this.cachedRecognitionCatalog &&
      this.cachedRecognitionCatalog.cacheKey === expectedCacheKey &&
      (!this.cachedRecognitionCatalog.rootIdFilter || this.cachedRecognitionCatalog.rootIdFilter === rootId)
    ) {
      const cached = this.cachedRecognitionCatalog.tracksByDirKey.get(dirKey);
      if (cached) {
        return {
          dirTracks: cached.filter((t) => !suppressedIds.has(t.trackId) && !mirrorIds.has(t.trackId)),
          dirFullPath: this.cachedRecognitionCatalog.dirFullPathByKey.get(dirKey),
        };
      }
      return {
        dirTracks: [],
        dirFullPath: this.cachedRecognitionCatalog.dirFullPathByKey.get(dirKey),
      };
    }

    // 底层 collection.v1.sqlite 或隐藏关系有变更：仅针对单一目标目录做定点只读查询，绝不重建全库 15 万快照！
    const { rootsById, tracks } = this.loadRecognitionTracksLean({
      dirFilter: { rootId, relativeDir },
    });
    const root = rootsById.get(rootId);
    const dirFullPath = root?.path ? (relativeDir ? path.join(root.path, relativeDir) : root.path) : undefined;
    return { dirTracks: tracks, dirFullPath };
  }

  private buildOrganizerTracksForDirSync(dirTracks: readonly RawTrack[]): {
    organizerTracks: OrganizerTrackInput[];
    durations: Map<string, DurationCacheRecord>;
  } {
    const suppressedIds = this.store.getSuppressedTrackIds();
    const mirrorIds = this.store.getExcludedMirrorTrackIds();
    const activeDirTracks = dirTracks.filter((t) => !suppressedIds.has(t.trackId) && !mirrorIds.has(t.trackId));
    const trackIds = activeDirTracks.map((t) => t.trackId);
    const assetIds = new Set(activeDirTracks.map((t) => t.assetId));
    const obsByTrack = this.loadObservationsForTrackIds(trackIds);
    const overlays = this.store.getAllOverlays(new Set(trackIds));
    // P1-D: 严格按本单元资产集合限定查询范围，彻底杜绝逐张全扫 15 万行时长表！
    const durations = this.store.getAllDurations(assetIds);

    const organizerTracks: OrganizerTrackInput[] = activeDirTracks
      .filter((tr) => overlays.get(tr.trackId)?.role !== 'sacd_iso_master')
      .map((tr) => {
        const ov = overlays.get(tr.trackId);
        const isAutoExternalOverlay = Boolean(ov && /^(?:external-strong:|external-weak:)/iu.test(ov.ruleSource));
        const obsFields = obsByTrack.get(tr.trackId) ?? {};
        const dur = durations.get(tr.assetId)?.durationMs ?? tr.rawDurationMs ?? null;
        const obsTrackNum =
          tr.rawTrackNumber ?? this.parseOrdinalNumber(obsFields.trackNumber ?? obsFields.track ?? obsFields.tracknumber);
        const obsDiscNum =
          tr.rawDiscNumber ?? this.parseOrdinalNumber(obsFields.discNumber ?? obsFields.disc ?? obsFields.discnumber);
        const obsAlbumArtist =
          tr.rawAlbumArtist ??
          (typeof obsFields.albumArtist === 'string'
            ? obsFields.albumArtist
            : typeof obsFields.albumartist === 'string'
              ? obsFields.albumartist
              : Array.isArray(obsFields.albumArtists) && typeof obsFields.albumArtists[0] === 'string'
                ? obsFields.albumArtists[0]
                : undefined);
        const baseTitle = (!isAutoExternalOverlay ? ov?.title : undefined) ?? tr.rawTitle ?? path.posix.basename(tr.relative, path.posix.extname(tr.relative));
        const baseArtist = (!isAutoExternalOverlay ? ov?.artist : undefined) ?? tr.rawArtist ?? '';
        const baseAlbum = (!isAutoExternalOverlay ? ov?.album : undefined) ?? tr.rawAlbum ?? '';
        const obsSig = tr.obsEvidenceSig ?? this.computeTrackObsEvidenceSig(obsFields);
        return {
          trackId: tr.trackId,
          assetId: tr.assetId,
          rootId: tr.rootId,
          relativePath: tr.relative,
          audioFormat: tr.audioFormat,
          ...(obsDiscNum !== undefined ? { discNumber: obsDiscNum } : {}),
          ...(obsTrackNum !== undefined ? { trackNumber: obsTrackNum } : {}),
          durationMs: dur,
          title: baseTitle,
          artist: baseArtist,
          album: baseAlbum,
          ...(obsAlbumArtist ? { albumArtist: obsAlbumArtist } : {}),
          year: (!isAutoExternalOverlay ? ov?.year : undefined) ?? tr.rawYear ?? null,
          existingEditionLabel: (!isAutoExternalOverlay ? ov?.editionLabel : undefined) ?? null,
          isWholeDiscMaster: ov?.role === 'whole_disc_master',
          rawFields: {
            ...obsFields,
            ...(tr.rawTitle ? { title: tr.rawTitle } : {}),
            ...(tr.rawArtist ? { artist: tr.rawArtist } : {}),
            ...(tr.rawAlbum ? { album: tr.rawAlbum } : {}),
            ...(tr.rawYear !== undefined ? { year: tr.rawYear } : {}),
            ...(tr.rawGenres?.length ? { genres: tr.rawGenres } : {}),
            __obsEvidenceSig: obsSig,
          },
        };
      });

    return { organizerTracks, durations };
  }

  private buildScanDirsForHydration(
    rootId: string,
    relativeDir: string,
    dirFullPath: string | undefined,
    dirTracks: readonly RawTrack[],
    organizerTracks: readonly OrganizerTrackInput[],
    durations: ReadonlyMap<string, DurationCacheRecord>,
  ): Map<
    string,
    { fullPath: string; totalSec: number; fileSecMap: Map<string, number>; allowDirTotalFallback: boolean }
  > {
    const scanDirs = new Map<
      string,
      {
        fullPath: string;
        totalSec: number;
        fileSecMap: Map<string, number>;
        albumTags: Set<string>;
        discNums: Set<number>;
      }
    >();
    const rootDirKey = `${rootId}\0${relativeDir}`;
    if (dirFullPath) {
      scanDirs.set(rootDirKey, {
        fullPath: dirFullPath,
        totalSec: 0,
        fileSecMap: new Map<string, number>(),
        albumTags: new Set<string>(),
        discNums: new Set<number>(),
      });
    }

    const orgById = new Map(organizerTracks.map((x) => [x.trackId, x]));
    for (const tr of dirTracks) {
      const durMs = durations.get(tr.assetId)?.durationMs ?? tr.rawDurationMs ?? 0;
      const durSec = durMs > 0 ? durMs / 1000 : 0;
      const normRel = tr.relative.replace(/\\/gu, '/');
      const slash = normRel.lastIndexOf('/');
      const actualRelDir = slash >= 0 ? normRel.slice(0, slash) : '';
      const subKey = `${tr.rootId}\0${actualRelDir}`;
      const subFullPath = tr.rootPath ? (actualRelDir ? path.join(tr.rootPath, actualRelDir) : tr.rootPath) : '';
      if (subFullPath && !scanDirs.has(subKey) && scanDirs.size < 9) {
        scanDirs.set(subKey, {
          fullPath: subFullPath,
          totalSec: 0,
          fileSecMap: new Map<string, number>(),
          albumTags: new Set<string>(),
          discNums: new Set<number>(),
        });
      }
      const entry = scanDirs.get(subKey) ?? scanDirs.get(rootDirKey);
      if (entry) {
        const orgTr = orgById.get(tr.trackId);
        if (orgTr && !orgTr.isWholeDiscMaster) {
          const alb = orgTr.album.trim().toLowerCase();
          if (alb && !placeholder(alb)) entry.albumTags.add(alb);
          if (typeof orgTr.discNumber === 'number') entry.discNums.add(orgTr.discNumber);
        }
        if (durSec > 0) {
          const base = path.posix.basename(normRel).trim().toLowerCase();
          entry.fileSecMap.set(base, durSec);
          if (!orgTr?.isWholeDiscMaster) {
            entry.totalSec += durSec;
          }
        }
      }
    }

    const out = new Map<
      string,
      { fullPath: string; totalSec: number; fileSecMap: Map<string, number>; allowDirTotalFallback: boolean }
    >();
    for (const [k, info] of scanDirs.entries()) {
      out.set(k, {
        fullPath: info.fullPath,
        totalSec: info.totalSec,
        fileSecMap: info.fileSecMap,
        // 5.1: 当同一目录内有多个专辑标签或多个碟号时，严禁把整个目录的分轨总长直接回退给某一张 CUE
        allowDirTotalFallback: info.albumTags.size <= 1 && info.discNums.size <= 1,
      });
    }
    return out;
  }

  private rehydrateUnitSyncForDriftCheck(
    releaseUnitKey: string,
    rootId: string,
    relativeDir: string,
  ): ReleaseUnitCandidate | null {
    const { dirTracks, dirFullPath } = this.loadDirTracksFreshSync(rootId, relativeDir);
    if (dirTracks.length === 0) return null;

    const { organizerTracks, durations } = this.buildOrganizerTracksForDirSync(dirTracks);
    const scanDirs = this.buildScanDirsForHydration(
      rootId,
      relativeDir,
      dirFullPath,
      dirTracks,
      organizerTracks,
      durations,
    );

    const ripLogsByDir = new Map<string, RipLogHardEvidence[]>();
    const cueByDir = new Map<string, CueHardEvidence[]>();
    for (const [dKey, info] of scanDirs.entries()) {
      const logs = readDirectoryRipLogsReadonly(info.fullPath);
      const cues = readDirectoryCueSheetsReadonlySync(info.fullPath, {
        ...(info.totalSec > 0 ? { totalAudioSeconds: info.totalSec } : {}),
        ...(info.fileSecMap.size > 0 ? { totalAudioSecondsByFile: info.fileSecMap } : {}),
        allowDirTotalFallback: info.allowDirTotalFallback,
      });
      if (logs.length > 0) ripLogsByDir.set(dKey, logs);
      if (cues.length > 0) cueByDir.set(dKey, cues);
    }

    const hydrated = organizeTracksIntoReleaseUnits({
      tracks: organizerTracks,
      ...(ripLogsByDir.size > 0 ? { ripLogsByDir } : {}),
      ...(cueByDir.size > 0 ? { cueByDir } : {}),
    });
    // P0-3: 必须严格按 releaseUnitKey 精确匹配，严禁回退到同目录其他单元 hydrated[0]
    return hydrated.find((u) => u.releaseUnitKey === releaseUnitKey) ?? null;
  }

  private async rehydrateUnitAsyncForDriftCheck(
    releaseUnitKey: string,
    rootId: string,
    relativeDir: string,
  ): Promise<ReleaseUnitCandidate | null> {
    const { dirTracks, dirFullPath } = this.loadDirTracksFreshSync(rootId, relativeDir);
    if (dirTracks.length === 0) return null;

    const { organizerTracks, durations } = this.buildOrganizerTracksForDirSync(dirTracks);
    const scanDirs = this.buildScanDirsForHydration(
      rootId,
      relativeDir,
      dirFullPath,
      dirTracks,
      organizerTracks,
      durations,
    );

    const ripLogsByDir = new Map<string, RipLogHardEvidence[]>();
    const cueByDir = new Map<string, CueHardEvidence[]>();
    await Promise.all(
      [...scanDirs.entries()].map(async ([dKey, info]) => {
        const [logs, cues] = await Promise.all([
          readDirectoryRipLogsReadonlyAsync(info.fullPath),
          readDirectoryCueSheetsReadonlyAsync(info.fullPath, {
            ...(info.totalSec > 0 ? { totalAudioSeconds: info.totalSec } : {}),
            ...(info.fileSecMap.size > 0 ? { totalAudioSecondsByFile: info.fileSecMap } : {}),
            allowDirTotalFallback: info.allowDirTotalFallback,
          }),
        ]);
        if (logs.length > 0) ripLogsByDir.set(dKey, logs);
        if (cues.length > 0) cueByDir.set(dKey, cues);
      }),
    );

    const hydrated = organizeTracksIntoReleaseUnits({
      tracks: organizerTracks,
      ...(ripLogsByDir.size > 0 ? { ripLogsByDir } : {}),
      ...(cueByDir.size > 0 ? { cueByDir } : {}),
    });
    return hydrated.find((u) => u.releaseUnitKey === releaseUnitKey) ?? null;
  }

  private loadObservationsForTrackIds(trackIds: readonly string[]): Map<string, Record<string, unknown>> {
    const out = new Map<string, Record<string, unknown>>();
    if (trackIds.length === 0 || !this.collectionDbPath || this.collectionDbPath === ':memory:' || !fs.existsSync(this.collectionDbPath)) {
      return out;
    }
    try {
      const db = new DatabaseSync(this.collectionDbPath, { readOnly: true });
      try {
        const placeholders = trackIds.map(() => '?').join(',');
        const rows = db
          .prepare(`SELECT track_id, data FROM local_catalog_observations WHERE track_id IN (${placeholders})`)
          .all(...trackIds) as Array<{ track_id: string; data: string }>;
        for (const row of rows) {
          try {
            const parsed = JSON.parse(row.data) as { fields?: Record<string, unknown> };
            if (parsed?.fields && typeof parsed.fields === 'object' && !Array.isArray(parsed.fields)) {
              out.set(row.track_id, parsed.fields);
            }
          } catch {
            // ignore malformed row
          }
        }
      } finally {
        db.close();
      }
    } catch {
      // non-fatal
    }
    return out;
  }

  private computeMemberIdsHash(trackIds: readonly string[]): string {
    return createHash('sha256')
      .update(JSON.stringify([...trackIds].sort()))
      .digest('hex')
      .slice(0, 16);
  }

  /**
   * P1-2: 显式成员映射审计（彻底消灭 hydratedUnits[0] 盲回退）。
   * 逐 trackId 核对初始骨架成员在水合后去向，明确区分 exact / rekeyed / merged / split / mapping_pending。
   */
  private resolveHydratedUnitsForSkeleton(
    skeleton: ReleaseUnitCandidate,
    hydratedUnits: readonly ReleaseUnitCandidate[],
  ): {
    kind: 'exact' | 'rekeyed' | 'merged' | 'split' | 'mapping_pending';
    targets: ReleaseUnitCandidate[];
    missingTrackIds: string[];
    memberHash: string;
  } {
    const skeletonTrackIds = skeleton.tracks.map((t) => t.trackId);
    const skeletonSet = new Set(skeletonTrackIds);
    const memberHash = this.computeMemberIdsHash(skeletonTrackIds);
    const masterAssetsAcrossHydrated = new Set(hydratedUnits.flatMap((u) => u.linkedMasterAssetIds));
    const skeletonAssetByTrackId = new Map(skeleton.tracks.map((t) => [t.trackId, t.assetId]));

    const exact = hydratedUnits.find((u) => u.releaseUnitKey === skeleton.releaseUnitKey);
    if (exact) {
      const exactTrackIds = new Set(exact.tracks.map((t) => t.trackId));
      const missing = skeletonTrackIds.filter(
        (id) => !exactTrackIds.has(id) && !masterAssetsAcrossHydrated.has(skeletonAssetByTrackId.get(id) ?? ''),
      );
      if (missing.length === 0) {
        return { kind: 'exact', targets: [exact], missingTrackIds: [], memberHash };
      }
    }

    const overlapping = hydratedUnits.filter((u) => u.tracks.some((t) => skeletonSet.has(t.trackId)));
    const coveredCountByTrackId = new Map<string, number>();
    for (const u of overlapping) {
      for (const t of u.tracks) {
        if (skeletonSet.has(t.trackId)) {
          coveredCountByTrackId.set(t.trackId, (coveredCountByTrackId.get(t.trackId) ?? 0) + 1);
        }
      }
    }
    const missingTrackIds = skeletonTrackIds.filter(
      (id) => !coveredCountByTrackId.has(id) && !masterAssetsAcrossHydrated.has(skeletonAssetByTrackId.get(id) ?? ''),
    );
    const duplicatedAcrossTargets = [...coveredCountByTrackId.values()].some((cnt) => cnt > 1);

    if (overlapping.length === 0 || missingTrackIds.length > 0 || duplicatedAcrossTargets) {
      return { kind: 'mapping_pending', targets: [], missingTrackIds, memberHash };
    }

    if (overlapping.length === 1) {
      const target = overlapping[0]!;
      const sameExactMembers =
        target.tracks.length === skeleton.tracks.length && target.tracks.every((t) => skeletonSet.has(t.trackId));
      return {
        kind: sameExactMembers ? 'rekeyed' : 'merged',
        targets: [target],
        missingTrackIds: [],
        memberHash,
      };
    }

    const nonLooseTargets = overlapping.filter((u) => u.kind !== 'loose_singles');
    if (nonLooseTargets.length === 0) {
      return { kind: 'mapping_pending', targets: [], missingTrackIds: [], memberHash };
    }
    return {
      kind: 'split',
      targets: nonLooseTargets,
      missingTrackIds: [],
      memberHash,
    };
  }

  private async hydrateReleaseUnitAsync(
    skeleton: ReleaseUnitCandidate,
    dirFullPath: string | undefined,
    dirTracks: readonly RawTrack[],
  ): Promise<ReleaseUnitCandidate> {
    const { organizerTracks, durations } = this.buildOrganizerTracksForDirSync(dirTracks);
    const scanDirs = this.buildScanDirsForHydration(
      skeleton.rootId,
      skeleton.relativeDir,
      dirFullPath,
      dirTracks,
      organizerTracks,
      durations,
    );

    const ripLogsByDir = new Map<string, RipLogHardEvidence[]>();
    const cueByDir = new Map<string, CueHardEvidence[]>();

    await Promise.all(
      [...scanDirs.entries()].map(async ([dKey, info]) => {
        const [logs, cues] = await Promise.all([
          readDirectoryRipLogsReadonlyAsync(info.fullPath),
          readDirectoryCueSheetsReadonlyAsync(info.fullPath, {
            ...(info.totalSec > 0 ? { totalAudioSeconds: info.totalSec } : {}),
            ...(info.fileSecMap.size > 0 ? { totalAudioSecondsByFile: info.fileSecMap } : {}),
            allowDirTotalFallback: info.allowDirTotalFallback,
          }),
        ]);
        if (logs.length > 0) ripLogsByDir.set(dKey, logs);
        if (cues.length > 0) cueByDir.set(dKey, cues);
      }),
    );

    const hydratedUnits = organizeTracksIntoReleaseUnits({
      tracks: organizerTracks,
      ...(ripLogsByDir.size > 0 ? { ripLogsByDir } : {}),
      ...(cueByDir.size > 0 ? { cueByDir } : {}),
    });

    const mapped = this.resolveHydratedUnitsForSkeleton(skeleton, hydratedUnits);
    this.lastHydrationMappingBySkeleton.set(skeleton.releaseUnitKey, mapped);
    if (mapped.kind === 'mapping_pending' || mapped.targets.length === 0) {
      const existingWarnings = skeleton.structuralWarnings ?? [];
      return {
        ...skeleton,
        structuralWarnings: existingWarnings.includes('member_mapping_pending')
          ? existingWarnings
          : [...existingWarnings, 'member_mapping_pending'],
      };
    }
    return mapped.targets[0]!;
  }

  startReleaseRecognition(
    input: {
      maxReleases?: number;
      onlyPending?: boolean;
      rootId?: string;
      cursor?: string;
      unmatchedCooldownMs?: number;
      trackIds?: ReadonlySet<string>;
      maxSidecarProbes?: number;
    } = {},
    customPort?: ReleaseSourceLookupPort,
  ): LibraryGovernanceReleaseRecognitionJobStatus {
    // 并发保护：已有任务在跑时绝不拿无关任务的回执冒充本次启动成功，明确返回 BUSY 错误而不破坏在途状态
    if (this.releaseRecognitionStatus.state === 'running' && this.activeRecognitionJobId > 0) {
      return {
        ...this.getReleaseRecognitionStatus(),
        state: 'error',
        error: 'BUSY: 已有另一项发行识别任务正在运行，请等待其完成后重试',
      };
    }

    const usesDefaultOnlinePort = !customPort && !this.releaseLookupPortOverride;
    if (usesDefaultOnlinePort && !this.isRecognitionOnlineAllowed()) {
      const nowOff = Date.now();
      this.releaseRecognitionPromise = Promise.resolve();
      this.releaseRecognitionStatus = {
        state: 'completed',
        onlyPending: input.onlyPending !== false,
        ...(input.rootId ? { rootId: input.rootId } : {}),
        totalReleases: 0,
        totalEligibleReleases: 0,
        remainingReleases: 0,
        processedReleases: 0,
        exactEditionCount: 0,
        releaseGroupCount: 0,
        localCuratedCount: 0,
        conflictCount: 0,
        unmatchedCount: 0,
        skippedCount: 0,
        mappingPendingCount: 0,
        currentRelease: '未启用联网识别，保留本地资料',
        startedAt: nowOff,
        updatedAt: nowOff,
      };
      return this.getReleaseRecognitionStatus();
    }

    const { units, trackPathById, dirFullPathByKey, tracksByDirKey } = this.buildLightweightUnitsFromSnapshot(
      input.rootId,
      input.trackIds,
    );
    const onlyPending = input.onlyPending !== false;
    const maxReleases = Math.min(10_000, Math.max(1, input.maxReleases ?? 200));
    const cursor = input.cursor?.trim() || '';
    const unmatchedCooldownMs = input.unmatchedCooldownMs ?? 24 * 60 * 60 * 1000;
    const retryFailureCooldownMs = Math.min(unmatchedCooldownMs, 30 * 60 * 1000);
    const maxSidecarProbes = Math.max(64, Math.min(10_000, input.maxSidecarProbes ?? 2048));
    const now = Date.now();
    const autoNormalizeExact = this.isAutoNormalizeExactEnabled();
    // P1-3 + R5: 单目录/曲目范围扫描同样异步核验命中目录的旁文件（.cue/.log）变化，且不干扰全局轮转游标
    const probeSidecarsAsync = onlyPending;
    const sidecarCheckUnits: Array<{ unit: ReleaseUnitCandidate; targetKey: string; storedSidecarSig?: string }> = [];

    const resolveExistingForSkeleton = (u: ReleaseUnitCandidate, currentLwSig: string) => {
      const extractAppliedTrackIds = (meta: Record<string, unknown>): Set<string> => {
        if (Array.isArray(meta.appliedTrackIds)) {
          return new Set(
            (meta.appliedTrackIds as unknown[]).filter((x): x is string => typeof x === 'string' && x.length > 0),
          );
        }
        return new Set();
      };
      const direct = this.store.getReleaseRecognition(u.releaseUnitKey);
      if (direct) {
        const meta = this.parseCandidatesMeta(direct.candidatesJson);
        return {
          existing: direct,
          targetKey: u.releaseUnitKey,
          storedLwSig: this.extractStoredLightweightSig(direct.candidatesJson),
          storedSidecarSig: this.extractStoredSidecarSig(direct.candidatesJson),
          appliedAutoNormalizeExact:
            typeof meta.appliedAutoNormalizeExact === 'boolean' ? meta.appliedAutoNormalizeExact : undefined,
          appliedTrackIds: extractAppliedTrackIds(meta),
        };
      }
      const km = this.store.getRecognitionKeyMapping(u.releaseUnitKey);
      if (km) {
        const mappedRec = this.store.getReleaseRecognition(km.targetKey);
        if (mappedRec) {
          const meta = this.parseCandidatesMeta(mappedRec.candidatesJson);
          return {
            existing: mappedRec,
            targetKey: km.targetKey,
            storedLwSig: km.lightweightSig === currentLwSig ? km.lightweightSig : undefined,
            storedSidecarSig: km.sidecarSig ?? this.extractStoredSidecarSig(mappedRec.candidatesJson),
            appliedAutoNormalizeExact:
              typeof meta.appliedAutoNormalizeExact === 'boolean' ? meta.appliedAutoNormalizeExact : undefined,
            appliedTrackIds: extractAppliedTrackIds(meta),
          };
        }
      }
      return {
        existing: undefined,
        targetKey: u.releaseUnitKey,
        storedLwSig: undefined,
        storedSidecarSig: undefined,
        appliedAutoNormalizeExact: undefined,
        appliedTrackIds: new Set<string>(),
      };
    };

    const eligibleUnits = units.filter((u) => {
      if (u.kind === 'loose_singles') return false;
      if (input.trackIds && !u.tracks.some((t) => input.trackIds!.has(t.trackId))) return false;
      if (cursor && u.releaseUnitKey <= cursor) return false;
      const currentLwSig = this.computeLightweightUnitSignature(u);
      const { existing, targetKey, storedLwSig, storedSidecarSig, appliedAutoNormalizeExact, appliedTrackIds } =
        resolveExistingForSkeleton(u, currentLwSig);
      // P0-1: 无论增量还是全库核验，用户人工确认和独立本地版均神圣不可覆盖！
      if (existing && (existing.confirmedByUser || existing.state === 'independent_local')) return false;
      if (!onlyPending) return true;
      if (!existing) return true;
      // R6 #04: 分批到达/定向补查时，只要传入的授权曲目中存在尚未覆盖成员，不得因轻量签名相同而直接跳过！
      if (
        input.trackIds &&
        (existing.state === 'exact_edition' || existing.state === 'release_group' || existing.state === 'local_curated') &&
        u.tracks.some((t) => !t.isWholeDiscMaster && input.trackIds!.has(t.trackId) && !appliedTrackIds.has(t.trackId))
      ) {
        return true;
      }
      // 2B 策略新开启：此前在 2B 关闭时仅补空值落库的 exact_edition，开启 2B 后允许在增量中补做规范化
      if (autoNormalizeExact && existing.state === 'exact_edition' && appliedAutoNormalizeExact === false) return true;
      // 3.4: 缺轻量签名（旧版迁移记录）或轻量证据变化（含时长、条码、目录号、曲序、艺人、母带）均立即重新纳入复核
      if (!storedLwSig || storedLwSig !== currentLwSig) return true;
      // P1-C: 刚解除独立本地版（lastCheckedAt 被清空）时，立即在下一轮增量重查
      if (existing.lastCheckedAt === undefined) return true;
      // P1-C: 上游查询失败（503/限流/局部失败/鉴权）优先走 30 分钟短退避，绝不被 unmatched 24h 冷却遮蔽
      if (
        existing.lastQueryStatus === 'rate_limited' ||
        existing.lastQueryStatus === 'unavailable' ||
        existing.lastQueryStatus === 'partial_failed' ||
        existing.lastQueryStatus === 'auth_error'
      ) {
        if (now - existing.lastCheckedAt >= retryFailureCooldownMs) return true;
      } else if (existing.state === 'unmatched') {
        if (now - existing.lastCheckedAt >= unmatchedCooldownMs) return true;
      }
      if (probeSidecarsAsync) {
        sidecarCheckUnits.push({ unit: u, targetKey, ...(storedSidecarSig ? { storedSidecarSig } : {}) });
      }
      return false;
    });

    const filteredUnits = eligibleUnits.slice(0, maxReleases);
    let totalEligible = eligibleUnits.length;

    const myJobId = ++this.recognitionJobSeq;
    this.activeRecognitionJobId = myJobId;
    const ac = new AbortController();
    this.releaseRecognitionAbort = ac;
    const startedAt = Date.now();
    this.releaseRecognitionStatus = {
      state: 'running',
      onlyPending,
      ...(input.rootId ? { rootId: input.rootId } : {}),
      totalReleases: filteredUnits.length,
      totalEligibleReleases: totalEligible,
      // P1-B: 游标与剩余量随实际处理进度推进，启动即停止绝不越过未处理的 200 张！
      remainingReleases: totalEligible,
      ...(cursor && totalEligible > 0 ? { nextCursor: cursor } : {}),
      processedReleases: 0,
      exactEditionCount: 0,
      releaseGroupCount: 0,
      localCuratedCount: 0,
      conflictCount: 0,
      unmatchedCount: 0,
      skippedCount: 0,
      mappingPendingCount: 0,
      startedAt,
      updatedAt: startedAt,
    };

    const isJobAlive = (): boolean => !ac.signal.aborted && this.activeRecognitionJobId === myJobId;
    const lookupPort = customPort ?? this.createReleaseLookupPort((tid) => trackPathById.get(tid));

    const advanceSkeletonProgress = (
      skeletonKey: string,
      deltas: {
        exact?: number;
        group?: number;
        curated?: number;
        conflict?: number;
        unmatched?: number;
        skipped?: number;
        mappingPending?: number;
      },
      ts: number,
    ) => {
      if (!isJobAlive()) return;
      const st = this.releaseRecognitionStatus;
      const nextProcessed = st.processedReleases + 1;
      const nextRemaining = Math.max(0, totalEligible - nextProcessed);
      const nextStatus: LibraryGovernanceReleaseRecognitionJobStatus = {
        ...st,
        processedReleases: nextProcessed,
        remainingReleases: nextRemaining,
        exactEditionCount: st.exactEditionCount + (deltas.exact ?? 0),
        releaseGroupCount: st.releaseGroupCount + (deltas.group ?? 0),
        localCuratedCount: st.localCuratedCount + (deltas.curated ?? 0),
        conflictCount: st.conflictCount + (deltas.conflict ?? 0),
        unmatchedCount: st.unmatchedCount + (deltas.unmatched ?? 0),
        skippedCount: st.skippedCount + (deltas.skipped ?? 0),
        mappingPendingCount: (st.mappingPendingCount ?? 0) + (deltas.mappingPending ?? 0),
        updatedAt: ts,
      };
      // P1-2: 分页游标严格沿固定初始骨架键单调推进，绝不用水合后可能改名的 releaseUnitKey 回写游标！
      if (nextRemaining > 0) nextStatus.nextCursor = skeletonKey;
      else delete nextStatus.nextCursor;
      this.releaseRecognitionStatus = nextStatus;
    };

    let myPromise: Promise<void> | null = null;
    myPromise = (async () => {
      try {
        const workUnits: ReleaseUnitCandidate[] = [...filteredUnits];
        // P1-3: 异步有界轮转核验旁文件（.cue/.log）内容变化，移除 256 单元硬截断，并区分 NAS 短时不可读与真正变更
        if (probeSidecarsAsync && sidecarCheckUnits.length > 0 && workUnits.length < maxReleases) {
          const extraSidecarUnits: ReleaseUnitCandidate[] = [];
          const totalSidecarCandidates = sidecarCheckUnits.length;
          let probeSlice = sidecarCheckUnits;
          let nextRotationCursor: string | null = null;
          if (!input.trackIds && totalSidecarCandidates > maxSidecarProbes) {
            const savedCursor = this.store.getSetting('recognition_sidecar_probe_cursor') ?? '';
            let startIdx = savedCursor
              ? sidecarCheckUnits.findIndex((item) => item.unit.releaseUnitKey > savedCursor)
              : 0;
            if (startIdx < 0) startIdx = 0;
            probeSlice = [];
            for (let k = 0; k < maxSidecarProbes; k += 1) {
              probeSlice.push(sidecarCheckUnits[(startIdx + k) % totalSidecarCandidates]!);
            }
            const lastProbedKey = probeSlice[probeSlice.length - 1]!.unit.releaseUnitKey;
            nextRotationCursor =
              startIdx + maxSidecarProbes >= totalSidecarCandidates ? '' : lastProbedKey;
          }

          const CONCURRENCY = 4;
          for (let idx = 0; idx < probeSlice.length; idx += CONCURRENCY) {
            if (!isJobAlive()) break;
            if (idx > 0 && idx % 16 === 0) {
              await this.yieldToPlayback(() => !isJobAlive());
              if (!isJobAlive()) break;
              await new Promise<void>((r) => setImmediate(r));
            }
            const chunk = probeSlice.slice(idx, idx + CONCURRENCY);
            const checked = await Promise.all(
              chunk.map(async (entry) => {
                const existingRec = this.store.getReleaseRecognition(entry.targetKey);
                if (!existingRec || existingRec.confirmedByUser || existingRec.state === 'independent_local') {
                  return null;
                }
                const dKey = `${entry.unit.rootId}\0${entry.unit.relativeDir}`;
                const sDirs = this.collectUnitSidecarDirPaths(
                  entry.unit.rootId,
                  entry.unit.relativeDir,
                  dirFullPathByKey.get(dKey),
                  tracksByDirKey.get(dKey) ?? [],
                );
                const probed = await probeDirectorySidecarDigestAsync(sDirs);
                // NAS 短暂不可读时保留上一次有效记录，绝不把超时误判成删除或变化
                if (!probed.readable) return null;
                const storedSidecarSig = entry.storedSidecarSig ?? this.extractStoredSidecarSig(existingRec.candidatesJson);
                return storedSidecarSig !== probed.digest ? entry.unit : null;
              }),
            );
            for (const changedUnit of checked) {
              if (changedUnit) extraSidecarUnits.push(changedUnit);
            }
          }
          if (nextRotationCursor !== null && isJobAlive()) {
            this.store.setSetting('recognition_sidecar_probe_cursor', nextRotationCursor);
          }
          if (extraSidecarUnits.length > 0 && isJobAlive()) {
            const merged = [...eligibleUnits, ...extraSidecarUnits].sort((a, b) =>
              a.releaseUnitKey.localeCompare(b.releaseUnitKey),
            );
            totalEligible = merged.length;
            workUnits.length = 0;
            workUnits.push(...merged.slice(0, maxReleases));
            this.releaseRecognitionStatus = {
              ...this.releaseRecognitionStatus,
              totalReleases: workUnits.length,
              totalEligibleReleases: totalEligible,
              remainingReleases: totalEligible,
              updatedAt: Date.now(),
            };
          }
        }

        const processedTargetKeysInRun = new Set<string>();
        const overrideTrackIds = new Set<string>();
        for (const list of tracksByDirKey.values()) {
          for (const tr of list) {
            if (tr.hasOverride) overrideTrackIds.add(tr.trackId);
          }
        }

        for (const skeleton of workUnits) {
          if (!isJobAlive()) break;
          await this.yieldToPlayback(() => !isJobAlive());
          if (!isJobAlive()) break;

          const dirKey = `${skeleton.rootId}\0${skeleton.relativeDir}`;
          const dirTracks = tracksByDirKey.get(dirKey) ?? [];
          const dirFullPath = dirFullPathByKey.get(dirKey);
          const sidecarDirs = this.collectUnitSidecarDirPaths(
            skeleton.rootId,
            skeleton.relativeDir,
            dirFullPath,
            dirTracks,
          );
          const [primaryHydrated, sidecarProbe] = await Promise.all([
            this.hydrateReleaseUnitAsync(skeleton, dirFullPath, dirTracks),
            probeDirectorySidecarDigestAsync(sidecarDirs),
          ]);
          const preQuerySidecarSig = sidecarProbe.readable ? sidecarProbe.digest : 'sc0';
          const mapping = this.lastHydrationMappingBySkeleton.get(skeleton.releaseUnitKey);
          this.lastHydrationMappingBySkeleton.delete(skeleton.releaseUnitKey);
          if (!isJobAlive()) break;

          const preQueryLightweightSig = this.computeLightweightUnitSignature(skeleton);
          const skeletonMemberHash = mapping?.memberHash ?? this.computeMemberIdsHash(skeleton.tracks.map((t) => t.trackId));

          // P1-2: 无法唯一映射成员时标为「分组待核（mapping_pending）」，严禁盲取 hydratedUnits[0] 或自动写入！
          if (
            mapping?.kind === 'mapping_pending' ||
            primaryHydrated.structuralWarnings?.includes('member_mapping_pending')
          ) {
            const checkedAt = Date.now();
            const existingRec = this.store.getReleaseRecognition(skeleton.releaseUnitKey);
            if (!existingRec || (!existingRec.confirmedByUser && existingRec.state !== 'independent_local')) {
              this.store.runInTransaction(() => {
                this.store.upsertReleaseRecognition({
                  releaseUnitKey: skeleton.releaseUnitKey,
                  rootId: skeleton.rootId,
                  relativeDir: skeleton.relativeDir,
                  displayTitle: skeleton.displayTitle,
                  displayArtist: skeleton.displayArtist,
                  state: 'conflict_pending',
                  evidenceFingerprint: primaryHydrated.evidence.evidenceFingerprint || skeletonMemberHash,
                  confidence: 0,
                  candidatesJson: JSON.stringify({
                    candidates: [],
                    conflictReasons: [
                      'member_mapping_pending',
                      ...(mapping?.missingTrackIds?.length ? [`unmapped_tracks:${mapping.missingTrackIds.length}`] : []),
                    ],
                    localDisplayTitle: skeleton.displayTitle,
                    localDisplayArtist: skeleton.displayArtist,
                    lightweightSig: preQueryLightweightSig,
                    sidecarSig: preQuerySidecarSig,
                    mappingAudit: {
                      kind: 'mapping_pending',
                      sourceSkeletonKeys: [skeleton.releaseUnitKey],
                      memberCount: skeleton.tracks.length,
                    },
                  }),
                  confirmedByUser: false,
                  lastQueryStatus: 'ok',
                  lastCheckedAt: checkedAt,
                  updatedAt: checkedAt,
                });
                this.store.upsertRecognitionKeyMapping({
                  skeletonKey: skeleton.releaseUnitKey,
                  targetKey: skeleton.releaseUnitKey,
                  rootId: skeleton.rootId,
                  relativeDir: skeleton.relativeDir,
                  memberHash: skeletonMemberHash,
                  lightweightSig: preQueryLightweightSig,
                  sidecarSig: preQuerySidecarSig,
                  mappingKind: 'mapping_pending',
                  updatedAt: checkedAt,
                });
              });
            }
            advanceSkeletonProgress(skeleton.releaseUnitKey, { conflict: 1, mappingPending: 1 }, checkedAt);
            continue;
          }

          const targetUnits = mapping?.targets && mapping.targets.length > 0 ? mapping.targets : [primaryHydrated];
          let skeletonCounted = false;

          for (const unit of targetUnits) {
            if (!isJobAlive()) break;

            // P1-2: 多初始骨架合并到同一最终发行单元（如 Maroon 5 18+2 → 19）时，本轮内去重并登记映射，防止重复查与复跑重复
            if (processedTargetKeysInRun.has(unit.releaseUnitKey)) {
              const nowTs = Date.now();
              this.store.runInTransaction(() => {
                this.store.upsertRecognitionKeyMapping({
                  skeletonKey: skeleton.releaseUnitKey,
                  targetKey: unit.releaseUnitKey,
                  rootId: skeleton.rootId,
                  relativeDir: skeleton.relativeDir,
                  memberHash: skeletonMemberHash,
                  lightweightSig: preQueryLightweightSig,
                  sidecarSig: preQuerySidecarSig,
                  mappingKind: mapping?.kind ?? 'merged',
                  updatedAt: nowTs,
                });
                const existingTarget = this.store.getReleaseRecognition(unit.releaseUnitKey);
                if (existingTarget) {
                  const meta = this.parseCandidatesMeta(existingTarget.candidatesJson);
                  const prevAudit = (meta.mappingAudit as { kind?: string; sourceSkeletonKeys?: string[]; memberCount?: number } | undefined) ?? {};
                  const sourceKeys = [...new Set([...(prevAudit.sourceSkeletonKeys ?? []), skeleton.releaseUnitKey])];
                  this.store.upsertReleaseRecognition({
                    ...existingTarget,
                    candidatesJson: JSON.stringify({
                      ...meta,
                      mappingAudit: {
                        kind: 'merged',
                        sourceSkeletonKeys: sourceKeys,
                        memberCount: unit.tracks.length,
                      },
                    }),
                  });
                }
              });
              continue;
            }
            processedTargetKeysInRun.add(unit.releaseUnitKey);

            // 跨页合并目标去重：仅增量模式下，若另一骨架在先前页已将同一目标单元以完全相同指纹核验过，直接登记映射避免重复查询
            if (onlyPending && unit.releaseUnitKey !== skeleton.releaseUnitKey) {
              const existingTarget = this.store.getReleaseRecognition(unit.releaseUnitKey);
              if (existingTarget && existingTarget.evidenceFingerprint === unit.evidence.evidenceFingerprint) {
                const existingMeta = this.parseCandidatesMeta(existingTarget.candidatesJson);
                const existingSidecar = this.extractStoredSidecarSig(existingTarget.candidatesJson);
                const existingApplied2B =
                  typeof existingMeta.appliedAutoNormalizeExact === 'boolean'
                    ? existingMeta.appliedAutoNormalizeExact
                    : undefined;
                const policyMatches =
                  existingTarget.state !== 'exact_edition' ||
                  !this.isAutoNormalizeExactEnabled() ||
                  existingApplied2B === true;
                if (
                  existingTarget.lastCheckedAt !== undefined &&
                  existingSidecar === preQuerySidecarSig &&
                  policyMatches
                ) {
                  const nowTs = Date.now();
                  this.store.runInTransaction(() => {
                    this.store.upsertRecognitionKeyMapping({
                      skeletonKey: skeleton.releaseUnitKey,
                      targetKey: unit.releaseUnitKey,
                      rootId: skeleton.rootId,
                      relativeDir: skeleton.relativeDir,
                      memberHash: skeletonMemberHash,
                      lightweightSig: preQueryLightweightSig,
                      sidecarSig: preQuerySidecarSig,
                      mappingKind: mapping?.kind ?? 'merged',
                      updatedAt: nowTs,
                    });
                  });
                  continue;
                }
              }
            }

            // 运行中联网许可复核：默认外网模式下如中途撤回许可，立刻停止派发新请求并保留断点
            if (usesDefaultOnlinePort && !this.isRecognitionOnlineAllowed()) {
              ac.abort();
              break;
            }

            if (this.activeRecognitionJobId === myJobId) {
              this.releaseRecognitionStatus = {
                ...this.releaseRecognitionStatus,
                currentRelease: `${unit.displayArtist} · ${unit.displayTitle}`,
                updatedAt: Date.now(),
              };
            }

            const unitEpochBefore = this.recognitionUnitMutationEpoch.get(unit.releaseUnitKey) ?? 0;
            const skEpochBefore = this.recognitionUnitMutationEpoch.get(skeleton.releaseUnitKey) ?? 0;
            const preQueryFingerprint = unit.evidence.evidenceFingerprint;

            // Persist read-only hard evidence snapshot
            this.store.upsertReleaseEvidence({
              releaseUnitKey: unit.releaseUnitKey,
              rootId: unit.rootId,
              relativeDir: unit.relativeDir,
              evidenceFingerprint: preQueryFingerprint,
              ...(unit.evidence.discIds[0]?.musicBrainzDiscId ? { tocDiscId: unit.evidence.discIds[0].musicBrainzDiscId } : {}),
              ...(unit.evidence.discIds[0]?.cddbDiscId ? { cddbDiscId: unit.evidence.discIds[0].cddbDiscId } : {}),
              ...(unit.evidence.barcodes[0] ? { barcode: unit.evidence.barcodes[0] } : {}),
              ...(unit.evidence.catalogNumbers[0] ? { catalogNumber: unit.evidence.catalogNumbers[0] } : {}),
              ...(unit.evidence.labels[0] ? { label: unit.evidence.labels[0] } : {}),
              ...(unit.evidence.musicBrainzAlbumId ? { mbAlbumId: unit.evidence.musicBrainzAlbumId } : {}),
              payloadJson: JSON.stringify(unit.evidence),
              updatedAt: Date.now(),
            });

            const suppressions = this.store.getSuppressionKeySet();
            const outcome = await recognizeReleaseUnit(unit, lookupPort, {
              signal: ac.signal,
              suppressions,
              allowWeakCnFallback: true,
              autoNormalizeExact,
            });
            const liveHealth = lookupPort.getSourceHealth?.();
            if (liveHealth) this.lastSourceHealth = liveHealth;
            if (!isJobAlive()) break;
            // R6 #05: 联网许可在查询完成瞬间或详情返回时被撤回，立刻中止且绝不把晚到自动结果写入治理库！
            if (usesDefaultOnlinePort && !this.isRecognitionOnlineAllowed()) {
              ac.abort();
              break;
            }

            // P0-B: 在途竞态保护 —— 若请求发出期间该单元被用户撤销、确认或标记为独立本地版，立即丢弃迟到响应！
            if (
              (this.recognitionUnitMutationEpoch.get(unit.releaseUnitKey) ?? 0) !== unitEpochBefore ||
              (this.recognitionUnitMutationEpoch.get(skeleton.releaseUnitKey) ?? 0) !== skEpochBefore
            ) {
              if (!skeletonCounted) {
                advanceSkeletonProgress(skeleton.releaseUnitKey, { skipped: 1 }, Date.now());
                skeletonCounted = true;
              }
              continue;
            }

            // P0-C & P0-3 & P1-1: 在途证据/隐藏关系漂移保护（fail-closed）
            const liveUnitAfterQuery = await this.rehydrateUnitAsyncForDriftCheck(
              unit.releaseUnitKey,
              unit.rootId,
              unit.relativeDir,
            );
            const liveSuppressedAfterQuery = this.store.getSuppressedTrackIds();
            const anyMemberSuppressed = unit.tracks.some((t) => liveSuppressedAfterQuery.has(t.trackId));
            if (
              anyMemberSuppressed ||
              !liveUnitAfterQuery ||
              liveUnitAfterQuery.evidence.evidenceFingerprint !== preQueryFingerprint
            ) {
              if (!skeletonCounted) {
                advanceSkeletonProgress(skeleton.releaseUnitKey, { skipped: 1 }, Date.now());
                skeletonCounted = true;
              }
              continue;
            }

            // P0-1 + P0-B: 二次复核实时状态与实时抑制表（防撤销/确认/独立版并发覆写）
            const latestExisting = this.store.getReleaseRecognition(unit.releaseUnitKey);
            const liveSuppressions = this.store.getSuppressionKeySet();
            const selectedSuppressed = Boolean(
              outcome.selected &&
                liveSuppressions.has(
                  buildSuppressionKey({
                    scope: 'release',
                    targetId: unit.releaseUnitKey,
                    kind: 'recognition',
                    valueKey: `${outcome.selected.source}:${outcome.selected.externalReleaseId}`,
                  }),
                ),
            );
            if (
              selectedSuppressed ||
              (latestExisting && (latestExisting.confirmedByUser || latestExisting.state === 'independent_local'))
            ) {
              if (!skeletonCounted) {
                advanceSkeletonProgress(skeleton.releaseUnitKey, { skipped: 1 }, Date.now());
                skeletonCounted = true;
              }
              continue;
            }

            const checkedAt = Date.now();
            const localEditionLabel = unit.tracks.find((t) => t.existingEditionLabel)?.existingEditionLabel ?? undefined;
            const queryStatus =
              outcome.lookupStatus ??
              (outcome.partialFailure ? 'partial_failed' : outcome.state === 'unmatched' ? 'not_found' : 'ok');

            // P0-1 & P0-3: 重查返空或上游失败时，保留既有批次与旧候选，但绝不用新证据指纹覆盖旧指纹
            if (
              outcome.state === 'unmatched' &&
              latestExisting &&
              (latestExisting.batchId || latestExisting.state !== 'unmatched')
            ) {
              if (!isJobAlive()) break;
              this.store.upsertReleaseRecognition({
                ...latestExisting,
                lastQueryStatus: queryStatus,
                lastCheckedAt: checkedAt,
                updatedAt: checkedAt,
              });
              if (!skeletonCounted) {
                advanceSkeletonProgress(skeleton.releaseUnitKey, { skipped: 1 }, checkedAt);
                skeletonCounted = true;
              }
              continue;
            }

            const liveAutoNormalizeExact = this.isAutoNormalizeExactEnabled();
            const fullUnitProposals =
              outcome.selected && liveAutoNormalizeExact !== autoNormalizeExact
                ? buildFieldPatchesFromRecognition(unit, outcome.selected, outcome.state, liveSuppressions, {
                    autoNormalizeExact: liveAutoNormalizeExact,
                  })
                : outcome.trackProposals;

            const prevMetaForDedup = this.parseCandidatesMeta(latestExisting?.candidatesJson);
            const prevApplied2B =
              typeof prevMetaForDedup.appliedAutoNormalizeExact === 'boolean'
                ? prevMetaForDedup.appliedAutoNormalizeExact
                : undefined;
            const prevAppliedTrackIds = new Set<string>(
              Array.isArray(prevMetaForDedup.appliedTrackIds)
                ? (prevMetaForDedup.appliedTrackIds as unknown[]).filter(
                    (x): x is string => typeof x === 'string' && x.length > 0,
                  )
                : [],
            );

            let abortedForSuppressed = false;
            this.store.runInTransaction(() => {
              if (!isJobAlive()) return;
              if (usesDefaultOnlinePort && !this.isRecognitionOnlineAllowed()) {
                ac.abort();
                return;
              }
              if ((this.recognitionUnitMutationEpoch.get(unit.releaseUnitKey) ?? 0) !== unitEpochBefore) return;
              // P1-1 + R5 + R6 事务内最终复核隐藏/镜像集合及最新 2B 策略开关
              const txSuppressed = this.store.getSuppressedTrackIds();
              const txMirrors = this.store.getExcludedMirrorTrackIds();
              const txAutoNormalizeExact = this.isAutoNormalizeExactEnabled();
              const txAllProposals =
                outcome.selected && txAutoNormalizeExact !== liveAutoNormalizeExact
                  ? buildFieldPatchesFromRecognition(unit, outcome.selected, outcome.state, liveSuppressions, {
                      autoNormalizeExact: txAutoNormalizeExact,
                    })
                  : fullUnitProposals;
              const txScopedProposals = input.trackIds
                ? txAllProposals.filter((p) => input.trackIds!.has(p.trackId))
                : txAllProposals;
              if (
                unit.tracks.some((t) => txSuppressed.has(t.trackId) || txMirrors.has(t.trackId)) ||
                txScopedProposals.some((p) => txSuppressed.has(p.trackId) || txMirrors.has(p.trackId))
              ) {
                abortedForSuppressed = true;
                return;
              }

              const buildSafePatchesFor = (
                sourceProposals: typeof txAllProposals,
                overlayMap: ReadonlyMap<string, TrackGovernanceOverlayRecord>,
              ) =>
                sourceProposals
                  .filter((p) => {
                    if (txSuppressed.has(p.trackId) || txMirrors.has(p.trackId) || overrideTrackIds.has(p.trackId)) {
                      return false;
                    }
                    const cur = overlayMap.get(p.trackId);
                    if (cur?.role === 'whole_disc_master' || cur?.role === 'sacd_iso_master') return false;
                    if (cur && /manual|user[-_]|locked|hand-edit|confirmed:|人工|手动/iu.test(cur.ruleSource)) {
                      return false;
                    }
                    return true;
                  })
                  .map((p) => {
                    const cur = overlayMap.get(p.trackId);
                    const lockedFields = this.store.getManualLockedFields(p.trackId);
                    // 未知/迁移旧来源（如 legacy.v1）采用白名单保护：严禁覆盖其已有非空字段
                    const canOverwriteExistingOverlay = !cur || this.isKnownAutoGovernanceRuleSource(cur.ruleSource);
                    const patch: {
                      trackId: string;
                      role?: LibraryGovernanceTrackRole;
                      title?: string;
                      artist?: string;
                      album?: string;
                      year?: number;
                      editionLabel?: string;
                      confidence: number;
                      ruleSource: string;
                    } = {
                      trackId: p.trackId,
                      ...(cur ? {} : { role: 'playable_track' as const }),
                      confidence: outcome.confidence,
                      ruleSource: p.source,
                    };
                    let changed = false;
                    if (
                      typeof p.fields.title === 'string' &&
                      !lockedFields.has('title') &&
                      p.fields.title !== cur?.title &&
                      (!cur?.title || canOverwriteExistingOverlay)
                    ) {
                      patch.title = p.fields.title;
                      changed = true;
                    }
                    if (
                      typeof p.fields.artist === 'string' &&
                      !lockedFields.has('artist') &&
                      p.fields.artist !== cur?.artist &&
                      (!cur?.artist || canOverwriteExistingOverlay)
                    ) {
                      patch.artist = p.fields.artist;
                      changed = true;
                    }
                    if (
                      typeof p.fields.album === 'string' &&
                      !lockedFields.has('album') &&
                      p.fields.album !== cur?.album &&
                      (!cur?.album || canOverwriteExistingOverlay)
                    ) {
                      patch.album = p.fields.album;
                      changed = true;
                    }
                    if (typeof p.fields.year === 'number' && !lockedFields.has('year') && cur?.year === undefined) {
                      patch.year = p.fields.year;
                      changed = true;
                    }
                    const canWriteEdition =
                      typeof p.fields.editionLabel === 'string' &&
                      !lockedFields.has('editionLabel') &&
                      p.fields.editionLabel !== cur?.editionLabel &&
                      (!cur?.editionLabel || (txAutoNormalizeExact && outcome.state === 'exact_edition' && canOverwriteExistingOverlay));
                    if (canWriteEdition) {
                      patch.editionLabel = p.fields.editionLabel as string;
                      changed = true;
                    }
                    return changed ? patch : null;
                  })
                  .filter((p): p is NonNullable<typeof p> => p !== null);

              const applicableState =
                outcome.state === 'exact_edition' || outcome.state === 'release_group' || outcome.state === 'local_curated';
              const sameCandidateIdentity =
                Boolean(latestExisting?.batchId) &&
                latestExisting?.primarySource === outcome.selected?.source &&
                latestExisting?.externalReleaseId === outcome.selected?.externalReleaseId &&
                latestExisting?.state === outcome.state;

              let batchId: string | undefined = latestExisting?.batchId;
              let appliedBatchIds = latestExisting ? this.extractAppliedBatchIds(latestExisting) : [];
              const nextAppliedTrackIds = new Set<string>(sameCandidateIdentity ? prevAppliedTrackIds : []);
              let nextApplied2B = txAutoNormalizeExact;

              if (applicableState) {
                if (sameCandidateIdentity && input.trackIds) {
                  // R6 #04: 同候选定向补齐（如先 3 首再补第 4 首、先关 2B 再开并补第 4 首、或先四后一/部分重查）：
                  // 严禁撤掉范围外已落库的同候选批次！改为对本次授权曲目增量追加批次并合并 appliedBatchIds 与 appliedTrackIds。
                  const scopedOverlays = this.store.getAllOverlays(new Set(txScopedProposals.map((p) => p.trackId)));
                  const additivePatches = buildSafePatchesFor(txScopedProposals, scopedOverlays);
                  if (additivePatches.length > 0) {
                    const receipt = this.store.applyOverlayBatch({
                      action: 'release-recognition',
                      title: `发行识别 · ${unit.displayTitle} (${outcome.selected?.source ?? outcome.method})`,
                      patches: additivePatches,
                    });
                    batchId = receipt.batchId;
                    appliedBatchIds = [...appliedBatchIds, receipt.batchId];
                  }
                  for (const p of txScopedProposals) nextAppliedTrackIds.add(p.trackId);
                  for (const t of unit.tracks) {
                    if (!t.isWholeDiscMaster && input.trackIds.has(t.trackId)) nextAppliedTrackIds.add(t.trackId);
                  }
                  // 若此前有旧成员在 2B=false 下写入，而本次仅补写了子集，保留 appliedAutoNormalizeExact=false 以允许后续整库增量补规范旧成员
                  const allNonMastersCovered = unit.tracks
                    .filter((t) => !t.isWholeDiscMaster)
                    .every((t) => input.trackIds!.has(t.trackId));
                  if (prevApplied2B === false && txAutoNormalizeExact && !allNonMastersCovered) {
                    nextApplied2B = false;
                  }
                } else {
                  // 整张识别或更换实体版次：
                  // 若为定向范围但发生换版，必须在同一事务中覆盖（本次授权曲目 ∪ 此前已由本识别单元治理的成员），绝不把其余成员半路撤空！
                  const targetScopeSet = input.trackIds
                    ? new Set<string>([...input.trackIds, ...prevAppliedTrackIds])
                    : null;
                  const targetProposals = targetScopeSet
                    ? txAllProposals.filter((p) => targetScopeSet.has(p.trackId))
                    : txAllProposals;
                  const existingOverlays = this.store.getAllOverlays(new Set(targetProposals.map((p) => p.trackId)));
                  const candidatePatches = buildSafePatchesFor(targetProposals, existingOverlays);
                  const alreadySatisfied =
                    sameCandidateIdentity &&
                    (candidatePatches.length === 0 || (prevApplied2B === txAutoNormalizeExact && onlyPending));

                  if (!alreadySatisfied && candidatePatches.length > 0) {
                    if (latestExisting && appliedBatchIds.length > 0) {
                      this.undoAllAppliedBatches(latestExisting);
                      batchId = undefined;
                      appliedBatchIds = [];
                      nextAppliedTrackIds.clear();
                    }
                    const freshOverlaysAfterUndo = this.store.getAllOverlays(
                      new Set(targetProposals.map((p) => p.trackId)),
                    );
                    const patches = buildSafePatchesFor(targetProposals, freshOverlaysAfterUndo);
                    if (patches.length > 0) {
                      const receipt = this.store.applyOverlayBatch({
                        action: 'release-recognition',
                        title: `发行识别 · ${unit.displayTitle} (${outcome.selected?.source ?? outcome.method})`,
                        patches,
                      });
                      batchId = receipt.batchId;
                      appliedBatchIds = [receipt.batchId];
                    }
                  }
                  for (const p of targetProposals) nextAppliedTrackIds.add(p.trackId);
                  if (!targetScopeSet) {
                    for (const t of unit.tracks) {
                      if (!t.isWholeDiscMaster) nextAppliedTrackIds.add(t.trackId);
                    }
                  } else {
                    for (const t of unit.tracks) {
                      if (!t.isWholeDiscMaster && targetScopeSet.has(t.trackId)) nextAppliedTrackIds.add(t.trackId);
                    }
                  }
                }
              }

              const prevMeta = this.parseCandidatesMeta(latestExisting?.candidatesJson);
              const localDisplayTitle =
                typeof prevMeta.localDisplayTitle === 'string' && prevMeta.localDisplayTitle
                  ? prevMeta.localDisplayTitle
                  : unit.displayTitle;
              const localDisplayArtist =
                typeof prevMeta.localDisplayArtist === 'string' && prevMeta.localDisplayArtist
                  ? prevMeta.localDisplayArtist
                  : unit.displayArtist;
              const existingMappedSources = Array.isArray(
                (prevMeta.mappingAudit as { sourceSkeletonKeys?: unknown } | undefined)?.sourceSkeletonKeys,
              )
                ? ((prevMeta.mappingAudit as { sourceSkeletonKeys: string[] }).sourceSkeletonKeys)
                : [];
              const mergedSourceKeys = [...new Set([...existingMappedSources, skeleton.releaseUnitKey])];
              const effectiveMappingKind =
                mapping?.kind ?? (unit.releaseUnitKey === skeleton.releaseUnitKey ? 'exact' : 'rekeyed');

              this.store.upsertReleaseRecognition({
                releaseUnitKey: unit.releaseUnitKey,
                rootId: unit.rootId,
                relativeDir: unit.relativeDir,
                displayTitle: unit.displayTitle,
                displayArtist: unit.displayArtist,
                state: outcome.state,
                evidenceFingerprint: preQueryFingerprint,
                ...(outcome.selected?.source ? { primarySource: outcome.selected.source } : {}),
                ...(outcome.selected?.externalReleaseId ? { externalReleaseId: outcome.selected.externalReleaseId } : {}),
                ...(outcome.groupId ? { externalGroupId: outcome.groupId } : {}),
                confidence: outcome.confidence,
                ...(outcome.selected ? { matchedPayloadJson: JSON.stringify(this.toContractCandidate(outcome.selected)) } : {}),
                candidatesJson: JSON.stringify({
                  candidates: outcome.candidates.map((c) => this.toContractCandidate(c)),
                  candidatesEvidenceFingerprint: preQueryFingerprint,
                  conflictReasons: [
                    ...outcome.conflictReasons,
                    ...(unit.structuralWarnings ?? []),
                  ],
                  ...(unit.year !== undefined ? { localYear: unit.year } : {}),
                  ...(localEditionLabel ? { localEditionLabel } : {}),
                  localDisplayTitle,
                  localDisplayArtist,
                  lightweightSig: preQueryLightweightSig,
                  sidecarSig: preQuerySidecarSig,
                  appliedAutoNormalizeExact: nextApplied2B,
                  ...(nextAppliedTrackIds.size > 0 ? { appliedTrackIds: [...nextAppliedTrackIds].sort() } : {}),
                  mappingAudit: {
                    kind: effectiveMappingKind,
                    sourceSkeletonKeys: mergedSourceKeys,
                    memberCount: unit.tracks.length,
                  },
                  ...(appliedBatchIds.length > 0 ? { appliedBatchIds } : {}),
                }),
                ...(batchId ? { batchId } : {}),
                confirmedByUser: false,
                lastQueryStatus: queryStatus,
                lastCheckedAt: checkedAt,
                updatedAt: checkedAt,
              });

              this.store.upsertRecognitionKeyMapping({
                skeletonKey: skeleton.releaseUnitKey,
                targetKey: unit.releaseUnitKey,
                rootId: skeleton.rootId,
                relativeDir: skeleton.relativeDir,
                memberHash: skeletonMemberHash,
                lightweightSig: preQueryLightweightSig,
                sidecarSig: preQuerySidecarSig,
                mappingKind: effectiveMappingKind,
                updatedAt: checkedAt,
              });
            });

            if (abortedForSuppressed) {
              if (!skeletonCounted) {
                advanceSkeletonProgress(skeleton.releaseUnitKey, { skipped: 1 }, checkedAt);
                skeletonCounted = true;
              }
              continue;
            }

            if (!skeletonCounted) {
              advanceSkeletonProgress(
                skeleton.releaseUnitKey,
                {
                  exact: outcome.state === 'exact_edition' ? 1 : 0,
                  group: outcome.state === 'release_group' ? 1 : 0,
                  curated: outcome.state === 'local_curated' ? 1 : 0,
                  conflict: outcome.state === 'conflict_pending' ? 1 : 0,
                  unmatched: outcome.state === 'unmatched' ? 1 : 0,
                  skipped: outcome.state === 'independent_local' ? 1 : 0,
                },
                checkedAt,
              );
              skeletonCounted = true;
            }
          }

          // 若整个骨架被合并去重掉（已在同轮由另一骨架处理过），同样稳定推进本骨架进度与游标
          if (!skeletonCounted && isJobAlive()) {
            advanceSkeletonProgress(skeleton.releaseUnitKey, { skipped: 1 }, Date.now());
          }
        }

        if (this.activeRecognitionJobId === myJobId) {
          this.releaseRecognitionStatus = {
            ...this.releaseRecognitionStatus,
            state: ac.signal.aborted ? 'stopped' : 'completed',
            updatedAt: Date.now(),
          };
          // 6.1: 仅失效健康快照；识别目录缓存由 collectionFileStamp + overlay/duration/bindings 修订精确守护，续批无需重扫 15 万首
          this.cachedSnapshot = null;
          this.onGovernanceMutated?.();
        }
      } catch (err) {
        if (this.activeRecognitionJobId === myJobId) {
          this.releaseRecognitionStatus = {
            ...this.releaseRecognitionStatus,
            state: ac.signal.aborted ? 'stopped' : 'error',
            error: err instanceof Error ? err.message : String(err),
            updatedAt: Date.now(),
          };
        }
      } finally {
        if (this.releaseRecognitionPromise === myPromise) {
          this.releaseRecognitionPromise = null;
        }
        if (this.releaseRecognitionAbort === ac) {
          this.releaseRecognitionAbort = null;
        }
        if (this.activeRecognitionJobId === myJobId) {
          this.activeRecognitionJobId = 0;
        }
      }
    })();

    this.releaseRecognitionPromise = myPromise;
    return this.getReleaseRecognitionStatus();
  }

  /** 供 1A 后台统一调度器等待当前发行识别微批自然结束并获取最新状态。 */
  async waitForReleaseRecognitionJob(): Promise<LibraryGovernanceReleaseRecognitionJobStatus> {
    if (this.releaseRecognitionPromise) {
      await this.releaseRecognitionPromise;
    }
    return this.getReleaseRecognitionStatus();
  }

  getRecognitionBackfillCursor(): string {
    return this.store.getSetting('recognition_backfill_cursor') ?? '';
  }

  setRecognitionBackfillCursor(cursor: string): void {
    this.store.setSetting('recognition_backfill_cursor', cursor.trim());
  }

  getAutoPipelineUserPaused(): boolean {
    return this.store.getSetting('auto_pipeline_user_paused') === '1';
  }

  setAutoPipelineUserPaused(paused: boolean): void {
    this.store.setSetting('auto_pipeline_user_paused', paused ? '1' : '0');
  }

  resolveReleaseConflict(input: {
    releaseUnitKey: string;
    action: 'confirm_candidate' | 'mark_independent' | 'unmark_independent' | 'revert';
    candidateSource?: 'musicbrainz' | 'discogs' | 'acoustid' | 'netease' | 'itunes';
    externalReleaseId?: string;
    confirmMode?: 'borrow_metadata' | 'confirm_edition' | 'mark_edition_only';
    applyFields?: readonly ('title' | 'artist' | 'album' | 'year' | 'editionLabel')[];
    onlyFillMissing?: boolean;
    keepOpenForVerification?: boolean;
    expectedState?: LibraryGovernanceReleaseRecognitionState;
    expectedUpdatedAt?: number;
    expectedVersion?: number;
  }): {
    releaseUnitKey: string;
    state: LibraryGovernanceReleaseRecognitionState;
    affectedCount: number;
    preservedConflictCount?: number;
    batchId?: string;
  } {
    const existing = this.store.getReleaseRecognition(input.releaseUnitKey);
    if (!existing) {
      throw new Error(`未找到发行识别记录：${input.releaseUnitKey}`);
    }

    // P1-4 + R5: 预期状态、时间戳与单调递增版本守卫（防止同毫秒陈旧/重放请求破坏最新确认与批次链）
    if (input.expectedState && existing.state !== input.expectedState) {
      throw new Error(`该专辑当前状态已变为「${existing.state}」，已拒绝过期操作，请刷新后重试。`);
    }
    if (input.expectedUpdatedAt !== undefined && existing.updatedAt !== input.expectedUpdatedAt) {
      throw new Error('该专辑识别记录已被更新，已拒绝过期操作，请刷新后重试。');
    }
    if (
      input.expectedVersion !== undefined &&
      existing.recordVersion !== undefined &&
      existing.recordVersion !== input.expectedVersion
    ) {
      throw new Error('该专辑识别记录版本已更新，已拒绝过期操作，请刷新后重试。');
    }

    const independentKey = buildSuppressionKey({
      scope: 'release',
      targetId: input.releaseUnitKey,
      kind: 'recognition',
      valueKey: 'independent_local',
    });

    const parsedMeta = this.parseCandidatesMeta(existing.candidatesJson);
    const rebuildLocalDisplay = (): { title: string; artist: string } => {
      const liveAfter = this.rehydrateUnitSyncForDriftCheck(
        existing.releaseUnitKey,
        existing.rootId,
        existing.relativeDir,
      );
      if (liveAfter) {
        return { title: liveAfter.displayTitle, artist: liveAfter.displayArtist };
      }
      const fallbackTitle =
        typeof parsedMeta.localDisplayTitle === 'string' && parsedMeta.localDisplayTitle
          ? parsedMeta.localDisplayTitle
          : existing.displayTitle;
      const fallbackArtist =
        typeof parsedMeta.localDisplayArtist === 'string' && parsedMeta.localDisplayArtist
          ? parsedMeta.localDisplayArtist
          : existing.displayArtist;
      return { title: fallbackTitle, artist: fallbackArtist };
    };
    const stripAppliedBatchIdsJson = (): string | undefined => {
      if (!existing.candidatesJson) return undefined;
      const next = { ...parsedMeta };
      delete next.appliedBatchIds;
      delete next.borrowedBatches;
      return JSON.stringify(next);
    };

    if (input.action === 'unmark_independent') {
      // P1-4: 仅允许从 independent_local 状态解除！迟到或重放的解除请求严禁清掉已确认批次引用！
      if (existing.state !== 'independent_local') {
        throw new Error('当前专辑不处于独立本地版状态，已忽略过期解除请求并完整保留现有确认批次。');
      }
      this.recognitionUnitMutationEpoch.set(
        input.releaseUnitKey,
        (this.recognitionUnitMutationEpoch.get(input.releaseUnitKey) ?? 0) + 1,
      );
      this.store.runInTransaction(() => {
        this.store.removeSuppression(independentKey);
        const restored = rebuildLocalDisplay();
        const nextCandJson = stripAppliedBatchIdsJson();
        // P1-C: 显式清空 lastCheckedAt 与 lastQueryStatus，保证下一轮增量立即重新纳入核验
        this.store.upsertReleaseRecognition({
          releaseUnitKey: existing.releaseUnitKey,
          rootId: existing.rootId,
          relativeDir: existing.relativeDir,
          displayTitle: restored.title,
          displayArtist: restored.artist,
          state: 'unmatched',
          evidenceFingerprint: existing.evidenceFingerprint,
          confidence: 0,
          ...(nextCandJson ? { candidatesJson: nextCandJson } : {}),
          confirmedByUser: false,
          updatedAt: Date.now(),
        });
      });
      this.invalidate();
      this.onGovernanceMutated?.();
      return { releaseUnitKey: input.releaseUnitKey, state: 'unmatched', affectedCount: 0 };
    }

    // P0-B: 每次有效人工操作立即推进该单元变更代次，任何在途查询返回时都会被拦截丢弃
    this.recognitionUnitMutationEpoch.set(
      input.releaseUnitKey,
      (this.recognitionUnitMutationEpoch.get(input.releaseUnitKey) ?? 0) + 1,
    );

    if (input.action === 'mark_independent') {
      let revertedCount = 0;
      let preservedConflictCount = 0;
      this.store.runInTransaction(() => {
        const undoRes = this.undoAllAppliedBatches(existing);
        revertedCount = undoRes.revertedCount;
        preservedConflictCount = undoRes.preservedConflictCount;
        const restored = rebuildLocalDisplay();
        const nextCandJson = stripAppliedBatchIdsJson();
        this.store.addSuppression({
          suppressionKey: independentKey,
          scope: 'release',
          targetId: input.releaseUnitKey,
          kind: 'recognition',
          valueKey: 'independent_local',
          reason: 'user_marked_independent_local',
          createdAt: Date.now(),
        });
        this.store.upsertReleaseRecognition({
          releaseUnitKey: existing.releaseUnitKey,
          rootId: existing.rootId,
          relativeDir: existing.relativeDir,
          displayTitle: restored.title,
          displayArtist: restored.artist,
          state: 'independent_local',
          evidenceFingerprint: existing.evidenceFingerprint,
          confidence: 0,
          ...(nextCandJson ? { candidatesJson: nextCandJson } : {}),
          confirmedByUser: true,
          updatedAt: Date.now(),
        });
      });
      this.invalidate();
      this.onGovernanceMutated?.();
      return {
        releaseUnitKey: input.releaseUnitKey,
        state: 'independent_local',
        affectedCount: revertedCount,
        ...(preservedConflictCount > 0 ? { preservedConflictCount } : {}),
      };
    }

    if (input.action === 'revert') {
      let affectedCount = 0;
      let preservedConflictCount = 0;
      this.store.runInTransaction(() => {
        const undoRes = this.undoAllAppliedBatches(existing);
        affectedCount = undoRes.revertedCount;
        preservedConflictCount = undoRes.preservedConflictCount;
        // 3.3: 撤销总是同步清理可能残留的独立本地版抑制，绝不在后续全库扫描时回跳 independent_local
        this.store.removeSuppression(independentKey);
        if (existing.state !== 'independent_local' && existing.primarySource && existing.externalReleaseId) {
          this.store.addSuppression({
            suppressionKey: buildSuppressionKey({
              scope: 'release',
              targetId: input.releaseUnitKey,
              kind: 'recognition',
              valueKey: `${existing.primarySource}:${existing.externalReleaseId}`,
            }),
            scope: 'release',
            targetId: input.releaseUnitKey,
            kind: 'recognition',
            valueKey: `${existing.primarySource}:${existing.externalReleaseId}`,
            reason: 'user_reverted_recognition',
            createdAt: Date.now(),
          });
        }
        // 3.3: 撤销后立即按当前真实本地有效资料重建卡片标题与艺人，彻底消除旧候选显示残留
        const restored = rebuildLocalDisplay();
        const nextCandJson = stripAppliedBatchIdsJson();
        this.store.upsertReleaseRecognition({
          releaseUnitKey: existing.releaseUnitKey,
          rootId: existing.rootId,
          relativeDir: existing.relativeDir,
          displayTitle: restored.title,
          displayArtist: restored.artist,
          state: 'unmatched',
          evidenceFingerprint: existing.evidenceFingerprint,
          confidence: 0,
          ...(nextCandJson ? { candidatesJson: nextCandJson } : {}),
          confirmedByUser: false,
          updatedAt: Date.now(),
        });
      });
      this.invalidate();
      this.onGovernanceMutated?.();
      return {
        releaseUnitKey: input.releaseUnitKey,
        state: 'unmatched',
        affectedCount,
        ...(preservedConflictCount > 0 ? { preservedConflictCount } : {}),
      };
    }

    // confirm_candidate
    // 3.3: 已锁定为独立本地版时禁止直接确认候选，须先显式解除独立本地版，避免抑制表与状态脱节
    if (existing.state === 'independent_local') {
      throw new Error('该专辑已锁定为独立本地版，请先点击「解除独立本地版」后再确认候选。');
    }

    const candidates: LibraryGovernanceRecognitionCandidateItem[] = Array.isArray(parsedMeta.candidates)
      ? (parsedMeta.candidates as LibraryGovernanceRecognitionCandidateItem[])
      : [];

    // R5 严格人工意图护栏：confirm_candidate 必须明确给出 candidateSource、externalReleaseId 与 confirmMode，杜绝隐式默认扩大
    if (!input.candidateSource || !input.externalReleaseId) {
      throw new Error('确认候选必须明确指定目标候选来源（candidateSource）与发行编号（externalReleaseId）。');
    }
    if (
      input.confirmMode !== 'borrow_metadata' &&
      input.confirmMode !== 'confirm_edition' &&
      input.confirmMode !== 'mark_edition_only'
    ) {
      throw new Error('确认候选必须明确指定确认模式（confirmMode），不允许省略或隐式扩大写入范围。');
    }

    const chosen = candidates.find(
      (c) => c.source === input.candidateSource && c.externalReleaseId === input.externalReleaseId,
    );
    if (!chosen) {
      throw new Error('未找到指定的候选发行版本，请刷新后重试。');
    }

    // P0-2: 存在硬冲突（曲目/时长/条码/目录号硬矛盾）的候选严禁直接通过确认接口写入
    if (chosen.hardConflicts.length > 0) {
      throw new Error(`该候选存在硬冲突（${chosen.hardConflicts.join(', ')}），请先核实本地音轨与证据后再处理，不允许直接确认。`);
    }

    const isWeak = chosen.evidenceTier === 'weak';
    // P2: 弱来源严禁传入「仅标记实体版次」，必须立即拒绝且 0 写入（绝不降级成 borrow_metadata 改曲目）！
    if (input.confirmMode === 'mark_edition_only' && isWeak) {
      throw new Error('弱证据来源不能标记为已核实实体版次，未修改任何曲目资料。');
    }

    // P0-1 + P2: 无论新旧调用方，除专用 mark_edition_only 外，缺少明确非空 applyFields 一律拒绝（严禁默认全选覆盖）！
    if (input.applyFields !== undefined && input.applyFields.length === 0) {
      throw new Error('未选择任何允许写入的字段，已阻止覆盖。如需仅记录实体版次请使用专用标记操作。');
    }
    if (input.confirmMode !== 'mark_edition_only' && (!input.applyFields || input.applyFields.length === 0)) {
      throw new Error('必须明确列出允许写入的非空字段列表；如需仅记录实体版次不改曲目，请使用「仅标记版次」。');
    }

    // P0-C & P0-3 & P1-1: 确认前实时重算本单元当前证据指纹与有效成员；任一成员已隐藏/移走或证据已变化一律 fail-closed 拒绝！
    const freshUnit = this.rehydrateUnitSyncForDriftCheck(
      existing.releaseUnitKey,
      existing.rootId,
      existing.relativeDir,
    );
    if (!freshUnit) {
      throw new Error('原识别单元已不存在或目录曲目已移动/归档，当前候选已失效，请重新扫描并识别。');
    }
    const liveSuppressed = this.store.getSuppressedTrackIds();
    const liveMirrors = this.store.getExcludedMirrorTrackIds();
    const freshTrackById = new Map(freshUnit.tracks.map((t) => [t.trackId, t]));
    if (
      freshUnit.tracks.some((t) => liveSuppressed.has(t.trackId) || liveMirrors.has(t.trackId)) ||
      chosen.alignments.some(
        (a) => liveSuppressed.has(a.localTrackId) || liveMirrors.has(a.localTrackId) || !freshTrackById.has(a.localTrackId),
      )
    ) {
      throw new Error('原候选包含已隐藏或已变更的曲目成员，当前候选已失效，请重新识别核对后再确认。');
    }

    const expectedCandidateFp =
      typeof parsedMeta.candidatesEvidenceFingerprint === 'string' && parsedMeta.candidatesEvidenceFingerprint
        ? parsedMeta.candidatesEvidenceFingerprint
        : existing.evidenceFingerprint;
    if (
      (existing.evidenceFingerprint && freshUnit.evidence.evidenceFingerprint !== existing.evidenceFingerprint) ||
      (expectedCandidateFp && freshUnit.evidence.evidenceFingerprint !== expectedCandidateFp)
    ) {
      throw new Error('本地曲目资料、时长或 CUE 证据已发生变化，当前候选已过期，请重新识别核对后再确认。');
    }

    const confirmMode = input.confirmMode ?? (isWeak ? 'borrow_metadata' : 'confirm_edition');
    const isMarkEditionOnly = confirmMode === 'mark_edition_only';
    const isBorrowOnly = confirmMode === 'borrow_metadata' || isWeak;
    const onlyFillMissing = input.onlyFillMissing ?? (isWeak || isBorrowOnly);
    const forbidEdition = isWeak || isBorrowOnly;
    const allowedFields = isMarkEditionOnly
      ? new Set<string>()
      : new Set(
          (input.applyFields ?? []).filter((f) => !(forbidEdition && f === 'editionLabel')),
        );
    const explicitEditionRequested = Boolean(!forbidEdition && input.applyFields?.includes('editionLabel'));

    let batchId: string | undefined = existing.batchId;
    let affectedCount = 0;
    let nextState: LibraryGovernanceReleaseRecognitionState = isWeak
      ? 'local_curated'
      : isBorrowOnly
        ? 'release_group'
        : 'exact_edition';

    this.store.runInTransaction(() => {
      // P1-1 事务内最终复核隐藏集合
      const txSuppressed = this.store.getSuppressedTrackIds();
      if (chosen.alignments.some((a) => txSuppressed.has(a.localTrackId))) {
        throw new Error('目标曲目在提交前已被隐藏或归档，已阻止写入，请重新识别。');
      }

      // 3.3: 防御性清理独立本地版抑制，确保确认后与抑制表完全同步
      this.store.removeSuppression(independentKey);

      const existingOverlays = this.store.getAllOverlays(new Set(chosen.alignments.map((a) => a.localTrackId)));
      const patches = isMarkEditionOnly
        ? []
        : chosen.alignments
            .map((a) => {
              const cur = existingOverlays.get(a.localTrackId);
              const rawTr = freshTrackById.get(a.localTrackId);
              const curTitle = cur?.title ?? (typeof rawTr?.rawFields.title === 'string' ? rawTr.rawFields.title : rawTr?.title ?? '');
              const curArtist = cur?.artist ?? (typeof rawTr?.rawFields.artist === 'string' ? rawTr.rawFields.artist : rawTr?.artist ?? '');
              const curAlbum = cur?.album ?? (typeof rawTr?.rawFields.album === 'string' ? rawTr.rawFields.album : rawTr?.album ?? '');
              const curYear =
                cur?.year ??
                (typeof rawTr?.rawFields.year === 'number' ? rawTr.rawFields.year : rawTr?.year ?? undefined);
              const curEdition = cur?.editionLabel ?? rawTr?.existingEditionLabel ?? '';

              const extTitle = a.externalTitle && !placeholder(a.externalTitle) ? a.externalTitle : '';
              const rawExtArtist = a.externalArtist || chosen.artist;
              const extArtist = rawExtArtist && !placeholder(rawExtArtist) ? rawExtArtist : '';
              const extAlbum = chosen.title && !placeholder(chosen.title) ? chosen.title : '';

              const wantTitle =
                allowedFields.has('title') &&
                Boolean(extTitle) &&
                (!onlyFillMissing || placeholder(curTitle)) &&
                extTitle !== curTitle;
              const wantArtist =
                allowedFields.has('artist') &&
                Boolean(extArtist) &&
                (!onlyFillMissing || placeholder(curArtist)) &&
                extArtist !== curArtist;
              const wantAlbum =
                allowedFields.has('album') &&
                Boolean(extAlbum) &&
                (!onlyFillMissing || placeholder(curAlbum)) &&
                extAlbum !== curAlbum;
              const wantYear =
                allowedFields.has('year') &&
                chosen.year !== undefined &&
                (!onlyFillMissing || curYear === undefined) &&
                chosen.year !== curYear;
              const wantEdition =
                !forbidEdition &&
                allowedFields.has('editionLabel') &&
                Boolean(chosen.editionLabel) &&
                (explicitEditionRequested || !curEdition) &&
                chosen.editionLabel !== curEdition;

              if (!wantTitle && !wantArtist && !wantAlbum && !wantYear && !wantEdition) return null;

              return {
                trackId: a.localTrackId,
                ...(cur ? {} : { role: 'playable_track' as const }),
                ...(wantTitle ? { title: extTitle } : {}),
                ...(wantArtist ? { artist: extArtist } : {}),
                ...(wantAlbum ? { album: extAlbum } : {}),
                ...(wantYear ? { year: chosen.year } : {}),
                ...(wantEdition ? { editionLabel: chosen.editionLabel } : {}),
                confidence: chosen.score,
                ruleSource: `confirmed:${chosen.source}:${chosen.externalReleaseId}`,
              };
            })
            .filter((p): p is NonNullable<typeof p> => p !== null);

      const prevAppliedBatchIds = this.extractAppliedBatchIds(existing);
      const nextAppliedBatchIds = [...prevAppliedBatchIds];
      const prevBorrowedBatches = Array.isArray(parsedMeta.borrowedBatches)
        ? [...(parsedMeta.borrowedBatches as Array<Record<string, unknown>>)]
        : [];
      const nowTs = Date.now();

      if (patches.length > 0) {
        const receipt = this.store.applyOverlayBatch({
          action: isBorrowOnly ? 'release-recognition-borrowed' : 'release-recognition-confirmed',
          title: `${isBorrowOnly ? '借用发行资料' : '人工确认发行版'} · ${chosen.title} (${chosen.source})`,
          patches,
        });
        affectedCount = receipt.affectedCount;
        if (receipt.affectedCount > 0) {
          batchId = receipt.batchId;
          nextAppliedBatchIds.push(receipt.batchId);
          if (isBorrowOnly) {
            prevBorrowedBatches.push({
              batchId: receipt.batchId,
              source: chosen.source,
              externalReleaseId: chosen.externalReleaseId,
              title: chosen.title,
              fields: [...allowedFields],
              affectedCount: receipt.affectedCount,
              createdAt: nowTs,
            });
          }
        }
      }

      // P1-5: 彻底分离「已确认实体版次身份（A）」与「借用缺失字段来源（B）」！
      // 无论本次借用净变动是 0 条还是 >0 条，只要已有用户确认的 exact_edition，均完整保留 A 的实体身份、来源与锁定！
      const preserveExistingConfirmedIdentity =
        isBorrowOnly && existing.confirmedByUser && existing.state === 'exact_edition';

      const localDisplayTitle =
        typeof parsedMeta.localDisplayTitle === 'string' && parsedMeta.localDisplayTitle
          ? parsedMeta.localDisplayTitle
          : freshUnit.displayTitle;
      const localDisplayArtist =
        typeof parsedMeta.localDisplayArtist === 'string' && parsedMeta.localDisplayArtist
          ? parsedMeta.localDisplayArtist
          : freshUnit.displayArtist;

      if (preserveExistingConfirmedIdentity) {
        nextState = existing.state;
        this.store.upsertReleaseRecognition({
          ...existing,
          candidatesJson: JSON.stringify({
            ...parsedMeta,
            localDisplayTitle,
            localDisplayArtist,
            lightweightSig: this.computeLightweightUnitSignature(freshUnit),
            ...(nextAppliedBatchIds.length > 0 ? { appliedBatchIds: nextAppliedBatchIds } : {}),
            ...(prevBorrowedBatches.length > 0 ? { borrowedBatches: prevBorrowedBatches } : {}),
          }),
          ...(batchId ? { batchId } : {}),
          updatedAt: nowTs,
        });
        return;
      }

      const nextDisplayTitle =
        !isBorrowOnly && (allowedFields.has('album') || isMarkEditionOnly) && chosen.title && !placeholder(chosen.title)
          ? chosen.title
          : existing.displayTitle || localDisplayTitle;
      const nextDisplayArtist =
        !isBorrowOnly && allowedFields.has('artist') && chosen.artist && !placeholder(chosen.artist)
          ? chosen.artist
          : existing.displayArtist || localDisplayArtist;
      const nextConfirmedByUser = isBorrowOnly && input.keepOpenForVerification ? false : true;

      this.store.upsertReleaseRecognition({
        ...existing,
        displayTitle: nextDisplayTitle,
        displayArtist: nextDisplayArtist,
        state: nextState,
        primarySource: chosen.source,
        externalReleaseId: chosen.externalReleaseId,
        ...(chosen.externalGroupId ? { externalGroupId: chosen.externalGroupId } : {}),
        candidatesJson: JSON.stringify({
          ...parsedMeta,
          localDisplayTitle,
          localDisplayArtist,
          lightweightSig: this.computeLightweightUnitSignature(freshUnit),
          ...(nextAppliedBatchIds.length > 0 ? { appliedBatchIds: nextAppliedBatchIds } : {}),
          ...(prevBorrowedBatches.length > 0 ? { borrowedBatches: prevBorrowedBatches } : {}),
        }),
        // P1-4: 保留算法真实匹配度分数，用 confirmedByUser 单独标记人工确认
        confidence: chosen.score,
        matchedPayloadJson: JSON.stringify(chosen),
        ...(batchId ? { batchId } : {}),
        confirmedByUser: nextConfirmedByUser,
        updatedAt: nowTs,
      });
    });

    this.invalidate();
    this.onGovernanceMutated?.();
    return {
      releaseUnitKey: input.releaseUnitKey,
      state: nextState,
      affectedCount,
      ...(batchId ? { batchId } : {}),
    };
  }

  async recognizeIngestDraft(
    input: {
      albumDirPath?: string;
      cueTexts?: readonly string[];
      tracks: readonly LibraryGovernanceIngestRecognitionTrackInput[];
    },
    customPort?: ReleaseSourceLookupPort,
  ): Promise<LibraryGovernanceIngestRecognitionResult> {
    const dirKey = 'ingest-draft\0draft';
    const cueEvidence: CueHardEvidence[] = [];
    const totalDurSec = input.tracks.reduce((acc, t) => acc + ((t.durationMs ?? 0) > 0 ? (t.durationMs ?? 0) / 1000 : 0), 0);
    for (const cueText of input.cueTexts ?? []) {
      cueEvidence.push(
        extractCueHardEvidence(cueText, {
          ...(totalDurSec > 0 ? { totalAudioSeconds: totalDurSec } : {}),
        }),
      );
    }
    if (input.albumDirPath && cueEvidence.length === 0) {
      const diskCues = await readDirectoryCueSheetsReadonlyAsync(input.albumDirPath, {
        ...(totalDurSec > 0 ? { totalAudioSeconds: totalDurSec } : {}),
      });
      cueEvidence.push(...diskCues);
    }
    const ripLogs = input.albumDirPath ? await readDirectoryRipLogsReadonlyAsync(input.albumDirPath) : [];
    const cueByDir = new Map<string, readonly CueHardEvidence[]>([[dirKey, cueEvidence]]);
    const ripLogsByDir = new Map<string, readonly RipLogHardEvidence[]>([[dirKey, ripLogs]]);

    // R5 Section 7.1 + R6 #08/#09: 独立保留全部单表重复引用/重复起点告警 + 多表跨 CUE 同源冲突告警，绝不随单轨降级丢失！
    const cueSafetyWarnings: string[] = [];
    const preCueConflictCodes: string[] = [];
    for (const c of cueEvidence) {
      const msg = formatCueSafetyWarning(c);
      if (msg && !cueSafetyWarnings.includes(msg)) {
        cueSafetyWarnings.push(msg);
        if (!preCueConflictCodes.includes('cue_duplicate_source_offsets')) {
          preCueConflictCodes.push('cue_duplicate_source_offsets');
        }
      }
    }
    const crossCueWarnings = detectCrossCueSameSourceConflicts(cueEvidence);
    for (const cw of crossCueWarnings) {
      if (!cueSafetyWarnings.includes(cw)) cueSafetyWarnings.push(cw);
    }
    if (crossCueWarnings.length > 0 && !preCueConflictCodes.includes('cue_cross_sheet_same_source_conflict')) {
      preCueConflictCodes.push('cue_cross_sheet_same_source_conflict');
    }

    const units = organizeTracksIntoReleaseUnits({
      tracks: input.tracks.map((t) => ({
        trackId: t.trackId,
        assetId: t.trackId,
        rootId: 'ingest-draft',
        relativePath: `draft/${t.relativePath.replace(/^\/+/u, '')}`,
        audioFormat: t.audioFormat,
        discNumber: this.parseOrdinalNumber(t.discNumber ?? t.rawFields?.discNumber ?? t.rawFields?.disc) ?? null,
        trackNumber: this.parseOrdinalNumber(t.trackNumber ?? t.rawFields?.trackNumber ?? t.rawFields?.track) ?? null,
        durationMs: t.durationMs ?? null,
        title: t.title,
        artist: t.artist,
        album: t.album,
        ...(t.albumArtist ? { albumArtist: t.albumArtist } : {}),
        year: t.year ?? null,
        rawFields: t.rawFields ?? {},
      })),
      cueByDir,
      ripLogsByDir,
    });

    const primaryUnit = units[0];
    if (!primaryUnit) {
      return {
        state: 'unmatched',
        method: 'none',
        confidence: 0,
        isCompilation: false,
        isClassical: false,
        totalUnits: 0,
        coveredTrackIds: [],
        uncoveredTrackIds: input.tracks.map((t) => t.trackId),
        hardEvidenceSummary: {
          hasDiscId: false,
          barcodes: [],
          catalogNumbers: [],
          labels: [],
          editionHints: [],
          ripLogCount: ripLogs.length,
          ...(cueSafetyWarnings.length > 0 ? { cueSafetyWarnings } : {}),
        },
        candidates: [],
        conflictReasons: [...preCueConflictCodes],
      };
    }

    const coveredSet = new Set(primaryUnit.tracks.map((t) => t.trackId));
    const coveredTrackIds = [...coveredSet];
    const uncoveredTrackIds = input.tracks.map((t) => t.trackId).filter((id) => !coveredSet.has(id));

    // R5 Section 5: 联网许可关闭且无离线测试桩时，严禁自动外发任何外部查询，仅返回本地硬证据与 CUE 安全告警
    const usesDefaultOnlinePort = !customPort && !this.releaseLookupPortOverride;
    if (usesDefaultOnlinePort && !this.isRecognitionOnlineAllowed()) {
      return {
        state: 'unmatched',
        method: 'none',
        confidence: 0,
        isCompilation: primaryUnit.isCompilation,
        isClassical: primaryUnit.classical.isClassical,
        ...(primaryUnit.classical.composer ? { classicalComposer: primaryUnit.classical.composer } : {}),
        totalUnits: units.length,
        coveredTrackIds,
        uncoveredTrackIds,
        lookupStatus: 'unavailable',
        hardEvidenceSummary: {
          hasDiscId: primaryUnit.evidence.discIds.length > 0,
          ...(primaryUnit.evidence.discIds[0]?.musicBrainzDiscId
            ? { musicBrainzDiscId: primaryUnit.evidence.discIds[0].musicBrainzDiscId }
            : {}),
          barcodes: primaryUnit.evidence.barcodes,
          catalogNumbers: primaryUnit.evidence.catalogNumbers,
          labels: primaryUnit.evidence.labels,
          editionHints: primaryUnit.evidence.editionHints,
          ripLogCount: primaryUnit.evidence.ripLogs.length,
          ...(cueSafetyWarnings.length > 0 ? { cueSafetyWarnings } : {}),
        },
        candidates: [],
        conflictReasons: [
          ...(primaryUnit.structuralWarnings ?? []),
          ...preCueConflictCodes.filter((code) => !primaryUnit.structuralWarnings?.includes(code)),
        ],
      };
    }

    const lookupPort = customPort ?? this.createReleaseLookupPort();
    const outcome = await recognizeReleaseUnit(primaryUnit, lookupPort, {
      signal: AbortSignal.timeout(15_000),
      allowWeakCnFallback: true,
    });
    const liveHealth = lookupPort.getSourceHealth?.();
    if (liveHealth) this.lastSourceHealth = liveHealth;
    if (usesDefaultOnlinePort && !this.isRecognitionOnlineAllowed()) {
      return {
        state: 'unmatched',
        method: 'none',
        confidence: 0,
        isCompilation: primaryUnit.isCompilation,
        isClassical: primaryUnit.classical.isClassical,
        ...(primaryUnit.classical.composer ? { classicalComposer: primaryUnit.classical.composer } : {}),
        totalUnits: units.length,
        coveredTrackIds,
        uncoveredTrackIds,
        lookupStatus: 'unavailable',
        hardEvidenceSummary: {
          hasDiscId: primaryUnit.evidence.discIds.length > 0,
          ...(primaryUnit.evidence.discIds[0]?.musicBrainzDiscId
            ? { musicBrainzDiscId: primaryUnit.evidence.discIds[0].musicBrainzDiscId }
            : {}),
          barcodes: primaryUnit.evidence.barcodes,
          catalogNumbers: primaryUnit.evidence.catalogNumbers,
          labels: primaryUnit.evidence.labels,
          editionHints: primaryUnit.evidence.editionHints,
          ripLogCount: primaryUnit.evidence.ripLogs.length,
          ...(cueSafetyWarnings.length > 0 ? { cueSafetyWarnings } : {}),
        },
        candidates: [],
        conflictReasons: [
          ...(primaryUnit.structuralWarnings ?? []),
          ...preCueConflictCodes.filter((code) => !primaryUnit.structuralWarnings?.includes(code)),
        ],
      };
    }

    for (const c of primaryUnit.evidence.cueEvidence) {
      const msg = formatCueSafetyWarning(c);
      if (msg && !cueSafetyWarnings.includes(msg)) cueSafetyWarnings.push(msg);
    }

    return {
      state: outcome.state,
      method: outcome.method,
      confidence: outcome.confidence,
      isCompilation: primaryUnit.isCompilation,
      isClassical: primaryUnit.classical.isClassical,
      ...(primaryUnit.classical.composer ? { classicalComposer: primaryUnit.classical.composer } : {}),
      totalUnits: units.length,
      coveredTrackIds,
      uncoveredTrackIds,
      ...(outcome.lookupStatus ? { lookupStatus: outcome.lookupStatus } : {}),
      ...(outcome.partialFailure ? { partialFailure: true } : {}),
      hardEvidenceSummary: {
        hasDiscId: primaryUnit.evidence.discIds.length > 0,
        ...(primaryUnit.evidence.discIds[0]?.musicBrainzDiscId
          ? { musicBrainzDiscId: primaryUnit.evidence.discIds[0].musicBrainzDiscId }
          : {}),
        barcodes: primaryUnit.evidence.barcodes,
        catalogNumbers: primaryUnit.evidence.catalogNumbers,
        labels: primaryUnit.evidence.labels,
        editionHints: primaryUnit.evidence.editionHints,
        ripLogCount: primaryUnit.evidence.ripLogs.length,
        ...(cueSafetyWarnings.length > 0 ? { cueSafetyWarnings } : {}),
      },
      ...(outcome.selected ? { selected: this.toContractCandidate(outcome.selected) } : {}),
      candidates: outcome.candidates.map((c) => this.toContractCandidate(c)),
      conflictReasons: [
        ...outcome.conflictReasons,
        ...(primaryUnit.structuralWarnings ?? []),
        ...preCueConflictCodes.filter(
          (code) => !outcome.conflictReasons.includes(code) && !primaryUnit.structuralWarnings?.includes(code),
        ),
      ],
    };
  }
}
