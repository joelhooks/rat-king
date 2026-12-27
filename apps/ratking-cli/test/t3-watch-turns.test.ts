import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Schema, Sink, Stream } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { t3 } from "../src/t3-wake.ts";
import { t3Record } from "./t3-record.ts";

const minute = 60_000;

const Minutes = Schema.Int.check(Schema.isBetween({ maximum: 20, minimum: 1 }));

const Turn = Schema.Struct({
  after: Minutes,
  during: Schema.Literals([
    "nothing",
    "nothing",
    "a person writes",
    "an agent writes",
    "a person answers",
    "a person answers in another thread",
    "a person presses Stop",
    "an agent presses Stop",
  ]),
  lasts: Minutes,
  starter: Schema.Literals([
    "a watch",
    "a watch",
    "a watch",
    "a watch",
    "a message with another id",
    "a person",
    "a person's app that chose a watch's id",
    "a schedule",
    "a system message with a watch's id",
    "a tool that chose a watch's id",
    "another notification with a watch's id",
    "the relay",
  ]),
});

const showing = (latestRunId: string | null) =>
  ChildProcessSpawner.make(() =>
    Effect.sync(() => {
      const stdout = Stream.succeed(
        new TextEncoder().encode(
          JSON.stringify({
            thread: {
              activeRunId: null,
              archived: false,
              latestRunId,
              pendingRequestCount: 0,
              status: latestRunId === null ? "idle" : "completed",
              threadId: "thread-1",
            },
          })
        )
      );

      return ChildProcessSpawner.makeHandle({
        all: stdout,
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        pid: ChildProcessSpawner.ProcessId(1),
        stderr: Stream.empty,
        stdin: Sink.drain,
        stdout,
        unref: Effect.succeed(Effect.void),
      });
    })
  );

it.effect.prop(
  "quiet time counts from the last turn that a watch didn't start or that a person used, and the proof still names the latest turn",
  [
    Arbitrary.schema(
      Schema.Struct({
        answersBetween: Schema.Boolean,
        quiet: Minutes,
        turns: Schema.Array(Turn).check(Schema.isMaxLength(6)),
        viaShow: Schema.Boolean,
        waited: Minutes,
      })
    ),
  ],
  ([{ answersBetween, quiet, turns, viaShow, waited }]) =>
    Effect.gen(function* quietFrom() {
      const record = yield* t3Record("thread-1");
      let now = 0;
      let active = 0;

      for (const { after, during, lasts, starter } of turns) {
        if (answersBetween) {
          record.answered(now + (after * minute) / 2);
        }

        now += after * minute;
        record.starts(starter, now);

        if (during === "a person writes") {
          record.writes("user");
        } else if (during === "an agent writes") {
          record.writes("agent");
        } else if (during === "a person answers") {
          record.answered(now + (lasts * minute) / 2);
        }

        if (during === "a person answers in another thread") {
          record.answered(now + (lasts * minute) / 2, "thread-2");
        } else if (during === "a person presses Stop") {
          record.stopped("a person", now + (lasts * minute) / 2);
        } else if (during === "an agent presses Stop") {
          record.stopped("an agent", now + (lasts * minute) / 2);
        }

        now += lasts * minute;
        record.ends(now);

        const used = [
          "a person writes",
          "a person answers",
          "a person presses Stop",
          "an agent presses Stop",
        ].includes(during);

        if (starter !== "a watch" || used) {
          active = now;
        }
      }

      if (viaShow) {
        record.backgroundWork();
      }

      now += waited * minute;
      yield* TestClock.adjust(now);

      const proof = yield* t3("fake-t3", record.base)
        .check("thread-1", quiet * minute)
        .pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            showing(record.latestRun())
          )
        );

      expect(proof?.quietSince).toBe(
        now - active >= quiet * minute ? active : undefined
      );
      expect(proof?.settledRun).toBe(
        proof === null
          ? undefined
          : (record.latestRun() ?? "initial:1970-01-01T00:00:00.000Z")
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 300 } }
);

it.effect.prop(
  "with a shorter wait set, only a thread no person used in the last hour gets it; any other waits as long as without the setting",
  [
    Arbitrary.schema(
      Schema.Struct({
        answersBetween: Schema.Boolean,
        stopsBetween: Schema.Literals(["nobody", "a person", "an agent"]),
        turns: Schema.Array(Turn).check(
          Schema.isMinLength(1),
          Schema.isMaxLength(6)
        ),
        unreadable: Schema.Literals([
          "nothing",
          "nothing",
          "answered requests",
          "Stops",
        ]),
        viaShow: Schema.Boolean,
        waited: Schema.Int.check(Schema.isBetween({ maximum: 70, minimum: 0 })),
      })
    ),
  ],
  ([{ answersBetween, stopsBetween, turns, unreadable, viaShow, waited }]) =>
    Effect.gen(function* quietForPeople() {
      const record = yield* t3Record("thread-1");
      const used: number[] = [];
      let now = 0;

      for (const { after, during, lasts, starter } of turns) {
        if (answersBetween) {
          used.push(now + (after * minute) / 2);
          record.answered(now + (after * minute) / 2);
        }

        if (stopsBetween !== "nobody" && record.latestRun() !== null) {
          record.stopped(stopsBetween, now + (after * minute) / 2);

          if (stopsBetween === "a person") {
            used.push(now + (after * minute) / 2);
          }
        }

        now += after * minute;
        record.starts(starter, now);

        if (during === "a person writes") {
          record.writes("user");
        } else if (during === "an agent writes") {
          record.writes("agent");
        } else if (during === "a person answers") {
          used.push(now + (lasts * minute) / 2);
          record.answered(now + (lasts * minute) / 2);
        } else if (during === "a person presses Stop") {
          record.stopped("a person", now + (lasts * minute) / 2);
        } else if (during === "an agent presses Stop") {
          record.stopped("an agent", now + (lasts * minute) / 2);
        }

        now += lasts * minute;
        record.ends(now);

        if (
          starter.startsWith("a person") ||
          during === "a person writes" ||
          during === "a person presses Stop"
        ) {
          used.push(now);
        }
      }

      if (viaShow) {
        record.backgroundWork();
      }

      now += waited * minute;
      yield* TestClock.adjust(now);

      const check = (quietMs: number, unusedQuietMs?: number) =>
        t3("fake-t3", record.base)
          .check("thread-1", quietMs, {
            hold: () => Effect.void,
            prioritySender: false,
            seat: "test-seat",
            unusedQuietMs,
          })
          .pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              showing(record.latestRun())
            )
          );

      const long = yield* check(15 * minute);
      const short = yield* check(2 * minute);

      if (unreadable === "answered requests") {
        record.db.exec(
          "ALTER TABLE orchestration_v2_projection_runtime_requests RENAME COLUMN resolved_at TO hidden"
        );
      } else if (unreadable === "Stops") {
        record.db.exec(
          "ALTER TABLE orchestration_v2_projection_turn_items RENAME COLUMN updated_at TO hidden"
        );
      }

      const unwatched = yield* check(15 * minute);

      const waitsLong =
        unreadable !== "nothing" || used.some((at) => at > now - 60 * minute);

      expect(yield* check(15 * minute, 2 * minute)).toEqual(
        waitsLong ? unwatched : short
      );
      expect(yield* check(15 * minute, 20 * minute)).toEqual(unwatched);
      expect(yield* check(0, 2 * minute)).toEqual(yield* check(0));
      expect(short === null && long !== null).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 300 } }
);

it.effect.each([
  ["pressed 50 minutes ago, 70 after its turn ended", 50, 120, "thread-1", 15],
  [
    "pressed 90 minutes ago in a turn that ended 50 ago",
    90,
    50,
    "thread-1",
    15,
  ],
  ["pressed 90 minutes ago in a turn that ended 80 ago", 90, 80, "thread-1", 2],
  ["pressed 50 minutes ago in another thread", 50, 120, "thread-2", 2],
] as const)(
  "with a shorter wait set, a Stop %s (%j, %j, %s) leaves a window of %j minutes",
  ([, pressed, ended, where, window]) =>
    Effect.gen(function* stopTimes() {
      const record = yield* t3Record("thread-1");
      const now = 300 * minute;
      record.starts("a schedule", 0);
      record.stopped("a person", now - pressed * minute, where);
      record.ends(now - ended * minute);
      record.starts("a schedule", now - 40 * minute);
      record.ends(now - 20 * minute);
      yield* TestClock.adjust(now);

      const proof = yield* t3("fake-t3", record.base)
        .check("thread-1", 15 * minute, {
          hold: () => Effect.void,
          prioritySender: false,
          seat: "test-seat",
          unusedQuietMs: 2 * minute,
        })
        .pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            showing(record.latestRun())
          )
        );

      expect(proof?.quietMs).toBe(window * minute);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "a queued message that a person takes back doesn't hide their longer turn, even after a watch's turn",
  () =>
    Effect.gen(function* takenBack() {
      const record = yield* t3Record("thread-1");
      record.starts("a person", 0);
      record.withdrawn(40 * minute);
      record.ends(60 * minute, 1);
      record.starts("a watch", 61 * minute);
      record.ends(62 * minute);

      const check = t3("fake-t3", record.base)
        .check("thread-1", 15 * minute)
        .pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            showing("run-3")
          )
        );

      yield* TestClock.adjust("74 minutes");
      expect(yield* check).toBeNull();
      yield* TestClock.adjust("1 minute");
      expect(yield* check).toMatchObject({
        quietSince: 60 * minute,
        settledRun: "run-3",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect("only the thread's own unanswered requests count as open", () =>
  Effect.gen(function* openOnly() {
    const record = yield* t3Record("thread-1");
    const open = t3("fake-t3", record.base).openRequests("thread-1");
    record.starts("a person", 0);
    record.answered(minute);
    record.asks("elsewhere", "thread-2");
    expect(yield* open).toEqual([]);
    record.asks("request-1");
    record.asks("request-2");
    expect(yield* open).toEqual(["request-1", "request-2"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "when the relay can't read who started a turn, a watch's turn counts as recent activity",
  () =>
    Effect.gen(function* unreadable() {
      const record = yield* t3Record("thread-1");
      record.starts("a watch", 30 * minute);
      record.ends(40 * minute);
      record.db.exec(
        "ALTER TABLE orchestration_v2_projection_messages DROP COLUMN run_id"
      );

      const check = t3("fake-t3", record.base)
        .check("thread-1", 15 * minute)
        .pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            showing("run-1")
          )
        );

      yield* TestClock.adjust("54 minutes");
      expect(yield* check).toBeNull();
      yield* TestClock.adjust("1 minute");
      expect(yield* check).toMatchObject({ quietSince: 40 * minute });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);
