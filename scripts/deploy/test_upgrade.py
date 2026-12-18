"""只用临时生成的应用、账号和数据库测试升级。不会启动应用、访问网络或连接用户资料。"""

import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import plistlib
import sqlite3
import stat
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import upgrade_macos as platform
from upgrade_m2 import MARK, Upgrade
from upgrade_retention import Refused, Retention, Tree


def write(path, contents):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(contents)


def sql(path, statements):
    path.parent.mkdir(parents=True, exist_ok=True)
    with contextlib.closing(sqlite3.connect(str(path))) as connection:
        connection.executescript(statements)


def contents(build):
    return {
        'Contents/Info.plist': plistlib.dumps({
            'CFBundleIdentifier': platform.BUNDLE,
            'CFBundleVersion': str(build),
            'CFBundleShortVersionString': '7.10.' + str(build - 260),
        }),
        'Contents/Resources/app.asar': b'app-' + str(build).encode(),
        'Contents/Frameworks/Test.framework/Versions/A/Test': b'framework',
    }


def app(path, build):
    for name, data in contents(build).items():
        write(path / name, data)
    (path / 'Contents/Frameworks/Test.framework/Versions/Current').symlink_to('A')


def zip_bytes(build, extra=None):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        for name, data in contents(build).items():
            entry = zipfile.ZipInfo('Mousa.app/' + name)
            entry.external_attr = (stat.S_IFREG | 0o600) << 16
            z.writestr(entry, data)
        for name, data, kind in extra or []:
            entry = zipfile.ZipInfo(name)
            entry.external_attr = (kind | 0o700) << 16
            z.writestr(entry, data)
    return buf.getvalue()


def populate(path):
    data = path / 'data'
    write(data / platform.FAMILY, json.dumps({
        'members': [{'id': 'member', 'name': '合成成员'}],
        'bindings': [{'device': 'synthetic', 'member': 'member', 'epoch': 1}],
    }).encode())
    sql(data / platform.COLLECTION, 'CREATE TABLE local_catalog_ledger(id); INSERT INTO local_catalog_ledger VALUES(1);')
    for name in (platform.GOVERNANCE, platform.PERSONAL, 'recommendations-test.sqlite'):
        sql(data / name, 'CREATE TABLE record(id); INSERT INTO record VALUES(1);')
    sql(data / 'artist-search/demo' / platform.INDEX,
        'CREATE TABLE albums(id); CREATE TABLE tracks(id); CREATE TABLE members(id);'
        'INSERT INTO albums VALUES(1); INSERT INTO tracks VALUES(1),(2); INSERT INTO members VALUES(1),(2);')
    write(data / 'recordings/保护.wav', b'example')
    write(data / 'reference-archives/参考.jpg', b'example')
    for name in platform.COPIED[1:]:
        target = path / name
        write(target if name in ('Preferences', 'Local State') else target / 'item', b'value')


class SampleMac:
    """只代替真实进程和音响。目录交换、解包、SQLite 和清理均在临时目录执行。"""

    def __init__(self, home):
        self.home, self.volume, self.dev = home, 'synthetic', home.stat().st_dev
        self.app = home / 'Applications/Mousa.app'
        self.support = home / 'Library/Application Support/Mousa'
        self.data = self.support / 'data'
        self.backups = self.support.parent / 'Mousa-UpdateBackups'
        self.prior = self.backups / 'attribution-oJAFLW-265'
        self.prior.mkdir(mode=0o700, parents=True)
        self.backups.chmod(0o700)
        self.running, self.ready, self.active = True, True, False
        app(self.prior / 'Mousa.app', 264)
        app(self.app, 265)
        populate(self.prior)
        populate(self.support)
        write(self.prior / 'clone.ok', (MARK + '\n').encode())
        write(self.support / 'mobile-connection/local', b'preserve')
        write(self.home / 'Music/原件.flac', b'original')
        write(self.backups / 'rollback-00000000000000000000000000000000/保留', b'unmanaged')
        write(self.home / 'Library/Caches/其他项目/保留', b'not managed')
        self.hold = None

    def store(self):
        return Retention(self.home, self.volume, lambda p: self.hold == p)

    def status(self, *, idle=False):
        if idle and self.active:
            raise Refused('仍在播放')
        if not self.running or not self.ready:
            raise Refused('合成服务未就绪')
        return 91, 'demo'

    def baseline(self, *, thorough=True):
        pid, key = self.status()
        index = platform.index_path(self.data, key, self.dev)
        return pid, {'key': key, 'family': platform.family(self.data, self.dev),
                     'counts': platform.stats(index, self.dev, thorough=thorough)}

    def stop(self, pid, key):
        if self.active:
            raise Refused('仍在播放')
        self.running = False

    def stopped(self):
        assert not self.running

    def start(self):
        self.running = True

    def wait(self):
        return self.status()


class UpgradeTests(unittest.TestCase):
    def setUp(self):
        root = os.environ.get('RUNNER_TEMP') if os.environ.get('GITHUB_ACTIONS') else os.environ.get('TMPDIR')
        if not root or not Path(root).is_absolute() or not os.access(root, os.W_OK):
            self.fail('请指定可写的测试临时根')
        self.temp = tempfile.TemporaryDirectory(dir=root, prefix='mousa-upgrade-test-')
        self.addCleanup(self.temp.cleanup)
        self.mac = SampleMac(Path(self.temp.name).resolve())
        self.before = Tree(self.mac.support, self.mac.dev).stamp()
        original_command = platform.command

        def simulated_command(*args, **kw):
            if args[0] == '/usr/bin/codesign':
                self.assertIn('--verify', args)
                self.assertIn('--strict', args)
                self.assertTrue(any(platform.TEAM in str(x) and platform.BUNDLE in str(x) for x in args))
                return b''
            self.assertIn(args[0], ('/bin/cp', '/usr/bin/ditto'))
            return original_command(*args, **kw)

        patches = [patch.object(platform, 'command', simulated_command),
                   patch('upgrade_m2.busy', return_value=False),
                   patch('upgrade_m2.free_bytes', return_value=20 * 1024**3)]
        for mock in patches:
            mock.start()
            self.addCleanup(mock.stop)
        self.out = io.StringIO()
        capture = contextlib.redirect_stdout(self.out)
        capture.__enter__()
        self.addCleanup(capture.__exit__, None, None, None)

    def tearDown(self):
        m = self.mac
        self.assertEqual((m.home / 'Music/原件.flac').read_bytes(), b'original')
        self.assertEqual((m.backups / 'rollback-00000000000000000000000000000000/保留').read_bytes(),
                         b'unmanaged')
        self.assertEqual((m.home / 'Library/Caches/其他项目/保留').read_bytes(), b'not managed')
        self.assertEqual(Tree(m.support, m.dev).stamp(), self.before)

    def enroll(self):
        with self.mac.store().lock() as store:
            worker = Upgrade(self.mac, store)
            worker.audit()
            proof = self.out.getvalue().strip().split()[-1]
            self.assertFalse(store.file.exists())
            worker.audit(proof)
            self.assertEqual(store.state['latest']['from']['build'], 264)
            self.assertEqual(store.file.stat().st_mode & 0o777, 0o600)

    def install(self, build=266):
        data = zip_bytes(build)
        with self.mac.store().lock() as store:
            Upgrade(self.mac, store).install(io.BytesIO(data), hashlib.sha256(data).hexdigest(), len(data))

    def assert_completed(self, build=266):
        with self.mac.store().lock() as store:
            record = store.state
            self.assertFalse(record['pending'] or record['retire'] or record['partial'])
            ref = record['latest']
            self.assertEqual(ref['from']['build'], build - 1)
            self.assertEqual(ref['to']['build'], build)
            self.assertFalse(self.mac.prior.exists())
            self.assertEqual(list(store.cache.iterdir()), [])
            self.assertEqual([p.parent for p in self.mac.backups.glob('*/clone.ok')], [store.path(ref)])
            self.assertEqual((store.path(ref) / 'mobile-connection/local').read_bytes(), b'preserve')
            self.assertEqual((self.mac.app / 'Contents/Resources/app.asar').read_bytes(), b'app-' + str(build).encode())
            self.assertTrue(self.mac.running)
            Upgrade(self.mac, store).audit()
            self.assertNotIn('原件', store.file.read_text())
            self.assertNotIn('合成成员', store.file.read_text())

    def test_enrollment_requires_unchanged_proof_and_cannot_overwrite(self):
        with self.mac.store().lock() as store:
            worker = Upgrade(self.mac, store)
            with self.assertRaises(Refused):
                worker.audit('0' * 64)
            self.assertFalse(store.file.exists())
        self.enroll()
        with self.mac.store().lock() as store:
            with self.assertRaises(Refused):
                Upgrade(self.mac, store).audit('0' * 64)

    def test_lock_and_corrupt_receipt_stop_everything(self):
        self.enroll()
        with self.mac.store().lock() as store:
            with self.assertRaises(Refused), self.mac.store().lock():
                self.fail('不应同时持锁')
            modified = json.loads(store.file.read_text())
            modified['record']['latest']['id'] = '../Mousa'
            store.file.write_text(json.dumps(modified))
        with self.assertRaises(Refused), self.mac.store().lock():
            self.fail('损坏回执不应加载')
        self.assertTrue(self.mac.prior.exists())

    def test_unsafe_reference_and_symlink_directory(self):
        with self.mac.store().lock() as store:
            for kind, name in [('work', '..'), ('rollback', '../Mousa'), ('legacy', '旧目录')]:
                with self.assertRaises(Refused):
                    store.path({'kind': kind, 'id': name})
            store.cache.symlink_to(self.mac.support)
            with self.assertRaises(Refused):
                store.path({'kind': 'work', 'id': 'f' * 32})

    def test_refuses_links_and_unknown_files(self):
        path = self.mac.home / 'staging'
        path.mkdir(mode=0o700)
        music = self.mac.home / 'Music/原件.flac'
        (path / 'link').symlink_to(music)
        with self.assertRaises(Refused):
            Tree(path, self.mac.dev)
        (path / 'link').unlink()
        os.link(music, path / 'hardlink')
        with self.assertRaises(Refused):
            Tree(path, self.mac.dev)
        (path / 'hardlink').unlink()
        tree = Tree(path, self.mac.dev)
        write(path / 'other', b'unknown')
        with self.assertRaises(Refused):
            tree.remove_exact()
        self.assertTrue((path / 'other').is_file())

    def test_zip_slip_and_link_writes(self):
        for extra in [
            [('Mousa.app/../../asset', b'x', stat.S_IFREG)],
            [('Mousa.app/Contents/info.plist', b'x', stat.S_IFREG)],
            [('Mousa.app/out', b'/outside', stat.S_IFLNK)],
            [('Mousa.app/link', b'Contents', stat.S_IFLNK), ('Mousa.app/link/new', b'x', stat.S_IFREG)],
        ]:
            path = self.mac.home / 'archive.zip'
            write(path, zip_bytes(266, extra))
            with self.assertRaises(Refused):
                platform.check_zip(path)

    def test_no_cleanup_when_prior_was_edited(self):
        self.enroll()
        write(self.mac.prior / '其他文件', b'new')
        with self.assertRaises(Refused):
            self.install()
        self.assertTrue(self.mac.prior.exists())
        self.assertTrue(self.mac.running)

    def test_bad_upload_and_insufficient_room_do_not_stop_app(self):
        self.enroll()
        with self.mac.store().lock() as store:
            with self.assertRaises(Refused):
                Upgrade(self.mac, store).install(io.BytesIO(b'bad'), 'a' * 64, 3)
        with patch('upgrade_m2.free_bytes', return_value=10):
            with self.assertRaises(Refused):
                self.install()
        self.assertTrue(self.mac.running)
        self.assertTrue(self.mac.prior.exists())


    @unittest.skipUnless(sys.platform == 'darwin', '需要 macOS APFS')
    def test_real_swap_and_retention_across_two_upgrades(self):
        self.enroll()
        self.install()
        self.assert_completed()
        self.install(267)
        self.assert_completed(267)


    def test_refuse_extra_files_during_final_recheck(self):
        tree = Tree(self.mac.prior, self.mac.dev)
        write(self.mac.prior / 'data/extra', b'unknown')
        with self.assertRaises(Refused):
            tree.recheck()

    def test_changed_root_cannot_be_swapped_for_cleanup(self):
        path = self.mac.home / 'temp'
        path.mkdir(mode=0o700)
        tree = Tree(path, self.mac.dev)
        path.rename(self.mac.home / 'replaced')
        path.mkdir(mode=0o700)
        with self.assertRaises(Refused):
            tree.remove_exact()
        self.assertTrue(path.is_dir())

    def test_reject_live_wal_in_cold_copy(self):
        write(self.mac.prior / 'data' / (platform.COLLECTION + '-wal'), b'unfinished')
        with self.mac.store().lock() as store, self.assertRaises(Refused):
            Upgrade(self.mac, store).audit()
        self.assertFalse(store.file.exists())

    def test_idle_check_requires_no_active_playback_or_recording(self):
        health = {'roon': {'transportState': 'stopped', 'status': 'paired'}, 'activeStreamCount': 0}
        playback = {'state': 'idle', 'canPause': False, 'canResume': False}
        zones = [{'selected': True}]
        platform.idle_sample(health, playback, zones)
        for changes in ({'activeStreamCount': 1}, {'recording': True}, {'activePlayback': True},
                        {'roon': {'status': 'paired', 'transportState': 'playing'}}):
            with self.assertRaises(Refused):
                platform.idle_sample(dict(health, **changes), playback, zones)
        with self.assertRaises(Refused):
            platform.idle_sample(health, playback, [{'selected': True, 'state': 'playing'}])

    @unittest.skipUnless(sys.platform == 'darwin', '需要 macOS APFS')
    def test_not_newer_or_playing(self):
        self.enroll()
        for build in (264, 265, 266):
            self.mac.active = build == 266
            with self.assertRaises(Refused):
                self.install(build)
        self.assertTrue(self.mac.running)
        self.assertTrue(self.mac.prior.exists())
        self.assertEqual(platform.app_identity(self.mac.app, self.mac.dev)['build'], 265)

    @unittest.skipUnless(sys.platform == 'darwin', '需要 macOS APFS')
    def test_verification_stops_then_resumes_after_restart(self):
        self.enroll()
        with patch.object(self.mac, 'wait', side_effect=Refused('服务超时')), self.assertRaises(Refused):
            self.install()
        with self.mac.store().lock() as store:
            pending = store.state['pending']
            self.assertTrue(self.mac.prior.is_dir())
            self.assertTrue((store.path(pending['work']) / 'verification/catalog.sqlite').exists())
            self.assertTrue((store.path(pending['backup']) / 'Mousa.app').exists())
            self.assertEqual(store.state['latest']['from']['build'], 264)
            worker = Upgrade(self.mac, store)
            self.mac.ready = False
            with self.assertRaises(Refused):
                worker.resume()
            self.mac.ready = True
            actual = self.mac.baseline()
            for diff in ({'counts': [1, 1, 1]}, {'family': 'changed'}, {'key': 'different'}):
                with patch.object(self.mac, 'baseline', return_value=(91, dict(actual[1], **diff))):
                    with self.assertRaises(Refused):
                        worker.resume()
            self.assertTrue(self.mac.prior.is_dir())
            self.assertFalse(store.state['retire'])
            worker.resume()
        self.assert_completed()

    @unittest.skipUnless(sys.platform == 'darwin', '需要 macOS APFS')
    def test_incomplete_backup_never_authorizes_cleanup(self):
        self.enroll()
        with patch.object(self.mac, 'wait', side_effect=Refused('暂未确认')), self.assertRaises(Refused):
            self.install()
        with self.mac.store().lock() as store:
            pending = store.state['pending']
            write(store.path(pending['backup']) / 'data' / platform.PERSONAL, b'bad')
            with self.assertRaises(Refused):
                Upgrade(self.mac, store).resume()
            self.assertTrue(store.path(pending['work']).is_dir())
            self.assertTrue(self.mac.prior.exists())

    @unittest.skipUnless(sys.platform == 'darwin', '需要 macOS APFS')
    def test_unique_audio_and_reference_assets_in_prior_are_protected(self):
        write(self.mac.prior / 'data/alone.flac', b'only one')
        write(self.mac.prior / 'data/reference-archives/other.png', b'only one')
        self.enroll()
        with self.assertRaisesRegex(Refused, '录音或参考资料'):
            self.install()
        with self.mac.store().lock() as store:
            self.assertEqual(store.state['latest']['from']['build'], 265)
            self.assertEqual((self.mac.prior / 'data/alone.flac').read_bytes(), b'only one')
            self.assertTrue((self.mac.prior / 'data/reference-archives/other.png').exists())

    @unittest.skipUnless(sys.platform == 'darwin', '需要 macOS APFS')
    def test_preserves_in_use_then_can_resume(self):
        self.enroll()
        self.mac.hold = self.mac.prior
        with self.assertRaisesRegex(Refused, '占用'):
            self.install()
        self.assertTrue(self.mac.prior.exists())
        with self.mac.store().lock() as store:
            self.assertEqual(store.state['retire'][0]['kind'], 'legacy')
            self.mac.hold = None
            Upgrade(self.mac, store).resume()
        self.assert_completed()

    def interrupt_prune(self, apply_to_backup=False):
        self.enroll()
        unlink = os.unlink
        count = 0

        def interrupt(name, *args, **kw):
            nonlocal count
            if not apply_to_backup or name == 'Current':
                if not apply_to_backup:
                    unlink(name, *args, **kw)
                count += 1
                raise OSError('模拟意外中断')
            return unlink(name, *args, **kw)

        with patch('upgrade_retention.os.unlink', interrupt), self.assertRaisesRegex(OSError, '模拟意外'):
            self.install()
        self.assertEqual(count, 1)

    @unittest.skipUnless(sys.platform == 'darwin', '需要 macOS APFS')
    def test_interrupted_prune_cannot_remove_unknown_additions(self):
        self.interrupt_prune()
        with self.mac.store().lock() as store:
            self.assertTrue(store.state['partial'])
            extra = store.path(store.state['retire'][0]) / '新增的文件'
            write(extra, b'preserve')
            with self.assertRaises(Refused):
                Upgrade(self.mac, store).resume()
            self.assertTrue(extra.exists())
            self.assertTrue(self.mac.prior.exists())

    @unittest.skipUnless(sys.platform == 'darwin', '需要 macOS APFS')
    def test_can_resume_deleting_partly_removed_bundle(self):
        self.interrupt_prune(apply_to_backup=True)
        with self.mac.store().lock() as store:
            self.assertTrue(store.state['partial'])
            Upgrade(self.mac, store).resume()
        self.assert_completed()

    @unittest.skipUnless(sys.platform == 'darwin', '需要 macOS APFS')
    def test_failed_cold_copy_has_no_success_marker(self):
        self.enroll()
        with patch('upgrade_m2.cold_checks', side_effect=Refused('数据库错误')), self.assertRaises(Refused):
            self.install()
        self.assertTrue(self.mac.running)
        self.assertEqual(list(self.mac.backups.glob('*/clone.ok')), [self.mac.prior / 'clone.ok'])
        self.assertEqual(platform.app_identity(self.mac.app, self.mac.dev)['build'], 265)

    @unittest.skipUnless(sys.platform == 'darwin', '需要 macOS APFS')
    def test_atomic_exchange_failure_preserves_previous_backup(self):
        self.enroll()
        with patch('upgrade_m2.exchange', side_effect=Refused('交换失败')), self.assertRaises(Refused):
            self.install()
        self.assertTrue(self.mac.running)
        self.assertTrue(self.mac.prior.exists())
        with self.mac.store().lock() as store:
            self.assertTrue(store.state['pending'])
            Upgrade(self.mac, store).resume()
            self.assertFalse(store.state['pending'] or store.state['retire'])
            self.assertEqual(store.state['latest']['from']['build'], 264)
            self.assertTrue(self.mac.prior.exists())
            self.assertTrue(list(store.cache.iterdir()))


    @unittest.skipUnless(sys.platform == 'darwin', '需要 macOS APFS')
    def test_idempotent_resume_and_last_recheck_failure(self):
        self.enroll()
        existing = Upgrade.verify

        def final_unavailable(worker, ref, baseline, *, final=False):
            if final:
                raise Refused('验收后服务中断')
            return existing(worker, ref, baseline)

        with patch.object(Upgrade, 'verify', final_unavailable), self.assertRaisesRegex(Refused, '服务中断'):
            self.install()
        with self.mac.store().lock() as store:
            self.assertTrue(store.state['partial'])
            self.assertTrue(self.mac.prior.is_dir())
            self.assertTrue((store.path(store.state['retire'][0]) / 'Mousa.zip').is_file())
            worker = Upgrade(self.mac, store)
            worker.resume()
            marker = store.file.read_bytes()
            worker.resume()
            self.assertEqual(marker, store.file.read_bytes())
        self.assert_completed()

    @unittest.skipUnless(sys.platform == 'darwin', '需要 macOS APFS')
    def test_failed_start_restores_previous_application_only(self):
        self.enroll()
        start = self.mac.start
        starts = []

        def open_app():
            version = platform.app_identity(self.mac.app, self.mac.dev)['build']
            starts.append(version)
            if version == 266:
                raise Refused('无法启动新应用')
            start()

        with patch.object(self.mac, 'start', open_app), self.assertRaisesRegex(Refused, '启动新应用'):
            self.install()
        self.assertEqual(starts, [266, 265])
        self.assertTrue(self.mac.running)
        with self.mac.store().lock() as store:
            Upgrade(self.mac, store).resume()
            self.assertFalse(store.state['pending'])
            self.assertEqual(store.state['latest']['from']['build'], 264)
            self.assertTrue(self.mac.prior.is_dir())

    @unittest.skipUnless(sys.platform == 'darwin', '需要 macOS APFS')
    def test_live_source_link_is_not_cloned_or_followed(self):
        self.enroll()
        link = self.mac.data / 'foreign'
        link.symlink_to(self.mac.home / 'Music')
        try:
            with self.assertRaises(Refused):
                self.install()
            self.assertTrue(self.mac.running)
            self.assertTrue(self.mac.prior.exists())
            self.assertFalse(list(self.mac.backups.glob('rollback-*/data/foreign')))
        finally:
            link.unlink()

    def test_wrong_volume_and_receipt_links_are_refused(self):
        self.enroll()
        with self.assertRaises(Refused), Retention(self.mac.home, 'different', lambda _: False).lock():
            self.fail('卷身份不匹配')
        store = self.mac.store()
        store.file.rename(store.file.with_suffix('.saved'))
        store.file.symlink_to(store.file.with_suffix('.saved'))
        with self.assertRaises(Refused), store.lock():
            self.fail('不允许回执链接')

    @unittest.skipUnless(sys.platform == 'darwin', '需要 macOS APFS')
    def test_changed_verification_copy_blocks_rotation(self):
        self.enroll()
        with patch.object(self.mac, 'wait', side_effect=Refused('服务超时')), self.assertRaises(Refused):
            self.install()
        with self.mac.store().lock() as store:
            work = store.path(store.state['pending']['work'])
            write(work / 'verification/catalog.sqlite', b'changed')
            with self.assertRaisesRegex(Refused, '待清理项已改变'):
                Upgrade(self.mac, store).resume()
            self.assertTrue(self.mac.prior.is_dir())
            self.assertTrue((work / 'Mousa.zip').is_file())
            self.assertTrue(store.path(store.state['latest']).is_dir())


if __name__ == '__main__':
    unittest.main()
