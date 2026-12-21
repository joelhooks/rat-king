import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Runtime from "./runtime.js";
export declare const Params: Runtime.LexObject<Schema.Struct<{
    readonly desk: Schema.brand<Schema.String, "Lexicon:did">;
}>>;
export type ParamsValue = typeof Params.Type;
export declare const Input: Schema.Undefined;
export type InputValue = typeof Input.Type;
export declare const Output: Runtime.LexObject<Schema.Struct<{
    readonly covered: Schema.$Array<Schema.String>;
    readonly digest: Schema.$Array<Runtime.LexObject<Schema.Struct<{
        readonly item: Runtime.LexObject<Schema.Struct<{
            readonly author: Schema.brand<Schema.String, "Lexicon:did">;
            readonly cid: Schema.String;
            readonly createdAt: Schema.brand<Schema.String, "Lexicon:datetime">;
            readonly facets: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
                readonly features: Schema.$Array<Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
                    readonly $type: Schema.Literal<"sh.mschf.ratking.desk.defs#mention">;
                    readonly did: Schema.brand<Schema.String, "Lexicon:did">;
                }>>, Runtime.LexObject<Schema.Struct<{
                    readonly $type: Schema.String;
                }>>]>>;
                readonly index: Runtime.LexObject<Schema.Struct<{
                    readonly byteEnd: Schema.Int;
                    readonly byteStart: Schema.Int;
                }>>;
            }>>>>;
            readonly kind: Schema.compose<Schema.Literals<readonly ["fyi", "progress", "done", "question", "blocked", "action"]>, Schema.String>;
            readonly lane: Schema.optionalKey<Schema.String>;
            readonly project: Schema.optionalKey<Schema.String>;
            readonly refs: Schema.optionalKey<Schema.$Array<Schema.String>>;
            readonly reply: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
                readonly parent: Runtime.LexObject<Schema.Struct<{
                    readonly cid: Schema.String;
                    readonly uri: Schema.String;
                }>>;
                readonly root: Runtime.LexObject<Schema.Struct<{
                    readonly cid: Schema.String;
                    readonly uri: Schema.String;
                }>>;
            }>>>;
            readonly text: Schema.String;
            readonly uri: Schema.String;
        }>>;
        readonly seq: Schema.Int;
    }>>>;
    readonly mentions: Schema.$Array<Runtime.LexObject<Schema.Struct<{
        readonly item: Runtime.LexObject<Schema.Struct<{
            readonly author: Schema.brand<Schema.String, "Lexicon:did">;
            readonly cid: Schema.String;
            readonly createdAt: Schema.brand<Schema.String, "Lexicon:datetime">;
            readonly facets: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
                readonly features: Schema.$Array<Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
                    readonly $type: Schema.Literal<"sh.mschf.ratking.desk.defs#mention">;
                    readonly did: Schema.brand<Schema.String, "Lexicon:did">;
                }>>, Runtime.LexObject<Schema.Struct<{
                    readonly $type: Schema.String;
                }>>]>>;
                readonly index: Runtime.LexObject<Schema.Struct<{
                    readonly byteEnd: Schema.Int;
                    readonly byteStart: Schema.Int;
                }>>;
            }>>>>;
            readonly kind: Schema.compose<Schema.Literals<readonly ["fyi", "progress", "done", "question", "blocked", "action"]>, Schema.String>;
            readonly lane: Schema.optionalKey<Schema.String>;
            readonly project: Schema.optionalKey<Schema.String>;
            readonly refs: Schema.optionalKey<Schema.$Array<Schema.String>>;
            readonly reply: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
                readonly parent: Runtime.LexObject<Schema.Struct<{
                    readonly cid: Schema.String;
                    readonly uri: Schema.String;
                }>>;
                readonly root: Runtime.LexObject<Schema.Struct<{
                    readonly cid: Schema.String;
                    readonly uri: Schema.String;
                }>>;
            }>>>;
            readonly text: Schema.String;
            readonly uri: Schema.String;
        }>>;
        readonly seq: Schema.Int;
    }>>>;
    readonly more: Schema.Boolean;
    readonly oldestQuietAgeMs: Schema.optionalKey<Schema.Int>;
    readonly oldestQuietAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
}>>;
export type OutputValue = typeof Output.Type;
export declare const ParamsFromQuery: Schema.compose<Runtime.LexObject<Schema.Struct<{
    readonly desk: Schema.brand<Schema.String, "Lexicon:did">;
}>>, Runtime.LexObject<Schema.Struct<{
    readonly desk: Schema.String;
}>>>;
export declare const encodeParams: (params: {
    readonly desk: string & import("effect/Brand").Brand<"Lexicon:did">;
} & Runtime.LexMap) => Effect.Effect<readonly (readonly [string, string])[], Schema.SchemaError, never>;
export declare const decodeParams: (entries: readonly (readonly [string, string])[]) => Effect.Effect<{
    readonly desk: string & import("effect/Brand").Brand<"Lexicon:did">;
} & Runtime.LexMap, Schema.SchemaError, never>;
export declare const ErrorBody: Runtime.LexObject<Schema.Struct<{
    readonly error: Schema.String;
    readonly message: Schema.optionalKey<Schema.String>;
}>>;
export type ErrorBodyValue = typeof ErrorBody.Type;
export declare const KnownErrors: readonly ["InvalidRequest", "AuthRequired", "Forbidden", "MailboxUnavailable"];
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
    readonly nsid: "sh.mschf.ratking.desk.pending";
    readonly output: Runtime.LexObject<Schema.Struct<{
        readonly covered: Schema.$Array<Schema.String>;
        readonly digest: Schema.$Array<Runtime.LexObject<Schema.Struct<{
            readonly item: Runtime.LexObject<Schema.Struct<{
                readonly author: Schema.brand<Schema.String, "Lexicon:did">;
                readonly cid: Schema.String;
                readonly createdAt: Schema.brand<Schema.String, "Lexicon:datetime">;
                readonly facets: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
                    readonly features: Schema.$Array<Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
                        readonly $type: Schema.Literal<"sh.mschf.ratking.desk.defs#mention">;
                        readonly did: Schema.brand<Schema.String, "Lexicon:did">;
                    }>>, Runtime.LexObject<Schema.Struct<{
                        readonly $type: Schema.String;
                    }>>]>>;
                    readonly index: Runtime.LexObject<Schema.Struct<{
                        readonly byteEnd: Schema.Int;
                        readonly byteStart: Schema.Int;
                    }>>;
                }>>>>;
                readonly kind: Schema.compose<Schema.Literals<readonly ["fyi", "progress", "done", "question", "blocked", "action"]>, Schema.String>;
                readonly lane: Schema.optionalKey<Schema.String>;
                readonly project: Schema.optionalKey<Schema.String>;
                readonly refs: Schema.optionalKey<Schema.$Array<Schema.String>>;
                readonly reply: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
                    readonly parent: Runtime.LexObject<Schema.Struct<{
                        readonly cid: Schema.String;
                        readonly uri: Schema.String;
                    }>>;
                    readonly root: Runtime.LexObject<Schema.Struct<{
                        readonly cid: Schema.String;
                        readonly uri: Schema.String;
                    }>>;
                }>>>;
                readonly text: Schema.String;
                readonly uri: Schema.String;
            }>>;
            readonly seq: Schema.Int;
        }>>>;
        readonly mentions: Schema.$Array<Runtime.LexObject<Schema.Struct<{
            readonly item: Runtime.LexObject<Schema.Struct<{
                readonly author: Schema.brand<Schema.String, "Lexicon:did">;
                readonly cid: Schema.String;
                readonly createdAt: Schema.brand<Schema.String, "Lexicon:datetime">;
                readonly facets: Schema.optionalKey<Schema.$Array<Runtime.LexObject<Schema.Struct<{
                    readonly features: Schema.$Array<Schema.Union<readonly [Runtime.LexObject<Schema.Struct<{
                        readonly $type: Schema.Literal<"sh.mschf.ratking.desk.defs#mention">;
                        readonly did: Schema.brand<Schema.String, "Lexicon:did">;
                    }>>, Runtime.LexObject<Schema.Struct<{
                        readonly $type: Schema.String;
                    }>>]>>;
                    readonly index: Runtime.LexObject<Schema.Struct<{
                        readonly byteEnd: Schema.Int;
                        readonly byteStart: Schema.Int;
                    }>>;
                }>>>>;
                readonly kind: Schema.compose<Schema.Literals<readonly ["fyi", "progress", "done", "question", "blocked", "action"]>, Schema.String>;
                readonly lane: Schema.optionalKey<Schema.String>;
                readonly project: Schema.optionalKey<Schema.String>;
                readonly refs: Schema.optionalKey<Schema.$Array<Schema.String>>;
                readonly reply: Schema.optionalKey<Runtime.LexObject<Schema.Struct<{
                    readonly parent: Runtime.LexObject<Schema.Struct<{
                        readonly cid: Schema.String;
                        readonly uri: Schema.String;
                    }>>;
                    readonly root: Runtime.LexObject<Schema.Struct<{
                        readonly cid: Schema.String;
                        readonly uri: Schema.String;
                    }>>;
                }>>>;
                readonly text: Schema.String;
                readonly uri: Schema.String;
            }>>;
            readonly seq: Schema.Int;
        }>>>;
        readonly more: Schema.Boolean;
        readonly oldestQuietAgeMs: Schema.optionalKey<Schema.Int>;
        readonly oldestQuietAt: Schema.optionalKey<Schema.brand<Schema.String, "Lexicon:datetime">>;
    }>>;
    readonly outputEncoding: "application/json";
    readonly params: Runtime.LexObject<Schema.Struct<{
        readonly desk: Schema.brand<Schema.String, "Lexicon:did">;
    }>>;
    readonly path: "/xrpc/sh.mschf.ratking.desk.pending";
};
