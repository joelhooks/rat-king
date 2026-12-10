// @effect-diagnostics nodeBuiltinImport:off -- The door stores the decision and replay fence in its native SQLite ledger.
import type { DatabaseSync } from "node:sqlite";

import { base64url } from "@rat-king/mailbox-client/auth";
import { Effect, Result, Schema } from "effect";

import { encodeAdmittedEnvelope } from "./admission-client.ts";
import { Id } from "./contract.ts";
import type { Inbound } from "./contract.ts";
import {
  CountersignEvidenceSchema,
  CountersignRefusal,
  bindsMessage,
  verifyCountersign,
} from "./countersign.ts";
import type {
  CountersignAuthority,
  CountersignEvidence,
  ReadAdmission,
} from "./countersign.ts";
import { hashMessage } from "./host.ts";
import { PendingAsk } from "./pending-ask.ts";
import type { PendingAskValue } from "./pending-ask.ts";

const askJson = Schema.fromJsonString(PendingAsk);

const decodeAsk = Schema.decodeUnknownSync(askJson);

const encodeAsk = Schema.encodeSync(askJson);

const evidenceJson = Schema.fromJsonString(CountersignEvidenceSchema);

const decodeEvidence = Schema.decodeUnknownSync(evidenceJson);

const encodeEvidence = Schema.encodeSync(evidenceJson);

const persist = <A>(work: () => A) =>
  Effect.try({
    catch: () => new CountersignRefusal({ reason: "storage" }),
    try: work,
  });

export const countersignLedger = (
  db: DatabaseSync,
  original: (id: string) => Inbound | undefined,
  transaction: <A>(work: () => A) => A
) => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS countersign (
      message_id TEXT PRIMARY KEY,
      signer_did TEXT NOT NULL,
      reply_id TEXT NOT NULL,
      evidence TEXT NOT NULL,
      UNIQUE(signer_did, reply_id)
    );
    CREATE TABLE IF NOT EXISTS countersign_ask (
      message_id TEXT PRIMARY KEY,
      ask_id TEXT NOT NULL UNIQUE,
      seed_hash TEXT UNIQUE,
      pending TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS countersign_use (message_id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS countersign_refusal (
      message_id TEXT PRIMARY KEY,
      reason TEXT NOT NULL
    );
  `);

  const target = (id: string) => {
    const message = original(id);

    const entryId = db
      .prepare("SELECT ack FROM inbox WHERE id = ?")
      .get(id)?.ack;

    return message === undefined || !Schema.is(Id)(entryId)
      ? undefined
      : { entryId, message };
  };

  const pendingBy = (key: "ask" | "message", id: string) => {
    const statement =
      key === "ask"
        ? "SELECT pending FROM countersign_ask WHERE ask_id = ?"
        : "SELECT pending FROM countersign_ask WHERE message_id = ?";

    const row = db.prepare(statement).get(id);

    return row === undefined ? undefined : decodeAsk(row.pending);
  };

  const reserve = (pending: PendingAskValue) =>
    persist(() =>
      transaction(() => {
        const id = pending.challenge.messageId;
        const stored = target(id);

        if (
          stored === undefined ||
          !bindsMessage(pending.challenge, stored.message)
        ) {
          return Result.fail("message" as const);
        }

        const seedHash =
          pending.witness === undefined
            ? null
            : hashMessage(base64url(pending.witness.seed));

        const result = db
          .prepare(`
      INSERT INTO countersign_ask (message_id, ask_id, seed_hash, pending)
      VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING
    `)
          .run(
            id,
            pending.envelope.aad.messageId,
            seedHash,
            encodeAsk(pending)
          );

        return result.changes === 0 || result.changes === 0n
          ? Result.fail("replayed" as const)
          : Result.succeed(pending);
      })
    ).pipe(
      Effect.flatMap((result) =>
        Result.isFailure(result)
          ? new CountersignRefusal({ reason: result.failure })
          : Effect.succeed(result.success)
      )
    );

  const accept = Effect.fn("T3Door.acceptCountersign")(
    function* accept(
      messageId: string,
      evidence: CountersignEvidence,
      authority: CountersignAuthority,
      readAdmission: ReadAdmission
    ) {
      const message = yield* persist(() => original(messageId));

      if (message === undefined) {
        return yield* new CountersignRefusal({ reason: "message" });
      }

      const verified = yield* verifyCountersign(
        message,
        evidence,
        authority,
        readAdmission
      );

      const { countersign } = verified;

      const decision = yield* persist(() =>
        transaction(() => {
          const current = original(messageId);

          const ack = db
            .prepare("SELECT ack FROM inbox WHERE id = ?")
            .get(messageId)?.ack;

          if (
            current === undefined ||
            !Schema.is(Id)(ack) ||
            !bindsMessage(verified.evidence.challenge, current)
          ) {
            return Result.fail("message" as const);
          }

          const { witness } = verified.evidence;

          if (witness !== undefined) {
            const pending = pendingBy("message", messageId);

            if (
              pending === undefined ||
              encodeAsk(pending) !==
                encodeAsk({
                  challenge: verified.evidence.challenge,
                  envelope: pending.envelope,
                  witness,
                }) ||
              encodeAdmittedEnvelope(pending.envelope) !==
                verified.evidence.ask.envelopeJson
            ) {
              return Result.fail("ask" as const);
            }
          }

          const result = db
            .prepare(`
        INSERT INTO countersign(message_id, signer_did, reply_id, evidence)
        VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING
      `)
            .run(
              messageId,
              countersign.did,
              countersign.replyId,
              encodeEvidence(verified.evidence)
            );

          return result.changes === 0 || result.changes === 0n
            ? Result.fail("replayed" as const)
            : Result.succeed({
                challenge: verified.evidence.challenge,
                countersign,
                entryId: ack,
                verified: true as const,
              });
        })
      );

      return Result.isFailure(decision)
        ? yield* new CountersignRefusal({ reason: decision.failure })
        : decision.success;
    },
    (effect, messageId) =>
      effect.pipe(
        Effect.tapError(({ reason }) =>
          persist(() =>
            db
              .prepare(`
      INSERT INTO countersign_refusal(message_id, reason) VALUES (?, ?)
      ON CONFLICT(message_id) DO UPDATE SET reason = excluded.reason
    `)
              .run(messageId, reason)
          ).pipe(Effect.ignore)
        )
      )
  );

  const evidenceFor = (id: string) => {
    const row = db
      .prepare("SELECT evidence FROM countersign WHERE message_id = ?")
      .get(id);

    return row === undefined ? undefined : decodeEvidence(row.evidence);
  };

  const accepted = () =>
    db
      .prepare("SELECT message_id FROM countersign ORDER BY message_id")
      .all()
      .map((row) => Schema.decodeUnknownSync(Id)(row.message_id));

  const claimUse = (id: string, evidence: CountersignEvidence) =>
    persist(() =>
      transaction(() => {
        const row = db
          .prepare("SELECT evidence FROM countersign WHERE message_id = ?")
          .get(id);

        if (row?.evidence !== encodeEvidence(evidence)) {
          return false;
        }

        return (
          Number(
            db
              .prepare("INSERT OR IGNORE INTO countersign_use VALUES (?)")
              .run(id).changes
          ) === 1
        );
      })
    );

  return {
    accept,
    accepted,
    claimUse,
    evidenceFor,
    pendingBy,
    reserve,
    target,
  };
};
