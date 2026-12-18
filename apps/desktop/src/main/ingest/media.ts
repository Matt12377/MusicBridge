import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { constants, createReadStream } from 'node:fs'
import { copyFile, lstat, open, type FileHandle } from 'node:fs/promises'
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
  const hasTrackTags = Boolean(t.title || t.album || t.number > 0)
  const metadata:Record<string,string>=hasTrackTags ? {
    title:t.title,artist:t.performer,album:t.album,album_artist:t.artist,
    track:t.number+'/'+t.total,disc:t.disc+'/'+t.discs,date:t.year,genre:t.genre,comment:t.edition,composer:t.composer,
  } : {}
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
  if (ext==='wav' && hasTrackTags) await waveTags(output,id3(t,cover))
  return {}
}

export interface CueSplitTrackTarget {
  destPath: string
  tags: Tags
  cover?: Buffer
  startSample: number
  endSample?: number
}

export interface CueSplitResult {
  masterSha: string
  masterSamples: number
  tracks: Array<{ destPath: string; sha: string; samples: number; duration: number }>
}

interface PcmSpec {
  codec: 'pcm_s16le' | 'pcm_s24le' | 'pcm_s32le' | 'pcm_f32le' | 'pcm_f64le'
  fmt: 's16le' | 's24le' | 's32le' | 'f32le' | 'f64le'
  bps: number
  bits: number
  isFloat: boolean
}

function resolvePcmSpec(p: Probe): PcmSpec {
  if (p.codec === 'pcm_f32le') return { codec: 'pcm_f32le', fmt: 'f32le', bps: 4, bits: 32, isFloat: true }
  if (p.codec === 'pcm_f64le') return { codec: 'pcm_f64le', fmt: 'f64le', bps: 8, bits: 64, isFloat: true }
  if (p.bits === 16) return { codec: 'pcm_s16le', fmt: 's16le', bps: 2, bits: 16, isFloat: false }
  if (p.bits === 24) return { codec: 'pcm_s24le', fmt: 's24le', bps: 3, bits: 24, isFloat: false }
  if (p.bits === 32) return { codec: 'pcm_s32le', fmt: 's32le', bps: 4, bits: 32, isFloat: false }
  throw new GateError('当前不支持该位深的整轨无损分轨。')
}

function updatePcmHash(hash: ReturnType<typeof createHash>, chunk: Buffer, codec: PcmSpec['codec']) {
  if (!chunk.length) return
  if (codec === 'pcm_s16le') {
    const out = Buffer.allocUnsafe((chunk.length / 2) * 4)
    for (let i = 0, j = 0; i < chunk.length; i += 2, j += 4) {
      out[j] = 0; out[j + 1] = 0; out[j + 2] = chunk[i]; out[j + 3] = chunk[i + 1]
    }
    hash.update(out)
  } else if (codec === 'pcm_s24le') {
    const out = Buffer.allocUnsafe((chunk.length / 3) * 4)
    for (let i = 0, j = 0; i < chunk.length; i += 3, j += 4) {
      out[j] = 0; out[j + 1] = chunk[i]; out[j + 2] = chunk[i + 1]; out[j + 3] = chunk[i + 2]
    }
    hash.update(out)
  } else if (codec === 'pcm_f32le') {
    const out = Buffer.allocUnsafe((chunk.length / 4) * 8)
    for (let i = 0, j = 0; i < chunk.length; i += 4, j += 8) {
      out.writeDoubleLE(chunk.readFloatLE(i), j)
    }
    hash.update(out)
  } else {
    hash.update(chunk)
  }
}

function buildListInfoChunk(t: Tags): Buffer {
  const entries: Array<[string, string]> = [
    ['INAM', t.title],
    ['IART', t.performer],
    ['IPRD', t.album],
    ['ICRD', t.year],
    ['IGNR', t.genre],
    ['ITRK', String(t.number)],
    ['ICMT', t.edition],
  ].filter(([, v]) => Boolean(v)) as Array<[string, string]>
  if (!entries.length) return Buffer.alloc(0)
  const subchunks: Buffer[] = [Buffer.from('INFO')]
  for (const [id, val] of entries) {
    const data = Buffer.from(val + '\0', 'utf8')
    const head = Buffer.alloc(8)
    head.write(id, 0, 4, 'ascii')
    head.writeUInt32LE(data.length, 4)
    subchunks.push(head, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0))
  }
  const body = Buffer.concat(subchunks)
  const listHead = Buffer.alloc(8)
  listHead.write('LIST', 0, 4, 'ascii')
  listHead.writeUInt32LE(body.length, 4)
  return Buffer.concat([listHead, body, body.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)])
}

class WavStreamWriter {
  private handle: FileHandle
  private writeOffset: number
  private dataBytes = 0n
  private samples = 0n
  private closed = false
  private constructor(
    handle: FileHandle,
    headerLength: number,
    private readonly destPath: string,
    private readonly rf64: boolean,
    private readonly channels: number,
    private readonly sampleRate: number,
    private readonly pcm: PcmSpec,
  ) {
    this.handle = handle
    this.writeOffset = headerLength
  }

  static async create(destPath: string, channels: number, sampleRate: number, pcm: PcmSpec, estimatedBytes: number): Promise<WavStreamWriter> {
    const rf64 = estimatedBytes > 0x7fff0000
    const handle = await open(destPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | constants.O_NOFOLLOW, 0o644)
    try {
      const header = Buffer.alloc(rf64 ? 80 : 44)
      const fmtOffset = rf64 ? 48 : 12
      if (rf64) {
        header.write('RF64', 0, 4, 'ascii')
        header.writeUInt32LE(0xffffffff, 4)
        header.write('WAVE', 8, 4, 'ascii')
        header.write('ds64', 12, 4, 'ascii')
        header.writeUInt32LE(28, 16)
      } else {
        header.write('RIFF', 0, 4, 'ascii')
        header.write('WAVE', 8, 4, 'ascii')
      }
      header.write('fmt ', fmtOffset, 4, 'ascii')
      header.writeUInt32LE(16, fmtOffset + 4)
      header.writeUInt16LE(pcm.isFloat ? 3 : 1, fmtOffset + 8)
      header.writeUInt16LE(channels, fmtOffset + 10)
      header.writeUInt32LE(sampleRate, fmtOffset + 12)
      header.writeUInt32LE(sampleRate * channels * pcm.bps, fmtOffset + 16)
      header.writeUInt16LE(channels * pcm.bps, fmtOffset + 20)
      header.writeUInt16LE(pcm.bits, fmtOffset + 22)
      const dataOffset = fmtOffset + 24
      header.write('data', dataOffset, 4, 'ascii')
      if (rf64) header.writeUInt32LE(0xffffffff, dataOffset + 4)
      await handle.write(header, 0, header.length, 0)
      return new WavStreamWriter(handle, header.length, destPath, rf64, channels, sampleRate, pcm)
    } catch (e) {
      await handle.close().catch(() => undefined)
      throw e
    }
  }

  private async appendAll(buf: Buffer) {
    let offset = 0
    while (offset < buf.length) {
      const { bytesWritten } = await this.handle.write(buf, offset, buf.length - offset, this.writeOffset)
      requireGate(bytesWritten > 0, '写入 WAV 音频数据中断。')
      offset += bytesWritten
      this.writeOffset += bytesWritten
    }
  }

  async writePcm(buf: Buffer, frameCount: number) {
    if (!buf.length) return
    await this.appendAll(buf)
    this.dataBytes += BigInt(buf.length)
    this.samples += BigInt(frameCount)
  }

  async finalize(tags?: Tags, cover?: Buffer) {
    if (this.closed) return
    this.closed = true
    try {
      let extraBytes = 0n
      if (this.dataBytes % 2n === 1n) {
        await this.appendAll(Buffer.alloc(1))
        extraBytes += 1n
      }
      if (tags) {
        const listChunk = buildListInfoChunk(tags)
        if (listChunk.length) {
          await this.appendAll(listChunk)
          extraBytes += BigInt(listChunk.length)
        }
      }
      if (this.rf64) {
        const riffSize = 72n + this.dataBytes + extraBytes
        const ds64Patch = Buffer.alloc(24)
        ds64Patch.writeBigUInt64LE(riffSize, 0)
        ds64Patch.writeBigUInt64LE(this.dataBytes, 8)
        ds64Patch.writeBigUInt64LE(this.samples, 16)
        await this.handle.write(ds64Patch, 0, 24, 20)
      } else {
        const riffSize = 36n + this.dataBytes + extraBytes
        requireGate(riffSize <= 0xffffffffn && this.dataBytes <= 0xffffffffn, 'WAV 体积超限，需使用 RF64。')
        const riffBuf = Buffer.alloc(4)
        riffBuf.writeUInt32LE(Number(riffSize), 0)
        await this.handle.write(riffBuf, 0, 4, 4)
        const dataBuf = Buffer.alloc(4)
        dataBuf.writeUInt32LE(Number(this.dataBytes), 0)
        await this.handle.write(dataBuf, 0, 4, 40)
      }
      await this.handle.sync()
    } finally {
      await this.handle.close()
    }
    if (tags) await waveTags(this.destPath, id3(tags, cover))
  }

  async abort() {
    if (this.closed) return
    this.closed = true
    await this.handle.close().catch(() => undefined)
  }
}

/** 单遍读取整轨源音频，同步生成标准整轨母带 WAV 与所有无损分轨单曲 WAV，并输出逐轨与整盘精确 PCM SHA-256。 */
export async function splitCueSourceToWav(
  src: string,
  p: Probe,
  masterDestPath: string,
  targets: readonly CueSplitTrackTarget[],
  onProgress?: (line: string) => void,
): Promise<CueSplitResult> {
  requireGate(targets.length > 0, '缺少 CUE 分轨计划。')
  const pcm = resolvePcmSpec(p)
  const frameBytes = p.channels * pcm.bps
  const estimatedMasterBytes = Math.ceil(p.seconds * p.rate * frameBytes) + 65536
  for (let i = 0; i < targets.length; i++) {
    requireGate(targets[i].startSample >= 0 && Number.isInteger(targets[i].startSample), 'CUE 分轨采样起点无效。')
    if (i > 0) requireGate(targets[i].startSample > targets[i - 1].startSample, 'CUE 分轨采样点必须递增。')
    if (targets[i].endSample !== undefined) {
      requireGate(targets[i].endSample! > targets[i].startSample, 'CUE 分轨采样终点无效。')
    }
  }

  const masterWriter = await WavStreamWriter.create(masterDestPath, p.channels, p.rate, pcm, estimatedMasterBytes)
  const masterHash = createHash('sha256')
  const trackResults: CueSplitResult['tracks'] = []
  let trackIdx = 0
  let currentWriter: WavStreamWriter | undefined
  let currentHash: ReturnType<typeof createHash> | undefined
  let currentSamples = 0
  let samplePos = 0
  let remainder: Buffer = Buffer.alloc(0)

  const openTrackIfNeeded = async () => {
    if (currentWriter || trackIdx >= targets.length) return
    const t = targets[trackIdx]
    onProgress?.(`无损分轨 ${trackIdx + 1} / ${targets.length} · ${t.tags.title}`)
    const estFrames = t.endSample !== undefined ? (t.endSample - t.startSample) : Math.max(p.rate, Math.ceil(p.seconds * p.rate) - t.startSample)
    currentWriter = await WavStreamWriter.create(t.destPath, p.channels, p.rate, pcm, estFrames * frameBytes + 65536)
    currentHash = createHash('sha256')
    currentSamples = 0
  }

  const closeCurrentTrack = async () => {
    if (!currentWriter || !currentHash) return
    const t = targets[trackIdx]
    await currentWriter.finalize(t.tags, t.cover)
    trackResults.push({
      destPath: t.destPath,
      sha: currentHash.digest('hex'),
      samples: currentSamples,
      duration: currentSamples / p.rate,
    })
    currentWriter = undefined
    currentHash = undefined
    currentSamples = 0
    trackIdx++
  }

  const child = spawn(ffmpeg, ['-nostdin', '-xerror', ...input, '-i', src, '-map', '0:a:0', '-threads', '1', '-c:a', pcm.codec, '-f', pcm.fmt, 'pipe:1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderrText = ''
  const stderrDone = (async () => {
    for await (const chunk of child.stderr) {
      if (stderrText.length < 65536) stderrText += chunk.toString('utf8')
    }
  })()
  const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', (code, signal) => resolve({ code, signal }))
  })

  try {
    for await (const raw of child.stdout) {
      const buf = remainder.length ? Buffer.concat([remainder, raw as Buffer]) : (raw as Buffer)
      const usableLen = buf.length - (buf.length % frameBytes)
      remainder = usableLen < buf.length ? Buffer.from(buf.subarray(usableLen)) : Buffer.alloc(0)
      if (!usableLen) continue
      const aligned = usableLen === buf.length ? buf : buf.subarray(0, usableLen)
      const chunkFrames = usableLen / frameBytes

      await masterWriter.writePcm(aligned, chunkFrames)
      updatePcmHash(masterHash, aligned, pcm.codec)

      let frameOffset = 0
      while (frameOffset < chunkFrames && trackIdx < targets.length) {
        const target = targets[trackIdx]
        if (samplePos < target.startSample) {
          const skip = Math.min(chunkFrames - frameOffset, target.startSample - samplePos)
          frameOffset += skip
          samplePos += skip
          continue
        }
        await openTrackIfNeeded()
        const avail = chunkFrames - frameOffset
        const want = target.endSample !== undefined ? Math.min(avail, target.endSample - samplePos) : avail
        if (want > 0) {
          const slice = aligned.subarray(frameOffset * frameBytes, (frameOffset + want) * frameBytes)
          await currentWriter!.writePcm(slice, want)
          updatePcmHash(currentHash!, slice, pcm.codec)
          currentSamples += want
          frameOffset += want
          samplePos += want
        }
        if (target.endSample !== undefined && samplePos >= target.endSample) {
          await closeCurrentTrack()
        }
      }
      if (frameOffset < chunkFrames) {
        samplePos += chunkFrames - frameOffset
      }
    }

    const [{ code, signal }] = await Promise.all([exitPromise, stderrDone])
    requireGate(code === 0 && !signal && !stderrText.trim(), '整轨解码分轨过程出现错误。')
    requireGate(remainder.length === 0, '整轨音频帧未对齐。')
    if (currentWriter) await closeCurrentTrack()
    await masterWriter.finalize()

    const masterSha = masterHash.digest('hex')
    requireGate(masterSha === p.sha, '整轨母带无损校验与原盘 PCM 不一致。')
    requireGate(trackResults.length === targets.length && trackResults.every(r => r.samples > 0), '部分 CUE 分轨未获得完整音频数据。')
    return { masterSha, masterSamples: samplePos, tracks: trackResults }
  } catch (e) {
    child.kill('SIGKILL')
    await currentWriter?.abort()
    await masterWriter.abort()
    if (e instanceof GateError) throw e
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new GateError('缺少本机处理工具 ffmpeg。')
    throw new GateError('整轨无损分轨失败，源文件保持原样。')
  }
}
