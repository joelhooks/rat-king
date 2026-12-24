import contextlib
import hashlib
import io
import json
import os
from pathlib import Path
import plistlib
import sys
import tempfile
import unittest
from unittest.mock import patch

import retired_ship_releases as cleanup


class RetiredReleases(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory(dir=os.environ.get('MUSTER_SCRATCH'))
        self.addCleanup(scratch.cleanup)
        self.base = Path(scratch.name).resolve()
        self.root = self.base / 'state/fleet/ship-releases'
        self.state = self.root.parent
        self.live = self.base / 'releases'
        self.source = self.base / 'source'
        self.agents = self.base / 'LaunchAgents'
        self.daemons = self.base / 'LaunchDaemons'
        self.scripts = self.base / 'bin'
        self.manifest = self.base / 'manifest.json'
        for path in (self.root, self.live, self.source, self.agents, self.daemons, self.scripts):
            path.mkdir(parents=True)
        (self.root / cleanup.MARKER).touch()
        self.stage = self.state / 'stage.json'
        self.receipts = self.state / 'ship-receipts.jsonl'
        self.checkpoint = self.state / 'ship-checkpoint.json'
        self.ship = dict(source=str(self.source), repository='example/network', releases=str(self.live),
                         receipts=str(self.receipts), checkpoint=str(self.checkpoint))
        self.stage.write_text(json.dumps(dict(ship=self.ship)))
        self.history('a' * 40, 'b' * 40)
        self.listing = f'p{os.getpid()}\0\nfcwd\0n/elsewhere\0\n'.encode()
        original = cleanup.run

        def commands(args, cwd, data=b''):
            if args[0] == 'lsof':
                if not self.listing:
                    raise OSError('lsof failed')
                return self.listing
            if args[:2] == ['git', 'ls-remote']:
                args = [*args[:-1], str(self.base / (args[-1] + '.git'))]
            return original(args, cwd, data)

        self.enterContext(patch.object(cleanup, 'run', commands))
        self.enterContext(patch.object(cleanup, 'locations', return_value=[
            self.agents, self.daemons, self.scripts, self.state, self.live]))
        self.enterContext(contextlib.redirect_stdout(io.StringIO()))

    def history(self, *shas):
        self.receipts.write_text(''.join(json.dumps(dict(sha=s, result='success')) + '\n' for s in shas))
        self.checkpoint.write_text(json.dumps(dict(successful=shas[-1])))

    def log(self, key):
        path = self.root / (key * 40 + '.install.log')
        path.write_text('log')
        return path

    def plan(self):
        cleanup.audit(self.root, self.manifest)
        data = self.manifest.read_bytes()
        self.sha = hashlib.sha256(data).hexdigest()
        return {i['name']: i for i in json.loads(data)['entries']}

    def apply(self):
        return {i['name']: i for i in cleanup.audit(self.root, self.manifest, self.sha)}

    def test_only_approved_unchanged_entries_disappear_even_after_interruption(self):
        logs = [self.log(key) for key in 'abcdef']
        linked = self.root / 'probe2.install.log'
        linked.symlink_to(self.checkpoint)
        plan = self.plan()
        for index, path in enumerate(logs):
            self.assertEqual(path.read_text(), 'log')
            self.assertEqual(plan[path.name]['action'], 'keep' if index < 2 else 'remove')
        self.assertEqual(plan[linked.name]['action'], 'keep')
        with self.assertRaisesRegex(ValueError, 'SHA-256'):
            cleanup.audit(self.root, self.manifest, '0' * 64)
        self.assertTrue(all(p.exists() for p in logs))
        logs[4].write_text('new')
        extra = self.log('1')
        original = cleanup.os.unlink
        calls = []

        def interrupt(name, **kwargs):
            if calls:
                raise KeyboardInterrupt
            calls.append(name)
            original(name, **kwargs)

        with patch.object(cleanup.os, 'unlink', interrupt), self.assertRaises(KeyboardInterrupt):
            self.apply()
        self.assertFalse(logs[2].exists())
        self.assertTrue(logs[3].exists())
        self.apply()
        self.apply()
        self.assertEqual(set(self.root.iterdir()), {logs[0], logs[1], logs[4], extra, linked,
                                                   self.root / cleanup.MARKER})
        self.assertTrue(linked.is_symlink() and self.checkpoint.exists())

    def test_recheck_process_receipts_references_and_read_failures(self):
        candidate = self.log('c')
        self.assertEqual(self.plan()[candidate.name]['action'], 'remove')
        idle = self.listing
        for record in ('fcwd', 'f23'):
            self.listing = idle + f'{record}\0n{candidate}\0\n'.encode()
            self.assertIn('open file', self.apply()[candidate.name]['reason'])
        info = candidate.stat()
        self.listing = idle + f'f24\0D{info.st_dev:#x}\0i{info.st_ino}\0n/alias\0\n'.encode()
        self.assertIn('open file', self.apply()[candidate.name]['reason'])
        self.listing = b''
        self.assertIn('lsof', self.apply()[candidate.name]['reason'])
        self.listing = idle
        for name in ('job.plist', 'script', 'link'):
            file = (self.agents if name.endswith('.plist') else self.scripts) / name
            if name == 'link':
                file.symlink_to(candidate)
            elif name == 'script':
                file.write_text('exec ' + str(candidate))
            else:
                file.write_bytes(plistlib.dumps(dict(Program=str(candidate)), fmt=plistlib.FMT_BINARY))
            self.assertIn(name, self.apply()[candidate.name]['reason'])
            file.unlink()
        self.history('c' * 40, 'b' * 40)
        self.assertIn('rollback', self.apply()[candidate.name]['reason'])
        self.receipts.write_text('bad')
        self.assertEqual(self.apply()[candidate.name]['action'], 'keep')
        self.assertTrue(candidate.exists())

    def test_launchd_reads_only_plists_and_searches_nonstandard_xml(self):
        candidate = self.log('c')
        backup = self.daemons / 'job.plist.pre-upgrade'
        backup.touch(mode=0)
        agent = self.agents / 'job.plist'
        xml = '<?xml version="1.0"?><plist><!-- --https --><string>{}</string></plist>'
        agent.write_text(xml.format('unrelated'))
        original = Path.open

        def restricted(file, *args, **kwargs):
            if file.name.startswith('job.') and file.parent == self.daemons:
                raise PermissionError(str(file))
            return original(file, *args, **kwargs)

        with patch.object(Path, 'open', restricted):
            self.assertEqual(self.plan()[candidate.name]['action'], 'remove')
            self.assertIn('invoking user', json.loads(self.manifest.read_bytes())['processVisibility'])
            agent.write_text(xml.format(candidate))
            self.assertIn('reference:', self.apply()[candidate.name]['reason'])
            agent.unlink()
            backup.rename(self.daemons / 'job.plist')
            self.assertIn('LaunchDaemons', self.apply()[candidate.name]['reason'])
            self.assertTrue(candidate.exists())

    def test_existing_manifest_rejected_before_scanning(self):
        self.manifest.write_text('existing')
        with patch.object(cleanup, 'snapshot', side_effect=AssertionError), self.assertRaises(FileExistsError):
            self.plan()
        self.assertEqual(self.manifest.read_text(), 'existing')

    def test_target_boundaries(self):
        for target in (self.live, self.live / 'child', self.live.parent):
            with self.assertRaises((ValueError, OSError)):
                cleanup.audit(target, self.manifest)
        alias = self.base / 'alias'
        alias.symlink_to(self.base)
        with self.assertRaisesRegex(ValueError, 'symlink'):
            cleanup.audit(alias / 'state/fleet/ship-releases', self.manifest)
        for live in (self.root, self.state, self.root / 'nested'):
            live.mkdir(exist_ok=True)
            self.stage.write_text(json.dumps(dict(ship=dict(self.ship, releases=str(live)))))
            with self.assertRaisesRegex(ValueError, 'overlaps'):
                self.plan()
        self.stage.write_text(json.dumps(dict(ship=self.ship)))
        (self.root / cleanup.MARKER).unlink()
        with self.assertRaises(FileNotFoundError):
            self.plan()
        self.root.rename(self.base / 'old')
        self.root.symlink_to(self.base / 'old')
        with self.assertRaisesRegex(ValueError, 'symlink'):
            self.plan()

    def test_probe_tree_digest_and_no_follow(self):
        for key in ('3', '4'):
            deps = self.root / ('zz-probe' + key) / 'rk/node_modules'
            deps.mkdir(parents=True)
            (deps / 'link').symlink_to(self.live)
            (deps / 'file').write_bytes(b'old')
            (deps / 'hardlink').hardlink_to(deps / 'file')
        sentinel = self.live / 'safe'
        sentinel.write_text('safe')
        self.plan()
        info = (deps / 'file').stat()
        (deps / 'file').write_bytes(b'new')
        os.utime(deps / 'file', ns=(info.st_atime_ns, info.st_mtime_ns))
        self.apply()
        self.assertTrue(deps.exists())
        self.assertFalse((self.root / 'zz-probe3').exists())
        self.assertEqual(sentinel.read_text(), 'safe')

    def test_attempt_rechecks_pins_and_changes_during_process_inspection(self):
        for key in 'abc':
            attempt = self.root / ('attempt-desk-' + key * 6)
            attempt.mkdir()
            config = dict(ship=dict(releases=str(self.root)), shipAttempt=dict(sha=key * 40))
            (attempt / 'stage.json').write_text(json.dumps(config))
        plan = self.plan()
        self.assertEqual([name for name, row in plan.items() if row['action'] == 'remove'], [attempt.name])

        def concurrent_write(path):
            (path / 'stage.json').write_text('changed')
            return set()

        with patch.object(cleanup, 'idle', concurrent_write):
            self.assertIn('changed', self.apply()[attempt.name]['reason'])
        self.assertEqual((attempt / 'stage.json').read_text(), 'changed')

    def repositories(self):
        git = cleanup.git
        git(self.source, 'init', '-q', '-b', 'main')
        (self.source / 'source').write_text('published')
        (self.source / '.gitignore').write_text('build/\nnode_modules/\n.env\n')
        git(self.source, 'add', 'source', '.gitignore')
        git(self.source, '-c', 'user.name=Test', '-c', 'user.email=fixture', 'commit', '-qm', 'first')
        for name, host in [('origin', 'github.com'), ('walgit', 'mirror.example.org')]:
            git(self.base, 'clone', '-q', '--bare', str(self.source), str(self.base / (name + '.git')))
            git(self.source, 'remote', 'add', name, f'https://{host}/example/network.git')
        git(self.source, 'config', 'user.name', 'Test')
        git(self.source, 'config', 'user.email', 'fixture')

    def test_git_requires_clean_worktree_and_reachable_history(self):
        self.repositories()
        git = cleanup.git
        remote = self.base / 'origin.git'
        for key in range(8):
            repo = self.root / f'probe{key}'
            git(self.base, 'clone', '-q', str(remote), str(repo))
            git(repo, 'config', 'user.name', 'Test')
            git(repo, 'config', 'user.email', 'fixture')
            (repo / 'build').mkdir()
            (repo / 'build/output').touch()
            if key == 1:
                (repo / 'extra').touch()
            if key in (2, 3, 4, 7):
                (repo / 'source').write_text('local')
            if key == 3:
                git(repo, 'stash', 'push', '-q')
            if key in (4, 7):
                git(repo, 'commit', '-qam', 'local')
            if key == 5:
                (repo / '.env').touch()
            if key == 6:
                (repo / '.git/info/exclude').write_text('private\n')
                (repo / 'private').touch()
            if key == 7:
                git(repo, 'switch', '-q', '--detach', 'HEAD~1')
                git(repo, 'branch', '-D', 'main')
        plan = self.plan()
        self.assertEqual(plan['probe0']['action'], 'remove', plan['probe0'])
        for key in range(1, 5):
            self.assertIn('untracked' if key < 3 else 'commit or stash', plan[f'probe{key}']['reason'])
        for key in (5, 6):
            self.assertIn('unexpected ignored', plan[f'probe{key}']['reason'])
        self.assertIn('commit or stash', plan['probe7']['reason'])
        remote.rename(self.base / 'offline')
        self.assertEqual(self.apply()['probe0']['action'], 'keep')
        (self.base / 'offline').rename(remote)
        self.assertEqual(self.apply()['probe0']['action'], 'removed')


    def test_local_clone_reports_copied_and_missing_unreachable_commits(self):
        self.repositories()
        git = cleanup.git
        copied = git(self.source, 'commit-tree', 'HEAD^{tree}', '-m', 'leftover')
        repo = self.root / 'probe1'
        git(self.base, 'clone', '-q', str(self.source), str(repo))
        missing = git(repo, '-c', 'user.name=Test', '-c', 'user.email=fixture',
                      'commit-tree', 'HEAD^{tree}', '-m', 'dropped')
        row = self.plan()[repo.name]
        self.assertEqual(row['action'], 'remove', row)
        self.assertEqual({o['sha']: o['inSource'] for o in row['unreachable']}, {copied: True, missing: False})
        self.assertEqual(self.apply()[repo.name]['action'], 'removed')

    def test_mirror_and_non_branch_refs_count_as_publication(self):
        self.repositories()
        git = cleanup.git
        for remote, ref in [('origin', 'refs/pull/5/head'), ('walgit', 'refs/heads/rescue')]:
            tip = git(self.source, 'commit-tree', 'HEAD^{tree}', '-m', remote)
            git(self.source, 'update-ref', ref, tip)
            git(self.base / (remote + '.git'), 'fetch', '-q', str(self.source), f'{ref}:{ref}')
        repo = self.root / 'probe1'
        git(self.base, 'clone', '-q', str(self.source), str(repo))
        git(repo, 'fetch', '-q', 'origin', 'refs/pull/5/head:refs/tags/review')
        self.assertEqual(self.plan()[repo.name]['action'], 'remove')

    def test_partial_checkout_keeps_git_until_worktree_is_gone(self):
        self.repositories()
        repo = self.root / 'probe1'
        cleanup.git(self.base, 'clone', '-q', str(self.source), str(repo))
        self.assertEqual(self.plan()[repo.name]['action'], 'remove')
        original = os.unlink
        removed = []

        def fail_second(name, **kwargs):
            if removed:
                raise PermissionError('fixture')
            original(name, **kwargs)
            removed.append(name)

        with patch.object(cleanup.os, 'unlink', fail_second):
            self.assertEqual(self.apply()[repo.name]['action'], 'partial')
        self.assertEqual(len(removed), 1)
        self.assertEqual(cleanup.git(repo, 'rev-parse', 'HEAD'), cleanup.git(self.source, 'rev-parse', 'HEAD'))
        self.assertIn('changed', self.apply()[repo.name]['reason'])


if __name__ == '__main__':
    unittest.main(testRunner=unittest.TextTestRunner(stream=sys.stdout, verbosity=2))
