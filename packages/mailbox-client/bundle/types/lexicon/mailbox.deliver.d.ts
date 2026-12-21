import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Params: Schema.Undefined;
export type ParamsValue = typeof Params.Type;
export declare const Input: Runtime.LexObject<Schema.Struct<{
    readonly generation: Schema.Int;
    readonly leaseId: Schema.brand<Schema.String, "Lexicon:tid">;
    readonly message: Runtime.LexObject<Schema.Struct<{
        readonly cid: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:cid">>;
        readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
        readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
        readonly uri: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:at-uri">>;
    }>>;
    readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
}>>;
export type InputValue = typeof Input.Type;
export declare const Output: Runtime.LexObject<Schema.Struct<{
    readonly receipt: Runtime.LexObject<Schema.Struct<{
        readonly delegated: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
            readonly to: Schema.String;
            readonly until: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        }>>>;
        readonly delegatedFor: Schema.optionalKey<Schema.String>;
        readonly delegatedTo: Schema.optionalKey<Schema.String>;
        readonly detail: Schema.optionalKey<Schema.String>;
        readonly message: Runtime.LexObject<Schema.Struct<{
            readonly cid: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:cid">>;
            readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
            readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
            readonly uri: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:at-uri">>;
        }>>;
        readonly originalId: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:tid">>;
        readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
        readonly recordedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        readonly resolvedFrom: Schema.optionalKey<Schema.String>;
        readonly seq: Schema.Int;
        readonly state: Schema.String;
        readonly via: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
            readonly desk: Schema.String;
            readonly deskDid: Schema.brand<Schema.String, "Lexicon:did">;
            readonly pass: Runtime.LexObject<Schema.Struct<{
                readonly record: Runtime.LexObject<Schema.Struct<{
                    readonly $type: Schema.Literal<"sh.ratking.pass">;
                    readonly desk: Schema.String;
                    readonly deskDid: Schema.brand<Schema.String, "Lexicon:did">;
                    readonly exp: Schema.Int;
                    readonly iat: Schema.Int;
                    readonly nonce: Schema.String;
                    readonly run: Schema.String;
                    readonly scope: Schema.$Array<Schema.String>;
                    readonly v: Schema.Literal<1>;
                    readonly worker: Schema.brand<Schema.String, "Lexicon:did">;
                }>>;
                readonly signature: Schema.String;
            }>>;
            readonly run: Schema.String;
            readonly worker: Schema.brand<Schema.String, "Lexicon:did">;
        }>>>;
        readonly wakeReason: Schema.optionalKey<Schema.String>;
        readonly woke: Schema.optionalKey<Schema.Boolean>;
    }>>;
}>>;
export type OutputValue = typeof Output.Type;
export declare const ErrorBody: Runtime.LexObject<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>>;
export type ErrorBodyValue = typeof ErrorBody.Type;
export declare const KnownErrors: readonly ["InvalidRequest", "AuthRequired", "Forbidden", "MessageNotFound", "LeaseMismatch", "InvalidTransition"];
export type KnownError = (typeof KnownErrors)[number];
export declare const isKnownError: (value: string) => value is KnownError;
export declare const Method: {
    readonly defaults: {};
    readonly error: Runtime.LexObject<Schema.Struct<{
        readonly error: Schema.String;
        readonly message: Schema.optionalKey<Schema.String>;
    }>>;
    readonly input: Runtime.LexObject<Schema.Struct<{
        readonly generation: Schema.Int;
        readonly leaseId: Schema.brand<Schema.String, "Lexicon:tid">;
        readonly message: Runtime.LexObject<Schema.Struct<{
            readonly cid: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:cid">>;
            readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
            readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
            readonly uri: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:at-uri">>;
        }>>;
        readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
    }>>;
    readonly inputEncoding: "application/json";
    readonly method: "POST";
    readonly nsid: "sh.mschf.ratking.mailbox.deliver";
    readonly output: Runtime.LexObject<Schema.Struct<{
        readonly receipt: Runtime.LexObject<Schema.Struct<{
            readonly delegated: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
                readonly to: Schema.String;
                readonly until: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
            }>>>;
            readonly delegatedFor: Schema.optionalKey<Schema.String>;
            readonly delegatedTo: Schema.optionalKey<Schema.String>;
            readonly detail: Schema.optionalKey<Schema.String>;
            readonly message: Runtime.LexObject<Schema.Struct<{
                readonly cid: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:cid">>;
                readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
                readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
                readonly uri: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:at-uri">>;
            }>>;
            readonly originalId: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:tid">>;
            readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
            readonly recordedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
            readonly resolvedFrom: Schema.optionalKey<Schema.String>;
            readonly seq: Schema.Int;
            readonly state: Schema.String;
            readonly via: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
                readonly desk: Schema.String;
                readonly deskDid: Schema.brand<Schema.String, "Lexicon:did">;
                readonly pass: Runtime.LexObject<Schema.Struct<{
                    readonly record: Runtime.LexObject<Schema.Struct<{
                        readonly $type: Schema.Literal<"sh.ratking.pass">;
                        readonly desk: Schema.String;
                        readonly deskDid: Schema.brand<Schema.String, "Lexicon:did">;
                        readonly exp: Schema.Int;
                        readonly iat: Schema.Int;
                        readonly nonce: Schema.String;
                        readonly run: Schema.String;
                        readonly scope: Schema.$Array<Schema.String>;
                        readonly v: Schema.Literal<1>;
                        readonly worker: Schema.brand<Schema.String, "Lexicon:did">;
                    }>>;
                    readonly signature: Schema.String;
                }>>;
                readonly run: Schema.String;
                readonly worker: Schema.brand<Schema.String, "Lexicon:did">;
            }>>>;
            readonly wakeReason: Schema.optionalKey<Schema.String>;
            readonly woke: Schema.optionalKey<Schema.Boolean>;
        }>>;
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Schema.Undefined;
    readonly path: "/xrpc/sh.mschf.ratking.mailbox.deliver";
};
