import path from 'node:path'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { ingestCommandId } from '../../../../../packages/bridge-core/src/collection/ingest-priority.js'
import type { IngestOptions, IngestDecision, IngestFolderItem, IngestReport, Category, InboxSource } from '../../shared/ingest.js'
import type { LibraryGovernanceCommandPayloads, LibraryGovernanceIngestRecognitionResult } from '@music-bridge/contracts'
import { ingestCategories } from '../../shared/ingest.js'
import { getRustMediaWorkerPool } from '../../../../../packages/bridge-core/src/library/rust-media-worker.js'
import { embedded, renderTrack, splitCueSourceToWav, type CueSplitTrackTarget, type Tags } from './media.js'
import { coverHealth, normalizeOptions, plan, rawIssues, readAlbum, rows, standardExt, suggestions, type Plan, type RecordSet, type Song } from './album.js'
import { MOUNT, INBOX, LIBRARY, directory, boundedFile, exists, inventory, parseDiscFolderNumber, publish, sameOrInside, subdir, volume, type Inventory } from './storage.js'
import { allowed, extension, GateError, renderNormalizedCue, requireGate, safeName, validLrc, validateOptions } from './rules.js'

const ARTWORK_SUBDIR_RE = /^(?:scans?|artwork|booklet|covers?|pics?|images?)$|-pic$/iu

export interface IngestPorts {
  dataset():Promise<string>
  assertActive(dataset:string,root:string):Promise<string>
  lookup(dataset:string,options:IngestOptions):Promise<{editions:string[];artists:string[]}>
  lyrics(tags:Tags,duration:number):Promise<Buffer|undefined>
  cover(o:IngestOptions):Promise<Buffer|undefined>
  scan(dataset:string,root:string,authority:string,commandId:string,album:string):Promise<void>
  recognize?(payload:LibraryGovernanceCommandPayloads['libraryGovernance.recognizeIngestDraft']):Promise<LibraryGovernanceIngestRecognitionResult>
}
export interface IngestServiceOptions {
  cacheInbox?: string
  ledgerPath?: string
}
interface ImportedLedgerEntry {
  target: string
  committedAt: string
}
interface Session {
  id:string
  dataset:string
  name:string
  original:RecordSet
  fromInbox:boolean
  source:InboxSource | 'local'
  candidate?:{
    files:Inventory;target:string;root:string;authority:string;report:IngestReport;proof:unknown
  }
}
const albumName=(e:string)=>e.normalize('NFC')
export class IngestService {
  private current?:Session
  private folders=new Map<string,{dir:string;source:InboxSource}>()
  private busy=false
  private state=''
  private retry?:{dataset:string;root:string;authority:string;commandId:string;album:string}
  constructor(private ports:IngestPorts,private mount=MOUNT,private options:IngestServiceOptions={}){}
  progress(){return this.state}
  pendingScan(){return Boolean(this.retry)}
  isFromNasInbox(id:string){return Boolean(this.current && this.current.id===id && this.current.fromInbox)}
  confirmation(id:string){
    const scope=this.current
    requireGate(scope&&scope.id===id&&scope.candidate,'请先完成标准化及复验。')
    return scope.name+' → '+scope.candidate.report.target
  }
  private progressLine=(s:string)=>{this.state=s}
  private async exclusive<T>(run:()=>Promise<T>) {
    requireGate(!this.busy,'上一项预检任务尚未结束。')
    this.busy=true
    try {return await run()} finally {this.state='';this.busy=false}
  }
  private async readLedger():Promise<Record<string,ImportedLedgerEntry>> {
    const file=this.options.ledgerPath
    if(!file)return {}
    try {
      const parsed=JSON.parse(await readFile(file,'utf8'))
      return parsed && typeof parsed==='object' ? parsed as Record<string,ImportedLedgerEntry> : {}
    } catch { return {} }
  }
  private async recordImported(sourceDir:string,target:string) {
    const file=this.options.ledgerPath
    if(!file)return
    try {
      const ledger=await this.readLedger()
      ledger[sourceDir.normalize('NFC')]={target,committedAt:new Date().toISOString()}
      await mkdir(path.dirname(file),{recursive:true})
      await writeFile(file,JSON.stringify(ledger,null,2),'utf8')
    } catch { /* 状态标记失败不影响已完成的正式入库 */ }
  }
  private async discoverAlbums(rootDir:string,baseDir:string,depth:number):Promise<Array<{dir:string;name:string;version:string}>> {
    const entries=await readdir(baseDir,{withFileTypes:true})
    const hasAudio=entries.some(ent=>!ent.name.startsWith('.') && ent.isFile() && allowed.has(extension(ent.name)))
    if (hasAudio && depth>0) {
      const st=await directory(baseDir)
      const rel=path.relative(rootDir,baseDir).split(path.sep).join(' / ')
      return [{dir:baseDir,name:rel,version:st.ino+'/'+st.mtimeMs}]
    }
    const subdirs=entries.filter(ent=>ent.isDirectory() && !ent.name.startsWith('.') && !ARTWORK_SUBDIR_RE.test(ent.name))
    if (depth>0 && subdirs.length>0 && subdirs.every(sub=>parseDiscFolderNumber(sub.name,true)!==null)) {
      let discHasAudio=false
      for (const sub of subdirs) {
        const subEntries=await readdir(path.join(baseDir,sub.name),{withFileTypes:true}).catch(()=>[])
        if (subEntries.some(e=>!e.name.startsWith('.') && e.isFile() && allowed.has(extension(e.name)))) {
          discHasAudio=true; break
        }
      }
      if (discHasAudio) {
        const st=await directory(baseDir)
        const rel=path.relative(rootDir,baseDir).split(path.sep).join(' / ')
        return [{dir:baseDir,name:rel,version:st.ino+'/'+st.mtimeMs}]
      }
    }
    if (depth>=3) return []
    const found:Array<{dir:string;name:string;version:string}>=[]
    for (const sub of subdirs) {
      const full=path.join(baseDir,sub.name)
      const st=await lstat(full).catch(()=>undefined)
      if (!st || st.isSymbolicLink() || !st.isDirectory()) continue
      const nested=await this.discoverAlbums(rootDir,full,depth+1)
      if (nested.length>0) {
        found.push(...nested)
      } else if (depth===0) {
        const validSt=await directory(full).catch(()=>undefined)
        if (validSt) found.push({dir:full,name:sub.name,version:validSt.ino+'/'+validSt.mtimeMs})
      }
    }
    return found
  }
  async list(source?:InboxSource):Promise<IngestFolderItem[]>{
    const targetSource:InboxSource = source ?? (this.options.cacheInbox ? 'cache' : 'nas')
    await volume(this.mount)
    const rootDir = targetSource==='cache'
      ? (requireGate(this.options.cacheInbox,'未配置下载区预检目录。'), await directory(this.options.cacheInbox), this.options.cacheInbox)
      : await subdir(this.mount,INBOX)
    const discovered=await this.discoverAlbums(rootDir,rootDir,0)
    const ledger=await this.readLedger()
    const next=new Map<string,{dir:string;source:InboxSource}>()
    // 保留其他来源已缓存的目录句柄，避免切换标签页时旧 ID 失效
    for (const [k,v] of this.folders) if (v.source!==targetSource) next.set(k,v)
    const result:IngestFolderItem[]=[]
    for (const item of discovered) {
      const id=[...this.folders].find(([,v])=>v.dir===item.dir && v.source===targetSource)?.[0]??randomUUID()
      next.set(id,{dir:item.dir,source:targetSource})
      const imported=ledger[item.dir.normalize('NFC')]
      result.push({
        id,name:item.name,version:item.version,source:targetSource,
        ...(imported ? {importedTarget:imported.target,importedAt:imported.committedAt} : {}),
      })
    }
    this.folders=next
    return result.sort((a,b)=>a.name.localeCompare(b.name))
  }
  open(id:string, category:Category) {
    const entry=this.folders.get(id)
    requireGate(entry,'待入库目录已变化，请刷新。')
    return this.load(entry.dir,category,entry.source==='nas',entry.source)
  }
  /** dir 只能来自 Electron 原生选择框或确认过的原生拖入。 */
  importLocal(dir:string,category:Category) {
    requireGate(path.isAbsolute(dir) && dir===path.resolve(dir) && !sameOrInside(this.mount,dir)
      && !sameOrInside(dir,this.mount) && dir.split('/').filter(Boolean).length>=3,'只接受本地单张专辑目录。')
    return this.load(dir,category,false,'local')
  }
  private load(dir:string,category:Category,fromInbox:boolean,source:InboxSource | 'local') {
    return this.exclusive(async()=>{
      requireGate(ingestCategories.includes(category),'请选择音乐分类。')
      this.current=undefined
      const st=await volume(this.mount)
      const inCache=Boolean(this.options.cacheInbox && sameOrInside(this.options.cacheInbox,dir) && dir!==this.options.cacheInbox)
      if(!fromInbox && !inCache) requireGate((await directory(dir)).dev!==st.dev && path.dirname(dir)!=='/Volumes','请从本机选择专辑，或先将新专辑放到预检区。')
      const dataset=await this.ports.dataset()
      const files=await inventory(dir)
      const original=await readAlbum(files,this.progressLine)
      const options=suggestions(original,category)
      const scope:Session={dataset,name:path.basename(dir),id:randomUUID(),original,fromInbox,source}
      const report=await this.report(scope,original,options,false)
      this.current=scope
      return report
    })
  }
  private async report(scope:Session,record:RecordSet,options:IngestOptions,prepared:boolean):Promise<IngestReport>{
    const draft=plan(record,options,prepared)
    const target=draft.folder?path.join(options.category,draft.parent,draft.folder):''
    const red=[...draft.red,...(prepared ? record.red : rawIssues(record,options,draft))]
    if (target && await exists(path.join(this.mount,LIBRARY,target))) red.push('正式库已有同名目录，请选择新的版次或跳过')
    this.state='正在比对正式曲库'
    const lookup=options.artist && options.album ? await this.ports.lookup(scope.dataset,options).catch(()=>{
      red.push('正式库查重未完成，请稍后重新预检')
      return {editions:[],artists:[]}
    }):{editions:[],artists:[]}
    if(lookup.editions.length&&!options.edition)red.push('已存在同名候选，作为新版本入库须填写独立版次')
    let coverPreview:string|undefined
    if (record.cover && record.cover.bytes<4194304) {
      try {
        const bytes=await boundedFile(path.join(record.files.dir,record.cover.rel),4194304)
        const preview=await getRustMediaWorkerPool().processImage({bytes,maxEdge:260,maxOutputBytes:128*1024,gridSize:false})
        coverPreview='data:image/jpeg;base64,'+Buffer.from(preview.bytes).toString('base64')
      }catch{ if(prepared)red.push('封面预览无效') }
    }
    return {id:scope.id,name:scope.name,options,prepared,coverPreview,target,tracks:rows(record,draft),red:[...new Set(red)],yellow:[...new Set(draft.yellow)],notes:[...new Set(draft.notes)],...lookup}
  }
  private async pictures(record:RecordSet,options:IngestOptions,supplement:boolean,stage:string){
    const {files,cover}=record
    const direct=cover && await boundedFile(path.join(files.dir,cover.rel),16*1024*1024)
    let image:Buffer|undefined=direct
    if (!image){
      for (const track of record.songs) {
        if (!track.info?.imageSize) continue
        const srcRel = track.cueSplit ? track.cueSplit.sourceEntry.rel : track.entry.rel
        image=await embedded(path.join(files.dir,srcRel)).catch(()=>undefined)
        if (image) break
      }
    }
    if(supplement && (!image||coverHealth(image))) {
      this.state='查找同一艺人和专辑的封面'
      image=await this.ports.cover(options).catch(()=>undefined)??image
    }
    if(!image) return
    const result=await getRustMediaWorkerPool().processImage({bytes:image,maxEdge:2000,maxOutputBytes:1536*1024,gridSize:false})
    const normalized=Buffer.from(result.bytes)
    await writeFile(path.join(stage,'cover.jpg'),normalized,{flag:'wx'})
    if(normalized.length<=819200)return normalized
    const small=await getRustMediaWorkerPool().processImage({bytes:image,maxEdge:1000,maxOutputBytes:819200,gridSize:false})
    return Buffer.from(small.bytes)
  }
  private async copyUnique(src:string,dir:string,rawName:string,usedNames:Set<string>) {
    const parsed=path.parse(safeName(rawName))
    let candidate=parsed.base
    let suffix=2
    while (usedNames.has(candidate.toLowerCase())) {
      candidate=`${parsed.name}-${suffix++}${parsed.ext}`
    }
    usedNames.add(candidate.toLowerCase())
    await copyFile(src,path.join(dir,candidate),constants.COPYFILE_EXCL)
  }
  private async writeAlbum(record:RecordSet,o:IngestOptions,draft:Plan,stage:string,supplement:boolean) {
    const {files}=record, proof:unknown[]=[], extraNotes:string[]=[]
    const expected=new Map<string,{sha:string;tags:Tags;rate:number;channels:number;bits:number;duration:number;dsd:boolean}>()
    const expectedMasters=new Map<string,{sha:string;rate:number;channels:number;bits:number}>()
    const image=await this.pictures(record,o,supplement,stage)

    // 1. 整轨 CUE 分组：单遍无损分轨单曲 WAV，同时在同专辑目录保留整轨母带 CDImage.wav + 规范 UTF-8 CDImage.cue
    const splitGroups=new Map<string,Song[]>()
    for (const song of record.songs) {
      if (!song.cueSplit || !draft.tags.has(song.id)) continue
      const k=song.cueSplit.sourceEntry.rel
      splitGroups.set(k,[...(splitGroups.get(k)??[]),song])
    }

    for (const [sourceRel, groupSongs] of splitGroups) {
      groupSongs.sort((a,b)=>a.cueSplit!.startSample - b.cueSplit!.startSample)
      const firstSplit=groupSongs[0].cueSplit!
      const firstTag=draft.tags.get(groupSongs[0].id)!
      const discPrefix=firstTag.discs===1?'':'CD'+firstTag.disc
      if (firstTag.discs>1) await subdir(stage,discPrefix,true)
      const masterRel=path.join(discPrefix,'CDImage.wav')
      const masterCueRel=path.join(discPrefix,'CDImage.cue')
      const masterDestPath=path.join(stage,masterRel)

      const targets:CueSplitTrackTarget[]=[]
      const targetMeta:Array<{rel:string;base:string;song:Song;tags:Tags}>=[]
      for (const song of groupSongs) {
        const t=draft.tags.get(song.id)!
        const base=path.join(discPrefix,String(t.number).padStart(t.total>99?3:2,'0')+' '+safeName(t.title))
        const rel=base+'.wav'
        targets.push({
          destPath:path.join(stage,rel),
          tags:t,
          cover:image,
          startSample:song.cueSplit!.startSample,
          endSample:song.cueSplit!.endSample,
        })
        targetMeta.push({rel,base,song,tags:t})
      }

      const splitResult=await splitCueSourceToWav(
        path.join(files.dir,sourceRel),
        firstSplit.sourceInfo,
        masterDestPath,
        targets,
        this.progressLine,
      )
      const cueText=renderNormalizedCue({
        audioFilename:'CDImage.wav',
        album:o.album,
        performer:o.artist,
        year:o.year,
        genre:o.genre,
        tracks:targetMeta.map(({song,tags})=>({
          number:tags.number,
          title:tags.title,
          performer:tags.performer,
          index01Frames:song.cueSplit!.index01Frames,
          index00Frames:song.cueSplit!.index00Frames,
        })),
      })
      await writeFile(path.join(stage,masterCueRel),cueText,{encoding:'utf8',flag:'wx'})
      expectedMasters.set(albumName(masterRel),{
        sha:splitResult.masterSha,
        rate:firstSplit.sourceInfo.rate,
        channels:firstSplit.sourceInfo.channels,
        bits:firstSplit.sourceInfo.bits,
      })
      proof.push({
        source:sourceRel,
        sourceSha256:firstSplit.sourceInfo.sha,
        masterOutput:masterRel,
        masterSha256:splitResult.masterSha,
        masterCue:masterCueRel,
        splitCount:splitResult.tracks.length,
      })

      for (let i=0; i<targetMeta.length; i++) {
        const {rel,base,tags}=targetMeta[i]
        const res=splitResult.tracks[i]
        if (supplement && !['古典','纯音乐'].includes(o.category)) {
          this.state=`匹配同步歌词 ${i+1} / ${targetMeta.length} · ${tags.title}`
          const lyrics=await this.ports.lyrics(tags,res.duration).catch(()=>undefined)
          if (lyrics && validLrc(lyrics)) await writeFile(path.join(stage,base+'.lrc'),lyrics,{flag:'wx'})
        }
        expected.set(albumName(rel),{
          sha:res.sha,tags,rate:firstSplit.sourceInfo.rate,channels:firstSplit.sourceInfo.channels,
          bits:firstSplit.sourceInfo.bits,duration:res.duration,dsd:false,
        })
        proof.push({source:sourceRel,output:rel,splitSha256:res.sha,samples:res.samples})
      }
    }

    // 2. 常规单曲文件处理（保留既有逻辑）
    for(const song of record.songs) {
      if (song.cueSplit) continue
      const {info,entry,id}=song,t=draft.tags.get(id)
      if(!info||!t)continue
      const base=path.join(t.discs===1?'':'CD'+t.disc,String(t.number).padStart(t.total>99?3:2,'0')+' '+safeName(t.title))
      const rel=base+'.'+standardExt(entry.ext)
      if (t.discs>1)await subdir(stage,'CD'+t.disc,true)
      const source=path.join(files.dir,entry.rel),dest=path.join(stage,rel)
      this.state='写入候选副本 '+(expected.size+1)+' / '+draft.tags.size+' · '+t.title
      const dsd=await renderTrack(source,dest,info,t,image)
      const alternate=record.songs.find(s=>s.entry.disc===entry.disc&&o.tracks[s.id].number===t.number&&s.lrc)
      let lyrics=song.lrc??alternate?.lrc
      if (!lyrics && supplement && !['古典','纯音乐'].includes(o.category)) {
        this.state='匹配同步歌词 · '+t.title
        lyrics=await this.ports.lyrics(t,info.seconds).catch(()=>undefined)
      }
      if(lyrics&&validLrc(lyrics)) await writeFile(path.join(stage,base+'.lrc'),lyrics,{flag:'wx'})
      if(song.cue) {
        const text=song.cue.replace(/^\s*FILE\s+"[^"]+"\s+WAVE/gmu,()=> 'FILE "'+path.basename(rel)+'" WAVE')
        await writeFile(path.join(stage,base+'.cue'),text,{flag:'wx'})
      }
      expected.set(albumName(rel),{sha:info.sha,tags:t,rate:info.rate,channels:info.channels,bits:info.bits,duration:info.seconds,dsd:!!dsd.frames})
      proof.push({source:entry.rel,sourceSha256:info.sha,output:rel,...dsd})
    }

    // 3. 若源目录本来就已是“分轨 + 整轨母带备份”，同步保留整轨母带与 UTF-8 CUE
    for (const master of record.wholeDiscMasters ?? []) {
      const discs=Math.max(1,...[...draft.tags.values()].map(t=>t.discs))
      const discPrefix=discs===1?'':'CD'+master.entry.disc
      if (discs>1) await subdir(stage,discPrefix,true)
      const masterRel=path.join(discPrefix,'CDImage.wav')
      const masterCueRel=path.join(discPrefix,'CDImage.cue')
      await renderTrack(path.join(files.dir,master.entry.rel),path.join(stage,masterRel),master.info,{
        album:'',artist:'',year:'',edition:'',genre:'',composer:'',title:'',performer:'',number:0,total:0,disc:0,discs:0,
      })
      const cueText=renderNormalizedCue({
        audioFilename:'CDImage.wav',album:o.album,performer:o.artist,year:o.year,genre:o.genre,
        tracks:master.cue.tracks.map(t=>({number:t.number,title:t.title,performer:t.performer,index01Frames:t.index01Frames,index00Frames:t.index00Frames})),
      })
      await writeFile(path.join(stage,masterCueRel),cueText,{encoding:'utf8',flag:'wx'})
      expectedMasters.set(albumName(masterRel),{sha:master.info.sha,rate:master.info.rate,channels:master.info.channels,bits:master.info.bits})
    }

    requireGate(expected.size===draft.retained.size,'来源不完整，未允许发布。')

    // 4. 归档所有有用附属资料：扫图 -> Scans/，PDF + 抓轨 .log + 曲目 .txt -> Booklet/（过滤 Thumbs.db 等垃圾）
    const usedScans=new Set<string>(), usedBooklet=new Set<string>()
    for(const file of files.files) {
      if(file===record.cover || path.basename(file.rel).startsWith('.'))continue
      const isScan=['jpg','jpeg','png','tif','tiff','bmp'].includes(file.ext)
      const isDoc=['pdf','log','txt'].includes(file.ext)
      if(!isScan && !isDoc)continue
      const dir=await subdir(stage,isDoc?'Booklet':'Scans',true)
      const rawName=file.rel.replaceAll('/',' - ')
      await this.copyUnique(path.join(files.dir,file.rel),dir,rawName,isDoc?usedBooklet:usedScans)
    }

    const staged=await readAlbum(await inventory(stage),line=>{this.state='复验 · '+line})
    requireGate(staged.songs.length===expected.size,'输出数量与计划不符。')
    const tracks=staged.songs.map(s=>{
      const e=expected.get(albumName(s.entry.rel)),p=s.info
      requireGate(p&&e && p.channels===e.channels && (e.dsd ? p.codec==='dsd_lsbf_planar' && Math.abs(p.seconds-e.duration)<0.1 :
        p.sha===e.sha&&p.rate===e.rate&&p.bits===e.bits),s.entry.rel+' · 转换后的音频未通过校验。')
      proof.push({verified:s.entry.rel,sha256:p.sha,codec:p.codec,bits:p.bits,sampleRateHz:p.rate})
      const {title,performer,number}=e.tags
      return {id:s.id,title,artist:performer,number}
    })
    const stagedMasters=staged.wholeDiscMasters ?? []
    requireGate(stagedMasters.length===expectedMasters.size,'整轨母带备份数量与计划不符。')
    for (const m of stagedMasters) {
      const e=expectedMasters.get(albumName(m.entry.rel))
      requireGate(e && m.info.sha===e.sha && m.info.rate===e.rate && m.info.bits===e.bits && m.info.channels===e.channels,
        m.entry.rel+' · 整轨母带备份未通过 PCM 1:1 校验。')
      proof.push({verifiedMaster:m.entry.rel,sha256:m.info.sha,rate:m.info.rate,bits:m.info.bits})
    }
    if (expectedMasters.size>0) {
      extraNotes.push(`已完成 ${expected.size} 首单曲 WAV 无损分轨，并在同专辑目录保留 ${expectedMasters.size} 份整轨母带备份（CDImage.wav + UTF-8 CUE），整盘与逐轨 PCM SHA-256 100% 校验一致`)
    }
    return {staged,options:{...o,tracks},proof,extraNotes}
  }
  async recognize(id:string):Promise<LibraryGovernanceIngestRecognitionResult> {
    return this.exclusive(async()=>{
      const scope=this.current
      requireGate(scope&&scope.id===id,'请重新打开待预检专辑。')
      requireGate(typeof this.ports.recognize==='function','当前环境暂未启用多源发行识别服务。')
      this.state='正在提取 CUE / 抓轨日志与多源发行证据'
      const cueTexts:string[]=[]
      let totalCueChars=0
      const MAX_TOTAL_CUE_CHARS=2*1024*1024
      for (const file of scope.original.files.files) {
        if (cueTexts.length>=32) break
        if (file.ext!=='cue' || file.bytes<=0 || file.bytes>256*1024) continue
        const raw=await boundedFile(path.join(scope.original.files.dir,file.rel),256*1024).catch(()=>undefined)
        if (!raw) continue
        let text=''
        if (raw.length>=2 && raw[0]===0xff && raw[1]===0xfe) {
          text=new TextDecoder('utf-16le').decode(raw.subarray(2))
        } else {
          try {
            text=new TextDecoder('utf-8',{fatal:true}).decode(raw)
          } catch {
            try { text=new TextDecoder('gb18030').decode(raw) } catch { text=raw.toString('utf8') }
          }
        }
        text=text.replace(/^\uFEFF/u,'')
        if (text.trim()) {
          if (totalCueChars+text.length>MAX_TOTAL_CUE_CHARS) break
          cueTexts.push(text)
          totalCueChars+=text.length
        }
      }
      const tracks=scope.original.songs.map((song,idx)=>{
        const tags=song.info?.tags
        const yearNum=tags?.year && /^\d{4}$/u.test(tags.year) ? Number(tags.year) : null
        return {
          trackId:String(song.id),
          relativePath:song.entry.rel,
          audioFormat:song.entry.ext.toUpperCase(),
          discNumber:song.entry.disc||1,
          trackNumber:tags?.number||idx+1,
          durationMs:song.info ? Math.round(song.info.seconds*1000) : null,
          title:tags?.title||path.parse(song.entry.rel).name,
          artist:tags?.performer||tags?.artist||'',
          album:tags?.album||scope.name,
          albumArtist:tags?.artist||undefined,
          year:yearNum,
        }
      })
      return await this.ports.recognize!({
        albumDirPath:scope.original.files.dir,
        ...(cueTexts.length>0 ? {cueTexts} : {}),
        tracks,
      })
    })
  }
  async prepare(id:string,opts:IngestOptions,supplement:boolean) {
    return this.exclusive(async()=>{
      const scope=this.current
      requireGate(scope&&scope.id===id&&typeof supplement==='boolean','请重新预检原始目录。')
      const {original}=scope
      validateOptions(opts,original.songs.length)
      const o=normalizeOptions(opts)
      const draft=plan(original,o,false)
      requireGate(!draft.red.length,draft.red.slice(0,3).join(' · '))
      await volume(this.mount)
      requireGate((await inventory(original.files.dir)).stamp===original.files.stamp,'源目录已变化，请重新打开。')
      const root=await subdir(await subdir(this.mount,LIBRARY),o.category)
      const authority=await this.ports.assertActive(scope.dataset,root)
      const inbox=await subdir(this.mount,INBOX)
      const stageRoot=await subdir(inbox,'.mousa-staging',true)
      const stage=path.join(stageRoot,randomUUID())
      await mkdir(stage,{mode:0o700})
      const {staged,options,proof,extraNotes}=await this.writeAlbum(original,o,draft,stage,supplement)
      const candidate=await this.report(scope,staged,options,true)
      candidate.notes=[...new Set([...extraNotes,...draft.notes,...candidate.notes])]
      const target=path.join(this.mount,LIBRARY,candidate.target)
      scope.id=candidate.id=randomUUID()
      if(!candidate.red.length)scope.candidate={files:staged.files,target,root,authority,report:structuredClone(candidate),proof}
      else scope.candidate=undefined
      return candidate
    })
  }
  async commit(id:string,decision:IngestDecision){
    return this.exclusive(async()=>{
      const scope=this.current
      requireGate(scope&&scope.id===id&&scope.candidate,'请先完成标准化及复验。')
      requireGate(!this.retry,'请先完成上一张专辑的扫描重试。')
      const {files,target,root,authority,report,proof}=scope.candidate
      requireGate(!report.red.length && decision && (!report.yellow.length||decision.acceptWarnings===true)
        && (!report.editions.length||decision.newEdition===true)&&(!report.artists.length||decision.distinctArtist===true),'请逐项确认查重结果与待补资料。')
      const check=async()=>{
        await volume(this.mount)
        requireGate(root===await subdir(await subdir(this.mount,LIBRARY),report.options.category)
          && authority===await this.ports.assertActive(scope.dataset,root),'音乐库授权或目录已变化，请重新预检。')
      }
      await check()
      const lookup=await this.ports.lookup(scope.dataset,report.options)
      requireGate(JSON.stringify(lookup.editions)===JSON.stringify(report.editions)
        &&JSON.stringify(lookup.artists)===JSON.stringify(report.artists),'曲库查重结果已变化，请重新预检。')
      this.state='复核原件和候选副本'
      const parent=await subdir(root,path.basename(path.dirname(target)),true)
      requireGate(path.dirname(target)===parent,'目标目录异常。')
      await publish({
        mount:this.mount,source:scope.original.files,staged:files,target,
        fromInbox:scope.fromInbox,cacheRoot:this.options.cacheInbox,proof,check,
      })
      if (!scope.fromInbox) {
        await this.recordImported(scope.original.files.dir,report.target)
      }
      this.current=undefined
      this.retry={dataset:scope.dataset,root,authority,commandId:ingestCommandId(),album:path.relative(root,target)}
      this.state='启动目标音乐库增量扫描'
      return {target:report.target,scanned:await this.startScan()}
    })
  }
  private async startScan() {
    const request=this.retry
    if(!request)return false
    try {
      await this.ports.scan(request.dataset,request.root,request.authority,request.commandId,request.album)
      this.retry=undefined
      return true
    }catch{return false}
  }
  retryScan(){return this.exclusive(()=>this.startScan())}
}
