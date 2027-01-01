import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Lease: Runtime.LexObject<Schema.Struct<{
    readonly expiresAt: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly generation: Schema.Int;
    readonly holder: Schema.String;
    readonly pane: Schema.optionalKey<Schema.String>;
}>>;
export type LeaseValue = typeof Lease.Type;
export declare const Wake: Runtime.LexObject<Schema.Struct<{
    readonly id: Schema.brand<Schema.String, "Lexicon:tid">;
    readonly recordedAt: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly sender: Schema.brand<Schema.String, "Lexicon:did">;
    readonly seq: Schema.optionalKey<Schema.Int>;
    readonly woke: Schema.Boolean;
}>>;
export type WakeValue = typeof Wake.Type;
export declare const Params: Runtime.LexObject<Schema.Struct<{
    readonly name: Schema.String;
    readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
}>>;
export type ParamsValue = typeof Params.Type;
export declare const Input: Schema.Undefined;
export type InputValue = typeof Input.Type;
export declare const Output: Runtime.LexObject<Schema.Struct<{
    readonly complete: Schema.Boolean;
    readonly lastAck: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    readonly lastTurnStartedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    readonly lease: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
        readonly expiresAt: Schema.brand<Schema.String, "Lexicon:datetime">;
        readonly generation: Schema.Int;
        readonly holder: Schema.String;
        readonly pane: Schema.optionalKey<Schema.String>;
    }>>>;
    readonly newestWaitingAt: Schema.optionalKey<Schema.NullOr<Schema.brand<Schema.String, "Lexicon:datetime">>>;
    readonly oldestUndeliveredAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    readonly oldestWake: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
        readonly id: Schema.brand<Schema.String, "Lexicon:tid">;
        readonly recordedAt: Schema.brand<Schema.String, "Lexicon:datetime">;
        readonly sender: Schema.brand<Schema.String, "Lexicon:did">;
        readonly seq: Schema.optionalKey<Schema.Int>;
        readonly woke: Schema.Boolean;
    }>>>;
    readonly oldestWakeSinceAck: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
        readonly id: Schema.brand<Schema.String, "Lexicon:tid">;
        readonly recordedAt: Schema.brand<Schema.String, "Lexicon:datetime">;
        readonly sender: Schema.brand<Schema.String, "Lexicon:did">;
        readonly seq: Schema.optionalKey<Schema.Int>;
        readonly woke: Schema.Boolean;
    }>>>;
    readonly quietUnacked: Schema.Int;
    readonly retired: Schema.optionalKey<Schema.Boolean>;
    readonly undelivered: Schema.optionalKey<Schema.Int>;
    readonly waitingSince: Schema.optionalKey<Schema.NullOr<Schema.brand<Schema.String, "Lexicon:datetime">>>;
    readonly wakesSinceAck: Schema.optionalKey<Schema.Int>;
}>>;
export type OutputValue = typeof Output.Type;
export declare const ParamsFromQuery: Schema.compose<Runtime.LexObject<Schema.Struct<{
    readonly name: Schema.String;
    readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly name: Schema.String;
    readonly recipientDid: Schema.String;
}>>>;
export declare const encodeParams: (params: {
    readonly name: string;
    readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
} & Runtime.LexMap) => Effect.Effect<readonly (readonly [string, string])[], Schema.SchemaError, never>;
export declare const decodeParams: (entries: readonly (readonly [string, string])[]) => Effect.Effect<{
    readonly name: string;
    readonly recipientDid: string & import("effect/Brand").Brand<"Lexicon:did">;
} & Runtime.LexMap, Schema.SchemaError, never>;
export declare const ErrorBody: Runtime.LexObject<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>>;
export type ErrorBodyValue = typeof ErrorBody.Type;
export declare const KnownErrors: readonly ["AuthRequired", "Forbidden", "MailboxUnavailable"];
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
    readonly nsid: "sh.mschf.ratking.mailbox.nameHealth";
    readonly output: Runtime.LexObject<Schema.Struct<{
        readonly complete: Schema.Boolean;
        readonly lastAck: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        readonly lastTurnStartedAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        readonly lease: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
            readonly expiresAt: Schema.brand<Schema.String, "Lexicon:datetime">;
            readonly generation: Schema.Int;
            readonly holder: Schema.String;
            readonly pane: Schema.optionalKey<Schema.String>;
        }>>>;
        readonly newestWaitingAt: Schema.optionalKey<Schema.NullOr<Schema.brand<Schema.String, "Lexicon:datetime">>>;
        readonly oldestUndeliveredAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        readonly oldestWake: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
            readonly id: Schema.brand<Schema.String, "Lexicon:tid">;
            readonly recordedAt: Schema.brand<Schema.String, "Lexicon:datetime">;
            readonly sender: Schema.brand<Schema.String, "Lexicon:did">;
            readonly seq: Schema.optionalKey<Schema.Int>;
            readonly woke: Schema.Boolean;
        }>>>;
        readonly oldestWakeSinceAck: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
            readonly id: Schema.brand<Schema.String, "Lexicon:tid">;
            readonly recordedAt: Schema.brand<Schema.String, "Lexicon:datetime">;
            readonly sender: Schema.brand<Schema.String, "Lexicon:did">;
            readonly seq: Schema.optionalKey<Schema.Int>;
            readonly woke: Schema.Boolean;
        }>>>;
        readonly quietUnacked: Schema.Int;
        readonly retired: Schema.optionalKey<Schema.Boolean>;
        readonly undelivered: Schema.optionalKey<Schema.Int>;
        readonly waitingSince: Schema.optionalKey<Schema.NullOr<Schema.brand<Schema.String, "Lexicon:datetime">>>;
        readonly wakesSinceAck: Schema.optionalKey<Schema.Int>;
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Runtime.LexObject<Schema.Struct<{
        readonly name: Schema.String;
        readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
    }>>;
    readonly path: "/xrpc/sh.mschf.ratking.mailbox.nameHealth";
};
