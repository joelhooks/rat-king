"""Run the submitted bundle against isolated files and invented service responses."""
import hashlib
import json
import os
import pathlib
import subprocess
import sys
import tarfile

run = pathlib.Path(sys.argv[1])
node = sys.argv[2]
request = json.loads((run / 'request.json').read_text())
home = pathlib.Path(request['home'])
data = pathlib.Path(request['dataRoot'])
backup = pathlib.Path(request['backupRoot'])
source = backup / request['archive']
assert all(p.resolve().is_relative_to(run.parents[4].resolve()) for p in (home, data, backup))
source.mkdir(parents=True)
(home / '.config/rat-king/mailbox-backup.lock').touch()
(home / '.config/systemd/user').mkdir(parents=True)
roots = ('celld', 'seaweedfs')
payload = source / 'mailbox.tar.gz'
with tarfile.open(payload, 'w:gz') as archive:
    for name in roots:
        old = data / name
        old.mkdir(parents=True)
        (old / 'old').touch()
        new = run / name
        new.mkdir()
        (new / 'letter').write_bytes(b'invented')
        archive.add(new, arcname=name)
(source / 'manifest.json').write_text(json.dumps({
    'format': 4, 'trees': {name: dict(bytes=8, files=1, directories=0) for name in roots},
    'sha256': {payload.name: hashlib.sha256(payload.read_bytes()).hexdigest()},
    'bytes': {payload.name: payload.stat().st_size},
}))

# No fallback to the host's service manager, mount tools, sync or socket list.
tools = run / 'tools'
tools.mkdir()
(tools / 'python3').symlink_to(sys.executable)
for tool in ('findmnt', 'ionice', 'sync', 'systemctl', 'ss', 'busctl'):
    path = tools / tool
    path.write_text('#!' + sys.executable + '\n' + '''
import os, pathlib, sys
name = pathlib.Path(sys.argv[0]).name
if name == 'findmnt':
    print(os.environ['FAKE_SHARE'])
elif name == 'busctl':
    import json
    marker = pathlib.Path(os.environ['RAT_KING_RESTORE_JOURNAL']).parents[1] / 'writer-lock'
    print(json.dumps(dict(type='a(sbbsi)', data=[['AssertPathExists', False, True, str(marker), 0]])))
elif name == 'systemctl':
    if sys.argv[2] == 'daemon-reload':
        sys.exit(0)
    action, unit = sys.argv[2:4]
    if action == 'show':
        if 'ActiveState' in sys.argv:
            print('active')
        elif '--value' in sys.argv:
            print('/fake/' + unit)
        else:
            print('ActiveState=inactive\\nResult=success')
    else:
        with open(os.environ['TRACE'], 'a') as output:
            print(action, unit, file=output)
        if action == 'is-active':
            print('active')
elif name == 'ss':
    for port in [18888, 28888, 19333, 29333, 18333, 28333, 18081, 28081, 18787, 18788]:
        address = '203.0.113.10' if port == 18787 else '127.0.0.1'
        owner = 'celld' if port in (18787, 18788) else 'seaweedfs'
        print(f'LISTEN 0 128 {address}:{port} 0.0.0.0:* cgroup:/fake/rat-king-{owner}.service')
''')
    path.chmod(0o700)

trace = run / 'trace'
journal = run / 'events'
env = dict(PATH=str(tools), TRACE=str(trace), FAKE_SHARE=str(backup), RAT_KING_RESTORE_JOURNAL=str(journal))
result = subprocess.run([node, request['runner']['path'], str(run)], env=env, timeout=30,
                        capture_output=True, text=True, check=False)
if result.returncode:
    print(result.stdout, result.stderr, journal.read_text())
    sys.exit(1)
assert trace.read_text().splitlines() == [
    'stop rat-king-celld.service', 'stop rat-king-seaweedfs.service',
    'start rat-king-seaweedfs.service', 'is-active rat-king-seaweedfs.service',
    'start rat-king-celld.service', 'is-active rat-king-celld.service']
current, = data.glob('.mailbox-restore-aside-*')
for name in roots:
    assert (current / name / 'old').exists()
    assert (data / name / 'letter').read_bytes() == b'invented'
    assert 'moved ' + name in journal.read_text().splitlines()
assert journal.read_text().endswith('writerLock=clear\nseaweedfs=active\ncelld=active\nrestored\n')
print('INVENTED_RESTORE_OK')
