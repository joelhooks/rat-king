import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";

import { portableBackupScript } from "../../../stacks/nest/backup-script.ts";
import { localExec } from "../src/local-exec.ts";

const fixture = String.raw`
import base64, contextlib, errno, hashlib, io, json, os, pathlib, runpy, subprocess, sys, tempfile, time
script, drill_path, payload, fault = sys.argv[1:]
payload = base64.b64decode(payload)
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp).resolve()
    data, backup, isolated = (root / name for name in ('mailbox', 'share', 'drill'))
    for path in (data, backup, isolated):
        path.mkdir()

    source = backup / ('20260101T000000.000000Z-' + 'a'*32)
    files = {'celld/Mailbox:fixture/e1/db.sqlite': payload, 'seaweedfs/3.dat': b'weed'}
    trees = {name: dict(bytes=0, files=0, directories=0) for name in ('celld', 'seaweedfs')}
    entries = {name: None for name in trees}
    for key, contents in files.items():
        path = source / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(contents)
        entries[key] = [len(contents), hashlib.sha256(contents).hexdigest()]
        relative = pathlib.PurePosixPath(key)
        tree = trees[relative.parts[0]]
        tree['files'] += 1
        tree['bytes'] += len(contents)
        for parent in relative.parents:
            if len(parent.parts) > 1 and parent.as_posix() not in entries:
                entries[parent.as_posix()] = None
                tree['directories'] += 1

    if fault == 'missing-inventory-entry':
        del entries['seaweedfs/3.dat']

    if fault == 'unsafe-inventory-entry':
        entries['celld/../escape'] = None

    inventory = json.dumps(entries).encode()
    (source / 'entries.json').write_bytes(inventory)
    (source / 'manifest.json').write_text(json.dumps(dict(format=5, trees=trees,
        bytes={'entries.json': len(inventory)}, sha256={'entries.json': hashlib.sha256(inventory).hexdigest()})))
    if fault == 'duplicate-manifest-key':
        path = source / 'manifest.json'
        path.write_text('{"format": 5, ' + path.read_text()[1:])

    if fault == 'changed-content':
        (source / 'seaweedfs/3.dat').write_bytes(b'WEED')

    if fault == 'linked-file':
        outside = root / 'outside'
        outside.write_bytes(payload)
        path = source / 'celld/Mailbox:fixture/e1/db.sqlite'
        path.unlink()
        path.symlink_to(outside)

    if fault == 'extra-file':
        (source / 'seaweedfs/extra').touch()

    for name in trees:
        (data / name).mkdir()
        (data / name / 'old').write_bytes(b'old')

    drill = runpy.run_path(drill_path)
    assert drill['select_archive'](backup) == source

    def command(argv, **kwargs):
        if argv[0] == 'ionice':
            return subprocess.CompletedProcess(argv, 0, '', '')
        if argv[0] == 'findmnt':
            return subprocess.CompletedProcess(argv, 0, str(backup) + '\n', '')
        return subprocess.CompletedProcess(argv, 0, 'ActiveState=inactive\nResult=success\n', '')

    subprocess.run = command

    statuses = []

    def run(action, *args):
        sys.argv = ['backup', action, str(data), str(backup), *args]
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            try:
                exec(script, {})
            except SystemExit as stopped:
                if stopped.code:
                    raise
            finally:
                statuses[:] = out.getvalue().splitlines()
        return out.getvalue().strip()

    original_open = os.open
    attempts = []
    delays = []

    def open_file(path, *args, **kwargs):
        if path == source / 'seaweedfs/3.dat':
            attempts.append(path)
            if fault == 'persistent-eio' or (fault == 'transient-eio' and len(attempts) <= 2):
                raise OSError(errno.EIO, 'fixture CIFS read error')
        return original_open(path, *args, **kwargs)

    if fault in ('transient-eio', 'persistent-eio'):
        os.open = open_file
        time.sleep = delays.append

    if fault == 'metadata-eio':
        lstat, iterdir = pathlib.Path.lstat, pathlib.Path.iterdir
        errors = {key: 0 for key in ('shape', 'listing', 'stat', 'inventory')}

        def once(key):
            errors[key] += 1
            if errors[key] == 1:
                raise OSError(errno.EIO, 'fixture metadata error')

        def stat_path(path, *args, **kwargs):
            if path == source / 'entries.json':
                once('shape')
            if path == source / 'seaweedfs/3.dat':
                once('stat')
            return lstat(path, *args, **kwargs)

        def list_path(path):
            if path == source / 'seaweedfs':
                once('listing')
            yield from iterdir(path)

        def open_index(path, *args, **kwargs):
            if path == source / 'entries.json':
                once('inventory')
            return original_open(path, *args, **kwargs)

        pathlib.Path.lstat, pathlib.Path.iterdir, os.open = stat_path, list_path, open_index
        time.sleep = delays.append

    if fault == 'insufficient-headroom':
        import shutil
        real_disk_usage = shutil.disk_usage
        free = sum(tree['bytes'] for tree in trees.values())
        shutil.disk_usage = lambda path: type('Usage', (), {'free': free})()
        try:
            run('snapshot-fetch')
        except RuntimeError as exc:
            assert 'Insufficient local restore space' in str(exc)
        else:
            raise AssertionError('Restore used the last remaining bytes')
        finally:
            shutil.disk_usage = real_disk_usage
        assert not list(data.glob('.mailbox-restore-*'))
        print('FORMAT_5_READER_PROVED')
        sys.exit(0)

    if fault in ('none', 'transient-eio', 'metadata-eio', 'staged-corruption', 'swap-failure', 'rollback-failure', 'installed-counts-mismatch'):
        proof = drill['restore_archive'](source, isolated)
        if fault == 'metadata-eio':
            assert all(n >= 2 for n in errors.values()) and delays == [1] * 4
            for key in errors:
                errors[key] = 0
            delays.clear()

        if fault == 'transient-eio':
            assert len(attempts) == 3 and delays == [1, 4]
            attempts.clear()
            delays.clear()

        assert proof['inventories'] == trees and proof['sha256'] == hashlib.sha256(inventory).hexdigest()
        temp, selected = run('snapshot-fetch').split()
        if fault == 'metadata-eio':
            assert all(n >= 2 for n in errors.values()) and delays == [1] * 4

        if fault == 'transient-eio':
            assert len(attempts) == 3 and delays == [1, 4]

        assert selected == source.name

        if fault == 'staged-corruption':
            (pathlib.Path(temp) / 'seaweedfs/3.dat').write_bytes(b'WEED')
            try:
                run('snapshot-verify', temp)
            except RuntimeError as exc:
                assert 'checksum' in str(exc)
            else:
                raise AssertionError('Corrupted staged payload verified')
            assert all((data / name / 'old').read_bytes() == b'old' for name in trees)
            assert not pathlib.Path(temp).exists()
            print('FORMAT_5_READER_PROVED')
            sys.exit(0)

        run('snapshot-verify', temp)
        if fault == 'installed-counts-mismatch':
            (pathlib.Path(temp) / 'seaweedfs/3.dat').write_bytes(b'changed size')
            try:
                run('snapshot-restore', temp)
            except RuntimeError as exc:
                assert 'does not match the snapshot manifest' in str(exc)
            else:
                raise AssertionError('Wrong installed counts were accepted')
            assert statuses == ['BACKUP_SNAPSHOT_ROLLED_BACK']
            assert all((data / name / 'old').read_bytes() == b'old' for name in trees)
            assert not pathlib.Path(temp).exists()
            print('FORMAT_5_READER_PROVED')
            sys.exit(0)

        if fault in ('swap-failure', 'rollback-failure'):
            rename = pathlib.Path.rename
            original = OSError(errno.EIO, 'injected second install failure')

            def refuse_second_install(path, target):
                if path == pathlib.Path(temp) / 'celld':
                    raise original
                if fault == 'rollback-failure' and path.parent.name.startswith('.mailbox-restore-aside-'):
                    raise OSError(errno.EIO, 'injected rollback failure')
                return rename(path, target)

            pathlib.Path.rename = refuse_second_install
            try:
                run('snapshot-restore', temp)
            except OSError as exc:
                assert exc is original
            else:
                raise AssertionError('Failed rename reported success')
            finally:
                pathlib.Path.rename = rename

            if fault == 'rollback-failure':
                aside, = data.glob('.mailbox-restore-aside-*')
                assert statuses == ['BACKUP_SNAPSHOT_ROLLBACK_FAILED ' + str(aside)]
                assert pathlib.Path(temp).exists() and all((aside / name / 'old').read_bytes() == b'old' for name in trees)
            else:
                assert statuses == ['BACKUP_SNAPSHOT_ROLLED_BACK']
                assert not list(data.glob('.mailbox-restore-aside-*'))
                assert all((data / name / 'old').read_bytes() == b'old' for name in trees)
                assert not pathlib.Path(temp).exists()
            print('FORMAT_5_READER_PROVED')
            sys.exit(0)

        aside = data / run('snapshot-restore', temp).split()[-1]
        for key, wanted in files.items():
            for target in (data, isolated):
                assert (target / key).read_bytes() == wanted
                assert (target / key).stat().st_mode & 0o777 == 0o600
        assert all((aside / name / 'old').read_bytes() == b'old' for name in trees)
    else:
        for action in (lambda: drill['restore_archive'](source, isolated), lambda: run('snapshot-fetch')):
            try:
                action()
            except OSError as exc:
                assert fault == 'persistent-eio' and exc.errno == errno.EIO
                assert len(attempts) == 3 and delays == [1, 4]
                attempts.clear()
                delays.clear()
            except RuntimeError as exc:
                assert fault != 'persistent-eio' and 'snapshot' in str(exc).lower()
            else:
                raise AssertionError('Invalid tree accepted')
        assert all((data / name / 'old').read_bytes() == b'old' for name in trees)
        assert not list(data.glob('.mailbox-restore-*'))

    print('FORMAT_5_READER_PROVED')
`;

it.effect.each([
  "none",
  "missing-inventory-entry",
  "unsafe-inventory-entry",
  "changed-content",
  "linked-file",
  "extra-file",
  "transient-eio",
  "persistent-eio",
  "metadata-eio",
  "staged-corruption",
  "swap-failure",
  "rollback-failure",
  "installed-counts-mismatch",
  "insufficient-headroom",
  "duplicate-manifest-key",
])("format 5 reader: %s", (fault) =>
  Effect.gen(function* verifyReader() {
    const shell = yield* localExec;

    const result = yield* shell.exec([
      "python3",
      "-c",
      fixture,
      yield* portableBackupScript,
      new URL("../../../stacks/nest/restore-drill.py", import.meta.url)
        .pathname,
      Buffer.from("sqlite fixture").toString("base64"),
      fault,
    ]);

    expect(result.code, result.stdout).toBe(0);
    expect(result.stdout.trim()).toBe("FORMAT_5_READER_PROVED");
  }).pipe(Effect.provide(NodeServices.layer))
);

it.effect(
  "the portable reader transport probe exits without accessing the data or backup paths",
  () =>
    Effect.gen(function* probeReader() {
      const shell = yield* localExec;

      const result = yield* shell.exec([
        "python3",
        "-c",
        yield* portableBackupScript,
        "snapshot-reader-probe",
        "/nonexistent/restore-data",
        "/nonexistent/restore-backup",
      ]);

      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe("SNAPSHOT_READER_TRANSPORT_OK");
    }).pipe(Effect.provide(NodeServices.layer))
);
