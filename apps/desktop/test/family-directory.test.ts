import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { FamilyDirectory, familyEnvelope, listener, routedMember } from '../src/main/family-directory.js'
import { createMobileDaily35Backend, isMobileDaily35Request } from '../src/main/mobile-daily35-backend.js'

function directory() { return mkdtempSync(join(tmpdir(),'family-directory-')) }
function device(id:string, epoch=1) {
  return {deviceId:id,deviceName:'手机'+id,deviceEpoch:epoch,revoked:false}
}

test('存量设备只迁移一次，新增、撤销和换代不能继承旧授权', () => {
  const path=directory(), family=new FamilyDirectory(path)
  family.inventory([device('Duo',5),{...device('旧设备'),revoked:true}])
  assert.equal(family.lookup('Duo',5),'owner')
  assert.equal(family.lookup('旧设备',1),undefined)
  const a=family.add('小宁')
  assert.throws(()=>family.add(' 小宁 '))
  assert.throws(()=>family.add(' '))
  assert.throws(()=>family.select('不存在'))
  family.inventory([device('Duo',5),device('B')])
  assert.equal(family.lookup('B',1),undefined)
  assert.throws(()=>family.bind('B',2,a.id))
  family.bind('B',1,a.id)
  assert.throws(()=>family.bind('B',1,'owner'))
  family.select(a.id)
  assert.equal(routedMember(family,device('desktop-mac-'+a.id)),a.id)
  assert.equal(routedMember(family,device('Duo',5)),'owner')
  const restart=new FamilyDirectory(path)
  restart.inventory([device('Duo',5),device('B')])
  assert.equal(restart.lookup('B',1),a.id)
  restart.inventory([device('B',2)])
  assert.equal(restart.lookup('B',1),undefined)
  assert.equal(restart.cleanupMember('B',1),a.id)
  assert.equal(restart.lookup('B',2),undefined)
  assert.equal(restart.lookup('Duo',5),undefined)
  const file=join(path,'family-members.v1.json')
  assert.equal(readFileSync(file,'utf8').includes('手机B'),false)
  renameSync(file,file+'.bak')
  assert.throws(()=>new FamilyDirectory(path))
})

test('两台手机并发请求按已认证的配对分流，成员查询不会泄露其他成员', async () => {
  const family=new FamilyDirectory(directory())
  family.inventory([device('A')])
  family.inventory([device('A'),device('B'),device('C')])
  const user=family.add('新成员')
  family.bind('B',1,user.id)
  const backend=createMobileDaily35Backend({
    family, assertCurrent(){},
    auth:{async authenticate(id:string){return {...device(id),datasetId:'曲库'} as never},async assertCurrent(){}},
    port:{
      async memberAccount() {await new Promise(resolve=>setImmediate(resolve)); return listener.getStore()===user.id},
      async listHearts(){ await new Promise(resolve=>setImmediate(resolve));return {scope:listener.getStore()} as never },
      async toggleHeart(){throw new Error()}, async getIssue(){throw new Error()},
      async submitFeedback(){throw new Error()},async getProfileSummary(){throw new Error()},
    }
  })
  async function request(id:string,action='member') {
    const path='/mobile/v1/mousa/'+action
    assert.ok(isMobileDaily35Request('GET',path))
    const reply=await backend.dispatch({method:'GET',path,query:[],headers:[],body:new Uint8Array(),accessToken:id,signal:new AbortController().signal})
    await reply.beforeSend?.()
    return JSON.parse(new TextDecoder().decode(reply.body))
  }
  const [a,b,c,x,y]=await Promise.all([request('A'),request('B'),request('C'),request('A','hearts'),request('B','hearts')])
  assert.equal(a.name,'主账号')
  assert.equal(a.linked,false)
  assert.equal(b.linked,true)
  assert.equal(b.name,user.name)
  assert.notEqual(a.scope,b.scope)
  assert.equal(JSON.stringify(b).includes(user.id),false)
  assert.deepEqual(c,{bound:false})
  assert.equal(x.scope,'owner')
  assert.equal(y.scope,user.id)
  await assert.rejects(request('C','hearts'),{status:403})
  assert.equal(familyEnvelope('原有请求'),'原有请求')
  assert.deepEqual(listener.run(user.id,()=>familyEnvelope('新请求')),{type:'family-route-v1',member:user.id,message:'新请求'})
})

import { randomBytes, randomUUID } from 'node:crypto'
import { createMobileAuthService } from '../../../packages/bridge-core/src/mobile/auth-service.js'
import { createMobileAuthCrypto } from '../../../packages/bridge-core/src/mobile/auth-crypto.js'
import type { MobileAuthPersistence, MobileSealedState } from '../../../packages/bridge-core/src/mobile/types.js'

test('升级沿用加密配对，原凭据直接通过认证，绑定和成员切换不重写配对',async t=>{
  const key=randomBytes(32), datasetId='dataset.family.synthetic'
  let stored: MobileSealedState={kind:'missing',datasetId,revision:0}
  const persistence: MobileAuthPersistence={
    async load(){return structuredClone(stored)},
    async save(request){
      assert.equal(request.expectedRevision,stored.revision)
      stored={kind:'sealed',datasetId,revision:request.expectedRevision+1,commitId:request.commitId,sealed:new Uint8Array(request.sealed)}
      return {kind:'saved',datasetId,revision:stored.revision,commitId:stored.commitId}
    },
  }
  const start=(family?:FamilyDirectory)=>createMobileAuthService({
    persistence,crypto:createMobileAuthCrypto(key),serverId:'server.family.synthetic',datasetId,
    displayName:'家庭测试',environment:'development',
    ...(family?{onPairedDevices:family.inventory.bind(family)}:{}),
  })
  const pair=async(service:ReturnType<typeof start>,installationId:string)=>{
    const permit=await service.issuePairing()
    return service.claim({pairingSecret:permit.pairingSecret,installationId,deviceName:'测试设备'},randomUUID())
  }
  const first=start()
  const duo=await pair(first,'installation.duo')
  await first.close()
  const path=directory(),family=new FamilyDirectory(path),second=start(family)
  t.after(async()=>{await second.close();key.fill(0)})
  const revision=stored.revision
  await second.devices()
  const original=await second.authenticate(duo.accessToken)
  assert.equal(family.lookup(original.deviceId,original.deviceEpoch),'owner')
  assert.equal(stored.revision,revision)
  const next=await pair(second,'installation.new')
  const phone=await second.authenticate(next.accessToken)
  assert.equal(family.lookup(phone.deviceId,phone.deviceEpoch),undefined)
  const afterPair=stored.revision
  const id=family.add('新成员').id
  family.bind(phone.deviceId,phone.deviceEpoch,id)
  family.select(id)
  assert.equal(routedMember(family,await second.authenticate(duo.accessToken)),'owner')
  assert.equal(routedMember(family,await second.authenticate(next.accessToken)),id)
  assert.equal(stored.revision,afterPair)
  await second.revokeDevice(phone.deviceId)
  assert.equal(family.lookup(phone.deviceId,phone.deviceEpoch),undefined)
  await assert.rejects(second.authenticate(next.accessToken))
  const pairedAgain=await second.authenticate((await pair(second,'installation.new')).accessToken)
  assert.equal(routedMember(family,pairedAgain),undefined)
})

test('改名只修改显示名，设备备注与配对代次隔离，拒绝过期转交',()=>{
  const path=directory(), family=new FamilyDirectory(path)
  const phone={...device('A',3),deviceName:'iPhone'}
  family.inventory([phone,device('B')])
  const other=family.add('小白')
  family.rename('owner','听众')
  family.rename(other.id,'Matt')
  assert.equal(family.member(other.id).name,'Matt')
  assert.throws(()=>family.rename('owner','  mAtt '))
  assert.throws(()=>family.rename(other.id,'\u202E名字'))
  family.alias('A',3,0,'我的手机')
  assert.throws(()=>family.transfer('A',3,0,'owner',other.id))
  assert.throws(()=>family.transfer('A',3,1,other.id,'owner'))
  assert.throws(()=>family.transfer('A',4,1,'owner',other.id))
  family.select(other.id)
  assert.throws(()=>family.rename('owner','更改'))
  assert.throws(()=>family.alias('A',3,1,'改名'))
  assert.throws(()=>family.transfer('A',3,1,'owner',other.id))
  const restarted=new FamilyDirectory(path)
  restarted.inventory([phone,device('B')])
  const first=restarted.snapshot().devices[0]!
  assert.equal(first.name,'我的手机')
  assert.equal(first.member,'owner')
  assert.equal(restarted.member('owner').name,'听众')
  restarted.inventory([device('A',4),device('B')])
  assert.equal(restarted.snapshot().devices[0]!.alias,'')
  assert.equal(restarted.lookup('A',4),undefined)
})

test('设备转交不沿用旧会话，过期回包、旧客户端和其它设备均不能解开新成员资料',async()=>{
  const path=directory()
  let family=new FamilyDirectory(path)
  family.inventory([device('A'),device('B')])
  const target=family.add('新成员')
  const backend=()=>createMobileDaily35Backend({
    family,assertCurrent(){},
    auth:{async authenticate(id:string){return {...device(id),datasetId:'库'} as never},async assertCurrent(){}},
    port:{async listHearts(){return {who:listener.getStore()} as never},
      async toggleHeart(){throw Error()},async getIssue(){throw Error()},async submitFeedback(){throw Error()},async getProfileSummary(){throw Error()}}
  })
  const request=(id:string,route='member',body?:object)=>backend().dispatch({
    method:body?'POST':'GET',path:'/mobile/v1/mousa/'+route,accessToken:id,headers:[],
    query:route==='member'?[['model','iPhone18,4'],['version','7.2.1'],['build','180']]:[],
    body:body?new TextEncoder().encode(JSON.stringify(body)):new Uint8Array(),signal:new AbortController().signal
  })
  async function read(id:string,route='member',body?:object) {
    const r=await request(id,route,body)
    await r.beforeSend?.()
    return JSON.parse(new TextDecoder().decode(r.body))
  }
  const stale=await request('A','hearts')
  family.transfer('A',1,0,'owner',target.id)
  await assert.rejects(stale.beforeSend!(),{status:409})
  assert.equal(routedMember(family,device('A')),undefined)
  assert.equal(family.lookup('B',1),'owner')
  family=new FamilyDirectory(path)
  family.inventory([device('A'),device('B')])
  assert.equal(family.snapshot().devices[0]?.member,target.id)
  await assert.rejects(read('A','hearts'),{status:403})
  const first=await read('A')
  assert.ok(first.handoff)
  assert.equal(first.linked,undefined)
  assert.equal(JSON.stringify(family.snapshot()).includes(first.handoff),false)
  await assert.rejects(read('B','member',{handoff:first.handoff}),{status:409})
  await assert.rejects(read('A','member',{handoff:first.handoff,member:'owner'}),{status:400})
  family.transfer('A',1,1,target.id,'owner')
  family.transfer('A',1,2,'owner',target.id)
  await assert.rejects(read('A','member',{handoff:first.handoff}),{status:409})
  const pending=await read('A')
  assert.equal(isMobileDaily35Request('POST','/mobile/v1/mousa/member'),true)
  const confirmed=await read('A','member',{handoff:pending.handoff})
  assert.equal(confirmed.handoff,undefined)
  assert.equal(confirmed.scope,pending.scope)
  assert.equal(confirmed.primary,false)
  assert.equal((await read('A','hearts')).who,target.id)
  assert.equal((await read('B','hearts')).who,'owner')
  assert.equal(family.snapshot().devices[0]?.name,'iPhone Air')
  assert.equal(family.snapshot().devices[0]?.version,'7.2.1')
  await assert.rejects(read('A','member',{handoff:pending.handoff}),{status:409})
  assert.equal(new FamilyDirectory(path).lookup('A',1),target.id)
})

test('已迁移哨兵存在时拒绝 migrated=false 篡改，转交保留前成员用于流清理路由', () => {
  const dir = directory()
  const family = new FamilyDirectory(dir)
  family.inventory([device('A', 1)])
  const memberB = family.add('成员乙')
  family.transfer('A', 1, 0, 'owner', memberB.id)
  assert.equal(family.lookup('A', 1), undefined)
  assert.equal(family.cleanupMember('A', 1), 'owner')

  const file = join(dir, 'family-members.v1.json')
  const tampered = JSON.parse(readFileSync(file, 'utf8'))
  tampered.migrated = false
  writeFileSync(file, JSON.stringify(tampered))
  assert.throws(() => new FamilyDirectory(dir))
})
