import type { InjectionKey } from 'vue'
import type { MousaHeartSourceKind, RoonLibraryItem, TrackSummary } from '@music-bridge/contracts'

export interface MousaHeartProbe {
  sourceKind?: MousaHeartSourceKind
  sourceEntityId?: string
  title?: string
  artists?: readonly string[]
}

export interface MousaHeartToggleInput {
  recordingId?: string
  isCueSegment?: boolean
  sourceKind?: MousaHeartSourceKind
  sourceEntityId: string
  title: string
  artists: readonly string[]
  album?: string
  year?: number
  durationMs?: number
  version?: string
  artworkUrl?: string
  audioFormat?: string
}

export interface MousaHeartContext {
  currentHeartInput?: typeof trackSummaryToHeartInput
  isHearted(probe: MousaHeartProbe): boolean
  isPending(probe: MousaHeartProbe): boolean
  toggleHeart(input: MousaHeartToggleInput): Promise<boolean | undefined>
}

export const mousaHeartKey: InjectionKey<MousaHeartContext> = Symbol('mousa-heart')

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const DIGITS_RE = /^\d+$/

export function inferHeartSourceKind(
  entityId: string | undefined,
  hint?: 'netease' | 'local_file' | 'local' | 'roon',
): MousaHeartSourceKind {
  if (hint === 'local_file' || hint === 'local') return 'local'
  if (hint === 'roon') return 'roon'
  const raw = (entityId ?? '').trim()
  if (raw.startsWith('local:') || UUID_RE.test(raw)) return 'local'
  if (raw.startsWith('roon:') || raw.includes('::')) return 'roon'
  if (raw.startsWith('nt:') || DIGITS_RE.test(raw)) return 'netease'
  if (hint === 'netease') return 'netease'
  return 'local'
}

export function normalizeHeartEntityId(sourceKind: MousaHeartSourceKind, rawId: string): string {
  const trimmed = rawId.trim()
  if (sourceKind === 'netease' && trimmed.startsWith('nt:')) return trimmed.slice(3)
  return trimmed
}

export function sanitizeHeartString(value: string | undefined, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen)
}

export function sanitizeHeartNonNegInt(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  const rounded = Math.round(value)
  return Number.isSafeInteger(rounded) ? rounded : undefined
}

export function sanitizeHeartArtworkUrl(value: string | undefined): string | undefined {
  const trimmed = sanitizeHeartString(value, 2048)
  if (!trimmed) return undefined
  // 本地播放栏常注入数十 KB 的 data:image/jpeg;base64,...；IPC 契约仅接受 <=2048 的 http(s) URL，本地封面由后端按 trackId/hash 自主解析。
  if (!/^https?:\/\//iu.test(trimmed)) return undefined
  return trimmed
}

export function sanitizeHeartArtists(artists: readonly string[] | undefined): string[] {
  const cleaned = (artists ?? [])
    .map(name => sanitizeHeartString(name, 256))
    .filter((name): name is string => Boolean(name))
  return cleaned.length ? cleaned : ['未知艺人']
}

export function trackSummaryToHeartInput(
  track: TrackSummary,
  hint?: 'netease' | 'local_file' | 'local' | 'roon',
): MousaHeartToggleInput {
  const sourceKind = inferHeartSourceKind(track.id, hint)
  const sourceEntityId = sanitizeHeartString(normalizeHeartEntityId(sourceKind, track.id), 256) ?? normalizeHeartEntityId(sourceKind, track.id).slice(0, 256)
  const title = sanitizeHeartString(track.title, 512) ?? '未知曲目'
  const album = sanitizeHeartString(track.album, 512)
  const durationMs = sanitizeHeartNonNegInt(track.durationMs)
  const version = sanitizeHeartString(track.version, 256)
  const artworkUrl = sanitizeHeartArtworkUrl(track.artworkUrl)
  return {
    sourceKind,
    sourceEntityId,
    title,
    artists: sanitizeHeartArtists(track.artists),
    ...(album ? { album } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(version ? { version } : {}),
    ...(artworkUrl ? { artworkUrl } : {}),
  }
}

export function roonItemToHeartInput(item: RoonLibraryItem, fallbackAlbum?: RoonLibraryItem): MousaHeartToggleInput {
  const artist = item.artist || item.subtitle || fallbackAlbum?.artist || fallbackAlbum?.subtitle || '未知艺人'
  const album = sanitizeHeartString(item.album || fallbackAlbum?.title, 512)
  const year = sanitizeHeartNonNegInt(item.year ?? fallbackAlbum?.year)
  const durationMs = sanitizeHeartNonNegInt(item.durationMs)
  const version = sanitizeHeartString(item.version, 256)
  return {
    sourceKind: 'roon',
    sourceEntityId: sanitizeHeartString(item.reference, 256) ?? item.reference.slice(0, 256),
    title: sanitizeHeartString(item.title, 512) ?? '未知曲目',
    artists: sanitizeHeartArtists([artist]),
    ...(album ? { album } : {}),
    ...(year !== undefined ? { year } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(version ? { version } : {}),
  }
}
