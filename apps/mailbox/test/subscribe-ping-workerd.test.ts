import { it } from "@effect/vitest";
import { Effect } from "effect";
import { expect } from "vitest";

import { runWorkerd } from "./workerd.ts";

it.effect(
  "a signed-in reader's ping is answered with the newest event number at most every ten seconds, changes nothing in the mailbox, and closes the line once the lease has ended or moved on",
  () =>
    Effect.gen(function* exerciseWorker() {
      expect(yield* runWorkerd("subscribe-ping-worker.ts")).toBe(0);
    })
);
