import { it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  healthy,
  MINUTE,
  settings,
} from "../../../packages/alchemy-nest/test/maintenance-fixtures.ts";
import { sealed } from "../../../packages/envelope/test/helpers.ts";
import {
  alarmHeartbeatFailure,
  checkAlarmWorkerHealth,
  nextAlarmHeartbeat,
} from "../../../stacks/nest/alarm-heartbeat.ts";
import type { AlarmHeartbeat } from "../../../stacks/nest/alarm-heartbeat.ts";
import {
  alarmCycleStatus,
  alarmDeliveryRetry,
} from "../../../stacks/nest/alarm-pass.ts";
import { alarmCycle, emptyJournal } from "../../../stacks/nest/alarm.ts";
import type { AlarmJournalValue } from "../../../stacks/nest/alarm.ts";
import { FleetError } from "../../../stacks/nest/stage-config.ts";

it.effect.prop(
  "a half-hour mailbox outage backs off without restarts and replays one durable notice once",
  [Schema.Int.check(Schema.isBetween({ maximum: 40, minimum: 31 }))],
  ([minutes]) =>
    Effect.gen(function* outage() {
      const { envelope } = yield* sealed();
      let retry = alarmDeliveryRetry();

      const pending = [
        {
          envelope,
          key: "digest.fail" as const,
          recipient: "observer-invalid",
        },
      ];

      let journal: AlarmJournalValue = { ...emptyJournal, pending };

      let heartbeat: typeof AlarmHeartbeat.Type = {
        at: 0,
        consecutiveFailures: 603,
        outcome: "Alarm step notifications.send failed (FleetError)",
      };

      const attempts: number[] = [];
      let sent = 0;

      const tick = (minute: number) =>
        Effect.gen(function* deliveryTick() {
          const status = alarmCycleStatus();

          if (minute === 13) {
            retry = alarmDeliveryRetry();
            journal = structuredClone(journal);
          }

          const next = yield* alarmCycle(
            journal,
            healthy,
            minute * MINUTE,
            settings,
            {
              prepare: () => Effect.die("unexpected preparation"),
              save: (state) =>
                Effect.sync(() => {
                  journal = state;
                }),
              send: (delivery) =>
                retry(
                  status,
                  delivery.recipient,
                  Effect.suspend(() => {
                    expect(delivery.envelope).toEqual(envelope);
                    attempts.push(minute);

                    if (minute < minutes) {
                      return Effect.fail(
                        new FleetError({
                          reason: "Alarm notifications unavailable",
                        })
                      );
                    }

                    sent += 1;

                    return Effect.void;
                  })
                ),
              unavailable: Effect.void,
            }
          );

          expect(next.pending).toEqual(journal.pending);
          heartbeat = nextAlarmHeartbeat(
            heartbeat,
            minute * MINUTE,
            status.outcome
          );
          yield* checkAlarmWorkerHealth(heartbeat);

          if (minute < minutes) {
            expect(heartbeat.outcome).toBe("Alarm notifications unavailable");
            expect(heartbeat.consecutiveFailures).toBe(0);
            expect(alarmHeartbeatFailure(heartbeat, minute * MINUTE)).toBe(
              minute >= 30
                ? "alarm worker: no healthy cycle for at least 30 minutes (Alarm notifications unavailable)"
                : null
            );
            expect(journal.pending).toEqual(pending);
          }

          yield* TestClock.adjust(MINUTE);
        });

      for (let minute = 0; minute < minutes + 6; minute += 1) {
        yield* tick(minute);
      }

      expect(attempts.slice(0, 8)).toEqual([0, 1, 3, 7, 11, 13, 14, 16]);
      expect(sent).toBe(1);
      expect(journal.pending).toEqual([]);
      expect(heartbeat).toMatchObject({
        consecutiveFailures: 0,
        outcome: "ok",
      });
    }),
  { arbitrary: { runs: 4 } }
);
