import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath, rename } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { extension, requireGate, GateError } from './rules.js'
import { ingestCategories } from '../../shared/ingest.js'

export const MOUNT='/Volumes/RoonMusic-4'
export const INBOX='_Mousa_Inbox'
export const QUARANTINE='_Mousa_Quarantine'
export const LIBRARY='RoonMusic'
export const CACHE_MOUNT='/Volumes/Cache'
export const CACHE_INBOX='Album cache'
export interface Entry {rel:string; bytes:number; disc:number; ext:string; stamp:string}
export interface Inventory {dir:string; files:Entry[]; stamp:string}

const STRICT_DISC_RE = /^(?:cd|disc)[\s_-]*([1-9]\d?)$/iu
const NAMED_DISC_RE = /(?:^|[^\p{L}\d])(?:cd|disc)[\s_-]*([1-9]\d?)(?:$|[^\d])/iu
const ARTWORK_DIR_RE = /^(?:scans?|artwork|booklet|covers?|pics?|images?)$|-pic$/iu

export function parseDiscFolderNumber(name: string, allowNamed = false): number | null {
  const trimmed = name.normalize('NFKC').trim()
  if (!trimmed || ARTWORK_DIR_RE.test(trimmed)) return null
  const m = STRICT_DISC_RE.exec(trimmed) ?? (allowNamed ? NAMED_DISC_RE.exec(trimmed) : null)
  if (!m) return null
  const num = Number(m[1])
  return Number.isSafeInteger(num) && num >= 1 && num <= 32 ? num : null
}

export async function directory(dir:string) {
  const st=await lstat(dir)
  requireGate(st.isDirectory() && !st.isSymbolicLink() && (await realpath(dir)).normalize('NFC')===dir.normalize('NFC'), '拒绝链接、离线或非目录路径。')
  return st
}
export async function exists(file:string) {
  try { await lstat(file); return true } catch (e) {
    if ((e as NodeJS.ErrnoException).code==='ENOENT') return false
    throw e
  }
}
export async function subdir(parent:string,name:string,create=false):Promise<string> {
  requireGate(name!=='.' && name!=='..' && name && !/[/\\\0\r\n]/u.test(name),'目录名不合法。')
  const base=await directory(parent), dir=path.join(parent,name)
  if (create && !await exists(dir)) await mkdir(dir,{mode:0o700})
  const st=await directory(dir)
  requireGate(st.dev===base.dev,'禁止跨磁盘创建目录。')
  return dir
}
export async function volume(mount:string) {
  const st=await directory(mount)
  if (mount===MOUNT) requireGate(st.dev!==(await lstat('/Volumes')).dev, 'NAS 未挂载。')
  await subdir(mount,LIBRARY)
  return st
}
export function sameOrInside(parent:string,child:string):boolean {
  const rel=path.relative(parent.normalize('NFC').toLowerCase(),child.normalize('NFC').toLowerCase())
  return rel==='' || (!rel.startsWith('../') && rel!=='..' && !path.isAbsolute(rel))
}
export async function boundedFile(file:string,limit:number) {
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW)
  try {
    const st=await handle.stat()
    requireGate(st.isFile() && st.size<=limit,'资料大小超限。')
    const data=Buffer.alloc(st.size)
    let n=0
    while (n<data.length) {
      const part=await handle.read(data,n,data.length-n,n)
      requireGate(part.bytesRead,'读取中断。'); n+=part.bytesRead
    }
    return data
  } finally {await handle.close()}
}
/** SMB 的目录编号、ctime 及时间精度都可能变化。只对独立普通文件取完整字节摘要，元数据不能代替内容核验。 */
async function fileDigest(file:string,bytes:number,dev:number,buffer:Buffer) {
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  const check=async()=>{
    const st=await handle.stat()
    requireGate(st.isFile()&&st.dev===dev&&st.nlink===1&&st.size===bytes,'核对过程中来源发生变化，请重新预检。')
  }
  try {
    await check()
    const hash=createHash('sha256')
    let read=0
    while(read<bytes) {
      const {bytesRead}=await handle.read(buffer,0,Math.min(buffer.length,bytes-read),read)
      requireGate(bytesRead>0,'读取中断，无法校验完整文件。')
      hash.update(buffer.subarray(0,bytesRead))
      read+=bytesRead
    }
    await check()
    return hash.digest('hex')
  } finally {await handle.close()}
}
export async function inventory(dir:string):Promise<Inventory> {
  const root=await directory(dir)
  const stamp=createHash('sha256').update('inventory-sha256-v1'), files:Entry[]=[]
  const buffer=Buffer.allocUnsafe(1024*1024)
  let seen=0
  async function walk(p:string,depth:number,disc:number) {
    requireGate(depth<=3, '存在多层子目录。请一次选择一个发行目录。')
    const names=(await readdir(p)).sort()
    requireGate(names.length<=2048,'目录过大，请单独选择一个发行目录。')
    for (const name of names) {
      requireGate(++seen<=2048 && !/[\x00-\x1f\x7f\\]/u.test(name),'目录条目过多或存在异常文件名。')
      const f=path.join(p,name), st=await lstat(f,{bigint:true})
      requireGate(!st.isSymbolicLink() && Number(st.dev)===root.dev,'目录含链接或嵌套卷，已停止。')
      const rel=path.relative(dir,f)
      if (st.isDirectory()) {
        stamp.update(JSON.stringify(['dir',rel]))
        const cd = depth === 0 ? parseDiscFolderNumber(name, true) : null
        await walk(f,depth+1,cd ?? -1)
      } else {
        requireGate(st.isFile() && st.nlink===1n,'不接受硬链接和非常规文件。')
        const bytes=Number(st.size)
        requireGate(Number.isSafeInteger(bytes),'文件大小异常，无法校验。')
        const digest=await fileDigest(f,bytes,root.dev,buffer)
        stamp.update(JSON.stringify(['file',rel,bytes,digest]))
        files.push({rel,bytes,ext:extension(f),disc,stamp:digest})
      }
    }
    requireGate(JSON.stringify((await readdir(p)).sort())===JSON.stringify(names),'清单核对时目录内容已变化，请重新预检。')
  }
  await walk(dir,0,1)
  return {dir,files,stamp:stamp.digest('hex')}
}

// 优先使用 RENAME_EXCL。只有明确返回 ENOTSUP 时才允许申请新的空目录作为保留位置。
const exclusiveRename=[
  'import os,ctypes,sys,errno',
  'lib=ctypes.CDLL(None,use_errno=True)',
  'f=lib.renamex_np',
  'f.argtypes=(ctypes.c_char_p,ctypes.c_char_p,ctypes.c_uint)',
  'if f(os.fsencode(sys.argv[1]),os.fsencode(sys.argv[2]),4)!=0:',
  '  sys.exit(45 if ctypes.get_errno() in (errno.ENOTSUP,errno.EOPNOTSUPP) else 1)',
].join('\n')
/** 在不支持 RENAME_EXCL 的卷上排他占用空目录，仅将整张专辑一次移入自己的预留位置。 */
export async function moveToReservedDirectory(src:string,dst:string) {
  const from=await directory(src),parent=await directory(path.dirname(dst))
  requireGate(from.dev===parent.dev && !sameOrInside(src,dst),'移动目录不在同一卷或互相嵌套。')
  try {await mkdir(dst,{mode:0o700})}
  catch {throw new GateError('目标目录已存在或不可写，禁止覆盖。')}
  const held=await open(dst,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW)
  try {
    const st=await held.stat({bigint:true})
    requireGate(st.isDirectory() && st.ino!==0n && Number(st.dev)===parent.dev
      && !(await readdir(dst)).length,'预留目录已发生变化。')
    await directory(src)
    const current=await lstat(dst,{bigint:true})
    requireGate(current.isDirectory()&&current.dev===st.dev&&current.ino===st.ino,'预留目录身份已变化。')
    // 不能将完整目录移入空位时保留现场，不对 NAS 发出删除指令、拆分曲目或逐个覆盖。
    await rename(src,dst)
  } finally {await held.close()}
}
async function renameWithTransientRetry(from:string,to:string) {
  for (let attempt=0; ; attempt++) {
    try { await rename(from,to); return }
    catch (e) {
      const code=(e as NodeJS.ErrnoException).code
      if (attempt>=2 || !code || !['EIO','EAGAIN','ESTALE','EBUSY'].includes(code)) throw e
      await new Promise(resolve=>setTimeout(resolve,150*(attempt+1)))
    }
  }
}
/** macOS smbfs 在未开启 FileId 查询时会按路径哈希生成合成 st_ino；整目录 rename 后子目录与文件在内核 vnode 缓存中仍保留旧路径 st_ino，需自顶向下同目录重命名刷新为稳定终值。 */
export async function refreshMovedDirectoryInodes(dir:string,depth=0):Promise<void> {
  requireGate(depth<=3,'存在多层子目录。请一次选择一个发行目录。')
  const names=(await readdir(dir)).sort()
  for (const name of names) {
    const full=path.join(dir,name)
    const st=await lstat(full,{bigint:true})
    requireGate(!st.isSymbolicLink(),'目录含链接或嵌套卷，已停止。')
    const tmp=path.join(dir,'.mousa-ino-'+randomUUID())
    await renameWithTransientRetry(full,tmp)
    try { await renameWithTransientRetry(tmp,full) }
    catch { throw new GateError('已移动但刷新目录元数据中断，请核对目标目录。') }
    if (st.isDirectory()) await refreshMovedDirectoryInodes(full,depth+1)
  }
}
async function move(src:string,dst:string) {
  await directory(src);await directory(path.dirname(dst))
  requireGate(!await exists(dst),'目标目录已存在，禁止覆盖。')
  try { await promisify(execFile)('/usr/bin/python3',['-I','-S','-B','-c',exclusiveRename,src,dst],{timeout:60000}) }
  catch (e) {
    if((e as {code?:number}).code===45){
      try {await moveToReservedDirectory(src,dst);return}
      catch(err){
        if(err instanceof GateError)throw err
        throw new GateError('卷不支持整目录移入预留位置，请检查隔离清单和目标空目录。')
      }
    }
    throw new GateError('独占移动失败，请检查卷、目录冲突及隔离清单。')
  }
}
async function writeNew(file:string,text:string) {
  const h=await open(file,'wx',0o600)
  try {await h.writeFile(text,'utf8');await h.sync()} finally {await h.close()}
}
function csv(s:string) {return '"'+(/^[\s]*[=+@-]/u.test(s)?"'":"")+s.replaceAll('"','""')+'"'}
export async function publish(input:{
  mount:string;source:Inventory;staged:Inventory;target:string;fromInbox:boolean;cacheRoot?:string
  proof:unknown; check:()=>Promise<void>
}) {
  const {mount,source,staged,target,fromInbox,cacheRoot}=input
  await volume(mount)
  const inbox=await subdir(mount,INBOX)
  const library=await subdir(mount,LIBRARY)
  const parts=path.relative(library,target).split(path.sep)
  const stageRoot=await subdir(inbox,'.mousa-staging')
  const inCache=Boolean(cacheRoot && sameOrInside(cacheRoot,source.dir) && source.dir!==cacheRoot)
  requireGate(parts.length===3 && ingestCategories.some(c=>c===parts[0])
    && parts.every(name=>name.length>0 && !name.startsWith('.')) && target===path.join(library,...parts)
    && path.dirname(staged.dir)===stageRoot && staged.dir===path.resolve(staged.dir)
    && (fromInbox ? sameOrInside(inbox,source.dir) && source.dir!==inbox && !sameOrInside(stageRoot,source.dir) && !path.basename(source.dir).startsWith('.')
      : !sameOrInside(mount,source.dir) && !sameOrInside(source.dir,mount) && (inCache || (await directory(source.dir)).dev!==(await directory(mount)).dev)),
    '目录范围不匹配。')
  await subdir(await subdir(library,parts[0]),parts[1])
  requireGate(!await exists(target),'目标目录已存在，无法覆盖，请另选版次。')
  await directory(path.dirname(target))
  const id=new Date().toISOString().slice(0,10).replaceAll('-','')+'-Inbox-'+randomUUID()
  const quarantine=await subdir(mount,QUARANTINE,true)
  const batch=await subdir(quarantine,id,true)
  const backup=path.join(await subdir(batch,INBOX,true),path.basename(source.dir))
  const manifest=[['操作','来源','隔离位置','字节数','原始文件 SHA-256','标准入库目录'],...source.files.map(f=>[
    fromInbox?'隔离':inCache?'保留下载区原件':'保留本地来源',path.join(source.dir,f.rel),fromInbox?path.join(backup,f.rel):'',String(f.bytes),f.stamp,target,
  ])].map(row=>row.map(csv).join(',')).join('\r\n')
  await writeNew(path.join(batch,'manifest.csv'),'\uFEFF'+manifest+'\r\n')
  const hashes=(v:Inventory)=>v.files.map(f=>({name:f.rel,bytes:f.bytes,sha256:f.stamp}))
  await writeNew(path.join(batch,'verification.json'),JSON.stringify({id,source:source.stamp,prepared:staged.stamp,target,proof:input.proof,
    originalFiles:hashes(source),preparedFiles:hashes(staged)},null,2))
  requireGate((await inventory(source.dir)).stamp===source.stamp,'原始文件已变化，请重新预检。')
  requireGate((await inventory(staged.dir)).stamp===staged.stamp,'候选文件已变化，请重新预检。')
  await input.check()
  if (fromInbox) {
    await move(source.dir,backup)
    requireGate((await inventory(backup)).stamp===source.stamp,'原件已经隔离，请查阅清单核对变更。')
  }
  const preMoveDirIno=(await lstat(staged.dir,{bigint:true})).ino
  try {
    await input.check()
    await move(staged.dir,target)
  } catch(e) {
    // 复验后若别人先创建了目标，候选目录仍在才能确认移动尚未发生。
    if (fromInbox && await exists(staged.dir) && !await exists(source.dir)) {
      try {
        await move(backup,source.dir)
        await writeNew(path.join(batch,'rolled-back.json'),JSON.stringify({id,rolledBack:true}))
      } catch { throw new GateError('入库中止。原件已受保护，请按隔离清单核对。') }
    }
    throw e
  }
  const postMoveDirIno=(await lstat(target,{bigint:true})).ino
  if (postMoveDirIno!==preMoveDirIno) {
    await refreshMovedDirectoryInodes(target)
  }
  requireGate((await inventory(target)).stamp===staged.stamp, '已移动。目标清单需复核，请勿重复入库。')
  await writeNew(path.join(batch,'committed.json'),JSON.stringify({id,target,completedAt:new Date().toISOString()}))
}
