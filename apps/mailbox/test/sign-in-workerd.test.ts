import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";

import { runWorkerd } from "./workerd.ts";

it.effect(
  "a sign-in the mailbox could not check closes the line with 4503 and one log line naming the cause, a real refusal closes it with 4401, and today's reader connects again by itself after a 4503",
  () =>
    Effect.gen(function* exerciseWorker() {
      expect(yield* runWorkerd("sign-in-worker.ts")).toBe(0);
    }),
  60_000
);
