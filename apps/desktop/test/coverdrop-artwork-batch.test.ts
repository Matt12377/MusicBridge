import assert from 'node:assert/strict'
import test from 'node:test'
import {randomUUID} from 'node:crypto'
import type {LocalAlbumQuery,LocalAlbumSummary,LocalAlbumVersionedPage,LocalWorkbenchReceipt} from '@music-bridge/contracts'
import {enumerateArtworkBatch,applyArtworkRow,settleArtworkRow,type ArtworkBatchRow} from '../src/renderer/src/composables/application/local-library-workbench/artwork-batch.js'

const rootId = randomUUID()
const album = (n:number): LocalAlbumSummary => ({id:'edition-'+n,kind:'edition',editionId:randomUUID(),rootId,title:n<2?'同名专辑':'专辑 '+n,
  artists:['歌手'],year:null,versionLabel:n===0?'首版':'再版',revision:'1',trackCount:1,representativeTrackId:randomUUID(),artworkAvailable:false,statuses:['missing-artwork']})
const rows = Array.from({length:205},(_,i)=>album(i))
const scope = {rootId,query:'',filter:'missing-artwork' as const}
function page(request:LocalAlbumQuery):LocalAlbumVersionedPage {
  const items=rows.slice(request.offset,request.offset+request.limit)
  return {revision:'v1',page:{...request,items,total:rows.length,hasMore:request.offset+items.length<rows.length,
    counts:{all:205,'missing-artwork':205,'has-artwork':0,'missing-lyrics':0,'metadata-issue':0,'cue-unsplit':0,'loose-audio':0,'parse-failed':0,'track-named-audio':0}}} as LocalAlbumVersionedPage
}
test('当前筛选包括未打开页面与同名再版，期间曲库变化时中止',async()=>{
  const offsets:number[]=[]
  const result=await enumerateArtworkBatch({async queryLocalAlbumsVersioned(query){offsets.push(query.offset);return page(query)}},scope,()=>true)
  assert.deepEqual(offsets,[0,100,200]);assert.equal(result.length,205);assert.notEqual(result[0]!.id,result[1]!.id)
  await assert.rejects(enumerateArtworkBatch({async queryLocalAlbumsVersioned(query){return {...page(query),revision:query.offset?'v2':'v1'}}},scope,()=>true),/发生变化/u)
})
test('中断后只核对原命令，其他专辑回执不算本张保存成功',async()=>{
  const original={datasetId:randomUUID(),commandId:randomUUID(),planId:randomUUID(),kind:'artwork' as const,expectedRevision:'1',contextFingerprint:'e'.repeat(64),planHash:'a'.repeat(64)}
  const row:ArtworkBatchRow={batch:'current',index:0,album:rows[0]!,state:'sending',request:original,message:''}
  const receipt={...original,state:'complete',items:[{albumId:row.album.id,state:'applied'}]} as unknown as LocalWorkbenchReceipt
  assert.equal(settleArtworkRow(row,{...receipt,commandId:randomUUID()}).state,'sending')
  let reads=0,applies=0,writes=0
  const api={async readLocalWorkbenchReceipt(input:typeof original){assert.deepEqual(input,original);reads++;return receipt},async applyLocalWorkbenchPlan(){applies++;throw Error()}}
  const result=await applyArtworkRow(api as unknown as typeof window.musicBridge,original.datasetId,row,async()=>{writes++})
  assert.equal(result.state,'applied');assert.deepEqual([reads,applies,writes],[1,0,1])
})
