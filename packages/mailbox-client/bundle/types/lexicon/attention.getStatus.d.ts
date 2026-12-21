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
    readonly status: Runtime.LexObject<Schema.Struct<{
        readonly $type: Schema.Literal<"sh.mschf.ratking.attention.status">;
        readonly delegate: Schema.optionalKey<Schema.String>;
        readonly exempt: Schema.optionalKey<Schema.$Array<Schema.String>>;
        readonly note: Schema.optionalKey<Schema.String>;
        readonly state: Schema.compose<Schema.Literals<readonly ["available", "busy", "dnd"]>, Schema.String>;
        readonly until: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        readonly version: Schema.compose<Schema.Literal<"0.1">, Schema.String>;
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
export declare const KnownErrors: readonly ["AuthRequired", "Forbidden"];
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
    readonly nsid: "sh.mschf.ratking.attention.getStatus";
    readonly output: Runtime.LexObject<Schema.Struct<{
        readonly status: Runtime.LexObject<Schema.Struct<{
            readonly $type: Schema.Literal<"sh.mschf.ratking.attention.status">;
            readonly delegate: Schema.optionalKey<Schema.String>;
            readonly exempt: Schema.optionalKey<Schema.$Array<Schema.String>>;
            readonly note: Schema.optionalKey<Schema.String>;
            readonly state: Schema.compose<Schema.Literals<readonly ["available", "busy", "dnd"]>, Schema.String>;
            readonly until: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
            readonly version: Schema.compose<Schema.Literal<"0.1">, Schema.String>;
        }>>;
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Runtime.LexObject<Schema.Struct<{
        readonly did: Schema.brand<Schema.String, "Lexicon:did">;
    }>>;
    readonly path: "/xrpc/sh.mschf.ratking.attention.getStatus";
};
