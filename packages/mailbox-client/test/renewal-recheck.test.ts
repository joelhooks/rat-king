import { it } from "@effect/vitest";
import * as Lease from "@rat-king/lexicon/runtime.lease";
import { Clock, DateTime, Effect, Layer, Random, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { consume } from "../src/consume.ts";
import { MailboxClientError } from "../src/error.ts";
import { RatKingMailbox } from "../src/mailbox.ts";

const READERS = 100;

const lease = (time: number) =>
  Schema.decodeUnknownSync(Lease.Main)({
    did: "did:web:agent.example.invalid",
    expiresAt: DateTime.formatIso(DateTime.makeUnsafe(time + 300_000)),
    generation: 1,
    harness: { $type: "sh.mschf.ratking.runtime.lease#pi", sessionId: "test" },
    issuedAt: DateTime.formatIso(DateTime.makeUnsafe(time)),
    leaseId: "3mxcx45mn7sex",
  });

it.effect.prop(
  "readers whose renewals failed in the same outage each ask for missed mail once per outage, spread over about five seconds; readers whose renewals worked don't ask",
  { failed: Schema.Boolean, seed: Schema.String },
  ({ failed, seed }) =>
    Effect.gen(function* rechecks() {
      const asked: number[] = [];

      const reader = Effect.gen(function* oneReader() {
        const current = lease(yield* Clock.currentTimeMillis);
        let failing = failed;
        let renewals = 0;

        const mailbox = yield* RatKingMailbox.pipe(
          Effect.provide(
            Layer.mock(RatKingMailbox, {
              lease: {
                acquire: () => Effect.succeed(current),
                release: () => Effect.void,
                renew: () =>
                  Effect.gen(function* renew() {
                    if (failing) {
                      failing = false;

                      return yield* new MailboxClientError({
                        error: "MailboxUnavailable",
                        reason: "transient",
                        status: 503,
                      });
                    }

                    renewals += 1;
                    failing = failed && renewals === 1;

                    return lease(yield* Clock.currentTimeMillis);
                  }),
                resolve: () => Effect.succeed(current),
              },
              watch: (_after, _fence, _onRetry, _idle, recheck) =>
                Stream.fromEffectRepeat(recheck ?? Effect.never).pipe(
                  Stream.mapEffect(() =>
                    Clock.currentTimeMillis.pipe(
                      Effect.map((now) => {
                        asked.push(now);

                        return { events: [], hasMore: false, throughSeq: 0 };
                      })
                    )
                  )
                ),
            })
          )
        );

        yield* consume(mailbox, current.did, () => Effect.void, {
          harness: current.harness,
        });
      });

      yield* Effect.forEach(
        Array.from({ length: READERS }),
        () => Effect.forkScoped(reader),
        { discard: true }
      );
      yield* TestClock.adjust("10 minutes");
      expect(asked).toHaveLength(failed ? 2 * READERS : 0);

      if (failed) {
        for (const outage of [0, 1]) {
          const began = 150_000 * (outage + 1);
          const times = asked.slice(outage * READERS, (outage + 1) * READERS);
          const first = Math.min(...times);
          const last = Math.max(...times);
          expect(first).toBeGreaterThanOrEqual(began);
          expect(last).toBeLessThanOrEqual(began + 7000);
          expect(last - first).toBeGreaterThan(4000);
        }
      }
    }).pipe(Random.withSeed(seed), Effect.scoped),
  { arbitrary: { runs: 8 } }
);
