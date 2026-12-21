import * as Schema from "effect/Schema";

import * as Runtime from "./runtime.ts";

export const Main = Runtime.lexObject(
  Schema.Struct({
    $type: Schema.Literal("sh.mschf.ratking.desk.theme"),
    namePool: Schema.optionalKey(
      Schema.Array(Schema.String).check(
        Schema.isMinLength(0),
        Schema.isMaxLength(9_007_199_254_740_991)
      )
    ),
    tone: Schema.optionalKey(Schema.String),
    universe: Schema.String,
    updatedAt: Schema.optionalKey(
      Runtime.lexString({ format: "datetime", type: "string" }).pipe(
        Schema.brand("Lexicon:datetime")
      )
    ),
  })
);

export type MainValue = typeof Main.Type;

export const RecordMetadata = {
  collection: "sh.mschf.ratking.desk.theme",
  key: "tid",
} as const;
