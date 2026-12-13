import { it } from "@effect/vitest";
import { Match, Schema } from "effect";
import { expect } from "vitest";

import { StageConfig } from "../../../stacks/nest/stage-config.ts";

it.prop(
  "stage config rejects missing fields, unknown settings and invalid stage or boolean values",
  [StageConfig, Schema.Literals(["missing", "unknown", "stage", "boolean"])],
  ([config, mutation]) => {
    const runtime = { ...config.runtime };

    const candidate = Match.value(mutation).pipe(
      Match.when("missing", () => ({ ...config, runtime: {} })),
      Match.when("unknown", () => ({
        ...config,
        runtime: { ...runtime, UNDECLARED: "fixture.invalid" },
      })),
      Match.when("stage", () => ({
        ...config,
        runtime: { ...runtime, RAT_KING_STAGE: "fixture.invalid" },
      })),
      Match.when("boolean", () => ({
        ...config,
        runtime: { ...runtime, RAT_KING_CLAUDE_SIDECAR: "false" },
      })),
      Match.exhaustive
    );

    expect(
      Schema.decodeUnknownOption(StageConfig)(candidate, {
        onExcessProperty: "error",
      })._tag
    ).toBe("None");
  }
);
