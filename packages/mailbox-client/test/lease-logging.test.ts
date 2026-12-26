import { it } from "@effect/vitest";
import * as Lease from "@rat-king/lexicon/runtime.lease";
import {
  Arbitrary,
  Clock,
  DateTime,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Logger,
  Random,
  Result,
  Schema,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { consume } from "../src/consume.ts";
import { MailboxClientError } from "../src/error.ts";
import { RatKingMailbox } from "../src/mailbox.ts";

it.effect.each(["resume", "lapse", "loss", "plain"] as const)(
  "a renewing reader reports a bounded outage without hiding a terminal result: %s",
  (mode) => {
    const lines: string[] = [];
    const times: number[] = [];

    const logged = (event: string) =>
      lines.filter((line) => line.startsWith(`lease ${event} name=agent `));

    const logger = Logger.layer([
      Logger.make(({ message }) => {
        lines.push(String(message));
      }),
    ]);

    return Effect.gen(function* proof() {
      const acquired = yield* Deferred.make<boolean>();

      const lease = yield* Schema.decodeUnknownEffect(Lease.Main)({
        did: "did:web:agent.example.invalid",
        expiresAt: "1970-01-01T00:05:00.000Z",
        generation: 1,
        harness: {
          $type: "sh.mschf.ratking.runtime.lease#pi",
          sessionId: "test",
        },
        issuedAt: "1970-01-01T00:00:00.000Z",
        leaseId: "3mxcx45mn7sex",
      });

      const mailbox = yield* RatKingMailbox.pipe(
        Effect.provide(
          Layer.mock(RatKingMailbox, {
            lease: {
              acquire: () =>
                Deferred.succeed(acquired, true).pipe(Effect.as(lease)),
              release: () => Effect.void,
              renew: ({ expiresAt }) =>
                Effect.gen(function* renew() {
                  const now = yield* Clock.currentTimeMillis;
                  times.push(now);

                  if (mode === "loss" && times.length === 5) {
                    return yield* new MailboxClientError({
                      error: "LeaseMismatch",
                      reason: "fenced",
                    });
                  }

                  if (mode === "lapse" || now < 299_000) {
                    return yield* new MailboxClientError({
                      error: "MailboxUnavailable",
                      reason: "offline",
                    });
                  }

                  return yield* Schema.decodeUnknownEffect(Lease.Main)({
                    ...lease,
                    expiresAt,
                  }).pipe(Effect.orDie);
                }),
              resolve: () => Effect.succeed(lease),
            },
            watch: () => Stream.never,
          })
        )
      );

      const fiber = yield* consume(mailbox, lease.did, () => Effect.void, {
        harness: lease.harness,
        leaseName: "agent",
        renewalPolicy: mode === "plain" ? undefined : "backoff",
      }).pipe(Effect.result, Effect.forkScoped);

      yield* Deferred.await(acquired);
      yield* TestClock.adjust(300_001);
      const terminal = mode === "lapse" || mode === "loss";
      const attempts = times.length;
      expect(times.every((at) => at < 300_000)).toBe(true);
      expect(logged("renew-failed")).toHaveLength(
        mode === "plain" ? attempts - 1 : 1
      );
      expect(logged("renew-attempt")).toHaveLength(
        mode === "plain" ? attempts : 0
      );

      if (mode === "plain") {
        expect(logged("renew")).toHaveLength(1);
      } else {
        expect(attempts).toBeLessThan(70);
        const event = { lapse: "retry", loss: "loss", resume: "renew" }[mode];
        expect(logged(event)).toEqual([
          expect.stringContaining(`attempts=${attempts}`),
        ]);

        if (mode === "loss") {
          expect(attempts).toBe(5);
        } else {
          const gaps = times
            .slice(1)
            .map((at, index) => at - (times[index] ?? at));

          expect(gaps[0]).toBeGreaterThanOrEqual(500);
          expect(gaps[0]).toBeLessThan(1000);
          expect(gaps[1]).toBeGreaterThanOrEqual(1000);
          expect(gaps[2]).toBeGreaterThanOrEqual(2000);
          expect(Math.max(...gaps.slice(0, 7))).toBeLessThanOrEqual(4000);
          expect(
            new Set(gaps.filter((gap) => gap > 4000)).size
          ).toBeGreaterThan(3);
          expect(times.at(-1)).toBeGreaterThanOrEqual(299_000);
          expect(times.some((at, i) => at - (times[i - 1] ?? at) > 3000)).toBe(
            true
          );
          expect(times.filter((at) => at > 297_000).length).toBeGreaterThan(1);
        }
      }

      if (terminal) {
        expect(Result.isFailure(yield* Fiber.join(fiber))).toBe(true);
      } else {
        yield* Fiber.interrupt(fiber);
      }
    }).pipe(Effect.scoped, Effect.provide(logger), Random.withSeed("renew"));
  }
);

it.effect.prop(
  "lease lifecycle logs carry the name, generation, expiry and reason on one line",
  [Arbitrary.schema(Schema.Literals(["renew", "loss", "lapse", "budget"]))],
  ([outcome]) => {
    const lines: string[] = [];
    let renewalAttempts = 0;

    const logger = Logger.layer([
      Logger.make(({ message }) => {
        lines.push(String(message));
      }),
    ]);

    return Effect.gen(function* proof() {
      const acquired = yield* Deferred.make<boolean>();
      const renewed = yield* Deferred.make<boolean>();
      const now = yield* Clock.currentTimeMillis;

      const lease = yield* Schema.decodeUnknownEffect(Lease.Main)({
        did: "did:web:agent.example.invalid",
        expiresAt: DateTime.formatIso(DateTime.makeUnsafe(now + 10_000)),
        generation: 1,
        harness: {
          $type: "sh.mschf.ratking.runtime.lease#pi",
          sessionId: "test",
        },
        issuedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
        leaseId: "3mxcx45mn7sex",
      });

      const mailbox = yield* RatKingMailbox.pipe(
        Effect.provide(
          Layer.mock(RatKingMailbox, {
            lease: {
              acquire: () =>
                Deferred.succeed(acquired, true).pipe(Effect.as(lease)),
              release: () => Effect.void,
              renew: () =>
                Effect.gen(function* renewLease() {
                  if (outcome === "lapse") {
                    return yield* Effect.never;
                  }

                  if (outcome === "budget") {
                    renewalAttempts += 1;

                    if (renewalAttempts === 1) {
                      return yield* Effect.never;
                    }

                    yield* Effect.sleep(1751);

                    return yield* new MailboxClientError({
                      error: "MailboxUnavailable",
                      reason: "transient renewal failure",
                    });
                  }

                  if (outcome !== "renew") {
                    return yield* new MailboxClientError({
                      error: "LeaseMismatch",
                      reason: "refused\nby authority",
                    });
                  }

                  return yield* Schema.decodeUnknownEffect(Lease.Main)({
                    ...lease,
                    expiresAt: DateTime.formatIso(
                      DateTime.makeUnsafe(now + 300_000)
                    ),
                  }).pipe(Effect.orDie);
                }),
              resolve: () => Effect.succeed(lease),
            },
            watch: () => Stream.never,
          })
        )
      );

      const fiber = yield* consume(mailbox, lease.did, () => Effect.void, {
        harness: lease.harness,
        leaseName: "agent",
        onLease: (held) =>
          held.expiresAt === lease.expiresAt
            ? Effect.void
            : Deferred.succeed(renewed, true).pipe(Effect.asVoid),
      }).pipe(Effect.result, Effect.forkScoped);

      yield* Deferred.await(acquired);
      yield* TestClock.adjust(
        outcome === "lapse" || outcome === "budget" ? 10_001 : 5000
      );

      if (outcome === "renew") {
        yield* Deferred.await(renewed);
        yield* Fiber.interrupt(fiber);
      } else {
        expect(Result.isFailure(yield* Fiber.join(fiber))).toBe(true);
      }

      const events = lines.filter((line) => line.startsWith("lease "));

      for (const event of [
        "acquire",
        "renew-attempt",
        outcome === "budget" ? "retry" : outcome,
        "release",
      ]) {
        expect(events.some((line) => line.startsWith(`lease ${event} `))).toBe(
          true
        );
      }

      if (outcome === "budget") {
        expect(
          events.some(
            (line) =>
              line.startsWith("lease retry ") &&
              line.includes('reason="LeaseRenewalFailed:')
          )
        ).toBe(true);
        expect(events.some((line) => line.startsWith("lease lapse "))).toBe(
          false
        );
      }

      expect(
        events.every(
          (line) =>
            !line.includes("\n") &&
            / name=agent generation=(?:1|new) expiresAt=\S+ reason=/u.test(line)
        )
      ).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(logger));
  }
);
