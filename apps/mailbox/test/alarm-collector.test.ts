import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import {
  Array as Arr,
  ByteSize,
  DateTime,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Schema,
  pipe,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  collectAlarmFacts,
  DIGEST_MAX_AGE_MS,
} from "../../../stacks/nest/alarm-collector.ts";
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
import { sourceStatuses } from "../../../stacks/nest/alarm-watched.ts";
import { alarmRecipients, pageDue } from "../../../stacks/nest/alarm.ts";
import { Digest } from "../../../stacks/nest/health.ts";
import { RestoreDrillFailure } from "../../../stacks/nest/restore-drill-receipts.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { FleetError, StageConfig } from "../../../stacks/nest/stage-config.ts";
import { digestLine } from "./alarm-stage.ts";

it.effect.prop(
  "configured restore drill receipts reach alarm facts and warn the backup owner",
  [StageConfig, ShipSettings, LaunchdAlarmSettings],
  ([base, ship, alarm]) =>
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
  [StageConfig, ShipSettings, LaunchdAlarmSettings],
  ([base, ship, alarm]) =>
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
  [StageConfig, ShipSettings, LaunchdAlarmSettings, Schema.Int],
  ([base, ship, alarm, limit]) =>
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

const beatOf = (index: number) =>
  JSON.stringify({
    alive: true,
    kind: "beat",
    text: JSON.stringify({
      lastConsumeOk: null,
      lastError: null,
      leaseHeldSince: null,
      name: `row-${index}`,
      pid: 1,
      session: `session-${index}`,
      startedAt: "1970-01-01T00:00:00.000Z",
      state: "Live",
      updatedAt: "1970-01-01T00:00:00.000Z",
    }),
  });

const hostOf = (index: number) => `host-${Math.floor(index / 2)}`;

const pathOf = (index: number) => `/fixture/readers/${index}.jsonl`;

it.effect.prop(
  "a reader file that can't be read makes its host unread, never a failed measurement, and a cache breach is addressed only through a reader that was read",
  [
    StageConfig,
    ShipSettings,
    LaunchdAlarmSettings,
    Schema.NonEmptyArray(
      Schema.Literals(["good", "old", "garbled", "missing"])
    ),
    Schema.UndefinedOr(Schema.Boolean),
    Schema.UndefinedOr(Schema.Literals(["print", "warn"])),
  ],
  ([base, ship, alarm, files, leasedOnly, heldMail]) =>
    Effect.gen(function* readerFiles() {
      const cacheHealth = "/fixture/cache.jsonl";
      const state = "/fixture/state";
      const digest = `${state}/health.jsonl`;

      const kinds = new Map(
        files.map((kind, index) => [pathOf(index), kind] as const)
      );

      const fs = FileSystem.layerNoop({
        exists: (path) => Effect.succeed(path === digest),
        readFileString: (path) => {
          if (path === digest) {
            return Effect.succeed(digestLine(0));
          }

          if (path === cacheHealth) {
            return Effect.succeed(
              files
                .map((_, index) =>
                  JSON.stringify({
                    fullRewrites: 10,
                    host: "host",
                    hour: "1970-01-01T00:00Z",
                    session: `session-${index}`,
                  })
                )
                .join("\n")
            );
          }

          return Effect.succeed(
            kinds.get(path) === "garbled"
              ? "{"
              : `{"kind":"now","now":0}\n${beatOf(files.findIndex((_, index) => pathOf(index) === path))}\n`
          );
        },
        stat: (path) => {
          const kind = kinds.get(path);

          return kind === undefined || kind === "missing"
            ? FileSystem.makeNoop({}).stat(path)
            : Effect.succeed({
                atime: Option.none(),
                birthtime: Option.none(),
                blksize: Option.none(),
                blocks: Option.none(),
                dev: 1n,
                gid: Option.none(),
                ino: Option.none(),
                mode: 0o640,
                mtime: Option.some(
                  DateTime.toDate(
                    DateTime.makeUnsafe(kind === "old" ? -300_001 : 0)
                  )
                ),
                nlink: Option.none(),
                rdev: Option.none(),
                size: ByteSize.bytes(1),
                type: "File" as const,
                uid: Option.none(),
              });
        },
      });

      const facts = yield* collectAlarmFacts(
        {
          ...base,
          alarm: {
            broadcast: alarm.broadcast,
            cacheHealth,
            enabled: true,
            launchd: alarm.launchd,
            musterDesk: alarm.musterDesk,
            notify: alarm.notify,
            owners: alarm.owners,
            readerHeartbeats: pipe(
              files,
              Arr.map((_, index) => ({
                file: pathOf(index),
                host: hostOf(index),
              }))
            ),
            ...(leasedOnly === undefined
              ? undefined
              : { readersLeasedOnly: leasedOnly }),
            ...(heldMail === undefined
              ? undefined
              : { readersHeldMail: heldMail }),
            sources: { doctor: false, receipts: false },
          },
          runtime: { ...base.runtime, RAT_KING_STATE_DIR: state },
          ship,
        },
        Effect.fail("no health fallback"),
        Effect.succeed(null),
        undefined,
        undefined,
        {
          doctor: () => Effect.die("doctor is disabled"),
          liveness: Effect.succeed(200),
        }
      ).pipe(Effect.provide(fs));

      expect(facts.readers?.hosts).toEqual(
        [...new Set(files.map((_, index) => hostOf(index)))].map((host) => ({
          host,
          read: files.every(
            (kind, index) => hostOf(index) !== host || kind === "good"
          ),
        }))
      );
      expect(
        (facts.failed ?? []).filter((name) => name.startsWith("readers"))
      ).toEqual([]);
      expect(facts.cacheBreaches?.map(({ recipient }) => recipient)).toEqual(
        files.map((kind, index) =>
          kind === "good" ? `row-${index}` : undefined
        )
      );
      expect(facts.readersLeasedOnly).toBe(
        leasedOnly === true ? true : undefined
      );
      expect(facts.readersHeldMail).toBe(heldMail);
    }).pipe(Effect.provide([NodeServices.layer, FetchHttpClient.layer])),
  { arbitrary: { runs: 30 } }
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
            : Effect.succeed(path === digest ? digestLine(0) : ""),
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
          sources: { doctor: false, receipts: true },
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
  ],
  ([base, ship, alarm, health, doctor, receipts]) =>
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
          sources: { doctor, receipts },
        },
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
            readFileString: (path) =>
              path.endsWith("/health.jsonl")
                ? Effect.succeed(digestLine(0))
                : FileSystem.makeNoop({}).readFileString(path),
          })
        )
      );

      const first = observeAlarms(emptySources, facts, 0);
      const second = observeAlarms(first.sources, facts, 60_000);
      const third = observeAlarms(second.sources, facts, 121_000);
      const { readings } = third;

      expect(calls.toSorted()).toEqual([
        ...(doctor ? ["doctor"] : []),
        ...(receipts ? ["receipts"] : []),
      ]);
      expect(facts.failed).toEqual(receipts ? ["receipts"] : []);
      expect(readings["issuer.broken"].status).toBe(doctor ? "firing" : "off");
      expect(readings["doctor.unavailable"].status).toBe(doctor ? "ok" : "off");
      expect(readings["ship.failed"].status).toBe(receipts ? "unknown" : "off");
      expect(readings["ship.churn"].status).toBe(receipts ? "unknown" : "off");
      expect(readings["digest.fail"].status).toBe(receipts ? "firing" : "ok");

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
  [StageConfig, ShipSettings, LaunchdAlarmSettings, Schema.Int],
  ([base, ship, alarm, status]) =>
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
        doctor: { primary: {} },
        ship,
      };

      const stage = Schema.fromJsonString(StageConfig);

      const config = yield* Schema.encodeEffect(stage)(fixture).pipe(
        Effect.flatMap(Schema.decodeEffect(stage))
      );

      const ports = {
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
    }).pipe(
      Effect.provide(
        FileSystem.layerNoop({ exists: () => Effect.succeed(false) })
      ),
      Effect.provide([NodeServices.layer, FetchHttpClient.layer])
    ),
  { arbitrary: { runs: 10 } }
);

const History = Schema.Struct({
  age: Schema.Int.check(
    Schema.isBetween({ maximum: 12 * 3_600_000, minimum: -3_600_000 })
  ),
  damage: Schema.Literals(["none", "none", "empty", "cut short", "missing"]),
  older: Schema.Boolean,
});

it.effect.prop(
  "a digest history that is missing, damaged, over five hours old or from the future counts as an unavailable measurement",
  [StageConfig, ShipSettings, LaunchdAlarmSettings, History, Schema.Boolean],
  ([base, ship, alarm, { age, damage, older }, short]) =>
    Effect.gen(function* digestAge() {
      const now = 1_800_000_000_000;
      const cut = { answered: 0, total: 7 };
      const state = "/fixture/state";

      yield* TestClock.setTime(now);

      const line = digestLine(now - age);

      const text = {
        "cut short": line.slice(0, 40),
        empty: "",
        missing: line,
        none: older ? `${digestLine(now - 86_400_000)}\n${line}\n` : line,
      }[damage];

      const config = {
        ...base,
        alarm: {
          broadcast: alarm.broadcast,
          enabled: true,
          launchd: alarm.launchd,
          musterDesk: alarm.musterDesk,
          notify: alarm.notify,
          ...(alarm.off === undefined ? undefined : { off: alarm.off }),
          owners: alarm.owners,
          sources: { doctor: false, receipts: false },
        },
        runtime: { ...base.runtime, RAT_KING_STATE_DIR: state },
        ship,
      };

      const facts = yield* collectAlarmFacts(
        config,
        Effect.fail("no health"),
        Effect.succeed(null),
        () => Effect.succeed({ ...(short ? { cut } : undefined), wakes: null }),
        undefined,
        { doctor: () => Effect.die("doctor is disabled") }
      ).pipe(
        Effect.provide(
          FileSystem.layerNoop({
            exists: () => Effect.succeed(false),
            ...(damage === "missing"
              ? undefined
              : { readFileString: () => Effect.succeed(text) }),
          })
        )
      );

      const fresh =
        damage === "none" && age <= DIGEST_MAX_AGE_MS && age >= -300_000;

      expect(facts.failed?.includes("digest")).toBe(!fresh);
      expect(facts.digest).toBe(fresh ? "ok" : null);
      expect(facts.wakesCut).toEqual(short ? cut : undefined);
      expect(facts.sources).toEqual(sourceStatuses(config.alarm));
    }).pipe(Effect.provide([NodeServices.layer, FetchHttpClient.layer])),
  { arbitrary: { runs: 40 } }
);
