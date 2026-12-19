import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { expect } from "vitest";

import { parseBackupArguments } from "../../../stacks/nest/backup-runner.ts";
import { backupScript } from "../../../stacks/nest/backup-script.ts";
import { backupArguments } from "../../../stacks/nest/backup-units.ts";
import { localExec } from "../src/local-exec.ts";

const separateMount = String.raw`
def separate_mount(path):
    import os, pathlib
    real_stat = os.stat
    def device(candidate, *args, **kwargs):
        info = real_stat(candidate, *args, **kwargs)
        if pathlib.Path(candidate) == path:
            values = list(info); values[2] = info.st_dev + 1
            return os.stat_result(values)
        return info
    os.stat = device
    os.path.ismount = lambda candidate: pathlib.Path(candidate) == path
`;

const preflightFixture = String.raw`
# Model: with no archive root the data disk keeps the 3x rule. With one, the data disk holds the
# sparse copy and its records and the archive root holds the gzip archive: each side needs the
# logical bytes plus 4 KiB per entry plus a 5% growth reserve (1 GiB floor).
import contextlib, io, os, pathlib, shutil, subprocess, sys, tempfile
script, mode = sys.argv[1], sys.argv[2]
celld_bytes, weed_bytes, files, data_delta, archive_delta = map(int, sys.argv[3:8])
GIB = 1024 ** 3
${separateMount}
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp).resolve()
    data, archive, share = root / 'data', root / 'archive', root / 'share'
    for path in [data, archive, share]: path.mkdir()
    subprocess.run = lambda argv, **kwargs: subprocess.CompletedProcess(argv, 0, str(share) + '\n', '')
    for name in ['celld', 'seaweedfs']:
        (data / name).mkdir()
    for index in range(files):
        (data / 'celld' / ('f' + str(index))).write_bytes(b'')
    with (data / 'celld' / 'big').open('wb') as stream: stream.truncate(celld_bytes)
    with (data / 'seaweedfs' / 'vol.dat').open('wb') as stream: stream.truncate(weed_bytes)
    size = celld_bytes + weed_bytes
    entries = files + 2
    if mode == 'unset':
        needs = {data: 3 * size}
    else:
        side = size + 4096 * entries + max(GIB, size // 20)
        needs = {data: side, archive: side}
    free = {data: max(0, needs[data] + data_delta), archive: max(0, needs.get(archive, 0) + archive_delta)}
    measured = []
    def usage(path):
        measured.append(pathlib.Path(path))
        available = free[pathlib.Path(path)]
        return shutil._ntuple_diskusage(available, 0, available)
    shutil.disk_usage = usage
    if mode == 'separate':
        separate_mount(archive)
    sys.argv = ['backup', 'preflight', str(data), str(share)] + ([] if mode == 'unset' else ['--archive-root=' + str(archive)])
    fits = all(free[path] >= need for path, need in needs.items())
    try:
        with contextlib.redirect_stdout(io.StringIO()) as output: exec(script, {})
    except RuntimeError as error:
        assert not fits, (str(error), free, needs)
        assert str(error).startswith('Not enough local space for a staging snapshot: '), str(error)
    else:
        assert fits, (free, needs)
        assert output.getvalue().startswith('BACKUP_PREFLIGHT_PASSED '), output.getvalue()
    assert measured == list(needs)[:len(measured)] and measured, measured
    print('PREFLIGHT_SPACE_PASSED')
`;

const bounded = (maximum: number) =>
  Arbitrary.schema(
    Schema.Int.check(Schema.isBetween({ maximum, minimum: -maximum }))
  );

const bytes = Arbitrary.schema(
  Schema.Int.check(Schema.isBetween({ maximum: 2 ** 40, minimum: 0 }))
);

it.effect.prop(
  "preflight requires 3x on the data disk alone, or one side each on the data disk and the archive root",
  {
    archiveDelta: bounded(2),
    celld: bytes,
    dataDelta: bounded(2),
    files: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 40, minimum: 0 }))
    ),
    mode: Arbitrary.schema(Schema.Literals(["unset", "separate"])),
    weed: bytes,
  },
  ({ archiveDelta, celld, dataDelta, files, mode, weed }) =>
    Effect.gen(function* preflightSpace() {
      const result = yield* (yield* localExec).exec([
        "python3",
        "-c",
        preflightFixture,
        backupScript,
        mode,
        String(celld),
        String(weed),
        String(files),
        String(dataDelta),
        String(archiveDelta),
      ]);

      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe("PREFLIGHT_SPACE_PASSED");
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 40 } }
);

const routingFixture = String.raw`
# The staging tree stays on the data root: every operation that takes a staging directory refuses
# one under the archive root, with or without an archive root configured.
import contextlib, io, pathlib, subprocess, sys, tempfile, time
script, operation, configured, placed = sys.argv[1:5]
${separateMount}
class Reached(Exception): pass
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp).resolve()
    data, archive, share = root / 'data', root / 'archive', root / 'share'
    for path in [data, archive, share]: path.mkdir()
    for name in ['celld', 'seaweedfs']: (data / name).mkdir()
    separate_mount(archive)
    staging = (archive if placed == 'archive' else data) / ('.mailbox-backup-' + 'a' * 32)
    staging.mkdir()
    def command(argv, **kwargs):
        if argv[0] == 'findmnt':
            return subprocess.CompletedProcess(argv, 0, str(share) + '\n', '')
        if '--property=ActiveState,Result' in argv:
            return subprocess.CompletedProcess(argv, 0, 'ActiveState=inactive\nResult=success\n', '')
        return subprocess.CompletedProcess(argv, 0, '0\n', '')
    subprocess.run = command
    def stop(*args): raise Reached()
    time.sleep = stop
    extra = {'precopy': ['60'], 'publish-gate': [''], 'share-copy': ['.mailbox-publish-x'], 'share-manifest': ['.mailbox-publish-x', 'v', 'c'], 'share-verify': ['x'], 'cleanup': ['x'], 'arm': ['mailbox'], 'local-gzip-test': [str(staging / 'mailbox.tar.gz'), '--guard-publish']}.get(operation, [])
    flag = [] if configured == 'none' else ['--archive-root=' + str(archive)]
    sys.argv = ['backup', operation, str(data), str(share), str(staging), *extra, *flag]
    try:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()): exec(script, {})
    except Reached: outcome = 'accepted'
    except Exception as error: outcome = 'refused' if str(error) == 'Foreign staging path refused' else 'accepted'
    else: outcome = 'accepted'
    assert outcome == ('accepted' if placed == 'data' else 'refused'), (operation, configured, placed, outcome)
    print('ROUTING_PASSED')
`;

it.effect.prop(
  "every staging operation keeps the staging tree on the data root",
  {
    configured: Arbitrary.schema(Schema.Literals(["none", "archive"])),
    operation: Arbitrary.schema(
      Schema.Literals([
        "precopy",
        "snapshot",
        "arm",
        "pack",
        "publish-gate",
        "local-gzip-test",
        "share-copy",
        "share-manifest",
        "share-verify",
        "cleanup",
        "cleanup-staging",
      ])
    ),
    placed: Arbitrary.schema(Schema.Literals(["data", "archive"])),
  },
  ({ configured, operation, placed }) =>
    Effect.gen(function* routing() {
      const result = yield* (yield* localExec).exec([
        "python3",
        "-c",
        routingFixture,
        backupScript,
        operation,
        configured,
        placed,
      ]);

      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe("ROUTING_PASSED");
    }).pipe(Effect.provide(NodeServices.layer))
);

const lifecycleFixture = String.raw`
# Stage makes the data-side tree and an empty archive directory. Precopy and the stopped snapshot
# write only the data side; pack writes the archive only under the archive root, and share-copy
# publishes from there. Cleanup removes both sides; prune sweeps stale and orphaned directories.
import contextlib, io, os, pathlib, subprocess, sys, tempfile
script, size = sys.argv[1], int(sys.argv[2])
${separateMount}
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp).resolve()
    data, archive, share = root / 'data', root / 'archive', root / 'share'
    for path in [data, archive, share]: path.mkdir()
    for name in ['celld', 'seaweedfs']:
        (data / name).mkdir(mode=0o700)
        (data / name / 'content').write_bytes(os.urandom(size))
    def command(argv, **kwargs):
        if argv[0] == 'findmnt':
            return subprocess.CompletedProcess(argv, 0, str(share) + '\n', '')
        return subprocess.CompletedProcess(argv, 0, 'ActiveState=inactive\nResult=success\n', '')
    subprocess.run = command
    def run(action, *args, archive_root=archive):
        sys.argv = ['backup', action, str(data), str(share), *map(str, args), '--archive-root=' + str(archive_root)]
        output = io.StringIO()
        with contextlib.redirect_stdout(output): exec(script, {})
        return output.getvalue().strip()
    # Same device and not a mount: refused before anything is created.
    for refused, reason in [(archive / 'missing', 'missing'), (data / 'inside', 'inside the data root'), (archive, 'different filesystem')]:
        if reason == 'inside the data root': refused.mkdir()
        try: run('stage', archive_root=refused)
        except RuntimeError as error: assert reason in str(error), str(error)
        else: raise AssertionError('Unusable archive root accepted: ' + str(refused))
    (data / 'inside').rmdir()
    assert not any(archive.iterdir()) and sorted(path.name for path in data.iterdir()) == ['celld', 'seaweedfs']
    separate_mount(archive)
    os.path.ismount = lambda candidate: False
    try: run('stage')
    except RuntimeError as error: assert 'not a mounted filesystem' in str(error), str(error)
    else: raise AssertionError('Unmounted archive root accepted')
    separate_mount(archive)
    stale = data / ('.mailbox-backup-' + 'a' * 32)
    stale.mkdir(); (stale / 'partial').write_bytes(b'p')
    (archive / stale.name).mkdir(); (archive / stale.name / 'mailbox.tar.gz').write_bytes(b'pp')
    orphan = archive / ('.mailbox-backup-' + 'b' * 32)
    orphan.mkdir(); (orphan / 'mailbox.tar.gz').write_bytes(b'ppp')
    removed = sorted(run('prune-staging').splitlines())
    assert removed == sorted(['BACKUP_STALE_STAGING_REMOVED ' + stale.name + ' 3', 'BACKUP_STALE_ARCHIVE_REMOVED ' + orphan.name + ' 3']), removed
    assert not any(archive.iterdir()) and not stale.exists()
    staging = pathlib.Path(run('stage'))
    side = archive / staging.name
    assert staging.parent == data and side.is_dir() and not any(side.iterdir())
    run('precopy', staging, 60)
    run('snapshot', staging)
    assert not any(side.iterdir()), 'Copy wrote to the archive root'
    run('pack', staging)
    assert [path.name for path in side.iterdir()] == ['mailbox.tar.gz']
    assert not (staging / 'mailbox.tar.gz').exists()
    run('local-gzip-test', staging, side / 'mailbox.tar.gz')
    pending = run('share-open', archive_root=archive)
    run('share-copy', staging, pending)
    assert (share / pending / 'mailbox.tar.gz').read_bytes() == (side / 'mailbox.tar.gz').read_bytes()
    assert run('cleanup-staging', staging) == 'BACKUP_STAGING_CLEANED'
    assert not staging.exists() and not side.exists()
    print('LIFECYCLE_PASSED')
`;

it.effect.prop(
  "an archive root holds only the archive, on its own mounted filesystem",
  {
    size: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 65_536, minimum: 0 }))
    ),
  },
  ({ size }) =>
    Effect.gen(function* lifecycle() {
      const result = yield* (yield* localExec).exec([
        "python3",
        "-c",
        lifecycleFixture,
        backupScript,
        String(size),
      ]);

      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe("LIFECYCLE_PASSED");
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 10 } }
);

const pathArbitrary = Arbitrary.schema(
  Schema.String.check(Schema.isPattern(/^\/[a-z][a-z0-9/-]{0,20}$/u))
);

it.effect.prop(
  "the backup unit's arguments parse back to the same input, with or without an archive root",
  {
    archiveRoot: Arbitrary.schema(
      Schema.UndefinedOr(
        Schema.String.check(Schema.isPattern(/^\/[a-z]{1,12}$/u))
      )
    ),
    cells: Arbitrary.schema(Schema.Boolean),
    dataRoot: pathArbitrary,
    healthUrl: Arbitrary.schema(
      Schema.UndefinedOr(Schema.Literal("https://example.invalid/health"))
    ),
  },
  ({ archiveRoot, cells, dataRoot, healthUrl }) =>
    Effect.gen(function* roundTrip() {
      const input = {
        archiveRoot,
        backupRoot: "/mnt/example",
        commit: "example-sha",
        dataRoot,
        healthUrl,
        home: "/home/example",
        target: cells ? ("cells" as const) : undefined,
        version: "example-version",
      };

      const parsed = yield* parseBackupArguments(backupArguments(input));

      expect(parsed).toEqual({ ...input, target: cells ? "cells" : "mailbox" });
    })
);
