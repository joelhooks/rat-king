import * as Schema from "effect/Schema";

import { sealedSentence } from "./sealed-text.ts";

export const QUEUED_LINE = "queued: will deliver when the mailbox is back";

export class Queued extends Schema.TaggedError<Queued>()("Queued", {
  code: Schema.Literal("Queued"),
  deliverBy: Schema.String,
  id: Schema.String,
  outbox: Schema.Int,
  reason: Schema.String,
  sealed: Schema.optionalKey(Schema.Boolean),
  to: Schema.String,
}) {}

export const queuedText = (queued: Queued) =>
  `${QUEUED_LINE} (id ${queued.id} to ${queued.to}; ${queued.outbox} in the outbox, gives up at ${queued.deliverBy}). Do not resend.${sealedSentence(queued.sealed)}`;

const connection = "Mailbox connection failed";

const deadline = "Mailbox did not answer within the request deadline";

const pause = "The nightly backup may have paused mail.";

export const backupNotice = (code: string, reason: string, now: number) => {
  const elapsed = now % 86_400_000;
  const end = 750 * 60_000;

  if (elapsed < 630 * 60_000 || elapsed >= end) {
    return [];
  }

  if (code === "Queued") {
    return [pause];
  }

  if (!reason.includes(connection) && !reason.includes(deadline)) {
    return [];
  }

  if (code === "NotAttempted") {
    return [
      `${pause} Nothing was sent. The pause usually lasts under 5 minutes. Try again shortly.`,
    ];
  }

  if (code === "Uncertain") {
    return [`${pause} It may have landed; check before resending.`];
  }

  return code === "Read"
    ? [
        `${pause} The pause usually lasts under 5 minutes. If mail is still failing after 15 minutes, treat it as an outage.`,
      ]
    : [];
};
