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
  "five consecutive failed cycles terminate the worker, success resets the count, and launchd keeps the launcher alive",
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
        { failures: number },
        { heartbeat: typeof AlarmHeartbeat.Type | null }
      >[] = (
        [
          ...outcomes,
          "Alarm notifications unavailable",
          ...Array.from(
            { length: 5 },
            () => "Alarm step facts.collect failed (FleetError)" as const
          ),
          "ok",
        ] as const
      ).map((outcome) => ({
        check: () => true,
        run: (model, real) =>
          Effect.gen(function* cycle() {
            model.failures =
              outcome === "Alarm step facts.collect failed (FleetError)"
                ? model.failures + 1
                : 0;
            real.heartbeat = nextAlarmHeartbeat(real.heartbeat, 0, outcome);
            expect(
              yield* checkAlarmWorkerHealth(real.heartbeat).pipe(
                Effect.isFailure
              )
            ).toBe(model.failures >= 5);
            expect(real.heartbeat.consecutiveFailures).toBe(model.failures);
          }),
        toString: () => outcome,
      }));

      yield* runModel(
        () => ({ model: { failures: 0 }, real: { heartbeat: null } }),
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
