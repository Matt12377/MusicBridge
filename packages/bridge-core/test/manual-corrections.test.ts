import assert from 'node:assert/strict';
import {existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, lstatSync, readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {isLibraryGovernanceCommandPayload, type LocalAlbumSummary} from '@music-bridge/contracts';
import { GovernanceOverlayProjector, LibraryGovernanceService, LibraryGovernanceStore } from '../src/governance/index.js';
import { foldAlbumsIntoWorks } from '../src/governance/work-folding.js';
import { replaceConfirmedTags } from '../src/governance/manual-tags.js';
import { publishConfirmedSelection, validateManualLrc } from '../src/governance/manual-write.js';

const manualLyrics='[00:01.00]手选\n[00:02.00]第二行\n';
function fixture() {
  const temp=mkdtempSync(path.join(tmpdir(),'manual-corrections-'));
  const root=path.join(temp,'华语'), dir='艺人/专辑', albumPath=path.join(root,dir);
  mkdirSync(albumPath,{recursive:true});
  const source=path.join(albumPath,'a.lrc');
  writeFileSync(source,'[00:01.00]原件\n');
  const collectionDbPath=path.join(temp,'catalogue.sqlite');
  const ledger=path.join(temp,'library-governance.v1.sqlite');
  const db=new DatabaseSync(collectionDbPath);
  db.exec([
    'CREATE TABLE source_roots(id TEXT PRIMARY KEY, data TEXT)',
    'CREATE TABLE local_catalog_roots(id TEXT PRIMARY KEY, source_root_id TEXT, data TEXT)',
    'CREATE TABLE local_catalog_assets(id TEXT PRIMARY KEY, root_id TEXT, source_root_id TEXT, relative TEXT, data TEXT)',
    'CREATE TABLE local_catalog_tracks(id TEXT PRIMARY KEY, asset_id TEXT, data TEXT)',
    'CREATE TABLE local_catalog_observations(id TEXT PRIMARY KEY, track_id TEXT,data TEXT)',
    'CREATE TABLE local_catalog_overrides(track_id TEXT PRIMARY KEY, data TEXT)',
    'CREATE TABLE local_cue_sources(id TEXT PRIMARY KEY, sidecar_id TEXT,library_root_id TEXT,relative TEXT,batch_id TEXT,data TEXT)',
    'CREATE TABLE local_cue_tracks(snapshot_id TEXT,ordinal INTEGER,asset_id TEXT,data TEXT)',
  ].join(';'));
  db.prepare('INSERT INTO source_roots VALUES (?, ?)').run('s',JSON.stringify({path:root,label:'华语'}));
  db.prepare('INSERT INTO local_catalog_roots VALUES (?, ?, ?)').run('r','s',JSON.stringify({label:'华语'}));
  for (const id of ['a','b','c']) {
    const file=(id==='c'?'艺人/专辑[另版]':dir)+'/'+id+'.wav';
    db.prepare('INSERT INTO local_catalog_assets VALUES (?,?,?,?,?)').run('asset'+id,'r','s',file,'{}');
    db.prepare('INSERT INTO local_catalog_tracks VALUES (?,?,?)').run(id,'asset'+id,'{}');
    db.prepare('INSERT INTO local_catalog_observations VALUES (?,?,?)').run(id,id,JSON.stringify({fields:{album:'专辑',title:'曲目'+id,artist:'艺人'}}));
  }
  db.close();
  const open=(enabled=false)=>{
    const store=new LibraryGovernanceStore(ledger);
    const svc=new LibraryGovernanceService({store,collectionDbPath,...(enabled ? {isSourceWriteEnabled:()=>true}:{})});
    return {store,svc};
  };
  return {source,ledger,open,dir};
}

test('手动编辑按发行目录校验，私有歌词盖过同名 LRC，重开和重扫仅补齐未锁字段',async()=>{
  const {source,ledger,open,dir}=fixture();
  const {store,svc}=open();
  try {
    const inspect=await svc.manualAction({action:'inspect',trackId:'a'});
    assert.equal(inspect.enabled,false);
    assert.equal(inspect.chinese,true);
    assert.equal(inspect.item?.title,'曲目a');
    assert.throws(()=>svc.updateTrackMetadata({trackId:'a',album:'禁止跨版',albumTrackIds:['a','c']}),/跨发行/);
    assert.equal(svc.updateTrackMetadata({trackId:'a',title:'手动',album:'甲',albumTrackIds:['a','b']}).affectedCount,2);
    assert.equal(store.getAllOverlays().get('b')?.title,undefined);
    assert.equal(store.getAllOverlays().get('b')?.album,'甲');
    await svc.applyTrackLyrics({trackId:'a',lrcText:manualLyrics,privateOnly:true,manual:true,overwriteExisting:true});
    assert.equal(svc.getLockedLyrics('a')?.lines.length,2);
    await assert.rejects(svc.manualAction({action:'write',field:'lyrics',trackId:'a',confirmed:true}));
    assert.equal(readFileSync(source,'utf8'),'[00:01.00]原件\n');
    store.upsertArtworkOverride({albumKey:'r:'+dir,rootId:'r',relativeDir:dir,filePath:'manual.jpg',
      sourceLabel:'手动',width:1200,height:1200,updatedAt:1},true);
    await svc.manualAction({action:'hide',trackId:'b'});
    await svc.manualAction({action:'review',bucket:'missing-lyrics',issueId:'id-a',state:'ignore'});
    await svc.manualAction({action:'group',albumId:'album',group:'手选组'});
  } finally {store.close();}
  const after=open();
  try {
    const {store,svc}=after;
    store.applyOverlayBatch({title:'自动扫描',action:'scan',patches:[
      {trackId:'a',title:'不应覆盖',year:1998,album:'旧名',ruleSource:'auto',confidence:1},
      {trackId:'b',title:'允许补齐',album:'旧名',ruleSource:'auto',confidence:1},
    ]});
    const row=store.getAllOverlays().get('a');
    assert.deepEqual([row?.title,row?.album,row?.year],['手动','甲',1998]);
    assert.equal(store.getAllOverlays().get('b')?.title,'允许补齐');
    assert.throws(()=>store.upsertLyricsOverride({trackId:'a',lrcText:'自动',sourceLabel:'自动',updatedAt:2}),/人工选择/);
    const art=store.getAllArtworkOverrides().get('r\0'+dir)!;
    assert.throws(()=>store.upsertArtworkOverride({...art,filePath:'auto.jpg'}),/人工选择/);
    assert.equal(store.getLyricsOverride('a')?.lrcText,manualLyrics);
    assert.equal(store.getAllArtworkOverrides().get('r\0'+dir)?.filePath,'manual.jpg');
    assert.equal(new GovernanceOverlayProjector(ledger).isSuppressedTrack('b'),true);
    const status=await svc.manualAction({action:'settings'});
    assert.deepEqual(status.reviews,[[JSON.stringify(['missing-lyrics','id-a']),'ignore']]);
    assert.deepEqual(status.groups,[['album','手选组']]);
    await svc.manualAction({action:'unhide',trackId:'b'});
    await svc.manualAction({action:'review',bucket:'missing-lyrics',issueId:'id-a',state:'clear'});
    assert.deepEqual((await svc.manualAction({action:'settings'})).reviews,[]);
    assert.equal(new GovernanceOverlayProjector(store).isSuppressedTrack('b'),false);
  } finally {after.store.close();}
});

test('总开关已开时，手选封面和歌词默认仍只写私有库，后台覆盖请求被拦截',async()=>{
  const {source,ledger,open,dir}=fixture();
  const cover=path.join(path.dirname(source),'cover.png');
  writeFileSync(cover,'已有封面');
  const bytesBase64='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR3sAAAAASUVORK5CYII=';
  const {store,svc}=open(true);
  try {
    const input={rootId:'r',relativeDir:dir,bytesBase64,overwriteExisting:true,privateOnly:true};
    const receipt=await svc.applyLocalAlbumCover({...input,manual:true});
    assert.ok(receipt.applied && receipt.filePath!==cover);
    assert.deepEqual(readFileSync(receipt.filePath),Buffer.from(bytesBase64,'base64'));
    await assert.rejects(svc.applyLocalAlbumCover({...input,manual:false}),/手选封面/);
    const lyrics={trackId:'a',lrcText:manualLyrics,overwriteExisting:true,privateOnly:true};
    await svc.applyTrackLyrics({...lyrics,manual:true});
    await assert.rejects(svc.applyTrackLyrics({...lyrics,manual:false}),/手选歌词/);
    await assert.rejects(svc.applyTrackLyrics({...lyrics,manual:true,lrcText:'没有时间轴'}),/时间轴/);
    assert.equal(new GovernanceOverlayProjector(ledger).readPrivateLyrics('a',true),manualLyrics);
    assert.equal(readFileSync(source,'utf8'),'[00:01.00]原件\n');
    assert.equal(readFileSync(cover,'utf8'),'已有封面');
    assert.equal(svc.listControlledSourceWriteJournal().length,0);
  } finally {store.close();}
});

test('旧版仅 manual 标记的人工选择跨后台流派补齐仍然有效',()=>{
  const store=new LibraryGovernanceStore(':memory:');
  try {
    const manual={trackId:'manual',ruleSource:'manual',confidence:1};
    store.applyOverlayBatch({action:'init',title:'仅人工标记',patches:[manual]});
    assert.equal(store.getAllOverlays().get('manual')?.ruleSource,'manual');
    store.applyOverlayBatch({action:'backfill',title:'自动重扫',patches:[{...manual,ruleSource:'auto',primaryGenre:'jazz'}]});
    assert.equal(store.getAllOverlays().get('manual')?.primaryGenre,undefined);
  } finally {store.close();}
});

test('手动合并、拆开只影响作品折叠，不更改目录与发行版',()=>{
  const album=(id:string):LocalAlbumSummary=>({
    kind:'source-directory',id,rootId:'r',title:'标题'+id,artists:['歌手'],year:'1999',trackCount:12,
    versionLabel:null,editionId:null,representativeTrackId:'t'+id,revision:'v',artworkAvailable:true,
    artworkState:'available',statuses:['has-artwork'],
  });
  const albums=[album('a'),album('b')];
  const manualGroups=new Map([['a','组合'],['b','组合']]);
  assert.equal(foldAlbumsIntoWorks(albums,{manualGroups}).works.length,1);
  manualGroups.set('b','@solo');
  assert.equal(foldAlbumsIntoWorks(albums,{manualGroups}).works.length,2);
  assert.deepEqual(albums.map(a=>a.title),['标题a','标题b']);
});

test('拒绝未确认写回、任意路径、混杂文本、非标准时间戳及超长歌词',()=>{
  const allowed=(data:unknown)=>isLibraryGovernanceCommandPayload('libraryGovernance.manualAction',data);
  const request={action:'write',field:'cover',rootId:'r',relativeDir:'歌手/专辑'};
  assert.ok(!allowed(request));
  assert.ok(!allowed({...request,confirmed:true,relativeDir:'../x'}));
  assert.ok(!allowed({...request,confirmed:true,filePath:'../not-allowed'}));
  assert.ok(allowed({...request,confirmed:true}));
  validateManualLrc(manualLyrics);
  for(const text of ['非同步\n'+manualLyrics,manualLyrics.repeat(1001),'[00:99.00]错',manualLyrics+'\r\n']) {
    assert.throws(()=>validateManualLrc(text));
  }
});

test('受控标签改写保留 WAV 数据块和 FLAC 图片、音频与未选字段',()=>{
  const wav=Buffer.alloc(48);
  wav.write('RIFF');wav.writeUInt32LE(40,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);
  wav.write('data',36);wav.writeUInt32LE(4,40);wav.write('ABCD',44);
  const wave=replaceConfirmedTags(wav,'.wav',{title:'初始歌名',year:'2000'});
  const updated=replaceConfirmedTags(wave,'.wav',{title:'更新后的歌名'});
  assert.ok(updated.includes('更新后的歌名') && !updated.includes('初始歌名') && updated.includes('2000'));
  assert.ok(updated.subarray(8,48).equals(wav.subarray(8)));
  const flac=Buffer.concat([Buffer.from('fLaC'),Buffer.from([0,0,0,34]),Buffer.alloc(34),Buffer.from([134,0,0,4]),Buffer.from('图!PCM')]);
  const first=replaceConfirmedTags(flac,'.flac',{album:'专辑',artist:'歌手'});
  const second=replaceConfirmedTags(first,'.flac',{album:'改名'});
  assert.ok(second.includes('图!') && second.includes('改名') && second.includes('歌手') && !second.includes('专辑'));
  assert.equal(second.subarray(-3).toString(),'PCM');
  assert.throws(()=>replaceConfirmedTags(wav,'.wav',{artist:'???'}));
});

test('合成库逐次演练显式同步、原件隔离、写入失败回滚、并发变更拦截',async()=>{
  const volume=mkdtempSync(path.join(tmpdir(),'publish-corrections-'));
  const rootPath=path.join(volume,'RoonMusic','华语'), dir='歌手/专辑';
  const album=path.join(rootPath,dir);
  mkdirSync(album,{recursive:true});
  const relative=dir+'/01.wav', audio=path.join(rootPath,relative), target=path.join(album,'01.lrc');
  const quarantine=path.join(volume,'_Mousa_Quarantine');
  const wav=Buffer.alloc(8044);
  wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);
  wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(8000,24);wav.writeUInt32LE(8000,28);
  wav.writeUInt16LE(1,32);wav.writeUInt16LE(8,34);wav.write('data',36);wav.writeUInt32LE(8000,40);
  for(let i=44;i<wav.length;i++)wav[i]=i%256;
  writeFileSync(audio,wav);
  const raw='[00:01.00]旧歌词\n';
  writeFileSync(target,raw);
  const st=lstatSync(audio,{bigint:true});
  const signature=[st.dev,st.ino,st.size,st.mtimeNs,st.ctimeNs].join(':');
  const phases:string[]=[];
  const req:Parameters<typeof publishConfirmedSelection>[1]={
    rootPath,relative,signature,field:'lyrics',content:manualLyrics,tags:undefined,authorize(){},
    async journal(entry){
      assert.equal(entry.quarantine,true);
      if(entry.phase==='intent')assert.equal(readFileSync(target,'utf8'),raw);
      if(entry.phase==='committed'){
        assert.equal(readFileSync(entry.backupPath!,'utf8'),raw);
        assert.equal(readFileSync(target,'utf8'),manualLyrics);
      }
      phases.push(entry.phase);
    },
  };
  await assert.rejects(publishConfirmedSelection(volume,{...req,authorize(){throw Error('未授权')}}),/未授权/);
  await assert.rejects(publishConfirmedSelection(volume,{...req,signature:'错误'}),/不一致/);
  assert.equal(existsSync(quarantine),false);
  await publishConfirmedSelection(volume,req);
  assert.deepEqual(phases,['intent','committed']);
  const first=path.join(quarantine,readdirSync(quarantine)[0]!);
  assert.ok(readFileSync(path.join(first,'manifest.csv'),'utf8').includes('"committed"'));
  assert.equal(readFileSync(path.join(first,'华语',dir,'01.lrc'),'utf8'),raw);
  await assert.rejects(publishConfirmedSelection(volume,{...req,content:raw,async journal(entry){
    if(entry.phase==='committed')throw Error('模拟提交失败');
    phases.push(entry.phase);
  }}),/模拟提交失败/);
  assert.equal(phases.at(-1),'rolled_back');
  assert.equal(readFileSync(target,'utf8'),manualLyrics);
  const oldCover=path.join(album,'cover.png');
  writeFileSync(oldCover,'旧封面');
  const newCover=path.join(volume,'new.png');
  writeFileSync(newCover,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR3sAAAAASUVORK5CYII=','base64'));
  await publishConfirmedSelection(volume,{...req,relative:dir,field:'cover',content:newCover,async journal(entry){
    if(entry.phase==='committed')assert.equal(readFileSync(entry.backupPath!,'utf8'),'旧封面');
  }});
  assert.deepEqual(readFileSync(oldCover),readFileSync(newCover));
  if(existsSync('/opt/homebrew/bin/ffmpeg')) {
    await publishConfirmedSelection(volume,{...req,field:'tags',content:'',tags:{title:'人工题名'},async journal(entry){
      if(entry.phase==='committed')assert.deepEqual(readFileSync(entry.backupPath!),wav);
    }});
    assert.ok(readFileSync(audio).includes('人工题名'));
    assert.ok(readdirSync(quarantine).some(batch=>/"committed".*"tags".*"[0-9a-f]{64}"\n$/u.test(readFileSync(path.join(quarantine,batch,'manifest.csv'),'utf8'))));
    await assert.rejects(publishConfirmedSelection(volume,req),/不一致/);
  }
});

test('已有治理库要求更新时间时保留既有序号，人工修正仍可提交', () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'mousa-revision-')), 'governance.sqlite');
  const legacy = new DatabaseSync(file);
  legacy.exec(`CREATE TABLE governance_revisions (
    domain TEXT PRIMARY KEY, seq INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
  ) STRICT;
  INSERT INTO governance_revisions VALUES ('alias', 41, 5), ('overlay', 7, 6);`);
  legacy.close();
  const store = new LibraryGovernanceStore(file);
  try {
    store.upsertArtistAlias('测试艺人别名', '测试艺人');
  } finally { store.close(); }
  const verify = new DatabaseSync(file, { readOnly: true });
  try {
    const alias = verify.prepare("SELECT seq, updated_at FROM governance_revisions WHERE domain='alias'").get()!;
    assert.ok(Number(alias.seq)>41 && Number(alias.updated_at)>5);
    assert.equal(verify.prepare("SELECT seq FROM governance_revisions WHERE domain='overlay'").get()!.seq, 7);
  } finally { verify.close(); }
});

test('resolvePath 走单根快速路径解析原文件，不触发全库快照重建并拒绝越界路径', async () => {
  const { source, open } = fixture();
  const audioFile = path.join(path.dirname(source), 'a.wav');
  writeFileSync(audioFile, 'fake-wav');
  const { store, svc } = open();
  try {
    const inspect = await svc.manualAction({ action: 'inspect', trackId: 'a' });
    assert.ok(inspect.item?.rootId);
    assert.ok(inspect.item?.relativePath);
    const resolved = svc.resolvePath({
      rootId: inspect.item.rootId,
      relativePath: inspect.item.relativePath,
    });
    assert.equal(resolved.exists, true);
    assert.equal(resolved.fullPath, path.resolve(audioFile));
    assert.equal((svc as unknown as { cachedSnapshot: unknown }).cachedSnapshot, null);
    assert.throws(
      () => svc.resolvePath({ rootId: inspect.item!.rootId!, relativePath: '../outside.wav' }),
      /非法的相对路径/u,
    );
  } finally { store.close(); }
});
