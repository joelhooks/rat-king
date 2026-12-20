import * as Schema from "effect/Schema";

import * as Runtime from "./runtime.ts";

export const Asker = Schema.StructWithRest(
  Schema.Struct({
    messageId: Runtime.lexString({ type: "string" }),
    name: Runtime.lexString({ type: "string" }),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
);

export type AskerValue = typeof Asker.Type;

export const Option = Schema.StructWithRest(
  Schema.Struct({
    id: Runtime.lexString({ type: "string" }),
    label: Runtime.lexString({ type: "string" }),
    outcome: Runtime.lexString({ type: "string" }),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
);

export type OptionValue = typeof Option.Type;

export const Choice = Schema.StructWithRest(
  Schema.Struct({
    key: Runtime.lexString({ type: "string" }),
    label: Runtime.lexString({ type: "string" }),
    options: Schema.Array(Option).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(9_007_199_254_740_991)
    ),
    suggest: Runtime.lexString({ type: "string" }),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
);

export type ChoiceValue = typeof Choice.Type;

export const Guard = Schema.StructWithRest(
  Schema.Struct({
    class: Runtime.lexString({
      enum: ["money", "signature", "outward"],
      type: "string",
    }).pipe(
      Schema.decodeTo(Schema.Literals(["money", "signature", "outward"]))
    ),
    specifics: Runtime.lexString({ type: "string" }),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
);

export type GuardValue = typeof Guard.Type;

export const Reversible = Schema.StructWithRest(
  Schema.Struct({
    value: Schema.Boolean,
    why: Runtime.lexString({ type: "string" }),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
);

export type ReversibleValue = typeof Reversible.Type;

export const Row = Schema.StructWithRest(
  Schema.Struct({
    label: Runtime.lexString({ type: "string" }),
    on: Schema.Boolean,
    v: Runtime.lexString({ type: "string" }),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
);

export type RowValue = typeof Row.Type;

export const Rows = Schema.StructWithRest(
  Schema.Struct({
    items: Schema.Array(Row).check(
      Schema.isMinLength(0),
      Schema.isMaxLength(9_007_199_254_740_991)
    ),
    key: Runtime.lexString({ type: "string" }),
    label: Runtime.lexString({ type: "string" }),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
);

export type RowsValue = typeof Rows.Type;

export const Main = Schema.StructWithRest(
  Schema.Struct({
    $type: Schema.Literal("sh.mschf.ratking.desk.item"),
    asker: Schema.optionalKey(Asker),
    assumes: Schema.optionalKey(
      Schema.Array(Runtime.lexString({ type: "string" })).check(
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
    body: Runtime.lexString({ type: "string" }),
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
    itemId: Runtime.lexString({ type: "string" }),
    kind: Runtime.lexString({
      enum: ["decision", "approval", "blocked", "done", "fyi"],
      type: "string",
    }).pipe(
      Schema.decodeTo(
        Schema.Literals(["decision", "approval", "blocked", "done", "fyi"])
      )
    ),
    project: Runtime.lexString({ type: "string" }),
    refs: Schema.Array(Runtime.lexString({ type: "string" })).check(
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
    supersedes: Schema.optionalKey(Runtime.lexString({ type: "string" })),
    title: Runtime.lexString({ type: "string" }),
    urgency: Schema.optionalKey(
      Runtime.lexString({
        enum: ["now", "today", "later"],
        type: "string",
      }).pipe(Schema.decodeTo(Schema.Literals(["now", "today", "later"])))
    ),
    why: Runtime.lexString({ type: "string" }),
  }),
  [Schema.Record(Schema.String, Runtime.Data)]
);

export type MainValue = typeof Main.Type;

export const RecordMetadata = {
  collection: "sh.mschf.ratking.desk.item",
  key: "tid",
} as const;
