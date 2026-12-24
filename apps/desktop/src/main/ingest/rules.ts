import path from 'node:path'
import { simplify } from '../../shared/ingest-simplify.js'
import { ingestCategories, type Category, type IngestOptions } from '../../shared/ingest.js'

export class GateError extends Error {}
export function requireGate(ok: unknown, message: string): asserts ok {
  if (!ok) throw new GateError(message)
}
export const allowed = new Set(['wav','flac','dsf','mp3','ape','dff','aif','aiff','m4a'])
export const lossy = (codec: string) => codec === 'mp3' || codec === 'aac'
export const extension = (p: string) => path.extname(p).slice(1).toLowerCase()
export const norm = (text: string) => text.normalize('NFC').trim()
const ads = /\[?(?:60yp\.com|(?:https?:\/\/|www\.)[^\s\]]+|百度知道团队)\]?(?:分享)?/giu
const pollution = /[\x00-\x1f\x7f\uFFFD]|\?{3}|浣犲ソ|锟斤拷|Ã[\u0080-\u00bf]/u
const brackets = /\s*(?:\[(?:FLAC|WAV|APE|DSD\d*|WAV\+CUE|WAV整轨|WAV分轨|FLAC分轨|正版原抓[^\]]*|HI-?RES|FLAC\s*\d+Bit[^\]]*|\d{2}[-/]\d+|[^\]]*(?:首版|再版|版本|胶圈版|限量版|香港版|台湾版|新加坡版|引进版|纸盒版|银圈版|三洋版|东芝[^\]]*|马来西亚版))\]|【[^】]+】|「(?:WAV\+CUE|WAV|FLAC)」|\b(?:CD|DISC)[\s_-]*\d+|\b\d+CD\b|\s+Tidal)$/iu
const official = [
  'AC/DC','Simon & Garfunkel','Earth, Wind & Fire','Hall & Oates','Crosby, Stills, Nash & Young',
  'Florence + The Machine','S.H.E','Beyond','Maroon 5','动力火车','无印良品','小娟&山谷里的居民',
  '房东的猫','草蜢','达明一派','纵贯线','The Beatles','Lady Gaga','Westlife','BIGBANG','F.I.R.',
]
const ripperCommentRe = /^(?:exact\s*audio\s*copy|eac\b|xld\b|cuetools|dbpoweramp|foobar2000|cdex|accurate\s*rip)/iu
const editionTokenRe = /(?:首版|再版|胶圈版|限量版|香港版|台湾版|新加坡版|引进版|日版|美版|欧版|港版|台版|纸盒|银圈|三洋|天龙|东芝|马来西亚版|头版|LPCD|K2HD|XRCD|SHM-?CD|MQA|UHQ|SACD|24K金碟|黑胶|Remaster)/iu
const discOnlyTokenRe = /^(?:cd|disc)[\s_-]*\d+$|^\d+cd$|^(?:wav|flac|ape|dsd\d*|wav\+cue|wav整轨|wav分轨|flac分轨|hi-?res|tidal|正版原抓.*)$/iu

export function isRipperComment(text: string): boolean {
  return ripperCommentRe.test(text.trim())
}

export function extractEditionHint(folderName: string, cueTitle = ''): string {
  const candidates: string[] = []
  for (const src of [cueTitle, folderName]) {
    if (!src) continue
    for (const m of src.matchAll(/\[([^\]]{2,55})\]|\(([^)]{2,55})\)|（([^）]{2,55})）/gu)) {
      const token = norm(m[1] || m[2] || m[3] || '')
      if (!token || discOnlyTokenRe.test(token) || /^\d{4}$/u.test(token) || isRipperComment(token)) continue
      if (editionTokenRe.test(token)) candidates.push(token)
    }
  }
  return candidates[0]?.slice(0, 55) ?? ''
}

export const key = (v: string) => norm(v).toLowerCase().replace(/[\s.、,·‐–_/-]/gu, '')
export function clean(text: string, category: Category, kind: 'name'|'album'|'title'|'artist' = 'name'): string {
  let s = norm(text.replace(ads,'').replace(/[\x00-\x1f\x7f]/gu,' ')).replace(/\s{2,}/gu, ' ')
  if (category === '华语') s = simplify(s)
  if (kind === 'album') {
    while (brackets.test(s)) s = s.replace(brackets,'').trim()
    s = s.replace(/\s{2,}/gu, ' ').trim()
  }
  if (kind === 'title') s = s.replace(/^\d{1,3}(?:[.、_-]\s*|\s+-?\s*)/u, '')
  if (kind === 'artist') {
    return s.split(/[;；]/u).map(part => {
      const stripped = part.replace(/\s*\[(?:soprano|conductor|piano|orchestra|violin|tenor|composer)\]\s*$/iu,'')
        .replace(/^Primary - (.+?) Composer$/iu, '$1').trim()
      const latin = stripped.replace(/(?<=[a-z])\s*[(（][\p{Script=Han}\s]+[)）]$/iu,'')
      return official.find(v => key(v) === key(latin)) ?? latin
    }).filter(Boolean).join('; ')
  }
  return s
}

export function safeName(value: string): string {
  const s = norm(value).replaceAll('/','／').replaceAll('\\','＼').replaceAll(':','：')
  requireGate(s && !s.startsWith('.') && !pollution.test(s) && !s.match(ads) && Buffer.byteLength(s)<=240, '名称为空、过长或含不安全字符，请修改后重试。')
  return s
}
export function isValidYear(year: string): boolean {
  return /^\d{4}$/u.test(year) && Number(year)>=1900 && Number(year)<=2026
}
export function validateOptions(o: IngestOptions, count: number): void {
  requireGate(o && ingestCategories.includes(o.category) && typeof o.rareLossy==='boolean'
    && Array.isArray(o.tracks) && o.tracks.length===count, '专辑或曲目已变化，请重新打开。')
  const fields = [o.album,o.artist,o.edition,o.year,o.genre,o.composer]
  for (const [i,t] of o.tracks.entries()) {
    requireGate(t?.id===i && Number.isInteger(t.number) && t.number>=1 && t.number<=999, '请检查曲序，单碟从 1 开始。')
    fields.push(t.title,t.artist)
  }
  requireGate(fields.every(x => typeof x === 'string' && Buffer.byteLength(x)<=768 && !pollution.test(x)), '必填标签有异常字符或过长。')
}

export function validLrc(bytes: Uint8Array): boolean {
  if (!bytes.byteLength || bytes.byteLength>1048576 || (bytes[0]===239 && bytes[1]===187 && bytes[2]===191)) return false
  try {
    const text = new TextDecoder('utf-8',{fatal:true}).decode(bytes)
    if (/[\x00-\x09\x0b-\x1f\x7f-\x9f\ufeff]/u.test(text)) return false
    const lines = text.replace(/\n$/u,'').split('\n')
    let timed = false
    for (const s of lines) {
      if (!s.trim()) continue
      if (/^\[(?:ti|ar|al|au|by|re|ve):[^\[\]]*\]$|^\[offset:[+-]?\d+\]$/iu.test(s)) continue
      if (!/^(?:\[\d{2}:[0-5]\d\.\d{2,3}\])+[^\[]*$/u.test(s)) return false
      if (s.replace(/\[.*?\]/gu,'').trim()) timed=true
    }
    return lines.length<=2000 && timed
  } catch { return false }
}

export interface ParsedCueTrack {
  number: number
  title: string
  performer: string
  index01Frames: number
  index00Frames?: number
}

export interface ParsedCue {
  file: string
  album: string
  performer: string
  year: string
  genre: string
  composer: string
  tracks: ParsedCueTrack[]
  encoding: 'utf-8' | 'gb18030' | 'big5'
  hadBom: boolean
  rawText: string
}

function unquoteCueValue(raw: string): string {
  const s = raw.trim()
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) return s.slice(1, -1).trim()
  return s
}

function decodeCueText(bytes: Uint8Array): { text: string; encoding: 'utf-8' | 'gb18030' | 'big5'; hadBom: boolean } {
  requireGate(bytes.byteLength > 0 && bytes.byteLength <= 1048576, 'CUE 文件为空或超过 1 MiB。')
  const hadBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const payload = hadBom ? bytes.subarray(3) : bytes
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(payload), encoding: 'utf-8', hadBom }
  } catch { /* fall through to GB18030 / Big5 */ }
  for (const enc of ['gb18030', 'big5'] as const) {
    try {
      return { text: new TextDecoder(enc, { fatal: true }).decode(bytes), encoding: enc, hadBom: false }
    } catch { /* try next */ }
  }
  throw new GateError('CUE 字符编码无法识别（非 UTF-8 / GB18030 / Big5）。')
}

export function formatCueFrames(frames: number): string {
  const safe = Math.max(0, Math.round(frames))
  const ff = safe % 75
  const totalSec = Math.floor(safe / 75)
  const ss = totalSec % 60
  const mm = Math.floor(totalSec / 60)
  return `${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}:${String(ff).padStart(2, '0')}`
}

/** 宽容解码 UTF-8(含BOM)/GB18030/Big5 与标准抓轨字段（CATALOG/FLAGS/ISRC），同时严格阻断路径穿越、数据轨、乱序与越界时间。 */
export function parseCueSheet(
  bytes: Uint8Array,
  audioCandidates: readonly string[],
  durationByAudio: ReadonlyMap<string, number>,
): ParsedCue {
  const { text, encoding, hadBom } = decodeCueText(bytes)
  const invalid = 'CUE 文件名、时间边界或指令无效。'
  requireGate(!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text), invalid)
  const cleanText = text.replace(/\r\n?/gu, '\n').normalize('NFC')
  const audioLookup = new Map(audioCandidates.map(name => [name.normalize('NFC'), name]))
  const audioStemLookup = new Map<string, string[]>()
  for (const name of audioCandidates) {
    const stem = path.parse(name).name.normalize('NFC').toLowerCase()
    audioStemLookup.set(stem, [...(audioStemLookup.get(stem) ?? []), name])
  }

  let matchedAudio = ''
  let album = '', performer = '', year = '', genre = '', composer = ''
  let lastFrame = -1
  let duration = 0
  const tracks: ParsedCueTrack[] = []
  let current: ParsedCueTrack | undefined
  let indexed01 = false
  let index00Seen = false

  for (const rawLine of cleanText.split('\n')) {
    const s = rawLine.trim()
    if (!s) continue

    const remMatch = /^REM\s+([A-Z0-9_-]+)\s+(.+)$/iu.exec(s)
    if (remMatch) {
      const k = remMatch[1].toUpperCase()
      const v = unquoteCueValue(remMatch[2])
      if (!current) {
        if (k === 'DATE' && !year) {
          const ym = /\b(19\d{2}|20\d{2})\b/u.exec(v)
          if (ym) year = ym[1]
        } else if (k === 'GENRE' && !genre) genre = v
        else if (k === 'COMPOSER' && !composer) composer = v
      }
      continue
    }
    if (/^REM\b/iu.test(s) || /^(?:CATALOG|CDTEXTFILE|ISRC|FLAGS|PREGAP|POSTGAP)\b/iu.test(s)) continue

    const fileMatch = /^FILE\s+"([^"]+)"\s+(?:WAVE|BINARY|MP3|AIFF)$/iu.exec(s)
    if (fileMatch) {
      const ref = fileMatch[1].normalize('NFC')
      if (matchedAudio) {
        const sameAudio =
          ref.toLowerCase() === matchedAudio.toLowerCase() ||
          path.parse(ref).name.toLowerCase() === path.parse(matchedAudio).name.toLowerCase()
        requireGate(
          false,
          sameAudio
            ? `CUE 含重复同源 FILE/起点引用（重复指向 ${ref}），可参考曲表但禁止自动分轨或自动定版，请人工核对时间轴。`
            : invalid,
        )
      }
      requireGate(!/[\\/]/u.test(ref) && ref !== '.' && ref !== '..', invalid)
      let resolved = audioLookup.get(ref)
      if (!resolved && audioCandidates.length === 1) {
        const stemMatches = audioStemLookup.get(path.parse(ref).name.toLowerCase())
        if (stemMatches?.length === 1) resolved = stemMatches[0]
      }
      requireGate(Boolean(resolved), `缺少 CUE 指向的音频文件 ${ref}。`)
      matchedAudio = resolved!
      duration = durationByAudio.get(matchedAudio) ?? 0
      continue
    }

    const trackMatch = /^TRACK\s+(\d{2})\s+([A-Z0-9/_-]+)$/iu.exec(s)
    if (trackMatch) {
      requireGate(matchedAudio && trackMatch[2].toUpperCase() === 'AUDIO', invalid)
      const num = Number(trackMatch[1])
      requireGate((tracks.length === 0 || indexed01) && num === tracks.length + 1, invalid)
      current = { number: num, title: '', performer: '', index01Frames: 0 }
      tracks.push(current)
      indexed01 = false
      index00Seen = false
      continue
    }

    const indexMatch = /^INDEX\s+(\d{2})\s+(\d{2,3}):([0-5]\d):(\d{2})$/iu.exec(s)
    if (indexMatch) {
      const idx = indexMatch[1]
      const frames = (+indexMatch[2] * 60 + +indexMatch[3]) * 75 + +indexMatch[4]
      requireGate(Boolean(current) && +indexMatch[4] < 75, invalid)
      if (idx === '00') {
        requireGate(!indexed01 && !index00Seen && frames > lastFrame && (!duration || frames < duration * 75), invalid)
        current!.index00Frames = frames
        lastFrame = frames
        index00Seen = true
      } else if (idx === '01') {
        requireGate(!indexed01 && frames > lastFrame && (!duration || frames < duration * 75), invalid)
        current!.index01Frames = frames
        lastFrame = frames
        indexed01 = true
      }
      continue
    }

    const metaMatch = /^(TITLE|PERFORMER|SONGWRITER)\s+(.+)$/iu.exec(s)
    if (metaMatch) {
      const field = metaMatch[1].toUpperCase()
      const val = unquoteCueValue(metaMatch[2])
      if (!current) {
        if (field === 'TITLE' && !album) album = val
        else if (field === 'PERFORMER' && !performer) performer = val
        else if (field === 'SONGWRITER' && !composer) composer = val
      } else {
        if (field === 'TITLE') current.title = val
        else if (field === 'PERFORMER') current.performer = val
      }
      continue
    }

    throw new GateError(invalid)
  }

  requireGate(matchedAudio && tracks.length > 0 && indexed01, invalid)
  for (const t of tracks) {
    if (!t.performer) t.performer = performer
  }
  return { file: matchedAudio, album, performer, year, genre, composer, tracks, encoding, hadBom, rawText: cleanText }
}

function escapeCueQuoted(value: string): string {
  return value.replaceAll('"', "'").replace(/[\r\n]/gu, ' ').trim()
}

export function renderNormalizedCue(input: {
  audioFilename: string
  album: string
  performer: string
  year: string
  genre: string
  tracks: Array<{ number: number; title: string; performer: string; index01Frames: number; index00Frames?: number }>
}): string {
  const lines: string[] = []
  if (input.genre) lines.push(`REM GENRE "${escapeCueQuoted(input.genre)}"`)
  if (input.year) lines.push(`REM DATE ${input.year}`)
  if (input.performer) lines.push(`PERFORMER "${escapeCueQuoted(input.performer)}"`)
  if (input.album) lines.push(`TITLE "${escapeCueQuoted(input.album)}"`)
  lines.push(`FILE "${escapeCueQuoted(input.audioFilename)}" WAVE`)
  for (const t of input.tracks) {
    lines.push(`  TRACK ${String(t.number).padStart(2, '0')} AUDIO`)
    if (t.title) lines.push(`    TITLE "${escapeCueQuoted(t.title)}"`)
    if (t.performer) lines.push(`    PERFORMER "${escapeCueQuoted(t.performer)}"`)
    if (typeof t.index00Frames === 'number' && t.index00Frames < t.index01Frames) {
      lines.push(`    INDEX 00 ${formatCueFrames(t.index00Frames)}`)
    }
    lines.push(`    INDEX 01 ${formatCueFrames(t.index01Frames)}`)
  }
  return lines.join('\n') + '\n'
}

/** 严格 UTF-8 CUE 校验（用于标准入库后复验与严格单元测试）。 */
export function cueFile(bytes: Uint8Array, audio: string, duration: number): string {
  let text = ''
  try { text = new TextDecoder('utf-8',{fatal:true}).decode(bytes) }
  catch { throw new GateError('CUE 不是 UTF-8 编码。') }
  let file=false, last=-1, track=0, indexed=false, index0=false
  const invalid='CUE 文件名、时间边界或指令无效。'
  requireGate(bytes.byteLength<=1048576 && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(text), invalid)
  for (const line of text.split(/\r?\n/u)) {
    const s=line.trim()
    if (!s || /^(?:REM\s+.+|(?:TITLE|PERFORMER)\s+"[^"]+")$/u.test(s)) continue
    const f=/^FILE "([^"\\/]+)" WAVE$/u.exec(s)
    if (f) { requireGate(!file && f[1].normalize('NFC')===audio.normalize('NFC'),invalid);file=true;continue }
    const t=/^TRACK (\d{2}) AUDIO$/u.exec(s)
    if (t) { requireGate(file && (track===0||indexed) && Number(t[1])===track+1,invalid);track++;indexed=false;index0=false;continue }
    const m=/^INDEX (0[01]) (\d{2,3}):([0-5]\d):(\d{2})$/u.exec(s)
    requireGate(m && track && !indexed && +m[4]<75,invalid)
    const frame=(+m[2]*60 + +m[3])*75 + +m[4]
    requireGate(frame>last && frame<duration*75,invalid);last=frame
    if (m[1]==='00') { requireGate(!index0,invalid);index0=true }
    else indexed=true
  }
  requireGate(file && track && indexed,invalid)
  return text.replace(/\r\n/gu,'\n').normalize('NFC')
}
