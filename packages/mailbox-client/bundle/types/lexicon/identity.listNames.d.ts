import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Parent: Runtime.LexObject<Schema.Struct<{
    readonly name: Schema.String;
    readonly session: Schema.String;
}>>;
export type ParentValue = typeof Parent.Type;
export declare const Entry: Runtime.LexObject<Schema.Struct<{
    readonly did: Schema.brand<Schema.String, "Lexicon:did">;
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
    readonly name: Schema.String;
    readonly observedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    readonly parent: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
        readonly name: Schema.String;
        readonly session: Schema.String;
    }>>>;
    readonly roleTarget: Schema.optionalKey<Schema.Boolean>;
    readonly status: Schema.optionalKey<Schema.compose<Schema.Literals<readonly ["live", "idle", "retired", "unknown"]>, Schema.String>>;
}>>;
export type EntryValue = typeof Entry.Type;
export declare const Params: Runtime.LexObject<Schema.Struct<{
    readonly all: Schema.optionalKey<Schema.Boolean>;
    readonly cursor: Schema.optionalKey<Schema.String>;
    readonly limit: Schema.optionalKey<Schema.Int>;
    readonly match: Schema.optionalKey<Schema.String>;
    readonly snapshot: Schema.optionalKey<Schema.Boolean>;
    readonly status: Schema.optionalKey<Schema.String>;
}>>;
export type ParamsValue = typeof Params.Type;
export declare const Input: Schema.Undefined;
export type InputValue = typeof Input.Type;
export declare const Output: Runtime.LexObject<Schema.Struct<{
    readonly cursor: Schema.optionalKey<Schema.String>;
    readonly names: Schema.$Array<Runtime.LexObject<Schema.Struct<{
        readonly did: Schema.brand<Schema.String, "Lexicon:did">;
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
        readonly name: Schema.String;
        readonly observedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        readonly parent: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
            readonly name: Schema.String;
            readonly session: Schema.String;
        }>>>;
        readonly roleTarget: Schema.optionalKey<Schema.Boolean>;
        readonly status: Schema.optionalKey<Schema.compose<Schema.Literals<readonly ["live", "idle", "retired", "unknown"]>, Schema.String>>;
    }>>>;
    readonly scanned: Schema.optionalKey<Schema.Int>;
}>>;
export type OutputValue = typeof Output.Type;
export declare const ParamsFromQuery: Schema.compose<Runtime.LexObject<Schema.Struct<{
    readonly all: Schema.optionalKey<Schema.Boolean>;
    readonly cursor: Schema.optionalKey<Schema.String>;
    readonly limit: Schema.optionalKey<Schema.Int>;
    readonly match: Schema.optionalKey<Schema.String>;
    readonly snapshot: Schema.optionalKey<Schema.Boolean>;
    readonly status: Schema.optionalKey<Schema.String>;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly all: Schema.optionalKey<Schema.decodeTo<Schema.Boolean, Schema.Literals<readonly ["true", "false"]>, never, never>>;
    readonly cursor: Schema.optionalKey<Schema.String>;
    readonly limit: Schema.optionalKey<Schema.FiniteFromString>;
    readonly match: Schema.optionalKey<Schema.String>;
    readonly snapshot: Schema.optionalKey<Schema.decodeTo<Schema.Boolean, Schema.Literals<readonly ["true", "false"]>, never, never>>;
    readonly status: Schema.optionalKey<Schema.String>;
}>>>;
export declare const encodeParams: (params: {
    readonly all?: boolean;
    readonly cursor?: string;
    readonly limit?: number;
    readonly match?: string;
    readonly snapshot?: boolean;
    readonly status?: string;
} & Runtime.LexMap) => Effect.Effect<readonly (readonly [string, string])[], Schema.SchemaError, never>;
export declare const decodeParams: (entries: readonly (readonly [string, string])[]) => Effect.Effect<{
    readonly all?: boolean;
    readonly cursor?: string;
    readonly limit?: number;
    readonly match?: string;
    readonly snapshot?: boolean;
    readonly status?: string;
} & Runtime.LexMap, Schema.SchemaError, never>;
export declare const ErrorBody: Runtime.LexObject<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>>;
export type ErrorBodyValue = typeof ErrorBody.Type;
export declare const KnownErrors: readonly ["InvalidRequest", "AuthRequired", "MailboxUnavailable", "ScanBudgetSpent"];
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
    readonly nsid: "sh.mschf.ratking.identity.listNames";
    readonly output: Runtime.LexObject<Schema.Struct<{
        readonly cursor: Schema.optionalKey<Schema.String>;
        readonly names: Schema.$Array<Runtime.LexObject<Schema.Struct<{
            readonly did: Schema.brand<Schema.String, "Lexicon:did">;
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
            readonly name: Schema.String;
            readonly observedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
            readonly parent: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
                readonly name: Schema.String;
                readonly session: Schema.String;
            }>>>;
            readonly roleTarget: Schema.optionalKey<Schema.Boolean>;
            readonly status: Schema.optionalKey<Schema.compose<Schema.Literals<readonly ["live", "idle", "retired", "unknown"]>, Schema.String>>;
        }>>>;
        readonly scanned: Schema.optionalKey<Schema.Int>;
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Runtime.LexObject<Schema.Struct<{
        readonly all: Schema.optionalKey<Schema.Boolean>;
        readonly cursor: Schema.optionalKey<Schema.String>;
        readonly limit: Schema.optionalKey<Schema.Int>;
        readonly match: Schema.optionalKey<Schema.String>;
        readonly snapshot: Schema.optionalKey<Schema.Boolean>;
        readonly status: Schema.optionalKey<Schema.String>;
    }>>;
    readonly path: "/xrpc/sh.mschf.ratking.identity.listNames";
};
