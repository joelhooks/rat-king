import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Fiber, FileSystem, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { collectAlarmFacts } from "../../../stacks/nest/alarm-collector.ts";
import {
  alarmKeys,
  LaunchdAlarmSettings,
} from "../../../stacks/nest/alarm-config.ts";
import { advanceAlarm } from "../../../stacks/nest/alarm-machine.ts";
import {
  collectRestoreDrill,
  restoreDrillReading,
} from "../../../stacks/nest/alarm-restore-drill.ts";
import {
  emptySources,
  observeAlarms,
} from "../../../stacks/nest/alarm-sources.ts";
import { alarmRecipients, pageDue } from "../../../stacks/nest/alarm.ts";
import { Counts } from "../../../stacks/nest/comms.ts";
import { Digest } from "../../../stacks/nest/health.ts";
import { RestoreDrillFailure } from "../../../stacks/nest/restore-drill-receipts.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { FleetError, StageConfig } from "../../../stacks/nest/stage-config.ts";

it.effect.prop(
  "configured restore drill receipts reach alarm facts and warn the backup owner",
  [StageConfig, ShipSettings, LaunchdAlarmSettings, Counts],
  ([base, ship, alarm, counts]) =>
    Effect.gen(function* drillAlarm() {
      const receipt = "/srv/example/receipts.jsonl";

      const config = {
        ...base,
        alarm: {
          broadcast: alarm.broadcast,
          enabled: true,
          launchd: alarm.launchd,
          musterDesk: alarm.musterDesk,
          notify: alarm.notify,
          owners: { "backup.restore-drill": "backup/desk" as const },
          restoreDrillReceipt: receipt,
        },
        ship,
      };

      const facts = yield* collectAlarmFacts(
        config,
        Effect.fail("health unavailable"),
        Effect.succeed(null),
        undefined,
        undefined,
        {
          comms: () => Effect.succeed(counts),
          doctor: () => Effect.succeed({ reasons: [], status: "ok" as const }),
          restoreDrill: (selected) =>
            collectRestoreDrill(selected, (file) => {
              expect(file).toBe(receipt);

              return Effect.succeed(new Uint8Array());
            }),
        }
      );

      expect(
        observeAlarms(emptySources, facts, 0).readings["backup.restore-drill"]
      ).toEqual({
        evidence: "no restore drill receipt",
        severity: "warn",
        status: "firing",
      });

      expect(alarmKeys).toContain("backup.restore-drill");

      expect(
        alarmRecipients(config.alarm, "backup.restore-drill", "warn")
      ).toEqual(["backup/desk"]);
    }).pipe(
      Effect.provide(
        FileSystem.layerNoop({ exists: () => Effect.succeed(false) })
      ),
      Effect.provide([NodeServices.layer, FetchHttpClient.layer])
    ),
  { arbitrary: { runs: 5 } }
);

it.effect.prop(
  "the uplink probe runs only when uplinkHold is configured and its verdict reaches alarm facts",
  [StageConfig, ShipSettings, LaunchdAlarmSettings, Counts],
  ([base, ship, alarm, counts]) =>
    Effect.gen(function* uplinkFacts() {
      const { uplinkHold: _ignored, ...plain } = alarm;

      const uplinkHold = {
        minutes: 15,
        targets: [
          { host: "192.0.2.10", port: 443 },
          { host: "198.51.100.10", port: 443 },
        ],
      };

      const probed: unknown[] = [];

      const collect = (settings: typeof alarm) =>
        collectAlarmFacts(
          { ...base, alarm: { ...settings, enabled: true }, ship },
          Effect.fail("health unavailable"),
          Effect.succeed(null),
          undefined,
          undefined,
          {
            comms: () => Effect.succeed(counts),
            doctor: () =>
              Effect.succeed({ reasons: [], status: "ok" as const }),
            uplink: (selected) =>
              Effect.sync(() => {
                probed.push(selected);

                return {
                  evidence: "fixture",
                  holdMs: selected.minutes * 60_000,
                  verdict: "lan-only" as const,
                };
              }),
          }
        );

      const without = yield* collect(plain);

      expect(Object.hasOwn(without, "uplink")).toBe(false);

      expect(probed).toEqual([]);

      const held = yield* collect({ ...plain, uplinkHold });

      expect(probed).toEqual([uplinkHold]);

      expect(held.uplink).toEqual({
        evidence: "fixture",
        holdMs: 900_000,
        verdict: "lan-only",
      });
    }).pipe(
      Effect.provide(
        FileSystem.layerNoop({ exists: () => Effect.succeed(false) })
      ),
      Effect.provide([NodeServices.layer, FetchHttpClient.layer])
    ),
  { arbitrary: { runs: 5 } }
);

it.prop(
  "restore-drill evidence can notify its owner but cannot trigger a phone page",
  [LaunchdAlarmSettings, RestoreDrillFailure],
  ([alarm, failureReason]) => {
    const key = "backup.restore-drill";

    const owner = "backup/restore-owner";

    const settings = { ...alarm, owners: { ...alarm.owners, [key]: owner } };

    const day = 86_400_000;

    const now = 30 * day;

    const incident = {
      context: { lastSent: now - day, severity: "warn", since: now - day },
      value: "firing",
    } as const;

    const facts = [
      undefined,
      "off",
      "missing",
      "invalid",
      "unavailable",
      "failed",
      { failureReason },
      { archiveAt: now - day, completedAt: now },
      { archiveAt: now - 2 * day, completedAt: now - 10 * day },
      { archiveAt: now - 4 * day, completedAt: now },
      { archiveAt: now, completedAt: now + day },
    ] as const;

    for (const fact of facts) {
      const reading = restoreDrillReading(fact, now);

      const { state } = advanceAlarm(incident, reading, now, day);

      expect(pageDue([], key, incident, state, reading, now)).toBe(false);

      if (reading.status === "firing") {
        expect(reading.severity).toBe("warn");

        expect(alarmRecipients(settings, key, reading.severity)).toEqual([
          owner,
        ]);
      }
    }
  }
);

it.effect.prop(
  "collector preserves churn limits and routes doctor timeouts only to the sustained availability alarm",
  [StageConfig, ShipSettings, LaunchdAlarmSettings, Schema.Int, Counts],
  ([base, ship, alarm, limit, counts]) =>
    Effect.gen(function* proof() {
      const restart = { ...ship.restart };
      delete restart.churnLimit;

      const config = {
        ...base,
        alarm: {
          broadcast: alarm.broadcast,
          enabled: true,
          launchd: alarm.launchd,
          musterDesk: alarm.musterDesk,
          notify: alarm.notify,
          owners: alarm.owners,
        },
        ship: { ...ship, restart },
      };

      for (const churnLimit of [undefined, limit]) {
        const facts = yield* collectAlarmFacts(
          {
            ...config,
            ship: {
              ...config.ship,
              restart: {
                ...restart,
                ...(churnLimit === undefined ? undefined : { churnLimit }),
              },
            },
          },
          Effect.fail("health unavailable"),
          Effect.succeed(null),
          undefined,
          undefined,
          {
            comms: () => Effect.succeed(counts),
            doctor: () => Effect.never,
          }
        ).pipe(Effect.forkChild);

        yield* TestClock.adjust("31 seconds");
        const measured = yield* Fiber.join(facts);
        const first = observeAlarms(emptySources, measured, 0);
        const sustained = observeAlarms(first.sources, measured, 900_000);

        expect(measured.failed).not.toContain("doctor");
        expect(measured.doctorFinished).toBe(false);
        expect(first.readings["doctor.unavailable"].status).toBe("ok");
        expect(sustained.readings["doctor.unavailable"].status).toBe("firing");
        expect(sustained.readings["issuer.broken"].status).toBe("ok");

        expect(Object.hasOwn(measured, "churnLimit")).toBe(
          churnLimit !== undefined
        );
        expect(measured.churnLimit).toBe(churnLimit);
      }
    }).pipe(
      Effect.provide(
        FileSystem.layerNoop({ exists: () => Effect.succeed(false) })
      ),
      Effect.provide([NodeServices.layer, FetchHttpClient.layer])
    ),
  { arbitrary: { runs: 10 } }
);

it.effect.prop(
  "stalled disk measurements and liveness become unavailable without stalling facts",
  [StageConfig, ShipSettings, LaunchdAlarmSettings, Schema.Boolean],
  ([base, ship, alarm, stalls]) =>
    Effect.gen(function* proof() {
      const cacheHealth = "/fixture/cache.jsonl";
      const receipts = "/fixture/receipts.jsonl";
      const state = "/fixture/state";
      const digest = `${state}/health.jsonl`;

      const fs = FileSystem.layerNoop({
        exists: (path) => Effect.succeed(path === digest || path === receipts),
        readFileString: (path) =>
          stalls &&
          (path === cacheHealth || path === receipts || path === digest)
            ? Effect.never
            : Effect.succeed(""),
      });

      const config = {
        ...base,
        alarm: {
          broadcast: alarm.broadcast,
          cacheHealth,
          enabled: true,
          launchd: alarm.launchd,
          musterDesk: alarm.musterDesk,
          notify: alarm.notify,
          owners: alarm.owners,
          sources: { doctor: false, quarantine: false, receipts: true },
        },
        runtime: { ...base.runtime, RAT_KING_STATE_DIR: state },
        ship: { ...ship, receipts },
      };

      const pending = yield* collectAlarmFacts(
        config,
        Effect.fail("no health fallback"),
        Effect.succeed(null),
        undefined,
        undefined,
        {
          comms: () => Effect.die("quarantine is disabled"),
          doctor: () => Effect.die("doctor is disabled"),
          liveness: stalls ? Effect.never : Effect.succeed(200),
        }
      ).pipe(
        Effect.provide(fs),
        Effect.provide([NodeServices.layer, FetchHttpClient.layer]),
        Effect.timeout("31 seconds"),
        Effect.forkChild
      );

      yield* TestClock.adjust("31 seconds");
      const facts = yield* Fiber.join(pending);

      expect(facts.cacheBreaches).toEqual(stalls ? null : []);
      expect(facts.receiptsKnown).toBe(!stalls);
      expect(facts.failed?.includes("digest")).toBe(stalls);
      expect(facts.failed?.includes("liveness")).toBe(stalls);
      expect(facts.health).toBe(stalls ? null : 200);
    }),
  { arbitrary: { runs: 10 } }
);

it.effect.prop(
  "disabled alarm inputs are not read or counted missing and cannot clear a firing incident",
  [
    StageConfig,
    ShipSettings,
    LaunchdAlarmSettings,
    Digest,
    Schema.Boolean,
    Schema.Boolean,
    Schema.Boolean,
  ],
  ([base, ship, alarm, health, doctor, quarantine, receipts]) =>
    Effect.gen(function* sources() {
      const receiptPath = "/fixture-ship-receipts.jsonl";
      const calls: string[] = [];

      const config = {
        ...base,
        alarm: {
          broadcast: alarm.broadcast,
          enabled: true,
          launchd: alarm.launchd,
          musterDesk: alarm.musterDesk,
          notify: alarm.notify,
          owners: alarm.owners,
          sources: { doctor, quarantine, receipts },
        },
        comms: { local: base.comms.local },
        ship: { ...ship, receipts: receiptPath },
      };

      const stage = Schema.fromJsonString(StageConfig);

      const decoded = yield* Schema.encodeEffect(stage)(config).pipe(
        Effect.flatMap(
          Schema.decodeEffect(stage, { onExcessProperty: "error" })
        )
      );

      const facts = yield* collectAlarmFacts(
        decoded,
        Effect.succeed({
          ...health,
          backup: { ...health.backup, lastRun: null },
          stopMemory: null,
        }),
        Effect.succeed(null),
        undefined,
        undefined,
        {
          comms: () => {
            calls.push("quarantine");

            return Effect.fail(
              new FleetError({ reason: "missing quarantine" })
            );
          },
          doctor: () => {
            calls.push("doctor");

            return Effect.succeed({
              reasons: ["issuer missing"],
              status: "fail" as const,
            });
          },
        }
      ).pipe(
        Effect.provide(
          FileSystem.layerNoop({
            exists: (path) =>
              Effect.sync(() => {
                if (path === receiptPath) {
                  calls.push("receipts");
                }

                return false;
              }),
          })
        )
      );

      const first = observeAlarms(emptySources, facts, 0);
      const second = observeAlarms(first.sources, facts, 60_000);
      const third = observeAlarms(second.sources, facts, 121_000);
      const { readings } = third;

      expect(calls.toSorted()).toEqual([
        ...(doctor ? ["doctor"] : []),
        ...(quarantine ? ["quarantine"] : []),
        ...(receipts ? ["receipts"] : []),
      ]);
      expect(facts.failed).toEqual([
        ...(quarantine ? ["quarantine"] : []),
        ...(receipts ? ["receipts"] : []),
      ]);
      expect(readings["issuer.broken"].status).toBe(doctor ? "firing" : "off");
      expect(readings["doctor.unavailable"].status).toBe(doctor ? "ok" : "off");
      expect(readings["quarantine.growth"].status).toBe(
        quarantine ? "unknown" : "off"
      );
      expect(readings["ship.failed"].status).toBe(receipts ? "unknown" : "off");
      expect(readings["ship.churn"].status).toBe(receipts ? "unknown" : "off");
      expect(readings["digest.fail"].status).toBe(
        quarantine || receipts ? "firing" : "ok"
      );

      const incident = {
        context: { lastSent: 0, severity: "critical" as const, since: 0 },
        value: "firing" as const,
      };

      if (!doctor) {
        expect(
          advanceAlarm(incident, readings["issuer.broken"], 121_000, 60_000)
        ).toEqual({ notice: "none", state: incident });
      }
    }).pipe(Effect.provide([NodeServices.layer, FetchHttpClient.layer])),
  { arbitrary: { runs: 20 } }
);

it.effect.prop(
  "a failed health digest does not hide the mailbox status the liveness probe read, and the digest falls back when liveness fails",
  [StageConfig, ShipSettings, LaunchdAlarmSettings, Counts, Schema.Int],
  ([base, ship, alarm, counts, status]) =>
    Effect.gen(function* proof() {
      const fixture = {
        ...base,
        alarm: {
          broadcast: alarm.broadcast,
          enabled: true,
          launchd: alarm.launchd,
          musterDesk: alarm.musterDesk,
          notify: alarm.notify,
          owners: alarm.owners,
        },
        comms: { local: base.comms.local },
        doctor: { primary: {} },
        ship,
      };

      const stage = Schema.fromJsonString(StageConfig);

      const config = yield* Schema.encodeEffect(stage)(fixture).pipe(
        Effect.flatMap(Schema.decodeEffect(stage))
      );

      const observed: string[] = [];

      const ports = {
        comms: (source: typeof base.comms.local) =>
          Effect.sync(() => {
            observed.push(source.receipts);

            return counts;
          }),
        doctor: () => Effect.succeed({ reasons: [], status: "ok" as const }),
      };

      const measured = yield* collectAlarmFacts(
        config,
        Effect.fail("digest unavailable"),
        Effect.succeed(null),
        undefined,
        undefined,
        { ...ports, liveness: Effect.succeed(status) }
      );

      expect(measured.health).toBe(status);
      expect(measured.failed).toContain("health");
      expect(measured.failed).not.toContain("liveness");

      const blind = yield* collectAlarmFacts(
        config,
        Effect.fail("digest unavailable"),
        Effect.succeed(null),
        undefined,
        undefined,
        {
          ...ports,
          liveness: Effect.fail(new FleetError({ reason: "unreachable" })),
        }
      );

      expect(blind.health).toBeNull();
      expect(blind.failed).toContain("liveness");
      expect(measured.failed).not.toContain("quarantine");
      expect(blind.failed).not.toContain("quarantine");
      expect(observed).toEqual([
        config.comms.local.receipts,
        config.comms.local.receipts,
      ]);
    }).pipe(
      Effect.provide(
        FileSystem.layerNoop({ exists: () => Effect.succeed(false) })
      ),
      Effect.provide([NodeServices.layer, FetchHttpClient.layer])
    ),
  { arbitrary: { runs: 10 } }
);
