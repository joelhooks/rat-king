import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Logger, Schema, Sink, Stream } from "effect";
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
    "T3, to compact",
    "T3, to compact",
    "an older T3, to compact",
    "a person's app, to compact",
    "the server, to compact on a person's return",
    "a person typing /compact",
  ]),
});

const startsItself: ReadonlySet<string> = new Set([
  "T3, to compact",
  "a watch",
  "an older T3, to compact",
]);

const Look = Schema.Literals([
  "nobody",
  "nobody",
  "nobody",
  "a person",
  "a person, in an older T3",
  "a person, at another thread",
  "only T3 itself",
]);

type Recorded = Effect.Success<ReturnType<typeof t3Record>>;

const looks = (record: Recorded, who: typeof Look.Type, at: number) => {
  if (who === "a person") {
    record.visited(at);
  } else if (who === "a person, in an older T3") {
    record.visited(at, undefined, "thread.visited");
  } else if (who === "a person, at another thread") {
    record.visited(at, "thread-2");
  } else if (who === "only T3 itself") {
    record.marksItselfRead(at);
  }

  return who === "a person" || who === "a person, in an older T3";
};

const Unreadable = Schema.Literals([
  "nothing",
  "nothing",
  "answered requests",
  "Stops",
  "visits",
  "when a visit was",
  "any record of the thread",
]);

const hides = (record: Recorded, what: typeof Unreadable.Type) => {
  if (what === "answered requests") {
    record.db.exec(
      "ALTER TABLE orchestration_v2_projection_runtime_requests RENAME COLUMN resolved_at TO hidden"
    );
  } else if (what === "Stops") {
    record.db.exec(
      "ALTER TABLE orchestration_v2_projection_turn_items RENAME COLUMN updated_at TO hidden"
    );
  } else if (what === "visits") {
    record.db.exec("ALTER TABLE orchestration_events RENAME TO hidden");
  } else if (what === "when a visit was") {
    record.logs("thread.visit-recorded", "last Tuesday");
  } else if (what === "any record of the thread") {
    record.db.exec("UPDATE orchestration_events SET stream_id = 'thread-3'");
  }
};

const acts = (
  record: Recorded,
  during: (typeof Turn.Type)["during"],
  at: number
) => {
  if (during === "a person writes") {
    record.writes("user");
  } else if (during === "an agent writes") {
    record.writes("agent");
  } else if (during === "a person answers") {
    record.answered(at);
  } else if (during === "a person presses Stop") {
    record.stopped("a person", at);
  } else if (during === "an agent presses Stop") {
    record.stopped("an agent", at);
  }
};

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
  "quiet time counts from the last turn that neither a watch nor T3's own compaction started or that a person used, and the proof still names the latest turn",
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

        if (!startsItself.has(starter) || used) {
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
            showing(record.shownRun())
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
        looksAfter: Look,
        looksBetween: Look,
        looksDuring: Look,
        stopsBetween: Schema.Literals(["nobody", "a person", "an agent"]),
        turns: Schema.Array(Turn).check(
          Schema.isMinLength(1),
          Schema.isMaxLength(6)
        ),
        unreadable: Unreadable,
        viaShow: Schema.Boolean,
        waited: Schema.Int.check(Schema.isBetween({ maximum: 70, minimum: 0 })),
      })
    ),
  ],
  ([
    {
      answersBetween,
      looksAfter,
      looksBetween,
      looksDuring,
      stopsBetween,
      turns,
      unreadable,
      viaShow,
      waited,
    },
  ]) =>
    Effect.gen(function* quietForPeople() {
      const record = yield* t3Record("thread-1");
      const used: number[] = [];
      let now = 0;

      for (const { after, during, lasts, starter } of turns) {
        if (answersBetween) {
          used.push(now + (after * minute) / 2);
          record.answered(now + (after * minute) / 2);
        }

        if (looks(record, looksBetween, now + (after * minute) / 2)) {
          used.push(now + (after * minute) / 2);
        }

        if (stopsBetween !== "nobody" && record.latestRun() !== null) {
          record.stopped(stopsBetween, now + (after * minute) / 2);

          if (stopsBetween === "a person") {
            used.push(now + (after * minute) / 2);
          }
        }

        now += after * minute;
        record.starts(starter, now);

        acts(record, during, now + (lasts * minute) / 2);

        if (during === "a person answers") {
          used.push(now + (lasts * minute) / 2);
        }

        if (looks(record, looksDuring, now + (lasts * minute) / 2)) {
          used.push(now + (lasts * minute) / 2);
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

      if (looks(record, looksAfter, now + (waited * minute) / 2)) {
        used.push(now + (waited * minute) / 2);
      }

      now += waited * minute;
      yield* TestClock.adjust(now);

      const relay = t3("fake-t3", record.base);

      const check = (quietMs: number, unusedQuietMs?: number) =>
        relay
          .check("thread-1", quietMs, {
            hold: () => Effect.void,
            prioritySender: false,
            seat: "test-seat",
            unusedQuietMs,
          })
          .pipe(
            Effect.provideService(
              ChildProcessSpawner.ChildProcessSpawner,
              showing(record.shownRun())
            )
          );

      const long = yield* check(15 * minute);
      const short = yield* check(2 * minute);

      yield* check(15 * minute, 2 * minute);
      hides(record, unreadable);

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
            showing(record.shownRun())
          )
        );

      expect(proof?.quietMs).toBe(window * minute);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.each([
  ["2 minutes before a letter", 2, 15],
  ["59 minutes before it", 59, 15],
  ["61 minutes before it", 61, 2],
] as const)(
  "with a shorter wait set, a chat a person opened %s, 90 minutes after they last wrote, leaves a window of (%j ago) %j minutes",
  ([, ago, window]) =>
    Effect.gen(function* opened() {
      const record = yield* t3Record("thread-1");
      const now = 300 * minute;
      record.starts("a person", now - 95 * minute);
      record.ends(now - 90 * minute);
      record.visited(now - ago * minute);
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
            showing(record.shownRun())
          )
        );

      expect(proof?.quietMs).toBe(window * minute);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "a letter for a chat a person opened 3 minutes ago, 5 minutes after its last turn, waits until the chat has been idle 15 minutes",
  () =>
    Effect.gen(function* thisMorning() {
      const record = yield* t3Record("thread-1");
      const now = 200 * minute;
      record.starts("a person", now - 95 * minute);
      record.ends(now - 90 * minute);
      record.starts("the relay", now - 7 * minute);
      record.ends(now - 5 * minute);
      record.visited(now - 3 * minute);

      const check = t3("fake-t3", record.base)
        .check("thread-1", 15 * minute, {
          hold: () => Effect.void,
          prioritySender: false,
          seat: "test-seat",
          unusedQuietMs: 2 * minute,
        })
        .pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            showing(record.shownRun())
          )
        );

      yield* TestClock.adjust(now);
      expect(yield* check).toBeNull();
      yield* TestClock.adjust("599 seconds");
      expect(yield* check).toBeNull();
      yield* TestClock.adjust("1 second");
      expect(yield* check).toMatchObject({ quietMs: 15 * minute });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

const day = 24 * 60 * minute;

const aSecond = 1000;

const VisitStep = Schema.Struct({
  entries: Schema.Literals([0, 1, 100, 6000, 12_000]),
  entriesAfter: Schema.Literals([0, 0, 4999, 5000]),
  hours: Schema.Int.check(Schema.isBetween({ maximum: 30, minimum: 1 })),
  visit: Schema.Literals([
    "nobody",
    "nobody",
    "a person",
    "a person, in an older T3",
    "a person, by a clock a second ahead",
    "20 days ahead",
    "under another name",
    "at an unreadable time",
  ]),
});

const visitLog = Effect.fn("Test.visitLog")(function* visitLog(
  steps: readonly (typeof VisitStep.Type)[]
) {
  const record = yield* t3Record("thread-1");
  const warnings: string[] = [];

  const window = t3("fake-t3", record.base)
    .check("thread-1", 15 * minute, {
      hold: () => Effect.void,
      prioritySender: false,
      seat: "test-seat",
      unusedQuietMs: 2 * minute,
    })
    .pipe(
      Effect.map((proof) => (proof?.quietMs ?? 0) / minute),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        showing(null)
      ),
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            warnings.push(JSON.stringify(message));
          }),
        ])
      )
    );

  let now = 0;
  let visited = 0;

  const take = Effect.fn("Test.visitStep")(function* take({
    entries,
    entriesAfter,
    hours,
    visit,
  }: typeof VisitStep.Type) {
    const from = now;
    now += hours * 60 * minute;
    record.busy(entries, from, now);

    if (visit === "a person") {
      record.visited(now, "neighbour");
      visited = now;
    } else if (visit === "a person, in an older T3") {
      record.visited(now, "neighbour", "thread.visited");
      visited = now;
    } else if (visit === "a person, by a clock a second ahead") {
      record.visited(now + aSecond, "neighbour");
      visited = now + aSecond;
    } else if (visit === "20 days ahead") {
      record.visited(now + 20 * day, "neighbour");
    } else if (visit === "under another name") {
      record.visited(now, "neighbour", "thread.seen");
    } else if (visit === "at an unreadable time") {
      record.logs("thread.visit-recorded", "last Tuesday", "neighbour");
    }

    record.busy(entriesAfter, now, now);
    yield* TestClock.setTime(now);

    const windows = yield* Effect.replicateEffect(window, 12);

    return { now, visited, warnings: warnings.length, windows };
  });

  return yield* Effect.all(steps.map((step) => take(step)));
});

it.effect.prop(
  "if T3 logged no visit to any chat in the last 24 hours, every chat waits the full time, with one warning a day at most; only in the last second before a visit is a day old may that come early",
  [
    Arbitrary.schema(
      Schema.Array(VisitStep).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(6)
      )
    ),
  ],
  ([steps]) =>
    Effect.gen(function* visitsStop() {
      let warned = Number.NEGATIVE_INFINITY;
      let expected = 0;

      for (const { now, visited, warnings, windows } of yield* visitLog(
        steps
      )) {
        const lastSecond = now - visited === day - aSecond;

        const logged =
          now - visited < day && !(lastSecond && windows.at(-1) === 15);

        if (!logged) {
          expect(new Set(windows)).toEqual(new Set([15]));

          if (now - warned >= day) {
            warned = now;
            expected += 1;
          }
        }

        expect(windows.at(-1)).toBe(logged ? 2 : 15);
        expect(warnings).toBe(expected);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 100 } }
);

it.effect.each([
  ["a second before the visit is a day old", 4999, 23, 15, 1],
  ["a second before the visit is a day old", 0, 23, 2, 0],
  ["an hour before the visit is a day old", 4999, 22, 2, 0],
] as const)(
  "the relay stops looking for visits at an entry a day old, so it misses one logged just before by a clock a second ahead: %s, with %j entries logged right after it",
  ([, entriesAfter, hours, waits, warned]) =>
    Effect.gen(function* missedVisit() {
      const observed = yield* visitLog([
        {
          entries: 100,
          entriesAfter: 0,
          hours: 1,
          visit: "a person, by a clock a second ahead",
        },
        {
          entries: 100,
          entriesAfter,
          hours: 1,
          visit: "a person, by a clock a second ahead",
        },
        {
          entries: 1,
          entriesAfter: 4999,
          hours: 1,
          visit: "at an unreadable time",
        },
        {
          entries: 12_000,
          entriesAfter: 4999,
          hours,
          visit: "20 days ahead",
        },
      ]);

      expect(observed.map(({ windows }) => windows.at(-1))).toEqual([
        2,
        2,
        2,
        waits,
      ]);
      expect(observed.map(({ warnings }) => warnings)).toEqual([
        0,
        0,
        0,
        warned,
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.each([
  ["a second", 1000, 2],
  ["2 minutes", 2 * minute, 15],
] as const)(
  "if T3's only recent visit is %s ahead of the clock (%j ms), a chat waits %j minutes",
  ([, ahead, waits]) =>
    Effect.gen(function* aheadOfTheClock() {
      const record = yield* t3Record("thread-1");
      const now = 30 * 60 * minute;
      record.visited(now + ahead, "neighbour");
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
            showing(null)
          )
        );

      expect(proof?.quietMs).toBe(waits * minute);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "a visit logged while the clock ran 20 days ahead counts only until the clock is put right",
  () =>
    Effect.gen(function* wrongClock() {
      const record = yield* t3Record("thread-1");

      const window = t3("fake-t3", record.base)
        .check("thread-1", 15 * minute, {
          hold: () => Effect.void,
          prioritySender: false,
          seat: "test-seat",
          unusedQuietMs: 2 * minute,
        })
        .pipe(
          Effect.map((proof) => (proof?.quietMs ?? 0) / minute),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            showing(null)
          )
        );

      record.visited(22 * day, "neighbour");
      yield* TestClock.setTime(22 * day);
      expect(yield* window).toBe(2);

      for (const days of [2, 4, 12, 21]) {
        yield* TestClock.setTime(days * day);
        expect(yield* window).toBe(15);
      }

      record.visited(21 * day, "neighbour");
      expect(yield* window).toBe(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect(
  "while the relay can read a chat's own visits but not when T3 last logged one, the chat waits the full time, without a warning",
  () =>
    Effect.gen(function* halfReadable() {
      const record = yield* t3Record("thread-1");
      const warnings: string[] = [];
      const now = 300 * minute;
      record.visited(now, "neighbour");
      record.db.exec(`
        ALTER TABLE orchestration_events RENAME TO hidden;
        CREATE VIEW orchestration_events AS
          SELECT sequence, aggregate_kind, stream_id, event_type, payload_json,
            CASE stream_id WHEN 'neighbour' THEN json(stream_id) ELSE occurred_at END AS occurred_at
          FROM hidden;
      `);
      yield* TestClock.adjust(now);

      const window = t3("fake-t3", record.base)
        .check("thread-1", 15 * minute, {
          hold: () => Effect.void,
          prioritySender: false,
          seat: "test-seat",
          unusedQuietMs: 2 * minute,
        })
        .pipe(
          Effect.map((proof) => (proof?.quietMs ?? 0) / minute),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            showing(null)
          ),
          Effect.provide(
            Logger.layer([
              Logger.make(({ message }) => {
                warnings.push(JSON.stringify(message));
              }),
            ])
          )
        );

      expect(yield* window).toBe(15);
      record.db.exec(`
        DROP VIEW orchestration_events;
        ALTER TABLE hidden RENAME TO orchestration_events;
      `);
      expect(yield* window).toBe(2);
      expect(warnings).toEqual([]);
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
