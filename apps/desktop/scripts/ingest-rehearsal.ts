/** 本机外置测试副本验收。复用正式服务的文件、编解码、安全发布逻辑；不代替应用侧查重与扫描。 */
import { realpath, readFile, writeFile, lstat } from 'node:fs/promises'
import path from 'node:path'
import { closeRustMediaWorkerPool } from '../../../packages/bridge-core/src/library/rust-media-worker.js'
import { IngestService } from '../src/main/ingest/service.js'
import { requireGate } from '../src/main/ingest/rules.js'
import { type Category, ingestCategories } from '../src/shared/ingest.js'

const [, ,mount, category, overrides]=process.argv
try {
  const approved='/Volumes/LifeWeave/Developer/CommandLine/'
  requireGate(mount&&mount.startsWith(approved)&&await realpath(mount)===mount
    &&(await lstat(mount)).dev===(await lstat(approved)).dev,'仅接受外置本机测试目录。')
  requireGate(ingestCategories.includes(category as Category),'必须指定六库之一。')
  requireGate(process.env.MB_MEDIA_WORKER_BINARY && /^[a-f0-9]{64}$/u.test(process.env.MB_MEDIA_WORKER_BINARY_SHA256??''),'请设置已核验的 media-worker 及 SHA-256。')
  const service=new IngestService({
    dataset:async()=> 'test-only',assertActive:async()=> 'test-root',lookup:async()=>({artists:[],editions:[]}),
    lyrics:async()=>undefined, cover:async()=>undefined,
    scan:async()=>{throw new Error('测试副本不连接真实曲库。')},
  },mount)
  const folders=await service.list()
  requireGate(folders.length===1,'预检区请仅放一张专辑的副本。')
  const initial=await service.open(folders[0].id,category as Category)
  const save=(name:string,value:unknown)=>writeFile(path.join(mount,name),JSON.stringify(value,null,2),{flag:'wx'})
  await save('01-initial.json',initial)
  const edit=overrides?JSON.parse(await readFile(overrides,'utf8')):{}
  const candidate=await service.prepare(initial.id,{...initial.options,...edit},false)
  await save('02-verified.json',candidate)
  requireGate(!candidate.red.length,candidate.red.slice(0,3).join('、'))
  const result=await service.commit(candidate.id,{acceptWarnings:true,newEdition:false,distinctArtist:false})
  await save('03-published.json',{...result,notice:'本机副本验收。未执行远端查重、联网补齐或正式扫描。'})
  console.log('初检红灯',initial.red.length,'复验红灯',candidate.red.length,'复验黄灯',candidate.yellow.length,'曲目',candidate.tracks.length,'测试目录',result.target)
} finally {await closeRustMediaWorkerPool()}
