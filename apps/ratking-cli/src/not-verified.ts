import * as Schema from "effect/Schema";

export class NotVerified extends Schema.TaggedError<NotVerified>()(
  "NotVerified",
  { check: Schema.String, reason: Schema.String }
) {}
