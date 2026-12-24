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
  askClockSkewMillis,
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

const action = "Send the sample newsletter to 10 test readers";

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
  "pin-key-id",
  "pin-key-x",
  "pin-key-y",
  "message-id",
  "ask-window",
  "substitute-ask",
  "ask-signature",
  "ask-reply-to",
  "ask-kind",
  "ask-summary",
  "ask-extra",
  "ask-sender",
  "ask-recipient",
  "reply-recipient",
  "reply-to-sender",
  "reply-to-missing",
  "thread",
  "surrogate",
  "invalid-inbound",
  "reply-before-ask",
  "expired-from-admission",
  "ask-duplicate-key",
  "reply-duplicate-key",
  "reply-kind-ask",
  "reply-kind-data",
  "reply-summary",
  "reply-extra",
  "wrong-phone-document",
  "wrong-pin-document",
  "shared-did",
  "multiple-authentication",
  "duplicate-method",
  "wrong-controller",
  "key-id-namespace",
  "agent-thread",
]);

type Fault = typeof faults.Type;

type DocumentValue = typeof Document.Type;

const badDocument = (
  doc: DocumentValue,
  fault: Fault | undefined
): DocumentValue => {
  if (fault === "multiple-authentication") {
    return {
      ...doc,
      authentication: [...doc.authentication, `${doc.id}#second`],
    };
  }

  if (fault === "duplicate-method") {
    return {
      ...doc,
      verificationMethod: [
        ...doc.verificationMethod,
        ...doc.verificationMethod,
      ],
    };
  }

  if (fault === "wrong-controller") {
    return {
      ...doc,
      verificationMethod: doc.verificationMethod.map((method) => ({
        ...method,
        controller: otherDid,
      })),
    };
  }

  if (fault === "key-id-namespace") {
    const id = `${otherDid}#atproto`;

    return {
      ...doc,
      authentication: [id],
      verificationMethod: doc.verificationMethod.map((method) => ({
        ...method,
        id,
      })),
    };
  }

  return doc;
};

const admittedUnder = (input: EnvelopeInput) => ({
  messageId: input.id,
  recipientDid: input.recipient,
  senderDid: input.sender,
});

const fixtureReply = (fault: Fault | undefined) => {
  const body = fault === "not-yes" ? "yes, but wait" : "yes";
  const summary = fault === "reply-summary" ? "No" : "yes";

  if (fault === "reply-kind-ask") {
    return JSON.stringify({ body, from: "phone", kind: "ask", summary });
  }

  if (fault === "reply-kind-data") {
    return JSON.stringify({ body, from: "phone", kind: "data", summary });
  }

  if (fault === "reply-duplicate-key") {
    return '{"body":"yes","body":"yes","from":"phone","summary":"yes"}';
  }

  if (fault === "reply-extra") {
    return JSON.stringify({
      annotation: "unrelated fixture data",
      body,
      from: "phone",
      summary,
    });
  }

  return JSON.stringify({ body, from: "phone", summary });
};

const pinDocument = (
  doc: DocumentValue,
  other: DocumentValue,
  fault: Fault | undefined
): DocumentValue => {
  if (fault === "pin-key-id") {
    const id = `${doc.id}#second`;

    return {
      ...doc,
      authentication: [id],
      verificationMethod: doc.verificationMethod.map((method) => ({
        ...method,
        id,
      })),
    };
  }

  if (fault === "pin-key-x" || fault === "pin-key-y") {
    const axis = fault === "pin-key-x" ? "x" : "y";
    const [key] = other.verificationMethod;

    if (key === undefined) {
      throw new Error("No synthetic signing key");
    }

    return {
      ...doc,
      verificationMethod: doc.verificationMethod.map((method) => ({
        ...method,
        publicKeyJwk: {
          ...method.publicKeyJwk,
          [axis]: key.publicKeyJwk[axis],
        },
      })),
    };
  }

  return doc;
};

type Signer = Effect.Success<ReturnType<typeof generate>>;

const askFixture = (
  body: string,
  desk: Signer,
  other: Signer,
  skew: number,
  fault?: Fault
): EnvelopeInput => {
  const draft = {
    body,
    from: "desk",
    kind: fault === "ask-kind" ? "message" : "ask",
    summary: fault === "ask-summary" ? "Review a draft" : action,
  };

  if (fault === "ask-extra") {
    Object.assign(draft, { annotation: "unrelated fixture data" });
  }

  let receivedAt = now + 1 - skew;

  if (fault === "ask-window") {
    receivedAt = now - askClockSkewMillis - 1;
  } else if (fault === "expired-from-admission") {
    receivedAt = now - 1;
  }

  const encoded = JSON.stringify(draft);

  const input = {
    body:
      fault === "ask-duplicate-key"
        ? encoded.replace('"from":"desk"', '"from":"desk","from":"desk"')
        : encoded,
    id: askId,
    receivedAt,
    recipient: fault === "ask-recipient" ? otherDid : phoneDid,
    sender: fault === "ask-sender" ? otherDid : desk.document.id,
    signer: fault === "ask-signature" ? other.key : desk.key,
  };

  if (fault === "ask-reply-to") {
    Object.assign(input, {
      replyTo: { id: "3aaaaaaaaaaac", sender: phoneDid },
    });
  }

  return input;
};

const replyFixture = (
  body: string,
  desk: Signer,
  phone: Signer,
  other: Signer,
  fault?: Fault
): EnvelopeInput => {
  let receivedAt = now + 2;

  if (fault === "expired") {
    receivedAt = now + approvalMillis;
  } else if (fault === "reply-before-ask") {
    receivedAt = now;
  } else if (fault === "expired-from-admission") {
    receivedAt = now + approvalMillis - 1;
  }

  const input = {
    body,
    id: replyId,
    receivedAt,
    recipient: fault === "reply-recipient" ? otherDid : desk.document.id,
    sender: fault === "sender" ? otherDid : phoneDid,
    signer: fault === "sender" || fault === "signature" ? other.key : phone.key,
  };

  if (fault !== "reply-to-missing") {
    Object.assign(input, {
      replyTo: {
        id: fault === "reply-to" ? "3aaaaaaaaaaac" : askId,
        sender: fault === "reply-to-sender" ? otherDid : desk.document.id,
      },
    });
  }

  return input;
};

const specimen = Effect.fn("Test.syntheticCountersign")(function* specimen(
  message: Inbound,
  fault?: Fault,
  rawReply?: string,
  skew?: number
) {
  const [desk, phone, other] = yield* Effect.all([
    generate(deskDid),
    generate(phoneDid),
    generate(otherDid),
  ]);

  const challenge = yield* makeChallenge(message, action, now);
  const deskFixture = fault === "shared-did" ? phone : desk;

  const askInput = askFixture(
    askText(challenge),
    deskFixture,
    other,
    skew ?? 0,
    fault
  );

  const replyInput = replyFixture(
    rawReply ?? fixtureReply(fault),
    deskFixture,
    phone,
    other,
    fault
  );

  const [ask, reply] = yield* Effect.all([mail(askInput), mail(replyInput)]);

  let registered = badDocument(phone.document, fault);
  let pinned = pinDocument(registered, other.document, fault);

  if (fault === "rotated-key") {
    registered = {
      ...phone.document,
      verificationMethod: other.document.verificationMethod.map(
        ({ publicKeyJwk }) => ({
          controller: phoneDid,
          id: `${phoneDid}#atproto`,
          publicKeyJwk,
        })
      ),
    };
  } else if (fault === "wrong-phone-document") {
    registered = { ...registered, id: otherDid };
  } else if (fault === "wrong-pin-document") {
    pinned = { ...pinned, id: otherDid };
  }

  const authority: CountersignAuthority = {
    desk: deskFixture.document,
    phone: registered,
    phoneDid: yield* Schema.decodeEffect(Defs.Aad.schema.fields.senderDid)(
      phoneDid
    ),
    phonePin: pinned,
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

  const admitted = new Map([
    [askId, { admission: ask, ref: admittedUnder(askInput) }],
    [replyId, { admission: reply, ref: admittedUnder(replyInput) }],
  ]);

  const readAdmission: ReadAdmission = (ref) => {
    const entry = admitted.get(ref.messageId);

    if (entry === undefined) {
      return Effect.fail(new CountersignRefusal({ reason: "admission" }));
    }

    expect(ref).toEqual(entry.ref);

    return Effect.succeed(entry.admission);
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
      const message = messageOf(`${text}\uFFFD`);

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
        } else if (fault === "thread") {
          current = { ...message, threadId: "another-thread" };
        } else if (fault === "surrogate") {
          current = messageOf(`${text}\uD800`);
        } else if (fault === "invalid-inbound") {
          current = { ...message, runId: "invalid run id" };
        } else if (fault === "agent-thread") {
          current = { ...message, senderThreadId: "mcp:sender-thread" };
        }

        const refused = yield* Effect.flip(
          verifyCountersign(current, evidence, authority, readAdmission)
        );

        const reason: Partial<Record<Fault, string>> = {
          action: "ask",
          "agent-thread": "message",
          "ask-duplicate-key": "ask",
          "ask-extra": "ask",
          "ask-kind": "ask",
          "ask-recipient": "ask",
          "ask-reply-to": "ask",
          "ask-sender": "ask",
          "ask-signature": "signature",
          "ask-summary": "ask",
          "ask-window": "expired",
          "duplicate-method": "authority",
          "expired-from-admission": "expired",
          "invalid-inbound": "message",
          "key-id-namespace": "authority",
          "message-id": "message",
          "multiple-authentication": "authority",
          "pin-key-id": "authority",
          "pin-key-x": "authority",
          "pin-key-y": "authority",
          "reply-before-ask": "expired",
          "reply-duplicate-key": "not-yes",
          "reply-extra": "not-yes",
          "reply-kind-ask": "not-yes",
          "reply-kind-data": "not-yes",
          "reply-recipient": "sender",
          "reply-summary": "not-yes",
          "reply-to-missing": "reply-to",
          "reply-to-sender": "reply-to",
          "rotated-key": "authority",
          "shared-did": "authority",
          "substitute-ask": "admission",
          surrogate: "message",
          thread: "message",
          "wrong-controller": "authority",
          "wrong-phone-document": "authority",
          "wrong-pin-document": "authority",
        };

        expect(refused.reason, fault).toBe(reason[fault] ?? fault);
      }
    }),
  { arbitrary: { runs: 6 } }
);

it.effect.prop(
  "an agent-thread message cannot open an approval challenge",
  [Arbitrary.schema(utf8Text)],
  ([text]) =>
    Effect.gen(function* refuseAgentChallenge() {
      const refusal = yield* Effect.flip(
        makeChallenge(
          { ...messageOf(text), senderThreadId: "mcp:sender-thread" },
          action,
          now
        )
      );

      expect(refusal.reason).toBe("message");
    })
);

it.effect.prop(
  "explicit yes includes the unmodified phone's text and canonical JSON within bounded ask skew",
  [Arbitrary.schema(utf8Text)],
  ([text]) =>
    Effect.gen(function* exactPhoneConsent() {
      const message = messageOf(text);

      const yes = ["yes", '{"body":"yes","from":"phone","summary":"yes"}'];

      for (const body of yes) {
        const { authority, evidence, readAdmission } = yield* specimen(
          message,
          undefined,
          body,
          askClockSkewMillis + 1
        );

        const verified = yield* verifyCountersign(
          message,
          evidence,
          authority,
          readAdmission
        );

        expect(verified.countersign.replyId).toBe(replyId);
      }
    }),
  { arbitrary: { runs: 6 } }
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
  { arbitrary: { runs: 10 }, timeout: 20_000 }
);
