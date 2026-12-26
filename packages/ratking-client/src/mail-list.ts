import { SUMMARY_MAX } from "@rat-king/mailbox-client/payload";

import { clampSummary, normalizeSummary } from "./summary.ts";

interface MailListEntry {
  readonly from: string;
  readonly id: string;
  readonly note?: string;
  readonly summary?: string;
}

interface MailList {
  readonly entries: readonly MailListEntry[];
  readonly heading: string;
  readonly more?: string;
  readonly total: number;
}

const field = (value: string) => {
  const plain = normalizeSummary(
    value.replaceAll(/\p{Bidi_Control}/gu, "").replaceAll(/\p{Cc}/gu, " ")
  );

  return JSON.stringify(clampSummary(plain, SUMMARY_MAX)?.summary ?? plain);
};

const line = ({ from, id, note, summary }: MailListEntry) =>
  `- ${note === undefined ? "" : `${note}: `}from ${field(from)} · id ${field(id)}${summary === undefined ? "" : ` · summary ${field(summary)}`}`;

export const formatMailList = ({ heading, total, entries, more }: MailList) =>
  [
    `${heading} (${total})`,
    ...entries.map(line),
    ...(total > entries.length && more !== undefined ? [more] : []),
  ].join("\n");
