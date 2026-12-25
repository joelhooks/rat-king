import * as Schema from "effect/Schema";

import * as Runtime from "./runtime.ts";

export const Main = Runtime.lexObject(
  Schema.Struct({
    $type: Schema.Literal("sh.mschf.ratking.attention.receipt"),
    operation: Runtime.lexString({
      enum: ["putPreferences", "putStatus"],
      type: "string",
    }).pipe(Schema.decodeTo(Schema.Literals(["putPreferences", "putStatus"]))),
    previousSeq: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(0),
        Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
      )
    ),
    seq: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1),
      Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
    ),
  })
);

export type MainValue = typeof Main.Type;

export const RecordMetadata = {
  collection: "sh.mschf.ratking.attention.receipt",
  key: "any",
} as const;
