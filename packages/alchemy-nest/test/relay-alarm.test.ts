import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import * as fc from "fast-check";
import type { Command } from "fast-check";
import { describe, expect } from "vitest";

import { collectAlarmFacts } from "../../../stacks/nest/alarm-collector.ts";
import { LaunchdAlarmSettings } from "../../../stacks/nest/alarm-config.ts";
import {
  RelayPass,
  RelaySettings,
  relayFactOf,
  relayReading,
  trackRelay,
} from "../../../stacks/nest/alarm-relay.ts";
import type {
  RelayFactValue,
  RelayHistoryValue,
} from "../../../stacks/nest/alarm-relay.ts";
import {
  emptySources,
  observeAlarms,
} from "../../../stacks/nest/alarm-sources.ts";
import type { AlarmFacts } from "../../../stacks/nest/alarm-sources.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { StageConfig } from "../../../stacks/nest/stage-config.ts";

const start = 1_800_000_000_000;

const minute = 60_000;

const healthy: typeof AlarmFacts.Type = {
  cacheBreaches: [],
  deploy: null,
  deployKnown: true,
  digest: "ok",
  doctor: true,
  entered: null,
  health: 200,
  measurementFailed: false,
  readers: null,
  receipts: [],
  receiptsKnown: true,
  slots: { free: 100, max: 100 },
};

const invocation = (index: number) => index.toString(16).padStart(32, "0");

const failures = ["exit-code", "timeout", "signal", "core-dump"];

const pass = (index: number, ok: boolean): RelayFactValue => ({
  at: start + index * minute,
  invocation: invocation(index),
  result: ok ? "success" : (failures[index % failures.length] ?? "exit-code"),
});

const failing = (count: number) => {
  let history: RelayHistoryValue | undefined;

  for (let index = 0; index < count; index += 1) {
    history = trackRelay(history, pass(index, false));
  }

  return history;
};

const Operation = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("pass"),
    roll: Schema.Int.check(Schema.isBetween({ maximum: 5, minimum: 0 })),
  }),
  Schema.Struct({
    kind: Schema.Literals(["again", "running", "never", "unreadable"]),
  }),
]);

interface Model {
  firing: boolean;
  outcomes: boolean[];
  cleanRun: number;
  passes: number;
}

interface Real {
  history: RelayHistoryValue | undefined;
  last: RelayFactValue;
}

const step = (op: typeof Operation.Type): Command<Model, Real> => ({
  check: () => true,
  run: (model, real) => {
    if (op.kind === "pass") {
      model.passes += 1;
      const succeeded = op.roll > 0;

      model.outcomes.push(succeeded);
      model.cleanRun = succeeded ? model.cleanRun + 1 : 0;
      real.last = pass(model.passes, succeeded);

      const failed = model.outcomes.slice(-10).filter((ok) => !ok).length;

      if (failed >= 3) {
        model.firing = true;
      } else if (model.cleanRun >= 15) {
        model.firing = false;
      }
    }

    const fact =
      op.kind === "pass" || op.kind === "again" ? real.last : op.kind;

    real.history = trackRelay(real.history, fact);

    const reading = relayReading(
      fact,
      real.history,
      start + model.passes * minute
    );

    expect(reading.status === "firing" && reading.severity === "critical").toBe(
      model.firing
    );
  },
  toString: () => JSON.stringify(op),
});

describe("relay.front-desk history", () => {
  it.prop(
    "goes critical once 3 of the last 10 observed passes failed and clears only after 15 clean passes in a row; repeats, running, never-run and unreadable reads change nothing",
    [
      Arbitrary.schema(
        Schema.Array(Operation).check(
          Schema.isMinLength(40),
          Schema.isMaxLength(160)
        )
      ),
    ],
    ([operations]) => {
      fc.modelRun(
        () =>
          ({
            model: { cleanRun: 0, firing: false, outcomes: [], passes: 0 },
            real: { history: undefined, last: "never" },
          }) satisfies { model: Model; real: Real },
        operations.map(step)
      );
    },
    { arbitrary: { runs: 300, seed: 20_261_213 } }
  );

  it("replays the Dec 13 night as two incidents, not a page per streak", () => {
    const night =
      "oooooooooFFoooooooooFooFoooFFoFFoFFFoFFFoooooooooooooFoooFFoFooooooooooooooFoooooooooFFFoFooFFoFFFFoFFoooooooooooooooooooooooooFooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooooFooooooFFooooooo";

    const changes: string[] = [];

    let history: RelayHistoryValue | undefined;

    for (let index = 0; index < night.length; index += 1) {
      const next = trackRelay(history, pass(index, night[index] === "o"));

      if ((next?.firing ?? false) !== (history?.firing ?? false)) {
        changes.push(`${next?.firing === true ? "fire" : "clear"}@${index}`);
      }

      history = next;
    }

    expect(changes).toEqual(["fire@27", "clear@116", "fire@202"]);
  });
});

describe("relay.front-desk reading", () => {
  it("is off and keeps no state when the relay is not configured", () => {
    const off = observeAlarms(emptySources, healthy, start);

    expect(off.readings["relay.front-desk"]).toEqual({ status: "off" });

    expect(Object.hasOwn(off.sources, "frontDeskRelay")).toBe(false);

    const dropped = observeAlarms(
      {
        ...emptySources,
        frontDeskRelay: { firing: true, passes: [] },
      },
      { ...healthy, frontDeskRelay: "off" },
      start
    );

    expect(Object.hasOwn(dropped.sources, "frontDeskRelay")).toBe(false);
  });

  it.prop(
    "warns when the newest finished pass is over 10 minutes old and nothing is running",
    [
      Arbitrary.schema(RelayPass),
      Schema.Int.check(Schema.isBetween({ maximum: 3_600_000, minimum: 0 })),
    ],
    ([seen, age]) => {
      const history = trackRelay(undefined, seen);

      const now = seen.at + age;

      const reading = relayReading(seen, history, now);

      if (history?.firing === true) {
        return;
      }

      expect(
        reading.status === "firing" ? reading.severity : reading.status
      ).toBe(age > 600_000 ? "warn" : "ok");

      expect(relayReading("running", history, now)).toEqual({ status: "ok" });
    }
  );

  it("is unknown when unreadable or never seen, and warns when the unit is gone", () => {
    expect(relayReading("unreadable", undefined, start).status).toBe("unknown");

    expect(relayReading("never", undefined, start).status).toBe("unknown");

    expect(relayReading("missing", undefined, start)).toMatchObject({
      severity: "warn",
      status: "firing",
    });
  });

  it("keeps a critical reading while the unit state is unreadable", () => {
    expect(relayReading("unreadable", failing(3), start)).toMatchObject({
      severity: "critical",
      status: "firing",
    });
  });

  it("reaches observeAlarms and carries its history in source state", () => {
    let sources = emptySources;

    for (let index = 0; index < 3; index += 1) {
      ({ sources } = observeAlarms(
        sources,
        { ...healthy, frontDeskRelay: pass(index, false) },
        start + index * minute
      ));
    }

    const reading = observeAlarms(
      sources,
      { ...healthy, frontDeskRelay: pass(2, false) },
      start + 2 * minute
    ).readings["relay.front-desk"];

    expect(reading).toMatchObject({ severity: "critical", status: "firing" });

    expect(reading.status === "firing" ? reading.evidence : "").toContain(
      "front-desk relay failed 3 of its last 3 observed passes"
    );
  });
});

const show = (fields: Record<string, string>) =>
  Object.entries(fields)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n");

describe("systemctl show parsing", () => {
  it.prop(
    "reads a finished pass back exactly",
    [Arbitrary.schema(RelayPass), Schema.Literals(["inactive", "failed"])],
    ([seen, active]) => {
      const seconds = Math.floor(seen.at / 1000);

      expect(
        relayFactOf(
          show({
            ActiveState: active,
            InactiveEnterTimestamp: `@${seconds}`,
            InvocationID: seen.invocation,
            LoadState: "loaded",
            Result: seen.result,
          })
        )
      ).toEqual({ ...seen, at: seconds * 1000 });
    }
  );

  it("names running, never-run, missing and malformed units", () => {
    const base = {
      ActiveState: "inactive",
      InactiveEnterTimestamp: "@1800000000",
      InvocationID: invocation(1),
      LoadState: "loaded",
      Result: "success",
    };

    expect(relayFactOf(show({ ...base, ActiveState: "activating" }))).toBe(
      "running"
    );

    expect(relayFactOf(show({ ...base, InvocationID: "" }))).toBe("never");

    expect(relayFactOf(show({ ...base, LoadState: "not-found" }))).toBe(
      "missing"
    );

    expect(relayFactOf("")).toBe("unreadable");

    expect(relayFactOf(show({ ...base, InactiveEnterTimestamp: "" }))).toBe(
      "unreadable"
    );

    expect(relayFactOf(show({ ...base, InvocationID: "not-hex" }))).toBe(
      "unreadable"
    );
  });

  it("accepts service unit names only", () => {
    const decode = Schema.decodeUnknownResult(RelaySettings);

    expect(decode({ unit: "rat-king-front-desk-relay.service" })._tag).toBe(
      "Success"
    );

    expect(decode({ unit: "rat-king-front-desk-relay.timer" })._tag).toBe(
      "Failure"
    );

    expect(decode({ unit: "--user.service x" })._tag).toBe("Failure");
  });
});

it.effect.prop(
  "the configured relay unit reaches the probe and its fact reaches alarm facts",
  [StageConfig, ShipSettings, LaunchdAlarmSettings],
  ([base, ship, alarm]) =>
    Effect.gen(function* relayFacts() {
      const unit = "rat-king-front-desk-relay.service";

      const probed: string[] = [];

      const facts = yield* collectAlarmFacts(
        {
          ...base,
          alarm: {
            broadcast: alarm.broadcast,
            enabled: true,
            frontDeskRelay: { unit },
            launchd: alarm.launchd,
            musterDesk: alarm.musterDesk,
            notify: alarm.notify,
            owners: {},
          },
          ship,
        },
        Effect.fail("health unavailable"),
        Effect.succeed(null),
        undefined,
        undefined,
        {
          doctor: () => Effect.succeed({ reasons: [], status: "ok" as const }),
          relay: (selected) =>
            Effect.sync(() => {
              probed.push(selected.unit);

              return pass(1, false);
            }),
        }
      );

      expect(probed).toEqual([unit]);

      expect(facts.frontDeskRelay).toEqual(pass(1, false));
    }).pipe(Effect.provide([NodeServices.layer, FetchHttpClient.layer])),
  { arbitrary: { runs: 3 } }
);
