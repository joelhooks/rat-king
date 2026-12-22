import { it } from "@effect/vitest";
import { Console, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  healthy,
  MINUTE,
  settings,
} from "../../../packages/alchemy-nest/test/maintenance-fixtures.ts";
import { EncryptedEnvelope } from "../../../packages/lexicon/src/defs.ts";
import type { WakeSighting } from "../../../stacks/nest/alarm-wakes.ts";
import { emptyJournal, runAlarmCycle } from "../../../stacks/nest/alarm.ts";
import type { AlarmPorts, Delivery } from "../../../stacks/nest/alarm.ts";
import { FleetError } from "../../../stacks/nest/stage-config.ts";

const START = 1_800_000_000_000;

const desk = "fixture-desk";

const key = `mail.wake/${desk}`;

const envelopeOf = Schema.decodeUnknownEffect(EncryptedEnvelope)({
  aad: {
    messageId: "2222222222222",
    recipientDid: "did:web:recipient.invalid",
    recipientKeyId: "did:web:recipient.invalid#encryption",
    senderDid: "did:web:sender.invalid",
  },
  ciphertext: { $bytes: "AQ==" },
  enc: { $bytes: "AQ==" },
  suite: { aeadId: 0, kdfId: 0, kemId: 0 },
  version: 1,
});

const lines: string[] = [];

const healthOf = (waiting: boolean) => ({
  complete: true,
  lastAck: null,
  lease: null,
  oldestWake: null,
  oldestWakeSinceAck: waiting
    ? { at: START, id: "2222222222223", sender: "fixture-sender", seq: 1 }
    : null,
  quietUnacked: 0,
});

const sightings = {
  listed: [{ health: null, name: desk, owner: null, retired: false }],
  "no names": [],
  "not read": null,
  retired: [{ health: null, name: desk, owner: null, retired: true }],
  "unknown retirement": [
    { health: null, name: desk, owner: null, retired: null },
  ],
} satisfies Record<string, readonly (typeof WakeSighting.Type)[] | null>;

it.effect.prop(
  "failed desk wakes send their warning, and their all-clear once the mail is read, whatever the mailbox alarms know of the name",
  {
    seen: Schema.Literals([
      "listed",
      "no names",
      "not read",
      "retired",
      "unknown retirement",
    ]),
  },
  ({ seen }) =>
    Effect.gen(function* wakeWarning() {
      const envelope = yield* envelopeOf;
      const sent: (typeof Delivery.Type)[] = [];

      const ports: AlarmPorts<never> = {
        deskWake: {
          prepare: (recipient) => Effect.succeed({ envelope, recipient }),
          send: () =>
            Effect.fail(new FleetError({ reason: "Fixture send unavailable" })),
        },
        prepare: (alarm, recipients, text) =>
          Effect.succeed(
            recipients.map((recipient) => ({
              envelope,
              key: alarm,
              recipient,
              text,
            }))
          ),
        save: () => Effect.void,
        send: (delivery) =>
          Effect.sync(() => {
            sent.push(delivery);
          }),
        unavailable: Effect.die("fixture ports are available"),
      };

      const recipients = (mark: string) =>
        sent.flatMap(({ key: alarm, recipient, text = "" }) =>
          alarm === key && text.startsWith(mark) ? [recipient] : []
        );

      let journal = emptyJournal;

      for (const minutes of [0, 15, 31, 32]) {
        yield* TestClock.setTime(START + minutes * MINUTE);
        journal = yield* runAlarmCycle(
          journal,
          Effect.succeed({ ...healthy, wakes: sightings[seen] }),
          () =>
            Effect.succeed([{ health: healthOf(minutes < 32), name: desk }]),
          { ...settings, wakeOnMail: [{ name: desk }] },
          ports
        );

        expect(recipients("✅")).toEqual(
          minutes === 32 ? [...new Set(recipients("🚨"))] : []
        );
        expect(recipients("🚨").length > 0).toBe(minutes >= 31);
      }

      expect(recipients("🚨")).toContain(settings.musterDesk);
      expect(journal.notices).toEqual([]);
      expect(journal.pending).toEqual([]);
    }).pipe(
      Effect.provideService(Console.Console, {
        ...console,
        log: (line: string) => {
          lines.push(line);
        },
      })
    )
);
