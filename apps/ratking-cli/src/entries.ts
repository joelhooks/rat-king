import type { Inbound, InboundRecord } from "@rat-king/ratking-client/payload";
import type { ReceivedMail } from "@rat-king/ratking-client/received-mail";
import { realId } from "@rat-king/ratking-client/shared-id";
import { Option } from "effect";

import { isRecord } from "./render.ts";

export const threadOf = (received: Inbound | InboundRecord) =>
  isRecord(received)
    ? realId(received)
    : (received.reply?.root ?? received.thread ?? realId(received));

export const entryDocument = (
  entry: ReceivedMail & { readonly state: string }
) => {
  const { received } = entry;

  if (isRecord(received)) {
    return {
      ackOutcome: entry.ackOutcome === "acked" ? undefined : entry.ackOutcome,
      did: received.did,
      encrypted: entry.encrypted,
      from: received.from,
      id: received.id,
      kind: "record",
      record: received.record,
      redelivered: entry.redelivered,
      replyTo: Option.getOrNull(received.replyTo),
      seq: entry.seq,
      state: entry.state,
      verified: received.verified,
    };
  }

  return {
    ackOutcome: entry.ackOutcome === "acked" ? undefined : entry.ackOutcome,
    body: received.body,
    carbonCopy: received.cc,
    cc: received.ccNames ?? [],
    did: received.did,
    encrypted: entry.encrypted,
    from: received.from,
    id: received.id,
    kind: received.kind,
    label: received.verified ? Option.getOrNull(received.label) : null,
    redelivered: entry.redelivered,
    replyTo: Option.getOrNull(received.replyTo),
    seq: entry.seq,
    state: entry.state,
    summary: Option.getOrNull(received.summary),
    thread: threadOf(received),
    to: received.to ?? null,
    verified: received.verified,
  };
};
