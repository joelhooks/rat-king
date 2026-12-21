import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";

import { transitionScript } from "../../../stacks/nest/memory-transition.ts";
import { fleetMemoryLimits } from "../../../stacks/nest/stop-memory.ts";
import { localExec } from "../src/local-exec.ts";

it.effect(
  "the live transition refuses drift, preserves CPU and invocations, tolerates cache reclaim and reloads only once",
  () =>
    Effect.gen(function* transition() {
      const shell = yield* localExec;

      const result = yield* shell.exec([
        "python3",
        new URL("memory-transition-fixture.py", import.meta.url).pathname,
        transitionScript,
        JSON.stringify(fleetMemoryLimits),
      ]);

      expect(result.code).toBe(0);
    }).pipe(Effect.provide(NodeServices.layer))
);
