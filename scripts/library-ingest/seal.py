"""只读校验应用内每一份原生清单和其中声明的二进制、动态库摘要。"""
import sys,json,hashlib
from pathlib import Path
def digest(p):
    h=hashlib.sha256()
    with p.open('rb') as f:
        for b in iter(lambda:f.read(2**20),b''):h.update(b)
    return h.hexdigest()
def nodes(n):
    if isinstance(n,list):
        for item in n:yield from nodes(item)
    if isinstance(n,dict):
        if 'sha256'in n:
            for k in ['relative','relativePath','path']:
                if k in n:yield n[k],n['sha256'];break
        for key,val in n.items():
            if key not in {'source','helperSource','configure'}:yield from nodes(val)
def verify(folder):
    if not __debug__:raise RuntimeError('须启用校验')
    checks={}
    for m in sorted(folder.rglob('manifest.json')):
        a=json.loads(m.read_text());root=m.parent;files={}
        pairs=list(nodes(a))
        if 'binarySha256'in a:pairs.append((a.get('binaryRelativePath')or 'bin/'+a['name'],a['binarySha256']))
        for name,expect in pairs:
            t=root/name
            assert not Path(name).is_absolute()and '..'not in Path(name).parts and t.resolve().is_relative_to(root.resolve()),t
            assert t.is_file(),t
            actual=digest(t)
            assert actual==expect,(name,expect,actual)
            files[name]=actual
        assert files,m
        for t in root.rglob('*'):
            if t.is_file() and (t.suffix=='.dylib' or t.parent.name=='bin'):
                assert str(t.relative_to(root)) in files,t
        checks[str(m.relative_to(folder))]={'manifest':digest(m),'files':files}
    assert len(checks)==13,len(checks)
    return checks
if __name__=='__main__':print(json.dumps(verify(Path(sys.argv[1]).resolve()),sort_keys=True,indent=2))
