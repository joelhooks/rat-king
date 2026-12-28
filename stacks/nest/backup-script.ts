import { fileURLToPath, URL } from "node:url";

import { Duration, Effect, FileSystem } from "effect";

import { backupRetentionScript } from "../../packages/alchemy-nest/src/backup-retention-script.ts";
import { cacheIoScript } from "../../packages/alchemy-nest/src/cache-io-script.ts";
import { objectArchiveScript } from "../../packages/alchemy-nest/src/object-archive-script.ts";
import {
  armSlack,
  backupStopBudgetMs,
  snapshotBudgetSeconds,
  stopRestartLimit,
} from "./backup-limits.ts";
import { publishPressureScript } from "./backup-pressure.ts";
import { archiveRootFlag } from "./backup-units.ts";
import { unitMemoryScript } from "./memory-script.ts";

const backupFormatPath = fileURLToPath(
  new URL("backup-format.py", import.meta.url)
);

const readerSlot = "snapshot_reader = None";

export const backupScript = String.raw`
import datetime, errno, gzip, hashlib, json, os, pathlib, re, shutil, signal, sqlite3, stat, subprocess, sys, tarfile, tempfile, time, uuid
# The archive root travels as an option anywhere in argv, so positional arguments keep their places.
ARCHIVE_FLAG = '${archiveRootFlag}'
archive_args = [argument[len(ARCHIVE_FLAG):] for argument in sys.argv[1:] if argument.startswith(ARCHIVE_FLAG)]
if len(archive_args) > 1:
    raise RuntimeError('Expected at most one archive root')
sys.argv = [sys.argv[0]] + [argument for argument in sys.argv[1:] if not argument.startswith(ARCHIVE_FLAG)]
operation, data_arg, backup_arg = sys.argv[1:4]
if operation == 'snapshot-reader-probe':
    print('SNAPSHOT_READER_TRANSPORT_OK')
    sys.exit(0)

data, backup = pathlib.Path(data_arg), pathlib.Path(backup_arg)
archive_root = pathlib.Path(archive_args[0]) if archive_args else None
${cacheIoScript}
${objectArchiveScript}
${unitMemoryScript}
${publishPressureScript}
${backupRetentionScript}
BACKUP_NAME = r'[0-9]{8}T[0-9]{6}\.[0-9]{6}Z-[0-9a-f]{32}'
PUBLISH_PREFIX = '.mailbox-publish-'
SNAPSHOT_ROOTS = ('seaweedfs', 'celld')
SNAPSHOT_ARCHIVE = 'mailbox.tar.gz'
SNAPSHOT_BUDGET = ${snapshotBudgetSeconds}
ARM_SLACK_US = ${Duration.toMillis(armSlack) * 1000}
STOP_RESTART_US = ${Duration.toMillis(stopRestartLimit) * 1000}
STOP_COVER_US = ${backupStopBudgetMs * 1000}
SETTLE_NS = 2000000000
TAIL_CHECK = 65536
GIB = 1024 ** 3
STAGE_PREFIX = '.mailbox-backup-'
# Per tree entry, on either side: tar framing (512-byte header, a PAX header and its block, up
# to 511 bytes of padding), or its records in precopy.json, entries.json and entries.sealed.
STAGING_ENTRY_BYTES = 4096
FICLONE = 0x40049409
LEGACY_STAGING_FILES = {'objects.tar', 'celld.tar', 'objects.tar.gz', 'celld.tar.gz', 'objects.tar.sqlite', 'objects.tar.sqlite-journal', 'objects.tar.data'}
STAGING_FILES = LEGACY_STAGING_FILES | {'epoch-selection.json', 'snapshot.json', 'precopy.json', 'precopy-ready.json', 'entries.json', 'entries.sealed', 'archive.json', 'publish-pressure.json', 'publish-pressure.pending', SNAPSHOT_ARCHIVE}
PUBLISH_FILES = {'objects.tar', 'celld.tar', 'objects.tar.gz', 'celld.tar.gz', SNAPSHOT_ARCHIVE, 'manifest.pending', 'manifest.json'}
def regular(path):
    return path.is_file() and not path.is_symlink()
def legacy_backup(path):
    return any(all(regular(path / name) for name in pair) for pair in [('objects.tar', 'celld.tar'), ('objects.tar.gz', 'celld.tar.gz')])
def snapshot_backup(path):
    return regular(path / SNAPSHOT_ARCHIVE)
def complete_backup(path, shape=None):
    if not re.fullmatch(BACKUP_NAME, path.name) or path.is_symlink() or not path.is_dir() or not regular(path / 'manifest.json'):
        return False
    return (shape or (lambda candidate: legacy_backup(candidate) or snapshot_backup(candidate)))(path)
def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
def sync_staged(staging):
    try:
        result = subprocess.run(['sync', '-f', '--', str(staging)], capture_output=True, env={**os.environ, 'LC_ALL': 'C'})
        reason = None if result.returncode == 0 else f'exit:{result.returncode}'
        if result.returncode and (result.stderr or b'').rstrip().endswith((
            b'Input/output error', b'No space left on device', b'Disk quota exceeded', b'Read-only file system',
            b'Structure needs cleaning'
        )):
            reason = 'io-error'
    except OSError as error:
        reason = 'io-error' if error.errno in (errno.EIO, errno.ENOSPC, errno.EDQUOT, errno.EROFS, getattr(errno, 'EUCLEAN', -1)) else errno.errorcode.get(error.errno, 'unavailable')
    if reason == 'io-error' and operation == 'snapshot-fetch':
        print('BACKUP_SYNC_FAILED reason=io-error action=restore-stopped', file=sys.stderr, flush=True)
        fail('Restore staging write failed; inspect storage before retrying')
    if reason is not None:
        print(f'BACKUP_SYNC_FALLBACK reason={reason} action=global-sync', file=sys.stderr, flush=True)
        os.sync()
    sync_directory(staging)
def write_synced(path, value):
    with path.open('x') as stream:
        json.dump(value, stream, sort_keys=True)
        stream.flush()
        started = time.monotonic_ns()
        os.fsync(stream.fileno())
        if operation == 'snapshot':
            timing['fsyncNs'] += time.monotonic_ns() - started
def fail(reason):
    raise RuntimeError(reason)
def idle_priority():
    if hasattr(os, 'getpriority') and os.getpriority(os.PRIO_PROCESS, 0) < 19:
        os.setpriority(os.PRIO_PROCESS, 0, 19)
    try:
        subprocess.run(['ionice', '-c3', '-p', str(os.getpid())], capture_output=True)
    except OSError:
        pass
def no_links(path):
    if not path.is_absolute() or '..' in path.parts:
        fail('Expected canonical absolute path')
    for candidate in [path, *path.parents]:
        if candidate.is_symlink():
            fail('Symlink path refused')
    if path.resolve() != path:
        fail('Noncanonical path refused')
def mounted_share():
    no_links(backup)
    parent = backup
    while not parent.exists():
        parent = parent.parent
    result = subprocess.run(['findmnt', '-n', '-t', 'cifs', '-o', 'TARGET', '--target', str(parent)], capture_output=True, text=True, check=True)
    mount = pathlib.Path(result.stdout.strip())
    if not mount.is_absolute() or not (backup == mount or mount in backup.parents):
        fail('Backup path is not on the existing SMB mount')
    backup.mkdir(parents=True, exist_ok=True)
def inactive(restoring=False, store_stopped=False):
    units = ['rat-king-celld.service', 'rat-king-seaweedfs.service'] if store_stopped else ['rat-king-celld.service']
    for unit in units:
        result = subprocess.run(['systemctl', '--user', 'show', unit, '--property=ActiveState,Result'], capture_output=True, text=True, check=True)
        fields = dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)
        if fields.get('ActiveState') not in ['inactive', 'failed']:
            fail('Snapshot/restore requires its writers stopped')
        if not restoring and (fields.get('ActiveState') != 'inactive' or fields.get('Result') != 'success'):
            fail('Backup refuses a failed or timed-out shutdown')
def stream_digest(stream, length=None):
    h = hashlib.sha256()
    remaining = length
    while remaining is None or remaining > 0:
        chunk = stream.read(COPY_CHUNK if remaining is None else min(COPY_CHUNK, remaining))
        if not chunk:
            if remaining:
                fail('Snapshot entry shorter than expected')
            break
        h.update(chunk)
        if remaining is not None:
            remaining -= len(chunk)
    return h.hexdigest()
def digest(path, length=None):
    with path.open('rb') as source:
        stream = CacheReader(source)
        checksum = stream_digest(stream, length)
        stream.release()
    return checksum
def prefix_guard(path, size):
    with path.open('rb') as stream:
        first = stream.read(min(TAIL_CHECK, size))
        stream.seek(max(0, size - TAIL_CHECK))
        last = stream.read(min(TAIL_CHECK, size))
    return hashlib.sha256(first + last).hexdigest()
def content_matches(stream, expected):
    if isinstance(expected, str):
        return stream_digest(stream) == expected
    size, prefix, tail = expected
    return stream_digest(stream, size) == prefix and stream_digest(stream) == tail
def entry_mode(path, tolerate):
    try:
        return path.lstat()
    except FileNotFoundError:
        if tolerate:
            return None
        raise
EPOCH_CELL = re.compile(r'Mailbox:[0-9a-f]{64}')
EPOCH_NAME = re.compile(r'e([1-9][0-9]{0,19})')
EPOCH_SEGMENT = re.compile(r'([0-9a-f]{16})-([0-9a-f]{16})\.ltx')
EPOCH_FILES = {'db.sqlite', 'db.sqlite-wal', 'db.sqlite-shm', 'db.sqlite-journal'}
EPOCH_DIRS = ('.db.sqlite-litestream', 'ltx', '0')

def ordinary_epoch(path, depth=0):
    database = temporary = False
    with os.scandir(path) as entries:
        for item in entries:
            if depth < len(EPOCH_DIRS) and item.name == EPOCH_DIRS[depth] and item.is_dir(follow_symlinks=False):
                _, temporary = ordinary_epoch(item.path, depth+1)
            elif depth == 0 and item.name in EPOCH_FILES and item.is_file(follow_symlinks=False):
                if item.name == 'db.sqlite':
                    if not item.stat(follow_symlinks=False).st_size:
                        raise UnclearMailbox
                    database = True
            elif depth == len(EPOCH_DIRS) and item.is_file(follow_symlinks=False):
                temporary |= item.name.endswith('.tmp')
                segment = EPOCH_SEGMENT.fullmatch(item.name.removesuffix('.tmp'))
                if not segment or segment[1] > segment[2]:
                    raise UnclearMailbox
            else:
                raise UnclearMailbox
    return database, temporary

class UnclearMailbox(Exception):
    pass

insurance = set()
def cell_epochs(cell):
    if not EPOCH_CELL.fullmatch(cell.name) or not cell.is_dir(follow_symlinks=False):
        raise UnclearMailbox
    dbs = []
    protected = set()
    with os.scandir(cell.path) as contents:
        for directory in contents:
            if directory.name != 'ltx' or not directory.is_dir(follow_symlinks=False):
                raise UnclearMailbox
            with os.scandir(directory.path) as epochs:
                for epoch in epochs:
                    match = EPOCH_NAME.fullmatch(epoch.name)
                    if not match or int(match[1]) >= 2**64 or not epoch.is_dir(follow_symlinks=False):
                        raise UnclearMailbox
                    database, temporary = ordinary_epoch(epoch.path)
                    if database:
                        dbs.append(int(match[1]))
                    if temporary:
                        protected.add(int(match[1]))
    prefix = 'celld/' + cell.name + '/ltx/e'
    older = sorted(dbs)[:-2]
    if operation == 'precopy' and older and older[-1] not in protected:
        insurance.add(prefix + str(older[-1]))
    return {prefix + str(n) for n in older if n not in protected}, len(protected)

def mailbox_epochs(root):
    no_links(root)
    omitted = set()
    unclear = protected = vanished = 0
    with os.scandir(root) as cells:
        for cell in cells:
            if cell.name.startswith('.clean-reload'):
                raise ValueError
            if not cell.name.startswith('Mailbox:'):
                continue
            try:
                eligible, kept = cell_epochs(cell)
                omitted.update(eligible)
                protected += kept
            except UnclearMailbox:
                unclear += 1
            except FileNotFoundError:
                vanished += 1
    return omitted, unclear, protected, vanished

def live_epochs():
    if sys.argv[-1] != '--mailbox-epochs' or os.environ.get('RAT_KING_BACKUP_FULL') == '1':
        return set(), 0, 0, 0, 'requested'
    try:
        result = mailbox_epochs(data / 'celld')
        return (*result, 'selected' if result[0] else 'none-eligible')
    except PrecopyTimeout:
        raise
    except Exception:
        return set(), 0, 0, 0, 'selection-failed'

class EpochBudget(RuntimeError):
    pass

def check_fallback_time(totals, started):
    elapsed = (time.monotonic_ns() - started) / 1e9
    extra = totals['fallbackBytes'] / 140000000 + totals['fallbackEntries'] / 10000
    if elapsed + extra + 180 >= SNAPSHOT_BUDGET:
        raise EpochBudget('Epoch fallback exceeds safe time; recover mail and ask the backup owner before retrying')

def insure_epochs(staging, trees, deadline):
    started = time.monotonic_ns()
    size = count = 0
    # Leave room for the live inventory and even a cold 60 s fallback on a shared disk.
    floor = space_needs(trees)[0][1] - sum(tree['bytes'] for tree in trees.values()) + 32 * GIB
    reason = 'complete'
    # Outside both packed trees. Normal cleanup takes every unused copy after restart.
    for key in sorted(insurance & omitted_epochs):
        try:
            source = data / key
            no_links(source)
            if not source.is_dir():
                if reason == 'complete':
                    reason = 'vanished'
                continue
            stats = tree_stats(source, key_names=True, live=True)
            need = stats['bytes'] + (stats['files'] + stats['directories'] + 3) * STAGING_ENTRY_BYTES
            if shutil.disk_usage(data).free < floor + need:
                reason = 'space'
                break
            if time.monotonic() + 180 + need / 70000000 >= deadline:
                reason = 'time'
                break
            folder = staging / 'insurance' / hashlib.sha256(key.encode()).hexdigest()
            no_links(folder)
            folder.mkdir(mode=0o700, parents=True)
            record = {}
            scan_tree(source, folder / 'tree', key, {}, {}, record, True)
            # Only a closed, complete inventory can make a reserve eligible.
            pending = folder / 'precopy.pending'
            with pending.open('x') as stream:
                json.dump(record, stream)
            pending.rename(folder / 'precopy.json')
            count += 1
            size += sum(row[1] for row in record.values() if row is not None)
        except PrecopyTimeout:
            raise
        except (FileNotFoundError, NotADirectoryError):
            if reason == 'complete':
                reason = 'vanished'
        except Exception as error:
            if isinstance(error, OSError) and error.errno == errno.ENOSPC:
                shutil.rmtree(staging / 'insurance', ignore_errors=True)
                size = count = 0
                reason = 'space'
                break
            # An unreadable optional generation must not veto the mandatory copy.
            reason = 'error'
    print(f'BACKUP_EPOCHS_INSURANCE reason={reason} generations={count} bytes={size} elapsedNs={time.monotonic_ns()-started}', flush=True)

def reserve_for(staging, key):
    folder = staging / 'insurance' / hashlib.sha256(key.encode()).hexdigest()
    if not folder.is_dir():
        return {}
    no_links(folder)
    record = load_precopy(folder)
    if not record or key not in record or record[key] is not None or not all(k == key or k.startswith(key + '/') for k in record):
        return {}
    source = folder / 'tree'
    target = staging / key
    no_links(source)
    no_links(target)
    if not source.is_dir() or target.exists() or not target.parent.is_dir():
        return {}
    for name, row in record.items():
        if name != key and record.get(name.rpartition('/')[0], False) is not None:
            return {}
        item = source / pathlib.PurePosixPath(name).relative_to(key)
        try:
            info = item.lstat()
        except FileNotFoundError:
            return {}
        if row is None:
            if not stat.S_ISDIR(info.st_mode):
                return {}
        elif not stat.S_ISREG(info.st_mode) or [info.st_size, info.st_mtime_ns] != row[1:3]:
            return {}
    source.rename(target)
    return record

def charge_reintroduced(path, totals, started, reserved):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    totals['fallbackEntries'] += 1
    if stat.S_ISREG(info.st_mode):
        if same_file(info, reserved.get(path.relative_to(data).as_posix())):
            totals['insuredBytes'] += info.st_size
        else:
            totals['fallbackBytes'] += info.st_size
    elif not stat.S_ISDIR(info.st_mode):
        fail('Unsafe epoch entry')
    check_fallback_time(totals, started)
    if stat.S_ISDIR(info.st_mode):
        for child in path.iterdir():
            charge_reintroduced(child, totals, started, reserved)

def stopped_epochs(staging, started, reserved):
    if sys.argv[-1] != '--mailbox-epochs':
        return set()
    try:
        marker = staging / 'epoch-selection.json'
        if not regular(marker):
            raise ValueError
        payload, checksum = json.loads(marker.read_bytes())
        if not isinstance(payload, str) or hashlib.sha256(payload.encode()).hexdigest() != checksum:
            raise ValueError
        if not payload:
            return set()
        previous = set(payload.split('\n'))
        omitted, unclear, protected, vanished = mailbox_epochs(data / 'celld')
        timing.update(unclearMailboxes=unclear, temporaryEpochs=protected, vanishedMailboxes=vanished, fallbackBytes=0, fallbackEntries=0, insuredBytes=0)
        for key in previous - omitted:
            if not re.fullmatch(r'celld/Mailbox:[0-9a-f]{64}/ltx/e[1-9][0-9]{0,19}', key):
                raise ValueError
            path = data / key
            no_links(path.parent)
            if path.is_dir():
                try:
                    reserved.update(reserve_for(staging, key))
                except OSError:
                    # No promotion: charge and copy this source as a cold return.
                    pass
            charge_reintroduced(path, timing, started, reserved)
        return previous & omitted
    except (SnapshotTimeout, EpochBudget):
        raise
    except Exception:
        print('BACKUP_EPOCHS_FAILED', file=sys.stderr, flush=True)
        fail('Stopped mailbox selection failed; recover mail and ask the backup owner before retrying')

omitted_epochs = set()
def tree_stats(root, key_names=False, live=False):
    # Regular files and directories only. Counts are the copy's acceptance check.
    no_links(root)
    if not root.is_dir():
        fail('Missing data directory')
    files = directories = size = 0
    for directory, names, entries in os.walk(root):
        if omitted_epochs and key_names and directory.endswith('/ltx'):
            parent = pathlib.Path(directory).relative_to(data).as_posix()
            names[:] = [name for name in names if parent + '/' + name not in omitted_epochs]
        for name in names + entries:
            path = pathlib.Path(directory) / name
            info = entry_mode(path, live)
            if info is None:
                continue
            mode = info.st_mode
            if stat.S_ISDIR(mode):
                directories += 1
            elif stat.S_ISREG(mode):
                files += 1
                size += info.st_size
            else:
                fail('Special data file refused')
            if key_names:
                require_safe_key(path.relative_to(root).as_posix())
    return {'bytes': size, 'directories': directories, 'files': files}
def clone_file(source, destination):
    # A reflink shares extents and writes no data; otherwise copy with bounded file cache.
    with source.open('rb') as src, destination.open('xb') as dst:
        try:
            import fcntl
            fcntl.ioctl(dst.fileno(), FICLONE, src.fileno())
            return
        except (ImportError, OSError):
            pass
        # Stop-window CPU is capped; counts and bytes are the acceptance check, not a hash.
        sparse_copy(src, dst)
def data_segments(fd, size):
    if not hasattr(os, 'SEEK_DATA'):
        yield 0, size
        return
    offset = 0
    while offset < size:
        try:
            start = os.lseek(fd, offset, os.SEEK_DATA)
        except OSError as error:
            if error.errno == errno.ENXIO:
                return
            if offset == 0 and error.errno == errno.EINVAL:
                yield 0, size
                return
            raise
        if start >= size:
            return
        end = min(os.lseek(fd, start, os.SEEK_HOLE), size)
        yield start, end
        offset = end
def copy_segment(src, dst, start, end):
    dst.seek(start)
    writer = CacheWriter(dst)
    offset = released = start
    while offset < end:
        chunk = os.pread(src.fileno(), min(COPY_CHUNK, end - offset), offset)
        if not chunk:
            break
        writer.write(chunk)
        offset += len(chunk)
        if offset - released >= CACHE_WINDOW:
            released = discard_cache(src, released, offset)
    discard_cache(src, released, offset)
    writer.flush()
    if operation == 'snapshot':
        timing['copiedBytes'] += offset - start
def sparse_copy(src, dst):
    size = os.fstat(src.fileno()).st_size
    for start, end in data_segments(src.fileno(), size):
        copy_segment(src, dst, start, end)
    dst.truncate(size)
    dst.flush()
def copy_file(source, target):
    info = source.lstat()
    temporary = target.with_name(target.name + '.rk-tmp')
    temporary.unlink(missing_ok=True)
    try:
        clone_file(source, temporary)
        os.chmod(temporary, stat.S_IMODE(info.st_mode))
        os.utime(temporary, ns=(info.st_atime_ns, info.st_mtime_ns))
        os.replace(temporary, target)
    except BaseException:
        temporary.unlink(missing_ok=True)
        raise
def file_record(info, checksum, live, guard, observed_at):
    return [info.st_ino, info.st_size, info.st_mtime_ns, live and observed_at - info.st_mtime_ns < SETTLE_NS, checksum, guard]
def same_file(info, prior):
    return prior is not None and not prior[3] and [info.st_ino, info.st_size, info.st_mtime_ns] == prior[:3]
def append_tail(source, target, info, prior, key):
    size = prior[1]
    if not key.startswith('seaweedfs/') or source.suffix not in {'.dat', '.idx'} or info.st_ino != prior[0] or info.st_size <= size:
        return None
    if not regular(target) or target.stat().st_size < size or prefix_guard(source, size) != prior[5] or prefix_guard(target, size) != prior[5]:
        return None
    started = time.monotonic_ns()
    with source.open('rb') as src, target.open('r+b') as dst:
        src.seek(size)
        dst.truncate(size)
        dst.seek(size)
        checksum = cache_copy(src, dst, durable=False)
        timing['copiedBytes'] += info.st_size - size
    timing['copyNs'] += time.monotonic_ns() - started
    timing['tailFiles'] += 1
    with target.open('rb') as stream:
        stream.seek(size)
        if stream_digest(stream) != checksum or target.stat().st_size != info.st_size:
            fail('Appended snapshot entry does not match source')
    os.chmod(target, stat.S_IMODE(info.st_mode))
    os.utime(target, ns=(info.st_atime_ns, info.st_mtime_ns))
    return [size, prior[4], checksum]
class PrecopyTimeout(RuntimeError):
    pass
def precopy_timeout(*_):
    raise PrecopyTimeout('Warm-up copy exceeded its budget')
class SnapshotTimeout(RuntimeError):
    pass
def snapshot_timeout(*_):
    raise SnapshotTimeout('Snapshot copy exceeded its stop budget')
def count_copy(tree, kind, size, modified):
    band = 'lt64KiB' if size < 65536 else 'lt1MiB' if size < 1048576 else 'lt64MiB' if size < 67108864 else 'ge64MiB'
    bands = timing['copyProfile']['bands']
    key = tree + '.' + kind + '.' + band
    if key not in bands:
        bands[key] = dict(files=0, bytes=0, afterFiles=0, afterBytes=0)
    row = bands[key]
    row['files'] += 1
    row['bytes'] += size
    if modified > ready_ns:
        row['afterFiles'] += 1
        row['afterBytes'] += size
def profile_copy(key, info, prior, before, tail=False):
    if ready_ns is None or timing['copyProfile']['status'] != 'ok':
        return
    try:
        kind = 'tail' if tail else 'replaced' if prior is not None else 'new'
        count_copy(key.partition('/')[0], kind, timing['copiedBytes'] - before, info.st_mtime_ns)
    except SnapshotTimeout:
        raise
    except Exception:
        timing['copyProfile'] = {'status': 'unavailable'}
def sync_file(source, target, info, prior, live, key, observed_at):
    if same_file(info, prior):
        return prior
    if not live:
        before = timing['copiedBytes']
        timing['changedFiles'] += 1
        if prior is not None:
            timing['updatedFiles'] += 1
            started = time.monotonic_ns()
            copied = timing['copyNs']
            tail = append_tail(source, target, info, prior, key)
            timing['tailCheckNs'] += time.monotonic_ns() - started - (timing['copyNs'] - copied)
            if tail is not None:
                profile_copy(key, info, prior, before, tail=True)
                return file_record(info, tail, False, prior[5], observed_at)
        started = time.monotonic_ns()
    copy_file(source, target)
    if not live:
        timing['copyNs'] += time.monotonic_ns() - started
        timing['fallbackFiles'] += 1
        if target.stat().st_size != info.st_size:
            fail('Changed snapshot entry does not match source')
        profile_copy(key, info, prior, before)
        return file_record(info, None, False, '', observed_at)
    checksum = digest(target, info.st_size)
    return file_record(info, checksum, live, prefix_guard(target, info.st_size), observed_at)
def safe_entry(key):
    parts = key.split('/')
    return parts[0] in SNAPSHOT_ROOTS and not any(part in {'', '.', '..'} for part in parts)
def valid_record(value):
    return value is None or (isinstance(value, list) and len(value) == 6 and all(type(item) is int for item in value[:3]) and type(value[3]) is bool and isinstance(value[4], str) and re.fullmatch('[0-9a-f]{64}', value[4]) and isinstance(value[5], str) and re.fullmatch('[0-9a-f]{64}', value[5]))
def load_precopy(staging):
    path = staging / 'precopy.json'
    if not regular(path):
        return {}
    try:
        known = json.loads(path.read_text())
    except ValueError:
        return {}
    valid = isinstance(known, dict) and all(safe_entry(key) and valid_record(value) for key, value in known.items())
    return known if valid else {}
def remove_entry(path):
    if path.is_dir() and not path.is_symlink():
        shutil.rmtree(path)
    else:
        path.unlink(missing_ok=True)
def prior_children(known):
    children = {}
    files = 0
    for key, prior in known.items():
        if prior is not None:
            files += 1
        parent, _, name = key.rpartition('/')
        children.setdefault(parent, set()).add(name)
    if operation == 'snapshot':
        timing['priorFiles'] = files
    return children
def prune_stale(source, target):
    for directory, names, entries in os.walk(target, topdown=False):
        parent = pathlib.Path(directory)
        relative = parent.relative_to(target)
        for name in names + entries:
            path = parent / name
            try:
                wanted = (source / relative / name).lstat().st_mode
            except FileNotFoundError:
                wanted = None
            kept = path.lstat().st_mode
            if wanted is not None and not path.is_symlink() and stat.S_ISDIR(wanted) == stat.S_ISDIR(kept):
                continue
            if operation == 'snapshot' and stat.S_ISREG(kept):
                timing['removedFiles'] += 1
            if path.is_dir() and not path.is_symlink():
                shutil.rmtree(path)
            else:
                path.unlink()
def sync_entry(source, target, key, info, known, children, record, live, observed_at):
    if key.startswith('celld/'):
        require_safe_key(key)
    if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
        fail('Special data file refused')
    if key in known and (known[key] is None) != stat.S_ISDIR(info.st_mode):
        remove_entry(target)
    if stat.S_ISDIR(info.st_mode):
        scan_tree(source, target, key, known, children, record, live)
    else:
        record[key] = sync_file(source, target, info, known.get(key), live, key, observed_at)
def scan_tree(source, target, key, known, children, record, live):
    target.mkdir(mode=0o700, exist_ok=True)
    record[key] = None
    present = set()
    with os.scandir(source) as entries:
        for entry in entries:
            if omitted_epochs and key.endswith('/ltx') and key + '/' + entry.name in omitted_epochs:
                if not live and entry.name not in children.get(key, ()):
                    stale = target / entry.name
                    if stale.is_symlink() or stale.exists():
                        remove_entry(stale)
                continue
            present.add(entry.name)
            try:
                observed_at = time.time_ns()
                info = entry.stat(follow_symlinks=False)
                child = key + '/' + entry.name
                prior = known.get(child)
                if stat.S_ISREG(info.st_mode) and same_file(info, prior):
                    record[child] = prior
                else:
                    sync_entry(source / entry.name, target / entry.name, child, info, known, children, record, live, observed_at)
            except FileNotFoundError:
                if not live:
                    raise
    for name in children.get(key, set()) - present:
        remove_entry(target / name)
    shutil.copystat(source, target, follow_symlinks=False)
def sync_tree(source, target, root, known, record=None, children=None):
    no_links(source)
    if not source.is_dir():
        fail('Missing data directory')
    if target.is_symlink() or (target.exists() and not target.is_dir()):
        fail('Staging tree is not a directory')
    target.mkdir(mode=0o700, exist_ok=True)
    if not known:
        prune_stale(source, target)
    live = record is not None
    captured = {} if record is None else record
    scan_tree(source, target, root, known, prior_children(known) if children is None else children, captured, live)
    return captured
def entry_counts(entries):
    counts = {name: {'bytes': 0, 'directories': 0, 'files': 0} for name in SNAPSHOT_ROOTS}
    for key, value in entries.items():
        root, separator, _ = key.partition('/')
        if separator:
            counts[root]['directories' if value is None else 'files'] += 1
            counts[root]['bytes'] += 0 if value is None else value[1]
    return counts
def seal_pending(staging, entries):
    for key, value in entries.items():
        if checkpoint is not None:
            checkpoint()
        if value is not None and value[4] is None:
            value[4] = digest(staging / key, value[1])
def verify_snapshot(staging, entries, trees):
    remaining = set(entries)
    for root in SNAPSHOT_ROOTS:
        for directory, names, files in os.walk(staging / root):
            parent = pathlib.Path(directory)
            if checkpoint is not None:
                checkpoint()
            directory_key = parent.relative_to(staging).as_posix()
            if directory_key not in remaining or entries[directory_key] is not None:
                fail('Unexpected staged directory')
            remaining.remove(directory_key)
            for name in files:
                path = parent / name
                info = path.lstat()
                if not stat.S_ISREG(info.st_mode):
                    fail('Special staged file refused')
                key = path.relative_to(staging).as_posix()
                expected = entries.get(key)
                if key not in remaining or expected is None:
                    fail('Unexpected staged entry')
                if expected[1:3] != [info.st_size, info.st_mtime_ns]:
                    fail('Full snapshot verification mismatch')
                with path.open('rb') as stream:
                    if not content_matches(CacheReader(stream), expected[4]):
                        fail('Full snapshot content mismatch')
                remaining.remove(key)
            if any((parent / name).is_symlink() for name in names):
                fail('Staged symlink refused')
    if remaining or entry_counts(entries) != trees:
        fail('Full snapshot verification mismatch')
def add_tree(archive, root, name):
    archive.add(root, arcname=name, recursive=False)
    for directory, names, entries in os.walk(root):
        if checkpoint is not None:
            checkpoint()
        names.sort()
        parent = pathlib.Path(directory)
        for child in names:
            archive.add(parent / child, arcname=name + '/' + (parent / child).relative_to(root).as_posix(), recursive=False)
        for child in sorted(entries):
            path = parent / child
            info = archive.gettarinfo(str(path), arcname=name + '/' + path.relative_to(root).as_posix())
            if not info.isfile():
                fail('Special data file refused')
            with path.open('rb') as source:
                reader = CacheReader(source)
                archive.addfile(info, reader)
                reader.release()
            archive.members.clear()
def snapshot_members(path, trees, entries=None):
    counts = {name: {'bytes': 0, 'directories': 0, 'files': 0} for name in SNAPSHOT_ROOTS}
    with cache_tar(path) as archive:
        for member in archive:
            parts = pathlib.PurePosixPath(member.name).parts
            if member.name.startswith('/') or '..' in parts or not parts or parts[0] not in SNAPSHOT_ROOTS or not (member.isdir() or member.isfile()):
                fail('Unsafe snapshot member refused')
            if len(parts) > 1:
                counts[parts[0]]['directories' if member.isdir() else 'files'] += 1
                counts[parts[0]]['bytes'] += member.size if member.isfile() else 0
            if entries is not None:
                if member.name not in entries or member.isdir() != (entries[member.name] is None):
                    fail('Snapshot archive entry mismatch')
                expected = entries.pop(member.name)
                if member.isfile():
                    with archive.extractfile(member) as stream:
                        if not content_matches(stream, expected[4]):
                            fail('Snapshot archive content mismatch')
            archive.members.clear()
    if counts != trees or entries:
        fail('Snapshot archive does not match its manifest')
def check_archive_root():
    no_links(archive_root)
    if not archive_root.is_dir():
        fail('Backup archive root is missing or not a directory; mount it or unset the archive root')
    if archive_root == data or data in archive_root.parents:
        fail('Backup archive root must not be inside the data root')
    if os.stat(archive_root).st_dev == os.stat(data).st_dev:
        fail('Backup archive root must be on a different filesystem from the data root')
    # An absent mount leaves its empty mountpoint behind; the archive would fill the disk beneath it.
    if not os.path.ismount(archive_root):
        fail('Backup archive root is not a mounted filesystem; mount it or unset the archive root')
def archive_dir(staging):
    return staging if archive_root is None else archive_root / staging.name
def archive_file(staging):
    return archive_dir(staging) / SNAPSHOT_ARCHIVE
def space_needs(trees):
    size = sum(tree['bytes'] for tree in trees.values())
    if archive_root is None:
        # Staging copy plus archive share the data's disk while the data keeps growing.
        return [(data, 3 * size)]
    # The data disk holds the sparse staging copy (at most the logical bytes) and its JSON records;
    # the archive root holds the gzip archive (at most the logical bytes plus tar framing). Each side
    # keeps a 5% growth reserve with a 1 GiB floor, which also covers the restart marker.
    entries = sum(tree['files'] + tree['directories'] for tree in trees.values())
    side = size + STAGING_ENTRY_BYTES * entries + max(GIB, size // 20)
    return [(data, side), (archive_root, side)]
def check_capture_space(prior=None):
    if prior is None:
        trees = {name: tree_stats(data / name, key_names=name == 'celld', live=True) for name in SNAPSHOT_ROOTS}
    else:
        if not prior:
            raise EpochBudget('Missing staging inventory for epoch fallback')
        trees = entry_counts(prior)
        staged_bytes = sum(tree['bytes'] for tree in trees.values())
        staged_bytes += timing['insuredBytes']
        trees['celld']['bytes'] += timing['fallbackBytes'] + timing['insuredBytes']
        trees['celld']['files'] += timing['fallbackEntries']
    for root, need in space_needs(trees):
        free = shutil.disk_usage(root).free
        if prior is not None and root == data:
            need -= staged_bytes
        if free < need:
            if prior is not None:
                raise EpochBudget('Not enough local space for epoch fallback')
            fail('Not enough local space for a staging snapshot: ' + str(root) + ' has ' + str(free) + ' bytes free, needs ' + str(need))
    return trees

def staging_path(argument=4, prefix=STAGE_PREFIX):
    staging = pathlib.Path(sys.argv[argument])
    no_links(staging)
    if staging.parent != data or not re.fullmatch(re.escape(prefix) + '[0-9a-f]{32}', staging.name):
        fail('Foreign staging path refused')
    return staging


def private_restore_stage():
    local = staging_path(prefix='.mailbox-restore-')
    info = local.lstat()

    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700:
        fail('Restore staging must be owned and private')

    return local


def discard_restore_stage(local, original):
    try:
        shutil.rmtree(local)
    except OSError as cleanup_error:
        original.add_note('Could not remove private restore staging: ' + str(cleanup_error))


def finish_restore(local, aside, payload):
    print('BACKUP_SNAPSHOT_RESTORED ' + aside.name, flush=True)

    try:
        (local / payload).unlink()
        (local / 'manifest.json').unlink()
        local.rmdir()
    except OSError as cleanup_error:
        print('Snapshot restored; could not remove staging ' + str(local) + ': ' + str(cleanup_error), file=sys.stderr, flush=True)


def restore_with_backup_lock(lock, selected):
    import fcntl

    def refuse_restore(reason):
        print('BACKUP_SNAPSHOT_NOT_RUN ' + reason, flush=True)
        return 1

    try:
        no_links(lock)
        fd = os.open(lock, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except (OSError, RuntimeError):
        return refuse_restore('backup-lock-unavailable')

    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return refuse_restore('backup-lock-unavailable')

        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return refuse_restore('backup-lock-busy')
        except OSError:
            return refuse_restore('backup-lock-unavailable')

        def step(action, *args, stdout=None):
            return subprocess.run([sys.executable, '-c', sys.orig_argv[2], action, str(data), str(backup), *args],
                                  stdout=stdout, text=True, pass_fds=(fd,))

        fetched = step('snapshot-fetch', *selected, stdout=subprocess.PIPE)
        parts = fetched.stdout.strip().split(' ')

        if fetched.returncode != 0 or len(parts) != 2:
            return refuse_restore('fetch-failed')

        local, source = parts
        staging = pathlib.Path(local)

        if staging.parent != data or not re.fullmatch(r'\.mailbox-restore-[a-f0-9]{32}', staging.name) or not re.fullmatch(BACKUP_NAME, source):
            return refuse_restore('invalid-fetch-receipt')

        if step('snapshot-verify', local, stdout=sys.stderr).returncode != 0:
            return refuse_restore('verification-failed')

        print('BACKUP_SNAPSHOT_STAGE ' + local, file=sys.stderr, flush=True)

        for unit in ('rat-king-celld.service', 'rat-king-seaweedfs.service'):
            if subprocess.run(['systemctl', '--user', 'stop', unit], stdout=sys.stderr, pass_fds=(fd,)).returncode != 0:
                return refuse_restore('stop-failed')

        return step('snapshot-restore', local).returncode
    finally:
        os.close(fd)


def publication_path(name):
    pending = backup / name
    if pathlib.PurePosixPath(name).name != name or not re.fullmatch(re.escape(PUBLISH_PREFIX) + BACKUP_NAME, name) or pending.is_symlink() or not pending.is_dir():
        fail('Invalid publication directory')
    return pending
def archive_record(staging):
    record = json.loads((staging / 'archive.json').read_text())
    if not re.fullmatch('[0-9a-f]{64}', record.get('sha256', '')) or not isinstance(record.get('bytes'), int):
        fail('Invalid local archive record')
    return record
def archive_manifest(source):
    path = source / 'manifest.json'
    if path.is_symlink() or path.stat().st_size > 16384:
        fail('Invalid backup manifest')

    def unique_records(pairs):
        result = dict(pairs)

        if len(result) != len(pairs):
            fail('Duplicate snapshot JSON key')

        return result

    manifest = json.loads(path.read_text(), object_pairs_hook=unique_records)
    if manifest.get('format') != 4 or set(manifest.get('sha256', {})) != {SNAPSHOT_ARCHIVE} or set(manifest.get('trees', {})) != set(SNAPSHOT_ROOTS):
        fail('Unsupported backup manifest')

    return manifest

def removable(candidate, files, trees=()):
    if candidate.is_symlink() or not candidate.is_dir():
        return False
    for child in candidate.iterdir():
        if child.is_symlink() or not ((child.name in files and child.is_file()) or (child.name in trees and child.is_dir())):
            return False
    return True
def remove(candidate):
    for child in candidate.iterdir():
        if child.is_dir():
            shutil.rmtree(child)
        else:
            child.unlink()
    candidate.rmdir()
def remove_staging(candidate):
    # rmtree does not follow child symlinks; never accept a symlink root.
    no_links(candidate)
    if candidate.parent != data or not re.fullmatch(r'\.mailbox-backup-[0-9a-f]{32}', candidate.name):
        fail('Foreign staging path refused')
    size = remove_archive_dir(candidate.name)
    if not candidate.exists():
        return size
    return size + remove_tree(candidate)
def remove_tree(candidate):
    if not candidate.is_dir():
        fail('Staging directory required')
    size = 0
    for directory, names, entries in os.walk(candidate, followlinks=False):
        for name in entries:
            info = (pathlib.Path(directory) / name).lstat()
            if stat.S_ISREG(info.st_mode):
                size += info.st_size
    shutil.rmtree(candidate)
    return size
def remove_archive_dir(name):
    if archive_root is None:
        return 0
    candidate = archive_root / name
    no_links(candidate)
    if not candidate.exists():
        return 0
    return remove_tree(candidate)
def prune_staging():
    for candidate in data.iterdir():
        if re.fullmatch(r'\.mailbox-backup-[0-9a-f]{32}', candidate.name) and not candidate.is_symlink() and candidate.is_dir():
            size = remove_staging(candidate)
            print('BACKUP_STALE_STAGING_REMOVED ' + candidate.name + ' ' + str(size))
    # Archive directories whose data-side staging is already gone.
    for candidate in [] if archive_root is None else archive_root.iterdir():
        if re.fullmatch(r'\.mailbox-backup-[0-9a-f]{32}', candidate.name) and not candidate.is_symlink() and candidate.is_dir():
            size = remove_archive_dir(candidate.name)
            print('BACKUP_STALE_ARCHIVE_REMOVED ' + candidate.name + ' ' + str(size))
def cleanup_partials():
    # Only directories this job creates, with only names it writes. Never a dated backup with a manifest.
    for candidate in data.iterdir():
        if re.fullmatch(r'\.mailbox-backup-[0-9a-f]{32}', candidate.name) and removable(candidate, STAGING_FILES, (*SNAPSHOT_ROOTS, 'insurance')):
            remove(candidate)
        elif re.fullmatch(r'\.rk-backup-mem-[0-9]{8}\.log', candidate.name) and regular(candidate):
            candidate.unlink()
    for candidate in [] if archive_root is None else archive_root.iterdir():
        if re.fullmatch(r'\.mailbox-backup-[0-9a-f]{32}', candidate.name) and removable(candidate, {SNAPSHOT_ARCHIVE}):
            remove(candidate)
    for candidate in backup.iterdir():
        hidden = re.fullmatch(re.escape(PUBLISH_PREFIX) + BACKUP_NAME, candidate.name)
        legacy = re.fullmatch(BACKUP_NAME, candidate.name) and not (candidate / 'manifest.json').exists() and not (candidate / 'manifest.json').is_symlink()
        if (hidden or legacy) and removable(candidate, PUBLISH_FILES):
            remove(candidate)
def validate_celld(archive):
    with tempfile.TemporaryDirectory() as tmp, sqlite3.connect(str(pathlib.Path(tmp) / 'seen.sqlite')) as seen:
        seen.execute('PRAGMA cache_size=-2048')
        seen.execute('CREATE TABLE names (name TEXT PRIMARY KEY)')
        for member in archive:
            path = pathlib.PurePosixPath(member.name)
            if path.is_absolute() or '..' in path.parts or not path.parts or path.parts[0] != 'celld' or not (member.isdir() or member.isfile()):
                fail('Unsafe celld snapshot member refused')
            require_safe_key(member.name)
            seen.execute('INSERT INTO names VALUES (?)', (member.name,))
            archive.members.clear()
def secured_member(member, destination):
    safe = tarfile.data_filter(member, destination)
    return safe.replace(mode=0o700 if safe.isdir() else 0o600)
gzip_tests = {'local-gzip-test', 'share-gzip-test'}
streams = {'pack', 'share-copy', 'share-verify'} | gzip_tests
pressure = None
checkpoint = None
if archive_args:
    no_links(data)
    check_archive_root()
no_links(data)
if operation in streams | {'snapshot-fetch', 'snapshot-verify'}:
    idle_priority()
if operation in streams and sys.argv[-1] == '--guard-publish':
    # If demand outruns the next poll, prefer losing this disposable stream
    # to losing a mail service. The adjustment expires with this subprocess.
    try:
        pathlib.Path('/proc/self/oom_score_adj').write_text('1000')
    except OSError:
        print('BACKUP_PUBLISH_OOM_BIAS_UNAVAILABLE', file=sys.stderr, flush=True)
    pressure = PublishPressure(staging_path())
    if operation == 'pack':
        pressure.previous['packPauses'] = 0
        pressure.save()
    checkpoint = pressure.checkpoint
    checkpoint()
    # cache_copy and cache_tar resolve this module's reader at call time. Keep
    # the shared reader (also embedded in the startup gate) unchanged.
    class PublishReader(CacheReader):
        def read(self, size=-1):
            checkpoint()
            return super().read(size)
    CacheReader = PublishReader
    CACHE_WINDOW = 2 * 1024 * 1024
    COPY_CHUNK = 256 * 1024
    PUBLISH_WINDOW = 8 * 1024 * 1024
if operation not in {'snapshot', 'precopy', 'arm', 'disarm', 'pack', 'cgroup', 'snapshot-verify', 'snapshot-restore', 'snapshot-restore-locked', 'prune-staging', 'cleanup-staging', 'stage', 'publish-gate', 'local-gzip-test'}:
    mounted_share()
if operation == 'pack-pauses':
    print(PublishPressure(staging_path()).previous['packPauses'])
elif operation == 'publish-gate':
    gate = PublishPressure(staging_path())
    gate.wait(sys.argv[5])
    print('BACKUP_QUIET')
elif operation in gzip_tests:
    with pathlib.Path(sys.argv[5]).open('rb') as source, subprocess.Popen(['gzip', '-t'], stdin=subprocess.PIPE) as test:
        reader = CacheReader(source)
        shutil.copyfileobj(reader, test.stdin, COPY_CHUNK)
        reader.release()
    if test.returncode != 0:
        fail('Gzip integrity check failed')
elif operation == 'preflight':
    omitted_epochs, unclear, protected, vanished, policy = live_epochs()
    trees = check_capture_space()
    if sys.argv[-1] == '--mailbox-epochs':
        trees['celld'].update(omitEpochs=bool(omitted_epochs), epochPolicy=policy, unclearMailboxes=unclear, temporaryEpochs=protected, vanishedMailboxes=vanished)
    print('BACKUP_PREFLIGHT_PASSED ' + json.dumps(trees, sort_keys=True))
elif operation == 'arm':
    target = sys.argv[5] if len(sys.argv) > 5 else 'mailbox'
    service = {'cells': 'rat-king-cells-backup.service', 'mailbox': 'rat-king-mailbox-backup.service'}[target]
    result = subprocess.run(['systemctl', '--user', 'show', service, '--property=ExecMainStartTimestampMonotonic', '--value'], capture_output=True, text=True, check=True)
    started = int(result.stdout.strip())
    ready = staging_path() / 'precopy-ready.json'
    if not regular(ready):
        fail('Missing precopy completion; mailbox left running. Retry the backup')
    completed = json.loads(ready.read_text())
    def check_stop_deadline():
        now = time.monotonic_ns() // 1000
        if started <= 0 or type(completed) is not int or completed < started or now < completed or now - completed >= ARM_SLACK_US:
            fail('Refusing late celld stop: precopy completion must be valid and below 20 minutes old; retry the backup')
        if now + STOP_RESTART_US > started + STOP_COVER_US:
            fail('Backup stop cannot finish inside its maintenance cover; mailbox left running. Retry the backup')
    check_stop_deadline()
    for unit in ['rat-king-celld.service', 'rat-king-seaweedfs.service', 'rat-king.slice']:
        print('BACKUP_STOP_MEMORY ' + unit + ' ' + json.dumps(unit_memory(unit), sort_keys=True), flush=True)
    marker = data / '.mailbox-backup-restart-required'
    with marker.open('x') as stream:
        stream.write('restart required\n')
        stream.flush()
        os.fsync(stream.fileno())
    check_stop_deadline()
    print('BACKUP_RECOVERY_ARMED')
elif operation == 'disarm':
    (data / '.mailbox-backup-restart-required').unlink(missing_ok=True)
    print('BACKUP_RECOVERY_DISARMED')
elif operation == 'prune-staging':
    prune_staging()
elif operation == 'cleanup-staging':
    remove_staging(staging_path())
    print('BACKUP_STAGING_CLEANED')
elif operation == 'stage':
    staging = data / (STAGE_PREFIX + uuid.uuid4().hex)
    staging.mkdir(mode=0o700)
    if archive_root is not None:
        try:
            archive_dir(staging).mkdir(mode=0o700)
        except BaseException:
            staging.rmdir()
            raise
    print(str(staging))
elif operation == 'precopy':
    signal.signal(signal.SIGALRM, precopy_timeout)
    budget = int(sys.argv[5])
    if budget <= 0:
        fail('Precopy budget must be positive; retry with a valid limit')
    deadline = time.monotonic() + budget
    signal.alarm(budget)
    staging = staging_path()
    omitted_epochs, unclear, protected, vanished, policy = live_epochs()
    if sys.argv[-1] == '--mailbox-epochs':
        if not omitted_epochs:
            print('BACKUP_EPOCHS_FULL reason=' + policy, file=sys.stderr, flush=True)
        print(f'BACKUP_EPOCHS_LIVE omittedEpochs={len(omitted_epochs)} unclearMailboxes={unclear} temporaryEpochs={protected} vanishedMailboxes={vanished}', flush=True)
        check_capture_space()
        payload = '\n'.join(sorted(omitted_epochs))
        write_synced(staging / 'epoch-selection.json', [payload, hashlib.sha256(payload.encode()).hexdigest()])
    record = {}
    for name in SNAPSHOT_ROOTS:
        sync_tree(data / name, staging / name, name, {}, record)
    if omitted_epochs:
        insure_epochs(staging, entry_counts(record), deadline)
    sync_staged(staging)
    write_synced(staging / 'precopy.json', record)
    write_synced(staging / 'precopy-ready.json', time.monotonic_ns() // 1000)
    signal.alarm(0)
    print('BACKUP_PRECOPY_DONE')
elif operation == 'snapshot':
    signal.signal(signal.SIGALRM, snapshot_timeout)
    signal.alarm(SNAPSHOT_BUDGET)
    inactive(store_stopped=True)
    staging = staging_path()
    timing = dict(copyNs=0, tailCheckNs=0, fsyncNs=0, copiedBytes=0,
                  changedFiles=0, updatedFiles=0, removedFiles=0, fallbackFiles=0, tailFiles=0)
    entries = {}
    started = time.monotonic_ns()
    known = load_precopy(staging)
    loaded = time.monotonic_ns()
    reserved = {}
    try:
        omitted_epochs = stopped_epochs(staging, started, reserved)
        if timing.get('fallbackEntries'):
            check_capture_space(known)
        scanned = time.monotonic_ns()
        known.update(reserved)
        children = prior_children(known)
        if timing.get('fallbackEntries'):
            check_fallback_time(timing, started)
    except EpochBudget:
        print('BACKUP_EPOCHS_BUDGET', file=sys.stderr, flush=True)
        raise
    timing.update(epochScanNs=scanned-loaded, omittedEpochs=len(omitted_epochs))
    timing.update(loadNs=loaded-started, indexNs=time.monotonic_ns()-scanned, coldCopy=not known)
    ready_ns = None
    timing['copyProfile'] = {'status': 'unavailable'}
    if known:
        try:
            ready = (staging / 'precopy-ready.json').lstat()
            if stat.S_ISREG(ready.st_mode):
                ready_ns = ready.st_mtime_ns
                timing['copyProfile'] = {'status': 'ok', 'bands': {}}
        except SnapshotTimeout:
            raise
        except Exception:
            pass
    for name in SNAPSHOT_ROOTS:
        started = time.monotonic_ns()
        prior_io = timing['copyNs'] + timing['tailCheckNs']
        entries.update(sync_tree(data / name, staging / name, name, known, children=children))
        timing[name + 'WalkCompareNs'] = time.monotonic_ns() - started - (timing['copyNs'] + timing['tailCheckNs'] - prior_io)
    started = time.monotonic_ns()
    trees = entry_counts(entries)
    timing['unchangedFiles'] = sum(tree['files'] for tree in trees.values()) - timing['changedFiles']
    if known:
        timing['removedFiles'] = timing['priorFiles'] - timing['updatedFiles'] - timing['unchangedFiles']
    timing['countNs'] = time.monotonic_ns() - started
    started = time.monotonic_ns()
    write_synced(staging / 'entries.json', entries)
    write_synced(staging / 'snapshot.json', trees)
    signal.alarm(0)
    timing['inventoryNs'] = time.monotonic_ns() - started - timing['fsyncNs']
    print('BACKUP_SNAPSHOT_CAPTURED ' + json.dumps({**trees, 'timing': timing}, sort_keys=True))
elif operation == 'cgroup':
    report = {}
    try:
        with open('/proc/self/cgroup') as stream:
            relative = next(line.split('::', 1)[1].strip() for line in stream if line.startswith('0::'))
        root = pathlib.Path('/sys/fs/cgroup') / relative.lstrip('/')
        for name in ['memory.events', 'memory.pressure', 'memory.current', 'memory.peak', 'memory.high']:
            if (root / name).is_file():
                report[name] = ' '.join((root / name).read_text().split())
        if (root / 'memory.stat').is_file():
            fields = dict(line.split(' ', 1) for line in (root / 'memory.stat').read_text().splitlines())
            report['memory.stat'] = {key: int(fields[key]) for key in ['anon', 'file', 'file_dirty', 'file_writeback'] if key in fields}
    except (OSError, StopIteration):
        report['unavailable'] = True
    print(json.dumps(report, sort_keys=True))
elif operation == 'pack':
    staging = staging_path()
    trees = json.loads((staging / 'snapshot.json').read_text())
    entries = json.loads((staging / 'entries.json').read_text())
    seal_pending(staging, entries)
    (staging / 'entries.sealed').unlink(missing_ok=True)
    write_synced(staging / 'entries.sealed', entries)
    os.replace(staging / 'entries.sealed', staging / 'entries.json')
    sync_directory(staging)
    verify_snapshot(staging, entries, trees)
    target = archive_file(staging)
    h = hashlib.sha256()
    with target.open('xb') as raw:
        writer = CacheWriter(raw, window=CACHE_WINDOW, digest=h)
        with gzip.GzipFile(filename='', fileobj=writer, mode='wb', compresslevel=1, mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode='w|', format=tarfile.PAX_FORMAT) as archive:
                for name in SNAPSHOT_ROOTS:
                    add_tree(archive, staging / name, name)
        writer.sync()
    os.chmod(target, 0o600)
    size = target.stat().st_size
    snapshot_members(target, trees, entries)
    write_synced(staging / 'archive.json', {'bytes': size, 'sha256': h.hexdigest(), 'trees': trees})
    print(str(size))
elif operation == 'share-open':
    stamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S.%fZ')
    pending = backup / (PUBLISH_PREFIX + stamp + '-' + uuid.uuid4().hex)
    pending.mkdir(mode=0o700)
    print(pending.name)
elif operation == 'share-copy':
    staging, pending = staging_path(), publication_path(sys.argv[5])
    record = archive_record(staging)
    with archive_file(staging).open('rb') as src, (pending / SNAPSHOT_ARCHIVE).open('xb') as dst:
        copied = cache_copy(src, dst, window=PUBLISH_WINDOW)
    if copied != record['sha256']:
        fail('Published stream checksum mismatch')
    print('BACKUP_SHARE_COPIED')
elif operation == 'share-manifest':
    staging, pending = staging_path(), publication_path(sys.argv[5])
    record = archive_record(staging)
    manifest = {'format': 4, 'createdAt': pending.name[len(PUBLISH_PREFIX):].split('-')[0], 'version': sys.argv[6], 'commit': sys.argv[7], 'sha256': {SNAPSHOT_ARCHIVE: record['sha256']}, 'bytes': {SNAPSHOT_ARCHIVE: record['bytes']}, 'trees': record['trees']}
    if len(sys.argv) > 8:
        manifest['publishGate'] = json.loads(sys.argv[8])
    write_synced(pending / 'manifest.pending', manifest)
    (pending / 'manifest.pending').rename(pending / 'manifest.json')
    sync_directory(pending)
    print('BACKUP_SHARE_MANIFEST')
elif operation == 'share-commit':
    pending = publication_path(sys.argv[4])
    target = backup / pending.name[len(PUBLISH_PREFIX):]
    if target.exists() or target.is_symlink():
        fail('Refusing occupied publication name')
    pending.rename(target)
    sync_directory(backup)
    print(target.name)
elif operation in ['share-verify', 'cleanup']:
    staging = staging_path()
    source = backup / sys.argv[5]
    if pathlib.PurePosixPath(sys.argv[5]).name != sys.argv[5] or not complete_backup(source, snapshot_backup):
        fail('Published backup is not complete')
    record, manifest = archive_record(staging), archive_manifest(source)
    if manifest['sha256'][SNAPSHOT_ARCHIVE] != record['sha256'] or manifest['bytes'][SNAPSHOT_ARCHIVE] != record['bytes']:
        fail('Published manifest does not match the local archive')
    if operation == 'share-verify':
        # A real read back over the share, not the write-stream hash.
        if (source / SNAPSHOT_ARCHIVE).stat().st_size != record['bytes'] or digest(source / SNAPSHOT_ARCHIVE) != record['sha256']:
            fail('Published archive readback mismatch')
        print('BACKUP_SHARE_VERIFIED')
    else:
        cleanup_partials()
        print('BACKUP_CLEANED')
elif operation == 'retention':
    retention_run(backup, sys.argv[4])
elif operation == 'snapshot-fetch':
    ${readerSlot}

    def reader_shape(path):
        return snapshot_backup(path) or (snapshot_reader is not None and snapshot_reader['tree_snapshot_shape'](path))

    def list_candidates():
        return sorted([path for path in backup.iterdir() if complete_backup(path, reader_shape)], reverse=True)

    candidates = snapshot_reader['retry_snapshot_read'](list_candidates) if snapshot_reader is not None else list_candidates()
    if len(sys.argv) > 4:
        candidates = [path for path in candidates if path.name == sys.argv[4]]
    if not candidates:
        fail('No complete snapshot backup')
    source = candidates[0]
    no_links(source)
    manifest = (snapshot_reader['snapshot_manifest'] if snapshot_reader is not None else archive_manifest)(source)
    local = data / ('.mailbox-restore-' + uuid.uuid4().hex)
    local.mkdir(mode=0o700)
    try:
        if manifest['format'] == 5:
            required = sum(tree['bytes'] for tree in manifest['trees'].values())

            if shutil.disk_usage(data).free < int(required * 1.2 + 1024**3):
                fail('Insufficient local restore space')

            snapshot_reader['copy_tree_snapshot'](source, local, manifest)
            sync_staged(local)
        else:
            if not regular(source / SNAPSHOT_ARCHIVE) or (source / SNAPSHOT_ARCHIVE).stat().st_size != manifest['bytes'][SNAPSHOT_ARCHIVE]:
                fail('Invalid restore archive')

            with (source / SNAPSHOT_ARCHIVE).open('rb') as src, (local / SNAPSHOT_ARCHIVE).open('xb') as dst:
                if cache_copy(src, dst) != manifest['sha256'][SNAPSHOT_ARCHIVE]:
                    fail('Restore checksum mismatch')

            snapshot_members(local / SNAPSHOT_ARCHIVE, manifest['trees'])

        write_synced(local / 'manifest.json', manifest)
    except BaseException as original:
        discard_restore_stage(local, original)
        raise

    print(str(local) + ' ' + source.name)
elif operation == 'snapshot-verify':
    ${readerSlot}

    local = private_restore_stage()

    manifest = (snapshot_reader['snapshot_manifest'] if snapshot_reader is not None else archive_manifest)(local)

    if manifest['format'] == 5:
        try:
            marker = local / '.verified'
            marker.unlink(missing_ok=True)
            snapshot_reader['copy_tree_snapshot'](local, None, manifest)
            write_synced(marker, manifest['sha256']['entries.json'])
        except BaseException as original:
            discard_restore_stage(local, original)
            raise

elif operation == 'snapshot-restore-locked':
    sys.exit(restore_with_backup_lock(pathlib.Path(sys.argv[4]), sys.argv[5:]))
elif operation == 'snapshot-restore':
    ${readerSlot}

    aside = data / ('.mailbox-restore-aside-' + datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ') + '-' + uuid.uuid4().hex)

    try:
        local = private_restore_stage()
        inactive(restoring=True, store_stopped=True)
        manifest = (snapshot_reader['snapshot_manifest'] if snapshot_reader is not None else archive_manifest)(local)

        if manifest['format'] == 5:
            marker = local / '.verified'

            if not regular(marker) or json.loads(marker.read_text()) != manifest['sha256']['entries.json']:
                fail('Missing private restore verification')

            marker.unlink()

            for name in SNAPSHOT_ROOTS:
                if not stat.S_ISDIR((local / name).lstat().st_mode) or (data / name).is_symlink():
                    fail('Invalid restore data directory')
        elif digest(local / SNAPSHOT_ARCHIVE) != manifest['sha256'][SNAPSHOT_ARCHIVE]:
            fail('Restore checksum mismatch')

        aside.mkdir(mode=0o700)
    except BaseException:
        print('BACKUP_SNAPSHOT_UNCHANGED', flush=True)
        raise

    if manifest['format'] == 5:
        moved = []
        installed = []
        try:
            for name in SNAPSHOT_ROOTS:
                if (data / name).exists():
                    (data / name).rename(aside / name)
                    moved.append(name)

                (local / name).rename(data / name)
                installed.append(name)

            for name in SNAPSHOT_ROOTS:
                if tree_stats(data / name) != manifest['trees'][name]:
                    fail('Restored data does not match the snapshot manifest')

            sync_directory(data)
        except BaseException as original:
            rollback_ok = True

            for source, target in [(data / name, local / name) for name in reversed(installed)] + [(aside / name, data / name) for name in reversed(moved)]:
                try:
                    source.rename(target)
                except OSError as rollback_error:
                    rollback_ok = False
                    original.add_note('Snapshot rollback rename failed: ' + str(rollback_error))

            try:
                if not any(aside.iterdir()):
                    aside.rmdir()
            except OSError as cleanup_error:
                original.add_note('Snapshot rollback cleanup failed: ' + str(cleanup_error))

            if not rollback_ok:
                print('BACKUP_SNAPSHOT_ROLLBACK_FAILED ' + str(aside), flush=True)
            else:
                if installed or moved:
                    discard_restore_stage(local, original)

                print('BACKUP_SNAPSHOT_ROLLED_BACK' if installed or moved else 'BACKUP_SNAPSHOT_UNCHANGED', flush=True)

            raise

        finish_restore(local, aside, 'entries.json')
        sys.exit(0)

    moved = []
    extracting = False
    try:
        for name in SNAPSHOT_ROOTS:
            if (data / name).is_symlink():
                fail('Symlink data directory refused')
            if (data / name).exists():
                (data / name).rename(aside / name)
                moved.append(name)
        extracting = True
        with cache_tar(local / SNAPSHOT_ARCHIVE) as archive:
            for member in archive:
                if pathlib.PurePosixPath(member.name).parts[0] not in SNAPSHOT_ROOTS:
                    fail('Unsafe snapshot member refused')
                archive.extract(member, data, filter=secured_member)
                archive.members.clear()
        for name in SNAPSHOT_ROOTS:
            # Never rely on the operator's umask.
            os.chmod(data / name, 0o700)
            if tree_stats(data / name) != manifest['trees'][name]:
                fail('Restored data does not match the snapshot manifest')
    except BaseException as original:
        if not extracting and not moved:
            try:
                aside.rmdir()
            except OSError as cleanup_error:
                original.add_note('Snapshot aside cleanup failed: ' + str(cleanup_error))

            print('BACKUP_SNAPSHOT_UNCHANGED', flush=True)
            raise

        try:
            if extracting:
                for name in SNAPSHOT_ROOTS:
                    if (data / name).exists() and not (data / name).is_symlink():
                        (data / name).rename(aside / ('partial-' + name))

            for name in moved:
                (aside / name).rename(data / name)
        except OSError as rollback_error:
            original.add_note('Snapshot rollback rename failed: ' + str(rollback_error))
            print('BACKUP_SNAPSHOT_ROLLBACK_FAILED ' + str(aside), flush=True)
        else:
            discard_restore_stage(local, original)
            print('BACKUP_SNAPSHOT_ROLLED_BACK', flush=True)

        raise
    finish_restore(local, aside, SNAPSHOT_ARCHIVE)
elif operation in ['restore-preflight', 'restore']:
    if operation == 'restore-preflight':
        inactive(restoring=True, store_stopped=True)
        if data.exists() and any(data.iterdir()):
            fail('Restore requires a fresh empty data root; existing data is preserved')
    else:
        inactive(restoring=True)
        if not (data / 'celld').is_dir() or (data / 'celld').stat().st_mode & 0o777 != 0o700:
            fail('Restore requires the resource-owned celld directory at mode 0700')
        if any((data / 'celld').iterdir()):
            fail('Restore refuses an occupied celld directory')
        if any(path.name not in {'celld', 'seaweedfs'} for path in data.iterdir()):
            fail('Restore refuses undeclared data-root children')
    newest = sorted([path for path in backup.iterdir() if complete_backup(path)], reverse=True)
    if newest and not legacy_backup(newest[0]):
        fail('Newest backup is a filesystem snapshot; use restore-snapshot')
    candidates = sorted([path for path in backup.iterdir() if complete_backup(path, legacy_backup)], reverse=True)
    if not candidates:
        fail('No complete backup')
    if operation == 'restore':
        selected = sys.argv[4]
        if pathlib.PurePosixPath(selected).name != selected or selected in {'.', '..'}:
            fail('Invalid backup selection')
        source = backup / selected
        if source not in candidates:
            fail('Selected backup is not complete')
    else:
        source = candidates[0]
    no_links(source)
    manifest_path = source / 'manifest.json'
    if manifest_path.is_symlink() or manifest_path.stat().st_size > 16384:
        fail('Invalid backup manifest')
    manifest = json.loads(manifest_path.read_text())
    objects_name, celld_name = ('objects.tar', 'celld.tar') if manifest.get('format') == 2 else ('objects.tar.gz', 'celld.tar.gz')
    if manifest.get('format') not in {2, 3} or set(manifest.get('sha256', {})) != {objects_name, celld_name}:
        fail('Unsupported backup manifest')
    for name in [objects_name, celld_name]:
        archive_path = source / name
        if archive_path.is_symlink() or digest(archive_path) != manifest['sha256'][name]:
            fail('Restore checksum mismatch')
    with cache_tar(source / objects_name) as archive:
        validate_export(archive)
    with cache_tar(source / celld_name) as archive:
        validate_celld(archive)
    if operation == 'restore-preflight':
        print(source.name)
        sys.exit(0)
    no_links(data / 'celld')
    with cache_tar(source / celld_name) as archive:
        for member in archive:
            archive.extract(member, data, filter=secured_member)
            archive.members.clear()
    os.chmod(data / 'celld', 0o700)
    if (data / 'celld').stat().st_mode & 0o777 != 0o700:
        fail('Restored celld directory mode assertion failed')
    target = data / '.mailbox-restore-objects.tar'
    with (source / objects_name).open('rb') as src, target.open('xb') as dst:
        cache_copy(src, dst)
    os.chmod(target, 0o600)
    print('BACKUP_RESTORED ' + source.name)
else:
    fail('Unknown backup action')
if pressure is not None:
    pressure.save()
`;

export const portableBackupScript = Effect.gen(function* loadPortableBackup() {
  const fs = yield* FileSystem.FileSystem;

  const source = yield* fs.readFileString(backupFormatPath);

  return backupScript.replaceAll(
    readerSlot,
    () =>
      `snapshot_reader = {}; exec(${JSON.stringify(source)}, snapshot_reader)`
  );
});
