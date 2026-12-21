import { it } from "@effect/vitest";
import { Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  MailboxClientError,
  SendOutcomes,
} from "../../../packages/mailbox-client/src/index.ts";
import type { SendOutcome } from "../../../packages/mailbox-client/src/index.ts";
import { nextAlarmHeartbeat } from "../../../stacks/nest/alarm-heartbeat.ts";
import { submitAlarmDelivery } from "../../../stacks/nest/alarm-mail.ts";
import {
  alarmCycleStatus,
  alarmDeliveryRetry,
} from "../../../stacks/nest/alarm-pass.ts";

const degraded = "Alarm notifications unavailable";

const counted = "Alarm step notifications.send failed (FleetError)";

const rejected = (status: number, error: string) =>
  SendOutcomes.Rejected({
    error: new MailboxClientError({ error, reason: "fixture", status }),
  });

it.effect.prop(
  "the worker counts local failures and nonterminal client rejections in either order with outages",
  [
    Schema.Int.check(Schema.isBetween({ maximum: 599, minimum: 500 })),
    Schema.Int.check(
      Schema.isBetween({ maximum: 499, minimum: 400 }),
      Schema.makeFilter((status) => status !== 410)
    ),
  ],
  ([server, client]) =>
    Effect.gen(function* classify() {
      const retry = alarmDeliveryRetry();
      const status = alarmCycleStatus();

      const attempt = (result: SendOutcome, recipient: string) =>
        retry(
          status,
          recipient,
          submitAlarmDelivery(Effect.succeed(Effect.succeed(result)))
        ).pipe(Effect.flip);

      yield* attempt(
        SendOutcomes.Uncertain({
          error: new MailboxClientError({ reason: "transport" }),
        }),
        "one"
      );
      expect(status.outcome).toBe(degraded);
      status.outcome = "ok";
      yield* attempt(rejected(server, "InternalError"), "two");
      expect(status.outcome).toBe(degraded);
      status.outcome = "ok";
      yield* attempt(rejected(client, "MailboxUnavailable"), "three");
      expect(status.outcome).toBe(degraded);
      yield* attempt(SendOutcomes.NotAttempted({ reason: "local" }), "four");
      expect(status.outcome).toBe(counted);
      status.outcome = "ok";
      yield* attempt(rejected(client, "InvalidRequest"), "five");
      expect(status.outcome).toBe(counted);
      yield* attempt(rejected(server, "InternalError"), "six");
      expect(status.outcome).toBe(counted);
      expect(
        nextAlarmHeartbeat(null, 0, status.outcome).consecutiveFailures
      ).toBe(1);
    })
);

it.effect.prop(
  "only the network deadline is a mailbox outage",
  [Schema.Int.check(Schema.isBetween({ maximum: 7999, minimum: 0 }))],
  ([elapsed]) =>
    Effect.gen(function* timeout() {
      const local = alarmCycleStatus();
      const network = alarmCycleStatus();
      const retry = alarmDeliveryRetry();

      const both = yield* Effect.all(
        [
          retry(local, "local", submitAlarmDelivery(Effect.never)).pipe(
            Effect.flip
          ),
          retry(
            network,
            "remote",
            submitAlarmDelivery(Effect.succeed(Effect.never))
          ).pipe(Effect.flip),
        ],
        { concurrency: 2 }
      ).pipe(Effect.forkChild);

      yield* TestClock.adjust(elapsed);
      expect(local.outcome).toBe("ok");
      expect(network.outcome).toBe("ok");
      yield* TestClock.adjust(8000 - elapsed);
      yield* Fiber.join(both);
      expect(local.outcome).toBe(counted);
      expect(network.outcome).toBe(degraded);
    }),
  { arbitrary: { runs: 8 } }
);
