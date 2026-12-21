import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Auth: Runtime.LexObject<Schema.Struct<{
    readonly token: Schema.String;
}>>;
export type AuthValue = typeof Auth.Type;
export declare const Params: Runtime.LexObject<Schema.Struct<{}>>;
export type ParamsValue = typeof Params.Type;
export declare const Message: Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.Literal<"sh.mschf.ratking.mailbox.subscribeTraffic#notice">;
    readonly seq: Schema.Int;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly $type: Schema.String;
}>>]>;
export type MessageValue = typeof Message.Type;
export declare const ParamsFromQuery: Schema.compose<Runtime.LexObject<Schema.Struct<{}>>, Runtime.LexObject<Schema.Struct<{}>>>;
export declare const encodeParams: (params: {} & Runtime.LexMap) => Effect.Effect<readonly (readonly [string, string])[], Schema.SchemaError, never>;
export declare const decodeParams: (entries: readonly (readonly [string, string])[]) => Effect.Effect<{} & Runtime.LexMap, Schema.SchemaError, never>;
export declare const KnownErrors: readonly ["AuthRequired", "Forbidden", "MailboxUnavailable"];
export type KnownError = (typeof KnownErrors)[number];
export declare const isKnownError: (value: string) => value is KnownError;
export declare const Method: {
    readonly nsid: "sh.mschf.ratking.mailbox.subscribeTraffic";
    readonly params: Runtime.LexObject<Schema.Struct<{}>>;
    readonly path: "/xrpc/sh.mschf.ratking.mailbox.subscribeTraffic";
};
export declare const Notice: Runtime.LexObject<Schema.Struct<{
    readonly seq: Schema.Int;
}>>;
export type NoticeValue = typeof Notice.Type;
