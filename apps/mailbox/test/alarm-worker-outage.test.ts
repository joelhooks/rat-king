// @effect-diagnostics asyncFunction:off -- Vitest loads the file counter before any import can copy node:fs.
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import * as Traffic from "@rat-king/lexicon/mailbox.listTraffic";
import { Console, Effect, FileSystem, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect, vi } from "vitest";

import {
  alarmReadings,
  alarmWorker,
} from "../../../stacks/nest/alarm-command.ts";
import {
  readAlarmHeartbeat,
  writeAlarmHeartbeat,
} from "../../../stacks/nest/alarm-heartbeat.ts";
import { saveAlarmJournal } from "../../../stacks/nest/alarm-journal.ts";
import {
  prepareAlarmDeliveries,
  withAlarmMailTransport,
} from "../../../stacks/nest/alarm-mail.ts";
import { emptyJournal, recipientNames } from "../../../stacks/nest/alarm.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { FleetError, StageConfig } from "../../../stacks/nest/stage-config.ts";
import { secretStoreLayer } from "../cli/secrets.ts";
import { alarmStage, localServer } from "./alarm-stage.ts";

const { fileCalls, filesIdle } = await vi.hoisted(
  async () => await import("./file-calls.ts")
);

const START = Date.parse("2026-01-01T00:00:00.000Z");

it.effect.prop(
  "the running alarm worker records a cycle spent on a hung mailbox as an outage, never as a failed cycle, and alone moves the mailbox feed check on",
  {
    base: StageConfig,
    feed: Schema.Boolean,
    previous: Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 0 })),
    recipients: Schema.Int.check(Schema.isBetween({ maximum: 12, minimum: 8 })),
    ship: ShipSettings,
  },
  ({ base, feed, previous, recipients, ship }) =>
    Effect.gen(function* hungMailbox() {
      yield* TestClock.setTime(START);

      let requests = 0;

      const origin = yield* localServer((request, response) => {
        requests += 1;

        const url = new URL(request.url ?? "/", "http://fixture.invalid");

        if (feed && url.pathname === Traffic.Method.path) {
          const start = url.searchParams.get("cursor") === "0";

          response.writeHead(start ? 200 : 400, {
            "content-type": "application/json",
          });
          response.end(
            JSON.stringify(start ? { events: [] } : { error: "InvalidCursor" })
          );
        }
      });

      const names = Array.from(
        { length: recipients },
        (_, index) => `desk-${index}`
      );

      const {
        config: stage,
        state,
        systemd,
      } = yield* alarmStage(base, ship, origin, names);

      const config = {
        ...stage,
        alarm: { ...stage.alarm, mailboxFeed: true as const },
      };

      const pending = yield* prepareAlarmDeliveries(
        config,
        "digest.fail",
        names,
        "Measurements unavailable: liveness",
        false
      ).pipe(
        withAlarmMailTransport,
        Effect.provide(secretStoreLayer({}).pipe(Layer.provideMerge(systemd)))
      );

      expect(fileCalls()).toBeGreaterThan(0);

      yield* saveAlarmJournal(state, { ...emptyJournal, pending });
      yield* writeAlarmHeartbeat(state, {
        at: START - 60_000,
        consecutiveFailures: previous,
        outcome: "Alarm step facts.collect failed (FleetError)",
      });

      vi.stubEnv("RAT_KING_ALARM_WORKER", "locked");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          vi.unstubAllEnvs();
        })
      );

      const logged: string[] = [];

      const worker = yield* alarmWorker(
        config,
        Effect.fail(new FleetError({ reason: "Health unavailable" })),
        Effect.succeed(null)
      ).pipe(
        Effect.provide(systemd),
        Effect.provideService(Console.Console, {
          ...console,
          info: (line: string) => {
            logged.push(line);
          },
        }),
        Effect.forkScoped
      );

      const recorded = readAlarmHeartbeat(state).pipe(
        Effect.map((heartbeat) => (heartbeat?.at ?? 0) >= START)
      );

      for (let second = 0; second < 90; second += 1) {
        if (yield* recorded) {
          break;
        }

        yield* TestClock.adjust(1000);
        yield* filesIdle;
      }

      expect(worker.pollUnsafe()).toBeUndefined();
      expect(logged).toContain(
        JSON.stringify({
          alarm: "recipients",
          names: recipientNames(config.alarm),
        })
      );
      expect(requests).toBeGreaterThan(1);
      expect(yield* readAlarmHeartbeat(state)).toMatchObject({
        consecutiveFailures: 0,
        outcome: "Alarm notifications unavailable",
      });

      const fs = yield* FileSystem.FileSystem;
      const file = `${state}/mailbox-feed.json`;
      expect(yield* fs.exists(file)).toBe(feed);

      const saved = fs.readFileString(file).pipe(Effect.option);
      const before = yield* saved;

      const readings = yield* alarmReadings(
        config,
        Effect.fail(new FleetError({ reason: "Health unavailable" })),
        Effect.succeed(null)
      ).pipe(Effect.provide(systemd));

      expect(readings["letters.skipped"]?.status).toBe(feed ? "ok" : "unknown");
      expect(yield* saved).toEqual(before);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 6 }, timeout: 60_000 }
);
