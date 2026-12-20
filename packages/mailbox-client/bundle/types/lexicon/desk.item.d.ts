import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Asker: Schema.StructWithRest<Schema.Struct<{
    readonly messageId: Schema.String;
    readonly name: Schema.String;
}>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
export type AskerValue = typeof Asker.Type;
export declare const Option: Schema.StructWithRest<Schema.Struct<{
    readonly id: Schema.String;
    readonly label: Schema.String;
    readonly outcome: Schema.String;
}>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
export type OptionValue = typeof Option.Type;
export declare const Choice: Schema.StructWithRest<Schema.Struct<{
    readonly key: Schema.String;
    readonly label: Schema.String;
    readonly options: Schema.$Array<Schema.StructWithRest<Schema.Struct<{
        readonly id: Schema.String;
        readonly label: Schema.String;
        readonly outcome: Schema.String;
    }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>>;
    readonly suggest: Schema.String;
}>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
export type ChoiceValue = typeof Choice.Type;
export declare const Guard: Schema.StructWithRest<Schema.Struct<{
    readonly class: Schema.compose<Schema.Literals<readonly ["money", "signature", "outward"]>, Schema.String>;
    readonly specifics: Schema.String;
}>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
export type GuardValue = typeof Guard.Type;
export declare const Reversible: Schema.StructWithRest<Schema.Struct<{
    readonly value: Schema.Boolean;
    readonly why: Schema.String;
}>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
export type ReversibleValue = typeof Reversible.Type;
export declare const Row: Schema.StructWithRest<Schema.Struct<{
    readonly label: Schema.String;
    readonly on: Schema.Boolean;
    readonly v: Schema.String;
}>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
export type RowValue = typeof Row.Type;
export declare const Rows: Schema.StructWithRest<Schema.Struct<{
    readonly items: Schema.$Array<Schema.StructWithRest<Schema.Struct<{
        readonly label: Schema.String;
        readonly on: Schema.Boolean;
        readonly v: Schema.String;
    }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>>;
    readonly key: Schema.String;
    readonly label: Schema.String;
}>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
export type RowsValue = typeof Rows.Type;
export declare const Main: Schema.StructWithRest<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.mschf.ratking.desk.item">;
    readonly asker: Schema.optionalKey<Schema.StructWithRest<Schema.Struct<{
        readonly messageId: Schema.String;
        readonly name: Schema.String;
    }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>>;
    readonly assumes: Schema.optionalKey<Schema.$Array<Schema.String>>;
    readonly audience: Schema.optionalKey<Schema.compose<Schema.Literals<readonly ["joel-only", "family-ok"]>, Schema.String>>;
    readonly body: Schema.String;
    readonly choices: Schema.$Array<Schema.StructWithRest<Schema.Struct<{
        readonly key: Schema.String;
        readonly label: Schema.String;
        readonly options: Schema.$Array<Schema.StructWithRest<Schema.Struct<{
            readonly id: Schema.String;
            readonly label: Schema.String;
            readonly outcome: Schema.String;
        }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>>;
        readonly suggest: Schema.String;
    }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>>;
    readonly createdAt: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly default: Schema.optionalKey<Schema.String>;
    readonly dueBy: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    readonly guard: Schema.optionalKey<Schema.StructWithRest<Schema.Struct<{
        readonly class: Schema.compose<Schema.Literals<readonly ["money", "signature", "outward"]>, Schema.String>;
        readonly specifics: Schema.String;
    }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>>;
    readonly itemId: Schema.String;
    readonly kind: Schema.compose<Schema.Literals<readonly ["decision", "approval", "blocked", "done", "fyi"]>, Schema.String>;
    readonly project: Schema.String;
    readonly refs: Schema.$Array<Schema.String>;
    readonly reversible: Schema.optionalKey<Schema.StructWithRest<Schema.Struct<{
        readonly value: Schema.Boolean;
        readonly why: Schema.String;
    }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>>;
    readonly rows: Schema.optionalKey<Schema.StructWithRest<Schema.Struct<{
        readonly items: Schema.$Array<Schema.StructWithRest<Schema.Struct<{
            readonly label: Schema.String;
            readonly on: Schema.Boolean;
            readonly v: Schema.String;
        }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>>;
        readonly key: Schema.String;
        readonly label: Schema.String;
    }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>>;
    readonly stakes: Schema.optionalKey<Schema.String>;
    readonly supersedes: Schema.optionalKey<Schema.String>;
    readonly title: Schema.String;
    readonly urgency: Schema.optionalKey<Schema.compose<Schema.Literals<readonly ["now", "today", "later"]>, Schema.String>>;
    readonly why: Schema.String;
}>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
export type MainValue = typeof Main.Type;
export declare const RecordMetadata: {
    readonly collection: "sh.mschf.ratking.desk.item";
    readonly key: "tid";
};
