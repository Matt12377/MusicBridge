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
const brackets = /\s*(?:\[(?:FLAC|WAV|APE|DSD\d*|\d{2}[-/]\d+|[^\]]*(?:首版|再版|版本|胶圈版))\]|\b(?:CD|DISC)\s*\d+)$/iu
const official = [
  'AC/DC','Simon & Garfunkel','Earth, Wind & Fire','Hall & Oates','Crosby, Stills, Nash & Young',
  'Florence + The Machine','S.H.E','Beyond','Maroon 5','动力火车','无印良品','小娟&山谷里的居民',
  '房东的猫','草蜢','达明一派','纵贯线','The Beatles','Lady Gaga','Westlife','BIGBANG','F.I.R.',
]
export const key = (v: string) => norm(v).toLowerCase().replace(/[\s.、,·‐–_/-]/gu, '')
export function clean(text: string, category: Category, kind: 'name'|'album'|'title'|'artist' = 'name'): string {
  let s = norm(text.replace(ads,'').replace(/[\x00-\x1f\x7f]/gu,' '))
  if (category === '华语') s = simplify(s)
  if (kind === 'album') {
    while (brackets.test(s)) s = s.replace(brackets,'').trim()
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

/** 只接受同目录单个整轨及文本指令。文件名不作为可执行路径使用。 */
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
