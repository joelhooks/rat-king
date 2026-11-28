import { Clock, Duration, Effect, Fiber } from "effect";
import type { Latch } from "effect";

export const observeSleeps = (
  onSleep: (millis: number) => Latch.Latch | null
) =>
  Effect.gen(function* observedClock() {
    const clock = yield* Clock.Clock;

    return Clock.Clock.of({
      currentTimeMillis: clock.currentTimeMillis,
      currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
      currentTimeNanos: clock.currentTimeNanos,
      currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
      monotonicTimeNanos: clock.monotonicTimeNanos,
      monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
      sleep: (duration) =>
        Effect.suspend(() => {
          const registered = onSleep(Duration.toMillis(duration));
          const sleep = clock.sleep(duration);

          if (registered === null) {
            return sleep;
          }

          return Effect.gen(function* registerBeforeSignal() {
            const sleeper = yield* sleep.pipe(
              Effect.forkChild({ startImmediately: true })
            );

            yield* registered.open;

            return yield* Fiber.join(sleeper);
          });
        }),
    });
  });
