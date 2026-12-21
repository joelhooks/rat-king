import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Params: Schema.Undefined;
export type ParamsValue = typeof Params.Type;
export declare const Input: Runtime.LexObject<Schema.Struct<{
    readonly did: Schema.brand<Schema.String, "Lexicon:did">;
    readonly keyId: Schema.String;
    readonly signature: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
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
export declare const ErrorBody: Runtime.LexObject<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>>;
export type ErrorBodyValue = typeof ErrorBody.Type;
export declare const KnownErrors: readonly ["AuthRequired", "DelegateCycle", "DelegateNotFound", "DelegateSelf", "Forbidden", "InvalidRequest"];
export type KnownError = (typeof KnownErrors)[number];
export declare const isKnownError: (value: string) => value is KnownError;
export declare const Method: {
    readonly defaults: {};
    readonly error: Runtime.LexObject<Schema.Struct<{
        readonly error: Schema.String;
        readonly message: Schema.optionalKey<Schema.String>;
    }>>;
    readonly input: Runtime.LexObject<Schema.Struct<{
        readonly did: Schema.brand<Schema.String, "Lexicon:did">;
        readonly keyId: Schema.String;
        readonly signature: Schema.decodeTo<Schema.Uint8Array, Schema.compose<Schema.Struct<{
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
    readonly inputEncoding: "application/json";
    readonly method: "POST";
    readonly nsid: "sh.mschf.ratking.attention.putStatus";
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
    readonly params: Schema.Undefined;
    readonly path: "/xrpc/sh.mschf.ratking.attention.putStatus";
};
