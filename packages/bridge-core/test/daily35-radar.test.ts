import assert from 'node:assert/strict';
import test from 'node:test';
import { radarTargets, returnSignal } from '../src/recommendations/radar.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LibraryGovernanceStore } from '../src/governance/store.js';
import { createReadOnlyLocalCatalogReader } from '../src/recommendations/local-catalog-reader.js';
import { randomUUID } from 'node:crypto';
import { isMousaFeedbackEventInput } from '@music-bridge/contracts';
import { MousaDaily35Service } from '../src/recommendations/service.js';
import { RecommendationsStore } from '../src/recommendations/store.js';
import type { LocalCatalogCandidateTrack, LocalCatalogRecallPort } from '../src/recommendations/local-catalog-reader.js';

const day = 86_400_000;
const now = Date.UTC(2026, 11, 17, 10);
function track(i: number, artist = '演唱者' + i): LocalCatalogCandidateTrack {
  return { trackId: 'src-' + i, assetId: 'asset-' + i, title: '回声' + i,
    artists: [artist], album: '专辑' + i, durationMs: 211000, audioFormat: 'FLAC',
    year: 2005, isCueSegment: false, playableDirect: true };
}
function fixture() {
  const store = new RecommendationsStore(':memory:');
  const pool = Array.from({length:120}, (_,i) => track(100+i, i<32 ? '演唱者'+(i%8) : '新人'+i));
  const localCatalog: LocalCatalogRecallPort = {
    findByArtists: (artists,n) => pool.filter(t=>artists.includes(t.artists[0]!)).slice(0,n),
    findByDecade: (_years,exclude,n) => pool.filter(t=>!exclude.has(t.artists[0]!)).slice(32,32+n),
    sampleDeepCuts: n => pool.slice(64,64+n),
  };
  let time = now;
  const service = new MousaDaily35Service({store,localCatalog,getAccountDomain:()=>'A',now:()=>time});
  const hear = async (n:number, ago:number, mode:'automatic'|'direct'='direct', accountDomain='A') => {
    const t = track(n);
    const rec = store.upsertRecordingWithSource({...t,source:{sourceKind:'local',sourceEntityId:t.trackId,playable:true,trackId:t.trackId}, nowMs:now-ago*day});
    await service.submitFeedback({accountDomain,events:[{eventType:'effective_listen',recordingId:rec.recordingId,
      listenedMs:120000,playbackOrigin:'library',selectionMode:mode,occurredAt:now-ago*day}]});
    return rec.recordingId;
  };
  const heart = async (n:number, ago=90) => {
    const t=track(n);
    time=now-ago*day;
    const r=await service.toggleHeart({sourceKind:'local',sourceEntityId:t.trackId,title:t.title,
      artists:t.artists,album:t.album!,durationMs:t.durationMs!,year:t.year!,liked:true});
    time=now;
    return r.recordingId;
  };
  return {store,service,pool,hear,heart,localCatalog};
}

test('今日私藏 2.0 按成员聚合，重温、发现与七种理由跨端稳定，历史版本不串版', async t=>{
  const {store,service,hear,heart}=fixture();
  t.after(()=>store.close());
  for(let i=0;i<8;i++) await heart(i);
  for(let i=0;i<8;i++){
    const a=track(i);
    store.upsertRecordingWithSource({...a,source:{sourceKind:'local',sourceEntityId:'remaster-'+i,editionLabel:'复刻版 SACD',playable:true},nowMs:now});
  }
  for(let i=8;i<11;i++){await hear(i,4);await hear(i,2);}
  for(let i=11;i<14;i++){await hear(i,161);await hear(i,140);}
  const issue=await service.getDaily35Issue();
  assert.equal(issue.items.length,35);
  assert.equal(new Set(issue.items.map(x=>x.recording.recordingId)).size,35);
  const count=(kind:string)=>issue.items.filter(x=>x.radarKind===kind).length;
  assert.equal(count('heart_return'),4);
  assert.equal(count('repeat'),3);
  assert.equal(count('rediscovery'),3);
  assert.equal(issue.familiarityCounts?.unheard,25);
  assert.ok(issue.items.every(x=>x.radarKind && x.reasonText));
  assert.ok(issue.items.filter(x=>x.radarKind==='heart_return').every(x=>x.aggregatedLiked &&
    x.recording.sources.length===1 && x.recording.sources[0]?.sourceEntityId.startsWith('src-')));
  assert.ok(issue.items.filter(x=>x.radarKind==='rediscovery').every(x=>x.reasonText.includes('140')));
  assert.ok(issue.items.slice(0,10).some(x=>x.slotTier==='explore'));
  assert.deepEqual((await service.getDaily35Issue({targetClient:'mobile'})).items,issue.items);
  const other=await service.getDaily35Issue({accountDomain:'B'});
  assert.ok(other.items.every(x=>x.familiarity==='unheard_in_mousa' && !x.aggregatedLiked));
  assert.notEqual(other.issueId,issue.issueId);
});

test('零红心也能按主动回听构建口味，纯自动连播不包装成最近着迷', async t=>{
  const {store,service,hear}=fixture();
  t.after(()=>store.close());
  for(const d of [2,4,7]) {await hear(5,d);await hear(8,d,'automatic');}
  const issue=await service.getDaily35Issue();
  assert.ok(issue.items.some(x=>x.radarKind==='repeat' && x.recording.title==='回声5'));
  assert.ok(!issue.items.some(x=>x.radarKind==='repeat' && x.recording.title==='回声8'));
  assert.ok(!issue.degradationReasons?.includes('cold_start_stratified_exploration'));
  assert.equal(store.getActiveHeartSeeds('A').length,0);
});

test('普通曲库只按已授权曲目 ID 学习，丢失或试听排除，事件重复不加权', async t=>{
  const {store,service,localCatalog}=fixture();
  t.after(()=>store.close());
  const id=randomUUID();
  localCatalog.trackById=key=>key===id?{...track(7),trackId:id}:undefined;
  const event={recordingId:'local-track:'+id,playbackOrigin:'library' as const,selectionMode:'direct' as const,
    idempotencyKey:'play-7',eventType:'effective_listen' as const,listenedMs:122000};
  assert.equal(isMousaFeedbackEventInput({...event,selectionMode:'unknown-mode'}),false);
  await service.submitFeedback({events:[event,event,{...event,recordingId:'local-track:'+randomUUID(),idempotencyKey:'missing'},
    {...event,idempotencyKey:'audition',excludeFromLearning:true}]});
  const history=store.getHeardRecordingsMap('A',now);
  assert.equal(history.size,1);
  const [rec,stat]=[...history][0]!;
  assert.equal(stat.count,1);
  assert.equal(store.getRecordingSummary(rec)?.title,'回声7');
  assert.ok(!rec.startsWith('local-track:'));
});

test('七类比例以不同录音的明确反馈小幅调整，忽略自动曝光、系统中断、同一首重复操作和其他成员', async t=>{
  const {store,service,heart}=fixture();
  t.after(()=>store.close());
  for(let i=0;i<10;i++) await heart(i);
  const issue=await service.getDaily35Issue();
  const items=issue.items.filter(x=>x.radarKind==='explore');
  assert.ok(items.length>=5);
  const events=items.slice(0,5).map(x=>({recordingId:x.recording.recordingId,issueId:issue.issueId,
    slotIndex:x.slotIndex,eventType:'effective_listen' as const,selectionMode:'direct' as const,
    playbackOrigin:'daily35' as const,listenedMs:91_000}));
  await service.submitFeedback({events:[...events.map(e=>({...e,selectionMode:'automatic' as const})),
    ...events.map(e=>({...e,playbackEndReason:'system_interrupt' as const})),...Array(10).fill(events[0])]});
  const a=store.getRadarResponse('A',now);
  assert.equal(a.exploreAccepted,1);
  assert.equal(radarTargets(a).explore,5);
  await service.submitFeedback({events});
  assert.equal(radarTargets(store.getRadarResponse('A',now)).explore,7);
  assert.equal(radarTargets(store.getRadarResponse('B',now)).explore,5);
  await service.submitFeedback({events:events.map(e=>({...e,eventType:'manual_skip',listenedMs:4000}))});
  const reduced=radarTargets(store.getRadarResponse('A',now));
  assert.equal(reduced.explore,3);
  assert.equal(Object.values(reduced).reduce((a,b)=>a+b),35);
  assert.equal(radarTargets(store.getRadarResponse('A',now+31*day)).explore,5);
});

test('按本地日历合并 7/30/180 天及长期证据，过滤无效回听与未来事件', async t=>{
  const {store,service,hear}=fixture();
  t.after(()=>store.close());
  const id=await hear(1,2);
  for (const age of [2,6,7,29,30,179,180,240]) await hear(1,age);
  const m=store.getListeningMemory('A',now).get(id)!;
  assert.deepEqual([m.week,m.month,m.halfYear,m.days,m.directMonth,m.directDays],[2,4,6,8,4,8]);
  assert.equal(returnSignal(undefined,m,now)?.kind,'repeat');
  await service.submitFeedback({events:[
    {recordingId:id,eventType:'replay',playbackOrigin:'daily35',occurredAt:now-100},
    {recordingId:id,eventType:'effective_listen',listenedMs:0,selectionMode:'direct',occurredAt:now},
    {recordingId:id,eventType:'effective_listen',listenedMs:33000,selectionMode:'direct',occurredAt:now+day},
  ]});
  assert.deepEqual(store.getListeningMemory('A',now).get(id),m);
  assert.equal(store.getRecentLearningActivity('A',now-day,now).length,0);
  assert.equal(store.getPersonalBehaviorEvents('A',now-day,20,now).length,0);
});

test('整轨仅有家用端可用，优先用足量双端直放曲目排出相同歌单，未被选中的版本仍保留',async t=>{
  const {store,service,heart,localCatalog}=fixture();t.after(()=>store.close());
  for(let i=0;i<8;i++)await heart(i);
  const cue=track(600);
  const saved=store.upsertRecordingWithSource({...cue,source:{sourceKind:'local',sourceEntityId:'cue.600',
    parentTrackId:'parent',trackId:'parent',isCueSegment:true,playable:true,cueStartFrame:1,cueEndFrame:13245,cueTimebaseHz:75},nowMs:now});
  for (const age of [2,5]) await service.submitFeedback({events:[{eventType:'effective_listen',
    recordingId:saved.recordingId,selectionMode:'direct',playbackOrigin:'library',listenedMs:96000,occurredAt:now-age*day}]});
  const both=new MousaDaily35Service({store,localCatalog,getAccountDomain:()=>'A',now:()=>now,allowDesktopCueSegments:true});
  const mac=await both.getDaily35Issue();
  const phone=await both.getDaily35Issue({targetClient:'mobile'});
  assert.equal(mac.items.length,35);
  assert.deepEqual(phone.items.map(x=>x.recording.recordingId),mac.items.map(x=>x.recording.recordingId));
  assert.equal(store.getRecordingSummary(saved.recordingId)?.sources[0]?.isCueSegment,true);
});

test('有本地发现可用时，整单起播优先本地，红心重温维持收藏的云端版',async t=>{
  const {store,service}=fixture();t.after(()=>store.close());
  for(let i=0;i<8;i++){
    const a=track(i);
    await service.toggleHeart({sourceKind:'netease',sourceEntityId:String(211+i),title:a.title,artists:a.artists,
      album:a.album!,durationMs:a.durationMs!,liked:true,sourceLikedAt:now-200*day});
  }
  const issue=await service.getDaily35Issue();
  assert.equal(issue.items.length,35);
  assert.equal(issue.items[0]?.recording.sources[0]?.sourceKind,'local');
  const favorites=issue.items.filter(x=>x.radarKind==='heart_return');
  assert.equal(favorites.length,4);
  assert.ok(favorites.every(x=>x.recording.sources.length===1&&x.recording.sources[0]?.sourceKind==='netease'));
});

test('原版临时不可用时改推另一首，不换为复刻版；反馈按本人实播候补的来源记账', async t=>{
  const {store,service,heart,localCatalog}=fixture();t.after(()=>store.close());
  for(let i=0;i<8;i++)await heart(i);
  const original=await service.getDaily35Issue();
  const slot=original.items.find(x=>x.radarKind==='heart_return')!;
  const id=slot.recording.sources[0]!.sourceEntityId;
  store.upsertRecordingWithSource({title:slot.recording.title,artists:slot.recording.artists,
    recordingId:slot.recording.recordingId,album:'另一个发行',durationMs:slot.recording.durationMs,
    source:{sourceKind:'local',sourceEntityId:'remaster',playable:true},nowMs:now});
  localCatalog.hasTrackId=key=>key!==id;
  const issue=await service.getDaily35Issue({targetClient:'mobile'});
  const pick=issue.items.find(x=>x.slotIndex===slot.slotIndex)!;
  assert.equal(pick.canonicalRecordingId,slot.recording.recordingId);
  assert.ok(pick.isBackupReplacement);
  assert.notEqual(pick.recording.recordingId,slot.recording.recordingId);
  const event={recordingId:pick.recording.recordingId,canonicalRecordingId:slot.recording.recordingId,
    isBackupReplacement:true,issueId:issue.issueId,slotIndex:slot.slotIndex,eventType:'effective_listen' as const,
    listenedMs:33000,playbackOrigin:'daily35' as const,selectionMode:'direct' as const};
  await service.submitFeedback({events:[event]});
  const memory=store.getListeningMemory('A',now);
  assert.ok(!memory.has(slot.recording.recordingId));
  assert.equal(memory.get(pick.recording.recordingId)?.latestSource,'local:'+pick.recording.sources[0]!.sourceEntityId);
  assert.equal(store.getListeningMemory('B',now).size,0);
  assert.ok(store.getRecordingSummary(slot.recording.recordingId)?.sources.some(x=>x.sourceEntityId==='remaster'));
});

test('今日私藏 2.0 同步执行媒体中心的归档、坏轨与手动隐藏，仍然保留主版及其它发行版', t => {
  const dir = mkdtempSync(join(tmpdir(), 'daily35-source-role-'));
  const file = join(dir, 'collection.sqlite');
  const col = new DatabaseSync(file);
  const gov = new LibraryGovernanceStore(':memory:');
  const catalog = createReadOnlyLocalCatalogReader(file, gov);
  t.after(() => { catalog.invalidateCache?.(); gov.close(); col.close(); rmSync(dir,{force:true,recursive:true}); });
  col.exec(`
    CREATE TABLE local_catalog_assets (id TEXT PRIMARY KEY, root_id TEXT, source_root_id TEXT, relative TEXT, sha256 TEXT, data TEXT);
    CREATE TABLE local_catalog_tracks (id TEXT PRIMARY KEY, asset_id TEXT, data TEXT);
    CREATE TABLE local_catalog_observations (track_id TEXT PRIMARY KEY, data TEXT);
    CREATE TABLE local_catalog_overrides (track_id TEXT PRIMARY KEY, data TEXT);
  `);
  const bindings = (['primary', 'corrupted_duplicate', 'alternate_format', 'redundant_format_archived'] as const)
    .map((sourceRole,i) => {
      const trackId = randomUUID(), assetId = randomUUID(), relativePath = '歌手/专辑/曲目'+i+'.flac';
      col.prepare('INSERT INTO local_catalog_assets VALUES (?,?,?,?,?,?)').run(assetId,'root','src',relativePath,'h'+i,'{}');
      col.prepare('INSERT INTO local_catalog_tracks VALUES (?,?,?)').run(trackId, assetId, '{"segment":null}');
      col.prepare('INSERT INTO local_catalog_observations VALUES (?,?)').run(trackId,JSON.stringify({fields:{
        title:'曲目'+i, artist:'同一歌手', album:'专辑'+i, year:'2006',durationMs:210000,
      }}));
      return {trackId,assetId,rootId:'root',relativeDir:'歌手/专辑',relativePath,sourceRole,updatedAt:now};
    });
  const [primary,bad,alternate,archive] = bindings;
  assert.ok(primary && bad && alternate && archive);
  assert.ok(catalog.hasTrackId!(bad.trackId));
  assert.equal(catalog.resolveByRelativePath!(bad.relativePath)?.trackId, bad.trackId);
  const artistIds = () => catalog.findByArtists(['同一歌手'],10).map(r=>r.trackId).sort();
  assert.equal(artistIds().length,4);
  gov.applyTrackSourceBindingsBatch({action:'test',title:'来源治理',bindings});
  for (const source of [bad,archive]) {
    assert.equal(catalog.hasTrackId!(source.trackId),false,source.sourceRole);
    assert.equal(catalog.trackById!(source.trackId),undefined);
    assert.equal(catalog.resolveByRelativePath!(source.relativePath),null);
  }
  assert.deepEqual(artistIds(),[primary.trackId,alternate.trackId].sort());
  assert.ok(catalog.hasTrackId!(alternate.trackId));
  gov.decide('hidden',alternate.trackId,JSON.stringify({...alternate,sourceRole:'manual_hidden'}));
  assert.equal(catalog.hasTrackId!(alternate.trackId),false);
  assert.deepEqual(artistIds(),[primary.trackId]);
  gov.decide('hidden',alternate.trackId,null);
  assert.ok(catalog.hasTrackId!(alternate.trackId));
  assert.equal(col.prepare('SELECT COUNT(*) AS n FROM local_catalog_tracks').get()?.n,4);
});
