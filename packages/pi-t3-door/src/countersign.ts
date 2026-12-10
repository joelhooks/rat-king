import { EnvelopeFailure, openPlaintext } from "@rat-king/envelope";
import * as Defs from "@rat-king/lexicon/defs";
import {
  DidResolver,
  Document,
  staticResolver,
} from "@rat-king/mailbox-client/auth";
import { PayloadJson } from "@rat-king/mailbox-client/payload";
import { DateTime, Effect, Option, Schema } from "effect";

import { Id } from "./contract.ts";
import type { Inbound } from "./contract.ts";
import { hashMessage } from "./host.ts";

export const approvalMillis = 15 * 60 * 1000;

const Timestamp = Schema.Int.check(
  Schema.isBetween({
    maximum: 8_640_000_000_000_000 - approvalMillis,
    minimum: 0,
  })
);

export const ApprovalAction = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(280),
  Schema.isPattern(/^(?!\s)(?!.*[\p{Cc}\p{Cf}\u2028\u2029]).*\S$/u)
);

const ChallengeSchema = Schema.Struct({
  action: ApprovalAction,
  issuedAt: Timestamp,
  messageId: Id,
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u)),
  threadId: Id,
});

export type Challenge = typeof ChallengeSchema.Type;

const AdmissionSchema = Schema.Struct({
  envelopeJson: Schema.String,
  receivedAt: Timestamp,
});

export type Admission = typeof AdmissionSchema.Type;

export type ReadAdmission = (ref: {
  readonly senderDid: string;
  readonly recipientDid: string;
  readonly messageId: string;
}) => Effect.Effect<Admission, CountersignRefusal>;

export const CountersignEvidenceSchema = Schema.Struct({
  ask: AdmissionSchema,
  challenge: ChallengeSchema,
  reply: AdmissionSchema,
});

export type CountersignEvidence = typeof CountersignEvidenceSchema.Type;

const CountersignAuthoritySchema = Schema.Struct({
  desk: Document,
  phone: Document,
  phoneDid: Defs.Aad.schema.fields.senderDid,
  phonePin: Document,
});

export type CountersignAuthority = typeof CountersignAuthoritySchema.Type;

const Rejection = Schema.Literals([
  "admission",
  "authority",
  "malformed",
  "message",
  "ask",
  "sender",
  "signature",
  "reply-to",
  "expired",
  "not-yes",
  "replayed",
  "storage",
]);

export class CountersignRefusal extends Schema.TaggedError<
  CountersignRefusal,
  { readonly brand: unique symbol }
>()("CountersignRefusal", {
  reason: Rejection,
}) {}

const refused = (reason: typeof Rejection.Type) =>
  new CountersignRefusal({ reason });

const validUtf8 = (text: string): boolean => !/[\uD800-\uDFFF]/u.test(text);

const isoTime = (time: number): string =>
  DateTime.formatIso(DateTime.makeUnsafe(time));

export const bindsMessage = (challenge: Challenge, message: Inbound): boolean =>
  challenge.messageId === message.id &&
  challenge.threadId === message.threadId &&
  validUtf8(message.text) &&
  challenge.sha256 === hashMessage(message.text);

export const makeChallenge = Effect.fn("T3Door.makeChallenge")(
  function* makeChallenge(message: Inbound, action: string, issuedAt: number) {
    if (!validUtf8(message.text)) {
      return yield* refused("message");
    }

    return yield* Schema.decodeEffect(ChallengeSchema)({
      action,
      issuedAt,
      messageId: message.id,
      sha256: hashMessage(message.text),
      threadId: message.threadId,
    }).pipe(Effect.mapError(() => refused("malformed")));
  }
);

export const askText = (challenge: Challenge): string =>
  [
    challenge.action,
    "",
    "Reply to this message with exactly: yes",
    `Expires: ${isoTime(challenge.issuedAt + approvalMillis)}`,
    `T3 message: ${challenge.messageId}`,
    `T3 thread: ${challenge.threadId}`,
    `SHA-256: ${challenge.sha256}`,
  ].join("\n");

const envelopeFromJson = Schema.fromJsonString(Defs.EncryptedEnvelope);

const signedBody = Effect.fn("T3Door.signedBody")(function* signedBody(
  envelope: Defs.EncryptedEnvelopeValue
) {
  const resolver = yield* DidResolver;

  const payload = yield* openPlaintext(envelope, (did, keyId) =>
    resolver
      .resolve(did, keyId, "authentication")
      .pipe(
        Effect.mapError(
          () => new EnvelopeFailure({ reason: "Unauthorized signing key" })
        )
      )
  ).pipe(Effect.mapError(() => refused("signature")));

  const text = yield* Effect.try({
    catch: () => refused("malformed"),
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        payload.body
      ),
  });

  return { replyTo: payload.replyTo, text };
});

const pinnedSigningKey = (document: typeof Document.Type) => {
  const [id] = document.authentication;

  const methods = document.verificationMethod.filter(
    (method) => method.id === id
  );

  const method = methods.length === 1 ? methods[0] : undefined;

  return document.authentication.length === 1 &&
    id?.startsWith(`${document.id}#`) === true &&
    method?.controller === document.id
    ? JSON.stringify(method)
    : undefined;
};

const decodeMail = Schema.decodeUnknownOption(PayloadJson);

const explicitYes = (text: string): boolean =>
  text === "yes" ||
  Option.exists(
    decodeMail(text),
    ({ body, kind }) =>
      body === "yes" &&
      (kind === undefined || kind === "reply" || kind === "message")
  );

const liveWindow = (evidence: CountersignEvidence): boolean => {
  const { ask, challenge, reply } = evidence;

  return (
    challenge.issuedAt <= ask.receivedAt &&
    ask.receivedAt <= reply.receivedAt &&
    reply.receivedAt < challenge.issuedAt + approvalMillis
  );
};

const verifyAsk = Effect.fn("T3Door.verifyAsk")(function* verifyAsk(
  ask: Defs.EncryptedEnvelopeValue,
  challenge: Challenge
) {
  const { text, replyTo } = yield* signedBody(ask);

  const matches =
    replyTo === undefined &&
    Option.exists(
      decodeMail(text),
      (mail) =>
        mail.kind === "ask" &&
        mail.summary === challenge.action &&
        mail.body === askText(challenge)
    );

  return yield* matches ? Effect.void : refused("ask");
});

const readback = Effect.fn("T3Door.verifyAdmission")(function* readback(
  readAdmission: ReadAdmission,
  envelope: Defs.EncryptedEnvelopeValue,
  captured: Admission
) {
  const { senderDid, recipientDid, messageId } = envelope.aad;
  const admitted = yield* readAdmission({ messageId, recipientDid, senderDid });

  const matches =
    admitted.envelopeJson === captured.envelopeJson &&
    admitted.receivedAt === captured.receivedAt;

  return yield* matches ? Effect.void : refused("admission");
});

export const verifyCountersign = Effect.fn("T3Door.verifyCountersign")(
  function* verifyCountersign(
    message: Inbound,
    raw: CountersignEvidence,
    authority: CountersignAuthority,
    readAdmission: ReadAdmission
  ) {
    const evidence = yield* Schema.decodeEffect(CountersignEvidenceSchema)(
      raw
    ).pipe(Effect.mapError(() => refused("malformed")));

    const { desk, phone, phoneDid, phonePin } = yield* Schema.decodeEffect(
      CountersignAuthoritySchema
    )(authority).pipe(Effect.mapError(() => refused("authority")));

    const key = pinnedSigningKey(phone);

    if (
      phone.id !== phoneDid ||
      phonePin.id !== phoneDid ||
      desk.id === phoneDid ||
      key === undefined ||
      key !== pinnedSigningKey(phonePin)
    ) {
      return yield* refused("authority");
    }

    if (!bindsMessage(evidence.challenge, message)) {
      return yield* refused("message");
    }

    if (!liveWindow(evidence)) {
      return yield* refused("expired");
    }

    const [ask, reply] = yield* Effect.all([
      Schema.decodeEffect(envelopeFromJson)(evidence.ask.envelopeJson),
      Schema.decodeEffect(envelopeFromJson)(evidence.reply.envelopeJson),
    ]).pipe(Effect.mapError(() => refused("malformed")));

    if (ask.aad.senderDid !== desk.id || ask.aad.recipientDid !== phoneDid) {
      return yield* refused("ask");
    }

    if (
      reply.aad.senderDid !== phoneDid ||
      reply.aad.recipientDid !== desk.id
    ) {
      return yield* refused("sender");
    }

    yield* readback(readAdmission, ask, evidence.ask);
    yield* readback(readAdmission, reply, evidence.reply);
    yield* verifyAsk(ask, evidence.challenge).pipe(
      Effect.provide(staticResolver([desk]))
    );

    const { replyTo, text } = yield* signedBody(reply).pipe(
      Effect.provide(staticResolver([phone]))
    );

    if (
      replyTo?.senderDid !== desk.id ||
      replyTo.messageId !== ask.aad.messageId
    ) {
      return yield* refused("reply-to");
    }

    if (!explicitYes(text)) {
      return yield* refused("not-yes");
    }

    return {
      countersign: {
        at: isoTime(evidence.reply.receivedAt),
        did: phoneDid,
        replyId: reply.aad.messageId,
      },
      evidence,
    };
  }
);
