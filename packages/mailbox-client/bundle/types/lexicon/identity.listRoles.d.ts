import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Params: Runtime.LexObject<Schema.Struct<{
    readonly cursor: Schema.optionalKey<Schema.String>;
    readonly limit: Schema.optionalKey<Schema.Int>;
}>>;
export type ParamsValue = typeof Params.Type;
export declare const Input: Schema.Undefined;
export type InputValue = typeof Input.Type;
export declare const Output: Runtime.LexObject<Schema.Struct<{
    readonly cursor: Schema.optionalKey<Schema.String>;
    readonly roles: Schema.$Array<Runtime.LexObject<Schema.Struct<{
        readonly name: Schema.String;
        readonly role: Schema.String;
        readonly target: Schema.String;
    }>>>;
}>>;
export type OutputValue = typeof Output.Type;
export declare const ParamsFromQuery: Schema.compose<Runtime.LexObject<Schema.Struct<{
    readonly cursor: Schema.optionalKey<Schema.String>;
    readonly limit: Schema.optionalKey<Schema.Int>;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly cursor: Schema.optionalKey<Schema.String>;
    readonly limit: Schema.optionalKey<Schema.FiniteFromString>;
}>>>;
export declare const encodeParams: (params: {
    readonly cursor?: string;
    readonly limit?: number;
} & Runtime.LexMap) => Effect.Effect<readonly (readonly [string, string])[], Schema.SchemaError, never>;
export declare const decodeParams: (entries: readonly (readonly [string, string])[]) => Effect.Effect<{
    readonly cursor?: string;
    readonly limit?: number;
} & Runtime.LexMap, Schema.SchemaError, never>;
export declare const ErrorBody: Runtime.LexObject<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>>;
export type ErrorBodyValue = typeof ErrorBody.Type;
export declare const KnownErrors: readonly ["InvalidRequest", "AuthRequired", "MailboxUnavailable"];
export type KnownError = (typeof KnownErrors)[number];
export declare const isKnownError: (value: string) => value is KnownError;
export declare const Method: {
    readonly defaults: {
        readonly limit: 100;
    };
    readonly error: Runtime.LexObject<Schema.Struct<{
        readonly error: Schema.String;
        readonly message: Schema.optionalKey<Schema.String>;
    }>>;
    readonly input: Schema.Undefined;
    readonly inputEncoding: "";
    readonly method: "GET";
    readonly nsid: "sh.mschf.ratking.identity.listRoles";
    readonly output: Runtime.LexObject<Schema.Struct<{
        readonly cursor: Schema.optionalKey<Schema.String>;
        readonly roles: Schema.$Array<Runtime.LexObject<Schema.Struct<{
            readonly name: Schema.String;
            readonly role: Schema.String;
            readonly target: Schema.String;
        }>>>;
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Runtime.LexObject<Schema.Struct<{
        readonly cursor: Schema.optionalKey<Schema.String>;
        readonly limit: Schema.optionalKey<Schema.Int>;
    }>>;
    readonly path: "/xrpc/sh.mschf.ratking.identity.listRoles";
};
