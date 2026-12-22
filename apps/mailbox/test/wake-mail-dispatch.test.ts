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

const wakeRun = Effect.fn("Test.wakeRun")(function* wakeRun(
  seen: keyof typeof sightings
) {
  const envelope = yield* envelopeOf;
  const outage = { on: false };
  const sent: (typeof Delivery.Type)[] = [];
  let journal = emptyJournal;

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
      Effect.suspend(() => {
        if (outage.on) {
          return Effect.fail(new FleetError({ reason: "Fixture outage" }));
        }

        sent.push(delivery);

        return Effect.void;
      }),
    unavailable: Effect.void,
  };

  return {
    at: Effect.fn("Test.wakeAt")(function* at(
      minutes: number,
      waiting: boolean
    ) {
      yield* TestClock.setTime(START + minutes * MINUTE);
      journal = yield* runAlarmCycle(
        journal,
        Effect.succeed({ ...healthy, wakes: sightings[seen] }),
        () => Effect.succeed([{ health: healthOf(waiting), name: desk }]),
        { ...settings, wakeOnMail: [{ name: desk }] },
        ports
      );
    }),
    outage,
    queued: () => [...journal.notices, ...journal.pending],
    recipients: (mark: string) =>
      sent.flatMap(({ key: alarm, recipient, text = "" }) =>
        alarm === key && text.startsWith(mark) ? [recipient] : []
      ),
    sent,
  };
});

const quietly = Effect.provideService(Console.Console, {
  ...console,
  log: (line: string) => {
    lines.push(line);
  },
});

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
      const { at, queued, recipients } = yield* wakeRun(seen);

      for (const minutes of [0, 15, 31, 32]) {
        yield* at(minutes, minutes < 32);

        expect(recipients("✅")).toEqual(
          minutes === 32 ? recipients("🚨") : []
        );
        expect(recipients("🚨").length > 0).toBe(minutes >= 31);
      }

      expect(recipients("🚨")).toContain(settings.musterDesk);
      expect(queued()).toEqual([]);
    }).pipe(quietly)
);

it.effect.prop(
  "a wake all-clear stuck in an outage is dropped after a day or when wakes fail again, and is sent otherwise",
  {
    outcome: Schema.Literals(["back in a day", "back too late", "fails again"]),
  },
  ({ outcome }) =>
    Effect.gen(function* stuckClear() {
      const { at, outage, queued, recipients, sent } =
        yield* wakeRun("not read");

      for (const minutes of [0, 15, 31]) {
        yield* at(minutes, true);
      }

      const warned = recipients("🚨");
      sent.length = 0;
      outage.on = true;

      yield* at(32, false);
      yield* at(33, false);
      expect(queued()).toHaveLength(warned.length);

      const again = outcome === "fails again";

      for (const minutes of again ? [34, 50, 66] : []) {
        yield* at(minutes, true);
      }

      outage.on = false;
      yield* at(
        { "back in a day": 1472, "back too late": 1473, "fails again": 67 }[
          outcome
        ],
        again
      );

      expect(warned).toContain(settings.musterDesk);
      expect(recipients("✅")).toEqual(
        outcome === "back in a day" ? warned : []
      );
      expect(recipients("🚨")).toEqual(again ? warned : []);
      expect(queued()).toEqual([]);
    }).pipe(quietly)
);
