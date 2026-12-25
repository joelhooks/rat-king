import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { expect } from "vitest";

import { backupScript } from "../../../stacks/nest/backup-script.ts";
import { localExec } from "../src/local-exec.ts";

const fixture = String.raw`
import base64, contextlib, errno, io, json, os, pathlib, stat, subprocess, sys, tempfile
script = sys.argv[1]
payloads = [base64.b64decode(value) for value in json.loads(sys.argv[2])]
events = []
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp).resolve()
    data, backup = root/'data', root/'backup'
    data.mkdir(); backup.mkdir()
    for name in ['celld', 'seaweedfs']:
        (data/name).mkdir(mode=0o700)
    for index, payload in enumerate(payloads):
        target = data/['celld', 'seaweedfs'][index % 2]/('d' + str(index % 3))/('f' + str(index))
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(payload)
    real_run = subprocess.run
    mode = 'real'
    def command(argv, **kwargs):
        if argv[0] == 'sync':
            assert argv == ['sync', '-f', '--', str(staging)]
            events.append('sync')
            if mode == 'missing':
                raise FileNotFoundError(2, 'sync missing')
            if mode == 'exception':
                raise OSError(errno.EIO, 'private fixture path')
            if mode == 'io':
                assert kwargs['env']['LC_ALL'] == 'C'
                return subprocess.CompletedProcess(argv, 1, stderr=b'sync: private fixture path: Input/output error\n')
            if mode == 'failed':
                return subprocess.CompletedProcess(argv, 1)
            return real_run(argv, **kwargs)
        if argv[0] == 'findmnt':
            return subprocess.CompletedProcess(argv, 0, str(backup)+'\n', '')
        return subprocess.CompletedProcess(argv, 0, 'ActiveState=inactive\nResult=success\n', '')
    subprocess.run = command
    real_fsync = os.fsync
    def fsync(fd):
        events.append('dir' if stat.S_ISDIR(os.fstat(fd).st_mode) else 'file')
        real_fsync(fd)
    os.fsync, os.sync = fsync, lambda: events.append('global')
    instrumented = script.replace('def copy_file(source, target):', 'def copy_file(source, target):\n    events.append("copy")').replace('def tree_stats(root, key_names=False, live=False):', 'def tree_stats(root, key_names=False, live=False):\n    events.append("stats")')
    def run(action, *args):
        sys.argv = ['backup', action, str(data), str(backup), *args, *(['1490'] if action == 'precopy' else [])]
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            exec(instrumented, {'events': events})
        return out.getvalue().strip()
    def tree(base):
        return {str(p.relative_to(base)): p.read_bytes() if p.is_file() else None for p in sorted(base.rglob('*'))}
    staging = pathlib.Path(run('stage'))
    for action in ['precopy', 'snapshot']:
        events.clear()
        run(action, str(staging))
        if action == 'precopy':
            assert events.count('sync') == 1 and 'global' not in events, events
            assert events.count('file') == 2, events
            assert events.count('dir') == 1, events
            assert 'copy' not in events[events.index('sync'):], events
        else:
            assert 'sync' not in events and 'global' not in events, events
            assert events.count('file') == 2, events
            assert events.count('stats') == 0, events
        for name in ['celld', 'seaweedfs']:
            assert tree(staging/name) == tree(data/name), 'Staging differs from source'
        (data/'celld/added').write_bytes(b'added' + bytes(len(payloads)))
    retained = data/'celld/retained'
    retained.write_bytes(b'good')
    os.utime(retained, ns=(10**18, 10**18))
    for mode, reason in [('failed', 'exit:1'), ('missing', 'ENOENT'), ('io', 'io-error'), ('exception', 'io-error')]:
        staging = pathlib.Path(run('stage'))
        events.clear()
        warnings = io.StringIO()
        with contextlib.redirect_stderr(warnings):
            assert run('precopy', str(staging)) == 'BACKUP_PRECOPY_DONE'
        assert warnings.getvalue().splitlines() == [f'BACKUP_SYNC_FALLBACK reason={reason} action=global-sync']
        assert [e for e in events if e in ('sync', 'global')] == ['sync', 'global']
        if mode == 'failed':
            damaged = staging/'celld/retained'
            damaged.write_bytes(b'evil')
            os.utime(damaged, ns=(10**18, 10**18))
        run('snapshot', str(staging))
        if mode != 'failed':
            run('pack', str(staging))
            assert (staging/'archive.json').is_file()
        else:
            try:
                run('pack', str(staging))
                raise AssertionError('Damaged precopy became publishable')
            except RuntimeError as error:
                assert str(error) == 'Full snapshot content mismatch', str(error)
                assert not (staging/'archive.json').exists()
    print('SYNC_ONCE_PASSED')
`;

it.effect.prop(
  "precopy syncs its filesystem once, warns and falls back on failure, and refuses to publish damaged bytes",
  {
    payloads: Arbitrary.schema(
      Schema.Array(Schema.Uint8Array).check(Schema.isMaxLength(12))
    ),
  },
  ({ payloads }) =>
    Effect.gen(function* syncOnce() {
      const shell = yield* localExec;

      const result = yield* shell.exec([
        "python3",
        "-c",
        fixture,
        backupScript,
        JSON.stringify(
          payloads.map((payload) => Buffer.from(payload).toString("base64"))
        ),
      ]);

      expect(result.stdout.trim()).toBe("SYNC_ONCE_PASSED");
      expect(result.code).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 } }
);
