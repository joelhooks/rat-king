import * as Defs from "@rat-king/lexicon/defs";
import { PayloadJson } from "@rat-king/mailbox-client/payload";
import type {
  KindValue,
  ReplyRefValue,
} from "@rat-king/mailbox-client/payload";
import { Effect, Option, Schema } from "effect";

import { renderRecordBody } from "./agentgraph.ts";
import { formatReason } from "./attend.ts";
import type { Levers } from "./attend.ts";
import { deliveryReason } from "./delivery.ts";
import { AgentName } from "./name.ts";
import { sealedText } from "./sealed-text.ts";
import { senderText, viaRouter } from "./sender-text.ts";
import { shownId } from "./shared-id.ts";
import { flatText, letterText } from "./stranger-text.ts";

export const LexiconRecord = Schema.StructWithRest(
  Schema.Struct({ $type: Schema.String }),
  [Schema.Record(Schema.String, Schema.Json)]
);

export type LexiconRecordValue = typeof LexiconRecord.Type;

export const RecordJson = Schema.fromJsonString(LexiconRecord);

export const decodeRecord = (body: string) =>
  Schema.decodeEffect(RecordJson)(body).pipe(Effect.option);

export interface InboundRecord {
  readonly alarmCrashDid?: string | undefined;
  readonly cc?: boolean;
  readonly encrypted?: boolean;
  readonly expiresAt?: string;
  readonly levers?: unknown;
  readonly id: string;
  readonly did: string;
  readonly from: string;
  readonly verified: boolean;
  readonly record: LexiconRecordValue;
  readonly sender?: string;
  readonly sharedId?: string;
  readonly reply?: ReplyRefValue;
  readonly replyTo: Option.Option<string>;
  readonly thread?: string;
}

export {
  encodePayload,
  wakeIntent,
  Kind,
  Payload,
  PayloadJson,
  SUMMARY_HARD_MAX,
  SUMMARY_MAX,
  SUMMARY_WIRE_MAX,
} from "@rat-king/mailbox-client/payload";

export type { KindValue, PayloadValue } from "@rat-king/mailbox-client/payload";

export const replyRef = (parent: string, root = parent): ReplyRefValue => ({
  parent,
  root,
});

export const inboundReply = (
  inbound: Pick<Inbound, "reply" | "replyTo">
): Option.Option<ReplyRefValue> =>
  Option.orElse(Option.fromNullishOr(inbound.reply), () =>
    Option.map((parent: string) => replyRef(parent))(inbound.replyTo)
  );

export const decodePayload = (body: string) =>
  Schema.decodeEffect(PayloadJson)(body).pipe(Effect.option);

export const RelaySource = Schema.Struct({
  did: Schema.String,
  encrypted: Schema.Boolean,
  name: AgentName,
  sealed: Schema.optionalKey(Schema.Literal(false)),
});

export const PassSource = Schema.Struct({
  desk: Schema.String,
  deskDid: Schema.String,
  run: Defs.PassRun,
});

export const passMarker = (via: typeof PassSource.Type): string => {
  const [label, id = ""] = via.run.split(":");

  return `↳ via headless Pi ${label} (${id.slice(0, 8)})`;
};

export interface Inbound {
  readonly threadRouter?: typeof RelaySource.Type;
  readonly routedCopy?: boolean;
  readonly routedWake?: boolean;
  readonly via?: typeof PassSource.Type;
  readonly delegatedFor?: string;
  readonly delegatedTo?: string;
  readonly originalId?: string;
  readonly sharedId?: string;
  readonly levers?: Levers;
  readonly sender?: string;
  readonly askSummary?: string;
  readonly noReply?: boolean;
  readonly relay?: typeof RelaySource.Type;
  readonly sentBy?: string;
  readonly id: string;
  readonly did: string;
  readonly from: string;
  readonly label: Option.Option<string>;
  readonly verified: boolean;
  readonly body: string;
  readonly encrypted?: boolean;
  readonly expiresAt?: string;
  readonly kind: KindValue;
  readonly quiet?: boolean;
  readonly reply?: ReplyRefValue;
  readonly replyTo: Option.Option<string>;
  readonly summary: Option.Option<string>;
  readonly cc: boolean;
  readonly ccNames?: readonly string[];
  readonly copy?: boolean;
  readonly digestMinutes?: number;
  readonly to?: string;
  readonly thread?: string;
}

export const replyHint = (tool: string, inbound: Inbound) =>
  [
    `To reply${inbound.relay === undefined ? "" : ` to ${inbound.from}`}: ${tool}({ action: "reply", replyTo: "${inbound.id}", ${inbound.relay === undefined ? "" : "replyAll: false, "}summary: "...", message: "..." })`,
    ...(inbound.relay === undefined
      ? []
      : [
          `To confirm handled without replying: ${tool}({ action: "handled", replyTo: "${inbound.id}" })`,
        ]),
    ...(inbound.kind === "ask"
      ? ["The sender is waiting for this reply."]
      : []),
  ].join("\n");

const answered = (inbound: Pick<Inbound, "replyTo">) =>
  Option.flatMapNullishOr(inbound.replyTo, shownId);

const inReplyTo = (inbound: Pick<Inbound, "replyTo">) =>
  Option.match(answered(inbound), {
    onNone: () => "",
    onSome: (id) => ` · in reply to ${id}`,
  });

const summaryLines = (inbound: Pick<Inbound, "summary" | "verified">) =>
  Option.match(inbound.summary, {
    onNone: () => [],
    onSome: (summary) =>
      inbound.verified || flatText(summary) !== ""
        ? [letterText(inbound.verified, `Summary: ${summary}`), ""]
        : [],
  });

const renderSent = (inbound: Inbound, by: string) =>
  [
    `**🐀 sent by ${by}** · to ${inbound.to ?? "unknown"} · id ${inbound.id}${inReplyTo(inbound)}`,
    ...((inbound.ccNames?.length ?? 0) > 0
      ? [`cc: ${(inbound.ccNames ?? []).join(", ")}`]
      : []),
    "",
    ...Option.match(inbound.summary, {
      onNone: () => [],
      onSome: (summary) => [`Summary: ${summary}`, ""],
    }),
    inbound.kind === "data" ? renderRecordBody(inbound.body) : inbound.body,
    "",
    `Context only: ${by} already sent this. Do not reply to it.`,
  ].join("\n");

export const COPY_BODY_MAX = 4000;

export const QUIET_BODY_MAX = 4000;

export const COPY_NOTE =
  "You are cc'd. No action is expected unless it names you; the sender uses to: for whoever must act.";

const bodyLimit = (inbound: { readonly cc: boolean }) =>
  inbound.cc ? COPY_BODY_MAX : Infinity;

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export const renderInboundBody = (
  tool: string,
  inbound: Pick<Inbound, "body" | "cc" | "id" | "kind"> & {
    readonly encrypted?: boolean | undefined;
    readonly quiet?: boolean | undefined;
    readonly sentBy?: string | undefined;
    readonly verified: boolean | undefined;
  },
  max = bodyLimit(inbound),
  canRead = false
) => {
  const { body } = inbound;

  const render = (text: string) =>
    letterText(
      inbound.verified,
      inbound.kind === "data" ? renderRecordBody(text) : text
    );

  if (body.length <= max || inbound.encrypted !== false || !canRead) {
    return render(body);
  }

  const end =
    max === 0 ? 0 : (graphemes.segment(body).containing(max)?.index ?? max);

  const hint = `read the full body with ${tool}({ action: "read", id: ${JSON.stringify(inbound.id)} })`;

  const preview = `${body.slice(0, end)}…`;

  const clipped =
    inbound.kind === "data" ? `\`\`\`json\n${preview}\n\`\`\`` : preview;

  return `${letterText(inbound.verified, clipped)}\n(clipped; ${hint})`;
};

export const renderInbound = (
  tool: string,
  inbound: Inbound,
  canRead = false
) => {
  if (inbound.noReply === true) {
    return inbound.body;
  }

  if (inbound.sentBy !== undefined) {
    return renderSent(inbound, inbound.sentBy);
  }

  const sender = senderText({
    ...inbound,
    label: Option.getOrUndefined(inbound.label),
  });

  const label = inbound.cc ? "🐀 cc" : "🐀";
  const heading = inbound.kind === "reply" ? "🐀 reply" : label;

  return [
    `**${heading} from ${sender}** · id ${inbound.id}${inReplyTo(inbound)}${viaRouter(inbound)} · ${formatReason(deliveryReason(inbound))}${sealedText(inbound)}`,
    ...(inbound.via === undefined ? [] : [passMarker(inbound.via)]),
    ...(inbound.delegatedFor === undefined
      ? []
      : [`for ${inbound.delegatedFor}`]),
    ...(inbound.askSummary === undefined
      ? []
      : [
          `This is the answer to your ask${Option.match(answered(inbound), { onNone: () => "", onSome: (id) => ` ${id}` })}. Original summary: ${JSON.stringify(inbound.askSummary)}`,
        ]),
    ...((inbound.ccNames?.length ?? 0) > 0
      ? [
          letterText(
            inbound.verified,
            `cc: ${(inbound.ccNames ?? []).join(", ")}`
          ),
        ]
      : []),
    "",
    ...summaryLines(inbound),
    renderInboundBody(tool, inbound, bodyLimit(inbound), canRead),
    ...(inbound.cc ? ["", COPY_NOTE] : []),
    "",
    replyHint(tool, inbound),
  ].join("\n");
};
