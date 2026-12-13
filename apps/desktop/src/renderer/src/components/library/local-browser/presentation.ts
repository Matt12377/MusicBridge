import type { LocalAlbumFilter, LocalAlbumStatus, LocalAlbumSummary } from '../../../composables/application/local-library-browser/types.js'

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

export function localAlbumIdentity(album: LocalAlbumSummary): string {
  const values = [album.year, album.versionLabel, album.sourceLabel].filter((value): value is string => !!value)
  return values.length ? values.join(' · ') : album.kind === 'edition' ? '已保存的独立发行' : '按源目录收录'
}

export function localAlbumIssueLabel(statuses: readonly LocalAlbumStatus[]): string {
  return statuses.filter(status => status !== 'has-artwork' && status !== 'missing-lyrics' && status !== 'missing-artwork').map(status => LOCAL_ALBUM_FILTER_LABELS[status]).join(' · ')
}
