import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";

import { runWorkerd } from "./workerd.ts";

it.effect(
  "workerd retires cached template DIDs as self and off-template backfills as operator",
  () =>
    Effect.gen(function* exerciseWorker() {
      expect(yield* runWorkerd("directory-retire-worker.ts")).toBe(0);
    })
);
