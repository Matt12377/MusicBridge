"""只在 M2 Max 原位升级入口执行。清理是验收成功分支的一部分，不在退出钩子运行。"""

import hashlib
import os
import re
import sys

from upgrade_retention import (LEGACY, Refused, Retention, Tree, check_dir, digest, file_hash,
                               free_bytes, new_id, regular, require)
from upgrade_macos import (Mac, COPIED, OPTIONAL, INDEX, app_identity, busy, check_zip, clone,
                           cold_checks, command, exchange, index_path, stats)

MARK = '冷备份核验通过'


def archive_to(folder, stream, expected, size):
    require(re.fullmatch('[a-f0-9]{64}', expected) and 0 < size <= 2 * 1024**3, '安装包参数不正确')
    target = folder / 'Mousa.zip'
    h = hashlib.sha256()
    with target.open('xb') as out:
        left = size
        while left:
            chunk = stream.read(min(left, 1024 * 1024))
            require(chunk, '安装包传输中断')
            out.write(chunk)
            h.update(chunk)
            left -= len(chunk)
    require(not stream.read(1) and h.hexdigest() == expected, '安装包长度或摘要不符')
    check_zip(target)
    command('/usr/bin/ditto', '-x', '-k', target, folder, timeout=300)
    require({f.name for f in folder.iterdir()} == {'Mousa.app', target.name}, '安装包展开内容不符合预期')
    return folder / 'Mousa.app'


class Upgrade:
    def __init__(self, host, store):
        self.host = host
        self.store = store

    def confirm_backup(self, path, ref, baseline, *, thorough):
        check_dir(path, self.host.dev, True)
        require(COPIED_SET <= {p.name for p in path.iterdir()} <= COPIED_SET.union(OPTIONAL),
                '冷备结构不符合升级约定')
        marker = path / 'clone.ok'
        require(regular(marker, self.host.dev).st_size < 100 and marker.read_text().strip() == MARK,
                '冷备没有通过原始核验')
        require(app_identity(path / 'Mousa.app', self.host.dev) == ref['from'], '旧版应用身份不匹配')
        if thorough:
            cold_checks(path, baseline, self.host.dev)

    def verify(self, ref, baseline, *, final=False):
        mac = self.host
        path = self.store.path(ref)
        require(check_dir(path, mac.dev, True) == ref['stamp']['inode'], '冷备根目录已经变化')
        self.confirm_backup(path, ref, baseline, thorough=not final)
        require(app_identity(mac.app, mac.dev) == ref['to'], '实际安装版本与待验收版本不同')
        pid, active = mac.baseline(thorough=not final)
        require(active['family'] == baseline['family'], '家庭成员或设备归属有变，暂停清理')
        require(active['key'] == baseline['key'] and active['counts'] == baseline['counts'],
                '检索库或曲目统计有变，暂停清理并保留恢复点')
        require(mac.status() == (pid, active['key']), '验收过程中应用或索引已切换')
        return True

    def audit(self, registration=None):
        mac, store = self.host, self.store
        current = app_identity(mac.app, mac.dev)
        _, live = mac.baseline()
        print('正式版本', current['version'], current['build'], '专辑/曲目/专辑曲目关联', live['counts'], flush=True)
        if store.state['pending'] or store.state['retire']:
            require(not registration, '有未完成的升级，禁止变更登记')
            raise Refused('上次更新仍待验收或清理，请执行 --m2-resume')
        if store.state['latest']:
            require(not registration, '已有完整回滚登记，不可覆盖')
            ref = store.state['latest']
            require(ref['to'] == current, '当前版本未按受管流程升级，暂停轮换')
            store.snapshot(ref)
            self.confirm_backup(store.path(ref), ref, store.state['baseline'], thorough=True)
            print('已核实受管回滚点', ref['from']['version'], ref['from']['build'], '待清理 0')
            return
        # 仅接管启用本机制前已独立验收的 264 → 265。其余历史目录永远不按名称推断为可删。
        require(current['build'] == 265 and current['version'] == '7.10.5', '找不到已登记回滚点')
        ref = {'kind': 'legacy', 'id': LEGACY, 'to': current}
        source = store.path(ref)
        check_dir(source, mac.dev, True)
        require(not busy(source), '首次登记的回滚点正被使用')
        old = app_identity(source / 'Mousa.app', mac.dev)
        require(old['version'] == '7.10.4' and old['build'] == 264, '旧回滚点版本不符')
        ref['from'] = old
        self.confirm_backup(source, ref, live, thorough=True)
        tree = Tree(source, mac.dev)
        ref['stamp'] = tree.stamp()
        proof = digest([store.owner, ref])
        if registration is None:
            print('只读检查通过，旧回滚点待登记', proof)
            return
        require(registration == proof and not busy(source), '审计后原回滚点有变化')
        require(self.verify(ref, live, final=True), '无法确认原有回滚点')
        store.register(ref, live)
        print('首次登记完成，原回滚点内容不变')

    def cold_copy(self, backup, work, ref, baseline):
        mac = self.host
        backup.mkdir(mode=0o700)
        check_dir(backup, mac.dev, True)
        # 只复制升级约定中的应用数据。绝不遍历资料库中记录的音乐路径。
        names = list(COPIED) + [n for n in OPTIONAL if os.path.lexists(mac.support / n)]
        # 先拒绝挂载点、外链等不属于这次升级的内容，再复制。核验完成前源目录也必须稳定。
        originals = {}
        for n in names:
            source = mac.support / n
            if source.is_dir():
                originals[n] = Tree(source, mac.dev)
            else:
                regular(source, mac.dev)
            clone(source, backup / n)
        tree = Tree(backup, mac.dev)
        require({x.name for x in backup.iterdir()} == set(names), '冷备有额外内容')
        for n in names:
            source = mac.support / n
            if n in originals:
                originals[n].recheck(private=False)
                tree.compare_clone(originals[n], n)
            else:
                require(regular(source, mac.dev).st_ino != tree.rows[n][0][0]
                        and file_hash(source) == tree.rows[n][1], '冷备设置内容不符')
        # 只对隔离副本做升级预检，不写入正式库或保留的回滚库。
        trial = work / 'verification'
        trial.mkdir(mode=0o700)
        original = index_path(backup / 'data', baseline['key'], mac.dev)
        clone(original, trial / INDEX)
        require(stats(trial / INDEX, mac.dev) == baseline['counts']
                and file_hash(trial / INDEX) == file_hash(original), '独立验证库未通过检查')
        cold_checks(backup, baseline, mac.dev)
        tree.mark_verified(MARK)
        tree.expect_app(Tree(mac.app, mac.dev, bundle=True))
        ref['stamp'] = tree.stamp()

    def install(self, stream, checksum, size):
        store, mac = self.store, self.host
        prior = store.state['latest']
        require(prior and not store.state['pending'] and not store.state['retire'],
                '请先登记原回滚点或完成上一轮续验')
        old = app_identity(mac.app, mac.dev)
        require(old == prior['to'], '当前应用与回滚链不一致')
        require(free_bytes(store.backups) > 8 * 1024**3 + size, '升级空间不足，未删除任何备份')
        require(os.access(mac.app.parent, os.W_OK), '当前用户无安装权限')
        mac.status(idle=True)
        print('核对上一份回滚备份及本次签名发行包', flush=True)
        store.snapshot(prior)
        if not os.path.lexists(store.cache):
            store.cache.mkdir(mode=0o700)
        key = new_id()
        ref = {'id': key, 'kind': 'rollback', 'from': old}
        temp = {'id': key, 'kind': 'work'}
        backup, work = store.path(ref), store.path(temp)
        work.mkdir(mode=0o700)
        check_dir(work, mac.dev, True)
        stage = archive_to(work, stream, checksum, size)
        target = app_identity(stage, mac.dev)
        require(target['build'] > old['build'], '仅接受更高的正式构建号')
        ref['to'] = target
        pid, baseline = mac.baseline()
        print('已核对发行包，将正常退出并建立冷备', flush=True)
        mac.stop(pid, baseline['key'])
        switched = False
        opened = False
        try:
            mac.stopped()
            self.cold_copy(backup, work, ref, baseline)
            require(app_identity(mac.app, mac.dev) == old and app_identity(stage, mac.dev) == target,
                    '冷备期间发生了应用变更')
            require(not os.path.lexists(backup / 'Mousa.app'), '冷备应用位置被占用')
            stage.rename(backup / 'Mousa.app')
            require({p.name for p in work.iterdir()} == {'Mousa.zip', 'verification'}
                    and {p.name for p in (work / 'verification').iterdir()} == {INDEX}
                    and file_hash(work / 'Mousa.zip') == checksum, '暂存区被修改')
            temp['stamp'] = Tree(work, mac.dev).stamp()
            store.prepare(ref, temp, baseline)
            mac.stopped()
            exchange(mac.app, backup / 'Mousa.app')
            switched = True
            self.confirm_backup(backup, ref, baseline, thorough=False)
            require(app_identity(mac.app, mac.dev) == target, '交换后正式应用校验失败')
            mac.start()
            opened = True
        finally:
            if not opened:
                # 只在确认新应用未运行时恢复旧程序，不回写用户数据。
                mac.stopped()
                if switched:
                    exchange(mac.app, backup / 'Mousa.app')
                require(app_identity(mac.app, mac.dev) == old, '需核实原应用，全部副本已保留')
                mac.start()
        print('新版已启动，等待服务恢复，暂不清理', flush=True)
        mac.wait()
        store.finish(self.verify)

    def resume(self):
        pending, mac = self.store.state['pending'], self.host
        if not pending and not self.store.state['retire']:
            require(self.store.state['latest'], '请先核对现有回滚点')
            self.audit()
            return
        if pending and app_identity(mac.app, mac.dev) == pending['backup']['from']:
            # 换包前中断或启动命令失败已恢复旧版。撤销待提交状态，不碰失败现场。
            prior = self.store.state['latest']
            require(prior and prior['to'] == pending['backup']['from'], '回滚链不连续')
            self.store.snapshot(prior)
            self.verify(prior, self.store.state['baseline'])
            self.store.cancel_pending()
            print('仍在运行旧版，保留失败现场及原回滚点，未执行清理')
            return
        self.store.finish(self.verify)


COPIED_SET = set(COPIED) | {'Mousa.app', 'clone.ok'}


def main(args):
    os.umask(0o077)
    mac = Mac()
    with Retention(mac.home, mac.volume, busy).lock() as store:
        worker = Upgrade(mac, store)
        if args == ['check']:
            worker.audit()
        elif len(args) == 2 and args[0] == 'enroll':
            worker.audit(args[1])
        elif args == ['resume']:
            worker.resume()
        elif len(args) == 3 and args[0] == 'install':
            worker.install(sys.stdin.buffer, args[1], int(args[2]))
        else:
            raise Refused('升级操作参数不正确')


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except Refused as exc:
        print('Mousa 升级已暂停。', exc, file=sys.stderr)
        sys.exit(2)
    except Exception as exc:
        print('Mousa 升级已暂停，保留回滚点。请核对本机状态。错误类型', type(exc).__name__, file=sys.stderr)
        sys.exit(3)
