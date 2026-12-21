import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Result: Runtime.LexObject<Schema.Struct<{
    readonly did: Schema.brand<Schema.String, "Lexicon:did">;
    readonly outcome: Schema.compose<Schema.Literals<readonly ["seeded", "present", "conflict", "retired", "noMailboxDocument", "invalid"]>, Schema.String>;
}>>;
export type ResultValue = typeof Result.Type;
export declare const Params: Schema.Undefined;
export type ParamsValue = typeof Params.Type;
export declare const Input: Runtime.LexObject<Schema.Struct<{
    readonly dids: Schema.$Array<Schema.brand<Schema.String, "Lexicon:did">>;
    readonly dryRun: Schema.optionalKey<Schema.Boolean>;
}>>;
export type InputValue = typeof Input.Type;
export declare const Output: Runtime.LexObject<Schema.Struct<{
    readonly results: Schema.$Array<Runtime.LexObject<Schema.Struct<{
        readonly did: Schema.brand<Schema.String, "Lexicon:did">;
        readonly outcome: Schema.compose<Schema.Literals<readonly ["seeded", "present", "conflict", "retired", "noMailboxDocument", "invalid"]>, Schema.String>;
    }>>>;
}>>;
export type OutputValue = typeof Output.Type;
export declare const ErrorBody: Runtime.LexObject<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>>;
export type ErrorBodyValue = typeof ErrorBody.Type;
export declare const KnownErrors: readonly ["InvalidRequest", "AuthRequired", "Forbidden", "MailboxUnavailable"];
export type KnownError = (typeof KnownErrors)[number];
export declare const isKnownError: (value: string) => value is KnownError;
export declare const Method: {
    readonly defaults: {};
    readonly error: Runtime.LexObject<Schema.Struct<{
        readonly error: Schema.String;
        readonly message: Schema.optionalKey<Schema.String>;
    }>>;
    readonly input: Runtime.LexObject<Schema.Struct<{
        readonly dids: Schema.$Array<Schema.brand<Schema.String, "Lexicon:did">>;
        readonly dryRun: Schema.optionalKey<Schema.Boolean>;
    }>>;
    readonly inputEncoding: "application/json";
    readonly method: "POST";
    readonly nsid: "sh.mschf.ratking.admin.seedFromMailbox";
    readonly output: Runtime.LexObject<Schema.Struct<{
        readonly results: Schema.$Array<Runtime.LexObject<Schema.Struct<{
            readonly did: Schema.brand<Schema.String, "Lexicon:did">;
            readonly outcome: Schema.compose<Schema.Literals<readonly ["seeded", "present", "conflict", "retired", "noMailboxDocument", "invalid"]>, Schema.String>;
        }>>>;
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Schema.Undefined;
    readonly path: "/xrpc/sh.mschf.ratking.admin.seedFromMailbox";
};
