import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const ByteSlice: Runtime.LexObject<Schema.Struct<{
    readonly byteEnd: Schema.Int;
    readonly byteStart: Schema.Int;
}>>;
export type ByteSliceValue = typeof ByteSlice.Type;
export declare const Facet: Runtime.LexObject<Schema.Struct<{
    readonly features: Schema.$Array<Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
        readonly $type: Schema.Literal<"sh.mschf.ratking.desk.defs#mention">;
        readonly did: Schema.brand<Schema.String, "Lexicon:did">;
    }>>, Runtime.LexObject<Schema.Struct<{
        readonly $type: Schema.String;
    }>>]>>;
    readonly index: Runtime.LexObject<Schema.Struct<{
        readonly byteEnd: Schema.Int;
        readonly byteStart: Schema.Int;
    }>>;
}>>;
export type FacetValue = typeof Facet.Type;
export declare const Mention: Runtime.LexObject<Schema.Struct<{
    readonly did: Schema.brand<Schema.String, "Lexicon:did">;
}>>;
export type MentionValue = typeof Mention.Type;
export declare const StrongRef: Runtime.LexObject<Schema.Struct<{
    readonly cid: Schema.String;
    readonly uri: Schema.String;
}>>;
export type StrongRefValue = typeof StrongRef.Type;
export declare const ReplyRef: Runtime.LexObject<Schema.Struct<{
    readonly parent: Runtime.LexObject<Schema.Struct<{
        readonly cid: Schema.String;
        readonly uri: Schema.String;
    }>>;
    readonly root: Runtime.LexObject<Schema.Struct<{
        readonly cid: Schema.String;
        readonly uri: Schema.String;
    }>>;
}>>;
export type ReplyRefValue = typeof ReplyRef.Type;
export declare const OwnerItem: Runtime.LexObject<Schema.Struct<{
    readonly author: Schema.brand<Schema.String, "Lexicon:did">;
    readonly cid: Schema.String;
    readonly createdAt: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly facets: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
        readonly features: Schema.$Array<Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.Literal<"sh.mschf.ratking.desk.defs#mention">;
            readonly did: Schema.brand<Schema.String, "Lexicon:did">;
        }>>, Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.String;
        }>>]>>;
        readonly index: Runtime.LexObject<Schema.Struct<{
            readonly byteEnd: Schema.Int;
            readonly byteStart: Schema.Int;
        }>>;
    }>>>>;
    readonly kind: Schema.compose<Schema.Literals<readonly ["fyi", "progress", "done", "question", "blocked", "action"]>, Schema.String>;
    readonly lane: Schema.optionalKey<Schema.String>;
    readonly project: Schema.optionalKey<Schema.String>;
    readonly refs: Schema.optionalKey<Schema.$Array<Schema.String>>;
    readonly reply: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
        readonly parent: Runtime.LexObject<Schema.Struct<{
            readonly cid: Schema.String;
            readonly uri: Schema.String;
        }>>;
        readonly root: Runtime.LexObject<Schema.Struct<{
            readonly cid: Schema.String;
            readonly uri: Schema.String;
        }>>;
    }>>>;
    readonly text: Schema.String;
    readonly uri: Schema.String;
}>>;
export type OwnerItemValue = typeof OwnerItem.Type;
export declare const Queued: Runtime.LexObject<Schema.Struct<{
    readonly item: Runtime.LexObject<Schema.Struct<{
        readonly author: Schema.brand<Schema.String, "Lexicon:did">;
        readonly cid: Schema.String;
        readonly createdAt: Schema.brand<Schema.String, "Lexicon:datetime">;
        readonly facets: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
            readonly features: Schema.$Array<Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
                readonly $type: Schema.Literal<"sh.mschf.ratking.desk.defs#mention">;
                readonly did: Schema.brand<Schema.String, "Lexicon:did">;
            }>>, Runtime.LexObject<Schema.Struct<{
                readonly $type: Schema.String;
            }>>]>>;
            readonly index: Runtime.LexObject<Schema.Struct<{
                readonly byteEnd: Schema.Int;
                readonly byteStart: Schema.Int;
            }>>;
        }>>>>;
        readonly kind: Schema.compose<Schema.Literals<readonly ["fyi", "progress", "done", "question", "blocked", "action"]>, Schema.String>;
        readonly lane: Schema.optionalKey<Schema.String>;
        readonly project: Schema.optionalKey<Schema.String>;
        readonly refs: Schema.optionalKey<Schema.$Array<Schema.String>>;
        readonly reply: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
            readonly parent: Runtime.LexObject<Schema.Struct<{
                readonly cid: Schema.String;
                readonly uri: Schema.String;
            }>>;
            readonly root: Runtime.LexObject<Schema.Struct<{
                readonly cid: Schema.String;
                readonly uri: Schema.String;
            }>>;
        }>>>;
        readonly text: Schema.String;
        readonly uri: Schema.String;
    }>>;
    readonly seq: Schema.Int;
}>>;
export type QueuedValue = typeof Queued.Type;
