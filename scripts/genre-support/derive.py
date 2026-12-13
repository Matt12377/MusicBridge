"""在独立目录执行。只读绑定的现库、已经发布的声学索引和经过检查的 CUE。
以当前版本服务导出的单曲为范围，只生成新证据副本，不替换线上文件。
依赖 Python 3.11+ 和 NumPy 2。控制台只输出统计。所有快照和候选库均为私有资料。
"""
import json,sqlite3,os,hashlib,unicodedata as un,re
from pathlib import Path
from collections import Counter,defaultdict
import numpy as np
os.umask(0o077)
w=Path.home()/'Library/Application Support/Mousa/data'
def readonly(f):
    db=sqlite3.connect(f.as_uri()+'?mode=ro',uri=True,timeout=3)
    db.execute('pragma query_only=on')
    db.execute('pragma trusted_schema=off')
    db.execute('pragma temp_store=memory')
    return db
p=w/'recommendations-index'
def current():
    key=json.loads((p/'current.json').read_text())['dir']
    f=(p/key).resolve(strict=True)
    if f.parent!=p:raise ValueError('索引目录越界')
    return f
cur=current()
a=readonly(cur/'audio_features.v1.sqlite')
g=readonly(w/'library-governance.v1.sqlite')
c=readonly(w/'collection.v1.sqlite')
c.execute('BEGIN')
def norm(t):return re.sub(r'\s+',' ',un.normalize('NFKC',t or '').casefold().strip())
def parse(a):
 d=json.loads(a)
 return d[0] if len(d)==1 else '+'.join(d)
dur={aid:(p,ms) for aid,p,ms in g.execute("select asset_id,relative,duration_ms from duration_cache")}
R=[json.loads(l) for l in open('current.jsonl')]
freq=Counter(r[4] for r in R)
ad=defaultdict(list)
for t in a.execute('select relative_path,row_index,title,artists_json,album,year,duration_ms,audio_format,edition_label,primary_genre,genre_confidence,genre_sources_json,is_cue_segment from acoustic_tracks where is_cue_segment=0'):
 ad[t[0]].append(t)
def flags(r):
 p=r[4]
 if freq[p]!=1 or len(ad.get(p,()))!=1:return ()
 rel,j,ti,ar,al,yr,ms,fmt,ed,ge,score,src,cue=ad[p][0]
 ar=parse(ar)
 dm=dur.get(r[1])
 t=r[12] or (dm[1] if dm and dm[0]==p else None)
 def match(b,*ix):return bool(b and any(norm(b)==norm(r[i]) for i in ix))
 return (bool(t and ms and abs(t-ms)<=500),match(ti,7,17),match(ar,8,18),match(al,9,19),not (yr and r[10] and r[10]!=yr),not(ed and r[11] and norm(ed)!=norm(r[11])),norm(fmt)==norm(r[5]))
def test(r):return int.from_bytes(hashlib.sha256((norm(r[8])+'|'+norm(r[9])).encode()).digest()[:4],'big')%4==0
def sel(r):
 f=flags(r)
 if not f or r[6] or not all(f[1:]):return False
 return bool(r[7] and r[8] and r[9] and r[1] in dur and dur[r[1]][0]==r[4] and 30000<=dur[r[1]][1]<=1200000 and (f[0] or (ad[r[4]][0][6] is None and len(r[4].split('/'))>=3)))
ids=np.array([i for i,r in enumerate(R) if sel(r)])
X=np.memmap(cur/'embeddings_fp16.bin',dtype='<f2',mode='r').reshape((-1,512))
idx=np.array([ad[R[i][4]][0][1] for i in ids])
if len(X)!=a.execute('select count(*) from acoustic_tracks').fetchone()[0] or len(set(map(int,idx)))!=len(idx) or np.min(idx)<0:raise ValueError('索引行号异常')
rows=X[idx].astype('f')
norms=np.linalg.norm(rows,axis=1)
valid=np.isfinite(norms)&(np.abs(norms-1)<0.015)
ids=ids[valid]
rows=rows[valid]/norms[valid,None]
print('行数',len(rows),flush=True)
def nearest(T,Q,k):
 print('目标、参考',len(Q),len(T),flush=True)
 ref=np.ascontiguousarray(rows[T].T)
 if len(T)<k:return
 for j in range(0,len(Q),256):
  sims=rows[Q[j:j+256]]@ref
  I=np.argpartition(sims,-k,axis=1)[:,-k:]
  V=np.take_along_axis(sims,I,axis=1)
  order=np.argsort(-V,axis=1)
  yield from zip(ids[Q[j:j+256]],ids[T[np.take_along_axis(I,order,axis=1)]],np.take_along_axis(V,order,axis=1))
A=[norm(r[8]) for r in R]
L=[norm(r[9]) for r in R]
S=[norm(r[7]) for r in R]
Y=[r[14] for r in R]
D=[r[4].rpartition('/')[0] for r in R]
def credible(t):
 return bool(t and t not in ('群星','unknown','various artists','va','未知','unknown artist','various','合辑','艺人','artist','群星合辑','v.a.') and not t.startswith(('track ','track0','未知')))
def support(i,js,ss):
 if not credible(A[i]) or not credible(S[i]) or ss[0]<.88:return
 # 近邻按艺人、曲名去重，重复抓轨不增加票数
 known={}
 best=0.0
 for k,j in enumerate(js):
  if D[j]==D[i] or (A[i]==A[j] and L[i]==L[j]) or ss[k]<.85 or not credible(A[j]) or not credible(S[j]):continue
  if (A[j],S[j]) in known:
   if Y[known[A[j],S[j]]]!=Y[j]:return
   continue
  best=max(best,ss[k])
  known[A[j],S[j]]=j
  if len(known)==10:break
 if not known or best<.88:return
 js=list(known.values())
 top,n=Counter(Y[j] for j in js).most_common(1)[0]
 albumN=len(set((A[j],L[j]) for j in js if Y[j]==top))
 same=sum(A[j]==A[i] and Y[j]==top for j in js)
 if any(Y[j]!=top for j in js[:3]):return
 if len(js)>=8 and n>=.9*len(js) and albumN>=3 and same>=2:return top,'artist'
 if len(js)>=8 and n>=.9*len(js) and albumN>=3 and best>=.95 and same>=1:return top,'singer'
 if len(js)>=8 and n==len(js) and albumN>=4 and best>=.96 and top!='pop':return top,'pure'
 return
# 用艺人及专辑名整组留出。同作品的其他版本至多贡献一票，参考只取文件标签。
def predict(check):
    train=np.array([j for j,i in enumerate(ids) if R[i][15]=='embedded_tag' and (not check or not test(R[i]))],dtype=int)
    query=np.array([j for j,i in enumerate(ids) if ((R[i][15]=='embedded_tag' and test(R[i])) if check else not Y[i])],dtype=int)
    votes=defaultdict(Counter)
    works=defaultdict(set)
    for j in ids[train]:
        works[A[j],S[j]].add(Y[j])
    for (artist,song),labels in works.items():
        if len(labels)==1 and credible(song):votes[artist][next(iter(labels))]+=1
    known=set(ids[train])
    out={}
    soft={}
    for i,js,ss in nearest(train,query,40):
        if credible(A[i]) and credible(S[i]) and flags(R[i])[0]:
            pool={}
            for j,s in zip(js,ss):
                if D[i]==D[j] or (A[i]==A[j] and L[i]==L[j]) or s<.85:continue
                pool.setdefault((A[j],S[j]),j)
                if len(pool)>=12:break
            if len(pool)>=7 and next((s for j,s in zip(js,ss) if j==next(iter(pool.values()))),0)>=.91:
                v,n=Counter(Y[j] for j in pool.values()).most_common(1)[0]
                if (n>=len(pool)*.83 and Y[next(iter(pool.values()))]==v and
                        not works[A[i],S[i]]-{v} and votes[A[i]][v]>=max(5,sum(votes[A[i]].values())*.8) and
                        len({(A[j],L[j]) for j in pool.values() if Y[j]==v})>=3):
                    soft[i]=v
        res=support(i,js,ss)
        # 相同曲名仍可能是改编、现场或重录，需声学高度相似且时长接近。仅判断风格。
        if credible(A[i]) and credible(S[i]) and len(works[A[i],S[i]])==1 and flags(R[i])[0]:
            direct=next((j for j,v in zip(js,ss) if v>=.975 and A[j]==A[i] and S[j]==S[i] and D[j]!=D[i] and L[i]!=L[j] and abs(dur[R[i][1]][1]-dur[R[j][1]][1])<=1400 and flags(R[j])[0]),None)
            if direct is not None and (not res or res[0]==Y[direct]):
                res=Y[direct],'track'
        if not res:continue
        top,method=res
        if works[A[i],S[i]]-{top}:continue
        vc=votes[A[i]]
        if vc and (vc[top]*2<sum(vc.values()) or (top=='pop' and vc[top]<0.75*sum(vc.values()))):continue
        # 无旧时长时，文件位置、标题、署名、专辑和格式均须吻合，并增加艺人一致性条件。
        if not flags(R[i])[0] and (method!='artist' or ss[0]<.93 or vc[top]<5):continue
        if method=='pure' and (not vc or vc[top]<4):continue
        if top=='classical' and R[i][16] in ('zh-cmn','zh-yue','ko','ja') and vc[top]<5:continue
        out[int(i)]=(top,'clap_coreml',0.82 if method=='artist' else 0.76,method)
    # 同版只提供第二重证据；每个候选自己也必须有达标的声学近邻。
    families=defaultdict(list)
    for i,r in enumerate(R):
        if not credible(S[i]) or r[6]:continue
        families[r[3],D[i],A[i],L[i],r[10],norm(r[11])].append(i)
    extra=[]
    for family,items in families.items():
        if len(items)<4 or re.search(r'精选|精選|合輯|合辑|best of|greatest hits|compilation|live|现场|現場',family[3]):continue
        seeds={out[i][0] for i in items if i in out}
        if len(seeds)!=1:continue
        tag=next(iter(seeds))
        if len({S[i] for i in items if i in out})<max(3,len(items)*.45):continue
        if any(i in known and Y[i]!=tag for i in items):continue
        for i in items:
            if i in out or soft.get(i)!=tag:continue
            extra.append((i,tag))
            out[i]=(tag,'clap_coreml',.74,'album-audio')
    print('同版交叉确认',len(extra),sum(Y[i]==top for i,top in extra) if check else '仅作旁证')
    print('留出评估' if check else '未定推断',len(out),Counter((v[0],v[0]==Y[k] if check else v[3]) for k,v in out.items()))
    return out
check=predict(True)
if len(check)<200 or sum(Y[k]==v[0] for k,v in check.items())<.97*len(check):
    raise RuntimeError('留出评估不足以支持自动使用')
print('验证通过数量',sum(Y[k]==v[0] for k,v in check.items()))
result=predict(False)

# 同版证据要核对完整曲表及所在目录。对整轨附带的 CUE，仅同碟唯一标题可关联。
def canon(s):
    return re.sub(r'[\s・·_.,:：、，。–—-]','',norm(s))
def title(s):
    return canon(re.sub(r'^(\d{1,3}\s*[.、_ -]\s*)','',s or ''))
def tracks_of(txt):
    head,*rows=re.split(r'(?im)^\s*TRACK\s+\d+\s+AUDIO\s*$',txt)
    def field(t,k):
        v=re.search(r'(?im)^\s*'+k+r'[ \t]+(.+?)\s*$',t)
        return v.group(1).strip().strip('"') if v else ''
    files=re.findall(r'(?im)^\s*FILE\s+"([^"]+)"',txt)
    return field(head,'PERFORMER'),field(head,'TITLE'),field(head,'REM DATE')[:4],files,[(field(v,'TITLE'),field(v,'PERFORMER')) for v in rows]
def cuegenre(s):
    return {'pop':'pop','jpop':'pop','j-pop':'pop','k-pop':'pop','rock':'rock','classic rock':'rock','jazz':'jazz','r&b':'rnb_soul_blues','soul':'rnb_soul_blues','blues':'rnb_soul_blues','classical':'classical','国语流行':'pop','粤语流行':'pop','粤语流行 / 经典老歌':'pop','流行':'pop','古典':'classical','hip-hop':'hiphop_rap','folk':'folk_country_world','soundtrack':'soundtrack_stage'}.get(norm(s))
bydir=defaultdict(list)
for i,r in enumerate(R):
    if not r[6]:bydir[r[3],str(Path(r[4]).parent)].append(i)
matched=defaultdict(set)
signatures={(k,r):s for k,r,s in c.execute("select library_root_id,relative,json_extract(data,'$.item.signature') from local_cue_sources")}
for rid,rel,sig,tag,text in map(json.loads,open('cue.jsonl')):
    genre=cuegenre(tag)
    if not genre or signatures.get((rid,rel))!=sig:continue
    group=bydir.get((rid,str(Path(rel).parent)))
    if not group:continue
    artist,album,year,files,tracks=tracks_of(text)
    if not credible(norm(artist)) or not credible(norm(album)) or len(tracks)<3 or len(tracks)!=len(group):continue
    if len({(A[i],L[i],R[i][10],norm(R[i][11])) for i in group})!=1: continue
    if any(Y[i] and Y[i]!=genre for i in group):continue
    names={canon(k) for k,who in tracks if k and (not who or canon(who)==canon(artist))}
    if len(names)!=len(group) or not all(canon(R[i][7]) in names or title(R[i][7]) in names for i in group):continue
    if {canon(R[i][7]) if canon(R[i][7]) in names else title(R[i][7]) for i in group}!=names:continue
    r=R[group[0]]
    if canon(artist) not in (canon(r[8]),canon(r[18])):continue
    if year.isdigit() and r[10] and int(year)!=r[10]:continue
    samefiles=len(files)==len(group) and set(map(norm,files))=={norm(Path(R[i][4]).name) for i in group}
    if not samefiles and (canon(album) not in (canon(r[9]),canon(r[19])) or not year.isdigit() or not r[10]):continue
    for i in group:matched[i].add(genre)
print('同版曲表',len(matched))
# 同目录副本或不同格式必须有相同的明确版次、艺人、年份、整张曲表和逐轨时长。
editions=defaultdict(list)
for group in bydir.values():
    if len(group)<3:continue
    r=R[group[0]]
    if not (r[10] and r[11] and credible(A[group[0]]) and credible(L[group[0]])):continue
    if len({(A[i],L[i],R[i][10],norm(R[i][11])) for i in group})!=1:continue
    if len({S[i] for i in group if credible(S[i])})!=len(group):continue
    if not all(R[i][1] in dur and dur[R[i][1]][0]==R[i][4] for i in group):continue
    editions[(norm(r[8]),norm(r[9]),r[10],norm(r[11]),tuple(sorted(S[i] for i in group)))].append(sorted(group,key=lambda i:S[i]))
for groups in editions.values():
    if len(groups)<2:continue
    if any(max(ts)-min(ts)>500 for ts in ([dur[R[i][1]][1] for i in col] for col in zip(*groups))):continue
    for column in zip(*groups):
        refs={Y[i] for i in column if R[i][15]=='embedded_tag'}
        for i in column:matched[i].update(refs)
for i,genres in matched.items():
    if not genres or Y[i]:continue
    if len(genres)!=1 or i in result and result[i][0] not in genres:
        result.pop(i,None)
        continue
    result[i]=(next(iter(genres)),'album_evidence',.87,'edition')
print('同版与声学合计',len(result),Counter(v[3] for v in result.values()))

# 留出集只用来测量一致性。仅发布原本未分类、无人工锁定、原件和最新观察可重核的结果。
if current()!=cur:raise ValueError("声学索引已换代")
original=w/'library-genre-evidence.v2.sqlite'
target=Path('candidate.sqlite')
if target.exists():raise FileExistsError("请使用新的预演目录")
db=sqlite3.connect(target)
readonly(original).backup(db)
db.execute("DROP TABLE IF EXISTS style_support_v1")
db.execute("""CREATE TABLE style_support_v1(
 track TEXT PRIMARY KEY,asset TEXT NOT NULL,revision TEXT NOT NULL,root TEXT NOT NULL,relative TEXT NOT NULL,
 observation INTEGER NOT NULL,identity TEXT NOT NULL,genre TEXT NOT NULL,source TEXT NOT NULL,
 confidence REAL NOT NULL,reason TEXT NOT NULL) STRICT""")
reasons=Counter()
for i,(genre,src,conf,method) in result.items():
    r=R[i]
    if r[14] or r[6]:raise ValueError('非待核音轨')
    row=c.execute("""select a.id,a.root_id,a.relative,json_extract(a.data,'$.fileRevision'),
        (select max(o.rowid) from local_catalog_observations o where o.track_id=t.id)
        from local_catalog_tracks t join local_catalog_assets a on t.asset_id=a.id
        where t.id=? and not exists (select 1 from local_catalog_overrides o where o.track_id=t.id)""",(r[0],)).fetchone()
    if not row or (r[1],r[3],r[4])!=row[:3] or not row[4]:continue
    if not db.execute('select 1 from genre_evidence where track=? and asset=? and revision=?',(r[0],r[1],row[3])).fetchone():continue
    db.execute("insert into style_support_v1 values(?,?,?,?,?,?,?,?,?,?,?)",
         (r[0],r[1],row[3],r[3],r[4],row[4],r[20],genre,src,conf,method))
    reasons[method]+=1
db.commit()
if db.execute('pragma integrity_check').fetchone()[0]!='ok':raise ValueError('证据库不完整')
print('实际候选',sum(reasons.values()),reasons)
print('时长缺失但符合更严格一致性检查',sum(1 for i,v in result.items() if v[1]=='clap_coreml' and not flags(R[i])[0]))
db.close()
c.close()
print('候选摘要',hashlib.sha256(target.read_bytes()).hexdigest()[:16])
