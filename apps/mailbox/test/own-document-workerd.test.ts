import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";

import { runWorkerd } from "./workerd.ts";

it.effect(
  "a mailbox that reads its own document directly gets the same key or the same refusal as a call to itself, whatever was stored, retired, replaced or registered",
  () =>
    Effect.gen(function* exerciseWorker() {
      expect(yield* runWorkerd("own-document-worker.ts")).toBe(0);
    }),
  60_000
);
