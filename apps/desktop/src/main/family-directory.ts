import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

export const owner = 'owner'
export const listener = new AsyncLocalStorage<string>()
type Member = { id: string; name: string }
type Paired = { deviceId: string; deviceEpoch: number; deviceName: string; revoked: boolean }
export type FamilyClientKind = 'ios' | 'mousa_one'
type Binding = {
  device: string; epoch: number; member: string
  alias?: string; model?: string; version?: string; build?: string; lastSeen?: number
  revision?: number; handoff?: string; clientKind?: FamilyClientKind
}
const appleModelFormat = /^(?:iPhone|iPad|iPod)\d{1,3},\d{1,3}$/
const genericModelFormat = /^[A-Za-z0-9][A-Za-z0-9._/\- ,]{1,63}$/
const oneModelHint = /(?:NW-ZX\d+|MousaOne|Sony\/NW-)/i
const versionFormat = /^\d{1,4}(?:\.\d{1,4}){1,3}$/
const buildFormat = /^\d{1,9}$/
function validModel(value: unknown): value is string {
  return typeof value === 'string' && !/[\p{Cc}\p{Cf}]/u.test(value)
    && (appleModelFormat.test(value) || genericModelFormat.test(value))
}
function validClientKind(value: unknown): value is FamilyClientKind {
  return value === 'ios' || value === 'mousa_one'
}
function inferClientKind(b: Pick<Binding, 'clientKind' | 'model'> | undefined): 'mousa_one' | 'ios' | 'unknown' {
  if (!b) return 'unknown'
  if (b.clientKind) return b.clientKind
  if (b.model && appleModelFormat.test(b.model)) return 'ios'
  if (b.model && oneModelHint.test(b.model)) return 'mousa_one'
  return 'unknown'
}
function validMetadata(b: Binding) {
  return (b.alias === undefined || b.alias === nameOf(b.alias))
    && (b.model === undefined || validModel(b.model))
    && (b.clientKind === undefined || validClientKind(b.clientKind))
    && (b.version === undefined || typeof b.version === 'string' && versionFormat.test(b.version))
    && (b.build === undefined || typeof b.build === 'string' && buildFormat.test(b.build))
    && (b.lastSeen === undefined || Number.isSafeInteger(b.lastSeen) && b.lastSeen >= 0)
    && (b.revision === undefined || Number.isSafeInteger(b.revision) && b.revision >= 0)
    && (b.handoff === undefined || typeof b.handoff === 'string' && /^[a-f0-9-]{36}$/.test(b.handoff))
}
function labelOf(b: Binding|undefined, fallback: string) {
  return b?.alias ?? (b?.model === 'iPhone18,4' ? 'iPhone Air' : b?.model ?? fallback)
}
type Directory = { version: 1; members: Member[]; bindings: Binding[]; migrated: boolean }
const invalid = (): never => { throw new Error('家庭成员或设备授权无效，请在 Mac 上核对。') }
function nameOf(input: unknown) {
  if (typeof input !== 'string' || !input.trim() || input.length > 32 || /[\p{Cc}\p{Cf}]/u.test(input)) return invalid()
  return input.trim().normalize('NFC')
}

// 仅持久化成员与已授权设备的对应关系，配对材料仍由原 Owner 保管。
export class FamilyDirectory {
  private data: Directory
  private file: string
  private live: Paired[] = []
  private seen = new Map<string,number>()
  private active = owner
  private retired: Binding[] = []
  constructor(directory: string) {
    this.file = path.join(directory,'family-members.v1.json')
    if (!existsSync(this.file) && existsSync(this.file+'.migrated')) invalid()
    this.data = existsSync(this.file) ? JSON.parse(readFileSync(this.file,'utf8')) as Directory
      : {version:1, members:[{id:owner,name:'主账号'}], bindings:[], migrated:false}
    const d = this.data
    if (d.version !== 1 || typeof d.migrated !== 'boolean' || (existsSync(this.file+'.migrated') && d.migrated !== true)
      || !Array.isArray(d.members) || !Array.isArray(d.bindings)
      || d.members[0]?.id !== owner || d.members.length > 16 || new Set(d.members.map(m=>m.id)).size !== d.members.length
      || d.members.some(m => m.name !== nameOf(m.name) || (m.id !== owner && !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(m.id)))
      || new Set(d.bindings.map(b=>b.device)).size !== d.bindings.length
      || d.bindings.some(b=> !d.members.some(m=>m.id===b.member) || !Number.isSafeInteger(b.epoch) || b.epoch<1 || typeof b.device!=='string' || !validMetadata(b))) invalid()
  }
  private commit(next: Directory) {
    const temp = this.file+'.'+randomUUID()
    writeFileSync(temp, JSON.stringify(next), {flag:'wx',mode:0o600})
    renameSync(temp,this.file)
    this.data = next
  }
  get current() { return this.active }
  member(id: unknown) { return this.data.members.find(v=>v.id===id) ?? invalid() }
  rename(id: unknown, value: unknown) {
    const m = this.member(id)
    const name = nameOf(value)
    if (this.current !== owner || this.data.members.some(other => other.id !== m.id &&
      other.name.normalize('NFKC').toLowerCase() === name.normalize('NFKC').toLowerCase())) return invalid()
    this.commit({...this.data, members:this.data.members.map(item=>item === m ? {...m,name} : item)})
  }
  add(value: unknown) {
    const name = nameOf(value)
    if (this.current !== owner || this.data.members.length >= 16 || this.data.members.some(m=>m.name.normalize('NFKC').toLowerCase()===name.normalize('NFKC').toLowerCase())) return invalid()
    const member = {id:randomUUID(),name}
    this.commit({...this.data, members:[...this.data.members,member]})
    return member
  }
  select(id: unknown) { this.active = this.member(id).id }
  // 首次只认可旧配对快照。新配对和原设备重新配对均须重新分配，绝不默认获得主账号。
  inventory(devices: readonly Paired[]) {
    const live = devices.filter(d=>!d.revoked).map(({deviceId,deviceName,deviceEpoch})=>({deviceId,deviceName,deviceEpoch,revoked:false}))
    const bindings = this.data.migrated
      ? this.data.bindings.filter(b=>live.some(d=>d.deviceId===b.device && d.deviceEpoch===b.epoch))
      : live.map(d=>({device:d.deviceId,epoch:d.deviceEpoch,member:owner}))
    if (!this.data.migrated || bindings.length!==this.data.bindings.length) {
      const removed = this.data.bindings.filter(b=>!bindings.includes(b))
      this.commit({...this.data,migrated:true,bindings})
      // 撤销通知异步到达，只为释放原成员的流保留旧映射，不用于个人数据查询。
      this.retired = [...this.retired,...removed].slice(-64)
    }
    if (!existsSync(this.file+'.migrated')) writeFileSync(this.file+'.migrated','1',{mode:0o600,flag:'wx'})
    this.live = live
  }
  private binding(device: string, epoch: number) {
    return this.data.bindings.find(b=>b.device===device && b.epoch===epoch)
  }
  lookup(device: string, epoch: number) {
    const b = this.binding(device,epoch)
    return b?.handoff ? undefined : b?.member
  }
  private replace(original: Binding, next: Binding) {
    if (!this.data.bindings.includes(original) || !validMetadata(next)) return invalid()
    this.commit({...this.data,bindings:this.data.bindings.map(b=>b===original ? next : b)})
  }
  private editable(device: unknown, epoch: unknown, revision: unknown) {
    const b=this.data.bindings.find(v=>v.device===device && v.epoch===epoch)
    if (this.current!==owner || !b || (b.revision ?? 0)!==revision ||
      !this.live.some(v=>v.deviceId===device && v.deviceEpoch===epoch)) return invalid()
    return b
  }
  alias(device: unknown, epoch: unknown, revision: unknown, value: unknown) {
    const b=this.editable(device,epoch,revision)
    const next={...b,revision:(b.revision ?? 0)+1}
    if (value==='') delete next.alias
    else next.alias=nameOf(value)
    this.replace(b,next)
  }
  // 仅在手机服务完成排空后调用。新的收件人不继承上一位的授权或进行中的操作。
  transfer(device: unknown, epoch: unknown, revision: unknown, previous: unknown, target: unknown) {
    const b=this.editable(device,epoch,revision)
    const member=this.member(target).id
    if (previous!==b.member || b.member===member) return invalid()
    this.replace(b,{...b,member,revision:(b.revision ?? 0)+1,handoff:randomUUID()})
    this.retired = [...this.retired, b].slice(-64)
  }
  confirm(device: string, epoch: number, ticket: unknown) {
    const b=this.binding(device,epoch)
    if (!b?.handoff || b.handoff!==ticket) return invalid()
    const next={...b}
    delete next.handoff
    this.replace(b,next)
  }
  hasLiveDevice(device: string, epoch: number) {
    return this.live.some(x=>x.deviceId===device && x.deviceEpoch===epoch)
  }
  status(device: string, epoch: number) {
    const b=this.binding(device,epoch)
    const d=this.live.find(x=>x.deviceId===device && x.deviceEpoch===epoch)
    if (!b || !d) return undefined
    return {member:b.member, handoff:b.handoff, label:labelOf(b,d.deviceName)+' · '+device.slice(-5)}
  }
  contact(device: string, epoch: number, metadata?: ReadonlyMap<string,string>) {
    const b=this.binding(device,epoch)
    if (!b) return
    const now=Date.now()
    this.seen.set(device+':'+epoch,now)
    if (!metadata) return
    const model=metadata.get('model'), version=metadata.get('version'), build=metadata.get('build'), clientKind=metadata.get('clientKind')
    const next={...b,lastSeen:now}
    if (model && validModel(model)) next.model=model
    if (validClientKind(clientKind)) next.clientKind=clientKind
    else if (!next.clientKind && next.model && oneModelHint.test(next.model)) next.clientKind='mousa_one'
    else if (!next.clientKind && next.model && appleModelFormat.test(next.model)) next.clientKind='ios'
    if (version && versionFormat.test(version) && build && buildFormat.test(build)) {
      next.version=version
      next.build=build
    }
    if (now-(b.lastSeen ?? 0)>60_000 || b.model!==next.model || b.clientKind!==next.clientKind || b.version!==next.version || b.build!==next.build)
      this.replace(b,next)
  }
  deviceType(device: string, epoch: number): 'mousa_one' | 'ios' | 'unknown' {
    return inferClientKind(this.binding(device, epoch))
  }
  devicesForMember(memberId: string): Array<{ deviceId: string; deviceEpoch: number; deviceType: 'mousa_one' | 'ios' | 'unknown'; label: string; model?: string; pendingTransfer: boolean }> {
    return this.data.bindings
      .filter((b) => b.member === memberId && this.live.some((d) => d.deviceId === b.device && d.deviceEpoch === b.epoch))
      .map((b) => {
        const d = this.live.find((x) => x.deviceId === b.device && x.deviceEpoch === b.epoch)!
        return {
          deviceId: b.device,
          deviceEpoch: b.epoch,
          deviceType: inferClientKind(b),
          label: labelOf(b, d.deviceName),
          ...(b.model ? { model: b.model } : {}),
          pendingTransfer: !!b.handoff,
        }
      })
  }
  pairedName(device: string, fallback: string) {
    const b=this.data.bindings.find(v=>v.device===device)
    return labelOf(b,fallback)
  }
  cleanupMember(device:string, epoch:number) {
    const active = this.lookup(device,epoch)
    if (active) return active
    for (let i = this.retired.length - 1; i >= 0; i--) {
      const entry = this.retired[i]!
      if (entry.device === device && entry.epoch === epoch) return entry.member
    }
    return undefined
  }
  bind(device: unknown, epoch: unknown, id: unknown) {
    const member=this.member(id)
    const target=this.live.find(d=>d.deviceId===device && d.deviceEpoch===epoch)
    if (this.current!==owner || !target || this.data.bindings.some(b=>b.device===device)) return invalid()
    this.commit({...this.data, bindings:[...this.data.bindings,{device:target.deviceId,epoch:target.deviceEpoch,member:member.id}]})
  }
  snapshot() {
    return { current:this.active, members:this.data.members.map(m=>({...m})), devices:this.live.map(d=>{
      const b=this.binding(d.deviceId,d.deviceEpoch)
      return {id:d.deviceId, name:labelOf(b,d.deviceName), epoch:d.deviceEpoch, member:b?.member ?? null,
        alias:b?.alias ?? '', model:b?.model, version:b?.version, build:b?.build,
        lastSeen:this.seen.get(d.deviceId+':'+d.deviceEpoch) ?? b?.lastSeen,
        revision:b?.revision ?? 0, pendingTransfer:!!b?.handoff}
    }) }
  }
}
export function familyEnvelope(message: unknown, member=listener.getStore()) {
  return member && member!==owner ? {type:'family-route-v1', member, message} : message
}

// 个人内容由可信桌面上下文或已认证设备决定，忽略来自手机的任何成员选择。
export function routedMember(directory:FamilyDirectory, principal:{deviceId:string;deviceEpoch:number}) {
  if (principal.deviceId==='desktop-mac-owner') return owner
  if (principal.deviceId.startsWith('desktop-mac-')) return directory.member(principal.deviceId.slice(12)).id
  return directory.lookup(principal.deviceId,principal.deviceEpoch)
}
