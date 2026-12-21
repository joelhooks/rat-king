import * as Schema from "effect/Schema";

import * as Runtime from "./runtime.ts";

export const Main = Runtime.lexObject(
  Schema.Struct({
    $type: Schema.Literal("sh.mschf.ratking.desk.wake"),
    messageId: Runtime.lexString({ format: "tid", type: "string" }).pipe(
      Schema.brand("Lexicon:tid")
    ),
    name: Runtime.lexString({ maxLength: 128, minLength: 1, type: "string" }),
    recordedAt: Runtime.lexString({ format: "datetime", type: "string" }).pipe(
      Schema.brand("Lexicon:datetime")
    ),
    seq: Schema.optionalKey(
      Schema.Int.check(
        Schema.isGreaterThanOrEqualTo(1),
        Schema.isLessThanOrEqualTo(9_007_199_254_740_991)
      )
    ),
    wake: Schema.Literal(true),
  })
);

export type MainValue = typeof Main.Type;

export const RecordMetadata = {
  collection: "sh.mschf.ratking.desk.wake",
  key: "tid",
} as const;
