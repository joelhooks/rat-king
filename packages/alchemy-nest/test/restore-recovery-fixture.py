"""Exercise the bundle, reader and swap child with one failure per boundary."""
import fcntl
import hashlib
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile

root = Path(sys.argv[1])
runner = root / 'runner.mjs'
source = (root / 'reader.py').read_text().replace("'/usr/local/bin/node'", repr(sys.argv[2]))
control = Path(__file__).resolve().parents[3] / 'stacks/nest/restore-control.py'
runner.chmod(0o600)
archive = '20260101T000000.000000Z-' + 'e' * 32
share = root / 'share'
snapshot = share / archive
snapshot.mkdir(parents=True)
payload = snapshot / 'mailbox.tar.gz'
names = ('celld', 'seaweedfs')
units = ['rat-king-' + name + '.service' for name in names]
with tarfile.open(payload, 'w:gz') as tar:
    for name in names:
        directory = root / name
        directory.mkdir()
        (directory / 'letter').write_bytes(b'invented')
        tar.add(directory, arcname=name)
(snapshot / 'manifest.json').write_text(json.dumps({
    'format': 4, 'trees': {name: dict(bytes=8, files=1, directories=0) for name in names},
    'bytes': {payload.name: payload.stat().st_size},
    'sha256': {payload.name: hashlib.sha256(payload.read_bytes()).hexdigest()},
}))

tools = root / 'tools'
tools.mkdir()
(tools / 'python3').symlink_to(sys.executable)
for tool in ('findmnt', 'sync', 'ionice', 'systemctl', 'busctl', 'ss', 'systemd-run'):
    executable = tools / tool
    executable.write_text('#!' + sys.executable + '\n' + r"""
import json, os, sys
from pathlib import Path
home = Path(os.environ['HOME'])
run = Path(os.environ['RAT_KING_RESTORE_JOURNAL']).parent
marker = run.parent / 'writer-lock'
def drop(unit):
    return home / '.config/systemd/user' / (unit + '.d/99-restore-writer-lock.conf')
def fail(label):
    if os.environ['FAULT'] == label and not (home / 'hit').exists():
        (home / 'hit').touch()
        sys.exit(1)
name = Path(sys.argv[0]).name
if name == 'systemd-run':
    import subprocess
    assert sys.argv.count('/usr/bin/flock') == 1
    fail('launch')
    if 'snapshot-reconcile' not in sys.argv:
        sys.exit(0)
    unit = next(arg.removeprefix('--unit=') for arg in sys.argv if arg.startswith('--unit='))
    # A failed transient unit remains loaded. Reusing the name is an error.
    loaded = home / unit
    loaded.touch(exist_ok=False)
    args = sys.argv[sys.argv.index('/usr/bin/flock'):]
    job = subprocess.run(args, stdout=sys.stderr)
    if job.returncode:
        loaded.write_text('failed')
        if os.environ['FAULT'] != 'launch':
            sys.exit(1)
elif name == 'findmnt':
    print(os.environ['SHARE'])
elif name == 'ss':
    assert 'restored' not in (run / 'events').read_text().splitlines()
    (home / 'listeners').touch()
    fail('listeners')
    if (home / 'rat-king-claude-sidecar.service').exists():
        print('LISTEN 0 128 127.0.0.1:18789 0.0.0.0:* cgroup:/fake/rat-king-claude-sidecar.service')
    for port in [18888, 28888, 19333, 29333, 18333, 28333, 18081, 28081, 18787, 18788]:
        address = '203.0.113.10' if port == 18787 else '127.0.0.1'
        owner = 'celld' if port in (18787, 18788) else 'seaweedfs'
        print(f'LISTEN 0 128 {address}:{port} 0.0.0.0:* cgroup:/fake/rat-king-{owner}.service')
elif name == 'sync' and Path(sys.argv[-1]) == home / 'data':
    assert marker.exists()
    (home / 'synced').touch()
    fail('sync')
elif name == 'busctl':
    fail('bus-' + ('celld' if 'celld' in sys.argv[-3] else 'seaweedfs'))
    if os.environ['FAULT'] == 'wrong-assertion':
        (home / 'hit').touch()
        marker = marker.with_name('unrelated')
    print(json.dumps(dict(type='a(sbbsi)', data=[['AssertPathExists', False, True, str(marker), 0]])))
elif name == 'systemctl':
    action = sys.argv[2]
    if action == 'daemon-reload':
        fail('reload')
        if (home / 'reloaded').exists():
            fail('unlock-reload')
        with (home / 'reloaded').open('a') as log:
            print('reload', file=log)
        sys.exit(0)
    unit = sys.argv[3]
    short = unit.split('-')[-1].split('.')[0]
    active = home / unit
    state = 'active' if active.exists() else 'inactive'
    if os.environ.get('CLOSE_CHECK') and action != 'show':
        (home / 'forbidden').touch()
        sys.exit(1)
    if action == 'show':
        if 'restore-' in unit or 'reconcile-' in unit:
            print((home / unit).read_text() if (home / unit).is_file() else 'inactive')
        elif 'DropInPaths' in sys.argv:
            print(os.environ.get('LOADED_GUARD', ''))
        elif '--value' in sys.argv:
            print(state if 'ActiveState' in sys.argv else '/fake/' + unit)
        elif 'ControlGroup' in ' '.join(sys.argv):
            print('/fake/' + unit)
        else:
            fail('show-' + short)
            print('ActiveState=' + state + '\nResult=success')
    elif action == 'stop':
        if not os.environ.get('NIGHTLY'):
            assert marker.read_text().startswith(run.name)
            assert (home / 'reloaded').exists()
            for peer in ('rat-king-seaweedfs.service', 'rat-king-celld.service'):
                assert drop(peer).read_text() == '[Unit]\nAssertPathExists=!' + str(marker) + '\n'
            fail('before-stop-' + short)
        active.unlink(missing_ok=True)
        fail('after-stop-' + short)
    elif action == 'start':
        if os.environ.get('FAIL_START') == short:
            sys.exit(1)
        if marker.exists() and drop(unit).exists():
            sys.exit(1)
        if short == 'celld':
            assert (home / 'rat-king-seaweedfs.service').exists()
        active.touch()
    elif action == 'is-active':
        print(state)
        sys.exit(0 if active.exists() else 3)
    else:
        raise AssertionError(action)
""")
    executable.chmod(0o700)

# Simulate I/O errors before an operation. A hit file proves the fault ran.
points = [
    'no_links(folder)', 'folder.mkdir(mode=0o700, exist_ok=True)',
    "with drop.open('x') as file:", "file.write(self.expected())",
    'sync_directory(self.units)', "with self.owner.open('x') as file:",
    'file.write(self.run.name', 'sync_directory(self.run)', 'os.link(self.owner, self.marker)',
    'sync_directory(self.root)', 'if not self.marker.samefile(self.owner):',
    "result = step('snapshot-restore'", 'local = private_restore_stage()',
    'aside.mkdir(mode=0o700)', 'mark_move_intent()', "(data / name).rename(aside / name)",
]
faults = ['reload', 'bus-celld', 'bus-seaweedfs', 'before-stop-celld', 'before-stop-seaweedfs',
          'after-stop-celld', 'after-stop-seaweedfs', 'show-celld', 'show-seaweedfs', 'double', 'stale', 'sync', 'unlock-reload', 'listeners', 'wrong-assertion', 'wrong-archive', 'owner-sync', 'folder-sync', 'reader-hash', 'missing-final', 'launch', 'kill-swap', 'recover-originals']
cases = [(label, None) for label in faults] if sys.argv[3] == 'services' else [('io', point) for point in points]
def check_close_dispatch():
    # Exercise the production runtime with a recording transport only.
    instance = root / 'instance.json'
    instance.write_text(json.dumps(dict(
        domains=['example'], hosts=['example'], ips=['203.0.113.10'], secretNames=['example'], sites=['example'],
        nodes=dict(node=dict(home=str(root), dataRoot=str(root / 'data'), ssh='example@zzexample',
                             tailnetIPv4='203.0.113.10')))))
    instance.chmod(0o600)
    ssh = tools / 'ssh'
    ssh.write_text('#!' + sys.executable + ' -I\n' + """
import os, pathlib, sys
root = pathlib.Path(os.environ['HOME'])
if 'uname -s; id -u' in sys.argv[-1]:
    print('Linux', 1000, sep=chr(10))
    sys.exit(0)
quote = chr(39) + chr(92) + chr(39) + chr(39)
for action in ('close', 'status', 'start', 'reconcile'):
    if quote + action + quote + ' ' + quote + str(root) in sys.argv[-1]:
        with (root / 'calls').open('a') as out:
            print(action, file=out)
        print('[]' if action == 'status' else (root / 'reply').read_text())
        sys.exit(0)
sys.exit(1)
""")
    ssh.chmod(0o700)
    program = """
import { Effect } from 'effect'
import { run } from './stacks/nest/runtime.ts'
const result = await Effect.runPromiseExit(run(process.argv[1], undefined, {}, process.argv.slice(2)))
console.log(result._tag === 'Success' ? 'OK' : JSON.stringify(result.cause))
"""
    def invoke(*flags, approved='true', action='restore-close', reply='busy', expected=()):
        (root / 'calls').write_text('')
        (root / 'reply').write_text(reply)
        response = subprocess.run([sys.argv[2], '--input-type=module', '-e', program, action, *flags],
                                  cwd=control.parents[2], capture_output=True, text=True, timeout=20, check=True,
                                  env=dict(HOME=str(root), PATH=str(tools), RATS_NEST_INSTANCE=str(instance),
                                           RAT_KING_BACKUP_ROOT=str(share), RAT_KING_LIVE_NODE='node',
                                           RAT_KING_STAGE='fleet', RAT_KING_STATE_DIR=str(root / 'state'),
                                           RAT_KING_START_APPROVED=approved))
        assert (root / 'calls').read_text().splitlines() == list(expected), response.stdout
        return response.stdout.splitlines()[-1]

    selected = 'c' * 32
    flags = ('--archive', archive, '--request', selected)
    assert 'approval required' in invoke(*flags, approved='false')
    for action in ('restore-close', 'restore-reconcile'):
        assert 'Expected ' + action + ' --archive' in invoke('--request', selected, action=action)
    assert 'Closure not confirmed' in invoke(*flags, expected=('close',))
    assert invoke(*flags, reply='manual-originals-closed ' + selected, expected=('close', 'status')) == 'OK'


if sys.argv[3] == 'services':
    check_close_dispatch()

for i, (fault, point) in enumerate(cases):
    home = root / str(i)
    data = home / 'data'
    config = home / '.config'
    run = config / 'rat-king/restores' / f'{i:032x}'
    run.mkdir(parents=True)
    journal = run / 'events'
    journal.write_text('accepted\n')
    (config / 'rat-king/mailbox-backup.lock').touch()
    (config / 'systemd/user').mkdir(parents=True)
    for unit, name in zip(units, names):
        (home / unit).touch()
        (data / name).mkdir(parents=True)
        (data / name / 'original').write_text(name)
    reader = home / 'reader.py'
    script = source
    if point:
        lines = script.splitlines(keepends=True)
        # Format 4 extracts the tar in the second of the two rename branches.
        matches = [j for j, line in enumerate(lines) if line.lstrip().startswith(point)]
        index = matches[-1] if point in ('local = private_restore_stage()', '(data / name).rename(aside / name)') else matches[0]
        indent = ' ' * (len(lines[index]) - len(lines[index].lstrip()))
        lines.insert(index, indent + "pathlib.Path(os.environ['HOME'], 'hit').touch(); raise OSError('injected')\n")
        script = ''.join(lines)
    if fault == 'kill-swap':
        script = script.replace("restore_progress('extracting')",
                                "pathlib.Path(os.environ['HOME'], 'hit').touch(); os.kill(os.getpid(), 9)")
    if fault == 'wrong-archive':
        script = script.replace("print(str(local) + ' ' + source.name)", "print(str(local) + ' ' + source.name.replace('2026', '2027'))")
        (home / 'hit').touch()
    if fault in ('owner-sync', 'folder-sync'):
        script = """import os, pathlib
_original_fsync = os.fsync
def injected_sync(fd):
    target = 'lock-owner' if os.environ['FAULT'] == 'owner-sync' else 'rat-king-seaweedfs.service.d'
    if pathlib.Path('/proc/self/fd', str(fd)).resolve().name == target and not pathlib.Path(os.environ['HOME'], 'hit').exists():
        pathlib.Path(os.environ['HOME'], 'hit').touch()
        raise OSError('lock sync refused')
    _original_fsync(fd)
os.fsync = injected_sync
""" + script
    if fault == 'double':
        script = script.replace('self.marker.unlink()', "raise OSError('marker stuck')")
    if fault == 'stale':
        drop = config / 'systemd/user' / (units[0] + '.d/99-restore-writer-lock.conf')
        drop.parent.mkdir()
        drop.write_text('[Unit]\nAssertPathExists=!' + str(run.parent / 'writer-lock') + '\n')
        (home / 'hit').touch()
    if fault == 'missing-final':
        # Give the same roots different device numbers in the recovery process.
        script = """import os, pathlib, sys, types
if sys.argv[1] == 'snapshot-reconcile':
    real_lstat = pathlib.Path.lstat
    def renumber(path):
        info = real_lstat(path)
        if path.parent == pathlib.Path(sys.argv[2]) and path.name in ('celld', 'seaweedfs'):
            fields = list(info)
            fields[2] += 1234
            pathlib.Path(os.environ['HOME'], 'renumbered').touch()
            return os.stat_result(fields)
        return info
    pathlib.Path.lstat = renumber
    if os.environ.get('CHANGED_FS'):
        os.statvfs = lambda path: types.SimpleNamespace(f_fsid=123456789)
""" + script
        (home / 'hit').touch()
    reader.write_text(script)
    reader.chmod(0o600)
    (run / 'request.json').write_text(json.dumps(dict(
        home=str(home), dataRoot=str(data), backupRoot=str(share), archive=archive,
        ipv4='203.0.113.10', sidecar=fault == 'recover-originals',
        runner=dict(path=str(runner), sha256=hashlib.sha256(runner.read_bytes()).hexdigest()),
        reader=dict(path=str(reader), sha256=hashlib.sha256(reader.read_bytes()).hexdigest()))))
    if fault == 'reader-hash':
        reader.write_text(script + '# changed')
        (home / 'hit').touch()
    env = dict(HOME=str(home), PATH=str(tools), SHARE=str(share), RAT_KING_RESTORE_JOURNAL=str(journal),
               FAULT='before-stop-celld' if fault in ('double', 'recover-originals') else fault)
    request = (run / 'request.json').read_text()
    run.chmod(0o700)
    run.parent.chmod(0o700)

    def rpc(action, selected=run.name, body=request):
        command = [sys.executable, '-I', str(control), action, str(home), selected]
        if action != 'status':
            command.append(body)
        return subprocess.run(command, env=env, check=True, capture_output=True, text=True, timeout=20).stdout.strip()

    def recover(expected):
        assert rpc('reconcile') == 'submitted ' + run.name
        assert journal.read_text().endswith(expected + '\n'), journal.read_text()
        assert not (run.parent / 'writer-lock').exists()
        assert rpc('reconcile') == 'not-recoverable ' + run.name
        before = journal.read_bytes()
        delayed = subprocess.run([sys.argv[2], str(runner), str(run)], env=env, capture_output=True, timeout=12)
        assert delayed.returncode and before == journal.read_bytes()

    if fault == 'launch':
        run.rename(home / 'saved')
        assert rpc('start') == 'launch-failed ' + run.name
        assert rpc('start', 'b' * 32) == 'busy ' + run.name
        with (config / 'rat-king/mailbox-backup.lock').open('rb') as backup_lock:
            fcntl.flock(backup_lock, fcntl.LOCK_EX)
            assert rpc('reconcile') == 'submitted ' + run.name
            failed, = json.loads(rpc('status'))
            assert failed['recoveryUnit'] == 'failed' and 'blocked by backup lock' in failed['failure']
            assert (home / failed['recoveryName']).exists()
        barrier = Barrier(2)
        def compete(_):
            barrier.wait(timeout=5)
            return rpc('reconcile')
        with ThreadPoolExecutor(max_workers=2) as pool:
            replies = sorted(pool.map(compete, range(2)))
        assert replies[1] == 'submitted ' + run.name and replies[0] in ('busy ' + run.name, 'not-recoverable ' + run.name), replies
        final, = json.loads(rpc('status'))
        assert final['recoveryName'] != failed['recoveryName']
        assert len(list(home.glob('rat-king-reconcile-*.service'))) == 2
        assert journal.read_text().splitlines().count('not-run') == 1
        assert rpc('start') == 'existing ' + run.name
        assert rpc('start', 'b' * 32) == 'submitted ' + 'b' * 32
        assert (run / 'request.json').stat().st_mode & 0o777 == 0o600
        assert run.stat().st_mode & 0o777 == 0o700
        (run / 'request.json').write_text('{')
        (run.parent / 'writer-lock').touch()
        assert rpc('start', 'c' * 32) == 'invalid-lock'
        rows = json.loads(rpc('status', ''))
        assert 'empty lock' in rows[0]['writerLock'] and rows[0]['warning'].startswith('WRITER LOCK:')
        assert any(row.get('archive') == archive for row in rows)
        assert any('damaged request' in row.get('warning', '') for row in rows)
        continue
    result = subprocess.run([sys.argv[2], str(runner), str(run)], env=env, text=True, capture_output=True, timeout=15)
    if fault == 'missing-final':
        assert result.returncode == 0 and (home / 'listeners').exists()
        journal.write_text(journal.read_text().removesuffix('\n'))
        assert rpc('start', 'b' * 32) == 'busy ' + run.name
        # Same filesystem, wrong directory. Refuse before starting either writer.
        expected = data / 'celld'
        saved = data / 'saved'
        expected.rename(saved)
        expected.mkdir()
        before = journal.read_text().count('starting ')
        assert rpc('reconcile') == 'launch-failed ' + run.name
        assert journal.read_text().count('starting ') == before
        assert 'Pair changed' in json.loads(rpc('status'))[0]['failure']
        expected.rmdir()
        saved.rename(expected)
        env['CHANGED_FS'] = '1'
        assert rpc('reconcile') == 'launch-failed ' + run.name
        assert journal.read_text().count('starting ') == before
        del env['CHANGED_FS']
        recover('restored')
        assert (home / 'renumbered').exists()
        assert journal.read_text().splitlines().count('restored') == 1
        continue
    progress = journal.read_text()
    if fault == 'kill-swap':
        assert result.returncode and (home / 'hit').exists()
        assert 'child return code -9' in progress and 'starting ' not in progress
        assert (run.parent / 'writer-lock').samefile(run / 'lock-owner')
        assert (run / 'move-intent').exists() and not (run / 'pair-synced').exists()
        aside, = data.glob('.mailbox-restore-aside-*')
        for unit, name in zip(units, names):
            assert (aside / name / 'original').read_text() == name
            assert not (home / unit).exists() and not (data / name).exists()
            assert (config / 'systemd/user' / (unit + '.d/99-restore-writer-lock.conf')).exists()
        assert rpc('reconcile') == 'launch-failed ' + run.name
        rows = json.loads(rpc('status'))
        assert rows[0]['writerLock'] and 'No durable pair proof' in rows[1]['failure']
        # Model the operator page. Only the fixture may move the original
        # directories and take down the guards. Closure is accounting only.
        env['CLOSE_CHECK'] = '1'
        before = journal.read_bytes()
        owner = run.parent / 'writer-lock'
        for name in names:
            (aside / name).rename(data / name)
        assert rpc('close').startswith('writer-lock ')
        owner.rename(run / 'saved-marker')
        for unit in reversed(units):
            assert rpc('close').startswith('writer-guard ')
            (config / 'systemd/user' / (unit + '.d/99-restore-writer-lock.conf')).rename(run / unit)
            (home / unit).touch()
        for unit in units:
            (home / unit).rename(home / 'paused')
            assert rpc('close').startswith('guard-loaded-or-inactive ')
            (home / 'paused').rename(home / unit)
        env['LOADED_GUARD'] = '99-restore-writer-lock.conf'
        assert rpc('close').startswith('guard-loaded-or-inactive ')
        del env['LOADED_GUARD']
        (data / 'celld').rename(aside / 'celld')
        (data / 'celld').symlink_to(aside / 'celld')
        assert rpc('close').startswith('invalid-directory ')
        (data / 'celld').unlink()
        (data / 'celld').mkdir()
        assert rpc('close').startswith('originals-mismatch ')
        (data / 'celld').rename(aside / 'replacement')
        (aside / 'celld').rename(data / 'celld')
        for job in (rows[1]['recoveryName'], 'rat-king-restore-' + run.name + '.service'):
            (home / job).write_text('activating')
            assert rpc('close') == 'busy ' + run.name
            (home / job).write_text('failed')
        with (config / 'rat-king/mailbox-backup.lock').open('rb') as backup:
            fcntl.flock(backup, fcntl.LOCK_EX)
            assert rpc('close') == 'busy ' + run.name
        intent = run / 'move-intent'
        intent.rename(run / 'paused-intent')
        assert rpc('close').startswith('not-manual ')
        (run / 'paused-intent').rename(intent)
        proof = run / 'originals'
        saved = proof.read_bytes()
        (run / 'pair-synced').write_bytes(saved)
        assert rpc('close').startswith('not-manual ')
        (run / 'pair-synced').unlink()
        changed = json.loads(saved)
        changed['directories']['celld']['fsid'] += 1
        proof.write_text(json.dumps(changed))
        assert rpc('close').startswith('originals-mismatch ')
        proof.write_bytes(saved)
        held = os.open(run, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(held, fcntl.LOCK_EX)
            assert rpc('close') == 'busy ' + run.name
        finally:
            os.close(held)
        assert rpc('close', body=json.dumps({**json.loads(request), 'sidecar': True})) == 'archive-conflict ' + run.name
        assert journal.read_bytes() == before and rpc('start', 'c' * 32) == 'busy ' + run.name
        # A torn terminal word must stay separate from the durable final line.
        journal.write_bytes(before + b'manual-originals-close')
        traced = root / 'trace-close.py'
        traced.write_text("""import os, pathlib
events = pathlib.Path(os.environ['RAT_KING_RESTORE_JOURNAL'])
sync_file = os.fsync
def observe(fd):
    sync_file(fd)
    if os.path.samestat(os.fstat(fd), events.stat()):
        events.with_name('synced').write_bytes(events.read_bytes())
os.fsync = observe
""" + control.read_text())
        previous, control = control, traced
        assert rpc('close') == 'manual-originals-closed ' + run.name
        control = previous
        assert journal.read_bytes() == before + b'manual-originals-close [incomplete line]\nmanual-originals-closed\n'
        assert (run / 'synced').read_bytes() == journal.read_bytes()
        assert not (home / 'forbidden').exists()
        assert 'unproven swap' in json.loads(rpc('status'))[0]['failure']
        assert rpc('close').startswith('not-recoverable ')
        assert rpc('reconcile').startswith('not-recoverable ')
        assert rpc('start', 'c' * 32) == 'submitted ' + 'c' * 32
        continue
    if fault == 'recover-originals':
        assert result.returncode and 'listener check failed on originals' in progress
        assert not (run / 'move-intent').exists()
        assert rpc('reconcile', body=json.dumps({**json.loads(request), 'sidecar': False})) == 'archive-conflict ' + run.name
        env['FAIL_START'] = 'celld'
        assert rpc('reconcile') == 'launch-failed ' + run.name
        assert 'start rat-king-celld.service exit=1' in json.loads(rpc('status'))[0]['failure']
        del env['FAIL_START']
        recover('originals-restarted')
        assert json.loads(rpc('status'))[0]['failure'] is None
        assert 'restored' not in journal.read_text().splitlines()
        assert (home / 'rat-king-claude-sidecar.service').exists()
        continue
    if point == '(data / name).rename(aside / name)':
        assert 'failure: move first original: OSError' in progress
        automatic = json.loads(rpc('status'))[0]
        assert automatic['progress'][-1] == 'originals-restarted'
        assert 'move first original: OSError' in automatic['failure']
    try:
        assert result.returncode != 0 and (home / 'hit').exists()
        assert 'restored' not in progress.splitlines()
        if fault == 'wrong-archive':
            assert 'refused invalid-fetch-receipt' in progress and 'stopping ' not in progress
            continue
        if fault == 'reader-hash':
            assert 'reader checksum mismatch' in progress and not (home / 'reloaded').exists()
            continue
        if fault in ('sync', 'unlock-reload', 'listeners'):
            assert all((data / name / 'letter').read_bytes() == b'invented' for name in names)
            assert 'dataMoved=yes' in progress and (home / 'synced').exists()
            if fault == 'listeners':
                assert 'listener check failed' in progress
            else:
                assert not any((home / unit).exists() for unit in units)
                assert (run.parent / 'writer-lock').exists() == (fault == 'sync')
                assert 'complete data pair: restored' in progress
                if fault == 'unlock-reload':
                    assert 'marker absent but cleanup failed' in progress and 'WRITER LOCK:' not in progress
                    recover('restored')
                else:
                    assert rpc('reconcile') == 'launch-failed ' + run.name
                    assert (run.parent / 'writer-lock').exists()
            continue
        assert all((data / name / 'original').read_text() == name for name in names)
        assert all((home / unit).exists() for unit in units)
        assert 'seaweedfs=active\ncelld=active' in progress
        assert 'moved celld' not in progress and 'moved seaweedfs' not in progress
        if fault == 'double':
            assert (run.parent / 'writer-lock').exists()
            assert 'WRITER LOCK:' in progress and 'WRITER LOCK:' in result.stderr + result.stdout
            assert 'writerLock=set' in progress and 'originals-restarted' not in progress
            # The planted unlink failure persists in this immutable reader.
            assert rpc('reconcile') == 'launch-failed ' + run.name
            assert (run.parent / 'writer-lock').exists()
            continue
        assert 'dataMoved=no' in progress and 'writerLock=clear' in progress
        if fault == 'wrong-assertion':
            assert 'Writer assertion not loaded' in progress and 'stopping ' not in progress
        assert progress.endswith('originals-restarted\n') and (home / 'listeners').exists()
        assert 'not-run' not in progress.splitlines()
        assert not (run.parent / 'writer-lock').exists()
        assert not list((config / 'systemd/user').glob('*.d/*.conf'))
        assert (home / 'reloaded').exists()
        for action, order in [('stop', units), ('start', reversed(units))]:
            for unit in order:
                subprocess.run(['systemctl', '--user', action, unit], env={**env, 'NIGHTLY':'1'}, check=True)
        assert all((home / unit).exists() for unit in units)
    except Exception:
        print(fault, point, progress, result.stderr, result.stdout)
        raise
print('PRE_MOVE_RECOVERY_OK')
