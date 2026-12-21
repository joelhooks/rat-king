import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Params: Schema.Undefined;
export type ParamsValue = typeof Params.Type;
export declare const Input: Runtime.LexObject<Schema.Struct<{
    readonly atSeq: Schema.Int;
    readonly desk: Schema.brand<Schema.String, "Lexicon:did">;
    readonly fromDid: Schema.brand<Schema.String, "Lexicon:did">;
}>>;
export type InputValue = typeof Input.Type;
export declare const Output: Runtime.LexObject<Schema.Struct<{
    readonly atSeq: Schema.Int;
    readonly copied: Schema.Int;
    readonly deliveredThrough: Schema.Int;
    readonly desk: Schema.brand<Schema.String, "Lexicon:did">;
    readonly fromDid: Schema.brand<Schema.String, "Lexicon:did">;
}>>;
export type OutputValue = typeof Output.Type;
export declare const ErrorBody: Runtime.LexObject<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>>;
export type ErrorBodyValue = typeof ErrorBody.Type;
export declare const KnownErrors: readonly ["InvalidRequest", "AuthRequired", "Forbidden", "DeskNotEmpty", "MailboxUnavailable"];
export type KnownError = (typeof KnownErrors)[number];
export declare const isKnownError: (value: string) => value is KnownError;
export declare const Method: {
    readonly defaults: {};
    readonly error: Runtime.LexObject<Schema.Struct<{
        readonly error: Schema.String;
        readonly message: Schema.optionalKey<Schema.String>;
    }>>;
    readonly input: Runtime.LexObject<Schema.Struct<{
        readonly atSeq: Schema.Int;
        readonly desk: Schema.brand<Schema.String, "Lexicon:did">;
        readonly fromDid: Schema.brand<Schema.String, "Lexicon:did">;
    }>>;
    readonly inputEncoding: "application/json";
    readonly method: "POST";
    readonly nsid: "sh.mschf.ratking.desk.fork";
    readonly output: Runtime.LexObject<Schema.Struct<{
        readonly atSeq: Schema.Int;
        readonly copied: Schema.Int;
        readonly deliveredThrough: Schema.Int;
        readonly desk: Schema.brand<Schema.String, "Lexicon:did">;
        readonly fromDid: Schema.brand<Schema.String, "Lexicon:did">;
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Schema.Undefined;
    readonly path: "/xrpc/sh.mschf.ratking.desk.fork";
};
