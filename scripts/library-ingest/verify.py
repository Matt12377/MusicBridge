"""离线自检，仅打开用户指定的交接目录，不登录设备，不写回任何文件。"""
from pathlib import Path
from collections import Counter
import sys,json,subprocess,hashlib,csv,gzip
def digest(p):
    return hashlib.sha256(p.read_bytes()).hexdigest()
def read(p):
    with p.open('rt',encoding='utf-8-sig')as f:return list(csv.DictReader(f))
def verify_tail(o):
    # 已有 22 条整轨的末段在 CUE 未填写终点，不能凭起点或标题相同就判为同一段。
    from links import key,nfc
    from fractions import Fraction
    old,new=[set(json.load(gzip.open(o/('links-'+label+'.gz')))['cue']) for label in ('before','after')]
    frames={}
    for r in read(o/'CUE旧尾段只读核对.csv'):
        p=nfc(r['文件'].split('/',1)[1])
        start,end,hz=int(r['起点']),int(r['旧声学终点']),int(r['每秒帧数'])
        if not (0<=start<end and hz>0 and Fraction(r['时基'])*int(r['ffprobe总采样'])*hz==end):
            raise ValueError('整轨末段采样数不一致')
        if key([p,start,None,hz]) not in old&new:raise ValueError('整轨末段起点未命中')
        frames[p,start,end,hz]=r['文件']
    for label,marks in [('before',old),('after',new)]:
        missing=set()
        for row in map(json.loads,gzip.open(o/'anchor.gz')):
            _,_,p,cue,s,e,hz=row
            if cue and key([nfc(p),s,e,hz])not in marks:missing.add((nfc(p),s,e,hz))
        if missing!=frames.keys():raise ValueError('原始 CUE 与实测末段仍有未核对差异')
        snapshot=json.load(gzip.open(o/(label+'.gz')))
        current={k:snapshot['files'][k]for k in frames.values()}
        if label=='before':original=current
        elif current!=original:raise ValueError('整轨源文件变化，需重新核对')
    print('原始 CUE 缺终点，已从未变动音源的实际采样数逐帧核准',len(frames))
def inspect(o):
    plan=json.loads((o/'plan.json').read_text())
    rows=[]
    for n,s in [('sealed','plan'),('extra','extra')]:
        p=o/(n+'.json')
        if digest(p)!=(o/(s+'.sha256')).read_text().strip():raise ValueError('预演清单摘要不匹配')
        rows+=json.loads(p.read_text())
    batches={x['group']for x in rows}
    if len(batches)!=15:raise ValueError('批次不全')
    targets={x['path']for x in rows}
    if len(targets)!=len(rows):raise ValueError('操作路径重复')
    facts={x['path']:x for x in rows}
    for group in batches:
        receipt=json.loads((o/(group+'-verified.json')).read_text())
        ledger=o/(group+'-journal.jsonl')
        files=o/(group+'-manifest.csv')
        if digest(ledger)!=receipt['journal'] or digest(files)!=receipt['manifest']:raise ValueError('批次回执不一致 '+group)
        records=read(files)
        events=Counter((d['path'],d['step'])for d in map(json.loads,ledger.open()))
        expected=Counter()
        if len(records)!=receipt['items']or len(records)!=sum(x['group']==group for x in rows):raise ValueError('条数不一致')
        if {z['source_relative']for z in records}!={x['path']for x in rows if x['group']==group}:raise ValueError('路径不一致')
        for r in records:
            p=r['source_relative'];v=facts[p]
            if r['original_sha256']!=v.get('old','')or r['new_sha256']!=v.get('new','')or r['batch']!=receipt['batch']:raise ValueError('摘要不一致')
            if 'old'in v:expected[p,'已隔离']+=1
            if 'new'in v:expected[p,'已发布']+=1
        if events!=expected:raise ValueError('执行事件不一致')
    print('批次、清单、执行事件已勾稽',len(batches),len(rows))
    verification=json.loads((o/'王杰预检'/'verification.json').read_text())
    sub=Path(verification['target']).relative_to('/Volumes/RoonMusic-4/RoonMusic')
    new={str(sub/f['name']) for f in verification['preparedFiles']}
    if len(new)!=32 or set(plan['changes'])!=targets|new:raise ValueError('目标与授权范围不一致')
    results=list(map(json.loads,(o/'A2-M2实库解析解码.jsonl').open()))
    if len(results)!=248 or len({r['path'] for r in results})!=248 or set(plan['rescued'])!={r['path']for r in results if r['parsed'] and r['decoded']}:raise ValueError('实库解析或解码不全')
    pairs=read(o/'04-900项转换与标签PCM验证.csv')
    if len(pairs)!=900 or any(len(p['解码前 SHA256'])!=64 or p['解码前 SHA256']!=p['解码后 SHA256']for p in pairs):raise ValueError('PCM 校验未通过')
    files=json.load(gzip.open(o/'after.gz'))['files']
    for d in rows:
        p=d['path']
        if 'new'in d:
            if files.get(p,[None])[0]!=d['size']:raise ValueError('未能核实新文件 '+p)
        elif p in files:raise ValueError('仍在原目录 '+p)
    if any(files.get(str(sub/r['name']),[None])[0]!=r['bytes']for r in verification['preparedFiles']):raise ValueError('入库文件不全')
    print('正式路径与文件尺寸、900 项 PCM、248 首解析与解码回执一致')
def main(o):
    inspect(o)
    verify_tail(o)
    tools=Path(__file__).resolve().parent
    jobs=[
        ('audit.py','--before','before.gz','--after','after.gz','--plan','plan.json'),
        ('retained.py','--compare','retained-before.gz','retained-after.gz'),
        ('links.py','--compare','links-before.gz','links-after.gz','before.gz','after.gz','anchor.gz')]
    errors=[]
    for name,*args in jobs:
        if subprocess.run([sys.executable,'-B',tools/name,*args],cwd=o).returncode:errors.append(name)
    if errors:print('需复核',errors);return 1
    return 0
if __name__=='__main__':sys.exit(main(Path(sys.argv[1]).resolve(strict=True)))
