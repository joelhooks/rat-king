import * as Schema from "effect/Schema";

import * as RulegardenFinding from "./rulegarden.finding.ts";
import * as Runtime from "./runtime.ts";

export const Agree = Runtime.lexObject(
  Schema.Struct({
    at: Runtime.lexString({ format: "datetime", type: "string" })
      .check(Schema.isMinLength(1), Schema.isMaxLength(40))
      .pipe(Schema.brand("Lexicon:datetime")),
    by: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    findingId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
    kind: Runtime.lexString({ enum: ["agree"], type: "string" }).pipe(
      Schema.decodeTo(Schema.Literals(["agree"]))
    ),
    text: Schema.NullOr(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1200))
    ),
  }),
  true
);

export type AgreeValue = typeof Agree.Type;

export const Comment = Runtime.lexObject(
  Schema.Struct({
    at: Runtime.lexString({ format: "datetime", type: "string" })
      .check(Schema.isMinLength(1), Schema.isMaxLength(40))
      .pipe(Schema.brand("Lexicon:datetime")),
    by: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    findingId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
    kind: Runtime.lexString({ enum: ["comment"], type: "string" }).pipe(
      Schema.decodeTo(Schema.Literals(["comment"]))
    ),
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1200)),
  }),
  true
);

export type CommentValue = typeof Comment.Type;

export const Dispute = Runtime.lexObject(
  Schema.Struct({
    at: Runtime.lexString({ format: "datetime", type: "string" })
      .check(Schema.isMinLength(1), Schema.isMaxLength(40))
      .pipe(Schema.brand("Lexicon:datetime")),
    by: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    findingId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
    kind: Runtime.lexString({ enum: ["dispute"], type: "string" }).pipe(
      Schema.decodeTo(Schema.Literals(["dispute"]))
    ),
    source: RulegardenFinding.Source,
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1200)),
  }),
  true
);

export type DisputeValue = typeof Dispute.Type;

export const Duplicate = Runtime.lexObject(
  Schema.Struct({
    at: Runtime.lexString({ format: "datetime", type: "string" })
      .check(Schema.isMinLength(1), Schema.isMaxLength(40))
      .pipe(Schema.brand("Lexicon:datetime")),
    by: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    findingId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
    kind: Runtime.lexString({ enum: ["duplicate"], type: "string" }).pipe(
      Schema.decodeTo(Schema.Literals(["duplicate"]))
    ),
    of: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
  }),
  true
);

export type DuplicateValue = typeof Duplicate.Type;

export const Evidence = Runtime.lexObject(
  Schema.Struct({
    at: Runtime.lexString({ format: "datetime", type: "string" })
      .check(Schema.isMinLength(1), Schema.isMaxLength(40))
      .pipe(Schema.brand("Lexicon:datetime")),
    by: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    findingId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
    kind: Runtime.lexString({ enum: ["evidence"], type: "string" }).pipe(
      Schema.decodeTo(Schema.Literals(["evidence"]))
    ),
    source: Schema.NullOr(RulegardenFinding.Source),
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1200)),
  }),
  true
);

export type EvidenceValue = typeof Evidence.Type;

export const Fixed = Runtime.lexObject(
  Schema.Struct({
    at: Runtime.lexString({ format: "datetime", type: "string" })
      .check(Schema.isMinLength(1), Schema.isMaxLength(40))
      .pipe(Schema.brand("Lexicon:datetime")),
    by: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    commit: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
    findingId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
    kind: Runtime.lexString({ enum: ["fixed"], type: "string" }).pipe(
      Schema.decodeTo(Schema.Literals(["fixed"]))
    ),
    repo: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    text: Schema.NullOr(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1200))
    ),
  }),
  true
);

export type FixedValue = typeof Fixed.Type;

export const Main = Schema.Union([
  Runtime.lexObject(
    Schema.Struct({
      $type: Schema.Literal("sh.mschf.rulegarden.event"),
      at: Runtime.lexString({ format: "datetime", type: "string" })
        .check(Schema.isMinLength(1), Schema.isMaxLength(40))
        .pipe(Schema.brand("Lexicon:datetime")),
      by: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      findingId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
      kind: Runtime.lexString({ enum: ["agree"], type: "string" }).pipe(
        Schema.decodeTo(Schema.Literals(["agree"]))
      ),
      text: Schema.NullOr(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1200))
      ),
    }),
    true
  ),
  Runtime.lexObject(
    Schema.Struct({
      $type: Schema.Literal("sh.mschf.rulegarden.event"),
      at: Runtime.lexString({ format: "datetime", type: "string" })
        .check(Schema.isMinLength(1), Schema.isMaxLength(40))
        .pipe(Schema.brand("Lexicon:datetime")),
      by: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      findingId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
      kind: Runtime.lexString({ enum: ["dispute"], type: "string" }).pipe(
        Schema.decodeTo(Schema.Literals(["dispute"]))
      ),
      source: RulegardenFinding.Source,
      text: Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(1200)
      ),
    }),
    true
  ),
  Runtime.lexObject(
    Schema.Struct({
      $type: Schema.Literal("sh.mschf.rulegarden.event"),
      at: Runtime.lexString({ format: "datetime", type: "string" })
        .check(Schema.isMinLength(1), Schema.isMaxLength(40))
        .pipe(Schema.brand("Lexicon:datetime")),
      by: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      findingId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
      kind: Runtime.lexString({ enum: ["evidence"], type: "string" }).pipe(
        Schema.decodeTo(Schema.Literals(["evidence"]))
      ),
      source: Schema.NullOr(RulegardenFinding.Source),
      text: Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(1200)
      ),
    }),
    true
  ),
  Runtime.lexObject(
    Schema.Struct({
      $type: Schema.Literal("sh.mschf.rulegarden.event"),
      at: Runtime.lexString({ format: "datetime", type: "string" })
        .check(Schema.isMinLength(1), Schema.isMaxLength(40))
        .pipe(Schema.brand("Lexicon:datetime")),
      by: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      findingId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
      kind: Runtime.lexString({ enum: ["comment"], type: "string" }).pipe(
        Schema.decodeTo(Schema.Literals(["comment"]))
      ),
      text: Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(1200)
      ),
    }),
    true
  ),
  Runtime.lexObject(
    Schema.Struct({
      $type: Schema.Literal("sh.mschf.rulegarden.event"),
      at: Runtime.lexString({ format: "datetime", type: "string" })
        .check(Schema.isMinLength(1), Schema.isMaxLength(40))
        .pipe(Schema.brand("Lexicon:datetime")),
      by: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      commit: Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(120)
      ),
      findingId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
      kind: Runtime.lexString({ enum: ["fixed"], type: "string" }).pipe(
        Schema.decodeTo(Schema.Literals(["fixed"]))
      ),
      repo: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      text: Schema.NullOr(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1200))
      ),
    }),
    true
  ),
  Runtime.lexObject(
    Schema.Struct({
      $type: Schema.Literal("sh.mschf.rulegarden.event"),
      at: Runtime.lexString({ format: "datetime", type: "string" })
        .check(Schema.isMinLength(1), Schema.isMaxLength(40))
        .pipe(Schema.brand("Lexicon:datetime")),
      by: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      findingId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
      kind: Runtime.lexString({ enum: ["wontfix"], type: "string" }).pipe(
        Schema.decodeTo(Schema.Literals(["wontfix"]))
      ),
      text: Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(1200)
      ),
    }),
    true
  ),
  Runtime.lexObject(
    Schema.Struct({
      $type: Schema.Literal("sh.mschf.rulegarden.event"),
      at: Runtime.lexString({ format: "datetime", type: "string" })
        .check(Schema.isMinLength(1), Schema.isMaxLength(40))
        .pipe(Schema.brand("Lexicon:datetime")),
      by: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      findingId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
      kind: Runtime.lexString({ enum: ["reopen"], type: "string" }).pipe(
        Schema.decodeTo(Schema.Literals(["reopen"]))
      ),
      text: Schema.String.check(
        Schema.isMinLength(1),
        Schema.isMaxLength(1200)
      ),
    }),
    true
  ),
  Runtime.lexObject(
    Schema.Struct({
      $type: Schema.Literal("sh.mschf.rulegarden.event"),
      at: Runtime.lexString({ format: "datetime", type: "string" })
        .check(Schema.isMinLength(1), Schema.isMaxLength(40))
        .pipe(Schema.brand("Lexicon:datetime")),
      by: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      findingId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
      kind: Runtime.lexString({ enum: ["duplicate"], type: "string" }).pipe(
        Schema.decodeTo(Schema.Literals(["duplicate"]))
      ),
      of: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
    }),
    true
  ),
]);

export type MainValue = typeof Main.Type;

export const RecordMetadata = {
  collection: "sh.mschf.rulegarden.event",
  key: "tid",
} as const;

export const Reopen = Runtime.lexObject(
  Schema.Struct({
    at: Runtime.lexString({ format: "datetime", type: "string" })
      .check(Schema.isMinLength(1), Schema.isMaxLength(40))
      .pipe(Schema.brand("Lexicon:datetime")),
    by: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    findingId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
    kind: Runtime.lexString({ enum: ["reopen"], type: "string" }).pipe(
      Schema.decodeTo(Schema.Literals(["reopen"]))
    ),
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1200)),
  }),
  true
);

export type ReopenValue = typeof Reopen.Type;

export const Wontfix = Runtime.lexObject(
  Schema.Struct({
    at: Runtime.lexString({ format: "datetime", type: "string" })
      .check(Schema.isMinLength(1), Schema.isMaxLength(40))
      .pipe(Schema.brand("Lexicon:datetime")),
    by: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    findingId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u)),
    kind: Runtime.lexString({ enum: ["wontfix"], type: "string" }).pipe(
      Schema.decodeTo(Schema.Literals(["wontfix"]))
    ),
    text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1200)),
  }),
  true
);

export type WontfixValue = typeof Wontfix.Type;
