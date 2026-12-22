import * as Schema from "effect/Schema";

import * as Runtime from "./runtime.ts";

export const Main = Runtime.lexObject(
  Schema.Struct({
    $type: Schema.Literal("sh.mschf.agentgraph.friction"),
    at: Runtime.lexString({ format: "datetime", type: "string" }).pipe(
      Schema.brand("Lexicon:datetime")
    ),
    graph: Schema.String.check(Schema.isMaxLength(128)),
    id: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
    kind: Runtime.lexString({
      enum: ["manual", "retry", "refusal", "surprise", "cleanup"],
      type: "string",
    }).pipe(
      Schema.decodeTo(
        Schema.Literals(["manual", "retry", "refusal", "surprise", "cleanup"])
      )
    ),
    minutes: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(0),
        Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
      )
    ),
    project: Schema.String.check(Schema.isMaxLength(128)),
    ref: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
    slice: Schema.String.check(Schema.isMaxLength(128)),
    version: Runtime.lexString({ enum: ["0.1"], type: "string" }).pipe(
      Schema.decodeTo(Schema.Literals(["0.1"]))
    ),
    what: Schema.String.check(Schema.isMaxLength(280)),
  }),
  true
);

export type MainValue = typeof Main.Type;

export const RecordMetadata = {
  collection: "sh.mschf.agentgraph.friction",
  key: "tid",
} as const;
