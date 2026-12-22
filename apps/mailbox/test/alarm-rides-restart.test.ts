import { it } from "@effect/vitest";
import { Clock, Effect, Exit, FileSystem, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  healthy,
  MINUTE,
  settings,
} from "../../../packages/alchemy-nest/test/maintenance-fixtures.ts";
import { sealed } from "../../../packages/envelope/test/helpers.ts";
import {
  MailboxClientError,
  SendOutcomes,
} from "../../../packages/mailbox-client/src/index.ts";
import type { SendOutcome } from "../../../packages/mailbox-client/src/index.ts";
import { runAlarmMaintenanceCycle } from "../../../stacks/nest/alarm-command.ts";
import {
  alarmFailure,
  checkAlarmWorkerHealth,
  nextAlarmHeartbeat,
} from "../../../stacks/nest/alarm-heartbeat.ts";
import type { AlarmHeartbeat } from "../../../stacks/nest/alarm-heartbeat.ts";
import { submitAlarmDelivery } from "../../../stacks/nest/alarm-mail.ts";
import {
  alarmCycleStatus,
  alarmDeliveryRetry,
  recordWorkFailure,
  runAlarmWork,
} from "../../../stacks/nest/alarm-pass.ts";
import { alarmCycle, emptyJournal } from "../../../stacks/nest/alarm.ts";
import type { AlarmJournalValue } from "../../../stacks/nest/alarm.ts";
import {
  deliverMaintenance,
  MaintenanceNoticeReceipt,
} from "../../../stacks/nest/maintenance-inbox.ts";
import { FleetError } from "../../../stacks/nest/stage-config.ts";

const minutes = Schema.Int.check(Schema.isBetween({ maximum: 15, minimum: 0 }));

const Prepared = Schema.TaggedStruct("Prepared", {
  at: Schema.Int,
  decidedAt: Schema.Int,
  receipt: Schema.toEncoded(MaintenanceNoticeReceipt),
});

const unused = () => Effect.die("unexpected file operation");

const memoryFiles = (files: Map<string, string>) =>
  FileSystem.layerNoop({
    chmod: () => Effect.void,
    makeTempFileScoped: () => Effect.succeed("temporary"),
    open: (path) =>
      Effect.succeed({
        [FileSystem.FileTypeId]: FileSystem.FileTypeId,
        read: unused,
        readAlloc: unused,
        seek: unused,
        stat: unused(),
        sync: Effect.void,
        truncate: unused,
        write: unused,
        writeAll: (bytes) =>
          Effect.sync(() => {
            files.set(path, new TextDecoder().decode(bytes));
          }),
      }),
    readFileString: (path) => Effect.sync(() => files.get(path) ?? ""),
    rename: (from, to) =>
      Effect.sync(() => {
        files.set(to, files.get(from) ?? "");
      }),
  });

const reply = (
  state: "hung" | "refused" | undefined,
  accept: () => SendOutcome
): Effect.Effect<SendOutcome> => {
  if (state === "hung") {
    return Effect.never;
  }

  return state === undefined
    ? Effect.sync(accept)
    : Effect.succeed(
        SendOutcomes.Uncertain({
          error: new MailboxClientError({
            error: "MailboxUnavailable",
            reason: "Mailbox connection failed",
          }),
        })
      );
};

it.effect.prop(
  "the worker rides out a refused or hung mailbox restart without exiting, then delivers every held notice once",
  {
    facts: Schema.Int.check(
      Schema.isBetween({ maximum: 45_000, minimum: 10_000 })
    ),
    hung: minutes,
    notices: Schema.Int.check(Schema.isBetween({ maximum: 4, minimum: 0 })),
    recipients: Schema.Int.check(Schema.isBetween({ maximum: 12, minimum: 1 })),
    refused: minutes,
  },
  ({ facts, hung, notices, recipients, refused }) =>
    Effect.gen(function* restart() {
      const outage = [
        ...Array.from({ length: refused }, () => "refused" as const),
        ...Array.from({ length: hung }, () => "hung" as const),
      ];

      const { envelope } = yield* sealed();

      const receipt = yield* Schema.encodeEffect(MaintenanceNoticeReceipt)({
        envelope,
        recipient: "desk-invalid",
      });

      const files = new Map([
        [
          "/state/maintenance.json",
          JSON.stringify({
            requests: Object.fromEntries(
              Array.from({ length: notices }, (_, index) => [
                `notice-${index}.json`,
                Prepared.make({ at: index, decidedAt: 0, receipt }),
              ])
            ),
            version: 1,
            windows: [],
          }),
        ],
      ]);

      let journal: AlarmJournalValue = {
        ...emptyJournal,
        pending: Array.from({ length: recipients }, (_, index) => ({
          envelope,
          key: "digest.fail" as const,
          recipient: `observer-${index}`,
        })),
      };

      let heartbeat: typeof AlarmHeartbeat.Type | null = null;
      const accepted: string[] = [];
      const retry = alarmDeliveryRetry();
      const start = yield* Clock.currentTimeMillis;

      const send = (recipient: string) =>
        submitAlarmDelivery(
          Effect.succeed(
            Clock.currentTimeMillis.pipe(
              Effect.flatMap((now) =>
                reply(outage[Math.floor((now - start) / MINUTE)], () => {
                  accepted.push(recipient);

                  return SendOutcomes.Accepted({
                    receipt: {
                      message: {
                        messageId: envelope.aad.messageId,
                        senderDid: envelope.aad.senderDid,
                      },
                      recipientDid: envelope.aad.recipientDid,
                      seq: accepted.length,
                      state: "accepted",
                    },
                  });
                })
              )
            )
          )
        );

      const pass = Effect.gen(function* pass() {
        const began = yield* Clock.currentTimeMillis;
        const status = alarmCycleStatus();

        const cycle = Effect.sleep(facts).pipe(
          Effect.andThen(Clock.currentTimeMillis),
          Effect.flatMap((now) =>
            alarmCycle(journal, healthy, now, settings, {
              prepare: () => Effect.die("unexpected preparation"),
              save: (state) =>
                Effect.sync(() => {
                  journal = state;
                }),
              send: ({ recipient }) =>
                retry(status, recipient, send(recipient)),
              unavailable: Effect.void,
            })
          )
        );

        yield* runAlarmWork(
          runAlarmMaintenanceCycle(
            cycle,
            Effect.void,
            deliverMaintenance("/state", {
              prepare: () => Effect.die("unexpected preparation"),
              send: () => send("maintenance"),
              unavailable: Effect.void,
            }).pipe(Effect.provide(memoryFiles(files))),
            (failure) => {
              status.outcome = alarmFailure(failure);
            }
          ),
          (failure) =>
            Effect.sync(() => {
              recordWorkFailure(status, failure);
            })
        );

        const now = yield* Clock.currentTimeMillis;
        heartbeat = nextAlarmHeartbeat(heartbeat, now, status.outcome);
        yield* checkAlarmWorkerHealth(heartbeat);
        yield* Effect.sleep(Math.max(0, MINUTE - (now - began)));
      });

      const worker = yield* Effect.forkChild(
        Effect.repeat(pass, { times: outage.length + 9 }).pipe(Effect.isSuccess)
      );

      yield* TestClock.adjust((outage.length + 11) * MINUTE);

      expect(worker.pollUnsafe()).toEqual(Exit.succeed(true));
      expect(journal.pending).toEqual([]);
      expect(accepted.toSorted()).toEqual([
        ...Array.from({ length: notices }, () => "maintenance"),
        ...Array.from(
          { length: recipients },
          (_, index) => `observer-${index}`
        ).toSorted(),
      ]);
      expect(heartbeat).toMatchObject({ consecutiveFailures: 0 });
    }),
  { arbitrary: { runs: 100 } }
);

it.effect.prop(
  "a work failure still counts unless it is the cycle deadline of a cycle that already met an outage",
  {
    before: Schema.Literals([
      "ok",
      "Alarm notifications unavailable",
      "Alarm step notifications.prepare failed (FleetError)",
    ]),
    reason: Schema.Literals([
      "Alarm step cycle failed (TimeoutError)",
      "Alarm step journal.write failed (PlatformError)",
      "Alarm step facts.collect failed (FleetError)",
    ]),
  },
  ({ before, reason }) =>
    Effect.sync(() => {
      const status = { outcome: before };
      recordWorkFailure(status, new FleetError({ reason }));

      const { consecutiveFailures } = nextAlarmHeartbeat(
        null,
        0,
        status.outcome
      );

      expect(consecutiveFailures).toBe(
        before === "Alarm notifications unavailable" &&
          reason === "Alarm step cycle failed (TimeoutError)"
          ? 0
          : 1
      );
    })
);
