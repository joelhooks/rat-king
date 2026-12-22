import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Name: Schema.String;
export type NameValue = typeof Name.Type;
export declare const Digest: Runtime.LexObject<Schema.Struct<{
    readonly minutes: Schema.Int;
    readonly name: Schema.String;
}>>;
export type DigestValue = typeof Digest.Type;
export declare const Group: Runtime.LexObject<Schema.Struct<{
    readonly group: Schema.String;
}>>;
export type GroupValue = typeof Group.Type;
export declare const Jev: Runtime.LexObject<Schema.Struct<{
    readonly judgment: Schema.String;
    readonly laterBp: Schema.Int;
    readonly nowBp: Schema.Int;
}>>;
export type JevValue = typeof Jev.Type;
export declare const Model: Runtime.LexObject<Schema.Struct<{
    readonly body: Schema.compose<Schema.Literals<readonly ["never", "summary", "full"]>, Schema.String>;
    readonly jev: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
        readonly judgment: Schema.String;
        readonly laterBp: Schema.Int;
        readonly nowBp: Schema.Int;
    }>>>;
    readonly kind: Schema.compose<Schema.Literals<readonly ["none", "jev", "service"]>, Schema.String>;
    readonly service: Schema.optionalKey<Schema.String>;
    readonly timeoutMs: Schema.Int;
}>>;
export type ModelValue = typeof Model.Type;
export declare const Match: Runtime.LexObject<Schema.Struct<{
    readonly from: Schema.optionalKey<Schema.String>;
    readonly project: Schema.optionalKey<Schema.String>;
    readonly type: Schema.optionalKey<Schema.String>;
}>>;
export type MatchValue = typeof Match.Type;
export declare const Rule: Runtime.LexObject<Schema.Struct<{
    readonly id: Schema.String;
    readonly match: Runtime.LexObject<Schema.Struct<{
        readonly from: Schema.optionalKey<Schema.String>;
        readonly project: Schema.optionalKey<Schema.String>;
        readonly type: Schema.optionalKey<Schema.String>;
    }>>;
    readonly minutes: Schema.optionalKey<Schema.Int>;
    readonly note: Schema.optionalKey<Schema.String>;
    readonly route: Schema.compose<Schema.Literals<readonly ["wake", "quiet", "digest", "hide"]>, Schema.String>;
    readonly until: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
}>>;
export type RuleValue = typeof Rule.Type;
export declare const Main: Runtime.LexObject<Schema.Struct<{
    readonly allow: Schema.$Array<Schema.String>;
    readonly digest: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
        readonly minutes: Schema.Int;
        readonly name: Schema.String;
    }>>>>;
    readonly forward: Schema.$Array<Schema.String>;
    readonly log: Schema.Boolean;
    readonly model: Runtime.LexObject<Schema.Struct<{
        readonly body: Schema.compose<Schema.Literals<readonly ["never", "summary", "full"]>, Schema.String>;
        readonly jev: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
            readonly judgment: Schema.String;
            readonly laterBp: Schema.Int;
            readonly nowBp: Schema.Int;
        }>>>;
        readonly kind: Schema.compose<Schema.Literals<readonly ["none", "jev", "service"]>, Schema.String>;
        readonly service: Schema.optionalKey<Schema.String>;
        readonly timeoutMs: Schema.Int;
    }>>;
    readonly mute: Schema.$Array<Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
        readonly $type: Schema.Literal<"sh.mschf.ratking.attention.prefs#thread">;
        readonly thread: Schema.String;
    }>>, Runtime.LexObject<Schema.Struct<{
        readonly $type: Schema.Literal<"sh.mschf.ratking.attention.prefs#group">;
        readonly group: Schema.String;
    }>>]>>;
    readonly refuse: Schema.$Array<Schema.String>;
    readonly rules: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
        readonly id: Schema.String;
        readonly match: Runtime.LexObject<Schema.Struct<{
            readonly from: Schema.optionalKey<Schema.String>;
            readonly project: Schema.optionalKey<Schema.String>;
            readonly type: Schema.optionalKey<Schema.String>;
        }>>;
        readonly minutes: Schema.optionalKey<Schema.Int>;
        readonly note: Schema.optionalKey<Schema.String>;
        readonly route: Schema.compose<Schema.Literals<readonly ["wake", "quiet", "digest", "hide"]>, Schema.String>;
        readonly until: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    }>>>>;
    readonly version: Schema.compose<Schema.Literal<"0.1">, Schema.String>;
}>>;
export type MainValue = typeof Main.Type;
export declare const Thread: Runtime.LexObject<Schema.Struct<{
    readonly thread: Schema.String;
}>>;
export type ThreadValue = typeof Thread.Type;
