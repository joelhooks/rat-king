import { expect, it } from "@effect/vitest";
import { Clock, Effect, flow, Schema } from "effect";
import { constant } from "effect/Function";

import { drain } from "../../apps/mailbox/src/replica-queue.ts";

it.live.prop(
  "a cold cell on the next page gets a turn before a hot cell's second cut and backlog counts toward lag",
  {
    age: Schema.Int.check(Schema.isBetween({ maximum: 60_000, minimum: 1000 })),
  },
  ({ age }) =>
    Effect.gen(function* backlog() {
      const now = yield* Clock.currentTimeMillis;

      const hot = Array.from({ length: 301 }, (_, index) => ({
        key: `pending/hot/${String(index).padStart(4, "0")}`,
        uploaded: { getTime: constant(index === 300 ? now - age : now) },
      }));

      const cold = {
        key: "pending/cold/0001",
        uploaded: { getTime: constant(now) },
      };

      const seen: string[] = [];

      const result = yield* drain(
        {
          delete: flow(constant(Effect.void), Effect.runPromise),
          get: flow(
            (key: string) =>
              Effect.sync(() => {
                seen.push(key);

                return null;
              }),
            Effect.runPromise
          ),
          list: flow(
            ({ cursor }: { cursor?: string }) =>
              cursor === undefined
                ? { cursor: "more", objects: hot, truncated: true }
                : { objects: [cold], truncated: false },
            Effect.succeed,
            Effect.runPromise
          ),
          put: flow(constant(Effect.succeed(null)), Effect.runPromise),
        },
        () => Effect.succeed(false)
      );

      expect(seen.slice(0, 2)).toContain(cold.key);
      expect(seen).not.toContain(hot.at(-1)?.key);
      expect(result).toMatchObject({
        backlog: true,
        examined: 300,
        queued: 302,
      });
      expect(result.lagMs).toBeGreaterThanOrEqual(age);
    }),
  { arbitrary: { runs: 5 } }
);
