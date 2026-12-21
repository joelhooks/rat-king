import * as Schema from "effect/Schema";

import * as Runtime from "./runtime.ts";

export const Main = Runtime.lexObject(
  Schema.Struct({
    $type: Schema.Literal("sh.mschf.ratking.desk.answer"),
    inReplyTo: Runtime.lexString({ format: "tid", type: "string" }).pipe(
      Schema.brand("Lexicon:tid")
    ),
    itemId: Schema.String,
    note: Schema.optionalKey(Schema.String),
    project: Schema.String,
    rows: Schema.optionalKey(Runtime.DataMap),
    specificsHash: Schema.optionalKey(
      Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u))
    ),
    text: Schema.optionalKey(Schema.String),
    values: Runtime.DataMap,
  })
);

export type MainValue = typeof Main.Type;

export const RecordMetadata = {
  collection: "sh.mschf.ratking.desk.answer",
  key: "tid",
} as const;
