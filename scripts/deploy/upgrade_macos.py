"""M2 Max 原位升级使用的本机核验。只能检查固定身份的设备和应用。"""

import contextlib
import ctypes
import http.client
import ipaddress
import json
import os
from pathlib import Path
import plistlib
import re
import sqlite3
import stat
import subprocess
import time
import unicodedata
import zipfile

from upgrade_retention import AUDIO, Refused, check_dir, digest, file_hash, regular, require

BUNDLE = 'com.musicbridge.mousa.desktop'
TEAM = '4NJ933LL49'
COLLECTION = 'collection.v1.sqlite'
GOVERNANCE = 'library-governance.v1.sqlite'
PERSONAL = 'recommendations.v1.sqlite'
FAMILY = 'family-members.v1.json'
INDEX = 'catalog.sqlite'
COPIED = ('data', 'Local Storage', 'Session Storage', 'Preferences', 'Local State', 'IndexedDB')
OPTIONAL = ('mobile-connection', 'WebStorage', 'Cookies', 'Cookies-journal', 'artist-catalog')


def command(*args, timeout=30):
    result = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
    # 不把命令行、工具的原始诊断或服务回包写进日志。
    require(result.returncode == 0, '本机检查或操作失败：' + Path(args[0]).name)
    return result.stdout


def app_identity(path, dev):
    check_dir(path, dev)
    plist = path / 'Contents/Info.plist'
    asar = path / 'Contents/Resources/app.asar'
    regular(plist, dev)
    regular(asar, dev)
    info = plistlib.loads(plist.read_bytes())
    version, build = info['CFBundleShortVersionString'], info['CFBundleVersion']
    require(info['CFBundleIdentifier'] == BUNDLE and re.fullmatch(r'\d+\.\d+\.\d+', version)
            and re.fullmatch('[1-9][0-9]{0,8}', build), '应用标识或版本错误')
    requirement = 'anchor apple generic and identifier "' + BUNDLE + '" and certificate leaf[subject.OU] = "' + TEAM + '"'
    command('/usr/bin/codesign', '--verify', '--deep', '--strict', '-R=' + requirement, path, timeout=90)
    return {'version': version, 'build': int(build), 'asar': file_hash(asar)}


def check_zip(path):
    """解包前排除越界名称、重名、特殊文件、跨目录链接和链接下的写入。"""
    with zipfile.ZipFile(path) as z:
        listing = z.infolist()
        require(0 < len(listing) <= 100000 and sum(e.file_size for e in listing) <= 4 * 1024**3,
                '安装包展开大小或条目数超限')
        names, links = set(), set()
        for item in listing:
            bits = item.filename.rstrip('/').split('/')
            key = unicodedata.normalize('NFD', '/'.join(bits)).casefold()
            kind = stat.S_IFMT(item.external_attr >> 16)
            require(item.orig_filename == item.filename and bits[0] == 'Mousa.app'
                    and not any(n in ('', '.', '..') or '\\' in n for n in bits)
                    and kind in (stat.S_IFDIR, stat.S_IFREG, stat.S_IFLNK)
                    and key not in names and not item.flag_bits & 1, '安装包条目不安全')
            names.add(key)
            if kind == stat.S_IFLNK:
                require(item.file_size <= 4096, '安装包链接过长')
                target = z.read(item).decode('utf-8')
                require(target and not os.path.isabs(target) and '\\' not in target
                        and '..' not in target.split('/'), '安装包链接越界')
                links.add(key)
        for name in names:
            require(not any(str(part) in links for part in Path(name).parents), '安装包将覆盖链接内容')
        require('mousa.app/contents/info.plist' in names and 'mousa.app/contents/resources/app.asar' in names,
                '缺少安装包主体')


def exchange(a, b):
    # APFS 的原子目录交换。交换失败不会留下缺失的 /Applications/Mousa.app。
    swap = ctypes.CDLL(None, use_errno=True).renamex_np
    swap.argtypes = (ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint)
    swap.restype = ctypes.c_int
    require(swap(os.fsencode(a), os.fsencode(b), 0x00000002) == 0, '无法原子交换应用目录')


def clone(src, dest):
    require(not os.path.lexists(dest), '备份目标已存在')
    command('/bin/cp', '-cRp', src, dest, timeout=1200)


def family(data, dev):
    f = data / FAMILY
    regular(f, dev)
    raw = json.loads(f.read_bytes())
    members = sorted((m['id'], m['name']) for m in raw['members'])
    bindings = sorted((b['device'], b['member'], b['epoch']) for b in raw['bindings'])
    require(members and len({k for k, _ in members}) == len(members)
            and all(m in dict(members) for _, m, _ in bindings), '家庭成员或配对目录不完整')
    # 手机在线时间、客户端版本等可变字段不参与比较。
    return digest([members, bindings])


@contextlib.contextmanager
def database(path, dev, *, live=False):
    regular(path, dev)
    wal, shm = (Path(str(path) + ext) for ext in ('-wal', '-shm'))
    for file in (wal, shm):
        if os.path.lexists(file):
            regular(file, dev)
    if live:
        require(wal.is_file() and shm.is_file(), '在用索引尚未就绪')
    else:
        require(not wal.exists() or not wal.stat().st_size, '冷备仍含未核实的写前日志')
    # 冷备使用 immutable，不生成 -shm/-wal。在线核查必须包含正在使用的 WAL。
    uri = path.as_uri() + ('?mode=ro' if live else '?mode=ro&immutable=1')
    with contextlib.closing(sqlite3.connect(uri, uri=True, timeout=1)) as db:
        db.executescript('PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; BEGIN;')
        yield db


def quick(db):
    require(db.execute('PRAGMA quick_check(1)').fetchone() == ('ok',), 'SQLite 完整性检查失败')


def stats(index, dev, *, live=False, thorough=True):
    with database(index, dev, live=live) as db:
        if thorough:
            quick(db)
            require(db.execute('PRAGMA foreign_key_check').fetchone() is None, '检索库引用关系异常')
        numbers = [db.execute('SELECT count(*) FROM ' + table).fetchone()[0]
                   for table in ('albums', 'tracks', 'members')]
        require(numbers[0] > 0 and numbers[1] == numbers[2] and numbers[1] > 0, '专辑或曲目统计不完整')
        return numbers


def index_path(data, key, dev):
    root = data / 'artist-search'
    check_dir(root, dev)
    require(re.fullmatch('[A-Za-z0-9_-]+', key), '索引子目录身份异常')
    check_dir(root / key, dev)
    return root / key / INDEX


def cold_checks(backup, baseline, dev):
    data = backup / 'data'
    check_dir(data, dev)
    require(family(data, dev) == baseline['family'], '回滚备份中的家庭账号或设备归属不完整')
    index = index_path(data, baseline['key'], dev)
    require(stats(index, dev) == baseline['counts'], '回滚点与升级前的在用索引不一致')
    require(regular(data / PERSONAL, dev).st_size > 0, '缺少主账号偏好库')
    for p in [data / COLLECTION, data / GOVERNANCE, *sorted(data.glob('recommendations*.sqlite'))]:
        with database(p, dev) as db:
            quick(db)
            if p.name == COLLECTION:
                require(db.execute('SELECT max(rowid) FROM local_catalog_ledger').fetchone()[0],
                        '回滚点缺少曲库流水')
    print('冷备主库、治理库、偏好、家庭归属、专辑及曲目索引核验通过', flush=True)


def get(route):
    client = http.client.HTTPConnection('127.0.0.1', 38501, timeout=4)
    try:
        client.request('GET', route)
        response = client.getresponse()
        require(response.status == 200, '控制服务暂未就绪')
        result = json.loads(response.read(16 * 1024**2))
        require(result.get('ok') is True, '服务未返回成功状态')
        return result
    finally:
        client.close()


def files(*args):
    raw = command('/usr/sbin/lsof', '-nP', *args, '-F0pcn', timeout=80)
    pid, proc = None, ''
    for f in raw.split(b'\x00'):
        row = os.fsdecode(f.lstrip(b'\n'))
        if row.startswith('p'):
            pid, proc = int(row[1:]), ''
        elif row.startswith('c'):
            proc = row[1:]
        elif row.startswith('n'):
            yield pid, proc, row[1:]


def busy(path):
    prefix = str(path)
    handles = [n for _, _, n in files() if n.startswith('/')]
    require(handles, '无法核实名下文件占用')
    if any(n == prefix or n.startswith(prefix + '/') for n in handles):
        return True
    return os.fsencode(prefix) in command('/bin/ps', '-Aww', '-o', 'command=')


def processes():
    return {int(pid): (int(ppid), name) for pid, ppid, name in
            (line.split(None, 2) for line in os.fsdecode(
                command('/bin/ps', '-A', '-ww', '-o', 'pid=,ppid=,comm=')).splitlines() if line.strip())}


def listeners(pid, family_pids):
    found = set()
    for owner, _, name in files('-iTCP', '-sTCP:LISTEN'):
        addr, _, port = name.rpartition(':')
        if port not in ('38501', '38502', '45391'):
            continue
        require(owner in family_pids, '端口不属于本次启动的应用')
        if port == '45391':
            ip = ipaddress.IPv4Address(addr)
            require(owner == pid and not ip.is_loopback and not ip.is_multicast and not ip.is_unspecified
                    and (ip.is_private or ip in ipaddress.ip_network('100.64.0.0/10')), '移动服务监听不符合约定')
        else:
            require(addr == '127.0.0.1', '控制或音频服务监听异常')
        found.add(port)
    require(found == {'38501', '38502', '45391'}, '控制、音频或手机服务尚未全部启动')


def idle_sample(health, playback, zones):
    require(isinstance(zones, list) and zones and all(type(z.get('selected')) is bool for z in zones),
            '音区状态暂不可核实')
    require(not any(re.search('playing|buffering|loading|recording', str(z.get(field)), re.I)
                    for z in zones for field in ('state', 'transportState', 'playbackState', 'status')),
            '音区正在播放或录音')
    roon = health['roon']
    stopped = roon.get('transportState') == 'stopped'
    unused = (roon.get('transportState') is None and not any(z['selected'] for z in zones)
              and playback.get('state') == 'idle' and playback.get('canStop') is False)
    require(roon.get('status') == 'paired' and (stopped or unused)
            and health.get('activeStreamCount') == 0 and not health.get('activePlayback')
            and not health.get('activeRoonPlayback') and not health.get('recording')
            and playback.get('state') in ('stopped', 'idle', 'paused')
            and playback.get('canPause') is False and playback.get('canResume') is False
            and not playback.get('currentTrack'), '播放、录音或流媒体状态不允许升级')


class Mac:
    def __init__(self):
        require(os.getuid() != 0 and command('/usr/sbin/scutil', '--get', 'LocalHostName').strip()
                == b'Mac-Studio-M2Max' and command('/usr/sbin/sysctl', '-n', 'machdep.cpu.brand_string').strip()
                == b'Apple M2 Max', '目标不是已核实的 M2 Max 用户会话')
        self.home = Path.home()
        self.dev = self.home.stat().st_dev
        self.app = Path('/Applications/Mousa.app')
        self.support = self.home / 'Library/Application Support/Mousa'
        self.data = self.support / 'data'
        for p in (self.app, self.support, self.data, self.home / 'Library/Caches'):
            check_dir(p, self.dev)
        volume = plistlib.loads(command('/usr/sbin/diskutil', 'info', '-plist', '/System/Volumes/Data'))
        require(volume['Internal'] and volume['FilesystemType'] == 'apfs'
                and Path(volume['MountPoint']).stat().st_dev == self.dev
                and self.app.parent.stat().st_dev == self.dev, '需要 M2 Max 内置 APFS 数据卷')
        self.volume = volume['VolumeUUID']

    def status(self, *, idle=False):
        ps = processes()
        mains = [p for p, (_, n) in ps.items() if n == str(self.app / 'Contents/MacOS/Mousa')]
        require(len(mains) == 1, '正式应用主进程尚未唯一就绪')
        pid = mains[0]
        owned = {pid}
        for _ in range(4):
            owned.update(p for p, (pp, name) in ps.items() if pp in owned and name.startswith(str(self.app) + '/'))
        listeners(pid, owned)
        health = get('/health')
        require(health['service'] == 'music-bridge-for-roon' and health['state']['roon']['status'] == 'paired',
                '控制服务或 Roon 连接尚未恢复')
        playback = get('/v1/playback')['state']
        zones = get('/v1/roon/zones')['zones']
        require(zones and isinstance(playback.get('state'), str), '音区或播放队列不可读')
        handles = list(files('-c', '/^(Mousa|musicbridge|ffmpeg|output-helper)/i'))
        opened = {n for owner, _, n in handles if owner in owned}
        require(str(self.data / COLLECTION) in opened, '正式曲库尚未打开')
        root = self.data / 'artist-search'
        choices = [Path(n) for n in opened if n.endswith('/' + INDEX) and Path(n).parent.parent == root]
        require(len(choices) == 1, '需要唯一在用的检索库')
        if idle:
            idle_sample(health['state'], playback, zones)
            history = self.data / 'mobile-devices/playback-history.v1.sqlite'
            times = [regular(p, self.dev).st_mtime for p in (history, Path(str(history) + '-wal')) if p.exists()]
            require(times and time.time() - max(times) >= 60, '手机播放历史刚有更新')
            require(not any(re.search(r':(38502|45391)->', n) for n in opened), '手机或网关仍有传输连接')
            require(not any(Path(n.removesuffix('.part')).suffix.lower() in AUDIO for _, _, n in handles),
                    '音频或录音文件仍被占用')
            require(not any(re.search(r'(capture-helper|recording-helper|audio-recorder)', n, re.I)
                            for _, n in ps.values()), '录音进程仍在运行')
        return pid, choices[0].parent.name

    def baseline(self, *, thorough=True):
        pid, key = self.status()
        index = index_path(self.data, key, self.dev)
        counts = stats(index, self.dev, live=True, thorough=thorough)
        return pid, {'key': key, 'counts': counts, 'family': family(self.data, self.dev)}

    def stop(self, pid, key):
        for i in range(3):
            if i:
                time.sleep(2)
            require(self.status(idle=True) == (pid, key), '升级前进程或检索库已切换')
        try:
            command('/usr/bin/osascript', '-e', 'tell application id "' + BUNDLE + '" to quit', timeout=310)
        except (Refused, subprocess.TimeoutExpired):
            # 退出时 Apple Event 回执可能丢失。只在原进程确实消失时采用实际退出结果。
            require(pid not in processes(), '正常退出未完成，未强制结束应用')
        for _ in range(300):
            if pid not in processes():
                self.stopped()
                return
            time.sleep(1)
        raise Refused('正常退出超时，未强制结束应用')

    def stopped(self):
        require(not any(n.startswith(str(self.app) + '/') for _, n in processes().values()),
                '应用或辅助进程仍在运行')
        require(not busy(self.support) and not busy(self.app), '应用或数据库仍有进程占用')

    def start(self):
        command('/usr/bin/open', '-g', self.app)

    def wait(self):
        for _ in range(90):
            try:
                return self.status()
            except (Refused, OSError, KeyError, ValueError, http.client.HTTPException):
                time.sleep(2)
        raise Refused('新版启动或钥匙串确认尚未完成，保留全部副本，恢复后可续验')
