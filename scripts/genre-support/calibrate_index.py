"""Mousa 本地声学索引工具。以已验证文件修订为边界，训练只用明确文件标签。"""
from pathlib import Path
from collections import Counter,defaultdict
import numpy as np
import re,unicodedata,json,hashlib,sys,os,time
os.umask(0o077)
def norm(v):
    return ' '.join(unicodedata.normalize('NFC',v or '').casefold().split())
def real(v):
    return bool(v and v not in ('various','various artists','unknown','unknown artist','群星','群星合辑','va','v.a.','未知','合集','artist','艺术家') and not re.fullmatch(r'(?:cd|track|音轨|曲目|disc|未知)[ -]*\d*',v))
def bucket(s):
    return int(hashlib.sha256(s.encode()).hexdigest()[:8],16)%5
def assemble():
    records=list(map(json.loads,open('corpus.jsonl')))
    z=np.load('start.npz',allow_pickle=False)
    matrix=z['X'].astype('f')
    origin=z['source'].astype('i')
    parts=np.zeros(len(origin),dtype='i')
    checked={int(v[0]) for v in map(str.split,open('verified.tsv')) if v[1]=='1'}
    checked.update(int(v[0]) for v in map(str.split,open('verified-pop.tsv')) if v[1]=='1')
    for name in ['missing','additional','probe','missing-rest','additional-rest','check','recover','supplement']:
        f=Path(name+'.bin')
        if not f.exists():continue
        if f.stat().st_size%1032:raise ValueError('特征文件不完整')
        items=np.fromfile(f,dtype=[('i','<u4'),('n','<u4'),('v','<f2',512)])
        for r in items:
            i=int(r['i'])
            if i not in checked or not 1<=r['n']<=3:raise ValueError('音轨修订或采样数异常')
            vec=r['v'].astype('f')
            if not .995<=np.linalg.norm(vec)<=1.005:raise ValueError('向量格式异常')
            origin[i]=3
            parts[i]=int(r['n'])
            matrix[i]=vec
    for i,r in enumerate(records):
        if i not in checked or r[6]:origin[i]=0
    matrix[origin==0]=0
    norms=np.linalg.norm(matrix,axis=1)
    assert np.all(np.isfinite(matrix)) and np.all(np.abs(norms[origin!=0]-1)<.005)
    matrix/=np.maximum(norms[:,None],.01)
    return records,matrix,origin,parts
R,X,origin,parts=assemble()
A=[norm(r[8]) for r in R]
L=[norm(r[9]) for r in R]
D=[r[3]+'/'+r[4].rpartition('/')[0] for r in R]
S=[norm(r[7]) for r in R]
genres=sorted({r[14] for r in R if r[15]=='embedded_tag'})
assert len(genres)==9
Y=[r[14] for r in R]
def usable(i):
    r=R[i]
    return bool(origin[i] and r[12] and 35000<=r[12]<=1100000 and not r[6] and
                (origin[i]!=3 or parts[i]>=(2 if r[12]>45000 else 1)))
# 同一艺人专辑整组留出。不同发行记录仍独立，标签票只计独立作品。
known=[i for i,r in enumerate(R) if r[15]=='embedded_tag' and usable(i) and real(S[i]) and real(A[i])]
unknown=[i for i in range(len(R)) if not Y[i] and usable(i)]
fold=[bucket(A[i]+'\t'+L[i]) for i in range(len(R))]
print('目标及标签参考',len(unknown),len(known),flush=True)
def build_ref(candidates):
    # 先按作品核对一致性，去掉互相冲突的参考。
    ref={}
    repeated=set()
    for i in candidates:
        key=(A[i],S[i])
        if key in ref:
            if Y[ref[key]]!=Y[i]:repeated.add(key)
            continue
        ref[key]=i
    return [i for key,i in ref.items() if key not in repeated]
def nearest(train,query,k=48):
    features=np.ascontiguousarray(X[train].T)
    assert len(train)>k
    for start in range(0,len(query),256):
        ids=query[start:start+256]
        sim=X[ids]@features
        ix=np.argpartition(sim,-k,axis=1)[:,-k:]
        scores=np.take_along_axis(sim,ix,axis=1)
        order=np.argsort(-scores,axis=1)
        yield from zip(ids,train[np.take_along_axis(ix,order,axis=1)],np.take_along_axis(scores,order,axis=1))

def predict(n):
    val=[i for i in known if fold[i]==n]
    base=known if n<0 else [i for i in known if fold[i]!=n]
    ref=build_ref(base)
    query=unknown if n<0 else val
    artist=defaultdict(Counter)
    albums=defaultdict(set)
    for i in ref:
        artist[A[i]][Y[i]]+=1
        albums[A[i],Y[i]].add(L[i])
    sizes=Counter(Y[i] for i in ref)
    print('分组',n,'参考',len(ref),sizes,'对照',len(query),flush=True)
    # 类别加权线性判别。限制头部艺人与风格的影响。
    if any(sizes[g]<50 for g in genres):raise ValueError('独立参考不足')
    f=X[ref].copy()
    wt=np.array([(len(ref)/9/sizes[Y[i]])**.6 / max(1,len(albums[A[i],Y[i]])/6)**.25 for i in ref],dtype='f')
    avg=np.average(f,axis=0,weights=wt)
    f-=avg
    scores=np.eye(len(genres),dtype='f')[[genres.index(Y[i]) for i in ref]]
    weighted=(f*wt[:,None]).T
    linear=np.linalg.solve(weighted@f+np.eye(f.shape[1],dtype='f')*1.8,weighted@scores)
    pred=(X-avg)@linear
    out={}
    for i,js,vals in nearest(np.asarray(ref),query):
        if not real(A[i]) or not real(S[i]) or not real(L[i]):continue
        if re.search(r'(^|[ (【\[])(?:medley|mix tape|串烧|組曲|串燒|组曲|伴奏|karaoke|instrumental)(?:[ )】\]]|$)',S[i]):continue
        # 拒绝把同一目录或其他版同曲当多份独立依据。
        near=[];own=None
        for j,v in zip(js,vals):
            if D[i]==D[j] or (A[i]==A[j] and L[i]==L[j]):continue
            if A[i]==A[j] and S[i]==S[j]:
                if v>=.97 and abs(R[i][12]-R[j][12])<=1600:own=Y[j]
                continue
            near.append((j,v))
            if len(near)==15:break
        if len(near)<10:continue
        raw=Counter(Y[j] for j,v in near)
        vote=Counter()
        for j,v in near:
            vote[Y[j]]+=float(np.exp((v-near[0][1])*18))/(sizes[Y[j]]**.35)
        top=vote.most_common(1)[0][0]
        p=vote[top]/sum(vote.values())
        correct=[j for j,v in near if Y[j]==top]
        same=sum(A[j]==A[i] for j in correct)
        distinct=len({(A[j],L[j]) for j in correct})
        a=artist[A[i]]
        prior=a[top]/max(1,sum(a.values()))
        score=pred[i]
        lid=np.argmax(score)
        win=genres[lid]
        conf=float(score[lid]-np.partition(score,-2)[-2])
        if own and own!=top:continue
        first=Y[near[0][0]]
        cos=float(near[0][1])
        agree=win==top
        # 只有本人近邻或多张专辑的交叉支持可补。不能以语言、艺人或声学分类器单独决定类型。
        level=0
        if own and top not in ('rnb_soul_blues','instrumental_newage_electronic') and first==top and cos>=.89 and p>=.65 and distinct>=2 and prior>=.68:level=4
        elif same>=2 and prior>=.8 and len(albums[A[i],top])>=2 and first==top and p>=.85 and distinct>=3 and cos>=.875 and (agree or raw[top]>=14):level=3
        elif p>=.8 and agree and conf>=.09 and first==top and distinct>=4 and cos>=.90 and prior>=.88 and a[top]>=5 and (top!='pop' or (prior>=.93 and raw[top]>=13 and same>=1)):level=2
        elif top in ('jazz','classical') and p>=.9 and agree and conf>=.18 and first==top and distinct>=5 and cos>=.92 and (not a or prior>=.65):level=1
        elif prior>=.96 and a[top]>=8 and len(albums[A[i],top])>=2 and p>=.84 and raw[top]>=12 and first==top and cos>=.9 and distinct>=3 and agree and conf>=.13 and (top!='pop' or (prior>=.99 and raw[top]==15 and cos>=.925 and conf>=.18)):level=5
        elif a[top]>=12 and prior>=.97 and len(albums[A[i],top])>=3 and first==top and cos>=.89 and distinct>=3 and same>=1 and agree and conf>=.08 and raw[top]>=11 and p>=.75:level=6
        elif top=='classical' and first==top and distinct>=5 and agree and conf>=.28 and raw[top]>=12 and p>=.86 and cos>=.89 and (not a or prior>=.9):level=7
        if level:
            out[i]=(top,level,round(cos,5),raw[top],round(conf,4))
    for g in genres:
        t=[i for i,v in out.items() if v[0]==g]
        if t:print(g,len(t),sum(Y[i]==g for i in t),Counter(out[i][1] for i in t))
    return out

def sha(p):
    with open(p,'rb') as f:
        return hashlib.file_digest(f,'sha256').hexdigest()

def publish():
    # 只生成私有工作目录中的候选。按艺人和专辑分组交叉检验，
    # 依文件标签计算一致率，它不代表这批未知作品的实际准确率。
    if Path('vectors.bin').exists() or Path('decisions.json').exists():
        raise FileExistsError('请根据新快照在空目录复算')
    validation={}
    for n in range(5):
        part=predict(n)
        assert validation.keys().isdisjoint(part)
        validation.update(part)
    proposals=predict(-1)
    independently_counted=build_ref(known)
    print('独立参考',len(independently_counted),Counter(Y[i] for i in independently_counted))
    stats={}
    accepted={}
    for g in genres:
        limit=.975 if g=='pop' else .94
        held=[i for i,v in validation.items() if v[0]==g]
        blocked=set()
        for rule in range(1,8):
            test=[i for i in held if validation[i][1]==rule]
            hits=sum(Y[i]==g for i in test)
            # 辅助规则不借主规则的高分过关，样本少时也不发布。
            if len(test)<50 or hits<len(test)*limit:blocked.add(rule)
            if test:print('分项',g,rule,len(test),hits,rule not in blocked)
        passed=[i for i in held if validation[i][1] not in blocked]
        matched=sum(Y[i]==g for i in passed)
        stats[g]=[len(passed),matched]
        if len(passed)>=50 and matched>=len(passed)*limit:
            accepted.update({i:v for i,v in proposals.items() if v[0]==g and v[1] not in blocked})
        print('发布校验',g,len(passed),matched,sum(v[0]==g for v in accepted.values()))
    targets=[i for i,r in enumerate(R) if not r[14]]
    if not all(origin[i] for i in targets):raise ValueError('待核原件尚未全部提取')
    refs=[i for i,r in enumerate(R) if origin[i] and r[15]=='embedded_tag' and r[14]]
    ids=sorted(targets+refs)
    assert len(set(ids))==len(ids) and set(accepted)<=set(targets)
    out=np.empty(len(ids),dtype=[('i','<u4'),('flags','<u4'),('v','<f2',512)])
    out['i']=ids
    out['flags']=origin[ids]+(parts[ids]<<8)
    out['v']=X[ids]
    with open('vectors.bin','xb') as f:out.tofile(f)
    details=dict(snapshot=sha('corpus.jsonl'),vectors=sha('vectors.bin'),calibration=stats,accepted=accepted,
        targets=len(targets),references=len(refs),usable=len(unknown),examples=len(known),
        distinct=len(independently_counted),counts=Counter(Y[i] for i in independently_counted),
        sources=Counter(int(origin[i]) for i in targets),windows=Counter(int(parts[i]) for i in targets),
        refSources=Counter(int(origin[i]) for i in refs if Y[i]!='pop'),nonpop=sum(Y[i]!='pop' for i in refs))
    with open('decisions.json','x') as f:json.dump(details,f,ensure_ascii=False)
    del details['accepted']
    print('总计',len(accepted),details)

if __name__=='__main__':publish()

