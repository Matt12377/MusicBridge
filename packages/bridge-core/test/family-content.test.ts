import assert from 'node:assert/strict';
import test, {after} from 'node:test';
import {randomBytes,randomUUID} from 'node:crypto';
import {MOBILE_OPERATION_TABLE,type MobileRequestMap} from '@music-bridge/contracts';
import type {MobileContentCoreRequest} from '../src/mobile/content-rpc.js';
import type {MobileContentScope, MobileContentOperation} from '../src/mobile/content-types.js';
import {captureMobileContentRequest} from '../src/mobile/content-protocol.js';
import {createBridgeRuntime, type CoreRuntime} from '../src/runtime.js';
import {createLocalFavoriteRepository} from '../src/favorites/repository.js';
import {StreamGateway} from '../src/stream/gateway.js';
import {RoonAudioInputAdapter} from '../src/roon/adapter.js';
import {ControlServer} from '../src/control/server.js';
import {makeContentRuntimeOwnerFixture,selected} from './mbm004/content-owner-fixture.js';
import {closeRustMediaWorkerPool} from '../src/library/rust-media-worker.js';

after(async()=>{
  await closeRustMediaWorkerPool();
  const compiled=await import(new URL('../dist/library/rust-media-worker.js',import.meta.url).href) as {closeRustMediaWorkerPool():Promise<void>};
  await compiled.closeRustMediaWorkerPool();
});
test('同一 SQLite 曲库中成员跨设备同步专辑收藏、歌单，主账号和另一成员相互不可见',async t=>{
  t.mock.method(StreamGateway.prototype,'start',async()=>undefined);
  t.mock.method(RoonAudioInputAdapter.prototype,'start',async()=>undefined);
  t.mock.method(ControlServer.prototype,'start',async()=>undefined);
  const owner=await makeContentRuntimeOwnerFixture(t);
  const root=createBridgeRuntime({datasetOwnerEndpoint:owner.ownerEndpoint,favoriteRepository:createLocalFavoriteRepository(),env:{},
    roonSdk:{createApi:()=>assert.fail('不能连接真实设备')} as never});
  await root.start();
  const base=()=>({type:'mobile-content-core-request' as const,id:randomUUID()});
  const signal=()=>new AbortController().signal;
  try {
    const initialized=await root.mobileContentRpc!({...base(),action:'initialize',serverId:owner.serverId,datasetId:owner.datasetId,key:new Uint8Array(randomBytes(32))},signal());
    assert.ok('ok' in initialized && initialized.ok);
    async function phone(rt:CoreRuntime,id:string) {
      const rpc=(call:MobileContentCoreRequest)=>rt.mobileContentRpc!(call,signal());
      async function scope(deviceId = 'runtime.device.1', accessGeneration = 1, deviceEpoch = 1): Promise<Readonly<MobileContentScope>> {
        const response = await rpc({ ...base(), action: 'scope', principal: { serverId: owner.serverId, datasetId: owner.datasetId,
          deviceId, deviceEpoch, accessGeneration } });
        assert.ok('kind' in response && response.kind === 'scope'); return response.scope;
      }
      async function dispatch<O extends MobileContentOperation>(operation: O, ownScope: Readonly<MobileContentScope>, input: {
        pathParameters?: Record<string,string>; query?: Record<string,string|number>; body?: unknown; key?: string;
      } = {}, send = true) {
        const pathParameters = input.pathParameters ?? {}; let target: string = MOBILE_OPERATION_TABLE[operation].path;
        for (const [name,value] of Object.entries(pathParameters)) target = target.replace(`{${name}}`, encodeURIComponent(value));
        const request = captureMobileContentRequest(operation, { path: target, pathParameters, query: input.query ?? {}, body: input.body ?? null,
          ...(input.key ? { idempotencyKey: input.key } : {}) });
        const response = await rpc({ ...base(), action: 'dispatch', operation, scope: ownScope,
          request: request as MobileRequestMap[MobileContentOperation] });
        assert.ok('kind' in response && response.kind === 'snapshot', `原 ${operation} 必须产生真实组合快照。${'kind' in response && response.kind === 'error' ? ` ${response.status}/${response.code}` : ''}`);
        if (send) { const check = await rpc({ ...base(), action: 'revalidate', snapshotId: response.snapshotId, scope: ownScope });
          assert.ok('kind' in check && check.kind === 'validated'); }
        return response;
      }
    
      const own=await scope(id);
      return {
        domain:own.accountDomain,
        async list() {return (await dispatch('listPersonalPlaylists',own)).reply.body as {collectionRevision:string;items:unknown[]}},
        async favorite() {return (await dispatch('getFavoriteAlbumState',own,{pathParameters:{albumId:owner.track.albumId},query:{source:'local'}})).reply.body as {favoritesRevision:string;favorite:{albumFavorite:boolean}|null}},
        async add(){
          const list=await this.list(), favorite=await this.favorite();
          await dispatch('setAlbumFavorite',own,{pathParameters:{albumId:owner.track.albumId},key:randomUUID(),body:{source:'local',isFavorite:true,accountDomain:own.accountDomain,expectedRevision:favorite.favoritesRevision}});
          await dispatch('createPersonalPlaylist',own,{key:randomUUID(),body:{accountDomain:own.accountDomain,expectedCollectionRevision:list.collectionRevision,
            draft:{title:'独立歌单',description:'',icon:'music.note'},initialTrack:selected(owner.track)}});
        },
      };
    }
    const id=randomUUID(), a=root.familyRuntime!(id).runtime, b=root.familyRuntime!(randomUUID()).runtime;
    const [main,mac,ios,other]=await Promise.all([phone(root,'Duo'),phone(a,'desktop-mac-'+id),phone(a,'iPhone'),phone(b,'iPad')]);
    assert.notEqual(main.domain,ios.domain);
    assert.equal(mac.domain,ios.domain);
    await mac.add();
    assert.equal((await ios.favorite()).favorite?.albumFavorite,true);
    assert.equal((await ios.list()).items.length,1);
    for(const user of [main,other]){
      assert.equal((await user.favorite()).favorite,null);
      assert.equal((await user.list()).items.length,0);
    }
    await main.add();
    assert.equal((await ios.list()).items.length,1);
    assert.equal((await other.list()).items.length,0);
  } finally { await root.shutdown(); }
});
