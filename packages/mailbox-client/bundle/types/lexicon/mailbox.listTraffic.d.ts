import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const CriticalCount: Runtime.LexObject<Schema.Struct<{
    readonly count: Schema.Int;
    readonly day: Schema.String;
    readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
}>>;
export type CriticalCountValue = typeof CriticalCount.Type;
export declare const Via: Runtime.LexObject<Schema.Struct<{
    readonly desk: Schema.String;
    readonly deskDid: Schema.brand<Schema.String, "Lexicon:did">;
    readonly run: Schema.String;
}>>;
export type ViaValue = typeof Via.Type;
export declare const Entry: Runtime.LexObject<Schema.Struct<{
    readonly body: Schema.optionalKey<Schema.String>;
    readonly ciphertextSize: Schema.Int;
    readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
    readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
    readonly recipientSeq: Schema.Int;
    readonly resolvedFrom: Schema.optionalKey<Schema.String>;
    readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
    readonly seq: Schema.Int;
    readonly state: Schema.String;
    readonly time: Schema.brand<Schema.String, "Lexicon:datetime">;
    readonly via: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
        readonly desk: Schema.String;
        readonly deskDid: Schema.brand<Schema.String, "Lexicon:did">;
        readonly run: Schema.String;
    }>>>;
}>>;
export type EntryValue = typeof Entry.Type;
export declare const Window: Runtime.LexObject<Schema.Struct<{
    readonly discardedThrough: Schema.Int;
    readonly generation: Schema.String;
    readonly high: Schema.Int;
    readonly oldest: Schema.optionalKey<Schema.Int>;
    readonly start: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
}>>;
export type WindowValue = typeof Window.Type;
export declare const Gap: Runtime.LexObject<Schema.Struct<{
    readonly error: Schema.compose<Schema.Literals<readonly ["TrafficGap"]>, Schema.String>;
    readonly reason: Schema.String;
    readonly window: Runtime.LexObject<Schema.Struct<{
        readonly discardedThrough: Schema.Int;
        readonly generation: Schema.String;
        readonly high: Schema.Int;
        readonly oldest: Schema.optionalKey<Schema.Int>;
        readonly start: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    }>>;
}>>;
export type GapValue = typeof Gap.Type;
export declare const Params: Runtime.LexObject<Schema.Struct<{
    readonly cursor: Schema.optionalKey<Schema.String>;
    readonly generation: Schema.optionalKey<Schema.String>;
    readonly limit: Schema.optionalKey<Schema.Int>;
    readonly window: Schema.optionalKey<Schema.Boolean>;
}>>;
export type ParamsValue = typeof Params.Type;
export declare const Input: Schema.Undefined;
export type InputValue = typeof Input.Type;
export declare const Output: Runtime.LexObject<Schema.Struct<{
    readonly criticalCounts: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
        readonly count: Schema.Int;
        readonly day: Schema.String;
        readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
    }>>>>;
    readonly cursor: Schema.String;
    readonly events: Schema.$Array<Runtime.LexObject<Schema.Struct<{
        readonly body: Schema.optionalKey<Schema.String>;
        readonly ciphertextSize: Schema.Int;
        readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
        readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
        readonly recipientSeq: Schema.Int;
        readonly resolvedFrom: Schema.optionalKey<Schema.String>;
        readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
        readonly seq: Schema.Int;
        readonly state: Schema.String;
        readonly time: Schema.brand<Schema.String, "Lexicon:datetime">;
        readonly via: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
            readonly desk: Schema.String;
            readonly deskDid: Schema.brand<Schema.String, "Lexicon:did">;
            readonly run: Schema.String;
        }>>>;
    }>>>;
    readonly window: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
        readonly discardedThrough: Schema.Int;
        readonly generation: Schema.String;
        readonly high: Schema.Int;
        readonly oldest: Schema.optionalKey<Schema.Int>;
        readonly start: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    }>>>;
}>>;
export type OutputValue = typeof Output.Type;
export declare const ParamsFromQuery: Schema.compose<Runtime.LexObject<Schema.Struct<{
    readonly cursor: Schema.optionalKey<Schema.String>;
    readonly generation: Schema.optionalKey<Schema.String>;
    readonly limit: Schema.optionalKey<Schema.Int>;
    readonly window: Schema.optionalKey<Schema.Boolean>;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly cursor: Schema.optionalKey<Schema.String>;
    readonly generation: Schema.optionalKey<Schema.String>;
    readonly limit: Schema.optionalKey<Schema.FiniteFromString>;
    readonly window: Schema.optionalKey<Schema.decodeTo<Schema.Boolean, Schema.Literals<readonly ["true", "false"]>, never, never>>;
}>>>;
export declare const encodeParams: (params: {
    readonly cursor?: string;
    readonly generation?: string;
    readonly limit?: number;
    readonly window?: boolean;
} & Runtime.LexMap) => Effect.Effect<readonly (readonly [string, string])[], Schema.SchemaError, never>;
export declare const decodeParams: (entries: readonly (readonly [string, string])[]) => Effect.Effect<{
    readonly cursor?: string;
    readonly generation?: string;
    readonly limit?: number;
    readonly window?: boolean;
} & Runtime.LexMap, Schema.SchemaError, never>;
export declare const ErrorBody: Runtime.LexObject<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>>;
export type ErrorBodyValue = typeof ErrorBody.Type;
export declare const KnownErrors: readonly ["AuthRequired", "Forbidden", "InvalidCursor", "TrafficGap", "MailboxUnavailable"];
export type KnownError = (typeof KnownErrors)[number];
export declare const isKnownError: (value: string) => value is KnownError;
export declare const Method: {
    readonly defaults: {
        readonly limit: 50;
    };
    readonly error: Runtime.LexObject<Schema.Struct<{
        readonly error: Schema.String;
        readonly message: Schema.optionalKey<Schema.String>;
    }>>;
    readonly input: Schema.Undefined;
    readonly inputEncoding: "";
    readonly method: "GET";
    readonly nsid: "sh.mschf.ratking.mailbox.listTraffic";
    readonly output: Runtime.LexObject<Schema.Struct<{
        readonly criticalCounts: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
            readonly count: Schema.Int;
            readonly day: Schema.String;
            readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
        }>>>>;
        readonly cursor: Schema.String;
        readonly events: Schema.$Array<Runtime.LexObject<Schema.Struct<{
            readonly body: Schema.optionalKey<Schema.String>;
            readonly ciphertextSize: Schema.Int;
            readonly messageId: Schema.brand<Schema.String, "Lexicon:tid">;
            readonly recipientDid: Schema.brand<Schema.String, "Lexicon:did">;
            readonly recipientSeq: Schema.Int;
            readonly resolvedFrom: Schema.optionalKey<Schema.String>;
            readonly senderDid: Schema.brand<Schema.String, "Lexicon:did">;
            readonly seq: Schema.Int;
            readonly state: Schema.String;
            readonly time: Schema.brand<Schema.String, "Lexicon:datetime">;
            readonly via: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
                readonly desk: Schema.String;
                readonly deskDid: Schema.brand<Schema.String, "Lexicon:did">;
                readonly run: Schema.String;
            }>>>;
        }>>>;
        readonly window: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
            readonly discardedThrough: Schema.Int;
            readonly generation: Schema.String;
            readonly high: Schema.Int;
            readonly oldest: Schema.optionalKey<Schema.Int>;
            readonly start: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
        }>>>;
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Runtime.LexObject<Schema.Struct<{
        readonly cursor: Schema.optionalKey<Schema.String>;
        readonly generation: Schema.optionalKey<Schema.String>;
        readonly limit: Schema.optionalKey<Schema.Int>;
        readonly window: Schema.optionalKey<Schema.Boolean>;
    }>>;
    readonly path: "/xrpc/sh.mschf.ratking.mailbox.listTraffic";
};
