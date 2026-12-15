import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { extension, requireGate, GateError } from './rules.js'
import { ingestCategories } from '../../shared/ingest.js'

export const MOUNT='/Volumes/RoonMusic-4'
export const INBOX='_Mousa_Inbox'
export const QUARANTINE='_Mousa_Quarantine'
export const LIBRARY='RoonMusic'
export interface Entry {rel:string; bytes:number; disc:number; ext:string; stamp:string}
export interface Inventory {dir:string; files:Entry[]; stamp:string}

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
export async function inventory(dir:string):Promise<Inventory> {
  const root=await directory(dir)
  const stamp=createHash('sha256').update([root.dev,root.ino].join(':')), files:Entry[]=[]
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
      const serial=JSON.stringify([rel,st.ino.toString(),st.size.toString(),st.mtimeNs.toString(),st.ctimeNs.toString()])
      stamp.update(serial)
      if (st.isDirectory()) {
        const cd=/^(?:cd|disc)\s*([1-9]\d?)$/iu.exec(name)
        await walk(f,depth+1,cd&&!depth ? +cd[1] : -1)
      } else {
        requireGate(st.isFile() && st.nlink===1n,'不接受硬链接和非常规文件。')
        files.push({rel,bytes:Number(st.size),ext:extension(f),disc,stamp:serial})
      }
    }
  }
  await walk(dir,0,1)
  return {dir,files,stamp:stamp.digest('hex')}
}

// Node 的 rename() 会覆盖已存在的空目录；使用 macOS RENAME_EXCL，即使网络卷不支持也绝不降级。
const exclusiveRename=[
  'import os,ctypes,sys',
  'lib=ctypes.CDLL(None,use_errno=True)',
  'f=lib.renamex_np',
  'f.argtypes=(ctypes.c_char_p,ctypes.c_char_p,ctypes.c_uint)',
  'if f(os.fsencode(sys.argv[1]),os.fsencode(sys.argv[2]),4)!=0: sys.exit(1)',
].join('\n')
async function move(src:string,dst:string) {
  await directory(src);await directory(path.dirname(dst))
  requireGate(!await exists(dst),'目标目录已存在，禁止覆盖。')
  try { await promisify(execFile)('/usr/bin/python3',['-I','-S','-B','-c',exclusiveRename,src,dst],{timeout:60000}) }
  catch { throw new GateError('独占移动失败，请检查卷、目录冲突及隔离清单。') }
}
async function writeNew(file:string,text:string) {
  const h=await open(file,'wx',0o600)
  try {await h.writeFile(text,'utf8');await h.sync()} finally {await h.close()}
}
function csv(s:string) {return '"'+(/^[\s]*[=+@-]/u.test(s)?"'":"")+s.replaceAll('"','""')+'"'}
export async function publish(input:{
  mount:string;source:Inventory;staged:Inventory;target:string;fromInbox:boolean
  proof:unknown; check:()=>Promise<void>
}) {
  const {mount,source,staged,target,fromInbox}=input
  await volume(mount)
  const inbox=await subdir(mount,INBOX)
  const library=await subdir(mount,LIBRARY)
  const parts=path.relative(library,target).split(path.sep)
  const stageRoot=await subdir(inbox,'.mousa-staging')
  requireGate(parts.length===3 && ingestCategories.some(c=>c===parts[0])
    && parts.every(name=>name.length>0 && !name.startsWith('.')) && target===path.join(library,...parts)
    && path.dirname(staged.dir)===stageRoot && staged.dir===path.resolve(staged.dir)
    && (fromInbox ? path.dirname(source.dir)===inbox && !path.basename(source.dir).startsWith('.')
      : !sameOrInside(mount,source.dir) && !sameOrInside(source.dir,mount) && (await directory(source.dir)).dev!==(await directory(mount)).dev),
    '目录范围不匹配。')
  await subdir(await subdir(library,parts[0]),parts[1])
  requireGate(!await exists(target),'目标目录已存在，无法覆盖，请另选版次。')
  await directory(path.dirname(target))
  const id=new Date().toISOString().slice(0,10).replaceAll('-','')+'-Inbox-'+randomUUID()
  const quarantine=await subdir(mount,QUARANTINE,true)
  const batch=await subdir(quarantine,id,true)
  const backup=path.join(await subdir(batch,INBOX,true),path.basename(source.dir))
  const manifest=[['操作','来源','隔离位置','字节数','原始文件指纹','标准入库目录'],...source.files.map(f=>[
    fromInbox?'隔离':'保留本地来源',path.join(source.dir,f.rel),fromInbox?path.join(backup,f.rel):'',String(f.bytes),f.stamp,target,
  ])].map(row=>row.map(csv).join(',')).join('\r\n')
  await writeNew(path.join(batch,'manifest.csv'),'\uFEFF'+manifest+'\r\n')
  await writeNew(path.join(batch,'verification.json'),JSON.stringify({id,source:source.stamp,prepared:staged.stamp,target,proof:input.proof},null,2))
  requireGate((await inventory(source.dir)).stamp===source.stamp && (await inventory(staged.dir)).stamp===staged.stamp,'文件已变化，请重新预检。')
  await input.check()
  if (fromInbox) {
    await move(source.dir,backup)
    requireGate((await inventory(backup)).stamp===source.stamp,'原件已经隔离，请查阅清单核对变更。')
  }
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
  requireGate((await inventory(target)).stamp===staged.stamp, '已移动。目标清单需复核，请勿重复入库。')
  await writeNew(path.join(batch,'committed.json'),JSON.stringify({id,target,completedAt:new Date().toISOString()}))
}
