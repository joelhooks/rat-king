import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { ReaderState } from "@rat-king/ratking-client/ratking";
import {
  HeartbeatJson,
  readerVerdict,
} from "@rat-king/ratking-client/reader-health";
import type { ReaderVerdict } from "@rat-king/ratking-client/reader-health";
import {
  Arbitrary,
  Clock,
  Effect,
  FileSystem,
  Layer,
  Logger,
  Option,
  Queue,
  Random,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { ackMailbox } from "./failed-ack-fixture.ts";
import { runModel, startReader } from "./successor-fixture.ts";
import {
  eventually,
  pinnedRandom,
  watchingSleeps,
  within,
} from "./watched-clock.ts";

const HALF_LEASE = 150_000;

const QUIET = 324_000;

const GRACE = 5000;

const REST = 40_000;

const Step = Schema.Literals(["forget", "mail", "quiet", "refused", "rest"]);

const reader = Effect.fn("Test.quietReader")(function* reader(
  sleeping: (...millis: readonly number[]) => Effect.Effect<number>
) {
  const box = yield* ackMailbox();
  const clock = yield* Clock.Clock;
  const drains: boolean[] = [];
  const logs: string[] = [];
  const states: ReaderState[] = [];

  const layer = box.layer.pipe(
    Layer.provideMerge(Layer.succeed(Clock.Clock, clock)),
    Layer.provideMerge(Layer.succeed(Random.Random, pinnedRandom)),
    Layer.provideMerge(
      Logger.layer([
        Logger.make(({ message }) => {
          logs.push(String(message));
        }),
      ])
    )
  );

  const running = yield* startReader(
    layer,
    {
      alive: () => false,
      env: Option.some("tester"),
      onState: (state) => {
        states.push(state);
      },
      pane: Option.none(),
      pid: 1,
      session: "quiet-test",
    },
    (drained) => {
      drains.push(drained);
    }
  );

  yield* running.live;
  yield* eventually(
    "the inbox to count as empty",
    () => drains.at(-1) === true
  );
  yield* sleeping(QUIET);

  let renewAt = HALF_LEASE;

  const pass = Effect.fn("Test.passTime")(function* pass(millis: number) {
    const until = (yield* Clock.currentTimeMillis) + millis;

    while (renewAt <= until) {
      yield* TestClock.setTime(renewAt);
      yield* sleeping(HALF_LEASE);
      renewAt += HALF_LEASE;
    }

    yield* TestClock.setTime(until);
  });

  return {
    box,
    drains,
    found: () => logs.filter((line) => line.startsWith("mail without notice")),
    missed: () => logs.filter((line) => line.startsWith("quiet check failed")),
    next: within(
      "the next message to be shown",
      Queue.take(running.deliveries)
    ).pipe(
      Effect.tap(({ ack }) => ack),
      Effect.map(({ inbound }) => inbound.id)
    ),
    pass,
    shown: Queue.size(running.deliveries),
    states,
    status: running.king.status,
  };
});

it.effect.prop(
  "whatever order mail, quiet spells and forgotten subscriptions come in, every message is shown exactly once: at once while the server knows the reader, and otherwise at the next check that gets an answer, which logs one line and reconnects; a check the server refuses is asked once, not over and over, and the inbox still counts as empty",
  [Arbitrary.schema(Schema.Array(Step).check(Schema.isMaxLength(8)))],
  ([steps]) =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* prove() {
        const pi = yield* reader(sleeping);
        const { box } = pi;

        const lines: string[] = [];
        const waiting: string[] = [];

        const model = {
          connectedAt: 0,
          dueAt: QUIET,
          forgotten: false,
          lines,
          lists: box.lists(),
          refused: 0,
          sentAt: 0,
          waiting,
        };

        yield* runModel(
          [...steps, "rest", "mail", "refused", "quiet"],
          model,
          (expected, step) =>
            Effect.gen(function* act() {
              if (step === "forget") {
                box.forget();
                expected.forgotten = true;
              }

              const at = yield* Clock.currentTimeMillis;

              if (step === "rest" && expected.dueAt - at > 2 * REST) {
                yield* pi.pass(REST);
              }

              if (step === "mail") {
                const id = yield* box.add("peer");

                if (expected.forgotten) {
                  expected.sentAt =
                    expected.waiting.length === 0 ? at : expected.sentAt;
                  expected.waiting.push(id);
                } else {
                  expect(yield* pi.next).toBe(id);
                  expected.lists += 1;
                  expected.refused = 0;
                  expected.dueAt = at + (yield* sleeping(QUIET));
                }
              }

              if (step === "refused" && expected.refused < 3) {
                const before = [pi.drains.length, pi.missed().length] as const;
                box.refuseLists(true);
                yield* pi.pass(expected.dueAt - at);
                yield* sleeping(QUIET);
                box.refuseLists(false);
                expected.lists += 1;
                expected.refused += 1;
                expected.dueAt = (yield* Clock.currentTimeMillis) + QUIET;
                expect(pi.drains).toHaveLength(before[0]);
                expect(pi.missed().slice(before[1])).toEqual([
                  "quiet check failed name=tester error=MailboxUnavailable",
                ]);
              }

              if (step === "quiet") {
                yield* pi.pass(expected.dueAt - at - 1);
                expect(box.lists()).toBe(expected.lists);
                expect(yield* pi.shown).toBe(0);
                yield* pi.pass(1);
                expected.lists += 1;
                expected.refused = 0;

                for (const id of expected.waiting) {
                  expect(yield* pi.next).toBe(id);
                }

                if (expected.waiting.length > 0) {
                  const now = yield* Clock.currentTimeMillis;
                  yield* sleeping(GRACE);
                  expect(pi.found()).toEqual(expected.lines);
                  expected.lines.push(
                    `mail without notice name=tester waitedMs=${now - expected.sentAt} connectedMs=${now - expected.connectedAt} asked=quiet`
                  );
                  yield* pi.pass(GRACE);
                  yield* eventually(
                    "the log line",
                    () => pi.found().length === expected.lines.length
                  );
                  yield* pi.pass(yield* sleeping(96));
                  yield* eventually(
                    "the reader to reconnect",
                    () => box.connected() === 1
                  );
                  expected.connectedAt = yield* Clock.currentTimeMillis;
                  expected.forgotten = false;
                  expected.lists += 1;
                  expected.waiting = [];
                }

                yield* sleeping(QUIET);
                expected.dueAt = (yield* Clock.currentTimeMillis) + QUIET;
              }

              yield* eventually(
                "the expected number of questions",
                () => box.lists() === expected.lists
              );
              expect(pi.found()).toEqual(expected.lines);
              expect(yield* pi.shown).toBe(0);
            })
        );
      })
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 25 }, timeout: 120_000 }
);

it.effect(
  "a notice that arrives just after the check found its mail means the connection works: nothing is logged and Pi doesn't reconnect",
  () =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* prove() {
        const pi = yield* reader(sleeping);
        const { box } = pi;
        const lists = box.lists();
        const id = yield* box.add("peer", {}, "held");
        yield* pi.pass(QUIET);
        expect(yield* pi.next).toBe(id);
        yield* sleeping(GRACE);
        yield* pi.pass(GRACE - 1);
        box.notify();
        yield* sleeping(QUIET);
        yield* pi.pass(GRACE);
        expect(pi.found()).toEqual([]);
        expect(box.connected()).toBe(1);
        expect(box.lists()).toBe(lists + 2);
        expect(yield* pi.shown).toBe(0);
      })
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.effect(
  "a check that finds nothing never makes the inbox stop counting as empty",
  () =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* prove() {
        const pi = yield* reader(sleeping);
        const lists = pi.box.lists();
        const before = pi.drains.length;
        yield* pi.pass(QUIET);
        yield* eventually("the check", () => pi.box.lists() === lists + 1);
        yield* sleeping(QUIET);
        expect(pi.drains.slice(before)).toEqual([true]);
        expect(pi.box.connected()).toBe(1);
      })
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.effect(
  "when the server refuses the question after a failed renewal, Pi still connects again and asks until it gets an answer",
  () =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* prove() {
        const pi = yield* reader(sleeping);
        const { box } = pi;
        const lists = box.lists();
        box.outage(true);
        yield* TestClock.adjust(HALF_LEASE);
        yield* eventually(
          "the failed renewal",
          () => box.renewals.failed === 1
        );
        box.outage(false);
        box.refuseLists(true);
        yield* TestClock.adjust(yield* sleeping(400));
        yield* TestClock.adjust(yield* sleeping(2000));
        yield* eventually(
          "the refused question",
          () => box.lists() === lists + 1
        );
        box.refuseLists(false);
        yield* within("a moment", Effect.sleep("2 millis")).pipe(
          Effect.andThen(TestClock.adjust("100 millis")),
          Effect.repeat({ times: 1000, until: () => box.lists() > lists + 1 })
        );
        expect(box.lists()).toBe(lists + 2);
        yield* sleeping(QUIET);
        expect(pi.missed()).toEqual([]);
      })
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.effect(
  "while Pi can't fetch mail it was told about, a renewal that works doesn't show it as live; the next answer does",
  () =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* prove() {
        const pi = yield* reader(sleeping);
        const { box } = pi;
        yield* TestClock.setTime(HALF_LEASE - 5000);
        box.refuseLists(true);
        const id = yield* box.add("peer");

        const retrying = () => pi.states.findIndex(ReaderState.$is("Retrying"));

        yield* eventually("the failed fetch", () => retrying() >= 0);

        yield* within("a moment", Effect.sleep("2 millis")).pipe(
          Effect.andThen(TestClock.adjust("100 millis")),
          Effect.repeat({ times: 200, until: () => box.renewals.worked > 0 })
        );
        expect(box.renewals.worked).toBe(1);
        yield* within("a moment", Effect.sleep("20 millis"));
        expect(
          pi.states.slice(retrying()).filter(ReaderState.$is("Live"))
        ).toEqual([]);

        box.refuseLists(false);
        yield* within("a moment", Effect.sleep("2 millis")).pipe(
          Effect.andThen(TestClock.adjust("100 millis")),
          Effect.repeat({
            times: 200,
            until: () =>
              pi.states.slice(retrying()).some(ReaderState.$is("Live")),
          })
        );
        expect(yield* pi.next).toBe(id);
        expect(pi.states.at(-1)?._tag).toBe("Live");
      })
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.effect(
  "if the server keeps refusing checks while renewals work, a quiet Pi never asks more often and never reconnects, but its health says stuck after the third refusal and running after the next answer; all the while it holds a valid lease and says why the checks fail",
  () =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* prove() {
        const fs = yield* FileSystem.FileSystem;
        const pi = yield* reader(sleeping);
        const { box } = pi;
        const lists = box.lists();

        const readBeat = fs
          .readFileString(`${box.state}/readers/tester.json`)
          .pipe(Effect.flatMap(Schema.decodeUnknownEffect(HeartbeatJson)));

        const verdict = Effect.gen(function* readVerdict() {
          return readerVerdict(
            yield* readBeat,
            true,
            yield* Clock.currentTimeMillis
          );
        });

        const becomes = (wanted: ReaderVerdict) =>
          within("a moment", Effect.sleep("2 millis")).pipe(
            Effect.andThen(verdict),
            Effect.repeat({ times: 2000, until: (found) => found === wanted }),
            Effect.tap((found) =>
              Effect.sync(() => {
                expect(found).toBe(wanted);
              })
            )
          );

        box.refuseLists(true);

        for (const check of [1, 2, 3, 4, 5, 6]) {
          yield* pi.pass(QUIET);
          yield* sleeping(QUIET);
          expect(box.lists()).toBe(lists + check);
          yield* becomes(check > 3 ? "stuck" : "running");
          const beat = yield* readBeat;
          expect(beat.state).toBe("Live");
          expect(beat.lastError).toBe("MailboxClientError/MailboxUnavailable");
          expect(beat.lastReason).toBe("Lists are refused");
          expect(ReaderState.$is("Live")((yield* pi.status).reader)).toBe(true);
        }

        expect(box.connected()).toBe(1);
        expect(box.releases()).toBe(0);
        expect(pi.drains.at(-1)).toBe(true);
        box.refuseLists(false);
        const id = yield* box.add("peer");
        expect(yield* pi.next).toBe(id);
        yield* becomes("running");
      })
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.effect(
  "when a renewal fails on a connection the server has forgotten, Pi shows the missed mail and reconnects, so the next message shows at once",
  () =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* prove() {
        const pi = yield* reader(sleeping);
        const { box } = pi;
        box.forget();
        box.outage(true);
        yield* TestClock.adjust(HALF_LEASE);
        yield* eventually(
          "the failed renewal",
          () => box.renewals.failed === 1
        );
        const missed = yield* box.add("peer");
        box.outage(false);
        yield* TestClock.adjust(yield* sleeping(400));
        yield* TestClock.adjust(yield* sleeping(2000));
        expect(yield* pi.next).toBe(missed);
        yield* TestClock.adjust(yield* sleeping(GRACE));
        yield* TestClock.adjust(yield* sleeping(96));
        yield* eventually(
          "the reader to reconnect",
          () => box.connected() === 1
        );
        yield* sleeping(QUIET);
        expect(pi.found()).toEqual([
          "mail without notice name=tester waitedMs=2400 connectedMs=152400 asked=renewal",
        ]);
        const next = yield* box.add("peer");
        expect(yield* pi.next).toBe(next);
        expect(yield* pi.shown).toBe(0);
      })
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);
