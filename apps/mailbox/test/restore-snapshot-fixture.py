import fcntl
import hashlib
import json
import os
import pathlib
import subprocess
import sys
import tarfile
import tempfile

program, fmt, fault = sys.argv[1:]

with tempfile.TemporaryDirectory() as directory:
    root = pathlib.Path(directory).resolve()
    data = root / 'data'
    backup = root / 'backup'
    source = backup / ('20260101T000000.000000Z-' + 'a' * 32)
    lock = root / '.config' / 'rat-king' / 'mailbox-backup.lock'
    tools = root / 'tools'
    trace = root / 'trace'

    for path in (data, source, lock.parent, tools):
        path.mkdir(parents=True)

    lock.touch()
    roots = ('seaweedfs', 'celld')
    trees = {}
    entries = {}
    contents = b'invented fixture bytes'

    for name in roots:
        old = data / name
        old.mkdir()
        (old / 'old').touch()
        path = root / name
        path.mkdir()
        (path / 'new').write_bytes(contents)
        trees[name] = {'bytes': len(contents), 'files': 1, 'directories': 0}
        entries[name] = None
        entries[name + '/new'] = [len(contents), hashlib.sha256(contents).hexdigest()]

    if fmt == '4':
        payload = source / 'mailbox.tar.gz'

        with tarfile.open(payload, 'w:gz') as archive:
            for name in roots:
                archive.add(root / name, arcname=name)
    else:
        payload = source / 'entries.json'
        payload.write_text(json.dumps(entries))

        for name in roots:
            (root / name).rename(source / name)

    (source / 'manifest.json').write_text(json.dumps({
        'format': int(fmt), 'trees': trees,
        'bytes': {payload.name: payload.stat().st_size},
        'sha256': {payload.name: hashlib.sha256(payload.read_bytes()).hexdigest()},
    }))

    if fault == 'checksum':
        payload.write_bytes(b'x' * payload.stat().st_size)

    executable = tools / 'fake-boundary'
    executable.write_text('#!' + sys.executable + '\n' + '''
import fcntl, os, pathlib, sys
name = pathlib.Path(sys.argv[0]).name
with open(os.environ['FIXTURE_LOCK'], 'rb') as lock:
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        pass
    else:
        raise AssertionError('backup lock was not held during ' + name)
with open(os.environ['FIXTURE_TRACE'], 'a') as trace:
    trace.write((sys.argv[2] if name == 'systemctl' else name) + '\\n')
if name == 'sync':
    assert sys.argv[1:3] == ['-f', '--']
    assert pathlib.Path(sys.argv[3]).name.startswith('.mailbox-restore-')
    errors = {
        'sync-io': 'Input/output error',
        'sync-io-space': 'No space left on device',
        'sync-io-quota': 'Disk quota exceeded',
        'sync-io-readonly': 'Read-only file system',
        'sync-io-damaged': 'Structure needs cleaning',
        'sync-fallback': 'unknown option',
    }
    if os.environ['FIXTURE_FAULT'] in errors:
        print('sync: private fixture path/Input/output error: ' + errors[os.environ['FIXTURE_FAULT']], file=sys.stderr)
        sys.exit(1)
elif name == 'findmnt':
    print(os.environ['FIXTURE_BACKUP'])
elif name == 'systemctl' and sys.argv[2] == 'show':
    print('ActiveState=inactive\\nResult=success')
''')
    executable.chmod(0o700)

    for name in ('findmnt', 'systemctl', 'ionice', 'sync'):
        (tools / name).symlink_to(executable)

    (root / 'sitecustomize.py').write_text('''
import errno, os, pathlib, sys, tarfile
def global_sync():
    with open(os.environ['FIXTURE_TRACE'], 'a') as trace:
        trace.write('global\\n')
os.sync = global_sync
fault = os.environ['FIXTURE_FAULT']
if sys.argv[1:2] == ['snapshot-restore']:
    def assert_lock():
        import fcntl
        with open(os.environ['FIXTURE_LOCK'], 'rb') as fd:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return
        raise AssertionError('restore mutation was not locked')
    rename = pathlib.Path.rename
    unlink = pathlib.Path.unlink
    extract = tarfile.TarFile.extract
    write = sys.stdout.write
    flush = sys.stdout.flush
    output = []
    flushed = []
    def write_stdout(text):
        output.append(text)
        return write(text)
    def flush_stdout():
        flushed[:] = output
        flush()
    sys.stdout.write = write_stdout
    sys.stdout.flush = flush_stdout
    def rename_path(path, target):
        assert_lock()
        if fault == 'first-rename' and path == pathlib.Path(sys.argv[2]) / 'seaweedfs':
            raise OSError(errno.EIO, 'fixture first rename failure')
        if fault == 'rollback-failure' and path.parent.name.startswith('.mailbox-restore-aside-'):
            raise OSError(errno.EIO, 'fixture rollback failure')
        return rename(path, target)
    def unlink_path(path, *args, **kwargs):
        if fault == 'cleanup-failure' and path.name == 'manifest.json' and path.parent.name.startswith('.mailbox-restore-'):
            assert_lock()
            assert ''.join(flushed).startswith('BACKUP_SNAPSHOT_RESTORED '), 'success was not flushed before cleanup'
            raise OSError(errno.EIO, 'fixture post-swap cleanup failure')
        return unlink(path, *args, **kwargs)
    def extract_item(*args, **kwargs):
        if fault == 'rollback-failure':
            raise OSError(errno.EIO, 'fixture extraction failure')
        return extract(*args, **kwargs)
    pathlib.Path.rename = rename_path
    pathlib.Path.unlink = unlink_path
    tarfile.TarFile.extract = extract_item
''')

    env = {**os.environ, 'PYTHONPATH': str(root), 'PATH': str(tools) + ':' + os.environ['PATH'],
           'FIXTURE_LOCK': str(lock), 'FIXTURE_TRACE': str(trace), 'FIXTURE_FAULT': fault,
           'FIXTURE_BACKUP': str(backup)}

    with lock.open('rb') as fd:
        if fault == 'lock-busy':
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)

        result = subprocess.run([sys.executable, '-c', program, 'snapshot-restore-locked', str(data), str(backup), str(lock)],
                                capture_output=True, text=True, env=env)

        if fault != 'lock-busy':
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)

    if fault == 'lock-busy':
        assert not trace.exists() and not list(data.glob('.mailbox-restore-*'))
    else:
        steps = ['ionice', 'findmnt']
        if fmt == '5':
            steps.append('sync')
        if fault == 'sync-fallback':
            steps.append('global')
        if not fault.startswith('sync-io') and fault != 'checksum':
            steps += ['ionice', 'stop', 'stop', 'show', 'show']
        assert trace.read_text().splitlines() == steps, trace.read_text()

    if fault == 'first-rename':
        stage, = data.glob('.mailbox-restore-*')
        assert (stage / payload.name).is_file()
        assert all((data / name / 'old').is_file() for name in roots)
    elif fault == 'rollback-failure':
        aside, = data.glob('.mailbox-restore-aside-*')
        assert all((aside / name / 'old').is_file() for name in roots)
    elif fault.startswith('sync-io') or fault == 'checksum':
        if fault == 'checksum':
            assert 'Restore checksum mismatch' in result.stderr, result.stderr
        assert not list(data.glob('.mailbox-restore-*'))
        assert all((data / name / 'old').is_file() for name in roots)
    elif fault != 'lock-busy':
        assert all((data / name / 'new').read_bytes() == contents for name in roots), result.stderr

    assert 'private fixture path' not in result.stderr
    print(json.dumps({'code': result.returncode, 'stdout': result.stdout, 'stderr': result.stderr + '\n/private/restore-fixture/diagnostic\n'}))
