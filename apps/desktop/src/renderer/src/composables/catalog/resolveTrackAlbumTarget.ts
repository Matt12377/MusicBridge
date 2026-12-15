import type {
  AlbumDetail,
  AlbumSummary,
  LocalAlbumPage,
  LocalAlbumQuery,
  LocalAlbumSummary,
  LocalAlbumTrackPage,
  LocalAlbumTrackQuery,
  LocalLibraryTrackDetail,
  MousaRecordingSummary,
  Page,
  PageRequest,
} from '@music-bridge/contracts'

export interface LocalAlbumReferenceTarget {
  albumKey: string
  rootId: string
  revision: string
}

export interface LocalTrackAlbumResolverApi {
  getLocalLibraryTrackDetail(trackId: string): Promise<LocalLibraryTrackDetail>
  queryLocalAlbums(request: LocalAlbumQuery): Promise<LocalAlbumPage>
  getLocalAlbumTracks(request: LocalAlbumTrackQuery): Promise<LocalAlbumTrackPage>
}

export interface NeteaseAlbumResolverApi {
  getAlbum(albumId: string, page: PageRequest): Promise<AlbumDetail>
  searchAlbums(query: string, page: PageRequest): Promise<Page<AlbumSummary>>
}

function normalizeLookupText(value: string | undefined | null): string {
  return (value ?? '')
    .normalize('NFKC')
    .trim()
    .toLocaleLowerCase()
    .replace(/\s+/gu, ' ')
}

function artistsOverlap(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  if (!left?.length || !right?.length) return false
  const leftNorm = left.map(normalizeLookupText).filter(Boolean)
  const rightNorm = right.map(normalizeLookupText).filter(Boolean)
  return leftNorm.some(a => rightNorm.some(b => a === b || a.includes(b) || b.includes(a)))
}

function uniqueQueries(values: readonly (string | undefined | null)[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of values) {
    const trimmed = (raw ?? '').trim()
    if (!trimmed) continue
    const key = normalizeLookupText(trimmed)
    if (!key || seen.has(key)) continue
    seen.add(key)
    out.push(trimmed)
  }
  return out
}

function scoreLocalAlbumCandidate(
  album: LocalAlbumSummary,
  targetAlbumNorm: string,
  targetArtists: readonly string[],
): number {
  let score = 0
  const albumNorm = normalizeLookupText(album.title)
  if (targetAlbumNorm) {
    if (albumNorm === targetAlbumNorm) score += 100
    else if (albumNorm.includes(targetAlbumNorm) || targetAlbumNorm.includes(albumNorm)) score += 45
  }
  if (artistsOverlap(album.artists, targetArtists)) score += 35
  return score
}

function toRef(album: LocalAlbumSummary): LocalAlbumReferenceTarget {
  return { albumKey: album.id, rootId: album.rootId, revision: album.revision }
}

export function canOpenRecordingAlbum(recording: MousaRecordingSummary): boolean {
  const hasPlayableLocal = recording.sources.some(s => s.playable && s.sourceKind === 'local')
  if (hasPlayableLocal) return true
  const hasAlbumBackedNetease = recording.sources.some(
    s => s.playable && s.sourceKind === 'netease' && (Boolean(s.albumId?.trim()) || Boolean(recording.album?.trim())),
  )
  return hasAlbumBackedNetease
}

export async function resolveLocalTrackAlbumReference(
  input: {
    trackId?: string
    albumHint?: string
    artists?: readonly string[]
    title?: string
  },
  api: LocalTrackAlbumResolverApi,
): Promise<LocalAlbumReferenceTarget | null> {
  const trackId = input.trackId?.trim() || ''
  let detail: LocalLibraryTrackDetail | null = null
  if (trackId) {
    try {
      detail = await api.getLocalLibraryTrackDetail(trackId)
    } catch {
      detail = null
    }
  }

  const rootId = detail?.asset.libraryRootId ?? null
  const assetId = detail?.track.assetId
  const editionIds = new Set((detail?.editions ?? []).map(edition => edition.id))
  const effectiveAlbum = detail?.metadata.effective.album?.trim() || ''
  const rawAlbum = detail?.metadata.raw.album?.trim() || ''
  const albumHint = input.albumHint?.trim() || ''
  const primaryAlbumTitle = effectiveAlbum || albumHint || rawAlbum
  const targetAlbumNorm = normalizeLookupText(primaryAlbumTitle)
  const targetArtists = uniqueQueries([
    detail?.metadata.effective.albumArtist,
    detail?.metadata.effective.artist,
    detail?.metadata.raw.albumArtist,
    detail?.metadata.raw.artist,
    ...(input.artists ?? []),
  ])

  const queries = uniqueQueries([
    effectiveAlbum,
    albumHint,
    rawAlbum,
    targetArtists[0],
  ])
  if (!queries.length) return null

  const candidates = new Map<string, LocalAlbumSummary>()
  const scopes: readonly (string | null)[] = rootId ? [rootId, null] : [null]

  for (const scopeRoot of scopes) {
    for (const query of queries) {
      let page: LocalAlbumPage
      try {
        page = await api.queryLocalAlbums({
          query,
          rootId: scopeRoot,
          filter: 'all',
          offset: 0,
          limit: 30,
        })
      } catch {
        continue
      }

      for (const album of page.items) {
        if (trackId && album.representativeTrackId === trackId) {
          return toRef(album)
        }
        if (editionIds.size > 0 && album.editionId && editionIds.has(album.editionId)) {
          return toRef(album)
        }
        const mapKey = `${album.rootId}:${album.id}`
        if (!candidates.has(mapKey)) {
          candidates.set(mapKey, album)
        }
      }
      if (candidates.size > 0 && scopeRoot === rootId) break
    }
    if (candidates.size > 0) break
  }

  if (candidates.size === 0) return null

  const ranked = [...candidates.values()].sort(
    (a, b) => scoreLocalAlbumCandidate(b, targetAlbumNorm, targetArtists) - scoreLocalAlbumCandidate(a, targetAlbumNorm, targetArtists),
  )

  // Verify exact track/asset membership across top candidates in bounded batches so multi-edition albums open the exact edition.
  if (trackId || assetId) {
    const inspectList = ranked.slice(0, 12)
    for (let i = 0; i < inspectList.length; i += 4) {
      const batch = inspectList.slice(i, i + 4)
      const pages = await Promise.all(
        batch.map(async album => {
          try {
            const trackPage = await api.getLocalAlbumTracks({
              albumKey: album.id,
              rootId: album.rootId,
              offset: 0,
              limit: 200,
            })
            return { album, trackPage }
          } catch {
            return null
          }
        }),
      )
      for (const entry of pages) {
        if (!entry) continue
        const matched = entry.trackPage.items.some(
          item => (trackId && item.facts.track.id === trackId) || (assetId && item.facts.track.assetId === assetId),
        )
        if (matched) {
          return {
            albumKey: entry.trackPage.album.id,
            rootId: entry.trackPage.album.rootId,
            revision: entry.trackPage.album.revision,
          }
        }
      }
    }
  }

  // Fallback for governance-merged / suppressed tracks whose album exists under a primary edition.
  const best = ranked[0]!
  const bestScore = scoreLocalAlbumCandidate(best, targetAlbumNorm, targetArtists)
  if (targetAlbumNorm && bestScore >= 100) {
    return toRef(best)
  }
  if (targetAlbumNorm && bestScore >= 80 && ranked.length === 1) {
    return toRef(best)
  }
  return null
}

export async function resolveNeteaseAlbumSummary(
  input: {
    albumId?: string
    albumTitle?: string
    artists?: readonly string[]
  },
  api: NeteaseAlbumResolverApi,
): Promise<AlbumSummary | null> {
  const directId = input.albumId?.trim() || ''
  if (directId && /^\d+$/u.test(directId)) {
    try {
      const detail = await api.getAlbum(directId, { offset: 0, limit: 1 })
      return {
        id: detail.id,
        name: detail.name,
        artistName: detail.artistName,
        ...(detail.artistId ? { artistId: detail.artistId } : {}),
        ...(detail.artworkUrl ? { artworkUrl: detail.artworkUrl } : {}),
        ...(detail.trackCount !== undefined ? { trackCount: detail.trackCount } : {}),
      }
    } catch {
      // Fall through to title search if direct album ID is unavailable.
    }
  }

  const albumTitle = input.albumTitle?.trim() || ''
  if (!albumTitle) return null
  try {
    const page = await api.searchAlbums(albumTitle, { offset: 0, limit: 10 })
    if (!page.items.length) return null
    const targetTitle = normalizeLookupText(albumTitle)
    const targetArtists = input.artists ?? []
    const exactArtistAndTitle = page.items.find(
      item => normalizeLookupText(item.name) === targetTitle && artistsOverlap([item.artistName], targetArtists),
    )
    if (exactArtistAndTitle) return exactArtistAndTitle
    const exactTitle = page.items.find(item => normalizeLookupText(item.name) === targetTitle)
    if (exactTitle) return exactTitle
    const artistMatch = page.items.find(item => artistsOverlap([item.artistName], targetArtists))
    return artistMatch ?? null
  } catch {
    return null
  }
}
