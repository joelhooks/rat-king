import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Auth: Runtime.LexObject<Schema.Struct<{
    readonly token: Schema.String;
}>>;
export type AuthValue = typeof Auth.Type;
export declare const Params: Runtime.LexObject<Schema.Struct<{
    readonly generation: Schema.Int;
    readonly leaseId: Schema.brand<Schema.String, "Lexicon:tid">;
    readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
}>>;
export type ParamsValue = typeof Params.Type;
export declare const Message: Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.mschf.ratking.mailbox.subscribe#notice">;
    readonly answersPing: Schema.optionalKey<Schema.Boolean>;
    readonly seq: Schema.Int;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.mschf.ratking.mailbox.subscribe#pong">;
    readonly seq: Schema.Int;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.String;
}>>]>;
export type MessageValue = typeof Message.Type;
export declare const ParamsFromQuery: Schema.compose<Runtime.LexObject<Schema.Struct<{
    readonly generation: Schema.Int;
    readonly leaseId: Schema.brand<Schema.String, "Lexicon:tid">;
    readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly generation: Schema.FiniteFromString;
    readonly leaseId: Schema.String;
    readonly recipientDid: Schema.String;
}>>>;
export declare const encodeParams: (params: {
    readonly generation: number;
    readonly leaseId: string & import("effect/Brand").Brand<"Lexicon:tid">;
    readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
} & Runtime.LexMap) => Effect.Effect<readonly (readonly [string, string])[], Schema.SchemaError, never>;
export declare const decodeParams: (entries: readonly (readonly [string, string])[]) => Effect.Effect<{
    readonly generation: number;
    readonly leaseId: string & import("effect/Brand").Brand<"Lexicon:tid">;
    readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
} & Runtime.LexMap, Schema.SchemaError, never>;
export declare const KnownErrors: readonly ["AuthRequired", "Forbidden", "LeaseMismatch"];
export type KnownError = (typeof KnownErrors)[number];
export declare const isKnownError: (value: string) => value is KnownError;
export declare const Method: {
    readonly nsid: "sh.mschf.ratking.mailbox.subscribe";
    readonly params: Runtime.LexObject<Schema.Struct<{
        readonly generation: Schema.Int;
        readonly leaseId: Schema.brand<Schema.String, "Lexicon:tid">;
        readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
    }>>;
    readonly path: "/xrpc/sh.mschf.ratking.mailbox.subscribe";
};
export declare const Notice: Runtime.LexObject<Schema.Struct<{
    readonly answersPing: Schema.optionalKey<Schema.Boolean>;
    readonly seq: Schema.Int;
}>>;
export type NoticeValue = typeof Notice.Type;
export declare const Ping: Runtime.LexObject<Schema.Struct<{}>>;
export type PingValue = typeof Ping.Type;
export declare const Pong: Runtime.LexObject<Schema.Struct<{
    readonly seq: Schema.Int;
}>>;
export type PongValue = typeof Pong.Type;
