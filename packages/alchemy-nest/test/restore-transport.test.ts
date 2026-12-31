import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, FileSystem, Layer, Schema } from "effect";
import { expect } from "vitest";

import { restoreJob } from "../../../stacks/nest/restore-job.ts";
import { fileRestoreReader } from "../../../stacks/nest/restore-reader.ts";
import {
  preflightRestore,
  restoreOwnedData,
} from "../../../stacks/nest/restore.ts";
import { HostShell } from "../src/host-shell.ts";
import { localExec } from "../src/local-exec.ts";
import { operatorBundle } from "../src/operator-build.ts";
import { layer } from "../src/ssh.ts";

const archive = `20260101T000000.000000Z-${"a".repeat(32)}`;

const runHelper = Effect.fn("Test.runHelper")(function* runHelper(
  helper: string,
  root: string,
  args: readonly string[] = []
) {
  const fs = yield* FileSystem.FileSystem;
  const shell = yield* localExec;
  const errors = `${root}/helper-errors`;

  const result = yield* shell.exec([
    "sh",
    "-c",
    'exec "$@" 2>"$0"',
    errors,
    "python3",
    "-I",
    `${import.meta.dirname}/${helper}`,
    root,
    ...args,
  ]);

  return { ...result, stderr: yield* fs.readFileString(errors) };
});

it.effect(
  "admission refuses concurrent claims, failed syncs and changed uploads",
  () =>
    Effect.gen(function* admission() {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped();
      const result = yield* runHelper("restore-admission-fixture.py", root);

      expect(result.stdout, result.stderr).toBe("CLAIM_OK\n");
      expect(result.code, result.stderr).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

for (const group of ["services", "filesystem"]) {
  it.effect(
    `restore ${group} faults: original pair survives the next backup stop; only proven pairs can recover`,
    () =>
      Effect.gen(function* faults() {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped();

        const runner = yield* operatorBundle(
          new URL("../../../stacks/nest/restore-runner.ts", import.meta.url)
            .pathname
        );

        yield* fs.writeFileString(`${root}/runner.mjs`, runner);
        yield* fs.writeFileString(
          `${root}/reader.py`,
          yield* fileRestoreReader
        );

        const result = yield* runHelper("restore-recovery-fixture.py", root, [
          process.execPath,
          group,
        ]);

        expect(result.stdout, result.stderr).toBe("PRE_MOVE_RECOVERY_OK\n");
        expect(result.code, result.stderr).toBe(0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000
  );
}

const fake = `#!/bin/sh
set -eu
for command; do :; done
printf %s "$command" | wc -c >> "$RESTORE_FIXTURE/lengths"
case "$command" in
  *'uname -s; id -u'*) printf 'Linux\\n1000\\n'; exit 0;;
  *archive-conflict*-runner.mjs*)
    if [ ! -f "$RESTORE_FIXTURE/starts" ]; then
      sh -c "$command" >/dev/null
      exit 255
    fi;;
  *restore-preflight*) echo '${archive}'; exit 0;;
  *-legacy.py*restore*data-root*) exit 0;;
esac
exec sh -c "$command"
`;

const withTransport = Effect.gen(function* transport() {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.makeTempDirectoryScoped();
  const home = `${root}/reader's home`;
  yield* fs.makeDirectory(`${home}/.config/rat-king`, { recursive: true });

  for (const [name, contents] of Object.entries({
    busctl: `#!/bin/sh
echo '{"type":"a(sbbsi)","data":[]}'
`,
    ssh: fake,
    systemctl: "#!/bin/sh\necho active\n",
    "systemd-run": '#!/bin/sh\necho start >> "$RESTORE_FIXTURE/starts"\n',
  })) {
    yield* fs.writeFileString(`${root}/${name}`, contents);
    yield* fs.chmod(`${root}/${name}`, 0o700);
  }

  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const before = {
        fixture: process.env.RESTORE_FIXTURE,
        path: process.env.PATH,
      };

      process.env.PATH = `${root}:${before.path ?? ""}`;
      process.env.RESTORE_FIXTURE = root;

      return before;
    }),
    (before) =>
      Effect.sync(() => {
        process.env.PATH = before.path;

        if (before.fixture === undefined) {
          delete process.env.RESTORE_FIXTURE;
        } else {
          process.env.RESTORE_FIXTURE = before.fixture;
        }
      })
  );

  const shell = yield* HostShell.pipe(
    Effect.provide(
      layer({
        dataRoot: "/srv/example-data",
        home: "/home/example",
        ssh: "example@zzexample",
        tailnetIPv4: "203.0.113.10",
      }).pipe(Layer.provide(NodeServices.layer))
    )
  );

  return { fs, home, root, shell };
});

it.effect.prop(
  "real SSH quoting leaves the file programs off argv; a lost response, repeated start and status reads launch exactly once",
  { suffix: Arbitrary.schema(Schema.Literals(["0", "1", "2", "3"])) },
  ({ suffix }) =>
    Effect.gen(function* check() {
      const { fs, home, root, shell } = yield* withTransport;
      const id = suffix.repeat(32);
      const flags = ["--archive", archive, "--request", id];

      const target = {
        backupRoot: `${root}/backup`,
        dataRoot: `${root}/data-root`,
        ipv4: "203.0.113.10",
        sidecar: false,
      };

      const request = yield* preflightRestore(
        shell,
        target.dataRoot,
        target.backupRoot,
        home
      );

      yield* restoreOwnedData(shell, target.dataRoot, request, home);

      const lost = yield* restoreJob(shell, home, flags, target).pipe(
        Effect.flip
      );

      expect(lost.reason).toContain("submission uncertain");
      yield* restoreJob(shell, home, flags, target);
      yield* restoreJob(shell, home, []);
      yield* restoreJob(shell, home, ["--request", id]);

      const conflicting = yield* restoreJob(
        shell,
        home,
        ["--archive", archive.replace("2026", "2027"), "--request", id],
        target
      ).pipe(Effect.flip);

      expect(conflicting.reason).toContain("archive conflict");

      const busy = yield* restoreJob(
        shell,
        home,
        ["--archive", archive, "--request", "b".repeat(32)],
        target
      ).pipe(Effect.flip);

      expect(busy.reason).toContain(`Restore ${id} is running`);
      expect(yield* fs.readFileString(`${root}/starts`)).toBe("start\n");

      const lengths = (yield* fs.readFileString(`${root}/lengths`))
        .trim()
        .split("\n")
        .map(Number);

      expect(Math.max(...lengths)).toBeLessThan(32 * 1024);
      const local = yield* localExec;

      const launched = yield* local.exec([
        "python3",
        "-I",
        `${import.meta.dirname}/restore-host-fixture.py`,
        `${home}/.config/rat-king/restores/${id}`,
        process.execPath,
      ]);

      expect(launched.stdout).toBe("INVENTED_RESTORE_OK\n");
      expect(launched.code).toBe(0);
      yield* restoreJob(shell, home, flags, target);
      expect(yield* fs.readFileString(`${root}/starts`)).toBe("start\n");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 2 } }
);
