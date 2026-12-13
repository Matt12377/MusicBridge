import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createBridgeRuntime} from '../src/runtime.js';
import {createLocalFavoriteRepository} from '../src/favorites/repository.js';
import {StreamGateway} from '../src/stream/gateway.js';
import {RoonAudioInputAdapter} from '../src/roon/adapter.js';
import {ControlServer} from '../src/control/server.js';
import {attachCoreRuntimePort, type UtilityPort} from '../src/utility-main.js';

test('私有 IPC 按成员隔离网易云会话与独立今日私藏，登出不影响其他成员且不调用网易云推荐', {timeout:15000},async t=>{
  t.mock.method(StreamGateway.prototype,'start',async()=>undefined);
  t.mock.method(RoonAudioInputAdapter.prototype,'start',async()=>undefined);
  t.mock.method(ControlServer.prototype,'start',async()=>undefined);
  const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'mousa-family-session-'));
  const colPath=path.join(tmpDir,'collection.v1.sqlite');
  const col=new DatabaseSync(colPath);
  col.exec(`
    CREATE TABLE source_roots (id TEXT PRIMARY KEY, data TEXT);
    CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT, source_root_id TEXT, relative TEXT, sha256 TEXT, data TEXT);
    CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT, data TEXT);
    CREATE TABLE local_catalog_observations (track_id TEXT PRIMARY KEY, data TEXT);
    CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT);
  `);
  col.prepare('INSERT INTO source_roots VALUES (?, ?)').run('sr1', JSON.stringify({id:'sr1',path:'/nas/music',authorized:true}));
  for (let i=0;i<12;i+=1) {
    const aidA=`asset-a-${i}`, tidA=`track-a-${i}`;
    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run(aidA,'r1','sr1',`甲歌手/专辑A/甲曲目${i}.flac`,`ha${i}`,'{}');
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(tidA,aidA,'{"segment":null}');
    col.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run(tidA,JSON.stringify({fields:{title:`甲曲目${i}`,artist:'甲歌手',album:'甲专辑',year:'1995',durationMs:200000}}));
    const aidB=`asset-b-${i}`, tidB=`track-b-${i}`;
    col.prepare('INSERT INTO local_catalog_assets VALUES (?, ?, ?, ?, ?, ?)').run(aidB,'r1','sr1',`乙歌手/专辑B/乙曲目${i}.flac`,`hb${i}`,'{}');
    col.prepare('INSERT INTO local_catalog_tracks VALUES (?, ?, ?)').run(tidB,aidB,'{"segment":null}');
    col.prepare('INSERT INTO local_catalog_observations VALUES (?, ?)').run(tidB,JSON.stringify({fields:{title:`乙曲目${i}`,artist:'乙歌手',album:'乙专辑',year:'2005',durationMs:210000}}));
  }
  col.close();
  const root=createBridgeRuntime({favoriteRepository:createLocalFavoriteRepository(),env:{},
    collectionDbPath:colPath,
    roonSdk:{createApi:()=>assert.fail('不能连接真实设备')} as never});
  t.after(async()=>{await root.shutdown();fs.rmSync(tmpDir,{recursive:true,force:true});});
  type Reply={id:string;ok:boolean;result:unknown};
  const pending=new Map<string,(reply:Reply)=>void>();
  let send!: (event:{data:unknown})=>void;
  const port:UtilityPort={
    start(){}, on(_event,callback){send=callback},
    postMessage(value) { const msg=value as Reply; pending.get(msg.id)?.(msg); pending.delete(msg.id); }
  };
  await attachCoreRuntimePort(port,root);
  async function call(member:string,command:string,payload:unknown={},expectOk=true) {
    const id=randomUUID();
    const message={version:1,id,command,payload};
    const reply=await new Promise<Reply>(resolve=>{
      pending.set(id,resolve);
      send({data:member?{type:'family-route-v1',member,message}:message});
    });
    assert.equal(reply.ok,expectOk,command);
    return reply.result;
  }
  const a=randomUUID(),b=randomUUID();
  let neteaseRecCalls=0;
  // U1: 网易云由主账号登录并全家庭共享云端曲库，各成员无需重复登录也不会在切换时登出
  const sharedProvider = root.familyRuntime!(a).provider;
  assert.equal(sharedProvider, root.familyRuntime!(b).provider);
  t.mock.method(sharedProvider,'getPublicAccountProfile',async()=>({displayName:'家庭主账号'}));
  t.mock.method(sharedProvider,'getUserPlaylists',async()=>{neteaseRecCalls+=1;return [];});
  t.mock.method(sharedProvider,'getLikedTracks',async()=>{neteaseRecCalls+=1;return {items:[],limit:100,offset:0,total:0,hasMore:false};});
  t.mock.method(sharedProvider,'getSimilarTracks',async()=>{neteaseRecCalls+=1;return [];});
  t.mock.method(sharedProvider,'getSimilarPlaylists',async()=>{neteaseRecCalls+=1;return [];});
  t.mock.method(sharedProvider,'logout',async()=>undefined);
  await call('','auth.setCredential',{credential:randomUUID()});

  async function seedMember(id:string,name:string,prefix:string){
    await call(id,'mousaDaily35.heartsToggle',{
      sourceKind:'local',sourceEntityId:`track-${prefix}-0`,entityLevel:'track',liked:true,
      title:`${name}曲目0`,artists:[`${name}歌手`],album:`${name}专辑`,durationMs:200000,
    });
  }
  await Promise.all([seedMember(a,'甲','a'),seedMember(b,'乙','b')]);
  const [left,right,owner]=await Promise.all([a,b,''].map(id=>call(id,'account.getState')));
  assert.deepEqual(owner,{status:'ready',profile:{displayName:'家庭主账号'}});
  assert.deepEqual(left,owner,'切换成员后应保留家庭共享网易云云端曲库会话');
  assert.deepEqual(right,owner,'切换成员后应保留家庭共享网易云云端曲库会话');
  const issue=async(id:string,targetClient:string)=>await call(id,'mousaDaily35.getIssue',{timeZone:'Asia/Shanghai',targetClient}) as {
    issueId:string;accountDomain:string;items:unknown[]
  };
  const [mac,phone,second]=await Promise.all([issue(a,'desktop'),issue(a,'mobile'),issue(b,'mobile')]);
  assert.ok(mac.items.length>0 && phone.items.length>0 && second.items.length>0);
  assert.equal(mac.issueId,phone.issueId);
  assert.notEqual(mac.accountDomain,second.accountDomain);
  assert.notEqual(mac.issueId,second.issueId);
  assert.equal(neteaseRecCalls,0,'今日私藏绝不应触发网易云红心或推荐接口');
  // 成员各自红心严格隔离
  const [heartsA,heartsB]=await Promise.all([call(a,'mousaDaily35.heartsList',{}),call(b,'mousaDaily35.heartsList',{})]) as [{items:unknown[]},{items:unknown[]}];
  assert.doesNotMatch(JSON.stringify(heartsB.items),/甲曲目/);
  assert.doesNotMatch(JSON.stringify(heartsA.items),/乙曲目/);
  // 非主账号禁止误退出家庭共用网易云账号
  await call(a,'auth.logout',{},false);
  assert.equal(sharedProvider.configured,true,'非主账号不得误退出家庭共享网易云会话');
  // 即使主账号登出网易云，成员甲的私人红心与今日私藏也保持完全不变
  await call('','auth.logout');
  assert.equal(sharedProvider.configured,false);
  const afterLogout=await issue(a,'mobile');
  assert.equal(afterLogout.issueId,mac.issueId);
});
