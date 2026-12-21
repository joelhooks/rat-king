import { expect } from "@effect/vitest";
import { Effect, flow } from "effect";
import { asyncModelRun } from "fast-check";

import { textDigest } from "../../../../packages/alchemy-nest/src/files.ts";
import { pendingKey } from "../../src/replica.ts";

const watermark = (value: number) =>
  `0000000000000001:${value.toString(16).padStart(16, "0")}`;

interface Model {
  head: number;
}

export const exerciseModel = (
  origin: string,
  name: string,
  steps: readonly number[]
) => {
  const commands = steps.map((target) => ({
    check: () => true,
    run: flow(
      (model: Model) =>
        Effect.gen(function* deliver() {
          const cut = {
            binding: "AUTH_TOKENS",
            data: {
              tokens: {
                columns: ["issuer", "jti", "exp"],
                removed: [],
                rows: [],
              },
            },
            name,
            previous: target === 1 ? null : watermark(target - 1),
            watermark: watermark(target),
          } as const;

          const body = JSON.stringify(cut);

          const objects = {
            [pendingKey(cut)]: JSON.stringify({
              body,
              digest: textDigest(body),
              sampled: 1,
            }),
          };

          const result = yield* Effect.promise(
            fetch.bind(globalThis, origin, {
              body: JSON.stringify({ name, objects, probe: "unchanged" }),
              method: "POST",
            })
          );

          const gap = target > model.head + 1;
          expect(result.status).toBe(gap ? 409 : 200);

          if (!gap) {
            const response = yield* Effect.promise(result.json.bind(result));
            expect(response).toMatchObject({
              applied: target > model.head ? 1 : 0,
            });
            model.head = Math.max(target, model.head);
          }
        }),
      Effect.runPromise
    ),
    toString: () => `deliver ${target}`,
  }));

  return Effect.promise(
    asyncModelRun.bind(
      null,
      () => ({ model: { head: 0 }, real: origin }),
      commands
    )
  );
};
