import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as rest } from 'node:timers/promises';
import type { BackgroundTaskSnapshot } from '@music-bridge/contracts';

export interface ScanScope {
  tracks: Set<string>;
  assets: Set<string>;
  directories: Set<string>;
  neighbors: Set<string>;
  neighborAssets: Set<string>;
}
export interface ScanEntry {
  id: string;
  root: string;
  phase: string;
  visited: number;
  accepted: number;
  rejected: number;
}
const terminal = (job: ScanEntry) => ['completed', 'failed', 'cancelled'].includes(job.phase);

export function scanStatus(jobs: ScanEntry[]): Partial<BackgroundTaskSnapshot> {
  const live = jobs.filter(j => !terminal(j));
  const latest = jobs.at(-1);
  if (!latest) return { state: 'idle', canStart: true };
  const group = live.length ? live : [latest];
  const current = group.reduce((n,j) => n+j.accepted, 0);
  const total = group.reduce((n,j) => n+Math.max(j.visited,j.accepted), 0);
  const state = live.length ? live.every(j => j.phase === 'paused') ? 'paused' : 'running'
    : latest.phase === 'completed' ? 'completed' : latest.phase === 'failed' ? 'error' : 'idle';
  const title = live.length ? (state === 'paused' ? '已暂停' : '扫描中') + ' · ' + live.length + ' 个任务'
    : state === 'error' ? '最近扫描失败' : state === 'idle' ? '最近扫描已取消' : '最近扫描完成';
  return { state, current, total, canStart: !live.length, canStop: false,
    detail: title + ' · 已收录 ' + current.toLocaleString() + ' · 已检查 ' + total.toLocaleString() };
}

// 只读 Owner 已提交的记录。主页轮询只访问任务和根，批次正文只在新任务完成后分段读取。
export function readScans(file: string, dataset: string): ScanEntry[] {
  const db = new DatabaseSync(file, {readOnly:true});
  try {
    db.exec('PRAGMA query_only=ON');
    const entries: ScanEntry[] = [];
    for (const row of db.prepare(`SELECT j.id, j.library_root_id root, j.data FROM local_scan_jobs j
      JOIN local_catalog_roots r ON r.id=j.library_root_id AND r.source_root_id=j.source_root_id
      JOIN source_roots s ON s.id=j.source_root_id
      WHERE j.dataset_id=? AND json_extract(r.data,'$.role')='library' AND json_extract(s.data,'$.authorized')=1
        AND json_extract(r.data,'$.revision')=json_extract(j.data,'$.rootRevision') ORDER BY j.rowid`).iterate(dataset)) {
      const job = JSON.parse(String(row.data));
      entries.push({id:String(row.id), root:String(row.root), phase:job.phase,
        visited:Number(job.progress.visited), accepted:Number(job.progress.accepted), rejected:Number(job.progress.rejected)});
    }
    return entries;
  } finally { db.close(); }
}

export async function scanDelta(file: string, jobs: ScanEntry[], interrupted: () => boolean): Promise<ScanScope | null> {
  const db = new DatabaseSync(file, {readOnly:true});
  const tracks = new Set<string>(), assets = new Set<string>(), directories = new Set<string>();
  try {
    db.exec('PRAGMA query_only=ON');
    // 旧库的管理日志没有 operation 索引。倒序分段找到各根最后一次绑定，避免长时间阻塞播放线程。
    const unresolved = new Set(jobs.map(j => j.root)), active = new Set<string>();
    const chunks = db.prepare(`SELECT request FROM local_catalog_ledger WHERE rowid>? AND rowid<=?
      AND operation='local-library-management-v1' ORDER BY rowid DESC`);
    let end = Number(db.prepare('SELECT max(rowid) n FROM local_catalog_ledger').get()?.n ?? 0);
    while (end > 0 && unresolved.size) {
      if (interrupted()) return null;
      for (const row of chunks.iterate(end-512,end)) {
        const entry = JSON.parse(String(row.request));
        if (entry.kind !== 'chunk' || entry.recordKind !== 'binding' || !unresolved.delete(entry.key)) continue;
        if (JSON.parse(Buffer.from(entry.payload,'base64').toString()).active === true) active.add(entry.key);
      }
      end -= 512;
      await rest(2);
    }
    const page = db.prepare(`SELECT rowid n,id,request,result FROM local_scan_batches
      WHERE job_id=? AND phase='committed' AND rowid>? ORDER BY rowid LIMIT 12`);
    const current = db.prepare(`SELECT track_id,asset_id FROM local_scan_file_state
      WHERE library_root_id=? AND relative=? AND json_extract(data,'$.signature')=? AND json_extract(data,'$.outcome')='accepted'`);
    const latestCue = db.prepare(`SELECT batch_id FROM local_cue_sources WHERE library_root_id=? AND relative=? ORDER BY rowid DESC LIMIT 1`);
    const include = (root:string, relative:string, track:string, asset:string) => {
      tracks.add(track);
      assets.add(asset);
      const dir = path.posix.dirname(relative);
      directories.add(root + '\0' + (dir === '.' ? '' : dir));
    };
    for (const job of jobs) {
      if (!active.has(job.root)) continue;
      let cursor = 0;
      for (;;) {
        if (interrupted()) return null;
        const rows = page.all(job.id,cursor);
        if (!rows.length) break;
        for (const row of rows) {
          cursor = Number(row.n);
          const request = JSON.parse(String(row.request));
          // 新 CUE 可能只更新分轨说明，关联的音频本身全部复用。只采用当前有效的引用。
          for (const cue of request.cueItems ?? []) {
            if (cue.reused || cue.outcome !== 'accepted' || cue.result?.status !== 'ok'
              || latestCue.get(job.root,cue.relative)?.batch_id !== row.id) continue;
            for (const track of cue.result.tracks) {
              const ref = track.assetReference;
              if (ref?.libraryRootId !== job.root) continue;
              const at = current.get(job.root,ref.relative,ref.signature);
              if (at?.track_id && ref.assetId === at.asset_id) include(job.root,ref.relative,String(at.track_id),ref.assetId);
            }
          }
          const items = request.items as {outcome:string;reused:boolean;relative:string;signature:string}[];
          if (!items.some(item => item.outcome === 'accepted' && !item.reused)) continue;
          const files = JSON.parse(String(row.result)).files;
          for (const [i,item] of items.entries()) {
            if (item.outcome !== 'accepted' || item.reused) continue;
            const at = current.get(job.root,item.relative,item.signature);
            if (!at?.track_id || !at.asset_id || files[i]?.trackId !== at.track_id || files[i]?.assetId !== at.asset_id) continue;
            include(job.root,item.relative,String(at.track_id),String(at.asset_id));
          }
        }
        await rest(3);
      }
    }
    // 同目录旧曲只提供专辑、年份与版本证据，不加入执行清单。
    const neighbors = new Set(tracks), neighborAssets = new Set(assets);
    const siblings = db.prepare(`SELECT relative,track_id,asset_id FROM local_scan_file_state
      WHERE library_root_id=? AND relative>=? AND relative<? AND json_extract(data,'$.outcome')='accepted'`);
    let n=0;
    for (const key of directories) {
      if (interrupted()) return null;
      const [root,dir] = key.split('\0') as [string,string];
      const prefix = dir ? dir + '/' : '';
      for (const row of siblings.iterate(root,prefix,dir ? dir+'0' : '\u{10ffff}')) {
        if (!row.track_id || !row.asset_id || String(row.relative).slice(prefix.length).includes('/')) continue;
        neighbors.add(String(row.track_id));
        neighborAssets.add(String(row.asset_id));
      }
      if (++n%16 === 0) await rest(2);
    }
    return {tracks,assets,directories,neighbors,neighborAssets};
  } finally { db.close(); }
}

// 仅保存已消费的扫描编号。运行中退出不会提前确认，恢复时重新过滤已补齐项。
export class ScanFollowup {
  private readonly checkpoint: string;
  private consumed = new Set<string>();
  private initialized = false;
  private stable = '';
  constructor(private readonly file: string, private readonly dataset: string) {
    const key = createHash('sha256').update(dataset).digest('hex').slice(0,32);
    this.checkpoint = path.join(path.dirname(file),'media-scans-v1-' + key + '.json');
  }
  read() { return readScans(this.file,this.dataset); }
  commit(entries: ScanEntry[]) {
    const ids = new Set([...this.consumed,...entries.map(j => j.id)]);
    const tmp = this.checkpoint + '.new';
    fs.writeFileSync(tmp,JSON.stringify([...ids]),{mode:0o600});
    fs.renameSync(tmp,this.checkpoint);
    this.consumed = ids;
    this.stable = '';
  }
  poll() {
    const jobs = this.read();
    if (!this.initialized) {
      if (fs.existsSync(this.checkpoint)) {
        const ids:unknown = JSON.parse(fs.readFileSync(this.checkpoint,'utf8'));
        if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) throw new Error('自动处理记录无法读取');
        this.consumed = new Set(ids);
      } else this.commit(jobs.filter(terminal));
      this.initialized = true;
    }
    const pending = jobs.filter(j => !this.consumed.has(j.id));
    const running = jobs.some(j => !terminal(j));
    const key = running ? '' : pending.map(j => j.id).join(',');
    const ready = !!key && this.stable === key;
    this.stable = key;
    return {pending, running, ready};
  }
  async delta(entries: ScanEntry[], interrupted: () => boolean) {
    const completed = entries.filter(j => j.phase === 'completed');
    if (!completed.length) return;
    return scanDelta(this.file, completed, interrupted);
  }
}
