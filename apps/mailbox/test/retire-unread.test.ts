import { it } from "@effect/vitest";
import * as Defs from "@rat-king/lexicon/defs";
import * as Retire from "@rat-king/lexicon/identity.retireName";
import { Arbitrary, Effect, Fiber, Layer, Option, Schema } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";

import {
  recipientDid,
  sealed,
} from "../../../packages/envelope/test/helpers.ts";
import { failure } from "../src/failure.ts";
import { issuerStore } from "../src/issuer-store.ts";
import {
  DocumentRegistry,
  issuerHandlers,
  issuerRoute,
  NamedCell,
} from "../src/issuer.ts";
import { Caller } from "../src/mailbox.ts";
import { MailboxStore } from "../src/store.ts";
import type { Message } from "../src/store.ts";
import { tid } from "../src/tid.ts";
import { leftUnread, listWaiting } from "../src/waiting.ts";
import { testStore, testStoreFor } from "./helpers.ts";
import { did, iso } from "./mailbox-rule-inputs.ts";

const operator = "did:web:operator.invalid";

const NOW = 1_800_000_000_000;

const LISTED_AT = NOW - 60_000;

const Letter = Schema.Struct({
  delegated: Schema.Literals(["no", "passed", "pending"]),
  excepted: Schema.Boolean,
  expires: Schema.Literals(["never", "before", "between", "after"]),
  sender: Schema.Int.check(Schema.isBetween({ maximum: 26, minimum: 1 })),
  state: Schema.Literals([
    "accepted",
    "queued",
    "delivered",
    "acked",
    "expired",
    "failed",
  ]),
});

type LetterValue = typeof Letter.Type;

const plain: LetterValue = {
  delegated: "no",
  excepted: false,
  expires: "never",
  sender: 1,
  state: "accepted",
};

const expiry = {
  after: iso(NOW + 1),
  before: iso(LISTED_AT - 1),
  between: iso(NOW),
  never: undefined,
};

const letterAt = (
  envelope: Defs.EncryptedEnvelopeValue,
  letter: LetterValue,
  seq: number
) => {
  const message = {
    messageId: tid(NOW + seq, 0),
    senderDid: did(letter.sender),
  };

  const expiresAt = expiry[letter.expires];

  const receipt = Schema.decodeUnknownSync(Defs.Receipt)({
    message,
    recipientDid,
    seq,
    state: letter.state,
    ...(letter.delegated === "no" ? undefined : { delegatedTo: "alpha/desk" }),
  });

  const row: Message = {
    admission: receipt,
    canonicalBytes: "fixture",
    current: receipt,
    envelope: Schema.decodeUnknownSync(Schema.toType(Defs.EncryptedEnvelope))({
      ...envelope,
      aad: {
        ...envelope.aad,
        ...message,
        ...(expiresAt === undefined ? undefined : { expiresAt }),
      },
    }),
  };

  return letter.delegated === "pending"
    ? {
        ...row,
        delegationPending: {
          copyId: tid(NOW + seq, 1),
          delegateDid: did(99),
          delegateName: "alpha/delegate",
          desk: "alpha/desk",
        },
      }
    : row;
};

const countLeft = MailboxStore.use((store) =>
  store.readTransaction((tx) => leftUnread(tx, NOW))
);

it.effect.prop(
  "what a name leaves unread is every letter a new reader would still find open, taken or listed before or not, less those a delegate already has, with the busiest twenty senders first",
  {
    letters: Schema.Array(Letter).check(Schema.isMaxLength(60)),
    listed: Schema.Int.check(Schema.isBetween({ maximum: 60, minimum: 0 })),
    spread: Schema.Boolean,
  },
  ({ letters, listed, spread }) =>
    Effect.gen(function* compareCounts() {
      const { envelope } = yield* sealed();
      const storage = yield* testStore;
      yield* TestClock.setTime(NOW);

      yield* Effect.gen(function* compare() {
        const store = yield* MailboxStore;

        const crowd = Array.from({ length: spread ? 26 : 0 }, (_, index) => ({
          ...plain,
          excepted: true,
          sender: index + 1,
        }));

        const rows = [...letters, ...crowd].map((letter, index) => ({
          letter,
          message: letterAt(envelope, letter, index + 1),
        }));

        yield* store.transaction((tx) => {
          for (const { message } of rows) {
            tx.append({
              $type: "sh.mschf.ratking.defs#messageEvent",
              envelope: message.envelope,
              receipt: message.admission,
              seq: message.admission.seq,
            });
            tx.put(message);
          }

          tx.setListing({
            exceptions: rows.flatMap(({ letter }, index) =>
              letter.excepted ? [index + 1] : []
            ),
            listedAt: LISTED_AT,
            throughSeq: Math.min(listed, rows.length),
          });
        });

        const { recipientDid: owner } = letterAt(envelope, plain, 1).admission;

        const page = yield* listWaiting(
          { limit: 100, recipientDid: owner },
          recipientDid
        );

        const open = new Set(page.messages.map((row) => row.admissionSeq));

        const waiting = rows.filter(
          ({ letter }, index) =>
            open.has(index + 1) && letter.delegated !== "passed"
        );

        const left = yield* countLeft;
        expect(left?.count).toBe(waiting.length);

        const writers = Array.from({ length: 26 }, (_, index) => ({
          count: waiting.filter(({ letter }) => letter.sender === index + 1)
            .length,
          did: did(index + 1),
        }))
          .filter((entry) => entry.count > 0)
          .toSorted((a, b) => b.count - a.count || (a.did < b.did ? -1 : 1));

        expect(left?.from).toEqual(writers.slice(0, 20));
      }).pipe(Effect.provide(storage.layer));
    }).pipe(Effect.scoped)
);

it.effect.prop(
  "ten thousand letters are counted, one more is not",
  [Schema.Boolean],
  ([over]) =>
    Effect.gen(function* bound() {
      const { envelope } = yield* sealed();
      const storage = yield* testStore;

      yield* MailboxStore.use((store) =>
        store.transaction((tx) => {
          tx.put(letterAt(envelope, plain, 1));
        })
      ).pipe(Effect.provide(storage.layer));

      storage.sql.exec(
        "WITH RECURSIVE more(n) AS (SELECT 2 UNION ALL SELECT n + 1 FROM more WHERE n < ?) INSERT INTO messages (sender,tid,value) SELECT sender, 'copy-' || n, value FROM messages, more",
        over ? 10_001 : 10_000
      );

      const left = yield* countLeft.pipe(Effect.provide(storage.layer));
      expect(left?.count).toBe(over ? undefined : 10_000);
    }).pipe(Effect.scoped),
  { arbitrary: { runs: 4 } }
);

const Trouble = Schema.Literals(["refused", "silent", "uncounted", "nonsense"]);

const troubled = {
  nonsense: Effect.succeed({ count: -1, from: [] }),
  refused: Effect.fail(failure("MailboxUnavailable", 503)),
  silent: Effect.never,
  uncounted: Effect.succeed(null),
};

it.effect.prop(
  "a name is retired when its letters can't be counted, and the answer leaves the count out instead of saying none",
  [Arbitrary.schema(Trouble)],
  ([trouble]) =>
    Effect.gen(function* retireUncounted() {
      const didTemplate = "did:web:{agent}.pi.example.invalid";
      const storage = yield* testStoreFor("did:web:issuer.example.invalid");
      const retired: string[] = [];

      const answer = yield* issuerRoute({
        input: { name: "proj/row" },
        method: "POST",
        nsid: Retire.Method.nsid,
        params: undefined,
      }).pipe(
        Effect.provide(
          issuerHandlers({
            config: Option.some({ didTemplate, reserved: [] }),
            operators: [operator],
            staticDids: new Set(),
          }).pipe(
            Layer.provide(issuerStore(storage.sql)),
            Layer.provide(Layer.mock(DocumentRegistry, {})),
            Layer.provide(Layer.succeed(Caller, { did: operator })),
            Layer.provide(
              Layer.mock(NamedCell, {
                leftUnread: () => troubled[trouble],
                presence: () => Effect.succeed({ exists: true }),
                retire: (target) =>
                  Effect.sync(() => {
                    retired.push(target);

                    return 1;
                  }),
              })
            )
          )
        ),
        Effect.forkChild
      );

      yield* TestClock.adjust("3 seconds");

      const { body, status } = yield* Fiber.join(answer);

      const output = yield* Schema.decodeEffect(
        Schema.fromJsonString(Retire.Output)
      )(body);

      expect([status, output.name, retired]).toEqual([
        200,
        "proj/row",
        ["did:web:proj.row.pi.example.invalid"],
      ]);
      expect(output).not.toHaveProperty("unread");
    }).pipe(Effect.scoped)
);
