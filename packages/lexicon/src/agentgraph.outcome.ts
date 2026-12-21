import * as Schema from "effect/Schema";

import * as Runtime from "./runtime.ts";

export const Main = Runtime.lexObject(
  Schema.Struct({
    $type: Schema.Literal("sh.mschf.agentgraph.outcome"),
    checkIn: Schema.String,
    gate: Runtime.lexString({
      enum: ["pass", "fail", "skip"],
      type: "string",
    }).pipe(Schema.decodeTo(Schema.Literals(["pass", "fail", "skip"]))),
    landedAs: Schema.optionalKey(Schema.String),
    outcome: Runtime.lexString({
      enum: ["committed", "rejected", "no_changes"],
      type: "string",
    }).pipe(
      Schema.decodeTo(Schema.Literals(["committed", "rejected", "no_changes"]))
    ),
    version: Runtime.lexString({ enum: ["0.1"], type: "string" }).pipe(
      Schema.decodeTo(Schema.Literals(["0.1"]))
    ),
  }),
  true
);

export type MainValue = typeof Main.Type;

export const RecordMetadata = {
  collection: "sh.mschf.agentgraph.outcome",
  key: "tid",
} as const;
