import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { it } from "@effect/vitest";
import { MailboxClientError } from "@rat-king/mailbox-client";
import { Deferred, Effect, Fiber, Option, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { IdentityError } from "../src/identity.ts";
import { LEASE_TTL_MS } from "../src/lease-recovery.ts";
import {
  IDENTITY_NOTICE_AFTER,
  boundIntake,
  readerProgress,
  superviseRetries,
} from "../src/reader-liveness.ts";
import type { IntakeBudget, ReaderRetry } from "../src/reader-liveness.ts";

setFlagsFromString("--expose-gc");

const collectGarbage = () => {
  runInNewContext("gc()");
};

const afterRealTimerTick = Effect.sleep("20 millis");

const GC_PASSES = 10;

const retainedBytes = Effect.gen(function* retainedBytes() {
  yield* afterRealTimerTick;
  collectGarbage();

  return process.memoryUsage().heapUsed;
});

const FRAME_BUDGET_BYTES = 2_000_000;

const verifiedEvents = (budget: IntakeBudget, count: number) =>
  Effect.gen(function* verifyRepeatedly() {
    for (let event = 0; event < count; event += 1) {
      yield* budget.verified;
      yield* Effect.yieldNow;
    }
  });

const failureOf = (identity: boolean, index: number) =>
  identity
    ? new IdentityError({ reason: `identity ${index}` })
    : new MailboxClientError({
        error: "MailboxUnavailable",
        reason: `mailbox ${index}`,
      });

const expectedRetries = (identities: readonly boolean[], start: number) => {
  let consecutive = 0;

  return identities.map((identity, index) => {
    consecutive = identity ? consecutive + 1 : 0;

    return {
      attempt: start + index + 1,
      notice: consecutive >= IDENTITY_NOTICE_AFTER,
      reason: identity ? `identity ${index}` : `mailbox ${index}`,
    };
  });
};

it.effect.prop(
  "supervise counts every failure, resets the identity run on any other error and gives notice from the third identity failure in a row",
  [
    Schema.Array(Schema.Boolean).check(Schema.isMaxLength(30)),
    Schema.Int.check(Schema.isBetween({ maximum: 1000, minimum: 0 })),
  ],
  ([identities, start]) =>
    Effect.gen(function* proof() {
      const attempts = yield* Ref.make(start);
      const seen: ReaderRetry[] = [];
      let index = 0;

      const work = Effect.suspend(() => {
        const current = index;
        index += 1;

        return current < identities.length
          ? Effect.fail(failureOf(identities[current] === true, current))
          : Effect.succeed(current);
      });

      const result = yield* superviseRetries(work, attempts, (_, retry) =>
        Effect.sync(() => {
          seen.push(retry);
        })
      );

      expect(result).toBe(identities.length);
      expect(yield* Ref.get(attempts)).toBe(start + identities.length);
      expect(
        seen.map(({ attempt, notice, reason }) => ({
          attempt,
          notice: Option.isSome(notice),
          reason,
        }))
      ).toEqual(expectedRetries(identities, start));
    })
);

it.live.prop(
  "supervise keeps no older failure reachable while its last attempt is still running",
  [Schema.Int.check(Schema.isBetween({ maximum: 40, minimum: 3 }))],
  ([failures]) =>
    Effect.gen(function* proof() {
      const refs: WeakRef<IdentityError>[] = [];
      const running = yield* Deferred.make<true>();
      const attempts = yield* Ref.make(0);
      let attempt = 0;

      const work = Effect.suspend(() => {
        attempt += 1;

        if (attempt > failures) {
          return Deferred.succeed(running, true).pipe(
            Effect.andThen(Effect.never)
          );
        }

        const failure = new IdentityError({ reason: `attempt ${attempt}` });
        refs.push(new WeakRef(failure));

        return Effect.fail(failure);
      });

      const fiber = yield* superviseRetries(
        work,
        attempts,
        () => Effect.void
      ).pipe(Effect.forkChild);

      yield* Deferred.await(running);

      const olderThanLast = refs.slice(0, -1);

      const stillReachable = () =>
        olderThanLast.filter((ref) => ref.deref() !== undefined);

      let reachable = stillReachable();

      for (let pass = 0; pass < GC_PASSES && reachable.length > 0; pass += 1) {
        yield* afterRealTimerTick;
        collectGarbage();
        reachable = stillReachable();
      }

      yield* Fiber.interrupt(fiber);

      expect(reachable.length).toBe(0);
    })
);

it.live.prop(
  "the intake budget keeps no memory per intake event over a consumer's life",
  [Schema.Int.check(Schema.isBetween({ maximum: 40_000, minimum: 20_000 }))],
  ([events]) =>
    Effect.gen(function* proof() {
      const grown = yield* boundIntake((budget) =>
        Effect.gen(function* consumer() {
          yield* verifiedEvents(budget, 100);
          const before = yield* retainedBytes;
          yield* verifiedEvents(budget, events);

          return (yield* retainedBytes) - before;
        })
      );

      expect(grown).toBeLessThan(FRAME_BUDGET_BYTES);
    }),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);

it.effect.prop(
  "the progress watchdog keeps no memory per wake over a reader's life",
  [Schema.Int.check(Schema.isBetween({ maximum: 30_000, minimum: 15_000 }))],
  ([wakes]) =>
    Effect.gen(function* proof() {
      const half = LEASE_TTL_MS;
      const progress = yield* readerProgress;
      const watchdog = yield* progress.stalled.pipe(Effect.forkChild);

      const markedWakes = (count: number) =>
        Effect.gen(function* markAndWake() {
          for (let wake = 0; wake < count; wake += 1) {
            yield* progress.mark;
            yield* TestClock.adjust(half);
          }
        });

      yield* TestClock.adjust(half);
      yield* markedWakes(100);
      collectGarbage();
      const before = process.memoryUsage().heapUsed;
      yield* markedWakes(wakes);
      collectGarbage();
      const grown = process.memoryUsage().heapUsed - before;

      expect(watchdog.pollUnsafe()).toBeUndefined();

      yield* Fiber.interrupt(watchdog);

      expect(grown).toBeLessThan(FRAME_BUDGET_BYTES);
    }),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);
