import { createHash } from 'node:crypto'
import { isLocalCatalogText, isLocalMetadata, type LocalAlbumSummary, type LocalMetadata } from '@music-bridge/contracts'
import { canonicalNameCandidateKey, cleanAlbumName, extractVersionTokens } from '../../library/local-name-rules.js'

/** 只用于派生视图。发布版本变化时，已持久化的艺人关系也必须重新计算。 */
export const classificationVersion = 'release-credits-7'
// 索引规则更新不能改变同一目录已有的专辑标识。
const albumIdentityVersion = 'release-credits-1'
export const validCredit = (name: string) => !/^[?？\uFFFD]{2,}$/u.test(name.trim())
export type ReleaseEvidence = [relative: string, album: string | null, artist: string | null, owner: string | null,
  track: number | null, disc: number | null, title: string | null, versions: string]
export interface DirectoryRelease { title: string; owner: string | null; versions: string; discFromAlbumTag?: boolean }
export interface MultiDiscInput { directory: string; discNumber: number; rows: ReleaseEvidence[] }
export interface MultiDiscRelease { title: string; owner: string | null; versions: string }
const tidy = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const leaf = (s: string) => s.slice(s.lastIndexOf('/') + 1)
const compilation = /(?:单曲|單曲|新单|散曲|杂曲|大集合|合辑|合輯|群星|群星合集|群星精选|群星精選|各種藝人|多位艺人|\b(?:v[.]?a[.]?|various(?: artists)?|singles?|sampler|compilation|playlist|top\s*\d+|discography)\b)/iu
const special = /(?:remaster(?:ed)?|deluxe|anniversary|mono|stereo|expanded|special edition|sacd|hi-res|dsd|flac|24bit|16bit|vinyl|gold cd|shm-cd|日版|美版|欧版|港版|台版|黑胶|母带|instrumental|伴奏|重[製制]|豪华|限定|纪念版|\b(?:cd|disc)\s*\d+)/iu
const strictMasterMarker = /(?:remaster(?:ed)?|deluxe|mono|stereo|sacd|hi-res|dsd|24bit|16bit|gold cd|shm-cd|母带|重[製制]|豪华版)/iu
/** 强物理规格/母盘冲突标记：绝不可在同目录中跨规格吞并（如 SACD / DSD / SHM-CD / 24bit / Mono）。 */
const hardPhysicalFormatMarker = /(?:sacd|dsd|shm-?cd|24bit|16bit|mono|stereo|xr-?cd|k2hd|lpcd)/iu
const relation = /(?:\b(?:feat(?:uring)?|ft|with|duet)\b|合唱|合奏|合作|[、;；&＆+]|\s[/×x]\s)/iu
const DISC_FOLDER_RE = /^(?:cd|disc|disk|d|碟|盘|盤)\s*0*([1-9]\d{0,2})$/iu
/** 从专辑标题或子碟文件夹名提取明确碟号（CD1 / Disc 2 / Disc.1 / 碟1），绝不误匹配 2CD / 3CD 盒装总数。 */
const ALBUM_DISC_MARKER_RE = /(?:^|[^\p{L}\p{N}])(?:cd|disc|disk|碟|盘|盤)[\s._-]*0*([1-9]\d?)(?=$|[^\p{N}])/iu
const SPLIT_TRACK_FILENAME_RE = /^\s*(?:track\s*)?\d{1,3}(?:[\s._\-、]|$)/iu
const isAd = (s: string) => /(?:https?:\/\/|www\.|\b[\da-z-]+\.(?:com|net|org|cn)\b)/iu.test(s) && /(?:分享|下载|资源|·ÖÏí|^\[|^https?:\/\/)/iu.test(s)
const valid = (s: string) => !!s && isLocalCatalogText(s) && !isAd(s)

export function extractAlbumDiscNumber(value: string | null | undefined): number | null {
  if (!value) return null
  const match = ALBUM_DISC_MARKER_RE.exec(value.normalize('NFKC'))
  if (!match) return null
  const num = Number(match[1])
  return Number.isSafeInteger(num) && num >= 1 && num <= 32 ? num : null
}

/** 识别同目录中已按曲序切分的单曲成员，用于将无曲号整轨备份镜像（whole-disc-split）排除出分轨发行推断。 */
export function isSplitTrackEvidence(relative: string, track: number | null): boolean {
  return track !== null || SPLIT_TRACK_FILENAME_RE.test(leaf(relative))
}

export function isWholeDiscBackupEvidence(relative: string, rawAlbum: string | null | undefined, track: number | null): boolean {
  if (track !== null) return false
  const name = leaf(relative)
  if (SPLIT_TRACK_FILENAME_RE.test(name)) return false
  return !rawAlbum?.trim() || /^cdimage\./iu.test(name)
}

export function parseDiscDirectoryNumber(segment: string): number | null {
  const cleaned = segment.normalize('NFKC').trim().replace(/[_-]+/gu, ' ').trim()
  const match = DISC_FOLDER_RE.exec(cleaned)
  if (!match) return null
  const num = Number(match[1])
  return Number.isSafeInteger(num) && num >= 1 && num <= 99 ? num : null
}

/** 识别明确子碟目录（如 CD1 / Disc 2，或同发行父目录下共享主干的具名子碟目录如「88~89演唱会精选 CD1」）并解析其父级发行目录与碟号。 */
export function releaseParentDirectory(directory: string): { parentDir: string; discNumber: number } | null {
  const slash = directory.lastIndexOf('/')
  if (slash <= 0) return null
  const segment = directory.slice(slash + 1)
  const parentDir = directory.slice(0, slash)
  if (!parentDir || compilation.test(leaf(parentDir))) return null
  const directDisc = parseDiscDirectoryNumber(segment)
  if (directDisc !== null) return { parentDir, discNumber: directDisc }
  // 具名子碟目录必须位于至少两级路径的专辑父目录下（绝不落到歌手根目录），且与父目录共享专辑主干。
  if (!parentDir.includes('/')) return null
  const namedDisc = extractAlbumDiscNumber(segment)
  if (namedDisc === null) return null
  const parentLeaf = leaf(parentDir)
  const parentStem = albumStemKey(parentLeaf)
  const childStem = albumStemKey(segment)
  if (parentStem.length < 3 || childStem.length < 3) return null
  if (!childStem.includes(parentStem) && !parentStem.includes(childStem)) return null
  return { parentDir, discNumber: namedDisc }
}

/** 仅用于内部匹配同一发行的展示差异（如“纪录/记录”、“辑/集”、“選/选”、“脈/脉”、EAC 命名 `艺人.-.[专辑]`、书名号与尾注括号），绝不改变展示原文。 */
function albumStemKey(value: string, owner?: string): string {
  const eacMatch = /^.+?\s*\.\s*-\s*\.\s*\[([^\]]{2,96})\]/u.exec(value.trim())
  const base = eacMatch ? eacMatch[1]! : value
  const unwrapped = stripDiscSuffix(base)
    .replace(/[《》〈〉「」『』]/gu, ' ')
    .replace(/^\s*(?:19|20)\d{2}(?:[.\-/]\d{1,2}(?:[.\-/]\d{1,2})?)?\s*[-–—._]\s*/u, '')
    .replace(/(?:\s*[(（[【][^()（）[\]【】]{1,48}[)）\]】])+\s*$/gu, '')
    .trim()
  const cleaned = cleanAlbumName(unwrapped, owner)
  return canonicalNameCandidateKey(cleaned)
    .replace(/纪录/gu, '记录')
    .replace(/选辑/gu, '选集')
    .replace(/精选辑/gu, '精选集')
    .replace(/選/gu, '选')
    .replace(/脈/gu, '脉')
    .replace(/專/gu, '专')
    .replace(/輯/gu, '辑')
    .replace(/紀/gu, '纪')
    .replace(/樂/gu, '乐')
    .replace(/題/gu, '题')
    .replace(/orchestral/gu, 'orchestra')
}

export function stripDiscSuffix(title: string): string {
  let out = title.trim()
  // 移除括号内纯碟号，例如 "(CD1)", "[Disc 2]", "（碟1）"
  out = out.replace(/\s*[(（[【]\s*(?:cd|disc|disk|碟|盘|盤)\s*0*[1-9]\d?\s*[)）\]】]/giu, '')
  // 移除夹在分隔符中间的碟号，例如 "张国荣精精精选.Disc1.华星" -> "张国荣精精精选.华星"
  out = out.replace(/([.\s_-]+)(?:cd|disc|disk|碟|盘|盤)\s*0*[1-9]\d?(?=[.\s_(\[（【-]|$)/giu, (_, sep: string) => (sep.includes('.') ? '.' : ' '))
  // 移除紧贴结尾的碟号，例如 "张国荣告别乐坛演唱会Disc1"
  out = out.replace(/(?:^|(?<=[\p{L}\p{N})）\]】]))\s*(?:cd|disc|disk|碟|盘|盤)\s*0*[1-9]\d?\s*$/giu, '')
  out = out.replace(/\.\.+/gu, '.').replace(/\s{2,}/gu, ' ').replace(/^[.\s_-]+|[.\s_-]+$/gu, '')
  return out || title.trim()
}

function folderEditionVersions(folderName: string): string[] {
  // 去掉书名号《》后再提取版次词，避免把整个《专辑名（2010香港特别版）》误识别为一条额外版次标签。
  const unwrapped = folderName.replace(/[《》〈〉「」『』]/gu, ' ')
  const tokens = extractVersionTokens(unwrapped, 'album')
    .filter(token => token.kind === 'edition' && !/^(?:\d+\s*cd|cd\s*\d+|disc\s*\d+|disk\s*\d+|原抓|抓轨|整轨|分轨|无损)$/iu.test(token.raw.trim()))
    .map(token => token.raw.trim())
    .filter(Boolean)
  return [...new Set(tokens)].sort()
}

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

export function isClassifiedAlbumForRelative(
  album: Pick<LocalAlbumSummary, 'id' | 'rootId' | 'title' | 'editionId'>,
  relative: string,
): boolean {
  if (album.editionId !== null) return false
  const dir = relative.slice(0, Math.max(0, relative.lastIndexOf('/')))
  if (album.id === classifiedAlbumKey(album.rootId, dir, album.title)) return true
  const parentInfo = releaseParentDirectory(dir)
  return parentInfo !== null && album.id === classifiedAlbumKey(album.rootId, parentInfo.parentDir, album.title)
}

function ranked(values: string[]) {
  const counts = new Map<string,number>()
  for (const s of values) if (s) counts.set(s, (counts.get(s) ?? 0) + 1)
  return [...counts.entries()].sort((a,b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
}
function sequence(values: (number | null)[]) {
  return new Set(values).size === values.length && values.every(n => n !== null && Number.isInteger(n) && n >= 1 && n <= values.length)
}
function fileTrackNumber(relative: string): number | null {
  const name = leaf(relative)
  // 支持 `1-01 歌名.flac` / `2-04.flac` 碟号-曲序前缀，以及常规 `01 歌名.flac`
  const discTrack = /^\s*\d{1,2}\s*[-._]\s*(\d{1,3})\D/u.exec(name)
  if (discTrack) return Number(discTrack[1]) || null
  return Number(/^\s*(\d{1,3})\D/u.exec(name)?.[1]) || null
}

function validTrackSequence(rows: readonly ReleaseEvidence[]): boolean {
  const n = rows.length
  if (n === 0) return false
  const byTag = sequence(rows.map(r => r[4]))
  const byFile = sequence(rows.map(r => fileTrackNumber(r[0])))
  const numbers = rows.map(r => r[4] ?? 0)
  const sparse = n >= 10 && new Set(numbers).size === n && Math.min(...numbers) === 1
    && Math.max(...numbers) <= n + Math.floor(n / 10)
    && rows.every(r => fileTrackNumber(r[0]) === r[4])
  if (!byTag && !byFile && !sparse) return false
  if (byTag) {
    const fileNumbers = rows.map(r => fileTrackNumber(r[0]))
    if (fileNumbers.every(Boolean) && new Set(fileNumbers).size !== n) return false
  }
  if (!byTag && rows.some(r => r[4] != null && fileTrackNumber(r[0]) !== r[4])) return false
  return true
}

function parseNonDiscVersions(rawJson: string): string[] {
  try {
    return (JSON.parse(rawJson) as string[])
      .map(t => t.trim())
      .filter(t => t && !/^(?:cd|disc|disk|碟|盘|盤)\s*\d+$/iu.test(t))
  } catch {
    return []
  }
}

function hasMutuallyConflictingVersions(sets: readonly string[][], allowedBase: ReadonlySet<string>): boolean {
  const nonEmpty = sets.filter(s => s.length > 0)
  if (nonEmpty.length < 2) return false
  for (const set of nonEmpty) {
    const extras = set.filter(v => !allowedBase.has(v))
    for (const other of nonEmpty) {
      if (other === set) continue
      const otherSet = new Set(other)
      const otherExtras = other.filter(v => !allowedBase.has(v))
      if (extras.some(v => !otherSet.has(v)) && otherExtras.some(v => !new Set(set).has(v))) {
        return true
      }
    }
  }
  return false
}

/** 仅在同一物理目录内推断。目录名、曲序和署名共同佐证，明确的版本与人工覆盖优先。 */
export function inferDirectoryRelease(directory: string, rawRows: ReleaseEvidence[]): DirectoryRelease | null {
  if (rawRows.some(r => r[0].length > 4096) || rawRows.reduce((size,r) => size + r.reduce<number>((v,x) => v + (typeof x === 'string' ? x.length : 0), 0),0) > 262144) return null
  const folder = leaf(directory)
  const discInfo = releaseParentDirectory(directory)
  const contextFolder = discInfo ? leaf(discInfo.parentDir) : folder
  if (!folder || !contextFolder || compilation.test(folder) || compilation.test(contextFolder)) return null

  // 若目录内同时包含 >=4 首分轨曲目与无标签无曲号的整轨备份镜像（whole-disc-split），仅对分轨成员做发行推断。
  const backupRows = rawRows.filter(r => isWholeDiscBackupEvidence(r[0], r[1], r[4]))
  const splitRows = backupRows.length > 0 && backupRows.length <= 8 && rawRows.length - backupRows.length >= 4
    ? rawRows.filter(r => !isWholeDiscBackupEvidence(r[0], r[1], r[4]))
    : rawRows
  const rows = splitRows
  const n = rows.length
  if (n < 2 || n > 200) return null

  const names = ranked(rows.map(r => r[1]?.trim() ?? ''))
  if (!names.length || (names.length === 1 && names[0]![1] === n)) return null
  const owners = ranked(rows.map(r => r[3]?.trim() ?? ''))
  const artists = ranked(rows.map(r => r[2]?.trim() ?? ''))

  // 路径 A-0a / A-0b：同一物理目录内仅因大小写/全半角/空白差异（如 ...3mm vs ...3MM、START:DASH!! vs START：DASH！！）
  // 或部分带曲序的分轨成员漏写专辑标签（如第 2 轨无 album 标签、其余 11 轨同名）而裂卡时，直接按主标题归并；
  // 支持 2–3 首单曲及同目录跨封装（如 FLAC + M4A），但严格拒绝存在互斥版次冲突的目录，且多艺人合辑保持 owner=null。
  const normAlbumKey = (value: string) => value
    .normalize('NFKC')
    .trim()
    .replace(/\s*([/:：])\s*/gu, '$1')
    .replace(/\s+/gu, ' ')
    .toLocaleLowerCase('und')
  const nonEmptyAlbumRows = rows.filter(r => (r[1]?.trim() ?? '').length > 0)
  const emptyAlbumRows = rows.filter(r => (r[1]?.trim() ?? '').length === 0)
  if (nonEmptyAlbumRows.length >= 1) {
    const normNonEmpty = new Set(nonEmptyAlbumRows.map(r => normAlbumKey(r[1]!.trim())))
    if (normNonEmpty.size === 1) {
      const folderVerSet = new Set(folderEditionVersions(contextFolder))
      const rowVerSets = nonEmptyAlbumRows.map(r => parseNonDiscVersions(r[7]))
      const hasVerConflict = hasMutuallyConflictingVersions(rowVerSets, folderVerSet)
      const caseOnlyDiff = emptyAlbumRows.length === 0 && names.length > 1
      const missingAlbumSplitOnly = emptyAlbumRows.length > 0 && emptyAlbumRows.every(r => isSplitTrackEvidence(r[0], r[4]))
      if ((caseOnlyDiff || missingAlbumSplitOnly) && !hasVerConflict) {
        const majorityTitle = names[0]![0]
        if (valid(majorityTitle)) {
          const singleOwner = owners.length === 1 && owners[0]![1] === n && valid(owners[0]![0]) && validCredit(owners[0]![0]) && !compilation.test(owners[0]![0])
            ? owners[0]![0]
            : (owners.length === 0 && artists.length > 0 && artists[0]![1] === n && valid(artists[0]![0]) && validCredit(artists[0]![0]) && !compilation.test(artists[0]![0]) ? artists[0]![0] : null)
          const allVers = new Set<string>(rowVerSets.flat())
          return { title: majorityTitle, owner: singleOwner, versions: JSON.stringify([...allVers].sort()) }
        }
      }
    }
  }

  if (n < 4) return null
  if (new Set(rows.map(r => leaf(r[0]).split('.').pop()?.toLowerCase())).size > 1) return null
  if (owners.length > 1 || !artists.length) return null
  const explicit = owners[0], primary = artists[0]!
  const tidyOwnerMatch = (artistRaw: string, targetOwner: string): boolean => {
    const target = tidy(targetOwner)
    if (!target) return false
    const clean = artistRaw.trim()
    if (!clean) return false
    if (tidy(clean) === target) return true
    return clean
      .split(/\s*(?:[,，、/&＆+]|(?:\b(?:feat(?:uring)?|ft|with)\b\.?))\s*/iu)
      .some(part => tidy(part) === target)
  }
  // 古典多乐章专辑常见“乐团/指挥 + 独奏者”前缀分化（如 Karajan Berlin Philharmonic vs Karajan Berlin Philharmonic + Rostropovich），
  // 仅当全部 n 轨均有非空艺人且 100% 共享同一长度 >=12 的公共乐团/指挥前缀，且每轨 ALBUM 互不相同（错写入乐章名）时采信。
  let sharedEnsembleOwner: string | null = null
  if (!explicit && names.length === n && artists.length >= 2 && artists.length <= 4 && rows.every(r => (r[2]?.trim() ?? '').length > 0)) {
    const shortest = [...artists].map(([name]) => name).sort((a, b) => a.length - b.length)[0]!
    const shortTidy = tidy(shortest)
    if (shortTidy.length >= 12 && valid(shortest) && validCredit(shortest) && !compilation.test(shortest)
      && rows.every(r => tidy(r[2]!).startsWith(shortTidy))) {
      sharedEnsembleOwner = shortest
    }
  }
  const owner = explicit?.[0] ?? sharedEnsembleOwner ?? primary[0]
  const ownerArtistCount = rows.filter(r => tidyOwnerMatch(r[2] ?? '', owner)).length
  const nonEmptyArtistCount = rows.filter(r => (r[2]?.trim() ?? '').length > 0).length
  const parentFolderName = directory.includes('/') ? leaf(directory.slice(0, directory.lastIndexOf('/'))) : ''
  const ownerMatchesParentFolder = parentFolderName.length > 0 && tidy(parentFolderName) === tidy(owner)
  const wavPartialArtistOk = !explicit && ownerMatchesParentFolder && nonEmptyArtistCount >= 4 && ownerArtistCount >= nonEmptyArtistCount * 0.65
  if (!valid(owner) || !validCredit(owner) || compilation.test(owner) || (!explicit && !sharedEnsembleOwner && ownerArtistCount < n * 0.6 && !wavPartialArtistOk)) return null

  // 路径 A-3a：同一物理目录内平铺多碟（标签仅因 CD1 / CD2 / Disc 1 / Disc 2 后缀拆分为多张专辑，如 2CD/3CD/4CD 发烧目录）。
  const albumDiscPairs = rows.map(r => ({ row: r, disc: extractAlbumDiscNumber(r[1]) }))
  if (albumDiscPairs.every(p => p.disc !== null)) {
    const byDisc = new Map<number, ReleaseEvidence[]>()
    for (const { row, disc } of albumDiscPairs) {
      const list = byDisc.get(disc!) ?? []
      list.push(row)
      byDisc.set(disc!, list)
    }
    const discNums = [...byDisc.keys()].sort((a, b) => a - b)
    const contiguousDiscs = discNums.length >= 2 && discNums.length <= 16
      && discNums[0] === 1 && discNums[discNums.length - 1] === discNums.length
    if (contiguousDiscs && [...byDisc.values()].every(dRows => dRows.length >= 2 && validTrackSequence(dRows))) {
      const stems = new Set(rows.map(r => albumStemKey(r[1]?.trim() ?? '', owner)).filter(Boolean))
      if (stems.size === 1) {
        const folderVerSet = new Set(folderEditionVersions(contextFolder))
        const discVerSets = [...byDisc.values()].map(dRows => [...new Set(dRows.flatMap(r => parseNonDiscVersions(r[7])))].sort())
        if (!hasMutuallyConflictingVersions(discVerSets, folderVerSet)) {
          const strippedTitles = ranked(rows.map(r => stripDiscSuffix(r[1]!.trim())))
          const mergedTitle = strippedTitles[0]?.[0] ?? ''
          if (valid(mergedTitle)) {
            const allVers = new Set<string>([...folderVerSet, ...discVerSets.flat()])
            return { title: mergedTitle, owner, versions: JSON.stringify([...allVers].sort()), discFromAlbumTag: true }
          }
        }
      }
    }
  }

  // 路径 A-3b：同一物理目录内显式多碟号（disc=1, 2, ...），每碟均具合法连贯曲序（≥2 首）或跨碟连贯 1..N。
  const explicitDiscSet = new Set(rows.map(r => r[5] ?? 1))
  let multiDiscSeqValid = false
  if (explicitDiscSet.size > 1) {
    if (rows.some(r => r[5] === null)) return null
    const byDisc = new Map<number, ReleaseEvidence[]>()
    for (const r of rows) {
      const d = r[5]!
      const list = byDisc.get(d) ?? []
      list.push(r)
      byDisc.set(d, list)
    }
    const discNums = [...byDisc.keys()].sort((a, b) => a - b)
    const contiguous = discNums.length >= 2 && discNums.length <= 16 && discNums[0] === 1 && discNums[discNums.length - 1] === discNums.length
    if (!contiguous || [...byDisc.values()].some(dRows => dRows.length < 2)) return null
    const perDiscValid = [...byDisc.values()].every(dRows => validTrackSequence(dRows))
    const globalValid = validTrackSequence(rows)
    if (!perDiscValid && !globalValid) return null
    multiDiscSeqValid = true
  }

  const byTag = sequence(rows.map(r => r[4]))
  const byFile = sequence(rows.map(r => Number(/^\s*(\d{1,3})\D/u.exec(leaf(r[0]))?.[1]) || null))
  // 局部扫描超时会留下少量缺号。只有标签与文件名逐首相符才接受这种缺口。
  const numbers = rows.map(r => r[4] ?? 0)
  const sparse = n >= 10 && new Set(numbers).size === n && Math.min(...numbers) === 1
    && Math.max(...numbers) <= n + Math.floor(n / 10)
    && rows.every(r => Number(/^\s*(\d{1,3})\D/u.exec(leaf(r[0]))?.[1]) === r[4])
  if (!multiDiscSeqValid && !byTag && !byFile && !sparse) {
    // 无曲号的分发文件只接受严格的“艺人 - 专辑 年份”目录和每首独立的同名曲标。
    const match = /^(.+?)\s+[-–—]\s+(.+?)\s+(?:19|20)\d{2}(?:\s.*)?$/u.exec(folder)
    if (!match || !valid(match[2]!) || tidy(match[1]!) !== tidy(owner) || primary[1] !== n || names.length !== n
      || !rows.every(r => !r[4] && r[7] === '[]' && tidy(r[6] ?? '').startsWith(tidy(r[1] ?? ''))
        && tidy(leaf(r[0]).replace(/\.[^.]+$/u,'')).endsWith(tidy(owner)))) return null
    return { title: match[2]!, owner, versions: '[]' }
  }
  if (!multiDiscSeqValid && byTag) {
    const fileNumbers = rows.map(r => Number(/^\s*(\d{1,3})\D/u.exec(leaf(r[0]))?.[1]) || null)
    if (fileNumbers.every(Boolean) && new Set(fileNumbers).size !== n) return null
  }
  if (!multiDiscSeqValid && !byTag && rows.some(r => r[4] != null && Number(/^\s*(\d{1,3})\D/u.exec(leaf(r[0]))?.[1]) !== r[4])) return null

  const contextFolderTidy = tidy(contextFolder)
  const inFolder = (s: string) => tidy(s).length >= 3 && contextFolderTidy.includes(tidy(s))
  const [title, hits] = names[0]!
  if (!valid(title)) return null

  // 强物理规格冲突检查：若目录名本身未注明该物理规格，而曲目混入 SACD/DSD/SHM-CD/24bit/Mono 等物理规格，严格拒绝合并。
  const hasHardFormatConflict = (targetRows: readonly ReleaseEvidence[], skipTitle?: string) => !discInfo && targetRows.some(r => {
    const raw = r[1]?.trim() ?? ''
    if (skipTitle && raw === skipTitle) return false
    const tokens = r[7] ?? '[]'
    return (hardPhysicalFormatMarker.test(raw) || (tokens !== '[]' && hardPhysicalFormatMarker.test(tokens)))
      && !hardPhysicalFormatMarker.test(contextFolder)
  })
  const stem = (value: string) => tidy(value.replace(/\s*[(（[【].*$/u, '').split(special)[0] ?? '')

  // 路径 A-1：同一物理发行内的标签主体与发行目录名高度一致（≥70%，子碟或全同 albumArtist 时 ≥50%），
  // 仅因刮削工具混写了标点差异、简繁变体（纪录/记录）或零散刮削版次后缀（如主打精华版/黑胶版/珍藏盤/Anniversary）导致拆卡。
  const folderStem = albumStemKey(contextFolder, owner)
  const titleStem = albumStemKey(title, owner)
  const cjkFolderExactMatch = folderStem.length >= 2 && /[\u3400-\u9fff]/u.test(folderStem) && folderStem === titleStem && tidy(contextFolder).includes(tidy(owner))
  const folderMatchesTitle = cjkFolderExactMatch || (folderStem.length >= 4 && (
    folderStem === titleStem
    || (titleStem.length >= 4 && (folderStem.includes(titleStem) || titleStem.includes(folderStem)))
    || inFolder(title)
  ))
  const strongFolderOwner = explicit?.[1] === n || primary[1] >= n * 0.8 || wavPartialArtistOk || (cjkFolderExactMatch && (byTag || byFile) && primary[1] >= n * 0.6)
  if ((folderStem.length >= 4 || cjkFolderExactMatch) && strongFolderOwner) {
    const stemMatches = rows.filter(r => {
      const raw = r[1]?.trim() ?? ''
      if (!raw) return false
      const rs = albumStemKey(raw, owner)
      return rs === folderStem || (folderMatchesTitle && rs === titleStem)
    })
    const nonEmptyAlbums = rows.filter(r => (r[1]?.trim() ?? '').length > 0).length
    const requiredRatio = discInfo ? 0.6 : (explicit?.[1] === n && folderMatchesTitle ? 0.5 : 0.7)
    const wavPartialStemOk = wavPartialArtistOk && byFile && nonEmptyAlbums >= 4 && stemMatches.length >= Math.ceil(nonEmptyAlbums * 0.5) && stemMatches.length >= 5
    // 同名不同版的明确冲突（如「某专辑」与「某专辑 (Deluxe Edition)」混放且目录名未指定版次）仍保守拒绝。
    const hasSameStemEditionConflict = !discInfo && rows.some(r => {
      const raw = r[1]?.trim() ?? ''
      if (!raw || raw === title) return false
      return stem(raw) === stem(title) && strictMasterMarker.test(raw) && !strictMasterMarker.test(contextFolder)
    })
    if ((stemMatches.length >= Math.ceil(n * requiredRatio) || wavPartialStemOk) && !hasHardFormatConflict(rows) && !hasSameStemEditionConflict) {
      const cleanMatching = ranked(
        stemMatches
          .filter(r => r[7] === '[]')
          .map(r => stripDiscSuffix(r[1]!.trim())),
      )
      const folderClean = cleanAlbumName(contextFolder, owner)
      const chosenTitle = cleanMatching[0]?.[0] ?? (valid(folderClean) ? folderClean : stripDiscSuffix(title))
      if (valid(chosenTitle)) {
        const editionTokens = folderEditionVersions(contextFolder)
        return { title: chosenTitle, owner, versions: JSON.stringify(editionTokens) }
      }
    }
  }

  const singletons = names.filter(([,count]) => count === 1).length

  // 路径 A-4：明确书名号《专辑名》发行/精选集（如陈慧娴《永远是你的陈慧娴》、林子祥《精裝林子祥20》、姚璎格《意乱情迷》、曹格《曹小格》、KENNY G《凯丽金萨克斯·黄金珍藏版》），
  // 曲目被刮成各自原出处专辑，但目录名有完整《专辑名》+ 艺人印证 + 严格 1..N 曲序。
  const bookTitleMatch = /《([^《》]{2,64})》/u.exec(folder)
  if (bookTitleMatch && (byTag || byFile) && n >= 6 && names.length >= 4
    && (explicit?.[1] === n || (tidy(folder).includes(tidy(owner)) && ownerArtistCount >= n * 0.6))
    && !hasHardFormatConflict(rows)) {
    const bookTitle = bookTitleMatch[1]!.trim()
    if (valid(bookTitle) && !compilation.test(bookTitle)) {
      return { title: bookTitle, owner, versions: JSON.stringify(folderEditionVersions(contextFolder)) }
    }
  }

  // 路径 A-5：古典/器乐专辑将各乐章标题错写入每轨 ALBUM 标签（如 Richard Strauss《Also sprach Zarathustra》22 乐章拆成 22 张、柴可夫斯基/格里格 6 乐章拆成 6 张），
  // 全目录 100% 单一表演者/专辑艺人（或全部共享同一指挥/乐团前缀且 TITLE 仅含 1–3 个作品名并印证目录名）+ 每一轨 ALBUM 互不相同（names.length === n）+ 严格 1..N 曲序。
  const distinctTitles = ranked(rows.map(r => r[6]?.trim() ?? ''))
  const swappedWorkTitleMatchesFolder = sharedEnsembleOwner !== null
    && distinctTitles.length >= 1 && distinctTitles.length <= 3
    && distinctTitles.some(([workTitle]) => inFolder(workTitle))
  if (n >= 4 && names.length === n && (byTag || byFile)
    && (explicit?.[1] === n || primary[1] === n || swappedWorkTitleMatchesFolder)
    && !hasHardFormatConflict(rows)) {
    const baseFolderTitle = contextFolder.split(/[／|]/u)[0]?.trim() ?? contextFolder
    const cleanFolderTitle = cleanAlbumName(baseFolderTitle, owner) || baseFolderTitle
    if (valid(cleanFolderTitle) && !compilation.test(cleanFolderTitle)) {
      return { title: cleanFolderTitle, owner, versions: JSON.stringify(folderEditionVersions(contextFolder)) }
    }
  }

  if (hits < 2) return null
  const fragmented = names.length >= 4 && singletons >= Math.ceil(n * 0.25)
  const supported = inFolder(title) || (explicit?.[1] === n && primary[1] >= n * 0.6 && hits >= n / 3)
  if (hits < n * 0.75 && !(fragmented && supported && hits >= n * 0.14)) return null
  if (!explicit && !inFolder(title) && primary[1] < n * 0.8) return null

  // 路径 A-2：高度碎片化的精选/演唱会发行（如杨千嬅 36 首被刮成 26 个散乱外语专辑、中岛美嘉 44 首被刮成 34 个原专辑），
  // 过半曲目为孤立原专辑标签，主标签与目录名完全印证、无物理规格冲突或同主干版次冲突时，归并回该完整发行。
  const strongOwnerForFragmented = explicit?.[1] === n || primary[1] >= n * 0.8 || (byTag && byFile && n >= 16 && primary[1] >= n * 0.6)
  const highlyFragmentedSingleDisc = names.length >= 8 && singletons >= Math.ceil(n * 0.5) && inFolder(title) && strongOwnerForFragmented
  if (names.some(([other,count]) => other !== title && (count >= Math.max(2, hits * 0.7)
    || (special.test(other + ' ' + title) && stem(other) === stem(title))))) return null
  if (highlyFragmentedSingleDisc) {
    const versions = rows.find(r => r[1]?.trim() === title)![7]
    if (hasHardFormatConflict(rows, title)) return null
    // 若孤立错刮曲目（例如把杨千嬅一首歌误刮成 Frozen 2 Deluxe）的艺人已完全偏离全辑一致的 albumArtist，不将其误判为同辑版次冲突。
    const hasGenuineMasterConflict = rows.some(r => {
      const raw = r[1]?.trim() ?? ''
      if (!raw || raw === title) return false
      const isStrayForeignScrape = explicit?.[1] === n && tidy(r[2] ?? '') !== tidy(owner) && stem(raw) !== stem(title)
      if (isStrayForeignScrape) return hardPhysicalFormatMarker.test(raw) || hardPhysicalFormatMarker.test(r[7])
      return strictMasterMarker.test(raw) || (r[7] !== versions && strictMasterMarker.test(r[7]))
    })
    if (hasGenuineMasterConflict) return null
    return { title, owner, versions }
  }
  const strongConsensusWithExplicitOwner = explicit?.[1] === n && (byTag || byFile) && hits >= n * 0.75
  if (rows.some(r => {
    const raw = r[1]?.trim() ?? ''
    if (!raw || raw === title) return false
    if (strongConsensusWithExplicitOwner) {
      return hardPhysicalFormatMarker.test(raw) || (special.test(raw) && stem(raw) === stem(title))
    }
    return special.test(raw)
  })) return null
  const versions = rows.find(r => r[1]?.trim() === title)![7]
  if (!strongConsensusWithExplicitOwner && rows.some(r => r[7] !== versions)) return null
  if (strongConsensusWithExplicitOwner && hasHardFormatConflict(rows, title)) return null
  return { title, owner, versions }
}

/**
 * 方案 B：仅合并同父级发行目录下的兄弟子碟目录（如 CD1/CD2/CD3/CD4、Disc 1/Disc 2）。
 * 严格要求：同一物理格式、互不重复碟号、各碟主体专辑名一致、无冲突版本标识；
 * 绝不跨独立发行目录合并（如 2006 [4CD] 与 2010 [3CD] 始终独立）。
 */
export function inferMultiDiscRelease(parentDir: string, discs: readonly MultiDiscInput[]): MultiDiscRelease | null {
  const parentFolder = leaf(parentDir)
  if (!parentDir || !parentFolder || compilation.test(parentFolder)) return null
  if (discs.length < 2 || discs.length > 32) return null

  const sortedDiscs = [...discs].sort((a, b) => a.discNumber - b.discNumber || (a.directory < b.directory ? -1 : a.directory > b.directory ? 1 : 0))
  const seenDiscNumbers = new Set<number>()
  const allExts = new Set<string>()
  let totalTracks = 0
  let totalBytes = 0

  for (const d of sortedDiscs) {
    if (!Number.isSafeInteger(d.discNumber) || d.discNumber < 1 || d.discNumber > 99) return null
    if (seenDiscNumbers.has(d.discNumber)) return null
    seenDiscNumbers.add(d.discNumber)
    if (!d.rows.length || d.rows.length > 200) return null
    totalTracks += d.rows.length
    if (totalTracks > 1000) return null
    for (const r of d.rows) {
      if (r[0].length > 4096) return null
      totalBytes += r.reduce<number>((v, x) => v + (typeof x === 'string' ? x.length : 0), 0)
      if (totalBytes > 1_048_576) return null
      const ext = leaf(r[0]).split('.').pop()?.toLowerCase() ?? ''
      if (ext) allExts.add(ext)
    }
  }
  // 不同音频封装格式（如 WAV + FLAC 或 ISO + DSF）不自动合并。
  if (allExts.size > 1) return null

  // 推断是否具有单一一致主艺人（多艺人合辑/古典多独奏者则保持 owner=null，保留原始每轨艺人）。
  const allRows = sortedDiscs.flatMap(d => d.rows)
  const owners = ranked(allRows.map(r => r[3]?.trim() ?? ''))
  const artists = ranked(allRows.map(r => r[2]?.trim() ?? ''))
  let resolvedOwner: string | null = null
  if (owners.length === 1 && owners[0]![1] >= totalTracks * 0.8 && valid(owners[0]![0]) && validCredit(owners[0]![0]) && !compilation.test(owners[0]![0])) {
    resolvedOwner = owners[0]![0]
  } else if (owners.length <= 1 && artists.length > 0 && artists[0]![1] >= totalTracks * 0.8 && valid(artists[0]![0]) && validCredit(artists[0]![0]) && !compilation.test(artists[0]![0])) {
    resolvedOwner = artists[0]![0]
  }

  const folderClean = cleanAlbumName(parentFolder, resolvedOwner ?? undefined)
  const folderStem = albumStemKey(parentFolder, resolvedOwner ?? undefined)

  interface DiscSummary {
    title: string | null
    stem: string
    versions: string[]
  }
  const discSummaries: DiscSummary[] = []
  for (const d of sortedDiscs) {
    const names = ranked(d.rows.map(r => r[1]?.trim() ?? ''))
    if (names.length === 0) {
      // 全碟无专辑标签时允许以父目录名归并
      discSummaries.push({ title: null, stem: folderStem, versions: [] })
      continue
    }
    if (names.length === 1) {
      const rawTitle = names[0]![0]
      if (!valid(rawTitle)) return null
      const stripped = stripDiscSuffix(rawTitle)
      const parsedVersions = new Set<string>()
      for (const r of d.rows) {
        try {
          for (const tok of JSON.parse(r[7]) as string[]) {
            if (!/^(?:cd|disc|disk)\s*\d+$/iu.test(tok.trim())) parsedVersions.add(tok.trim())
          }
        } catch { /* ignore */ }
      }
      discSummaries.push({
        title: stripped,
        stem: albumStemKey(stripped, resolvedOwner ?? undefined),
        versions: [...parsedVersions].sort(),
      })
      continue
    }
    // 本碟内部有多个专辑标签：先交给单碟推断（方案 A）核验，若单碟本身都存在冲突则不合并。
    const plan = inferDirectoryRelease(d.directory, d.rows)
    if (plan) {
      const stripped = stripDiscSuffix(plan.title)
      let planVersions: string[] = []
      try {
        planVersions = (JSON.parse(plan.versions) as string[]).filter(tok => !/^(?:cd|disc|disk)\s*\d+$/iu.test(tok.trim()))
      } catch { /* ignore */ }
      discSummaries.push({
        title: stripped,
        stem: albumStemKey(stripped, resolvedOwner ?? undefined),
        versions: [...new Set(planVersions)].sort(),
      })
      continue
    }
    // 极少数 1–3 首附赠碟（如 Bonus CD）全部标签都共享同一主干名时也允许参与合并。
    if (d.rows.length < 4) {
      const stems = new Set(d.rows.map(r => albumStemKey(r[1]?.trim() ?? '', resolvedOwner ?? undefined)).filter(Boolean))
      if (stems.size === 1) {
        const stripped = stripDiscSuffix(names[0]![0])
        discSummaries.push({ title: stripped, stem: [...stems][0]!, versions: [] })
        continue
      }
    }
    return null
  }

  // 所有子碟必须共享同一个专辑主干名（防止把毫无关系的 CD1/CD2 强行合并）。
  const nonEmptyStems = new Set(discSummaries.map(s => s.stem).filter(Boolean))
  if (nonEmptyStems.size > 1) return null

  // 核查跨碟版次是否冲突：允许部分子碟漏写父目录已标注的版本词，但绝不合并互相冲突的两个明确版本（如日版 vs 美版）。
  const nonEmptyVersionSets = discSummaries.filter(s => s.versions.length > 0).map(s => s.versions)
  const mergedVersions = new Set<string>(folderEditionVersions(parentFolder))
  if (nonEmptyVersionSets.length > 1) {
    const union = new Set<string>(nonEmptyVersionSets.flat())
    for (const set of nonEmptyVersionSets) {
      // 若两个子碟各自包含对方完全没有的不同版次词（且非父目录自身版本词），视为版次冲突拒绝合并
      const extras = set.filter(v => !mergedVersions.has(v))
      for (const other of nonEmptyVersionSets) {
        if (other === set) continue
        const otherSet = new Set(other)
        const otherExtras = other.filter(v => !mergedVersions.has(v))
        if (extras.some(v => !otherSet.has(v)) && otherExtras.some(v => !new Set(set).has(v))) {
          return null
        }
      }
    }
    for (const v of union) mergedVersions.add(v)
  } else if (nonEmptyVersionSets.length === 1) {
    for (const v of nonEmptyVersionSets[0]!) mergedVersions.add(v)
  }

  const candidateTitles = ranked(discSummaries.map(s => s.title ?? '').filter(Boolean))
  const finalTitle = candidateTitles[0]?.[0] ?? (valid(folderClean) ? folderClean : parentFolder)
  if (!valid(finalTitle)) return null

  return {
    title: finalTitle,
    owner: resolvedOwner,
    versions: JSON.stringify([...mergedVersions].sort()),
  }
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
  const inferred = isClassifiedAlbumForRelative(album, relative)
  const next = { ...metadata }
  const artist = metadata.artist ?? ''
  let credit = recoverAdvertisedArtist(relative, artist, metadata.albumArtist)
  if (inferred) {
    const owner = album.artists.length === 1 ? album.artists[0] : undefined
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
