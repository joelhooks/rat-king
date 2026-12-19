import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Duration, Effect, Exit, FileSystem, Schema } from "effect";
import { expect } from "vitest";

import { backupScript } from "../../../stacks/nest/backup-script.ts";
import { localArchivePath, runBackup } from "../../../stacks/nest/backup.ts";
import { localExec } from "../src/local-exec.ts";

const labelOf = (argv: readonly string[]) => {
  if (argv[0] === "systemctl") {
    return `${argv[2]} ${argv[3]}`;
  }

  if (argv[0] === "nice") {
    return argv[7]?.startsWith("/mnt/example/") === true
      ? "share-gzip-test"
      : "local-gzip-test";
  }

  return argv[3] ?? "unknown";
};

const fixture = String.raw`
import contextlib, io, pathlib, sys, tempfile
script, size = sys.argv[1], int(sys.argv[2])
with tempfile.TemporaryDirectory() as tmp:
    root = pathlib.Path(tmp).resolve()
    data = root / 'data'
    data.mkdir()
    outside = root / 'outside'
    outside.mkdir()
    (outside / 'keep').write_bytes(b'outside')
    stale = [data / ('.mailbox-backup-' + digit * 32) for digit in ['a', 'b']]
    for path in stale:
        path.mkdir()
        (path / 'partial').write_bytes(b'x' * size)
        (path / 'link').symlink_to(outside, target_is_directory=True)
    foreign = data / '.mailbox-backup-x'
    foreign.mkdir()
    (foreign / 'keep').write_bytes(b'foreign')
    link = data / ('.mailbox-backup-' + 'c' * 32)
    link.symlink_to(outside, target_is_directory=True)
    file = data / ('.mailbox-backup-' + 'd' * 32)
    file.write_bytes(b'file')
    def run(action, *args):
        sys.argv = ['backup', action, str(data), str(root / 'unused-share'), *map(str, args)]
        output = io.StringIO()
        with contextlib.redirect_stdout(output): exec(script, {})
        return output.getvalue().strip()
    output = run('prune-staging').splitlines()
    assert sorted(output) == sorted('BACKUP_STALE_STAGING_REMOVED ' + path.name + ' ' + str(size) for path in stale), output
    assert all(not path.exists() for path in stale)
    assert (foreign / 'keep').read_bytes() == b'foreign'
    assert link.is_symlink() and (outside / 'keep').read_bytes() == b'outside'
    assert file.read_bytes() == b'file'
    assert run('prune-staging') == ''
    current = pathlib.Path(run('stage'))
    (current / 'unknown-partial').write_bytes(b'partial')
    assert run('cleanup-staging', current) == 'BACKUP_STAGING_CLEANED'
    assert not current.exists()
    for refused in [foreign, link, file, outside, data / ('../outside/.mailbox-backup-' + 'e' * 32)]:
        try: run('cleanup-staging', refused)
        except RuntimeError: pass
        else: raise AssertionError('Foreign path accepted: ' + str(refused))
    print('STAGING_PASSED')
`;

it.effect.prop(
  "prune deletes only real exact-pattern staging directories and cleanup refuses foreign paths",
  {
    size: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 4096, minimum: 0 }))
    ),
  },
  ({ size }) =>
    Effect.gen(function* pruneContract() {
      const shell = yield* localExec;

      const result = yield* shell.exec([
        "python3",
        "-c",
        fixture,
        backupScript,
        String(size),
      ]);

      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe("STAGING_PASSED");
    }).pipe(Effect.provide(NodeServices.layer))
);

const published = "20000102T030405.123456Z-0123456789abcdef0123456789abcdef";

const asSeparateMount = (script: string, archiveRoot: string) =>
  [
    "import os as _os",
    "_stat = _os.stat",
    `_archive = ${JSON.stringify(archiveRoot)}`,
    "def _separate(path, *args, **kwargs):",
    "    info = _stat(path, *args, **kwargs)",
    "    return _os.stat_result([*list(info)[:2], info.st_dev + 1, *list(info)[3:]]) if str(path) == _archive else info",
    "_os.stat = _separate",
    "_os.path.ismount = lambda path: str(path) == _archive",
    script,
  ].join("\n");

it.effect.prop(
  "publication failures skip retention, retention errors preserve backup success, and every staged run cleans its own directory and archive directory",
  {
    fault: Arbitrary.schema(
      Schema.Literals([
        "precopy",
        "arm",
        "snapshot",
        "pack",
        "share-copy",
        "share-manifest",
        "share-verify",
        "cleanup",
        "retention",
        "local-gzip-test",
        "share-gzip-test",
      ])
    ),
    separate: Arbitrary.schema(Schema.Boolean),
  },
  ({ fault, separate }) =>
    Effect.gen(function* failureContract() {
      const fs = yield* FileSystem.FileSystem;

      const dataRoot = yield* fs
        .makeTempDirectoryScoped()
        .pipe(Effect.flatMap((path) => fs.realPath(path)));

      const archiveRoot = separate
        ? yield* fs
            .makeTempDirectoryScoped()
            .pipe(Effect.flatMap((path) => fs.realPath(path)))
        : undefined;

      const real = yield* localExec;
      const calls: string[] = [];
      const flags: boolean[] = [];
      const gzipPaths: string[] = [];
      let archiveMade = false;

      const units = new Map([
        ["rat-king-celld.service", true],
        ["rat-king-seaweedfs.service", true],
        ["rat-king-storage-grow.timer", true],
        ["rat-king-storage-retention.timer", true],
      ]);

      let staging = "";

      const shell = {
        exec: Effect.fn("StagingContract.exec")(function* exec(
          argv: readonly string[]
        ) {
          const label = labelOf(argv);

          calls.push(label);

          if (argv[0] === "python3") {
            flags.push(argv.includes(`--archive-root=${archiveRoot}`));
          }

          if (label === "local-gzip-test") {
            gzipPaths.push(argv[7] ?? "");
          }

          if (label === fault) {
            return { code: 1, stdout: "injected failure" };
          }

          if (["prune-staging", "stage", "cleanup-staging"].includes(label)) {
            const result = yield* real.exec(
              archiveRoot === undefined
                ? argv
                : argv.with(2, asSeparateMount(argv[2] ?? "", archiveRoot))
            );

            expect(result.code, `Real backup ${label} failed`).toBe(0);

            if (label === "stage") {
              staging = result.stdout.trim();
              archiveMade =
                archiveRoot !== undefined &&
                (yield* fs
                  .exists(
                    localArchivePath(staging, archiveRoot).replace(
                      /\/mailbox\.tar\.gz$/u,
                      ""
                    )
                  )
                  .pipe(Effect.orDie));
              yield* fs
                .writeFileString(`${staging}/partial`, "partial snapshot")
                .pipe(Effect.orDie);
            }

            return result;
          }

          if (
            argv[0] === "systemctl" &&
            argv[3] !== undefined &&
            (argv[2] === "start" || argv[2] === "stop")
          ) {
            units.set(argv[3], argv[2] === "start");
          }

          const outputs = new Map([
            [
              "preflight",
              'BACKUP_PREFLIGHT_PASSED {"celld":{"bytes":2048},"seaweedfs":{"bytes":2048}}',
            ],
            ["publish-gate", "BACKUP_QUIET"],
            ["pack", "4096"],
            [
              "snapshot",
              'BACKUP_SNAPSHOT_CAPTURED {"celld":{"bytes":2048},"seaweedfs":{"bytes":2048}}',
            ],
            ["share-open", `.mailbox-publish-${published}`],
            ["share-commit", published],
          ]);

          return { code: 0, stdout: outputs.get(label) ?? "" };
        }),
      };

      const exit = yield* runBackup(
        shell,
        {
          archiveRoot,
          backupRoot: "/mnt/example",
          commit: "invented",
          dataRoot,
          home: "/home/example",
          version: "invented",
        },
        Duration.zero
      ).pipe(Effect.exit);

      expect(Exit.isFailure(exit)).toBe(fault !== "retention");
      expect(staging).not.toBe("");
      expect(staging.slice(0, staging.lastIndexOf("/"))).toBe(dataRoot);
      expect(archiveMade).toBe(separate);
      expect(
        yield* fs.exists(
          localArchivePath(staging, archiveRoot).replace(
            /\/mailbox\.tar\.gz$/u,
            ""
          )
        )
      ).toBe(false);
      expect(flags).toEqual(flags.map(() => separate));
      expect(gzipPaths).toEqual(
        gzipPaths.map(() => localArchivePath(staging, archiveRoot))
      );
      expect(yield* fs.exists(staging)).toBe(false);
      expect([...units.values()]).toEqual([true, true, true, true]);
      expect(calls.indexOf("prune-staging")).toBeLessThan(
        calls.indexOf("preflight")
      );
      expect(calls.indexOf("cleanup-staging")).toBeGreaterThan(
        calls.indexOf(fault)
      );

      if (fault === "retention") {
        expect(calls.indexOf("retention")).toBeGreaterThan(
          calls.indexOf("cleanup")
        );
        expect(calls.indexOf("retention")).toBeGreaterThan(
          calls.indexOf("share-verify")
        );
        expect(calls.indexOf("retention")).toBeGreaterThan(
          calls.indexOf("share-gzip-test")
        );
      } else {
        expect(calls).not.toContain("retention");
      }

      if (["precopy", "arm"].includes(fault)) {
        expect(calls.filter((call) => call.startsWith("stop "))).toEqual([]);
      }

      if (fault === "snapshot") {
        expect(
          calls
            .slice(calls.indexOf(fault) + 1)
            .filter((call) => call.startsWith("start "))
        ).toEqual([
          "start rat-king-seaweedfs.service",
          "start rat-king-celld.service",
          "start rat-king-storage-grow.timer",
          "start rat-king-storage-retention.timer",
        ]);
        expect(calls.indexOf("cleanup-staging")).toBeGreaterThan(
          calls.indexOf("start rat-king-celld.service")
        );
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
