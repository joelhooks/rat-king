import { canonical, equalBytes, plaintext } from "@rat-king/envelope/canonical";
import * as Defs from "@rat-king/lexicon/defs";
import { Clock, Effect, Option, Schema } from "effect";

import {
  CountersignRefusal,
  approvalMillis,
  // oxlint-disable-next-line anti-slop-effect/no-service-constructor-imports -- Pure challenge construction, not a service constructor.
  makeChallenge,
  pairedAuthority,
  phoneAgreementKey,
  verifyCountersign,
} from "./countersign.ts";
import type {
  Challenge,
  CountersignAuthority,
  CountersignEvidence,
  ReadAdmission,
} from "./countersign.ts";
import type { Ledger } from "./ledger.ts";
import type { PendingAskValue } from "./pending-ask.ts";

export const proofEntry = "t3-door.countersign";

export const SensitivitySchema = Schema.Literals([
  "customer-data",
  "no-customer-data",
]);

export type Sensitivity = typeof SensitivitySchema.Type;

export const ProofSchema = Schema.Struct({
  action: Schema.String,
  ask: Schema.Struct({ envelopeJson: Schema.String, receivedAt: Schema.Int }),
  entryId: Schema.String,
  messageId: Schema.String,
  reply: Schema.Struct({ envelopeJson: Schema.String, receivedAt: Schema.Int }),
  sessionId: Schema.String,
  sha256: Schema.String,
  threadId: Schema.String,
  version: Schema.Literal(1),
});

export type Proof = typeof ProofSchema.Type;

export interface ApprovalMail {
  readonly authority: Effect.Effect<CountersignAuthority, CountersignRefusal>;
  readonly prepare: (
    challenge: Challenge,
    sensitivity: Sensitivity,
    authority: CountersignAuthority
  ) => Effect.Effect<PendingAskValue, CountersignRefusal>;
  readonly read: ReadAdmission;
  readonly send: (
    envelope: Defs.EncryptedEnvelopeValue
  ) => Effect.Effect<void, CountersignRefusal>;
}

export interface ProofJournal {
  readonly append: (proof: Proof) => void;
  readonly list: () => readonly unknown[];
}

const evidenceEnvelope = Schema.fromJsonString(Defs.EncryptedEnvelope);

const encodeProof = Schema.encodeSync(Schema.fromJsonString(ProofSchema));

const keyOfProof = Schema.decodeUnknownOption(
  Schema.Struct({ messageId: Schema.String })
);

const decodeProof = Schema.decodeUnknownOption(ProofSchema, {
  onExcessProperty: "error",
});

const store = <A>(work: () => A) =>
  Effect.try({
    catch: () => new CountersignRefusal({ reason: "storage" }),
    try: work,
  });

const deny = (reason: CountersignRefusal["reason"]) =>
  new CountersignRefusal({ reason });

export const approval = (
  ledger: Ledger["countersign"],
  sessionId: string,
  mail: ApprovalMail,
  journal: ProofJournal
) => {
  const proofFor = (messageId: string) => {
    const target = ledger.target(messageId);
    const evidence = ledger.evidenceFor(messageId);

    if (target === undefined || evidence === undefined) {
      return null;
    }

    const { action, sha256, threadId } = evidence.challenge;

    const proof: Proof = {
      action,
      ask: evidence.ask,
      entryId: target.entryId,
      messageId,
      reply: evidence.reply,
      sessionId,
      sha256,
      threadId,
      version: 1,
    };

    return { evidence, proof, target };
  };

  const findProofs = (messageId: string) =>
    journal
      .list()
      .filter((candidate) =>
        Option.exists(
          keyOfProof(candidate),
          (key) => key.messageId === messageId
        )
      );

  return {
    reconcile: () =>
      store(() => {
        for (const messageId of ledger.accepted()) {
          const candidate = proofFor(messageId);

          if (candidate !== null && findProofs(messageId).length === 0) {
            journal.append(candidate.proof);
          }
        }
      }),
    reply: Effect.fn("T3Door.approvalReply")(function* reply(
      askId: string,
      replyId: string,
      senderDid: string
    ) {
      const pending = yield* store(() => ledger.pendingBy("ask", askId));

      if (pending === undefined) {
        return yield* deny("ask");
      }

      const authority = yield* mail.authority;
      const { challenge, envelope, witness } = pending;
      const recipientDid = authority.desk.id;

      if (
        senderDid !== authority.phoneDid ||
        envelope.aad.senderDid !== recipientDid ||
        envelope.aad.recipientDid !== senderDid
      ) {
        return yield* deny("sender");
      }

      const ask = yield* mail.read({
        messageId: askId,
        recipientDid: senderDid,
        senderDid: recipientDid,
      });

      const admitted = yield* Schema.decodeEffect(evidenceEnvelope)(
        ask.envelopeJson
      ).pipe(Effect.mapError(() => deny("admission")));

      if (!equalBytes(canonical(admitted), canonical(envelope))) {
        return yield* deny("admission");
      }

      const answer = yield* mail.read({
        messageId: replyId,
        recipientDid,
        senderDid,
      });

      const evidence: CountersignEvidence =
        witness === undefined
          ? { ask, challenge, reply: answer }
          : { ask, challenge, reply: answer, witness };

      return yield* ledger.accept(
        challenge.messageId,
        evidence,
        authority,
        mail.read
      );
    }),
    start: Effect.fn("T3Door.startApproval")(function* start(
      messageId: string,
      action: string,
      sensitivity: Sensitivity
    ) {
      const target = yield* store(() => ledger.target(messageId));
      const now = yield* Clock.currentTimeMillis;

      if (target === undefined) {
        return yield* deny("message");
      }

      if ((yield* store(() => ledger.evidenceFor(messageId))) !== undefined) {
        return yield* deny("replayed");
      }

      const authority = yield* mail.authority;

      if (!pairedAuthority(authority)) {
        return yield* deny("authority");
      }

      const proposed = yield* makeChallenge(target.message, action, now);
      const customer = sensitivity === "customer-data";
      const stored = yield* store(() => ledger.pendingBy("message", messageId));

      const candidate =
        stored ?? (yield* mail.prepare(proposed, sensitivity, authority));

      const { envelope, challenge, witness } = candidate;

      if (
        challenge.action !== action ||
        challenge.threadId !== proposed.threadId ||
        challenge.messageId !== messageId ||
        challenge.sha256 !== proposed.sha256 ||
        now >= challenge.issuedAt + approvalMillis ||
        (stored === undefined && proposed.issuedAt !== challenge.issuedAt)
      ) {
        return yield* deny("ask");
      }

      if (
        customer !== (witness !== undefined) ||
        customer === plaintext(envelope) ||
        envelope.aad.senderDid !== authority.desk.id ||
        envelope.aad.recipientDid !== authority.phoneDid
      ) {
        return yield* deny("authority");
      }

      if (stored === undefined) {
        yield* ledger.reserve(candidate);
      } else if (customer) {
        yield* phoneAgreementKey(authority, envelope.aad.recipientKeyId);
      }

      yield* mail.send(envelope);

      return envelope.aad.messageId;
    }),
    use: Effect.fn("T3Door.useApproval")(function* use(
      messageId: string,
      action: string,
      entryId: string,
      binding?: Pick<Proof, "sessionId" | "sha256" | "threadId">
    ) {
      const candidate = yield* store(() => proofFor(messageId));
      const [entry, ...others] = yield* store(() => findProofs(messageId));
      const proof = decodeProof(entry);

      if (
        candidate === null ||
        Option.isNone(proof) ||
        others.length !== 0 ||
        candidate.proof.entryId !== entryId ||
        candidate.proof.action !== action ||
        (binding !== undefined &&
          (candidate.proof.sessionId !== binding.sessionId ||
            candidate.proof.sha256 !== binding.sha256 ||
            candidate.proof.threadId !== binding.threadId)) ||
        encodeProof(candidate.proof) !== encodeProof(proof.value)
      ) {
        return yield* deny("message");
      }

      const authority = yield* mail.authority;

      const verified = yield* verifyCountersign(
        candidate.target.message,
        candidate.evidence,
        authority,
        mail.read
      );

      const consumed = yield* ledger.claimUse(messageId, verified.evidence);

      if (!consumed) {
        return yield* deny("replayed");
      }

      return candidate.proof;
    }),
  };
};
