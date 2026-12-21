import * as Schema from "effect/Schema";

import * as Runtime from "./runtime.ts";

export const Thing = Runtime.lexObject(
  Schema.Struct({
    host: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
    kind: Runtime.lexString({
      enum: ["tool", "credential", "host", "service", "model", "other"],
      type: "string",
    }).pipe(
      Schema.decodeTo(
        Schema.Literals([
          "tool",
          "credential",
          "host",
          "service",
          "model",
          "other",
        ])
      )
    ),
    name: Schema.String.check(Schema.isMaxLength(128)),
  }),
  true
);

export type ThingValue = typeof Thing.Type;

export const Main = Runtime.lexObject(
  Schema.Struct({
    $type: Schema.Literal("sh.mschf.agentgraph.envReport"),
    at: Runtime.lexString({ format: "datetime", type: "string" }).pipe(
      Schema.brand("Lexicon:datetime")
    ),
    error: Schema.String.check(Schema.isMaxLength(1024)),
    fingerprint: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(128))
    ),
    id: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
    lane: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
    ownerHint: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
    project: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
    reporter: Schema.String.check(Schema.isMaxLength(128)),
    run: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
    thing: Thing,
    version: Runtime.lexString({ enum: ["0.1"], type: "string" }).pipe(
      Schema.decodeTo(Schema.Literals(["0.1"]))
    ),
  }),
  true
);

export type MainValue = typeof Main.Type;

export const RecordMetadata = {
  collection: "sh.mschf.agentgraph.envReport",
  key: "tid",
} as const;
