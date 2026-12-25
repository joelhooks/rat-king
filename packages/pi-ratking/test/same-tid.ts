import { tid } from "@rat-king/mailbox-client";
import { Clock, Effect } from "effect";
import { expect, vi } from "vitest";

const ALPHABET = "234567abcdefghijklmnopqrstuvwxyz";

const partsOf = (id: string) => {
  let number = 0n;

  for (const letter of id) {
    number = number * 32n + BigInt(ALPHABET.indexOf(letter));
  }

  return {
    clockId: Number(number % 1024n),
    micros: Number((number / 1024n) % 1000n),
    millis: Number(number / 1_024_000n),
  };
};

export const withId = <
  A extends { readonly aad: { readonly messageId: string } },
  E,
  R,
>(
  id: string,
  seal: Effect.Effect<A, E, R>
) =>
  Effect.gen(function* sealWithId() {
    const { clockId, micros, millis } = partsOf(id);
    const clock = yield* Clock.Clock;

    const random = vi
      .spyOn(crypto, "getRandomValues")
      .mockImplementationOnce((array) => {
        if (array instanceof Uint16Array) {
          array.set([clockId, micros]);
        }

        return array;
      });

    const envelope = yield* seal.pipe(
      Effect.provideService(Clock.Clock, {
        currentTimeMillis: Effect.succeed(millis),
        currentTimeMillisUnsafe: () => millis,
        currentTimeNanos: clock.currentTimeNanos,
        currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
        monotonicTimeNanos: clock.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        sleep: (duration) => clock.sleep(duration),
      }),
      Effect.ensuring(
        Effect.sync(() => {
          random.mockRestore();
        })
      )
    );

    expect(tid(millis, clockId, micros)).toBe(id);
    expect(envelope.aad.messageId).toBe(id);

    return envelope;
  });
