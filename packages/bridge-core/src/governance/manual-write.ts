import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { inspectImageHeaderBuffer } from './local-cover-extractor.js';
import { replaceConfirmedTags } from './manual-tags.js';
import type { ControlledSourceWriteJournalEntry } from './service.js';

const run=promisify(execFile);
const sha=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const volume='/Volumes/RoonMusic-4';
const roots=new Set(['华语','欧美','日韩','古典','爵士','纯音乐']);
const getStat=(file:string)=>fs.lstat(file).catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return null;throw e;});
function requireSafe(ok:unknown,message:string):asserts ok { if (!ok) throw new Error(message); }
async function checkedFile(file:string, limit:number) {
  const fh=await fs.open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const stat=await fh.stat();
    requireSafe(stat.isFile() && stat.nlink===1 && stat.size>0 && stat.size<=limit,'源文件过大或存在链接，已保留原件');
    return await fh.readFile();
  } finally {await fh.close();}
}
async function mkdirChecked(base:string,parts:string[],create:boolean) {
  let d=base;
  for(const name of parts){
    requireSafe(name && !['.','..'].includes(name) && !/[\/\\\x00-\x1f]/u.test(name),'目录不安全');
    d=path.join(d,name);
    if (create && !await getStat(d)) await fs.mkdir(d,{mode:0o700});
    requireSafe((await fs.lstat(d)).isDirectory(),'不允许使用目录链接');
  }
  requireSafe((await fs.realpath(d)).normalize('NFC')===d.normalize('NFC'),'目录真实位置已变化');
  return d;
}

export function validateManualLrc(text:string) {
  const lines=text.trimEnd().split('\n');
  const clock=/^(?:\[\d{2}:[0-5]\d\.\d{2,3}\])+/u;
  requireSafe(Buffer.byteLength(text)<=1048576 && lines.length<=2000 && lines.some(s=>clock.test(s))
    && !/[\x00-\x09\x0b-\x1f\x7f\ufeff\ufffd]/u.test(text)
    && lines.every(s=>clock.test(s)||/^\[(?:ti|ar|al|au|by|re|ve|offset):[^\]]*\]$/iu.test(s)),
    '写回需要 UTF-8 同步歌词，请检查时间戳、空行和编码');
}

async function decode(file:string) {
  const {stdout,stderr}=await run('/opt/homebrew/bin/ffmpeg',['-v','error','-xerror','-nostdin','-protocol_whitelist','file','-format_whitelist','flac,wav','-i',file,'-map','0:a:0','-c:a','pcm_f64le','-f','hash','-hash','sha256','pipe:1'],{timeout:90000,maxBuffer:65536});
  requireSafe(!stderr.trim() && /^SHA256=[a-f0-9]{64}$/u.test(stdout.trim()) && !stdout.includes(sha(Buffer.alloc(0))),'解码验证失败');
  return stdout.trim().slice(7);
}

interface Request {
  rootPath:string; relative:string; field:'cover'|'lyrics'|'tags'; content:string; tags:Record<string,string>|undefined;
  signature: string | undefined;
  authorize():void;
  journal(entry:ControlledSourceWriteJournalEntry):Promise<void>;
}

export async function writeManualSelection(req:Request) {
  req.authorize();
  requireSafe(roots.has(path.basename(req.rootPath)) && path.dirname(req.rootPath)===path.join(volume,'RoonMusic'),
    '写回仅对已授权的六个正式库开放');
  requireSafe((await fs.stat(volume)).dev !== (await fs.stat('/Volumes')).dev,'音乐卷尚未挂载');
  return publishConfirmedSelection(volume,req);
}

// IPC 入口固定正式卷。提交过程单独封装，用隔离的合成库演练断电恢复及并发保护。
export async function publishConfirmedSelection(volume:string,req:Request) {
  req.authorize();
  const category=path.basename(req.rootPath);
  requireSafe(roots.has(category) && req.rootPath===path.join(volume,'RoonMusic',category),'授权根与目标卷不符');
  const parts=req.relative.split('/');
  const name=req.field==='cover'?'':parts.pop()!;
  requireSafe(req.field==='cover' || (name && !/[\\\x00-\x1f]/u.test(name) && !['.','..'].includes(name)),'无效的曲目路径');
  requireSafe(parts.length>=1,'不允许向大类根目录写入资料');
  const dir=await mkdirChecked(volume,['RoonMusic',category,...parts],false);
  const audio=path.join(dir,name);
  async function checkSource() {
    if (!name) return;
    const st=await getStat(audio);
    requireSafe(st && st.isFile() && st.nlink===1,'音源不存在或是链接');
    const sig=req.signature;
    const info=await fs.lstat(audio,{bigint:true});
    const exact=[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':');
    requireSafe(sig && (sig===exact ||
      (/^[0-9a-f]{64}$/iu.test(sig) && sig.toLowerCase()===sha(await checkedFile(audio,limit)))),
      '音源与上次入库记录不一致，请先重新扫描');
  }
  let target:string, output:Buffer;
  const limit=256*1024*1024;
  await checkSource();
  let original:Buffer|undefined;
  if(req.field==='lyrics'){
    validateManualLrc(req.content);
    target=path.join(dir,path.parse(name).name.normalize('NFC')+'.lrc');output=Buffer.from(req.content);
  }else if(req.field==='cover'){
    output=await checkedFile(req.content,4*1024*1024-1);
    const image=inspectImageHeaderBuffer(output);
    requireSafe(image && image.width<=4096 && image.height<=4096 && image.width*image.height<=16_000_000,'封面尺寸超限');
    if(image.ext==='.png') requireSafe(!output.includes('acTL'),'不支持动态图片');
    else {
      const pos=output.indexOf(Buffer.from([255,192]));
      requireSafe(pos>0 && output[pos+9]===3,'仅接受 RGB 基线 JPEG');
    }
    target=path.join(dir,'cover'+image.ext);
    requireSafe(!await getStat(path.join(dir,image.ext==='.png'?'cover.jpg':'cover.png')),'已有另一种格式的主封面，请先在预检台处理');
  }else{
    target=audio;original=await checkedFile(audio,limit);
    output=replaceConfirmedTags(original,path.extname(name).toLowerCase(),req.tags!);
  }
  const stat=await getStat(target);
  if(stat && !original) original=await checkedFile(target,16*1024*1024);
  const before=original?sha(original):null, after=sha(output);
  if(before===after)return;
  const id=randomUUID(),stamp=new Date().toISOString(), batch=stamp.slice(0,10).replaceAll('-','')+'-manual-'+id;
  const q=await mkdirChecked(volume,['_Mousa_Quarantine',batch],true);
  const backupDir=await mkdirChecked(q,[category,...parts],true);
  const destName=path.basename(target), backup=path.join(backupDir,destName);
  const rel=[category,...parts,destName].join('/');
  const staged=path.join(q,'staged-'+id+path.extname(destName));
  let pcm='';
  const row=(phase:string)=>[phase,stamp,req.field,rel,before??'',after,pcm].map(x=>'"'+x.replaceAll('"','""')+'"').join(',')+'\n';
  const manifest=path.join(q,'manifest.csv');
  await fs.writeFile(manifest,'phase,time,kind,relative_path,original_sha256,new_sha256,pcm_sha256\n'+row('staging'),{flag:'wx',mode:0o600,flush:true});
  const handle=await fs.open(staged,'wx',0o600);
  try {await handle.writeFile(output);await handle.sync();} finally {await handle.close();}
  requireSafe(sha(await checkedFile(staged,limit+2*1024*1024))===after,'待写入文件校验失败');
  if(req.field==='tags') {
    pcm=await decode(target);
    requireSafe(pcm===await decode(staged),'音频采样发生变化，已停止写回');
  }
  await fs.appendFile(manifest,row('intent'),{flush:true});
  const journal=(phase:ControlledSourceWriteJournalEntry['phase'])=>req.journal({id,timestamp:new Date().toISOString(),phase,
    quarantine:true,kind:req.field==='cover'?'artwork':req.field,destPath:target,beforeSha256:before,afterSha256:after,backupPath:before?backup:null});
  await journal('intent');
  await mkdirChecked(volume,['RoonMusic',category,...parts],false);
  await checkSource();
  if(before) requireSafe(sha(await checkedFile(target,limit))===before,'目标已发生变化，请重新确认');
  req.authorize();
  let moved=false,created=false;
  try {
    if(before) {
      await fs.rename(target,backup); moved=true;
      requireSafe(sha(await checkedFile(backup,limit))===before,'原件隔离校验失败');
    }
    req.authorize();
    // 禁用覆盖。即使并发生成同名文件，也不替换其他应用的输出。
    await fs.copyFile(staged,target,constants.COPYFILE_EXCL);created=true;
    requireSafe(sha(await checkedFile(target,limit+2*1024*1024))===after,'写入回读失败');
    await fs.appendFile(manifest,row('committed'),{flush:true});
    await journal('committed');
  } catch(error) {
    if(created && sha(await checkedFile(target,limit+2*1024*1024))===after) await fs.rename(target,path.join(q,'failed-'+id));
    if(moved && !await getStat(target)) await fs.copyFile(backup,target,constants.COPYFILE_EXCL);
    const restored=before ? (await getStat(target))?.isFile() && sha(await checkedFile(target,limit))===before : !await getStat(target);
    await fs.appendFile(manifest,row(restored?'rolled_back':'needs_review'),{flush:true});
    if(restored)await journal('rolled_back');
    throw error;
  }
}
