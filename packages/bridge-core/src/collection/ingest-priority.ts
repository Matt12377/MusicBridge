import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import path from 'node:path'
import { isCollectionId, isLocalCatalogRevision } from '@music-bridge/contracts'

// 只在同一台 Mac 的 Main 与 Owner 之间传递排序提示。正式根、读许可和扫描事务仍由 Owner 单独校验。
export interface IngestOrder {
  commandId:string
  datasetId:string
  libraryRootId:string
  sourceRootId:string
  rootRevision:string
  rootPath:string
}
const rootPrefix='/Volumes/RoonMusic-4/RoonMusic/'
const categories=['华语','欧美','日韩','古典','爵士','纯音乐']
const prefix='1a9e57aa-'
export const ingestCommandId=()=>prefix+randomUUID().slice(9)
export const isIngestCommand=(id:string)=>id.startsWith(prefix)&&isCollectionId(id)
export const validAlbumPath=(relative:unknown):relative is string=>
  typeof relative==='string'&&relative.split('/').length===2&&relative.split('/').every(
    name=>name.trim().length>0&&!name.startsWith('.')&&!/[\x00-\x1f\x7f\\:]/u.test(name)&&Buffer.byteLength(name)<=240)

export type IngestOrderScope = 'priority-first' | 'album-only'
export interface IngestOrderHint {
  relative: string
  scope: IngestOrderScope
}
export type IngestOrderResult = string | IngestOrderHint

export function normalizeIngestOrderResult(value: unknown): IngestOrderHint | undefined {
  if (validAlbumPath(value)) return { relative: value, scope: 'priority-first' }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
    if (keys.length === 2 && validAlbumPath(record.relative)
      && (record.scope === 'album-only' || record.scope === 'priority-first')) {
      return { relative: record.relative, scope: record.scope }
    }
  }
  return undefined
}

async function hint(directory:string,order:IngestOrder) {
  if (!isIngestCommand(order.commandId)||![order.datasetId,order.libraryRootId,order.sourceRootId].every(isCollectionId)
    ||!isLocalCatalogRevision(order.rootRevision)||!categories.some(name=>order.rootPath===rootPrefix+name))return
  const st=await lstat(directory),uid=process.getuid?.()
  if (!st.isDirectory()||uid===undefined||st.uid!==uid||(st.mode&0o022)||await realpath(directory)!==directory)return
  const scope=createHash('sha256').update(JSON.stringify([order.commandId,order.datasetId,order.libraryRootId,
    order.sourceRootId,order.rootRevision,order.rootPath])).digest('hex')
  return {uid,file:path.join(directory,'ingest-order-v1-'+scope+'.json')}
}

/** 只创建一份私有入库凭据。重试沿用相同命令，不覆盖旧文件。 */
export async function offerIngestOrder(directory:string,order:IngestOrder,relative:string,scope:IngestOrderScope='priority-first'):Promise<boolean>{
  if(!validAlbumPath(relative))return false
  const grant=await hint(directory,order)
  if(!grant)return false
  const payload=scope==='album-only'?{relative,scope}:relative
  const fd=await open(grant.file,'wx',0o600)
  try {await fd.writeFile(JSON.stringify(payload));await fd.sync()} finally {await fd.close()}
  return true
}

export async function readIngestOrder(directory:string,order:IngestOrder):Promise<IngestOrderResult|undefined>{
  const grant=await hint(directory,order)
  if(!grant)return
  const st=await lstat(grant.file)
  if(!st.isFile()||st.uid!==grant.uid||st.nlink!==1||(st.mode&0o7777)!==0o600||!st.size||st.size>1024)return
  const fd=await open(grant.file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const bytes=Buffer.alloc(st.size+1)
    const {bytesRead}=await fd.read(bytes,0,bytes.length,0),after=await fd.stat()
    if(bytesRead!==st.size||after.size!==st.size||after.ctimeMs!==st.ctimeMs||after.mode!==st.mode||after.dev!==st.dev
      ||after.ino!==st.ino||after.uid!==st.uid||after.nlink!==1||!after.isFile())return
    const parsed:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,bytesRead)))
    if(validAlbumPath(parsed))return parsed
    const normalized=normalizeIngestOrderResult(parsed)
    if(normalized)return normalized
  } finally {await fd.close()}
}
