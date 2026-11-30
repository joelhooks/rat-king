import { it } from "@effect/vitest";
import { Arbitrary, DateTime, Schema } from "effect";
import { expect } from "vitest";

import { wakeCheck } from "../src/t3-wake.ts";

const Condition = Schema.Literals([
  "eligible",
  "approval",
  "active",
  "archived",
  "deleted",
  "stale",
  "too-recent",
  "future",
  "invalid-date",
  "initial",
  "fallback",
  "rolled_back",
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

const statuses: Partial<Record<typeof Condition.Type, string>> = {
  initial: "idle",
  preparing: "preparing",
  queued: "queued",
  rolled_back: "rolled_back",
  running: "running",
  starting: "starting",
  waiting: "waiting",
};

it.prop(
  "only an idle, unblocked thread whose current run settled outside the quiet window can wake",
  [
    Arbitrary.schema(Condition),
    Arbitrary.schema(
      Schema.Int.check(Schema.isBetween({ maximum: 120, minimum: 1 }))
    ),
  ],
  ([condition, minutes]) => {
    const now = Date.UTC(2026, 0, 1);

    const quietMs = minutes * 60_000;

    let time = now - quietMs;

    if (condition === "too-recent") {
      time += 1;
    } else if (condition === "future") {
      time = now + 1;
    }

    const completed = DateTime.formatIso(DateTime.makeUnsafe(time));

    const completion = new Map([
      ["invalid-date", "not a date"],
      ["fallback", null],
    ]);

    const latestRunId = new Map([
      ["initial", null],
      ["stale", "run-2"],
    ]);

    const proof = wakeCheck({
      now,
      projection: {
        archived_at: condition === "archived" ? completed : null,
        completed_at: completion.has(condition)
          ? (completion.get(condition) ?? null)
          : completed,
        created_at: completed,
        deleted_at: condition === "deleted" ? completed : null,
        run_id: condition === "initial" ? null : "run-1",
        updated_at: completed,
      },
      quietMs,
      thread: {
        activeRunId: condition === "active" ? "run-2" : null,
        archived: false,
        latestRunId: latestRunId.has(condition)
          ? (latestRunId.get(condition) ?? null)
          : "run-1",
        pendingRequestCount: condition === "approval" ? 1 : 0,
        status: statuses[condition] ?? "completed",
        threadId: "thread-1",
      },
    });

    expect(proof !== undefined).toBe(
      ["eligible", "initial", "fallback", "rolled_back"].includes(condition)
    );
  }
);
