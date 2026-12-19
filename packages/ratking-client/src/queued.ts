import * as Schema from "effect/Schema";

export const QUEUED_LINE = "queued: will deliver when the mailbox is back";

export class Queued extends Schema.TaggedError<Queued>()("Queued", {
  code: Schema.Literal("Queued"),
  deliverBy: Schema.String,
  id: Schema.String,
  outbox: Schema.Int,
  reason: Schema.String,
  to: Schema.String,
}) {}

export const queuedText = (queued: Queued) =>
  `${QUEUED_LINE} (id ${queued.id} to ${queued.to}; ${queued.outbox} in the outbox, gives up at ${queued.deliverBy}). Do not resend.`;
