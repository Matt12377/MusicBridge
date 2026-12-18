"""Mousa 升级回执、回滚保留与受限清理。只处理部署工具独占的目录。"""

import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import time
import uuid


class Refused(Exception):
    """可安全展示给操作者的错误，不携带路径、文件内容或凭据。"""


def require(ok, message):
    if not ok:
        raise Refused(message)


def digest(obj):
    return hashlib.sha256(json.dumps(obj, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def file_hash(path):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
        before = os.fstat(f.fileno())
        require(stat.S_ISREG(before.st_mode), '文件类型不符')
        sha = hashlib.sha256()
        for block in iter(lambda: f.read(2 * 1024 * 1024), b''):
            sha.update(block)
        after = os.fstat(f.fileno())
        require(identity(before) == identity(after) == identity(path.lstat()), '核对期间文件有变化')
        return sha.hexdigest()


def identity(st):
    # 每次删除子项都会改变父目录的时间和链接数，目录用文件系统身份确认。
    result = (st.st_ino, st.st_mode, st.st_uid, getattr(st, 'st_flags', 0))
    if stat.S_ISDIR(st.st_mode):
        return result
    return result + (st.st_size, st.st_mtime_ns, st.st_ctime_ns, st.st_nlink)


def check_dir(path, dev, private=False):
    st = path.lstat()
    require(stat.S_ISDIR(st.st_mode) and st.st_dev == dev and path.resolve(strict=True) == path
            and st.st_uid == os.getuid(), '目录、用户或磁盘身份不符')
    if private:
        require(st.st_mode & 0o077 == 0, '升级目录必须仅当前用户可访问')
    return st.st_ino


def regular(path, dev):
    st = path.lstat()
    require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_uid == os.getuid()
            and st.st_dev == dev and path.resolve(strict=True) == path, '需要同卷、独立的普通文件')
    return st


AUDIO = frozenset(('.' + name) for name in (
    'flac wav wave wv mp3 m4a m4b aiff aif aifc ape sacd iso dff dsf dsd alac opus ogg wma '
    'caf aac ac3 mka mp4 mov m4v pcm s32le s16le cue lrc tak tta mpc au mid kar aax dts'
).split())
ASSET_DIRS = frozenset(('source-writes', 'reference-archives', 'recordings', 'convolution-ir',
                         'mobile-content', 'ir-assets', 'exports'))
LEGACY = 'attribution-oJAFLW-265'
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


class Tree:
    """枚举时不跟随链接。持久化时只写指纹，不记录曲目、家庭账号或文件名。"""

    def __init__(self, path, dev, *, bundle=False, interrupted=False):
        self.path, self.dev = path, dev
        self.ino = check_dir(path, dev)
        self.root = identity(path.lstat())
        self.parent = identity(path.parent.lstat())
        require(self.root[0] == self.ino, '清点前目录已变化')
        self.interrupted = interrupted
        self.rows = {}
        self.assets = {}
        self.size = 0
        self._visit(path, path if bundle else None)

    def _visit(self, parent, app):
        root_id = check_dir(parent, self.dev)
        with os.scandir(parent) as it:
            entries = sorted(it, key=lambda e: e.name)
        for entry in entries:
            name = entry.name
            p = parent / name
            rel = str(p.relative_to(self.path))
            st = entry.stat(follow_symlinks=False)
            require(st.st_dev == self.dev and st.st_uid == os.getuid()
                    and not (getattr(st, 'st_flags', 0) & 0x60006)
                    and name not in ('.git', '.hg', '.svn', '.ssh', '.codex', '.env'),
                    '发现外部挂载、受保护文件或其他用户资料')
            detail = ''
            if stat.S_ISDIR(st.st_mode):
                self._visit(p, p if rel == 'Mousa.app' else app)
            elif stat.S_ISLNK(st.st_mode):
                detail = os.readlink(p)
                require(app is not None and not os.path.isabs(detail)
                        and app in Path(os.path.normpath(p.parent / detail)).parents
                        and app in p.resolve(strict=not self.interrupted).parents, '应用包之外的链接不参与处理')
            else:
                require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1, '发现硬链接或特殊文件')
                detail = file_hash(p)
                self.size += st.st_size
                if app is None and (p.suffix.lower() in AUDIO or ASSET_DIRS.intersection(Path(rel).parts)):
                    self.assets[rel] = detail
            require(identity(st) == identity(p.lstat()), '清点期间目录内容有变化')
            self.rows[rel] = (identity(st), detail)
        require(check_dir(parent, self.dev) == root_id, '清点期间目录被替换')

    def tokens(self):
        return sorted(digest((path, item)) for path, item in self.rows.items())

    def stamp(self):
        return {'inode': self.ino, 'seal': digest(self.tokens()), 'bytes': self.size,
                'entries': len(self.rows)}

    def compare_clone(self, source, prefix):
        """逐文件比较源和冷备，拒绝硬链接与缺失的 WAL、设置或其他附属文件。"""
        sub = {k[len(prefix) + 1:]: v for k, v in self.rows.items() if k.startswith(prefix + '/')}
        require(sub.keys() == source.rows.keys() and self.rows[prefix][0][0] != source.ino,
                '冷备文件清单不齐或与正式库指向同一位置')
        for name, (orig, data) in source.rows.items():
            backup, content = sub[name]
            require(orig[0] != backup[0] and orig[1] == backup[1] and data == content,
                    '冷备与原件的类型、权限或内容不一致')

    def mark_verified(self, message):
        """只有文件和数据库都已核实才生成冷备标记，标记也纳入防篡改清单。"""
        path = self.path / 'clone.ok'
        with path.open('x') as f:
            f.write(message + '\n')
            f.flush()
            os.fsync(f.fileno())
        st = regular(path, self.dev)
        self.rows['clone.ok'] = (identity(st), file_hash(path))
        self.size += st.st_size

    def expect_app(self, app):
        """为交换预记旧应用在冷备中的位置，避免断电落在换包与登记之间。"""
        require('Mousa.app' not in self.rows and app.dev == self.dev, '冷备应用位置已占用')
        self.rows['Mousa.app'] = (identity(app.path.lstat()), '')
        self.rows.update(('Mousa.app/' + k, row) for k, row in app.rows.items())
        self.size += app.size

    def recheck(self, *, private=True):
        """重新检查完整目录、文件身份和修改时间，防止清理期间保留点被换掉。"""
        require(check_dir(self.path, self.dev, private) == self.ino, '保留点已更换')
        count = 0
        pending = [(self.path, '')]
        while pending:
            folder, prefix = pending.pop()
            with os.scandir(folder) as files:
                for entry in files:
                    key = prefix + entry.name
                    st = entry.stat(follow_symlinks=False)
                    require(key in self.rows and st.st_dev == self.dev and identity(st) == self.rows[key][0],
                            '保留点内容已变化')
                    if stat.S_ISDIR(st.st_mode):
                        pending.append((folder / entry.name, key + '/'))
                    count += 1
        require(count == len(self.rows) and identity(self.path.lstat()) == self.root, '保留点出现缺失或被替换')

    def remove_exact(self):
        """按已核实的清单逐层删除。新增项、替换项、跨卷项和活链接均拒绝。"""
        children = {}
        for rel in self.rows:
            group, _, name = rel.rpartition('/')
            children.setdefault(group, []).append(name)

        def check(fd, name, item):
            st = os.stat(name, dir_fd=fd, follow_symlinks=False)
            require(st.st_dev == self.dev and identity(st) == item, '文件身份已改变，清理暂停')

        def descend(parent, name, rel, item):
            check(parent, name, item)
            fd = os.open(name, DIR_FLAGS, dir_fd=parent)
            try:
                st = os.fstat(fd)
                require(st.st_dev == self.dev and identity(st) == item, '清理目标已更换')
                names = children.get(rel, [])
                require(set(os.listdir(fd)) == set(names), '发现清单外内容，保留目录')
                for child in names:
                    key = rel + '/' + child if rel else child
                    expected = self.rows[key][0]
                    if stat.S_ISDIR(expected[1]):
                        descend(fd, child, key, expected)
                    else:
                        check(fd, child, expected)
                        os.unlink(child, dir_fd=fd)
                check(parent, name, item)
                os.rmdir(name, dir_fd=parent)
            finally:
                os.close(fd)

        require(check_dir(self.path, self.dev) == self.ino, '待清理目录已更换')
        fd = os.open(self.path.parent, DIR_FLAGS)
        try:
            parent = os.fstat(fd)
            require(parent.st_dev == self.dev and identity(parent) == self.parent, '待清理项的父目录已变化')
            descend(fd, self.path.name, '', self.root)
        finally:
            os.close(fd)


def new_id():
    return uuid.uuid4().hex


def free_bytes(path):
    st = os.statvfs(path)
    return st.f_bavail * st.f_frsize


class Retention:
    """成功验收与清理分别提交。中断后重新验证当前版本和回滚点，再按原清单继续。"""

    def __init__(self, home, volume_id, in_use):
        self.home = home
        self.backups = home / 'Library/Application Support/Mousa-UpdateBackups'
        self.cache = home / 'Library/Caches/Mousa-Upgrades'
        self.dev = home.stat().st_dev
        self.in_use = in_use
        self.file = self.backups / '.mousa-upgrade-v1.json'
        self.root_id = check_dir(self.backups, self.dev, True)
        self.owner = digest((volume_id, os.getuid(), self.root_id))
        self.locked = False

    @contextlib.contextmanager
    def lock(self):
        fd = os.open(self.backups, DIR_FLAGS)
        try:
            require(os.fstat(fd).st_ino == self.root_id, '升级根目录已变化')
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Refused('另一轮升级尚在进行') from None
            self.locked = True
            self.state = self._load()
            yield self
        finally:
            self.locked = False
            os.close(fd)

    def _guard(self):
        require(self.locked and check_dir(self.backups, self.dev, True) == self.root_id,
                '未持有升级锁或升级根目录已替换')

    def _load(self):
        self._guard()
        if not os.path.lexists(self.file):
            return {'schema': 1, 'owner': self.owner, 'latest': None, 'pending': None,
                    'retire': [], 'partial': None}
        st = regular(self.file, self.dev)
        require(not st.st_mode & 0o077 and st.st_size <= 96 * 1024 * 1024, '升级回执权限或大小异常')
        wrapper = json.loads(self.file.read_bytes())
        s = wrapper['record']
        require(s['schema'] == 1 and s['owner'] == self.owner and digest(s) == wrapper['checksum'],
                '升级回执校验不通过，保留全部文件')
        return s

    def _save(self, state):
        self._guard()
        require(self._load() == self.state, '升级回执在操作中发生变化')
        payload = json.dumps({'record': state, 'checksum': digest(state)}, separators=(',', ':')).encode()
        require(len(payload) <= 96 * 1024 * 1024, '回执超出上限，暂不清理')
        tmp = self.backups / ('.receipt-' + new_id())
        with os.fdopen(os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as f:
            f.write(payload)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, self.file)
        self.state = state
        fd = os.open(self.backups, DIR_FLAGS)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)

    def path(self, ref):
        self._guard()
        kind, key = ref['kind'], ref['id']
        if kind == 'legacy':
            require(key == LEGACY, '原冷备名称不在接管范围')
            return self.backups / key
        require(kind in ('rollback', 'work') and re.fullmatch('[a-f0-9]{32}', key),
                '回执中的任务标识不合法')
        if kind == 'work':
            check_dir(self.cache, self.dev, True)
            return self.cache / key
        return self.backups / ('rollback-' + key)

    def snapshot(self, ref):
        path = self.path(ref)
        check_dir(path, self.dev, True)
        tree = Tree(path, self.dev)
        require(tree.stamp() == ref['stamp'], '回执与目录内容不一致，已保留')
        return tree

    def register(self, prior, baseline):
        require(not os.path.lexists(self.file) and prior['kind'] == 'legacy', '已有回执或非原始冷备')
        self.snapshot(prior)
        self._save(dict(self.state, latest=prior, baseline=baseline))

    def cancel_pending(self):
        require(self.state['pending'] and not self.state['retire'], '没有可撤销的待验收升级')
        self._save(dict(self.state, pending=None))

    def prepare(self, backup, work, baseline):
        """此时还不能删除任何旧备份。"""
        self._guard()
        require(not self.state['pending'] and not self.state['retire'] and not self.state['partial'],
                '上一轮仍需复核，请先执行续验')
        require(backup['kind'] == 'rollback' and work['kind'] == 'work'
                and backup['id'] == work['id'] and backup['to']['build'] > backup['from']['build'],
                '备份和验证目录不属于同一轮升级')
        prior = self.state['latest']
        require(prior and prior['to'] == backup['from'] and self.path(prior) != self.path(backup),
                '升级版本或回滚链不连续')
        for ref in (backup, work):
            require(check_dir(self.path(ref), self.dev, True) == ref['stamp']['inode'],
                    '升级回执与路径不匹配')
        self._save(dict(self.state, pending={'backup': backup, 'work': work, 'baseline': baseline}))

    def finish(self, verify):
        """校验函数必须实查当前运行版本和冷备。未通过时不发布回执、不触碰旧目录。"""
        self._guard()
        pending = self.state['pending']
        latest = pending['backup'] if pending else self.state['latest']
        require(latest and (pending or self.state['retire']), '没有待验收或待清理的升级')
        require(latest['kind'] == 'rollback', '仅已受管的正式升级允许清理')
        kept = self.snapshot(latest)
        baseline = pending['baseline'] if pending else self.state['baseline']
        require(verify(latest, baseline) is True, '新版或完整冷备尚未通过验收')
        if pending:
            old = self.state['latest']
            require(old and old['to'] == latest['from'], '历史回滚点不连续')
            retired = [pending['work'], old]
            self._save(dict(self.state, latest=latest, baseline=baseline, pending=None,
                            retire=retired, accepted=int(time.time())))
            print('新版和完整冷备已通过验收，开始清理已登记的副本', flush=True)
        self._prune(kept, verify)

    def _prune(self, kept, verify):
        before = free_bytes(self.backups)
        while self.state['retire']:
            ref, *more = self.state['retire']
            latest = self.state['latest']
            p = self.path(ref)
            require(p != kept.path and ref['stamp']['inode'] != kept.ino, '拒绝清理保留的回滚点')
            if ref['kind'] == 'work':
                require(ref['id'] == latest['id'], '验证目录不属于本轮')
            else:
                require(ref['to'] == latest['from'] and ref['from']['build'] < latest['from']['build'],
                        '待清理项不是前一份自动回滚')
            partial = self.state['partial']
            if partial:
                require(partial['target'] == digest(ref) and digest(partial['tokens']) == ref['stamp']['seal'],
                        '上次清理记录不匹配')
            if not partial or os.path.lexists(p):
                require(check_dir(p, self.dev, True) == ref['stamp']['inode'], '待清理项身份变更')
                require(not self.in_use(p), '目录仍被占用，稍后续验')
                # 中断可能刚好发生在删除框架目标后。只接受已登记且指纹吻合的剩余链接本身。
                t = Tree(p, self.dev, interrupted=bool(partial))
                tokens = t.tokens()
                if partial:
                    require(set(tokens).issubset(partial['tokens']), '清理中断后发现额外内容')
                else:
                    require(t.stamp() == ref['stamp'], '待清理项已改变，保留原件')
                require(all(kept.assets.get(k) == v for k, v in t.assets.items()),
                        '旧副本有未被新备份覆盖的音频、录音或参考资料，保留核对')
                require(not self.in_use(p), '发现占用，稍后续验')
                if not partial:
                    self._save(dict(self.state, partial={'target': digest(ref), 'tokens': tokens}))
                self._guard()
                require(self._load() == self.state, '回执已变化，取消清理')
                require(verify(latest, self.state['baseline'], final=True) is True, '清理前复查未通过')
                kept.recheck()
                require(not self.in_use(p), '清理前发现占用')
                t.remove_exact()
            require(not os.path.lexists(p), '目录仍存在，清理未完成')
            self._save(dict(self.state, retire=more, partial=None))
            print('已移除' + ('本轮暂存和验证副本' if ref['kind'] == 'work' else '上一轮完整回滚副本'),
                  flush=True)
        print('保留回滚版本', self.state['latest']['from']['build'], '本次同卷可用空间变化 KiB',
              (free_bytes(self.backups) - before) // 1024, flush=True)
