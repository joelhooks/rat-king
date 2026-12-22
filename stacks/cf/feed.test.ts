import { NodeServices } from "@effect/platform-node";
import { expect, it } from "@effect/vitest";
import { Clock, Effect, FileSystem, Path, Schema, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { pendingKey } from "../../apps/mailbox/src/replica.ts";
import { Inventory } from "./feed.ts";
import { beacon, harness, mark, object, standin } from "./standin.ts";

const stamp = (n: number, suffix: number) =>
  String(1_800_000_000_000_000_000n + BigInt(n + suffix));

const cell = {
  binding: "AUTH_TOKENS",
  name: "did:web:cfpreview-service.test.invalid",
  scope: "AuthTokens:abc",
} as const;

it.prop(
  "the relay refuses an inventory containing a prunable issuer before processing any cells",
  { position: Schema.Boolean },
  ({ position }) => {
    const issuer = {
      binding: "ISSUER",
      name: "issuer",
      scope: "Issuer:issuer",
    };

    expect(
      Schema.is(Inventory)(position ? [cell, issuer] : [issuer, cell])
    ).toBe(false);
  }
);

const phases = [
  "image",
  "journal",
  "pointer",
  "object",
  "published",
  "cleanup",
  "cursor",
];

it.live.prop(
  "every interrupted relay boundary recovers before a different window and cursor replay, and a lost or skipped object rebuilds from the whole chain",
  { suffix: Schema.Int.check(Schema.isBetween({ maximum: 999, minimum: 1 })) },
  ({ suffix }) =>
    Effect.gen(function* crashes() {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const dir = yield* fs.makeTempDirectoryScoped();

      for (const binary of ["rclone", "replica-restore"]) {
        yield* fs.writeFileString(path.join(dir, binary), standin, {
          mode: 0o700,
        });
      }

      const inventory = path.join(dir, "inventory");
      yield* fs.writeFileString(inventory, JSON.stringify([cell]));

      const line = (n: number) =>
        JSON.stringify(
          {
            directory: `/buckets/faux-cells/cells/${cell.scope}/ltx/e1/0000`,
            eventNotification: { newEntry: { name: object(n) } },
            tsNs: stamp(n, suffix),
          },
          null,
          n % 2 === 0 ? 2 : 0
        );

      for (const phase of phases) {
        const root = path.join(dir, phase);
        const target = path.join(root, "target:rat-king-replica-snapshots");

        const source = path.join(
          root,
          `source:faux-cells/cells/${cell.scope}/ltx/e1/0000`
        );

        yield* fs.makeDirectory(target, { recursive: true });
        yield* fs.writeFileString(
          path.join(target, "contract"),
          beacon(yield* Clock.currentTimeMillis)
        );
        yield* fs.makeDirectory(source, { recursive: true });

        for (const n of [2, 3]) {
          yield* fs.writeFileString(path.join(source, object(n)), "{}");
        }

        const run = (
          mode: string,
          steps: number[],
          interrupt = "",
          mailbox = "",
          discard = false,
          whole = mode === "reseed" ? 2 : 1
        ) =>
          spawner.exitCode(
            ChildProcess.make(
              process.execPath,
              ["--input-type=module", "-e", harness, "feed", mode],
              {
                cwd: import.meta.dirname,
                env: {
                  INTERRUPT: interrupt,
                  MAILBOX: mailbox,
                  PATH: `${dir}:${process.env.PATH}`,
                  REPLICA_DISCARD_APPROVED: String(discard),
                  REPLICA_FEED_APPROVED: "true",
                  REPLICA_INVENTORY: inventory,
                  REPLICA_SCRATCH: root,
                  SEED_MARK: String(whole),
                },
                stderr: "inherit",
                stdin: Stream.succeed(
                  new TextEncoder().encode(steps.map(line).join("\n"))
                ),
                stdout: "ignore",
              }
            )
          );

        expect(yield* run("seed", [])).toBe(0);
        expect(yield* run("tail", [2], phase), phase).toBe(77);
        expect(yield* run("tail", [2, 3, 3]), phase).toBe(0);
        expect(yield* fs.readFileString(path.join(root, "resume-ns"))).toBe(
          stamp(3, suffix)
        );

        const expected = [
          pendingKey({ ...cell, previous: null, watermark: mark(1) }),
          pendingKey({
            ...cell,
            previous: phase === "image" ? mark(1) : mark(2),
            watermark: mark(3),
          }),
        ];

        if (phase !== "image") {
          expected.push(
            pendingKey({ ...cell, previous: mark(1), watermark: mark(2) })
          );
        }

        const keys = (yield* fs.readDirectory(target, {
          recursive: true,
        })).filter(
          (key) => key.startsWith("pending/") && key.split("/").length === 4
        );

        expect(keys.toSorted()).toEqual(expected.toSorted());

        const before = keys.length;

        expect(yield* run("tail", [5, 4], "", "", false, 6)).toBe(0);
        expect(yield* fs.readFileString(path.join(root, "resume-ns"))).toBe(
          stamp(4, suffix)
        );

        const rebuilt = (yield* fs.readDirectory(target, {
          recursive: true,
        })).filter(
          (key) => key.startsWith("pending/") && key.split("/").length === 4
        );

        expect(rebuilt.length).toBe(before + 1);
        expect(rebuilt).toContain(
          pendingKey({ ...cell, previous: mark(3), watermark: mark(6) })
        );

        if (phase === "cursor") {
          const mailbox = {
            binding: "MAILBOX",
            name: "did:web:cfpreview-reseed.test.invalid",
            scope: "Mailbox:abc",
          } as const;

          yield* fs.writeFileString(inventory, JSON.stringify([mailbox]));
          yield* fs.makeDirectory(
            path.join(root, "source:faux-cells/cells/Mailbox:abc/ltx"),
            { recursive: true }
          );
          expect(yield* run("seed", [], "", mailbox.name)).toBe(0);
          const cold = path.join(target, "cold", mailbox.name);
          const baseline = yield* fs.readFileString(cold);
          expect(yield* run("reseed", [], "pointer", mailbox.name)).toBe(1);
          expect(yield* run("reseed", [], "pointer", mailbox.name, true)).toBe(
            77
          );
          expect(yield* run("seed", [], "", mailbox.name)).toBe(1);
          expect(yield* run("seed", [], "", mailbox.name, true)).toBe(1);
          expect(yield* run("seed", [], "", mailbox.name, true, 2)).toBe(0);

          const key = pendingKey({
            ...mailbox,
            previous: null,
            watermark: mark(2),
          });

          const envelope = yield* fs.readFileString(path.join(target, key));
          expect(envelope).toContain(
            JSON.stringify('"previous":null').slice(1, -1)
          );
          expect(yield* fs.readFileString(cold)).toBe(baseline);
        }
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 2 }, timeout: 240_000 }
);
