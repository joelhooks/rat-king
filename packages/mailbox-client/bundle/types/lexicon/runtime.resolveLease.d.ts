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
    readonly lease: Runtime.LexObject<Schema.Struct<{
        readonly did: Schema.brand<Schema.String, "Lexicon:did">;
        readonly expiresAt: Schema.brand<Schema.String, "Lexicon:datetime">;
        readonly generation: Schema.Int;
        readonly harness: Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.Literal<"sh.mschf.ratking.runtime.lease#pi">;
            readonly executionId: Schema.optionalKey<Schema.String>;
            readonly paneId: Schema.optionalKey<Schema.String>;
            readonly sessionId: Schema.optionalKey<Schema.String>;
        }>>, Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.Literal<"sh.mschf.ratking.runtime.lease#claude">;
            readonly executionId: Schema.optionalKey<Schema.String>;
            readonly paneId: Schema.optionalKey<Schema.String>;
            readonly sessionId: Schema.optionalKey<Schema.String>;
        }>>, Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.Literal<"sh.mschf.ratking.runtime.lease#codex">;
            readonly executionId: Schema.optionalKey<Schema.String>;
            readonly paneId: Schema.optionalKey<Schema.String>;
            readonly sessionId: Schema.optionalKey<Schema.String>;
        }>>, Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.Literal<"sh.mschf.ratking.runtime.lease#opencode">;
            readonly executionId: Schema.optionalKey<Schema.String>;
            readonly paneId: Schema.optionalKey<Schema.String>;
            readonly sessionId: Schema.optionalKey<Schema.String>;
        }>>, Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.Literal<"sh.mschf.ratking.runtime.lease#other">;
            readonly executionId: Schema.optionalKey<Schema.String>;
            readonly kind: Schema.String;
            readonly paneId: Schema.optionalKey<Schema.String>;
            readonly sessionId: Schema.optionalKey<Schema.String>;
        }>>, Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.String;
        }>>]>;
        readonly issuedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        readonly leaseId: Schema.brand<Schema.String, "Lexicon:tid">;
        readonly renders: Schema.optionalKey<Schema.$Array<Schema.String>>;
    }>>;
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
export declare const KnownErrors: readonly ["InvalidRequest", "AuthRequired", "Forbidden", "LeaseNotFound"];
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
    readonly nsid: "sh.mschf.ratking.runtime.resolveLease";
    readonly output: Runtime.LexObject<Schema.Struct<{
        readonly lease: Runtime.LexObject<Schema.Struct<{
            readonly did: Schema.brand<Schema.String, "Lexicon:did">;
            readonly expiresAt: Schema.brand<Schema.String, "Lexicon:datetime">;
            readonly generation: Schema.Int;
            readonly harness: Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
                readonly $type: Schema.Literal<"sh.mschf.ratking.runtime.lease#pi">;
                readonly executionId: Schema.optionalKey<Schema.String>;
                readonly paneId: Schema.optionalKey<Schema.String>;
                readonly sessionId: Schema.optionalKey<Schema.String>;
            }>>, Runtime.LexObject<Schema.Struct<{
                readonly $type: Schema.Literal<"sh.mschf.ratking.runtime.lease#claude">;
                readonly executionId: Schema.optionalKey<Schema.String>;
                readonly paneId: Schema.optionalKey<Schema.String>;
                readonly sessionId: Schema.optionalKey<Schema.String>;
            }>>, Runtime.LexObject<Schema.Struct<{
                readonly $type: Schema.Literal<"sh.mschf.ratking.runtime.lease#codex">;
                readonly executionId: Schema.optionalKey<Schema.String>;
                readonly paneId: Schema.optionalKey<Schema.String>;
                readonly sessionId: Schema.optionalKey<Schema.String>;
            }>>, Runtime.LexObject<Schema.Struct<{
                readonly $type: Schema.Literal<"sh.mschf.ratking.runtime.lease#opencode">;
                readonly executionId: Schema.optionalKey<Schema.String>;
                readonly paneId: Schema.optionalKey<Schema.String>;
                readonly sessionId: Schema.optionalKey<Schema.String>;
            }>>, Runtime.LexObject<Schema.Struct<{
                readonly $type: Schema.Literal<"sh.mschf.ratking.runtime.lease#other">;
                readonly executionId: Schema.optionalKey<Schema.String>;
                readonly kind: Schema.String;
                readonly paneId: Schema.optionalKey<Schema.String>;
                readonly sessionId: Schema.optionalKey<Schema.String>;
            }>>, Runtime.LexObject<Schema.Struct<{
                readonly $type: Schema.String;
            }>>]>;
            readonly issuedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
            readonly leaseId: Schema.brand<Schema.String, "Lexicon:tid">;
            readonly renders: Schema.optionalKey<Schema.$Array<Schema.String>>;
        }>>;
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Runtime.LexObject<Schema.Struct<{
        readonly did: Schema.brand<Schema.String, "Lexicon:did">;
    }>>;
    readonly path: "/xrpc/sh.mschf.ratking.runtime.resolveLease";
};
