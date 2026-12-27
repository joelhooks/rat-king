import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const UnreadFrom: Runtime.LexObject<Schema.Struct<{
    readonly count: Schema.Int;
    readonly did: Schema.brand<Schema.String, "Lexicon:did">;
}>>;
export type UnreadFromValue = typeof UnreadFrom.Type;
export declare const Unread: Runtime.LexObject<Schema.Struct<{
    readonly count: Schema.Int;
    readonly from: Schema.$Array<Runtime.LexObject<Schema.Struct<{
        readonly count: Schema.Int;
        readonly did: Schema.brand<Schema.String, "Lexicon:did">;
    }>>>;
}>>;
export type UnreadValue = typeof Unread.Type;
export declare const Retirement: Runtime.LexObject<Schema.Struct<{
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
}>>;
export type RetirementValue = typeof Retirement.Type;
export declare const Params: Schema.Undefined;
export type ParamsValue = typeof Params.Type;
export declare const Input: Runtime.LexObject<Schema.Struct<{
    readonly name: Schema.String;
    readonly successor: Schema.optionalKey<Schema.String>;
}>>;
export type InputValue = typeof Input.Type;
export declare const Output: Runtime.LexObject<Schema.Struct<{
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
}>>;
export type OutputValue = typeof Output.Type;
export declare const ErrorBody: Runtime.LexObject<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>>;
export type ErrorBodyValue = typeof ErrorBody.Type;
export declare const KnownErrors: readonly ["InvalidRequest", "InvalidName", "AuthRequired", "Forbidden", "NameReserved", "NameNotFound", "LeaseLive", "MailboxUnavailable"];
export type KnownError = (typeof KnownErrors)[number];
export declare const isKnownError: (value: string) => value is KnownError;
export declare const Method: {
    readonly defaults: {};
    readonly error: Runtime.LexObject<Schema.Struct<{
        readonly error: Schema.String;
        readonly message: Schema.optionalKey<Schema.String>;
    }>>;
    readonly input: Runtime.LexObject<Schema.Struct<{
        readonly name: Schema.String;
        readonly successor: Schema.optionalKey<Schema.String>;
    }>>;
    readonly inputEncoding: "application/json";
    readonly method: "POST";
    readonly nsid: "sh.mschf.ratking.identity.retireName";
    readonly output: Runtime.LexObject<Schema.Struct<{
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
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Schema.Undefined;
    readonly path: "/xrpc/sh.mschf.ratking.identity.retireName";
};
