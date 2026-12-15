"""M2 上只读逐首复核正式库的解析、标签和起始帧。遇到异常不给通过。"""
from pathlib import Path
import sys,os,json,hashlib,subprocess,concurrent.futures
from worker_check import scan
def verify(k):
    assert k.split('/')[0] in ('华语','欧美','爵士','日韩','古典','纯音乐')
    p=base/k
    assert p.resolve().is_relative_to(base) and not p.is_symlink() and p.is_file()
    data=scan(p,str(worker))
    record={'path':k,'parsed':data['ok']}
    if data['ok']:
        record['fields']=data['value']['fields']
        record['technical']=data['value']['technical']
    proc=subprocess.run(['/opt/homebrew/bin/ffmpeg','-nostdin','-v','error','-xerror','-protocol_whitelist','file','-i',str(p),'-map','0:a:0','-t','3','-f','s32le','-'],capture_output=True,timeout=50)
    record['decoded']=proc.returncode==0 and len(proc.stdout)>44100*4 and not proc.stderr.strip()
    record['bytes']=len(proc.stdout)
    record['startSHA256']=hashlib.sha256(proc.stdout).hexdigest()
    return record
if __name__=='__main__':
    base=Path('/Volumes/RoonMusic-4/RoonMusic')
    assert __debug__ and base.parent.is_mount()
    worker=Path(sys.argv[1] if len(sys.argv)>1 else '/Applications/Mousa.app')/'Contents/Resources/media-worker/darwin-arm64/bin/musicbridge-media-worker'
    keys=json.load(sys.stdin)['rescued']
    assert len(keys)==len(set(keys))==248 and len({Path(k).parent for k in keys})==18
    passed=True
    with concurrent.futures.ThreadPoolExecutor(2)as pool:
        for r in pool.map(verify,keys):
            if not r['parsed'] or not r['decoded']:passed=False
            print(json.dumps(r,ensure_ascii=False),flush=True)
    sys.exit(int(not passed))
