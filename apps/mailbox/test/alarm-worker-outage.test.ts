// @effect-diagnostics asyncFunction:off -- Vitest loads the file counter before any import can copy node:fs.
import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect, vi } from "vitest";

import { alarmWorker } from "../../../stacks/nest/alarm-command.ts";
import {
  readAlarmHeartbeat,
  writeAlarmHeartbeat,
} from "../../../stacks/nest/alarm-heartbeat.ts";
import { saveAlarmJournal } from "../../../stacks/nest/alarm-journal.ts";
import {
  prepareAlarmDeliveries,
  withAlarmMailTransport,
} from "../../../stacks/nest/alarm-mail.ts";
import { emptyJournal } from "../../../stacks/nest/alarm.ts";
import { ShipSettings } from "../../../stacks/nest/ship-config.ts";
import { FleetError, StageConfig } from "../../../stacks/nest/stage-config.ts";
import { secretStoreLayer } from "../cli/secrets.ts";
import { alarmStage, localServer } from "./alarm-stage.ts";

const { fileCalls, filesIdle } = await vi.hoisted(
  async () => await import("./file-calls.ts")
);

const START = Date.parse("2026-01-01T00:00:00.000Z");

it.effect.prop(
  "the running alarm worker records a cycle spent on a hung mailbox as an outage, never as a failed cycle",
  {
    base: StageConfig,
    previous: Schema.Int.check(Schema.isBetween({ maximum: 9, minimum: 0 })),
    recipients: Schema.Int.check(Schema.isBetween({ maximum: 12, minimum: 8 })),
    ship: ShipSettings,
  },
  ({ base, previous, recipients, ship }) =>
    Effect.gen(function* hungMailbox() {
      yield* TestClock.setTime(START);

      let requests = 0;

      const origin = yield* localServer(() => {
        requests += 1;
      });

      const names = Array.from(
        { length: recipients },
        (_, index) => `desk-${index}`
      );

      const { config, state, systemd } = yield* alarmStage(
        base,
        ship,
        origin,
        names
      );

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

      const worker = yield* alarmWorker(
        config,
        Effect.fail(new FleetError({ reason: "Health unavailable" })),
        Effect.succeed(null)
      ).pipe(Effect.provide(systemd), Effect.forkScoped);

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
      expect(requests).toBeGreaterThan(1);
      expect(yield* readAlarmHeartbeat(state)).toMatchObject({
        consecutiveFailures: 0,
        outcome: "Alarm notifications unavailable",
      });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  { arbitrary: { runs: 3 }, timeout: 60_000 }
);
