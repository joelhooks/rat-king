import { it } from "@effect/vitest";
import { Inbox, NotDelivered } from "@rat-king/ratking-client/ratking";
import type { Peeked } from "@rat-king/ratking-client/ratking";
import { Deferred, Effect, Logger, Option, Schema } from "effect";
import { expect } from "vitest";

import { makeCitizen } from "../src/citizen.ts";

const n = Schema.Int.check(Schema.isBetween({ maximum: 500, minimum: 1 }));

const count = Schema.Int.check(Schema.isBetween({ maximum: 24, minimum: 1 }));

const id = (i: number) => `fixture-${i}`;

const mail = (i: number, cc: boolean): Peeked => ({
  encrypted: false,
  received: {
    body: id(i),
    cc,
    did: "did:web:reader.example.invalid",
    from: "fixture-peer",
    id: id(i),
    kind: "message",
    label: Option.none(),
    replyTo: Option.none(),
    summary: Option.none(),
    verified: true,
  },
  redelivered: false,
  seq: i,
  state: "delivered",
});

const unreachable = () => Effect.die("unexpected fixture inbox method");

const withCitizen = (options: {
  readonly count: number;
  readonly first: number;
  readonly ackFailure?: number;
  readonly ccBefore?: number;
  readonly live?: boolean;
}) =>
  Effect.gen(function* fixture() {
    const observed = yield* Deferred.make<boolean>();
    const acked: string[] = [];

    const inbox = Inbox.of({
      admitted: unreachable,
      attach: (name) =>
        Effect.succeed({
          did: "did:web:reader.example.invalid",
          name,
          secret: "fixture-secret",
        }),
      change: unreachable,
      editPrefs: unreachable,
      filterArrival: unreachable,
      filterLevers: unreachable(),
      follow: (deliver, follow) =>
        Effect.gen(function* feed() {
          for (let j = 0; j < options.count; j += 1) {
            const i = j + options.first;

            const ack =
              j === options.ackFailure
                ? Effect.fail(
                    new NotDelivered({
                      code: "NotAttempted",
                      reason: "fixture fault",
                    })
                  )
                : Effect.sync(() => {
                    acked.push(id(i));
                  });

            yield* deliver(mail(i, j < (options.ccBefore ?? 0)), ack);
          }

          if (options.live !== false) {
            yield* follow.ready;
          }

          yield* Deferred.succeed(observed, true);

          return yield* Effect.never;
        }),
      hold: unreachable,
      holder: unreachable(),
      levers: unreachable(),
      locate: unreachable,
      peek: unreachable,
      peerDocument: unreachable,
      readPage: unreachable,
      readReceived: unreachable,
      sentBySelf: unreachable,
      statusOf: unreachable,
      t3ProbeReader: unreachable,
    });

    const citizen = yield* makeCitizen("fixture-reader").pipe(
      Effect.provideService(Inbox, inbox)
    );

    yield* Deferred.await(observed);

    return { acked, citizen };
  }).pipe(Effect.provide(Logger.layer([])));

const Batch = Schema.Struct({
  hasMore: Schema.Boolean,
  messages: Schema.Array(Schema.Struct({ id: Schema.String })),
});

it.effect.prop(
  "an exact sixteen-row citizen batch has no more flag, and a larger queue keeps its unseen suffix",
  [n, count],
  ([first, size]) =>
    Effect.gen(function* batchWindow() {
      const { citizen } = yield* withCitizen({ count: size, first });

      const batch = yield* Schema.decodeUnknownEffect(Batch)(
        yield* citizen.batch
      );

      expect(batch.hasMore).toBe(size > 16);
      expect(batch.messages.map((item) => item.id)).toEqual(
        Array.from({ length: Math.min(size, 16) }, (_, j) => id(first + j))
      );
    })
);

it.effect.prop(
  "acks before the source reports a live lease never settle queued mail",
  [n, count],
  ([first, size]) =>
    Effect.gen(function* readiness() {
      const { acked, citizen } = yield* withCitizen({
        count: size,
        first,
        live: false,
      });

      const failures = [
        yield* Effect.flip(citizen.ack([id(first)])),
        yield* Effect.flip(citizen.batch),
        yield* Effect.flip(citizen.wake),
      ];

      for (const fault of failures) {
        expect(fault).toMatchObject({ code: "NotAttempted" });
      }

      expect(acked).toEqual([]);
    })
);

it.effect.prop(
  "an empty ack has no side effect and is not treated as an acknowledged prefix",
  [n, count],
  ([first, size]) =>
    Effect.gen(function* emptyAck() {
      const { acked, citizen } = yield* withCitizen({ count: size, first });
      expect(yield* Effect.flip(citizen.ack([]))).toMatchObject({
        code: "NotAttempted",
      });
      expect(acked).toEqual([]);
    })
);

it.effect.prop(
  "repeating the head ID inside one ack rejects the entire request",
  [n, count],
  ([first, size]) =>
    Effect.gen(function* duplicateAck() {
      const { acked, citizen } = yield* withCitizen({ count: size, first });
      expect(
        yield* Effect.flip(citizen.ack([id(first), id(first)]))
      ).toMatchObject({ code: "NotAttempted" });
      expect(acked).toEqual([]);
    })
);

it.effect.prop(
  "a native acknowledgement failure leaves only the successfully completed prefix settled",
  [n, Schema.Int.check(Schema.isBetween({ maximum: 12, minimum: 1 }))],
  ([first, failed]) =>
    Effect.gen(function* partialAck() {
      const { acked, citizen } = yield* withCitizen({
        ackFailure: failed,
        count: failed + 2,
        first,
      });

      const requested = Array.from({ length: failed + 2 }, (_, j) =>
        id(first + j)
      );

      expect(yield* Effect.flip(citizen.ack(requested))).toMatchObject({
        reason: "fixture fault",
      });
      expect(acked).toEqual(requested.slice(0, failed));

      const batch = yield* Schema.decodeUnknownEffect(Batch)(
        yield* citizen.batch
      );

      expect(batch.messages.map(({ id: item }) => item)).toEqual(
        requested.slice(failed)
      );
    })
);

it.effect.prop(
  "an acknowledgement cannot include a valid queued ID outside the visible sixteen-row prefix",
  [n, Schema.Int.check(Schema.isBetween({ maximum: 24, minimum: 17 }))],
  ([first, size]) =>
    Effect.gen(function* oversizedAck() {
      const { acked, citizen } = yield* withCitizen({ count: size, first });
      const requested = Array.from({ length: 17 }, (_, j) => id(first + j));
      expect(yield* Effect.flip(citizen.ack(requested))).toMatchObject({
        code: "NotAttempted",
      });
      expect(acked).toEqual([]);
    })
);

it.effect.prop(
  "wake projection reports a direct arrival beyond the first batch without adding it to the batch fingerprint",
  [n, Schema.Int.check(Schema.isBetween({ maximum: 22, minimum: 16 }))],
  ([first, ccBefore]) =>
    Effect.gen(function* behindWindow() {
      const { citizen } = yield* withCitizen({
        ccBefore,
        count: ccBefore + 1,
        first,
      });

      const wake = yield* citizen.wake;

      expect(wake).toMatchObject({ wakeFingerprint: null, wakes: true });
      expect(wake.batch).toMatch(/^[0-9a-f]{64}$/u);
    })
);
