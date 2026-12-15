"""只读实物校验。所有字节范围由本机媒体解析器请求，禁止越界和回写。"""
import base64,json,os,subprocess,uuid,pathlib
def scan(p,worker=None):
    size=p.stat().st_size
    job=str(uuid.uuid4())
    limits=dict(textFieldBytes=4096,totalTextBytes=65536,coverBytes=1048576,totalReadBytes=1048576,singleReadBytes=65536,singleAllocationBytes=1048576,totalAllocationBytes=4194304,timeoutMs=2000)
    with p.open('rb') as fd,subprocess.Popen([worker or os.environ['WORKER']],stdin=subprocess.PIPE,stdout=subprocess.PIPE) as proc:
        def send(d):
            proc.stdin.write((json.dumps(d)+'\n').encode())
            proc.stdin.flush()
        send(dict(kind='job',protocol=1,jobId=job,operation='metadata',dsdMetadataEnabled=True,includeEmbeddedArtwork=False,queueWaitMs=0,slowThresholdMs=5000,size=size,budget=limits))
        total=0
        for line in proc.stdout:
            msg=json.loads(line)
            if msg['kind']=='ready':continue
            if msg['jobId']!=job:raise RuntimeError('任务编号不匹配')
            if msg['kind']=='result':
                proc.stdin.close()
                if proc.wait(timeout=4):raise RuntimeError('解析器异常退出')
                return msg
            if msg['kind']!='read':raise RuntimeError('解析器消息非法')
            pos,n=msg['offset'],msg['length'];total+=n
            if not(0<=pos<=size and 0<n<=65536 and pos+n<=size and total<=1048576):raise ValueError('读取越界')
            fd.seek(pos)
            send(dict(kind='read-result',jobId=job,requestId=msg['requestId'],base64=base64.b64encode(fd.read(n)).decode()))
    raise RuntimeError('无解析结果')
if __name__=='__main__':
    import sys
    for name in sys.argv[1:]:
        path=pathlib.Path(name);msg=scan(path)
        print(path.name,msg['ok'],str(msg['value']['fields'])[:175] if msg['ok'] else str(msg)[:192])
