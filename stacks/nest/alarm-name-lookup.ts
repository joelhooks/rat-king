import { Clock, Effect, Option, Ref } from "effect";

import type { maintenanceRecipient } from "./maintenance-lookup.ts";

type Resolved = NonNullable<
  Effect.Success<ReturnType<typeof maintenanceRecipient>>
>;

export const LOOKUP_NAMES = 8;

export const LOOKUP_AGAIN_MS = 300_000;

export const LOOKUP_KEEP_MS = 3_600_000;

interface Asked {
  readonly at: number;
  readonly target: Resolved | null;
}

const stale = ({ at, target }: Asked, now: number) =>
  now - at >= (target === null ? LOOKUP_AGAIN_MS : LOOKUP_KEEP_MS);

const dueNames = (
  asked: ReadonlyMap<string, Asked>,
  missing: readonly string[],
  now: number
) =>
  missing
    .filter((name) => {
      const prior = asked.get(name);

      return prior === undefined || stale(prior, now);
    })
    .toSorted(
      (left, right) => (asked.get(left)?.at ?? 0) - (asked.get(right)?.at ?? 0)
    )
    .slice(0, LOOKUP_NAMES);

export const nameLookup = Effect.gen(function* nameLookup() {
  const memory = yield* Ref.make<ReadonlyMap<string, Asked>>(new Map());

  return {
    resolve: Effect.fn("Alarm.lookUpNames")(function* resolve<E, R>(
      missing: readonly string[],
      find: (name: string) => Effect.Effect<Resolved | null, E, R>
    ) {
      const now = yield* Clock.currentTimeMillis;
      const prior = yield* Ref.get(memory);

      const answers = yield* Effect.forEach(
        dueNames(prior, missing, now),
        (name) =>
          find(name).pipe(
            Effect.option,
            Effect.map((answer) => {
              const target = Option.getOrElse(
                answer,
                () => prior.get(name)?.target ?? null
              );

              return [name, { at: now, target }] as const;
            })
          ),
        { concurrency: LOOKUP_NAMES }
      );

      const asked = new Map([
        ...[...prior].filter(
          ([name, item]) => missing.includes(name) || !stale(item, now)
        ),
        ...answers,
      ]);

      yield* Ref.set(memory, asked);

      return missing.flatMap((name) => {
        const target = asked.get(name)?.target ?? null;

        return target === null ? [] : [target];
      });
    }),
  };
});

export type NameLookup = Effect.Success<typeof nameLookup>;
