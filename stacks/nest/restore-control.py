"""Short host RPC. No reader, extraction, service recovery or polling here."""
import fcntl
import hashlib
import json
import os
import pathlib
import re
import stat
import subprocess
import sys
import uuid

RUN = re.compile('[a-f0-9]{32}')
ARCHIVE = re.compile(r'[0-9]{8}T[0-9]{6}\.[0-9]{6}Z-[a-f0-9]{32}')


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def private(path):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o700,
            'Expected a private restore directory')


def unit(run):
    return 'rat-king-restore-' + run.name + '.service'


def state(run):
    try:
        return checked_state(run)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError):
        return dict(request=run.name, archive=None, progress=['damaged request or progress; inspect with owner'])


def checked_state(run):
    private(run)
    request = json.loads((run / 'request.json').read_text())
    require(ARCHIVE.fullmatch(request['archive']), 'Invalid restore request')
    text = (run / 'events').read_text()
    events = text.splitlines()
    if not text.endswith('\n'):
        events.append('incomplete progress write')
    require(events, 'Missing restore progress')
    return dict(request=run.name, archive=request['archive'], progress=events)


def unresolved(row):
    return row['progress'][-1] not in ('restored', 'not-run', 'originals-restarted')


def writer_state(unit_name):
    try:
        result = subprocess.run(['systemctl', '--user', 'show', unit_name, '-p', 'ActiveState', '--value'],
                                capture_output=True, text=True, check=False, timeout=5)
        if result.returncode == 0 and result.stdout.strip():
            return result.stdout.strip()
    except (OSError, subprocess.TimeoutExpired):
        pass
    return 'unknown'


def movement(run, events):
    for event in reversed(events):
        if event.startswith('dataMoved='):
            value = event.partition('=')[2]
            if value == 'not-started':
                return 'unknown' if (run / 'move-intent').exists() else 'no'
            return value
        if event.startswith(('moved ', 'installed ', 'BACKUP_SNAPSHOT_RESTORED ', 'BACKUP_SNAPSHOT_ROLLED_BACK')):
            return 'yes'
        if event == 'BACKUP_SNAPSHOT_UNCHANGED':
            return 'no'
    return 'unknown' if (run / 'move-intent').exists() else 'no'


def status(root, selected):
    if not root.exists():
        return []
    private(root)
    runs = [root / selected] if selected else sorted(path for path in root.iterdir() if RUN.fullmatch(path.name))
    marker = root / 'writer-lock'
    writers = dict(celld=writer_state('rat-king-celld.service'),
                   seaweedfs=writer_state('rat-king-seaweedfs.service'))
    try:
        owner = marker.read_text().strip() or 'unknown owner: empty lock'
    except FileNotFoundError:
        owner = 'unknown owner: broken link' if marker.is_symlink() else None
    except (OSError, UnicodeError):
        owner = 'unknown owner: unreadable lock'
    rows = []
    if owner is not None:
        rows.append(dict(writerLock=owner, writersNow=writers,
                         warning='WRITER LOCK: running services may not come back after a stop. Keep backup and release idle. If unresolved, follow locked recovery before any restart.'))
    for run in runs:
        row = state(run)
        if not run.exists():
            row['progress'] = ['incomplete admission' if (root / ('.pending-' + run.name)).exists() else 'no request found']
        progress = row['progress']
        errors = run / 'submission-errors'
        if errors.is_file():
            row['submissionErrors'] = errors.read_text(errors='replace').splitlines()
        row.update(dataMoved=movement(run, progress) if row['archive'] else 'unknown',
                   writersNow=writers, writerLockSet=owner is not None,
                   failure=next((e for e in reversed(progress) if e.startswith(('failure:', 'refused ', 'listener check failed'))), None))
        attempt = latest_recovery(run)
        row['recoveryName'] = attempt
        if attempt == 'invalid':
            row['failure'] = 'Invalid recovery attempt record; inspect with owner'
        elif attempt:
            report = run / ('failure-' + attempt.removesuffix('.service').rsplit('-', 1)[1])
            if report.is_file():
                row['failure'] = report.read_text(errors='replace').strip()
            elif row.get('submissionErrors') and attempt in row['submissionErrors'][-1]:
                row['failure'] = row['submissionErrors'][-1]
        if unresolved(row):
            row['unit'] = writer_state(unit(run))
            row['recoveryUnit'] = 'unknown' if attempt == 'invalid' else writer_state(attempt) if attempt else 'inactive'
            if row['recoveryUnit'] == 'failed' and not row['failure']:
                row['failure'] = 'Recovery unit failed without a receipt; inspect journal for ' + attempt
            if not {'active', 'activating'}.intersection([row['unit'], row['recoveryUnit']]):
                if not row['archive']:
                    row['warning'] = progress[-1] + '; keep all records, contact owner'
                elif (run / 'pair-synced').is_file():
                    row['warning'] = 'Complete pair recorded. Check journal and use approved restore-reconcile to verify writers and listeners.'
                elif row['dataMoved'] == 'no':
                    row['warning'] = 'No move recorded. Inspect journal and use approved restore-reconcile; do not submit again.'
                else:
                    row['warning'] = 'Unresolved restore. Inspect journal and both trees; do not retry or restart.'
        rows.append(row)
    return rows


def save(path, value):
    with path.open('x') as file:
        file.write(value + '\n')
        file.flush()
        os.fsync(file.fileno())


def sync(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def latest_recovery(run):
    try:
        attempt = (run / 'last-recovery').read_text().strip()
    except FileNotFoundError:
        return None
    except (OSError, UnicodeError):
        return 'invalid'
    return recovery_name(run, attempt) if RUN.fullmatch(attempt) else 'invalid'


def recovery_name(run, attempt):
    return 'rat-king-reconcile-' + run.name + '-' + attempt + '.service'


def reserve_recovery(run):
    # A failed transient unit can remain loaded. Never reuse its name or
    # reset another unit. Publish the new attempt before systemd can run it.
    attempt = uuid.uuid4().hex
    pending = run / ('.attempt-' + attempt)
    save(pending, attempt)
    pending.replace(run / 'last-recovery')
    sync(run)
    return attempt


def verify_files(request):
    for key in ('reader', 'runner'):
        file = pathlib.Path(request[key]['path'])
        # SSH's atomic rename alone does not make this program available
        # after a power loss. Recovery depends on these exact bytes.
        fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as stream:
            info = os.fstat(fd)
            require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and stat.S_IMODE(info.st_mode) == 0o600 and
                    hashlib.sha256(stream.read()).hexdigest() == request[key]['sha256'], 'Restore upload mismatch')
            os.fsync(fd)
        sync(file.parent)


def launch(run, request, attempt=None):
    # The directory flock covers the *whole* job, including listener checks.
    # Delayed submissions recheck the claim under it before touching anything.
    name = recovery_name(run, attempt) if attempt else unit(run)
    command = (['/usr/bin/python3', '-I', request['reader']['path'], 'snapshot-reconcile',
                request['dataRoot'], request['backupRoot'], str(run), attempt] if attempt else
               ['/usr/local/bin/node', request['runner']['path'], str(run)])
    try:
        subprocess.run(['systemd-run', '--user', '--quiet', '--no-block', '--expand-environment=no',
                        '--unit=' + name, '--property=Type=exec', '--property=Restart=no', '--property=UMask=0077',
                        '--setenv=RAT_KING_RESTORE_JOURNAL=' + str(run / 'events'),
                        '/usr/bin/flock', '-n', str(run), *command], check=True)
    except (OSError, subprocess.CalledProcessError):
        # Do not append to the runner's events: a lost reply can race its
        # first claim. Keep the failed submission visible separately.
        with (run / 'submission-errors').open('a') as file:
            file.write('systemd-run failed for ' + name + '; inspect status before approved reconciliation\n')
            file.flush()
            os.fsync(file.fileno())
        sync(run)
        return 'launch-failed ' + run.name
    return 'submitted ' + run.name


def reconcile(root, selected, target):
    private(root)
    run = root / selected
    with (root / 'admission').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 'busy ' + selected
        row = state(run)
        for other in root.iterdir():
            if other != run and RUN.fullmatch(other.name) and unresolved(state(other)):
                return 'busy ' + other.name
        if not row['archive'] or not unresolved(row):
            return 'not-recoverable ' + selected
        request = json.loads((run / 'request.json').read_text())
        if any(request[key] != target[key] for key in ('archive', 'home', 'dataRoot', 'backupRoot', 'ipv4', 'sidecar')):
            return 'archive-conflict ' + selected
        previous = latest_recovery(run)
        if previous == 'invalid':
            return 'not-recoverable ' + selected
        if any(writer_state(name) not in ('inactive', 'failed') for name in (unit(run), previous) if name):
            return 'busy ' + selected
        verify_files(request)
        return launch(run, request, reserve_recovery(run))


def start(root, selected, request):
    require(ARCHIVE.fullmatch(request['archive']), 'Invalid archive')
    root.mkdir(mode=0o700, exist_ok=True)
    private(root)
    run = root / selected
    # Serialize admission only. Durable, nonterminal claims survive disconnect,
    # reboot, failed unit creation and ambiguous swaps. Never steal one by age.
    with (root / 'admission').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if run.exists():
            if state(run)['archive'] != request['archive']:
                return 'archive-conflict ' + selected
            return 'existing ' + selected
        marker = root / 'writer-lock'
        if os.path.lexists(marker):
            try:
                words = marker.read_text().split()
            except (OSError, UnicodeError):
                words = []
            return 'busy ' + words[0] if words and RUN.fullmatch(words[0]) else 'invalid-lock'
        for other in root.iterdir():
            if RUN.fullmatch(other.name) and unresolved(state(other)):
                return 'busy ' + other.name
        verify_files(request)
        pending = root / ('.pending-' + selected)
        if os.path.lexists(pending):
            return 'pending ' + selected
        pending.mkdir(mode=0o700)
        save(pending / 'request.json', json.dumps(request))
        save(pending / 'events', 'accepted')
        sync(pending)
        pending.rename(run)
        sync(root)
        sync(root.parent)
        return launch(run, request)


if __name__ == '__main__':
    os.umask(0o077)
    action, home, selected, *args = sys.argv[1:]
    root = pathlib.Path(home) / '.config/rat-king/restores'
    if action == 'status':
        require(not selected or RUN.fullmatch(selected), 'Invalid request ID')
        print(json.dumps(status(root, selected)))
    else:
        require(action in ('start', 'reconcile') and RUN.fullmatch(selected) and len(args) == 1, 'Invalid restore request')
        print((start if action == 'start' else reconcile)(root, selected, json.loads(args[0])))
