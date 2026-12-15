import path from 'node:path'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { ingestCommandId } from '../../../../../packages/bridge-core/src/collection/ingest-priority.js'
import type { IngestOptions, IngestDecision, IngestReport, Category } from '../../shared/ingest.js'
import { ingestCategories } from '../../shared/ingest.js'
import { getRustMediaWorkerPool } from '../../../../../packages/bridge-core/src/library/rust-media-worker.js'
import { embedded, probe, renderTrack, type Tags } from './media.js'
import { coverHealth, normalizeOptions, plan, rawIssues, readAlbum, rows, standardExt, suggestions, type Plan, type RecordSet } from './album.js'
import { MOUNT, INBOX, LIBRARY, directory, boundedFile, exists, inventory, publish, sameOrInside, subdir, volume, type Inventory } from './storage.js'
import { GateError, requireGate, safeName, validLrc, validateOptions } from './rules.js'

export interface IngestPorts {
  dataset():Promise<string>
  assertActive(dataset:string,root:string):Promise<string>
  lookup(dataset:string,options:IngestOptions):Promise<{editions:string[];artists:string[]}>
  lyrics(tags:Tags,duration:number):Promise<Buffer|undefined>
  cover(o:IngestOptions):Promise<Buffer|undefined>
  scan(dataset:string,root:string,authority:string,commandId:string,album:string):Promise<void>
}
interface Session {
  id:string
  dataset:string
  name:string
  original:RecordSet
  fromInbox:boolean
  candidate?:{
    files:Inventory;target:string;root:string;authority:string;report:IngestReport;proof:unknown
  }
}
const albumName=(e:string)=>e.normalize('NFC')
export class IngestService {
  private current?:Session
  private folders=new Map<string,string>()
  private busy=false
  private state=''
  private retry?:{dataset:string;root:string;authority:string;commandId:string;album:string}
  constructor(private ports:IngestPorts,private mount=MOUNT){}
  progress(){return this.state}
  pendingScan(){return Boolean(this.retry)}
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
  async list(){
    await volume(this.mount)
    const inbox=await subdir(this.mount,INBOX)
    const next=new Map<string,string>()
    const result=[]
    for(const ent of await readdir(inbox,{withFileTypes:true})){
      if(!ent.isDirectory()||ent.name.startsWith('.'))continue
      const dir=path.join(inbox,ent.name)
      const st=await directory(dir)
      const id=[...this.folders].find(([,v])=>v===dir)?.[0]??randomUUID()
      next.set(id,dir)
      result.push({id,name:ent.name,version:st.ino+'/'+st.mtimeMs})
    }
    this.folders=next
    return result.sort((a,b)=>a.name.localeCompare(b.name))
  }
  open(id:string, category:Category) {
    const dir=this.folders.get(id)
    requireGate(dir,'待入库目录已变化，请刷新。')
    return this.load(dir,category,true)
  }
  /** dir 只能来自 Electron 原生选择框或确认过的原生拖入。 */
  importLocal(dir:string,category:Category) {
    requireGate(path.isAbsolute(dir) && dir===path.resolve(dir) && !sameOrInside(this.mount,dir)
      && !sameOrInside(dir,this.mount) && dir.split('/').filter(Boolean).length>=3,'只接受本地单张专辑目录。')
    return this.load(dir,category,false)
  }
  private load(dir:string,category:Category,fromInbox:boolean) {
    return this.exclusive(async()=>{
      requireGate(ingestCategories.includes(category),'请选择音乐分类。')
      this.current=undefined
      const st=await volume(this.mount)
      if(!fromInbox) requireGate((await directory(dir)).dev!==st.dev && path.dirname(dir)!=='/Volumes','请从本机选择专辑，或先将新专辑放到预检区。')
      const dataset=await this.ports.dataset()
      const files=await inventory(dir)
      const original=await readAlbum(files,this.progressLine)
      const options=suggestions(original,category)
      const scope:Session={dataset,name:path.basename(dir),id:randomUUID(),original,fromInbox}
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
    return {id:scope.id,name:scope.name,options,prepared,coverPreview,target,tracks:rows(record,draft),red:[...new Set(red)],yellow:[...new Set(draft.yellow)],notes:draft.notes,...lookup}
  }
  private async pictures(record:RecordSet,options:IngestOptions,supplement:boolean,stage:string){
    const {files,cover}=record
    const direct=cover && await boundedFile(path.join(files.dir,cover.rel),16*1024*1024)
    let image:Buffer|undefined=direct
    if (!image){
      for (const track of record.songs) {
        if (!track.info?.imageSize) continue
        image=await embedded(path.join(files.dir,track.entry.rel)).catch(()=>undefined)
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
  private async writeAlbum(record:RecordSet,o:IngestOptions,draft:Plan,stage:string,supplement:boolean) {
    const {files}=record, proof:unknown[]=[]
    const expected=new Map<string,{sha:string;tags:Tags;rate:number;channels:number;bits:number;duration:number;dsd:boolean}>()
    const image=await this.pictures(record,o,supplement,stage)
    for(const song of record.songs) {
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
    requireGate(expected.size===draft.retained.size,'来源不完整，未允许发布。')
    for(const file of files.files) {
      if(file===record.cover || !['jpg','jpeg','png','pdf','tif','tiff','bmp'].includes(file.ext) || path.basename(file.rel).startsWith('.'))continue
      const dir=await subdir(stage,file.ext==='pdf'?'Booklet':'Scans',true)
      const name=safeName(file.rel.replaceAll('/',' - '))
      await copyFile(path.join(files.dir,file.rel),path.join(dir,name),constants.COPYFILE_EXCL)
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
    return {staged,options:{...o,tracks},proof}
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
      const {staged,options,proof}=await this.writeAlbum(original,o,draft,stage,supplement)
      const candidate=await this.report(scope,staged,options,true)
      candidate.notes=[...draft.notes,...candidate.notes]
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
      await publish({mount:this.mount,source:scope.original.files,staged:files,target,fromInbox:scope.fromInbox,proof,check})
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
