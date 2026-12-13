"""从已授权库根读取已登记且签名一致的 CUE 头和曲表。音乐文件只读，绝不打开 CUE 内的 FILE 路径。"""
from pathlib import Path
import sqlite3,json,collections,base64,os,stat,re,concurrent.futures as cf,sys
os.umask(0o077)
base=Path(sys.argv[1]).resolve(strict=True)
w=Path.home()/'Library/Application Support/Mousa/data'
c=sqlite3.connect((w/'collection.v1.sqlite').as_uri()+'?mode=ro',uri=True)
c.execute('pragma query_only=on')
c.execute('pragma temp_store=memory')
live=set()
for raw, in c.execute("select request from local_catalog_ledger where operation='local-library-management-v1' order by rowid"):
    v=json.loads(raw)
    if v.get('recordKind')=='binding' and v['kind']=='chunk':
        if json.loads(base64.b64decode(v['payload']))['active']:live.add(v['key'])
        else:live.discard(v['key'])
roots={}
for rid,data in c.execute("select r.id,s.data from local_catalog_roots r join source_roots s on r.source_root_id=s.id"):
    s=json.loads(data)
    p=Path(s['path'])
    if rid in live and s['authorized'] and base in p.parents and p.resolve(strict=True)==p:roots[rid]=p.relative_to(base)
if not roots:raise ValueError('无有效入口')

dirs=collections.defaultdict(set)
for row in open('current.jsonl'):
 r=json.loads(row)
 if r[14] is None:dirs[r[3],str(Path(r[4]).parent)].add(r[4])
jobs=[]
for rid,rel,sig in c.execute("select library_root_id,relative,json_extract(data,'$.item.signature') from local_cue_sources"):
 if rid in roots and (rid,str(Path(rel).parent)) in dirs and rel.lower().endswith('.cue') and sig:jobs.append((rid,rel,sig))
print(len(jobs))
def go(job):
 rid,rel,sig=job
 f=base/roots[rid]/rel
 try:
  if f.resolve(strict=True)!=f or base/roots[rid] not in f.parents or not stat.S_ISREG(f.lstat().st_mode):return 'skip'
  with os.fdopen(os.open(f,os.O_RDONLY|os.O_NOFOLLOW),'rb') as fh:
   st=os.fstat(fh.fileno())
   if not stat.S_ISREG(st.st_mode) or st.st_size>262144 or [st.st_size,st.st_mtime_ns,st.st_ctime_ns]!=list(map(int,sig.split(':')[2:])):return 'diff'
   b=fh.read(262145)
   st2=os.fstat(fh.fileno())
   if (st.st_size,st.st_mtime_ns,st.st_ctime_ns)!=(st2.st_size,st2.st_mtime_ns,st2.st_ctime_ns):return 'diff'
  enc='utf-16' if b[:2] in [b'\xff\xfe',b'\xfe\xff'] else 'utf-8-sig'
  try:t=b.decode(enc)
  except:
   try:t=b.decode('gb18030')
   except:return 'encoding'
  hdr=re.split(r'(?im)^\s*TRACK\s+',t)[0]
  g=re.findall(r'(?im)^\s*REM\s+GENRE[ \t]+([^\r\n]+)',hdr)
  if len(g)!=1:return 'no'
  genre=g[0].strip().strip('"')
  if len(genre)>65:return 'no'
  return [rid,rel,sig,genre,t]
 except Exception:return 'skip'
stats=collections.Counter()
with cf.ThreadPoolExecutor(max_workers=5) as pool,open('cue.jsonl','x') as out:
 for v in pool.map(go,jobs):
  if type(v)==str:stats[v]+=1
  else:stats[v[3]]+=1;out.write(json.dumps(v,ensure_ascii=False)+'\n')
print('匹配目录内的 CUE 数',sum(stats.values()))
