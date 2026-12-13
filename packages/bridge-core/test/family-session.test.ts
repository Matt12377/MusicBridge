import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createBridgeRuntime} from '../src/runtime.js';
import {createLocalFavoriteRepository} from '../src/favorites/repository.js';
import {StreamGateway} from '../src/stream/gateway.js';
import {RoonAudioInputAdapter} from '../src/roon/adapter.js';
import {ControlServer} from '../src/control/server.js';
import {attachCoreRuntimePort, type UtilityPort} from '../src/utility-main.js';

test('私有 IPC 按成员选择网易云会话与今日私藏，退出不清除其他成员', {timeout:15000},async t=>{
  t.mock.method(StreamGateway.prototype,'start',async()=>undefined);
  t.mock.method(RoonAudioInputAdapter.prototype,'start',async()=>undefined);
  t.mock.method(ControlServer.prototype,'start',async()=>undefined);
  const root=createBridgeRuntime({favoriteRepository:createLocalFavoriteRepository(),env:{},
    roonSdk:{createApi:()=>assert.fail('不能连接真实设备')} as never});
  t.after(async()=>root.shutdown());
  type Reply={id:string;ok:boolean;result:unknown};
  const pending=new Map<string,(reply:Reply)=>void>();
  let send!: (event:{data:unknown})=>void;
  const port:UtilityPort={
    start(){}, on(_event,callback){send=callback},
    postMessage(value) { const msg=value as Reply; pending.get(msg.id)?.(msg); pending.delete(msg.id); }
  };
  await attachCoreRuntimePort(port,root);
  async function call(member:string,command:string,payload:unknown={}) {
    const id=randomUUID();
    const message={version:1,id,command,payload};
    const reply=await new Promise<Reply>(resolve=>{
      pending.set(id,resolve);
      send({data:member?{type:'family-route-v1',member,message}:message});
    });
    assert.equal(reply.ok,true,command);
    return reply.result;
  }
  const a=randomUUID(),b=randomUUID();
  async function login(id:string,name:string,offset:number){
    const {provider}=root.familyRuntime!(id);
    const make=(index:number)=>({id:String(offset+index),title:name+'曲目'+index,artists:[name+'歌手'+index],album:'家庭测试',durationMs:190000});
    t.mock.method(provider,'getPublicAccountProfile',async()=>({displayName:name}));
    t.mock.method(provider,'getUserPlaylists',async()=>[]);
    t.mock.method(provider,'getLikedTracks',async()=>({items:[make(0)],limit:100,offset:0,total:1,hasMore:false}));
    t.mock.method(provider,'getSimilarTracks',async()=>Array.from({length:15},(_,i)=>make(i+1)));
    t.mock.method(provider,'getSimilarPlaylists',async()=>[]);
    t.mock.method(provider,'searchArtists',async()=>({items:[],limit:2,offset:0,total:0,hasMore:false}));
    t.mock.method(provider,'logout',async()=>undefined);
    await call(id,'auth.setCredential',{credential:randomUUID()});
  }
  await Promise.all([login(a,'甲',2000),login(b,'乙',3000)]);
  const [left,right,owner]=await Promise.all([a,b,''].map(id=>call(id,'account.getState')));
  assert.deepEqual(left,{status:'ready',profile:{displayName:'甲'}});
  assert.deepEqual(right,{status:'ready',profile:{displayName:'乙'}});
  assert.equal((owner as {status:string}).status,'missing');
  const issue=async(id:string,targetClient:string)=>await call(id,'mousaDaily35.getIssue',{timeZone:'Asia/Shanghai',targetClient}) as {
    issueId:string;accountDomain:string;items:unknown[]
  };
  const [mac,phone,second]=await Promise.all([issue(a,'desktop'),issue(a,'mobile'),issue(b,'mobile')]);
  assert.ok(mac.items.length>0 && phone.items.length>0 && second.items.length>0);
  assert.equal(mac.issueId,phone.issueId);
  assert.notEqual(mac.accountDomain,second.accountDomain);
  assert.notEqual(mac.issueId,second.issueId);
  assert.doesNotMatch(JSON.stringify(second.items),/甲曲目/);
  assert.doesNotMatch(JSON.stringify(phone.items),/乙曲目/);
  await call(a,'auth.logout');
  assert.equal(root.familyRuntime!(a).provider.configured,false);
  assert.equal(root.familyRuntime!(b).provider.configured,true);
  assert.deepEqual(await call(b,'account.getState'),right);
});
