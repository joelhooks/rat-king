import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { backupRetentionScript } from "../src/backup-retention-script.ts";
import { localExec } from "../src/local-exec.ts";

const fixture = String.raw`
import contextlib, hashlib, io, json, pathlib, runpy, sys, tarfile, tempfile
script, drill_path, fault, length = sys.argv[1:]
exec(script)
drill = runpy.run_path(drill_path)
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp).resolve()
    share = root/'share'
    share.mkdir()
    def publish(day):
        path = share / ('202601%02dT000000.000000Z-' % day + 'a'*32)
        path.mkdir()
        payload = bytes([day])*int(length)
        archive = path/'mailbox.tar.gz'
        trees = {}
        with tarfile.open(archive, 'w:gz') as stream:
            for name in ('celld', 'seaweedfs'):
                member = tarfile.TarInfo(name+'/object')
                member.size = len(payload)
                stream.addfile(member, io.BytesIO(payload))
                trees[name] = dict(bytes=len(payload), files=1, directories=0)
        digest = hashlib.sha256(archive.read_bytes()).hexdigest()
        (path/'manifest.json').write_text(json.dumps(dict(format=4, trees=trees,
            bytes={archive.name: archive.stat().st_size}, sha256={archive.name:digest})))
        return path
    copies = [publish(day) for day in range(1,11)]
    good, torn = copies[-2:]
    if fault == 'unpublished':
        (torn/'manifest.json').unlink()
        assert drill['select_archive'](share) == good
    elif fault == 'missing':
        (torn/'mailbox.tar.gz').unlink()
        try:
            drill['select_archive'](share)
        except RuntimeError as error:
            assert 'refusing fallback' in str(error)
        else:
            raise AssertionError('incomplete publication silently skipped')
    else:
        (torn/'mailbox.tar.gz').write_bytes(b'torn')
        isolated = root/'latest'
        isolated.mkdir()
        try:
            drill['restore_archive'](drill['select_archive'](share), isolated)
        except RuntimeError as error:
            assert 'checksum/size mismatch' in str(error)
        else:
            raise AssertionError('torn archive qualified')
        assert not (isolated/'celld').exists()
    log = io.StringIO()
    with contextlib.redirect_stdout(log):
        retention_run(share, good.name)
    if fault != 'truncated':
        assert 'reason=unknown-publication' in log.getvalue()
        assert sorted(share.iterdir()) == copies
    restored = root/'previous'
    restored.mkdir()
    drill['restore_archive'](good, restored)
    for tree in ('celld', 'seaweedfs'):
        assert (restored/tree/'object').read_bytes() == bytes([9])*int(length)
    print('PREVIOUS_READABLE')
`;

it.effect.prop(
  "retention preserves the last readable publication without passing off an older restore as the newest",
  [Schema.Int.check(Schema.isBetween({ maximum: 2048, minimum: 1 }))],
  ([length]) =>
    Effect.gen(function* verify() {
      const shell = yield* localExec;

      for (const fault of ["missing", "truncated", "unpublished"]) {
        const result = yield* shell.exec([
          "python3",
          "-c",
          fixture,
          backupRetentionScript,
          new URL("../../../stacks/nest/restore-drill.py", import.meta.url)
            .pathname,
          fault,
          String(length),
        ]);

        expect(result.code, result.stdout).toBe(0);
        expect(result.stdout.trim()).toBe("PREVIOUS_READABLE");
      }
    }).pipe(Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 4 } }
);
