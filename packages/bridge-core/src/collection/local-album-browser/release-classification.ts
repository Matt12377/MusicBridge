import { createHash } from 'node:crypto'
import { isLocalCatalogText, isLocalMetadata, type LocalAlbumSummary, type LocalMetadata } from '@music-bridge/contracts'

/** 只用于派生视图。发布版本变化时，已持久化的艺人关系也必须重新计算。 */
export const classificationVersion = 'release-credits-3'
// 索引规则更新不能改变同一目录已有的专辑标识。
const albumIdentityVersion = 'release-credits-1'
export const validCredit = (name: string) => !/^[?？�]{2,}$/u.test(name.trim())
export type ReleaseEvidence = [relative: string, album: string | null, artist: string | null, owner: string | null,
  track: number | null, disc: number | null, title: string | null, versions: string]
export interface DirectoryRelease { title: string; owner: string; versions: string }
const tidy = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const leaf = (s: string) => s.slice(s.lastIndexOf('/') + 1)
const compilation = /(?:单曲|單曲|新单|散曲|杂曲|大集合|合辑|合輯|群星|群星合集|群星精选|群星精選|各種藝人|多位艺人|\b(?:v[.]?a[.]?|various(?: artists)?|singles?|sampler|compilation|playlist|top\s*\d+|discography)\b)/iu
const special = /(?:remaster(?:ed)?|deluxe|anniversary|mono|stereo|expanded|special edition|sacd|hi-res|dsd|flac|24bit|16bit|vinyl|gold cd|shm-cd|日版|美版|欧版|港版|台版|黑胶|母带|instrumental|伴奏|重[製制]|豪华|限定|纪念版|\b(?:cd|disc)\s*\d+)/iu
const relation = /(?:\b(?:feat(?:uring)?|ft|with|duet)\b|合唱|合奏|合作|[、;；&＆+]|\s[/×x]\s)/iu
const isAd = (s: string) => /(?:https?:\/\/|www\.|\b[\da-z-]+\.(?:com|net|org|cn)\b)/iu.test(s) && /(?:分享|下载|资源|·ÖÏí|^\[|^https?:\/\/)/iu.test(s)
const valid = (s: string) => !!s && isLocalCatalogText(s) && !isAd(s)
export function recoverAdvertisedArtist(relative: string, artist: string, albumArtist?: string | null): string {
  if (!isAd(artist)) return artist
  if (albumArtist && valid(albumArtist) && !compilation.test(albumArtist)) return albumArtist
  // 只信任文件署名也能印证的上级艺人名，避免把路径、合集名或网盘名当艺人。
  const parts = relative.split('/')
  const prefix = leaf(relative).split(/\s*[-–—]\s*/u)[0]?.trim() ?? ''
  if (!valid(prefix) || tidy(prefix).length < 2) return ''
  const duet = prefix.split(/[,，_]/u).map(n => n.trim())
  if (duet.length === 2 && duet.every(valid) && parts.slice(0, -1).some(p => tidy(p) === tidy(duet[0]!) && !compilation.test(p))) {
    const joint = duet.join('；')
    if (valid(joint)) return joint
  }
  const name = parts.slice(0, -1).find(p => !compilation.test(p) && valid(p)
    && (tidy(p) === tidy(prefix) || (relation.test(p) && tidy(p).startsWith(tidy(prefix)))))
  return name ?? ''
}
export function classifiedAlbumKey(rootId: string, directory: string, title: string): string {
  return 'directory-' + createHash('sha256').update(JSON.stringify([albumIdentityVersion, rootId, directory, title])).digest('hex')
}
function ranked(values: string[]) {
  const counts = new Map<string,number>()
  for (const s of values) if (s) counts.set(s, (counts.get(s) ?? 0) + 1)
  return [...counts.entries()].sort((a,b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
}
function sequence(values: (number | null)[]) {
  return new Set(values).size === values.length && values.every(n => n !== null && Number.isInteger(n) && n >= 1 && n <= values.length)
}
/** 仅在同一物理目录内推断。目录名、曲序和署名共同佐证，明确的版本与人工覆盖优先。 */
export function inferDirectoryRelease(directory: string, rows: ReleaseEvidence[]): DirectoryRelease | null {
  const n = rows.length, folder = leaf(directory)
  if (rows.some(r => r[0].length > 4096) || rows.reduce((size,r) => size + r.reduce<number>((v,x) => v + (typeof x === 'string' ? x.length : 0), 0),0) > 262144) return null
  if (!folder || n < 4 || n > 200 || compilation.test(folder) || new Set(rows.map(r => r[5] ?? 1)).size > 1) return null
  const names = ranked(rows.map(r => r[1]?.trim() ?? ''))
  if (!names.length || (names.length === 1 && names[0]![1] === n)) return null
  const owners = ranked(rows.map(r => r[3]?.trim() ?? ''))
  const artists = ranked(rows.map(r => r[2]?.trim() ?? ''))
  if (owners.length > 1 || !artists.length) return null
  const explicit = owners[0], primary = artists[0]!
  const owner = explicit?.[0] ?? primary[0]
  if (!valid(owner) || !validCredit(owner) || compilation.test(owner) || (!explicit && primary[1] < n * 0.6)) return null
  const byTag = sequence(rows.map(r => r[4]))
  const byFile = sequence(rows.map(r => Number(/^\s*(\d{1,3})\D/u.exec(leaf(r[0]))?.[1]) || null))
  // 局部扫描超时会留下少量缺号。只有标签与文件名逐首相符才接受这种缺口。
  const numbers = rows.map(r => r[4] ?? 0)
  const sparse = n >= 10 && new Set(numbers).size === n && Math.min(...numbers) === 1
    && Math.max(...numbers) <= n + Math.floor(n / 10)
    && rows.every(r => Number(/^\s*(\d{1,3})\D/u.exec(leaf(r[0]))?.[1]) === r[4])
  if (new Set(rows.map(r => leaf(r[0]).split('.').pop()?.toLowerCase())).size > 1) return null
  if (!byTag && !byFile && !sparse) {
    // 无曲号的分发文件只接受严格的“艺人 - 专辑 年份”目录和每首独立的同名曲标。
    const match = /^(.+?)\s+[-–—]\s+(.+?)\s+(?:19|20)\d{2}(?:\s.*)?$/u.exec(folder)
    if (!match || !valid(match[2]!) || tidy(match[1]!) !== tidy(owner) || primary[1] !== n || names.length !== n
      || !rows.every(r => !r[4] && r[7] === '[]' && tidy(r[6] ?? '').startsWith(tidy(r[1] ?? ''))
        && tidy(leaf(r[0]).replace(/\.[^.]+$/u,'')).endsWith(tidy(owner)))) return null
    return { title: match[2]!, owner, versions: '[]' }
  }
  if (byTag) {
    const fileNumbers = rows.map(r => Number(/^\s*(\d{1,3})\D/u.exec(leaf(r[0]))?.[1]) || null)
    if (fileNumbers.every(Boolean) && new Set(fileNumbers).size !== n) return null
  }
  if (!byTag && rows.some(r => r[4] != null && Number(/^\s*(\d{1,3})\D/u.exec(leaf(r[0]))?.[1]) !== r[4])) return null
  const inFolder = (s: string) => tidy(s).length >= 3 && tidy(folder).includes(tidy(s))
  const [title, hits] = names[0]!
  if (!valid(title) || hits < 2) return null
  const fragmented = names.length >= 4 && names.filter(([,count]) => count === 1).length >= Math.ceil(n * 0.25)
  const supported = inFolder(title) || (explicit?.[1] === n && primary[1] >= n * 0.6 && hits >= n / 3)
  if (hits < n * 0.75 && !(fragmented && supported && hits >= n * 0.14)) return null
  if (!explicit && !inFolder(title) && primary[1] < n * 0.8) return null
  // 两套相近版名、重复曲序或相互竞争的发行不能被多数票吞掉。
  const stem = (value: string) => tidy(value.replace(/\s*[(（[【].*$/u, '').split(special)[0] ?? '')
  if (names.some(([other,count]) => other !== title && (count >= Math.max(2, hits * 0.7)
    || (special.test(other + ' ' + title) && stem(other) === stem(title))))) return null
  if (rows.some(r => r[1]?.trim() && r[1].trim() !== title && special.test(r[1]))) return null
  const versions = rows.find(r => r[1]?.trim() === title)![7]
  if (rows.some(r => r[7] !== versions)) return null
  return { title, owner, versions }
}
// 附加检索关系不改变表演者标签。目录和文件署名交叉印证，
// 具名团体公演按合集收录，不能把每个成员的歌都署成团体。
export function missingArtistLink(relative: string, albumArtists: string[]): string | undefined {
  const parts = relative.split('/')
  if (parts.length < 2 || albumArtists.length > 1 || parts.some(s => compilation.test(s))) return
  const folder = parts[0]!.replace(/^\s*\[(?:hi-?res|wav|flac|dsd)\]\s*/iu,'').trim()
  const concert = /^([\p{L}][\p{L}\p{N} .-]{1,48})音乐合集$/u.exec(folder)
  const owner = concert && parts[1] === '公演音源' ? concert[1]!.trim() : folder
  if (!valid(owner) || !validCredit(owner) || tidy(owner).length < 2 || /^\d+$/u.test(owner)
      || /^(?:unknown|未知|其他|原声|古典|纯音乐|华语|日韩|欧美|爵士|专辑|音乐|music|artist|artists|soundtrack|ost|cd\d*)$/iu.test(owner)) return
  if (albumArtists.length) return tidy(owner) === tidy(albumArtists[0]!) ? albumArtists[0] : undefined
  if (concert) return parts[1] === '公演音源' ? owner : undefined
  const file = leaf(relative).replace(/^\d{1,3}[ ._-]+/u,'')
  const prefix = file.split(/\.\s*-\s*\.|\s+[-–—]\s+|-\.\[/u)
  return prefix.length > 1 && tidy(prefix[0]!) === tidy(owner) ? owner : undefined
}

/** 在核对原始事实之后才应用修正，保留明确客串、多人标签和原始详情。 */
export function releaseTrackMetadata(metadata: LocalMetadata, relative: string, album: Pick<LocalAlbumSummary, 'id' | 'rootId' | 'title' | 'artists' | 'editionId'>): LocalMetadata {
  const dir = relative.slice(0, Math.max(0, relative.lastIndexOf('/')))
  const inferred = album.editionId === null && album.id === classifiedAlbumKey(album.rootId, dir, album.title)
  const next = { ...metadata }
  const artist = metadata.artist ?? ''
  let credit = recoverAdvertisedArtist(relative, artist, metadata.albumArtist)
  if (inferred) {
    const owner = album.artists[0]
    next.album = album.title
    if (owner && !metadata.albumArtist && !metadata.albumArtists?.length) next.albumArtist = owner
    // 目录能确定专辑归属，不能据此否定独唱嘉宾的原始署名。
    if (owner && !credit && !metadata.artists?.some(validCredit)) credit = owner
  }
  if (next.artists?.some(name => !validCredit(name))) {
    const kept = next.artists.filter(validCredit)
    if (kept.length) next.artists = kept
    else delete next.artists
  }
  if (!validCredit(credit)) credit = next.artists?.[0] ?? ''
  if (!inferred && credit === artist && next.artists === metadata.artists) return metadata
  if (credit !== artist) {
    if (credit) next.artist = credit
    else delete next.artist
    if (next.artists) {
      const others = next.artists.filter(a => a !== artist && !isAd(a))
      const names = [...new Set(credit ? [credit, ...others] : others)]
      if (names.length) next.artists = names
      else delete next.artists
    }
  }
  return isLocalMetadata(next) ? next : metadata
}
