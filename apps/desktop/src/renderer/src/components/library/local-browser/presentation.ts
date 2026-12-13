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

const DSD_HINT_RE = /(?:^|[^a-z0-9])(dsd(?:64|128|256|512|1024)?|dsf|dff|sacd)(?:$|[^a-z0-9])/iu
const HIRES_HINT_RE = /(?:^|[^a-z0-9])(hi-?res|24-?bit|32-?bit|24[\s._/-]*(?:48|88\.?2|96|176\.?4|192|352\.?8|384)|(?:88\.2|96|176\.4|192|352\.8|384)\s*k(?:hz)?|dxd|mqa)(?:$|[^a-z0-9])/iu
const STUDIO_MASTER_HINT_RE = /(?:\[\s*master\s*\]|\(\s*master\s*\)|(?:studio|tape|original|24bit|hd)\s*master|master\s*(?:edition|tape|disc|ver|版)|(?:^|[^a-z0-9])(xrcd(?:2|24)?|k2hd|lpcd(?:\d+)?|shm-?cd|u?hqcd|blu-?spec(?:\s*cd\d*)?|dxd|24k\s*(?:gold|金碟|金盘)|aqcd)(?:$|[^a-z0-9])|(?:母带|母盘|直刻))/iu

export type LocalAlbumBadgeTone = 'whole-disc-unsplit' | 'whole-disc-split' | 'master' | 'dsd' | 'hires' | 'split'
export interface LocalAlbumBadge {
  readonly label: string
  readonly tone: LocalAlbumBadgeTone
}

function albumHintText(album: LocalAlbumSummary): string {
  return `${album.title} ${album.versionLabel ?? ''} ${album.sourceLabel ?? ''}`
}

export function isLocalAlbumWholeDisc(album: LocalAlbumSummary): boolean {
  return album.masterKind === 'whole-disc-split'
    || album.masterKind === 'whole-disc-unsplit'
    || album.statuses.includes('cue-unsplit')
}

export function isLocalAlbumDsd(album: LocalAlbumSummary): boolean {
  return Boolean(album.audioFormats?.includes('dsd')) || DSD_HINT_RE.test(albumHintText(album))
}

export function isLocalAlbumHires(album: LocalAlbumSummary): boolean {
  return Boolean(album.audioFormats?.includes('hires')) || HIRES_HINT_RE.test(albumHintText(album))
}

export function isLocalAlbumStudioMaster(album: LocalAlbumSummary): boolean {
  return album.masterKind === 'studio-master' || STUDIO_MASTER_HINT_RE.test(`${album.title} ${album.versionLabel ?? ''}`)
}

export function isLocalAlbumMaster(album: LocalAlbumSummary): boolean {
  return isLocalAlbumWholeDisc(album) || isLocalAlbumStudioMaster(album) || isLocalAlbumDsd(album)
}

export function isLocalAlbumSplit(album: LocalAlbumSummary): boolean {
  return !isLocalAlbumWholeDisc(album) && album.trackCount > 0
}

/** 封面角标：仅突出母带/整轨/DSD/Hi-Res，普通已分轨专辑保持封面纯净。 */
export function localAlbumPrimaryBadge(album: LocalAlbumSummary): LocalAlbumBadge | null {
  if (album.masterKind === 'whole-disc-unsplit' || album.statuses.includes('cue-unsplit')) {
    return { label: '整轨母带 · 未分轨', tone: 'whole-disc-unsplit' }
  }
  if (album.masterKind === 'whole-disc-split') {
    return { label: '整轨备份 · 另有分轨', tone: 'whole-disc-split' }
  }
  if (isLocalAlbumDsd(album)) {
    return { label: 'DSD 母盘', tone: 'dsd' }
  }
  if (isLocalAlbumStudioMaster(album)) {
    return { label: '母带', tone: 'master' }
  }
  if (isLocalAlbumHires(album)) {
    return { label: 'Hi-Res', tone: 'hires' }
  }
  return null
}

/** 专辑详情页完整形态标签组：清晰区分母带与已分轨状态。 */
export function localAlbumDetailBadges(album: LocalAlbumSummary): readonly LocalAlbumBadge[] {
  const badges: LocalAlbumBadge[] = []
  if (album.masterKind === 'whole-disc-unsplit' || album.statuses.includes('cue-unsplit')) {
    badges.push({ label: '整轨母带 · 未分轨', tone: 'whole-disc-unsplit' })
  } else if (album.masterKind === 'whole-disc-split') {
    badges.push({ label: '整轨备份 · 另有分轨版', tone: 'whole-disc-split' })
  }
  if (isLocalAlbumDsd(album)) badges.push({ label: 'DSD 母盘', tone: 'dsd' })
  if (isLocalAlbumStudioMaster(album)) badges.push({ label: '母带版', tone: 'master' })
  if (isLocalAlbumHires(album) && !isLocalAlbumDsd(album)) badges.push({ label: 'Hi-Res', tone: 'hires' })
  if (isLocalAlbumSplit(album)) {
    badges.push({ label: album.trackCount >= 2 ? '已分轨' : '单曲', tone: 'split' })
  }
  return badges
}

export function localAlbumFormLabel(album: LocalAlbumSummary): string {
  if (album.masterKind === 'whole-disc-unsplit' || album.statuses.includes('cue-unsplit')) return '整轨母带（未分轨）'
  if (album.masterKind === 'whole-disc-split') return '整轨备份（同目录另有分轨版）'
  if (album.trackCount >= 2) return '已分轨'
  return ''
}

export function localAlbumIdentity(album: LocalAlbumSummary): string {
  const form = album.masterKind === 'whole-disc-split'
    ? `整轨备份 · ${album.trackCount} 轨（另有分轨）`
    : album.masterKind === 'whole-disc-unsplit'
      ? '整轨母带 · 未分轨'
      : album.trackCount >= 2
        ? `已分轨 · ${album.trackCount} 首`
        : null
  const values = [album.year, album.versionLabel, form, album.sourceLabel].filter((value): value is string => !!value)
  return values.length ? values.join(' · ') : album.kind === 'edition' ? '已保存的独立发行' : '按源目录收录'
}

export function localAlbumIssueLabel(statuses: readonly LocalAlbumStatus[]): string {
  return statuses.filter(status => status !== 'has-artwork' && status !== 'missing-lyrics' && status !== 'missing-artwork').map(status => LOCAL_ALBUM_FILTER_LABELS[status]).join(' · ')
}
