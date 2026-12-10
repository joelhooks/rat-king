import { EnvelopeFailure, openPlaintext } from "@rat-king/envelope";
import * as Defs from "@rat-king/lexicon/defs";
import {
  DidResolver,
  Document,
  staticResolver,
} from "@rat-king/mailbox-client/auth";
import { DateTime, Effect, Schema } from "effect";

import { explicitYes, matchesAsk } from "./consent-payload.ts";
import { Id, InboundSchema } from "./contract.ts";
import type { Inbound } from "./contract.ts";
import { hashMessage, matchesMessageHash } from "./host.ts";

export const approvalMillis = 15 * 60 * 1000;

export const askClockSkewMillis = 5000;

const Timestamp = Schema.Int.check(
  Schema.isBetween({
    maximum: 8_640_000_000_000_000 - approvalMillis,
    minimum: 0,
  })
);

export const ApprovalAction = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(48),
  Schema.isPattern(/^(?! )(?!.* {2})(?!.* $)/u),
  Schema.isPattern(/^(?!.*(?! )\p{Z})/su),
  Schema.isPattern(
    /^[^\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800\uFFFC]+$/u
  )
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
  matchesMessageHash(message.text, challenge.sha256);

export const makeChallenge = Effect.fn("T3Door.makeChallenge")(
  function* makeChallenge(input: Inbound, action: string, issuedAt: number) {
    const message = yield* Schema.decodeEffect(InboundSchema)(input).pipe(
      Effect.mapError(() => refused("message"))
    );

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

const pinnedSigningKey = (document: typeof Document.Type, phoneDid: string) => {
  const [id] = document.authentication;

  const methods = document.verificationMethod.filter(
    (method) => method.id === id
  );

  const method = methods.length === 1 ? methods[0] : undefined;

  return document.id === phoneDid &&
    document.authentication.length === 1 &&
    id?.startsWith(`${phoneDid}#`) === true &&
    method?.controller === phoneDid
    ? method
    : undefined;
};

const sameSigningKey = (
  registered: typeof Document.Type,
  pinned: typeof Document.Type,
  phoneDid: string
): boolean => {
  const a = pinnedSigningKey(registered, phoneDid);
  const b = pinnedSigningKey(pinned, phoneDid);

  return (
    a !== undefined &&
    b !== undefined &&
    a.id === b.id &&
    a.publicKeyJwk.x === b.publicKeyJwk.x &&
    a.publicKeyJwk.y === b.publicKeyJwk.y
  );
};

const liveWindow = (evidence: CountersignEvidence): boolean => {
  const { ask, challenge, reply } = evidence;

  return (
    challenge.issuedAt - askClockSkewMillis <= ask.receivedAt &&
    ask.receivedAt <= reply.receivedAt &&
    reply.receivedAt <
      Math.min(challenge.issuedAt, ask.receivedAt) + approvalMillis
  );
};

const verifyAsk = Effect.fn("T3Door.verifyAsk")(function* verifyAsk(
  ask: Defs.EncryptedEnvelopeValue,
  challenge: Challenge
) {
  const { text, replyTo } = yield* signedBody(ask);

  const matches =
    replyTo === undefined &&
    matchesAsk(text, askText(challenge), challenge.action);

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
    input: Inbound,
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

    if (desk.id === phoneDid || !sameSigningKey(phone, phonePin, phoneDid)) {
      return yield* refused("authority");
    }

    const message = yield* Schema.decodeEffect(InboundSchema)(input).pipe(
      Effect.mapError(() => refused("message"))
    );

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
