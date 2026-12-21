import { createHash } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import {
  MOBILE_ONE_LIMITS,
  type MediaLayoutSpec,
  type MediaTimingTrack,
  type MobileOneCollectionTapeCandidate,
  type MobileOneCollectionTapePreference,
  type MobileOneCoverDesignUpsertRequest,
  type MobileOneCoverResolvedStrategy,
  type MobileOneRecordingDraftFrozenTrack,
  type MobileOneRecordingDraftIssue,
  type MobileOneRecordingDraftPlan,
  type MobileOneRecordingDraftRequest,
  type MobileOneRecordingDraftSidePlan,
  type MobileOneRecordingLengthSelectionMode,
  type MobileOneRecordingPlanPreviewRequest,
  type MobileOneRecordingRecommendationBasis,
} from '@music-bridge/contracts';
import { balancedSplit, resolveMediaLayout } from '../recording/media-planner.js';
import type { MobileOneCollectionTapeStockSnapshot } from './one-tape-collection-service.js';

// Pure-Node CRC32 for valid PNG chunk assembly (zero native/external dependencies).
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.byteLength, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBytes, data, crcBuf]);
}

function parseHexRgb(hex: string): [number, number, number] {
  const clean = /^#([0-9a-fA-F]{6})$/u.exec(hex.trim());
  if (!clean) return [42, 54, 72];
  const n = Number.parseInt(clean[1]!, 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
}

/**
 * Renders a deterministic, spec-compliant RGB PNG for small-screen 706 covers, spines, labels, and J-Card thumbnails.
 * Always bounded well below 512 KiB; never calls external print engines or filesystem paths.
 */
export function renderOneDeterministicPng(options: {
  width: number;
  height: number;
  paletteHex: readonly string[];
  variant: 'cover' | 'spine' | 'label' | 'front' | 'inside' | 'thumbnail';
  seed: string;
}): { bytes: Uint8Array; sha256: string; contentType: 'image/png' } {
  const width = Math.min(Math.max(16, Math.trunc(options.width)), 256);
  const height = Math.min(Math.max(16, Math.trunc(options.height)), 256);
  const palette = (options.paletteHex.length > 0 ? options.paletteHex : ['#2A3648', '#D96B27', '#1B7F79', '#E6CCB2']).map(parseHexRgb);
  const seedDigest = createHash('sha256').update(`${options.seed}|${options.variant}`).digest();
  const stride = 1 + width * 3;
  const raw = Buffer.alloc(stride * height);

  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter: None
    for (let x = 0; x < width; x++) {
      const px = rowOff + 1 + x * 3;
      const border = x < 3 || y < 3 || x >= width - 3 || y >= height - 3;
      if (border) {
        const [r, g, b] = palette[0]!;
        raw[px] = r;
        raw[px + 1] = g;
        raw[px + 2] = b;
        continue;
      }
      let idx: number;
      if (options.variant === 'spine') {
        idx = Math.floor((y / height) * palette.length) % palette.length;
      } else if (options.variant === 'label') {
        const band = Math.floor((y / height) * 4);
        idx = band === 0 ? 1 % palette.length : band === 3 ? 2 % palette.length : 0;
      } else {
        const stripe = Math.floor(((x + (y >> 1) + seedDigest[0]!) / Math.max(8, Math.floor(width / palette.length)))) % palette.length;
        idx = (stripe + palette.length) % palette.length;
      }
      const [r, g, b] = palette[idx]!;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const compressed = deflateSync(raw, { level: 6 });
  const png = Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', compressed), pngChunk('IEND', Buffer.alloc(0))]);
  const sha256 = createHash('sha256').update(png).digest('hex');
  return { bytes: new Uint8Array(png), sha256, contentType: 'image/png' };
}

// Placeholder / compilation album artists that MUST NOT be treated as a solo artist across multiple albums.
const PLACEHOLDER_ALBUM_ARTISTS = new Set<string>([
  'various artists',
  'various',
  'va',
  'v.a.',
  'v/a',
  '群星',
  '众星',
  '群星合辑',
  '合辑',
  '合集',
  '多位艺人',
  '未知艺人',
  '未知艺术家',
  'unknown',
  'unknown artist',
  'ost',
  'soundtrack',
  'original soundtrack',
]);

function normalizeArtistKey(raw: string): string {
  return raw.trim().replace(/\s+/gu, ' ').toLowerCase();
}

export function isPlaceholderAlbumArtist(raw: string): boolean {
  const key = normalizeArtistKey(raw);
  return key.length === 0 || PLACEHOLDER_ALBUM_ARTISTS.has(key);
}

export interface MobileOneResolvedArtworkAsset {
  readonly contentType: 'image/png' | 'image/jpeg';
  readonly bytes: Uint8Array;
  readonly sha256: string;
}

export type MobileOneCoverArtworkResolver = (input: {
  artworkId: string;
  albumId?: string | null;
}) => Promise<MobileOneResolvedArtworkAsset | null>;

export interface MobileOneResolvedCoverDesign {
  readonly strategy: MobileOneCoverResolvedStrategy;
  readonly primaryTitle: string;
  readonly subtitle: string | null;
  readonly spineText: string;
  readonly paletteHex: string[];
  readonly patternId: string;
  readonly assetContentType: 'image/png' | 'image/jpeg';
  readonly assetSha256: string;
  readonly assetBytes: Uint8Array;
  readonly artworkSource: 'resolved_original' | 'custom_image' | 'generated_layout' | 'text_label_fallback';
  readonly resolvedArtworkId: string | null;
  readonly fallbackReason: string | null;
}

function validateImageBytes(bytes: Uint8Array): 'image/png' | 'image/jpeg' | null {
  if (bytes.byteLength === 0 || bytes.byteLength > MOBILE_ONE_LIMITS.maxCoverAssetBytes) return null;
  const isPng = bytes.byteLength >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  const isJpeg = bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (isPng) return 'image/png';
  if (isJpeg) return 'image/jpeg';
  return null;
}

/**
 * Resolves cover design strategy and actual asset bytes honestly:
 * - Single-release (including single-release VA compilation): resolves real artwork bytes via `resolveArtwork`.
 *   If real artwork bytes are unavailable, NEVER labels a synthetic pattern as `original_artwork`; falls back
 *   honestly to `typography` (text label) with `artworkSource: 'text_label_fallback'`.
 * - Multi-release same real artist (all albums have non-blank, non-placeholder artist & identical): `artist_collection`.
 * - Multi-release distinct real artists (all albums have non-blank artists & >=2 distinct real artists): `multi_artist_palette`.
 * - Insufficient / missing / placeholder-only multi-release metadata: conservatively `typography` (no guessing!).
 */
export async function resolveOneCoverDesignWithArtwork(
  req: MobileOneCoverDesignUpsertRequest,
  resolveArtwork?: MobileOneCoverArtworkResolver,
): Promise<MobileOneResolvedCoverDesign> {
  const paletteHex = req.paletteHex?.length ? [...req.paletteHex] : ['#D96B27', '#C23B22', '#1B7F79', '#28587B'];
  const patternId = req.patternId?.trim() || 'stripe-quartet-v1';

  // Custom image explicitly uploaded by user (PNG/JPEG magic validated, <= 512 KiB)
  if (req.customImageBase64) {
    const buf = Buffer.from(req.customImageBase64, 'base64');
    const detected = validateImageBytes(buf);
    if (!detected) {
      if (buf.byteLength === 0 || buf.byteLength > MOBILE_ONE_LIMITS.maxCoverAssetBytes) {
        throw new Error('自定义封面图片超出 512 KiB 限制或内容为空。');
      }
      throw new Error('自定义封面图片仅支持合法 PNG 或 JPEG 格式。');
    }
    const sha256 = createHash('sha256').update(buf).digest('hex');
    return {
      strategy: 'custom_image',
      primaryTitle: req.primaryTitle.trim(),
      subtitle: req.subtitle?.trim() || null,
      spineText: req.spineText.trim(),
      paletteHex,
      patternId,
      assetContentType: detected,
      assetSha256: sha256,
      assetBytes: new Uint8Array(buf),
      artworkSource: 'custom_image',
      resolvedArtworkId: null,
      fallbackReason: null,
    };
  }

  const albums = req.sourceAlbums ?? [];
  const uniqueAlbums = new Map<string, { albumId: string; albumArtist: string; artworkId: string | null }>();
  for (const alb of albums) {
    const existing = uniqueAlbums.get(alb.albumId);
    if (!existing) {
      uniqueAlbums.set(alb.albumId, {
        albumId: alb.albumId,
        albumArtist: alb.albumArtist.trim(),
        artworkId: alb.artworkId?.trim() || null,
      });
    } else if (!existing.artworkId && alb.artworkId?.trim()) {
      existing.artworkId = alb.artworkId.trim();
    }
  }
  const albumList = [...uniqueAlbums.values()];

  let strategy: MobileOneCoverResolvedStrategy;
  let primaryTitle = req.primaryTitle.trim();
  let artworkSource: MobileOneResolvedCoverDesign['artworkSource'] = 'generated_layout';
  let resolvedArtworkId: string | null = null;
  let fallbackReason: string | null = null;

  if (req.strategy !== 'auto') {
    strategy = req.strategy;
  } else if (albumList.length === 0) {
    strategy = 'typography';
    artworkSource = 'text_label_fallback';
    fallbackReason = 'no_source_albums';
  } else if (albumList.length === 1) {
    // Single release (including single-release VA compilation!) -> original artwork if real artwork exists
    strategy = 'original_artwork';
  } else {
    // Multiple releases: NEVER guess when any album has blank artist or placeholder/VA-only artist!
    const allHaveArtist = albumList.every((a) => a.albumArtist.length > 0);
    const allRealArtists = allHaveArtist && albumList.every((a) => !isPlaceholderAlbumArtist(a.albumArtist));
    const realArtistKeys = new Map<string, string>();
    for (const a of albumList) {
      if (!isPlaceholderAlbumArtist(a.albumArtist)) {
        const key = normalizeArtistKey(a.albumArtist);
        if (!realArtistKeys.has(key)) realArtistKeys.set(key, a.albumArtist);
      }
    }
    if (allRealArtists && realArtistKeys.size === 1) {
      strategy = 'artist_collection';
      const onlyArtist = [...realArtistKeys.values()][0]!;
      if (!primaryTitle.includes('作品选')) primaryTitle = `${onlyArtist} · 作品选`;
    } else if (allHaveArtist && realArtistKeys.size >= 2) {
      strategy = 'multi_artist_palette';
    } else {
      strategy = 'typography';
      artworkSource = 'text_label_fallback';
      fallbackReason = 'insufficient_album_metadata';
    }
  }

  // When strategy is `original_artwork`, attempt real artwork lookup via Mac artwork resolver.
  if (strategy === 'original_artwork') {
    const candidateAlbum = albumList.find((a) => Boolean(a.artworkId)) ?? null;
    if (candidateAlbum?.artworkId && resolveArtwork) {
      const resolvedAsset = await resolveArtwork({
        artworkId: candidateAlbum.artworkId,
        albumId: candidateAlbum.albumId,
      }).catch(() => null);
      const validType = resolvedAsset ? validateImageBytes(resolvedAsset.bytes) : null;
      if (resolvedAsset && validType) {
        const actualSha = createHash('sha256').update(resolvedAsset.bytes).digest('hex');
        return {
          strategy: 'original_artwork',
          primaryTitle,
          subtitle: req.subtitle?.trim() || null,
          spineText: req.spineText.trim(),
          paletteHex,
          patternId,
          assetContentType: validType,
          assetSha256: actualSha,
          assetBytes: new Uint8Array(resolvedAsset.bytes),
          artworkSource: 'resolved_original',
          resolvedArtworkId: candidateAlbum.artworkId,
          fallbackReason: null,
        };
      }
    }
    // Honest fallback: when real original artwork is missing or cannot be read, keep text label (`typography`)
    // instead of labeling a synthetic striped pattern as `original_artwork`!
    strategy = 'typography';
    artworkSource = 'text_label_fallback';
    resolvedArtworkId = null;
    fallbackReason = candidateAlbum?.artworkId ? 'original_artwork_unavailable' : 'missing_artwork_id';
  }

  if (strategy === 'typography' && artworkSource === 'generated_layout') {
    artworkSource = 'text_label_fallback';
  }

  const albumSeedPart = albumList
    .map((a) => `${a.albumId}:${a.albumArtist}:${a.artworkId ?? ''}`)
    .sort()
    .join(',');
  const rendered = renderOneDeterministicPng({
    width: 128,
    height: 128,
    paletteHex,
    variant: 'cover',
    seed: `${req.targetKind}:${req.targetId}:${strategy}:${primaryTitle}:${req.spineText.trim()}:${patternId}:${albumSeedPart}`,
  });

  return {
    strategy,
    primaryTitle,
    subtitle: req.subtitle?.trim() || null,
    spineText: req.spineText.trim(),
    paletteHex,
    patternId,
    assetContentType: rendered.contentType,
    assetSha256: rendered.sha256,
    assetBytes: rendered.bytes,
    artworkSource,
    resolvedArtworkId,
    fallbackReason,
  };
}

/** Synchronous compatibility helper (no real artwork resolver -> original_artwork honestly falls back to typography). */
export function resolveOneCoverDesignInput(req: MobileOneCoverDesignUpsertRequest): MobileOneResolvedCoverDesign {
  const paletteHex = req.paletteHex?.length ? [...req.paletteHex] : ['#D96B27', '#C23B22', '#1B7F79', '#28587B'];
  const patternId = req.patternId?.trim() || 'stripe-quartet-v1';

  if (req.customImageBase64) {
    const buf = Buffer.from(req.customImageBase64, 'base64');
    const detected = validateImageBytes(buf);
    if (!detected) {
      if (buf.byteLength === 0 || buf.byteLength > MOBILE_ONE_LIMITS.maxCoverAssetBytes) {
        throw new Error('自定义封面图片超出 512 KiB 限制或内容为空。');
      }
      throw new Error('自定义封面图片仅支持合法 PNG 或 JPEG 格式。');
    }
    const sha256 = createHash('sha256').update(buf).digest('hex');
    return {
      strategy: 'custom_image',
      primaryTitle: req.primaryTitle.trim(),
      subtitle: req.subtitle?.trim() || null,
      spineText: req.spineText.trim(),
      paletteHex,
      patternId,
      assetContentType: detected,
      assetSha256: sha256,
      assetBytes: new Uint8Array(buf),
      artworkSource: 'custom_image',
      resolvedArtworkId: null,
      fallbackReason: null,
    };
  }

  const albums = req.sourceAlbums ?? [];
  const uniqueAlbums = new Map<string, { albumId: string; albumArtist: string; artworkId: string | null }>();
  for (const alb of albums) {
    if (!uniqueAlbums.has(alb.albumId)) {
      uniqueAlbums.set(alb.albumId, {
        albumId: alb.albumId,
        albumArtist: alb.albumArtist.trim(),
        artworkId: alb.artworkId?.trim() || null,
      });
    }
  }
  const albumList = [...uniqueAlbums.values()];

  let strategy: MobileOneCoverResolvedStrategy;
  let primaryTitle = req.primaryTitle.trim();
  let artworkSource: MobileOneResolvedCoverDesign['artworkSource'] = 'generated_layout';
  let fallbackReason: string | null = null;

  if (req.strategy !== 'auto') {
    strategy = req.strategy;
  } else if (albumList.length === 0) {
    strategy = 'typography';
    artworkSource = 'text_label_fallback';
    fallbackReason = 'no_source_albums';
  } else if (albumList.length === 1) {
    strategy = 'typography';
    artworkSource = 'text_label_fallback';
    fallbackReason = albumList[0]?.artworkId ? 'original_artwork_unavailable' : 'missing_artwork_id';
  } else {
    const allHaveArtist = albumList.every((a) => a.albumArtist.length > 0);
    const allRealArtists = allHaveArtist && albumList.every((a) => !isPlaceholderAlbumArtist(a.albumArtist));
    const realArtistKeys = new Map<string, string>();
    for (const a of albumList) {
      if (!isPlaceholderAlbumArtist(a.albumArtist)) {
        const key = normalizeArtistKey(a.albumArtist);
        if (!realArtistKeys.has(key)) realArtistKeys.set(key, a.albumArtist);
      }
    }
    if (allRealArtists && realArtistKeys.size === 1) {
      strategy = 'artist_collection';
      const onlyArtist = [...realArtistKeys.values()][0]!;
      if (!primaryTitle.includes('作品选')) primaryTitle = `${onlyArtist} · 作品选`;
    } else if (allHaveArtist && realArtistKeys.size >= 2) {
      strategy = 'multi_artist_palette';
    } else {
      strategy = 'typography';
      artworkSource = 'text_label_fallback';
      fallbackReason = 'insufficient_album_metadata';
    }
  }
  if (strategy === 'original_artwork') {
    strategy = 'typography';
    artworkSource = 'text_label_fallback';
    fallbackReason = 'original_artwork_unavailable';
  }
  if (strategy === 'typography' && artworkSource === 'generated_layout') {
    artworkSource = 'text_label_fallback';
  }

  const albumSeedPart = albumList
    .map((a) => `${a.albumId}:${a.albumArtist}:${a.artworkId ?? ''}`)
    .sort()
    .join(',');
  const rendered = renderOneDeterministicPng({
    width: 128,
    height: 128,
    paletteHex,
    variant: 'cover',
    seed: `${req.targetKind}:${req.targetId}:${strategy}:${primaryTitle}:${req.spineText.trim()}:${patternId}:${albumSeedPart}`,
  });

  return {
    strategy,
    primaryTitle,
    subtitle: req.subtitle?.trim() || null,
    spineText: req.spineText.trim(),
    paletteHex,
    patternId,
    assetContentType: rendered.contentType,
    assetSha256: rendered.sha256,
    assetBytes: rendered.bytes,
    artworkSource,
    resolvedArtworkId: null,
    fallbackReason,
  };
}

export interface OneDraftResolvedCatalogTrack {
  readonly source: 'local' | 'netease';
  readonly trackId: string;
  readonly versionId: string;
  readonly contentRevision: string;
  readonly title: string;
  readonly artists: readonly string[];
  readonly durationMs: number | null;
  readonly available: boolean;
}

// Legacy nominal fallback list (preserves Batch 4 C60->C90 recommendation when no collection stock matches;
// when real blank tapes exist in "我的磁带" — e.g. C54, C74, C75 — real available stock ALWAYS wins first!).
const NOMINAL_FALLBACK_TAPE_LENGTHS = [46, 60, 90, 100, 120] as const;

export function sideCapacityMsForLength(format: 'cassette' | 'dat', lengthMinutes: number): number {
  return format === 'cassette' ? (lengthMinutes * 60_000) / 2 : lengthMinutes * 60_000;
}

function makePlannerSpec(
  format: 'cassette' | 'dat',
  splitAfter: number,
  defaultGapMs: number,
  leadInMs: number,
  tailMs: number,
): MediaLayoutSpec {
  return {
    format,
    splitAfter: format === 'dat' ? 0 : splitAfter,
    defaultGapMs,
    leadInMs,
    tailMs,
    rules: [],
    compatibility: { confirmed: true, cassetteTypes: ['I', 'II', 'III', 'IV'], dat: true },
  };
}

interface EvaluatedLengthFit {
  readonly fits: boolean;
  readonly splitAfter: number;
  readonly sideCapacityMs: number;
  readonly sideADurationMs: number;
  readonly sideBDurationMs: number;
  readonly sideAMarginMs: number;
  readonly sideBMarginMs: number;
}

function evaluateLayoutForLength(input: {
  format: 'cassette' | 'dat';
  lengthMinutes: number;
  timingTracks: readonly MediaTimingTrack[];
  defaultGapMs: number;
  leadInMs: number;
  tailMs: number;
  explicitSplitAfter: number | null;
}): EvaluatedLengthFit {
  const cap = sideCapacityMsForLength(input.format, input.lengthMinutes);
  if (input.format === 'dat') {
    const layout = resolveMediaLayout(
      input.timingTracks,
      makePlannerSpec('dat', 0, input.defaultGapMs, input.leadInMs, input.tailMs),
    );
    const dur = layout.sides[0]?.durationMs ?? 0;
    return {
      fits: dur <= cap,
      splitAfter: 0,
      sideCapacityMs: cap,
      sideADurationMs: dur,
      sideBDurationMs: 0,
      sideAMarginMs: cap - dur,
      sideBMarginMs: 0,
    };
  }

  if (input.explicitSplitAfter !== null) {
    const split = Math.max(1, Math.min(input.explicitSplitAfter, input.timingTracks.length));
    const layout = resolveMediaLayout(
      input.timingTracks,
      makePlannerSpec('cassette', split, input.defaultGapMs, input.leadInMs, input.tailMs),
    );
    const aDur = layout.sides[0]?.durationMs ?? 0;
    const bDur = layout.sides[1]?.durationMs ?? 0;
    return {
      fits: aDur <= cap && bDur <= cap,
      splitAfter: split,
      sideCapacityMs: cap,
      sideADurationMs: aDur,
      sideBDurationMs: bDur,
      sideAMarginMs: cap - aDur,
      sideBMarginMs: cap - bDur,
    };
  }

  let bestFit: { index: number; distance: number; aDur: number; bDur: number } | null = null;
  for (let idx = 1; idx <= input.timingTracks.length; idx++) {
    const candidate = resolveMediaLayout(
      input.timingTracks,
      makePlannerSpec('cassette', idx, input.defaultGapMs, input.leadInMs, input.tailMs),
    );
    const aDur = candidate.sides[0]?.durationMs ?? 0;
    const bDur = candidate.sides[1]?.durationMs ?? 0;
    if (aDur <= cap && bDur <= cap) {
      const dist = Math.abs(aDur - bDur);
      if (!bestFit || dist < bestFit.distance) {
        bestFit = { index: idx, distance: dist, aDur, bDur };
      }
    }
  }
  if (bestFit) {
    return {
      fits: true,
      splitAfter: bestFit.index,
      sideCapacityMs: cap,
      sideADurationMs: bestFit.aDur,
      sideBDurationMs: bestFit.bDur,
      sideAMarginMs: cap - bestFit.aDur,
      sideBMarginMs: cap - bestFit.bDur,
    };
  }

  const fallbackSplit = balancedSplit(
    input.timingTracks,
    makePlannerSpec('cassette', Math.ceil(input.timingTracks.length / 2), input.defaultGapMs, input.leadInMs, input.tailMs),
  );
  const layout = resolveMediaLayout(
    input.timingTracks,
    makePlannerSpec('cassette', fallbackSplit, input.defaultGapMs, input.leadInMs, input.tailMs),
  );
  const aDur = layout.sides[0]?.durationMs ?? 0;
  const bDur = layout.sides[1]?.durationMs ?? 0;
  return {
    fits: aDur <= cap && bDur <= cap,
    splitAfter: fallbackSplit,
    sideCapacityMs: cap,
    sideADurationMs: aDur,
    sideBDurationMs: bDur,
    sideAMarginMs: cap - aDur,
    sideBMarginMs: cap - bDur,
  };
}

function findMinimalNominalLength(input: {
  format: 'cassette' | 'dat';
  timingTracks: readonly MediaTimingTrack[];
  defaultGapMs: number;
  leadInMs: number;
  tailMs: number;
  explicitSplitAfter: number | null;
}): number | null {
  for (const len of NOMINAL_FALLBACK_TAPE_LENGTHS) {
    const ev = evaluateLayoutForLength({ ...input, lengthMinutes: len });
    if (ev.fits) return len;
  }
  // Above C120, compute exact smallest integer minute up to maxTapeLengthMinutes (360)
  const probeSplit =
    input.format === 'dat'
      ? 0
      : input.explicitSplitAfter !== null
        ? Math.max(1, Math.min(input.explicitSplitAfter, input.timingTracks.length))
        : balancedSplit(
            input.timingTracks,
            makePlannerSpec('cassette', Math.ceil(input.timingTracks.length / 2), input.defaultGapMs, input.leadInMs, input.tailMs),
          );
  const probeLayout = resolveMediaLayout(
    input.timingTracks,
    makePlannerSpec(input.format, probeSplit, input.defaultGapMs, input.leadInMs, input.tailMs),
  );
  const maxSideMs = Math.max(...probeLayout.sides.map((s) => s.durationMs ?? 0), 0);
  const exactMin = input.format === 'cassette' ? Math.ceil((maxSideMs * 2) / 60_000) : Math.ceil(maxSideMs / 60_000);
  if (exactMin >= MOBILE_ONE_LIMITS.minTapeLengthMinutes && exactMin <= MOBILE_ONE_LIMITS.maxTapeLengthMinutes) {
    const check = evaluateLayoutForLength({ ...input, lengthMinutes: exactMin });
    if (check.fits) return exactMin;
  }
  return null;
}

function annotateCandidateWithLayout(
  candidate: MobileOneCollectionTapeCandidate,
  input: {
    format: 'cassette' | 'dat';
    timingTracks: readonly MediaTimingTrack[] | null;
    defaultGapMs: number;
    leadInMs: number;
    tailMs: number;
    explicitSplitAfter: number | null;
  },
): MobileOneCollectionTapeCandidate {
  if (candidate.lengthMinutes === null || !input.timingTracks) {
    return {
      ...candidate,
      fit: 'unknown',
      splitAfter: null,
      sideCapacityMs: candidate.lengthMinutes !== null ? sideCapacityMsForLength(input.format, candidate.lengthMinutes) : null,
      sideAOccupiedMs: null,
      sideBOccupiedMs: null,
      sideAMarginMs: null,
      sideBMarginMs: null,
    };
  }
  const ev = evaluateLayoutForLength({
    format: input.format,
    lengthMinutes: candidate.lengthMinutes,
    timingTracks: input.timingTracks,
    defaultGapMs: input.defaultGapMs,
    leadInMs: input.leadInMs,
    tailMs: input.tailMs,
    explicitSplitAfter: input.explicitSplitAfter,
  });
  return {
    ...candidate,
    fit: ev.fits ? 'fits' : 'too_short',
    splitAfter: input.format === 'cassette' ? ev.splitAfter : null,
    sideCapacityMs: ev.sideCapacityMs,
    sideAOccupiedMs: ev.sideADurationMs,
    sideBOccupiedMs: input.format === 'cassette' ? ev.sideBDurationMs : null,
    sideAMarginMs: ev.sideAMarginMs,
    sideBMarginMs: input.format === 'cassette' ? ev.sideBMarginMs : null,
  };
}

function matchPreferredCollectionCandidate(
  pref: MobileOneCollectionTapePreference | null | undefined,
  annotatedCandidates: readonly MobileOneCollectionTapeCandidate[],
): MobileOneCollectionTapeCandidate | null {
  if (!pref) return null;
  const hasAnyFilter = Boolean(pref.skuId || pref.modelId || pref.packaging || pref.lengthMinutes);
  if (!hasAnyFilter) return null;
  const exact = annotatedCandidates.find((c) => {
    if (pref.skuId && c.skuId !== pref.skuId) return false;
    if (pref.modelId && c.modelId !== pref.modelId) return false;
    if (pref.packaging && c.packaging !== pref.packaging) return false;
    if (pref.lengthMinutes !== undefined && pref.lengthMinutes !== null && c.lengthMinutes !== pref.lengthMinutes) {
      return false;
    }
    return true;
  });
  if (exact) return exact;
  if (pref.skuId) {
    return annotatedCandidates.find((c) => c.skuId === pref.skuId) ?? null;
  }
  if (pref.modelId) {
    return annotatedCandidates.find((c) => c.modelId === pref.modelId) ?? null;
  }
  return null;
}

/**
 * Reuses `packages/bridge-core/src/recording/media-planner.ts` (`balancedSplit` & `resolveMediaLayout`)
 * + read-only collection stock snapshot ("我的磁带") to produce exact order-preserving cassette/DAT
 * side plans for any integer length 1..360 OR explicit auto-suggest (`tapeLengthMinutes == null`).
 *
 * Invariants:
 * - Preserves exact track order, edition triples, and repeated tracks (never deduplicates or reorders).
 * - Never overwrites an explicit user-chosen length (e.g. C54 / C74 / C75) with a default.
 * - Counts leadInMs, tailMs, and in-side defaultGapMs; NEVER adds extra gap at the A->B flip boundary.
 * - Keeps explicit flip point (`explicitSplitAfter`) distinct from auto split.
 * - Read-only against collection stock: NEVER reserves, opens, deducts, or starts recording/printing.
 */
export function planOneRecordingDraft(
  req: MobileOneRecordingDraftRequest | MobileOneRecordingPlanPreviewRequest,
  catalogByTrackId: ReadonlyMap<string, OneDraftResolvedCatalogTrack>,
  collectionSnapshot?: MobileOneCollectionTapeStockSnapshot | null,
): {
  plan: MobileOneRecordingDraftPlan;
  tracks: MobileOneRecordingDraftFrozenTrack[];
  lengthSelectionMode: MobileOneRecordingLengthSelectionMode;
  requestedTapeLengthMinutes: number | null;
} {
  const defaultGapMs = req.defaultGapMs ?? 2_000;
  const leadInMs = req.leadInMs ?? 0;
  const tailMs = req.tailMs ?? 0;
  const requestedTapeLengthMinutes =
    typeof req.tapeLengthMinutes === 'number' ? req.tapeLengthMinutes : null;
  const lengthSelectionMode: MobileOneRecordingLengthSelectionMode =
    req.lengthSelectionMode ?? (requestedTapeLengthMinutes !== null ? 'explicit' : 'auto_suggest');
  const explicitSplitAfter =
    req.format === 'cassette' &&
    typeof req.explicitSplitAfter === 'number' &&
    req.explicitSplitAfter >= 1 &&
    req.explicitSplitAfter <= req.tracks.length
      ? req.explicitSplitAfter
      : null;
  const splitMode: 'auto' | 'explicit' = explicitSplitAfter !== null ? 'explicit' : 'auto';

  const issues: MobileOneRecordingDraftIssue[] = [];
  const frozenTracks: MobileOneRecordingDraftFrozenTrack[] = [];
  const timingTracks: MediaTimingTrack[] = [];
  let totalMusicMs = 0;

  for (let i = 0; i < req.tracks.length; i++) {
    const item = req.tracks[i]!;
    const found = catalogByTrackId.get(item.trackId);
    // Unique synthetic UUID per slot preserves repeated tracks cleanly inside media-planner.ts!
    const syntheticId = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
    if (!found) {
      const dur = item.durationMs ?? null;
      if (dur !== null) totalMusicMs += dur;
      frozenTracks.push({
        position: i + 1,
        trackId: item.trackId,
        versionId: item.versionId,
        contentRevision: item.contentRevision,
        title: item.title ?? item.trackId,
        artists: item.artists ? [...item.artists] : [],
        durationMs: dur,
        sourceStatus: 'source_unavailable',
      });
      issues.push({
        position: i + 1,
        trackId: item.trackId,
        reason: 'source_unavailable',
        message: `第 ${i + 1} 首未在当前本地曲库找到可用原件。`,
      });
      if (dur !== null && dur > 0) timingTracks.push({ trackId: syntheticId, durationMs: dur, basis: 'unavailable' });
      continue;
    }

    if (found.source !== 'local') {
      frozenTracks.push({
        position: i + 1,
        trackId: item.trackId,
        versionId: item.versionId,
        contentRevision: item.contentRevision,
        title: found.title,
        artists: [...found.artists],
        durationMs: found.durationMs,
        sourceStatus: 'online_only',
      });
      issues.push({
        position: i + 1,
        trackId: item.trackId,
        reason: 'online_only',
        message: `第 ${i + 1} 首「${found.title}」为在线来源，无法作为本地原件录带。`,
      });
      if (found.durationMs && found.durationMs > 0) {
        totalMusicMs += found.durationMs;
        timingTracks.push({ trackId: syntheticId, durationMs: found.durationMs, basis: 'unavailable' });
      }
      continue;
    }

    const versionOk = found.versionId === item.versionId && found.contentRevision === item.contentRevision;
    const dur = found.durationMs ?? item.durationMs ?? null;
    if (dur !== null) totalMusicMs += dur;

    if (!found.available) {
      frozenTracks.push({
        position: i + 1,
        trackId: item.trackId,
        versionId: item.versionId,
        contentRevision: item.contentRevision,
        title: found.title,
        artists: [...found.artists],
        durationMs: dur,
        sourceStatus: 'source_unavailable',
      });
      issues.push({
        position: i + 1,
        trackId: item.trackId,
        reason: 'source_unavailable',
        message: `第 ${i + 1} 首「${found.title}」源文件当前离线或不可访问。`,
      });
    } else if (!versionOk) {
      frozenTracks.push({
        position: i + 1,
        trackId: item.trackId,
        versionId: item.versionId,
        contentRevision: item.contentRevision,
        title: found.title,
        artists: [...found.artists],
        durationMs: dur,
        sourceStatus: 'version_mismatch',
      });
      issues.push({
        position: i + 1,
        trackId: item.trackId,
        reason: 'version_mismatch',
        message: `第 ${i + 1} 首「${found.title}」源文件版本已变化，请重新确认版本。`,
      });
    } else if (dur === null || dur <= 0) {
      frozenTracks.push({
        position: i + 1,
        trackId: item.trackId,
        versionId: item.versionId,
        contentRevision: item.contentRevision,
        title: found.title,
        artists: [...found.artists],
        durationMs: null,
        sourceStatus: 'verified_local',
      });
      issues.push({
        position: i + 1,
        trackId: item.trackId,
        reason: 'duration_unknown',
        message: `第 ${i + 1} 首「${found.title}」缺少可靠时长，无法核算分面。`,
      });
    } else {
      frozenTracks.push({
        position: i + 1,
        trackId: item.trackId,
        versionId: item.versionId,
        contentRevision: item.contentRevision,
        title: found.title,
        artists: [...found.artists],
        durationMs: dur,
        sourceStatus: 'verified_local',
      });
    }
    if (dur !== null && dur > 0) {
      timingTracks.push({
        trackId: syntheticId,
        durationMs: dur,
        basis: found.available && versionOk ? 'verified-sources' : 'unavailable',
      });
    }
  }

  const formatCandidates = (collectionSnapshot?.candidates ?? []).filter((c) => c.format === req.format);
  const collectionRevision = collectionSnapshot?.collectionRevision ?? null;

  // Unknown duration on any track -> honest incomplete_sources (never fabricate side timing or length recommendation!)
  if (timingTracks.length !== req.tracks.length) {
    const annotatedUnknown = formatCandidates.map((c) =>
      annotateCandidateWithLayout(c, {
        format: req.format,
        timingTracks: null,
        defaultGapMs,
        leadInMs,
        tailMs,
        explicitSplitAfter,
      }),
    );
    const prefEval = matchPreferredCollectionCandidate(req.preferredCollection, annotatedUnknown);
    return {
      lengthSelectionMode,
      requestedTapeLengthMinutes,
      plan: {
        fit: 'incomplete_sources',
        splitMode,
        splitAfter: explicitSplitAfter,
        totalMusicMs,
        requestedTapeLengthMinutes,
        effectiveTapeLengthMinutes: requestedTapeLengthMinutes,
        recommendedTapeLengthMinutes: null,
        recommendationBasis: 'unknown_duration',
        canRecordWithCurrentStock: false,
        collectionRevision,
        recommendedCandidates: [],
        preferredCandidateEvaluation: prefEval,
        adjustmentSuggestions: ['部分曲目缺少可靠时长或原件不可访问，请先补齐时长/确认版本后再核算分面与选带。'],
        sides: [],
        issues,
      },
      tracks: frozenTracks,
    };
  }

  // Evaluate ALL owned collection candidates for this format against the actual ordered tracks
  const annotatedCandidates = formatCandidates.map((c) =>
    annotateCandidateWithLayout(c, {
      format: req.format,
      timingTracks,
      defaultGapMs,
      leadInMs,
      tailMs,
      explicitSplitAfter,
    }),
  );

  // Real available blank tapes that ACTUALLY FIT this exact track order (sorted: opened before sealed, smallest fitting length first!)
  const fittingSelectableCandidates = annotatedCandidates
    .filter((c) => c.selectableForRecording && c.fit === 'fits' && c.lengthMinutes !== null)
    .sort((a, b) => {
      if ((a.lengthMinutes ?? 9999) !== (b.lengthMinutes ?? 9999)) {
        return (a.lengthMinutes ?? 9999) - (b.lengthMinutes ?? 9999);
      }
      if (a.packaging !== b.packaging) {
        return a.packaging === 'opened' ? -1 : 1;
      }
      const aSlack = (a.sideAMarginMs ?? 0) + (a.sideBMarginMs ?? 0);
      const bSlack = (b.sideAMarginMs ?? 0) + (b.sideBMarginMs ?? 0);
      if (aSlack !== bSlack) return aSlack - bSlack;
      return a.candidateId.localeCompare(b.candidateId);
    });

  const bestStockLength = fittingSelectableCandidates[0]?.lengthMinutes ?? null;
  const preferredCandidateEvaluation = matchPreferredCollectionCandidate(req.preferredCollection, annotatedCandidates);
  const minimalNominalLen = findMinimalNominalLength({
    format: req.format,
    timingTracks,
    defaultGapMs,
    leadInMs,
    tailMs,
    explicitSplitAfter,
  });

  // Determine effective tape length for layout computation WITHOUT overwriting explicit user selection!
  let effectiveTapeLengthMinutes: number | null;
  let recommendationBasis: MobileOneRecordingRecommendationBasis;
  if (requestedTapeLengthMinutes !== null) {
    effectiveTapeLengthMinutes = requestedTapeLengthMinutes;
    recommendationBasis = 'explicit_length';
  } else if (bestStockLength !== null) {
    effectiveTapeLengthMinutes = bestStockLength;
    recommendationBasis = 'collection_available_stock';
  } else if (minimalNominalLen !== null) {
    effectiveTapeLengthMinutes = minimalNominalLen;
    recommendationBasis = 'nominal_only_no_matching_stock';
  } else {
    effectiveTapeLengthMinutes = null;
    recommendationBasis = 'exceeds_max_length';
  }

  // Compute actual side layout for the effective length
  let splitAfter: number;
  const effectiveCapMs =
    effectiveTapeLengthMinutes !== null ? sideCapacityMsForLength(req.format, effectiveTapeLengthMinutes) : null;
  if (req.format === 'dat') {
    splitAfter = 0;
  } else if (explicitSplitAfter !== null) {
    splitAfter = explicitSplitAfter;
  } else if (effectiveTapeLengthMinutes !== null) {
    splitAfter = evaluateLayoutForLength({
      format: 'cassette',
      lengthMinutes: effectiveTapeLengthMinutes,
      timingTracks,
      defaultGapMs,
      leadInMs,
      tailMs,
      explicitSplitAfter: null,
    }).splitAfter;
  } else {
    splitAfter = balancedSplit(
      timingTracks,
      makePlannerSpec('cassette', Math.ceil(timingTracks.length / 2), defaultGapMs, leadInMs, tailMs),
    );
  }

  const layout = resolveMediaLayout(timingTracks, makePlannerSpec(req.format, splitAfter, defaultGapMs, leadInMs, tailMs));
  const idToPos = new Map(timingTracks.map((t, idx) => [t.trackId, idx + 1]));
  const sides: MobileOneRecordingDraftSidePlan[] = layout.sides.map((s) => {
    const dur = s.durationMs ?? 0;
    const remaining = effectiveCapMs !== null ? Math.max(0, effectiveCapMs - dur) : null;
    const overflow =
      effectiveCapMs !== null
        ? Math.max(0, dur - effectiveCapMs)
        : Math.max(0, dur - sideCapacityMsForLength(req.format, MOBILE_ONE_LIMITS.maxTapeLengthMinutes));
    return {
      side: s.name,
      trackPositions: s.tracks.map((pt) => idToPos.get(pt.trackId) ?? 0),
      musicMs: s.musicMs ?? 0,
      gapMs: s.gapMs,
      leadInMs: s.leadInMs,
      tailMs: s.tailMs,
      totalDurationMs: dur,
      capacityMs: effectiveCapMs,
      remainingMs: remaining,
      overflowMs: overflow,
    };
  });

  const hasOverflow = effectiveTapeLengthMinutes === null || sides.some((s) => s.overflowMs > 0);
  const adjustmentSuggestions: string[] = [];

  // Determine recommendedTapeLengthMinutes:
  // - On explicit length that fits: null (no change needed) OR if auto_suggest, the suggested length.
  // - On overflow (or auto_suggest): prefer real available fitting blank stock from "我的磁带" first;
  //   otherwise fall back to smallest fitting nominal length (preserving C60->C90 compatibility when no stock).
  let recommendedTapeLengthMinutes: number | null = null;
  if (lengthSelectionMode === 'auto_suggest') {
    recommendedTapeLengthMinutes = bestStockLength ?? minimalNominalLen;
    if (bestStockLength === null && minimalNominalLen !== null) {
      adjustmentSuggestions.push(
        `当前「我的磁带」中暂无可直接录制的空白带匹配该曲序，仅建议标称时长 C${minimalNominalLen}（不代表当前库存可立即开录）。`,
      );
    } else if (minimalNominalLen === null) {
      adjustmentSuggestions.push('当前曲序超出单盘最大支持时长（360 分钟），请精简曲目或拆分为多盘录音。');
    }
  } else if (hasOverflow) {
    // Also check if moving an explicit flip point on the SAME tape length would fit!
    if (splitMode === 'explicit' && req.format === 'cassette' && requestedTapeLengthMinutes !== null) {
      const autoOnSameLen = evaluateLayoutForLength({
        format: 'cassette',
        lengthMinutes: requestedTapeLengthMinutes,
        timingTracks,
        defaultGapMs,
        leadInMs,
        tailMs,
        explicitSplitAfter: null,
      });
      if (autoOnSameLen.fits) {
        adjustmentSuggestions.push(
          `手动翻面点（第 ${splitAfter} 首后）导致单面溢出；若保留 C${requestedTapeLengthMinutes}，可将翻面点调整至第 ${autoOnSameLen.splitAfter} 首后。`,
        );
      }
    }
    // Search fitting stock/nominal lengths (using auto split when explicit split is tight)
    const stockAlt =
      fittingSelectableCandidates[0]?.lengthMinutes ??
      annotatedCandidates
        .filter((c) => c.selectableForRecording && c.lengthMinutes !== null)
        .filter((c) =>
          evaluateLayoutForLength({
            format: req.format,
            lengthMinutes: c.lengthMinutes!,
            timingTracks,
            defaultGapMs,
            leadInMs,
            tailMs,
            explicitSplitAfter: null,
          }).fits,
        )
        .sort((a, b) => (a.lengthMinutes ?? 9999) - (b.lengthMinutes ?? 9999))[0]?.lengthMinutes ??
      null;
    const nominalAlt =
      minimalNominalLen ??
      findMinimalNominalLength({
        format: req.format,
        timingTracks,
        defaultGapMs,
        leadInMs,
        tailMs,
        explicitSplitAfter: null,
      });
    recommendedTapeLengthMinutes = stockAlt ?? nominalAlt;
    if (stockAlt !== null) {
      recommendationBasis = 'collection_available_stock';
      adjustmentSuggestions.push(`建议改用收藏中可用空白带 C${stockAlt}，或删减曲目后重新试排（禁止静默截短或换序）。`);
    } else if (nominalAlt !== null) {
      recommendationBasis = 'nominal_only_no_matching_stock';
      adjustmentSuggestions.push(`按当前曲序至少需要标称 C${nominalAlt}（当前收藏无对应可用空白带，仅作建议不承诺可录）。`);
    } else {
      recommendationBasis = 'exceeds_max_length';
      adjustmentSuggestions.push('按当前曲序超出单盘最大容量（360 分钟），请调整曲目或拆盘。');
    }
    issues.push({
      position: Math.max(1, splitAfter),
      trackId: req.tracks[Math.min(Math.max(0, splitAfter), req.tracks.length - 1)]!.trackId,
      reason: 'exceeds_side_capacity',
      message: recommendedTapeLengthMinutes
        ? `按当前曲序分面会超出 C${requestedTapeLengthMinutes} 单面容量，建议改用 C${recommendedTapeLengthMinutes} 或调整曲目；禁止静默截短或换序。`
        : `按当前曲序分面超出 C${requestedTapeLengthMinutes ?? MOBILE_ONE_LIMITS.maxTapeLengthMinutes} 单面容量，请调整曲目或拆盘；禁止静默截短或换序。`,
    });
  }

  // Evaluate preferred collection stock warning if user explicitly chose a model/SKU that is unavailable/protected/changed
  if (req.preferredCollection) {
    if (!preferredCandidateEvaluation) {
      adjustmentSuggestions.push('所选收藏型号在当前「我的磁带」中已不可见或已变更，请在 Mac 录音工作台重新核验可用库存。');
    } else if (!preferredCandidateEvaluation.selectableForRecording) {
      adjustmentSuggestions.push(
        `偏好收藏「${preferredCandidateEvaluation.brand} ${preferredCandidateEvaluation.name}」当前不可用于自动推荐（状态：${preferredCandidateEvaluation.protectionState}），送录仅作偏好记录且不会占用库存。`,
      );
    } else if (preferredCandidateEvaluation.fit === 'too_short') {
      adjustmentSuggestions.push(
        `偏好收藏「${preferredCandidateEvaluation.brand} ${preferredCandidateEvaluation.name}」（C${preferredCandidateEvaluation.lengthMinutes}）容量不足以完整容纳当前曲序。`,
      );
    }
  }

  // Filter recommendedCandidates to those matching explicit length (if fits) or all fitting real blank tapes (top 20)
  const recommendedCandidates = fittingSelectableCandidates
    .sort((a, b) => {
      if (effectiveTapeLengthMinutes !== null) {
        const aExact = a.lengthMinutes === effectiveTapeLengthMinutes ? 0 : 1;
        const bExact = b.lengthMinutes === effectiveTapeLengthMinutes ? 0 : 1;
        if (aExact !== bExact) return aExact - bExact;
      }
      if ((a.lengthMinutes ?? 9999) !== (b.lengthMinutes ?? 9999)) {
        return (a.lengthMinutes ?? 9999) - (b.lengthMinutes ?? 9999);
      }
      return a.packaging === b.packaging ? a.candidateId.localeCompare(b.candidateId) : a.packaging === 'opened' ? -1 : 1;
    })
    .slice(0, 20);

  const canRecordWithCurrentStock =
    requestedTapeLengthMinutes !== null
      ? fittingSelectableCandidates.some((c) => c.lengthMinutes === requestedTapeLengthMinutes)
      : fittingSelectableCandidates.length > 0;

  const hasSourceIssues = issues.some((iss) => iss.reason !== 'exceeds_side_capacity');
  const fit: MobileOneRecordingDraftPlan['fit'] = hasOverflow
    ? 'overflow'
    : hasSourceIssues
      ? 'incomplete_sources'
      : 'fits';

  return {
    lengthSelectionMode,
    requestedTapeLengthMinutes,
    plan: {
      fit,
      splitMode,
      splitAfter: req.format === 'cassette' ? splitAfter : null,
      totalMusicMs,
      requestedTapeLengthMinutes,
      effectiveTapeLengthMinutes,
      recommendedTapeLengthMinutes,
      recommendationBasis,
      canRecordWithCurrentStock,
      collectionRevision,
      recommendedCandidates,
      preferredCandidateEvaluation,
      adjustmentSuggestions,
      sides,
      issues,
    },
    tracks: frozenTracks,
  };
}
