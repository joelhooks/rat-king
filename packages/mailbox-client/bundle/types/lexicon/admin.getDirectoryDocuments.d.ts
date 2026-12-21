import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Params: Schema.Undefined;
export type ParamsValue = typeof Params.Type;
export declare const Input: Runtime.LexObject<Schema.Struct<{
    readonly dids: Schema.$Array<Schema.brand<Schema.String, "Lexicon:did">>;
}>>;
export type InputValue = typeof Input.Type;
export declare const Output: Runtime.LexObject<Schema.Struct<{
    readonly documents: Schema.$Array<Runtime.LexObject<Schema.Struct<{
        readonly authentication: Schema.$Array<Schema.String>;
        readonly id: Schema.brand<Schema.String, "Lexicon:did">;
        readonly keyAgreement: Schema.$Array<Schema.String>;
        readonly verificationMethod: Schema.$Array<Runtime.LexObject<Schema.Struct<{
            readonly controller: Schema.String;
            readonly id: Schema.String;
            readonly publicKeyJwk: Runtime.LexObject<Schema.Struct<{
                readonly crv: Schema.compose<Schema.Literal<"P-256">, Schema.String>;
                readonly kty: Schema.compose<Schema.Literal<"EC">, Schema.String>;
                readonly x: Schema.String;
                readonly y: Schema.String;
            }>>;
        }>>>;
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
    }>>;
    readonly inputEncoding: "application/json";
    readonly method: "POST";
    readonly nsid: "sh.mschf.ratking.admin.getDirectoryDocuments";
    readonly output: Runtime.LexObject<Schema.Struct<{
        readonly documents: Schema.$Array<Runtime.LexObject<Schema.Struct<{
            readonly authentication: Schema.$Array<Schema.String>;
            readonly id: Schema.brand<Schema.String, "Lexicon:did">;
            readonly keyAgreement: Schema.$Array<Schema.String>;
            readonly verificationMethod: Schema.$Array<Runtime.LexObject<Schema.Struct<{
                readonly controller: Schema.String;
                readonly id: Schema.String;
                readonly publicKeyJwk: Runtime.LexObject<Schema.Struct<{
                    readonly crv: Schema.compose<Schema.Literal<"P-256">, Schema.String>;
                    readonly kty: Schema.compose<Schema.Literal<"EC">, Schema.String>;
                    readonly x: Schema.String;
                    readonly y: Schema.String;
                }>>;
            }>>>;
        }>>>;
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Schema.Undefined;
    readonly path: "/xrpc/sh.mschf.ratking.admin.getDirectoryDocuments";
};
