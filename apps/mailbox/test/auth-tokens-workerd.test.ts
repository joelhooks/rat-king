import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";

import { runWorkerd } from "./workerd.ts";

it.effect(
  "a token works at most once and never after it expires, while the releases that record it in the old table, in both and in the new one replace each other in either direction; the last two hold whatever their callers' clocks say, tell an expired token from a reused one, and write the tables they state",
  () =>
    Effect.gen(function* exerciseWorker() {
      expect(yield* runWorkerd("auth-tokens-worker.ts")).toBe(0);
    }),
  120_000
);
