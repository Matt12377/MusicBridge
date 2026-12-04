import type { LocalAlbumFilter, LocalAlbumStatus, LocalAlbumSummary } from '../../../composables/application/local-library-browser/types.js'
import { LOCAL_WORKBENCH_MAX_ALBUMS } from '@music-bridge/contracts'

export const LOCAL_ALBUM_FILTER_LABELS: Readonly<Record<LocalAlbumFilter, string>> = {
  all: '全部专辑',
  'missing-artwork': '缺封面',
  'has-artwork': '已有封面',
  'cue-unsplit': '未分轨',
  'metadata-issue': '标签异常',
  'parse-failed': '名称解析失败',
  'loose-audio': '散落音频',
  'track-named-audio': 'track 音轨',
  'missing-lyrics': '缺歌词',
}

export interface LocalAlbumWorkbenchRequest {
  action: 'overview' | 'artwork' | 'ai' | 'cue' | 'organize' | 'lyrics'
  albumId?: string
  editionId?: string
  trackId?: string
  artworkDrop?: AlbumArtworkDrop
}

export const LOCAL_ALBUM_BATCH_LIMIT = LOCAL_WORKBENCH_MAX_ALBUMS
/** 浏览身份由真实读模型提供；不能从标题、目录显示名或代表曲目推导。 */
export interface LocalAlbumWorkbenchBatchTarget {
  albumKey: string
  rootId: string
  revision: string
  kind: LocalAlbumSummary['kind']
  title: string
  artists: readonly string[]
  editionId: string | null
  representativeTrackId: string | null
}
export interface LocalAlbumWorkbenchBatchRequest {
  action: LocalAlbumWorkbenchRequest['action']
  albums: readonly LocalAlbumWorkbenchBatchTarget[]
}

export function localAlbumWorkbenchBatchRequest(albums: readonly LocalAlbumSummary[], action: LocalAlbumWorkbenchRequest['action'] = 'overview'): LocalAlbumWorkbenchBatchRequest {
  return {
    action,
    albums: albums.map(album => ({
      albumKey: album.id, rootId: album.rootId, revision: album.revision, kind: album.kind,
      title: album.title, artists: [...album.artists], editionId: album.editionId, representativeTrackId: album.representativeTrackId,
    })),
  }
}

export function localAlbumIdentity(album: LocalAlbumSummary): string {
  const values = [album.year, album.versionLabel, album.sourceLabel].filter((value): value is string => !!value)
  return values.length ? values.join(' · ') : album.kind === 'edition' ? '已保存的独立发行' : '按源目录收录'
}

export function localAlbumIssueLabel(statuses: readonly LocalAlbumStatus[]): string {
  return statuses.filter(status => status !== 'has-artwork').map(status => LOCAL_ALBUM_FILTER_LABELS[status]).join(' · ')
}

export function localAlbumWorkbenchRequest(album: LocalAlbumSummary, action: LocalAlbumWorkbenchRequest['action'], trackId?: string): LocalAlbumWorkbenchRequest {
  return {
    action,
    albumId: album.id,
    ...(album.editionId ? { editionId: album.editionId } : {}),
    ...(trackId ? { trackId } : action !== 'lyrics' && album.representativeTrackId ? { trackId: album.representativeTrackId } : {}),
  }
}

export type AlbumArtworkDrop = { file: File } | { text: string } | { error: string }
/** 浏览器只在 drop 回调期间开放拖放内容，先保留用户明确选中的对象。 */
export function albumArtworkDrop(event: DragEvent): AlbumArtworkDrop {
  const transfer = event.dataTransfer
  if (transfer?.files.length === 1) {
    const file = transfer.files[0]!
    if (file.size > 0 && file.size <= 4 * 1024 * 1024) return { file }
    return { error: '请选择一张 4 MB 以内的封面图片。' }
  }
  if (transfer?.files.length) return { error: '每次请为这张专辑拖入一张图片。' }
  const text = (transfer?.getData('text/uri-list') || transfer?.getData('text/plain') || '').split(/\r?\n/u).find(line => line.trim() && !line.startsWith('#'))?.trim()
  if (text && (text.toLowerCase().startsWith('https://') || text.toLowerCase().startsWith('data:image/'))) return { text }
  return { error: '请拖入图片文件或 HTTPS 图片地址。' }
}
