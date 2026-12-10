import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Params: Schema.StructWithRest<Schema.Struct<{
    readonly did: Schema.brand<Schema.String, "Lexicon:did">;
}>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
export type ParamsValue = typeof Params.Type;
export declare const Input: Schema.Undefined;
export type InputValue = typeof Input.Type;
export declare const Output: Schema.StructWithRest<Schema.Struct<{
    readonly directory: Schema.optionalKey<Schema.compose<Schema.Literals<readonly ["projected", "degraded", "bootstrap"]>, Schema.String>>;
    readonly document: Schema.StructWithRest<Schema.Struct<{
        readonly authentication: Schema.$Array<Schema.String>;
        readonly id: Schema.brand<Schema.String, "Lexicon:did">;
        readonly keyAgreement: Schema.$Array<Schema.String>;
        readonly verificationMethod: Schema.$Array<Schema.StructWithRest<Schema.Struct<{
            readonly controller: Schema.String;
            readonly id: Schema.String;
            readonly publicKeyJwk: Schema.StructWithRest<Schema.Struct<{
                readonly crv: Schema.compose<Schema.Literal<"P-256">, Schema.String>;
                readonly kty: Schema.compose<Schema.Literal<"EC">, Schema.String>;
                readonly x: Schema.String;
                readonly y: Schema.String;
            }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
        }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>>;
    }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
    readonly retired: Schema.optionalKey<Schema.StructWithRest<Schema.Struct<{
        readonly by: Schema.brand<Schema.String, "Lexicon:did">;
        readonly did: Schema.brand<Schema.String, "Lexicon:did">;
        readonly name: Schema.String;
        readonly observedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        readonly retiredAt: Schema.brand<Schema.String, "Lexicon:datetime">;
        readonly successor: Schema.optionalKey<Schema.String>;
        readonly updatedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>>;
}>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
export type OutputValue = typeof Output.Type;
export declare const ParamsFromQuery: Schema.compose<Schema.StructWithRest<Schema.Struct<{
    readonly did: Schema.brand<Schema.String, "Lexicon:did">;
}>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>, Schema.StructWithRest<Schema.Struct<{
    readonly did: Schema.String;
}>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>>;
export declare const encodeParams: (params: {
    readonly [x: string]: Runtime.LexValue;
    readonly did: string & import("effect/Brand").Brand<"Lexicon:did">;
}) => Effect.Effect<readonly (readonly [string, string])[], Schema.SchemaError, never>;
export declare const decodeParams: (entries: readonly (readonly [string, string])[]) => Effect.Effect<{
    readonly [x: string]: Runtime.LexValue;
    readonly did: string & import("effect/Brand").Brand<"Lexicon:did">;
}, Schema.SchemaError, never>;
export declare const ErrorBody: Schema.StructWithRest<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
export type ErrorBodyValue = typeof ErrorBody.Type;
export declare const KnownErrors: readonly ["AuthRequired", "Forbidden", "DocumentNotFound", "NotRegistered", "MailboxUnavailable"];
export type KnownError = (typeof KnownErrors)[number];
export declare const isKnownError: (value: string) => value is KnownError;
export declare const Method: {
    readonly defaults: {};
    readonly error: Schema.StructWithRest<Schema.Struct<{
        readonly error: Schema.String;
        readonly message: Schema.optionalKey<Schema.String>;
    }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
    readonly input: Schema.Undefined;
    readonly inputEncoding: "";
    readonly method: "GET";
    readonly nsid: "sh.mschf.ratking.mailbox.getPeerDocument";
    readonly output: Schema.StructWithRest<Schema.Struct<{
        readonly directory: Schema.optionalKey<Schema.compose<Schema.Literals<readonly ["projected", "degraded", "bootstrap"]>, Schema.String>>;
        readonly document: Schema.StructWithRest<Schema.Struct<{
            readonly authentication: Schema.$Array<Schema.String>;
            readonly id: Schema.brand<Schema.String, "Lexicon:did">;
            readonly keyAgreement: Schema.$Array<Schema.String>;
            readonly verificationMethod: Schema.$Array<Schema.StructWithRest<Schema.Struct<{
                readonly controller: Schema.String;
                readonly id: Schema.String;
                readonly publicKeyJwk: Schema.StructWithRest<Schema.Struct<{
                    readonly crv: Schema.compose<Schema.Literal<"P-256">, Schema.String>;
                    readonly kty: Schema.compose<Schema.Literal<"EC">, Schema.String>;
                    readonly x: Schema.String;
                    readonly y: Schema.String;
                }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
            }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>>;
        }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
        readonly retired: Schema.optionalKey<Schema.StructWithRest<Schema.Struct<{
            readonly by: Schema.brand<Schema.String, "Lexicon:did">;
            readonly did: Schema.brand<Schema.String, "Lexicon:did">;
            readonly name: Schema.String;
            readonly observedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
            readonly retiredAt: Schema.brand<Schema.String, "Lexicon:datetime">;
            readonly successor: Schema.optionalKey<Schema.String>;
            readonly updatedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>>;
    }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
    readonly outputEncoding: "application/json";
    readonly params: Schema.StructWithRest<Schema.Struct<{
        readonly did: Schema.brand<Schema.String, "Lexicon:did">;
    }>, readonly [Schema.$Record<Schema.String, Schema.Codec<Runtime.LexValue, Runtime.LexJson, never, never>>]>;
    readonly path: "/xrpc/sh.mschf.ratking.mailbox.getPeerDocument";
};
