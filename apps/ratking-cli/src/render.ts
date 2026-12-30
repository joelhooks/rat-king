import type { Inbound, InboundRecord } from "@rat-king/ratking-client/payload";
import { backupNotice, QUEUED_LINE } from "@rat-king/ratking-client/queued";
import type { Queued } from "@rat-king/ratking-client/queued";
import type {
  Asked,
  Delivered,
  LeaseHolder,
} from "@rat-king/ratking-client/ratking";
import type { ReceivedMail } from "@rat-king/ratking-client/received-mail";
import { arrivedText, sealedFacts } from "@rat-king/ratking-client/sealed-text";
import { senderText, viaRouter } from "@rat-king/ratking-client/sender-text";
import { shownId } from "@rat-king/ratking-client/shared-id";
import { letterText, markedRow } from "@rat-king/ratking-client/stranger-text";
import type { Received } from "@rat-king/ratking-client/threads";
import * as Option from "effect/Option";

export const short = (id: string) => id.slice(0, 8);

export const oneLine = (text: string, max = 80) =>
  text
    .replaceAll(/\p{Bidi_Control}/gu, "")
    .replaceAll(/[\s\p{Cc}]+/gu, " ")
    .trim()
    .slice(0, max);

export const recipientsOf = (delivered: Delivered) =>
  delivered.recipients ?? [{ level: "wake" as const, name: delivered.to }];

export const sentLine = (verb: string, delivered: Delivered) => {
  const [first, ...rest] = recipientsOf(delivered);
  const names = first === undefined ? delivered.to : first.name;

  return [
    `🐀 ${verb} ${names}`,
    ...(rest.length === 0
      ? []
      : [`cc ${rest.map((recipient) => recipient.name).join(", ")}`]),
    short(delivered.id),
    `seq ${delivered.seq}`,
    ...sealedFacts(delivered.sealed),
  ].join(" · ");
};

export const failureNotice = (
  command: string,
  tag: string,
  reason: string,
  now: number
) => {
  const sendsMail = ["send", "ask", "reply"].includes(command);

  return backupNotice(sendsMail ? tag : "Read", reason, now);
};

export const queuedLines = (verb: string, queued: Queued, now = 0) => [
  `🐀 ${verb} ${queued.to} · ${[short(queued.id), QUEUED_LINE, ...sealedFacts(queued.sealed)].join(" · ")}`,
  `Do not resend: it replays with the same id, so it lands once. ${queued.outbox} in the outbox; gives up at ${queued.deliverBy}. ratking pending shows it.`,
  ...backupNotice(queued.code, queued.reason, now),
];

export const isRecord = <Entry extends Inbound | InboundRecord>(
  received: Entry
): received is Extract<Entry, InboundRecord> => "record" in received;

const partyOf = (received: Inbound | InboundRecord) => {
  if (isRecord(received)) {
    return senderText(received);
  }

  const label = received.label.pipe(
    Option.map((value) => oneLine(value)),
    Option.filter((value) => value !== ""),
    Option.getOrUndefined
  );

  return `${senderText({ ...received, label })}${viaRouter(received)}`;
};

const verbOf = (received: Inbound | InboundRecord) => {
  if (isRecord(received)) {
    return "record from";
  }

  if (received.kind === "ask") {
    return "ask from";
  }

  if (received.kind === "reply") {
    return "reply from";
  }

  return received.cc ? "cc from" : "from";
};

const gistOf = (received: Inbound) => {
  const gist = oneLine(
    Option.getOrElse(received.summary, () => received.body),
    72
  );

  return received.verified ? gist : markedRow(gist);
};

const factsOf = (entry: ReceivedMail) => {
  const { received } = entry;

  return [
    short(received.id),
    ...(isRecord(received)
      ? [`${JSON.stringify(received.record).length} bytes`]
      : [gistOf(received)]),
    ...(entry.encrypted === false ? ["plaintext"] : []),
    ...(entry.redelivered === true ? ["redelivered"] : []),
    ...(entry.ackOutcome !== undefined && entry.ackOutcome !== "acked"
      ? [`display ack: ${entry.ackOutcome}`]
      : []),
  ];
};

export const inboxLine = (entry: ReceivedMail) =>
  `🐀 ${verbOf(entry.received)} ${partyOf(entry.received)}${arrivedText(entry.encrypted, entry.received)} · ${factsOf(entry).join(" · ")}`;

export const readLines = (entry: ReceivedMail) => {
  const { received } = entry;

  return [
    inboxLine(entry),
    ...(isRecord(received)
      ? [
          "",
          letterText(
            received.verified,
            JSON.stringify(received.record, null, 2)
          ),
        ]
      : [
          ...Option.match(received.summary, {
            onNone: () => [],
            onSome: (summary) => [
              "",
              letterText(received.verified, `Summary: ${summary}`),
            ],
          }),
          "",
          letterText(received.verified, received.body),
        ]),
  ];
};

export const threadLine = (root: string, count: number) => {
  const id = shownId(root);

  return `🐀 thread${id === undefined ? "" : ` ${short(id)}`} · ${count} messages`;
};

type Reply = NonNullable<Asked["reply"]>;

export const replyLines = (reply: Reply) => [
  `🐀 reply from ${senderText(reply)}${reply.sealed === true ? " · sealed" : ""} · ${short(reply.id)}`,
  "",
  letterText(reply.verified, reply.body),
];

export const replyDocument = ({ body, did, from, id, verified }: Reply) =>
  verified ? { body, from, id } : { body, did, from, id, verified };

export const holderLine = (holder: Option.Option<LeaseHolder>) =>
  Option.match(holder, {
    onNone: () => "lease free",
    onSome: (value) =>
      value.live
        ? `lease held by ${value.session} (${value.harness}) until ${value.expiresAt}`
        : `lease expired ${value.expiresAt}, last held by ${value.session}`,
  });

export const pendingLines = (
  asks: readonly (Received & { readonly notice?: string })[]
) =>
  asks.length === 0
    ? ["🐀 pending · none"]
    : asks.map((ask) =>
        ask.outbound === undefined
          ? `🐀 ask from ${senderText(ask)} · ${ask.id} · ${oneLine(ask.preview)}${ask.notice === undefined ? "" : ` · ${ask.notice}`}`
          : `🐀 asked ${ask.outbound.to} · ${short(ask.id)} · ${oneLine(ask.outbound.summary)}`
      );
