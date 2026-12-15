"""核查声学和歌词等关联。仅输出摘要键，旧路径须经同库有据绑定才可追溯。"""
import sys,hashlib,sqlite3,json,unicodedata,gzip,collections
from pathlib import Path
def key(x):
    return hashlib.sha256(json.dumps(x,ensure_ascii=False,separators=(',',':')).encode()).hexdigest()
def nfc(x):return unicodedata.normalize('NFC',x)
def db(p):
    base=Path(sys.argv[2]) if len(sys.argv)>2 else Path.home()/'Library/Application Support/Mousa/data'
    return sqlite3.connect((base/p).as_uri()+('?immutable=1' if len(sys.argv)>2 else '?mode=ro'),uri=True)
def capture():
    cx=db('collection.v1.sqlite')
    gov=db('library-governance.v1.sqlite')
    ids={rid for rid,p in cx.execute("select r.id,json_extract(s.data,'$.path') from local_catalog_roots r join source_roots s on s.id=r.source_root_id")if p in ['/Volumes/RoonMusic-4/RoonMusic/'+k for k in ['华语','欧美','日韩','爵士','古典','纯音乐']]}
    if len(ids)!=6:raise ValueError('根不匹配')
    asset={a:nfc(p)for a,p,r in cx.execute('select asset_id,relative,library_root_id from local_scan_file_state where asset_id is not null')if r in ids}
    cue={key([asset[a],s,e,f])for a,s,e,f in cx.execute("select asset_id,json_extract(data,'$.index01Frames'),coalesce(json_extract(data,'$.endFrames'),lead(json_extract(data,'$.index01Frames'))over(partition by snapshot_id,asset_id order by ordinal)),json_extract(data,'$.framesPerSecond') from local_cue_tracks") if a in asset}
    lyrics=sorted(key(x)for x, in gov.execute('select track_id from lyrics_overrides'))
    links={key(k):key(v)if v else None for k,v in gov.execute("select track_id,primary_track_id from governance_track_source_bindings where source_role != 'primary'")}
    active=set()
    base=Path(sys.argv[2]) if len(sys.argv)>2 else Path.home()/'Library/Application Support/Mousa/data'
    for path in base.glob('recommendations*.sqlite'):
        active.update(key(x[0])for x in db(path.name).execute("select source_entity_id from heart_ledger where source_kind='local' and state='active'"))
    data=dict(lyrics=lyrics,cue=sorted(cue),links=links,hearts=sorted(active))
    with gzip.GzipFile(fileobj=sys.stdout.buffer,mode='wb',compresslevel=1)as out:out.write(json.dumps(data).encode())
def compare(before,after,orig,current,vectors):
    load=lambda p:json.load(gzip.open(p,'rt'))
    old,new=load(before),load(after)
    pre,now=load(orig),load(current)
    oldp={};newp={}
    for d,m in [(pre,oldp),(now,newp)]:
        for k,v in d['rec'].items():
            p=k.split('/',1)[1]
            m.setdefault(p,[]).append(v)
    srcs=[json.loads(x) for x in gzip.open(vectors)]
    def check(d,catalog,paths):
        live={v[1]for k,v in catalog['rec'].items()if k in catalog['files']and v[0]=='visible' and v[1]and v[2]}
        lookup=lambda k:'直接'if k in live else '可沿主源追溯' if d['links'].get(k)in live else '未能追溯'
        ids=set(d['cue']);results={}
        for sid,tid,path,is_cue,start,end,hz in srcs:
            p=nfc(path)
            choices={v[1]for v in paths.get(p,[])+oldp.get(p,[])if v[1]}
            if len(choices)!=1:status='路径歧义'
            else:status=lookup(next(iter(choices)))
            if is_cue and key([p,start,end,hz])not in ids:status='CUE 帧未命中'
            results[key(['声学',sid])]=('声学',status)
        for role,keys in [('歌词',old['lyrics']),('本地红心',old['hearts'])]:
            for k in keys:results[key([role,k])]=(role,lookup(k))
        print('仅统计音源关系中非空但不指向可见主源的记录',sum(x!=None and x not in live for x in d['links'].values()))
        return results
    a=check(old,pre,oldp);b=check(new,now,newp)
    print('施工前',collections.Counter(a.values()))
    print('施工后',collections.Counter(b.values()))
    delta=[(a[k],b[k])for k in a if a[k]!=b[k]]
    print('变化',collections.Counter(delta))
    fail=[k for k in a if a[k][1]in ('直接','可沿主源追溯') and b[k][1]not in ('直接','可沿主源追溯')]
    print('新增不可追溯',len(fail))
    sys.exit(int(bool(fail)))
if __name__=='__main__':
    if sys.argv[1]=='--capture':capture()
    elif sys.argv[1]=='--compare':compare(*sys.argv[2:])
