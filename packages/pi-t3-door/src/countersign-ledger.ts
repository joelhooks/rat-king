// @effect-diagnostics nodeBuiltinImport:off -- The door stores the decision and replay fence in its native SQLite ledger.
import type { DatabaseSync } from "node:sqlite";

import { Effect, Result, Schema } from "effect";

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

const decodeEvidence = Schema.decodeUnknownSync(
  Schema.fromJsonString(CountersignEvidenceSchema)
);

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
    CREATE TABLE IF NOT EXISTS countersign_refusal (
      message_id TEXT PRIMARY KEY,
      reason TEXT NOT NULL
    );
  `);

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

          const result = db
            .prepare(`
        INSERT INTO countersign(message_id, signer_did, reply_id, evidence)
        VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING
      `)
            .run(
              messageId,
              countersign.did,
              countersign.replyId,
              JSON.stringify(verified.evidence)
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

  return { accept, evidenceFor };
};
