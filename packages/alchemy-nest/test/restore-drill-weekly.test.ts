import { homedir } from "node:os";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { expect } from "vitest";

import { backupUnit } from "../../../stacks/nest/backup-units.ts";
import {
  restoreDrillService,
  restoreDrillTimer,
} from "../../../stacks/nest/restore-drill-units.ts";
import {
  namedDrill,
  restoreDrill,
} from "../../../stacks/nest/restore-drill.ts";
import { StageConfig } from "../../../stacks/nest/stage-config.ts";
import { localExec } from "../src/local-exec.ts";
import { renderUnit } from "../src/systemd.ts";

it("renders an opt-in user timer for Pacific daylight hours without off-slot catch-up", () => {
  const service = restoreDrillService({
    home: "/srv/example",
    node: "/opt/example/bin/node",
    ready: "runner-ready",
    receipts: "/srv/example/receipts.jsonl",
    scratchParent: "/srv/example/scratch",
    source: "/srv/example/source tree",
    stageFile: "/srv/example/fleet.json",
  });

  const timer = restoreDrillTimer(service.home, "service-ready");

  expect(timer.scope).toBe("user");

  expect(renderUnit(timer)).toContain(
    "OnCalendar=Wed *-*-* 13:00:00 America/Los_Angeles\nPersistent=false\nUnit=rat-king-restore-drill.service"
  );

  expect(service.scope).toBe("user");

  expect(service.started).toBe(false);

  expect(renderUnit(service)).toContain(
    'ExecStartPre=":/usr/bin/test" -r "/srv/example/source tree/stacks/nest/backup-format.py"\n'
  );

  expect(renderUnit(service)).toContain(
    'ExecStart=":/opt/example/bin/node" "/srv/example/source tree/stacks/nest/cli.ts" restore-drill-weekly "/srv/example/receipts.jsonl"\n'
  );

  expect(renderUnit(service)).toContain(
    'Environment="RAT_KING_STAGE_CONFIG=/srv/example/fleet.json"\n'
  );

  expect(renderUnit(service)).toContain("KillMode=control-group\n");

  expect(renderUnit(service)).toContain(
    "MemoryHigh=3G\n" +
      'IOReadBandwidthMax="/srv/example/scratch" 150M\n' +
      'IOWriteBandwidthMax="/srv/example/scratch" 150M\n'
  );

  expect(renderUnit(service)).toMatch(
    /ExecStopPost=.*\/usr\/bin\/python3.*"\/srv\/example\/receipts\.jsonl"/u
  );
});

it.effect.prop(
  "the scheduled launcher uses the backup's live lock path and selects the qualified user isolation",
  [StageConfig],
  ([base]) =>
    Effect.gen(function* scheduled() {
      const valid = {
        ...base.runtime,
        RAT_KING_BUCKET_FSYNC: true,
        RAT_KING_CELLS_MIRROR: "seed",
        RAT_KING_MIRROR_ROOT: "/srv/example/mirror",
      };

      expect(Schema.is(StageConfig)({ ...base, runtime: valid })).toBe(true);
      expect(
        Schema.is(StageConfig)({
          ...base,
          runtime: { ...valid, RAT_KING_BUCKET_FSYNC: "false" },
        })
      ).toBe(false);
      expect(
        Schema.is(StageConfig)({
          ...base,
          runtime: { ...valid, RAT_KING_CELLS_MIRROR: "invalid" },
        })
      ).toBe(false);

      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const config = {
        ...base,
        restoreDrill: {
          bucket: "example-cells",
          celld: "/bin/celld",
          isolationScope: "system" as const,
          knownDid: "did:web:example.invalid",
          knownName: "example/desk",
          messageDid: "did:web:reader.example.invalid",
          node: "/bin/node",
          receipts: "/srv/example/drill.jsonl",
          scratchParent: "/srv/example/scratch",
          weed: "/bin/weed",
          weekly: {
            source: "/srv/example/release",
            stageFile: "/srv/example/fleet.json",
          },
        },
        runtime: { ...base.runtime, RAT_KING_STAGE: "fleet" as const },
      };

      const archive = `20260102T000000.000000Z-${"b".repeat(32)}`;

      expect(namedDrill("restore-drill", ["--archive", archive])).toBe(true);

      for (const flags of [
        ["--archive"],
        ["--archive", `../${archive}`],
        ["--archive", archive, "extra"],
      ]) {
        expect(namedDrill("restore-drill", flags)).toBe(false);
      }

      const backup = renderUnit(
        backupUnit({
          backupRoot: "/srv/example/backup",
          commit: "example",
          dataRoot: "/srv/example/data",
          home: homedir(),
          ready: "example",
          version: "example",
        })
      );

      const boundary = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) {
          return Effect.die("expected a standard command");
        }

        const [script, settings, file, , snapshotSupport, , lock] =
          Schema.decodeUnknownSync(
            Schema.Tuple([
              Schema.String,
              Schema.String,
              Schema.String,
              Schema.Literal("--snapshot-format"),
              Schema.String,
              Schema.Literal("--backup-lock"),
              Schema.String,
            ])
          )(command.args);

        expect(command.command).toBe("python3");

        expect(file).toBe(config.restoreDrill.receipts);

        expect(backup).toContain(
          `ExecStart=/usr/bin/flock --nonblock "${lock}" `
        );

        return spawner
          .spawn(
            ChildProcess.make("python3", [
              "-c",
              String.raw`
import json, pathlib, runpy, shutil, sys, tempfile
source, settings, support = sys.argv[1:]
with tempfile.TemporaryDirectory() as directory:
    root = pathlib.Path(directory)
    isolated = root/'restore-drill.py'
    shutil.copyfile(source, isolated)
    helper = root/'provided.py'
    helper.write_text(pathlib.Path(support).read_text() + '\n\ndef snapshot_manifest(source):\n    raise RuntimeError("PROVIDED_HELPER_REACHED")\n')
    main = runpy.run_path(str(isolated))['main']
    drill = main.__globals__
    command = drill['worker_command'](json.loads(settings), 'example.service', root)
    assert command[:2] == ['systemd-run', '--user']
    assert all(flag in command for flag in ('PrivateNetwork=yes','PrivateUsers=yes','ProtectControlGroups=private'))
    assert command[-3:] == [str(isolated), 'worker', str(root)]
    assert pathlib.Path(support) == pathlib.Path(source).with_name('backup-format.py')
    drill['orchestrate'] = lambda config, receipt, backup_lock: drill['restore_archive'](root, root)
    sys.argv = [str(isolated), settings, str(root/'receipt.jsonl'), '--snapshot-format', str(helper), '--backup-lock', str(root/'backup.lock')]
    try:
        main()
    except RuntimeError as error:
        assert str(error) == 'PROVIDED_HELPER_REACHED'
    else:
        raise AssertionError('restore did not use provided helper')
    assert 'archiveId' not in json.loads(settings)
    def verify(config,receipt,backup_lock):
        assert receipt==root/'receipt.jsonl.named' and backup_lock is None
        assert (root/'receipt.jsonl.lock').is_file() and config['archiveId']==identifier
        return 0
    identifier='20260102T000000.000000Z-'+'b'*32
    drill['orchestrate']=verify
    sys.argv=[str(isolated),json.dumps({**json.loads(settings),'archiveId':identifier}),str(root/'receipt.jsonl')]
    assert main()==0
    drill['SNAPSHOT'] = None
    drill['worker'] = lambda config, worker_root: None
    (root/'config.json').write_text(settings)
    sys.argv = command[-3:]
    assert main() == 0 and drill['SNAPSHOT'] is None
sys.exit(42)
`,
              script,
              settings,
              snapshotSupport,
            ])
          )
          .pipe(
            Effect.tap((handle) =>
              Effect.tap(handle.exitCode, (code) =>
                Effect.sync(() => {
                  expect(Number(code)).toBe(42);
                })
              )
            )
          );
      });

      const manual = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) {
          return Effect.die("expected a standard command");
        }

        expect(command.args).not.toContain("--backup-lock");
        expect(command.args[1]).toContain(`"archiveId":"${archive}"`);

        return spawner.spawn(
          ChildProcess.make("python3", ["-c", "import sys; sys.exit(42)"])
        );
      });

      yield* restoreDrill(config, "manual", archive).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, manual),
        Effect.flip
      );

      const result = yield* restoreDrill(config, "weekly", archive).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          boundary
        ),
        Effect.flip
      );

      expect(result).toMatchObject({
        reason: "Restore drill failed; inspect its JSONL receipt",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 5 } }
);

const fixture = String.raw`
import contextlib, fcntl, io, json, pathlib, runpy, sys, tempfile

drill = runpy.run_path(sys.argv[1], run_name='fixture')

with tempfile.TemporaryDirectory() as temp:
    home = pathlib.Path(temp).resolve()
    lock_path = home / 'mailbox-backup.lock'
    receipts = home / 'receipts.jsonl'
    lock_path.touch()

    def check_backup_idle():
        with lock_path.open() as backup:
            try:
                fcntl.flock(backup, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise RuntimeError('Fixture stopped before archive work') from None
            raise AssertionError('Did not hold the backup lock during archive preflight')

    drill['orchestrate'].__globals__['backup_idle'] = check_backup_idle

    with contextlib.redirect_stdout(io.StringIO()), lock_path.open() as backup:
        fcntl.flock(backup, fcntl.LOCK_EX | fcntl.LOCK_NB)
        assert drill['orchestrate']({}, receipts, backup_lock=str(lock_path)) == 1

    with contextlib.redirect_stdout(io.StringIO()):
        assert drill['orchestrate']({}, receipts, backup_lock=str(lock_path)) == 1

    busy, free = map(json.loads, receipts.read_text().splitlines())
    assert 'backup lock is busy' in busy['error'], busy
    assert 'Fixture stopped before archive work' in free['error'], free
    for receipt in (busy, free):
        assert receipt['status'] == 'fail' and receipt['finishedAt']
        assert receipt['teardown'] == {'unitAbsent': True, 'processesAbsent': True, 'rootAbsent': True}

    with lock_path.open() as backup:
        fcntl.flock(backup, fcntl.LOCK_EX | fcntl.LOCK_NB)
`;

it.effect(
  "holds the backup flock through the drill and receipts a lock conflict",
  () =>
    Effect.gen(function* checkLock() {
      const shell = yield* localExec;

      const result = yield* shell.exec([
        "python3",
        "-c",
        fixture,
        new URL("../../../stacks/nest/restore-drill.py", import.meta.url)
          .pathname,
      ]);

      expect(result.code).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer))
);
