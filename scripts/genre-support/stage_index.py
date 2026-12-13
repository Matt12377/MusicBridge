"""只读正式数据，在空白私有目录建立证据库副本，不负责安装。"""
from pathlib import Path
import sqlite3,hashlib,struct,json,os
from collections import Counter
os.umask(0o077)
def digest(p):
    with open(p,'rb') as f:
        return hashlib.file_digest(f,'sha256').hexdigest()
def readonly(path):
    conn=sqlite3.connect(path.as_uri()+'?mode=ro',uri=True)
    conn.execute('pragma query_only=on')
    conn.execute('pragma temp_store=memory')
    conn.execute('begin')
    return conn
w=Path.home()/'Library/Application Support/Mousa/data'
name='library-genre-evidence.v2.sqlite'
original=w/name
target=Path(name)
if target.exists() or Path('ready.sha').exists():raise FileExistsError('需要空白输出目录')
info=json.load(open('decisions.json'))
if digest('current.jsonl')!=info['snapshot'] or digest('vectors.bin')!=info['vectors']:
    raise ValueError('快照或索引不一致')
generation=digest('decisions.json')
R=list(map(json.loads,open('current.jsonl')))
if len(R)!=len({r[0] for r in R}):raise ValueError('曲目标识重复')
c=readonly(w/'collection.v1.sqlite')
db=sqlite3.connect(target,uri=True)
db.execute('pragma temp_store=memory')
readonly(original).backup(db)
db.executescript("""
CREATE TABLE acoustic_vectors_v1(track TEXT PRIMARY KEY,asset TEXT NOT NULL,revision TEXT NOT NULL,
 generation TEXT NOT NULL,purpose TEXT NOT NULL CHECK(purpose in ('target','reference')),
 vector BLOB NOT NULL CHECK(length(vector)=1024),signature TEXT NOT NULL,origin INTEGER NOT NULL,
 segments INTEGER NOT NULL,label TEXT) STRICT;
CREATE TABLE acoustic_validation_v1(genre TEXT PRIMARY KEY,tested INTEGER NOT NULL,agree INTEGER NOT NULL,
 generation TEXT NOT NULL) STRICT;
CREATE TABLE acoustic_decisions_v1(track TEXT PRIMARY KEY,asset TEXT NOT NULL,revision TEXT NOT NULL,
 root TEXT NOT NULL,relative TEXT NOT NULL,observation INTEGER NOT NULL,identity TEXT NOT NULL,
 genre TEXT NOT NULL,confidence REAL NOT NULL,generation TEXT NOT NULL,digest TEXT NOT NULL,
 method INTEGER NOT NULL,similarity REAL NOT NULL,votes INTEGER NOT NULL) STRICT;
""")
for g,(n,k) in info['calibration'].items():
    if not (0<=k<=n):raise ValueError('无效统计')
    db.execute('insert into acoustic_validation_v1 values(?,?,?,?)',(g,n,k,generation))
catalog={v[0]:v[1:] for v in c.execute("""select t.id,a.id,a.root_id,a.relative,json_extract(a.data,'$.fileRevision'),
 f.signature,f.rel from local_catalog_tracks t join local_catalog_assets a on t.asset_id=a.id
 join (select asset_id,json_extract(data,'$.signature') signature, relative rel from local_scan_file_state
 where json_extract(data,'$.outcome')='accepted') f on f.asset_id=a.id and f.rel=a.relative""")}
evidence={v[0]:v[1:] for v in db.execute('select track,asset,revision from genre_evidence')}
blocked={v[0] for v in c.execute('select track_id from local_catalog_overrides')}
obs=dict(c.execute('select track_id,max(rowid) from local_catalog_observations group by track_id'))
counts=Counter()
with open('vectors.bin','rb') as f:
    while row:=f.read(1032):
        i,flags=struct.unpack('<II',row[:8])
        r=R[i]
        a=catalog.get(r[0])
        if not a or a[:3]!=(r[1],r[3],r[4]) or a[4:]!=(r[2],r[4]) or r[6] or not a[3] or not r[2]:
            counts['原件身份异常']+=1
            continue
        if evidence.get(r[0])!=(r[1],a[3]):
            counts['文件记录异常']+=1
            continue
        if r[14] and r[15]!='embedded_tag':raise ValueError('参考来源不是文件标签')
        purpose='target' if not r[14] else 'reference'
        vector=row[8:]
        origin=flags&255
        segments=flags>>8
        if origin not in (1,2,3) or segments>3 or (origin==3)!=(segments>0):raise ValueError('未知特征来源')
        db.execute('insert into acoustic_vectors_v1 values(?,?,?,?,?,?,?,?,?,?)',
            (r[0],r[1],a[3],generation,purpose,vector,r[2],origin,segments,r[14]))
        counts[purpose]+=1
        if str(i) not in info['accepted']:continue
        if not obs.get(r[0]):
            counts['缺观察记录']+=1
            continue
        if r[0] in blocked:
            counts['已手动覆盖']+=1
            continue
        g,rule,sim,votes,margin=info['accepted'][str(i)]
        n,k=info['calibration'][g]
        if n<50 or k/n<(0.975 if g=='pop' else 0.94) or purpose!='target':raise ValueError('判断校准失败')
        score={1:.72,2:.76,3:.8,4:.82,5:.74,6:.73,7:.71}[rule]
        db.execute('insert into acoustic_decisions_v1 values(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
            (r[0],r[1],a[3],r[3],r[4],obs[r[0]],r[20],g,score,generation,hashlib.sha256(vector).hexdigest(),rule,sim,votes))
        counts['发布']+=1
print(counts)
if counts['target']!=info['targets'] or counts['reference']!=info['references']:raise ValueError('原始快照已变更，请重新核查')
db.commit()
db.execute('attach database ? as prior',(original.as_uri()+'?mode=ro',))
for tbl in ['genre_evidence','style_support_v1']:
    for left,right in [('main','prior'),('prior','main')]:
        if db.execute(f'select * from {left}.{tbl} except select * from {right}.{tbl} limit 1').fetchone():
            raise ValueError('既有证据发生变化')
    print(tbl,db.execute(f'select count(*) from main.{tbl}').fetchone()[0])
if db.execute('pragma main.integrity_check').fetchone()[0]!='ok':raise ValueError('证据库不完整')
print(db.execute('select genre,count(*) from acoustic_decisions_v1 group by genre').fetchall())
db.close()
c.close()
with open('ready.sha','x') as f:print(digest(target),file=f)
print('原始记录对账及完整性检查通过')
