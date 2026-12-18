import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { copyFile, mkdtemp, realpath, readFile, readdir, rename, symlink, utimes, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { simplify } from '../src/shared/ingest-simplify.js'
import { clean, cueFile, extractEditionHint, parseCueSheet, renderNormalizedCue, safeName, validLrc, validateOptions } from '../src/main/ingest/rules.js'
import { readAlbum, plan, rawIssues, suggestions, type RecordSet, type Song } from '../src/main/ingest/album.js'
import { inventory, publish, subdir, MOUNT, LIBRARY, moveToReservedDirectory, refreshMovedDirectoryInodes } from '../src/main/ingest/storage.js'
import { IngestService, type IngestPorts } from '../src/main/ingest/service.js'
import { desktopIngestPorts } from '../src/main/ingest/ports.js'
import { closeRustMediaWorkerPool } from '../../../packages/bridge-core/src/library/rust-media-worker.js'

test('华语词典归一不会误改日文、韩文和真实组合',()=>{
  assert.equal(simplify('縱貫線 之後 頭髮 出發 公里 裡面 他一定很愛妳'),'纵贯线 之后 头发 出发 公里 里面 他一定很爱你')
  assert.equal(clean('雪の華','日韩'),'雪の華')
  assert.equal(clean('宇多田ヒカル','华语'),'宇多田ヒカル')
  assert.equal(clean('宇多田壽','日韩'),'宇多田壽')
  assert.equal(clean('01. 之後[60yp.com]分享','华语','title'),'之后')
  assert.equal(clean('陳慧琳 CD2[香港首版][FLAC]','华语','album'),'陈慧琳')
  assert.equal(clean('Earth, Wind & Fire; ac/dc','欧美','artist'),'Earth, Wind & Fire; AC/DC')
  assert.equal(clean('The Beatles(披头士)','欧美','artist'),'The Beatles')
  assert.notEqual(clean('陳潔儀','华语'),clean('陳潔麗','华语'))
})
test('拒绝目录逃逸、网址及异常字符',()=>{
  for(const name of ['.','..','...','\t','???','\0bad','www.example.com']) assert.throws(()=>safeName(name))
  assert.equal(safeName('AC/DC'),'AC／DC')
})
test('同步歌词仅接受 LF、UTF-8 及白名单元标记和时间戳',()=>{
  assert.ok(validLrc(Buffer.from('[ar:歌手]\n[00:00.00]第一行\n[03:50.100]第二行\n')))
  for(const invalid of ['[00:00.00]一\n二','\uFEFF[00:00.00]词','[00:00.00]一\r\n','[00:61.02]词','[00:01.00]','[artist:其他]\n[00:01.00]词','[00:01.00]词\n'.repeat(2001)])
    assert.equal(validLrc(Buffer.from(invalid)),false)
  assert.equal(validLrc(Buffer.from([255,254,0])),false)
})
test('CUE 拒绝文件路径穿越、失联、数据轨、重复时间和超出时长',()=>{
  const cue='FILE "歌.wav" WAVE\n TRACK 01 AUDIO\n INDEX 01 00:00:00\n TRACK 02 AUDIO\n INDEX 01 00:10:00'
  const read=(s:string)=>cueFile(Buffer.from(s),'歌.wav',30)
  assert.equal(read(cue),cue)
  for(const [a,b] of [['歌.wav','../歌.wav'],['歌.wav','歌.flac'],['02 AUDIO','02 DATA'],['00:10:00','00:00:00'],['00:10:00','00:10:75'],['00:10:00','01:00:00'],['02 AUDIO','04 AUDIO']]) assert.throws(()=>read(cue.replace(a,b)))
})
function mockRecord(specs:Array<[string,number,string,number?]>):RecordSet {
  const songs:Song[]=specs.map(([ext,number,sha,bits=16],id)=>({
    id,entry:{rel:number+'.'+ext,bytes:100,disc:1,ext,stamp:'test'},
    info:{tags:{title:'歌曲'+number,performer:'测试',artist:'测试',album:'样本',number,total:2,disc:1,discs:1,year:'2025',genre:'流行',edition:'',composer:''},codec:ext==='wav'?'pcm_s16le':ext,rate:44100,seconds:60,bits,channels:2,imageSize:0,metadataBytes:10,sha},
  }))
  return {files:{dir:'测试',files:[],stamp:'test'},songs,red:[],yellow:[],rejected:[]}
}
test('同规格且 PCM 一致优先 WAV，单一 FLAC 保留，双高规格阻断',()=>{
  const record=mockRecord([['flac',1,'a'],['wav',1,'a'],['wav',2,'b']])
  const o=suggestions(record,'华语'), valid=plan(record,o,false)
  assert.deepEqual([...valid.retained],[1,2])
  assert.equal(valid.folder,'2025-样本[WAV]')
  assert.equal(valid.red.length,0)
  assert.ok(rawIssues(record,o,valid).length)
  assert.throws(()=>validateOptions({...o,tracks:[o.tracks[0]]},3))
  const conflict=mockRecord([['flac',1,'a',24],['wav',1,'a']])
  assert.ok(plan(conflict,suggestions(conflict,'华语'),false).red.length)
  const flac=mockRecord([['flac',1,'a']])
  assert.equal(plan(flac,suggestions(flac,'华语'),false).folder,'2025-样本[FLAC]')
})
test('两条曲序的相同 PCM 仅在存在完整独立对照时去除覆写副本',()=>{
  const record=mockRecord([['wav',1,'bad'],['wav',2,'bad']])
  assert.ok(plan(record,suggestions(record,'欧美'),false).red.some(x=>x.includes('PCM')))
  const complete=mockRecord([['wav',1,'bad'],['wav',2,'bad'],['flac',1,'a'],['flac',2,'b']])
  const repair=plan(complete,suggestions(complete,'欧美'),false)
  assert.deepEqual([...repair.retained],[2,3])
  assert.equal(repair.red.length,0)
})
test('有损来源必须经用户确认，已有无损对照时只允许保留无损',()=>{
  const record=mockRecord([['mp3',1,'a']]),o=suggestions(record,'欧美')
  assert.ok(plan(record,o,false).red.some(r=>r.includes('绝版')))
  assert.equal(plan(record,{...o,rareLossy:true},false).red.length,0)
  const mix=mockRecord([['mp3',1,'a'],['flac',1,'b']])
  assert.deepEqual([...plan(mix,suggestions(mix,'欧美'),false).retained],[1])
})
test('查重提示区分同名版次、近名艺术家，增量扫描限定当前库和目标根',async()=>{
  const calls:Array<[string,any,string?]>=[]
  const dir=path.join(MOUNT,LIBRARY,'华语')
  let revision='123',registered=dir,ack='pending'
  const core={async request(k:string,q:any,id?:string){
    calls.push([k,q,id])
    switch(k){
      case 'commandOutbox.context':return {datasetId:'a'}
      case 'libraryGovernance.getHealth':return {roots:[{rootId:'root',path:registered,sourceRootId:'s'}]}
      case 'localRelocation.roots':return [{root:{id:'root',sourceRootId:'s',revision,role:'library'},availability:'ONLINE'}]
      case 'localArtist.search':return {albums:{items:[{title:'样本',artists:['陈洁仪'],trackCount:13,versionLabel:'首版'}]}}
      case 'localArtist.list':return {items:[{name:'陈洁丽'},{name:'陈洁仪'}]}
      case 'localScan.start':return {phase:ack,jobId:'job',libraryRootId:'root',sourceRootId:'s',rootRevision:revision,datasetId:'a'}
      default:throw new Error(k)
    }
  }}
  const ports=desktopIngestPorts(core as Parameters<typeof desktopIngestPorts>[0])
  const result=await ports.lookup('a',{...suggestions(mockRecord([['wav',1,'a']]),'华语'),artist:'陈洁仪'})
  assert.deepEqual(result.artists,['陈洁丽']);assert.equal(result.editions.length,1)
  const authority=await ports.assertActive('a',dir)
  await assert.rejects(ports.scan('b',dir,authority,'cmd','陈洁仪/样本'))
  await assert.rejects(ports.scan('a',dir+'/歌手',authority,'cmd','陈洁仪/样本'))
  revision='124'
  await assert.rejects(ports.scan('a',dir,authority,'cmd','陈洁仪/样本'))
  revision='123'
  registered=path.join(MOUNT,LIBRARY,'非正式')
  await assert.rejects(ports.assertActive('a',registered))
  registered=dir
  await ports.scan('a',dir,authority,'cmd','陈洁仪/样本')
  const scan=calls.filter(([k])=>k==='localScan.start')
  assert.equal(scan.length,1);assert.equal(scan[0][1].libraryRootId,'root');assert.equal(scan[0][2],'a')
  ack='failed'
  await assert.rejects(ports.scan('a',dir,authority,'cmd','陈洁仪/样本'))
})
async function fixture(){
  const mount=await mkdtemp(path.join(await realpath(tmpdir()),'ingest-test-'))
  const inbox=await subdir(mount,'_Mousa_Inbox',true)
  const root=await subdir(await subdir(mount,'RoonMusic',true),'华语',true)
  const source=await subdir(inbox,'測試',true)
  return {mount,inbox,root,source}
}
test('路径不能为符号链接或使用上级路径',async()=>{
  const {mount,inbox,root}=await fixture()
  await assert.rejects(subdir(mount,'..'))
  await symlink(root,path.join(inbox,'虚假目录'))
  await assert.rejects(inventory(inbox))
})
test('网络卷目录号、时间及文件号变化不误报，同尺寸同时间改动仍按逐文件哈希拦截',async()=>{
  const {mount,source}=await fixture()
  const replica=await subdir(mount,'另一目录',true)
  const data=Buffer.alloc(1024*1024+31,0x3c)
  const input=path.join(source,'测试.wav'),copied=path.join(replica,'测试.wav')
  await writeFile(input,data);await copyFile(input,copied)
  const original=await inventory(source)
  assert.equal(original.files[0].stamp,createHash('sha256').update(data).digest('hex'))
  await utimes(copied,100,100)
  assert.equal((await inventory(replica)).stamp,original.stamp)
  data[data.length-1]=0x4b
  await writeFile(copied,data);await utimes(copied,100,100)
  assert.notEqual((await inventory(replica)).stamp,original.stamp)
  await copyFile(input,copied)
  assert.equal((await inventory(replica)).stamp,original.stamp)
  await rename(copied,path.join(replica,'另一首.wav'))
  assert.notEqual((await inventory(replica)).stamp,original.stamp)
})
test('预检后如发生源文件变化，禁止发布',async()=>{
  const {mount,inbox,root,source}=await fixture()
  const stage=await subdir(await subdir(inbox,'.mousa-staging',true),'1',true)
  await writeFile(path.join(source,'sound.wav'),'1')
  const artist=await subdir(root,'艺人',true)
  const original=await inventory(source),target=path.join(artist,'测试')
  await writeFile(path.join(source,'sound.wav'),'changed')
  await assert.rejects(publish({mount,source:original,staged:await inventory(stage),target,fromInbox:true,check:async()=>{},proof:[]}),/文件已变化/u)
  assert.equal(await readFile(path.join(source,'sound.wav'),'utf8'),'changed')
  assert.deepEqual(await readdir(artist),[])
})
test('目标已有空目录也不能覆盖',async()=>{
  const {mount,inbox,root,source}=await fixture()
  const stage=await subdir(await subdir(inbox,'.mousa-staging',true),'1',true)
  const target=await subdir(await subdir(root,'艺人',true),'同名发行',true)
  await assert.rejects(publish({mount,source:await inventory(source),staged:await inventory(stage),target,fromInbox:true,check:async()=>{},proof:[]}),/目标目录已存在/u)
  assert.deepEqual(await readdir(target),[])
})
test('不支持独占改名时拒绝既存空目录，只向刚预留的精确目标整体移动',async()=>{
  const {root,source}=await fixture()
  const artist=await subdir(root,'艺人',true)
  const first=await subdir(artist,'已有空目录',true)
  const next=path.join(artist,'新发行')
  await writeFile(path.join(source,'第1首.wav'),'样本')
  await writeFile(path.join(source,'第1首.lrc'),'[00:01.00]歌词')
  const original=await inventory(source)
  await assert.rejects(moveToReservedDirectory(source,first),/禁止覆盖/u)
  assert.deepEqual(await readdir(first),[])
  assert.equal((await inventory(source)).stamp,original.stamp)
  await moveToReservedDirectory(source,next)
  assert.deepEqual((await readdir(next)).sort(),['第1首.lrc','第1首.wav'])
  assert.equal((await inventory(next)).stamp,original.stamp)
  await assert.rejects(moveToReservedDirectory(first,next),/禁止覆盖/u)
  assert.equal((await inventory(next)).stamp,original.stamp)
})
test('refreshMovedDirectoryInodes 递归刷新整棵目录树而不改变文件名、结构与 SHA-256 摘要',async()=>{
  const {root}=await fixture()
  const album=await subdir(await subdir(root,'王菲',true),'2026-是名王菲[FLAC]',true)
  const cd1=await subdir(album,'CD1',true)
  const cd2=await subdir(album,'CD2',true)
  await writeFile(path.join(album,'cover.jpg'),'cover-bytes')
  await writeFile(path.join(cd1,'01 尘埃.flac'),'track-1-bytes')
  await writeFile(path.join(cd2,'02 嗯.flac'),'track-2-bytes')
  const before=await inventory(album)
  await refreshMovedDirectoryInodes(album)
  const after=await inventory(album)
  assert.equal(after.stamp,before.stamp)
  assert.deepEqual(after.files.map(f=>f.rel).sort(),before.files.map(f=>f.rel).sort())
})
const media=process.platform==='darwin' && process.env.MOUSA_INGEST_MEDIA_TEST==='1'
test('拒绝非六库、专辑下嵌套、非预检区纯净候选的跨界发布',async()=>{
  const {mount,inbox,root,source}=await fixture()
  const stage=await subdir(await subdir(inbox,'.mousa-staging',true),'1',true)
  const different=await subdir(await subdir(path.dirname(root),'其他',true),'艺人',true)
  const artist=await subdir(root,'艺人',true)
  const input={mount,source:await inventory(source),staged:await inventory(stage),target:path.join(artist,'测试'),fromInbox:true,check:async()=>{},proof:[]}
  await assert.rejects(publish({...input,target:path.join(different,'专辑')}),/目录范围/u)
  await assert.rejects(publish({...input,target:path.join(artist,'专辑','CD1')}),/目录范围/u)
  await assert.rejects(publish({...input,staged:await inventory(source)}),/目录范围/u)
  assert.deepEqual(await readdir(artist),[])
})
test('复验后目标抢先出现，保住已有发行并回滚待入库原件',{skip:!media},async()=>{
  const {mount,inbox,root,source}=await fixture()
  const stage=await subdir(await subdir(inbox,'.mousa-staging',true),'1',true)
  const artist=await subdir(root,'艺人',true),target=path.join(artist,'发行')
  await writeFile(path.join(source,'歌曲.wav'),'原件')
  await writeFile(path.join(stage,'歌曲.wav'),'标准副本')
  let n=0
  const check=async()=>{
    if(++n===2)await writeFile(path.join(await subdir(artist,'发行',true),'歌曲.wav'),'已有发行')
  }
  await assert.rejects(publish({mount,source:await inventory(source),staged:await inventory(stage),target,fromInbox:true,check,proof:[]}),/禁止覆盖/u)
  for(const [dir,value] of [[source,'原件'],[stage,'标准副本'],[target,'已有发行']])
    assert.equal(await readFile(path.join(dir,'歌曲.wav'),'utf8'),value)
})
test('本机编解码验证：初检拦截、标准化、歌词补齐、查重确认、原子发布与隔离清单',{skip:!media},async()=>{
  const {mount,root,source}=await fixture()
  const run=promisify(execFile)
  const audio=path.join(source,'01. 之後.wav')
  await run('/opt/homebrew/bin/ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=880:duration=3',audio])
  await run('/opt/homebrew/bin/ffmpeg',['-v','error','-i',audio,path.join(source,'01. 之後.flac')])
  const jpg=path.join(mount,'cover-sample.jpg')
  await run('/opt/homebrew/bin/ffmpeg',['-v','error','-f','lavfi','-i','color=c=red:s=900x900','-frames:v','1',jpg])
  const calls:string[]=[],commands:string[]=[]
  let authority='original'
  const ports:IngestPorts={
    dataset:async()=>'test',assertActive:async()=>authority,scan:async(_,dir,expected,cmd,album)=>{
      assert.ok(album.includes('测试版'))
      assert.equal(expected,'original')
      commands.push(cmd);calls.push(dir)
      if(calls.length===1) throw new Error('模拟扫描回执超时')
    },
    lyrics:async()=>Buffer.from('[00:00.20]歌词测试\n'),cover:async()=>readFile(jpg),
    lookup:async()=>({artists:['陈洁丽'],editions:['首版']}),
  }
  try {
    const service=new IngestService(ports,mount)
    const initial=await service.open((await service.list())[0].id,'华语')
    assert.ok(initial.red.length)
    const edits=initial.options
    edits.artist='陳潔儀';edits.year='2020';edits.edition='测试版';edits.genre='流行'
    for (const t of edits.tracks){ t.artist='陳潔儀';t.title='之後' }
    const approve={acceptWarnings:true,newEdition:true,distinctArtist:true}
    await assert.rejects(service.commit(initial.id,approve))
    const candidate=await service.prepare(initial.id,edits,true)
    assert.deepEqual(candidate.red,[]);assert.deepEqual(candidate.yellow,[])
    assert.ok(candidate.coverPreview?.startsWith('data:image/jpeg;base64,'))
    assert.equal(candidate.tracks.length,1);assert.equal(candidate.tracks[0].sha,initial.tracks[0].sha)
    await assert.rejects(service.commit(candidate.id,{...approve,distinctArtist:false}))
    await assert.rejects(service.commit(candidate.id,{...approve,newEdition:false}))
    authority='changed'
    await assert.rejects(service.commit(candidate.id,approve),/音乐库授权/u)
    authority='original'
    assert.ok(service.confirmation(candidate.id).includes('测试版'))
    const output=await service.commit(candidate.id,approve)
    assert.equal(output.scanned,false);assert.deepEqual(calls,[root]);assert.ok(service.pendingScan())
    assert.equal(await service.retryScan(),true);assert.equal(service.pendingScan(),false)
    assert.equal(commands[0],commands[1]);assert.deepEqual(calls,[root,root])
    const dir=path.join(mount,'RoonMusic',output.target)
    assert.deepEqual((await readdir(dir)).sort(),['01 之后.lrc','01 之后.wav','cover.jpg'])
    const stored=await readAlbum(await inventory(dir),()=>{})
    assert.equal(stored.songs[0].info?.tags.artist,'陈洁仪')
    const q=path.join(mount,'_Mousa_Quarantine'),batch=path.join(q,(await readdir(q))[0])
    assert.equal((await readFile(path.join(batch,'manifest.csv'),'utf8')).split('\r\n').filter(Boolean).length,3)
    const verified=JSON.parse(await readFile(path.join(batch,'verification.json'),'utf8'))
    for(const [folder,rows] of [[dir,verified.preparedFiles],[path.join(batch,'_Mousa_Inbox','測試'),verified.originalFiles]]) {
      for (const item of rows)assert.equal(createHash('sha256').update(await readFile(path.join(folder,item.name))).digest('hex'),item.sha256)
    }
    assert.equal((await readdir(path.join(batch,'_Mousa_Inbox','測試'))).length,2)
    await assert.rejects(service.commit(candidate.id,approve))
  }finally{await closeRustMediaWorkerPool()}
})

test('智能 CUE 解析支持 UTF-8 BOM、GB18030、CATALOG/FLAGS/ISRC，并提取版次提示',()=>{
  const gbkCueHex = Buffer.from([
    'REM GENRE POP',
    'REM DATE 1996',
    'CATALOG 0012345678901',
    'PERFORMER "无印良品"',
    'TITLE "掌心"',
    'FILE "CDImage.wav" WAVE',
    '  TRACK 01 AUDIO',
    '    TITLE "掌心"',
    '    FLAGS DCP',
    '    ISRC TWK019600101',
    '    INDEX 01 00:00:00',
    '  TRACK 02 AUDIO',
    '    TITLE "每一次喊你"',
    '    INDEX 00 00:02:00',
    '    INDEX 01 00:02:30',
  ].join('\r\n'), 'utf8')
  const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), gbkCueHex])
  const parsed = parseCueSheet(withBom, ['CDImage.wav'], new Map([['CDImage.wav', 10]]))
  assert.equal(parsed.encoding, 'utf-8')
  assert.equal(parsed.hadBom, true)
  assert.equal(parsed.album, '掌心')
  assert.equal(parsed.performer, '无印良品')
  assert.equal(parsed.year, '1996')
  assert.equal(parsed.genre, 'POP')
  assert.equal(parsed.tracks.length, 2)
  assert.equal(parsed.tracks[1].performer, '无印良品')
  assert.equal(parsed.tracks[1].index00Frames, 150)
  assert.equal(parsed.tracks[1].index01Frames, 180)
  const rendered = renderNormalizedCue({
    audioFilename: 'CDImage.wav', album: parsed.album, performer: parsed.performer,
    year: parsed.year, genre: parsed.genre, tracks: parsed.tracks,
  })
  assert.ok(cueFile(Buffer.from(rendered, 'utf8'), 'CDImage.wav', 10).includes('FILE "CDImage.wav" WAVE'))
  assert.equal(extractEditionHint('张国荣.2000-大热+UNTITLED K2HD 2CD[日本限量版][WAV]'), '日本限量版')
  assert.equal(extractEditionHint('张镐哲-敬你爱人这一杯(K1首版)'), 'K1首版')
})

test('只读 Album cache 源 + 嵌套目录发现 + 同目录双 CUE 去重 + 单遍无损分轨并保留整轨母带与附属文档',{skip:!media},async()=>{
  const {mount,root}=await fixture()
  const cacheRoot=await mkdtemp(path.join(await realpath(tmpdir()),'album-cache-test-'))
  const ledgerPath=path.join(mount,'ingest-ledger.json')
  const nestedArtist=await subdir(cacheRoot,'无印良品合集',true)
  const albumDir=await subdir(nestedArtist,'无印良品.1996 - 掌心[台湾首版]【WAV+CUE】',true)
  const run=promisify(execFile)
  const wholeWav=path.join(albumDir,'无印良品.-.[掌心](1996)[WAV].wav')
  await run('/opt/homebrew/bin/ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=440:sample_rate=44100:duration=3','-f','lavfi','-i','sine=frequency=660:sample_rate=44100:duration=3','-filter_complex','[0:a][1:a]concat=n=2:v=0:a=1','-ac','2','-c:a','pcm_s16le',wholeWav])
  const cueBody=[
    'REM GENRE POP',
    'REM DATE 1996',
    'CATALOG 0012345678901',
    'PERFORMER "無印良品"',
    'TITLE "掌心"',
    'FILE "无印良品.-.[掌心](1996)[WAV].wav" WAVE',
    '  TRACK 01 AUDIO',
    '    TITLE "掌心"',
    '    FLAGS DCP',
    '    INDEX 01 00:00:00',
    '  TRACK 02 AUDIO',
    '    TITLE "每一次愛妳"',
    '    INDEX 00 00:02:50',
    '    INDEX 01 00:03:00',
  ].join('\r\n')
  await writeFile(path.join(albumDir,'无印良品.-.[掌心](1996)[WAV].cue'),Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),Buffer.from(cueBody,'utf8')]))
  await writeFile(path.join(albumDir,'无印良品.-.[掌心](1996)[WAV]UTF8.cue'),Buffer.from(cueBody,'utf8'))
  const jpg=path.join(albumDir,'cover.jpg')
  const backJpg=path.join(albumDir,'back.jpg')
  await run('/opt/homebrew/bin/ffmpeg',['-v','error','-f','lavfi','-i','color=c=blue:s=900x900','-frames:v','1',jpg])
  await copyFile(jpg,backJpg)
  await writeFile(path.join(albumDir,'eac.log'),'Exact Audio Copy log\n','utf8')
  await writeFile(path.join(albumDir,'曲目.txt'),'01 掌心\n02 每一次喊你\n','utf8')
  await writeFile(path.join(albumDir,'Thumbs.db'),'junk','utf8')

  const scannedTargets:string[]=[]
  const ports:IngestPorts={
    dataset:async()=>'test',assertActive:async()=>'auth',
    scan:async(_,dir)=>{ scannedTargets.push(dir) },
    lyrics:async(t)=>Buffer.from(`[00:00.20]${t.title} 同步歌词\n`),
    cover:async()=>readFile(jpg),
    lookup:async()=>({artists:[],editions:[]}),
  }
  try {
    const service=new IngestService(ports,mount,{cacheInbox:cacheRoot,ledgerPath})
    const items=await service.list('cache')
    assert.equal(items.length,1)
    assert.equal(items[0].name,'无印良品合集 / 无印良品.1996 - 掌心[台湾首版]【WAV+CUE】')
    assert.equal(items[0].source,'cache')
    assert.equal(items[0].importedTarget,undefined)

    const initial=await service.open(items[0].id,'华语')
    assert.equal(initial.options.artist,'无印良品')
    assert.equal(initial.options.album,'掌心')
    assert.equal(initial.options.year,'1996')
    assert.equal(initial.options.edition,'台湾首版')
    assert.equal(initial.tracks.length,2)
    assert.equal(initial.tracks[0].sha,'待无损分轨')
    assert.equal(initial.options.tracks[1].title,'每一次爱你')
    assert.ok(initial.notes.some(n=>n.includes('忽略同盘重复 CUE')))
    assert.equal(service.isFromNasInbox(initial.id),false)

    const candidate=await service.prepare(initial.id,initial.options,true)
    assert.deepEqual(candidate.red,[])
    assert.deepEqual(candidate.yellow,[])
    assert.equal(candidate.tracks.length,2)
    assert.notEqual(candidate.tracks[0].sha,'待无损分轨')
    assert.ok(candidate.notes.some(n=>n.includes('保留 1 份整轨母带备份')))

    const committed=await service.commit(candidate.id,{acceptWarnings:true,newEdition:true,distinctArtist:true})
    assert.equal(committed.scanned,true)
    assert.deepEqual(scannedTargets,[root])

    const dest=path.join(mount,'RoonMusic',committed.target)
    assert.deepEqual((await readdir(dest)).sort(),[
      '01 掌心.lrc','01 掌心.wav','02 每一次爱你.lrc','02 每一次爱你.wav',
      'Booklet','CDImage.cue','CDImage.wav','Scans','cover.jpg',
    ])
    assert.deepEqual((await readdir(path.join(dest,'Scans'))).sort(),['back.jpg'])
    assert.deepEqual((await readdir(path.join(dest,'Booklet'))).sort(),['eac.log','曲目.txt'])
    // 确认只读 Album cache 原文件夹原地不动、未被移动或删除
    assert.ok((await readdir(albumDir)).includes('Thumbs.db'))
    assert.ok((await readdir(albumDir)).includes('无印良品.-.[掌心](1996)[WAV].wav'))
    // 确认 list('cache') 已带上「已入库」标记
    const afterList=await service.list('cache')
    assert.equal(afterList[0].importedTarget,committed.target)
    assert.ok(afterList[0].importedAt)
  }finally{await closeRustMediaWorkerPool()}
})

test('同目录 2CD 整轨 WAV+CUE 自动拆分归入 CD1/CD2 并分别保留整轨母带',{skip:!media},async()=>{
  const {mount}=await fixture()
  const cacheRoot=await mkdtemp(path.join(await realpath(tmpdir()),'album-cache-2cd-'))
  const albumDir=await subdir(cacheRoot,'张国荣.2000-大热 2CD[日本限量版][WAV]',true)
  const run=promisify(execFile)
  for (const d of [1,2]) {
    const wavName=`张国荣 CD${d}.wav`
    await run('/opt/homebrew/bin/ffmpeg',['-v','error','-f','lavfi','-i',`sine=frequency=${330*d}:sample_rate=44100:duration=2`,'-f','lavfi','-i',`sine=frequency=${495*d}:sample_rate=44100:duration=2`,'-filter_complex','[0:a][1:a]concat=n=2:v=0:a=1','-ac','2','-c:a','pcm_s16le',path.join(albumDir,wavName)])
    const cue=[
      'REM GENRE POP','REM DATE 2000','PERFORMER "张国荣"',`TITLE "大热 CD${d} [日本限量版]"`,
      `FILE "${wavName}" WAVE`,
      '  TRACK 01 AUDIO',`    TITLE "曲${d}A"`,'    INDEX 01 00:00:00',
      '  TRACK 02 AUDIO',`    TITLE "曲${d}B"`,'    INDEX 01 00:02:00',
    ].join('\n')
    await writeFile(path.join(albumDir,`张国荣 CD${d}.cue`),cue,'utf8')
  }
  const jpg=path.join(albumDir,'cover.jpg')
  await run('/opt/homebrew/bin/ffmpeg',['-v','error','-f','lavfi','-i','color=c=green:s=900x900','-frames:v','1',jpg])
  const ports:IngestPorts={
    dataset:async()=>'test',assertActive:async()=>'auth',scan:async()=>{},
    lyrics:async()=>Buffer.from('[00:00.20]测试歌词\n'),cover:async()=>readFile(jpg),
    lookup:async()=>({artists:[],editions:[]}),
  }
  try {
    const service=new IngestService(ports,mount,{cacheInbox:cacheRoot})
    const items=await service.list('cache')
    const initial=await service.open(items[0].id,'华语')
    assert.equal(initial.tracks.length,4)
    assert.deepEqual(initial.tracks.map(t=>t.disc),[1,1,2,2])
    const candidate=await service.prepare(initial.id,initial.options,true)
    assert.deepEqual(candidate.red,[])
    const committed=await service.commit(candidate.id,{acceptWarnings:true,newEdition:true,distinctArtist:true})
    const dest=path.join(mount,'RoonMusic',committed.target)
    assert.deepEqual((await readdir(dest)).sort(),['CD1','CD2','cover.jpg'])
    assert.deepEqual((await readdir(path.join(dest,'CD1'))).sort(),['01 曲1A.lrc','01 曲1A.wav','02 曲1B.lrc','02 曲1B.wav','CDImage.cue','CDImage.wav'])
    assert.deepEqual((await readdir(path.join(dest,'CD2'))).sort(),['01 曲2A.lrc','01 曲2A.wav','02 曲2B.lrc','02 曲2B.wav','CDImage.cue','CDImage.wav'])
  }finally{await closeRustMediaWorkerPool()}
})
