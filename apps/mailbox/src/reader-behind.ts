import type * as Defs from "@rat-king/lexicon/defs";
import * as Send from "@rat-king/lexicon/mailbox.send";
import { Effect, Schema } from "effect";

import { isNameDid } from "./issuer-policy.ts";
import type { MailboxStore, ReadTransaction } from "./store.ts";

const BEHIND_MS = 2 * 3_600_000;

const Behind = Schema.Struct({
  lastAckAt: Send.Output.schema.fields.lastAckAt,
  quietWaiting: Send.Output.schema.fields.quietWaiting,
});

type BehindValue = typeof Behind.Type;

const nobodyBehind: BehindValue = {};

const look = (
  tx: ReadTransaction,
  receipt: Defs.ReceiptValue,
  now: number
): BehindValue => {
  const old = (at: string) => now - Date.parse(at) > BEHIND_MS;

  const lastAckAt = tx.lastAckAt();

  if (lastAckAt === undefined || !old(lastAckAt)) {
    return nobodyBehind;
  }

  const waiting = tx.quietBacklog(lastAckAt, receipt.message);

  return waiting !== undefined && old(waiting.oldestAt)
    ? Schema.decodeUnknownSync(Behind)({
        lastAckAt,
        quietWaiting: waiting.count,
      })
    : nobodyBehind;
};

export const readerBehind = (
  store: typeof MailboxStore.Service,
  template: string | undefined,
  receipt: Defs.ReceiptValue,
  now: number
) =>
  template !== undefined &&
  receipt.woke === false &&
  receipt.wakeReason !== "data" &&
  receipt.delegatedTo === undefined &&
  isNameDid(template, receipt.message.senderDid)
    ? store
        .readTransaction((tx) => look(tx, receipt, now))
        .pipe(Effect.catchCause(() => Effect.succeed(nobodyBehind)))
    : Effect.succeed(nobodyBehind);
