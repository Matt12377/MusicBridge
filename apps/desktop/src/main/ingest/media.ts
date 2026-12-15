import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { constants, createReadStream } from 'node:fs'
import { copyFile, lstat, open } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import path from 'node:path'
import { parseFile } from 'music-metadata'
import { getRustMediaWorkerPool } from '../../../../../packages/bridge-core/src/library/rust-media-worker.js'
import { DEFAULT_METADATA_READ_BUDGET } from '../../../../../packages/bridge-core/src/library/metadata-reader-types.js'
import { extension, GateError, requireGate } from './rules.js'
import type { Release } from '../../shared/ingest.js'

const run = promisify(execFile)
const ffmpeg='/opt/homebrew/bin/ffmpeg'
const ffprobe='/opt/homebrew/bin/ffprobe'
const dst=path.join(homedir(), 'Library/Application Support/Mousa/Tools/mousa-dst')
const input=['-v','error','-max_alloc','67108864','-protocol_whitelist','file','-format_whitelist','ape,flac,wav,mp3,mov,mp4,m4a,3gp,3g2,mj2,aiff,dsf,iff']
const limits={timeout: 45*60*1000, maxBuffer: 1024*1024, killSignal:'SIGKILL' as const}
export interface Tags extends Release {
  title:string; performer:string; total:number; number:number; disc:number; discs:number
}
export interface Probe {
  tags:Tags; codec:string; bits:number; rate:number; seconds:number; channels:number
  sha:string; imageSize:number; metadataBytes:number; scanError?:string
}
async function command(tool:string, args:string[]):Promise<string> {
  try {
    const result=await run(tool,args,limits)
    requireGate(!result.stderr.trim(), '全流校验发现音频解码错误。')
    return result.stdout.trim()
  } catch(e) {
    if (e instanceof GateError) throw e
    if ((e as NodeJS.ErrnoException).code==='ENOENT') throw new GateError('缺少本机处理工具 '+path.basename(tool)+'。')
    throw new GateError(tool===dst ? 'DST 未通过无损转换校验。' : '解码或封装失败，文件保持原样。')
  }
}
async function rustCheck(file:string,size:number) {
  const handle=await open(file, constants.O_RDONLY|constants.O_NOFOLLOW)
  try {
    return await getRustMediaWorkerPool().readMetadata({
      size,budget: DEFAULT_METADATA_READ_BUDGET, dsdMetadataEnabled:true, cueInputMetadataEnabled:true, includeGenre:true,
      async read(at,n) {
        const bytes=Buffer.alloc(n)
        const read=await handle.read(bytes,0,n,at)
        if (read.bytesRead!==n) throw new GateError('文件已发生变化。')
        return bytes
      },
    })
  } finally {await handle.close()}
}
export async function decodedHash(file:string,codec:string): Promise<string> {
  const sampleType=codec.startsWith('pcm_f')?'pcm_f64le':'pcm_s32le'
  const sha=await command(ffmpeg,['-nostdin','-xerror',...input,'-i',file,'-map','0:a:0','-threads','1','-c:a',sampleType,'-f','hash','-hash','sha256','pipe:1'])
  requireGate(/^SHA256=[a-f0-9]{64}$/u.test(sha) && sha!=='SHA256='+createHash('sha256').digest('hex'),'未获得完整的解码结果。')
  return sha.slice(7)
}
export async function embedded(file:string):Promise<Buffer|undefined> {
  const {common}=await parseFile(file,{duration:false})
  const pic=common.picture?.find(p=>p.type==='Cover (front)')??common.picture?.[0]
  return pic?.data && Buffer.from(pic.data)
}
export async function probe(file:string):Promise<Probe> {
  const st=await lstat(file)
  requireGate(st.isFile() && st.size>0, '空文件或非常规文件。')
  const raw=await command(ffprobe,[...input,'-show_entries','stream=codec_type,codec_name,sample_rate,bits_per_sample,bits_per_raw_sample,channels:format=duration:format_tags','-of','json',file])
  const info=JSON.parse(raw)
  const streams=info.streams.filter((s:{codec_type:string})=>s.codec_type==='audio')
  requireGate(streams.length===1 && Number(info.format.duration)>1,'必须是单音频流且时长超过一秒。')
  const s=streams[0], codec=String(s.codec_name)
  const rate=+s.sample_rate, bits=+s.bits_per_raw_sample||+s.bits_per_sample||0
  const sha=await decodedHash(file,codec)
  const scanner=await rustCheck(file,st.size)
  const result=await parseFile(file,{duration:false}).catch(()=>undefined)
  const common=result?.common
  const tags:Record<string,string>=Object.fromEntries(Object.entries(info.format.tags??{}).map(([k,v])=>[k.toLowerCase(),String(v)]))
  const pair=(name:string)=> (tags[name]??'').split('/').map(Number)
  const pictures=common?.picture??[]
  const imageSize=Math.max(0,...pictures.map(p=>p.data.byteLength),...(scanner.status==='ok'?scanner.coverEvidence.map(p=>p.bytes):[]))
  const metadataBytes=pictures.reduce((n,p)=>n+p.data.byteLength,0)+Buffer.byteLength(JSON.stringify(tags))
  return {
    tags:{
      album:common?.album||tags.album||'',artist:common?.albumartist||tags.album_artist||tags.albumartist||'',
      year:String(common?.year||tags.date||tags.year||'').slice(0,4),
      genre:common?.genre?.join('; ')||tags.genre||'',composer:common?.composer?.join('; ')||tags.composer||'',
      edition:tags.edition||tags.comment||'',title:common?.title||tags.title||'',
      performer:common?.artists?.join('; ')||common?.artist||tags.artist||'',
      number:common?.track.no||pair('track')[0]||0,total:common?.track.of||pair('track')[1]||0,
      disc:common?.disk.no||pair('disc')[0]||0,discs:common?.disk.of||pair('disc')[1]||0,
    },
    codec,bits,rate,seconds:+info.format.duration,channels:+s.channels,sha,imageSize,metadataBytes,
    ...(scanner.status==='failure'?{scanError:scanner.code}:{}),
  }
}
function syncSafe(n:number): Buffer {
  return Buffer.from([n>>>21&127,n>>>14&127,n>>>7&127,n&127])
}
function id3(t:Tags,cover?:Buffer): Buffer {
  const values:Record<string,string>={
    TIT2:t.title,TALB:t.album,TPE1:t.performer,TPE2:t.artist,TRCK:t.number+'/'+t.total,TPOS:t.disc+'/'+t.discs,
    TDRC:t.year,TCOM:t.composer,TCON:t.genre,COMM:t.edition?'eng\0'+t.edition:'',
  }
  const frame=(name:string,data:Buffer)=>Buffer.concat([Buffer.from(name),syncSafe(data.length),Buffer.alloc(2),data])
  const frames=Object.entries(values).filter(([,v])=>v).map(([k,v])=>frame(k,Buffer.from('\x03'+v)))
  if (cover) frames.push(frame('APIC',Buffer.concat([Buffer.from('\x03image/jpeg\0\x03\0'),cover])))
  const body=Buffer.concat(frames)
  requireGate(body.length<1048566,'内嵌标记过大。')
  return Buffer.concat([Buffer.from('ID3\x04\0\0'),syncSafe(body.length),body])
}
async function waveTags(file:string,bytes:Buffer) {
  const h=await open(file,constants.O_RDWR|constants.O_NOFOLLOW)
  try {
    const size=(await h.stat()).size, head=Buffer.alloc(20)
    await h.read(head,0,20,0)
    const rf=head.toString('ascii',0,4)==='RF64'
    requireGate(size%2===0 && (rf ? head.toString('ascii',12,16)==='ds64' : head.toString('ascii',0,4)==='RIFF'),'WAV 头不完整。')
    const chunk=Buffer.alloc(8);chunk.write('id3 ');chunk.writeUInt32LE(bytes.length,4)
    const payload=Buffer.concat([chunk,bytes,Buffer.alloc(bytes.length%2)]), length=size+payload.length-8
    const trailer=Buffer.alloc(rf?8:4)
    if (rf) trailer.writeBigUInt64LE(BigInt(length))
    else trailer.writeUInt32LE(length)
    requireGate((await h.write(payload,0,payload.length,size)).bytesWritten===payload.length,'写入 WAV 标签失败。')
    await h.write(trailer,0,trailer.length,rf?20:4);await h.sync()
  } finally {await h.close()}
}
async function dsfTags(file:string,tags:Buffer):Promise<string> {
  const h=await open(file,constants.O_RDWR|constants.O_NOFOLLOW)
  try {
    const header=Buffer.alloc(92), size=(await h.stat()).size
    await h.read(header,0,92,0)
    const at=Number(header.readBigUInt64LE(20))||size
    requireGate(header.toString('ascii',0,4)==='DSD ' && header.toString('ascii',80,84)==='data'
      && Number(header.readBigUInt64LE(84))+80===at && at<=size,'DSF 数据边界无效。')
    const hash=createHash('sha256')
    for await (const b of createReadStream(file,{start:92,end:at-1})) hash.update(b)
    await h.truncate(at)
    requireGate((await h.write(tags,0,tags.length,at)).bytesWritten===tags.length,'写入 DSF 标签失败。')
    header.writeBigUInt64LE(BigInt(at+tags.length),12);header.writeBigUInt64LE(BigInt(at),20)
    await h.write(header,0,28,0); await h.sync()
    const before=hash.digest('hex'), after=createHash('sha256')
    for await (const b of createReadStream(file,{start:92,end:at-1})) after.update(b)
    requireGate(before===after.digest('hex'),'DSD 数据校验失败。')
    return before
  } finally {await h.close()}
}

/** 仅生成不存在的候选文件；原件在整个校验期间始终只读。 */
export async function renderTrack(src:string,output:string,p:Probe,t:Tags,cover?:Buffer):Promise<{dsd?:string; frames?:string}> {
  const ext=extension(output)
  if (ext==='dsf') {
    let frames
    if (extension(src)==='dff') {
      frames=await command(dst,[src,output])
      requireGate(/^[a-f0-9]{64}\s+[1-9]\d*$/iu.test(frames),'缺失 DST 帧级校验结果。')
    } else await copyFile(src,output,constants.COPYFILE_EXCL)
    return {dsd:await dsfTags(output,id3(t,cover)),frames}
  }
  const metadata:Record<string,string>={
    title:t.title,artist:t.performer,album:t.album,album_artist:t.artist,
    track:t.number+'/'+t.total,disc:t.disc+'/'+t.discs,date:t.year,genre:t.genre,comment:t.edition,composer:t.composer,
  }
  const args=['-nostdin','-xerror','-n',...input,'-i',src,'-map','0:a:0','-map_metadata','-1','-map_chapters','-1']
  if (extension(src)==='ape') {
    requireGate([16,24].includes(p.bits),'当前不支持该位深的 APE。')
    args.push('-c:a','pcm_s'+p.bits+'le')
  } else args.push('-c:a','copy')
  if (ext==='wav') args.push('-rf64',p.seconds*p.rate*p.channels*p.bits/8>2**31?'always':'auto')
  if (ext==='aiff'||ext==='aif') args.push('-write_id3v2','1')
  if (ext==='mp3') args.push('-id3v2_version','4')
  for (const [name,value]of Object.entries(metadata)) if (value) args.push('-metadata',name+'='+value)
  await command(ffmpeg,[...args,output])
  if (ext==='wav') await waveTags(output,id3(t,cover))
  return {}
}
