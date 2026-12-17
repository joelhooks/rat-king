import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Logger, Schema } from "effect";
import { expect } from "vitest";

import { backupExec } from "../../../stacks/nest/backup-exec.ts";
import { backupScript } from "../../../stacks/nest/backup-script.ts";
import { publishReceiptFrom } from "../../../stacks/nest/health.ts";

const fixture = String.raw`
import contextlib, io, json, os, pathlib, subprocess, sys, tempfile, time
script, unit, event, refusals, bursts = sys.argv[1:]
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
    def sleep(seconds):
        global now
        slept.append(seconds)
        now += seconds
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
            assert argv[-1] == 'https://example.invalid/health'
            code = 22 if now < refusals * 10 else 0
        elif argv[0] == 'systemctl':
            assert argv[1:3] == ['--user', 'show']
            group = root / argv[3]
            group.mkdir(exist_ok=True)
            output = '/' + group.name
            if 'celld' in group.name:
                samples += 1
            # During the gate break the first quiet window just before completion.
            # During pack wait for a second poll, then raise the counter repeatedly.
            delta = int(samples >= 18) if action == 'publish-gate' else 1 + min(bursts, max(0, samples - 1))
            if event == 'slice':
                (root / 'memory.events.local').write_text('max ' + str(delta) + '\noom 0\n')
            (group / 'memory.events').write_text(''.join(k + ' ' + str(11 + (delta if k == event and unit in group.name else 0)) + '\n' for k in ('high', 'oom', 'oom_kill')))
        elif argv[0] == 'journalctl':
            assert '--unit=rat-king-celld.service' in argv
            spike = samples == 18 if action == 'publish-gate' else 2 <= samples <= bursts + 1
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
    assert run('publish-gate', staging, 'https://example.invalid/health') == 'BACKUP_QUIET'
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
    guarded = '--guard-publish'
    size = int(run('pack', staging, guarded))
    assert size > 0 and slept == [10]*bursts, slept
    assert (root/'score').read_text() == '1000'
    run('local-gzip-test', staging, staging/'mailbox.tar.gz', guarded)
    pending = run('share-open')
    run('share-copy', staging, pending, guarded)
    receipt = dict(waitedMs=waited, timedOut=False)
    run('share-manifest', staging, pending, 'invented', 'invented', json.dumps(receipt))
    name = run('share-commit', pending)
    run('share-verify', staging, name, guarded)
    run('share-gzip-test', staging, backup/name/'mailbox.tar.gz', guarded)
    assert json.loads((backup/name/'manifest.json').read_text())['publishGate'] == receipt
    print('BACKUP_PUBLISH_GATE waitedMs=' + str(waited) + ' timedOut=false')
`;

it.effect.prop(
  "a late spike restarts the full quiet interval; mid-file spikes pause the guarded stream, log each retry, and preserve the archive",
  {
    bursts: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 1 }))
    ),
    event: Arbitrary.schema(
      Schema.Literals([
        "high",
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
        publishPauses: bursts,
        publishTimedOut: false,
        publishWaitMs: 360_000 + refusals * 10_000,
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 15 } }
);
