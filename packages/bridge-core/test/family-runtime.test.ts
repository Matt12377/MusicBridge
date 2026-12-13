import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createLocalFavoriteRepository } from '../src/favorites/repository.js';
import { createBridgeRuntime } from '../src/runtime.js';

test('家庭成员独立拥有授权、收藏、红心及推荐反馈，复用同一家庭曲库', async t => {
  const root = createBridgeRuntime({ favoriteRepository:createLocalFavoriteRepository(), env:{},
    roonSdk:{ createApi:()=>assert.fail('不能连接真实设备') } as never });
  t.after(async () => { await root.shutdown(); });
  const id = randomUUID();
  const a = root.familyRuntime!(id);
  const b = root.familyRuntime!(randomUUID());
  assert.equal(root.familyRuntime!(id).runtime, a.runtime);
  assert.throws(() => root.familyRuntime!('../owner'));
  // U1: 家庭成员共用主账号的网易云云端曲库与家庭曲库，同时严格隔离个人收藏、红心与今日私藏
  assert.equal(a.provider, b.provider);
  assert.equal(a.runtime.libraryGovernance,root.libraryGovernance);
  const track={kind:'track',title:'家庭测试',artist:'甲',version:'台湾首版'} as const;
  await a.runtime.setFavorite(track,true);
  assert.equal((await a.runtime.checkFavorite(track)).favorite,true);
  assert.equal((await b.runtime.checkFavorite(track)).favorite,false);
  assert.equal((await root.checkFavorite(track)).favorite,false);
  // 7.3.0: Roon/本地收藏不再自动镜像到 Mousa 私人红心账本；必须通过 Mousa 红心显式写入
  const beforeHeart = await a.runtime.mousaDaily35!.listHearts({autoSync:false});
  assert.equal(beforeHeart.total,0);
  await a.runtime.mousaDaily35!.toggleHeart({sourceKind:'local',sourceEntityId:'family-one',entityLevel:'track',liked:true,title:'家庭测试',artists:['甲'],version:'台湾首版'});
  const [first, second] = await Promise.all([a,b].map(v => v.runtime.mousaDaily35!.listHearts({autoSync:false})));
  assert.equal(first!.total,1);
  assert.equal(second!.total,0);
  assert.notEqual(first!.accountDomain,second!.accountDomain);
  await b.runtime.mousaDaily35!.toggleHeart({sourceKind:'local',sourceEntityId:'family-two',entityLevel:'track',liked:true,title:'第二首',artists:['乙']});
  assert.deepEqual((await a.runtime.mousaDaily35!.listHearts({autoSync:false})).items.map(row=>row.recording.title),['家庭测试']);
  assert.deepEqual((await b.runtime.mousaDaily35!.listHearts({autoSync:false})).items.map(row=>row.recording.title),['第二首']);
  assert.equal((await root.mousaDaily35!.listHearts({autoSync:false})).total,0);
});
