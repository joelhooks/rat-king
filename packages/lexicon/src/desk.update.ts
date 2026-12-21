import * as Schema from "effect/Schema";

import * as Runtime from "./runtime.ts";

export const Main = Runtime.lexObject(
  Schema.Struct({
    $type: Schema.Literal("sh.mschf.ratking.desk.update"),
    itemId: Schema.String,
    project: Schema.String,
    state: Runtime.lexString({
      enum: ["resolved", "superseded", "followup"],
      type: "string",
    }).pipe(
      Schema.decodeTo(Schema.Literals(["resolved", "superseded", "followup"]))
    ),
    text: Schema.optionalKey(Schema.String),
  })
);

export type MainValue = typeof Main.Type;

export const RecordMetadata = {
  collection: "sh.mschf.ratking.desk.update",
  key: "tid",
} as const;
