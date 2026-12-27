import { it } from "@effect/vitest";
import { Effect, Schema, Struct } from "effect";
import { expect } from "vitest";

import type { AlarmKeyValue } from "../../../stacks/nest/alarm-config.ts";
import {
  AlarmJournal,
  alarmCycle,
  emptyJournal,
} from "../../../stacks/nest/alarm.ts";
import * as Defs from "../../lexicon/src/defs.ts";
import {
  down,
  healthy,
  MINUTE,
  recorder,
  settings,
} from "./maintenance-fixtures.ts";
import { epoch, integer } from "./nest-rule-generators.ts";

const alarmsOf = {
  cacheHealth: ["cache.rewrites"],
  clientVersions: ["client.drift"],
  doctor: ["issuer.broken", "doctor.unavailable"],
  frontDeskRelay: ["relay.front-desk"],
  instances: ["instance.down"],
  mailboxFeed: ["letters.skipped", "store.rewound"],
  readerHeartbeats: ["readers.crowd", "readers.stuck"],
  recallCanary: ["recall.flowing-canary"],
  receipts: ["ship.churn", "ship.failed"],
  restarts: ["celld.restarted"],
  restoreDrillReceipt: ["backup.restore-drill"],
  sessionsBackup: ["backup.sessions-index"],
  wakeOnMail: ["mail.wake/desk-a"],
  wakeTargets: ["reader.absent/phone-a"],
} as const satisfies Record<string, readonly AlarmKeyValue[]>;

const sources = Struct.keys(alarmsOf);

const Status = Schema.Literals(["set", "off", "missing"]);

const Statuses = Schema.Struct({
  cacheHealth: Status,
  clientVersions: Status,
  doctor: Status,
  frontDeskRelay: Status,
  instances: Status,
  mailboxFeed: Status,
  readerHeartbeats: Status,
  recallCanary: Status,
  receipts: Status,
  restarts: Status,
  restoreDrillReceipt: Status,
  sessionsBackup: Status,
  wakeOnMail: Status,
  wakeTargets: Status,
});

const MAIL = "mail.owner/reader-b";

const journalText = Schema.fromJsonString(AlarmJournal);

const envelopeOf = Schema.decodeUnknownEffect(Defs.EncryptedEnvelope)({
  aad: {
    messageId: "2222222222222",
    recipientDid: "did:web:observer.invalid",
    recipientKeyId: "did:web:observer.invalid#encryption",
    senderDid: "did:web:operator.invalid",
  },
  ciphertext: { $bytes: "AQ==" },
  enc: { $bytes: "AQ==" },
  suite: { aeadId: 0, kdfId: 0, kemId: 0 },
  version: 1,
});

it.effect.prop(
  "a source that is switched off loses its open alarms and everything queued for them, and no other source loses anything",
  [Statuses, epoch],
  ([statuses, now]) =>
    Effect.gen(function* switchedOffOnce() {
      const envelope = yield* envelopeOf;
      const output = recorder();
      const delivered: string[] = [];
      const since = now - 40 * MINUTE;

      const keys = [
        MAIL,
        ...sources.flatMap((source) => [...alarmsOf[source]]),
      ] as const;

      const open = {
        ...emptyJournal,
        alarms: Object.fromEntries(
          keys.map((key) => [
            key,
            {
              context: { lastSent: since, severity: "critical", since },
              value: "firing",
            } as const,
          ])
        ),
        mailRecipients: { [MAIL]: ["owner-b"] },
        notices: keys.map((key) => ({
          incident: since,
          key,
          kind: "fire" as const,
          recipients: ["observer-invalid"],
          text: "queued",
        })),
        pending: keys.map((key) => ({
          envelope,
          key,
          recipient: "observer-invalid",
          text: "pending",
        })),
      };

      const journal = yield* alarmCycle(
        open,
        { ...healthy, sources: statuses },
        now,
        settings,
        {
          ...output.ports,
          send: ({ key }) =>
            Effect.sync(() => {
              delivered.push(key);
            }),
        }
      );

      const queued = new Set(
        output.sent
          .filter(({ text }) => text === "queued")
          .map(({ key }) => key)
      );

      const mailOn = statuses.readerHeartbeats !== "off";

      expect(MAIL in journal.alarms).toBe(mailOn);
      expect(MAIL in (journal.mailRecipients ?? {})).toBe(mailOn);

      for (const source of sources) {
        const gone = statuses[source] === "off" && source !== "wakeOnMail";

        for (const key of alarmsOf[source]) {
          expect([key, key in journal.alarms]).toEqual([key, !gone]);
          expect([key, queued.has(key)]).toEqual([key, !gone]);
          expect([key, delivered.includes(key)]).toEqual([key, !gone]);

          if (gone) {
            expect(output.sent.map((item) => item.key)).not.toContain(key);
          }
        }
      }
    }),
  { arbitrary: { runs: 60 } }
);

const Outage = Schema.Struct({
  after: integer(3, 20),
  before: integer(3, 20),
  off: integer(1, 20),
});

it.effect.prop(
  "an alarm that was open when its source went off fires again as a new one once the source is back, and nothing is said in between",
  [Outage, epoch],
  ([{ after, before, off }, start]) =>
    Effect.gen(function* backAgain() {
      const output = recorder();
      const said: { readonly at: number; readonly text: string }[] = [];
      let journal = emptyJournal;

      for (let index = 0; index < before + off + after; index += 1) {
        const dark = index >= before && index < before + off;
        const heard = output.sent.length;

        journal = yield* alarmCycle(
          yield* Schema.encodeEffect(journalText)(journal).pipe(
            Effect.flatMap(Schema.decodeEffect(journalText))
          ),
          {
            ...(dark
              ? Struct.omit(healthy, ["instances"])
              : down(healthy, [index < before ? "instance-b" : "instance-a"])),
            sources: { instances: dark ? "off" : "set" },
          },
          start + index * MINUTE,
          settings,
          output.ports
        );

        said.push(
          ...output.sent
            .slice(heard)
            .filter(({ key }) => key === "instance.down")
            .map(({ text }) => ({ at: index, text }))
        );

        expect(journal.alarms["instance.down"]?.value === "firing").toBe(
          !dark && index !== 0 && index !== before + off
        );
      }

      expect(said.map(({ at }) => at)).toEqual([1, before + off + 1]);

      expect(said.map(({ text }) => text.startsWith("🚨"))).toEqual([
        true,
        true,
      ]);

      expect(journal.alarms["instance.down"]?.context.since).toBe(
        start + (before + off + 1) * MINUTE
      );

      expect(journal.instanceRecipients).toContain("owner-a");
      expect(journal.instanceRecipients).not.toContain("owner-b");
    }),
  { arbitrary: { runs: 30 } }
);
