import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Logger, Schema } from "effect";
import { expect } from "vitest";

import { backupExec } from "../../../stacks/nest/backup-exec.ts";
import { backupScript } from "../../../stacks/nest/backup-script.ts";
import { publishReceiptFrom } from "../../../stacks/nest/health.ts";

const fixture = String.raw`
import contextlib, io, json, os, pathlib, subprocess, sys, tempfile, time
script, unit, event, refusals, bursts, guard = sys.argv[1:]
refusals, bursts = int(refusals), int(bursts)
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp).resolve()
    script = script.replace("pathlib.Path('/sys/fs/cgroup')", 'pathlib.Path(' + repr(str(root)) + ')')
    script = script.replace("'/proc/self/oom_score_adj'", repr(str(root / 'score')))
    staging = root / ('.mailbox-backup-' + '0'*32)
    staging.mkdir()
    backup = root / 'share'
    backup.mkdir()
    now, samples, slept = 0, 0, []
    interrupted = False
    def sleep(seconds):
        global now
        slept.append(seconds)
        now += seconds
        if interrupted and samples == 2 and action == 'publish-gate':
            raise TimeoutError('gate deadline')
    def clock():
        global now
        if action != 'publish-gate':
            now += 1
        return now
    time.sleep, time.monotonic = sleep, clock
    def command(argv, **options):
        global samples
        code, output = 0, ''
        if argv[0] == 'curl':
            assert argv[-1] == ('http://127.0.0.1:18787/.well-known/celld/health' if interrupted or not url else url)
            code = 22 if interrupted or now < refusals * 10 else 0
            output = '503' if code else '200'
        elif argv[0] == 'systemctl':
            assert argv[1:3] == ['--user', 'show']
            group = root / argv[3]
            group.mkdir(exist_ok=True)
            output = '/' + group.name
            if 'celld' in group.name:
                samples += 1
            # During the gate break the first quiet window just before completion.
            # During pack wait for a second poll, then raise the counter repeatedly.
            delta = int(samples >= refusals + 18) if action == 'publish-gate' else 1 + min(bursts, max(0, samples - 1))
            if interrupted:
                delta = samples if action == 'publish-gate' else 3
            if event == 'slice':
                (root / 'memory.events.local').write_text('max ' + str(delta) + '\noom 0\n')
            (group / 'memory.events').write_text(''.join(k + ' ' + str(11 + (delta if k == event and unit in group.name else 0)) + '\n' for k in ('high', 'max', 'oom', 'oom_kill')))
        elif argv[0] == 'journalctl':
            assert '--unit=rat-king-celld.service' in argv
            spike = samples == refusals + 18 if action == 'publish-gate' else 2 <= samples <= bursts + 1
            if spike and event == 'connections':
                output = 'event="http_connection_failures" since_last=88 cause="timeout"\n'
            elif spike and event == 'timeouts':
                output = 'request timed out\n' * 6
            elif action == 'publish-gate':
                output = 'event="http_connection_failures" total=900 since_last=1\n'
            else:
                code = 1
        elif argv[0] == 'findmnt':
            output = str(backup)
        else:
            assert argv[0] == 'ionice'
        return subprocess.CompletedProcess(argv, code, output, '')
    subprocess.run = command
    def run(step, *args):
        global action
        action = step
        sys.argv = ['backup', step, str(root), str(backup), *map(str, args)]
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            exec(script, {})
        return out.getvalue().strip()
    url = 'https://example.invalid/health' if refusals % 2 else ''
    assert run('publish-gate', staging, url) == 'BACKUP_QUIET'
    assert now == refusals*10 + 360, now
    assert not (root/'score').exists()
    waited = now*1000
    samples = 0
    slept.clear()
    trees, entries = {}, {}
    for name in ('celld', 'seaweedfs'):
        (staging / name).mkdir()
        path = staging / name / 'vol'
        path.write_bytes(os.urandom(1024*1024))
        info = path.stat()
        entries[name] = None
        entries[name+'/vol'] = [info.st_ino, info.st_size, info.st_mtime_ns, False, None, '']
        trees[name] = dict(bytes=info.st_size, files=1, directories=0)
    (staging/'entries.json').write_text(json.dumps(entries))
    (staging/'snapshot.json').write_text(json.dumps(trees))
    size = int(run('pack', staging, guard))
    assert size > 0 and slept == [10]*bursts, slept
    assert int(run('pack-pauses', staging)) == bursts
    assert (root/'score').read_text() == '1000'
    run('local-gzip-test', staging, staging/'mailbox.tar.gz', guard)
    pending = run('share-open')
    run('share-copy', staging, pending, guard)
    receipt = dict(waitedMs=waited, timedOut=False)
    run('share-manifest', staging, pending, 'invented', 'invented', json.dumps(receipt))
    name = run('share-commit', pending)
    run('share-verify', staging, name, guard)
    run('share-gzip-test', staging, backup/name/'mailbox.tar.gz', guard)
    assert json.loads((backup/name/'manifest.json').read_text())['publishGate'] == receipt
    print('BACKUP_PUBLISH_GATE waitedMs=' + str(waited) + ' timedOut=false')
    # Interrupt an unready no-URL gate after two distinct max-only samples.
    # The next pack must see a third rise before its first read.
    interrupted, samples, event = True, 0, 'max'
    (staging/'publish-pressure.json').unlink()
    try:
        run('publish-gate', staging, '')
        raise AssertionError('unready gate passed')
    except TimeoutError:
        pass
    assert json.loads((staging/'publish-pressure.json').read_text())[unit][2] == 13
    slept.clear()
    samples = 0
    (staging/'mailbox.tar.gz').rename(staging/'first.tar.gz')
    (staging/'archive.json').rename(staging/'first.json')
    run('pack', staging, guard)
    assert slept == [10], slept
`;

it.effect.prop(
  "a late spike restarts quiet, mid-file spikes pause reads, and an interrupted health gate preserves max-only pressure for pack",
  {
    bursts: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 1 }))
    ),
    event: Arbitrary.schema(
      Schema.Literals([
        "high",
        "max",
        "oom",
        "oom_kill",
        "connections",
        "timeouts",
        "slice",
      ])
    ),
    refusals: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 8, minimum: 0 }))
    ),
    unit: Arbitrary.schema(Schema.Literals(["celld", "seaweedfs"])),
  },
  ({ bursts, event, refusals, unit }) =>
    Effect.gen(function* publishPressure() {
      const journal: string[] = [];
      const shell = yield* backupExec;

      const result = yield* shell
        .exec([
          "python3",
          "-c",
          fixture,
          backupScript,
          unit,
          event,
          String(refusals),
          String(bursts),
          "--guard-publish",
        ])
        .pipe(
          Effect.provide(
            Logger.layer([
              Logger.make(({ message }) => {
                journal.push(
                  (Array.isArray(message) ? message : [message]).join(" ")
                );
              }),
            ])
          )
        );

      expect(result.code).toBe(0);
      expect(
        publishReceiptFrom([...journal, result.stdout].join("\n"))
      ).toEqual({
        publishPauses: bursts + 1,
        publishTimedOut: false,
        publishWaitMs: 360_000 + refusals * 10_000,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 15 } }
);

it.effect.prop(
  "publish, snapshot and precopy forward only their own warning markers from stderr",
  {
    reason: Schema.Literals([
      "exit:1",
      "ENOENT",
      "exit:-9",
      "E2BIG",
      "io-error",
    ]),
  },
  ({ reason }) =>
    Effect.gen(function* stderrScope() {
      const shell = yield* backupExec;

      const marker =
        "BACKUP_PUBLISH_PAUSE step=pack reason=celld sleepMs=10000";

      const fallback = `BACKUP_SYNC_FALLBACK reason=${reason} action=global-sync`;

      const failures = ["BACKUP_EPOCHS_BUDGET", "BACKUP_EPOCHS_FAILED"];

      for (const action of ["pack", "precopy", "snapshot", "other"] as const) {
        const journal: string[] = [];

        const result = yield* shell
          .exec([
            "python3",
            "-c",
            "import sys; print('\\n'.join(line for arg in sys.argv[2:] for line in (arg, arg+' extra')), file=sys.stderr); print('4096')",
            action,
            marker,
            fallback,
            "BACKUP_EPOCHS_FULL reason=selection-failed",
            ...failures,
            ...(action === "pack" ? ["--guard-publish"] : []),
          ])
          .pipe(
            Effect.provide(
              Logger.layer([
                Logger.make(({ message }) => {
                  journal.push(
                    (Array.isArray(message) ? message : [message]).join(" ")
                  );
                }),
              ])
            )
          );

        expect(result.stdout.trim()).toBe("4096");
        expect(journal).toEqual(
          {
            other: [],
            pack: [marker],
            precopy: [fallback, "BACKUP_EPOCHS_FULL reason=selection-failed"],
            snapshot: failures,
          }[action]
        );
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 } }
);
