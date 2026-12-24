import path from 'node:path'
import type { Category, IngestOptions, IngestReport } from '../../shared/ingest.js'
import { allowed, clean, cueFile, extension, extractEditionHint, GateError, isRipperComment, isValidYear, key, lossy, parseCueSheet, requireGate, safeName, validLrc, type ParsedCue } from './rules.js'
import { boundedFile, parseDiscFolderNumber, type Entry, type Inventory } from './storage.js'
import { probe, type Probe, type Tags } from './media.js'
import { inspectImageHeaderBuffer } from '../../../../../packages/bridge-core/src/governance/local-cover-extractor.js'

const NUMBERED_TRACK_RE = /^\s*(?:track\s*)?\d{1,3}(?:[\s._\-、]|$)/iu

export interface CueSplitSource {
  sourceEntry: Entry
  sourceInfo: Probe
  cue: ParsedCue
  startSample: number
  endSample?: number
  index01Frames: number
  index00Frames?: number
  trackIndex: number
  trackCount: number
  dedupedCueCount: number
}

export interface WholeDiscMaster {
  entry: Entry
  info: Probe
  cue: ParsedCue
}

export interface Song {
  entry: Entry
  info?: Probe
  id: number
  lrc?: Buffer
  cue?: string
  cueSplit?: CueSplitSource
}
export interface RecordSet {
  files: Inventory
  songs: Song[]
  red: string[]
  yellow: string[]
  rejected: string[]
  notes?: string[]
  wholeDiscMasters?: WholeDiscMaster[]
  /** 只记录源位置。图片字节和全路径不进入 Renderer。 */
  cover?: Entry
}
export interface Plan {
  retained:Set<number>
  red:string[]
  yellow:string[]
  notes:string[]
  tags:Map<number,Tags>
  folder:string
  parent:string
}
export type Progress = (line:string)=>void
export function normalizeOptions(opts:IngestOptions):IngestOptions {
  const category=opts.category
  return {
    category, rareLossy:opts.rareLossy,
    album:clean(opts.album,category,'album'),artist:clean(opts.artist,category,'artist'),
    year:isValidYear(opts.year)?opts.year:'', genre:clean(opts.genre,category),
    composer:clean(opts.composer,category,'artist'),edition:clean(opts.edition,category),
    tracks:opts.tracks.map(({id,title,artist,number})=>{
      const performer=clean(artist,category,'artist')
      let name=clean(title,category,'title')
      const prefix=performer+' - '
      if (performer && name.startsWith(prefix)) name=name.slice(prefix.length)
      return {id,title:name,artist:performer,number}
    }),
  }
}
function mode(values:string[]) {
  const c=new Map<string,number>()
  for (const v of values) if(v.trim()) c.set(v.trim(),(c.get(v.trim())??0)+1)
  return [...c].sort((a,b)=>b[1]-a[1])[0]?.[0]??''
}
function extractYearFromFolder(folderName: string): string {
  const lead = /^((?:19|20)\d{2})\b/u.exec(folderName.trim())
  if (lead && isValidYear(lead[1])) return lead[1]
  const sep = /[.\s\-（(]((?:19|20)\d{2})(?:[.\s\-）)]|$)/u.exec(folderName)
  if (sep && isValidYear(sep[1])) return sep[1]
  return ''
}
function extractArtistFromFolder(folderName: string): string {
  const dotted = /^([^.《\-【\[（(]{1,40}?)\.(?:19|20)\d{2}\b/u.exec(folderName.trim())
  if (dotted) return dotted[1].trim()
  return ''
}
function extractDiscNumberFromText(text: string): number | null {
  const m = /(?:^|[^\p{L}\d])(?:cd|disc)[\s_-]*([1-9]\d?)(?:$|[^\d])/iu.exec(text.normalize('NFKC'))
  if (!m) return null
  const n = Number(m[1])
  return Number.isSafeInteger(n) && n >= 1 && n <= 32 ? n : null
}
export function suggestions(record:RecordSet,category:Category):IngestOptions {
  const all=record.songs.flatMap(s=>s.info?[s.info.tags]:[])
  const folderName=path.basename(record.files.dir)
  const cueAlbum=record.songs.find(s=>s.cueSplit)?.cueSplit?.cue.album ?? ''
  const artist=mode(all.map(x=>x.artist))
    || (new Set(all.map(t=>t.performer).filter(Boolean)).size===1 ? mode(all.map(t=>t.performer)) : '')
    || extractArtistFromFolder(folderName)
  const totals=new Map<number,number>()
  const tracks=record.songs.map(({entry,id,info})=>{
    const tags=info?.tags, stem=path.parse(entry.rel).name
    const n=(totals.get(entry.disc)??0)+1;totals.set(entry.disc,n)
    return {id,title:tags?.title||stem,artist:tags?.performer||artist,number:tags?.number||Number(/^(\d{1,3})[. -]/u.exec(stem)?.[1])||n}
  })
  const rawEdition=mode(all.map(t=>t.edition).filter(e=>e && !isRipperComment(e)))
  const edition=(rawEdition || extractEditionHint(folderName,cueAlbum)).slice(0,55)
  const year=mode(all.map(t=>t.year).filter(isValidYear)) || extractYearFromFolder(folderName)
  return normalizeOptions({
    category,rareLossy:false,artist,album:mode(all.map(t=>t.album))||folderName.replace(/^\d{4}\s*-\s*/u,''),
    year,genre:mode(all.map(t=>t.genre)),composer:mode(all.map(t=>t.composer)),
    edition,tracks,
  })
}
export function coverHealth(data:Buffer):string | undefined {
  const image=inspectImageHeaderBuffer(data)
  if (!image || data.length>=4194304 || image.width>4096 || image.height>4096 || image.width*image.height>16000000
    || image.mime==='image/png' && data.includes(Buffer.from('acTL'))
    || image.mime==='image/jpeg' && (data.includes(Buffer.from([255,194])) || data.includes(Buffer.from('Adobe\0')))) return '封面格式或大小超限'
  if (Math.min(image.width,image.height)<600 || Math.abs(image.width/image.height-1)>.05) return '封面小于 600 像素或不够方正'
}
function cuePriority(cue: ParsedCue, rel: string): number {
  let score = cue.encoding === 'utf-8' ? (cue.hadBom ? 20 : 30) : cue.encoding === 'gb18030' ? 10 : 5
  if (/utf[-_]?8/iu.test(path.basename(rel))) score += 2
  return score
}
export async function readAlbum(files:Inventory,progress:Progress):Promise<RecordSet> {
  const red:string[]=[],yellow:string[]=[],rejected:string[]=[],notes:string[]=[]
  const wholeDiscMasters:WholeDiscMaster[]=[]
  const audio=files.files.filter(f=>allowed.has(f.ext))
  requireGate(audio.length>0 && audio.length<=999,'应选择 1–999 首单一发行版的专辑目录。')
  const invalid=files.files.filter(f=>!allowed.has(f.ext)&&!['lrc','cue','jpeg','jpg','png','webp','pdf','txt','log','md5','m3u','m3u8','accurip','nfo','ini','db','sfv','ffp','bmp','tif','tiff'].includes(f.ext)&&!path.basename(f.rel).startsWith('.'))
  for(const f of invalid) rejected.push(f.rel+' · 请先处理不支持或未解包的文件')

  interface ProbedAudio { entry: Entry; info?: Probe; lrc?: Buffer }
  const probed: ProbedAudio[] = []
  for(const [idx,entry]of audio.entries()){
    progress('逐首解码 '+(idx+1)+' / '+audio.length+' · '+path.basename(entry.rel))
    const item:ProbedAudio={entry}; probed.push(item)
    if(entry.disc<1 || path.basename(entry.rel).startsWith('.')) rejected.push(entry.rel+' · 请按 CD1、CD2 划分多碟，移出其他专辑')
    try {
      const p=await probe(path.join(files.dir,entry.rel)); item.info=p
      const codec:Record<string,RegExp>={
        wav:/^pcm_(?:[us]\d+|f(?:32|64))(?:le)?$/u,flac:/^flac$/u,ape:/^ape$/u,dsf:/^dsd_lsbf_planar$/u,
        dff:/^(?:dst|dsd_)/u,m4a:/^(?:alac|aac)$/u,mp3:/^mp3$/u,aiff:/^pcm_/u,aif:/^pcm_/u,
      }
      if(!codec[entry.ext].test(p.codec)) rejected.push(entry.rel+' · 容器与格式不匹配')
      if(entry.ext==='flac' && (![16,24].includes(p.bits) || p.rate<44100 || p.rate>192000)) rejected.push(entry.rel+' · FLAC 规格超出入库范围')
      if(entry.ext==='dsf' && ![352800,705600,1411200].includes(p.rate)) rejected.push(entry.rel+' · 仅放行标准 DSD64/128/256')
      if (p.scanError) red.push(entry.rel+' · 扫描器未通过 '+p.scanError)
      if (entry.ext==='ape'||entry.ext==='dff') red.push(entry.rel+' · 需要无损标准化')
      if (p.imageSize>819200||p.metadataBytes>1572864) red.push(entry.rel+' · 内嵌封面或标签超限')
      const stem=entry.rel.slice(0,-path.extname(entry.rel).length)
      const sidecar=files.files.find(f=>f.rel.normalize('NFC')===(stem+'.lrc').normalize('NFC'))
      if (sidecar && sidecar.bytes<=1048576) {
        const bytes=await boundedFile(path.join(files.dir,sidecar.rel),1048576)
        if(validLrc(bytes)) item.lrc=bytes
      }
    }catch(e){rejected.push(entry.rel+' · '+(e instanceof GateError?e.message:'读取或解码没有完成'))}
  }

  // 按目录解析并去重 CUE，识别“已分轨+整轨母带共存”和“待无损分轨的整轨 CUE（含同目录多碟）”。
  const cuesByDir = new Map<string, Entry[]>()
  for (const cue of files.files.filter(f => f.ext === 'cue')) {
    const dirKey = path.dirname(cue.rel)
    cuesByDir.set(dirKey, [...(cuesByDir.get(dirKey) ?? []), cue])
  }

  const cueForAudio = new Map<string, { cue: ParsedCue; cueRel: string; bytes: Buffer; dedupedCount: number }>()
  for (const [dirKey, dirCues] of cuesByDir) {
    const dirAudios = probed.filter(a => path.dirname(a.entry.rel) === dirKey && a.info)
    const audioNames = dirAudios.map(a => path.basename(a.entry.rel))
    const durationByAudio = new Map(dirAudios.map(a => [path.basename(a.entry.rel), a.info!.seconds]))
    const byTarget = new Map<string, Array<{ cue: ParsedCue; cueRel: string; bytes: Buffer }>>()

    for (const cueEntry of dirCues) {
      try {
        const bytes = await boundedFile(path.join(files.dir, cueEntry.rel), 1048576)
        const parsed = parseCueSheet(bytes, audioNames, durationByAudio)
        const targetRel = dirKey === '.' ? parsed.file : path.join(dirKey, parsed.file)
        byTarget.set(targetRel, [...(byTarget.get(targetRel) ?? []), { cue: parsed, cueRel: cueEntry.rel, bytes }])
      } catch (e) {
        rejected.push(cueEntry.rel + ' · ' + (e instanceof GateError ? e.message : '无法读取 CUE'))
      }
    }

    for (const [targetRel, candidates] of byTarget) {
      candidates.sort((a, b) => cuePriority(b.cue, b.cueRel) - cuePriority(a.cue, a.cueRel) || a.cueRel.localeCompare(b.cueRel))
      const winner = candidates[0]
      let conflict = false
      const normCueText = (s?: string) => (s ?? '').normalize('NFKC').trim().toLowerCase()
      for (const other of candidates.slice(1)) {
        const sameLength = other.cue.tracks.length === winner.cue.tracks.length
        const sameOffsets = sameLength && other.cue.tracks.every((t, i) => Math.abs(t.index01Frames - winner.cue.tracks[i].index01Frames) <= 75)
        const sameAlbum = normCueText(other.cue.album) === normCueText(winner.cue.album)
        const sameTitles = sameLength && other.cue.tracks.every((t, i) => normCueText(t.title) === normCueText(winner.cue.tracks[i].title))
        if (!sameOffsets || !sameAlbum || !sameTitles) {
          conflict = true
          rejected.push(other.cueRel + ' · 同盘存在曲目、标题或时间轴冲突的多份 CUE，存在跨碟错源风险，请人工核对')
        }
      }
      if (!conflict) {
        const dedupedCount = candidates.length - 1
        cueForAudio.set(targetRel, { ...winner, dedupedCount })
        if (dedupedCount > 0) {
          notes.push(`已自动选用 ${path.basename(winner.cueRel)}（${winner.cue.encoding.toUpperCase()}），忽略同盘重复 CUE ${dedupedCount} 份`)
        }
      }
    }
  }

  // 区分同目录已分轨整轨母带 vs 待无损分轨整轨，以及同目录多碟整轨自动编号。
  const skipWholeDiscMaster = new Set<string>()
  const splitTargetAudio = new Map<string, { cue: ParsedCue; dedupedCount: number; assignedDisc: number; totalDiscs: number }>()

  const probedByDir = new Map<string, ProbedAudio[]>()
  for (const item of probed) {
    const dirKey = path.dirname(item.entry.rel)
    probedByDir.set(dirKey, [...(probedByDir.get(dirKey) ?? []), item])
  }

  for (const [, dirAudios] of probedByDir) {
    const matchedInDir = dirAudios.filter(a => a.info && cueForAudio.has(a.entry.rel))
    if (!matchedInDir.length) continue
    const unmatchedNumbered = dirAudios.filter(a => !cueForAudio.has(a.entry.rel) && NUMBERED_TRACK_RE.test(path.basename(a.entry.rel)))
    const toSplitInDir: Array<{ item: ProbedAudio; cueInfo: { cue: ParsedCue; cueRel: string; bytes: Buffer; dedupedCount: number } }> = []

    for (const item of matchedInDir) {
      const cueInfo = cueForAudio.get(item.entry.rel)!
      const isWholeDiscName = !NUMBERED_TRACK_RE.test(path.basename(item.entry.rel))
      const alreadySplit = isWholeDiscName && unmatchedNumbered.length >= Math.max(2, Math.ceil(cueInfo.cue.tracks.length * 0.8))
      if (alreadySplit) {
        if (cueInfo.cue.encoding === 'utf-8' && !cueInfo.cue.hadBom) {
          try {
            cueFile(cueInfo.bytes, path.basename(item.entry.rel), item.info!.seconds)
          } catch (e) {
            rejected.push(cueInfo.cueRel + ' · ' + (e instanceof GateError ? e.message : '整轨母带 CUE 校验未通过'))
          }
        }
        wholeDiscMasters.push({ entry: item.entry, info: item.info!, cue: cueInfo.cue })
        skipWholeDiscMaster.add(item.entry.rel)
      } else if (['wav', 'ape', 'flac', 'aif', 'aiff'].includes(item.entry.ext)) {
        toSplitInDir.push({ item, cueInfo })
      } else {
        rejected.push(cueInfo.cueRel + ' · 该格式暂不支持整轨 CUE 分轨')
      }
    }

    if (toSplitInDir.length > 0) {
      const flatMultiDisc = toSplitInDir.length > 1 && toSplitInDir.every(x => x.item.entry.disc === 1)
      if (flatMultiDisc) {
        toSplitInDir.sort((a, b) => {
          const da = extractDiscNumberFromText(path.basename(a.item.entry.rel)) ?? extractDiscNumberFromText(a.cueInfo.cue.album) ?? 999
          const db = extractDiscNumberFromText(path.basename(b.item.entry.rel)) ?? extractDiscNumberFromText(b.cueInfo.cue.album) ?? 999
          return da !== db ? da - db : a.item.entry.rel.localeCompare(b.item.entry.rel, undefined, { numeric: true })
        })
        notes.push(`检测到同目录 ${toSplitInDir.length}CD 整轨 CUE，标准化时将自动归入 CD1～CD${toSplitInDir.length} 无损分轨为单曲 WAV，并在各碟目录保留整轨母带 CDImage.wav + UTF-8 CUE`)
      }
      const totalDiscs = flatMultiDisc ? toSplitInDir.length : Math.max(1, ...probed.map(p => p.entry.disc))
      for (const [idx, { item, cueInfo }] of toSplitInDir.entries()) {
        const assignedDisc = flatMultiDisc ? idx + 1 : item.entry.disc
        splitTargetAudio.set(item.entry.rel, {
          cue: cueInfo.cue,
          dedupedCount: cueInfo.dedupedCount,
          assignedDisc,
          totalDiscs,
        })
        if (!flatMultiDisc) {
          notes.push(`检测到整轨 CUE（${cueInfo.cue.encoding.toUpperCase()}），标准化时将无损分轨为 ${cueInfo.cue.tracks.length} 首单曲 WAV，并在同专辑目录保留整轨母带 CDImage.wav + UTF-8 CUE`)
        }
      }
    }
  }

  const songs: Song[] = []
  let nextId = 0
  for (const item of probed) {
    if (skipWholeDiscMaster.has(item.entry.rel)) continue
    const splitInfo = splitTargetAudio.get(item.entry.rel)
    if (splitInfo && item.info) {
      const { cue, dedupedCount, assignedDisc, totalDiscs } = splitInfo
      const srcInfo = item.info
      for (let k = 0; k < cue.tracks.length; k++) {
        const ct = cue.tracks[k]
        const nextTrack = cue.tracks[k + 1]
        const startSample = Math.round((ct.index01Frames * srcInfo.rate) / 75)
        const endSample = nextTrack ? Math.round((nextTrack.index01Frames * srcInfo.rate) / 75) : undefined
        const duration = nextTrack
          ? Math.max(0.1, (nextTrack.index01Frames - ct.index01Frames) / 75)
          : Math.max(0.1, srcInfo.seconds - ct.index01Frames / 75)
        const virtualEntry: Entry = {
          rel: `${item.entry.rel}#T${String(ct.number).padStart(2, '0')}`,
          bytes: item.entry.bytes,
          disc: assignedDisc,
          ext: 'wav',
          stamp: `${item.entry.stamp}#${ct.number}`,
        }
        const virtualInfo: Probe = {
          ...srcInfo,
          seconds: duration,
          tags: {
            album: cue.album || srcInfo.tags.album,
            artist: cue.performer || srcInfo.tags.artist,
            year: cue.year || srcInfo.tags.year,
            genre: cue.genre || srcInfo.tags.genre,
            composer: cue.composer || srcInfo.tags.composer,
            edition: '',
            title: ct.title || `Track ${String(ct.number).padStart(2, '0')}`,
            performer: ct.performer || cue.performer || srcInfo.tags.performer,
            number: ct.number,
            total: cue.tracks.length,
            disc: assignedDisc,
            discs: totalDiscs,
          },
        }
        songs.push({
          id: nextId++,
          entry: virtualEntry,
          info: virtualInfo,
          cueSplit: {
            sourceEntry: item.entry,
            sourceInfo: srcInfo,
            cue,
            startSample,
            endSample,
            index01Frames: ct.index01Frames,
            index00Frames: ct.index00Frames,
            trackIndex: k,
            trackCount: cue.tracks.length,
            dedupedCueCount: dedupedCount,
          },
        })
      }
    } else {
      songs.push({ id: nextId++, entry: item.entry, info: item.info, lrc: item.lrc })
    }
  }

  const covers=files.files.filter(f=>/^cover\.(jpg|png)$/iu.test(f.rel))
  const cover=covers[0]??files.files.find(f=>/^(?:folder|front|cover)\s*\.(?:jpe?g|png)$/iu.test(f.rel))
  if (!covers.length) yellow.push('缺少专辑主封面 cover.jpg')
  if (covers.length>1) rejected.push('存在多个主封面，请只保留一张 cover.jpg 或 cover.png')
  if(cover) {
    if (cover.bytes>16*1024*1024) rejected.push('封面超过 16 MiB，请先压缩')
    else { const issue=coverHealth(await boundedFile(path.join(files.dir,cover.rel),16*1024*1024)); if(issue) yellow.push(issue) }
  }
  return {files,songs,red,yellow,rejected,notes,wholeDiscMasters,cover}
}
function comparison(t:Tags,s:Tags) {
  return t.album===s.album && t.title===s.title && t.artist===s.artist && t.performer===s.performer
    && t.number===s.number && t.total===s.total && t.disc===s.disc && t.discs===s.discs
}
export const standardExt=(ext:string)=> ext==='dff'?'dsf':ext==='ape'?'wav':ext
const signature=(p:Probe)=>[p.rate,p.channels,p.bits].join('/')
export function plan(record:RecordSet, options:IngestOptions, prepared:boolean):Plan {
  const {tracks,category}=options
  const retained=new Set(record.songs.map(s=>s.id)), notes:string[]=[...(record.notes??[])],tags=new Map<number,Tags>()
  const red=[...record.rejected],yellow=[...record.yellow]
  const byPosition=new Map<string,Song[]>(), audioByDisc=new Map<string,Song[]>()
  for (const s of record.songs) {
    if(!s.info)continue
    const k=s.entry.disc+'/'+tracks[s.id].number
    byPosition.set(k,[...(byPosition.get(k)??[]),s])
    if (!s.cueSplit) {
      const d=s.entry.disc+'/'+s.info.sha
      audioByDisc.set(d,[...(audioByDisc.get(d)??[]),s])
    }
  }
  const damaged=new Set<number>()
  for (const group of audioByDisc.values()) {
    if (new Set(group.map(s=>tracks[s.id].number)).size>1 || new Set(group.map(s=>key(tracks[s.id].title))).size>1) {
      for (const s of group) damaged.add(s.id)
    }
  }
  for (const group of byPosition.values()) {
    if(group.length<2)continue
    const sorted=group.filter(s=>!damaged.has(s.id)).sort((a,b)=>rank(b)-rank(a))
    const best=sorted[0]
    if(!best || !best.info || lossy(best.info.codec)) {red.push(group[0].entry.rel+' · 同曲序多份来源，缺少可靠主源');continue}
    for(const other of group) if(other!==best && other.info){
      const sameTitle=key(tracks[best.id].title)===key(tracks[other.id].title)
      const sameArtist=key(tracks[best.id].artist)===key(tracks[other.id].artist)
      const loss=lossy(other.info.codec) && Math.abs(other.info.seconds-best.info.seconds)<=2
      const badWav=damaged.has(other.id)&&other.entry.ext==='wav'&&['flac','ape'].includes(best.entry.ext)
      const same=signature(best.info)===signature(other.info)&&best.info.sha===other.info.sha
      if(!sameTitle||!sameArtist||(!loss&&!same&&!badWav)||other.entry.ext===best.entry.ext){
        red.push(other.entry.rel+' · 可能是不同版本，请分目录核实')
      }else{
        retained.delete(other.id);notes.push('保留 '+best.entry.rel+'，原批次隔离 '+other.entry.rel)
      }
    }
  }
  function rank(s:Song) {return s.entry.ext==='wav'?3:s.info&&lossy(s.info.codec)?0:s.entry.ext==='ape'?1:2}
  const keep=record.songs.filter(s=>retained.has(s.id))
  if(keep.some(s=>damaged.has(s.id)))red.push('不同曲序或曲名的解码 PCM 完全相同，缺少可验证的独立替代来源')
  const discCount=new Set(keep.map(s=>s.entry.disc)).size
  if(keep.some(s=>s.entry.disc>discCount || (discCount>1 && !s.cueSplit && !parseDiscFolderNumber(path.dirname(s.entry.rel),true)))) red.push('多碟目录需要从 CD1 连续编号')
  if(!options.album || !options.artist)red.push('请填写专辑名和专辑艺人')
  if(!options.year)yellow.push('缺少有效年份')
  if(!options.genre)yellow.push('缺少流派')
  if(category==='古典'&&!options.composer)yellow.push('缺少作曲家')
  const formats=new Set<string>(),specs=new Set<string>()
  for(const song of keep){
    const p=song.info,t=tracks[song.id]
    if(!p)continue
    const {disc,rel,ext}=song.entry
    const total=keep.filter(s=>s.entry.disc===disc).length
    if(!t.artist||!t.title||t.number>total)red.push(rel+' · 需要曲名、实际演唱者与连续曲序')
    if(lossy(p.codec)&&!options.rareLossy)red.push(rel+' · 有损来源需确认绝版且无无损版本')
    if(!song.lrc && category!=='古典' && category!=='纯音乐')yellow.push(rel+' · 缺少合规同步歌词')
    formats.add(song.cueSplit ? 'wav' : standardExt(ext));specs.add(signature(p))
    const meta:Tags={album:options.album,artist:options.artist,title:t.title,performer:t.artist,number:t.number,
      disc,discs:discCount,total,year:options.year,composer:options.composer,genre:options.genre,edition:options.edition}
    tags.set(song.id,meta)
    if(prepared && !comparison(p.tags,meta)) red.push(rel+' · 标准标签尚未完整写入')
  }
  if (formats.size>1 || specs.size>1) red.push('多格式或多规格来源混放。请将不同发行版本分目录')
  const first=keep[0]?.info
  const spec=first&&first.bits>16?first.bits+'-'+first.rate/1000:[...formats][0]?.toUpperCase()??''
  let folder='',parent=''
  try {
    const artist=safeName(options.artist),album=safeName(options.album)
    parent=category==='古典' && options.composer ? safeName(options.composer) : artist
    const title=category==='古典'?album+' ('+artist+')':(options.year?options.year+'-':'')+album
    folder=safeName(title+(options.edition?'['+safeName(options.edition)+']':'')+'['+spec+']')
    for(const t of tags.values())safeName(t.title)
  }catch{red.push('名称缺失、过长或仍有异常字符，请先整理')}
  return {retained,red,yellow,notes,tags,folder,parent}
}

export function rawIssues(record:RecordSet,options:IngestOptions,plan:Plan):string[] {
  const warnings=[...record.red]
  if(record.songs.some(s=>s.cueSplit)) warnings.push('整轨 CUE 待无损分轨（标准化后自动输出单曲 WAV 并保留整轨母带 CDImage.wav）')
  if(plan.retained.size!==record.songs.length) warnings.push('同目录混放副格式或坏轨，需要先标准化')
  for(const s of record.songs){
    if(s.cueSplit) continue
    const t=plan.tags.get(s.id)
    if(t && s.info && !comparison(s.info.tags,t))warnings.push(s.entry.rel+' · 必填标签缺失、混用或需要规范化')
  }
  return warnings
}
export function rows(record:RecordSet,plan:Plan):IngestReport['tracks'] {
  return record.songs.map(({id,entry,info,cueSplit})=>({
    id,file:entry.rel,disc:entry.disc,format:info?[(cueSplit?'WAV':entry.ext.toUpperCase()),info.bits?info.bits+' bit':'',info.rate/1000+' kHz'].filter(Boolean).join(' · '):entry.ext,
    duration:info?.seconds??0,sha:cueSplit?'待无损分轨':(info?.sha.slice(0,14)??''),retain:plan.retained.has(id),
  }))
}
