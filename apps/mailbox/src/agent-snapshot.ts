import { HarnessFailure } from "@rat-king/agent-runtime";
import type { PendingMail } from "@rat-king/agent-runtime/mailbox-loop";
import { canonical, equalBytes } from "@rat-king/envelope/canonical";
import * as Defs from "@rat-king/lexicon/defs";
import * as List from "@rat-king/lexicon/mailbox.list";
import { Effect, Schema } from "effect";

type Observed = PendingMail & { current: Defs.ReceiptValue };

const isRedelivery = (
  item: Observed,
  { envelope, receipt, seq }: Defs.MessageEventValue
) =>
  receipt.state === "delivered" &&
  item.current.state === "delivered" &&
  receipt.seq < seq &&
  equalBytes(canonical(receipt), canonical(item.current)) &&
  equalBytes(canonical(envelope), canonical(item.envelope));

const matchesAdmission = ({ envelope, receipt }: Defs.MessageEventValue) =>
  envelope.aad.senderDid === receipt.message.senderDid &&
  envelope.aad.messageId ===
    (receipt.delegatedFor === undefined
      ? receipt.message.messageId
      : receipt.originalId);

const observe = (
  messages: Map<string, Observed>,
  did: string,
  event: Defs.MessageEventValue | Defs.ReceiptEventValue
) => {
  const { receipt, seq } = event;

  if (
    !Defs.isDeliveryStateKnown(receipt.state) ||
    receipt.recipientDid !== did
  ) {
    return false;
  }

  const key = `${receipt.message.senderDid}/${receipt.message.messageId}`;
  const item = messages.get(key);

  if (Schema.is(Defs.MessageEvent)(event)) {
    if (item !== undefined) {
      return isRedelivery(item, event);
    }

    if (
      receipt.seq !== seq ||
      receipt.state !== "accepted" ||
      !matchesAdmission(event)
    ) {
      return false;
    }

    messages.set(key, {
      admittedAt: receipt.recordedAt,
      current: receipt,
      envelope: event.envelope,
    });

    return true;
  }

  if (item === undefined || receipt.seq !== seq) {
    return false;
  }

  item.current = receipt;

  return true;
};

export const pendingSnapshot = Effect.fn("AgentMailbox.pending")(
  function* pending(
    did: string,
    read: (cursor: string | undefined) => Effect.Effect<unknown, HarnessFailure>
  ) {
    const messages = new Map<string, Observed>();

    let cursor: string | undefined;
    let through: number | undefined;
    let seen = 0;

    const incomplete = new HarnessFailure({
      operation: "list",
      reason: "Incomplete mailbox snapshot",
    });

    do {
      const page = yield* read(cursor).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(List.Output))
      );

      through ??= page.throughSeq;

      if (
        page.throughSeq !== through ||
        (page.cursor !== undefined &&
          (page.cursor === "" || page.events.length === 0))
      ) {
        return yield* incomplete;
      }

      for (const raw of page.events) {
        seen += 1;

        if (raw.seq !== seen || seen > through) {
          return yield* incomplete;
        }

        if (raw.$type === "sh.mschf.ratking.attention.receipt") {
          continue;
        }

        if (
          raw.$type !== "sh.mschf.ratking.defs#messageEvent" &&
          raw.$type !== "sh.mschf.ratking.defs#receiptEvent"
        ) {
          return yield* incomplete;
        }

        const event = yield* Schema.decodeUnknownEffect(
          Schema.toType(Schema.Union([Defs.MessageEvent, Defs.ReceiptEvent]))
        )(raw);

        if (!observe(messages, did, event)) {
          return yield* incomplete;
        }
      }

      ({ cursor } = page);
    } while (cursor !== undefined);

    if (seen !== through) {
      return yield* incomplete;
    }

    return [...messages.values()].flatMap(
      ({ current, admittedAt, envelope }) =>
        ["accepted", "queued", "delivered"].includes(current.state)
          ? [{ admittedAt, envelope }]
          : []
    );
  },
  Effect.mapError(
    () =>
      new HarnessFailure({
        operation: "list",
        reason: "Cannot read mailbox snapshot",
      })
  )
);
