import assert from 'node:assert/strict';
import test from 'node:test';
import { cueCredit, localTagCorrection } from '../src/governance/automatic-recognition.js';
import { localMatch, publicMatch, correction } from '../src/governance/recording-match.js';
import { timedLyricsMatch } from '../src/governance/multi-source-lyrics.js';

const who = {title:'深夜的歌',artist:'甲乙'};
test('只认同一目录、整碟署名与各轨无冲突的曲表', () => {
  const tracks = [{performer:'甲乙'}, {performer:'甲乙'}];
  const cue = {albumPerformer:'甲乙',albumTitle:'精选集（第二版）',status:'ok',tracks};
  assert.equal(cueCredit(cue,tracks,'甲乙/精选 CD2/整轨.wav')?.title,cue.albumTitle);
  assert.equal(cueCredit(cue,[tracks[0]!,{performer:'丙丁'}],'甲乙/精选/整轨.wav'),undefined);
  assert.equal(cueCredit(cue,tracks,'丙丁/精选/整轨.wav'),undefined);
  assert.equal(cueCredit({...cue,albumPerformer:'群星'},[], '群星/合辑/整轨.wav'),undefined);
});
test('指纹容许小幅时间偏移，拒绝不同录音同分、时长冲突和过短样本', () => {
  const values = Uint32Array.from({length:780},(_,i)=>Math.imul(i+1,0x9e3779b1));
  const probe = {duration:210,values}, ref = {...who,duration:209,values:values.slice(13)};
  assert.deepEqual(localMatch(probe,[ref]),who);
  assert.deepEqual(localMatch(probe,[ref,{...ref}]),who);
  assert.equal(localMatch(probe,[ref,{...ref,artist:'别人'}]),undefined);
  assert.equal(localMatch(probe,[{...ref,duration:205}]),undefined);
  assert.equal(localMatch(probe,[{...ref,values:values.slice(0,180)}]),undefined);
});
test('在线指纹不能把多种表演者、长度不符或竞争结果自动采用', () => {
  const row = {title:who.title,artists:[{name:who.artist}],duration:210};
  const best = {score:0.98,recordings:[row]};
  assert.deepEqual(publicMatch([best],210),who);
  assert.equal(publicMatch([best],300),undefined);
  assert.equal(publicMatch([best,{score:0.94}],210),undefined);
  assert.equal(publicMatch([{...best,recordings:[row,{...row,title:'其他'}]}],210),undefined);
  assert.deepEqual(correction({...who,artist:'别的艺人'},who),{});
  assert.deepEqual(correction({...who,title:'Track 03'},who),{title:who.title});
  assert.deepEqual(correction({...who,artist:'误填'},who,who),{artist:who.artist});
});
test('整条歌词时间轴、艺人、版本和时长均须通过，不能只看候选分数', () => {
  const q={...who,durationMs:180000};
  const hit={...q,id:'1',source:'lrclib' as const,sourceLabel:'公开资料',score:95,synced:true,lrcText:'[ti:深夜的歌]\n[ar:甲乙]\n[00:02.00]一\n[00:45.45]二\n[02:54.0]三'};
  assert.ok(timedLyricsMatch(q,hit));
  assert.equal(timedLyricsMatch({...q,album:'甲版'},{...hit,album:'乙版'}),false);
  assert.equal(timedLyricsMatch(q,{...hit,lrcText:'[00:04]甲\n[00:03]乙\n[00:02]丙'}),false);
  assert.equal(timedLyricsMatch(q,{...hit,lrcText:'[00:01]\n[00:02]\n[00:03]'}),false);
  for (const change of [{artist:'翻唱者'},{title:who.title+' (Live)'},{durationMs:184000},
    {lrcText:hit.lrcText+'\n[03:06.34]四'},{lrcText:'[offset:-5001]\n'+hit.lrcText},
    {lrcText:hit.lrcText.replace('甲乙','丙丁')},{lrcText:hit.lrcText.replace('00:45','00:60')}]) {
    assert.equal(timedLyricsMatch(q,{...hit,...change}),false);
  }
});

test('混合目录不会用文件夹名覆盖表演者，文件名与标签互证可补占位曲名', () => {
  const input = {...who, relative:'甲乙/专辑/02 甲乙 - 深夜的歌.wav', albumArtist:'甲乙', album:'专辑'};
  assert.deepEqual(localTagCorrection({...input,artist:''}),{artist:'甲乙'});
  assert.deepEqual(localTagCorrection({...input,title:'Track 02'}),{title:who.title});
  assert.deepEqual(localTagCorrection({...input,artist:'原唱'}),{});
  assert.deepEqual(localTagCorrection({...input,title:'',relative:'甲乙/专辑[WAV+CUE]/甲乙 - 精选CD2.wav'}),{});
  for (const title of ['1999','开场/序曲','Medley：小雨/黄昏','群星会']) {
    assert.deepEqual(localTagCorrection({...input,title}),{});
    assert.deepEqual(correction({...who,title},who),{});
  }
  assert.deepEqual(localTagCorrection({...input,artist:'',albumArtist:'群星'}),{});
});

import { DatabaseSync } from 'node:sqlite';
import { evidenceFor, libraryBindings } from '../src/governance/catalog-evidence.js';
import { admitScanFields } from '../src/collection/local-scan-coordinator.js';
import { classifyTrackDualAxis, applyAlbumMajorityConsistency, lookupMusicBrainzAlbumGenre } from '../src/governance/genre-classifier.js';
import { diverseDirections, knownLosslessFormat, separateArtists } from '../src/recommendations/daily-order.js';

test('流派随观察入库，不能靠版次、人声语种或现场字样推断为流行或原声',()=>{
  const r=admitScanFields({title:'归来',genres:['Jazz','Vocal Jazz']});
  assert.equal(r.status,'accepted');
  const track={trackId:'a',relativePath:'华语/小雨/XRCD/归来 Live.wav'};
  if (r.status==='accepted') {
    const tag=classifyTrackDualAxis({...track,embeddedGenres:r.fields.genres!});
    assert.equal(tag?.primaryGenre,'jazz');
    assert.equal(tag?.source,'embedded_tag');
    assert.equal(classifyTrackDualAxis(track)?.primaryGenre,undefined);
    const group=new Map([['a',tag],['b',null]]);
    applyAlbumMajorityConsistency(group);
    assert.equal(group.get('b')?.primaryGenre,undefined);
    assert.equal(classifyTrackDualAxis({...track,embeddedGenres:['Jazz'],existingOverlay:{genreSource:'manual',primaryGenre:'rock'}})?.primaryGenre,'rock');
  }
});

test('停用根保留历史，补读不能跨曲目、文件或修订号套用',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec('create table local_catalog_ledger(operation text,request text)');
    for(const [key,active] of [['a',true],['b',false],['a',false],['b',true]]) {
      db.prepare('insert into local_catalog_ledger values(?,?)').run('local-library-management-v1',JSON.stringify({kind:'chunk',recordKind:'binding',key,payload:Buffer.from(JSON.stringify({active})).toString('base64')}));
    }
    assert.deepEqual([...libraryBindings(db)],[['a',false],['b',true]]);
    const row={asset:'x',revision:'v2',genres:['Jazz'],embeddedLyrics:true,embeddedArt:false};
    const m=new Map([['t',row]]);
    assert.equal(evidenceFor(m,'t','x','v2'),row);
    assert.equal(evidenceFor(m,'s','x','v2'),undefined);
    assert.equal(evidenceFor(m,'t','y','v2'),undefined);
    assert.equal(evidenceFor(m,'t','x','v1'),undefined);
  } finally { db.close(); }
});

test('同步歌词必须有时长和有效时间行，国语粤语及混音版本不得互换',()=>{
  const q={title:'归来 (国语版)',artist:'小雨',durationMs:180000};
  const hit={...q,id:'a',source:'lrclib' as const,sourceLabel:'公开资料',score:95,synced:true,lrcText:'[00:01.00]甲\n[00:42.00]乙\n[02:50.00]丙'};
  assert.ok(timedLyricsMatch(q,hit));
  assert.equal(timedLyricsMatch(q,{...hit,title:'归来 (粤语版)'}),false);
  assert.equal(timedLyricsMatch(q,{...hit,title:'归来 (Remix)'}),false);
  const {durationMs,...short}=hit;
  assert.equal(timedLyricsMatch(q,short),false);
  assert.equal(timedLyricsMatch(q,{...hit,lrcText:'[00:01]甲\n[01:02]乙'}),false);
});

test('专辑在线流派要求唯一的同艺人同版次结果',async t=>{
  const q={artist:'小雨',album:'归来 (Live)'};
  const item={score:100,title:q.album,'artist-credit':[{name:q.artist}],tags:[{name:'jazz',count:4}]};
  let hits=[item];
  t.mock.method(globalThis,'fetch',async()=>Response.json({'release-groups':hits}));
  assert.equal((await lookupMusicBrainzAlbumGenre(q))?.primaryGenre,'jazz');
  for (const mismatch of [[item,item],[{...item,title:'归来'}],[{...item,'artist-credit':[{name:'大雨'}]}],[{...item,score:82}]]) {
    hits=mismatch;assert.equal(await lookupMusicBrainzAlbumGenre(q),null);
  }
});

test('同艺人打散不跨推荐分组、不改变版本且单曲最多移动四位',()=>{
  const a=Array.from('甲甲乙丙丁戊己庚辛壬癸').map((artist,i)=>({artist,i,tier:i<8?'core':'explore'}));
  const b=separateArtists(a,x=>x.artist,x=>x.tier);
  assert.notEqual(b[0]?.artist,b[1]?.artist);
  assert.deepEqual(b.map(x=>x.tier),a.map(x=>x.tier));
  assert.deepEqual([...b].sort((x,y)=>x.i-y.i),a);
  assert.ok(b.every((x,i)=>Math.abs(x.i-i)<=4));
  assert.deepEqual(diverseDirections(['A1','A2','B1','C1','B2'],x=>x[0]!),['A1','B1','C1','A2','B2']);
  assert.equal(knownLosslessFormat('FLAC'),true);
  for (const name of ['WAV','MP3','M4A','FLAC转MP3']) assert.equal(knownLosslessFormat(name),false);
});

import { playbackIdleWindow } from '../src/mobile/playback-idle.js';

test('首曲、下一首和后续读取均延长后台静默期，最后一次读取后满三十秒自动恢复',()=>{
  let time=0;
  const gate=playbackIdleWindow(()=>time);
  assert.equal(gate.busy(),false);
  for(const n of [0,850,28500,54000]) {
    time=n; gate.note();
    time+=10; assert.equal(gate.busy(),true);
  }
  time=83999; assert.equal(gate.busy(),true);
  time=84000; assert.equal(gate.busy(),false);
});

import { nextRecognitionTarget } from '../src/governance/automatic-recognition.js';
import { reusableRejection } from '../src/collection/local-scan-coordinator.js';

test('自动歌词检查正文头部的版本、专辑和重复字段，手选不受影响',()=>{
  const q={...who,album:'故乡 (台湾首版)',durationMs:180000};
  const h={...q,id:'1',source:'lrclib' as const,sourceLabel:'公开资料',score:95,synced:true,lrcText:'[00:02]甲\n[00:12]乙\n[00:35]丙'};
  assert.ok(timedLyricsMatch(q,{...h,lrcText:'[al:故鄉（台湾首版）]\n'+h.lrcText}));
  for(const tags of ['[al:故乡（再版）]','[al:故乡 (台湾首版)]\n[AL:另一张]','[ti:深夜的歌 (粤语版)]','[ar:甲乙 (合唱)]']){
    assert.equal(timedLyricsMatch(q,{...h,lrcText:tags+'\n'+h.lrcText}),false);
  }
  assert.ok(timedLyricsMatch(q,{...h,lrcText:'[al:另一张]\n'+h.lrcText},false));
});

test('指纹队列优先新曲，穿插到期重试，遇到冷却和已完成记录继续前进',()=>{
  const state=new DatabaseSync(':memory:');
  try {
    state.exec("CREATE TABLE work(id TEXT,version TEXT,priority INTEGER,words BLOB,lyric INTEGER,checked INTEGER,retry INTEGER);CREATE INDEX by_priority ON work(checked,priority,retry)");
    const put=state.prepare("INSERT INTO work VALUES(?,'v',?,NULL,0,?,?)");
    put.run('已知',2,0,0);put.run('模糊',0,0,0);put.run('新曲',1,0,0);put.run('新曲二',1,0,0);
    put.run('完成',1,1,0);put.run('尚早',1,0,1001);put.run('到期',1,0,999);
    assert.equal(nextRecognitionTarget(state,1000,0)?.id,'已知');
    assert.equal(nextRecognitionTarget(state,1000,1)?.id,'模糊');
    state.exec("UPDATE work SET checked=1 WHERE priority=0");
    assert.equal(nextRecognitionTarget(state,1000,2)?.id,'新曲二');
    assert.equal(nextRecognitionTarget(state,1000,7)?.id,'到期');
    state.exec("UPDATE work SET checked=1 WHERE retry=0");
    assert.equal(nextRecognitionTarget(state,1000,2)?.id,'到期');
    state.exec("UPDATE work SET checked=1 WHERE id='到期'");
    assert.equal(nextRecognitionTarget(state,1000,2),undefined);
    assert.equal(nextRecognitionTarget(state,1001,2)?.id,'尚早');
  } finally {state.close()}
});

test('仅相同签名与解析器可沿用确定失败，缺文件和暂时失败仍需复查',()=>{
  const old={signature:'v',parserVersion:'p',outcome:'rejected',failureCode:'UNSUPPORTED'};
  assert.ok(reusableRejection(old,'v','p','audio'));
  assert.equal(reusableRejection(old,'w','p','audio'),false);
  assert.equal(reusableRejection(old,'v','p2','audio'),false);
  assert.ok(reusableRejection({...old,failureCode:'UNSUPPORTED_DIRECTIVE'},'v','p','cue'));
  assert.ok(reusableRejection({...old,failureCode:'MALFORMED'},'v','p','cue'));
  for (const failureCode of ['UNBOUND_FILE','AMBIGUOUS_FILE','BUDGET_EXCEEDED','PARSE_FAILED','CANCELLED','READ_FAILED']) {
    for (const kind of ['audio','cue'] as const) assert.equal(reusableRejection({...old,failureCode},'v','p',kind),false);
  }
});

import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('磁盘账本绑定缓存随追加即时失效，无 fpcalc 时仅筛选待补歌词项，补充无损格式识别', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'mousa-bindings-cache-'));
  const file = path.join(dir, 'collection.v1.sqlite');
  const db = new DatabaseSync(file);
  try {
    db.exec('create table local_catalog_ledger(operation text,request text)');
    const put = db.prepare('insert into local_catalog_ledger values(?,?)');
    const encode = (key: string, active: boolean) => JSON.stringify({
      kind: 'chunk', recordKind: 'binding', key,
      payload: Buffer.from(JSON.stringify({ active })).toString('base64'),
    });
    put.run('local-library-management-v1', encode('r1', true));
    const first = libraryBindings(db);
    assert.deepEqual([...first], [['r1', true]]);
    first.set('r1', false); // 外部修改不得污染缓存
    assert.deepEqual([...libraryBindings(db)], [['r1', true]]);
    put.run('local-library-management-v1', encode('r1', false));
    put.run('local-library-management-v1', encode('r2', true));
    assert.deepEqual([...libraryBindings(db)], [['r1', false], ['r2', true]]);
  } finally { db.close(); }

  const state = new DatabaseSync(':memory:');
  try {
    state.exec("CREATE TABLE work(id TEXT,version TEXT,priority INTEGER,words BLOB,lyric INTEGER,checked INTEGER,retry INTEGER);CREATE INDEX by_priority ON work(checked,priority,retry)");
    state.prepare("INSERT INTO work VALUES('done_lyr','v',1,NULL,1,0,0)").run();
    state.prepare("INSERT INTO work VALUES('need_lyr','v',1,NULL,0,0,0)").run();
    assert.equal(nextRecognitionTarget(state, 1000, 1, true)?.id, 'need_lyr');
    state.exec("UPDATE work SET lyric=1 WHERE id='need_lyr'");
    assert.equal(nextRecognitionTarget(state, 1000, 1, true), undefined);
  } finally { state.close(); }

  for (const fmt of ['WV', 'TTA', 'TAK', 'PCM']) assert.equal(knownLosslessFormat(fmt), true);
  assert.equal(knownLosslessFormat('WAV'), false);
});

import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { AutomaticRecognition } from '../src/governance/automatic-recognition.js';
import { LibraryGovernanceStore } from '../src/governance/store.js';
import { probeDirectoryChangesSince } from '../src/collection/dataset-domain.js';

test('复查回归 #3：自动查词首次未命中写 lyric=2 退避 7 天，第 8 天无论有无 fpcalc 都能重查并命中，且定向恢复历史误标项', async (t) => {
  // A. 调度选择器验证：lyric=0 立即执行；lyric=2 冷却期内跳过、第 8 天在 requirePendingLyrics=true/false 均重新入选；lyric=1 永久跳过
  const mem = new DatabaseSync(':memory:');
  t.after(() => mem.close());
  mem.exec("CREATE TABLE work(id TEXT,version TEXT,priority INTEGER,words BLOB,lyric INTEGER,checked INTEGER,retry INTEGER);CREATE INDEX by_priority ON work(checked,priority,retry)");
  const day0 = 1_700_000_000_000;
  const day7 = day0 + 7 * 24 * 3600_000;
  mem.prepare("INSERT INTO work VALUES('done_hit','v',1,NULL,1,1,0)").run();
  mem.prepare("INSERT INTO work VALUES('done_lyr_only','v',1,NULL,1,0,0)").run();
  mem.prepare("INSERT INTO work VALUES('miss_retryable','v',1,NULL,2,0,?)").run(day7);
  // 第 3 天：无 fpcalc 时跳过已完成歌词和冷却期项；有 fpcalc 时只处理待指纹项而不重查 miss_retryable
  assert.equal(nextRecognitionTarget(mem, day0 + 3 * 24 * 3600_000, 1, true), undefined);
  assert.equal(nextRecognitionTarget(mem, day0 + 3 * 24 * 3600_000, 1, false)?.id, 'done_lyr_only');
  mem.exec("UPDATE work SET checked=1 WHERE id='done_lyr_only'");
  assert.equal(nextRecognitionTarget(mem, day0 + 3 * 24 * 3600_000, 1, false), undefined);
  // 第 8 天：有无 fpcalc（requirePendingLyrics=true/false）均必须重新选中
  assert.equal(nextRecognitionTarget(mem, day7 + 1, 1, true)?.id, 'miss_retryable');
  assert.equal(nextRecognitionTarget(mem, day7 + 1, 1, false)?.id, 'miss_retryable');

  // B. 端到端 AutomaticRecognition：首次未命中写 lyric=2 + retry，模拟历史误标 lyric=1/checked=0/retry>0 经 refresh 定向恢复，第 8 天重查成功写 lyric=1
  const fsSync = await import('node:fs');
  const dir = fsSync.realpathSync(mkdtempSync(path.join(os.tmpdir(), 'mousa-auto-lyric-retry-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const musicDir = path.join(dir, 'music');
  const albumDir = path.join(musicDir, '陈百强', '偏偏喜欢你');
  mkdirSync(albumDir, { recursive: true });
  const songPath = path.join(albumDir, '01 偏偏喜欢你.wav');
  // 生成真实 66 秒 8kHz 单声道 16-bit PCM WAV（供本机真实 fpcalc 正常通过或无 fpcalc 时降级运行）
  const sampleRate = 8000;
  const durationSec = 66;
  const numSamples = sampleRate * durationSec;
  const dataBytes = numSamples * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + dataBytes, 4); wav.write('WAVE', 8);
  wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24); wav.writeUInt32LE(sampleRate * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < numSamples; i++) {
    const sample = Math.round(Math.sin((2 * Math.PI * (220 + (i % 4000) * 0.05) * i) / sampleRate) * 12000);
    wav.writeInt16LE(sample, 44 + i * 2);
  }
  writeFileSync(songPath, wav);
  const songStat = fsSync.lstatSync(songPath, { bigint: true });
  const rootStat = fsSync.statSync(musicDir, { bigint: true });
  const realSig = [songStat.dev, songStat.ino, songStat.size, songStat.mtimeNs, songStat.ctimeNs].join(':');

  const colPath = path.join(dir, 'collection.v1.sqlite');
  const govPath = path.join(dir, 'governance.v1.sqlite');
  const col = new DatabaseSync(colPath);
  col.exec(`
    CREATE TABLE source_roots(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_roots(id TEXT PRIMARY KEY, source_root_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_assets(id TEXT PRIMARY KEY, root_id TEXT NOT NULL, source_root_id TEXT NOT NULL, relative TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_tracks(id TEXT PRIMARY KEY, asset_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_observations(id TEXT PRIMARY KEY, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_catalog_overrides(track_id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_cue_sources(id TEXT PRIMARY KEY, sidecar_id TEXT NOT NULL, library_root_id TEXT NOT NULL, relative TEXT NOT NULL, batch_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_scan_file_state(library_root_id TEXT NOT NULL, relative TEXT NOT NULL, asset_id TEXT NOT NULL, track_id TEXT NOT NULL, data TEXT NOT NULL);
    CREATE TABLE local_scan_jobs(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_scan_batches(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_scan_snapshot_commits(id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE local_catalog_ledger(operation TEXT NOT NULL, request TEXT NOT NULL);
  `);
  col.prepare('INSERT INTO source_roots VALUES(?,?)').run('sr1', JSON.stringify({
    id: 'sr1', path: musicDir, authorized: true, dev: String(rootStat.dev), ino: String(rootStat.ino),
  }));
  col.prepare('INSERT INTO local_catalog_roots VALUES(?,?,?)').run('r1', 'sr1', JSON.stringify({
    id: 'r1', sourceRootId: 'sr1', role: 'library', revision: 'rev-1',
  }));
  col.prepare('INSERT INTO local_catalog_ledger VALUES(?,?)').run('local-library-management-v1', JSON.stringify({
    kind: 'chunk', recordKind: 'binding', key: 'r1', payload: Buffer.from(JSON.stringify({ active: true })).toString('base64'),
  }));
  const rel = '陈百强/偏偏喜欢你/01 偏偏喜欢你.wav';
  col.prepare('INSERT INTO local_catalog_assets VALUES(?,?,?,?,?)').run('a1', 'r1', 'sr1', rel, JSON.stringify({
    id: 'a1', libraryRootId: 'r1', sourceRootId: 'sr1', rootRevision: 'rev-1', fileRevision: 'f1', locationRevision: 'l1',
    dev: String(songStat.dev), ino: String(songStat.ino), size: Number(songStat.size), mtimeMs: Number(songStat.mtimeMs),
  }));
  col.prepare('INSERT INTO local_catalog_tracks VALUES(?,?,?)').run('t1', 'a1', JSON.stringify({ id: 't1' }));
  col.prepare('INSERT INTO local_catalog_observations VALUES(?,?,?)').run('o1', 't1', JSON.stringify({
    fields: { title: '偏偏喜欢你', artist: '陈百强', album: '偏偏喜欢你', albumArtist: '陈百强' },
  }));
  col.prepare('INSERT INTO local_scan_file_state VALUES(?,?,?,?,?)').run('r1', rel, 'a1', 't1', JSON.stringify({
    outcome: 'accepted', signature: realSig, readFacts: { technical: { durationSeconds: 66 }, coverEvidence: [] },
  }));
  col.close();

  const store = new LibraryGovernanceStore(govPath);
  t.after(() => store.close());

  let calls = 0;
  let shouldHit = false;
  const fakeLyrics = {
    async findBestSyncedLyrics() {
      calls++;
      if (!shouldHit) return null;
      return {
        id: 'hit-1', source: 'lrclib' as const, sourceLabel: '公开资料', title: '偏偏喜欢你', artist: '陈百强',
        durationMs: 210000, synced: true, score: 98, lrcText: '[00:02.00]愁绪挥不去\n[00:25.00]苦闷散不去\n[02:10.00]偏偏喜欢你',
      };
    },
  } as unknown as import('../src/governance/multi-source-lyrics.js').MultiSourceLyricsResolver;

  const auto = new AutomaticRecognition({
    database: colPath,
    store,
    changed: () => {},
    lyrics: fakeLyrics,
    online: true,
  });
  await auto.refresh(true);
  // 首次运行（未命中）
  await auto.step();
  assert.equal(calls, 1);

  const stateFile = path.join(path.dirname(govPath), 'automatic-recognition.v1.sqlite');
  const st1 = new DatabaseSync(stateFile);
  const afterMiss = st1.prepare("SELECT lyric, checked, retry FROM work WHERE id='t1'").get() as { lyric: number; checked: number; retry: number };
  assert.equal(afterMiss.lyric, 2, '首次未命中必须标记为 lyric=2 (可重试)，不得标为 1');
  assert.equal(afterMiss.checked, 0);
  assert.ok(afterMiss.retry > Date.now() + 6 * 24 * 3600_000, '必须设置约 7 天后重试');

  // 模拟旧版本误标：改成 lyric=1、清除恢复标记后调用 refresh()，应定向恢复为 lyric=2
  st1.exec("UPDATE work SET lyric=1 WHERE id='t1'; DELETE FROM progress WHERE name='lyric_miss_recovery_v1'");
  st1.close();
  await auto.refresh(false);
  const st2 = new DatabaseSync(stateFile);
  const afterRecover = st2.prepare("SELECT lyric FROM work WHERE id='t1'").get() as { lyric: number };
  assert.equal(afterRecover.lyric, 2, '一次性定向恢复必须将历史误标未命中项还原为 lyric=2');

  // 模拟第 8 天到期（retry 设到过去），此时查词应再次触发并写入私有歌词 + lyric=1
  st2.prepare("UPDATE work SET retry=? WHERE id='t1'").run(Date.now() - 1000);
  st2.close();
  shouldHit = true;
  (auto as unknown as { nextLyricsAt: number }).nextLyricsAt = 0;
  await auto.step();
  assert.equal(calls, 2, '第 8 天到期后必须再次触发在线查词');
  assert.ok(store.getLyricsOverride('t1')?.lrcText.includes('偏偏喜欢你'), '第 8 天命中后必须写入私有同步歌词');
  const st3 = new DatabaseSync(stateFile);
  const afterHit = st3.prepare("SELECT lyric FROM work WHERE id='t1'").get() as { lyric: number };
  st3.close();
  assert.equal(afterHit.lyric, 1, '命中后必须标记为 lyric=1 (已完成)');
});

test('复查回归 #5：轻量 NAS 目录探测忽略隐藏噪音并及时发现新增 1/2 级专辑目录', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'mousa-nas-probe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const artistDir = path.join(root, '张国荣');
  const oldAlbum = path.join(artistDir, '1987-Summer Romance');
  mkdirSync(oldAlbum, { recursive: true });
  const pastSec = Math.floor((Date.now() - 120_000) / 1000);
  const sinceMs = Date.now() - 30_000;
  for (const p of [oldAlbum, artistDir, root]) utimesSync(p, pastSec, pastSec);

  // 1. 未发生任何变更 -> false
  assert.equal(await probeDirectoryChangesSince(root, sinceMs, () => true), false);

  // 2. 隐藏系统目录（@eaDir / .Trash）不触发误报
  const eaDir = path.join(artistDir, '@eaDir');
  mkdirSync(eaDir);
  utimesSync(artistDir, pastSec, pastSec);
  utimesSync(root, pastSec, pastSec);
  assert.equal(await probeDirectoryChangesSince(root, sinceMs, () => true), false);

  // 3. 新增二级专辑目录（mtime 更新）-> 立刻返回 true
  const newAlbum = path.join(artistDir, '1988-Virgin Snow');
  mkdirSync(newAlbum);
  assert.equal(await probeDirectoryChangesSince(root, sinceMs, () => true), true);

  // 4. 非静默态（正在播放）立即让步返回 false
  assert.equal(await probeDirectoryChangesSince(root, sinceMs, () => false), false);
});

