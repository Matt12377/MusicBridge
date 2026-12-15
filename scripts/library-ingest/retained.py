"""只读比较冷备与现库。对外只输出不可逆摘要和合计，不导出歌词、账号数据和听歌记录。"""
import sys,sqlite3,json,hashlib,gzip,collections
from pathlib import Path
def fingerprint(r):
    h=hashlib.sha256()
    for v in r:
        x=v if isinstance(v,bytes) else json.dumps(v,ensure_ascii=False).encode()
        h.update(len(x).to_bytes(8,'big'))
        h.update(x)
    return h.hexdigest()
def read(p):
    anchor=Path(p) if p else Path.home()/'Library/Application Support/Mousa/data'
    def connect(name):
        file=anchor/name
        if not file.is_file() or file.is_symlink():raise RuntimeError('缺少原始库')
        cx=sqlite3.connect(file.as_uri()+('?immutable=1' if p else '?mode=ro'),uri=True)
        cx.execute('PRAGMA query_only=ON')
        return cx
    data={}
    def collect(name,c,sql):
        data[name]=sorted(fingerprint(r) for r in c.execute(sql))
    gov=connect('library-governance.v1.sqlite')
    for name,t in [('逐首歌词','lyrics_overrides'),('手选封面','artwork_overrides'),('版本偏好','album_primary_edition')]:
        collect(name,gov,'select * from '+t)
    db=connect('mobile-devices/playback-history.v1.sqlite')
    collect('历史节点内容',db,'select hash,data from nodes')
    collect('历史归档',db,'select id,snapshot,sealed from archives')
    collect('历史定位',db,'select * from locators')
    collect('分析身份',connect('music-analysis.v1.sqlite'),'select source_entity_id,recording_id from track_music_analysis')
    for i,pth in enumerate(sorted(anchor.glob('recommendations*.sqlite'))):
        db=connect(pth.name)
        collect('家庭成员红心'+str(i+1),db,"select account_domain,recording_id,source_kind,source_entity_id,entity_level from heart_ledger where state='active'")
    return data
if __name__=='__main__':
    if sys.argv[1]=='--compare':
        a,b=[json.load(gzip.open(p,'rt'))for p in sys.argv[2:4]]
        loss=0
        for name,v in a.items():
            u=b.get(name,[])
            n=sum((collections.Counter(v)-collections.Counter(u)).values())
            print(name,len(v),len(u),'旧记录缺失或变化',n)
            loss+=n
        sys.exit(int(loss!=0))
    with gzip.GzipFile(fileobj=sys.stdout.buffer,mode='wb',compresslevel=1)as out:
        out.write(json.dumps(read(sys.argv[2] if len(sys.argv)>2 else None),ensure_ascii=False).encode())
