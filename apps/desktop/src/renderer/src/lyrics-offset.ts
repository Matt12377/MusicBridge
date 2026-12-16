import type { LyricLine, LyricsSnapshot, TrackSummary } from '@music-bridge/contracts'

export const LYRICS_OFFSET_STORAGE_KEY = 'musicbridge.lyricsOffsetsV1'
export const LYRICS_OFFSET_MIN_MS = -15_000
export const LYRICS_OFFSET_MAX_MS = 15_000
export const LYRICS_OFFSET_STEP_MS = 500
export const LYRICS_OFFSET_MAX_ENTRIES = 500

export function clampLyricsOffsetMs(value: number): number {
  if (!Number.isFinite(value)) return 0
  const rounded = Math.round(value / 100) * 100
  return Math.max(LYRICS_OFFSET_MIN_MS, Math.min(LYRICS_OFFSET_MAX_MS, rounded))
}

export function buildLyricsOffsetKey(
  track: Pick<TrackSummary, 'id' | 'title' | 'artists'> | undefined,
  localTrackId?: string | null,
): string | null {
  const local = localTrackId?.trim()
  if (local) return `local:${local}`
  const id = track?.id?.trim()
  if (id) return `track:${id}`
  const title = track?.title?.trim()
  if (!title) return null
  const artist = track?.artists?.join(',').trim() ?? ''
  return `meta:${title.toLowerCase()}::${artist.toLowerCase()}`
}

function readOffsetMap(storage?: Pick<Storage, 'getItem'> | null): Record<string, number> {
  try {
    const raw = storage?.getItem(LYRICS_OFFSET_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const out: Record<string, number> = {}
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'number' && Number.isFinite(value) && value !== 0) {
        out[key] = clampLyricsOffsetMs(value)
      }
    }
    return out
  } catch {
    return {}
  }
}

export function readTrackLyricsOffsetMs(
  storage: Pick<Storage, 'getItem'> | null | undefined,
  trackKey: string | null | undefined,
): number {
  if (!trackKey) return 0
  const map = readOffsetMap(storage)
  return map[trackKey] ?? 0
}

export function writeTrackLyricsOffsetMs(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null | undefined,
  trackKey: string | null | undefined,
  offsetMs: number,
): number {
  const clamped = clampLyricsOffsetMs(offsetMs)
  if (!trackKey || !storage) return clamped
  const map = readOffsetMap(storage)
  delete map[trackKey]
  if (clamped !== 0) {
    map[trackKey] = clamped
    const keys = Object.keys(map)
    if (keys.length > LYRICS_OFFSET_MAX_ENTRIES) {
      for (const stale of keys.slice(0, keys.length - LYRICS_OFFSET_MAX_ENTRIES)) {
        delete map[stale]
      }
    }
  }
  try {
    storage.setItem(LYRICS_OFFSET_STORAGE_KEY, JSON.stringify(map))
  } catch {
    /* 本地存储不可写时保留本次会话内生效。 */
  }
  return clamped
}

export function isSynchronizedLyricsSnapshot(snapshot: LyricsSnapshot): boolean {
  if (snapshot.status !== 'ready' || snapshot.lines.length === 0) return false
  if (snapshot.timingSource === 'static') return false
  if (snapshot.lines.length === 1) return Number.isFinite(snapshot.lines[0]!.startMs) && snapshot.lines[0]!.startMs >= 0
  return snapshot.lines.some((line, index) => index > 0 && line.startMs > snapshot.lines[0]!.startMs)
}

export function findActiveLyricsLineIndex(lines: readonly LyricLine[], effectivePositionMs: number): number {
  if (lines.length === 0) return -1
  const target = Math.max(0, Number.isFinite(effectivePositionMs) ? effectivePositionMs : 0)
  let active = -1
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]!.startMs <= target) {
      active = i
    } else {
      break
    }
  }
  return active
}

export function formatLyricsOffsetLabel(offsetMs: number): string {
  if (offsetMs === 0) return '歌词微调'
  const seconds = offsetMs / 1000
  const sign = seconds > 0 ? '+' : ''
  return `${sign}${seconds.toFixed(1)}s`
}
