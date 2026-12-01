import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Clock, Effect, FileSystem } from "effect";
import { expect } from "vitest";

import {
  collectRestoreDrill,
  restoreDrillReading,
} from "../../../stacks/nest/alarm-restore-drill.ts";
import { restoreDrillFailureScript } from "../../../stacks/nest/restore-drill-receipts.ts";
import { localExec } from "../src/local-exec.ts";

it.effect(
  "a stage load failure produces a journal diagnostic and a failure receipt even without Python starting",
  () =>
    Effect.gen(function* failedLaunch() {
      const fs = yield* FileSystem.FileSystem;

      const shell = yield* localExec;

      const home = yield* fs.makeTempDirectoryScoped();

      const receipt = `${home}/receipt.jsonl`;

      const failed = yield* shell.exec([
        "env",
        `RAT_KING_STAGE_CONFIG=${home}/absent.json`,
        process.execPath,
        new URL("../../../stacks/nest/cli.ts", import.meta.url).pathname,
        "restore-drill-weekly",
        receipt,
      ]);

      expect(failed.code).toBe(40);

      const post = yield* shell.exec([
        "env",
        "SERVICE_RESULT=exit-code",
        `EXIT_STATUS=${failed.code}`,
        `INVOCATION_ID=${"b".repeat(32)}`,
        "python3",
        "-c",
        restoreDrillFailureScript,
        receipt,
      ]);

      expect(post.code).toBe(0);

      expect(post.stdout).toContain(
        "Weekly restore drill failed: config-invalid"
      );

      const fact = yield* collectRestoreDrill(receipt, (path) =>
        fs.readFile(path).pipe(Effect.orDie)
      );

      expect(restoreDrillReading(fact, yield* Clock.currentTimeMillis)).toEqual(
        {
          evidence:
            "newest restore drill failed: stage configuration could not be loaded or decoded",
          severity: "warn",
          status: "firing",
        }
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

const fallbackFixture = String.raw`
import json, os, pathlib, subprocess, sys, types

receipt = pathlib.Path(sys.argv[1])
script = sys.argv.pop(2)
run_id = 'c' * 32
os.environ.update(INVOCATION_ID=run_id, SERVICE_RESULT='timeout')
stopped = []

def stop(command, **kwargs):
    stopped.append(command)
    return types.SimpleNamespace(returncode=0)

subprocess.run = stop
exec(script, {})
row = json.loads(receipt.read_text())
assert row['status'] == 'fail' and row['failureReason'] == 'timeout' and row['runId'] == run_id
assert stopped == [['/usr/bin/systemctl', '--user', 'stop', 'restore-drill-' + run_id + '.service']]
assert row['teardown'] == {}
`;

it.effect(
  "the systemd timeout fallback stops only its own worker and never claims unproved teardown",
  () =>
    Effect.gen(function* fallback() {
      const fs = yield* FileSystem.FileSystem;

      const shell = yield* localExec;

      const directory = yield* fs.makeTempDirectoryScoped();

      const result = yield* shell.exec([
        "python3",
        "-c",
        fallbackFixture,
        `${directory}/receipt.jsonl`,
        restoreDrillFailureScript,
      ]);

      expect(result.code).toBe(0);

      expect(result.stdout).toContain("Weekly restore drill failed: timeout");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

const timeoutFixture = String.raw`
import contextlib, io, json, os, pathlib, runpy, signal, sys, tempfile, types

drill = runpy.run_path(sys.argv[1], run_name='fixture')
work = drill['orchestrate'].__globals__

with tempfile.TemporaryDirectory() as temp:
    home = pathlib.Path(temp).resolve()
    share = home/'backup'
    share.mkdir()
    scratch = home/'scratch'
    scratch.mkdir()
    archive = share/'20260101T000000.000000Z-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    archive.mkdir()
    (archive/'manifest.json').touch()
    (archive/'mailbox.tar.gz').touch()
    lock = home/'mailbox-backup.lock'
    lock.touch()
    receipt = home/'receipt.jsonl'
    inventory = home/'inventory.json'
    inventory.write_text('{"nodes":{}}')
    config = dict(backupRoot=str(share), inventory=str(inventory), isolationScope='user', scratchParent=str(scratch), volumeMax=100)
    os.environ['INVOCATION_ID'] = 'b' * 32
    unit = 'restore-drill-' + os.environ['INVOCATION_ID'] + '.service'
    work['backup_idle'] = lambda: None
    work['restore_archive'] = lambda source, root, *, weekly=False: {'disk': {}}
    work['restored_volume_count'] = lambda target: 0
    work['unit_cgroup'] = lambda settings, name: home/'empty-cgroup'
    stopped = []
    sig = getattr(signal, sys.argv[2])

    def control(argv, **kwargs):
        if argv[0] == 'systemd-run':
            os.kill(os.getpid(), sig)
        elif argv[:3] == ['systemctl', '--user', 'stop']:
            stopped.append(argv[3])
        return types.SimpleNamespace(returncode=0, stdout='not-found\n')

    work['subprocess'].run = control
    with contextlib.redirect_stdout(io.StringIO()):
        assert drill['orchestrate'](config, receipt, backup_lock=str(lock)) == 1
    rows = receipt.read_text().splitlines()
    assert len(rows) == 1
    row = json.loads(rows[0])
    assert row['status'] == 'fail' and row['finishedAt'] and row['runId'] == 'b' * 32
    assert row['failureReason'] == ('timeout' if sig == signal.SIGALRM else 'interrupted')
    assert stopped == [unit] and not list(scratch.iterdir())
    assert row['teardown'] == dict(unitAbsent=True, processesAbsent=True, rootAbsent=True)
    print('signal receipt and teardown verified')
`;

it.effect(
  "deadline and SIGTERM stop the exact transient worker and append complete teardown proof",
  () =>
    Effect.gen(function* signalPath() {
      const shell = yield* localExec;

      for (const signal of ["SIGALRM", "SIGTERM"]) {
        const result = yield* shell.exec([
          "python3",
          "-c",
          timeoutFixture,
          new URL("../../../stacks/nest/restore-drill.py", import.meta.url)
            .pathname,
          signal,
        ]);

        expect(result.code).toBe(0);

        expect(result.stdout.trim()).toBe(
          "signal receipt and teardown verified"
        );
      }
    }).pipe(Effect.provide(NodeServices.layer))
);
