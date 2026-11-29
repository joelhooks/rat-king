import { it } from "@effect/vitest";
import { expect } from "vitest";

import {
  alarmHeartbeatFailure,
  nextAlarmHeartbeat,
} from "../../../stacks/nest/alarm-heartbeat.ts";

const now = 1_795_700_000_000;

it("a fresh clean heartbeat reads healthy", () => {
  expect(
    alarmHeartbeatFailure(
      { at: now - 60_000, consecutiveFailures: 0, outcome: "ok" },
      now
    )
  ).toBeNull();
  expect(
    alarmHeartbeatFailure(
      { at: now - 300_000, consecutiveFailures: 4, outcome: "ok" },
      now
    )
  ).toBeNull();
});

it("a dead alarm is caught: missing, stale, future-dated or failing in a row", () => {
  expect(alarmHeartbeatFailure(null, now)).toBe(
    "alarm worker: heartbeat missing or unreadable"
  );
  expect(
    alarmHeartbeatFailure(
      { at: now - 300_001, consecutiveFailures: 0, outcome: "ok" },
      now
    )
  ).toBe("alarm worker: heartbeat older than 5 minutes");
  expect(
    alarmHeartbeatFailure(
      { at: now + 1, consecutiveFailures: 0, outcome: "ok" },
      now
    )
  ).toBe("alarm worker: heartbeat clock invalid");
  expect(
    alarmHeartbeatFailure(
      { at: now, consecutiveFailures: 5, outcome: "Alarm cycle timed out" },
      now
    )
  ).toBe("alarm worker: 5 cycles failed in a row (Alarm cycle timed out)");
});

it("a stale heartbeat from a retired host fails, and a fresh one on the live host clears it", () => {
  const retired = {
    at: 1_795_656_459_992,
    consecutiveFailures: 0,
    outcome: "ok" as const,
  };
  expect(alarmHeartbeatFailure(retired, 1_795_900_000_000)).not.toBeNull();
  const live = nextAlarmHeartbeat(retired, 1_795_900_000_000, "ok");
  expect(alarmHeartbeatFailure(live, 1_795_900_030_000)).toBeNull();
});
