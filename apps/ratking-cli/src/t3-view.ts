import { Verdicts } from "@rat-king/ratking-client/attend";
import type { Verdict } from "@rat-king/ratking-client/attend";
import { senderLabel } from "@rat-king/ratking-client/quoted-mail";
import { DateTime, Effect, Option, Schema } from "effect";

import { reasonText } from "./t3-attend.ts";
import type { Received } from "./t3-attend.ts";
import type { journal, MailRow, StoredMail } from "./t3-journal.ts";
import { RelayFault } from "./t3-wake.ts";

const SUMMARY_MAX = 280;

const RECORD_SUMMARY = "Typed Rat King record";

export const safeSummary = (received: Received) => {
  if ("record" in received) {
    return RECORD_SUMMARY;
  }

  const text = Option.getOrElse(received.summary, () => "")
    .replaceAll(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, " ")
    .replaceAll(/\s+/gu, " ")
    .trim();

  return Array.from(
    new Intl.Segmenter().segment(text),
    ({ segment }) => segment
  )
    .slice(0, SUMMARY_MAX)
    .join("");
};

export const replyAll = (received: Received, own: string) =>
  [
    ...new Set(
      "record" in received
        ? [received.from]
        : [received.from, received.to, ...(received.ccNames ?? [])]
    ),
  ].filter((name): name is string => name !== undefined && name !== own);

const copied = (received: Received) =>
  received.cc === true || (!("record" in received) && received.copy === true);

export const answerRef = (received: Received): MailRow["answer"] => {
  if (
    "record" in received ||
    copied(received) ||
    !received.verified ||
    received.kind === "ask" ||
    received.kind === "data" ||
    Option.isNone(received.replyTo)
  ) {
    return undefined;
  }

  return { parent: received.replyTo.value, signer: received.did };
};

export const mailRow = (
  received: Received,
  seq: number,
  verdict: Verdict,
  own: string
): MailRow => {
  const record = "record" in received;

  const row: MailRow = {
    kind: record ? "record" : received.kind,
    mailId: received.id,
    quiet: !record && received.quiet === true,
    reason: reasonText(verdict),
    replyAll: replyAll(received, own),
    role: copied(received) ? "copy" : "to",
    sender: received.from,
    seq,
    summary: safeSummary(received),
    verdict: verdict._tag,
  };

  const answer = answerRef(received);

  if (answer !== undefined) {
    Object.assign(row, { answer });
  }

  const label = senderLabel(received);

  if (label !== undefined) {
    Object.assign(row, { senderLabel: label });
  }

  if (Verdicts.$is("Later")(verdict)) {
    Object.assign(row, { window: verdict.window });
  }

  if (!record && received.expiresAt !== undefined) {
    Object.assign(row, { askExpiresAt: received.expiresAt });
  }

  return row;
};

const ReplyScope = Schema.Struct({
  scope: Schema.Literals(["sender", "all"]),
  to: Schema.Array(Schema.String),
});

export const ViewRow = Schema.Struct({
  acceptedAt: Schema.optionalKey(Schema.String),
  ask: Schema.optionalKey(Schema.Literals(["open", "expired"])),
  digestDueAt: Schema.optionalKey(Schema.String),
  dismissed: Schema.optionalKey(Schema.Boolean),
  mailId: Schema.String,
  messageId: Schema.optionalKey(Schema.String),
  quiet: Schema.optionalKey(Schema.Boolean),
  reason: Schema.String,
  replyScope: Schema.optionalKey(Schema.Array(ReplyScope)),
  role: Schema.optionalKey(Schema.Literals(["to", "copy"])),
  runId: Schema.optionalKey(Schema.String),
  seenAt: Schema.String,
  sender: Schema.optionalKey(Schema.String),
  senderLabel: Schema.optionalKey(Schema.String),
  summary: Schema.optionalKey(Schema.String),
  threadId: Schema.String,
  verdict: Schema.Literals(["Now", "Next", "Later", "Never"]),
});

export type ViewRowValue = typeof ViewRow.Type;

const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

const Names = Schema.fromJsonString(Schema.Array(Schema.String));

const askState = (expiresAt: string, now: number) => {
  const expiry = Date.parse(expiresAt);

  return Number.isFinite(expiry) && expiry <= now ? "expired" : "open";
};

export const viewRow = (
  stored: typeof StoredMail.Type,
  threadId: string,
  now: number
): ViewRowValue => {
  const later = stored.verdict === "Later" && (stored.dueAt ?? 0) > now;

  const row = {
    mailId: stored.mailId,
    reason: stored.reason,
    seenAt: iso(stored.seenAt),
    threadId,
    verdict: stored.verdict === "Later" && !later ? "Next" : stored.verdict,
  };

  if (later && stored.dueAt !== null) {
    Object.assign(row, { digestDueAt: iso(stored.dueAt) });
  }

  if (stored.runId !== null) {
    Object.assign(row, { runId: stored.runId });
  }

  if (stored.messageId !== null) {
    Object.assign(row, { messageId: stored.messageId });
  }

  if (stored.acceptedAt !== null) {
    Object.assign(row, { acceptedAt: iso(stored.acceptedAt) });
  }

  if (stored.dismissed === 1) {
    Object.assign(row, { dismissed: true });
  }

  if (stored.sender !== null) {
    Object.assign(row, { sender: stored.sender });

    const all = Option.getOrElse(
      Schema.decodeUnknownOption(Names)(stored.replyAll),
      (): readonly string[] => []
    );

    Object.assign(row, {
      replyScope: [
        { scope: "sender", to: [stored.sender] },
        ...(all.length > 1 ? [{ scope: "all" as const, to: all }] : []),
      ],
    });
  }

  if (stored.senderLabel !== null) {
    Object.assign(row, { senderLabel: stored.senderLabel });
  }

  if (stored.role !== null) {
    Object.assign(row, { role: stored.role });
  }

  if (stored.quiet !== null) {
    Object.assign(row, { quiet: stored.quiet === 1 });
  }

  if (stored.summary !== null) {
    Object.assign(row, { summary: stored.summary });
  }

  if (stored.kind === "ask") {
    Object.assign(row, {
      ask:
        stored.askExpiresAt === null
          ? "open"
          : askState(stored.askExpiresAt, now),
    });
  }

  return Schema.decodeUnknownSync(ViewRow)(row);
};

export const mailView = Effect.fn("T3Relay.view")(function* mailView({
  caller,
  now,
  receipts,
  seat,
}: {
  readonly caller: Option.Option<string>;
  readonly now: number;
  readonly receipts: Pick<ReturnType<typeof journal>, "mail">;
  readonly seat: { readonly name: string; readonly thread: string };
}) {
  if (Option.exists(caller, (thread) => thread !== seat.thread)) {
    return yield* new RelayFault({
      reason:
        "A T3 thread may read only its own relay view; T3CODE_THREAD_ID names a different thread",
    });
  }

  const stored = yield* receipts.mail(seat.name);

  return stored.map((row) => viewRow(row, seat.thread, now));
});
