import path from 'node:path'
import type { CoreSupervisor } from '../core-supervisor.js'
import type { IngestPorts } from './service.js'
import { simplify } from '../../shared/ingest-simplify.js'
import { MultiSourceLyricsResolver } from '../../../../../packages/bridge-core/src/governance/multi-source-lyrics.js'
import { key, requireGate } from './rules.js'
import { coverHealth } from './album.js'
import { ingestCategories } from '../../shared/ingest.js'
import { MOUNT, LIBRARY } from './storage.js'
import { offerIngestOrder, validAlbumPath } from '../../../../../packages/bridge-core/src/collection/ingest-priority.js'

function near(a:string,b:string):boolean {
  if (a===b || Math.min(a.length,b.length)<3 || Math.abs(a.length-b.length)>1)return false
  if (a.length===b.length)return [...a].filter((x,i)=>x!==b[i]).length===1
  const [lo,hi]=a.length<b.length?[a,b]:[b,a]
  return [...hi].some((_,i)=>hi.slice(0,i)+hi.slice(i+1)===lo)
}
async function fetchCover(href:string) {
  const url=new URL(href)
  if(url.protocol!=='https:' || url.username || url.password || url.port
    || !/(?:^|\.)(?:mzstatic\.com|music\.126\.net|dzcdn\.net)$/iu.test(url.hostname))return
  const response=await fetch(url,{signal:AbortSignal.timeout(9000),redirect:'error'})
  if(!response.ok||!response.body||Number(response.headers.get('content-length'))>=4194304) {
    await response.body?.cancel();return
  }
  const reader=response.body.getReader()
  try {
    const parts:Buffer[]=[];let total=0
    while(true){
      const r=await reader.read()
      if(r.done)break
      total+=r.value.length
      if(total>=4194304)return
      parts.push(Buffer.from(r.value))
    }
    const b=Buffer.concat(parts)
    if(!coverHealth(b))return b
  } finally {await reader.cancel().catch(()=>undefined)}
}

export function desktopIngestPorts(core:Pick<CoreSupervisor,'request'>,directory?:string):IngestPorts {
  const dataset=async()=>(await core.request('commandOutbox.context',{})).datasetId
  const lyrics=new MultiSourceLyricsResolver(fetch)
  async function root(id:string,dir:string){
    requireGate(ingestCategories.some(c=>dir===path.join(MOUNT,LIBRARY,c)),'仅允许六个正式音乐库。')
    requireGate(id===await dataset(),'工作库已变更，请重新预检。')
    const health=await core.request('libraryGovernance.getHealth',{})
    const rootPath=path.normalize(dir).normalize('NFC')
    const roots=health.roots.filter(r=>path.resolve(r.path).normalize('NFC')===rootPath)
    requireGate(roots.length===1 && !roots[0].overlappedByRootId,'目标分类尚未作为独立音乐库接入。')
    const entries=await core.request('localRelocation.roots',{},id)
    const entry=entries.find(r=>r.root.id===roots[0].rootId && r.root.sourceRootId===roots[0].sourceRootId)
    requireGate(entry && entry.availability==='ONLINE' && entry.root.role==='library','目标音乐库不在线。')
    return {target:entry.root,authority:JSON.stringify([id,dir,entry.root.id,entry.root.sourceRootId,entry.root.revision])}
  }
  return {
    dataset,
    async assertActive(id,dir){return (await root(id,dir)).authority},
    async scan(id,dir,expected,commandId,album){
      const {target,authority}=await root(id,dir)
      requireGate(expected===authority,'入库目标已变化，请核对原音乐库。')
      requireGate(validAlbumPath(album),'扫描的目标专辑路径无效。')
      // 私有单专辑定向扫描凭据不能取代授权。即使凭据写入失败，原增量扫描仍然安全覆盖这张专辑。
      if(directory)await offerIngestOrder(directory,{commandId,datasetId:id,libraryRootId:target.id,sourceRootId:target.sourceRootId,
        rootRevision:target.revision,rootPath:dir},album,'album-only').catch(()=>false)
      const job=await core.request('localScan.start',{commandId,libraryRootId:target.id,expectedRootRevision:target.revision},id)
      requireGate(job?.jobId && job.datasetId===id && job.libraryRootId===target.id && job.sourceRootId===target.sourceRootId
        && job.rootRevision===target.revision && ['pending','running','completed'].includes(job.phase),'增量扫描尚未确认。')
    },
    async lookup(id,o){
      const fold=(v:string)=>key(o.category==='华语'?simplify(v):v)
      const query=o.album.trim()
      const a=await core.request('localArtist.search',{query,offset:0,limit:100},id)
      const editions=new Set<string>(),artists=new Set<string>()
      const performer=fold(o.artist), album=fold(o.album)
      for(const hit of a.albums.items) {
        const title=fold(hit.title.replace(/(?:\[[^\]]+\]\s*)+$/u,''))
        if((title===album || title.startsWith(album)) && hit.artists.some(v=>fold(v)===performer)) {
          editions.add(hit.title+' · '+(hit.versionLabel||hit.year||hit.sourceLabel||'版次未标')+' · '+hit.trackCount+' 首')
        }
      }
      if(a.albums.hasMore)editions.add('同名候选较多，请核实是否为另一版次')
      const prefix=[...o.artist].slice(0,Math.max(2,Math.min(8,performer.length-1))).join('')
      const matches=await core.request('localArtist.list',{query:prefix,offset:0,limit:100},id)
      for(const hit of matches.items) if(near(performer,fold(hit.name)))artists.add(hit.name)
      return {editions:[...editions].sort(),artists:[...artists].sort()}
    },
    async lyrics(tags,seconds){
      const candidate=await lyrics.findBestSyncedLyrics({title:tags.title,artist:tags.performer,album:tags.album,durationMs:Math.round(seconds*1000)},true)
      if(!candidate || candidate.score<75 || !candidate.synced)return
      return Buffer.from(candidate.lrcText.replace(/^\uFEFF/u,'').replace(/\r\n?/gu,'\n'),'utf8')
    },
    async cover(o){
      const fold=(v:string)=>key(o.category==='华语'?simplify(v):v)
      const {candidates}=await core.request('libraryGovernance.searchAlbumCovers',{artist:o.artist,album:o.album,query:o.artist+' '+o.album})
      for(const c of candidates.slice(0,12)){
        if(fold(c.artistName)!==fold(o.artist)||fold(c.albumName)!==fold(o.album))continue
        const bytes=await fetchCover(c.imageUrl).catch(()=>undefined)
        if(bytes)return bytes
      }
    },
  }
}
