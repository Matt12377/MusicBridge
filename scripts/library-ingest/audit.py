import ctypes as ct,os,struct,sys,json,gzip,time,stat,concurrent.futures,collections
base='/Volumes/RoonMusic-4/RoonMusic'
roots=['华语','欧美','日韩','爵士','古典','纯音乐']
bulk=ct.CDLL(None,use_errno=True).getattrlistbulk
bulk.argtypes=[ct.c_int,ct.c_void_p,ct.c_void_p,ct.c_size_t,ct.c_uint64];bulk.restype=ct.c_int
def listing(sub):
 fd=os.open(base+'/'+sub,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
 try:
  buf=ct.create_string_buffer(128*1024);attrs=struct.pack('=HHIIIII',5,0,0xa2000c09,0,0,512,0)
  rows=[]
  while True:
   n=bulk(fd,attrs,buf,len(buf),0)
   if n<0:raise OSError(ct.get_errno(),os.strerror(ct.get_errno()))
   if n==0:return rows
   p=0
   for _ in range(n):
    ln,c,_,_,f,_=struct.unpack_from('=6I',buf,p);o=p+24
    assert ln>=28 and ln+p<=len(buf) and c&1
    err=0
    if c&0x20000000:err=struct.unpack_from('=I',buf,o)[0];o+=4
    offset,length=struct.unpack_from('=iI',buf,o)
    assert o+offset+length<=ln+p and length>0
    name=os.fsdecode(buf[o+offset:o+offset+length-1]);o+=8
    assert name not in ('.','..','') and '/'not in name and '\0' not in name
    def pop(fmt):
     nonlocal o
     vals=struct.unpack_from('='+fmt,buf,o);o+=struct.calcsize('='+fmt)
     return vals[0] if len(vals)==1 else vals
    typ=pop('I') if c&8 else 0
    mt=pop('qq') if c&1024 else None
    ch=pop('qq') if c&2048 else None
    ino=pop('q') if c&0x02000000 else None
    size=pop('q') if f&512 else None
    assert o<=p+ln
    rows.append((sub+'/'+name,typ,ino,size,mt[0]*1000000000+mt[1] if mt else None,ch[0]*1000000000+ch[1] if ch else None,err))
    p+=ln
 finally:os.close(fd)
# 数据库查询在当前 Mac 执行，只向标准输出发送相对路径、统计及单向摘要。
import sqlite3, pathlib, subprocess, hashlib, unicodedata, argparse
from pathlib import Path
def nfc(s):return unicodedata.normalize('NFC',s)
def sha(v):
    return hashlib.sha256(json.dumps(v,separators=(',',':'),ensure_ascii=False).encode()).hexdigest()
def inventory():
    stack=collections.deque(roots);found={};retry=[];failed=[]
    def fetch(d):
        for i in range(3):
            try:return listing(d)
            except OSError as ex:
                if i==2:return [(d,0,None,None,None,None,ex.errno)]
                time.sleep(0.4)
    with concurrent.futures.ThreadPoolExecutor(2)as pool:
        for attempt in range(5):
            if attempt:time.sleep(attempt);stack.extend(retry);retry=[]
            while stack:
                paths=[stack.popleft()for _ in range(min(8,len(stack)))]
                for batch in pool.map(fetch,paths):
                    for p,typ,ino,size,mt,ch,err in batch:
                        if err or not typ:retry.append(p)
                        elif typ==2:stack.append(p)
                        elif typ==1:
                            name=nfc(p)
                            if name in found:raise ValueError('目录路径规范化冲突')
                            found[name]=(size,mt,ch,ino)
                        else:failed.append(p)
            print('盘点轮次',attempt,'文件',len(found),'重试',len(retry),'非普通',len(failed),file=sys.stderr,flush=True)
            if not retry:break
    if retry or failed:raise RuntimeError('未读取目录或链接 '+str(len(retry)+len(failed)))
    return found
def open_db(p):
    uri=p.resolve(strict=True).as_uri()+'?mode=ro'
    if not Path(str(p)+'-shm').exists():
        if any(t.exists()and t.stat().st_size for t in (Path(str(p)+'-wal'),Path(str(p)+'-journal'))):raise RuntimeError('数据库有未提交日志')
        uri+='&immutable=1'
    db=sqlite3.connect(uri,uri=True,timeout=1)
    db.execute('PRAGMA query_only=ON');db.execute('PRAGMA temp_store=MEMORY')
    return db
def capture():
    root=Path.home()/'Library/Application Support/Mousa/data'
    files=inventory()
    # 媒体子进程可能在枚举途中退出。只采信一次完整成功的进程快照。
    for attempt in range(4):
        ids=subprocess.check_output(['pgrep','-f','^/Applications/Mousa.app/Contents/'],text=True).split()
        try:
            opened=subprocess.check_output(['lsof','-nP','-p',','.join(ids),'-Fn'],text=True).splitlines()
            break
        except subprocess.CalledProcessError:
            if attempt==3:raise
            time.sleep(.25)
    catalogs=[p for p in root.glob('artist-search/*/catalog.sqlite') if 'n'+str(p) in opened]
    if len(catalogs)!=1:raise RuntimeError('未定位到正在使用的唯一索引，请等待启动完成')
    cat=open_db(root/'collection.v1.sqlite');gov=open_db(root/'library-governance.v1.sqlite');idx=open_db(catalogs[0])
    progress=lambda:[cat.execute('select max(rowid) from local_catalog_ledger').fetchone()[0],idx.execute("select json_extract(value,'$.highWater')from state where key='source'").fetchone()[0]]
    start=progress()
    keys={};stats={};ext={'.flac','.m4a','.mp3','.wav','.wave','.aif','.aiff','.ape','.dsf','.dff','.mp4','.aac','.alac','.ogg','.wma','.opus','.caf','.wv','.mp2','.mka','.tta','.dsd','.aifc'}
    def add(db,label,sql):
        keys[label]=sorted(sha(row) for row in db.execute(sql));stats[label]=len(keys[label])
    add(gov,'lyrics','select track_id from lyrics_overrides')
    add(gov,'covers','select album_key,root_id,relative_dir from artwork_overrides')
    add(gov,'pins','select group_key,root_id,relative_dir from album_primary_edition')
    add(gov,'locked','select work_key,primary_root_id,primary_relative_dir from governance_album_works where pinned_by_user=1')
    add(open_db(root/'music-analysis.v1.sqlite'),'analysis','select source_entity_id from track_music_analysis')
    add(open_db(root/'mobile-devices/playback-history.v1.sqlite'),'historyNodes','select hash from nodes')
    active=[]
    for p in sorted(root.glob('recommendations*.sqlite')):
        db=open_db(p)
        for r in db.execute("SELECT account_domain,recording_id,source_kind,source_entity_id,entity_level FROM heart_ledger where state='active'"):
            active.append(sha((p.name,*r)))
    keys['hearts']=sorted(active);stats['hearts']=len(active)
    vectors=[]
    # 每次更新均保留上一代文件，不能把历史副本累加到在用向量，也不能用旧版补齐缺口。
    index=root/'recommendations-index'
    pointer=index/'current.json'
    marker=pointer.read_bytes()
    active=json.loads(marker)['dir']
    if not isinstance(active,str) or not active or active.startswith('.') or Path(active).name!=active:
        raise ValueError('当前声学索引代次无效')
    generation=index/active
    if generation.resolve(strict=True)!=generation:raise ValueError('当前声学索引路径异常')
    for p in [generation/'audio_features.v1.sqlite']:
        db=open_db(p);num=db.execute('select count(*) from acoustic_tracks').fetchone()[0]
        stats['clapGeneration']=active
        if db.execute('select count(distinct source_entity_id) from acoustic_tracks').fetchone()[0]!=num:
            raise ValueError('声学索引身份重复')
        meta=json.loads(p.with_name('manifest.json').read_text());width=2*int(meta['embeddingDim'])
        with p.with_name('embeddings_fp16.bin').open('rb')as f:
            if os.fstat(f.fileno()).st_size!=width*num:raise ValueError('向量文件尺寸不符')
            for i,k in db.execute('select row_index,source_entity_id from acoustic_tracks order by row_index'):
                f.seek(i*width);b=f.read(width)
                if len(b)!=width:raise ValueError('声学向量不完整')
                vectors.append(sha([k,hashlib.sha256(b).hexdigest()]))
    if pointer.read_bytes()!=marker:raise ValueError('采集期间声学代次变化，请重试')
    keys['clap']=sorted(vectors);stats['clap']=len(vectors)
    rids={rid:p[len(base)+1:] for rid,p in cat.execute("select r.id,json_extract(s.data,'$.path') from local_catalog_roots r join source_roots s on s.id=r.source_root_id") if p in [base+'/'+a for a in roots]}
    if len(rids)!=6 or set(rids.values())!=set(roots):raise ValueError('六库根不匹配')
    vis={tid:aid for tid,aid in idx.execute('select t.id,a.id from tracks t join members m on m.track_id=t.id join albums a on a.id=m.album_id')}
    hidden={r[0]:r[1] for r in gov.execute("select track_id,source_role from governance_track_source_bindings where source_role!='primary'")}
    stats.update(tracks=idx.execute('select count(*)from tracks').fetchone()[0],albums=idx.execute('select count(*)from albums').fetchone()[0],members=idx.execute('select count(*)from members').fetchone()[0],linked=len(vis),artists=idx.execute('select count(*)from artists').fetchone()[0],wrongSummary=idx.execute("select count(*)from albums a where json_extract(payload,'$.trackCount') IS NOT (select count(*)from members m where m.album_id=a.id)").fetchone()[0])
    columns={r[1]for r in idx.execute('pragma table_xinfo(albums)')}
    stats['wrongColumn']=idx.execute('select count(*) from albums a where a.track_count is not (select count(*)from members m where m.album_id=a.id)').fetchone()[0] if 'track_count' in columns else -1
    rec={};ph={k:v for k,v in files.items()if Path(k).suffix.lower()in ext}
    for rid,p,tid,oc,sg in cat.execute("select library_root_id,relative,track_id,json_extract(data,'$.outcome'),json_extract(data,'$.signature') from local_scan_file_state"):
        if rid not in rids:continue
        k=nfc(rids[rid]+'/'+p)
        if k in rec:raise ValueError('重复扫描路径')
        rec[k]=['visible' if tid in vis else hidden.get(tid,oc),sha(tid)if tid else None,sha(vis[tid])if tid in vis else None,sg]
        if k in files:ph[k]=files[k]
    stat=collections.Counter(v[0] for k,v in rec.items() if k in ph)
    stats.update(paths=len(ph),entries=len(files),unregistered=len(ph.keys()-rec.keys()),goneVisible=sum(k not in ph and v[0]=='visible' for k,v in rec.items()),unlinkedVisible=len(vis)-sum(v[0]=='visible' for v in rec.values()),zero=sum(v[0]==0 for v in ph.values()),**stat)
    if start!=progress():raise RuntimeError('扫描水位变化，请在本轮结束后重试')
    return dict(at=time.strftime('%F %T'),stats=stats,progress=start,keys=keys,files=files,rec=rec)
def compare(cur,prev,plan):
    stats=cur['stats'];fails=[]
    for k,n in dict(clap=143980,analysis=143980,lyrics=16400,hearts=1215,historyNodes=54350,pins=1443,covers=119).items():
        if stats[k]<n:fails.append(k+' 低于基线')
    for k in ['unregistered','goneVisible','unlinkedVisible','zero','wrongSummary','wrongColumn']:
        if stats[k]:fails.append(k+' '+str(stats[k]))
    if stats['linked']!=stats['tracks']or stats['members']!=stats['tracks']or cur['progress'][0]!=cur['progress'][1]:fails.append('索引未追平')
    if prev:
        for k,v in prev['keys'].items():
            absent=collections.Counter(v)-collections.Counter(cur['keys'][k])
            if absent:fails.append(k+' 缺少原记录 '+str(sum(absent.values())))
        excepted=set(plan.get('changes',[]))
        mutations=[k for k,v in prev['files'].items() if k not in excepted and cur['files'].get(k)!=v]
        rekey=[k for k,v in prev['rec'].items()if k not in excepted and v[0]=='visible' and v[:2]!=cur['rec'].get(k,[])[:2]]
        additions=set(cur['files'])-set(prev['files'])-excepted
        if additions:fails.append('非目标新增 '+str(len(additions)))
        if mutations:fails.append('非目标变更 '+str(len(mutations)))
        if rekey:fails.append('非目标曲目身份变化 '+str(len(rekey)))
    rescued=plan.get('rescued',[])
    if rescued:
        verified=[k for k in rescued if k in cur['files'] and cur['rec'].get(k,[None])[0]=='visible' and cur['rec'][k][1]and cur['rec'][k][2]]
        print('救活目录与文件',len(set(str(Path(k).parent)for k in verified)),len(verified),'目标',len(rescued))
        if len(verified)!=len(rescued) or len(set(str(Path(k).parent)for k in verified))!=18:fails.append('救活文件或目录不全')
    return fails
if __name__=='__main__':
    ap=argparse.ArgumentParser(description='M2 Max 六库只读核查。历史按 nodes 身份计，另验播放记录可用性。')
    ap.add_argument('--capture',action='store_true');ap.add_argument('--before');ap.add_argument('--after');ap.add_argument('--plan')
    a=ap.parse_args()
    if a.capture:
        with gzip.GzipFile(fileobj=sys.stdout.buffer,mode='wb',compresslevel=2)as g:g.write(json.dumps(capture(),ensure_ascii=False,separators=(',',':')).encode())
    else:
        load=lambda p:json.load(gzip.open(p,'rt'))
        cur=load(a.after) if a.after else capture()
        failures=compare(cur,load(a.before)if a.before else None,json.loads(Path(a.plan).read_text())if a.plan else {})
        print(cur['at'],cur['stats'],cur['progress'],failures)
        sys.exit(int(bool(failures)))
