import { fileURLToPath, URL } from "node:url";

import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Exit, FileSystem, Logger, Schema } from "effect";
import { expect } from "vitest";

import { HostError } from "../../../packages/alchemy-nest/src/host-shell.ts";
import type { Interface } from "../../../packages/alchemy-nest/src/host-shell.ts";
import { localExec } from "../../../packages/alchemy-nest/src/local-exec.ts";
import { nodeService, storeService } from "../../../stacks/nest/backup.ts";
import { fileRestoreReader } from "../../../stacks/nest/restore-reader.ts";
import { restoreSnapshot } from "../../../stacks/nest/restore.ts";

const fixture = fileURLToPath(
  new URL("restore-snapshot-fixture.py", import.meta.url)
);

const Restored = Schema.fromJsonString(
  Schema.Struct({
    code: Schema.Number,
    stderr: Schema.String,
    stdout: Schema.String,
  })
);

const restartCommands = [
  ["start", storeService],
  ["is-active", storeService],
  ["start", nodeService],
  ["is-active", nodeService],
];

const home = "/fixture/home";

const source = `20260101T000000.000000Z-${"a".repeat(32)}`;

it.effect.each([
  ["4", "success"],
  ["4", "checksum"],
  ["5", "success"],
  ["5", "sync-fallback"],
  ["5", "sync-io"],
  ["5", "sync-io-space"],
  ["5", "sync-io-quota"],
  ["5", "sync-io-readonly"],
  ["5", "sync-io-damaged"],
  ["4", "extra-line"],
  ["5", "extra-blank-line"],
  ["4", "cleanup-failure"],
  ["5", "cleanup-failure"],
  ["4", "rollback-failure"],
  ["4", "first-rename"],
  ["4", "forgotten-lock"],
  ["4", "lock-busy"],
] as const)("format %s locked restore: %s", ([format, fault]) =>
  Effect.gen(function* lockedRestore() {
    const local = yield* localExec;
    const fs = yield* FileSystem.FileSystem;
    const program = yield* fs.makeTempFileScoped();
    yield* fs.writeFileString(program, yield* fileRestoreReader);

    const journal: string[] = [];
    const commands: string[][] = [];

    const shell: Pick<Interface, "exec"> = {
      exec: (argv) => {
        if (argv[0] !== "python3") {
          commands.push(argv.slice(2));

          return Effect.succeed({ code: 0, stdout: "" });
        }

        expect(argv.slice(3)).toEqual([
          "snapshot-restore-locked",
          "/fixture/data",
          "/fixture/backup",
          `${home}/.config/rat-king/mailbox-backup.lock`,
          source,
        ]);

        expect(argv.slice(0, 3)).toEqual([
          "python3",
          "-I",
          "/fixture/reader.py",
        ]);

        return local.exec(["python3", fixture, program, format, fault]).pipe(
          Effect.map((child) => {
            expect(child.code).toBe(0);

            const result = Schema.decodeUnknownSync(Restored)(child.stdout);

            if (fault === "cleanup-failure") {
              expect(result.code).toBe(0);
              expect(result.stderr).toContain(
                "fixture post-swap cleanup failure"
              );
            }

            if (fault === "first-rename") {
              expect(result.stdout).toBe("BACKUP_SNAPSHOT_UNCHANGED\n");
            }

            if (fault === "rollback-failure") {
              expect(result.stdout).toMatch(
                /^BACKUP_SNAPSHOT_ROLLBACK_FAILED \/.+\n$/u
              );
            }

            if (fault === "extra-line" || fault === "extra-blank-line") {
              return {
                ...result,
                stdout:
                  result.stdout + (fault === "extra-line" ? "extra\n" : "\n"),
              };
            }

            return result;
          })
        );
      },
    };

    const result = yield* restoreSnapshot(
      shell,
      "/fixture/data",
      "/fixture/backup",
      home,
      source,
      "/fixture/reader.py"
    ).pipe(
      Effect.exit,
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

    expect(journal.join("\n")).not.toContain("/private/restore-fixture/");

    if (fault === "checksum") {
      expect(result).toHaveProperty(
        "cause.reasons.0.error.reason",
        expect.stringContaining("fetch-failed")
      );
      expect(journal.join("\n")).not.toContain("io-error");
    }

    if (fault.startsWith("sync-io")) {
      expect(journal).toContain(
        "BACKUP_SYNC_FAILED reason=io-error action=restore-stopped"
      );
      expect(result).toHaveProperty(
        "cause.reasons.0.error.reason",
        expect.stringMatching(
          /It did not stop mail or change any live mail data\. Check whether mail is running.*old disk error.*obtain approval.*treat the disk as faulty/u
        )
      );
    }

    if (fault === "sync-fallback") {
      expect(journal).toContain(
        "BACKUP_SYNC_FALLBACK reason=exit:1 action=global-sync"
      );
    }

    if (
      fault === "success" ||
      fault === "cleanup-failure" ||
      fault === "sync-fallback"
    ) {
      expect(Exit.isSuccess(result)).toBe(true);
      expect(commands).toEqual(restartCommands);
    } else {
      expect(Exit.isFailure(result)).toBe(true);

      if (fault === "first-rename") {
        expect(commands).toEqual(restartCommands);
        expect(result).toHaveProperty(
          "cause.reasons.0.error.reason",
          expect.stringContaining(
            "Snapshot swap did not begin. Staged backup retained at"
          )
        );
      } else {
        expect(commands).toEqual([]);
      }

      if (fault === "rollback-failure") {
        expect(result).toHaveProperty(
          "cause.reasons.0.error.reason",
          expect.stringMatching(
            /rollback failed; mailbox left stopped\. Inspect \/.*\.mailbox-restore-aside-/u
          )
        );
      }

      if (fault === "forgotten-lock") {
        expect(result).toHaveProperty(
          "cause.reasons.0.error.reason",
          expect.stringContaining("WRITER LOCK:")
        );
      }

      if (fault === "lock-busy") {
        expect(result).toHaveProperty(
          "cause.reasons.0.error.reason",
          expect.stringContaining("backup-lock-busy")
        );
      }
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect("transport loss does not restart the writers", () =>
  Effect.gen(function* holdMailbox() {
    const operations: string[] = [];

    const shell: Pick<Interface, "exec"> = {
      exec: (argv) => {
        operations.push(argv[3] ?? "");

        return Effect.fail(
          new HostError({ operation: "exec", reason: "Connection lost" })
        );
      },
    };

    const failure = yield* restoreSnapshot(
      shell,
      "/fixture/data",
      "/fixture/backup",
      home,
      source,
      "/fixture/reader.py"
    ).pipe(Effect.flip);

    expect(operations).toEqual(["snapshot-restore-locked"]);
    expect(failure.reason).toContain("mailbox not restarted");
  }).pipe(Effect.provide(NodeServices.layer))
);
