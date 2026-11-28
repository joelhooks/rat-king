import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { makeFakeShell } from "../../../packages/alchemy-nest/src/fake-shell.ts";
import { HostShell } from "../../../packages/alchemy-nest/src/host-shell.ts";
import {
  epoch,
  positive,
} from "../../../packages/alchemy-nest/test/nest-rule-generators.ts";
import { deploymentMarker } from "../../../stacks/nest/runtime.ts";

const marker = (path: string, text?: string) =>
  Effect.gen(function* readMarker() {
    const fake = yield* makeFakeShell();

    return yield* deploymentMarker(path).pipe(
      Effect.provideService(HostShell, {
        ...fake.shell,
        read: (requested) =>
          Effect.succeed(
            requested === path && text !== undefined
              ? new TextEncoder().encode(text)
              : undefined
          ),
      })
    );
  });

it.effect.prop(
  "runtime uses null only for a missing deployment marker, not an empty file",
  [positive],
  ([id]) =>
    Effect.gen(function* missingMarker() {
      const path = `/fixture/${id}/marker.json`;
      expect(yield* marker(path)).toBeNull();
      const error = yield* Effect.flip(marker(path, ""));
      expect(error._tag).toBe("SchemaError");
    })
);

it.effect.prop(
  "runtime preserves valid marker phase, start time, and optional revision",
  [epoch, Schema.Literals(["restarting", "done"]), Schema.Boolean],
  ([started, phase, pinned]) =>
    Effect.gen(function* validMarker() {
      const value = {
        phase,
        ...(pinned ? { sha: "ad".repeat(20) } : undefined),
        started,
      };

      expect(
        yield* marker(`/fixture/${started}/marker.json`, JSON.stringify(value))
      ).toEqual(value);
    })
);

it.effect.prop(
  "a deployment marker cannot invent completion with a phase outside the protocol",
  [epoch, positive],
  ([started, id]) =>
    Effect.gen(function* unknownPhase() {
      const error = yield* Effect.flip(
        marker(
          `/fixture/${id}/marker.json`,
          JSON.stringify({ phase: `other-${id}`, started })
        )
      );

      expect(error._tag).toBe("SchemaError");
    })
);

it.effect.prop(
  "runtime refuses marker start times encoded as strings instead of milliseconds",
  [epoch],
  ([started]) =>
    Effect.gen(function* wrongUnits() {
      const error = yield* Effect.flip(
        marker(
          "/fixture/marker.json",
          JSON.stringify({ phase: "done", started: `${started}` })
        )
      );

      expect(error._tag).toBe("SchemaError");
    })
);
