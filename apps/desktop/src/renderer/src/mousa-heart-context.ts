import type { InjectionKey } from 'vue'
import type { MousaHeartSourceKind, RoonLibraryItem, TrackSummary } from '@music-bridge/contracts'

export interface MousaHeartProbe {
  sourceKind?: MousaHeartSourceKind
  sourceEntityId?: string
  title?: string
  artists?: readonly string[]
}

export interface MousaHeartToggleInput {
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

export function trackSummaryToHeartInput(
  track: TrackSummary,
  hint?: 'netease' | 'local_file' | 'local' | 'roon',
): MousaHeartToggleInput {
  const sourceKind = inferHeartSourceKind(track.id, hint)
  const sourceEntityId = normalizeHeartEntityId(sourceKind, track.id)
  return {
    sourceKind,
    sourceEntityId,
    title: track.title,
    artists: track.artists.length ? [...track.artists] : ['未知艺人'],
    ...(track.album ? { album: track.album } : {}),
    ...(track.durationMs ? { durationMs: track.durationMs } : {}),
    ...(track.version ? { version: track.version } : {}),
    ...(track.artworkUrl ? { artworkUrl: track.artworkUrl } : {}),
  }
}

export function roonItemToHeartInput(item: RoonLibraryItem, fallbackAlbum?: RoonLibraryItem): MousaHeartToggleInput {
  const artist = item.artist || item.subtitle || fallbackAlbum?.artist || fallbackAlbum?.subtitle || '未知艺人'
  const album = item.album || fallbackAlbum?.title
  return {
    sourceKind: 'roon',
    sourceEntityId: item.reference,
    title: item.title,
    artists: [artist],
    ...(album ? { album } : {}),
    ...(item.year ?? fallbackAlbum?.year ? { year: item.year ?? fallbackAlbum?.year } : {}),
    ...(item.durationMs ? { durationMs: item.durationMs } : {}),
    ...(item.version ? { version: item.version } : {}),
  }
}
