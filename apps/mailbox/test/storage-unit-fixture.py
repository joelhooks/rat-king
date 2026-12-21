import json
import os
import pathlib
import shlex
import subprocess
import sys
import tempfile


def command(unit):
    line, = [line for line in unit.splitlines() if line.startswith('ExecStart=')]
    return shlex.split(line.removeprefix('ExecStart=').replace('%%', '%').replace('$$', '$'))


with tempfile.TemporaryDirectory() as temp:
    root = pathlib.Path(temp).resolve()
    os.chdir(root)
    weed = root / 'weed'
    weed.write_text('#!' + sys.executable + '\n' + '''
import json, os, pathlib, sys
rules=pathlib.Path('rules')
if sys.argv[1]=='shell':
    request=input()
    if request=='fs.configure':
        print(rules.read_text())
    else:
        prefix=request.split('-locationPrefix=')[1].split()[0]
        conf={'locationPrefix':prefix}
        if '-fsync=true' in request:
            conf['fsync']=True
        rules.write_text(json.dumps({'locations':[{},conf]}))
else:
    assert sys.argv[1]=='filer.backup' and '-ignore404Error=false' not in sys.argv
    target=pathlib.Path('/proc/self/fd/9/rat-king-cells')
    assert target.samefile('mirror/rat-king-cells')
    if '-initialSnapshot' in sys.argv:
        assert not (target/'did:web:key').exists()
        (target/'did:web:key').write_text('test')
        print('initialSnapshot done; subscribing from now',file=sys.stderr)
    else:
        assert (target/'did:web:key').read_text()=='test'
        pathlib.Path('resumed').touch()
    print('progressed to 2026-12-21 12:01:01 +0000 UTC',file=sys.stderr)
''')
    weed.chmod(0o700)
    on, off, seed, resume = map(command, sys.argv[2:])
    for args in [on, off, seed, resume]:
        assert args[:2] == ['/usr/bin/python3', '-c'] and args[3].endswith('/bin/weed')
        args[3] = str(weed)
    rules = root/'rules'
    rules.write_text('{"locations":[{}, {"locationPrefix":"/other/"}]}')
    for args, enabled in [(on, True), (off, False)]:
        subprocess.run(args, check=True, timeout=8)
        assert json.loads(rules.read_text())['locations'][1].get('fsync',False) == enabled
    for conflict in [{'ttl':'1d'}, {'collection':'a'}, {'replication':'001'}, {'locationPrefix':'/buckets/rat-king-cells/nodes/'}]:
        payload = json.dumps({'locations':[{'locationPrefix':'/buckets/rat-king-cells/', **conflict}]})
        rules.write_text(payload)
        assert subprocess.run(on,timeout=5).returncode and rules.read_text()==payload
    mirror = root/'mirror'
    mirror.mkdir()
    nightly = root/'nightly'
    archive = nightly/('20261219T000000.000000Z-'+'a'*32)
    archive.mkdir(parents=True)
    manifest=archive/'manifest.json'
    manifest.write_text('{"format":4,"bytes":{"mailbox.tar.gz":1}}')
    for args in (seed, resume):
        args[-2:] = [str(nightly),str(mirror)]
    os.environ['PATH'] = str(root)+':'+os.environ['PATH']
    mount = root/'findmnt'
    mount.symlink_to('/usr/bin/false')
    assert subprocess.run(seed,timeout=5).returncode and not list(mirror.iterdir())
    mount.unlink()
    mount.symlink_to('/usr/bin/true')
    assert subprocess.run(resume,timeout=5).returncode and not list(mirror.iterdir())
    for args in [seed,seed,resume]:
        result=subprocess.run(args,capture_output=True,timeout=8)
        assert b'Mirror stream ended' in result.stderr, result.stderr
        assert (mirror/'.seeded-rat-king-cells').is_file()
        assert (mirror/'.progress-rat-king-cells').is_file()
    assert (root/'resumed').is_file()
    manifest.write_text(json.dumps({'format':4,'bytes':{'mailbox.tar.gz':2**62}}))
    assert b'reserve' in subprocess.run(resume,capture_output=True,timeout=5).stderr
    (root/'systemctl').symlink_to('/usr/bin/true')
    probe = ['/usr/bin/python3','-c',sys.argv[1],str(mirror),'rat-king-cells']
    before = {p:p.stat().st_mtime_ns for p in mirror.rglob('*')}
    assert int(subprocess.check_output(probe,timeout=5)) >= 0
    assert before == {p:p.stat().st_mtime_ns for p in mirror.rglob('*')}
    (mirror/'.progress-rat-king-cells').unlink()
    assert subprocess.run(probe,timeout=5).returncode
    print('verified')
