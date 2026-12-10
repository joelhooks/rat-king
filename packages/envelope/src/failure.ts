import * as Schema from "effect/Schema";

export class EnvelopeFailure extends Schema.TaggedError<EnvelopeFailure>()(
  "EnvelopeFailure",
  { reason: Schema.String }
) {}
