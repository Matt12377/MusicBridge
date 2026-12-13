import {LibraryGovernanceService as Service} from '../../packages/bridge-core/src/governance/service.ts'
import {LibraryGovernanceStore as Store} from '../../packages/bridge-core/src/governance/store.ts'
import {DatabaseSync} from 'node:sqlite'
import {homedir} from 'node:os'
import path from 'node:path'
const w=homedir()+'/Library/Application Support/Mousa/data/';
const u = path.resolve(process.cwd()) + path.sep
if (u.startsWith(w) || u === homedir() + path.sep) throw Error('请在空的私有工作目录运行')
function ro(p){let db=new DatabaseSync(w+p+'.v1.sqlite',{readOnly:true});db.exec('pragma query_only=on;pragma temp_store=memory');return db}
const store=Object.create(Store.prototype);store.genreObservers=new Set();store.db=ro('library-governance');store.dbPath=(fs.existsSync(u+'library-genre-evidence.v2.sqlite')?u:w)+'library-governance.v1.sqlite'
store.db.exec('BEGIN');const svc=new Service({collectionDbPath:w+'collection.v1.sqlite',store,sourceWriteControlDir:u+'nosource',fetchImpl:async()=>{throw Error('禁止联网')}})


import fs from 'node:fs'
// 导出使用独立只读连接，不能启动后台任务。清除旧旁证仅针对内存中的候选，避免推断循环引用。
await svc.prepareGenreBrowser()
const s=svc.genreProjection
if ([...s.tracksById.values()].some(t=>t.support)) {
  throw Error("检测到旧旁证。请将去掉风格附表的证据库副本置于工作目录，并以副本为输入")
}
const out=fs.openSync(u+'current.jsonl','wx',0o600)
const tags=new Map()
let n=0
for (const [id,e] of s.resolved){
 const t=s.tracksById.get(id),o=s.overlays.get(id)
 if(!e.primaryGenre){n++;for(const tag of new Set(t.rawGenres||[]))tags.set(tag,(tags.get(tag)||0)+1)}
 fs.writeSync(out,JSON.stringify([id,t.assetId,t.fileSignature,t.rootId,t.relative,t.audioFormat,t.isCueSegment,o?.title||t.rawTitle,o?.canonicalArtist||o?.artist||t.rawArtist,o?.album||t.rawAlbum,o?.year||t.rawYear,o?.editionLabel,t.rawDurationMs,t.rawGenres,e.primaryGenre,e.genreSource,e.language,t.rawTitle,t.rawArtist,t.rawAlbum,JSON.stringify([o?.title,o?.artist,o?.canonicalArtist,o?.album,o?.year,o?.editionLabel])])+'\n')
}
fs.closeSync(out)
console.log(s.tracksById.size,s.resolved.size,n,tags.size)
await svc.shutdown()
process.exit(0)
