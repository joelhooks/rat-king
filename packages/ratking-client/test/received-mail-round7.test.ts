import { NodeServices } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { ReplyRef } from "@rat-king/mailbox-client/payload";
import { Effect, FileSystem, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import { RECEIVED_MAIL_TTL_MS, receivedMail } from "../src/received-mail.ts";
import type { ReceivedMail } from "../src/received-mail.ts";

const smallInt = Schema.Int.check(
  Schema.isBetween({ maximum: 16, minimum: 1 })
);

const mail = (id: string, body = "fixture"): ReceivedMail => ({
  encrypted: false,
  received: {
    body,
    cc: false,
    did: "fixture",
    from: "peer",
    id,
    kind: "message",
    label: Option.none(),
    replyTo: Option.none(),
    summary: Option.none(),
    verified: true,
  },
});

const maybe = <S extends Schema.Top>(field: S) => Schema.optionalKey(field);

const OpenRecord = Schema.Struct({
  cc: maybe(Schema.Boolean),
  encrypted: maybe(Schema.Literal(false)),
  expiresAt: maybe(Schema.String),
  reply: maybe(ReplyRef),
  sender: maybe(Schema.String),
  sharedId: maybe(Schema.Literal("note")),
  thread: maybe(Schema.String),
});

const withJournal = <A, E, R>(
  use: (
    state: string,
    journal: Effect.Success<ReturnType<typeof receivedMail>>
  ) => Effect.Effect<A, E, R>
) =>
  Effect.gen(function* journalFixture() {
    const fs = yield* FileSystem.FileSystem;
    const state = yield* fs.makeTempDirectoryScoped();
    const journal = yield* receivedMail(state, "tester");

    return yield* use(state, journal);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect.prop(
  "small rows still evict the oldest at the independent 64-message limit",
  [smallInt],
  ([extra]) =>
    withJournal((_state, journal) =>
      Effect.gen(function* boundedRows() {
        for (let index = 0; index < 64 + extra; index += 1) {
          yield* journal.save(mail(String(index)));
        }

        expect(yield* journal.find(String(extra - 1))).toEqual(Option.none());
        expect(yield* journal.find(String(extra))).toEqual(
          Option.some(mail(String(extra)))
        );
      })
    ),
  { arbitrary: { runs: 5 } }
);

it.effect.prop(
  "an open record comes back from the journal with every field the reader gave it, and nothing its own text claims about its sender",
  [OpenRecord, Schema.Option(Schema.String), Schema.Boolean, Schema.Boolean],
  ([fields, replyTo, verified, alarm]) =>
    withJournal((state, journal) =>
      Effect.gen(function* keepRecord() {
        const received = {
          did: "fixture",
          from: "peer",
          id: "note",
          record: {
            $type: "com.example.note",
            alarmCrashDid: "did:web:boss.example.invalid",
            did: "did:web:boss.example.invalid",
            from: "boss",
            sender: "boss",
            text: "kept",
            verified: true,
          },
          replyTo,
          verified,
          ...fields,
        };

        const alarmCrashDid = "did:web:watch.example.invalid";

        const watched = { ...received, alarmCrashDid };

        yield* journal.save({
          encrypted: false,
          received: alarm ? watched : received,
        });

        const reopened = yield* receivedMail(state, "tester");
        expect(yield* reopened.find("note")).toEqual(
          Option.some({ encrypted: false, received })
        );
      })
    ),
  { arbitrary: { runs: 60 } }
);

it.effect.prop(
  "pruning an expired corrupt sibling cannot delete a different reader's file or an unrecognized suffix",
  [smallInt],
  ([skew]) =>
    withJournal((state, journal) =>
      Effect.gen(function* isolatedPrune() {
        const fs = yield* FileSystem.FileSystem;
        yield* journal.save(mail("hello"));
        const dir = `${state}/received-mail`;
        const qualified = `${dir}/tester.json.corrupt-0`;

        const unrelated = [
          `${dir}/other.json.corrupt-0`,
          `${dir}/tester.json.corrupt-0-local`,
        ];

        for (const file of [qualified, ...unrelated]) {
          yield* fs.writeFileString(file, "{");
        }

        yield* TestClock.adjust(RECEIVED_MAIL_TTL_MS + skew);
        yield* journal.find("hello");
        expect(yield* fs.exists(qualified)).toBe(false);

        for (const file of unrelated) {
          expect(yield* fs.readFileString(file)).toBe("{");
        }
      })
    ),
  { arbitrary: { runs: 5 } }
);

it.effect.prop(
  "settling one receipt leaves unrelated signed plaintext intact",
  [
    Schema.String,
    Schema.Literals(["acked", "delegated", "expired", "settled"]),
  ],
  ([body, outcome]) =>
    withJournal((_state, journal) =>
      Effect.gen(function* settleReceipt() {
        const settled = mail("selected", body);
        const untouched = mail("other", body);
        yield* journal.save(settled);
        yield* journal.save(untouched);
        yield* journal.markOutcome(settled.received, outcome);
        expect(yield* journal.find(settled.received.id)).toEqual(
          Option.some({
            ...settled,
            ackOutcome: outcome,
            acked: outcome === "acked",
          })
        );
        expect(yield* journal.find(untouched.received.id)).toEqual(
          Option.some(untouched)
        );
      })
    ),
  { arbitrary: { runs: 12 } }
);

it.effect.prop(
  "saving the same ID refreshes its age and replaces the old body across reopen",
  [smallInt],
  ([skew]) =>
    withJournal((state, journal) =>
      Effect.gen(function* refreshReceipt() {
        const original = mail("stable");
        const replacement = mail("stable", "corrected");
        yield* journal.save(original);
        yield* TestClock.adjust(skew);
        yield* journal.save(replacement);
        yield* TestClock.adjust(RECEIVED_MAIL_TTL_MS - skew);
        const reopened = yield* receivedMail(state, "tester");
        expect(yield* reopened.find(original.received.id)).toEqual(
          Option.some(replacement)
        );
      })
    ),
  { arbitrary: { runs: 5 } }
);

it.effect.prop(
  "staging reopens a previously acked receipt without discarding its body",
  [Schema.String],
  ([body]) =>
    withJournal((_state, journal) =>
      Effect.gen(function* stagedReceipt() {
        const entry = { ...mail("pending", body), acked: true };
        yield* journal.stage(entry);
        expect(yield* journal.find(entry.received.id)).toEqual(
          Option.some({ ...entry, acked: false })
        );
      })
    ),
  { arbitrary: { runs: 8 } }
);
