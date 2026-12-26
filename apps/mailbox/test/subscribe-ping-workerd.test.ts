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

it.effect(
  "the real reader pings the real mailbox: it asks nothing while it is up to date and finds a letter it was never told about at its next ping",
  () =>
    Effect.gen(function* exerciseReader() {
      expect(yield* runWorkerd("subscribe-reader-worker.ts")).toBe(0);
    })
);
