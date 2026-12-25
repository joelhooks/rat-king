import { it } from "@effect/vitest";
import * as Lease from "@rat-king/lexicon/runtime.lease";
import {
  Clock,
  DateTime,
  Effect,
  Fiber,
  Layer,
  Random,
  Schema,
  Stream,
} from "effect";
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
  "readers whose renewals failed in the same outage each ask for missed mail once per outage, spread over about five seconds; readers whose renewals worked and heard nothing ask once, five to six minutes later, spread over that minute",
  { failed: Schema.Boolean, seed: Schema.String },
  ({ failed, seed }) =>
    Effect.gen(function* rechecks() {
      const asked: number[] = [];
      const quiet: number[] = [];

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
                Stream.fromEffectRepeat(recheck?.ask ?? Effect.never).pipe(
                  Stream.mapEffect((reason) =>
                    Clock.currentTimeMillis.pipe(
                      Effect.map((now) => {
                        (reason === "renewal" ? asked : quiet).push(now);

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
      expect(quiet).toHaveLength(failed ? 0 : READERS);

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
      } else {
        const first = Math.min(...quiet);
        const last = Math.max(...quiet);
        expect(first).toBeGreaterThanOrEqual(300_000);
        expect(last).toBeLessThanOrEqual(360_000);
        expect(last - first).toBeGreaterThan(45_000);
      }
    }).pipe(Random.withSeed(seed), Effect.scoped),
  { arbitrary: { runs: 8 } }
);

const Step = Schema.Literals([
  "failed check",
  "long failure",
  "notice",
  "quiet check",
  "refused check",
]);

const renewalsIn = (seen: readonly string[]) => {
  let failing = true;
  let refused = 0;
  const due: string[] = [];
  const counted: string[] = [];

  for (const entry of seen) {
    if (entry === "renewal counts" || entry === "renewal doesn't count") {
      counted.push(entry);
      due.push(
        failing || refused >= 3 ? "renewal doesn't count" : "renewal counts"
      );
    } else if (entry === "retrying") {
      failing = true;
    } else if (entry === "progress") {
      failing = false;
      refused = 0;
    } else if (entry === "refused check") {
      refused += 1;
    } else if (entry === "quiet check") {
      refused = 0;
    }
  }

  return { counted, due };
};

it.effect.prop(
  "a check nobody prompted never counts as the reader making progress; a notice, a new connection and the first answer after a failure do; from a failure, or the third refused check in a row, until the next answer, renewals don't count either",
  {
    random: Schema.Array(Step).check(Schema.isMaxLength(8)),
    seed: Schema.String,
  },
  ({ random, seed }) =>
    Effect.gen(function* progress() {
      const steps = [
        ...random,
        "long failure" as const,
        ...Array.from({ length: 3 }, () => "refused check" as const),
        "quiet check" as const,
        "quiet check" as const,
      ];

      const current = lease(yield* Clock.currentTimeMillis);
      const left = [...steps];
      const seen: string[] = [];
      let returning = Effect.void;

      const answer = Effect.succeed({
        events: [],
        hasMore: false,
        throughSeq: 0,
      });

      const mailbox = yield* RatKingMailbox.pipe(
        Effect.provide(
          Layer.mock(RatKingMailbox, {
            lease: {
              acquire: () => Effect.succeed(current),
              release: () => Effect.void,
              renew: () => Clock.currentTimeMillis.pipe(Effect.map(lease)),
              resolve: () => Effect.succeed(current),
            },
            watch: (_after, _fence, _onRetry, _idle, recheck) => {
              const ask = recheck?.ask ?? Effect.never;

              const refusal = new MailboxClientError({
                error: "MailboxUnavailable",
                reason: "transient",
                status: 503,
              });

              const next: Effect.Effect<
                Effect.Success<typeof answer>,
                MailboxClientError
              > = Effect.suspend(() => {
                const step = left.shift();

                if (step === undefined) {
                  return Effect.never;
                }

                const reached = Effect.sync(() => {
                  seen.push(step);
                });

                if (step === "notice") {
                  return Effect.andThen(reached, answer);
                }

                if (step === "refused check") {
                  return ask.pipe(
                    Effect.andThen(reached),
                    Effect.andThen(recheck?.missed(refusal) ?? Effect.void),
                    Effect.andThen(next)
                  );
                }

                if (step === "long failure") {
                  returning = Effect.sleep("200 seconds");
                }

                return Effect.andThen(
                  Effect.andThen(ask, reached),
                  step === "quiet check" ? answer : Effect.fail(refusal)
                );
              });

              return Stream.concat(
                Stream.fromEffect(
                  Effect.suspend(() => {
                    const wait = returning;
                    returning = Effect.void;

                    return Effect.andThen(wait, answer);
                  })
                ),
                Stream.fromEffectRepeat(next)
              );
            },
          })
        )
      );

      yield* consume(mailbox, current.did, () => Effect.void, {
        harness: current.harness,
        onLease: (_lease, progressed, source) =>
          Effect.sync(() => {
            if (source === "intake") {
              seen.push("progress");
            }

            if (source === "renew") {
              seen.push(
                progressed ? "renewal counts" : "renewal doesn't count"
              );
            }
          }),
        onRetry: () =>
          Effect.sync(() => {
            seen.push("retrying");
          }),
      }).pipe(Effect.forkScoped);
      yield* TestClock.adjust("3 hours");

      let refused = 0;

      const expected = steps.flatMap((step) => {
        const failing = refused >= 3;
        refused = step === "refused check" ? refused + 1 : 0;

        if (step === "failed check" || step === "long failure") {
          return [step, "retrying", "progress"];
        }

        return step === "notice" || (step === "quiet check" && failing)
          ? [step, "progress"]
          : [step];
      });

      expect(seen.filter((entry) => !entry.startsWith("renewal"))).toEqual([
        "progress",
        ...expected,
      ]);

      const { counted, due } = renewalsIn(seen);
      expect(counted).toEqual(due);
    }).pipe(Random.withSeed(seed), Effect.scoped),
  { arbitrary: { runs: 60 } }
);

it.effect(
  "a check refused for good, not because the mailbox is unavailable, ends the reader at once with that error",
  () =>
    Effect.gen(function* refusedForGood() {
      const current = lease(yield* Clock.currentTimeMillis);

      const refusal = new MailboxClientError({
        error: "Forbidden",
        reason: "not yours",
        status: 403,
      });

      const mailbox = yield* RatKingMailbox.pipe(
        Effect.provide(
          Layer.mock(RatKingMailbox, {
            lease: {
              acquire: () => Effect.succeed(current),
              release: () => Effect.void,
              renew: () => Clock.currentTimeMillis.pipe(Effect.map(lease)),
              resolve: () => Effect.succeed(current),
            },
            watch: (_after, _fence, _onRetry, _idle, recheck) =>
              Stream.fromEffect(
                (recheck?.ask ?? Effect.never).pipe(
                  Effect.andThen(recheck?.missed(refusal) ?? Effect.void),
                  Effect.as({ events: [], hasMore: false, throughSeq: 0 })
                )
              ),
          })
        )
      );

      const reader = yield* consume(mailbox, current.did, () => Effect.void, {
        harness: current.harness,
      }).pipe(Effect.flip, Effect.forkScoped);

      yield* TestClock.adjust("6 minutes");
      expect(yield* Fiber.join(reader)).toBe(refusal);
    }).pipe(Effect.scoped)
);
