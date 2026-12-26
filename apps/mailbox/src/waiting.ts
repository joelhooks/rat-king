import type * as Confirm from "@rat-king/lexicon/mailbox.confirmListing";
import type * as Waiting from "@rat-king/lexicon/mailbox.listWaiting";
import type * as State from "@rat-king/lexicon/mailbox.waitingState";
import { Clock, Effect } from "effect";

import { failure } from "./failure.ts";
import { wireMessage } from "./inbox-page.ts";
import { validLease } from "./lease.ts";
import { MailboxStore } from "./store.ts";
import type { Message, ReadTransaction } from "./store.ts";

const expired = ({ envelope }: Message, now: number) =>
  envelope.aad.expiresAt !== undefined &&
  Date.parse(envelope.aad.expiresAt) <= now;

const listedBy = (tx: ReadTransaction) => {
  const mark = tx.listing();
  const exceptions = new Set(mark?.exceptions);

  return (message: Message) =>
    mark !== undefined &&
    message.admission.seq <= mark.throughSeq &&
    !expired(message, mark.listedAt) &&
    !exceptions.has(message.admission.seq);
};

const snapshotHead = (tx: ReadTransaction, through: number | undefined) => {
  const head = tx.watermark();

  if (through === undefined || through === head || through === 0) {
    return through ?? head;
  }

  if (through > head || tx.events(through - 1, through, 1).length !== 1) {
    throw failure("InvalidCursor");
  }

  return through;
};

export const listWaiting = Effect.fn("Mailbox.listWaiting")(
  function* listWaiting(params: Waiting.ParamsValue, issuer: string) {
    const {
      recipientDid,
      leaseId,
      generation,
      beforeSeq,
      limit = 100,
    } = params;

    if (issuer !== recipientDid) {
      return yield* failure("Forbidden", 403);
    }

    if (
      (generation === undefined) !== (leaseId === undefined) ||
      (beforeSeq !== undefined && params.throughSeq === undefined)
    ) {
      return yield* failure("InvalidRequest");
    }

    const store = yield* MailboxStore;
    const now = yield* Clock.currentTimeMillis;

    return yield* store.readTransaction((tx): Waiting.OutputValue => {
      if (tx.recipient() !== recipientDid) {
        throw failure("Forbidden", 403);
      }

      if (leaseId !== undefined && generation !== undefined) {
        validLease(tx, { generation, leaseId }, now);
      }

      const throughSeq = snapshotHead(tx, params.throughSeq);

      if (beforeSeq !== undefined && beforeSeq > throughSeq) {
        throw failure("InvalidCursor");
      }

      const rows = tx.waitingThrough(
        beforeSeq === undefined ? throughSeq : beforeSeq - 1,
        limit + 1
      );

      const page = rows.slice(0, limit);
      const open = page.filter((row) => !expired(row, now));
      const last = page.at(-1);

      return {
        listed: open.filter(listedBy(tx)).map(({ admission }) => admission.seq),
        messages: open.map(wireMessage),
        ...(rows.length > limit && last !== undefined
          ? { nextBeforeSeq: last.admission.seq }
          : undefined),
        throughSeq,
      };
    });
  }
);

export const confirmListing = Effect.fn("Mailbox.confirmListing")(
  function* confirmListing(input: Confirm.InputValue, issuer: string) {
    if (issuer !== input.recipientDid) {
      return yield* failure("Forbidden", 403);
    }

    const store = yield* MailboxStore;
    const listedAt = yield* Clock.currentTimeMillis;

    return yield* store.transaction((tx) => {
      if (tx.recipient() !== input.recipientDid) {
        throw failure("Forbidden", 403);
      }

      validLease(tx, input, listedAt);
      const throughSeq = snapshotHead(tx, input.throughSeq);

      if (
        (tx.listing()?.throughSeq ?? 0) > throughSeq ||
        input.exceptions.some((seq) => seq > throughSeq)
      ) {
        throw failure("InvalidCursor");
      }

      tx.setListing({ exceptions: input.exceptions, listedAt, throughSeq });

      return { throughSeq };
    });
  }
);

export const waitingState = Effect.fn("Mailbox.waitingState")(
  function* waitingState(
    ref: State.ParamsValue,
    issuer: string,
    operators: readonly string[]
  ) {
    if (!operators.includes(issuer)) {
      return yield* failure("Forbidden", 403);
    }

    const store = yield* MailboxStore;
    const now = yield* Clock.currentTimeMillis;

    return yield* store.readTransaction((tx): State.OutputValue => {
      const recipient = tx.recipient();

      if (recipient === "" && tx.watermark() === 0) {
        return { state: "notHere" };
      }

      if (recipient !== ref.recipientDid) {
        throw failure("Forbidden", 403);
      }

      const message = tx.get(ref.senderDid, ref.messageId);

      if (message === undefined) {
        return { state: "notHere" };
      }

      if (
        expired(message, now) ||
        (message.current.state !== "accepted" &&
          message.current.state !== "queued")
      ) {
        return { state: "settled" };
      }

      return { state: listedBy(tx)(message) ? "listed" : "waiting" };
    });
  }
);
