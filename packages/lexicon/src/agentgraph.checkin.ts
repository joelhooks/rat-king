import * as Schema from "effect/Schema";

import * as Runtime from "./runtime.ts";

export const Guess = Runtime.lexObject(
  Schema.Struct({
    model: Schema.String.check(
      Schema.isPattern(/^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)?$/u)
    ),
    packets: Schema.Finite.check(
      Schema.isInt(),
      Schema.isGreaterThanOrEqualTo(1)
    ),
    thinking: Runtime.lexString({
      enum: ["off", "minimal", "low", "medium", "high", "xhigh"],
      type: "string",
    }).pipe(
      Schema.decodeTo(
        Schema.Literals(["off", "minimal", "low", "medium", "high", "xhigh"])
      )
    ),
    workType: Runtime.lexString({
      enum: [
        "bugfix",
        "refactor",
        "investigation",
        "scan",
        "gather",
        "ui",
        "feature",
      ],
      type: "string",
    }).pipe(
      Schema.decodeTo(
        Schema.Literals([
          "bugfix",
          "refactor",
          "investigation",
          "scan",
          "gather",
          "ui",
          "feature",
        ])
      )
    ),
  }),
  true
);

export type GuessValue = typeof Guess.Type;

export const Main = Runtime.lexObject(
  Schema.Struct({
    $type: Schema.Literal("sh.mschf.agentgraph.checkin"),
    brief: Schema.NullOr(Schema.String.check(Schema.isPattern(/^\/[^\s]*$/u))),
    briefMachine: Schema.String.check(
      Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/u)
    ),
    cleanup: Schema.optionalKey(
      Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(
        Schema.isMinLength(0),
        Schema.isMaxLength(9_007_199_254_740_991)
      )
    ),
    critical: Schema.Boolean,
    goal: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(280)),
    guess: Guess,
    mode: Runtime.lexString({ enum: ["ask", "fyi"], type: "string" }).pipe(
      Schema.decodeTo(Schema.Literals(["ask", "fyi"]))
    ),
    note: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1000))),
    project: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/u)),
    repo: Schema.String.check(Schema.isMinLength(1)),
    row: Schema.NullOr(
      Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]{0,31}$/u))
    ),
    supersedes: Schema.optionalKey(Schema.String),
    version: Runtime.lexString({ enum: ["0.1"], type: "string" }).pipe(
      Schema.decodeTo(Schema.Literals(["0.1"]))
    ),
    writeScope: Schema.Array(Schema.String).check(
      Schema.isMinLength(0),
      Schema.isMaxLength(9_007_199_254_740_991)
    ),
  }),
  true
);

export type MainValue = typeof Main.Type;

export const RecordMetadata = {
  collection: "sh.mschf.agentgraph.checkin",
  key: "tid",
} as const;
