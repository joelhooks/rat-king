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
  alarmFailure,
  checkAlarmWorkerHealth,
  nextAlarmHeartbeat,
} from "../../../stacks/nest/alarm-heartbeat.ts";
import type { AlarmHeartbeat } from "../../../stacks/nest/alarm-heartbeat.ts";
import { alarmDeliveryRetry } from "../../../stacks/nest/alarm-pass.ts";
import { alarmCycle, emptyJournal } from "../../../stacks/nest/alarm.ts";
import type { AlarmJournalValue } from "../../../stacks/nest/alarm.ts";
import { FleetError } from "../../../stacks/nest/stage-config.ts";

it.effect.prop(
  "a half-hour mailbox outage backs off without restarts and replays one durable notice once",
  [Schema.Int.check(Schema.isBetween({ maximum: 40, minimum: 30 }))],
  ([minutes]) =>
    Effect.gen(function* outage() {
      const { envelope } = yield* sealed();
      const retry = alarmDeliveryRetry();

      const pending = [
        {
          envelope,
          key: "digest.fail" as const,
          recipient: "observer-invalid",
        },
      ];

      let journal: AlarmJournalValue = { ...emptyJournal, pending };
      let heartbeat: typeof AlarmHeartbeat.Type | null = null;
      const attempts: number[] = [];
      let sent = 0;

      const tick = (minute: number) =>
        Effect.gen(function* deliveryTick() {
          let outcome: (typeof AlarmHeartbeat.Type)["outcome"] = "ok";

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
                ).pipe(
                  Effect.tapError((error) =>
                    Effect.sync(() => {
                      outcome = alarmFailure(error);
                    })
                  )
                ),
              unavailable: Effect.void,
            }
          );

          expect(next.pending).toEqual(journal.pending);
          heartbeat = nextAlarmHeartbeat(heartbeat, minute * MINUTE, outcome);
          yield* checkAlarmWorkerHealth(heartbeat);

          if (minute < minutes) {
            expect(heartbeat.outcome).toBe("Alarm notifications unavailable");
            expect(journal.pending).toEqual(pending);
          }

          yield* TestClock.adjust(MINUTE);
        });

      for (let minute = 0; minute < minutes + 6; minute += 1) {
        yield* tick(minute);
      }

      expect(attempts.slice(0, 5)).toEqual([0, 1, 3, 7, 11]);
      expect(sent).toBe(1);
      expect(journal.pending).toEqual([]);
      expect(heartbeat).toMatchObject({
        consecutiveFailures: 0,
        outcome: "ok",
      });
    }),
  { arbitrary: { runs: 4 } }
);
