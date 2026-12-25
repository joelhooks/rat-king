import { Clock, Duration, Effect, Queue } from "effect";
import type { Random } from "effect";
import { TestClock } from "effect/testing";

export const pinnedRandom: Random.Random = {
  nextDoubleUnsafe: () => 0.4,
  nextIntUnsafe: () => 1,
};

export const within = <A, E, R>(what: string, effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: "20 seconds",
      orElse: () =>
        Effect.die(new Error(`Waited 20 seconds of real time for ${what}`)),
    }),
    Effect.provideService(Clock.Clock, Clock.Clock.defaultValue())
  );

export const eventually = (what: string, check: () => boolean) =>
  within(
    what,
    Effect.sleep("2 millis").pipe(
      Effect.repeat({ until: () => Effect.sync(check) })
    )
  );

export const watchingSleeps = <A, E, R>(
  proof: (
    sleeping: (...millis: readonly number[]) => Effect.Effect<number>
  ) => Effect.Effect<A, E, R>
) =>
  Effect.gen(function* watchClock() {
    const clock = yield* TestClock.testClockWith(Effect.succeed);
    const sleeps = yield* Queue.unbounded<number>();

    const watched: TestClock.TestClock = {
      adjust: (duration) => clock.adjust(duration),
      currentTimeMillis: clock.currentTimeMillis,
      currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
      currentTimeNanos: clock.currentTimeNanos,
      currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
      monotonicTimeNanos: clock.monotonicTimeNanos,
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      setTime: (timestamp) => clock.setTime(timestamp),
      sleep: (duration) =>
        Effect.suspend(() => {
          Queue.offerUnsafe(sleeps, Math.round(Duration.toMillis(duration)));

          return clock.sleep(duration);
        }),
      withLive: (effect) => clock.withLive(effect),
    };

    return yield* proof((...millis) =>
      within(
        `a sleep of ${millis.join(" or ")} ms`,
        Queue.take(sleeps).pipe(
          Effect.repeat({ until: (slept) => millis.includes(slept) })
        )
      )
    ).pipe(Effect.provideService(Clock.Clock, watched));
  });
