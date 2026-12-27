import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Params: Runtime.LexObject<Schema.Struct<{
    readonly did: Schema.brand<Schema.String, "Lexicon:did">;
}>>;
export type ParamsValue = typeof Params.Type;
export declare const Input: Schema.Undefined;
export type InputValue = typeof Input.Type;
export declare const Output: Runtime.LexObject<Schema.Struct<{
    readonly directory: Schema.optionalKey<Schema.compose<Schema.Literals<readonly ["projected", "degraded", "bootstrap"]>, Schema.String>>;
    readonly document: Runtime.LexObject<Schema.Struct<{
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
    }>>;
    readonly retired: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
        readonly by: Schema.brand<Schema.String, "Lexicon:did">;
        readonly did: Schema.brand<Schema.String, "Lexicon:did">;
        readonly name: Schema.String;
        readonly observedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        readonly retiredAt: Schema.brand<Schema.String, "Lexicon:datetime">;
        readonly successor: Schema.optionalKey<Schema.String>;
        readonly unread: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
            readonly count: Schema.Int;
            readonly from: Schema.$Array<Runtime.LexObject<Schema.Struct<{
                readonly count: Schema.Int;
                readonly did: Schema.brand<Schema.String, "Lexicon:did">;
            }>>>;
        }>>>;
        readonly updatedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    }>>>;
}>>;
export type OutputValue = typeof Output.Type;
export declare const ParamsFromQuery: Schema.compose<Runtime.LexObject<Schema.Struct<{
    readonly did: Schema.brand<Schema.String, "Lexicon:did">;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly did: Schema.String;
}>>>;
export declare const encodeParams: (params: {
    readonly did: string & import("effect/Brand").Brand<"Lexicon:did">;
} & Runtime.LexMap) => Effect.Effect<readonly (readonly [string, string])[], Schema.SchemaError, never>;
export declare const decodeParams: (entries: readonly (readonly [string, string])[]) => Effect.Effect<{
    readonly did: string & import("effect/Brand").Brand<"Lexicon:did">;
} & Runtime.LexMap, Schema.SchemaError, never>;
export declare const ErrorBody: Runtime.LexObject<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>>;
export type ErrorBodyValue = typeof ErrorBody.Type;
export declare const KnownErrors: readonly ["AuthRequired", "Forbidden", "DocumentNotFound", "NotRegistered", "MailboxUnavailable"];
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
    readonly nsid: "sh.mschf.ratking.mailbox.getPeerDocument";
    readonly output: Runtime.LexObject<Schema.Struct<{
        readonly directory: Schema.optionalKey<Schema.compose<Schema.Literals<readonly ["projected", "degraded", "bootstrap"]>, Schema.String>>;
        readonly document: Runtime.LexObject<Schema.Struct<{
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
        }>>;
        readonly retired: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
            readonly by: Schema.brand<Schema.String, "Lexicon:did">;
            readonly did: Schema.brand<Schema.String, "Lexicon:did">;
            readonly name: Schema.String;
            readonly observedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
            readonly retiredAt: Schema.brand<Schema.String, "Lexicon:datetime">;
            readonly successor: Schema.optionalKey<Schema.String>;
            readonly unread: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
                readonly count: Schema.Int;
                readonly from: Schema.$Array<Runtime.LexObject<Schema.Struct<{
                    readonly count: Schema.Int;
                    readonly did: Schema.brand<Schema.String, "Lexicon:did">;
                }>>>;
            }>>>;
            readonly updatedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        }>>>;
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Runtime.LexObject<Schema.Struct<{
        readonly did: Schema.brand<Schema.String, "Lexicon:did">;
    }>>;
    readonly path: "/xrpc/sh.mschf.ratking.mailbox.getPeerDocument";
};
