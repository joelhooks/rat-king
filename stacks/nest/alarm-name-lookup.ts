import { Clock, Effect, Ref, Result } from "effect";

import type { LookupGap, LookupTrouble } from "./alarm-heartbeat-schema.ts";
import { lookupTrouble } from "./maintenance-lookup.ts";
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
  readonly trouble: typeof LookupTrouble.Type | null;
}

const gapOf = (
  asked: ReadonlyMap<string, Asked>,
  missing: readonly string[]
): LookupGap | null => {
  const known = missing.flatMap((name) => asked.get(name) ?? []);

  const troubles = known.flatMap(({ target, trouble }) =>
    target === null && trouble !== null ? [trouble] : []
  );

  return troubles.length === 0
    ? null
    : {
        failed: troubles.length,
        kinds: [...new Set(troubles)].toSorted(),
        of: known.length,
      };
};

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
  const gap = yield* Ref.make<LookupGap | null>(null);

  return {
    resolve: Effect.fn("Alarm.lookUpNames")(function* resolve<
      E extends { readonly _tag: string },
      R,
    >(
      missing: readonly string[],
      find: (name: string) => Effect.Effect<Resolved | null, E, R>
    ) {
      const now = yield* Clock.currentTimeMillis;
      const prior = yield* Ref.get(memory);

      const answers = yield* Effect.forEach(
        dueNames(prior, missing, now),
        (name) =>
          find(name).pipe(
            Effect.result,
            Effect.map((answer): readonly [string, Asked] => [
              name,
              Result.isSuccess(answer)
                ? { at: now, target: answer.success, trouble: null }
                : {
                    at: now,
                    target: prior.get(name)?.target ?? null,
                    trouble: lookupTrouble(answer.failure),
                  },
            ])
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
      yield* Ref.set(gap, gapOf(asked, missing));

      return missing.flatMap((name) => {
        const target = asked.get(name)?.target ?? null;

        return target === null ? [] : [target];
      });
    }),
    takeGap: Ref.getAndSet(gap, null),
  };
});

export type NameLookup = Effect.Success<typeof nameLookup>;
