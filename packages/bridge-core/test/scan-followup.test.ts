import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import {setTimeout as rest} from 'node:timers/promises';
import {LibraryGovernanceService,LibraryGovernanceStore} from '../src/governance/index.js';
import {ScanFollowup, readScans, scanDelta, scanStatus} from '../src/background-engines/scan-followup.js';
import {BackgroundEngineManager, type BackgroundEngineExternalProbes} from '../src/background-engines/manager.js';

const json = JSON.stringify;
const until = async (ready:()=>boolean) => {
  const until = Date.now()+4000;
  while (!ready() && Date.now()<until) await rest(12);
  assert.ok(ready(),'等待后台处理超时');
};

function fixture(t:TestContext) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(),'media-scan-'));
  const file = path.join(dataDir,'collection.v1.sqlite');
  const db = new DatabaseSync(file);
  const engines: BackgroundEngineManager[] = [];
  t.after(() => { for (const m of engines) m.dispose(); db.close(); fs.rmSync(dataDir,{recursive:true,force:true}); });
  db.exec(`CREATE TABLE local_scan_jobs(id,dataset_id,library_root_id,source_root_id,data);
    CREATE TABLE local_catalog_roots(id,source_root_id,data);
    CREATE TABLE source_roots(id,data);
    CREATE TABLE local_scan_batches(id,job_id,phase,request,result);
    CREATE TABLE local_catalog_ledger(operation,request);
    CREATE TABLE local_scan_file_state(library_root_id,relative,track_id,asset_id,data);
    CREATE TABLE local_cue_sources(library_root_id,relative,batch_id);`);
  const bind = (key:string, active:boolean) => db.prepare('INSERT INTO local_catalog_ledger VALUES(?,?)')
    .run('local-library-management-v1',json({kind:'chunk',recordKind:'binding',key,payload:Buffer.from(json({active})).toString('base64')}));
  for (const id of ['甲','乙']) {
    db.prepare('INSERT INTO source_roots VALUES(?,?)').run(id,json({authorized:true}));
    db.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run(id,id,json({revision:'1',role:'library'}));
    bind(id,true);
  }
  function scan(id:string,root:string,phase='completed',reused=false, cue=false) {
    const relative = '同名专辑/01.wav';
    const item = {relative,signature:root,outcome:'accepted',reused};
    const trackId = root+'曲', assetId = root+'源';
    db.prepare('INSERT INTO local_scan_jobs VALUES(?,?,?,?,?)').run(id,'本库',root,root,json({phase,rootRevision:'1',progress:{visited:'1',accepted:'1',rejected:'0'}}));
    const cueItems = cue ? [{relative:'01.cue',outcome:'accepted',reused:false,result:{status:'ok',
      tracks:[{assetReference:{assetId, relative,libraryRootId:root,signature:root}}]}}] : [];
    if (cue) db.prepare('INSERT INTO local_cue_sources VALUES(?,?,?)').run(root,'01.cue',id);
    db.prepare('INSERT INTO local_scan_batches VALUES(?,?,?,?,?)').run(id,id,'committed',json({items:[item],cueItems}),json({files:[{trackId,assetId}]}));
    db.prepare('INSERT INTO local_scan_file_state VALUES(?,?,?,?,?)').run(root,relative,trackId,assetId,json(item));
  }
  function engine(probes:BackgroundEngineExternalProbes) {
    const m = new BackgroundEngineManager({dataDir,pipelinePollMs:15,probes});
    engines.push(m);
    m.watchScans(file,'本库',20);
    return m;
  }
  return {db,file,engine,scan,bind};
}

test('多目录同时扫描，末项先完成仍须等待，重启只接续尚未确认的批次',async t => {
  const {db,file,scan} = fixture(t);
  scan('旧','乙');
  scan('早','甲','running');
  const f = new ScanFollowup(file,'本库');
  assert.equal(f.poll().running,true);
  scan('晚','乙');
  assert.equal(scanStatus(f.read()).state,'running');
  db.exec("UPDATE local_scan_jobs SET data=json_set(data,'$.phase','paused') WHERE id='早'");
  assert.equal(scanStatus(f.read()).state,'paused');
  assert.equal(f.poll().ready,false);
  db.exec("UPDATE local_scan_jobs SET data=json_set(data,'$.phase','completed') WHERE id='早'");
  assert.equal(f.poll().ready,false);
  const resumed = new ScanFollowup(file,'本库');
  resumed.poll();
  const {pending,ready} = resumed.poll();
  assert.ok(ready);
  assert.deepEqual(pending.map(j=>j.id),['早','晚']);
  const delta = await resumed.delta(pending,()=>false);
  assert.deepEqual(delta?.tracks,new Set(['甲曲','乙曲']));
  assert.equal(delta?.directories.size,2);
  resumed.commit(pending);
  assert.equal(new ScanFollowup(file,'本库').poll().pending.length,0);
});

test('重扫、CUE 变更、已停用目录、旧签名和读取中断分别处理',async t=>{
  const {scan,bind,file,db} = fixture(t);
  const delta = () => scanDelta(file,readScans(file,'本库'),()=>false);
  scan('复用','甲','completed',true);
  assert.equal((await delta())?.tracks.size,0);
  scan('分轨','甲','completed',true,true);
  assert.deepEqual((await delta())?.tracks,new Set(['甲曲']));
  scan('旧库','乙');
  bind('乙',false);
  db.exec("UPDATE local_scan_file_state SET data=json_set(data,'$.signature','新') WHERE library_root_id='甲'");
  assert.equal((await delta())?.tracks.size,0);
  assert.equal(await scanDelta(file,readScans(file,'本库'),()=>true),null);
});

test('无人点击也会接续，忙时让路，范围不跨版本，新到批次不丢失，取消不重启',async t=>{
  const {scan,engine} = fixture(t);
  let busy = true;
  const calls:string[]=[];
  let duration:'idle'|'running'|'completed'='idle';
  const m = engine({
    isMediaBusy:()=>busy,
    runSafeAutoRules:scope=>{
      calls.push('标签'+[...scope!.tracks].join());
      return {appliedRules:[],appliedTotal:0,summary:'无改动'};
    },
    getDurationScanStatus:()=>({state:duration}),
    controlDurationScan:async (action,scope)=>{
      if (action === 'stop') {duration='idle';calls.push('停止');return true;}
      calls.push('时长'+[...scope!.assets].join());
      duration='running';return true;
    },
    onlineAllowed:()=>false,
    startPrivateLyricsBatch:()=>{calls.push('不应联网');return true;},
    getLyricsBatchStatus:()=>({state:'idle'}),
  });
  scan('首轮','甲');
  await until(()=>m.getSnapshot().autoPipeline?.state==='armed_after_scan');
  await rest(80);
  assert.equal(calls.length,0);
  busy=false;
  await until(()=>calls.length===2);
  scan('次轮','乙');
  busy=true;
  duration='completed';
  await rest(100);
  assert.equal(calls.length,2);
  busy=false;
  await until(()=>calls.length>=4);
  assert.deepEqual(calls,['标签甲曲','时长甲源','标签乙曲','时长乙源']);
  await m.controlAutoPipeline('stop');
  await rest(120);
  assert.equal(calls.length,5);
  assert.equal(calls[4],'停止');
  assert.equal(m.getSnapshot().autoPipeline?.state,'stopped');
});

test('失败和取消不触发处理，部分成功保留失败提示，跳过不计完成',async t=>{
  const {scan,engine} = fixture(t);
  const calls:string[]=[];
  const m=engine({runSafeAutoRules:scope=>{
    calls.push(...scope!.tracks);
    return {appliedTotal:1,appliedRules:[],summary:'规则完成'};
  }});
  scan('失败','甲','failed');
  scan('取消','乙','cancelled');
  await until(()=>m.getSnapshot().autoPipeline?.state==='error');
  assert.equal(calls.length,0);
  scan('成功','甲');
  scan('又失败','乙','failed');
  await until(()=>calls.length===1 && m.getSnapshot().autoPipeline?.state==='error');
  assert.deepEqual(calls,['甲曲']);
  assert.equal(m.getSnapshot().autoPipeline?.completedStages,1);
  const pipeline = m.getSnapshot().autoPipeline!;
  assert.equal(pipeline.totalStages,7);
  assert.equal(pipeline.stages.filter(stage=>stage.state==='skipped').length,6);
  assert.match(pipeline.summary,/跳过 6 步/u);
  assert.match(pipeline.summary,/另有 1 个扫描未成功/u);
});

test('切换到新任务后，停止旧批次不得终止用户单独启动的任务',async t=>{
  const {engine} = fixture(t);
  let startedAt=0,stops=0;
  const m=engine({
    getDurationScanStatus:()=>({state:startedAt?'running':'idle',startedAt}),
    controlDurationScan:async action=>{
      if(action==='stop') stops++;
      else startedAt=1;
      return true;
    }
  });
  await m.controlAutoPipeline('start');
  await until(()=>startedAt===1);
  startedAt=2;
  await m.controlAutoPipeline('stop');
  assert.equal(stops,0);
});

test('增量规则读取同目录证据，跳过人工选择，保留全库视图和首选版本',async t=>{
  const {db,file,scan} = fixture(t);
  scan('增量','甲');
  scan('原版','乙');
  const dir = path.dirname(file);
  const store = new LibraryGovernanceStore(path.join(dir,'private.sqlite'));
  const service = new LibraryGovernanceService({collectionDbPath:file,store});
  try {
    db.exec(`CREATE TABLE local_catalog_assets(id PRIMARY KEY, root_id, relative, data);
      CREATE TABLE local_catalog_tracks(id PRIMARY KEY,asset_id,data);
      CREATE TABLE local_catalog_observations(track_id,data);
      CREATE TABLE local_catalog_overrides(track_id PRIMARY KEY,data);`);
    for (const root of ['甲','乙']) {
      const folder = path.join(dir,root);
      fs.mkdirSync(folder);
      db.prepare('UPDATE source_roots SET data=? WHERE id=?').run(json({authorized:true,path:folder}),root);
      db.prepare('INSERT INTO local_catalog_assets VALUES(?,?,?,?)').run(root+'源',root,'同名专辑/01.wav','{}');
      db.prepare('INSERT INTO local_catalog_tracks VALUES(?,?,?)').run(root+'曲',root+'源','{}');
      db.prepare('INSERT INTO local_catalog_observations VALUES(?,?)').run(root+'曲',json({fields:{title:'作品',artist:'歌手',album:'同名专辑',genres:['Rock']}}));
    }
    db.prepare('INSERT INTO local_catalog_overrides VALUES(?,?)').run('甲曲',json({fields:{title:{action:'set',value:'人工选择'}}}));
    const scope=await scanDelta(file,readScans(file,'本库').slice(0,1),()=>false);
    assert.ok(scope);
    const seen = t.mock.method(store,'getAllOverlays');
    const before = service.cachedPlayableCount();
    const result = service.runSafeAutoRules(scope);
    assert.equal(result.appliedTotal,0);
    assert.ok(seen.mock.calls.some(c => c.arguments[0]?.has('甲曲')));
    assert.ok(seen.mock.calls.every(c => !c.arguments[0]?.has('乙曲')));
    assert.equal(service.cachedPlayableCount(),before);
    assert.equal(store.getAllPrimaryEditions().size,0);
    assert.equal(service.startArtworkBatch({scope,localOnly:true,privateOnly:true}).totalAlbums,0);
    assert.equal(service.startLyricsBatch({scope,privateOnly:true}).totalTracks,0);
    assert.deepEqual(fs.readdirSync(path.join(dir,'甲')),[]);
    assert.deepEqual(fs.readdirSync(path.join(dir,'乙')),[]);
  } finally {await service.shutdown();store.close();}
});
