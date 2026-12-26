import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Inbox, RatKing } from "@rat-king/ratking-client/ratking";
import {
  Clock,
  Deferred,
  Effect,
  Fiber,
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
import { runModel } from "./successor-fixture.ts";
import {
  eventually,
  pinnedRandom,
  watchingSleeps,
  within,
} from "./watched-clock.ts";

const PING = 30_000;

const GRACE = 5000;

const HALF_LEASE = 150_000;

const QUIET = 324_000;

const RECONNECT = 96;

type Sleeping = (...millis: readonly number[]) => Effect.Effect<number>;

const following = Effect.fn("Test.followingReader")(function* following(
  sleeping: Sleeping,
  answersPing: boolean
) {
  const box = yield* ackMailbox();
  box.line.answersPing = answersPing;

  const clock = yield* Clock.Clock;
  const logs: string[] = [];

  const context = yield* Layer.build(
    box.layer.pipe(
      Layer.provideMerge(Layer.succeed(Clock.Clock, clock)),
      Layer.provideMerge(Layer.succeed(Random.Random, pinnedRandom)),
      Layer.provideMerge(
        Logger.layer([
          Logger.make(({ message }) => {
            logs.push(String(message));
          }),
        ])
      )
    )
  );

  const { inbox, king } = yield* Effect.all({
    inbox: Inbox,
    king: RatKing,
  }).pipe(Effect.provideContext(context));

  yield* king
    .run(
      {
        alive: () => false,
        env: Option.some("tester"),
        pane: Option.none(),
        pid: 1,
        reads: false,
        session: "line-ping",
      },
      () => Effect.void
    )
    .pipe(Effect.provideContext(context));

  const letters = yield* Queue.unbounded<string>();
  const ready = yield* Deferred.make<boolean>();

  const reader = yield* inbox
    .follow(
      ({ received }) => Queue.offer(letters, received.id).pipe(Effect.asVoid),
      {
        reader: "t3-relay",
        ready: Deferred.succeed(ready, true).pipe(Effect.asVoid),
        retrying: Effect.void,
        session: "line-ping",
      }
    )
    .pipe(Effect.provideContext(context), Effect.forkScoped);

  yield* within("the reader to be ready", Deferred.await(ready));

  let renewAt = HALF_LEASE;

  const settled = (...millis: readonly number[]) =>
    Effect.gen(function* everySleep() {
      const left = [...millis];

      while (left.length > 0) {
        left.splice(left.indexOf(yield* sleeping(...left)), 1);
      }
    });

  const until = Effect.fn("Test.passTime")(function* until(
    time: number,
    ...then: readonly number[]
  ) {
    while (renewAt < time) {
      yield* TestClock.setTime(renewAt);
      yield* settled(HALF_LEASE);
      renewAt += HALF_LEASE;
    }

    const renews = renewAt === time;
    yield* TestClock.setTime(time);
    yield* settled(...then, ...(renews ? [HALF_LEASE] : []));
    renewAt += renews ? HALF_LEASE : 0;
  });

  yield* settled(PING, QUIET);

  return {
    box,
    next: within("the next letter", Queue.take(letters)),
    reader,
    settled,
    shown: Queue.size(letters),
    until,
    warnings: () => logs.filter((entry) => entry.startsWith("mail")),
  };
});

const Step = Schema.Literals(["cut", "forget", "mail", "ping"]);

interface Model {
  connectedAt: number;
  readonly lines: string[];
  lists: number;
  pingAt: number;
  pings: number;
  sentAt: number;
  state: "announcing" | "dead" | "forgotten";
  unanswered: number;
  waiting: readonly string[];
}

it.effect.prop(
  "whatever happens to the line, every letter is shown exactly once: at once while the line works, at the next ping (within 30 seconds) once the server has stopped announcing, and after two unanswered pings (within 90 seconds and a reconnect) once the line is dead; a quiet reader only pings and asks nothing signed, and each fault leaves one line in the log",
  { random: Schema.Array(Step).check(Schema.isMaxLength(7)) },
  ({ random }) =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* prove() {
        const pi = yield* following(sleeping, true);
        const { box } = pi;

        const model: Model = {
          connectedAt: 0,
          lines: [],
          lists: box.lists(),
          pingAt: PING,
          pings: 0,
          sentAt: 0,
          state: "announcing",
          unanswered: 0,
          waiting: [],
        };

        const steps = [
          ...random,
          "forget" as const,
          "mail" as const,
          "ping" as const,
          "cut" as const,
          "mail" as const,
          "ping" as const,
          "ping" as const,
          "ping" as const,
        ];

        yield* runModel(steps, model, (expected, step) =>
          Effect.gen(function* act() {
            const at = yield* Clock.currentTimeMillis;

            const reconnected = Effect.gen(function* reconnected() {
              const back = (yield* Clock.currentTimeMillis) + RECONNECT;
              yield* pi.until(back, PING);
              expected.connectedAt = back;
              expected.pingAt = back + PING;
              expected.state = "announcing";
              expected.lists += 1;
              expected.unanswered = 0;
              expect(box.connected()).toBe(1);
            });

            const shown = Effect.gen(function* shown() {
              for (const id of expected.waiting) {
                expect(yield* pi.next).toBe(id);
              }

              expected.waiting = [];
            });

            if (step === "forget" && expected.state === "announcing") {
              box.forget();
              expected.state = "forgotten";
            }

            if (step === "cut" && expected.state === "announcing") {
              box.cut();
              expected.state = "dead";
            }

            if (step === "mail") {
              const id = yield* box.add("peer");

              if (expected.state === "announcing") {
                expect(yield* pi.next).toBe(id);
                yield* pi.settled(PING);
                expected.lists += 1;
                expected.pingAt = at + PING;
              } else {
                expected.sentAt =
                  expected.waiting.length === 0 ? at : expected.sentAt;
                expected.waiting = [...expected.waiting, id];
              }
            }

            if (step === "ping" && expected.unanswered === 2) {
              yield* pi.until(expected.pingAt, RECONNECT);
              expected.lines.push(
                `mailbox line silent name=tester connectedMs=${expected.pingAt - expected.connectedAt}`
              );
              yield* reconnected;
              yield* shown;
            } else if (step === "ping") {
              const { pingAt } = expected;
              const found = expected.waiting.length > 0;
              const answered = expected.state !== "dead";
              yield* pi.until(pingAt, answered && found ? GRACE : PING);
              expected.pings += 1;
              expected.unanswered += answered ? 0 : 1;
              expected.pingAt = pingAt + PING;

              if (answered && found) {
                expected.lists += 1;
                yield* shown;
                yield* pi.until(pingAt + GRACE, RECONNECT);
                expected.lines.push(
                  `mail without notice name=tester waitedMs=${pingAt - expected.sentAt} connectedMs=${pingAt - expected.connectedAt} asked=ping`
                );
                yield* reconnected;
              }
            }

            yield* eventually(
              "the expected number of signed questions and pings",
              () =>
                box.lists() === expected.lists &&
                box.line.pings === expected.pings
            );
            expect(pi.warnings()).toEqual(expected.lines);
            expect(yield* pi.shown).toBe(0);
          })
        );
      })
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 25 }, timeout: 120_000 }
);

it.effect(
  "a server that doesn't say it answers pings never gets one: the reader asks its signed question every 30 seconds, as before",
  () =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* prove() {
        const pi = yield* following(sleeping, false);
        const lists = pi.box.lists();

        for (const turn of [1, 2, 3]) {
          yield* pi.until(turn * PING, PING);
          expect(pi.box.lists()).toBe(lists + turn);
        }

        expect(pi.box.line.pings).toBe(0);
      })
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.effect(
  "a quiet reader that pings still asks one signed question after five to six minutes",
  () =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* prove() {
        const pi = yield* following(sleeping, true);
        const lists = pi.box.lists();

        for (let at = PING; at < QUIET; at += PING) {
          yield* pi.until(at, PING);
        }

        expect(pi.box.lists()).toBe(lists);
        expect(pi.box.line.pings).toBe(10);
        yield* pi.until(QUIET, PING, QUIET);
        expect(pi.box.lists()).toBe(lists + 1);
        expect(pi.warnings()).toEqual([]);
      })
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.effect(
  "a ping on a line whose lease has moved on ends the reader; it neither reconnects nor asks again",
  () =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* prove() {
        const pi = yield* following(sleeping, true);
        const lists = pi.box.lists();
        pi.box.line.leaseMoved = true;
        yield* pi.until(PING);
        yield* within("the reader to end", Fiber.join(pi.reader)).pipe(
          Effect.flip
        );
        expect(pi.box.line.pings).toBe(1);
        expect(pi.box.lists()).toBe(lists);
      })
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.effect(
  "a server that offers pings but then closes the line on one doesn't end the reader: it reconnects and still shows new letters",
  () =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* prove() {
        const pi = yield* following(sleeping, true);
        pi.box.line.refusesPing = true;
        yield* pi.until(PING, RECONNECT);
        yield* pi.until(PING + RECONNECT, PING);
        expect(pi.box.connected()).toBe(1);
        const id = yield* pi.box.add("peer");
        expect(yield* pi.next).toBe(id);
      })
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);

it.effect(
  "a late answer to a ping doesn't pass for the missing notice: when the signed question finds a letter the line never announced, the reader still reconnects and logs it",
  () =>
    watchingSleeps((sleeping) =>
      Effect.gen(function* prove() {
        const pi = yield* following(sleeping, true);
        const { box } = pi;
        const last = QUIET - (QUIET % PING);

        for (let at = PING; at < last; at += PING) {
          yield* pi.until(at, PING);
        }

        box.forget();
        box.line.pongsLate = true;
        yield* pi.until(last, PING);
        const id = yield* box.add("peer");
        yield* pi.until(QUIET, GRACE);
        expect(yield* pi.next).toBe(id);
        box.latePongs();
        yield* pi.until(QUIET + GRACE, RECONNECT);
        yield* pi.until(QUIET + GRACE + RECONNECT, PING);
        expect(box.connected()).toBe(1);
        expect(pi.warnings()).toEqual([
          `mail without notice name=tester waitedMs=${QUIET - last} connectedMs=${QUIET} asked=quiet`,
        ]);
      })
    ).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  60_000
);
