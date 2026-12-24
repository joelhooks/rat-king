import { it } from "@effect/vitest";
import {
  Arbitrary,
  Clock,
  Duration,
  Effect,
  Exit,
  Fiber,
  Logger,
  Schema,
} from "effect";
import { expect } from "vitest";

import {
  packLimit,
  runBackup,
  settleDelay,
} from "../../../stacks/nest/backup.ts";
import { publishReceiptFrom } from "../../../stacks/nest/health.ts";
import { advanceClock } from "./backup-clock.ts";

const name = "20000102T030405.123456Z-0123456789abcdef0123456789abcdef";

const staging = "/srv/example/.mailbox-backup-0123456789abcdef0123456789abcdef";

const outputs = new Map([
  [
    "preflight",
    'BACKUP_PREFLIGHT_PASSED {"celld":{"bytes":2048},"seaweedfs":{"bytes":2048}}',
  ],
  ["pack", "4096"],
  ["share-commit", name],
  ["share-open", `.mailbox-publish-${name}`],
  ["stage", staging],
]);

const labelOf = (argv: readonly string[]) => {
  if (argv[0] === "curl") {
    return "health";
  }

  if (argv[0] === "systemctl") {
    return `${argv[2]} ${argv[3]}`;
  }

  return argv[0] === "python3" ? (argv[3] ?? "unknown") : "other";
};

it.effect.prop(
  "cells pack waits for health and settle, then uses the captured snapshot size rather than the compressed archive size",
  {
    bytes: Arbitrary.schema(
      Schema.Int.check(
        Schema.isBetween({
          maximum: 200 * 1_073_741_824,
          minimum: 42 * 1_073_741_824,
        })
      )
    ),
    refusals: Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 8, minimum: 0 }))
    ),
  },
  ({ bytes, refusals }) =>
    Effect.gen(function* settleGate() {
      const calls: { label: string; at: number }[] = [];
      let asked = 0;

      const shell = {
        exec: Effect.fn("SettleModel.exec")(function* exec(
          argv: readonly string[]
        ) {
          const label = labelOf(argv);
          calls.push({ at: yield* Clock.currentTimeMillis, label });

          if (label === "health") {
            asked += 1;

            return { code: asked > refusals ? 0 : 22, stdout: "" };
          }

          if (label === "snapshot") {
            return {
              code: 0,
              stdout: `BACKUP_SNAPSHOT_CAPTURED ${JSON.stringify({
                celld: { bytes: Math.floor(bytes / 2) },
                seaweedfs: { bytes: Math.ceil(bytes / 2) },
                timing: { coldCopy: false, copiedBytes: bytes, loadNs: 1 },
              })}`,
            };
          }

          if (label === "pack") {
            yield* Effect.sleep(Duration.minutes(46));
          }

          return { code: 0, stdout: outputs.get(label) ?? "" };
        }),
      };

      const fiber = yield* Effect.forkChild(
        runBackup(shell, {
          backupRoot: "/mnt/example",
          commit: "invented",
          dataRoot: "/srv/example",
          healthUrl: "http://127.0.0.1:1/health",
          home: "/home/example",
          target: "cells",
          version: "invented",
        })
      );

      yield* Effect.forkChild(advanceClock);
      yield* Fiber.join(fiber);

      const labels = calls.map((call) => call.label);
      const packed = calls[labels.indexOf("pack")];
      const answered = calls.findLast((call) => call.label === "health");

      expect(asked).toBe(refusals + 1);
      expect(labels).not.toContain("publish-gate");
      expect(labels.lastIndexOf("health")).toBeLessThan(labels.indexOf("pack"));
      expect(labels.indexOf("start rat-king-celld.service")).toBeLessThan(
        labels.indexOf("health")
      );
      expect((packed?.at ?? 0) - (answered?.at ?? 0)).toBeGreaterThanOrEqual(
        Duration.toMillis(settleDelay)
      );
    })
);

it.effect.prop(
  "mailbox gates only after recovery disarms, records quiet or a bounded timeout, and never extends pack for pauses",
  {
    bytes: Arbitrary.schema(
      Schema.Int.check(
        Schema.isBetween({ maximum: 300 * 1_073_741_824, minimum: 1 })
      )
    ),
    quietMs: Arbitrary.schema(
      Schema.Int.check(
        Schema.isBetween({ maximum: 1_799_999, minimum: 180_000 })
      )
    ),
    stuck: Arbitrary.schema(Schema.Boolean),
    timeout: Arbitrary.schema(Schema.Boolean),
  },
  ({ bytes, quietMs, timeout, stuck }) =>
    Effect.gen(function* mailboxGate() {
      const journal: string[] = [];
      const calls: string[] = [];
      const guarded: string[] = [];
      const expectedMs = timeout ? 1_800_000 : quietMs;
      let interruptedAt: number | undefined;

      const logger = Logger.layer([
        Logger.make(({ message }) => {
          journal.push(
            (Array.isArray(message) ? message : [message]).join(" ")
          );
        }),
      ]);

      const shell = {
        exec: Effect.fn("PublishGate.exec")(function* exec(
          argv: readonly string[]
        ) {
          const label = labelOf(argv);
          calls.push(label);

          if (argv.at(-1) === "--guard-publish") {
            guarded.push(label);
          }

          if (label === "snapshot") {
            return {
              code: 0,
              stdout: JSON.stringify({
                celld: { bytes: 1 },
                seaweedfs: { bytes: bytes - 1 },
              }),
            };
          }

          if (label === "publish-gate") {
            expect(argv[7]).toBe("https://example.invalid/health");
            yield* timeout
              ? Effect.never
              : Effect.sleep(Duration.millis(quietMs));

            return { code: 0, stdout: "BACKUP_QUIET" };
          }

          if (label === "pack") {
            expect(yield* Clock.currentTimeMillis).toBe(expectedMs);

            if (stuck) {
              return yield* Effect.never.pipe(
                Effect.onInterrupt(() =>
                  Effect.gen(function* packInterrupted() {
                    interruptedAt = yield* Clock.currentTimeMillis;
                  })
                )
              );
            }
          }

          if (label === "pack-pauses") {
            return { code: 0, stdout: "17\n" };
          }

          if (label === "share-manifest") {
            expect(argv[10]).toBe(
              JSON.stringify({ timedOut: timeout, waitedMs: expectedMs })
            );
          }

          return { code: 0, stdout: outputs.get(label) ?? "" };
        }),
      };

      const fiber = yield* runBackup(shell, {
        backupRoot: "/mnt/example",
        commit: "invented",
        dataRoot: "/srv/example",
        healthUrl: "https://example.invalid/health",
        home: "/home/example",
        version: "invented",
      }).pipe(Effect.provide(logger), Effect.forkChild);

      yield* Effect.forkChild(advanceClock);
      const exit = yield* Fiber.await(fiber);
      expect(Exit.isFailure(exit)).toBe(stuck);
      expect(journal.join("\n")).toContain("BACKUP_PACK pauses=17");
      expect(calls.indexOf("publish-gate")).toBeGreaterThan(
        calls.indexOf("disarm")
      );
      expect(guarded).toEqual(
        stuck
          ? ["pack"]
          : [
              "pack",
              "local-gzip-test",
              "share-copy",
              "share-verify",
              "share-gzip-test",
            ]
      );
      expect(publishReceiptFrom(journal.join("\n"))).toEqual({
        publishPauses: 0,
        publishTimedOut: timeout,
        publishWaitMs: expectedMs,
      });

      if (stuck) {
        expect(interruptedAt).toBe(
          expectedMs + Duration.toMillis(packLimit(bytes))
        );
        expect(String(exit)).toContain("Backup step timed out");
        expect(calls).not.toContain("share-open");
      }
    })
);
