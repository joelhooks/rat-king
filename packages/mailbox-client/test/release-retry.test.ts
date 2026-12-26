import { it } from "@effect/vitest";
import * as Lease from "@rat-king/lexicon/runtime.lease";
import {
  Clock,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Logger,
  Predicate,
  Schema,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { consume } from "../src/consume.ts";
import { MailboxClientError } from "../src/error.ts";
import { RatKingMailbox } from "../src/mailbox.ts";

const GIVE_UP_MS = 10_000;

const ANSWER_MS = 20;

const between = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const refused = (status: number, error: string) =>
  new MailboxClientError({ error, reason: "refused", status });

const lostConnection = new MailboxClientError({
  error: "MailboxUnavailable",
  reason: "connection lost",
});

interface Asked {
  readonly at: number;
  readonly generation: number;
  readonly leaseId: string;
  readonly seat: number;
}

const stopAll = Effect.fn("Test.stopAll")(function* stopAll(
  seats: number,
  answer: (inFlight: number) => Effect.Effect<void, MailboxClientError>,
  retryRelease: boolean
) {
  const asked: Asked[] = [];
  const logged: string[] = [];
  const free = new Set<number>();
  const now = yield* Clock.currentTimeMillis;
  let inFlight = 0;

  const start = Effect.fnUntraced(function* start(seat: number) {
    const acquired = yield* Deferred.make<boolean>();

    const held = yield* Schema.decodeUnknownEffect(Lease.Main)({
      did: `did:web:seat-${seat}.example.invalid`,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 300_000)),
      generation: seat + 1,
      harness: {
        $type: "sh.mschf.ratking.runtime.lease#other",
        kind: "test",
        sessionId: `seat-${seat}`,
      },
      issuedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
      leaseId: "3mxcx45mn7sex",
    });

    const mailbox = yield* RatKingMailbox.pipe(
      Effect.provide(
        Layer.mock(RatKingMailbox, {
          lease: {
            acquire: () =>
              Deferred.succeed(acquired, true).pipe(Effect.as(held)),
            release: ({ generation, leaseId }) =>
              Effect.gen(function* release() {
                asked.push({
                  at: yield* Clock.currentTimeMillis,
                  generation,
                  leaseId,
                  seat,
                });
                inFlight += 1;
                yield* answer(inFlight).pipe(
                  Effect.ensuring(
                    Effect.sync(() => {
                      inFlight -= 1;
                    })
                  )
                );
                free.add(seat);
              }),
            renew: () => Effect.succeed(held),
            resolve: () => Effect.succeed(held),
          },
          watch: () => Stream.never,
        })
      )
    );

    const fiber = yield* consume(mailbox, held.did, () => Effect.void, {
      harness: held.harness,
      retryRelease,
    }).pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ message }) => {
            logged.push(String(message));
          }),
        ])
      ),
      Effect.forkScoped
    );

    yield* Deferred.await(acquired);

    return fiber;
  });

  const readers = yield* Effect.forEach(
    Array.from({ length: seats }, (_, seat) => seat),
    start
  );

  const stopping = yield* Fiber.interruptAll(readers).pipe(Effect.forkScoped);

  yield* TestClock.adjust(GIVE_UP_MS);

  const stopped = Predicate.isNotUndefined(stopping.pollUnsafe());

  expect(
    asked.every(
      ({ generation, leaseId, seat }) =>
        generation === seat + 1 && leaseId === "3mxcx45mn7sex"
    )
  ).toBe(true);

  const lines = (event: string) =>
    logged.filter((line) => line.startsWith(`lease ${event} `));

  return { asked, free: free.size, lines, stopped };
});

it.effect.prop(
  "when many readers stop at once and the mailbox turns away what is over its limit, every seat is still given back within ten seconds",
  { limit: between(40, 128), seats: between(1, 200), silent: Schema.Boolean },
  ({ limit, seats, silent }) =>
    Effect.gen(function* prove() {
      const { asked, free, lines, stopped } = yield* stopAll(
        seats,
        (inFlight) =>
          inFlight > limit
            ? Effect.fail(
                silent ? lostConnection : refused(503, "MailboxUnavailable")
              )
            : Effect.sleep(ANSWER_MS),
        true
      );

      expect({ free, stopped }).toEqual({ free: seats, stopped: true });
      expect(lines("release-failed")).toEqual([]);
      expect(lines("release-refused").length).toBe(asked.length - seats);
      expect(
        lines("release-refused").every((line) =>
          line.endsWith('reason="MailboxUnavailable"')
        )
      ).toBe(true);

      if (seats <= limit) {
        expect(asked.length).toBe(seats);
      }
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "a mailbox that stays away or never answers holds up a stopping reader for at most ten seconds",
  { hangs: Schema.Boolean, seats: between(1, 20) },
  ({ hangs, seats }) =>
    Effect.gen(function* prove() {
      const { asked, free, stopped } = yield* stopAll(
        seats,
        () =>
          hangs
            ? Effect.never
            : Effect.fail(refused(503, "MailboxUnavailable")),
        true
      );

      expect({ free, stopped }).toEqual({ free: 0, stopped: true });
      expect(asked.length).toBeGreaterThan(seats);
    }).pipe(Effect.scoped)
);

it.effect(
  "two hundred readers turned away together don't come back together",
  () =>
    Effect.gen(function* prove() {
      const { asked } = yield* stopAll(
        200,
        () => Effect.fail(refused(503, "MailboxUnavailable")),
        true
      );

      const first = asked[0]?.at ?? 0;
      const back = new Map<number, number>();

      for (const { at, seat } of asked) {
        if (at > first && !back.has(seat)) {
          back.set(seat, at);
        }
      }

      const perTenth = new Map<number, number>();

      for (const at of back.values()) {
        const tenth = Math.floor((at - first) / 100);

        perTenth.set(tenth, (perTenth.get(tenth) ?? 0) + 1);
      }

      expect(back.size).toBe(200);
      expect(Math.max(...perTenth.values())).toBeLessThan(80);
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "a real refusal, or a reader that doesn't ask for retries, gives its lease back only once",
  {
    refusal: Schema.Literals(["LeaseMismatch", "Forbidden", "AuthRequired"]),
    retries: Schema.Boolean,
  },
  ({ refusal, retries }) =>
    Effect.gen(function* prove() {
      const { asked, stopped } = yield* stopAll(
        1,
        () =>
          Effect.fail(
            retries ? refused(403, refusal) : refused(503, "MailboxUnavailable")
          ),
        retries
      );

      expect({ asked: asked.length, stopped }).toEqual({
        asked: 1,
        stopped: true,
      });
    }).pipe(Effect.scoped)
);
