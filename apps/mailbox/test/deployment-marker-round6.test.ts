import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { makeFakeShell } from "../../../packages/alchemy-nest/src/fake-shell.ts";
import {
  HostError,
  HostShell,
} from "../../../packages/alchemy-nest/src/host-shell.ts";
import { deploymentMarker } from "../../../stacks/nest/runtime.ts";

it.effect.prop(
  "transport failure must not masquerade as a missing deployment marker",
  [Schema.Int],
  ([n]) =>
    Effect.gen(function* failedRead() {
      const fake = yield* makeFakeShell();

      const error = new HostError({
        operation: "read",
        reason: `fixture ${n}`,
      });

      const result = yield* deploymentMarker(`/fixture/${n}/marker`).pipe(
        Effect.provideService(HostShell, {
          ...fake.shell,
          read: () => Effect.fail(error),
        }),
        Effect.flip
      );

      expect(result).toBe(error);
    })
);

it.effect.prop(
  "an explicitly supplied marker SHA must be a full object ID even on completion",
  [Schema.Int.check(Schema.isBetween({ maximum: 39, minimum: 1 }))],
  ([length]) =>
    Effect.gen(function* badPin() {
      const fake = yield* makeFakeShell();

      const result = yield* deploymentMarker("/fixture/marker").pipe(
        Effect.provideService(HostShell, {
          ...fake.shell,
          read: () =>
            Effect.succeed(
              new TextEncoder().encode(
                JSON.stringify({
                  phase: "done",
                  sha: "a".repeat(length),
                  started: 1_800_000_000_000,
                })
              )
            ),
        }),
        Effect.flip
      );

      expect(result._tag).toBe("SchemaError");
    })
);
