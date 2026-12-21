import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Params: Schema.Undefined;
export type ParamsValue = typeof Params.Type;
export declare const Input: Runtime.LexObject<Schema.Struct<{
    readonly desk: Schema.brand<Schema.String, "Lexicon:did">;
    readonly project: Schema.String;
}>>;
export type InputValue = typeof Input.Type;
export declare const Output: Runtime.LexObject<Schema.Struct<{
    readonly project: Schema.String;
}>>;
export type OutputValue = typeof Output.Type;
export declare const ErrorBody: Runtime.LexObject<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>>;
export type ErrorBodyValue = typeof ErrorBody.Type;
export declare const KnownErrors: readonly ["InvalidRequest", "AuthRequired", "Forbidden", "ProjectConflict", "MailboxUnavailable"];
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
        readonly project: Schema.String;
    }>>;
    readonly inputEncoding: "application/json";
    readonly method: "POST";
    readonly nsid: "sh.mschf.ratking.desk.bindProject";
    readonly output: Runtime.LexObject<Schema.Struct<{
        readonly project: Schema.String;
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Schema.Undefined;
    readonly path: "/xrpc/sh.mschf.ratking.desk.bindProject";
};
