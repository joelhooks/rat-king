import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { expect } from "vitest";

import { parseBackupArguments } from "../../../stacks/nest/backup-runner.ts";
import { backupScript } from "../../../stacks/nest/backup-script.ts";
import { backupArguments } from "../../../stacks/nest/backup-units.ts";
import { localExec } from "../src/local-exec.ts";

const preflightFixture = String.raw`
# Model: no staging root, or one on the data filesystem, keeps the 3x rule there. A separate
# filesystem holds the staging copy and the archive, each at most the logical bytes, plus
# per-entry framing and a 5% growth reserve; the data filesystem's free space does not count.
import contextlib, io, os, pathlib, shutil, subprocess, sys, tempfile
script, mode = sys.argv[1], sys.argv[2]
celld_bytes, weed_bytes, files, delta = map(int, sys.argv[3:7])
GIB = 1024 ** 3
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp).resolve()
    data, stage, share = root / 'data', root / 'stage', root / 'share'
    for path in [data, stage, share]: path.mkdir()
    subprocess.run = lambda argv, **kwargs: subprocess.CompletedProcess(argv, 0, str(share) + '\n', '')
    for name in ['celld', 'seaweedfs']:
        (data / name).mkdir()
    for index in range(files):
        (data / 'celld' / ('f' + str(index))).write_bytes(b'')
    with (data / 'celld' / 'big').open('wb') as stream: stream.truncate(celld_bytes)
    with (data / 'seaweedfs' / 'vol.dat').open('wb') as stream: stream.truncate(weed_bytes)
    size = celld_bytes + weed_bytes
    entries = files + 2
    shared = mode != 'separate'
    need = 3 * size if shared else 2 * size + 4096 * entries + max(GIB, size // 20)
    free = max(0, need + delta)
    measured = []
    def usage(path):
        measured.append(pathlib.Path(path))
        # The data disk is full in the separate case; only the staging filesystem may count.
        available = free if pathlib.Path(path) == (stage if mode == 'separate' else data) else 0
        return shutil._ntuple_diskusage(available, 0, available)
    shutil.disk_usage = usage
    real_stat = os.stat
    def device(path, *args, **kwargs):
        info = real_stat(path, *args, **kwargs)
        if mode == 'separate' and pathlib.Path(path) == stage:
            values = list(info); values[2] = info.st_dev + 1
            return os.stat_result(values)
        return info
    os.stat = device
    os.path.ismount = lambda path: mode == 'separate' and pathlib.Path(path) == stage
    sys.argv = ['backup', 'preflight', str(data), str(share)] + ([] if mode == 'unset' else ['--staging-root=' + str(stage if mode == 'separate' else data)])
    try:
        with contextlib.redirect_stdout(io.StringIO()) as output: exec(script, {})
    except RuntimeError as error:
        assert free < need, (str(error), free, need)
        assert str(error).startswith('Not enough local space for a staging snapshot: '), str(error)
    else:
        assert free >= need, (free, need)
        assert output.getvalue().startswith('BACKUP_PREFLIGHT_PASSED '), output.getvalue()
    assert measured == [data if mode == 'unset' else (stage if mode == 'separate' else data)], measured
    print('PREFLIGHT_SPACE_PASSED')
`;

it.effect.prop(
  "preflight measures the staging filesystem: 3x the data on a shared filesystem, about 2x on a separate one",
  {
    celld: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 2 ** 40, minimum: 0 }))
    ),
    delta: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 2, minimum: -2 }))
    ),
    files: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 40, minimum: 0 }))
    ),
    mode: Arbitrary.schema(Schema.Literals(["unset", "shared", "separate"])),
    weed: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 2 ** 40, minimum: 0 }))
    ),
  },
  ({ celld, delta, files, mode, weed }) =>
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
        String(delta),
      ]);

      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe("PREFLIGHT_SPACE_PASSED");
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 40 } }
);

const routingFixture = String.raw`
# Every operation that takes a staging directory accepts one only under the configured root
# (the data root when none is configured) and refuses one under the other root.
import contextlib, io, pathlib, subprocess, sys, tempfile, time
script, operation, configured, placed = sys.argv[1:5]
class Reached(Exception): pass
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp).resolve()
    data, stage, share = root / 'data', root / 'stage', root / 'share'
    for path in [data, stage, share]: path.mkdir()
    for name in ['celld', 'seaweedfs']: (data / name).mkdir()
    staging = (stage if placed == 'stage' else data) / ('.mailbox-backup-' + 'a' * 32)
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
    flag = [] if configured == 'none' else ['--staging-root=' + str(stage)]
    sys.argv = ['backup', operation, str(data), str(share), str(staging), *extra, *flag]
    try:
        with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()): exec(script, {})
    except Reached: outcome = 'accepted'
    except Exception as error: outcome = 'refused' if str(error) == 'Foreign staging path refused' else 'accepted'
    else: outcome = 'accepted'
    expected = 'accepted' if placed == ('data' if configured == 'none' else 'stage') else 'refused'
    assert outcome == expected, (operation, configured, placed, outcome)
    print('ROUTING_PASSED')
`;

it.effect.prop(
  "every staging operation routes to the configured staging root and refuses the other root",
  {
    configured: Arbitrary.schema(Schema.Literals(["none", "stage"])),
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
    placed: Arbitrary.schema(Schema.Literals(["data", "stage"])),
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
# Stage creates under the staging root, precopy, snapshot and pack write only there, prune
# sweeps stale staging from both roots, and unusable roots are refused.
import contextlib, io, os, pathlib, subprocess, sys, tempfile
script, size = sys.argv[1], int(sys.argv[2])
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp).resolve()
    data, stage, share = root / 'data', root / 'stage', root / 'share'
    for path in [data, stage, share]: path.mkdir()
    for name in ['celld', 'seaweedfs']:
        (data / name).mkdir(mode=0o700)
        (data / name / 'content').write_bytes(b'x' * size)
    subprocess.run = lambda argv, **kwargs: subprocess.CompletedProcess(argv, 0, 'ActiveState=inactive\nResult=success\n', '')
    def run(action, *args, staging_root=stage):
        sys.argv = ['backup', action, str(data), str(share), *map(str, args), '--staging-root=' + str(staging_root)]
        output = io.StringIO()
        with contextlib.redirect_stdout(output): exec(script, {})
        return output.getvalue().strip()
    stale = [data / ('.mailbox-backup-' + 'a' * 32), stage / ('.mailbox-backup-' + 'b' * 32)]
    for path in stale:
        path.mkdir(); (path / 'partial').write_bytes(b'p')
    removed = run('prune-staging').splitlines()
    assert sorted(removed) == sorted('BACKUP_STALE_STAGING_REMOVED ' + path.name + ' 1' for path in stale), removed
    data_before = sorted(path.name for path in data.iterdir())
    staging = pathlib.Path(run('stage'))
    assert staging.parent == stage, staging
    run('precopy', staging, 60)
    run('snapshot', staging)
    run('pack', staging)
    assert (staging / 'mailbox.tar.gz').is_file()
    for name in ['celld', 'seaweedfs']:
        assert (staging / name / 'content').read_bytes() == b'x' * size
    assert sorted(path.name for path in data.iterdir()) == data_before, 'Staging wrote to the data root'
    assert run('cleanup-staging', staging) == 'BACKUP_STAGING_CLEANED' and not staging.exists()
    (data / 'seaweedfs' / 'nested').mkdir()
    for refused in [stage / 'missing', data / 'celld', data / 'seaweedfs' / 'nested']:
        try: run('prune-staging', staging_root=refused)
        except RuntimeError as error: assert 'staging root' in str(error), str(error)
        else: raise AssertionError('Unusable staging root accepted: ' + str(refused))
    # A separate filesystem must be mounted: an empty mountpoint sits on the disk beneath it.
    real_stat = os.stat
    def device(path, *args, **kwargs):
        info = real_stat(path, *args, **kwargs)
        if pathlib.Path(path) == stage:
            values = list(info); values[2] = info.st_dev + 1
            return os.stat_result(values)
        return info
    os.stat = device
    os.path.ismount = lambda path: False
    try: run('stage')
    except RuntimeError as error: assert 'not a mounted filesystem' in str(error), str(error)
    else: raise AssertionError('Unmounted separate staging root accepted')
    assert not any(stage.iterdir())
    print('LIFECYCLE_PASSED')
`;

it.effect.prop(
  "a configured staging root holds the whole staging lifecycle and refuses unusable roots",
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
  "the backup unit's arguments parse back to the same input, with or without a staging root",
  {
    cells: Arbitrary.schema(Schema.Boolean),
    dataRoot: pathArbitrary,
    healthUrl: Arbitrary.schema(
      Schema.UndefinedOr(Schema.Literal("https://example.invalid/health"))
    ),
    stagingRoot: Arbitrary.schema(
      Schema.UndefinedOr(
        Schema.String.check(Schema.isPattern(/^\/[a-z]{1,12}$/u))
      )
    ),
  },
  ({ cells, dataRoot, healthUrl, stagingRoot }) =>
    Effect.gen(function* roundTrip() {
      const input = {
        backupRoot: "/mnt/example",
        commit: "example-sha",
        dataRoot,
        healthUrl,
        home: "/home/example",
        stagingRoot,
        target: cells ? ("cells" as const) : undefined,
        version: "example-version",
      };

      const parsed = yield* parseBackupArguments(backupArguments(input));

      expect(parsed).toEqual({ ...input, target: cells ? "cells" : "mailbox" });
    })
);
