import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Arbitrary,
  Clock,
  ConfigProvider,
  Context,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Schedule,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { observeAttempt } from "../../../stacks/nest/ship-attempt.ts";
import { StoreSyncReceipt } from "../../../stacks/nest/ship-config.ts";
import { shipResultNotice } from "../../../stacks/nest/ship-notice.ts";
import {
  answerWithinSeconds,
  recordStoreSync,
  storeSyncLayer,
  storeSyncPath,
  syncLimitSeconds,
  syncScript,
  syncStore,
} from "../../../stacks/nest/store-sync.ts";
import { AfterPublish } from "../src/after-publish.ts";
import { HostError, testLayer } from "../src/host-shell.ts";
import type { Interface } from "../src/host-shell.ts";
import { Host } from "../src/host.ts";
import { localExec } from "../src/local-exec.ts";

const sha = "c".repeat(40);

const Remote = Schema.Literals([
  "synced",
  "failed",
  "unfinished",
  "no answer",
  "nonsense",
  "ssh failed",
]);

const Moment = Schema.Struct({
  day: Schema.Int.check(Schema.isBetween({ maximum: 400, minimum: 0 })),
  milli: Schema.Int.check(Schema.isBetween({ maximum: 59_999, minimum: 0 })),
  minute: Schema.Int.check(Schema.isBetween({ maximum: 1439, minimum: 0 })),
  remote: Remote,
});

const answers = (remote: typeof Remote.Type): ReturnType<Interface["exec"]> => {
  if (remote === "no answer") {
    return Effect.never;
  }

  if (remote === "ssh failed") {
    return Effect.fail(new HostError({ operation: "ssh", reason: "down" }));
  }

  return Effect.succeed({
    code: 0,
    stdout:
      remote === "nonsense"
        ? "Traceback"
        : JSON.stringify({ durationSeconds: 0.3, outcome: remote }),
  });
};

const syncAt = Effect.fn("Test.syncAt")(function* syncAt({
  day,
  milli,
  minute,
  remote,
}: typeof Moment.Type) {
  const asked: string[] = [];
  yield* TestClock.setTime((day * 1440 + minute) * 60_000 + milli);
  const start = yield* Clock.currentTimeMillis;

  const fiber = yield* Effect.forkChild(
    syncStore(
      {
        exec: (argv) => {
          asked.push(argv.slice(3).join(" "));

          return answers(remote);
        },
      },
      "/data/example/seaweedfs"
    )
  );

  yield* TestClock.adjust("2 minutes");
  expect(fiber.pollUnsafe()).toBeDefined();
  const receipt = yield* Fiber.join(fiber);
  const quiet = minute >= 570 && minute < 825;

  expect(receipt.at * 1000).toBeCloseTo(start, 0);
  expect(asked).toEqual(quiet ? [] : ["/data/example/seaweedfs 120 100"]);

  const answered =
    remote === "synced" || remote === "unfinished" ? remote : "failed";

  expect(receipt.outcome).toBe(quiet ? "skipped" : answered);
  expect("durationSeconds" in receipt).toBe(!quiet);

  return true;
});

it.effect(
  "outside the backup's hours the store is synced once and every answer, or none, gives a receipt within two minutes; inside them it is left alone",
  () =>
    Effect.gen(function* everyMoment() {
      for (const remote of Remote.literals) {
        for (const minute of [569, 570, 824, 825]) {
          yield* syncAt({ day: 1, milli: 0, minute, remote });
        }
      }

      const result = yield* Arbitrary.checkEffect(
        Arbitrary.schema(Moment),
        syncAt,
        { runs: 200 }
      );

      expect(result._tag, Arbitrary.formatCheckFailure(result)).toBe("Passed");
    })
);

const stub = String.raw`#!/bin/sh
printf '%s ' "$@" > "$ROOT/part"
mv "$ROOT/part" "$ROOT/seen"
while [ -e "$ROOT/hold" ]; do sleep 0.05; done
sleep 0.1
exit "$CODE"
`;

const scriptRun = Effect.fn("Test.scriptRun")(function* scriptRun(input: {
  readonly answerWithin: number;
  readonly code: number;
  readonly holds: boolean;
  readonly limit: number;
}) {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  yield* fs.makeDirectory(`${root}/bin`);
  yield* fs.writeFileString(`${root}/bin/sync`, stub);
  yield* fs.chmod(`${root}/bin/sync`, 0o700);

  if (input.holds) {
    yield* fs.writeFileString(`${root}/hold`, "");
  }

  const shell = yield* localExec;
  const start = yield* Clock.currentTimeMillis;

  const result = yield* shell.exec([
    "env",
    `PATH=${root}/bin:/usr/bin:/bin`,
    `ROOT=${root}`,
    `CODE=${input.code}`,
    "python3",
    "-c",
    syncScript,
    `${root}/a store`,
    String(input.limit),
    String(input.answerWithin),
  ]);

  const tookMillis = (yield* Clock.currentTimeMillis) - start;

  const answer = yield* Schema.decodeEffect(
    Schema.fromJsonString(
      Schema.Struct({
        durationSeconds: Schema.Finite,
        outcome: Schema.String,
        reason: Schema.optionalKey(Schema.String),
      })
    )
  )(result.stdout);

  expect(result.code).toBe(0);

  if (answer.reason !== "sync ended with code 124") {
    const seen = yield* fs
      .readFileString(`${root}/seen`)
      .pipe(Effect.retry(Schedule.spaced("50 millis")));

    expect(seen).toBe(`-f ${root}/a store `);
  }

  return { ...answer, tookMillis };
}, Effect.scoped);

it.live(
  "the remote step reports what sync did, and answers while a stuck sync is still running",
  () =>
    Effect.gen(function* realScript() {
      expect(answerWithinSeconds).toBeLessThan(syncLimitSeconds);

      const ample = { answerWithin: 60, limit: 60 };
      const done = yield* scriptRun({ ...ample, code: 0, holds: false });
      expect(done).toMatchObject({ outcome: "synced" });
      expect(done.durationSeconds).toBeGreaterThanOrEqual(0.1);

      expect(
        yield* scriptRun({ ...ample, code: 3, holds: false })
      ).toMatchObject({
        outcome: "failed",
        reason: "sync ended with code 3",
      });

      const stuck = yield* scriptRun({
        ...ample,
        answerWithin: 0.3,
        code: 0,
        holds: true,
      });

      expect(stuck).toMatchObject({
        outcome: "unfinished",
        reason: "sync still running after 0.3 s",
      });
      expect(stuck.tookMillis).toBeLessThan(ample.limit * 1000);

      expect(
        yield* scriptRun({ ...ample, code: 0, holds: true, limit: 0.3 })
      ).toMatchObject({
        outcome: "failed",
        reason: "sync ended with code 124",
      });
    }).pipe(Effect.provide(NodeServices.layer))
);

const Written = Schema.Union([StoreSyncReceipt, Schema.String, Schema.Null]);

const withEvents = <A, E, R>(use: (events: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* attemptFolder() {
    const fs = yield* FileSystem.FileSystem;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
    const events = `${root}/restart-events.jsonl`;
    yield* fs.writeFileString(events, "");

    return yield* use(events);
  }).pipe(Effect.scoped);

it.live(
  "whatever the sync record holds, the release's own verdict stays the same, and only a sync that did not succeed adds a warning to the notice",
  () =>
    Effect.gen(function* everyRecord() {
      const judged = (written: typeof Written.Type) =>
        withEvents((events) =>
          Effect.gen(function* judge() {
            const fs = yield* FileSystem.FileSystem;
            const result = { code: 0, stderrTail: "" };
            const plain = yield* observeAttempt(events, result);
            const valid = Schema.is(StoreSyncReceipt)(written);

            if (valid) {
              yield* recordStoreSync(events, written);
            } else if (written !== null) {
              yield* fs.writeFileString(
                storeSyncPath(events),
                `${written} not a record`
              );
            }

            const verdict = yield* observeAttempt(events, result);
            expect(verdict).toEqual(
              valid
                ? {
                    ...plain,
                    storeSync: yield* Schema.decodeEffect(
                      Schema.fromJsonString(StoreSyncReceipt)
                    )(JSON.stringify(written)),
                  }
                : plain
            );

            const notice = shipResultNotice({
              ...verdict,
              end: 2,
              sha,
              start: 1,
            });

            expect(notice.includes("WARNING")).toBe(
              valid &&
                (written.outcome === "failed" ||
                  written.outcome === "unfinished")
            );

            return true;
          })
        );

      const result = yield* Arbitrary.checkEffect(
        Arbitrary.schema(Written),
        judged,
        { runs: 60 }
      );

      expect(result._tag, Arbitrary.formatCheckFailure(result)).toBe("Passed");
    }).pipe(Effect.provide(NodeServices.layer))
);

it.live(
  "only a fleet release with a ship attempt syncs, on the store's own folder, and a record that cannot be written does not fail it",
  () =>
    withEvents((events) =>
      Effect.gen(function* everyStage() {
        const fs = yield* FileSystem.FileSystem;
        const asked: string[] = [];

        const node = {
          dataRoot: "/data/example",
          home: "/home/example",
          ssh: "example",
          tailnetIPv4: "203.0.113.10",
        };

        const after = (stage: string, record?: string) =>
          Effect.gen(function* afterPublish() {
            asked.length = 0;

            const settings = new Map([
              ["RAT_KING_LIVE_NODE", "example"],
              ["RAT_KING_STAGE", stage],
            ]);

            if (record !== undefined) {
              settings.set(
                "RAT_KING_SHIP_ATTEMPT",
                JSON.stringify({
                  events: record,
                  restart: {
                    lock: "/lock",
                    marker: "/marker",
                    unit: "celld.service",
                    units: ["celld.service"],
                  },
                  sha,
                })
              );
            }

            yield* Context.get(
              yield* Layer.build(
                storeSyncLayer.pipe(
                  Layer.provide([
                    Layer.succeed(Host, { node: () => Effect.succeed(node) }),
                    testLayer({
                      exec: (argv) => {
                        asked.push(argv[3] ?? "");

                        return answers("synced");
                      },
                      mkdir: () => Effect.void,
                      purgeRoots: [],
                      read: () => Effect.die("Unexpected file read"),
                      remove: () => Effect.void,
                      rmdir: () => Effect.void,
                      stat: () => Effect.die("Unexpected file stat"),
                      write: () => Effect.void,
                    }),
                    ConfigProvider.layer(
                      ConfigProvider.fromUnknown(Object.fromEntries(settings))
                    ),
                  ])
                )
              ),
              AfterPublish
            ).run;

            return [...asked];
          }).pipe(Effect.scoped, Effect.provide(TestClock.layer()));

        expect(yield* after("fleet")).toEqual([]);
        expect(yield* after("pilot", events)).toEqual([]);
        expect(yield* fs.exists(storeSyncPath(events))).toBe(false);

        const folder = ["/data/example/seaweedfs"];
        expect(yield* after("fleet", `${events}/missing/x`)).toEqual(folder);
        expect(yield* after("fleet", events)).toEqual(folder);

        expect(
          yield* observeAttempt(events, { code: 0, stderrTail: "" })
        ).toMatchObject({
          storeSync: { durationSeconds: 0.3, outcome: "synced" },
        });
      })
    ).pipe(Effect.provide(NodeServices.layer))
);
