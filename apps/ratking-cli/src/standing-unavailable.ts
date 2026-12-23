import * as Schema from "effect/Schema";

export class StandingUnavailable extends Schema.TaggedError<StandingUnavailable>()(
  "StandingUnavailable",
  { reason: Schema.String }
) {}
