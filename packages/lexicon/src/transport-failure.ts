import * as Schema from "effect/Schema";

export class TransportFailure extends Schema.TaggedError<TransportFailure>()(
  "TransportFailure",
  { cause: Schema.Defect(), reason: Schema.String }
) {}
