import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Exit, Schema } from "effect";
import { expect } from "vitest";

import { HostError } from "../../../packages/alchemy-nest/src/host-shell.ts";
import type { Interface } from "../../../packages/alchemy-nest/src/host-shell.ts";
import { nodeService, storeService } from "../../../stacks/nest/backup.ts";
import { restoreSnapshot } from "../../../stacks/nest/restore.ts";

const source = `20260101T000000Z-${"a".repeat(32)}`;

const local = `/state/.mailbox-restore-${"b".repeat(32)}`;

const aside = `.mailbox-restore-aside-20260101T000000Z-${"c".repeat(32)}`;

it.effect.prop(
  "restore validates the fetched location before stopping units and restarts storage before the node even when the swap fails",
  [
    Arbitrary.schema(
      Schema.Struct({
        malformed: Schema.Boolean,
        selected: Schema.Boolean,
        swapFails: Schema.Boolean,
      })
    ),
  ],
  ([input]) =>
    Effect.gen(function* restore() {
      const commands: (readonly string[])[] = [];

      const shell: Pick<Interface, "exec"> = {
        exec: (argv) =>
          Effect.sync(() => {
            commands.push(argv);

            if (argv[3] === "snapshot-fetch") {
              return {
                code: 0,
                stdout: input.malformed
                  ? `/untrusted/path ${source}`
                  : `${local} ${source}`,
              };
            }

            if (argv[3] === "snapshot-restore") {
              return input.swapFails
                ? { code: 1, stdout: "BACKUP_SNAPSHOT_ROLLED_BACK" }
                : { code: 0, stdout: `BACKUP_SNAPSHOT_RESTORED ${aside}` };
            }

            return { code: 0, stdout: "ok" };
          }),
      };

      const result = yield* restoreSnapshot(
        shell,
        "/data/example",
        "/backup/example",
        input.selected ? source : undefined
      ).pipe(Effect.exit);

      expect(Exit.isSuccess(result)).toBe(!input.malformed && !input.swapFails);
      expect(commands[0]?.slice(3)).toEqual([
        "snapshot-fetch",
        "/data/example",
        "/backup/example",
        ...(input.selected ? [source] : []),
      ]);

      if (input.malformed) {
        expect(commands).toHaveLength(1);
      } else {
        expect(
          commands
            .slice(1)
            .map((argv) =>
              argv[0] === "systemctl" ? argv.slice(2) : argv.slice(3)
            )
        ).toEqual([
          ["snapshot-verify", "/data/example", "/backup/example", local],
          ["stop", nodeService],
          ["stop", storeService],
          ["snapshot-restore", "/data/example", "/backup/example", local],
          ["start", storeService],
          ["is-active", storeService],
          ["start", nodeService],
          ["is-active", nodeService],
        ]);
      }
    }).pipe(Effect.provide(NodeServices.layer))
);

it.effect.each(["rollback-failed", "unexpected-exit", "transport-lost"])(
  "a %s outcome leaves both writers stopped",
  (outcome) =>
    Effect.gen(function* holdMailbox() {
      const calls: string[] = [];

      const shell: Pick<Interface, "exec"> = {
        exec: (argv) => {
          calls.push(
            argv[0] === "systemctl" ? (argv[2] ?? "") : (argv[3] ?? "")
          );

          if (argv[3] === "snapshot-fetch") {
            return Effect.succeed({ code: 0, stdout: `${local} ${source}` });
          }

          if (argv[3] === "snapshot-restore") {
            if (outcome === "transport-lost") {
              return Effect.fail(
                new HostError({ operation: "exec", reason: "Connection lost" })
              );
            }

            return Effect.succeed({
              code: 1,
              stdout:
                outcome === "rollback-failed"
                  ? `BACKUP_SNAPSHOT_ROLLBACK_FAILED /data/example/${aside}`
                  : "",
            });
          }

          return Effect.succeed({ code: 0, stdout: "" });
        },
      };

      const failure = yield* restoreSnapshot(
        shell,
        "/data/example",
        "/backup/example"
      ).pipe(Effect.flip);

      expect(calls).toEqual([
        "snapshot-fetch",
        "snapshot-verify",
        "stop",
        "stop",
        "snapshot-restore",
      ]);
      expect(failure.reason).toContain("mailbox left stopped");
      expect(failure.reason).toContain(
        outcome === "rollback-failed" ? `/data/example/${aside}` : local
      );
    }).pipe(Effect.provide(NodeServices.layer))
);
