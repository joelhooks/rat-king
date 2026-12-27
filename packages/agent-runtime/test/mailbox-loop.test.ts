import { it } from "@effect/vitest";
import { EnvelopeFailure, seal } from "@rat-king/envelope";
import { Arbitrary, Clock, Effect, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  payload,
  recipientDid,
  senderDid,
  testKeys,
} from "../../envelope/test/helpers.ts";
import { HarnessFailure } from "../src/failure.ts";
import {
  AgentJournal,
  AgentKeys,
  AgentMailbox,
  drainLimit,
  drainMailbox,
  lookupRetryMillis,
} from "../src/mailbox-loop.ts";
import type { JournalValue } from "../src/mailbox-loop.ts";
import { AgentHarness, Settlement, SubmissionId } from "../src/port.ts";

const Poison = Schema.Literals(["invalid-body", "invalid-seal"]);

const ids = ["3m7x2ka4xv22a", "3m7x2ka4xv22b", "3m7x2ka4xv22c"];

it.effect.prop(
  "a bad envelope is terminally recorded and both adjacent inputs still get replies",
  [Arbitrary.schema(Poison)],
  ([poison]) =>
    Effect.gen(function* proof() {
      const keys = yield* testKeys();
      const journal = new Map<string, JournalValue>();
      const failures: string[] = [];
      const acknowledged: string[] = [];
      const submitted: string[] = [];
      const replies: string[] = [];

      const envelopes = yield* Effect.forEach(
        ids.map((id, index) => ({ id, index })),
        Effect.fnUntraced(function* envelope({ id, index }) {
          const input = payload(id);

          const sealed = yield* seal({
            payload: {
              ...input,
              body:
                index === 1 && poison === "invalid-body"
                  ? Uint8Array.of(255)
                  : new TextEncoder().encode(`input-${index}`),
            },
            recipientKey: keys.recipient.publicKey,
            recipientKeyId: `${recipientDid}#encryption`,
            signingKey: keys.sender.privateKey,
            signingKeyId: `${senderDid}#atproto`,
          });

          return index === 1 && poison === "invalid-seal"
            ? { ...sealed, ciphertext: Uint8Array.of(0) }
            : sealed;
        })
      );

      const [sample] = envelopes;

      if (!sample) {
        return yield* Effect.die("Missing sample");
      }

      const backlog = Array.from({ length: 1000 }, (_, i) => ({
        admittedAt: "2019-01-01T00:00:00Z",
        envelope: {
          ...sample,
          aad: payload(undefined, `did:web:old${i}.example`).aad,
        },
      }));

      const settled: number[] = [];
      yield* drainMailbox({
        wakeSince: Date.parse("2020-01-01T00:00:00Z"),
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(AgentJournal, {
              read: (id) => Effect.sync(() => journal.get(id)),
              replyId: () => Effect.succeed("3m7x2ka4xv22d"),
              write: (id, value) =>
                Effect.sync(() => {
                  journal.set(id, value);
                }),
            }),
            Layer.succeed(AgentKeys, {
              agreement: keys.recipient.privateKey,
              did: recipientDid,
              resolve: (_did, _keyId, purpose) =>
                Effect.succeed(
                  purpose === "authentication"
                    ? keys.sender.publicKey
                    : keys.recipient.publicKey
                ),
              signing: keys.sender.privateKey,
            }),
            Layer.succeed(AgentMailbox, {
              ack: (message) =>
                Effect.sync(() => {
                  acknowledged.push(message.messageId);
                }),
              fail: (message) =>
                Effect.sync(() => {
                  failures.push(message.messageId);
                }),
              inject: () => Effect.void,
              pending: () =>
                Effect.succeed([
                  ...backlog,
                  ...envelopes.map((envelope) => ({
                    admittedAt: "2026-01-01T00:00:00Z",
                    envelope,
                  })),
                ]),
              send: (envelope) =>
                Effect.sync(() => {
                  replies.push(envelope.aad.recipientDid);
                }),
            }),
            Layer.succeed(AgentHarness, {
              finishCompaction: () =>
                Effect.sync(() => {
                  settled.push(acknowledged.length + failures.length);
                }),
              reconcile: () => Effect.void,
              resume: () => Effect.void,
              submit: ({ content }) =>
                Effect.sync(() => {
                  submitted.push(content);

                  return SubmissionId.make(submitted.length);
                }),
              wait: (id) =>
                Effect.succeed(
                  Settlement.cases.Done.make({ answer: "reply", id })
                ),
            })
          )
        )
      );

      expect(settled).toEqual([3]);
      expect(submitted).toEqual(["input-0", "input-2"]);
      expect(replies).toEqual([senderDid, senderDid]);
      expect(acknowledged).toEqual([ids[0], ids[2]]);
      expect(failures).toEqual([ids[1]]);
      const outcomes = [...journal.values()].map((entry) => entry._tag);
      expect(outcomes.slice(0, 1000)).toEqual(
        Array.from({ length: 1000 }, () => "skipped")
      );
      expect(outcomes.slice(1000)).toEqual(["acked", "failed", "acked"]);

      return yield* Effect.void;
    }),
  { arbitrary: { runs: 8 } }
);

it.effect.prop(
  "a letter whose sender's key could not be looked up waits for a later drain while the others are answered, ten letters are tried in one drain, and each is answered once its key is found or failed once it is refused",
  [
    Schema.Array(Schema.Literal(true)).check(Schema.isMaxLength(3)),
    Schema.Literals(["found", "refused"]),
    Schema.Int.check(Schema.isBetween({ maximum: 14, minimum: 1 })),
    Schema.Boolean,
  ],
  ([outages, end, unknown, first]) =>
    Effect.gen(function* unansweredLookups() {
      const keys = yield* testKeys();
      const journal = new Map<string, JournalValue>();
      const failures: string[] = [];
      const acknowledged: string[] = [];
      const replies: string[] = [];
      const far = "did:web:far.example";

      const others = Array.from({ length: 2 }, () => senderDid);
      const strangers = Array.from({ length: unknown }, () => far);

      const letters = (
        first ? [...strangers, ...others] : [...others, ...strangers]
      ).map((sender, index) => ({
        id: `3m7x2ka4xv22${String.fromCodePoint(97 + index)}`,
        sender,
      }));

      let lookup: "found" | "refused" | "unanswered" = "unanswered";

      const envelopes = yield* Effect.all(
        letters.map(({ id, sender }) =>
          seal({
            payload: payload(id, sender),
            recipientKey: keys.recipient.publicKey,
            recipientKeyId: `${recipientDid}#encryption`,
            signingKey: keys.sender.privateKey,
            signingKeyId: `${sender}#atproto`,
          })
        )
      );

      const layer = Layer.mergeAll(
        Layer.succeed(AgentJournal, {
          read: (id) => Effect.sync(() => journal.get(id)),
          replyId: () => Effect.succeed("3m7x2ka4xv22d"),
          write: (id, value) =>
            Effect.sync(() => {
              journal.set(id, value);
            }),
        }),
        Layer.succeed(AgentKeys, {
          agreement: keys.recipient.privateKey,
          did: recipientDid,
          resolve: (did, _keyId, purpose) => {
            if (purpose === "keyAgreement") {
              return Effect.succeed(keys.recipient.publicKey);
            }

            if (did !== far || lookup === "found") {
              return Effect.succeed(keys.sender.publicKey);
            }

            return Effect.fail(
              lookup === "refused"
                ? new EnvelopeFailure({ reason: "Unauthorized" })
                : new HarnessFailure({
                    operation: "key.lookup",
                    reason: "Key directory unavailable",
                  })
            );
          },
          signing: keys.sender.privateKey,
        }),
        Layer.succeed(AgentMailbox, {
          ack: (message) =>
            Effect.sync(() => {
              acknowledged.push(message.messageId);
            }),
          fail: (message) =>
            Effect.sync(() => {
              failures.push(message.messageId);
            }),
          inject: () => Effect.void,
          pending: () =>
            Effect.succeed(
              envelopes
                .filter(
                  ({ aad }) =>
                    ![...acknowledged, ...failures].includes(aad.messageId)
                )
                .map((envelope) => ({
                  admittedAt: "2026-01-01T00:00:00Z",
                  envelope,
                }))
            ),
          send: (envelope) =>
            Effect.sync(() => {
              replies.push(envelope.aad.recipientDid);
            }),
        }),
        Layer.succeed(AgentHarness, {
          finishCompaction: () => Effect.void,
          reconcile: () => Effect.void,
          resume: () => Effect.void,
          submit: () => Effect.succeed(SubmissionId.make(1)),
          wait: (id) =>
            Effect.succeed(Settlement.cases.Done.make({ answer: "reply", id })),
        })
      );

      const drain = drainMailbox({
        wakeSince: Date.parse("2020-01-01T00:00:00Z"),
      }).pipe(Effect.provide(layer));

      const model = { answered: [""], failed: [""], waiting: letters };

      const step = Effect.fnUntraced(function* step() {
        const now = yield* Clock.currentTimeMillis;
        const tried = model.waiting.slice(0, drainLimit);
        const more = model.waiting.length > drainLimit;

        const held = tried.filter(
          ({ sender }) => sender === far && lookup === "unanswered"
        );

        for (const letter of tried.filter((one) => !held.includes(one))) {
          (letter.sender === far && lookup === "refused"
            ? model.failed
            : model.answered
          ).push(letter.id);
        }

        model.waiting = model.waiting.filter(
          (letter) => !tried.includes(letter) || held.includes(letter)
        );

        expect(yield* drain).toEqual({
          more,
          retryAt: held.length > 0 ? now + lookupRetryMillis : undefined,
        });
        expect(["", ...acknowledged]).toEqual(model.answered);
        expect(["", ...failures]).toEqual(model.failed);
        expect(replies).toHaveLength(acknowledged.length);
        yield* TestClock.adjust(lookupRetryMillis);
      });

      yield* Effect.forEach([true, ...outages], step);
      lookup = end;
      yield* Effect.forEach([1, 2], step);
      expect(model.waiting).toEqual([]);
    }),
  { arbitrary: { runs: 20 } }
);
