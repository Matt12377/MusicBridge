import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { SUPPORTED_EXTENSIONS } from '../audio-engine/local-loudness-candidates.js';
import type { LibraryGovernanceStore, TrackGovernanceOverlayRecord } from './store.js';

export interface IdleLoudness {
  ready(): boolean;
  measured(ids: readonly string[]): Set<string>;
  launch(ids: ReadonlySet<string>, stop: ()=>boolean): Promise<boolean>;
}

interface Projection {
  rootsById: ReadonlyMap<string,{automatic?:boolean}>;
  tracksById: ReadonlyMap<string,{rootId:string;relative:string;assetId:string;hasOverride?:boolean}>;
  overlays: ReadonlyMap<string,TrackGovernanceOverlayRecord>;
  resolved: ReadonlyMap<string,{primaryGenre?:string;genreSource?:string;genreConfidence?:number;subGenres:readonly string[]}>;
}

// 用扫描已接收的文件作分页依据。补全失败不改变曲库事实，下一轮仍可重新核对。
export class IdleBackfill {
  private genreCursor = 0;
  private nextGenre = 0;
  private nextAudio = 0;
  private readonly failedAudio = new Map<string, number>();
  private readonly key: string;
  constructor(private readonly file:string, dataset:string, private readonly store:LibraryGovernanceStore,
    private readonly changed:()=>void, private readonly audio?:IdleLoudness) {
    this.key='idle_loudness_cursor_v1_'+dataset;
  }

  private page(view:Projection, after:number, limit:number) {
    const db=new DatabaseSync(this.file,{readOnly:true,allowExtension:false});
    try {
      db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=50');
      const rows=db.prepare(`SELECT rowid AS pos,track_id,asset_id,library_root_id,relative,
        json_extract(data,'$.outcome') AS outcome FROM local_scan_file_state WHERE rowid>? ORDER BY rowid LIMIT ?`).all(after,limit);
      const tracks=new Map<string,number>();
      for(const row of rows) {
        const id=String(row.track_id), t=view.tracksById.get(id), old=view.overlays.get(id);
        if(!t || row.outcome!=='accepted' || !view.rootsById.get(t.rootId)?.automatic ||
           row.asset_id!==t.assetId || row.library_root_id!==t.rootId || row.relative!==t.relative ||
           old?.role==='whole_disc_master' || old?.role==='sacd_iso_master') continue;
        tracks.set(id,Number(row.pos));
      }
      return {tracks, end:rows.length<limit ? 0 : Number(rows[rows.length-1]!.pos)};
    } finally {db.close();}
  }

  private genres(view:Projection, stop:()=>boolean) {
    const page=this.page(view,this.genreCursor,1024);
    const patches:Parameters<LibraryGovernanceStore['applyOverlayBatch']>[0]['patches'][number][]=[];
    let cursor=page.end;
    for(const [trackId,pos] of page.tracks) {
      const old=view.overlays.get(trackId), result=view.resolved.get(trackId);
      if(old?.primaryGenre || view.tracksById.get(trackId)?.hasOverride ||
        old?.genreSource==='manual' || /manual|user[-_]|locked|hand-edit|人工|手动/iu.test(old?.ruleSource??'')) continue;
      const source=result?.genreSource, confidence=result?.genreConfidence;
      if(!result?.primaryGenre || !source || !confidence ||
        !['embedded_tag','album_evidence','online_db','clap_coreml','dir_prior'].includes(source) ||
        confidence < (source==='dir_prior' ? 0.85 : 0.8)) continue;
      patches.push({trackId, primaryGenre:result.primaryGenre, subGenres:result.subGenres, genreConfidence:confidence,
        genreSource:source, confidence:old?.confidence??confidence, ruleSource:old?.ruleSource??'dual-axis:'+source});
      if(patches.length===256) {cursor=pos;break;}
    }
    if(stop()) return;
    if(patches.length) {
      this.store.applyOverlayBatch({action:'classify-genre-language',title:'空闲补齐缺失流派',patches});
      this.changed();
    }
    this.genreCursor=cursor;
    if(!cursor) this.nextGenre=Date.now()+3600_000;
  }

  async step(view:Projection, stop:()=>boolean):Promise<number> {
    if(stop()) return 10_000;
    if(Date.now()>=this.nextGenre) this.genres(view,stop);
    const wait=Date.now()<this.nextGenre ? 4000 : 3000;
    if(!this.audio?.ready() || Date.now()<this.nextAudio || stop()) return wait;
    const now=Date.now();
    for (const [id, until] of this.failedAudio) {
      if (until <= now) this.failedAudio.delete(id);
    }
    const after=Number(this.store.getSetting(this.key));
    const page=this.page(view,Number.isSafeInteger(after)&&after>0 ? after : 0,512);
    const known=this.audio.measured([...page.tracks.keys()]);
    const missing=new Set<string>();
    let cursor=page.end;
    for(const [id,pos] of page.tracks) {
      if(known.has(id) || this.failedAudio.has(id) || !SUPPORTED_EXTENSIONS.has(path.extname(view.tracksById.get(id)!.relative).toLowerCase())) continue;
      missing.add(id);
      if(missing.size===16) {cursor=pos;break;}
    }
    if(stop()) return wait;
    if(missing.size) {
      const completed = await this.audio.launch(missing,stop);
      if (!completed) return 15_000;
      const afterMeasured = this.audio.measured([...missing]);
      const cooldownUntil = Date.now() + 3600_000;
      for (const id of missing) {
        if (!afterMeasured.has(id)) this.failedAudio.set(id, cooldownUntil);
      }
    }
    if(stop()) return wait;
    this.store.setSetting(this.key,String(cursor));
    if(!cursor) this.nextAudio=Date.now()+3600_000;
    return missing.size ? wait : 700;
  }
}
