"""Inject a crash at each claim durability boundary. Never call real systemd."""
import fcntl
import hashlib
import os
from pathlib import Path
import runpy
import subprocess
import sys
from unittest.mock import patch

source = Path(__file__).resolve().parents[3] / 'stacks/nest/restore-control.py'
control = runpy.run_path(str(source))
root = Path(sys.argv[1]) / 'admission'
root.mkdir(mode=0o700)
uploads = root / 'uploads'
uploads.mkdir(mode=0o700)
program = uploads / 'reader'
runner = uploads / 'runner'
def upload(path):
    path.write_text('invented')
    path.chmod(0o600)
    return dict(path=str(path), sha256=hashlib.sha256(path.read_bytes()).hexdigest())

request = dict(archive='20260101T000000.000000Z-' + 'a' * 32, reader=upload(program), runner=upload(runner))
start = control['start']
os.umask(0o077)
sync = os.fsync
for number, target in enumerate(('reader', 'runner', 'uploads', 'events', 'request.json', 'private', 'root', 'parent')):
    ident = f'{number:032x}'
    base = root / str(number)
    match = {'reader':program, 'runner':runner, 'uploads':uploads,
             'events':base / ('.pending-' + ident) / 'events', 'request.json':base / ('.pending-' + ident) / 'request.json',
             'private':base / ('.pending-' + ident), 'root':base, 'parent':root}[target]

    def fail(fd):
        if match.exists() and os.path.samestat(os.fstat(fd), match.stat()):
            raise OSError('sync refused')
        sync(fd)

    with patch.object(os, 'fsync', fail), patch.object(subprocess, 'run', side_effect=AssertionError('started before durable admission')):
        try:
            start(base, ident, request)
        except OSError as exc:
            assert str(exc) == 'sync refused'
        else:
            raise AssertionError(target)
    if target in ('events', 'request.json', 'private'):
        assert start(base, ident, request) == 'pending ' + ident

with patch.object(subprocess, 'run', side_effect=AssertionError('unverified launch')):
    program.write_text('changed')
    try:
        start(root / 'hash', 'e' * 32, request)
    except RuntimeError as exc:
        assert 'upload mismatch' in str(exc)
    else:
        raise AssertionError('changed upload accepted')
    program.write_text('invented')
    base = root / 'race'
    base.mkdir(mode=0o700)
    with (base / 'admission').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        # Fail immediately on contention instead of hanging the test.
        real = fcntl.flock
        with patch.object(fcntl, 'flock', lambda fd, flags: real(fd, flags | fcntl.LOCK_NB)):
            try:
                start(base, 'f' * 32, request)
            except BlockingIOError:
                assert not (base / ('f' * 32)).exists()
            else:
                raise AssertionError('competing admission')
print('CLAIM_OK')
