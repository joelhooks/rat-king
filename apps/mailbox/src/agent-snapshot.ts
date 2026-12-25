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

  messages.set(key, { ...item, current: receipt });

  return true;
};

export interface SnapshotCache {
  prefix?: {
    readonly did: string;
    readonly through: number;
    readonly last: Uint8Array;
    readonly messages: ReadonlyMap<string, Observed>;
  };
}

type Event = List.OutputValue["events"][number];

const consume = Effect.fnUntraced(function* consume(
  messages: Map<string, Observed>,
  did: string,
  raw: Event,
  prefix: SnapshotCache["prefix"]
) {
  if (prefix && raw.seq === prefix.through) {
    return equalBytes(prefix.last, canonical(raw));
  }

  if (raw.$type === "sh.mschf.ratking.attention.receipt") {
    return true;
  }

  if (
    raw.$type !== "sh.mschf.ratking.defs#messageEvent" &&
    raw.$type !== "sh.mschf.ratking.defs#receiptEvent"
  ) {
    return false;
  }

  const event = yield* Schema.decodeUnknownEffect(
    Schema.toType(Schema.Union([Defs.MessageEvent, Defs.ReceiptEvent]))
  )(raw);

  return observe(messages, did, event);
});

const nextPosition = (
  event: Event,
  seen: number,
  through: number,
  overlap: SnapshotCache["prefix"]
) => {
  const { seq, previousSeq } = event;

  if (!Schema.is(Schema.Int)(seq) || seq <= seen || seq > through) {
    return null;
  }

  if (overlap) {
    return seq === overlap.through ? seq : null;
  }

  const previous = previousSeq === undefined ? seq - 1 : previousSeq;

  return previous === seen ? seq : null;
};

const snapshotStart = (did: string, cache?: SnapshotCache) => {
  const prefix = cache?.prefix?.did === did ? cache.prefix : undefined;

  return {
    after: prefix === undefined ? 0 : prefix.through - 1,
    messages: new Map(prefix?.messages),
    prefix,
  };
};

export const pendingSnapshot = Effect.fn("AgentMailbox.pending")(
  function* pending(
    did: string,
    read: (
      cursor: string | undefined,
      after: number
    ) => Effect.Effect<unknown, HarnessFailure>,
    cache?: SnapshotCache
  ) {
    const { prefix, messages, after } = snapshotStart(did, cache);
    let last: Event | undefined;

    let cursor: string | undefined;
    let through: number | undefined;
    let seen = after;

    const incomplete = new HarnessFailure({
      operation: "list",
      reason: "Incomplete mailbox snapshot",
    });

    do {
      const page = yield* read(cursor, after).pipe(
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
        const position = nextPosition(
          raw,
          seen,
          through,
          last === undefined ? prefix : undefined
        );

        if (position === null) {
          return yield* incomplete;
        }

        if (!(yield* consume(messages, did, raw, prefix))) {
          return yield* incomplete;
        }

        seen = position;
        last = raw;
      }

      ({ cursor } = page);
    } while (cursor !== undefined);

    if (seen !== through || through < (prefix?.through ?? 0)) {
      return yield* incomplete;
    }

    for (const [key, item] of messages) {
      if (!["accepted", "queued", "delivered"].includes(item.current.state)) {
        messages.delete(key);
      }
    }

    if (cache && last) {
      cache.prefix = { did, last: canonical(last), messages, through };
    }

    return [...messages.values()].map(({ admittedAt, envelope }) => ({
      admittedAt,
      envelope,
    }));
  },
  Effect.mapError(
    () =>
      new HarnessFailure({
        operation: "list",
        reason: "Cannot read mailbox snapshot",
      })
  )
);
