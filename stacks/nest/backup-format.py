import contextlib
import errno
import hashlib
import json
import os
import pathlib
import re
import stat
import time

SNAPSHOT_ROOTS = ('seaweedfs', 'celld')
SNAPSHOT_ARCHIVE = 'mailbox.tar.gz'
SNAPSHOT_INVENTORY = 'entries.json'


def snapshot_require(condition, reason):
    if not condition:
        raise RuntimeError(reason)


def regular_snapshot_file(path):
    return stat.S_ISREG(path.lstat().st_mode)


def snapshot_manifest(source):
    path = source / 'manifest.json'
    def read():
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
            info = os.fstat(stream.fileno())
            snapshot_require(stat.S_ISREG(info.st_mode) and info.st_size <= 16384, 'Invalid backup manifest')
            return stream.read(16385)

    raw = retry_snapshot_read(read)

    snapshot_require(len(raw) <= 16384, 'Invalid backup manifest')

    manifest = json.loads(raw, object_pairs_hook=unique_records)
    snapshot_require(isinstance(manifest, dict) and type(manifest.get('format')) is int, 'Unsupported backup manifest')
    payload = {4: SNAPSHOT_ARCHIVE, 5: SNAPSHOT_INVENTORY}.get(manifest['format'])
    snapshot_require(payload is not None, 'Unsupported backup manifest')
    sizes, hashes, trees = (manifest.get(k) for k in ('bytes', 'sha256', 'trees'))
    snapshot_require(isinstance(sizes, dict) and set(sizes) == {payload}
                     and type(sizes[payload]) is int and sizes[payload] > 0, 'Invalid snapshot payload size')
    snapshot_require(isinstance(hashes, dict) and set(hashes) == {payload} and isinstance(hashes[payload], str)
                     and re.fullmatch('[0-9a-f]{64}', hashes[payload]), 'Invalid snapshot payload digest')
    snapshot_require(isinstance(trees, dict) and set(trees) == set(SNAPSHOT_ROOTS), 'Invalid snapshot tree inventory')
    for tree in trees.values():
        snapshot_require(isinstance(tree, dict) and set(tree) == {'bytes', 'files', 'directories'}
                         and all(type(n) is int and n >= 0 for n in tree.values()), 'Invalid snapshot tree inventory')
    return manifest


def tree_snapshot_shape(source):
    def shape():
        try:
            return (regular_snapshot_file(source / SNAPSHOT_INVENTORY)
                    and all(stat.S_ISDIR((source / name).lstat().st_mode) for name in SNAPSHOT_ROOTS))
        except FileNotFoundError:
            return False

    return retry_snapshot_read(shape)


def unique_records(pairs):
    result = {}
    for name, record in pairs:
        snapshot_require(name not in result, 'Duplicate snapshot JSON key')
        result[name] = record
    return result


def retry_snapshot_read(read):
    delays = (1, 4)
    for attempt in range(len(delays) + 1):
        try:
            return read()
        except OSError as error:
            if error.errno != errno.EIO or attempt == len(delays):
                raise

            time.sleep(delays[attempt])


def copy_snapshot_file(src, dst, size, digest):
    writer_context = (os.fdopen(os.open(dst, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb')
                      if dst is not None else contextlib.nullcontext())

    with writer_context as writer:
        def read():
            if writer is not None:
                writer.seek(0)
                writer.truncate(0)
            h = hashlib.sha256()
            copied = 0
            with os.fdopen(os.open(src, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as reader:
                info = os.fstat(reader.fileno())
                snapshot_require(stat.S_ISREG(info.st_mode) and info.st_size == size, 'Snapshot file size/type mismatch')
                while chunk := reader.read(1024 * 1024):
                    copied += len(chunk)
                    snapshot_require(copied <= size, 'Snapshot file exceeds inventory')
                    h.update(chunk)
                    if writer is not None:
                        if chunk.strip(b'\0'):
                            writer.write(chunk)
                        else:
                            writer.seek(len(chunk), os.SEEK_CUR)

            if writer is not None:
                writer.truncate()
            snapshot_require(copied == size and h.hexdigest() == digest, 'Snapshot file checksum/size mismatch')

        retry_snapshot_read(read)


def copy_tree_snapshot(source, target, manifest):
    snapshot_require(tree_snapshot_shape(source), 'Incomplete tree snapshot')
    snapshot_require(retry_snapshot_read(lambda: {p.name for p in source.iterdir()}) == {'manifest.json', SNAPSHOT_INVENTORY, *SNAPSHOT_ROOTS},
                     'Unexpected snapshot publication entry')
    inventory_path = source / SNAPSHOT_INVENTORY
    expected_size = manifest['bytes'][SNAPSHOT_INVENTORY]
    expected = manifest['sha256'][SNAPSHOT_INVENTORY]
    def read_inventory():
        with os.fdopen(os.open(inventory_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as index:
            info = os.fstat(index.fileno())
            snapshot_require(stat.S_ISREG(info.st_mode) and info.st_size == expected_size, 'Invalid snapshot inventory file')
            return index.read(expected_size + 1)

    inventory = retry_snapshot_read(read_inventory)

    snapshot_require(len(inventory) == expected_size and hashlib.sha256(inventory).hexdigest() == expected,
                     'Snapshot inventory checksum/size mismatch')
    entries = json.loads(inventory, object_pairs_hook=unique_records)
    snapshot_require(isinstance(entries, dict), 'Invalid snapshot inventory')
    counts = {name: dict(bytes=0, files=0, directories=0) for name in SNAPSHOT_ROOTS}

    def copy_entry(src, dst, key, tree, root=False):
        snapshot_require(key in entries, 'Unexpected snapshot entry')
        record = entries.pop(key)
        mode = retry_snapshot_read(src.lstat).st_mode
        if record is None:
            snapshot_require(stat.S_ISDIR(mode), 'Unsafe or mismatched snapshot directory')
            if dst is not None:
                dst.mkdir(mode=0o700)
            if not root:
                tree['directories'] += 1
            for child in retry_snapshot_read(lambda: list(src.iterdir())):
                copy_entry(child, dst / child.name if dst is not None else None, key + '/' + child.name, tree)
            return
        snapshot_require(not root and stat.S_ISREG(mode) and isinstance(record, list) and len(record) == 2
                         and type(record[0]) is int and record[0] >= 0 and isinstance(record[1], str)
                         and re.fullmatch('[0-9a-f]{64}', record[1]), 'Unsafe or mismatched snapshot file')
        size, digest = record
        copy_snapshot_file(src, dst, size, digest)
        tree['bytes'] += size
        tree['files'] += 1

    for name in SNAPSHOT_ROOTS:
        copy_entry(source / name, target / name if target is not None else None, name, counts[name], root=True)

    snapshot_require(not entries and counts == manifest['trees'], 'Snapshot inventories mismatch')

    if target is not None:
        with (target / SNAPSHOT_INVENTORY).open('xb') as index:
            index.write(inventory)

    return expected, counts
