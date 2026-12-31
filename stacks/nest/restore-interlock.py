# Embedded in the file reader, never in the backup runner.
WRITERS = ('rat-king-celld.service', 'rat-king-seaweedfs.service')
CTL = ['systemctl', '--user']


def mark_move_intent():
    # An exited swap child that never crossed this durable boundary cannot have
    # renamed either original. After it, only an exact receipt can unlock.
    run = pathlib.Path(os.environ['RAT_KING_RESTORE_JOURNAL']).parent
    with (run / 'move-intent').open('x') as intent:
        os.fsync(intent.fileno())
    sync_directory(run)
    restore_progress('dataMoved=unknown')


def reload_writers():
    subprocess.run(CTL + ['daemon-reload'], check=True, stdout=sys.stderr)


def failure_message(phase, failure):
    reason = type(failure).__name__
    if isinstance(failure, subprocess.CalledProcessError):
        reason = ' '.join(failure.cmd[:3]) + ' exit=' + str(failure.returncode)
    elif isinstance(failure, OSError):
        reason += ' ' + (errno.errorcode.get(failure.errno, 'I/O error'))
    else:
        reason += ' ' + str(failure).splitlines()[0][:180] if str(failure) else ''
    return 'failure: ' + phase + ': ' + reason


def restore_failure(phase, failure):
    message = failure_message(phase, failure)
    restore_progress(message)
    print(message, file=sys.stderr, flush=True)


def writer_assertions(name):
    # systemctl show renders Asserts as [unprintable]. Read the typed property.
    object_name = name.replace('-', '_2d').replace('.', '_2e')
    result = subprocess.run(['busctl', '--user', '--json=short', 'get-property',
                             'org.freedesktop.systemd1', '/org/freedesktop/systemd1/unit/' + object_name,
                             'org.freedesktop.systemd1.Unit', 'Asserts'],
                            check=True, capture_output=True, text=True)
    prop = json.loads(result.stdout)
    if prop.get('type') != 'a(sbbsi)' or not isinstance(prop.get('data'), list):
        raise RuntimeError('Unsupported systemd Asserts property for ' + name)
    return prop['data']


def check_assertion(name, marker):
    if not any(row[:4] == ['AssertPathExists', False, True, str(marker)]
               for row in writer_assertions(name)):
        raise RuntimeError('Writer assertion not loaded for ' + name)


def identities():
    ids = {}
    for name in SNAPSHOT_ROOTS:
        info = (data / name).lstat()
        if not stat.S_ISDIR(info.st_mode):
            raise RuntimeError('Expected both original directories')
        # ext4 statfs folds the on-disk UUID. st_dev can change at boot.
        fsid = os.statvfs(data / name).f_fsid
        if not fsid:
            raise RuntimeError('Missing data filesystem identity')
        ids[name] = dict(fsid=fsid, inode=info.st_ino)
    return ids


def seal_pair(run, filename, kind):
    # A durable receipt permits later listener/start recovery without replaying
    # the swap. Never publish a receipt ahead of the data sync.
    pending = run / (filename + '.pending')
    with pending.open('x') as file:
        json.dump(dict(pair=kind, directories=identities()), file)
        file.flush()
        os.fsync(file.fileno())
    pending.rename(run / filename)
    sync_directory(run)


class WriterFence:
    def __init__(self, lock):
        journal = pathlib.Path(os.environ['RAT_KING_RESTORE_JOURNAL'])
        self.run = journal.parent
        self.root = lock.parent / 'restores'
        if journal.name != 'events' or self.run.parent != self.root or not re.fullmatch('[0-9a-f]{32}', self.run.name):
            raise RuntimeError('Restore request directory required')
        no_links(self.run)
        self.marker = self.root / 'writer-lock'
        self.units = lock.parent.parent / 'systemd' / 'user'
        self.drops = []
        self.owner = self.run / 'lock-owner'

    def expected(self):
        return '[Unit]\nAssertPathExists=!' + str(self.marker) + '\n'

    def adopt_inert_guards(self):
        for name in WRITERS:
            drop = self.units / (name + '.d') / '99-restore-writer-lock.conf'
            no_links(drop)
            if os.path.lexists(drop):
                if not regular(drop) or drop.read_text() != self.expected():
                    raise RuntimeError('Unexpected writer drop-in; preserve for owner')
                self.drops.append(drop)

    def arm(self):
        # Load inert guards first. Failed verification or reload cannot leave a
        # live boot lock. Track only files created exclusively by this attempt.
        seal_pair(self.run, 'originals', 'originals')
        restore_progress('arming writer lock')
        self.adopt_inert_guards()
        if self.drops:
            raise RuntimeError('Leftover restore drop-in; abort before stop')
        for name in WRITERS:
            folder = self.units / (name + '.d')
            no_links(folder)
            folder.mkdir(mode=0o700, exist_ok=True)
            drop = folder / '99-restore-writer-lock.conf'
            with drop.open('x') as file:
                self.drops.append(drop)
                file.write(self.expected())
                file.flush()
                os.fsync(file.fileno())
            sync_directory(folder)
        sync_directory(self.units)
        reload_writers()
        for name in WRITERS:
            check_assertion(name, self.marker)

        with self.owner.open('x') as file:
            file.write(self.run.name + ' Writer starts blocked. Inspect restore-status, journal, staging and both trees with the owner. Do not restart or retry.\n')
            file.flush()
            os.fsync(file.fileno())
        sync_directory(self.run)
        os.link(self.owner, self.marker)
        sync_directory(self.root)
        if not self.marker.samefile(self.owner):
            raise RuntimeError('Writer lock not installed')
        restore_progress('writerLock=set')
        restore_progress('writer lock active')

    def clear(self):
        try:
            self.marker.lstat()
        except FileNotFoundError:
            pass
        else:
            if self.marker.is_symlink() or not self.marker.samefile(self.owner):
                raise RuntimeError('Writer lock changed')
            self.marker.unlink()
        sync_directory(self.root)
        if os.path.lexists(self.marker):
            raise RuntimeError('Writer lock remains; keep both assertions')
        for drop in self.drops:
            drop.unlink(missing_ok=True)
            sync_directory(drop.parent)
        reload_writers()
        if any(os.path.lexists(path) for path in (self.marker, *self.drops)):
            raise RuntimeError('Writer lock remains after recovery')
        restore_progress('writerLock=clear')
        restore_progress('writer lock cleared')


def complete_guarded_swap(fence, receipt, code, movement):
    restore_progress('dataMoved=' + movement)
    kind = 'restored' if code == 0 else 'originals'
    restore_progress('complete data pair: ' + kind)
    if movement == 'yes':
        # Never let the boot disk unlock ahead of the data filesystem.
        try:
            subprocess.run(['sync', '-f', '--', str(data)], check=True, stdout=sys.stderr)
        except Exception as failure:
            restore_failure('complete pair but data sync failed; keep writers stopped for disk inspection', failure)
            restore_progress('data sync failed; retain writer lock')
            print('BACKUP_SNAPSHOT_LOCK_RETAINED', flush=True)
            return 1
    try:
        if movement == 'yes' or (fence.run / 'move-intent').exists():
            seal_pair(fence.run, 'pair-synced', kind)
        fence.clear()
    except Exception as failure:
        restore_failure('complete pair but writer lock cleanup failed; inspect before restore-reconcile', failure)
        restore_progress('writer lock cleanup failed')
        print('BACKUP_SNAPSHOT_LOCK_RETAINED' if os.path.lexists(fence.marker)
              else 'BACKUP_SNAPSHOT_CLEANUP_FAILED', flush=True)
        return 1
    sys.stdout.write(receipt)
    return code


def guarded_swap(lock, fd, step, local):
    fence = WriterFence(lock)
    restore_progress('dataMoved=not-started')
    phase = 'arming'
    try:
        fence.arm()
        for name in WRITERS:
            phase = 'stopping ' + name
            restore_progress(phase)
            subprocess.run(CTL + ['stop', name], stdout=sys.stderr, pass_fds=(fd,), check=True)
            restore_progress('stopped ' + name)
        phase = 'launching swap'
        result = step('snapshot-restore', local, stdout=subprocess.PIPE)
    except Exception as failure:
        restore_failure(phase, failure)
        restore_progress('failed ' + phase)
        if phase == 'launching swap' and 'move-intent' in os.listdir(fence.run):
            raise
        return complete_guarded_swap(fence, 'BACKUP_SNAPSHOT_UNCHANGED\n', 1, 'no')

    receipt = result.stdout
    restored = result.returncode == 0 and re.fullmatch(
        r'BACKUP_SNAPSHOT_RESTORED \.mailbox-restore-aside-[0-9]{8}T[0-9]{6}Z-[a-f0-9]{32}\n', receipt)
    if restored or (result.returncode > 0 and receipt == 'BACKUP_SNAPSHOT_ROLLED_BACK\n'):
        return complete_guarded_swap(fence, receipt, result.returncode, 'yes')
    if result.returncode > 0 and receipt == 'BACKUP_SNAPSHOT_UNCHANGED\n':
        return complete_guarded_swap(fence, receipt, result.returncode, 'no')
    if not receipt and result.returncode and 'move-intent' not in os.listdir(fence.run):
        return complete_guarded_swap(fence, 'BACKUP_SNAPSHOT_UNCHANGED\n', 1, 'no')
    if receipt.startswith('BACKUP_SNAPSHOT_ROLLBACK_FAILED '):
        restore_progress('dataMoved=yes')
        restore_progress('failure: rollback failed; keep both writers stopped')
        sys.stdout.write(receipt)
        return 1
    restore_progress('failure: unproven swap; child return code ' + str(result.returncode))
    raise RuntimeError('Unproven swap. Writer lock retained')


def reconcile_restore(run):
    # A late or refused attempt must not append to a completed restore.
    try:
        recover_pair(run)
    except Exception as failure:
        attempt = sys.argv[5]
        message = failure_message('recovery', failure)
        print(message, file=sys.stderr, flush=True)
        if re.fullmatch('[0-9a-f]{32}', attempt):
            with (run / ('failure-' + attempt)).open('x') as output:
                output.write(message + '\n')
                output.flush()
                os.fsync(output.fileno())
            sync_directory(run)
        raise


def recover_pair(run):
    # Called only by the separate approved host job holding the run flock.
    # It never fetches, extracts, renames data, or reruns the restore.
    import fcntl
    attempt = sys.argv[5]
    if not re.fullmatch('[0-9a-f]{32}', attempt) or (run / 'last-recovery').read_text() != attempt + '\n':
        raise RuntimeError('Superseded recovery; inspect current attempt')
    request = json.loads((run / 'request.json').read_text())
    lock = pathlib.Path(request['home']) / '.config/rat-king/mailbox-backup.lock'
    fence = WriterFence(lock)
    no_links(lock)
    if fence.run != run or request['dataRoot'] != str(data):
        raise RuntimeError('Recovery request mismatch')
    with lock.open('rb') as file:
        journal = run / 'events'
        text = journal.read_text()
        if text.endswith(('\nrestored\n', '\noriginals-restarted\n', '\nnot-run\n')):
            raise RuntimeError('Already resolved')
        if not text.startswith('accepted\n'):
            raise RuntimeError('Damaged restore request')
        if not text.endswith('\n'):
            restore_progress(' [incomplete line]')
        try:
            fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as failure:
            raise RuntimeError('blocked by backup lock; wait for idle and seek fresh approval') from failure
        if not (run / 'originals').exists():
            if os.path.lexists(fence.marker) or (run / 'move-intent').exists() or (run / 'pair-synced').exists():
                raise RuntimeError('Missing original pair proof')
            restore_progress('reconciled: no swap or writer stop attempted')
            restore_progress('not-run')
            return
        proof = run / ('pair-synced' if (run / 'move-intent').exists() else 'originals')
        if not regular(proof):
            raise RuntimeError('No durable pair proof. Keep lock and inspect both trees and disk with owner')
        pair = json.loads(proof.read_text())
        if pair['directories'] != identities() or pair['pair'] not in ('originals', 'restored'):
            raise RuntimeError('Pair changed; do not restart')
        fence.adopt_inert_guards()
        fence.clear()
        runner = request['runner']
        if digest(pathlib.Path(runner['path'])) != runner['sha256']:
            raise RuntimeError('Recovery runner checksum mismatch')
        restore_progress('approved recovery: verify ' + pair['pair'])
        subprocess.run(['/usr/local/bin/node', runner['path'], str(run), pair['pair']], check=True,
                       pass_fds=(file.fileno(),))
