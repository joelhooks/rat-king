import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";

import { localExec } from "../src/local-exec.ts";

it.effect(
  "retired release cleanup passes its filesystem and Git fixtures",
  () =>
    Effect.gen(function* verifyRetiredReleases() {
      const shell = yield* localExec;

      const result = yield* shell.exec([
        "python3",
        "-B",
        new URL(
          "../../../stacks/nest/test_retired_ship_releases.py",
          import.meta.url
        ).pathname,
      ]);

      expect(result.code, result.stdout).toBe(0);
      expect(result.stdout).toMatch(/Ran [1-9]\d* tests/u);
    }).pipe(Effect.provide(NodeServices.layer))
);
