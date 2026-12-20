import * as Schema from "effect/Schema";

import * as Runtime from "./runtime.ts";

export const Main = Schema.StructWithRest(
  Schema.Struct({
    $type: Schema.Literal("sh.mschf.ratking.desk.answer"),
    inReplyTo: Runtime.lexString({ format: "tid", type: "string" }).pipe(
      Schema.brand("Lexicon:tid")
    ),
    itemId: Runtime.lexString({ type: "string" }),
    note: Schema.optionalKey(Runtime.lexString({ type: "string" })),
    project: Runtime.lexString({ type: "string" }),
    rows: Schema.optionalKey(Runtime.DataMap),
    specificsHash: Schema.optionalKey(
      Runtime.lexString({
        description:
          "Lowercase hex SHA-256 of the UTF-8 bytes of the answered item's guard.specifics after NFC normalisation. Specifics with a lone UTF-16 surrogate have no hash.",
        type: "string",
      }).check(Schema.isPattern(/^[0-9a-f]{64}$/u))
    ),
    text: Schema.optionalKey(
      Runtime.lexString({
        description:
          "The answer as agent-readable text: per item a '### Q1. <title>' heading, then one of 'Answer: <label>' (suffixed ' (your recommendation)' when it matches suggest), 'Other: <text>', 'Skipped' or 'Note: <text>'. values stays the source of truth.",
        type: "string",
      })
    ),
    values: Runtime.DataMap,
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
);

export type MainValue = typeof Main.Type;

export const RecordMetadata = {
  collection: "sh.mschf.ratking.desk.answer",
  key: "tid",
} as const;
