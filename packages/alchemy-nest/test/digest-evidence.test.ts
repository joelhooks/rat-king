import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { describe, expect } from "vitest";

import {
  emptySources,
  observeAlarms,
} from "../../../stacks/nest/alarm-sources.ts";
import type { AlarmFacts } from "../../../stacks/nest/alarm-sources.ts";
import { alarmCycle, emptyJournal } from "../../../stacks/nest/alarm.ts";
import { recorder, settings } from "./maintenance-fixtures.ts";

const healthy: typeof AlarmFacts.Type = {
  cacheBreaches: [],
  deploy: null,
  deployKnown: true,
  digest: "ok",
  doctor: true,
  entered: null,
  health: 200,
  measurementFailed: false,
  quarantinedHour: 0,
  readers: null,
  receipts: [],
  receiptsKnown: true,
  slots: { free: 100, max: 100 },
};

const digestFor = (facts: typeof AlarmFacts.Type) => {
  const first = observeAlarms(emptySources, facts, 60_000);

  return observeAlarms(first.sources, facts, 120_000).readings["digest.fail"];
};

describe("digest.fail evidence", () => {
  it("names each unavailable measurement", () => {
    expect(
      digestFor({
        ...healthy,
        failed: ["health", "readers"],
        measurementFailed: true,
      })
    ).toEqual({
      evidence: "Measurements unavailable: health, readers",
      severity: "warn",
      status: "firing",
    });
  });

  it("says the fleet digest failed when every measurement answered", () => {
    expect(
      observeAlarms(emptySources, { ...healthy, digest: "fail" }, 60_000)
        .readings["digest.fail"]
    ).toEqual({
      evidence: "Fleet digest failed",
      severity: "warn",
      status: "firing",
    });
  });

  it("names both when the digest failed and a measurement was missing", () => {
    expect(
      digestFor({
        ...healthy,
        digest: "fail",
        failed: ["deploy"],
        measurementFailed: true,
      })
    ).toMatchObject({
      evidence: "Fleet digest failed; Measurements unavailable: deploy",
    });
  });

  it("one missed measurement cycle is unknown, not a firing", () => {
    const missed = {
      ...healthy,
      failed: ["readers@alpha"],
      measurementFailed: true,
    };

    const first = observeAlarms(emptySources, missed, 60_000);
    const recovered = observeAlarms(first.sources, healthy, 120_000);
    const again = observeAlarms(recovered.sources, missed, 180_000);

    expect(first.readings["digest.fail"]).toEqual({ status: "unknown" });
    expect(recovered.readings["digest.fail"]).toEqual({ status: "ok" });
    expect(again.readings["digest.fail"]).toEqual({ status: "unknown" });
  });

  it.effect.prop(
    "without a digest, two missed cycles fire and the first clean cycle clears",
    [Schema.Int.check(Schema.isBetween({ maximum: 86_400_000, minimum: 1 }))],
    ([at]) =>
      Effect.gen(function* proof() {
        const clean = { ...healthy, digest: null };

        const missed = {
          ...clean,
          failed: ["readers@alpha"],
          measurementFailed: true,
        };

        const output = recorder();

        const first = yield* alarmCycle(
          emptyJournal,
          missed,
          at,
          settings,
          output.ports
        );

        expect(first.alarms["digest.fail"]?.value ?? "ok").toBe("ok");

        const firing = yield* alarmCycle(
          first,
          missed,
          at + 60_000,
          settings,
          output.ports
        );

        expect(firing.alarms["digest.fail"]?.value).toBe("firing");

        const recovered = yield* alarmCycle(
          firing,
          clean,
          at + 120_000,
          settings,
          output.ports
        );

        expect(recovered.alarms["digest.fail"]?.value).toBe("recovered");

        const settled = yield* alarmCycle(
          recovered,
          clean,
          at + 2 * 60 * 60_000 + 120_000,
          settings,
          output.ports
        );

        expect(settled.alarms["digest.fail"]?.value ?? "ok").toBe("ok");

        const notices = output.sent.filter(({ key }) => key === "digest.fail");

        expect(notices).toHaveLength(2);

        expect(notices[1]?.text).toContain("digest.fail cleared");
      })
  );
});
