import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Params: Runtime.LexObject<Schema.Struct<{
    readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
    readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
    readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
}>>;
export type ParamsValue = typeof Params.Type;
export declare const Input: Schema.Undefined;
export type InputValue = typeof Input.Type;
export declare const Output: Runtime.LexObject<Schema.Struct<{
    readonly admittedAt: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly envelopeBytes: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
        readonly $bytes: Schema.Uint8ArrayFromBase64;
    }>, Schema.declareConstructor<{
        readonly $bytes: string;
    }, {
        readonly $bytes: string;
    }, readonly [Schema.Struct<{
        readonly $bytes: Schema.String;
    }>], {
        readonly $bytes: string;
    }>>, never, never>;
}>>;
export type OutputValue = typeof Output.Type;
export declare const ParamsFromQuery: Schema.compose<Runtime.LexObject<Schema.Struct<{
    readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
    readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
    readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly messageId: Schema.String;
    readonly recipientDid: Schema.String;
    readonly senderDid: Schema.String;
}>>>;
export declare const encodeParams: (params: {
    readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
    readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
    readonly senderDid: string & import("effect/Brand").Brand<"Lexicon:did">;
} & Runtime.LexMap) => Effect.Effect<readonly (readonly [string, string])[], Schema.SchemaError, never>;
export declare const decodeParams: (entries: readonly (readonly [string, string])[]) => Effect.Effect<{
    readonly messageId: string & import("effect/Brand").Brand<"Lexicon:tid">;
    readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
    readonly senderDid: string & import("effect/Brand").Brand<"Lexicon:did">;
} & Runtime.LexMap, Schema.SchemaError, never>;
export declare const ErrorBody: Runtime.LexObject<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>>;
export type ErrorBodyValue = typeof ErrorBody.Type;
export declare const KnownErrors: readonly ["InvalidRequest", "AuthRequired", "Forbidden", "AdmissionNotFound", "MailboxUnavailable"];
export type KnownError = (typeof KnownErrors)[number];
export declare const isKnownError: (value: string) => value is KnownError;
export declare const Method: {
    readonly defaults: {};
    readonly error: Runtime.LexObject<Schema.Struct<{
        readonly error: Schema.String;
        readonly message: Schema.optionalKey<Schema.String>;
    }>>;
    readonly input: Schema.Undefined;
    readonly inputEncoding: "";
    readonly method: "GET";
    readonly nsid: "sh.mschf.ratking.mailbox.getAdmission";
    readonly output: Runtime.LexObject<Schema.Struct<{
        readonly admittedAt: Schema.brand<Schema.String, "Lexicon:datetime">;
        readonly envelopeBytes: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
            readonly $bytes: Schema.Uint8ArrayFromBase64;
        }>, Schema.declareConstructor<{
            readonly $bytes: string;
        }, {
            readonly $bytes: string;
        }, readonly [Schema.Struct<{
            readonly $bytes: Schema.String;
        }>], {
            readonly $bytes: string;
        }>>, never, never>;
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Runtime.LexObject<Schema.Struct<{
        readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
        readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
        readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
    }>>;
    readonly path: "/xrpc/sh.mschf.ratking.mailbox.getAdmission";
};
