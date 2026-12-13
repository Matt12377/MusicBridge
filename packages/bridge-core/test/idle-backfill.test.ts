import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {IdleBackfill} from '../src/governance/idle-backfill.js';
import {LibraryGovernanceStore} from '../src/governance/store.js';
import {LibraryGovernanceService} from '../src/governance/service.js';
import {AudioLoudnessStore} from '../src/audio-engine/loudness-store.js';
import {albumReleaseYear} from '../src/netease/parse.js';

test('空闲时分页修补旧库，跳过停用根、人工选择、弱推断和整轨，响度不用同名文件代替', async t=>{
  const dir=mkdtempSync(path.join(os.tmpdir(),'mousa-idle-'));
  const file=path.join(dir,'collection.v1.sqlite');
  const db=new DatabaseSync(file);
  const store=new LibraryGovernanceStore(':memory:');
  const audio=new AudioLoudnessStore(dir);
  t.after(()=>{store.close();audio.close();db.close();});
  db.exec('CREATE TABLE local_scan_file_state(track_id,asset_id,library_root_id,relative,data)');
  const tracksById=new Map<string,{rootId:string;assetId:string;relative:string;hasOverride:boolean}>();
  const resolved=new Map<string,{primaryGenre:string;genreSource:string;genreConfidence:number;subGenres:string[]}>();
  for(const id of ['old','master','locked','weak','user','existing','disabled','stale',...Array.from({length:20},(_,n)=>String(n))]){
    const rootId=id==='disabled'?'off':'root', relative=id+'/01.wav';
    tracksById.set(id,{rootId,relative,assetId:id,hasOverride:id==='locked'});
    resolved.set(id,{primaryGenre:'jazz',genreSource:'dir_prior',genreConfidence:id==='weak'?0.72:0.86,subGenres:[]});
    db.prepare('INSERT INTO local_scan_file_state VALUES(?,?,?,?,?)').run(id,id==='stale'?'different':id,rootId,relative,JSON.stringify({outcome:'accepted'}));
  }
  store.applyOverlayBatch({action:'init',title:'保留',patches:[
    {trackId:'old',editionLabel:'台湾首版',album:'专辑',ruleSource:'album',confidence:0.93},
    {trackId:'master',role:'whole_disc_master',ruleSource:'master',confidence:1},
    {trackId:'user',ruleSource:'manual',confidence:1},
    {trackId:'existing',primaryGenre:'rock',ruleSource:'earlier',confidence:1},
  ]});
  assert.equal(audio.getStats().analyzedTracks,0);
  for (const id of ['existing','different-release']) audio.upsertTrack({
    trackKey:'track:'+id,albumKey:'album:'+id,relativePath:'old/01.wav',fileSignature:'s',
    integratedLufs:-18,truePeakDbtp:-1,sampleRateHz:44100,durationMs:123000,analyzedAt:new Date().toISOString(),
  });
  assert.deepEqual(audio.getStats(),{analyzedTracks:2,albumCount:2});
  const view={tracksById,resolved,rootsById:new Map([['root',{automatic:true}],['off',{automatic:false}]]),overlays:store.getAllOverlays()};
  const launches:string[][]=[];
  let changed=0;
  const create=()=>new IdleBackfill(file,'dataset',store,()=>{changed++},{
    ready:()=>true, measured:ids=>audio.measuredIds(ids),launch:async ids=>{launches.push([...ids]);return true;},
  });
  const work=create();
  await work.step(view,()=>true);
  assert.equal(changed,0);
  assert.equal(launches.length,0);
  await work.step(view,()=>false);
  const rows=store.getAllOverlays();
  assert.equal(rows.get('old')?.primaryGenre,'jazz');
  assert.equal(rows.get('old')?.editionLabel,'台湾首版');
  assert.equal(rows.get('old')?.album,'专辑');
  for(const id of ['master','locked','user','weak','disabled','stale']) assert.equal(rows.get(id)?.primaryGenre,undefined);
  assert.equal(rows.get('existing')?.primaryGenre,'rock');
  await create().step({...view,overlays:rows},()=>false);
  assert.equal(changed,1);
  assert.equal(launches[0]?.length,16);
  assert.ok(launches[0]?.includes('old'));
  assert.ok(launches[1]?.includes('19'));
  assert.equal(launches.flat().length,new Set(launches.flat()).size);
  for(const id of ['master','existing','disabled','stale']) assert.ok(!launches.flat().includes(id));
});

test('网易云验版要求同一专辑、明确发行年和完整曲目，不把缺失或截断的结果当作确定匹配',async()=>{
  assert.equal(albumReleaseYear({body:{album:{publishTime:Date.UTC(2003,5,1)}}}),2003);
  assert.equal(albumReleaseYear({album:{publishTime:0}}),undefined);
  const store=new LibraryGovernanceStore(':memory:');
  const titles=['第一章','第二章','第三章'];
  const album={id:'42',artistName:'测试艺人',name:'归来',trackCount:3,
    tracks:{items:titles.map((title,n)=>({title,id:String(n),artists:['测试艺人'],album:'归来'})),total:3,hasMore:false,limit:60,offset:0}};
  let year:number|undefined=2003;
  const service=new LibraryGovernanceService({store,collectionDbPath:':memory:',netease:{
    searchAlbums:async()=>({items:[],total:0,limit:8,offset:0,hasMore:false}),
    getAlbum:async()=>album,getAlbumForArtwork:async()=>({album,year}),
  }});
  try {
    const pick=()=>service['pickVerifiedOnlineCoverCandidate']({candidates:[{id:'netease:42',source:'netease',sourceLabel:'网易云音乐',
      albumName:album.name,artistName:album.artistName,imageUrl:'https://example.test/art.jpg',previewUrl:''}],
      localArtist:album.artistName,localAlbum:album.name,localYear:2003,localTrackTitles:titles,
      canonicalizeArtist:v=>v,strictRelease:true});
    assert.equal((await pick())?.id,'netease:42');
    year=2004;
    assert.equal(await pick(),null);
    year=undefined;
    assert.equal(await pick(),null);
    year=2003;album.trackCount=4;
    assert.equal(await pick(),null);
  } finally {await service.shutdown();store.close();}
});
