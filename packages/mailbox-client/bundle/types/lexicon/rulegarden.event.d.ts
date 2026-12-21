import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Agree: Runtime.LexObject<Schema.Struct<{
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly by: Schema.String;
    readonly findingId: Schema.String;
    readonly kind: Schema.compose<Schema.Literals<readonly ["agree"]>, Schema.String>;
    readonly text: Schema.NullOr<Schema.String>;
}>>;
export type AgreeValue = typeof Agree.Type;
export declare const Comment: Runtime.LexObject<Schema.Struct<{
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly by: Schema.String;
    readonly findingId: Schema.String;
    readonly kind: Schema.compose<Schema.Literals<readonly ["comment"]>, Schema.String>;
    readonly text: Schema.String;
}>>;
export type CommentValue = typeof Comment.Type;
export declare const Dispute: Runtime.LexObject<Schema.Struct<{
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly by: Schema.String;
    readonly findingId: Schema.String;
    readonly kind: Schema.compose<Schema.Literals<readonly ["dispute"]>, Schema.String>;
    readonly source: Runtime.LexObject<Schema.Struct<{
        readonly host: Schema.String;
        readonly line: Schema.Int;
        readonly path: Schema.String;
        readonly quote: Schema.String;
        readonly sha256: Schema.String;
    }>>;
    readonly text: Schema.String;
}>>;
export type DisputeValue = typeof Dispute.Type;
export declare const Duplicate: Runtime.LexObject<Schema.Struct<{
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly by: Schema.String;
    readonly findingId: Schema.String;
    readonly kind: Schema.compose<Schema.Literals<readonly ["duplicate"]>, Schema.String>;
    readonly of: Schema.String;
}>>;
export type DuplicateValue = typeof Duplicate.Type;
export declare const Evidence: Runtime.LexObject<Schema.Struct<{
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly by: Schema.String;
    readonly findingId: Schema.String;
    readonly kind: Schema.compose<Schema.Literals<readonly ["evidence"]>, Schema.String>;
    readonly source: Schema.NullOr<Runtime.LexObject<Schema.Struct<{
        readonly host: Schema.String;
        readonly line: Schema.Int;
        readonly path: Schema.String;
        readonly quote: Schema.String;
        readonly sha256: Schema.String;
    }>>>;
    readonly text: Schema.String;
}>>;
export type EvidenceValue = typeof Evidence.Type;
export declare const Fixed: Runtime.LexObject<Schema.Struct<{
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly by: Schema.String;
    readonly commit: Schema.String;
    readonly findingId: Schema.String;
    readonly kind: Schema.compose<Schema.Literals<readonly ["fixed"]>, Schema.String>;
    readonly repo: Schema.String;
    readonly text: Schema.NullOr<Schema.String>;
}>>;
export type FixedValue = typeof Fixed.Type;
export declare const Main: Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.mschf.rulegarden.event">;
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly by: Schema.String;
    readonly findingId: Schema.String;
    readonly kind: Schema.compose<Schema.Literals<readonly ["agree"]>, Schema.String>;
    readonly text: Schema.NullOr<Schema.String>;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.mschf.rulegarden.event">;
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly by: Schema.String;
    readonly findingId: Schema.String;
    readonly kind: Schema.compose<Schema.Literals<readonly ["dispute"]>, Schema.String>;
    readonly source: Runtime.LexObject<Schema.Struct<{
        readonly host: Schema.String;
        readonly line: Schema.Int;
        readonly path: Schema.String;
        readonly quote: Schema.String;
        readonly sha256: Schema.String;
    }>>;
    readonly text: Schema.String;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.mschf.rulegarden.event">;
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly by: Schema.String;
    readonly findingId: Schema.String;
    readonly kind: Schema.compose<Schema.Literals<readonly ["evidence"]>, Schema.String>;
    readonly source: Schema.NullOr<Runtime.LexObject<Schema.Struct<{
        readonly host: Schema.String;
        readonly line: Schema.Int;
        readonly path: Schema.String;
        readonly quote: Schema.String;
        readonly sha256: Schema.String;
    }>>>;
    readonly text: Schema.String;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.mschf.rulegarden.event">;
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly by: Schema.String;
    readonly findingId: Schema.String;
    readonly kind: Schema.compose<Schema.Literals<readonly ["comment"]>, Schema.String>;
    readonly text: Schema.String;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.mschf.rulegarden.event">;
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly by: Schema.String;
    readonly commit: Schema.String;
    readonly findingId: Schema.String;
    readonly kind: Schema.compose<Schema.Literals<readonly ["fixed"]>, Schema.String>;
    readonly repo: Schema.String;
    readonly text: Schema.NullOr<Schema.String>;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.mschf.rulegarden.event">;
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly by: Schema.String;
    readonly findingId: Schema.String;
    readonly kind: Schema.compose<Schema.Literals<readonly ["wontfix"]>, Schema.String>;
    readonly text: Schema.String;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.mschf.rulegarden.event">;
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly by: Schema.String;
    readonly findingId: Schema.String;
    readonly kind: Schema.compose<Schema.Literals<readonly ["reopen"]>, Schema.String>;
    readonly text: Schema.String;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.mschf.rulegarden.event">;
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly by: Schema.String;
    readonly findingId: Schema.String;
    readonly kind: Schema.compose<Schema.Literals<readonly ["duplicate"]>, Schema.String>;
    readonly of: Schema.String;
}>>]>;
export type MainValue = typeof Main.Type;
export declare const RecordMetadata: {
    readonly collection: "sh.mschf.rulegarden.event";
    readonly key: "tid";
};
export declare const Reopen: Runtime.LexObject<Schema.Struct<{
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly by: Schema.String;
    readonly findingId: Schema.String;
    readonly kind: Schema.compose<Schema.Literals<readonly ["reopen"]>, Schema.String>;
    readonly text: Schema.String;
}>>;
export type ReopenValue = typeof Reopen.Type;
export declare const Wontfix: Runtime.LexObject<Schema.Struct<{
    readonly at: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly by: Schema.String;
    readonly findingId: Schema.String;
    readonly kind: Schema.compose<Schema.Literals<readonly ["wontfix"]>, Schema.String>;
    readonly text: Schema.String;
}>>;
export type WontfixValue = typeof Wontfix.Type;
