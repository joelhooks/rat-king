import * as Schema from "effect/Schema";

import * as Runtime from "./runtime.ts";

export const Asker = Runtime.lexObject(
  Schema.Struct({ messageId: Schema.String, name: Schema.String })
);

export type AskerValue = typeof Asker.Type;

export const Option = Runtime.lexObject(
  Schema.Struct({
    id: Schema.String,
    label: Schema.String,
    outcome: Schema.String,
  })
);

export type OptionValue = typeof Option.Type;

export const Choice = Runtime.lexObject(
  Schema.Struct({
    key: Schema.String,
    label: Schema.String,
    options: Schema.Array(Option).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(9_007_199_254_740_991)
    ),
    suggest: Schema.String,
  })
);

export type ChoiceValue = typeof Choice.Type;

export const Guard = Runtime.lexObject(
  Schema.Struct({
    class: Runtime.lexString({
      enum: ["money", "signature", "outward"],
      type: "string",
    }).pipe(
      Schema.decodeTo(Schema.Literals(["money", "signature", "outward"]))
    ),
    specifics: Schema.String,
  })
);

export type GuardValue = typeof Guard.Type;

export const Reversible = Runtime.lexObject(
  Schema.Struct({ value: Schema.Boolean, why: Schema.String })
);

export type ReversibleValue = typeof Reversible.Type;

export const Row = Runtime.lexObject(
  Schema.Struct({ label: Schema.String, on: Schema.Boolean, v: Schema.String })
);

export type RowValue = typeof Row.Type;

export const Rows = Runtime.lexObject(
  Schema.Struct({
    items: Schema.Array(Row).check(
      Schema.isMinLength(0),
      Schema.isMaxLength(9_007_199_254_740_991)
    ),
    key: Schema.String,
    label: Schema.String,
  })
);

export type RowsValue = typeof Rows.Type;

export const Main = Runtime.lexObject(
  Schema.Struct({
    $type: Schema.Literal("sh.mschf.ratking.desk.item"),
    asker: Schema.optionalKey(Asker),
    assumes: Schema.optionalKey(
      Schema.Array(Schema.String).check(
        Schema.isMinLength(0),
        Schema.isMaxLength(8)
      )
    ),
    audience: Schema.optionalKey(
      Runtime.lexString({
        description: "Who may see the item. Absent means joel-only.",
        enum: ["joel-only", "family-ok"],
        type: "string",
      }).pipe(Schema.decodeTo(Schema.Literals(["joel-only", "family-ok"])))
    ),
    body: Schema.String,
    choices: Schema.Array(Choice).check(
      Schema.isMinLength(0),
      Schema.isMaxLength(9_007_199_254_740_991)
    ),
    createdAt: Runtime.lexString({ format: "datetime", type: "string" }).pipe(
      Schema.brand("Lexicon:datetime")
    ),
    default: Schema.optionalKey(
      Runtime.lexString({
        description:
          "Key of the option taken when the item lapses unanswered. Absent means later: defer, never act. A choice's suggest is a label only and never becomes a default.",
        type: "string",
      })
    ),
    dueBy: Schema.optionalKey(
      Runtime.lexString({ format: "datetime", type: "string" }).pipe(
        Schema.brand("Lexicon:datetime")
      )
    ),
    guard: Schema.optionalKey(Guard),
    itemId: Schema.String,
    kind: Runtime.lexString({
      enum: ["decision", "approval", "blocked", "done", "fyi"],
      type: "string",
    }).pipe(
      Schema.decodeTo(
        Schema.Literals(["decision", "approval", "blocked", "done", "fyi"])
      )
    ),
    project: Schema.String,
    refs: Schema.Array(Schema.String).check(
      Schema.isMinLength(0),
      Schema.isMaxLength(9_007_199_254_740_991)
    ),
    reversible: Schema.optionalKey(Reversible),
    rows: Schema.optionalKey(Rows),
    stakes: Schema.optionalKey(
      Runtime.lexString({
        description: "One line: the cost of getting it wrong.",
        type: "string",
      }).check(Schema.isPattern(/^[^\r\n]*$/u))
    ),
    supersedes: Schema.optionalKey(Schema.String),
    title: Schema.String,
    urgency: Schema.optionalKey(
      Runtime.lexString({
        enum: ["now", "today", "later"],
        type: "string",
      }).pipe(Schema.decodeTo(Schema.Literals(["now", "today", "later"])))
    ),
    why: Schema.String,
  })
);

export type MainValue = typeof Main.Type;

export const RecordMetadata = {
  collection: "sh.mschf.ratking.desk.item",
  key: "tid",
} as const;
