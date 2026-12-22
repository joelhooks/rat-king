// @effect-diagnostics asyncFunction:off -- Vitest loads the file counter before any import can copy node:fs.
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Exit, FileSystem, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect, vi } from "vitest";

import { alarmWorker } from "../../../stacks/nest/alarm-command.ts";
import type { AlarmHeartbeat } from "../../../stacks/nest/alarm-heartbeat.ts";
import { readAlarmHeartbeat } from "../../../stacks/nest/alarm-heartbeat.ts";
import {
  readAlarmJournal,
  saveAlarmJournal,
} from "../../../stacks/nest/alarm-journal.ts";
import {
  prepareAlarmDeliveries,
  withAlarmMailTransport,
} from "../../../stacks/nest/alarm-mail.ts";
import { emptyJournal } from "../../../stacks/nest/alarm.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { FleetError, StageConfig } from "../../../stacks/nest/stage-config.ts";
import { secretStoreLayer } from "../cli/secrets.ts";
import { alarmStage, localServer } from "./alarm-stage.ts";

const { filesIdle } = await vi.hoisted(
  async () => await import("./file-calls.ts")
);

const START = Date.parse("2026-01-01T00:00:00.000Z");

const KEY = "mail.wake/fixture";

const mailbox = localServer((_request, response) => {
  response.statusCode = 500;
  response.end("{}");
});

const runWorker = Effect.fn("Test.runWorker")(function* runWorker(
  base: typeof StageConfig.Type,
  ship: typeof ShipSettings.Type,
  open: boolean
) {
  yield* TestClock.setTime(START);

  const { config, state, systemd } = yield* alarmStage(
    base,
    ship,
    yield* mailbox,
    ["desk-0"]
  );

  const watched = {
    ...config,
    alarm: { ...config.alarm, wakeOnMail: [{ name: "fixture" }] },
  };

  const since = START - 1000;

  yield* saveAlarmJournal(state, {
    ...emptyJournal,
    alarms: open
      ? {
          [KEY]: {
            context: { lastSent: START, severity: "warn", since },
            value: "firing",
          },
        }
      : {},
    notices: [
      {
        incident: since,
        key: KEY,
        kind: open ? "fire" : "clear",
        recipients: ["departed"],
        text: "fixture",
      },
    ],
  });

  const worker = yield* alarmWorker(
    open ? watched : config,
    Effect.fail(new FleetError({ reason: "Health unavailable" })),
    Effect.succeed(null)
  ).pipe(Effect.provide(systemd), Effect.forkScoped);

  const cycles = new Set<number>();

  for (let second = 0; second < 900; second += 1) {
    if (worker.pollUnsafe() !== undefined || cycles.size === 7) {
      break;
    }

    yield* TestClock.adjust(1000);
    yield* filesIdle;

    const heartbeat = yield* readAlarmHeartbeat(state);

    if (heartbeat !== null) {
      cycles.add(heartbeat.at);
    }
  }

  return {
    cycles: cycles.size,
    exit: worker.pollUnsafe(),
    heartbeat: yield* readAlarmHeartbeat(state),
    notices: (yield* readAlarmJournal(state)).notices,
  };
});

it.effect.prop(
  "the running worker drops an old message to someone who has left, and still fails on a true warning that reaches nobody",
  { base: StageConfig, ship: ShipSettings },
  ({ base, ship }) =>
    Effect.gen(function* departed() {
      vi.stubEnv("RAT_KING_ALARM_WORKER", "locked");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          vi.unstubAllEnvs();
        })
      );

      const old = yield* runWorker(base, ship, false);

      expect(old.exit).toBeUndefined();
      expect(old.cycles).toBe(7);
      expect(old.heartbeat).toMatchObject({ consecutiveFailures: 0 });
      expect(old.notices).toEqual([]);

      const current = yield* runWorker(base, ship, true);

      expect(current.exit !== undefined && Exit.isFailure(current.exit)).toBe(
        true
      );
      expect(current.heartbeat).toMatchObject({
        consecutiveFailures: 5,
        outcome: "Alarm step notifications.prepare failed (FleetError)",
      });
      expect(current.notices).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 2 }, timeout: 120_000 }
);

it.effect.prop(
  "a damaged directory shows as an outage every cycle, never stops the worker or its alarms, and once repaired it clears and any queued notice is prepared",
  {
    base: StageConfig,
    damage: Schema.Literals(["missing", "empty", "cut short"]),
    firing: Schema.Boolean,
    ship: ShipSettings,
  },
  ({ base, damage, firing, ship }) =>
    Effect.gen(function* quietDamage() {
      const fs = yield* FileSystem.FileSystem;

      vi.stubEnv("RAT_KING_ALARM_WORKER", "locked");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          vi.unstubAllEnvs();
        })
      );
      yield* TestClock.setTime(START);

      const { config, root, state, systemd } = yield* alarmStage(
        base,
        ship,
        yield* mailbox,
        ["desk-0"]
      );

      const directory = `${root}/directory.json`;
      const good = yield* fs.readFileString(directory);

      yield* damage === "missing"
        ? fs.remove(directory)
        : fs.writeFileString(
            directory,
            damage === "empty" ? "{}" : good.slice(0, 200)
          );

      const worker = yield* alarmWorker(
        config,
        Effect.fail(new FleetError({ reason: "Health unavailable" })),
        Effect.succeed(null),
        undefined,
        Effect.succeed(firing ? 500 : 200)
      ).pipe(Effect.provide(systemd), Effect.forkScoped);

      const seen = new Map<number, typeof AlarmHeartbeat.Type>();
      const measured: unknown[] = [];

      for (let second = 0; second < 600 && seen.size < 7; second += 1) {
        yield* TestClock.adjust(1000);
        yield* filesIdle;

        const heartbeat = yield* readAlarmHeartbeat(state);

        if (heartbeat !== null && !seen.has(heartbeat.at)) {
          seen.set(heartbeat.at, heartbeat);

          const journal = yield* readAlarmJournal(state);

          const repaired = seen.size === 7;

          expect(journal.notices.map(({ key }) => key)).toEqual(
            firing && seen.size > 1 && !repaired ? ["celld.down"] : []
          );
          expect(
            journal.pending.map(({ key, recipient }) => [key, recipient])
          ).toEqual(firing && repaired ? [["celld.down", "desk-0"]] : []);
          measured.push(journal.sources.healthUnavailableCount);

          if (seen.size === 6) {
            yield* fs.writeFileString(directory, good);
          }
        }
      }

      const [first] = seen.values();

      expect(worker.pollUnsafe()).toBeUndefined();
      expect(measured).toEqual([1, 2, 3, 4, 5, 6, 7]);
      expect([...seen.values()].slice(0, 6)).toEqual(
        [...seen.keys()].slice(0, 6).map((at) => ({
          at,
          consecutiveFailures: 0,
          degradedSince: first?.at,
          outcome: "Alarm notifications unavailable",
        }))
      );
      expect([...seen.values()][6]).toMatchObject({
        consecutiveFailures: 0,
        outcome: firing ? "Alarm notifications unavailable" : "ok",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 }, timeout: 180_000 }
);

it.effect.prop(
  "an old message is dropped only when the directory can be read and has nobody it is for",
  {
    base: StageConfig,
    over: Schema.Boolean,
    ship: ShipSettings,
  },
  ({ base, over, ship }) =>
    Effect.gen(function* damagedDirectory() {
      const fs = yield* FileSystem.FileSystem;

      const { config, root, systemd } = yield* alarmStage(
        base,
        ship,
        yield* mailbox,
        ["desk-0"]
      );

      const directory = `${root}/directory.json`;
      const good = yield* fs.readFileString(directory);

      const Entries = Schema.Record(
        Schema.String,
        Schema.Struct({ did: Schema.String, document: Schema.Unknown })
      );

      const entries = yield* Schema.decodeEffect(
        Schema.fromJsonString(Entries)
      )(good);

      const service = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown))
      )(yield* fs.readFileString(`${root}/config.json`));

      yield* fs.writeFileString(
        `${root}/documents.json`,
        JSON.stringify([entries.operator?.document])
      );
      yield* fs.writeFileString(
        `${root}/config.json`,
        JSON.stringify({
          ...service,
          documents: [`${root}/documents.json`],
          reserved: {
            operator: { did: entries.operator?.did, secret: "operator-key" },
          },
        })
      );

      const prepared = (name: string) =>
        prepareAlarmDeliveries(config, KEY, [name], "fixture", over).pipe(
          withAlarmMailTransport,
          Effect.provide(
            secretStoreLayer({}).pipe(Layer.provideMerge(systemd))
          ),
          Effect.map((deliveries) =>
            deliveries.map(({ recipient }) => recipient)
          ),
          Effect.orElseSucceed(() => "kept" as const)
        );

      expect(yield* prepared("desk-0")).toEqual(["desk-0"]);
      expect(yield* prepared("departed")).toEqual(over ? [] : "kept");

      for (const damaged of [
        "{}",
        good.slice(0, 200),
        JSON.stringify({ ...entries, "desk-0": { did: "broken" } }),
      ]) {
        yield* fs.writeFileString(directory, damaged);
        expect(yield* prepared("desk-0")).toBe("kept");
      }

      yield* fs.remove(directory);
      expect(yield* prepared("desk-0")).toBe("kept");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 8 }, timeout: 60_000 }
);
