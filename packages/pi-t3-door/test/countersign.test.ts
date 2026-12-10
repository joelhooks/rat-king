import { NodeFileSystem } from "@effect/platform-node";
import { it } from "@effect/vitest";
import { seal } from "@rat-king/envelope";
import { plaintextSuite } from "@rat-king/envelope/canonical";
import { cryptoOperation } from "@rat-king/envelope/webcrypto";
import * as Defs from "@rat-king/lexicon/defs";
import { Document } from "@rat-king/mailbox-client/auth";
import {
  Arbitrary,
  DateTime,
  Effect,
  FileSystem,
  Result,
  Schema,
} from "effect";
import { expect } from "vitest";

import type { Inbound } from "../src/contract.ts";
import {
  CountersignRefusal,
  approvalMillis,
  askText,
  makeChallenge,
  verifyCountersign,
} from "../src/countersign.ts";
import type {
  Admission,
  CountersignAuthority,
  CountersignEvidence,
  ReadAdmission,
} from "../src/countersign.ts";
import { openLedger } from "../src/ledger.ts";

const now = 1_800_000_000_000;

const action = "Send the sample newsletter to 10 test subscribers";

const askId = "3aaaaaaaaaaaa";

const replyId = "3aaaaaaaaaaab";

const deskDid = "did:web:desk.example.invalid";

const phoneDid = "did:web:phone.example.invalid";

const otherDid = "did:web:other.example.invalid";

const messageOf = (text: string): Inbound => ({
  createdAt: "2027-01-15T08:00:00.000Z",
  id: "t3-message",
  kind: "root",
  runId: "t3-run",
  text: ` ${text}\r\n🐀 `,
  threadId: "t3-thread",
});

const generate = Effect.fn("Test.syntheticSigner")(function* generate(
  did: string
) {
  const algorithm: EcKeyGenParams = { name: "ECDSA", namedCurve: "P-256" };

  const key = yield* cryptoOperation(
    crypto.subtle.generateKey.bind(crypto.subtle, algorithm, true, [
      "sign",
      "verify",
    ])
  ).pipe(
    Effect.flatMap(
      Schema.decodeUnknownEffect(
        Schema.Struct({
          privateKey: Schema.instanceOf(CryptoKey),
          publicKey: Schema.instanceOf(CryptoKey),
        })
      )
    )
  );

  const jwk = yield* cryptoOperation(
    crypto.subtle.exportKey.bind(crypto.subtle, "jwk", key.publicKey)
  );

  const id = `${did}#atproto`;

  const document = yield* Schema.decodeUnknownEffect(Document)({
    authentication: [id],
    id: did,
    keyAgreement: [],
    verificationMethod: [{ controller: did, id, publicKeyJwk: jwk }],
  });

  return { document, key: key.privateKey };
});

interface EnvelopeInput {
  readonly body: string;
  readonly id: string;
  readonly receivedAt: number;
  readonly recipient: string;
  readonly replyTo?: { readonly id: string; readonly sender: string };
  readonly sender: string;
  readonly signer: CryptoKey;
}

const mail = Effect.fn("Test.syntheticAdmission")(function* mail(
  input: EnvelopeInput
) {
  const recipientKeyId = `${input.recipient}#encryption`;

  const inputPayload = {
    aad: {
      messageId: input.id,
      recipientDid: input.recipient,
      recipientKeyId,
      senderDid: input.sender,
    },
    body: new TextEncoder().encode(input.body),
    suite: plaintextSuite,
    version: 1,
  };

  if (input.replyTo !== undefined) {
    Object.assign(inputPayload, {
      replyTo: { messageId: input.replyTo.id, senderDid: input.replyTo.sender },
    });
  }

  const payload = yield* Schema.decodeUnknownEffect(
    Schema.toType(Defs.SigningPayload)
  )(inputPayload);

  const envelope = yield* seal({
    payload,
    recipientKeyId,
    signingKey: input.signer,
    signingKeyId: `${input.sender}#atproto`,
  });

  const envelopeJson = yield* Schema.encodeEffect(
    Schema.fromJsonString(Defs.EncryptedEnvelope)
  )(envelope);

  return { envelopeJson, receivedAt: input.receivedAt } satisfies Admission;
});

const faults = Schema.Literals([
  "sender",
  "signature",
  "reply-to",
  "expired",
  "message",
  "not-yes",
  "action",
  "admission",
  "rotated-key",
  "message-id",
  "ask-window",
  "substitute-ask",
]);

type Fault = typeof faults.Type;

const specimen = Effect.fn("Test.syntheticCountersign")(function* specimen(
  message: Inbound,
  fault?: Fault
) {
  const [desk, phone, other] = yield* Effect.all([
    generate(deskDid),
    generate(phoneDid),
    generate(otherDid),
  ]);

  const challenge = yield* makeChallenge(message, action, now);

  const ask = yield* mail({
    body: JSON.stringify({
      body: askText(challenge),
      from: "desk",
      kind: "ask",
      summary: action,
    }),
    id: askId,
    receivedAt: fault === "ask-window" ? now - 1 : now + 1,
    recipient: phoneDid,
    sender: deskDid,
    signer: desk.key,
  });

  const reply = yield* mail({
    body: JSON.stringify({
      body: fault === "not-yes" ? "yes, but wait" : "yes",
      from: "phone",
      summary: "yes",
    }),
    id: replyId,
    receivedAt: fault === "expired" ? now + approvalMillis : now + 2,
    recipient: deskDid,
    replyTo: {
      id: fault === "reply-to" ? "3aaaaaaaaaaac" : askId,
      sender: deskDid,
    },
    sender: fault === "sender" ? otherDid : phoneDid,
    signer: fault === "sender" || fault === "signature" ? other.key : phone.key,
  });

  const authority: CountersignAuthority = {
    desk: desk.document,
    phone:
      fault === "rotated-key"
        ? {
            ...phone.document,
            verificationMethod: other.document.verificationMethod.map(
              ({ publicKeyJwk }) => ({
                controller: phoneDid,
                id: `${phoneDid}#atproto`,
                publicKeyJwk,
              })
            ),
          }
        : phone.document,
    phoneDid: yield* Schema.decodeEffect(Defs.Aad.schema.fields.senderDid)(
      phoneDid
    ),
    phonePin: phone.document,
  };

  const substitute = { ...challenge, action: "Send a different newsletter" };

  const evidence: CountersignEvidence = {
    ask:
      fault === "substitute-ask"
        ? yield* mail({
            body: JSON.stringify({
              body: askText(substitute),
              from: "desk",
              kind: "ask",
              summary: substitute.action,
            }),
            id: askId,
            receivedAt: ask.receivedAt,
            recipient: phoneDid,
            sender: deskDid,
            signer: desk.key,
          })
        : ask,
    challenge:
      fault === "action" || fault === "substitute-ask" ? substitute : challenge,
    reply: fault === "admission" ? { ...reply, receivedAt: now + 3 } : reply,
  };

  const readAdmission: ReadAdmission = ({ messageId }) => {
    if (messageId === askId) {
      return Effect.succeed(ask);
    }

    if (messageId === replyId) {
      return Effect.succeed(reply);
    }

    return Effect.fail(new CountersignRefusal({ reason: "admission" }));
  };

  return { authority, evidence, readAdmission };
});

const utf8Text = Schema.String.check(
  Schema.makeFilter((value) => !/[\uD800-\uDFFF]/u.test(value))
);

it.effect.prop(
  "rejects each independent failure against synthetic signed mail",
  [Arbitrary.schema(utf8Text)],
  ([text]) =>
    Effect.gen(function* rejectSpecimen() {
      const message = messageOf(text);

      for (const fault of faults.literals) {
        const { authority, evidence, readAdmission } = yield* specimen(
          message,
          fault
        );

        let current = message;

        if (fault === "message") {
          current = { ...message, text: `${message.text}\n` };
        } else if (fault === "message-id") {
          current = { ...message, id: "another-message" };
        }

        const refused = yield* Effect.flip(
          verifyCountersign(current, evidence, authority, readAdmission)
        );

        const reason: Partial<Record<Fault, string>> = {
          action: "ask",
          "ask-window": "expired",
          "message-id": "message",
          "rotated-key": "authority",
          "substitute-ask": "admission",
        };

        expect(refused.reason, fault).toBe(reason[fault] ?? fault);
      }
    }),
  { arbitrary: { runs: 10 } }
);

it.effect.prop(
  "durably binds an admitted yes to its acknowledged T3 turn and consumes it once",
  [Arbitrary.schema(utf8Text)],
  ([text]) =>
    Effect.gen(function* consumeOne() {
      const original = messageOf(text);
      const fs = yield* FileSystem.FileSystem;

      const stateDir = yield* fs.makeTempDirectoryScoped({
        prefix: "door-countersign-",
      });

      const config = {
        piSessionId: "pi-session",
        stateDir,
        threadId: original.threadId,
      };

      const { authority, evidence, readAdmission } = yield* specimen(original);

      const open = Effect.acquireRelease(
        Effect.sync(() => openLedger(config)),
        (ledger) => Effect.sync(ledger.close)
      );

      yield* Effect.scoped(
        Effect.gen(function* raceTwo() {
          const ledger = yield* open;
          ledger.queue(original);

          const decide = ledger.countersign.accept(
            original.id,
            evidence,
            authority,
            readAdmission
          );

          expect((yield* Effect.flip(decide)).reason).toBe("message");
          expect(ledger.countersign.evidenceFor(original.id)).toBeUndefined();
          ledger.acknowledge(original.id, "pi-user-entry");
          expect(ledger.countersign.evidenceFor(original.id)).toBeUndefined();

          const choices = yield* Effect.all(
            [Effect.result(decide), Effect.result(decide)],
            { concurrency: 2 }
          );

          expect(choices.find(Result.isSuccess)?.success).toStrictEqual({
            challenge: evidence.challenge,
            countersign: {
              at: DateTime.formatIso(DateTime.makeUnsafe(now + 2)),
              did: phoneDid,
              replyId,
            },
            entryId: "pi-user-entry",
            verified: true,
          });

          expect(choices.find(Result.isFailure)?.failure.reason).toBe(
            "replayed"
          );
        })
      );
      const reopened = yield* open;
      const saved = reopened.countersign.evidenceFor(original.id);
      expect(saved).toStrictEqual(evidence);

      if (saved === undefined) {
        throw new Error("Missing durable verification evidence");
      }

      const reread = yield* verifyCountersign(
        original,
        saved,
        authority,
        readAdmission
      );

      expect(reread.countersign.replyId).toBe(replyId);

      const second = { ...original, id: "second-t3-message" };
      const reused = yield* specimen(second);

      reopened.queue(second);
      reopened.acknowledge(second.id, "second-pi-entry");
      expect(
        (yield* Effect.flip(
          reopened.countersign.accept(
            second.id,
            reused.evidence,
            reused.authority,
            reused.readAdmission
          )
        )).reason
      ).toBe("replayed");
      expect(
        (yield* Effect.flip(
          reopened.countersign.accept(
            original.id,
            evidence,
            authority,
            readAdmission
          )
        )).reason
      ).toBe("replayed");
    }).pipe(Effect.provide(NodeFileSystem.layer)),
  { arbitrary: { runs: 10 } }
);
