import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { asyncModelRun } from "fast-check";
import type { AsyncCommand } from "fast-check";
import { describe, expect } from "vitest";

import { HEALTH_UNAVAILABLE_SPAN_MS } from "../../../stacks/nest/alarm-config.ts";
import {
  emptySources,
  observeAlarms,
} from "../../../stacks/nest/alarm-sources.ts";
import type {
  AlarmFacts,
  SourceState,
} from "../../../stacks/nest/alarm-sources.ts";
import { healthUnavailableSummary } from "../../../stacks/nest/health.ts";
import { healthy } from "./maintenance-fixtures.ts";

const START = Date.parse("2026-12-13T08:00:00Z");

const Cycle = Schema.Struct({
  digestFail: Schema.Boolean,
  health: Schema.Boolean,
  other: Schema.Boolean,
  seconds: Schema.Int.check(Schema.isBetween({ maximum: 300, minimum: 30 })),
});

type CycleValue = typeof Cycle.Type;

interface Model {
  healthCount: number;
  healthSince: number | undefined;
  misses: number;
  now: number;
}

interface Real {
  sources: typeof SourceState.Type;
}

const factsOf = (cycle: CycleValue): typeof AlarmFacts.Type => {
  const failed = [
    ...(cycle.health ? ["health"] : []),
    ...(cycle.other ? ["readers@alpha"] : []),
  ];

  return {
    ...healthy,
    digest: cycle.digestFail ? "fail" : "ok",
    failed,
    measurementFailed: failed.length > 0,
  };
};

const expected = (cycle: CycleValue, model: Model) => {
  const overdue =
    model.healthSince !== undefined &&
    model.now - model.healthSince >= HEALTH_UNAVAILABLE_SPAN_MS;

  const counted = cycle.other || overdue;

  if (counted) {
    model.misses = Math.min(model.misses + 1, 2);
  } else if (!cycle.health) {
    model.misses = 0;
  }

  if (cycle.digestFail || (counted && model.misses >= 2)) {
    return { overdue, status: "firing" as const };
  }

  return {
    overdue,
    status: cycle.health || cycle.other ? "unknown" : ("ok" as const),
  };
};

const step = (cycle: CycleValue): AsyncCommand<Model, Real> => ({
  check: () => true,
  run: Effect.fn("Test.healthHold.tick")(
    function* run(model: Model, real: Real) {
      model.now += cycle.seconds * 1000;

      model.healthSince = cycle.health
        ? (model.healthSince ?? model.now)
        : undefined;

      model.healthCount += cycle.health ? 1 : 0;

      const observed = yield* Effect.sync(() =>
        observeAlarms(real.sources, factsOf(cycle), model.now)
      );

      real.sources = observed.sources;

      const reading = observed.readings["digest.fail"];

      const want = expected(cycle, model);

      expect(reading.status).toBe(want.status);

      if (reading.status === "firing") {
        expect(reading.severity).toBe("warn");

        expect(
          reading.evidence.includes(
            "health unavailable for at least 15 minutes"
          )
        ).toBe(want.overdue);
      }

      expect(real.sources.healthUnavailableCount ?? 0).toBe(model.healthCount);
    },
    // oxlint-disable-next-line effect-tests/no-manual-effect-runtime-in-tests, typescript/promise-function-async -- fast-check owns the async command boundary.
    (effect) => Effect.runPromise(effect)
  ),
  toString: () => JSON.stringify(cycle),
});

const healthDown = { digestFail: false, health: true, other: false };

const readingsOf = (
  cycles: readonly (typeof healthDown)[],
  every: number,
  extra: Partial<typeof AlarmFacts.Type> = {}
) => {
  let sources = emptySources;

  return cycles.map((cycle, index) => {
    const observed = observeAlarms(
      sources,
      { ...factsOf({ ...cycle, seconds: 60 }), ...extra },
      START + index * every
    );

    ({ sources } = observed);

    return observed.readings["digest.fail"];
  });
};

const run = (cycles: readonly (typeof healthDown)[], every: number) =>
  readingsOf(cycles, every).map((reading) => reading.status);

describe("health measurement unavailability", () => {
  it.effect.prop(
    "health-only unavailability holds digest.fail until 15 continuous minutes, other misses keep the two-miss rule, and a failed digest raises at once",
    [Schema.Array(Cycle).check(Schema.isMinLength(4), Schema.isMaxLength(60))],
    ([cycles]) =>
      Effect.promise(
        asyncModelRun.bind(
          undefined,
          () => ({
            model: {
              healthCount: 0,
              healthSince: undefined,
              misses: 0,
              now: START,
            } satisfies Model,
            real: { sources: emptySources },
          }),
          cycles.map(step)
        )
      ),
    { arbitrary: { runs: 300 } }
  );

  it.prop(
    "a continuous health outage stays quiet for under 15 minutes and raises on its second cycle at or past 15",
    [Schema.Int.check(Schema.isBetween({ maximum: 120, minimum: 30 }))],
    ([seconds]) => {
      const every = seconds * 1000;

      const cycles = Math.ceil(HEALTH_UNAVAILABLE_SPAN_MS / every) + 2;

      const statuses = run(
        Array.from({ length: cycles }, () => healthDown),
        every
      );

      const first = statuses.indexOf("firing");

      expect((first - 1) * every).toBeGreaterThanOrEqual(
        HEALTH_UNAVAILABLE_SPAN_MS
      );

      expect((first - 2) * every).toBeLessThan(HEALTH_UNAVAILABLE_SPAN_MS);

      expect(
        statuses.slice(0, first).every((status) => status === "unknown")
      ).toBe(true);
    }
  );

  it("one answered health reading restarts the 15-minute clock", () => {
    const answered = { ...healthDown, health: false };

    const statuses = run(
      [
        ...Array.from({ length: 14 }, () => healthDown),
        answered,
        ...Array.from({ length: 17 }, () => healthDown),
      ],
      60_000
    );

    expect(statuses.slice(0, 31)).not.toContain("firing");

    expect(statuses.at(-1)).toBe("firing");
  });

  it("an overdue health outage under a lan-only uplink stays held", () => {
    const uplink = {
      evidence: "fixture lan-only",
      holdMs: 30 * 60_000,
      verdict: "lan-only" as const,
    };

    const last = readingsOf(
      Array.from({ length: 17 }, () => healthDown),
      60_000,
      { uplink }
    ).at(-1);

    expect(last?.status).toBe("maintenance");

    expect(last?.status === "maintenance" ? last.evidence : "").toContain(
      "health unavailable for at least 15 minutes"
    );
  });

  it.prop(
    "the digest counts new health readings, handles resets and stays silent without new readings",
    [
      Schema.Int.check(Schema.isBetween({ maximum: 100_000, minimum: 0 })),
      Schema.Int.check(Schema.isBetween({ maximum: 100_000, minimum: 0 })),
    ],
    ([current, previous]) => {
      const delta = current < previous ? current : current - previous;

      expect(healthUnavailableSummary(current, previous)).toEqual(
        delta === 0
          ? []
          : [
              `Health measurement unavailable: ${delta} readings since previous digest`,
            ]
      );
    }
  );
});
