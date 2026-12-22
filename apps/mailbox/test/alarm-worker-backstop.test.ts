import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { expect } from "vitest";

import { alarmPlist } from "../../../stacks/nest/alarm-command.ts";
import { LaunchdAlarmSettings } from "../../../stacks/nest/alarm-config.ts";
import {
  checkAlarmWorkerHealth,
  nextAlarmHeartbeat,
} from "../../../stacks/nest/alarm-heartbeat.ts";
import type { AlarmHeartbeat } from "../../../stacks/nest/alarm-heartbeat.ts";
import { StageConfig } from "../../../stacks/nest/stage-config.ts";
import { runModel } from "./record-retired-model.ts";
import type { EffectCommand } from "./record-retired-model.ts";

it.effect.prop(
  "a lasting fault exits the worker once per five failed cycles across restarts, success resets the count, and launchd keeps the launcher alive",
  [
    StageConfig,
    LaunchdAlarmSettings,
    Schema.Array(
      Schema.Literals([
        "ok",
        "Alarm notifications unavailable",
        "Alarm step facts.collect failed (FleetError)",
      ])
    ).check(Schema.isMaxLength(20)),
  ],
  ([base, alarm, outcomes]) =>
    Effect.gen(function* proof() {
      const commands: EffectCommand<
        { failures: number; sinceExit: number },
        { heartbeat: typeof AlarmHeartbeat.Type | null }
      >[] = (
        [
          ...outcomes,
          "Alarm notifications unavailable",
          ...Array.from(
            { length: 15 },
            () => "Alarm step facts.collect failed (FleetError)" as const
          ),
          "ok",
        ] as const
      ).map((outcome) => ({
        check: () => true,
        run: (model, real) =>
          Effect.gen(function* cycle() {
            const failed =
              outcome === "Alarm step facts.collect failed (FleetError)";

            model.failures = failed ? model.failures + 1 : 0;
            model.sinceExit = failed ? model.sinceExit + 1 : 0;
            real.heartbeat = nextAlarmHeartbeat(real.heartbeat, 0, outcome);
            expect(
              yield* checkAlarmWorkerHealth(real.heartbeat).pipe(
                Effect.isFailure
              )
            ).toBe(model.sinceExit === 5);
            model.sinceExit %= 5;
            expect(real.heartbeat.consecutiveFailures).toBe(model.failures);
          }),
        toString: () => outcome,
      }));

      yield* runModel(
        () => ({
          model: { failures: 0, sinceExit: 0 },
          real: { heartbeat: null },
        }),
        commands
      );

      const plist = alarmPlist(
        { ...base, alarm },
        "/fixture.invalid/config.json"
      );

      expect(plist).toContain("<key>KeepAlive</key><true/>");
      expect(plist).toContain(
        "<key>ThrottleInterval</key><integer>60</integer>"
      );
    })
);
