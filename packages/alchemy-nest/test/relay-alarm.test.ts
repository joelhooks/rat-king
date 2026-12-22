import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Arbitrary, Clock, Effect, Fiber, FileSystem, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import * as fc from "fast-check";
import type { Command } from "fast-check";
import { describe, expect } from "vitest";

import { CommandFailed } from "../../../packages/ratking-client/src/process.ts";
import { collectAlarmFacts } from "../../../stacks/nest/alarm-collector.ts";
import {
  LaunchdAlarmSettings,
  SystemdAlarmSettings,
} from "../../../stacks/nest/alarm-config.ts";
import {
  readAlarmJournal,
  saveAlarmJournal,
} from "../../../stacks/nest/alarm-journal.ts";
import {
  collectRelayWith,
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
import { emptyJournal } from "../../../stacks/nest/alarm.ts";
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
    history = trackRelay(history, pass(index, false), start + index * minute);
  }

  return history;
};

const severityOf = (reading: ReturnType<typeof relayReading>) =>
  reading.status === "firing" ? reading.severity : reading.status;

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

    const now = start + model.passes * minute;

    const observed = (): RelayFactValue => {
      if (op.kind === "pass" || op.kind === "again") {
        return real.last;
      }

      return op.kind === "running" ? { startedAt: now } : op.kind;
    };

    const fact = observed();

    real.history = trackRelay(real.history, fact, now);

    const reading = relayReading(fact, real.history, now);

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
      const next = trackRelay(
        history,
        pass(index, night[index] === "o"),
        start + index * minute
      );

      if ((next?.firing ?? false) !== (history?.firing ?? false)) {
        changes.push(`${next?.firing === true ? "fire" : "clear"}@${index}`);
      }

      history = next;
    }

    expect(changes).toEqual(["fire@27", "clear@116", "fire@202"]);
  });
});

const Age = Schema.Int.check(
  Schema.isBetween({ maximum: 3_600_000, minimum: 0 })
);

const unbrokenSince = (looks: readonly number[]) =>
  looks[
    Math.max(
      0,
      looks.findLastIndex(
        (at, index) => index > 0 && at - (looks[index - 1] ?? at) > 600_000
      )
    )
  ];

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
    "goes critical when the newest finished pass is over 10 minutes old",
    [Arbitrary.schema(RelayPass), Age],
    ([seen, age]) => {
      const now = seen.at + age;

      const history = trackRelay(undefined, seen, now);

      if (history?.firing === true) {
        return;
      }

      expect(severityOf(relayReading(seen, history, now))).toBe(
        age > 600_000 ? "critical" : "ok"
      );

      expect(severityOf(relayReading("never", history, now))).toBe(
        age > 600_000 ? "critical" : "ok"
      );
    }
  );

  it.prop(
    "goes critical when one run has been running for over 5 minutes",
    [Age],
    ([age]) => {
      const fact = { startedAt: start };

      const now = start + age;

      expect(
        severityOf(relayReading(fact, trackRelay(undefined, fact, now), now))
      ).toBe(age > 300_000 ? "critical" : "ok");
    }
  );

  it.prop(
    "warns once every read for 10 minutes was unreadable, and any readable read restarts the clock",
    [Age, Age],
    ([first, second]) => {
      const opened = trackRelay(undefined, "unreadable", start);

      const later = start + first;

      const held = trackRelay(opened, "unreadable", later);

      expect(severityOf(relayReading("unreadable", held, later))).toBe(
        first >= 600_000 ? "warn" : "unknown"
      );

      const seen = trackRelay(held, pass(0, true), later);

      const after = trackRelay(seen, "unreadable", later + second);

      expect(
        severityOf(relayReading("unreadable", after, later + second))
      ).toBe("unknown");
    }
  );

  it.prop(
    "goes critical when every readable look for over 10 minutes found it running; a finished run ends that, failed looks don't, and a gap of over 10 minutes between running looks starts it again",
    [
      Arbitrary.schema(
        Schema.Array(
          Schema.Struct({
            kind: Schema.Literals([
              "running",
              "running",
              "running",
              "running",
              "unreadable",
              "finished",
            ]),
            wait: Schema.Union([
              Schema.Int.check(
                Schema.isBetween({ maximum: 240_000, minimum: 1000 })
              ),
              Schema.Int.check(
                Schema.isBetween({ maximum: 900_000, minimum: 1000 })
              ),
            ]),
          })
        ).check(Schema.isMinLength(8), Schema.isMaxLength(24))
      ),
    ],
    ([looks]) => {
      let history: RelayHistoryValue | undefined;
      let now = start;
      let running: number[] = [];

      for (const [index, { kind, wait }] of looks.entries()) {
        now += wait;

        const facts = {
          finished: {
            at: now,
            invocation: invocation(index),
            result: "success",
          },
          running: { startedAt: now },
          unreadable: "unreadable",
        } as const;

        const fact = facts[kind];

        if (kind === "finished") {
          running = [];
        } else if (kind === "running") {
          running.push(now);
        }

        history = trackRelay(history, fact, now);

        const first = unbrokenSince(running) ?? now;

        expect(
          severityOf(relayReading(fact, history, now)) === "critical"
        ).toBe(kind === "running" && now - first > 600_000);
      }
    },
    { arbitrary: { runs: 500, seed: 20_261_222 } }
  );

  it("is unknown when never seen, and warns when the unit is gone", () => {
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

const sloatCapture = [
  "LoadState=loaded",
  "ActiveState=inactive",
  "InactiveExitTimestamp=@1797212100",
  "InactiveEnterTimestamp=@1797212102",
  "InvocationID=ab009fdde8e24de08dd2746c01ae5afb",
  "Result=success",
  "",
].join("\n");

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
      InactiveExitTimestamp: "@1799999990",
      InvocationID: invocation(1),
      LoadState: "loaded",
      Result: "success",
    };

    expect(relayFactOf(show({ ...base, ActiveState: "activating" }))).toEqual({
      startedAt: 1_799_999_990_000,
    });

    expect(
      relayFactOf(
        show({ ...base, ActiveState: "activating", InactiveExitTimestamp: "" })
      )
    ).toBe("unreadable");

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

describe("relay settings by supervisor", () => {
  const frontDeskRelay = { unit: "rat-king-front-desk-relay.service" };

  it.prop(
    "a launchd alarm refuses frontDeskRelay at load time",
    [LaunchdAlarmSettings],
    ([alarm]) => {
      expect(
        Schema.decodeUnknownResult(LaunchdAlarmSettings)({
          ...Schema.encodeSync(LaunchdAlarmSettings)(alarm),
          frontDeskRelay,
        })._tag
      ).toBe("Failure");
    },
    { arbitrary: { runs: 20 } }
  );

  it.prop(
    "a systemd alarm accepts frontDeskRelay",
    [SystemdAlarmSettings],
    ([alarm]) => {
      expect(
        Schema.decodeUnknownResult(SystemdAlarmSettings)({
          ...Schema.encodeSync(SystemdAlarmSettings)(alarm),
          frontDeskRelay,
        })._tag
      ).toBe("Success");
    },
    { arbitrary: { runs: 20 } }
  );
});

const systemctlShow = (capture: string) => (argv: readonly string[]) => {
  const asked = new Set(
    argv.flatMap((arg) =>
      arg.startsWith("--property=") ? [arg.slice("--property=".length)] : []
    )
  );

  return Effect.succeed({
    code: 0,
    stdout: capture
      .split("\n")
      .filter((line) => asked.has(line.slice(0, line.indexOf("="))))
      .join("\n"),
  });
};

describe("collectRelay through a fake command", () => {
  const settings = { unit: "rat-king-front-desk-relay.service" };

  it.effect(
    "reads a running unit's start time from the properties it asks for",
    () =>
      Effect.gen(function* running() {
        const pending = yield* collectRelayWith(
          systemctlShow(
            sloatCapture.replace(
              "ActiveState=inactive",
              "ActiveState=activating"
            )
          )
        )(settings).pipe(Effect.forkChild);

        yield* TestClock.adjust("10 seconds");

        expect(yield* Fiber.join(pending)).toEqual({
          startedAt: 1_797_212_100_000,
        });
      })
  );

  it.effect.prop(
    "three cycles that each start mid-run read the relay as it finished, even when looks in between fail or the finish is later than the cycle's clock, unless the run or the failed looks last past the limit",
    {
      blind: Schema.Int.check(
        Schema.isBetween({ maximum: 12_000, minimum: 0 })
      ),
      early: Schema.Boolean,
      length: Schema.Int.check(
        Schema.isBetween({ maximum: 12_000, minimum: 1 })
      ),
      succeeds: Schema.Boolean,
    },
    ({ blind, early, length, succeeds }) =>
      Effect.gen(function* lockedPhase() {
        const settled = Math.max(blind, length);
        const last = start + 2 * minute;

        let fact: RelayFactValue = "never";
        let history: RelayHistoryValue | undefined;
        let now = start;

        for (let cycle = 0; cycle < 3; cycle += 1) {
          const began = start + cycle * minute;

          yield* TestClock.setTime(began);

          const pending = yield* collectRelayWith(() =>
            Effect.gen(function* showUnit() {
              const elapsed = (yield* Clock.currentTimeMillis) - began;

              if (elapsed > 0 && elapsed < blind) {
                return { code: 1, stdout: "" };
              }

              return {
                code: 0,
                stdout: show(
                  elapsed < length
                    ? {
                        ActiveState: "activating",
                        InactiveExitTimestamp: `@${began / 1000}`,
                        LoadState: "loaded",
                      }
                    : {
                        ActiveState: succeeds ? "inactive" : "failed",
                        InactiveEnterTimestamp: `@${Math.floor((began + length) / 1000)}`,
                        InvocationID: invocation(cycle),
                        LoadState: "loaded",
                        Result: succeeds ? "success" : "exit-code",
                      }
                ),
              };
            })
          )(settings).pipe(Effect.forkChild);

          for (let second = 0; second < 10; second += 1) {
            yield* TestClock.adjust("1 second");
          }

          expect(pending.pollUnsafe()).toBeDefined();

          fact = yield* Fiber.join(pending);
          now = early ? began : yield* Clock.currentTimeMillis;
          history = trackRelay(history, fact, now);
        }

        if (settled > 10_000) {
          expect(fact).toEqual({ startedAt: last });
          expect(history?.passes).toEqual([]);
        } else if (settled <= 8000) {
          expect(fact).toMatchObject({
            at: Math.floor((last + length) / 1000) * 1000,
          });
          expect(history?.passes).toHaveLength(3);
          expect(severityOf(relayReading(fact, history, now))).toBe(
            succeeds ? "ok" : "critical"
          );
        }
      })
  );

  it.effect("reads a captured Sloat systemctl show output", () =>
    Effect.gen(function* captured() {
      const argvs: (readonly string[])[] = [];

      const fact = yield* collectRelayWith((argv) => {
        argvs.push(argv);

        return systemctlShow(sloatCapture)(argv);
      })(settings);

      expect(fact).toEqual({
        at: 1_797_212_102_000,
        invocation: "ab009fdde8e24de08dd2746c01ae5afb",
        result: "success",
      });

      expect(argvs[0]?.slice(0, 4)).toEqual([
        "/usr/bin/systemctl",
        "--system",
        "show",
        "--timestamp=unix",
      ]);

      expect(argvs[0]?.slice(-2)).toEqual(["--", settings.unit]);
    })
  );

  it.effect(
    "reads the default human timestamp format as unreadable, which is why it asks for unix",
    () =>
      Effect.gen(function* human() {
        const fact = yield* collectRelayWith(() =>
          Effect.succeed({
            code: 0,
            stdout: sloatCapture.replace(
              "InactiveEnterTimestamp=@1797212102",
              "InactiveEnterTimestamp=Sun 2026-12-13 17:35:02 PST"
            ),
          })
        )(settings);

        expect(fact).toBe("unreadable");
      })
  );

  it.effect("reads a non-zero exit or a failed spawn as unreadable", () =>
    Effect.gen(function* refused() {
      expect(
        yield* collectRelayWith(() =>
          Effect.succeed({ code: 1, stdout: sloatCapture })
        )(settings)
      ).toBe("unreadable");

      expect(
        yield* collectRelayWith(() =>
          Effect.fail(
            new CommandFailed({ command: "systemctl", reason: "spawn" })
          )
        )(settings)
      ).toBe("unreadable");
    })
  );

  it.effect(
    "reads a command that never answers as unreadable after 10 seconds",
    () =>
      Effect.gen(function* hung() {
        const pending = yield* collectRelayWith(() => Effect.never)(
          settings
        ).pipe(Effect.forkChild);

        yield* TestClock.adjust("10 seconds");

        expect(yield* Fiber.join(pending)).toBe("unreadable");
      })
  );
});

it.effect(
  "relay history survives a journal save and reload, and one cycle with the stage key removed drops it",
  () =>
    Effect.gen(function* roundTrip() {
      const fs = yield* FileSystem.FileSystem;

      const directory = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());

      const history = trackRelay(
        trackRelay(failing(3), { startedAt: start }, start + 2 * minute),
        "unreadable",
        start + 3 * minute
      );

      expect(history).toMatchObject({
        unfinished: { since: start + 2 * minute },
        unreadableSince: start + 3 * minute,
      });

      const sources =
        history === undefined
          ? emptySources
          : { ...emptySources, frontDeskRelay: history };

      yield* saveAlarmJournal(directory, { ...emptyJournal, sources });

      const reloaded = yield* readAlarmJournal(directory);

      expect(reloaded.sources.frontDeskRelay).toEqual(history);

      const removed = observeAlarms(
        reloaded.sources,
        { ...healthy, frontDeskRelay: "off" },
        start + 4 * minute
      );

      yield* saveAlarmJournal(directory, {
        ...reloaded,
        sources: removed.sources,
      });

      const after = yield* readAlarmJournal(directory);

      expect(Object.hasOwn(after.sources, "frontDeskRelay")).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
);

it.effect.prop(
  "the configured relay unit reaches the probe and its fact reaches alarm facts",
  [StageConfig, ShipSettings, SystemdAlarmSettings],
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
            musterDesk: alarm.musterDesk,
            notify: alarm.notify,
            owners: {},
            systemd: alarm.systemd,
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
