import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { it } from "@effect/vitest";
import { Data, Deferred, Effect, Fiber, Schema } from "effect";
import { expect } from "vitest";

import { retryUntilSuccess } from "../src/reader-liveness.ts";

setFlagsFromString("--expose-gc");

const collectGarbage = () => {
  runInNewContext("gc()");
};

const afterRealTimerTick = Effect.sleep("1 millis");

class AttemptFailed extends Data.TaggedError("AttemptFailed")<{
  readonly attempt: number;
}> {}

it.live.prop(
  "a retry loop whose last attempt is still running keeps no older failure reachable",
  [Schema.Int.check(Schema.isBetween({ maximum: 40, minimum: 3 }))],
  ([failures]) =>
    Effect.gen(function* proof() {
      const refs: WeakRef<AttemptFailed>[] = [];
      const running = yield* Deferred.make<true>();
      let attempt = 0;

      const work = Effect.suspend(() => {
        attempt += 1;

        if (attempt > failures) {
          return Deferred.succeed(running, true).pipe(
            Effect.andThen(Effect.never)
          );
        }

        const failure = new AttemptFailed({ attempt });
        refs.push(new WeakRef(failure));

        return Effect.fail(failure);
      });

      const fiber = yield* retryUntilSuccess(work, 0, (_, seen) =>
        Effect.succeed(seen + 1)
      ).pipe(Effect.forkChild);

      yield* Deferred.await(running);
      yield* afterRealTimerTick;
      collectGarbage();

      const olderThanLast = refs.slice(0, -1);

      const reachable = olderThanLast.filter(
        (ref) => ref.deref() !== undefined
      );

      yield* Fiber.interrupt(fiber);

      expect(reachable.length).toBe(0);
    })
);

it.effect.prop(
  "each failure reaches the handler with the state it returned last",
  [Schema.Int.check(Schema.isBetween({ maximum: 40, minimum: 0 }))],
  ([failures]) =>
    Effect.gen(function* proof() {
      const seen: [number, number][] = [];
      let attempt = 0;

      const work = Effect.suspend(() => {
        attempt += 1;

        return attempt > failures
          ? Effect.succeed(attempt)
          : Effect.fail(new AttemptFailed({ attempt }));
      });

      const result = yield* retryUntilSuccess(work, 0, (failure, state) =>
        Effect.sync(() => {
          seen.push([failure.attempt, state]);

          return state + 1;
        })
      );

      expect(result).toBe(failures + 1);
      expect(seen).toEqual(
        Array.from({ length: failures }, (_, index) => [index + 1, index])
      );
    })
);
