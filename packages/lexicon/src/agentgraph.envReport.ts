import * as Schema from "effect/Schema";

import * as Runtime from "./runtime.ts";

export const Thing = Schema.StructWithRest(
  Schema.Struct({
    host: Schema.optionalKey(
      Runtime.lexString({ type: "string" }).check(Schema.isMaxLength(64))
    ),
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
    name: Runtime.lexString({ type: "string" }).check(Schema.isMaxLength(128)),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
).check(
  Schema.makeFilter(
    (value) =>
      Object.keys(value).every((key) => ["host", "kind", "name"].includes(key)),
    { expected: "only allowed keys: host, kind, name" }
  )
);

export type ThingValue = typeof Thing.Type;

export const Main = Schema.StructWithRest(
  Schema.Struct({
    $type: Schema.Literal("sh.mschf.agentgraph.envReport"),
    at: Runtime.lexString({ format: "datetime", type: "string" }).pipe(
      Schema.brand("Lexicon:datetime")
    ),
    error: Runtime.lexString({ type: "string" }).check(
      Schema.isMaxLength(1024)
    ),
    fingerprint: Schema.optionalKey(
      Runtime.lexString({ type: "string" }).check(Schema.isMaxLength(128))
    ),
    id: Schema.optionalKey(
      Runtime.lexString({ type: "string" }).check(Schema.isMaxLength(64))
    ),
    lane: Schema.optionalKey(
      Runtime.lexString({ type: "string" }).check(Schema.isMaxLength(64))
    ),
    ownerHint: Schema.optionalKey(
      Runtime.lexString({ type: "string" }).check(Schema.isMaxLength(128))
    ),
    project: Schema.optionalKey(
      Runtime.lexString({ type: "string" }).check(Schema.isMaxLength(128))
    ),
    reporter: Runtime.lexString({ type: "string" }).check(
      Schema.isMaxLength(128)
    ),
    run: Schema.optionalKey(
      Runtime.lexString({ type: "string" }).check(Schema.isMaxLength(128))
    ),
    thing: Thing,
    version: Runtime.lexString({ enum: ["0.1"], type: "string" }).pipe(
      Schema.decodeTo(Schema.Literals(["0.1"]))
    ),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
).check(
  Schema.makeFilter(
    (value) =>
      Object.keys(value).every((key) =>
        [
          "$type",
          "at",
          "error",
          "fingerprint",
          "id",
          "lane",
          "ownerHint",
          "project",
          "reporter",
          "run",
          "thing",
          "version",
        ].includes(key)
      ),
    {
      expected:
        "only allowed keys: $type, at, error, fingerprint, id, lane, ownerHint, project, reporter, run, thing, version",
    }
  )
);

export type MainValue = typeof Main.Type;

export const RecordMetadata = {
  collection: "sh.mschf.agentgraph.envReport",
  key: "tid",
} as const;
