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
    "someone presses Stop",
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
        } else if (during === "someone presses Stop") {
          record.stopped();
        }

        now += lasts * minute;
        record.ends(now);

        const used = [
          "a person writes",
          "a person answers",
          "someone presses Stop",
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
