import { RelayMail } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { msg } from "gt-i18n";
import type { MessageDeliveryPresentation } from "./userMessage.ts";

const Header = Schema.Struct({
  id: RelayMail.fields.mailId,
  sender: RelayMail.fields.sender,
  senderLabel: RelayMail.fields.senderLabel,
  summary: Schema.String,
  role: RelayMail.fields.role,
  quiet: RelayMail.fields.quiet,
  verdict: Schema.optional(RelayMail.fields.verdict),
  askState: RelayMail.fields.askState,
  replyScope: RelayMail.fields.replyScope,
});
const decodeHeader = Schema.decodeUnknownOption(Schema.fromJsonString(Header));

export interface RelayLetter extends Omit<RelayMail, "threadId" | "verdict"> {
  readonly body: string;
  readonly verdict?: RelayMail["verdict"] | undefined;
}

const toolsNote = /^\[T3 Code: this message came through T3 Code's tools,.*\]$/;
const batchMarker = /\brelay[ -]batch\b/i;

// Stored tool messages omit the provider's attribution line. Only parse complete
// batches so unrelated prose and malformed envelopes retain the normal timeline UI.
function parseBatch(text: string): RelayLetter[] {
  if (!text.includes(">") || !text.includes('"sender"') || !text.includes('"summary"')) return [];
  const lines = text.trim().split(/\r?\n/);
  const letters: RelayLetter[] = [];
  const ids = new Set<string>();
  let header: typeof Header.Type | undefined;
  let body: string[] = [];
  const finish = () => {
    if (!header) return;
    const { id, ...fields } = header;
    letters.push({ ...fields, mailId: id, body: body.join("\n").trim() });
    body = [];
    header = undefined;
  };
  for (const line of lines) {
    const quoted = line.startsWith(">");
    const content = quoted ? line.replace(/^> ?/, "") : line;
    if (!quoted && !line.trim()) continue;
    if (!quoted && !line.startsWith("{") && /(?:—|-) quoted mail\b/i.test(line)) {
      finish();
      continue;
    }
    if (
      !header &&
      !letters.length &&
      (toolsNote.test(line) || (!quoted && !line.startsWith("{") && batchMarker.test(line)))
    )
      continue;
    if (content.startsWith("{")) {
      const decoded = decodeHeader(content);
      if (Option.isSome(decoded)) {
        if (ids.has(decoded.value.id)) return [];
        ids.add(decoded.value.id);
        finish();
        header = decoded.value;
        continue;
      }
    }
    if (!header || !quoted) return [];
    body.push(content);
  }
  if (!header) return [];
  finish();
  return letters;
}

export function relayMailForMessage(
  message: {
    readonly id: string;
    readonly runId?: string | null;
    readonly text: string;
    readonly attachments?: readonly unknown[] | undefined;
    readonly context?: { readonly records: readonly unknown[] } | undefined;
  },
  delivery: MessageDeliveryPresentation | undefined,
  rows: readonly RelayMail[] | null | undefined,
) {
  if (message.attachments?.length || message.context?.records.length) return null;
  const batch = parseBatch(message.text);
  if (!batch.length && !rows?.length) return null;
  const matches = new Map<string, RelayMail>();
  for (const row of rows ?? []) {
    if (row.messageId && row.messageId !== message.id) continue;
    if (row.runId && row.runId !== message.runId) continue;
    if (!batch.length && !row.messageId && !row.runId) continue;
    matches.set(row.mailId, row);
  }
  const letters: RelayLetter[] = batch.length
    ? batch.map((item) => ({ ...item, ...matches.get(item.mailId) }))
    : Array.from(matches.values(), (row) => ({ ...row, body: message.text }));
  if (!letters.length) return null;
  const direct: RelayLetter[] = [];
  const quiet: RelayLetter[] = [];
  for (const item of letters) {
    const passive =
      delivery?.isCopy ||
      delivery?.isQuiet ||
      item.role === "copy" ||
      item.quiet ||
      (item.verdict && item.verdict !== "Now");
    (passive ? quiet : direct).push(item);
  }
  return { direct, quiet };
}

export type RelayBatch = NonNullable<ReturnType<typeof relayMailForMessage>>;

export function relaySenderLabel(item: RelayLetter): string {
  return item.senderLabel?.trim() || item.sender;
}

export function relaySummary(item: RelayLetter) {
  return item.summary?.trim() || item.body.split("\n", 1)[0] || item.mailId;
}

export function relayGlyph(item: RelayLetter) {
  if (item.askState === "answered") return "ack";
  if (item.askState === "open") return "ask";
  if (item.verdict === "Later") return "digest";
  if (item.verdict === "Now") return "crown";
  return "mail";
}

export const relayLabels = {
  open: msg("Open ask"),
  expired: msg("Expired"),
  answered: msg("Answered"),
  quiet: (count: number) => msg`Quiet / CC updates (${{ count }})`,
};

export interface RelayMailView {
  readonly rows: readonly RelayMail[] | null;
}
