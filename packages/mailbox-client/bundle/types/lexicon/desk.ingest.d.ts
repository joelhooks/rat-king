import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Params: Schema.Undefined;
export type ParamsValue = typeof Params.Type;
export declare const Input: Runtime.LexObject<Schema.Struct<{
    readonly desk: Schema.brand<Schema.String, "Lexicon:did">;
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
}>>;
export type InputValue = typeof Input.Type;
export declare const Output: Runtime.LexObject<Schema.Struct<{
    readonly seq: Schema.Int;
    readonly stored: Schema.Boolean;
}>>;
export type OutputValue = typeof Output.Type;
export declare const ErrorBody: Runtime.LexObject<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>>;
export type ErrorBodyValue = typeof ErrorBody.Type;
export declare const KnownErrors: readonly ["InvalidRequest", "AuthRequired", "Forbidden", "CidInvalid", "CidConflict", "ProjectMismatch", "MailboxUnavailable"];
export type KnownError = (typeof KnownErrors)[number];
export declare const isKnownError: (value: string) => value is KnownError;
export declare const Method: {
    readonly defaults: {};
    readonly error: Runtime.LexObject<Schema.Struct<{
        readonly error: Schema.String;
        readonly message: Schema.optionalKey<Schema.String>;
    }>>;
    readonly input: Runtime.LexObject<Schema.Struct<{
        readonly desk: Schema.brand<Schema.String, "Lexicon:did">;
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
    }>>;
    readonly inputEncoding: "application/json";
    readonly method: "POST";
    readonly nsid: "sh.mschf.ratking.desk.ingest";
    readonly output: Runtime.LexObject<Schema.Struct<{
        readonly seq: Schema.Int;
        readonly stored: Schema.Boolean;
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Schema.Undefined;
    readonly path: "/xrpc/sh.mschf.ratking.desk.ingest";
};
