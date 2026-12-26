import { it } from "@effect/vitest";
import { Clock, Deferred, Duration, Effect, Logger, Schema } from "effect";
import { expect } from "vitest";

import { reportStandstill } from "../src/standstill.ts";

const between = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ maximum, minimum }));

const Stops = Schema.Array(
  Schema.Struct({ runsFor: between(0, 2500), standsFor: between(0, 40_000) })
).check(Schema.isMaxLength(12));

const runningClock = (real: Clock.Clock) => {
  const sleepers = new Map<Deferred.Deferred<boolean>, number>();
  let now = 0;

  const clock: Clock.Clock = {
    currentTimeMillis: Effect.sync(() => now),
    currentTimeMillisUnsafe: () => now,
    currentTimeNanos: real.currentTimeNanos,
    currentTimeNanosUnsafe: () => real.currentTimeNanosUnsafe(),
    monotonicTimeNanos: real.monotonicTimeNanos,
    monotonicTimeNanosUnsafe: () => real.monotonicTimeNanosUnsafe(),
    sleep: (duration) =>
      Effect.gen(function* sleep() {
        const woken = yield* Deferred.make<boolean>();

        sleepers.set(woken, now + Duration.toMillis(duration));
        yield* Deferred.await(woken);
      }),
  };

  const standStill = Effect.fnUntraced(function* standStill(ms: number) {
    now += ms;

    for (const [woken, due] of sleepers) {
      if (due <= now) {
        sleepers.delete(woken);
        yield* Deferred.succeed(woken, true);
      }
    }

    for (let turn = 0; turn < 5; turn += 1) {
      yield* Effect.yieldNow;
    }
  });

  return { clock, standStill };
};

it.effect.prop(
  "a process that stood still for five seconds or more logs one line with the length, at most a second short, and nothing for less than four seconds, however far its last sleep had got",
  { stops: Stops },
  ({ stops }) =>
    Effect.gen(function* prove() {
      const { clock, standStill } = runningClock(yield* Clock.Clock);
      const lines: string[] = [];

      yield* reportStandstill.pipe(
        Effect.provideService(Clock.Clock, clock),
        Effect.provide(
          Logger.layer([
            Logger.make(({ message }) => {
              lines.push(String(message));
            }),
          ])
        ),
        Effect.forkScoped
      );
      yield* standStill(0);

      for (const { runsFor, standsFor } of [
        ...stops,
        { runsFor: 1, standsFor: 5000 },
        { runsFor: 999, standsFor: 5000 },
        { runsFor: 0, standsFor: 3999 },
      ]) {
        for (let ran = 0; ran < runsFor; ran += 1) {
          yield* standStill(1);
        }

        lines.length = 0;
        yield* standStill(standsFor);

        const told = lines.map((line) =>
          Number(/^T3 relay stood still ms=(?<ms>\d+)$/u.exec(line)?.groups?.ms)
        );

        if (standsFor >= 5000) {
          expect(told.length).toBe(1);
        }

        if (standsFor < 4000) {
          expect(told).toEqual([]);
        }

        for (const ms of told) {
          expect(ms).toBeGreaterThanOrEqual(standsFor - 1000);
          expect(ms).toBeLessThanOrEqual(standsFor);
        }
      }
    }).pipe(Effect.scoped)
);
