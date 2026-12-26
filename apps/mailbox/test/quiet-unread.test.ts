import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import { MailboxHandlers } from "@rat-king/lexicon/mailbox-handlers";
import * as Send from "@rat-king/lexicon/mailbox.send";
import { Clock, DateTime, Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  recipientDid,
  sealed,
  senderDid,
} from "../../../packages/envelope/test/helpers.ts";
import { staticResolver } from "../src/auth.ts";
import { AgentName, isNameDid, nameDid } from "../src/issuer-policy.ts";
import type { MailboxPolicy } from "../src/lease.ts";
import { Caller, mailboxHandlers } from "../src/mailbox.ts";
import { MailboxStore } from "../src/store.ts";
import { documents, testStore, unleasedSender } from "./helpers.ts";

const minute = 60_000;

const ours = "did:web:{agent}.example";

const Age = Schema.Int.check(Schema.isBetween({ maximum: 300, minimum: 1 }));

const Mail = Schema.Struct({
  delegated: Schema.Boolean,
  minutes: Age,
  state: Schema.Literals([
    "accepted",
    "queued",
    "delivered",
    "delivered",
    "acked",
    "expired",
  ]),
  wake: Schema.Literals(["quiet", "quiet", "cc", "data", "to", "unknown"]),
});

const Inputs = Schema.Struct({
  lastRead: Schema.UndefinedOr(Age),
  mails: Schema.Array(Mail).check(Schema.isMaxLength(6)),
  template: Schema.Literals(["ours", "ours", "ours", "another", "none"]),
  wake: Schema.Literals(["quiet", "quiet", "cc", "data", "to", "unknown"]),
});

const templates = {
  another: "did:web:{agent}.partner.example.invalid",
  none: undefined,
  ours,
} as const;

const intentOf = (wake: typeof Mail.Type.wake) =>
  wake === "unknown" ? {} : { wakeReason: wake, woke: wake === "to" };

const copy = (
  minutes: number,
  other: Partial<typeof Mail.Type> = {}
): typeof Mail.Type => ({
  delegated: false,
  minutes,
  state: "delivered",
  wake: "cc",
  ...other,
});

const setting = Effect.fn("Test.setting")(function* setting(
  template: string | undefined
) {
  const sample = yield* sealed();
  const storage = yield* testStore;

  const docs = yield* documents(
    sample.keys.sender.publicKey,
    sample.keys.recipient.publicKey
  );

  const policy: MailboxPolicy = {
    didTemplate: template,
    operators: [],
    resolvers: [],
    staticDocuments: [],
  };

  const service = (layer = storage.layer) =>
    MailboxHandlers.pipe(
      Effect.provide(
        mailboxHandlers(policy).pipe(
          Layer.provide(unleasedSender),
          Layer.provide(layer),
          Layer.provide(staticResolver(docs)),
          Layer.provide(Layer.succeed(Caller, { did: senderDid }))
        )
      )
    );

  const envelope = yield* Schema.encodeEffect(Defs.EncryptedEnvelope)(
    sample.envelope
  );

  const now = yield* Clock.currentTimeMillis;

  const ago = (minutes: number) =>
    DateTime.formatIso(DateTime.makeUnsafe(now - minutes * minute));

  const store = (index: number, mail: typeof Mail.Type) => {
    const messageId = `3mxcx45mn7s${"abcdefgh"[index]}a`;

    const receipt = {
      message: { messageId, senderDid },
      recipientDid,
      recordedAt: ago(mail.minutes),
      seq: index + 1,
      state: "accepted",
      ...intentOf(mail.wake),
      ...(mail.delegated ? { delegatedTo: "crew/helper" } : undefined),
    };

    storage.sql.exec(
      "INSERT INTO messages (sender,tid,value) VALUES (?,?,?)",
      senderDid,
      messageId,
      JSON.stringify({
        admission: receipt,
        canonicalBytes: "",
        current: { ...receipt, recordedAt: ago(0), state: mail.state },
        envelope,
      })
    );
  };

  const lastRead = (minutes: number | undefined) => {
    storage.sql.exec("DELETE FROM metadata WHERE key='lastAckAt'");

    if (minutes !== undefined) {
      storage.sql.exec(
        "INSERT INTO metadata (key,value) VALUES ('lastAckAt',?)",
        ago(minutes)
      );
    }
  };

  return { ago, envelope: sample.envelope, lastRead, service, storage, store };
});

it.effect.prop(
  "only our own names learn that quiet mail has waited unread for over two hours, and only for a quiet copy",
  [Inputs],
  ([{ lastRead, mails, template, wake }]) =>
    Effect.gen(function* figures() {
      yield* TestClock.adjust("30 days");
      const rig = yield* setting(templates[template]);

      for (const [index, mail] of mails.entries()) {
        rig.store(index, mail);
      }

      rig.lastRead(lastRead);
      const handlers = yield* rig.service();

      const sent = yield* handlers.send({
        envelope: rig.envelope,
        ...intentOf(wake),
      });

      const waiting = mails.filter(
        (mail) =>
          !mail.delegated &&
          lastRead !== undefined &&
          mail.minutes < lastRead &&
          ["accepted", "queued", "delivered"].includes(mail.state) &&
          ["cc", "quiet"].includes(mail.wake)
      );

      const told =
        template === "ours" &&
        ["cc", "quiet"].includes(wake) &&
        lastRead !== undefined &&
        waiting.some(({ minutes }) => minutes > 120);

      expect({
        lastAckAt: sent.lastAckAt,
        quietWaiting: sent.quietWaiting,
      }).toEqual(
        told
          ? { lastAckAt: rig.ago(lastRead), quietWaiting: waiting.length }
          : { lastAckAt: undefined, quietWaiting: undefined }
      );
      expect(sent.receipt.state).toBe("accepted");
      expect(yield* handlers.send({ envelope: rig.envelope })).toEqual({
        receipt: sent.receipt,
      });
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 300 } }
);

const checkParentIssuer = (template: string, name: string) => {
  const parentDid = nameDid("did:web:{agent}.rats.example", name);
  const suffix = "/pi";

  const overlaps =
    name.endsWith(suffix) &&
    Schema.is(AgentName)(name.slice(0, -suffix.length));

  expect(isNameDid(template, parentDid)).toBe(overlaps);
};

const issuerTemplate = "did:web:{agent}.pi.rats.example";

it.each(["h-z-z0/pi", "0/pi"])(
  "the parent issuer's %s needs a valid standalone name before /pi",
  (name) => {
    checkParentIssuer(issuerTemplate, name);
  }
);

it.prop(
  "an identity is ours only if our issuer could have made it from a name",
  [AgentName],
  ([name]) => {
    const template = issuerTemplate;
    const did = nameDid(template, name);

    expect(isNameDid(template, did)).toBe(true);

    checkParentIssuer(template, name);

    for (const guest of [
      nameDid("did:web:{agent}.ratking.dev", name),
      nameDid("did:web:{agent}.pi.rats.example.partner.example", name),
      nameDid("did:web:{agent}.x.y.pi.rats.example", name),
      `${did}xx`,
      `${did}:guest`,
      did.replace("did:web:", "did:web:partner.example:"),
      template.replace("{agent}", ""),
      template,
    ]) {
      expect(isNameDid(template, guest)).toBe(false);
    }
  }
);

it.effect("a failed look at the reader never fails the send", () =>
  Effect.gen(function* lookupFails() {
    yield* TestClock.adjust("30 days");
    const rig = yield* setting(ours);
    rig.store(0, copy(200));
    rig.lastRead(210);
    rig.storage.sql.exec(
      "UPDATE metadata SET value='not a time' WHERE key='lastAckAt'"
    );
    const store = yield* MailboxStore.pipe(Effect.provide(rig.storage.layer));
    let admitted = false;

    const handlers = yield* rig.service(
      Layer.succeed(MailboxStore, {
        ...store,
        readTransaction: (operation) =>
          admitted
            ? Effect.die(new Error("fake storage failure"))
            : store.readTransaction(operation),
        transaction: (operation) =>
          store.transaction(operation).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                admitted = true;
              })
            )
          ),
      })
    );

    const input = yield* Schema.decodeUnknownEffect(Schema.toType(Send.Input))({
      envelope: rig.envelope,
      ...intentOf("cc"),
    });

    const sent = yield* handlers.send(input);
    expect(Object.keys(sent)).toEqual(["receipt"]);
    expect(sent.receipt.state).toBe("accepted");
  }).pipe(Effect.scoped)
);

it.effect("a long backlog is counted up to 1,000", () =>
  Effect.gen(function* capped() {
    yield* TestClock.adjust("30 days");
    const rig = yield* setting(ours);
    rig.store(0, copy(200));
    rig.storage.sql.exec(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<1500) INSERT INTO messages (sender,tid,value) SELECT sender,'copy'||i,value FROM messages, n"
    );
    rig.lastRead(210);
    const handlers = yield* rig.service();

    const sent = yield* handlers.send({
      envelope: rig.envelope,
      ...intentOf("cc"),
    });

    expect(sent.quietWaiting).toBe(1000);
  }).pipe(Effect.scoped)
);

const day = 24 * 60;

it.effect.each([
  { mails: [], name: "nothing waiting", waiting: undefined },
  {
    mails: [copy(10 * day, { state: "accepted" })],
    name: "an old message it could not open, or that a hosted agent skipped",
    waiting: undefined,
  },
  {
    mails: [copy(10 * day)],
    name: "an old message it was given and never settled",
    waiting: undefined,
  },
  {
    mails: [copy(170, { delegated: true })],
    name: "a message that went to its delegate",
    waiting: undefined,
  },
  {
    mails: [copy(170, { wake: "to" }), copy(170, { wake: "data" })],
    name: "a message that woke it and a data record",
    waiting: undefined,
  },
  {
    mails: [copy(170, { state: "acked" }), copy(170, { state: "expired" })],
    name: "a message it has read and one that expired",
    waiting: undefined,
  },
  { mails: [copy(10)], name: "a new message", waiting: undefined },
  {
    mails: [copy(170), copy(10)],
    name: "a message from 170 minutes ago and a new one",
    waiting: 2,
  },
])(
  "a reader that read everything three hours ago, with $name: $waiting waiting",
  ({ mails, waiting }) =>
    Effect.gen(function* caughtUp() {
      yield* TestClock.adjust("30 days");
      const rig = yield* setting(ours);

      for (const [index, mail] of mails.entries()) {
        rig.store(index, mail);
      }

      rig.lastRead(180);
      const handlers = yield* rig.service();

      const sent = yield* handlers.send({
        envelope: rig.envelope,
        ...intentOf("cc"),
      });

      expect(sent.quietWaiting).toBe(waiting);
      expect(sent.lastAckAt).toBe(
        waiting === undefined ? undefined : rig.ago(180)
      );
    }).pipe(Effect.scoped)
);

it.effect.each([
  { told: true, wake: "quiet" },
  { told: true, wake: "cc" },
  { told: false, wake: "to" },
  { told: false, wake: "data" },
  { told: false, wake: "unknown" },
] as const)(
  "a sender whose message is $wake learns that the reader is behind: $told",
  ({ told, wake }) =>
    Effect.gen(function* whoIsTold() {
      yield* TestClock.adjust("30 days");
      const rig = yield* setting(ours);
      rig.store(0, copy(170));
      rig.lastRead(180);
      const handlers = yield* rig.service();

      const sent = yield* handlers.send({
        envelope: rig.envelope,
        ...intentOf(wake),
      });

      expect(sent.quietWaiting).toBe(told ? 1 : undefined);
    }).pipe(Effect.scoped)
);
